---
name: codex
description: Run OpenAI Codex CLI (codex exec) as an OrgOps WRAPPED agent with live channel progress streaming and one Codex thread per channel. Use when asked to set up, provision, connect, or troubleshoot a Codex CLI agent, CODEX_HOME / OPENAI_API_KEY auth, or a Codex turn that stalls, forgets context, or keeps running after a timeout.
---
# Codex CLI wrapped agent

OpenAI Codex CLI (`codex`) runs as a WRAPPED agent through the generic `command` harness. The glue is `assets/codex.mjs` in this skill: every turn it resumes the channel's Codex thread (`codex exec resume <threadId> -`, creating and saving it via `codex exec` on the first turn), passes `--dangerously-bypass-approvals-and-sandbox --skip-git-repo-check --json -`, streams live tool calls and narration into the OrgOps channel, redacts secrets, and prints only the clean final reply.

Use the shipped glue as is. Do not write a per-agent bridge script or copy it into a workspace.

## Prepare the runner

The agent runs on its assigned runner as the runner's OS user. `agents_create` assigns your own runner unless you pass `assignedRunnerId`; pass it when Codex must run on another machine.

- Install Codex CLI once on that machine, for that user: `npm install -g @openai/codex`. Check with `shell_run` (`codex --version`). If the runner is a service whose PATH misses the install, the glue checks `~/.local/bin/codex`, `~/.npm-global/bin/codex`, and `/usr/local/bin/codex` automatically, or set `CODEX_BIN` in `runtime.env`.
- Credential, one of:
  - The machine's Codex subscription login (`codex login` / `codex login --device-auth`, stored in `$CODEX_HOME/auth.json`, defaulting to `~/.codex/auth.json`). Set `CODEX_HOME` in `runtime.env` if the login lives in a shared or custom path.
  - An API key: store `OPENAI_API_KEY` as a private OrgOps secret for this agent.

## Create the agent

Example `agents_create` arguments:

```json
{
  "name": "CodexCoder",
  "mode": "WRAPPED",
  "wrappedConfig": {
    "kind": "codex",
    "harness": "command",
    "session": { "scope": "per-channel" },
    "runtime": {
      "command": "exec node \"$ORGOPS_PROJECT_ROOT/skills/codex/assets/codex.mjs\"",
      "parse": "text",
      "timeoutMs": 1800000
    }
  },
  "joinCurrentChannel": true
}
```

- Keep `exec`, so a timeout's SIGTERM reaches the glue and stops `codex`.
- Use `per-channel` so each channel keeps its own Codex thread (saved under `.orgops-codex-sessions/` in the agent workspace). Set `CODEX_STATELESS=1` in `runtime.env` for ephemeral single-turn runs without saving/resuming threads.
- Leave out `workspacePath` and `modelId` unless you need a specific directory; they default correctly. Put standing instructions in `AGENTS.md` and workspace skills in `.agents/skills/` (or `$CODEX_HOME/skills/`), since WRAPPED agents ignore `soulContents`.
- `codex.mjs` reads `ORGOPS_WRAPPED_MESSAGE_FILE` automatically for large prompts, sends the prompt on `stdin` via `-` so leading dashes and shell characters are never parsed as flags, and strips `ORGOPS_WRAPPED_MESSAGE` from the child environment.
- `codex.mjs` runs with `--dangerously-bypass-approvals-and-sandbox` (intended for externally isolated/trusted environments) and receives `ORGOPS_RUNNER_TOKEN`: treat the agent as having the runner's API access.
- `runtime.args` reaches `codex exec` / `codex exec resume` through the shell unquoted: use single words supported by both subcommands, such as `["-m", "o3"]` or `["-c", "model_reasoning_effort=high"]`. Do not pass `resume`, `--json`, or `-`; the glue owns them.
- Customize the progress label with `CODEX_PROGRESS_PREFIX` in `runtime.env` (default `⏳ Codex`).
- If `agents_create` is refused, ask an instance operator: wrapped runtime configuration runs host commands.
- If this skill is installed in an `ORGOPS_SKILL_ROOTS` root, use that path instead of `$ORGOPS_PROJECT_ROOT/skills`.

## Live channel progress

While a turn is running, `assets/codex.mjs` translates Codex's `--json` JSONL stream into live OrgOps telemetry:

- Tool executions (`command_execution`, `mcp_tool_call`, `file_change`, `web_search`, `collab_tool_call`) are posted directly to `$ORGOPS_API_URL/api/events` as `tool.started`, `tool.executed`, and `tool.failed` (with fallback to `stderr` if the API is unreachable).
- Thread start, todo/plan updates, transient reconnect notices, and intermediate `agent_message` updates emitted before tool calls stream to `stderr` (`process.output`).
- Secret values matching `*KEY*`, `*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*PASS*`, `*PRIVATE*`, Bearer headers, and PEM blocks are redacted before emission.
- Only the final `agent_message` is written to `stdout`.

## Store credentials

If using API billing instead of a `codex login` session, ask the human to add `OPENAI_API_KEY` under Secrets in the admin UI (scope private, scope id the agent's name). Never ask for keys in chat. If using a subscription login in `$CODEX_HOME/auth.json`, add `"deniedKeys": ["OPENAI_API_KEY"]` under `wrappedConfig.secrets` if a shared `OPENAI_API_KEY` exists on the instance.

## Verify

1. In a channel with the agent, send "Say hello." Then "What was my previous message?" It answers "Say hello.".
2. Ask the same in another channel: it does not know the first channel's conversation.
3. Ask it to run `id -un && pwd`: verify `tool.started` / `tool.executed` chips appear live in the channel before the final reply arrives.

## Troubleshooting

| Turn failure (`wrapper.turn.failed`) | Fix |
| --- | --- |
| `Could not start Codex CLI` | Install `@openai/codex` for the runner's user, or set `CODEX_BIN` in `runtime.env`. |
| Authentication / login error | Sign in as the runner's user (`codex login`), set `CODEX_HOME`, or store `OPENAI_API_KEY` as a private secret. |
| A timed-out turn keeps running | `exec` is missing from `runtime.command`. |
| The agent forgot earlier turns | Thread IDs are stored under `.orgops-codex-sessions/` in the agent workspace and keyed by agent name + channel. Moving runners, changing workspace, clearing `$CODEX_HOME/sessions`, or setting `CODEX_STATELESS=1` starts fresh threads. |
| No live tool chips in channel | Verify `runtime.command` runs the shipped `assets/codex.mjs` glue and that `ORGOPS_API_URL` / `ORGOPS_RUNNER_TOKEN` are reachable from the runner host. |
