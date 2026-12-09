export type Agent = {
  id?: string;
  name: string;
  agentRole?: "STANDARD" | "SYSTEM";
  runtimeState: string;
  desiredState: string;
  modelId?: string;
  soulContents?: string;
  enabledSkills?: string[];
  alwaysPreloadedSkills?: string[];
  workspacePath?: string;
  allowOutsideWorkspace?: boolean;
  llmCallTimeoutMs?: number | null;
  classicMaxModelSteps?: number | null;
  contextSessionGapMs?: number | null;
  emitAuditEvents?: boolean;
  /** DO = tools / low reasoning; THINK = reasoning (may disable tools on some OpenAI chat models). */
  llmStyle?: "DO" | "THINK";
  openaiCompatibleReasoningEffort?: "minimal" | "low" | "medium" | "high" | null;
  memoryContextMode?:
    | "PER_CHANNEL_CROSS_CHANNEL"
    | "FULL_CHANNEL_EVENTS"
    | "OFF";
  mode?: "CLASSIC" | "RLM_REPL" | "WRAPPED";
  wrappedConfig?: Record<string, unknown>;
  toolPolicy?:
    | string
    | { profile?: string; allow?: string[]; deny?: string[] }
    | null;
  shellEnvPolicy?: {
    allowedKeys?: string[];
    deniedKeys?: string[];
    inheritProcessEnv?: boolean;
  } | null;
  modelRouter?: {
    enabled?: boolean;
    broker:
      | { kind: "llm"; modelId: string; timeoutMs?: number }
      | {
          kind: "system-one";
          model: string;
          baseUrl?: string;
          secretKey?: string;
          minConfidence?: number;
          timeoutMs?: number;
        }
      | {
          kind: "http";
          url: string;
          secretKey?: string;
          timeoutMs?: number;
        };
    instructions?: string;
    candidates: Array<{ modelId: string; label?: string; notes?: string }>;
    fallbackModelId?: string;
  } | null;
  visibility?: "PUBLIC" | "PRIVATE";
  ownerHumanId?: string | null;
  assignedRunnerId?: string | null;
};

export type RunnerNode = {
  id: string;
  displayName: string;
  hostname?: string;
  platform?: string;
  arch?: string;
  version?: string;
  metadata?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
  lastSeenAt: number;
  online: boolean;
};

export type RunnerSetupConfig = {
  runnerToken: string;
  runnerApiUrl?: string;
};

export type RunnerInviteConfig = {
  ok: boolean;
  invite: {
    name: string;
    runnerId: string;
    tokenPrefix: string;
    expiresAt: number;
    inviteUrl: string;
  };
  bootstrap: {
    apiBaseUrl: string;
    runnerNameHint?: string;
  };
};

export type AgentWorkspaceEntry = {
  name: string;
  path: string;
  kind: "directory" | "file";
  extension?: string;
  size?: number | null;
  modifiedAt?: number | null;
  isTextFile?: boolean;
};

export type AgentWorkspaceListResponse = {
  workspacePath: string;
  path: string;
  entries: AgentWorkspaceEntry[];
};

export type AgentWorkspaceFileResponse = {
  path: string;
  name: string;
  size: number;
  modifiedAt: number;
  content: string;
};

export type WorkspacePublication = {
  id: string;
  agentName: string;
  slug: string;
  title?: string | null;
  publicPath: string;
  sourcePath: string;
  enabled: boolean;
  authType: "PUBLIC" | "PASSWORD";
  hasPassword?: boolean;
  syncMode: "SNAPSHOT" | "DIRECT_LOCAL";
  activeRevisionId?: string | null;
  createdAt: number;
  updatedAt: number;
  lastPublishedAt?: number | null;
  lastError?: string | null;
  publicUrl: string;
};

export type EventRow = {
  id: string;
  type: string;
  source: string;
  createdAt?: number;
  deliverAt?: number;
  channelId?: string;
  payload?: unknown;
  status?: string;
  failCount?: number;
  lastError?: string;
};

export type SkillMeta = {
  name: string;
  description: string;
  license?: string;
  metadata?: Record<string, unknown>;
  path: string;
};

export type EventTypeInfo = {
  type: string;
  description: string;
  source: string;
  payloadExample?: unknown;
};

export type Conversation = {
  id: string;
  kind: string;
  human_id: string;
  agent_name?: string;
  channel_id?: string;
  title?: string;
};

export type Thread = {
  id: string;
  conversation_id: string;
  title?: string;
};

export type Channel = {
  id: string;
  name: string;
  description?: string;
  metadata?: Record<string, unknown> | null;
  visibility?: "PUBLIC" | "PRIVATE";
  ownerHumanId?: string | null;
  kind?: string;
  directParticipantKey?: string;
  participants?: ChannelParticipant[];
};

export type ChannelParticipant = {
  subscriberType: string;
  subscriberId: string;
};

export type FederationInstance = {
  id: string;
  name: string;
  baseUrl: string;
  inboundTokenPrefix?: string | null;
  inboundToken?: string;
  hasOutboundToken?: boolean;
  status?: string;
  createdAt: number;
  updatedAt: number;
  lastSeenAt?: number | null;
};

export type FederationChannelLink = {
  localChannelId: string;
  localChannelName?: string | null;
  homeInstanceId?: string | null;
  remoteChannelId?: string | null;
  role: "LOCAL_HOME" | "REMOTE_PROJECTION" | string;
  syncCursor?: string | null;
  subscriberCount?: number;
  lastPushAt?: number | null;
  lastAckAt?: number | null;
  lastError?: string | null;
  createdAt: number;
  updatedAt: number;
};

export type Team = {
  id: string;
  name: string;
  description?: string;
};

export type Human = {
  id: string;
  username: string;
  humanRole: "OWNER" | "ADMIN" | "MEMBER";
  mustChangePassword: boolean;
  createdAt: number;
  updatedAt: number;
};

export type AuthMe = {
  id?: string | null;
  username?: string | null;
  mustChangePassword?: boolean;
  humanRole?: "OWNER" | "ADMIN" | "MEMBER";
};

export type TeamMember = {
  memberType: string;
  memberId: string;
};

export type ProcessRow = {
  id: string;
  agent_name: string;
  channel_id?: string;
  cmd: string;
  cwd?: string;
  pid?: number;
  execution_mode?: "SYNC" | "ASYNC" | string;
  state: string;
  exit_code?: number;
  started_at: number;
  ended_at?: number;
  output_count?: number;
  last_output_at?: number;
};

export type ProcessOutputRow = {
  id?: string;
  process_id?: string;
  seq: number;
  stream: "STDOUT" | "STDERR" | string;
  text: string;
  ts?: number;
};

export type SecretRow = {
  id: string;
  name: string;
  scope_type: "public" | "team" | "private" | "package" | "app" | string;
  scope_id?: string | null;
  created_at: number;
};

export type IntegrationKey = {
  id: string;
  name: string;
  agentName: string;
  tokenPrefix: string;
  createdByHumanId?: string | null;
  createdAt: number;
  lastUsedAt?: number | null;
  revokedAt?: number | null;
  token?: string;
};

export type AgentInvite = {
  id: string;
  name: string;
  agentName: string;
  visibility?: "PUBLIC" | "PRIVATE";
  runnerScopeMode?: "SCOPED" | "GLOBAL";
  allowChannelExpansion?: boolean;
  tokenPrefix: string;
  channelIds: string[];
  maxUses: number;
  useCount: number;
  createdByType?: "HUMAN" | "AGENT";
  createdById?: string;
  createdByHumanId?: string | null;
  ownerHumanId?: string | null;
  createdAt: number;
  expiresAt?: number | null;
  revokedAt?: number | null;
  lastRedeemedAt?: number | null;
  inviteLink?: string;
};

export type SubscriptionProvider =
  | "openai_chatgpt"
  | "anthropic_credits"
  | "anthropic_claude_code"
  | "google_gemini_credits";

export type ProviderSubscription = {
  id: string;
  provider: SubscriptionProvider;
  label: string;
  scopeType: "public" | "team" | "human" | "private";
  scopeId?: string | null;
  accountId?: string | null;
  accountEmail?: string | null;
  status: "ACTIVE" | "NEEDS_REAUTH" | "RATE_LIMITED" | "ERROR";
  expiresAt?: number | null;
  lastError?: string | null;
  lastVerifiedAt?: number | null;
  syncedModels: string[];
  createdByHumanId?: string | null;
  createdAt: number;
  updatedAt: number;
};

export type SubscriptionGuides = {
  canUseLocalCallback: boolean;
  instanceOrigin: string;
  onlineRunnerCount: number;
  providers: Record<string, Record<string, unknown>>;
};

export type ModelOption = {
  id: string;
  provider: string;
  name: string;
};

export type Screen =
  | "dashboard"
  | "agents"
  | "runners"
  | "teams"
  | "channels"
  | "federation"
  | "chat"
  | "events"
  | "billing"
  | "processes"
  | "schedules"
  | "skills"
  | "subscriptions"
  | "secrets"
  | "api-keys"
  | "agent-invites"
  | "humans"
  | "profile";
