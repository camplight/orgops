import { z } from "zod";
import { apiJson, getApiHeaders } from "../../api";
import { attempt } from "../../shared/adapters/attempt";
import type { Channel, Human, Team } from "../domain/types";
import type { Directory, DirectoryGateway } from "../ports/directory-gateway";

const ParticipantSchema = z.object({
  subscriberType: z.string(),
  subscriberId: z.string(),
});

const ShareSchema = z.object({
  viewerType: z.string(),
  viewerId: z.string(),
});

const VisibilitySchema = z.enum(["PUBLIC", "PRIVATE"]);

const ChannelSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullish(),
  kind: z.string().optional(),
  visibility: VisibilitySchema.optional(),
  ownerHumanId: z.string().nullish(),
  archivedAt: z.number().nullish(),
  participants: z.array(ParticipantSchema).optional(),
  shares: z.array(ShareSchema).optional(),
  canPost: z.boolean().optional(),
  canManage: z.boolean().optional(),
});

const AgentSchema = z.object({
  id: z.string().optional(),
  name: z.string(),
  description: z.string().nullish(),
  visibility: VisibilitySchema.optional(),
  ownerHumanId: z.string().nullish(),
  runtimeState: z.string().optional(),
  desiredState: z.string().optional(),
});

const TeamSchema = z.object({ id: z.string(), name: z.string() });

const HumanSchema = z.object({ username: z.string() });

const ClaimedShareLinkSchema = z.object({ channelId: z.string() });

type FetchParsedOptions<T> = {
  readonly path: string;
  readonly schema: z.ZodType<T, z.ZodTypeDef, unknown>;
  readonly init?: RequestInit;
};

const fetchParsed = async <T>({ path, schema, init }: FetchParsedOptions<T>): Promise<T> => {
  const parsed = schema.safeParse(await apiJson<unknown>(path, init));
  if (!parsed.success) throw new Error(`Unexpected response from ${path.split("?")[0]}`);
  return parsed.data;
};

const fetchChannels = (): Promise<ReadonlyArray<Channel>> =>
  fetchParsed({ path: "/api/channels?includeArchived=1", schema: z.array(ChannelSchema) });

const fetchHumans = (): Promise<ReadonlyArray<Human>> =>
  fetchParsed({ path: "/api/humans", schema: z.array(HumanSchema) }).catch(() => []);

const fetchTeams = (): Promise<ReadonlyArray<Team>> =>
  fetchParsed({ path: "/api/teams/me", schema: z.array(TeamSchema) }).catch(() => []);

const fetchDirectory = async (): Promise<Directory> => {
  const [channels, agents, humans, teams] = await Promise.all([
    fetchChannels(),
    fetchParsed({ path: "/api/agents", schema: z.array(AgentSchema) }),
    fetchHumans(),
    fetchTeams(),
  ]);
  return { channels, agents, humans, teams };
};

export const createHttpDirectoryGateway = (): DirectoryGateway => ({
  loadDirectory: () => attempt(fetchDirectory),
  loadChannels: () => attempt(fetchChannels),
  claimShareLink: (token) =>
    attempt(() =>
      fetchParsed({
        path: `/api/channel-share-links/${encodeURIComponent(token)}/claim`,
        schema: ClaimedShareLinkSchema,
        init: { method: "POST", headers: getApiHeaders() },
      })
    ),
});
