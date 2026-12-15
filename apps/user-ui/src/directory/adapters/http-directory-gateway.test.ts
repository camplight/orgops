import { http, HttpResponse, type JsonBodyType } from "msw";
import { describe, expect, it } from "vitest";
import { aChannel, anAgent, aTeam } from "../../test-support/factories";
import { server } from "../../test-support/server";
import { createHttpDirectoryGateway } from "./http-directory-gateway";

type DirectoryResponses = {
  readonly channels?: JsonBodyType;
  readonly agents?: JsonBodyType;
  readonly humans?: JsonBodyType;
  readonly teams?: JsonBodyType;
};

const respondWith = ({
  channels = [aChannel()],
  agents = [anAgent()],
  humans = [{ username: "alice" }],
  teams = [aTeam()],
}: DirectoryResponses) =>
  server.use(
    http.get("/api/channels", () => HttpResponse.json(channels)),
    http.get("/api/agents", () => HttpResponse.json(agents)),
    http.get("/api/humans", () => HttpResponse.json(humans)),
    http.get("/api/teams/me", () => HttpResponse.json(teams))
  );

describe("HTTP directory gateway", () => {
  it("loads channels, agents, humans and teams together", async () => {
    respondWith({});

    const result = await createHttpDirectoryGateway().loadDirectory();

    expect(result.success && result.data.channels.map((channel) => channel.name)).toEqual(["general"]);
    expect(result.success && result.data.agents.map((agent) => agent.name)).toEqual(["helper"]);
    expect(result.success && result.data.humans).toEqual([{ username: "alice" }]);
    expect(result.success && result.data.teams.map((team) => team.id)).toEqual(["team-core"]);
  });

  it("rejects channels whose participants are not a list", async () => {
    respondWith({ channels: [{ id: "channel-1", name: "general", participants: "alice" }] });

    const result = await createHttpDirectoryGateway().loadDirectory();

    expect(result.success).toBe(false);
  });

  it("rejects a channel without a name", async () => {
    respondWith({ channels: [{ id: "channel-1" }] });

    const result = await createHttpDirectoryGateway().loadChannels();

    expect(result.success).toBe(false);
  });

  it("rejects a channel with an unknown visibility", async () => {
    respondWith({ channels: [{ id: "channel-1", name: "general", visibility: "TEAM" }] });

    const result = await createHttpDirectoryGateway().loadChannels();

    expect(result.success).toBe(false);
  });

  it("rejects agents that are not a list", async () => {
    respondWith({ agents: { name: "helper" } });

    const result = await createHttpDirectoryGateway().loadDirectory();

    expect(result.success).toBe(false);
  });

  it("falls back to no humans when the humans response is malformed", async () => {
    respondWith({ humans: [{ name: "alice" }] });

    const result = await createHttpDirectoryGateway().loadDirectory();

    expect(result.success && result.data.humans).toEqual([]);
  });

  it("falls back to no teams when the teams response is malformed", async () => {
    respondWith({ teams: "none" });

    const result = await createHttpDirectoryGateway().loadDirectory();

    expect(result.success && result.data.teams).toEqual([]);
  });

  it("rejects a share-link claim without a channel id", async () => {
    server.use(http.post("/api/channel-share-links/token-1/claim", () => HttpResponse.json({ ok: true })));

    const result = await createHttpDirectoryGateway().claimShareLink("token-1");

    expect(result.success).toBe(false);
  });

  it("returns the claimed channel id", async () => {
    server.use(
      http.post("/api/channel-share-links/token-1/claim", () => HttpResponse.json({ ok: true, channelId: "channel-9" }))
    );

    const result = await createHttpDirectoryGateway().claimShareLink("token-1");

    expect(result).toEqual({ success: true, data: { channelId: "channel-9" } });
  });
});
