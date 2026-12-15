# Plan: refactor `apps/user-ui/src/App.tsx` to DDD + hexagonal architecture

Handover document for the agent that does this work. Read it fully before you start.

## 0. Context

| Item | Value |
|---|---|
| Repository | `/Users/tsvetan/Projects/orgops` |
| Base | branch `run-3` (commit `3e3ed36`). Line numbers below refer to this commit. `main` is 121 commits ahead and its `App.tsx` is 5,435 lines; do not mix the two. |
| Target file | `apps/user-ui/src/App.tsx`: 3,070 lines, 674 branch points, 7 of its 18 commits are fixes |
| Tests today | **None** for user-ui. `src/characterisation/` and `src/test/` hold only empty `.claude/` folders. |
| Goal | Same behaviour, split into bounded contexts with domain / application / ports / adapters / ui layers. Easy to change one area without reading the rest. |
| Non-goals | No new features, no visual changes, no CSS refactor (`styles.css` stays as is), no API changes, no changes outside `apps/user-ui` except test tooling and lockfile. |

### Owner's engineering rules (from `~/.claude/CLAUDE.md`, binding)

- TypeScript strict. No `any`. No type assertions without a written reason.
- `type` for data, `interface` only for behaviour contracts (ports are interfaces).
- Immutable data, pure functions, no nested if/else (early returns), max two levels of nesting.
- No comments in code. Self-documenting names.
- Options objects for functions with more than one parameter.
- Zod schemas at trust boundaries (HTTP and WebSocket payloads).
- Tests verify behaviour through public APIs. Factory functions for test data, no `let` / `beforeEach`.
- Commit before each refactor step. Conventional commits. One working state per commit.

### How tests apply to this refactor (owner's decision)

Characterisation tests are the safety net. Phase 0 adds whole-app smoke tests, and each bounded-context phase starts by characterising that context (step 1 of the template in section 3.1). **Do not write new unit tests for code you only move.** Moved code is covered by the characterisation tests. Write new tests (TDD, red first) only for genuinely new behaviour, for example a Zod boundary schema that rejects input the old code accepted, or the architecture test created in phase 1.

A characterisation test must not change after the step that wrote it, except to fix a test that was wrong. If you need to change one, stop and say why in the commit message.

## 1. What is inside `App.tsx` today

### 1.1 Module-level pure helpers (lines 20 to 590)

All of these are pure or nearly pure. They are the seed of the domain layer.

| Lines | Functions / constants | Target context |
|---|---|---|
| 20 to 110 | `MARKDOWN_HINT_RE`, `URL_RE`, `formatTime`, `messageText`, `SensitiveMessagePayload`, `sensitiveMessagePayload`, `isHiddenUiActionMessage`, `shouldRenderMarkdown`, `sourceLabel`, `messageRole`, `messageDisplayTime` | conversation |
| 112 to 183 | `DIRECT_CHANNEL_KINDS`, `CHANNEL_GROUPS`, `ChannelGroupId`, `normalizedSubscriberType`, `isDirectChannel`, `isHumanAgentDirectChannel`, `channelHasHumanParticipant`, `isLifecycleChannel`, `lifecycleAgentName`, `channelGroupId` | channels |
| 121 to 151 | `UploadedAttachment`, `PendingAttachment`, `MessageAttachment`, `WsServerEventMessage` | composer (attachments), realtime (ws message) |
| 185 to 380 | `isTraceEvent`, `shortJson`, `traceTitle`, `traceDetail`, `turnFailureText`, `classifyTurnFailure`, `traceChipCode`, `traceChipTone` | conversation (agent activity trace) |
| 381 to 500 | `participantDisplayName`, `channelDisplayName`, `channelLabel`, `participantName`, `participantType`, `shareTypeLabel`, `channelHasHumanShare`, `isSharedChannelForUser`, `participantAgentStatus`, `channelMatchesQuery`, `canManageUserChannel`, `channelHasTeamParticipant`, `channelVisibleToUserUi`, `agentVisibleToUserUi` | channels (visibility and naming rules) |
| 501 to 530 | `readLinkedChannelId`, `readPendingShareToken`, `updateChannelDeepLink`, `consumeShareToken` | **adapter** (browser location), not domain: they touch `window.location` / `history` |
| 530 to 560 | `adaptiveMessageBatchSize`, `mergeEventsChronologically` | conversation (`adaptiveMessageBatchSize` reads `window`; split the rule from the read) |
| 562 to 595 | `createLocalAttachmentId`, `parseMessageAttachments`, `formatAttachmentSize` | composer (attachments) |

### 1.2 The `App` component (lines 596 to 3070)

- **21 refs** (lines 597 to 616). Most mirror state so WebSocket callbacks avoid stale closures (`channelsRef`, `usernameRef`, `userIdRef`, `viewerTeamIdsRef`, `activeChannelIdRef`), plus per-channel watermarks (`lastSeenByChannelRef`, `lastLoadedMessageAtByChannelRef`, `lastLoadedTimelineAtByChannelRef`), WebSocket state, and race guards (`messageFetchSeqRef`, `loadingChannelIdRef`).
- **56 `useState`** (lines 617 to 682), mixing session, directory data, active conversation, dialog flags, form drafts and busy flags.
- **Derived data** (`useMemo`, lines 684 to 850): `activeChannel`, `visibleTimelineEvents`, `timelineItems`, `offlineAgentNames`, `agentIsThinking`, `viewerTeamIds`, `visibleChannels`, `activeChannels`, `archivedChannels`, `visibleChannelAgentNames`, `visibleAgents`, `filteredChannels`, `filteredArchivedChannels`, `groupedChannels`, `selectedConversationAgentRecords`, `agentSuggestions`.
- **Use-case functions** (lines 857 to 2013): `handleRevealSensitive`, `handleHideSensitive`, `selectChannel`, `loadSession`, `loadShell`, `loadMessages`, `handleLoadOlderMessages`, `loadMessageNotifications`, `handleIncomingRealtimeEvent`, `handleLogin`, `handleLogout`, `handlePasswordUpdate`, `handleSubmit` (send message), `refreshChannels`, `handleStartConversation`, `handleDeleteChannel`, `handleSaveChannelSettings`, `handleAddParticipant`, `handleRemoveParticipant`, `handleAddShare`, `handleRemoveShare`, `handleCopyShareLink`, `uploadSingleFile`, `uploadFiles`, `handlePickFiles`, `handleComposerPaste`, plus scroll helpers.
- **19 `useEffect`** (lines 1323 to 2024): session bootstrap, shell load, reset on channel switch, message load, forced scroll, notifications, WebSocket connect / reconnect, topic sync, polling fallback, Cmd+K shortcut, `popstate` deep links, textarea resize.
- **JSX** (lines 2026 to 3070): loading screen, login screen, password-change screen, then the app shell: sidebar (2127), workspace header (2250), timeline (2284), composer (2551), activity panel (2657), and three dialogs: start conversation (2717), participants (2819), channel settings (2970).

### 1.3 Outbound dependencies

HTTP through `apiFetch` / `apiJson` in `src/api.ts`:

| Area | Endpoints |
|---|---|
| Session | `GET /api/auth/me`, `POST /api/auth/login`, `POST /api/auth/logout`, `PATCH /api/auth/profile` |
| Directory | `GET /api/channels?includeArchived=1`, `GET /api/agents`, `GET /api/humans`, `GET /api/teams/me` |
| Channels | `POST /api/channels`, `POST /api/channels/direct/human-agent`, `PATCH`/`DELETE /api/channels/:id`, `POST /api/channels/:id/{archive,unarchive}`, `/subscribe`, `/unsubscribe`, `/share`, `/unshare`, `/share-link`, `POST /api/channel-share-links/:token/claim` |
| Events | `GET /api/events?channelId=&type=|typePrefix=&limit=&order=desc` (7 parallel queries per load), `GET /api/events?type=message.created&limit=100`, `POST /api/events`, `POST /api/events/:id/reveal-sensitive` |
| Files | `POST /api/files`, `GET /api/files/:id`, `GET /api/files/:id/meta` |

Read the exact methods and bodies from the code before you write adapters; the table is a map, not a contract.

WebSocket: `new WebSocket(wsUrl())`, messages `{type:"subscribe"|"unsubscribe", topic:"channel:<id>"}` out and `{type:"event", data: EventRow}` in.

Browser: `window.location`, `history.pushState/replaceState`, `popstate`, `keydown`, `resize`, `requestAnimationFrame`, `navigator.clipboard`.

## 2. Target architecture

### 2.1 Bounded contexts

| Context | Owns | Key language |
|---|---|---|
| `identity` | Session, login, logout, forced password change | Session, Viewer (id, username, team ids) |
| `directory` | Channels, agents, humans, teams as the viewer sees them; visibility, grouping, search, archive filter, deep link and share-link claim on load | Channel, ChannelGroup, Participant, Share, visibility rule |
| `conversation` | The active channel's timeline: messages, agent activity trace, pagination, unread counts, realtime merge, sensitive reveal | Timeline, TimelineItem, TraceEvent, Watermark, UnreadCount |
| `composer` | Draft, attachments, upload, send | Draft, PendingAttachment, OutgoingMessage |
| `channel-admin` | Start conversation, participants, shares, share link, visibility, archive, delete | ConversationRequest, ParticipantChange, ShareChange |
| `realtime` | WebSocket connection, topic subscriptions, reconnect, polling fallback | Topic, Feed |

`realtime` is infrastructure that serves `conversation` and `directory`. It has a port and an adapter but no domain of its own.

C4 diagrams of the end state (system context, containers, bounded contexts, and the layers inside one context) are in [user-ui-hexagonal-c4.md](user-ui-hexagonal-c4.md).

### 2.2 Layers and dependency rule

```
ui  ──▶  application  ──▶  domain
 │            │
 │            └──▶ ports (interfaces)  ◀── adapters (http, ws, browser)
 └──▶ app/composition-root wires adapters into ports
```

- **domain**: pure TypeScript. No React, no `fetch`, no `window`, no `Date.now()` (pass time in). Types, rules, pure reducers.
- **ports**: TypeScript `interface`s per context, for example `ChannelGateway`, `EventGateway`, `SessionGateway`, `FileGateway`, `RealtimeFeed`, `LocationPort`, `ClipboardPort`.
- **adapters**: implement ports. `http/` (uses `api.ts`, parses responses with Zod), `ws/`, `browser/` (location, history, clipboard).
- **application**: use cases as plain async functions that take `{ ports, input }` (options objects) and return `Result` values or the next state. No React.
- **ui**: React hooks that bind application functions to state (`useReducer` with domain reducers), and components per screen region. Hooks get ports from a React context provided by the composition root.
- **app**: `App.tsx` (thin), `composition-root.ts` (builds adapters), `PortsProvider`.

### 2.3 Target folder layout

```
apps/user-ui/src/
  app/
    App.tsx                     # < 150 lines: auth gate + layout
    composition-root.ts         # builds real adapters
    ports-context.tsx           # React context for ports
  shared/
    domain/result.ts            # Result<T, E>
    domain/ids.ts               # branded ChannelId, EventId, AgentName, HumanId
    ui/                         # small shared components (Notice, Dialog shell)
  identity/{domain,application,ports,adapters,ui}/
  directory/{domain,application,ports,adapters,ui}/
  conversation/{domain,application,ports,adapters,ui}/
  composer/{domain,application,ports,adapters,ui}/
  channel-admin/{domain,application,ports,adapters,ui}/
  realtime/{ports,adapters,ui}/
  api.ts, config.ts             # stay; used only by adapters
  JsonRenderBlock.tsx, OrgopsSecretInput.tsx, jsonRenderMarkdown.ts, secretInputMarkdown.ts
                                # move into conversation/ in phase 6
  main.tsx, styles.css          # unchanged except the App import path
```

Rules: a context may import another context's `domain` types only through that context's `index.ts`. No context imports another context's `adapters` or `ui`. Files stay under 300 lines; functions under 30 lines where practical.

## 3. Phases

The work is cut **by bounded context**. Each phase delivers one context end to end, as a vertical slice through all its layers, while the rest of `App.tsx` keeps working. After each phase `App.tsx` is smaller and one more context lives in its own folder. A phase is a sequence of small steps; **each step is one commit** with the tests, `npm run --workspace @orgops/user-ui lint` (tsc) and `npm run user-ui:build` green. Never start a step with a red suite.

| Phase | Bounded context | Why this order | Status |
|---|---|---|---|
| 0 | Foundation (no context) | Test tooling, whole-app smoke tests and the shared kernel, so phase 1 has a safety net | **Done** (2026-12-15) |
| 1 | `identity` | Smallest context. Proves the pattern (ports provider, composition root, architecture test) at low risk | **Done** (2026-12-15) |
| 2 | `directory` | Every other context needs channels, the viewer's visibility rules and the active channel | **Done** (2026-12-15) |
| 3 | `channel-admin` | Depends only on `directory`; mostly forms and dialogs | Not started |
| 4 | `composer` | Small, self-contained: draft, attachments, send | Not started |
| 5 | `realtime` | Infrastructure that `conversation` consumes; isolate it before touching the timeline | Not started |
| 6 | `conversation` | Largest and riskiest; done last, when the pattern is proven and everything around it is extracted | Not started |
| 7 | App shell and clean-up | Thin `App.tsx`, remove temporary bridges, final checks | Not started |

### 3.1 Step template for phases 1 to 6

Every bounded-context phase uses the same seven steps. Skip a step only if the context has nothing for it, and say so in the commit message.

1. **Characterise.** Write this context's scenarios from the catalogue in section 3.4 as tests through the rendered `App`. They must pass against the current code. No production change in this step. Then break one rule of the context on purpose, check that a test fails, and revert.
2. **Domain.** Move this context's pure helpers and the pure parts of its `useMemo` selectors into `<context>/domain/`. Options objects for multi-parameter functions. No behaviour change.
3. **Boundary.** Add Zod schemas for this context's HTTP payloads (new behaviour, so TDD: a failing test with a malformed payload first), the port `interface`, and the HTTP adapter. Register the adapter in `app/composition-root.ts`. Replace this context's `apiJson` / `apiFetch` calls in `App.tsx` with port calls through `usePorts()`.
4. **Application.** Write this context's use cases as plain functions taking `{ ports, ...input }` and returning `Result` or a state transition, and one pure reducer with a discriminated-union action type. `App.tsx` calls them.
5. **Hook.** Create `use<Context>()`, which owns the reducer, effects and refs of this context. Delete those `useState`, `useEffect` and `useRef` lines from `App.tsx`. Cross-context wiring goes into `app/use-workspace.ts`, which grows phase by phase.
6. **UI.** Move this context's JSX into components under `<context>/ui/`. Keep DOM structure and class names identical so `styles.css` still applies. `App.tsx` renders the components.
7. **Close.** Extend the architecture test to cover the new context (phase 1 creates the test), add the context to `apps/user-ui/README.md`, and record the new `App.tsx` line count in the commit message.

While a phase is in progress, the untouched contexts stay in `App.tsx`. They read values from the new hooks through plain props or variables. That is expected; phase 7 removes the bridges.

### 3.2 Phase 0: foundation

**Status: done (2026-12-15).** Commits `f30adfd` (tooling), `1cf1688` (test support), `7c0a0ec` (whole-app smoke tests), `c3a30fd` (shared kernel and ports provider). User-ui tests, `lint` and `build` pass. Notes for later phases:

- jsdom is pinned to 27, because jsdom 28 and later need undici 7 and the root `overrides` force undici 6.
- `npm install` on macOS drops other platforms' optional binaries (rolldown, lightningcss) from `package-lock.json` and can raise TypeScript to 5.9.3. Restore those entries from the previous lockfile before you commit, and check with `npm ci --dry-run`.
- The root `npm test` also collects `.claude/worktrees/**`, and `packages/db` and `packages/skills` fail in the sandbox. These failures existed before phase 0.
- Test support is in `src/test-support/`: `startFakeBackend()` (MSW), `fakeWebSockets`, the factories, and `renderApp()` (StrictMode plus `PortsProvider`).

Small steps, one commit each:

1. **Tooling.** Add dev dependencies to `apps/user-ui`: `vitest`, `jsdom`, `@testing-library/react`, `@testing-library/user-event`, `@testing-library/jest-dom`, `msw`. (`node_modules/@testing-library` exists but is empty, and `vitest` is only a root dependency.) Add `apps/user-ui/vitest.config.ts` with `environment: "jsdom"` and a `test` script. Make the root `npm test` still run everything: the root `/vitest.config.ts` runs all tests in the Node environment today, so use a Vitest `projects` / workspace entry for user-ui.
2. **Test support.** `src/test-support/`: a setup file (MSW server, jest-dom, stubs for `scrollTo` and `requestAnimationFrame`), `fake-websocket.ts` (records sent frames; a test can push messages and close the socket), `factories.ts` (`aChannel`, `anAgent`, `aTeam`, `anEvent`, `aMessageEvent`, `aTraceEvent`, `aSession`, each taking `Partial<T>` overrides) and `server.ts` (MSW handlers for every endpoint in section 1.3, backed by an in-memory fixture).
3. **Whole-app smoke tests.** Four end-to-end characterisation tests that cross every context: sign in; open a channel and see its messages; send a message and see it appear through the fake WebSocket; sign out. These guard the contexts that are not yet characterised.
4. **Shared kernel and wiring.** `shared/domain/result.ts`, `shared/domain/ids.ts` (branded `ChannelId`, `EventId`, `AgentName`, `HumanId`), an empty `app/composition-root.ts`, `app/ports-context.tsx` with `PortsProvider` and `usePorts()`, and `main.tsx` wrapping `App` in the provider. No behaviour change.

### 3.3 Phases 1 to 6: what each context takes out of `App.tsx`

Line numbers are on `run-3`. Use them to find the code; the step template in 3.1 says what to do with it.

#### Phase 1: `identity`

| Kind | Items |
|---|---|
| Helpers | none |
| State | `username`, `userId`, `loginUsername`, `loginPassword`, `mustChangePassword`, `newPassword`, `confirmPassword`, `authenticated`, `authLoading` (lines 641 to 649) |
| Functions | `loadSession` (901), `handleLogin` (1521), `handleLogout` (1543), `handlePasswordUpdate` (1573) |
| Effects | session bootstrap and document title (1323) |
| JSX | loading screen, login screen, password-change screen (2026 to 2125) |
| Endpoints | `/api/auth/me`, `/api/auth/login`, `/api/auth/logout`, `/api/auth/profile` |
| Port | `SessionGateway` |
| Exposes | a `Viewer` (`id`, `username`) and a `sessionReady` flag (authenticated and no forced password change). Other contexts read these instead of `authenticated`, `mustChangePassword`, `username`, `userId` |
| Scenarios | 1 to 4 |
| Also in this phase | create the architecture test (TDD: first a failing test with a deliberately bad import in a fixture folder, then the rule): `domain/` may not import React, `adapters/`, `ui/`, `api.ts`, or use `window`, `document` or `fetch`; `application/` may not import React or adapters; a context may import another context only through its `index.ts` |

Watch: logout must still close the WebSocket. Today that happens because the realtime effect depends on `authenticated`; keep that dependency by passing `sessionReady`.

**Status: done (2026-12-15).** Commits `ab694f0` (characterise), `c5a31fd` (domain), `ad08db2` and `5a7d224` (boundary: port and adapter, then the Zod schema for `/api/auth/me`, test first), `9b4954f` and `a407e9b` (fake-backend fix and two tests that the step 4 sensing pass asked for), `e57f482` (application), `8993d0a` (hook), `0920e6e` (UI), and the close commit (architecture test, README). User-ui tests, `lint` and `build` pass; `App.tsx` is 2,884 lines (3,070 before). Notes for later phases:

- Step 1 uses the `write-characterisation-tests` skill (`.claude/skills/`). Its sensing pass found gaps again in step 4; run a short sensing pass after every step that rewrites logic, not only after step 1.
- The profile endpoint is `PATCH /api/auth/profile`, and its body `username` renames the user (empty: 400). The fake backend now does the same.
- `error` is still one state shared by all contexts. `useIdentity` takes a `reportError` callback instead of owning an error, because the login screen shows errors set by other contexts (for example after logout). Split it when a phase owns all of an error's writers.
- The other contexts read `sessionReady` (and `authenticated` where they checked it alone) from `useIdentity()`. The seven `!authenticated || mustChangePassword` guards are now `!sessionReady`.
- `app/use-workspace.ts` does not exist yet: identity had no cross-context state for it. `handleLogout` in `App.tsx` calls `identity.signOut()` and then resets the other contexts; move that reset when its state leaves `App.tsx`.
- The architecture test is `src/app/architecture.test.ts`; its rules are in `src/test-support/architecture-rules.ts`, and its fixture with one violation per file is in `apps/user-ui/architecture-fixtures/` (outside `src`, so tsc and the build ignore it). A new context is covered as soon as its folder exists; add a fixture file only for a new kind of rule. `app/`, `shared/`, `test-support/` and `characterisation/` are not contexts, so `app/composition-root.ts` may import adapters.
- In this worktree, `node_modules` was older than phase 0. If jest-dom, msw or jsdom are missing, run `npm ci --cache "$TMPDIR/npm-cache"` (the sandbox blocks `~/.npm`).
- Odd behaviour found so far is in [user-ui-findings.md](user-ui-findings.md).

#### Phase 2: `directory`

| Kind | Items |
|---|---|
| Helpers | 112 to 183 (channel kinds and groups), 381 to 500 (naming and visibility rules), 501 to 530 (deep link and share token, into `directory/adapters/browser-location.ts` behind a `LocationPort`) |
| State | `channels`, `agents`, `teams`, `humans`, `activeChannelId`, `collapsedChannelGroups`, `channelQuery`, `showArchivedChannels`, `mobileSidebarOpen`; refs `channelsRef`, `viewerTeamIdsRef` |
| Selectors | `activeChannel`, `viewerTeamIds`, `visibleChannels`, `activeChannels`, `archivedChannels`, `visibleChannelAgentNames`, `visibleAgents`, `filteredChannels`, `filteredArchivedChannels`, `groupedChannels` (684 and 759 to 837) |
| Functions | `selectChannel` (895), `loadShell` (922, including the share-link claim at 927 to 948), `refreshChannels` (1662) |
| Effects | shell load (1328), viewer team ids ref (760), `popstate` deep links (1505) |
| JSX | sidebar (2127 to 2248) |
| Endpoints | `/api/channels?includeArchived=1`, `/api/agents`, `/api/humans`, `/api/teams/me`, `/api/channel-share-links/:token/claim` |
| Ports | `DirectoryGateway`, `LocationPort` |
| Scenarios | 5 to 9, and 23 (reset on channel switch: the switch is a directory action; the reset itself stays in `use-workspace`) |

Watch: `loadShell` also calls `loadMessageNotifications({ initialize: true })` (987), which belongs to `conversation`. Until phase 6, call it from `use-workspace` after the directory has loaded, in the same order.

**Status: done (2026-12-15).** Commits `a234016` (characterise: 62 tests), `e0b8a45` (domain), `9c5c3e7` and `d778cb4` (boundary: shared gateway result, then `DirectoryGateway`, `LocationPort`, Zod schemas with the test first), `3eb9f89` (application and `useDirectory`), `dadabac` (sidebar UI), a test commit for realtime unread badges, and the close commit (README, this note). `App.tsx` is 2,393 lines (2,884 before the phase). User-ui tests, `lint` and `build` pass. Notes for later phases:

- `app/use-workspace.ts` still does not exist. `App.tsx` calls `directory.loadShell()` and then `loadMessageNotifications({ initialize: true })` inside one `try`, so `loading` stays true until both finish, as before. `loading` is also set by `handleStartConversation` and `handleDeleteChannel` (phase 3), so it stays in `App.tsx`.
- `loadShell()` returns `{ visibleAgents, claimFailure }`. `App.tsx` uses them to drop selected conversation agents that are no longer visible (phase 3 state) and to show a failed share-link claim. `useDirectory` owns no error state; `error` is still shared.
- `useDirectory` exposes `visibleChannelNow(channelId)`. The realtime handler (phase 5 and 6) uses it instead of the old `channelsRef`, `viewerTeamIdsRef`, `usernameRef` and `userIdRef`. It reads a ref that is updated in an effect, as the old refs were.
- `refreshChannels(requested?)` still throws on failure, because the phase 3 handlers catch around it. Keep that until they move.
- `GatewayResult` and `attempt` now live in `shared/`. Identity re-exports the types.
- The directory types (`Channel`, `Agent`, `Team`, ...) live in `directory/domain/types.ts` as `readonly` types and are re-exported from `src/types.ts`; phase 7 removes the re-export.
- `canManageChannel`, `shareTypeLabel`, `participantAgentStatus`, `participantName` and `participantType` stayed in `directory/domain`, because the participants card (conversation) and the dialogs (channel-admin) both use them. Phase 3 may move the ones only it uses.
- Not observable through the UI, so not pinned: the viewer-is-participant check inside the "direct" group rule, `claimedChannelId ?? linkedChannelId` and the `consumeShareToken(linkedChannelId)` fallback (all redundant, finding D-4), and the visibility check in `visibleChannelNow` (a hidden channel has no sidebar entry to show a badge).
- Accessible names of sidebar buttons have no space between the label and the count (`# random1`, `Channels1-`); the tests use that form.
- New behaviour: a malformed directory payload now fails the shell load with "Unexpected response from /api/...". `humans` and `teams` still fall back to an empty list on any failure.
- Odd behaviour found is in [user-ui-findings.md](user-ui-findings.md) (D-1 to D-4).

#### Phase 3: `channel-admin`

| Kind | Items |
|---|---|
| Helpers | `canManageUserChannel`, `shareTypeLabel`, `participantAgentStatus` (move from `directory` if they are only used here) |
| State | `conversationName`, `conversationDescription`, `conversationVisibility`, `selectedConversationAgents`, `agentSearchQuery`, `showConversationDialog`, `showParticipantsDialog`, `showChannelManageDialog`, `participantKind`, `participantValue`, `participantSubmitting`, `participantRemovingKey`, `shareKind`, `shareValue`, `shareSubmitting`, `shareRemovingKey`, `channelVisibilityDraft`, `updatingChannelVisibility`, `archiveDraft`, `shareLinkCopied` |
| Selectors | `selectedConversationAgentRecords`, `agentSuggestions` (838 to 850) |
| Functions | `addConversationAgent`, `removeConversationAgent`, `handleStartConversation`, `handleDeleteChannel`, `handleSaveChannelSettings`, `handleAddParticipant`, `handleRemoveParticipant`, `handleAddShare`, `handleRemoveShare`, `handleCopyShareLink` (1651 to 1907) |
| Effects | Cmd/Ctrl+K and Escape shortcut (1490) |
| JSX | participants card in the activity panel (2658 to 2701), start-conversation dialog (2717), participants dialog (2819), channel settings dialog (2970 to end) |
| Endpoints | `POST /api/channels`, `POST /api/channels/direct/human-agent`, `PATCH` / `DELETE /api/channels/:id`, archive and unarchive, `/subscribe`, `/unsubscribe`, `/share`, `/unshare`, `/share-link` |
| Ports | `ChannelAdminGateway`, `ClipboardPort` |
| Scenarios | 20 to 22 |

Watch: after a change, admin calls `directory`'s refresh. Expose `refreshChannels` from `useDirectory()` and pass it in; do not import directory internals.

#### Phase 4: `composer`

| Kind | Items |
|---|---|
| Helpers | `UploadedAttachment`, `PendingAttachment` (121 to 139), `createLocalAttachmentId`, `formatAttachmentSize` (562 to 595) |
| State | `draft`, `pendingAttachments`, `sending`; refs `fileInputRef`, `composerTextareaRef` |
| Functions | `handleSubmit` (1606), `uploadSingleFile`, `uploadFiles`, `handlePickFiles`, `resizeComposerTextarea`, `handleComposerPaste` (1910 to 2013) |
| Effects | textarea resize (2014, 2018) |
| JSX | composer and attachment chips (2551 to 2656) |
| Endpoints | `POST /api/events`, `POST /api/files` |
| Ports | `MessageSender`, `FileGateway` (upload side) |
| Scenarios | 18, 19 |

Watch: `parseMessageAttachments` and `MessageAttachment` are about *rendering received* attachments, so they go to `conversation` in phase 6, not here.

#### Phase 5: `realtime`

| Kind | Items |
|---|---|
| Types | `WsServerEventMessage` (147) |
| State | `wsConnected`; refs `wsRef`, `wsSubscribedTopicsRef`, `wsReconnectTimerRef`, `wsShouldReconnectRef`, `wsReconnectAttemptRef` |
| Effects | connect, reconnect with backoff, resubscribe on open (1384 to 1453); topic sync with visible channels (1455 to 1478); 10 s polling fallback while disconnected (1480 to 1488) |
| Port | `RealtimeFeed { connect(handlers): Disconnect; setTopics(topics: ReadonlySet<Topic>): void }`, handlers `onEvent`, `onConnectionChange` |
| Adapter | `realtime/adapters/websocket-feed.ts`, with a Zod schema for incoming frames (TDD) |
| Hook | `useRealtime({ sessionReady, topics, onEvent, onReconnected, onPoll })` |
| Scenarios | 24 to 26 |

Watch: until phase 6, `onEvent` still calls `handleIncomingRealtimeEvent` in `App.tsx`, and `onReconnected` / `onPoll` still call `loadMessages` and `loadMessageNotifications`. Pass them as stable callbacks (a `useLatest` ref), not closures over state, or unread counting breaks.

#### Phase 6: `conversation`

| Kind | Items |
|---|---|
| Helpers | 20 to 110 (message text, roles, markdown hint, sensitive payload), 185 to 380 (trace), 530 to 560 (batch size rule and chronological merge; split the `window` read into an adapter), `MessageAttachment`, `parseMessageAttachments` |
| State | `events`, `unreadCounts`, `hasNewMessagesBelow`, `messagesLoading`, `loadingOlderMessages`, `hasOlderMessages`, `expandedTraceEventId`, `sensitiveRevealPasswords`, `revealedSensitiveByEvent`, `revealingSensitiveEventId`, `sensitiveRevealErrors`, `loading`, `error` (split `error` per context if it is only set here) |
| Refs | `messagesPanelRef`, `activeChannelIdRef`, `lastSeenByChannelRef`, `lastLoadedMessageAtByChannelRef`, `lastLoadedTimelineAtByChannelRef`, `seenWsEventIdsRef`, `messageFetchSeqRef`, `loadingChannelIdRef`, `forceScrollToBottomOnLoadRef`, `usernameRef`, `userIdRef` |
| Selectors | `visibleTimelineEvents`, `timelineItems`, `offlineAgentNames`, `agentIsThinking` (690 to 758) |
| Functions | `handleRevealSensitive`, `handleHideSensitive` (857 to 894), scroll helpers, `newestMessageTime`, `newestTimelineEventTime`, `markChannelSeen`, `rememberWsEvent`, `loadMessages`, `handleLoadOlderMessages`, `loadMessageNotifications`, `handleIncomingRealtimeEvent` (995 to 1321), `handleMessagesScroll` (1882) |
| Effects | reset on channel switch (1333; the cross-context part moves to `use-workspace`), message load (1353), forced scroll after load (1366), notifications (1379) |
| JSX | workspace header (2250 to 2282), timeline (2284 to 2550), activity section (2702 to 2716) |
| Files to move | `JsonRenderBlock.tsx`, `OrgopsSecretInput.tsx` into `conversation/ui/`; `jsonRenderMarkdown.ts`, `secretInputMarkdown.ts` into `conversation/domain/` |
| Endpoints | `GET /api/events` (the seven timeline queries and the notifications query), `POST /api/events/:id/reveal-sensitive`, `GET /api/files/:id`, `GET /api/files/:id/meta` |
| Port | `ConversationGateway` with `fetchTimelinePage({ channelId, limit, before? })` wrapping the seven queries, `fetchRecentMessages`, `revealSensitive` |
| Scenarios | 10 to 17 |

Because this phase is the biggest, split steps 2, 4 and 6 into smaller commits where natural: for example trace rules, then timeline merge, then unread; timeline components, then header, then activity section.

Watch: all items in section 4. In particular keep the load race guard (`messageFetchSeqRef` plus "still the active channel?") as an explicit, named mechanism, and keep de-duplication of realtime events capped at 3000 ids, as a pure function over an immutable structure.

### 3.4 Characterisation scenario catalogue

Test through the rendered `App` only, with React Testing Library queries by role and label, the MSW API and the fake WebSocket. Pin today's behaviour, including behaviour that looks odd. One `it` per scenario, named for the behaviour. Prefer roles, text and `aria-*`; assert on a CSS class only where it is the only signal (for example a trace chip's tone). Use fake timers for 25 and 26.

**identity (phase 1)**
1. Shows the loading screen, then the login screen when `/api/auth/me` fails.
2. Successful login shows the workspace; failed login shows the server error text.
3. `mustChangePassword` shows the password-change form; mismatch and success paths.
4. Logout returns to the login screen and closes the WebSocket.

**directory (phase 2)**
5. Channels are grouped into Channels / Direct / Shared; groups collapse and expand.
6. Visibility: a private channel without the viewer, a team channel for a team the viewer is in, a shared channel, lifecycle channels; agents visible only when in a visible channel or owned by the viewer.
7. Search filters by name and participant; archived channels appear only when "show archived" is on.
8. Deep link `?channel=<id>` selects that channel; an archived linked channel turns on "show archived"; browser back (`popstate`) changes the active channel.
9. A pending share token is claimed on load and selects the claimed channel; a failed claim shows the error and still loads.
23. Switching channel resets dialogs, pending attachments and share form state.

**channel-admin (phase 3)**
20. Cmd/Ctrl+K opens the start-conversation dialog; Escape closes it; starting with selected agents creates the channel and selects it; direct human-agent conversation path.
21. Add and remove participants; add and remove shares; copy share link shows "copied".
22. Change visibility, archive and unarchive, delete a channel.

**composer (phase 4)**
18. Send a message (check the Enter / Shift+Enter behaviour in the code); the draft clears; sending is disabled while busy.
19. Pick, paste and upload files; attachment chips show size; remove a pending attachment; upload failure surfaces.

**realtime (phase 5)**
24. On connect, the client subscribes to `channel:<id>` for every visible channel; when channels change it subscribes new topics and unsubscribes removed ones.
25. On close, it reconnects after `min(5000, 400 * 2^attempt)` ms; on reopen it resubscribes and reloads the active channel.
26. While disconnected, it polls the active channel and notifications every 10 s.

**conversation (phase 6)**
10. Selecting a channel loads messages from the seven event queries, merged in time order; hidden UI-action messages are not shown.
11. Trace events render with the right title, chip code and tone; expanding one shows its detail; turn failures are classified.
12. "Load older messages" prepends older events and hides when there are no more.
13. A realtime message in the active channel appears once (duplicate event ids ignored); if scrolled up, the "new messages below" control shows.
14. A realtime message in another visible channel raises its unread count; opening the channel clears it; archived or invisible channels do not count.
15. Sensitive message: reveal with a password shows the content; a wrong password shows the error; hide hides it again.
16. Markdown, json-render blocks, secret-input blocks and attachments render (one smoke test each).
17. "Agent is thinking" and offline-agent indicators.

### 3.5 Phase 7: app shell and clean-up

1. Move the remaining coordination into `app/use-workspace.ts` and the layout into `app/App.tsx` (under 150 lines: auth gate, `use-workspace`, layout). Point `main.tsx` at it. Delete `src/App.tsx`.
2. Remove the temporary bridges added during phases 1 to 6 and the re-exports from `src/types.ts`.
3. Check that no file in `apps/user-ui/src` is over 300 lines (except `styles.css`, and `JsonRenderBlock.tsx` if splitting it is out of scope; say so).
4. Final checks: every characterisation test (unchanged since it was written), root `npm test`, user-ui `lint` and `build`, and a manual smoke run (`npm run dev:all`, sign in on `http://localhost:5190`, open a channel, send a message, check realtime from a second tab).

## 4. Behaviour that is easy to break

Each of these has a characterisation scenario (section 3.4). Check them by hand after phases 5, 6 and 7.

1. **Stale closures in WebSocket callbacks.** Today refs mirror state (`channelsRef`, `usernameRef`, `userIdRef`, `viewerTeamIdsRef`, `activeChannelIdRef`). If callbacks capture state instead, unread counting and visibility checks silently use old data.
2. **Load race.** `loadMessages` drops a response if a newer load started or the active channel changed (`messageFetchSeqRef`, lines 1056 and 1087). Losing this shows the wrong channel's messages after fast switching.
3. **Seven-query timeline merge.** Order and de-duplication come from nested `mergeEventsChronologically` calls (lines 1090 to 1100). Keep the result order exactly.
4. **Watermarks.** `lastSeenByChannel`, `lastLoadedMessageAtByChannel` and `lastLoadedTimelineAtByChannel` drive unread counts and "new messages below". They are updated from three places: initial notifications, realtime events and message loads.
5. **Reset on channel switch** (lines 1333 to 1351): 14 pieces of state are cleared.
6. **Scroll behaviour.** Double `requestAnimationFrame` scroll after load (1366 to 1377); near-bottom threshold of 80 px (1006).
7. **Reconnect** backoff and resubscribe, and the 10 s polling fallback that only runs while disconnected.
8. **React StrictMode** double-invokes effects in development. The WebSocket effect must clean up fully (it does today); keep that.
9. **Share token claim** happens before the directory load and must fall back on failure (lines 927 to 948).

## 5. Definition of done

- [ ] All characterisation tests pass, unchanged since the step that wrote them.
- [ ] Architecture test passes.
- [ ] No file in `apps/user-ui/src` over 300 lines (except `styles.css` and `JsonRenderBlock.tsx` if splitting it is out of scope; say so).
- [ ] No `any`, no unexplained `as`, no comments in new code.
- [ ] `npm test`, user-ui `lint` and `build` pass.
- [ ] Manual smoke test done and noted in the final commit or PR.
- [ ] README updated.

## 6. Working agreement for the executing agent

- Work on a new branch from `run-3`, for example `refactor/user-ui-hexagonal`. Do not push or open a PR unless the owner asks.
- One step from section 3.1 per commit; commit before each refactor step, as the owner's rules require. A phase is done only when its step 7 is committed.
- If a characterisation test fails after a move, the move changed behaviour: revert the step and make it smaller. Do not edit the test to make it pass.
- If you find a real bug while characterising, pin the current behaviour, note it in `docs/plans/user-ui-findings.md`, and leave the fix for a separate change.
- Stop and ask the owner if a phase needs a change outside `apps/user-ui` other than test tooling and the lockfile.
