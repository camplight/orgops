import { z } from "zod";
import { ModelCapabilitiesSchema } from "./model-capabilities";

export const TOOL_PROFILE_PRESETS: Record<string, string[]> = {
  comms: ["events_*", "memory_*", "agents_search"],
  exec: ["shell_*", "fs_*", "events_*", "memory_*"],
  delegate: ["events_*", "memory_*", "agents_*"],
  "chat-only": ["events_*", "memory_*"],
  "read-only": ["events_*", "memory_*", "fs_read", "fs_list", "fs_search", "agents_search"],
  "workspace-dev": ["shell_*", "fs_*", "events_*", "memory_*", "agents_search"],
  full: ["*"],
};

export const AgentToolPolicyObjectSchema = z.object({
  profile: z.string().min(1).optional(),
  allow: z.array(z.string().min(1)).max(200).optional(),
  deny: z.array(z.string().min(1)).max(200).optional(),
});

export const AgentToolPolicySchema = z.union([
  z.string().min(1),
  AgentToolPolicyObjectSchema,
]);

export type AgentToolPolicy = z.infer<typeof AgentToolPolicySchema>;

export const AgentShellEnvPolicySchema = z.object({
  allowedKeys: z.array(z.string().min(1)).max(200).optional(),
  deniedKeys: z.array(z.string().min(1)).max(200).optional(),
  inheritProcessEnv: z.boolean().optional(),
});

export type AgentShellEnvPolicy = z.infer<typeof AgentShellEnvPolicySchema>;

export const ModelRouterBrokerSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("llm"),
    modelId: z.string().min(1),
    timeoutMs: z.number().int().min(200).max(30_000).optional(),
  }),
  z.object({
    kind: z.literal("system-one"),
    model: z.string().min(1),
    baseUrl: z.string().url().optional(),
    secretKey: z.string().min(1).optional(),
    minConfidence: z.number().min(0).max(1).optional(),
    timeoutMs: z.number().int().min(200).max(30_000).optional(),
    headers: z.record(z.string(), z.string()).optional(),
  }),
  z.object({
    kind: z.literal("http"),
    url: z.string().url(),
    secretKey: z.string().min(1).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    timeoutMs: z.number().int().min(200).max(30_000).optional(),
  }),
]);

export const ModelRouterCandidateSchema = z.object({
  modelId: z.string().min(1),
  label: z.string().min(1).max(64).optional(),
  notes: z.string().max(1000).optional(),
  capabilities: ModelCapabilitiesSchema.optional(),
});

export const AgentModelRouterSchema = z.object({
  enabled: z.boolean().default(true),
  broker: ModelRouterBrokerSchema,
  instructions: z.string().max(8000).optional(),
  candidates: z.array(ModelRouterCandidateSchema).min(1).max(20),
  fallbackModelId: z.string().min(1).optional(),
});

export type ModelRouterBroker = z.infer<typeof ModelRouterBrokerSchema>;
export type ModelRouterCandidate = z.infer<typeof ModelRouterCandidateSchema>;
export type AgentModelRouter = z.infer<typeof AgentModelRouterSchema>;

export function matchesWildcardPattern(value: string, pattern: string): boolean {
  if (!pattern.includes("*")) return value === pattern;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  const regex = new RegExp(`^${escaped.replace(/\*/g, ".*")}$`);
  return regex.test(value);
}

/**
 * Evaluates whether a native built-in tool name is permitted under an agent's toolPolicy.
 * - `null` / `undefined`: unrestricted (backward-compatible default for existing agents).
 * - Unknown profile name: fails closed (grants zero tools).
 * - Explicit `deny` always wins over `allow` / `profile`.
 */
export function isToolAllowedByPolicy(
  toolName: string,
  policy: AgentToolPolicy | null | undefined,
): boolean {
  if (policy === null || policy === undefined) return true;

  let allowPatterns: string[] | null = null;
  let denyPatterns: string[] = [];

  if (typeof policy === "string") {
    const trimmed = policy.trim();
    if (!trimmed) return true;
    const preset = TOOL_PROFILE_PRESETS[trimmed];
    allowPatterns = preset ? [...preset] : [];
  } else if (typeof policy === "object") {
    denyPatterns = Array.isArray(policy.deny) ? policy.deny : [];
    const hasProfile = typeof policy.profile === "string" && policy.profile.trim().length > 0;
    const hasAllow = Array.isArray(policy.allow);
    if (hasProfile) {
      const preset = TOOL_PROFILE_PRESETS[policy.profile!.trim()];
      allowPatterns = preset ? [...preset] : [];
      if (hasAllow && preset) {
        allowPatterns = [...new Set([...allowPatterns, ...policy.allow!])];
      }
    } else if (hasAllow) {
      allowPatterns = [...policy.allow!];
    }
  } else {
    // Unknown non-null shape fails closed.
    return false;
  }

  if (denyPatterns.some((pattern) => matchesWildcardPattern(toolName, pattern))) {
    return false;
  }
  if (allowPatterns === null) return true;
  return allowPatterns.some((pattern) => matchesWildcardPattern(toolName, pattern));
}

/**
 * Checks that every tool allowed by `candidatePolicy` is also allowed by `parentPolicy`
 * across the known tool universe `allToolNames`.
 */
export function isToolPolicyWithinParent(
  candidatePolicy: AgentToolPolicy | null | undefined,
  parentPolicy: AgentToolPolicy | null | undefined,
  allToolNames: string[],
): boolean {
  if (parentPolicy === null || parentPolicy === undefined) return true;
  if (candidatePolicy === null || candidatePolicy === undefined) return false;
  for (const toolName of allToolNames) {
    if (isToolAllowedByPolicy(toolName, candidatePolicy) && !isToolAllowedByPolicy(toolName, parentPolicy)) {
      return false;
    }
  }
  return true;
}
