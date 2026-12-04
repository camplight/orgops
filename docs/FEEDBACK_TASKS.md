# OrgOps Feedback Tasks (Triage — 2026-12-03)

Consolidated task backlog distilled from the `feedback` list on the [OrgOps Trello board](https://trello.com/b/s24MMWDP/orgops).

**Status:** All 24 in-scope tasks (`S1`–`S9`, `M1`–`M10`, `B1`–`B5`) are implemented, tested, and synced with Trello (`done wk 49` for completed cards).

---

## Big Tasks

### [x] B1. Lean plugin hook architecture (for `vendor/orgops` submodule consumers)
- **Trello card:** [feedback TMG 2026-11-04](https://trello.com/c/O7Z9vyLx/168-feedback-tmg-2026-11-04) *(moved to `done wk 49`)*
- **Implemented:**
  - `packages/schemas/src/plugins.ts` (`ORGOPS_PLUGINS` loader + `registerOrgOpsPlugin`) exposing global `eventShapes`, runner `tools` families with duplicate-name validation, `shouldHandleEvent`, `shouldIsolateTurn`, `onTurnComplete`, `onDrain`, and `recoverableEventTypes`.
  - Wired into `apps/api/src/routes/events.ts`, `apps/agent-runner/src/event-routing.ts`, `apps/agent-runner/src/tools/index.ts`, `apps/agent-runner/src/channel-loop.ts`, and `apps/agent-runner/src/runner.ts`.
  - Tested in `apps/agent-runner/src/plugins-and-recovery.test.ts`.

### [x] B2. Meeting-joining agent (Google Meet & Microsoft Teams)
- **Trello card:** [Create agent capable of joining Google Meet and Microsoft Teams calls](https://trello.com/c/xJgEo7mV/183-create-agent-capable-of-joining-google-meet-and-microsoft-teams-calls) *(moved to `done wk 49`)*
- **Implemented:**
  - Typed meeting event shapes (`meeting.join.requested`, `meeting.status.updated`, `meeting.transcript.chunk`, `meeting.chat.send`, `meeting.speak.requested`, `meeting.leave.requested`) in `packages/schemas/src/event-shapes.ts`.
  - Pluggable meeting bridge (`apps/api/src/meeting-bridge.ts`, `apps/api/src/routes/meetings.ts`) supporting Google Meet & Microsoft Teams URLs across Attendee (self-hosted), Recall.ai, custom webhook bridge, and stub mode, with per-session secret-authenticated webhook ingestion streaming live transcripts into OrgOps channels.
  - Bundled `skills/meeting-agent/SKILL.md` + `skills/meeting-agent/assets/meeting.ts` CLI helper and marketplace blueprint (`agent:meeting-bridge`).
  - Tested in `apps/api/src/routes/meetings.test.ts`.

### [x] B3. Marketplace & agent discovery
- **Trello card:** [feedback Dany's 2026-11-03](https://trello.com/c/aQLOC6IM/165-feedback-danys-2026-11-03) *(checklist item completed)*
- **Implemented:**
  - Curated catalog + local skills discovery + optional remote catalog feed (`ORGOPS_MARKETPLACE_CATALOG_URL`) in `apps/api/src/marketplace-catalog.ts` and `apps/api/src/routes/marketplace.ts` (`GET /api/marketplace`, `POST /api/marketplace/install`).
  - One-click **Discover** marketplace modal (`apps/user-ui/src/MarketplaceModal.tsx`) in `user-ui` to browse, search, filter, and install agent blueprints directly into channels or attach skills to existing agents.
  - Tested in `apps/api/src/routes/turns-and-marketplace.test.ts`.

### [x] B4. ACP wrapper harness alongside existing CLI harness
- **Trello cards:** [feedback TMG 2026-11-04](https://trello.com/c/O7Z9vyLx/168-feedback-tmg-2026-11-04) *(moved to `done wk 49`)*, [add acp support to the agent runner](https://trello.com/c/0EMlhLZ8/120-add-acp-support-to-the-agent-runner)
- **Implemented:**
  - `apps/agent-runner/src/wrapper-harness/acp.ts` registered alongside `command.ts` in `apps/agent-runner/src/wrapper-harness/registry.ts`.
  - Persistent JSON-RPC 2.0 over stdio (`initialize`, `session/new`, `session/prompt`, `session/cancel`, optional `session/set_mode`/`session/set_model`), per-channel persistent sessions, `session/update` streaming mapped to `wrapper.acp.tool_update` & response chunks, `session/request_permission` gated by OrgOps `permissionPolicy` (`auto-approve` / `allow-safe` / `deny`) with `wrapper.acp.permission` audit events, structured `ContentBlock` attachments, and `/api/billing/usage` reporting.
  - Tested in `apps/agent-runner/src/wrapper-harness/acp.test.ts`.

### [x] B5. Per-agent input broker / model router (pluggable protocol adapters)
- **Trello card:** [Automatic task-specific model routing for Nest, powered by OrgOps](https://trello.com/c/ZjnIN3Qt/192-automatic-task-specific-model-routing-for-nest-powered-by-orgops) *(moved to `done wk 49`)*
- **Implemented:**
  - Migration `packages/db/migrations/058_agent_policies_and_router.sql` (`agents.model_router_json`), schemas in `packages/schemas/src/agent-policies.ts`, and `apps/agent-runner/src/model-router.ts` supporting `llm`, `system-one` (TypeSafe System One & OpenRouter Decisions), and generic `http` adapters with deterministic capability pre-filtering, turn-scoped override, `agent.turn.model_routed` telemetry, and broker billing.
  - Tested in `apps/agent-runner/src/model-router.test.ts`.

---

## Middle Tasks

### [x] M1. Wrapped agent skills via invite bootstrap & Skills API
- **Trello cards:** [feedback TMG 2026-11-04](https://trello.com/c/O7Z9vyLx/168-feedback-tmg-2026-11-04), [Dany feedback 2026-10-23](https://trello.com/c/uFwyb5zY/177-dany-feedback-2026-10-23) *(checklist items completed)*
- **Implemented:**
  - Migration `060_agent_invite_skills.sql` (`agent_invites.enabled_skills_json`), `GET /api/skills/:name` & `GET /api/skills/:name/files/*` accessible to `SCOPED` runner tokens, `wrappedInviteBootstrap()` & `docs/WRAPPED_AGENT_INVITES.md` updates, `ORGOPS_WRAPPED_ATTACHMENTS_JSON` delivery in `command.ts`, and `admin-ui` skill assignment on wrapped agents/invites.
  - Tested in `apps/api/src/routes/skills.test.ts`.

### [x] M2. Full turn recovery & restart survival
- **Trello card:** [feedback TMG 2026-11-04](https://trello.com/c/O7Z9vyLx/168-feedback-tmg-2026-11-04) *(checklist item completed)*
- **Implemented:**
  - `apps/agent-runner/src/orphaned-turns.ts` (`findOrphanedTurns`, `reconcileOrphanedTurns`, idempotent `recoverTriggerEvent`) + `apps/agent-runner/src/drain.ts` (graceful `SIGTERM`/`SIGINT` drain with `ORGOPS_RUNNER_DRAIN_MS` and atomic `runner-draining`/`runner-drained` markers) + `channel-loop.ts` `awaitIdle()` & `inFlightBatches()`.
  - Tested in `apps/agent-runner/src/plugins-and-recovery.test.ts`.

### [x] M3. Per-agent native tool restrictions (non-breaking migration)
- **Trello card:** [feedback TMG 2026-11-04](https://trello.com/c/O7Z9vyLx/168-feedback-tmg-2026-11-04)
- **Implemented:**
  - Migration `058_agent_policies_and_router.sql` (`agents.tool_policy_json`), `TOOL_PROFILE_PRESETS` & fail-closed matching in `packages/schemas/src/agent-policies.ts`, enforcement in `apps/agent-runner/src/tools/index.ts`, and anti-escalation checks in `apps/agent-runner/src/tools/agents.ts`.
  - Tested in `apps/agent-runner/src/tools/policy.test.ts`.

### [x] M4. Unified notifications inbox (humans + agents) & per-channel settings
- **Trello card:** [feedback Boris 2026-10-30](https://trello.com/c/n8P4fNeF/162-feedback-boris-2026-10-30) *(moved to `done wk 49`)*
- **Implemented:**
  - Migration `059_notifications.sql` (`channel_subscriptions.notify_mode`, `notifications` table), `apps/api/src/routes/notifications.ts` wired via `registerEventObserver`, live WS `notification.created` push, runner tools `events_notifications_list`/`events_notifications_read`, and `apps/user-ui/src/NotificationsBell.tsx`.
  - Tested in `apps/api/src/routes/notifications.test.ts`.

### [x] M5. Billing price-table auto-update & sorting
- **Trello card:** [feedback Boris 2026-10-30](https://trello.com/c/n8P4fNeF/162-feedback-boris-2026-10-30) *(moved to `done wk 49`)*
- **Implemented:**
  - Deterministic OpenRouter + optional custom feed sync (`apps/api/src/billing-price-sync.ts`, `POST /api/billing/prices/sync`, `GET /api/billing/prices/sync/status`, daily background refresh) and interactive search + column sorting in `apps/admin-ui/src/screens/BillingScreen.tsx`.
  - Tested in `apps/api/src/routes/billing.test.ts`.

### [x] M6. Event cleanup / retention
- **Trello card:** [feedback TMG 2026-11-04](https://trello.com/c/O7Z9vyLx/168-feedback-tmg-2026-11-04)
- **Implemented:**
  - Migration `061_event_retention_indexes.sql`, batched yielding retention engine (`apps/api/src/event-retention.ts`) pruning expired telemetry/process output and unlinking spilled payload blobs while preserving failures, messages, usage, pending receipts, and newest prompts; `POST /api/admin/retention/run`.
  - Tested in `apps/api/src/event-retention.test.ts`.

### [x] M7. AWS Bedrock model support
- **Trello card:** [feedback TMG 2026-11-04](https://trello.com/c/O7Z9vyLx/168-feedback-tmg-2026-11-04)
- **Implemented:**
  - Native AWS Bedrock Converse API client (`packages/llm/src/bedrock.ts`) supporting both Bedrock Bearer tokens (`AWS_BEARER_TOKEN_BEDROCK`) and full AWS SigV4 signing (`AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` + optional `AWS_SESSION_TOKEN`), colon-preserving `provider:model` parsing in `packages/llm/src/index.ts`, capability inference in `packages/schemas/src/model-capabilities.ts`, and seeded Bedrock pricing in `apps/api/src/provider-prices.json`.
  - Tested in `packages/llm/src/bedrock.test.ts`.

### [x] M8. Channel kill switch verification & completion
- **Trello card:** [feedback Dany's 2026-11-03](https://trello.com/c/aQLOC6IM/165-feedback-danys-2026-11-03) *(checklist item completed)*
- **Implemented:**
  - `POST /api/channels/:id/stop` (cancels all running agent turns in a channel) & `GET /api/channels/:id/active-turns` in `apps/api/src/routes/turns.ts`.
  - Propagated `abortSignal` to wrapped agents (`command.ts` subprocess termination + `acp.ts` `session/cancel`).
  - Added header **Stop** kill-switch button in `apps/user-ui/src/App.tsx`.
  - Tested in `apps/api/src/routes/turns-and-marketplace.test.ts` and `apps/agent-runner/src/wrapper-harness/acp.test.ts`.

### [x] M9. Agent invites in `user-ui`
- **Trello card:** [feedback Dany's 2026-11-03](https://trello.com/c/aQLOC6IM/165-feedback-danys-2026-11-03) *(checklist item completed)*
- **Implemented:**
  - `apps/user-ui/src/AgentInvitesModal.tsx` accessible from the `user-ui` sidebar (**Invite agent**) for creating, copying onboarding prompts, reissuing, and revoking invites with channel & skill selection.

### [x] M10. Inline sensitive-data hiding
- **Trello card:** [feedback Boris 2026-10-30](https://trello.com/c/n8P4fNeF/162-feedback-boris-2026-10-30) *(moved to `done wk 49`)*
- **Implemented:**
  - `apps/user-ui/src/inlineSensitiveMarkdown.ts` (`||secret||`, `<sensitive>`, `<orgops-sensitive>`, auto-masking known secret patterns), `apps/user-ui/src/InlineSensitiveSpan.tsx` (inline reveal/copy chip), and composer shortcut (`Cmd/Ctrl+Shift+H` & `+` menu).
  - Tested in `apps/user-ui/src/inlineSensitiveMarkdown.test.ts`.

---

## Small Tasks

### [x] S1. Configurable shell env allow/deny policy (whitelist/blacklist)
- **Implemented:** `shell_env_policy_json` (migration `058`), `packages/schemas/src/agent-policies.ts`, `buildShellEnv` in `apps/agent-runner/src/tools/shell.ts`, tested in `apps/agent-runner/src/tools/policy.test.ts`.

### [x] S2. Pass large inputs to wrapped agents via file
- **Implemented:** `ORGOPS_WRAPPED_MESSAGE_FILE` & `ORGOPS_WRAPPED_MESSAGE_TRUNCATED` in `apps/agent-runner/src/wrapper-harness/command.ts`, tested in `apps/agent-runner/src/wrapped-runtime.test.ts`.

### [x] S3. Cap oversized event payloads in memory upkeep
- **Implemented:** `clipMiddle`, `capPayloadStrings`, `capEventPayload` in `apps/agent-runner/src/context-maintenance.ts`, tested in `apps/agent-runner/src/context-maintenance.test.ts`.

### [x] S4. Validation error when targeting an agent not in the channel
- **Implemented:** `targetAgentMembershipError` in `apps/api/src/routes/events.ts`, tested in `apps/api/src/app.test.ts`.

### [x] S5. Admin UI agent-invite validation visibility
- **Implemented:** Inline `role="alert"` error banners inside the create drawer in `apps/admin-ui/src/screens/AgentInvitesScreen.tsx` *(Trello item checked)*.

### [x] S6. Drag & drop files onto message input
- **Implemented:** Drag-and-drop composer target with `.is-drag-over` highlight in `apps/user-ui/src/App.tsx` & `styles.css`.

### [x] S7. Persist draft message input per channel across reloads
- **Implemented:** Per-channel draft persistence in `localStorage` (`orgops.user-ui.channelDrafts.v1`) in `apps/user-ui/src/App.tsx`.

### [x] S8. Auto-load new UI builds without hard cache reload
- **Implemented:** Emitted `version.json` + no-cache headers in both `vite.config.ts` and idle auto-reload / `vite:preloadError` recovery in `versionCheck.ts` for `user-ui` and `admin-ui`.

### [x] S9. Fix zoomed `user-ui` clipping on long channel names
- **Implemented:** Responsive wrapping, `min-width: 0`, `clamp()` title sizing, and safe line-heights in `apps/user-ui/src/styles.css` + header `title` tooltip.

---

## Out of Scope / Moved / Deferred (for traceability)

| Item | Trello card | Disposition |
|---|---|---|
| Office files text extraction | [feedback TMG 2026-11-04](https://trello.com/c/O7Z9vyLx/168-feedback-tmg-2026-11-04) | Move to Nest as a skill (not OrgOps core). |
| YouTube API upload skill | [feedback Dany's 2026-11-03](https://trello.com/c/aQLOC6IM/165-feedback-danys-2026-11-03) | Move to Nest's skills. |
| Assista Cursor Dev preview/sandbox | [get a new preview/sandbox support for Assista Cursor Dev](https://trello.com/c/ki2o1gJu/197-get-a-new-preview-sandbox-support-for-assista-cursor-dev) | Handled via custom skill on `orgops.exe.xyz`. |
| Model benchmarking & capabilities package | [self-hosted models support](https://trello.com/c/at3i9RNb/159-self-hosted-models-support) | Deferred for later (separate `model-capabilities` package + `model-bench` app). |
| QA agent | [feedback Dany's 2026-11-03](https://trello.com/c/aQLOC6IM/165-feedback-danys-2026-11-03) | Deferred (already handled on Nest). |
| Leon agent (FairLight dashboards, DB/KB skill, Slack bot) | [Leon agent 2026-11-01](https://trello.com/c/Y0wSMzGK/163-leon-agent-2026-11-01) | Deferred (will resolve on `orgops.exe.xyz`). |
| Convert FairLight Agent to OrgOps Classic | [convert FairLight Agent to OrgOps](https://trello.com/c/vMi0ZvnD/65-convert-fairlight-agent-to-orgops) | Deferred for later. |
| Nest agent config updates (coordination skill, DevOps/Linode, Kimi, NestSystem) | [Dany feedback 2026-10-23](https://trello.com/c/uFwyb5zY/177-dany-feedback-2026-10-23) | Skipped (already in motion/done). |
| Company AI API key on ATLE's site | [feedback Dany's 2026-11-03](https://trello.com/c/aQLOC6IM/165-feedback-danys-2026-11-03) | Deferred for later. |
| Screenshot-only feedback | [Boris feedback 2026-10-23](https://trello.com/c/jCFq7FX1/178-boris-feedback-2026-10-23) | Archived / outdated. |
| TGS PoC/demo | [TGS PoC/demo](https://trello.com/c/32sQP946/182-tgs-poc-demo) | Non-engineering / awaiting reply from Jazz. |
| Approval before paid work, multi-repo sandboxes, independent review loop, product pollers | [feedback TMG 2026-11-04](https://trello.com/c/O7Z9vyLx/168-feedback-tmg-2026-11-04) | Out of OrgOps core — product/plugin layer (Nikolay will open a separate card if anything generic is needed). |
