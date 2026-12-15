export type { Agent, Channel, ChannelParticipant, ChannelShare, Team } from "./directory";

export type EventRow = {
  id: string;
  type: string;
  source: string;
  createdAt?: number;
  deliverAt?: number;
  channelId?: string;
  payload?: unknown;
  status?: string;
  lastError?: string;
};

export type AuthMe = {
  id?: string | null;
  username?: string | null;
  mustChangePassword?: boolean;
};
