type ShowChannelOptions = {
  readonly channelId: string | null;
  readonly replace: boolean;
};

export interface LocationPort {
  linkedChannelId(): string | null;
  pendingShareToken(): string | null;
  showChannel(options: ShowChannelOptions): void;
  consumeShareToken(channelId: string | null): void;
  onNavigation(listener: () => void): () => void;
}
