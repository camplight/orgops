import type { Hono } from "hono";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync
} from "node:fs";
import { basename, dirname, extname, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";

import { AGENT_VISIBILITY, isAgentVisibility, schema, type OrgOpsDrizzleDb } from "@orgops/db";
import {
  AgentModelRouterSchema,
  AgentShellEnvPolicySchema,
  AgentToolPolicySchema,
  indexModelCapabilities,
  resolveModelCapabilities,
  type AgentModelRouter,
  type AgentShellEnvPolicy,
  type AgentToolPolicy,
  type ModelCapabilities,
} from "@orgops/schemas";
import { and, desc, eq, inArray, isNull, or } from "drizzle-orm";
import type { EventBus } from "@orgops/event-bus";
import type { AccessControl, RequestUser } from "./access";
import type { AgentTransferBundle, createAgentTransfer } from "../agent-transfer";
import {canonicalPath,isWithinPath,prepareWorkspaceRoot} from '../workspace-boundary';
import {latestAgentStarts} from '../agent-starts';

type AgentTransfer = ReturnType<typeof createAgentTransfer>;

type AgentsDeps = {
  orm: OrgOpsDrizzleDb;
  bus: EventBus<any>;
  PROJECT_ROOT: string;
  jsonResponse: (c: any, data: unknown, status?: number) => Response;
  parseStringArraySafe: (input: string | null | undefined) => string[];
  resolveWorkspacePath: (workspacePath: string) => string;
  insertEvent: (input: any) => any;
  access: AccessControl;
  requireAuth: (c: any, next: any) => Response | Promise<Response | void> | void;
  agentTransfer: AgentTransfer;
  transferToPeer: (instanceId: string, bundle: AgentTransferBundle) => Promise<unknown>;
};

const AGENT_MEMORY_CONTEXT_MODES = new Set([
  "PER_CHANNEL_CROSS_CHANNEL",
  "FULL_CHANNEL_EVENTS",
  "OFF",
] as const);
const AGENT_ROLES = new Set(["STANDARD", "SYSTEM"] as const);
const OPENAI_COMPATIBLE_REASONING_EFFORTS = new Set([
  "minimal",
  "low",
  "medium",
  "high",
] as const);
const AGENT_AUTHORITY_FIELDS = [
  "additionalSkillRoots",
  "agentRole",
  "ownerHumanId",
  "allowOwnerHumanSecrets",
  "visibility",
  "toolPolicy",
  "shellEnvPolicy",
] as const;

function parseJsonValueSafe<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function parseOptionalAgentPolicy<T>(
  input: unknown,
  schemaDef: { safeParse: (v: unknown) => { success: true; data: T } | { success: false; error: { issues: Array<{ message: string }> } } },
  fieldName: string,
): { ok: true; value: T | null } | { ok: false; error: string } {
  if (input === null || input === undefined || input === "") {
    return { ok: true, value: null };
  }
  const parsed = schemaDef.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: `${fieldName} is invalid: ${parsed.error.issues[0]?.message ?? "invalid value"}`,
    };
  }
  return { ok: true, value: parsed.data };
}

function normalizeAgentRole(value: unknown, fallback = "STANDARD") {
  const raw = typeof value === "string" ? value.trim().toUpperCase() : "";
  return AGENT_ROLES.has(raw as "STANDARD" | "SYSTEM") ? raw : fallback;
}

function hasAgentAuthorityField(body: unknown) {
  return AGENT_AUTHORITY_FIELDS.some((field) =>
    Object.prototype.hasOwnProperty.call(body ?? {}, field),
  );
}

export function registerAgentsRoutes(app: Hono<any>, deps: AgentsDeps) {
  const {
    orm,
    bus,
    PROJECT_ROOT,
    jsonResponse,
    parseStringArraySafe,
    resolveWorkspacePath,
    insertEvent,
    access,
    requireAuth,
    agentTransfer,
    transferToPeer,
  } = deps;
  app.use("/api/agents", requireAuth as any);
  app.use("/api/agents/*", requireAuth as any);
  const workspaceRoot=prepareWorkspaceRoot(process.env.ORGOPS_WORKSPACE_ROOT||resolve(PROJECT_ROOT,'.orgops-data/workspaces'));
  const publishDashboardRefresh = (reason: string, meta?: Record<string, unknown>) => {
    bus.publish("org:dashboard", {
      type: "dashboard_refresh",
      topic: "org:dashboard",
      data: {
        reason,
        ...(meta ?? {})
      }
    });
  };
  const TEXT_EXTENSIONS = new Set([
    ".txt",
    ".md",
    ".markdown",
    ".json",
    ".jsonl",
    ".yaml",
    ".yml",
    ".xml",
    ".csv",
    ".ts",
    ".tsx",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    ".py",
    ".rb",
    ".go",
    ".rs",
    ".java",
    ".kt",
    ".swift",
    ".c",
    ".h",
    ".cpp",
    ".hpp",
    ".sh",
    ".bash",
    ".zsh",
    ".env",
    ".ini",
    ".toml",
    ".sql",
    ".css",
    ".scss",
    ".html",
    ".htm",
    ".log"
  ]);

  function toPosixPath(pathValue: string) {
    return pathValue.split(sep).join("/");
  }

  function isWithinDirectory(targetPath: string, basePath: string) {
    if (targetPath === basePath) return true;
    return targetPath.startsWith(`${basePath}${sep}`);
  }

  function isUnsafeWorkspaceCleanupPath(workspacePath: string) {
    const rootPath = resolve("/");
    return (
      workspacePath === rootPath ||
      workspacePath === resolve(PROJECT_ROOT) ||
      dirname(workspacePath) === rootPath
    );
  }

  function resolveAgentWorkspacePath(agentName: string, user:RequestUser|undefined) {
    const row = orm
      .select({
        workspacePath: schema.agents.workspace_path
      })
      .from(schema.agents)
      .where(eq(schema.agents.name, agentName))
      .get() as { workspacePath: string } | undefined;
    if (!row) {
      return { error: "Not found", status: 404 as const };
    }
    const workspacePath = resolveWorkspacePath(row.workspacePath ?? "");
    if(!access.canManageInstance(user)&&!isWithinPath(workspacePath,workspaceRoot,false))return {error:'Workspace outside managed root',status:403 as const};
    if (!workspacePath.trim()) {
      return { error: "Workspace path is not configured", status: 400 as const };
    }
    return { workspacePath };
  }

  function lifecycleChannelName(agentName: string) {
    return `agent.lifecycle.${agentName}`;
  }

  // Keyed by record id and by provider:modelName (see indexModelCapabilities).
  function modelCapabilitiesById(): Map<string, ModelCapabilities> {
    const rows = orm.select().from(schema.models).all() as any[];
    return indexModelCapabilities(
      rows.map((row) => ({
        id: row.id,
        provider: row.provider,
        modelName: row.model_name,
        enabled: Boolean(row.enabled),
        defaults: parseJsonRecordSafe(row.defaults_json) ?? {},
      })),
    );
  }

  function capabilitiesForAgentModel(
    modelId: string,
    capabilitiesById: Map<string, ModelCapabilities>,
  ): ModelCapabilities {
    const configured = capabilitiesById.get(modelId);
    if (configured) return configured;
    const colon = modelId.indexOf(":");
    if (colon === -1) {
      return resolveModelCapabilities("", modelId, {});
    }
    return resolveModelCapabilities(modelId.slice(0, colon), modelId.slice(colon + 1), {});
  }

  function resolveAgentLifecycleChannelId(agentName: string): string | undefined {
    const lifecycle = orm
      .select({ id: schema.channels.id })
      .from(schema.channels)
      .where(eq(schema.channels.name, lifecycleChannelName(agentName)))
      .get() as { id: string } | undefined;
    if (!lifecycle?.id) return undefined;
    const membership = orm
      .select({ channelId: schema.channelSubscriptions.channel_id })
      .from(schema.channelSubscriptions)
      .where(
        and(
          eq(schema.channelSubscriptions.channel_id, lifecycle.id),
          eq(schema.channelSubscriptions.subscriber_type, "AGENT"),
          eq(schema.channelSubscriptions.subscriber_id, agentName),
        ),
      )
      .get() as { channelId: string } | undefined;
    return membership?.channelId;
  }

  function resolveSafeWorkspaceTarget(
    workspacePath: string,
    relativePathInput: string | null
  ) {
    const relativePathValue = (relativePathInput ?? "").trim();
    const targetPath = resolve(
      workspacePath,
      relativePathValue ? relativePathValue : "."
    );
    if (!isWithinDirectory(targetPath, workspacePath)||!isWithinPath(targetPath,workspacePath)) {
      return { error: "Invalid workspace path", status: 400 as const };
    }
    return {
      targetPath:canonicalPath(targetPath),
      relativePath: toPosixPath(relative(workspacePath, targetPath))
    };
  }

  function canPreviewAsText(pathValue: string) {
    const extension = extname(pathValue).toLowerCase();
    if (TEXT_EXTENSIONS.has(extension)) {
      return true;
    }
    const fileName = basename(pathValue).toLowerCase();
    if (fileName === "dockerfile" || fileName === "makefile") {
      return true;
    }
    return false;
  }

  function isTextBuffer(buffer: Buffer) {
    const sample = buffer.subarray(0, 4096);
    for (const byte of sample) {
      if (byte === 0) return false;
    }
    return true;
  }

  function parseOptionalPositiveInt(
    value: unknown
  ): { ok: true; value: number | null } | { ok: false; error: string } {
    if (value === undefined) return { ok: true, value: null };
    if (value === null) return { ok: true, value: null };
    if (typeof value === "string" && !value.trim()) return { ok: true, value: null };
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return { ok: false, error: "must be a positive integer when provided" };
    }
    return { ok: true, value: Math.floor(parsed) };
  }

  function parseMemoryContextMode(
    value: unknown,
    fallback: string
  ): { ok: true; value: string } | { ok: false; error: string } {
    if (value === undefined || value === null) {
      return { ok: true, value: fallback };
    }
    const normalized = String(value).trim().toUpperCase();
    if (AGENT_MEMORY_CONTEXT_MODES.has(normalized as any)) {
      return { ok: true, value: normalized };
    }
    return {
      ok: false,
      error:
        "memoryContextMode must be one of PER_CHANNEL_CROSS_CHANNEL, FULL_CHANNEL_EVENTS, OFF"
    };
  }

  function parseLlmStyle(
    value: unknown,
    fallback: string = "DO"
  ): { ok: true; value: string } | { ok: false; error: string } {
    if (value === undefined || value === null) {
      return { ok: true, value: fallback };
    }
    const normalized = String(value).trim().toUpperCase();
    if (normalized === "DO" || normalized === "THINK") {
      return { ok: true, value: normalized };
    }
    return { ok: false, error: "llmStyle must be one of DO, THINK" };
  }

  function getAgentLlmStyle(row: { llm_style?: string | null }) {
    return row.llm_style === "THINK" ? "THINK" : "DO";
  }

  function parseOpenAICompatibleReasoningEffort(
    value: unknown,
  ): { ok: true; value: string | null } | { ok: false; error: string } {
    if (value === undefined || value === null || String(value).trim() === "") {
      return { ok: true, value: null };
    }
    const normalized = String(value).trim().toLowerCase();
    if (OPENAI_COMPATIBLE_REASONING_EFFORTS.has(normalized as any)) {
      return { ok: true, value: normalized };
    }
    return {
      ok: false,
      error:
        "openaiCompatibleReasoningEffort must be one of minimal, low, medium, high, or null",
    };
  }

  function parseJsonRecordSafe(input: string | null | undefined): Record<string, unknown> | null {
    if (!input) return null;
    try {
      const parsed = JSON.parse(input);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return null;
    } catch {
      return null;
    }
  }

  function parseWrappedConfigInput(
    value: unknown,
    fallback: Record<string, unknown> = {}
  ): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
    if (value === undefined || value === null) return { ok: true, value: fallback };
    if (typeof value === "string") {
      try {
        const parsed = JSON.parse(value);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return { ok: true, value: parsed as Record<string, unknown> };
        }
      } catch {
        return { ok: false, error: "wrappedConfig must be valid JSON when provided as a string" };
      }
      return { ok: false, error: "wrappedConfig must be a JSON object" };
    }
    if (typeof value === "object" && !Array.isArray(value)) {
      return { ok: true, value: value as Record<string, unknown> };
    }
    return { ok: false, error: "wrappedConfig must be an object" };
  }

  function normalizeAgentMode(value: unknown, fallback = "CLASSIC") {
    const normalized =
      typeof value === "string" && value.trim() ? value.trim().toUpperCase() : fallback;
    return normalized === "WRAPPED" || normalized === "RLM_REPL" ? normalized : "CLASSIC";
  }

  function getAgentMemoryContextMode(row: { mode?: string | null; memory_context_mode?: string | null }) {
    return normalizeAgentMode(row.mode) === "WRAPPED"
      ? "OFF"
      : row.memory_context_mode ?? "PER_CHANNEL_CROSS_CHANNEL";
  }

  function getAgentAllowOutsideWorkspace(row: { mode?: string | null; allow_outside_workspace?: number | null }) {
    return normalizeAgentMode(row.mode) === "WRAPPED"
      ? false
      : Boolean(row.allow_outside_workspace);
  }

  function normalizeOwnerHumanId(value: unknown): string | null | undefined {
    if (value === undefined) return undefined;
    if (value === null) return null;
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }

  function humanExists(humanId: string): boolean {
    const row = orm
      .select({ id: schema.humans.id })
      .from(schema.humans)
      .where(eq(schema.humans.id, humanId))
      .get() as { id: string } | undefined;
    return Boolean(row?.id);
  }

  function normalizeAdditionalSkillRoots(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    const roots: string[] = [];
    const seen = new Set<string>();
    for (const entry of value) {
      if (typeof entry !== "string") continue;
      const raw = entry.trim();
      if (!raw) continue;
      const normalized = resolve(raw.startsWith("/") ? raw : resolve(PROJECT_ROOT, raw));
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      roots.push(normalized);
    }
    return roots;
  }

  function normalizeAgentNameInput(value: unknown) {
    return typeof value === "string" ? value.trim() : "";
  }

  function normalizeAssignedRunnerInput(value: unknown): string | null {
    if (value === null) return null;
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }

  function normalizeDesiredStateInput(value: unknown, fallback: string) {
    const normalized = typeof value === "string" ? value.trim().toUpperCase() : "";
    return normalized === "RUNNING" || normalized === "STOPPED" ? normalized : fallback;
  }

  app.get("/api/agents", (c) => {
    const url = new URL(c.req.url);
    const assignedRunnerId = (url.searchParams.get("assignedRunnerId") ?? "").trim();
    const includeUnassigned = url.searchParams.get("includeUnassigned") === "1";
    const rows = assignedRunnerId
      ? (orm
          .select()
          .from(schema.agents)
          .where(
            includeUnassigned
              ? or(
                  eq(schema.agents.assigned_runner_id, assignedRunnerId),
                  isNull(schema.agents.assigned_runner_id),
                )
              : eq(schema.agents.assigned_runner_id, assignedRunnerId),
          )
          .all() as any[])
      : (orm.select().from(schema.agents).all() as any[]);
    const user = c.get("user") as RequestUser | undefined;
    const capabilitiesById = modelCapabilitiesById();

    const starts=latestAgentStarts(orm,rows.filter(row=>access.canViewAgent(user,row.name)).map(row=>row.name));
    return jsonResponse(
      c,
      rows.map((row) => ({
        id: row.id,
        name: row.name,
        agentRole: row.agent_role === "SYSTEM" ? "SYSTEM" : "STANDARD",
        icon: row.icon,
        description: row.description,
        modelId: row.model_id,
        modelCapabilities: capabilitiesForAgentModel(row.model_id, capabilitiesById),
        soulContents: row.soul_contents ?? "",
        enabledSkills: parseStringArraySafe(row.enabled_skills_json),
        alwaysPreloadedSkills: parseStringArraySafe(row.always_preloaded_skills_json),
        additionalSkillRoots: parseStringArraySafe(row.additional_skill_roots_json),
        workspacePath: row.workspace_path,
        allowOutsideWorkspace: getAgentAllowOutsideWorkspace(row),
        llmCallTimeoutMs: row.llm_call_timeout_ms ?? null,
        classicMaxModelSteps: row.classic_max_model_steps ?? null,
        contextSessionGapMs: row.context_session_gap_ms ?? null,
        emitAuditEvents: Boolean(row.emit_audit_events ?? 1),
        streamReplies: Boolean(row.stream_replies ?? 0),
        llmStyle: getAgentLlmStyle(row),
        openaiCompatibleReasoningEffort:
          row.openai_compatible_reasoning_effort ?? null,
        memoryContextMode: getAgentMemoryContextMode(row),
        mode: row.mode ?? "CLASSIC",
        wrappedConfig: parseJsonRecordSafe(row.wrapped_config_json) ?? {},
        toolPolicy: parseJsonValueSafe<AgentToolPolicy>(row.tool_policy_json),
        shellEnvPolicy: parseJsonValueSafe<AgentShellEnvPolicy>(row.shell_env_policy_json),
        modelRouter: parseJsonValueSafe<AgentModelRouter>(row.model_router_json),
        assignedRunnerId: row.assigned_runner_id ?? null,
        desiredState: row.desired_state,
        runtimeState: row.runtime_state,
        lastHeartbeatAt: row.last_heartbeat_at,
        lastStartedAt: starts.get(row.name) ?? null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        visibility:
          row.visibility === AGENT_VISIBILITY.PRIVATE
            ? AGENT_VISIBILITY.PRIVATE
            : AGENT_VISIBILITY.PUBLIC,
        ownerHumanId: row.owner_human_id ?? null,
        allowOwnerHumanSecrets: Boolean(row.allow_owner_human_secrets),
      }))
        .filter((row) => access.canViewAgent(user, row.name))
    );
  });

  app.post("/api/agents", async (c) => {
    const body = await c.req.json();
    const user = c.get("user") as RequestUser | undefined;
    const scopedRunner =
      user?.username === "runner" && user.runnerScope?.mode === "SCOPED"
        ? user.runnerScope
        : null;
    if (
      user?.username === "runner" &&
      hasAgentAuthorityField(body) &&
      !access.canManageAgentAuthority(user)
    ) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    if (user?.username === "runner" && user.runnerScope?.mode === "SCOPED") {
      const allowedAgentName = user.runnerScope.allowedAgentName ?? "";
      if ((body?.name ?? "").trim() !== allowedAgentName) {
        return jsonResponse(c, { error: "Forbidden" }, 403);
      }
    }
    const assignedRunnerId =
      typeof body.assignedRunnerId === "string" && body.assignedRunnerId.trim()
        ? body.assignedRunnerId.trim()
        : null;
    if (
      scopedRunner?.allowedRunnerId &&
      assignedRunnerId &&
      assignedRunnerId !== scopedRunner.allowedRunnerId
    ) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const effectiveAssignedRunnerId =
      scopedRunner?.allowedRunnerId ?? assignedRunnerId;
    const id = randomUUID();
    const now = Date.now();
    const workspacePath = access.canManageInstance(user)
      ? resolveWorkspacePath(String(body.workspacePath ?? "")) : resolve(workspaceRoot,id);
    if (!workspacePath.trim()) {
      return jsonResponse(c, { error: "workspacePath is required" }, 400);
    }
    const soulContents = typeof body.soulContents === "string" ? body.soulContents : "";
    const enabledSkills: string[] = Array.isArray(body.enabledSkills)
      ? body.enabledSkills.filter((item: unknown): item is string => typeof item === "string")
      : [];
    const alwaysPreloadedSkills: string[] = Array.isArray(body.alwaysPreloadedSkills)
      ? body.alwaysPreloadedSkills.filter(
          (item: unknown): item is string => typeof item === "string"
        )
      : [];
    const alwaysPreloadedSkillsSet = new Set(alwaysPreloadedSkills);
    const sanitizedAlwaysPreloadedSkills = enabledSkills.filter((name: string) =>
      alwaysPreloadedSkillsSet.has(name)
    );
    const additionalSkillRoots = normalizeAdditionalSkillRoots(body.additionalSkillRoots);
    const agentRole = normalizeAgentRole(body.agentRole);
    const mode = normalizeAgentMode(body.mode);
    if((mode==='WRAPPED'||body.allowOutsideWorkspace||additionalSkillRoots.length)&&!access.canConfigureHostRuntime(user,effectiveAssignedRunnerId))return jsonResponse(c,{error:'Host runtime configuration requires operator approval'},403);
    const allowOutsideWorkspace = mode === "WRAPPED" ? false : Boolean(body.allowOutsideWorkspace);
    const llmCallTimeoutParsed = parseOptionalPositiveInt(body.llmCallTimeoutMs);
    if (!llmCallTimeoutParsed.ok) {
      return jsonResponse(c, { error: `llmCallTimeoutMs ${llmCallTimeoutParsed.error}` }, 400);
    }
    const classicMaxModelStepsParsed = parseOptionalPositiveInt(body.classicMaxModelSteps);
    if (!classicMaxModelStepsParsed.ok) {
      return jsonResponse(
        c,
        { error: `classicMaxModelSteps ${classicMaxModelStepsParsed.error}` },
        400
      );
    }
    const contextSessionGapParsed = parseOptionalPositiveInt(body.contextSessionGapMs);
    if (!contextSessionGapParsed.ok) {
      return jsonResponse(
        c,
        { error: `contextSessionGapMs ${contextSessionGapParsed.error}` },
        400
      );
    }
    const memoryContextModeParsed = parseMemoryContextMode(
      body.memoryContextMode,
      "PER_CHANNEL_CROSS_CHANNEL"
    );
    if (!memoryContextModeParsed.ok) {
      return jsonResponse(c, { error: memoryContextModeParsed.error }, 400);
    }
    const llmStyleParsed = parseLlmStyle(body.llmStyle, "DO");
    if (!llmStyleParsed.ok) {
      return jsonResponse(c, { error: llmStyleParsed.error }, 400);
    }
    const reasoningEffortParsed = parseOpenAICompatibleReasoningEffort(
      body.openaiCompatibleReasoningEffort,
    );
    if (!reasoningEffortParsed.ok) {
      return jsonResponse(c, { error: reasoningEffortParsed.error }, 400);
    }
    const wrappedConfigParsed = parseWrappedConfigInput(body.wrappedConfig);
    if (!wrappedConfigParsed.ok) {
      return jsonResponse(c, { error: wrappedConfigParsed.error }, 400);
    }
    const emitAuditEvents =
      body.emitAuditEvents === undefined ? true : Boolean(body.emitAuditEvents);
    const streamReplies = body.streamReplies === true;
    const visibilityRaw =
      typeof body.visibility === "string" ? body.visibility.trim().toUpperCase() : "";
    const visibility = isAgentVisibility(visibilityRaw)
      ? visibilityRaw
      : AGENT_VISIBILITY.PUBLIC;
    const ownerHumanIdRequested = normalizeOwnerHumanId(body.ownerHumanId);
    const ownerHumanId =
      visibility === AGENT_VISIBILITY.PRIVATE
        ? ownerHumanIdRequested ??
          (user?.username && user.username !== "runner" ? user.id ?? null : null)
        : (user?.username&&user.username!=='runner'?user.id??null:null);
    if(ownerHumanIdRequested&&ownerHumanIdRequested!==user?.id&&!access.canManageAgentAuthority(user))return jsonResponse(c,{error:'Cannot assign another human as owner'},403);
    if (visibility === AGENT_VISIBILITY.PRIVATE && !ownerHumanId) {
      return jsonResponse(
        c,
        { error: "Authenticated human user required for private agents" },
        401,
      );
    }
    if (ownerHumanId && !humanExists(ownerHumanId)) {
      return jsonResponse(c, { error: "ownerHumanId does not reference an existing human" }, 400);
    }
    const allowOwnerHumanSecrets =
      ownerHumanId && body.allowOwnerHumanSecrets !== undefined
        ? Boolean(body.allowOwnerHumanSecrets)
        : false;
    const toolPolicyParsed = parseOptionalAgentPolicy(
      body.toolPolicy,
      AgentToolPolicySchema,
      "toolPolicy",
    );
    if (!toolPolicyParsed.ok) return jsonResponse(c, { error: toolPolicyParsed.error }, 400);
    const shellEnvPolicyParsed = parseOptionalAgentPolicy(
      body.shellEnvPolicy,
      AgentShellEnvPolicySchema,
      "shellEnvPolicy",
    );
    if (!shellEnvPolicyParsed.ok) return jsonResponse(c, { error: shellEnvPolicyParsed.error }, 400);
    const modelRouterParsed = parseOptionalAgentPolicy(
      body.modelRouter,
      AgentModelRouterSchema,
      "modelRouter",
    );
    if (!modelRouterParsed.ok) return jsonResponse(c, { error: modelRouterParsed.error }, 400);
    orm
      .insert(schema.agents)
      .values({
        id,
        name: body.name,
        agent_role: agentRole,
        icon: body.icon ?? null,
        description: body.description ?? null,
        model_id: body.modelId,
        soul_contents: soulContents,
        workspace_path: workspacePath,
        allow_outside_workspace: allowOutsideWorkspace ? 1 : 0,
        llm_call_timeout_ms: llmCallTimeoutParsed.value,
        classic_max_model_steps: classicMaxModelStepsParsed.value,
        context_session_gap_ms: contextSessionGapParsed.value,
        emit_audit_events: emitAuditEvents ? 1 : 0,
        stream_replies: streamReplies ? 1 : 0,
        llm_style: llmStyleParsed.value,
        openai_compatible_reasoning_effort: reasoningEffortParsed.value,
        memory_context_mode: mode === "WRAPPED" ? "OFF" : memoryContextModeParsed.value,
        mode,
        wrapped_config_json: JSON.stringify(wrappedConfigParsed.value),
        tool_policy_json: toolPolicyParsed.value !== null ? JSON.stringify(toolPolicyParsed.value) : null,
        shell_env_policy_json:
          shellEnvPolicyParsed.value !== null ? JSON.stringify(shellEnvPolicyParsed.value) : null,
        model_router_json:
          modelRouterParsed.value !== null ? JSON.stringify(modelRouterParsed.value) : null,
        visibility,
        owner_human_id: ownerHumanId,
        assigned_runner_id: effectiveAssignedRunnerId,
        enabled_skills_json: JSON.stringify(enabledSkills),
        always_preloaded_skills_json: JSON.stringify(sanitizedAlwaysPreloadedSkills),
        additional_skill_roots_json: JSON.stringify(additionalSkillRoots),
        allow_owner_human_secrets: allowOwnerHumanSecrets ? 1 : 0,
        desired_state: body.desiredState ?? "RUNNING",
        runtime_state: body.runtimeState ?? "STOPPED",
        created_at: now,
        updated_at: now
      })
      .run();
    publishDashboardRefresh("agent.created", { agentName: body.name });
    return jsonResponse(c, { id }, 201);
  });

  app.get("/api/agents/:name", (c) => {
    const name = c.req.param("name");
    const user = c.get("user") as RequestUser | undefined;
    if (!access.canViewAgent(user, name)) {
      return jsonResponse(c, { error: "Not found" }, 404);
    }
    const row = orm.select().from(schema.agents).where(eq(schema.agents.name, name)).get() as any;
    if (!row) return jsonResponse(c, { error: "Not found" }, 404);
    const capabilitiesById = modelCapabilitiesById();
    return jsonResponse(c, {
      id: row.id,
      name: row.name,
      agentRole: row.agent_role === "SYSTEM" ? "SYSTEM" : "STANDARD",
      icon: row.icon,
      description: row.description,
      modelId: row.model_id,
      modelCapabilities: capabilitiesForAgentModel(row.model_id, capabilitiesById),
      soulContents: row.soul_contents ?? "",
      enabledSkills: parseStringArraySafe(row.enabled_skills_json),
      alwaysPreloadedSkills: parseStringArraySafe(row.always_preloaded_skills_json),
      additionalSkillRoots: parseStringArraySafe(row.additional_skill_roots_json),
      workspacePath: row.workspace_path,
      allowOutsideWorkspace: getAgentAllowOutsideWorkspace(row),
      llmCallTimeoutMs: row.llm_call_timeout_ms ?? null,
      classicMaxModelSteps: row.classic_max_model_steps ?? null,
      contextSessionGapMs: row.context_session_gap_ms ?? null,
      emitAuditEvents: Boolean(row.emit_audit_events ?? 1),
      streamReplies: Boolean(row.stream_replies ?? 0),
      llmStyle: getAgentLlmStyle(row),
      openaiCompatibleReasoningEffort:
        row.openai_compatible_reasoning_effort ?? null,
      memoryContextMode: getAgentMemoryContextMode(row),
      mode: row.mode ?? "CLASSIC",
      wrappedConfig: parseJsonRecordSafe(row.wrapped_config_json) ?? {},
      toolPolicy: parseJsonValueSafe<AgentToolPolicy>(row.tool_policy_json),
      shellEnvPolicy: parseJsonValueSafe<AgentShellEnvPolicy>(row.shell_env_policy_json),
      modelRouter: parseJsonValueSafe<AgentModelRouter>(row.model_router_json),
      assignedRunnerId: row.assigned_runner_id ?? null,
      desiredState: row.desired_state,
      runtimeState: row.runtime_state,
      lastHeartbeatAt: row.last_heartbeat_at,
      lastStartedAt: latestAgentStarts(orm,[row.name]).get(row.name) ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      visibility:
        row.visibility === AGENT_VISIBILITY.PRIVATE
          ? AGENT_VISIBILITY.PRIVATE
          : AGENT_VISIBILITY.PUBLIC,
      ownerHumanId: row.owner_human_id ?? null,
      allowOwnerHumanSecrets: Boolean(row.allow_owner_human_secrets),
    });
  });

  app.patch("/api/agents/:name", async (c) => {
    const name = c.req.param("name");
    const user = c.get("user") as RequestUser | undefined;
    const scopedRunner =
      user?.username === "runner" && user.runnerScope?.mode === "SCOPED"
        ? user.runnerScope
        : null;
    if (scopedRunner?.allowedAgentName && scopedRunner.allowedAgentName !== name) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    if (!access.canManageAgent(user, name)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const body = await c.req.json();
    if (
      user?.username === "runner" &&
      hasAgentAuthorityField(body) &&
      !access.canManageAgentAuthority(user)
    ) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const existing = orm.select().from(schema.agents).where(eq(schema.agents.name, name)).get() as any;
    if (!existing) return jsonResponse(c, { error: "Not found" }, 404);
    if(body.ownerHumanId!==undefined&&body.ownerHumanId!==existing.owner_human_id&&!access.canManageAgentAuthority(user))return jsonResponse(c,{error:'Ownership changes require operator approval'},403);
    if(!access.canManageInstance(user)&&body.workspacePath!==undefined&&resolveWorkspacePath(String(body.workspacePath))!==existing.workspace_path)return jsonResponse(c,{error:'Workspace changes require operator approval'},403);
    if((existing.mode==='WRAPPED'||String(body.mode??'').toUpperCase()==='WRAPPED'||body.wrappedConfig!==undefined||body.allowOutsideWorkspace||body.additionalSkillRoots!==undefined)&&!access.canConfigureHostRuntime(user,existing.assigned_runner_id))return jsonResponse(c,{error:'Host runtime configuration requires operator approval'},403);
    if (
      body.name !== undefined &&
      String(body.name ?? "").trim() &&
      String(body.name ?? "").trim() !== name
    ) {
      return jsonResponse(c, { error: "Agent rename is not supported" }, 400);
    }
    const workspacePath =
      body.workspacePath !== undefined
        ? resolveWorkspacePath(String(body.workspacePath))
        : (existing.workspace_path as string);
    const enabledSkillsJson = Array.isArray(body.enabledSkills)
      ? JSON.stringify(body.enabledSkills.filter((item: unknown): item is string => typeof item === "string"))
      : null;
    const resolvedEnabledSkills = enabledSkillsJson
      ? parseStringArraySafe(enabledSkillsJson)
      : parseStringArraySafe(existing.enabled_skills_json);
    const alwaysPreloadedSkillsJson = Array.isArray(body.alwaysPreloadedSkills)
      ? JSON.stringify(
          body.alwaysPreloadedSkills.filter((item: unknown): item is string => typeof item === "string")
        )
      : null;
    const alwaysPreloadedSkills = alwaysPreloadedSkillsJson
      ? parseStringArraySafe(alwaysPreloadedSkillsJson)
      : parseStringArraySafe(existing.always_preloaded_skills_json);
    const alwaysPreloadedSkillSet = new Set(alwaysPreloadedSkills);
    const sanitizedAlwaysPreloadedSkillsJson = JSON.stringify(
      resolvedEnabledSkills.filter((name) => alwaysPreloadedSkillSet.has(name))
    );
    const additionalSkillRootsJson = Array.isArray(body.additionalSkillRoots)
      ? JSON.stringify(normalizeAdditionalSkillRoots(body.additionalSkillRoots))
      : null;
    const allowOutsideWorkspace =
      body.allowOutsideWorkspace !== undefined
        ? (body.allowOutsideWorkspace ? 1 : 0)
        : null;
    const llmCallTimeoutParsed =
      body.llmCallTimeoutMs !== undefined
        ? parseOptionalPositiveInt(body.llmCallTimeoutMs)
        : null;
    if (llmCallTimeoutParsed && !llmCallTimeoutParsed.ok) {
      return jsonResponse(c, { error: `llmCallTimeoutMs ${llmCallTimeoutParsed.error}` }, 400);
    }
    const classicMaxModelStepsParsed =
      body.classicMaxModelSteps !== undefined
        ? parseOptionalPositiveInt(body.classicMaxModelSteps)
        : null;
    if (classicMaxModelStepsParsed && !classicMaxModelStepsParsed.ok) {
      return jsonResponse(
        c,
        { error: `classicMaxModelSteps ${classicMaxModelStepsParsed.error}` },
        400
      );
    }
    const contextSessionGapParsed =
      body.contextSessionGapMs !== undefined
        ? parseOptionalPositiveInt(body.contextSessionGapMs)
        : null;
    if (contextSessionGapParsed && !contextSessionGapParsed.ok) {
      return jsonResponse(
        c,
        { error: `contextSessionGapMs ${contextSessionGapParsed.error}` },
        400
      );
    }
    const memoryContextModeParsed =
      body.memoryContextMode !== undefined
        ? parseMemoryContextMode(
            body.memoryContextMode,
            existing.memory_context_mode ?? "PER_CHANNEL_CROSS_CHANNEL"
          )
        : null;
    if (memoryContextModeParsed && !memoryContextModeParsed.ok) {
      return jsonResponse(c, { error: memoryContextModeParsed.error }, 400);
    }
    const llmStyleParsed =
      body.llmStyle !== undefined
        ? parseLlmStyle(body.llmStyle, getAgentLlmStyle(existing))
        : null;
    if (llmStyleParsed && !llmStyleParsed.ok) {
      return jsonResponse(c, { error: llmStyleParsed.error }, 400);
    }
    const reasoningEffortParsed =
      body.openaiCompatibleReasoningEffort !== undefined
        ? parseOpenAICompatibleReasoningEffort(
            body.openaiCompatibleReasoningEffort,
          )
        : null;
    if (reasoningEffortParsed && !reasoningEffortParsed.ok) {
      return jsonResponse(c, { error: reasoningEffortParsed.error }, 400);
    }
    const existingWrappedConfig = parseJsonRecordSafe(existing.wrapped_config_json) ?? {};
    const wrappedConfigParsed =
      body.wrappedConfig !== undefined
        ? parseWrappedConfigInput(body.wrappedConfig, existingWrappedConfig)
        : null;
    if (wrappedConfigParsed && !wrappedConfigParsed.ok) {
      return jsonResponse(c, { error: wrappedConfigParsed.error }, 400);
    }
    const toolPolicyParsed =
      body.toolPolicy !== undefined
        ? parseOptionalAgentPolicy(body.toolPolicy, AgentToolPolicySchema, "toolPolicy")
        : null;
    if (toolPolicyParsed && !toolPolicyParsed.ok) {
      return jsonResponse(c, { error: toolPolicyParsed.error }, 400);
    }
    const shellEnvPolicyParsed =
      body.shellEnvPolicy !== undefined
        ? parseOptionalAgentPolicy(
            body.shellEnvPolicy,
            AgentShellEnvPolicySchema,
            "shellEnvPolicy",
          )
        : null;
    if (shellEnvPolicyParsed && !shellEnvPolicyParsed.ok) {
      return jsonResponse(c, { error: shellEnvPolicyParsed.error }, 400);
    }
    const modelRouterParsed =
      body.modelRouter !== undefined
        ? parseOptionalAgentPolicy(body.modelRouter, AgentModelRouterSchema, "modelRouter")
        : null;
    if (modelRouterParsed && !modelRouterParsed.ok) {
      return jsonResponse(c, { error: modelRouterParsed.error }, 400);
    }
    const mode = normalizeAgentMode(body.mode, existing.mode ?? "CLASSIC");
    const agentRole =
      body.agentRole !== undefined
        ? normalizeAgentRole(body.agentRole, existing.agent_role ?? "STANDARD")
        : (existing.agent_role ?? "STANDARD");
    const emitAuditEvents =
      body.emitAuditEvents !== undefined ? (body.emitAuditEvents ? 1 : 0) : null;
    const streamReplies =
      body.streamReplies !== undefined ? (body.streamReplies === true ? 1 : 0) : null;
    const assignedRunnerId =
      body.assignedRunnerId !== undefined
        ? typeof body.assignedRunnerId === "string" && body.assignedRunnerId.trim()
          ? body.assignedRunnerId.trim()
          : null
        : undefined;
    if (
      scopedRunner?.allowedRunnerId &&
      assignedRunnerId !== undefined &&
      assignedRunnerId !== scopedRunner.allowedRunnerId
    ) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const effectiveAssignedRunnerId =
      scopedRunner?.allowedRunnerId !== undefined
        ? scopedRunner.allowedRunnerId
        : assignedRunnerId;
    const visibilityRaw =
      body.visibility !== undefined ? String(body.visibility).trim().toUpperCase() : "";
    const visibility =
      body.visibility !== undefined
        ? isAgentVisibility(visibilityRaw)
          ? visibilityRaw
          : null
        : undefined;
    if (body.visibility !== undefined && !visibility) {
      return jsonResponse(c, { error: "visibility must be PUBLIC or PRIVATE" }, 400);
    }
    const ownerHumanIdRequested = normalizeOwnerHumanId(body.ownerHumanId);
    const nextVisibility =
      visibility !== undefined
        ? visibility
        : isAgentVisibility(existing.visibility)
          ? existing.visibility
          : AGENT_VISIBILITY.PUBLIC;
    const nextOwnerHumanId =
      nextVisibility === AGENT_VISIBILITY.PRIVATE
        ? ownerHumanIdRequested !== undefined
          ? ownerHumanIdRequested
          : (existing.owner_human_id ?? user?.id ?? null)
        : (existing.owner_human_id??null);
    if (nextVisibility === AGENT_VISIBILITY.PRIVATE && !nextOwnerHumanId) {
      return jsonResponse(
        c,
        { error: "Authenticated human user required for private agents" },
        401,
      );
    }
    if (nextOwnerHumanId && !humanExists(nextOwnerHumanId)) {
      return jsonResponse(c, { error: "ownerHumanId does not reference an existing human" }, 400);
    }
    const allowOwnerHumanSecrets =
      body.allowOwnerHumanSecrets !== undefined
        ? Boolean(body.allowOwnerHumanSecrets) && Boolean(nextOwnerHumanId)
        : Boolean(existing.allow_owner_human_secrets ?? 0) && Boolean(nextOwnerHumanId);
    orm
      .update(schema.agents)
      .set({
        icon: body.icon ?? existing.icon,
        description: body.description ?? existing.description,
        model_id: body.modelId ?? existing.model_id,
        soul_contents:
          typeof body.soulContents === "string"
            ? body.soulContents
            : existing.soul_contents,
        workspace_path: workspacePath,
        allow_outside_workspace:
          mode === "WRAPPED" ? 0 : allowOutsideWorkspace ?? existing.allow_outside_workspace,
        llm_call_timeout_ms:
          llmCallTimeoutParsed ? llmCallTimeoutParsed.value : existing.llm_call_timeout_ms,
        classic_max_model_steps:
          classicMaxModelStepsParsed
            ? classicMaxModelStepsParsed.value
            : existing.classic_max_model_steps,
        context_session_gap_ms:
          contextSessionGapParsed
            ? contextSessionGapParsed.value
            : existing.context_session_gap_ms,
        emit_audit_events: emitAuditEvents ?? existing.emit_audit_events,
        stream_replies: streamReplies ?? existing.stream_replies ?? 0,
        llm_style: llmStyleParsed ? llmStyleParsed.value : getAgentLlmStyle(existing),
        openai_compatible_reasoning_effort: reasoningEffortParsed
          ? reasoningEffortParsed.value
          : existing.openai_compatible_reasoning_effort,
        memory_context_mode:
          mode === "WRAPPED"
            ? "OFF"
            : memoryContextModeParsed
              ? memoryContextModeParsed.value
              : existing.memory_context_mode,
        mode,
        agent_role: agentRole,
        wrapped_config_json: wrappedConfigParsed
          ? JSON.stringify(wrappedConfigParsed.value)
          : existing.wrapped_config_json,
        tool_policy_json: toolPolicyParsed
          ? toolPolicyParsed.value !== null
            ? JSON.stringify(toolPolicyParsed.value)
            : null
          : existing.tool_policy_json ?? null,
        shell_env_policy_json: shellEnvPolicyParsed
          ? shellEnvPolicyParsed.value !== null
            ? JSON.stringify(shellEnvPolicyParsed.value)
            : null
          : existing.shell_env_policy_json ?? null,
        model_router_json: modelRouterParsed
          ? modelRouterParsed.value !== null
            ? JSON.stringify(modelRouterParsed.value)
            : null
          : existing.model_router_json ?? null,
        visibility:
          visibility !== undefined
            ? visibility
            : (existing.visibility ?? AGENT_VISIBILITY.PUBLIC),
        owner_human_id: nextOwnerHumanId,
        assigned_runner_id:
          effectiveAssignedRunnerId !== undefined
            ? effectiveAssignedRunnerId
            : existing.assigned_runner_id,
        enabled_skills_json: enabledSkillsJson ?? existing.enabled_skills_json,
        always_preloaded_skills_json: sanitizedAlwaysPreloadedSkillsJson,
        additional_skill_roots_json:
          additionalSkillRootsJson ?? existing.additional_skill_roots_json,
        allow_owner_human_secrets: allowOwnerHumanSecrets ? 1 : 0,
        desired_state: body.desiredState ?? existing.desired_state,
        runtime_state: body.runtimeState ?? existing.runtime_state,
        last_heartbeat_at: body.lastHeartbeatAt ?? existing.last_heartbeat_at,
        updated_at: Date.now()
      })
      .where(eq(schema.agents.name, name))
      .run();
    publishDashboardRefresh("agent.updated", { agentName: name });
    if (body.runtimeState) {
      bus.publish("org:agentStatus", {
        type: "agent_status",
        topic: "org:agentStatus",
        data: { agentName: name, runtimeState: body.runtimeState }
      });
    }
    return jsonResponse(c, { ok: true });
  });

  function stopAgentProcesses(name: string) {
    const processRows = orm
      .select({
        id: schema.processes.id,
        pid: schema.processes.pid,
        state: schema.processes.state,
      })
      .from(schema.processes)
      .where(eq(schema.processes.agent_name, name))
      .all() as Array<{ id: string; pid: number | null; state: string }>;
    let stoppedCount = 0;
    const now = Date.now();
    for (const row of processRows) {
      if (row.state !== "RUNNING" && row.state !== "STARTING") continue;
      if (row.pid !== null && row.pid !== undefined) {
        try {
          process.kill(row.pid, "SIGTERM");
        } catch {
          // Process already ended or cannot be signaled.
        }
      }
      orm
        .update(schema.processes)
        .set({ state: "EXITED", ended_at: now })
        .where(eq(schema.processes.id, row.id))
        .run();
      stoppedCount += 1;
    }
    return stoppedCount;
  }

  function purgeAgent(name: string) {
    stopAgentProcesses(name);
    const processRows = orm
      .select({
        id: schema.processes.id,
        pid: schema.processes.pid,
        state: schema.processes.state
      })
      .from(schema.processes)
      .where(eq(schema.processes.agent_name, name))
      .all() as Array<{ id: string; pid: number | null; state: string }>;
    let terminatedProcessCount = 0;
    for (const row of processRows) {
      if (
        row.pid !== null &&
        row.pid !== undefined &&
        (row.state === "RUNNING" || row.state === "STARTING")
      ) {
        try {
          process.kill(row.pid, "SIGTERM");
          terminatedProcessCount += 1;
        } catch {
          // Process already ended or cannot be signaled.
        }
      }
    }
    if (processRows.length > 0) {
      const processIds = processRows.map((row) => row.id);
      orm
        .delete(schema.processOutput)
        .where(inArray(schema.processOutput.process_id, processIds))
        .run();
      orm
        .delete(schema.processes)
        .where(inArray(schema.processes.id, processIds))
        .run();
    }

    const conversations = orm
      .select({ id: schema.conversations.id })
      .from(schema.conversations)
      .where(eq(schema.conversations.agent_name, name))
      .all() as Array<{ id: string }>;
    if (conversations.length > 0) {
      const conversationIds = conversations.map((conversation) => conversation.id);
      orm
        .delete(schema.threads)
        .where(inArray(schema.threads.conversation_id, conversationIds))
        .run();
      orm
        .delete(schema.conversations)
        .where(inArray(schema.conversations.id, conversationIds))
        .run();
    }

    orm
      .delete(schema.channelSubscriptions)
      .where(
        and(
          eq(schema.channelSubscriptions.subscriber_type, "AGENT"),
          eq(schema.channelSubscriptions.subscriber_id, name),
        ),
      )
      .run();
    orm.delete(schema.eventReceipts).where(eq(schema.eventReceipts.agent_name, name)).run();
    orm
      .delete(schema.recurringSchedules)
      .where(eq(schema.recurringSchedules.target_agent_name, name))
      .run();
    orm.delete(schema.channelMemoryRecent).where(eq(schema.channelMemoryRecent.agent_name, name)).run();
    orm.delete(schema.channelMemoryFull).where(eq(schema.channelMemoryFull.agent_name, name)).run();
    orm
      .delete(schema.crossChannelMemoryRecent)
      .where(eq(schema.crossChannelMemoryRecent.agent_name, name))
      .run();
    orm
      .delete(schema.crossChannelMemoryFull)
      .where(eq(schema.crossChannelMemoryFull.agent_name, name))
      .run();
    orm.delete(schema.agents).where(eq(schema.agents.name, name)).run();
    orm
      .delete(schema.secrets)
      .where(and(eq(schema.secrets.scope_type, "private"), eq(schema.secrets.scope_id, name)))
      .run();

    publishDashboardRefresh("agent.deleted", { agentName: name });
    return {
      removedProcessCount: processRows.length,
      terminatedProcessCount,
    };
  }

  app.delete("/api/agents/:name", (c) => {
    const name = c.req.param("name");
    const user = c.get("user") as RequestUser | undefined;
    const existing = orm
      .select({ name: schema.agents.name })
      .from(schema.agents)
      .where(eq(schema.agents.name, name))
      .get() as { name: string } | undefined;
    if (!existing) return jsonResponse(c, { error: "Not found" }, 404);
    if (!access.canManageAgent(user, name)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const purged = purgeAgent(name);
    return jsonResponse(c, {
      ok: true,
      deleted: true,
      name,
      removedProcessCount: purged.removedProcessCount,
      terminatedProcessCount: purged.terminatedProcessCount,
    });
  });

  app.get("/api/agents/:name/transfer", (c) => {
    if(!access.canManageInstance(c.get('user')))return jsonResponse(c,{error:'Instance owner required'},403);
    const name = c.req.param("name");
    const user = c.get("user") as RequestUser | undefined;
    if (!access.canManageAgent(user, name)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const bundle = agentTransfer.exportAgent(name);
    if (!bundle) return jsonResponse(c, { error: "Not found" }, 404);
    return jsonResponse(c, bundle);
  });

  app.post("/api/agents/:name/copy", async (c) => {
    if(!access.canManageInstance(c.get('user')))return jsonResponse(c,{error:'Instance owner required'},403);
    const sourceName = c.req.param("name");
    const user = c.get("user") as RequestUser | undefined;
    if (!access.canManageAgent(user, sourceName)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const source = orm.select().from(schema.agents).where(eq(schema.agents.name, sourceName)).get() as any;
    if (!source) return jsonResponse(c, { error: "Not found" }, 404);
    const body = await c.req.json().catch(() => ({}));
    const targetName = normalizeAgentNameInput((body as Record<string, unknown>).name);
    if (!targetName) return jsonResponse(c, { error: "name is required" }, 400);
    if (targetName === sourceName) {
      return jsonResponse(c, { error: "Copied agent name must differ from source agent" }, 400);
    }
    const assignedRunnerId =
      Object.prototype.hasOwnProperty.call(body, "assignedRunnerId")
        ? normalizeAssignedRunnerInput((body as Record<string, unknown>).assignedRunnerId)
        : source.assigned_runner_id ?? null;
    const workspacePath =
      typeof (body as Record<string, unknown>).workspacePath === "string" &&
      String((body as Record<string, unknown>).workspacePath).trim()
        ? resolveWorkspacePath(String((body as Record<string, unknown>).workspacePath))
        : resolveWorkspacePath(`.orgops-data/workspaces/${targetName}`);
    const desiredState = normalizeDesiredStateInput(
      (body as Record<string, unknown>).desiredState,
      "STOPPED",
    );
    const federationInstanceId =
      typeof (body as Record<string, unknown>).federationInstanceId === "string"
        ? String((body as Record<string, unknown>).federationInstanceId).trim()
        : "";
    if (federationInstanceId) {
      const bundle = agentTransfer.exportAgent(sourceName);
      if (!bundle) return jsonResponse(c, { error: "Not found" }, 404);
      bundle.agent.name = targetName;
      bundle.agent.assignedRunnerId = Object.prototype.hasOwnProperty.call(body, "assignedRunnerId")
        ? assignedRunnerId
        : null;
      try {
        const imported = await transferToPeer(federationInstanceId, bundle);
        insertEvent({
          type: "agent.control.copy",
          payload: {
            sourceAgentName: sourceName,
            targetAgentName: targetName,
            federationInstanceId,
          },
          source: "system",
        });
        return jsonResponse(
          c,
          { ok: true, name: targetName, federationInstanceId, imported },
          201,
        );
      } catch (error) {
        return jsonResponse(c, { error: error instanceof Error ? error.message : "Federation copy failed" }, 502);
      }
    }
    const runtimeState = desiredState === "RUNNING" ? "STARTING" : "STOPPED";
    const now = Date.now();
    const id = randomUUID();
    orm
      .insert(schema.agents)
      .values({
        id,
        name: targetName,
        icon: source.icon,
        description: source.description,
        model_id: source.model_id,
        soul_contents: source.soul_contents ?? "",
        workspace_path: workspacePath,
        allow_outside_workspace: source.allow_outside_workspace ?? 0,
        llm_call_timeout_ms: source.llm_call_timeout_ms ?? null,
        classic_max_model_steps: source.classic_max_model_steps ?? null,
        context_session_gap_ms: source.context_session_gap_ms ?? null,
        emit_audit_events: source.emit_audit_events ?? 1,
        stream_replies: source.stream_replies ?? 0,
        llm_style: source.llm_style === "THINK" ? "THINK" : "DO",
        openai_compatible_reasoning_effort:
          source.openai_compatible_reasoning_effort ?? null,
        memory_context_mode: source.memory_context_mode ?? "PER_CHANNEL_CROSS_CHANNEL",
        mode: source.mode ?? "CLASSIC",
        wrapped_config_json: source.wrapped_config_json ?? "{}",
        tool_policy_json: source.tool_policy_json ?? null,
        shell_env_policy_json: source.shell_env_policy_json ?? null,
        model_router_json: source.model_router_json ?? null,
        visibility: source.visibility ?? AGENT_VISIBILITY.PUBLIC,
        owner_human_id: source.owner_human_id ?? null,
        assigned_runner_id: assignedRunnerId,
        enabled_skills_json: source.enabled_skills_json ?? "[]",
        always_preloaded_skills_json: source.always_preloaded_skills_json ?? "[]",
        additional_skill_roots_json: source.additional_skill_roots_json ?? "[]",
        allow_owner_human_secrets: source.allow_owner_human_secrets ?? 0,
        desired_state: desiredState,
        runtime_state: runtimeState,
        last_heartbeat_at: null,
        created_at: now,
        updated_at: now,
      })
      .run();

    if (Boolean((body as Record<string, unknown>).copyChannelMemberships)) {
      const memberships = orm
        .select({ channelId: schema.channelSubscriptions.channel_id })
        .from(schema.channelSubscriptions)
        .where(
          and(
            eq(schema.channelSubscriptions.subscriber_type, "AGENT"),
            eq(schema.channelSubscriptions.subscriber_id, sourceName),
          ),
        )
        .all();
      if (memberships.length > 0) {
        orm
          .insert(schema.channelSubscriptions)
          .values(
            memberships.map((membership) => ({
              channel_id: membership.channelId,
              subscriber_type: "AGENT",
              subscriber_id: targetName,
            })),
          )
          .onConflictDoNothing()
          .run();
      }
    }

    const transferred = agentTransfer.applyLocalCopy({
      source,
      targetName,
      workspacePath,
    });
    publishDashboardRefresh("agent.copied", {
      sourceAgentName: sourceName,
      targetAgentName: targetName,
    });
    insertEvent({
      type: "agent.control.copy",
      payload: { sourceAgentName: sourceName, targetAgentName: targetName, ...transferred },
      source: "system",
    });
    return jsonResponse(
      c,
      { ok: true, id, name: targetName, assignedRunnerId, workspacePath, desiredState, ...transferred },
      201,
    );
  });

  app.post("/api/agents/:name/move", async (c) => {
    if(!access.canManageInstance(c.get('user')))return jsonResponse(c,{error:'Instance owner required'},403);
    const name = c.req.param("name");
    const user = c.get("user") as RequestUser | undefined;
    if (!access.canManageAgent(user, name)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const existing = orm.select().from(schema.agents).where(eq(schema.agents.name, name)).get() as any;
    if (!existing) return jsonResponse(c, { error: "Not found" }, 404);
    const body = await c.req.json().catch(() => ({}));
    const federationInstanceId =
      typeof (body as Record<string, unknown>).federationInstanceId === "string"
        ? String((body as Record<string, unknown>).federationInstanceId).trim()
        : "";
    if (federationInstanceId) {
      const targetName =
        typeof (body as Record<string, unknown>).name === "string" &&
        String((body as Record<string, unknown>).name).trim()
          ? String((body as Record<string, unknown>).name).trim()
          : name;
      const bundle = agentTransfer.exportAgent(name);
      if (!bundle) return jsonResponse(c, { error: "Not found" }, 404);
      bundle.agent.name = targetName;
      bundle.agent.assignedRunnerId = Object.prototype.hasOwnProperty.call(body, "assignedRunnerId")
        ? normalizeAssignedRunnerInput((body as Record<string, unknown>).assignedRunnerId)
        : null;
      try {
        const imported = await transferToPeer(federationInstanceId, bundle);
        purgeAgent(name);
        insertEvent({
          type: "agent.control.move",
          payload: { agentName: name, targetAgentName: targetName, federationInstanceId },
          source: "system",
        });
        return jsonResponse(c, {
          ok: true,
          agentName: name,
          targetAgentName: targetName,
          federationInstanceId,
          moved: true,
          imported,
        });
      } catch (error) {
        return jsonResponse(c, { error: error instanceof Error ? error.message : "Federation move failed" }, 502);
      }
    }
    if (!Object.prototype.hasOwnProperty.call(body, "assignedRunnerId")) {
      return jsonResponse(c, { error: "assignedRunnerId is required; use null to unassign" }, 400);
    }
    const assignedRunnerId = normalizeAssignedRunnerInput(
      (body as Record<string, unknown>).assignedRunnerId,
    );
    const stoppedProcessCount = stopAgentProcesses(name);
    const desiredState = existing.desired_state ?? "STOPPED";
    const runtimeState = desiredState === "RUNNING" ? "STARTING" : "STOPPED";
    orm
      .update(schema.agents)
      .set({
        assigned_runner_id: assignedRunnerId,
        runtime_state: runtimeState,
        updated_at: Date.now(),
      })
      .where(eq(schema.agents.name, name))
      .run();
    publishDashboardRefresh("agent.moved", { agentName: name, assignedRunnerId });
    bus.publish("org:agentStatus", {
      type: "agent_status",
      topic: "org:agentStatus",
      data: { agentName: name, runtimeState },
    });
    insertEvent({
      type: "agent.control.move",
      payload: {
        agentName: name,
        fromRunnerId: existing.assigned_runner_id ?? null,
        toRunnerId: assignedRunnerId,
        stoppedProcessCount,
      },
      source: "system",
    });
    return jsonResponse(c, { ok: true, agentName: name, assignedRunnerId, runtimeState, stoppedProcessCount });
  });

  app.post("/api/agents/:name/:action", (c) => {
    const name = c.req.param("name");
    const user = c.get("user") as RequestUser | undefined;
    if (!access.canManageAgent(user, name)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const action = c.req.param("action");
    const configured=orm.select().from(schema.agents).where(eq(schema.agents.name,name)).get();
    if(configured?.mode==='WRAPPED'&&action!=='stop'&&!access.canConfigureHostRuntime(user,configured.assigned_runner_id))return jsonResponse(c,{error:'Host runtime configuration requires operator approval'},403);
    if (!["start", "stop", "restart", "reload-skills", "cleanup-workspace"].includes(action)) {
      return jsonResponse(c, { error: "Invalid action" }, 400);
    }
    if (action === "cleanup-workspace") {
      const agent = orm
        .select({ workspace_path: schema.agents.workspace_path })
        .from(schema.agents)
        .where(eq(schema.agents.name, name))
        .get() as { workspace_path: string } | undefined;
      if (!agent) return jsonResponse(c, { error: "Not found" }, 404);

      const workspacePath = agent.workspace_path;
      if (!workspacePath || !workspacePath.trim()) {
        return jsonResponse(c, { error: "Workspace path is not configured" }, 400);
      }

      const resolvedWorkspacePath = resolveWorkspacePath(workspacePath);
      if (isUnsafeWorkspaceCleanupPath(resolvedWorkspacePath)||!isWithinPath(resolvedWorkspacePath,workspaceRoot,false)) {
        return jsonResponse(c, { error: "Refusing to clean unsafe workspace path" }, 400);
      }

      rmSync(resolvedWorkspacePath, { recursive: true, force: true });
      mkdirSync(resolvedWorkspacePath, { recursive: true });
      const lifecycleChannelId = resolveAgentLifecycleChannelId(name);
      insertEvent({
        type: "audit.workspace.cleaned",
        channelId: lifecycleChannelId,
        payload: { agentName: name, workspacePath: resolvedWorkspacePath },
        source: "system"
      });
      return jsonResponse(c, { ok: true });
    }
    const desiredState = action === "stop" ? "STOPPED" : "RUNNING";
    const runtimeState = action === "stop" ? "STOPPED" : action === "start" || action === "restart" ? "STARTING" : null;
    orm
      .update(schema.agents)
      .set({
        desired_state: desiredState,
        runtime_state: runtimeState ?? undefined,
        updated_at: Date.now()
      })
      .where(eq(schema.agents.name, name))
      .run();
    publishDashboardRefresh(`agent.control.${action}`, { agentName: name });
    if (runtimeState) {
      bus.publish("org:agentStatus", {
        type: "agent_status",
        topic: "org:agentStatus",
        data: { agentName: name, runtimeState }
      });
    }
    insertEvent({
      type: `agent.control.${action}`,
      payload: { agentName: name },
      source: "system"
    });
    return jsonResponse(c, { ok: true });
  });

  app.get("/api/agents/:name/debug/system-prompt", (c) => {
    const name = c.req.param("name");
    const user = c.get("user") as RequestUser | undefined;
    if (!access.canViewAgent(user, name)) {
      return jsonResponse(c, { error: "Not found" }, 404);
    }
    const promptEvents = orm
      .select({
        id: schema.events.id,
        channelId: schema.events.channel_id,
        createdAt: schema.events.created_at,
        payloadJson: schema.events.payload_json
      })
      .from(schema.events)
      .where(eq(schema.events.type, "telemetry.prompt.composed"))
      .orderBy(desc(schema.events.created_at))
      .limit(5000)
      .all() as Array<{
      id: string;
      channelId?: string | null;
      createdAt: number;
      payloadJson: string;
    }>;
    const matching = promptEvents.find((event) => {
      const payload = parseJsonRecordSafe(event.payloadJson);
      return payload?.agentName === name;
    });
    if (!matching) {
      return jsonResponse(c, {
        found: false,
        error:
          "No composed prompt found yet for this agent. Wait for the agent to process at least one event."
      });
    }
    const payload = parseJsonRecordSafe(matching.payloadJson) ?? {};
    const messagesRaw = Array.isArray(payload.messages) ? payload.messages : [];
    const messages = messagesRaw
      .map((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
        const record = entry as Record<string, unknown>;
        return {
          role: typeof record.role === "string" ? record.role : "unknown",
          content: typeof record.content === "string" ? record.content : ""
        };
      })
      .filter((entry): entry is { role: string; content: string } => Boolean(entry));
    const promptText = messages
      .map((message, index) => `--- ${index + 1}. ${message.role.toUpperCase()} ---\n${message.content}`)
      .join("\n\n");
    return jsonResponse(c, {
      found: true,
      eventId: matching.id,
      createdAt: matching.createdAt,
      channelId: matching.channelId ?? null,
      modelId: typeof payload.modelId === "string" ? payload.modelId : null,
      triggerEventId:
        typeof payload.triggerEventId === "string" ? payload.triggerEventId : null,
      promptText,
      messages
    });
  });

  app.get("/api/agents/:name/workspace", (c) => {
    const name = c.req.param("name");
    const user = c.get("user") as RequestUser | undefined;
    if (!access.canViewAgent(user, name)) {
      return jsonResponse(c, { error: "Not found" }, 404);
    }
    const workspaceResult = resolveAgentWorkspacePath(name,user);
    if ("error" in workspaceResult) {
      return jsonResponse(c, { error: workspaceResult.error }, workspaceResult.status);
    }
    const workspacePath = workspaceResult.workspacePath;
    mkdirSync(workspacePath, { recursive: true });

    const url = new URL(c.req.url);
    const relativePathInput = url.searchParams.get("path");
    const resolvedTarget = resolveSafeWorkspaceTarget(workspacePath, relativePathInput);
    if ("error" in resolvedTarget) {
      return jsonResponse(c, { error: resolvedTarget.error }, resolvedTarget.status);
    }

    const stat = statSync(resolvedTarget.targetPath, { throwIfNoEntry: false });
    if (!stat) {
      return jsonResponse(c, { error: "Path not found" }, 404);
    }
    if (!stat.isDirectory()) {
      return jsonResponse(c, { error: "Path is not a directory" }, 400);
    }

    const entries = readdirSync(resolvedTarget.targetPath, { withFileTypes: true }).filter(entry=>!entry.isSymbolicLink())
      .map((entry) => {
        const absolutePath = resolve(resolvedTarget.targetPath, entry.name);
        const entryStat = statSync(absolutePath, { throwIfNoEntry: false });
        const relativePath = toPosixPath(relative(workspacePath, absolutePath));
        const extension = entry.isDirectory() ? "" : extname(entry.name).toLowerCase();
        const isTextFile = !entry.isDirectory() && canPreviewAsText(entry.name);
        return {
          name: entry.name,
          path: relativePath,
          kind: entry.isDirectory() ? "directory" : "file",
          extension,
          size: entryStat?.size ?? null,
          modifiedAt: entryStat?.mtimeMs ?? null,
          isTextFile
        };
      })
      .sort((left, right) => {
        if (left.kind === right.kind) {
          return left.name.localeCompare(right.name);
        }
        return left.kind === "directory" ? -1 : 1;
      });

    return jsonResponse(c, {
      workspacePath,
      path: resolvedTarget.relativePath === "" ? "." : resolvedTarget.relativePath,
      entries
    });
  });

  app.get("/api/agents/:name/workspace/file", (c) => {
    const name = c.req.param("name");
    const user = c.get("user") as RequestUser | undefined;
    if (!access.canViewAgent(user, name)) {
      return jsonResponse(c, { error: "Not found" }, 404);
    }
    const workspaceResult = resolveAgentWorkspacePath(name,user);
    if ("error" in workspaceResult) {
      return jsonResponse(c, { error: workspaceResult.error }, workspaceResult.status);
    }
    const workspacePath = workspaceResult.workspacePath;
    const url = new URL(c.req.url);
    const relativePathInput = url.searchParams.get("path");
    if (!relativePathInput?.trim()) {
      return jsonResponse(c, { error: "path query parameter is required" }, 400);
    }

    const resolvedTarget = resolveSafeWorkspaceTarget(workspacePath, relativePathInput);
    if ("error" in resolvedTarget) {
      return jsonResponse(c, { error: resolvedTarget.error }, resolvedTarget.status);
    }
    const stat = statSync(resolvedTarget.targetPath, { throwIfNoEntry: false });
    if (!stat) {
      return jsonResponse(c, { error: "Path not found" }, 404);
    }
    if (!stat.isFile()) {
      return jsonResponse(c, { error: "Path is not a file" }, 400);
    }

    const bytes = readFileSync(resolvedTarget.targetPath);
    if (!canPreviewAsText(resolvedTarget.targetPath) || !isTextBuffer(bytes)) {
      return jsonResponse(c, { error: "File is binary and cannot be previewed" }, 415);
    }

    return jsonResponse(c, {
      path: resolvedTarget.relativePath,
      name: basename(resolvedTarget.targetPath),
      size: stat.size,
      modifiedAt: stat.mtimeMs,
      content: bytes.toString("utf-8")
    });
  });

  app.get("/api/agents/:name/workspace/download", (c) => {
    const name = c.req.param("name");
    const user = c.get("user") as RequestUser | undefined;
    if (!access.canViewAgent(user, name)) {
      return jsonResponse(c, { error: "Not found" }, 404);
    }
    const workspaceResult = resolveAgentWorkspacePath(name,user);
    if ("error" in workspaceResult) {
      return jsonResponse(c, { error: workspaceResult.error }, workspaceResult.status);
    }
    const workspacePath = workspaceResult.workspacePath;
    const url = new URL(c.req.url);
    const relativePathInput = url.searchParams.get("path");
    if (!relativePathInput?.trim()) {
      return jsonResponse(c, { error: "path query parameter is required" }, 400);
    }

    const resolvedTarget = resolveSafeWorkspaceTarget(workspacePath, relativePathInput);
    if ("error" in resolvedTarget) {
      return jsonResponse(c, { error: resolvedTarget.error }, resolvedTarget.status);
    }
    const stat = statSync(resolvedTarget.targetPath, { throwIfNoEntry: false });
    if (!stat) {
      return jsonResponse(c, { error: "Path not found" }, 404);
    }
    if (!stat.isFile()) {
      return jsonResponse(c, { error: "Path is not a file" }, 400);
    }

    const bytes = readFileSync(resolvedTarget.targetPath);
    return new Response(bytes, {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename="${basename(resolvedTarget.targetPath)}"`
      }
    });
  });
}
