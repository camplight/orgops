import { collectPluginRecoverableEventTypes } from "@orgops/schemas";
import type { Agent, Event } from "./types";

const TURN_EVENT_LIMIT = 500;

export type ReconcileApi = {
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  emitEvent: (event: {
    type: string;
    source: string;
    channelId?: string;
    payload?: unknown;
    idempotencyKey?: string;
  }) => Promise<void>;
};

export function getRecoverableEventTypes(
  env: Record<string, string | undefined> = process.env,
): Set<string> {
  const types = collectPluginRecoverableEventTypes();
  const raw = env.ORGOPS_RECOVERABLE_EVENT_TYPES?.trim();
  if (raw) {
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (trimmed) types.add(trimmed);
    }
  }
  return types;
}

export function handoffOf(
  events: Event[],
  recoverableTypes: Set<string> = getRecoverableEventTypes(),
): Event | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (recoverableTypes.has(events[i]!.type)) return events[i];
  }
  return events[events.length - 1];
}

function isTurnEvent(event: unknown): event is Event {
  const candidate = event as Partial<Event> | null;
  return Boolean(
    candidate &&
      typeof candidate.id === "string" &&
      typeof candidate.type === "string" &&
      candidate.type.startsWith("agent.turn.") &&
      typeof candidate.channelId === "string",
  );
}

/**
 * Returns the newest `agent.turn.*` per channel that is still `agent.turn.started`,
 * meaning the runner process died before writing `completed` or `failed`.
 */
export function findOrphanedTurns(events: unknown[]): Event[] {
  const newestByChannel = new Map<string, Event>();
  for (const event of events) {
    if (!isTurnEvent(event)) continue;
    const channelId = event.channelId as string;
    const current = newestByChannel.get(channelId);
    if (!current || (event.createdAt ?? 0) > (current.createdAt ?? 0)) {
      newestByChannel.set(channelId, event);
    }
  }
  return [...newestByChannel.values()].filter(
    (event) => event.type === "agent.turn.started",
  );
}

async function readTrigger(
  api: ReconcileApi,
  triggerEventId: unknown,
): Promise<Event | null> {
  if (typeof triggerEventId !== "string" || !triggerEventId) return null;
  try {
    const res = await api.apiFetch(
      `/api/events/${encodeURIComponent(triggerEventId)}`,
    );
    if (!res.ok) return null;
    return (await res.json()) as Event;
  } catch (error) {
    console.error(`runner.orphaned_turns.trigger_read_failed ${triggerEventId}`, error);
    return null;
  }
}

export async function recoverTriggerEvent(
  api: ReconcileApi,
  agentSource: string,
  trigger: Event | null,
  options: {
    paused?: boolean;
    recoverableTypes?: Set<string>;
  } = {},
): Promise<boolean> {
  const recoverableTypes = options.recoverableTypes ?? getRecoverableEventTypes();
  if (!trigger || !trigger.channelId || !recoverableTypes.has(trigger.type)) {
    return false;
  }
  const payload =
    trigger.payload && typeof trigger.payload === "object" && !Array.isArray(trigger.payload)
      ? (trigger.payload as Record<string, unknown>)
      : {};
  const { pausedForRestart: _ignored, ...carried } = payload;
  try {
    await api.emitEvent({
      type: trigger.type,
      source: trigger.source,
      channelId: trigger.channelId,
      payload: {
        ...carried,
        restartRetryOf: trigger.id,
        ...(options.paused ? { pausedForRestart: true } : {}),
      },
      idempotencyKey: `restart-retry:${trigger.id}`,
    });
    console.warn(
      `runner.orphaned_turns.retried ${trigger.type} ${trigger.id} for ${agentSource}`,
    );
    return true;
  } catch (error) {
    console.error(
      `runner.orphaned_turns.retry_failed ${trigger.type} ${trigger.id}`,
      error,
    );
    return false;
  }
}

/**
 * Closes any `agent.turn.started` turns left open when this runner last died,
 * scoped strictly to agents assigned to this runner.
 */
export async function reconcileOrphanedTurns(
  api: ReconcileApi,
  agents: Agent[],
  options: { recoverableTypes?: Set<string> } = {},
): Promise<number> {
  const recoverableTypes = options.recoverableTypes ?? getRecoverableEventTypes();
  let closed = 0;
  for (const agent of agents) {
    const source = `agent:${agent.name}`;
    let events: unknown[];
    try {
      const res = await api.apiFetch(
        `/api/events?typePrefix=agent.turn.&source=${encodeURIComponent(source)}` +
          `&order=desc&limit=${TURN_EVENT_LIMIT}`,
      );
      if (!res.ok) continue;
      const parsed: unknown = await res.json();
      events = Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      console.error(`runner.orphaned_turns.read_failed for ${agent.name}`, error);
      continue;
    }

    for (const started of findOrphanedTurns(events)) {
      const payload =
        started.payload && typeof started.payload === "object"
          ? (started.payload as Record<string, unknown>)
          : {};
      try {
        await api.emitEvent({
          type: "agent.turn.failed",
          source,
          channelId: started.channelId,
          payload: {
            triggerEventId: payload.triggerEventId,
            eventCount: payload.eventCount,
            orphanedTurnEventId: started.id,
            error: "runner restarted before the turn ended",
          },
          idempotencyKey: `orphan-close:${started.id}`,
        });
        closed += 1;
        console.warn(
          `runner.orphaned_turns.closed ${agent.name} in ${started.channelId} (turn started ${started.id})`,
        );
        const trigger = await readTrigger(
          api,
          payload.handoffEventId ?? payload.triggerEventId,
        );
        await recoverTriggerEvent(api, source, trigger, { recoverableTypes });
      } catch (error) {
        console.error(`runner.orphaned_turns.emit_failed for ${agent.name}`, error);
      }
    }
  }
  return closed;
}
