import { http, HttpResponse } from "msw";
import type { EventRow } from "../../types";
import {
  type BackendStore,
  errorResponse,
  readJsonBody,
  signedInUser,
  stringField,
} from "./store";

type EventQuery = {
  readonly channelId: string | null;
  readonly type: string | null;
  readonly typePrefix: string | null;
  readonly before: number | null;
  readonly limit: number;
  readonly newestFirst: boolean;
};

const DEFAULT_LIMIT = 100;

const readEventQuery = (url: URL): EventQuery => {
  const before = url.searchParams.get("before");
  return {
    channelId: url.searchParams.get("channelId"),
    type: url.searchParams.get("type"),
    typePrefix: url.searchParams.get("typePrefix"),
    before: before ? Number(before) : null,
    limit: Number(url.searchParams.get("limit") ?? DEFAULT_LIMIT),
    newestFirst: url.searchParams.get("order") === "desc",
  };
};

const matchesQuery = (query: EventQuery) => (event: EventRow) =>
  (query.channelId === null || event.channelId === query.channelId) &&
  (query.type === null || event.type === query.type) &&
  (query.typePrefix === null || event.type.startsWith(query.typePrefix)) &&
  (query.before === null || (event.createdAt ?? 0) < query.before);

const byCreatedAt = (newestFirst: boolean) => (left: EventRow, right: EventRow) => {
  const difference = (left.createdAt ?? 0) - (right.createdAt ?? 0);
  return newestFirst ? -difference : difference;
};

const selectEvents = (events: ReadonlyArray<EventRow>, query: EventQuery) =>
  events
    .filter(matchesQuery(query))
    .sort(byCreatedAt(query.newestFirst))
    .slice(0, query.limit);

export const eventHandlers = (store: BackendStore) => [
  http.get("/api/events", ({ request }) =>
    HttpResponse.json(selectEvents(store.read().events, readEventQuery(new URL(request.url))))
  ),

  http.post("/api/events", async ({ request }) => {
    const body = await readJsonBody(request);
    const event: EventRow = {
      id: store.nextId("event"),
      type: stringField(body, "type"),
      source: stringField(body, "source"),
      channelId: stringField(body, "channelId") || undefined,
      payload: body.payload,
      createdAt: Date.now(),
      status: "DELIVERED",
    };
    store.update((state) => ({ ...state, events: [...state.events, event] }));
    store.onEventCreated(event);
    return HttpResponse.json({ id: event.id }, { status: 201 });
  }),

  http.post("/api/events/:id/reveal-sensitive", async ({ params, request }) => {
    const state = store.read();
    const password = stringField(await readJsonBody(request), "password");
    if (!password) return errorResponse(400, "password is required");
    if (signedInUser(state)?.password !== password) return errorResponse(401, "Invalid credentials");
    const text = state.sensitiveTexts[String(params.id)];
    if (text === undefined) return errorResponse(404, "Not found");
    return HttpResponse.json({ text });
  }),
];
