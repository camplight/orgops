export type ChannelParticipant = {
  readonly subscriberType: string;
  readonly subscriberId: string;
};

export type ChannelShare = {
  readonly viewerType: string;
  readonly viewerId: string;
};

export type Channel = {
  readonly id: string;
  readonly name: string;
  readonly description?: string | null;
  readonly kind?: string;
  readonly visibility?: "PUBLIC" | "PRIVATE";
  readonly ownerHumanId?: string | null;
  readonly archivedAt?: number | null;
  readonly participants?: ReadonlyArray<ChannelParticipant>;
  readonly shares?: ReadonlyArray<ChannelShare>;
  readonly canPost?: boolean;
  readonly canManage?: boolean;
};

export type Agent = {
  readonly id?: string;
  readonly name: string;
  readonly description?: string | null;
  readonly visibility?: "PUBLIC" | "PRIVATE";
  readonly ownerHumanId?: string | null;
  readonly runtimeState?: string;
  readonly desiredState?: string;
};

export type Team = {
  readonly id: string;
  readonly name: string;
};

export type Human = {
  readonly username: string;
};

export type DirectoryViewer = {
  readonly id: string | null;
  readonly username: string;
  readonly teamIds: ReadonlySet<string>;
};
