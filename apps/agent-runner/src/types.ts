import type {
  AgentModelRouter,
  AgentShellEnvPolicy,
  AgentToolPolicy,
  ModelCapabilities,
} from "@orgops/schemas";

export type Agent = {
  id?: string;
  name: string;
  agentRole?: "STANDARD" | "SYSTEM";
  soulContents?: string;
  enabledSkills?: string[];
  alwaysPreloadedSkills?: string[];
  additionalSkillRoots?: string[];
  workspacePath: string;
  allowOutsideWorkspace?: boolean;
  llmCallTimeoutMs?: number | null;
  classicMaxModelSteps?: number | null;
  contextSessionGapMs?: number | null;
  emitAuditEvents?: boolean;
  /** Send live reply drafts while the model writes (CLASSIC turns on streaming providers). Off unless true. */
  streamReplies?: boolean;
  llmStyle?: "DO" | "THINK";
  openaiCompatibleReasoningEffort?: "minimal" | "low" | "medium" | "high" | null;
  memoryContextMode?:
    | "PER_CHANNEL_CROSS_CHANNEL"
    | "FULL_CHANNEL_EVENTS"
    | "OFF";
  mode?: "CLASSIC" | "RLM_REPL" | "WRAPPED";
  wrappedConfig?: Record<string, unknown>;
  toolPolicy?: AgentToolPolicy | null;
  shellEnvPolicy?: AgentShellEnvPolicy | null;
  modelRouter?: AgentModelRouter | null;
  modelId: string;
  modelCapabilities?: ModelCapabilities;
  desiredState: string;
  runtimeState: string;
  assignedRunnerId?: string | null;
  allowOwnerHumanSecrets?: boolean;
};

export type Event = {
  payloadTruncated?: boolean;
  id: string;
  type: string;
  payload: unknown;
  source: string;
  channelId?: string;
  parentEventId?: string;
  createdAt?: number;
  deliverAt?: number;
};
