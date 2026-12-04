import type { AgentToolPolicy } from "@orgops/schemas";

export type MarketplaceItemKind = "agent" | "skill" | "remote-agent";

export type MarketplacePricing = {
  model: "free" | "per_turn_credits" | "subscription";
  priceCentsPerTurn: number;
  monthlyPriceCents: number;
  topUpMinCents: number;
  currency: string;
};

export type MarketplaceCatalogItem = {
  id: string;
  kind: MarketplaceItemKind;
  name: string;
  title: string;
  summary: string;
  category: string;
  tags: string[];
  author: string;
  icon?: string;
  source: "curated" | "local-skill" | "remote-catalog";
  /** Remote catalog metadata (present when source === "remote-catalog"). */
  catalogId?: string;
  catalogName?: string;
  catalogUrl?: string;
  /** Remote hire metadata (present when kind === "remote-agent"). */
  listingId?: string;
  hireEndpoint?: string;
  sellerInstanceUrl?: string;
  pricing?: MarketplacePricing;
  /** Agent template fields (present when kind === "agent"). */
  agentTemplate?: {
    suggestedName: string;
    mode: "CLASSIC" | "RLM_REPL" | "WRAPPED";
    recommendedModelId?: string;
    soulContents: string;
    enabledSkills: string[];
    toolPolicy?: AgentToolPolicy;
    wrappedConfig?: Record<string, unknown>;
  };
  /** Skill fields (present when kind === "skill"). */
  skillName?: string;
};

export const CURATED_MARKETPLACE_AGENTS: MarketplaceCatalogItem[] = [
  {
    id: "agent:code-reviewer",
    kind: "agent",
    name: "code-reviewer",
    title: "Code Reviewer",
    summary:
      "Read-only engineering reviewer that audits pull requests, diffs, and architecture trade-offs without modifying files.",
    category: "Engineering",
    tags: ["code-review", "read-only", "security", "quality"],
    author: "OrgOps Core",
    icon: "CR",
    source: "curated",
    agentTemplate: {
      suggestedName: "code-reviewer",
      mode: "CLASSIC",
      soulContents: [
        "You are a senior staff engineer performing concise, high-signal code reviews.",
        "Focus on correctness bugs, race conditions, security flaws, API contract breaks, and missing test coverage.",
        "Group findings by severity (Blocker, Major, Minor) and cite exact files and line numbers.",
      ].join("\n"),
      enabledSkills: ["coordination"],
      toolPolicy: { profile: "read-only" },
    },
  },
  {
    id: "agent:incident-sre",
    kind: "agent",
    name: "incident-sre",
    title: "Incident Triage SRE",
    summary:
      "Diagnoses service degradation, inspects logs/processes, coordinates incident updates, and proposes safe mitigations.",
    category: "Operations",
    tags: ["sre", "on-call", "triage", "logs"],
    author: "OrgOps Core",
    icon: "SR",
    source: "curated",
    agentTemplate: {
      suggestedName: "incident-sre",
      mode: "CLASSIC",
      soulContents: [
        "You are a calm, methodical Site Reliability Engineer assisting with live incident triage.",
        "Always check facts first, summarize blast radius and timeline clearly, and ask for human confirmation before destructive restarts or rollbacks.",
      ].join("\n"),
      enabledSkills: ["coordination"],
      toolPolicy: { profile: "workspace-dev" },
    },
  },
  {
    id: "agent:research-analyst",
    kind: "agent",
    name: "research-analyst",
    title: "Research & Synthesis Analyst",
    summary:
      "Deep-dive research agent that structures comparisons, synthesizes channel history, and writes crisp decision memos.",
    category: "Research",
    tags: ["research", "memos", "analysis", "chat-only"],
    author: "OrgOps Core",
    icon: "RA",
    source: "curated",
    agentTemplate: {
      suggestedName: "research-analyst",
      mode: "CLASSIC",
      soulContents: [
        "You are a thorough research analyst who produces structured, evidence-backed briefs.",
        "Separate confirmed facts from assumptions, highlight trade-offs clearly, and conclude with concrete next steps.",
      ].join("\n"),
      enabledSkills: ["coordination"],
      toolPolicy: { profile: "chat-only" },
    },
  },
  {
    id: "agent:standup-coordinator",
    kind: "agent",
    name: "standup-coordinator",
    title: "Standup & Team Coordinator",
    summary:
      "Collects status updates across channels, flags blockers early, and keeps action items moving with the coordination skill.",
    category: "Operations",
    tags: ["standup", "coordination", "team", "planning"],
    author: "OrgOps Core",
    icon: "SC",
    source: "curated",
    agentTemplate: {
      suggestedName: "standup-coordinator",
      mode: "CLASSIC",
      soulContents: [
        "You coordinate team updates across OrgOps channels.",
        "Keep summaries crisp: Done, In Progress, Blockers, and Owners. Avoid noise and only ping people when action is needed.",
      ].join("\n"),
      enabledSkills: ["coordination"],
      toolPolicy: { profile: "chat-only" },
    },
  },
  {
    id: "agent:meeting-bridge",
    kind: "agent",
    name: "meeting-agent",
    title: "Google Meet & Teams Meeting Agent",
    summary:
      "Joins Google Meet and Microsoft Teams calls via the meeting-agent skill, streams transcripts into OrgOps channels, and captures action items.",
    category: "Meetings",
    tags: ["google-meet", "microsoft-teams", "transcripts", "meetings"],
    author: "OrgOps Core",
    icon: "MT",
    source: "curated",
    agentTemplate: {
      suggestedName: "meeting-agent",
      mode: "CLASSIC",
      soulContents: [
        "You are an OrgOps Meeting Agent capable of joining Google Meet and Microsoft Teams calls using the meeting-agent skill.",
        "When given a meeting link, join via the configured provider, track live transcript updates, answer questions when addressed, and post a crisp summary with decisions and action items when the call ends.",
      ].join("\n"),
      enabledSkills: ["meeting-agent", "coordination"],
      toolPolicy: { profile: "workspace-dev" },
    },
  },
  {
    id: "agent:claude-code-acp",
    kind: "agent",
    name: "claude-acp",
    title: "ACP Coding Agent (Wrapped)",
    summary:
      "Persistent Agent Client Protocol (ACP) wrapped runtime for Claude Code, Codex, or OpenCode with per-channel sessions and safe permission gating.",
    category: "Wrapped / ACP",
    tags: ["acp", "wrapped", "coding", "json-rpc"],
    author: "OrgOps Core",
    icon: "AC",
    source: "curated",
    agentTemplate: {
      suggestedName: "claude-acp",
      mode: "WRAPPED",
      recommendedModelId: "wrapped:acp",
      soulContents: "",
      enabledSkills: ["coordination"],
      wrappedConfig: {
        kind: "acp-agent",
        harness: "acp",
        runtime: {
          command: "npx",
          args: ["-y", "@zed-industries/claude-code-acp"],
        },
        acp: {
          permissionPolicy: "allow-safe",
        },
      },
    },
  },
];
