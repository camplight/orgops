import { useEffect, useState } from "react";
import type { Agent, Channel, ChannelParticipant, EventRow, Human, Team } from "../types";
import { Button, Card, Input, Select } from "../components/ui";
import { useEscapeKey } from "../hooks/useEscapeKey";
import { formatTimestamp } from "../utils/formatTimestamp";
import { BranchEvent, StreamOutcome, StreamPanel } from "../components/Streams";

type ChannelsScreenProps = {
  agents: Agent[];
  humans: Human[];
  teams: Team[];
  channels: Channel[];
  refreshChannels: () => Promise<void>;
  channelEvents: EventRow[];
  channelParticipants: ChannelParticipant[];
  activeChannelId: string | null;
  onSelectChannel: (id: string | null) => void;
  loadChannelEvents: (id: string) => Promise<unknown>;
  loadChannelParticipants: (id: string) => Promise<unknown>;
  onCreateChannel: (channel: {
    name: string;
    description: string;
    visibility: "PUBLIC" | "PRIVATE";
  }) => Promise<void>;
  onDeleteChannel: (id: string) => Promise<void>;
  onDeleteAllChannels: () => Promise<void>;
  onSubscribe: (channelId: string, subscriberType: "AGENT" | "HUMAN", subscriberId: string) => Promise<void>;
  onUnsubscribe: (channelId: string, subscriberType: string, subscriberId: string) => Promise<void>;
  onUpdateChannel: (channelId: string, patch: { visibility?: "PUBLIC" | "PRIVATE" }) => Promise<void>;
};

export function ChannelsScreen({
  agents,
  humans,
  teams,
  channels,
  channelEvents: allEvents,
  refreshChannels,
  channelParticipants,
  activeChannelId,
  onSelectChannel,
  loadChannelEvents,
  loadChannelParticipants,
  onCreateChannel,
  onDeleteChannel,
  onDeleteAllChannels,
  onSubscribe,
  onUnsubscribe,
  onUpdateChannel
}: ChannelsScreenProps) {
  const [newChannel, setNewChannel] = useState<{
    name: string;
    description: string;
    visibility: "PUBLIC" | "PRIVATE";
  }>({ name: "", description: "", visibility: "PUBLIC" });
  const [newSubscription, setNewSubscription] = useState<{
    subscriberType: "AGENT" | "HUMAN";
    subscriberId: string;
  }>({ subscriberType: "AGENT", subscriberId: "" });
  const [deletingChannelId, setDeletingChannelId] = useState<string | null>(null);
  const [deletingAllChannels, setDeletingAllChannels] = useState(false);
  const [subscribing, setSubscribing] = useState(false);
  const [unsubscribingParticipant, setUnsubscribingParticipant] = useState<string | null>(null);
  const [updatingVisibility, setUpdatingVisibility] = useState(false);
  const [createDrawerOpen, setCreateDrawerOpen] = useState(false);
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const selectedChannel = channels.find((channel) => channel.id === activeChannelId) ?? null;
  const channelEvents = allEvents.filter((event) => event.channelId === activeChannelId);
  const selectedEvent = channelEvents.find((event) => event.id === selectedEventId) ?? null;
  const publicChannels = channels.filter((channel) => channel.visibility !== "PRIVATE");
  const privateChannels = channels.filter((channel) => channel.visibility === "PRIVATE");

  useEscapeKey(createDrawerOpen || Boolean(selectedChannel) || Boolean(selectedEvent), () => {
    if (selectedEvent) {
      setSelectedEventId(null);
      return;
    }
    if (selectedChannel) {
      setSelectedEventId(null);
      onSelectChannel(null);
      return;
    }
    if (createDrawerOpen) {
      setCreateDrawerOpen(false);
    }
  });

  useEffect(() => {
    setSelectedEventId(null);
    setError(null);
    if (!activeChannelId) return;
    let current = true;
    Promise.all([loadChannelEvents(activeChannelId), loadChannelParticipants(activeChannelId)])
      .catch(() => { if (current) setError("Could not load channel details."); });
    return () => { current = false; };
  }, [activeChannelId, loadChannelEvents, loadChannelParticipants]);

  const formatParticipantLabel = (participant: ChannelParticipant) => {
    if (participant.subscriberType === "HUMAN") {
      return `${participant.subscriberId} (human)`;
    }
    if (participant.subscriberType === "AGENT") {
      return `${participant.subscriberId} (agent)`;
    }
    return `${participant.subscriberId} (${participant.subscriberType.toLowerCase()})`;
  };
  const handleCreateChannel = async () => {
    setError(null);
    if (!newChannel.name.trim()) {
      setError("Channel name is required.");
      return;
    }
    await onCreateChannel(newChannel);
    setNewChannel({ name: "", description: "", visibility: "PUBLIC" });
    setCreateDrawerOpen(false);
  };

  const handleChannelClick = (id: string) => {
    onSelectChannel(id);
  };
  const stream = selectedChannel && { channels, channel: selectedChannel, refreshChannels, open: handleChannelClick };

  const handleSubscribe = async () => {
    setError(null);
    if (!activeChannelId || !newSubscription.subscriberId.trim()) {
      setError("Select a channel and participant.");
      return;
    }
    setSubscribing(true);
    try {
      await onSubscribe(
        activeChannelId,
        newSubscription.subscriberType,
        newSubscription.subscriberId.trim()
      );
      await loadChannelParticipants(activeChannelId);
      setNewSubscription((current) => ({ ...current, subscriberId: "" }));
    } finally {
      setSubscribing(false);
    }
  };

  const handleUnsubscribeParticipant = async (participant: ChannelParticipant) => {
    setError(null);
    if (!activeChannelId) {
      setError("Select a channel.");
      return;
    }
    const key = `${participant.subscriberType}:${participant.subscriberId}`;
    setUnsubscribingParticipant(key);
    try {
      await onUnsubscribe(activeChannelId, participant.subscriberType, participant.subscriberId);
      await loadChannelParticipants(activeChannelId);
    } finally {
      setUnsubscribingParticipant(null);
    }
  };
  const subscriptionOptions: Record<"AGENT" | "HUMAN", string[]> = {
    AGENT: agents.map((agent) => agent.name),
    HUMAN: humans.map((human) => human.username)
  };


  const handleDeleteChannel = async (id: string, name: string) => {
    setError(null);
    const confirmed = window.confirm(`Delete channel "${name}"? This cannot be undone.`);
    if (!confirmed) return;
    setDeletingChannelId(id);
    try {
      await onDeleteChannel(id);
      if (activeChannelId === id) {
        onSelectChannel(null);
      }
    } catch (deleteError) {
      const message =
        deleteError instanceof Error ? deleteError.message : "Failed to delete channel.";
      setError(message);
    } finally {
      setDeletingChannelId(null);
    }
  };

  const handleDeleteAllChannels = async () => {
    setError(null);
    if (channels.length === 0) {
      setError("No channels to delete.");
      return;
    }
    const confirmed = window.confirm(
      `Delete all ${channels.length} channel${channels.length === 1 ? "" : "s"}? This cannot be undone.`
    );
    if (!confirmed) return;
    setDeletingAllChannels(true);
    try {
      await onDeleteAllChannels();
      onSelectChannel(null);
      setSelectedEventId(null);
    } catch (deleteError) {
      const message =
        deleteError instanceof Error ? deleteError.message : "Failed to delete all channels.";
      setError(message);
    } finally {
      setDeletingAllChannels(false);
    }
  };

  const handleUpdateVisibility = async (visibility: "PUBLIC" | "PRIVATE") => {
    if (!selectedChannel) return;
    setUpdatingVisibility(true);
    setError(null);
    try {
      await onUpdateChannel(selectedChannel.id, { visibility });
    } catch (updateError) {
      const message =
        updateError instanceof Error ? updateError.message : "Failed to update channel visibility.";
      setError(message);
    } finally {
      setUpdatingVisibility(false);
    }
  };

  const formatJson = (value: unknown) => {
    if (value === undefined) {
      return "undefined";
    }
    if (value === null) {
      return "null";
    }
    if (typeof value === "string") {
      return value;
    }
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  };

  const channelSubtitle = (channel: Channel) => {
    const participants = (channel.participants ?? []).map((participant) =>
      formatParticipantLabel(participant)
    );
    if (participants.length > 0) {
      return participants.join(" | ");
    }
    return channel.description;
  };

  const hasMetadata = (channel: Channel | null) =>
    Boolean(channel?.metadata && Object.keys(channel.metadata).length > 0);

  const renderVisibilityBadge = (channel: Channel) => (
    <span
      className={`rounded px-1.5 py-0.5 text-[11px] ${
        channel.visibility === "PRIVATE"
          ? "border border-violet-700/70 bg-violet-950/40 text-violet-200"
          : "border border-slate-700 bg-slate-900 text-slate-300"
      }`}
    >
      {channel.visibility === "PRIVATE" ? "Private" : "Public"}
    </span>
  );

  const renderChannelRows = (list: Channel[]) =>
    list.map((channel) => (
      <tr
        key={channel.id}
        className={`cursor-pointer border-b border-slate-900 align-top hover:bg-slate-900/40 ${
          activeChannelId === channel.id ? "bg-slate-900/70" : ""
        }`}
        onClick={() => handleChannelClick(channel.id)}
      >
        <td className="whitespace-nowrap px-2 py-2">
          {renderVisibilityBadge(channel)}
        </td>
        <td className="whitespace-nowrap px-2 py-2 text-slate-200">
          <button className="hover:underline">{channel.name}</button>
          {channel.parentChannelId && (
            <div className="text-xs text-sky-300">
              ↳ {channel.forkKind ?? "branch"} from {channels.find((row) => row.id === channel.parentChannelId)?.name ?? "unavailable stream"}
            </div>
          )}
        </td>
        <td className="max-w-[520px] px-2 py-2 text-slate-400">
          {channelSubtitle(channel)}
        </td>
        <td className="max-w-[320px] truncate px-2 py-2 text-xs text-slate-500">
          {channel.id}
        </td>
      </tr>
    ));

  return (
    <div className="space-y-4">
      <Card title={`Channels (${channels.length})`}>
        <div className="mb-3 flex items-center justify-between gap-3">
          <div className="text-xs text-slate-500">
            Click a channel row to open details.
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="secondary"
              className="text-rose-300 hover:text-rose-200"
              onClick={handleDeleteAllChannels}
              disabled={deletingAllChannels || channels.length === 0}
            >
              Delete all
            </Button>
            <Button onClick={() => setCreateDrawerOpen(true)} disabled={deletingAllChannels}>
              New channel
            </Button>
          </div>
        </div>
        <div className="space-y-6 overflow-x-auto">
          <div>
            <div className="mb-2 flex items-center gap-2 text-xs uppercase tracking-wide text-slate-500">
              <span>Public channels</span>
              <span className="rounded bg-slate-900 px-1.5 py-0.5 text-slate-400">
                {publicChannels.length}
              </span>
            </div>
          <table className="min-w-full text-sm">
            <thead>
              <tr className="border-b border-slate-800 text-left text-slate-300">
                <th className="px-2 py-2">Visibility</th>
                <th className="px-2 py-2">Name</th>
                <th className="px-2 py-2">Description / Participants</th>
                <th className="px-2 py-2">ID</th>
              </tr>
            </thead>
            <tbody>
              {renderChannelRows(publicChannels)}
            </tbody>
          </table>
          {publicChannels.length === 0 && (
            <div className="py-4 text-center text-slate-500">No public channels found.</div>
          )}
          </div>

          <div>
            <div className="mb-2 flex items-center gap-2 text-xs uppercase tracking-wide text-violet-300">
              <span>Private channels</span>
              <span className="rounded bg-violet-950/60 px-1.5 py-0.5 text-violet-200">
                {privateChannels.length}
              </span>
            </div>
            <table className="min-w-full text-sm">
              <thead>
                <tr className="border-b border-slate-800 text-left text-slate-300">
                  <th className="px-2 py-2">Visibility</th>
                  <th className="px-2 py-2">Name</th>
                  <th className="px-2 py-2">Description / Participants</th>
                  <th className="px-2 py-2">ID</th>
                </tr>
              </thead>
              <tbody>{renderChannelRows(privateChannels)}</tbody>
            </table>
            {privateChannels.length === 0 && (
              <div className="py-4 text-center text-slate-500">
                No private channels visible to you.
              </div>
            )}
          </div>

          {channels.length === 0 && (
            <div className="py-8 text-center text-slate-500">No channels found.</div>
          )}
        </div>
      </Card>

      <div
        className={`fixed inset-0 z-40 bg-black/50 transition-opacity lg:left-56 ${
          createDrawerOpen ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0"
        }`}
        onClick={() => setCreateDrawerOpen(false)}
      />
      <aside
        className={`fixed bottom-0 right-0 top-0 z-50 w-full max-w-md border-l border-slate-800 bg-slate-950 shadow-2xl transition-transform duration-300 ${
          createDrawerOpen ? "translate-x-0" : "translate-x-full"
        }`}
        aria-hidden={!createDrawerOpen}
      >
        <div className="flex h-full flex-col">
          <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
            <h3 className="text-sm font-semibold text-slate-100">Create Channel</h3>
            <Button
              type="button"
              variant="secondary"
              className="px-2 py-1 text-xs"
              onClick={() => setCreateDrawerOpen(false)}
            >
              Close
            </Button>
          </div>
          <div className="space-y-3 px-4 py-4">
            <Input
              placeholder="Name"
              value={newChannel.name}
              onChange={(e) => setNewChannel({ ...newChannel, name: e.target.value })}
            />
            <Input
              placeholder="Description"
              value={newChannel.description}
              onChange={(e) =>
                setNewChannel({ ...newChannel, description: e.target.value })
              }
            />
            <label className="space-y-1 text-sm text-slate-300">
              <div className="text-slate-400">Visibility</div>
              <select
                value={newChannel.visibility}
                onChange={(e) =>
                  setNewChannel({
                    ...newChannel,
                    visibility: e.target.value === "PRIVATE" ? "PRIVATE" : "PUBLIC"
                  })
                }
                className="w-full rounded border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100"
              >
                <option value="PUBLIC">Public</option>
                <option value="PRIVATE">Private (owner + invited humans/agents)</option>
              </select>
            </label>
            {error && <div className="text-sm text-rose-400">{error}</div>}
          </div>
          <div className="mt-auto border-t border-slate-800 px-4 py-3">
            <Button onClick={handleCreateChannel}>Create</Button>
          </div>
        </div>
      </aside>

      <div
        className={`pointer-events-none fixed inset-0 z-50 flex justify-end lg:left-56 ${
          selectedChannel ? "" : "invisible"
        }`}
      >
        <div
          className={`pointer-events-auto relative flex h-full w-full max-w-4xl flex-col border-l border-slate-800 bg-slate-950/95 shadow-2xl transition-transform duration-300 ${
            selectedChannel ? "translate-x-0" : "translate-x-full"
          }`}
        >
          <div className="flex shrink-0 items-start justify-between gap-3 border-b border-slate-800 px-4 py-3">
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-semibold text-slate-100">
                  {selectedChannel ? selectedChannel.name : "No channel selected"}
                </h3>
                {selectedChannel ? (
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      className={`rounded border px-2 py-0.5 text-[11px] ${
                        selectedChannel.visibility === "PUBLIC"
                          ? "border-emerald-700 bg-emerald-950/40 text-emerald-200"
                          : "border-slate-700 bg-slate-900 text-slate-400"
                      }`}
                      disabled={updatingVisibility || selectedChannel.visibility === "PUBLIC"}
                      onClick={() => void handleUpdateVisibility("PUBLIC")}
                    >
                      Public
                    </button>
                    <button
                      type="button"
                      className={`rounded border px-2 py-0.5 text-[11px] ${
                        selectedChannel.visibility === "PRIVATE"
                          ? "border-violet-700 bg-violet-950/40 text-violet-200"
                          : "border-slate-700 bg-slate-900 text-slate-400"
                      }`}
                      disabled={updatingVisibility || selectedChannel.visibility === "PRIVATE"}
                      onClick={() => void handleUpdateVisibility("PRIVATE")}
                    >
                      Private
                    </button>
                  </div>
                ) : null}
              </div>
              <p className="text-sm text-slate-500">
                {selectedChannel
                  ? channelSubtitle(selectedChannel) ?? "No description"
                  : "Select a channel to view details."}
              </p>
              {hasMetadata(selectedChannel) ? (
                <div className="mt-2 rounded border border-slate-800 bg-slate-950 p-2">
                  <div className="text-xs uppercase tracking-wide text-slate-500">Metadata</div>
                  <pre className="mt-1 overflow-auto whitespace-pre-wrap break-words rounded bg-slate-900 p-2 text-xs text-slate-300">
                    {formatJson(selectedChannel?.metadata)}
                  </pre>
                </div>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                className="px-2 py-1 text-xs text-rose-300 hover:text-rose-200"
                onClick={() =>
                  selectedChannel &&
                  handleDeleteChannel(selectedChannel.id, selectedChannel.name)
                }
                disabled={
                  !selectedChannel ||
                  deletingAllChannels ||
                  deletingChannelId === selectedChannel?.id
                }
              >
                Delete Channel
              </Button>
              <Button
                type="button"
                variant="secondary"
                className="px-2 py-1 text-xs"
                onClick={() => {
                  setSelectedEventId(null);
                  onSelectChannel(null);
                }}
              >
                Close
              </Button>
            </div>
          </div>

          <div key={activeChannelId} className="grid min-h-0 flex-1 content-start gap-4 overflow-auto px-4 py-4 lg:grid-cols-2">
            {stream && <div className="min-w-0 lg:col-span-2"><StreamPanel {...stream} /></div>}
            <div className="space-y-4">
              <div className="space-y-3 rounded border border-slate-800 bg-slate-950 p-3">
                <h3 className="text-sm text-slate-300">Add Participant</h3>
                <div className="grid gap-3 md:grid-cols-[1fr_auto]">
                  <div className="grid gap-2 sm:grid-cols-[140px_minmax(0,1fr)]">
                    <Select
                      value={newSubscription.subscriberType}
                      onChange={(e) =>
                        setNewSubscription({
                          subscriberType: e.target.value === "HUMAN" ? "HUMAN" : "AGENT",
                          subscriberId: ""
                        })
                      }
                      disabled={!activeChannelId || subscribing}
                    >
                      <option value="AGENT">Agent</option>
                      <option value="HUMAN">Human</option>
                    </Select>
                    <Select
                      value={newSubscription.subscriberId}
                      onChange={(e) =>
                        setNewSubscription((current) => ({
                          ...current,
                          subscriberId: e.target.value
                        }))
                      }
                      disabled={!activeChannelId || subscribing}
                    >
                      <option value="">
                        Select participant
                      </option>
                      {subscriptionOptions[newSubscription.subscriberType].map((value) => (
                        <option key={value} value={value}>
                          {value}
                        </option>
                      ))}
                    </Select>
                  </div>
                  <Button onClick={handleSubscribe} disabled={!activeChannelId || subscribing}>
                    Add
                  </Button>
                </div>
              </div>

              <div className="space-y-2 rounded border border-slate-800 bg-slate-950 p-3">
                <h3 className="text-sm text-slate-300">Current Participants</h3>
                {selectedChannel && channelParticipants.length > 0 ? (
                  <div className="space-y-1 text-sm">
                    {channelParticipants.map((participant) => (
                      <div
                        key={`${participant.subscriberType}:${participant.subscriberId}`}
                        className="flex items-center justify-between rounded border border-slate-800 bg-slate-950 px-2 py-1 text-slate-300"
                      >
                        <span>{formatParticipantLabel(participant)}</span>
                        {["AGENT", "HUMAN"].includes(participant.subscriberType) ? (
                          <button
                            type="button"
                            className="rounded px-2 text-rose-300 hover:bg-slate-800 hover:text-rose-200 disabled:opacity-50"
                            onClick={() => handleUnsubscribeParticipant(participant)}
                            disabled={
                              unsubscribingParticipant ===
                              `${participant.subscriberType}:${participant.subscriberId}`
                            }
                            aria-label={`Unsubscribe ${participant.subscriberId}`}
                            title={`Unsubscribe ${participant.subscriberId}`}
                          >
                            x
                          </button>
                        ) : (
                          <span className="text-xs text-slate-500">managed</span>
                        )}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="text-sm text-slate-500">No participants yet.</div>
                )}
              </div>
            </div>

            <div className="min-w-0 space-y-2 rounded border border-slate-800 bg-slate-950 p-3">
              <h3 className="text-sm text-slate-300">Channel Events</h3>
              <div className="max-h-[55vh] space-y-2 overflow-auto pr-1 text-sm">
                {selectedChannel ? (
                  channelEvents.slice().reverse().map((event) => (
                    <div key={event.id} className="space-y-1 border-b border-slate-800 pb-2">
                    <StreamOutcome channels={channels} open={handleChannelClick} event={event} />
                    <button
                      type="button"
                      className="w-full text-left hover:bg-slate-900/40"
                      onClick={() => setSelectedEventId(event.id)}
                    >
                      <div className="text-slate-300">{event.type}</div>
                      <div className="text-xs text-slate-500">
                        {event.source} • {formatTimestamp(event.createdAt)}
                      </div>
                    </button>
                    {stream && <BranchEvent {...stream} event={event} />}
                    </div>
                  ))
                ) : (
                  <div className="text-sm text-slate-500">Select a channel to view events.</div>
                )}
                {selectedChannel && channelEvents.length === 0 ? (
                  <div className="text-sm text-slate-500">No events yet for this channel.</div>
                ) : null}
              </div>
            </div>
          </div>

          {error && selectedChannel ? (
            <div className="shrink-0 border-t border-slate-800 px-4 py-2 text-sm text-rose-400">
              {error}
            </div>
          ) : null}

          <div
            className={`absolute inset-0 z-10 flex justify-end bg-black/30 transition-opacity ${
              selectedEvent ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0"
            }`}
            onClick={() => setSelectedEventId(null)}
          >
            <div
              className={`pointer-events-auto flex h-full w-full max-w-2xl flex-col border-l border-slate-800 bg-slate-950 shadow-2xl transition-transform duration-300 ${
                selectedEvent ? "translate-x-0" : "translate-x-full"
              }`}
              onClick={(event) => event.stopPropagation()}
            >
              <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
                <div>
                  <h4 className="text-sm font-semibold text-slate-100">Event Details</h4>
                  <p className="text-xs text-slate-500">
                    {selectedEvent ? selectedEvent.id : "No event selected"}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  className="px-2 py-1 text-xs"
                  onClick={() => setSelectedEventId(null)}
                >
                  Back
                </Button>
              </div>

              {selectedEvent ? (
                <div className="min-h-0 flex-1 space-y-3 overflow-auto px-4 py-4 text-sm">
                  {stream && <BranchEvent {...stream} event={selectedEvent} />}
                  <StreamOutcome channels={channels} open={handleChannelClick} event={selectedEvent} />
                  <div className="rounded border border-slate-800 bg-slate-950 p-3">
                    <div className="text-xs uppercase tracking-wide text-slate-500">Type</div>
                    <div className="mt-1 text-slate-200">{selectedEvent.type}</div>
                  </div>
                  <div className="rounded border border-slate-800 bg-slate-950 p-3">
                    <div className="text-xs uppercase tracking-wide text-slate-500">Source</div>
                    <div className="mt-1 break-all text-slate-200">{selectedEvent.source}</div>
                  </div>
                  <div className="rounded border border-slate-800 bg-slate-950 p-3">
                    <div className="text-xs uppercase tracking-wide text-slate-500">Created</div>
                    <div className="mt-1 text-slate-200">
                      {formatTimestamp(selectedEvent.createdAt)}
                    </div>
                  </div>
                  <div className="rounded border border-slate-800 bg-slate-950 p-3">
                    <div className="text-xs uppercase tracking-wide text-slate-500">Status</div>
                    <div className="mt-1 text-slate-200">{selectedEvent.status ?? "N/A"}</div>
                  </div>
                  <div className="rounded border border-slate-800 bg-slate-950 p-3">
                    <div className="text-xs uppercase tracking-wide text-slate-500">Channel ID</div>
                    <div className="mt-1 break-all text-slate-200">
                      {selectedEvent.channelId ?? "N/A"}
                    </div>
                  </div>
                  <div className="rounded border border-slate-800 bg-slate-950 p-3">
                    <div className="text-xs uppercase tracking-wide text-slate-500">Payload</div>
                    <pre className="mt-2 overflow-auto whitespace-pre-wrap break-words rounded bg-slate-900 p-2 text-xs text-slate-300">
                      {formatJson(selectedEvent.payload)}
                    </pre>
                  </div>
                  {selectedEvent.lastError ? (
                    <div className="rounded border border-rose-900/60 bg-rose-950/20 p-3">
                      <div className="text-xs uppercase tracking-wide text-rose-400">
                        Last Error
                      </div>
                      <pre className="mt-2 overflow-auto whitespace-pre-wrap break-words rounded bg-slate-900 p-2 text-xs text-rose-300">
                        {selectedEvent.lastError}
                      </pre>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </div>

      {selectedChannel && (
        <div
          className="fixed inset-0 z-40 bg-black/40 lg:left-56"
          onClick={() => onSelectChannel(null)}
        />
      )}
      {error && !selectedChannel && !createDrawerOpen ? (
        <div className="text-sm text-rose-400">
          {error}
        </div>
      ) : null}
    </div>
  );
}
