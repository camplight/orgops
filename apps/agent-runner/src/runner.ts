import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { getRegisteredOrgOpsPlugins, loadOrgOpsPlugins } from "@orgops/schemas";
import { resolveSkillRoots } from "@orgops/skills";
import { stopAllRunningProcesses } from "./tools/shell";
import { createChannelLoopManager } from "./channel-loop";
import { createTurnCancellations, listBusyChannelEvents } from "./turn-cancel";
import { shouldHandleEventForAgent } from "./event-routing";
import { clearDrainMarkers, drainRunner } from "./drain";
import { reconcileOrphanedTurns, recoverTriggerEvent } from "./orphaned-turns";
import { createMaintenanceLoop } from "./maintenance-loop";
import { stopAllRlmChildren } from "./rlm-process";
import { createRunnerState } from "./runner/state";
import { createRunnerApi } from "./runner/api";
import { createPollScheduler } from "./runner/poll-scheduler";
import {
  createRunnerSocketClient,
  type RunnerSocketWakeup,
} from "./runner/socket";
import {
  clearAgentIntentWatch,
  collectDueIntentTimeouts,
  ingestIntentEvents,
} from "./intent-watchdog";
import {
  agentChannelKey,
  shouldSuppressProcessLifecycleTrigger,
} from "./turn-trigger-filter";
import {
  boundCurrentEventMessages,
  createTurnExecutor,
  filterEventsDueForPrompt,
  reconcileLateInjectedMessages,
  resolveAgentClassicMaxModelSteps,
  resolveAgentLlmCallTimeoutMs,
  resolveAgentMemoryContextMode,
  separateCurrentBatchFromHistory,
} from "./turn-executor";
import {
  ensureWrappedAgentReady,
  stopAllWrappedRuntimes,
  stopWrappedAgentRuntime,
} from "./wrapped-runtime";
import { buildModelMessages } from "./prompt-composer";
import { createWorkspacePublicationSync } from "./workspace-publication-sync";
import { createRealtimeVoiceManager } from "./realtime-voice";
import type { Agent, Event } from "./types";

const API_URL = process.env.ORGOPS_API_URL ?? "http://localhost:8787";
const PROJECT_ROOT = (() => {
  const envRoot = process.env.ORGOPS_PROJECT_ROOT;
  if (envRoot) return envRoot;
  const cwd = process.cwd();
  const candidate = resolve(cwd, "../..");
  return existsSync(join(candidate, "package.json")) ? candidate : cwd;
})();
const SKILL_ROOTS = resolveSkillRoots(PROJECT_ROOT);
const RUNNER_ID_FILE = process.env.ORGOPS_RUNNER_ID_FILE
  ? resolve(PROJECT_ROOT, process.env.ORGOPS_RUNNER_ID_FILE)
  : resolve(PROJECT_ROOT, ".agent-runner-id");
const HEARTBEAT_INTERVAL_MS = 5000;
const DEFAULT_CHANNEL_RECENT_MEMORY_INTERVAL_MS = 10_000;
const DEFAULT_CHANNEL_FULL_MEMORY_INTERVAL_MS = 60_000;
const DEFAULT_CROSS_RECENT_MEMORY_INTERVAL_MS = 15_000;
const DEFAULT_CROSS_FULL_MEMORY_INTERVAL_MS = 120_000;
const DEFAULT_MEMORY_MAX_CONSECUTIVE_FAILURES = 3;
const DEFAULT_LLM_CALL_TIMEOUT_MS = 10_800_000;
const DEFAULT_AGENT_INTENT_TIMEOUT_MS = 45_000;
const DEFAULT_AGENT_INTENT_MAX_TIMEOUTS = 3;
const DEFAULT_WORKSPACE_PUBLICATION_SYNC_INTERVAL_MS = 2000;
const DEFAULT_RUNNER_POLL_FALLBACK_INTERVAL_MS = 15_000;

function readPositiveIntEnv(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

const LLM_CALL_TIMEOUT_MS = readPositiveIntEnv(
  process.env.ORGOPS_LLM_CALL_TIMEOUT_MS,
  DEFAULT_LLM_CALL_TIMEOUT_MS,
);
const CHANNEL_RECENT_MEMORY_INTERVAL_MS = readPositiveIntEnv(
  process.env.ORGOPS_CHANNEL_RECENT_MEMORY_INTERVAL_MS,
  DEFAULT_CHANNEL_RECENT_MEMORY_INTERVAL_MS,
);
const CHANNEL_FULL_MEMORY_INTERVAL_MS = readPositiveIntEnv(
  process.env.ORGOPS_CHANNEL_FULL_MEMORY_INTERVAL_MS,
  DEFAULT_CHANNEL_FULL_MEMORY_INTERVAL_MS,
);
const CROSS_RECENT_MEMORY_INTERVAL_MS = readPositiveIntEnv(
  process.env.ORGOPS_CROSS_RECENT_MEMORY_INTERVAL_MS,
  DEFAULT_CROSS_RECENT_MEMORY_INTERVAL_MS,
);
const CROSS_FULL_MEMORY_INTERVAL_MS = readPositiveIntEnv(
  process.env.ORGOPS_CROSS_FULL_MEMORY_INTERVAL_MS,
  DEFAULT_CROSS_FULL_MEMORY_INTERVAL_MS,
);
const MEMORY_MAX_CONSECUTIVE_FAILURES = readPositiveIntEnv(
  process.env.ORGOPS_MEMORY_MAX_CONSECUTIVE_FAILURES,
  DEFAULT_MEMORY_MAX_CONSECUTIVE_FAILURES,
);
const AGENT_INTENT_TIMEOUT_MS = readPositiveIntEnv(
  process.env.ORGOPS_AGENT_INTENT_TIMEOUT_MS,
  DEFAULT_AGENT_INTENT_TIMEOUT_MS,
);
const AGENT_INTENT_MAX_TIMEOUTS = readPositiveIntEnv(
  process.env.ORGOPS_AGENT_INTENT_MAX_TIMEOUTS,
  DEFAULT_AGENT_INTENT_MAX_TIMEOUTS,
);
const WORKSPACE_PUBLICATION_SYNC_INTERVAL_MS = readPositiveIntEnv(
  process.env.ORGOPS_WORKSPACE_PUBLICATION_SYNC_INTERVAL_MS,
  DEFAULT_WORKSPACE_PUBLICATION_SYNC_INTERVAL_MS,
);
const RUNNER_POLL_FALLBACK_INTERVAL_MS = readPositiveIntEnv(
  process.env.ORGOPS_RUNNER_POLL_FALLBACK_INTERVAL_MS,
  DEFAULT_RUNNER_POLL_FALLBACK_INTERVAL_MS,
);

const state = createRunnerState();
const api = createRunnerApi({
  apiUrl: API_URL,
  runnerToken: process.env.ORGOPS_RUNNER_TOKEN ?? "dev-runner-token",
  heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
  runnerIdFile: RUNNER_ID_FILE,
  runnerState: state,
});
const cachedAgents = new Map<string, Agent>();
const pendingRemovals = new Set<string>();
const pendingSocketWakeups = new Map<string, Set<string>>();
let fullPollRequested = true;
let wakeResolver: (() => void) | null = null;

function wakeRunnerLoop() {
  const resolve = wakeResolver;
  wakeResolver = null;
  resolve?.();
}

function enqueueSocketWakeups(events: RunnerSocketWakeup[]) {
  for (const event of events) {
    if (!event.channelId) {
      fullPollRequested = true;
      continue;
    }
    const channels = pendingSocketWakeups.get(event.agentName) ?? new Set<string>();
    channels.add(event.channelId);
    pendingSocketWakeups.set(event.agentName, channels);
  }
  wakeRunnerLoop();
}

function waitForRunnerWakeup(timeoutMs: number) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      if (wakeResolver === resolveWakeup) wakeResolver = null;
      resolve();
    }, timeoutMs);
    const resolveWakeup = () => {
      clearTimeout(timer);
      resolve();
    };
    wakeResolver = resolveWakeup;
  });
}

const runnerSocket = createRunnerSocketClient({
  apiUrl: API_URL,
  runnerToken: process.env.ORGOPS_RUNNER_TOKEN ?? "dev-runner-token",
  getRunnerId: () => state.registeredRunnerId,
  onWakeup: enqueueSocketWakeups,
});
// Stop events reach the running turn they name; see turn-cancel.ts.
const turnCancellations = createTurnCancellations();
const handleTurn = createTurnExecutor({
  projectRoot: PROJECT_ROOT,
  turnCancellations,
  skillRoots: SKILL_ROOTS,
  llmCallTimeoutMs: LLM_CALL_TIMEOUT_MS,
  // Live reply drafts (agents with streamReplies) ride the wake socket; they are dropped while it is disconnected.
  replyDrafts: { send: (message) => runnerSocket.send(message) },
  runtimeAuth: {
    apiBaseUrl: API_URL,
    runnerToken: process.env.ORGOPS_RUNNER_TOKEN ?? "dev-runner-token",
  },
  api: {
    apiFetch: api.apiFetch,
    emitEvent: api.emitEvent,
    listChannels: api.listChannels,
    getChannelRecord: api.getChannelRecord,
    getChannelParticipationValidationError: api.getChannelParticipationValidationError,
    getPackageSecretsEnv: api.getPackageSecretsEnv,
    ensureLifecycleChannel: api.ensureLifecycleChannel,
  },
});
const maintenanceLoop = createMaintenanceLoop({
  listChannels: api.listChannels,
  getPackageSecretsEnv: api.getPackageSecretsEnv,
  apiFetch: api.apiFetch,
  emitEvent: api.emitEvent,
  stopAgent: api.stopAgent,
  ensureLifecycleChannel: api.ensureLifecycleChannel,
  channelRecentMemoryIntervalMs: CHANNEL_RECENT_MEMORY_INTERVAL_MS,
  channelFullMemoryIntervalMs: CHANNEL_FULL_MEMORY_INTERVAL_MS,
  crossRecentMemoryIntervalMs: CROSS_RECENT_MEMORY_INTERVAL_MS,
  crossFullMemoryIntervalMs: CROSS_FULL_MEMORY_INTERVAL_MS,
  maxConsecutiveFailures: MEMORY_MAX_CONSECUTIVE_FAILURES,
});
const realtimeVoice = createRealtimeVoiceManager({
  api: {
    apiFetch: api.apiFetch,
    emitEvent: api.emitEvent,
    getPackageSecretsEnv: api.getPackageSecretsEnv,
    getChannelRecord: api.getChannelRecord,
  },
  skillRoots: SKILL_ROOTS,
});
const workspacePublicationSync = createWorkspacePublicationSync({
  apiFetch: api.apiFetch,
  getRunnerId: () => state.registeredRunnerId,
  intervalMs: WORKSPACE_PUBLICATION_SYNC_INTERVAL_MS,
});

const channelLoopManager = createChannelLoopManager({
  shouldIsolateTurn: (event) =>
    getRegisteredOrgOpsPlugins().some((plugin) => Boolean(plugin.shouldIsolateTurn?.(event))),
  processBatch: async (agent, channelId, channelEvents) => {
    const key = agentChannelKey(agent.name, channelId);
    const startedAt = Date.now();
    state.recentTurnWindows.set(key, {
      startedAt,
      completedAt: startedAt,
    });
    try {
      const turnResult = await handleTurn(agent, channelEvents);
      const handledIds = turnResult?.handledEventIds?.length
        ? turnResult.handledEventIds
        : channelEvents.map((event) => event.id);
      const acknowledgements = await Promise.allSettled(
        handledIds.map((eventId) => api.acknowledgeEvent(agent.name, eventId)),
      );
      for (const acknowledgement of acknowledgements) {
        if (acknowledgement.status === "rejected") {
          console.error("runner.event_ack_failed", summarizeError(acknowledgement.reason));
        }
      }
      for (const plugin of getRegisteredOrgOpsPlugins()) {
        if (!plugin.onTurnComplete) continue;
        try {
          await plugin.onTurnComplete({
            agent,
            channelId,
            events: channelEvents,
            outcome: "completed",
            apiFetch: api.apiFetch,
            emitEvent: api.emitEvent,
          });
        } catch (pluginError) {
          console.error(`runner.plugin.onTurnComplete_failed (${plugin.name})`, summarizeError(pluginError));
        }
      }
    } finally {
      const existing = state.recentTurnWindows.get(key);
      if (!existing) return;
      existing.completedAt = Date.now();
      state.recentTurnWindows.set(key, existing);
    }
  },
  onBatchError: async (agent, channelIdFromLoop, channelEvents, error) => {
    const triggerEvent = channelEvents[channelEvents.length - 1];
    const channelId = triggerEvent?.channelId ?? channelIdFromLoop;
    if (triggerEvent && channelId) {
      await api.emitEvent({
        type: "agent.turn.failed",
        source: `agent:${agent.name}`,
        channelId,
        payload: {
          triggerEventId: triggerEvent.id,
          eventCount: channelEvents.length,
          error: String(error),
        },
      });
    }
    for (const plugin of getRegisteredOrgOpsPlugins()) {
      if (!plugin.onTurnComplete) continue;
      try {
        await plugin.onTurnComplete({
          agent,
          channelId,
          events: channelEvents,
          outcome: "failed",
          error,
          apiFetch: api.apiFetch,
          emitEvent: api.emitEvent,
        });
      } catch (pluginError) {
        console.error(`runner.plugin.onTurnComplete_failed (${plugin.name})`, summarizeError(pluginError));
      }
    }
    for (const event of channelEvents) {
      await api.failEvent(agent.name, event.id, error);
    }
  },
});

async function ensureWorkspace(agent: Agent) {
  const workspacePath = agent.workspacePath.startsWith("/")
    ? agent.workspacePath
    : resolve(PROJECT_ROOT, agent.workspacePath);
  mkdirSync(workspacePath, { recursive: true });
  agent.workspacePath = workspacePath;
}

function bootstrapKeyFor(agent: Agent) {
  return agent.mode === "WRAPPED" ? JSON.stringify(agent.wrappedConfig ?? {}) : "classic";
}

async function pollAgent(
  agent: Agent,
  options: { onlyChannelIds?: Set<string> } = {},
) {
  if (
    state.registeredRunnerId &&
    agent.assignedRunnerId &&
    agent.assignedRunnerId !== state.registeredRunnerId
  ) {
    return;
  }
  if (agent.desiredState !== "RUNNING") {
    state.heartbeats.delete(agent.name);
    state.bootstrappedAgents.delete(agent.name);
    state.bootstrappedAgentKeys.delete(agent.name);
    clearAgentIntentWatch(state.intentWatch, agent.name);
    maintenanceLoop.clearAgent(agent.name);
    turnCancellations.cancelAgent(agent.name);
    await realtimeVoice.endAgentCalls(agent.name);
    if ((agent.mode ?? "CLASSIC") === "WRAPPED") {
      await stopWrappedAgentRuntime(agent.name);
    }
    if (agent.runtimeState !== "STOPPED") {
      await api.patchAgentState(agent.name, { runtimeState: "STOPPED" });
    }
    return;
  }
  await ensureWorkspace(agent);
  const now = Date.now();
  const wasAlreadyRunning = agent.runtimeState === "RUNNING";
  const shouldRebootstrap = agent.runtimeState === "STARTING";
  if (shouldRebootstrap) {
    state.bootstrappedAgents.delete(agent.name);
    state.bootstrappedAgentKeys.delete(agent.name);
    if ((agent.mode ?? "CLASSIC") === "WRAPPED") {
      await stopWrappedAgentRuntime(agent.name);
    }
  }
  const previousHeartbeatAt = state.heartbeats.get(agent.name) ?? 0;
  const needsHeartbeat = now - previousHeartbeatAt >= HEARTBEAT_INTERVAL_MS;
  if (agent.runtimeState !== "RUNNING" || needsHeartbeat) {
    await api.patchAgentState(agent.name, {
      runtimeState: "RUNNING",
      lastHeartbeatAt: now,
    });
    state.heartbeats.set(agent.name, now);
  }
  const bootstrapKey = bootstrapKeyFor(agent);
  function stillCurrent() {
    const latest = cachedAgents.get(agent.name);
    return (
      latest?.desiredState === "RUNNING" &&
      !pendingRemovals.has(agent.name) &&
      latest.assignedRunnerId === agent.assignedRunnerId &&
      bootstrapKeyFor(latest) === bootstrapKey
    );
  }
  if (
    !state.bootstrappedAgents.has(agent.name) ||
    state.bootstrappedAgentKeys.get(agent.name) !== bootstrapKey
  ) {
    try {
      if ((agent.mode ?? "CLASSIC") === "WRAPPED") {
        await stopWrappedAgentRuntime(agent.name);
        await ensureWrappedAgentReady(
          {
            projectRoot: PROJECT_ROOT,
            api: {
              apiFetch: api.apiFetch,
              emitEvent: api.emitEvent,
              ensureLifecycleChannel: api.ensureLifecycleChannel,
              getPackageSecretsEnv: api.getPackageSecretsEnv,
            },
          },
          agent,
        );
      } else {
        await api.emitStartupEvent(agent, { restarted: wasAlreadyRunning });
      }
      state.bootstrappedAgents.add(agent.name);
      state.bootstrappedAgentKeys.set(agent.name, bootstrapKey);
    } catch (error) {
      console.error(`failed to emit startup event for ${agent.name}`, error);
    }
  }
  // The roster may have changed while wrapped startup was awaiting its handshake.
  if (!stillCurrent()) return;
  if (
    (agent.mode ?? "CLASSIC") !== "WRAPPED" &&
    resolveAgentMemoryContextMode(agent) === "PER_CHANNEL_CROSS_CHANNEL"
  ) {
    maintenanceLoop.schedule(agent);
  }
  const channels = await api.listChannels();
  const subscribedChannelIds = channels
    .filter((channel) =>
      (channel.participants ?? []).some(
        (participant) =>
          String(participant.subscriberType ?? "").toUpperCase() === "AGENT" &&
          participant.subscriberId === agent.name,
      ),
    )
    .map((channel) => channel.id)
    .filter((channelId): channelId is string => Boolean(channelId))
    .filter((channelId) => !options.onlyChannelIds || options.onlyChannelIds.has(channelId));
  const pendingBuckets = await Promise.all(
    subscribedChannelIds.map(async (channelId) => {
      if (channelLoopManager.isChannelBusy(agent.name, channelId)) {
        // Call setup and Stop requests must not wait for a running text turn to finish.
        return listBusyChannelEvents(api.listPendingEventsForAgentChannel, agent.name, channelId);
      }
      return api.listPendingEventsForAgentChannel(agent.name, channelId);
    }),
  );
  const polledEvents = pendingBuckets.flat();
  // A Stop ends the turn it names; it never starts a turn (agent.turn.* events do not wake agents).
  for (const event of polledEvents) turnCancellations.request(event);
  const events = realtimeVoice.consume(agent, polledEvents);
  const remainingEventIds = new Set(events.map((event) => event.id));
  await Promise.all(
    polledEvents
      .filter((event) => !remainingEventIds.has(event.id))
      .map((event) => api.acknowledgeEvent(agent.name, event.id)),
  );
  ingestIntentEvents({
    intents: state.intentWatch,
    agentName: agent.name,
    events,
    defaultTimeoutMs: AGENT_INTENT_TIMEOUT_MS,
  });
  const dueIntentTimeouts = collectDueIntentTimeouts({
    intents: state.intentWatch,
    agentName: agent.name,
    channelIds: subscribedChannelIds,
    nowMs: Date.now(),
    maxTimeoutsPerIntent: AGENT_INTENT_MAX_TIMEOUTS,
  });
  for (const due of dueIntentTimeouts) {
    await api.emitEvent({
      type: "agent.intent.timeout",
      source: "system:runner:intent-watchdog",
      channelId: due.channelId,
      payload: {
        targetAgentName: agent.name,
        intentId: due.intentId,
        intentMessageEventId: due.messageEventId,
        label: due.label,
        timeoutMs: due.timeoutMs,
        timeoutCount: due.timeoutCount,
        text: `Intent "${due.label}" has not been acted on yet. Continue by taking a concrete next action now.`,
      },
    });
  }
  const pendingByChannel = new Map<string, Event[]>();
  for (const event of events) {
    const channelId = event.channelId;
    if (!channelId) continue;
    const recentWindow = state.recentTurnWindows.get(
      agentChannelKey(agent.name, channelId),
    );
    if (
      shouldSuppressProcessLifecycleTrigger({
        agentName: agent.name,
        event,
        recentWindow,
      })
    ) {
      await api.acknowledgeEvent(agent.name, event.id);
      continue;
    }
    if (!shouldHandleEventForAgent(agent, event)) {
      await api.acknowledgeEvent(agent.name, event.id);
      continue;
    }
    const bucket = pendingByChannel.get(channelId) ?? [];
    bucket.push(event);
    pendingByChannel.set(channelId, bucket);
  }
  if (!stillCurrent()) return;
  for (const channelEvents of pendingByChannel.values()) {
    channelEvents.sort((left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0));
    channelLoopManager.enqueue(agent, channelEvents);
  }
}

async function removeAgent(agentName: string) {
  state.heartbeats.delete(agentName);
  state.bootstrappedAgents.delete(agentName);
  state.bootstrappedAgentKeys.delete(agentName);
  clearAgentIntentWatch(state.intentWatch, agentName);
  maintenanceLoop.clearAgent(agentName);
  turnCancellations.cancelAgent(agentName);
  await realtimeVoice.endAgentCalls(agentName, "agent_removed");
  await stopWrappedAgentRuntime(agentName);
}

async function pollOrRemoveAgent(agentName: string, onlyChannelIds?: Set<string>) {
  // Even if the name reappears during a slow startup, clean up the old runtime first.
  if (pendingRemovals.delete(agentName)) await removeAgent(agentName);
  const agent = cachedAgents.get(agentName);
  if (agent) await pollAgent(agent, { onlyChannelIds });
}

function summarizeError(error: unknown) {
  const err = error as Error | undefined;
  return {
    name: err?.name,
    message: err?.message ?? String(error),
  };
}

export async function shouldHandleEvent(agent: Agent, event: Event) {
  return shouldHandleEventForAgent(agent, event);
}

export async function loop() {
  clearDrainMarkers();
  const pluginLoad = await loadOrgOpsPlugins({ baseDir: PROJECT_ROOT });
  for (const err of pluginLoad.errors) {
    console.error(`runner.plugin.load_failed ${err.spec}: ${err.error}`);
  }
  const drainMs = Math.max(
    0,
    Number(process.env.ORGOPS_RUNNER_DRAIN_MS ?? 30_000) || 0,
  );
  let shuttingDown = false;
  let shutdownSignal: NodeJS.Signals | null = null;
  let shutdownStartedAt = 0;
  const onShutdownSignal = (signal: NodeJS.Signals) => {
    shuttingDown = true;
    shutdownSignal = signal;
    shutdownStartedAt = Date.now();
    setTimeout(() => {
      console.warn("runner.shutdown_timeout", { signal });
      process.exit(0);
    }, Math.max(4_000, drainMs + 10_000)).unref();
  };
  const onSigint = () => onShutdownSignal("SIGINT");
  const onSigterm = () => onShutdownSignal("SIGTERM");
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);

  while (!shuttingDown && !state.registeredRunnerId) {
    try {
      const runnerId = await api.registerRunnerIdentity();
      await api.sendRunnerHeartbeat(true);
      console.log(`runner registered as ${runnerId}`);
    } catch (error) {
      console.error("runner.registration_failed", summarizeError(error));
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  runnerSocket.start();
  const polls = createPollScheduler(pollOrRemoveAgent, (agentName, error) => {
    console.error("runner.poll_agent_failed", { agentName, ...summarizeError(error) });
  });
  let nextFallbackPollAt = 0;
  let orphanedTurnsReconciled = false;

  while (!shuttingDown) {
    try {
      await api.sendRunnerHeartbeat();
      const now = Date.now();
      if (fullPollRequested || now >= nextFallbackPollAt) {
        fullPollRequested = false;
        nextFallbackPollAt = now + RUNNER_POLL_FALLBACK_INTERVAL_MS;
        const agents = await api.listAgents();
        if (!orphanedTurnsReconciled) {
          orphanedTurnsReconciled = true;
          await reconcileOrphanedTurns(
            { apiFetch: api.apiFetch, emitEvent: api.emitEvent },
            agents,
          );
        }
        const previousNames = [...cachedAgents.keys()];
        cachedAgents.clear();
        for (const agent of agents) cachedAgents.set(agent.name, agent);
        for (const name of previousNames) {
          if (!cachedAgents.has(name)) {
            pendingRemovals.add(name);
            polls.schedule(name);
          }
        }
        for (const agent of agents) polls.schedule(agent.name);
      }
      for (const [name, channels] of pendingSocketWakeups) {
        if (cachedAgents.has(name)) polls.schedule(name, channels);
        else fullPollRequested = true;
      }
      pendingSocketWakeups.clear();
      if (cachedAgents.size > 0) {
        await workspacePublicationSync.sync([...cachedAgents.values()]);
      }
    } catch (error) {
      console.error("runner.loop_iteration_failed", summarizeError(error));
    }
    if (shuttingDown) break;
    if (!fullPollRequested && pendingSocketWakeups.size === 0) {
      await waitForRunnerWakeup(1000);
    }
  }

  runnerSocket.stop();
  await polls.close();
  process.off("SIGINT", onSigint);
  process.off("SIGTERM", onSigterm);
  await drainRunner(
    {
      loops: channelLoopManager,
      onDeadlineCut: async (inFlightBatches) => {
        for (const plugin of getRegisteredOrgOpsPlugins()) {
          if (!plugin.onDrain) continue;
          try {
            await plugin.onDrain({
              inFlightBatches,
              apiFetch: api.apiFetch,
              emitEvent: api.emitEvent,
            });
          } catch (error) {
            console.error(`runner.plugin.onDrain_failed (${plugin.name})`, summarizeError(error));
          }
        }
      },
      resend: async (agent, trigger) => {
        await recoverTriggerEvent(
          { apiFetch: api.apiFetch, emitEvent: api.emitEvent },
          `agent:${agent.name}`,
          trigger,
          { paused: true },
        );
      },
    },
    {
      drainMs,
      startedAt: shutdownStartedAt || Date.now(),
    },
  );
  await maintenanceLoop.awaitInFlight();
  await realtimeVoice.endAll();
  const wrappedShutdownSummary = await stopAllWrappedRuntimes();
  if (wrappedShutdownSummary.stopped > 0) {
    console.log(
      `runner shutdown (${shutdownSignal ?? "STOP"}): stopped ${wrappedShutdownSummary.stopped} wrapped sidecar(s)`,
    );
  }
  stopAllRlmChildren();
  const processShutdownSummary = await stopAllRunningProcesses();
  if (processShutdownSummary.processCount > 0) {
    console.log(
      `runner shutdown (${shutdownSignal ?? "STOP"}): stopped ${processShutdownSummary.terminated} process(es), killed ${processShutdownSummary.killed}`,
    );
  }
  try {
    const rtc = await import("@livekit/rtc-node");
    await Promise.race([
      Promise.resolve(rtc.dispose()),
      new Promise((resolve) => setTimeout(resolve, 1_000)),
    ]);
  } catch {}
}

export {
  boundCurrentEventMessages,
  buildModelMessages,
  filterEventsDueForPrompt,
  reconcileLateInjectedMessages,
  resolveAgentClassicMaxModelSteps,
  resolveAgentLlmCallTimeoutMs,
  resolveAgentMemoryContextMode,
  separateCurrentBatchFromHistory,
};
