import { afterEach, describe, expect, it, vi } from "vitest";
import { createRunnerApi } from "./api";
import { createRunnerState } from "./state";

const originalFetch = globalThis.fetch;

function createSubject(runnerState = createRunnerState()) {
  return createRunnerApi({
    apiUrl: "http://localhost:8787",
    runnerToken: "test-token",
    heartbeatIntervalMs: 5_000,
    runnerIdFile: "/tmp/orgops-runner-id-test",
    runnerState,
  });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("runner api secrets env", () => {
  it("returns resolved secrets env on success", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ CURSOR_API_KEY: "cursor-key" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ) as unknown as typeof fetch;

    const api = createSubject();
    const env = await api.getPackageSecretsEnv("Agent Name", "chan-1");

    expect(env.CURSOR_API_KEY).toBe("cursor-key");
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = new Headers(init.headers);
    expect(headers.get("x-orgops-runner-token")).toBe("test-token");
    expect(headers.get("x-orgops-agent-name")).toBe("Agent Name");
    expect(headers.get("x-orgops-channel-id")).toBe("chan-1");
  });

  it("propagates /api/secrets/env errors instead of returning empty env", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response("Forbidden", { status: 403 }),
    ) as unknown as typeof fetch;

    const api = createSubject();
    await expect(api.getPackageSecretsEnv("Agent Name")).rejects.toThrow(
      "API /api/secrets/env failed: 403 Forbidden",
    );
  });
});

describe("runner receipt api", () => {
  it("polls, acknowledges, and fails with the scoped agent identity", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify([]), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ) as unknown as typeof fetch;
    const api = createSubject();

    await api.listPendingEventsForAgentChannel("agent-a", "channel-1");
    await api.acknowledgeEvent("agent-a", "event-1");
    await api.failEvent("agent-a", "event-2", new Error("turn failed"));

    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const [, init] of fetchMock.mock.calls as Array<[string, RequestInit]>) {
      expect(new Headers(init.headers).get("x-orgops-agent-name")).toBe("agent-a");
    }
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      "http://localhost:8787/api/events/event-1/ack",
    );
    expect(fetchMock.mock.calls[2]?.[0]).toBe(
      "http://localhost:8787/api/events/event-2/fail",
    );
  });
});

describe("runner startup lifecycle events", () => {
  it("emits agent.lifecycle.started on initial start and agent.lifecycle.restarted on runner restart", async () => {
    const postedEvents: Array<{ type: string; source: string; payload: { text: string; targetAgentName: string; runnerSessionId: string; runnerId?: string } }> = [];
    globalThis.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/api/channels")) {
        return new Response(
          JSON.stringify([
            {
              id: "lifecycle-chan",
              name: "agent.lifecycle.worker",
              participants: [{ subscriberType: "AGENT", subscriberId: "worker" }],
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (target.endsWith("/api/events") && init?.method === "POST") {
        postedEvents.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ id: "evt-1" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    const runnerState = createRunnerState();
    runnerState.registeredRunnerId = "runner-1";
    const api = createSubject(runnerState);
    const agent = {
      name: "worker",
      workspacePath: "/tmp/worker",
      modelId: "stub:model",
      desiredState: "RUNNING" as const,
      runtimeState: "RUNNING" as const,
    };

    await api.emitStartupEvent(agent);
    await api.emitStartupEvent(agent, { restarted: true });

    expect(postedEvents).toHaveLength(2);
    expect(postedEvents[0]).toMatchObject({
      type: "agent.lifecycle.started",
      source: "system:runner",
      payload: { targetAgentName: "worker", reason: "agent_start", runnerId: "runner-1" },
    });
    expect(postedEvents[1]).toMatchObject({
      type: "agent.lifecycle.restarted",
      source: "system:runner",
      payload: { targetAgentName: "worker", reason: "runner_restart", runnerId: "runner-1" },
    });
    expect(postedEvents[1]?.payload.text).toContain("runner restarted");
    expect(postedEvents[0]?.payload.runnerSessionId).toEqual(expect.any(String));
    expect(postedEvents[1]?.payload.runnerSessionId).toBe(postedEvents[0]?.payload.runnerSessionId);

    await createSubject().emitStartupEvent(agent, { restarted: true });
    expect(postedEvents[2]?.payload.runnerSessionId).not.toBe(postedEvents[0]?.payload.runnerSessionId);
    expect(postedEvents[2]?.payload.runnerId).toBeUndefined();
  });
});
