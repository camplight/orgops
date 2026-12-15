# OrgOps User UI

Lightweight non-technical UI for OrgOps users. It connects to the OrgOps API and
keeps the surface intentionally small: channels, messages, active agents, and
recent activity.

## Run locally

Start the API, then run:

```bash
npm run user-ui:dev
```

Open `http://localhost:5190`.

The Vite dev server proxies `/api` and `/ws` to `http://localhost:8787`.
For a different API origin, set:

```bash
VITE_API_BASE_URL=https://example.com/api npm run user-ui:dev
```

Optional WebSocket override:

```bash
VITE_WS_BASE_URL=wss://example.com/ws npm run user-ui:dev
```

## Tests

```bash
npm run --workspace @orgops/user-ui test
```

- `src/characterisation/`: tests through the rendered `App`, the fake backend
  (MSW) and the fake WebSocket. They pin today's behaviour for the hexagonal
  refactor in `docs/plans/user-ui-hexagonal-refactor.md`; do not change one
  to make a refactor pass.
- `src/app/architecture.test.ts`: the layer rules below, checked on `src/` and
  on the fixture in `architecture-fixtures/`.
- `src/test-support/`: the fake backend, fake WebSocket, factories and
  `renderApp()`.

## Architecture

The UI is being split out of `src/App.tsx` into bounded contexts. Each context
has the same layers:

| Layer | Holds | May not |
|---|---|---|
| `domain/` | Types and pure rules | import React, `adapters/`, `ui/`, `api.ts`, `config.ts`; use `window`, `document`, `fetch` |
| `application/` | Use cases (`{ ports, ...input }`) and the context's reducer | import React or `adapters/` |
| `ports/` | `interface`s for what the context needs from outside | |
| `adapters/` | Port implementations (HTTP through `api.ts`, Zod at the boundary) | |
| `ui/` | The context's hook and components | |

A context imports another context only through its `index.ts`.
`app/composition-root.ts` builds the adapters, and `app/ports-context.tsx`
gives them to hooks through `usePorts()`.

| Context | Status | Owns |
|---|---|---|
| `identity` | Extracted | Session, login, logout, forced password change. `useIdentity()` exposes the viewer and `sessionReady`; `<IdentityScreens>` renders the loading, login and password-change screens. Port: `SessionGateway`. |
| `directory` | Extracted | Channels, agents, humans and teams as the viewer sees them: visibility, grouping, search, archive filter, active channel, deep links and share-link claim. `useDirectory()` owns the state; `<Sidebar>` renders the channel list. Ports: `DirectoryGateway`, `LocationPort`. |
| `channel-admin`, `composer`, `realtime`, `conversation` | Still in `App.tsx` | See the plan. |
