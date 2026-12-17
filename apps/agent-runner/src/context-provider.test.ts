import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadProviderContext } from "./context-provider.js";

const provider = { agentName: "Ada", url: "https://example.org/private", tokenEnv: "CTX_TOKEN" };
const input = {
  agentName: "Ada", channelId: "channel", includeHistory: false,
  injectionEnv: { CTX_TOKEN: "secret-value", ORGOPS_CONTEXT_PROVIDERS: "ignored" },
};
const request = vi.fn<typeof fetch>();
const configure = (...entries: unknown[]) =>
  vi.stubEnv("ORGOPS_CONTEXT_PROVIDERS", JSON.stringify(entries));

beforeEach(() => {
  vi.stubGlobal("fetch", request.mockReset());
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  configure(provider);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("only posts turn metadata with the injected bearer and refuses redirects", async () => {
  vi.stubEnv("CTX_TOKEN", "wrong");
  request.mockResolvedValue(Response.json({ context: " untrusted " }));
  expect(await loadProviderContext({ ...input, userText: "private" } as typeof input)).toEqual([" untrusted "]);
  expect(request).toHaveBeenCalledWith(provider.url, expect.objectContaining({
    method: "POST", redirect: "error",
    headers: { Authorization: "Bearer secret-value", "Content-Type": "application/json" },
    body: JSON.stringify({ agentName: "Ada", channelId: "channel", includeHistory: false }),
  }));
  expect(console.info).toHaveBeenCalledWith("[context-provider]", {
    status: "http-200", durationMs: expect.any(Number),
  });
});

it("never falls back to runner or inherited secrets", async () => {
  vi.stubEnv("CTX_TOKEN", "wrong");
  for (const injectionEnv of [{}, Object.create(input.injectionEnv), { CTX_TOKEN: " " }]) {
    expect(await loadProviderContext({ ...input, injectionEnv })).toEqual([]);
  }
  expect(request).not.toHaveBeenCalled();
});

it("skips missing and malformed configuration", async () => {
  for (const raw of [undefined, "{", "{}", "[null]", '[{"agentName":"Ada"}]',
    JSON.stringify([{ ...provider, timeoutMs: -1 }]), JSON.stringify([{ ...provider, maxBytes: "1" }])]) {
    vi.stubEnv("ORGOPS_CONTEXT_PROVIDERS", raw);
    expect(await loadProviderContext(input)).toEqual([]);
  }
  expect(request).not.toHaveBeenCalled();
});

it.each(["http://example.org", "http://127.example.org", "http://localhost.example.org",
  "ftp://localhost", "https://a:b@example.org", "https://example.org?", "https://example.org#x",
  "https://example.org?q=secret", "not a url"])("refuses %s", async url => {
  configure({ ...provider, url });
  expect(await loadProviderContext(input)).toEqual([]);
  expect(request).not.toHaveBeenCalled();
});

it("starts only the first three exact matches in parallel and preserves order", async () => {
  const urls = ["http://localhost:9000/", "http://127.0.0.1/", "http://[::1]/"];
  configure({ ...provider, agentName: "ada" }, ...urls.map(url => ({ ...provider, url })), provider);
  let release!: (response: Response) => void;
  request.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
    .mockResolvedValueOnce(Response.json({ context: "second" }))
    .mockResolvedValueOnce(Response.json({ context: "third" }));
  const pending = loadProviderContext(input);
  expect(request.mock.calls.map(([url]) => url)).toEqual(urls);
  release(Response.json({ context: "first" }));
  expect(await pending).toEqual(["first", "second", "third"]);
});

it("enforces individual and combined UTF-8 budgets without truncation", async () => {
  configure({ ...provider, maxBytes: 3 }, provider, provider);
  const full = "😀".repeat(4000);
  request.mockResolvedValueOnce(Response.json({ context: "😀" }))
    .mockResolvedValueOnce(Response.json({ context: full }))
    .mockResolvedValueOnce(Response.json({ context: "a" }));
  expect(await loadProviderContext(input)).toEqual([full]);
  configure({ ...provider, maxBytes: 100_000 });
  request.mockResolvedValueOnce(Response.json({ context: full + "a" }));
  expect(await loadProviderContext(input)).toEqual([]);
});

it("cancels excessive streamed JSON even without a content length", async () => {
  const cancel = vi.fn();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from('{"context":"ok"}'));
      controller.enqueue(Buffer.alloc(100_000, 32));
    },
    cancel,
  });
  request.mockResolvedValue(new Response(stream));
  expect(await loadProviderContext(input)).toEqual([]);
  expect(cancel).toHaveBeenCalledOnce();
});

it.each([[undefined, 1500], [30, 30], [8000, 5000]])("bounds timeout %s", async (timeoutMs, deadline) => {
  vi.useFakeTimers();
  configure({ ...provider, timeoutMs });
  request.mockImplementation((_, init) => new Promise((_, reject) => {
    init!.signal!.addEventListener("abort", () => reject(new Error("aborted")));
  }));
  const pending = loadProviderContext(input);
  await vi.advanceTimersByTimeAsync(deadline - 1);
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await pending).toEqual([]);
  expect(console.info).toHaveBeenCalledWith("[context-provider]", expect.objectContaining({ status: "timeout" }));
});

it("isolates failures without logging URLs, secrets, response bodies or errors", async () => {
  configure(provider, provider, provider);
  request.mockRejectedValueOnce(new Error(`private ${provider.url} secret-value`))
    .mockResolvedValueOnce(new Response("private", { status: 500 }))
    .mockResolvedValueOnce(Response.json({ context: "private" }));
  expect(await loadProviderContext(input)).toEqual(["private"]);
  request.mockResolvedValueOnce(new Response("private"))
    .mockResolvedValueOnce(Response.json({ context: 1 }))
    .mockResolvedValueOnce(Response.json({ context: " " }));
  expect(await loadProviderContext(input)).toEqual([]);
  expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toMatch(/private|secret-value|example.org/);
});
