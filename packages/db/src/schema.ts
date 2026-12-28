import { sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex
} from "drizzle-orm/sqlite-core";
import { CHANNEL_KINDS } from "./channel-kinds";
import { AGENT_VISIBILITY, CHANNEL_VISIBILITY } from "./visibility";

export const migrations = sqliteTable("migrations", {
  id: text("id").primaryKey(),
  applied_at: integer("applied_at").notNull()
});

export const agents = sqliteTable("agents", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
  icon: text("icon"),
  description: text("description"),
  agent_role: text("agent_role").notNull().default("STANDARD"),
  model_id: text("model_id").notNull(),
  soul_contents: text("soul_contents").notNull().default(""),
  workspace_path: text("workspace_path").notNull(),
  allow_outside_workspace: integer("allow_outside_workspace")
    .notNull()
    .default(0),
  llm_call_timeout_ms: integer("llm_call_timeout_ms"),
  classic_max_model_steps: integer("classic_max_model_steps"),
  context_session_gap_ms: integer("context_session_gap_ms"),
  emit_audit_events: integer("emit_audit_events").notNull().default(1),
  stream_replies: integer("stream_replies").notNull().default(0),
  llm_style: text("llm_style").notNull().default("DO"),
  openai_compatible_reasoning_effort: text("openai_compatible_reasoning_effort"),
  memory_context_mode: text("memory_context_mode")
    .notNull()
    .default("PER_CHANNEL_CROSS_CHANNEL"),
  mode: text("mode").notNull().default("CLASSIC"),
  visibility: text("visibility").notNull().default(AGENT_VISIBILITY.PUBLIC),
  owner_human_id: text("owner_human_id"),
  desired_state: text("desired_state").notNull().default("RUNNING"),
  runtime_state: text("runtime_state").notNull().default("STOPPED"),
  assigned_runner_id: text("assigned_runner_id"),
  last_heartbeat_at: integer("last_heartbeat_at"),
  created_at: integer("created_at").notNull(),
  updated_at: integer("updated_at").notNull(),
  enabled_skills_json: text("enabled_skills_json").notNull().default("[]"),
  always_preloaded_skills_json: text("always_preloaded_skills_json")
    .notNull()
    .default("[]"),
  additional_skill_roots_json: text("additional_skill_roots_json")
    .notNull()
    .default("[]"),
  allow_owner_human_secrets: integer("allow_owner_human_secrets")
    .notNull()
    .default(0),
  wrapped_config_json: text("wrapped_config_json").notNull().default("{}"),
  tool_policy_json: text("tool_policy_json"),
  shell_env_policy_json: text("shell_env_policy_json"),
  model_router_json: text("model_router_json")
});

export const runnerNodes = sqliteTable("runner_nodes", {
  id: text("id").primaryKey(),
  display_name: text("display_name").notNull(),
  hostname: text("hostname"),
  platform: text("platform"),
  arch: text("arch"),
  version: text("version"),
  metadata_json: text("metadata_json").notNull().default("{}"),
  created_at: integer("created_at").notNull(),
  updated_at: integer("updated_at").notNull(),
  last_seen_at: integer("last_seen_at").notNull()
});


export const federationInstances = sqliteTable("federation_instances", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
  base_url: text("base_url").notNull(),
  outbound_token: text("outbound_token"),
  inbound_token_hash: text("inbound_token_hash"),
  inbound_token_prefix: text("inbound_token_prefix"),
  status: text("status").notNull().default("ACTIVE"),
  metadata_json: text("metadata_json").notNull().default("{}"),
  created_at: integer("created_at").notNull(),
  updated_at: integer("updated_at").notNull(),
  last_seen_at: integer("last_seen_at"),
});

export const federationChannels = sqliteTable(
  "federation_channels",
  {
    local_channel_id: text("local_channel_id").primaryKey(),
    home_instance_id: text("home_instance_id"),
    remote_channel_id: text("remote_channel_id"),
    role: text("role").notNull(),
    sync_cursor: text("sync_cursor"),
    metadata_json: text("metadata_json").notNull().default("{}"),
    created_at: integer("created_at").notNull(),
    updated_at: integer("updated_at").notNull(),
  },
  (table) => ({
    idxFederationChannelsHome: index("idx_federation_channels_home").on(
      table.home_instance_id,
      table.remote_channel_id,
    ),
  }),
);

export const federationChannelSubscribers = sqliteTable(
  "federation_channel_subscribers",
  {
    id: text("id").primaryKey(),
    local_channel_id: text("local_channel_id").notNull(),
    instance_id: text("instance_id").notNull(),
    remote_channel_id: text("remote_channel_id").notNull(),
    status: text("status").notNull().default("ACTIVE"),
    last_push_at: integer("last_push_at"),
    last_ack_at: integer("last_ack_at"),
    last_error: text("last_error"),
    created_at: integer("created_at").notNull(),
    updated_at: integer("updated_at").notNull(),
  },
  (table) => ({
    uidxFederationChannelSubscribers: uniqueIndex(
      "uidx_federation_channel_subscribers",
    ).on(table.local_channel_id, table.instance_id, table.remote_channel_id),
    idxFederationChannelSubscribersChannel: index(
      "idx_federation_channel_subscribers_channel",
    ).on(table.local_channel_id),
  }),
);

export const teams = sqliteTable("teams", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
  description: text("description"),
  created_at: integer("created_at").notNull()
});

export const integrationKeys = sqliteTable(
  "integration_keys",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    agent_name: text("agent_name").notNull(),
    token_hash: text("token_hash").notNull().unique(),
    token_prefix: text("token_prefix").notNull(),
    created_by_human_id: text("created_by_human_id"),
    created_at: integer("created_at").notNull(),
    last_used_at: integer("last_used_at"),
    revoked_at: integer("revoked_at")
  },
  (table) => ({
    idxIntegrationKeysAgentName: index("idx_integration_keys_agent_name").on(
      table.agent_name
    )
  })
);

export const agentInvites = sqliteTable(
  "agent_invites",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    agent_name: text("agent_name").notNull(),
    agent_visibility: text("agent_visibility")
      .notNull()
      .default(AGENT_VISIBILITY.PUBLIC),
    token_hash: text("token_hash").notNull().unique(),
    token_prefix: text("token_prefix").notNull(),
    channel_ids_json: text("channel_ids_json").notNull().default("[]"),
    enabled_skills_json: text("enabled_skills_json").notNull().default("[]"),
    allow_channel_expansion: integer("allow_channel_expansion")
      .notNull()
      .default(0),
    runner_scope_mode: text("runner_scope_mode").notNull().default("SCOPED"),
    wrapped_config_json: text("wrapped_config_json").notNull().default("{}"),
    max_uses: integer("max_uses").notNull().default(1),
    use_count: integer("use_count").notNull().default(0),
    created_by_type: text("created_by_type").notNull().default("HUMAN"),
    created_by_id: text("created_by_id"),
    created_by_human_id: text("created_by_human_id"),
    owner_human_id: text("owner_human_id"),
    created_at: integer("created_at").notNull(),
    expires_at: integer("expires_at"),
    revoked_at: integer("revoked_at"),
    last_redeemed_at: integer("last_redeemed_at"),
  },
  (table) => ({
    idxAgentInvitesAgentName: index("idx_agent_invites_agent_name").on(
      table.agent_name,
    ),
    idxAgentInvitesCreatedAt: index("idx_agent_invites_created_at").on(
      table.created_at,
    ),
  }),
);

export const runnerTokens = sqliteTable(
  "runner_tokens",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    token_hash: text("token_hash").notNull().unique(),
    token_prefix: text("token_prefix").notNull(),
    allowed_agent_name: text("allowed_agent_name"),
    allowed_runner_id: text("allowed_runner_id"),
    allowed_channel_ids_json: text("allowed_channel_ids_json")
      .notNull()
      .default("[]"),
    allow_channel_expansion: integer("allow_channel_expansion")
      .notNull()
      .default(0),
    runner_scope_mode: text("runner_scope_mode").notNull().default("SCOPED"),
    invite_id: text("invite_id"),
    created_by_human_id: text("created_by_human_id"),
    created_at: integer("created_at").notNull(),
    expires_at: integer("expires_at"),
    last_used_at: integer("last_used_at"),
    revoked_at: integer("revoked_at"),
  },
  (table) => ({
    idxRunnerTokensAllowedAgent: index("idx_runner_tokens_allowed_agent").on(
      table.allowed_agent_name,
    ),
    idxRunnerTokensAllowedRunner: index("idx_runner_tokens_allowed_runner").on(
      table.allowed_runner_id,
    ),
  }),
);

export const humans = sqliteTable("humans", {
  id: text("id").primaryKey(),
  username: text("username").notNull().unique(),
  human_role: text("human_role").notNull().default("MEMBER"),
  password_hash: text("password_hash").notNull(),
  must_change_password: integer("must_change_password").notNull().default(1),
  created_at: integer("created_at").notNull(),
  updated_at: integer("updated_at").notNull(),
  invited_by_human_id: text("invited_by_human_id")
});

export const humanIdentities = sqliteTable("human_identities", {
  provider: text("provider").notNull(), subject: text("subject").notNull(),
  human_id: text("human_id").notNull().references(() => humans.id, {onDelete: "cascade"}),
  email: text("email").notNull(), hosted_domain: text("hosted_domain").notNull(),
  created_at: integer("created_at").notNull(), last_login_at: integer("last_login_at").notNull(),
}, table => ({pk: primaryKey({columns: [table.provider, table.subject]}), identityHuman: uniqueIndex("identity_human").on(table.provider, table.human_id)}));
export const humanSessions = sqliteTable("human_sessions", {
  token_hash: text("token_hash").primaryKey(),
  human_id: text("human_id").notNull().references(() => humans.id, {onDelete: "cascade"}),
  username: text("username").notNull(),
  human_role: text("human_role").notNull().default("MEMBER"),
  must_change_password: integer("must_change_password").notNull().default(0),
  google: integer("google").notNull().default(0),
  created_at: integer("created_at").notNull(),
  last_seen_at: integer("last_seen_at").notNull(),
  expires_at: integer("expires_at").notNull(),
}, table => ({
  human: index("idx_human_sessions_human").on(table.human_id),
  expiresAt: index("idx_human_sessions_expires_at").on(table.expires_at),
  lastSeenAt: index("idx_human_sessions_last_seen_at").on(table.last_seen_at),
}));
export const googleAuthSettings = sqliteTable("google_auth_settings", {
  id: integer("id").primaryKey(), enabled: integer("enabled").notNull().default(0),
  allowed_domain: text("allowed_domain").notNull(), team_name: text("team_name").notNull(), updated_at: integer("updated_at").notNull(),
});

export const teamMemberships = sqliteTable(
  "team_memberships",
  {
    team_id: text("team_id").notNull(),
    member_type: text("member_type").notNull(),
    member_id: text("member_id").notNull()
  },
  (table) => ({
    pk: primaryKey({
      columns: [table.team_id, table.member_type, table.member_id]
    })
  })
);

export const channels = sqliteTable("channels", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
  description: text("description"),
  metadata_json: text("metadata_json"),
  visibility: text("visibility").notNull().default(CHANNEL_VISIBILITY.PUBLIC),
  owner_human_id: text("owner_human_id"),
  kind: text("kind").notNull().default(CHANNEL_KINDS.GROUP),
  parent_channel_id: text("parent_channel_id").references((): AnySQLiteColumn => channels.id, { onDelete: "set null" }),
  fork_event_id: text("fork_event_id").references(() => events.id, { onDelete: "set null" }),
  fork_kind: text("fork_kind", { enum: ["fork", "split", "thread"] }),
  thread_ts: text("thread_ts"),
  direct_participant_key: text("direct_participant_key"),
  created_at: integer("created_at").notNull(),
  archived_at: integer("archived_at")
}, (table) => ({
  checkForkKind: check("check_channels_fork_kind", sql`${table.fork_kind} IN ('fork', 'split', 'thread')`),
  idxChannelsParent: index("idx_channels_parent").on(table.parent_channel_id),
  idxChannelsForkEvent: index("idx_channels_fork_event").on(table.fork_event_id),
  uidxChannelsParentThread: uniqueIndex("uidx_channels_parent_thread")
    .on(table.parent_channel_id, table.thread_ts)
    .where(sql`${table.thread_ts} IS NOT NULL`),
  uidxChannelsDirectKey: uniqueIndex("uidx_channels_direct_participant_key")
    .on(table.direct_participant_key)
    .where(sql`${table.direct_participant_key} IS NOT NULL`)
}));

export const channelSubscriptions = sqliteTable(
  "channel_subscriptions",
  {
    channel_id: text("channel_id").notNull(),
    subscriber_type: text("subscriber_type").notNull(),
    subscriber_id: text("subscriber_id").notNull(),
    notify_mode: text("notify_mode"),
  },
  (table) => ({
    pk: primaryKey({
      columns: [table.channel_id, table.subscriber_type, table.subscriber_id]
    })
  })
);

export const notifications = sqliteTable(
  "notifications",
  {
    id: text("id").primaryKey(),
    recipient_type: text("recipient_type").notNull(),
    recipient_id: text("recipient_id").notNull(),
    channel_id: text("channel_id").notNull(),
    event_id: text("event_id").notNull(),
    reason: text("reason").notNull(),
    preview: text("preview"),
    source: text("source"),
    created_at: integer("created_at").notNull(),
    read_at: integer("read_at"),
  },
  (table) => ({
    uidxNotificationsRecipientEvent: uniqueIndex("uidx_notifications_recipient_event").on(
      table.recipient_type,
      table.recipient_id,
      table.event_id,
    ),
    idxNotificationsRecipientUnread: index("idx_notifications_recipient_unread").on(
      table.recipient_type,
      table.recipient_id,
      table.read_at,
      table.created_at,
    ),
    idxNotificationsRecipientChannel: index("idx_notifications_recipient_channel").on(
      table.recipient_type,
      table.recipient_id,
      table.channel_id,
      table.created_at,
    ),
  }),
);

export const channelViewers = sqliteTable(
  "channel_viewers",
  {
    channel_id: text("channel_id").notNull(),
    viewer_type: text("viewer_type").notNull(),
    viewer_id: text("viewer_id").notNull(),
    created_at: integer("created_at").notNull(),
  },
  (table) => ({
    pk: primaryKey({
      columns: [table.channel_id, table.viewer_type, table.viewer_id],
    }),
    idxChannelViewersChannel: index("idx_channel_viewers_channel").on(
      table.channel_id,
      table.viewer_type,
    ),
    idxChannelViewersViewer: index("idx_channel_viewers_viewer").on(
      table.viewer_type,
      table.viewer_id,
    ),
  }),
);

export const channelShareLinks = sqliteTable(
  "channel_share_links",
  {
    id: text("id").primaryKey(),
    token: text("token").notNull().unique(),
    channel_id: text("channel_id").notNull(),
    created_by_human_id: text("created_by_human_id"),
    created_at: integer("created_at").notNull(),
    expires_at: integer("expires_at"),
    revoked_at: integer("revoked_at"),
  },
  (table) => ({
    idxChannelShareLinksChannel: index("idx_channel_share_links_channel").on(
      table.channel_id,
      table.created_at,
    ),
  }),
);

export const conversations = sqliteTable("conversations", {
  id: text("id").primaryKey(),
  kind: text("kind").notNull(),
  human_id: text("human_id").notNull(),
  agent_name: text("agent_name"),
  channel_id: text("channel_id"),
  title: text("title"),
  created_at: integer("created_at").notNull()
});

export const threads = sqliteTable("threads", {
  id: text("id").primaryKey(),
  conversation_id: text("conversation_id").notNull(),
  title: text("title"),
  created_at: integer("created_at").notNull()
});

export const events = sqliteTable(
  "events",
  {
    id: text("id").primaryKey(),
    type: text("type").notNull(),
    payload_json: text("payload_json").notNull(),
    source: text("source").notNull(),
    channel_id: text("channel_id"),
    parent_event_id: text("parent_event_id"),
    deliver_at: integer("deliver_at"),
    status: text("status").notNull().default("PENDING"),
    idempotency_key: text("idempotency_key"),
    created_at: integer("created_at").notNull(),
    fail_count: integer("fail_count").notNull().default(0),
    last_error: text("last_error")
  },
  (table) => ({
    idxEventsDeliverAt: index("idx_events_deliver_at").on(table.status, table.deliver_at),
    idxEventsChannel: index("idx_events_channel").on(table.channel_id, table.created_at),
    idxEventsChannelSourceType: index("idx_events_channel_source_type").on(
      table.channel_id,
      table.source,
      table.type,
      table.created_at,
    ),
    idxEventsLifecycle: index("idx_events_lifecycle").on(table.type, table.source, table.created_at)
      .where(sql`${table.type} IN ('agent.lifecycle.started', 'agent.lifecycle.restarted', 'wrapper.lifecycle.started')`),
    uidxEventsIdempotency: uniqueIndex("uidx_events_idempotency")
      .on(table.idempotency_key)
      .where(sql`${table.idempotency_key} IS NOT NULL`)
  })
);

export const eventReceipts = sqliteTable(
  "event_receipts",
  {
    event_id: text("event_id").notNull(),
    agent_name: text("agent_name").notNull(),
    status: text("status").notNull().default("PENDING"),
    delivered_at: integer("delivered_at"),
    attempt_count: integer("attempt_count").notNull().default(0),
    last_error: text("last_error"),
    retry_at: integer("retry_at"),
    acked_at: integer("acked_at")
  },
  (table) => ({
    pk: primaryKey({ columns: [table.event_id, table.agent_name] }),
    idxEventReceiptsAgentStatus: index("idx_event_receipts_agent_status").on(
      table.agent_name,
      table.status,
      table.delivered_at
    ),
    idxEventReceiptsEventStatus: index("idx_event_receipts_event_status").on(
      table.event_id,
      table.status
    ),
    idxEventReceiptsAgentPending: index("idx_event_receipts_agent_pending")
      .on(table.agent_name, table.retry_at, table.event_id)
      .where(sql`${table.status} = 'PENDING'`)
  })
);

export const recurringSchedules = sqliteTable(
  "recurring_schedules",
  {
    id: text("id").primaryKey(),
    name: text("name"),
    channel_id: text("channel_id").notNull(),
    target_agent_name: text("target_agent_name").notNull(),
    cron_expression: text("cron_expression").notNull(),
    timezone: text("timezone").notNull(),
    text: text("text").notNull(),
    payload_json: text("payload_json").notNull().default("{}"),
    status: text("status").notNull().default("ACTIVE"),
    misfire_policy: text("misfire_policy").notNull().default("FIRE_ONCE"),
    next_fire_at: integer("next_fire_at").notNull(),
    last_occurrence_at: integer("last_occurrence_at"),
    last_error: text("last_error"),
    created_by_type: text("created_by_type").notNull(),
    created_by_id: text("created_by_id"),
    version: integer("version").notNull().default(1),
    created_at: integer("created_at").notNull(),
    updated_at: integer("updated_at").notNull()
  },
  (table) => ({
    idxRecurringSchedulesDue: index("idx_recurring_schedules_due").on(
      table.status,
      table.next_fire_at
    ),
    idxRecurringSchedulesChannel: index("idx_recurring_schedules_channel").on(
      table.channel_id,
      table.created_at
    )
  })
);

export const eventPayloadBlobs = sqliteTable("event_payload_blobs", {
  event_id: text("event_id").primaryKey(),
  storage_path: text("storage_path").notNull(),
  char_length: integer("char_length").notNull(),
  byte_length: integer("byte_length").notNull(),
  sha256: text("sha256").notNull(),
  created_at: integer("created_at").notNull()
});

export const processes = sqliteTable("processes", {
  id: text("id").primaryKey(),
  agent_name: text("agent_name").notNull(),
  channel_id: text("channel_id"),
  cmd: text("cmd").notNull(),
  cwd: text("cwd").notNull(),
  pid: integer("pid"),
  execution_mode: text("execution_mode").notNull().default("ASYNC"),
  state: text("state").notNull(),
  exit_code: integer("exit_code"),
  started_at: integer("started_at").notNull(),
  ended_at: integer("ended_at")
});

export const processOutput = sqliteTable(
  "process_output",
  {
    id: text("id").primaryKey(),
    process_id: text("process_id").notNull(),
    seq: integer("seq").notNull(),
    stream: text("stream").notNull(),
    text: text("text").notNull(),
    ts: integer("ts").notNull()
  },
  (table) => ({
    uidxProcessOutput: uniqueIndex("uidx_process_output").on(table.process_id, table.seq)
  })
);

export const files = sqliteTable("files", {
  id: text("id").primaryKey(),
  storage_path: text("storage_path").notNull(),
  original_name: text("original_name").notNull(),
  mime: text("mime").notNull(),
  size: integer("size").notNull(),
  sha256: text("sha256").notNull(),
  created_by_human_id: text("created_by_human_id"),
  created_by_agent_name: text("created_by_agent_name"),
  created_at: integer("created_at").notNull()
});

export const workspacePublications = sqliteTable(
  "workspace_publications",
  {
    id: text("id").primaryKey(),
    agent_name: text("agent_name").notNull(),
    slug: text("slug").notNull(),
    title: text("title"),
    public_path: text("public_path").notNull(),
    source_path: text("source_path").notNull().default("."),
    enabled: integer("enabled").notNull().default(1),
    auth_type: text("auth_type").notNull().default("PUBLIC"),
    password_hash: text("password_hash"),
    sync_mode: text("sync_mode").notNull().default("SNAPSHOT"),
    active_revision_id: text("active_revision_id"),
    created_by_type: text("created_by_type").notNull(),
    created_by_id: text("created_by_id"),
    created_at: integer("created_at").notNull(),
    updated_at: integer("updated_at").notNull(),
    last_published_at: integer("last_published_at"),
    last_error: text("last_error"),
  },
  (table) => ({
    uidxWorkspacePublicationsAgentSlug: uniqueIndex(
      "uidx_workspace_publications_agent_slug",
    ).on(table.agent_name, table.slug),
    idxWorkspacePublicationsAgent: index("idx_workspace_publications_agent").on(
      table.agent_name,
    ),
    idxWorkspacePublicationsActiveRevision: index(
      "idx_workspace_publications_active_revision",
    ).on(table.active_revision_id),
    uidxWorkspacePublicationsPublicPath: uniqueIndex(
      "uidx_workspace_publications_public_path",
    ).on(table.public_path),
  }),
);

export const workspacePublicationBlobs = sqliteTable(
  "workspace_publication_blobs",
  {
    sha256: text("sha256").primaryKey(),
    storage_path: text("storage_path").notNull(),
    size: integer("size").notNull(),
    created_at: integer("created_at").notNull(),
  },
);

export const workspacePublicationRevisions = sqliteTable(
  "workspace_publication_revisions",
  {
    id: text("id").primaryKey(),
    publication_id: text("publication_id").notNull(),
    manifest_json: text("manifest_json").notNull(),
    file_count: integer("file_count").notNull(),
    total_bytes: integer("total_bytes").notNull(),
    created_by_agent_name: text("created_by_agent_name"),
    created_at: integer("created_at").notNull(),
  },
  (table) => ({
    idxWorkspacePublicationRevisionsPublication: index(
      "idx_workspace_publication_revisions_publication",
    ).on(table.publication_id, table.created_at),
  }),
);

export const secrets = sqliteTable(
  "secrets",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    scope_type: text("scope_type").notNull(),
    scope_id: text("scope_id"),
    ciphertext_b64: text("ciphertext_b64").notNull(),
    created_at: integer("created_at").notNull()
  },
  (table) => ({
    uniqueScopeName: uniqueIndex("secrets_name_scope_type_scope_id_unique").on(
      table.name,
      table.scope_type,
      table.scope_id
    )
  })
);

export const models = sqliteTable("models", {
  id: text("id").primaryKey(),
  provider: text("provider").notNull(),
  model_name: text("model_name").notNull(),
  enabled: integer("enabled").notNull(),
  defaults_json: text("defaults_json").notNull(),
  created_at: integer("created_at").notNull()
});

export const llmModelPrices = sqliteTable(
  "llm_model_prices",
  {
    id: text("id").primaryKey(),
    provider: text("provider").notNull(),
    model_id: text("model_id").notNull(),
    model_name: text("model_name").notNull(),
    currency: text("currency").notNull().default("USD"),
    input_price_per_million: text("input_price_per_million").notNull(),
    output_price_per_million: text("output_price_per_million").notNull(),
    cached_input_price_per_million: text("cached_input_price_per_million"),
    reasoning_price_per_million: text("reasoning_price_per_million"),
    source: text("source").notNull(),
    source_url: text("source_url"),
    effective_at: integer("effective_at").notNull(),
    fetched_at: integer("fetched_at"),
    metadata_json: text("metadata_json").notNull().default("{}"),
    created_at: integer("created_at").notNull()
  },
  (table) => ({
    idxLlmModelPricesLookup: index("idx_llm_model_prices_lookup").on(
      table.provider,
      table.model_id,
      table.effective_at
    ),
    uidxLlmModelPricesEffective: uniqueIndex("uidx_llm_model_prices_effective").on(
      table.provider,
      table.model_id,
      table.effective_at
    )
  })
);

export const llmUsage = sqliteTable(
  "llm_usage",
  {
    id: text("id").primaryKey(),
    created_at: integer("created_at").notNull(),
    channel_id: text("channel_id"),
    agent_name: text("agent_name"),
    provider: text("provider").notNull(),
    model_id: text("model_id").notNull(),
    model_name: text("model_name").notNull(),
    runtime: text("runtime").notNull(),
    purpose: text("purpose").notNull(),
    trigger_event_id: text("trigger_event_id"),
    usage_source: text("usage_source").notNull(),
    input_tokens: integer("input_tokens").notNull().default(0),
    output_tokens: integer("output_tokens").notNull().default(0),
    total_tokens: integer("total_tokens").notNull().default(0),
    reasoning_tokens: integer("reasoning_tokens").notNull().default(0),
    cached_input_tokens: integer("cached_input_tokens").notNull().default(0),
    cost_usd_micros: integer("cost_usd_micros").notNull().default(0),
    price_snapshot_json: text("price_snapshot_json").notNull().default("{}"),
    metadata_json: text("metadata_json").notNull().default("{}")
  },
  (table) => ({
    idxLlmUsageCreatedAt: index("idx_llm_usage_created_at").on(table.created_at),
    idxLlmUsageChannelCreated: index("idx_llm_usage_channel_created").on(
      table.channel_id,
      table.created_at
    ),
    idxLlmUsageAgentCreated: index("idx_llm_usage_agent_created").on(
      table.agent_name,
      table.created_at
    ),
    idxLlmUsageProviderCreated: index("idx_llm_usage_provider_created").on(
      table.provider,
      table.created_at
    )
  })
);

export const channelMemoryRecent = sqliteTable(
  "channel_memory_recent",
  {
    agent_name: text("agent_name").notNull(),
    channel_id: text("channel_id").notNull(),
    summary_text: text("summary_text").notNull().default(""),
    window_start_at: integer("window_start_at").notNull().default(0),
    last_processed_at: integer("last_processed_at").notNull().default(0),
    last_processed_event_id: text("last_processed_event_id"),
    version: integer("version").notNull().default(0),
    created_at: integer("created_at").notNull(),
    updated_at: integer("updated_at").notNull()
  },
  (table) => ({
    pk: primaryKey({ columns: [table.agent_name, table.channel_id] }),
    idxChannelMemoryRecentAgentUpdated: index("idx_channel_memory_recent_agent_updated").on(
      table.agent_name,
      table.updated_at
    )
  })
);

export const channelMemoryFull = sqliteTable(
  "channel_memory_full",
  {
    agent_name: text("agent_name").notNull(),
    channel_id: text("channel_id").notNull(),
    summary_text: text("summary_text").notNull().default(""),
    last_processed_at: integer("last_processed_at").notNull().default(0),
    last_processed_event_id: text("last_processed_event_id"),
    version: integer("version").notNull().default(0),
    created_at: integer("created_at").notNull(),
    updated_at: integer("updated_at").notNull()
  },
  (table) => ({
    pk: primaryKey({ columns: [table.agent_name, table.channel_id] }),
    idxChannelMemoryFullAgentUpdated: index("idx_channel_memory_full_agent_updated").on(
      table.agent_name,
      table.updated_at
    )
  })
);

export const crossChannelMemoryRecent = sqliteTable(
  "cross_channel_memory_recent",
  {
    agent_name: text("agent_name").primaryKey(),
    summary_text: text("summary_text").notNull().default(""),
    window_start_at: integer("window_start_at").notNull().default(0),
    last_processed_at: integer("last_processed_at").notNull().default(0),
    last_processed_event_id: text("last_processed_event_id"),
    input_signature: text("input_signature").notNull().default(""),
    version: integer("version").notNull().default(0),
    created_at: integer("created_at").notNull(),
    updated_at: integer("updated_at").notNull()
  },
  (table) => ({
    idxCrossChannelMemoryRecentUpdated: index("idx_cross_channel_memory_recent_updated").on(
      table.updated_at
    )
  })
);

export const crossChannelMemoryFull = sqliteTable(
  "cross_channel_memory_full",
  {
    agent_name: text("agent_name").primaryKey(),
    summary_text: text("summary_text").notNull().default(""),
    last_processed_at: integer("last_processed_at").notNull().default(0),
    last_processed_event_id: text("last_processed_event_id"),
    input_signature: text("input_signature").notNull().default(""),
    channel_watermarks_json: text("channel_watermarks_json").notNull().default("{}"),
    pending_delta_text: text("pending_delta_text").notNull().default(""),
    pending_watermarks_json: text("pending_watermarks_json").notNull().default("{}"),
    version: integer("version").notNull().default(0),
    created_at: integer("created_at").notNull(),
    updated_at: integer("updated_at").notNull()
  },
  (table) => ({
    idxCrossChannelMemoryFullUpdated: index("idx_cross_channel_memory_full_updated").on(
      table.updated_at
    )
  })
);

export const embedConversations = sqliteTable(
  "embed_conversations",
  {
    id: text("id").primaryKey(),
    channel_id: text("channel_id").notNull().unique(),
    agent_name: text("agent_name").notNull(),
    integration_key_id: text("integration_key_id").notNull(),
    idempotency_key: text("idempotency_key"),
    metadata_json: text("metadata_json"),
    created_at: integer("created_at").notNull(),
    archived_at: integer("archived_at")
  },
  (table) => ({
    uidxEmbedConversationsKeyIdempotency: uniqueIndex(
      "uidx_embed_conversations_key_idempotency"
    )
      .on(table.integration_key_id, table.idempotency_key)
      .where(sql`${table.idempotency_key} IS NOT NULL`)
  })
);

export const marketplaceCatalogs = sqliteTable("marketplace_catalogs", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  url: text("url").notNull().unique(),
  enabled: integer("enabled").notNull().default(1),
  created_by_human_id: text("created_by_human_id"),
  created_at: integer("created_at").notNull(),
  last_synced_at: integer("last_synced_at"),
  last_error: text("last_error"),
});

export const marketplaceListings = sqliteTable("marketplace_listings", {
  id: text("id").primaryKey(),
  agent_name: text("agent_name").notNull().unique(),
  title: text("title").notNull(),
  summary: text("summary").notNull().default(""),
  category: text("category").notNull().default("Community"),
  tags_json: text("tags_json").notNull().default("[]"),
  pricing_model: text("pricing_model").notNull().default("free"),
  price_cents_per_turn: integer("price_cents_per_turn").notNull().default(0),
  monthly_price_cents: integer("monthly_price_cents").notNull().default(0),
  top_up_min_cents: integer("top_up_min_cents").notNull().default(500),
  currency: text("currency").notNull().default("usd"),
  published: integer("published").notNull().default(1),
  created_by_human_id: text("created_by_human_id"),
  created_at: integer("created_at").notNull(),
  updated_at: integer("updated_at").notNull(),
});

export const marketplaceWallets = sqliteTable("marketplace_wallets", {
  id: text("id").primaryKey(),
  buyer_key: text("buyer_key").notNull().unique(),
  buyer_email: text("buyer_email"),
  stripe_customer_id: text("stripe_customer_id"),
  balance_micros: integer("balance_micros").notNull().default(0),
  currency: text("currency").notNull().default("usd"),
  created_at: integer("created_at").notNull(),
  updated_at: integer("updated_at").notNull(),
});

export const marketplaceLedger = sqliteTable(
  "marketplace_ledger",
  {
    id: text("id").primaryKey(),
    wallet_id: text("wallet_id").notNull(),
    kind: text("kind").notNull(),
    amount_micros: integer("amount_micros").notNull(),
    stripe_session_id: text("stripe_session_id"),
    listing_id: text("listing_id"),
    agent_name: text("agent_name"),
    channel_id: text("channel_id"),
    note: text("note"),
    created_at: integer("created_at").notNull(),
  },
  (table) => ({
    uidxStripeSession: uniqueIndex("uidx_marketplace_ledger_stripe_session")
      .on(table.stripe_session_id)
      .where(sql`${table.stripe_session_id} IS NOT NULL`),
    idxWalletCreated: index("idx_marketplace_ledger_wallet_created").on(
      table.wallet_id,
      table.created_at,
    ),
  }),
);

export const marketplaceHires = sqliteTable(
  "marketplace_hires",
  {
    id: text("id").primaryKey(),
    listing_id: text("listing_id").notNull(),
    agent_name: text("agent_name").notNull(),
    buyer_key: text("buyer_key").notNull(),
    buyer_email: text("buyer_email"),
    buyer_instance_url: text("buyer_instance_url"),
    invite_url: text("invite_url").notNull(),
    status: text("status").notNull().default("PENDING_PAYMENT"),
    stripe_checkout_session_id: text("stripe_checkout_session_id"),
    redeemed_runner_id: text("redeemed_runner_id"),
    created_at: integer("created_at").notNull(),
    updated_at: integer("updated_at").notNull(),
  },
  (table) => ({
    idxSession: index("idx_marketplace_hires_session").on(table.stripe_checkout_session_id),
  }),
);

export const humanSidebarFolders = sqliteTable(
  "human_sidebar_folders",
  {
    id: text("id").primaryKey(),
    human_id: text("human_id").notNull(),
    parent_folder_id: text("parent_folder_id"),
    name: text("name").notNull(),
    pinned: integer("pinned").notNull().default(0),
    sort_order: integer("sort_order").notNull().default(0),
    collapsed: integer("collapsed").notNull().default(0),
    created_at: integer("created_at").notNull(),
    updated_at: integer("updated_at").notNull(),
  },
  (table) => ({
    idxHuman: index("idx_human_sidebar_folders_human").on(
      table.human_id,
      table.parent_folder_id,
      table.sort_order,
    ),
  }),
);

export const humanSidebarFolderChannels = sqliteTable(
  "human_sidebar_folder_channels",
  {
    human_id: text("human_id").notNull(),
    channel_id: text("channel_id").notNull(),
    folder_id: text("folder_id").notNull(),
    sort_order: integer("sort_order").notNull().default(0),
    created_at: integer("created_at").notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.human_id, table.channel_id] }),
    idxFolder: index("idx_human_sidebar_folder_channels_folder").on(
      table.human_id,
      table.folder_id,
      table.sort_order,
    ),
  }),
);

export const humanSidebarPreferences = sqliteTable("human_sidebar_preferences", {
  human_id: text("human_id").primaryKey(),
  group_order_json: text("group_order_json")
    .notNull()
    .default('["pinned","recents","folders","direct","channels","shared"]'),
  collapsed_groups_json: text("collapsed_groups_json").notNull().default("{}"),
  pinned_channel_ids_json: text("pinned_channel_ids_json").notNull().default("[]"),
  recent_channel_ids_json: text("recent_channel_ids_json").notNull().default("[]"),
  updated_at: integer("updated_at").notNull(),
});

export const instanceBrandingSettings = sqliteTable("instance_branding_settings", {
  id: integer("id").primaryKey(),
  app_name: text("app_name").notNull().default("OrgOps"),
  subtitle: text("subtitle").notNull().default("User workspace"),
  primary_color: text("primary_color").notNull().default("#2563eb"),
  accent_color: text("accent_color").notNull().default("#0ea5e9"),
  topbar_bg_color: text("topbar_bg_color").notNull().default(""),
  topbar_text_color: text("topbar_text_color").notNull().default(""),
  sidebar_bg_color: text("sidebar_bg_color").notNull().default(""),
  icon_url: text("icon_url").notNull().default(""),
  icon_data_url: text("icon_data_url").notNull().default(""),
  updated_at: integer("updated_at").notNull(),
});

export const errorEscalationSettings = sqliteTable("error_escalation_settings", {
  id: integer("id").primaryKey(),
  enabled: integer("enabled").notNull().default(0),
  target_agent_name: text("target_agent_name").notNull().default("system"),
  target_channel_id: text("target_channel_id"),
  escalate_turn_failed: integer("escalate_turn_failed").notNull().default(1),
  escalate_deadlettered: integer("escalate_deadlettered").notNull().default(1),
  cooldown_ms: integer("cooldown_ms").notNull().default(300000),
  updated_at: integer("updated_at").notNull(),
});

export const schema = {
  migrations,
  agents,
  runnerNodes,
  federationInstances,
  federationChannels,
  federationChannelSubscribers,
  teams,
  humans,
  humanIdentities,
  humanSessions,
  humanSidebarFolders,
  humanSidebarFolderChannels,
  humanSidebarPreferences,
  instanceBrandingSettings,
  errorEscalationSettings,
  googleAuthSettings,
  integrationKeys,
  agentInvites,
  runnerTokens,
  teamMemberships,
  channels,
  channelSubscriptions,
  notifications,
  channelViewers,
  channelShareLinks,
  conversations,
  threads,
  events,
  eventReceipts,
  recurringSchedules,
  eventPayloadBlobs,
  processes,
  processOutput,
  files,
  workspacePublications,
  workspacePublicationBlobs,
  workspacePublicationRevisions,
  secrets,
  models,
  llmModelPrices,
  llmUsage,
  channelMemoryRecent,
  channelMemoryFull,
  crossChannelMemoryRecent,
  crossChannelMemoryFull,
  embedConversations,
  marketplaceCatalogs,
  marketplaceListings,
  marketplaceWallets,
  marketplaceLedger,
  marketplaceHires,
};
