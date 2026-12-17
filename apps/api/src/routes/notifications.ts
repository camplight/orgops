import { randomUUID } from "node:crypto";
import type { Hono } from "hono";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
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

function isDirectChannelKind(kind: string | null | undefined): boolean {
  const upper = typeof kind === "string" ? kind.trim().toUpperCase() : "";
  return (
    upper === "DIRECT" ||
    upper === "HUMAN_AGENT_DM" ||
    upper === "AGENT_AGENT_DM" ||
    upper === "DIRECT_GROUP"
  );
}

function isInternalChannelName(name: string | null | undefined): boolean {
  const lower = typeof name === "string" ? name.trim().toLowerCase() : "";
  return (
    lower.startsWith("agent.lifecycle.") ||
    lower.startsWith("agent.billing-refresh.")
  );
}

function defaultNotifyModeForChannelKind(kind: string | null | undefined): NotifyMode {
  return isDirectChannelKind(kind) ? "ALL" : "TARGETED";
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

  const publishNotificationsRead = (
    recipientType: "HUMAN" | "AGENT",
    recipientId: string,
    channelId: string | null,
    readAt: number,
  ) => {
    const topic =
      recipientType === "HUMAN" ? `human:${recipientId}` : `agent:${recipientId}`;
    const payload = {
      recipientType,
      recipientId,
      channelId,
      readAt,
    };
    bus.publish(topic, {
      type: "notifications.read",
      topic,
      data: payload,
    });
  };

  registerEventObserver((input, row) => {
    const channelId = typeof row?.channel_id === "string" ? row.channel_id : "";
    const eventType = typeof row?.type === "string" ? row.type : "";
    if (!channelId || isBookkeepingEventType(eventType)) return;

    const channel = orm
      .select({
        id: schema.channels.id,
        name: schema.channels.name,
        kind: schema.channels.kind,
        visibility: schema.channels.visibility,
        ownerHumanId: schema.channels.owner_human_id,
        archivedAt: schema.channels.archived_at,
      })
      .from(schema.channels)
      .where(eq(schema.channels.id, channelId))
      .get();
    if (!channel || channel.archivedAt) return;

    const subscriptions = orm
      .select({
        subscriberType: schema.channelSubscriptions.subscriber_type,
        subscriberId: schema.channelSubscriptions.subscriber_id,
        notifyMode: schema.channelSubscriptions.notify_mode,
      })
      .from(schema.channelSubscriptions)
      .where(eq(schema.channelSubscriptions.channel_id, channelId))
      .all();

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
    const canonicalHumanByLower = new Map<string, string>();
    for (const h of humanRows) {
      humanUsernameById.set(h.id, h.username);
      humanIdByUsername.set(h.username.toLowerCase(), h.id);
      canonicalHumanByLower.set(h.username.toLowerCase(), h.username);
    }

    const preview = extractPreview(eventType, input?.payload);
    const createdAt = typeof row.created_at === "number" ? row.created_at : Date.now();
    const isDirect = isDirectChannelKind(channel.kind);
    const isInternal = isInternalChannelName(channel.name);

    const agentRecipients = new Map<string, { subscriberId: string; notifyMode: NotifyMode | null }>();
    const humanRecipients = new Map<
      string,
      { username: string; humanId: string; rawSubIds: Set<string>; notifyMode: NotifyMode | null }
    >();
    const teamIds: string[] = [];

    const addHumanRecipient = (
      rawIdentifier: string,
      explicitMode?: NotifyMode | null,
    ) => {
      const trimmed = rawIdentifier.trim();
      if (!trimmed) return;
      const resolvedUsername =
        humanUsernameById.get(trimmed) ??
        canonicalHumanByLower.get(trimmed.toLowerCase()) ??
        trimmed;
      const lower = resolvedUsername.toLowerCase();
      const resolvedId = humanIdByUsername.get(lower) ?? trimmed;
      const existing = humanRecipients.get(lower);
      if (existing) {
        existing.rawSubIds.add(trimmed);
        if (explicitMode && !existing.notifyMode) {
          existing.notifyMode = explicitMode;
        }
      } else {
        humanRecipients.set(lower, {
          username: resolvedUsername,
          humanId: resolvedId,
          rawSubIds: new Set([trimmed]),
          notifyMode: explicitMode ?? null,
        });
      }
    };

    for (const sub of subscriptions) {
      if (sub.subscriberType === "AGENT") {
        const key = sub.subscriberId.toLowerCase();
        if (!agentRecipients.has(key)) {
          agentRecipients.set(key, {
            subscriberId: sub.subscriberId,
            notifyMode: normalizeNotifyMode(sub.notifyMode),
          });
        }
      } else if (sub.subscriberType === "HUMAN") {
        if (!isInternal) {
          addHumanRecipient(sub.subscriberId, normalizeNotifyMode(sub.notifyMode));
        }
      } else if (sub.subscriberType === "TEAM" && sub.subscriberId) {
        teamIds.push(sub.subscriberId);
      }
    }

    if (!isInternal) {
      if (channel.ownerHumanId) {
        const ownerUsername = humanUsernameById.get(channel.ownerHumanId);
        if (ownerUsername) addHumanRecipient(ownerUsername);
      }
      if (teamIds.length > 0) {
        const teamHumanRows = orm
          .select({ memberId: schema.teamMemberships.member_id })
          .from(schema.teamMemberships)
          .where(
            and(
              eq(schema.teamMemberships.member_type, "HUMAN"),
              inArray(schema.teamMemberships.team_id, teamIds),
            ),
          )
          .all();
        for (const member of teamHumanRows) {
          addHumanRecipient(member.memberId);
        }
      }
      const viewerRows = orm
        .select({ viewerId: schema.channelViewers.viewer_id })
        .from(schema.channelViewers)
        .where(
          and(
            eq(schema.channelViewers.channel_id, channelId),
            eq(schema.channelViewers.viewer_type, "HUMAN"),
          ),
        )
        .all();
      for (const viewer of viewerRows) {
        addHumanRecipient(viewer.viewerId);
      }
      if (channel.visibility !== "PRIVATE" && !isDirect) {
        for (const h of humanRows) {
          addHumanRecipient(h.username);
        }
      }
    }

    const emitNotification = (
      recipientType: "HUMAN" | "AGENT",
      recipientId: string,
      reason: string,
    ) => {
      const notificationId = randomUUID();
      orm
        .insert(schema.notifications)
        .values({
          id: notificationId,
          recipient_type: recipientType,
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
        recipientType,
        recipientId,
        channelId,
        channelName: channel.name,
        channelKind: channel.kind,
        eventId: row.id,
        reason,
        preview,
        source: source || null,
        createdAt,
        readAt: null,
      };
      const topic =
        recipientType === "HUMAN"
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
    };

    for (const agentSub of agentRecipients.values()) {
      if (sourceAgentName === agentSub.subscriberId) continue;
      const mode = agentSub.notifyMode ?? defaultNotifyModeForChannelKind(channel.kind);
      if (mode === "MUTED") continue;

      const lowerName = agentSub.subscriberId.toLowerCase();
      let reason: string | null = null;
      if (targetedAgents.has(lowerName)) {
        reason = "TARGETED";
      } else if (mentions.has(lowerName)) {
        reason = "MENTION";
      } else if (parentSource === `agent:${agentSub.subscriberId}`) {
        reason = "REPLY";
      } else if (isDirect) {
        reason = "DIRECT";
      } else if (mode === "ALL") {
        reason = "CHANNEL_ALL";
      }
      if (!reason) continue;

      emitNotification("AGENT", agentSub.subscriberId, reason);
    }

    for (const [lowerUsername, humanTarget] of humanRecipients.entries()) {
      if (
        (sourceHumanId && sourceHumanId === humanTarget.humanId) ||
        (sourceHumanUsername && lowerUsername === sourceHumanUsername.toLowerCase())
      ) {
        continue;
      }

      const mode = humanTarget.notifyMode ?? defaultNotifyModeForChannelKind(channel.kind);
      if (mode === "MUTED") continue;

      let reason: string | null = null;
      let isTargetedById = targetedHumanIds.has(humanTarget.humanId);
      if (!isTargetedById) {
        for (const rawId of humanTarget.rawSubIds) {
          if (targetedHumanIds.has(rawId)) {
            isTargetedById = true;
            break;
          }
        }
      }

      if (isTargetedById || (lowerUsername && targetedHumanUsernames.has(lowerUsername))) {
        reason = "TARGETED";
      } else if (lowerUsername && mentions.has(lowerUsername)) {
        reason = "MENTION";
      } else if (
        humanTarget.username &&
        parentSource.toLowerCase() === `human:${lowerUsername}`
      ) {
        reason = "REPLY";
      } else if (isDirect) {
        reason = "DIRECT";
      } else if (mode === "ALL") {
        reason = "CHANNEL_ALL";
      }

      if (!reason) continue;

      if (humanTarget.username && isHumanViewingChannel?.(humanTarget.username, channelId)) {
        continue;
      }

      emitNotification("HUMAN", humanTarget.username, reason);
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
        channelKind: schema.channels.kind,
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
      publishNotificationsRead(
        recipient.recipientType,
        recipient.recipientId,
        existing.channel_id ?? null,
        readAt,
      );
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
    const updated = orm
      .update(schema.notifications)
      .set({ read_at: readAt })
      .where(and(...clauses))
      .run();
    if ((updated as { changes?: number } | undefined)?.changes) {
      publishNotificationsRead(
        recipient.recipientType,
        recipient.recipientId,
        parsed.data.channelId ?? null,
        readAt,
      );
    }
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
