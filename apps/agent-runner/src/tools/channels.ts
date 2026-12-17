import { z } from "zod";
import { channelContext, readChannelContext, visibleChannels } from "../channel-context";
import { isAgentSubscribed, type ChannelRecord } from "../models/channel";
import type { ExecuteContext, ToolDef } from "./types";

const required = z.string().trim().min(1);
const target = z.object({ channelId: required.optional() }).strict();
const branch = target.extend({
  name: required,
  eventId: required.optional(),
  description: z.string().optional(),
});
const merge = target.extend({ sourceChannelId: required, summary: required });

export const channelToolDefs = [
  ["channels_fork", "Create a child for parallel work from channelId (default current), optionally anchored at eventId.", branch],
  ["channels_split", "Hand off work into a child of channelId (default current). Does not move or rewrite history.", branch],
  ["channels_merge", "Post a summary from sourceChannelId to channelId (default current). No history is replayed.", merge],
  ["channels_context", "Inspect channelId (default current), its participants, origin and related channels.", target],
  ["channels_children", "List visible children of channelId (default current).", target],
  ["channels_subscribe", "Subscribe yourself to a public group by channelId (default current).", target],
  ["channels_leave", "Unsubscribe yourself from channelId (default current).", target],
] satisfies ToolDef[];

export async function execute(ctx: ExecuteContext, tool: string, args: Record<string, unknown>) {
  const schema = channelToolDefs.find(([name]) => name === tool)?.[2];
  if (!schema) return { error: `Unknown tool: ${tool}` };
  const parsed = schema.safeParse(args);
  if (!parsed.success) return { error: parsed.error.message };
  const { channelId = ctx.channelId, ...body } = parsed.data;
  if (!channelId) return { error: "Provide channelId outside a channel turn." };
  const agentName = ctx.agent.name;
  const headers = { "x-orgops-agent-name": agentName };
  const channels: ChannelRecord[] = await (await ctx.apiFetch("/api/channels", { headers })).json();
  const visible = visibleChannels(channels, agentName);
  const channel = visible.find((item) => item.id === channelId);
  if (!channel || (tool !== "channels_subscribe" && !isAgentSubscribed(channel, agentName))) {
    return { error: "Channel unavailable to this agent." };
  }
  if (tool === "channels_context") return readChannelContext((path) => ctx.apiFetch(path, { headers }), channel, visible);
  if (tool === "channels_children") {
    const { children, childCount } = channelContext(channel, visible);
    return { channelId, children, childCount };
  }
  // An ordinary fork of a bridge is internal; it never inherits the outbound
  // destination. Leave bridge subscriptions and external delivery to the connector.
  if (channel.kind === "INTEGRATION_BRIDGE" && tool !== "channels_fork" && tool !== "channels_split") {
    return { error: "Integration channels are managed by integrations." };
  }
  const post = (action: string, body: unknown) =>
    ctx.apiFetch(`/api/channels/${encodeURIComponent(channelId)}/${action}`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  if (tool === "channels_fork" || tool === "channels_split") {
    const kind = tool === "channels_split" ? "split" : "fork";
    const response = await post("fork", { ...body, kind });
    const child = await response.json() as { id: string };
    return { channelId: child.id, parentChannelId: channelId, kind };
  }
  if (tool === "channels_merge" && "sourceChannelId" in body) {
    const { sourceChannelId } = body;
    const source = visible.find((item) => item.id === sourceChannelId);
    if (!source || !isAgentSubscribed(source, agentName) || source.kind === "INTEGRATION_BRIDGE" || source.id === channel.id) {
      return { error: "Merge requires membership in two distinct non-integration channels." };
    }
    await post("merge", body);
    return { ok: true, channelId, sourceChannelId };
  }
  if (tool !== "channels_leave" && tool !== "channels_subscribe") return { error: `Unknown tool: ${tool}` };
  await post(tool === "channels_leave" ? "unsubscribe" : "subscribe", {
    subscriberType: "AGENT", subscriberId: agentName,
  });
  return { ok: true, channelId, agentName };
}
