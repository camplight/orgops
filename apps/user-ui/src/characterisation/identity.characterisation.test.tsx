import { screen, waitFor } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { aChannel, aUser } from "../test-support/factories";
import { fakeWebSockets } from "../test-support/fake-websocket";
import { renderApp } from "../test-support/render-app";
import { startFakeBackend } from "../test-support/server";

const general = aChannel({ id: "channel-general", name: "general" });
const alice = aUser({ username: "alice", password: "correct-horse" });

type Credentials = {
  readonly username: string;
  readonly password: string;
};

const fillLoginForm = async (user: UserEvent, { username, password }: Credentials) => {
  await screen.findByRole("heading", { name: "Welcome back" });
  await user.clear(screen.getByLabelText("Username"));
  await user.clear(screen.getByLabelText("Password"));
  if (username) await user.type(screen.getByLabelText("Username"), username);
  if (password) await user.type(screen.getByLabelText("Password"), password);
};

const signIn = async (user: UserEvent, credentials: Credentials) => {
  await fillLoginForm(user, credentials);
  await user.click(screen.getByRole("button", { name: "Continue" }));
};

type NewPassword = {
  readonly password: string;
  readonly confirmation: string;
};

const fillNewPassword = async (user: UserEvent, { password, confirmation }: NewPassword) => {
  await screen.findByRole("heading", { name: "Set a new password" });
  if (password) await user.type(screen.getByLabelText("New password"), password);
  if (confirmation) await user.type(screen.getByLabelText("Confirm new password"), confirmation);
};

const workspaceIsShown = async (username: string) => {
  expect(await screen.findByRole("button", { name: `Sign out (${username})` })).toBeInTheDocument();
};

const passwordOf = (users: ReadonlyArray<{ readonly username: string; readonly password: string }>, username: string) =>
  users.find((candidate) => candidate.username === username)?.password;

describe("identity", () => {
  describe("1. loading and login screens", () => {
    it("shows the loading screen first and sets the document title", async () => {
      startFakeBackend({ users: [alice] });
      renderApp();

      expect(screen.getByText("Loading OrgOps...")).toBeInTheDocument();
      expect(document.title).toBe("OrgOps User UI");
      await screen.findByRole("heading", { name: "Welcome back" });
    });

    it("shows the login screen with the username 'admin' when there is no session", async () => {
      startFakeBackend({ users: [alice] });
      renderApp();

      expect(await screen.findByRole("heading", { name: "Welcome back" })).toBeInTheDocument();
      expect(screen.queryByText("Loading OrgOps...")).not.toBeInTheDocument();
      expect(screen.getByLabelText("Username")).toHaveValue("admin");
      expect(screen.getByLabelText("Password")).toHaveValue("");
    });

    it("shows the login screen when the session has an empty username", async () => {
      startFakeBackend({ users: [aUser({ username: "" })], signedInUsername: "" });
      renderApp();

      expect(await screen.findByRole("heading", { name: "Welcome back" })).toBeInTheDocument();
      expect(fakeWebSockets.all()).toHaveLength(0);
    });

    it("disables Continue until both a username and a password are typed", async () => {
      startFakeBackend({ users: [alice] });
      const { user } = renderApp();

      await fillLoginForm(user, { username: "", password: "correct-horse" });
      expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();

      await user.type(screen.getByLabelText("Username"), "   ");
      expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();

      await user.type(screen.getByLabelText("Username"), "alice");
      await user.clear(screen.getByLabelText("Password"));
      expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();

      await user.type(screen.getByLabelText("Password"), "x");
      expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
    });
  });

  describe("2. login", () => {
    it("signs in with a trimmed username and opens the workspace", async () => {
      startFakeBackend({ users: [alice], channels: [general] });
      const { user } = renderApp();

      await signIn(user, { username: "  alice  ", password: "correct-horse" });

      await workspaceIsShown("alice");
      expect(await screen.findByRole("heading", { level: 1, name: "# general" })).toBeInTheDocument();
    });

    it("forgets the typed password after a successful login", async () => {
      startFakeBackend({ users: [alice], channels: [general] });
      const { user } = renderApp();
      await signIn(user, { username: "alice", password: "correct-horse" });
      await workspaceIsShown("alice");

      await user.click(screen.getByRole("button", { name: "Sign out (alice)" }));

      await screen.findByRole("heading", { name: "Welcome back" });
      expect(screen.getByLabelText("Password")).toHaveValue("");
    });

    it("shows the raw server response body when login fails (pinned)", async () => {
      startFakeBackend({ users: [alice] });
      const { user } = renderApp();

      await signIn(user, { username: "alice", password: "wrong-horse" });

      expect(await screen.findByText('{"error":"Invalid credentials"}')).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Welcome back" })).toBeInTheDocument();
    });

    it("keeps the typed username and password after a failed login (pinned)", async () => {
      startFakeBackend({ users: [alice] });
      const { user } = renderApp();

      await signIn(user, { username: "alice", password: "wrong-horse" });

      await screen.findByText('{"error":"Invalid credentials"}');
      expect(screen.getByLabelText("Username")).toHaveValue("alice");
      expect(screen.getByLabelText("Password")).toHaveValue("wrong-horse");
    });

    it("clears the error when the next login succeeds", async () => {
      startFakeBackend({ users: [alice], channels: [general] });
      const { user } = renderApp();
      await signIn(user, { username: "alice", password: "wrong-horse" });
      await screen.findByText('{"error":"Invalid credentials"}');

      await signIn(user, { username: "alice", password: "correct-horse" });

      await workspaceIsShown("alice");
      expect(screen.queryByText('{"error":"Invalid credentials"}')).not.toBeInTheDocument();
    });
  });

  describe("3. forced password change", () => {
    const newcomer = aUser({ username: "bob", password: "temporary", mustChangePassword: true });

    it("shows the password-change screen with the username and opens no WebSocket", async () => {
      startFakeBackend({ users: [newcomer], signedInUsername: "bob", channels: [general] });
      renderApp();

      expect(await screen.findByRole("heading", { name: "Set a new password" })).toBeInTheDocument();
      expect(screen.getByText("bob")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Sign out (bob)" })).not.toBeInTheDocument();
      expect(fakeWebSockets.all()).toHaveLength(0);
    });

    it("shows the password-change screen right after signing in with a temporary password", async () => {
      startFakeBackend({ users: [newcomer] });
      const { user } = renderApp();

      await signIn(user, { username: "bob", password: "temporary" });

      expect(await screen.findByRole("heading", { name: "Set a new password" })).toBeInTheDocument();
    });

    it("disables Update password below 8 trimmed characters", async () => {
      startFakeBackend({ users: [newcomer], signedInUsername: "bob" });
      const { user } = renderApp();

      await fillNewPassword(user, { password: "  1234567  ", confirmation: "  1234567  " });
      expect(screen.getByRole("button", { name: "Update password" })).toBeDisabled();

      await user.clear(screen.getByLabelText("New password"));
      await user.clear(screen.getByLabelText("Confirm new password"));
      await fillNewPassword(user, { password: "12345678", confirmation: "12345678" });
      expect(screen.getByRole("button", { name: "Update password" })).toBeEnabled();
    });

    it("disables Update password when the confirmation does not match", async () => {
      startFakeBackend({ users: [newcomer], signedInUsername: "bob" });
      const { user } = renderApp();

      await fillNewPassword(user, { password: "long-enough", confirmation: "long-enougH" });

      expect(screen.getByRole("button", { name: "Update password" })).toBeDisabled();
      expect(screen.queryByText("New password and confirmation do not match.")).not.toBeInTheDocument();
    });

    it("saves the trimmed new password and opens the workspace", async () => {
      const backend = startFakeBackend({ users: [newcomer], signedInUsername: "bob", channels: [general] });
      const { user } = renderApp();

      await fillNewPassword(user, { password: "  long-enough ", confirmation: "long-enough" });
      await user.click(screen.getByRole("button", { name: "Update password" }));

      await workspaceIsShown("bob");
      expect(passwordOf(backend.state().users, "bob")).toBe("long-enough");
    });

    it("shows the server response body and stays on the form when the update fails", async () => {
      const backend = startFakeBackend({ users: [newcomer], signedInUsername: "bob" });
      backend.failRequest({ method: "patch", path: "/api/auth/profile", status: 400, error: "Password too weak" });
      const { user } = renderApp();

      await fillNewPassword(user, { password: "long-enough", confirmation: "long-enough" });
      await user.click(screen.getByRole("button", { name: "Update password" }));

      expect(await screen.findByText('{"error":"Password too weak"}')).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Set a new password" })).toBeInTheDocument();
      expect(screen.getByLabelText("New password")).toHaveValue("long-enough");
    });

    it("lets the user try again after a failed update", async () => {
      const backend = startFakeBackend({ users: [newcomer], signedInUsername: "bob" });
      backend.failRequest({ method: "patch", path: "/api/auth/profile", status: 400, error: "Password too weak" });
      const { user } = renderApp();

      await fillNewPassword(user, { password: "long-enough", confirmation: "long-enough" });
      await user.click(screen.getByRole("button", { name: "Update password" }));

      await screen.findByText('{"error":"Password too weak"}');
      expect(screen.getByRole("button", { name: "Update password" })).toBeEnabled();
    });

    it("changes the password under the signed-in username, without renaming the user", async () => {
      const backend = startFakeBackend({ users: [newcomer], signedInUsername: "bob", channels: [general] });
      const { user } = renderApp();

      await fillNewPassword(user, { password: "long-enough", confirmation: "long-enough" });
      await user.click(screen.getByRole("button", { name: "Update password" }));

      await workspaceIsShown("bob");
      expect(backend.state().users.map((candidate) => candidate.username)).toEqual(["bob"]);
    });

    it("signs out from the password-change screen", async () => {
      const backend = startFakeBackend({ users: [newcomer], signedInUsername: "bob" });
      const { user } = renderApp();
      await screen.findByRole("heading", { name: "Set a new password" });

      await user.click(screen.getByRole("button", { name: "Sign out" }));

      expect(await screen.findByRole("heading", { name: "Welcome back" })).toBeInTheDocument();
      expect(backend.state().signedInUsername).toBeNull();
      expect(screen.getByLabelText("Username")).toHaveValue("bob");
    });
  });

  describe("4. logout", () => {
    it("returns to the login screen with the last username and an empty password", async () => {
      const backend = startFakeBackend({ users: [alice], signedInUsername: "alice", channels: [general] });
      const { user } = renderApp();
      await workspaceIsShown("alice");

      await user.click(screen.getByRole("button", { name: "Sign out (alice)" }));

      expect(await screen.findByRole("heading", { name: "Welcome back" })).toBeInTheDocument();
      expect(backend.state().signedInUsername).toBeNull();
      expect(screen.getByLabelText("Username")).toHaveValue("alice");
      expect(screen.getByLabelText("Password")).toHaveValue("");
    });

    it("closes the WebSocket", async () => {
      startFakeBackend({ users: [alice], signedInUsername: "alice", channels: [general] });
      const { user } = renderApp();
      await waitFor(() => expect(fakeWebSockets.open()).toHaveLength(1));

      await user.click(await screen.findByRole("button", { name: "Sign out (alice)" }));

      await screen.findByRole("heading", { name: "Welcome back" });
      expect(fakeWebSockets.open()).toHaveLength(0);
    });

    it("signs out locally even when the logout request fails", async () => {
      const backend = startFakeBackend({ users: [alice], signedInUsername: "alice", channels: [general] });
      backend.failRequest({ method: "post", path: "/api/auth/logout", status: 500, error: "Boom" });
      const { user } = renderApp();
      await workspaceIsShown("alice");

      await user.click(screen.getByRole("button", { name: "Sign out (alice)" }));

      expect(await screen.findByRole("heading", { name: "Welcome back" })).toBeInTheDocument();
      expect(screen.queryByText('{"error":"Boom"}')).not.toBeInTheDocument();
    });

    it("removes the channel deep link from the URL", async () => {
      startFakeBackend({ users: [alice], signedInUsername: "alice", channels: [general] });
      const { user } = renderApp();
      await screen.findByRole("heading", { level: 1, name: "# general" });
      await waitFor(() => expect(window.location.search).toBe("?channel=channel-general"));

      await user.click(screen.getByRole("button", { name: "Sign out (alice)" }));

      await screen.findByRole("heading", { name: "Welcome back" });
      expect(window.location.search).toBe("");
    });
  });
});
