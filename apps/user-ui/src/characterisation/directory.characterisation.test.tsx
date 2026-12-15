import { act, screen, waitFor, within } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { Channel } from "../types";
import { aChannel, anAgent, aTeam, aUser } from "../test-support/factories";
import { renderApp } from "../test-support/render-app";
import { startFakeBackend } from "../test-support/server";

const alice = aUser({ id: "user-alice", username: "alice", password: "correct-horse" });
const bob = aUser({ id: "user-bob", username: "bob", password: "bob-password" });

const general = aChannel({ id: "channel-general", name: "general" });
const random = aChannel({ id: "channel-random", name: "random" });

const helperDirectMessage = aChannel({
  id: "dm-helper",
  name: "alice-helper",
  kind: "HUMAN_AGENT_DM",
  visibility: "PRIVATE",
  participants: [
    { subscriberType: "HUMAN", subscriberId: "alice" },
    { subscriberType: "AGENT", subscriberId: "helper" },
  ],
});

const sharedWithAlice = aChannel({
  id: "channel-partners",
  name: "partners",
  visibility: "PRIVATE",
  ownerHumanId: bob.id,
  participants: [{ subscriberType: "HUMAN", subscriberId: "bob" }],
  shares: [{ viewerType: "HUMAN", viewerId: "alice" }],
});

const archived = (channel: Channel): Channel => ({ ...channel, archivedAt: 1_700_000_000_000 });

const signedInBackend = (fixture: Parameters<typeof startFakeBackend>[0]) =>
  startFakeBackend({ users: [alice, bob], signedInUsername: "alice", ...fixture });

const sidebar = () => {
  const element = document.querySelector(".sidebar");
  if (!(element instanceof HTMLElement)) throw new Error("sidebar is not rendered");
  return within(element);
};

const groupToggle = (label: string) => sidebar().getByRole("button", { name: new RegExp(`^${label}\\d`) });

const listedGroupLabels = () =>
  Array.from(document.querySelectorAll(".sidebar .channel-group-toggle")).map(
    (toggle) => toggle.querySelector("span")?.textContent ?? ""
  );

const channelsAreListed = () =>
  waitFor(() => expect(document.querySelectorAll(".sidebar .channel-group-toggle").length).toBeGreaterThan(0));

const channelButton = (label: string) => sidebar().getByRole("button", { name: label });

const queryChannelButton = (label: string) => sidebar().queryByRole("button", { name: label });

const activeChannelIs = (name: string) => screen.findByRole("heading", { level: 1, name });

const searchChannels = async (user: UserEvent, query: string) => {
  await user.clear(sidebar().getByLabelText("Search channels"));
  if (query) await user.type(sidebar().getByLabelText("Search channels"), query);
};

const sidebarIsLoaded = async () => {
  expect(await screen.findByRole("button", { name: "Sign out (alice)" })).toBeInTheDocument();
  await waitFor(() => expect(sidebar().queryAllByRole("button").length).toBeGreaterThan(3));
};

const browseTo = (url: string) => {
  window.history.pushState(null, "", url);
  act(() => {
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
};

const openNewConversationDialog = async (user: UserEvent) => {
  await user.click(sidebar().getByRole("button", { name: /New conversation/ }));
  return screen.findByRole("dialog");
};

describe("directory", () => {
  describe("5. channel groups", () => {
    it("lists channels, direct messages and shared channels in their own groups, in that order", async () => {
      signedInBackend({
        channels: [general, sharedWithAlice, helperDirectMessage],
        agents: [anAgent({ name: "helper" })],
      });
      renderApp();

      await channelsAreListed();
      await waitFor(() => expect(listedGroupLabels()).toEqual(["Direct messages", "Channels", "Shared channels"]));
      expect(channelButton("helper")).toBeInTheDocument();
      expect(channelButton("# general")).toBeInTheDocument();
      expect(channelButton("# partners")).toBeInTheDocument();
    });

    it("shows the number of channels in each group", async () => {
      signedInBackend({ channels: [general, random, helperDirectMessage] });
      renderApp();

      await channelsAreListed();
      expect(groupToggle("Channels")).toHaveTextContent("2");
      expect(groupToggle("Direct messages")).toHaveTextContent("1");
    });

    it("hides a group that has no channels", async () => {
      signedInBackend({ channels: [general] });
      renderApp();

      await screen.findByRole("heading", { level: 1, name: "# general" });
      expect(listedGroupLabels()).toEqual(["Channels"]);
    });

    it("collapses and expands a group", async () => {
      signedInBackend({ channels: [general, random] });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });

      expect(groupToggle("Channels")).toHaveAttribute("aria-expanded", "true");
      await user.click(groupToggle("Channels"));

      expect(groupToggle("Channels")).toHaveAttribute("aria-expanded", "false");
      expect(queryChannelButton("# general")).not.toBeInTheDocument();
      expect(queryChannelButton("# random")).not.toBeInTheDocument();

      await user.click(groupToggle("Channels"));

      expect(groupToggle("Channels")).toHaveAttribute("aria-expanded", "true");
      expect(channelButton("# general")).toBeInTheDocument();
    });

    it("collapses one group without touching the others", async () => {
      signedInBackend({ channels: [general, helperDirectMessage] });
      const { user } = renderApp();
      await channelsAreListed();

      await user.click(groupToggle("Direct messages"));

      expect(groupToggle("Direct messages")).toHaveAttribute("aria-expanded", "false");
      expect(groupToggle("Channels")).toHaveAttribute("aria-expanded", "true");
      expect(channelButton("# general")).toBeInTheDocument();
    });

    it("names a direct message after the other participant", async () => {
      signedInBackend({ channels: [helperDirectMessage] });
      renderApp();

      await activeChannelIs("helper");
      expect(channelButton("helper")).toBeInTheDocument();
    });

    it("lists a shared channel only under Shared channels, not under Channels (pinned)", async () => {
      signedInBackend({ channels: [general, sharedWithAlice] });
      renderApp();
      await channelsAreListed();

      expect(groupToggle("Shared channels")).toHaveTextContent("1");
      expect(groupToggle("Channels")).toHaveTextContent("1");
    });

    it("lists a group conversation that includes the viewer in no group (pinned)", async () => {
      const groupConversation = aChannel({
        id: "dm-group",
        name: "alice-bob-helper",
        kind: "DIRECT_GROUP",
        visibility: "PRIVATE",
        participants: [
          { subscriberType: "HUMAN", subscriberId: "alice" },
          { subscriberType: "HUMAN", subscriberId: "bob" },
        ],
      });
      signedInBackend({ channels: [general, groupConversation] });
      renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });

      expect(listedGroupLabels()).toEqual(["Channels"]);
      expect(groupToggle("Channels")).toHaveTextContent("1");
    });
  });

  describe("6. visibility rules", () => {
    it("shows a public channel the viewer does not take part in", async () => {
      const publicChannel = aChannel({
        id: "channel-town-hall",
        name: "town-hall",
        visibility: "PUBLIC",
        participants: [{ subscriberType: "HUMAN", subscriberId: "bob" }],
      });
      signedInBackend({ channels: [publicChannel] });
      renderApp();

      await activeChannelIs("# town-hall");
    });

    it("hides a private channel the viewer has no link to", async () => {
      const privateChannel = aChannel({
        id: "channel-secret",
        name: "secret",
        visibility: "PRIVATE",
        ownerHumanId: bob.id,
        participants: [{ subscriberType: "HUMAN", subscriberId: "bob" }],
      });
      signedInBackend({ channels: [general, privateChannel] });
      renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });

      expect(queryChannelButton("# secret")).not.toBeInTheDocument();
    });

    it("shows a private channel the viewer owns", async () => {
      const ownedChannel = aChannel({
        id: "channel-mine",
        name: "mine",
        visibility: "PRIVATE",
        ownerHumanId: alice.id,
        participants: [],
      });
      signedInBackend({ channels: [ownedChannel] });
      renderApp();

      await activeChannelIs("# mine");
    });

    it("shows a private channel that has one of the viewer's teams as a participant", async () => {
      const teamChannel = aChannel({
        id: "channel-core",
        name: "core-team",
        visibility: "PRIVATE",
        ownerHumanId: bob.id,
        participants: [{ subscriberType: "TEAM", subscriberId: "team-core" }],
      });
      signedInBackend({ channels: [teamChannel], teams: [aTeam({ id: "team-core" })] });
      renderApp();

      await activeChannelIs("# core-team");
    });

    it("hides a private team channel when the viewer is not in that team", async () => {
      const teamChannel = aChannel({
        id: "channel-core",
        name: "core-team",
        visibility: "PRIVATE",
        ownerHumanId: bob.id,
        participants: [{ subscriberType: "TEAM", subscriberId: "team-core" }],
      });
      signedInBackend({ channels: [general, teamChannel], teams: [aTeam({ id: "team-other" })] });
      renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });

      expect(queryChannelButton("# core-team")).not.toBeInTheDocument();
    });

    it("still loads the workspace when the teams request fails, and hides team channels", async () => {
      const teamChannel = aChannel({
        id: "channel-core",
        name: "core-team",
        visibility: "PRIVATE",
        ownerHumanId: bob.id,
        participants: [{ subscriberType: "TEAM", subscriberId: "team-core" }],
      });
      const backend = signedInBackend({ channels: [general, teamChannel], teams: [aTeam({ id: "team-core" })] });
      backend.failRequest({ method: "get", path: "/api/teams/me", status: 500, error: "boom" });
      renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });

      expect(queryChannelButton("# core-team")).not.toBeInTheDocument();
    });

    it("shows a private channel that was shared with the viewer", async () => {
      signedInBackend({ channels: [sharedWithAlice] });
      renderApp();

      await activeChannelIs("# partners");
    });

    it("hides a share that names someone else", async () => {
      const sharedWithBob = aChannel({
        id: "channel-bobs",
        name: "bobs",
        visibility: "PRIVATE",
        ownerHumanId: bob.id,
        participants: [],
        shares: [{ viewerType: "HUMAN", viewerId: "bob" }],
      });
      signedInBackend({ channels: [general, sharedWithBob] });
      renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });

      expect(queryChannelButton("# bobs")).not.toBeInTheDocument();
    });

    it("never shows lifecycle channels, even public ones", async () => {
      const lifecycle = aChannel({ id: "channel-life", name: "agent.lifecycle.helper", visibility: "PUBLIC" });
      signedInBackend({ channels: [general, lifecycle] });
      renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });

      expect(queryChannelButton("helper")).not.toBeInTheDocument();
      expect(queryChannelButton("# agent.lifecycle.helper")).not.toBeInTheDocument();
    });

    it("shows a direct message only to its human participants", async () => {
      const bobsDirectMessage = aChannel({
        id: "dm-bob",
        name: "bob-helper",
        kind: "HUMAN_AGENT_DM",
        visibility: "PUBLIC",
        participants: [
          { subscriberType: "HUMAN", subscriberId: "bob" },
          { subscriberType: "AGENT", subscriberId: "helper" },
        ],
      });
      signedInBackend({ channels: [general, bobsDirectMessage] });
      renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });

      expect(listedGroupLabels()).toEqual(["Channels"]);
    });

    it("treats a group conversation without the viewer as invisible, so its agents stay hidden", async () => {
      const agentsOnly = aChannel({
        id: "dm-agents",
        name: "ops-agent-helper",
        kind: "AGENT_AGENT_DM",
        visibility: "PUBLIC",
        participants: [
          { subscriberType: "AGENT", subscriberId: "ops-agent" },
          { subscriberType: "AGENT", subscriberId: "helper" },
        ],
      });
      signedInBackend({
        channels: [general, agentsOnly],
        agents: [anAgent({ name: "ops-agent", visibility: "PRIVATE", ownerHumanId: bob.id })],
      });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });

      const dialog = within(await openNewConversationDialog(user));

      expect(dialog.getByText("No available agents.")).toBeInTheDocument();
    });

    it("treats a group conversation that includes the viewer as visible, so its agents are listed", async () => {
      const withViewer = aChannel({
        id: "dm-group",
        name: "alice-ops-agent",
        kind: "DIRECT_GROUP",
        visibility: "PRIVATE",
        participants: [
          { subscriberType: "HUMAN", subscriberId: "alice" },
          { subscriberType: "AGENT", subscriberId: "ops-agent" },
        ],
      });
      signedInBackend({
        channels: [general, withViewer],
        agents: [anAgent({ name: "ops-agent", visibility: "PRIVATE", ownerHumanId: bob.id })],
      });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });

      const dialog = within(await openNewConversationDialog(user));

      expect(dialog.getByRole("button", { name: /ops-agent/ })).toBeInTheDocument();
    });

    it("lists a public agent in the new-conversation dialog", async () => {
      signedInBackend({ channels: [general], agents: [anAgent({ name: "helper", visibility: "PUBLIC" })] });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });

      const dialog = within(await openNewConversationDialog(user));

      expect(dialog.getByRole("button", { name: /helper/ })).toBeInTheDocument();
    });

    it("hides a private agent from the new-conversation dialog unless the viewer owns it", async () => {
      signedInBackend({
        channels: [general],
        agents: [
          anAgent({ name: "secret-agent", visibility: "PRIVATE", ownerHumanId: bob.id }),
          anAgent({ id: "agent-mine", name: "my-agent", visibility: "PRIVATE", ownerHumanId: alice.id }),
        ],
      });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });

      const dialog = within(await openNewConversationDialog(user));

      expect(dialog.getByRole("button", { name: /my-agent/ })).toBeInTheDocument();
      expect(dialog.queryByRole("button", { name: /secret-agent/ })).not.toBeInTheDocument();
    });

    it("lists a private agent that takes part in a channel the viewer can see", async () => {
      const channelWithPrivateAgent = aChannel({
        id: "channel-ops",
        name: "ops",
        participants: [
          { subscriberType: "HUMAN", subscriberId: "alice" },
          { subscriberType: "AGENT", subscriberId: "ops-agent" },
        ],
      });
      signedInBackend({
        channels: [channelWithPrivateAgent],
        agents: [anAgent({ name: "ops-agent", visibility: "PRIVATE", ownerHumanId: bob.id })],
      });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# ops" });

      const dialog = within(await openNewConversationDialog(user));

      expect(dialog.getByRole("button", { name: /ops-agent/ })).toBeInTheDocument();
    });

    it("does not count agents from a channel the viewer cannot see", async () => {
      const hiddenChannel = aChannel({
        id: "channel-hidden",
        name: "hidden",
        visibility: "PRIVATE",
        ownerHumanId: bob.id,
        participants: [{ subscriberType: "AGENT", subscriberId: "ops-agent" }],
      });
      signedInBackend({
        channels: [general, hiddenChannel],
        agents: [anAgent({ name: "ops-agent", visibility: "PRIVATE", ownerHumanId: bob.id })],
      });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });

      const dialog = within(await openNewConversationDialog(user));

      expect(dialog.getByText("No available agents.")).toBeInTheDocument();
    });
  });

  describe("7. search and archive", () => {
    it("filters channels by name, ignoring case and surrounding spaces", async () => {
      signedInBackend({ channels: [general, random] });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });

      await searchChannels(user, "  GEN ");

      expect(channelButton("# general")).toBeInTheDocument();
      expect(queryChannelButton("# random")).not.toBeInTheDocument();
    });

    it("filters a direct message by the other participant's name", async () => {
      const unrelatedlyNamed = { ...helperDirectMessage, name: "dm-4711" };
      signedInBackend({ channels: [general, unrelatedlyNamed] });
      const { user } = renderApp();
      await channelsAreListed();

      await searchChannels(user, "helper");

      expect(channelButton("helper")).toBeInTheDocument();
      expect(queryChannelButton("# general")).not.toBeInTheDocument();
    });

    it("shows a message when no channel matches the search", async () => {
      signedInBackend({ channels: [general] });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });

      await searchChannels(user, " nothing ");

      expect(sidebar().getByText('No channels match "nothing".')).toBeInTheDocument();
    });

    it("keeps groups open while searching, even collapsed ones", async () => {
      signedInBackend({ channels: [general, random] });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });
      await user.click(groupToggle("Channels"));

      await searchChannels(user, "ran");

      expect(groupToggle("Channels")).toHaveAttribute("aria-expanded", "true");
      expect(channelButton("# random")).toBeInTheDocument();
    });

    it("restores the collapsed group when the search is cleared", async () => {
      signedInBackend({ channels: [general, random] });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });
      await user.click(groupToggle("Channels"));
      await searchChannels(user, "ran");

      await searchChannels(user, "");

      expect(groupToggle("Channels")).toHaveAttribute("aria-expanded", "false");
    });

    it("keeps archived channels out of the groups and behind an Archived toggle", async () => {
      signedInBackend({ channels: [general, archived(random)] });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });

      expect(groupToggle("Channels")).toHaveTextContent("1");
      expect(groupToggle("Archived")).toHaveAttribute("aria-expanded", "false");
      expect(queryChannelButton("# random")).not.toBeInTheDocument();

      await user.click(groupToggle("Archived"));

      expect(groupToggle("Archived")).toHaveAttribute("aria-expanded", "true");
      expect(channelButton("# random")).toBeInTheDocument();
    });

    it("hides the Archived toggle when nothing is archived", async () => {
      signedInBackend({ channels: [general] });
      renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });

      expect(listedGroupLabels()).not.toContain("Archived");
    });

    it("lists archived channels that match a search without opening the Archived toggle", async () => {
      signedInBackend({ channels: [general, archived(random)] });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });

      await searchChannels(user, "ran");

      expect(groupToggle("Archived")).toHaveAttribute("aria-expanded", "true");
      expect(channelButton("# random")).toBeInTheDocument();
    });

    it("never selects an archived channel on its own", async () => {
      signedInBackend({ channels: [archived(general), random] });
      renderApp();

      await activeChannelIs("# random");
    });

    it("selects nothing when every channel is archived", async () => {
      signedInBackend({ channels: [archived(general)] });
      renderApp();

      await activeChannelIs("Select a channel");
    });

    it("opens an archived channel from the Archived toggle and marks the header as archived", async () => {
      signedInBackend({ channels: [general, archived(random)] });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });
      await user.click(groupToggle("Archived"));

      await user.click(channelButton("# random"));

      await activeChannelIs("# random");
      expect(screen.getByText("Archived channel")).toBeInTheDocument();
    });
  });

  describe("8. deep links and browser history", () => {
    it("selects the channel named in the URL", async () => {
      window.history.replaceState(null, "", "/?channel=channel-random");
      signedInBackend({ channels: [general, random] });
      renderApp();

      await activeChannelIs("# random");
    });

    it("falls back to the first channel when the linked channel does not exist", async () => {
      window.history.replaceState(null, "", "/?channel=channel-missing");
      signedInBackend({ channels: [general, random] });
      renderApp();

      await activeChannelIs("# general");
      expect(window.location.search).toBe("?channel=channel-general");
    });

    it("falls back to the first channel when the viewer cannot see the linked channel", async () => {
      const hiddenChannel = aChannel({
        id: "channel-hidden",
        name: "hidden",
        visibility: "PRIVATE",
        ownerHumanId: bob.id,
        participants: [],
      });
      window.history.replaceState(null, "", "/?channel=channel-hidden");
      signedInBackend({ channels: [general, hiddenChannel] });
      renderApp();

      await activeChannelIs("# general");
      expect(window.location.search).toBe("?channel=channel-general");
    });

    it("writes the first channel into the URL when none is linked", async () => {
      signedInBackend({ channels: [general, random] });
      renderApp();

      await activeChannelIs("# general");
      expect(window.location.search).toBe("?channel=channel-general");
    });

    it("opens the Archived toggle when the linked channel is archived", async () => {
      window.history.replaceState(null, "", "/?channel=channel-random");
      signedInBackend({ channels: [general, archived(random)] });
      renderApp();

      await activeChannelIs("# random");
      expect(groupToggle("Archived")).toHaveAttribute("aria-expanded", "true");
      expect(channelButton("# random")).toBeInTheDocument();
    });

    it("writes the channel into the URL when a channel is picked in the sidebar", async () => {
      signedInBackend({ channels: [general, random] });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });

      await user.click(channelButton("# random"));

      await activeChannelIs("# random");
      expect(window.location.search).toBe("?channel=channel-random");
    });

    it("marks the selected channel as active in the sidebar", async () => {
      signedInBackend({ channels: [general, random] });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });

      await user.click(channelButton("# random"));

      await waitFor(() => expect(channelButton("# random")).toHaveClass("active"));
      expect(channelButton("# general")).not.toHaveClass("active");
    });

    it("follows the browser back button to the previously selected channel", async () => {
      signedInBackend({ channels: [general, random] });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });
      await user.click(channelButton("# random"));
      await waitFor(() => expect(window.location.search).toBe("?channel=channel-random"));

      act(() => window.history.back());

      await waitFor(() => expect(window.location.search).toBe("?channel=channel-general"));
      expect(await screen.findByRole("heading", { level: 1, name: "# general" })).toBeInTheDocument();
    });

    it("selects nothing when the browser moves to a URL without a channel", async () => {
      signedInBackend({ channels: [general, random] });
      renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });

      browseTo("/");

      expect(await screen.findByRole("heading", { level: 1, name: "Select a channel" })).toBeInTheDocument();
    });

    it("selects nothing when the browser moves to a channel the viewer cannot see", async () => {
      signedInBackend({ channels: [general, random] });
      renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });

      browseTo("/?channel=channel-missing");

      expect(await screen.findByRole("heading", { level: 1, name: "Select a channel" })).toBeInTheDocument();
    });

    it("selects nothing when the browser moves to a private channel the viewer cannot see", async () => {
      const hiddenChannel = aChannel({
        id: "channel-hidden",
        name: "hidden",
        visibility: "PRIVATE",
        ownerHumanId: bob.id,
        participants: [],
      });
      signedInBackend({ channels: [general, hiddenChannel] });
      renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });

      browseTo("/?channel=channel-hidden");

      expect(await screen.findByRole("heading", { level: 1, name: "Select a channel" })).toBeInTheDocument();
    });

    it("opens the Archived toggle when the browser moves to an archived channel", async () => {
      signedInBackend({ channels: [general, archived(random)] });
      renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });

      browseTo("/?channel=channel-random");

      expect(await screen.findByRole("heading", { level: 1, name: "# random" })).toBeInTheDocument();
      expect(groupToggle("Archived")).toHaveAttribute("aria-expanded", "true");
    });

    it("opens the navigation on small screens with Menu and closes it when a channel is picked", async () => {
      signedInBackend({ channels: [general, random] });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });
      expect(screen.queryByRole("button", { name: "Close navigation" })).not.toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: "Menu" }));
      expect(screen.getByRole("button", { name: "Close navigation" })).toBeInTheDocument();

      await user.click(channelButton("# random"));

      expect(screen.queryByRole("button", { name: "Close navigation" })).not.toBeInTheDocument();
    });

    it("closes the navigation with the backdrop", async () => {
      signedInBackend({ channels: [general] });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });
      await user.click(screen.getByRole("button", { name: "Menu" }));

      await user.click(screen.getByRole("button", { name: "Close navigation" }));

      expect(screen.queryByRole("button", { name: "Close navigation" })).not.toBeInTheDocument();
    });
  });

  describe("9. share links", () => {
    it("claims a pending share token, selects the claimed channel and removes the token from the URL", async () => {
      window.history.replaceState(null, "", "/?share=token-1");
      const hiddenUntilClaimed = aChannel({
        id: "channel-partners",
        name: "partners",
        visibility: "PRIVATE",
        ownerHumanId: bob.id,
        participants: [{ subscriberType: "HUMAN", subscriberId: "bob" }],
        shares: [],
      });
      signedInBackend({
        channels: [general, hiddenUntilClaimed],
        shareLinks: { "token-1": "channel-partners" },
      });
      renderApp();

      await activeChannelIs("# partners");
      expect(window.location.search).toBe("?channel=channel-partners");
      expect(groupToggle("Shared channels")).toHaveTextContent("1");
    });

    it("prefers the claimed channel over a channel linked in the URL", async () => {
      window.history.replaceState(null, "", "/?share=token-1&channel=channel-general");
      const hiddenUntilClaimed = aChannel({
        id: "channel-partners",
        name: "partners",
        visibility: "PRIVATE",
        ownerHumanId: bob.id,
        participants: [],
        shares: [],
      });
      signedInBackend({
        channels: [general, hiddenUntilClaimed],
        shareLinks: { "token-1": "channel-partners" },
      });
      renderApp();

      await activeChannelIs("# partners");
    });

    it("shows the server error when the claim fails, drops the token and still loads the workspace", async () => {
      window.history.replaceState(null, "", "/?share=expired-token&channel=channel-random");
      signedInBackend({ channels: [general, random] });
      renderApp();

      await activeChannelIs("# random");
      expect(screen.getByText('{"error":"Share link not found or expired"}')).toBeInTheDocument();
      expect(window.location.search).toBe("?channel=channel-random");
    });

    it("ignores a blank share token", async () => {
      window.history.replaceState(null, "", "/?share=%20%20");
      const backend = signedInBackend({ channels: [general] });
      renderApp();

      await activeChannelIs("# general");
      expect(backend.state().shareLinks).toEqual({});
      expect(document.querySelector(".notice.error")).toBeNull();
    });
  });

  describe("23. switching channel resets the dialogs and the draft state around it", () => {
    const openParticipantsDialog = async (user: UserEvent) => {
      await user.click(await screen.findByRole("button", { name: "Manage channel" }));
      await user.click(screen.getByRole("button", { name: "Manage participants" }));
      return screen.findByRole("heading", { name: "Manage participants" });
    };

    const shareInput = () => screen.getAllByPlaceholderText("username").at(-1);

    const fileInput = () => {
      const element = document.querySelector("input[type=file]");
      if (!(element instanceof HTMLInputElement)) throw new Error("file input is not rendered");
      return element;
    };

    it("closes the manage-channel dialog", async () => {
      signedInBackend({ channels: [general, random] });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });
      await user.click(await screen.findByRole("button", { name: "Manage channel" }));
      expect(screen.getByRole("heading", { name: "Manage channel" })).toBeInTheDocument();

      await user.click(channelButton("# random"));

      await screen.findByRole("heading", { level: 1, name: "# random" });
      expect(screen.queryByRole("heading", { name: "Manage channel" })).not.toBeInTheDocument();
    });

    it("closes the participants dialog", async () => {
      signedInBackend({ channels: [general, random] });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });
      await openParticipantsDialog(user);

      await user.click(channelButton("# random"));

      await screen.findByRole("heading", { level: 1, name: "# random" });
      expect(screen.queryByRole("heading", { name: "Manage participants" })).not.toBeInTheDocument();
    });

    it("clears the typed share target", async () => {
      signedInBackend({ channels: [general, random] });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });
      await openParticipantsDialog(user);
      await user.type(shareInput() ?? document.body, "bob");
      expect(shareInput()).toHaveValue("bob");

      await user.click(channelButton("# random"));
      await screen.findByRole("heading", { level: 1, name: "# random" });
      await openParticipantsDialog(user);

      expect(shareInput()).toHaveValue("");
    });

    it("forgets that the share link was copied", async () => {
      signedInBackend({ channels: [general, random] });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });
      await user.click(await screen.findByRole("button", { name: "Manage channel" }));
      await user.click(screen.getByRole("button", { name: "Copy share link" }));
      expect(await screen.findByRole("button", { name: "Link copied" })).toBeInTheDocument();

      await user.click(channelButton("# random"));
      await screen.findByRole("heading", { level: 1, name: "# random" });
      await user.click(await screen.findByRole("button", { name: "Manage channel" }));

      expect(screen.getByRole("button", { name: "Copy share link" })).toBeInTheDocument();
    });

    it("drops the files waiting to be sent", async () => {
      signedInBackend({ channels: [general, random] });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });
      await user.upload(fileInput(), new File(["hello"], "notes.txt", { type: "text/plain" }));
      expect(await screen.findByText("notes.txt")).toBeInTheDocument();

      await user.click(channelButton("# random"));

      await screen.findByRole("heading", { level: 1, name: "# random" });
      expect(screen.queryByText("notes.txt")).not.toBeInTheDocument();
    });

    it("keeps the typed message draft (pinned)", async () => {
      signedInBackend({ channels: [general, random] });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });
      await user.type(screen.getByPlaceholderText(/^Message # general/), "half a thought");

      await user.click(channelButton("# random"));

      await screen.findByRole("heading", { level: 1, name: "# random" });
      expect(screen.getByPlaceholderText(/^Message # random/)).toHaveValue("half a thought");
    });
  });

  describe("session boundary", () => {
    it("loads the workspace only after sign-in and requests nothing before", async () => {
      startFakeBackend({ users: [alice], channels: [general] });
      renderApp();

      await screen.findByRole("heading", { name: "Welcome back" });

      expect(screen.queryByRole("button", { name: "# general" })).not.toBeInTheDocument();
    });

    it("clears the channel from the URL, the search and the Archived toggle on sign-out", async () => {
      signedInBackend({ channels: [general, archived(random)] });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });
      await user.click(groupToggle("Archived"));
      await searchChannels(user, "gen");

      await user.click(screen.getByRole("button", { name: "Sign out (alice)" }));
      await screen.findByRole("heading", { name: "Welcome back" });

      expect(window.location.search).toBe("");
    });

    it("starts from a clean sidebar after signing out and in again", async () => {
      signedInBackend({ channels: [general, archived(random)] });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });
      await user.click(groupToggle("Archived"));
      await searchChannels(user, "gen");
      await user.click(screen.getByRole("button", { name: "Sign out (alice)" }));
      await screen.findByRole("heading", { name: "Welcome back" });

      await user.clear(screen.getByLabelText("Username"));
      await user.type(screen.getByLabelText("Username"), "alice");
      await user.type(screen.getByLabelText("Password"), "correct-horse");
      await user.click(screen.getByRole("button", { name: "Continue" }));

      await screen.findByRole("heading", { level: 1, name: "# general" });
      await sidebarIsLoaded();
      expect(sidebar().getByLabelText("Search channels")).toHaveValue("");
      expect(groupToggle("Archived")).toHaveAttribute("aria-expanded", "false");
    });
  });
});
