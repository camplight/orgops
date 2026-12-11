import type { Hono } from "hono";
import { and, eq, inArray } from "drizzle-orm";
import { schema, type OrgOpsDrizzleDb } from "@orgops/db";

type RequestUser = {
  username?: string;
  runnerScope?: {
    mode?: string;
    tokenId?: string;
    allowedRunnerId?: string;
    allowedAgentName?: string;
  };
};

/** A live reply snapshot a runner streams while an agent writes; never stored. */
export type ReplyDraftData = {
  draftId: string;
  agentName: string;
  channelId: string;
  triggerEventId: string;
  attempt: number;
  seq: number;
  text: string;
  state: "streaming" | "discarded";
};

export type ReplyDraftAuthorizationInput = {
  runnerId: string;
  user: RequestUser | null;
  agentName: string;
  channelId: string;
};

const MAX_REPLY_DRAFT_TEXT_CHARS = 16_000;
const MAX_REPLY_DRAFT_ID_CHARS = 256;

type Socket = {
  send: (data: string) => void;
  close?: (code: number, reason: string) => void;
};

type RunnerEventWakeup = {
  eventId: string;
  eventType: string;
  agentName: string;
  channelId?: string;
  createdAt: number;
  deliverAt?: number;
};

type RunnerSocketMessage =
  | { type: "hello"; runnerId: string }
  | { type: "pong"; now: number }
  | { type: "event.available"; runnerId: string; events: RunnerEventWakeup[] }
  | { type: "error"; message: string };

type EventRow = {
  id: string;
  type: string;
  channel_id?: string | null;
  created_at: number;
  deliver_at?: number | null;
};

type RunnerSocketDeps = {
  orm: OrgOpsDrizzleDb;
  upgradeWebSocket: (createEvents: any) => any;
  resolveRequestUser: (c: any) => RequestUser | null;
  /** Whether this runner connection may stream drafts for the agent in the channel. */
  authorizeReplyDraft?: (input: ReplyDraftAuthorizationInput) => boolean;
  /** Fans a draft out to channel viewers; must not touch the event log. */
  publishReplyDraft?: (draft: ReplyDraftData) => void;
};

function scopedRunnerIdFor(user: RequestUser | null | undefined) {
  return user?.runnerScope?.mode === "SCOPED"
    ? user.runnerScope.allowedRunnerId?.trim() ?? ""
    : "";
}

function send(ws: Socket, message: RunnerSocketMessage) {
  ws.send(JSON.stringify(message));
}

function boundedId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= MAX_REPLY_DRAFT_ID_CHARS ? trimmed : null;
}

function boundedCount(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1_000_000
    ? value
    : null;
}

export function parseReplyDraftMessage(message: unknown): ReplyDraftData | null {
  if (!message || typeof message !== "object") return null;
  const record = message as Record<string, unknown>;
  const draftId = boundedId(record.draftId);
  const agentName = boundedId(record.agentName);
  const channelId = boundedId(record.channelId);
  const triggerEventId = boundedId(record.triggerEventId);
  const attempt = boundedCount(record.attempt);
  const seq = boundedCount(record.seq);
  const state = record.state === "streaming" || record.state === "discarded" ? record.state : null;
  if (
    !draftId ||
    !agentName ||
    !channelId ||
    !triggerEventId ||
    attempt === null ||
    seq === null ||
    !state ||
    typeof record.text !== "string"
  ) {
    return null;
  }
  return {
    draftId,
    agentName,
    channelId,
    triggerEventId,
    attempt,
    seq,
    text: state === "discarded" ? "" : record.text.slice(0, MAX_REPLY_DRAFT_TEXT_CHARS),
    state,
  };
}

/**
 * Drafts may only come from the runner the agent is assigned to (or, for an agent no
 * runner is assigned to, from any runner, since any runner may run it), for a channel the
 * agent participates in and the runner token may post to. Scoped runner tokens are
 * further limited to their allowed agent. Decisions are cached briefly because a
 * draft stream sends several messages per second.
 */
const RUNNER_TOKEN_RECHECK_MS = 1_000;

export function createReplyDraftAuthorizer(deps: {
  orm: OrgOpsDrizzleDb;
  canPostToChannel: (user: RequestUser | null, channelId: string) => boolean;
  ttlMs?: number;
  now?: () => number;
}) {
  const ttlMs = deps.ttlMs ?? 5_000;
  const now = deps.now ?? Date.now;
  const cache = new Map<string, { allowed: boolean; expiresAt: number }>();

  function check(input: ReplyDraftAuthorizationInput): boolean {
    const user = input.user;
    if (user?.username !== "runner") return false;
    const scope = user.runnerScope;
    if (scope?.mode === "SCOPED") {
      if (scope.allowedRunnerId && scope.allowedRunnerId !== input.runnerId) return false;
      if (scope.allowedAgentName && scope.allowedAgentName !== input.agentName) return false;
    }
    const agent = deps.orm
      .select({ assignedRunnerId: schema.agents.assigned_runner_id })
      .from(schema.agents)
      .where(eq(schema.agents.name, input.agentName))
      .get() as { assignedRunnerId: string | null } | undefined;
    const assignedRunnerId = agent?.assignedRunnerId?.trim();
    if (!agent || (assignedRunnerId && assignedRunnerId !== input.runnerId)) return false;
    const subscription = deps.orm
      .select({ channelId: schema.channelSubscriptions.channel_id })
      .from(schema.channelSubscriptions)
      .where(
        and(
          eq(schema.channelSubscriptions.channel_id, input.channelId),
          eq(schema.channelSubscriptions.subscriber_type, "AGENT"),
          eq(schema.channelSubscriptions.subscriber_id, input.agentName),
        ),
      )
      .get();
    if (!subscription) return false;
    return deps.canPostToChannel(user, input.channelId);
  }

  return function authorizeReplyDraft(input: ReplyDraftAuthorizationInput): boolean {
    const scope = input.user?.runnerScope;
    const key = [
      input.runnerId,
      scope?.mode ?? "",
      scope?.tokenId ?? "",
      input.agentName,
      input.channelId,
    ].join("\u0000");
    const at = now();
    const cached = cache.get(key);
    if (cached && cached.expiresAt > at) return cached.allowed;
    const allowed = check(input);
    if (cache.size >= 1_000) cache.clear();
    cache.set(key, { allowed, expiresAt: at + ttlMs });
    return allowed;
  };
}

export function createRunnerSocketHub(deps: RunnerSocketDeps) {
  const socketsByRunner = new Map<string, Set<Socket>>();
  const deferredTimers = new Set<ReturnType<typeof setTimeout>>();

  function addSocket(runnerId: string, ws: Socket) {
    const sockets = socketsByRunner.get(runnerId) ?? new Set<Socket>();
    sockets.add(ws);
    socketsByRunner.set(runnerId, sockets);
  }

  function removeSocket(runnerId: string, ws: Socket) {
    const sockets = socketsByRunner.get(runnerId);
    if (!sockets) return;
    sockets.delete(ws);
    if (sockets.size === 0) socketsByRunner.delete(runnerId);
  }

  function touchRunner(runnerId: string) {
    deps.orm
      .update(schema.runnerNodes)
      .set({ updated_at: Date.now(), last_seen_at: Date.now() })
      .where(eq(schema.runnerNodes.id, runnerId))
      .run();
  }

  function publish(runnerId: string, events: RunnerEventWakeup[]) {
    const sockets = socketsByRunner.get(runnerId);
    if (!sockets?.size || events.length === 0) return;
    const message: RunnerSocketMessage = { type: "event.available", runnerId, events };
    const payload = JSON.stringify(message);
    for (const ws of sockets) ws.send(payload);
  }

  function publishAtDeliveryTime(runnerId: string, events: RunnerEventWakeup[]) {
    const dueNow: RunnerEventWakeup[] = [];
    const byDeliverAt = new Map<number, RunnerEventWakeup[]>();
    const now = Date.now();
    for (const event of events) {
      if (!event.deliverAt || event.deliverAt <= now) {
        dueNow.push(event);
        continue;
      }
      const bucket = byDeliverAt.get(event.deliverAt) ?? [];
      bucket.push(event);
      byDeliverAt.set(event.deliverAt, bucket);
    }
    publish(runnerId, dueNow);
    for (const [deliverAt, bucket] of byDeliverAt) {
      const timer = setTimeout(() => {
        deferredTimers.delete(timer);
        publish(runnerId, bucket);
      }, Math.max(0, deliverAt - Date.now()));
      deferredTimers.add(timer);
    }
  }

  function registerRoutes(app: Hono<any>) {
    app.get(
      "/api/runners/:id/ws",
      deps.upgradeWebSocket((c: any) => {
        const runnerId = c.req.param("id");
        const user = deps.resolveRequestUser(c);
        // A token revoked while its socket is open stops being honoured for drafts: the
        // token is checked again before a draft when the last check is a second old.
        let checkedAt = Date.now();
        const stillAuthorized = (ws: Socket) => {
          const at = Date.now();
          if (at - checkedAt < RUNNER_TOKEN_RECHECK_MS) return true;
          checkedAt = at;
          const current = deps.resolveRequestUser(c);
          const same =
            current?.username === "runner" &&
            (current.runnerScope?.tokenId ?? "") === (user?.runnerScope?.tokenId ?? "");
          if (!same) ws.close?.(1008, "Runner token no longer valid");
          return same;
        };
        const scopedRunnerId = scopedRunnerIdFor(user);
        const authorized =
          user?.username === "runner" &&
          (!scopedRunnerId || scopedRunnerId === runnerId);
        let accepted = false;
        const accept = (ws: Socket) => {
          if (accepted) return true;
          if (!authorized) {
            ws.close?.(1008, "Unauthorized runner socket");
            return false;
          }
          accepted = true;
          addSocket(runnerId, ws);
          touchRunner(runnerId);
          send(ws, { type: "hello", runnerId });
          return true;
        };

        return {
          onOpen: (_event: unknown, ws: Socket) => {
            accept(ws);
          },
          onMessage: (event: { data: string | Uint8Array }, ws: Socket) => {
            if (!accept(ws)) return;
            let message: unknown;
            try {
              message = JSON.parse(event.data.toString());
            } catch {
              return send(ws, { type: "error", message: "Invalid message" });
            }
            if (message && typeof message === "object" && (message as { type?: unknown }).type === "ping") {
              touchRunner(runnerId);
              return send(ws, { type: "pong", now: Date.now() });
            }
            if (
              message &&
              typeof message === "object" &&
              (message as { type?: unknown }).type === "reply.draft"
            ) {
              // Fire-and-forget from the runner: invalid or unauthorized drafts are dropped.
              const draft = parseReplyDraftMessage(message);
              if (!draft || !deps.publishReplyDraft || !deps.authorizeReplyDraft) return;
              if (!stillAuthorized(ws)) return;
              if (
                !deps.authorizeReplyDraft({
                  runnerId,
                  user,
                  agentName: draft.agentName,
                  channelId: draft.channelId,
                })
              ) {
                return;
              }
              deps.publishReplyDraft(draft);
            }
          },
          onClose: (_event: unknown, ws: Socket) => {
            removeSocket(runnerId, ws);
          },
        };
      }),
    );
  }

  function notifyEvent(row: EventRow, recipientAgents: string[]) {
    if (recipientAgents.length === 0) return;
    const assignments = deps.orm
      .select({
        name: schema.agents.name,
        assignedRunnerId: schema.agents.assigned_runner_id,
      })
      .from(schema.agents)
      .where(inArray(schema.agents.name, recipientAgents))
      .all() as Array<{ name: string; assignedRunnerId: string | null }>;

    const byRunner = new Map<string, RunnerEventWakeup[]>();
    for (const assignment of assignments) {
      const runnerId = assignment.assignedRunnerId?.trim();
      if (!runnerId) continue;
      const bucket = byRunner.get(runnerId) ?? [];
      bucket.push({
        eventId: row.id,
        eventType: row.type,
        agentName: assignment.name,
        channelId: row.channel_id ?? undefined,
        createdAt: row.created_at,
        deliverAt: row.deliver_at ?? undefined,
      });
      byRunner.set(runnerId, bucket);
    }

    for (const [runnerId, events] of byRunner) {
      publishAtDeliveryTime(runnerId, events);
    }
  }

  function close() {
    for (const timer of deferredTimers) clearTimeout(timer);
    deferredTimers.clear();
    socketsByRunner.clear();
  }

  return { registerRoutes, notifyEvent, close };
}
