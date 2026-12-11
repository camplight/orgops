import { useEffect, useMemo, useRef, useState } from "react";
import type {
  Agent,
  AgentWorkspaceFileResponse,
  AgentWorkspaceListResponse,
  EventRow,
  FederationInstance,
  RunnerNode,
  SkillMeta,
  WorkspacePublication
} from "../types";
import { Button, Card, Input, SelectAutocomplete, Textarea } from "../components/ui";
import { useEscapeKey } from "../hooks/useEscapeKey";
import { formatTimestamp } from "../utils/formatTimestamp";

type AgentForm = {
  name: string;
  modelId: string;
  agentRole: "STANDARD" | "SYSTEM";
  visibility: "PUBLIC" | "PRIVATE";
  mode: "CLASSIC" | "RLM_REPL" | "WRAPPED";
  llmStyle: "DO" | "THINK";
  openaiCompatibleReasoningEffort: "" | "minimal" | "low" | "medium" | "high";
  memoryContextMode: "PER_CHANNEL_CROSS_CHANNEL" | "FULL_CHANNEL_EVENTS" | "OFF";
  emitAuditEvents: boolean;
  streamReplies: boolean;
  llmCallTimeoutMs: string;
  contextSessionGapMs: string;
  workspacePath: string;
  allowOutsideWorkspace: boolean;
  assignedRunnerId: string;
  soulContents: string;
  enabledSkills: string[];
  alwaysPreloadedSkills: string[];
  wrappedConfigJson: string;
  wrappedConfig?: Record<string, unknown>;
  // M3 Tool Policy
  toolPolicyProfile: string;
  toolPolicyAllow: string;
  toolPolicyDeny: string;
  toolPolicy?: Agent["toolPolicy"];
  // S1 Shell Env Policy
  shellEnvAllowedKeys: string;
  shellEnvDeniedKeys: string;
  shellEnvInheritProcessEnv: boolean;
  shellEnvPolicy?: Agent["shellEnvPolicy"];
  // B5 Model Router
  modelRouterEnabled: boolean;
  modelRouterKind: "llm" | "system-one" | "http";
  modelRouterBrokerModel: string;
  modelRouterBrokerUrl: string;
  modelRouterSecretKey: string;
  modelRouterMinConfidence: string;
  modelRouterTimeoutMs: string;
  modelRouterCandidatesText: string;
  modelRouterInstructions: string;
  modelRouterFallbackModelId: string;
  modelRouter?: Agent["modelRouter"];
};

const DEFAULT_WRAPPED_CONFIG = JSON.stringify(
  {
    kind: "custom",
    harness: "command",
    runtime: {
      command: 'printf "%s" "$ORGOPS_WRAPPED_MESSAGE"',
      parse: "text",
      timeoutMs: 600000
    },
    session: {
      scope: "per-channel"
    }
  },
  null,
  2
);

const DEFAULT_AGENT_FORM: AgentForm = {
  name: "",
  modelId: "openai:gpt-4o-mini",
  agentRole: "STANDARD",
  visibility: "PUBLIC",
  mode: "CLASSIC",
  llmStyle: "DO",
  openaiCompatibleReasoningEffort: "",
  memoryContextMode: "PER_CHANNEL_CROSS_CHANNEL",
  emitAuditEvents: true,
  streamReplies: false,
  llmCallTimeoutMs: "",
  contextSessionGapMs: "",
  workspacePath: ".orgops-data/workspaces/default",
  allowOutsideWorkspace: false,
  assignedRunnerId: "",
  soulContents: "",
  enabledSkills: [],
  alwaysPreloadedSkills: [],
  wrappedConfigJson: DEFAULT_WRAPPED_CONFIG,
  toolPolicyProfile: "",
  toolPolicyAllow: "",
  toolPolicyDeny: "",
  shellEnvAllowedKeys: "",
  shellEnvDeniedKeys: "",
  shellEnvInheritProcessEnv: true,
  modelRouterEnabled: false,
  modelRouterKind: "llm",
  modelRouterBrokerModel: "openai:gpt-4o-mini",
  modelRouterBrokerUrl: "",
  modelRouterSecretKey: "",
  modelRouterMinConfidence: "",
  modelRouterTimeoutMs: "5000",
  modelRouterCandidatesText: "",
  modelRouterInstructions: "",
  modelRouterFallbackModelId: ""
};

function parseListInput(value: string): string[] {
  return value
    .split(/[\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function buildToolPolicyPayload(form: AgentForm): Agent["toolPolicy"] {
  const profile = form.toolPolicyProfile.trim();
  const allow = parseListInput(form.toolPolicyAllow);
  const deny = parseListInput(form.toolPolicyDeny);
  if (!profile && allow.length === 0 && deny.length === 0) return null;
  return {
    ...(profile ? { profile } : {}),
    ...(allow.length > 0 ? { allow } : {}),
    ...(deny.length > 0 ? { deny } : {}),
  };
}

function buildShellEnvPolicyPayload(form: AgentForm): Agent["shellEnvPolicy"] {
  const allowedKeys = parseListInput(form.shellEnvAllowedKeys);
  const deniedKeys = parseListInput(form.shellEnvDeniedKeys);
  if (
    allowedKeys.length === 0 &&
    deniedKeys.length === 0 &&
    form.shellEnvInheritProcessEnv
  ) {
    return null;
  }
  return {
    ...(allowedKeys.length > 0 ? { allowedKeys } : {}),
    ...(deniedKeys.length > 0 ? { deniedKeys } : {}),
    inheritProcessEnv: form.shellEnvInheritProcessEnv,
  };
}

function buildModelRouterPayload(form: AgentForm): Agent["modelRouter"] {
  if (!form.modelRouterEnabled) return null;
  const candidates = form.modelRouterCandidatesText
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [modelIdRaw, labelRaw, notesRaw] = line.split("|").map((p) => p.trim());
      return {
        modelId: modelIdRaw ?? "",
        ...(labelRaw ? { label: labelRaw } : {}),
        ...(notesRaw ? { notes: notesRaw } : {}),
      };
    })
    .filter((c) => c.modelId.length > 0);
  if (candidates.length === 0) {
    throw new Error("Model router requires at least one candidate model (one per line).");
  }
  const timeoutMsRaw = form.modelRouterTimeoutMs.trim();
  const timeoutMs = timeoutMsRaw ? parseOptionalPositiveIntInput(timeoutMsRaw, "Router timeout") : null;
  const secretKey = form.modelRouterSecretKey.trim() || undefined;
  let broker: NonNullable<Agent["modelRouter"]>["broker"];
  if (form.modelRouterKind === "llm") {
    const modelId = form.modelRouterBrokerModel.trim();
    if (!modelId) throw new Error("Model router broker modelId is required for llm adapter.");
    broker = { kind: "llm", modelId, ...(timeoutMs ? { timeoutMs } : {}) };
  } else if (form.modelRouterKind === "system-one") {
    const model = form.modelRouterBrokerModel.trim();
    if (!model) throw new Error("Model router broker model is required for system-one adapter.");
    const minConfidenceNum = form.modelRouterMinConfidence.trim()
      ? Number(form.modelRouterMinConfidence.trim())
      : undefined;
    if (
      minConfidenceNum !== undefined &&
      (!Number.isFinite(minConfidenceNum) || minConfidenceNum < 0 || minConfidenceNum > 1)
    ) {
      throw new Error("Router minConfidence must be a number between 0 and 1.");
    }
    broker = {
      kind: "system-one",
      model,
      ...(form.modelRouterBrokerUrl.trim() ? { baseUrl: form.modelRouterBrokerUrl.trim() } : {}),
      ...(secretKey ? { secretKey } : {}),
      ...(minConfidenceNum !== undefined ? { minConfidence: minConfidenceNum } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
    };
  } else {
    const url = form.modelRouterBrokerUrl.trim();
    if (!url) throw new Error("Model router broker URL is required for http adapter.");
    broker = {
      kind: "http",
      url,
      ...(secretKey ? { secretKey } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
    };
  }
  return {
    enabled: true,
    broker,
    candidates,
    ...(form.modelRouterInstructions.trim() ? { instructions: form.modelRouterInstructions.trim() } : {}),
    ...(form.modelRouterFallbackModelId.trim()
      ? { fallbackModelId: form.modelRouterFallbackModelId.trim() }
      : {}),
  };
}

function parseOptionalPositiveIntInput(
  value: string,
  fieldName: string
): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${fieldName} must be a positive integer when provided.`);
  }
  return Math.floor(parsed);
}

function stringifyWrappedConfig(value: unknown) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return JSON.stringify(value, null, 2);
  }
  return DEFAULT_WRAPPED_CONFIG;
}

function parseWrappedConfigJson(value: string): Record<string, unknown> {
  const trimmed = value.trim();
  if (!trimmed) return {};
  const parsed = JSON.parse(trimmed);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Wrapped config must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

function readWrappedDisplayValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

const LOCAL_TRANSFER_TARGET = "local";
const UNASSIGNED_RUNNER = "unassigned";

function formatAgentSkills(agent: Pick<Agent, "enabledSkills" | "alwaysPreloadedSkills">) {
  const enabled = agent.enabledSkills ?? [];
  if (enabled.length === 0) return "—";
  const preloaded = new Set(agent.alwaysPreloadedSkills ?? []);
  return enabled
    .map((name) => (preloaded.has(name) ? `${name} (preload)` : name))
    .join(", ");
}

function formatAgentModelLabel(agent: Agent): string {
  if ((agent.mode ?? "CLASSIC") !== "WRAPPED") return agent.modelId ?? "-";
  const config = agent.wrappedConfig ?? {};
  const kind = readWrappedDisplayValue(config.kind);
  const name = readWrappedDisplayValue(config.name);
  const harness = readWrappedDisplayValue(config.harness) ?? readWrappedDisplayValue(config.transport);
  return `wrapped: ${kind ?? name ?? harness ?? "custom"}`;
}

function defaultPublicationPublicPath(agentName: string, sourcePath: string) {
  const folderName = sourcePath.split("/").filter(Boolean).at(-1) ?? "site";
  return `/agents/${agentName}/${folderName}/`;
}

type AgentsScreenProps = {
  agents: Agent[];
  runners: RunnerNode[];
  skills: SkillMeta[];
  federationInstances?: FederationInstance[];
  onCreateAgent: (agent: Record<string, unknown>) => Promise<void>;
  onUpdateAgent: (name: string, agent: Record<string, unknown>) => Promise<void>;
  onDeleteAgent: (name: string) => Promise<void>;
  onCopyAgent?: (
    sourceName: string,
    input: {
      name: string;
      assignedRunnerId?: string | null;
      copyChannelMemberships?: boolean;
      federationInstanceId?: string;
    }
  ) => Promise<void>;
  onMoveAgent?: (
    name: string,
    input: { assignedRunnerId?: string | null; federationInstanceId?: string; name?: string }
  ) => Promise<void>;
  onStartAgent: (name: string) => Promise<void>;
  onStopAgent: (name: string) => Promise<void>;
  onCleanupAgentWorkspace: (name: string) => Promise<void>;
  loadAgentCrossMemory: (
    name: string
  ) => Promise<{ recent: string; full: string; updatedAtRecent?: number; updatedAtFull?: number }>;
  loadAgentEvents: (name: string) => Promise<EventRow[]>;
  loadAgentWorkspace: (
    name: string,
    path?: string
  ) => Promise<AgentWorkspaceListResponse>;
  loadAgentWorkspaceFile: (
    name: string,
    path: string
  ) => Promise<AgentWorkspaceFileResponse>;
  loadAgentSystemPrompt: (
    name: string
  ) => Promise<{
    found: boolean;
    promptText?: string;
    error?: string;
    createdAt?: number;
    channelId?: string | null;
    modelId?: string | null;
    triggerEventId?: string | null;
  }>;
  onDownloadAgentWorkspaceFile: (name: string, path: string) => void;
  loadAgentPublications: (name: string) => Promise<WorkspacePublication[]>;
  onSaveAgentPublication: (
    name: string,
    input: {
      id?: string;
      slug?: string;
      publicPath: string;
      sourcePath: string;
      title?: string;
      enabled: boolean;
      authType: "PUBLIC" | "PASSWORD";
      password?: string;
    }
  ) => Promise<WorkspacePublication>;
  onDeleteAgentPublication: (id: string) => Promise<void>;
  focusAgentName?: string | null;
  onFocusAgentApplied?: () => void;
  drawerOnly?: boolean;
};

export function AgentsScreen({
  agents,
  runners,
  skills,
  federationInstances = [],
  onCreateAgent,
  onUpdateAgent,
  onDeleteAgent,
  onCopyAgent,
  onMoveAgent,
  onStartAgent,
  onStopAgent,
  onCleanupAgentWorkspace,
  loadAgentCrossMemory,
  loadAgentEvents,
  loadAgentWorkspace,
  loadAgentWorkspaceFile,
  loadAgentSystemPrompt,
  onDownloadAgentWorkspaceFile,
  loadAgentPublications,
  onSaveAgentPublication,
  onDeleteAgentPublication,
  focusAgentName,
  onFocusAgentApplied,
  drawerOnly = false
}: AgentsScreenProps) {
  const [selectedAgentName, setSelectedAgentName] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [activeTab, setActiveTab] = useState<"details" | "events" | "workspace">(
    "details"
  );
  const [form, setForm] = useState<AgentForm>(DEFAULT_AGENT_FORM);
  const [isFormDirty, setIsFormDirty] = useState(false);
  const [saveStatus, setSaveStatus] = useState<{
    kind: "success" | "error";
    message: string;
  } | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isTogglingRuntime, setIsTogglingRuntime] = useState(false);
  const [isDeletingAgent, setIsDeletingAgent] = useState(false);
  const [isCopyingAgent, setIsCopyingAgent] = useState(false);
  const [isMovingAgent, setIsMovingAgent] = useState(false);
  const [transferMode, setTransferMode] = useState<"copy" | "move" | null>(null);
  const [transferName, setTransferName] = useState("");
  const [transferTargetId, setTransferTargetId] = useState(LOCAL_TRANSFER_TARGET);
  const [transferRunnerId, setTransferRunnerId] = useState(UNASSIGNED_RUNNER);
  const [transferCopyMemberships, setTransferCopyMemberships] = useState(true);
  const [transferError, setTransferError] = useState<string | null>(null);
  const [agentEvents, setAgentEvents] = useState<EventRow[]>([]);
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [eventsLoading, setEventsLoading] = useState(false);
  const [workspaceData, setWorkspaceData] = useState<AgentWorkspaceListResponse | null>(
    null
  );
  const [workspaceLoading, setWorkspaceLoading] = useState(false);
  const [workspacePublications, setWorkspacePublications] = useState<WorkspacePublication[]>([]);
  const [publicationsLoading, setPublicationsLoading] = useState(false);
  const [publicationSaving, setPublicationSaving] = useState(false);
  const [publicationDrawerOpen, setPublicationDrawerOpen] = useState(false);
  const [publicationForm, setPublicationForm] = useState({
    id: "",
    slug: "",
    publicPath: "",
    sourcePath: ".",
    title: "",
    enabled: true,
    authType: "PUBLIC" as "PUBLIC" | "PASSWORD",
    password: ""
  });
  const [fileLoadingPath, setFileLoadingPath] = useState<string | null>(null);
  const [openFile, setOpenFile] = useState<AgentWorkspaceFileResponse | null>(null);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [crossMemoryDrawerOpen, setCrossMemoryDrawerOpen] = useState(false);
  const [systemPromptDrawerOpen, setSystemPromptDrawerOpen] = useState(false);
  const [systemPromptLoading, setSystemPromptLoading] = useState(false);
  const [systemPromptError, setSystemPromptError] = useState<string | null>(null);
  const [systemPromptText, setSystemPromptText] = useState("");
  const [systemPromptMeta, setSystemPromptMeta] = useState<{
    createdAt?: number;
    channelId?: string | null;
    modelId?: string | null;
    triggerEventId?: string | null;
  } | null>(null);
  const [crossMemoryLoading, setCrossMemoryLoading] = useState(false);
  const [crossMemoryError, setCrossMemoryError] = useState<string | null>(null);
  const [crossMemory, setCrossMemory] = useState<{
    recent: string;
    full: string;
    updatedAtRecent?: number;
    updatedAtFull?: number;
  } | null>(null);
  const crossMemoryCacheRef = useRef<
    Map<string, { recent: string; full: string; updatedAtRecent?: number; updatedAtFull?: number }>
  >(new Map());
  const systemPromptCacheRef = useRef<
    Map<
      string,
      {
        promptText: string;
        createdAt?: number;
        channelId?: string | null;
        modelId?: string | null;
        triggerEventId?: string | null;
      }
    >
  >(new Map());

  const selectedAgent = useMemo(
    () => agents.find((agent) => agent.name === selectedAgentName) ?? null,
    [agents, selectedAgentName]
  );
  const configurableSkills = useMemo(() => {
    const byName = new Map(skills.map((skill) => [skill.name, skill]));
    for (const name of [...form.enabledSkills, ...form.alwaysPreloadedSkills]) {
      if (!byName.has(name)) {
        byName.set(name, {
          name,
          description: "Enabled on this agent",
          path: name
        });
      }
    }
    return [...byName.values()];
  }, [form.alwaysPreloadedSkills, form.enabledSkills, skills]);
  const selectedEvent = useMemo(
    () => agentEvents.find((event) => event.id === selectedEventId) ?? null,
    [agentEvents, selectedEventId]
  );
  const publicAgents = agents.filter((agent) => agent.visibility !== "PRIVATE");
  const privateAgents = agents.filter((agent) => agent.visibility === "PRIVATE");
  const drawerOpen = Boolean(selectedAgent || isCreating);
  const eventDetailsDrawerOpen = activeTab === "events" && Boolean(selectedEvent);
  const isWrappedMode = form.mode === "WRAPPED";
  const workspaceSegments =
    workspaceData && workspaceData.path !== "."
      ? workspaceData.path.split("/").filter(Boolean)
      : [];
  const publishedSourcePaths = useMemo(
    () => new Set(workspacePublications.filter((item) => item.enabled).map((item) => item.sourcePath)),
    [workspacePublications]
  );
  const headerValidationMessage =
    !form.name.trim()
      ? "Name is required."
      : !isWrappedMode && !form.modelId.trim()
        ? "Model is required."
        : !form.workspacePath.trim()
          ? "Workspace directory is required."
          : null;
  const wrappedConfigValidationMessage = useMemo(() => {
    if (form.mode !== "WRAPPED") return null;
    try {
      parseWrappedConfigJson(form.wrappedConfigJson);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : "Wrapped config must be valid JSON.";
    }
  }, [form.mode, form.wrappedConfigJson]);

  useEffect(() => {
    if (isCreating) return;
    if (!selectedAgent) return;
    if (isFormDirty) return;
    setForm({
      name: selectedAgent.name,
      modelId: selectedAgent.modelId ?? "openai:gpt-4o-mini",
      agentRole: selectedAgent.agentRole === "SYSTEM" ? "SYSTEM" : "STANDARD",
      visibility: selectedAgent.visibility === "PRIVATE" ? "PRIVATE" : "PUBLIC",
      mode: selectedAgent.mode ?? "CLASSIC",
      llmStyle: selectedAgent.llmStyle === "THINK" ? "THINK" : "DO",
      openaiCompatibleReasoningEffort:
        selectedAgent.openaiCompatibleReasoningEffort ?? "",
      memoryContextMode:
        selectedAgent.memoryContextMode === "PER_CHANNEL_CROSS_CHANNEL" ||
        selectedAgent.memoryContextMode === "FULL_CHANNEL_EVENTS" ||
        selectedAgent.memoryContextMode === "OFF"
          ? selectedAgent.memoryContextMode
          : "PER_CHANNEL_CROSS_CHANNEL",
      emitAuditEvents: selectedAgent.emitAuditEvents !== false,
      streamReplies: selectedAgent.streamReplies === true,
      llmCallTimeoutMs:
        selectedAgent.llmCallTimeoutMs && selectedAgent.llmCallTimeoutMs > 0
          ? String(selectedAgent.llmCallTimeoutMs)
          : "",
      contextSessionGapMs:
        selectedAgent.contextSessionGapMs && selectedAgent.contextSessionGapMs > 0
          ? String(selectedAgent.contextSessionGapMs)
          : "",
      workspacePath:
        selectedAgent.workspacePath ??
        `.orgops-data/workspaces/${selectedAgent.name}`,
      allowOutsideWorkspace: Boolean(selectedAgent.allowOutsideWorkspace),
      assignedRunnerId: selectedAgent.assignedRunnerId ?? "",
      soulContents: selectedAgent.soulContents ?? "",
      enabledSkills: selectedAgent.enabledSkills ?? [],
      alwaysPreloadedSkills: selectedAgent.alwaysPreloadedSkills ?? [],
      wrappedConfigJson: stringifyWrappedConfig(selectedAgent.wrappedConfig),
      toolPolicyProfile:
        typeof selectedAgent.toolPolicy === "string"
          ? selectedAgent.toolPolicy
          : selectedAgent.toolPolicy?.profile ?? "",
      toolPolicyAllow:
        selectedAgent.toolPolicy && typeof selectedAgent.toolPolicy === "object"
          ? (selectedAgent.toolPolicy.allow ?? []).join(", ")
          : "",
      toolPolicyDeny:
        selectedAgent.toolPolicy && typeof selectedAgent.toolPolicy === "object"
          ? (selectedAgent.toolPolicy.deny ?? []).join(", ")
          : "",
      shellEnvAllowedKeys: (selectedAgent.shellEnvPolicy?.allowedKeys ?? []).join(", "),
      shellEnvDeniedKeys: (selectedAgent.shellEnvPolicy?.deniedKeys ?? []).join(", "),
      shellEnvInheritProcessEnv: selectedAgent.shellEnvPolicy?.inheritProcessEnv !== false,
      modelRouterEnabled: Boolean(selectedAgent.modelRouter && selectedAgent.modelRouter.enabled !== false),
      modelRouterKind: selectedAgent.modelRouter?.broker?.kind ?? "llm",
      modelRouterBrokerModel:
        selectedAgent.modelRouter?.broker?.kind === "llm"
          ? selectedAgent.modelRouter.broker.modelId
          : selectedAgent.modelRouter?.broker?.kind === "system-one"
            ? selectedAgent.modelRouter.broker.model
            : "openai:gpt-4o-mini",
      modelRouterBrokerUrl:
        selectedAgent.modelRouter?.broker?.kind === "http"
          ? selectedAgent.modelRouter.broker.url
          : selectedAgent.modelRouter?.broker?.kind === "system-one"
            ? selectedAgent.modelRouter.broker.baseUrl ?? ""
            : "",
      modelRouterSecretKey:
        selectedAgent.modelRouter?.broker?.kind === "system-one" ||
        selectedAgent.modelRouter?.broker?.kind === "http"
          ? selectedAgent.modelRouter.broker.secretKey ?? ""
          : "",
      modelRouterMinConfidence:
        selectedAgent.modelRouter?.broker?.kind === "system-one" &&
        selectedAgent.modelRouter.broker.minConfidence !== undefined
          ? String(selectedAgent.modelRouter.broker.minConfidence)
          : "",
      modelRouterTimeoutMs: selectedAgent.modelRouter?.broker?.timeoutMs
        ? String(selectedAgent.modelRouter.broker.timeoutMs)
        : "5000",
      modelRouterCandidatesText: (selectedAgent.modelRouter?.candidates ?? [])
        .map((c) => [c.modelId, c.label ?? "", c.notes ?? ""].filter(Boolean).join(" | "))
        .join("\n"),
      modelRouterInstructions: selectedAgent.modelRouter?.instructions ?? "",
      modelRouterFallbackModelId: selectedAgent.modelRouter?.fallbackModelId ?? ""
    });
  }, [isCreating, selectedAgent, isFormDirty]);

  useEffect(() => {
    if (!focusAgentName) return;
    if (!agents.some((agent) => agent.name === focusAgentName)) return;
    setSelectedAgentName(focusAgentName);
    setIsCreating(false);
    setActiveTab("details");
    setIsFormDirty(false);
    setSaveStatus(null);
    setPanelError(null);
    setSelectedEventId(null);
    setOpenFile(null);
    setCrossMemoryDrawerOpen(false);
    setSystemPromptDrawerOpen(false);
    setSystemPromptLoading(false);
    setSystemPromptError(null);
    setSystemPromptText("");
    setSystemPromptMeta(null);
    onFocusAgentApplied?.();
  }, [agents, focusAgentName, onFocusAgentApplied]);

  useEffect(() => {
    if (!selectedAgent || isCreating) {
      setAgentEvents([]);
      setSelectedEventId(null);
      setWorkspaceData(null);
      setWorkspacePublications([]);
      setPublicationDrawerOpen(false);
      setOpenFile(null);
      setCrossMemoryDrawerOpen(false);
      setSystemPromptDrawerOpen(false);
      setSystemPromptLoading(false);
      setSystemPromptError(null);
      setSystemPromptText("");
      setSystemPromptMeta(null);
      setCrossMemory(null);
      setCrossMemoryError(null);
      setCrossMemoryLoading(false);
      return;
    }
    setPanelError(null);
  }, [selectedAgent, isCreating]);

  const handleNewAgent = () => {
    setSelectedAgentName(null);
    setIsCreating(true);
    setActiveTab("details");
    setForm(DEFAULT_AGENT_FORM);
    setIsFormDirty(false);
    setSaveStatus(null);
    setPanelError(null);
    setSelectedEventId(null);
    setOpenFile(null);
    setWorkspacePublications([]);
    setPublicationDrawerOpen(false);
    setCrossMemoryDrawerOpen(false);
    setSystemPromptDrawerOpen(false);
    setSystemPromptLoading(false);
    setSystemPromptError(null);
    setSystemPromptText("");
    setSystemPromptMeta(null);
  };

  const handleSelectAgent = (name: string) => {
    setSelectedAgentName(name);
    setIsCreating(false);
    setActiveTab("details");
    setIsFormDirty(false);
    setSaveStatus(null);
    setPanelError(null);
    setSelectedEventId(null);
    setOpenFile(null);
    setCrossMemoryDrawerOpen(false);
    setSystemPromptDrawerOpen(false);
    setSystemPromptLoading(false);
    setSystemPromptError(null);
    setSystemPromptText("");
    setSystemPromptMeta(null);
    setTransferMode(null);
    setPublicationDrawerOpen(false);
  };

  const closeDrawer = () => {
    setSelectedAgentName(null);
    setIsCreating(false);
    setSaveStatus(null);
    setPanelError(null);
    setSelectedEventId(null);
    setOpenFile(null);
    setCrossMemoryDrawerOpen(false);
    setTransferMode(null);
  };

  useEscapeKey(
    drawerOpen ||
      eventDetailsDrawerOpen ||
      crossMemoryDrawerOpen ||
      systemPromptDrawerOpen ||
      publicationDrawerOpen ||
      transferMode !== null ||
      Boolean(openFile),
    () => {
      if (transferMode) {
        setTransferMode(null);
        return;
      }
      if (publicationDrawerOpen) {
        setPublicationDrawerOpen(false);
        return;
      }
      if (systemPromptDrawerOpen) {
        setSystemPromptDrawerOpen(false);
        return;
      }
      if (crossMemoryDrawerOpen) {
        setCrossMemoryDrawerOpen(false);
        return;
      }
      if (openFile) {
        setOpenFile(null);
        return;
      }
      if (eventDetailsDrawerOpen) {
        setSelectedEventId(null);
        return;
      }
      if (drawerOpen) {
        closeDrawer();
      }
    }
  );

  const openEventsTab = async () => {
    if (!selectedAgent) return;
    setActiveTab("events");
    setPanelError(null);
    setEventsLoading(true);
    try {
      const data = await loadAgentEvents(selectedAgent.name);
      setAgentEvents(data);
      setSelectedEventId((prev) =>
        prev && data.some((event) => event.id === prev) ? prev : null
      );
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to load agent events.";
      setPanelError(message);
    } finally {
      setEventsLoading(false);
    }
  };

  const openWorkspacePath = async (path = ".") => {
    if (!selectedAgent) return;
    setActiveTab("workspace");
    setPanelError(null);
    setWorkspaceLoading(true);
    try {
      const data = await loadAgentWorkspace(selectedAgent.name, path);
      setWorkspaceData(data);
      const publications = await loadAgentPublications(selectedAgent.name);
      setWorkspacePublications(publications);
      const proposedSourcePath = data.path === "." ? "" : data.path;
      setPublicationForm((prev) => ({
        ...prev,
        publicPath:
          prev.publicPath ||
          (proposedSourcePath
            ? defaultPublicationPublicPath(selectedAgent.name, proposedSourcePath)
            : ""),
        sourcePath: proposedSourcePath
      }));
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Failed to load workspace contents.";
      setPanelError(message);
    } finally {
      setWorkspaceLoading(false);
    }
  };

  const refreshWorkspacePublications = async () => {
    if (!selectedAgent) return;
    setPublicationsLoading(true);
    try {
      const publications = await loadAgentPublications(selectedAgent.name);
      setWorkspacePublications(publications);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to load workspace publications.";
      setPanelError(message);
    } finally {
      setPublicationsLoading(false);
    }
  };

  const openPublicationDrawer = async (sourcePath?: string) => {
    if (!selectedAgent) return;
    const proposedSourcePath =
      sourcePath && sourcePath !== "."
        ? sourcePath
        : workspaceData?.path && workspaceData.path !== "."
          ? workspaceData.path
          : "";
    setPublicationDrawerOpen(true);
    setPanelError(null);
    setPublicationForm((prev) => ({
      ...prev,
      id: "",
      slug: "",
      publicPath:
        proposedSourcePath
          ? defaultPublicationPublicPath(selectedAgent.name, proposedSourcePath)
          : prev.publicPath,
      sourcePath: proposedSourcePath,
      title: "",
      enabled: true,
      authType: "PUBLIC",
      password: ""
    }));
    await refreshWorkspacePublications();
  };

  const handleEditPublication = (publication: WorkspacePublication) => {
    setPublicationForm({
      id: publication.id,
      slug: publication.slug,
      publicPath: publication.publicPath,
      sourcePath: publication.sourcePath,
      title: publication.title ?? "",
      enabled: publication.enabled,
      authType: publication.authType,
      password: ""
    });
  };

  const handleSavePublication = async () => {
    if (!selectedAgent || !publicationForm.publicPath.trim() || !publicationForm.sourcePath.trim()) {
      return;
    }
    setPublicationSaving(true);
    setPanelError(null);
    try {
      const saved = await onSaveAgentPublication(selectedAgent.name, {
        id: publicationForm.id || undefined,
        slug: publicationForm.slug.trim() || undefined,
        publicPath: publicationForm.publicPath.trim(),
        sourcePath: publicationForm.sourcePath.trim(),
        title: publicationForm.title.trim() || undefined,
        enabled: publicationForm.enabled,
        authType: publicationForm.authType,
        password: publicationForm.password.trim() || undefined
      });
      setWorkspacePublications((prev) => {
        const without = prev.filter((publication) => publication.id !== saved.id);
        return [saved, ...without].sort((left, right) => right.updatedAt - left.updatedAt);
      });
      setPublicationForm({
        id: "",
        slug: "",
        publicPath:
          selectedAgent && workspaceData?.path && workspaceData.path !== "."
            ? defaultPublicationPublicPath(selectedAgent.name, workspaceData.path)
            : "",
        sourcePath: workspaceData?.path && workspaceData.path !== "." ? workspaceData.path : "",
        title: "",
        enabled: true,
        authType: "PUBLIC",
        password: ""
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to save workspace publication.";
      setPanelError(message);
    } finally {
      setPublicationSaving(false);
    }
  };

  const handleDeletePublication = async (publication: WorkspacePublication) => {
    const confirmed = confirm(`Delete publication ${publication.agentName}/${publication.slug}?`);
    if (!confirmed) return;
    setPanelError(null);
    try {
      await onDeleteAgentPublication(publication.id);
      setWorkspacePublications((prev) => prev.filter((item) => item.id !== publication.id));
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to delete workspace publication.";
      setPanelError(message);
    }
  };

  const handleOpenWorkspaceEntry = async (entry: AgentWorkspaceListResponse["entries"][number]) => {
    if (!selectedAgent) return;
    if (entry.kind === "directory") {
      await openWorkspacePath(entry.path);
      return;
    }
    if (!entry.isTextFile) {
      onDownloadAgentWorkspaceFile(selectedAgent.name, entry.path);
      return;
    }
    setPanelError(null);
    setFileLoadingPath(entry.path);
    try {
      const file = await loadAgentWorkspaceFile(selectedAgent.name, entry.path);
      setOpenFile(file);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to load file.";
      setPanelError(message);
    } finally {
      setFileLoadingPath(null);
    }
  };

  const refreshCrossMemory = async (agentName: string) => {
    try {
      setCrossMemoryLoading(true);
      setCrossMemoryError(null);
      const data = await loadAgentCrossMemory(agentName);
      crossMemoryCacheRef.current.set(agentName, data);
      setCrossMemory(data);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to load cross-channel memory.";
      setCrossMemoryError(message);
    } finally {
      setCrossMemoryLoading(false);
    }
  };

  const openCrossMemoryDrawer = async () => {
    if (!selectedAgent) return;
    setCrossMemoryDrawerOpen(true);
    setCrossMemoryError(null);
    const cached = crossMemoryCacheRef.current.get(selectedAgent.name);
    if (cached) {
      setCrossMemory(cached);
      setCrossMemoryLoading(false);
      return;
    }
    await refreshCrossMemory(selectedAgent.name);
  };

  const openSystemPromptDrawer = async () => {
    if (!selectedAgent) return;
    setSystemPromptDrawerOpen(true);
    setSystemPromptError(null);
    const cached = systemPromptCacheRef.current.get(selectedAgent.name);
    if (cached) {
      setSystemPromptText(cached.promptText);
      setSystemPromptMeta({
        createdAt: cached.createdAt,
        channelId: cached.channelId,
        modelId: cached.modelId,
        triggerEventId: cached.triggerEventId
      });
      setSystemPromptLoading(false);
      return;
    }
    setSystemPromptLoading(true);
    try {
      const data = await loadAgentSystemPrompt(selectedAgent.name);
      if (!data.found || !data.promptText?.trim()) {
        setSystemPromptText("");
        setSystemPromptMeta(null);
        setSystemPromptError(
          data.error ??
            "No composed prompt found yet for this agent. Wait for the next agent turn, then refresh."
        );
        return;
      }
      const payload = {
        promptText: data.promptText,
        createdAt: data.createdAt,
        channelId: data.channelId,
        modelId: data.modelId,
        triggerEventId: data.triggerEventId
      };
      systemPromptCacheRef.current.set(selectedAgent.name, payload);
      setSystemPromptText(payload.promptText);
      setSystemPromptMeta({
        createdAt: payload.createdAt,
        channelId: payload.channelId,
        modelId: payload.modelId,
        triggerEventId: payload.triggerEventId
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to load composed system prompt.";
      setSystemPromptError(message);
    } finally {
      setSystemPromptLoading(false);
    }
  };

  const handleSubmit = async () => {
    if (!form.name.trim() || (!isWrappedMode && !form.modelId.trim()) || !form.workspacePath.trim()) {
      return;
    }
    setIsSubmitting(true);
    setSaveStatus(null);
    try {
      const llmCallTimeoutMs = isWrappedMode
        ? null
        : parseOptionalPositiveIntInput(form.llmCallTimeoutMs, "LLM call timeout");
      const contextSessionGapMs = isWrappedMode
        ? null
        : parseOptionalPositiveIntInput(form.contextSessionGapMs, "Context session gap");
      const wrappedConfig =
        isWrappedMode ? parseWrappedConfigJson(form.wrappedConfigJson) : {};
      const modelId = isWrappedMode ? "wrapped:none" : form.modelId.trim();
      const memoryContextMode = isWrappedMode ? "OFF" : form.memoryContextMode;
      const emitAuditEvents = isWrappedMode ? true : form.emitAuditEvents;
      const streamReplies = form.mode === "CLASSIC" ? form.streamReplies : false;
      const soulContents = isWrappedMode ? "" : form.soulContents;
      const enabledSkills = form.enabledSkills;
      const alwaysPreloadedSkills = isWrappedMode ? [] : form.alwaysPreloadedSkills;
      const allowOutsideWorkspace = isWrappedMode ? false : form.allowOutsideWorkspace;
      const toolPolicy = isWrappedMode ? null : buildToolPolicyPayload(form);
      const shellEnvPolicy = isWrappedMode ? null : buildShellEnvPolicyPayload(form);
      const modelRouter = isWrappedMode ? null : buildModelRouterPayload(form);
      if (isCreating) {
        const normalizedName = form.name.trim();
        await onCreateAgent({
          ...form,
          name: normalizedName,
          modelId,
          visibility: form.visibility,
          mode: form.mode,
          memoryContextMode,
          emitAuditEvents,
          streamReplies,
          llmCallTimeoutMs: llmCallTimeoutMs === null ? "" : String(llmCallTimeoutMs),
          contextSessionGapMs:
            contextSessionGapMs === null ? "" : String(contextSessionGapMs),
          workspacePath: form.workspacePath.trim(),
          allowOutsideWorkspace,
          assignedRunnerId: form.assignedRunnerId.trim(),
          soulContents,
          enabledSkills,
          alwaysPreloadedSkills,
          wrappedConfigJson: JSON.stringify(wrappedConfig),
          wrappedConfig,
          toolPolicy,
          shellEnvPolicy,
          modelRouter
        });
        setIsCreating(false);
        setSelectedAgentName(normalizedName);
        setActiveTab("details");
        setIsFormDirty(false);
        setSaveStatus({
          kind: "success",
          message: `Agent "${normalizedName}" was saved successfully.`
        });
        return;
      }
      if (!selectedAgent) return;
      await onUpdateAgent(selectedAgent.name, {
        modelId,
          agentRole: form.agentRole,
        visibility: form.visibility,
        mode: form.mode,
        llmStyle: form.llmStyle,
        openaiCompatibleReasoningEffort:
          form.openaiCompatibleReasoningEffort,
        memoryContextMode,
        emitAuditEvents,
        streamReplies,
        llmCallTimeoutMs: llmCallTimeoutMs === null ? "" : String(llmCallTimeoutMs),
        contextSessionGapMs:
          contextSessionGapMs === null ? "" : String(contextSessionGapMs),
        workspacePath: form.workspacePath.trim(),
        allowOutsideWorkspace,
        assignedRunnerId: form.assignedRunnerId.trim(),
        soulContents,
        enabledSkills,
        alwaysPreloadedSkills,
        wrappedConfigJson: JSON.stringify(wrappedConfig),
        wrappedConfig,
        toolPolicy,
        shellEnvPolicy,
        modelRouter
      });
      setIsFormDirty(false);
      setSaveStatus({
        kind: "success",
        message: `Agent "${selectedAgent.name}" was saved successfully.`
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to save agent.";
      setSaveStatus({ kind: "error", message });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleToggleRuntime = async () => {
    if (!selectedAgent) return;
    const isRunning = selectedAgent.runtimeState === "RUNNING";
    setIsTogglingRuntime(true);
    setSaveStatus(null);
    try {
      if (isRunning) {
        await onStopAgent(selectedAgent.name);
      } else {
        await onStartAgent(selectedAgent.name);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to update agent state.";
      setSaveStatus({ kind: "error", message });
    } finally {
      setIsTogglingRuntime(false);
    }
  };

  const handleDeleteAgent = async () => {
    if (!selectedAgent) return;
    const agentName = selectedAgent.name;
    const confirmed = window.confirm(
      `Delete agent "${agentName}"? This removes its runtime state, memory, and channel memberships. This cannot be undone.`
    );
    if (!confirmed) return;
    setIsDeletingAgent(true);
    setSaveStatus(null);
    setPanelError(null);
    try {
      await onDeleteAgent(agentName);
      crossMemoryCacheRef.current.delete(agentName);
      systemPromptCacheRef.current.delete(agentName);
      setSelectedAgentName(null);
      setIsCreating(false);
      setActiveTab("details");
      setForm(DEFAULT_AGENT_FORM);
      setIsFormDirty(false);
      setAgentEvents([]);
      setSelectedEventId(null);
      setWorkspaceData(null);
      setOpenFile(null);
      setCrossMemoryDrawerOpen(false);
      setSystemPromptDrawerOpen(false);
      setCrossMemory(null);
      setSystemPromptText("");
      setSystemPromptMeta(null);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to delete agent.";
      setSaveStatus({ kind: "error", message });
    } finally {
      setIsDeletingAgent(false);
    }
  };

  const openTransferDrawer = (mode: "copy" | "move") => {
    if (!selectedAgent) return;
    setTransferMode(mode);
    setTransferName(mode === "copy" ? `${selectedAgent.name}-copy` : selectedAgent.name);
    setTransferTargetId(LOCAL_TRANSFER_TARGET);
    setTransferRunnerId(selectedAgent.assignedRunnerId || UNASSIGNED_RUNNER);
    setTransferCopyMemberships(mode === "copy");
    setTransferError(null);
  };

  const destinationOptions = useMemo(
    () => [
      {
        id: LOCAL_TRANSFER_TARGET,
        label: "This instance",
        meta: "Stay on this OrgOps"
      },
      ...federationInstances
        .filter((instance) => instance.baseUrl.trim())
        .map((instance) => ({
          id: instance.id,
          label: instance.name,
          meta: instance.baseUrl
        }))
    ],
    [federationInstances]
  );

  const runnerOptions = useMemo(
    () => [
      { id: UNASSIGNED_RUNNER, label: "Unassigned", meta: "No runner" },
      ...runners.map((runner) => ({
        id: runner.id,
        label: runner.displayName || runner.id,
        meta: `${runner.online ? "online" : "offline"}${runner.hostname ? ` · ${runner.hostname}` : ""}`
      }))
    ],
    [runners]
  );

  const submitTransfer = async () => {
    if (!selectedAgent || !transferMode) return;
    const targetName = transferName.trim();
    if (!targetName) {
      setTransferError("Name is required.");
      return;
    }
    const isRemote = transferTargetId !== LOCAL_TRANSFER_TARGET;
    const assignedRunnerId =
      !isRemote && transferRunnerId !== UNASSIGNED_RUNNER ? transferRunnerId : null;
    if (transferMode === "copy") {
      if (!onCopyAgent) return;
      if (targetName === selectedAgent.name) {
        setTransferError("Copied agent name must differ from the source.");
        return;
      }
      setIsCopyingAgent(true);
      setTransferError(null);
      try {
        await onCopyAgent(selectedAgent.name, {
          name: targetName,
          assignedRunnerId,
          copyChannelMemberships: isRemote ? false : transferCopyMemberships,
          ...(isRemote ? { federationInstanceId: transferTargetId } : {})
        });
        if (!isRemote) {
          setSelectedAgentName(targetName);
          setIsCreating(false);
          setActiveTab("details");
        }
        setTransferMode(null);
        setSaveStatus({
          kind: "success",
          message: isRemote
            ? `Agent "${selectedAgent.name}" was copied to ${destinationOptions.find((option) => option.id === transferTargetId)?.label ?? "the peer"}.`
            : `Agent "${selectedAgent.name}" was copied to "${targetName}".`
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Failed to copy agent.";
        setTransferError(message);
      } finally {
        setIsCopyingAgent(false);
      }
      return;
    }
    if (!onMoveAgent) return;
    setIsMovingAgent(true);
    setTransferError(null);
    try {
      await onMoveAgent(selectedAgent.name, {
        assignedRunnerId,
        ...(isRemote
          ? { federationInstanceId: transferTargetId, name: targetName }
          : {})
      });
      if (isRemote) setSelectedAgentName(null);
      setTransferMode(null);
      setSaveStatus({
        kind: "success",
        message: isRemote
          ? `Agent "${selectedAgent.name}" was moved to ${destinationOptions.find((option) => option.id === transferTargetId)?.label ?? "the peer"}.`
          : `Agent "${selectedAgent.name}" was moved.`
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to move agent.";
      setTransferError(message);
    } finally {
      setIsMovingAgent(false);
    }
  };

  const toggleSkill = (skillName: string) => {
    setIsFormDirty(true);
    setSaveStatus(null);
    setForm((prev) => {
      const exists = prev.enabledSkills.includes(skillName);
      if (exists) {
        return {
          ...prev,
          enabledSkills: prev.enabledSkills.filter((name) => name !== skillName),
          alwaysPreloadedSkills: prev.alwaysPreloadedSkills.filter(
            (name) => name !== skillName
          )
        };
      }
      return { ...prev, enabledSkills: [...prev.enabledSkills, skillName] };
    });
  };

  const toggleAlwaysPreloadedSkill = (skillName: string) => {
    setIsFormDirty(true);
    setSaveStatus(null);
    setForm((prev) => {
      const isEnabled = prev.enabledSkills.includes(skillName);
      if (!isEnabled) {
        return {
          ...prev,
          enabledSkills: [...prev.enabledSkills, skillName],
          alwaysPreloadedSkills: [...prev.alwaysPreloadedSkills, skillName]
        };
      }
      const exists = prev.alwaysPreloadedSkills.includes(skillName);
      if (exists) {
        return {
          ...prev,
          alwaysPreloadedSkills: prev.alwaysPreloadedSkills.filter(
            (name) => name !== skillName
          )
        };
      }
      return {
        ...prev,
        alwaysPreloadedSkills: [...prev.alwaysPreloadedSkills, skillName]
      };
    });
  };

  const renderVisibilityBadge = (agent: Pick<Agent, "visibility">) => (
    <span
      className={`rounded px-1.5 py-0.5 text-[11px] ${
        agent.visibility === "PRIVATE"
          ? "border border-violet-700/70 bg-violet-950/40 text-violet-200"
          : "border border-slate-700 bg-slate-900 text-slate-300"
      }`}
    >
      {agent.visibility === "PRIVATE" ? "Private" : "Public"}
    </span>
  );

  const renderRoleBadge = (agent: Pick<Agent, "agentRole">) => (
    <span
      className={`rounded px-1.5 py-0.5 text-[11px] ${
        agent.agentRole === "SYSTEM"
          ? "border border-amber-700/70 bg-amber-950/40 text-amber-200"
          : "border border-slate-700 bg-slate-900 text-slate-300"
      }`}
    >
      {agent.agentRole === "SYSTEM" ? "System" : "Standard"}
    </span>
  );

  const renderAgentRows = (list: Agent[]) =>
    list.map((agent) => (
      <tr
        key={agent.name}
        className={`cursor-pointer border-b border-slate-900 align-top hover:bg-slate-900/40 ${
          selectedAgentName === agent.name && !isCreating ? "bg-slate-900/70" : ""
        }`}
        onClick={() => handleSelectAgent(agent.name)}
      >
        <td className="whitespace-nowrap px-2 py-2">
          {renderVisibilityBadge(agent)}
        </td>
        <td className="whitespace-nowrap px-2 py-2">
          {renderRoleBadge(agent)}
        </td>
        <td className="whitespace-nowrap px-2 py-2 text-slate-200">
          {agent.name}
        </td>
        <td className="whitespace-nowrap px-2 py-2 text-slate-300">
          {agent.runtimeState}
        </td>
        <td className="whitespace-nowrap px-2 py-2 text-slate-400">
          {agent.desiredState}
        </td>
        <td className="max-w-[220px] truncate px-2 py-2 text-slate-400">
          {formatAgentModelLabel(agent)}
        </td>
        <td className="whitespace-nowrap px-2 py-2 text-slate-400">
          {agent.mode ?? "CLASSIC"}
        </td>
        <td className="whitespace-nowrap px-2 py-2 text-slate-400">
          {agent.memoryContextMode ?? "PER_CHANNEL_CROSS_CHANNEL"}
        </td>
        <td className="whitespace-nowrap px-2 py-2 text-slate-400">
          {agent.assignedRunnerId ?? "-"}
        </td>
        <td className="max-w-[280px] truncate px-2 py-2 text-slate-400">
          {formatAgentSkills(agent)}
        </td>
        <td className="max-w-[420px] truncate px-2 py-2 text-slate-500">
          {agent.workspacePath ?? "-"}
        </td>
      </tr>
    ));

  return (
    <div className="space-y-4">
      {!drawerOnly ? (
      <Card title={`Agents (${agents.length})`}>
        <div className="mb-3 flex items-center justify-between gap-3">
          <div className="text-xs text-slate-500">
            Click an agent row to open details, events, and workspace.
          </div>
          <Button onClick={handleNewAgent}>New agent</Button>
        </div>
        <div className="space-y-6 overflow-x-auto">
          <div>
            <div className="mb-2 flex items-center gap-2 text-xs uppercase tracking-wide text-slate-500">
              <span>Public agents</span>
              <span className="rounded bg-slate-900 px-1.5 py-0.5 text-slate-400">
                {publicAgents.length}
              </span>
            </div>
          <table className="min-w-full text-sm">
            <thead>
              <tr className="border-b border-slate-800 text-left text-slate-300">
                <th className="px-2 py-2">Visibility</th>
                <th className="px-2 py-2">Role</th>
                <th className="px-2 py-2">Name</th>
                <th className="px-2 py-2">Runtime</th>
                <th className="px-2 py-2">Desired</th>
                <th className="px-2 py-2">Model</th>
                <th className="px-2 py-2">Mode</th>
                <th className="px-2 py-2">Memory Context</th>
                <th className="px-2 py-2">Runner</th>
                <th className="px-2 py-2">Skills</th>
                <th className="px-2 py-2">Workspace</th>
              </tr>
            </thead>
            <tbody>{renderAgentRows(publicAgents)}</tbody>
          </table>
          {publicAgents.length === 0 && (
            <div className="py-4 text-center text-slate-500">No public agents found.</div>
          )}
          </div>

          <div>
            <div className="mb-2 flex items-center gap-2 text-xs uppercase tracking-wide text-violet-300">
              <span>Private agents visible to you</span>
              <span className="rounded bg-violet-950/60 px-1.5 py-0.5 text-violet-200">
                {privateAgents.length}
              </span>
            </div>
            <table className="min-w-full text-sm">
              <thead>
                <tr className="border-b border-slate-800 text-left text-slate-300">
                  <th className="px-2 py-2">Visibility</th>
                  <th className="px-2 py-2">Role</th>
                  <th className="px-2 py-2">Name</th>
                  <th className="px-2 py-2">Runtime</th>
                  <th className="px-2 py-2">Desired</th>
                  <th className="px-2 py-2">Model</th>
                  <th className="px-2 py-2">Mode</th>
                  <th className="px-2 py-2">Memory Context</th>
                <th className="px-2 py-2">Runner</th>
                <th className="px-2 py-2">Skills</th>
                <th className="px-2 py-2">Workspace</th>
                </tr>
              </thead>
              <tbody>{renderAgentRows(privateAgents)}</tbody>
            </table>
            {privateAgents.length === 0 && (
              <div className="py-4 text-center text-slate-500">
                No private agents visible to you.
              </div>
            )}
          </div>

          {agents.length === 0 && (
            <div className="py-8 text-center text-slate-500">No agents found.</div>
          )}
        </div>
      </Card>
      ) : null}

      <div
        className={`fixed inset-0 z-40 bg-black/40 transition-opacity lg:left-56 ${
          drawerOpen ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0"
        }`}
        onClick={closeDrawer}
      />

      <aside
        className={`fixed bottom-0 right-0 top-0 z-50 w-full max-w-4xl border-l border-slate-800 bg-slate-950 shadow-2xl transition-transform duration-300 ${
          drawerOpen ? "translate-x-0" : "translate-x-full"
        }`}
        aria-hidden={!drawerOpen}
      >
        <div className="relative flex h-full flex-col">
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-800 px-4 py-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-100">
                {isCreating
                  ? "Create Agent"
                  : selectedAgent
                    ? `Agent: ${selectedAgent.name}`
                    : "Agent"}
              </h3>
              <p className="text-xs text-slate-500">
                {isCreating
                  ? "Set up a new agent."
                  : selectedAgent
                    ? `${selectedAgent.runtimeState} | ${formatAgentModelLabel(selectedAgent)} | ${
                        selectedAgent.visibility === "PRIVATE" ? "Private" : "Public"
                      }`
                    : "Select an agent row."}
              </p>
              {activeTab === "details" && (isCreating || selectedAgent) ? (
                <p
                  className={`mt-1 text-xs ${
                    saveStatus
                      ? saveStatus.kind === "success"
                        ? "text-emerald-300"
                        : "text-rose-400"
                      : headerValidationMessage
                        ? "text-amber-300"
                        : "text-slate-500"
                  }`}
                >
                  {saveStatus?.message ??
                    headerValidationMessage ??
                    (isFormDirty ? "Unsaved changes." : "No unsaved changes.")}
                </p>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              {activeTab === "details" && (isCreating || selectedAgent) ? (
                <>
                  <Button
                    onClick={handleSubmit}
                    disabled={
                      isSubmitting ||
                      (!isCreating && !isFormDirty) ||
                      !form.name.trim() ||
                      (!isWrappedMode && !form.modelId.trim()) ||
                      !form.workspacePath.trim() ||
                      Boolean(wrappedConfigValidationMessage)
                    }
                  >
                    {isSubmitting
                      ? isCreating
                        ? "Creating..."
                        : "Saving..."
                      : isCreating
                        ? "Create Agent"
                        : "Save Details"}
                  </Button>
                  {!isCreating && selectedAgent && (
                    <Button
                      variant="secondary"
                      onClick={handleToggleRuntime}
                      disabled={isTogglingRuntime}
                    >
                      {isTogglingRuntime
                        ? selectedAgent.runtimeState === "RUNNING"
                          ? "Stopping..."
                          : "Starting..."
                        : selectedAgent.runtimeState === "RUNNING"
                          ? "Stop"
                          : "Start"}
                    </Button>
                  )}
                  {!isCreating && selectedAgent && onCopyAgent ? (
                    <Button
                      variant="secondary"
                      onClick={() => openTransferDrawer("copy")}
                      disabled={isCopyingAgent}
                    >
                      {isCopyingAgent ? "Copying..." : "Copy"}
                    </Button>
                  ) : null}
                  {!isCreating && selectedAgent && onMoveAgent ? (
                    <Button
                      variant="secondary"
                      onClick={() => openTransferDrawer("move")}
                      disabled={isMovingAgent}
                    >
                      {isMovingAgent ? "Moving..." : "Move"}
                    </Button>
                  ) : null}
                </>
              ) : null}
              <Button
                type="button"
                variant="secondary"
                className="px-2 py-1 text-xs"
                onClick={closeDrawer}
              >
                Close
              </Button>
            </div>
          </div>

          <div className="flex shrink-0 gap-2 border-b border-slate-800 px-4 py-3">
            <Button
              variant={activeTab === "details" ? "primary" : "secondary"}
              className="px-3 py-1 text-xs"
              onClick={() => setActiveTab("details")}
            >
              Details
            </Button>
            <Button
              variant={activeTab === "events" ? "primary" : "secondary"}
              className="px-3 py-1 text-xs"
              onClick={openEventsTab}
              disabled={!selectedAgent}
            >
              Events
            </Button>
            <Button
              variant={activeTab === "workspace" ? "primary" : "secondary"}
              className="px-3 py-1 text-xs"
              onClick={() => openWorkspacePath(".")}
              disabled={!selectedAgent}
            >
              Workspace
            </Button>
          </div>

          <div className="min-h-0 flex-1 overflow-auto px-4 py-4">
            {activeTab === "details" && (
              <div className="space-y-4">
                {!isCreating && !selectedAgent ? (
                  <div className="text-sm text-slate-500">
                    Select an existing agent or create a new one.
                  </div>
                ) : (
                  <>
                    {!isWrappedMode && !isCreating && selectedAgent && (
                      <div className="rounded border border-slate-800 bg-slate-950 p-3">
                        <div className="flex items-center justify-between gap-2">
                          <div className="text-sm text-slate-300">Cross-Channel Memory</div>
                          <Button
                            type="button"
                            variant="secondary"
                            className="px-2 py-1 text-xs"
                            onClick={() => {
                              void openCrossMemoryDrawer();
                            }}
                          >
                            View memory
                          </Button>
                        </div>
                      </div>
                    )}
                    {!isWrappedMode ? (
                    <div className="rounded border border-slate-800 bg-slate-950 p-3">
                      <div className="flex items-center justify-between gap-2">
                        <div className="text-sm text-slate-300">System Prompt</div>
                        <Button
                          type="button"
                          variant="secondary"
                          className="px-2 py-1 text-xs"
                          onClick={() => {
                            void openSystemPromptDrawer();
                          }}
                          disabled={!selectedAgent}
                        >
                          View system prompt
                        </Button>
                      </div>
                    </div>
                    ) : null}
                    <div className="space-y-1">
                      <div className="text-sm text-slate-400">Name</div>
                      <Input
                        value={form.name}
                        disabled={!isCreating}
                        onChange={(e) => {
                          setIsFormDirty(true);
                          setSaveStatus(null);
                          setForm((prev) => ({ ...prev, name: e.target.value }));
                        }}
                        placeholder="Agent name"
                      />
                    </div>
                    {!isWrappedMode ? (
                    <div className="space-y-1">
                      <div className="text-sm text-slate-400">Model</div>
                      <Input
                        value={form.modelId}
                        onChange={(e) => {
                          setIsFormDirty(true);
                          setSaveStatus(null);
                          setForm((prev) => ({ ...prev, modelId: e.target.value }));
                        }}
                        placeholder="openai:gpt-4o-mini"
                      />
                    </div>
                    ) : null}
                    {!isWrappedMode &&
                    ["openai-compatible:", "openai_compatible:"].some((prefix) =>
                      form.modelId.trim().toLowerCase().startsWith(prefix)
                    ) ? (
                    <div className="space-y-1">
                      <div className="text-sm text-slate-400">Reasoning effort</div>
                      <select
                        value={form.openaiCompatibleReasoningEffort}
                        onChange={(e) => {
                          setIsFormDirty(true);
                          setSaveStatus(null);
                          setForm((prev) => ({
                            ...prev,
                            openaiCompatibleReasoningEffort: e.target.value as AgentForm["openaiCompatibleReasoningEffort"]
                          }));
                        }}
                        className="w-full rounded border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100"
                      >
                        <option value="">Host default</option>
                        <option value="minimal">Minimal</option>
                        <option value="low">Low</option>
                        <option value="medium">Medium</option>
                        <option value="high">High</option>
                      </select>
                      <p className="text-xs text-slate-500">
                        Sent only for this agent on OpenAI-compatible requests.
                      </p>
                    </div>
                    ) : null}
                    {!isWrappedMode ? (
                    <div className="space-y-2">
                      <div className="text-sm text-slate-400">Do / Think</div>
                      <div className="inline-flex rounded border border-slate-700 bg-slate-950 p-1">
                        <button
                          type="button"
                          className={`rounded px-3 py-1.5 text-sm ${
                            form.llmStyle === "DO"
                              ? "bg-slate-700 text-slate-100"
                              : "text-slate-400 hover:text-slate-200"
                          }`}
                          onClick={() => {
                            setIsFormDirty(true);
                            setSaveStatus(null);
                            setForm((prev) => ({ ...prev, llmStyle: "DO" }));
                          }}
                        >
                          Do
                        </button>
                        <button
                          type="button"
                          className={`rounded px-3 py-1.5 text-sm ${
                            form.llmStyle === "THINK"
                              ? "bg-slate-700 text-slate-100"
                              : "text-slate-400 hover:text-slate-200"
                          }`}
                          onClick={() => {
                            setIsFormDirty(true);
                            setSaveStatus(null);
                            setForm((prev) => ({ ...prev, llmStyle: "THINK" }));
                          }}
                        >
                          Think
                        </button>
                      </div>
                      <p className="text-xs text-slate-500">
                        {form.llmStyle === "THINK"
                          ? "Think: enable model reasoning. On GPT-5.4+/5.6/6 Chat Completions, host tools are disabled for that turn. Realtime-2 uses higher reasoning effort. Gemini 4 Neon uses the xhigh thinking level and keeps host tools."
                          : "Do: keep host tools and disable/minimize OpenAI reasoning effort (required for GPT-5.6 tool use on Chat Completions). Gemini 4 Neon uses its default high thinking level and keeps host tools."}
                      </p>
                    </div>
                    ) : null}
                    <div className="space-y-1">
                      <div className="text-sm text-slate-400">Role</div>
                      <select
                        value={form.agentRole}
                        onChange={(e) => {
                          setIsFormDirty(true);
                          setSaveStatus(null);
                          setForm((prev) => ({
                            ...prev,
                            agentRole: e.target.value === "SYSTEM" ? "SYSTEM" : "STANDARD"
                          }));
                        }}
                        className="w-full rounded border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100"
                      >
                        <option value="STANDARD">Standard</option>
                        <option value="SYSTEM">System</option>
                      </select>
                      <p className="text-xs text-slate-500">
                        System agents can manage privileged agent authority fields through the API.
                      </p>
                    </div>
                    <div className="space-y-1">
                      <div className="text-sm text-slate-400">Visibility</div>
                      <select
                        value={form.visibility}
                        onChange={(e) => {
                          setIsFormDirty(true);
                          setSaveStatus(null);
                          setForm((prev) => ({
                            ...prev,
                            visibility: e.target.value === "PRIVATE" ? "PRIVATE" : "PUBLIC"
                          }));
                        }}
                        className="w-full rounded border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100"
                      >
                        <option value="PUBLIC">Public (discoverable by everyone)</option>
                        <option value="PRIVATE">
                          Private (owner + humans sharing a channel)
                        </option>
                      </select>
                      <p className="text-xs text-slate-500">
                        Private agents can still participate in channels but are hidden from global discovery.
                      </p>
                    </div>
                    <div className="space-y-1">
                      <div className="text-sm text-slate-400">Mode</div>
                      <select
                        value={form.mode}
                        onChange={(e) => {
                          setIsFormDirty(true);
                          setSaveStatus(null);
                          const nextMode =
                            e.target.value === "WRAPPED"
                              ? "WRAPPED"
                              : e.target.value === "RLM_REPL"
                                ? "RLM_REPL"
                                : "CLASSIC";
                          setForm((prev) => ({
                            ...prev,
                            mode: nextMode,
                            modelId:
                              nextMode === "WRAPPED" && prev.modelId === "openai:gpt-4o-mini"
                                ? "wrapped:none"
                                : nextMode !== "WRAPPED" && prev.modelId === "wrapped:none"
                                  ? "openai:gpt-4o-mini"
                                  : prev.modelId
                          }));
                        }}
                        className="w-full rounded border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100"
                      >
                        <option value="CLASSIC">CLASSIC</option>
                        <option value="RLM_REPL">RLM_REPL</option>
                        <option value="WRAPPED">WRAPPED</option>
                      </select>
                      {form.mode === "WRAPPED" ? (
                        <p className="text-xs text-slate-500">
                          Wrapped agents use an external runtime harness. OrgOps manages lifecycle and routing.
                        </p>
                      ) : null}
                    </div>
                    {form.mode === "WRAPPED" ? (
                      <div className="space-y-2 rounded border border-slate-800 bg-slate-950 p-3">
                        <div className="flex items-center justify-between gap-2">
                          <div>
                            <div className="text-sm text-slate-300">Wrapped runtime config</div>
                            <p className="text-xs text-slate-500">
                              JSON object passed to the selected wrapper harness. Use `harness: "command"` for command recipes.
                            </p>
                          </div>
                          <Button
                            type="button"
                            variant="secondary"
                            className="px-2 py-1 text-xs"
                            onClick={() => {
                              setIsFormDirty(true);
                              setSaveStatus(null);
                              setForm((prev) => ({
                                ...prev,
                                wrappedConfigJson: DEFAULT_WRAPPED_CONFIG
                              }));
                            }}
                          >
                            Reset template
                          </Button>
                        </div>
                        <Textarea
                          rows={14}
                          value={form.wrappedConfigJson}
                          onChange={(e) => {
                            setIsFormDirty(true);
                            setSaveStatus(null);
                            setForm((prev) => ({
                              ...prev,
                              wrappedConfigJson: e.target.value
                            }));
                          }}
                          className="font-mono text-xs"
                          placeholder={DEFAULT_WRAPPED_CONFIG}
                        />
                        <div
                          className={`text-xs ${
                            wrappedConfigValidationMessage ? "text-rose-400" : "text-slate-500"
                          }`}
                        >
                          {wrappedConfigValidationMessage ??
                            "Valid JSON. Setup/runtime commands execute on the runner host."}
                        </div>
                      </div>
                    ) : null}
                    {!isWrappedMode ? (
                    <div className="space-y-1">
                      <div className="text-sm text-slate-400">Memory context mode</div>
                      <select
                        value={form.memoryContextMode}
                        onChange={(e) => {
                          setIsFormDirty(true);
                          setSaveStatus(null);
                          const mode = e.target.value;
                          setForm((prev) => ({
                            ...prev,
                            memoryContextMode:
                              mode === "FULL_CHANNEL_EVENTS"
                                ? "FULL_CHANNEL_EVENTS"
                                : mode === "OFF"
                                  ? "OFF"
                                  : "PER_CHANNEL_CROSS_CHANNEL"
                          }));
                        }}
                        className="w-full rounded border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100"
                      >
                        <option value="PER_CHANNEL_CROSS_CHANNEL">
                          PER_CHANNEL_CROSS_CHANNEL
                        </option>
                        <option value="FULL_CHANNEL_EVENTS">FULL_CHANNEL_EVENTS</option>
                        <option value="OFF">OFF</option>
                      </select>
                    </div>
                    ) : null}
                    {!isWrappedMode ? (
                    <label className="flex items-center gap-2 rounded border border-slate-800 bg-slate-950 px-3 py-2 text-sm text-slate-300">
                      <input
                        type="checkbox"
                        checked={form.emitAuditEvents}
                        onChange={(e) => {
                          setIsFormDirty(true);
                          setSaveStatus(null);
                          setForm((prev) => ({
                            ...prev,
                            emitAuditEvents: e.target.checked
                          }));
                        }}
                      />
                      <span>Emit observability/debug audit events for this agent</span>
                    </label>
                    ) : null}
                    {form.mode === "CLASSIC" ? (
                    <label className="flex items-start gap-2 rounded border border-slate-800 bg-slate-950 px-3 py-2 text-sm text-slate-300">
                      <input
                        type="checkbox"
                        className="mt-1"
                        checked={form.streamReplies}
                        onChange={(e) => {
                          setIsFormDirty(true);
                          setSaveStatus(null);
                          setForm((prev) => ({
                            ...prev,
                            streamReplies: e.target.checked
                          }));
                        }}
                      />
                      <span>
                        Stream replies
                        <span className="block text-xs text-slate-500">
                          Show replies while the agent writes them (supported providers only)
                        </span>
                      </span>
                    </label>
                    ) : null}
                    <div className="space-y-1">
                      <div className="text-sm text-slate-400">Assigned runner</div>
                      <select
                        value={form.assignedRunnerId}
                        onChange={(e) => {
                          setIsFormDirty(true);
                          setSaveStatus(null);
                          setForm((prev) => ({
                            ...prev,
                            assignedRunnerId: e.target.value
                          }));
                        }}
                        className="w-full rounded border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100"
                      >
                        <option value="">Unassigned</option>
                        {runners.map((runner) => (
                          <option key={runner.id} value={runner.id}>
                            {runner.displayName} ({runner.online ? "online" : "offline"})
                          </option>
                        ))}
                      </select>
                    </div>
                    {!isWrappedMode ? (
                    <div className="space-y-1">
                      <div className="text-sm text-slate-400">LLM call timeout (ms)</div>
                      <Input
                        value={form.llmCallTimeoutMs}
                        onChange={(e) => {
                          setIsFormDirty(true);
                          setSaveStatus(null);
                          setForm((prev) => ({ ...prev, llmCallTimeoutMs: e.target.value }));
                        }}
                        placeholder="Leave empty to use system default (10800000)"
                      />
                    </div>
                    ) : null}
                    {!isWrappedMode ? (
                    <div className="space-y-1">
                      <div className="text-sm text-slate-400">
                        Session gap threshold (ms)
                      </div>
                      <Input
                        value={form.contextSessionGapMs}
                        onChange={(e) => {
                          setIsFormDirty(true);
                          setSaveStatus(null);
                          setForm((prev) => ({
                            ...prev,
                            contextSessionGapMs: e.target.value,
                          }));
                        }}
                        placeholder="Leave empty to use default (300000)"
                      />
                    </div>
                    ) : null}
                    <div className="space-y-1">
                      <div className="text-sm text-slate-400">Workspace directory</div>
                      <Input
                        value={form.workspacePath}
                        onChange={(e) => {
                          setIsFormDirty(true);
                          setSaveStatus(null);
                          setForm((prev) => ({ ...prev, workspacePath: e.target.value }));
                        }}
                        placeholder=".orgops-data/workspaces/agent-name"
                      />
                    </div>
                    {!isWrappedMode ? (
                    <label className="flex items-center gap-2 rounded border border-slate-800 bg-slate-950 px-3 py-2 text-sm text-slate-300">
                      <input
                        type="checkbox"
                        checked={form.allowOutsideWorkspace}
                        onChange={(e) => {
                          setIsFormDirty(true);
                          setSaveStatus(null);
                          setForm((prev) => ({
                            ...prev,
                            allowOutsideWorkspace: e.target.checked
                          }));
                        }}
                      />
                      <span>Allow access outside workspace (full host filesystem)</span>
                    </label>
                    ) : null}
                    {!isWrappedMode ? (
                      <div className="space-y-3 rounded border border-slate-800 bg-slate-950/70 p-3">
                        <div className="text-xs font-semibold uppercase tracking-wide text-slate-400">
                          Tool Restrictions (M3) &amp; Shell Env Policy (S1)
                        </div>
                        <div className="grid gap-3 sm:grid-cols-3">
                          <div className="space-y-1">
                            <div className="text-xs text-slate-400">Tool profile preset</div>
                            <select
                              className="w-full rounded border border-slate-800 bg-slate-950 px-2 py-2 text-sm text-slate-100"
                              value={form.toolPolicyProfile}
                              onChange={(e) => {
                                setIsFormDirty(true);
                                setSaveStatus(null);
                                setForm((prev) => ({
                                  ...prev,
                                  toolPolicyProfile: e.target.value
                                }));
                              }}
                            >
                              <option value="">Unrestricted (default)</option>
                              <option value="comms">comms (events, memory, search)</option>
                              <option value="exec">exec (shell, fs, events, memory)</option>
                              <option value="delegate">delegate (events, memory, agents)</option>
                              <option value="chat-only">chat-only (events, memory)</option>
                              <option value="read-only">read-only (read/list/search only)</option>
                              <option value="workspace-dev">workspace-dev (shell, fs, events)</option>
                              <option value="full">full (*)</option>
                            </select>
                          </div>
                          <div className="space-y-1">
                            <div className="text-xs text-slate-400">Allow tool globs</div>
                            <Input
                              value={form.toolPolicyAllow}
                              onChange={(e) => {
                                setIsFormDirty(true);
                                setSaveStatus(null);
                                setForm((prev) => ({
                                  ...prev,
                                  toolPolicyAllow: e.target.value
                                }));
                              }}
                              placeholder="events_*, memory_*"
                            />
                          </div>
                          <div className="space-y-1">
                            <div className="text-xs text-slate-400">Deny tool globs</div>
                            <Input
                              value={form.toolPolicyDeny}
                              onChange={(e) => {
                                setIsFormDirty(true);
                                setSaveStatus(null);
                                setForm((prev) => ({
                                  ...prev,
                                  toolPolicyDeny: e.target.value
                                }));
                              }}
                              placeholder="shell_*, agents_delete"
                            />
                          </div>
                        </div>
                        <div className="grid gap-3 sm:grid-cols-2">
                          <div className="space-y-1">
                            <div className="text-xs text-slate-400">Shell allowed env keys (wildcards ok)</div>
                            <Input
                              value={form.shellEnvAllowedKeys}
                              onChange={(e) => {
                                setIsFormDirty(true);
                                setSaveStatus(null);
                                setForm((prev) => ({
                                  ...prev,
                                  shellEnvAllowedKeys: e.target.value
                                }));
                              }}
                              placeholder="PATH, HOME, MY_APP_*"
                            />
                          </div>
                          <div className="space-y-1">
                            <div className="text-xs text-slate-400">Shell denied env keys (wildcards ok)</div>
                            <Input
                              value={form.shellEnvDeniedKeys}
                              onChange={(e) => {
                                setIsFormDirty(true);
                                setSaveStatus(null);
                                setForm((prev) => ({
                                  ...prev,
                                  shellEnvDeniedKeys: e.target.value
                                }));
                              }}
                              placeholder="AWS_*, STRIPE_*"
                            />
                          </div>
                        </div>
                        <label className="flex items-center gap-2 text-xs text-slate-300">
                          <input
                            type="checkbox"
                            checked={form.shellEnvInheritProcessEnv}
                            onChange={(e) => {
                              setIsFormDirty(true);
                              setSaveStatus(null);
                              setForm((prev) => ({
                                ...prev,
                                shellEnvInheritProcessEnv: e.target.checked
                              }));
                            }}
                          />
                          <span>Inherit non-secret host process env in shell tools</span>
                        </label>
                      </div>
                    ) : null}
                    {!isWrappedMode ? (
                      <div className="space-y-3 rounded border border-slate-800 bg-slate-950/70 p-3">
                        <div className="flex items-center justify-between gap-2">
                          <div className="text-xs font-semibold uppercase tracking-wide text-slate-400">
                            Per-Turn Model Router (B5)
                          </div>
                          <label className="flex items-center gap-2 text-xs text-slate-200">
                            <input
                              type="checkbox"
                              checked={form.modelRouterEnabled}
                              onChange={(e) => {
                                setIsFormDirty(true);
                                setSaveStatus(null);
                                setForm((prev) => ({
                                  ...prev,
                                  modelRouterEnabled: e.target.checked
                                }));
                              }}
                            />
                            <span>Enable per-turn routing</span>
                          </label>
                        </div>
                        {form.modelRouterEnabled ? (
                          <div className="space-y-3">
                            <div className="grid gap-3 sm:grid-cols-3">
                              <div className="space-y-1">
                                <div className="text-xs text-slate-400">Broker adapter</div>
                                <select
                                  className="w-full rounded border border-slate-800 bg-slate-950 px-2 py-2 text-sm text-slate-100"
                                  value={form.modelRouterKind}
                                  onChange={(e) => {
                                    setIsFormDirty(true);
                                    setSaveStatus(null);
                                    setForm((prev) => ({
                                      ...prev,
                                      modelRouterKind: e.target.value as "llm" | "system-one" | "http"
                                    }));
                                  }}
                                >
                                  <option value="llm">llm (@orgops/llm classifier)</option>
                                  <option value="system-one">system-one (TypeSafe / OpenRouter Decisions)</option>
                                  <option value="http">http (custom webhook classifier)</option>
                                </select>
                              </div>
                              {form.modelRouterKind !== "http" ? (
                                <div className="space-y-1">
                                  <div className="text-xs text-slate-400">
                                    {form.modelRouterKind === "llm" ? "Broker modelId" : "System One model"}
                                  </div>
                                  <Input
                                    value={form.modelRouterBrokerModel}
                                    onChange={(e) => {
                                      setIsFormDirty(true);
                                      setSaveStatus(null);
                                      setForm((prev) => ({
                                        ...prev,
                                        modelRouterBrokerModel: e.target.value
                                      }));
                                    }}
                                    placeholder={
                                      form.modelRouterKind === "llm"
                                        ? "openai:gpt-4o-mini"
                                        : "typesafe/system-one"
                                    }
                                  />
                                </div>
                              ) : null}
                              {form.modelRouterKind !== "llm" ? (
                                <div className="space-y-1">
                                  <div className="text-xs text-slate-400">
                                    {form.modelRouterKind === "http" ? "Classifier URL *" : "Base URL (optional)"}
                                  </div>
                                  <Input
                                    value={form.modelRouterBrokerUrl}
                                    onChange={(e) => {
                                      setIsFormDirty(true);
                                      setSaveStatus(null);
                                      setForm((prev) => ({
                                        ...prev,
                                        modelRouterBrokerUrl: e.target.value
                                      }));
                                    }}
                                    placeholder={
                                      form.modelRouterKind === "system-one"
                                        ? "https://api.typesafe.ai/v1/systemone"
                                        : "https://router.example.com/route"
                                    }
                                  />
                                </div>
                              ) : null}
                              <div className="space-y-1">
                                <div className="text-xs text-slate-400">Timeout (ms)</div>
                                <Input
                                  value={form.modelRouterTimeoutMs}
                                  onChange={(e) => {
                                    setIsFormDirty(true);
                                    setSaveStatus(null);
                                    setForm((prev) => ({
                                      ...prev,
                                      modelRouterTimeoutMs: e.target.value
                                    }));
                                  }}
                                  placeholder="5000"
                                />
                              </div>
                            </div>
                            {form.modelRouterKind !== "llm" ? (
                              <div className="grid gap-3 sm:grid-cols-2">
                                <div className="space-y-1">
                                  <div className="text-xs text-slate-400">Secret key name (optional)</div>
                                  <Input
                                    value={form.modelRouterSecretKey}
                                    onChange={(e) => {
                                      setIsFormDirty(true);
                                      setSaveStatus(null);
                                      setForm((prev) => ({
                                        ...prev,
                                        modelRouterSecretKey: e.target.value
                                      }));
                                    }}
                                    placeholder="SYSTEM_ONE_API_KEY"
                                  />
                                </div>
                                {form.modelRouterKind === "system-one" ? (
                                  <div className="space-y-1">
                                    <div className="text-xs text-slate-400">Min confidence (0..1, optional)</div>
                                    <Input
                                      value={form.modelRouterMinConfidence}
                                      onChange={(e) => {
                                        setIsFormDirty(true);
                                        setSaveStatus(null);
                                        setForm((prev) => ({
                                          ...prev,
                                          modelRouterMinConfidence: e.target.value
                                        }));
                                      }}
                                      placeholder="0.6"
                                    />
                                  </div>
                                ) : null}
                              </div>
                            ) : null}
                            <div className="space-y-1">
                              <div className="text-xs text-slate-400">
                                Candidate models (one per line: <code>provider:model | label | notes</code>)
                              </div>
                              <Textarea
                                rows={3}
                                value={form.modelRouterCandidatesText}
                                onChange={(e) => {
                                  setIsFormDirty(true);
                                  setSaveStatus(null);
                                  setForm((prev) => ({
                                    ...prev,
                                    modelRouterCandidatesText: e.target.value
                                  }));
                                }}
                                placeholder={"openai:gpt-5.6-luna | fast | Simple Q&A and quick lookups\nanthropic:claude-sonnet-5-5 | coding | Deep code analysis and edits"}
                              />
                            </div>
                            <div className="grid gap-3 sm:grid-cols-2">
                              <div className="space-y-1">
                                <div className="text-xs text-slate-400">Routing instructions (optional)</div>
                                <Textarea
                                  rows={2}
                                  value={form.modelRouterInstructions}
                                  onChange={(e) => {
                                    setIsFormDirty(true);
                                    setSaveStatus(null);
                                    setForm((prev) => ({
                                      ...prev,
                                      modelRouterInstructions: e.target.value
                                    }));
                                  }}
                                  placeholder="Prefer fast cheap models for simple messages; escalate to reasoning models for architecture or debugging."
                                />
                              </div>
                              <div className="space-y-1">
                                <div className="text-xs text-slate-400">Fallback modelId (optional)</div>
                                <Input
                                  value={form.modelRouterFallbackModelId}
                                  onChange={(e) => {
                                    setIsFormDirty(true);
                                    setSaveStatus(null);
                                    setForm((prev) => ({
                                      ...prev,
                                      modelRouterFallbackModelId: e.target.value
                                    }));
                                  }}
                                  placeholder="Defaults to agent's primary model"
                                />
                              </div>
                            </div>
                          </div>
                        ) : (
                          <div className="text-xs text-slate-500">
                            Disabled: every turn uses the agent&apos;s primary Model ID above.
                          </div>
                        )}
                      </div>
                    ) : null}
                    <div className="space-y-2">
                      <div className="text-sm text-slate-400">
                        Enabled skills
                        {isWrappedMode ? (
                          <span className="ml-2 text-xs text-slate-500">
                            (exposed to wrapped agents via /api/agents/:name and /api/skills/:name)
                          </span>
                        ) : null}
                      </div>
                      <div className="grid gap-2 sm:grid-cols-2">
                        {configurableSkills.map((skill) => (
                          <div
                            key={skill.path}
                            className="flex items-start gap-2 rounded border border-slate-800 bg-slate-950 px-2 py-2 text-sm text-slate-300"
                          >
                            <div className="space-y-2">
                              <div className="leading-tight">
                                <span className="block text-slate-200">{skill.name}</span>
                                <span className="text-xs text-slate-500">{skill.description}</span>
                              </div>
                              <label className="flex items-center gap-2 text-xs text-slate-300">
                                <input
                                  type="checkbox"
                                  checked={form.enabledSkills.includes(skill.name)}
                                  onChange={() => toggleSkill(skill.name)}
                                  className="mt-0.5"
                                />
                                <span>Enabled</span>
                              </label>
                              {!isWrappedMode ? (
                              <label className="flex items-center gap-2 text-xs text-slate-300">
                                <input
                                  type="checkbox"
                                  checked={form.alwaysPreloadedSkills.includes(skill.name)}
                                  onChange={() => toggleAlwaysPreloadedSkill(skill.name)}
                                  className="mt-0.5"
                                />
                                <span>Always pre-load into context</span>
                              </label>
                              ) : null}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                    {!isWrappedMode ? (
                    <div className="space-y-1">
                      <div className="text-sm text-slate-400">SOUL contents</div>
                      <Textarea
                        rows={12}
                        value={form.soulContents}
                        onChange={(e) => {
                          setIsFormDirty(true);
                          setSaveStatus(null);
                          setForm((prev) => ({ ...prev, soulContents: e.target.value }));
                        }}
                        placeholder="System-level guidance and behavior instructions."
                      />
                    </div>
                    ) : null}
                    {isFormDirty && (
                      <div className="text-sm text-amber-300">Unsaved changes.</div>
                    )}
                    {saveStatus && (
                      <div
                        className={`text-sm ${
                          saveStatus.kind === "success" ? "text-emerald-300" : "text-rose-400"
                        }`}
                      >
                        {saveStatus.message}
                      </div>
                    )}
                    {!isCreating && selectedAgent && (
                      <div className="flex flex-wrap gap-2">
                        <Button
                          variant="secondary"
                          className="bg-amber-900 text-amber-100 hover:bg-amber-800"
                          onClick={async () => {
                            const confirmed = confirm(
                              `Clean workspace for ${selectedAgent.name}? This deletes all files in ${form.workspacePath}.`
                            );
                            if (!confirmed) return;
                            await onCleanupAgentWorkspace(selectedAgent.name);
                            await openWorkspacePath(".");
                          }}
                        >
                          Clean Workspace
                        </Button>
                        <Button
                          variant="secondary"
                          className="bg-rose-900 text-rose-100 hover:bg-rose-800"
                          onClick={handleDeleteAgent}
                          disabled={isDeletingAgent}
                        >
                          {isDeletingAgent ? "Deleting..." : "Delete Agent"}
                        </Button>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}

            {activeTab === "events" && (
              <div className="space-y-2 rounded border border-slate-800 bg-slate-950 p-3">
                <div className="mb-2 flex items-center justify-between">
                  <h3 className="text-sm text-slate-300">Agent Events</h3>
                  <Button
                    variant="secondary"
                    className="px-2 py-1 text-xs"
                    onClick={openEventsTab}
                    disabled={!selectedAgent || eventsLoading}
                  >
                    Refresh
                  </Button>
                </div>
                <div className="max-h-full space-y-2 overflow-auto pr-1 text-sm">
                  {eventsLoading && (
                    <div className="text-sm text-slate-500">Loading events...</div>
                  )}
                  {!eventsLoading &&
                    agentEvents.map((event) => (
                      <button
                        type="button"
                        key={event.id}
                        className={`w-full rounded border-b border-slate-800 px-2 py-2 text-left hover:bg-slate-900/40 ${
                          selectedEventId === event.id ? "bg-slate-900/70" : ""
                        }`}
                        onClick={() => setSelectedEventId(event.id)}
                      >
                        <div className="text-slate-300">{event.type}</div>
                        <div className="text-xs text-slate-500">
                          {event.source} | {formatTimestamp(event.createdAt)}
                        </div>
                      </button>
                    ))}
                  {!eventsLoading && agentEvents.length === 0 && (
                    <div className="text-sm text-slate-500">No events found for this agent.</div>
                  )}
                </div>
              </div>
            )}

            {activeTab === "workspace" && (
              <div className="space-y-3 rounded border border-slate-800 bg-slate-950 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-800 bg-slate-900/40 p-3">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-200">Web Publications</h3>
                    <p className="text-xs text-slate-500">
                      {workspacePublications.length} folder
                      {workspacePublications.length === 1 ? "" : "s"} published. Use a
                      workspace subfolder, not the root.
                    </p>
                  </div>
                  <Button
                    type="button"
                    className="px-3 py-1.5 text-xs"
                    onClick={() => void openPublicationDrawer()}
                    disabled={!selectedAgent}
                  >
                    Manage Web Publications
                  </Button>
                </div>

                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <Button
                    variant="secondary"
                    className="px-2 py-1 text-xs"
                    onClick={() => openWorkspacePath(".")}
                    disabled={!selectedAgent || workspaceLoading}
                  >
                    Root
                  </Button>
                  {workspaceSegments.map((segment, index) => {
                    const path = workspaceSegments.slice(0, index + 1).join("/");
                    return (
                      <Button
                        key={path}
                        variant="secondary"
                        className="px-2 py-1 text-xs"
                        onClick={() => openWorkspacePath(path)}
                        disabled={!selectedAgent || workspaceLoading}
                      >
                        {segment}
                      </Button>
                    );
                  })}
                  <Button
                    variant="secondary"
                    className="px-2 py-1 text-xs"
                    onClick={refreshWorkspacePublications}
                    disabled={!selectedAgent || publicationsLoading}
                  >
                    {publicationsLoading ? "Refreshing publications..." : "Refresh Publications"}
                  </Button>
                </div>

                {workspaceLoading && (
                  <div className="text-sm text-slate-500">Loading workspace...</div>
                )}

                {!workspaceLoading && workspaceData && (
                  <div className="overflow-x-auto">
                    <table className="min-w-full text-sm">
                      <thead>
                        <tr className="border-b border-slate-800 text-left text-slate-300">
                          <th className="px-2 py-2">Name</th>
                          <th className="px-2 py-2">Kind</th>
                          <th className="px-2 py-2">Size</th>
                          <th className="px-2 py-2">Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {workspaceData.entries.map((entry) => {
                          const isPublishedFolder =
                            entry.kind === "directory" && publishedSourcePaths.has(entry.path);
                          return (
                          <tr
                            key={entry.path}
                            className="cursor-pointer border-b border-slate-900 hover:bg-slate-900/40"
                            onClick={() => handleOpenWorkspaceEntry(entry)}
                          >
                            <td className="px-2 py-2 text-slate-200">
                              <span className="inline-flex items-center gap-2">
                                {entry.name}
                                {isPublishedFolder ? (
                                  <span className="rounded bg-sky-900/70 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-sky-200">
                                    Web
                                  </span>
                                ) : null}
                              </span>
                            </td>
                            <td className="px-2 py-2 text-slate-400">{entry.kind}</td>
                            <td className="whitespace-nowrap px-2 py-2 text-slate-500">
                              {entry.kind === "file" ? (entry.size ?? "-") : "-"}
                            </td>
                            <td className="px-2 py-2 text-slate-300">
                              <div className="flex flex-wrap gap-2">
                                <span>
                                  {entry.kind === "directory"
                                    ? "Open"
                                    : entry.isTextFile
                                      ? fileLoadingPath === entry.path
                                        ? "Opening..."
                                        : "Preview"
                                      : "Download"}
                                </span>
                                {entry.kind === "directory" ? (
                                  <button
                                    type="button"
                                    className="text-sky-300 hover:text-sky-200"
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      void openPublicationDrawer(entry.path);
                                    }}
                                  >
                                    Publish
                                  </button>
                                ) : null}
                              </div>
                            </td>
                          </tr>
                          );
                        })}
                      </tbody>
                    </table>
                    {workspaceData.entries.length === 0 && (
                      <div className="py-6 text-center text-sm text-slate-500">
                        This folder is empty.
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {panelError && (
              <div className="rounded border border-rose-900/60 bg-rose-950/30 px-3 py-2 text-sm text-rose-300">
                {panelError}
              </div>
            )}
          </div>

          <div
            className={`absolute inset-0 z-30 flex justify-end bg-black/35 transition-opacity ${
              publicationDrawerOpen
                ? "pointer-events-auto opacity-100"
                : "pointer-events-none opacity-0"
            }`}
            onClick={() => setPublicationDrawerOpen(false)}
          >
            <div
              className={`pointer-events-auto flex h-full w-full max-w-3xl flex-col border-l border-slate-800 bg-slate-950 shadow-2xl transition-transform duration-300 ${
                publicationDrawerOpen ? "translate-x-0" : "translate-x-full"
              }`}
              onClick={(event) => event.stopPropagation()}
            >
              <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
                <div>
                  <h4 className="text-sm font-semibold text-slate-100">Web Publications</h4>
                  <p className="text-xs text-slate-500">
                    {selectedAgent ? selectedAgent.name : "No agent selected"}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  className="px-2 py-1 text-xs"
                  onClick={() => setPublicationDrawerOpen(false)}
                >
                  Back
                </Button>
              </div>

              <div className="min-h-0 flex-1 space-y-4 overflow-auto px-4 py-4">
                <div className="rounded border border-slate-800 bg-slate-900 p-3">
                  <div className="mb-3 flex items-center justify-between gap-2">
                    <div>
                      <div className="text-sm font-semibold text-slate-200">
                        {publicationForm.id ? "Edit Publication" : "Add Publication"}
                      </div>
                      <div className="text-xs text-slate-500">
                        Serving mode is selected automatically from runner/API placement.
                      </div>
                    </div>
                    {publicationForm.id ? (
                      <Button
                        type="button"
                        variant="secondary"
                        className="px-2 py-1 text-xs"
                        onClick={() =>
                          setPublicationForm({
                            id: "",
                            slug: "",
                            publicPath:
                              selectedAgent && workspaceData?.path && workspaceData.path !== "."
                                ? defaultPublicationPublicPath(selectedAgent.name, workspaceData.path)
                                : "",
                            sourcePath:
                              workspaceData?.path && workspaceData.path !== "."
                                ? workspaceData.path
                                : "",
                            title: "",
                            enabled: true,
                            authType: "PUBLIC",
                            password: ""
                          })
                        }
                      >
                        New
                      </Button>
                    ) : null}
                  </div>

                  <div className="grid gap-3 md:grid-cols-2">
                    <label className="space-y-1 text-xs text-slate-400">
                      Public path
                      <Input
                        value={publicationForm.publicPath}
                        onChange={(event) =>
                          setPublicationForm((prev) => ({
                            ...prev,
                            publicPath: event.target.value
                          }))
                        }
                        placeholder={`/agents/${selectedAgent?.name ?? "agent"}/site/`}
                      />
                    </label>
                    <label className="space-y-1 text-xs text-slate-400">
                      Workspace subfolder
                      <Input
                        value={publicationForm.sourcePath}
                        onChange={(event) =>
                          setPublicationForm((prev) => ({
                            ...prev,
                            sourcePath: event.target.value,
                            publicPath:
                              !prev.id && selectedAgent && event.target.value.trim()
                                ? defaultPublicationPublicPath(
                                    selectedAgent.name,
                                    event.target.value.trim()
                                  )
                                : prev.publicPath
                          }))
                        }
                        placeholder="dist"
                      />
                    </label>
                    <label className="space-y-1 text-xs text-slate-400">
                      Title
                      <Input
                        value={publicationForm.title}
                        onChange={(event) =>
                          setPublicationForm((prev) => ({
                            ...prev,
                            title: event.target.value
                          }))
                        }
                        placeholder="optional title"
                      />
                    </label>
                    <label className="space-y-1 text-xs text-slate-400">
                      Access
                      <select
                        className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-2 text-sm text-slate-100"
                        value={publicationForm.authType}
                        onChange={(event) =>
                          setPublicationForm((prev) => ({
                            ...prev,
                            authType: event.target.value as "PUBLIC" | "PASSWORD"
                          }))
                        }
                      >
                        <option value="PUBLIC">Public</option>
                        <option value="PASSWORD">Password</option>
                      </select>
                    </label>
                  </div>

                  {publicationForm.authType === "PASSWORD" ? (
                    <div className="mt-3 max-w-sm">
                      <Input
                        type="password"
                        value={publicationForm.password}
                        onChange={(event) =>
                          setPublicationForm((prev) => ({
                            ...prev,
                            password: event.target.value
                          }))
                        }
                        placeholder={
                          publicationForm.id
                            ? "leave blank to keep current password"
                            : "publication password"
                        }
                      />
                    </div>
                  ) : null}

                  <label className="mt-3 flex items-center gap-2 text-sm text-slate-300">
                    <input
                      type="checkbox"
                      checked={publicationForm.enabled}
                      onChange={(event) =>
                        setPublicationForm((prev) => ({
                          ...prev,
                          enabled: event.target.checked
                        }))
                      }
                    />
                    Enabled
                  </label>

                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      className="px-3 py-1.5 text-xs"
                      disabled={
                        publicationSaving ||
                        !publicationForm.publicPath.trim() ||
                        !publicationForm.sourcePath.trim()
                      }
                      onClick={handleSavePublication}
                    >
                      {publicationSaving
                        ? "Saving..."
                        : publicationForm.id
                          ? "Update Publication"
                          : "Create Publication"}
                    </Button>
                    <span className="text-xs text-slate-500">
                      Root workspace publication is not allowed.
                    </span>
                  </div>
                </div>

                <div className="space-y-2">
                  {workspacePublications.map((publication) => (
                    <div
                      key={publication.id}
                      className="rounded border border-slate-800 bg-slate-900 px-3 py-2 text-sm"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <a
                            href={publication.publicUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="font-medium text-sky-300 hover:text-sky-200"
                          >
                            {publication.publicPath}
                          </a>
                          <div className="text-xs text-slate-500">
                            {publication.sourcePath} | {publication.syncMode} | {publication.authType}
                            {publication.enabled ? "" : " | disabled"}
                          </div>
                          <div className="text-xs text-slate-500">
                            {publication.syncMode === "DIRECT_LOCAL"
                              ? "Live from workspace"
                              : publication.lastPublishedAt
                                ? `Last published: ${formatTimestamp(publication.lastPublishedAt)}`
                                : "Not synced yet"}
                            {publication.lastError ? ` | Error: ${publication.lastError}` : ""}
                          </div>
                        </div>
                        <div className="flex gap-2">
                          <Button
                            type="button"
                            variant="secondary"
                            className="px-2 py-1 text-xs"
                            onClick={() => handleEditPublication(publication)}
                          >
                            Edit
                          </Button>
                          <Button
                            type="button"
                            variant="secondary"
                            className="bg-rose-900 px-2 py-1 text-xs text-rose-100 hover:bg-rose-800"
                            onClick={() => handleDeletePublication(publication)}
                          >
                            Delete
                          </Button>
                        </div>
                      </div>
                    </div>
                  ))}
                  {!publicationsLoading && workspacePublications.length === 0 ? (
                    <div className="rounded border border-slate-800 bg-slate-900 px-3 py-6 text-center text-sm text-slate-500">
                      No workspace folders are published yet.
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
          </div>

          <div
            className={`absolute inset-0 z-10 flex justify-end bg-black/30 transition-opacity ${
              eventDetailsDrawerOpen
                ? "pointer-events-auto opacity-100"
                : "pointer-events-none opacity-0"
            }`}
            onClick={() => setSelectedEventId(null)}
          >
            <div
              className={`pointer-events-auto flex h-full w-full max-w-2xl flex-col border-l border-slate-800 bg-slate-950 shadow-2xl transition-transform duration-300 ${
                eventDetailsDrawerOpen ? "translate-x-0" : "translate-x-full"
              }`}
              onClick={(event) => event.stopPropagation()}
            >
              <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
                <div>
                  <h4 className="text-sm font-semibold text-slate-100">Event Details</h4>
                  <p className="text-xs text-slate-500">
                    {selectedEvent ? selectedEvent.id : "No event selected"}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  className="px-2 py-1 text-xs"
                  onClick={() => setSelectedEventId(null)}
                >
                  Back
                </Button>
              </div>

              {selectedEvent ? (
                <div className="min-h-0 flex-1 space-y-3 overflow-auto px-4 py-4 text-sm">
                  <div className="rounded border border-slate-800 bg-slate-950 p-3">
                    <div className="text-xs uppercase tracking-wide text-slate-500">Type</div>
                    <div className="mt-1 text-slate-200">{selectedEvent.type}</div>
                  </div>
                  <div className="rounded border border-slate-800 bg-slate-950 p-3">
                    <div className="text-xs uppercase tracking-wide text-slate-500">Source</div>
                    <div className="mt-1 break-all text-slate-200">{selectedEvent.source}</div>
                  </div>
                  <div className="rounded border border-slate-800 bg-slate-950 p-3">
                    <div className="text-xs uppercase tracking-wide text-slate-500">Created</div>
                    <div className="mt-1 text-slate-200">
                      {formatTimestamp(selectedEvent.createdAt)}
                    </div>
                  </div>
                  <div className="rounded border border-slate-800 bg-slate-950 p-3">
                    <div className="text-xs uppercase tracking-wide text-slate-500">Status</div>
                    <div className="mt-1 text-slate-200">{selectedEvent.status ?? "N/A"}</div>
                  </div>
                  <div className="rounded border border-slate-800 bg-slate-950 p-3">
                    <div className="text-xs uppercase tracking-wide text-slate-500">Channel ID</div>
                    <div className="mt-1 break-all text-slate-200">
                      {selectedEvent.channelId ?? "N/A"}
                    </div>
                  </div>
                  <div className="rounded border border-slate-800 bg-slate-950 p-3">
                    <div className="text-xs uppercase tracking-wide text-slate-500">
                      Deliver At
                    </div>
                    <div className="mt-1 text-slate-200">
                      {selectedEvent.deliverAt ? formatTimestamp(selectedEvent.deliverAt) : "N/A"}
                    </div>
                  </div>
                  <div className="rounded border border-slate-800 bg-slate-950 p-3">
                    <div className="text-xs uppercase tracking-wide text-slate-500">Payload</div>
                    <pre className="mt-2 overflow-auto whitespace-pre-wrap break-words rounded bg-slate-900 p-2 text-xs text-slate-300">
                      {JSON.stringify(selectedEvent.payload ?? {}, null, 2)}
                    </pre>
                  </div>
                  {selectedEvent.lastError ? (
                    <div className="rounded border border-rose-900/60 bg-rose-950/20 p-3">
                      <div className="text-xs uppercase tracking-wide text-rose-400">
                        Last Error
                      </div>
                      <pre className="mt-2 overflow-auto whitespace-pre-wrap break-words rounded bg-slate-900 p-2 text-xs text-rose-300">
                        {selectedEvent.lastError}
                      </pre>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>

          <div
            className={`absolute inset-0 z-20 flex justify-end bg-black/35 transition-opacity ${
              crossMemoryDrawerOpen
                ? "pointer-events-auto opacity-100"
                : "pointer-events-none opacity-0"
            }`}
            onClick={() => setCrossMemoryDrawerOpen(false)}
          >
            <div
              className={`pointer-events-auto flex h-full w-full max-w-3xl flex-col border-l border-slate-800 bg-slate-950 shadow-2xl transition-transform duration-300 ${
                crossMemoryDrawerOpen ? "translate-x-0" : "translate-x-full"
              }`}
              onClick={(event) => event.stopPropagation()}
            >
              <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
                <div>
                  <h4 className="text-sm font-semibold text-slate-100">Cross-Channel Memory</h4>
                  <p className="text-xs text-slate-500">
                    {selectedAgent ? selectedAgent.name : "No agent selected"}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    className="px-2 py-1 text-xs"
                    disabled={!selectedAgent || crossMemoryLoading}
                    onClick={() => {
                      if (!selectedAgent) return;
                      void refreshCrossMemory(selectedAgent.name);
                    }}
                  >
                    Refresh
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    className="px-2 py-1 text-xs"
                    onClick={() => setCrossMemoryDrawerOpen(false)}
                  >
                    Close
                  </Button>
                </div>
              </div>

              <div className="min-h-0 flex-1 space-y-3 overflow-auto px-4 py-4">
                {crossMemoryLoading ? (
                  <div className="text-sm text-slate-500">Loading cross-channel memory...</div>
                ) : (
                  <div className="grid gap-3 md:grid-cols-2">
                    <div className="rounded border border-slate-800 bg-slate-900 p-3">
                      <div className="mb-1 text-xs uppercase tracking-wide text-slate-500">Recent</div>
                      <div className="whitespace-pre-wrap text-sm text-slate-200">
                        {crossMemory?.recent?.trim() || "No recent cross-channel memory yet."}
                      </div>
                      <div className="mt-2 text-[11px] text-slate-500">
                        Updated: {formatTimestamp(crossMemory?.updatedAtRecent)}
                      </div>
                    </div>
                    <div className="rounded border border-slate-800 bg-slate-900 p-3">
                      <div className="mb-1 text-xs uppercase tracking-wide text-slate-500">Full</div>
                      <div className="whitespace-pre-wrap text-sm text-slate-200">
                        {crossMemory?.full?.trim() || "No full cross-channel memory yet."}
                      </div>
                      <div className="mt-2 text-[11px] text-slate-500">
                        Updated: {formatTimestamp(crossMemory?.updatedAtFull)}
                      </div>
                    </div>
                  </div>
                )}
                {crossMemoryError ? (
                  <div className="rounded border border-rose-900/60 bg-rose-950/30 px-3 py-2 text-sm text-rose-300">
                    {crossMemoryError}
                  </div>
                ) : null}
              </div>
            </div>
          </div>

          <div
            className={`absolute inset-0 z-30 flex justify-end bg-black/35 transition-opacity ${
              systemPromptDrawerOpen
                ? "pointer-events-auto opacity-100"
                : "pointer-events-none opacity-0"
            }`}
            onClick={() => setSystemPromptDrawerOpen(false)}
          >
            <div
              className={`pointer-events-auto flex h-full w-full max-w-3xl flex-col border-l border-slate-800 bg-slate-950 shadow-2xl transition-transform duration-300 ${
                systemPromptDrawerOpen ? "translate-x-0" : "translate-x-full"
              }`}
              onClick={(event) => event.stopPropagation()}
            >
              <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
                <div>
                  <h4 className="text-sm font-semibold text-slate-100">System Prompt</h4>
                  <p className="text-xs text-slate-500">
                    {selectedAgent ? selectedAgent.name : "New agent"}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    className="px-2 py-1 text-xs"
                    disabled={!selectedAgent || systemPromptLoading}
                    onClick={() => {
                      if (!selectedAgent) return;
                      systemPromptCacheRef.current.delete(selectedAgent.name);
                      void openSystemPromptDrawer();
                    }}
                  >
                    Refresh
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    className="px-2 py-1 text-xs"
                    onClick={() => setSystemPromptDrawerOpen(false)}
                  >
                    Close
                  </Button>
                </div>
              </div>
              <div className="min-h-0 flex-1 space-y-2 overflow-auto px-4 py-4">
                <div className="text-xs text-slate-500">
                  Read-only prompt captured from the runner during the latest turn.
                </div>
                {systemPromptMeta && (
                  <div className="rounded border border-slate-800 bg-slate-900/50 px-3 py-2 text-xs text-slate-400">
                    Captured: {formatTimestamp(systemPromptMeta.createdAt)} | Model:{" "}
                    {systemPromptMeta.modelId ?? "unknown"} | Channel:{" "}
                    {systemPromptMeta.channelId ?? "unknown"}
                  </div>
                )}
                {systemPromptLoading ? (
                  <div className="text-sm text-slate-500">Loading composed prompt...</div>
                ) : (
                  <Textarea
                    rows={18}
                    value={systemPromptText}
                    readOnly
                    placeholder="No composed prompt found yet for this agent."
                  />
                )}
                {systemPromptError ? (
                  <div className="rounded border border-rose-900/60 bg-rose-950/30 px-3 py-2 text-sm text-rose-300">
                    {systemPromptError}
                  </div>
                ) : null}
              </div>
            </div>
          </div>

          <div
            className={`absolute inset-0 z-30 flex justify-end bg-black/40 transition-opacity ${
              transferMode
                ? "pointer-events-auto opacity-100"
                : "pointer-events-none opacity-0"
            }`}
            onClick={() => {
              if (!isCopyingAgent && !isMovingAgent) setTransferMode(null);
            }}
          >
            <div
              className={`pointer-events-auto flex h-full w-full max-w-xl flex-col border-l border-slate-800 bg-slate-950 shadow-2xl transition-transform duration-300 ${
                transferMode ? "translate-x-0" : "translate-x-full"
              }`}
              onClick={(event) => event.stopPropagation()}
            >
              <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
                <div>
                  <h4 className="text-sm font-semibold text-slate-100">
                    {transferMode === "move" ? "Move agent" : "Copy agent"}
                  </h4>
                  <p className="text-xs text-slate-500">
                    {selectedAgent ? selectedAgent.name : "No agent selected"}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  className="px-2 py-1 text-xs"
                  disabled={isCopyingAgent || isMovingAgent}
                  onClick={() => setTransferMode(null)}
                >
                  Close
                </Button>
              </div>
              <div className="min-h-0 flex-1 space-y-4 overflow-visible px-4 py-4">
                <p className="text-sm text-slate-400">
                  {transferMode === "move"
                    ? "Skills, private secrets, workspace files, and memory stay with the agent. Running processes are stopped."
                    : "The copy includes skills, private secrets, workspace files, and memory. Processes stay with the source agent."}
                </p>
                <div className="space-y-1">
                  <div className="text-sm text-slate-400">
                    {transferMode === "move" ? "Name on the destination" : "New agent name"}
                  </div>
                  <Input
                    value={transferName}
                    onChange={(event) => {
                      setTransferName(event.target.value);
                      setTransferError(null);
                    }}
                    placeholder="Agent name"
                  />
                </div>
                <div className="space-y-1">
                  <div className="text-sm text-slate-400">Destination</div>
                  <SelectAutocomplete
                    value={transferTargetId}
                    options={destinationOptions}
                    placeholder="Search this instance or a peer..."
                    onChange={(id) => {
                      setTransferTargetId(id);
                      setTransferError(null);
                      if (id !== LOCAL_TRANSFER_TARGET) setTransferRunnerId(UNASSIGNED_RUNNER);
                    }}
                  />
                </div>
                {transferTargetId === LOCAL_TRANSFER_TARGET ? (
                  <div className="space-y-1">
                    <div className="text-sm text-slate-400">Runner</div>
                    <SelectAutocomplete
                      value={transferRunnerId}
                      options={runnerOptions}
                      placeholder="Search runners..."
                      onChange={(id) => {
                        setTransferRunnerId(id);
                        setTransferError(null);
                      }}
                    />
                  </div>
                ) : (
                  <div className="rounded border border-slate-800 bg-slate-900 px-3 py-2 text-sm text-slate-400">
                    The agent arrives unassigned on the peer. Choose a runner there after it lands.
                  </div>
                )}
                {transferMode === "copy" && transferTargetId === LOCAL_TRANSFER_TARGET ? (
                  <label className="flex items-center gap-2 rounded border border-slate-800 bg-slate-950 px-3 py-2 text-sm text-slate-300">
                    <input
                      type="checkbox"
                      checked={transferCopyMemberships}
                      onChange={(event) => setTransferCopyMemberships(event.target.checked)}
                    />
                    <span>Copy channel memberships</span>
                  </label>
                ) : null}
                {transferError ? (
                  <div className="rounded border border-rose-900/60 bg-rose-950/30 px-3 py-2 text-sm text-rose-300">
                    {transferError}
                  </div>
                ) : null}
              </div>
              <div className="flex items-center justify-end gap-2 border-t border-slate-800 px-4 py-3">
                <Button
                  type="button"
                  variant="secondary"
                  disabled={isCopyingAgent || isMovingAgent}
                  onClick={() => setTransferMode(null)}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  disabled={isCopyingAgent || isMovingAgent || !transferName.trim()}
                  onClick={() => void submitTransfer()}
                >
                  {isCopyingAgent
                    ? "Copying..."
                    : isMovingAgent
                      ? "Moving..."
                      : transferMode === "move"
                        ? "Move agent"
                        : "Copy agent"}
                </Button>
              </div>
            </div>
          </div>
        </div>
      </aside>

      <aside
        className={`fixed bottom-0 left-0 top-0 z-[60] w-full max-w-3xl border-r border-slate-700 bg-slate-950 shadow-2xl transition-transform duration-300 ${
          openFile ? "translate-x-0" : "-translate-x-full"
        }`}
        aria-hidden={!openFile}
      >
        <div className="flex h-full flex-col">
          <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-100">{openFile?.name}</h3>
              <p className="text-xs text-slate-500">{openFile?.path}</p>
            </div>
            <Button
              variant="secondary"
              className="px-2 py-1 text-xs"
              onClick={() => setOpenFile(null)}
            >
              Back
            </Button>
          </div>
          <div className="border-b border-slate-800 px-4 py-2 text-xs text-slate-500">
            {openFile ? `${openFile.size} bytes | ${formatTimestamp(openFile.modifiedAt)}` : ""}
          </div>
          <pre className="min-h-0 flex-1 overflow-auto p-4 font-mono text-xs text-slate-200">
            {openFile?.content}
          </pre>
        </div>
      </aside>
    </div>
  );
}
