import { http } from "msw";
import { setupServer } from "msw/node";
import { aUser } from "./factories";
import { authHandlers } from "./fake-backend/auth-handlers";
import { channelHandlers } from "./fake-backend/channel-handlers";
import { eventHandlers } from "./fake-backend/event-handlers";
import { fileHandlers } from "./fake-backend/file-handlers";
import { type BackendState, createStore, errorResponse } from "./fake-backend/store";
import { broadcastEvent } from "./fake-websocket";

export const server = setupServer();

export type { BackendState } from "./fake-backend/store";

type HttpMethod = "get" | "post" | "patch" | "delete";

type FailRequestOptions = {
  readonly method: HttpMethod;
  readonly path: string;
  readonly status: number;
  readonly error: string;
};

export type FakeBackend = {
  readonly state: () => BackendState;
  readonly failRequest: (options: FailRequestOptions) => void;
};

const emptyState = (): BackendState => ({
  users: [aUser()],
  signedInUsername: null,
  channels: [],
  agents: [],
  humans: [],
  teams: [],
  events: [],
  files: [],
  shareLinks: {},
  sensitiveTexts: {},
});

export const startFakeBackend = (fixture?: Partial<BackendState>): FakeBackend => {
  const store = createStore({
    initial: { ...emptyState(), ...fixture },
    onEventCreated: broadcastEvent,
  });
  server.use(
    ...authHandlers(store),
    ...channelHandlers(store),
    ...eventHandlers(store),
    ...fileHandlers(store)
  );
  return {
    state: store.read,
    failRequest: ({ method, path, status, error }) =>
      server.use(http[method](path, () => errorResponse(status, error))),
  };
};
