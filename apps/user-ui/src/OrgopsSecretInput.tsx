import { FormEvent, useState } from "react";
import { apiFetch, getApiHeaders } from "./api";
import type { SecretInputSpec } from "./secretInputMarkdown";

type OrgopsSecretInputProps = {
  spec: SecretInputSpec;
  agentName?: string;
  channelId?: string | null;
};

function errorText(error: unknown) {
  const detail = error instanceof Error ? error.message : "Unable to save secret";
  try {
    const parsed = JSON.parse(detail) as { error?: unknown };
    if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error;
  } catch {
    // Response body is already plain text.
  }
  return detail || "Unable to save secret";
}

type SubmitTone = "success" | "error";

export function OrgopsSecretInput({ spec, agentName = "", channelId = null }: OrgopsSecretInputProps) {
  const [value, setValue] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [status, setStatus] = useState<{ tone: SubmitTone; text: string } | null>(null);

  const agent = agentName.trim();
  const normalizedScopeId = spec.scopeId.trim();
  const normalizedScopeType =
    spec.scopeType.trim() && spec.scopeType.trim() !== "package"
      ? spec.scopeType.trim()
      : normalizedScopeId
        ? "private"
        : "";
  const explicitScope = normalizedScopeType.length > 0;
  const resolvedScopeType = explicitScope ? normalizedScopeType : "private";
  const resolvedScopeId =
    resolvedScopeType === "public"
      ? ""
      : normalizedScopeId || (resolvedScopeType === "private" ? agent : "");
  const canSubmit =
    spec.key.trim().length > 0 &&
    (resolvedScopeType === "public" || resolvedScopeType === "human" || resolvedScopeId.length > 0);
  const label = spec.label || `Set secret ${spec.key}`;
  const submitLabel = spec.submitLabel || "Save secret";

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!canSubmit || submitting) return;
    if (!value) {
      setStatus({ tone: "error", text: "Enter a value before saving." });
      return;
    }
    setSubmitting(true);
    setStatus(null);
    try {
      const body: Record<string, string> = {
        key: spec.key,
        value,
        scopeType: resolvedScopeType,
      };
      if (resolvedScopeId) body.scopeId = resolvedScopeId;
      if (channelId && channelId.trim()) body.channelId = channelId.trim();
      if (agent) body.notifyAgentName = agent;
      await apiFetch("/api/secrets", {
        method: "POST",
        headers: getApiHeaders(),
        body: JSON.stringify(body),
      });
      setValue("");
      const scopeDesc =
        resolvedScopeType === "private" && resolvedScopeId
          ? ` for ${resolvedScopeId}`
          : resolvedScopeType === "team" && resolvedScopeId
            ? ` for team ${resolvedScopeId}`
            : ` (${resolvedScopeType})`;
      setStatus({ tone: "success", text: `Saved ${spec.key}${scopeDesc}.` });
    } catch (error) {
      setStatus({ tone: "error", text: errorText(error) });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form className="orgops-secret-input" onSubmit={(event) => void handleSubmit(event)}>
      <div className="orgops-secret-input-head">
        <strong>{label}</strong>
        <code>
          {resolvedScopeType === "private"
            ? `for agent ${resolvedScopeId || "this agent"} · ${spec.key}`
            : `${resolvedScopeType}${resolvedScopeId ? `/${resolvedScopeId}` : ""} · ${spec.key}`}
        </code>
      </div>
      {spec.description ? <p>{spec.description}</p> : null}
      <label>
        <span>Value</span>
        <input
          type="password"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder="Enter secret value"
          autoComplete="off"
        />
      </label>
      <button disabled={!canSubmit || submitting || !value} type="submit">
        {submitting ? "Saving..." : submitLabel}
      </button>
      {status ? (
        <p className={`orgops-secret-input-status orgops-secret-input-status-${status.tone}`}>{status.text}</p>
      ) : null}
    </form>
  );
}
