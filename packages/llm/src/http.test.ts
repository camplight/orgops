import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createProviderDispatcher,
  createProviderWarmer,
  installProviderDispatcher,
  resolveLlmKeepAliveMs,
  resolveProviderBaseUrl,
} from "./http";

// A server that sends no `Keep-Alive` hint, like many provider edges: the client's own
// idle timeout decides whether the next request reuses the socket.
async function startServer() {
  const sockets = new Set<Socket>();
  const methods: string[] = [];
  const server: Server = createServer((req, res) => {
    methods.push(req.method ?? "");
    res.end("not found");
  });
  server.keepAliveTimeout = 0;
  server.on("connection", (socket) => sockets.add(socket));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    sockets,
    methods,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("provider dispatcher", () => {
  const original = getGlobalDispatcher();
  let server: Awaited<ReturnType<typeof startServer>>;

  beforeEach(async () => {
    server = await startServer();
  });

  afterEach(async () => {
    setGlobalDispatcher(original);
    await server.close();
  });

  it("makes Node's built-in fetch reuse an idle provider socket", async () => {
    const dispatcher = installProviderDispatcher({ ORGOPS_LLM_KEEPALIVE_MS: "5000" });
    expect(getGlobalDispatcher()).toBe(dispatcher);
    await (await fetch(server.url)).text();
    await sleep(250);
    await (await fetch(server.url)).text();
    expect(server.sockets.size).toBe(1);
    await dispatcher.close();
  });

  it("closes idle sockets after its keep-alive timeout", async () => {
    const dispatcher = createProviderDispatcher({ keepAliveTimeoutMs: 50 });
    setGlobalDispatcher(dispatcher);
    await (await fetch(server.url)).text();
    await sleep(250);
    await (await fetch(server.url)).text();
    expect(server.sockets.size).toBe(2);
    await dispatcher.close();
  });

  it("warms a connection the next model request reuses", async () => {
    const dispatcher = createProviderDispatcher({ keepAliveTimeoutMs: 5_000 });
    setGlobalDispatcher(dispatcher);
    const warm = createProviderWarmer();
    await warm("openai-compatible:local-model", {
      env: { OPENAI_COMPATIBLE_BASE_URL: server.url },
    });
    // Prompt composition runs between the warm-up and the model request.
    await sleep(50);
    await (await fetch(`${server.url}/chat/completions`, { method: "POST", body: "{}" })).text();
    expect(server.methods).toEqual(["GET", "POST"]);
    expect(server.sockets.size).toBe(1);
    await dispatcher.close();
  });
});

describe("provider warmer", () => {
  it("debounces per origin and ignores failures", async () => {
    let now = 1_000;
    const fetchMock = vi.fn(async () => {
      throw new Error("offline");
    });
    const warm = createProviderWarmer({ fetch: fetchMock as unknown as typeof fetch, now: () => now });
    await warm("openai:gpt-4o-mini", { env: {} });
    await warm("openai:gpt-4.1", { env: {} });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]).toMatchObject(["https://api.openai.com/v1", { method: "GET" }]);
    await warm("anthropic:claude-sonnet-4", { env: {} });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    now += 10_001;
    await warm("openai:gpt-4o-mini", { env: {} });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("reads at most 64 KiB of a warm-up answer, even without a Content-Length", async () => {
    let pulledBytes = 0;
    let cancelled = false;
    const chunk = new Uint8Array(16 * 1024);
    // An endless chunked body: no Content-Length, so only the reader can bound it.
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledBytes += chunk.byteLength;
        controller.enqueue(chunk);
        if (pulledBytes > 10 * 1024 * 1024) controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchMock = vi.fn(async () => new Response(body));
    const warm = createProviderWarmer({ fetch: fetchMock as unknown as typeof fetch });
    await warm("openai:gpt-4o-mini", { env: {} });
    expect(pulledBytes).toBeLessThanOrEqual(128 * 1024);
    expect(cancelled).toBe(true);
  });

  it("skips stubbed and non-HTTP providers", async () => {
    const fetchMock = vi.fn(async () => new Response(""));
    const warm = createProviderWarmer({ fetch: fetchMock as unknown as typeof fetch });
    await warm("openai:gpt-4o-mini", { env: { ORGOPS_LLM_STUB: "1" } });
    await warm("bedrock:anthropic.claude", { env: {} });
    await warm("openai:gpt-realtime", { env: {} });
    await warm("openai-compatible:model", { env: { OPENAI_COMPATIBLE_BASE_URL: "" } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("resolves provider base URLs like the AI SDK providers", () => {
    expect(resolveProviderBaseUrl("claude:sonnet", {})).toBe("https://api.anthropic.com/v1");
    expect(resolveProviderBaseUrl("or:openai/gpt-4o", {})).toBe("https://openrouter.ai/api/v1");
    expect(resolveProviderBaseUrl("gemini:gemini-4-neon", {})).toBe(
      "https://generativelanguage.googleapis.com/v1beta",
    );
    expect(resolveProviderBaseUrl("mistral:small", {})).toBe("https://api.mistral.ai/v1");
    expect(resolveProviderBaseUrl("liquid:lfm3", { LIQUID_BASE_URL: "https://liquid.test/v1" })).toBe(
      "https://liquid.test/v1",
    );
    expect(resolveProviderBaseUrl("openai:gpt-4o", { OPENAI_BASE_URL: "https://proxy.test/v1" })).toBe(
      "https://proxy.test/v1",
    );
    expect(resolveProviderBaseUrl("nope", {})).toBeNull();
  });

  it("reads the keep-alive timeout from the environment", () => {
    expect(resolveLlmKeepAliveMs({})).toBe(30_000);
    expect(resolveLlmKeepAliveMs({ ORGOPS_LLM_KEEPALIVE_MS: "90000" })).toBe(90_000);
    expect(resolveLlmKeepAliveMs({ ORGOPS_LLM_KEEPALIVE_MS: "junk" })).toBe(30_000);
    expect(resolveLlmKeepAliveMs({ ORGOPS_LLM_KEEPALIVE_MS: "9999999" })).toBe(600_000);
  });
});
