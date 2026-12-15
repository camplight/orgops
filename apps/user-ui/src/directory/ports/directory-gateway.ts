import type { GatewayResult } from "../../shared/domain/gateway-result";
import type { Agent, Channel, Human, Team } from "../domain/types";

export type Directory = {
  readonly channels: ReadonlyArray<Channel>;
  readonly agents: ReadonlyArray<Agent>;
  readonly humans: ReadonlyArray<Human>;
  readonly teams: ReadonlyArray<Team>;
};

export type ClaimedShareLink = {
  readonly channelId: string;
};

export interface DirectoryGateway {
  loadDirectory(): Promise<GatewayResult<Directory>>;
  loadChannels(): Promise<GatewayResult<ReadonlyArray<Channel>>>;
  claimShareLink(token: string): Promise<GatewayResult<ClaimedShareLink>>;
}
