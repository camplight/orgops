import { useEffect, useState, type ChangeEvent } from "react";
import type { Agent, Channel } from "../types";
import { apiFetch, apiJson, getApiHeaders } from "../api";
import { Button, Card, Input, Label, Select } from "../components/ui";
import {
  brandingInitials,
  DEFAULT_INSTANCE_BRANDING,
  type InstanceBranding,
} from "../branding";

type ErrorEscalationSettings = {
  enabled: boolean;
  targetAgentName: string;
  targetChannelId: string | null;
  includeTurnFailed: boolean;
  includeDeadlettered: boolean;
  cooldownMs: number;
  updatedAt: number;
};

type SettingsScreenProps = {
  agents: Agent[];
  channels: Channel[];
  branding: InstanceBranding;
  onBrandingSaved: (branding: InstanceBranding) => void;
};

export function SettingsScreen({
  agents,
  channels,
  branding,
  onBrandingSaved,
}: SettingsScreenProps) {
  // Error escalation state
  const [escalationLoading, setEscalationLoading] = useState(true);
  const [escalationSaving, setEscalationSaving] = useState(false);
  const [escalationMessage, setEscalationMessage] = useState<string | null>(null);
  const [escalationError, setEscalationError] = useState<string | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [targetAgentName, setTargetAgentName] = useState("system");
  const [targetChannelId, setTargetChannelId] = useState("");
  const [includeTurnFailed, setIncludeTurnFailed] = useState(true);
  const [includeDeadlettered, setIncludeDeadlettered] = useState(true);
  const [cooldownSeconds, setCooldownSeconds] = useState("60");

  // Branding state
  const [appName, setAppName] = useState(branding.appName);
  const [subtitle, setSubtitle] = useState(branding.subtitle);
  const [primaryColor, setPrimaryColor] = useState(branding.primaryColor);
  const [accentColor, setAccentColor] = useState(branding.accentColor);
  const [topbarBgColor, setTopbarBgColor] = useState(branding.topbarBgColor);
  const [topbarTextColor, setTopbarTextColor] = useState(branding.topbarTextColor);
  const [sidebarBgColor, setSidebarBgColor] = useState(branding.sidebarBgColor);
  const [iconUrl, setIconUrl] = useState(branding.hasUploadedIcon ? "" : branding.iconUrl);
  const [iconDataUrl, setIconDataUrl] = useState<string | undefined>(undefined);
  const [previewIconUrl, setPreviewIconUrl] = useState(branding.iconUrl);
  const [brandingSaving, setBrandingSaving] = useState(false);
  const [brandingMessage, setBrandingMessage] = useState<string | null>(null);
  const [brandingError, setBrandingError] = useState<string | null>(null);

  useEffect(() => {
    setAppName(branding.appName);
    setSubtitle(branding.subtitle);
    setPrimaryColor(branding.primaryColor);
    setAccentColor(branding.accentColor);
    setTopbarBgColor(branding.topbarBgColor);
    setTopbarTextColor(branding.topbarTextColor);
    setSidebarBgColor(branding.sidebarBgColor);
    setIconUrl(branding.hasUploadedIcon ? "" : branding.iconUrl);
    setPreviewIconUrl(branding.iconUrl);
  }, [branding]);

  useEffect(() => {
    let active = true;
    setEscalationLoading(true);
    apiJson<ErrorEscalationSettings>("/api/admin/error-escalation")
      .then((data) => {
        if (!active) return;
        setEnabled(Boolean(data.enabled));
        setTargetAgentName(data.targetAgentName || "system");
        setTargetChannelId(data.targetChannelId ?? "");
        setIncludeTurnFailed(data.includeTurnFailed !== false);
        setIncludeDeadlettered(data.includeDeadlettered !== false);
        setCooldownSeconds(String(Math.round((data.cooldownMs ?? 60_000) / 1000)));
      })
      .catch((err) => {
        if (!active) return;
        setEscalationError(err instanceof Error ? err.message : "Failed to load escalation settings");
      })
      .finally(() => {
        if (active) setEscalationLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  async function saveEscalation() {
    setEscalationSaving(true);
    setEscalationMessage(null);
    setEscalationError(null);
    try {
      const parsedSeconds = Math.max(0, Math.min(3600, Number(cooldownSeconds) || 0));
      const res = await apiFetch("/api/admin/error-escalation", {
        method: "PUT",
        headers: getApiHeaders(),
        body: JSON.stringify({
          enabled,
          targetAgentName: targetAgentName.trim() || "system",
          targetChannelId: targetChannelId.trim() || null,
          includeTurnFailed,
          includeDeadlettered,
          cooldownMs: parsedSeconds * 1000,
        }),
      });
      const updated = (await res.json()) as ErrorEscalationSettings;
      setEnabled(updated.enabled);
      setTargetAgentName(updated.targetAgentName);
      setTargetChannelId(updated.targetChannelId ?? "");
      setCooldownSeconds(String(Math.round(updated.cooldownMs / 1000)));
      setEscalationMessage("Error escalation settings saved.");
    } catch (err) {
      setEscalationError(err instanceof Error ? err.message : "Failed to save escalation settings");
    } finally {
      setEscalationSaving(false);
    }
  }

  function handleIconFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > 512 * 1024) {
      setBrandingError("Icon file must be 512 KB or smaller.");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      if (!result.startsWith("data:image/")) {
        setBrandingError("Please select a PNG, JPG, GIF, WebP, or SVG image.");
        return;
      }
      setBrandingError(null);
      setIconDataUrl(result);
      setPreviewIconUrl(result);
    };
    reader.readAsDataURL(file);
  }

  async function saveBranding(override?: Partial<InstanceBranding> & { iconDataUrl?: string }) {
    setBrandingSaving(true);
    setBrandingMessage(null);
    setBrandingError(null);
    try {
      const payload = {
        appName: (override?.appName ?? appName).trim() || "OrgOps",
        subtitle: (override?.subtitle ?? subtitle).trim(),
        primaryColor: override?.primaryColor ?? primaryColor,
        accentColor: override?.accentColor ?? accentColor,
        topbarBgColor: override?.topbarBgColor ?? topbarBgColor,
        topbarTextColor: override?.topbarTextColor ?? topbarTextColor,
        sidebarBgColor: override?.sidebarBgColor ?? sidebarBgColor,
        iconUrl: override?.iconUrl ?? iconUrl.trim(),
        ...(override?.iconDataUrl !== undefined
          ? { iconDataUrl: override.iconDataUrl }
          : iconDataUrl !== undefined
            ? { iconDataUrl }
            : {}),
      };
      const res = await apiFetch("/api/admin/branding", {
        method: "PUT",
        headers: getApiHeaders(),
        body: JSON.stringify(payload),
      });
      const updated = (await res.json()) as InstanceBranding;
      setIconDataUrl(undefined);
      onBrandingSaved(updated);
      setBrandingMessage("Instance branding saved and applied across User UI and Admin UI.");
    } catch (err) {
      setBrandingError(err instanceof Error ? err.message : "Failed to save branding");
    } finally {
      setBrandingSaving(false);
    }
  }

  const effectivePreviewIcon = previewIconUrl || iconUrl.trim();
  const nonArchivedChannels = channels;

  return (
    <div className="space-y-6 max-w-4xl">
      <Card>
        <div className="space-y-4">
          <div>
            <h2 className="text-lg font-semibold text-slate-100">Error Escalation</h2>
            <p className="text-sm text-slate-400">
              Automatically escalate agent turn failures and deadlettered events as structured{" "}
              <code className="text-xs text-slate-300">support.incident.created</code> events to a
              designated System or Support agent instead of only showing a channel error message.
            </p>
          </div>

          {escalationError ? (
            <div className="rounded border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-sm text-rose-200">
              {escalationError}
            </div>
          ) : null}
          {escalationMessage ? (
            <div className="rounded border border-emerald-500/40 bg-emerald-950/50 px-3 py-2 text-sm text-emerald-200">
              {escalationMessage}
            </div>
          ) : null}

          {escalationLoading ? (
            <div className="text-sm text-slate-400">Loading error escalation settings...</div>
          ) : (
            <div className="space-y-4">
              <label className="flex items-center gap-2 text-sm text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => setEnabled(e.target.checked)}
                />
                <span>Enable automatic error escalation</span>
              </label>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <Label>Target Support / System Agent</Label>
                  <Select
                    value={targetAgentName}
                    onChange={(e) => setTargetAgentName(e.target.value)}
                  >
                    {!agents.some((a) => a.name === targetAgentName) && targetAgentName ? (
                      <option value={targetAgentName}>{targetAgentName}</option>
                    ) : null}
                    {agents.map((agent) => (
                      <option key={agent.name} value={agent.name}>
                        {agent.name}
                        {agent.agentRole === "SYSTEM" ? " (system)" : ""}
                      </option>
                    ))}
                  </Select>
                  <p className="text-xs text-slate-500">
                    Errors caused by this target agent are ignored automatically to prevent loops.
                  </p>
                </div>

                <div className="space-y-1.5">
                  <Label>Target Channel (optional)</Label>
                  <Select
                    value={targetChannelId}
                    onChange={(e) => setTargetChannelId(e.target.value)}
                  >
                    <option value="">Auto-resolve target agent channel</option>
                    {nonArchivedChannels.map((channel) => (
                      <option key={channel.id} value={channel.id}>
                        #{channel.name} ({channel.kind ?? "GROUP"})
                      </option>
                    ))}
                  </Select>
                  <p className="text-xs text-slate-500">
                    Leave blank to deliver directly to the target agent&apos;s inbox/lifecycle channel.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-start">
                <div className="space-y-1.5">
                  <Label>Cooldown per error signature (seconds)</Label>
                  <Input
                    type="number"
                    min={0}
                    max={3600}
                    value={cooldownSeconds}
                    onChange={(e) => setCooldownSeconds(e.target.value)}
                  />
                </div>
                <label className="flex items-center gap-2 text-sm text-slate-300 md:pt-7 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={includeTurnFailed}
                    onChange={(e) => setIncludeTurnFailed(e.target.checked)}
                  />
                  <span>Escalate turn failures</span>
                </label>
                <label className="flex items-center gap-2 text-sm text-slate-300 md:pt-7 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={includeDeadlettered}
                    onChange={(e) => setIncludeDeadlettered(e.target.checked)}
                  />
                  <span>Escalate deadlettered events</span>
                </label>
              </div>

              <div className="flex justify-end">
                <Button disabled={escalationSaving} onClick={() => void saveEscalation()}>
                  {escalationSaving ? "Saving..." : "Save Escalation Settings"}
                </Button>
              </div>
            </div>
          )}
        </div>
      </Card>

      <Card>
        <div className="space-y-5">
          <div>
            <h2 className="text-lg font-semibold text-slate-100">Instance Branding</h2>
            <p className="text-sm text-slate-400">
              Customize the application name, subtitle, colors, and icon shared across User UI,
              Admin UI, login screens, and embedded host apps via{" "}
              <code className="text-xs text-slate-300">GET /api/branding</code>.
            </p>
          </div>

          {brandingError ? (
            <div className="rounded border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-sm text-rose-200">
              {brandingError}
            </div>
          ) : null}
          {brandingMessage ? (
            <div className="rounded border border-emerald-500/40 bg-emerald-950/50 px-3 py-2 text-sm text-emerald-200">
              {brandingMessage}
            </div>
          ) : null}

          {/* Live Preview */}
          <div
            className="rounded-lg border border-slate-700 p-4 flex items-center justify-between gap-4"
            style={{
              backgroundColor: topbarBgColor || "#0f172a",
              color: topbarTextColor || "#ffffff",
            }}
          >
            <div className="flex items-center gap-3">
              <div
                className="w-10 h-10 rounded-xl flex items-center justify-center font-bold text-sm overflow-hidden shrink-0"
                style={{ backgroundColor: primaryColor || "#2563eb", color: "#ffffff" }}
              >
                {effectivePreviewIcon ? (
                  <img
                    src={effectivePreviewIcon}
                    alt={appName || "Brand icon"}
                    className="w-full h-full object-cover"
                  />
                ) : (
                  brandingInitials(appName || "OrgOps")
                )}
              </div>
              <div>
                <div className="font-semibold text-base leading-tight">
                  {appName.trim() || "OrgOps"}
                </div>
                <div className="text-xs opacity-75">{subtitle.trim() || "User workspace"}</div>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <span
                className="px-2.5 py-1 rounded-md text-xs font-semibold text-white"
                style={{ backgroundColor: primaryColor || "#2563eb" }}
              >
                Primary
              </span>
              <span
                className="px-2.5 py-1 rounded-md text-xs font-semibold text-white"
                style={{ backgroundColor: accentColor || "#0ea5e9" }}
              >
                Accent
              </span>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <Label>Application Name</Label>
              <Input
                value={appName}
                onChange={(e) => setAppName(e.target.value)}
                placeholder="OrgOps"
              />
            </div>
            <div className="space-y-1.5">
              <Label>Subtitle</Label>
              <Input
                value={subtitle}
                onChange={(e) => setSubtitle(e.target.value)}
                placeholder="User workspace"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <Label>Primary Color</Label>
              <div className="flex items-center gap-2">
                <input
                  type="color"
                  value={primaryColor || "#2563eb"}
                  onChange={(e) => setPrimaryColor(e.target.value)}
                  className="h-9 w-12 rounded border border-slate-700 bg-slate-900 cursor-pointer"
                />
                <Input
                  value={primaryColor}
                  onChange={(e) => setPrimaryColor(e.target.value)}
                  placeholder="#2563eb"
                />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label>Accent Color</Label>
              <div className="flex items-center gap-2">
                <input
                  type="color"
                  value={accentColor || "#0ea5e9"}
                  onChange={(e) => setAccentColor(e.target.value)}
                  className="h-9 w-12 rounded border border-slate-700 bg-slate-900 cursor-pointer"
                />
                <Input
                  value={accentColor}
                  onChange={(e) => setAccentColor(e.target.value)}
                  placeholder="#0ea5e9"
                />
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="space-y-1.5">
              <Label>Topbar Background (optional)</Label>
              <div className="flex items-center gap-2">
                <input
                  type="color"
                  value={topbarBgColor || "#0f172a"}
                  onChange={(e) => setTopbarBgColor(e.target.value)}
                  className="h-9 w-10 rounded border border-slate-700 bg-slate-900 cursor-pointer"
                />
                <Input
                  value={topbarBgColor}
                  onChange={(e) => setTopbarBgColor(e.target.value)}
                  placeholder="Default"
                />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label>Topbar Text (optional)</Label>
              <div className="flex items-center gap-2">
                <input
                  type="color"
                  value={topbarTextColor || "#ffffff"}
                  onChange={(e) => setTopbarTextColor(e.target.value)}
                  className="h-9 w-10 rounded border border-slate-700 bg-slate-900 cursor-pointer"
                />
                <Input
                  value={topbarTextColor}
                  onChange={(e) => setTopbarTextColor(e.target.value)}
                  placeholder="Default"
                />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label>Sidebar Background (optional)</Label>
              <div className="flex items-center gap-2">
                <input
                  type="color"
                  value={sidebarBgColor || "#0f172a"}
                  onChange={(e) => setSidebarBgColor(e.target.value)}
                  className="h-9 w-10 rounded border border-slate-700 bg-slate-900 cursor-pointer"
                />
                <Input
                  value={sidebarBgColor}
                  onChange={(e) => setSidebarBgColor(e.target.value)}
                  placeholder="Default"
                />
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <Label>Icon URL (https:// or /path)</Label>
              <Input
                value={iconUrl}
                onChange={(e) => {
                  setIconUrl(e.target.value);
                  setIconDataUrl("");
                  setPreviewIconUrl(e.target.value);
                }}
                placeholder="https://example.com/logo.svg"
              />
            </div>
            <div className="space-y-1.5">
              <Label>Or Upload Icon (PNG / SVG / WebP, max 512 KB)</Label>
              <div className="flex items-center gap-2">
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml"
                  onChange={handleIconFileChange}
                  className="block w-full text-xs text-slate-300 file:mr-3 file:py-1.5 file:px-3 file:rounded file:border-0 file:bg-slate-800 file:text-slate-200 hover:file:bg-slate-700"
                />
                {effectivePreviewIcon ? (
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => {
                      setIconUrl("");
                      setIconDataUrl("");
                      setPreviewIconUrl("");
                    }}
                  >
                    Clear
                  </Button>
                ) : null}
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 pt-2">
            <Button
              type="button"
              variant="secondary"
              disabled={brandingSaving}
              onClick={() =>
                void saveBranding({
                  ...DEFAULT_INSTANCE_BRANDING,
                  iconUrl: "",
                  iconDataUrl: "",
                })
              }
            >
              Reset to Defaults
            </Button>
            <Button disabled={brandingSaving} onClick={() => void saveBranding()}>
              {brandingSaving ? "Saving..." : "Save Branding"}
            </Button>
          </div>
        </div>
      </Card>
    </div>
  );
}
