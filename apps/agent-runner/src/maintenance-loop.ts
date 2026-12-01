import {
  refreshChannelFullMemory,
  refreshChannelRecentMemory,
  refreshCrossChannelFullMemory,
  refreshCrossChannelRecentMemory,
} from "./context-maintenance";
import { isAgentSubscribed, type ChannelRecord } from "./models/channel";
import { withRealtimeHostProviderEnvFallback } from "./realtime-provider-env";
import type { Agent } from "./types";

type Dependencies = {
  listChannels: () => Promise<ChannelRecord[]>;
  getPackageSecretsEnv: (
    agentName: string,
    channelId?: string,
  ) => Promise<Record<string, string>>;
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  channelRecentMemoryIntervalMs: number;
  channelFullMemoryIntervalMs: number;
  crossRecentMemoryIntervalMs: number;
  crossFullMemoryIntervalMs: number;
  maxConcurrentPasses?: number;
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

export function createMaintenanceLoop(deps: Dependencies) {
  const maxConcurrentPasses = deps.maxConcurrentPasses ?? 1;
  if (
    maxConcurrentPasses !== Infinity &&
    (!Number.isInteger(maxConcurrentPasses) || maxConcurrentPasses < 1)
  ) {
    throw new Error("maxConcurrentPasses must be a positive integer");
  }
  let activePasses = 0;
  const waiting: Array<() => void> = [];
  const acquire = async () => {
    if (activePasses >= maxConcurrentPasses) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else {
      activePasses += 1;
    }
  };
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else activePasses -= 1;
  };
  const maintenanceInFlight = new Map<string, Promise<void>>();
  const channelRecentLastRunAtByChannel = new Map<string, number>();
  const channelFullLastRunAtByChannel = new Map<string, number>();
  const crossRecentLastRunAtByAgent = new Map<string, number>();
  const crossFullLastRunAtByAgent = new Map<string, number>();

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
      const channelRecentLastRun =
        channelRecentLastRunAtByChannel.get(channelKey) ?? 0;
      const channelFullLastRun = channelFullLastRunAtByChannel.get(channelKey) ?? 0;
      const shouldRunChannelRecent =
        now - channelRecentLastRun >= deps.channelRecentMemoryIntervalMs;
      const shouldRunChannelFull =
        now - channelFullLastRun >= deps.channelFullMemoryIntervalMs;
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
          if (result && result.updatedAt > channelRecentLastRun) {
            updatedAnyChannelRecent = true;
          }
        } catch (error) {
          console.warn(
            `runner maintenance failed for ${agent.name} channel=${channel.id}`,
            error,
          );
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
          if (result && result.updatedAt > channelFullLastRun) {
            updatedAnyChannelFull = true;
          }
        } catch (error) {
          console.warn(
            `runner maintenance failed for ${agent.name} channel=${channel.id}`,
            error,
          );
        }
      }
    }

    const crossRecentLastRun = crossRecentLastRunAtByAgent.get(agent.name) ?? 0;
    const crossFullLastRun = crossFullLastRunAtByAgent.get(agent.name) ?? 0;
    const shouldRunCrossRecent =
      updatedAnyChannelRecent ||
      now - crossRecentLastRun >= deps.crossRecentMemoryIntervalMs;
    const shouldRunCrossFull =
      updatedAnyChannelFull ||
      now - crossFullLastRun >= deps.crossFullMemoryIntervalMs;
    if (subscribedChannelIds.length === 0) return;
    if (shouldRunCrossRecent) {
      try {
        await refreshCrossChannelRecentMemory({
          agent,
          channelIds: subscribedChannelIds,
          apiFetch: deps.apiFetch,
          getEnv: ensureCrossMemoryEnv,
        });
      } catch (error) {
        console.warn(`runner cross recent memory failed for ${agent.name}`, error);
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
      } catch (error) {
        console.warn(`runner cross full memory failed for ${agent.name}`, error);
      } finally {
        crossFullLastRunAtByAgent.set(agent.name, now);
      }
    }
  }

  function schedule(agent: Agent) {
    if (maintenanceInFlight.has(agent.name)) return;
    const task = (async () => {
      await acquire();
      try {
        await runAgentMaintenancePass(agent);
      } finally {
        release();
      }
    })()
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
