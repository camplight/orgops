import type {
  Agent,
  AgentWorkspaceFileResponse,
  AgentWorkspaceListResponse,
  Channel,
  EventRow,
  EventTypeInfo,
  ProcessOutputRow,
  ProcessRow,
  RunnerNode,
  SkillMeta,
  FederationInstance,
  WorkspacePublication
} from "../../types";
import { AgentsScreen, EventsScreen, ProcessesScreen } from "../../screens";

type EventFilters = {
  agentName: string;
  channelId: string;
  type: string;
  source: string;
  status: string;
  auditOnly: boolean;
  excludeAuditMemory: boolean;
  excludeAuditSecret: boolean;
  scheduledOnly: boolean;
};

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
};

type DashboardDrawersProps = {
  agents: Agent[];
  runners: RunnerNode[];
  skills: SkillMeta[];
  federationInstances?: FederationInstance[];
  events: EventRow[];
  channels: Channel[];
  eventTypes: EventTypeInfo[];
  processes: ProcessRow[];
  processOutput: Record<string, ProcessOutputRow[]>;
  activeProcessId: string | null;
  focusAgentName: string | null;
  focusEventId: string | null;
  eventFilters: EventFilters;
  onFocusAgentApplied: () => void;
  onFocusEventApplied: () => void;
  onSelectProcess: (id: string | null) => void;
  onCreateAgent: (agent: Record<string, unknown>) => Promise<void>;
  onUpdateAgent: (name: string, agent: Record<string, unknown>) => Promise<void>;
  onDeleteAgent: (name: string) => Promise<void>;
  onCopyAgent: (
    sourceName: string,
    input: {
      name: string;
      assignedRunnerId?: string | null;
      copyChannelMemberships?: boolean;
      federationInstanceId?: string;
    }
  ) => Promise<void>;
  onMoveAgent: (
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
  onApplyEventFilters: (filters?: EventFilters) => void;
  onExportEvents: (filters?: EventFilters) => void;
  onClearEvents: () => Promise<void>;
  onEmitEvent: (rawJson: string) => Promise<void>;
  onRefreshEventTypes: () => Promise<void> | void;
  onUpdateScheduledEvent: (
    eventId: string,
    input: { deliverAt: number; payload?: unknown }
  ) => Promise<void>;
  onDeleteScheduledEvent: (eventId: string) => Promise<void>;
  onRefreshProcesses: () => void;
  onClearExitedProcesses: () => Promise<void>;
  onClearAllProcesses: () => Promise<void>;
  onExitProcess: (id: string) => Promise<void>;
};

export function DashboardDrawers({
  agents,
  runners,
  skills,
  federationInstances = [],
  events,
  channels,
  eventTypes,
  processes,
  processOutput,
  activeProcessId,
  focusAgentName,
  focusEventId,
  eventFilters,
  onFocusAgentApplied,
  onFocusEventApplied,
  onSelectProcess,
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
  onApplyEventFilters,
  onExportEvents,
  onClearEvents,
  onEmitEvent,
  onRefreshEventTypes,
  onUpdateScheduledEvent,
  onDeleteScheduledEvent,
  onRefreshProcesses,
  onClearExitedProcesses,
  onClearAllProcesses,
  onExitProcess
}: DashboardDrawersProps) {
  return (
    <>
      <AgentsScreen
        drawerOnly
        agents={agents}
        runners={runners}
        skills={skills}
        federationInstances={federationInstances}
        onCreateAgent={onCreateAgent}
        onUpdateAgent={onUpdateAgent}
        onDeleteAgent={onDeleteAgent}
        onCopyAgent={onCopyAgent}
        onMoveAgent={onMoveAgent}
        onStartAgent={onStartAgent}
        onStopAgent={onStopAgent}
        onCleanupAgentWorkspace={onCleanupAgentWorkspace}
        loadAgentCrossMemory={loadAgentCrossMemory}
        loadAgentEvents={loadAgentEvents}
        loadAgentWorkspace={loadAgentWorkspace}
        loadAgentWorkspaceFile={loadAgentWorkspaceFile}
        loadAgentSystemPrompt={loadAgentSystemPrompt}
        onDownloadAgentWorkspaceFile={onDownloadAgentWorkspaceFile}
        loadAgentPublications={loadAgentPublications}
        onSaveAgentPublication={onSaveAgentPublication}
        onDeleteAgentPublication={onDeleteAgentPublication}
        focusAgentName={focusAgentName}
        onFocusAgentApplied={onFocusAgentApplied}
      />
      <EventsScreen
        drawerOnly
        events={events}
        channels={channels}
        eventTypes={eventTypes}
        filters={eventFilters}
        onFiltersChange={() => undefined}
        onApplyFilters={onApplyEventFilters}
        onExportEvents={onExportEvents}
        onClearEvents={onClearEvents}
        onEmitEvent={onEmitEvent}
        onRefreshEventTypes={onRefreshEventTypes}
        onUpdateScheduledEvent={onUpdateScheduledEvent}
        onDeleteScheduledEvent={onDeleteScheduledEvent}
        focusEventId={focusEventId}
        onFocusEventApplied={onFocusEventApplied}
      />
      <ProcessesScreen
        drawerOnly
        processes={processes}
        processOutput={processOutput}
        activeProcessId={activeProcessId}
        onSelectProcess={onSelectProcess}
        onRefresh={onRefreshProcesses}
        onClearExited={onClearExitedProcesses}
        onClearAll={onClearAllProcesses}
        onExitProcess={onExitProcess}
      />
    </>
  );
}
