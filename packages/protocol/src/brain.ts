import type {
  AgentKind,
  ChannelKind,
  InputModality,
  InteractionRecord,
  MachineRecord,
  ModalityOverride,
  OutputModality,
  ProjectRecord,
  TaskRecord,
} from './entities.js';

export interface InboundEnvelope {
  requestId: string;
  channel: ChannelKind;
  sourceDeviceId?: string | null;
  conversationId?: string | null;
  inputModality: InputModality;
  text?: string;
  attachmentIds?: string[];
  attachments?: Array<{
    attachmentId?: string;
    dataUrl?: string;
    dataBase64?: string;
    mimeType?: string;
    fileName?: string;
    width?: number | null;
    height?: number | null;
  }>;
  audioBufferBase64?: string;
  audioFormat?: 'pcm16' | 'wav' | 'opus' | 'webm' | 'mp4' | 'mp3';
  replyToTaskId?: string | null;
  requestedVoiceCallback?: boolean;
  handsFreeActive?: boolean;
  explicitTargetMachine?: string | null;
  explicitTargetProject?: string | null;
  explicitTargetAgent?: AgentKind | null;
  explicitMode?: 'direct' | 'dag';
  sourceMeta?: Record<string, unknown>;
}

export type RouterIntent =
  | 'chat'
  | 'dispatch_single'
  | 'followup_task'
  | 'query_status'
  | 'resolve_hitl'
  | 'orchestrate_dag';

export interface RouterDecision {
  intent: RouterIntent;
  conv_title?: string | null;
  task_title?: string | null;
  task_prompt?: string | null;
  target_machine: string | null;
  target_project: string | null;
  target_agent: AgentKind | null;
  target_task_id: string | null;
  target_interaction_id?: string | null;
  hitl_action?: 'allow' | 'deny' | 'answer' | null;
  hitl_answer?: string | null;
  modality_override: ModalityOverride;
  voice_ack: string;
  chat_reply?: string | null;
  confidence: number;
  clarify_question: string | null;
}

export interface RouterContextSnapshot {
  machines: MachineRecord[];
  projects: ProjectRecord[];
  recentTasks: TaskRecord[];
  pendingInteractions: InteractionRecord[];
}

export interface DagSubtaskSpec {
  subtaskKey: string;
  title: string;
  agentKind: AgentKind;
  prompt: string;
  dependsOnKeys: string[];
}

export interface DagPlan {
  title: string;
  sharedContractMd: string;
  subtasks: DagSubtaskSpec[];
}

export interface DagSynthesisReport {
  compatible: boolean;
  summaryMd: string;
  voiceBrief: string;
  mergeInstructions: string[];
}

export interface ReplyModalityContext {
  isAsyncCompletion: boolean;
  inputModality?: InputModality;
  explicitOverride: ModalityOverride;
  requestedVoiceCallback?: boolean;
  handsFreeActive?: boolean;
}

export interface ResolvedReplyModality {
  outputModality: OutputModality;
  includeTwoLineTextFallback: boolean;
  includeListenButton: boolean;
}

export interface GatewayDispatchResponse {
  requestId: string;
  conversationId?: string | null;
  intent: RouterIntent;
  decision: RouterDecision;
  outputModality: OutputModality;
  textReply: string;
  twoLineFallbackText: string;
  spokenText: string | null;
  transcript?: string;
  audioError?: string;
  audioBase64?: string | null;
  audioMimeType?: string | null;
  task?: TaskRecord | null;
  childTasks?: TaskRecord[];
  needsClarification?: boolean;
}
