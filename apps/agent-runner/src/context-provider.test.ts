import { clearOrgOpsPlugins, registerOrgOpsPlugin, type PluginTurnContext } from "@orgops/schemas";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadProviderContext } from "./context-provider.js";

const input = {
  agentName: "Ada", channelId: "channel", channelKind: "CHAT", includeHistory: false,
  injectionEnv: { CTX_TOKEN: "secret-value" }, apiFetch: vi.fn<typeof fetch>(),
};

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  clearOrgOpsPlugins();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("exposes only scoped metadata, API and own injected secrets", async () => {
  vi.stubEnv("RUNNER_ONLY", "wrong");
  const provideTurnContext = vi.fn((_ctx: PluginTurnContext) => " untrusted ");
  registerOrgOpsPlugin({ name: "test", provideTurnContext });
  const injectionEnv = Object.assign(Object.create({ inherited: "wrong" }), input.injectionEnv);
  const turn = { ...input, injectionEnv, userText: "private" };
  expect(await loadProviderContext(turn)).toEqual([" untrusted "]);
  const ctx = provideTurnContext.mock.calls[0]![0];
  expect(ctx).toEqual({
    agentName: "Ada", channelId: "channel", channelKind: "CHAT", includeHistory: false,
    apiFetch: input.apiFetch, signal: expect.any(AbortSignal), getSecret: expect.any(Function),
  });
  expect(ctx.getSecret("CTX_TOKEN")).toBe("secret-value");
  for (const key of ["RUNNER_ONLY", "inherited", "toString"]) expect(ctx.getSecret(key)).toBeUndefined();
});

it("runs all exact and unrestricted matches concurrently in registration order", async () => {
  const skip = vi.fn(() => "wrong");
  registerOrgOpsPlugin({ name: "other", contextAgentNames: ["ada"], provideTurnContext: skip });
  registerOrgOpsPlugin({ name: "none", contextAgentNames: [], provideTurnContext: skip });
  registerOrgOpsPlugin({ name: "no-hook" });
  let release!: (value: string) => void;
  registerOrgOpsPlugin({
    name: "first", contextAgentNames: ["Bob", "Ada"],
    provideTurnContext: () => new Promise(resolve => { release = resolve; }),
  });
  const next = vi.fn(async () => "next");
  for (const name of ["second", "third", "fourth"]) registerOrgOpsPlugin({ name, provideTurnContext: next });
  const pending = loadProviderContext(input);
  expect(next).toHaveBeenCalledTimes(3);
  expect(skip).not.toHaveBeenCalled();
  release("first");
  expect(await pending).toEqual(["first", "next", "next", "next"]);
});

it("keeps only whole results within the combined UTF-8 budget", async () => {
  const part = "😀".repeat(3999);
  for (const text of [part + "12345", part, "12345", "😀", "x"]) {
    registerOrgOpsPlugin({ name: text, provideTurnContext: () => text });
  }
  expect(await loadProviderContext(input)).toEqual([part, "😀"]);
});

it.each(["timeout", "cancelled"])("bounds non-cooperative hooks on %s", async status => {
  vi.useFakeTimers();
  const turn = new AbortController();
  const signals: AbortSignal[] = [];
  for (const name of ["one", "two"]) registerOrgOpsPlugin({
    name, provideTurnContext: ({ signal }) => {
      signals.push(signal);
      return new Promise(() => {});
    },
  });
  const pending = loadProviderContext({ ...input, signal: turn.signal });
  await vi.advanceTimersByTimeAsync(1499);
  expect(signals.map(s => s.aborted)).toEqual([false, false]);
  if (status === "cancelled") turn.abort();
  else await vi.advanceTimersByTimeAsync(1);
  expect(await pending).toEqual([]);
  expect(signals.map(s => s.aborted)).toEqual([true, true]);
  expect(console.info).toHaveBeenCalledWith("[context-provider]", { status, durationMs: expect.any(Number) });
  expect(vi.getTimerCount()).toBe(0);
});

it("isolates failures and logs no plugin names, data or errors", async () => {
  registerOrgOpsPlugin({ name: "private", provideTurnContext: () => { throw Error("secret-value"); } });
  registerOrgOpsPlugin({ name: "reject", provideTurnContext: async () => { throw Error("private"); } });
  registerOrgOpsPlugin({ name: "empty", provideTurnContext: () => " " });
  registerOrgOpsPlugin({ name: "absent", provideTurnContext: () => null });
  registerOrgOpsPlugin({ name: "ok", provideTurnContext: () => "private" });
  expect(await loadProviderContext(input)).toEqual(["private"]);
  expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toMatch(/private|secret-value|Ada/);
});
