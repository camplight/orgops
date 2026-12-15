# C4 diagrams: OrgOps User UI after the hexagonal refactor

These diagrams show the **target** state described in [user-ui-hexagonal-refactor.md](user-ui-hexagonal-refactor.md). They do not describe the code on `run-3` today, which is one 3,070-line `App.tsx`.

Terms used below: UI is user interface, SPA is single-page application, API is application programming interface, HTTPS is HTTP over TLS, DDD is domain-driven design. "Port" is an interface the app depends on; "adapter" is the code that implements a port against a real technology.

All diagrams use Mermaid C4 default styles only, so there is no colour coding to explain. C4 diagrams in Mermaid are laid out top to bottom: people first, then the system, then external systems.

## L1 System context

This diagram shows: a workspace user works in the OrgOps User UI in a browser. The User UI talks only to the OrgOps API. Agent runners also talk to the API, so agent replies reach the user through the API, never directly.

```mermaid
C4Context
  title L1 System Context: OrgOps User UI (target)

  Person(user, "Workspace user", "Chats with people and agents")
  System(userui, "OrgOps User UI", "Browser app: channels, messages")
  System_Ext(api, "OrgOps API", "Auth, channels, events, files")
  System_Ext(runner, "OrgOps Agent Runner", "Runs agents on a host")

  Rel(user, userui, "Uses", "Browser")
  Rel(userui, api, "Reads and writes", "HTTPS, WebSocket")
  Rel(runner, api, "Polls and posts events", "HTTPS")
```

## L2 Container

This diagram shows: the User UI is one React single-page application served by a Vite server, which also proxies `/api` and `/ws` in development. At run time the application calls the API's REST endpoints and holds one WebSocket connection to receive channel events. The refactor changes only the inside of the single-page application; the containers stay the same.

```mermaid
C4Container
  title L2 Container: OrgOps User UI (target)

  Person(user, "Workspace user", "Chats with people and agents")

  System_Boundary(uiBoundary, "OrgOps User UI") {
    Container(spa, "User UI SPA", "React 18, TypeScript", "Six bounded contexts, hexagonal")
    Container(host, "Static host", "Vite dev or preview", "Serves bundle, proxies api and ws")
  }

  System_Boundary(apiBoundary, "OrgOps API") {
    Container_Ext(rest, "REST API", "Hono on Node", "Auth, channels, events, files")
    Container_Ext(ws, "WebSocket gateway", "Hono node-ws", "Pushes events per channel topic")
    ContainerDb_Ext(db, "OrgOps database", "SQLite", "Events, channels, people")
  }

  Rel(user, host, "Loads app", "HTTPS")
  Rel(user, spa, "Uses", "Browser")
  Rel(spa, rest, "Calls", "JSON over HTTPS")
  Rel(spa, ws, "Subscribes to topics", "WebSocket")
  Rel(rest, db, "Reads and writes", "SQL")
```

## L3 Component: bounded contexts inside the SPA

This diagram shows: the single-page application split into six modules. Five are bounded contexts (identity, directory, conversation, composer, channel admin) and one is the realtime module, which is infrastructure. The app shell composes them, and the composition root builds the adapters and hands out ports. Two kinds of edge are left out to keep the diagram readable: every context's HTTP adapter calls the server through the shared HTTP client, and every context uses the shared kernel (Result type, branded ids, dialog shell).

```mermaid
C4Component
  title L3 Component: User UI SPA, bounded contexts (target)

  Container_Boundary(spa, "User UI SPA") {
    Component(app, "App shell", "React", "Auth gate, layout, use-workspace")
    Component(identity, "Identity context", "Domain, app, ui", "Session, login, password change")
    Component(directory, "Directory context", "Domain, app, ui", "Channels, agents, visibility rules")
    Component(realtime, "Realtime module", "Port, adapter, hook", "WebSocket feed, poll fallback")
    Component(conversation, "Conversation context", "Domain, app, ui", "Timeline, trace, unread, reveal")
    Component(composer, "Composer context", "Domain, app, ui", "Draft, attachments, send")
    Component(admin, "Channel admin context", "Domain, app, ui", "Participants, shares, settings")
    Component(shared, "Shared kernel", "TypeScript", "Result, branded ids, dialogs")
    Component(root, "Composition root", "TypeScript", "Builds adapters, provides ports")
    Component(http, "HTTP client", "api.ts, config.ts", "Fetch with cookies, base URLs")
  }

  Container_Ext(rest, "REST API", "Hono on Node", "Auth, channels, events, files")
  Container_Ext(ws, "WebSocket gateway", "Hono node-ws", "Pushes events per channel topic")

  Rel(app, root, "Gets ports from")
  Rel(app, identity, "Gates on session")
  Rel(app, directory, "Composes")
  Rel(app, conversation, "Composes")
  Rel(app, composer, "Composes")
  Rel(app, admin, "Composes")
  Rel(directory, realtime, "Supplies channel topics")
  Rel(realtime, conversation, "Pushes events")
  Rel(conversation, directory, "Reads channel rules")
  Rel(admin, directory, "Refreshes channels")
  Rel(root, http, "Wires adapters to")
  Rel(http, rest, "JSON over HTTPS")
  Rel(realtime, ws, "Subscribes", "WebSocket")

  UpdateLayoutConfig($c4ShapeInRow="4", $c4BoundaryInRow="1")
```

## L3 Component: hexagonal layers inside one context

This diagram shows: the inside of the conversation context, as the pattern every context follows. React components only render and forward user actions to a hook. The hook runs application use cases and a pure domain reducer. Use cases depend on ports (interfaces), never on adapters. Adapters implement the ports with HTTP and WebSocket, and the composition root injects them through the ports provider. Dependencies point inward: user interface, then application, then domain.

```mermaid
C4Component
  title L3 Component: conversation context, hexagonal layers (target)

  Container_Boundary(conv, "Conversation context") {
    Component(view, "Timeline components", "React", "Timeline, message, trace, header")
    Component(hook, "useConversation hook", "React", "Binds use cases to reducer state")
    Component(usecases, "Use cases", "TypeScript", "loadTimeline, applyRealtimeEvent")
    Component(domain, "Domain model", "Pure TypeScript", "Merge, trace, unread, seen events")
    Component(gatewayPort, "ConversationGateway port", "Interface", "Timeline page, reveal sensitive")
    Component(feedPort, "RealtimeFeed port", "Interface", "Connect, set topics, on event")
    Component(httpAdapter, "HTTP conversation adapter", "Fetch, Zod", "Seven event queries, parse")
  }

  Container_Boundary(outside, "Other SPA modules") {
    Component(provider, "Ports provider", "App composition root", "Injects real adapters")
    Component(wsAdapter, "WebSocket feed adapter", "Realtime module", "Reconnect, backoff, Zod parse")
  }

  System_Boundary(server, "OrgOps API") {
    Container_Ext(rest, "REST API", "Hono on Node", "Events endpoints")
    Container_Ext(ws, "WebSocket gateway", "Hono node-ws", "Channel topics")
  }

  Rel(view, hook, "Reads state, sends actions")
  Rel(hook, usecases, "Runs")
  Rel(hook, domain, "Reduces state with")
  Rel(usecases, domain, "Applies rules from")
  Rel(usecases, gatewayPort, "Depends on")
  Rel(hook, feedPort, "Subscribes through")
  Rel(httpAdapter, gatewayPort, "Implements")
  Rel(wsAdapter, feedPort, "Implements")
  Rel(provider, hook, "Injects ports into")
  Rel(httpAdapter, rest, "Calls", "HTTPS")
  Rel(wsAdapter, ws, "Connects", "WebSocket")

  UpdateLayoutConfig($c4ShapeInRow="3", $c4BoundaryInRow="1")
```
