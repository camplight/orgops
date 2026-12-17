import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { EventShapeDefinition } from "./event-shapes";

export type PluginToolDef = readonly [string, string, unknown];

export type PluginToolFamily = {
  name?: string;
  defs: PluginToolDef[];
  execute: (
    ctx: any,
    tool: string,
    args: Record<string, unknown>,
  ) => Promise<unknown>;
  isAvailable?: (agent: any) => boolean;
};

export type PluginTurnContext = {
  agentName: string;
  channelId: string;
  channelKind?: string;
  includeHistory: boolean;
  signal: AbortSignal;
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  getSecret: (key: string) => string | undefined;
};

export type PluginTurnCompleteContext = {
  agent: any;
  channelId: string;
  events: any[];
  outcome: "completed" | "failed" | "cancelled";
  error?: unknown;
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  emitEvent: (event: any) => Promise<void>;
};

export type PluginDrainContext = {
  inFlightBatches: Array<{ agent: any; channelId: string; events: any[] }>;
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  emitEvent: (event: any) => Promise<void>;
};

export type OrgOpsPlugin = {
  name: string;
  eventShapes?: EventShapeDefinition[];
  tools?: PluginToolFamily[];
  recoverableEventTypes?: string[];
  shouldHandleEvent?: (agent: any, event: any) => "allow" | "ignore" | "pass";
  shouldIsolateTurn?: (event: any) => boolean;
  contextAgentNames?: string[];
  replacesBridgeOrigin?: boolean;
  provideTurnContext?(ctx: PluginTurnContext): string | null | Promise<string | null>;
  onTurnComplete?: (ctx: PluginTurnCompleteContext) => Promise<void> | void;
  onDrain?: (ctx: PluginDrainContext) => Promise<void> | void;
};

const registeredPlugins: OrgOpsPlugin[] = [];
let loadedEnvKey: string | null = null;
let loadedEnvPlugins: OrgOpsPlugin[] = [];

export function parsePluginSpecs(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  return raw
    .split(/[,\n]/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function registerOrgOpsPlugin(plugin: OrgOpsPlugin): void {
  const existingIdx = registeredPlugins.findIndex((p) => p.name === plugin.name);
  if (existingIdx >= 0) {
    registeredPlugins[existingIdx] = plugin;
  } else {
    registeredPlugins.push(plugin);
  }
}

export function clearOrgOpsPlugins(): void {
  registeredPlugins.length = 0;
  loadedEnvKey = null;
  loadedEnvPlugins = [];
}

export function getRegisteredOrgOpsPlugins(): OrgOpsPlugin[] {
  return [...loadedEnvPlugins, ...registeredPlugins];
}

export async function loadOrgOpsPlugins(options?: {
  envValue?: string;
  baseDir?: string;
}): Promise<{ plugins: OrgOpsPlugin[]; errors: Array<{ spec: string; error: string }> }> {
  const envValue = options?.envValue ?? process.env.ORGOPS_PLUGINS ?? "";
  const baseDir = options?.baseDir ?? process.cwd();
  const cacheKey = `${baseDir}::${envValue}`;
  const errors: Array<{ spec: string; error: string }> = [];

  if (loadedEnvKey !== cacheKey) {
    const specs = parsePluginSpecs(envValue);
    const nextLoaded: OrgOpsPlugin[] = [];
    for (const spec of specs) {
      try {
        const importTarget =
          spec.startsWith(".") || isAbsolute(spec)
            ? pathToFileURL(resolve(baseDir, spec)).href
            : spec;
        const mod = (await import(importTarget)) as {
          default?: OrgOpsPlugin | (() => OrgOpsPlugin | Promise<OrgOpsPlugin>);
          plugin?: OrgOpsPlugin | (() => OrgOpsPlugin | Promise<OrgOpsPlugin>);
        };
        const candidate = mod.default ?? mod.plugin;
        const resolved =
          typeof candidate === "function" ? await candidate() : candidate;
        if (!resolved || typeof resolved !== "object" || typeof resolved.name !== "string") {
          errors.push({
            spec,
            error: "Plugin module must export a default or `plugin` object with a `name` string.",
          });
          continue;
        }
        nextLoaded.push(resolved);
      } catch (error) {
        errors.push({
          spec,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    loadedEnvPlugins = nextLoaded;
    loadedEnvKey = cacheKey;
  }

  return {
    plugins: getRegisteredOrgOpsPlugins(),
    errors,
  };
}

export function collectPluginEventShapes(
  plugins: OrgOpsPlugin[] = getRegisteredOrgOpsPlugins(),
): EventShapeDefinition[] {
  const shapes: EventShapeDefinition[] = [];
  for (const plugin of plugins) {
    if (Array.isArray(plugin.eventShapes)) {
      shapes.push(...plugin.eventShapes);
    }
  }
  return shapes;
}

export function collectPluginRecoverableEventTypes(
  plugins: OrgOpsPlugin[] = getRegisteredOrgOpsPlugins(),
): Set<string> {
  const types = new Set<string>();
  for (const plugin of plugins) {
    if (Array.isArray(plugin.recoverableEventTypes)) {
      for (const t of plugin.recoverableEventTypes) {
        if (typeof t === "string" && t.trim()) types.add(t.trim());
      }
    }
  }
  return types;
}
