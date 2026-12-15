import { http, HttpResponse } from "msw";
import type { Channel } from "../../types";
import {
  type BackendState,
  type BackendStore,
  errorResponse,
  readJsonBody,
  signedInUser,
  stringField,
} from "./store";

type ChannelChange = (channel: Channel) => Channel;

const changeChannel = (options: {
  readonly store: BackendStore;
  readonly channelId: string;
  readonly change: ChannelChange;
}) =>
  options.store.update((state) => ({
    ...state,
    channels: state.channels.map((channel) =>
      channel.id === options.channelId ? options.change(channel) : channel
    ),
  }));

const channelExists = (state: BackendState, channelId: string) =>
  state.channels.some((channel) => channel.id === channelId);

const addChannel = (store: BackendStore, channel: Channel) =>
  store.update((state) => ({ ...state, channels: [...state.channels, channel] }));

const channelIdParam = (params: Record<string, string | ReadonlyArray<string> | undefined>) =>
  String(params.id ?? "");

const directoryHandlers = (store: BackendStore) => [
  http.get("/api/channels", () => HttpResponse.json(store.read().channels)),
  http.get("/api/agents", () => HttpResponse.json(store.read().agents)),
  http.get("/api/humans", () => HttpResponse.json(store.read().humans)),
  http.get("/api/teams/me", () => HttpResponse.json(store.read().teams)),
  http.post("/api/channel-share-links/:token/claim", ({ params }) => {
    const state = store.read();
    const channelId = state.shareLinks[String(params.token)];
    const user = signedInUser(state);
    if (!channelId || !user) return errorResponse(404, "Share link not found or expired");
    changeChannel({
      store,
      channelId,
      change: (channel) => ({
        ...channel,
        shares: [...(channel.shares ?? []), { viewerType: "HUMAN", viewerId: user.username }],
      }),
    });
    return HttpResponse.json({ ok: true, channelId });
  }),
];

const creationHandlers = (store: BackendStore) => [
  http.post("/api/channels", async ({ request }) => {
    const body = await readJsonBody(request);
    const id = store.nextId("channel");
    addChannel(store, {
      id,
      name: stringField(body, "name"),
      description: stringField(body, "description") || null,
      kind: "GROUP",
      visibility: stringField(body, "visibility") === "PUBLIC" ? "PUBLIC" : "PRIVATE",
      ownerHumanId: signedInUser(store.read())?.id ?? null,
      archivedAt: null,
      participants: [],
      shares: [],
      canPost: true,
      canManage: true,
    });
    return HttpResponse.json({ id });
  }),
  http.post("/api/channels/direct/human-agent", async ({ request }) => {
    const agentName = stringField(await readJsonBody(request), "agentName");
    const username = signedInUser(store.read())?.username ?? "";
    const id = store.nextId("direct");
    addChannel(store, {
      id,
      name: `${username}-${agentName}`,
      kind: "HUMAN_AGENT_DM",
      visibility: "PRIVATE",
      archivedAt: null,
      participants: [
        { subscriberType: "HUMAN", subscriberId: username },
        { subscriberType: "AGENT", subscriberId: agentName },
      ],
      shares: [],
      canPost: true,
      canManage: true,
    });
    return HttpResponse.json({ id });
  }),
];

const settingsHandlers = (store: BackendStore) => [
  http.patch("/api/channels/:id", async ({ params, request }) => {
    const visibility = stringField(await readJsonBody(request), "visibility");
    changeChannel({
      store,
      channelId: channelIdParam(params),
      change: (channel) => ({ ...channel, visibility: visibility === "PUBLIC" ? "PUBLIC" : "PRIVATE" }),
    });
    return HttpResponse.json({ ok: true });
  }),
  http.delete("/api/channels/:id", ({ params }) => {
    const channelId = channelIdParam(params);
    if (!channelExists(store.read(), channelId)) return errorResponse(404, "Channel not found");
    store.update((state) => ({
      ...state,
      channels: state.channels.filter((channel) => channel.id !== channelId),
    }));
    return HttpResponse.json({ ok: true });
  }),
  http.post("/api/channels/:id/archive", ({ params }) => {
    changeChannel({ store, channelId: channelIdParam(params), change: (channel) => ({ ...channel, archivedAt: Date.now() }) });
    return HttpResponse.json({ ok: true });
  }),
  http.post("/api/channels/:id/unarchive", ({ params }) => {
    changeChannel({ store, channelId: channelIdParam(params), change: (channel) => ({ ...channel, archivedAt: null }) });
    return HttpResponse.json({ ok: true });
  }),
  http.post("/api/channels/:id/share-link", ({ params }) => {
    const channelId = channelIdParam(params);
    const token = store.nextId("share-token");
    store.update((state) => ({ ...state, shareLinks: { ...state.shareLinks, [token]: channelId } }));
    return HttpResponse.json({ token, channelId });
  }),
];

const membershipHandlers = (store: BackendStore) => [
  http.post("/api/channels/:id/subscribe", async ({ params, request }) => {
    const body = await readJsonBody(request);
    const participant = { subscriberType: stringField(body, "subscriberType"), subscriberId: stringField(body, "subscriberId") };
    changeChannel({
      store,
      channelId: channelIdParam(params),
      change: (channel) => ({ ...channel, participants: [...(channel.participants ?? []), participant] }),
    });
    return HttpResponse.json({ ok: true });
  }),
  http.post("/api/channels/:id/unsubscribe", async ({ params, request }) => {
    const subscriberId = stringField(await readJsonBody(request), "subscriberId");
    changeChannel({
      store,
      channelId: channelIdParam(params),
      change: (channel) => ({
        ...channel,
        participants: (channel.participants ?? []).filter((participant) => participant.subscriberId !== subscriberId),
      }),
    });
    return HttpResponse.json({ ok: true });
  }),
  http.post("/api/channels/:id/share", async ({ params, request }) => {
    const body = await readJsonBody(request);
    const share = { viewerType: stringField(body, "viewerType"), viewerId: stringField(body, "viewerId") };
    changeChannel({
      store,
      channelId: channelIdParam(params),
      change: (channel) => ({ ...channel, shares: [...(channel.shares ?? []), share] }),
    });
    return HttpResponse.json({ ok: true });
  }),
  http.post("/api/channels/:id/unshare", async ({ params, request }) => {
    const viewerId = stringField(await readJsonBody(request), "viewerId");
    changeChannel({
      store,
      channelId: channelIdParam(params),
      change: (channel) => ({
        ...channel,
        shares: (channel.shares ?? []).filter((share) => share.viewerId !== viewerId),
      }),
    });
    return HttpResponse.json({ ok: true });
  }),
];

export const channelHandlers = (store: BackendStore) => [
  ...directoryHandlers(store),
  ...creationHandlers(store),
  ...settingsHandlers(store),
  ...membershipHandlers(store),
];
