import { http, HttpResponse, type JsonBodyType } from "msw";
import { describe, expect, it } from "vitest";
import { server } from "../../test-support/server";
import { createHttpSessionGateway } from "./http-session-gateway";

const respondToMe = (body: JsonBodyType) => server.use(http.get("/api/auth/me", () => HttpResponse.json(body)));

describe("HTTP session gateway", () => {
  it("rejects a session whose username is not text", async () => {
    respondToMe({ id: "user-alice", username: 42, mustChangePassword: false });

    const result = await createHttpSessionGateway().currentSession();

    expect(result.success).toBe(false);
  });

  it("rejects a session whose password-change flag is not a boolean", async () => {
    respondToMe({ id: "user-alice", username: "alice", mustChangePassword: "yes" });

    const result = await createHttpSessionGateway().currentSession();

    expect(result.success).toBe(false);
  });

  it("rejects a response that is not an object", async () => {
    respondToMe(["alice"]);

    const result = await createHttpSessionGateway().currentSession();

    expect(result.success).toBe(false);
  });
});
