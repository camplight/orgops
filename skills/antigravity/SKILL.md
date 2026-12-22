---
name: antigravity
description: Run Google Antigravity CLI (agy) as an OrgOps WRAPPED agent with live channel progress streaming and one Antigravity conversation per channel. Use when asked to set up, provision, connect, or troubleshoot an Antigravity CLI agent, Gemini 4 models (gemini-4-neon-high, etc.), GEMINI_API_KEY / GOOGLE_API_KEY auth, or an Antigravity turn that stalls, forgets context, or keeps running after a timeout.
---
# Antigravity CLI wrapped agent

Google Antigravity CLI (`agy`) runs as a WRAPPED agent through the generic `command` harness. The glue is `assets/antigravity.mjs` in this skill: every turn it resumes the channel's Antigravity conversation (creating and saving its `conversation_id` on the first turn), runs `agy --input-format stream-json --output-format stream-json --dangerously-skip-permissions`, streams live tool calls, subagents, and intermediate narration into the OrgOps channel, redacts secrets, and prints only the clean final reply.

Use the shipped glue as is. Do not write a per-agent bridge script or copy it into a workspace.

## Prepare the runner

The agent runs on its assigned runner as the runner's OS user. `agents_create` assigns your own runner unless you pass `assignedRunnerId`; pass it when Antigravity CLI must run on another machine.

- Install Antigravity CLI once on that machine, for that user: `curl -fsSL https://antigravity.google/cli/install.sh | bash`. Check with `shell_run` (`agy --version`). If the runner is a service whose PATH misses `~/.local/bin` or `~/.antigravity/bin`, the glue checks common install paths automatically, or set `ANTIGRAVITY_BIN` in `runtime.env`.
- Credential, one of:
  - **Gemini API key (recommended for servers and containers):** store `GOOGLE_API_KEY` or `GEMINI_API_KEY` as an OrgOps secret (public or private for this agent). The glue automatically maps `GOOGLE_API_KEY` → `GEMINI_API_KEY` and passes session-scoped `--settings '{"modelProvider":"gemini"}'` so `agy` runs headless with no browser sign-in and without modifying `~/.gemini/antigravity-cli/settings.json`.
  - **Google Account login:** when the runner's user has signed in interactively with `agy login` (or `agy login --no-browser` over SSH), set `ANTIGRAVITY_USE_ACCOUNT_AUTH=1` in `runtime.env` (or omit `GOOGLE_API_KEY`/`GEMINI_API_KEY`) so the glue uses the cached login.

## Create the agent

Example `agents_create` arguments:

```json
{
  "name": "AntigravityCoder",
  "mode": "WRAPPED",
  "wrappedConfig": {
    "kind": "antigravity",
    "harness": "command",
    "session": { "scope": "per-channel" },
    "runtime": {
      "command": "exec node \"$ORGOPS_PROJECT_ROOT/skills/antigravity/assets/antigravity.mjs\"",
      "args": ["--model", "gemini-4-neon-high"],
      "parse": "text",
      "timeoutMs": 1800000
    }
  },
  "joinCurrentChannel": true
}
```

- Keep `exec`, so a timeout's SIGTERM reaches the glue and stops `agy`.
- Use `per-channel` so each channel keeps its own Antigravity conversation (stored under `.orgops-antigravity-sessions/` in the agent workspace). Set `ANTIGRAVITY_STATELESS=1` in `runtime.env` if you want stateless single-turn runs without `--conversation`.
- Leave out `workspacePath` and `modelId` unless you need a specific directory; they default correctly. Put standing instructions in `AGENTS.md` / `GEMINI.md` and workspace skills in `.gemini/skills/` (or Antigravity plugins/skills) inside the workspace, since WRAPPED agents ignore `soulContents`.
- `antigravity.mjs` reads `ORGOPS_WRAPPED_MESSAGE_FILE` automatically for large prompts, sends the prompt as a `stream-json` `user` event on `stdin` (so leading dashes, shell metacharacters, or huge prompts never collide with CLI flags), and strips `ORGOPS_WRAPPED_MESSAGE` from the child environment. Set `ANTIGRAVITY_DISABLE_SLASH_COMMANDS=1` if you want to disable CLI slash command / skill expansion in print mode.
- `antigravity.mjs` runs with `--dangerously-skip-permissions` (non-interactive tool execution) and receives `ORGOPS_RUNNER_TOKEN`: treat the agent as having the runner's API access (or run it inside a `kern` container sandbox).
- `runtime.args` reaches `agy` through the shell unquoted: use single words only, such as `["--model", "gemini-4-neon-high"]`, `["--effort", "xhigh"]`, or `["--sandbox"]`. Do not pass `-p`, `--input-format`, `--output-format`, `--dangerously-skip-permissions`, or `--conversation`; the glue owns them.
- Customize the progress label with `ANTIGRAVITY_PROGRESS_PREFIX` in `runtime.env` (default `⏳ Antigravity`).
- If `agents_create` is refused, ask an instance operator: wrapped runtime configuration runs host commands.
- If this skill is installed in an `ORGOPS_SKILL_ROOTS` root, use that path instead of `$ORGOPS_PROJECT_ROOT/skills`.

## Live channel progress

While a turn is running, `assets/antigravity.mjs` translates Antigravity CLI's `stream-json` NDJSON events into live OrgOps telemetry:

- Tool steps (`step_type: "tool"` with `tool_info`) and subagent steps (`subagent_info`) are posted directly to `$ORGOPS_API_URL/api/events` as `tool.started`, `tool.executed`, and `tool.failed` (with fallback to `stderr` if the API is unreachable). Fast tools that arrive directly in `DONE` state still emit `tool.started` followed by `tool.executed`/`tool.failed`.
- Session `init` (model, agent, permission mode), `checkpoint` steps, and intermediate `agent_response` narration flushed before tool calls stream to `stderr` (`process.output`).
- Secret values matching `*KEY*`, `*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*PASS*`, `*PRIVATE*`, Bearer headers, and PEM blocks are redacted before emission.
- Only the clean final `agent_response` (or `result.response` fallback) is written to `stdout`.

## Store the API key

If not using a local `agy login`, ask the human to add `GOOGLE_API_KEY` (public or private) or `GEMINI_API_KEY` (private, scope id the agent's name) under Secrets in the admin UI. Never ask for the key in chat. Secrets are read every turn, so storing or rotating it needs no restart.

## Verify

1. In a channel with the agent, send "Say hello." Then "What was my previous message?" It answers "Say hello.".
2. Ask the same in another channel: it does not know the first channel's conversation.
3. Ask it to run `id -un && pwd` and read a file: verify `tool.started` / `tool.executed` chips appear live in the channel before the final reply arrives.

## Troubleshooting

| Turn failure (`wrapper.turn.failed`) | Fix |
| --- | --- |
| `Could not start Antigravity CLI` | Install `agy` for the runner's user (`curl -fsSL https://antigravity.google/cli/install.sh \| bash`), or set `ANTIGRAVITY_BIN` in `runtime.env`. |
| `authentication required` or `GEMINI_API_KEY is not set` | Store `GOOGLE_API_KEY` or `GEMINI_API_KEY` as a secret, or run `agy login --no-browser` as the runner's user with `ANTIGRAVITY_USE_ACCOUNT_AUTH=1`. |
| `invalid model selection` | Run `agy models` on the runner to check valid model slugs (e.g. `gemini-4-neon-high`) and update `runtime.args`. |
| A timed-out turn keeps running | `exec` is missing from `runtime.command`. |
| The agent forgot earlier turns | Conversation IDs are stored under `.orgops-antigravity-sessions/` in the agent workspace and keyed by agent name + channel. Moving runners, changing workspace, or setting `ANTIGRAVITY_STATELESS=1` starts fresh sessions. |
| No live tool chips in channel | Verify `runtime.command` runs the shipped `assets/antigravity.mjs` glue and that `ORGOPS_API_URL` / `ORGOPS_RUNNER_TOKEN` are reachable from the runner host. |
