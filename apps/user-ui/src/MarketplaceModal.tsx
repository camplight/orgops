import { useEffect, useMemo, useState } from "react";
import { apiJson } from "./api";

type MarketplacePricing = {
  model: "free" | "per_turn_credits" | "subscription";
  priceCentsPerTurn: number;
  monthlyPriceCents: number;
  topUpMinCents: number;
  currency: string;
};

type MarketplaceItem = {
  id: string;
  kind: "agent" | "skill" | "remote-agent";
  name: string;
  title: string;
  summary: string;
  category: string;
  tags: string[];
  author: string;
  icon?: string;
  source: string;
  catalogId?: string;
  catalogName?: string;
  catalogUrl?: string;
  listingId?: string;
  hireEndpoint?: string;
  sellerInstanceUrl?: string;
  pricing?: MarketplacePricing;
  agentTemplate?: {
    suggestedName: string;
    mode: "CLASSIC" | "RLM_REPL" | "WRAPPED";
    recommendedModelId?: string;
    enabledSkills: string[];
    toolPolicy?: { profile?: string };
  };
  skillName?: string;
};

type InstalledAgentSummary = {
  name: string;
  mode: string;
  description?: string | null;
  canManage?: boolean;
  enabledSkills: string[];
};

type RemoteCatalogSummary = {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  createdAt: number;
  lastSyncedAt?: number | null;
  lastError?: string | null;
};

type MyListingSummary = {
  id: string;
  agentName: string;
  title: string;
  summary: string;
  category: string;
  tags: string[];
  pricing: MarketplacePricing;
  published: boolean;
  publicCatalogUrl: string;
};

type MarketplaceResponse = {
  items: MarketplaceItem[];
  categories: string[];
  installedAgents: InstalledAgentSummary[];
  catalogs: RemoteCatalogSummary[];
  myListings: MyListingSummary[];
  publicCatalogUrl: string;
  defaultModelId: string;
  availableModels?: string[];
};

type MarketplaceModalProps = {
  open: boolean;
  onClose: () => void;
  activeChannelId: string | null;
  activeChannelName?: string | null;
  onInstalled?: () => void;
};

function formatPriceBadge(pricing?: MarketplacePricing): string | null {
  if (!pricing || pricing.model === "free") return "Free";
  const cur = pricing.currency.toUpperCase();
  if (pricing.model === "per_turn_credits") {
    return `${cur} $${(pricing.priceCentsPerTurn / 100).toFixed(2)} / turn`;
  }
  return `${cur} $${(pricing.monthlyPriceCents / 100).toFixed(2)} / mo`;
}

export function MarketplaceModal({
  open,
  onClose,
  activeChannelId,
  activeChannelName,
  onInstalled,
}: MarketplaceModalProps) {
  const [tab, setTab] = useState<"browse" | "catalogs" | "publish">("browse");
  const [data, setData] = useState<MarketplaceResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [checkoutLink, setCheckoutLink] = useState<string | null>(null);

  // Browse filters & install/hire panel
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("all");
  const [selectedItem, setSelectedItem] = useState<MarketplaceItem | null>(null);
  const [installAgentName, setInstallAgentName] = useState("");
  const [installModelId, setInstallModelId] = useState("");
  const [installVisibility, setInstallVisibility] = useState<"PUBLIC" | "PRIVATE">("PUBLIC");
  const [joinActiveChannel, setJoinActiveChannel] = useState(true);
  const [buyerEmail, setBuyerEmail] = useState("");
  const [topUpDollars, setTopUpDollars] = useState("5.00");
  const [installing, setInstalling] = useState(false);

  // Remote catalog subscription form
  const [newCatalogName, setNewCatalogName] = useState("");
  const [newCatalogUrl, setNewCatalogUrl] = useState("");
  const [addingCatalog, setAddingCatalog] = useState(false);
  const [copiedCatalogUrl, setCopiedCatalogUrl] = useState(false);

  // Publish my agent form
  const [publishAgentName, setPublishAgentName] = useState("");
  const [publishTitle, setPublishTitle] = useState("");
  const [publishSummary, setPublishSummary] = useState("");
  const [publishCategory, setPublishCategory] = useState("Community");
  const [publishTags, setPublishTags] = useState("");
  const [publishPricingModel, setPublishPricingModel] = useState<
    "free" | "per_turn_credits" | "subscription"
  >("per_turn_credits");
  const [publishPriceCentsPerTurn, setPublishPriceCentsPerTurn] = useState("2");
  const [publishMonthlyPriceDollars, setPublishMonthlyPriceDollars] = useState("15.00");
  const [publishTopUpMinDollars, setPublishTopUpMinDollars] = useState("5.00");
  const [savingListing, setSavingListing] = useState(false);

  const loadCatalog = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiJson<MarketplaceResponse>("/marketplace");
      setData(res);
      if (!publishAgentName) {
        const manageable = res.installedAgents.find((a) => a.canManage !== false);
        if (manageable) {
          setPublishAgentName(manageable.name);
          setPublishTitle(manageable.name);
          setPublishSummary(manageable.description ?? "");
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load marketplace.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setSuccessMsg(null);
    setCheckoutLink(null);
    setSelectedItem(null);
    void loadCatalog();
  }, [open]);

  const filteredItems = useMemo(() => {
    const items = data?.items ?? [];
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (category !== "all" && item.category.toLowerCase() !== category.toLowerCase()) {
        return false;
      }
      if (!q) return true;
      return [
        item.title,
        item.name,
        item.summary,
        item.category,
        item.catalogName ?? "",
        ...item.tags,
      ]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
  }, [data, query, category]);

  if (!open) return null;

  const beginInstall = (item: MarketplaceItem) => {
    setSelectedItem(item);
    setError(null);
    setSuccessMsg(null);
    setCheckoutLink(null);
    if (item.kind === "agent") {
      setInstallAgentName(item.agentTemplate?.suggestedName ?? item.name);
      setInstallModelId(
        item.agentTemplate?.recommendedModelId ?? data?.defaultModelId ?? "openai:gpt-5.2",
      );
      setJoinActiveChannel(Boolean(activeChannelId));
    } else if (item.kind === "remote-agent") {
      setInstallAgentName(item.name);
      setJoinActiveChannel(Boolean(activeChannelId));
      const minCents = item.pricing?.topUpMinCents ?? 500;
      setTopUpDollars((minCents / 100).toFixed(2));
    } else {
      const firstAgent = data?.installedAgents?.[0]?.name ?? "";
      setInstallAgentName(firstAgent);
    }
  };

  const confirmInstall = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!selectedItem) return;
    setInstalling(true);
    setError(null);
    setSuccessMsg(null);
    setCheckoutLink(null);
    try {
      if (selectedItem.kind === "remote-agent") {
        const topUpCents = Math.max(50, Math.round(Number(topUpDollars || "5") * 100));
        const res = await apiJson<{
          ok: boolean;
          status?: string;
          checkoutUrl?: string;
          agentName?: string;
        }>("/marketplace/hire-remote", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            hireEndpoint: selectedItem.hireEndpoint,
            listingId: selectedItem.listingId ?? selectedItem.id,
            agentName: installAgentName.trim() || selectedItem.name,
            ...(joinActiveChannel && activeChannelId ? { channelId: activeChannelId } : {}),
            ...(buyerEmail.trim() ? { buyerEmail: buyerEmail.trim() } : {}),
            topUpCents,
          }),
        });
        if (res.status === "payment_required" && res.checkoutUrl) {
          setCheckoutLink(res.checkoutUrl);
          setSuccessMsg(
            `Scoped invite created for "${res.agentName ?? selectedItem.name}". Complete Stripe Checkout below to credit your micropayment wallet and connect the remote agent automatically.`,
          );
        } else {
          setSuccessMsg(
            `Remote agent "${res.agentName ?? selectedItem.name}" accepted your scoped invite and joined${
              joinActiveChannel && activeChannelName ? ` #${activeChannelName}` : " your OrgOps instance"
            }.`,
          );
          setSelectedItem(null);
          onInstalled?.();
        }
        await loadCatalog();
        return;
      }

      const payload =
        selectedItem.kind === "agent"
          ? {
              itemId: selectedItem.id,
              agentName: installAgentName.trim(),
              modelId: installModelId.trim() || undefined,
              visibility: installVisibility,
              ...(joinActiveChannel && activeChannelId ? { channelId: activeChannelId } : {}),
            }
          : {
              itemId: selectedItem.id,
              agentName: installAgentName.trim(),
            };
      await apiJson("/marketplace/install", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      setSuccessMsg(
        selectedItem.kind === "agent"
          ? `Installed agent "${installAgentName.trim()}"${
              joinActiveChannel && activeChannelName ? ` into #${activeChannelName}` : ""
            }.`
          : `Enabled skill "${selectedItem.name}" on agent "${installAgentName.trim()}".`,
      );
      setSelectedItem(null);
      await loadCatalog();
      onInstalled?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Install failed.");
    } finally {
      setInstalling(false);
    }
  };

  const handleAddCatalog = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!newCatalogUrl.trim()) return;
    setAddingCatalog(true);
    setError(null);
    setSuccessMsg(null);
    try {
      const res = await apiJson<{ ok: boolean; catalog: { name: string; itemCount?: number } }>(
        "/marketplace/catalogs",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: newCatalogName.trim() || undefined,
            url: newCatalogUrl.trim(),
          }),
        },
      );
      setNewCatalogName("");
      setNewCatalogUrl("");
      setSuccessMsg(
        `Subscribed to catalog "${res.catalog.name}" (${res.catalog.itemCount ?? 0} item(s) discovered).`,
      );
      await loadCatalog();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to add catalog URL.");
    } finally {
      setAddingCatalog(false);
    }
  };

  const handleRemoveCatalog = async (id: string) => {
    setError(null);
    try {
      await apiJson(`/marketplace/catalogs/${encodeURIComponent(id)}`, { method: "DELETE" });
      await loadCatalog();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to remove catalog.");
    }
  };

  const handlePublishListing = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!publishAgentName.trim()) return;
    setSavingListing(true);
    setError(null);
    setSuccessMsg(null);
    try {
      const priceCentsPerTurn =
        publishPricingModel === "per_turn_credits"
          ? Math.max(0, Math.round(Number(publishPriceCentsPerTurn || "0")))
          : 0;
      const monthlyPriceCents =
        publishPricingModel === "subscription"
          ? Math.max(50, Math.round(Number(publishMonthlyPriceDollars || "15") * 100))
          : 0;
      const topUpMinCents = Math.max(50, Math.round(Number(publishTopUpMinDollars || "5") * 100));
      await apiJson("/marketplace/listings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          agentName: publishAgentName.trim(),
          title: publishTitle.trim() || publishAgentName.trim(),
          summary: publishSummary.trim(),
          category: publishCategory.trim() || "Community",
          tags: publishTags
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean),
          pricingModel: publishPricingModel,
          priceCentsPerTurn,
          monthlyPriceCents,
          topUpMinCents,
          published: true,
        }),
      });
      setSuccessMsg(
        `Published "${publishAgentName.trim()}" to your public catalog URL! Other OrgOps instances can now subscribe and hire it.`,
      );
      await loadCatalog();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to publish listing.");
    } finally {
      setSavingListing(false);
    }
  };

  const handleUnpublishListing = async (agentName: string) => {
    setError(null);
    try {
      await apiJson(`/marketplace/listings/${encodeURIComponent(agentName)}`, {
        method: "DELETE",
      });
      await loadCatalog();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to unpublish listing.");
    }
  };

  const copyMyCatalogUrl = async () => {
    if (!data?.publicCatalogUrl) return;
    try {
      await navigator.clipboard.writeText(data.publicCatalogUrl);
      setCopiedCatalogUrl(true);
      setTimeout(() => setCopiedCatalogUrl(false), 2500);
    } catch {
      setCopiedCatalogUrl(false);
    }
  };

  const manageableAgents = (data?.installedAgents ?? []).filter((a) => a.canManage !== false);

  return (
    <div className="orgops-modal-backdrop" onClick={onClose} role="presentation">
      <div
        className="orgops-modal-card orgops-modal-wide"
        role="dialog"
        aria-modal="true"
        aria-label="OrgOps Marketplace"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="orgops-modal-header">
          <div>
            <h2>OrgOps Marketplace &amp; Federated Catalogs</h2>
            <p className="orgops-modal-subtitle">
              Discover agents &amp; skills, subscribe to external OrgOps catalogs, or publish your own priced agents with Stripe micropayments.
            </p>
          </div>
          <button type="button" className="orgops-modal-close" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>

        <div className="invite-chips">
          <button
            type="button"
            className={`invite-chip${tab === "browse" ? " selected" : ""}`}
            onClick={() => setTab("browse")}
          >
            Browse ({data?.items.length ?? 0})
          </button>
          <button
            type="button"
            className={`invite-chip${tab === "catalogs" ? " selected" : ""}`}
            onClick={() => setTab("catalogs")}
          >
            Remote Catalogs ({data?.catalogs.length ?? 0})
          </button>
          <button
            type="button"
            className={`invite-chip${tab === "publish" ? " selected" : ""}`}
            onClick={() => setTab("publish")}
          >
            Publish My Agents ({data?.myListings.length ?? 0})
          </button>
        </div>

        {error ? (
          <div className="notice error" role="alert">
            {error}
          </div>
        ) : null}
        {successMsg ? <div className="notice">{successMsg}</div> : null}
        {checkoutLink ? (
          <div className="invite-link-callout">
            <div className="invite-link-callout-head">
              <strong>Stripe Checkout ready</strong>
              <a
                href={checkoutLink}
                target="_blank"
                rel="noopener noreferrer"
                style={{
                  padding: "6px 12px",
                  borderRadius: "8px",
                  background: "#0f766e",
                  color: "#fff",
                  fontSize: "12px",
                  fontWeight: 700,
                  textDecoration: "none",
                }}
              >
                Open Stripe Checkout →
              </a>
            </div>
            <code className="invite-link-code">{checkoutLink}</code>
          </div>
        ) : null}

        {tab === "browse" ? (
          <>
            <div className="marketplace-toolbar">
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search local & remote agents, skills, tags..."
                className="marketplace-search"
              />
              <div className="marketplace-categories">
                <button
                  type="button"
                  className={`invite-chip${category === "all" ? " selected" : ""}`}
                  onClick={() => setCategory("all")}
                >
                  All
                </button>
                {(data?.categories ?? []).map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    className={`invite-chip${category === cat ? " selected" : ""}`}
                    onClick={() => setCategory(cat)}
                  >
                    {cat}
                  </button>
                ))}
              </div>
            </div>

            {selectedItem ? (
              <form className="marketplace-install-panel" onSubmit={confirmInstall}>
                <div className="marketplace-install-head">
                  <strong>
                    {selectedItem.kind === "remote-agent"
                      ? `Hire Remote Agent: ${selectedItem.title}`
                      : `Install ${selectedItem.kind === "agent" ? "Agent" : "Skill"}: ${selectedItem.title}`}
                  </strong>
                  <button type="button" onClick={() => setSelectedItem(null)}>
                    Cancel
                  </button>
                </div>

                {selectedItem.kind === "remote-agent" ? (
                  <div className="invite-form-grid">
                    <label>
                      <span>Local agent alias</span>
                      <input
                        type="text"
                        value={installAgentName}
                        onChange={(e) => setInstallAgentName(e.target.value)}
                        required
                      />
                    </label>
                    <label>
                      <span>Your billing email (Stripe receipt &amp; wallet)</span>
                      <input
                        type="email"
                        value={buyerEmail}
                        onChange={(e) => setBuyerEmail(e.target.value)}
                        placeholder="you@company.com"
                        required={selectedItem.pricing?.model !== "free"}
                      />
                    </label>
                    {selectedItem.pricing?.model === "per_turn_credits" ? (
                      <label>
                        <span>Initial prepaid credit top-up (USD)</span>
                        <input
                          type="number"
                          step="0.50"
                          min="0.50"
                          value={topUpDollars}
                          onChange={(e) => setTopUpDollars(e.target.value)}
                        />
                      </label>
                    ) : null}
                  </div>
                ) : selectedItem.kind === "agent" ? (
                  <div className="invite-form-grid">
                    <label>
                      <span>Agent name</span>
                      <input
                        type="text"
                        value={installAgentName}
                        onChange={(e) => setInstallAgentName(e.target.value)}
                        required
                      />
                    </label>
                    {selectedItem.agentTemplate?.mode !== "WRAPPED" ? (
                      <label>
                        <span>Model</span>
                        <input
                          type="text"
                          list="marketplace-available-models"
                          value={installModelId}
                          onChange={(e) => setInstallModelId(e.target.value)}
                        />
                        <datalist id="marketplace-available-models">
                          {(data?.availableModels ?? []).map((model) => (
                            <option key={model} value={model} />
                          ))}
                        </datalist>
                      </label>
                    ) : null}
                    <label>
                      <span>Visibility</span>
                      <select
                        value={installVisibility}
                        onChange={(e) =>
                          setInstallVisibility(e.target.value as "PUBLIC" | "PRIVATE")
                        }
                      >
                        <option value="PUBLIC">Public</option>
                        <option value="PRIVATE">Private</option>
                      </select>
                    </label>
                  </div>
                ) : (
                  <div className="invite-form-grid">
                    <label>
                      <span>Target agent</span>
                      <select
                        value={installAgentName}
                        onChange={(e) => setInstallAgentName(e.target.value)}
                        required
                      >
                        <option value="">Select an agent...</option>
                        {(data?.installedAgents ?? []).map((agent) => (
                          <option key={agent.name} value={agent.name}>
                            {agent.name} ({agent.mode})
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                )}

                <div className="marketplace-install-footer">
                  {selectedItem.kind !== "skill" && activeChannelId ? (
                    <label className="marketplace-checkbox">
                      <input
                        type="checkbox"
                        checked={joinActiveChannel}
                        onChange={(e) => setJoinActiveChannel(e.target.checked)}
                      />
                      <span>
                        Invite/add to current channel
                        {activeChannelName ? ` (#${activeChannelName})` : ""}
                      </span>
                    </label>
                  ) : (
                    <span />
                  )}
                  <button type="submit" disabled={installing || !installAgentName.trim()}>
                    {installing
                      ? "Processing..."
                      : selectedItem.kind === "remote-agent"
                        ? selectedItem.pricing?.model === "free"
                          ? "Send scoped invite & connect"
                          : "Send invite & pay via Stripe"
                        : "Confirm install"}
                  </button>
                </div>
              </form>
            ) : null}

            {loading ? (
              <p className="orgops-modal-empty">Loading marketplace catalog...</p>
            ) : filteredItems.length === 0 ? (
              <p className="orgops-modal-empty">No matching agents or skills found.</p>
            ) : (
              <div className="marketplace-grid">
                {filteredItems.map((item) => {
                  const priceLabel =
                    item.kind === "remote-agent" ? formatPriceBadge(item.pricing) : null;
                  return (
                    <article className="marketplace-card" key={item.id}>
                      <div className="marketplace-card-top">
                        <span className="marketplace-badge">
                          {item.kind === "remote-agent"
                            ? `REMOTE · ${priceLabel ?? "Free"}`
                            : item.kind === "agent"
                              ? item.agentTemplate?.mode ?? "AGENT"
                              : "SKILL"}
                        </span>
                        <span className="marketplace-category">
                          {item.catalogName || item.category}
                        </span>
                      </div>
                      <h3>{item.title}</h3>
                      <p>{item.summary}</p>
                      <div className="marketplace-tags">
                        {item.agentTemplate?.toolPolicy?.profile ? (
                          <span className="marketplace-tag">
                            tools:{item.agentTemplate.toolPolicy.profile}
                          </span>
                        ) : null}
                        {item.tags.slice(0, 4).map((tag) => (
                          <span className="marketplace-tag" key={tag}>
                            #{tag}
                          </span>
                        ))}
                      </div>
                      <div className="marketplace-card-actions">
                        <span className="marketplace-author">by {item.author}</span>
                        <button type="button" onClick={() => beginInstall(item)}>
                          {item.kind === "remote-agent"
                            ? "Hire & invite"
                            : item.kind === "agent"
                              ? "Install agent"
                              : "Add to agent"}
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </>
        ) : null}

        {tab === "catalogs" ? (
          <div className="invite-list-section">
            {data?.publicCatalogUrl ? (
              <div className="invite-link-callout" style={{ marginBottom: 14 }}>
                <div className="invite-link-callout-head">
                  <strong>Your shareable OrgOps Marketplace Catalog URL</strong>
                  <button type="button" onClick={() => void copyMyCatalogUrl()}>
                    {copiedCatalogUrl ? "Copied URL" : "Copy URL"}
                  </button>
                </div>
                <code className="invite-link-code">{data.publicCatalogUrl}</code>
              </div>
            ) : null}

            <form className="invite-create-form" onSubmit={handleAddCatalog}>
              <div className="invite-form-grid">
                <label>
                  <span>Remote catalog URL *</span>
                  <input
                    type="url"
                    value={newCatalogUrl}
                    onChange={(e) => setNewCatalogUrl(e.target.value)}
                    placeholder="https://other-orgops.example/api/marketplace/public-catalog.json"
                    required
                  />
                </label>
                <label>
                  <span>Display name (optional)</span>
                  <input
                    type="text"
                    value={newCatalogName}
                    onChange={(e) => setNewCatalogName(e.target.value)}
                    placeholder="e.g. Partner Studio Agents"
                  />
                </label>
              </div>
              <div className="invite-form-actions">
                <button type="submit" disabled={addingCatalog || !newCatalogUrl.trim()}>
                  {addingCatalog ? "Fetching catalog..." : "Add remote catalog"}
                </button>
              </div>
            </form>

            <h3 style={{ marginTop: 14 }}>Subscribed Remote Catalogs</h3>
            {(data?.catalogs ?? []).length === 0 ? (
              <p className="orgops-modal-empty">
                No external catalogs added yet. Paste any OrgOps instance&apos;s public catalog URL above.
              </p>
            ) : (
              <div className="invite-list">
                {(data?.catalogs ?? []).map((cat) => (
                  <div className="invite-row" key={cat.id}>
                    <div>
                      <strong>{cat.name}</strong>
                      <div className="invite-submeta">{cat.url}</div>
                      {cat.lastError ? (
                        <div className="invite-submeta" style={{ color: "#b91c1c" }}>
                          Sync warning: {cat.lastError}
                        </div>
                      ) : null}
                    </div>
                    <div className="invite-row-actions">
                      <button type="button" onClick={() => void handleRemoveCatalog(cat.id)}>
                        Remove
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : null}

        {tab === "publish" ? (
          <div className="invite-list-section">
            <form className="invite-create-form" onSubmit={handlePublishListing}>
              <div className="invite-form-grid">
                <label>
                  <span>Agent to publish *</span>
                  <select
                    value={publishAgentName}
                    onChange={(e) => {
                      const next = e.target.value;
                      setPublishAgentName(next);
                      const found = manageableAgents.find((a) => a.name === next);
                      if (found) {
                        setPublishTitle(found.name);
                        setPublishSummary(found.description ?? "");
                      }
                    }}
                    required
                  >
                    <option value="">Select agent...</option>
                    {manageableAgents.map((agent) => (
                      <option key={agent.name} value={agent.name}>
                        {agent.name} ({agent.mode})
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>Listing title *</span>
                  <input
                    type="text"
                    value={publishTitle}
                    onChange={(e) => setPublishTitle(e.target.value)}
                    placeholder="Senior Security Reviewer"
                    required
                  />
                </label>
                <label>
                  <span>Category</span>
                  <input
                    type="text"
                    value={publishCategory}
                    onChange={(e) => setPublishCategory(e.target.value)}
                    placeholder="Engineering"
                  />
                </label>
                <label>
                  <span>Pricing model (Stripe)</span>
                  <select
                    value={publishPricingModel}
                    onChange={(e) =>
                      setPublishPricingModel(
                        e.target.value as "free" | "per_turn_credits" | "subscription",
                      )
                    }
                  >
                    <option value="free">Free</option>
                    <option value="per_turn_credits">Per-turn micropayments (Stripe prepaid wallet)</option>
                    <option value="subscription">Monthly subscription (Stripe Checkout)</option>
                  </select>
                </label>
                {publishPricingModel === "per_turn_credits" ? (
                  <>
                    <label>
                      <span>Price per turn (cents, e.g. 2 = $0.02)</span>
                      <input
                        type="number"
                        min="1"
                        value={publishPriceCentsPerTurn}
                        onChange={(e) => setPublishPriceCentsPerTurn(e.target.value)}
                      />
                    </label>
                    <label>
                      <span>Min wallet top-up (USD, &gt;= $0.50)</span>
                      <input
                        type="number"
                        step="0.50"
                        min="0.50"
                        value={publishTopUpMinDollars}
                        onChange={(e) => setPublishTopUpMinDollars(e.target.value)}
                      />
                    </label>
                  </>
                ) : null}
                {publishPricingModel === "subscription" ? (
                  <label>
                    <span>Monthly price (USD)</span>
                    <input
                      type="number"
                      step="1"
                      min="1"
                      value={publishMonthlyPriceDollars}
                      onChange={(e) => setPublishMonthlyPriceDollars(e.target.value)}
                    />
                  </label>
                ) : null}
                <label>
                  <span>Tags (comma-separated)</span>
                  <input
                    type="text"
                    value={publishTags}
                    onChange={(e) => setPublishTags(e.target.value)}
                    placeholder="security, code-review, typescript"
                  />
                </label>
              </div>
              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, fontWeight: 700, color: "#334155" }}>
                <span>Summary</span>
                <input
                  type="text"
                  value={publishSummary}
                  onChange={(e) => setPublishSummary(e.target.value)}
                  placeholder="Describe what this agent does for remote teams..."
                  style={{ padding: "8px 10px", borderRadius: 9, border: "1px solid #cbd5e1" }}
                />
              </label>
              <div className="invite-form-actions">
                <button type="submit" disabled={savingListing || !publishAgentName.trim()}>
                  {savingListing ? "Publishing..." : "Publish to my catalog URL"}
                </button>
              </div>
            </form>

            <h3 style={{ marginTop: 14 }}>Published Listings</h3>
            {(data?.myListings ?? []).length === 0 ? (
              <p className="orgops-modal-empty">
                No agents published yet. Publish an agent above and share your catalog URL from the Remote Catalogs tab.
              </p>
            ) : (
              <div className="invite-list">
                {(data?.myListings ?? []).map((listing) => (
                  <div className="invite-row" key={listing.id}>
                    <div>
                      <strong>{listing.title}</strong>{" "}
                      <span className="invite-meta">
                        (@{listing.agentName} · {formatPriceBadge(listing.pricing)})
                      </span>
                      <div className="invite-submeta">{listing.summary}</div>
                    </div>
                    <div className="invite-row-actions">
                      <button
                        type="button"
                        onClick={() => void handleUnpublishListing(listing.agentName)}
                      >
                        Unpublish
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
