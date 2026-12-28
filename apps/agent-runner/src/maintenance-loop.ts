import {
  refreshChannelFullMemory,
  refreshChannelRecentMemory,
  refreshCrossChannelFullMemory,
  refreshCrossChannelRecentMemory,
  type MemorySummaryEmptyErrorDetails,
} from "./context-maintenance";
import { isAgentSubscribed, type ChannelRecord } from "./models/channel";
import { withRealtimeHostProviderEnvFallback } from "./realtime-provider-env";
import type { Agent } from "./types";

const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;
const DEFAULT_FAILURE_BACKOFF_BASE_MS = 60_000;
const MAX_FAILURE_BACKOFF_MS = 15 * 60_000;

type Dependencies = {
  listChannels: () => Promise<ChannelRecord[]>;
  getPackageSecretsEnv: (
    agentName: string,
    channelId?: string,
  ) => Promise<Record<string, string>>;
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  emitEvent?: (event: unknown) => Promise<void>;
  stopAgent?: (agentName: string) => Promise<void>;
  ensureLifecycleChannel?: (agentName: string) => Promise<string>;
  channelRecentMemoryIntervalMs: number;
  channelFullMemoryIntervalMs: number;
  crossRecentMemoryIntervalMs: number;
  crossFullMemoryIntervalMs: number;
  maxConsecutiveFailures?: number;
  failureBackoffBaseMs?: number;
};

type FailureState = {
  agentName: string;
  count: number;
  nextAllowedAt: number;
};

function shouldRunMemoryMaintenance(agent: Agent): boolean {
  const mode = agent.memoryContextMode ?? "PER_CHANNEL_CROSS_CHANNEL";
  return mode === "PER_CHANNEL_CROSS_CHANNEL";
}

function lifecycleChannelName(agentName: string): string {
  return `agent.lifecycle.${agentName}`;
}

function isLifecycleChannel(channel: ChannelRecord): boolean {
  return String(channel.name ?? "").startsWith("agent.lifecycle.");
}

function readEmptySummaryDetails(
  error: unknown,
): MemorySummaryEmptyErrorDetails | null {
  if (!(error instanceof Error)) return null;
  const candidate = error as Error & {
    code?: unknown;
    details?: MemorySummaryEmptyErrorDetails;
  };
  if (candidate.code !== "MEMORY_SUMMARY_EMPTY" || !candidate.details) return null;
  return candidate.details;
}

export function createMaintenanceLoop(deps: Dependencies) {
  const maintenanceInFlight = new Map<string, Promise<void>>();
  const channelRecentLastRunAtByChannel = new Map<string, number>();
  const channelFullLastRunAtByChannel = new Map<string, number>();
  const crossRecentLastRunAtByAgent = new Map<string, number>();
  const crossFullLastRunAtByAgent = new Map<string, number>();
  const failureStateByTask = new Map<string, FailureState>();

  const maxConsecutiveFailures =
    deps.maxConsecutiveFailures !== undefined
      ? Math.max(0, Math.floor(deps.maxConsecutiveFailures))
      : DEFAULT_MAX_CONSECUTIVE_FAILURES;
  const failureBackoffBaseMs =
    deps.failureBackoffBaseMs !== undefined && deps.failureBackoffBaseMs >= 0
      ? Math.floor(deps.failureBackoffBaseMs)
      : DEFAULT_FAILURE_BACKOFF_BASE_MS;

  function isInFailureBackoff(taskKey: string, now: number): boolean {
    const state = failureStateByTask.get(taskKey);
    return Boolean(state && now < state.nextAllowedAt);
  }

  function recordTaskSuccess(taskKey: string) {
    failureStateByTask.delete(taskKey);
  }

  async function recordTaskFailure(input: {
    agent: Agent;
    taskKey: string;
    purpose: string;
    channelId?: string;
    auditChannelId?: string;
    error: unknown;
    now: number;
  }): Promise<boolean> {
    const previousCount = failureStateByTask.get(input.taskKey)?.count ?? 0;
    const consecutiveFailures = previousCount + 1;
    const backoffMs =
      failureBackoffBaseMs > 0
        ? Math.min(
            failureBackoffBaseMs * 2 ** (consecutiveFailures - 1),
            MAX_FAILURE_BACKOFF_MS,
          )
        : 0;
    failureStateByTask.set(input.taskKey, {
      agentName: input.agent.name,
      count: consecutiveFailures,
      nextAllowedAt: input.now + backoffMs,
    });

    const shouldStopAgent =
      maxConsecutiveFailures > 0 && consecutiveFailures >= maxConsecutiveFailures;
    let stoppedAgent = false;
    let stopError: string | undefined;

    if (shouldStopAgent && deps.stopAgent) {
      try {
        await deps.stopAgent(input.agent.name);
        stoppedAgent = true;
      } catch (err) {
        stopError = err instanceof Error ? err.message : String(err);
        console.error(
          `runner failed to stop ${input.agent.name} after repeated memory maintenance errors`,
          err,
        );
      }
    }

    if (deps.emitEvent) {
      let targetAuditChannelId = input.auditChannelId;
      if (!targetAuditChannelId && deps.ensureLifecycleChannel) {
        try {
          targetAuditChannelId = await deps.ensureLifecycleChannel(input.agent.name);
        } catch {
          // Fall back to emitting without a channelId if lifecycle channel lookup fails.
        }
      }
      const emptyDetails = readEmptySummaryDetails(input.error);
      try {
        await deps.emitEvent({
          type: "audit.memory.maintenance.failed",
          source: "system:runner:memory",
          status: "DELIVERED",
          ...(targetAuditChannelId ? { channelId: targetAuditChannelId } : {}),
          payload: {
            agentName: input.agent.name,
            modelId: input.agent.modelId,
            purpose: input.purpose,
            ...(input.channelId ? { channelId: input.channelId } : {}),
            error:
              input.error instanceof Error
                ? input.error.message
                : String(input.error),
            ...(emptyDetails
              ? {
                  errorCode: "MEMORY_SUMMARY_EMPTY",
                  ...(emptyDetails.maxTokens !== undefined
                    ? { maxTokens: emptyDetails.maxTokens }
                    : {}),
                  ...(emptyDetails.finishReason
                    ? { finishReason: emptyDetails.finishReason }
                    : {}),
                  ...(emptyDetails.inputTokens !== undefined
                    ? { inputTokens: emptyDetails.inputTokens }
                    : {}),
                  ...(emptyDetails.outputTokens !== undefined
                    ? { outputTokens: emptyDetails.outputTokens }
                    : {}),
                  ...(emptyDetails.reasoningTokens !== undefined
                    ? { reasoningTokens: emptyDetails.reasoningTokens }
                    : {}),
                }
              : {}),
            consecutiveFailures,
            maxConsecutiveFailures,
            stoppedAgent,
            ...(stopError ? { stopError } : {}),
            failedAt: Date.now(),
          },
        });
      } catch (emitErr) {
        console.warn(
          `runner failed to record memory maintenance failure event for ${input.agent.name}`,
          emitErr,
        );
      }
    }

    return shouldStopAgent;
  }

  async function runAgentMaintenancePass(agent: Agent) {
    if (!shouldRunMemoryMaintenance(agent)) return;
    const channels = await deps.listChannels();
    const injectionEnvByChannel = new Map<string, Record<string, string>>();
    const ensureInjectionEnv = async (
      channelId: string,
    ): Promise<Record<string, string>> => {
      const cached = injectionEnvByChannel.get(channelId);
      if (cached) return cached;
      const env = withRealtimeHostProviderEnvFallback(
        agent,
        await deps.getPackageSecretsEnv(agent.name, channelId),
      );
      injectionEnvByChannel.set(channelId, env);
      return env;
    };
    const subscribedChannels = channels.filter(
      (channel) =>
        Boolean(channel.id) &&
        !channel.archivedAt &&
        isAgentSubscribed(channel, agent.name),
    );
    const summarizableChannels = subscribedChannels.filter(
      (channel) => !isLifecycleChannel(channel),
    );
    const subscribedChannelIds = summarizableChannels
      .map((channel) => channel.id)
      .filter((channelId): channelId is string => Boolean(channelId));
    let crossMemoryEnv: Record<string, string> | null = null;
    const crossMemoryAuditChannelId = subscribedChannels.find(
      (channel) => channel.id && channel.name === lifecycleChannelName(agent.name),
    )?.id;
    const ensureCrossMemoryEnv = async (): Promise<Record<string, string>> => {
      if (crossMemoryEnv) return crossMemoryEnv;
      crossMemoryEnv = withRealtimeHostProviderEnvFallback(
        agent,
        await deps.getPackageSecretsEnv(agent.name, crossMemoryAuditChannelId),
      );
      return crossMemoryEnv;
    };
    const now = Date.now();
    let updatedAnyChannelRecent = false;
    let updatedAnyChannelFull = false;
    for (const channel of summarizableChannels) {
      if (!channel.id) continue;
      const channelKey = `${agent.name}::${channel.id}`;
      const channelRecentTaskKey = `memory.channel.recent::${channelKey}`;
      const channelFullTaskKey = `memory.channel.full::${channelKey}`;
      const channelRecentLastRun =
        channelRecentLastRunAtByChannel.get(channelKey) ?? 0;
      const channelFullLastRun = channelFullLastRunAtByChannel.get(channelKey) ?? 0;
      const shouldRunChannelRecent =
        now - channelRecentLastRun >= deps.channelRecentMemoryIntervalMs &&
        !isInFailureBackoff(channelRecentTaskKey, now);
      const shouldRunChannelFull =
        now - channelFullLastRun >= deps.channelFullMemoryIntervalMs &&
        !isInFailureBackoff(channelFullTaskKey, now);
      if (!shouldRunChannelRecent && !shouldRunChannelFull) continue;
      // Failed attempts still count toward the interval; otherwise a model that
      // cannot summarize would be retried (and audit secrets) on every poll.
      if (shouldRunChannelRecent) {
        channelRecentLastRunAtByChannel.set(channelKey, now);
        try {
          const result = await refreshChannelRecentMemory({
            agent,
            channelId: channel.id,
            apiFetch: deps.apiFetch,
            getEnv: () => ensureInjectionEnv(channel.id),
          });
          recordTaskSuccess(channelRecentTaskKey);
          if (result && result.updatedAt > channelRecentLastRun) {
            updatedAnyChannelRecent = true;
          }
        } catch (error) {
          console.warn(
            `runner maintenance failed for ${agent.name} channel=${channel.id}`,
            error,
          );
          const halted = await recordTaskFailure({
            agent,
            taskKey: channelRecentTaskKey,
            purpose: "memory.channel.recent",
            channelId: channel.id,
            auditChannelId: crossMemoryAuditChannelId,
            error,
            now,
          });
          if (halted) return;
        }
      }
      if (shouldRunChannelFull) {
        channelFullLastRunAtByChannel.set(channelKey, now);
        try {
          const result = await refreshChannelFullMemory({
            agent,
            channelId: channel.id,
            apiFetch: deps.apiFetch,
            getEnv: () => ensureInjectionEnv(channel.id),
          });
          recordTaskSuccess(channelFullTaskKey);
          if (result && result.updatedAt > channelFullLastRun) {
            updatedAnyChannelFull = true;
          }
        } catch (error) {
          console.warn(
            `runner maintenance failed for ${agent.name} channel=${channel.id}`,
            error,
          );
          const halted = await recordTaskFailure({
            agent,
            taskKey: channelFullTaskKey,
            purpose: "memory.channel.full",
            channelId: channel.id,
            auditChannelId: crossMemoryAuditChannelId,
            error,
            now,
          });
          if (halted) return;
        }
      }
    }

    const crossRecentTaskKey = `memory.cross.recent::${agent.name}`;
    const crossFullTaskKey = `memory.cross.full::${agent.name}`;
    const crossRecentLastRun = crossRecentLastRunAtByAgent.get(agent.name) ?? 0;
    const crossFullLastRun = crossFullLastRunAtByAgent.get(agent.name) ?? 0;
    const shouldRunCrossRecent =
      (updatedAnyChannelRecent ||
        now - crossRecentLastRun >= deps.crossRecentMemoryIntervalMs) &&
      !isInFailureBackoff(crossRecentTaskKey, now);
    const shouldRunCrossFull =
      (updatedAnyChannelFull ||
        now - crossFullLastRun >= deps.crossFullMemoryIntervalMs) &&
      !isInFailureBackoff(crossFullTaskKey, now);
    if (subscribedChannelIds.length === 0) return;
    if (shouldRunCrossRecent) {
      try {
        await refreshCrossChannelRecentMemory({
          agent,
          channelIds: subscribedChannelIds,
          apiFetch: deps.apiFetch,
          getEnv: ensureCrossMemoryEnv,
        });
        recordTaskSuccess(crossRecentTaskKey);
      } catch (error) {
        console.warn(`runner cross recent memory failed for ${agent.name}`, error);
        const halted = await recordTaskFailure({
          agent,
          taskKey: crossRecentTaskKey,
          purpose: "memory.cross.recent",
          auditChannelId: crossMemoryAuditChannelId,
          error,
          now,
        });
        if (halted) return;
      } finally {
        crossRecentLastRunAtByAgent.set(agent.name, now);
      }
    }
    if (shouldRunCrossFull) {
      try {
        await refreshCrossChannelFullMemory({
          agent,
          channelIds: subscribedChannelIds,
          apiFetch: deps.apiFetch,
          getEnv: ensureCrossMemoryEnv,
        });
        recordTaskSuccess(crossFullTaskKey);
      } catch (error) {
        console.warn(`runner cross full memory failed for ${agent.name}`, error);
        const halted = await recordTaskFailure({
          agent,
          taskKey: crossFullTaskKey,
          purpose: "memory.cross.full",
          auditChannelId: crossMemoryAuditChannelId,
          error,
          now,
        });
        if (halted) return;
      } finally {
        crossFullLastRunAtByAgent.set(agent.name, now);
      }
    }
  }

  function schedule(agent: Agent) {
    if (maintenanceInFlight.has(agent.name)) return;
    const task = runAgentMaintenancePass(agent)
      .catch((error) => {
        console.warn(`runner maintenance pass failed for ${agent.name}`, error);
      })
      .finally(() => {
        if (maintenanceInFlight.get(agent.name) === task) {
          maintenanceInFlight.delete(agent.name);
        }
      });
    maintenanceInFlight.set(agent.name, task);
  }

  function clearAgent(agentName: string) {
    maintenanceInFlight.delete(agentName);
    crossRecentLastRunAtByAgent.delete(agentName);
    crossFullLastRunAtByAgent.delete(agentName);
    for (const key of [...channelRecentLastRunAtByChannel.keys()]) {
      if (!key.startsWith(`${agentName}::`)) continue;
      channelRecentLastRunAtByChannel.delete(key);
      channelFullLastRunAtByChannel.delete(key);
    }
    for (const [key, state] of [...failureStateByTask.entries()]) {
      if (state.agentName === agentName) {
        failureStateByTask.delete(key);
      }
    }
  }

  async function awaitInFlight() {
    if (maintenanceInFlight.size === 0) return;
    await Promise.allSettled([...maintenanceInFlight.values()]);
  }

  return {
    schedule,
    clearAgent,
    awaitInFlight,
  };
}
