import type { Hono } from "hono";
import { and, desc, eq, inArray } from "drizzle-orm";
import { schema, type OrgOpsDrizzleDb } from "@orgops/db";
import type { AccessControl, RequestUser } from "./access";

const TURN_LIFECYCLE_TYPES = [
  "agent.turn.started",
  "agent.turn.completed",
  "agent.turn.failed",
] as const;

type TurnDeps = {
  orm: OrgOpsDrizzleDb;
  jsonResponse: (c: any, data: unknown, status?: number) => Response;
  eventRowToApi: (row: any) => unknown;
  insertEvent: (input: any) => any;
  access: AccessControl;
};

function requestSource(user: RequestUser | undefined): string {
  if (user?.sourceAgentName) return `agent:${user.sourceAgentName}`;
  if (user?.username && user.username !== "runner") return `human:${user.username}`;
  return "system:runner";
}

function triggerEventId(row: { payload_json?: unknown }): string | null {
  try {
    const payload = JSON.parse(String(row.payload_json ?? "{}"));
    return typeof payload?.triggerEventId === "string" && payload.triggerEventId
      ? payload.triggerEventId
      : null;
  } catch {
    return null;
  }
}

export function registerTurnRoutes(app: Hono<any>, deps: TurnDeps) {
  const { orm, jsonResponse, eventRowToApi, insertEvent, access } = deps;

  function findActiveTurnForAgent(channelId: string, agentName: string) {
    const latest = orm
      .select()
      .from(schema.events)
      .where(
        and(
          eq(schema.events.channel_id, channelId),
          eq(schema.events.source, `agent:${agentName}`),
          inArray(schema.events.type, [...TURN_LIFECYCLE_TYPES]),
        ),
      )
      .orderBy(desc(schema.events.created_at))
      .limit(1)
      .get() as any;
    const trigger = latest?.type === "agent.turn.started" ? triggerEventId(latest) : null;
    if (!latest || !trigger) return null;
    return {
      agentName,
      triggerEventId: trigger,
      startedEventId: String(latest.id),
      startedAt: Number(latest.created_at ?? 0),
    };
  }

  function listActiveTurnsInChannel(channelId: string) {
    const subscribed = orm
      .select({ agentName: schema.channelSubscriptions.subscriber_id })
      .from(schema.channelSubscriptions)
      .where(
        and(
          eq(schema.channelSubscriptions.channel_id, channelId),
          eq(schema.channelSubscriptions.subscriber_type, "AGENT"),
        ),
      )
      .all() as Array<{ agentName: string }>;
    const active: Array<{
      agentName: string;
      triggerEventId: string;
      startedEventId: string;
      startedAt: number;
    }> = [];
    for (const row of subscribed) {
      const found = findActiveTurnForAgent(channelId, row.agentName);
      if (found) active.push(found);
    }
    return active;
  }

  function requestTurnCancel(
    user: RequestUser | undefined,
    channelId: string,
    active: { agentName: string; triggerEventId: string; startedEventId: string },
  ) {
    const idempotencyKey = `turn:cancel:${active.agentName}:${channelId}:${active.startedEventId}`;
    const existing = orm
      .select()
      .from(schema.events)
      .where(eq(schema.events.idempotency_key, idempotencyKey))
      .get();
    if (existing) return existing;
    return insertEvent({
      type: "agent.turn.cancel_requested",
      source: requestSource(user),
      channelId,
      payload: {
        targetAgentName: active.agentName,
        triggerEventId: active.triggerEventId,
        requestedBy: requestSource(user),
      },
      idempotencyKey,
    });
  }

  // Lists all currently running agent turns in a channel.
  app.get("/api/channels/:id/active-turns", (c) => {
    const channelId = c.req.param("id").trim();
    const user = c.get("user") as RequestUser | undefined;
    if (!access.canViewChannel(user, channelId)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const activeTurns = listActiveTurnsInChannel(channelId);
    return jsonResponse(c, { channelId, activeTurns });
  });

  // Channel kill switch: stops all running agent turns in a channel (or one specific agentName).
  app.post("/api/channels/:id/stop", async (c) => {
    const channelId = c.req.param("id").trim();
    const user = c.get("user") as RequestUser | undefined;
    if (!access.canPostToChannel(user, channelId)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    let body: Record<string, unknown> = {};
    try {
      const text = await c.req.text();
      if (text.trim()) {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        }
      }
    } catch {
      return jsonResponse(c, { error: "Invalid JSON" }, 400);
    }
    const targetAgentName =
      typeof body.agentName === "string" && body.agentName.trim()
        ? body.agentName.trim()
        : null;

    const activeTurns = listActiveTurnsInChannel(channelId).filter(
      (turn) => !targetAgentName || turn.agentName === targetAgentName,
    );

    const cancelled = activeTurns.map((active) => {
      const row = requestTurnCancel(user, channelId, active);
      return {
        agentName: active.agentName,
        triggerEventId: active.triggerEventId,
        event: eventRowToApi(row),
      };
    });

    return jsonResponse(
      c,
      {
        ok: true,
        channelId,
        cancelledCount: cancelled.length,
        cancelled,
      },
      cancelled.length > 0 ? 202 : 200,
    );
  });

  // Records a request to stop the agent's running CLASSIC or WRAPPED turn in one channel. The event gives
  // the agent a pending receipt, so the runner socket wakes the agent's runner, which ends the
  // turn the event names. The event itself never wakes an agent.
  app.post("/api/agents/:name/turns/cancel", async (c) => {
    const agentName = c.req.param("name").trim();
    let body: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse((await c.req.text()) || "{}");
      body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      body = null;
    }
    if (!body) return jsonResponse(c, { error: "Invalid JSON" }, 400);
    const channelId = typeof body.channelId === "string" ? body.channelId.trim() : "";
    if (!agentName || !channelId) return jsonResponse(c, { error: "channelId is required" }, 400);
    const user = c.get("user") as RequestUser | undefined;
    if (!access.canPostToChannel(user, channelId)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const membership = orm
      .select({ channelId: schema.channelSubscriptions.channel_id })
      .from(schema.channelSubscriptions)
      .where(
        and(
          eq(schema.channelSubscriptions.channel_id, channelId),
          eq(schema.channelSubscriptions.subscriber_type, "AGENT"),
          eq(schema.channelSubscriptions.subscriber_id, agentName),
        ),
      )
      .get();
    if (!membership) {
      return jsonResponse(
        c,
        { error: `Agent "${agentName}" is not subscribed to channel "${channelId}"` },
        404,
      );
    }
    const active = findActiveTurnForAgent(channelId, agentName);
    if (!active) {
      return jsonResponse(c, { error: "The agent has no running turn in this channel" }, 409);
    }
    const row = requestTurnCancel(user, channelId, active);
    return jsonResponse(c, eventRowToApi(row), 202);
  });
}
