import { randomUUID } from "node:crypto";
import type { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { schema, type OrgOpsDrizzleDb } from "@orgops/db";
import type { AccessControl, RequestUser } from "./access";

export type ErrorEscalationConfig = {
  enabled: boolean;
  targetAgentName: string;
  targetChannelId: string | null;
  escalateTurnFailed: boolean;
  escalateDeadlettered: boolean;
  cooldownMs: number;
  updatedAt: number | null;
};

type ErrorEscalationDeps = {
  orm: OrgOpsDrizzleDb;
  access: AccessControl;
  jsonResponse: (c: any, data: unknown, status?: number) => Response;
  requireAuth: (c: any, next: any) => Response | Promise<Response | void> | void;
  insertEvent: (input: any) => any;
  registerEventObserver: (
    observer: (input: any, row: any) => void,
  ) => void;
};

const updateSettingsSchema = z.object({
  enabled: z.boolean(),
  targetAgentName: z.string().trim().min(1).max(120),
  targetChannelId: z.string().trim().min(1).nullable().optional(),
  escalateTurnFailed: z.boolean().optional(),
  escalateDeadlettered: z.boolean().optional(),
  cooldownMs: z.number().int().min(0).max(24 * 60 * 60 * 1000).optional(),
});

function truncate(text: string, maxLen: number): string {
  const compact = text.trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, Math.max(0, maxLen - 3))}...`;
}

export function registerErrorEscalationRoutes(app: Hono, deps: ErrorEscalationDeps) {
  const { orm, access, jsonResponse, requireAuth, insertEvent, registerEventObserver } = deps;

  const recentEscalations = new Map<string, number>();

  function readSettings(): ErrorEscalationConfig {
    const row = orm
      .select()
      .from(schema.errorEscalationSettings)
      .where(eq(schema.errorEscalationSettings.id, 1))
      .get();
    if (!row) {
      return {
        enabled: false,
        targetAgentName: "system",
        targetChannelId: null,
        escalateTurnFailed: true,
        escalateDeadlettered: true,
        cooldownMs: 300_000,
        updatedAt: null,
      };
    }
    return {
      enabled: Boolean(row.enabled),
      targetAgentName: row.target_agent_name,
      targetChannelId: row.target_channel_id ?? null,
      escalateTurnFailed: Boolean(row.escalate_turn_failed),
      escalateDeadlettered: Boolean(row.escalate_deadlettered),
      cooldownMs: row.cooldown_ms,
      updatedAt: row.updated_at,
    };
  }

  function ensureEscalationChannel(targetAgentName: string, configuredChannelId: string | null): string | null {
    if (configuredChannelId) {
      const existing = orm
        .select({ id: schema.channels.id })
        .from(schema.channels)
        .where(eq(schema.channels.id, configuredChannelId))
        .get();
      if (existing) {
        orm
          .insert(schema.channelSubscriptions)
          .values({
            channel_id: existing.id,
            subscriber_type: "AGENT",
            subscriber_id: targetAgentName,
          })
          .onConflictDoNothing()
          .run();
        return existing.id;
      }
    }

    const channelName = `support.incidents.${targetAgentName}`;
    const existingByName = orm
      .select({ id: schema.channels.id })
      .from(schema.channels)
      .where(eq(schema.channels.name, channelName))
      .get();
    if (existingByName) {
      orm
        .insert(schema.channelSubscriptions)
        .values({
          channel_id: existingByName.id,
          subscriber_type: "AGENT",
          subscriber_id: targetAgentName,
        })
        .onConflictDoNothing()
        .run();
      return existingByName.id;
    }

    const id = randomUUID();
    const now = Date.now();
    orm
      .insert(schema.channels)
      .values({
        id,
        name: channelName,
        kind: "GROUP",
        visibility: "PUBLIC",
        created_at: now,
      })
      .run();
    orm
      .insert(schema.channelSubscriptions)
      .values({
        channel_id: id,
        subscriber_type: "AGENT",
        subscriber_id: targetAgentName,
      })
      .onConflictDoNothing()
      .run();
    return id;
  }

  registerEventObserver((input, row) => {
    const eventType = typeof row?.type === "string" ? row.type : "";
    if (eventType !== "agent.turn.failed" && eventType !== "event.deadlettered") return;

    const settings = readSettings();
    if (!settings.enabled) return;
    if (eventType === "agent.turn.failed" && !settings.escalateTurnFailed) return;
    if (eventType === "event.deadlettered" && !settings.escalateDeadlettered) return;

    const targetAgentName = settings.targetAgentName.trim();
    if (!targetAgentName) return;

    const targetAgent = orm
      .select({ name: schema.agents.name })
      .from(schema.agents)
      .where(eq(schema.agents.name, targetAgentName))
      .get();
    if (!targetAgent) return;

    const source = typeof row?.source === "string" ? row.source : "";
    const payload =
      input?.payload && typeof input.payload === "object" && !Array.isArray(input.payload)
        ? (input.payload as Record<string, unknown>)
        : {};
    const failedAgentName =
      (typeof payload.agentName === "string" && payload.agentName.trim()) ||
      (source.startsWith("agent:") ? source.slice("agent:".length).trim() : "") ||
      null;
    const sourceChannelId =
      typeof row?.channel_id === "string" && row.channel_id.trim() ? row.channel_id.trim() : null;

    // Recursion guards: never escalate failures authored by the target support/system agent itself
    // or originating inside the escalation channel.
    if (failedAgentName && failedAgentName.toLowerCase() === targetAgentName.toLowerCase()) {
      return;
    }

    const escalationChannelId = ensureEscalationChannel(targetAgentName, settings.targetChannelId);
    if (!escalationChannelId) return;
    if (sourceChannelId && sourceChannelId === escalationChannelId) {
      return;
    }

    const rawError =
      (typeof payload.error === "string" && payload.error) ||
      (typeof payload.message === "string" && payload.message) ||
      (typeof payload.reason === "string" && payload.reason) ||
      eventType;
    const code = typeof payload.code === "string" ? payload.code : undefined;

    // Deduplicate identical failures within cooldown window.
    const now = Date.now();
    const dedupeKey = `${eventType}|${sourceChannelId ?? ""}|${failedAgentName ?? ""}|${rawError.slice(0, 120)}`;
    const lastSent = recentEscalations.get(dedupeKey) ?? 0;
    if (settings.cooldownMs > 0 && now - lastSent < settings.cooldownMs) {
      return;
    }
    recentEscalations.set(dedupeKey, now);
    if (recentEscalations.size > 500) {
      for (const [key, ts] of recentEscalations.entries()) {
        if (now - ts >= Math.max(settings.cooldownMs, 60_000)) {
          recentEscalations.delete(key);
        }
      }
    }

    const incidentId = randomUUID();
    const summary = failedAgentName
      ? `Agent "${failedAgentName}" failed (${eventType}): ${truncate(rawError, 240)}`
      : `Runtime error (${eventType}): ${truncate(rawError, 240)}`;

    insertEvent({
      type: "support.incident.created",
      channelId: escalationChannelId,
      source: "system",
      payload: {
        incidentId,
        kind: eventType as "agent.turn.failed" | "event.deadlettered",
        sourceChannelId,
        sourceEventId: String(row.id ?? ""),
        failedAgentName,
        summary,
        error: truncate(rawError, 800),
        ...(code ? { code } : {}),
        targetAgentName,
      },
    });
  });

  app.get("/api/admin/error-escalation", requireAuth, (c) => {
    const user = (c as any).get("user") as RequestUser | undefined;
    if (!access.canManageInstance(user)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    return jsonResponse(c, readSettings());
  });

  app.put("/api/admin/error-escalation", requireAuth, async (c) => {
    const user = (c as any).get("user") as RequestUser | undefined;
    if (!access.canManageInstance(user)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = updateSettingsSchema.safeParse(body);
    if (!parsed.success) {
      return jsonResponse(c, { error: "Invalid error escalation settings", issues: parsed.error.issues }, 400);
    }

    const { enabled, targetAgentName, targetChannelId, escalateTurnFailed, escalateDeadlettered, cooldownMs } =
      parsed.data;

    if (enabled) {
      const targetAgent = orm
        .select({ name: schema.agents.name })
        .from(schema.agents)
        .where(eq(schema.agents.name, targetAgentName))
        .get();
      if (!targetAgent) {
        return jsonResponse(c, { error: `Target agent "${targetAgentName}" does not exist.` }, 400);
      }
    }

    if (targetChannelId) {
      const existingChannel = orm
        .select({ id: schema.channels.id })
        .from(schema.channels)
        .where(eq(schema.channels.id, targetChannelId))
        .get();
      if (!existingChannel) {
        return jsonResponse(c, { error: `Target channel "${targetChannelId}" does not exist.` }, 400);
      }
    }

    const now = Date.now();
    const nextEscalateTurnFailed = escalateTurnFailed ?? true;
    const nextEscalateDeadlettered = escalateDeadlettered ?? true;
    const nextCooldownMs = cooldownMs ?? 300_000;

    orm
      .insert(schema.errorEscalationSettings)
      .values({
        id: 1,
        enabled: enabled ? 1 : 0,
        target_agent_name: targetAgentName,
        target_channel_id: targetChannelId ?? null,
        escalate_turn_failed: nextEscalateTurnFailed ? 1 : 0,
        escalate_deadlettered: nextEscalateDeadlettered ? 1 : 0,
        cooldown_ms: nextCooldownMs,
        updated_at: now,
      })
      .onConflictDoUpdate({
        target: schema.errorEscalationSettings.id,
        set: {
          enabled: enabled ? 1 : 0,
          target_agent_name: targetAgentName,
          target_channel_id: targetChannelId ?? null,
          escalate_turn_failed: nextEscalateTurnFailed ? 1 : 0,
          escalate_deadlettered: nextEscalateDeadlettered ? 1 : 0,
          cooldown_ms: nextCooldownMs,
          updated_at: now,
        },
      })
      .run();

    return jsonResponse(c, readSettings());
  });
}
