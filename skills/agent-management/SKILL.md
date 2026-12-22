---
name: agent-management
description: Create, list, and configure OrgOps agents from native agents. Use when the user asks an agent to create agents, list agents, set up WRAPPED agents, OpenClaw wrappers, sidecars, Codex CLI agents, Cursor coding harnesses, Grok Build agents, Antigravity CLI agents, or Claude Code agents.
---

# Agent Management

Use the native runner tools for agent operations:

- `agents_search`: list or filter existing agents.
- `agents_copy`: copy an agent, including enabled/preloaded skills, agent-local skill files, private secrets that are not already public secrets, workspace files, and channel plus cross-channel memory. Pass `federationInstanceId` to copy onto a federated peer.
- `agents_move`: move an agent to another local runner, or pass `federationInstanceId` to move it to a federated peer with the same skill, secret, workspace, and memory bundle. A move stops the agent's running processes. Local moves keep the workspace path.
- `agents_create`: create `CLASSIC`, `RLM_REPL`, or `WRAPPED` agents.
- `agents_update`: patch an existing agent's config, lifecycle state, skills, model, workspace, or wrapped runtime config.
- `events_channel_participant_add` / `events_channel_participant_remove`: manage AGENT or HUMAN channel participants (`agentName` remains supported as a legacy alias for AGENT adds/removes).
- `events_channel_join`: add an agent to a channel when it should receive channel events.

## List Agents

Call `agents_search` first when you need to inspect existing agents, avoid duplicate names, or find runner assignments.

Example:

```json
{
  "nameContains": "coordinator",
  "limit": 20
}
```

## Create Native Agents

For a normal OrgOps-managed LLM agent, use `mode: "CLASSIC"` or omit `mode`. Pick a concrete `modelId`, set a workspace, and enable any required skills.

Example:

```json
{
  "name": "ResearchAgent",
  "mode": "CLASSIC",
  "modelId": "openai:gpt-4o-mini",
  "workspacePath": ".orgops-data/workspaces/ResearchAgent",
  "enabledSkills": ["tavily"],
  "alwaysPreloadedSkills": ["tavily"],
  "joinCurrentChannel": true
}
```

## Create Wrapped Agents

For a wrapped agent, set:

- `mode: "WRAPPED"`
- `modelId: "wrapped:none"` if you provide it explicitly
- `memoryContextMode: "OFF"` or omit it; OrgOps forces wrapped agents to memory OFF
- `enabledSkills: []` and `alwaysPreloadedSkills: []`
- a `wrappedConfig` object with `kind`, `harness`, optional `setup`, optional `sidecars`, and `runtime`

Wrapped agents do not use OrgOps model calls, prompts, memory, skills, or `allowOutsideWorkspace` for turns. The external runtime owns its session, tools, memory, prompt behavior, and filesystem policy through its own settings.

For bundled CLI coding harnesses, follow the dedicated skill — each ships a tested glue script with per-channel sessions, live channel progress streaming, and secret redaction. Enable the skill on the native agent doing the setup, not on the wrapped agent:

- **Claude Code** (`claude`): `claude-code` skill
- **Codex CLI** (`codex`): `codex` skill
- **Cursor CLI** (`cursor-agent` / `agent`): `cursor` skill
- **Grok Build** (`grok`, unified successor to Cursor CLI): `grok-build` skill
- **Antigravity CLI** (`agy`, Google Gemini coding harness): `antigravity` skill

## Update Existing Agents

Use `agents_update` instead of direct database writes. For wrapped agents, prefer `wrappedConfigJson` when patching a whole config from generated JSON; it must parse to a JSON object.

Example:

```json
{
  "agentName": "OrgOpsCoordinator",
  "wrappedConfigJson": "{\"kind\":\"openclaw\",\"harness\":\"command\",\"runtime\":{\"command\":\"./run-openclaw.sh\",\"cwd\":\".orgops-data/workspaces/OrgOpsCoordinator/wrapper\",\"parse\":\"json-payloads\",\"timeoutMs\":600000}}",
  "desiredState": "RUNNING"
}
```

## OpenClaw With Gateway Sidecar

Use OpenClaw when the wrapped runtime is an OpenClaw agent. The OpenClaw sidecar should be the OpenClaw Gateway; OrgOps starts it before turns and the runtime command sends each turn through that gateway.

Example `agents_create` arguments:

```json
{
  "name": "OrgOpsCoordinator",
  "mode": "WRAPPED",
  "workspacePath": ".orgops-data/workspaces/OrgOpsCoordinator",
  "wrappedConfig": {
    "kind": "openclaw",
    "harness": "command",
    "session": { "scope": "per-channel" },
    "setup": {
      "checkCommand": "test -x node_modules/.bin/openclaw",
      "command": "npm install --no-save openclaw",
      "cwd": ".orgops-data/workspaces/OrgOpsCoordinator/wrapper",
      "timeoutMs": 600000
    },
    "sidecars": [
      {
        "name": "gateway",
        "command": "npx openclaw gateway --force",
        "cwd": ".orgops-data/workspaces/OrgOpsCoordinator/wrapper",
        "restart": true,
        "restartDelayMs": 2000,
        "timeoutMs": 0
      }
    ],
    "runtime": {
      "command": "npx openclaw agent --agent coordinator --session-id \"$ORGOPS_WRAPPED_SESSION_ID\" --message \"$ORGOPS_WRAPPED_MESSAGE\" --json",
      "cwd": ".orgops-data/workspaces/OrgOpsCoordinator/wrapper",
      "parse": "json-payloads",
      "timeoutMs": 600000
    }
  },
  "joinCurrentChannel": true
}
```

OpenClaw setup notes:

- OpenClaw is optional and is not installed with OrgOps. Install it in the wrapped agent's workspace during `setup`, or configure `source` to use an OpenClaw checkout.
- Before upgrading an existing OpenClaw agent that relied on OrgOps' root installation, add an explicit local install to its stored `wrappedConfig.setup`; otherwise `npx openclaw` may fail or download an unpinned version.
- Pin the `openclaw` version in production recipes when reproducible setup is required.
- Store wrapper source in the agent workspace or configure `source` if it comes from a repo.
- Put secrets in OrgOps private secrets for this agent, not in `wrappedConfig`. Setup, sidecars, and runtime receive that agent's resolved secrets as env.
- Use `ORGOPS_WRAPPED_SESSION_ID` to keep OpenClaw state stable per channel or per agent.
- Configure OpenClaw's gateway, agents, model allowlist, channel bridges, sandbox, and filesystem policy in OpenClaw itself.
- Keep the gateway sidecar idempotent and restartable.

## Cursor CLI & Grok Build Coding Harnesses

Use the dedicated `cursor` skill (for `cursor-agent` / `agent`) or `grok-build` skill (for the unified `grok` CLI, successor to Cursor CLI) instead of inline `cursor-agent -p "$ORGOPS_WRAPPED_MESSAGE"` commands. The bundled glue scripts handle per-channel session resume, live `tool.started` / `tool.executed` / `tool.failed` progress streaming into the channel, large messages (`ORGOPS_WRAPPED_MESSAGE_FILE`), flag-safe prompt passing, secret redaction, and `SIGTERM` propagation.

Example `agents_create` arguments (Cursor CLI):

```json
{
  "name": "CursorCoder",
  "mode": "WRAPPED",
  "wrappedConfig": {
    "kind": "cursor",
    "harness": "command",
    "session": { "scope": "per-channel" },
    "runtime": {
      "command": "exec node \"$ORGOPS_PROJECT_ROOT/skills/cursor/assets/cursor.mjs\"",
      "parse": "text",
      "timeoutMs": 1800000
    }
  },
  "joinCurrentChannel": true
}
```

For Grok Build (`grok`), use `"kind": "grok-build"` and `"command": "exec node \"$ORGOPS_PROJECT_ROOT/skills/grok-build/assets/grok-build.mjs\""`.
For Antigravity CLI (`agy`), use `"kind": "antigravity"` and `"command": "exec node \"$ORGOPS_PROJECT_ROOT/skills/antigravity/assets/antigravity.mjs\""` (with `args: ["--model", "gemini-4-neon-high"]`).

Setup notes:

- Store `CURSOR_API_KEY` (Cursor CLI), `XAI_API_KEY` / `GROK_BUILD_API_KEY` (Grok Build), or `GOOGLE_API_KEY` / `GEMINI_API_KEY` (Antigravity CLI) as an OrgOps secret, or sign in on the runner host (`agent login` / `grok login --device-auth` / `agy login --no-browser`).
- Configure filesystem and permission policy in the CLI's own settings; OrgOps `allowOutsideWorkspace` does not apply to wrapped agents.
- Prefer `session.scope: "per-channel"` so channels do not collide on a single session.
- Ask before creating or modifying repositories outside the configured workspace.
