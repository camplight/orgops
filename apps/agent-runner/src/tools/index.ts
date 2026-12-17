import type { LlmTool } from "@orgops/llm";
import { getRegisteredOrgOpsPlugins, isToolAllowedByPolicy } from "@orgops/schemas";
import { createWrapExecute, toolDefToLlmTool, type ToolDef } from "./types";
import { shellToolDefs, execute as executeShell } from "./shell";
import { fsToolDefs, execute as executeFs } from "./fs";
import { eventsToolDefs, execute as executeEvents } from "./events";
import { channelToolDefs, execute as executeChannels } from "./channels";
import { memoryToolDefs, execute as executeMemory } from "./memory";
import { agentsToolDefs, execute as executeAgents } from "./agents";
import type { ExecuteContext, RunnerToolDeps } from "./types";
export type { ExecuteContext, RunnerToolDeps };

const builtinToolDefs: ToolDef[] = [
  ...shellToolDefs,
  ...fsToolDefs,
  ...eventsToolDefs,
  ...channelToolDefs,
  ...agentsToolDefs,
  ...memoryToolDefs,
];

export const ALL_BUILTIN_TOOL_NAMES = builtinToolDefs.map(([name]) => name);

function collectPluginToolFamilies(agent: unknown) {
  const families = [];
  for (const plugin of getRegisteredOrgOpsPlugins()) {
    if (!Array.isArray(plugin.tools)) continue;
    for (const family of plugin.tools) {
      if (family.isAvailable && !family.isAvailable(agent)) continue;
      families.push(family);
    }
  }
  return families;
}

export function createRunnerTools(
  deps: RunnerToolDeps,
): Record<string, LlmTool> {
  const wrapExecute = createWrapExecute(deps);
  const pluginFamilies = collectPluginToolFamilies(deps.agent);
  const combinedDefs: ToolDef[] = [
    ...builtinToolDefs,
    ...pluginFamilies.flatMap((family) => family.defs as unknown as ToolDef[]),
  ];
  const duplicate = combinedDefs.find(
    (def, idx) => combinedDefs.findIndex((candidate) => candidate[0] === def[0]) !== idx,
  );
  if (duplicate) {
    throw new Error(`Duplicate tool name: ${duplicate[0]}`);
  }
  const permittedDefs = combinedDefs.filter(([name]) =>
    isToolAllowedByPolicy(name, deps.agent.toolPolicy),
  );
  return Object.fromEntries(permittedDefs.map((def) => toolDefToLlmTool(def, wrapExecute)));
}

export async function executeTool(
  ctx: ExecuteContext,
  tool: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (!isToolAllowedByPolicy(tool, ctx.agent.toolPolicy)) {
    return {
      error: `Tool "${tool}" is not permitted by this agent's toolPolicy.`,
    };
  }
  if (tool.startsWith("shell_")) return executeShell(ctx, tool, args);
  if (tool.startsWith("fs_")) return executeFs(ctx, tool, args);
  if (tool.startsWith("events_")) return executeEvents(ctx, tool, args);
  if (tool.startsWith("channels_")) return executeChannels(ctx, tool, args);
  if (tool.startsWith("agents_")) return executeAgents(ctx, tool, args);
  if (tool.startsWith("memory_")) return executeMemory(ctx, tool, args);

  const pluginFamilies = collectPluginToolFamilies(ctx.agent);
  for (const family of pluginFamilies) {
    if (family.defs.some(([name]) => name === tool)) {
      return family.execute(ctx, tool, args);
    }
  }

  return { error: `Unknown tool: ${tool}` };
}
