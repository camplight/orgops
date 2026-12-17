import { useCallback, useEffect, useRef, useState } from "react";

// Page size for Events Explorer loads (initial page and each "load older" step).
const EVENTS_PAGE_LIMIT = 1000;
import type { Screen } from "./types";
import { apiFetch, apiJson, getApiHeaders } from "./api";
import { apiUrl } from "./config";
import { AppLayout } from "./components/layout";
import { LoginForm } from "./components/auth";
import { isStreamEvent } from "./components/Streams";
import { isSlackBridge, shouldDiscoverThread, slackInbound } from "./utils/slackChat";
import { DashboardDrawers } from "./components/drawers/DashboardDrawers";
import {
  DashboardScreen,
  AgentInvitesScreen,
  AgentsScreen,
  TeamsScreen,
  ChannelsScreen,
  ChatScreen,
  BillingScreen,
  EventsScreen,
  FederationScreen,
  ProcessesScreen,
  RunnersScreen,
  SchedulesScreen,
  SkillsScreen,
  SecretsScreen,
  SettingsScreen,
  IntegrationKeysScreen,
  HumansScreen,
  ProfileScreen
} from "./screens";
import {
  applyAdminBrandingToDocument,
  DEFAULT_INSTANCE_BRANDING,
  fetchPublicBranding,
  type InstanceBranding
} from "./branding";
import { useAuth, useOrgOpsData, useWebSocket } from "./hooks";
import {
  applyReplyDraft,
  clearReplyDraftsForEvent,
  pruneStaleReplyDrafts,
  visibleReplyDrafts,
  type ReplyDrafts
} from "./utils/replyDrafts";
import type {
  AgentWorkspaceFileResponse,
  AgentWorkspaceListResponse,
  Channel,
  EventRow,
  AgentInvite,
  IntegrationKey,
  ProcessOutputRow,
  RunnerInviteConfig,
  RunnerSetupConfig,
  TeamMember,
  WorkspacePublication
} from "./types";

type ChatTarget = { kind: "channel"; id: string };
type ChatAttachment = {
  fileId: string;
  name: string;
  mime: string;
  size: number;
  tempPath: string;
  sha256?: string;
};

function formatParticipantLabel(subscriberType: string, subscriberId: string) {
  if (subscriberType === "HUMAN") return `${subscriberId} (human)`;
  if (subscriberType === "AGENT") return `${subscriberId} (agent)`;
  return `${subscriberId} (${subscriberType.toLowerCase()})`;
}

function isDirectMessageChannel(channel: { kind?: string; directParticipantKey?: string }) {
  if (channel.directParticipantKey) return true;
  return (
    channel.kind === "HUMAN_AGENT_DM" ||
    channel.kind === "AGENT_AGENT_DM" ||
    channel.kind === "DIRECT_GROUP"
  );
}

function isAgentLifecycleChannel(channel: { name?: string }) {
  return (channel.name ?? "").startsWith("agent.lifecycle.");
}

const DEFAULT_EVENT_FILTERS = {
  agentName: "",
  channelId: "",
  type: "",
  source: "",
  status: "",
  auditOnly: false,
  excludeAuditMemory: false,
  excludeAuditSecret: false,
  scheduledOnly: false,
};
type EventFilters = typeof DEFAULT_EVENT_FILTERS;

function getAgentVisibleChannelIds(agentName: string, channels: Channel[]): Set<string> {
  const visible = new Set<string>();
  for (const channel of channels) {
    const participants = channel.participants ?? [];
    const hasAgentParticipant = participants.some(
      (participant) =>
        participant.subscriberType === "AGENT" && participant.subscriberId === agentName
    );
    if (hasAgentParticipant) visible.add(channel.id);
  }
  return visible;
}

function matchesAppliedEventFilters(
  event: EventRow,
  filters: EventFilters,
  channels: Channel[],
  now: number
): boolean {
  if (filters.channelId && event.channelId !== filters.channelId) return false;
  if (filters.type && event.type !== filters.type) return false;
  if (filters.source && event.source !== filters.source) return false;
  if (filters.status && (event.status ?? "") !== filters.status) return false;
  if (filters.auditOnly && !event.type.startsWith("audit.")) return false;
  if (filters.excludeAuditMemory && event.type.startsWith("audit.memory.")) return false;
  if (filters.excludeAuditSecret && event.type.startsWith("audit.secret")) return false;

  const deliverAt = typeof event.deliverAt === "number" ? event.deliverAt : null;
  if (filters.scheduledOnly) {
    if (!(deliverAt !== null && deliverAt > now)) return false;
    if (!filters.status && (event.status ?? "") !== "PENDING") return false;
  } else if (deliverAt !== null && deliverAt > now) {
    // Mirror default API behavior, which hides future scheduled events unless scheduledOnly is set.
    return false;
  }

  if (filters.agentName) {
    if (!event.channelId) return false;
    const visibleChannelIds = getAgentVisibleChannelIds(filters.agentName, channels);
    if (!visibleChannelIds.has(event.channelId)) return false;
  }

  return true;
}

function buildEventQueryParams(filters: EventFilters) {
  const params = new URLSearchParams();
  if (filters.agentName) params.set("agentName", filters.agentName);
  if (filters.channelId) params.set("channelId", filters.channelId);
  if (filters.type) params.set("type", filters.type);
  if (filters.source) params.set("source", filters.source);
  if (filters.status) params.set("status", filters.status);
  if (filters.auditOnly) params.set("typePrefix", "audit.");
  if (filters.excludeAuditMemory) params.append("excludeTypePrefix", "audit.memory.");
  if (filters.excludeAuditSecret) params.append("excludeTypePrefix", "audit.secret");
  if (filters.scheduledOnly) params.set("scheduled", "1");
  return params;
}

export default function App() {
  const [activeScreen, setActiveScreen] = useState<Screen>("dashboard");
  const [activeProcessId, setActiveProcessId] = useState<string | null>(null);
  const [focusAgentName, setFocusAgentName] = useState<string | null>(null);
  const [focusEventId, setFocusEventId] = useState<string | null>(null);
  const [activeChannelId, setActiveChannelId] = useState<string | null>(null);
  const [activeChatTarget, setActiveChatTarget] = useState<ChatTarget | null>(null);
  const [activeChatSelectionId, setActiveChatSelectionId] = useState<string | null>(null);
  const [chatEvents, setChatEvents] = useState<EventRow[]>([]);
  const [replyDrafts, setReplyDrafts] = useState<ReplyDrafts>({});
  const [messageText, setMessageText] = useState("");
  const [eventFilters, setEventFilters] = useState(DEFAULT_EVENT_FILTERS);
  const [appliedEventFilters, setAppliedEventFilters] = useState(DEFAULT_EVENT_FILTERS);
  const processesRefreshTimerRef = useRef<number | null>(null);
  const dashboardEventsRefreshTimerRef = useRef<number | null>(null);
  const dashboardDataRefreshTimerRef = useRef<number | null>(null);

  const { authChecked, authenticated, username, userId, mustChangePassword, refreshAuth, logout } = useAuth();
  const data = useOrgOpsData(authenticated && !mustChangePassword);
  const [branding, setBranding] = useState<InstanceBranding>(DEFAULT_INSTANCE_BRANDING);

  useEffect(() => {
    void fetchPublicBranding().then((nextBranding) => {
      setBranding(nextBranding);
      applyAdminBrandingToDocument(nextBranding);
    });
  }, []);

  useEffect(() => {
    if (mustChangePassword) {
      setActiveScreen("profile");
    }
  }, [mustChangePassword]);

  const upsertEvent = useCallback((list: EventRow[], incoming: EventRow) => {
    const existingIndex = list.findIndex((event) => event.id === incoming.id);
    if (existingIndex === -1) return [...list, incoming];
    const next = list.slice();
    next[existingIndex] = incoming;
    return next;
  }, []);

  const eventMatchesChatTarget = useCallback(
    (event: EventRow) => {
      if (!activeChatTarget) return false;
      return event.channelId === activeChatTarget.id;
    },
    [activeChatTarget]
  );

  const handleAgentStatus = useCallback((agentName: string, runtimeState: string) => {
    data.setAgents((prev) =>
      prev.map((agent) =>
        agent.name === agentName ? { ...agent, runtimeState } : agent
      )
    );
  }, [data.setAgents]);

  const scheduleProcessesRealtimeRefresh = useCallback(() => {
    if (activeScreen !== "processes" && activeScreen !== "dashboard") return;
    if (processesRefreshTimerRef.current !== null) return;
    processesRefreshTimerRef.current = window.setTimeout(() => {
      processesRefreshTimerRef.current = null;
      void data.refreshProcesses();
    }, 250);
  }, [activeScreen, data.refreshProcesses]);

  const scheduleDashboardEventsRealtimeRefresh = useCallback(() => {
    if (activeScreen !== "dashboard") return;
    if (dashboardEventsRefreshTimerRef.current !== null) return;
    dashboardEventsRefreshTimerRef.current = window.setTimeout(() => {
      dashboardEventsRefreshTimerRef.current = null;
      void data.refreshDashboardEvents();
    }, 250);
  }, [activeScreen, data.refreshDashboardEvents]);

  const scheduleDashboardDataRealtimeRefresh = useCallback(() => {
    if (
      activeScreen !== "dashboard" &&
      activeScreen !== "agents" &&
      activeScreen !== "runners"
    ) {
      return;
    }
    if (dashboardDataRefreshTimerRef.current !== null) return;
    dashboardDataRefreshTimerRef.current = window.setTimeout(() => {
      dashboardDataRefreshTimerRef.current = null;
      void data.refreshDashboard();
    }, 250);
  }, [activeScreen, data.refreshDashboard]);

  const handleDashboardSelectAgent = useCallback((agentName: string) => {
    setFocusEventId(null);
    setActiveProcessId(null);
    setFocusAgentName(agentName);
  }, []);

  const handleDashboardSelectEvent = useCallback((eventId: string) => {
    setFocusAgentName(null);
    setActiveProcessId(null);
    setFocusEventId(eventId);
  }, []);

  const handleDashboardSelectProcess = useCallback(
    async (processId: string) => {
      setFocusAgentName(null);
      setFocusEventId(null);
      setActiveProcessId(processId);
      await data.loadProcessOutput(processId);
    },
    [data.loadProcessOutput]
  );

  useEffect(
    () => () => {
      if (processesRefreshTimerRef.current !== null) {
        window.clearTimeout(processesRefreshTimerRef.current);
        processesRefreshTimerRef.current = null;
      }
      if (dashboardEventsRefreshTimerRef.current !== null) {
        window.clearTimeout(dashboardEventsRefreshTimerRef.current);
        dashboardEventsRefreshTimerRef.current = null;
      }
      if (dashboardDataRefreshTimerRef.current !== null) {
        window.clearTimeout(dashboardDataRefreshTimerRef.current);
        dashboardDataRefreshTimerRef.current = null;
      }
    },
    []
  );

  const handleWsEvent = useCallback((event: EventRow) => {
    setReplyDrafts((current) => clearReplyDraftsForEvent(current, event));
    const now = Date.now();
    const matchesFilters = matchesAppliedEventFilters(
      event,
      appliedEventFilters,
      data.channels,
      now
    );
    data.setEvents((prev) => {
      const existingIndex = prev.findIndex((row) => row.id === event.id);
      if (!matchesFilters) {
        if (existingIndex === -1) return prev;
        return prev.filter((row) => row.id !== event.id);
      }
      return upsertEvent(prev, event);
    });
    if (eventMatchesChatTarget(event)) {
      setChatEvents((prev) => upsertEvent(prev, event));
    }
    if (isStreamEvent(event) || shouldDiscoverThread(event, data.channels)) {
      void data.refreshChannels();
    }
    if (activeScreen === "channels" && activeChannelId && event.channelId === activeChannelId &&
        (isStreamEvent(event) || slackInbound(event))) {
      void data.loadChannelEvents(activeChannelId);
    }
    if (
      event.type === "process.started" ||
      event.type === "process.output" ||
      event.type === "process.exited" ||
      event.type === "processes.cleared"
    ) {
      scheduleProcessesRealtimeRefresh();
    }
    scheduleDashboardEventsRealtimeRefresh();
  }, [
    appliedEventFilters,
    activeScreen,
    activeChannelId,
    data.refreshChannels,
    data.loadChannelEvents,
    data.channels,
    data.setEvents,
    eventMatchesChatTarget,
    scheduleDashboardEventsRealtimeRefresh,
    scheduleProcessesRealtimeRefresh,
    upsertEvent
  ]);

  const handleProcessOutput = useCallback(
    (processId: string, msgData: ProcessOutputRow[]) => {
      const incoming = Array.isArray(msgData) ? msgData : [msgData];
      data.setProcessOutput((prev) => ({
        ...prev,
        [processId]: (() => {
          const base = prev[processId] ?? [];
          const baseSeq = base[base.length - 1]?.seq ?? 0;
          const normalized = incoming.map((entry, index) => ({
            ...entry,
            seq:
              typeof entry.seq === "number" && Number.isFinite(entry.seq)
                ? entry.seq
                : baseSeq + index + 1,
            stream: entry.stream ?? "STDOUT",
            text: typeof entry.text === "string" ? entry.text : String(entry.text ?? "")
          }));
          return [...base, ...normalized]
            .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
            .filter((entry, index, list) => {
              if (index === 0) return true;
              return entry.seq !== list[index - 1]?.seq;
            })
            .slice(-5000);
        })()
      }));
    },
    [data.setProcessOutput]
  );

  const handleReplyDraft = useCallback((draft: unknown) => {
    setReplyDrafts((current) => applyReplyDraft(current, draft, Date.now()));
  }, []);
  const handleWsDisconnect = useCallback(() => {
    setReplyDrafts({});
  }, []);
  const hasReplyDrafts = Object.keys(replyDrafts).length > 0;
  useEffect(() => {
    if (!hasReplyDrafts) return;
    // Drafts whose turn never reported back fade out.
    const timer = window.setInterval(() => {
      setReplyDrafts((current) => pruneStaleReplyDrafts(current, Date.now()));
    }, 5000);
    return () => window.clearInterval(timer);
  }, [hasReplyDrafts]);

  useWebSocket({
    authenticated,
    onAgentStatus: handleAgentStatus,
    onEvent: handleWsEvent,
    onProcessOutput: (processId, d) =>
      handleProcessOutput(processId, [d as ProcessOutputRow]),
    onDashboardChanged: scheduleDashboardDataRealtimeRefresh,
    onReplyDraft: handleReplyDraft,
    onDisconnect: handleWsDisconnect,
    activeChannelId: activeScreen === "chat" ? activeChatTarget?.id ?? null : activeChannelId,
    activeProcessId
  });

  // Full-history paging loop — CHAT ONLY (a single channel's transcript is
  // bounded). The Events Explorer must never use this: unfiltered it replays
  // the entire events table (~273k rows on staging, one 1000-row request per
  // second against the single-threaded API) — use fetchLatestExplorerEvents +
  // handleLoadOlderEvents instead.
  const fetchAllEvents = useCallback(
    async (baseParams: URLSearchParams) => {
      const limit = 1000;
      const seen = new Set<string>();
      const collected: EventRow[] = [];
      let after = 0;

      while (true) {
        const params = new URLSearchParams(baseParams);
        params.set("limit", String(limit));
        params.set("order", "asc");
        if (after > 0) params.set("after", String(after));

        const chunk = await apiJson<EventRow[]>(`/api/events?${params.toString()}`);
        if (chunk.length === 0) break;

        for (const event of chunk) {
          if (!seen.has(event.id)) {
            seen.add(event.id);
            collected.push(event);
          }
          after = Math.max(after, event.createdAt ?? 0);
        }

        if (chunk.length < limit) break;
      }

      return collected.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    },
    []
  );

  const latestChatRequest = useRef(0);
  const chatSelection = useRef(0);
  const loadChatEventsForTarget = useCallback(
    async (target: ChatTarget) => {
      const request = ++latestChatRequest.current;
      const params = new URLSearchParams();
      params.set("channelId", target.id);
      const list = await fetchAllEvents(params);
      if (request === latestChatRequest.current) setChatEvents(list);
    },
    [fetchAllEvents]
  );

  // Events Explorer: one newest-first page per load. Live rows keep arriving
  // over the WebSocket (handleWsEvent upserts them); older history is pulled
  // page by page on demand via handleLoadOlderEvents.
  const explorerParamsRef = useRef(new URLSearchParams());
  const [olderEventsExhausted, setOlderEventsExhausted] = useState(false);

  const fetchLatestExplorerEvents = useCallback(
    async (baseParams: URLSearchParams) => {
      explorerParamsRef.current = baseParams;
      const params = new URLSearchParams(baseParams);
      params.set("limit", String(EVENTS_PAGE_LIMIT));
      params.set("order", "desc");
      const list = await apiJson<EventRow[]>(`/api/events?${params.toString()}`);
      setOlderEventsExhausted(list.length < EVENTS_PAGE_LIMIT);
      return list;
    },
    []
  );

  const handleLoadOlderEvents = useCallback(async () => {
    const loaded = data.events;
    if (loaded.length === 0) return;
    const oldest = loaded.reduce(
      (min, event) => Math.min(min, event.createdAt ?? min),
      Number.MAX_SAFE_INTEGER
    );
    const params = new URLSearchParams(explorerParamsRef.current);
    params.set("limit", String(EVENTS_PAGE_LIMIT));
    params.set("order", "desc");
    params.set("before", String(oldest));
    const chunk = await apiJson<EventRow[]>(`/api/events?${params.toString()}`);
    setOlderEventsExhausted(chunk.length < EVENTS_PAGE_LIMIT);
    if (chunk.length === 0) return;
    data.setEvents((prev) => {
      const seen = new Set(prev.map((event) => event.id));
      const merged = [...prev, ...chunk.filter((event) => !seen.has(event.id))];
      return merged.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    });
  }, [data.events, data.setEvents]);

  const ensureDirectChannel = useCallback(
    async (agentName: string) => {
      if (!username) {
        throw new Error("You must be logged in to start a direct chat.");
      }
      const response = await apiFetch("/api/channels/direct/human-agent", {
        method: "POST",
        headers: getApiHeaders(),
        body: JSON.stringify({
          agentName
        })
      });
      const body = (await response.json()) as { id: string };
      await data.refreshChannels();
      return body.id;
    },
    [data, username]
  );

  const onScreenFocus = useCallback(
    (screen: Screen) => {
      if (screen === "dashboard") {
        data.refreshDashboard();
        data.refreshDashboardEvents();
        data.refreshChannels();
        data.refreshProcesses();
        data.refreshSecrets();
        data.refreshTeams();
        data.refreshRunners();
      }
      if (screen === "agents") data.refreshRunners();
      if (screen === "runners") data.refreshDashboard();
      if (screen === "channels") data.refreshChannels();
      if (screen === "federation") data.refreshFederation();
      if (screen === "teams") {
        data.refreshTeams();
        data.refreshHumans();
        data.refreshChannels();
      }
      if (screen === "chat") {
        data.refreshChannels();
        if (activeChatTarget) {
          void loadChatEventsForTarget(activeChatTarget);
        }
      }
      if (screen === "processes") data.refreshProcesses();
      if (screen === "secrets") data.refreshSecrets();
      if (screen === "api-keys") {
        data.refreshIntegrationKeys();
        data.refreshDashboard();
      }
      if (screen === "agent-invites") {
        data.refreshAgentInvites();
        data.refreshChannels();
        data.refreshHumans();
      }
      if (screen === "humans") data.refreshHumans();
      if (screen === "skills") data.refreshSkills();
      if (screen === "events") {
        fetchLatestExplorerEvents(new URLSearchParams()).then(data.setEvents);
        data.refreshChannels();
        data.refreshEventTypes();
      }
    },
    [activeChatTarget, data, fetchLatestExplorerEvents, loadChatEventsForTarget]
  );

  const handleSelectChatTarget = useCallback(
    async (value: string) => {
      const kind = value.split(":", 1)[0];
      const id = value.slice(kind.length + 1);
      if (!id || (kind !== "agent" && kind !== "channel")) return;
      const selection = ++chatSelection.current;
      const channelId = kind === "channel" ? id : await ensureDirectChannel(id);
      if (selection !== chatSelection.current) return;
      const nextTarget: ChatTarget = { kind: "channel", id: channelId };
      setActiveChatSelectionId(value);
      setChatEvents([]);
      setActiveChatTarget(nextTarget);
      await loadChatEventsForTarget(nextTarget);
    },
    [ensureDirectChannel, loadChatEventsForTarget]
  );

  const handleSendMessage = useCallback(async (input?: { attachments?: ChatAttachment[] }) => {
    if (!activeChatTarget) return;
    const selection = chatSelection.current;
    const attachments = input?.attachments ?? [];
    const trimmedText = messageText.trim();
    if (!trimmedText && attachments.length === 0) return;
    const effectiveText =
      trimmedText ||
      `Attached ${attachments.length} file${attachments.length === 1 ? "" : "s"} for reference.`;
    const eventSource = `human:${username ?? "unknown"}`;
    await apiFetch("/api/events", {
      method: "POST",
      headers: getApiHeaders(),
      body: JSON.stringify({
        type: "message.created",
        payload: {
          text: effectiveText,
          ...(attachments.length > 0 ? { attachments } : {})
        },
        source: eventSource,
        channelId: activeChatTarget.id
      })
    });
    if (selection !== chatSelection.current) return;
    setMessageText("");
    await loadChatEventsForTarget(activeChatTarget);
  }, [
    activeChatTarget,
    messageText,
    loadChatEventsForTarget,
    username
  ]);

  const handleClearChatMessages = useCallback(async () => {
    if (!activeChatTarget) return;
    const selection = chatSelection.current;
    await apiFetch(`/api/channels/${activeChatTarget.id}/messages`, {
      method: "DELETE",
      headers: getApiHeaders()
    });
    if (selection === chatSelection.current) await loadChatEventsForTarget(activeChatTarget);
  }, [activeChatTarget, loadChatEventsForTarget]);

  const handleApplyEventFilters = useCallback(async (nextFilters?: EventFilters) => {
    const filtersToApply = nextFilters ?? eventFilters;
    setAppliedEventFilters(filtersToApply);
    const params = buildEventQueryParams(filtersToApply);
    const list = await fetchLatestExplorerEvents(params);
    const now = Date.now();
    data.setEvents(
      list.filter((event) =>
        matchesAppliedEventFilters(event, filtersToApply, data.channels, now)
      )
    );
  }, [eventFilters, data.channels, data.setEvents, fetchLatestExplorerEvents]);

  const handleExportEvents = useCallback((filtersToExport?: EventFilters) => {
    const params = buildEventQueryParams(filtersToExport ?? appliedEventFilters);
    params.set("order", "desc");
    const href = `/api/events/export.sqlite?${params.toString()}`;
    const link = document.createElement("a");
    link.href = apiUrl(href);
    document.body.appendChild(link);
    link.click();
    link.remove();
  }, [appliedEventFilters]);

  const handleEmitEvent = useCallback(
    async (rawJson: string) => {
      const parsed = JSON.parse(rawJson);
      await apiFetch("/api/events", {
        method: "POST",
        headers: getApiHeaders(),
        body: JSON.stringify(parsed)
      });
      await handleApplyEventFilters();
    },
    [handleApplyEventFilters]
  );

  const handleClearEvents = useCallback(async () => {
    await apiFetch("/api/events", {
      method: "DELETE",
      headers: getApiHeaders()
    });
    await data.refreshEvents();
  }, [data.refreshEvents]);

  const handleUpdateScheduledEvent = useCallback(
    async (eventId: string, input: { deliverAt: number; payload?: unknown }) => {
      const body: Record<string, unknown> = { deliverAt: input.deliverAt };
      if (input.payload !== undefined) {
        body.payload = input.payload;
      }
      await apiFetch(`/api/events/${encodeURIComponent(eventId)}`, {
        method: "PATCH",
        headers: getApiHeaders(),
        body: JSON.stringify(body)
      });
      await handleApplyEventFilters();
    },
    [handleApplyEventFilters]
  );

  const handleDeleteScheduledEvent = useCallback(
    async (eventId: string) => {
      await apiFetch(`/api/events/${encodeURIComponent(eventId)}`, {
        method: "DELETE",
        headers: getApiHeaders()
      });
      await handleApplyEventFilters();
    },
    [handleApplyEventFilters]
  );

  if (!authChecked) {
    return (
      <div className="min-h-screen flex items-center justify-center text-slate-400">
        Loading...
      </div>
    );
  }

  if (!authenticated) {
    return <LoginForm onSuccess={refreshAuth} branding={branding} />;
  }

  return (
    <AppLayout
      activeScreen={activeScreen}
      onScreenChange={setActiveScreen}
      onScreenFocus={onScreenFocus}
      username={username}
      branding={branding}
      onOpenProfile={() => setActiveScreen("profile")}
      onLogout={logout}
    >
      {activeScreen === "dashboard" && (
        <>
          <DashboardScreen
            agents={data.agents}
            events={data.events}
            eventStats={data.dashboardEventStats}
            channels={data.channels}
            processes={data.processes}
            secrets={data.secrets}
            teams={data.teams}
            onSelectAgent={handleDashboardSelectAgent}
            onSelectEvent={handleDashboardSelectEvent}
            onSelectProcess={(processId) => {
              void handleDashboardSelectProcess(processId);
            }}
          />
          <DashboardDrawers
            agents={data.agents}
            runners={data.runners}
            skills={data.skills}
            federationInstances={data.federationInstances}
            events={data.events}
            channels={data.channels}
            eventTypes={data.eventTypes}
            processes={data.processes}
            processOutput={data.processOutput}
            activeProcessId={activeProcessId}
            focusAgentName={focusAgentName}
            focusEventId={focusEventId}
            eventFilters={eventFilters}
            onFocusAgentApplied={() => setFocusAgentName(null)}
            onFocusEventApplied={() => setFocusEventId(null)}
            onSelectProcess={async (id) => {
              setActiveProcessId(id);
              if (id) {
                await data.loadProcessOutput(id);
              }
            }}
            onCreateAgent={async (agent) => {
              await data.apiFetch("/api/agents", {
                method: "POST",
                headers: data.getApiHeaders(),
                body: JSON.stringify(agent)
              });
              data.refreshDashboard();
            }}
            onUpdateAgent={async (name, agent) => {
              await data.apiFetch(`/api/agents/${name}`, {
                method: "PATCH",
                headers: data.getApiHeaders(),
                body: JSON.stringify(agent)
              });
              data.refreshDashboard();
            }}
            onDeleteAgent={async (name) => {
              await data.apiFetch(`/api/agents/${encodeURIComponent(name)}`, {
                method: "DELETE",
                headers: data.getApiHeaders()
              });
              data.setAgents((prev) => prev.filter((agent) => agent.name !== name));
              data.refreshDashboard();
              data.refreshChannels();
              data.refreshProcesses();
            }}
            onCopyAgent={async (sourceName, input) => {
              await data.apiFetch(`/api/agents/${encodeURIComponent(sourceName)}/copy`, {
                method: "POST",
                headers: data.getApiHeaders(),
                body: JSON.stringify(input)
              });
              data.refreshDashboard();
              data.refreshChannels();
            }}
            onMoveAgent={async (name, input) => {
              await data.apiFetch(`/api/agents/${encodeURIComponent(name)}/move`, {
                method: "POST",
                headers: data.getApiHeaders(),
                body: JSON.stringify(input)
              });
              data.refreshDashboard();
            }}
            onStartAgent={async (name) => {
              await data.apiFetch(`/api/agents/${name}/start`, { method: "POST" });
            }}
            onStopAgent={async (name) => {
              await data.apiFetch(`/api/agents/${name}/stop`, { method: "POST" });
            }}
            onCleanupAgentWorkspace={async (name) => {
              await data.apiFetch(`/api/agents/${name}/cleanup-workspace`, { method: "POST" });
            }}
            loadAgentCrossMemory={async (name) => {
              const params = new URLSearchParams({ agentName: name });
              const [recent, full] = await Promise.all([
                data.apiJson<{ record?: { summaryText?: string; updatedAt?: number } | null }>(
                  `/api/memory/cross/recent?${params.toString()}`
                ),
                data.apiJson<{ record?: { summaryText?: string; updatedAt?: number } | null }>(
                  `/api/memory/cross/full?${params.toString()}`
                )
              ]);
              return {
                recent: recent.record?.summaryText ?? "",
                full: full.record?.summaryText ?? "",
                updatedAtRecent: recent.record?.updatedAt,
                updatedAtFull: full.record?.updatedAt
              };
            }}
            loadAgentEvents={async (name) => {
              const params = new URLSearchParams();
              params.set("agentName", name);
              params.set("limit", "200");
              params.set("order", "desc");
              return data.apiJson<EventRow[]>(`/api/events?${params.toString()}`);
            }}
            loadAgentWorkspace={(name, path) => {
              const params = new URLSearchParams();
              if (path && path !== ".") {
                params.set("path", path);
              }
              const query = params.toString();
              const suffix = query ? `?${query}` : "";
              return data.apiJson<AgentWorkspaceListResponse>(
                `/api/agents/${encodeURIComponent(name)}/workspace${suffix}`
              );
            }}
            loadAgentWorkspaceFile={(name, path) => {
              const params = new URLSearchParams();
              params.set("path", path);
              return data.apiJson<AgentWorkspaceFileResponse>(
                `/api/agents/${encodeURIComponent(name)}/workspace/file?${params.toString()}`
              );
            }}
            loadAgentSystemPrompt={(name) =>
              data.apiJson<{
                found: boolean;
                promptText?: string;
                error?: string;
                createdAt?: number;
                channelId?: string | null;
                modelId?: string | null;
                triggerEventId?: string | null;
              }>(`/api/agents/${encodeURIComponent(name)}/debug/system-prompt`)
            }
            onDownloadAgentWorkspaceFile={(name, path) => {
              const params = new URLSearchParams();
              params.set("path", path);
              const href = `/api/agents/${encodeURIComponent(
                name
              )}/workspace/download?${params.toString()}`;
              const link = document.createElement("a");
              link.href = apiUrl(href);
              link.rel = "noopener";
              document.body.appendChild(link);
              link.click();
              link.remove();
            }}
            loadAgentPublications={(name) =>
              data.apiJson<WorkspacePublication[]>(
                `/api/agents/${encodeURIComponent(name)}/publications`
              )
            }
            onSaveAgentPublication={async (name, input) => {
              const body = JSON.stringify(input);
              if (input.id) {
                const response = await data.apiFetch(
                  `/api/workspace-publications/${encodeURIComponent(input.id)}`,
                  {
                    method: "PATCH",
                    headers: data.getApiHeaders(),
                    body
                  }
                );
                return (await response.json()) as WorkspacePublication;
              }
              const response = await data.apiFetch(
                `/api/agents/${encodeURIComponent(name)}/publications`,
                {
                  method: "POST",
                  headers: data.getApiHeaders(),
                  body
                }
              );
              return (await response.json()) as WorkspacePublication;
            }}
            onDeleteAgentPublication={async (id) => {
              await data.apiFetch(`/api/workspace-publications/${encodeURIComponent(id)}`, {
                method: "DELETE",
                headers: data.getApiHeaders()
              });
            }}
            onApplyEventFilters={handleApplyEventFilters}
            onExportEvents={handleExportEvents}
            onClearEvents={handleClearEvents}
            onEmitEvent={handleEmitEvent}
            onRefreshEventTypes={data.refreshEventTypes}
            onUpdateScheduledEvent={handleUpdateScheduledEvent}
            onDeleteScheduledEvent={handleDeleteScheduledEvent}
            onRefreshProcesses={data.refreshProcesses}
            onClearExitedProcesses={async () => {
              await data.apiFetch("/api/processes?scope=exited", {
                method: "DELETE",
                headers: data.getApiHeaders()
              });
              setActiveProcessId(null);
              data.setProcessOutput({});
              await data.refreshProcesses();
            }}
            onClearAllProcesses={async () => {
              await data.apiFetch("/api/processes", {
                method: "DELETE",
                headers: data.getApiHeaders()
              });
              setActiveProcessId(null);
              data.setProcessOutput({});
              data.setProcesses([]);
            }}
            onExitProcess={async (id) => {
              await data.apiFetch(`/api/processes/${id}`, {
                method: "DELETE",
                headers: data.getApiHeaders()
              });
              await data.refreshProcesses();
            }}
          />
        </>
      )}

      {activeScreen === "agents" && (
        <AgentsScreen
          agents={data.agents}
          runners={data.runners}
          skills={data.skills}
          federationInstances={data.federationInstances}
          onCreateAgent={async (agent) => {
            await data.apiFetch("/api/agents", {
              method: "POST",
              headers: data.getApiHeaders(),
              body: JSON.stringify(agent)
            });
            data.refreshDashboard();
          }}
          onUpdateAgent={async (name, agent) => {
            await data.apiFetch(`/api/agents/${name}`, {
              method: "PATCH",
              headers: data.getApiHeaders(),
              body: JSON.stringify(agent)
            });
            data.refreshDashboard();
          }}
          onDeleteAgent={async (name) => {
            await data.apiFetch(`/api/agents/${encodeURIComponent(name)}`, {
              method: "DELETE",
              headers: data.getApiHeaders()
            });
            data.setAgents((prev) => prev.filter((agent) => agent.name !== name));
            data.refreshDashboard();
            data.refreshChannels();
            data.refreshProcesses();
          }}
          onCopyAgent={async (sourceName, input) => {
            await data.apiFetch(`/api/agents/${encodeURIComponent(sourceName)}/copy`, {
              method: "POST",
              headers: data.getApiHeaders(),
              body: JSON.stringify(input)
            });
            data.refreshDashboard();
            data.refreshChannels();
          }}
          onMoveAgent={async (name, input) => {
            await data.apiFetch(`/api/agents/${encodeURIComponent(name)}/move`, {
              method: "POST",
              headers: data.getApiHeaders(),
              body: JSON.stringify(input)
            });
            data.refreshDashboard();
          }}
          onStartAgent={async (name) => {
            await data.apiFetch(`/api/agents/${name}/start`, { method: "POST" });
          }}
          onStopAgent={async (name) => {
            await data.apiFetch(`/api/agents/${name}/stop`, { method: "POST" });
          }}
          onCleanupAgentWorkspace={async (name) => {
            await data.apiFetch(`/api/agents/${name}/cleanup-workspace`, { method: "POST" });
          }}
          loadAgentCrossMemory={async (name) => {
            const params = new URLSearchParams({ agentName: name });
            const [recent, full] = await Promise.all([
              data.apiJson<{ record?: { summaryText?: string; updatedAt?: number } | null }>(
                `/api/memory/cross/recent?${params.toString()}`
              ),
              data.apiJson<{ record?: { summaryText?: string; updatedAt?: number } | null }>(
                `/api/memory/cross/full?${params.toString()}`
              )
            ]);
            return {
              recent: recent.record?.summaryText ?? "",
              full: full.record?.summaryText ?? "",
              updatedAtRecent: recent.record?.updatedAt,
              updatedAtFull: full.record?.updatedAt
            };
          }}
          loadAgentEvents={async (name) => {
            const params = new URLSearchParams();
            params.set("agentName", name);
            params.set("limit", "200");
            params.set("order", "desc");
            return data.apiJson<EventRow[]>(`/api/events?${params.toString()}`);
          }}
          loadAgentWorkspace={(name, path) => {
            const params = new URLSearchParams();
            if (path && path !== ".") {
              params.set("path", path);
            }
            const query = params.toString();
            const suffix = query ? `?${query}` : "";
            return data.apiJson<AgentWorkspaceListResponse>(
              `/api/agents/${encodeURIComponent(name)}/workspace${suffix}`
            );
          }}
          loadAgentWorkspaceFile={(name, path) => {
            const params = new URLSearchParams();
            params.set("path", path);
            return data.apiJson<AgentWorkspaceFileResponse>(
              `/api/agents/${encodeURIComponent(name)}/workspace/file?${params.toString()}`
            );
          }}
          loadAgentSystemPrompt={(name) =>
            data.apiJson<{
              found: boolean;
              promptText?: string;
              error?: string;
              createdAt?: number;
              channelId?: string | null;
              modelId?: string | null;
              triggerEventId?: string | null;
            }>(`/api/agents/${encodeURIComponent(name)}/debug/system-prompt`)
          }
          focusAgentName={focusAgentName}
          onFocusAgentApplied={() => setFocusAgentName(null)}
          onDownloadAgentWorkspaceFile={(name, path) => {
            const params = new URLSearchParams();
            params.set("path", path);
            const href = `/api/agents/${encodeURIComponent(
              name
            )}/workspace/download?${params.toString()}`;
            const link = document.createElement("a");
            link.href = apiUrl(href);
            link.rel = "noopener";
            document.body.appendChild(link);
            link.click();
            link.remove();
          }}
          loadAgentPublications={(name) =>
            data.apiJson<WorkspacePublication[]>(
              `/api/agents/${encodeURIComponent(name)}/publications`
            )
          }
          onSaveAgentPublication={async (name, input) => {
            const body = JSON.stringify(input);
            if (input.id) {
              const response = await data.apiFetch(
                `/api/workspace-publications/${encodeURIComponent(input.id)}`,
                {
                  method: "PATCH",
                  headers: data.getApiHeaders(),
                  body
                }
              );
              return (await response.json()) as WorkspacePublication;
            }
            const response = await data.apiFetch(
              `/api/agents/${encodeURIComponent(name)}/publications`,
              {
                method: "POST",
                headers: data.getApiHeaders(),
                body
              }
            );
            return (await response.json()) as WorkspacePublication;
          }}
          onDeleteAgentPublication={async (id) => {
            await data.apiFetch(`/api/workspace-publications/${encodeURIComponent(id)}`, {
              method: "DELETE",
              headers: data.getApiHeaders()
            });
          }}
        />
      )}

      {activeScreen === "runners" && (
        <RunnersScreen
          runners={data.runners}
          agents={data.agents}
          onRefresh={data.refreshDashboard}
          onRenameRunner={async (runnerId, displayName) => {
            await data.apiFetch(`/api/runners/${encodeURIComponent(runnerId)}`, {
              method: "PATCH",
              headers: data.getApiHeaders(),
              body: JSON.stringify({ displayName }),
            });
            await data.refreshDashboard();
          }}
          loadRunnerSetupConfig={() =>
            data.apiJson<RunnerSetupConfig>("/api/runners/setup-config")
          }
          createRunnerInvite={(input) =>
            data
              .apiFetch("/api/runners/invites", {
                method: "POST",
                headers: data.getApiHeaders(),
                body: JSON.stringify(input ?? {}),
              })
              .then((res) => res.json() as Promise<RunnerInviteConfig>)
          }
          onDeregisterRunner={async (runnerId) => {
            await data.apiFetch(`/api/runners/${encodeURIComponent(runnerId)}`, {
              method: "DELETE",
              headers: data.getApiHeaders()
            });
            await data.refreshDashboard();
          }}
        />
      )}

      {activeScreen === "teams" && (
        <TeamsScreen
          teams={data.teams}
          agents={data.agents}
          humans={data.humans}
          channels={data.channels}
          onCreateTeam={async (team) => {
            const res = await data.apiFetch("/api/teams", {
              method: "POST",
              headers: data.getApiHeaders(),
              body: JSON.stringify(team)
            });
            const body = (await res.json()) as { id: string };
            await data.refreshTeams();
            return body.id;
          }}
          onRenameTeam={async (teamId, name) => {
            await data.apiFetch(`/api/teams/${teamId}`, {
              method: "PATCH",
              headers: data.getApiHeaders(),
              body: JSON.stringify({ name })
            });
            await data.refreshTeams();
          }}
          onDeleteTeam={async (teamId) => {
            await data.apiFetch(`/api/teams/${teamId}/delete`, {
              method: "POST"
            });
            await data.refreshTeams();
          }}
          onLoadMembers={(teamId) =>
            data.apiJson<TeamMember[]>(`/api/teams/${teamId}/members`)
          }
          onAddMember={async (teamId, memberType, memberId) => {
            await data.apiFetch(`/api/teams/${teamId}/members`, {
              method: "POST",
              headers: data.getApiHeaders(),
              body: JSON.stringify({ memberType, memberId })
            });
            await data.refreshTeams();
          }}
          onRemoveMember={async (teamId, memberType, memberId) => {
            await data.apiFetch(
              `/api/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(memberType)}/${encodeURIComponent(memberId)}`,
              {
                method: "DELETE",
                headers: data.getApiHeaders()
              }
            );
            await data.refreshTeams();
          }}
          onAddChannel={async (teamId, channelId) => {
            await data.apiFetch(`/api/channels/${encodeURIComponent(channelId)}/subscribe`, {
              method: "POST",
              headers: data.getApiHeaders(),
              body: JSON.stringify({ subscriberType: "TEAM", subscriberId: teamId })
            });
            await data.refreshChannels();
          }}
          onRemoveChannel={async (teamId, channelId) => {
            await data.apiFetch(`/api/channels/${encodeURIComponent(channelId)}/unsubscribe`, {
              method: "POST",
              headers: data.getApiHeaders(),
              body: JSON.stringify({ subscriberType: "TEAM", subscriberId: teamId })
            });
            await data.refreshChannels();
          }}
        />
      )}

      {activeScreen === "channels" && (
        <ChannelsScreen
          refreshChannels={data.refreshChannels}
          agents={data.agents}
          humans={data.humans}
          teams={data.teams}
          channels={data.channels}
          channelEvents={data.channelEvents}
          channelParticipants={data.channelParticipants}
          activeChannelId={activeChannelId}
          onSelectChannel={setActiveChannelId}
          loadChannelEvents={data.loadChannelEvents}
          loadChannelParticipants={data.loadChannelParticipants}
          onCreateChannel={async (channel) => {
            await data.apiFetch("/api/channels", {
              method: "POST",
              headers: data.getApiHeaders(),
              body: JSON.stringify(channel)
            });
            await data.refreshChannels();
          }}
          onDeleteChannel={async (channelId) => {
            await data.apiFetch(`/api/channels/${channelId}`, {
              method: "DELETE"
            });
            if (activeChannelId === channelId) {
              setActiveChannelId(null);
            }
            data.setChannels((prev) => prev.filter((channel) => channel.id !== channelId));
            await data.refreshChannels();
          }}
          onDeleteAllChannels={async () => {
            await data.apiFetch("/api/channels", {
              method: "DELETE"
            });
            setActiveChannelId(null);
            data.setChannels([]);
            await data.refreshChannels();
          }}
          onSubscribe={async (channelId, subscriberType, subscriberId) => {
            await data.apiFetch(`/api/channels/${channelId}/subscribe`, {
              method: "POST",
              headers: data.getApiHeaders(),
              body: JSON.stringify({ subscriberType, subscriberId })
            });
          }}
          onUnsubscribe={async (channelId, subscriberType, subscriberId) => {
            await data.apiFetch(`/api/channels/${channelId}/unsubscribe`, {
              method: "POST",
              headers: data.getApiHeaders(),
              body: JSON.stringify({ subscriberType, subscriberId })
            });
          }}
          onUpdateChannel={async (channelId, patch) => {
            await data.apiFetch(`/api/channels/${channelId}`, {
              method: "PATCH",
              headers: data.getApiHeaders(),
              body: JSON.stringify(patch)
            });
            await data.refreshChannels();
            if (activeChannelId === channelId) {
              await data.loadChannelParticipants(channelId);
              await data.loadChannelEvents(channelId);
            }
          }}
        />
      )}

      {activeScreen === "federation" && (
        <FederationScreen
          instances={data.federationInstances}
          channelLinks={data.federationChannels}
          channels={data.channels}
          onRefresh={async () => {
            await data.refreshFederation();
            await data.refreshChannels();
          }}
          onCreateInstance={async (input) => {
            const response = await data.apiFetch("/api/federation/instances", {
              method: "POST",
              headers: data.getApiHeaders(),
              body: JSON.stringify(input)
            });
            const created = (await response.json()) as {
              id: string;
              name: string;
              baseUrl: string;
              inboundToken?: string;
              inboundTokenPrefix?: string;
              hasOutboundToken?: boolean;
              createdAt?: number;
              updatedAt?: number;
            };
            return {
              ...created,
              createdAt: created.createdAt ?? Date.now(),
              updatedAt: created.updatedAt ?? Date.now()
            };
          }}
          onUpdateInstance={async (id, input) => {
            await data.apiFetch(`/api/federation/instances/${encodeURIComponent(id)}`, {
              method: "PATCH",
              headers: data.getApiHeaders(),
              body: JSON.stringify(input)
            });
          }}
          onDeleteInstance={async (id) => {
            await data.apiFetch(`/api/federation/instances/${encodeURIComponent(id)}`, {
              method: "DELETE",
              headers: data.getApiHeaders()
            });
            await data.refreshFederation();
          }}
          onCreateChannelLink={async (input) => {
            await data.apiFetch("/api/federation/channels", {
              method: "POST",
              headers: data.getApiHeaders(),
              body: JSON.stringify(input)
            });
          }}
          onDeleteChannelLink={async (localChannelId, input) => {
            const searchParams = new URLSearchParams();
            if (input?.deleteLocalChannel) searchParams.set("deleteLocalChannel", "1");
            const query = searchParams.toString();
            await data.apiFetch(
              `/api/federation/channels/${encodeURIComponent(localChannelId)}${
                query ? `?${query}` : ""
              }`,
              {
                method: "DELETE",
                headers: data.getApiHeaders()
              }
            );
            await data.refreshFederation();
            await data.refreshChannels();
          }}
          onSyncChannel={async (localChannelId) => {
            await data.apiFetch(
              `/api/federation/channels/${encodeURIComponent(localChannelId)}/sync`,
              {
                method: "POST",
                headers: data.getApiHeaders()
              }
            );
          }}
          onCreateJoinLink={async (localChannelId) => {
            const response = await data.apiFetch(
              `/api/federation/channels/${encodeURIComponent(localChannelId)}/join-link`,
              {
                method: "POST",
                headers: data.getApiHeaders(),
                body: JSON.stringify({})
              }
            );
            return (await response.json()) as { joinUrl: string };
          }}
          onClearPendingJoinLinks={async (channelId) => {
            const searchParams = new URLSearchParams();
            if (channelId) searchParams.set("channelId", channelId);
            const query = searchParams.toString();
            const response = await data.apiFetch(`/api/federation/join-links${query ? `?${query}` : ""}`, {
              method: "DELETE",
              headers: data.getApiHeaders()
            });
            await data.refreshFederation();
            return (await response.json()) as { deletedCount?: number };
          }}
          onJoinFromUrl={async (input) => {
            await data.apiFetch("/api/federation/join", {
              method: "POST",
              headers: data.getApiHeaders(),
              body: JSON.stringify(input)
            });
            await data.refreshFederation();
            await data.refreshChannels();
          }}
        />
      )}

      {activeScreen === "chat" && (
        <ChatScreen
          channels={data.channels}
          refreshChannels={data.refreshChannels}
          targetOptions={[
            ...data.agents
              .filter(
                (agent) =>
                  agent.runtimeState === "RUNNING" ||
                  activeChatSelectionId === `agent:${agent.name}`
              )
              .map((agent) => ({
                id: `agent:${agent.name}`,
                label: `DM Agent: ${agent.name}`,
                meta:
                  agent.visibility === "PRIVATE"
                    ? "Private agent DM; creates/uses a private direct channel"
                    : "Creates/uses a private direct channel",
                agentNames: [agent.name]
              })),
            ...data.channels
              .filter(
                (channel) =>
                  activeChatSelectionId === `channel:${channel.id}` ||
                  !isDirectMessageChannel(channel) &&
                  (channel.kind !== "INTEGRATION_BRIDGE" || isSlackBridge(channel)) &&
                  !isAgentLifecycleChannel(channel)
              )
              .map((channel) => ({
                id: `channel:${channel.id}`,
                label: `${channel.visibility === "PRIVATE" ? "Private" : "Public"} ${
                  isSlackBridge(channel) ? (channel.forkKind === "thread" ? "Slack thread" : "Slack channel") : "Channel"
                }: ${
                  channel.name
                }`,
                meta: channel.description ?? undefined,
                agentNames: (channel.participants ?? [])
                  .filter((participant) => participant.subscriberType === "AGENT")
                  .map((participant) => participant.subscriberId)
                  .filter(Boolean),
                participantsText: (channel.participants ?? [])
                  .map((participant) =>
                    formatParticipantLabel(participant.subscriberType, participant.subscriberId)
                  )
                  .join(" | ")
              }))
          ]}
          events={chatEvents}
          replyDrafts={visibleReplyDrafts(replyDrafts, activeChatTarget?.id ?? null)}
          activeChannelId={activeChatTarget?.id ?? null}
          activeTargetId={activeChatSelectionId}
          messageText={messageText}
          onSelectTarget={handleSelectChatTarget}
          onMessageTextChange={setMessageText}
          onSendMessage={handleSendMessage}
          onClearMessages={handleClearChatMessages}
        />
      )}

      {activeScreen === "events" && (
        <EventsScreen
          streamNavigation={{
            refreshChannels: data.refreshChannels,
            open: (id) => {
              setActiveChannelId(id);
              setActiveScreen("channels");
            }
          }}
          events={data.events}
          channels={data.channels}
          eventTypes={data.eventTypes}
          filters={eventFilters}
          onFiltersChange={setEventFilters}
          onApplyFilters={handleApplyEventFilters}
          onExportEvents={handleExportEvents}
          onClearEvents={handleClearEvents}
          onEmitEvent={handleEmitEvent}
          onRefreshEventTypes={data.refreshEventTypes}
          onUpdateScheduledEvent={handleUpdateScheduledEvent}
          onDeleteScheduledEvent={handleDeleteScheduledEvent}
          onLoadOlderEvents={handleLoadOlderEvents}
          olderEventsExhausted={olderEventsExhausted}
          focusEventId={focusEventId}
          onFocusEventApplied={() => setFocusEventId(null)}
        />
      )}

      {activeScreen === "billing" && <BillingScreen />}

      {activeScreen === "processes" && (
        <ProcessesScreen
          processes={data.processes}
          processOutput={data.processOutput}
          activeProcessId={activeProcessId}
          onSelectProcess={async (id) => {
            setActiveProcessId(id);
            if (id) {
              await data.loadProcessOutput(id);
            }
          }}
          onRefresh={data.refreshProcesses}
          onClearExited={async () => {
            await data.apiFetch("/api/processes?scope=exited", {
              method: "DELETE",
              headers: data.getApiHeaders()
            });
            setActiveProcessId(null);
            data.setProcessOutput({});
            await data.refreshProcesses();
          }}
          onClearAll={async () => {
            await data.apiFetch("/api/processes", {
              method: "DELETE",
              headers: data.getApiHeaders()
            });
            setActiveProcessId(null);
            data.setProcessOutput({});
            data.setProcesses([]);
          }}
          onExitProcess={async (id) => {
            await data.apiFetch(`/api/processes/${id}`, {
              method: "DELETE",
              headers: data.getApiHeaders()
            });
            await data.refreshProcesses();
          }}
        />
      )}

      {activeScreen === "schedules" && (
        <SchedulesScreen agents={data.agents} channels={data.channels} />
      )}

      {activeScreen === "skills" && <SkillsScreen skills={data.skills} />}

      {activeScreen === "secrets" && (
        <SecretsScreen
          secrets={data.secrets}
          agents={data.agents}
          teams={data.teams}
          onAddSecret={async (secret) => {
            await data.apiFetch("/api/secrets", {
              method: "POST",
              headers: data.getApiHeaders(),
              body: JSON.stringify({
                name: secret.name,
                scopeType: secret.scopeType,
                scopeId: secret.scopeId,
                value: secret.value
              })
            });
            await data.refreshSecrets();
          }}
          onUpdateSecret={async (id, value) => {
            await data.apiFetch(`/api/secrets/${id}`, {
              method: "PATCH",
              headers: data.getApiHeaders(),
              body: JSON.stringify({ value })
            });
            await data.refreshSecrets();
          }}
          onDeleteSecret={async (id) => {
            await data.apiFetch(`/api/secrets/${id}`, { method: "DELETE" });
            await data.refreshSecrets();
          }}
        />
      )}
      {activeScreen === "api-keys" && (
        <IntegrationKeysScreen
          keys={data.integrationKeys}
          agents={data.agents}
          onCreateKey={async (input) => {
            const res = await data.apiFetch("/api/integration-keys", {
              method: "POST",
              headers: data.getApiHeaders(),
              body: JSON.stringify(input)
            });
            const body = (await res.json()) as IntegrationKey;
            await data.refreshIntegrationKeys();
            return body;
          }}
          onRevokeKey={async (id) => {
            await data.apiFetch(`/api/integration-keys/${id}/revoke`, {
              method: "POST"
            });
            await data.refreshIntegrationKeys();
          }}
          onRefresh={async () => {
            await data.refreshIntegrationKeys();
          }}
        />
      )}
      {activeScreen === "agent-invites" && (
        <AgentInvitesScreen
          invites={data.agentInvites}
          channels={data.channels}
          humans={data.humans}
          skills={data.skills}
          currentHumanId={userId}
          onCreateInvite={async (input) => {
            const res = await data.apiFetch("/api/agent-invites", {
              method: "POST",
              headers: data.getApiHeaders(),
              body: JSON.stringify(input),
            });
            const body = (await res.json()) as AgentInvite;
            await data.refreshAgentInvites();
            return body;
          }}
          onPromoteInviteGlobal={async (id) => {
            const res = await data.apiFetch(
              `/api/agent-invites/${encodeURIComponent(id)}/promote-global`,
              {
                method: "POST",
                headers: data.getApiHeaders(),
              },
            );
            const body = (await res.json()) as {
              invite: AgentInvite;
              promotedScopedRunnerTokenCount: number;
            };
            await data.refreshAgentInvites();
            return body;
          }}
          onEnableChannelExpansion={async (id) => {
            const res = await data.apiFetch(
              `/api/agent-invites/${encodeURIComponent(id)}/enable-channel-expansion`,
              {
                method: "POST",
                headers: data.getApiHeaders(),
              },
            );
            const body = (await res.json()) as {
              invite: AgentInvite;
              updatedScopedRunnerTokenCount: number;
            };
            await data.refreshAgentInvites();
            return body;
          }}
          onRevokeInvite={async (id) => {
            await data.apiFetch(`/api/agent-invites/${encodeURIComponent(id)}/revoke`, {
              method: "POST",
              headers: data.getApiHeaders(),
            });
            await data.refreshAgentInvites();
          }}
          onDeleteInvite={async (id) => {
            await data.apiFetch(`/api/agent-invites/${encodeURIComponent(id)}`, {
              method: "DELETE",
              headers: data.getApiHeaders(),
            });
            await data.refreshAgentInvites();
          }}
          onReissueInvite={async (id) => {
            const res = await data.apiFetch(
              `/api/agent-invites/${encodeURIComponent(id)}/reissue`,
              {
                method: "POST",
                headers: data.getApiHeaders(),
              },
            );
            const body = (await res.json()) as AgentInvite;
            await data.refreshAgentInvites();
            return body;
          }}
          onRefresh={async () => {
            await data.refreshAgentInvites();
            await data.refreshChannels();
            await data.refreshHumans();
          }}
        />
      )}
      {activeScreen === "humans" && (
        <HumansScreen
          humans={data.humans}
          channels={data.channels}
          agents={data.agents}
          onInviteHuman={async (input) => {
            const res = await data.apiFetch("/api/humans/invite", {
              method: "POST",
              headers: data.getApiHeaders(),
              body: JSON.stringify(input)
            });
            const body = (await res.json()) as {
              id: string;
              username: string;
              temporaryPassword: string;
              channel?: { id: string; name: string; created: boolean };
            };
            await data.refreshHumans();
            await data.refreshChannels();
            return body;
          }}
          onResetTempPassword={async (input) => {
            const res = await data.apiFetch(
              `/api/humans/${encodeURIComponent(input.id)}/reset-temp-password`,
              {
                method: "POST",
                headers: data.getApiHeaders(),
                body: JSON.stringify({ tempPassword: input.tempPassword })
              }
            );
            const body = (await res.json()) as {
              id: string;
              username: string;
              temporaryPassword: string;
            };
            await data.refreshHumans();
            return body;
          }}
          onUpdateHumanRole={async (id, humanRole) => {
            await data.apiFetch(`/api/humans/${encodeURIComponent(id)}`, {
              method: "PATCH",
              headers: data.getApiHeaders(),
              body: JSON.stringify({ humanRole }),
            });
            await data.refreshHumans();
          }}
          onRefresh={async () => {
            await data.refreshHumans();
            await data.refreshChannels();
          }}
        />
      )}
      {activeScreen === "settings" && (
        <SettingsScreen
          agents={data.agents}
          channels={data.channels}
          branding={branding}
          onBrandingSaved={(nextBranding) => {
            setBranding(nextBranding);
            applyAdminBrandingToDocument(nextBranding);
          }}
        />
      )}
      {activeScreen === "profile" && (
        <ProfileScreen
          username={username}
          mustChangePassword={mustChangePassword}
          onSaveProfile={async (input) => {
            await data.apiFetch("/api/auth/profile", {
              method: "PATCH",
              headers: data.getApiHeaders(),
              body: JSON.stringify(input)
            });
            await refreshAuth();
            try {
              await data.refreshHumans();
            } catch {
              // Human listing can stay stale if the request is still blocked.
            }
          }}
        />
      )}
    </AppLayout>
  );
}
