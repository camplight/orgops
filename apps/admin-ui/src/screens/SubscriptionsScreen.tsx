import { useEffect, useMemo, useState } from "react";
import type {
  Agent,
  ProviderSubscription,
  SubscriptionGuides,
  SubscriptionProvider,
  Team,
} from "../types";
import { Button, Card, Input, Select } from "../components/ui";
import { apiFetch, apiJson, getApiHeaders } from "../api";
import { formatTimestamp } from "../utils/formatTimestamp";

type ScopeType = "public" | "team" | "private";

type SubscriptionsScreenProps = {
  subscriptions: ProviderSubscription[];
  agents: Agent[];
  teams: Team[];
  onRefresh: () => Promise<void>;
  onCreateAgent?: (agent: {
    name: string;
    modelId: string;
    mode: "WRAPPED";
    wrappedConfig: Record<string, unknown>;
    workspacePath?: string;
    visibility?: "PUBLIC" | "PRIVATE";
  }) => Promise<void>;
};

type ApiErrorPayload = {
  error?: string;
  code?: string;
  suggestedProvider?: SubscriptionProvider;
};

function parseApiError(err: unknown): ApiErrorPayload {
  const raw = err instanceof Error ? err.message : "Request failed.";
  try {
    const parsed = JSON.parse(raw) as ApiErrorPayload;
    if (parsed && typeof parsed === "object" && typeof parsed.error === "string") {
      return parsed;
    }
  } catch {
    // Plain text error body.
  }
  return { error: raw };
}

function providerTitle(provider: SubscriptionProvider): string {
  if (provider === "openai_chatgpt") return "OpenAI · ChatGPT";
  if (provider === "anthropic_credits") return "Anthropic · Monthly Credits";
  if (provider === "anthropic_claude_code") return "Anthropic · Claude Code";
  if (provider === "google_gemini_credits") return "Google · Gemini 4 Neon";
  return provider;
}

function statusBadgeClass(status: ProviderSubscription["status"]): string {
  if (status === "ACTIVE") return "bg-emerald-500/15 text-emerald-300 border-emerald-500/30";
  if (status === "RATE_LIMITED") return "bg-amber-500/15 text-amber-300 border-amber-500/30";
  return "bg-rose-500/15 text-rose-300 border-rose-500/30";
}

function statusLabel(status: ProviderSubscription["status"]): string {
  if (status === "ACTIVE") return "Active";
  if (status === "RATE_LIMITED") return "Rate limited";
  if (status === "NEEDS_REAUTH") return "Reconnect needed";
  return "Error";
}

function scopeLabel(sub: ProviderSubscription, teams: Team[]): string {
  if (sub.scopeType === "public") return "All agents (shared)";
  if (sub.scopeType === "team") {
    const team = teams.find((t) => t.id === sub.scopeId);
    return team ? `Team: ${team.name}` : `Team: ${sub.scopeId ?? "-"}`;
  }
  if (sub.scopeType === "private") return `Agent: ${sub.scopeId ?? "-"}`;
  if (sub.scopeType === "human") return `Owner human`;
  return sub.scopeType;
}

function providerUsageUrl(provider: SubscriptionProvider): string {
  if (provider === "openai_chatgpt") return "https://chatgpt.com/#settings/Usage";
  if (provider === "anthropic_credits") return "https://platform.claude.com/settings/billing";
  if (provider === "anthropic_claude_code") return "https://claude.ai/settings/usage";
  return "https://aistudio.google.com/billing";
}

export function SubscriptionsScreen({
  subscriptions,
  agents,
  teams,
  onRefresh,
  onCreateAgent,
}: SubscriptionsScreenProps) {
  const [guides, setGuides] = useState<SubscriptionGuides | null>(null);
  const [banner, setBanner] = useState<{ tone: "success" | "warning" | "error"; text: string } | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Shared scope selector (defaults to public = shared across all agents).
  const [showAdvancedScope, setShowAdvancedScope] = useState(false);
  const [scopeType, setScopeType] = useState<ScopeType>("public");
  const [scopeId, setScopeId] = useState("");

  // OpenAI SIWC state
  const [openaiPending, setOpenaiPending] = useState<{
    authorizeUrl: string;
    mode: "loopback" | "paste";
    redirectUri: string;
    state: string;
  } | null>(null);
  const [openaiCallbackUrl, setOpenaiCallbackUrl] = useState("");
  const [openaiBusy, setOpenaiBusy] = useState(false);
  const [openaiError, setOpenaiError] = useState<string | null>(null);

  // Anthropic state (2-tab: native monthly credits vs Claude Code wrapped)
  const [anthropicMode, setAnthropicMode] = useState<"anthropic_credits" | "anthropic_claude_code">(
    "anthropic_credits",
  );
  const [anthropicToken, setAnthropicToken] = useState("");
  const [anthropicBusy, setAnthropicBusy] = useState(false);
  const [anthropicError, setAnthropicError] = useState<ApiErrorPayload | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [claudeAgentName, setClaudeAgentName] = useState("ClaudeCoder");
  const [creatingClaudeAgent, setCreatingClaudeAgent] = useState(false);

  // Google Gemini 4 Neon state
  const [googleToken, setGoogleToken] = useState("");
  const [googleBusy, setGoogleBusy] = useState(false);
  const [googleError, setGoogleError] = useState<string | null>(null);

  useEffect(() => {
    void apiJson<SubscriptionGuides>("/api/subscriptions/guides")
      .then(setGuides)
      .catch(() => {});
  }, []);

  // Listen for local loopback callback popup completion.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const data = event.data as
        | { type?: string; ok?: boolean; detail?: string }
        | null
        | undefined;
      if (!data || data.type !== "orgops:subscription:openai-callback") return;
      if (data.ok) {
        setOpenaiPending(null);
        setOpenaiCallbackUrl("");
        setOpenaiError(null);
        setBanner({
          tone: "success",
          text: data.detail || "OpenAI ChatGPT subscription connected.",
        });
        void onRefresh();
      } else if (data.detail) {
        setOpenaiError(data.detail);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [onRefresh]);

  const hasClaudeCodeSub = useMemo(
    () => subscriptions.some((s) => s.provider === "anthropic_claude_code" && s.status === "ACTIVE"),
    [subscriptions],
  );

  const scopePayload = () => {
    if (!showAdvancedScope || scopeType === "public") {
      return { scopeType: "public" as const, scopeId: null };
    }
    return { scopeType, scopeId: scopeId.trim() };
  };

  const validateScope = (): string | null => {
    if (!showAdvancedScope || scopeType === "public") return null;
    if (!scopeId.trim()) {
      return scopeType === "team" ? "Select a team for team scope." : "Select an agent for private scope.";
    }
    return null;
  };

  const handleStartOpenAi = async (reauthSubscriptionId?: string) => {
    setOpenaiError(null);
    setBanner(null);
    if (!reauthSubscriptionId) {
      const scopeErr = validateScope();
      if (scopeErr) {
        setOpenaiError(scopeErr);
        return;
      }
    }
    setOpenaiBusy(true);
    try {
      const res = await apiFetch("/api/subscriptions/openai/start", {
        method: "POST",
        headers: getApiHeaders(),
        body: JSON.stringify({
          ...(reauthSubscriptionId ? { subscriptionId: reauthSubscriptionId } : scopePayload()),
        }),
      });
      const data = (await res.json()) as {
        authorizeUrl: string;
        mode: "loopback" | "paste";
        redirectUri: string;
        state: string;
      };
      setOpenaiPending(data);
      setOpenaiCallbackUrl("");
      window.open(data.authorizeUrl, "_blank", "noopener,noreferrer");
    } catch (err) {
      setOpenaiError(parseApiError(err).error ?? "Could not start ChatGPT sign-in.");
    } finally {
      setOpenaiBusy(false);
    }
  };

  const handleCompleteOpenAi = async () => {
    setOpenaiError(null);
    setBanner(null);
    if (!openaiCallbackUrl.trim()) {
      setOpenaiError("Paste the full redirect URL from your browser address bar.");
      return;
    }
    setOpenaiBusy(true);
    try {
      const res = await apiFetch("/api/subscriptions/openai/complete", {
        method: "POST",
        headers: getApiHeaders(),
        body: JSON.stringify({ callbackUrl: openaiCallbackUrl.trim() }),
      });
      const data = (await res.json()) as {
        subscription?: ProviderSubscription;
        syncedModels?: string[];
      };
      setOpenaiPending(null);
      setOpenaiCallbackUrl("");
      setBanner({
        tone: "success",
        text: `Connected OpenAI ChatGPT${data.subscription?.accountEmail ? ` (${data.subscription.accountEmail})` : ""} · ${data.syncedModels?.length ?? 0} models synced.`,
      });
      await onRefresh();
    } catch (err) {
      setOpenaiError(parseApiError(err).error ?? "Failed to complete ChatGPT sign-in.");
    } finally {
      setOpenaiBusy(false);
    }
  };

  const handleConnectAnthropic = async () => {
    setAnthropicError(null);
    setBanner(null);
    const scopeErr = validateScope();
    if (scopeErr) {
      setAnthropicError({ error: scopeErr });
      return;
    }
    if (!anthropicToken.trim()) {
      setAnthropicError({ error: "Paste your key or token first." });
      return;
    }
    setAnthropicBusy(true);
    try {
      const res = await apiFetch("/api/subscriptions/connect", {
        method: "POST",
        headers: getApiHeaders(),
        body: JSON.stringify({
          provider: anthropicMode,
          token: anthropicToken.trim(),
          ...scopePayload(),
        }),
      });
      const data = (await res.json()) as { syncedModels?: string[] };
      setAnthropicToken("");
      setBanner({
        tone: "success",
        text:
          anthropicMode === "anthropic_claude_code"
            ? "Claude Code subscription token saved and shared across agents in scope."
            : `Anthropic Monthly Credits connected · ${data.syncedModels?.length ?? 0} Claude models enabled.`,
      });
      await onRefresh();
    } catch (err) {
      setAnthropicError(parseApiError(err));
    } finally {
      setAnthropicBusy(false);
    }
  };

  const handleConnectGoogle = async () => {
    setGoogleError(null);
    setBanner(null);
    const scopeErr = validateScope();
    if (scopeErr) {
      setGoogleError(scopeErr);
      return;
    }
    if (!googleToken.trim()) {
      setGoogleError("Paste your Google AI Studio API key first.");
      return;
    }
    setGoogleBusy(true);
    try {
      const res = await apiFetch("/api/subscriptions/connect", {
        method: "POST",
        headers: getApiHeaders(),
        body: JSON.stringify({
          provider: "google_gemini_credits",
          token: googleToken.trim(),
          ...scopePayload(),
        }),
      });
      const data = (await res.json()) as { warning?: string };
      setGoogleToken("");
      setBanner({
        tone: data.warning ? "warning" : "success",
        text:
          data.warning ||
          "Google Gemini 4 Neon connected · google:gemini-4-neon is now available across agents in scope.",
      });
      await onRefresh();
    } catch (err) {
      setGoogleError(parseApiError(err).error ?? "Failed to connect Google subscription key.");
    } finally {
      setGoogleBusy(false);
    }
  };

  const handleTest = async (sub: ProviderSubscription) => {
    setTestingId(sub.id);
    setBanner(null);
    try {
      const res = await apiFetch(`/api/subscriptions/${encodeURIComponent(sub.id)}/test`, {
        method: "POST",
      });
      const data = (await res.json()) as { warning?: string; syncedModels?: string[] };
      setBanner({
        tone: data.warning ? "warning" : "success",
        text:
          data.warning ||
          `${providerTitle(sub.provider)} verified${data.syncedModels?.length ? ` (${data.syncedModels.length} models synced)` : ""}.`,
      });
      await onRefresh();
    } catch (err) {
      setBanner({
        tone: "error",
        text: parseApiError(err).error ?? "Subscription verification failed.",
      });
      await onRefresh();
    } finally {
      setTestingId(null);
    }
  };

  const handleDisconnect = async (sub: ProviderSubscription) => {
    const confirmed = window.confirm(
      `Disconnect "${sub.label}" (${providerTitle(sub.provider)})? Agents relying on it will stop using this subscription.`,
    );
    if (!confirmed) return;
    setDeletingId(sub.id);
    setBanner(null);
    try {
      await apiFetch(`/api/subscriptions/${encodeURIComponent(sub.id)}`, { method: "DELETE" });
      setBanner({ tone: "success", text: `Disconnected ${sub.label}.` });
      await onRefresh();
    } catch (err) {
      setBanner({ tone: "error", text: parseApiError(err).error ?? "Failed to disconnect." });
    } finally {
      setDeletingId(null);
    }
  };

  const handleCreateClaudeCodeAgent = async () => {
    if (!onCreateAgent) return;
    const name = claudeAgentName.trim();
    if (!name) return;
    setCreatingClaudeAgent(true);
    setBanner(null);
    try {
      await onCreateAgent({
        name,
        modelId: "wrapped:none",
        mode: "WRAPPED",
        visibility: "PUBLIC",
        wrappedConfig: {
          kind: "claude-code",
          harness: "command",
          session: { scope: "per-channel" },
          secrets: { deniedKeys: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] },
          runtime: {
            command: 'exec node "$ORGOPS_PROJECT_ROOT/skills/claude-code/assets/claude-code.mjs"',
            parse: "text",
          },
        },
      });
      setBanner({
        tone: "success",
        text: `Created Claude Code wrapped agent "${name}" using your shared Claude subscription token.`,
      });
    } catch (err) {
      setBanner({
        tone: "error",
        text: parseApiError(err).error ?? "Could not create Claude Code agent.",
      });
    } finally {
      setCreatingClaudeAgent(false);
    }
  };

  const copyCommand = async (cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      // Clipboard unavailable.
    }
  };

  return (
    <div className="space-y-4">
      {banner ? (
        <div
          className={`rounded-lg border px-4 py-3 text-sm ${
            banner.tone === "success"
              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-200"
              : banner.tone === "warning"
                ? "border-amber-500/30 bg-amber-500/10 text-amber-200"
                : "border-rose-500/30 bg-rose-500/10 text-rose-200"
          }`}
        >
          {banner.text}
        </div>
      ) : null}

      <Card title={`Connected Subscriptions (${subscriptions.length})`}>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
          <span>
            Subscriptions are encrypted at rest, refreshed centrally by OrgOps API, and shared across
            agents in their scope without exposing raw tokens to agent shells.
          </span>
          <button
            type="button"
            className="text-sky-400 hover:text-sky-300 underline"
            onClick={() => setShowAdvancedScope((prev) => !prev)}
          >
            {showAdvancedScope
              ? "Hide sharing scope (using custom scope)"
              : "Sharing scope: All agents (change)"}
          </button>
        </div>

        {showAdvancedScope ? (
          <div className="mb-4 grid gap-2 rounded border border-slate-800 bg-slate-900/50 p-3 sm:grid-cols-2">
            <div className="space-y-1">
              <div className="text-xs text-slate-400">New connections apply to</div>
              <Select
                value={scopeType}
                onChange={(e) => {
                  setScopeType(e.target.value as ScopeType);
                  setScopeId("");
                }}
              >
                <option value="public">All agents (public · recommended)</option>
                <option value="team">One team</option>
                <option value="private">One specific agent</option>
              </Select>
            </div>
            {scopeType === "team" ? (
              <div className="space-y-1">
                <div className="text-xs text-slate-400">Team</div>
                <Select value={scopeId} onChange={(e) => setScopeId(e.target.value)}>
                  <option value="">Select team</option>
                  {teams.map((team) => (
                    <option key={team.id} value={team.id}>
                      {team.name}
                    </option>
                  ))}
                </Select>
              </div>
            ) : scopeType === "private" ? (
              <div className="space-y-1">
                <div className="text-xs text-slate-400">Agent</div>
                <Select value={scopeId} onChange={(e) => setScopeId(e.target.value)}>
                  <option value="">Select agent</option>
                  {agents.map((agent) => (
                    <option key={agent.name} value={agent.name}>
                      {agent.name}
                    </option>
                  ))}
                </Select>
              </div>
            ) : null}
          </div>
        ) : null}

        {subscriptions.length === 0 ? (
          <div className="rounded border border-dashed border-slate-800 py-6 text-center text-sm text-slate-400">
            No subscriptions connected yet. Pick OpenAI, Anthropic, or Google below to connect your
            existing plan in a few clicks.
          </div>
        ) : (
          <div className="space-y-2">
            {subscriptions.map((sub) => (
              <div
                key={sub.id}
                className="flex flex-col gap-3 rounded-lg border border-slate-800 bg-slate-900/40 p-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-slate-100">{sub.label}</span>
                    <span className="rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-xs text-slate-300">
                      {providerTitle(sub.provider)}
                    </span>
                    <span
                      className={`rounded border px-2 py-0.5 text-xs ${statusBadgeClass(sub.status)}`}
                    >
                      {statusLabel(sub.status)}
                    </span>
                    <span className="rounded bg-slate-800/80 px-2 py-0.5 text-xs text-slate-400">
                      {scopeLabel(sub, teams)}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-400">
                    {sub.accountEmail ? <span>Account: {sub.accountEmail}</span> : null}
                    {sub.lastVerifiedAt ? (
                      <span>Verified: {formatTimestamp(sub.lastVerifiedAt)}</span>
                    ) : null}
                    {sub.expiresAt ? (
                      <span>Token refresh at: {formatTimestamp(sub.expiresAt)}</span>
                    ) : null}
                  </div>
                  {sub.syncedModels.length > 0 ? (
                    <div className="flex flex-wrap gap-1 pt-1">
                      {sub.syncedModels.slice(0, 6).map((modelId) => (
                        <code
                          key={modelId}
                          className="rounded bg-slate-950 px-1.5 py-0.5 text-[11px] text-sky-300"
                        >
                          {modelId}
                        </code>
                      ))}
                      {sub.syncedModels.length > 6 ? (
                        <span className="text-[11px] text-slate-500">
                          +{sub.syncedModels.length - 6} more
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                  {sub.lastError ? (
                    <div className="text-xs text-amber-300">{sub.lastError}</div>
                  ) : null}
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  <a
                    href={providerUsageUrl(sub.provider)}
                    target="_blank"
                    rel="noreferrer"
                    className="rounded border border-slate-700 px-2.5 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
                  >
                    Usage
                  </a>
                  <Button
                    type="button"
                    variant="secondary"
                    className="px-2.5 py-1.5 text-xs"
                    disabled={testingId === sub.id}
                    onClick={() => void handleTest(sub)}
                  >
                    {testingId === sub.id ? "Testing..." : "Test"}
                  </Button>
                  {sub.provider === "openai_chatgpt" ? (
                    <Button
                      type="button"
                      variant="secondary"
                      className="px-2.5 py-1.5 text-xs"
                      disabled={openaiBusy}
                      onClick={() => void handleStartOpenAi(sub.id)}
                    >
                      Reconnect
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    variant="secondary"
                    className="px-2.5 py-1.5 text-xs text-rose-300 hover:text-rose-200"
                    disabled={deletingId === sub.id}
                    onClick={() => void handleDisconnect(sub)}
                  >
                    {deletingId === sub.id ? "Removing..." : "Disconnect"}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      <div className="grid gap-4 lg:grid-cols-3">
        {/* 1. OpenAI ChatGPT Subscription */}
        <Card title="OpenAI · ChatGPT Plan">
          <div className="space-y-4 text-sm text-slate-300">
            <div className="space-y-3">
              <p className="text-xs text-slate-400">
                Use your existing <strong>ChatGPT Go, Plus, Pro, or Business</strong> plan directly
                on native agents (<code>openai-chatgpt:*</code>) — no API key needed.
              </p>

              <ol className="list-decimal space-y-1.5 pl-4 text-xs text-slate-300">
                <li>
                  Click <strong>Continue with ChatGPT</strong> and allow{" "}
                  <em>Use your ChatGPT plan</em>.
                </li>
                <li>
                  {guides?.canUseLocalCallback ? (
                    <>Local OrgOps catches the callback automatically — you’re done.</>
                  ) : (
                    <>
                      Your browser will redirect to <code>http://127.0.0.1:1455/auth/callback?...</code>{" "}
                      — copy that URL from your address bar and paste it below.
                    </>
                  )}
                </li>
              </ol>

              <Button
                type="button"
                className="w-full"
                disabled={openaiBusy}
                onClick={() => void handleStartOpenAi()}
              >
                {openaiBusy ? "Opening ChatGPT..." : "Continue with ChatGPT"}
              </Button>

              {openaiPending ? (
                <div className="space-y-2 rounded border border-sky-500/30 bg-sky-500/5 p-3">
                  <div className="text-xs text-sky-200">
                    {openaiPending.mode === "loopback"
                      ? "Waiting for ChatGPT sign-in in the opened tab (or paste the redirect URL manually if blocked):"
                      : "After approving in the new tab, paste the http://127.0.0.1:1455/auth/callback?... URL here:"}
                  </div>
                  <Input
                    placeholder="http://127.0.0.1:1455/auth/callback?code=...&state=..."
                    value={openaiCallbackUrl}
                    onChange={(e) => setOpenaiCallbackUrl(e.target.value)}
                  />
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      className="flex-1 text-xs"
                      disabled={openaiBusy || !openaiCallbackUrl.trim()}
                      onClick={() => void handleCompleteOpenAi()}
                    >
                      Finish Connection
                    </Button>
                    <a
                      href={openaiPending.authorizeUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="text-xs text-sky-400 underline"
                    >
                      Re-open tab
                    </a>
                  </div>
                </div>
              ) : null}

              {openaiError ? <div className="text-xs text-rose-400">{openaiError}</div> : null}
            </div>

            <div className="border-t border-slate-800 pt-2 text-[11px] text-slate-500">
              Tokens refresh automatically (1h access / 30d rotating refresh). Manage per-app caps in{" "}
              <a
                href="https://chatgpt.com/#settings/Usage"
                target="_blank"
                rel="noreferrer"
                className="text-sky-400 underline"
              >
                ChatGPT Settings → Usage
              </a>
              .
            </div>
          </div>
        </Card>

        {/* 2. Anthropic Claude Subscription */}
        <Card title="Anthropic · Claude Plan">
          <div className="space-y-4 text-sm text-slate-300">
            <div className="space-y-3">
              <div className="grid grid-cols-2 rounded border border-slate-800 bg-slate-950 p-1 text-xs">
                <button
                  type="button"
                  className={`rounded px-2 py-1.5 font-medium transition ${
                    anthropicMode === "anthropic_credits"
                      ? "bg-slate-800 text-white"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                  onClick={() => {
                    setAnthropicMode("anthropic_credits");
                    setAnthropicError(null);
                  }}
                >
                  Native Agents
                </button>
                <button
                  type="button"
                  className={`rounded px-2 py-1.5 font-medium transition ${
                    anthropicMode === "anthropic_claude_code"
                      ? "bg-slate-800 text-white"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                  onClick={() => {
                    setAnthropicMode("anthropic_claude_code");
                    setAnthropicError(null);
                  }}
                >
                  Claude Code
                </button>
              </div>

              {anthropicMode === "anthropic_credits" ? (
                <>
                  <p className="text-xs text-slate-400">
                    <strong>Claude Max ($100/mo), Ultra ($200/mo) & Team (up to $500/mo)</strong>{" "}
                    include monthly Claude API credits — no credit card required.
                  </p>
                  <ol className="list-decimal space-y-1.5 pl-4 text-xs text-slate-300">
                    <li>
                      Open{" "}
                      <a
                        href="https://claude.ai/settings/billing"
                        target="_blank"
                        rel="noreferrer"
                        className="text-sky-400 underline"
                      >
                        claude.ai Billing
                      </a>{" "}
                      → click <strong>Link organization</strong> to claim your monthly credits.
                    </li>
                    <li>
                      Copy an API key from{" "}
                      <a
                        href="https://platform.claude.com/settings/keys"
                        target="_blank"
                        rel="noreferrer"
                        className="text-sky-400 underline"
                      >
                        Console API Keys
                      </a>{" "}
                      and paste it below.
                    </li>
                  </ol>
                </>
              ) : (
                <>
                  <p className="text-xs text-slate-400">
                    <strong>All paid Claude plans (Pro, Max, Ultra, Team)</strong> can share a
                    1-year Claude Code token across wrapped Claude Code agents.
                  </p>
                  <ol className="list-decimal space-y-1.5 pl-4 text-xs text-slate-300">
                    <li>
                      Run{" "}
                      <code className="rounded bg-slate-900 px-1.5 py-0.5 text-sky-300">
                        claude setup-token
                      </code>{" "}
                      <button
                        type="button"
                        className="ml-1 text-sky-400 underline"
                        onClick={() => void copyCommand("claude setup-token")}
                      >
                        {copiedCmd ? "Copied" : "Copy"}
                      </button>{" "}
                      <span className="text-slate-500">
                        (install: <code>npm i -g @anthropic-ai/claude-code</code>)
                      </span>
                    </li>
                    <li>Paste the printed <code>sk-ant-oat01-...</code> token below.</li>
                  </ol>
                </>
              )}

              <Input
                type="password"
                autoComplete="off"
                placeholder={
                  anthropicMode === "anthropic_credits"
                    ? "sk-ant-api03-..."
                    : "sk-ant-oat01-..."
                }
                value={anthropicToken}
                onChange={(e) => setAnthropicToken(e.target.value)}
              />

              <Button
                type="button"
                className="w-full"
                disabled={anthropicBusy || !anthropicToken.trim()}
                onClick={() => void handleConnectAnthropic()}
              >
                {anthropicBusy
                  ? "Verifying..."
                  : anthropicMode === "anthropic_credits"
                    ? "Connect & Enable Claude Models"
                    : "Save Shared Claude Code Token"}
              </Button>

              {anthropicError ? (
                <div className="space-y-1.5 rounded border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-200">
                  <div>{anthropicError.error}</div>
                  {anthropicError.suggestedProvider === "anthropic_claude_code" ||
                  anthropicError.suggestedProvider === "anthropic_credits" ? (
                    <button
                      type="button"
                      className="font-medium text-sky-300 underline"
                      onClick={() => {
                        setAnthropicMode(
                          anthropicError.suggestedProvider as
                            | "anthropic_credits"
                            | "anthropic_claude_code",
                        );
                        setAnthropicError(null);
                      }}
                    >
                      Switch to{" "}
                      {anthropicError.suggestedProvider === "anthropic_claude_code"
                        ? "Claude Code"
                        : "Native Agents"}{" "}
                      tab
                    </button>
                  ) : null}
                </div>
              ) : null}

              {anthropicMode === "anthropic_claude_code" && hasClaudeCodeSub && onCreateAgent ? (
                <div className="space-y-2 rounded border border-emerald-500/30 bg-emerald-500/5 p-2.5">
                  <div className="text-xs font-medium text-emerald-300">
                    Quick-create a Claude Code agent using this subscription
                  </div>
                  <div className="flex gap-2">
                    <Input
                      value={claudeAgentName}
                      onChange={(e) => setClaudeAgentName(e.target.value)}
                      placeholder="Agent name"
                    />
                    <Button
                      type="button"
                      variant="secondary"
                      className="shrink-0 text-xs"
                      disabled={creatingClaudeAgent || !claudeAgentName.trim()}
                      onClick={() => void handleCreateClaudeCodeAgent()}
                    >
                      {creatingClaudeAgent ? "Creating..." : "Create"}
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>

            <div className="border-t border-slate-800 pt-2 text-[11px] text-slate-500">
              {anthropicMode === "anthropic_credits"
                ? "Works on all native CLASSIC & RLM agents (anthropic:*)."
                : "Wrapped Claude Code agents automatically block ANTHROPIC_API_KEY so API billing is never triggered by mistake."}
            </div>
          </div>
        </Card>

        {/* 3. Google Gemini 4 Neon Subscription */}
        <Card title="Google · Gemini 4 Neon Plan">
          <div className="space-y-4 text-sm text-slate-300">
            <div className="space-y-3">
              <p className="text-xs text-slate-400">
                Use your existing <strong>Google AI Pro ($10/mo)</strong> or{" "}
                <strong>AI Ultra ($40–$100/mo)</strong> monthly API credits on{" "}
                <code>google:gemini-4-neon</code> across all agents.
              </p>

              <ol className="list-decimal space-y-1.5 pl-4 text-xs text-slate-300">
                <li>
                  Sign in to{" "}
                  <a
                    href="https://aistudio.google.com/"
                    target="_blank"
                    rel="noreferrer"
                    className="text-sky-400 underline"
                  >
                    Google AI Studio
                  </a>{" "}
                  (same Gmail as your plan) → click <strong>Claim monthly credits</strong>{" "}
                  <span className="text-slate-400">
                    (one-time $5 Prepay activates credits; credits spend first and last 12 months;
                    leave Auto-apply checked)
                  </span>
                  .
                </li>
                <li>
                  Copy your key from{" "}
                  <a
                    href="https://aistudio.google.com/apikey"
                    target="_blank"
                    rel="noreferrer"
                    className="text-sky-400 underline"
                  >
                    AI Studio API Keys
                  </a>{" "}
                  and paste it below.
                </li>
              </ol>

              <Input
                type="password"
                autoComplete="off"
                placeholder="AIza..."
                value={googleToken}
                onChange={(e) => setGoogleToken(e.target.value)}
              />

              <Button
                type="button"
                className="w-full"
                disabled={googleBusy || !googleToken.trim()}
                onClick={() => void handleConnectGoogle()}
              >
                {googleBusy ? "Verifying Gemini 4 Neon..." : "Connect & Enable Gemini 4 Neon"}
              </Button>

              {googleError ? <div className="text-xs text-rose-400">{googleError}</div> : null}
            </div>

            <div className="border-t border-slate-800 pt-2 text-[11px] text-slate-500">
              Auto-enables <code>google:gemini-4-neon</code> (1M context, Do/Think thinking levels)
              and Gemini Live voice. Set an optional monthly spend cap in{" "}
              <a
                href="https://aistudio.google.com/billing"
                target="_blank"
                rel="noreferrer"
                className="text-sky-400 underline"
              >
                AI Studio Billing
              </a>
              .
            </div>
          </div>
        </Card>
      </div>
    </div>
  );
}
