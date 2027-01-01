import type {
  AgentKind,
  ChannelKind,
  ChecklistItem,
  DiffStatSummary,
  DriverCapabilityDescriptor,
  InteractionDecision,
  InteractionKind,
  RiskLevel,
} from './entities.js';
import type { ContractChangeProposalPayload, StreamChannelKind } from './rpc.js';

export interface DriverInteractionRequest {
  kind: InteractionKind;
  riskLevel: RiskLevel;
  payload: Record<string, unknown>;
}

export interface DriverTurnCallbacks {
  onNativePlanUpdated: (steps: ChecklistItem[], explanation?: string) => void;
  onProgressReport?: (conclusion: string) => void;
  onToolActivity: (activitySummary: string) => void;
  onStreamChunk: (stream: StreamChannelKind, chunk: string) => void;
  onRequestInteraction: (req: DriverInteractionRequest) => Promise<InteractionDecision>;
  onContractChangeProposal?: (proposal: ContractChangeProposalPayload) => void;
}

export interface DriverStartTurnInput {
  /** Local to one retry. Never persisted or sent over RPC. */
  retryRoute?: string;
  taskId: string;
  sessionRefId: string;
  nativeSessionId?: string;
  cwd: string;
  prompt: string;
  model?: string;
  handoffMd?: string | null;
  projectMemoryMd?: string | null;
  sharedAgentNotesMd?: string | null;
  sharedContractMd?: string | null;
  source: ChannelKind;
  readOnly?: boolean;
  mode?: 'new' | 'resume' | 'steer' | 'fork';
  callbacks: DriverTurnCallbacks;
}

export interface DriverTurnResult {
  nativeSessionId: string;
  status: 'done' | 'failed' | 'parked';
  finalSummaryMd: string;
  diffStat?: DiffStatSummary | null;
  errorMessage?: string | null;
}

export interface DriverHealthReport {
  healthy: boolean;
  version?: string;
  authenticated?: boolean;
  detail: string;
}

export interface AgentDriver {
  startAuth?(context: import('./auth.js').AuthContext): Promise<boolean>;
  readonly supportsIsolatedRetry?: boolean;
  readonly agentKind: AgentKind;
  getDescriptor(): Promise<DriverCapabilityDescriptor>;
  doctor(): Promise<DriverHealthReport>;
  runTurn(input: DriverStartTurnInput): Promise<DriverTurnResult>;
  interrupt(sessionRefId: string, nativeSessionId: string): Promise<boolean>;
  deleteSession?(nativeSessionId: string): Promise<boolean>;
  dispose?(): Promise<void>;
}

// ============================================================================
// External Agent Socket Protocol (~/.dva/runtime.sock, 0600 line-delimited JSON-RPC)
// ============================================================================

export interface ExternalRuntimeHelloParams {
  agentKind: AgentKind;
  version?: string;
  supportsResume?: boolean;
  supportsSteer?: boolean;
  supportsFork?: boolean;
  supportsNativePlan?: boolean;
  voiceAliases?: string[];
  capabilitiesTags?: string[];
}

export interface ExternalRuntimeStartParams {
  taskId: string;
  sessionRefId: string;
  nativeSessionId?: string;
  cwd: string;
  prompt: string;
  handoffMd?: string | null;
  projectMemoryMd?: string | null;
  sharedAgentNotesMd?: string | null;
  sharedContractMd?: string | null;
  mode: 'new' | 'resume' | 'steer' | 'fork';
}

export interface ExternalRuntimeInterruptParams {
  sessionRefId: string;
  nativeSessionId: string;
}

export interface ExternalRuntimeInteractionAskParams {
  sessionRefId: string;
  taskId: string;
  kind: InteractionKind;
  riskLevel: RiskLevel;
  payload: Record<string, unknown>;
}
