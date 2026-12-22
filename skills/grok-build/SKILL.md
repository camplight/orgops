---
name: grok-build
description: Run Grok Build (the unified grok CLI, successor to Cursor CLI) as an OrgOps WRAPPED agent with live channel progress streaming and one Grok Build session per channel. Use when asked to set up, provision, connect, or troubleshoot a Grok Build agent, GROK_BUILD_API_KEY / XAI_API_KEY auth, or a Grok Build turn that stalls, forgets context, or keeps running after a timeout.
---
# Grok Build wrapped agent

Grok Build (`grok` CLI, which unifies Grok Build and Cursor's agent harness) runs as a WRAPPED agent through the generic `command` harness. The glue is `assets/grok-build.mjs` in this skill: every turn it resumes the channel's deterministic Grok Build session UUID (creating it on the first turn with `--session-id`), passes the prompt safely via `--prompt-file`, runs with `--yolo --no-auto-update --output-format streaming-json`, streams live tool calls and narration into the OrgOps channel, redacts secrets, and prints only the clean final reply.

Use the shipped glue as is. Do not write a per-agent bridge script or copy it into a workspace.

## Prepare the runner

The agent runs on its assigned runner as the runner's OS user. `agents_create` assigns your own runner unless you pass `assignedRunnerId`; pass it when Grok Build must run on another machine.

- Install Grok Build once on that machine, for that user:
  - macOS / Linux / WSL: `curl -fsSL https://x.ai/cli/unified/install.sh | bash`
  - Existing Cursor CLI migration: `cursor-agent update --channel grok`
  - Check with `shell_run` (`grok --version`). If the runner is a service whose PATH misses `~/.local/bin` or `~/.grok/bin`, the glue checks those paths automatically, or set `GROK_BUILD_BIN` in `runtime.env`.
- Credential, one of:
  - An API key: store `XAI_API_KEY` or `GROK_BUILD_API_KEY` as a private OrgOps secret for this agent. Prefer this on servers and service-managed runners. Note that if the runner user also has an interactive `~/.grok/auth.json` login, the stored session token takes precedence over `XAI_API_KEY`; run `grok logout` if you want the key used instead.
  - The machine's own login: when the runner's user has signed in with `grok login` (or `grok login --device-auth` over SSH), no secret is needed.

## Create the agent

Example `agents_create` arguments:

```json
{
  "name": "GrokCoder",
  "mode": "WRAPPED",
  "wrappedConfig": {
    "kind": "grok-build",
    "harness": "command",
    "session": { "scope": "per-channel" },
    "runtime": {
      "command": "exec node \"$ORGOPS_PROJECT_ROOT/skills/grok-build/assets/grok-build.mjs\"",
      "parse": "text",
      "timeoutMs": 1800000
    }
  },
  "joinCurrentChannel": true
}
```

- Keep `exec`, so a timeout's SIGTERM reaches the glue and stops `grok`.
- Use `per-channel`. With `per-agent`, two channels can resume the same session at once. Set `GROK_STATELESS=1` in `runtime.env` if you want stateless single-turn runs without `--resume` / `--session-id`.
- Leave out `workspacePath` and `modelId` unless you need a specific directory; they default correctly. Put standing instructions in `AGENTS.md` or `.cursor/rules/` in the workspace, since WRAPPED agents ignore `soulContents`.
- `grok-build.mjs` passes `--prompt-file` using `ORGOPS_WRAPPED_MESSAGE_FILE` (or a cleaned-up temp file) so large prompts and leading dashes are never parsed as flags or truncated, and strips `ORGOPS_WRAPPED_MESSAGE` from the child environment.
- `grok-build.mjs` runs with `--yolo` (auto-approve tool executions) and receives `ORGOPS_RUNNER_TOKEN`: treat the agent as having the runner's API access.
- `runtime.args` reaches `grok` through the shell unquoted: use single words only, such as `["--model", "grok-4.6"]` or `["--effort", "high"]`. Do not pass `--prompt-file`, `-p`, `--resume`, `--session-id`, `--yolo`, or `--output-format`; the glue owns them.
- Output format defaults to `streaming-json` (works on both Grok Build 1.x and 2.0+). You can switch to `stream-json` (Grok Build 2.0 Cursor-compatible stream) or `streaming-messages-json` via `GROK_OUTPUT_FORMAT` in `runtime.env`; the glue parses all three.
- Customize the progress label with `GROK_PROGRESS_PREFIX` in `runtime.env` (default `⏳ Grok`).
- If `agents_create` is refused, ask an instance operator: wrapped runtime configuration runs host commands.
- If this skill is installed in an `ORGOPS_SKILL_ROOTS` root, use that path instead of `$ORGOPS_PROJECT_ROOT/skills`.

## Live channel progress

While a turn is running, `assets/grok-build.mjs` translates Grok Build's JSONL stream into live OrgOps telemetry:

- Tool calls (`tool_call` / `tool_call_update` in `streaming-json`, protobuf `*ToolCall` in `stream-json`, and `tool_use` / `tool_result` in `streaming-messages-json`) are posted directly to `$ORGOPS_API_URL/api/events` as `tool.started`, `tool.executed`, and `tool.failed` (with fallback to `stderr` if the API is unreachable).
- Session init, plan updates, retries, and intermediate narration flushed before tool calls stream to `stderr` (`process.output`).
- Secret values matching `*KEY*`, `*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*PASS*`, `*PRIVATE*`, Bearer headers, and PEM blocks are redacted before emission.
- Only the final assistant step is written to `stdout`.

## Store the API key

If not using a local `grok login`, ask the human to add it under Secrets in the admin UI: name `XAI_API_KEY` or `GROK_BUILD_API_KEY`, scope private, scope id the agent's name. Never ask for the key in chat. Secrets are read every turn, so storing or rotating it needs no restart.

## Verify

1. In a channel with the agent, send "Say hello." Then "What was my previous message?" It answers "Say hello.".
2. Ask the same in another channel: it does not know the first channel's conversation.
3. Ask it to run `id -un && pwd` and read a file: verify `tool.started` / `tool.executed` chips appear live in the channel before the final reply arrives.

## Troubleshooting

| Turn failure (`wrapper.turn.failed`) | Fix |
| --- | --- |
| `Could not start Grok Build` | Install `grok` for the runner's user, or set `GROK_BUILD_BIN` in `runtime.env`. |
| Authentication / unauthorized error | Store `XAI_API_KEY` or `GROK_BUILD_API_KEY` as a private secret, or run `grok login --device-auth` as the runner's user. |
| A timed-out turn keeps running | `exec` is missing from `runtime.command`. |
| The agent forgot earlier turns | Sessions are stored for the runner's user and keyed by a UUID derived from agent name + channel. Moving runners, changing workspace, renaming the agent, or setting `GROK_STATELESS=1` starts fresh sessions. |
| No live tool chips in channel | Verify `runtime.command` runs the shipped `assets/grok-build.mjs` glue and that `ORGOPS_API_URL` / `ORGOPS_RUNNER_TOKEN` are reachable from the runner host. |
