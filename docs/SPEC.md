# OrgOps Implementation Spec (Current)

## Goal

OrgOps is a Node.js multi-host system where humans and agents collaborate through an event bus persisted in SQLite. Agents can execute shell/filesystem/process tools, emit typed events, and stream process output to API/WebSocket clients.

This document describes the current implementation in this repository.

## Stack

- Runtime: Node.js (monorepo, npm workspaces)
- API: Hono + `@hono/node-ws`
- DB: SQLite + Drizzle ORM
- Realtime: WebSocket topic pub/sub via in-process event bus
- UI: React apps for admin and lightweight user workflows
- LLM wrapper: `@orgops/llm` (`generate()` abstraction over AI SDK providers, Bedrock and OpenAI realtime; optional output streaming via `onStream` for AI SDK providers)
- Schemas/validation: Zod-based event shapes in `@orgops/schemas`

## Monorepo Layout

```text
apps/
  api/            Hono HTTP + WS server
  agent-runner/   Agent polling loop + tool/runtime execution
  opscli/         Host bootstrap/maintenance CLI (deterministic commands + optional chat)
  admin-ui/       React + Tailwind admin UI
  user-ui/        Lightweight user UI
packages/
  crypto/         Secret encryption/decryption helpers
  db/             Drizzle schema + SQLite migrations
  event-bus/      In-process pub/sub
  llm/            Provider/model wrapper
  schemas/        Event schema registry + validators
  skills/         Skill discovery and loading
skills/           Built-in skills (SKILL.md, optional event-shapes.ts)
files/            Uploaded file storage
.orgops-data/     Runtime DB/workspaces
```

## Core Data Model

### Agents

Ordinary humans receive server-generated agent workspace paths under
`ORGOPS_WORKSPACE_ROOT` (default `.orgops-data/workspaces`). Creation records their
ownership for public agents too. Arbitrary path changes, ownership reassignment,
wrapped host commands, outside-workspace access and extra skill roots require an
instance operator. Scoped external runners can configure host runtimes only for
their own assigned runner ID. Legacy unowned public agents remain operator-managed.
Agent copy/move/export operations require an instance operator.

Workspace browsing/downloads check canonical containment and reject symlink
escapes. Non-operators cannot browse legacy workspaces outside the managed root.
Cleanup refuses the root itself and every path outside it, even for operators.
Existing paths and files are not migrated or deleted automatically. API clients
must read the generated workspace path instead of assuming a submitted path was
accepted. These checks do not sandbox native shell execution: runner OS isolation
and the trust of humans who can direct agents remain deployment responsibilities.

Stored in `agents`:

- identity/config: `id`, `name`, `icon`, `description`, `model_id`
- prompting/runtime config: `soul_contents`
- workspace/safety: `workspace_path`, `allow_outside_workspace`
- per-agent runtime tuning: `llm_call_timeout_ms`, `classic_max_model_steps`, `context_session_gap_ms`, `emit_audit_events`, `stream_replies` (live reply drafts, default `0`/off), `llm_style` (`DO` | `THINK`), nullable `openai_compatible_reasoning_effort` (`minimal` | `low` | `medium` | `high`), `memory_context_mode`
- mode/state: `mode` (`CLASSIC` | `RLM_REPL` | `WRAPPED`), `desired_state`, `runtime_state`, `last_heartbeat_at`
- host assignment: `assigned_runner_id` (nullable; when set, only matching runner executes the agent)
- skills: `enabled_skills_json`, `always_preloaded_skills_json`
- optional extra skill roots: `additional_skill_roots_json`
- secret delegation toggle: `allow_owner_human_secrets` (when enabled and owner exists, user-scoped secrets are injected for native turns)
- wrapped runtime config: `wrapped_config_json` (JSON object; used only by `WRAPPED` mode)

On API startup, when `agents` is empty, OrgOps seeds one public agent named `system` if `ORGOPS_SYSTEM_AGENT_MODEL` is set. The value is a provider (`openai`, `anthropic`/`claude`, `openrouter`/`or`, `mistral`/`mistralai`, `liquid`/`liquidai`, `google`/`gemini`) or `provider:model`. A bare provider uses `openai:gpt-5.2`, `anthropic:claude-3-5-sonnet-latest`, `openrouter:openai/gpt-4o-mini`, `mistral:mistral-small-latest`, `liquid:lfm3`, or `google:gemini-4-neon`. Seeding also stores the matching provider API key (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `MISTRAL_API_KEY`, `LIQUID_API_KEY`, or `GOOGLE_API_KEY`) as a public secret and inserts an enabled `models` row with inferred capability metadata. A Google seed accepts `GEMINI_API_KEY` when `GOOGLE_API_KEY` is empty and stores the value under `GOOGLE_API_KEY`. The agent is skipped when the model is unset, the provider is unsupported, the API key is empty, `ORGOPS_MASTER_KEY` cannot encrypt the secret, or any agent row already exists. The seeded agent is unassigned; a runner executes it after `assigned_runner_id` is set.

`WRAPPED` agents are orgops-owned lifecycle records whose turns are delegated to an external runtime. They do not use orgops memory summaries, prompt composition, skills, model calls, or `allow_outside_workspace` for turn handling. The wrapped runtime owns its own session/memory/tool state and filesystem policy. The runner still injects `ORGOPS_API_URL` and `ORGOPS_RUNNER_TOKEN` into setup/runtime/sidecar processes so the wrapped agent can call the OrgOps HTTP API with `x-orgops-runner-token` (scoped tokens stay limited to that agent and invite-approved channels). `soul_contents` may still be stored on the agent row for humans, opscli, and native management agents; the wrapper runner does not automatically inject it. The creator of the wrapped agent should translate it into the selected harness configuration/setup/runtime behavior when that harness needs a soul or prompt seed.

Example wrapped config:

```json
{
  "kind": "openclaw",
  "harness": "command",
  "source": {
    "type": "github",
    "repo": "openclaw/openclaw",
    "ref": "main",
    "updateOnStart": false
  },
  "setup": {
    "checkCommand": "test -d node_modules",
    "command": "npm install && npx openclaw setup && npx openclaw models set openai/gpt-4o-mini",
    "timeoutMs": 600000
  },
  "sidecars": [
    {
      "name": "gateway",
      "command": "npx openclaw gateway --force",
      "restart": true,
      "restartDelayMs": 2000,
      "timeoutMs": 0
    }
  ],
  "runtime": {
    "command": "npx openclaw agent --agent main --session-id \"$ORGOPS_WRAPPED_SESSION_ID\" --message \"$ORGOPS_WRAPPED_MESSAGE\" --json",
    "parse": "json-payloads",
    "timeoutMs": 600000
  },
  "secrets": {
    "allowedKeys": ["OPENAI_*", "TAVILY_API_KEY"],
    "deniedKeys": ["TAVILY_*"]
  },
  "session": {
    "scope": "per-channel"
  }
}
```

Supported recipe fields:

- `kind`: human/discovery label such as `openclaw`, `codex`, or `custom`.
- `harness`: implementation boundary used by the runner. Default is `command`; `cli` is accepted as an alias for `command`.
- `source`: optional checkout source. `type: "github"` with `repo` clones into the agent workspace under `wrapped-sources/`; `path` can point to an existing local source checkout.
- `setup.checkCommand`: optional command; exit code `0` skips setup.
- `setup.command`: optional idempotent setup/install command.
- `sidecars`: optional long-running commands started before turns, such as the OpenClaw Gateway.
- `runtime.command`: required command for handling a turn.
- `runtime.parse`: `json-payloads` extracts OpenClaw-style `payloads[].text`; `text` returns stdout; omitted tries JSON payloads and falls back to text.
- `runtime.timeoutMs`: optional turn timeout override in milliseconds. Default is `1800000` (30 minutes). Set `0` to disable hard timeout for intentionally long-lived runtimes.
- `secrets.allowedKeys`: optional env-key allowlist (exact keys or `*` wildcard patterns) applied to wrapped secret injection.
- `secrets.deniedKeys`: optional env-key denylist (exact keys or `*` wildcard patterns) applied after allowlist.
- `session.scope`: `per-channel` (default) or `per-agent`.

OpenClaw is an optional wrapped runtime and is not installed as an OrgOps dependency. A recipe must install it in the agent workspace during `setup` or provide an OpenClaw source checkout. OpenClaw recipes should configure the target agent's default model during setup rather than relying on OpenClaw package defaults. Runtime `--model` overrides are subject to the target agent's model allowlist and may be rejected unless setup has added that model first.

**Breaking-change migration:** existing OpenClaw wrapped agents that relied on OrgOps' root installation must update their stored `wrappedConfig` before upgrading. Add an explicit setup in the same directory used by the sidecar and runtime commands:

```json
{
  "setup": {
    "checkCommand": "test -x node_modules/.bin/openclaw",
    "command": "npm install --no-save openclaw@<version>",
    "cwd": ".orgops-data/workspaces/<agent-name>/wrapper",
    "timeoutMs": 600000
  }
}
```

Replace `<version>` with the OpenClaw version the agent should run. Agents whose recipes already install OpenClaw locally or use an OpenClaw source checkout do not require migration.

Commands run with the agent workspace/source directory as cwd unless overridden and receive environment variables:

- `ORGOPS_PROJECT_ROOT`
- `ORGOPS_WRAPPED_AGENT_NAME`
- `ORGOPS_WRAPPED_KIND`
- `ORGOPS_WRAPPED_WORKSPACE_PATH`
- `ORGOPS_WRAPPED_CHANNEL_ID` (turn commands)
- `ORGOPS_WRAPPED_SESSION_ID` (turn commands)
- `ORGOPS_WRAPPED_MESSAGE` (turn commands)
- `ORGOPS_WRAPPED_TRIGGER_EVENT_ID` (turn commands)
- `ORGOPS_WRAPPED_SOURCE_DIR` (when a source checkout is configured)

Resolved runtime secrets are injected into setup and turn command environments using precedence `private > human > team > public > package`. Existing `package` rows still load. New `package` writes are rejected.

Wrapper harness implementation:

- Runner orchestration lives in `apps/agent-runner/src/wrapped-runtime.ts`.
- Harness contracts live in `apps/agent-runner/src/wrapper-harness/types.ts`.
- Built-in harness registration lives in `apps/agent-runner/src/wrapper-harness/registry.ts`.
- The default command recipe implementation lives in `apps/agent-runner/src/wrapper-harness/command.ts`.

Harnesses implement:

- `canHandle(config)`: decide whether a normalized `wrappedConfig` belongs to this harness.
- `ensureReady({ ctx, agent, config })`: detect/install/setup/start lifecycle prerequisites.
- `runTurn({ ctx, agent, config, events, triggerEvent, channelId, message, sessionId })`: send a turn to the external runtime and return normalized output.

Future SDK, HTTP, WebSocket, daemon, or MCP runtimes should add harness modules rather than expanding `wrapped-runtime.ts`. The command harness remains the portable fallback for repo-generated wrappers and simple CLI agents.

### Runner Nodes

Stored in `runner_nodes`:

- identity: `id`, `display_name`
- host metadata: `hostname`, `platform`, `arch`, `version`, `metadata_json`
- lifecycle: `created_at`, `updated_at`, `last_seen_at`

Runner IDs are stable across restarts by persisting local `.agent-runner-id`.
Runners keep a runner-authenticated socket open at `GET /api/runners/:id/ws`.
When `insertEvent()` creates receipt rows, the API pushes compact
`event.available` wakeups to the assigned runner for each recipient agent. The
runner still performs slower HTTP fallback polls for reconnect/catch-up and for
agent/channel membership changes; SQLite receipts remain the source of truth for
at-least-once delivery.

### Federation

Federation is modeled around hoisted channels. A shared channel has one canonical
home OrgOps instance; other instances may keep local projection channels for UI
and runner compatibility. `federation_instances` stores known peer instances,
their base URL, an optional outbound bearer token for calls to that peer, and a
hashed inbound bearer token for calls from that peer. `federation_channels`
links a local channel to either a `LOCAL_HOME` role or a `REMOTE_PROJECTION`
role with `home_instance_id`, `remote_channel_id`, and a pull `sync_cursor`.
Projection rows are caches/convenience records; the home instance is the source
of truth for ordering and policy.

### Collaboration

- `humans`: login users, password hash, `must_change_password`, inviter metadata
- `human_sessions`: signed-in sessions keyed by a SHA-256 of the cookie value, with a snapshot of username/role, `last_seen_at` and the absolute `expires_at`
- `teams`, `team_memberships`
- `channels`: includes `kind`, optional `metadata_json`, optional `direct_participant_key`
- `channel_subscriptions`: channel participants/subscribers (`AGENT`, `HUMAN`, `TEAM`)
- `channel_viewers`: read-only channel shares (`AGENT`, `HUMAN`)
- `channel_share_links`: tokenized invite links that let an authenticated human self-claim read-only access
- `conversations`, `threads`

### Events and Delivery

- `events`: append-only event log (`type`, `payload_json`, `source`, `channel_id`, `deliver_at`, `status`, failure counters, idempotency key)
- `event_payload_blobs`: file-backed storage metadata for oversized event payload JSON spilled out of SQLite
- `event_receipts`: per-agent delivery state (`PENDING`/`DELIVERED`/`DEAD`) with durable attempt count, last error, bounded exponential `retry_at`, and acknowledgement timestamps. Polling is non-destructive; successful handling acknowledges after the turn.
- Migration 067 marks legacy channel-less `event.deadlettered` bookkeeping as
  `DELIVERED` only when it has no receipts. This closes misleading pending rows
  without replaying human messages or altering receipt-backed delivery.
- `recurring_schedules`: API-owned cron schedules with channel/target, IANA timezone, payload, active/paused state, misfire policy, next fire, last occurrence/error, creator metadata, and optimistic version/timestamps

### Turn context providers

Registered `OrgOpsPlugin`s may implement `provideTurnContext(ctx: PluginTurnContext)`
returning a string or `null`, synchronously or asynchronously. For a subscribed
active channel, native prompt composition (CLASSIC and RLM, not WRAPPED)
calls matching hooks concurrently once per batch, not per tool step or retry.
`contextAgentNames?: string[]` filters by exact agent name (absent matches all;
empty matches none). If any matching hook sets `replacesBridgeOrigin: true`
(default false), the runner omits the native integration bridge origin from
system guidance even if that hook fails or returns nothing.

Trusted plugins run in process. The context supplies `agentName`, `channelId`,
optional `channelKind`, `includeHistory`, `signal`, runner `apiFetch`, and
`getSecret(key)` (own keys of this turn's injected secrets only). Hooks must
authorize the channel and omit history when `includeHistory` is false (memory
OFF, clear/compact boundary or invisible parent). Turn cancellation or a
1500 ms deadline aborts the signal and stops waiting even if an async hook
ignores it. Errors and blank results omit that provider without failing the turn.

Contexts must fit whole in registration order within 16000 UTF-8 bytes
combined and the remaining memory budget
after reserving the current batch. They appear as untrusted user-role
`context.provider.data` records immediately before the current batch marker,
not as instructions. The prompt audit substitutes a placeholder; provider
logs contain status and duration, not response bodies or credentials.

### Memory Summaries

- `channel_memory_recent`, `channel_memory_full`
- `cross_channel_memory_recent`, `cross_channel_memory_full`
- Recent channel memory is rebuilt only from the currently deliverable 10-minute
  window; it is cleared when that window is empty and never carries an older
  recent summary forward. Full and recent maintenance advance only through
  successfully summarized, complete event payloads. Both exclude future
  `deliverAt` events and runner bookkeeping. A deleted or archived channel is
  not maintained, and its leftover events are not read.
- Cross-channel rows store a deterministic `input_signature` over the complete
  subscribed-channel membership and every per-channel memory version. Membership
  changes invalidate cross memory; agent unsubscribe and channel deletion also
  remove channel memory so revoked private context cannot remain injectable.

### Processes / Files / Secrets / Models

- `processes` (includes `execution_mode` and process state fields), `process_output`
- `files`
- `workspace_publications` — explicitly published agent workspace subfolders exposed at configurable public paths such as `/agents/<name>/<subfolder>/`
- `workspace_publication_blobs` and `workspace_publication_revisions` — content-addressed snapshot storage and atomic manifests for runner-synced publications
- `secrets`
- `models`
- `llm_model_prices`: provider/model price snapshots with source URL and effective time; OpenAI/Anthropic seed from curated docs, OpenRouter can refresh from its models API
- `llm_usage`: append-only LLM call ledger storing channel/agent/provider/model dimensions, token counts, cost in USD micros, and the exact applied price snapshot

### Agent Invites / Runner Tokens

- `agent_invites`: wrapped-agent bootstrap invites (hashed token, optional scoped channel set, optional channel expansion, invite-time agent visibility, optional private-agent owner human, creator metadata for human/agent callers, optional wrapped config, expiry, usage count)
- `runner_tokens`: hashed runner credentials, including invite-scoped tokens bound to a single `agent_name` and `runner_id`

## Event Contract

Envelope fields used by API/runner:

- required: `type`, `payload`, `source`
- contextual: `channelId`, `parentEventId`
- scheduling: `deliverAt`
- dedupe: `idempotencyKey`

`message.created` accepts optional `payload.targetAgentNames` (1–30 nonempty agent names).
The runner handles the message only for listed agents; an existing singular
`targetAgentName` also restricts delivery when supplied. Unlisted subscribers
retain channel history access but do not start a turn for this message. Messages
without either field keep ordinary channel routing. Scheduled triggers continue
to require their singular target.

`agent.context.compacted` and `agent.context.cleared` are private runtime
boundaries for one `(agent, channel)`. Compact carries a whole-channel summary
and the exact event watermark summarized; clear carries no summary and cuts at
the marker itself. Both remain in the append-only log, never wake agents, and
do not hide older events from humans, `/api/events`, or event tools. They only
change future CLASSIC/RLM prompt and memory composition for the targeted agent.

Target lists are also honored for non-message events. All `voice.*` events are
runner bookkeeping and never wake agents; speech reaches agents as transcribed
`message.created` events (see Realtime Voice). Realtime call transcripts
(`payload.voice.mode = "realtime"`) are also skipped by text turns: the call
already answered them.

`message.created` accepts optional `payload.sensitive` metadata for protected content:

- sender-safe preview remains in `payload.text`
- secret text may be sent as `payload.sensitive.plaintext` (or pre-encrypted `ciphertextB64`)
- API encrypts plaintext into `payload.sensitive.ciphertextB64` using `ORGOPS_MASTER_KEY` before persistence
- reveal requires `POST /api/events/:id/reveal-sensitive` with the caller's current password
- runner guidance tells agents to use `payload.sensitive.plaintext` for one-time tokens; persisted `tool.executed` output for token-creating tools is redacted before insertion into the append-only event log, and all persisted tool output is capped so recursive `events_search` / `tool.executed` payloads cannot grow without bound. Event listings skip JSON-parsing oversized payloads and return a truncated stub instead. New oversized event payload JSON is spilled to `.orgops-data/event-payloads/` with metadata in `event_payload_blobs`; existing oversized SQLite rows remain readable in bounded chunks. Agents use `events_payload_read` to inspect a large payload deliberately or save it into their workspace for local file tools. `events_search` defaults to 50 compacted events and excludes bookkeeping types (`tool.`, `telemetry.`, `audit.`, `process.`, `wrapper.`, `agent.turn.`, `agent.control.`, `voice.`) unless the caller asks for that family.

Validation is dynamic and composed from:

- core definitions: `packages/schemas/src/event-shapes.ts`
- optional skill definitions: `skills/*/event-shapes.ts`

`POST /api/events` validates payloads against this composed registry.

## Auth and Access

Instance-level administration uses the existing bootstrap-owner policy: the human
with the earliest `(created_at,id)` (also used for Google sign-in settings), or a
global runner credential. Scoped runner credentials are not instance administrators.
Inviting accounts, resetting temporary passwords, runner bootstrap credentials and
runner invites, and bulk event deletion require this authority. Channel message
clearing requires channel management, not merely posting access. Temporary password
generation uses cryptographic randomness and a reset revokes that human's active
sessions. Runner bootstrap credentials and runner bootstrap invites are exposed
only to the bootstrap-owner human; runner credentials, including global runners,
cannot fetch or mint them. This does not introduce a general role-management API
or an OS sandbox.

### Human Auth

Password sign-in and publication password verification use asynchronous scrypt with
the existing stored-hash format. Missing accounts perform a dummy derivation before
the same credential error, reducing username timing disclosure. Login admits at
most four concurrent derivations, 60 attempts per instance/minute and eight per
username/minute (also for nonexistent usernames), returning 429 with Retry-After.
The bounded counters do not trust caller-supplied forwarding headers. Authentication
JSON bodies are capped at 4 KB and malformed login JSON returns 400. Password and
Google sessions are stored in `human_sessions` (SHA-256 of the cookie value only), so
they survive API restarts. A session renews while in use and ends after
`ORGOPS_SESSION_IDLE_TIMEOUT_HOURS` without use (default 168) or
`ORGOPS_SESSION_MAX_AGE_HOURS` after sign-in (default 720), whichever is first; the
cookie's Max-Age is the absolute limit. Logout, temporary-password resets, role
changes and disabling Google sign-in delete the affected rows. Password/profile
identity changes rotate the current cookie, keep its absolute limit, and revoke that
human's other sessions. Clients must adopt Set-Cookie.

- Session-cookie login: `POST /api/auth/login`
- Profile/password update: `PATCH /api/auth/profile`
- Logout/me endpoints supported
- Invited humans must rotate temporary password before accessing most API routes
- Human invites can optionally land the new account in an existing channel (`channelId`)
  or create a new private-by-default group channel (`channelName`) with initial
  `agentParticipants[]`; the invited human is subscribed to the landing channel.

### Channel Visibility Rules

WebSocket resource authorization is rechecked on every delivery, including org-wide
event subscriptions, agent/process topics, delayed events and existing sockets
after membership revocation. Unknown topics are refused. Org-wide refresh notices
omit private resource metadata for non-administrators. Uploaded active content
is served as an attachment with an inert MIME, `nosniff` and sandbox CSP; only
PNG/JPEG/GIF/WebP/AVIF retain inline image previews.

- Humans have an explicit `human_role`: `OWNER`, `ADMIN`, or `MEMBER`. The
  bootstrap admin and the first existing human in migrations are `OWNER`;
  invited and Google-provisioned humans default to `MEMBER`. `OWNER` and `ADMIN`
  can manage instance resources. Only `OWNER` can change human roles, and the
  API refuses to remove the last owner.
- `PUBLIC` channels are visible to all authenticated humans.
- `PRIVATE` channels are visible to:
  - the owner (`channels.owner_human_id`)
  - explicitly subscribed humans (`channel_subscriptions` with `subscriber_type=HUMAN`)
  - humans who belong to a subscribed team (`channel_subscriptions` with `subscriber_type=TEAM` + `team_memberships`)
  - explicitly shared human viewers (`channel_viewers` with `viewer_type=HUMAN`)
- `channel_viewers` grants read-only visibility. Shared viewers can read channel metadata/messages but cannot post events or mutate channel participants/settings.
- `channel_share_links` are claim tokens. Visiting a link and calling the claim endpoint adds the authenticated human to `channel_viewers`.

### Runner Auth

- Trusted runner token header: `x-orgops-runner-token`
- Runner-authenticated agent tool calls include `x-orgops-agent-name`; the API resolves that agent's role for agent-level authorization. `SYSTEM` agents may mutate privileged agent authority fields, while ordinary runner requests and `STANDARD` agents may not.
- Runner-only endpoint for secret env injection: `GET /api/secrets/env`
- Runner secret env requests must include `x-orgops-agent-name`; optional `x-orgops-channel-id` enables team-scope resolution for that channel context.
- Scoped and global runner tokens cannot directly mutate agent ownership, human-secret delegation, visibility, role, or additional skill roots.
- Invite redemption can mint runner tokens in either mode:
  - `SCOPED` (default): restricted to one agent and one runner ID, and by default restricted to invite-approved channels. When `allowChannelExpansion` is enabled on the invite, the scoped runner may also view and post in channels where that agent is later added as an `AGENT` participant.
  - `GLOBAL`: behaves like a normal unrestricted runner token (full runner access).
- `POST /api/agent-invites` accepts authenticated humans and runner-authenticated agents.
- Scoped invites can later be promoted to global mode with `POST /api/agent-invites/:id/promote-global`; this updates the invite and any non-revoked redeemed runner tokens from that invite.
- Scoped invites can later enable channel expansion with `POST /api/agent-invites/:id/enable-channel-expansion`; this updates the invite and any non-revoked redeemed scoped runner tokens from that invite.

### Tool Filesystem Access

Runner tools resolve paths through an allowlist:

- default: agent workspace root only
- if `allowOutsideWorkspace=true`: full host root allowed (all drives on Windows)
- extra allowed roots: enabled skill directories (from repo skill root, configured extra roots, and per-agent additional roots)
- authorization canonicalizes existing paths and symlink targets, while allowing non-existing descendants beneath authorized roots; broken or escaping symlinks are rejected

This applies to native OrgOps tools only. `WRAPPED` agents do not use OrgOps tool filesystem access; their external runtime enforces its own filesystem policy.

## Realtime (WebSocket)

Endpoint: `GET /ws`

Client messages:

```json
{ "type": "subscribe", "topic": "channel:..." }
{ "type": "unsubscribe", "topic": "channel:..." }
{ "type": "ping" }
```

Server messages:

```json
{ "type": "subscribed", "topic": "..." }
{ "type": "event", "topic": "...", "data": { "...": "..." } }
{ "type": "process_output", "topic": "process:...", "data": { "...": "..." } }
{ "type": "agent_status", "topic": "org:agentStatus", "data": { "...": "..." } }
{ "type": "dashboard_refresh", "topic": "org:dashboard", "data": { "...": "..." } }
{ "type": "reply_draft", "topic": "channel:...", "data": { "draftId": "...", "agentName": "...", "channelId": "...", "triggerEventId": "...", "attempt": 1, "seq": 3, "text": "...", "state": "streaming" } }
{ "type": "error", "message": "..." }
```

`reply_draft` messages are transient live snapshots of a CLASSIC agent reply while the model writes it, sent only for agents with `streamReplies` enabled (see Agent Runner Behavior). They are published only on `channel:<channelId>` and delivered only to users who can view that channel; they are never stored and never pass through `insertEvent()` (no event row, receipts, wake-ups or federation). `text` is the full visible reply so far (not a delta, at most 16,000 chars); clients keep the highest `seq` per `draftId`. `state: "discarded"` withdraws a draft (retry, `CONTINUE`, tool call, noop, error or Stop). When the drafted reply is posted, its `message.created` event has `id === draftId`. Clients also hide a draft when any `message.created` from that agent arrives in the channel or when `agent.turn.completed`/`agent.turn.failed` for its `triggerEventId` arrives, keeping it as a discarded tombstone so a snapshot still in flight cannot show it again, and drop drafts after 30 s without updates.

For non-runner websocket clients, `event` messages with future `deliverAt` are deferred and delivered when due (`deliverAt <= now`) to match non-runner `GET /api/events` visibility while preserving realtime pacing for scheduled events. Runner-authenticated websocket clients still receive future scheduled events immediately.

Published topics include:

- `org:events`
- `channel:<channelId>`
- `process:<processId>`
- `org:agentStatus`
- `org:dashboard`
- `agent:<name>`-style source topics for agent-sourced events

Runner wake socket: `GET /api/runners/:id/ws`

Runner clients authenticate with `x-orgops-runner-token`; scoped runner tokens
may only connect to their allowed runner ID. The runner sends `{"type":"ping"}`
after connection and periodically thereafter. The API responds with
`{"type":"pong","now":...}` and sends compact wakeups:

```json
{
  "type": "event.available",
  "runnerId": "runner-id",
  "events": [
    {
      "eventId": "...",
      "eventType": "message.created",
      "agentName": "agent",
      "channelId": "channel",
      "createdAt": 123,
      "deliverAt": 456
    }
  ]
}
```

Wakeups are advisory. The runner fetches pending receipts through the existing
HTTP event listing before executing turns, and delayed wakeups are delivered when
`deliverAt` is due.

The runner also sends fire-and-forget live reply drafts on this socket for agents
with `streamReplies` enabled (dropped, not queued, while it is disconnected):

```json
{
  "type": "reply.draft",
  "draftId": "...",
  "agentName": "agent",
  "channelId": "channel",
  "triggerEventId": "...",
  "attempt": 1,
  "seq": 3,
  "text": "Visible reply so far",
  "state": "streaming"
}
```

The API relays a draft as a `reply_draft` websocket message on `channel:<channelId>`
only when the agent is assigned to the socket's runner (or to no runner, since any
runner may run an unassigned agent), is an `AGENT` participant of the channel, and the
runner token may post to the channel; scoped runner tokens are further limited to their
`allowedAgentName` and `allowedRunnerId`. Decisions are cached for 5 s. The socket's
token is checked again before a draft once the last check is 1 s old; a revoked token
closes the socket (`1008`). Invalid or unauthorized drafts are dropped silently.

## HTTP API Surface

### Infra

- `GET /health` (unauthenticated API liveness endpoint)

### Auth / Humans

- `POST /api/auth/login`
- `POST /api/auth/logout`
- `GET /api/auth/me`
- `PATCH /api/auth/profile`
- password verification for sensitive reveals: `POST /api/events/:id/reveal-sensitive`
- `GET /api/humans`
- `POST /api/humans/invite`
  - accepts `username`, optional `tempPassword`
  - optional existing-channel landing: `channelId` subscribes the new human to
    a channel the inviter can manage
  - optional new-channel landing: `channelName`, optional `channelDescription`,
    optional `channelVisibility`, and `agentParticipants[]` create a group
    channel owned by the inviter, subscribe the inviter, listed agents, and the
    invited human
- `POST /api/humans/:id/reset-temp-password`
- wrapped-agent invites:
  - `GET /api/agent-invites`
  - `POST /api/agent-invites`
  - `DELETE /api/agent-invites/:id` (removes invite record/link; redeemed runner tokens are not changed)
  - `POST /api/agent-invites/:id/revoke`
  - `POST /api/agent-invites/:id/reissue` (rotates token; old link invalid)
  - `POST /api/agent-invites/:id/promote-global` (switches scoped invite/tokens to global mode)
  - `POST /api/agent-invites/:id/enable-channel-expansion` (enables subscribed-channel expansion for scoped invite/tokens)
  - `GET /api/agent-invites/public/:token` (public)
  - `POST /api/agent-invites/public/:token/redeem` (public)
  - `channelIds` is optional on create (invite may grant lifecycle-only bootstrap access)
  - create payload supports `visibility` (`PUBLIC`/`PRIVATE`) applied to the wrapped agent at redeem time
  - private invite create payloads support `ownerHumanId`; human-created private invites default to the creator, and redeemed private agents copy this owner so scoped runners can later update wrapped runtime config
  - create payload supports `runnerScopeMode` (`SCOPED` default, or `GLOBAL`)
  - create payload supports `allowChannelExpansion` for scoped invites; this does not auto-subscribe the agent, but lets the redeemed scoped runner follow channels where the agent is explicitly subscribed after redemption. Scoped invites with no initial `channelIds` automatically enable channel expansion.
  - invite list/create responses include creator metadata (`createdByType`, `createdById`)
  - invite links are resolved from request origin (`x-forwarded-*` or request URL), not hardcoded localhost
  - public invite/redeem responses include bootstrap hints (`youAre` / identity, API access via `x-orgops-runner-token`, public-repo discover links, `wrappedConfigSchema`, patch endpoint, and session-memory guidance)

### Embed / v1 (integration API keys)

- `GET /v1/me` (Bearer integration key)
- `POST /v1/conversations`
- `GET /v1/conversations/:id`
- `POST /v1/chat/completions` (`conversation` required; waits for the agent reply)
  - accepts text-only user messages and mixed content arrays (for example `text` + `image_url`)
  - supports optional top-level `attachments` array (`[{ fileId, ... }]`)
  - attachment references are normalized from `messages[].content` or `attachments`, then persisted on the emitted `message.created` payload as `payload.attachments[]` with file metadata
- Key management: humans use `GET/POST /api/integration-keys` and `POST /api/integration-keys/:id/revoke`; runner-authenticated agents may also `POST /api/integration-keys` for agents they can manage. Integration tokens are only returned at creation time.
- Integrator prompt: copy from admin UI → API keys

### Models

- `GET /api/models`
- `POST /api/models`
- `PATCH /api/models/:id`
- model responses include inferred `capabilities` merged with optional `defaults.capabilities`; agents expose the same effective model capabilities as `modelCapabilities`, found by the agent's model id as a record id or else as `provider:modelName` (records created through the models API have random ids; an enabled record wins over disabled ones for the same model). Capability flags are advisory UI/runtime metadata such as `audioInput`, `audioOutput`, `realtimeAudioInput`, `realtimeAudioOutput`, `imageInput`, and `toolCalling`. `classicTurns: false` marks realtime-only models that should not be scheduled for queued CLASSIC turns. `replyContract` (`json` | `plain-text`) selects how native turns return their final output; it defaults to `plain-text` for OpenAI realtime models and `json` otherwise, and can be overridden per model via `defaults.capabilities.replyContract`. `contextWindowTokens` sizes the runner's prompt history budget; resolution is capability (inferred 32k for OpenAI realtime models, or `defaults.capabilities.contextWindowTokens`) → models.dev metadata → a built-in fallback table. When history is cut, the runner adds a `system.history.truncated` note carrying `omittedBefore` (oldest included `createdAt`) and instructions to page older events with `events_channel_messages` / `events_search` using `before` + `order: "desc"`.

### Realtime Voice

Voice is a layer on top of the text channel: everything said becomes an
ordinary `message.created`, so text-only humans and agents catch up from the
transcript. There are three paths: voice messages (hold-to-talk, any agent),
direct realtime calls (1:1 speech-to-speech with one realtime-capable agent),
and channel voice rooms (speech-to-speech with all realtime-capable agents in a
channel).

Voice message pipeline:

1. Hold-to-talk records the whole press as one audio file and uploads it via
   `POST /api/files`.
2. The UI posts `voice.input.chunk` (`payload.mode` = `message`; the transcriber
   also still accepts legacy `live` chunks), `speakerId`, `attachment`, timing.
3. The API channel transcriber (`apps/api/src/voice-transcriber.ts`) listens on
   the event bus, transcribes chunks serially per channel (preserving speaking
   order), and inserts `message.created` with `source` = the chunk's source,
   `parentEventId` = the chunk, `idempotencyKey` = `voice-transcript:<chunkId>`,
   the audio in `payload.attachments[]` (`kind: "voice"`), and
   `payload.voice` = `{ mode, status: transcribed|empty|failed, chunkEventId,
   speakerId, sessionId?, durationMs?, transcribedBy?, language?, error? }`.
   Silent live utterances are dropped; failed or empty voice messages are still
   posted with fallback text so the audio is never lost.

Transcription model: `ORGOPS_TRANSCRIPTION_MODEL` (`provider:model`, or `off`).
When unset it defaults to `mistral:voxtral-mini-latest` if `MISTRAL_API_KEY` is
available, else `openai:gpt-4o-mini-transcribe` if `OPENAI_API_KEY` is
available, else `stub:transcriber` under `ORGOPS_LLM_STUB=1`, else disabled.
Keys come from the API process env, falling back to public-scope secrets.

- `GET /api/voice/config` → `{ transcription: { enabled, modelId }, realtime: { enabled, provider, rooms: { enabled, broker, url } } }`
- `POST /api/voice/transcribe` `{ fileId }` → `{ text, language?, durationInSeconds?, modelId }`
- `POST /api/voice/rooms/join` `{ channelId, sessionId? }` → direct broker metadata, or a LiveKit room token when `ORGOPS_VOICE_BROKER=livekit`

The UI shows hold-to-talk whenever transcription is enabled.

Direct calls and channel voice rooms (`apps/api/src/voice-realtime.ts`,
`apps/api/src/voice-broker.ts`, `apps/agent-runner/src/realtime-voice.ts`):

1. When a running channel agent has `modelCapabilities.realtimeAudioInput`, the
   UI offers both "Call <agent>" and "Join voice room". Direct 1:1 OpenAI calls
   still use browser WebRTC against `POST /api/voice/realtime/calls`. Channel
   rooms, and non-OpenAI realtime agents (Gemini Live, Liquid / OpenAI-compatible
   audio models), use the configured voice broker.
2. `ORGOPS_VOICE_BROKER=direct-openai-calls` (default) multiplexes one OpenAI
   WebRTC peer per OpenAI realtime agent in the browser. Audio stays
   browser ↔ OpenAI; the API never relays media.
3. `ORGOPS_VOICE_BROKER=livekit` is the SFU room path. The human UI joins via
   `POST /api/voice/rooms/join` and publishes the microphone with
   `livekit-client`. The runner joins each realtime agent via
   `POST /api/voice/rooms/agent-join` (runner token) using `@livekit/rtc-node`,
   then bridges LiveKit PCM to the agent's realtime provider:
   OpenAI / Liquid / OpenAI-compatible `/v1/realtime` WebSockets, or Gemini Live
   `BidiGenerateContent`. Humans hear every agent track. Agents receive humans
   and peer agents as raw audio, but the runner classifies each provider VAD
   turn by the LiveKit source identity before it entered the session. Human VAD
   turns open transcript/reply slots; peer-agent VAD turns are heard by the
   model, interrupt active output, and defer pending human replies until the
   peer is quiet, but they are not posted as human speech. Human transcripts
   are posted once per room turn. Other agents' spoken lines are forwarded as
   `[voice] agent:<name>:` notes without auto-reply.
4. OpenAI WebRTC calls still emit `voice.realtime.call.started` with a provider
   `callId`. LiveKit rooms emit `voice.room.started` (`broker: "livekit"`,
   `agentNames`) and the runner attaches on that event. Server VAD transcribes
   the human; the runner then requests a reply after they finish speaking
   (and after a per-agent stagger in multi-agent rooms); user transcripts are posted
   before the matching agent reply even when they arrive later, and duplicate
   human transcripts from a second agent in the same room are dropped. Agent PCM
   is published as serialized 20ms frames and cleared when the human or another
   agent starts speaking. Transcripts remain `message.created` with
   `payload.voice.mode=realtime`. `voice.room.ended` only hangs up the matching
   `roomId`, so a leftover Hang up / rejoin cannot tear down the new room. If
   the last `human:` LiveKit participant disconnects (hang up missed, tab
   closed), agents leave after a short grace period and emit `voice.room.ended`
   so they cannot keep talking to each other.
5. Tool calls from any realtime provider run on the runner host with the same
   tools and filesystem allowlist as text turns. Delayed scheduling tools are
   hidden only when `modelCapabilities.classicTurns === false`, because their
   future trigger would run through the queued CLASSIC turn path.
6. Text posted to the channel during a call is injected into the live session
   as a `[channel] <source>: <text>` item instead of starting a text turn.
   Other agents' realtime transcripts use `[voice]` and do not trigger a
   response, so a room of several agents does not cascade replies.
7. Provider server VAD handles barge-in. OpenAI / Liquid / OpenAI-compatible
   rooms use `server_vad` with `create_response: false` so a shared pause does
   not make every agent start at once. Tunables:
   `ORGOPS_REALTIME_VAD_THRESHOLD` (default 0.55),
   `ORGOPS_REALTIME_VAD_PREFIX_MS` (300),
   `ORGOPS_REALTIME_VAD_SILENCE_MS` (1100). After the human transcript arrives
   for a VAD turn, the runner decides which agents should answer (honoring
   direct mentions like "Ripple" and explicit silence requests), then requests
   a response, staggered by
   `ORGOPS_REALTIME_RESPONSE_STAGGER_MS` when more than one agent is in the
   room. Peer-agent audio defers pending reply timers and cancels active output,
   so agents can answer sequentially after hearing each other instead of all
   speaking at once.
   The UI shows connecting / listening / you / thinking / agent /
   tool states and has mic mute, speaker mute, and hang up.
8. Hanging up (or page close) emits `voice.realtime.call.ended` for OpenAI
   WebRTC legs and `voice.room.ended` for LiveKit rooms. After a reload the UI
   still shows leftover presence and offers Hang up without being joined, so a
   crashed tab can close the room. Agent stop and runner shutdown also end
   active sessions.

LiveKit env: `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, optional
`LIVEKIT_TOKEN_TTL_SECONDS`. For local rooms, install the server binary
(`brew install livekit`) and run `npm run livekit` (`livekit-server --dev`
on `127.0.0.1:7880`, keys `devkey` / `secret`). Gemini Live uses
`GOOGLE_API_KEY` or `GEMINI_API_KEY`. Liquid uses OrgOps secrets
`LIQUID_API_KEY` and optional `LIQUID_BASE_URL` (default
`https://labs.liquid.ai/api/v1`, the hosted Liquid Labs OpenAI-compatible
API). A local llama.cpp `/v1/realtime` server is still possible via
`OPENAI_COMPATIBLE_*` secrets.

Outside voice rooms, an agent on an OpenAI realtime model still handles text, voice
messages, and attachments as normal CLASSIC turns. Realtime models are not
served by chat completions, so `generate()` in `packages/llm`
(`openai-realtime.ts`) runs them over the Realtime WebSocket in text mode
(`output_modalities: ["text"]`), executing tools locally between responses
and retrying transient `server_error` responses. Memory summarization uses the
same path. Because these models do not follow the JSON event contract
reliably, their `replyContract` capability defaults to `plain-text`. They use
an `ORGOPS_TURN_STATUS` trailer in final text, which the runner accepts and
strips before posting. Calling the `noop` tool ends the turn without posting,
and `events_emit` is reserved for other side effects. `noop` omits `execute`,
so the AI SDK and realtime loop stop and return the call to the runner. If the
model posts to the current channel through `events_emit` anyway, the runner
requires a completion outcome but does not post the final text a second time.

Agents store `llm_style` (`DO` default, or `THINK`), configured per agent in
the admin UI. CLASSIC turns pass it into `generate()`. For OpenAI reasoning
models on Chat Completions, `DO` keeps tools and sets
`reasoningEffort: "none"` (required for GPT-5.6 tool use). `THINK` sets
`reasoningEffort: "medium"` and, on GPT-5.4 / GPT-5.6+ / GPT-6 families that
reject tools+reasoning together, disables host tools for that turn so the
model can still reason and emit a final JSON/plain-text event. OpenAI
realtime-2 text/voice sessions map `DO`→`reasoning.effort=low` and
`THINK`→`medium` while keeping tools. Gemini 4 Neon (`google:gemini-4-neon`)
keeps tools at both styles: `DO` sends thinking level `high` (the model
default) and `THINK` sends `xhigh`. Its context window is 1,000,000 tokens.

Generic OpenAI-compatible agents can additionally set
`openai_compatible_reasoning_effort` per agent. The runner sends it as
`reasoning_effort` on that agent's CLASSIC, RLM, and memory calls. A null value sends
nothing and preserves the host default.

Runner guidance names the agent (``You are the agent `name` ``) and its own
`agent:<name>` source, so agents can tell their messages from other
participants'.

In every agent's prompt history, its own `message.created` events are
`assistant` turns (plain text for plain-text agents, the event JSON otherwise)
and messages from humans or other agents are `user` turns carrying the sender
in `source`; other events stay `system` records.

Presence events (bookkeeping only):

- `voice.room.started` / `voice.room.ended`
- `voice.session.started` / `voice.session.ended` (also sent on page close)
- `voice.participant.muted`
- `voice.active_speaker.changed`
- `voice.realtime.call.started` / `voice.realtime.call.ended`

### Billing

- `apps/api/src/provider-prices.json` is the source-controlled provider price catalog. Each exact `provider:model` row includes standard per-million-token rates, an effective timestamp, an authoritative source URL, and optional context-threshold `pricingTiers`.
- The API validates the catalog at startup, synchronizes the price table to it, then prices historical rows that were previously unpriced. To change a rate, update the catalog and use a new `effectiveAt`; existing priced usage keeps its stored snapshot and remains reproducible.
- `GET /api/billing/prices` returns the seeded price snapshots. There is no runtime price-write or refresh endpoint, agent workflow, refresh channel, or billing refresh event contract.
- `POST /api/billing/usage` is runner-authenticated and records provider token usage for native runner calls; optional `metadata` is stored with the row (streamed CLASSIC calls include `metadata.timing` with time to first chunk/text). Recorded usage covers every model step of a multi-step tool loop (the AI SDK's `totalUsage`; Bedrock and OpenAI realtime sum their steps). `generate()` also returns the final step's own usage as `lastStepUsage`, which the context-window telemetry uses because its input tokens are the context the model last saw
- `GET /api/billing/usage?groupBy=provider|model|agent|channel&channelId=<id>&since=<ms>&until=<ms>` returns visible aggregate usage/cost totals; `channelId` narrows totals to one visible channel, and the admin UI exposes predefined periods and custom start/end filters
- Every priced usage row stores the exact snapshot used, so historical totals do not change when later catalog releases add new snapshots.

### Agents

- `GET /api/agents`
- `POST /api/agents`
- `GET /api/agents/:name`
- `PATCH /api/agents/:name`
  - private agents accept optional `ownerHumanId`; callers may create/transfer private ownership to another human if the target human exists
  - changing an agent's `name` via patch is currently rejected (rename unsupported)
- supports `assignedRunnerId` on create/update/read
- supports `wrappedConfig` JSON object/string on create/update/read
- supports boolean `streamReplies` on create/update/read (default `false`); it is an ordinary setting, not an authority field, so anyone who may update the agent (including runner tokens) may change it. Agent copy, move and federation transfer bundles carry it
- supports `GET /api/agents?assignedRunnerId=<runnerId>` filtering
- supports `GET /api/agents?assignedRunnerId=<runnerId>&includeUnassigned=1`
- `POST /api/agents/:name/:action` where action is one of:
  - `start`, `stop`, `restart`, `reload-skills`, `cleanup-workspace`
- agent management utilities:
  - `GET /api/agents/:name/transfer` exports an agent bundle: configuration, workspace files, enabled skill files, private secrets, and memory
  - `POST /api/agents/:name/copy` clones the agent. Enabled and always-preloaded skills are copied. Workspace files are copied. Private secrets are copied only when the destination does not already have the same name as a public secret. Skill directories are written under the new workspace only when that skill name is not already in the repo skill catalog. Channel and cross-channel memory summaries are copied. Channel memory is attached to the same channel id, or to a destination channel with the same name. Processes are not copied.  Optional `federationInstanceId` copies the bundle onto that peer instead of creating a local agent
  - `POST /api/agents/:name/move` reassigns `assignedRunnerId` on this instance, keeps the workspace path, and stops running or starting processes. Optional `federationInstanceId` sends the same bundle, including memory, to that peer, stops local processes, and then deletes the local agent. `name` sets the destination agent name
  - peers accept allowlisted `GET /api/federation/agents/:name/transfer` and `POST /api/federation/agents/transfer` with the peer bearer token; remote transfers never include secrets and arrive stopped/unassigned
  - humans call these routes from the admin UI; agents call `agents_copy` and `agents_move`
- turn cancellation:
  - `POST /api/agents/:name/turns/cancel` with `{ channelId }` asks the agent to stop its running
    CLASSIC or WRAPPED turn in that channel. The caller must be able to post in the channel and the agent
    must be subscribed to it (404 otherwise). The running turn is the agent's latest
    `agent.turn.started` there with no later `agent.turn.completed` or `agent.turn.failed`
    (409 when there is none). It records `agent.turn.cancel_requested` from the caller with
    `targetAgentName`, the turn's `triggerEventId` and `requestedBy`, and answers 202; repeated
    requests for the same turn return the first one. Like other `agent.turn.*` events it never
    wakes an agent; the agent's pending receipt makes the runner socket wake its runner, which
    stops the turn (runner step 11).
- debug endpoint:
  - `GET /api/agents/:name/debug/system-prompt`
- workspace browser endpoints:
  - `GET /api/agents/:name/workspace`
  - `GET /api/agents/:name/workspace/file`
  - `GET /api/agents/:name/workspace/download`
- workspace publication management:
  - `GET /api/agents/:name/publications`
  - `POST /api/agents/:name/publications`
    - accepts `publicPath`, `sourcePath`, optional `slug`, `title`, `enabled`, `authType` (`PUBLIC` or `PASSWORD`), and optional `password`
    - `sourcePath` must name a workspace subfolder; publishing the workspace root is rejected
    - serving mode is selected automatically: `DIRECT_LOCAL` when the assigned runner hostname matches the API host, otherwise `SNAPSHOT`
  - `PATCH /api/workspace-publications/:id`
  - `DELETE /api/workspace-publications/:id`
- public workspace publications:
  - `GET <publication.publicPath>...` (for example `/agents/system/dist/`)
  - legacy `GET /agents/:name/:slug/...` remains accepted for publication rows
  - password-protected publications use HTTP Basic auth in this version

### Teams / Channels / Conversations

- teams:
  - `GET /api/teams`, `POST /api/teams`, `PATCH /api/teams/:id`, `DELETE /api/teams/:id`
  - `POST /api/teams/:id/delete` (compat)
  - `GET /api/teams/me` (returns current authenticated human's teams)
  - membership: list/add/remove endpoints
- channels:
  - CRUD/list/clear: `GET/POST/PATCH/DELETE /api/channels...`
  - `GET /api/channels` includes `participants[]`, `shares[]`, plus per-request booleans `canPost` and `canManage`
  - Channel streams (migration 067): existing rows remain roots with nullable `parent_channel_id`, `fork_event_id`, `fork_kind`, `thread_ts`. No history, receipts, subscriptions or external messages are moved or replayed. List responses include `parentChannelId`, `forkEventId` and `forkKind`, null when the parent is absent or inaccessible. Deleting a parent or origin nulls the corresponding foreign key, not the child.
  - `POST /api/channels/:id/fork` `{name, description?, eventId?, kind?: "fork" | "split"}` returns the new channel. An optional origin must belong to the parent. A fork starts parallel work; a split signals that discussion should continue in the child. Neither redirects future posts automatically. Both create internal groups, snapshotting subscriptions (including notification modes), visibility and owner, not shares or external routing. Each child has its own history and turn queue. Both UIs expose stream navigation, event-level branching, handoffs and merges.
  - The parent receives `channel.forked` or `channel.split` `{childChannelId, name, forkEventId}` atomically with creation. These events do not trigger model turns. `POST /api/channels/:id/merge` `{sourceChannelId, summary}` appends a meaningful `channel.merged` event with that payload to the target. It neither reparents nor closes the source. Posting rights in both channels are required. A private source requires a private, non-external destination with the same owner and no additional subscribers/viewers. Use these routes, not generic event creation or editing, for lineage events.
  - `GET /api/channels/:id/context` returns `{channel, parent, children, siblings, origin, participants}` filtered by visibility. The optional origin payload is bounded to 8192 characters. Native agents get bounded relationship and participation hints, including prior participation in loaded history and Slack mention/thread signals. Tools: `channels_context`, `channels_children`, `channels_fork`, `channels_split`, `channels_merge`, `channels_subscribe`, `channels_leave`. Tools default to the current channel, check membership and only allow joining public groups. Agent-created branches of integrations stay internal.
  - Slack Socket Mode keeps top-level messages in the existing bridge. Replies create/reuse a child via the global runner's fork request `{kind:"thread", name, threadTs}`. The unique parent/timestamp pair identifies a thread. The child inherits bridge metadata with `threadTs`; no parent handoff event is sent. The original inbound idempotency key links the root when available, including pre-upgrade roots. Past replies remain where logged. Outbound child replies use the stored timestamp; root replies resolve their inbound `parentEventId` rather than relying on thinking status. Unresolved parents fail delivery instead of falling back to a channel post. Parentless non-DM sends require an explicit thread timestamp. Ordinary inbound human messages carry `data.mentioned`; the agent decides whether to participate.
  - CLASSIC agents can deliberately remain silent via the `noop` tool, JSON `{"turnStatus":"WORK_FULLY_COMPLETE","noReply":true}`, or the plain-text trailer `ORGOPS_TURN_STATUS: NO_REPLY` alone. Silence skips fallback replies and still permits late-event processing.
  - `PATCH /api/channels/:id` supports `name`, `description`, `metadata`, and `visibility` (`PUBLIC`/`PRIVATE`)
  - participant management via subscribe/unsubscribe endpoints (`AGENT`, `HUMAN`, `TEAM`)
  - read-only share management:
    - `GET /api/channels/:id/shares`
    - `POST /api/channels/:id/share` (`viewerType`: `AGENT`/`HUMAN`)
    - `POST /api/channels/:id/unshare`
  - tokenized share-link flow:
    - `POST /api/channels/:id/share-link` (creates a claim token)
    - `POST /api/channel-share-links/:token/claim` (authenticated human claims viewer access)
  - direct channel creation:
    - `POST /api/channels/direct`
    - `POST /api/channels/direct/human-agent`
    - `POST /api/channels/direct/agent-agent`
- conversations/threads:
  - `GET /api/conversations`, `POST /api/conversations`
  - `GET /api/conversations/:id/threads`, `POST /api/conversations/:id/threads`

### Events

- `POST /api/events`
- `GET /api/events`
  - query supports filters (`channelId`, `type`, `source`, `status`, `after`, `before`, `limit`, `order`)
  - `scheduled=1` returns future pending scheduled events
  - `scheduled=1&includeConsumed=1` returns scheduled history (both future and consumed)
- `GET /api/events/:id`
- `GET /api/events/:id/payload` (bounded chunk read for oversized DB/file-backed payloads)
- `PATCH /api/events/:id` (future scheduled `PENDING` events only)
- `POST /api/events/:id/reveal-sensitive` (human auth + password check; decrypts `message.created.payload.sensitive`)
- `POST /api/events/:id/ack`
- `POST /api/events/:id/fail`
- `DELETE /api/events` (filtered or all clear)
- `DELETE /api/events/:id` (future scheduled `PENDING` events only)
- `DELETE /api/channels/:channelId/messages`
- `GET /api/event-types`

### Recurring Schedules

- `POST /api/schedules`
- `GET /api/schedules` (optional `channelId`)
- `PATCH /api/schedules/:id` (including `status: ACTIVE|PAUSED`; omitted fields keep their values; optional version conflict check)
- `DELETE /api/schedules/:id`

Schedule mutations require channel post permission; reads require channel view
permission. Scoped runners can only manage schedules targeting their own agent.
The admin UI Schedules page lists these rows and can create, pause, resume, and
delete them.
Cron parsing and DST behavior come from `cron-parser` using the stored IANA
timezone. The API materializes ordinary `agent.scheduled.trigger` events with
idempotency keys `schedule:<scheduleId>:<scheduledFor>`.

### Memory

- agent context lifecycle:
  - `POST /api/agents/:name/context/compact`
  - `POST /api/agents/:name/context/clear`
  - both require one channel in which the target agent participates; compact
    accepts a private whole-channel summary plus its summarized-through
    timestamp/event ID, while clear retains no summary
- channel memory:
  - `GET /api/memory/channel/recent`
  - `PUT /api/memory/channel/recent`
  - `GET /api/memory/channel/full`
  - `PUT /api/memory/channel/full`
- cross-channel memory:
  - `GET /api/memory/cross/recent`
  - `PUT /api/memory/cross/recent`
  - `GET /api/memory/cross/full`
  - `PUT /api/memory/cross/full`
  - cross reads require management access to the agent; public agent visibility
    alone does not reveal aggregate private-channel memory
  - cross writes require `inputSignature`; scalar progress alone is rejected
- channel write watermarks must identify an existing event in that channel with
  the exact timestamp, cannot regress, and cannot point to a future/scheduled event
- maintenance:
  - `DELETE /api/memory`

### Runtime/Processes/Files

- files: upload/get/meta
- processes:
  - list/create/delete single/delete bulk
  - append output, mark exit, read output stream tail

### Secrets / Skills

- secrets:
  - `GET /api/secrets`
  - `POST /api/secrets` (supports `targetAgent` alias for `private` scope delegation and optional `channelId`/`notifyAgentName` to emit `secret.provided`)
  - `PATCH /api/secrets/:id` (rotate/update an existing secret's encrypted value in place without deleting; optional `channelId`/`notifyAgentName` emits `secret.provided`)
  - `DELETE /api/secrets/:id`
  - `DELETE /api/secrets` (by key/scope tuple)
  - `GET /api/secrets/env` (runner auth only)
  - scope types: `public`, `team`, `private`, `human`. `package` is no longer accepted for writes. Existing package rows remain listable, deletable, and injected.
  - chat secret forms (`<orgops-secret-input>` and json-render `SecretInput`) store a `private` secret for the posting agent by default, or for a delegated `target-agent` / `scope-id` (and emit `secret.provided` to the channel so the waiting agent wakes up without ever seeing raw secret values)
  - env resolution precedence: `private > human > team > public > package`
- skills:
  - `GET /api/skills` (authenticated humans and runners)
  - the API resolves the skill root from `ORGOPS_PROJECT_ROOT` when set, otherwise from the API module location; `createApp({ projectRoot })` provides an explicit embedding/test override

### Runners

- `GET /api/runners`
- `GET /api/runners/setup-config` (bootstrap-owner human only)
- `POST /api/runners/invites` (bootstrap-owner human only; creates scoped runner bootstrap invite)
- `GET /api/runners/invites/:token` (public invite bootstrap payload for opscli)
- `POST /api/runners/register` (runner auth; register/re-register)
- `PATCH /api/runners/:id` (authenticated human users; rename runner display name)
- `POST /api/runners/:id/heartbeat` (runner auth)
- `DELETE /api/runners/:id` (also unassigns pinned agents from deleted runner)
- scoped runner tokens must register/heartbeat only the runner ID bound into their scope

### Federation

Federation management requires the bootstrap instance owner or global runner.
Peer tokens do not grant general instance access. The operator configures exact
resource names/IDs in peer `metadata`: `allowedChannelIds`, `allowedAgentExports`,
and `allowedAgentImports` (arrays, denied by default). A join URL grants only its
`joinChannelId`; projection webhooks must match the link's home instance. Disabled
peers are rejected. Channel-write idempotency keys include peer and channel IDs.

All outbound federation requests require public HTTPS destinations. DNS answers
are checked before each request and pinned to the connection; private, loopback,
link-local and mixed public/private answers are rejected. Redirects are never
followed. Requests have a 10-second deadline and 16 MiB response limit. Operators
may explicitly approve exact private or HTTP origins with the comma-separated
`ORGOPS_FEDERATION_TRUSTED_ORIGINS` environment variable; this is a deliberate
network-trust exception, not a browser/peer-controlled allowlist.

Agent export grants include workspace files, skills and memory, but never the
private secret collection. Operators must review what those files contain before
granting export. Incoming bundles with secrets are rejected. Imported agents get
a fresh managed workspace, private bootstrap-owner visibility, no outside paths
or owner-secret delegation, no assigned runner, and STOPPED state. Review imported
skills/wrapped commands before assigning a runner or starting the agent. Local
operator copies retain their existing private-secret behavior.

- `GET /api/federation/instances`
- `POST /api/federation/instances`
  - returns a one-time `inboundToken` to configure as the peer's outbound token
- `PATCH /api/federation/instances/:id`
- `DELETE /api/federation/instances/:id`
  - removes a peer record and its federation subscribers/projection links
- `GET /api/federation/channels`
- `POST /api/federation/channels`
  - `role=LOCAL_HOME` marks a local channel as canonical for federation
  - `role=REMOTE_PROJECTION` creates or links a local projection to a home instance/channel
- `DELETE /api/federation/channels/:localChannelId`
  - removes the federation link; `?deleteLocalChannel=1` also deletes a `REMOTE_PROJECTION` local channel
- simplified join flow:
  - `POST /api/federation/channels/:channelId/join-link` creates a one-time-ish join URL for a `LOCAL_HOME` channel
  - `POST /api/federation/join` accepts a pasted join URL plus the peer's public base URL, then creates the peer record, projection channel, and webhook subscription
  - `DELETE /api/federation/join-links` clears pending join URLs, with optional `?channelId=<id>`
- federation bearer-token endpoints:
  - `GET /api/federation/channels/:channelId/events?after=<cursor>` exposes canonical home-channel events to peers
  - `POST /api/federation/channels/:channelId/events` accepts a peer-authenticated write into the canonical home channel
  - `POST /api/federation/channels/:channelId/subscribers` registers a remote projection webhook subscriber
  - `POST /api/federation/projections/:localChannelId/events` accepts pushed canonical events into a projection channel
- projection sync:
  - `POST /api/federation/channels/:localChannelId/sync` pulls canonical home events into a local projection channel, using idempotency keys shaped as `federation:<homeInstanceId>:<remoteEventId>`

When a user or local agent posts to a `REMOTE_PROJECTION` channel through
`POST /api/events`, the API validates the event locally, forwards the write to
the home instance, then stores the canonical event as a local projection event.
Projection events create ordinary local receipts so local runners can keep their
existing polling behavior. The home instance remains authoritative for channel
ordering. The API also runs a lightweight projection sync loop every
`ORGOPS_FEDERATION_SYNC_INTERVAL_MS` milliseconds (default `15000`; set `0` to
disable) and the UI exposes a manual sync button for retry/diagnostics. For
realtime delivery, remote projections register a webhook subscription with the
home channel. When the home API inserts a canonical event, it pushes the event
to subscribed projection instances; successful acks update `lastAckAt`, while
failures update `lastError` and rely on the pull sync loop for repair.

Chained federation is deliberately not enabled in this version. A local channel
has one federation role (`LOCAL_HOME` or `REMOTE_PROJECTION`) so a channel cannot
simultaneously be a canonical home and a projection of another home. This avoids
multi-hop loops, ambiguous ordering, and hard-to-explain access policy. If
multi-hop federation becomes necessary, model it explicitly as a DAG with an
origin instance/event ID, hop limits, and per-link policy rather than making every
projection silently re-host downstream.

Operator UX: on the home instance, mark a channel `LOCAL_HOME` and copy its join
URL from the Federation screen. On the peer instance, paste that URL into
"Join From URL" and provide the peer's public base URL. The peer stores the home
token for outbound writes/sync and registers its own inbound token with the home
so realtime webhook push works without manually configuring reverse credentials.

## Agent Runner Behavior

Runner loop:

1. Poll agents from API. Fallback polls and socket wakeups run independently
   across agents, so a slow wrapped startup does not delay another agent's
   wakeups. Each agent has one active poll and at most one pending follow-up.
   Channel wakeups merge, and a pending full poll covers all channels. Removal
   cleanup runs after the agent's active poll, before any subsequent restart.
2. Register runner identity at API on startup and persist stable runner ID locally.
3. Select only agents assigned to this runner ID.
4. For each `desired_state=RUNNING` agent:
   - ensure workspace exists
   - heartbeat runtime state to API
   - emit one-time lifecycle bootstrap event (`agent.lifecycle.started` when transitioning from `STOPPED`/`STARTING`, or `agent.lifecycle.restarted` when the runner restarts while the agent was already `RUNNING`) for native modes, or run wrapped lifecycle setup for `WRAPPED`
   - if the API marks the agent `runtime_state=STARTING`, clear the runner bootstrap marker and re-run startup/setup; wrapped runtimes are stopped first so refreshed secret env is injected into new sidecars/setup
5. Pull due pending events with per-agent receipt semantics. Polling does not
   mutate the receipt, so a runner crash before acknowledgement leaves the event
   replayable.
6. Filter control/audit/self-authored/agent-authored events and acknowledge
   bookkeeping events once consumed (realtime events are acknowledged once handed
   to the realtime manager).
7. Group remaining pending events by channel and process each channel as a single handling batch. Events returned by one poll are queued together before a channel worker starts, so they form one batch.
8. Execute by agent mode:
   - `CLASSIC`: call the LLM with a runner-owned turn-completion contract and no completion tool. JSON-event models return a top-level `turnStatus`; plain-text models append a stripped `ORGOPS_TURN_STATUS` trailer. Terminal statuses are `WORK_FULLY_COMPLETE`, `BLOCKED`, `WAITING_USER`, and `RETRY_LATER`; `CONTINUE` extends the same turn. `WORK_FULLY_COMPLETE` deliberately names completion of the requested work rather than completion of the current message. Missing or invalid completion state receives up to three corrective attempts; each one emits `agent.turn.phase` with `phase: "turn.correction"`, a `reason` (`no-completion`, `reply-without-status`, `missing-reply`, `invalid-completion-event`, `event-validation`, `posted-without-status`, `invalid-tool-arguments`; `image-input-rejected` marks the image-free retry), the attempt numbers, `finishReason`, `usedTools` and a 500-character `responsePreview`, so retried answers can be explained afterwards. A finished answer written as plain prose without its status (not JSON, not cut off by the output limit, no tool-call markup) is not rewritten: the correction asks for the status alone, and a following `WORK_FULLY_COMPLETE`, `BLOCKED` or `WAITING_USER` without its own message posts that prose as the reply, unless that attempt called tools again. After the corrective attempts human-triggered turns publish a deterministic incomplete-work notice and emit `agent.turn.phase` with `phase: "turn.completion_error"`. `RETRY_LATER` first reconciles late channel events, then schedules an internal `agent.scheduled.trigger` after a clamped 5-second to 1-hour delay, with at most three scheduled continuations across the chain. Continuation counts are derived only from targeted `system:scheduler` triggers anywhere in the current batch, so newer batched messages cannot reset or spoof the bound. Empty final text after ordinary tool calls in a human message batch, without a valid completion response or `noop`, still triggers one tool-free summary using the SDK response transcript (maximum 4,000 output tokens, so a thinking model has room to write after reasoning, and 45 seconds, or the lower agent timeout). The closing instruction is sent as the last user message, after the transcript, because system messages are hoisted above it and models then keep calling tools. Missing transcripts, summary errors, timeouts or unusable output (including serialized tool-call markup, even embedded in prose) produce a visible incomplete-work notice. This finalization never re-executes tools. Summary, completion, scheduled-continuation and fallback messages/events use deterministic idempotency keys; multiple accepted outputs from late-event continuations use stable per-turn sequence suffixes.
   - `RLM_REPL`: run recursive REPL loop in child process with explicit `done(result)`.
   - `WRAPPED`: skip orgops memory/prompt/skills/model calls and run the configured external runtime recipe.
9. For native modes, build context from runner guidance + a total-budget-bounded combination of memory and channel history + skills + `soul_contents`. Every current batch is appended exactly once, independent of memory watermarks: an IDs-only `system.current.events` marker identifies the batch, followed by the events as native role/content messages so attachment and image handling is preserved. Future `deliverAt` events are excluded until due. Current-batch text is bounded against the model context; oversized events become compact records with an `events_payload_read` reference instead of displacing the whole prompt. After summaries, the runner preserves a count-bounded latest raw tail of meaningful due events (paging past bookkeeping/future rows as needed) and also includes every event not proven covered by contiguous full/recent summary coverage, so there is no unsummarized gap. Mid-turn late-event injection and pending-event polling hydrate truncated payloads before routing filters, then use the same native history message path (attachments/images + budget compaction) as the current batch. Successfully handled late-injected events are acknowledged with the turn that consumed them. The latest per-agent/channel context lifecycle marker is applied before history composition: compact seeds context with its private whole-channel summary and includes only later events, while clear includes only later events. Existing channel/cross-channel summaries are invalidated and rebuilt from that boundary. Human message attachments (except voice-note audio) are downloaded once into `<workspace>/.orgops-attachments/<fileId>/<name>` and exposed as `payload.attachments[].localPath`; image attachments are also inlined as image parts. When the agent's `modelCapabilities.imageInput` is `false`, or the provider rejects image input for a CLASSIC turn (for example `Invalid image or video input`), each image part is replaced by a short note that the model cannot read images and the attempt is retried once, so the agent can tell the person instead of the turn failing. The runner remembers such a rejection per model id for six hours (in memory, until restart), so later turns on that model leave images out up front instead of paying for a rejected request first.
10. For native modes, one CLASSIC model attempt is a single `generate()` call that runs the tool loop for up to `classicMaxModelSteps` model steps (default 100). Bedrock and OpenAI realtime models poll pending events for the same `(agent, channel)` between those steps (`pullMessages`) and merge newly arrived events into the next step; AI SDK providers do not poll mid-call, so their late events are read once the attempt has posted its reply (or ended with `noop`/`RETRY_LATER`). Once a CLASSIC model emits a valid terminal event, the runner posts it before checking for additional late events. If meaningful late events are present, they extend the same turn as follow-up context rather than invalidating the already-posted response; this continuation is capped. A fallback `CONTINUE` outcome withholds its provisional message, preserves the available response transcript, and extends generation up to three times. Current-turn `SYNC` `process.*` lifecycle events from the agent's own `shell_run` are suppressed from mid-turn injection because the synchronous tool result already reached the model, while `ASYNC` process output/exit can still provide follow-up context. During CLASSIC turns, unscheduled `events_emit` calls for `message.created` post immediately by default to allow mid-turn collaboration. Callers can opt into retry-safe staging by passing `stageUntilTurnSettled=true`, which returns `delivery.status = staged_until_turn_settled`; validation/completion retries discard staged drafts and only an accepted terminal outcome flushes them.
11. Reply streaming is opt-in per agent: `streamReplies` (column `stream_replies`) is off by default for existing and new agents. Only CLASSIC turns of agents with `streamReplies: true` on AI SDK providers stream the model output (`generate()` with `onStream`, which uses `streamText` and returns the same result shape as `generateText`); every other turn calls `generate()` without `onStream` (non-streaming `generateText`) and sends no `reply.draft` messages. The runner turns the final step's text into live reply drafts (`apps/agent-runner/src/reply-draft.ts`) sent over the runner socket: for JSON replies only `payload.text` (or a top-level `message`) of a `message.created` completion in the turn's channel, shown only once `turnStatus` is a known terminal status prefix (`WORK_FULLY_COMPLETE`, `BLOCKED`, `WAITING_USER`, `RETRY_LATER`) and the `message.created` type is known (a completion with `deliverAt`, `deliverAtIso`, `delayMs`, `delaySeconds`, or `payload.sensitive` is never shown); for plain-text replies the text without its `ORGOPS_TURN_STATUS` trailer (a trailing line that may become that trailer is held back). Keys arrive in the order the model writes them: a scheduling key, `payload.sensitive`, or another `channelId` written after the text withdraws a shown draft when it arrives, so the documented completion shape lists `channelId` and `deliverAt` before `payload`. Tool calls (including `events_emit`), other event types, other channels, `CONTINUE` outcomes, and text of steps that invoke tools are never streamed as drafts. The first snapshot is sent immediately, later ones are coalesced to one per 120 ms. Retries, `CONTINUE`, `noop`, errors, Stop and turn end send `state: "discarded"` for a shown draft, and a model call that outlives its turn (for example after a timeout, which also aborts the call) sends nothing more; the posted reply reuses the draft id as its event `id`. If an idempotency key matches an already stored event, the API returns that event instead and clients clear the draft on the agent's reply or turn end. RLM, WRAPPED, Bedrock and OpenAI realtime turns do not stream. Streamed calls also report `timing` (request start, first chunk, first text, total and per-step offsets in ms), which `POST /api/billing/usage` stores as `metadata.timing` on the usage row so models' time to first token can be compared.
12. A participant's Stop reaches the runner as the `agent.turn.cancel_requested` event, through
    the runner socket wakeup like any channel event; the runner does not poll for it. While a
    channel's turn is running, the runner fetches only `voice.*` and `agent.turn.cancel_requested`
    events there, and the turn's own late-event pulls also honor a Stop. A Stop ends the running
    CLASSIC or WRAPPED turn whose trigger matches its `triggerEventId`; a Stop for an earlier turn is ignored.
    For CLASSIC turns, the runner aborts the model call, posts no reply it was still holding back, and stops the
    process group of the running `shell_run` (which reports exit code 130) and of every
    `shell_start` process started during this turn: SIGTERM, then SIGKILL after 2 s on POSIX.
    On Windows the runner assigns shells, wrapped commands and sidecars to individual
    Job Objects immediately after spawn. Stopping one forcibly terminates its job,
    including descendants started after assignment. If job control is unavailable,
    the runner requests `taskkill /T /F` asynchronously (best effort, 1.5 s timeout)
    and falls back to stopping the direct child on failure. Background
    processes from earlier turns keep running. For WRAPPED turns, the runner aborts the wrapped harness
    (`session/cancel` for ACP, or SIGTERM then SIGKILL to the runtime process tree including detached descendant
    sessions for the command harness) and suppresses any held-back reply. Once those processes exit (at most 5 s) it emits
    `agent.turn.completed` with `cancelled: true` and `noReply: true`, so their exits fall inside
    the turn and do not wake the agent. Events and tool results already posted stay. The batch
    and any late events the turn read are acknowledged, so none is retried or starts a new turn. RLM turns are not cancellable yet.
13. After a successful handler batch, acknowledge every triggering receipt. On
    handler failure, call `/api/events/:id/fail` for each event in the failed
    channel batch. Failure increments the receipt attempt count and requeues it
    with bounded exponential backoff. At `ORGOPS_EVENT_MAX_FAILURES`, that
    agent's receipt becomes `DEAD` and one idempotent `event.deadlettered` is
    emitted. Tool errors during a turn are returned to the model and recorded as
    `tool.failed` / `tool.executed`; they do not increment the triggering event's
    failure count.

Wrapped lifecycle:

1. When a `WRAPPED` agent first reaches `desired_state=RUNNING`, the runner resolves its `wrappedConfig` and selects a wrapper harness.
2. The selected harness owns setup. For the built-in `command` harness, `source.type="github"` clones the repo into the agent workspace if missing.
3. For the built-in `command` harness, `setup.checkCommand` exits `0` to skip setup; otherwise `setup.command` runs when provided.
4. Wrapper lifecycle emits `wrapper.lifecycle.started`, `wrapper.setup.started`, `wrapper.setup.skipped`, `wrapper.setup.completed`, or `wrapper.setup.failed`.
5. On each turn, the runner builds normalized `message` and `sessionId`, then calls the selected harness `runTurn`.
6. Harness output is normalized into `message.created` from `agent:<name>`.
7. Wrapper turn events (`wrapper.turn.started/completed/failed`) are bookkeeping and never wake agents. `wrapper.turn.failed` includes runtime diagnostics such as `exitCode`, `signal`, `timedOut`, and `terminationReason` when available.

Shutdown behavior:

- stops RLM children
- terminates tracked long-running processes: each runs as its own process group (POSIX), and all
  groups get SIGTERM, then SIGKILL after 1.5 s, at once, including children left running after
  their shell exited

AI SDK tool results are converted to JSON-safe model outputs before being stored
in response history. Optional object fields with `undefined` values are omitted,
undefined array entries become null, and string results remain text. This preserves
valid tool history when a correction or finalization call reuses it; the original
tool result is not mutated.

Turn completions with `noReply: true` include a `noReplyReason`
(`NoReplyReasonSchema` in `@orgops/schemas`); `agent.turn.completed` is the single
source of truth for why a turn ended silently. Reasons distinguish explicit
no-op/no-reply directives (`explicit_noop_tool`, `explicit_no_reply`), tool-only
turns without a final response (`tools_without_final_response`), empty output
(`empty_response`), completion/format errors (`completion_protocol_error`,
`response_format_error`), and stopped turns (`cancelled`, alongside
`cancelled: true`). Recording the reason does not retry completed side effects or
manufacture a chat reply.

## Runner Tooling

Current tool families exposed to models:

- `shell_run` (timeout enforced; default 45s; accepts `timeoutMs`; force-kills on timeout). Its output is returned in the tool result and stored in `process_output` (live in Processes UI & `shell_tail`) with `emitEvent: false` so stdout/stderr chunks do not flood the channel event log or UI; its `process.started`/`process.exited` lifecycle events are recorded as `DELIVERED` channel history and never start a new turn, including after a runner restart or once the runner's recent-turn window no longer covers them. `shell_start` processes likewise persist stdout/stderr to `process_output` with `emitEvent: false` by default (inspectable via Processes UI & `shell_tail`, without broadcasting `process.output` to chat) while keeping `process.exited` pending so completion wakes the agent; passing `wakeOnOutput: true` (with optional `wakeDebounceMs`, 250–60000ms, default 3000ms) opts a background watcher into debounced `process.output` channel broadcasts and agent wakeups.
- `fs_read`, `fs_write`, `fs_list`, `fs_stat`, `fs_mkdir`, `fs_rm`, `fs_move`
- `shell_start`, `shell_stop`, `shell_status`, `shell_tail`
  - shell commands receive `ORGOPS_AGENT_NAME`, `ORGOPS_AGENT_WORKSPACE` (resolved workspace path), `ORGOPS_CHANNEL_ID` (the channel the turn runs in, when it has one), and the agent's resolved secrets as env
- event/navigation helpers:
  - `events_emit`
  - `events_channel_messages`, `events_search`, `events_payload_read`
  - `events_channel_create`, `events_channel_update`, `events_channel_delete`
  - `events_channel_participants`, `events_channel_participant_add`, `events_channel_participant_remove` (participant add/remove supports `AGENT` and `HUMAN`; legacy `agentName` alias still maps to `AGENT`)
  - `events_channels_list`, `events_event_types`, `events_scheduled_create`, `events_schedule_self`
  - `events_recurring_create`, `events_recurring_list`, `events_recurring_update`, `events_recurring_delete`
- agent management helpers:
  - `agents_search`, `agents_create`
  - `agents_publish_workspace`, `agents_unpublish_workspace`, `agents_list_publications`
  - `agents_create_integration_key`
- memory helpers:
  - `memory_context_compact` synchronously refreshes the calling agent's full
    memory from all meaningful human/agent events in the channel, then records
    the summary and its watermark as the new future-turn boundary
  - `memory_context_clear` creates a future-turn boundary without a summary
  - context lifecycle is per agent/channel; events arriving while compacting
    remain after the summarized watermark and are not lost

### Workspace Publications

Agents can publish explicit subfolders from their workspace to unauthenticated web URLs. Publications are configured from the admin UI or by agent tools. The human-facing mount is `publicPath`, defaulting in the UI to `/agents/<agent-name>/<subfolder>/`, and operators may set another non-reserved absolute path such as `/sites/report/`. The internal `slug` remains unique per agent for management compatibility.

Two serving modes are supported:

- `DIRECT_LOCAL` serves from the live workspace filesystem. It is selected automatically when the assigned runner hostname matches the API host.
- `SNAPSHOT` is selected when the assigned runner is elsewhere or unknown. The assigned runner scans enabled publication folders on a short interval, hashes files, uploads missing content-addressed blobs to the API, then commits an atomic revision manifest. The API serves public traffic from the latest complete revision, so internet requests do not depend on live runner availability.

Runner sync endpoints are runner-authenticated:

- `GET /api/workspace-publications/sync?runnerId=<id>` returns enabled snapshot publications for agents assigned to the runner.
- `POST /api/workspace-publications/:id/blobs/missing` returns hashes the API does not already store.
- `PUT /api/workspace-publications/:id/blobs/:sha256` uploads one blob and verifies the SHA-256.
- `POST /api/workspace-publications/:id/revisions` commits the manifest as the active revision.
- `POST /api/workspace-publications/:id/sync-error` records sync diagnostics.

Snapshot sync skips common secret/control paths such as dotfiles, `.env*`, VCS directories, and `node_modules`, enforces per-file size limits, and rejects symlink escapes. Passwords are stored with the same scrypt hashing helper used for human passwords; plaintext publication passwords are never stored. Publishing the root workspace folder is rejected; create a subfolder such as `dist`, `public`, or `site` and publish that.

Audit events are emitted around tool/process operations and RLM execution.

## OpsCLI Behavior

`apps/opscli` is a standalone host bootstrap/maintenance CLI with deterministic commands and an optional chat loop.

- deterministic commands:
  - `install` (source checkout/archive + managed toolchain + `npm ci` + component-scoped build/config)
  - `upgrade` (auto-detects existing install directory from `--dir`, saved state, current directory, `~/orgops`, or registered OS services across Windows/macOS/Linux; stops running components/services and waits for handles to release before backing up `.orgops-data`, `files`, `.env`, and `.agent-runner-id`; updates source + toolchain + dependencies/builds; refreshes registered services without premature restart and refreshes existing desktop stack shortcuts; supports `--register-service` and `--create-shortcut`; and optionally restarts only components that were running)
  - `uninstall` (stop components + unregister services + remove install, preserving data by default)
  - `component add` / `component remove` for post-install component changes
  - `doctor` (host prerequisite report; git is optional)
  - `--yes` / `--json` on deterministic commands for agent/non-interactive use
  - `start` / `stop` / `restart` / `status` for selected components (`api`, `runner`, `user-ui`, `admin-ui`)
  - `admin open` / `admin stop` / `admin status` convenience wrappers for `admin-ui`
  - `service register` to register/start OS-specific auto-start per component (`api`, `runner`, `user-ui`, `admin-ui`) without install/upgrade
  - `service unregister` to remove OS-specific auto-start per component without install/upgrade
  - `service start` / `service stop` / `service restart` / `service status` for registered OS services
  - `shortcut create` to create a cross-OS desktop shortcut for `stack` (starts OrgOps and opens both `user-ui` and `admin-ui`), `user-ui`, or `admin-ui` without install/upgrade
  - install/upgrade support runner bootstrap via:
    - explicit `--runner-api-url` + `--runner-token` (+ optional `--runner-name`)
    - invite bootstrap URL from `GET /api/runners/invites/:token`
- optional `chat` command:
  - plain tool-calling loop (`shell`, `askPassword`, `getBundledDocs`, `exitOpscli`)
  - rolling summarization + context-capped history
  - prompts for provider API keys only in chat mode
- release build embeds docs/build metadata for chat context (not a full source snapshot)
- install writes `.opscli-toolchain.json` plus a generated working `.env` (random `ORGOPS_MASTER_KEY`, runner token, and admin password, plus local API URL/port). It does not copy `.env.example`. Existing `.env` keys are left unchanged; generated admin credentials are printed once when created
- install also writes `.env` path hints for the Node/npm runtime used by services; by default OpsCLI downloads a private Node toolchain under `~/.orgops/toolchains`, with `ORGOPS_OPSCLI_USE_SYSTEM_TOOLCHAIN=1` as an explicit system-toolchain override
- git is the default source mode so installed OrgOps is a local repository for agent workflows; if git is missing, OpsCLI tries to install it, and `--no-git` opts into a GitHub source archive path instead
- git upgrades write OpsCLI runtime/backup patterns to `.git/info/exclude` before checkpointing dirty trees with a local autosave commit, then rebase local changes onto the requested upstream ref (or check out tags/commits directly)
- archive (`--no-git`) upgrades stage mutable state (`.env`, `.orgops-data`, `files`, `.agent-runner-id`, `.opscli-toolchain.json`, `.opscli-backups`, `.orgops-runtime`) outside `installDir` and replace directory contents in place without removing `installDir` itself (avoiding Windows CWD/Explorer `EBUSY` failures)
- uninstall preserves `.env`, `.orgops-data`, `files`, `.agent-runner-id`, and `.opscli-backups` unless `--purge-data` is passed
- auto-start registration is OS-specific per-user login services that run from source with a managed Node PATH and no visible windows:
  - macOS LaunchAgent (`ProcessType=Background`)
  - Linux systemd user service
  - Windows Scheduled Task (`WindowStyle Hidden`, single-quoted PowerShell launcher script with log redirection to `.orgops-<component>.log`/`.err.log` and PID tracking in `.orgops-runtime/<component>.service.json`)
- `start` / `stop` / `restart` / `status` prefer registered OS services for the target `installDir`, otherwise they use detached PID-file processes; across Windows, macOS, and Linux, live OrgOps `node` processes for `installDir` (including legacy/manual runs without PID files) are also detected and stopped cleanly before upgrades
- browser launches (`start`, `restart`, `install --register-service`, `admin open`, and the desktop stack shortcut) open all started UIs (`user-ui` and `admin-ui`) preferring `Brave > Chrome > Edge`, falling back to the OS default browser; `--create-shortcut` / `shortcut create --target stack` creates a cross-platform desktop launcher (`OrgOps Start.vbs` + `.orgops-launch-stack.ps1` on Windows, `OrgOps Start.command` on macOS, `orgops-start.desktop` + `.orgops-launch-stack.sh` on Linux) pinned to the install's managed Node toolchain

Security note: wrapped `source`, `setup.command`, and `runtime.command` are host code execution. Native orgops agents and opscli should treat GitHub-derived wrapper recipes as privileged changes and should prefer explicit user approval or trusted repo allowlists before enabling them on shared hosts.

## Delivery and Failure Semantics

- at-least-once delivery model; receipt polling never acknowledges
- per-agent delivery tracking through `event_receipts`, acknowledged only after
  successful handling (or bookkeeping/realtime consumption)
- idempotency supported with `idempotencyKey`
- scheduled delivery via `deliverAt`
- failed receipts are durably requeued with bounded exponential retry; failure
  escalation via `/api/events/:id/fail` dead-letters at the configured threshold
- receipt transitions are monotonic: duplicate failures during backoff are
  ignored, and `DELIVERED`/`DEAD` receipts cannot be resurrected
- provider credit, quota, billing, and payment failures remain retryable
  indefinitely, capped at one attempt every 15 minutes, so restoring credits
  resumes delivery without operator repair
- targeted `agent.scheduled.trigger` events create only the target agent's receipt
- API-owned recurring schedules advance independently of turn success. Misfire
  policies are `FIRE_ONCE` (default), `SKIP` after a grace window, and bounded
  `CATCH_UP`; event idempotency makes a crash between materialization and schedule
  advancement safe.

## Container Runtime (Single Image)

- Root `Dockerfile` builds a single reusable image containing `api`, `agent-runner`, `admin-ui`, and `user-ui`.
- `docker/entrypoint.sh` supports runtime component selection through `ORGOPS_COMPONENTS` (CSV of `api`, `runner`, `admin-ui`, `user-ui`).
- When any HTTP-serving component is enabled, HAProxy runs in-container as the public listener (default port `8787`) and routes:
  - `/api`, `/agents`, `/agent`, `/ws`, `/health` -> API backend
  - `/admin` -> admin UI preview backend
  - `/` -> user UI preview backend (fallback order: user UI -> admin UI -> API)
- Runner startup waits for local API readiness only when both `api` and `runner` are enabled in the same container.
- Runtime state persists through `/app/.orgops-data` and `/app/files` volumes.

## Environment Variables (Implemented)

- `PORT`
- `ORGOPS_API_URL`
- `ORGOPS_RUNNER_TOKEN`
- `ORGOPS_RUNNER_ID_FILE`
- `ORGOPS_RUNNER_NAME`
- `ORGOPS_ADMIN_USER`, `ORGOPS_ADMIN_PASS`
- `ORGOPS_SYSTEM_AGENT_MODEL` (optional provider or `provider:model`; seeds the default `system` agent when `agents` is empty)
- `ORGOPS_MASTER_KEY`
- `ORGOPS_COOKIE_SECURE`
- `ORGOPS_SESSION_IDLE_TIMEOUT_HOURS` (default `168`; capped at the max age)
- `ORGOPS_SESSION_MAX_AGE_HOURS` (default `720`)
- `ORGOPS_EVENT_MAX_FAILURES`
- `ORGOPS_SCHEDULE_TICK_INTERVAL_MS` (default `1000`; `0` disables materialization)
- `ORGOPS_SCHEDULE_MISFIRE_GRACE_MS` (default `60000`)
- `ORGOPS_SCHEDULE_CATCH_UP_LIMIT` (default `10`)
- `ORGOPS_EVENT_SHAPES_CACHE_TTL_MS`
- `ORGOPS_FEDERATION_SYNC_INTERVAL_MS`
- `ORGOPS_RUNNER_ONLINE_THRESHOLD_MS`
- `ORGOPS_PROJECT_ROOT`
- `ORGOPS_SKILL_ROOTS` (optional comma-separated additional skill roots; repo `skills/` remains first)
- `ORGOPS_LLM_STUB`
- `ORGOPS_LLM_CALL_TIMEOUT_MS`
- `ORGOPS_HISTORY_MAX_EVENTS`, `ORGOPS_HISTORY_MAX_CHARS` (ceilings; the per-turn history char budget is half the model context window minus system, memory, and current-batch context, ~4 chars/token; it may reach zero rather than forcing an overrun)
- `ORGOPS_MEMORY_RAW_TAIL_EVENTS` (latest raw channel events retained after memory summaries; default `20`)
- `ORGOPS_CHANNEL_RECENT_MEMORY_INTERVAL_MS`
- `ORGOPS_CHANNEL_FULL_MEMORY_INTERVAL_MS`
- `ORGOPS_CROSS_RECENT_MEMORY_INTERVAL_MS`
- `ORGOPS_CROSS_FULL_MEMORY_INTERVAL_MS`
- `ORGOPS_AGENT_INTENT_TIMEOUT_MS`
- `ORGOPS_AGENT_INTENT_MAX_TIMEOUTS`
- `ORGOPS_WORKSPACE_PUBLICATION_SYNC_INTERVAL_MS`
- `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `MISTRAL_API_KEY`, `LIQUID_API_KEY`, `GOOGLE_API_KEY` (`GEMINI_API_KEY` is an alias for Gemini text and Gemini Live)
  - for native/wrapped runtime execution with injected env, provider keys are loaded from resolved secrets and do not fall back to host process env
  - realtime voice runtimes and realtime-model memory maintenance use resolved secrets first, then fall back to runner/API process env provider keys
  - when the default `system` agent is seeded, the matching key is copied into a public secret so the runner can inject it
- `OPENROUTER_BASE_URL`, `OPENROUTER_HTTP_REFERER`, `OPENROUTER_APP_TITLE`
- `LIQUID_BASE_URL` (optional; defaults to `https://labs.liquid.ai/api/v1`; store with `LIQUID_API_KEY` as OrgOps secrets)
- `OPENAI_COMPATIBLE_API_KEY`, `OPENAI_COMPATIBLE_BASE_URL` (for local/OpenAI-compatible runtimes)
- `ORGOPS_VOICE_BROKER` (`direct-openai-calls` default, or `livekit`)
- `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `LIVEKIT_TOKEN_TTL_SECONDS`
- `ORGOPS_GIT_BASH_PATH`
- `ORGOPS_SHELL_PATH`, `ORGOPS_SHELL_ARGS`
- `ORGOPS_SHELL_TIMEOUT_KILL_GRACE_MS`
- Admin UI build/runtime config:
  - `VITE_API_BASE_URL`
  - `VITE_WS_BASE_URL`
  - `VITE_ADMIN_UI_BASE_PATH` (falls back to `VITE_UI_BASE_PATH`, default `/`)
  - optional runtime override: `window.__ORGOPS_UI_CONFIG__ = { apiBaseUrl, wsBaseUrl }`
- User UI build/runtime config:
  - `VITE_API_BASE_URL`
  - `VITE_WS_BASE_URL`
  - `VITE_USER_UI_BASE_PATH` (falls back to `VITE_UI_BASE_PATH`, default `/`)
  - optional runtime override: `window.__ORGOPS_USER_UI_CONFIG__ = { apiBaseUrl, wsBaseUrl }`
- Container entrypoint controls:
  - `ORGOPS_COMPONENTS`
  - `ORGOPS_PROXY_PORT`
  - `ORGOPS_INTERNAL_API_PORT`
  - `ORGOPS_INTERNAL_ADMIN_UI_PORT`
  - `ORGOPS_INTERNAL_USER_UI_PORT`
- RLM controls:
  - `ORGOPS_RLM_MAX_STEPS`
  - `ORGOPS_RLM_MAX_OUTPUT_CHARS`
  - `ORGOPS_RLM_MAX_INPUT_CHARS`
  - `ORGOPS_RLM_PROMPT_PREVIEW_MAX_CHARS`
  - `ORGOPS_RLM_EVAL_TIMEOUT_MS`
  - `ORGOPS_RLM_MAX_SUBAGENT_DEPTH`
  - `ORGOPS_RLM_MAX_SUBAGENTS_PER_EVENT`
- OpsCLI controls:
  - `ORGOPS_OPSCLI_MODEL`
  - `ORGOPS_OPSCLI_TOOL_LOOP_MAX_STEPS`
  - `ORGOPS_OPSCLI_COMMAND_TIMEOUT_MS`
  - `ORGOPS_OPSCLI_MAX_CONTEXT_CHARS`
  - `ORGOPS_OPSCLI_MAX_SUMMARY_CHARS`
  - `ORGOPS_OPSCLI_SUMMARY_CHUNK_MESSAGES`
  - `ORGOPS_OPSCLI_MIN_RECENT_MESSAGES`
  - `ORGOPS_OPSCLI_MAX_SYSTEM_DOC_CHARS`
  - `ORGOPS_OPSCLI_PROGRESS`
  - `ORGOPS_OPSCLI_SPINNER`
  - `ORGOPS_OPSCLI_LOG_PATH`
  - `ORGOPS_OPSCLI_DOUBLE_SIGINT_MS`
  - `ORGOPS_OPSCLI_USE_SYSTEM_TOOLCHAIN`
  - `ORGOPS_OPSCLI_TOOLCHAIN_DIR`
  - `ORGOPS_OPSCLI_NODE_VERSION`
  - `ORGOPS_OPSCLI_SERVICE_DRY_RUN`
  - `ORGOPS_OPSCLI_SKIP_GIT_INSTALL`

### Google Workspace identity

Migration 037 adds `human_identities` (stable Google subject → human mapping) and
`google_auth_settings` (one instance's domain, enabled flag and default team).
Client ID, secret and the exact public callback URI are server environment values:
`ORGOPS_GOOGLE_CLIENT_ID`, `ORGOPS_GOOGLE_CLIENT_SECRET`, `ORGOPS_GOOGLE_REDIRECT_URI`.
Secrets are not stored in settings or returned over HTTP. Sign-in defaults off.

Public endpoints, registered before the normal API auth middleware:

- `GET /api/auth/google/config`: effective enabled flag and allowed Workspace domain.
- `GET /api/auth/google/start`: authorization-code flow with PKCE S256, nonce,
  five-minute single-use state and browser-bound HttpOnly SameSite=Lax cookie.
  `returnTo` accepts only `/` or `/admin/`.
- `GET /api/auth/google/callback`: exchanges the code and verifies the ID token
  using Google's library (signature, issuer, audience and expiry), then verifies
  nonce, verified email and exact hosted-domain/email-domain match. Failure redirects
  with a fixed error code, never provider error details or tokens.
- `GET/PUT /api/auth/google/settings`: authenticated instance owner only (first
  seeded human), excluding runners. PUT JSON accepts `enabled`, `allowedDomain`,
  `teamName`. Enabling requires server credentials and a valid callback URI.
  Saving invalidates pending flows and all Google sessions; local sessions remain.

A first valid login atomically creates a human and adds it to the configured team,
creating the team if absent. Repeat logins map Google's subject, not email, to the
same human. Email collisions with existing local accounts are rejected; no implicit
account linking. Google-created humans cannot use local password login (including
passwords reset by the existing admin API) or edit the local password/profile.
The existing resource permissions apply; no new administrator role is assigned.

Google sessions rotate on login and expire after eight hours; restart clears them
as with local sessions. Password sign-in remains available to local accounts for
recovery. No Directory API, directory synchronization, invitation emails, Google
refresh tokens or automatic Workspace suspension handling are included. WebSocket connections recheck sessions before processing messages or delivering
events, including deferred events. Expired/revoked connections close on their
next activity; idle sockets are not proactively disconnected.

Google onboarding stores team memberships as `HUMAN` plus the human username,
matching `/api/teams/me` and team-based access checks. Migration 038 repairs the
original lowercase/UUID memberships only when tied to a stored Google identity;
already-correct memberships are preserved and duplicate inserts are ignored.

### Generated file attachments

Native runner agents can call `fs_upload` with a workspace file path (maximum
20 MiB). The tool checks allowed roots and resolved symlink targets, uploads
bytes through the authenticated file API, and returns `attachment` metadata and
a download URL. It does not publish a message: include the returned object in
`message.created.payload.attachments` via `events_emit` to share it. Wrapped
external runtimes do not automatically receive native runner tools.

Audio uploads (`.mp3`, `.wav`, `.ogg`/`.opus`, `.m4a`, `.aac`, `.flac`,
`.webm`) carry an `audio/*` mime, which the user UI renders as an inline voice
message player. The bundled `speak` skill uses this so text-only agents can
reply with speech: `skills/speak/assets/speak.ts` calls OpenAI text-to-speech
(`ORGOPS_TTS_MODEL`, default `gpt-4o-mini-tts`; `ORGOPS_TTS_VOICE`, default
`marin`) with the agent's injected `OPENAI_API_KEY`, the agent uploads the file
with `fs_upload`, and posts it with the spoken text. The skill tells agents to
answer in voice when the human's message carries `payload.voice`.

## Durable agent restart boundaries

Agent list/detail responses include nullable `lastStartedAt`, the engine event
`createdAt` of the latest trusted `agent.lifecycle.started` /
`agent.lifecycle.restarted` (`system:runner`) or
`wrapper.lifecycle.started` (`system:runner:wrapper`) record targeting that agent.
Unscheduled, channel-less `wrapper.lifecycle.started`, `wrapper.setup.started`,
`wrapper.setup.completed`, `wrapper.setup.skipped`, and `wrapper.setup.failed` records from
`system:runner:wrapper` are inserted as `DELIVERED` when they have no recipients:
there is no agent receipt that can acknowledge this bookkeeping. Migration 070
finalizes matching legacy PENDING rows only when they have no receipts, failure
count or error. Channel-bound, scheduled, receipt-backed and other event types
keep their existing delivery semantics. `DELIVERED` describes finalized event
bookkeeping, not successful setup: failed setup records retain their failure type
and payload. Lifecycle history remains available for
restart-boundary lookups.
Legacy agents with no readable valid record return null. This is derived from
durable engine history, never heartbeats, settings updates or caller timestamps.
The 64 KiB metadata guard ignores malformed/oversized lifecycle payloads; only
agent names and timestamp aggregates enter JS. Migrations 049 and 057 maintain a
partial lifecycle index so lookups do not scan accumulated tool output.

Consumers can classify an unclosed turn before this boundary as interrupted,
with an unknown outcome, while retaining explicit completion/failure evidence.
A later heartbeat alone does not prove interruption; elapsed time does not prove
completion. External actions may have happened or may still run, so consumers
must not automatically replay interrupted requests. Existing lifecycle and turn
events are unchanged; no synthetic successful outcomes or receipt rewrites are
introduced. Agent visibility/scoped-runner access checks apply to this metadata,
and lifecycle-channel contents are not included in agent responses.

### Byte-bounded event listing and delivery

Normal event listings load metadata before payloads, allow at most 64 KiB per
inline payload and 1 MiB of UTF-8 payloads per page. Runner receipt polls allow
complete inputs up to 1 MiB, including file-backed payloads, and acknowledge only
the prefix that fits. Later inputs stay pending; an omitted individual payload
cannot trigger work or broaden target selection. Historical DB/file content stays
unchanged. File payloads are read into bounded buffers; the existing payload
chunk endpoint, references, single-event/scheduled-event responses, voice events
and explicit SQLite export remain available. Database payload chunks are indexed
by Unicode code points, the same unit SQLite `substr`/`length` use, so a chunk
containing a character outside the basic multilingual plane still rejoins into
the original JSON. Invalid/negative page limits fall
back to 100 rather than uncapping SQL reads. Successful void tool results remain
successful while persisted output is bounded. This forwards the deployed #78
recovery protections onto the current voice/blob-storage implementation.

### Production HTTP resource boundaries

All `/api/*` requests have production body limits, including streams without a
Content-Length: 1 MiB for ordinary API calls, 21 MiB for multipart uploads (retains
the runner's 20 MiB file capacity), and 16 MiB for agent copy/move/transfer routes.
Operators can set positive integer byte limits with `ORGOPS_API_MAX_BODY_BYTES`,
`ORGOPS_UPLOAD_MAX_BODY_BYTES` and `ORGOPS_TRANSFER_MAX_BODY_BYTES`. Authentication
retains its stricter 4 KiB limit. Oversized requests return JSON 413 before route
parsing or database writes. Large existing clients may need explicit adjustment.

API responses include nosniff, no-referrer, same-origin framing, a restrictive
API CSP, disabled browser camera/microphone/geolocation permissions, and private
no-store caching. These apply to API errors too. Existing download policies remain
more restrictive. Product HTML/publication routes and a separately hosted SPA
must configure their own compatible policy at their deployment boundary; see
`docs/DEPLOYMENT_SECURITY.md`. An API middleware cannot fix a host nginx rule that
routes `/health` to the SPA, and shipping a controller source file does not install
it on a host.

### Runner restart resilience and memory maintenance

- `agent.lifecycle.restarted` distinguishes a runner restart (when an agent was
  already `runtime_state=RUNNING`) from an initial/explicit agent start
  (`agent.lifecycle.started`), allowing agents with long-running host processes
  to recover them while letting idle agents emit `noop`. Both events include
  `reason` (`agent_start` or `runner_restart`), `runnerId` when registered,
  and a `runnerSessionId` shared by lifecycle events from one runner API instance.
  The session ID changes when the runner starts again, allowing a restart burst
  to be grouped without relying on timestamps. The reason describes the observed
  lifecycle transition; it does not assert whether a deployment, operator action,
  or crash restarted the runner. Older events may omit these fields.
- `tools/shell.ts` catches API transport errors when reporting process output
  chunks and exit status so transient `/api/processes/*` failures never crash
  the runner with an unhandled promise rejection.
- Background memory maintenance skips `agent.lifecycle.*` channels, skips
  redundant `channel.recent` summarizations when the 10-minute window's
  meaningful event set is unchanged, chunks cross-channel inputs by character
  budget (`ORGOPS_CROSS_CHANNEL_CHUNK_MAX_CHARS`, default `32000`) as well as
  count, and caps summarization output tokens via
  `ORGOPS_MEMORY_SUMMARY_MAX_TOKENS` (default `12288`).
- Empty memory summarization responses (for example, reasoning models exhausting
  `maxTokens` before emitting visible text) throw `MemorySummaryEmptyError`
  without overwriting existing summaries or advancing watermarks. Background
  memory maintenance records failures as `audit.memory.maintenance.failed`
  events on `agent.lifecycle.<agentName>`, applies exponential backoff per task,
  and automatically stops the agent (`POST /api/agents/:name/stop`) after
  `ORGOPS_MEMORY_MAX_CONSECUTIVE_FAILURES` consecutive failures (default `3`) so
  operators can investigate without unbounded billing loops.

## Agent Policies, Model Routing, Plugins, ACP, Bedrock, Notifications & Meetings

- **Per-agent policies & turn model router (migration `058_agent_policies_and_router.sql`):**
  - `agents.tool_policy_json`: optional capability presets (`chat-only`, `read-only`, `workspace-dev`, `full`, `comms`, `exec`, `delegate`) and glob `allow`/`deny` tool lists enforced fail-closed in `apps/agent-runner/src/tools/index.ts` with anti-escalation checks in `tools/agents.ts`, configurable directly in `admin-ui`.
  - `agents.shell_env_policy_json`: per-agent wildcard `allowedKeys`/`deniedKeys` for `shell_run`/`shell_start` while default-denying internal runner & provider secrets, configurable directly in `admin-ui`.
  - `agents.model_router_json`: per-turn model routing (`llm`, `system-one`, or generic `http` adapters) with deterministic capability pre-filtering, turn-scoped override, `agent.turn.model_routed` telemetry, broker billing, and structured controls in `admin-ui`.
- **Unified notifications (migration `059_notifications.sql`):**
  - `channel_subscriptions.notify_mode` (`ALL` | `TARGETED` | `MUTED`) and `notifications` inbox table updated from `insertEvent()` across direct channels (`HUMAN_AGENT_DM`, `AGENT_AGENT_DM`, `DIRECT_GROUP`, `DIRECT` defaulting to `ALL`), group channels (defaulting to `TARGETED`), channel owners, team memberships, shared human viewers, and public non-internal channels; exposed via `/api/notifications*`, `/api/channels/:id/notification-settings`, live WS `notification.created`, runner tools `events_notifications_list`/`events_notifications_read`, and the global `user-ui` top-bar bell (all channels, with per-channel filtering and active-channel alert mode controls).
- **Wrapped skills & invites (migration `060_agent_invite_skills.sql`):**
  - `agent_invites.enabled_skills_json`, `GET /api/skills/:name`, and `GET /api/skills/:name/files/*` accessible to `SCOPED` runner tokens; `user-ui` exposes invite creation/management via the sidebar **Invite agent** modal. Invite bootstrap (`wrappedInviteBootstrap`) and `docs/WRAPPED_AGENT_INVITES.md` document `harness: "acp"` so ACP-capable invited agents can self-configure it.
- **Event retention with mandatory archive-before-delete (migration `061_event_retention_indexes.sql`):**
  - Batched background telemetry & spilled-blob pruning (`apps/api/src/event-retention.ts`) always writes pruned `events` (with spilled payload blobs rehydrated from disk before unlinking), `process_output`, and `processes` rows into gzipped JSONL archives under `<dataDir>/archives/events/` (or `ORGOPS_EVENT_RETENTION_ARCHIVE_DIR`) prior to deleting from SQLite; fails safe without deleting if archiving fails. Exposed via `POST /api/admin/retention/run`, `GET /api/admin/retention/archives`, and `GET /api/admin/retention/archives/:filename` (`?format=jsonl`).
- **Query-planner statistics & runner poll plans (migrations `065_events_channel_source_type_index.sql`, `066_event_receipts_pending_index.sql`):**
  - The API runs `PRAGMA optimize=0x10002` after migrations and `PRAGMA optimize=0x0002` every 6 hours (`optimizeDb`/`startDbOptimizer` in `packages/db`). Statistics are exact: the masks leave out `0x0010`, which plain `PRAGMA optimize` uses to sample 400 rows per index. The first start on an unanalysed database analyses every table once.
  - A runner's PENDING-receipt poll (`status=PENDING`, or a scheduled-only query) is driven by the partial covering index `idx_event_receipts_agent_pending` (`(agent_name, retry_at, event_id) WHERE status = 'PENDING'`, replacing `idx_event_receipts_agent_pending_retry`), with the channel term excluded from index selection. `typePrefix`/`excludeTypePrefix` filter `events.type` with a UTF-8 range bound (exact, case-sensitive prefix; `_` and `%` are literal), so per-channel source lookups such as context boundaries are one seek on `idx_events_channel_source_type`. Neither walks a busy channel's history. `apps/api/src/event-query-plans.test.ts` asserts these plans with and without statistics.
- **Lean plugin hooks & runner recovery:**
  - `ORGOPS_PLUGINS` (`packages/schemas/src/plugins.ts`) registers global event shapes, runner tool families, event routing (`shouldHandleEvent`), turn isolation (`shouldIsolateTurn`), `onTurnComplete`, `onDrain`, and `recoverableEventTypes`.
  - `apps/agent-runner/src/orphaned-turns.ts` & `drain.ts` reconcile orphaned turns on startup and perform graceful `SIGTERM`/`SIGINT` drain (`ORGOPS_RUNNER_DRAIN_MS`).
- **ACP wrapper harness (`apps/agent-runner/src/wrapper-harness/acp.ts`):**
  - Registered alongside `command.ts` (`harness: "acp"`), speaking JSON-RPC 2.0 over stdio (`initialize`, `session/new`, `session/prompt`, `session/cancel`, `session/update`, `session/request_permission`) with per-channel sessions, OrgOps permission gating (`wrapper.acp.permission`), progress events (`wrapper.acp.tool_update`), and `/api/billing/usage` reporting.
- **AWS Bedrock (`packages/llm/src/bedrock.ts`):**
  - Native AWS Bedrock Converse API support (`bedrock:<modelId>`, preserving colons in model IDs) with `AWS_BEARER_TOKEN_BEDROCK` or AWS SigV4 (`AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` + optional `AWS_SESSION_TOKEN`) and seeded Bedrock pricing.
- **Channel kill switch & Federated Paid Marketplace (migration `062_marketplace_federation_billing.sql`):**
  - `POST /api/channels/:id/stop` & `GET /api/channels/:id/active-turns` halt all running CLASSIC and WRAPPED agent turns in a channel, wired to the `user-ui` header Stop button.
  - `GET /api/marketplace` & `POST /api/marketplace/install` serve curated blueprints, local skills, and subscribed remote catalogs (`marketplace_catalogs` via `GET/POST/DELETE /api/marketplace/catalogs`).
  - Sellers publish agents onto their public distributable catalog URL (`GET /api/marketplace/public-catalog.json`, CORS-enabled) via `GET/POST/DELETE /api/marketplace/listings` with `free`, `per_turn_credits`, or `subscription` pricing.
  - Buyers hire remote agents via `POST /api/marketplace/hire-remote` (generates a `SCOPED` invite and calls seller's `POST /api/marketplace/public/hire`). Paid hires create a Stripe Checkout Session (`apps/api/src/stripe-client.ts`, resolving `STRIPE_SECRET_KEY`/`STRIPE_WEBHOOK_SECRET` from env or live encrypted `public` OrgOps secrets); signed `checkout.session.completed` webhooks (`POST /api/marketplace/public/stripe-webhook`) idempotently credit `marketplace_wallets` (in USD micros) and auto-redeem the buyer's scoped invite. Per-turn micropayment deductions run via `POST /api/marketplace/wallets/charge` (`402` on depletion) and `GET /api/marketplace/wallets`. Exposed via the 3-tab **Discover** modal in `user-ui` (Browse, Remote Catalogs, Publish My Agents).
- **Google Meet & Microsoft Teams bridge (`apps/api/src/routes/meetings.ts`, `skills/meeting-agent/`):**
  - `/api/meetings/join`, `/api/meetings`, `/api/meetings/:id/{chat,speak,leave}`, and secret-authenticated `/api/meetings/webhook/:id` bridge self-hosted open-source Attendee, Recall.ai, custom webhook workers, or stub calls into OrgOps channels via `meeting.*` events. Provider credentials (`ATTENDEE_API_URL`, `ATTENDEE_API_KEY`, etc.) resolve live from encrypted `public` OrgOps secrets without restarting the API; `skills/meeting-agent/SKILL.md` documents the self-hosted Attendee setup playbook for agents.
- **Billing price sync:**
  - `POST /api/billing/prices/sync` & `GET /api/billing/prices/sync/status` refresh pricing deterministically from OpenRouter + optional `ORGOPS_BILLING_PRICE_FEED_URL` with searchable/sortable billing tables in `admin-ui`.
- **Personal sidebar folders, pins, recents & group ordering (migration `068_human_sidebar_preferences.sql`):**
  - `human_sidebar_folders` (self-referencing `parent_folder_id` with cycle validation & parent promotion on delete, plus `pinned` and `collapsed` flags), `human_sidebar_folder_channels`, and `human_sidebar_preferences` (`group_order_json`, `pinned_channel_ids_json`, `recent_channel_ids_json`).
  - Exposed via `GET /api/me/sidebar`, `PUT /api/me/sidebar/preferences`, `POST /api/me/sidebar/folders`, `PATCH /api/me/sidebar/folders/:id`, `DELETE /api/me/sidebar/folders/:id`, and `PUT /api/me/sidebar/folders/assign`.
  - `user-ui` supports pinning a session directly from its title bar, a `Recents` sidebar group, drag-and-drop / button-based sidebar group reordering, nested folders/subfolders with drag-and-drop and folder picker assignment, and pinning folders into the `Pinned` section.
- **Cross-tab unread sync & notification read broadcasts:**
  - `notifications.ts` broadcasts `notifications.read` WS events on `human:<username>` when notifications are marked read; `user-ui` ignores self-authored (`human:<username>`) events for unread counters, suppresses unread on active/visible channels, and synchronizes channel-seen timestamps across browser tabs via `BroadcastChannel` + `localStorage`.
- **Error escalation & shared instance branding (migration `069_instance_settings.sql`):**
  - `error_escalation_settings` (`GET/PUT /api/admin/error-escalation`): observes `agent.turn.failed` and `event.deadlettered` and emits structured `support.incident.created` events targeting the configured System/Support agent (with recursion guards when the target agent itself fails and per-signature cooldown deduplication).
  - `instance_branding_settings` (`GET /api/branding`, `GET /api/branding/icon` public; `PUT /api/admin/branding` admin-only): stores custom app name, subtitle, primary/accent/topbar/sidebar colors, and icon URL or uploaded icon image applied across `user-ui`, `admin-ui`, login screens, favicons, and embedded hosts.
  - Both are managed from the **Settings** screen in `admin-ui`.
- **Multi-secret inline redaction & delegated secret capture:**
  - `inlineSensitiveMarkdown` in both `user-ui` and `admin-ui` replaces all sensitive token/key-value matches in a message with unique placeholders prior to markdown rendering, preserving markdown structure while turning every match into an individually toggleable/copyable secret chip.
  - ACP wrapper harness (`apps/agent-runner/src/wrapper-harness/acp.ts`) hashes resolved secrets into its connection config key so live secret updates cleanly respawn ACP sessions with fresh environment variables; CLASSIC turns include available secret key names in the system prompt.

Recent-memory refreshes use the stored row version even when a context boundary
invalidates its contents. An empty-window reset uses the same optimistic conflict
handling as a summary write: on 409 it rereads the winning row without retrying
the stale write; other errors still propagate.
