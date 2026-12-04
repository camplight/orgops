import { describe, expect, it } from "vitest";
import { createRunnerTools, executeTool } from "./index";
import { buildShellEnv } from "./shell";
import type { Agent } from "../types";
import type { ExecuteContext } from "./types";

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    name: "policy-agent",
    workspacePath: "/tmp/policy-agent",
    modelId: "openai:gpt-4o-mini",
    desiredState: "RUNNING",
    runtimeState: "RUNNING",
    ...overrides,
  };
}

function makeCtx(agent: Agent): ExecuteContext {
  return {
    agent,
    triggerEvent: { id: "e1", type: "message.created", payload: {}, source: "human:admin", channelId: "c1" },
    channelId: "c1",
    injectionEnv: {},
    apiFetch: async () => new Response("{}", { status: 200 }),
    emitEvent: async () => {},
    emitAudit: async () => {},
  };
}

function makeDeps(agent: Agent) {
  return {
    agent,
    event: { id: "e1", type: "message.created", payload: {}, source: "human:admin", channelId: "c1" },
    channelId: "c1",
    runTool: async () => ({}),
    apiFetch: async () => new Response("{}", { status: 200 }),
    emitEvent: async () => {},
  };
}

describe("toolPolicy restrictions (M3)", () => {
  it("keeps unrestricted tools when toolPolicy is null/undefined", () => {
    const tools = createRunnerTools(makeDeps(makeAgent({ toolPolicy: null })));
    expect(Object.keys(tools)).toContain("shell_run");
    expect(Object.keys(tools)).toContain("events_emit");
    expect(Object.keys(tools)).toContain("agents_create");
  });

  it("restricts tools for named preset and fails closed on unknown policy", async () => {
    const commsAgent = makeAgent({ toolPolicy: "comms" });
    const commsTools = createRunnerTools(makeDeps(commsAgent));
    expect(Object.keys(commsTools)).toContain("events_emit");
    expect(Object.keys(commsTools)).toContain("agents_search");
    expect(Object.keys(commsTools)).not.toContain("shell_run");
    expect(Object.keys(commsTools)).not.toContain("agents_create");

    const blocked = (await executeTool(makeCtx(commsAgent), "shell_run", { cmd: "echo hi" })) as { error?: string };
    expect(blocked.error).toContain("not permitted");

    const unknownAgent = makeAgent({ toolPolicy: "nonexistent-future-profile" });
    const unknownTools = createRunnerTools(makeDeps(unknownAgent));
    expect(Object.keys(unknownTools)).toEqual([]);
  });

  it("prevents restricted agents from widening child or self toolPolicy", async () => {
    const delegateAgent = makeAgent({ toolPolicy: "delegate" });
    const createWider = (await executeTool(makeCtx(delegateAgent), "agents_create", {
      name: "child-1",
      toolPolicy: null,
    })) as { error?: string };
    expect(createWider.error).toContain("wider");

    const selfUpdate = (await executeTool(makeCtx(delegateAgent), "agents_update", {
      agentName: "policy-agent",
      toolPolicy: null,
    })) as { error?: string };
    expect(selfUpdate.error).toContain("Cannot modify toolPolicy");
  });
});

describe("shellEnvPolicy allowlist/denylist (S1)", () => {
  it("strips provider and master secrets by default, preserves ORGOPS_RUNNER_TOKEN for skills, and respects explicit allow/deny policy", () => {
    const processEnv = {
      PATH: "/usr/bin",
      OPENAI_API_KEY: "sk-provider",
      ORGOPS_MASTER_KEY: "master-secret",
      ORGOPS_RUNNER_TOKEN: "runner-secret",
      CUSTOM_FOO: "foo-val",
      CUSTOM_BAR: "bar-val",
    };

    const defaultEnv = buildShellEnv({
      processEnv,
      agentEnv: { ORGOPS_AGENT_NAME: "a1" },
      injectionEnv: { PKG_SECRET: "pkg-val" },
      explicitEnv: {},
      policy: null,
    });
    expect(defaultEnv.OPENAI_API_KEY).toBeUndefined();
    expect(defaultEnv.ORGOPS_MASTER_KEY).toBeUndefined();
    expect(defaultEnv.ORGOPS_RUNNER_TOKEN).toBe("runner-secret");
    expect(defaultEnv.PKG_SECRET).toBe("pkg-val");
    expect(defaultEnv.CUSTOM_FOO).toBe("foo-val");

    const policyEnv = buildShellEnv({
      processEnv,
      agentEnv: { ORGOPS_AGENT_NAME: "a1" },
      injectionEnv: { PKG_SECRET: "pkg-val", BLOCKED_KEY: "nope" },
      explicitEnv: {},
      policy: {
        allowedKeys: ["OPENAI_API_KEY", "CUSTOM_*", "PKG_*"],
        deniedKeys: ["CUSTOM_BAR", "BLOCKED_*"],
      },
    });
    expect(policyEnv.OPENAI_API_KEY).toBe("sk-provider");
    expect(policyEnv.CUSTOM_FOO).toBe("foo-val");
    expect(policyEnv.CUSTOM_BAR).toBeUndefined();
    expect(policyEnv.PKG_SECRET).toBe("pkg-val");
    expect(policyEnv.BLOCKED_KEY).toBeUndefined();
    expect(policyEnv.ORGOPS_RUNNER_TOKEN).toBeUndefined();
    expect(policyEnv.ORGOPS_MASTER_KEY).toBeUndefined();
  });
});
