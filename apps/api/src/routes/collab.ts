import type { Hono, MiddlewareHandler } from "hono";
import { createHash, randomUUID } from "node:crypto";

import {
  CHANNEL_VISIBILITY,
  CHANNEL_KINDS,
  isChannelVisibility,
  isChannelKind,
  schema,
  type ChannelKind,
  type OrgOpsDrizzleDb
} from "@orgops/db";
import { and, asc, eq, gt, inArray, isNull, or } from "drizzle-orm";
import type { AccessControl, RequestUser } from "./access";
import { registerChannelLineageRoutes } from "./channel-lineage";

export type CollabDeps = {
  orm: OrgOpsDrizzleDb;
  jsonResponse: (c: any, data: unknown, status?: number) => Response;
  access: AccessControl;
  requireAuth: MiddlewareHandler<{ Variables: { user: RequestUser } }>;
  insertEvent: (input: Record<string, unknown>, writeRelatedRows?: () => void) => unknown;
  eventRowToApi: (row: any) => unknown;
};

export function registerCollabRoutes(app: Hono<any>, deps: CollabDeps) {
  const { orm, jsonResponse, access } = deps;
  const DIRECT_CHANNEL_PARTICIPANT_TYPES = new Set(["HUMAN", "AGENT"]);
  const CHANNEL_VIEWER_TYPES = new Set(["HUMAN", "AGENT"]);

  function invalidateAgentMemory(agentName: string, channelId?: string) {
    if (channelId) {
      orm.delete(schema.channelMemoryRecent).where(
        and(
          eq(schema.channelMemoryRecent.agent_name, agentName),
          eq(schema.channelMemoryRecent.channel_id, channelId),
        ),
      ).run();
      orm.delete(schema.channelMemoryFull).where(
        and(
          eq(schema.channelMemoryFull.agent_name, agentName),
          eq(schema.channelMemoryFull.channel_id, channelId),
        ),
      ).run();
    }
    orm.delete(schema.crossChannelMemoryRecent)
      .where(eq(schema.crossChannelMemoryRecent.agent_name, agentName)).run();
    orm.delete(schema.crossChannelMemoryFull)
      .where(eq(schema.crossChannelMemoryFull.agent_name, agentName)).run();
  }

  function deleteChannelMemories(channelId: string) {
    const affectedAgents = orm
      .select({ agentName: schema.channelSubscriptions.subscriber_id })
      .from(schema.channelSubscriptions)
      .where(
        and(
          eq(schema.channelSubscriptions.channel_id, channelId),
          eq(schema.channelSubscriptions.subscriber_type, "AGENT"),
        ),
      )
      .all();
    orm.delete(schema.channelMemoryRecent)
      .where(eq(schema.channelMemoryRecent.channel_id, channelId)).run();
    orm.delete(schema.channelMemoryFull)
      .where(eq(schema.channelMemoryFull.channel_id, channelId)).run();
    for (const row of affectedAgents) invalidateAgentMemory(row.agentName);
  }
  const DIRECT_CHANNEL_KIND: Record<
    "humanAgent" | "agentAgent" | "group",
    ChannelKind
  > = {
    humanAgent: CHANNEL_KINDS.HUMAN_AGENT_DM,
    agentAgent: CHANNEL_KINDS.AGENT_AGENT_DM,
    group: CHANNEL_KINDS.DIRECT_GROUP
  } as const;
  const CREATABLE_CHANNEL_KINDS = new Set<ChannelKind>([
    CHANNEL_KINDS.GROUP,
    CHANNEL_KINDS.INTEGRATION_BRIDGE
  ]);

  function isScopedRunner(
    user: RequestUser | undefined,
  ): user is RequestUser & {
    username: "runner";
    runnerScope: {
      mode: "SCOPED";
      allowedAgentName?: string;
    };
  } {
    return user?.username === "runner" && user.runnerScope?.mode === "SCOPED";
  }

  function forbidScopedRunnerMutations(c: any): Response | null {
    const user = c.get("user") as RequestUser | undefined;
    if (!isScopedRunner(user)) return null;
    return jsonResponse(c, { error: "Forbidden" }, 403);
  }

  function normalizeDirectParticipants(input: unknown) {
    if (!Array.isArray(input) || input.length < 2) return [];
    const unique = new Map<
      string,
      { subscriberType: string; subscriberId: string }
    >();
    for (const raw of input) {
      const subscriberType = String((raw as any)?.subscriberType ?? "")
        .trim()
        .toUpperCase();
      const subscriberId = String((raw as any)?.subscriberId ?? "").trim();
      if (
        !DIRECT_CHANNEL_PARTICIPANT_TYPES.has(subscriberType) ||
        !subscriberId
      )
        continue;
      unique.set(`${subscriberType}:${subscriberId}`, {
        subscriberType,
        subscriberId,
      });
    }
    return [...unique.values()].sort((left, right) =>
      `${left.subscriberType}:${left.subscriberId}`.localeCompare(
        `${right.subscriberType}:${right.subscriberId}`,
      ),
    );
  }

  function directChannelNameForParticipants(
    participants: Array<{ subscriberType: string; subscriberId: string }>,
  ) {
    const key = participants
      .map(
        (participant) =>
          `${participant.subscriberType}:${participant.subscriberId}`,
      )
      .join("|");
    const digest = createHash("sha256").update(key).digest("hex").slice(0, 12);
    return `direct-${digest}`;
  }

  function directParticipantKeyForParticipants(
    participants: Array<{ subscriberType: string; subscriberId: string }>,
  ) {
    return participants
      .map(
        (participant) =>
          `${participant.subscriberType}:${participant.subscriberId}`,
      )
      .join("|");
  }

  function inferDirectChannelKind(
    participants: Array<{ subscriberType: string; subscriberId: string }>,
  ) {
    const humanCount = participants.filter(
      (participant) => participant.subscriberType === "HUMAN",
    ).length;
    const agentCount = participants.filter(
      (participant) => participant.subscriberType === "AGENT",
    ).length;
    if (participants.length === 2 && humanCount === 1 && agentCount === 1) {
      return DIRECT_CHANNEL_KIND.humanAgent;
    }
    if (participants.length === 2 && humanCount === 0 && agentCount === 2) {
      return DIRECT_CHANNEL_KIND.agentAgent;
    }
    return DIRECT_CHANNEL_KIND.group;
  }

  function parseMetadataJson(input: unknown) {
    if (input === undefined) return { ok: true as const, value: undefined };
    if (input === null) return { ok: true as const, value: null };
    if (typeof input !== "object" || Array.isArray(input)) {
      return {
        ok: false as const,
        error: "metadata must be an object or null",
      };
    }
    return {
      ok: true as const,
      value: input as Record<string, unknown>,
    };
  }

  function projectedParticipantsFromMetadata(metadata: Record<string, unknown> | null) {
    const federation =
      metadata?.federation &&
      typeof metadata.federation === "object" &&
      !Array.isArray(metadata.federation)
        ? (metadata.federation as Record<string, unknown>)
        : null;
    const projected = Array.isArray(federation?.participants) ? federation.participants : [];
    return projected.flatMap((participant) => {
      const item =
        participant && typeof participant === "object"
          ? (participant as Record<string, unknown>)
          : {};
      const subscriberType = String(item.subscriberType ?? "").trim().toUpperCase();
      const subscriberId = String(item.subscriberId ?? "").trim();
      return subscriberType && subscriberId ? [{ subscriberType, subscriberId }] : [];
    });
  }

  function mergeParticipants(
    local: Array<{ subscriberType: string; subscriberId: string }>,
    projected: Array<{ subscriberType: string; subscriberId: string }>,
  ) {
    const unique = new Map<string, { subscriberType: string; subscriberId: string }>();
    for (const participant of [...local, ...projected]) {
      unique.set(`${participant.subscriberType}:${participant.subscriberId}`, participant);
    }
    return [...unique.values()].sort((left, right) =>
      `${left.subscriberType}:${left.subscriberId}`.localeCompare(
        `${right.subscriberType}:${right.subscriberId}`,
      ),
    );
  }

  function parseStoredMetadata(input: unknown) {
    if (typeof input !== "string" || !input.trim()) return null;
    try {
      const parsed = JSON.parse(input) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }

  function agentExists(agentName: string) {
    const row = orm
      .select({ id: schema.agents.id })
      .from(schema.agents)
      .where(eq(schema.agents.name, agentName))
      .get();
    return Boolean(row);
  }

  function humanExists(username: string) {
    const row = orm
      .select({ id: schema.humans.id })
      .from(schema.humans)
      .where(eq(schema.humans.username, username))
      .get();
    return Boolean(row);
  }

  function teamExists(teamId: string) {
    const row = orm
      .select({ id: schema.teams.id })
      .from(schema.teams)
      .where(eq(schema.teams.id, teamId))
      .get();
    return Boolean(row);
  }

  function isHumanUser(user: RequestUser | undefined): user is RequestUser & { username: string; id?: string } {
    return Boolean(user?.username && user.username !== "runner");
  }

  function findMissingParticipant(
    participants: Array<{ subscriberType: string; subscriberId: string }>,
  ) {
    for (const participant of participants) {
      if (
        participant.subscriberType === "AGENT" &&
        !agentExists(participant.subscriberId)
      ) {
        return participant;
      }
      if (
        participant.subscriberType === "HUMAN" &&
        !humanExists(participant.subscriberId)
      ) {
        return participant;
      }
    }
    return null;
  }

  function findMissingViewer(input: { viewerType: string; viewerId: string }) {
    if (input.viewerType === "AGENT" && !agentExists(input.viewerId)) {
      return `${input.viewerType} not found: ${input.viewerId}`;
    }
    if (input.viewerType === "HUMAN" && !humanExists(input.viewerId)) {
      return `${input.viewerType} not found: ${input.viewerId}`;
    }
    return null;
  }

  function ensureDirectChannel(
    participants: Array<{ subscriberType: string; subscriberId: string }>,
    description?: string | null,
    ownerHumanId?: string | null,
  ) {
    const directParticipantKey =
      directParticipantKeyForParticipants(participants);
    const kind = inferDirectChannelKind(participants);
    const existing = orm
      .select()
      .from(schema.channels)
      .where(eq(schema.channels.direct_participant_key, directParticipantKey))
      .get() as any;

    if (existing) {
      for (const participant of participants) {
        orm
          .insert(schema.channelSubscriptions)
          .values({
            channel_id: existing.id,
            subscriber_type: participant.subscriberType,
            subscriber_id: participant.subscriberId,
          })
          .onConflictDoNothing()
          .run();
      }
      return {
        id: existing.id,
        created: false,
        name: existing.name,
        kind: existing.kind,
      };
    }

    const id = randomUUID();
    const name = directChannelNameForParticipants(participants);
    orm
      .insert(schema.channels)
      .values({
        id,
        name,
        description: description ?? "Direct channel",
        metadata_json: null,
        visibility: CHANNEL_VISIBILITY.PRIVATE,
        owner_human_id: ownerHumanId ?? null,
        kind,
        direct_participant_key: directParticipantKey,
        created_at: Date.now(),
        archived_at: null,
      })
      .run();
    orm
      .insert(schema.channelSubscriptions)
      .values(
        participants.map((participant) => ({
          channel_id: id,
          subscriber_type: participant.subscriberType,
          subscriber_id: participant.subscriberId,
        })),
      )
      .onConflictDoNothing()
      .run();
    return { id, created: true, name, kind };
  }

  app.get("/api/teams", (c) => {
    const rows = orm.select().from(schema.teams).all() as any[];
    return jsonResponse(c, rows);
  });

  app.get("/api/teams/me", (c) => {
    const user = c.get("user") as RequestUser | undefined;
    if (!user?.username || user.username === "runner") return jsonResponse(c, []);
    const teamIds = orm
      .select({ teamId: schema.teamMemberships.team_id })
      .from(schema.teamMemberships)
      .where(
        and(
          eq(schema.teamMemberships.member_type, "HUMAN"),
          eq(schema.teamMemberships.member_id, user.username),
        ),
      )
      .all()
      .map((row) => row.teamId);
    if (teamIds.length === 0) return jsonResponse(c, []);
    const rows = orm
      .select({ id: schema.teams.id, name: schema.teams.name })
      .from(schema.teams)
      .where(inArray(schema.teams.id, teamIds))
      .all();
    return jsonResponse(c, rows);
  });

  app.post("/api/teams", async (c) => {
    const forbidden = forbidScopedRunnerMutations(c);
    if (forbidden) return forbidden;
    const body = await c.req.json();
    const id = randomUUID();
    orm
      .insert(schema.teams)
      .values({
        id,
        name: body.name,
        description: body.description ?? null,
        created_at: Date.now(),
      })
      .run();
    return jsonResponse(c, { id }, 201);
  });

  app.patch("/api/teams/:id", async (c) => {
    const forbidden = forbidScopedRunnerMutations(c);
    if (forbidden) return forbidden;
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) return jsonResponse(c, { error: "Name is required" }, 400);
    orm.update(schema.teams).set({ name }).where(eq(schema.teams.id, id)).run();
    return jsonResponse(c, { ok: true });
  });

  const deleteTeamHandler = (c: any) => {
    const forbidden = forbidScopedRunnerMutations(c);
    if (forbidden) return forbidden;
    const id = c.req.param("id");
    orm
      .delete(schema.teamMemberships)
      .where(eq(schema.teamMemberships.team_id, id))
      .run();
    orm
      .delete(schema.channelSubscriptions)
      .where(
        and(
          eq(schema.channelSubscriptions.subscriber_type, "TEAM"),
          eq(schema.channelSubscriptions.subscriber_id, id),
        ),
      )
      .run();
    const existing = orm
      .select({ id: schema.teams.id })
      .from(schema.teams)
      .where(eq(schema.teams.id, id))
      .get();
    orm.delete(schema.teams).where(eq(schema.teams.id, id)).run();
    if (!existing) return jsonResponse(c, { error: "Not found" }, 404);
    return jsonResponse(c, { ok: true });
  };

  app.delete("/api/teams/:id", deleteTeamHandler);
  app.post("/api/teams/:id/delete", deleteTeamHandler);

  app.get("/api/teams/:id/members", (c) => {
    const id = c.req.param("id");
    const rows = orm
      .select({
        member_type: schema.teamMemberships.member_type,
        member_id: schema.teamMemberships.member_id,
      })
      .from(schema.teamMemberships)
      .where(eq(schema.teamMemberships.team_id, id))
      .orderBy(
        asc(schema.teamMemberships.member_type),
        asc(schema.teamMemberships.member_id),
      )
      .all() as { member_type: string; member_id: string }[];
    return jsonResponse(
      c,
      rows.map((row) => ({
        memberType: row.member_type,
        memberId: row.member_id,
      })),
    );
  });

  app.post("/api/teams/:id/members", async (c) => {
    const forbidden = forbidScopedRunnerMutations(c);
    if (forbidden) return forbidden;
    const id = c.req.param("id");
    const body = await c.req.json();
    orm
      .insert(schema.teamMemberships)
      .values({
        team_id: id,
        member_type: body.memberType,
        member_id: body.memberId,
      })
      .onConflictDoNothing()
      .run();
    return jsonResponse(c, { ok: true });
  });

  app.delete("/api/teams/:id/members/:memberType/:memberId", (c) => {
    const forbidden = forbidScopedRunnerMutations(c);
    if (forbidden) return forbidden;
    const { id, memberType, memberId } = c.req.param();
    orm
      .delete(schema.teamMemberships)
      .where(
        and(
          eq(schema.teamMemberships.team_id, id),
          eq(schema.teamMemberships.member_type, memberType),
          eq(schema.teamMemberships.member_id, memberId),
        ),
      )
      .run();
    return jsonResponse(c, { ok: true });
  });

  function channelToApi(user: RequestUser | undefined, row: typeof schema.channels.$inferSelect) {
      const { parent_channel_id, fork_event_id, fork_kind, thread_ts, ...channel } = row;
      if (!access.canViewChannel(user, channel.id)) return null;
      const showParent = parent_channel_id && access.canViewChannel(user, parent_channel_id);
      const participants = orm
        .select({
          subscriber_type: schema.channelSubscriptions.subscriber_type,
          subscriber_id: schema.channelSubscriptions.subscriber_id,
        })
        .from(schema.channelSubscriptions)
        .where(eq(schema.channelSubscriptions.channel_id, channel.id))
        .orderBy(
          asc(schema.channelSubscriptions.subscriber_type),
          asc(schema.channelSubscriptions.subscriber_id),
        )
        .all()
        .map((participant) => ({
          subscriberType: participant.subscriber_type,
          subscriberId: participant.subscriber_id,
        }));
      const metadata = parseStoredMetadata(channel.metadata_json);
      const shares = orm
        .select({
          viewer_type: schema.channelViewers.viewer_type,
          viewer_id: schema.channelViewers.viewer_id,
        })
        .from(schema.channelViewers)
        .where(eq(schema.channelViewers.channel_id, channel.id))
        .orderBy(
          asc(schema.channelViewers.viewer_type),
          asc(schema.channelViewers.viewer_id),
        )
        .all()
        .map((viewer) => ({
          viewerType: viewer.viewer_type,
          viewerId: viewer.viewer_id,
        }));
      return {
        ...channel,
        parentChannelId: showParent ? parent_channel_id : null,
        forkEventId: showParent ? fork_event_id : null,
        forkKind: showParent ? fork_kind : null,
        visibility:
          channel.visibility === CHANNEL_VISIBILITY.PRIVATE
            ? CHANNEL_VISIBILITY.PRIVATE
            : CHANNEL_VISIBILITY.PUBLIC,
        ownerHumanId: channel.owner_human_id ?? null,
        metadata,
        participants: mergeParticipants(participants, projectedParticipantsFromMetadata(metadata)),
        kind: channel.kind ?? CHANNEL_KINDS.GROUP,
        directParticipantKey: channel.direct_participant_key ?? undefined,
        archivedAt: channel.archived_at ?? null,
        shares,
        canPost: access.canPostToChannel(user, channel.id),
        canManage: access.canManageChannel(user, channel.id),
      };
  }

  registerChannelLineageRoutes(app, { ...deps, channelToApi, parseStoredMetadata });

  app.get("/api/channels", (c) => {
    const user = c.get("user") as RequestUser | undefined;
    const includeArchived =
      new URL(c.req.url).searchParams.get("includeArchived") === "1";
    const rows = (includeArchived
      ? orm.select().from(schema.channels)
      : orm.select().from(schema.channels).where(isNull(schema.channels.archived_at))
    ).all();
    return jsonResponse(c, rows.map((row) => channelToApi(user, row)).filter(Boolean));
  });

  app.get("/api/channels/:id", (c) => {
    const id = c.req.param("id");
    const user = c.get("user") as RequestUser | undefined;
    const channel = orm
      .select({
        id: schema.channels.id,
        name: schema.channels.name,
        archivedAt: schema.channels.archived_at,
      })
      .from(schema.channels)
      .where(eq(schema.channels.id, id))
      .get();
    if (!channel || !access.canViewChannel(user, id)) {
      return jsonResponse(c, { error: "Not found" }, 404);
    }
    return jsonResponse(c, {
      id: channel.id,
      name: channel.name,
      archivedAt: channel.archivedAt ?? null,
    });
  });

  app.post("/api/channels", async (c) => {
    const forbidden = forbidScopedRunnerMutations(c);
    if (forbidden) return forbidden;
    const body = await c.req.json();
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) return jsonResponse(c, { error: "Name is required" }, 400);
    const requestedKindRaw =
      typeof body.kind === "string" ? body.kind.trim().toUpperCase() : "";
    const requestedKind = isChannelKind(requestedKindRaw)
      ? requestedKindRaw
      : CHANNEL_KINDS.GROUP;
    if (!CREATABLE_CHANNEL_KINDS.has(requestedKind)) {
      return jsonResponse(
        c,
        {
          error: `Invalid channel kind. Allowed values: ${[...CREATABLE_CHANNEL_KINDS].join(", ")}`
        },
        400
      );
    }
    const parsedMetadata = parseMetadataJson(body.metadata);
    if (!parsedMetadata.ok) {
      return jsonResponse(c, { error: parsedMetadata.error }, 400);
    }
    const user = c.get("user") as RequestUser | undefined;
    const visibilityRaw =
      typeof body.visibility === "string" ? body.visibility.trim().toUpperCase() : "";
    const visibility = isChannelVisibility(visibilityRaw)
      ? visibilityRaw
      : CHANNEL_VISIBILITY.PUBLIC;
    const ownerHumanId =
      visibility === CHANNEL_VISIBILITY.PRIVATE
        ? (user?.username && user.username !== "runner" ? user.id ?? null : null)
        : null;
    if (visibility === CHANNEL_VISIBILITY.PRIVATE && !ownerHumanId) {
      return jsonResponse(
        c,
        { error: "Authenticated human user required for private channels" },
        401,
      );
    }
    const id = randomUUID();
    orm
      .insert(schema.channels)
      .values({
        id,
        name,
        description: body.description ?? null,
        metadata_json:
          parsedMetadata.value === undefined
            ? null
            : parsedMetadata.value === null
              ? null
              : JSON.stringify(parsedMetadata.value),
        visibility,
        owner_human_id: ownerHumanId,
        kind: requestedKind,
        direct_participant_key: null,
        created_at: Date.now(),
        archived_at: null,
      })
      .run();
    if (ownerHumanId && user?.username) {
      orm
        .insert(schema.channelSubscriptions)
        .values({
          channel_id: id,
          subscriber_type: "HUMAN",
          subscriber_id: user.username,
        })
        .onConflictDoNothing()
        .run();
    }
    return jsonResponse(c, { id }, 201);
  });

  app.post("/api/channels/direct", async (c) => {
    const forbidden = forbidScopedRunnerMutations(c);
    if (forbidden) return forbidden;
    const body = await c.req.json().catch(() => ({}));
    const participants = normalizeDirectParticipants(body.participants);
    if (participants.length < 2) {
      return jsonResponse(
        c,
        { error: "At least two HUMAN/AGENT participants are required" },
        400,
      );
    }
    const missingParticipant = findMissingParticipant(participants);
    if (missingParticipant) {
      return jsonResponse(
        c,
        {
          error: `${missingParticipant.subscriberType} participant not found: ${missingParticipant.subscriberId}`,
        },
        404,
      );
    }
    const user = c.get("user") as RequestUser | undefined;
    if (user?.username && user.username !== "runner") {
      const mismatchedHuman = participants.find(
        (participant) =>
          participant.subscriberType === "HUMAN" &&
          participant.subscriberId !== user.username,
      );
      if (mismatchedHuman) {
        return jsonResponse(
          c,
          { error: "HUMAN participant must match authenticated user" },
          403,
        );
      }
    }
    const direct = ensureDirectChannel(
      participants,
      body.description,
      user?.username && user.username !== "runner" ? user.id ?? null : null,
    );
    return jsonResponse(c, direct, direct.created ? 201 : 200);
  });

  app.post("/api/channels/direct/human-agent", async (c) => {
    const forbidden = forbidScopedRunnerMutations(c);
    if (forbidden) return forbidden;
    const body = await c.req.json().catch(() => ({}));
    const user = c.get("user") as RequestUser | undefined;
    const humanId = user?.username;
    const agentName =
      typeof body.agentName === "string" ? body.agentName.trim() : "";
    if (!humanId || humanId === "runner") {
      return jsonResponse(
        c,
        { error: "Authenticated human user required" },
        401,
      );
    }
    if (!agentName)
      return jsonResponse(c, { error: "agentName is required" }, 400);
    if (!agentExists(agentName)) {
      return jsonResponse(c, { error: `AGENT not found: ${agentName}` }, 404);
    }
    if (!access.canViewAgent(user, agentName)) {
      return jsonResponse(c, { error: "AGENT not found" }, 404);
    }
    const direct = ensureDirectChannel(
      normalizeDirectParticipants([
        { subscriberType: "HUMAN", subscriberId: humanId },
        { subscriberType: "AGENT", subscriberId: agentName },
      ]),
      body.description ?? "Human-agent direct channel",
      user?.id ?? null,
    );
    return jsonResponse(c, direct, direct.created ? 201 : 200);
  });

  app.post("/api/channels/direct/agent-agent", async (c) => {
    const forbidden = forbidScopedRunnerMutations(c);
    if (forbidden) return forbidden;
    const body = await c.req.json().catch(() => ({}));
    const leftAgentName =
      typeof body.leftAgentName === "string" ? body.leftAgentName.trim() : "";
    const rightAgentName =
      typeof body.rightAgentName === "string" ? body.rightAgentName.trim() : "";
    if (!leftAgentName || !rightAgentName) {
      return jsonResponse(
        c,
        { error: "leftAgentName and rightAgentName are required" },
        400,
      );
    }
    if (leftAgentName === rightAgentName) {
      return jsonResponse(
        c,
        { error: "leftAgentName and rightAgentName must differ" },
        400,
      );
    }
    if (!agentExists(leftAgentName)) {
      return jsonResponse(c, { error: `AGENT not found: ${leftAgentName}` }, 404);
    }
    if (!agentExists(rightAgentName)) {
      return jsonResponse(c, { error: `AGENT not found: ${rightAgentName}` }, 404);
    }
    const user = c.get("user") as RequestUser | undefined;
    const direct = ensureDirectChannel(
      normalizeDirectParticipants([
        { subscriberType: "AGENT", subscriberId: leftAgentName },
        { subscriberType: "AGENT", subscriberId: rightAgentName },
      ]),
      body.description ?? "Agent-agent direct channel",
      user?.username && user.username !== "runner" ? user.id ?? null : null,
    );
    return jsonResponse(c, direct, direct.created ? 201 : 200);
  });

  app.patch("/api/channels/:id", async (c) => {
    const forbidden = forbidScopedRunnerMutations(c);
    if (forbidden) return forbidden;
    const id = c.req.param("id");
    const user = c.get("user") as RequestUser | undefined;
    if (!access.canManageChannel(user, id)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const rawBody = await c.req.json();
    const body =
      rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
    const parsedMetadata = parseMetadataJson(body.metadata);
    if (!parsedMetadata.ok) {
      return jsonResponse(c, { error: parsedMetadata.error }, 400);
    }
    const nextValues: Record<string, unknown> = {};
    if (typeof body.name === "string") nextValues.name = body.name;
    if ("description" in body) nextValues.description = body.description ?? null;
    if ("visibility" in body) {
      const visibilityRaw =
        typeof body.visibility === "string" ? body.visibility.trim().toUpperCase() : "";
      if (!isChannelVisibility(visibilityRaw)) {
        return jsonResponse(c, { error: "Invalid visibility. Expected PUBLIC or PRIVATE" }, 400);
      }
      if (visibilityRaw === CHANNEL_VISIBILITY.PRIVATE) {
        if (!user?.username || user.username === "runner" || !user.id) {
          return jsonResponse(c, { error: "Authenticated human user required for private channels" }, 401);
        }
        nextValues.visibility = CHANNEL_VISIBILITY.PRIVATE;
        nextValues.owner_human_id = user.id;
      } else {
        nextValues.visibility = CHANNEL_VISIBILITY.PUBLIC;
        nextValues.owner_human_id = null;
      }
    }
    if (parsedMetadata.value !== undefined) {
      nextValues.metadata_json =
        parsedMetadata.value === null
          ? null
          : JSON.stringify(parsedMetadata.value);
    }
    if (Object.keys(nextValues).length === 0) {
      return jsonResponse(c, { error: "No channel fields to update" }, 400);
    }
    orm
      .update(schema.channels)
      .set(nextValues)
      .where(eq(schema.channels.id, id))
      .run();
    return jsonResponse(c, { ok: true });
  });

  const archiveChannelHandler = (archived: boolean) => (c: any) => {
    const forbidden = forbidScopedRunnerMutations(c);
    if (forbidden) return forbidden;
    const id = c.req.param("id");
    const user = c.get("user") as RequestUser | undefined;
    if (!access.canManageChannel(user, id)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const existing = orm
      .select({ id: schema.channels.id })
      .from(schema.channels)
      .where(eq(schema.channels.id, id))
      .get();
    deleteChannelMemories(id);
    if (!existing) return jsonResponse(c, { error: "Not found" }, 404);
    const archivedAt = archived ? Date.now() : null;
    orm
      .update(schema.channels)
      .set({ archived_at: archivedAt })
      .where(eq(schema.channels.id, id))
      .run();
    return jsonResponse(c, { ok: true, id, archivedAt });
  };

  app.post("/api/channels/:id/archive", archiveChannelHandler(true));
  app.post("/api/channels/:id/unarchive", archiveChannelHandler(false));

  const deleteChannelHandler = (c: any) => {
    const forbidden = forbidScopedRunnerMutations(c);
    if (forbidden) return forbidden;
    const id = c.req.param("id");
    const user = c.get("user") as RequestUser | undefined;
    if (!access.canManageChannel(user, id)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const existing = orm
      .select({ id: schema.channels.id })
      .from(schema.channels)
      .where(eq(schema.channels.id, id))
      .get();
    if (existing) deleteChannelMemories(id);
    orm
      .delete(schema.recurringSchedules)
      .where(eq(schema.recurringSchedules.channel_id, id))
      .run();
    orm
      .delete(schema.channelSubscriptions)
      .where(eq(schema.channelSubscriptions.channel_id, id))
      .run();
    orm
      .delete(schema.channelShareLinks)
      .where(eq(schema.channelShareLinks.channel_id, id))
      .run();
    orm
      .delete(schema.channelViewers)
      .where(eq(schema.channelViewers.channel_id, id))
      .run();
    orm.delete(schema.channels).where(eq(schema.channels.id, id)).run();
    return jsonResponse(c, { ok: true, deleted: Boolean(existing) });
  };

  app.delete("/api/channels/:id", deleteChannelHandler);
  app.post("/api/channels/:id/delete", deleteChannelHandler);

  app.delete("/api/channels", (c) => {
    const forbidden = forbidScopedRunnerMutations(c);
    if (forbidden) return forbidden;
    const user = c.get("user") as RequestUser | undefined;
    const channelIds = orm
      .select({ id: schema.channels.id })
      .from(schema.channels)
      .all()
      .map((row) => row.id)
      .filter((channelId) => access.canManageChannel(user, channelId));
    if (channelIds.length === 0) {
      return jsonResponse(c, { ok: true, deletedCount: 0 });
    }
    for (const channelId of channelIds) {
      deleteChannelMemories(channelId);
      orm
        .delete(schema.recurringSchedules)
        .where(eq(schema.recurringSchedules.channel_id, channelId))
        .run();
      orm
        .delete(schema.channelSubscriptions)
        .where(eq(schema.channelSubscriptions.channel_id, channelId))
        .run();
      orm
        .delete(schema.channelShareLinks)
        .where(eq(schema.channelShareLinks.channel_id, channelId))
        .run();
      orm
        .delete(schema.channelViewers)
        .where(eq(schema.channelViewers.channel_id, channelId))
        .run();
      orm.delete(schema.channels).where(eq(schema.channels.id, channelId)).run();
    }
    return jsonResponse(c, { ok: true, deletedCount: channelIds.length });
  });

  app.post("/api/channels/:id/subscribe", async (c) => {
    const id = c.req.param("id");
    const user = c.get("user") as RequestUser | undefined;
    const body = await c.req.json();
    const subscriberType = String(body.subscriberType ?? "").trim().toUpperCase();
    const subscriberId = String(body.subscriberId ?? "").trim();
    if (!subscriberId || (subscriberType !== "AGENT" && subscriberType !== "HUMAN" && subscriberType !== "TEAM")) {
      return jsonResponse(
        c,
        { error: "Only AGENT, HUMAN, and TEAM channel subscriptions are supported" },
        400,
      );
    }
    if (subscriberType === "AGENT" && !agentExists(subscriberId)) {
      return jsonResponse(c, { error: `AGENT not found: ${subscriberId}` }, 404);
    }
    if (subscriberType === "HUMAN" && !humanExists(subscriberId)) {
      return jsonResponse(c, { error: `HUMAN not found: ${subscriberId}` }, 404);
    }
    if (subscriberType === "TEAM" && !teamExists(subscriberId)) {
      return jsonResponse(c, { error: `TEAM not found: ${subscriberId}` }, 404);
    }
    const scopedRunner = isScopedRunner(user) ? user : null;
    if (scopedRunner) {
      const allowedAgentName = scopedRunner.runnerScope?.allowedAgentName ?? "";
      if (subscriberType !== "AGENT" || subscriberId !== allowedAgentName) {
        return jsonResponse(c, { error: "Scoped runner can subscribe only its own AGENT identity" }, 403);
      }
      if (!access.canManageChannel(user, id)) {
        return jsonResponse(c, { error: "Forbidden" }, 403);
      }
    } else if (!access.canManageChannel(user, id)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    orm
      .insert(schema.channelSubscriptions)
      .values({
        channel_id: id,
        subscriber_type: subscriberType,
        subscriber_id: subscriberId,
      })
      .onConflictDoNothing()
      .run();
    if (subscriberType === "AGENT") invalidateAgentMemory(subscriberId);
    return jsonResponse(c, { ok: true });
  });

  app.post("/api/channels/:id/unsubscribe", async (c) => {
    const id = c.req.param("id");
    const user = c.get("user") as RequestUser | undefined;
    const body = await c.req.json();
    const subscriberType = String(body.subscriberType ?? "").trim().toUpperCase();
    const subscriberId = String(body.subscriberId ?? "").trim();
    if (!subscriberType || !subscriberId) {
      return jsonResponse(c, { error: "subscriberType and subscriberId are required" }, 400);
    }
    const scopedRunner = isScopedRunner(user) ? user : null;
    if (scopedRunner) {
      const allowedAgentName = scopedRunner.runnerScope?.allowedAgentName ?? "";
      if (subscriberType !== "AGENT" || subscriberId !== allowedAgentName) {
        return jsonResponse(c, { error: "Scoped runner can unsubscribe only its own AGENT identity" }, 403);
      }
      if (!access.canManageChannel(user, id)) {
        return jsonResponse(c, { error: "Forbidden" }, 403);
      }
    } else if (!access.canManageChannel(user, id)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    orm
      .delete(schema.channelSubscriptions)
      .where(
        and(
          eq(schema.channelSubscriptions.channel_id, id),
          eq(schema.channelSubscriptions.subscriber_type, subscriberType),
          eq(schema.channelSubscriptions.subscriber_id, subscriberId),
        ),
      )
      .run();
    if (subscriberType === "AGENT") invalidateAgentMemory(subscriberId, id);
    return jsonResponse(c, { ok: true });
  });

  app.get("/api/channels/:id/shares", (c) => {
    const id = c.req.param("id");
    const user = c.get("user") as RequestUser | undefined;
    if (!access.canViewChannel(user, id)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const rows = orm
      .select({
        viewer_type: schema.channelViewers.viewer_type,
        viewer_id: schema.channelViewers.viewer_id,
      })
      .from(schema.channelViewers)
      .where(eq(schema.channelViewers.channel_id, id))
      .orderBy(
        asc(schema.channelViewers.viewer_type),
        asc(schema.channelViewers.viewer_id),
      )
      .all() as { viewer_type: string; viewer_id: string }[];
    return jsonResponse(
      c,
      rows.map((row) => ({
        viewerType: row.viewer_type,
        viewerId: row.viewer_id,
      })),
    );
  });

  app.post("/api/channels/:id/share-link", (c) => {
    const id = c.req.param("id");
    const user = c.get("user") as RequestUser | undefined;
    if (!access.canManageChannel(user, id)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    if (!isHumanUser(user)) {
      return jsonResponse(c, { error: "Authenticated human user required" }, 401);
    }
    const now = Date.now();
    const token = randomUUID();
    orm
      .insert(schema.channelShareLinks)
      .values({
        id: randomUUID(),
        token,
        channel_id: id,
        created_by_human_id: user.id ?? null,
        created_at: now,
        expires_at: now + 7 * 24 * 60 * 60 * 1000,
        revoked_at: null,
      })
      .run();
    return jsonResponse(c, { token, channelId: id });
  });

  app.post("/api/channel-share-links/:token/claim", (c) => {
    const token = c.req.param("token").trim();
    const user = c.get("user") as RequestUser | undefined;
    if (!isHumanUser(user)) {
      return jsonResponse(c, { error: "Authenticated human user required" }, 401);
    }
    if (!token) return jsonResponse(c, { error: "token is required" }, 400);
    const now = Date.now();
    const link = orm
      .select({ channelId: schema.channelShareLinks.channel_id })
      .from(schema.channelShareLinks)
      .where(
        and(
          eq(schema.channelShareLinks.token, token),
          isNull(schema.channelShareLinks.revoked_at),
          or(
            isNull(schema.channelShareLinks.expires_at),
            gt(schema.channelShareLinks.expires_at, now),
          ) as any,
        ),
      )
      .get() as { channelId: string } | undefined;
    if (!link) {
      return jsonResponse(c, { error: "Share link not found or expired" }, 404);
    }
    const channel = orm
      .select({ id: schema.channels.id })
      .from(schema.channels)
      .where(eq(schema.channels.id, link.channelId))
      .get();
    if (!channel) return jsonResponse(c, { error: "Channel not found" }, 404);
    orm
      .insert(schema.channelViewers)
      .values({
        channel_id: link.channelId,
        viewer_type: "HUMAN",
        viewer_id: user.username,
        created_at: now,
      })
      .onConflictDoNothing()
      .run();
    return jsonResponse(c, { ok: true, channelId: link.channelId });
  });

  app.post("/api/channels/:id/share", async (c) => {
    const id = c.req.param("id");
    const user = c.get("user") as RequestUser | undefined;
    if (!access.canManageChannel(user, id)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const body = await c.req.json().catch(() => ({}));
    const viewerType = String(body.viewerType ?? "").trim().toUpperCase();
    const viewerId = String(body.viewerId ?? "").trim();
    if (!viewerId || !CHANNEL_VIEWER_TYPES.has(viewerType)) {
      return jsonResponse(
        c,
        { error: "Only AGENT and HUMAN channel viewers are supported" },
        400,
      );
    }
    const missingViewer = findMissingViewer({ viewerType, viewerId });
    if (missingViewer) return jsonResponse(c, { error: missingViewer }, 404);
    orm
      .insert(schema.channelViewers)
      .values({
        channel_id: id,
        viewer_type: viewerType,
        viewer_id: viewerId,
        created_at: Date.now(),
      })
      .onConflictDoNothing()
      .run();
    return jsonResponse(c, { ok: true });
  });

  app.post("/api/channels/:id/unshare", async (c) => {
    const id = c.req.param("id");
    const user = c.get("user") as RequestUser | undefined;
    if (!access.canManageChannel(user, id)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const body = await c.req.json().catch(() => ({}));
    const viewerType = String(body.viewerType ?? "").trim().toUpperCase();
    const viewerId = String(body.viewerId ?? "").trim();
    if (!viewerType || !viewerId) {
      return jsonResponse(c, { error: "viewerType and viewerId are required" }, 400);
    }
    orm
      .delete(schema.channelViewers)
      .where(
        and(
          eq(schema.channelViewers.channel_id, id),
          eq(schema.channelViewers.viewer_type, viewerType),
          eq(schema.channelViewers.viewer_id, viewerId),
        ),
      )
      .run();
    return jsonResponse(c, { ok: true });
  });

  app.get("/api/channels/:id/participants", (c) => {
    const id = c.req.param("id");
    const user = c.get("user") as RequestUser | undefined;
    if (!access.canViewChannel(user, id)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const channel = orm
      .select({ metadataJson: schema.channels.metadata_json })
      .from(schema.channels)
      .where(eq(schema.channels.id, id))
      .get() as { metadataJson?: string | null } | undefined;
    const rows = orm
      .select({
        subscriber_type: schema.channelSubscriptions.subscriber_type,
        subscriber_id: schema.channelSubscriptions.subscriber_id,
      })
      .from(schema.channelSubscriptions)
      .where(eq(schema.channelSubscriptions.channel_id, id))
      .orderBy(
        asc(schema.channelSubscriptions.subscriber_type),
        asc(schema.channelSubscriptions.subscriber_id),
      )
      .all() as { subscriber_type: string; subscriber_id: string }[];
    return jsonResponse(
      c,
      mergeParticipants(
        rows.map((row) => ({
          subscriberType: row.subscriber_type,
          subscriberId: row.subscriber_id,
        })),
        projectedParticipantsFromMetadata(parseStoredMetadata(channel?.metadataJson)),
      ),
    );
  });

  app.get("/api/conversations", (c) => {
    const rows = orm.select().from(schema.conversations).all() as any[];
    return jsonResponse(c, rows);
  });

  app.post("/api/conversations", async (c) => {
    const forbidden = forbidScopedRunnerMutations(c);
    if (forbidden) return forbidden;
    const body = await c.req.json();
    const id = randomUUID();
    orm
      .insert(schema.conversations)
      .values({
        id,
        kind: body.kind,
        human_id: body.humanId,
        agent_name: body.agentName ?? null,
        channel_id: body.channelId ?? null,
        title: body.title ?? null,
        created_at: Date.now(),
      })
      .run();
    return jsonResponse(c, { id }, 201);
  });

  app.get("/api/conversations/:id/threads", (c) => {
    const id = c.req.param("id");
    const rows = orm
      .select()
      .from(schema.threads)
      .where(eq(schema.threads.conversation_id, id))
      .all() as any[];
    return jsonResponse(c, rows);
  });

  app.post("/api/conversations/:id/threads", async (c) => {
    const forbidden = forbidScopedRunnerMutations(c);
    if (forbidden) return forbidden;
    const conversationId = c.req.param("id");
    const body = await c.req.json();
    const id = randomUUID();
    orm
      .insert(schema.threads)
      .values({
        id,
        conversation_id: conversationId,
        title: body.title ?? null,
        created_at: Date.now(),
      })
      .run();
    return jsonResponse(c, { id }, 201);
  });
}
