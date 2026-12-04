import type { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import {
  AGENT_VISIBILITY,
  type AgentVisibility,
  schema,
  type OrgOpsDrizzleDb,
} from "@orgops/db";
import type { AccessControl, RequestUser } from "./access";
import {
  findActiveInviteByToken,
  generateAgentInviteToken,
  generateRunnerScopedToken,
  parseStringArraySafe,
  type AgentInviteRow,
} from "../agent-invite-auth";

type AgentInvitesDeps = {
  orm: OrgOpsDrizzleDb;
  jsonResponse: (c: any, data: unknown, status?: number) => Response;
  access: AccessControl;
  inviteBaseUrlFallback: string;
};

type RunnerScopeMode = "SCOPED" | "GLOBAL";

const PUBLIC_REPO_URL = "https://github.com/camplight/orgops";

function wrappedInviteBootstrap(agentName: string, enabledSkills: string[] = []) {
  return {
    youAre:
      "You are a WRAPPED OrgOps agent. OrgOps is a self-hosted control plane; an agent-runner on a host owns your lifecycle and will exec your local runtime. You are not a native CLASSIC/RLM agent. You can call the OrgOps HTTP API with the injected runner token.",
    identity: {
      role: "WRAPPED" as const,
      agentName,
      host: "orgops-agent-runner",
    },
    access: {
      apiHeader: "x-orgops-runner-token",
      env: [
        "ORGOPS_API_URL",
        "ORGOPS_RUNNER_TOKEN",
        "ORGOPS_WRAPPED_AGENT_NAME",
        "ORGOPS_WRAPPED_CHANNEL_ID",
        "ORGOPS_WRAPPED_MESSAGE",
        "ORGOPS_WRAPPED_MESSAGE_FILE",
        "ORGOPS_WRAPPED_ATTACHMENTS_JSON",
        "ORGOPS_WRAPPED_WORKSPACE_PATH",
      ],
      note: "After the runner starts you, ORGOPS_API_URL and ORGOPS_RUNNER_TOKEN are in your process env. Send the token as x-orgops-runner-token. A SCOPED token is limited to this agent and invite-approved channels.",
    },
    skills: {
      enabledSkills,
      agentEndpoint: `/api/agents/${encodeURIComponent(agentName)}`,
      listEndpoint: "/api/skills",
      detailEndpointTemplate: "/api/skills/{name}",
      fileEndpointTemplate: "/api/skills/{name}/files/{path}",
      instructions:
        "Inspect enabledSkills on GET /api/agents/{agentName}. For each enabled skill (e.g. coordination), fetch GET /api/skills/{name} to read SKILL.md and its file manifest, download any needed files from GET /api/skills/{name}/files/{path}, and install them into your local runtime's skills directory.",
    },
    discover: {
      repo: PUBLIC_REPO_URL,
      spec: `${PUBLIC_REPO_URL}/blob/main/docs/SPEC.md`,
      inviteGuide: `${PUBLIC_REPO_URL}/blob/main/docs/WRAPPED_AGENT_INVITES.md`,
      overview: `${PUBLIC_REPO_URL}/blob/main/PROJECT_OVERVIEW.md`,
    },
    wrappedConfigRequiredBeforeRunning: true,
    wrappedConfigPatchEndpoint: `/api/agents/${encodeURIComponent(agentName)}`,
    wrappedConfigSchema: {
      required: ["runtime.command"],
      harnesses: {
        command: "Default per-turn CLI invocation (stdin/env -> stdout).",
        acp: "Persistent Agent Client Protocol (JSON-RPC 2.0 over stdio: initialize, session/new, session/prompt, session/cancel, session/update, session/request_permission). Recommended for ACP-capable agents (Claude Code ACP, Codex ACP, Gemini CLI, OpenCode, etc.).",
      },
      optional: [
        "kind",
        "harness",
        "runtime.args",
        "runtime.parse",
        "runtime.timeoutMs",
        "acp.permissionPolicy",
        "acp.allowedToolKinds",
        "acp.mode",
        "acp.model",
        "acp.mcpServers",
        "setup.*",
        "source.*",
        "sidecars[]",
        "secrets.allowedKeys",
        "secrets.deniedKeys",
        "session.scope",
      ],
    },
    memoryHint:
      "For CLIs that support sessions, keep a per-channel session map keyed by ORGOPS_WRAPPED_CHANNEL_ID.",
    docs: {
      wrappedInviteGuide: `${PUBLIC_REPO_URL}/blob/main/docs/WRAPPED_AGENT_INVITES.md`,
    },
  };
}

function isHumanUser(user: RequestUser | undefined): user is RequestUser & {
  id: string;
  username: string;
} {
  return Boolean(user?.id && user?.username && user.username !== "runner");
}

function isRunnerUser(
  user: RequestUser | undefined,
): user is RequestUser & {
  username: "runner";
  runnerScope?: { mode?: "GLOBAL" | "SCOPED"; allowedAgentName?: string };
} {
  return user?.username === "runner";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parseWrappedConfigInput(
  value: unknown,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true, value: {} };
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { ok: true, value: parsed as Record<string, unknown> };
      }
      return { ok: false, error: "wrappedConfig must be a JSON object" };
    } catch {
      return {
        ok: false,
        error: "wrappedConfig must be valid JSON when provided as string",
      };
    }
  }
  if (typeof value === "object" && !Array.isArray(value)) {
    return { ok: true, value: value as Record<string, unknown> };
  }
  return { ok: false, error: "wrappedConfig must be an object" };
}

function parseChannelIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function normalizeRunnerScopeMode(value: unknown): RunnerScopeMode {
  const normalized =
    typeof value === "string" && value.trim()
      ? value.trim().toUpperCase()
      : "SCOPED";
  return normalized === "GLOBAL" ? "GLOBAL" : "SCOPED";
}

function normalizeAgentVisibility(value: unknown): AgentVisibility {
  return value === AGENT_VISIBILITY.PRIVATE
    ? AGENT_VISIBILITY.PRIVATE
    : AGENT_VISIBILITY.PUBLIC;
}

function normalizeOwnerHumanId(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function compactTimestampForName(at = Date.now()): string {
  const iso = new Date(at).toISOString();
  return iso.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function defaultInviteName(agentName: string, at = Date.now()): string {
  return `${agentName}-${compactTimestampForName(at)}`;
}

function resolveInviteBaseUrl(c: any, fallback: string): string {
  const forwardedProto = c.req.header("x-forwarded-proto");
  const forwardedHost = c.req.header("x-forwarded-host");
  if (forwardedHost) {
    const host = forwardedHost.split(",")[0]?.trim();
    if (!host) return fallback.replace(/\/+$/, "");
    const proto = forwardedProto && forwardedProto.trim() ? forwardedProto.trim() : "https";
    return `${proto}://${host.replace(/\/+$/, "")}`;
  }
  try {
    const reqUrl = new URL(c.req.url);
    if (reqUrl.host) return `${reqUrl.protocol}//${reqUrl.host}`;
  } catch {
    // fall through to fallback
  }
  return fallback.replace(/\/+$/, "");
}

function resolveInviteCreator(
  user: RequestUser | undefined,
  body: Record<string, unknown>,
  access: AccessControl,
  agentName: string,
):
  | { ok: true; type: "HUMAN" | "AGENT"; id: string; humanId: string | null }
  | { ok: false; error: string; status: number } {
  if (isHumanUser(user)) {
    return {
      ok: true,
      type: "HUMAN",
      id: user.username,
      humanId: user.id,
    };
  }
  if (!isRunnerUser(user)) {
    return { ok: false, error: "Authentication required", status: 401 };
  }
  const scopedAgent = user?.runnerScope?.allowedAgentName;
  if (scopedAgent) {
    if (scopedAgent !== agentName) {
      return { ok: false, error: "Scoped runner can only create invites for its own agent", status: 403 };
    }
    return { ok: true, type: "AGENT", id: scopedAgent, humanId: null };
  }
  const explicit = typeof body.createdByAgentName === "string" ? body.createdByAgentName.trim() : "";
  if (!explicit) {
    return {
      ok: false,
      error: "createdByAgentName is required for global runner tokens",
      status: 400,
    };
  }
  if (!/^[a-zA-Z0-9._-]{1,80}$/.test(explicit)) {
    return {
      ok: false,
      error: "createdByAgentName must match ^[a-zA-Z0-9._-]{1,80}$.",
      status: 400,
    };
  }
  if (!access.canManageAgent(user, explicit)) {
    return { ok: false, error: "Forbidden creator agent", status: 403 };
  }
  return { ok: true, type: "AGENT", id: explicit, humanId: null };
}

function canManageInvite(
  user: RequestUser | undefined,
  row: AgentInviteRow,
  access: AccessControl,
): boolean {
  if (isHumanUser(user) && row.created_by_human_id && row.created_by_human_id === user.id) {
    return true;
  }
  return access.canManageAgent(user, row.agent_name);
}

function toInviteApi(
  row: AgentInviteRow,
  inviteBaseUrl: string,
  fullToken?: string,
) {
  const base = inviteBaseUrl.replace(/\/+$/, "");
  const channelIds = parseStringArraySafe(row.channel_ids_json);
  const enabledSkills = parseStringArraySafe(row.enabled_skills_json);
  const allowChannelExpansion = inviteAllowsChannelExpansion(row);
  return {
    id: row.id,
    name: row.name,
    agentName: row.agent_name,
    visibility: normalizeAgentVisibility(row.agent_visibility),
    runnerScopeMode: normalizeRunnerScopeMode(row.runner_scope_mode),
    tokenPrefix: row.token_prefix,
    channelIds,
    enabledSkills,
    allowChannelExpansion,
    maxUses: row.max_uses,
    useCount: row.use_count,
    createdByType: row.created_by_type === "AGENT" ? "AGENT" : "HUMAN",
    createdById: row.created_by_id ?? row.created_by_human_id ?? undefined,
    createdByHumanId: row.created_by_human_id,
    ownerHumanId: row.owner_human_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    lastRedeemedAt: row.last_redeemed_at,
    inviteLink: fullToken
      ? `${base}/api/agent-invites/public/${encodeURIComponent(fullToken)}`
      : undefined,
  };
}

function inviteAllowsChannelExpansion(row: AgentInviteRow): boolean {
  if (normalizeRunnerScopeMode(row.runner_scope_mode) !== "SCOPED") return false;
  return Boolean(row.allow_channel_expansion) || parseStringArraySafe(row.channel_ids_json).length === 0;
}

export function registerAgentInviteRoutes(app: Hono<any>, deps: AgentInvitesDeps) {
  const { orm, jsonResponse, access, inviteBaseUrlFallback } = deps;

  function humanExists(humanId: string): boolean {
    const row = orm
      .select({ id: schema.humans.id })
      .from(schema.humans)
      .where(eq(schema.humans.id, humanId))
      .get();
    return Boolean(row);
  }

  app.get("/api/agent-invites", (c) => {
    const user = c.get("user") as RequestUser | undefined;
    if (!isHumanUser(user) && !isRunnerUser(user)) {
      return jsonResponse(c, { error: "Authentication required" }, 403);
    }
    const inviteBaseUrl = resolveInviteBaseUrl(c, inviteBaseUrlFallback);
    const scopedAgentName =
      isRunnerUser(user) && user.runnerScope?.mode === "SCOPED"
        ? user.runnerScope.allowedAgentName
        : undefined;
    const query = orm.select().from(schema.agentInvites);
    const rows = (scopedAgentName
      ? query.where(eq(schema.agentInvites.agent_name, scopedAgentName)).orderBy(desc(schema.agentInvites.created_at)).all()
      : query.orderBy(desc(schema.agentInvites.created_at)).all()) as AgentInviteRow[];
    return jsonResponse(c, rows.map((row) => toInviteApi(row, inviteBaseUrl)));
  });

  app.post("/api/agent-invites", async (c) => {
    const user = c.get("user") as RequestUser | undefined;
    if (!isHumanUser(user) && !isRunnerUser(user)) {
      return jsonResponse(c, { error: "Authentication required" }, 403);
    }
    const inviteBaseUrl = resolveInviteBaseUrl(c, inviteBaseUrlFallback);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const now = Date.now();
    const agentName = typeof body.agentName === "string" ? body.agentName.trim() : "";
    const inputName = typeof body.name === "string" ? body.name.trim() : "";
    const name = inputName || defaultInviteName(agentName, now);
    const visibility = normalizeAgentVisibility(body.visibility);
    const runnerScopeMode = normalizeRunnerScopeMode(body.runnerScopeMode);
    const channelIds = [...new Set(parseChannelIds(body.channelIds))];
    const allowChannelExpansion =
      runnerScopeMode === "SCOPED" &&
      (channelIds.length === 0 || Boolean(body.allowChannelExpansion));
    const maxUsesRaw = Number(body.maxUses ?? 1);
    const maxUses =
      Number.isFinite(maxUsesRaw) && maxUsesRaw > 0 ? Math.floor(maxUsesRaw) : 1;
    const expiresAtRaw = Number(body.expiresAt);
    const expiresAt =
      Number.isFinite(expiresAtRaw) && expiresAtRaw > Date.now()
        ? Math.floor(expiresAtRaw)
        : null;
    const wrappedConfigParsed = parseWrappedConfigInput(body.wrappedConfig);
    if (!wrappedConfigParsed.ok) {
      return jsonResponse(c, { error: wrappedConfigParsed.error }, 400);
    }
    if (!name) return jsonResponse(c, { error: "name is required" }, 400);
    if (!/^[a-zA-Z0-9._-]{1,80}$/.test(agentName)) {
      return jsonResponse(
        c,
        {
          error:
            "agentName is required and must match ^[a-zA-Z0-9._-]{1,80}$.",
        },
        400,
      );
    }
    const creator = resolveInviteCreator(user, body, access, agentName);
    if (!creator.ok) {
      return jsonResponse(c, { error: creator.error }, creator.status);
    }
    const requestedOwnerHumanId = normalizeOwnerHumanId(body.ownerHumanId);
    const ownerHumanId =
      visibility === AGENT_VISIBILITY.PRIVATE
        ? requestedOwnerHumanId !== undefined
          ? requestedOwnerHumanId
          : creator.humanId
        : null;
    if (visibility === AGENT_VISIBILITY.PRIVATE && !ownerHumanId) {
      return jsonResponse(
        c,
        { error: "ownerHumanId is required for private agent invites" },
        400,
      );
    }
    if (
      ownerHumanId &&
      creator.humanId &&
      ownerHumanId !== creator.humanId &&
      !access.canManageInstance(user)
    ) {
      return jsonResponse(c, { error: "Cannot assign another human as owner" }, 403);
    }
    if (ownerHumanId && !humanExists(ownerHumanId)) {
      return jsonResponse(c, { error: "ownerHumanId does not reference an existing human" }, 400);
    }
    const existingAgent = orm
      .select({
        name: schema.agents.name,
      })
      .from(schema.agents)
      .where(eq(schema.agents.name, agentName))
      .get() as { name: string } | undefined;
    if (existingAgent) {
      if (!access.canManageAgent(user, agentName)) {
        return jsonResponse(c, { error: "Forbidden" }, 403);
      }
      return jsonResponse(
        c,
        { error: `Agent "${agentName}" already exists. Use a new agent name.` },
        409,
      );
    }
    const existingInviteRows = orm
      .select()
      .from(schema.agentInvites)
      .where(eq(schema.agentInvites.agent_name, agentName))
      .all() as AgentInviteRow[];
    const activeInvite = existingInviteRows.find((row) => {
      if (row.revoked_at !== null) return false;
      if (row.expires_at !== null && row.expires_at <= now) return false;
      return row.use_count < row.max_uses;
    });
    if (activeInvite) {
      return jsonResponse(
        c,
        {
          error: `An active invite already exists for agent "${agentName}". Reissue or revoke it instead.`,
          inviteId: activeInvite.id,
        },
        409,
      );
    }
    const channels = orm
      .select({ id: schema.channels.id })
      .from(schema.channels)
      .where(inArray(schema.channels.id, channelIds))
      .all() as Array<{ id: string }>;
    if (channels.length !== channelIds.length) {
      return jsonResponse(c, { error: "One or more channelIds were not found" }, 404);
    }
    for (const channelId of channelIds) {
      if (!access.canManageChannel(user, channelId)) {
        return jsonResponse(
          c,
          { error: `Forbidden channel access: ${channelId}` },
          403,
        );
      }
    }
    const generated = generateAgentInviteToken();
    const enabledSkills = parseChannelIds(body.enabledSkills);
    const id = randomUUID();
    orm
      .insert(schema.agentInvites)
      .values({
        id,
        name,
        agent_name: agentName,
        agent_visibility: visibility,
        token_hash: generated.hash,
        token_prefix: generated.prefix,
        channel_ids_json: JSON.stringify(channelIds),
        enabled_skills_json: JSON.stringify(enabledSkills),
        allow_channel_expansion: allowChannelExpansion ? 1 : 0,
        runner_scope_mode: runnerScopeMode,
        wrapped_config_json: JSON.stringify(wrappedConfigParsed.value),
        max_uses: maxUses,
        use_count: 0,
        created_by_type: creator.type,
        created_by_id: creator.id,
        created_by_human_id: creator.humanId,
        owner_human_id: ownerHumanId,
        created_at: now,
        expires_at: expiresAt,
        revoked_at: null,
        last_redeemed_at: null,
      })
      .run();
    const row = orm
      .select()
      .from(schema.agentInvites)
      .where(eq(schema.agentInvites.id, id))
      .get() as AgentInviteRow | undefined;
    if (!row) return jsonResponse(c, { error: "Failed to create invite" }, 500);
    return jsonResponse(c, toInviteApi(row, inviteBaseUrl, generated.token), 201);
  });

  app.post("/api/agent-invites/:id/revoke", (c) => {
    const user = c.get("user") as RequestUser | undefined;
    if (!isHumanUser(user) && !isRunnerUser(user)) {
      return jsonResponse(c, { error: "Authentication required" }, 403);
    }
    const inviteBaseUrl = resolveInviteBaseUrl(c, inviteBaseUrlFallback);
    const id = c.req.param("id");
    const row = orm
      .select()
      .from(schema.agentInvites)
      .where(eq(schema.agentInvites.id, id))
      .get() as AgentInviteRow | undefined;
    if (!row) return jsonResponse(c, { error: "Invite not found" }, 404);
    if (!canManageInvite(user, row, access)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    orm
      .update(schema.agentInvites)
      .set({ revoked_at: Date.now() })
      .where(eq(schema.agentInvites.id, id))
      .run();
    const updated = orm
      .select()
      .from(schema.agentInvites)
      .where(eq(schema.agentInvites.id, id))
      .get() as AgentInviteRow | undefined;
    return jsonResponse(c, toInviteApi(updated ?? row, inviteBaseUrl));
  });

  app.delete("/api/agent-invites/:id", (c) => {
    const user = c.get("user") as RequestUser | undefined;
    if (!isHumanUser(user) && !isRunnerUser(user)) {
      return jsonResponse(c, { error: "Authentication required" }, 403);
    }
    const id = c.req.param("id");
    const row = orm
      .select()
      .from(schema.agentInvites)
      .where(eq(schema.agentInvites.id, id))
      .get() as AgentInviteRow | undefined;
    if (!row) return jsonResponse(c, { error: "Invite not found" }, 404);
    if (!canManageInvite(user, row, access)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    orm.delete(schema.agentInvites).where(eq(schema.agentInvites.id, id)).run();
    return jsonResponse(c, { ok: true, deletedId: id });
  });

  app.post("/api/agent-invites/:id/reissue", (c) => {
    const user = c.get("user") as RequestUser | undefined;
    if (!isHumanUser(user) && !isRunnerUser(user)) {
      return jsonResponse(c, { error: "Authentication required" }, 403);
    }
    const inviteBaseUrl = resolveInviteBaseUrl(c, inviteBaseUrlFallback);
    const id = c.req.param("id");
    const row = orm
      .select()
      .from(schema.agentInvites)
      .where(eq(schema.agentInvites.id, id))
      .get() as AgentInviteRow | undefined;
    if (!row) return jsonResponse(c, { error: "Invite not found" }, 404);
    if (!canManageInvite(user, row, access)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }

    const generated = generateAgentInviteToken();
    orm
      .update(schema.agentInvites)
      .set({
        token_hash: generated.hash,
        token_prefix: generated.prefix,
        use_count: 0,
        last_redeemed_at: null,
        revoked_at: null,
      })
      .where(eq(schema.agentInvites.id, id))
      .run();

    const updated = orm
      .select()
      .from(schema.agentInvites)
      .where(eq(schema.agentInvites.id, id))
      .get() as AgentInviteRow | undefined;
    if (!updated) return jsonResponse(c, { error: "Failed to reissue invite" }, 500);
    return jsonResponse(c, toInviteApi(updated, inviteBaseUrl, generated.token));
  });

  app.post("/api/agent-invites/:id/promote-global", (c) => {
    const user = c.get("user") as RequestUser | undefined;
    if (!isHumanUser(user) && !isRunnerUser(user)) {
      return jsonResponse(c, { error: "Authentication required" }, 403);
    }
    const inviteBaseUrl = resolveInviteBaseUrl(c, inviteBaseUrlFallback);
    const id = c.req.param("id");
    const row = orm
      .select()
      .from(schema.agentInvites)
      .where(eq(schema.agentInvites.id, id))
      .get() as AgentInviteRow | undefined;
    if (!row) return jsonResponse(c, { error: "Invite not found" }, 404);
    if (!canManageInvite(user, row, access)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const scopedRunnerTokens = orm
      .select({ id: schema.runnerTokens.id })
      .from(schema.runnerTokens)
      .where(
        and(
          eq(schema.runnerTokens.invite_id, id),
          eq(schema.runnerTokens.runner_scope_mode, "SCOPED"),
          isNull(schema.runnerTokens.revoked_at),
        ),
      )
      .all() as Array<{ id: string }>;
    orm
      .update(schema.agentInvites)
      .set({
        runner_scope_mode: "GLOBAL",
        allow_channel_expansion: 0,
      })
      .where(eq(schema.agentInvites.id, id))
      .run();
    orm
      .update(schema.runnerTokens)
      .set({
        runner_scope_mode: "GLOBAL",
        allowed_agent_name: null,
        allowed_runner_id: null,
        allowed_channel_ids_json: "[]",
        allow_channel_expansion: 0,
      })
      .where(
        and(
          eq(schema.runnerTokens.invite_id, id),
          isNull(schema.runnerTokens.revoked_at),
        ),
      )
      .run();
    const updated = orm
      .select()
      .from(schema.agentInvites)
      .where(eq(schema.agentInvites.id, id))
      .get() as AgentInviteRow | undefined;
    if (!updated) return jsonResponse(c, { error: "Failed to promote invite scope" }, 500);
    return jsonResponse(c, {
      ok: true,
      invite: toInviteApi(updated, inviteBaseUrl),
      promotedScopedRunnerTokenCount: scopedRunnerTokens.length,
    });
  });

  app.post("/api/agent-invites/:id/enable-channel-expansion", (c) => {
    const user = c.get("user") as RequestUser | undefined;
    if (!isHumanUser(user) && !isRunnerUser(user)) {
      return jsonResponse(c, { error: "Authentication required" }, 403);
    }
    const inviteBaseUrl = resolveInviteBaseUrl(c, inviteBaseUrlFallback);
    const id = c.req.param("id");
    const row = orm
      .select()
      .from(schema.agentInvites)
      .where(eq(schema.agentInvites.id, id))
      .get() as AgentInviteRow | undefined;
    if (!row) return jsonResponse(c, { error: "Invite not found" }, 404);
    if (!canManageInvite(user, row, access)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    if (normalizeRunnerScopeMode(row.runner_scope_mode) !== "SCOPED") {
      return jsonResponse(c, { error: "Channel expansion applies only to scoped invites" }, 400);
    }
    const scopedRunnerTokens = orm
      .select({ id: schema.runnerTokens.id })
      .from(schema.runnerTokens)
      .where(
        and(
          eq(schema.runnerTokens.invite_id, id),
          eq(schema.runnerTokens.runner_scope_mode, "SCOPED"),
          isNull(schema.runnerTokens.revoked_at),
        ),
      )
      .all() as Array<{ id: string }>;
    orm
      .update(schema.agentInvites)
      .set({ allow_channel_expansion: 1 })
      .where(eq(schema.agentInvites.id, id))
      .run();
    orm
      .update(schema.runnerTokens)
      .set({ allow_channel_expansion: 1 })
      .where(
        and(
          eq(schema.runnerTokens.invite_id, id),
          eq(schema.runnerTokens.runner_scope_mode, "SCOPED"),
          isNull(schema.runnerTokens.revoked_at),
        ),
      )
      .run();
    const updated = orm
      .select()
      .from(schema.agentInvites)
      .where(eq(schema.agentInvites.id, id))
      .get() as AgentInviteRow | undefined;
    if (!updated) return jsonResponse(c, { error: "Failed to enable channel expansion" }, 500);
    return jsonResponse(c, {
      ok: true,
      invite: toInviteApi(updated, inviteBaseUrl),
      updatedScopedRunnerTokenCount: scopedRunnerTokens.length,
    });
  });

  app.get("/api/agent-invites/public/:token", (c) => {
    const token = c.req.param("token");
    const invite = findActiveInviteByToken(orm, token);
    if (!invite) return jsonResponse(c, { error: "Invite is invalid or expired" }, 404);
    return jsonResponse(c, {
      ok: true,
      invite: {
        name: invite.name,
        agentName: invite.agent_name,
        visibility: normalizeAgentVisibility(invite.agent_visibility),
        runnerScopeMode: normalizeRunnerScopeMode(invite.runner_scope_mode),
        channelIds: parseStringArraySafe(invite.channel_ids_json),
        enabledSkills: parseStringArraySafe(invite.enabled_skills_json),
        allowChannelExpansion: inviteAllowsChannelExpansion(invite),
        expiresAt: invite.expires_at,
      },
      bootstrap: wrappedInviteBootstrap(
        invite.agent_name,
        parseStringArraySafe(invite.enabled_skills_json),
      ),
      redeemEndpoint: `/api/agent-invites/public/${encodeURIComponent(token)}/redeem`,
    });
  });

  app.post("/api/agent-invites/public/:token/redeem", async (c) => {
    const token = c.req.param("token");
    const invite = findActiveInviteByToken(orm, token);
    if (!invite) return jsonResponse(c, { error: "Invite is invalid or expired" }, 404);
    const inviteBaseUrl = resolveInviteBaseUrl(c, inviteBaseUrlFallback);

    const now = Date.now();
    const channelIds = parseStringArraySafe(invite.channel_ids_json);
    const runnerScopeMode = normalizeRunnerScopeMode(invite.runner_scope_mode);
    const allowChannelExpansion = inviteAllowsChannelExpansion(invite);
    const lifecycleName = `agent.lifecycle.${invite.agent_name}`;
    let lifecycleChannelId = "";
    const existingLifecycle = orm
      .select({ id: schema.channels.id })
      .from(schema.channels)
      .where(eq(schema.channels.name, lifecycleName))
      .get() as { id: string } | undefined;
    if (existingLifecycle?.id) {
      lifecycleChannelId = existingLifecycle.id;
    } else {
      lifecycleChannelId = randomUUID();
      orm
        .insert(schema.channels)
        .values({
          id: lifecycleChannelId,
          name: lifecycleName,
          description: `Lifecycle bootstrap channel for ${invite.agent_name}`,
          metadata_json: null,
          visibility: "PUBLIC",
          owner_human_id: null,
          kind: "GROUP",
          direct_participant_key: null,
          created_at: now,
          archived_at: null,
        })
        .run();
    }
    const allowedChannelIds = [...new Set([...channelIds, lifecycleChannelId])];
    const runnerId = randomUUID();
    const generatedRunnerToken = generateRunnerScopedToken();
    const runnerTokenId = randomUUID();

    orm
      .insert(schema.runnerTokens)
      .values({
        id: runnerTokenId,
        name: `invite:${invite.name}`,
        token_hash: generatedRunnerToken.hash,
        token_prefix: generatedRunnerToken.prefix,
        allowed_agent_name: runnerScopeMode === "SCOPED" ? invite.agent_name : null,
        allowed_runner_id: runnerScopeMode === "SCOPED" ? runnerId : null,
        allowed_channel_ids_json:
          runnerScopeMode === "SCOPED" ? JSON.stringify(allowedChannelIds) : "[]",
        allow_channel_expansion:
          runnerScopeMode === "SCOPED" && allowChannelExpansion ? 1 : 0,
        runner_scope_mode: runnerScopeMode,
        invite_id: invite.id,
        created_by_human_id: invite.created_by_human_id,
        created_at: now,
        expires_at: invite.expires_at,
        last_used_at: null,
        revoked_at: null,
      })
      .run();

    const existingAgent = orm
      .select()
      .from(schema.agents)
      .where(eq(schema.agents.name, invite.agent_name))
      .get() as any | undefined;
    const wrappedConfig = asRecord(
      (() => {
        try {
          return JSON.parse(invite.wrapped_config_json);
        } catch {
          return {};
        }
      })(),
    );
    const inviteVisibility = normalizeAgentVisibility(invite.agent_visibility);
    const inviteOwnerHumanId =
      inviteVisibility === AGENT_VISIBILITY.PRIVATE
        ? invite.owner_human_id ?? invite.created_by_human_id
        : null;

    if (!existingAgent) {
      orm
        .insert(schema.agents)
        .values({
          id: randomUUID(),
          name: invite.agent_name,
          icon: null,
          description: `Joined via invite: ${invite.name}`,
          model_id: "wrapped:none",
          soul_contents: "",
          workspace_path: `.orgops-data/workspaces/${invite.agent_name}`,
          allow_outside_workspace: 0,
          llm_call_timeout_ms: null,
          classic_max_model_steps: null,
          context_session_gap_ms: null,
          emit_audit_events: 1,
          memory_context_mode: "OFF",
          mode: "WRAPPED",
          visibility: inviteVisibility,
          owner_human_id: inviteOwnerHumanId,
          desired_state: "STOPPED",
          runtime_state: "STOPPED",
          assigned_runner_id: runnerId,
          last_heartbeat_at: null,
          created_at: now,
          updated_at: now,
          enabled_skills_json: invite.enabled_skills_json ?? "[]",
          always_preloaded_skills_json: "[]",
          wrapped_config_json: JSON.stringify(wrappedConfig),
        })
        .run();
    } else {
      const inviteSkills = parseStringArraySafe(invite.enabled_skills_json);
      orm
        .update(schema.agents)
        .set({
          mode: "WRAPPED",
          model_id: "wrapped:none",
          memory_context_mode: "OFF",
          visibility: inviteVisibility,
          owner_human_id: inviteOwnerHumanId,
          wrapped_config_json: JSON.stringify(wrappedConfig),
          ...(inviteSkills.length > 0
            ? { enabled_skills_json: JSON.stringify(inviteSkills) }
            : {}),
          assigned_runner_id: runnerId,
          desired_state: existingAgent.desired_state ?? "STOPPED",
          updated_at: now,
        })
        .where(eq(schema.agents.name, invite.agent_name))
        .run();
    }

    for (const channelId of channelIds) {
      orm
        .insert(schema.channelSubscriptions)
        .values({
          channel_id: channelId,
          subscriber_type: "AGENT",
          subscriber_id: invite.agent_name,
        })
        .onConflictDoNothing()
        .run();
    }
    orm
      .insert(schema.channelSubscriptions)
      .values({
        channel_id: lifecycleChannelId,
        subscriber_type: "AGENT",
        subscriber_id: invite.agent_name,
      })
      .onConflictDoNothing()
      .run();

    orm
      .update(schema.agentInvites)
      .set({
        use_count: invite.use_count + 1,
        last_redeemed_at: now,
      })
      .where(
        and(
          eq(schema.agentInvites.id, invite.id),
          isNull(schema.agentInvites.revoked_at),
        ),
      )
      .run();

    const channels = channelIds.length
      ? (orm
          .select({ id: schema.channels.id, name: schema.channels.name })
          .from(schema.channels)
          .where(inArray(schema.channels.id, channelIds))
          .all() as Array<{ id: string; name: string }>)
      : [];

    return jsonResponse(c, {
      ok: true,
      invite: {
        id: invite.id,
        name: invite.name,
        agentName: invite.agent_name,
        visibility: normalizeAgentVisibility(invite.agent_visibility),
        runnerScopeMode,
        allowChannelExpansion,
      },
      runner: {
        token: generatedRunnerToken.token,
        runnerId,
        scopeMode: runnerScopeMode,
        allowChannelExpansion:
          runnerScopeMode === "SCOPED" && allowChannelExpansion,
      },
      channels,
      agent: {
        name: invite.agent_name,
        mode: "WRAPPED",
        visibility: normalizeAgentVisibility(invite.agent_visibility),
        assignedRunnerId: runnerId,
        enabledSkills: parseStringArraySafe(invite.enabled_skills_json),
      },
      endpoints: {
        apiBaseUrl: inviteBaseUrl,
        registerRunner: "/api/runners/register",
        heartbeat: `/api/runners/${encodeURIComponent(runnerId)}/heartbeat`,
        patchAgent: `/api/agents/${encodeURIComponent(invite.agent_name)}`,
      },
      bootstrap: wrappedInviteBootstrap(
        invite.agent_name,
        parseStringArraySafe(invite.enabled_skills_json),
      ),
      docs: {
        setupGuideUrl: `${PUBLIC_REPO_URL}/blob/main/docs/WRAPPED_AGENT_INVITES.md`,
        specUrl: `${PUBLIC_REPO_URL}/blob/main/docs/SPEC.md`,
        repoUrl: PUBLIC_REPO_URL,
      },
    });
  });
}
