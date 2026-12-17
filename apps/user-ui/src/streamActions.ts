import { apiFetch, apiJson, getApiHeaders } from "./api";
import type { Channel, EventRow } from "./types";

export function canWriteStream(channel: Channel) {
  return channel.canPost === true && !channel.archivedAt;
}

function audience(channel: Channel) {
  return [
    ...(channel.participants ?? []).map((entry) => `${entry.subscriberType}:${entry.subscriberId}`),
    ...(channel.shares ?? []).map((entry) => `${entry.viewerType}:${entry.viewerId}`)
  ];
}

export function canMergeStream(source: Channel, target: Channel) {
  if (source.id === target.id || !canWriteStream(source) || !canWriteStream(target)) return false;
  if (source.visibility === "PUBLIC") return true;
  if (target.kind === "INTEGRATION_BRIDGE") return false;
  if (target.visibility !== "PRIVATE" || source.ownerHumanId !== target.ownerHumanId) return false;
  const readers = new Set(audience(source));
  return audience(target).every((reader) => readers.has(reader));
}

// External envelopes must never opt into OrgOps Markdown, controls, voice or file rendering.
export function slackMessage(event: EventRow) {
  if (event.type !== "channel.event.created") return null;
  const payload = event.payload as {
    channel?: { provider?: unknown };
    actor?: { externalUserId?: unknown };
    text?: unknown;
  } | null;
  if (payload?.channel?.provider !== "slack" || typeof payload.text !== "string") return null;
  const user = payload.actor?.externalUserId;
  const identity = typeof user === "string" && user.trim() ? `Slack · ${user.trim()}` : "Slack";
  return { identity, text: payload.text };
}

export function streamsByOrigin(parentId: string | null, visible: Channel[]) {
  const links = new Map<string, Channel[]>();
  for (const entry of visible) {
    if (!parentId || entry.parentChannelId !== parentId || !entry.forkEventId) continue;
    const siblings = links.get(entry.forkEventId) ?? [];
    siblings.push(entry);
    links.set(entry.forkEventId, siblings);
  }
  return links;
}

export function streamRelations(channel: Channel, visible: Channel[]) {
  const parent = visible.find((entry) => entry.id === channel.parentChannelId);
  return {
    parent,
    children: visible.filter((entry) => entry.parentChannelId === channel.id),
    siblings: parent ? visible.filter((entry) => entry.parentChannelId === parent.id && entry.id !== channel.id) : []
  };
}

export function streamNotice(event: EventRow) {
  const payload = event.payload as Record<string, unknown> | null;
  if (event.type === "channel.merged" && typeof payload?.sourceChannelId === "string" && typeof payload.summary === "string") {
    return { label: "Merged from", channelId: payload.sourceChannelId, summary: payload.summary };
  }
  if ((event.type === "channel.forked" || event.type === "channel.split") && typeof payload?.childChannelId === "string") {
    return { label: event.type === "channel.split" ? "Handed off to" : "Forked to", channelId: payload.childChannelId };
  }
  return null;
}

export function needsStreamRefresh(event: EventRow, known: Channel[]) {
  // A Slack thread has no parent-side handoff; its first inbound message is the signal.
  const linkedId = streamNotice(event)?.channelId ?? (slackMessage(event) ? event.channelId : null);
  return Boolean(linkedId && !known.some((entry) => entry.id === linkedId));
}

export type StreamAction =
  | { kind: "fork" | "split"; eventId?: string; context?: string }
  | { kind: "merge"; source: Channel; target?: Channel };

export async function createStream(channelId: string, kind: "fork" | "split", name: string, description: string, eventId?: string) {
  return apiJson<Channel>(`/api/channels/${encodeURIComponent(channelId)}/fork`, {
    method: "POST",
    headers: getApiHeaders(),
    body: JSON.stringify({ name: name.trim(), kind, description: description.trim() || undefined, eventId })
  });
}

export async function mergeStream(source: Channel, target: Channel, summary: string) {
  if (!canMergeStream(source, target) || !summary.trim()) {
    throw new Error("Choose a different writable destination and enter a summary.");
  }
  await apiFetch(`/api/channels/${encodeURIComponent(target.id)}/merge`, {
    method: "POST",
    headers: getApiHeaders(),
    body: JSON.stringify({ sourceChannelId: source.id, summary: summary.trim() })
  });
}
