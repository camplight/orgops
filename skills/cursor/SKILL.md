---
name: cursor
description: Run Cursor CLI (cursor-agent / agent) as an OrgOps WRAPPED agent with live channel progress streaming and one Cursor chat session per channel. Use when asked to set up, provision, connect, or troubleshoot a Cursor CLI agent, live Cursor progress events, CURSOR_API_KEY auth, or a Cursor turn that stalls, forgets context, or keeps running after a timeout.
---
# Cursor CLI wrapped agent

Cursor CLI (`cursor-agent` / `agent`) runs as a WRAPPED agent through the generic `command` harness. The glue is `assets/cursor.mjs` in this skill: every turn it resumes the channel's Cursor chat session (creating and saving it on the first turn), runs `cursor-agent -p --output-format stream-json --stream-partial-output --force`, streams live tool calls and narration into the OrgOps channel, redacts secrets, and prints only the clean final reply.

Use the shipped glue as is. Do not write a per-agent bridge script or copy it into a workspace.

> Cursor CLI has unified into **Grok Build** (`grok`). For new Grok Build setups—or after migrating via `cursor-agent update --channel grok`—see the `grok-build` skill.

## Prepare the runner

The agent runs on its assigned runner as the runner's OS user. `agents_create` assigns your own runner unless you pass `assignedRunnerId`; pass it when Cursor CLI must run on another machine.

- Install Cursor CLI once on that machine, for that user: `curl https://cursor.com/install -fsS | bash`. Check with `shell_run` (`cursor-agent --version` or `agent --version`). If the runner is a service whose PATH misses `~/.local/bin`, the glue checks `~/.local/bin/cursor-agent` and `~/.local/bin/agent` automatically, or set `CURSOR_AGENT_BIN` in `runtime.env`.
- Credential, one of:
  - An API key: store `CURSOR_API_KEY` (or `GROK_BUILD_API_KEY`) as a private OrgOps secret for this agent. Prefer this on servers and service-managed runners.
  - The machine's own login: when the runner's user has signed in with `agent login` (or `NO_OPEN_BROWSER=1 agent login` over SSH), no secret is needed.

## Create the agent

Example `agents_create` arguments:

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

- Keep `exec`, so a timeout's SIGTERM reaches the glue and stops `cursor-agent`.
- Use `per-channel` so each channel keeps its own Cursor chat session (stored under `.orgops-cursor-sessions/` in the agent workspace). Set `CURSOR_STATELESS=1` in `runtime.env` if you want stateless single-turn runs without `--resume`.
- Leave out `workspacePath` and `modelId` unless you need a specific directory; they default correctly. Put standing instructions in `AGENTS.md` or `.cursor/rules/` in the workspace, since WRAPPED agents ignore `soulContents`.
- `cursor.mjs` reads `ORGOPS_WRAPPED_MESSAGE_FILE` automatically for large prompts, passes the prompt after `--` so leading dashes are never parsed as flags, and strips `ORGOPS_WRAPPED_MESSAGE` from the child environment.
- `cursor.mjs` runs with `--force` (non-interactive tool execution) and receives `ORGOPS_RUNNER_TOKEN`: treat the agent as having the runner's API access.
- `runtime.args` reaches `cursor-agent` through the shell unquoted: use single words only, such as `["--model", "sonnet-4-thinking"]` or `["--approve-mcps"]`. Do not pass `-p`, `--output-format`, `--stream-partial-output`, or `--force`; the glue owns them.
- Customize the progress label with `CURSOR_PROGRESS_PREFIX` in `runtime.env` (default `⏳ Cursor`).
- If `agents_create` is refused, ask an instance operator: wrapped runtime configuration runs host commands.
- If this skill is installed in an `ORGOPS_SKILL_ROOTS` root, use that path instead of `$ORGOPS_PROJECT_ROOT/skills`.

## Live channel progress

While a turn is running, `assets/cursor.mjs` translates Cursor's `stream-json` events into live OrgOps telemetry:

- Tool executions (`shellToolCall`, `readToolCall`, `editToolCall`, `writeToolCall`, `grepToolCall`, `globToolCall`, `lsToolCall`, `mcpToolCall`, etc.) are posted directly to `$ORGOPS_API_URL/api/events` as `tool.started`, `tool.executed`, and `tool.failed` (with fallback to `stderr` if the API is unreachable).
- Session init, background task notifications, retries, and intermediate narration flushed before tool calls stream to `stderr` (`process.output`).
- Secret values matching `*KEY*`, `*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*PASS*`, `*PRIVATE*`, Bearer headers, and PEM blocks are redacted before emission.
- Only the final assistant step is written to `stdout`, avoiding Cursor CLI's `result.result` concatenation of intermediate narration and final text.

## Store the API key

If not using a local `agent login`, ask the human to add it under Secrets in the admin UI: name `CURSOR_API_KEY` (or `GROK_BUILD_API_KEY`), scope private, scope id the agent's name. Never ask for the key in chat. Secrets are read every turn, so storing or rotating it needs no restart.

## Verify

1. In a channel with the agent, send "Say hello." Then "What was my previous message?" It answers "Say hello.".
2. Ask the same in another channel: it does not know the first channel's conversation.
3. Ask it to run `id -un && pwd` and read a file: verify `tool.started` / `tool.executed` chips appear live in the channel before the final reply arrives.

## Troubleshooting

| Turn failure (`wrapper.turn.failed`) | Fix |
| --- | --- |
| `Could not start Cursor CLI` | Install Cursor CLI for the runner's user, or set `CURSOR_AGENT_BIN` in `runtime.env`. |
| `Authentication required` | Store `CURSOR_API_KEY` / `GROK_BUILD_API_KEY` as a private secret, or run `agent login` as the runner's user. |
| A timed-out turn keeps running | `exec` is missing from `runtime.command`. |
| The agent forgot earlier turns | Chat IDs are stored under `.orgops-cursor-sessions/` in the agent workspace and keyed by agent name + channel. Moving runners, changing workspace, or setting `CURSOR_STATELESS=1` starts fresh sessions. |
| No live tool chips in channel | Verify `runtime.command` runs the shipped `assets/cursor.mjs` glue (not plain `--output-format text`) and that `ORGOPS_API_URL` / `ORGOPS_RUNNER_TOKEN` are reachable from the runner host. |
