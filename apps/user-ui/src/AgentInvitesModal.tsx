import { useEffect, useMemo, useRef, useState } from "react";
import { apiJson } from "./api";

type AgentInviteItem = {
  id: string;
  name: string;
  agentName: string;
  visibility: "PUBLIC" | "PRIVATE";
  runnerScopeMode: "SCOPED" | "GLOBAL";
  tokenPrefix: string;
  channelIds: string[];
  enabledSkills: string[];
  maxUses: number;
  useCount: number;
  createdAt: number;
  expiresAt?: number | null;
  revokedAt?: number | null;
  inviteLink?: string;
};

type SkillSummary = {
  name: string;
  description?: string;
};

type ChannelSummary = {
  id: string;
  name: string;
};

type AgentInvitesModalProps = {
  open: boolean;
  onClose: () => void;
  activeChannelId: string | null;
  channels: ChannelSummary[];
};

type PickerOption = {
  value: string;
  label: string;
  sublabel?: string;
  secondary?: boolean;
};

type MultiSelectPickerProps = {
  label: string;
  placeholder: string;
  options: PickerOption[];
  selected: string[];
  onToggle: (value: string) => void;
  onClear: () => void;
  secondaryToggleLabel?: string;
  emptyText?: string;
};

function MultiSelectPicker({
  label,
  placeholder,
  options,
  selected,
  onToggle,
  onClear,
  secondaryToggleLabel,
  emptyText = "No matches",
}: MultiSelectPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [showSecondary, setShowSecondary] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const handleOutside = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, [open]);

  const optionByValue = useMemo(() => {
    const map = new Map<string, PickerOption>();
    for (const opt of options) map.set(opt.value, opt);
    return map;
  }, [options]);

  const secondaryCount = useMemo(
    () => options.filter((opt) => opt.secondary).length,
    [options],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return options.filter((opt) => {
      if (opt.secondary && !showSecondary && !q && !selected.includes(opt.value)) {
        return false;
      }
      if (!q) return true;
      return `${opt.label} ${opt.sublabel ?? ""}`.toLowerCase().includes(q);
    });
  }, [options, query, showSecondary, selected]);

  return (
    <div className="invite-picker" ref={rootRef}>
      <div className="invite-picker-head">
        <span className="invite-chip-label">
          {label}
          <span className="invite-picker-count"> ({selected.length})</span>
        </span>
        {selected.length > 0 ? (
          <button type="button" className="invite-picker-clear" onClick={onClear}>
            Clear
          </button>
        ) : null}
      </div>

      <div
        className={`invite-picker-box${open ? " open" : ""}`}
        onClick={() => setOpen(true)}
      >
        <div className="invite-picker-tokens">
          {selected.map((val) => {
            const opt = optionByValue.get(val);
            return (
              <span className="invite-picker-token" key={val}>
                <span>{opt ? opt.label : val}</span>
                <button
                  type="button"
                  aria-label={`Remove ${opt ? opt.label : val}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggle(val);
                  }}
                >
                  ×
                </button>
              </span>
            );
          })}
          <input
            type="text"
            className="invite-picker-input"
            value={query}
            onFocus={() => setOpen(true)}
            onChange={(e) => {
              setQuery(e.target.value);
              if (!open) setOpen(true);
            }}
            placeholder={selected.length === 0 ? placeholder : "Add..."}
          />
        </div>
        <button
          type="button"
          className="invite-picker-caret"
          aria-label={`Toggle ${label} dropdown`}
          onClick={(e) => {
            e.stopPropagation();
            setOpen((prev) => !prev);
          }}
        >
          {open ? "▴" : "▾"}
        </button>
      </div>

      {open ? (
        <div className="invite-picker-dropdown" role="listbox" aria-multiselectable="true">
          <div className="invite-picker-list">
            {filtered.length === 0 ? (
              <div className="invite-picker-empty">{emptyText}</div>
            ) : (
              filtered.map((opt) => {
                const isSelected = selected.includes(opt.value);
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={`invite-picker-option${isSelected ? " selected" : ""}`}
                    onClick={() => onToggle(opt.value)}
                    title={opt.sublabel || opt.label}
                  >
                    <span className="invite-picker-check">{isSelected ? "✓" : ""}</span>
                    <span className="invite-picker-option-text">
                      <span className="invite-picker-option-label">{opt.label}</span>
                      {opt.sublabel ? (
                        <span className="invite-picker-option-sub">{opt.sublabel}</span>
                      ) : null}
                    </span>
                  </button>
                );
              })
            )}
          </div>
          {secondaryCount > 0 && secondaryToggleLabel && !query.trim() ? (
            <div className="invite-picker-footer">
              <button
                type="button"
                className="invite-picker-secondary-toggle"
                onClick={() => setShowSecondary((prev) => !prev)}
              >
                {showSecondary
                  ? `Hide ${secondaryToggleLabel}`
                  : `Show ${secondaryToggleLabel} (+${secondaryCount})`}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function isSecondaryChannel(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith("direct-") || lower.startsWith("embed:");
}

export function AgentInvitesModal({
  open,
  onClose,
  activeChannelId,
  channels,
}: AgentInvitesModalProps) {
  const [invites, setInvites] = useState<AgentInviteItem[]>([]);
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [agentName, setAgentName] = useState("");
  const [inviteLabel, setInviteLabel] = useState("");
  const [visibility, setVisibility] = useState<"PUBLIC" | "PRIVATE">("PUBLIC");
  const [runnerScopeMode, setRunnerScopeMode] = useState<"SCOPED" | "GLOBAL">("SCOPED");
  const [selectedChannels, setSelectedChannels] = useState<string[]>(
    activeChannelId ? [activeChannelId] : [],
  );
  const [selectedSkills, setSelectedSkills] = useState<string[]>(["coordination"]);
  const [expiresHours, setExpiresHours] = useState("72");
  const [latestLink, setLatestLink] = useState<{ agentName: string; url: string } | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setSelectedChannels(activeChannelId ? [activeChannelId] : []);
    let cancelled = false;
    setLoading(true);
    Promise.all([
      apiJson<AgentInviteItem[]>("/agent-invites").catch(() => []),
      apiJson<SkillSummary[]>("/skills").catch(() => []),
    ])
      .then(([inviteRows, skillRows]) => {
        if (cancelled) return;
        setInvites(Array.isArray(inviteRows) ? inviteRows : []);
        setSkills(Array.isArray(skillRows) ? skillRows : []);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, activeChannelId]);

  const channelOptions = useMemo<PickerOption[]>(
    () =>
      channels.map((ch) => ({
        value: ch.id,
        label: `#${ch.name}`,
        secondary: isSecondaryChannel(ch.name),
      })),
    [channels],
  );

  const skillOptions = useMemo<PickerOption[]>(
    () =>
      skills.map((skill) => ({
        value: skill.name,
        label: skill.name,
        sublabel: skill.description,
      })),
    [skills],
  );

  if (!open) return null;

  const toggleChannel = (id: string) => {
    setSelectedChannels((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const toggleSkill = (name: string) => {
    setSelectedSkills((prev) =>
      prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name],
    );
  };

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedAgent = agentName.trim();
    if (!trimmedAgent) {
      setError("Agent name is required (letters, numbers, ., _, -).");
      return;
    }
    setCreating(true);
    setError(null);
    try {
      const hoursNum = Number(expiresHours);
      const expiresAt =
        Number.isFinite(hoursNum) && hoursNum > 0
          ? Date.now() + Math.floor(hoursNum * 3600 * 1000)
          : undefined;
      const created = await apiJson<AgentInviteItem>("/agent-invites", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          agentName: trimmedAgent,
          ...(inviteLabel.trim() ? { name: inviteLabel.trim() } : {}),
          visibility,
          runnerScopeMode,
          channelIds: selectedChannels,
          enabledSkills: selectedSkills,
          ...(expiresAt ? { expiresAt } : {}),
        }),
      });
      setInvites((prev) => [created, ...prev]);
      if (created.inviteLink) {
        setLatestLink({ agentName: created.agentName, url: created.inviteLink });
      }
      setAgentName("");
      setInviteLabel("");
      setCopied(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create invite.");
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (id: string) => {
    setError(null);
    try {
      const updated = await apiJson<AgentInviteItem>(
        `/agent-invites/${encodeURIComponent(id)}/revoke`,
        {
          method: "POST",
        },
      );
      setInvites((prev) => prev.map((item) => (item.id === id ? updated : item)));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to revoke invite.");
    }
  };

  const handleReissue = async (id: string) => {
    setError(null);
    try {
      const updated = await apiJson<AgentInviteItem>(
        `/agent-invites/${encodeURIComponent(id)}/reissue`,
        {
          method: "POST",
        },
      );
      setInvites((prev) => prev.map((item) => (item.id === id ? updated : item)));
      if (updated.inviteLink) {
        setLatestLink({ agentName: updated.agentName, url: updated.inviteLink });
        setCopied(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to reissue invite.");
    }
  };

  const copyPrompt = async (url: string, targetAgent: string) => {
    const prompt = `Join OrgOps as wrapped agent "${targetAgent}" using this invite link:\n${url}\n\nFetch the URL (GET), follow the bootstrap instructions, and POST ${url}/redeem to obtain your scoped runner token.`;
    try {
      await navigator.clipboard.writeText(prompt);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="orgops-modal-backdrop" onClick={onClose} role="presentation">
      <div
        className="orgops-modal-card orgops-modal-wide"
        role="dialog"
        aria-modal="true"
        aria-label="Invite external agent"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="orgops-modal-header">
          <div>
            <h2>Invite an Agent</h2>
            <p className="orgops-modal-subtitle">
              Generate a scoped onboarding link for an external or wrapped agent runtime.
            </p>
          </div>
          <button type="button" className="orgops-modal-close" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>

        {error ? (
          <div className="notice error" role="alert">
            {error}
          </div>
        ) : null}

        {latestLink ? (
          <div className="invite-link-callout">
            <div className="invite-link-callout-head">
              <strong>One-time invite ready for {latestLink.agentName}</strong>
              <button
                type="button"
                onClick={() => void copyPrompt(latestLink.url, latestLink.agentName)}
              >
                {copied ? "Copied prompt" : "Copy onboarding prompt"}
              </button>
            </div>
            <code className="invite-link-code">{latestLink.url}</code>
          </div>
        ) : null}

        <form className="invite-create-form" onSubmit={handleCreate}>
          <div className="invite-form-grid">
            <label>
              <span>Agent name *</span>
              <input
                type="text"
                value={agentName}
                onChange={(e) => setAgentName(e.target.value)}
                placeholder="e.g. cursor-dev-agent"
                required
              />
            </label>
            <label>
              <span>Invite label (optional)</span>
              <input
                type="text"
                value={inviteLabel}
                onChange={(e) => setInviteLabel(e.target.value)}
                placeholder="e.g. Laptop runner"
              />
            </label>
            <label>
              <span>Visibility</span>
              <select
                value={visibility}
                onChange={(e) => setVisibility(e.target.value as "PUBLIC" | "PRIVATE")}
              >
                <option value="PUBLIC">Public</option>
                <option value="PRIVATE">Private (only you)</option>
              </select>
            </label>
            <label>
              <span>Runner scope</span>
              <select
                value={runnerScopeMode}
                onChange={(e) => setRunnerScopeMode(e.target.value as "SCOPED" | "GLOBAL")}
              >
                <option value="SCOPED">Scoped (agent &amp; selected channels)</option>
                <option value="GLOBAL">Global</option>
              </select>
            </label>
            <label>
              <span>Expires in (hours, blank = never)</span>
              <input
                type="number"
                min="1"
                value={expiresHours}
                onChange={(e) => setExpiresHours(e.target.value)}
              />
            </label>
          </div>

          <div className="invite-pickers-grid">
            {channels.length > 0 ? (
              <MultiSelectPicker
                label="Channels"
                placeholder="Search & select channels..."
                options={channelOptions}
                selected={selectedChannels}
                onToggle={toggleChannel}
                onClear={() => setSelectedChannels([])}
                secondaryToggleLabel="DMs & embed channels"
                emptyText="No matching channels"
              />
            ) : null}

            {skills.length > 0 ? (
              <MultiSelectPicker
                label="Enabled skills"
                placeholder="Search & select skills..."
                options={skillOptions}
                selected={selectedSkills}
                onToggle={toggleSkill}
                onClear={() => setSelectedSkills([])}
                emptyText="No matching skills"
              />
            ) : null}
          </div>

          <div className="invite-form-actions">
            <button type="submit" disabled={creating}>
              {creating ? "Creating invite..." : "Create invite link"}
            </button>
          </div>
        </form>

        <div className="invite-list-section">
          <h3>Recent Invites</h3>
          {loading ? (
            <p className="orgops-modal-empty">Loading invites...</p>
          ) : invites.length === 0 ? (
            <p className="orgops-modal-empty">No invites created yet.</p>
          ) : (
            <div className="invite-list">
              {invites.map((invite) => {
                const revoked = Boolean(invite.revokedAt);
                const expired = Boolean(invite.expiresAt && invite.expiresAt <= Date.now());
                const status = revoked
                  ? "Revoked"
                  : expired
                    ? "Expired"
                    : invite.useCount >= invite.maxUses
                      ? "Redeemed"
                      : "Active";
                return (
                  <div className="invite-row" key={invite.id}>
                    <div>
                      <strong>{invite.agentName}</strong>{" "}
                      <span className="invite-meta">
                        ({invite.runnerScopeMode} · {invite.visibility} · {status})
                      </span>
                      <div className="invite-submeta">
                        Uses: {invite.useCount}/{invite.maxUses}
                        {invite.enabledSkills?.length
                          ? ` · Skills: ${invite.enabledSkills.join(", ")}`
                          : ""}
                      </div>
                    </div>
                    <div className="invite-row-actions">
                      <button type="button" onClick={() => void handleReissue(invite.id)}>
                        Reissue
                      </button>
                      {!revoked ? (
                        <button type="button" onClick={() => void handleRevoke(invite.id)}>
                          Revoke
                        </button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
