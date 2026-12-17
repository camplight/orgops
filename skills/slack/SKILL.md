---
name: slack
description: "Slack skill: per-agent Slack skill + Socket Mode listener server. Run the server on lifecycle start."
---
# Slack skill

This skill lets OrgOps agents act as **Slack apps** using **per-agent tokens** stored in OrgOps **secrets**.

It provides:

- A **Socket Mode** listener (one process per agent) that converts Slack events into OrgOps `channel.event.created` events.
- Outbound Slack delivery by consuming OrgOps events in bridged channels.
- Typed event-shape validators (`event-shapes.ts`) consumed by runner/API validation.

## Secrets

Store Slack tokens as private secrets for this agent. The scripts read the agent-suffixed names:

- `SLACK_BOT_TOKEN__<agentName>` (xoxb-...)
- `SLACK_APP_TOKEN__<agentName>` (xapp-...; required for Socket Mode)

Example:

```bash
node --import tsx skills/secrets/assets/set.ts -- SLACK_BOT_TOKEN__worker1 xoxb-...
node --import tsx skills/secrets/assets/set.ts -- SLACK_APP_TOKEN__worker1 xapp-...
```

## Slack app setup (minimum)

1. Create a Slack App
2. Enable **Socket Mode**
3. Create an **App-Level Token** with scope: `connections:write` (this is the `xapp-...` token)
4. Add **Bot Token Scopes** (typical v1 set):
   - `app_mentions:read`
   - `chat:write`
   - `channels:read`, `groups:read`, `im:read`, `mpim:read`
   - `channels:history`, `groups:history`, `im:history`, `mpim:history`
   - `im:write`
   - `users:read`
   - `search:read`
   - `files:read` (required for file download helpers)
5. Install the app to the workspace to obtain the `xoxb-...` bot token
6. Subscribe to events (Event Subscriptions):
   - `message.channels`, `message.groups`, `message.im`, `message.mpim`
   - `app_mention`

## Scripts

All scripts accept `--agent <agentName>` and use:

- `SLACK_BOT_TOKEN__<agentName>`
- (listener only) `SLACK_APP_TOKEN__<agentName>`

Agent operating rule:

- Use `events_*` tools only. Do not use Slack CLI helpers for runtime interaction.
- Return a validated `message.created` for a normal reply. If you use `events_emit` during execution, do not send the same reply again in the final event.

## Outbound via Events API (bridged channel only)

For agent-to-Slack delivery through a bridged OrgOps channel, emit:

- `message.created` for common text replies
- `channel.command.requested` for explicit Slack Web API commands

When replying via `events_emit`, use the inbound OrgOps event ID as `parentEventId` (not the Slack timestamp):

```json
{
  "tool": "events_emit",
  "args": {
    "type": "message.created",
    "channelId": "<orgops-bridge-channel-id>",
    "parentEventId": "<inbound-channel.event.created-id>",
    "payload": {
      "text": "hello from OrgOps"
    }
  }
}
```

To target a known Slack thread from the root without a parent event:

```json
{
  "tool": "events_emit",
  "args": {
    "type": "message.created",
    "channelId": "<orgops-bridge-channel-id>",
    "payload": {
      "text": "Thanks — here are examples.",
      "threadTs": "1710000000.000100"
    }
  }
}
```

Explicit command example (`channel.command.requested`):

```json
{
  "tool": "events_emit",
  "args": {
    "type": "channel.command.requested",
    "channelId": "<orgops-bridge-channel-id>",
    "parentEventId": "<inbound-channel.event.created-id>",
    "payload": {
      "channel": {
        "provider": "slack",
        "connection": "worker1",
        "workspaceId": "T123",
        "spaceId": "C456"
      },
      "command": {
        "action": "chat.postMessage",
        "payload": {
          "text": "hello via command envelope"
        }
      }
    }
  }
}
```

Validation notes:

- `message.created`: requires non-empty `payload.text`; optional `payload.threadTs`
- `channel.command.requested`: requires `payload.channel` + `payload.command.action` and optional `payload.command.payload`
- listener processes agent-authored outbound events only (`source` like `agent:<name>`)

The exact typed validators live in `skills/slack/event-shapes.ts` and are dynamically loaded by enabled skills.

## Socket Mode listener (event-driven)

Run one listener process per agent:

```bash
node --import tsx skills/slack/assets/socket-listen.ts -- --agent worker1
```

### Thread routing

- Top-level Slack messages stay in the `slack:<team>:<channel>` integration bridge, which the listener creates and subscribes the agent to as needed. Only replies (`thread_ts` present and different from `ts`) create or reuse a child via `POST /api/channels/:id/fork`. The child inherits subscriptions and Slack bridge metadata, including the thread timestamp.
- Both `message` and `app_mention` produce `channel.event.created`. Read `payload.data.mentioned` to tell whether Slack reported an app mention or the text mentions this bot. Ordinary human messages are delivered even without a mention.
- For `message.created` and same-channel `chat.postMessage` commands, a child always targets its stored `integrationBridge.threadTs`. In the root the listener loads `parentEventId` and uses the matching Slack inbound event's `channel.threadId` or `channel.messageId`. An unresolved or unrelated parent fails delivery rather than posting elsewhere.
- Without a parent, supply `payload.threadTs` (or command `payload.thread_ts`). Only a direct message can be sent unthreaded by default. Thinking indicators never determine where replies go, including after restart or with `--no-status`.

Notes:

- v1 keeps lifecycle management simple: you run this as an explicit sidecar process.
- v2 can integrate with OrgOps process/websocket infra for supervision.
- Listener behavior:
  - Slack inbound -> OrgOps `channel.event.created` (`source: channel:slack:<agent>`)
  - OrgOps outbound `message.created` and `channel.command.requested` (agent source in slack bridge channels) -> Slack Web API

## Delivery guarantees

- **Inbound (Slack -> OrgOps):** `socket-listen.ts` persists an inbound event before acknowledging its envelope. If persistence fails, the envelope stays unacknowledged and Slack redelivers it; a shared idempotency key (`slack:<agent>:<team>:<channel>:<ts>`) deduplicates both Slack redeliveries and overlapping `message` + `app_mention` envelopes for the same message timestamp. Non-content message subtypes (such as `message_changed` and `message_deleted`) are ignored.
- **Native thinking / working indicator:** Unless disabled (`--no-status` or `SLACK_THINKING_STATUS=0`), `socket-listen.ts` calls Slack's `assistant.threads.setStatus` (which only requires `chat:write`) on the incoming message's thread as soon as it is persisted, updates the status text on `tool.started` events, replies in that same thread so Slack clears the status automatically, refreshes status every 60s for long turns, and explicitly clears it on `agent.turn.completed` / `agent.turn.failed` if no message was posted.
- **Outbound (OrgOps -> Slack):** `socket-listen.ts` polls outbound `message.created` and `channel.command.requested` events using monotonic `after=<createdAt>` cursors (independent of receipt `PENDING`/`DELIVERED` status) and records delivered event IDs in a bounded state file (`--state-file` / `SLACK_BRIDGE_STATE_PATH`, defaulting to `.orgops-data/slack-bridge-<agent>.json`, with in-memory fallback). This prevents both duplicate Slack posts while a receipt is still `PENDING` and missed replies when the runner acknowledges a self-authored receipt quickly. Transient Slack delivery errors retry up to 5 times before skipping so one invalid event cannot block the cursor.
