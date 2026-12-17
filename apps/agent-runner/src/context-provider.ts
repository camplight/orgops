import { getRegisteredOrgOpsPlugins, type OrgOpsPlugin, type PluginTurnContext } from "@orgops/schemas";

type Provider = OrgOpsPlugin & Required<Pick<OrgOpsPlugin, "provideTurnContext">>;
type Input = Omit<PluginTurnContext, "signal" | "getSecret"> & {
  signal?: AbortSignal;
  injectionEnv: Record<string, string>;
};

export function providersForAgent(agentName: string) {
  return getRegisteredOrgOpsPlugins().filter((plugin): plugin is Provider =>
    typeof plugin.provideTurnContext === "function" &&
    (plugin.contextAgentNames === undefined || plugin.contextAgentNames.includes(agentName)),
  );
}

async function requestContext(provider: Provider, input: Input) {
  if (input.signal?.aborted) return;
  const start = performance.now();
  const timeout = new AbortController();
  const signal = input.signal ? AbortSignal.any([input.signal, timeout.signal]) : timeout.signal;
  const timer = setTimeout(() => timeout.abort(), 1500);
  let status = "error";
  try {
    // Race separately: a plugin may ignore its signal and never settle.
    const aborted = new Promise<null>(resolve => {
      signal.addEventListener("abort", () => resolve(null), { once: true });
    });
    const { agentName, channelId, channelKind, includeHistory, apiFetch, injectionEnv } = input;
    const context = await Promise.race([
      aborted,
      provider.provideTurnContext({
        agentName, channelId, channelKind, includeHistory, apiFetch, signal,
        getSecret: key => Object.hasOwn(injectionEnv, key) ? injectionEnv[key] : undefined,
      }),
    ]);
    if (signal.aborted) return;
    if (typeof context !== "string" || !context.trim()) {
      status = "empty";
      return;
    }
    status = "ok";
    return context;
  } catch {
    return;
  } finally {
    clearTimeout(timer);
    if (signal.aborted) status = timeout.signal.aborted ? "timeout" : "cancelled";
    console.info("[context-provider]", { status, durationMs: Math.round(performance.now() - start) });
  }
}

/** Returns untrusted plugin text, in registration order, without prompt framing. */
export async function loadProviderContext(input: Input, matching = providersForAgent(input.agentName)): Promise<string[]> {
  const results = await Promise.all(matching.map(p => requestContext(p, input)));
  let remaining = 16_000;
  const contexts: string[] = [];
  for (const context of results) {
    if (!context) continue;
    const size = Buffer.byteLength(context);
    if (size > remaining) continue;
    remaining -= size;
    contexts.push(context);
  }
  return contexts;
}
