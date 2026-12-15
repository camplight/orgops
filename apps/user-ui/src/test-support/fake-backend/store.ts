import { HttpResponse } from "msw";
import type { Agent, Channel, EventRow, Team } from "../../types";
import type { FakeUser } from "../factories";

export type StoredFile = {
  readonly id: string;
  readonly originalName: string;
  readonly mime: string;
  readonly size: number;
};

export type BackendState = {
  readonly users: ReadonlyArray<FakeUser>;
  readonly signedInUsername: string | null;
  readonly channels: ReadonlyArray<Channel>;
  readonly agents: ReadonlyArray<Agent>;
  readonly humans: ReadonlyArray<{ readonly username: string }>;
  readonly teams: ReadonlyArray<Team>;
  readonly events: ReadonlyArray<EventRow>;
  readonly files: ReadonlyArray<StoredFile>;
  readonly shareLinks: Readonly<Record<string, string>>;
  readonly sensitiveTexts: Readonly<Record<string, string>>;
};

export type BackendStore = {
  readonly read: () => BackendState;
  readonly update: (change: (state: BackendState) => BackendState) => void;
  readonly nextId: (prefix: string) => string;
  readonly onEventCreated: (event: EventRow) => void;
};

type CreateStoreOptions = {
  readonly initial: BackendState;
  readonly onEventCreated: (event: EventRow) => void;
};

export const createStore = ({ initial, onEventCreated }: CreateStoreOptions): BackendStore => {
  const cell = { state: initial, sequence: 0 };
  return {
    read: () => cell.state,
    update: (change) => {
      cell.state = change(cell.state);
    },
    nextId: (prefix) => {
      cell.sequence += 1;
      return `${prefix}-${cell.sequence}`;
    },
    onEventCreated,
  };
};

export const errorResponse = (status: number, error: string) =>
  HttpResponse.json({ error }, { status });

export const signedInUser = (state: BackendState): FakeUser | undefined =>
  state.users.find((user) => user.username === state.signedInUsername);

export const readJsonBody = async (request: Request): Promise<Record<string, unknown>> => {
  const body: unknown = await request.json().catch(() => ({}));
  return typeof body === "object" && body !== null ? Object.fromEntries(Object.entries(body)) : {};
};

export const stringField = (body: Record<string, unknown>, key: string): string => {
  const value = body[key];
  return typeof value === "string" ? value : "";
};
