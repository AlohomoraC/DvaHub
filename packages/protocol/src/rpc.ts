import type {
  AgentKind,
  ChannelKind,
  ChecklistItem,
  ConcurrencyPolicy,
  ConversationRecord,
  DiffStatSummary,
  DriverCapabilityDescriptor,
  InteractionDecision,
  InteractionKind,
  InteractionRecord,
  InteractionResolvedBy,
  MachineRecord,
  MilestonePhase,
  MilestoneRecord,
  ProjectRecord,
  RiskLevel,
  SecurityAuditRecord,
  TaskAttachmentPayload,
  TaskRecord,
  ThreadMessageRecord,
} from './entities.js';
import type {
  LocalServiceProbeConfig,
  LocalServiceProbeResult,
  NotificationRecord,
} from './notifications.js';

export type JsonRpcId = string | number;

export interface JsonRpcRequest<TMethod extends string = string, TParams = unknown> {
  jsonrpc: '2.0';
  id: JsonRpcId;
  method: TMethod;
  params: TParams;
}

export interface JsonRpcSuccessResponse<TResult = unknown> {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result: TResult;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: '2.0';
  id: JsonRpcId | null;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse<TResult = unknown> =
  | JsonRpcSuccessResponse<TResult>
  | JsonRpcErrorResponse;

export interface JsonRpcNotification<TMethod extends string = string, TParams = unknown> {
  jsonrpc: '2.0';
  method: TMethod;
  params: TParams;
}

export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcSuccessResponse
  | JsonRpcErrorResponse
  | JsonRpcNotification;

export function createRpcRequest<TMethod extends string, TParams>(
  id: JsonRpcId,
  method: TMethod,
  params: TParams,
): JsonRpcRequest<TMethod, TParams> {
  return { jsonrpc: '2.0', id, method, params };
}

export function createRpcResponse<TResult>(
  id: JsonRpcId,
  result: TResult,
): JsonRpcSuccessResponse<TResult> {
  return { jsonrpc: '2.0', id, result };
}

export function createRpcError(
  id: JsonRpcId | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcErrorResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

export function createRpcNotification<TMethod extends string, TParams>(
  method: TMethod,
  params: TParams,
): JsonRpcNotification<TMethod, TParams> {
  return { jsonrpc: '2.0', method, params };
}

export function isRpcRequest(msg: unknown): msg is JsonRpcRequest {
  return (
    typeof msg === 'object' &&
    msg !== null &&
    (msg as Record<string, unknown>).jsonrpc === '2.0' &&
    typeof (msg as Record<string, unknown>).method === 'string' &&
    'id' in msg &&
    (msg as Record<string, unknown>).id !== undefined
  );
}

export function isRpcNotification(msg: unknown): msg is JsonRpcNotification {
  return (
    typeof msg === 'object' &&
    msg !== null &&
    (msg as Record<string, unknown>).jsonrpc === '2.0' &&
    typeof (msg as Record<string, unknown>).method === 'string' &&
    !('id' in msg)
  );
}

export function isRpcResponse(msg: unknown): msg is JsonRpcResponse {
  return (
    typeof msg === 'object' &&
    msg !== null &&
    (msg as Record<string, unknown>).jsonrpc === '2.0' &&
    'id' in msg &&
    ('result' in msg || 'error' in msg)
  );
}

// ============================================================================
// Hub <-> Node WSS 10 Core Bidirectional Methods (Architecture Section 6)
// ============================================================================

export interface NodeProjectRegistration {
  id: string;
  name: string;
  cwd: string;
  voiceAliases: string[];
  defaultAgent: AgentKind;
  concurrencyPolicy: ConcurrencyPolicy;
}

export interface NodeActiveTaskSnapshot {
  taskId: string;
  sessionRefId: string;
  nativeSessionId: string;
  agentKind: AgentKind;
  worktreeCwd: string;
  status: 'running' | 'waiting_hitl';
}

export interface NodeHelloParams {
  machineId: string;
  displayName: string;
  token: string;
  voiceAliases: string[];
  projects: NodeProjectRegistration[];
  drivers: DriverCapabilityDescriptor[];
  activeTasks?: NodeActiveTaskSnapshot[];
  pendingResultTaskIds?: string[];
  bootId?: string;
  dataCompliance?: boolean;
  complianceLocked?: boolean;
  managerAgent?: string;
  nodeVersion?: string;
}

export interface NodeHelloResult {
  accepted: boolean;
  hubTime: number;
  queuedCount: number;
  dataCompliance?: boolean;
  managerAgent?: string;
}

export interface TaskDispatchParams {
  taskId: string;
  parentTaskId?: string | null;
  projectId: string;
  projectLocalId: string;
  agentKind: AgentKind;
  title: string;
  prompt: string;
  sharedContractMd?: string | null;
  sharedAgentNotesMd?: string | null;
  source: ChannelKind;
  readOnly?: boolean;
  forceWorktree?: boolean;
  collaborative?: boolean;
  explicitAgent?: boolean;
  attachments?: TaskAttachmentPayload[];
}

export interface TaskDispatchResult {
  /** Actual local choice, absent on older clients and ordinary tasks. */
  managerAgent?: AgentKind;
  accepted: boolean;
  sessionRefId: string;
  nativeSessionId: string;
  worktreeCwd: string;
}

export interface TaskFollowupParams {
  sharedAgentNotesMd?: string | null;
  taskId: string;
  sessionRefId: string;
  prompt: string;
  mode: 'resume' | 'steer' | 'fork';
  source: ChannelKind;
  contractUpdateMd?: string;
  projectId?: string;
  projectLocalId?: string;
  taskTitle?: string;
  agentKind?: AgentKind;
  nativeSessionId?: string;
  worktreeCwd?: string;
  originalTaskPrompt?: string;
  attachments?: TaskAttachmentPayload[];
}

export interface TaskFollowupResult {
  accepted: boolean;
  sessionRefId: string;
  nativeSessionId: string;
  worktreeCwd?: string;
}

export interface TaskInterruptParams {
  taskId: string;
  sessionRefId: string;
  reason?: string;
}

export interface TaskInterruptResult {
  interrupted: boolean;
}

export interface EventMilestoneParams {
  taskId: string;
  sessionRefId: string;
  phase: MilestonePhase;
  summaryText: string;
  checklist?: ChecklistItem[] | null;
  timestamp: number;
}

export interface EventInteractionParams {
  interactionId: string;
  taskId: string;
  sessionRefId: string;
  kind: InteractionKind;
  riskLevel: RiskLevel;
  payload: Record<string, unknown>;
  deferForDriving?: boolean;
  timestamp: number;
}

export interface InteractionResolveParams {
  interactionId: string;
  taskId: string;
  sessionRefId: string;
  decision: InteractionDecision;
  resolvedBy: InteractionResolvedBy;
}

export interface InteractionResolveResult {
  resumed: boolean;
}

export interface ContractChangeProposalPayload {
  proposedByAgent: AgentKind;
  summary: string;
  updatedContractMd: string;
}

export interface EventResultParams {
  taskId: string;
  sessionRefId: string;
  nativeSessionId: string;
  worktreeCwd: string;
  status: 'done' | 'failed' | 'parked';
  finalSummaryMd: string;
  diffStat?: DiffStatSummary | null;
  handoffMd?: string | null;
  contractChangeProposal?: ContractChangeProposalPayload | null;
  errorMessage?: string | null;
  timestamp: number;
}

export interface WatchControlParams {
  sessionRefId: string;
  taskId?: string;
}

export interface WatchControlResult {
  watching: boolean;
}

export type StreamChannelKind = 'stdout' | 'stderr' | 'thinking' | 'diff';

export interface StreamChunkParams {
  sessionRefId: string;
  taskId: string;
  stream: StreamChannelKind;
  chunk: string;
  timestamp: number;
}

export interface WorktreeDiffParams {
  taskId: string;
  projectLocalId: string;
  worktreeCwd?: string;
}

export interface WorktreeDiffResult {
  unifiedDiff: string;
  diffStat: DiffStatSummary | null;
  isWorktree: boolean;
  branchName: string | null;
  complianceRedacted?: boolean;
}

export interface WorktreeMergeParams {
  taskId: string;
  projectLocalId: string;
  worktreeCwd: string;
  cleanupWorktree?: boolean;
}

export interface WorktreeMergeResult {
  merged: boolean;
  message: string;
}

export interface WorktreeReworkParams {
  taskId: string;
  sessionRefId: string;
  projectLocalId: string;
  prompt: string;
  lessons?: string[];
}

export interface BrainInferParams {
  agentKind: AgentKind;
  model?: string;
  systemPrompt: string;
  userPrompt: string;
  timeoutMs?: number;
}

export interface BrainInferResult {
  text: string;
  usedAgentKind?: AgentKind;
}

export interface LocalNativeAgentGoalSnapshot {
  threadId: string;
  status: string;
  objective: string;
  tokensUsed: number;
  updatedAtMs: number;
}

export interface LocalNativeAgentThreadSnapshot {
  agentKind?: string;
  client?: string;
  status?: string;
  threadId: string;
  cwd: string;
  projectName: string;
  title: string;
  gitBranch: string | null;
  isRunningNow: boolean;
  updatedAtSec: number;
}

export interface LocalProjectRepoProgressSnapshot {
  projectId: string;
  name: string;
  cwd: string;
  branchStatus: string;
  recentCommits: string[];
  worktrees: string[];
  progressDocExcerpt: string | null;
}

export interface NodeInspectParams {
  includeAllSessions?: boolean;
  query?: string;
  projectNames?: string[];
  serviceProbes?: LocalServiceProbeConfig[];
}

export interface NodeInspectResult {
  machineId: string;
  displayName: string;
  inspectedAt: number;
  sessionReadWarnings?: string[];
  nativeThreadCount?: number;
  nativeGoals: LocalNativeAgentGoalSnapshot[];
  nativeThreads: LocalNativeAgentThreadSnapshot[];
  repos: LocalProjectRepoProgressSnapshot[];
  serviceProbes?: LocalServiceProbeResult[];
}

export interface NodeBenchParams {
  agentKind?: AgentKind;
  runScratchTurn?: boolean;
  timeoutMs?: number;
}

export interface NodeBenchResult {
  ok: boolean;
  machineId: string;
  displayName: string;
  agentKind: AgentKind;
  driverVersion?: string;
  driverDetail: string;
  scratchVerified: boolean;
  latencyMs: number;
  error?: string;
}

export interface NodeSetComplianceParams {
  dataCompliance?: boolean;
  managerAgent?: string;
}

export interface NodeSetComplianceResult {
  ok: boolean;
  dataCompliance: boolean;
  complianceLocked: boolean;
  managerAgent: string;
  nodeVersion?: string;
  error?: string;
}

export interface NodeUpgradeResult {
  ok: boolean;
  message: string;
}

export type HubToNodeMethod =
  | 'auth.start' | 'auth.submit' | 'auth.cancel'
  | 'task.dispatch'
  | 'task.followup'
  | 'task.interrupt'
  | 'interaction.resolve'
  | 'watch.subscribe'
  | 'watch.unsubscribe'
  | 'worktree.diff'
  | 'worktree.merge'
  | 'worktree.rework'
  | 'brain.infer'
  | 'node.inspect'
  | 'node.bench'
  | 'node.set_compliance'
  | 'node.upgrade';

export type NodeToHubMethod =
  | 'auth.challenge' | 'auth.result'
  | 'node.hello'
  | 'event.milestone'
  | 'event.interaction'
  | 'event.result'
  | 'stream.chunk';

// ============================================================================
// Hub -> Web / PWA Live Event Bus
// ============================================================================

export type HubBroadcastEvent =
  | { type: 'auth_session'; id: string; threadId: string }
  | { type: 'machine.updated'; machine: MachineRecord }
  | { type: 'project.updated'; project: ProjectRecord }
  | { type: 'task.updated'; task: TaskRecord }
  | { type: 'task.deleted'; taskId: string }
  | { type: 'milestone.created'; milestone: MilestoneRecord }
  | { type: 'interaction.created'; interaction: InteractionRecord }
  | { type: 'interaction.updated'; interaction: InteractionRecord }
  | { type: 'conversation.updated'; conversation: ConversationRecord }
  | { type: 'conversation.deleted'; conversationId: string }
  | { type: 'message.created'; message: ThreadMessageRecord }
  | {
      type: 'stream.delta';
      requestId: string;
      threadId: string;
      kind: 'thinking' | 'content';
      delta: string;
    }
  | {
      type: 'task.activity';
      taskId: string;
      sessionRefId: string;
      stream: StreamChannelKind;
      chunk: string;
      timestamp: number;
    }
  | { type: 'memory.updated'; scope: string }
  | { type: 'config.updated' }
  | { type: 'audit.created'; audit: SecurityAuditRecord }
  | {
      type: 'route.decided';
      requestId: string;
      intent: string;
      targetMachine: string | null;
      targetProject: string | null;
      targetAgent: string | null;
      ack: string;
    }
  | {
      type: 'notification.async_completion';
      task: TaskRecord;
      outputModality: 'speak' | 'text_only';
      fallbackText: string;
      voiceBrief: string | null;
    }
  | {
      type: 'notification.created';
      notification: NotificationRecord;
      unreadCount: number;
    }
  | {
      type: 'notification.updated';
      notification: NotificationRecord;
      unreadCount: number;
    }
  | {
      type: 'notifications.read_all';
      unreadCount: number;
    };
