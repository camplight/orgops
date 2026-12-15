type Brand<T, Name extends string> = T & { readonly __brand: Name };

export type ChannelId = Brand<string, "ChannelId">;
export type EventId = Brand<string, "EventId">;
export type AgentName = Brand<string, "AgentName">;
export type HumanId = Brand<string, "HumanId">;
