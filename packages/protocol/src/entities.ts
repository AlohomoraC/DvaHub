export type ChannelKind = 'web' | 'h5' | 'ios' | 'feishu' | 'car' | 'cli';
export type InputModality = 'text' | 'audio';
export type ModalityOverride = 'auto' | 'force_voice' | 'force_text';
export type OutputModality = 'speak' | 'text_only';

export type BuiltinAgentKind = 'codex' | 'claude' | 'antigravity' | 'workbuddy' | 'dsh';
export type AgentKind = BuiltinAgentKind | (string & {});

export type MachineStatus = 'online' | 'offline';
export type ConcurrencyPolicy = 'serial-mutex' | 'auto-worktree';

export type TaskMode = 'direct' | 'dag_root' | 'dag_child';
export type TaskStatus =
  | 'queued_offline'
  | 'running'
  | 'waiting_hitl'
  | 'done'
  | 'failed'
  | 'parked';

export type AgentSessionStatus =
  | 'starting'
  | 'running'
  | 'waiting_hitl'
  | 'idle'
  | 'completed'
  | 'failed'
  | 'interrupted';

export type MilestonePhase =
  | 'dispatched'
  | 'plan_updated'
  | 'activity'
  | 'hitl'
  | 'completed';

export type ChecklistItemStatus = 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed';

export interface ChecklistItem {
  title: string;
  status: ChecklistItemStatus;
}

export type InteractionKind =
  | 'command_approval'
  | 'patch_approval'
  | 'plan_approval'
  | 'question'
  | 'oauth_action';

export type RiskLevel = 'low' | 'medium' | 'high';

export type InteractionStatus =
  | 'pending'
  | 'resolved'
  | 'parked_safety'
  | 'parked_timeout';

export type InteractionResolvedBy = 'web' | 'h5' | 'ios' | 'feishu' | 'voice' | 'local_policy';

export interface MessageAttachment {
  attachmentId: string;
  kind: 'image';
  mimeType: string;
  fileName: string;
  sizeBytes: number;
  width?: number | null;
  height?: number | null;
  url: string;
  createdAt: number;
}

export interface TaskAttachmentPayload {
  attachmentId: string;
  kind: 'image';
  mimeType: string;
  fileName: string;
  sizeBytes: number;
  url?: string;
  dataBase64?: string;
}

export interface DiffFileChange {
  path: string;
  additions: number;
  deletions: number;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  beforeText?: string;
  afterText?: string;
  unifiedDiff?: string;
}

export interface DiffStatSummary {
  filesChanged: number;
  insertions: number;
  deletions: number;
  files: DiffFileChange[];
}

export interface CommandApprovalPayload {
  command: string;
  cwd: string;
  reason?: string;
  deferForDriving?: boolean;
}

export interface PatchApprovalPayload {
  summary: string;
  unifiedDiff: string;
  files?: DiffFileChange[];
  deferForDriving?: boolean;
}

export interface PlanApprovalPayload {
  title: string;
  planMarkdown: string;
  steps?: ChecklistItem[];
  deferForDriving?: boolean;
}

export interface QuestionOption {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface QuestionInteractionPayload {
  question: string;
  options?: QuestionOption[];
  allowFreeText?: boolean;
  deferForDriving?: boolean;
}

export interface OAuthActionPayload {
  provider: string;
  authUrl?: string;
  qrCodeDataUrl?: string;
  instructions: string;
  expiresAt?: number;
}

export type InteractionPayloadMap = {
  command_approval: CommandApprovalPayload;
  patch_approval: PatchApprovalPayload;
  plan_approval: PlanApprovalPayload;
  question: QuestionInteractionPayload;
  oauth_action: OAuthActionPayload;
};

export type InteractionPayload =
  | CommandApprovalPayload
  | PatchApprovalPayload
  | PlanApprovalPayload
  | QuestionInteractionPayload
  | OAuthActionPayload;

export interface InteractionLineComment {
  filePath: string;
  line: number;
  side: 'old' | 'new';
  comment: string;
}

export interface InteractionDecision {
  action: 'allow' | 'allow_session' | 'deny' | 'answer' | 'oauth_completed';
  answerText?: string;
  selectedOptionIds?: string[];
  comment?: string;
  lineComments?: InteractionLineComment[];
}

export interface DriverCapabilityDescriptor {
  supportsAuth?: boolean;
  agentKind: AgentKind;
  enabled: boolean;
  healthy: boolean;
  supportsResume: boolean;
  supportsSteer: boolean;
  supportsFork: boolean;
  supportsNativePlan: boolean;
  voiceAliases: string[];
  capabilitiesTags: string[];
  version?: string;
}

export interface MachineRecord {
  machineId: string;
  displayName: string;
  voiceAliases: string[];
  drivers: DriverCapabilityDescriptor[];
  status: MachineStatus;
  lastSeenAt: number;
  dataCompliance?: boolean;
  complianceLocked?: boolean;
  managerAgent?: string;
  nodeVersion?: string;
}

export interface ProjectRecord {
  projectId: string;
  machineId: string;
  name: string;
  rootCwd: string;
  voiceAliases: string[];
  defaultAgent: AgentKind;
  concurrencyPolicy: ConcurrencyPolicy;
}

export interface ConversationRecord {
  conversationId: string;
  title: string;
  sourceChannel: ChannelKind;
  sourceDeviceId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface TaskRecord {
  taskId: string;
  parentTaskId: string | null;
  originConversationId?: string | null;
  projectId: string;
  title: string;
  prompt?: string;
  sharedContractMd?: string | null;
  mode: TaskMode;
  collaborative?: boolean;
  sourceChannel: ChannelKind;
  sourceDeviceId?: string | null;
  requestedVoiceCallback: boolean;
  assignedAgent?: AgentKind | null;
  status: TaskStatus;
  finalSummaryMd: string | null;
  voiceBrief: string | null;
  diffStat: DiffStatSummary | null;
  feishuCardId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AgentSessionRecord {
  sessionRefId: string;
  taskId: string;
  agentKind: AgentKind;
  nativeSessionId: string;
  worktreeCwd: string;
  status: AgentSessionStatus;
  createdAt: number;
}

export interface MilestoneRecord {
  id: number;
  taskId: string;
  phase: MilestonePhase;
  summaryText: string;
  checklist: ChecklistItem[] | null;
  createdAt: number;
}

export interface ThreadMessageRecord {
  messageId: string;
  threadId: string;
  role: 'user' | 'assistant' | 'system';
  contentMd: string;
  sourceChannel?: ChannelKind | null;
  sourceDeviceId?: string | null;
  meta: Record<string, unknown> | null;
  createdAt: number;
}

export interface InteractionRecord {
  interactionId: string;
  taskId: string;
  sessionRefId: string;
  kind: InteractionKind;
  riskLevel: RiskLevel;
  payload: Record<string, unknown>;
  status: InteractionStatus;
  decision: InteractionDecision | null;
  resolvedBy: InteractionResolvedBy | null;
  createdAt: number;
  resolvedAt: number | null;
}

export type AuditCategory =
  | 'auth'
  | 'task'
  | 'command'
  | 'file'
  | 'hitl'
  | 'config'
  | 'node';

export type AuditSeverity = 'info' | 'warn' | 'critical';

export interface SecurityAuditRecord {
  id: number;
  category: AuditCategory;
  action: string;
  severity: AuditSeverity;
  actor: string;
  ipAddress: string | null;
  target: string | null;
  summary: string;
  detail: Record<string, unknown> | null;
  createdAt: number;
}

export interface WebSessionInfo {
  sessionId: string;
  email: string | null;
  label: string;
  ipAddress: string | null;
  userAgent: string | null;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  isCurrent?: boolean;
}
