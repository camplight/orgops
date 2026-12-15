import type { Agent, AuthMe, Channel, EventRow, Team } from "../types";

const BASE_TIME = Date.UTC(2026, 0, 15, 9, 0, 0);

export const atMinute = (minute: number): number => BASE_TIME + minute * 60_000;

export type FakeUser = {
  readonly id: string;
  readonly username: string;
  readonly password: string;
  readonly mustChangePassword: boolean;
};

export const aUser = (overrides?: Partial<FakeUser>): FakeUser => ({
  id: "user-alice",
  username: "alice",
  password: "correct-horse",
  mustChangePassword: false,
  ...overrides,
});

export const aSession = (overrides?: Partial<AuthMe>): AuthMe => ({
  id: "user-alice",
  username: "alice",
  mustChangePassword: false,
  ...overrides,
});

export const aChannel = (overrides?: Partial<Channel>): Channel => ({
  id: "channel-general",
  name: "general",
  description: null,
  kind: "GROUP",
  visibility: "PUBLIC",
  ownerHumanId: null,
  archivedAt: null,
  participants: [{ subscriberType: "HUMAN", subscriberId: "alice" }],
  shares: [],
  canPost: true,
  canManage: true,
  ...overrides,
});

export const anAgent = (overrides?: Partial<Agent>): Agent => ({
  id: "agent-helper",
  name: "helper",
  description: "Answers questions",
  visibility: "PUBLIC",
  ownerHumanId: null,
  runtimeState: "RUNNING",
  desiredState: "RUNNING",
  ...overrides,
});

export const aTeam = (overrides?: Partial<Team>): Team => ({
  id: "team-core",
  name: "Core",
  ...overrides,
});

export const anEvent = (overrides?: Partial<EventRow>): EventRow => ({
  id: "event-1",
  type: "message.created",
  source: "human:alice",
  createdAt: atMinute(0),
  channelId: "channel-general",
  payload: {},
  status: "DELIVERED",
  ...overrides,
});

export const aMessageEvent = (
  overrides?: Partial<EventRow> & { readonly text?: string }
): EventRow => {
  const { text = "Hello there", ...eventOverrides } = overrides ?? {};
  return anEvent({ type: "message.created", payload: { text }, ...eventOverrides });
};

export const aTraceEvent = (overrides?: Partial<EventRow>): EventRow =>
  anEvent({
    id: "trace-1",
    type: "agent.turn.started",
    source: "agent:helper",
    payload: {},
    ...overrides,
  });
