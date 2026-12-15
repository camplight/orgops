import { http, HttpResponse } from "msw";
import {
  type BackendStore,
  errorResponse,
  readJsonBody,
  signedInUser,
  stringField,
} from "./store";

export const authHandlers = (store: BackendStore) => [
  http.get("/api/auth/me", () => {
    const user = signedInUser(store.read());
    if (!user) return errorResponse(401, "Unauthorized");
    return HttpResponse.json({
      id: user.id,
      username: user.username,
      mustChangePassword: user.mustChangePassword,
    });
  }),

  http.post("/api/auth/login", async ({ request }) => {
    const body = await readJsonBody(request);
    const username = stringField(body, "username");
    const password = stringField(body, "password");
    const user = store.read().users.find((candidate) => candidate.username === username);
    if (!user || user.password !== password) return errorResponse(401, "Invalid credentials");
    store.update((state) => ({ ...state, signedInUsername: user.username }));
    return HttpResponse.json({ ok: true, mustChangePassword: user.mustChangePassword });
  }),

  http.post("/api/auth/logout", () => {
    store.update((state) => ({ ...state, signedInUsername: null }));
    return HttpResponse.json({ ok: true });
  }),

  http.patch("/api/auth/profile", async ({ request }) => {
    const user = signedInUser(store.read());
    if (!user) return errorResponse(401, "Unauthorized");
    const body = await readJsonBody(request);
    const nextUsername = typeof body.username === "string" ? body.username.trim() : user.username;
    if (!nextUsername) return errorResponse(400, "username is required");
    const newPassword = stringField(body, "newPassword");
    store.update((state) => ({
      ...state,
      signedInUsername: nextUsername,
      users: state.users.map((candidate) =>
        candidate.id === user.id
          ? { ...candidate, username: nextUsername, password: newPassword, mustChangePassword: false }
          : candidate
      ),
    }));
    return HttpResponse.json({ ok: true });
  }),
];
