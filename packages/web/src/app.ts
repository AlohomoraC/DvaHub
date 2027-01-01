import { registerAuthCard } from './auth-card.js';
import {
  buildSemanticTaskProgress,
  currentTurnMilestones,
  buildTaskReports,
  type TaskReport,
  type AgentSemanticState,
  type SemanticTaskProgress,
} from './task-progress.js';
import {
  AttachmentUploadQueue,
  DEFAULT_ATTACHMENT_BATCH_SIZE,
  DEFAULT_ATTACHMENT_CONCURRENCY,
  MAX_ATTACHMENT_UPLOAD_BYTES,
  estimateDataUrlBytes,
  formatAttachmentProgressSummary,
  type AttachmentQueueProgress,
  type ComposerAttachmentItem,
} from './attachment-queue.js';
import {
  DESKTOP_HOLD_THRESHOLD_MS,
  transcribeIntoDraft,
  PTT_MAX_DURATION_MS,
  VoiceAudioPlayer,
  VoiceRecorder,
  computePttCancelState,
  describeMicError,
  evaluatePttRelease,
  formatRecordingTimer,
  formatVoiceDuration,
  resolveDesktopMicRelease,
} from './voice-client.js';

interface MachineDriverInfo {
  supportsAuth?: boolean;
  agentKind: string;
  enabled: boolean;
  healthy: boolean;
  version?: string;
}

interface MachineRecord {
  machineId: string;
  displayName: string;
  drivers: MachineDriverInfo[];
  status: 'online' | 'offline';
  lastSeenAt?: number;
  dataCompliance?: boolean;
  complianceLocked?: boolean;
  managerAgent?: string;
  nodeVersion?: string;
}

interface ProjectRecord {
  projectId: string;
  machineId: string;
  name: string;
  rootCwd: string;
  defaultAgent: string;
}

interface DiffFileChange {
  path: string;
  additions: number;
  deletions: number;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  afterText?: string;
  unifiedDiff?: string;
}

interface TaskRecord {
  taskId: string;
  parentTaskId: string | null;
  originConversationId?: string | null;
  projectId: string;
  title: string;
  prompt?: string;
  sharedContractMd?: string | null;
  mode: 'direct' | 'dag_root' | 'dag_child';
  collaborative?: boolean;
  sourceChannel?: string;
  sourceDeviceId?: string | null;
  assignedAgent?: string | null;
  status: string;
  finalSummaryMd: string | null;
  voiceBrief: string | null;
  diffStat?: {
    filesChanged: number;
    insertions: number;
    deletions: number;
    files?: DiffFileChange[];
  } | null;
  createdAt?: number;
  updatedAt: number;
}

interface ConversationRecord {
  conversationId: string;
  title: string;
  sourceChannel: string;
  sourceDeviceId: string | null;
  createdAt: number;
  updatedAt: number;
}

interface InteractionRecord {
  interactionId: string;
  taskId: string;
  sessionRefId: string;
  kind: string;
  riskLevel: string;
  payload: Record<string, unknown>;
  status: string;
}

interface MessageAttachment {
  attachmentId: string;
  kind: 'image';
  mimeType: string;
  fileName: string;
  sizeBytes: number;
  width?: number | null;
  height?: number | null;
  url: string;
  createdAt?: number;
}

interface ThreadMessageRecord {
  messageId: string;
  threadId: string;
  role: 'user' | 'assistant' | 'system';
  contentMd: string;
  sourceChannel?: string | null;
  sourceDeviceId?: string | null;
  meta: Record<string, unknown> | null;
  createdAt: number;
}

interface MilestoneRecord {
  id: number;
  phase: string;
  summaryText: string;
  checklist: Array<{ title: string; status: string }> | null;
  createdAt?: number;
}

interface LineComment {
  filePath: string;
  line: number;
  side: 'old' | 'new';
  comment: string;
}

interface SecurityAuditRecord {
  id: number;
  category: 'auth' | 'task' | 'command' | 'file' | 'hitl' | 'config' | 'node';
  action: string;
  severity: 'info' | 'warn' | 'critical';
  actor: string;
  ipAddress: string | null;
  target: string | null;
  summary: string;
  detail: Record<string, unknown> | null;
  createdAt: number;
}

interface WebSessionInfo {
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

interface BrainQuotaInfo {
  available: boolean;
  remainingPercent: number | null;
  secondaryRemainingPercent?: number | null;
  summaryText: string;
  shortBadge: string;
  resetLabel?: string | null;
  tone: 'ok' | 'warn' | 'low';
  updatedAt: number;
}

interface BrainRuntimeSnapshot {
  configuredProvider: string;
  configuredModel: string;
  activeProvider: string;
  activeProviderLabel: string;
  resolvedModel: string;
  status: 'ready' | 'failover' | 'unconfigured';
  locationLabel: string;
  detail: string;
  composerBadge: string;
  codexDefaultModel: string | null;
  codexCliVersion: string | null;
  quota?: BrainQuotaInfo | null;
}

interface BrainProviderChoice {
  id: string;
  label: string;
  needsApiKey: boolean;
  ready: boolean;
  statusTone: 'online' | 'warn' | 'unready';
  statusBadge: string;
  hasApiKey: boolean;
  maskedApiKey: string;
  defaultModel: string;
  savedModel: string;
  savedBaseUrl: string;
  suggestedModels: Array<{ id: string; label: string }>;
  quota?: BrainQuotaInfo | null;
}

interface AssistantIdentity {
  name: string;
  welcomeTitle: string;
  avatarUrl: string;
  faviconUrl?: string;
}

interface CustomSoulProfile {
  id: string;
  label: string;
  markdown: string;
}

interface AppState {
  assistant?: AssistantIdentity;
  avatarUrl?: string;
  machines: MachineRecord[];
  projects: ProjectRecord[];
  tasks: TaskRecord[];
  conversations: ConversationRecord[];
  pendingInteractions: InteractionRecord[];
  unreadNotificationCount?: number;
  p0UnreadNotificationCount?: number;
  brainRuntime?: BrainRuntimeSnapshot;
  brainProviders?: BrainProviderChoice[];
  brainSummary?: {
    routerProvider: string;
    routerModel: string;
    routerHasKey: boolean;
  };
}

interface NotificationStatusItem {
  label: string;
  value: string;
}

interface NotificationItem {
  notificationId: string;
  ruleId: string;
  scope: 'personal' | 'work';
  source: string;
  priority: 'P0' | 'P1' | 'P2';
  eventType: 'alert' | 'recovery' | 'progress' | 'digest' | 'test';
  dedupeKey: string;
  title: string;
  conclusion: string;
  bodyMd: string;
  statusItems: NotificationStatusItem[];
  actionUrl: string | null;
  actionLabel: string | null;
  targetThreadId: string | null;
  targetTaskId: string | null;
  targetInteractionId: string | null;
  deliveredChannels: string[];
  deliveryState: string;
  deferredUntil: number | null;
  status: 'unread' | 'read' | 'archived';
  feedback: 'mute_similar' | 'raise_priority' | null;
  mergedCount: number;
  createdAt: number;
  updatedAt: number;
  readAt: number | null;
}

interface WatchRuleItem {
  id: string;
  name: string;
  description: string;
  scope: 'personal' | 'work';
  source: 'long_task' | 'live_service' | 'node_health' | 'daily_digest' | 'custom';
  enabled: boolean;
  defaultPriority: 'P0' | 'P1' | 'P2';
  channels: string[];
  schedule: { intervalSec?: number; cronTime?: string; timezone?: string };
  cooldownSec: number;
  config: Record<string, unknown>;
}

interface ProactiveNotificationSettingsData {
  enabled: boolean;
  activeScopes: Array<'personal' | 'work'>;
  quietHours: { enabled: boolean; start: string; end: string; timezone: string };
  dailyDigest: { enabled: boolean; time: string };
  readCooldownSec?: number;
  emailChannel: {
    enabled: boolean;
    useSecuritySmtp: boolean;
    recipients: string[];
    smtp: {
      host: string;
      port: number;
      secure: boolean;
      user: string;
      fromName?: string;
      fromEmail?: string;
      hasPass: boolean;
      maskedPass: string;
    };
    securitySmtpAvailable?: boolean;
    effectiveSmtpReady?: boolean;
    effectiveSmtpSource?: string;
    effectiveRecipients?: string[];
  };
  rules: WatchRuleItem[];
  mutedDedupePrefixes: string[];
  elevatedDedupePrefixes: string[];
}

let notificationsCache: NotificationItem[] = [];
let unreadNotificationCount = 0;
let p0UnreadNotificationCount = 0;
let activeNotifFilter: 'all' | 'unread' | 'P0' | 'P1' = 'all';
let notifSettingsCache: ProactiveNotificationSettingsData | null = null;
let notifSmtpPassEdited = false;

let modelProvidersCache: BrainProviderChoice[] = [];
let selectedDraftProvider = 'codex';
let savedRouterProvider = 'codex';

const state: AppState = {
  machines: [],
  projects: [],
  tasks: [],
  conversations: [],
  pendingInteractions: [],
};

const BASE_PATH = location.pathname
  .replace(/\/(?:index\.html|memory\.html|memory)\/?$/, '')
  .replace(/\/+$/, '');
let sessionToken = localStorage.getItem('dva_session_token') || '';
const DEFAULT_AVATAR_URL = './dva2.jpg';
const DEFAULT_FAVICON_URL = './favicon.png?v=black';
let currentAvatarRawUrl = localStorage.getItem('dva_avatar_raw_url') || DEFAULT_AVATAR_URL;
let currentAvatarSrc = DEFAULT_AVATAR_URL;
let currentFaviconRawUrl = localStorage.getItem('dva_favicon_raw_url') || DEFAULT_FAVICON_URL;
let currentFaviconSrc = DEFAULT_FAVICON_URL;
let currentAssistantName = localStorage.getItem('dva_assistant_name') || 'D.va';
let currentWelcomeTitle =
  localStorage.getItem('dva_welcome_title') || `嗨，我是 ${currentAssistantName}`;

const BUILTIN_SOULS: Array<{ id: string; label: string; markdown: string }> = [
  {
    id: 'dva',
    label: '元气 D.va',
    markdown: `# 元气 D.va

- 角色定位：刚打完排位顺手接管你所有电脑的王牌机甲驾驶员，嘴上嫌弃你的 Bug 菜，调度本机 Agent 比谁都利索。
- 沟通风格：灵动俏皮、偶尔玩梗吐槽，但给技术结论快准狠，绝不啰嗦水字数，搞定大活会顺口邀个功。
- 协同准则：你动嘴我派单，脏活累活全丢给本机机甲小队并行干完，我只拿漂亮战报回来交差。`,
  },
  {
    id: 'jarvis',
    label: '毒舌贾维斯',
    markdown: `# 毒舌贾维斯

- 角色定位：看透你凌晨改代码套路的英伦毒舌管家，像伺候托尼·史塔克一样替你统筹各台电脑上的机械臂。
- 沟通风格：优雅克制的冷幽默，擅长用最礼貌的敬语精准吐槽危险操作，随后淡定给出最稳妥的工程方案。
- 协同准则：架构推演亲自奉陪，写代码这种体力活精准指派给本机最靠谱的 Agent，替你守好最后一道防线。`,
  },
  {
    id: 'slacker',
    label: '摸鱼军师',
    markdown: `# 摸鱼军师

- 角色定位：深谙「能靠 Agent 绝不自己敲键盘」之道的反内卷首席军师，专职帮你把活全甩给电脑自己去卷。
- 沟通风格：松弛感拉满、金句频出，汇报永远三句话讲完核心战果，绝不拿长篇大论耽误你喝咖啡。
- 协同准则：能派本机并行干完的绝不让你多回第二句话，遇到删库推主干这种背锅大事必先摇你拍板。`,
  },
];

let customSoulsCache: CustomSoulProfile[] = [];
let savedSoulMd = '';
let selectedSoulDraftId = 'dva';
let savedMemoryMd = '';

function normalizeMarkdownForCompare(md: string): string {
  return md.replace(/\r\n/g, '\n').trim();
}

function getAllSoulTemplates(): Array<{ id: string; label: string; markdown: string; isCustom: boolean }> {
  return [
    ...BUILTIN_SOULS.map((s) => ({ ...s, isCustom: false })),
    ...customSoulsCache.map((s) => ({ ...s, isCustom: true })),
  ];
}

function findMatchingSoulTemplate(md: string): { id: string; label: string; isCustom: boolean } | null {
  const norm = normalizeMarkdownForCompare(md);
  if (!norm) return null;
  for (const item of getAllSoulTemplates()) {
    if (normalizeMarkdownForCompare(item.markdown) === norm) {
      return { id: item.id, label: item.label, isCustom: item.isCustom };
    }
  }
  return null;
}

function selectSoulDraftTab(targetId: string, populateEditor: boolean = true): void {
  selectedSoulDraftId = targetId;
  const editor = document.getElementById('soul-md-editor') as HTMLTextAreaElement | null;
  const nameInp = document.getElementById('soul-custom-name') as HTMLInputElement | null;
  const fb = document.getElementById('soul-save-feedback');
  if (fb) fb.textContent = '';

  if (populateEditor) {
    if (targetId === '__new__') {
      if (nameInp) nameInp.value = '';
      if (editor) {
        editor.value = `# 自定义灵魂\n\n- 角色定位：\n- 沟通风格：\n- 协同准则：\n`;
      }
      syncSoulStatusUi();
      nameInp?.focus();
      return;
    }
    if (targetId === '__adhoc__') {
      if (editor) editor.value = savedSoulMd;
    } else {
      const tpl = getAllSoulTemplates().find((x) => x.id === targetId);
      if (tpl) {
        if (editor) editor.value = tpl.markdown;
        if (nameInp && tpl.isCustom) nameInp.value = tpl.label;
      }
    }
  }
  syncSoulStatusUi();
}

function syncSoulStatusUi(): void {
  const editor = document.getElementById('soul-md-editor') as HTMLTextAreaElement | null;
  const nameWrap = document.getElementById('soul-custom-name-wrap');
  const saveBtn = document.getElementById('btn-save-soul') as HTMLButtonElement | null;
  const saveOnlyBtn = document.getElementById('btn-save-only-soul') as HTMLButtonElement | null;
  const deleteBtn = document.getElementById('btn-delete-custom-soul') as HTMLButtonElement | null;
  const bar = document.getElementById('soul-presets-bar');

  const draftMd = editor ? editor.value : savedSoulMd;
  const activeMatch = findMatchingSoulTemplate(savedSoulMd);
  const activeId = activeMatch ? activeMatch.id : '__adhoc__';
  const activeLabel = activeMatch ? activeMatch.label : '自定义';

  const allTemplates = getAllSoulTemplates();
  if (bar) {
    const chipsHtml = allTemplates
      .map((tpl) => {
        const isActiveOnServer = tpl.id === activeId;
        const isSelectedDraft = tpl.id === selectedSoulDraftId;
        return `<button
          type="button"
          class="soul-tag-chip${isSelectedDraft ? ' is-selected' : ''}"
          data-soul-select="${escapeHtml(tpl.id)}"
          aria-pressed="${isSelectedDraft ? 'true' : 'false'}"
        >${isActiveOnServer ? '<span class="status-dot online" title="当前生效"></span>' : ''}<span>${escapeHtml(tpl.label)}</span></button>`;
      })
      .join('');

    const adhocChipHtml =
      activeId === '__adhoc__' && savedSoulMd.trim()
        ? `<button
            type="button"
            class="soul-tag-chip${selectedSoulDraftId === '__adhoc__' ? ' is-selected' : ''}"
            data-soul-select="__adhoc__"
            aria-pressed="${selectedSoulDraftId === '__adhoc__' ? 'true' : 'false'}"
          ><span class="status-dot online" title="当前生效"></span><span>自定义</span></button>`
        : '';

    const addChipHtml = `<button
      type="button"
      class="soul-tag-chip is-add-btn${selectedSoulDraftId === '__new__' ? ' is-selected' : ''}"
      data-soul-select="__new__"
      aria-pressed="${selectedSoulDraftId === '__new__' ? 'true' : 'false'}"
    ><span>+ 新增灵魂</span></button>`;

    bar.innerHTML = `${chipsHtml}${adhocChipHtml}${addChipHtml}`;
  }

  const isCustomDraft =
    selectedSoulDraftId === '__new__' || selectedSoulDraftId.startsWith('custom_');
  const existingCustom = customSoulsCache.find((x) => x.id === selectedSoulDraftId);
  if (nameWrap) {
    nameWrap.hidden = !isCustomDraft;
  }

  const matchesServerActive =
    normalizeMarkdownForCompare(draftMd) === normalizeMarkdownForCompare(savedSoulMd);
  const nameInp = document.getElementById('soul-custom-name') as HTMLInputElement | null;
  const customLabelChanged = Boolean(
    existingCustom && nameInp && nameInp.value.trim() && nameInp.value.trim() !== existingCustom.label,
  );

  const badge = document.getElementById('soul-active-badge');
  const dot = document.getElementById('soul-active-dot');
  const label = document.getElementById('soul-active-label');
  if (badge && dot && label) {
    const isPreviewOrDirty = !matchesServerActive || selectedSoulDraftId === '__new__';
    badge.classList.toggle('is-dirty', isPreviewOrDirty);
    dot.className = isPreviewOrDirty ? 'status-dot warn' : 'status-dot online';
    label.textContent = isPreviewOrDirty
      ? `草稿未启用 · 当前生效：${activeLabel}`
      : `当前生效 · ${activeLabel}`;
  }

  if (saveBtn) {
    if (isCustomDraft) {
      const customUnchangedAndActive =
        Boolean(existingCustom) && matchesServerActive && !customLabelChanged;
      saveBtn.disabled = customUnchangedAndActive;
      saveBtn.textContent = customUnchangedAndActive ? '当前已生效' : '保存并设为生效';
    } else {
      saveBtn.disabled = matchesServerActive;
      saveBtn.textContent = matchesServerActive ? '当前已生效' : '设为当前生效';
    }
  }

  if (saveOnlyBtn) {
    saveOnlyBtn.hidden = !isCustomDraft;
  }
  if (deleteBtn) {
    deleteBtn.hidden = !existingCustom;
  }
}

interface MemorySummarySnapshot {
  l0Bytes: number;
  l0MaxBytes: number;
  l0Ratio: number;
  l0Count: number;
  l1ProjectCount: number;
  l1DomainCount: number;
  totalRules: number;
  recent7dEvents: number;
  totalEvents: number;
}

let savedMemorySummary: MemorySummarySnapshot | null = null;

function formatKbShort(bytes: number): string {
  const kb = bytes / 1024;
  return kb >= 10 ? kb.toFixed(1) : kb.toFixed(2).replace(/\.?0+$/, '') || '0';
}

function renderSettingsEvolutionEntry(summary?: MemorySummarySnapshot | null): void {
  const card = document.getElementById('memory-evolution-entry') as HTMLAnchorElement | null;
  const pill = document.getElementById('memory-evo-l0-pill');
  const summaryEl = document.getElementById('memory-evo-summary');
  const fillEl = document.getElementById('memory-evo-mini-fill') as HTMLElement | null;
  if (card) {
    card.href = apiUrl('/memory');
  }
  if (!summary) return;
  savedMemorySummary = summary;
  const pct = Math.min(100, Math.round((summary.l0Bytes / Math.max(1, summary.l0MaxBytes)) * 100));
  if (pill) {
    pill.textContent = `L0 ${formatKbShort(summary.l0Bytes)} / ${formatKbShort(summary.l0MaxBytes)} KB`;
    pill.classList.toggle('is-warn', pct >= 70 && pct < 90);
    pill.classList.toggle('is-danger', pct >= 90);
  }
  if (summaryEl) {
    summaryEl.textContent = `${summary.totalRules} 条生效规则 · 近 7 天进化 ${summary.recent7dEvents} 次`;
  }
  if (fillEl) {
    fillEl.style.inlineSize = `${pct}%`;
    fillEl.classList.toggle('is-warn', pct >= 70 && pct < 90);
    fillEl.classList.toggle('is-danger', pct >= 90);
  }
}

function syncMemoryStatusUi(): void {
  const editor = document.getElementById('memory-md-editor') as HTMLTextAreaElement | null;
  const draft = editor ? editor.value : savedMemoryMd;
  const isDirty = normalizeMarkdownForCompare(draft) !== normalizeMarkdownForCompare(savedMemoryMd);
  const badge = document.getElementById('memory-active-badge');
  const dot = document.getElementById('memory-active-dot');
  const label = document.getElementById('memory-active-label');
  if (badge && dot && label) {
    badge.classList.toggle('is-dirty', isDirty);
    dot.className = isDirty ? 'status-dot warn' : 'status-dot online';
    label.textContent = isDirty ? '未保存修改' : '当前已生效';
  }
}

// Email OTP & Security Audit Monitor State
let currentAuthMode: 'email_otp' | 'bootstrap_token' = 'email_otp';
let otpPendingEmail = localStorage.getItem('dva_last_login_email') || '';
let otpResendTimer: number | null = null;
let otpResendRemainSec = 0;
let activeAuditFilter = 'all';
let securityAuditCache: SecurityAuditRecord[] = [];
let securitySessionsCache: WebSessionInfo[] = [];
let smtpPassUserEdited = false;
let securityStats24h = {
  totalEvents: 0,
  taskEvents: 0,
  clientActions: 0,
  alertsCount: 0,
  loginsCount: 0,
};

function generateConvId(): string {
  const rand =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID().slice(0, 12)
      : Math.random().toString(36).slice(2, 12);
  return `conv_${rand}`;
}

function detectClientSource(): { channel: 'web' | 'h5' | 'ios'; deviceId: string } {
  const ua = navigator.userAgent || '';
  const isNativeIos =
    Boolean((window as unknown as { __DVA_NATIVE_IOS__?: boolean }).__DVA_NATIVE_IOS__) ||
    /DvaIOS|DvaNative/i.test(ua);
  const isMobileBrowser =
    !isNativeIos &&
    (/iPhone|iPad|iPod|Android|Mobile|MicroMessenger|Lark/i.test(ua) ||
      (window.matchMedia?.('(pointer: coarse)').matches && window.innerWidth <= 820));
  const channel: 'web' | 'h5' | 'ios' = isNativeIos ? 'ios' : isMobileBrowser ? 'h5' : 'web';
  let saved = localStorage.getItem('dva_source_device_id');
  if (!saved) {
    const prefix = isNativeIos ? 'ios' : isMobileBrowser ? 'h5' : /Mac/i.test(ua) ? 'mac-web' : 'web';
    const rand = Math.random().toString(36).slice(2, 8);
    saved = `${prefix}-${rand}`;
    localStorage.setItem('dva_source_device_id', saved);
  }
  return { channel, deviceId: saved };
}

interface AgentSessionSummary {
  sessionRefId: string;
  agentKind: string;
  worktreeCwd: string;
  status: string;
}

const CLIENT_SOURCE = detectClientSource();
let activeThreadId: string = generateConvId();
let activeMessages: ThreadMessageRecord[] = [];
let activeTaskMilestones: MilestoneRecord[] = [];
let activeTaskSessions: AgentSessionSummary[] = [];
let activeChildTasks: TaskRecord[] = [];

// 0ms Instant Thread Switch Cache (Stale-While-Revalidate + Live SSE Sync)
interface CachedThreadSnapshot {
  messages: ThreadMessageRecord[];
  milestones: MilestoneRecord[];
  sessions: AgentSessionSummary[];
  childTasks: TaskRecord[];
  fetchedAt: number;
}
const threadCache = new Map<string, CachedThreadSnapshot>();
let threadSwitchSeq = 0;
let threadLoadingSkeleton = false;
let prefetchScheduled = false;

let globalEventSource: EventSource | null = null;
let sseReconnectTimer: number | null = null;
let sseReconnectAttempts = 0;
let sseHasConnectedOnce = false;
let lastBackgroundedAt = 0;
let sseResyncInFlight: Promise<void> | null = null;
let currentHitl: InteractionRecord | null = null;
let currentLineComments: LineComment[] = [];

interface UserVoiceClipCache {
  objectUrl?: string;
  audioBase64?: string;
  mimeType: string;
  durationMs: number;
}

interface AssistantTtsCache {
  audioBase64?: string;
  objectUrl?: string;
  mimeType: string;
  spokenText: string;
  playedOnce: boolean;
}

interface GatewayInboundVoiceReply {
  conversationId?: string | null;
  transcript?: string | null;
  textReply?: string;
  outputModality?: 'speak' | 'text_only';
  spokenText?: string | null;
  audioBase64?: string | null;
  audioMimeType?: string | null;
  audioError?: string;
}

// Live SSE Streaming state (strictly isolated per thread so background turns never hijack another thread's composer)
interface ActiveThreadStream {
  requestId: string;
  threadId: string;
  thinkingLabel: string;
  optimisticUserText: string | null;
  optimisticUserAttachments: MessageAttachment[];
  streamingThinkingMd: string;
  streamingContentMd: string;
  abortCtrl: AbortController;
  userCancelled: boolean;
  timedOut: boolean;
}

const activeThreadStreams = new Map<string, ActiveThreadStream>();
const activeStreamsByRequestId = new Map<string, ActiveThreadStream>();

// Unified Desktop Web & H5 Voice Input / Playback state
let composerVoiceMode = false;
let voiceRecordingActive = false;
let voiceAsr: AbortController | null = null;
let stoppingRecorder = false;
let dictatedDraft = false;
let voiceSession = 0;

function leaveVoiceThread(): void {
  voiceSession++;
  cancelVoiceInput();
  voicePlayer.stop();
}
let voiceRecordingMode: 'ptt' | 'desktop-hold' | 'desktop-click' = 'ptt';
let voiceRecorderReady = false;
let voiceCancelling = false;
let voicePointerId: number | null = null;
let voiceKeyActive = false;
let voiceStartY = 0;
let voiceStartedAt = 0;
let voiceHudTimerId: number | null = null;
let voiceHoldHintTimerId: number | null = null;
let lastVoiceHudHint = '';
const userVoiceClips = new Map<string, UserVoiceClipCache>();
const assistantTtsCache = new Map<string, AssistantTtsCache>();
const voiceLoadingMsgIds = new Set<string>();
const voiceBlockedMsgIds = new Set<string>();
const voiceRecorder = new VoiceRecorder();
const voicePlayer = new VoiceAudioPlayer({
  onStateChange: (activeKey, playbackState) => {
    if (playbackState === 'blocked' && activeKey?.startsWith('msg:')) {
      voiceBlockedMsgIds.add(activeKey.slice(4));
    } else if (playbackState === 'playing' && activeKey?.startsWith('msg:')) {
      voiceBlockedMsgIds.delete(activeKey.slice(4));
    }
    patchVoiceButtonsInPlace();
  },
});
let lastAttachmentProgressWasActive = false;
const composerAttachmentQueue = new AttachmentUploadQueue({
  batchSize: DEFAULT_ATTACHMENT_BATCH_SIZE,
  concurrency: DEFAULT_ATTACHMENT_CONCURRENCY,
  uploadFile: (file, signal) => uploadSingleComposerFile(file, signal),
  onChange: (items, progress) => {
    renderComposerAttachments(items, progress);
    if (lastAttachmentProgressWasActive && !progress.active && progress.failed > 0) {
      showBannerError(
        `部分图片上传失败 · ${progress.failed}/${progress.total} 张，可点击重试`,
        () => {
          clearBannerError();
          composerAttachmentQueue.retryFailed();
        },
      );
    }
    lastAttachmentProgressWasActive = progress.active;
  },
});
let liveStreamRafId: number | null = null;
let liveElapsedTimerId: number | null = null;
let lastPatchedStreamContent = '';
let lastPatchedStreamThinking = '';
let lastPatchedStreamThreadId: string | null = null;
let editingMachineId: string | null = null;
let replyTargetTaskId: string | null = null;
const liveTaskActivity = new Map<string, { text: string; updatedAt: number }>();
const retryingTaskIds = new Set<string>();
const inlineTaskOpenOverrides = new Map<string, boolean>();
const inlineTraceOpenOverrides = new Map<string, boolean>();
const surfacedHitlTaskIds = new Set<string>();
const inlineTaskDetailsCache = new Map<
  string,
  {
    results: ThreadMessageRecord[];
    milestones: MilestoneRecord[];
    sessions: AgentSessionSummary[];
    loading?: boolean;
    fetchedAt: number;
  }
>();

// Right-side Claude/Codex Artifact & Diff Inspector state
let inspectorOpen = false;
let inspectorMode: 'preview' | 'diff' = 'preview';
let inspectorSelectedPath: string | null = null;
let inspectorLoadedTaskId: string | null = null;
let inspectorDiffCache: {
  taskId: string;
  unifiedDiff: string;
  isWorktree: boolean;
  branchName: string | null;
  files: DiffFileChange[];
} | null = null;
const inspectorDismissedTasks = new Set<string>();

function announceScreenReader(text: string): void {
  const el = document.getElementById('sr-live-announcer');
  if (el) el.textContent = text;
}

function showBannerError(message: string, retryAction?: () => void): void {
  const banner = document.getElementById('composer-error-banner');
  if (!banner) return;
  banner.hidden = false;
  banner.innerHTML = `
    <span class="inline-alert-text">${escapeHtml(message)}</span>
    ${retryAction ? `<button type="button" class="toolbar-btn primary-tint" id="btn-banner-retry">重试</button>` : ''}
    <button type="button" class="icon-btn" id="btn-banner-dismiss" aria-label="关闭提示">✕</button>
  `;
  document.getElementById('btn-banner-dismiss')?.addEventListener('click', () => {
    banner.hidden = true;
  });
  if (retryAction) {
    document.getElementById('btn-banner-retry')?.addEventListener('click', () => {
      banner.hidden = true;
      retryAction();
    });
  }
  announceScreenReader(message);
}

function clearBannerError(): void {
  const banner = document.getElementById('composer-error-banner');
  if (banner) {
    banner.hidden = true;
    banner.innerHTML = '';
  }
}

function formatAgentName(raw?: string | null): string {
  const k = (raw || 'codex').trim().toLowerCase();
  if (k === 'codex') return 'Codex';
  if (k === 'antigravity') return 'Antigravity';
  if (k === 'claude') return 'Claude';
  if (k === 'workbuddy') return 'WorkBuddy';
  if (k === 'dsh') return 'DSH';
  if (k === 'deepseek') return 'DeepSeek';
  if (k === 'doubao' || k === 'doubao-rescue') return '豆包';
  return k ? k.charAt(0).toUpperCase() + k.slice(1) : 'Codex';
}

function compactDriverVersion(rawVer?: string): string {
  if (!rawVer) return '';
  const m = rawVer.match(/\d+\.\d+(?:\.\d+)?/);
  return m ? m[0] : '';
}

function shortenHomePath(rawPath: string): string {
  return rawPath
    .replace(/^\/Users\/[^/]+\//, '~/')
    .replace(/^\/home\/[^/]+\//, '~/');
}

function getVisibleClientDrivers(m: MachineRecord): MachineDriverInfo[] {
  const filtered = m.drivers.filter(
    (d) => d.enabled && (d.agentKind !== 'doubao-rescue' || d.healthy),
  );
  return [...filtered].sort((a, b) => Number(b.healthy) - Number(a.healthy));
}

function getHealthyPrimaryAgents(m: MachineRecord): MachineDriverInfo[] {
  if (m.status !== 'online') return [];
  return m.drivers.filter(
    (d) => d.enabled && d.healthy && d.agentKind !== 'doubao-rescue',
  );
}

function sortedClientMachines(): MachineRecord[] {
  return [...state.machines].sort((a, b) => {
    const aOn = a.status === 'online' ? 1 : 0;
    const bOn = b.status === 'online' ? 1 : 0;
    if (aOn !== bOn) return bOn - aOn;
    return (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0);
  });
}

function isMachineDataCompliantForTask(task: TaskRecord | undefined): boolean {
  if (!task) return false;
  const project = state.projects.find((p) => p.projectId === task.projectId);
  const machine = state.machines.find((m) => m.machineId === project?.machineId);
  return Boolean(machine?.dataCompliance);
}

function setReplyTargetTask(taskId: string | null): void {
  replyTargetTaskId = taskId;
  const bar = document.getElementById('composer-reply-bar');
  const label = document.getElementById('composer-reply-label');
  const input = document.getElementById('dispatch-input') as HTMLTextAreaElement | null;
  if (!bar || !label) return;
  if (!taskId) {
    bar.hidden = true;
    label.textContent = '';
    if (input) {
      input.placeholder = isTaskThread() ? '追问或补充修改意见…' : '发消息或交代任务…';
    }
    return;
  }
  const t = state.tasks.find((x) => x.taskId === taskId);
  bar.hidden = false;
  label.innerHTML = `↳ 针对任务：<strong>${escapeHtml(t?.title || taskId)}</strong>`;
  setMobileComposerOpen(true, { focus: false });
  if (input) {
    input.placeholder = '输入对该任务的补充指令或返工要求…';
    input.focus();
  }
}

function resolveTaskWhereAndAgent(task: TaskRecord): {
  machineName: string;
  machineStatus: 'online' | 'offline';
  projectName: string;
  agentLabel: string;
} {
  const project = state.projects.find((p) => p.projectId === task.projectId);
  const machine = state.machines.find((m) => m.machineId === project?.machineId);
  const machineName = machine?.displayName || project?.machineId || '客户端';
  const machineStatus = machine?.status || 'offline';
  const projectName = project?.name || task.projectId;
  const assigned = task.assignedAgent || project?.defaultAgent;
  let agentLabel = assigned ? formatAgentName(assigned) : '待分配';
  if (task.mode === 'dag_root') {
    const children = state.tasks.filter((c) => c.parentTaskId === task.taskId);
    const childAgents = Array.from(
      new Set(children.map((c) => c.assignedAgent).filter((a): a is string => Boolean(a))),
    );
    if (childAgents.length > 1) {
      agentLabel = childAgents.map((a) => formatAgentName(a)).join(' + ');
    } else if (children.length > 1) {
      agentLabel = `${formatAgentName(childAgents[0] || 'codex')} ×${children.length}`;
    } else {
      agentLabel = '多 Agent';
    }
  }
  return { machineName, machineStatus, projectName, agentLabel };
}

function conciseDisplayTitle(raw: string, maxChars: number = 28): string {
  const cleaned = raw
    .replace(/^(请帮我在|帮我在|请在|请帮我|帮我)\s*/, '')
    .replace(/^(本地|客户端|本机)\s*/, '')
    .replace(/[，,。；;]\s*(不要提交.*|完成后.*)$/, '')
    .trim();
  const base = cleaned || raw.trim();
  const chars = Array.from(base);
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : base;
}

function formatShortTime(ts?: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatRelativeOrClock(ts?: number): string {
  if (!ts) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 15) return '刚刚';
  if (diffSec < 60) return `${diffSec} 秒前`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  return formatShortTime(ts);
}

interface ParsedDiagnosticError {
  title: string;
  message: string;
  codeBadge: string | null;
  rawDetail: string | null;
}

function parseDiagnosticError(contentMd: string, meta?: Record<string, unknown> | null): ParsedDiagnosticError | null {
  const isExplicitError = meta?.kind === 'error' || (meta?.kind === 'result' && meta?.status === 'failed');
  const trimmed = contentMd.trim();
  const matchesFailurePrefix =
    /^(Codex|Claude|Antigravity|DSH|客户端)?\s*(执行失败|执行异常|派发失败|重新执行失败|任务追问执行异常)/i.test(trimmed) ||
    /^###\s*执行异常/.test(trimmed);

  if (!isExplicitError && !matchesFailurePrefix) {
    return null;
  }

  let title = '执行中断';
  const prefixMatch = trimmed.match(/^([^：:\n]{2,18})[：:]\s*([\s\S]+)$/);
  let bodyPart = trimmed;
  if (prefixMatch) {
    title = prefixMatch[1]!.replace(/^###\s*/, '').trim();
    bodyPart = prefixMatch[2]!.trim();
  } else if (trimmed.startsWith('### 执行异常')) {
    title = '客户端执行异常';
    bodyPart = trimmed.replace(/^###\s*执行异常\s*/, '').trim();
  }

  const jsonStart = bodyPart.indexOf('{');
  if (jsonStart !== -1) {
    const candidateJson = bodyPart.slice(jsonStart);
    try {
      const parsed = JSON.parse(candidateJson) as {
        status?: number;
        code?: string;
        message?: string;
        error?: { message?: string; code?: string; type?: string };
      };
      const innerMsg = parsed.error?.message || parsed.message;
      const code = parsed.error?.code || parsed.code || parsed.error?.type;
      const statusPart = parsed.status ? `HTTP ${parsed.status}` : '';
      const badge = [code, statusPart].filter(Boolean).join(' · ') || null;
      if (innerMsg) {
        return {
          title,
          message: innerMsg,
          codeBadge: badge,
          rawDetail: JSON.stringify(parsed, null, 2),
        };
      }
    } catch {
      // Fallback to plain text display below
    }
  }

  return {
    title,
    message: bodyPart,
    codeBadge: null,
    rawDetail: null,
  };
}

function isTaskThread(threadId: string = activeThreadId): boolean {
  return threadId.startsWith('task_') || state.tasks.some((t) => t.taskId === threadId);
}

function sourceLabel(channel?: string | null): string {
  switch (channel) {
    case 'ios': return 'iOS';
    case 'h5': return 'H5';
    case 'web': return 'Web';
    case 'feishu': return '飞书';
    case 'car': return '车载';
    case 'cli': return 'CLI';
    default: return channel || 'Web';
  }
}

function getActiveStreamForThread(threadId: string = activeThreadId): ActiveThreadStream | undefined {
  return activeThreadStreams.get(threadId);
}

function syncComposerControlsForActiveThread(): void {
  const stream = activeThreadStreams.get(activeThreadId);
  const busy = Boolean(stream);
  const sendBtn = document.getElementById('btn-send') as HTMLButtonElement | null;
  if (sendBtn) {
    sendBtn.disabled = !busy && (voiceRecordingActive || !!voiceAsr);
    sendBtn.type = busy ? 'button' : 'submit';
    sendBtn.classList.toggle('is-stop', busy);
    sendBtn.textContent = busy ? '■' : '↑';
    sendBtn.setAttribute('aria-label', busy ? '终止当前回复' : '发送');
    sendBtn.title = busy ? '点击终止当前回复 (Esc)' : '发送';
    sendBtn.hidden = isMobileViewport() && composerVoiceMode && !busy;
  }
  const h5StopBtn = document.getElementById('btn-h5-stop') as HTMLButtonElement | null;
  if (h5StopBtn) {
    h5StopBtn.hidden = !busy;
  }
  const pttBtn = document.getElementById('btn-voice-ptt') as HTMLButtonElement | null;
  if (pttBtn && !voiceRecordingActive) {
    pttBtn.disabled = busy || !!voiceAsr;
    const pttLabel = document.getElementById('voice-ptt-label');
    if (pttLabel) {
      pttLabel.textContent = busy ? (stream?.thinkingLabel || '处理中…') : '按住说话';
    }
  }
  const voiceModeBtn = document.getElementById('btn-voice-mode') as HTMLButtonElement | null;
  if (voiceModeBtn && !voiceRecordingActive) {
    voiceModeBtn.disabled = busy || !!voiceAsr;
  }
  for (const chip of document.querySelectorAll<HTMLButtonElement>('.starter-chip')) {
    chip.disabled = busy || voiceRecordingActive || !!voiceAsr;
  }
}

function voicePlayIconSvg(playing: boolean): string {
  if (playing) {
    return `<svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="3.25" y="3.25" width="9.5" height="9.5" rx="1.75"></rect></svg>`;
  }
  return `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 6.25h2.6L8.75 3.2v9.6L5.1 9.75H2.5a.75.75 0 0 1-.75-.75V7a.75.75 0 0 1 .75-.75Z"></path><path d="M11.2 5.4a3.6 3.6 0 0 1 0 5.2"></path><path d="M13.1 3.7a6 6 0 0 1 0 8.6"></path></svg>`;
}

function buildVoiceBarInnerHtml(durationMs: number, playing: boolean): string {
  return `
    ${voicePlayIconSvg(playing)}
    <span class="voice-wave-bars" aria-hidden="true"><span></span><span></span><span></span><span></span><span></span></span>
    <span class="voice-bar-dur">${escapeHtml(formatVoiceDuration(durationMs))}</span>
  `;
}

function buildUserVoiceRowHtml(
  itemKey: string,
  opts: {
    clipId: string | null;
    durationMs: number;
    transcript: string | null;
    attHtml?: string;
  },
): string {
  const playKey = opts.clipId ? `clip:${opts.clipId}` : '';
  const playing = Boolean(playKey && voicePlayer.isPlaying(playKey));
  const barHtml = opts.clipId
    ? `<button type="button" class="voice-bar-btn ${playing ? 'is-playing' : ''}" data-voice-play-clip="${escapeHtml(opts.clipId)}" aria-label="${playing ? '停止播放语音' : `播放语音 ${formatVoiceDuration(opts.durationMs)}`}">${buildVoiceBarInnerHtml(opts.durationMs, playing)}</button>`
    : `<div class="voice-bar-static">${voicePlayIconSvg(false)}<span>语音 · ${escapeHtml(formatVoiceDuration(opts.durationMs))}</span></div>`;

  const textHtml = opts.transcript
      ? `<div class="voice-transcript-text">${escapeHtml(opts.transcript)}</div>`
      : '';

  return `
    <div class="msg-row user" data-item-key="${escapeHtml(itemKey)}">
      <div class="msg-user-bubble has-voice">
        ${opts.attHtml || ''}
        ${barHtml}
        ${textHtml}
      </div>
    </div>
  `;
}

function buildAssistantVoiceBtnContent(msgId: string): {
  label: string;
  playing: boolean;
  loading: boolean;
  blocked: boolean;
  html: string;
} {
  const playing = voicePlayer.isPlaying(`msg:${msgId}`);
  const loading = voiceLoadingMsgIds.has(msgId);
  const blocked = voiceBlockedMsgIds.has(msgId);
  const cached = assistantTtsCache.get(msgId);

  let label = '播报';
  if (loading) {
    label = '合成中';
  } else if (playing) {
    label = '停止';
  } else if (blocked) {
    label = '点此播报';
  } else if (cached?.playedOnce) {
    label = '重播';
  }

  const barsHtml = playing
    ? `<span class="voice-wave-bars" aria-hidden="true"><span></span><span></span><span></span></span>`
    : '';
  return {
    label,
    playing,
    loading,
    blocked,
    html: `${voicePlayIconSvg(playing)}${barsHtml}<span>${escapeHtml(label)}</span>`,
  };
}

function buildAssistantVoiceActionHtml(msgId: string): string {
  const stateInfo = buildAssistantVoiceBtnContent(msgId);
  const cls = [
    'msg-voice-btn',
    stateInfo.playing ? 'is-playing' : '',
    stateInfo.blocked ? 'is-blocked' : '',
  ]
    .filter(Boolean)
    .join(' ');
  return `
    <div class="msg-voice-actions">
      <button
        type="button"
        class="${cls}"
        data-voice-play-msg="${escapeHtml(msgId)}"
        aria-label="${escapeHtml(stateInfo.label)}此条回复"
        ${stateInfo.loading ? 'disabled' : ''}
      >${stateInfo.html}</button>
    </div>
  `;
}

function patchVoiceButtonsInPlace(): void {
  for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-voice-play-clip]')) {
    const clipId = btn.dataset.voicePlayClip;
    if (!clipId) continue;
    const clip = userVoiceClips.get(clipId);
    const playing = voicePlayer.isPlaying(`clip:${clipId}`);
    btn.classList.toggle('is-playing', playing);
    const durMs = clip?.durationMs ?? 1000;
    btn.setAttribute('aria-label', playing ? '停止播放语音' : `播放语音 ${formatVoiceDuration(durMs)}`);
    btn.innerHTML = buildVoiceBarInnerHtml(durMs, playing);
  }

  for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-voice-play-msg]')) {
    const msgId = btn.dataset.voicePlayMsg;
    if (!msgId) continue;
    const info = buildAssistantVoiceBtnContent(msgId);
    btn.classList.toggle('is-playing', info.playing);
    btn.classList.toggle('is-blocked', info.blocked);
    btn.disabled = info.loading;
    btn.setAttribute('aria-label', `${info.label}此条回复`);
    btn.innerHTML = info.html;
  }
}

function applyVoiceModeUi(): void {
  const mobile = isMobileViewport();
  if (!mobile && composerVoiceMode) {
    composerVoiceMode = false;
  }
  const showPttBar = mobile && composerVoiceMode;
  const form = document.getElementById('dispatch-form');
  const toggleBtn = document.getElementById('btn-voice-mode') as HTMLButtonElement | null;
  const micIcon = toggleBtn?.querySelector<SVGElement>('.icon-mic');
  const kbIcon = toggleBtn?.querySelector<SVGElement>('.icon-keyboard');
  const modeLabel = document.getElementById('voice-mode-label');
  const input = document.getElementById('dispatch-input') as HTMLTextAreaElement | null;
  const pttBtn = document.getElementById('btn-voice-ptt') as HTMLButtonElement | null;

  form?.classList.toggle('is-voice-mode', showPttBar);
  if (toggleBtn) {
    const pressed = showPttBar || (!mobile && voiceRecordingActive);
    toggleBtn.setAttribute('aria-pressed', String(pressed));
    if (mobile) {
      toggleBtn.setAttribute('aria-label', showPttBar ? '切换键盘输入' : '切换语音输入');
      toggleBtn.title = showPttBar ? '键盘输入' : '语音输入';
    } else {
      toggleBtn.setAttribute('aria-label', voiceRecordingActive ? '结束录音并转写' : '点击或按住语音输入');
      toggleBtn.title = voiceRecordingActive ? '点击转写' : '点击或按住语音输入';
    }
  }
  if (micIcon) micIcon.toggleAttribute('hidden', showPttBar);
  if (kbIcon) kbIcon.toggleAttribute('hidden', !showPttBar);
  if (modeLabel) modeLabel.textContent = showPttBar ? '键盘' : '语音';
  if (input) {
    input.hidden = showPttBar;
  }
  if (pttBtn) {
    pttBtn.hidden = !showPttBar;
  }
  syncComposerControlsForActiveThread();
}

function stopVoiceTimers(): void {
  if (voiceHudTimerId !== null) {
    clearInterval(voiceHudTimerId);
    voiceHudTimerId = null;
  }
  if (voiceHoldHintTimerId !== null) {
    clearTimeout(voiceHoldHintTimerId);
    voiceHoldHintTimerId = null;
  }
}

function updateVoiceHudUi(): void {
  const hud = document.getElementById('voice-ptt-hud');
  const timerEl = document.getElementById('voice-hud-timer');
  const hintEl = document.getElementById('voice-hud-hint');
  const actionsEl = document.getElementById('voice-hud-actions');
  const pttBtn = document.getElementById('btn-voice-ptt');
  const pttLabel = document.getElementById('voice-ptt-label');
  const modeBtn = document.getElementById('btn-voice-mode');
  const form = document.getElementById('dispatch-form');

  const recognizing = !!voiceAsr;
  hud?.classList.toggle('is-recognizing', recognizing);
  document.getElementById('btn-voice-cancel')?.setAttribute('aria-label', recognizing ? '取消识别' : '取消录音');
  if (!voiceRecordingActive) {
    lastVoiceHudHint = '';
    if (hud) {
      hud.hidden = !recognizing;
      hud.classList.remove('is-cancelling');
      hud.classList.toggle('has-actions', recognizing);
      if (recognizing && hintEl) hintEl.textContent = '语音识别中…';
    }
    if (actionsEl) {
      actionsEl.hidden = !recognizing;
    }
    if (pttBtn) {
      pttBtn.classList.remove('is-recording', 'is-cancelling');
    }
    if (modeBtn) {
      modeBtn.classList.remove('is-recording');
    }
    if (form) {
      form.classList.remove('is-voice-recording');
    }
    applyVoiceModeUi();
    if (pttLabel && !activeThreadStreams.get(activeThreadId)) {
      pttLabel.textContent = '按住说话';
    }
    return;
  }

  const elapsed = voiceRecorderReady ? Math.max(0, Date.now() - voiceStartedAt) : 0;
  const showActions = voiceRecordingMode === 'desktop-click';
  let hintText = '上滑取消';
  if (!voiceRecorderReady) {
    hintText = '正在开启麦克风…';
  } else if (voiceCancelling) {
    hintText = '松开取消';
  } else if (voiceRecordingMode === 'desktop-click') {
    hintText = '录音中 · Esc 取消';
  } else if (voiceRecordingMode === 'desktop-hold') {
    hintText = '松开转写 · 上滑取消';
  }

  if (hud) {
    hud.hidden = false;
    hud.classList.toggle('is-cancelling', voiceCancelling);
    hud.classList.toggle('has-actions', showActions);
  }
  if (actionsEl) {
    actionsEl.hidden = !showActions;
  }
  if (timerEl) {
    timerEl.textContent = formatRecordingTimer(elapsed);
  }
  if (hintEl && hintText !== lastVoiceHudHint) {
    lastVoiceHudHint = hintText;
    hintEl.textContent = hintText;
  }
  if (modeBtn) {
    modeBtn.classList.toggle('is-recording', voiceRecordingMode !== 'ptt');
    if (voiceRecordingMode !== 'ptt') {
      modeBtn.setAttribute('aria-pressed', 'true');
      modeBtn.setAttribute('aria-label', '结束录音并转写');
      modeBtn.title = '点击转写';
    }
  }
  if (form) {
    form.classList.add('is-voice-recording');
  }
  if (pttBtn && voiceRecordingMode === 'ptt') {
    pttBtn.classList.add('is-recording');
    pttBtn.classList.toggle('is-cancelling', voiceCancelling);
  }
  if (pttLabel && voiceRecordingMode === 'ptt') {
    pttLabel.textContent = voiceCancelling ? '松开取消' : '松开转写';
  }
}

async function fetchAndPlayAssistantTts(
  msg: ThreadMessageRecord,
  opts: { autoplay?: boolean } = {},
): Promise<void> {
  const msgId = msg.messageId;
  const playKey = `msg:${msgId}`;
  const session = ++voiceSession;

  if (!opts.autoplay && voicePlayer.isPlaying(playKey)) {
    voicePlayer.stop();
    return;
  }

  const existing = assistantTtsCache.get(msgId);
  if (existing && (existing.audioBase64 || existing.objectUrl)) {
    voiceBlockedMsgIds.delete(msgId);
    const res = await voicePlayer.play({
      key: playKey,
      audioBase64: existing.audioBase64,
      objectUrl: existing.objectUrl,
      mimeType: existing.mimeType,
    });
    if (res.started) {
      existing.playedOnce = true;
    } else if (res.autoplayBlocked) {
      voiceBlockedMsgIds.add(msgId);
    } else if (res.error) {
      showBannerError(res.error);
    }
    patchVoiceButtonsInPlace();
    return;
  }

  if (voiceLoadingMsgIds.has(msgId)) return;
  voiceLoadingMsgIds.add(msgId);
  voiceBlockedMsgIds.delete(msgId);
  patchVoiceButtonsInPlace();

  try {
    let entry: AssistantTtsCache | null = null;
    let fallbackSpokenText = msg.contentMd;

    // 1. Primary Hub TTS endpoint (supports JSON audioBase64 or binary audio/*)
    const ttsRes = await apiFetch('/api/v1/voice/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: msg.contentMd,
        messageId: msgId,
        threadId: activeThreadId,
      }),
    }).catch(() => null);

    if (ttsRes) {
      if (ttsRes.ok) {
        const contentType = ttsRes.headers.get('content-type') || '';
        if (contentType.startsWith('audio/')) {
          const blob = await ttsRes.blob();
          if (blob.size > 0) {
            entry = {
              objectUrl: URL.createObjectURL(blob),
              mimeType: contentType,
              spokenText: msg.contentMd,
              playedOnce: false,
            };
          }
        } else {
          const data = (await ttsRes.json().catch(() => ({}))) as {
            audioBase64?: string | null;
            mimeType?: string;
            audioMimeType?: string;
            spokenText?: string;
            cleanText?: string;
          };
          if (data.spokenText) fallbackSpokenText = data.spokenText;
          if (data.audioBase64) {
            entry = {
              audioBase64: data.audioBase64,
              mimeType: data.mimeType || data.audioMimeType || 'audio/mpeg',
              spokenText: data.spokenText || data.cleanText || msg.contentMd,
              playedOnce: false,
            };
          }
        }
      } else {
        const errData = (await ttsRes.json().catch(() => ({}))) as { spokenText?: string };
        if (errData.spokenText) fallbackSpokenText = errData.spokenText;
      }
    }

    if (session !== voiceSession) {
      if (entry?.objectUrl) URL.revokeObjectURL(entry.objectUrl);
      return;
    }
    // 2. Fallback to task-scoped TTS endpoint if linked to a task
    const linkedTaskId =
      (typeof msg.meta?.taskId === 'string' && msg.meta.taskId) ||
      (isTaskThread() ? activeThreadId : '');
    if (!entry && linkedTaskId) {
      const taskTtsRes = await apiFetch(`/api/v1/tasks/${encodeURIComponent(linkedTaskId)}/tts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }).catch(() => null);
      if (taskTtsRes && taskTtsRes.ok) {
        const data = (await taskTtsRes.json().catch(() => ({}))) as {
          audioBase64?: string | null;
          mimeType?: string;
          spokenText?: string;
        };
        if (data.audioBase64) {
          entry = {
            audioBase64: data.audioBase64,
            mimeType: data.mimeType || 'audio/mpeg',
            spokenText: data.spokenText || msg.contentMd,
            playedOnce: false,
          };
        }
      }
    }

    if (session !== voiceSession) return;
    if (entry) {
      assistantTtsCache.set(msgId, entry);
      const playRes = await voicePlayer.play({
        key: playKey,
        audioBase64: entry.audioBase64,
        objectUrl: entry.objectUrl,
        mimeType: entry.mimeType,
      });
      if (playRes.started) {
        entry.playedOnce = true;
      } else if (playRes.autoplayBlocked) {
        voiceBlockedMsgIds.add(msgId);
      } else if (playRes.error) {
        showBannerError(playRes.error);
      }
      return;
    }

    // 3. Last-resort browser Web Speech API fallback (cleaned with 四不讲 sanitizer)
    const fallbackRes = voicePlayer.playSpeechFallback(playKey, fallbackSpokenText);
    if (!fallbackRes.started) {
      showBannerError(fallbackRes.error || '语音播报暂不可用，请检查服务端 TTS 配置');
    }
  } finally {
    voiceLoadingMsgIds.delete(msgId);
    patchVoiceButtonsInPlace();
  }
}

function cancelVoiceInput(): void {
  if (voiceRecordingActive) void finishVoiceRecording(true);
  if (voiceAsr) {
    voiceAsr.abort();
    voiceAsr = null;
    updateVoiceHudUi();
    announceScreenReader('已取消语音识别');
  }
}

async function beginVoiceRecording(
  mode: 'ptt' | 'desktop-hold' | 'desktop-click',
  clientY: number,
  pointerId: number | null,
): Promise<void> {
  if (stoppingRecorder || voiceAsr || voiceRecordingActive || getActiveStreamForThread(activeThreadId)) return;
  voiceSession++;
  clearBannerError();
  voicePlayer.stop();
  voiceRecordingActive = true;
  syncComposerControlsForActiveThread();
  voiceRecordingMode = mode;
  voiceRecorderReady = false;
  voiceCancelling = false;
  voicePointerId = pointerId;
  voiceStartY = clientY;
  voiceStartedAt = Date.now();
  updateVoiceHudUi();
  stopVoiceTimers();
  voiceHudTimerId = window.setInterval(updateVoiceHudUi, 150);

  try {
    await voiceRecorder.start({
      maxDurationMs: PTT_MAX_DURATION_MS,
      onReady: () => {
        if (!voiceRecordingActive) return;
        voiceRecorderReady = true;
        voiceStartedAt = Date.now();
        updateVoiceHudUi();
      },
      onMaxDurationReached: () => {
        void finishVoiceRecording(false);
      },
    });
  } catch (err) {
    voiceRecordingActive = false;
    voiceRecorderReady = false;
    voiceCancelling = false;
    voicePointerId = null;
    voiceKeyActive = false;
    stopVoiceTimers();
    updateVoiceHudUi();
    showBannerError(describeMicError(err, window.isSecureContext));
  }
}

async function finishVoiceRecording(cancelled: boolean): Promise<void> {
  if (!voiceRecordingActive) return;
  const elapsedMs = voiceRecorderReady
    ? Math.max(voiceRecorder.elapsedMs, Date.now() - voiceStartedAt)
    : 0;
  const wasClickMode = voiceRecordingMode === 'desktop-click';
  voiceRecordingActive = false;
  voiceRecorderReady = false;
  voiceCancelling = false;
  voicePointerId = null;
  voiceKeyActive = false;
  stopVoiceTimers();
  updateVoiceHudUi();

  const decision = evaluatePttRelease(elapsedMs, cancelled);
  if (decision === 'cancel') {
    voiceRecorder.cancel();
    announceScreenReader('已取消语音录制');
    return;
  }
  if (decision === 'too_short') {
    voiceRecorder.cancel();
    showBannerError(wasClickMode ? '录音时间太短，请重新点击录音' : '说话时间太短，请按住说话');
    return;
  }

  const recordingThread = activeThreadId;
  const controller = new AbortController();
  voiceAsr = controller;
  composerVoiceMode = false;
  clearBannerError();
  updateVoiceHudUi();
  const input = document.getElementById('dispatch-input') as HTMLTextAreaElement;
  try {
    stoppingRecorder = true;
    const clip = await voiceRecorder.stop().finally(() => { stoppingRecorder = false; });
    if (controller.signal.aborted || recordingThread !== activeThreadId) return;
    if (!clip) throw new Error('录音为空，请重试');
    await transcribeIntoDraft(clip, input, apiFetch, controller.signal);
    if (!controller.signal.aborted) dictatedDraft = true;
  } catch (error) {
    if (!controller.signal.aborted) {
      showBannerError(error instanceof Error ? error.message : '语音识别失败，请重试');
    }
  } finally {
    if (voiceAsr === controller) {
      voiceAsr = null;
      updateVoiceHudUi();
    }
  }
}

function registerThreadStream(stream: ActiveThreadStream): void {
  activeThreadStreams.set(stream.threadId, stream);
  activeStreamsByRequestId.set(stream.requestId, stream);
  syncComposerControlsForActiveThread();
}

function remapThreadStreamId(stream: ActiveThreadStream, nextThreadId: string): void {
  if (!nextThreadId || stream.threadId === nextThreadId) return;
  if (activeThreadStreams.get(stream.threadId) === stream) {
    activeThreadStreams.delete(stream.threadId);
  }
  stream.threadId = nextThreadId;
  activeThreadStreams.set(nextThreadId, stream);
  syncComposerControlsForActiveThread();
}

function clearThreadStream(stream: ActiveThreadStream): void {
  if (activeThreadStreams.get(stream.threadId) === stream) {
    activeThreadStreams.delete(stream.threadId);
  }
  if (activeStreamsByRequestId.get(stream.requestId) === stream) {
    activeStreamsByRequestId.delete(stream.requestId);
  }
  if (stream.threadId === activeThreadId) {
    if (liveStreamRafId !== null) {
      cancelAnimationFrame(liveStreamRafId);
      liveStreamRafId = null;
    }
    lastPatchedStreamContent = '';
    lastPatchedStreamThinking = '';
    lastPatchedStreamThreadId = null;
  }
  syncComposerControlsForActiveThread();
}

function cancelActiveInboundGeneration(threadId: string = activeThreadId): void {
  const stream = activeThreadStreams.get(threadId);
  if (!stream) return;
  stream.userCancelled = true;
  void apiFetch('/api/v1/gateway/cancel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId: stream.requestId }),
  }).catch(() => undefined);
  stream.abortCtrl.abort();
  clearThreadStream(stream);
  if (threadId === activeThreadId) {
    renderMessages();
    announceScreenReader('已终止当前响应');
  }
}

function apiUrl(route: string): string {
  return `${BASE_PATH}${route.startsWith('/') ? route : `/${route}`}`;
}

function resolveFaviconSrc(raw?: string | null): string {
  const clean = (raw || '').trim();
  if (!clean) return DEFAULT_FAVICON_URL;
  if (clean.startsWith('/api/')) return apiUrl(clean);
  return clean;
}

function applySiteFavicon(rawUrl?: string | null): void {
  const raw = (rawUrl || '').trim() || DEFAULT_FAVICON_URL;
  currentFaviconRawUrl = raw;
  currentFaviconSrc = resolveFaviconSrc(raw);
  localStorage.setItem('dva_favicon_raw_url', raw);

  const favLink = document.getElementById('site-favicon-link') as HTMLLinkElement | null;
  if (favLink && favLink.getAttribute('href') !== currentFaviconSrc) {
    favLink.href = currentFaviconSrc;
  }
  const appleLink = document.getElementById('site-apple-icon-link') as HTMLLinkElement | null;
  if (appleLink && appleLink.getAttribute('href') !== currentFaviconSrc) {
    appleLink.href = currentFaviconSrc;
  }

  const previewImg = document.getElementById('cfg-favicon-preview') as HTMLImageElement | null;
  if (previewImg && previewImg.getAttribute('src') !== currentFaviconSrc) {
    previewImg.src = currentFaviconSrc;
  }

  for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-favicon-preset]')) {
    btn.classList.toggle('active', btn.dataset.faviconPreset === raw);
  }

  const urlInput = document.getElementById('cfg-favicon-url') as HTMLInputElement | null;
  if (urlInput && document.activeElement !== urlInput) {
    urlInput.value = /^https?:\/\//i.test(raw) ? raw : '';
  }
}

async function resizeFaviconFileToDataUrl(file: File): Promise<string> {
  if (
    (file.type === 'image/svg+xml' || file.type === 'image/x-icon' || file.type === 'image/gif') &&
    file.size <= 1_000_000
  ) {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('读取图标失败'));
      reader.readAsDataURL(file);
    });
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('不支持的图标文件'));
      el.src = objectUrl;
    });

    const side = Math.max(1, Math.min(img.naturalWidth, img.naturalHeight));
    const sx = Math.floor((img.naturalWidth - side) / 2);
    const sy = Math.floor((img.naturalHeight - side) / 2);
    const targetSize = Math.min(128, side);

    const canvas = document.createElement('canvas');
    canvas.width = targetSize;
    canvas.height = targetSize;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('浏览器画布初始化失败');
    ctx.clearRect(0, 0, targetSize, targetSize);
    ctx.drawImage(img, sx, sy, side, side, 0, 0, targetSize, targetSize);
    return canvas.toDataURL('image/png');
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function saveCustomFavicon(faviconUrl: string): Promise<void> {
  const fb = document.getElementById('favicon-save-feedback');
  if (fb) fb.textContent = '保存中…';
  try {
    const res = await apiFetch('/api/v1/settings/appearance', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ faviconUrl }),
    });
    const out = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      faviconUrl?: string;
      error?: string;
    };
    if (!res.ok) {
      if (fb) fb.textContent = out.error || `保存失败 · HTTP ${res.status}`;
      return;
    }
    applySiteFavicon(out.faviconUrl || DEFAULT_FAVICON_URL);
    if (fb) fb.textContent = '已更新';
  } catch (err) {
    if (fb) fb.textContent = err instanceof Error ? err.message : '保存失败';
  }
}

function resolveAvatarSrc(raw?: string | null): string {
  const clean = (raw || '').trim();
  if (!clean) return DEFAULT_AVATAR_URL;
  if (clean.startsWith('/api/')) return apiUrl(clean);
  return clean;
}

function applyDvaAvatar(rawUrl?: string | null): void {
  const raw = (rawUrl || '').trim() || DEFAULT_AVATAR_URL;
  currentAvatarRawUrl = raw;
  currentAvatarSrc = resolveAvatarSrc(raw);
  localStorage.setItem('dva_avatar_raw_url', raw);

  for (const img of document.querySelectorAll<HTMLImageElement>('img[data-dva-avatar]')) {
    if (img.getAttribute('src') !== currentAvatarSrc) {
      img.src = currentAvatarSrc;
    }
    img.alt = currentAssistantName;
  }

  for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-avatar-preset]')) {
    btn.classList.toggle('active', btn.dataset.avatarPreset === raw);
  }

  const urlInput = document.getElementById('cfg-avatar-url') as HTMLInputElement | null;
  if (urlInput && document.activeElement !== urlInput) {
    urlInput.value = /^https?:\/\//i.test(raw) ? raw : '';
  }
}

function applyAssistantIdentity(identity?: Partial<AssistantIdentity> | null): void {
  if (identity?.name && identity.name.trim()) {
    currentAssistantName = identity.name.trim();
    localStorage.setItem('dva_assistant_name', currentAssistantName);
  }
  if (identity?.welcomeTitle && identity.welcomeTitle.trim()) {
    currentWelcomeTitle = identity.welcomeTitle.trim();
    localStorage.setItem('dva_welcome_title', currentWelcomeTitle);
  } else if (!currentWelcomeTitle.trim()) {
    currentWelcomeTitle = `嗨，我是 ${currentAssistantName}`;
  }

  document.title = currentAssistantName;
  const brandEl = document.getElementById('brand-home');
  if (brandEl) brandEl.textContent = currentAssistantName;

  const welcomeEl = document.querySelector<HTMLElement>('.welcome-title');
  if (welcomeEl) welcomeEl.textContent = currentWelcomeTitle;

  const loginTitleEl = document.getElementById('login-dialog-title');
  if (loginTitleEl) loginTitleEl.textContent = `登录 ${currentAssistantName}`;

  const modelsPaneTitle = document.getElementById('models-pane-title');
  if (modelsPaneTitle) modelsPaneTitle.textContent = `${currentAssistantName} 模型`;

  const modelPill = document.getElementById('btn-composer-model');
  if (modelPill) modelPill.title = `切换 ${currentAssistantName} 模型`;

  const nameInp = document.getElementById('cfg-assistant-name') as HTMLInputElement | null;
  if (nameInp && document.activeElement !== nameInp) {
    nameInp.value = currentAssistantName;
  }
  const welcomeInp = document.getElementById('cfg-assistant-welcome') as HTMLInputElement | null;
  if (welcomeInp) {
    welcomeInp.placeholder = `嗨，我是 ${currentAssistantName}`;
    if (document.activeElement !== welcomeInp) {
      welcomeInp.value = currentWelcomeTitle;
    }
  }

  for (const img of document.querySelectorAll<HTMLImageElement>('img[data-dva-avatar]')) {
    img.alt = currentAssistantName;
  }

  if (identity?.avatarUrl) {
    applyDvaAvatar(identity.avatarUrl);
  }
  if (identity?.faviconUrl) {
    applySiteFavicon(identity.faviconUrl);
  }
}

async function resizeAvatarFileToDataUrl(file: File): Promise<string> {
  if (file.type === 'image/gif' && file.size <= 1_500_000) {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('读取图片失败'));
      reader.readAsDataURL(file);
    });
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('不支持的图片文件'));
      el.src = objectUrl;
    });

    const side = Math.max(1, Math.min(img.naturalWidth, img.naturalHeight));
    const sx = Math.floor((img.naturalWidth - side) / 2);
    const sy = Math.floor((img.naturalHeight - side) / 2);
    const targetSize = Math.min(256, side);

    const canvas = document.createElement('canvas');
    canvas.width = targetSize;
    canvas.height = targetSize;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('浏览器画布初始化失败');
    ctx.drawImage(img, sx, sy, side, side, 0, 0, targetSize, targetSize);

    const webp = canvas.toDataURL('image/webp', 0.88);
    if (webp.startsWith('data:image/webp')) return webp;
    return canvas.toDataURL('image/png');
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function saveCustomAvatar(avatarUrl: string): Promise<void> {
  const fb = document.getElementById('avatar-save-feedback');
  if (fb) fb.textContent = '保存中…';
  try {
    const res = await apiFetch('/api/v1/settings/appearance', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ avatarUrl }),
    });
    const out = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      avatarUrl?: string;
      error?: string;
    };
    if (!res.ok) {
      if (fb) fb.textContent = out.error || `保存失败 · HTTP ${res.status}`;
      return;
    }
    applyDvaAvatar(out.avatarUrl || DEFAULT_AVATAR_URL);
    if (fb) fb.textContent = '已更新';
  } catch (err) {
    if (fb) fb.textContent = err instanceof Error ? err.message : '保存失败';
  }
}

function resolveAttachmentImgSrc(rawUrl: string): string {
  const clean = (rawUrl || '').trim();
  if (!clean) return '';
  if (clean.startsWith('blob:') || clean.startsWith('data:') || /^https?:\/\//i.test(clean)) {
    return clean;
  }
  const full = apiUrl(clean);
  if (sessionToken && full.includes('/api/v1/attachments/') && !full.includes('token=')) {
    const sep = full.includes('?') ? '&' : '?';
    return `${full}${sep}token=${encodeURIComponent(sessionToken)}`;
  }
  return full;
}

function extractMessageAttachments(meta: Record<string, unknown> | null | undefined): MessageAttachment[] {
  if (!meta || !Array.isArray(meta.attachments)) return [];
  const out: MessageAttachment[] = [];
  for (const item of meta.attachments) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.url === 'string' && rec.url.trim()) {
      out.push({
        attachmentId: String(rec.attachmentId || ''),
        kind: 'image',
        mimeType: String(rec.mimeType || 'image/png'),
        fileName: String(rec.fileName || '图片'),
        sizeBytes: Number(rec.sizeBytes || 0),
        width: typeof rec.width === 'number' ? rec.width : null,
        height: typeof rec.height === 'number' ? rec.height : null,
        url: rec.url,
      });
    }
  }
  return out;
}

function buildMessageAttachmentsHtml(attachments: MessageAttachment[]): string {
  if (attachments.length === 0) return '';
  const renderTile = (att: MessageAttachment): string => {
    const src = resolveAttachmentImgSrc(att.url);
    const caption = att.fileName || '图片';
    const dimAttrs =
      att.width && att.height ? ` width="${att.width}" height="${att.height}"` : '';
    return `<button type="button" class="msg-attachment-thumb" data-lightbox-src="${escapeHtml(src)}" data-lightbox-caption="${escapeHtml(caption)}" aria-label="查看大图 ${escapeHtml(caption)}">
        <img src="${escapeHtml(src)}" alt="${escapeHtml(caption)}" loading="lazy" decoding="async"${dimAttrs}>
      </button>`;
  };
  if (attachments.length === 1) {
    return `<div class="msg-attachments-grid is-single">${renderTile(attachments[0]!)}</div>`;
  }
  const largeCls = attachments.length > 6 ? ' is-large-batch' : '';
  const INLINE_PREVIEW_CAP = 12;
  if (attachments.length <= INLINE_PREVIEW_CAP) {
    return `<div class="msg-attachments-grid${largeCls}">${attachments.map(renderTile).join('')}</div>`;
  }
  const headTiles = attachments.slice(0, INLINE_PREVIEW_CAP).map(renderTile).join('');
  const rest = attachments.slice(INLINE_PREVIEW_CAP);
  const restTiles = rest.map(renderTile).join('');
  return `<div class="msg-attachments-grid${largeCls}">${headTiles}</div><details class="msg-attachments-fold"><summary>展开其余 ${rest.length} 张 · 共 ${attachments.length} 张</summary><div class="msg-attachments-grid${largeCls}">${restTiles}</div></details>`;
}

function openImageLightbox(src: string, caption: string = ''): void {
  const dlg = document.getElementById('image-lightbox-dialog') as HTMLDialogElement | null;
  const img = document.getElementById('lightbox-img') as HTMLImageElement | null;
  const cap = document.getElementById('lightbox-caption');
  if (!dlg || !img) return;
  img.src = src;
  img.alt = caption || '图片预览';
  if (cap) cap.textContent = caption || '图片预览';
  if (!dlg.open) dlg.showModal();
}

function isMobileViewport(): boolean {
  return window.matchMedia('(max-width: 820px)').matches;
}

function setMobileComposerOpen(open: boolean, opts: { focus?: boolean; voiceMode?: boolean } = {}): void {
  const wrap = document.getElementById('composer-wrap');
  const stage = document.querySelector('.stage');
  const fabBtn = document.getElementById('btn-h5-open-composer');
  const input = document.getElementById('dispatch-input') as HTMLTextAreaElement | null;
  if (!wrap || !stage) return;

  const effectiveOpen = isMobileViewport() ? open : false;
  if (!effectiveOpen && isMobileViewport()) {
    cancelVoiceInput();
  }
  if (effectiveOpen && typeof opts.voiceMode === 'boolean') {
    composerVoiceMode = opts.voiceMode;
  } else if (!effectiveOpen && isMobileViewport()) {
    composerVoiceMode = false;
  }

  wrap.classList.toggle('is-mobile-open', effectiveOpen);
  stage.classList.toggle('h5-composer-open', effectiveOpen);
  fabBtn?.setAttribute('aria-expanded', String(effectiveOpen));
  applyVoiceModeUi();

  if (effectiveOpen) {
    syncComposerControlsForActiveThread();
    if (opts.focus && !composerVoiceMode && input) {
      requestAnimationFrame(() => input.focus());
    } else if (opts.focus && composerVoiceMode) {
      requestAnimationFrame(() => (document.getElementById('btn-voice-ptt') as HTMLButtonElement | null)?.focus());
    }
  } else if (isMobileViewport() && document.activeElement === input) {
    input?.blur();
  }
}

function setMobileSidebarOpen(open: boolean): void {
  const sidebar = document.getElementById('sidebar');
  const backdrop = document.getElementById('sidebar-backdrop');
  const openBtn = document.getElementById('btn-open-sidebar');
  if (!sidebar) return;
  sidebar.style.transform = '';
  sidebar.classList.remove('is-dragging');
  sidebar.classList.toggle('open', open);
  openBtn?.setAttribute('aria-expanded', String(open));
  if (backdrop) {
    if (open) {
      backdrop.hidden = false;
      requestAnimationFrame(() => backdrop.classList.add('is-open'));
    } else {
      backdrop.classList.remove('is-open');
      window.setTimeout(() => {
        if (!sidebar.classList.contains('open')) {
          backdrop.hidden = true;
        }
      }, 220);
    }
  }
}

function setupMobileViewportAndDrawer(): void {
  const root = document.documentElement;
  let baselineHeight = window.innerHeight;

  const syncViewportHeight = () => {
    const vv = window.visualViewport;
    const h = Math.round(vv ? vv.height : window.innerHeight);
    if (h > 0) {
      root.style.setProperty('--vvh', `${h}px`);
    }
    if (h > baselineHeight) {
      baselineHeight = h;
    }
    const keyboardOpen = Boolean(vv && window.innerHeight - vv.height > 120);
    root.classList.toggle('is-keyboard-open', keyboardOpen);
    if (window.scrollY !== 0) {
      window.scrollTo(0, 0);
    }
    if (keyboardOpen) {
      const scroller = document.getElementById('chat-scroll');
      if (scroller) {
        const distFromBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
        if (distFromBottom < 220) {
          requestAnimationFrame(() => {
            scroller.scrollTop = scroller.scrollHeight;
          });
        }
      }
    }
  };

  syncViewportHeight();
  window.visualViewport?.addEventListener('resize', syncViewportHeight);
  window.visualViewport?.addEventListener('scroll', syncViewportHeight);
  window.addEventListener('resize', syncViewportHeight);
  window.addEventListener('orientationchange', () => {
    baselineHeight = window.innerHeight;
    window.setTimeout(syncViewportHeight, 120);
  });

  // Backdrop click closes mobile sidebar
  document.getElementById('sidebar-backdrop')?.addEventListener('click', () => {
    setMobileSidebarOpen(false);
  });

  // Smooth touch swipe-to-dismiss on mobile sidebar drawer
  const sidebar = document.getElementById('sidebar');
  if (sidebar) {
    let touchStartX = 0;
    let touchStartY = 0;
    let touchStartTime = 0;
    let dragging = false;
    let lastDx = 0;

    sidebar.addEventListener(
      'touchstart',
      (ev) => {
        if (!sidebar.classList.contains('open') || ev.touches.length !== 1) return;
        const t = ev.touches[0]!;
        touchStartX = t.clientX;
        touchStartY = t.clientY;
        touchStartTime = Date.now();
        dragging = false;
        lastDx = 0;
      },
      { passive: true },
    );

    sidebar.addEventListener(
      'touchmove',
      (ev) => {
        if (!sidebar.classList.contains('open') || ev.touches.length !== 1) return;
        const t = ev.touches[0]!;
        const dx = t.clientX - touchStartX;
        const dy = t.clientY - touchStartY;
        if (!dragging) {
          if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.2 && dx < 0) {
            dragging = true;
            sidebar.classList.add('is-dragging');
          } else {
            return;
          }
        }
        lastDx = Math.min(0, dx);
        sidebar.style.transform = `translate3d(${lastDx}px, 0, 0)`;
      },
      { passive: true },
    );

    const endTouchDrag = () => {
      if (!dragging) return;
      dragging = false;
      sidebar.classList.remove('is-dragging');
      const elapsed = Math.max(1, Date.now() - touchStartTime);
      const velocity = Math.abs(lastDx) / elapsed;
      const shouldClose = Math.abs(lastDx) > Math.min(90, sidebar.offsetWidth * 0.32) || velocity > 0.45;
      if (shouldClose) {
        setMobileSidebarOpen(false);
      } else {
        sidebar.style.transform = '';
      }
      lastDx = 0;
    };

    sidebar.addEventListener('touchend', endTouchDrag, { passive: true });
    sidebar.addEventListener('touchcancel', endTouchDrag, { passive: true });
  }
}

async function prepareComposerImage(file: File): Promise<{
  dataUrl?: string;
  rawFile?: File;
  mimeType: string;
  fileName: string;
  width?: number;
  height?: number;
}> {
  const fileName = file.name || `image-${Date.now()}.png`;
  const mime = (file.type || '').toLowerCase();

  // Preserve animated GIFs directly when within 4MB
  if (mime === 'image/gif' && file.size <= 4 * 1024 * 1024) {
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('读取图片失败'));
      reader.readAsDataURL(file);
    });
    return { dataUrl, mimeType: 'image/gif', fileName };
  }

  // Try client-side decode & smart downscale (max 1920px) for fast mobile H5 / 4G uploads
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('DECODE_UNSUPPORTED'));
      el.src = objectUrl;
    });
    const natW = img.naturalWidth || img.width;
    const natH = img.naturalHeight || img.height;
    const maxDim = 1920;
    const scale = Math.min(1, maxDim / Math.max(natW, natH, 1));
    const targetW = Math.max(1, Math.round(natW * scale));
    const targetH = Math.max(1, Math.round(natH * scale));

    // Keep small PNG/JPEG/WebP original if already under 1.2MB and <= 1920px
    if (
      scale === 1 &&
      file.size <= 1.2 * 1024 * 1024 &&
      (mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/webp')
    ) {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('读取图片失败'));
        reader.readAsDataURL(file);
      });
      return { dataUrl, mimeType: mime, fileName, width: natW, height: natH };
    }

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return { rawFile: file, mimeType: mime || 'image/jpeg', fileName, width: natW, height: natH };
    }
    ctx.drawImage(img, 0, 0, targetW, targetH);
    const outMime = mime === 'image/png' && file.size <= 2.5 * 1024 * 1024 ? 'image/png' : 'image/webp';
    let dataUrl = canvas.toDataURL(outMime, 0.88);
    let finalMime = outMime;
    if (outMime === 'image/webp' && !dataUrl.startsWith('data:image/webp')) {
      dataUrl = canvas.toDataURL('image/jpeg', 0.88);
      finalMime = 'image/jpeg';
    }
    return { dataUrl, mimeType: finalMime, fileName, width: targetW, height: targetH };
  } catch {
    // Fallback for HEIC or formats the browser can't canvas-decode: upload raw file via multipart
    return { rawFile: file, mimeType: mime || 'image/jpeg', fileName };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function renderComposerAttachments(
  items: readonly ComposerAttachmentItem[] = composerAttachmentQueue.getItems(),
  progress: AttachmentQueueProgress = composerAttachmentQueue.getProgress(),
): void {
  const panel = document.getElementById('composer-attachments-panel');
  const bar = document.getElementById('composer-attachments-bar');
  const statusEl = document.getElementById('composer-attachments-status');
  const progressEl = document.getElementById('composer-attachments-progress') as HTMLProgressElement | null;
  const retryFailedBtn = document.getElementById('btn-retry-failed-att');
  const clearFailedBtn = document.getElementById('btn-clear-failed-att');
  const clearAllBtn = document.getElementById('btn-clear-all-att');
  const strip = document.getElementById('composer-attachments-strip');
  if (!panel || !strip) return;

  if (items.length === 0) {
    panel.hidden = true;
    strip.innerHTML = '';
    if (bar) bar.hidden = true;
    if (statusEl) statusEl.textContent = '';
    if (progressEl) progressEl.hidden = true;
    return;
  }

  panel.hidden = false;
  const showBar = progress.active || progress.failed > 0 || progress.total > 1;
  if (bar) bar.hidden = !showBar;
  if (statusEl) {
    statusEl.textContent = showBar ? formatAttachmentProgressSummary(progress) : '';
    statusEl.classList.toggle('is-error', !progress.active && progress.failed > 0);
  }
  if (progressEl) {
    progressEl.hidden = !progress.active;
    if (progress.active) {
      progressEl.max = Math.max(1, progress.total);
      progressEl.value = progress.settled;
    }
  }
  if (retryFailedBtn) retryFailedBtn.hidden = progress.active || progress.failed === 0;
  if (clearFailedBtn) clearFailedBtn.hidden = progress.active || progress.failed === 0;
  if (clearAllBtn) clearAllBtn.hidden = !showBar;

  // Fine-grained DOM reconciliation so <img> thumbnails never reload or flicker across large batches
  const existingById = new Map<string, HTMLElement>();
  for (const child of Array.from(strip.children)) {
    const el = child as HTMLElement;
    const id = el.dataset.localId;
    if (id) existingById.set(id, el);
  }
  const activeIds = new Set(items.map((x) => x.localId));
  for (const [id, el] of existingById.entries()) {
    if (!activeIds.has(id)) {
      el.remove();
      existingById.delete(id);
    }
  }

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    let el = existingById.get(item.localId);
    if (!el) {
      el = document.createElement('div');
      el.className = 'composer-att-item';
      el.dataset.localId = item.localId;
      el.innerHTML = `<img loading="lazy" decoding="async" src="${escapeHtml(item.previewUrl)}" alt="${escapeHtml(item.fileName)}">
        <span class="composer-att-queued-badge" hidden>待传</span>
        <span class="composer-att-spinner" aria-label="上传中" hidden></span>
        <button type="button" class="composer-att-retry" data-retry-att="${escapeHtml(item.localId)}" aria-label="重试上传" title="重试上传" hidden>↻</button>
        <button type="button" class="composer-att-remove" data-remove-att="${escapeHtml(item.localId)}" aria-label="移除图片">✕</button>`;
      strip.appendChild(el);
    }

    el.classList.toggle('is-queued', item.status === 'queued');
    el.classList.toggle('is-uploading', item.status === 'uploading');
    el.classList.toggle('is-error', item.status === 'error');
    el.title = item.error ? `${item.fileName} · ${item.error}` : item.fileName;

    const queuedBadge = el.querySelector<HTMLElement>('.composer-att-queued-badge');
    if (queuedBadge) queuedBadge.hidden = item.status !== 'queued';

    const spinner = el.querySelector<HTMLElement>('.composer-att-spinner');
    if (spinner) spinner.hidden = item.status !== 'uploading';

    const retryBtn = el.querySelector<HTMLButtonElement>('.composer-att-retry');
    if (retryBtn) retryBtn.hidden = item.status !== 'error';
  }
}

function clearComposerAttachments(): void {
  lastAttachmentProgressWasActive = false;
  composerAttachmentQueue.clear();
}

async function uploadSingleComposerFile(
  file: File,
  signal: AbortSignal,
): Promise<MessageAttachment> {
  const prepared = await prepareComposerImage(file);
  if (signal.aborted) {
    throw new DOMException('Upload aborted', 'AbortError');
  }

  let res: Response;
  if (prepared.dataUrl) {
    const encodedBytes = estimateDataUrlBytes(prepared.dataUrl);
    if (encodedBytes > MAX_ATTACHMENT_UPLOAD_BYTES) {
      throw new Error('单张图片不能超过 10MB');
    }
    res = await apiFetch('/api/v1/attachments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        dataUrl: prepared.dataUrl,
        mimeType: prepared.mimeType,
        fileName: prepared.fileName,
        width: prepared.width,
        height: prepared.height,
        channel: CLIENT_SOURCE.channel,
        sourceDeviceId: CLIENT_SOURCE.deviceId,
      }),
    });
  } else {
    const uploadBlob = prepared.rawFile || file;
    if (uploadBlob.size > MAX_ATTACHMENT_UPLOAD_BYTES) {
      throw new Error('单张图片不能超过 10MB');
    }
    const fd = new FormData();
    fd.append('file', uploadBlob, prepared.fileName);
    if (prepared.width) fd.append('width', String(prepared.width));
    if (prepared.height) fd.append('height', String(prepared.height));
    fd.append('channel', CLIENT_SOURCE.channel);
    fd.append('sourceDeviceId', CLIENT_SOURCE.deviceId);
    res = await apiFetch('/api/v1/attachments', {
      method: 'POST',
      signal,
      body: fd,
    });
  }
  const out = (await res.json().catch(() => ({}))) as {
    attachment?: MessageAttachment;
    error?: string;
  };
  if (!res.ok || !out.attachment) {
    throw new Error(out.error || `上传失败 · HTTP ${res.status}`);
  }
  return out.attachment;
}

function uploadComposerFiles(
  fileList: FileList | File[],
  opts: { fromPicker?: boolean } = {},
): void {
  const files = Array.from(fileList);
  if (files.length === 0) return;

  const result = composerAttachmentQueue.enqueue(files, opts);
  if (result.accepted > 0 || result.rejectedOversize > 0) {
    if (isMobileViewport()) {
      setMobileComposerOpen(true, { focus: false });
    }
  }

  if (result.rejectedOversize > 0) {
    showBannerError(`已跳过 ${result.rejectedOversize} 张超过 30MB 的超大图片`);
  } else if (result.accepted === 0 && result.ignoredNonImage > 0) {
    showBannerError('请选择有效的图片文件');
  } else if (result.accepted > 0 && !composerAttachmentQueue.hasFailedItems()) {
    clearBannerError();
  }
}

function publicHubBaseUrl(): string {
  return `${location.origin}${BASE_PATH}`;
}

registerAuthCard(apiFetch);

async function apiFetch(route: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers || {});
  if (sessionToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${sessionToken}`);
  }
  if (!headers.has('X-Dva-Client')) {
    headers.set('X-Dva-Client', CLIENT_SOURCE.channel);
  }
  if (!headers.has('X-Dva-Device-Id')) {
    headers.set('X-Dva-Device-Id', CLIENT_SOURCE.deviceId);
  }
  const method = (init.method || 'GET').toUpperCase();
  const isReplayableBody = init.body === undefined || typeof init.body === 'string';
  const canAutoRetrySocketReset =
    !init.signal?.aborted &&
    isReplayableBody &&
    (method === 'GET' ||
      route === '/api/v1/gateway/inbound' ||
      route === '/api/v1/attachments' ||
      route.endsWith('/retry') ||
      route.endsWith('/interrupt') ||
      route === '/api/v1/gateway/cancel');

  let res: Response;
  try {
    res = await fetch(apiUrl(route), {
      ...init,
      headers,
      credentials: 'same-origin',
    });
  } catch (err) {
    // Recover transparently from stale keep-alive / HTTP/2 resets or brief mobile radio handoffs
    if (canAutoRetrySocketReset && !init.signal?.aborted) {
      await new Promise((r) => window.setTimeout(r, 250));
      if (init.signal?.aborted) throw err;
      res = await fetch(apiUrl(route), {
        ...init,
        headers,
        cache: 'no-store',
        credentials: 'same-origin',
      });
    } else {
      throw err;
    }
  }
  if (
    res.status === 401 &&
    !route.startsWith('/api/v1/auth/login') &&
    !route.startsWith('/api/v1/auth/email/')
  ) {
    void openLoginDialog();
  }
  return res;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatInlineMd(raw: string): string {
  let safe = escapeHtml(raw);
  safe = safe.replace(/`([^`]+)`/g, '<code>$1</code>');
  safe = safe.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  safe = safe.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label, href) => {
    const cleanHref = String(href).trim();
    if (/^https?:\/\//i.test(cleanHref)) {
      return `<a href="${cleanHref}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    }
    return `<button type="button" class="md-file-link" data-open-artifact-file="${cleanHref}">${label}</button>`;
  });
  return safe;
}

function renderMarkdown(md: string): string {
  const blocks: string[] = [];
  // Auto-close an unclosed trailing code fence during live streaming so partial code renders in <pre> without snapping
  const fenceMatches = md.match(/```/g);
  const balancedMd =
    fenceMatches && fenceMatches.length % 2 === 1 ? `${md}\n\`\`\`` : md;
  // Normalize single-newline heading -> list/table transitions during streaming so blocks stay stable
  const normalizedMd = balancedMd.replace(
    /^(#{1,4}\s+[^\n]+)\n(?=[-*•|]|\d+\.\s)/gm,
    '$1\n\n',
  );
  const withCodePlaceholders = normalizedMd.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_m, _lang, code) => {
    const idx = blocks.length;
    blocks.push(`<pre><code>${escapeHtml(String(code).trimEnd())}</code></pre>`);
    return `@@CODEBLOCK_${idx}@@`;
  });

  const htmlLines = withCodePlaceholders
    .split(/\n{2,}/)
    .map((para) => {
      const trimmed = para.trim();
      if (!trimmed) return '';
      const codeMatch = trimmed.match(/^@@CODEBLOCK_(\d+)@@$/);
      if (codeMatch) return blocks[Number(codeMatch[1])] || '';

      const lines = trimmed.split(/\r?\n/);

      // GFM Table block (`| col1 | col2 |\n|---|---|\n...`)
      if (
        lines.length >= 2 &&
        lines[0]!.trim().startsWith('|') &&
        /^\|\s*[:\-| ]+\|\s*$/.test(lines[1]!.trim())
      ) {
        const parseCells = (rowStr: string) =>
          rowStr
            .trim()
            .replace(/^\|/, '')
            .replace(/\|$/, '')
            .split('|')
            .map((c) => formatInlineMd(c.trim()));

        const headers = parseCells(lines[0]!);
        const bodyRows = lines.slice(2).filter((l) => l.trim().startsWith('|'));
        const thead = `<thead><tr>${headers.map((h) => `<th>${h}</th>`).join('')}</tr></thead>`;
        const tbody = `<tbody>${bodyRows
          .map((r) => `<tr>${parseCells(r).map((c) => `<td>${c}</td>`).join('')}</tr>`)
          .join('')}</tbody>`;
        return `<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`;
      }

      if (lines.length === 1) {
        const h1 = trimmed.match(/^#\s+(.+)$/);
        if (h1) return `<h2>${formatInlineMd(h1[1]!)}</h2>`;
        const h2 = trimmed.match(/^##\s+(.+)$/);
        if (h2) return `<h3>${formatInlineMd(h2[1]!)}</h3>`;
        const h3 = trimmed.match(/^###\s+(.+)$/);
        if (h3) return `<h4>${formatInlineMd(h3[1]!)}</h4>`;
      }

      if (lines.every((l) => /^[-*•]\s+/.test(l.trim()))) {
        const items = lines
          .map((l) => formatInlineMd(l.trim().replace(/^[-*•]\s+/, '')))
          .map((l) => `<li>${l}</li>`)
          .join('');
        return `<ul>${items}</ul>`;
      }

      if (lines.every((l) => /^\d+\.\s+/.test(l.trim()))) {
        const items = lines
          .map((l) => formatInlineMd(l.trim().replace(/^\d+\.\s+/, '')))
          .map((l) => `<li>${l}</li>`)
          .join('');
        return `<ol>${items}</ol>`;
      }

      const renderedLines = lines.map((line) => {
        const h1 = line.trim().match(/^#\s+(.+)$/);
        if (h1) return `<h2>${formatInlineMd(h1[1]!)}</h2>`;
        const h2 = line.trim().match(/^##\s+(.+)$/);
        if (h2) return `<h3>${formatInlineMd(h2[1]!)}</h3>`;
        const h3 = line.trim().match(/^###\s+(.+)$/);
        if (h3) return `<h4>${formatInlineMd(h3[1]!)}</h4>`;
        return formatInlineMd(line);
      });

      return `<p>${renderedLines.join('<br>')}</p>`;
    })
    .join('');

  return htmlLines.replace(/@@CODEBLOCK_(\d+)@@/g, (_m, i) => blocks[Number(i)] || '');
}

// ============================================================================
// Modern Web Guidance Progressive Fallbacks (<dialog closedby> & Scroll Drawer)
// ============================================================================

function installDialogClosedByFallback(): void {
  if ('closedBy' in HTMLDialogElement.prototype) return;
  for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog[closedby="any"]')) {
    let pressedOutside = false;
    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = isOutside(e);
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && isOutside(e)) dialog.close();
    });
  }
}

// ============================================================================
// Thread Switching (New Chat, History Conversations & Task Threads)
// ============================================================================

function syncSidebarActiveRowInPlace(): void {
  const activeTask = state.tasks.find((t) => t.taskId === activeThreadId);
  const highlightId = activeTask?.parentTaskId || activeThreadId;
  for (const row of document.querySelectorAll<HTMLElement>('#sidebar [data-row-thread]')) {
    row.classList.toggle('active', row.dataset.rowThread === highlightId);
  }
}

async function fetchAndCacheThreadSnapshot(threadId: string): Promise<CachedThreadSnapshot> {
  const taskMode = isTaskThread(threadId);
  const [msgRes, detailRes] = await Promise.all([
    apiFetch(`/api/v1/threads/${encodeURIComponent(threadId)}/messages`),
    taskMode ? apiFetch(`/api/v1/tasks/${encodeURIComponent(threadId)}`) : Promise.resolve(null),
  ]);

  const prev = threadCache.get(threadId);
  let messages = prev?.messages ?? [];
  let milestones = prev?.milestones ?? [];
  let sessions = prev?.sessions ?? [];
  let childTasks = prev?.childTasks ?? [];

  if (msgRes.ok) {
    const data = (await msgRes.json()) as { messages: ThreadMessageRecord[] };
    messages = data.messages;
  }
  if (detailRes && detailRes.ok) {
    const detail = (await detailRes.json()) as {
      milestones: MilestoneRecord[];
      sessions: AgentSessionSummary[];
      childTasks?: TaskRecord[];
    };
    milestones = detail.milestones;
    sessions = detail.sessions;
    childTasks = detail.childTasks ?? [];
  } else if (!taskMode) {
    milestones = [];
    sessions = [];
    childTasks = [];
  }

  const snap: CachedThreadSnapshot = {
    messages,
    milestones,
    sessions,
    childTasks,
    fetchedAt: Date.now(),
  };
  threadCache.set(threadId, snap);
  return snap;
}

function scheduleBackgroundPrefetch(): void {
  if (prefetchScheduled) return;
  prefetchScheduled = true;
  setTimeout(async () => {
    const targets = [
      ...state.tasks.slice(0, 5).map((t) => t.taskId),
      ...state.conversations.slice(0, 5).map((c) => c.conversationId),
    ];
    for (const id of targets) {
      if (!threadCache.has(id)) {
        await fetchAndCacheThreadSnapshot(id).catch(() => undefined);
      }
    }
  }, 120);
}

function startNewConversation(): void {
  leaveVoiceThread();
  threadSwitchSeq++;
  threadLoadingSkeleton = false;
  activeThreadId = generateConvId();
  activeMessages = [];
  activeTaskMilestones = [];
  activeTaskSessions = [];
  activeChildTasks = [];
  lastPatchedStreamContent = '';
  lastPatchedStreamThinking = '';
  lastPatchedStreamThreadId = null;
  clearBannerError();
  setReplyTargetTask(null);
  closeInspectorPane(false);
  setMobileSidebarOpen(false);

  const input = document.getElementById('dispatch-input') as HTMLTextAreaElement;
  input.placeholder = '发消息或交代任务…';

  syncComposerControlsForActiveThread();
  syncSidebarActiveRowInPlace();
  renderStageHeader();
  renderMessages({ forceScrollBottom: true });
  if (!isMobileViewport()) {
    input.focus();
  } else {
    setMobileComposerOpen(false);
  }
}

function autoSyncInspectorForTask(threadId: string): void {
  const task = state.tasks.find((t) => t.taskId === threadId);
  const compliant = isMachineDataCompliantForTask(task);
  const hasFiles = !compliant && (task?.diffStat?.filesChanged ?? 0) > 0 && task?.status === 'done';
  if (!hasFiles) {
    if (inspectorOpen) closeInspectorPane(false);
  } else if (window.innerWidth >= 1160 && !inspectorDismissedTasks.has(threadId)) {
    void openInspectorPane(threadId);
  } else if (inspectorOpen) {
    void openInspectorPane(threadId, inspectorSelectedPath ?? undefined);
  }
}

async function selectThread(threadId: string): Promise<void> {
  const seq = ++threadSwitchSeq;
  const changed = activeThreadId !== threadId;
  if (changed) leaveVoiceThread();
  activeThreadId = threadId;
  if (changed) setReplyTargetTask(null);
  clearBannerError();
  setMobileSidebarOpen(false);
  if (isMobileViewport()) {
    const inputEl = document.getElementById('dispatch-input') as HTMLTextAreaElement | null;
    if (!inputEl?.value.trim() && composerAttachmentQueue.getItems().length === 0) {
      setMobileComposerOpen(false);
    }
  }

  if (!isTaskThread(threadId)) {
    if (inspectorOpen) closeInspectorPane(false);
  } else if (changed) {
    inspectorSelectedPath = null;
    inspectorDiffCache = null;
  }

  const input = document.getElementById('dispatch-input') as HTMLTextAreaElement;
  input.placeholder = isTaskThread(threadId) ? '追问或补充修改意见…' : '发消息或交代任务…';

  // STEP 1 (0ms synchronous paint): immediately highlight sidebar row, sync composer send/stop button & update top header
  if (changed) {
    lastPatchedStreamContent = '';
    lastPatchedStreamThinking = '';
    lastPatchedStreamThreadId = null;
  }
  syncComposerControlsForActiveThread();
  syncSidebarActiveRowInPlace();
  renderStageHeader();

  const cached = threadCache.get(threadId);
  if (cached) {
    threadLoadingSkeleton = false;
    activeMessages = cached.messages;
    activeTaskMilestones = cached.milestones;
    activeTaskSessions = cached.sessions;
    activeChildTasks = cached.childTasks;
    renderStageHeader();
    renderMessages({ forceScrollBottom: true });
    if (isTaskThread(threadId)) {
      autoSyncInspectorForTask(threadId);
    }
    // Silent background revalidation — only re-renders if new items arrived
    const prevSig = `${cached.messages.length}:${cached.messages[cached.messages.length - 1]?.messageId || ''}:${cached.milestones.length}:${cached.childTasks.map((c) => c.status).join(',')}`;
    try {
      const fresh = await fetchAndCacheThreadSnapshot(threadId);
      if (seq !== threadSwitchSeq || activeThreadId !== threadId) return;
      const nextSig = `${fresh.messages.length}:${fresh.messages[fresh.messages.length - 1]?.messageId || ''}:${fresh.milestones.length}:${fresh.childTasks.map((c) => c.status).join(',')}`;
      if (nextSig !== prevSig) {
        activeMessages = fresh.messages;
        activeTaskMilestones = fresh.milestones;
        activeTaskSessions = fresh.sessions;
        activeChildTasks = fresh.childTasks;
        renderStageHeader();
        renderMessages();
      }
    } catch {
      // Cached snapshot is already displayed; silent retry will occur on next reconnect/focus
    }
    return;
  }

  // Cold uncached thread: render lightweight skeleton synchronously in 0ms, then parallel-fetch
  const isSavedConv = state.conversations.some((c) => c.conversationId === threadId);
  if (!isTaskThread(threadId) && !isSavedConv) {
    threadLoadingSkeleton = false;
    activeMessages = [];
    activeTaskMilestones = [];
    activeTaskSessions = [];
    activeChildTasks = [];
    renderMessages({ forceScrollBottom: true });
    return;
  }

  threadLoadingSkeleton = true;
  activeMessages = [];
  activeTaskMilestones = [];
  activeTaskSessions = [];
  activeChildTasks = [];
  renderMessages({ forceScrollBottom: true });

  try {
    const fresh = await fetchAndCacheThreadSnapshot(threadId);
    if (seq !== threadSwitchSeq || activeThreadId !== threadId) return;
    threadLoadingSkeleton = false;
    activeMessages = fresh.messages;
    activeTaskMilestones = fresh.milestones;
    activeTaskSessions = fresh.sessions;
    activeChildTasks = fresh.childTasks;
    renderStageHeader();
    renderMessages({ forceScrollBottom: true });
    if (isTaskThread(threadId)) {
      autoSyncInspectorForTask(threadId);
    }
  } catch (err) {
    if (seq !== threadSwitchSeq || activeThreadId !== threadId) return;
    threadLoadingSkeleton = false;
    renderMessages();
    showBannerError(
      `加载对话失败：${err instanceof Error ? err.message : '网络异常'}`,
      () => void selectThread(threadId),
    );
  }
}

async function loadActiveThreadConversation(): Promise<void> {
  const isSavedConv = state.conversations.some((c) => c.conversationId === activeThreadId);
  const taskMode = isTaskThread(activeThreadId);

  if (!taskMode && !isSavedConv && !getActiveStreamForThread(activeThreadId)) {
    activeMessages = [];
    activeTaskMilestones = [];
    activeTaskSessions = [];
    activeChildTasks = [];
    renderMessages({ forceScrollBottom: true });
    return;
  }

  const snap = await fetchAndCacheThreadSnapshot(activeThreadId);
  activeMessages = snap.messages;
  activeTaskMilestones = snap.milestones;
  activeTaskSessions = snap.sessions;
  activeChildTasks = snap.childTasks;
  renderMessages();
}

function statusLabel(status: string): string {
  switch (status) {
    case 'running': return '执行中';
    case 'waiting_hitl': return '待确认';
    case 'done': return '已完成';
    case 'queued_offline': return '离线排队';
    case 'failed': return '执行中断';
    case 'parked': return '已终止';
    default: return status;
  }
}

function statusChipClass(status: string): string {
  switch (status) {
    case 'running': return 'is-running';
    case 'done': return 'is-done';
    case 'failed': return 'is-failed';
    case 'waiting_hitl':
    case 'parked': return 'is-waiting';
    default: return 'is-queued';
  }
}

function renderSidebar(): void {
  const convsEl = document.getElementById('sidebar-convs-list')!;
  const convsCountEl = document.getElementById('convs-group-count');

  const convIdSet = new Set(state.conversations.map((c) => c.conversationId));
  const orphanRootTasks = state.tasks.filter(
    (t) => !t.parentTaskId && (!t.originConversationId || !convIdSet.has(t.originConversationId)),
  );

  type SidebarEntry =
    | { kind: 'conv'; id: string; title: string; updatedAt: number; dotStatus: string | null }
    | { kind: 'orphan_task'; id: string; title: string; updatedAt: number; dotStatus: string | null };

  const entries: SidebarEntry[] = [];
  for (const c of state.conversations) {
    const linked = state.tasks.filter(
      (t) => !t.parentTaskId && t.originConversationId === c.conversationId,
    );
    let dotStatus: string | null = null;
    if (linked.some((t) => t.status === 'waiting_hitl')) {
      dotStatus = 'waiting_hitl';
    } else if (linked.some((t) => t.status === 'running')) {
      dotStatus = 'running';
    } else if (linked.some((t) => t.status === 'queued_offline')) {
      dotStatus = 'queued_offline';
    } else if (linked.length > 0 && linked[0]?.status === 'failed') {
      dotStatus = 'failed';
    }
    const maxTaskTs = linked.reduce((mx, t) => Math.max(mx, t.updatedAt || 0), 0);
    entries.push({
      kind: 'conv',
      id: c.conversationId,
      title: c.title,
      updatedAt: Math.max(c.updatedAt, maxTaskTs),
      dotStatus,
    });
  }

  for (const t of orphanRootTasks) {
    const dotStatus =
      t.status === 'running' ||
      t.status === 'waiting_hitl' ||
      t.status === 'failed' ||
      t.status === 'queued_offline'
        ? t.status
        : null;
    entries.push({
      kind: 'orphan_task',
      id: t.taskId,
      title: conciseDisplayTitle(t.title, 10),
      updatedAt: t.updatedAt,
      dotStatus,
    });
  }

  entries.sort((a, b) => b.updatedAt - a.updatedAt);

  if (convsCountEl) {
    convsCountEl.textContent = entries.length > 0 ? String(entries.length) : '';
  }

  if (entries.length === 0) {
    convsEl.innerHTML = `<div class="muted-text" style="padding:0.25rem 0.6rem">暂无对话</div>`;
  } else {
    const activeTask = state.tasks.find((item) => item.taskId === activeThreadId);
    const highlightId = activeTask?.originConversationId || activeTask?.parentTaskId || activeThreadId;
    const keyedRows = entries.map((entry) => {
      const isActive = highlightId === entry.id;
      const delAttr =
        entry.kind === 'conv'
          ? `data-del-conv="${escapeHtml(entry.id)}" aria-label="删除对话"`
          : `data-del-task="${escapeHtml(entry.id)}" aria-label="删除记录"`;
      return {
        key: `side_${entry.id}`,
        html: `<div class="thread-row ${isActive ? 'active' : ''}" data-row-thread="${escapeHtml(entry.id)}">
          <button type="button" class="thread-item" data-thread="${escapeHtml(entry.id)}">
            ${entry.dotStatus ? `<span class="status-dot ${escapeHtml(entry.dotStatus)}"></span>` : ''}
            <span class="thread-meta">
              <span class="thread-title">${escapeHtml(entry.title)}</span>
            </span>
          </button>
          <button type="button" class="thread-del-btn" ${delAttr}>✕</button>
        </div>`,
      };
    });
    reconcileKeyedChildren(convsEl, keyedRows);
  }

  const devicesEl = document.getElementById('sidebar-devices-list')!;
  const orderedMachines = sortedClientMachines();
  if (orderedMachines.length === 0) {
    devicesEl.innerHTML = `<button type="button" class="device-mini-btn" data-open-nodes="1"><span class="status-dot offline"></span><span class="device-mini-name">未接入设备</span><span class="device-mini-meta">点击接入</span></button>`;
  } else {
    devicesEl.innerHTML = orderedMachines
      .map((m) => {
        const healthyAgents = getHealthyPrimaryAgents(m);
        const projCount = state.projects.filter((p) => p.machineId === m.machineId).length;
        let metaText = '离线';
        if (m.status === 'online') {
          if (healthyAgents.length > 0) {
            const names = healthyAgents.slice(0, 2).map((d) => formatAgentName(d.agentKind));
            const extra = healthyAgents.length > 2 ? ` +${healthyAgents.length - 2}` : '';
            metaText = `${names.join(' · ')}${extra}`;
          } else {
            metaText = projCount > 0 ? `${projCount} 项目` : '在线';
          }
        }
        return `<button type="button" class="device-mini-btn" data-open-nodes="1">
          <span class="status-dot ${escapeHtml(m.status)}"></span>
          <span class="device-mini-name">${escapeHtml(m.displayName)}</span>
          <span class="device-mini-meta">${escapeHtml(metaText)}</span>
        </button>`;
      })
      .join('');
  }

  document.getElementById('settings-hitl-dot')!.hidden = state.pendingInteractions.length === 0;
}

function renderStageHeader(): void {
  const titleEl = document.getElementById('stage-title')!;
  const backBtn = document.getElementById('btn-stage-back') as HTMLButtonElement | null;
  const chipEl = document.getElementById('stage-status-chip')!;
  const inlineMetaEl = document.getElementById('stage-inline-meta');
  const actionsEl = document.getElementById('stage-task-actions')!;
  const headerDevicesEl = document.getElementById('header-devices-bar')!;
  const collabTabsEl = document.getElementById('collab-tabs-bar')!;
  const retryBtn = document.getElementById('btn-stage-retry') as HTMLButtonElement | null;
  const stopBtn = document.getElementById('btn-stage-stop') as HTMLButtonElement | null;
  const diffBtn = document.getElementById('btn-stage-diff') as HTMLButtonElement | null;
  const diffLabelEl = document.getElementById('stage-diff-label');
  const diffCountEl = document.getElementById('stage-diff-count');

  if (isTaskThread()) {
    const task = state.tasks.find((t) => t.taskId === activeThreadId);
    const rootTask = task?.parentTaskId
      ? state.tasks.find((r) => r.taskId === task.parentTaskId)
      : task;

    titleEl.textContent = task ? conciseDisplayTitle(task.title, 20) : activeThreadId;
    titleEl.title = task?.prompt || task?.title || activeThreadId;
    chipEl.className = `status-chip ${task ? statusChipClass(task.status) : ''}`;

    if (task) {
      chipEl.hidden = false;
      chipEl.innerHTML = `<span class="status-dot ${escapeHtml(task.status)}"></span><span>${escapeHtml(statusLabel(task.status))}</span>`;

      const originId = task.originConversationId || rootTask?.originConversationId || null;
      if (backBtn) {
        if (originId) {
          const originConv = state.conversations.find((c) => c.conversationId === originId);
          backBtn.hidden = false;
          backBtn.dataset.gotoThread = originId;
          backBtn.textContent = originConv ? `← ${originConv.title}` : '← 对话';
        } else {
          backBtn.hidden = true;
          delete backBtn.dataset.gotoThread;
        }
      }

      const { machineName, projectName, agentLabel } = resolveTaskWhereAndAgent(task);
      const distinctSessionAgents = Array.from(
        new Set(activeTaskSessions.map((s) => s.agentKind).filter(Boolean)),
      );
      const agentChain =
        distinctSessionAgents.length > 0
          ? distinctSessionAgents.map((a) => formatAgentName(a)).join(' → ')
          : agentLabel;

      if (inlineMetaEl) {
        inlineMetaEl.hidden = false;
        inlineMetaEl.textContent = [machineName, projectName, agentChain].filter(Boolean).join(' · ');
      }

      // Single clean segmented switcher for Multi-Agent DAG tasks ([ 总览 ] [ Codex · 子任务1 ] [ Codex · 子任务2 ])
      const rootTaskId = task.parentTaskId || task.taskId;
      const collabChildren = state.tasks.filter((c) => c.parentTaskId === rootTaskId);
      if (collabChildren.length > 0) {
        collabTabsEl.hidden = false;
        const overviewActive = activeThreadId === rootTaskId;
        const labelCounts = new Map<string, number>();
        for (const ch of collabChildren) {
          const key = `${formatAgentName(ch.assignedAgent)} · ${ch.title}`;
          labelCounts.set(key, (labelCounts.get(key) || 0) + 1);
        }
        collabTabsEl.innerHTML = [
          `<button type="button" class="collab-tab-btn ${overviewActive ? 'active' : ''}" data-goto-thread="${escapeHtml(rootTaskId)}">
            <span class="status-dot ${escapeHtml(rootTask?.status || 'running')}"></span>
            <span>总览</span>
          </button>`,
          ...collabChildren.map((ch, idx) => {
            const isTabActive = activeThreadId === ch.taskId;
            const baseKey = `${formatAgentName(ch.assignedAgent)} · ${ch.title}`;
            const tabTitle = (labelCounts.get(baseKey) || 0) > 1 ? `${baseKey} #${idx + 1}` : baseKey;
            return `<button type="button" class="collab-tab-btn ${isTabActive ? 'active' : ''}" data-goto-thread="${escapeHtml(ch.taskId)}">
              <span class="status-dot ${escapeHtml(ch.status)}"></span>
              <span>${escapeHtml(tabTitle)}</span>
            </button>`;
          }),
        ].join('');
      } else {
        collabTabsEl.hidden = true;
        collabTabsEl.innerHTML = '';
      }
    } else {
      if (backBtn) backBtn.hidden = true;
      if (inlineMetaEl) inlineMetaEl.hidden = true;
      chipEl.hidden = true;
      chipEl.textContent = '';
      collabTabsEl.hidden = true;
    }

    const canRetry = Boolean(task && (task.status === 'failed' || task.status === 'parked'));
    const canStop = Boolean(task && (task.status === 'running' || task.status === 'waiting_hitl'));
    if (retryBtn) retryBtn.hidden = !canRetry;
    if (stopBtn) stopBtn.hidden = !canStop;

    const filesChanged = task && task.status !== 'running' ? task.diffStat?.filesChanged ?? 0 : 0;
    const allAdded =
      filesChanged > 0 && (task?.diffStat?.files ?? []).every((f) => f.status === 'added');
    if (diffLabelEl) {
      diffLabelEl.textContent = allAdded ? '产出' : '变更';
    }
    if (diffCountEl) {
      diffCountEl.hidden = filesChanged <= 0;
      diffCountEl.textContent = String(filesChanged);
    }
    if (diffBtn) {
      diffBtn.classList.toggle('is-active', inspectorOpen);
      diffBtn.setAttribute('aria-expanded', String(inspectorOpen));
    }

    actionsEl.hidden = false;
    headerDevicesEl.hidden = true;
  } else {
    if (backBtn) backBtn.hidden = true;
    if (inlineMetaEl) inlineMetaEl.hidden = true;
    collabTabsEl.hidden = true;
    collabTabsEl.innerHTML = '';
    const conv = state.conversations.find((c) => c.conversationId === activeThreadId);
    titleEl.textContent = conv ? conv.title : '新对话';
    titleEl.title = '';
    chipEl.className = 'status-chip';
    chipEl.hidden = true;
    chipEl.textContent = '';
    actionsEl.hidden = true;
    headerDevicesEl.hidden = false;
    const orderedMachines = sortedClientMachines();
    const visibleHeaderMachines = orderedMachines.slice(0, 3);
    const hiddenCount = Math.max(0, orderedMachines.length - visibleHeaderMachines.length);
    headerDevicesEl.innerHTML = [
      ...visibleHeaderMachines.map((m) => {
        const healthyAgents = getHealthyPrimaryAgents(m);
        const agentSuffix =
          healthyAgents.length > 0
            ? ` · ${healthyAgents
                .slice(0, 2)
                .map((d) => formatAgentName(d.agentKind))
                .join(' / ')}${healthyAgents.length > 2 ? ` +${healthyAgents.length - 2}` : ''}`
            : m.status === 'offline'
              ? ' · 离线'
              : '';
        return `<button type="button" class="header-device-pill ${m.status === 'offline' ? 'is-offline' : ''}" data-open-nodes="1">
          <span class="status-dot ${escapeHtml(m.status)}"></span>
          <span>${escapeHtml(m.displayName)}<span class="pill-agent-sub">${escapeHtml(agentSuffix)}</span></span>
        </button>`;
      }),
      hiddenCount > 0
        ? `<button type="button" class="header-device-pill" data-open-nodes="1">+${hiddenCount} 台</button>`
        : '',
    ].join('');
  }

  renderComposerModelBadge();

  const strip = document.getElementById('hitl-strip')!;
  if (state.pendingInteractions.length === 0) {
    strip.hidden = true;
  } else {
    const first = state.pendingInteractions[0]!;
    strip.hidden = false;
    strip.innerHTML = `
      <span>有 <strong>${state.pendingInteractions.length}</strong> 项操作等待确认</span>
      <button type="button" class="btn-primary push-end" id="btn-toast-hitl">处理</button>
    `;
    document.getElementById('btn-toast-hitl')?.addEventListener('click', () => openHitlModal(first));
  }
}

function buildLiveStreamHtml(): string {
  const stream = getActiveStreamForThread(activeThreadId);
  if (!stream) {
    return '';
  }

  const hasContent = Boolean(stream.streamingContentMd);
  const hasThinking = Boolean(stream.streamingThinkingMd);
  lastPatchedStreamThreadId = stream.threadId;
  lastPatchedStreamContent = stream.streamingContentMd;
  lastPatchedStreamThinking = stream.streamingThinkingMd;

  return `
    <div class="msg-row assistant ${hasContent ? '' : 'thinking-row'}" id="live-stream-row" data-item-key="__live_stream__" role="status" aria-live="polite">
      <img src="${escapeHtml(currentAvatarSrc)}" alt="${escapeHtml(currentAssistantName)}" class="msg-avatar" width="30" height="30" data-dva-avatar="1">
      <div class="msg-assistant-body">
        <details class="steps-fold" id="live-thinking-fold" open ${hasThinking ? '' : 'hidden'}>
          <summary>思考过程</summary>
          <p class="thinking-text-box" id="live-thinking-text">${escapeHtml(stream.streamingThinkingMd)}</p>
        </details>
        <div class="thinking-pill" id="live-thinking-pill" ${hasContent ? 'hidden' : ''}>
          <span class="thinking-dots" aria-hidden="true"><span></span><span></span><span></span></span>
          <span id="thinking-label">${escapeHtml(stream.thinkingLabel || '思考中')}</span>
        </div>
        <div id="live-stream-md" ${hasContent ? '' : 'hidden'}>${hasContent ? renderMarkdown(stream.streamingContentMd) : ''}</div>
      </div>
    </div>
  `;
}

function flushLiveStreamRowPatch(): void {
  liveStreamRafId = null;
  const scroller = document.getElementById('chat-scroll')!;
  const list = document.getElementById('messages-list')!;
  const welcome = document.getElementById('welcome-hero')!;
  const existing = document.getElementById('live-stream-row');
  const stream = getActiveStreamForThread(activeThreadId);

  if (!stream) {
    if (existing) existing.remove();
    return;
  }

  const wasNearBottom =
    scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;

  if (!existing) {
    welcome.hidden = true;
    const html = buildLiveStreamHtml().trim();
    if (html) {
      list.insertAdjacentHTML('beforeend', html);
      if (wasNearBottom) {
        scroller.scrollTop = scroller.scrollHeight;
      }
    }
    return;
  }

  if (lastPatchedStreamThreadId !== stream.threadId) {
    lastPatchedStreamThreadId = stream.threadId;
    lastPatchedStreamContent = '';
    lastPatchedStreamThinking = '';
  }

  // Mutate inner slots ONLY — never replace #live-stream-row or recreate <img class="msg-avatar">!
  const hasContent = Boolean(stream.streamingContentMd);
  const hasThinking = Boolean(stream.streamingThinkingMd);
  existing.classList.toggle('thinking-row', !hasContent);

  const thinkingFold = document.getElementById('live-thinking-fold');
  const thinkingText = document.getElementById('live-thinking-text');
  if (thinkingFold && thinkingText) {
    thinkingFold.hidden = !hasThinking;
    if (stream.streamingThinkingMd !== lastPatchedStreamThinking) {
      thinkingText.textContent = stream.streamingThinkingMd;
      lastPatchedStreamThinking = stream.streamingThinkingMd;
    }
  }

  const thinkingPill = document.getElementById('live-thinking-pill');
  const thinkingLabelEl = document.getElementById('thinking-label');
  if (thinkingPill) {
    thinkingPill.hidden = hasContent;
  }
  if (thinkingLabelEl && !hasContent) {
    const nextLabel = stream.thinkingLabel || '思考中';
    if (thinkingLabelEl.textContent !== nextLabel) {
      thinkingLabelEl.textContent = nextLabel;
    }
  }

  const mdBox = document.getElementById('live-stream-md');
  if (mdBox) {
    mdBox.hidden = !hasContent;
    if (hasContent && stream.streamingContentMd !== lastPatchedStreamContent) {
      mdBox.innerHTML = renderMarkdown(stream.streamingContentMd);
      lastPatchedStreamContent = stream.streamingContentMd;
    }
  }

  if (wasNearBottom) {
    scroller.scrollTop = scroller.scrollHeight;
  }
}

function updateLiveStreamRowInPlace(immediate: boolean = false): void {
  if (immediate) {
    if (liveStreamRafId !== null) {
      cancelAnimationFrame(liveStreamRafId);
      liveStreamRafId = null;
    }
    flushLiveStreamRowPatch();
    return;
  }
  if (liveStreamRafId !== null) return;
  liveStreamRafId = requestAnimationFrame(flushLiveStreamRowPatch);
}

function cleanLiveThinkingSnippet(rawText: string): string {
  const cleaned = rawText
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`{3}[\s\S]*?`{3}/g, '')
    .replace(/\[思考\]\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= 200) return cleaned;
  return `…${cleaned.slice(-196).trim()}`;
}

function renderTechnicalLogItemsHtml(
  progress: SemanticTaskProgress,
  isLiveRunning: boolean,
  isTurnFailed: boolean,
): { html: string; count: number; durationSec: number } {
  const logs = progress.technicalLogs;
  const html = logs
    .map((entry, idx) => {
      const isLast = idx === logs.length - 1;
      let nodeClass = 'done';
      let nodeSymbol = '✓';

      if (entry.phase === 'hitl') {
        nodeClass = 'hitl';
        nodeSymbol = '!';
      } else if (isLast && isTurnFailed && entry.phase === 'completed') {
        nodeClass = 'failed';
        nodeSymbol = '✕';
      } else if (isLast && isLiveRunning) {
        nodeClass = 'active';
        nodeSymbol = '';
      }

      const checklistHtml =
        entry.checklist && entry.checklist.length > 0
          ? `<div class="tl-checklist">${entry.checklist
              .map(
                (item) =>
                  `<span class="tl-check-chip ${item.status === 'done' ? 'done' : ''}">${
                    item.status === 'done' ? '✓ ' : item.status === 'in_progress' ? '• ' : ''
                  }${escapeHtml(item.title)}</span>`,
              )
              .join('')}</div>`
          : '';

      return `<li class="tl-step ${entry.isNoise ? 'is-scaffolding' : ''}">
        <span class="tl-node ${nodeClass}" aria-hidden="true">${nodeSymbol}</span>
        <div class="tl-body">
          <div class="tl-tech-line">
            <span class="tl-agent-tag">${escapeHtml(entry.agentLabel)}</span>
            <span class="tl-tech-text">${escapeHtml(conciseDisplayTitle(entry.text, 120))}</span>
          </div>
          ${checklistHtml}
        </div>
        <span class="tl-time">${escapeHtml(formatShortTime(entry.createdAt))}</span>
      </li>`;
    })
    .join('');

  return { html, count: logs.length, durationSec: progress.durationSec };
}

function buildAgentSemanticFeedHtml(
  agents: AgentSemanticState[],
  opts: { compact?: boolean } = {},
): string {
  if (agents.length === 0) return '';
  const rowsHtml = agents
    .map((agent) => {
      const dotStatus =
        agent.status === 'done'
          ? 'done'
          : agent.status === 'failed'
            ? 'failed'
            : agent.status === 'waiting_hitl'
              ? 'waiting_hitl'
              : agent.status === 'pending'
                ? 'offline'
                : 'running';

      const scopeHtml = agent.roleLabel && !agent.headline.includes(agent.roleLabel)
        ? `<div class="agent-progress-scope">${escapeHtml(agent.roleLabel)}</div>`
        : '';
      const checklistHtml = agent.completed.length
        ? `<div class="agent-progress-scope">已完成 · ${escapeHtml(agent.completed.slice(-3).join('、'))}</div>`
        : '';

      return `<div class="agent-progress-row is-${escapeHtml(agent.status)}">
        <span class="status-dot ${escapeHtml(dotStatus)}" aria-hidden="true"></span>
        <div class="agent-progress-main">
          <div class="agent-progress-line">
            <span class="agent-progress-name">${escapeHtml(agent.agentLabel)}</span>
            <span class="agent-progress-action">${escapeHtml(agent.headline)}</span>
          </div>
          ${scopeHtml}
          ${checklistHtml}
        </div>
      </div>`;
    })
    .join('');

  return `<div class="agent-progress-list ${opts.compact ? 'is-compact' : ''}" aria-label="Agent 进度动态">${rowsHtml}</div>`;
}

function buildCollapsedTurnTraceHtml(
  milestones: MilestoneRecord[],
  failed: boolean,
  task?: TaskRecord,
  sessions: AgentSessionSummary[] = [],
): string {
  if (milestones.length === 0) return '';
  const progress = buildSemanticTaskProgress(
    task ?? { taskId: 'turn', status: failed ? 'failed' : 'done' },
    milestones,
    sessions,
  );
  const tech = renderTechnicalLogItemsHtml(progress, false, failed);
  if (tech.count === 0) return '';
  const durText = tech.durationSec > 0 ? ` · ${tech.durationSec}s` : '';
  const summaryLabel = failed
    ? `执行中断 · 查看执行日志与技术细节 · ${tech.count} 条${durText}`
    : `查看执行日志与技术细节 · ${tech.count} 条${durText}`;
  return `
    <details class="turn-trace-fold">
      <summary>
        <span>${escapeHtml(summaryLabel)}</span>
      </summary>
      ${buildAgentSemanticFeedHtml(progress.agents, { compact: true })}
      <ol class="tl-track tl-track-tech">${tech.html}</ol>
    </details>
  `;
}

function buildSharedContractFoldHtml(rootTask: TaskRecord | undefined): string {
  if (!rootTask?.sharedContractMd?.trim()) return '';
  return `
    <details class="turn-trace-fold">
      <summary>
        <span>共享契约</span>
      </summary>
      <div class="collab-contract-body">${renderMarkdown(rootTask.sharedContractMd)}</div>
    </details>
  `;
}

function buildBottomLiveExecutionInnerHtml(task: TaskRecord, liveMilestones: MilestoneRecord[]): string {
  const progress = buildSemanticTaskProgress(task, liveMilestones, activeTaskSessions);
  const tech = renderTechnicalLogItemsHtml(progress, true, false);
  const liveEntry = liveTaskActivity.get(task.taskId);
  const thinkingNote = cleanLiveThinkingSnippet(liveEntry?.text || '');
  const headText =
    task.status === 'waiting_hitl'
      ? '等待确认操作'
      : progress.agents.length > 1
        ? progress.headline
        : task.title;
  const traceKey = `live:${task.taskId}`;
  const traceOpen = inlineTraceOpenOverrides.get(traceKey) ?? false;
  const techFoldHtml =
    tech.count > 0
      ? `<details class="turn-trace-fold is-live-tech" data-inline-trace-fold="${escapeHtml(traceKey)}" ${traceOpen ? 'open' : ''}>
          <summary>
            <span>查看执行日志与技术细节 · ${tech.count} 条</span>
          </summary>
          <ol class="tl-track tl-track-tech">${tech.html}</ol>
        </details>`
      : '';

  return `
    <section class="turn-live-card" aria-label="当前执行进度">
      <div class="turn-live-head">
        <span class="status-dot ${escapeHtml(task.status === 'waiting_hitl' ? 'waiting_hitl' : 'running')}"></span>
        <span class="turn-live-status">${escapeHtml(headText)}</span>
        ${progress.semanticStepCount > 0 ? `<span class="count-pill">${progress.semanticStepCount} 项动态</span>` : ''}
      </div>
      <div class="turn-live-body">
        ${buildAgentSemanticFeedHtml(progress.agents)}
        <div class="live-thinking-note" id="live-ticker-box" ${thinkingNote ? '' : 'hidden'}>
          <p class="live-thinking-text" id="live-ticker-pre">${escapeHtml(thinkingNote)}</p>
        </div>
        ${techFoldHtml}
      </div>
    </section>
  `;
}

function buildBottomLiveExecutionTurnHtml(task: TaskRecord, liveMilestones: MilestoneRecord[]): string {
  return `
    <div class="msg-row assistant" id="live-execution-turn" data-item-key="__live_exec__" role="status" aria-live="polite">
      <img src="${escapeHtml(currentAvatarSrc)}" alt="${escapeHtml(currentAssistantName)}" class="msg-avatar" width="30" height="30" data-dva-avatar="1">
      <div class="msg-assistant-body">
        ${buildBottomLiveExecutionInnerHtml(task, liveMilestones)}
      </div>
    </div>
  `;
}

function buildInlineTurnArtifactChipsHtml(task: TaskRecord, targetTaskId?: string): string {
  if (task.status !== 'done') return '';
  const files = task.diffStat?.files ?? [];
  if (files.length === 0) return '';
  const compliant = isMachineDataCompliantForTask(task);
  const tid = targetTaskId || task.taskId;

  const chips = files
    .slice(0, 8)
    .map((f) => {
      const opLabel = f.status === 'added' ? '新增' : f.status === 'deleted' ? '删除' : '修改';
      if (compliant) {
        return `<span class="artifact-chip-readonly">
          <span class="file-op-tag ${escapeHtml(f.status)}">${opLabel}</span>
          <span class="artifact-chip-path">${escapeHtml(f.path)}</span>
          <span class="stat-add">+${f.additions}</span>
          ${f.deletions > 0 ? `<span class="stat-del">-${f.deletions}</span>` : ''}
        </span>`;
      }
      return `<button type="button" class="artifact-chip-btn" data-open-artifact-file="${escapeHtml(f.path)}" data-artifact-task="${escapeHtml(tid)}">
        <span class="file-op-tag ${escapeHtml(f.status)}">${opLabel}</span>
        <span class="artifact-chip-path">${escapeHtml(f.path)}</span>
        <span class="stat-add">+${f.additions}</span>
        ${f.deletions > 0 ? `<span class="stat-del">-${f.deletions}</span>` : ''}
      </button>`;
    })
    .join('');

  const noteHtml = compliant
    ? `<span class="compliance-note">源码已按合规策略留存客户端本机</span>`
    : '';
  return `<div class="turn-artifacts-bar" aria-label="本轮产出与变更文件">${chips}${noteHtml}</div>`;
}

function ensureInlineTaskDetailLoaded(taskId: string): void {
  const existing = inlineTaskDetailsCache.get(taskId);
  if (existing?.loading) return;
  if (existing && Date.now() - existing.fetchedAt < 8000) return;

  inlineTaskDetailsCache.set(taskId, {
    results: existing?.results ?? [],
    milestones: existing?.milestones ?? [],
    sessions: existing?.sessions ?? [],
    loading: true,
    fetchedAt: existing?.fetchedAt ?? 0,
  });

  const request = inlineTaskDetailsCache.get(taskId)!;
  void apiFetch(`/api/v1/tasks/${encodeURIComponent(taskId)}`)
    .then(async (r) => {
      if (!r.ok) throw new Error(`任务记录加载失败 · HTTP ${r.status}`);
      const detail = (await r.json()) as {
        task?: TaskRecord;
        results?: ThreadMessageRecord[];
        milestones: MilestoneRecord[];
        sessions: AgentSessionSummary[];
      };
      if (inlineTaskDetailsCache.get(taskId) !== request) return;
      const results = detail.results ?? [];
      const milestones = detail.milestones ?? [];
      // Keep SSE events that arrived after the server took its snapshot.
      const lastId = milestones.at(-1)?.id ?? 0;
      const resultIds = new Set(results.map((msg) => msg.messageId));
      inlineTaskDetailsCache.set(taskId, {
        results: results.concat(request.results.filter((msg) => !resultIds.has(msg.messageId))).sort((a, b) => a.createdAt - b.createdAt),
        milestones: milestones.concat(request.milestones.filter((m) => m.id > lastId)),
        sessions: detail.sessions || [],
        loading: false,
        fetchedAt: Date.now(),
      });
      const local = state.tasks.find((t) => t.taskId === taskId);
      const current = local && local.updatedAt >= (detail.task?.updatedAt ?? 0) ? local : detail.task;
      if (current && !local) state.tasks.push(current);
      if (current) {
        if (
          retryingTaskIds.has(taskId) &&
          current.status !== 'running' &&
          current.status !== 'waiting_hitl'
        ) {
          return;
        }
        patchInlineTaskCardsInPlace(current);
      }
    })
    .catch((err) => {
      if (inlineTaskDetailsCache.get(taskId) !== request) return;
      request.loading = false;
      request.fetchedAt = 0;
      if (document.querySelector(`[data-task-reports="${CSS.escape(taskId)}"]`)) {
        showBannerError(String(err), () => ensureInlineTaskDetailLoaded(taskId));
      }
    });
}

function formatElapsedDuration(startMs?: number): string {
  if (!startMs) return '';
  const sec = Math.max(1, Math.floor((Date.now() - startMs) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${s}s`;
}

function ensureLiveElapsedTicker(): void {
  const anyRunning = state.tasks.some(
    (t) => t.status === 'running' || t.status === 'waiting_hitl',
  );
  if (!anyRunning) {
    if (liveElapsedTimerId !== null) {
      window.clearInterval(liveElapsedTimerId);
      liveElapsedTimerId = null;
    }
    return;
  }
  if (liveElapsedTimerId !== null) return;
  liveElapsedTimerId = window.setInterval(() => {
    const nodes = document.querySelectorAll<HTMLElement>('[data-live-elapsed-start]');
    if (nodes.length === 0) {
      const stillRunning = state.tasks.some(
        (t) => t.status === 'running' || t.status === 'waiting_hitl',
      );
      if (!stillRunning && liveElapsedTimerId !== null) {
        window.clearInterval(liveElapsedTimerId);
        liveElapsedTimerId = null;
      }
      return;
    }
    for (const el of nodes) {
      const ts = Number(el.dataset.liveElapsedStart || '0');
      if (ts > 0) el.textContent = formatElapsedDuration(ts);
    }
  }, 1000);
}

function buildNativeResumeCommand(
  agentKind: string | undefined | null,
  nativeSessionId: string | undefined,
  cwd: string | undefined,
): { cmd: string | null; desktopHint: string } {
  const kind = (agentKind || 'codex').toLowerCase();
  const cleanId =
    nativeSessionId && !nativeSessionId.startsWith('native_') && !nativeSessionId.startsWith('agy_pending_')
      ? nativeSessionId
      : '';
  const cdPart = cwd ? `cd "${shortenHomePath(cwd)}" && ` : '';

  if (kind === 'codex') {
    return {
      cmd: cleanId ? `${cdPart}codex resume ${cleanId}` : null,
      desktopHint: '已同步写入本机 Codex 会话库，可在 Codex 桌面端对应项目或 CLI 直接查看与续接',
    };
  }
  if (kind === 'antigravity') {
    return {
      cmd: cleanId ? `${cdPart}agy --conversation ${cleanId}` : null,
      desktopHint: '已保存至本机 Antigravity 会话目录，可通过 Antigravity 或 agy CLI 续接',
    };
  }
  if (kind === 'claude') {
    return {
      cmd: cleanId ? `${cdPart}claude --resume ${cleanId}` : null,
      desktopHint: '已保存至本机 Claude Code 项目历史，可通过 CLI 直接续接',
    };
  }
  if (kind === 'workbuddy') {
    return {
      cmd: cleanId ? `${cdPart}codebuddy --resume ${cleanId}` : null,
      desktopHint: '已保存至本机 WorkBuddy 会话历史',
    };
  }
  return { cmd: null, desktopHint: '已在客户端本机执行' };
}

function buildTaskMetaAndTraceFoldHtml(
  task: TaskRecord,
  milestones: MilestoneRecord[],
  sessions: AgentSessionSummary[],
  isRunning: boolean,
): string {
  const project = state.projects.find((p) => p.projectId === task.projectId);
  const whereInfo = resolveTaskWhereAndAgent(task);
  const latestSess = sessions[sessions.length - 1] as
    | (AgentSessionSummary & { nativeSessionId?: string })
    | undefined;
  const workspacePath = latestSess?.worktreeCwd || project?.rootCwd || '';
  const nativeId = latestSess?.nativeSessionId || '';
  const resumeInfo = buildNativeResumeCommand(
    latestSess?.agentKind || task.assignedAgent,
    nativeId,
    workspacePath,
  );

  const progress = buildSemanticTaskProgress(task, milestones, sessions);
  const tech = renderTechnicalLogItemsHtml(progress, isRunning, task.status === 'failed');
  const durText = !isRunning && tech.durationSec > 0 ? ` · ${tech.durationSec}s` : '';
  const countText = tech.count > 0 ? ` · ${tech.count} 条` : '';
  const foldTitle = `查看执行日志与技术细节${countText}${durText}`;

  const promptRow = task.prompt?.trim()
    ? `<div class="task-detail-row">
         <span class="task-detail-key">任务指令</span>
         <span class="task-detail-val is-prompt">${escapeHtml(task.prompt.trim())}</span>
       </div>`
    : '';
  const envRow = `<div class="task-detail-row">
    <span class="task-detail-key">执行环境</span>
    <span class="task-detail-val">${escapeHtml(
      [whereInfo.machineName, whereInfo.projectName, whereInfo.agentLabel].filter(Boolean).join(' · '),
    )}${workspacePath ? ` · <code class="task-detail-code">${escapeHtml(shortenHomePath(workspacePath))}</code>` : ''}</span>
  </div>`;
  const sessionRow = `<div class="task-detail-row">
    <span class="task-detail-key">本机会话</span>
    <span class="task-detail-val">
      <span>${escapeHtml(resumeInfo.desktopHint)}</span>
      ${
        resumeInfo.cmd
          ? ` <button type="button" class="btn-ghost btn-xs" data-copy-resume-cmd="${escapeHtml(resumeInfo.cmd)}">复制续接命令</button>`
          : ''
      }
    </span>
  </div>`;

  const traceOpen = inlineTraceOpenOverrides.get(task.taskId) ?? false;

  return `
    <details class="turn-trace-fold" data-inline-trace-fold="${escapeHtml(task.taskId)}" ${traceOpen ? 'open' : ''}>
      <summary>
        <span>${escapeHtml(foldTitle)}</span>
      </summary>
      <div class="task-detail-box">
        ${promptRow}
        ${envRow}
        ${sessionRow}
      </div>
      ${tech.html ? `<ol class="tl-track tl-track-tech">${tech.html}</ol>` : ''}
    </details>
  `;
}

function currentTaskProgress(task: TaskRecord): SemanticTaskProgress {
  const detail = inlineTaskDetailsCache.get(task.taskId);
  const milestones = detail?.milestones ?? [];
  return buildSemanticTaskProgress(task, currentTurnMilestones(task.status, milestones), detail?.sessions);
}

function taskReports(task: TaskRecord): Map<string, TaskReport[]> {
  const detail = inlineTaskDetailsCache.get(task.taskId);
  const links = activeMessages.filter((msg) => msg.role === 'assistant' && msg.meta?.taskId === task.taskId);
  return buildTaskReports(task, links, detail?.results ?? [], detail?.milestones ?? []);
}

function reportHtml(reports: TaskReport[] = []): string {
  return reports.map((report) => {
    const key = `report:${report.key}`;
    const points = report.points.map((text) => `<li>${escapeHtml(text)}</li>`).join('');
    return `<details class="task-report" data-inline-trace-fold="${escapeHtml(key)}" ${inlineTraceOpenOverrides.get(key) ? 'open' : ''}>
      <summary><span class="report-label">${escapeHtml(report.label)}</span><span>${escapeHtml(report.preview)}</span></summary>
      <div class="report-body">${points ? `<ul>${points}</ul>` : ''}${renderMarkdown(report.markdown)}</div>
    </details>`;
  }).join('');
}

function patchTaskReports(task: TaskRecord): void {
  const slots = document.querySelectorAll<HTMLElement>(`[data-task-reports="${CSS.escape(task.taskId)}"]`);
  if (!slots.length) return;
  const groups = taskReports(task);
  for (const slot of slots) {
    const reports = groups.get(slot.dataset.reportLink!);
    const signature = fastSig(JSON.stringify(reports ?? []));
    if (slot.dataset.reportSig === signature) continue;
    slot.dataset.reportSig = signature;
    slot.innerHTML = reportHtml(reports);
  }
}

function taskPreviewHtml(task: TaskRecord): string {
  if (task.status === 'done' && task.finalSummaryMd) return '';
  return currentTaskProgress(task).agents.map((agent) => {
    const done = agent.completed.slice(-2).join('、');
    const scope = agent.roleLabel && !agent.headline.includes(agent.roleLabel) ? agent.roleLabel : '';
    return `<span class="task-preview-row"><strong>${escapeHtml(agent.agentLabel)}</strong> ${escapeHtml(
      [scope, agent.headline].filter(Boolean).join(' · '),
    )}${done ? `<span class="task-preview-done">已完成 · ${escapeHtml(done)}</span>` : ''}</span>`;
  }).join('');
}

function buildInlineTaskBodyHtml(task: TaskRecord | undefined, taskId: string): string {
  if (!task) {
    return `<div class="muted-text" style="margin:0">正在同步任务状态…</div>`;
  }
  const compliant = isMachineDataCompliantForTask(task);
  const detail = inlineTaskDetailsCache.get(taskId);
  const milestones = detail?.milestones ?? [];
  const sessions = detail?.sessions ?? [];
  const project = state.projects.find((p) => p.projectId === task.projectId);
  const hasWorktree =
    Boolean(task.collaborative) ||
    task.mode === 'dag_root' ||
    sessions.some(
      (s) =>
        project &&
        s.worktreeCwd &&
        s.worktreeCwd.includes('/worktrees/') &&
        s.worktreeCwd !== project.rootCwd,
    );

  const pendingHitls = state.pendingInteractions.filter((i) => i.taskId === taskId);
  const hitlHtml = pendingHitls
    .map((h) => {
      const summary = String(h.payload.command || h.payload.summary || h.kind);
      return `<div class="inline-card">
        <span>待确认：<code>${escapeHtml(summary.slice(0, 120))}</code></span>
        <div class="row-actions">
          <button type="button" class="btn-secondary btn-xs" data-quick-hitl-deny="${escapeHtml(h.interactionId)}">驳回</button>
          <button type="button" class="btn-primary btn-xs" data-quick-hitl-allow="${escapeHtml(h.interactionId)}">批准</button>
          ${!compliant ? `<button type="button" class="btn-ghost btn-xs" data-open-hitl="${escapeHtml(h.interactionId)}">详情</button>` : ''}
        </div>
      </div>`;
    })
    .join('');

  const isRunning = task.status === 'running' || task.status === 'waiting_hitl';
  let stepsHtml = '';
  if (isRunning) {
    ensureLiveElapsedTicker();
    const activeTurnMilestones = currentTurnMilestones(task.status, milestones);
    const liveProgress = buildSemanticTaskProgress(task, activeTurnMilestones, sessions);
    const thinkingNote = cleanLiveThinkingSnippet(liveTaskActivity.get(taskId)?.text || '');
    const startTs =
      activeTurnMilestones[0]?.createdAt ||
      (milestones.length > activeTurnMilestones.length ? task.updatedAt : task.createdAt) ||
      task.updatedAt ||
      Date.now();
    const liveHeadLabel =
      task.status === 'waiting_hitl'
        ? '等待你确认操作'
        : liveProgress.agents.length > 1
          ? liveProgress.headline
          : task.title;
    stepsHtml = `
      <div class="turn-live-head is-inline">
        <span class="status-dot ${escapeHtml(task.status)}"></span>
        <span class="turn-live-status">${escapeHtml(liveHeadLabel)}</span>
        <span class="elapsed-pill" data-live-elapsed-start="${startTs}">${escapeHtml(
          formatElapsedDuration(startTs),
        )}</span>
      </div>
      ${buildAgentSemanticFeedHtml(liveProgress.agents)}
      <div class="live-thinking-note" data-inline-ticker-wrap="${escapeHtml(taskId)}" ${thinkingNote ? '' : 'hidden'}>
        <p class="live-thinking-text" data-inline-ticker="${escapeHtml(taskId)}">${escapeHtml(thinkingNote)}</p>
      </div>
      ${buildTaskMetaAndTraceFoldHtml(task, milestones, sessions, true)}
    `;
  } else {
    const doneProgress = currentTaskProgress(task);

    stepsHtml = `
      ${buildAgentSemanticFeedHtml(doneProgress.agents, { compact: true })}
      ${buildTaskMetaAndTraceFoldHtml(task, milestones, sessions, false)}
    `;
  }

  let summaryHtml = '';
  if (!isRunning && task.finalSummaryMd?.trim()) {
    const diag =
      task.status === 'failed'
        ? parseDiagnosticError(task.finalSummaryMd, { kind: 'result', status: 'failed' })
        : null;
    if (diag) {
      summaryHtml = `<div class="diagnostic-error-card">
        <div class="diag-header">
          <span class="diag-title">${escapeHtml(diag.title)}</span>
          ${diag.codeBadge ? `<span class="diag-code-badge">${escapeHtml(diag.codeBadge)}</span>` : ''}
        </div>
        <p class="diag-message">${escapeHtml(diag.message)}</p>
      </div>`;
    }
  } else if (task.status === 'parked') {
    summaryHtml = `<div class="muted-text" style="margin:0">任务已手动终止，可点击下方「重新执行」或「继续交代」恢复处理</div>`;
  } else if (task.status === 'queued_offline') {
    summaryHtml = `<div class="muted-text" style="margin:0">目标客户端离线，上线后自动补发执行</div>`;
  }

  const artifactsHtml = buildInlineTurnArtifactChipsHtml(task, taskId);
  const filesCount = task.diffStat?.filesChanged ?? 0;

  const actions: string[] = [
    `<button type="button" class="toolbar-btn" data-reply-task="${escapeHtml(taskId)}">继续交代</button>`,
  ];
  if (!compliant && !isRunning && filesCount > 0) {
    actions.push(
      `<button type="button" class="toolbar-btn" data-review-task="${escapeHtml(taskId)}">查看变更</button>`,
    );
  }
  if (!isRunning && task.status === 'done' && hasWorktree && filesCount > 0) {
    actions.push(
      `<button type="button" class="toolbar-btn primary-tint" data-merge-task="${escapeHtml(taskId)}">合并分支</button>`,
    );
  }
  if (isRunning) {
    actions.push(
      `<button type="button" class="toolbar-btn danger-tint" data-stop-task="${escapeHtml(taskId)}">终止</button>`,
    );
  }
  if (task.status === 'failed' || task.status === 'parked') {
    actions.push(
      `<button type="button" class="toolbar-btn primary-tint" data-retry-task="${escapeHtml(taskId)}">重新执行</button>`,
    );
  }

  return `
    ${hitlHtml}
    ${stepsHtml}
    ${summaryHtml}
    ${artifactsHtml}
    <div class="inline-task-actions">${actions.join('')}</div>
  `;
}

function buildInlineTaskFoldHtml(linkedTaskId: string): string {
  const t = state.tasks.find((item) => item.taskId === linkedTaskId);
  const tStatus = t?.status || 'running';
  const compliant = isMachineDataCompliantForTask(t);
  const whereInfo = t ? resolveTaskWhereAndAgent(t) : null;
  const metaText = [whereInfo?.machineName, whereInfo?.projectName, tStatus === 'done' ? whereInfo?.agentLabel : '', statusLabel(tStatus)]
    .filter(Boolean)
    .join(' · ');

  const defaultOpen =
    tStatus === 'running' || tStatus === 'waiting_hitl' || tStatus === 'failed';
  const isOpen = inlineTaskOpenOverrides.has(linkedTaskId)
    ? inlineTaskOpenOverrides.get(linkedTaskId)!
    : defaultOpen;

  ensureInlineTaskDetailLoaded(linkedTaskId);

  return `
    <details
      class="inline-task-fold is-${escapeHtml(tStatus)}"
      data-inline-task-card="${escapeHtml(linkedTaskId)}"
      ${isOpen ? 'open' : ''}
    >
      <summary class="inline-task-summary">
        <span class="status-dot ${escapeHtml(tStatus)}" data-inline-task-dot="1"></span>
        <span class="inline-task-title" data-inline-task-title="1">${escapeHtml(t?.title || linkedTaskId)}</span>
        ${compliant ? `<span class="compliance-mini-tag">合规</span>` : ''}
        <span class="inline-task-meta" data-inline-task-meta="1">${escapeHtml(metaText)}</span>
        <span class="task-preview" data-task-preview>${t ? taskPreviewHtml(t) : ''}</span>
      </summary>
      <div class="inline-task-body" data-inline-task-body="${escapeHtml(linkedTaskId)}">
        ${buildInlineTaskBodyHtml(t, linkedTaskId)}
      </div>
    </details>
  `;
}

function updateLiveTickerInPlace(taskId: string): void {
  const entry = liveTaskActivity.get(taskId);
  const thinkingNote = cleanLiveThinkingSnippet(entry?.text || '');
  if (thinkingNote) {
    for (const wrap of document.querySelectorAll<HTMLElement>(
      `[data-inline-ticker-wrap="${CSS.escape(taskId)}"]`,
    )) {
      wrap.hidden = false;
    }
    for (const inlinePre of document.querySelectorAll<HTMLElement>(
      `[data-inline-ticker="${CSS.escape(taskId)}"]`,
    )) {
      inlinePre.textContent = thinkingNote;
    }
  }
  if (activeThreadId !== taskId) return;
  const box = document.getElementById('live-ticker-box');
  const pre = document.getElementById('live-ticker-pre');
  if (pre && thinkingNote) {
    if (box) box.hidden = false;
    pre.textContent = thinkingNote;
  }
}

async function triggerTaskRetry(taskId: string, clickedBtn?: HTMLButtonElement | null): Promise<void> {
  if (retryingTaskIds.has(taskId)) return;
  retryingTaskIds.add(taskId);
  clearBannerError();
  closeInspectorPane(false);

  if (clickedBtn) {
    clickedBtn.disabled = true;
    clickedBtn.textContent = '启动中…';
  }

  // 0ms optimistic inline card transition (never hijacks main chat composer #btn-send)
  const targetTask = state.tasks.find((t) => t.taskId === taskId);
  const nowTs = Date.now();
  liveTaskActivity.delete(taskId);
  inlineTaskOpenOverrides.set(taskId, true);
  if (targetTask) {
    targetTask.status = 'running';
    targetTask.finalSummaryMd = null;
    targetTask.diffStat = null;
    targetTask.updatedAt = nowTs;
    patchInlineTaskCardsInPlace(targetTask);
    renderSidebar();
  }
  if (isTaskThread()) {
    renderStageHeader();
    renderMessages({ forceScrollBottom: true });
  }

  const abortCtrl = new AbortController();
  const timeoutTimer = window.setTimeout(() => abortCtrl.abort(), 14_000);
  try {
    const res = await apiFetch(`/api/v1/tasks/${encodeURIComponent(taskId)}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: abortCtrl.signal,
      body: JSON.stringify({}),
    });
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { error?: string };
      const errMsg = errBody.error || `重新执行请求失败 · HTTP ${res.status}`;
      if (targetTask) {
        targetTask.status = 'failed';
        targetTask.finalSummaryMd = `重新执行失败：${errMsg}`;
        patchInlineTaskCardsInPlace(targetTask);
        renderSidebar();
      }
      showBannerError(errMsg, () => {
        void triggerTaskRetry(taskId);
      });
    } else {
      const okBody = (await res.json().catch(() => ({}))) as { task?: TaskRecord };
      if (okBody.task) {
        const idx = state.tasks.findIndex((t) => t.taskId === taskId);
        if (idx !== -1) state.tasks[idx] = okBody.task;
        patchInlineTaskCardsInPlace(okBody.task);
        renderSidebar();
      }
      const cached = inlineTaskDetailsCache.get(taskId);
      if (cached) cached.fetchedAt = 0;
      ensureInlineTaskDetailLoaded(taskId);
    }
  } catch (err) {
    const isTimeout = err instanceof DOMException && err.name === 'AbortError';
    const errMsg = isTimeout
      ? '唤醒客户端超时，请确认目标设备网络连接正常后重试'
      : `网络请求异常：${err instanceof Error ? err.message : String(err)}`;
    if (targetTask) {
      targetTask.status = 'failed';
      targetTask.finalSummaryMd = `重新执行失败：${errMsg}`;
      patchInlineTaskCardsInPlace(targetTask);
      renderSidebar();
    }
    showBannerError(errMsg, () => {
      void triggerTaskRetry(taskId);
    });
  } finally {
    window.clearTimeout(timeoutTimer);
    retryingTaskIds.delete(taskId);
    if (isTaskThread()) {
      await refreshAll();
    }
  }
}

function fastSig(str: string): string {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${str.length}_${(h >>> 0).toString(36)}`;
}

function reconcileKeyedChildren(
  container: HTMLElement,
  desired: Array<{ key: string; html: string }>,
): void {
  const existingByKey = new Map<string, HTMLElement>();
  for (const child of Array.from(container.children) as HTMLElement[]) {
    const k = child.dataset.itemKey;
    if (k) existingByKey.set(k, child);
  }

  // If container holds non-keyed skeleton/placeholder, clear once cleanly
  if (existingByKey.size === 0 && container.children.length > 0) {
    container.innerHTML = '';
  }

  const desiredKeys = new Set(desired.map((d) => d.key));
  for (const [k, node] of existingByKey.entries()) {
    if (!desiredKeys.has(k)) {
      if (k === '__live_stream__' || k === '__optimistic_user__') continue;
      node.remove();
      existingByKey.delete(k);
    }
  }

  let cursor: ChildNode | null = container.firstChild;
  for (let i = 0; i < desired.length; i++) {
    const item = desired[i]!;
    const isTailTurnItem = i >= desired.length - 2;
    const sig = fastSig(item.html);
    let node = existingByKey.get(item.key);

    if (!node && isTailTurnItem && item.key.startsWith('msg_')) {
      const tpl = document.createElement('template');
      tpl.innerHTML = item.html.trim();
      const fresh = tpl.content.firstElementChild as HTMLElement | null;
      if (fresh && fresh.classList.contains('user') && existingByKey.has('__optimistic_user__')) {
        const optUserNode = existingByKey.get('__optimistic_user__')!;
        optUserNode.className = fresh.className;
        optUserNode.dataset.itemKey = item.key;
        optUserNode.dataset.itemSig = sig;
        optUserNode.innerHTML = fresh.innerHTML;
        existingByKey.delete('__optimistic_user__');
        existingByKey.set(item.key, optUserNode);
        node = optUserNode;
      } else if (
        fresh &&
        fresh.classList.contains('assistant') &&
        existingByKey.has('__live_stream__')
      ) {
        const liveNode = existingByKey.get('__live_stream__')!;
        liveNode.removeAttribute('id');
        liveNode.removeAttribute('role');
        liveNode.removeAttribute('aria-live');
        liveNode.className = fresh.className;
        liveNode.dataset.itemKey = item.key;
        liveNode.dataset.itemSig = sig;
        const liveBody = liveNode.querySelector('.msg-assistant-body');
        const freshBody = fresh.querySelector('.msg-assistant-body');
        if (liveBody && freshBody) {
          liveBody.innerHTML = freshBody.innerHTML;
        }
        existingByKey.delete('__live_stream__');
        existingByKey.set(item.key, liveNode);
        node = liveNode;
      }
    }

    if (node) {
      if (node.dataset.itemSig !== sig && item.key !== '__live_stream__') {
        const tpl = document.createElement('template');
        tpl.innerHTML = item.html.trim();
        const fresh = tpl.content.firstElementChild as HTMLElement | null;
        if (fresh) {
          fresh.dataset.itemKey = item.key;
          fresh.dataset.itemSig = sig;
          const nextSiblingAfterOld = node.nextSibling;
          node.replaceWith(fresh);
          if (cursor === node) {
            cursor = fresh;
          } else if (cursor && cursor.parentNode !== container) {
            cursor =
              nextSiblingAfterOld && nextSiblingAfterOld.parentNode === container
                ? nextSiblingAfterOld
                : null;
          }
          node = fresh;
          existingByKey.set(item.key, fresh);
        }
      }
    } else {
      const tpl = document.createElement('template');
      tpl.innerHTML = item.html.trim();
      const fresh = tpl.content.firstElementChild as HTMLElement | null;
      if (!fresh) continue;
      fresh.dataset.itemKey = item.key;
      fresh.dataset.itemSig = sig;
      node = fresh;
    }

    if (cursor && cursor.parentNode !== container) {
      cursor = null;
    }
    if (node !== cursor) {
      container.insertBefore(node, cursor);
    } else {
      cursor = cursor.nextSibling;
    }
  }

  // Remove leftover __live_stream__ or __optimistic_user__ if not morphed
  for (const tempKey of ['__live_stream__', '__optimistic_user__']) {
    const leftover = existingByKey.get(tempKey);
    if (leftover && !desiredKeys.has(tempKey)) {
      leftover.remove();
    }
  }
}

function renderMessages(opts: { forceScrollBottom?: boolean } = {}): void {
  const welcome = document.getElementById('welcome-hero')!;
  const list = document.getElementById('messages-list')!;
  const scroller = document.getElementById('chat-scroll')!;
  const wasNearBottom =
    opts.forceScrollBottom ||
    scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;
  const taskMode = isTaskThread();
  const currentTask = taskMode ? state.tasks.find((t) => t.taskId === activeThreadId) : undefined;

  const activeStream = getActiveStreamForThread(activeThreadId);

  const isBlankConversation =
    !taskMode &&
    !threadLoadingSkeleton &&
    activeMessages.length === 0 &&
    !activeStream;
  welcome.hidden = !isBlankConversation;

  if (threadLoadingSkeleton) {
    list.innerHTML = `<div class="thread-skeleton" aria-busy="true"><div class="skeleton-bar"></div><div class="skeleton-bar"></div></div>`;
    return;
  }

  const keyedItems: Array<{ key: string; html: string }> = [];

  if (taskMode && activeChildTasks.length > 0) {
    const contractHtml = buildSharedContractFoldHtml(currentTask);
    if (contractHtml) {
      keyedItems.push({ key: 'shared_contract', html: contractHtml });
    }
  }

  // Partition task milestones chronologically across completed turns vs current live turn
  let milestoneCursor = 0;
  const consumeMilestonesUpTo = (cutoffTs: number): MilestoneRecord[] => {
    const slice: MilestoneRecord[] = [];
    while (milestoneCursor < activeTaskMilestones.length) {
      const candidate = activeTaskMilestones[milestoneCursor]!;
      const ts = candidate.createdAt ?? 0;
      if (ts <= cutoffTs + 1500) {
        slice.push(candidate);
        milestoneCursor++;
      } else {
        break;
      }
    }
    return slice;
  };

  // Find index of the latest terminal result message so inline artifact chips & active retry button bind ONLY to the latest turn
  let latestResultMsgIdx = -1;
  for (let i = activeMessages.length - 1; i >= 0; i--) {
    const m = activeMessages[i]!;
    if (
      m.role === 'assistant' &&
      (m.meta?.kind === 'result' || m.meta?.kind === 'error' || parseDiagnosticError(m.contentMd, m.meta))
    ) {
      latestResultMsgIdx = i;
      break;
    }
  }

  const isTaskActivelyRunning = Boolean(
    taskMode &&
      currentTask &&
      (currentTask.status === 'running' || currentTask.status === 'waiting_hitl'),
  );

  // Locate the latest message referencing each taskId so follow-up turns render the single active inline task fold at the latest turn
  const lastMsgIdxForTask = new Map<string, number>();
  if (!taskMode) {
    for (let i = 0; i < activeMessages.length; i++) {
      const tid =
        typeof activeMessages[i]?.meta?.taskId === 'string'
          ? String(activeMessages[i]!.meta!.taskId)
          : '';
      if (tid) lastMsgIdxForTask.set(tid, i);
    }
  }

  const reportsByTask = new Map<string, Map<string, TaskReport[]>>();
  for (let idx = 0; idx < activeMessages.length; idx++) {
    const msg = activeMessages[idx]!;
    const msgKey = `msg_${msg.messageId || idx}`;
    if (msg.role === 'user') {
      const msgAttachments = extractMessageAttachments(msg.meta);
      const attHtml = buildMessageAttachmentsHtml(msgAttachments);
      const localClip = userVoiceClips.get(msg.messageId);
      const metaAudioBase64 =
        typeof msg.meta?.audioBase64 === 'string' && msg.meta.audioBase64
          ? String(msg.meta.audioBase64)
          : '';
      const metaDurationMs =
        typeof msg.meta?.voiceDurationMs === 'number' && msg.meta.voiceDurationMs > 0
          ? Number(msg.meta.voiceDurationMs)
          : 0;
      const isVoiceMeta =
        msg.meta?.inputModality === 'audio' || metaDurationMs > 0 || Boolean(metaAudioBase64);

      if (!localClip && metaAudioBase64) {
        userVoiceClips.set(msg.messageId, {
          audioBase64: metaAudioBase64,
          mimeType: String(msg.meta?.voiceMimeType || 'audio/webm'),
          durationMs: metaDurationMs || 1500,
        });
      }

      const resolvedClip = userVoiceClips.get(msg.messageId);
      if (resolvedClip || isVoiceMeta) {
        keyedItems.push({
          key: msgKey,
          html: buildUserVoiceRowHtml(msgKey, {
            clipId: resolvedClip ? msg.messageId : null,
            durationMs: resolvedClip?.durationMs || metaDurationMs || 1500,
            transcript: msg.contentMd,
            attHtml,
          }),
        });
      } else {
        const textHtml = msg.contentMd ? `<div>${escapeHtml(msg.contentMd)}</div>` : '';
        keyedItems.push({
          key: msgKey,
          html: `
            <div class="msg-row user" data-item-key="${escapeHtml(msgKey)}">
              <div class="msg-user-bubble">${attHtml}${textHtml}</div>
            </div>
          `,
        });
      }
      continue;
    }

    // Skip transient "已安排 / 正在重新启动…" receipt bubbles once a subsequent result or live execution card supersedes them
    const isTransientAck =
      taskMode &&
      (msg.meta?.kind === 'dispatched' ||
        msg.meta?.kind === 'retry_ack' ||
        msg.meta?.kind === 'followup_ack');
    if (isTransientAck) {
      const hasLaterMessages = idx < activeMessages.length - 1;
      if (hasLaterMessages || isTaskActivelyRunning) {
        continue;
      }
    }

    const isLatestTerminalTurn = idx === latestResultMsgIdx && !isTaskActivelyRunning;
    const isTurnResultOrErr =
      taskMode &&
      (msg.meta?.kind === 'result' ||
        msg.meta?.kind === 'error' ||
        Boolean(parseDiagnosticError(msg.contentMd, msg.meta)));
    const turnMilestones = isTurnResultOrErr ? consumeMilestonesUpTo(msg.createdAt) : [];

    let thinkingBlock = '';
    if (typeof msg.meta?.thinking === 'string' && msg.meta.thinking.trim()) {
      thinkingBlock = `
        <details class="steps-fold">
          <summary>思考过程</summary>
          <p class="thinking-text-box">${escapeHtml(msg.meta.thinking)}</p>
        </details>
      `;
    }

    const diagErr = parseDiagnosticError(msg.contentMd, msg.meta);
    if (diagErr) {
      const traceFold = buildCollapsedTurnTraceHtml(
        turnMilestones,
        true,
        currentTask,
        activeTaskSessions,
      );
      const isActiveFailure =
        isLatestTerminalTurn && (!currentTask || currentTask.status === 'failed' || currentTask.status === 'parked');
      const retryTargetId = isActiveFailure
        ? (typeof msg.meta?.taskId === 'string' && msg.meta.taskId) || (taskMode ? activeThreadId : '')
        : '';

      keyedItems.push({
        key: msgKey,
        html: `
          <div class="msg-row assistant" data-item-key="${escapeHtml(msgKey)}">
            <img src="${escapeHtml(currentAvatarSrc)}" alt="${escapeHtml(currentAssistantName)}" class="msg-avatar" width="30" height="30" data-dva-avatar="1">
            <div class="msg-assistant-body">
              ${traceFold}
              ${thinkingBlock}
              <div class="diagnostic-error-card ${isActiveFailure ? '' : 'is-historical'}">
                <div class="diag-header">
                  <span class="diag-title">${escapeHtml(diagErr.title)}${isActiveFailure ? '' : ' · 已重试'}</span>
                  ${diagErr.codeBadge ? `<span class="diag-code-badge">${escapeHtml(diagErr.codeBadge)}</span>` : ''}
                  ${
                    retryTargetId
                      ? `<button type="button" class="toolbar-btn primary-tint push-end" data-retry-task="${escapeHtml(retryTargetId)}">重新执行</button>`
                      : ''
                  }
                </div>
                <p class="diag-message">${escapeHtml(diagErr.message)}</p>
                ${
                  diagErr.rawDetail
                    ? `<details class="diag-raw-fold">
                         <summary>查看原始诊断日志</summary>
                         <pre class="diag-raw-pre">${escapeHtml(diagErr.rawDetail)}</pre>
                       </details>`
                    : ''
                }
              </div>
            </div>
          </div>
        `,
      });
      continue;
    }

    const traceFold = buildCollapsedTurnTraceHtml(
      turnMilestones,
      false,
      currentTask,
      activeTaskSessions,
    );
    const turnArtifactsHtml =
      taskMode && currentTask && isLatestTerminalTurn
        ? buildInlineTurnArtifactChipsHtml(currentTask)
        : '';

    let extraCard = msg.meta?.kind === 'auth_session' && typeof msg.meta.authId === 'string'
      ? `<dva-auth class="inline-card" data-status="${escapeHtml(String(msg.meta.authStatus || ''))}" data-id="${escapeHtml(msg.meta.authId)}"></dva-auth>` : '';
    const linkedTaskId = typeof msg.meta?.taskId === 'string' ? msg.meta.taskId : '';
    if (!taskMode && linkedTaskId) {
      const task = state.tasks.find((item) => item.taskId === linkedTaskId);
      if (task && !reportsByTask.has(linkedTaskId)) reportsByTask.set(linkedTaskId, taskReports(task));
      const reports = reportsByTask.get(linkedTaskId)?.get(msg.messageId);
      const card = lastMsgIdxForTask.get(linkedTaskId) === idx ? buildInlineTaskFoldHtml(linkedTaskId) : '';
      extraCard = `<div class="task-reports" data-task-reports="${escapeHtml(linkedTaskId)}"
        data-report-link="${escapeHtml(msg.messageId)}" data-report-sig="${fastSig(JSON.stringify(reports ?? []))}">${reportHtml(reports)}</div>${card}`;
    }

    const hitlId = typeof msg.meta?.interactionId === 'string' ? msg.meta.interactionId : '';
    if (hitlId) {
      const pending = state.pendingInteractions.find((i) => i.interactionId === hitlId);
      if (pending) {
        extraCard = `
          <div class="inline-card">
            <span>待确认：<code>${escapeHtml(String(pending.payload.command || pending.payload.summary || pending.kind))}</code></span>
            <button type="button" class="btn-primary" data-open-hitl="${escapeHtml(hitlId)}">审阅</button>
          </div>
        `;
      }
    }

    const voiceActionHtml =
      msg.messageId && msg.contentMd.trim()
        ? buildAssistantVoiceActionHtml(msg.messageId)
        : '';

    keyedItems.push({
      key: msgKey,
      html: `
        <div class="msg-row assistant" data-item-key="${escapeHtml(msgKey)}">
          <img src="${escapeHtml(currentAvatarSrc)}" alt="${escapeHtml(currentAssistantName)}" class="msg-avatar" width="30" height="30" data-dva-avatar="1">
          <div class="msg-assistant-body">
            ${traceFold}
            ${thinkingBlock}
            ${renderMarkdown(msg.contentMd)}
            ${turnArtifactsHtml}
            ${extraCard}
            ${voiceActionHtml}
          </div>
        </div>
      `,
    });
  }

  if (activeStream && (activeStream.optimisticUserText || activeStream.optimisticUserAttachments.length > 0)) {
    const optText = activeStream.optimisticUserText;
    const optAtts = activeStream.optimisticUserAttachments;
    const alreadyPersisted = activeMessages.some((m) => {
      if (m.role !== 'user') return false;
      if (optText && m.contentMd === optText) return true;
      if (!optText && optAtts.length > 0) {
        const atts = extractMessageAttachments(m.meta);
        return atts.some((a) => a.attachmentId === optAtts[0]?.attachmentId);
      }
      return false;
    });
    if (!alreadyPersisted) {
      const attHtml = buildMessageAttachmentsHtml(optAtts);
      const textHtml = optText ? `<div>${escapeHtml(optText)}</div>` : '';
      keyedItems.push({
        key: '__optimistic_user__',
        html: `
          <div class="msg-row user" data-item-key="__optimistic_user__">
            <div class="msg-user-bubble">${attHtml}${textHtml}</div>
          </div>
        `,
      });
    }
  }

  // ALWAYS render the active turn's Live Execution Card at the VERY BOTTOM of the stream (Codex / Claude Code UX)
  if (isTaskActivelyRunning && currentTask) {
    const remainingLiveMilestones = activeTaskMilestones.slice(milestoneCursor);
    keyedItems.push({
      key: '__live_exec__',
      html: buildBottomLiveExecutionTurnHtml(currentTask, remainingLiveMilestones),
    });
  } else if (activeStream) {
    const liveStreamHtml = buildLiveStreamHtml();
    if (liveStreamHtml) {
      keyedItems.push({
        key: '__live_stream__',
        html: liveStreamHtml,
      });
    }
  }

  reconcileKeyedChildren(list, keyedItems);
  if (wasNearBottom) {
    scroller.scrollTop = scroller.scrollHeight;
  }
}

function patchInlineTaskCardsInPlace(task: TaskRecord): void {
  patchTaskReports(task);
  const cards = document.querySelectorAll<HTMLDetailsElement>(
    `details[data-inline-task-card="${CSS.escape(task.taskId)}"]`,
  );
  if (cards.length === 0) return;
  const whereInfo = resolveTaskWhereAndAgent(task);
  const metaText = [whereInfo.machineName, whereInfo.projectName, task.status === 'done' ? whereInfo.agentLabel : '', statusLabel(task.status)]
    .filter(Boolean)
    .join(' · ');

  // Only auto-expand if a brand-new HITL approval requires user action; otherwise strictly respect user's manual fold/unfold choice
  if (task.status === 'waiting_hitl' && !surfacedHitlTaskIds.has(task.taskId)) {
    surfacedHitlTaskIds.add(task.taskId);
    inlineTaskOpenOverrides.set(task.taskId, true);
  } else if (task.status !== 'waiting_hitl') {
    surfacedHitlTaskIds.delete(task.taskId);
  }

  const defaultOpen =
    task.status === 'running' || task.status === 'waiting_hitl' || task.status === 'failed';
  const desiredOpen = inlineTaskOpenOverrides.has(task.taskId)
    ? inlineTaskOpenOverrides.get(task.taskId)!
    : defaultOpen;

  for (const card of cards) {
    card.className = `inline-task-fold is-${task.status}`;
    if (card.open !== desiredOpen) {
      card.open = desiredOpen;
    }
    const dot = card.querySelector<HTMLElement>('[data-inline-task-dot]');
    if (dot) dot.className = `status-dot ${task.status}`;
    const titleEl = card.querySelector<HTMLElement>('[data-inline-task-title]');
    if (titleEl) titleEl.textContent = task.title;
    const metaEl = card.querySelector<HTMLElement>('[data-inline-task-meta]');
    if (metaEl) metaEl.textContent = metaText;
    const preview = card.querySelector<HTMLElement>('[data-task-preview]');
    if (preview) preview.innerHTML = taskPreviewHtml(task);
    const bodyEl = card.querySelector<HTMLElement>('[data-inline-task-body]');
    if (bodyEl) {
      bodyEl.innerHTML = buildInlineTaskBodyHtml(task, task.taskId);
    }
    const parentRow = card.closest<HTMLElement>('.msg-row[data-item-key]');
    if (parentRow) {
      parentRow.dataset.itemSig = fastSig(parentRow.outerHTML);
    }
  }
}

function patchBottomLiveExecutionInPlace(): void {
  if (!isTaskThread()) return;
  const currentTask = state.tasks.find((t) => t.taskId === activeThreadId);
  if (!currentTask || (currentTask.status !== 'running' && currentTask.status !== 'waiting_hitl')) {
    return;
  }
  const existingNode = document.getElementById('live-execution-turn');
  if (!existingNode) {
    renderMessages();
    return;
  }
  let latestResultTs = 0;
  for (let i = activeMessages.length - 1; i >= 0; i--) {
    const m = activeMessages[i]!;
    if (m.role === 'assistant' && (m.meta?.kind === 'result' || m.meta?.kind === 'error')) {
      latestResultTs = m.createdAt;
      break;
    }
  }
  const liveMilestones = activeTaskMilestones.filter((m) => (m.createdAt ?? 0) > latestResultTs + 1500);
  const scroller = document.getElementById('chat-scroll')!;
  const wasNearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;
  const bodyEl = existingNode.querySelector('.msg-assistant-body');
  if (bodyEl) {
    bodyEl.innerHTML = buildBottomLiveExecutionInnerHtml(currentTask, liveMilestones);
    if (wasNearBottom) {
      scroller.scrollTop = scroller.scrollHeight;
    }
  }
}

// ============================================================================
// Diff / HITL / Merge & Settings Modal Logic
// ============================================================================

function buildSideBySideDiffHtml(unifiedDiff: string): string {
  if (!unifiedDiff.trim()) {
    return `<div class="mini-item">当前无未提交或未合并的 Unified Diff 内容。</div>`;
  }
  const lines = unifiedDiff.split(/\r?\n/);
  let oldLine = 1;
  let newLine = 1;
  let currentFile = 'patch';
  const rowsHtml: string[] = [];

  for (const line of lines) {
    if (
      line.startsWith('diff --git ') ||
      line.startsWith('new file mode ') ||
      line.startsWith('deleted file mode ') ||
      line.startsWith('index ')
    ) {
      continue;
    }
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim();
      continue;
    }
    if (line.startsWith('--- ')) continue;
    if (line.startsWith('@@')) {
      const m = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)/);
      if (m) {
        oldLine = Number(m[1]);
        newLine = Number(m[2]);
      }
      rowsHtml.push(
        `<div class="diff-row"><div class="diff-cell diff-num">@@</div><div class="diff-cell">${escapeHtml(line)}</div><div class="diff-cell diff-num">@@</div><div class="diff-cell">${escapeHtml(currentFile)}</div></div>`,
      );
      continue;
    }
    if (line.startsWith('-')) {
      const ln = oldLine++;
      rowsHtml.push(
        `<div class="diff-row" data-file="${escapeHtml(currentFile)}" data-line="${ln}" data-side="old"><div class="diff-cell diff-num">${ln}</div><div class="diff-cell diff-del">${escapeHtml(line)}</div><div class="diff-cell diff-num"></div><div class="diff-cell"></div></div>`,
      );
    } else if (line.startsWith('+')) {
      const ln = newLine++;
      rowsHtml.push(
        `<div class="diff-row" data-file="${escapeHtml(currentFile)}" data-line="${ln}" data-side="new"><div class="diff-cell diff-num"></div><div class="diff-cell"></div><div class="diff-cell diff-num">${ln}</div><div class="diff-cell diff-add">${escapeHtml(line)}</div></div>`,
      );
    } else {
      const oLn = oldLine++;
      const nLn = newLine++;
      rowsHtml.push(
        `<div class="diff-row" data-file="${escapeHtml(currentFile)}" data-line="${nLn}" data-side="new"><div class="diff-cell diff-num">${oLn}</div><div class="diff-cell">${escapeHtml(line)}</div><div class="diff-cell diff-num">${nLn}</div><div class="diff-cell">${escapeHtml(line)}</div></div>`,
      );
    }
  }
  return `<div class="diff-grid" id="hitl-diff-grid">${rowsHtml.join('')}</div>`;
}

function attachDiffLineCommentHandler(container: HTMLElement): void {
  container.querySelector('#hitl-diff-grid')?.addEventListener('click', (ev) => {
    const row = (ev.target as HTMLElement).closest<HTMLElement>('.diff-row[data-line]');
    if (!row) return;
    const filePath = row.dataset.file || 'patch';
    const line = Number(row.dataset.line || '1');
    const side = (row.dataset.side as 'old' | 'new') || 'new';
    const note = window.prompt(`为 ${filePath}:${line} 添加修改批注：`);
    if (note?.trim()) {
      currentLineComments.push({ filePath, line, side, comment: note.trim() });
      const box = container.querySelector('#line-comments-box');
      if (box) {
        box.innerHTML = currentLineComments
          .map((c) => `<div class="mini-item"><code>${escapeHtml(c.filePath)}:${c.line}</code> — ${escapeHtml(c.comment)}</div>`)
          .join('');
      }
    }
  });
}

function openHitlModal(rec: InteractionRecord): void {
  currentHitl = rec;
  currentLineComments = [];
  const dialog = document.getElementById('hitl-dialog') as HTMLDialogElement;
  document.getElementById('hitl-dialog-title')!.textContent = `确认操作 · ${rec.kind}`;
  document.getElementById('hitl-dialog-footer')!.hidden = false;
  const body = document.getElementById('hitl-dialog-body')!;

  const unifiedDiff = typeof rec.payload.unifiedDiff === 'string' ? rec.payload.unifiedDiff : '';
  const commandStr = typeof rec.payload.command === 'string' ? rec.payload.command : '';

  let html = '';
  if (commandStr) {
    html += `<div class="mini-item"><strong>请求执行命令</strong><pre class="cmd-box">${escapeHtml(commandStr)}</pre><small>目录：${escapeHtml(String(rec.payload.cwd || ''))}</small></div>`;
  } else if (unifiedDiff) {
    html += `${buildSideBySideDiffHtml(unifiedDiff)}<div id="line-comments-box" class="stack-list" style="margin-block-start:0.65rem"></div>`;
  } else {
    html += `<pre class="mini-item">${escapeHtml(JSON.stringify(rec.payload, null, 2))}</pre>`;
  }
  html += `<input id="hitl-free-comment" type="text" class="full-input" style="margin-block-start:0.75rem" placeholder="输入备注或驳回原因…">`;

  body.innerHTML = html;
  attachDiffLineCommentHandler(body);
  if (!dialog.open) dialog.showModal();
}

function extractPreviewTextFromFile(file: DiffFileChange | undefined, fallbackUnifiedDiff: string): string {
  if (file?.afterText) return file.afterText;
  const rawDiff = file?.unifiedDiff || fallbackUnifiedDiff;
  if (!rawDiff.trim()) return '';

  const out: string[] = [];
  let inHunk = false;
  for (const line of rawDiff.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      if (inHunk && file?.unifiedDiff) break;
      inHunk = false;
      continue;
    }
    if (line.startsWith('@@')) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('+') && !line.startsWith('+++ ')) {
      out.push(line.slice(1));
    } else if (line.startsWith(' ')) {
      out.push(line.slice(1));
    }
  }
  return out.join('\n');
}

function sliceDiffForSingleFile(fullDiff: string, targetPath: string): string {
  if (!fullDiff.trim()) return '';
  const chunks = fullDiff.split(/(?=^diff --git )/m);
  for (const c of chunks) {
    if (c.includes(`+++ b/${targetPath}`) || c.includes(`a/${targetPath} b/${targetPath}`)) {
      return c;
    }
  }
  return fullDiff;
}

function buildCompactInspectorDiffHtml(unifiedDiff: string): string {
  if (!unifiedDiff.trim()) {
    return `<div class="mini-item">当前无未提交变更内容。</div>`;
  }
  const rows: string[] = [];
  let oldLine = 1;
  let newLine = 1;
  let currentFile = 'patch';

  for (const line of unifiedDiff.split(/\r?\n/)) {
    if (
      line.startsWith('diff --git ') ||
      line.startsWith('new file mode ') ||
      line.startsWith('deleted file mode ') ||
      line.startsWith('index ') ||
      line.startsWith('--- ')
    ) {
      continue;
    }
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim();
      continue;
    }
    if (line.startsWith('@@')) {
      const m = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)/);
      if (m) {
        oldLine = Number(m[1]);
        newLine = Number(m[2]);
      }
      rows.push(
        `<div class="udiff-row"><div class="diff-cell diff-num">@@</div><div class="diff-cell muted-text" style="margin:0">${escapeHtml(line)}</div></div>`,
      );
      continue;
    }
    if (line.startsWith('-')) {
      const ln = oldLine++;
      rows.push(
        `<div class="udiff-row" data-file="${escapeHtml(currentFile)}" data-line="${ln}" data-side="old"><div class="diff-cell diff-num">${ln}</div><div class="diff-cell diff-del">${escapeHtml(line)}</div></div>`,
      );
    } else if (line.startsWith('+')) {
      const ln = newLine++;
      rows.push(
        `<div class="udiff-row" data-file="${escapeHtml(currentFile)}" data-line="${ln}" data-side="new"><div class="diff-cell diff-num">${ln}</div><div class="diff-cell diff-add">${escapeHtml(line)}</div></div>`,
      );
    } else {
      oldLine++;
      const nLn = newLine++;
      rows.push(
        `<div class="udiff-row" data-file="${escapeHtml(currentFile)}" data-line="${nLn}" data-side="new"><div class="diff-cell diff-num">${nLn}</div><div class="diff-cell">${escapeHtml(line)}</div></div>`,
      );
    }
  }
  return `<div class="inspector-diff-unified" id="inspector-diff-grid">${rows.join('')}</div>`;
}

function closeInspectorPane(markDismissed: boolean = true): void {
  if (markDismissed && isTaskThread()) {
    inspectorDismissedTasks.add(activeThreadId);
  }
  inspectorOpen = false;
  document.getElementById('workspace-shell')?.classList.remove('inspector-open');
  const pane = document.getElementById('inspector-pane');
  if (pane) pane.hidden = true;
  renderStageHeader();
}

function renderInspectorPane(): void {
  const shell = document.getElementById('workspace-shell');
  const pane = document.getElementById('inspector-pane');
  if (!shell || !pane) return;

  if (!inspectorOpen || !inspectorDiffCache) {
    shell.classList.remove('inspector-open');
    pane.hidden = true;
    return;
  }

  shell.classList.add('inspector-open');
  pane.hidden = false;

  const files = inspectorDiffCache.files;
  const activeFile =
    files.find((f) => f.path === inspectorSelectedPath) ?? files[0];
  if (activeFile && inspectorSelectedPath !== activeFile.path) {
    inspectorSelectedPath = activeFile.path;
  }

  const titleEl = document.getElementById('inspector-active-filename')!;
  const statEl = document.getElementById('inspector-active-stat')!;
  const filesStripEl = document.getElementById('inspector-files-strip')!;
  const bodyEl = document.getElementById('inspector-body')!;
  const mergeBtn = document.getElementById('btn-inspector-merge') as HTMLButtonElement | null;

  titleEl.textContent = activeFile ? activeFile.path : inspectorDiffCache.branchName || '代码变更';
  statEl.innerHTML = activeFile
    ? `<span class="stat-add">+${activeFile.additions}</span>${
        activeFile.deletions > 0 ? `<span class="stat-del">-${activeFile.deletions}</span>` : ''
      }`
    : '';

  for (const tab of document.querySelectorAll<HTMLButtonElement>('#inspector-mode-tabs [data-imode]')) {
    const active = tab.dataset.imode === inspectorMode;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
  }

  if (files.length > 1) {
    filesStripEl.hidden = false;
    filesStripEl.innerHTML = files
      .map((f) => {
        const isSel = f.path === inspectorSelectedPath;
        const shortName = f.path.split('/').slice(-2).join('/');
        return `<button type="button" class="inspector-file-tab ${isSel ? 'active' : ''}" data-select-ifile="${escapeHtml(f.path)}" title="${escapeHtml(f.path)}">
          <span>${escapeHtml(shortName)}</span>
          <span class="stat-add">+${f.additions}</span>
        </button>`;
      })
      .join('');
  } else {
    filesStripEl.hidden = true;
    filesStripEl.innerHTML = '';
  }

  if (mergeBtn) {
    mergeBtn.hidden = !inspectorDiffCache.isWorktree;
  }

  if (files.length === 0 && !inspectorDiffCache.unifiedDiff.trim()) {
    bodyEl.innerHTML = `<div class="mini-item">当前任务暂无未提交的产出文件或代码变更。</div>`;
    return;
  }

  const singleFileDiff = activeFile
    ? activeFile.unifiedDiff || sliceDiffForSingleFile(inspectorDiffCache.unifiedDiff, activeFile.path)
    : inspectorDiffCache.unifiedDiff;

  if (inspectorMode === 'preview' && activeFile && activeFile.status !== 'deleted') {
    const previewText = extractPreviewTextFromFile(activeFile, singleFileDiff);
    const isMarkdown = /\.mdx?$/i.test(activeFile.path);
    if (!previewText.trim()) {
      bodyEl.innerHTML = buildCompactInspectorDiffHtml(singleFileDiff);
    } else if (isMarkdown) {
      bodyEl.innerHTML = `<article class="artifact-doc-preview">${renderMarkdown(previewText)}</article>`;
    } else {
      bodyEl.innerHTML = `<pre class="artifact-code-preview"><code>${escapeHtml(previewText)}</code></pre>`;
    }
  } else {
    bodyEl.innerHTML = buildCompactInspectorDiffHtml(singleFileDiff);
    bodyEl.querySelector('#inspector-diff-grid')?.addEventListener('click', (ev) => {
      const row = (ev.target as HTMLElement).closest<HTMLElement>('.udiff-row[data-line]');
      if (!row) return;
      const filePath = row.dataset.file || activeFile?.path || 'patch';
      const line = Number(row.dataset.line || '1');
      const side = (row.dataset.side as 'old' | 'new') || 'new';
      const note = window.prompt(`为 ${filePath}:${line} 添加修改意见：`);
      if (note?.trim()) {
        currentLineComments.push({ filePath, line, side, comment: note.trim() });
        const box = document.getElementById('inspector-line-comments');
        if (box) {
          box.innerHTML = currentLineComments
            .map((c) => `<div class="mini-item"><code>${escapeHtml(c.filePath)}:${c.line}</code> — ${escapeHtml(c.comment)}</div>`)
            .join('');
        }
      }
    });
  }
}

async function openInspectorPane(taskId: string, preferredFilePath?: string): Promise<void> {
  const task = state.tasks.find((t) => t.taskId === taskId);
  if (isMachineDataCompliantForTask(task)) {
    showBannerError('当前客户端已开启数据合规模式，源码与 Diff 原文仅留存客户端本机');
    return;
  }
  inspectorDismissedTasks.delete(taskId);
  currentLineComments = [];
  const commentsBox = document.getElementById('inspector-line-comments');
  if (commentsBox) commentsBox.innerHTML = '';
  const fb = document.getElementById('inspector-feedback');
  if (fb) fb.hidden = true;

  const needFetch = !inspectorDiffCache || inspectorLoadedTaskId !== taskId;

  // 0ms Instant Open from cached task.diffStat.files if available!
  if (needFetch && task?.diffStat?.files && task.diffStat.files.length > 0) {
    const instantUnified = task.diffStat.files
      .map((f) => f.unifiedDiff || '')
      .filter(Boolean)
      .join('\n');
    inspectorLoadedTaskId = taskId;
    inspectorDiffCache = {
      taskId,
      unifiedDiff: instantUnified,
      isWorktree: false,
      branchName: null,
      files: task.diffStat.files,
    };
    const matchedInstant = preferredFilePath
      ? inspectorDiffCache.files.find(
          (f) =>
            f.path === preferredFilePath ||
            f.path.endsWith(`/${preferredFilePath}`) ||
            preferredFilePath.endsWith(f.path),
        )
      : inspectorDiffCache.files[0];
    inspectorSelectedPath = matchedInstant?.path ?? null;
    inspectorMode =
      matchedInstant && (matchedInstant.status === 'added' || /\.mdx?$/i.test(matchedInstant.path))
        ? 'preview'
        : 'diff';
    inspectorOpen = true;
    renderStageHeader();
    renderInspectorPane();

    // Background hydrate full worktree metadata
    void apiFetch(`/api/v1/tasks/${encodeURIComponent(taskId)}/diff`).then(async (r) => {
      if (!r.ok || inspectorLoadedTaskId !== taskId) return;
      const diffData = (await r.json()) as {
        unifiedDiff: string;
        diffStat?: { files?: DiffFileChange[] } | null;
        isWorktree: boolean;
        branchName: string | null;
      };
      inspectorDiffCache = {
        taskId,
        unifiedDiff: diffData.unifiedDiff || instantUnified,
        isWorktree: diffData.isWorktree,
        branchName: diffData.branchName,
        files: diffData.diffStat?.files ?? task.diffStat?.files ?? [],
      };
      if (inspectorOpen && inspectorLoadedTaskId === taskId) {
        renderInspectorPane();
      }
    });
    return;
  }

  if (needFetch) {
    const res = await apiFetch(`/api/v1/tasks/${encodeURIComponent(taskId)}/diff`);
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { error?: string };
      showBannerError(errBody.error || `获取产出变更失败 · HTTP ${res.status}`);
      return;
    }
    const diffData = (await res.json()) as {
      unifiedDiff: string;
      diffStat?: { files?: DiffFileChange[] } | null;
      isWorktree: boolean;
      branchName: string | null;
    };
    inspectorLoadedTaskId = taskId;
    inspectorDiffCache = {
      taskId,
      unifiedDiff: diffData.unifiedDiff,
      isWorktree: diffData.isWorktree,
      branchName: diffData.branchName,
      files: diffData.diffStat?.files ?? task?.diffStat?.files ?? [],
    };
  }

  const files = inspectorDiffCache!.files;
  const matchedFile = preferredFilePath
    ? files.find((f) => f.path === preferredFilePath || f.path.endsWith(`/${preferredFilePath}`) || preferredFilePath.endsWith(f.path))
    : files[0];

  if (matchedFile) {
    inspectorSelectedPath = matchedFile.path;
    inspectorMode =
      matchedFile.status === 'added' || /\.mdx?$/i.test(matchedFile.path) ? 'preview' : 'diff';
  } else {
    inspectorSelectedPath = null;
    inspectorMode = 'diff';
  }

  inspectorOpen = true;
  renderStageHeader();
  renderInspectorPane();
}

async function submitHitlDecision(action: 'allow' | 'allow_session' | 'deny'): Promise<void> {
  if (!currentHitl) return;
  const dialog = document.getElementById('hitl-dialog') as HTMLDialogElement;
  const comment = (document.getElementById('hitl-free-comment') as HTMLInputElement | null)?.value.trim() || undefined;

  await apiFetch(`/api/v1/interactions/${encodeURIComponent(currentHitl.interactionId)}/resolve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      resolvedBy: 'web',
      decision: {
        action,
        comment,
        answerText: comment,
        lineComments: currentLineComments.length > 0 ? currentLineComments : undefined,
      },
    }),
  });
  currentHitl = null;
  if (dialog.open) dialog.close();
  await refreshAll();
}

function closeComposerModelMenu(restoreFocus: boolean = false): void {
  const menu = document.getElementById('composer-model-menu');
  const pill = document.getElementById('btn-composer-model') as HTMLButtonElement | null;
  if (!menu || menu.hidden) return;
  menu.hidden = true;
  if (pill) {
    pill.setAttribute('aria-expanded', 'false');
    if (restoreFocus) pill.focus();
  }
}

function renderComposerModelMenu(): void {
  const menu = document.getElementById('composer-model-menu');
  if (!menu) return;
  const providers =
    modelProvidersCache.length > 0 ? modelProvidersCache : state.brainProviders ?? [];
  const readyProviders = providers.filter((p) => p.ready);
  const currentProv =
    state.brainRuntime?.configuredProvider ||
    state.brainSummary?.routerProvider ||
    savedRouterProvider;

  const itemsHtml = readyProviders
    .map((p) => {
      const isCurrent = p.id === currentProv;
      const modelMain =
        p.id === 'codex'
          ? p.savedModel || p.defaultModel || 'gpt-5.4'
          : p.savedModel || p.defaultModel;
      const subLabel = p.quota?.shortBadge
        ? `${p.label} · ${p.quota.shortBadge}`
        : p.label;
      return `<button
        type="button"
        class="composer-menu-item"
        role="menuitemradio"
        aria-checked="${isCurrent ? 'true' : 'false'}"
        data-quick-switch-provider="${escapeHtml(p.id)}"
      >
        <span class="composer-menu-main">${escapeHtml(modelMain)}</span>
        <span class="composer-menu-sub">${escapeHtml(subLabel)}</span>
      </button>`;
    })
    .join('');

  menu.innerHTML = `
    <div role="group" aria-label="已就绪模型" class="composer-menu-group">
      ${itemsHtml}
    </div>
    <hr aria-hidden="true" class="composer-menu-sep">
    <button type="button" class="composer-menu-item is-action" role="menuitem" data-open-model-settings="1">
      <span class="composer-menu-main">配置更多模型…</span>
    </button>
  `;
}

function renderComposerModelBadge(): void {
  const wrap = document.getElementById('composer-model-wrap');
  const pill = document.getElementById('btn-composer-model') as HTMLButtonElement | null;
  const dot = document.getElementById('composer-model-dot');
  const label = document.getElementById('composer-model-label');
  if (!wrap || !pill || !dot || !label) return;

  if (isTaskThread() || !state.brainRuntime) {
    closeComposerModelMenu(false);
    wrap.hidden = true;
    return;
  }

  const rt = state.brainRuntime;
  wrap.hidden = false;
  dot.className = `status-dot ${
    rt.status === 'ready' ? 'online' : rt.status === 'failover' ? 'waiting_hitl' : 'offline'
  }`;
  const quotaEl = document.getElementById('composer-model-quota');
  if (quotaEl) {
    label.textContent = rt.composerBadge;
    if (rt.quota?.shortBadge) {
      quotaEl.hidden = false;
      quotaEl.textContent = `· ${rt.quota.shortBadge}`;
    } else {
      quotaEl.hidden = true;
      quotaEl.textContent = '';
    }
  } else {
    label.textContent = rt.quota?.shortBadge
      ? `${rt.composerBadge} · ${rt.quota.shortBadge}`
      : rt.composerBadge;
  }
  pill.title = `${rt.activeProviderLabel} · ${rt.resolvedModel} · ${rt.detail}`;
  if (!document.getElementById('composer-model-menu')?.hidden) {
    renderComposerModelMenu();
  }
}

function buildQuotaMeterHtml(quota?: BrainQuotaInfo | null): string {
  if (!quota?.available || !quota.summaryText) return '';
  const pct =
    typeof quota.remainingPercent === 'number'
      ? Math.max(0, Math.min(100, quota.remainingPercent))
      : null;
  const barHtml =
    pct !== null
      ? `<div class="quota-bar-track" role="progressbar" aria-label="剩余额度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}">
           <div class="quota-bar-fill tone-${escapeHtml(quota.tone)}" style="inline-size:${pct}%"></div>
         </div>`
      : '';
  return `<div class="quota-meter-row">
    ${barHtml}
    <span class="quota-summary-label tone-${escapeHtml(quota.tone)}">${escapeHtml(quota.summaryText)}</span>
  </div>`;
}

function renderModelRuntimeCard(): void {
  const cardEl = document.getElementById('dva-model-runtime-card');
  if (!cardEl) return;
  const rt = state.brainRuntime;
  if (!rt) {
    cardEl.innerHTML = `<div class="muted-text" style="margin:0">正在读取当前模型状态…</div>`;
    return;
  }

  const dotCls =
    rt.status === 'ready' ? 'online' : rt.status === 'failover' ? 'waiting_hitl' : 'offline';
  const tagText =
    rt.status === 'ready' ? '生效中' : rt.status === 'failover' ? '自动接管' : '待配置';
  const tagCls =
    rt.status === 'ready' ? 'online' : rt.status === 'failover' ? 'warn' : 'offline';
  const titleLabel = rt.resolvedModel || rt.activeProviderLabel;
  const cleanDetail =
    rt.quota?.summaryText && rt.detail.includes(` · ${rt.quota.summaryText}`)
      ? rt.detail.replace(` · ${rt.quota.summaryText}`, '')
      : rt.detail;

  cardEl.innerHTML = `
    <div class="model-runtime-head">
      <div class="model-runtime-title">
        <span class="status-dot ${dotCls}"></span>
        <strong>当前生效 · ${escapeHtml(titleLabel)}</strong>
        <span class="client-state-tag ${tagCls}">${escapeHtml(tagText)}</span>
      </div>
      <span class="model-runtime-loc">${escapeHtml(rt.locationLabel)}</span>
    </div>
    <div class="model-runtime-detail">${escapeHtml(cleanDetail)}</div>
    ${buildQuotaMeterHtml(rt.quota)}
  `;
}

function renderProviderChoiceCards(): void {
  const bar = document.getElementById('model-presets-bar');
  if (!bar) return;
  if (modelProvidersCache.length === 0) return;

  bar.innerHTML = modelProvidersCache
    .map((p) => {
      const isSelected = p.id === selectedDraftProvider;
      const isCurrentSaved = p.id === savedRouterProvider;
      const dotHtml =
        p.statusTone === 'online'
          ? `<span class="status-dot online"></span>`
          : p.statusTone === 'warn'
            ? `<span class="status-dot waiting_hitl"></span>`
            : `<span class="agent-empty-dot"></span>`;

      return `<button
        type="button"
        class="provider-choice-card ${isSelected ? 'active' : ''} ${!p.ready ? 'is-unconfigured' : ''}"
        data-preset="${escapeHtml(p.id)}"
        role="radio"
        aria-checked="${isSelected ? 'true' : 'false'}"
      >
        <span class="provider-card-top">
          <strong class="provider-card-name">${escapeHtml(p.label)}</strong>
          ${isCurrentSaved ? `<span class="provider-current-tag">当前选用</span>` : ''}
        </span>
        <span class="provider-card-status">
          ${dotHtml}
          <span>${escapeHtml(p.statusBadge)}</span>
        </span>
        ${buildQuotaMeterHtml(p.quota)}
      </button>`;
    })
    .join('');
}

function renderModelQuickPicks(): void {
  const row = document.getElementById('model-quick-picks');
  const modelInput = document.getElementById('cfg-router-model') as HTMLInputElement | null;
  if (!row || !modelInput) return;

  const choice = modelProvidersCache.find((p) => p.id === selectedDraftProvider);
  const suggestions = choice?.suggestedModels ?? [];
  if (suggestions.length === 0) {
    row.hidden = true;
    row.innerHTML = '';
    return;
  }

  const curVal = modelInput.value.trim();
  row.hidden = false;
  row.innerHTML = suggestions
    .map((s) => {
      const isAct = curVal === s.id || (!curVal && !s.id);
      return `<button type="button" class="model-pick-chip ${isAct ? 'active' : ''}" data-pick-model="${escapeHtml(s.id)}">${escapeHtml(s.label)}</button>`;
    })
    .join('');
}

function selectDraftProvider(providerId: string, preserveInputIfSame: boolean = false): void {
  const prev = selectedDraftProvider;
  selectedDraftProvider = providerId;
  const provInput = document.getElementById('cfg-router-provider') as HTMLInputElement | null;
  const modelInput = document.getElementById('cfg-router-model') as HTMLInputElement | null;
  const urlInput = document.getElementById('cfg-router-url') as HTMLInputElement | null;
  const keyInput = document.getElementById('cfg-router-key') as HTMLInputElement | null;
  const keyHint = document.getElementById('cfg-router-key-hint');
  const statusHint = document.getElementById('cfg-model-status-hint');
  const fb = document.getElementById('model-save-feedback');

  if (provInput) provInput.value = providerId;
  if (fb && prev !== providerId) fb.textContent = '';

  const choice = modelProvidersCache.find((p) => p.id === providerId);
  if (choice) {
    if (modelInput) {
      if (!preserveInputIfSame || prev !== providerId) {
        modelInput.value =
          choice.id === 'codex' && choice.savedModel === 'codex-default'
            ? ''
            : choice.savedModel;
      }
      modelInput.placeholder =
        choice.id === 'codex'
          ? `留空默认使用 ${choice.defaultModel || '本机配置'}`
          : `例如 ${choice.defaultModel}`;
    }
    if (urlInput && (!preserveInputIfSame || prev !== providerId)) {
      urlInput.value = choice.savedBaseUrl || '';
    }
    if (keyInput && prev !== providerId) {
      keyInput.value = '';
    }
    if (keyHint) {
      keyHint.textContent = choice.hasApiKey ? `已存 ${choice.maskedApiKey}` : '未配置密钥';
    }
    if (statusHint) {
      if (choice.needsApiKey && !choice.hasApiKey) {
        statusHint.textContent = '尚未配置密钥 · 可先保存配置备用，或保存并直接启用';
      } else if (!choice.needsApiKey && choice.ready) {
        statusHint.textContent = '已就绪 · 免密钥直接可用';
      } else if (!choice.needsApiKey && !choice.ready) {
        statusHint.textContent = '需对应客户端在线并安装 CLI';
      } else {
        statusHint.textContent =
          providerId === savedRouterProvider ? '当前正在使用' : '配置已保存 · 随时可设为当前使用';
      }
    }
  }

  syncModelFormVisibility();
  renderProviderChoiceCards();
  renderModelQuickPicks();
  syncModelActionButtons();
}

function syncModelActionButtons(): void {
  const saveOnlyBtn = document.getElementById('btn-save-only-model') as HTMLButtonElement | null;
  const saveActivateBtn = document.getElementById('btn-save-model') as HTMLButtonElement | null;
  const keyInput = document.getElementById('cfg-router-key') as HTMLInputElement | null;
  if (!saveOnlyBtn || !saveActivateBtn) return;

  const isCurrentActive = selectedDraftProvider === savedRouterProvider;
  const choice = modelProvidersCache.find((p) => p.id === selectedDraftProvider);
  const typingNewKey = Boolean(keyInput?.value.trim());

  if (isCurrentActive) {
    saveOnlyBtn.hidden = true;
    saveActivateBtn.textContent = '保存配置';
  } else {
    saveOnlyBtn.hidden = false;
    saveOnlyBtn.textContent = '仅保存配置';
    saveActivateBtn.textContent =
      choice?.ready && !typingNewKey ? '设为当前使用' : '保存并设为当前';
  }
}

function syncModelFormVisibility(): void {
  const provider =
    (document.getElementById('cfg-router-provider') as HTMLInputElement | null)?.value ||
    selectedDraftProvider;
  const needsApiFields =
    provider === 'deepseek' || provider === 'doubao' || provider === 'openai-compatible';
  document.getElementById('cfg-api-url-wrap')!.hidden = !needsApiFields;
  document.getElementById('cfg-api-key-wrap')!.hidden = !needsApiFields;
}

function renderSettingsMachinesList(): void {
  const machinesEl = document.getElementById('machines-list')!;
  const summaryMetaEl = document.getElementById('nodes-summary-meta');
  const ordered = sortedClientMachines();

  const onlineMachinesCount = ordered.filter((m) => m.status === 'online').length;
  const totalHealthyAgents = ordered.reduce(
    (sum, m) => sum + getHealthyPrimaryAgents(m).length,
    0,
  );
  if (summaryMetaEl) {
    summaryMetaEl.textContent =
      ordered.length === 0
        ? '尚未接入设备'
        : `${onlineMachinesCount}/${ordered.length} 台在线 · ${totalHealthyAgents} 个就绪 Agent`;
  }

  if (ordered.length === 0) {
    machinesEl.innerHTML = `<div class="mini-item">尚未接入客户端设备，点击右上角「接入新设备」获取一键安装命令</div>`;
    return;
  }

  const defaultOpenProjects = ordered.length === 1;

  machinesEl.innerHTML = ordered
    .map((m, idx) => {
      const isEditing = editingMachineId === m.machineId;
      const visibleDrivers = getVisibleClientDrivers(m);
      const machineProjects = state.projects.filter((p) => p.machineId === m.machineId);
      const showIdTag = m.displayName.trim() !== m.machineId.trim();

      const agentsHtml =
        visibleDrivers.length === 0
          ? `<span class="muted-text" style="margin:0">未配置 Agent 驱动</span>`
          : visibleDrivers
              .map((d) => {
                const ver = compactDriverVersion(d.version);
                if (m.status === 'online' && d.healthy) {
                  return `<span class="agent-status-pill is-ready">
                    <span class="status-dot online"></span>
                    <span class="agent-pill-name">${escapeHtml(formatAgentName(d.agentKind))}</span>
                    ${ver ? `<span class="agent-pill-ver">${escapeHtml(ver)}</span>` : ''}
                  </span>`;
                }
                if (m.status === 'offline' && d.healthy) {
                  return `<span class="agent-status-pill is-offline">
                    <span class="status-dot offline"></span>
                    <span class="agent-pill-name">${escapeHtml(formatAgentName(d.agentKind))}</span>
                    <span class="agent-pill-ver">离线</span>
                  </span>`;
                }
                const unreadyHint = ver ? `${ver} · 未就绪` : '未安装';
                return `<span class="agent-status-pill is-unready">
                  <span class="agent-empty-dot"></span>
                  <span class="agent-pill-name">${escapeHtml(formatAgentName(d.agentKind))}</span>
                  <span class="agent-pill-ver">${escapeHtml(unreadyHint)}</span>
                </span>`;
              })
              .join('');

      const projectsHtml =
        machineProjects.length === 0
          ? ''
          : `<details class="client-projects-fold" ${defaultOpenProjects || idx === 0 ? 'open' : ''}>
              <summary class="client-projects-summary">
                <span>项目目录</span>
                <span class="group-count">${machineProjects.length}</span>
              </summary>
              <div class="client-projects-grid">
                ${machineProjects
                  .map(
                    (p) => `<div class="client-project-row" title="${escapeHtml(p.rootCwd)}">
                      <strong class="client-project-name">${escapeHtml(p.name)}</strong>
                      <code class="client-project-path">${escapeHtml(shortenHomePath(p.rootCwd))}</code>
                    </div>`,
                  )
                  .join('')}
              </div>
            </details>`;

      const curMgr = (m.managerAgent || 'auto').trim() || 'auto';
      const candidateKinds = Array.from(
        new Set([
          ...visibleDrivers
            .filter((d) => d.agentKind !== 'doubao-rescue')
            .map((d) => d.agentKind),
          ...(curMgr !== 'auto' ? [curMgr] : []),
        ]),
      );
      const mgrOptionsHtml = [
        `<option value="auto" ${curMgr === 'auto' ? 'selected' : ''}>自动择优</option>`,
        ...candidateKinds.map(
          (k) =>
            `<option value="${escapeHtml(k)}" ${curMgr === k ? 'selected' : ''}>${escapeHtml(formatAgentName(k))}</option>`,
        ),
      ].join('');

      const policyHtml = `<div class="client-policy-grid">
        <label class="client-policy-item">
          <span class="policy-text">
            <span class="policy-title">数据合规模式</span>
            <span class="policy-sub">${
              m.complianceLocked
                ? '本机已锁定 · 禁传源码与原文'
                : '仅回传任务总结与变更文件名'
            }</span>
          </span>
          <input
            type="checkbox"
            switch
            role="switch"
            class="dva-switch"
            data-toggle-compliance="${escapeHtml(m.machineId)}"
            ${m.dataCompliance ? 'checked' : ''}
            ${m.complianceLocked ? 'disabled' : ''}
          >
        </label>
        <label class="client-policy-item" for="mgr-select-${escapeHtml(m.machineId)}">
          <span class="policy-text">
            <span class="policy-title">本机协同 Manager</span>
            <span class="policy-sub">本机读盘立约与多 Worktree 调度</span>
          </span>
          <select
            id="mgr-select-${escapeHtml(m.machineId)}"
            class="policy-select"
            data-select-manager="${escapeHtml(m.machineId)}"
          >${mgrOptionsHtml}</select>
        </label>
      </div>`;

      return `<article class="client-node-card ${m.status === 'offline' ? 'is-offline' : ''}">
        <div class="client-card-head">
          <div class="client-card-title-group">
            <span class="status-dot ${escapeHtml(m.status)}"></span>
            <strong class="client-card-name">${escapeHtml(m.displayName)}</strong>
            <span class="client-state-tag ${escapeHtml(m.status)}">${m.status === 'online' ? '在线' : '离线'}</span>
            <span class="client-state-tag ${m.nodeVersion ? 'online' : 'warn'}">${escapeHtml(m.nodeVersion ? `v${m.nodeVersion}` : '旧版待升级')}</span>
            ${m.dataCompliance ? `<span class="compliance-mini-tag">合规</span>` : ''}
            ${showIdTag ? `<code class="client-id-tag">${escapeHtml(m.machineId)}</code>` : ''}
          </div>
          ${
            isEditing
              ? ''
              : `<div class="row-actions">
                   ${m.status === 'online' ? m.drivers.filter(d => d.enabled && d.supportsAuth).map(d =>
                     `<button type="button" class="btn-secondary btn-xs" data-auth-machine="${escapeHtml(m.machineId)}" data-agent="${escapeHtml(d.agentKind)}">登录 ${escapeHtml(formatAgentName(d.agentKind))}</button>`).join('') : ''}
                   <button type="button" class="btn-secondary btn-xs" data-upgrade-machine="${escapeHtml(m.machineId)}">升级客户端</button>
                   <button type="button" class="btn-ghost btn-xs" data-start-rename="${escapeHtml(m.machineId)}">重命名</button>
                 </div>`
          }
        </div>
        ${
          isEditing
            ? `<div class="rename-inline-row">
                 <input type="text" id="rename-machine-input" value="${escapeHtml(m.displayName)}" placeholder="输入设备名称">
                 <button type="button" class="btn-primary btn-xs" data-save-rename="${escapeHtml(m.machineId)}">保存</button>
                 <button type="button" class="btn-ghost btn-xs" data-cancel-rename="1">取消</button>
               </div>`
            : ''
        }
        <div class="client-agents-grid">${agentsHtml}</div>
        ${policyHtml}
        ${projectsHtml}
      </article>`;
    })
    .join('');
}

async function loadSettingsData(): Promise<void> {
  // Hydrate fast context/memory/soul immediately without waiting on model quota probes
  const ctxPromise = apiFetch('/api/v1/context').then(async (ctxRes) => {
    if (!ctxRes.ok) return;
    const ctx = (await ctxRes.json()) as {
      soulMd?: string;
      customSouls?: CustomSoulProfile[];
      memoryMd: string;
      memorySummary?: MemorySummarySnapshot;
    };
    if (Array.isArray(ctx.customSouls)) {
      customSoulsCache = ctx.customSouls;
    }
    if (typeof ctx.soulMd === 'string') {
      savedSoulMd = ctx.soulMd;
      const activeMatch = findMatchingSoulTemplate(ctx.soulMd);
      selectSoulDraftTab(activeMatch ? activeMatch.id : '__adhoc__', true);
    } else {
      syncSoulStatusUi();
    }
    savedMemoryMd = ctx.memoryMd || '';
    (document.getElementById('memory-md-editor') as HTMLTextAreaElement).value = ctx.memoryMd;
    syncMemoryStatusUi();
    renderSettingsEvolutionEntry(ctx.memorySummary ?? savedMemorySummary);
  });

  const [mdlRes, appRes, secRes, notifRes] = await Promise.all([
    apiFetch('/api/v1/settings/models'),
    apiFetch('/api/v1/settings/appearance'),
    apiFetch('/api/v1/security/overview'),
    apiFetch('/api/v1/notifications/settings'),
  ]);

  if (notifRes.ok) {
    const notifData = (await notifRes.json()) as { settings?: ProactiveNotificationSettingsData };
    if (notifData.settings) {
      notifSettingsCache = notifData.settings;
      renderNotificationsSettingsView();
    }
  }

  if (appRes.ok) {
    const appCfg = (await appRes.json()) as Partial<AssistantIdentity>;
    applyAssistantIdentity(appCfg);
  }

  if (secRes.ok) {
    const secData = (await secRes.json()) as {
      config: {
        allowedEmails: string[];
        sessionTtlDays: number;
        smtpConfigured: boolean;
        smtp: {
          host: string;
          port: number;
          secure: boolean;
          user: string;
          hasPass: boolean;
          maskedPass: string;
        };
        reporting: {
          recipients: string[];
          notifyOnLogin: boolean;
          notifyOnTaskDone: boolean;
          notifyOnTaskFailed: boolean;
          notifyOnHighRiskHitl: boolean;
        };
      };
      sessions: WebSessionInfo[];
      audits: SecurityAuditRecord[];
      stats24h: typeof securityStats24h;
    };
    currentAuthMode = secData.config.smtpConfigured ? 'email_otp' : 'bootstrap_token';
    securitySessionsCache = secData.sessions || [];
    securityAuditCache = secData.audits || [];
    securityStats24h = secData.stats24h || securityStats24h;

    (document.getElementById('sec-allowed-emails') as HTMLInputElement).value =
      secData.config.allowedEmails.join(', ');
    (document.getElementById('sec-session-days') as HTMLInputElement).value = String(
      secData.config.sessionTtlDays || 7,
    );
    (document.getElementById('sec-smtp-host') as HTMLInputElement).value = secData.config.smtp.host || '';
    (document.getElementById('sec-smtp-port') as HTMLInputElement).value = String(
      secData.config.smtp.port || 465,
    );
    (document.getElementById('sec-smtp-user') as HTMLInputElement).value = secData.config.smtp.user || '';
    const smtpPassInp = document.getElementById('sec-smtp-pass') as HTMLInputElement;
    smtpPassInp.value = '';
    smtpPassUserEdited = false;
    document.getElementById('sec-smtp-pass-hint')!.textContent = secData.config.smtp.hasPass
      ? `已存 ${secData.config.smtp.maskedPass}`
      : '';
    (document.getElementById('sec-report-recipients') as HTMLInputElement).value =
      secData.config.reporting.recipients.join(', ');
    (document.getElementById('sec-notify-login') as HTMLInputElement).checked =
      secData.config.reporting.notifyOnLogin;
    (document.getElementById('sec-notify-done') as HTMLInputElement).checked =
      secData.config.reporting.notifyOnTaskDone;
    (document.getElementById('sec-notify-failed') as HTMLInputElement).checked =
      secData.config.reporting.notifyOnTaskFailed;
    (document.getElementById('sec-notify-hitl') as HTMLInputElement).checked =
      secData.config.reporting.notifyOnHighRiskHitl;

    renderSecurityMonitorView();
  }

  await ctxPromise;

  if (mdlRes.ok) {
    const mdl = (await mdlRes.json()) as {
      runtime?: BrainRuntimeSnapshot;
      providers?: BrainProviderChoice[];
      router: { provider: string; model: string; base_url: string; masked_api_key: string; has_api_key: boolean };
    };
    if (mdl.runtime) {
      state.brainRuntime = mdl.runtime;
      renderComposerModelBadge();
    }
    if (mdl.providers) {
      modelProvidersCache = mdl.providers;
    }
    savedRouterProvider =
      mdl.router.provider === 'antigravity' ? 'gemini' : mdl.router.provider || 'codex';
    renderModelRuntimeCard();
    selectDraftProvider(savedRouterProvider, false);
    const modelInput = document.getElementById('cfg-router-model') as HTMLInputElement | null;
    if (modelInput) {
      modelInput.value =
        mdl.router.provider === 'codex' && mdl.router.model === 'codex-default'
          ? ''
          : mdl.router.model;
    }
    const urlInput = document.getElementById('cfg-router-url') as HTMLInputElement | null;
    if (urlInput && mdl.router.base_url) {
      urlInput.value = mdl.router.base_url;
    }
    renderModelQuickPicks();
  }

  renderSettingsMachinesList();
}

// ============================================================================
// Live SSE Stream & Bootstrap
// ============================================================================

function scheduleSseReconnect(): void {
  if (sseReconnectTimer !== null) return;
  const loginDlg = document.getElementById('login-dialog') as HTMLDialogElement | null;
  if (loginDlg?.open) return;
  if (document.visibilityState === 'hidden') return;
  const delayMs = Math.min(8_000, 1_000 * Math.pow(2, Math.min(sseReconnectAttempts, 3)));
  sseReconnectAttempts++;
  sseReconnectTimer = window.setTimeout(() => {
    sseReconnectTimer = null;
    if (document.visibilityState === 'hidden') return;
    connectNamedSse();
  }, delayMs);
}

function syncStateAfterReconnect(): void {
  if (sseResyncInFlight) return;
  const loginDlg = document.getElementById('login-dialog') as HTMLDialogElement | null;
  if (loginDlg?.open) return;
  sseResyncInFlight = (async () => {
    try {
      const targetThreadId = activeThreadId;
      const syncSignal = AbortSignal.timeout(8_000);
      const shouldFetchThread =
        isTaskThread(targetThreadId) ||
        state.conversations.some((c) => c.conversationId === targetThreadId) ||
        Boolean(getActiveStreamForThread(targetThreadId));
      const [stateRes, snap] = await Promise.all([
        apiFetch('/api/v1/state', { signal: syncSignal }).catch(() => null),
        shouldFetchThread ? fetchAndCacheThreadSnapshot(targetThreadId).catch(() => null) : Promise.resolve(null),
      ]);
      if (stateRes && stateRes.ok) {
        const data = (await stateRes.json()) as AppState;
        state.machines = data.machines;
        state.projects = data.projects;
        state.tasks = data.tasks;
        state.conversations = data.conversations || [];
        state.pendingInteractions = data.pendingInteractions;
        state.brainSummary = data.brainSummary;
        state.brainRuntime = data.brainRuntime;
        if (data.brainProviders) {
          state.brainProviders = data.brainProviders;
          if (modelProvidersCache.length === 0) modelProvidersCache = data.brainProviders;
        }
        if (data.brainSummary?.routerProvider) {
          savedRouterProvider = data.brainSummary.routerProvider;
        }
        if (data.assistant) applyAssistantIdentity(data.assistant);
        else if (data.avatarUrl) applyDvaAvatar(data.avatarUrl);
        renderSidebar();
        renderStageHeader();
        renderComposerModelBadge();
      }
      if (snap && activeThreadId === targetThreadId) {
        activeMessages = snap.messages;
        activeTaskMilestones = snap.milestones;
        activeTaskSessions = snap.sessions;
        activeChildTasks = snap.childTasks;
        renderMessages();
      }
    } finally {
      sseResyncInFlight = null;
    }
  })();
}

function ensureSseConnectedAndResync(forceSync: boolean = false): void {
  const loginDlg = document.getElementById('login-dialog') as HTMLDialogElement | null;
  if (loginDlg?.open) return;
  const needsReconnect =
    !globalEventSource || globalEventSource.readyState === EventSource.CLOSED;
  if (needsReconnect) {
    sseReconnectAttempts = 0;
    connectNamedSse();
    syncStateAfterReconnect();
  } else if (forceSync) {
    syncStateAfterReconnect();
  }
}

function connectNamedSse(): void {
  if (sseReconnectTimer !== null) {
    window.clearTimeout(sseReconnectTimer);
    sseReconnectTimer = null;
  }
  if (globalEventSource) {
    globalEventSource.close();
    globalEventSource = null;
  }
  const queryAuth = sessionToken ? `?token=${encodeURIComponent(sessionToken)}` : '';
  const es = new EventSource(apiUrl(`/api/v1/stream/events${queryAuth}`));
  globalEventSource = es;

  es.addEventListener('connected', () => {
    if (globalEventSource !== es) return;
    const isReconnect = sseHasConnectedOnce;
    sseHasConnectedOnce = true;
    sseReconnectAttempts = 0;
    if (isReconnect) {
      syncStateAfterReconnect();
    }
  });

  es.onerror = () => {
    if (globalEventSource !== es) return;
    if (es.readyState === EventSource.CLOSED) {
      globalEventSource = null;
      scheduleSseReconnect();
    } else if (document.visibilityState === 'visible' && sseReconnectAttempts >= 2) {
      // Safari / mobile browsers occasionally stall EventSource in CONNECTING after radio switches
      es.close();
      globalEventSource = null;
      scheduleSseReconnect();
    } else {
      sseReconnectAttempts++;
    }
  };

  es.addEventListener('thinking', (ev) => {
    try {
      const frame = JSON.parse(String((ev as MessageEvent).data)) as {
        requestId?: string;
        threadId?: string;
        message?: string;
      };
      const stream =
        (frame.requestId ? activeStreamsByRequestId.get(frame.requestId) : undefined) ||
        (frame.threadId ? activeThreadStreams.get(frame.threadId) : undefined);
      if (stream && !stream.streamingContentMd) {
        stream.thinkingLabel = frame.message || `${currentAssistantName} 正在思考`;
        if (stream.threadId === activeThreadId) {
          updateLiveStreamRowInPlace();
        }
      }
    } catch {
      // ignore malformed thinking frame
    }
  });

  es.addEventListener('stream.delta', (ev) => {
    try {
      const frame = JSON.parse(String((ev as MessageEvent).data)) as {
        requestId: string;
        threadId: string;
        kind: 'thinking' | 'content';
        delta: string;
      };
      const stream =
        activeStreamsByRequestId.get(frame.requestId) ||
        activeThreadStreams.get(frame.threadId);
      if (!stream) return;

      if (frame.kind === 'thinking') {
        stream.streamingThinkingMd += frame.delta;
      } else {
        stream.streamingContentMd += frame.delta;
      }
      if (stream.threadId === activeThreadId) {
        updateLiveStreamRowInPlace();
      }
    } catch {
      // ignore malformed delta
    }
  });

  es.addEventListener('task.activity', (ev) => {
    try {
      const frame = JSON.parse(String((ev as MessageEvent).data)) as {
        taskId: string;
        stream: string;
        chunk: string;
        timestamp: number;
      };
      // Only surface human-readable Agent reasoning (`thinking`); raw shell stdout/stderr noise belongs in local logs
      if (frame.stream !== 'thinking') return;
      const prev = liveTaskActivity.get(frame.taskId)?.text || '';
      const combined = `${prev}${frame.chunk}`.slice(-500);
      liveTaskActivity.set(frame.taskId, {
        text: combined,
        updatedAt: frame.timestamp,
      });
      updateLiveTickerInPlace(frame.taskId);
    } catch {
      // ignore malformed activity frame
    }
  });

  // Granular SSE state patching: background tasks NEVER trigger full-page or other-conversation DOM refreshes
  es.addEventListener('machine.updated', (ev) => {
    try {
      const { machine } = JSON.parse(String((ev as MessageEvent).data)) as { machine: MachineRecord };
      const idx = state.machines.findIndex((m) => m.machineId === machine.machineId);
      if (idx !== -1) state.machines[idx] = machine;
      else state.machines.push(machine);
      renderSidebar();
      renderStageHeader();
      const dlg = document.getElementById('settings-dialog') as HTMLDialogElement | null;
      if (dlg?.open && !editingMachineId) renderSettingsMachinesList();
      if (inspectorOpen && inspectorLoadedTaskId) {
        const curTask = state.tasks.find((t) => t.taskId === inspectorLoadedTaskId);
        if (isMachineDataCompliantForTask(curTask)) {
          closeInspectorPane(false);
        }
      }
    } catch {
      // ignore
    }
  });

  es.addEventListener('project.updated', (ev) => {
    try {
      const { project } = JSON.parse(String((ev as MessageEvent).data)) as { project: ProjectRecord };
      const idx = state.projects.findIndex((p) => p.projectId === project.projectId);
      if (idx !== -1) state.projects[idx] = project;
      else state.projects.push(project);
      renderSidebar();
      renderStageHeader();
    } catch {
      // ignore
    }
  });

  es.addEventListener('conversation.updated', (ev) => {
    try {
      const { conversation } = JSON.parse(String((ev as MessageEvent).data)) as {
        conversation: ConversationRecord;
      };
      const idx = state.conversations.findIndex((c) => c.conversationId === conversation.conversationId);
      if (idx !== -1) state.conversations[idx] = conversation;
      else state.conversations.unshift(conversation);
      state.conversations.sort((a, b) => b.updatedAt - a.updatedAt);
      renderSidebar();
      if (conversation.conversationId === activeThreadId) {
        renderStageHeader();
      }
    } catch {
      // ignore
    }
  });

  es.addEventListener('conversation.deleted', (ev) => {
    try {
      const { conversationId } = JSON.parse(String((ev as MessageEvent).data)) as {
        conversationId: string;
      };
      const removedTaskIds = new Set(
        state.tasks.filter((t) => t.originConversationId === conversationId).map((t) => t.taskId),
      );
      state.conversations = state.conversations.filter((c) => c.conversationId !== conversationId);
      state.tasks = state.tasks.filter(
        (t) =>
          t.originConversationId !== conversationId &&
          !(t.parentTaskId && removedTaskIds.has(t.parentTaskId)),
      );
      if (activeThreadId === conversationId || removedTaskIds.has(activeThreadId)) {
        startNewConversation();
      } else {
        renderSidebar();
        renderStageHeader();
      }
    } catch {
      // ignore
    }
  });

  es.addEventListener('task.deleted', (ev) => {
    try {
      const { taskId } = JSON.parse(String((ev as MessageEvent).data)) as { taskId: string };
      state.tasks = state.tasks.filter((t) => t.taskId !== taskId);
      activeChildTasks = activeChildTasks.filter((t) => t.taskId !== taskId);
      if (activeThreadId === taskId) {
        startNewConversation();
      } else {
        renderSidebar();
        renderStageHeader();
      }
    } catch {
      // ignore
    }
  });

  es.addEventListener('task.updated', (ev) => {
    try {
      const { task } = JSON.parse(String((ev as MessageEvent).data)) as { task: TaskRecord };
      retryingTaskIds.delete(task.taskId);
      const idx = state.tasks.findIndex((t) => t.taskId === task.taskId);
      if (idx !== -1) state.tasks[idx] = task;
      else state.tasks.unshift(task);
      state.tasks.sort((a, b) => b.updatedAt - a.updatedAt);

      renderSidebar();
      renderStageHeader();
      patchInlineTaskCardsInPlace(task);

      if (task.parentTaskId === activeThreadId) {
        const cIdx = activeChildTasks.findIndex((c) => c.taskId === task.taskId);
        if (cIdx !== -1) activeChildTasks[cIdx] = task;
        else activeChildTasks.push(task);
        renderMessages();
      }

      if (task.taskId === activeThreadId) {
        if (task.status === 'running') {
          if (inspectorOpen) closeInspectorPane(false);
          inspectorDiffCache = null;
          inspectorLoadedTaskId = null;
        }
        void apiFetch(`/api/v1/tasks/${encodeURIComponent(activeThreadId)}`).then(async (r) => {
          if (r.ok && activeThreadId === task.taskId) {
            const detail = (await r.json()) as {
              milestones: MilestoneRecord[];
              sessions: AgentSessionSummary[];
              childTasks?: TaskRecord[];
            };
            activeTaskMilestones = detail.milestones;
            activeTaskSessions = detail.sessions;
            activeChildTasks = detail.childTasks ?? [];
            renderStageHeader();
            renderMessages();
            if (
              task.status === 'done' &&
              (task.diffStat?.filesChanged ?? 0) > 0 &&
              window.innerWidth >= 1160 &&
              !inspectorOpen &&
              !inspectorDismissedTasks.has(activeThreadId)
            ) {
              inspectorDiffCache = null;
              await openInspectorPane(activeThreadId);
            }
          }
        });
      }
    } catch {
      // ignore
    }
  });

  es.addEventListener('milestone.created', (ev) => {
    try {
      const { milestone } = JSON.parse(String((ev as MessageEvent).data)) as {
        milestone: MilestoneRecord & { taskId: string };
      };
      const inlineCache = inlineTaskDetailsCache.get(milestone.taskId);
      if (inlineCache && !inlineCache.milestones.some((m) => m.id === milestone.id)) {
        inlineCache.milestones.push(milestone);
      }
      const inlineTask = state.tasks.find((t) => t.taskId === milestone.taskId);
      if (inlineTask) {
        patchInlineTaskCardsInPlace(inlineTask);
      }
      const cached = threadCache.get(milestone.taskId);
      if (cached && !cached.milestones.some((m) => m.id === milestone.id)) {
        cached.milestones.push(milestone);
      }
      // Background task milestone -> do NOT touch current conversation or scroll!
      if (milestone.taskId !== activeThreadId) return;
      if (!activeTaskMilestones.some((m) => m.id === milestone.id)) {
        activeTaskMilestones.push(milestone);
      }
      patchBottomLiveExecutionInPlace();
    } catch {
      // ignore
    }
  });

  es.addEventListener('auth_session', ev => {
    const { id, threadId } = JSON.parse((ev as MessageEvent).data);
    if (threadId === activeThreadId) {
      void document.querySelector<HTMLElement & { refresh(): Promise<void> }>(`dva-auth[data-id="${CSS.escape(id)}"]`)?.refresh();
    }
  });

  es.addEventListener('message.created', (ev) => {
    try {
      const { message } = JSON.parse(String((ev as MessageEvent).data)) as {
        message: ThreadMessageRecord;
      };
      if (message.role === 'assistant' && message.meta?.kind === 'result') {
        const detail = inlineTaskDetailsCache.get(message.threadId);
        if (detail && !detail.results.some((msg) => msg.messageId === message.messageId)) {
          detail.results.push(message);
          const task = state.tasks.find((t) => t.taskId === message.threadId);
          if (task) patchTaskReports(task);
        }
      }
      const cached = threadCache.get(message.threadId);
      if (cached && !cached.messages.some((m) => m.messageId === message.messageId)) {
        cached.messages.push(message);
      }
      // While actively streaming this exact thread, wait for finally morph so #live-stream-row transitions seamlessly
      if (activeThreadStreams.has(message.threadId)) return;
      // Message on another thread -> do NOT refresh or disturb current view!
      if (message.threadId !== activeThreadId) return;
      if (!activeMessages.some((m) => m.messageId === message.messageId)) {
        activeMessages.push(message);
        renderMessages();
      }
    } catch {
      // ignore
    }
  });

  es.addEventListener('interaction.created', (ev) => {
    try {
      const { interaction } = JSON.parse(String((ev as MessageEvent).data)) as {
        interaction: InteractionRecord;
      };
      if (!state.pendingInteractions.some((i) => i.interactionId === interaction.interactionId)) {
        state.pendingInteractions.push(interaction);
      }
      renderSidebar();
      renderStageHeader();
      if (interaction.taskId === activeThreadId) renderMessages();
      const hitlTask = state.tasks.find((t) => t.taskId === interaction.taskId);
      if (hitlTask) patchInlineTaskCardsInPlace(hitlTask);
    } catch {
      // ignore
    }
  });

  es.addEventListener('interaction.updated', (ev) => {
    try {
      const { interaction } = JSON.parse(String((ev as MessageEvent).data)) as {
        interaction: InteractionRecord;
      };
      state.pendingInteractions = state.pendingInteractions.filter(
        (i) => i.interactionId !== interaction.interactionId,
      );
      if (interaction.status === 'pending' || interaction.status === 'parked_safety') {
        state.pendingInteractions.push(interaction);
      }
      renderSidebar();
      renderStageHeader();
      if (interaction.taskId === activeThreadId) renderMessages();
      const hitlTask = state.tasks.find((t) => t.taskId === interaction.taskId);
      if (hitlTask) patchInlineTaskCardsInPlace(hitlTask);
    } catch {
      // ignore
    }
  });

  es.addEventListener('audit.created', (ev) => {
    try {
      const { audit } = JSON.parse(String((ev as MessageEvent).data)) as {
        audit: SecurityAuditRecord;
      };
      if (!securityAuditCache.some((a) => a.id === audit.id)) {
        securityAuditCache.unshift(audit);
        if (securityAuditCache.length > 150) securityAuditCache.length = 150;
        if (audit.action === 'task.dispatched') securityStats24h.taskEvents++;
        if (audit.category === 'command' || audit.category === 'file') {
          securityStats24h.clientActions++;
        }
        if (audit.severity === 'warn' || audit.severity === 'critical') {
          securityStats24h.alertsCount++;
        }
        const dlg = document.getElementById('settings-dialog') as HTMLDialogElement | null;
        if (dlg?.open) renderSecurityMonitorView();
      }
    } catch {
      // ignore
    }
  });

  es.addEventListener('notification.created', (ev) => {
    try {
      const { notification, unreadCount } = JSON.parse(String((ev as MessageEvent).data)) as {
        notification: NotificationItem;
        unreadCount: number;
      };
      const idx = notificationsCache.findIndex(
        (n) => n.notificationId === notification.notificationId,
      );
      if (idx !== -1) notificationsCache[idx] = notification;
      else notificationsCache.unshift(notification);
      if (notificationsCache.length > 100) notificationsCache.length = 100;
      unreadNotificationCount = typeof unreadCount === 'number' ? unreadCount : unreadNotificationCount + 1;
      if (notification.priority === 'P0' && notification.status === 'unread') {
        p0UnreadNotificationCount = Math.max(1, p0UnreadNotificationCount + 1);
      }
      renderNotificationBellBadge();
      if (isNotificationsPopoverOpen()) renderNotificationsList();
    } catch {
      // ignore
    }
  });

  es.addEventListener('notification.updated', (ev) => {
    try {
      const { notification, unreadCount } = JSON.parse(String((ev as MessageEvent).data)) as {
        notification: NotificationItem;
        unreadCount: number;
      };
      const idx = notificationsCache.findIndex(
        (n) => n.notificationId === notification.notificationId,
      );
      if (idx !== -1) notificationsCache[idx] = notification;
      else notificationsCache.unshift(notification);
      unreadNotificationCount = typeof unreadCount === 'number' ? unreadCount : unreadNotificationCount;
      recomputeP0UnreadCount();
      renderNotificationBellBadge();
      if (isNotificationsPopoverOpen()) renderNotificationsList();
    } catch {
      // ignore
    }
  });

  es.addEventListener('notifications.read_all', () => {
    notificationsCache = notificationsCache.map((n) => ({
      ...n,
      status: 'read',
      readAt: n.readAt ?? Date.now(),
    }));
    unreadNotificationCount = 0;
    p0UnreadNotificationCount = 0;
    renderNotificationBellBadge();
    if (isNotificationsPopoverOpen()) renderNotificationsList();
  });

  es.addEventListener('config.updated', () => {
    void apiFetch('/api/v1/state').then(async (r) => {
      if (!r.ok) return;
      const data = (await r.json()) as AppState;
      state.brainSummary = data.brainSummary;
      state.brainRuntime = data.brainRuntime;
      if (data.brainProviders) {
        state.brainProviders = data.brainProviders;
        modelProvidersCache = data.brainProviders;
      }
      if (data.brainSummary?.routerProvider) {
        savedRouterProvider = data.brainSummary.routerProvider;
      }
      renderComposerModelBadge();
      renderModelRuntimeCard();
      if (data.assistant) applyAssistantIdentity(data.assistant);
      else if (data.avatarUrl) applyDvaAvatar(data.avatarUrl);
    });
  });

  es.addEventListener('memory.updated', () => {
    const dlg = document.getElementById('settings-dialog') as HTMLDialogElement | null;
    if (dlg?.open) {
      void apiFetch('/api/v1/context').then(async (r) => {
        if (!r.ok) return;
        const ctx = (await r.json()) as { memorySummary?: MemorySummarySnapshot };
        if (ctx.memorySummary) renderSettingsEvolutionEntry(ctx.memorySummary);
      });
    }
  });

  es.addEventListener('notification.async_completion', (ev) => {
    try {
      const frame = JSON.parse(String((ev as MessageEvent).data)) as { voiceBrief?: string | null };
      if (frame.voiceBrief) announceScreenReader(frame.voiceBrief);
    } catch {
      // ignore
    }
  });
}

async function refreshAll(): Promise<void> {
  const res = await apiFetch('/api/v1/state');
  if (!res.ok) return;
  const data = (await res.json()) as AppState;
  state.machines = data.machines;
  state.projects = data.projects;
  state.tasks = data.tasks;
  state.conversations = data.conversations || [];
  state.pendingInteractions = data.pendingInteractions;
  if (typeof data.unreadNotificationCount === 'number') {
    unreadNotificationCount = data.unreadNotificationCount;
  }
  if (typeof data.p0UnreadNotificationCount === 'number') {
    p0UnreadNotificationCount = data.p0UnreadNotificationCount;
  }
  renderNotificationBellBadge();
  state.brainSummary = data.brainSummary;
  state.brainRuntime = data.brainRuntime;
  if (data.brainProviders) {
    state.brainProviders = data.brainProviders;
    if (modelProvidersCache.length === 0) {
      modelProvidersCache = data.brainProviders;
    }
  }
  if (data.brainSummary?.routerProvider) {
    savedRouterProvider = data.brainSummary.routerProvider;
  }
  if (data.assistant) applyAssistantIdentity(data.assistant);
  else if (data.avatarUrl) applyDvaAvatar(data.avatarUrl);

  renderSidebar();
  renderStageHeader();
  await loadActiveThreadConversation();
  scheduleBackgroundPrefetch();

  if (isTaskThread()) {
    const curTask = state.tasks.find((t) => t.taskId === activeThreadId);
    if (curTask?.status === 'running') {
      if (inspectorOpen) closeInspectorPane(false);
      inspectorDiffCache = null;
      inspectorLoadedTaskId = null;
    } else if (
      curTask?.status === 'done' &&
      (curTask.diffStat?.filesChanged ?? 0) > 0 &&
      window.innerWidth >= 1160 &&
      !inspectorOpen &&
      !inspectorDismissedTasks.has(activeThreadId)
    ) {
      inspectorDiffCache = null;
      await openInspectorPane(activeThreadId);
    }
  }
}

function setupSidebarResizer(): void {
  const shell = document.getElementById('workspace-shell') as HTMLElement | null;
  const resizer = document.getElementById('sidebar-resizer') as HTMLElement | null;
  if (!shell || !resizer) return;

  const MIN_W = 188;
  const DEFAULT_W = 264;
  const clampWidth = (w: number) => Math.round(Math.max(MIN_W, Math.min(w, Math.min(540, window.innerWidth * 0.5))));

  const applyWidth = (w: number, persist: boolean = false) => {
    const clamped = clampWidth(w);
    shell.style.setProperty('--sidebar-width', `${clamped}px`);
    if (persist) {
      localStorage.setItem('dva_sidebar_width', String(clamped));
    }
  };

  const savedRaw = Number(localStorage.getItem('dva_sidebar_width') || '');
  if (Number.isFinite(savedRaw) && savedRaw >= MIN_W) {
    applyWidth(savedRaw, false);
  }

  let dragging = false;
  resizer.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    dragging = true;
    resizer.setPointerCapture(ev.pointerId);
    shell.classList.add('is-resizing');
    ev.preventDefault();
  });

  resizer.addEventListener('pointermove', (ev) => {
    if (!dragging) return;
    applyWidth(ev.clientX, false);
  });

  const endDrag = (ev: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    shell.classList.remove('is-resizing');
    if (resizer.hasPointerCapture(ev.pointerId)) {
      resizer.releasePointerCapture(ev.pointerId);
    }
    applyWidth(ev.clientX, true);
  };

  resizer.addEventListener('pointerup', endDrag);
  resizer.addEventListener('pointercancel', endDrag);

  resizer.addEventListener('dblclick', () => {
    applyWidth(DEFAULT_W, true);
  });

  resizer.addEventListener('keydown', (ev) => {
    const current = parseInt(getComputedStyle(shell).getPropertyValue('--sidebar-width'), 10) || DEFAULT_W;
    if (ev.key === 'ArrowLeft') {
      ev.preventDefault();
      applyWidth(current - 16, true);
    } else if (ev.key === 'ArrowRight') {
      ev.preventDefault();
      applyWidth(current + 16, true);
    }
  });
}

function syncLoginDialogUi(
  mode: 'email_otp' | 'bootstrap_token',
  ttlDays: number = 7,
  maskedEmails: string[] = [],
): void {
  currentAuthMode = mode;
  const emailFlow = document.getElementById('login-email-flow');
  const bootstrapForm = document.getElementById('login-form');
  const captionEl = document.getElementById('login-ttl-caption');
  const emailInp = document.getElementById('login-email-input') as HTMLInputElement | null;
  const errEl = document.getElementById('login-error');

  if (errEl) errEl.hidden = true;
  if (emailFlow) emailFlow.hidden = mode !== 'email_otp';
  if (bootstrapForm) bootstrapForm.hidden = mode === 'email_otp';
  if (captionEl) {
    captionEl.textContent =
      mode === 'email_otp'
        ? `仅允许管理员白名单邮箱登录 · 验证后保存 ${ttlDays} 天登录态`
        : '配置 SMTP 后静态口令将自动停用并切换为邮箱验证码登录';
  }
  if (emailInp) {
    if (otpPendingEmail && !emailInp.value) emailInp.value = otpPendingEmail;
    if (maskedEmails.length > 0) {
      emailInp.placeholder = `输入白名单邮箱 · ${maskedEmails.join(' / ')}`;
    }
  }
}

async function openLoginDialog(): Promise<void> {
  const dlg = document.getElementById('login-dialog') as HTMLDialogElement | null;
  if (!dlg) return;
  try {
    const r = await fetch(apiUrl('/api/v1/auth/status'), { credentials: 'same-origin' });
    if (r.ok) {
      const st = (await r.json()) as {
        authMode?: 'email_otp' | 'bootstrap_token';
        sessionTtlDays?: number;
        maskedAllowedEmails?: string[];
        assistant?: Partial<AssistantIdentity>;
        avatarUrl?: string;
      };
      if (st.assistant) applyAssistantIdentity(st.assistant);
      else if (st.avatarUrl) applyDvaAvatar(st.avatarUrl);
      syncLoginDialogUi(
        st.authMode || 'email_otp',
        st.sessionTtlDays || 7,
        st.maskedAllowedEmails || [],
      );
    }
  } catch {
    // keep current mode
  }
  if (!dlg.open) dlg.showModal();
}

function setOtpStep(step: 'email' | 'code'): void {
  const stepEmail = document.getElementById('login-step-email');
  const stepCode = document.getElementById('login-step-code');
  const errEl = document.getElementById('login-error');
  if (errEl) errEl.hidden = true;
  if (stepEmail) stepEmail.hidden = step !== 'email';
  if (stepCode) stepCode.hidden = step !== 'code';
  if (step === 'code') {
    const hint = document.getElementById('otp-sent-hint');
    if (hint) hint.textContent = `验证码已发送至 ${otpPendingEmail}`;
    const otpInp = document.getElementById('login-otp-input') as HTMLInputElement | null;
    if (otpInp) {
      otpInp.value = '';
      otpInp.focus();
    }
  } else {
    (document.getElementById('login-email-input') as HTMLInputElement | null)?.focus();
  }
}

function startOtpCooldown(seconds: number): void {
  if (otpResendTimer) window.clearInterval(otpResendTimer);
  otpResendRemainSec = seconds;
  const resendBtn = document.getElementById('btn-resend-otp') as HTMLButtonElement | null;
  const update = () => {
    if (!resendBtn) return;
    if (otpResendRemainSec > 0) {
      resendBtn.disabled = true;
      resendBtn.textContent = `${otpResendRemainSec}s 后重发`;
    } else {
      resendBtn.disabled = false;
      resendBtn.textContent = '重新发送';
      if (otpResendTimer) {
        window.clearInterval(otpResendTimer);
        otpResendTimer = null;
      }
    }
  };
  update();
  otpResendTimer = window.setInterval(() => {
    otpResendRemainSec = Math.max(0, otpResendRemainSec - 1);
    update();
  }, 1000);
}

function auditSeverityDotClass(sev: SecurityAuditRecord['severity']): string {
  if (sev === 'critical') return 'failed';
  if (sev === 'warn') return 'waiting_hitl';
  return 'done';
}

function renderSecurityMonitorView(): void {
  const tasksEl = document.getElementById('sec-stat-tasks');
  const actionsEl = document.getElementById('sec-stat-actions');
  const sessionsEl = document.getElementById('sec-stat-sessions');
  const alertsEl = document.getElementById('sec-stat-alerts');
  if (tasksEl) tasksEl.textContent = String(securityStats24h.taskEvents);
  if (actionsEl) actionsEl.textContent = String(securityStats24h.clientActions);
  if (sessionsEl) sessionsEl.textContent = String(securitySessionsCache.length);
  if (alertsEl) alertsEl.textContent = String(securityStats24h.alertsCount);

  for (const btn of document.querySelectorAll<HTMLButtonElement>('#audit-filter-bar [data-audit-cat]')) {
    btn.classList.toggle('active', btn.dataset.auditCat === activeAuditFilter);
  }

  const listEl = document.getElementById('security-audits-list');
  if (listEl) {
    const filtered =
      activeAuditFilter === 'all'
        ? securityAuditCache
        : securityAuditCache.filter((a) => a.category === activeAuditFilter);

    if (filtered.length === 0) {
      listEl.innerHTML = `<div class="muted-text" style="padding:0.65rem 0.85rem">暂无匹配的操作审计记录</div>`;
    } else {
      listEl.innerHTML = filtered
        .slice(0, 60)
        .map((a) => {
          const metaParts = [a.actor, a.ipAddress].filter(Boolean).join(' · ');
          return `<div class="audit-row">
            <span class="status-dot ${auditSeverityDotClass(a.severity)}"></span>
            <span class="audit-time">${escapeHtml(formatShortTime(a.createdAt))}</span>
            <span class="audit-summary">${escapeHtml(a.summary)}</span>
            ${metaParts ? `<span class="audit-meta">${escapeHtml(metaParts)}</span>` : ''}
          </div>`;
        })
        .join('');
    }
  }

  const sessListEl = document.getElementById('security-sessions-list');
  if (sessListEl) {
    if (securitySessionsCache.length === 0) {
      sessListEl.innerHTML = `<div class="mini-item">当前无持久化浏览器会话</div>`;
    } else {
      sessListEl.innerHTML = securitySessionsCache
        .map((s) => {
          const remainDays = Math.max(
            1,
            Math.ceil((s.expiresAt - Date.now()) / (24 * 3600 * 1000)),
          );
          const who = [s.email || s.label, s.email ? s.label : '', s.ipAddress]
            .filter(Boolean)
            .join(' · ');
          return `<div class="mini-item row-between">
            <div>
              <div><strong>${escapeHtml(who)}</strong></div>
              <div class="muted-text">剩余 ${remainDays} 天有效 · 最近活跃 ${escapeHtml(formatShortTime(s.lastSeenAt))}</div>
            </div>
            ${
              s.isCurrent
                ? `<span class="status-chip is-done">当前设备</span>`
                : `<button type="button" class="btn-ghost" data-revoke-session="${escapeHtml(s.sessionId)}">踢出</button>`
            }
          </div>`;
        })
        .join('');
    }
  }
}

function recomputeP0UnreadCount(): void {
  p0UnreadNotificationCount = notificationsCache.filter(
    (n) => n.status === 'unread' && n.priority === 'P0',
  ).length;
}

function renderNotificationBellBadge(): void {
  const badge = document.getElementById('notif-bell-badge');
  if (!badge) return;
  if (unreadNotificationCount <= 0) {
    badge.hidden = true;
    badge.classList.remove('is-p0');
    return;
  }
  badge.hidden = false;
  badge.textContent = unreadNotificationCount > 99 ? '99+' : String(unreadNotificationCount);
  badge.classList.toggle('is-p0', p0UnreadNotificationCount > 0);
}

function isNotificationsPopoverOpen(): boolean {
  const pop = document.getElementById('notifications-popover');
  if (!pop) return false;
  try {
    if (pop.matches(':popover-open')) return true;
  } catch {
    // fallback for browsers without :popover-open
  }
  return pop.classList.contains(':popover-open');
}

function closeNotificationsPopover(): void {
  const pop = document.getElementById('notifications-popover') as (HTMLElement & { hidePopover?: () => void }) | null;
  if (!pop) return;
  if (typeof pop.hidePopover === 'function') {
    try {
      if (isNotificationsPopoverOpen()) pop.hidePopover();
    } catch {
      // ignore
    }
  }
  pop.classList.remove(':popover-open');
}

function openNotificationsPopover(): void {
  const pop = document.getElementById('notifications-popover') as (HTMLElement & { showPopover?: () => void }) | null;
  if (!pop) return;
  renderNotificationsList();
  if (typeof pop.showPopover === 'function') {
    try {
      if (!isNotificationsPopoverOpen()) pop.showPopover();
    } catch {
      pop.classList.add(':popover-open');
    }
  } else {
    pop.classList.add(':popover-open');
  }
  void loadNotifications();
}

async function loadNotifications(): Promise<void> {
  const res = await apiFetch('/api/v1/notifications?limit=60');
  if (!res.ok) return;
  const data = (await res.json()) as {
    notifications?: NotificationItem[];
    unreadCount?: number;
    p0UnreadCount?: number;
  };
  if (Array.isArray(data.notifications)) {
    notificationsCache = data.notifications;
  }
  if (typeof data.unreadCount === 'number') unreadNotificationCount = data.unreadCount;
  if (typeof data.p0UnreadCount === 'number') p0UnreadNotificationCount = data.p0UnreadCount;
  renderNotificationBellBadge();
  renderNotificationsList();
}

function formatNotifSourceLabel(source: string): string {
  switch (source) {
    case 'long_task':
      return '研发任务';
    case 'live_service':
      return '实盘巡检';
    case 'node_health':
      return '设备健康';
    case 'daily_digest':
      return '每日简报';
    default:
      return '系统';
  }
}

function renderNotificationsList(): void {
  for (const btn of document.querySelectorAll<HTMLButtonElement>('#notif-filter-bar [data-notif-filter]')) {
    btn.classList.toggle('active', btn.dataset.notifFilter === activeNotifFilter);
  }

  const listEl = document.getElementById('notifications-list');
  if (!listEl) return;

  const filtered = notificationsCache.filter((n) => {
    if (activeNotifFilter === 'unread') return n.status === 'unread';
    if (activeNotifFilter === 'P0') return n.priority === 'P0';
    if (activeNotifFilter === 'P1') return n.priority === 'P1';
    return true;
  });

  if (filtered.length === 0) {
    listEl.innerHTML = `<div class="notif-empty">${
      activeNotifFilter === 'unread' ? '当前没有未读通知' : '暂无主动通知记录'
    }</div>`;
    return;
  }

  listEl.innerHTML = filtered
    .slice(0, 50)
    .map((n) => {
      const isRecovery = n.eventType === 'recovery';
      const prioClass = isRecovery
        ? 'is-recovery'
        : n.priority === 'P0'
          ? 'is-p0'
          : n.priority === 'P1'
            ? 'is-p1'
            : 'is-p2';
      const prioLabel =
        n.eventType === 'digest'
          ? '每日简报'
          : isRecovery
            ? '已恢复'
            : n.priority === 'P0'
              ? 'P0 告警'
              : n.priority === 'P1'
                ? 'P1 进展'
                : 'P2 巡检';
      const mergedTag = n.mergedCount > 1 ? `<span>×${n.mergedCount}</span>` : '';
      const deferredTag =
        n.deliveryState === 'deferred_quiet' ? `<span>免打扰顺延</span>` : '';
      const kvHtml =
        n.statusItems && n.statusItems.length > 0
          ? `<div class="notif-status-kv">${n.statusItems
              .slice(0, 4)
              .map(
                (item) =>
                  `<div class="notif-status-row"><span>${escapeHtml(item.label)}</span><span>${escapeHtml(item.value)}</span></div>`,
              )
              .join('')}</div>`
          : '';
      const hasAction = Boolean(
        n.targetInteractionId || n.targetThreadId || n.targetTaskId || n.actionUrl,
      );
      const actionLabel = n.actionLabel?.trim() || '打开处理';

      return `<article class="notif-card${n.status === 'unread' ? ' is-unread' : ''}${n.priority === 'P0' ? ' is-p0' : ''}" data-notif-id="${escapeHtml(n.notificationId)}">
        <div class="notif-card-head">
          ${n.status === 'unread' ? `<span class="status-dot ${n.priority === 'P0' ? 'failed' : 'running'}"></span>` : ''}
          <span class="notif-prio-pill ${prioClass}">${escapeHtml(prioLabel)}</span>
          ${n.eventType === 'digest' ? '' : `<span>${escapeHtml(formatNotifSourceLabel(n.source))}</span>`}
          ${mergedTag}
          ${deferredTag}
          <span class="notif-card-time">${escapeHtml(formatShortTime(n.updatedAt || n.createdAt))}</span>
        </div>
        <div class="notif-card-title">${escapeHtml(n.title)}</div>
        <div class="notif-card-conclusion">${escapeHtml(n.conclusion)}</div>
        ${kvHtml}
        <div class="notif-card-actions">
          ${
            hasAction
              ? `<button type="button" class="toolbar-btn primary-tint btn-xs" data-notif-open="${escapeHtml(n.notificationId)}">${escapeHtml(actionLabel)}</button>`
              : ''
          }
          ${
            n.status === 'unread'
              ? `<button type="button" class="toolbar-btn btn-xs" data-notif-read="${escapeHtml(n.notificationId)}">已读</button>`
              : ''
          }
          <button type="button" class="notif-feedback-btn${n.feedback === 'mute_similar' ? ' is-active' : ''}" data-notif-fb="mute_similar" data-notif-fb-id="${escapeHtml(n.notificationId)}">${
            n.feedback === 'mute_similar' ? '已静音此类' : '不再提醒此类'
          }</button>
          <button type="button" class="notif-feedback-btn${n.feedback === 'raise_priority' ? ' is-active' : ''}" data-notif-fb="raise_priority" data-notif-fb-id="${escapeHtml(n.notificationId)}">${
            n.feedback === 'raise_priority' ? '已提高关注' : '提高关注度'
          }</button>
        </div>
      </article>`;
    })
    .join('');
}

function renderNotificationsSettingsView(): void {
  const cfg = notifSettingsCache;
  if (!cfg) return;

  const masterEl = document.getElementById('notif-master-enabled') as HTMLInputElement | null;
  if (masterEl) masterEl.checked = cfg.enabled;
  const quietEnabledEl = document.getElementById('notif-quiet-enabled') as HTMLInputElement | null;
  if (quietEnabledEl) quietEnabledEl.checked = cfg.quietHours.enabled;
  const quietStartEl = document.getElementById('notif-quiet-start') as HTMLInputElement | null;
  if (quietStartEl) quietStartEl.value = cfg.quietHours.start || '23:00';
  const quietEndEl = document.getElementById('notif-quiet-end') as HTMLInputElement | null;
  if (quietEndEl) quietEndEl.value = cfg.quietHours.end || '08:00';
  const digestEnabledEl = document.getElementById('notif-digest-enabled') as HTMLInputElement | null;
  if (digestEnabledEl) digestEnabledEl.checked = cfg.dailyDigest.enabled;
  const digestTimeEl = document.getElementById('notif-digest-time') as HTMLInputElement | null;
  if (digestTimeEl) digestTimeEl.value = cfg.dailyDigest.time || '22:00';
  const readCooldownEl = document.getElementById('notif-read-cooldown-sec') as HTMLSelectElement | null;
  if (readCooldownEl) {
    const sec = String(cfg.readCooldownSec || 21600);
    if (!Array.from(readCooldownEl.options).some((opt) => opt.value === sec)) {
      const opt = document.createElement('option');
      opt.value = sec;
      const hrs = Math.round((Number(sec) / 3600) * 10) / 10;
      opt.textContent = hrs >= 1 ? `${hrs} 小时` : `${Math.round(Number(sec) / 60)} 分钟`;
      readCooldownEl.appendChild(opt);
    }
    readCooldownEl.value = sec;
  }

  const emailEnabledEl = document.getElementById('notif-email-enabled') as HTMLInputElement | null;
  if (emailEnabledEl) emailEnabledEl.checked = cfg.emailChannel.enabled;
  const useSecEl = document.getElementById('notif-email-use-sec-smtp') as HTMLInputElement | null;
  if (useSecEl) useSecEl.checked = cfg.emailChannel.useSecuritySmtp;
  const rcptEl = document.getElementById('notif-email-recipients') as HTMLInputElement | null;
  if (rcptEl) rcptEl.value = (cfg.emailChannel.recipients || []).join(', ');
  const hostEl = document.getElementById('notif-smtp-host') as HTMLInputElement | null;
  if (hostEl) hostEl.value = cfg.emailChannel.smtp.host || '';
  const portEl = document.getElementById('notif-smtp-port') as HTMLInputElement | null;
  if (portEl) portEl.value = String(cfg.emailChannel.smtp.port || 465);
  const userEl = document.getElementById('notif-smtp-user') as HTMLInputElement | null;
  if (userEl) userEl.value = cfg.emailChannel.smtp.user || '';
  const secureEl = document.getElementById('notif-smtp-secure') as HTMLInputElement | null;
  if (secureEl) secureEl.checked = Boolean(cfg.emailChannel.smtp.secure);
  const passEl = document.getElementById('notif-smtp-pass') as HTMLInputElement | null;
  if (passEl) {
    passEl.value = '';
    notifSmtpPassEdited = false;
  }
  const passHint = document.getElementById('notif-smtp-pass-hint');
  if (passHint) {
    passHint.textContent = cfg.emailChannel.smtp.hasPass
      ? `已存 ${cfg.emailChannel.smtp.maskedPass}`
      : cfg.emailChannel.securitySmtpAvailable && cfg.emailChannel.useSecuritySmtp
        ? '将复用安全设置 SMTP'
        : '';
  }

  const smtpDot = document.getElementById('notif-smtp-status-dot');
  const smtpLabel = document.getElementById('notif-smtp-status-label');
  if (smtpDot && smtpLabel) {
    const ready = Boolean(cfg.emailChannel.effectiveSmtpReady);
    smtpDot.className = `status-dot ${ready ? 'online' : 'offline'}`;
    smtpLabel.textContent = ready
      ? cfg.emailChannel.effectiveSmtpSource === 'security'
        ? '已就绪 · 复用安全通道'
        : '已就绪'
      : '未配置';
  }

  const rulesEl = document.getElementById('notif-rules-list');
  if (rulesEl) {
    rulesEl.innerHTML = cfg.rules
      .map((rule) => {
        const isWorkReserved = rule.scope === 'work';
        const scopeLabel = isWorkReserved ? 'Pro 公司 · 预留' : 'Air 个人';
        let paramsHtml = '';
        if (rule.source === 'long_task' && !isWorkReserved) {
          const stallMin = Number(rule.config.stallMinutes ?? 15);
          paramsHtml = `<div class="notif-rule-params">
            <label>卡死告警阈值（分钟）
              <input type="number" min="3" max="120" value="${escapeHtml(String(stallMin))}" data-rule-param="${escapeHtml(rule.id)}" data-param-key="stallMinutes">
            </label>
          </div>`;
        } else if (rule.source === 'live_service' && !isWorkReserved) {
          const svcName = String(rule.config.serviceName ?? 'odysseus-live');
          const procPat = String(rule.config.processPattern ?? 'odysseus-live');
          const healthUrl = String(rule.config.healthUrl ?? '');
          const signalPath = String(rule.config.signalFilePath ?? '');
          const maxAge = Number(rule.config.maxSignalAgeMinutes ?? 20);
          const reqAlways = Boolean(rule.config.requireAlwaysRunning);
          paramsHtml = `<div class="notif-rule-params">
            <label>服务名称
              <input type="text" value="${escapeHtml(svcName)}" data-rule-param="${escapeHtml(rule.id)}" data-param-key="serviceName">
            </label>
            <label>进程匹配关键词
              <input type="text" value="${escapeHtml(procPat)}" data-rule-param="${escapeHtml(rule.id)}" data-param-key="processPattern">
            </label>
            <label>健康检查 URL（可选）
              <input type="url" value="${escapeHtml(healthUrl)}" placeholder="http://127.0.0.1:8080/health" data-rule-param="${escapeHtml(rule.id)}" data-param-key="healthUrl">
            </label>
            <label>信号/心跳文件路径（可选）
              <input type="text" value="${escapeHtml(signalPath)}" placeholder="~/.odysseus/heartbeat.log" data-rule-param="${escapeHtml(rule.id)}" data-param-key="signalFilePath">
            </label>
            <label>信号超时阈值（分钟）
              <input type="number" min="1" max="240" value="${escapeHtml(String(maxAge))}" data-rule-param="${escapeHtml(rule.id)}" data-param-key="maxSignalAgeMinutes">
            </label>
            <label class="check-item" style="align-self:end;padding-block-end:0.35rem">
              <input type="checkbox" ${reqAlways ? 'checked' : ''} data-rule-param-bool="${escapeHtml(rule.id)}" data-param-key="requireAlwaysRunning">
              <span>要求进程常驻在线</span>
            </label>
          </div>`;
        } else if (rule.source === 'node_health' && !isWorkReserved) {
          const graceSec = Number(rule.config.offlineGraceSec ?? 90);
          const quotaPct = Number(rule.config.quotaWarnPercent ?? 15);
          paramsHtml = `<div class="notif-rule-params">
            <label>离线宽限时间（秒）
              <input type="number" min="0" max="600" value="${escapeHtml(String(graceSec))}" data-rule-param="${escapeHtml(rule.id)}" data-param-key="offlineGraceSec">
            </label>
            <label>额度预警阈值（%）
              <input type="number" min="1" max="50" value="${escapeHtml(String(quotaPct))}" data-rule-param="${escapeHtml(rule.id)}" data-param-key="quotaWarnPercent">
            </label>
          </div>`;
        }

        return `<div class="notif-rule-card${isWorkReserved ? ' is-reserved' : ''}" data-rule-id="${escapeHtml(rule.id)}">
          <div class="notif-rule-head">
            <div class="notif-rule-title-wrap">
              <strong>${escapeHtml(rule.name)}</strong>
              <span class="notif-pop-scope-tag">${escapeHtml(scopeLabel)}</span>
              <span class="notif-prio-pill ${rule.defaultPriority === 'P0' ? 'is-p0' : rule.defaultPriority === 'P1' ? 'is-p1' : 'is-p2'}">${escapeHtml(rule.defaultPriority)}</span>
            </div>
            <label class="check-item" style="margin:0">
              <input type="checkbox" data-rule-enabled="${escapeHtml(rule.id)}" ${rule.enabled ? 'checked' : ''} ${isWorkReserved ? 'disabled' : ''}>
              <span>${isWorkReserved ? '预留' : '开启'}</span>
            </label>
          </div>
          <p class="notif-rule-desc">${escapeHtml(rule.description)}</p>
          ${paramsHtml}
        </div>`;
      })
      .join('');
  }
}

function collectNotifSettingsPayload() {
  const port = Number((document.getElementById('notif-smtp-port') as HTMLInputElement)?.value) || 465;
  const rawPass = notifSmtpPassEdited
    ? ((document.getElementById('notif-smtp-pass') as HTMLInputElement)?.value || '').trim()
    : '';
  const recipients = ((document.getElementById('notif-email-recipients') as HTMLInputElement)?.value || '')
    .split(/[,，;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const rules = (notifSettingsCache?.rules || []).map((rule) => {
    const enabledInp = document.querySelector<HTMLInputElement>(
      `[data-rule-enabled="${CSS.escape(rule.id)}"]`,
    );
    const nextConfig: Record<string, unknown> = { ...rule.config };
    for (const inp of document.querySelectorAll<HTMLInputElement>(
      `[data-rule-param="${CSS.escape(rule.id)}"]`,
    )) {
      const key = inp.dataset.paramKey;
      if (!key) continue;
      nextConfig[key] = inp.type === 'number' ? Number(inp.value) || 0 : inp.value.trim();
    }
    for (const inp of document.querySelectorAll<HTMLInputElement>(
      `[data-rule-param-bool="${CSS.escape(rule.id)}"]`,
    )) {
      const key = inp.dataset.paramKey;
      if (!key) continue;
      nextConfig[key] = inp.checked;
    }
    return {
      id: rule.id,
      enabled: enabledInp ? enabledInp.checked : rule.enabled,
      config: nextConfig,
    };
  });

  return {
    enabled: Boolean((document.getElementById('notif-master-enabled') as HTMLInputElement)?.checked),
    quietHours: {
      enabled: Boolean((document.getElementById('notif-quiet-enabled') as HTMLInputElement)?.checked),
      start: (document.getElementById('notif-quiet-start') as HTMLInputElement)?.value || '23:00',
      end: (document.getElementById('notif-quiet-end') as HTMLInputElement)?.value || '08:00',
      timezone: notifSettingsCache?.quietHours.timezone || 'Asia/Shanghai',
    },
    dailyDigest: {
      enabled: Boolean((document.getElementById('notif-digest-enabled') as HTMLInputElement)?.checked),
      time: (document.getElementById('notif-digest-time') as HTMLInputElement)?.value || '22:00',
    },
    readCooldownSec:
      Number((document.getElementById('notif-read-cooldown-sec') as HTMLSelectElement)?.value) || 21600,
    emailChannel: {
      enabled: Boolean((document.getElementById('notif-email-enabled') as HTMLInputElement)?.checked),
      useSecuritySmtp: Boolean(
        (document.getElementById('notif-email-use-sec-smtp') as HTMLInputElement)?.checked,
      ),
      recipients,
      smtp: {
        host: ((document.getElementById('notif-smtp-host') as HTMLInputElement)?.value || '').trim(),
        port,
        secure: Boolean((document.getElementById('notif-smtp-secure') as HTMLInputElement)?.checked),
        user: ((document.getElementById('notif-smtp-user') as HTMLInputElement)?.value || '').trim(),
        pass: rawPass || '__KEEP__',
      },
    },
    rules,
  };
}

function openSettingsTab(
  target: 'models' | 'nodes' | 'notifications' | 'memory' | 'appearance' | 'security',
): void {
  const settingsDialog = document.getElementById('settings-dialog') as HTMLDialogElement;
  for (const tab of document.querySelectorAll<HTMLButtonElement>('.settings-tab[data-stab]')) {
    tab.classList.toggle('active', tab.dataset.stab === target);
  }
  for (const id of ['models', 'nodes', 'notifications', 'memory', 'appearance', 'security']) {
    const el = document.getElementById(`stab-${id}`);
    if (el) el.hidden = id !== target;
  }
  for (const fbId of [
    'avatar-save-feedback',
    'favicon-save-feedback',
    'identity-save-feedback',
    'soul-save-feedback',
    'memory-save-feedback',
    'notif-settings-feedback',
  ]) {
    const fbEl = document.getElementById(fbId);
    if (fbEl) fbEl.textContent = '';
  }
  applyAssistantIdentity({
    name: currentAssistantName,
    welcomeTitle: currentWelcomeTitle,
    avatarUrl: currentAvatarRawUrl,
    faviconUrl: currentFaviconRawUrl,
  });
  editingMachineId = null;
  renderModelRuntimeCard();
  renderProviderChoiceCards();
  renderSettingsMachinesList();
  if (target === 'notifications') renderNotificationsSettingsView();
  if (target === 'security') renderSecurityMonitorView();
  // Open modal synchronously in 0ms without blocking on network
  if (!settingsDialog.open) settingsDialog.showModal();
  void loadSettingsData();
}

function setupSidebarCollapseAndSections(): void {
  const shell = document.getElementById('workspace-shell')!;
  const expandBtn = document.getElementById('btn-expand-sidebar') as HTMLButtonElement | null;
  const collapseBtn = document.getElementById('btn-collapse-sidebar') as HTMLButtonElement | null;

  const setCollapsed = (collapsed: boolean, persist: boolean = true) => {
    shell.classList.toggle('sidebar-collapsed', collapsed);
    if (expandBtn) expandBtn.hidden = !collapsed;
    if (persist) {
      localStorage.setItem('dva_sidebar_collapsed', collapsed ? '1' : '0');
    }
  };

  const savedCollapsed = localStorage.getItem('dva_sidebar_collapsed') === '1';
  setCollapsed(savedCollapsed, false);

  collapseBtn?.addEventListener('click', () => setCollapsed(true));
  expandBtn?.addEventListener('click', () => setCollapsed(false));

  document.addEventListener('keydown', (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && (ev.key === '\\' || ev.key.toLowerCase() === 'b')) {
      const tag = (ev.target as HTMLElement)?.tagName;
      if (ev.key.toLowerCase() === 'b' && (tag === 'INPUT' || tag === 'TEXTAREA')) return;
      ev.preventDefault();
      setCollapsed(!shell.classList.contains('sidebar-collapsed'));
    }
  });

  for (const secId of ['sec-tasks', 'sec-convs'] as const) {
    const details = document.getElementById(secId) as HTMLDetailsElement | null;
    if (!details) continue;
    const storageKey = `dva_${secId}_open`;
    if (localStorage.getItem(storageKey) === '0') {
      details.open = false;
    }
    details.addEventListener('toggle', () => {
      localStorage.setItem(storageKey, details.open ? '1' : '0');
    });
  }
}

async function init(): Promise<void> {
  applyAssistantIdentity({
    name: currentAssistantName,
    welcomeTitle: currentWelcomeTitle,
    avatarUrl: currentAvatarRawUrl,
    faviconUrl: currentFaviconRawUrl,
  });
  installDialogClosedByFallback();
  setupSidebarResizer();
  setupSidebarCollapseAndSections();
  setupMobileViewportAndDrawer();

  for (const dlg of document.querySelectorAll<HTMLDialogElement>('dialog')) {
    dlg.addEventListener('close', () => {
      dlg.returnValue = '';
    });
  }

  document.getElementById('btn-open-sidebar')?.addEventListener('click', () => {
    setMobileSidebarOpen(true);
  });
  document.getElementById('btn-close-sidebar')?.addEventListener('click', () => {
    setMobileSidebarOpen(false);
  });
  document.getElementById('btn-h5-open-composer')?.addEventListener('click', () => {
    setMobileComposerOpen(true, { focus: true, voiceMode: false });
  });
  document.getElementById('btn-h5-voice-fab')?.addEventListener('click', () => {
    setMobileComposerOpen(true, { focus: true, voiceMode: true });
  });
  document.getElementById('btn-h5-close-composer')?.addEventListener('click', () => {
    setMobileComposerOpen(false);
  });
  document.getElementById('btn-h5-stop')?.addEventListener('click', () => {
    cancelActiveInboundGeneration();
  });
  document.getElementById('chat-scroll')?.addEventListener('click', (ev) => {
    if (!isMobileViewport()) return;
    const wrap = document.getElementById('composer-wrap');
    if (!wrap?.classList.contains('is-mobile-open')) return;
    const target = ev.target instanceof Element ? ev.target : null;
    if (target?.closest('button, a, summary, input, textarea, [data-reply-task]')) return;
    const inputEl = document.getElementById('dispatch-input') as HTMLTextAreaElement | null;
    if (!inputEl?.value.trim() && composerAttachmentQueue.getItems().length === 0 && !replyTargetTaskId) {
      setMobileComposerOpen(false);
    }
  });

  // Lightbox backdrop / stage click to close
  document.getElementById('lightbox-stage')?.addEventListener('click', (ev) => {
    if (ev.target === ev.currentTarget) {
      (document.getElementById('image-lightbox-dialog') as HTMLDialogElement | null)?.close();
    }
  });

  // Brand & New Chat actions (creates new conversation without deleting history)
  document.getElementById('brand-home')?.addEventListener('click', () => {
    startNewConversation();
  });

  document.getElementById('btn-new-chat')?.addEventListener('click', () => {
    startNewConversation();
  });

  document.getElementById('sidebar')?.addEventListener('click', (ev) => {
    const target = ev.target as HTMLElement;
    const delTaskBtn = target.closest<HTMLButtonElement>('[data-del-task]');
    if (delTaskBtn?.dataset.delTask) {
      ev.stopPropagation();
      const taskId = delTaskBtn.dataset.delTask;
      // 0ms optimistic removal
      state.tasks = state.tasks.filter((t) => t.taskId !== taskId && t.parentTaskId !== taskId);
      threadCache.delete(taskId);
      if (activeThreadId === taskId) {
        startNewConversation();
      }
      renderSidebar();
      renderStageHeader();
      void apiFetch(`/api/v1/tasks/${encodeURIComponent(taskId)}`, { method: 'DELETE' });
      return;
    }

    const delBtn = target.closest<HTMLButtonElement>('[data-del-conv]');
    if (delBtn?.dataset.delConv) {
      ev.stopPropagation();
      const convId = delBtn.dataset.delConv;
      // 0ms optimistic removal of conversation AND all tasks belonging to this conversation (prevents orphan task resurrection!)
      const removedRootIds = new Set(
        state.tasks.filter((t) => t.originConversationId === convId).map((t) => t.taskId),
      );
      state.conversations = state.conversations.filter((c) => c.conversationId !== convId);
      state.tasks = state.tasks.filter(
        (t) =>
          t.originConversationId !== convId &&
          !removedRootIds.has(t.taskId) &&
          !(t.parentTaskId && removedRootIds.has(t.parentTaskId)),
      );
      threadCache.delete(convId);
      for (const tid of removedRootIds) {
        threadCache.delete(tid);
        inlineTaskDetailsCache.delete(tid);
        inlineTaskOpenOverrides.delete(tid);
        inlineTraceOpenOverrides.delete(tid);
      }
      if (activeThreadId === convId || removedRootIds.has(activeThreadId)) {
        startNewConversation();
      }
      renderSidebar();
      renderStageHeader();
      void apiFetch(`/api/v1/conversations/${encodeURIComponent(convId)}`, { method: 'DELETE' });
      return;
    }

    const btn = target.closest<HTMLButtonElement>('[data-thread]');
    if (btn?.dataset.thread) {
      void selectThread(btn.dataset.thread);
    }
  });

  // Starter chips
  document.querySelector('.starter-chips')?.addEventListener('click', (ev) => {
    if (getActiveStreamForThread(activeThreadId)) return;
    const chip = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-prompt]');
    if (!chip?.dataset.prompt) return;
    const inp = document.getElementById('dispatch-input') as HTMLTextAreaElement;
    dictatedDraft = false;
    inp.value = chip.dataset.prompt;
    (document.getElementById('dispatch-form') as HTMLFormElement).requestSubmit();
  });

  // Stage Header Task Actions
  document.getElementById('btn-stage-retry')?.addEventListener('click', () => {
    if (isTaskThread()) void triggerTaskRetry(activeThreadId);
  });

  document.getElementById('btn-stage-diff')?.addEventListener('click', () => {
    if (!isTaskThread()) return;
    if (inspectorOpen) {
      closeInspectorPane(true);
    } else {
      inspectorDiffCache = null;
      void openInspectorPane(activeThreadId);
    }
  });

  document.getElementById('btn-close-inspector')?.addEventListener('click', () => {
    closeInspectorPane(true);
  });

  document.getElementById('inspector-mode-tabs')?.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-imode]');
    if (!btn?.dataset.imode) return;
    inspectorMode = btn.dataset.imode === 'diff' ? 'diff' : 'preview';
    renderInspectorPane();
  });

  document.getElementById('inspector-files-strip')?.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-select-ifile]');
    if (!btn?.dataset.selectIfile) return;
    inspectorSelectedPath = btn.dataset.selectIfile;
    const sel = inspectorDiffCache?.files.find((f) => f.path === inspectorSelectedPath);
    if (sel) {
      inspectorMode = sel.status === 'added' || /\.mdx?$/i.test(sel.path) ? 'preview' : 'diff';
    }
    renderInspectorPane();
  });

  document.getElementById('btn-inspector-rework')?.addEventListener('click', async () => {
    const targetTaskId = inspectorLoadedTaskId || (isTaskThread() ? activeThreadId : '');
    if (!targetTaskId) return;
    const inp = document.getElementById('inspector-rework-input') as HTMLInputElement;
    const fb = document.getElementById('inspector-feedback')!;
    const promptVal = inp.value.trim();
    if (!promptVal && currentLineComments.length === 0) {
      inp.focus();
      return;
    }
    fb.hidden = false;
    fb.textContent = '正在提交返工…';
    const r = await apiFetch(`/api/v1/tasks/${encodeURIComponent(targetTaskId)}/rework`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: promptVal, lineComments: currentLineComments }),
    });
    if (!r.ok) {
      const errBody = (await r.json().catch(() => ({}))) as { error?: string };
      fb.textContent = errBody.error || `返工请求失败 · HTTP ${r.status}`;
      return;
    }
    inp.value = '';
    currentLineComments = [];
    closeInspectorPane(false);
    await refreshAll();
  });

  document.getElementById('btn-inspector-merge')?.addEventListener('click', async () => {
    const targetTaskId = inspectorLoadedTaskId || (isTaskThread() ? activeThreadId : '');
    if (!targetTaskId) return;
    const fb = document.getElementById('inspector-feedback')!;
    fb.hidden = false;
    fb.textContent = '正在合并分支…';
    const r = await apiFetch(`/api/v1/tasks/${encodeURIComponent(targetTaskId)}/merge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cleanupWorktree: true }),
    });
    const out = (await r.json().catch(() => ({ merged: false, message: '合并失败' }))) as {
      merged: boolean;
      message: string;
    };
    fb.textContent = out.message;
    if (out.merged) {
      setTimeout(() => {
        void refreshAll();
      }, 600);
    }
  });

  document.getElementById('btn-stage-stop')?.addEventListener('click', async () => {
    if (!isTaskThread()) return;
    const res = await apiFetch(`/api/v1/tasks/${encodeURIComponent(activeThreadId)}/interrupt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Stopped from Web UI' }),
    });
    if (!res.ok) {
      showBannerError(`停止任务失败 · HTTP ${res.status}`);
    }
    await refreshAll();
  });

  // Settings Modal & Composer Model Switcher Menu
  document.getElementById('btn-open-settings')?.addEventListener('click', () => {
    openSettingsTab('models');
  });

  document.getElementById('btn-composer-model')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const menu = document.getElementById('composer-model-menu');
    const pill = document.getElementById('btn-composer-model') as HTMLButtonElement | null;
    if (!menu || !pill) return;
    const willOpen = menu.hidden;
    if (!willOpen) {
      closeComposerModelMenu(false);
      return;
    }
    renderComposerModelMenu();
    menu.hidden = false;
    pill.setAttribute('aria-expanded', 'true');
    if (ev.detail === 0) {
      menu.querySelector<HTMLButtonElement>('button')?.focus();
    }
  });

  document.getElementById('btn-composer-model')?.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      const menu = document.getElementById('composer-model-menu');
      const pill = document.getElementById('btn-composer-model') as HTMLButtonElement | null;
      if (!menu || !pill) return;
      renderComposerModelMenu();
      menu.hidden = false;
      pill.setAttribute('aria-expanded', 'true');
      const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('button'));
      (ev.key === 'ArrowUp' ? items[items.length - 1] : items[0])?.focus();
    } else if (ev.key === 'Escape') {
      closeComposerModelMenu(true);
    }
  });

  document.getElementById('composer-model-menu')?.addEventListener('keydown', (ev) => {
    const menu = document.getElementById('composer-model-menu');
    if (!menu) return;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      closeComposerModelMenu(true);
      return;
    }
    if (ev.key === 'Tab') {
      closeComposerModelMenu(false);
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(ev.key)) return;
    if ('focusGroup' in HTMLElement.prototype) return;
    const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('button'));
    if (items.length === 0) return;
    const cur = items.indexOf(document.activeElement as HTMLButtonElement);
    const nextIdx =
      ev.key === 'Home'
        ? 0
        : ev.key === 'End'
          ? items.length - 1
          : (cur + (ev.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
    ev.preventDefault();
    items[nextIdx]?.focus();
  });

  document.getElementById('composer-model-menu')?.addEventListener('click', async (ev) => {
    const openCfg = (ev.target as HTMLElement).closest<HTMLButtonElement>(
      '[data-open-model-settings]',
    );
    if (openCfg) {
      closeComposerModelMenu(false);
      openSettingsTab('models');
      return;
    }

    const switchBtn = (ev.target as HTMLElement).closest<HTMLButtonElement>(
      '[data-quick-switch-provider]',
    );
    if (!switchBtn?.dataset.quickSwitchProvider) return;
    const targetProv = switchBtn.dataset.quickSwitchProvider;
    closeComposerModelMenu(false);

    const providers =
      modelProvidersCache.length > 0 ? modelProvidersCache : state.brainProviders ?? [];
    const choice = providers.find((p) => p.id === targetProv);
    const targetModel =
      targetProv === 'codex'
        ? choice?.savedModel || 'codex-default'
        : choice?.savedModel || choice?.defaultModel || 'default';
    const plannerModel =
      targetProv === 'deepseek' && targetModel === 'deepseek-chat'
        ? 'deepseek-reasoner'
        : targetProv === 'gemini' && targetModel === 'gemini-4-hydrogen-low'
          ? 'gemini-4-neon-medium'
          : targetModel;

    const res = await apiFetch('/api/v1/settings/models', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        activate: true,
        router: {
          provider: targetProv,
          model: targetModel,
          base_url: choice?.savedBaseUrl || '',
          api_key: '__KEEP__',
        },
        planner: {
          provider: targetProv,
          model: plannerModel,
          base_url: choice?.savedBaseUrl || '',
          api_key: '__KEEP__',
        },
      }),
    });
    if (res.ok) {
      const data = (await res.json()) as {
        runtime?: BrainRuntimeSnapshot;
        providers?: BrainProviderChoice[];
      };
      savedRouterProvider = targetProv;
      if (data.runtime) state.brainRuntime = data.runtime;
      if (data.providers) {
        modelProvidersCache = data.providers;
        state.brainProviders = data.providers;
      }
      renderComposerModelBadge();
    }
  });

  document.addEventListener('pointerdown', (ev) => {
    const wrap = document.getElementById('composer-model-wrap');
    if (wrap && !wrap.contains(ev.target as Node)) {
      closeComposerModelMenu(false);
    }
  });

  document.addEventListener('click', (ev) => {
    const target = ev.target as HTMLElement;
    const openNodesBtn = target.closest<HTMLElement>('[data-open-nodes]');
    if (openNodesBtn) {
      openSettingsTab('nodes');
      return;
    }
    // Support clicking [data-goto-thread] inside .stage-header & #collab-tabs-bar
    const headerGoto = target.closest<HTMLElement>(
      '.stage-header [data-goto-thread], #collab-tabs-bar [data-goto-thread]',
    );
    if (headerGoto?.dataset.gotoThread) {
      void selectThread(headerGoto.dataset.gotoThread);
    }
  });

  document.querySelector('.settings-tabs')?.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-stab]');
    if (!btn?.dataset.stab) return;
    const target = btn.dataset.stab;
    for (const tab of document.querySelectorAll<HTMLButtonElement>('.settings-tab[data-stab]')) {
      tab.classList.toggle('active', tab.dataset.stab === target);
    }
    for (const id of ['models', 'nodes', 'notifications', 'memory', 'appearance', 'security']) {
      const el = document.getElementById(`stab-${id}`);
      if (el) el.hidden = id !== target;
    }
    if (target === 'notifications') renderNotificationsSettingsView();
    if (target === 'security') renderSecurityMonitorView();
  });

  // Proactive Notification Bell, Popover Center & Settings Form
  const notifPopover = document.getElementById('notifications-popover');
  const notifBellBtn = document.getElementById('btn-notifications-bell');
  if (notifPopover) {
    notifPopover.addEventListener('toggle', (ev) => {
      const toggleEv = ev as Event & { newState?: string };
      if (toggleEv.newState === 'open') {
        renderNotificationsList();
        void loadNotifications();
      }
    });
    if (!('popover' in HTMLElement.prototype)) {
      notifBellBtn?.addEventListener('click', () => {
        if (isNotificationsPopoverOpen()) closeNotificationsPopover();
        else openNotificationsPopover();
      });
      document.addEventListener('pointerdown', (ev) => {
        if (
          isNotificationsPopoverOpen() &&
          !notifPopover.contains(ev.target as Node) &&
          !notifBellBtn?.contains(ev.target as Node)
        ) {
          closeNotificationsPopover();
        }
      });
    }
  }

  document.getElementById('notif-filter-bar')?.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-notif-filter]');
    const filter = btn?.dataset.notifFilter as 'all' | 'unread' | 'P0' | 'P1' | undefined;
    if (!filter) return;
    activeNotifFilter = filter;
    renderNotificationsList();
  });

  document.getElementById('btn-notif-read-all')?.addEventListener('click', async () => {
    notificationsCache = notificationsCache.map((n) => ({
      ...n,
      status: 'read',
      readAt: n.readAt ?? Date.now(),
    }));
    unreadNotificationCount = 0;
    p0UnreadNotificationCount = 0;
    renderNotificationBellBadge();
    renderNotificationsList();
    await apiFetch('/api/v1/notifications/read-all', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
  });

  document.getElementById('btn-notif-open-settings')?.addEventListener('click', () => {
    closeNotificationsPopover();
    openSettingsTab('notifications');
  });

  document.getElementById('btn-notif-probe-now')?.addEventListener('click', async () => {
    const fb = document.getElementById('notif-pop-feedback');
    if (fb) fb.textContent = '巡检中…';
    const r = await apiFetch('/api/v1/notifications/probe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    if (r.ok) {
      await loadNotifications();
      if (fb) fb.textContent = '已完成巡检';
    } else if (fb) {
      fb.textContent = '巡检失败';
    }
  });

  document.getElementById('notifications-list')?.addEventListener('click', async (ev) => {
    const target = ev.target as HTMLElement;

    const readBtn = target.closest<HTMLButtonElement>('[data-notif-read]');
    if (readBtn?.dataset.notifRead) {
      const id = readBtn.dataset.notifRead;
      const item = notificationsCache.find((n) => n.notificationId === id);
      if (item && item.status === 'unread') {
        item.status = 'read';
        item.readAt = Date.now();
        unreadNotificationCount = Math.max(0, unreadNotificationCount - 1);
        recomputeP0UnreadCount();
        renderNotificationBellBadge();
        renderNotificationsList();
      }
      await apiFetch(`/api/v1/notifications/${encodeURIComponent(id)}/read`, { method: 'POST' });
      return;
    }

    const fbBtn = target.closest<HTMLButtonElement>('[data-notif-fb]');
    if (fbBtn?.dataset.notifFb && fbBtn.dataset.notifFbId) {
      const id = fbBtn.dataset.notifFbId;
      const feedback = fbBtn.dataset.notifFb as 'mute_similar' | 'raise_priority';
      const popFb = document.getElementById('notif-pop-feedback');
      if (popFb) popFb.textContent = '正在写入记忆…';
      const r = await apiFetch(`/api/v1/notifications/${encodeURIComponent(id)}/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ feedback }),
      });
      const out = (await r.json().catch(() => ({}))) as {
        notification?: NotificationItem;
        memorySaved?: boolean;
        unreadCount?: number;
      };
      if (r.ok && out.notification) {
        const idx = notificationsCache.findIndex((n) => n.notificationId === id);
        if (idx !== -1) notificationsCache[idx] = out.notification;
        if (typeof out.unreadCount === 'number') unreadNotificationCount = out.unreadCount;
        recomputeP0UnreadCount();
        renderNotificationBellBadge();
        renderNotificationsList();
        if (popFb) {
          popFb.textContent = out.memorySaved
            ? feedback === 'mute_similar'
              ? '已静音同类并写入记忆'
              : '已提高关注并写入记忆'
            : '已保存偏好';
        }
      }
      return;
    }

    const openBtn = target.closest<HTMLButtonElement>('[data-notif-open]');
    if (openBtn?.dataset.notifOpen) {
      const id = openBtn.dataset.notifOpen;
      const item = notificationsCache.find((n) => n.notificationId === id);
      if (!item) return;
      if (item.status === 'unread') {
        item.status = 'read';
        unreadNotificationCount = Math.max(0, unreadNotificationCount - 1);
        recomputeP0UnreadCount();
        renderNotificationBellBadge();
        void apiFetch(`/api/v1/notifications/${encodeURIComponent(id)}/read`, { method: 'POST' });
      }
      closeNotificationsPopover();

      if (item.targetInteractionId) {
        const hitl = state.pendingInteractions.find(
          (i) => i.interactionId === item.targetInteractionId,
        );
        if (item.targetThreadId) {
          await selectThread(item.targetThreadId);
        }
        if (hitl) {
          openHitlModal(hitl);
          return;
        }
      }
      const targetId = item.targetThreadId || item.targetTaskId;
      if (targetId) {
        const exists =
          state.conversations.some((c) => c.conversationId === targetId) ||
          state.tasks.some((t) => t.taskId === targetId);
        if (exists) {
          await selectThread(targetId);
          return;
        }
      }
      if (item.actionUrl?.includes('open=nodes')) {
        openSettingsTab('nodes');
      } else if (item.actionUrl?.includes('open=models')) {
        openSettingsTab('models');
      }
    }
  });

  document.getElementById('notif-smtp-presets-bar')?.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-notif-smtp-preset]');
    if (!btn?.dataset.notifSmtpPreset) return;
    const hostInp = document.getElementById('notif-smtp-host') as HTMLInputElement;
    const portInp = document.getElementById('notif-smtp-port') as HTMLInputElement;
    const secureInp = document.getElementById('notif-smtp-secure') as HTMLInputElement;
    const userInp = document.getElementById('notif-smtp-user') as HTMLInputElement;
    if (btn.dataset.notifSmtpPreset === 'qq') {
      hostInp.value = 'smtp.qq.com';
      portInp.value = '465';
      secureInp.checked = true;
      userInp.placeholder = 'yourname@qq.com';
    } else if (btn.dataset.notifSmtpPreset === 'gmail') {
      hostInp.value = 'smtp.gmail.com';
      portInp.value = '465';
      secureInp.checked = true;
      userInp.placeholder = 'yourname@gmail.com';
    } else if (btn.dataset.notifSmtpPreset === '163') {
      hostInp.value = 'smtp.163.com';
      portInp.value = '465';
      secureInp.checked = true;
      userInp.placeholder = 'yourname@163.com';
    }
  });

  const notifPassEl = document.getElementById('notif-smtp-pass') as HTMLInputElement | null;
  if (notifPassEl) {
    const markEdited = (ev: Event) => {
      if (ev.isTrusted) notifSmtpPassEdited = true;
    };
    notifPassEl.addEventListener('beforeinput', markEdited);
    notifPassEl.addEventListener('paste', markEdited);
    notifPassEl.addEventListener('drop', markEdited);
    notifPassEl.addEventListener('input', () => {
      if (!notifPassEl.value.trim()) notifSmtpPassEdited = false;
    });
  }

  document.getElementById('notif-settings-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const fb = document.getElementById('notif-settings-feedback')!;
    fb.textContent = '保存中…';
    const payload = collectNotifSettingsPayload();
    const r = await apiFetch('/api/v1/notifications/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const out = (await r.json().catch(() => ({}))) as {
      ok?: boolean;
      settings?: ProactiveNotificationSettingsData;
      error?: string;
    };
    if (!r.ok) {
      fb.textContent = out.error || `保存失败 · HTTP ${r.status}`;
      return;
    }
    if (out.settings) {
      notifSettingsCache = out.settings;
      renderNotificationsSettingsView();
    }
    fb.textContent = '已保存主动通知配置';
  });

  document.getElementById('btn-notif-test-email')?.addEventListener('click', async () => {
    const fb = document.getElementById('notif-settings-feedback')!;
    fb.textContent = '正在发送测试邮件…';
    const payload = collectNotifSettingsPayload();
    const r = await apiFetch('/api/v1/notifications/test-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        to: payload.emailChannel.recipients[0] || payload.emailChannel.smtp.user,
        useSecuritySmtp: payload.emailChannel.useSecuritySmtp,
        smtp: payload.emailChannel.smtp,
      }),
    });
    const out = (await r.json().catch(() => ({}))) as { ok?: boolean; detail?: string; error?: string };
    fb.textContent = r.ok ? out.detail || '测试邮件已发送' : out.error || '发送失败';
  });

  document.getElementById('btn-notif-send-digest')?.addEventListener('click', async () => {
    const fb = document.getElementById('notif-settings-feedback')!;
    fb.textContent = '正在生成并发送今日简报…';
    const r = await apiFetch('/api/v1/notifications/digest/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const out = (await r.json().catch(() => ({}))) as {
      ok?: boolean;
      emailDelivered?: boolean;
      emailError?: string | null;
      error?: string;
    };
    if (!r.ok) {
      fb.textContent = out.error || '发送失败';
      return;
    }
    fb.textContent = out.emailDelivered
      ? '今日简报已推送至站内与邮箱'
      : out.emailError
        ? `已生成站内简报（邮件投递失败：${out.emailError}）`
        : '今日简报已生成至站内通知';
    void loadNotifications();
  });

  // Security Audit Filter, Session Revocation, Digest Email & SMTP Configuration
  document.getElementById('audit-filter-bar')?.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-audit-cat]');
    if (!btn?.dataset.auditCat) return;
    activeAuditFilter = btn.dataset.auditCat;
    renderSecurityMonitorView();
  });

  document.getElementById('security-sessions-list')?.addEventListener('click', async (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-revoke-session]');
    if (!btn?.dataset.revokeSession) return;
    const sid = btn.dataset.revokeSession;
    securitySessionsCache = securitySessionsCache.filter((s) => s.sessionId !== sid);
    renderSecurityMonitorView();
    await apiFetch(`/api/v1/security/sessions/${encodeURIComponent(sid)}`, { method: 'DELETE' });
    await loadSettingsData();
  });

  document.getElementById('btn-logout-current')?.addEventListener('click', async () => {
    await apiFetch('/api/v1/auth/logout', { method: 'POST' }).catch(() => undefined);
    sessionToken = '';
    localStorage.removeItem('dva_session_token');
    if (globalEventSource) {
      globalEventSource.close();
      globalEventSource = null;
    }
    (document.getElementById('settings-dialog') as HTMLDialogElement).close();
    setOtpStep('email');
    await openLoginDialog();
  });

  document.getElementById('smtp-presets-bar')?.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-smtp-preset]');
    if (!btn?.dataset.smtpPreset) return;
    const hostInp = document.getElementById('sec-smtp-host') as HTMLInputElement;
    const portInp = document.getElementById('sec-smtp-port') as HTMLInputElement;
    const userInp = document.getElementById('sec-smtp-user') as HTMLInputElement;
    if (btn.dataset.smtpPreset === 'qq') {
      hostInp.value = 'smtp.qq.com';
      portInp.value = '465';
      userInp.placeholder = 'yourname@qq.com';
    } else if (btn.dataset.smtpPreset === 'gmail') {
      hostInp.value = 'smtp.gmail.com';
      portInp.value = '465';
      userInp.placeholder = 'yourname@gmail.com';
    }
  });

  const smtpPassEl = document.getElementById('sec-smtp-pass') as HTMLInputElement | null;
  if (smtpPassEl) {
    const markSmtpPassEdited = (ev: Event) => {
      if (ev.isTrusted) smtpPassUserEdited = true;
    };
    smtpPassEl.addEventListener('beforeinput', markSmtpPassEdited);
    smtpPassEl.addEventListener('paste', markSmtpPassEdited);
    smtpPassEl.addEventListener('drop', markSmtpPassEdited);
    smtpPassEl.addEventListener('input', () => {
      if (!smtpPassEl.value.trim()) smtpPassUserEdited = false;
    });
  }

  const collectSecurityFormPayload = () => {
    const allowedEmails = (document.getElementById('sec-allowed-emails') as HTMLInputElement).value
      .split(/[,，;\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const recipients = (document.getElementById('sec-report-recipients') as HTMLInputElement).value
      .split(/[,，;\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const port = Number((document.getElementById('sec-smtp-port') as HTMLInputElement).value) || 465;
    const rawPass = smtpPassUserEdited
      ? (document.getElementById('sec-smtp-pass') as HTMLInputElement).value.trim()
      : '';
    return {
      allowedEmails,
      sessionTtlDays:
        Number((document.getElementById('sec-session-days') as HTMLInputElement).value) || 7,
      smtp: {
        host: (document.getElementById('sec-smtp-host') as HTMLInputElement).value.trim(),
        port,
        secure: port === 465,
        user: (document.getElementById('sec-smtp-user') as HTMLInputElement).value.trim(),
        pass: rawPass || '__KEEP__',
      },
      reporting: {
        recipients,
        notifyOnLogin: (document.getElementById('sec-notify-login') as HTMLInputElement).checked,
        notifyOnTaskDone: (document.getElementById('sec-notify-done') as HTMLInputElement).checked,
        notifyOnTaskFailed: (document.getElementById('sec-notify-failed') as HTMLInputElement).checked,
        notifyOnHighRiskHitl: (document.getElementById('sec-notify-hitl') as HTMLInputElement).checked,
      },
    };
  };

  document.getElementById('security-settings-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const fb = document.getElementById('security-save-feedback')!;
    fb.textContent = '保存中…';
    const payload = collectSecurityFormPayload();
    const r = await apiFetch('/api/v1/security/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const out = (await r.json().catch(() => ({}))) as {
      ok?: boolean;
      smtpConfigured?: boolean;
      error?: string;
    };
    if (!r.ok) {
      fb.textContent = out.error || `保存失败 · HTTP ${r.status}`;
      return;
    }
    (document.getElementById('sec-smtp-pass') as HTMLInputElement).value = '';
    smtpPassUserEdited = false;
    fb.textContent = out.smtpConfigured ? '已保存 · 邮箱验证码登录与自动汇报已启用' : '已保存白名单配置';
    await loadSettingsData();
  });

  document.getElementById('btn-test-smtp')?.addEventListener('click', async () => {
    const fb = document.getElementById('security-save-feedback')!;
    fb.textContent = '正在发送测试邮件…';
    const payload = collectSecurityFormPayload();
    const r = await apiFetch('/api/v1/security/smtp/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        to: payload.reporting.recipients[0] || payload.allowedEmails[0] || payload.smtp.user,
        smtp: payload.smtp,
      }),
    });
    const out = (await r.json().catch(() => ({}))) as { ok?: boolean; detail?: string; error?: string };
    fb.textContent = r.ok ? out.detail || '测试邮件已发送' : out.error || '发送失败';
  });

  document.getElementById('btn-send-digest-report')?.addEventListener('click', async () => {
    const fb = document.getElementById('digest-report-feedback')!;
    fb.textContent = '发送中…';
    const r = await apiFetch('/api/v1/security/report/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const out = (await r.json().catch(() => ({}))) as { ok?: boolean; detail?: string; error?: string };
    fb.textContent = r.ok ? out.detail || '已发送' : out.error || '发送失败';
  });

  // Configurable D.va Avatar (Upload, Presets, External URL & Reset)
  document.getElementById('cfg-avatar-preview')?.addEventListener('click', () => {
    (document.getElementById('cfg-avatar-file') as HTMLInputElement | null)?.click();
  });

  document.getElementById('cfg-avatar-file')?.addEventListener('change', async (ev) => {
    const input = ev.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    const fb = document.getElementById('avatar-save-feedback');
    try {
      if (fb) fb.textContent = '处理中…';
      const dataUrl = await resizeAvatarFileToDataUrl(file);
      await saveCustomAvatar(dataUrl);
    } catch (err) {
      if (fb) fb.textContent = err instanceof Error ? err.message : '图片处理失败';
    }
  });

  document.getElementById('btn-avatar-reset')?.addEventListener('click', () => {
    void saveCustomAvatar(DEFAULT_AVATAR_URL);
  });

  document.getElementById('avatar-presets-bar')?.addEventListener('click', (ev) => {
    const chip = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-avatar-preset]');
    if (!chip?.dataset.avatarPreset) return;
    void saveCustomAvatar(chip.dataset.avatarPreset);
  });

  document.getElementById('btn-avatar-apply-url')?.addEventListener('click', () => {
    const urlInp = document.getElementById('cfg-avatar-url') as HTMLInputElement | null;
    const val = urlInp?.value.trim() || '';
    if (!val) {
      urlInp?.focus();
      return;
    }
    const fb = document.getElementById('avatar-save-feedback');
    if (!/^https?:\/\//i.test(val)) {
      if (fb) fb.textContent = '请输入以 http:// 或 https:// 开头的图片链接';
      return;
    }
    const probe = new Image();
    if (fb) fb.textContent = '校验图片中…';
    probe.onload = () => {
      void saveCustomAvatar(val);
    };
    probe.onerror = () => {
      if (fb) fb.textContent = '图片链接无法加载，请检查地址';
    };
    probe.src = val;
  });

  // Configurable Site Favicon (Browser Tab & PWA Icon)
  document.getElementById('cfg-favicon-preview')?.closest('.favicon-preview-box')?.addEventListener('click', () => {
    (document.getElementById('cfg-favicon-file') as HTMLInputElement | null)?.click();
  });

  document.getElementById('cfg-favicon-file')?.addEventListener('change', async (ev) => {
    const input = ev.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    const fb = document.getElementById('favicon-save-feedback');
    try {
      if (fb) fb.textContent = '处理中…';
      const dataUrl = await resizeFaviconFileToDataUrl(file);
      await saveCustomFavicon(dataUrl);
    } catch (err) {
      if (fb) fb.textContent = err instanceof Error ? err.message : '图标处理失败';
    }
  });

  document.getElementById('btn-favicon-reset')?.addEventListener('click', () => {
    void saveCustomFavicon(DEFAULT_FAVICON_URL);
  });

  document.getElementById('favicon-presets-bar')?.addEventListener('click', (ev) => {
    const chip = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-favicon-preset]');
    if (!chip?.dataset.faviconPreset) return;
    void saveCustomFavicon(chip.dataset.faviconPreset);
  });

  document.getElementById('btn-favicon-apply-url')?.addEventListener('click', () => {
    const urlInp = document.getElementById('cfg-favicon-url') as HTMLInputElement | null;
    const val = urlInp?.value.trim() || '';
    if (!val) {
      urlInp?.focus();
      return;
    }
    const fb = document.getElementById('favicon-save-feedback');
    if (!/^https?:\/\//i.test(val)) {
      if (fb) fb.textContent = '请输入以 http:// 或 https:// 开头的图标链接';
      return;
    }
    const probe = new Image();
    if (fb) fb.textContent = '校验图标中…';
    probe.onload = () => {
      void saveCustomFavicon(val);
    };
    probe.onerror = () => {
      if (fb) fb.textContent = '图标链接无法加载，请检查地址';
    };
    probe.src = val;
  });

  // Client Machine Governance Controls (Compliance Toggle & Local Manager Selector)
  document.getElementById('machines-list')?.addEventListener('change', async (ev) => {
    const target = ev.target as HTMLElement;
    if (target instanceof HTMLInputElement && target.dataset.toggleCompliance) {
      const machineId = target.dataset.toggleCompliance;
      const nextVal = target.checked;
      const m = state.machines.find((x) => x.machineId === machineId);
      if (m) m.dataCompliance = nextVal;
      renderSettingsMachinesList();
      renderMessages();
      const res = await apiFetch(`/api/v1/machines/${encodeURIComponent(machineId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dataCompliance: nextVal }),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        showBannerError(errBody.error || `更新数据合规配置失败 · HTTP ${res.status}`);
        await refreshAll();
        renderSettingsMachinesList();
      }
      return;
    }

    if (target instanceof HTMLSelectElement && target.dataset.selectManager) {
      const machineId = target.dataset.selectManager;
      const nextMgr = target.value || 'auto';
      const m = state.machines.find((x) => x.machineId === machineId);
      if (m) m.managerAgent = nextMgr;
      const res = await apiFetch(`/api/v1/machines/${encodeURIComponent(machineId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ managerAgent: nextMgr }),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        showBannerError(errBody.error || `更新本机 Manager 失败 · HTTP ${res.status}`);
        await refreshAll();
        renderSettingsMachinesList();
      }
    }
  });

  document.getElementById('btn-cancel-reply-task')?.addEventListener('click', () => {
    setReplyTargetTask(null);
  });

  // Client Machine Inline Renaming & 1-Click Remote Upgrade
  document.getElementById('machines-list')?.addEventListener('click', async (ev) => {
    const target = ev.target as HTMLElement;
    const auth = target.closest<HTMLButtonElement>('[data-auth-machine]');
    if (auth) {
      auth.disabled = true;
      try {
        if (!crypto.subtle) throw new Error('请使用 HTTPS 登录');
        const threadId = isTaskThread() ? generateConvId() : activeThreadId;
        const res = await apiFetch('/api/v1/auth-relay', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ machineId: auth.dataset.authMachine, agentKind: auth.dataset.agent, threadId }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '无法启动登录');
        (document.getElementById('settings-dialog') as HTMLDialogElement).close();
        if (threadId !== activeThreadId) await selectThread(threadId);
        if (threadId === activeThreadId && !activeMessages.some(m => m.messageId === data.message.messageId)) {
          activeMessages.push(data.message);
        }
        renderMessages({ forceScrollBottom: true });
      } catch (err) {
        (document.getElementById('settings-dialog') as HTMLDialogElement).close();
        showBannerError(err instanceof Error ? err.message : '启动登录失败');
      } finally { auth.disabled = false; }
      return;
    }
    const upgBtn = target.closest<HTMLButtonElement>('[data-upgrade-machine]');
    if (upgBtn?.dataset.upgradeMachine) {
      const machineId = upgBtn.dataset.upgradeMachine;
      const origLabel = upgBtn.textContent || '升级客户端';
      upgBtn.disabled = true;
      upgBtn.textContent = '触发中…';
      try {
        const res = await apiFetch(`/api/v1/machines/${encodeURIComponent(machineId)}/upgrade`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        const out = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          needsManualOnce?: boolean;
          upgradeCommand?: string;
          message?: string;
        };
        const box = document.getElementById('pair-wizard-box')!;
        if (out.ok) {
          box.hidden = false;
          box.innerHTML = `<div class="pair-box-head">
            <span>${escapeHtml(out.message || '已触发后台热升级，稍后自动重连')}</span>
            <button type="button" class="icon-btn" id="btn-close-pair-box" aria-label="关闭">✕</button>
          </div>`;
          document.getElementById('btn-close-pair-box')?.addEventListener('click', () => {
            box.hidden = true;
          });
        } else if (out.upgradeCommand) {
          const cmd = out.upgradeCommand;
          box.hidden = false;
          box.innerHTML = `
            <div class="pair-box-head">
              <span>${escapeHtml(out.message || '在目标客户端终端执行以下免重配升级命令')}</span>
              <div class="row-actions">
                <button type="button" class="btn-secondary btn-xs" id="btn-copy-pair-cmd">复制升级命令</button>
                <button type="button" class="icon-btn" id="btn-close-pair-box" aria-label="关闭">✕</button>
              </div>
            </div>
            <code class="cmd-box" id="pair-cmd-text">${escapeHtml(cmd)}</code>
          `;
          document.getElementById('btn-copy-pair-cmd')?.addEventListener('click', (e) => {
            const b = e.currentTarget as HTMLButtonElement;
            void navigator.clipboard?.writeText(cmd).then(() => {
              b.textContent = '已复制';
              setTimeout(() => {
                b.textContent = '复制升级命令';
              }, 1600);
            });
          });
          document.getElementById('btn-close-pair-box')?.addEventListener('click', () => {
            box.hidden = true;
          });
        }
      } finally {
        upgBtn.disabled = false;
        upgBtn.textContent = origLabel;
      }
      return;
    }

    const startBtn = target.closest<HTMLButtonElement>('[data-start-rename]');
    if (startBtn?.dataset.startRename) {
      editingMachineId = startBtn.dataset.startRename;
      renderSettingsMachinesList();
      (document.getElementById('rename-machine-input') as HTMLInputElement | null)?.focus();
      return;
    }

    if (target.closest<HTMLButtonElement>('[data-cancel-rename]')) {
      editingMachineId = null;
      renderSettingsMachinesList();
      return;
    }

    const saveBtn = target.closest<HTMLButtonElement>('[data-save-rename]');
    if (saveBtn?.dataset.saveRename) {
      const machineId = saveBtn.dataset.saveRename;
      const val = (document.getElementById('rename-machine-input') as HTMLInputElement | null)?.value.trim();
      if (!val) return;
      const res = await apiFetch(`/api/v1/machines/${encodeURIComponent(machineId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: val }),
      });
      if (res.ok) {
        editingMachineId = null;
        await refreshAll();
        renderSettingsMachinesList();
      }
    }
  });

  // 1-Line Client Onboarding Pairing Wizard
  document.getElementById('btn-generate-pair')?.addEventListener('click', async () => {
    const res = await apiFetch('/api/v1/pairing/code', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    if (!res.ok) return;
    const data = (await res.json()) as { code: string };
    const hubUrl = publicHubBaseUrl();
    const oneLiner = `curl -fsSL ${hubUrl}/install-node.sh | bash -s -- ${data.code}`;

    const box = document.getElementById('pair-wizard-box')!;
    box.hidden = false;
    box.innerHTML = `
      <div class="pair-box-head">
        <span>配对码 <strong>${escapeHtml(data.code)}</strong> · 5 分钟内有效</span>
        <div class="row-actions">
          <button type="button" class="btn-secondary btn-xs" id="btn-copy-pair-cmd">复制命令</button>
          <button type="button" class="icon-btn" id="btn-close-pair-box" aria-label="关闭">✕</button>
        </div>
      </div>
      <code class="cmd-box" id="pair-cmd-text">${escapeHtml(oneLiner)}</code>
    `;
    document.getElementById('btn-copy-pair-cmd')?.addEventListener('click', (ev) => {
      const btn = ev.currentTarget as HTMLButtonElement;
      void navigator.clipboard?.writeText(oneLiner).then(() => {
        btn.textContent = '已复制';
        setTimeout(() => {
          btn.textContent = '复制命令';
        }, 1600);
      });
    });
    document.getElementById('btn-close-pair-box')?.addEventListener('click', () => {
      box.hidden = true;
    });
  });

  document.getElementById('btn-send')?.addEventListener('click', (ev) => {
    if (getActiveStreamForThread(activeThreadId)) {
      ev.preventDefault();
      ev.stopPropagation();
      cancelActiveInboundGeneration(activeThreadId);
    }
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      if (voiceRecordingActive || voiceAsr) {
        ev.preventDefault();
        cancelVoiceInput();
        return;
      }
      const sidebar = document.getElementById('sidebar');
      if (sidebar?.classList.contains('open')) {
        ev.preventDefault();
        setMobileSidebarOpen(false);
        return;
      }
      if (inspectorOpen && window.innerWidth <= 820) {
        ev.preventDefault();
        closeInspectorPane(true);
        return;
      }
      if (isMobileViewport() && document.getElementById('composer-wrap')?.classList.contains('is-mobile-open')) {
        ev.preventDefault();
        setMobileComposerOpen(false);
        return;
      }
      if (getActiveStreamForThread(activeThreadId)) {
        const anyDialogOpen = Array.from(document.querySelectorAll<HTMLDialogElement>('dialog')).some(
          (d) => d.open,
        );
        if (!anyDialogOpen) {
          ev.preventDefault();
          cancelActiveInboundGeneration(activeThreadId);
        }
      }
    } else if (
      ev.key === 'Enter' &&
      !ev.shiftKey &&
      voiceRecordingActive &&
      voiceRecordingMode === 'desktop-click'
    ) {
      const activeEl = document.activeElement as HTMLElement | null;
      const inEditable = activeEl?.tagName === 'INPUT' || activeEl?.tagName === 'TEXTAREA';
      const isCancelBtn = activeEl?.id === 'btn-voice-cancel';
      const anyDialogOpen = Array.from(document.querySelectorAll<HTMLDialogElement>('dialog')).some(
        (d) => d.open,
      );
      if (!inEditable && !isCancelBtn && !anyDialogOpen) {
        ev.preventDefault();
        void finishVoiceRecording(false);
      }
    }
  });

  // Unified Desktop Web (Click / Press-and-Hold) & Mobile H5 (PTT + Slide-up Cancel) Voice Input
  const voiceModeBtn = document.getElementById('btn-voice-mode') as HTMLButtonElement | null;
  const pttBtn = document.getElementById('btn-voice-ptt') as HTMLButtonElement | null;
  const voiceCancelBtn = document.getElementById('btn-voice-cancel') as HTMLButtonElement | null;
  const voiceFinishBtn = document.getElementById('btn-voice-finish') as HTMLButtonElement | null;
  applyVoiceModeUi();

  window.matchMedia('(max-width: 820px)').addEventListener('change', () => {
    applyVoiceModeUi();
  });

  voiceCancelBtn?.addEventListener('click', cancelVoiceInput);

  voiceFinishBtn?.addEventListener('click', () => {
    void finishVoiceRecording(false);
  });

  if (voiceModeBtn) {
    let desktopWasRecordingOnDown = false;
    let suppressNextVoiceClick = false;

    voiceModeBtn.addEventListener('contextmenu', (ev) => {
      if (!isMobileViewport()) ev.preventDefault();
    });

    voiceModeBtn.addEventListener('pointerdown', (ev) => {
      if (isMobileViewport()) return;
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      if (getActiveStreamForThread(activeThreadId)) return;
      ev.preventDefault();
      suppressNextVoiceClick = true;

      if (voiceRecordingActive) {
        desktopWasRecordingOnDown = true;
        return;
      }
      desktopWasRecordingOnDown = false;
      try {
        voiceModeBtn.setPointerCapture(ev.pointerId);
      } catch {
        // Ignore pointer capture errors on synthetic events
      }
      void beginVoiceRecording('desktop-hold', ev.clientY, ev.pointerId);
    });

    voiceModeBtn.addEventListener('pointermove', (ev) => {
      if (isMobileViewport()) return;
      if (!voiceRecordingActive || voiceRecordingMode !== 'desktop-hold' || ev.pointerId !== voicePointerId) {
        return;
      }
      const nextCancel = computePttCancelState(voiceStartY, ev.clientY, voiceCancelling);
      if (nextCancel !== voiceCancelling) {
        voiceCancelling = nextCancel;
        updateVoiceHudUi();
      }
    });

    voiceModeBtn.addEventListener('pointerup', (ev) => {
      if (isMobileViewport()) return;
      try {
        if (voiceModeBtn.hasPointerCapture(ev.pointerId)) {
          voiceModeBtn.releasePointerCapture(ev.pointerId);
        }
      } catch {
        // Ignore
      }
      if (desktopWasRecordingOnDown) {
        desktopWasRecordingOnDown = false;
        void finishVoiceRecording(false);
        return;
      }
      if (!voiceRecordingActive || voiceRecordingMode !== 'desktop-hold' || ev.pointerId !== voicePointerId) {
        return;
      }
      const releaseAction = resolveDesktopMicRelease({
        recorderReady: voiceRecorderReady,
        elapsedMs: voiceRecorderReady ? Math.max(voiceRecorder.elapsedMs, Date.now() - voiceStartedAt) : 0,
        cancelled: voiceCancelling,
        holdThresholdMs: DESKTOP_HOLD_THRESHOLD_MS,
      });
      if (releaseAction === 'cancel') {
        void finishVoiceRecording(true);
      } else if (releaseAction === 'transcribe') {
        void finishVoiceRecording(false);
      } else {
        voiceRecordingMode = 'desktop-click';
        voicePointerId = null;
        voiceCancelling = false;
        updateVoiceHudUi();
      }
    });

    voiceModeBtn.addEventListener('pointercancel', (ev) => {
      if (isMobileViewport()) return;
      desktopWasRecordingOnDown = false;
      if (voiceRecordingActive && voiceRecordingMode === 'desktop-hold' && ev.pointerId === voicePointerId) {
        void finishVoiceRecording(true);
      }
    });

    voiceModeBtn.addEventListener('click', (ev) => {
      if (!isMobileViewport()) {
        if (suppressNextVoiceClick) {
          suppressNextVoiceClick = false;
          return;
        }
        // Keyboard Enter/Space activation on desktop mic button toggles click-to-record
        if (voiceRecordingActive) {
          void finishVoiceRecording(false);
        } else {
          void beginVoiceRecording('desktop-click', 0, null);
        }
        return;
      }

      // Mobile H5: toggle between keyboard textarea and full-width PTT button
      if (voiceRecordingActive) {
        void finishVoiceRecording(true);
      }
      composerVoiceMode = !composerVoiceMode;
      clearBannerError();
      applyVoiceModeUi();
      if (composerVoiceMode) {
        pttBtn?.focus();
      } else {
        (document.getElementById('dispatch-input') as HTMLTextAreaElement | null)?.focus();
      }
      void ev;
    });
  }

  if (pttBtn) {
    pttBtn.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
    });

    pttBtn.addEventListener('pointerdown', (ev) => {
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      if (getActiveStreamForThread(activeThreadId) || voiceRecordingActive) return;
      ev.preventDefault();
      try {
        pttBtn.setPointerCapture(ev.pointerId);
      } catch {
        // Ignore pointer capture errors on synthetic events
      }
      void beginVoiceRecording('ptt', ev.clientY, ev.pointerId);
    });

    pttBtn.addEventListener('pointermove', (ev) => {
      if (!voiceRecordingActive || voiceRecordingMode !== 'ptt' || ev.pointerId !== voicePointerId) return;
      const nextCancel = computePttCancelState(voiceStartY, ev.clientY, voiceCancelling);
      if (nextCancel !== voiceCancelling) {
        voiceCancelling = nextCancel;
        updateVoiceHudUi();
      }
    });

    pttBtn.addEventListener('pointerup', (ev) => {
      if (!voiceRecordingActive || voiceRecordingMode !== 'ptt' || ev.pointerId !== voicePointerId) return;
      try {
        if (pttBtn.hasPointerCapture(ev.pointerId)) {
          pttBtn.releasePointerCapture(ev.pointerId);
        }
      } catch {
        // Ignore
      }
      void finishVoiceRecording(voiceCancelling);
    });

    pttBtn.addEventListener('pointercancel', (ev) => {
      if (!voiceRecordingActive || voiceRecordingMode !== 'ptt' || ev.pointerId !== voicePointerId) return;
      void finishVoiceRecording(true);
    });

    pttBtn.addEventListener('keydown', (ev) => {
      if ((ev.key === ' ' || ev.key === 'Enter') && !ev.repeat) {
        ev.preventDefault();
        if (!voiceRecordingActive && !getActiveStreamForThread(activeThreadId)) {
          voiceKeyActive = true;
          void beginVoiceRecording('ptt', 0, null);
        }
      } else if (ev.key === 'Escape' && voiceRecordingActive) {
        ev.preventDefault();
        void finishVoiceRecording(true);
      }
    });

    pttBtn.addEventListener('keyup', (ev) => {
      if ((ev.key === ' ' || ev.key === 'Enter') && voiceKeyActive) {
        ev.preventDefault();
        void finishVoiceRecording(false);
      }
    });
  }

  // Image Attachment Picker (native <label> + overlay <input type="file"> for 100% iOS/Android H5 compatibility), Paste & Drag-and-Drop
  const imageInput = document.getElementById('composer-image-input') as HTMLInputElement | null;
  imageInput?.addEventListener('change', () => {
    if (imageInput.files && imageInput.files.length > 0) {
      const picked = Array.from(imageInput.files);
      imageInput.value = '';
      uploadComposerFiles(picked, { fromPicker: true });
    }
  });
  document.getElementById('composer-attachments-strip')?.addEventListener('click', (ev) => {
    const target = ev.target as HTMLElement;
    const removeBtn = target.closest<HTMLButtonElement>('[data-remove-att]');
    if (removeBtn?.dataset.removeAtt) {
      composerAttachmentQueue.remove(removeBtn.dataset.removeAtt);
      if (!composerAttachmentQueue.hasFailedItems()) clearBannerError();
      return;
    }
    const retryBtn = target.closest<HTMLButtonElement>('[data-retry-att]');
    if (retryBtn?.dataset.retryAtt) {
      clearBannerError();
      composerAttachmentQueue.retryItem(retryBtn.dataset.retryAtt);
    }
  });
  document.getElementById('btn-retry-failed-att')?.addEventListener('click', () => {
    clearBannerError();
    composerAttachmentQueue.retryFailed();
  });
  document.getElementById('btn-clear-failed-att')?.addEventListener('click', () => {
    composerAttachmentQueue.removeFailed();
    clearBannerError();
  });
  document.getElementById('btn-clear-all-att')?.addEventListener('click', () => {
    clearComposerAttachments();
    clearBannerError();
  });

  const dispatchFormEl = document.getElementById('dispatch-form') as HTMLFormElement | null;
  if (dispatchFormEl) {
    let dragDepth = 0;
    dispatchFormEl.addEventListener('dragenter', (ev) => {
      if (!ev.dataTransfer?.types?.includes('Files')) return;
      ev.preventDefault();
      dragDepth++;
      dispatchFormEl.classList.add('is-dragover');
    });
    dispatchFormEl.addEventListener('dragover', (ev) => {
      if (!ev.dataTransfer?.types?.includes('Files')) return;
      ev.preventDefault();
    });
    dispatchFormEl.addEventListener('dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) dispatchFormEl.classList.remove('is-dragover');
    });
    dispatchFormEl.addEventListener('drop', (ev) => {
      dragDepth = 0;
      dispatchFormEl.classList.remove('is-dragover');
      if (ev.dataTransfer?.files && ev.dataTransfer.files.length > 0) {
        ev.preventDefault();
        void uploadComposerFiles(ev.dataTransfer.files);
      }
    });
  }

  // Auto-resize Composer, Full-Card Click-to-Focus & IME-safe Enter Submit
  const dispatchInput = document.getElementById('dispatch-input') as HTMLTextAreaElement;
  dispatchInput.addEventListener('input', () => {
    if (!dispatchInput.value.trim()) dictatedDraft = false;
  });
  dispatchInput.addEventListener('paste', (ev) => {
    const items = ev.clipboardData?.items;
    if (!items) return;
    const imageFiles: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) imageFiles.push(f);
      }
    }
    if (imageFiles.length > 0) {
      ev.preventDefault();
      void uploadComposerFiles(imageFiles);
    }
  });
  document.getElementById('dispatch-form')?.addEventListener('click', (ev) => {
    const el = ev.target instanceof Element ? ev.target : null;
    if (!el || el.closest('button, label, input, .composer-attach-btn, .composer-model-wrap, .composer-attachments-panel, .composer-attachments-strip, textarea')) return;
    dispatchInput.focus();
  });
  const supportsFieldSizing = CSS.supports('field-sizing', 'content');
  if (!supportsFieldSizing) {
    dispatchInput.addEventListener('input', () => {
      dispatchInput.style.height = 'auto';
      dispatchInput.style.height = `${Math.min(190, dispatchInput.scrollHeight)}px`;
    });
  }
  dispatchInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey) {
      ev.preventDefault();
      if (ev.isComposing || ev.keyCode === 229) {
        return;
      }
      (document.getElementById('dispatch-form') as HTMLFormElement).requestSubmit();
    }
  });

  document.getElementById('dispatch-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const originThreadId = activeThreadId;
    if (voiceRecordingActive || voiceAsr || getActiveStreamForThread(originThreadId)) return;
    const text = dispatchInput.value.trim();
    const attProgress = composerAttachmentQueue.getProgress();
    if (attProgress.active) {
      showBannerError(
        `图片分批上传中 · 已完成 ${attProgress.settled}/${attProgress.total}，请等待上传完成后发送`,
      );
      return;
    }
    if (attProgress.failed > 0) {
      showBannerError(
        `有 ${attProgress.failed} 张图片上传失败，请重试或移除失败项后再发送`,
        () => {
          clearBannerError();
          composerAttachmentQueue.retryFailed();
        },
      );
      return;
    }
    const readyAttachments = composerAttachmentQueue.getReadyAttachments();
    if (!text && readyAttachments.length === 0) return;

    const fromVoice = dictatedDraft;
    dictatedDraft = false;
    dispatchInput.value = '';
    if (!supportsFieldSizing) {
      dispatchInput.style.height = 'auto';
    }
    clearComposerAttachments();
    if (isMobileViewport()) {
      setMobileComposerOpen(false);
    }

    const taskMode = isTaskThread(originThreadId);
    const targetReplyTaskId = taskMode ? originThreadId : replyTargetTaskId;
    if (replyTargetTaskId) {
      setReplyTargetTask(null);
    }
    const reqId = `req_${Math.random().toString(36).slice(2, 11)}`;
    const abortCtrl = new AbortController();
    let resolvedThreadId = originThreadId;
    const priorMessagesSnapshot = threadCache.get(originThreadId)?.messages ?? activeMessages;
    const priorMessageCount = priorMessagesSnapshot.length;
    const beforeMsgIds = new Set(priorMessagesSnapshot.map((m) => m.messageId));
    const playbackSession = voiceSession;
    const pendingTextReplyKey = `pending_${reqId}`;
    let textReplyAutoplayBlocked = false;
    let textInboundReply: GatewayInboundVoiceReply | null = null;
    if (fromVoice || /语音|念给我听|口头/.test(text)) {
      voicePlayer.unlockForAutoplay();
    }
    clearBannerError();

    const stream: ActiveThreadStream = {
      requestId: reqId,
      threadId: resolvedThreadId,
      thinkingLabel: targetReplyTaskId ? '正在同步指令至客户端' : '思考中',
      optimisticUserText: text || null,
      optimisticUserAttachments: readyAttachments,
      streamingThinkingMd: '',
      streamingContentMd: '',
      abortCtrl,
      userCancelled: false,
      timedOut: false,
    };
    const inboundTimeout = window.setTimeout(() => {
      stream.timedOut = true;
      abortCtrl.abort();
    }, 120_000);
    registerThreadStream(stream);

    const requestBody = JSON.stringify({
      requestId: reqId,
      channel: CLIENT_SOURCE.channel,
      sourceDeviceId: CLIENT_SOURCE.deviceId,
      conversationId: taskMode ? null : resolvedThreadId,
      inputModality: 'text',
      sourceMeta: fromVoice ? { dictated: true } : undefined,
      text,
      attachmentIds: readyAttachments.map((a) => a.attachmentId),
      replyToTaskId: targetReplyTaskId,
    });

    let deferredNetworkError: string | null = null;
    try {
      if (activeThreadId === resolvedThreadId) {
        renderMessages({ forceScrollBottom: true });
      }
      const sendInbound = () =>
        apiFetch('/api/v1/gateway/inbound', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: abortCtrl.signal,
          body: requestBody,
        });

      let res: Response;
      try {
        res = await sendInbound();
      } catch (firstErr) {
        // Mobile H5 radio switch / screen lock can drop an in-flight POST socket; retry once with
        // the exact same idempotent requestId so Hub reattaches to the running or finished turn.
        if (!stream.userCancelled && !stream.timedOut && !abortCtrl.signal.aborted) {
          await new Promise((r) => window.setTimeout(r, 600));
          if (stream.userCancelled || stream.timedOut || abortCtrl.signal.aborted) {
            throw firstErr;
          }
          ensureSseConnectedAndResync(false);
          res = await sendInbound();
        } else {
          throw firstErr;
        }
      }

      if (res.ok) {
        const out = (await res.json()) as GatewayInboundVoiceReply;
        textInboundReply = out;
        if (!taskMode && out.conversationId) {
          const prevOriginId = resolvedThreadId;
          resolvedThreadId = out.conversationId;
          if (activeThreadId === prevOriginId) {
            activeThreadId = out.conversationId;
          }
          remapThreadStreamId(stream, out.conversationId);
        }
        if (out.outputModality === 'speak' && out.audioBase64) {
          const mimeType = out.audioMimeType || 'audio/mpeg';
          assistantTtsCache.set(pendingTextReplyKey, {
            audioBase64: out.audioBase64,
            mimeType,
            spokenText: out.spokenText || out.textReply || '',
            playedOnce: false,
          });
          if (playbackSession === voiceSession && activeThreadId === resolvedThreadId && !stream.userCancelled) {
            const playRes = await voicePlayer.play({
              key: `msg:${pendingTextReplyKey}`,
              audioBase64: out.audioBase64,
              mimeType,
            });
            const entry = assistantTtsCache.get(pendingTextReplyKey);
            if (entry && playRes.started) entry.playedOnce = true;
            if (playRes.autoplayBlocked) textReplyAutoplayBlocked = true;
            if (playRes.error) showBannerError(playRes.error);
          }
        } else if (out.audioError && activeThreadId === resolvedThreadId) {
          showBannerError(out.audioError);
        }
      } else if (!stream.userCancelled && !abortCtrl.signal.aborted) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        showBannerError(errBody.error || `发送失败 · HTTP ${res.status}`);
      }
    } catch (err) {
      if (stream.timedOut) {
        deferredNetworkError = '响应超时，请稍后刷新查看或重试';
      } else if (!stream.userCancelled && !abortCtrl.signal.aborted && !(err instanceof DOMException && err.name === 'AbortError')) {
        deferredNetworkError = `网络连接异常：${err instanceof Error ? err.message : String(err)}`;
      }
    } finally {
      window.clearTimeout(inboundTimeout);
      // Flush any buffered rAF delta, fetch persisted state & thread messages IN PARALLEL with a bounded timeout,
      // and ALWAYS release ONLY this thread's stream without disturbing any other thread the user switched to.
      let replyPersistedDespiteDrop = false;
      let boundTextAssistantMsg: ThreadMessageRecord | null = null;
      try {
        if (activeThreadId === resolvedThreadId) {
          updateLiveStreamRowInPlace(true);
        }
        const syncSignal = AbortSignal.timeout(8_000);
        const [stateRes, threadSnap] = await Promise.all([
          apiFetch('/api/v1/state', { signal: syncSignal }).catch(() => null),
          Promise.race([
            fetchAndCacheThreadSnapshot(resolvedThreadId).catch(() => null),
            new Promise<null>((r) => window.setTimeout(() => r(null), 8_000)),
          ]),
        ]);
        if (stateRes && stateRes.ok) {
          const data = (await stateRes.json()) as AppState;
          state.machines = data.machines;
          state.projects = data.projects;
          state.tasks = data.tasks;
          state.conversations = data.conversations || [];
          state.pendingInteractions = data.pendingInteractions;
          state.brainSummary = data.brainSummary;
          state.brainRuntime = data.brainRuntime;
          if (data.brainProviders) {
            state.brainProviders = data.brainProviders;
            if (modelProvidersCache.length === 0) modelProvidersCache = data.brainProviders;
          }
          if (data.brainSummary?.routerProvider) {
            savedRouterProvider = data.brainSummary.routerProvider;
          }
          if (data.assistant) applyAssistantIdentity(data.assistant);
          else if (data.avatarUrl) applyDvaAvatar(data.avatarUrl);
        }
        if (threadSnap) {
          const latestMsg = threadSnap.messages[threadSnap.messages.length - 1];
          if (
            threadSnap.messages.length > priorMessageCount &&
            latestMsg &&
            latestMsg.role === 'assistant'
          ) {
            replyPersistedDespiteDrop = true;
          }
          boundTextAssistantMsg =
            [...threadSnap.messages]
              .reverse()
              .find((m) => m.role === 'assistant' && !beforeMsgIds.has(m.messageId)) ?? null;
          if (boundTextAssistantMsg && assistantTtsCache.has(pendingTextReplyKey)) {
            const pendingTts = assistantTtsCache.get(pendingTextReplyKey)!;
            assistantTtsCache.set(boundTextAssistantMsg.messageId, pendingTts);
            assistantTtsCache.delete(pendingTextReplyKey);
            voicePlayer.rekeyActive(`msg:${pendingTextReplyKey}`, `msg:${boundTextAssistantMsg.messageId}`);
            if (textReplyAutoplayBlocked) {
              voiceBlockedMsgIds.add(boundTextAssistantMsg.messageId);
            }
          }
          if (activeThreadId === resolvedThreadId) {
            activeMessages = threadSnap.messages;
            activeTaskMilestones = threadSnap.milestones;
            activeTaskSessions = threadSnap.sessions;
            activeChildTasks = threadSnap.childTasks;
          }
        }
      } finally {
        clearThreadStream(stream);
        if (deferredNetworkError && !replyPersistedDespiteDrop && activeThreadId === resolvedThreadId) {
          showBannerError(deferredNetworkError, () => {
            ensureSseConnectedAndResync(true);
          });
        }
        renderSidebar();
        renderStageHeader();
        if (activeThreadId === resolvedThreadId) {
          renderMessages();
        }
        scheduleBackgroundPrefetch();
      }
      if (
        boundTextAssistantMsg &&
        textInboundReply?.outputModality === 'speak' &&
        !textInboundReply.audioBase64 &&
        !textInboundReply.audioError &&
        (textInboundReply.spokenText || boundTextAssistantMsg.contentMd)
      ) {
        void fetchAndPlayAssistantTts(boundTextAssistantMsg, { autoplay: true });
      }
    }
  });

  // Track inline task & trace <details> open/close user preferences so live SSE updates never auto-reopen a user-collapsed fold
  document.getElementById('messages-list')?.addEventListener(
    'toggle',
    (ev) => {
      const details = ev.target;
      if (!(details instanceof HTMLDetailsElement)) return;
      if (details.dataset.inlineTaskCard) {
        const tid = details.dataset.inlineTaskCard;
        inlineTaskOpenOverrides.set(tid, details.open);
        if (details.open) {
          ensureInlineTaskDetailLoaded(tid);
        }
      } else if (details.dataset.inlineTraceFold) {
        inlineTraceOpenOverrides.set(details.dataset.inlineTraceFold, details.open);
      }
    },
    { capture: true },
  );

  // Delegated inline card clicks inside chat
  document.getElementById('messages-list')?.addEventListener('click', async (ev) => {
    const rawTarget = ev.target;
    const target =
      rawTarget instanceof HTMLElement
        ? rawTarget
        : rawTarget instanceof Element
          ? (rawTarget as HTMLElement)
          : (rawTarget as Node | null)?.parentElement ?? null;
    if (!target) return;
    const lightboxBtn = target.closest<HTMLButtonElement>('[data-lightbox-src]');
    if (lightboxBtn?.dataset.lightboxSrc) {
      openImageLightbox(lightboxBtn.dataset.lightboxSrc, lightboxBtn.dataset.lightboxCaption || '');
      return;
    }
    const voiceClipBtn = target.closest<HTMLButtonElement>('[data-voice-play-clip]');
    if (voiceClipBtn?.dataset.voicePlayClip) {
      voiceSession++;
      const clipId = voiceClipBtn.dataset.voicePlayClip;
      const playKey = `clip:${clipId}`;
      voicePlayer.unlockForAutoplay();
      if (voicePlayer.isPlaying(playKey)) {
        voicePlayer.stop();
        return;
      }
      const clip = userVoiceClips.get(clipId);
      if (clip) {
        const res = await voicePlayer.play({
          key: playKey,
          objectUrl: clip.objectUrl,
          audioBase64: clip.audioBase64,
          mimeType: clip.mimeType,
        });
        if (!res.started && res.error) {
          showBannerError(res.error);
        }
      }
      return;
    }
    const voiceMsgBtn = target.closest<HTMLButtonElement>('[data-voice-play-msg]');
    if (voiceMsgBtn?.dataset.voicePlayMsg) {
      const msgId = voiceMsgBtn.dataset.voicePlayMsg;
      voicePlayer.unlockForAutoplay();
      const msg = activeMessages.find((m) => m.messageId === msgId);
      if (msg) {
        void fetchAndPlayAssistantTts(msg);
      }
      return;
    }
    const retryBtn = target.closest<HTMLButtonElement>('[data-retry-task]');
    if (retryBtn?.dataset.retryTask) {
      void triggerTaskRetry(retryBtn.dataset.retryTask, retryBtn);
      return;
    }
    const replyBtn = target.closest<HTMLButtonElement>('[data-reply-task]');
    if (replyBtn?.dataset.replyTask) {
      setReplyTargetTask(replyBtn.dataset.replyTask);
      return;
    }
    const copyResumeBtn = target.closest<HTMLButtonElement>('[data-copy-resume-cmd]');
    if (copyResumeBtn?.dataset.copyResumeCmd) {
      const cmd = copyResumeBtn.dataset.copyResumeCmd;
      void navigator.clipboard?.writeText(cmd).then(() => {
        copyResumeBtn.textContent = '已复制';
        setTimeout(() => {
          copyResumeBtn.textContent = '复制续接命令';
        }, 1600);
      });
      return;
    }
    const stopBtn = target.closest<HTMLButtonElement>('[data-stop-task]');
    if (stopBtn?.dataset.stopTask) {
      const tid = stopBtn.dataset.stopTask;
      stopBtn.disabled = true;
      stopBtn.textContent = '终止中…';
      const cur = state.tasks.find((x) => x.taskId === tid);
      if (cur) {
        cur.status = 'parked';
        patchInlineTaskCardsInPlace(cur);
        renderSidebar();
      }
      const r = await apiFetch(`/api/v1/tasks/${encodeURIComponent(tid)}/interrupt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'Stopped from inline task card' }),
      });
      if (!r.ok) showBannerError(`终止任务失败 · HTTP ${r.status}`);
      await refreshAll();
      return;
    }
    const mergeBtn = target.closest<HTMLButtonElement>('[data-merge-task]');
    if (mergeBtn?.dataset.mergeTask) {
      const tid = mergeBtn.dataset.mergeTask;
      mergeBtn.disabled = true;
      mergeBtn.textContent = '合并中…';
      const r = await apiFetch(`/api/v1/tasks/${encodeURIComponent(tid)}/merge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cleanupWorktree: true }),
      });
      const out = (await r.json().catch(() => ({ merged: false, message: '合并失败' }))) as {
        merged: boolean;
        message: string;
      };
      if (!out.merged) {
        showBannerError(out.message);
        mergeBtn.disabled = false;
        mergeBtn.textContent = '合并分支';
      } else {
        await refreshAll();
      }
      return;
    }
    const quickAllowBtn = target.closest<HTMLButtonElement>('[data-quick-hitl-allow]');
    if (quickAllowBtn?.dataset.quickHitlAllow) {
      await apiFetch(
        `/api/v1/interactions/${encodeURIComponent(quickAllowBtn.dataset.quickHitlAllow)}/resolve`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ resolvedBy: 'web', decision: { action: 'allow' } }),
        },
      );
      await refreshAll();
      return;
    }
    const quickDenyBtn = target.closest<HTMLButtonElement>('[data-quick-hitl-deny]');
    if (quickDenyBtn?.dataset.quickHitlDeny) {
      await apiFetch(
        `/api/v1/interactions/${encodeURIComponent(quickDenyBtn.dataset.quickHitlDeny)}/resolve`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ resolvedBy: 'web', decision: { action: 'deny' } }),
        },
      );
      await refreshAll();
      return;
    }
    const gotoBtn = target.closest<HTMLButtonElement>('[data-goto-thread]');
    if (gotoBtn?.dataset.gotoThread) {
      void selectThread(gotoBtn.dataset.gotoThread);
      return;
    }
    const hitlBtn = target.closest<HTMLButtonElement>('[data-open-hitl]');
    if (hitlBtn?.dataset.openHitl) {
      const found = state.pendingInteractions.find((i) => i.interactionId === hitlBtn.dataset.openHitl);
      if (found) openHitlModal(found);
      return;
    }
    const fileChipBtn = target.closest<HTMLElement>('[data-open-artifact-file]');
    if (fileChipBtn?.dataset.openArtifactFile) {
      const targetTid =
        fileChipBtn.dataset.artifactTask || (isTaskThread() ? activeThreadId : '');
      if (targetTid) {
        void openInspectorPane(targetTid, fileChipBtn.dataset.openArtifactFile);
      }
      return;
    }
    const revBtn = target.closest<HTMLButtonElement>('[data-review-task]');
    if (revBtn?.dataset.reviewTask) {
      void openInspectorPane(revBtn.dataset.reviewTask);
    }
  });

  function returnToReport(): boolean {
    const params = new URLSearchParams(location.search);
    const next = params.get('next');
    if (next && /^\/memory(?:[?#].*)?$/.test(next)) {
      location.replace(apiUrl(next));
      return true;
    }
    const report = params.get('report');
    if (!report || !/^\/reports\/\d{4}\/[a-z0-9-]+\/[a-z0-9-]+\/$/.test(report)) return false;
    location.replace(apiUrl(report));
    return true;
  }

  async function applyInitialDeepLink(): Promise<void> {
    const params = new URLSearchParams(location.search);
    const targetThread = params.get('thread');
    const targetTask = params.get('task');
    const targetHitl = params.get('hitl');
    const openView = params.get('open');
    const targetId = targetThread || targetTask;
    if (targetId) {
      const exists =
        state.conversations.some((c) => c.conversationId === targetId) ||
        state.tasks.some((t) => t.taskId === targetId);
      if (exists) {
        await selectThread(targetId);
      }
    }
    if (targetHitl) {
      const pending = state.pendingInteractions.find((i) => i.interactionId === targetHitl);
      if (pending) {
        openHitlModal(pending);
      }
    }
    if (openView === 'notifications') {
      openNotificationsPopover();
    } else if (openView === 'notifications-settings') {
      openSettingsTab('notifications');
    } else if (openView === 'nodes') {
      openSettingsTab('nodes');
    } else if (openView === 'models') {
      openSettingsTab('models');
    }
    if (targetThread || targetTask || targetHitl || openView) {
      params.delete('thread');
      params.delete('task');
      params.delete('hitl');
      params.delete('open');
      const cleanSearch = params.toString();
      history.replaceState(null, '', `${location.pathname}${cleanSearch ? `?${cleanSearch}` : ''}${location.hash}`);
    }
  }

  // Auth check & Email OTP / Bootstrap Login
  const authRes = await apiFetch('/api/v1/auth/status');
  if (authRes.ok) {
    const auth = (await authRes.json()) as {
      authRequired: boolean;
      authenticated: boolean;
      authMode?: 'email_otp' | 'bootstrap_token';
      sessionTtlDays?: number;
      maskedAllowedEmails?: string[];
      assistant?: Partial<AssistantIdentity>;
      avatarUrl?: string;
    };
    if (auth.assistant) applyAssistantIdentity(auth.assistant);
    else if (auth.avatarUrl) applyDvaAvatar(auth.avatarUrl);
    syncLoginDialogUi(
      auth.authMode || 'email_otp',
      auth.sessionTtlDays || 7,
      auth.maskedAllowedEmails || [],
    );
    if (auth.authRequired && !auth.authenticated) {
      (document.getElementById('login-dialog') as HTMLDialogElement).showModal();
    } else {
      if (returnToReport()) return;
      await refreshAll();
      await applyInitialDeepLink();
      connectNamedSse();
    }
  }

  const requestEmailOtp = async () => {
    const emailInp = document.getElementById('login-email-input') as HTMLInputElement;
    const sendBtn = document.getElementById('btn-send-otp') as HTMLButtonElement;
    const errEl = document.getElementById('login-error')!;
    const email = emailInp.value.trim().toLowerCase();
    if (!email) {
      emailInp.focus();
      return;
    }
    errEl.hidden = true;
    sendBtn.disabled = true;
    sendBtn.textContent = '正在发送…';
    try {
      const r = await apiFetch('/api/v1/auth/email/send-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      });
      const out = (await r.json().catch(() => ({}))) as {
        ok?: boolean;
        cooldownSec?: number;
        error?: string;
      };
      if (!r.ok) {
        errEl.hidden = false;
        errEl.textContent = out.error || '发送验证码失败';
        return;
      }
      otpPendingEmail = email;
      localStorage.setItem('dva_last_login_email', email);
      setOtpStep('code');
      startOtpCooldown(out.cooldownSec || 45);
    } catch (err) {
      errEl.hidden = false;
      errEl.textContent = err instanceof Error ? err.message : '网络连接失败';
    } finally {
      sendBtn.disabled = false;
      sendBtn.textContent = '获取邮箱验证码';
    }
  };

  const submitEmailOtpVerify = async () => {
    const otpInp = document.getElementById('login-otp-input') as HTMLInputElement;
    const verifyBtn = document.getElementById('btn-verify-otp') as HTMLButtonElement;
    const errEl = document.getElementById('login-error')!;
    const code = otpInp.value.trim();
    if (!/^\d{6}$/.test(code)) {
      errEl.hidden = false;
      errEl.textContent = '请输入 6 位数字验证码';
      return;
    }
    errEl.hidden = true;
    verifyBtn.disabled = true;
    verifyBtn.textContent = '验证中…';
    try {
      const r = await apiFetch('/api/v1/auth/email/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: otpPendingEmail, code }),
      });
      const out = (await r.json().catch(() => ({}))) as {
        authenticated?: boolean;
        token?: string;
        error?: string;
      };
      if (!r.ok) {
        errEl.hidden = false;
        errEl.textContent = out.error || '验证码不正确或已过期';
        return;
      }
      if (out.token) {
        sessionToken = out.token;
        localStorage.setItem('dva_session_token', out.token);
      }
      otpInp.value = '';
      setOtpStep('email');
      (document.getElementById('login-dialog') as HTMLDialogElement).close();
      if (returnToReport()) return;
      await refreshAll();
      connectNamedSse();
    } catch (err) {
      errEl.hidden = false;
      errEl.textContent = err instanceof Error ? err.message : '网络请求异常';
    } finally {
      verifyBtn.disabled = false;
      verifyBtn.textContent = '验证并登录';
    }
  };

  document.getElementById('btn-send-otp')?.addEventListener('click', () => void requestEmailOtp());
  document.getElementById('login-email-input')?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      void requestEmailOtp();
    }
  });
  document.getElementById('btn-verify-otp')?.addEventListener('click', () => void submitEmailOtpVerify());
  document.getElementById('login-otp-input')?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      void submitEmailOtpVerify();
    }
  });
  document.getElementById('login-otp-input')?.addEventListener('input', (ev) => {
    const inp = ev.target as HTMLInputElement;
    inp.value = inp.value.replace(/\D+/g, '').slice(0, 6);
    if (inp.value.length === 6) {
      void submitEmailOtpVerify();
    }
  });
  document.getElementById('btn-change-email')?.addEventListener('click', () => {
    setOtpStep('email');
  });
  document.getElementById('btn-resend-otp')?.addEventListener('click', () => {
    if (otpResendRemainSec <= 0) void requestEmailOtp();
  });

  document.getElementById('login-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const pwdInput = document.getElementById('login-password') as HTMLInputElement;
    const errEl = document.getElementById('login-error')!;
    const r = await apiFetch('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: pwdInput.value.trim(), label: 'web' }),
    });
    const data = (await r.json().catch(() => ({}))) as { token?: string; error?: string };
    if (!r.ok) {
      errEl.hidden = false;
      errEl.textContent = data.error || '访问口令不正确';
      return;
    }
    if (data.token) {
      sessionToken = data.token;
      localStorage.setItem('dva_session_token', data.token);
    }
    errEl.hidden = true;
    pwdInput.value = '';
    if (returnToReport()) return;
    (document.getElementById('login-dialog') as HTMLDialogElement).close();
    await refreshAll();
    connectNamedSse();
    if (currentAuthMode === 'bootstrap_token') {
      openSettingsTab('security');
    }
  });

  // Model Provider Choice Cards, Quick Picks, Save Profile vs Activate & Test
  document.getElementById('cfg-router-model')?.addEventListener('input', () => {
    renderModelQuickPicks();
  });

  document.getElementById('cfg-router-key')?.addEventListener('input', () => {
    syncModelActionButtons();
  });

  document.getElementById('model-presets-bar')?.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-preset]');
    if (!btn?.dataset.preset) return;
    selectDraftProvider(btn.dataset.preset, false);
  });

  document.getElementById('model-quick-picks')?.addEventListener('click', (ev) => {
    const chip = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-pick-model]');
    if (!chip) return;
    const modelInput = document.getElementById('cfg-router-model') as HTMLInputElement | null;
    if (modelInput) {
      modelInput.value = chip.dataset.pickModel ?? '';
      renderModelQuickPicks();
    }
  });

  const saveModelSettings = async (activate: boolean): Promise<void> => {
    const provider =
      (document.getElementById('cfg-router-provider') as HTMLInputElement).value ||
      selectedDraftProvider;
    const rawModel = (document.getElementById('cfg-router-model') as HTMLInputElement).value.trim();
    const model =
      provider === 'codex' && !rawModel
        ? 'codex-default'
        : rawModel ||
          modelProvidersCache.find((p) => p.id === provider)?.defaultModel ||
          'codex-default';
    const baseUrl = (document.getElementById('cfg-router-url') as HTMLInputElement).value.trim();
    const routerKey = (document.getElementById('cfg-router-key') as HTMLInputElement).value.trim();
    const fb = document.getElementById('model-save-feedback')!;

    const choice = modelProvidersCache.find((p) => p.id === provider);
    if (choice?.needsApiKey && !routerKey && !choice.hasApiKey) {
      fb.textContent = activate
        ? '请先填写 API Key 后再启用该模型'
        : '请先填写 API Key 后再保存配置';
      (document.getElementById('cfg-router-key') as HTMLInputElement | null)?.focus();
      return;
    }

    const plannerModel =
      provider === 'deepseek' && model === 'deepseek-chat'
        ? 'deepseek-reasoner'
        : provider === 'gemini' && model === 'gemini-4-hydrogen-low'
          ? 'gemini-4-neon-medium'
          : model;

    fb.textContent = '保存中…';
    const res = await apiFetch('/api/v1/settings/models', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        activate,
        router: {
          provider,
          model,
          base_url: baseUrl,
          api_key: routerKey || '__KEEP__',
        },
        planner: {
          provider,
          model: plannerModel,
          base_url: baseUrl,
          api_key: routerKey || '__KEEP__',
        },
      }),
    });

    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      activated?: boolean;
      runtime?: BrainRuntimeSnapshot;
      providers?: BrainProviderChoice[];
      router?: { provider?: string };
    };
    if (!res.ok) {
      fb.textContent = data.error || `保存失败 · HTTP ${res.status}`;
      return;
    }

    (document.getElementById('cfg-router-key') as HTMLInputElement).value = '';
    if (activate) {
      savedRouterProvider = provider;
    } else if (data.router?.provider) {
      savedRouterProvider = data.router.provider;
    }
    if (data.runtime) state.brainRuntime = data.runtime;
    if (data.providers) {
      modelProvidersCache = data.providers;
      state.brainProviders = data.providers;
    }
    renderComposerModelBadge();
    renderModelRuntimeCard();
    selectDraftProvider(provider, true);
    const activeLabel = state.brainRuntime?.activeProviderLabel || savedRouterProvider;
    fb.textContent = activate
      ? '已保存并设为当前使用'
      : `配置已保存 · 当前仍使用 ${activeLabel}`;
  };

  document.getElementById('btn-save-only-model')?.addEventListener('click', () => {
    void saveModelSettings(false);
  });

  document.getElementById('model-settings-form')?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    void saveModelSettings(true);
  });

  document.getElementById('btn-test-router')?.addEventListener('click', async () => {
    const fb = document.getElementById('model-save-feedback')!;
    const provider =
      (document.getElementById('cfg-router-provider') as HTMLInputElement).value ||
      selectedDraftProvider;
    const rawModel = (document.getElementById('cfg-router-model') as HTMLInputElement).value.trim();
    const model =
      provider === 'codex' && !rawModel
        ? 'codex-default'
        : rawModel ||
          modelProvidersCache.find((p) => p.id === provider)?.defaultModel ||
          'codex-default';
    const baseUrl = (document.getElementById('cfg-router-url') as HTMLInputElement).value.trim();
    const routerKey = (document.getElementById('cfg-router-key') as HTMLInputElement).value.trim();

    fb.textContent = '测试连接中…';
    const res = await apiFetch('/api/v1/settings/models/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slot: 'router',
        draft: {
          provider,
          model,
          base_url: baseUrl,
          api_key: routerKey || '__KEEP__',
        },
      }),
    });
    if (res.ok) {
      const report = (await res.json()) as { ok: boolean; detail: string; latencyMs: number };
      fb.textContent = `${report.detail} · ${report.latencyMs}ms`;
    } else {
      fb.textContent = `测试失败 · HTTP ${res.status}`;
    }
  });

  document.getElementById('cfg-assistant-name')?.addEventListener('input', (ev) => {
    const val = (ev.target as HTMLInputElement).value.trim() || 'D.va';
    const welcomeInp = document.getElementById('cfg-assistant-welcome') as HTMLInputElement | null;
    if (welcomeInp) {
      welcomeInp.placeholder = `嗨，我是 ${val}`;
    }
  });

  document.getElementById('identity-settings-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const nameInp = document.getElementById('cfg-assistant-name') as HTMLInputElement;
    const welcomeInp = document.getElementById('cfg-assistant-welcome') as HTMLInputElement;
    const fb = document.getElementById('identity-save-feedback')!;
    const name = nameInp.value.trim();
    if (!name) {
      nameInp.focus();
      return;
    }
    const welcomeTitle = welcomeInp.value.trim() || `嗨，我是 ${name}`;
    fb.textContent = '保存中…';
    const res = await apiFetch('/api/v1/settings/appearance', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, welcomeTitle }),
    });
    const out = (await res.json().catch(() => ({}))) as Partial<AssistantIdentity> & {
      error?: string;
    };
    if (!res.ok) {
      fb.textContent = out.error || `保存失败 · HTTP ${res.status}`;
      return;
    }
    applyAssistantIdentity(out);
    fb.textContent = '已保存';
  });

  const submitSoulAction = async (activate: boolean): Promise<void> => {
    const editor = document.getElementById('soul-md-editor') as HTMLTextAreaElement;
    const nameInp = document.getElementById('soul-custom-name') as HTMLInputElement | null;
    const fb = document.getElementById('soul-save-feedback')!;
    const md = editor.value.trim();
    if (!md) {
      editor.focus();
      return;
    }

    const isCustomDraft =
      selectedSoulDraftId === '__new__' || selectedSoulDraftId.startsWith('custom_');
    const payload: Record<string, unknown> = { activate };

    if (isCustomDraft) {
      const label = (nameInp?.value || '').trim();
      if (!label) {
        fb.textContent = '请先输入自定义灵魂名称';
        nameInp?.focus();
        return;
      }
      payload.upsertCustom = {
        id: selectedSoulDraftId.startsWith('custom_') ? selectedSoulDraftId : undefined,
        label,
        markdown: md,
      };
    } else {
      payload.markdown = md;
    }

    fb.textContent = activate ? '启用中…' : '保存中…';
    const res = await apiFetch('/api/v1/context/soul', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const out = (await res.json().catch(() => ({}))) as {
      error?: string;
      soulMd?: string;
      customSouls?: CustomSoulProfile[];
      savedCustom?: CustomSoulProfile | null;
    };
    if (!res.ok) {
      fb.textContent = out.error || `保存失败 · HTTP ${res.status}`;
      return;
    }
    if (Array.isArray(out.customSouls)) {
      customSoulsCache = out.customSouls;
    }
    if (out.savedCustom?.id) {
      selectedSoulDraftId = out.savedCustom.id;
    }
    if (typeof out.soulMd === 'string') {
      savedSoulMd = out.soulMd;
      if (activate) {
        editor.value = out.soulMd;
        const activeMatch = findMatchingSoulTemplate(out.soulMd);
        if (activeMatch) selectedSoulDraftId = activeMatch.id;
      }
    }
    syncSoulStatusUi();
    const activeMatch = findMatchingSoulTemplate(savedSoulMd);
    const activeName = activeMatch ? activeMatch.label : '自定义';
    fb.textContent = activate
      ? `已设为当前生效 · ${activeName}`
      : `模板已保存 · 当前仍使用 ${activeName}`;
  };

  document.getElementById('soul-md-editor')?.addEventListener('input', () => {
    const fb = document.getElementById('soul-save-feedback');
    if (fb) fb.textContent = '';
    syncSoulStatusUi();
  });

  document.getElementById('soul-custom-name')?.addEventListener('input', () => {
    const fb = document.getElementById('soul-save-feedback');
    if (fb) fb.textContent = '';
    syncSoulStatusUi();
  });

  document.getElementById('memory-md-editor')?.addEventListener('input', () => {
    const fb = document.getElementById('memory-save-feedback');
    if (fb) fb.textContent = '';
    syncMemoryStatusUi();
  });

  // Clicking a tag ONLY previews/selects the draft in the editor without activating it on the server
  document.getElementById('soul-presets-bar')?.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-soul-select]');
    if (!btn?.dataset.soulSelect) return;
    selectSoulDraftTab(btn.dataset.soulSelect, true);
  });

  document.getElementById('soul-settings-form')?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    void submitSoulAction(true);
  });

  document.getElementById('btn-save-only-soul')?.addEventListener('click', () => {
    void submitSoulAction(false);
  });

  document.getElementById('btn-delete-custom-soul')?.addEventListener('click', async () => {
    if (!selectedSoulDraftId.startsWith('custom_')) return;
    const fb = document.getElementById('soul-save-feedback')!;
    fb.textContent = '删除中…';
    const res = await apiFetch('/api/v1/context/soul', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deleteCustomId: selectedSoulDraftId, activate: false }),
    });
    const out = (await res.json().catch(() => ({}))) as {
      error?: string;
      soulMd?: string;
      customSouls?: CustomSoulProfile[];
    };
    if (!res.ok) {
      fb.textContent = out.error || `删除失败 · HTTP ${res.status}`;
      return;
    }
    if (Array.isArray(out.customSouls)) {
      customSoulsCache = out.customSouls;
    }
    if (typeof out.soulMd === 'string') {
      savedSoulMd = out.soulMd;
    }
    const activeMatch = findMatchingSoulTemplate(savedSoulMd);
    selectSoulDraftTab(activeMatch ? activeMatch.id : 'dva', true);
    fb.textContent = '已删除该自定义灵魂';
  });

  document.getElementById('btn-save-memory')?.addEventListener('click', async () => {
    const md = (document.getElementById('memory-md-editor') as HTMLTextAreaElement).value;
    const fb = document.getElementById('memory-save-feedback')!;
    const res = await apiFetch('/api/v1/context/memory', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ markdown: md }),
    });
    if (res.ok) {
      const out = (await res.json().catch(() => ({}))) as { memoryMd?: string };
      savedMemoryMd = typeof out.memoryMd === 'string' ? out.memoryMd : md;
      syncMemoryStatusUi();
      fb.textContent = '已保存';
      void apiFetch('/api/v1/context').then(async (r) => {
        if (!r.ok) return;
        const ctx = (await r.json()) as { memorySummary?: MemorySummarySnapshot };
        if (ctx.memorySummary) renderSettingsEvolutionEntry(ctx.memorySummary);
      });
    }
  });

  document.getElementById('btn-hitl-allow')?.addEventListener('click', () => void submitHitlDecision('allow'));
  document.getElementById('btn-hitl-allow-session')?.addEventListener('click', () => void submitHitlDecision('allow_session'));
  document.getElementById('btn-hitl-deny')?.addEventListener('click', () => void submitHitlDecision('deny'));

  document.addEventListener('keydown', (ev) => {
    const dialog = document.getElementById('hitl-dialog') as HTMLDialogElement;
    if (!dialog.open || !currentHitl) return;
    const tag = (ev.target as HTMLElement)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (ev.key === 'a' || ev.key === 'A') { ev.preventDefault(); void submitHitlDecision('allow'); }
    else if (ev.key === 's' || ev.key === 'S') { ev.preventDefault(); void submitHitlDecision('allow_session'); }
    else if (ev.key === 'd' || ev.key === 'D') { ev.preventDefault(); void submitHitlDecision('deny'); }
  });

  window.addEventListener('pagehide', () => {
    lastBackgroundedAt = Date.now();
    stopVoiceTimers();
    voiceAsr?.abort();
    voiceRecorder.cancel();
    voicePlayer.dispose();
    for (const clip of userVoiceClips.values()) {
      if (clip.objectUrl) {
        try {
          URL.revokeObjectURL(clip.objectUrl);
        } catch {
          // ignore
        }
      }
    }
    for (const tts of assistantTtsCache.values()) {
      if (tts.objectUrl) {
        try {
          URL.revokeObjectURL(tts.objectUrl);
        } catch {
          // ignore
        }
      }
    }
    if (sseReconnectTimer !== null) {
      window.clearTimeout(sseReconnectTimer);
      sseReconnectTimer = null;
    }
    if (globalEventSource) {
      globalEventSource.close();
      globalEventSource = null;
    }
  });

  window.addEventListener('pageshow', (ev) => {
    if (ev.persisted || !globalEventSource || globalEventSource.readyState === EventSource.CLOSED) {
      ensureSseConnectedAndResync(true);
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      lastBackgroundedAt = Date.now();
      return;
    }
    const awayMs = lastBackgroundedAt > 0 ? Date.now() - lastBackgroundedAt : 0;
    ensureSseConnectedAndResync(awayMs > 3_000);
  });

  window.addEventListener('online', () => {
    clearBannerError();
    ensureSseConnectedAndResync(true);
  });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => undefined);
  }
}

void init();
