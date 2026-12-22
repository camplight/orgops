import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { arch, hostname, release } from "node:os";
import { ChannelRecord, isAgentSubscribed } from "../models/channel";
import { hydrateEventPayload } from "../channel-events";
import type { Agent, Event } from "../types";
import type { RunnerState } from "./state";

type RunnerApiDeps = {
  apiUrl: string;
  runnerToken: string;
  heartbeatIntervalMs: number;
  runnerIdFile: string;
  runnerState: RunnerState;
  /** Overrides ORGOPS_RUNNER_API_TIMEOUT_MS. */
  apiTimeoutMs?: number;
};

type RunnerIdentityPayload = { runner?: { id?: string } };

let apiFetchRequestCounter = 0;

const DEFAULT_RUNNER_API_TIMEOUT_MS = 60_000;

/** Deadline for one runner -> API request (ORGOPS_RUNNER_API_TIMEOUT_MS, default 60 s; 0 disables). */
export function runnerApiTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.ORGOPS_RUNNER_API_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_RUNNER_API_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_RUNNER_API_TIMEOUT_MS;
}

function getErrorSummary(error: unknown) {
  const err = error as
    | (Error & {
        code?: string;
        errno?: number | string;
        syscall?: string;
        cause?: unknown;
      })
    | undefined;
  const cause = err?.cause as
    | (Error & {
        code?: string;
        errno?: number | string;
        syscall?: string;
      })
    | undefined;
  return {
    message: err?.message ?? String(error),
    name: err?.name,
    code: err?.code,
    errno: err?.errno,
    syscall: err?.syscall,
    cause: cause
      ? {
          message: cause.message ?? String(cause),
          name: cause.name,
          code: cause.code,
          errno: cause.errno,
          syscall: cause.syscall,
        }
      : undefined,
  };
}

function readRunnerIdFromDisk(filePath: string): string | null {
  try {
    const value = readFileSync(filePath, "utf-8").trim();
    return value || null;
  } catch {
    return null;
  }
}

function writeRunnerIdToDisk(filePath: string, runnerId: string) {
  try {
    writeFileSync(filePath, `${runnerId}\n`, "utf-8");
  } catch (error) {
    console.warn("runner.id.persist_failed", {
      path: filePath,
      error: getErrorSummary(error),
    });
  }
}

export function createRunnerApi(deps: RunnerApiDeps) {
  const runnerSessionId = randomUUID();
  const timeoutMs = deps.apiTimeoutMs ?? runnerApiTimeoutMs();
  async function apiFetch(path: string, init?: RequestInit) {
    const headers = new Headers(init?.headers);
    if (deps.runnerToken) headers.set("x-orgops-runner-token", deps.runnerToken);
    const method = init?.method ?? "GET";
    const url = `${deps.apiUrl}${path}`;
    const requestId = `${Date.now()}-${++apiFetchRequestCounter}`;
    const startedAt = Date.now();
    // Without a deadline one stuck request (e.g. a heartbeat) stalls the runner and
    // blocks the shutdown drain. The deadline covers sending the request and waiting for
    // the response headers only; once the API answers, reading the body (a file download,
    // a large event page) is not cut off. A caller-provided signal takes precedence.
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let signal = init?.signal ?? undefined;
    if (!signal && timeoutMs > 0) {
      const controller = new AbortController();
      deadline = setTimeout(
        () =>
          controller.abort(
            new DOMException(`Runner API request timed out after ${timeoutMs} ms`, "TimeoutError"),
          ),
        timeoutMs,
      );
      signal = controller.signal;
    }
    try {
      let res: Response;
      try {
        res = await fetch(url, { ...init, headers, ...(signal ? { signal } : {}) });
      } finally {
        clearTimeout(deadline);
      }
      if (!res.ok) {
        const text = await res.text();
        const elapsedMs = Date.now() - startedAt;
        console.error("runner.apiFetch.http_error", {
          requestId,
          method,
          path,
          status: res.status,
          elapsedMs,
          responseBodyPreview: text.slice(0, 1000),
        });
        const httpError = new Error(`API ${path} failed: ${res.status} ${text}`) as Error & {
          status?: number;
        };
        httpError.status = res.status;
        throw httpError;
      }
      return res;
    } catch (error) {
      // HTTP failures are already logged above; only report transport-level faults here.
      if (typeof (error as { status?: number } | null)?.status === "number") throw error;
      const elapsedMs = Date.now() - startedAt;
      console.error("runner.apiFetch.transport_error", {
        requestId,
        method,
        path,
        url,
        elapsedMs,
        error: getErrorSummary(error),
      });
      throw error;
    }
  }

  async function registerRunnerIdentity(): Promise<string> {
    const existingRunnerId = readRunnerIdFromDisk(deps.runnerIdFile);
    const displayName =
      process.env.ORGOPS_RUNNER_NAME?.trim() ||
      `${hostname()}-${process.platform}-${arch()}`;
    const response = await apiFetch("/api/runners/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        existingRunnerId,
        displayName,
        hostname: hostname(),
        platform: process.platform,
        arch: process.arch,
        version: process.version,
        metadata: {
          release: release(),
        },
      }),
    });
    const payload = (await response.json()) as RunnerIdentityPayload;
    const runnerId = payload.runner?.id?.trim();
    if (!runnerId) {
      throw new Error("Runner registration did not return a runner ID.");
    }
    writeRunnerIdToDisk(deps.runnerIdFile, runnerId);
    deps.runnerState.registeredRunnerId = runnerId;
    return runnerId;
  }

  async function sendRunnerHeartbeat(force = false) {
    const runnerId = deps.runnerState.registeredRunnerId;
    if (!runnerId) return;
    const now = Date.now();
    if (!force && now - deps.runnerState.lastRunnerHeartbeatAt < deps.heartbeatIntervalMs) {
      return;
    }
    await apiFetch(`/api/runners/${encodeURIComponent(runnerId)}/heartbeat`, {
      method: "POST",
    });
    deps.runnerState.lastRunnerHeartbeatAt = now;
  }

  async function listAgents(): Promise<Agent[]> {
    const runnerId = deps.runnerState.registeredRunnerId;
    if (!runnerId) return [];
    const query = `assignedRunnerId=${encodeURIComponent(runnerId)}`;
    const res = await apiFetch(`/api/agents?${query}`);
    return res.json();
  }

  async function listPendingEventsForAgentChannel(
    agentName: string,
    channelId: string,
    options: { typePrefix?: string } = {},
  ): Promise<Event[]> {
    const query =
      `agentName=${encodeURIComponent(agentName)}` +
      `&status=PENDING` +
      `&channelId=${encodeURIComponent(channelId)}` +
      (options.typePrefix ? `&typePrefix=${encodeURIComponent(options.typePrefix)}` : "") +
      `&limit=50`;
    const res = await apiFetch(`/api/events?${query}`, {
      headers: { "x-orgops-agent-name": agentName },
    });
    const payload = await res.json();
    const events = Array.isArray(payload) ? (payload as Event[]) : [];
    return Promise.all(events.map((event) => hydrateEventPayload(apiFetch, event)));
  }

  async function acknowledgeEvent(agentName: string, eventId: string) {
    await apiFetch(`/api/events/${encodeURIComponent(eventId)}/ack`, {
      method: "POST",
      headers: { "x-orgops-agent-name": agentName },
    });
  }

  async function failEvent(agentName: string, eventId: string, error: unknown) {
    await apiFetch(`/api/events/${encodeURIComponent(eventId)}/fail`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orgops-agent-name": agentName,
      },
      body: JSON.stringify({ error: String(error) }),
    });
  }

  async function patchAgentState(
    agentName: string,
    patch: { runtimeState?: string; lastHeartbeatAt?: number },
  ) {
    await apiFetch(`/api/agents/${encodeURIComponent(agentName)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    });
  }

  async function emitEvent(event: unknown) {
    await apiFetch("/api/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });
  }

  async function listChannels(): Promise<ChannelRecord[]> {
    const res = await apiFetch("/api/channels");
    return res.json();
  }

  async function getChannelRecord(channelId: string): Promise<ChannelRecord | null> {
    if (!channelId) return null;
    const channels = await listChannels();
    return channels.find((channel) => channel.id === channelId) ?? null;
  }

  async function getChannelParticipationValidationError(
    agentName: string,
    channelId?: string,
  ): Promise<string | null> {
    const targetChannelId = channelId?.trim();
    if (!targetChannelId) return null;
    const channel = await getChannelRecord(targetChannelId);
    if (!channel) {
      return `Unknown channelId "${targetChannelId}".`;
    }
    if (!isAgentSubscribed(channel, agentName)) {
      return `Agent "${agentName}" is not an AGENT participant in channel "${targetChannelId}".`;
    }
    return null;
  }

  function lifecycleChannelName(agentName: string) {
    return `agent.lifecycle.${agentName}`;
  }

  async function ensureLifecycleChannel(agentName: string): Promise<string> {
    const cached = deps.runnerState.lifecycleChannels.get(agentName);
    if (cached) return cached;
    const expectedName = lifecycleChannelName(agentName);
    const channels = await listChannels();
    const existing = channels.find(
      (channel) => channel.name === expectedName && isAgentSubscribed(channel, agentName),
    );
    if (existing?.id) {
      deps.runnerState.lifecycleChannels.set(agentName, existing.id);
      return existing.id;
    }
    let createdChannelId: string | null = null;
    try {
      const createResponse = await apiFetch("/api/channels", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: expectedName,
          description: `Lifecycle bootstrap channel for ${agentName}`,
          kind: "GROUP",
        }),
      });
      const created = (await createResponse.json()) as { id?: string };
      createdChannelId = created.id ?? null;
    } catch {
      // Channel may already exist from another runner instance; proceed with a fresh read.
    }
    const refreshedChannels = await listChannels();
    const resolved =
      refreshedChannels.find((channel) => channel.name === expectedName) ??
      (createdChannelId ? { id: createdChannelId } : null);
    if (!resolved?.id) {
      throw new Error(`Unable to resolve lifecycle channel for ${agentName}`);
    }
    await apiFetch(`/api/channels/${encodeURIComponent(resolved.id)}/subscribe`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        subscriberType: "AGENT",
        subscriberId: agentName,
      }),
    });
    deps.runnerState.lifecycleChannels.set(agentName, resolved.id);
    return resolved.id;
  }

  async function emitStartupEvent(
    agent: Agent,
    options?: { restarted?: boolean },
  ) {
    const channelId = await ensureLifecycleChannel(agent.name);
    const restarted = Boolean(options?.restarted);
    await emitEvent({
      type: restarted ? "agent.lifecycle.restarted" : "agent.lifecycle.started",
      source: "system:runner",
      channelId,
      payload: {
        targetAgentName: agent.name,
        text: restarted
          ? "The agent runner restarted while you were running. Check if any of your long-running host processes need to be restarted; otherwise emit noop."
          : "You just started. Review your soul, memory, and current state, then decide your next action.",
        startedAt: Date.now(),
        reason: restarted ? "runner_restart" : "agent_start",
        runnerSessionId,
        ...(deps.runnerState.registeredRunnerId
          ? { runnerId: deps.runnerState.registeredRunnerId }
          : {}),
      },
    });
  }

  async function getPackageSecretsEnv(
    agentName: string,
    channelId?: string,
  ): Promise<Record<string, string>> {
    const res = await apiFetch("/api/secrets/env", {
      headers: {
        "x-orgops-agent-name": agentName,
        ...(channelId ? { "x-orgops-channel-id": channelId } : {}),
      },
    });
    return (await res.json()) as Record<string, string>;
  }

  return {
    apiFetch,
    registerRunnerIdentity,
    sendRunnerHeartbeat,
    listAgents,
    listPendingEventsForAgentChannel,
    acknowledgeEvent,
    failEvent,
    patchAgentState,
    emitEvent,
    listChannels,
    getChannelRecord,
    getChannelParticipationValidationError,
    ensureLifecycleChannel,
    emitStartupEvent,
    getPackageSecretsEnv,
  };
}

export type RunnerApi = ReturnType<typeof createRunnerApi>;
