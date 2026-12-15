import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { aChannel, aMessageEvent, atMinute, aUser } from "../test-support/factories";
import { fakeWebSockets } from "../test-support/fake-websocket";
import { renderApp } from "../test-support/render-app";
import { startFakeBackend } from "../test-support/server";

const general = aChannel({ id: "channel-general", name: "general" });
const random = aChannel({ id: "channel-random", name: "random" });

const signedInBackend = () =>
  startFakeBackend({
    users: [aUser({ username: "alice", password: "correct-horse" })],
    signedInUsername: "alice",
    channels: [general, random],
    events: [
      aMessageEvent({ id: "general-1", channelId: general.id, text: "Morning, general", createdAt: atMinute(1) }),
      aMessageEvent({ id: "random-1", channelId: random.id, text: "Lunch anyone?", createdAt: atMinute(2) }),
    ],
  });

const timeline = () => {
  const timelineElement = document.querySelector(".messages-panel");
  if (!(timelineElement instanceof HTMLElement)) throw new Error("timeline is not rendered");
  return within(timelineElement);
};

const subscribedSocket = async (topic: string) =>
  waitFor(() => {
    const socket = fakeWebSockets.open().find((candidate) => candidate.subscribedTopics().has(topic));
    expect(socket).toBeDefined();
    return socket;
  });

describe("whole app smoke", () => {
  it("signs a user in and shows their workspace", async () => {
    startFakeBackend({ users: [aUser({ username: "alice", password: "correct-horse" })], channels: [general] });
    const { user } = renderApp();

    await screen.findByRole("heading", { name: "Welcome back" });
    await user.clear(screen.getByLabelText("Username"));
    await user.type(screen.getByLabelText("Username"), "alice");
    await user.type(screen.getByLabelText("Password"), "correct-horse");
    await user.click(screen.getByRole("button", { name: "Continue" }));

    expect(await screen.findByRole("button", { name: "Sign out (alice)" })).toBeInTheDocument();
    expect(await screen.findByRole("heading", { level: 1, name: "# general" })).toBeInTheDocument();
  });

  it("opens a channel and shows only that channel's messages", async () => {
    signedInBackend();
    const { user } = renderApp();

    expect(await screen.findByText("Morning, general")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "# random" }));

    expect(await screen.findByText("Lunch anyone?")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "# random" })).toBeInTheDocument();
    expect(timeline().queryByText("Morning, general")).not.toBeInTheDocument();
  });

  it("sends a message and shows it once when it arrives over the WebSocket", async () => {
    const backend = signedInBackend();
    const { user } = renderApp();
    await screen.findByText("Morning, general");
    await subscribedSocket("channel:channel-general");

    await user.type(screen.getByPlaceholderText(/^Message # general/), "Hello from the test{Enter}");

    expect(await timeline().findByText("Hello from the test")).toBeInTheDocument();
    expect(timeline().getAllByText("Hello from the test")).toHaveLength(1);
    expect(backend.state().events.at(-1)).toMatchObject({
      type: "message.created",
      channelId: "channel-general",
      source: "human:alice",
      payload: { text: "Hello from the test" },
    });
    expect(screen.getByPlaceholderText(/^Message # general/)).toHaveValue("");
  });

  it("signs the user out, returns to the login screen and closes the WebSocket", async () => {
    signedInBackend();
    const { user } = renderApp();
    const socket = await subscribedSocket("channel:channel-general");

    await user.click(screen.getByRole("button", { name: "Sign out (alice)" }));

    expect(await screen.findByRole("heading", { name: "Welcome back" })).toBeInTheDocument();
    expect(socket?.readyState).toBe(WebSocket.CLOSED);
    expect(fakeWebSockets.open()).toHaveLength(0);
  });
});
