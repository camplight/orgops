import { describe, expect, it } from "vitest";
import { z } from "zod";
import { generateWithBedrock, toolParametersJsonSchema } from "./index";
import { buildBedrockToolNames, sanitizeBedrockToolName } from "./bedrock";

type Captured = { headers: Record<string, string>; body: any };

function converseResponse(content: unknown[], stopReason = "end_turn") {
  return new Response(
    JSON.stringify({
      output: { message: { role: "assistant", content } },
      stopReason,
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function capturingFetch(responses: Response[], captured: Captured[]): typeof fetch {
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    captured.push({
      headers: init?.headers as Record<string, string>,
      body: JSON.parse(String(init?.body)),
    });
    return responses.shift()!;
  }) as typeof fetch;
}

describe("Bedrock provider hardening", () => {
  it("signs with the AWS default credential chain when no token or static keys are set", async () => {
    const captured: Captured[] = [];
    let chainCalls = 0;
    const result = await generateWithBedrock(
      "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      [{ role: "user", content: "hi" }],
      {},
      { AWS_REGION: "eu-central-1" },
      {
        toolJsonSchema: toolParametersJsonSchema,
        fetchImpl: capturingFetch([converseResponse([{ text: "ok" }])], captured),
        now: () => new Date("2026-12-18T00:00:00Z"),
        defaultCredentials: async () => {
          chainCalls += 1;
          return { accessKeyId: "ASIAROLE", secretAccessKey: "role-secret", sessionToken: "role-session" };
        },
      },
    );
    expect(result.text).toBe("ok");
    expect(chainCalls).toBe(1);
    const headers = captured[0]!.headers;
    expect(headers.Authorization ?? headers.authorization).toContain("Credential=ASIAROLE/");
    expect(headers["X-Amz-Security-Token"] ?? headers["x-amz-security-token"]).toBe("role-session");
  });

  it("explains the missing credentials when the default chain fails", async () => {
    await expect(
      generateWithBedrock(
        "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
        [{ role: "user", content: "hi" }],
        {},
        { AWS_REGION: "eu-central-1" },
        {
          toolJsonSchema: toolParametersJsonSchema,
          fetchImpl: capturingFetch([], []),
          defaultCredentials: async () => {
            throw new Error("Could not load credentials from any providers");
          },
        },
      ),
    ).rejects.toThrow(/AWS_BEARER_TOKEN_BEDROCK.*default chain.*Could not load credentials/);
  });

  it("drops temperature for Claude models that reject it and keeps it for older ones", async () => {
    for (const [model, expected] of [
      ["us.anthropic.claude-opus-4-7-v1:0", undefined],
      ["us.anthropic.claude-sonnet-4-5-20250929-v1:0", 0.2],
    ] as const) {
      const captured: Captured[] = [];
      await generateWithBedrock(
        model,
        [{ role: "user", content: "hi" }],
        { temperature: 0.2, maxTokens: 100 },
        { AWS_BEARER_TOKEN_BEDROCK: "br_test" },
        {
          toolJsonSchema: toolParametersJsonSchema,
          fetchImpl: capturingFetch([converseResponse([{ text: "ok" }])], captured),
        },
      );
      expect(captured[0]!.body.inferenceConfig.temperature).toBe(expected);
      expect(captured[0]!.body.inferenceConfig.maxTokens).toBe(100);
    }
  });

  it("rewrites invalid tool names before replaying them to Bedrock", async () => {
    const captured: Captured[] = [];
    const result = await generateWithBedrock(
      "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      [
        { role: "user", content: "check" },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "old-1", toolName: "functions.lookup status", input: {} }],
        } as any,
        {
          role: "tool",
          content: [
            { type: "tool-result", toolCallId: "old-1", toolName: "functions.lookup status", output: { type: "text", value: "x" } },
          ],
        } as any,
        { role: "user", content: "again" },
      ],
      {
        tools: {
          lookup_status: {
            description: "Lookup",
            parameters: z.object({}),
            execute: async () => ({ ok: true }),
          },
        },
      },
      { AWS_BEARER_TOKEN_BEDROCK: "br_test" },
      {
        toolJsonSchema: toolParametersJsonSchema,
        fetchImpl: capturingFetch(
          [
            converseResponse(
              [{ toolUse: { toolUseId: "tu-1", name: "functions.lookup_status", input: {} } }],
              "tool_use",
            ),
            converseResponse([{ text: "done" }]),
          ],
          captured,
        ),
      },
    );
    expect(result.text).toBe("done");
    const toolNames = (body: any) =>
      body.messages.flatMap((m: any) => m.content).filter((b: any) => b.toolUse).map((b: any) => b.toolUse.name);
    expect(toolNames(captured[0]!.body)).toEqual(["functions_lookup_status"]);
    expect(toolNames(captured[1]!.body)).toEqual(["functions_lookup_status", "functions_lookup_status"]);
  });

  it("offers tools with names Bedrock rejects and runs them under their own name", async () => {
    const captured: Captured[] = [];
    const calls: unknown[] = [];
    const result = await generateWithBedrock(
      "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      [
        { role: "user", content: "review" },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "old-1", toolName: "forge.review", input: {} }],
        } as any,
        {
          role: "tool",
          content: [
            { type: "tool-result", toolCallId: "old-1", toolName: "forge.review", output: { type: "text", value: "x" } },
          ],
        } as any,
        { role: "user", content: "again" },
      ],
      {
        tools: {
          "forge.review": {
            description: "Review",
            parameters: z.object({}),
            execute: async (input: unknown) => {
              calls.push(input);
              return { ok: true };
            },
          },
        },
      },
      { AWS_BEARER_TOKEN_BEDROCK: "br_test" },
      {
        toolJsonSchema: toolParametersJsonSchema,
        fetchImpl: capturingFetch(
          [
            converseResponse([{ toolUse: { toolUseId: "tu-1", name: "forge_review", input: { pr: 1 } } }], "tool_use"),
            converseResponse([{ text: "done" }]),
          ],
          captured,
        ),
      },
    );
    expect(captured[0]!.body.toolConfig.tools.map((tool: any) => tool.toolSpec.name)).toEqual(["forge_review"]);
    const replayed = (body: any) =>
      body.messages.flatMap((m: any) => m.content).filter((b: any) => b.toolUse).map((b: any) => b.toolUse.name);
    expect(replayed(captured[0]!.body)).toEqual(["forge_review"]);
    expect(calls).toEqual([{ pr: 1 }]);
    expect(result.toolCalls?.map((call: any) => call.toolName)).toEqual(["forge.review"]);
    expect(result.text).toBe("done");
  });

  it("keeps valid tool names and suffixes rewritten names that collide", () => {
    const names = buildBedrockToolNames(["forge.review", "forge_review", "forge review"]);
    expect(names.toWire("forge_review")).toBe("forge_review");
    expect(names.toWire("forge.review")).toBe("forge_review_2");
    expect(names.toWire("forge review")).toBe("forge_review_3");
    expect(names.toOriginal("forge_review_2")).toBe("forge.review");
    expect(names.toOriginal("hallucinated_tool")).toBe("hallucinated_tool");
    expect(names.toWire("x".repeat(80))).toHaveLength(64);
  });

  it("limits sanitized names to Bedrock's 64 allowed characters", () => {
    expect(sanitizeBedrockToolName("a.b c/d")).toBe("a_b_c_d");
    expect(sanitizeBedrockToolName("x".repeat(80))).toHaveLength(64);
    expect(sanitizeBedrockToolName("")).toBe("tool");
    expect(sanitizeBedrockToolName("valid_name-1")).toBe("valid_name-1");
  });
});
