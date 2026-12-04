import { randomUUID } from "node:crypto";
import type { Hono } from "hono";
import { and, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { schema, type OrgOpsDrizzleDb } from "@orgops/db";
import type { AccessControl, RequestUser } from "./access";

export type NotifyMode = "ALL" | "TARGETED" | "MUTED";

const BOOKKEEPING_PREFIXES = [
  "agent.control.",
  "agent.turn.",
  "agent.context.",
  "agent.lifecycle.",
  "wrapper.",
  "audit.",
  "telemetry.",
  "tool.",
  "process.",
  "voice.",
  "memory.",
  "scheduler.",
];

const notifySettingsBodySchema = z.object({
  notifyMode: z.enum(["ALL", "TARGETED", "MUTED"]),
  agentName: z.string().trim().min(1).optional(),
});

const readAllBodySchema = z.object({
  channelId: z.string().trim().min(1).optional(),
  agentName: z.string().trim().min(1).optional(),
});

type NotificationRouteDeps = {
  orm: OrgOpsDrizzleDb;
  bus: { publish: (topic: string, message: any) => void };
  access: AccessControl;
  jsonResponse: (c: any, data: unknown, status?: number) => Response;
  requireAuth: (c: any, next: any) => Response | Promise<Response>;
  registerEventObserver: (observer: (input: any, row: any) => void) => void;
  isHumanViewingChannel?: (username: string, channelId: string) => boolean;
};

function isBookkeepingEventType(type: string): boolean {
  if (!type || type === "noop") return true;
  return BOOKKEEPING_PREFIXES.some((prefix) => type.startsWith(prefix));
}

function parseMentions(text: string): Set<string> {
  const mentions = new Set<string>();
  const re = /(?:^|[\s(])@([a-zA-Z0-9._-]{1,80})/g;
  for (const match of text.matchAll(re)) {
    const handle = match[1]?.trim().toLowerCase();
    if (handle) mentions.add(handle);
  }
  return mentions;
}

function extractPreview(type: string, payload: unknown): string {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const text = (payload as { text?: unknown }).text;
    if (typeof text === "string" && text.trim()) {
      const compact = text.trim().replace(/\s+/g, " ");
      return compact.length > 180 ? `${compact.slice(0, 177)}...` : compact;
    }
    const summary = (payload as { summary?: unknown }).summary;
    if (typeof summary === "string" && summary.trim()) {
      const compact = summary.trim().replace(/\s+/g, " ");
      return compact.length > 180 ? `${compact.slice(0, 177)}...` : compact;
    }
  }
  return type;
}

function defaultNotifyModeForChannelKind(kind: string | null | undefined): NotifyMode {
  return kind === "DIRECT" ? "ALL" : "TARGETED";
}

function normalizeNotifyMode(raw: unknown): NotifyMode | null {
  if (raw === "ALL" || raw === "TARGETED" || raw === "MUTED") return raw;
  return null;
}

function resolveRecipientFromUser(
  user: RequestUser | undefined,
  agentNameParam?: string | null,
): { recipientType: "HUMAN" | "AGENT"; recipientId: string } | null {
  if (!user) return null;
  if (user.username === "runner") {
    const scopedAgent = user.runnerScope?.allowedAgentName;
    const resolvedAgent = agentNameParam?.trim() || scopedAgent || "";
    if (!resolvedAgent) return null;
    if (
      user.runnerScope?.mode === "SCOPED" &&
      scopedAgent &&
      scopedAgent !== resolvedAgent
    ) {
      return null;
    }
    return { recipientType: "AGENT", recipientId: resolvedAgent };
  }
  const humanKey = user.username?.trim() || user.id?.trim() || "";
  if (!humanKey) return null;
  return { recipientType: "HUMAN", recipientId: humanKey };
}

export function registerNotificationRoutes(app: Hono, deps: NotificationRouteDeps) {
  const { orm, bus, access, jsonResponse, requireAuth, registerEventObserver, isHumanViewingChannel } = deps;

  registerEventObserver((input, row) => {
    const channelId = typeof row?.channel_id === "string" ? row.channel_id : "";
    const eventType = typeof row?.type === "string" ? row.type : "";
    if (!channelId || isBookkeepingEventType(eventType)) return;

    const channel = orm
      .select({
        id: schema.channels.id,
        name: schema.channels.name,
        kind: schema.channels.kind,
      })
      .from(schema.channels)
      .where(eq(schema.channels.id, channelId))
      .get();
    if (!channel) return;

    const subscriptions = orm
      .select({
        subscriberType: schema.channelSubscriptions.subscriber_type,
        subscriberId: schema.channelSubscriptions.subscriber_id,
        notifyMode: schema.channelSubscriptions.notify_mode,
      })
      .from(schema.channelSubscriptions)
      .where(eq(schema.channelSubscriptions.channel_id, channelId))
      .all();
    if (subscriptions.length === 0) return;

    const source = typeof row?.source === "string" ? row.source : "";
    const sourceAgentName = source.startsWith("agent:") ? source.slice("agent:".length).trim() : "";
    const sourceHumanUsername = source.startsWith("human:")
      ? source.slice("human:".length).trim()
      : "";
    let sourceHumanId = "";
    if (sourceHumanUsername) {
      const authorRow = orm
        .select({ id: schema.humans.id })
        .from(schema.humans)
        .where(eq(schema.humans.username, sourceHumanUsername))
        .get();
      sourceHumanId = authorRow?.id ?? "";
    }

    let parentSource = "";
    const parentEventId =
      typeof row?.parent_event_id === "string" ? row.parent_event_id : "";
    if (parentEventId) {
      const parentRow = orm
        .select({ source: schema.events.source })
        .from(schema.events)
        .where(eq(schema.events.id, parentEventId))
        .get();
      parentSource = parentRow?.source ?? "";
    }

    const payloadObj =
      input?.payload && typeof input.payload === "object" && !Array.isArray(input.payload)
        ? (input.payload as Record<string, unknown>)
        : {};
    const text = typeof payloadObj.text === "string" ? payloadObj.text : "";
    const mentions = text ? parseMentions(text) : new Set<string>();

    const targetedAgents = new Set<string>();
    if (typeof payloadObj.targetAgentName === "string" && payloadObj.targetAgentName.trim()) {
      targetedAgents.add(payloadObj.targetAgentName.trim().toLowerCase());
    }
    if (Array.isArray(payloadObj.targetAgentNames)) {
      for (const name of payloadObj.targetAgentNames) {
        if (typeof name === "string" && name.trim()) {
          targetedAgents.add(name.trim().toLowerCase());
        }
      }
    }

    const targetedHumanIds = new Set<string>();
    const targetedHumanUsernames = new Set<string>();
    if (typeof payloadObj.targetHumanId === "string" && payloadObj.targetHumanId.trim()) {
      targetedHumanIds.add(payloadObj.targetHumanId.trim());
    }
    if (Array.isArray(payloadObj.targetHumanIds)) {
      for (const id of payloadObj.targetHumanIds) {
        if (typeof id === "string" && id.trim()) targetedHumanIds.add(id.trim());
      }
    }
    if (typeof payloadObj.targetHumanUsername === "string" && payloadObj.targetHumanUsername.trim()) {
      targetedHumanUsernames.add(payloadObj.targetHumanUsername.trim().toLowerCase());
    }
    if (Array.isArray(payloadObj.targetHumanUsernames)) {
      for (const uname of payloadObj.targetHumanUsernames) {
        if (typeof uname === "string" && uname.trim()) {
          targetedHumanUsernames.add(uname.trim().toLowerCase());
        }
      }
    }

    const humanRows = orm
      .select({ id: schema.humans.id, username: schema.humans.username })
      .from(schema.humans)
      .all();
    const humanUsernameById = new Map<string, string>();
    const humanIdByUsername = new Map<string, string>();
    for (const h of humanRows) {
      humanUsernameById.set(h.id, h.username);
      humanIdByUsername.set(h.username.toLowerCase(), h.id);
    }

    const preview = extractPreview(eventType, input?.payload);
    const createdAt = typeof row.created_at === "number" ? row.created_at : Date.now();
    const isDirect = channel.kind === "DIRECT";

    for (const sub of subscriptions) {
      if (sub.subscriberType !== "HUMAN" && sub.subscriberType !== "AGENT") continue;
      if (sub.subscriberType === "AGENT" && sourceAgentName === sub.subscriberId) continue;

      const resolvedHumanUsername =
        sub.subscriberType === "HUMAN"
          ? humanUsernameById.get(sub.subscriberId) ?? sub.subscriberId
          : "";
      const resolvedHumanId =
        sub.subscriberType === "HUMAN"
          ? humanIdByUsername.get(resolvedHumanUsername.toLowerCase()) ?? sub.subscriberId
          : "";
      if (
        sub.subscriberType === "HUMAN" &&
        ((sourceHumanId && sourceHumanId === resolvedHumanId) ||
          (sourceHumanUsername &&
            resolvedHumanUsername.toLowerCase() === sourceHumanUsername.toLowerCase()))
      ) {
        continue;
      }

      const mode =
        normalizeNotifyMode(sub.notifyMode) ?? defaultNotifyModeForChannelKind(channel.kind);
      if (mode === "MUTED") continue;

      let reason: string | null = null;
      if (sub.subscriberType === "AGENT") {
        const lowerName = sub.subscriberId.toLowerCase();
        if (targetedAgents.has(lowerName)) {
          reason = "TARGETED";
        } else if (mentions.has(lowerName)) {
          reason = "MENTION";
        } else if (parentSource === `agent:${sub.subscriberId}`) {
          reason = "REPLY";
        } else if (isDirect) {
          reason = "DIRECT";
        } else if (mode === "ALL") {
          reason = "CHANNEL_ALL";
        }
      } else {
        const lowerUsername = resolvedHumanUsername.toLowerCase();
        if (
          targetedHumanIds.has(resolvedHumanId) ||
          targetedHumanIds.has(sub.subscriberId) ||
          (lowerUsername && targetedHumanUsernames.has(lowerUsername))
        ) {
          reason = "TARGETED";
        } else if (lowerUsername && mentions.has(lowerUsername)) {
          reason = "MENTION";
        } else if (
          resolvedHumanUsername &&
          parentSource.toLowerCase() === `human:${lowerUsername}`
        ) {
          reason = "REPLY";
        } else if (isDirect) {
          reason = "DIRECT";
        } else if (mode === "ALL") {
          reason = "CHANNEL_ALL";
        }
      }

      if (!reason) continue;

      if (
        sub.subscriberType === "HUMAN" &&
        resolvedHumanUsername &&
        isHumanViewingChannel?.(resolvedHumanUsername, channelId)
      ) {
        continue;
      }

      const recipientId =
        sub.subscriberType === "HUMAN" ? resolvedHumanUsername : sub.subscriberId;
      const notificationId = randomUUID();
      orm
        .insert(schema.notifications)
        .values({
          id: notificationId,
          recipient_type: sub.subscriberType,
          recipient_id: recipientId,
          channel_id: channelId,
          event_id: row.id,
          reason,
          preview,
          source: source || null,
          created_at: createdAt,
          read_at: null,
        })
        .onConflictDoNothing()
        .run();

      const notificationPayload = {
        id: notificationId,
        recipientType: sub.subscriberType,
        recipientId,
        channelId,
        channelName: channel.name,
        eventId: row.id,
        reason,
        preview,
        source: source || null,
        createdAt,
        readAt: null,
      };
      const topic =
        sub.subscriberType === "HUMAN"
          ? `human:${recipientId}`
          : `agent:${recipientId}`;
      bus.publish(topic, {
        type: "notification.created",
        topic,
        data: notificationPayload,
      });
      bus.publish("org:events", {
        type: "notification.created",
        topic: "org:events",
        data: notificationPayload,
      });
    }
  });

  app.get("/api/notifications", requireAuth, (c) => {
    const user = (c as any).get("user") as RequestUser | undefined;
    const url = new URL(c.req.url);
    const agentNameParam = url.searchParams.get("agentName");
    const recipient = resolveRecipientFromUser(user, agentNameParam);
    if (!recipient) {
      return jsonResponse(c, { error: "Recipient could not be resolved" }, 400);
    }

    const status = (url.searchParams.get("status") ?? "unread").toLowerCase();
    const channelIdFilter = url.searchParams.get("channelId")?.trim() || "";
    const limitRaw = Number(url.searchParams.get("limit") ?? 50);
    const limit = Math.max(1, Math.min(200, Number.isFinite(limitRaw) ? Math.floor(limitRaw) : 50));

    const clauses: any[] = [
      eq(schema.notifications.recipient_type, recipient.recipientType),
      eq(schema.notifications.recipient_id, recipient.recipientId),
    ];
    if (status === "unread") {
      clauses.push(isNull(schema.notifications.read_at));
    } else if (status === "read") {
      clauses.push(isNotNull(schema.notifications.read_at));
    }
    if (channelIdFilter) {
      clauses.push(eq(schema.notifications.channel_id, channelIdFilter));
    }

    const rows = orm
      .select({
        id: schema.notifications.id,
        recipientType: schema.notifications.recipient_type,
        recipientId: schema.notifications.recipient_id,
        channelId: schema.notifications.channel_id,
        eventId: schema.notifications.event_id,
        reason: schema.notifications.reason,
        preview: schema.notifications.preview,
        source: schema.notifications.source,
        createdAt: schema.notifications.created_at,
        readAt: schema.notifications.read_at,
        channelName: schema.channels.name,
      })
      .from(schema.notifications)
      .leftJoin(schema.channels, eq(schema.channels.id, schema.notifications.channel_id))
      .where(and(...clauses))
      .orderBy(desc(schema.notifications.created_at))
      .limit(limit)
      .all();

    const unreadCountRow = orm
      .select({ count: sql<number>`count(*)` })
      .from(schema.notifications)
      .where(
        and(
          eq(schema.notifications.recipient_type, recipient.recipientType),
          eq(schema.notifications.recipient_id, recipient.recipientId),
          isNull(schema.notifications.read_at),
        ),
      )
      .get();

    return jsonResponse(c, {
      unreadCount: Number(unreadCountRow?.count ?? 0),
      items: rows,
    });
  });

  app.post("/api/notifications/:id/read", requireAuth, (c) => {
    const user = (c as any).get("user") as RequestUser | undefined;
    const url = new URL(c.req.url);
    const recipient = resolveRecipientFromUser(user, url.searchParams.get("agentName"));
    if (!recipient) {
      return jsonResponse(c, { error: "Recipient could not be resolved" }, 400);
    }
    const id = c.req.param("id");
    const existing = orm
      .select()
      .from(schema.notifications)
      .where(
        and(
          eq(schema.notifications.id, id),
          eq(schema.notifications.recipient_type, recipient.recipientType),
          eq(schema.notifications.recipient_id, recipient.recipientId),
        ),
      )
      .get();
    if (!existing) {
      return jsonResponse(c, { error: "Notification not found" }, 404);
    }
    const readAt = existing.read_at ?? Date.now();
    if (!existing.read_at) {
      orm
        .update(schema.notifications)
        .set({ read_at: readAt })
        .where(eq(schema.notifications.id, id))
        .run();
    }
    return jsonResponse(c, {
      id: existing.id,
      readAt,
    });
  });

  app.post("/api/notifications/read-all", requireAuth, async (c) => {
    const user = (c as any).get("user") as RequestUser | undefined;
    const rawBody = await c.req.json().catch(() => ({}));
    const parsed = readAllBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      return jsonResponse(c, { error: "Invalid request body" }, 400);
    }
    const recipient = resolveRecipientFromUser(user, parsed.data.agentName);
    if (!recipient) {
      return jsonResponse(c, { error: "Recipient could not be resolved" }, 400);
    }
    const clauses: any[] = [
      eq(schema.notifications.recipient_type, recipient.recipientType),
      eq(schema.notifications.recipient_id, recipient.recipientId),
      isNull(schema.notifications.read_at),
    ];
    if (parsed.data.channelId) {
      clauses.push(eq(schema.notifications.channel_id, parsed.data.channelId));
    }
    const readAt = Date.now();
    orm
      .update(schema.notifications)
      .set({ read_at: readAt })
      .where(and(...clauses))
      .run();
    return jsonResponse(c, { ok: true, readAt });
  });

  app.get("/api/channels/:id/notification-settings", requireAuth, (c) => {
    const user = (c as any).get("user") as RequestUser | undefined;
    const channelId = c.req.param("id");
    if (!access.canViewChannel(user, channelId)) {
      return jsonResponse(c, { error: "Channel not found" }, 404);
    }
    const url = new URL(c.req.url);
    const recipient = resolveRecipientFromUser(user, url.searchParams.get("agentName"));
    if (!recipient) {
      return jsonResponse(c, { error: "Recipient could not be resolved" }, 400);
    }
    const channel = orm
      .select({ id: schema.channels.id, kind: schema.channels.kind })
      .from(schema.channels)
      .where(eq(schema.channels.id, channelId))
      .get();
    if (!channel) {
      return jsonResponse(c, { error: "Channel not found" }, 404);
    }
    const sub = orm
      .select({ notifyMode: schema.channelSubscriptions.notify_mode })
      .from(schema.channelSubscriptions)
      .where(
        and(
          eq(schema.channelSubscriptions.channel_id, channelId),
          eq(schema.channelSubscriptions.subscriber_type, recipient.recipientType),
          eq(schema.channelSubscriptions.subscriber_id, recipient.recipientId),
        ),
      )
      .get();
    const explicitMode = normalizeNotifyMode(sub?.notifyMode);
    const defaultMode = defaultNotifyModeForChannelKind(channel.kind);
    return jsonResponse(c, {
      channelId,
      notifyMode: explicitMode ?? defaultMode,
      explicitNotifyMode: explicitMode,
      defaultNotifyMode: defaultMode,
    });
  });

  app.patch("/api/channels/:id/notification-settings", requireAuth, async (c) => {
    const user = (c as any).get("user") as RequestUser | undefined;
    const channelId = c.req.param("id");
    if (!access.canViewChannel(user, channelId)) {
      return jsonResponse(c, { error: "Channel not found" }, 404);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = notifySettingsBodySchema.safeParse(body);
    if (!parsed.success) {
      return jsonResponse(c, { error: "Invalid notification settings", issues: parsed.error.issues }, 400);
    }
    const recipient = resolveRecipientFromUser(user, parsed.data.agentName);
    if (!recipient) {
      return jsonResponse(c, { error: "Recipient could not be resolved" }, 400);
    }
    const existing = orm
      .select()
      .from(schema.channelSubscriptions)
      .where(
        and(
          eq(schema.channelSubscriptions.channel_id, channelId),
          eq(schema.channelSubscriptions.subscriber_type, recipient.recipientType),
          eq(schema.channelSubscriptions.subscriber_id, recipient.recipientId),
        ),
      )
      .get();
    if (!existing) {
      orm
        .insert(schema.channelSubscriptions)
        .values({
          channel_id: channelId,
          subscriber_type: recipient.recipientType,
          subscriber_id: recipient.recipientId,
          notify_mode: parsed.data.notifyMode,
        })
        .onConflictDoNothing()
        .run();
    } else {
      orm
        .update(schema.channelSubscriptions)
        .set({ notify_mode: parsed.data.notifyMode })
        .where(
          and(
            eq(schema.channelSubscriptions.channel_id, channelId),
            eq(schema.channelSubscriptions.subscriber_type, recipient.recipientType),
            eq(schema.channelSubscriptions.subscriber_id, recipient.recipientId),
          ),
        )
        .run();
    }
    return jsonResponse(c, {
      channelId,
      notifyMode: parsed.data.notifyMode,
    });
  });
}
