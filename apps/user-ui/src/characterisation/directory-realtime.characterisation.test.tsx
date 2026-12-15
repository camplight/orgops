import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { aChannel, aMessageEvent, atMinute, aUser } from "../test-support/factories";
import { broadcastEvent, fakeWebSockets } from "../test-support/fake-websocket";
import { renderApp } from "../test-support/render-app";
import { startFakeBackend } from "../test-support/server";

const general = aChannel({ id: "channel-general", name: "general" });
const random = aChannel({ id: "channel-random", name: "random" });

const signedInBackend = () =>
  startFakeBackend({
    users: [aUser({ username: "alice", password: "correct-horse" })],
    signedInUsername: "alice",
    channels: [general, random],
  });

const sidebar = () => {
  const element = document.querySelector(".sidebar");
  if (!(element instanceof HTMLElement)) throw new Error("sidebar is not rendered");
  return within(element);
};

const subscribedTo = (topic: string) =>
  waitFor(() => {
    const socket = fakeWebSockets.open().find((candidate) => candidate.subscribedTopics().has(topic));
    expect(socket).toBeDefined();
  });

describe("directory and realtime events", () => {
  it("shows an unread badge next to another visible channel when a message arrives there", async () => {
    signedInBackend();
    renderApp();
    await screen.findByRole("heading", { level: 1, name: "# general" });
    await subscribedTo("channel:channel-random");

    broadcastEvent(aMessageEvent({ id: "random-1", channelId: random.id, text: "Lunch?", createdAt: Date.now() + 60_000 }));

    expect(await sidebar().findByRole("button", { name: "# random1" })).toBeInTheDocument();
  });

  it("counts every new message in the other channel", async () => {
    signedInBackend();
    renderApp();
    await screen.findByRole("heading", { level: 1, name: "# general" });
    await subscribedTo("channel:channel-random");

    broadcastEvent(aMessageEvent({ id: "random-1", channelId: random.id, createdAt: Date.now() + 60_000 }));
    broadcastEvent(aMessageEvent({ id: "random-2", channelId: random.id, createdAt: Date.now() + 120_000 }));

    expect(await sidebar().findByRole("button", { name: "# random2" })).toBeInTheDocument();
  });

  it("shows no badge for a message in the channel that is open", async () => {
    signedInBackend();
    renderApp();
    await screen.findByRole("heading", { level: 1, name: "# general" });
    await subscribedTo("channel:channel-general");

    broadcastEvent(aMessageEvent({ id: "general-1", channelId: general.id, text: "Morning", createdAt: atMinute(5) }));

    expect(await screen.findByText("Morning")).toBeInTheDocument();
    expect(sidebar().getByRole("button", { name: "# general" })).toBeInTheDocument();
  });
});
