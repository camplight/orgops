import { randomUUID } from "node:crypto";
import { CHANNEL_KINDS, CHANNEL_VISIBILITY, schema } from "@orgops/db";
import { and, asc, eq, isNull, ne, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import type { RequestUser } from "./access";
import type { CollabDeps } from "./collab";

const { channels, channelSubscriptions, channelViewers, events } = schema;
type Channel = typeof channels.$inferSelect;
type LineageDeps = CollabDeps & {
  channelToApi: (user: RequestUser, channel: Channel) => { parentChannelId: string | null } | null;
  parseStoredMetadata: (input: unknown) => Record<string, unknown> | null;
};

const id = z.string().trim().min(1).max(512);
const forkBody = z.object({
  name: id.refine((name) => !/^agent\.(lifecycle|billing-refresh)\./.test(name)),
  description: z.string().trim().max(8192).optional(),
  eventId: id.optional(),
  kind: z.enum(["fork", "split", "thread"]).default("fork"),
  threadTs: z.string().max(64).regex(/^\d+\.\d+$/).optional(),
}).strict().refine((body) => (body.kind === "thread") === (body.threadTs !== undefined));
const mergeBody = z.object({
  sourceChannelId: id,
  summary: z.string().trim().min(1).max(16384),
}).strict();

function eventSource(user: RequestUser) {
  if (user.sourceAgentName) return `agent:${user.sourceAgentName}`;
  return user.runnerScope ? "runner" : `human:${user.username}`;
}

export function registerChannelLineageRoutes(app: Hono<any>, deps: LineageDeps) {
  const { orm, access, jsonResponse, channelToApi, parseStoredMetadata, insertEvent, eventRowToApi } = deps;

  function visibleChannel(user: RequestUser, channelId: string) {
    const row = orm.select().from(channels).where(eq(channels.id, channelId)).get();
    return row && access.canViewChannel(user, channelId) ? row : null;
  }

  function subscriptions(channelId: string) {
    return orm.select().from(channelSubscriptions)
      .where(eq(channelSubscriptions.channel_id, channelId))
      .orderBy(asc(channelSubscriptions.subscriber_type), asc(channelSubscriptions.subscriber_id)).all();
  }

  function originWhere(channelId: string, eventId: string) {
    return and(eq(events.id, eventId), eq(events.channel_id, channelId));
  }

  // Resolve the full runner scope and agent identity even on the global-token fast path.
  app.post("/api/channels/:id/fork", deps.requireAuth, async (c) => {
    const user = c.get("user") as RequestUser;
    const parsed = forkBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return jsonResponse(c, { error: "Invalid fork request" }, 400);
    const { name, description, eventId, kind, threadTs } = parsed.data;
    if (user.runnerScope?.mode === "SCOPED" || (kind === "thread" && user.runnerScope?.mode !== "GLOBAL")) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const parent = visibleChannel(user, c.req.param("id"));
    if (!parent) return jsonResponse(c, { error: "Not found" }, 404);
    if (!access.canPostToChannel(user, parent.id)) return jsonResponse(c, { error: "Forbidden" }, 403);
    if (parent.archived_at !== null) return jsonResponse(c, { error: "Channel archived" }, 409);
    if (eventId && !orm.select({ id: events.id }).from(events).where(originWhere(parent.id, eventId)).get()) {
      return jsonResponse(c, { error: "Origin event not found in parent" }, 404);
    }

    let originId = eventId ?? null;
    let metadata = null;
    if (kind === "thread" && threadTs) {
      const bridge = parseStoredMetadata(parent.metadata_json)?.integrationBridge;
      if (parent.kind !== CHANNEL_KINDS.INTEGRATION_BRIDGE || parent.fork_kind === "thread" ||
          !bridge || typeof bridge !== "object" || !("provider" in bridge) || bridge.provider !== "slack" ||
          !("channelId" in bridge) || typeof bridge.channelId !== "string" || !bridge.channelId.trim() ||
          ("threadTs" in bridge && bridge.threadTs)) {
        return jsonResponse(c, { error: "Expected a Slack channel bridge" }, 400);
      }
      // Slack replies only carry the root's Slack timestamp. Resolve it using
      // the existing unique inbound key, including roots from before migration.
      if (!originId && "connection" in bridge && "teamId" in bridge) {
        const key = `slack:${bridge.connection}:${bridge.teamId}:${bridge.channelId}:${threadTs}`;
        originId = orm.select({ id: events.id }).from(events).where(and(
          eq(events.idempotency_key, key), eq(events.channel_id, parent.id),
          eq(events.type, "channel.event.created"), eq(events.source, `channel:slack:${bridge.connection}`),
        )).get()?.id ?? null;
      }
      const existing = orm.select().from(channels)
        .where(and(eq(channels.parent_channel_id, parent.id), eq(channels.thread_ts, threadTs))).get();
      if (existing) {
        // A reply can arrive before its root. Repair on subsequent delivery.
        if (originId && !existing.fork_event_id) {
          orm.update(channels).set({ fork_event_id: originId }).where(eq(channels.id, existing.id)).run();
          existing.fork_event_id = originId;
        }
        return jsonResponse(c, channelToApi(user, existing));
      }
      metadata = JSON.stringify({ integrationBridge: { ...bridge, threadTs } });
    }
    const child: Channel = {
      id: randomUUID(), name, description: description ?? null,
      visibility: parent.visibility, owner_human_id: parent.owner_human_id,
      kind: kind === "thread" ? CHANNEL_KINDS.INTEGRATION_BRIDGE : CHANNEL_KINDS.GROUP,
      parent_channel_id: parent.id, fork_event_id: originId, fork_kind: kind,
      metadata_json: metadata, thread_ts: threadTs ?? null,
      direct_participant_key: null, created_at: Date.now(), archived_at: null,
    };
    const createChild = () => {
      orm.insert(channels).values(child).run();
      orm.run(sql`INSERT INTO channel_subscriptions (channel_id, subscriber_type, subscriber_id, notify_mode)
        SELECT ${child.id}, subscriber_type, subscriber_id, notify_mode
        FROM channel_subscriptions WHERE channel_id = ${parent.id}`);
    };
    if (kind === "thread") {
      orm.transaction(createChild);
    } else {
      insertEvent({
        channelId: parent.id, source: eventSource(user),
        type: kind === "split" ? "channel.split" : "channel.forked",
        payload: { childChannelId: child.id, name, forkEventId: child.fork_event_id },
      }, createChild);
    }
    return jsonResponse(c, channelToApi(user, child), 201);
  });

  function audience(channelId: string) {
    const members = new Set(subscriptions(channelId).map((s) => `${s.subscriber_type}:${s.subscriber_id}`));
    for (const viewer of orm.select().from(channelViewers).where(eq(channelViewers.channel_id, channelId)).all()) {
      members.add(`${viewer.viewer_type}:${viewer.viewer_id}`);
    }
    return members;
  }

  function hasExternalAudience(channel: Channel) {
    // These destinations have readers outside the local subscription and viewer tables.
    const { federationChannels, embedConversations } = schema;
    return channel.kind === CHANNEL_KINDS.INTEGRATION_BRIDGE ||
      orm.select({ id: federationChannels.local_channel_id }).from(federationChannels)
        .where(eq(federationChannels.local_channel_id, channel.id)).get() ||
      orm.select({ id: embedConversations.id }).from(embedConversations)
        .where(eq(embedConversations.channel_id, channel.id)).get();
  }

  app.post("/api/channels/:id/merge", deps.requireAuth, async (c) => {
    const user = c.get("user") as RequestUser;
    const parsed = mergeBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success || parsed.data.sourceChannelId === c.req.param("id")) {
      return jsonResponse(c, { error: "Expected a distinct source channel and summary" }, 400);
    }
    const { sourceChannelId, summary } = parsed.data;
    const source = visibleChannel(user, sourceChannelId);
    const target = visibleChannel(user, c.req.param("id"));
    if (!source || !target) return jsonResponse(c, { error: "Not found" }, 404);
    if (!access.canPostToChannel(user, source.id) || !access.canPostToChannel(user, target.id)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    if (target.archived_at !== null) return jsonResponse(c, { error: "Channel archived" }, 409);
    if (source.visibility === CHANNEL_VISIBILITY.PRIVATE) {
      const readers = audience(source.id);
      if (target.visibility !== CHANNEL_VISIBILITY.PRIVATE || target.owner_human_id !== source.owner_human_id ||
          hasExternalAudience(target) || [...audience(target.id)].some((member) => !readers.has(member))) {
        return jsonResponse(c, { error: "Merge would widen the private audience" }, 403);
      }
    }
    insertEvent({
      channelId: target.id, type: "channel.merged", source: eventSource(user),
      payload: { sourceChannelId, summary },
    });
    return jsonResponse(c, { ok: true });
  });

  app.get("/api/channels/:id/context", (c) => {
    const user = c.get("user") as RequestUser;
    const row = visibleChannel(user, c.req.param("id"));
    if (!row) return jsonResponse(c, { error: "Not found" }, 404);
    const channel = channelToApi(user, row);
    const parent = channel?.parentChannelId ? visibleChannel(user, channel.parentChannelId) : null;
    const related = (parentId: string) => orm.select().from(channels)
      .where(and(eq(channels.parent_channel_id, parentId), ne(channels.id, row.id), isNull(channels.archived_at)))
      .orderBy(asc(channels.created_at)).all().map((child) => channelToApi(user, child)).filter(Boolean);
    // Bound legacy inline JSON in SQLite and never open an offloaded payload.
    const maxChars = 8192;
    const origin = parent && row.fork_event_id && orm.select({
      id: events.id, type: events.type, source: events.source, channel_id: events.channel_id,
      created_at: events.created_at, status: events.status, deliver_at: events.deliver_at,
      payload_json_chars: sql<number>`length(${events.payload_json})`,
      payload_json: sql<string>`substr(${events.payload_json}, 1, ${maxChars})`,
    }).from(events).where(originWhere(parent.id, row.fork_event_id)).get();
    return jsonResponse(c, {
      channel, parent: parent ? channelToApi(user, parent) : null,
      children: related(row.id), siblings: parent ? related(parent.id) : [],
      origin: origin ? eventRowToApi({ ...origin, payload_max_chars: maxChars }) : null,
      participants: subscriptions(row.id).map((s) => ({
        subscriberType: s.subscriber_type, subscriberId: s.subscriber_id,
      })),
    });
  });
}
