import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  buildBedrockCanonicalUri,
  generate,
  generateWithBedrock,
  signAwsV4Request,
  toolParametersJsonSchema,
} from "./index";

describe("AWS Bedrock Converse provider (M7)", () => {
  it("double-encodes colons in Bedrock model URIs for AWS SigV4", () => {
    const pathname = `/model/${encodeURIComponent("us.anthropic.claude-sonnet-4-5-20250929-v1:0")}/converse`;
    expect(pathname).toContain("%3A0");
    expect(buildBedrockCanonicalUri(pathname)).toBe(
      "/model/us.anthropic.claude-sonnet-4-5-20250929-v1%253A0/converse",
    );
  });

  it("signs SigV4 requests with deterministic AWS4-HMAC-SHA256 headers", () => {
    const headers = signAwsV4Request({
      method: "POST",
      url: "https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-sonnet-4-5-20250929-v1%3A0/converse",
      body: JSON.stringify({ messages: [] }),
      region: "us-east-1",
      service: "bedrock",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      sessionToken: "SESSION_TOKEN_123",
      now: new Date("2026-11-04T12:00:00.000Z"),
    });

    expect(headers["X-Amz-Date"]).toBe("20261104T120000Z");
    expect(headers["X-Amz-Security-Token"]).toBe("SESSION_TOKEN_123");
    expect(headers.Authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20261104\/us-east-1\/bedrock\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[a-f0-9]{64}$/,
    );
  });

  it("runs multi-step tool calling against Converse API and accumulates usage", async () => {
    const requests: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
    let callNum = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      callNum += 1;
      const body = JSON.parse(String(init?.body ?? "{}"));
      requests.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body,
      });

      if (callNum === 1) {
        return new Response(
          JSON.stringify({
            stopReason: "tool_use",
            output: {
              message: {
                role: "assistant",
                content: [
                  {
                    toolUse: {
                      toolUseId: "tu-1",
                      name: "lookup_status",
                      input: { service: "billing" },
                    },
                  },
                ],
              },
            },
            usage: { inputTokens: 120, outputTokens: 25, totalTokens: 145, cacheReadInputTokens: 40 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          stopReason: "end_turn",
          output: {
            message: {
              role: "assistant",
              content: [{ text: "Billing service is healthy." }],
            },
          },
          usage: { inputTokens: 180, outputTokens: 15, totalTokens: 195 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const result = await generateWithBedrock(
      "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      [
        { role: "system", content: "You are a terse SRE." },
        { role: "user", content: "Check billing status." },
      ],
      {
        maxTokens: 512,
        temperature: 0.2,
        tools: {
          lookup_status: {
            description: "Lookup service health",
            parameters: z.object({ service: z.string() }),
            execute: async ({ service }: { service: string }) => ({ service, ok: true }),
          },
        },
      },
      {
        AWS_REGION: "eu-central-1",
        AWS_BEARER_TOKEN_BEDROCK: "br_test_token",
      },
      {
        toolJsonSchema: toolParametersJsonSchema,
        fetchImpl: mockFetch,
      },
    );

    expect(result.text).toBe("Billing service is healthy.");
    expect(result.usage).toEqual({
      inputTokens: 300,
      outputTokens: 40,
      totalTokens: 340,
      cachedInputTokens: 40,
    });
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolResults).toEqual([
      { toolCallId: "tu-1", toolName: "lookup_status", output: { service: "billing", ok: true } },
    ]);

    expect(requests).toHaveLength(2);
    expect(requests[0].url).toBe(
      "https://bedrock-runtime.eu-central-1.amazonaws.com/model/us.anthropic.claude-sonnet-4-5-20250929-v1%3A0/converse",
    );
    expect(requests[0].headers.Authorization).toBe("Bearer br_test_token");
    expect(requests[0].body.system).toEqual([{ text: "You are a terse SRE." }]);
    expect(requests[0].body.toolConfig.tools[0].toolSpec.name).toBe("lookup_status");
    expect(requests[1].body.messages[2].content[0].toolResult).toMatchObject({
      toolUseId: "tu-1",
      status: "success",
    });
  });

  it("preserves colons in Bedrock model IDs through top-level generate()", async () => {
    const origFetch = globalThis.fetch;
    let capturedUrl = "";
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      capturedUrl = String(input);
      return new Response(
        JSON.stringify({
          stopReason: "end_turn",
          output: { message: { role: "assistant", content: [{ text: "ok" }] } },
          usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      const res = await generate(
        "bedrock:anthropic.claude-sonnet-4-5-20250929-v1:0",
        [{ role: "user", content: "ping" }],
        {
          env: {
            ORGOPS_LLM_STUB: "0",
            AWS_REGION: "us-west-2",
            AWS_BEARER_TOKEN_BEDROCK: "test-key",
          },
        },
      );
      expect(res.text).toBe("ok");
      expect(capturedUrl).toBe(
        "https://bedrock-runtime.us-west-2.amazonaws.com/model/anthropic.claude-sonnet-4-5-20250929-v1%3A0/converse",
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
