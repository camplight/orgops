import { isRunnerDraining } from "./drain";
import type { Agent, Event } from "./types";

type WorkerState = {
  key: string;
  agent: Agent;
  channelId: string;
  queue: Map<string, Event>;
  running: boolean;
  currentBatch: Event[] | null;
  starts: number;
};

type CreateChannelLoopManagerInput = {
  processBatch: (agent: Agent, channelId: string, events: Event[]) => Promise<void>;
  shouldIsolateTurn?: (event: Event) => boolean;
  onBatchError?: (
    agent: Agent,
    channelId: string,
    events: Event[],
    error: unknown,
  ) => Promise<void>;
  /** While the runner drains on shutdown no new batch starts. Defaults to the drain state. */
  isDraining?: () => boolean;
};

export type InFlightBatch = {
  agent: Agent;
  channelId: string;
  events: Event[];
};

export type ChannelLoopManager = ReturnType<typeof createChannelLoopManager>;

function workerKey(agentName: string, channelId: string) {
  return `${agentName}::${channelId}`;
}

export function createChannelLoopManager(input: CreateChannelLoopManagerInput) {
  const workers = new Map<string, WorkerState>();
  const workerStartCounts = new Map<string, number>();
  const idleWaiters = new Set<() => void>();

  const notifyIfIdle = () => {
    const anyActive = [...workers.values()].some((w) => w.running || w.queue.size > 0);
    if (!anyActive && idleWaiters.size > 0) {
      for (const resolve of idleWaiters) resolve();
      idleWaiters.clear();
    }
  };

  const popNextBatch = (state: WorkerState): Event[] => {
    const sorted = [...state.queue.values()].sort((left, right) => {
      const leftTs = left.createdAt ?? 0;
      const rightTs = right.createdAt ?? 0;
      return leftTs - rightTs;
    });
    if (sorted.length === 0) return [];
    if (!input.shouldIsolateTurn) {
      state.queue.clear();
      return sorted;
    }
    const batch: Event[] = [];
    for (const event of sorted) {
      if (input.shouldIsolateTurn(event)) {
        if (batch.length === 0) {
          batch.push(event);
          state.queue.delete(event.id);
        }
        break;
      }
      batch.push(event);
      state.queue.delete(event.id);
    }
    return batch;
  };

  const startWorker = (key: string) => {
    const state = workers.get(key);
    if (!state || state.running) return;
    state.running = true;
    state.starts += 1;
    workerStartCounts.set(key, (workerStartCounts.get(key) ?? 0) + 1);
    void (async () => {
      while (true) {
        if ((input.isDraining ?? isRunnerDraining)()) {
          // Leave queued events PENDING on the API; the next runner instance picks them up.
          if (state.queue.size > 0) {
            console.warn(
              `runner.drain.skip_queued ${state.agent.name} ${state.channelId} ${state.queue.size} event(s)`,
            );
          }
          state.queue.clear();
          break;
        }
        const batch = popNextBatch(state);
        if (batch.length === 0) break;
        state.currentBatch = batch;
        try {
          await input.processBatch(state.agent, state.channelId, batch);
        } catch (error) {
          if (input.onBatchError) {
            try {
              await input.onBatchError(state.agent, state.channelId, batch, error);
            } catch (handlerError) {
              // The runner has no unhandledRejection handler; a throw here would kill the process.
              console.error(
                `runner.batch_error_handler_failed ${state.agent.name} ${state.channelId}`,
                handlerError,
              );
            }
          }
        } finally {
          state.currentBatch = null;
        }
      }
    })().finally(() => {
      const latest = workers.get(key);
      if (!latest) {
        notifyIfIdle();
        return;
      }
      latest.running = false;
      latest.currentBatch = null;
      if (latest.queue.size === 0) {
        workers.delete(key);
        notifyIfIdle();
        return;
      }
      startWorker(key);
    });
  };

  return {
    enqueue(agent: Agent, events: Event[]) {
      const touched = new Set<string>();
      for (const event of events) {
        const channelId = event.channelId;
        if (!channelId) continue;
        const key = workerKey(agent.name, channelId);
        const state = workers.get(key) ?? {
          key,
          agent,
          channelId,
          queue: new Map<string, Event>(),
          running: false,
          currentBatch: null,
          starts: 0,
        };
        state.agent = agent;
        state.queue.set(event.id, event);
        workers.set(key, state);
        touched.add(key);
      }
      for (const key of touched) startWorker(key);
    },
    activeWorkerCount() {
      return [...workers.values()].filter((worker) => worker.running).length;
    },
    inFlightBatches(): InFlightBatch[] {
      const result: InFlightBatch[] = [];
      for (const worker of workers.values()) {
        if (worker.running && worker.currentBatch && worker.currentBatch.length > 0) {
          result.push({
            agent: worker.agent,
            channelId: worker.channelId,
            events: worker.currentBatch,
          });
        }
      }
      return result;
    },
    async awaitIdle(deadlineMs: number): Promise<boolean> {
      const isIdle = () =>
        ![...workers.values()].some((worker) => worker.running || worker.queue.size > 0);
      if (isIdle()) return true;
      const remaining = deadlineMs - Date.now();
      if (remaining <= 0) return false;
      return new Promise<boolean>((resolve) => {
        let settled = false;
        const onIdle = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(true);
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          idleWaiters.delete(onIdle);
          resolve(isIdle());
        }, remaining);
        timer.unref?.();
        idleWaiters.add(onIdle);
      });
    },
    workerStarts(agentName: string, channelId: string) {
      return workerStartCounts.get(workerKey(agentName, channelId)) ?? 0;
    },
    isChannelBusy(agentName: string, channelId: string) {
      const state = workers.get(workerKey(agentName, channelId));
      if (!state) return false;
      return state.running || state.queue.size > 0;
    },
  };
}
