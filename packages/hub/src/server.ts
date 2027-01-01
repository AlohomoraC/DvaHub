import { AuthRelay } from './auth-relay.js';
import product from '../../../package.json' with { type: 'json' };
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  expandHomePath,
  normalizeVoiceAliases,
  sanitizeVoiceBrief,
  type AuditCategory,
  type AuditSeverity,
  type BrainInferResult,
  type BrainProviderKind,
  type ChannelKind,
  type GatewayDispatchResponse,
  type HubBroadcastEvent,
  type HubConfig,
  type InboundEnvelope,
  type InteractionDecision,
  type InteractionLineComment,
  type InteractionResolvedBy,
  type LocalServiceProbeConfig,
  type MessageAttachment,
  type ModelEndpointConfig,
  type NodeBenchResult,
  type NodeInspectResult,
  type NotificationFeedbackKind,
  type NotificationPriority,
  type NotificationScope,
  type NotificationStatus,
  type SecurityAuditRecord,
  type TaskAttachmentPayload,
  type TaskRecord,
  type ThreadMessageRecord,
  type WatchRule,
} from '@dva/protocol';
import { HubDatabase } from './db.js';
import {
  buildOtpEmailHtml,
  buildSecurityReportEmailHtml,
  isSmtpConfigured,
  sendSmtpMail,
  type SmtpConfig,
} from './smtp-mailer.js';
import { DualTierBrain } from './brain.js';
import { SessionRegistry } from './session-registry.js';
import { NodeMultiplexer } from './node-mux.js';
import { InteractionBus } from './interaction-bus.js';
import { TaskOrchestrator } from './orchestrator.js';
import { ReplyModalityResolver } from './modality.js';
import { VoiceRequestError, audioFormat, decodeClip, clipLimit } from './voice-http.js';
import { VoiceEngine } from './voice-engine.js';
import { FeishuLongConnAdapter } from './feishu-adapter.js';
import { MemoryReflector, matchProject, extractRules } from './memory-reflector.js';
import { FileFirstContextEngine } from './context-memory.js';
import { NamedSseBroker } from './sse-broker.js';
import type { MailSenderFn } from './notification-channels.js';
import { ProactiveNotificationEngine } from './proactive-engine.js';

export interface DvaHubOptions {
  config: HubConfig;
  webDistDir?: string;
  allowDevAutoRegister?: boolean;
  proactiveMailSender?: MailSenderFn;
  proactiveNow?: () => number;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.ico': 'image/x-icon',
};

const ACCEPTED_IMAGE_MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/heic': '.heic',
  'image/heif': '.heif',
};

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MB per image
const ATTACHMENT_UPLOAD_BATCH_SIZE = 6; // Recommended batch size for client batched uploads
const ATTACHMENT_UPLOAD_CONCURRENCY = 3; // Recommended concurrent uploads inside a batch
const MAX_BATCH_UPLOAD_JSON_BYTES = Math.ceil(
  MAX_ATTACHMENT_BYTES * ATTACHMENT_UPLOAD_BATCH_SIZE * 1.45,
);
const MAX_BATCH_UPLOAD_MULTIPART_BYTES =
  MAX_ATTACHMENT_BYTES * ATTACHMENT_UPLOAD_BATCH_SIZE + 512 * 1024;
const MAX_INBOUND_BODY_BYTES = 64 * 1024 * 1024; // 64 MB ceiling for inbound JSON payloads
const MAX_INLINE_BRAIN_IMAGES_BYTES = 24 * 1024 * 1024; // Keep HTTP vision payloads within safe memory/API bounds
const MAX_INLINE_TASK_ATTACHMENTS_BYTES = 32 * 1024 * 1024; // Stay safely under WebSocket 100 MiB maxPayload
const VALID_CHANNELS = new Set<ChannelKind>(['web', 'h5', 'ios', 'feishu', 'car', 'cli']);

function normalizeImageMime(raw: string | undefined | null): string | null {
  const cleaned = (raw || '').split(';')[0]!.trim().toLowerCase();
  if (cleaned === 'image/jpg') return 'image/jpeg';
  return cleaned in ACCEPTED_IMAGE_MIME_TO_EXT ? cleaned : null;
}

function sanitizeFileName(raw: string | undefined | null, fallbackExt: string): string {
  const base = path.basename((raw || '').trim()).replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, '_');
  if (!base || base === '.' || base === '..') {
    return `image${fallbackExt}`;
  }
  return base.slice(0, 120);
}

interface ParsedMultipartPart {
  name: string;
  fileName?: string;
  contentType?: string;
  data: Buffer;
}

function parseMultipartFormData(body: Buffer, boundary: string): ParsedMultipartPart[] {
  const parts: ParsedMultipartPart[] = [];
  const delim = Buffer.from(`--${boundary}`, 'utf8');
  const headerSep = Buffer.from('\r\n\r\n', 'utf8');
  let pos = body.indexOf(delim);
  while (pos !== -1) {
    let partStart = pos + delim.length;
    if (body[partStart] === 0x2d && body[partStart + 1] === 0x2d) break; // closing `--`
    if (body[partStart] === 0x0d && body[partStart + 1] === 0x0a) partStart += 2;
    const nextPos = body.indexOf(delim, partStart);
    if (nextPos === -1) break;
    let partEnd = nextPos;
    if (partEnd >= 2 && body[partEnd - 2] === 0x0d && body[partEnd - 1] === 0x0a) {
      partEnd -= 2;
    }
    const headerEnd = body.indexOf(headerSep, partStart);
    if (headerEnd !== -1 && headerEnd < partEnd) {
      const headerStr = body.subarray(partStart, headerEnd).toString('utf8');
      const data = body.subarray(headerEnd + 4, partEnd);
      const dispLineMatch = headerStr.match(/content-disposition:\s*([^\r\n]+)/i);
      const dispLine = dispLineMatch?.[1] || '';
      const nameMatch = dispLine.match(/(?:^|;\s*)name="([^"]+)"/i);
      const fileNameMatch = dispLine.match(/(?:^|;\s*)filename="([^"]*)"/i);
      const ctMatch = headerStr.match(/content-type:\s*([^\r\n;]+)/i);
      if (nameMatch?.[1]) {
        parts.push({
          name: nameMatch[1],
          fileName: fileNameMatch?.[1] || undefined,
          contentType: ctMatch?.[1]?.trim().toLowerCase(),
          data,
        });
      }
    }
    pos = nextPos;
  }
  return parts;
}

function maskSecret(key: string): string {
  if (!key) return '';
  if (key.length <= 8) return '********';
  return `${key.slice(0, 4)}****${key.slice(-4)}`;
}

function maskEmail(email: string): string {
  const [local, domain] = email.trim().split('@');
  if (!local || !domain) return email;
  const visible = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return `${visible}***@${domain}`;
}

function escapeEmailHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function extractClientIp(req: http.IncomingMessage): string {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0]!.trim();
  }
  const realIp = req.headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) {
    return realIp.trim();
  }
  return (req.socket.remoteAddress || '').replace(/^::ffff:/, '') || '127.0.0.1';
}

function describeUserAgent(uaRaw?: string): string {
  const ua = uaRaw || '';
  if (!ua) return '未知终端';
  const os = /iPhone|iPad/i.test(ua)
    ? 'iOS'
    : /Macintosh|Mac OS X/i.test(ua)
      ? 'macOS'
      : /Android/i.test(ua)
        ? 'Android'
        : /Windows/i.test(ua)
          ? 'Windows'
          : /Linux/i.test(ua)
            ? 'Linux'
            : '终端';
  const browser = /Edg\//i.test(ua)
    ? 'Edge'
    : /Chrome\//i.test(ua)
      ? 'Chrome'
      : /Safari\//i.test(ua)
        ? 'Safari'
        : /Firefox\//i.test(ua)
          ? 'Firefox'
          : /curl|node/i.test(ua)
            ? 'CLI'
            : '浏览器';
  return `${os} · ${browser}`;
}

const DEFAULT_ALLOWED_EMAILS: string[] = (process.env.DVA_ALLOWED_EMAILS || '')
  .split(/[,，;\s]+/)
  .map((e) => e.trim().toLowerCase())
  .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
const DEFAULT_SESSION_TTL_DAYS = 7;

export interface AssistantAppearanceProfile {
  name: string;
  welcomeTitle: string;
  avatarUrl: string;
  faviconUrl: string;
  isCustomAvatar: boolean;
  isCustomFavicon: boolean;
  updatedAt: number;
}

export interface CustomSoulProfile {
  id: string;
  label: string;
  markdown: string;
}

export interface SecuritySettingsConfig {
  allowedEmails: string[];
  sessionTtlDays: number;
  smtp: SmtpConfig;
  reporting: {
    recipients: string[];
    notifyOnLogin: boolean;
    notifyOnTaskDone: boolean;
    notifyOnTaskFailed: boolean;
    notifyOnHighRiskHitl: boolean;
  };
}

export interface ContextualTaskPromptInput {
  rawUserText: string;
  brainTaskPrompt?: string | null;
  priorMessages: ThreadMessageRecord[];
  lookupTask?: (taskId: string) => TaskRecord | null;
}

/**
 * Supervisor -> Worker Context Handoff Assembler (Claude Code Brief + OpenAI Handoff Topic Filter):
 * 1. Slices `priorMessages` strictly AFTER the latest completed topic's `task_link` checkpoint
 *    so earlier dispatched tasks in the same conversation NEVER pollute the new task's prompt.
 *    (Skips across a 0-file halted clarification `task_link` so the discussion right above it is retained.)
 * 2. Combines D.va Brain's self-contained `task_prompt` brief with verbatim current-topic discussion
 *    whenever the user's latest turn is a short confirmation ("认可" / "好的开始") or anaphoric reference.
 */
export function assembleContextualTaskPrompt(input: ContextualTaskPromptInput): string {
  const cleanRaw = input.rawUserText.trim();
  const cleanBrain = (input.brainTaskPrompt || '').trim();
  const priors = input.priorMessages;

  if (priors.length === 0) {
    if (Array.from(cleanRaw).length >= 28) return cleanRaw;
    return cleanBrain.length > cleanRaw.length ? cleanBrain : cleanRaw;
  }

  const isHaltedClarificationTaskLink = (msg: ThreadMessageRecord): boolean => {
    if (msg.meta?.kind !== 'task_link' || typeof msg.meta.taskId !== 'string') {
      return false;
    }
    const linked = input.lookupTask?.(msg.meta.taskId) ?? null;
    if (!linked) return false;
    const zeroEdits = (linked.diffStat?.filesChanged ?? 0) === 0;
    const shortOrigPrompt = Array.from((linked.prompt || '').trim()).length <= 16;
    const askedClarification = /(请确认|请告知|请选择|你想执行哪一项|请贴一下|未附带.*上下文|需要你确认)/.test(
      linked.finalSummaryMd || '',
    );
    return zeroEdits && (askedClarification || shortOrigPrompt);
  };

  let boundaryIdx = -1;
  for (let i = priors.length - 1; i >= 0; i--) {
    const m = priors[i]!;
    if (m.meta?.kind === 'task_link') {
      if (isHaltedClarificationTaskLink(m)) {
        continue;
      }
      boundaryIdx = i;
      break;
    }
  }

  const topicMessages = priors
    .slice(boundaryIdx + 1)
    .filter((m) => m.meta?.kind !== 'memory' && !isHaltedClarificationTaskLink(m))
    .slice(-6);

  const rawLen = Array.from(cleanRaw).length;
  const lastAssistantMsg = [...topicMessages].reverse().find((m) => m.role === 'assistant');
  const assistantInvitedConfirm = Boolean(
    lastAssistantMsg &&
      /(建议.*方案|改造方案|如果你认可|回复一声|确认后|需要我.*落地|请告知你想执行哪一项|要不要我)/.test(
        lastAssistantMsg.contentMd,
      ),
  );
  const isShortOrConfirm =
    rawLen <= 28 ||
    /^(认可|同意|可以|好的?|行|没问题|开始|开干|落地|执行|照做|继续|就这样|安排|搞吧|弄吧|按这个|就按)/.test(
      cleanRaw,
    );
  const hasAnaphoricRef =
    /(刚才|上面|上述|前面|那个方案|这个方案|改造方案|方案[一二三123]|第[一二三123][点项个条]|按你说的|照你说的|你提的|也改了|顺便把)/.test(
      cleanRaw,
    );

  const needsTopicContext =
    topicMessages.length > 0 &&
    (isShortOrConfirm ||
      hasAnaphoricRef ||
      assistantInvitedConfirm ||
      cleanBrain.length > cleanRaw.length + 24);

  if (!needsTopicContext) {
    if (rawLen >= 28) return cleanRaw;
    return cleanBrain.length > cleanRaw.length ? cleanBrain : cleanRaw;
  }

  const topicLines = topicMessages.map((m) => {
    const speaker = m.role === 'user' ? '用户' : 'D.va';
    const body = m.contentMd.trim().slice(0, 1200);
    return `- ${speaker}：${body}`;
  });
  topicLines.push(`- 用户最新确认：${cleanRaw}`);

  const goalSection =
    cleanBrain && cleanBrain !== cleanRaw
      ? cleanBrain
      : '请依据下方同会话本轮敲定的方案与用户最新确认指令落地执行。';

  return `## 任务目标\n${goalSection}\n\n## 关联对话上下文\n${topicLines.join('\n')}`;
}

export class DvaHubServer {
  public readonly db: HubDatabase;
  private readonly reflector: MemoryReflector;
  public readonly contextEngine: FileFirstContextEngine;
  public readonly sseBroker: NamedSseBroker;
  public readonly brain: DualTierBrain;
  public readonly sessions: SessionRegistry;
  public readonly nodeMux: NodeMultiplexer;
  private readonly authRelay: AuthRelay;
  public readonly interactionBus: InteractionBus;
  public readonly orchestrator: TaskOrchestrator;
  public readonly modalityResolver: ReplyModalityResolver;
  public readonly voiceEngine: VoiceEngine;
  public readonly feishu: FeishuLongConnAdapter;
  public readonly proactive: ProactiveNotificationEngine;
  private readonly lastKnownMachineStatus = new Map<string, 'online' | 'offline'>();

  private readonly httpServer: http.Server;
  private readonly wssNode = new WebSocketServer({ noServer: true });
  private readonly wssEvents = new WebSocketServer({ noServer: true });
  private readonly wssWatch = new WebSocketServer({ noServer: true });
  private readonly wssVoice = new WebSocketServer({ noServer: true });

  private readonly eventClients = new Set<WebSocket>();
  private readonly handsFreeVoiceClients = new Set<WebSocket>();
  private readonly activeInboundAborts = new Map<string, AbortController>();
  private readonly activeInboundPromises = new Map<string, Promise<GatewayDispatchResponse>>();
  private readonly recentInboundResults = new Map<
    string,
    { reply: GatewayDispatchResponse; expiresAt: number }
  >();
  private readonly webDistDir: string;
  private readonly attachmentsDir: string;

  constructor(private readonly options: DvaHubOptions) {
    this.db = new HubDatabase(options.config.server.db_path);
    const dbPathRaw = options.config.server.db_path;
    this.attachmentsDir =
      dbPathRaw === ':memory:'
        ? path.join(os.tmpdir(), `dva-attachments-${process.pid}-${crypto.randomUUID().slice(0, 6)}`)
        : path.join(path.dirname(expandHomePath(dbPathRaw)), 'attachments');
    fs.mkdirSync(this.attachmentsDir, { recursive: true });
    this.contextEngine = new FileFirstContextEngine(
      options.config.server.context_dir || '~/.dva/context',
      this.db,
    );

    // Restore hot-persisted model configs from SQLite if previously saved via Web Control Surface
    const persistedModels = this.db.getSetting<{
      router?: ModelEndpointConfig;
      planner?: ModelEndpointConfig;
      profiles?: Partial<Record<BrainProviderKind, { model: string; base_url: string; api_key: string }>>;
    }>('models');
    const routerCfg = persistedModels?.router ?? options.config.models.router;
    const plannerCfg = persistedModels?.planner ?? options.config.models.planner;

    this.brain = new DualTierBrain(routerCfg, plannerCfg, persistedModels?.profiles);
    this.reflector = new MemoryReflector(async (rule, project, threadId, meta) => {
      try {
        const scope = await this.contextEngine.learn(rule, project, meta);
        if (scope) this.broadcastEvent({ type: 'memory.updated', scope });
      } catch (error) {
        console.error('[memory] reflection failed', error);
        const message = this.db.addThreadMessage({
          threadId, role: 'assistant', contentMd: '记忆更新异常，请检查记忆文件与日志。',
          meta: { kind: 'error' },
        });
        this.broadcastEvent({ type: 'message.created', message });
      }
    });
    this.brain.setRelatedMemoryProvider((text, project) =>
      this.contextEngine.relevantMemory(text, project));
    this.brain.setStartupMemoryProvider(() => this.contextEngine.readStartupMemoryMd());
    this.brain.setAssistantPersonaProvider(() => ({
      name: this.getAssistantProfile().name,
      soulMd: this.contextEngine.readSoulMd(),
    }));

    this.sessions = new SessionRegistry(this.db);
    this.modalityResolver = new ReplyModalityResolver();
    this.voiceEngine = new VoiceEngine(options.config.voice);

    const broadcast = (ev: HubBroadcastEvent) => this.broadcastEvent(ev);

    this.nodeMux = new NodeMultiplexer(
      this.db,
      broadcast,
      options.allowDevAutoRegister ?? false,
    );

    this.authRelay = new AuthRelay(this.nodeMux, s => {
      if (['done', 'failed', 'expired', 'offline'].includes(s.status)) {
        this.db.finishAuthCard(s.threadId, s.id, s.status);
      }
      this.broadcastEvent({ type: 'auth_session', id: s.id, threadId: s.threadId });
      if (s.status === 'done') {
        const machine = this.db.getMachine(s.machineId);
        const driver = machine?.drivers.find(d => d.agentKind === s.agentKind);
        if (machine && driver) {
          driver.healthy = true;
          this.broadcastEvent({ type: 'machine.updated', machine: this.db.upsertMachineOnline(machine) });
        }
      }
    });
    this.nodeMux.authEvent = (id, event) => this.authRelay.receive(id, event);
    this.nodeMux.authOffline = id => this.authRelay.offline(id);

    this.sseBroker = new NamedSseBroker(
      (sessionRefId) => {
        void this.nodeMux.retainExternalWatcher(sessionRefId);
      },
      (sessionRefId) => {
        void this.nodeMux.releaseExternalWatcher(sessionRefId);
      },
    );
    let lastActivityBroadcastAt = 0;
    this.nodeMux.setStreamChunkForwarder((chunk) => {
      this.sseBroker.publishSessionChunk(chunk);
      const now = Date.now();
      if (now - lastActivityBroadcastAt >= 120 || chunk.chunk.includes('\n')) {
        lastActivityBroadcastAt = now;
        this.broadcastEvent({
          type: 'task.activity',
          taskId: chunk.taskId,
          sessionRefId: chunk.sessionRefId,
          stream: chunk.stream,
          chunk: chunk.chunk.slice(0, 400),
          timestamp: chunk.timestamp,
        });
      }
    });

    // Enable Hub -> Online Client delegated Brain inference for `codex` / `antigravity` / `claude`
    this.brain.setDelegatedNodeInfer(async (agentKind, systemPrompt, userPrompt, timeoutMs, model) => {
      const machineId = this.nodeMux.findAnyOnlineMachineWithDriver(agentKind);
      if (!machineId) return null;
      const mach = this.db.getMachine(machineId);
      const drv = mach?.drivers.find((d) => d.agentKind === agentKind);
      const res = await this.nodeMux.sendRequest<BrainInferResult>(
        machineId,
        'brain.infer',
        { agentKind, model, systemPrompt, userPrompt, timeoutMs },
        timeoutMs + 2000,
      );
      if (!res?.text) return null;
      return {
        text: res.text,
        machineId,
        displayName: mach?.displayName || machineId,
        usedAgentKind: res.usedAgentKind || agentKind,
        driverVersion: drv?.version,
      };
    });

    this.interactionBus = new InteractionBus(
      this.db,
      this.nodeMux,
      broadcast,
      options.config.channels.car.defer_high_risk_hitl,
    );
    this.orchestrator = new TaskOrchestrator(
      this.db,
      this.brain,
      this.sessions,
      this.nodeMux,
      this.interactionBus,
      broadcast,
    );
    this.orchestrator.setProjectNotesReader((projectId, prompt) => {
      const project = this.db.getProject(projectId);
      return [
        this.contextEngine.readProjectAgentNotes(projectId),
        this.contextEngine.relevantMemory(prompt, project ?? undefined),
      ].filter(Boolean).join('\n\n') || null;
    });

    this.feishu = new FeishuLongConnAdapter(
      options.config.channels.feishu,
      this.voiceEngine,
      (env) => this.processInbound(env),
      {
        onCardDecision: (interactionId, action) =>
          this.interactionBus.resolve(interactionId, { action }, 'feishu'),
      },
    );

    this.proactive = new ProactiveNotificationEngine({
      db: this.db,
      contextEngine: this.contextEngine,
      broadcast,
      getAssistantName: () => this.getAssistantProfile().name,
      getPublicBaseUrl: () => this.options.config.server.public_base_url,
      getSecuritySmtp: () => {
        const sec = this.getSecurityConfig();
        return { smtp: sec.smtp, recipients: sec.reporting.recipients };
      },
      getBrainRuntime: () => this.brain.getRuntimeSnapshot(this.db.listMachines()),
      inspectOnlineMachines: (probes) => this.collectOnlineNodesInspection('', probes),
      isMachineOnline: (machineId) => this.nodeMux.isMachineOnline(machineId),
      requiredAdminToken: this.requiredAdminToken,
      sendMail: options.proactiveMailSender,
      now: options.proactiveNow,
    });

    this.interactionBus.onInteractionCreated((rec) => {
      void this.feishu.notifyInteractionCreated(rec);
      const msg = this.db.addThreadMessage({
        threadId: rec.taskId,
        role: 'system',
        contentMd: `⚠️ **等待你拍板确认** (\`${rec.kind}\` · 风险 \`${rec.riskLevel}\`)`,
        meta: { kind: 'hitl', interactionId: rec.interactionId },
      });
      this.broadcastEvent({ type: 'message.created', message: msg });

      const task = this.db.getTask(rec.taskId);
      const cmdOrSummary = String(
        rec.payload.command || rec.payload.summary || rec.payload.title || rec.kind,
      );
      this.recordAudit({
        category: 'hitl',
        action: 'hitl.requested',
        severity: rec.riskLevel === 'high' ? 'critical' : 'warn',
        actor: task?.assignedAgent || 'agent',
        target: task ? `${task.title} (${rec.taskId})` : rec.taskId,
        summary: `拦截待确认操作 [${rec.kind}]：${cmdOrSummary.slice(0, 120)}`,
        detail: {
          interactionId: rec.interactionId,
          taskId: rec.taskId,
          riskLevel: rec.riskLevel,
          payload: rec.payload,
        },
      });

      const sec = this.getSecurityConfig();
      const assistantName = this.getAssistantProfile().name;
      void this.proactive.onInteractionCreated(rec, task).catch(() => undefined);
      if (sec.reporting.notifyOnHighRiskHitl && isSmtpConfigured(sec.smtp)) {
        void this.sendSecurityReportEmail({
          subject: `[${assistantName} 待确认] 高风险操作拦截 · ${task?.title || rec.kind}`,
          badge: '高危待确认',
          badgeColor: '#d97706',
          title: `任务「${escapeEmailHtml(task?.title || rec.taskId)}」请求执行敏感操作`,
          rows: [
            { label: '拦截类型', value: escapeEmailHtml(`${rec.kind} · 风险等级 ${rec.riskLevel}`) },
            { label: '请求内容', value: `<code>${escapeEmailHtml(cmdOrSummary.slice(0, 260))}</code>` },
            { label: '工作目录', value: escapeEmailHtml(String(rec.payload.cwd || '-')) },
            { label: '发生时间', value: new Date(rec.createdAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) },
          ],
          bodyHtml: `请打开 ${escapeEmailHtml(assistantName)} 控制中心审阅并确认批准或驳回该操作。`,
        });
      }
    });
    this.interactionBus.onInteractionResolved((rec) => {
      this.feishu.notifyInteractionResolved(rec);
      const task = this.db.getTask(rec.taskId);
      void this.proactive.onInteractionResolved(rec, task).catch(() => undefined);
      this.recordAudit({
        category: 'hitl',
        action: 'hitl.resolved',
        severity: 'info',
        actor: rec.resolvedBy || 'web',
        target: rec.taskId,
        summary: `审批已处理 [${rec.kind}] · 决策: ${rec.decision?.action || 'resolved'}`,
        detail: {
          interactionId: rec.interactionId,
          decision: rec.decision,
          resolvedBy: rec.resolvedBy,
        },
      });
    });
    this.orchestrator.onTaskCompleted((task, milestoneId) => this.handleAsyncTaskCompleted(task, milestoneId));

    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    this.webDistDir =
      options.webDistDir ??
      path.resolve(currentDir, '../../web/dist/public');

    this.httpServer = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
    // Keep HTTP keep-alive longer than typical reverse-proxy (Caddy/Nginx) idle reuse windows
    // to prevent 502 / ECONNRESET races after short idle gaps, and disable Node's default 5-min
    // requestTimeout so SSE and long Brain streaming turns never terminate mid-flight.
    this.httpServer.keepAliveTimeout = 65_000;
    this.httpServer.headersTimeout = 70_000;
    this.httpServer.requestTimeout = 0;
    this.setupWebSocketUpgrades();
  }

  async start(): Promise<{ host: string; port: number }> {
    const [hostPart, portPart] = this.parseListen(this.options.config.server.listen);
    await new Promise<void>((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(portPart, hostPart, () => resolve());
    });

    this.nodeMux.startHeartbeat(20_000);
    this.sseBroker.startHeartbeat(15_000);
    this.interactionBus.startTimeoutSweeper(60_000);
    this.proactive.start(60_000);
    void this.brain.warmup();
    await this.feishu.start();

    const addr = this.httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : portPart;
    return { host: hostPart, port };
  }

  async stop(): Promise<void> {
    this.proactive.stop();
    this.interactionBus.stopTimeoutSweeper();
    this.brain.dispose();
    this.sseBroker.closeAll();
    this.nodeMux.closeAll();
    for (const ws of this.eventClients) ws.terminate();
    for (const ws of this.handsFreeVoiceClients) ws.terminate();
    for (const wss of [this.wssNode, this.wssEvents, this.wssWatch, this.wssVoice]) {
      for (const client of wss.clients) {
        client.terminate();
      }
      wss.close();
    }
    this.httpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      this.httpServer.close(() => resolve());
    });
    this.reflector.close();
    await this.contextEngine.drain();
    this.db.close();
  }

  // ==========================================================================
  // Unified Multi-Channel Inbound Pipeline (+ Explicit Memory Rule Capture)
  // ==========================================================================

  async processInbound(
    envelope: InboundEnvelope,
    signal?: AbortSignal,
  ): Promise<GatewayDispatchResponse> {
    if (envelope.inputModality !== 'audio') return this.routeInbound(envelope, signal);
    const transcript = envelope.text?.trim()
      ? normalizeVoiceAliases(envelope.text.trim()).normalizedText
      : await this.transcribeClip(
          decodeClip(envelope.audioBufferBase64),
          audioFormat(envelope.audioFormat ?? 'wav'),
          signal,
        );
    const reply = await this.routeInbound(
      { ...envelope, text: transcript, audioBufferBase64: undefined },
      signal,
    );
    return { ...reply, transcript };
  }

  private async routeInbound(
    envelope: InboundEnvelope,
    signal?: AbortSignal,
  ): Promise<GatewayDispatchResponse> {
    const text = (envelope.text ?? '').trim();

    const { publicAttachments, brainImages, taskAttachments } =
      this.resolveInboundAttachments(envelope);

    const hasOriginConv = Boolean(
      envelope.replyToTaskId &&
        envelope.conversationId &&
        envelope.conversationId.trim().startsWith('conv_'),
    );
    const isTaskThread = Boolean(envelope.replyToTaskId) && !hasOriginConv;
    const activeThreadId = hasOriginConv
      ? envelope.conversationId!.trim()
      : envelope.replyToTaskId ||
        envelope.conversationId?.trim() ||
        `conv_${crypto.randomUUID().slice(0, 12)}`;

    const priorMessages = this.db.listThreadMessages(activeThreadId, 24);
    let effectiveBrainImages = brainImages;
    let effectiveTaskAttachments = taskAttachments;
    if (brainImages.length === 0 && !isTaskThread && priorMessages.length > 0) {
      let lastTaskLinkIdx = -1;
      for (let i = priorMessages.length - 1; i >= 0; i--) {
        if (priorMessages[i]!.role === 'assistant' && priorMessages[i]!.meta?.kind === 'task_link') {
          lastTaskLinkIdx = i;
          break;
        }
      }
      const inheritedIds: string[] = [];
      const topicSlice = priorMessages.slice(lastTaskLinkIdx + 1);
      for (let i = topicSlice.length - 1; i >= 0; i--) {
        const rawAtts = topicSlice[i]!.meta?.attachments;
        if (!Array.isArray(rawAtts)) continue;
        for (const att of rawAtts) {
          const aid =
            att && typeof att === 'object' && 'attachmentId' in att && typeof att.attachmentId === 'string'
              ? att.attachmentId
              : '';
          if (aid && !inheritedIds.includes(aid)) {
            inheritedIds.push(aid);
          }
        }
      }
      if (inheritedIds.length > 0) {
        const inherited = this.resolveInboundAttachments({
          ...envelope,
          attachmentIds: inheritedIds,
          attachments: undefined,
        });
        effectiveBrainImages = inherited.brainImages;
        effectiveTaskAttachments = inherited.taskAttachments;
      }
    }
    const hasUserInput = Boolean(text || publicAttachments.length > 0);

    if (hasUserInput) {
      if (!isTaskThread) {
        const conv = this.db.upsertConversation({
          conversationId: activeThreadId,
          title: text || '图片咨询',
          sourceChannel: envelope.channel,
          sourceDeviceId: envelope.sourceDeviceId ?? null,
        });
        this.broadcastEvent({ type: 'conversation.updated', conversation: conv });
      }
      const userMeta: Record<string, unknown> = {};
      if (publicAttachments.length > 0) userMeta.attachments = publicAttachments;
      if (envelope.inputModality === 'audio') {
        userMeta.inputModality = 'audio';
        if (typeof envelope.sourceMeta?.voiceDurationMs === 'number' && envelope.sourceMeta.voiceDurationMs > 0) {
          userMeta.voiceDurationMs = envelope.sourceMeta.voiceDurationMs;
        }
        if (typeof envelope.sourceMeta?.voiceMimeType === 'string' && envelope.sourceMeta.voiceMimeType) {
          userMeta.voiceMimeType = envelope.sourceMeta.voiceMimeType;
        }
      }
      const userMsg = this.db.addThreadMessage({
        threadId: activeThreadId,
        role: 'user',
        contentMd: text,
        sourceChannel: envelope.channel,
        sourceDeviceId: envelope.sourceDeviceId ?? null,
        meta: Object.keys(userMeta).length > 0 ? userMeta : null,
      });
      this.broadcastEvent({ type: 'message.created', message: userMsg });
    }

    const effectiveTextForBrain =
      text ||
      (publicAttachments.length > 0
        ? `请查看我上传的 ${publicAttachments.length} 张图片并帮我分析或给出建议。`
        : '');

    const link = priorMessages.findLast(m => m.meta?.kind === 'task_link')?.meta?.taskId;
    const taskId = envelope.replyToTaskId || (typeof link === 'string' ? link : null);
    const linked = taskId ? this.db.getTask(taskId) : null;
    const projects = this.db.listProjects();
    const target = envelope.explicitTargetProject || (envelope.replyToTaskId ? linked?.projectId : undefined);
    const priorUserText = priorMessages.findLast(m => m.role === 'user')?.contentMd;
    const project = matchProject(text, projects, target) ??
      this.brain.memoryAliasProject(text, projects) ??
      (linked ? projects.find(p => p.projectId === linked.projectId)
        : matchProject(priorUserText ?? '', projects));
    const feedback = !!linked && ['done', 'failed', 'parked'].includes(linked.status);
    this.reflector.observe(activeThreadId, {
      text,
      project,
      feedback,
      priorUserText,
      taskId: linked?.taskId ?? undefined,
    });

    // Check explicit "记住：..." memory instruction before routing
    const explicitRule = this.contextEngine.extractExplicitRememberRule(text);
    if (explicitRule) {
      if (!isTaskThread && priorMessages.length === 0) {
        const renamed = this.db.renameConversationTitle(activeThreadId, '更新个人偏好');
        if (renamed) this.broadcastEvent({ type: 'conversation.updated', conversation: renamed });
      }
      const ack = extractRules(text).length ? '已收到，将在后台整理记忆。' : '未保存，请提供不含敏感信息的长期规则。';
      const savedMsg = this.db.addThreadMessage({
        threadId: activeThreadId,
        role: 'assistant',
        contentMd: ack,
        meta: { kind: 'memory' },
      });
      this.broadcastEvent({ type: 'message.created', message: savedMsg });
      return {
        requestId: envelope.requestId,
        conversationId: isTaskThread ? null : activeThreadId,
        intent: 'query_status',
        decision: {
          intent: 'query_status',
          target_machine: null,
          target_project: null,
          target_agent: null,
          target_task_id: null,
          modality_override: 'auto',
          voice_ack: ack,
          confidence: 1,
          clarify_question: null,
        },
        outputModality: 'text_only',
        textReply: ack,
        twoLineFallbackText: ack,
        spokenText: null,
        task: null,
      };
    }

    const enrichedEnvelope: InboundEnvelope = {
      ...envelope,
      conversationId: isTaskThread ? null : activeThreadId,
      text: effectiveTextForBrain,
      handsFreeActive: envelope.handsFreeActive ?? this.handsFreeVoiceClients.size > 0,
    };

    // Fast-path deterministic routing when targeting a specific task (`replyToTaskId` set):
    // Directly resolve pending HITL or dispatch follow-up/retry to the task in <20ms without LLM router delay or misclassification.
    if (envelope.replyToTaskId) {
      const taskRes = await this.processDirectTaskThreadInbound(
        envelope.replyToTaskId,
        effectiveTextForBrain,
        enrichedEnvelope,
        effectiveTaskAttachments,
      );
      if (hasOriginConv) {
        const linkedTask = taskRes.task ?? this.db.getTask(envelope.replyToTaskId);
        const convAck = this.db.addThreadMessage({
          threadId: activeThreadId,
          role: 'assistant',
          contentMd: taskRes.textReply,
          sourceChannel: enrichedEnvelope.channel,
          sourceDeviceId: enrichedEnvelope.sourceDeviceId ?? null,
          meta: linkedTask
            ? { kind: 'task_link', taskId: linkedTask.taskId, taskTitle: linkedTask.title }
            : { kind: taskRes.intent },
        });
        this.broadcastEvent({ type: 'message.created', message: convAck });
        return {
          ...taskRes,
          conversationId: activeThreadId,
        };
      }
      return taskRes;
    }

    const snapshot = {
      machines: this.db.listMachines(),
      projects,
      recentTasks: this.db.listTasks(10),
      pendingInteractions: this.db.listPendingInteractions(),
    };

    this.sseBroker.publishNamedEvent('thinking', {
      requestId: enrichedEnvelope.requestId,
      threadId: activeThreadId,
      message: `${this.getAssistantProfile().name} 正在思考`,
    });

    const clientInspections = await this.collectOnlineNodesInspection(text);
    if (signal?.aborted) {
      return this.finalizeCancelledInbound(activeThreadId, isTaskThread, enrichedEnvelope, '', '');
    }

    let accumulatedThinking = '';
    let streamedReplyText = '';
    let decision: GatewayDispatchResponse['decision'];
    try {
      decision = await this.brain.route(enrichedEnvelope, snapshot, {
        signal,
        memoryProject: project,
        recentMessages: priorMessages,
        clientInspections,
        attachments: effectiveBrainImages.length > 0 ? effectiveBrainImages : undefined,
        onThinkingDelta: (delta) => {
          if (signal?.aborted) return;
          accumulatedThinking += delta;
          this.broadcastEvent({
            type: 'stream.delta',
            requestId: enrichedEnvelope.requestId,
            threadId: activeThreadId,
            kind: 'thinking',
            delta,
          });
        },
        onReplyDelta: (delta) => {
          if (signal?.aborted) return;
          streamedReplyText += delta;
          this.broadcastEvent({
            type: 'stream.delta',
            requestId: enrichedEnvelope.requestId,
            threadId: activeThreadId,
            kind: 'content',
            delta,
          });
        },
      });
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.message === 'DVA_ABORTED')) {
        return this.finalizeCancelledInbound(
          activeThreadId,
          isTaskThread,
          enrichedEnvelope,
          streamedReplyText,
          accumulatedThinking,
        );
      }
      throw err;
    }

    if (signal?.aborted) {
      return this.finalizeCancelledInbound(
        activeThreadId,
        isTaskThread,
        enrichedEnvelope,
        streamedReplyText,
        accumulatedThinking,
      );
    }

    // Apply D.va's <= 8-char conversation naming on the first turn of a conversation
    if (!isTaskThread && priorMessages.length === 0) {
      const candidateTitle =
        decision.conv_title?.trim() ||
        (decision.intent === 'query_status' ? '客户端任务状态' : text);
      const renamed = this.db.renameConversationTitle(activeThreadId, candidateTitle);
      if (renamed) {
        this.broadcastEvent({ type: 'conversation.updated', conversation: renamed });
      }
    }
    this.broadcastEvent({
      type: 'route.decided',
      requestId: enrichedEnvelope.requestId,
      intent: decision.intent,
      targetMachine: decision.target_machine,
      targetProject: decision.target_project,
      targetAgent: decision.target_agent,
      ack: decision.voice_ack,
    });

    const modality = this.modalityResolver.resolve({
      isAsyncCompletion: false,
      inputModality: enrichedEnvelope.sourceMeta?.dictated === true ? 'audio' : enrichedEnvelope.inputModality,
      explicitOverride: decision.modality_override,
      requestedVoiceCallback: enrichedEnvelope.requestedVoiceCallback,
      handsFreeActive: enrichedEnvelope.handsFreeActive,
    });

    if (decision.intent === 'chat') {
      const chatReply = decision.chat_reply?.trim() || decision.voice_ack || '你好，我是 D.va！有什么我可以帮你的？';
      return this.finalizeGatewayResponse({
        activeThreadId,
        isTaskThread,
        thinkingText: accumulatedThinking.trim() || undefined,
        userText: text,
        sourceChannel: enrichedEnvelope.channel,
        sourceDeviceId: enrichedEnvelope.sourceDeviceId ?? null,
        requestId: enrichedEnvelope.requestId,
        intent: decision.intent,
        decision,
        outputModality: modality.outputModality,
        textReply: chatReply,
        titleForFallback: 'D.va',
        spokenText: modality.outputModality === 'speak' ? sanitizeVoiceBrief(chatReply, 90) : null,
      });
    }

    if (decision.clarify_question && !decision.target_project && decision.intent !== 'query_status') {
      const spoken = sanitizeVoiceBrief(decision.clarify_question, 75);
      return this.finalizeGatewayResponse({
        activeThreadId,
        isTaskThread,
        userText: text,
        sourceChannel: enrichedEnvelope.channel,
        sourceDeviceId: enrichedEnvelope.sourceDeviceId ?? null,
        requestId: enrichedEnvelope.requestId,
        intent: decision.intent,
        decision,
        outputModality: modality.outputModality,
        textReply: decision.clarify_question,
        titleForFallback: '需要补充确认',
        spokenText: modality.outputModality === 'speak' ? spoken : null,
        needsClarification: true,
      });
    }

    if (decision.intent === 'query_status') {
      if (decision.target_task_id) {
        const task = this.db.getTask(decision.target_task_id);
        if (task) {
          const brief = task.voiceBrief || sanitizeVoiceBrief(`${task.title}当前状态为 ${task.status}。`, 85);
          const textReply = task.finalSummaryMd || `**${task.title}**\n当前状态：\`${task.status}\`\n${brief}`;
          return this.finalizeGatewayResponse({
            activeThreadId,
            isTaskThread,
            userText: text,
            sourceChannel: enrichedEnvelope.channel,
            sourceDeviceId: enrichedEnvelope.sourceDeviceId ?? null,
            requestId: enrichedEnvelope.requestId,
            intent: decision.intent,
            decision,
            outputModality: modality.outputModality,
            textReply,
            titleForFallback: task.title,
            spokenText: modality.outputModality === 'speak' ? brief : null,
            task,
          });
        }
      }

      const globalBrief = this.brain.buildGlobalVoiceBriefing(
        snapshot.recentTasks,
        snapshot.pendingInteractions.length,
        enrichedEnvelope.channel === 'car' ? 80 : 140,
      );

      const onlineList = snapshot.machines.filter((m) => m.status === 'online');
      const machineLines =
        snapshot.machines.length === 0
          ? ['- 尚未接入客户端设备']
          : snapshot.machines.map((m) => {
              const healthyDrivers = m.drivers
                .filter((d) => d.enabled && d.healthy)
                .map((d) => d.agentKind)
                .join('、');
              const projs = snapshot.projects.filter((p) => p.machineId === m.machineId);
              const projSummary =
                projs.length <= 5
                  ? projs.map((p) => p.name).join('、')
                  : `${projs.slice(0, 5).map((p) => p.name).join('、')} 等 ${projs.length} 个项目`;
              const stateWord = m.status === 'online' ? '在线' : '离线';
              return `- **${m.displayName}** · ${stateWord}${projSummary ? ` · 项目 ${projSummary}` : ''}${healthyDrivers ? ` · 工具 ${healthyDrivers}` : ''}`;
            });

      const nativeActivityLines: string[] = [];
      for (const insp of clientInspections) {
        const activeGoals = insp.nativeGoals.filter((g) => g.status === 'active');
        for (const g of activeGoals) {
          nativeActivityLines.push(
            `- **${insp.displayName}** · Codex 长期目标进行中：${g.objective.slice(0, 90)}`,
          );
        }
        const runningThreads = insp.nativeThreads.filter((t) => t.isRunningNow);
        if (runningThreads.length > 0) {
          const groupedByProj = new Map<string, number>();
          for (const t of runningThreads) {
            groupedByProj.set(t.projectName, (groupedByProj.get(t.projectName) || 0) + 1);
          }
          for (const [projName, count] of groupedByProj.entries()) {
            const repoSnap = insp.repos.find(
              (r) => r.name.toLowerCase() === projName.toLowerCase(),
            );
            const latestCommit = repoSnap?.recentCommits[0]
              ? ` · 最新提交 \`${repoSnap.recentCommits[0]}\``
              : '';
            nativeActivityLines.push(
              `- **${projName}** · 本机 ${count} 个活跃会话运行中${latestCommit}`,
            );
          }
        }
      }

      const taskLines =
        snapshot.recentTasks.length === 0
          ? ['- 当前无 D.va 派发中的任务']
          : snapshot.recentTasks
              .slice(0, 8)
              .map((t) => {
                const proj = snapshot.projects.find((p) => p.projectId === t.projectId);
                const mach = snapshot.machines.find((m) => m.machineId === proj?.machineId);
                const whereTag = [mach?.displayName || proj?.machineId, proj?.name]
                  .filter(Boolean)
                  .join('/');
                const agentTag = t.assignedAgent || proj?.defaultAgent || 'codex';
                return `- **${t.title}** · 客户端 ${whereTag || '未绑定'} · Agent \`${agentTag}\` · \`${t.status}\` · ${t.voiceBrief ?? '处理中'}`;
              });

      const combinedStatusMd = [
        `**设备状态** · ${onlineList.length}/${snapshot.machines.length} 台在线`,
        ...machineLines,
        ...(nativeActivityLines.length > 0
          ? ['', '**客户端本机活跃开发**', ...nativeActivityLines]
          : []),
        '',
        `**D.va 派发队列**`,
        ...taskLines,
      ].join('\n');

      return this.finalizeGatewayResponse({
        activeThreadId,
        isTaskThread,
        userText: text,
        sourceChannel: enrichedEnvelope.channel,
        sourceDeviceId: enrichedEnvelope.sourceDeviceId ?? null,
        requestId: enrichedEnvelope.requestId,
        intent: decision.intent,
        decision,
        outputModality: modality.outputModality,
        textReply: combinedStatusMd,
        titleForFallback: '全局状态汇总',
        spokenText: modality.outputModality === 'speak' ? globalBrief : null,
      });
    }

    if (decision.intent === 'resolve_hitl' && decision.target_interaction_id) {
      const hitlDecision: InteractionDecision = {
        action:
          decision.hitl_action === 'deny'
            ? 'deny'
            : decision.hitl_action === 'answer'
              ? 'answer'
              : 'allow',
        answerText: decision.hitl_answer ?? undefined,
        comment: decision.hitl_answer ?? undefined,
      };
      const sourceBy: InteractionResolvedBy =
        enrichedEnvelope.inputModality === 'audio'
          ? 'voice'
          : enrichedEnvelope.channel === 'feishu'
            ? 'feishu'
            : enrichedEnvelope.channel === 'ios'
              ? 'ios'
              : enrichedEnvelope.channel === 'h5'
                ? 'h5'
                : 'web';
      const resolved = await this.interactionBus.resolve(
        decision.target_interaction_id,
        hitlDecision,
        sourceBy,
      );
      const ack = resolved.wonLock
        ? decision.voice_ack || '好，已处理该审批请求。'
        : '该审批请求刚刚已在其他终端处理完毕。';
      return this.finalizeGatewayResponse({
        activeThreadId,
        isTaskThread,
        userText: text,
        sourceChannel: enrichedEnvelope.channel,
        sourceDeviceId: enrichedEnvelope.sourceDeviceId ?? null,
        requestId: enrichedEnvelope.requestId,
        intent: decision.intent,
        decision,
        outputModality: modality.outputModality,
        textReply: ack,
        titleForFallback: '审批处理结果',
        spokenText: modality.outputModality === 'speak' ? ack : null,
      });
    }

    // Mode 4 Stateful Resume: if the immediately preceding inline task in this conversation halted with 0 file edits
    // asking for user confirmation/clarification, resume that existing task session in place rather than spawning a duplicate card.
    if (!isTaskThread && !envelope.replyToTaskId && priorMessages.length > 0) {
      const lastPrior = priorMessages[priorMessages.length - 1];
      const lastLinkedId =
        lastPrior?.role === 'assistant' &&
        lastPrior.meta?.kind === 'task_link' &&
        typeof lastPrior.meta.taskId === 'string'
          ? lastPrior.meta.taskId
          : '';
      const lastLinkedTask = lastLinkedId ? this.db.getTask(lastLinkedId) : null;
      if (
        lastLinkedTask &&
        (lastLinkedTask.status === 'done' || lastLinkedTask.status === 'parked') &&
        (lastLinkedTask.diffStat?.filesChanged ?? 0) === 0 &&
        /(请确认|请告知|请选择|你想执行哪一项|请贴一下|未附带.*上下文|需要你确认)/.test(
          lastLinkedTask.finalSummaryMd || '',
        ) &&
        decision.intent === 'dispatch_single' &&
        (!decision.target_project || decision.target_project === lastLinkedTask.projectId)
      ) {
        decision = {
          ...decision,
          intent: 'followup_task',
          target_task_id: lastLinkedTask.taskId,
        };
      }
    }

    const effectiveTaskPrompt = isTaskThread
      ? effectiveTextForBrain
      : assembleContextualTaskPrompt({
          rawUserText: effectiveTextForBrain,
          brainTaskPrompt: decision.task_prompt,
          priorMessages,
          lookupTask: (tid) => this.db.getTask(tid),
        });

    try {
      if (decision.intent === 'followup_task' && decision.target_task_id) {
        const task = await this.orchestrator.followupTask({
          taskId: decision.target_task_id,
          prompt: effectiveTaskPrompt,
          sourceChannel: enrichedEnvelope.channel,
          attachments: effectiveTaskAttachments.length > 0 ? effectiveTaskAttachments : undefined,
        });
        if (!isTaskThread && (effectiveTaskPrompt || publicAttachments.length > 0)) {
          this.db.addThreadMessage({
            threadId: task.taskId,
            role: 'user',
            contentMd: effectiveTaskPrompt,
            sourceChannel: enrichedEnvelope.channel,
            sourceDeviceId: enrichedEnvelope.sourceDeviceId ?? null,
            meta: publicAttachments.length > 0 ? { attachments: publicAttachments } : null,
          });
        }
        return this.finalizeGatewayResponse({
          activeThreadId,
          isTaskThread,
          userText: text,
          sourceChannel: enrichedEnvelope.channel,
          sourceDeviceId: enrichedEnvelope.sourceDeviceId ?? null,
          requestId: enrichedEnvelope.requestId,
          intent: decision.intent,
          decision,
          outputModality: modality.outputModality,
          textReply: decision.voice_ack,
          titleForFallback: task.title,
          spokenText: modality.outputModality === 'speak' ? decision.voice_ack : null,
          task,
        });
      }

      if (decision.intent === 'orchestrate_dag' && decision.target_project) {
        const rootTask = await this.orchestrator.dispatchDirectTask({
          projectId: decision.target_project,
          agentKind: decision.target_agent,
          title: decision.task_title || undefined,
          prompt: effectiveTaskPrompt,
          sourceChannel: enrichedEnvelope.channel,
          sourceDeviceId: enrichedEnvelope.sourceDeviceId ?? null,
          originConversationId: isTaskThread ? null : activeThreadId,
          requestedVoiceCallback:
            Boolean(enrichedEnvelope.requestedVoiceCallback) ||
            decision.modality_override === 'force_voice',
          collaborative: true,
          attachments: effectiveTaskAttachments.length > 0 ? effectiveTaskAttachments : undefined,
        });
        return this.finalizeGatewayResponse({
          activeThreadId,
          isTaskThread,
          userText: text,
          sourceChannel: enrichedEnvelope.channel,
          sourceDeviceId: enrichedEnvelope.sourceDeviceId ?? null,
          requestId: enrichedEnvelope.requestId,
          intent: decision.intent,
          decision,
          outputModality: modality.outputModality,
          textReply: decision.voice_ack,
          titleForFallback: rootTask.title,
          spokenText: modality.outputModality === 'speak' ? decision.voice_ack : null,
          task: rootTask,
        });
      }

      if (!decision.target_project) {
        const msg = '当前尚未注册任何客户端项目，请先配对并启动一台 dva-node。';
        return this.finalizeGatewayResponse({
          activeThreadId,
          isTaskThread,
          userText: text,
          sourceChannel: enrichedEnvelope.channel,
          sourceDeviceId: enrichedEnvelope.sourceDeviceId ?? null,
          requestId: enrichedEnvelope.requestId,
          intent: decision.intent,
          decision,
          outputModality: modality.outputModality,
          textReply: msg,
          titleForFallback: '暂无可用节点',
          spokenText: modality.outputModality === 'speak' ? msg : null,
          needsClarification: true,
        });
      }

      const task = await this.orchestrator.dispatchDirectTask({
        projectId: decision.target_project,
        agentKind: decision.target_agent,
        title: decision.task_title || undefined,
        prompt: effectiveTaskPrompt,
        sourceChannel: enrichedEnvelope.channel,
        sourceDeviceId: enrichedEnvelope.sourceDeviceId ?? null,
        originConversationId: isTaskThread ? null : activeThreadId,
        requestedVoiceCallback:
          Boolean(enrichedEnvelope.requestedVoiceCallback) ||
          decision.modality_override === 'force_voice',
        attachments: effectiveTaskAttachments.length > 0 ? effectiveTaskAttachments : undefined,
      });

      return this.finalizeGatewayResponse({
        activeThreadId,
        isTaskThread,
        userText: text,
        sourceChannel: enrichedEnvelope.channel,
        sourceDeviceId: enrichedEnvelope.sourceDeviceId ?? null,
        requestId: enrichedEnvelope.requestId,
        intent: decision.intent,
        decision,
        outputModality: modality.outputModality,
        textReply:
          task.status === 'queued_offline'
            ? `${decision.voice_ack} · 设备离线已排队`
            : decision.voice_ack,
        titleForFallback: task.title,
        spokenText: modality.outputModality === 'speak' ? decision.voice_ack : null,
        task,
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const errorReply = `执行异常：${errMsg}`;
      const errMsgRec = this.db.addThreadMessage({
        threadId: activeThreadId,
        role: 'assistant',
        contentMd: errorReply,
        sourceChannel: enrichedEnvelope.channel,
        sourceDeviceId: enrichedEnvelope.sourceDeviceId ?? null,
        meta: { kind: 'error', error: errMsg },
      });
      this.broadcastEvent({ type: 'message.created', message: errMsgRec });
      return {
        requestId: enrichedEnvelope.requestId,
        conversationId: isTaskThread ? null : activeThreadId,
        intent: decision.intent,
        decision,
        outputModality: 'text_only',
        textReply: errorReply,
        twoLineFallbackText: this.modalityResolver.buildTwoLineFallback('执行异常', errMsg),
        spokenText: null,
        task: null,
      };
    }
  }

  private finalizeCancelledInbound(
    activeThreadId: string,
    isTaskThread: boolean,
    envelope: InboundEnvelope,
    partialReply: string,
    thinkingText: string,
  ): GatewayDispatchResponse {
    const trimmed = partialReply.trim();
    const finalMd = trimmed ? `${trimmed}\n\n*— 已终止*` : '*已终止本次回复*';
    const metaObj: Record<string, unknown> = { kind: 'cancelled' };
    if (thinkingText.trim()) {
      metaObj.thinking = thinkingText.trim();
    }
    const msg = this.db.addThreadMessage({
      threadId: activeThreadId,
      role: 'assistant',
      contentMd: finalMd,
      sourceChannel: envelope.channel,
      sourceDeviceId: envelope.sourceDeviceId ?? null,
      meta: metaObj,
    });
    this.broadcastEvent({ type: 'message.created', message: msg });
    const decision: GatewayDispatchResponse['decision'] = {
      intent: 'chat',
      target_machine: null,
      target_project: null,
      target_agent: null,
      target_task_id: null,
      modality_override: 'auto',
      voice_ack: '已终止',
      chat_reply: finalMd,
      confidence: 1,
      clarify_question: null,
    };
    return {
      requestId: envelope.requestId,
      conversationId: isTaskThread ? null : activeThreadId,
      intent: 'chat',
      decision,
      outputModality: 'text_only',
      textReply: finalMd,
      twoLineFallbackText: this.modalityResolver.buildTwoLineFallback('已终止', '已停止当前响应'),
      spokenText: null,
      task: null,
    };
  }

  private async processDirectTaskThreadInbound(
    taskId: string,
    text: string,
    envelope: InboundEnvelope,
    taskAttachments: TaskAttachmentPayload[] = [],
  ): Promise<GatewayDispatchResponse> {
    const modality = this.modalityResolver.resolve({
      isAsyncCompletion: false,
      inputModality: envelope.sourceMeta?.dictated === true ? 'audio' : envelope.inputModality,
      explicitOverride: 'auto',
      requestedVoiceCallback: envelope.requestedVoiceCallback,
      handsFreeActive: envelope.handsFreeActive,
    });

    const pendingHitl = this.db.listPendingInteractions(taskId)[0];
    if (pendingHitl && text) {
      const isAllow = /^(批准|同意|允许|通过|确认|继续|ok|yes|allow)$/i.test(text);
      const isDeny = /^(驳回|拒绝|取消|禁止|no|deny)$/i.test(text);
      if (isAllow || isDeny || pendingHitl.kind === 'question') {
        const hitlDecision: InteractionDecision = isAllow
          ? { action: 'allow' }
          : isDeny
            ? { action: 'deny', comment: text }
            : { action: 'answer', answerText: text, comment: text };
        const sourceBy: InteractionResolvedBy =
          envelope.inputModality === 'audio'
            ? 'voice'
            : envelope.channel === 'feishu'
              ? 'feishu'
              : envelope.channel === 'ios'
                ? 'ios'
                : envelope.channel === 'h5'
                  ? 'h5'
                  : 'web';
        const resolved = await this.interactionBus.resolve(
          pendingHitl.interactionId,
          hitlDecision,
          sourceBy,
        );
        const ack = resolved.wonLock ? '已确认，客户端正在继续执行。' : '该确认请求已在其他终端处理完毕。';
        const decision = {
          intent: 'resolve_hitl' as const,
          target_machine: null,
          target_project: null,
          target_agent: null,
          target_task_id: taskId,
          target_interaction_id: pendingHitl.interactionId,
          modality_override: 'auto' as const,
          voice_ack: ack,
          confidence: 1,
          clarify_question: null,
        };
        return this.finalizeGatewayResponse({
          activeThreadId: taskId,
          isTaskThread: true,
          userText: text,
          sourceChannel: envelope.channel,
          sourceDeviceId: envelope.sourceDeviceId ?? null,
          requestId: envelope.requestId,
          intent: 'resolve_hitl',
          decision,
          outputModality: modality.outputModality,
          textReply: ack,
          titleForFallback: '审批已处理',
          spokenText: modality.outputModality === 'speak' ? ack : null,
        });
      }
    }

    const existingTask = this.db.getTask(taskId);
    const wasFailed = existingTask?.status === 'failed';
    const ackText = wasFailed
      ? '已重新唤醒客户端会话，正在重新执行该任务…'
      : '已将补充要求同步至客户端，正在继续执行…';

    const decision = {
      intent: 'followup_task' as const,
      target_machine: null,
      target_project: existingTask?.projectId ?? null,
      target_agent: existingTask?.assignedAgent ?? null,
      target_task_id: taskId,
      modality_override: 'auto' as const,
      voice_ack: ackText,
      confidence: 1,
      clarify_question: null,
    };

    try {
      const updatedTask = await this.orchestrator.followupTask({
        taskId,
        prompt: text,
        sourceChannel: envelope.channel,
        attachments: taskAttachments.length > 0 ? taskAttachments : undefined,
      });
      return this.finalizeGatewayResponse({
        activeThreadId: taskId,
        isTaskThread: true,
        userText: text,
        sourceChannel: envelope.channel,
        sourceDeviceId: envelope.sourceDeviceId ?? null,
        requestId: envelope.requestId,
        intent: 'followup_task',
        decision,
        outputModality: modality.outputModality,
        textReply: ackText,
        titleForFallback: updatedTask.title,
        spokenText: modality.outputModality === 'speak' ? ackText : null,
        task: updatedTask,
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const errorReply = `任务追问执行异常：${errMsg}`;
      if (existingTask && existingTask.status !== 'done') {
        const failed = this.db.updateTask(taskId, { status: 'failed' });
        if (failed) this.broadcastEvent({ type: 'task.updated', task: failed });
      }
      const savedErr = this.db.addThreadMessage({
        threadId: taskId,
        role: 'assistant',
        contentMd: errorReply,
        sourceChannel: envelope.channel,
        sourceDeviceId: envelope.sourceDeviceId ?? null,
        meta: { kind: 'error', error: errMsg, taskId },
      });
      this.broadcastEvent({ type: 'message.created', message: savedErr });
      return {
        requestId: envelope.requestId,
        conversationId: null,
        intent: 'followup_task',
        decision,
        outputModality: 'text_only',
        textReply: errorReply,
        twoLineFallbackText: this.modalityResolver.buildTwoLineFallback('执行异常', errMsg),
        spokenText: null,
        task: this.db.getTask(taskId),
      };
    }
  }

  private async finalizeGatewayResponse(input: {
    activeThreadId?: string;
    isTaskThread?: boolean;
    thinkingText?: string;
    userText?: string;
    sourceChannel?: InboundEnvelope['channel'];
    sourceDeviceId?: string | null;
    requestId: string;
    intent: GatewayDispatchResponse['intent'];
    decision: GatewayDispatchResponse['decision'];
    outputModality: GatewayDispatchResponse['outputModality'];
    textReply: string;
    titleForFallback: string;
    spokenText: string | null;
    task?: TaskRecord | null;
    childTasks?: TaskRecord[];
    needsClarification?: boolean;
  }): Promise<GatewayDispatchResponse> {
    const threadId = input.activeThreadId || 'main';
    const metaObj: Record<string, unknown> = input.task
      ? { kind: 'task_link', taskId: input.task.taskId, taskTitle: input.task.title }
      : { kind: input.intent };
    if (input.thinkingText) {
      metaObj.thinking = input.thinkingText;
    }

    const assistantMsg = this.db.addThreadMessage({
      threadId,
      role: 'assistant',
      contentMd: input.textReply,
      sourceChannel: input.sourceChannel ?? null,
      sourceDeviceId: input.sourceDeviceId ?? null,
      meta: metaObj,
    });
    this.broadcastEvent({ type: 'message.created', message: assistantMsg });

    // Seed dedicated Task Thread (`threadId = task.taskId`) when a new task is created from a conversation thread
    if (input.task && !input.isTaskThread && input.intent !== 'followup_task' && input.intent !== 'query_status') {
      if (input.userText) {
        this.db.addThreadMessage({
          threadId: input.task.taskId,
          role: 'user',
          contentMd: input.userText,
          sourceChannel: input.sourceChannel ?? null,
          sourceDeviceId: input.sourceDeviceId ?? null,
        });
      }
      this.db.addThreadMessage({
        threadId: input.task.taskId,
        role: 'assistant',
        contentMd: input.textReply,
        meta: { kind: 'dispatched', taskId: input.task.taskId },
      });

      const proj = this.db.getProject(input.task.projectId);
      const mach = proj ? this.db.getMachine(proj.machineId) : null;
      const targetDesc = [
        mach?.displayName || proj?.machineId,
        proj?.name,
        input.childTasks && input.childTasks.length > 1
          ? input.childTasks.map((c) => c.assignedAgent).join(' + ')
          : input.task.assignedAgent,
      ]
        .filter(Boolean)
        .join(' · ');
      this.recordAudit({
        category: 'task',
        action: 'task.dispatched',
        severity: 'info',
        actor: input.sourceChannel || 'web',
        target: `${input.task.title} (${targetDesc})`,
        summary: `派发任务「${input.task.title}」至 ${targetDesc || input.task.projectId}`,
        detail: {
          taskId: input.task.taskId,
          mode: input.task.mode,
          prompt: (input.userText || input.task.prompt || '').slice(0, 500),
          subtasks: input.childTasks?.map((c) => ({
            taskId: c.taskId,
            title: c.title,
            agent: c.assignedAgent,
          })),
        },
      });
    }
    const twoLineFallbackText = this.modalityResolver.buildTwoLineFallback(
      input.titleForFallback,
      input.spokenText ?? input.textReply,
    );

    let audioBase64: string | null = null;
    let audioMimeType: string | null = null;
    let audioError: string | undefined;
    if (input.outputModality === 'speak' && input.spokenText) {
      input.spokenText = sanitizeVoiceBrief(input.spokenText, 110);
      try {
        const synth = await this.voiceEngine.synthesizeFull(input.spokenText, 110);
        audioBase64 = synth.audioBuffer.toString('base64');
        audioMimeType = synth.mimeType;
      } catch {
        // The turn may already have dispatched a task. Keep its receipt so Web/H5 never retries it.
        audioError = '语音合成失败，请使用文字回复或重播';
      }
    }

    return {
      requestId: input.requestId,
      conversationId: input.isTaskThread ? null : threadId,
      intent: input.intent,
      decision: input.decision,
      outputModality: input.outputModality,
      textReply: input.textReply,
      twoLineFallbackText,
      spokenText: input.spokenText,
      audioBase64,
      audioMimeType,
      audioError,
      task: input.task ?? null,
      childTasks: input.childTasks,
      needsClarification: input.needsClarification ?? false,
    };
  }

  private async handleAsyncTaskCompleted(task: TaskRecord, milestoneId: number): Promise<void> {
    const resultMd = task.finalSummaryMd || task.voiceBrief || `任务结束（状态：${task.status}）`;
    const taskMsg = this.db.addThreadMessage({
      threadId: task.taskId,
      role: 'assistant',
      contentMd: resultMd,
      meta: { kind: 'result', status: task.status, taskId: task.taskId, milestoneId, agent: task.assignedAgent },
    });
    this.broadcastEvent({ type: 'message.created', message: taskMsg });
    const modality = this.modalityResolver.resolve({
      isAsyncCompletion: true,
      explicitOverride: 'auto',
      requestedVoiceCallback: task.requestedVoiceCallback,
      handsFreeActive: this.handsFreeVoiceClients.size > 0,
    });

    const fallbackText = this.modalityResolver.buildTwoLineFallback(
      task.title,
      task.voiceBrief ?? task.finalSummaryMd ?? '任务已结束',
    );

    this.broadcastEvent({
      type: 'notification.async_completion',
      task,
      outputModality: modality.outputModality,
      fallbackText,
      voiceBrief: task.voiceBrief,
    });

    const proj = this.db.getProject(task.projectId);
    const mach = proj ? this.db.getMachine(proj.machineId) : null;
    const whereDesc = [mach?.displayName || proj?.machineId, proj?.name, task.assignedAgent]
      .filter(Boolean)
      .join(' · ');
    const changedFiles = task.diffStat?.files ?? [];

    this.recordAudit({
      category: 'task',
      action: task.status === 'done' ? 'task.completed' : 'task.failed',
      severity: task.status === 'done' ? 'info' : 'warn',
      actor: task.assignedAgent || 'agent',
      target: `${task.title} (${whereDesc})`,
      summary:
        task.status === 'done'
          ? `任务「${task.title}」已完成${
              changedFiles.length > 0
                ? ` · 变更 ${changedFiles.length} 个文件 (+${task.diffStat?.insertions ?? 0} -${task.diffStat?.deletions ?? 0})`
                : ''
            }`
          : `任务「${task.title}」执行中断：${(task.voiceBrief || resultMd).slice(0, 100)}`,
      detail: {
        taskId: task.taskId,
        status: task.status,
        files: changedFiles.map((f) => ({
          path: f.path,
          status: f.status,
          additions: f.additions,
          deletions: f.deletions,
        })),
      },
    });

    if (!task.parentTaskId) {
      void this.proactive.onTaskCompleted(task).catch(() => undefined);
      const sec = this.getSecurityConfig();
      const shouldEmail =
        isSmtpConfigured(sec.smtp) &&
        ((task.status === 'done' && sec.reporting.notifyOnTaskDone) ||
          (task.status !== 'done' && sec.reporting.notifyOnTaskFailed));

      if (shouldEmail) {
        const filesHtml =
          changedFiles.length > 0
            ? `<div style="margin-top:10px;padding-top:10px;border-top:1px solid rgba(20,20,19,0.08);">
                <div style="font-weight:600;margin-bottom:6px;">涉及产出与文件变更（${changedFiles.length}）：</div>
                <ul style="margin:0;padding-left:18px;">
                  ${changedFiles
                    .slice(0, 15)
                    .map(
                      (f) =>
                        `<li><code>${escapeEmailHtml(f.path)}</code> <span style="color:#16a34a;">+${f.additions}</span>${
                          f.deletions > 0 ? ` <span style="color:#dc2626;">-${f.deletions}</span>` : ''
                        }</li>`,
                    )
                    .join('')}
                </ul>
              </div>`
            : '';

        const assistantName = this.getAssistantProfile().name;
        void this.sendSecurityReportEmail({
          subject: `[${assistantName} 汇报] ${task.status === 'done' ? '任务完成' : '执行中断'} · ${task.title}`,
          badge: task.status === 'done' ? '任务已完成' : '执行中断',
          badgeColor: task.status === 'done' ? '#16a34a' : '#dc2626',
          title: task.title,
          rows: [
            { label: '执行归属', value: escapeEmailHtml(whereDesc || task.projectId) },
            {
              label: '原始指令',
              value: escapeEmailHtml((task.prompt || task.title).slice(0, 220)),
            },
            {
              label: '完成时间',
              value: new Date(task.updatedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }),
            },
          ],
          bodyHtml: `<div style="white-space:pre-wrap;">${escapeEmailHtml(resultMd.slice(0, 1200))}</div>${filesHtml}`,
        });
      }
    }
  }

  // ==========================================================================
  // Subpath Normalization & Auth Guard (supports `/` and `/dva/*` seamlessly)
  // ==========================================================================

  private stripBasePath(rawPathname: string): string {
    const configured = (this.options.config.server.base_path || '').replace(/\/+$/, '');
    if (configured && (rawPathname === configured || rawPathname.startsWith(`${configured}/`))) {
      return rawPathname.slice(configured.length) || '/';
    }
    if (rawPathname === '/dva' || rawPathname.startsWith('/dva/')) {
      return rawPathname.slice('/dva'.length) || '/';
    }
    return rawPathname;
  }

  private get requiredAdminToken(): string {
    return (this.options.config.server.admin_token || '').trim();
  }

  private extractAuthToken(req: http.IncomingMessage, url: URL): string {
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith('Bearer ')) {
      return authHeader.slice('Bearer '.length).trim();
    }
    const queryToken = url.searchParams.get('token');
    if (queryToken) return queryToken.trim();

    const cookieHeader = req.headers.cookie || '';
    for (const part of cookieHeader.split(';')) {
      const [k, ...v] = part.trim().split('=');
      if (k === 'dva_session') {
        return decodeURIComponent(v.join('='));
      }
    }
    return '';
  }

  private isAuthorized(req: http.IncomingMessage, url: URL): boolean {
    const adminToken = this.requiredAdminToken;
    const smtpReady = isSmtpConfigured(this.getSecurityConfig().smtp);
    if (!adminToken && !smtpReady) return true;

    const provided = this.extractAuthToken(req, url);
    if (!provided) return false;

    if (adminToken) {
      const expectedBuf = Buffer.from(adminToken, 'utf8');
      const actualBuf = Buffer.from(provided, 'utf8');
      if (expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf)) {
        return true;
      }
    }

    return this.db.verifyWebSession(provided);
  }

  // ==========================================================================
  // HTTP Control Plane, Named-Frame SSE, Context Memory & Static Web Hosting
  // ==========================================================================

  private async transcribeClip(
    bytes: Buffer,
    format: InboundEnvelope['audioFormat'],
    signal?: AbortSignal,
  ): Promise<string> {
    if (!bytes.length) throw new VoiceRequestError(400, '录音为空');
    let transcript: string;
    try {
      transcript = await this.voiceEngine.transcribe(bytes, format, signal);
    } catch (error) {
      throw new VoiceRequestError(502, error instanceof Error ? error.message : '语音识别失败');
    }
    signal?.throwIfAborted();
    if (!transcript.trim()) throw new VoiceRequestError(422, '未识别到有效语音内容');
    return normalizeVoiceAliases(transcript.trim()).normalizedText;
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = this.stripBasePath(url.pathname);
    const method = req.method || 'GET';

    res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, Last-Event-ID, X-Dva-Client, X-Dva-Device-Id, X-File-Name, X-Image-Width, X-Image-Height',
    );
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      // Public unauthenticated endpoints: health, auth status/login, node pairing exchange, static web shell
      if (method === 'GET' && pathname === '/api/v1/health') {
        const smtpReady = isSmtpConfigured(this.getSecurityConfig().smtp);
        this.sendJson(res, 200, {
          ok: true,
          service: 'dva-hub',
          version: product.version,
          time: Date.now(),
          authRequired: Boolean(this.requiredAdminToken || smtpReady),
          authMode: smtpReady ? 'email_otp' : 'bootstrap_token',
          onlineMachines: this.db.listMachines().filter((m) => m.status === 'online').length,
          capabilities: this.getHubCapabilities(),
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/v1/auth/status') {
        const sec = this.getSecurityConfig();
        const smtpReady = isSmtpConfigured(sec.smtp);
        const tok = this.extractAuthToken(req, url);
        const currentSession = tok ? this.db.getWebSessionByToken(tok) : null;
        const authReq = Boolean(this.requiredAdminToken || smtpReady);
        this.sendJson(res, 200, {
          authRequired: authReq,
          authenticated: authReq ? this.isAuthorized(req, url) : true,
          authMode: smtpReady ? 'email_otp' : 'bootstrap_token',
          smtpConfigured: smtpReady,
          sessionTtlDays: sec.sessionTtlDays,
          maskedAllowedEmails: sec.allowedEmails.map((e) => maskEmail(e)),
          currentUserEmail: currentSession?.email ?? null,
          features: this.options.config.features,
          assistant: this.getAssistantProfile(),
          avatarUrl: this.getPublicAvatarUrl(),
          capabilities: this.getHubCapabilities(),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/auth/email/send-code') {
        const body = await this.readJsonBody<{ email?: string }>(req);
        const rawEmail = String(body.email ?? '').trim().toLowerCase();
        const ip = extractClientIp(req);
        const sec = this.getSecurityConfig();

        if (!rawEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
          this.sendJson(res, 400, { error: '请输入有效的邮箱地址' });
          return;
        }

        const isAllowed = sec.allowedEmails.some((e) => e.toLowerCase() === rawEmail);
        if (!isAllowed) {
          this.recordAudit({
            category: 'auth',
            action: 'auth.otp_blocked',
            severity: 'critical',
            actor: rawEmail,
            ipAddress: ip,
            summary: `拦截非白名单邮箱登录请求：${rawEmail}`,
          });
          this.sendJson(res, 403, { error: '该邮箱不在管理员白名单内' });
          return;
        }

        if (!isSmtpConfigured(sec.smtp)) {
          this.sendJson(res, 400, { error: '尚未完成 SMTP 发信配置，无法发送验证码' });
          return;
        }

        const cooldown = this.db.checkEmailOtpCooldown(rawEmail, ip, 45_000);
        if (!cooldown.allowed) {
          this.sendJson(res, 429, {
            error: `发送过于频繁，请 ${cooldown.retryAfterSec} 秒后再试`,
            retryAfterSec: cooldown.retryAfterSec,
          });
          return;
        }

        const code = String(crypto.randomInt(100_000, 1_000_000));
        this.db.createEmailOtp(rawEmail, code, ip, 5 * 60 * 1000);

        const assistantName = this.getAssistantProfile().name;
        try {
          await sendSmtpMail(sec.smtp, {
            to: rawEmail,
            subject: `${assistantName} 登录验证码：${code}`,
            html: buildOtpEmailHtml({
              code,
              email: rawEmail,
              ipAddress: ip,
              expiresMinutes: 5,
            }),
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.recordAudit({
            category: 'auth',
            action: 'auth.otp_delivery_failed',
            severity: 'warn',
            actor: rawEmail,
            ipAddress: ip,
            summary: `验证码邮件发送失败：${msg}`,
          });
          this.sendJson(res, 502, { error: `验证码邮件发送失败：${msg}` });
          return;
        }

        this.recordAudit({
          category: 'auth',
          action: 'auth.otp_sent',
          severity: 'info',
          actor: rawEmail,
          ipAddress: ip,
          summary: `已向白名单邮箱 ${rawEmail} 发送登录验证码`,
        });
        this.sendJson(res, 200, {
          ok: true,
          expiresInSec: 300,
          cooldownSec: 45,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/auth/email/verify') {
        const body = await this.readJsonBody<{ email?: string; code?: string; label?: string }>(req);
        const rawEmail = String(body.email ?? '').trim().toLowerCase();
        const rawCode = String(body.code ?? '').trim();
        const ip = extractClientIp(req);
        const ua = String(req.headers['user-agent'] ?? '');
        const deviceDesc = describeUserAgent(ua);
        const sec = this.getSecurityConfig();

        if (!rawEmail || !/^\d{6}$/.test(rawCode)) {
          this.sendJson(res, 400, { error: '请输入邮箱与 6 位数字验证码' });
          return;
        }

        if (!sec.allowedEmails.some((e) => e.toLowerCase() === rawEmail)) {
          this.recordAudit({
            category: 'auth',
            action: 'auth.otp_blocked',
            severity: 'critical',
            actor: rawEmail,
            ipAddress: ip,
            summary: `拦截非白名单邮箱验证码核验：${rawEmail}`,
          });
          this.sendJson(res, 403, { error: '该邮箱不在管理员白名单内' });
          return;
        }

        const verified = this.db.verifyAndConsumeEmailOtp(rawEmail, rawCode);
        if (!verified.ok) {
          this.recordAudit({
            category: 'auth',
            action: 'auth.otp_failed',
            severity: verified.reason === 'too_many_attempts' ? 'critical' : 'warn',
            actor: rawEmail,
            ipAddress: ip,
            target: deviceDesc,
            summary:
              verified.reason === 'too_many_attempts'
                ? `验证码连续输错已锁定失效 (${rawEmail})`
                : `邮箱验证码校验未通过 (${rawEmail})`,
          });
          this.sendJson(res, 401, {
            error:
              verified.reason === 'too_many_attempts'
                ? '错误次数过多，该验证码已失效，请重新获取'
                : '验证码错误或已过期',
          });
          return;
        }

        const ttlDays = Math.max(1, Math.min(30, sec.sessionTtlDays || DEFAULT_SESSION_TTL_DAYS));
        const ttlMs = ttlDays * 24 * 3600 * 1000;
        const maxAgeSec = Math.floor(ttlMs / 1000);
        const sess = this.db.createWebSession({
          label: body.label?.trim() || deviceDesc,
          email: rawEmail,
          ipAddress: ip,
          userAgent: ua.slice(0, 240),
          ttlMs,
        });

        const isHttps =
          req.headers['x-forwarded-proto'] === 'https' ||
          this.options.config.server.public_base_url.startsWith('https://');
        res.setHeader(
          'Set-Cookie',
          `dva_session=${encodeURIComponent(sess.token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${
            isHttps ? '; Secure' : ''
          }`,
        );

        this.recordAudit({
          category: 'auth',
          action: 'auth.login_ok',
          severity: 'info',
          actor: rawEmail,
          ipAddress: ip,
          target: deviceDesc,
          summary: `邮箱验证登录成功 · ${deviceDesc} · 登录态保留 ${ttlDays} 天`,
          detail: { sessionId: sess.sessionId, expiresAt: sess.expiresAt, userAgent: ua },
        });

        if (sec.reporting.notifyOnLogin && isSmtpConfigured(sec.smtp)) {
          const assistantName = this.getAssistantProfile().name;
          void this.sendSecurityReportEmail({
            subject: `[${assistantName} 安全通知] 新会话登录成功 · ${deviceDesc}`,
            badge: '登录提醒',
            badgeColor: '#181816',
            title: `账号 ${escapeEmailHtml(rawEmail)} 已登录 ${escapeEmailHtml(assistantName)} 控制中心`,
            rows: [
              { label: '登录终端', value: escapeEmailHtml(deviceDesc) },
              { label: '来源 IP', value: escapeEmailHtml(ip) },
              { label: '会话有效期', value: `${ttlDays} 天` },
              { label: '登录时间', value: new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) },
            ],
            bodyHtml: `如非你本人登录，请立即进入 ${escapeEmailHtml(assistantName)}「设置 → 安全」踢出异常会话并检查操作审计日志。`,
          });
        }

        this.sendJson(res, 200, {
          authenticated: true,
          email: rawEmail,
          sessionId: sess.sessionId,
          token: sess.token,
          expiresAt: sess.expiresAt,
        });
        return;
      }

      if ((method === 'GET' || method === 'HEAD') && pathname === '/api/v1/favicon') {
        const appearance = this.db.getSetting<{ rawFavicon?: string; updatedAt?: number }>('appearance');
        const raw = appearance?.rawFavicon || this.options.config.assistant?.favicon_url || '';
        const dataMatch = raw.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/);
        if (dataMatch) {
          const mime = dataMatch[1]!;
          const buf = Buffer.from(dataMatch[2]!, 'base64');
          res.writeHead(200, {
            'Content-Type': mime,
            'Content-Length': buf.length,
            'Cache-Control': url.searchParams.has('v')
              ? 'public, max-age=31536000, immutable'
              : 'no-cache',
          });
          res.end(method === 'HEAD' ? undefined : buf);
          return;
        }
        if (/^https?:\/\//i.test(raw)) {
          res.writeHead(302, { Location: raw, 'Cache-Control': 'no-cache' });
          res.end();
          return;
        }
        if (raw.startsWith('./')) {
          const cleanStaticPath = `/${raw.slice(2).split('?')[0] || 'favicon.png'}`;
          this.serveStaticWebAsset(cleanStaticPath, res, method === 'HEAD');
          return;
        }
        this.serveStaticWebAsset('/favicon.png', res, method === 'HEAD');
        return;
      }

      if ((method === 'GET' || method === 'HEAD') && pathname === '/api/v1/avatar') {
        const appearance = this.db.getSetting<{ rawAvatar?: string; updatedAt?: number }>('appearance');
        const raw = appearance?.rawAvatar || this.options.config.assistant?.avatar_url || '';
        const dataMatch = raw.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/);
        if (dataMatch) {
          const mime = dataMatch[1]!;
          const buf = Buffer.from(dataMatch[2]!, 'base64');
          res.writeHead(200, {
            'Content-Type': mime,
            'Content-Length': buf.length,
            'Cache-Control': url.searchParams.has('v')
              ? 'public, max-age=31536000, immutable'
              : 'no-cache',
          });
          res.end(method === 'HEAD' ? undefined : buf);
          return;
        }
        if (/^https?:\/\//i.test(raw)) {
          res.writeHead(302, { Location: raw, 'Cache-Control': 'no-cache' });
          res.end();
          return;
        }
        if (raw.startsWith('./')) {
          const cleanStaticPath = `/${raw.slice(2).split('?')[0] || 'dva2.jpg'}`;
          this.serveStaticWebAsset(cleanStaticPath, res, method === 'HEAD');
          return;
        }
        this.serveStaticWebAsset('/dva2.jpg', res, method === 'HEAD');
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/auth/login') {
        const sec = this.getSecurityConfig();
        const ip = extractClientIp(req);
        if (isSmtpConfigured(sec.smtp)) {
          this.recordAudit({
            category: 'auth',
            action: 'auth.password_blocked',
            severity: 'warn',
            actor: 'anonymous',
            ipAddress: ip,
            summary: '拦截静态口令登录尝试：已强制启用邮箱验证码认证',
          });
          this.sendJson(res, 403, { error: '已启用邮箱验证码安全登录，静态口令已停用' });
          return;
        }

        const body = await this.readJsonBody<{ password?: string; label?: string }>(req);
        const adminToken = this.requiredAdminToken;
        if (!adminToken) {
          this.sendJson(res, 200, { authenticated: true, token: null });
          return;
        }
        const provided = String(body.password ?? '').trim();
        const a = Buffer.from(adminToken, 'utf8');
        const b = Buffer.from(provided, 'utf8');
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
          this.recordAudit({
            category: 'auth',
            action: 'auth.bootstrap_failed',
            severity: 'warn',
            actor: 'bootstrap',
            ipAddress: ip,
            summary: '引导口令校验失败',
          });
          this.sendJson(res, 401, { error: '访问口令错误' });
          return;
        }
        const ua = String(req.headers['user-agent'] ?? '');
        const deviceDesc = describeUserAgent(ua);
        const ttlDays = Math.max(1, Math.min(30, sec.sessionTtlDays || DEFAULT_SESSION_TTL_DAYS));
        const ttlMs = ttlDays * 24 * 3600 * 1000;
        const maxAgeSec = Math.floor(ttlMs / 1000);
        const sess = this.db.createWebSession({
          label: body.label || `${deviceDesc} · 初始引导`,
          ipAddress: ip,
          userAgent: ua.slice(0, 240),
          ttlMs,
        });
        const isHttps =
          req.headers['x-forwarded-proto'] === 'https' ||
          this.options.config.server.public_base_url.startsWith('https://');
        res.setHeader(
          'Set-Cookie',
          `dva_session=${encodeURIComponent(sess.token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${
            isHttps ? '; Secure' : ''
          }`,
        );
        this.recordAudit({
          category: 'auth',
          action: 'auth.bootstrap_login',
          severity: 'warn',
          actor: 'bootstrap',
          ipAddress: ip,
          target: deviceDesc,
          summary: `初始引导登录 (${deviceDesc}) · 请配置 SMTP 完成邮箱验证码切换`,
        });
        this.sendJson(res, 200, {
          authenticated: true,
          sessionId: sess.sessionId,
          token: sess.token,
          expiresAt: sess.expiresAt,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/auth/logout') {
        const tok = this.extractAuthToken(req, url);
        const sess = tok ? this.db.getWebSessionByToken(tok) : null;
        if (tok) this.db.revokeWebSession(tok);
        if (sess) {
          this.recordAudit({
            category: 'auth',
            action: 'auth.logout',
            severity: 'info',
            actor: sess.email || sess.label,
            ipAddress: extractClientIp(req),
            summary: `主动注销登录会话 (${sess.label})`,
          });
        }
        res.setHeader('Set-Cookie', 'dva_session=; Path=/; HttpOnly; Max-Age=0');
        this.sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/pairing/exchange') {
        const body = await this.readJsonBody<{
          code: string;
          machineId: string;
          displayName: string;
          voiceAliases?: string[];
        }>(req);
        const exchanged = this.db.consumePairingCodeAndIssueToken(
          String(body.code ?? '').trim(),
          String(body.machineId ?? '').trim(),
          String(body.displayName || body.machineId || 'D.va Node').trim(),
          body.voiceAliases ?? [],
        );
        if (!exchanged) {
          this.sendJson(res, 401, { error: 'Invalid or expired 6-digit pairing code' });
          return;
        }
        this.broadcastEvent({ type: 'machine.updated', machine: exchanged.machine });
        this.sendJson(res, 200, exchanged);
        return;
      }

      if (method === 'GET' && (pathname === '/install-node.sh' || pathname === '/upgrade-node.sh')) {
        const publicBase = this.options.config.server.public_base_url.replace(/\/+$/, '');
        const wssUrl = `${publicBase.replace(/^http/, 'ws')}/ws/node`;
        const isUpgradeRoute = pathname === '/upgrade-node.sh';
        const script = [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          'export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"',
          'for nvm_bin in "$HOME"/.nvm/versions/node/*/bin; do',
          '  [ -d "$nvm_bin" ] && export PATH="$nvm_bin:$PATH"',
          'done',
          'PAIR_CODE="${1:-}"',
          'TOKEN_FILE="$HOME/.dva/node.token"',
          isUpgradeRoute
            ? 'if [ ! -f "$TOKEN_FILE" ] && [ -z "$PAIR_CODE" ]; then echo "[dva-node] 未检测到已有配对凭证 (~/.dva/node.token)，首次安装请附上 6 位配对码"; exit 1; fi'
            : 'if [ -z "$PAIR_CODE" ] && [ ! -f "$TOKEN_FILE" ]; then echo "用法: curl -fsSL ' +
              publicBase +
              '/install-node.sh | bash -s -- <6位配对码>"; exit 1; fi',
          'if ! command -v node >/dev/null 2>&1; then',
          '  echo "[dva-node] 错误: 请先安装 Node.js >= 22 (https://nodejs.org)"',
          '  exit 1',
          'fi',
          'INSTALL_DIR="$HOME/.dva/client-runtime"',
          'STAGE_DIR="$HOME/.dva/client-runtime.next.$$"',
          'mkdir -p "$STAGE_DIR" "$HOME/.local/bin"',
          'echo "[dva-node] 正在从 ' + publicBase + ' 下载最新客户端运行时..."',
          'curl -fsSL "' + publicBase + '/client-bundle.tar.gz" | tar -xz -C "$STAGE_DIR"',
          'cd "$STAGE_DIR" && npm install --omit=dev --no-audit --no-fund',
          'rm -rf "$INSTALL_DIR"',
          'mv "$STAGE_DIR" "$INSTALL_DIR"',
          'cat > "$HOME/.local/bin/dva-node" <<\'WRAP\'',
          '#!/usr/bin/env bash',
          'exec node "$HOME/.dva/client-runtime/packages/node/dist/cli.js" "$@"',
          'WRAP',
          'chmod +x "$HOME/.local/bin/dva-node"',
          'if [ -n "$PAIR_CODE" ] && [ "$PAIR_CODE" != "--upgrade" ]; then',
          '  echo "[dva-node] 正在使用配对码绑定到 Hub..."',
          '  "$HOME/.local/bin/dva-node" pair "' + wssUrl + '" "$PAIR_CODE"',
          'else',
          '  echo "[dva-node] 已保留现有设备配对凭证与配置 (~/.dva/node.config.yaml)"',
          'fi',
          '"$HOME/.local/bin/dva-node" service install || true',
          'if [ "$(uname -s)" = "Darwin" ] && [ -f "$HOME/Library/LaunchAgents/com.dva.node.plist" ]; then',
          '  for extra_job in $(launchctl list 2>/dev/null | awk \'/com\\.dva\\.pro-session-update/ {print $3}\'); do launchctl remove "$extra_job" 2>/dev/null || true; done',
          '  launchctl unload "$HOME/Library/LaunchAgents/com.dva.node.plist" 2>/dev/null || true',
          '  pkill -f "client-runtime/packages/node/dist/cli.js" 2>/dev/null || true',
          '  sleep 0.5',
          '  launchctl load -w "$HOME/Library/LaunchAgents/com.dva.node.plist"',
          '  echo "[dva-node] 客户端已升级并重启后台常驻服务 (macOS LaunchAgent)"',
          'elif command -v systemctl >/dev/null 2>&1; then',
          '  systemctl --user daemon-reload && systemctl --user enable --now dva-node.service && systemctl --user restart dva-node.service || exec "$HOME/.local/bin/dva-node" start',
          '  echo "[dva-node] 客户端已升级并重启后台服务 (systemd)"',
          'else',
          '  exec "$HOME/.local/bin/dva-node" start',
          'fi',
          '',
        ].join('\n');
        res.writeHead(200, { 'Content-Type': 'text/x-shellscript; charset=utf-8' });
        res.end(script);
        return;
      }

      if (method === 'GET' && pathname === '/client-bundle.tar.gz') {
        const bundleCandidate = path.resolve(process.cwd(), 'client-bundle.tar.gz');
        if (fs.existsSync(bundleCandidate)) {
          res.writeHead(200, {
            'Content-Type': 'application/gzip',
            'Content-Disposition': 'attachment; filename="client-bundle.tar.gz"',
          });
          fs.createReadStream(bundleCandidate).pipe(res);
          return;
        }
        this.sendJson(res, 404, { error: 'client-bundle.tar.gz not packaged in local dev mode' });
        return;
      }

      if (pathname.startsWith('/reports/')) {
        res.removeHeader('Access-Control-Allow-Origin');
        res.removeHeader('Access-Control-Allow-Credentials');
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('X-Robots-Tag', 'noindex, nofollow');
        const match = /^\/reports\/(\d{4})\/([a-z0-9-]+)\/([a-z0-9-]+)\/$/.exec(pathname);
        const dbPath = this.options.config.server.db_path;
        if (!match || dbPath === ':memory:' || !['GET', 'HEAD'].includes(method)) {
          res.writeHead(404).end();
          return;
        }
        const session = req.headers.cookie?.match(/(?:^|;\s*)dva_session=(dva_sess_[a-f0-9]{64})(?:;|$)/);
        if (!session || !this.db.verifyWebSession(session[1])) {
          const base = (this.options.config.server.base_path || '').replace(/\/+$/, '');
          res.writeHead(303, { Location: base + '/?report=' + encodeURIComponent(pathname) }).end();
          return;
        }
        const file = path.join(path.dirname(expandHomePath(dbPath)), 'reports', ...match.slice(1), 'index.html');
        if (!fs.existsSync(file)) {
          res.writeHead(404).end();
          return;
        }
        const body = await fs.promises.readFile(file);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': body.length,
          'Content-Security-Policy': "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        });
        res.end(method === 'HEAD' ? undefined : body);
        return;
      }

      if ((method === 'GET' || method === 'HEAD') && pathname === '/memory/') {
        const forwardedPrefix =
          typeof req.headers['x-forwarded-prefix'] === 'string'
            ? req.headers['x-forwarded-prefix']
            : '';
        const derivedPrefix =
          forwardedPrefix ||
          url.pathname.slice(0, Math.max(0, url.pathname.length - pathname.length));
        const cleanPrefix = derivedPrefix.replace(/\/+$/, '');
        res.writeHead(308, { Location: `${cleanPrefix}/memory${url.search}` });
        res.end();
        return;
      }

      if ((method === 'GET' || method === 'HEAD') && !pathname.startsWith('/api/')) {
        this.serveStaticWebAsset(pathname, res, method === 'HEAD');
        return;
      }

      // All remaining `/api/*` routes require authentication when `admin_token` is configured
      if (!this.isAuthorized(req, url)) {
        this.sendJson(res, 401, { error: 'Unauthorized: please sign in to D.va Control Plane' });
        return;
      }

      if (pathname === '/api/v1/auth-relay') {
        res.setHeader('Cache-Control', 'no-store');
        const token = this.extractAuthToken(req, url);
        const owner = token && this.requiredAdminToken === token ? 'admin' : this.db.getWebSessionByToken(token)?.sessionId;
        if (!owner || (req.headers.origin && (!URL.canParse(req.headers.origin) ||
            new URL(req.headers.origin).host !== req.headers.host)) ||
            url.searchParams.has('token') || !req.headers['x-dva-client'] ||
            req.headers['sec-fetch-site'] === 'cross-site') {
          return this.sendJson(res, 403, { error: '请登录后操作' });
        }
        if (method === 'GET') {
          const session = this.authRelay.get(owner, url.searchParams.get('id') || '');
          return this.sendJson(res, session ? 200 : 404, session ?? {});
        }
        if (method !== 'POST' || !req.headers['content-type']?.startsWith('application/json')) {
          return this.sendJson(res, 400, {});
        }
        try {
          const body = await this.readJsonBody<import('@dva/protocol').AuthSubmission & {
            machineId: string; agentKind: string; threadId: string;
          }>(req, 24000);
          if (body.id) {
            const ok = await this.authRelay.submit(owner, body);
            return this.sendJson(res, ok ? 200 : 409, { ok });
          }
          const { machineId, agentKind, threadId } = body;
          const machine = this.db.getMachine(machineId);
          if (typeof threadId !== 'string' || !/^conv_[a-zA-Z0-9_-]{1,96}$/.test(threadId) || !machine ||
              !machine.drivers.some(d => d.agentKind === agentKind && d.enabled && d.supportsAuth)) {
            return this.sendJson(res, 400, { error: '客户端暂不支持登录' });
          }
          if (!this.nodeMux.isMachineOnline(machineId)) {
            return this.sendJson(res, 409, { error: '客户端已离线' });
          }
          const session = this.authRelay.start(owner, machineId, agentKind, threadId);
          if (!session) return this.sendJson(res, 409, { error: '已有登录进行中' });
          if (!this.db.getConversation(threadId)) {
            const conversation = this.db.upsertConversation({ conversationId: threadId, title: '远端登录', sourceChannel: 'web' });
            this.broadcastEvent({ type: 'conversation.updated', conversation });
          }
          const message = this.db.addThreadMessage({ threadId, role: 'assistant',
            contentMd: `登录 ${machine.displayName} · ${agentKind}`, meta: { kind: 'auth_session', authId: session.id } });
          this.broadcastEvent({ type: 'message.created', message });
          return this.sendJson(res, 200, { message });
        } catch {
          return this.sendJson(res, 400, { error: '认证请求失败' });
        }
      }

      // ======================================================================
      // Named-Frame SSE Streams (`Last-Event-ID` resume & On-Demand Session Stream)
      // ======================================================================

      if (method === 'GET' && (pathname === '/api/v1/stream/events' || pathname === '/api/v1/events')) {
        const headerLastId = req.headers['last-event-id'];
        const queryLastId = url.searchParams.get('lastEventId');
        const rawLast = typeof headerLastId === 'string' ? headerLastId : queryLastId;
        const lastEventId = rawLast ? Number(rawLast) : undefined;
        this.sseBroker.subscribeGlobal(req, res, lastEventId);
        return;
      }

      const sessionSseMatch = pathname.match(/^\/api\/v1\/stream\/sessions\/([^/]+)$/);
      if (method === 'GET' && sessionSseMatch) {
        const sessionRefId = decodeURIComponent(sessionSseMatch[1]!);
        this.sseBroker.subscribeSessionStream(sessionRefId, req, res);
        return;
      }

      // ======================================================================
      // State, Pairing, Context Memory & Multi-Model Brain Control Surface
      // ======================================================================

      if (method === 'GET' && pathname === '/api/v1/state') {
        await this.brain.ensureQuotasWarm(1200);
        const modelCfgs = this.brain.getConfigs();
        const machines = this.db.listMachines();
        const assistantProfile = this.getAssistantProfile();
        const notifCounts = this.db.getUnreadNotificationCounts();
        this.sendJson(res, 200, {
          features: this.options.config.features,
          capabilities: this.getHubCapabilities(),
          assistant: assistantProfile,
          avatarUrl: assistantProfile.avatarUrl,
          machines,
          projects: this.db.listProjects(),
          tasks: this.db.listTasks(50),
          conversations: this.db.listConversations(60),
          pendingInteractions: this.db.listPendingInteractions(),
          unreadNotificationCount: notifCounts.unreadCount,
          p0UnreadNotificationCount: notifCounts.p0UnreadCount,
          brainRuntime: this.brain.getRuntimeSnapshot(machines),
          brainProviders: this.brain.getProviderChoices(machines),
          brainSummary: {
            routerProvider: modelCfgs.router.provider,
            routerModel: modelCfgs.router.model,
            routerHasKey: Boolean(modelCfgs.router.api_key),
            plannerProvider: modelCfgs.planner.provider,
            plannerModel: modelCfgs.planner.model,
            plannerHasKey: Boolean(modelCfgs.planner.api_key),
          },
        });
        return;
      }

      const machineUpgradeMatch = pathname.match(/^\/api\/v1\/machines\/([^/]+)\/upgrade$/);
      if (method === 'POST' && machineUpgradeMatch) {
        const machineId = decodeURIComponent(machineUpgradeMatch[1]!);
        const existing = this.db.getMachine(machineId);
        if (!existing) {
          this.sendJson(res, 404, { error: '设备不存在' });
          return;
        }
        const publicBase = this.options.config.server.public_base_url.replace(/\/+$/, '');
        const upgradeCommand = `curl -fsSL ${publicBase}/upgrade-node.sh | bash`;

        if (!this.nodeMux.isMachineOnline(machineId)) {
          this.sendJson(res, 200, {
            ok: false,
            needsManualOnce: true,
            upgradeCommand,
            message: '客户端当前离线，请在该设备终端执行一行免重配升级命令',
          });
          return;
        }

        try {
          const rpcRes = await this.nodeMux.sendRequest<{ ok: boolean; message: string }>(
            machineId,
            'node.upgrade',
            {},
            8000,
          );
          this.recordAudit({
            category: 'node',
            action: 'node.upgrade_triggered',
            severity: 'info',
            actor: 'admin',
            ipAddress: extractClientIp(req),
            target: existing.displayName,
            summary: `触发客户端「${existing.displayName}」远程热升级`,
          });
          this.sendJson(res, 200, {
            ok: rpcRes.ok,
            message: rpcRes.message,
            upgradeCommand,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.sendJson(res, 200, {
            ok: false,
            needsManualOnce: true,
            upgradeCommand,
            message: /Unsupported RPC method/i.test(msg)
              ? '该客户端为旧版运行时，执行一次下方免重配升级命令后，后续即可网页一键远程升级'
              : `远程触发未响应 (${msg})，可直接在客户端执行下方一行升级命令`,
          });
        }
        return;
      }

      const machineRenameMatch = pathname.match(/^\/api\/v1\/machines\/([^/]+)$/);
      if ((method === 'PATCH' || method === 'PUT') && machineRenameMatch) {
        const machineId = decodeURIComponent(machineRenameMatch[1]!);
        const existing = this.db.getMachine(machineId);
        if (!existing) {
          this.sendJson(res, 404, { error: '设备不存在' });
          return;
        }
        const body = await this.readJsonBody<{
          displayName?: string;
          dataCompliance?: boolean;
          managerAgent?: string;
        }>(req);

        const hasName = body.displayName !== undefined;
        const hasCompliance = typeof body.dataCompliance === 'boolean';
        const hasManager = typeof body.managerAgent === 'string';

        if (!hasName && !hasCompliance && !hasManager) {
          this.sendJson(res, 400, { error: '未提供有效的更新字段' });
          return;
        }
        if (hasName && !String(body.displayName ?? '').trim()) {
          this.sendJson(res, 400, { error: '名称不能为空' });
          return;
        }
        if (hasCompliance && !body.dataCompliance && existing.complianceLocked) {
          this.sendJson(res, 403, {
            error: '该客户端已由本机配置文件锁定数据合规模式，无法远程关闭',
          });
          return;
        }

        const updated = this.db.updateMachineSettings(machineId, {
          displayName: hasName ? String(body.displayName).trim() : undefined,
          dataCompliance: hasCompliance ? body.dataCompliance : undefined,
          managerAgent: hasManager ? String(body.managerAgent).trim() || 'auto' : undefined,
        });
        if (!updated) {
          this.sendJson(res, 404, { error: '设备不存在' });
          return;
        }

        if ((hasCompliance || hasManager) && this.nodeMux.isMachineOnline(machineId)) {
          await this.nodeMux
            .sendRequest(
              machineId,
              'node.set_compliance',
              {
                dataCompliance: updated.dataCompliance,
                managerAgent: updated.managerAgent || 'auto',
              },
              5000,
            )
            .catch(() => undefined);
        }

        if (hasCompliance || hasManager) {
          const tok = this.extractAuthToken(req, url);
          const sess = tok ? this.db.getWebSessionByToken(tok) : null;
          const changeParts: string[] = [];
          if (hasCompliance) {
            changeParts.push(`数据合规: ${updated.dataCompliance ? '开启' : '关闭'}`);
          }
          if (hasManager) {
            changeParts.push(`本机 Manager: ${updated.managerAgent || 'auto'}`);
          }
          this.recordAudit({
            category: 'config',
            action: 'config.client_updated',
            severity: 'info',
            actor: sess?.email || 'admin',
            ipAddress: extractClientIp(req),
            target: updated.displayName,
            summary: `已更新客户端「${updated.displayName}」管控策略（${changeParts.join(' · ')}）`,
          });
        }

        this.broadcastEvent({ type: 'machine.updated', machine: updated });
        this.sendJson(res, 200, { machine: updated });
        return;
      }

      if (method === 'GET' && pathname === '/api/v1/conversations') {
        this.sendJson(res, 200, { conversations: this.db.listConversations(60) });
        return;
      }

      const convDeleteMatch = pathname.match(/^\/api\/v1\/conversations\/([^/]+)$/);
      if (method === 'DELETE' && convDeleteMatch) {
        const conversationId = decodeURIComponent(convDeleteMatch[1]!);
        const linkedTasks = this.db.listTasksForConversation(conversationId);
        for (const t of linkedTasks) {
          if (t.status === 'running' || t.status === 'waiting_hitl') {
            await this.orchestrator.interruptTask(t.taskId, 'Conversation deleted').catch(() => undefined);
          }
        }
        this.reflector.discard(conversationId);
        const deleted = this.db.deleteConversation(conversationId);
        for (const t of linkedTasks) {
          this.broadcastEvent({ type: 'task.deleted', taskId: t.taskId });
        }
        if (deleted) {
          this.broadcastEvent({ type: 'conversation.deleted', conversationId });
        }
        this.sendJson(res, 200, {
          ok: true,
          deleted,
          deletedTaskIds: linkedTasks.map((t) => t.taskId),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/pairing/code') {
        const body = await this.readJsonBody<{ machineHint?: string }>(req);
        const pairing = this.db.createPairingCode(5 * 60 * 1000, body.machineHint);
        this.sendJson(res, 200, pairing);
        return;
      }

      if (method === 'GET' && pathname === '/api/v1/context') {
        const projects = this.db.listProjects();
        this.sendJson(res, 200, {
          soulMd: this.contextEngine.readSoulMd(),
          customSouls: this.getCustomSouls(),
          memoryMd: this.contextEngine.readStartupMemoryMd(),
          memoryFiles: this.contextEngine.listMemoryFiles(),
          projectNotes: this.contextEngine.listProjectNotes(),
          memorySummary: this.contextEngine.getMemorySummary(projects),
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/v1/memory/overview') {
        const projects = this.db.listProjects();
        const rawLimit = Number(url.searchParams.get('limit') || '200');
        const episodeLimit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(500, Math.floor(rawLimit)) : 200;
        const overview = this.contextEngine.getMemoryOverview(projects, { episodeLimit });
        const enrichedEpisodes = overview.episodes.map((ep) => {
          const conv = ep.threadId ? this.db.getConversation(ep.threadId) : null;
          const task = ep.taskId ? this.db.getTask(ep.taskId) : null;
          return {
            ...ep,
            threadTitle: conv?.title ?? undefined,
            taskTitle: task?.title ?? undefined,
          };
        });
        this.sendJson(res, 200, {
          ...overview,
          episodes: enrichedEpisodes,
          projects: projects.map((p) => ({
            projectId: p.projectId,
            name: p.name,
            machineId: p.machineId,
          })),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/memory/entries') {
        const body = await this.readJsonBody<{
          tier?: 'L0' | 'L1';
          group?: 'global' | 'project' | 'domain';
          scope?: string;
          text?: string;
        }>(req);
        try {
          const result = await this.contextEngine.addMemoryEntry({
            tier: body.tier === 'L1' ? 'L1' : 'L0',
            group: body.group,
            scope: body.scope,
            text: String(body.text ?? ''),
          });
          this.broadcastEvent({ type: 'memory.updated', scope: result.doc === 'MEMORY.md' ? 'global' : result.doc });
          this.sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          this.sendJson(res, 400, { error: err instanceof Error ? err.message : '新增记忆失败' });
        }
        return;
      }

      if (method === 'PATCH' && pathname === '/api/v1/memory/entries') {
        const body = await this.readJsonBody<{
          doc?: string;
          lineIndex?: number;
          previousText?: string;
          text?: string;
        }>(req);
        try {
          const result = await this.contextEngine.updateMemoryEntry({
            doc: String(body.doc ?? ''),
            lineIndex: typeof body.lineIndex === 'number' ? body.lineIndex : undefined,
            previousText: typeof body.previousText === 'string' ? body.previousText : undefined,
            text: String(body.text ?? ''),
          });
          this.broadcastEvent({ type: 'memory.updated', scope: result.doc === 'MEMORY.md' ? 'global' : result.doc });
          this.sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          this.sendJson(res, 400, { error: err instanceof Error ? err.message : '更新记忆失败' });
        }
        return;
      }

      if (method === 'DELETE' && pathname === '/api/v1/memory/entries') {
        const body = await this.readJsonBody<{
          doc?: string;
          lineIndex?: number;
          text?: string;
        }>(req);
        try {
          const result = await this.contextEngine.deleteMemoryEntry({
            doc: String(body.doc ?? ''),
            lineIndex: typeof body.lineIndex === 'number' ? body.lineIndex : undefined,
            text: typeof body.text === 'string' ? body.text : undefined,
          });
          this.broadcastEvent({ type: 'memory.updated', scope: result.doc === 'MEMORY.md' ? 'global' : result.doc });
          this.sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          this.sendJson(res, 400, { error: err instanceof Error ? err.message : '删除记忆失败' });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/memory/entries/move') {
        const body = await this.readJsonBody<{
          doc?: string;
          lineIndex?: number;
          text?: string;
          targetTier?: 'L0' | 'L1';
          targetGroup?: 'project' | 'domain';
          targetScope?: string;
        }>(req);
        try {
          const result = await this.contextEngine.moveMemoryEntry({
            doc: String(body.doc ?? ''),
            lineIndex: typeof body.lineIndex === 'number' ? body.lineIndex : undefined,
            text: typeof body.text === 'string' ? body.text : undefined,
            targetTier: body.targetTier === 'L1' ? 'L1' : 'L0',
            targetGroup: body.targetGroup,
            targetScope: body.targetScope,
          });
          this.broadcastEvent({ type: 'memory.updated', scope: 'global' });
          this.sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          this.sendJson(res, 400, { error: err instanceof Error ? err.message : '调整记忆层级失败' });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/memory/cleanup') {
        const body = await this.readJsonBody<{
          mode?: 'noise' | 'reset_test' | 'clear_l1_doc';
          doc?: string;
        }>(req);
        try {
          if (body.mode === 'clear_l1_doc') {
            const doc = String(body.doc ?? '');
            await this.contextEngine.clearMemoryFile(doc);
            this.broadcastEvent({ type: 'memory.updated', scope: doc });
            this.sendJson(res, 200, { ok: true, removedCount: 1, cleanedDocs: [doc] });
            return;
          }
          const mode = body.mode === 'reset_test' ? 'reset_test' : 'noise';
          const result = await this.contextEngine.cleanupMemory(mode);
          this.broadcastEvent({ type: 'memory.updated', scope: 'global' });
          this.sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          this.sendJson(res, 400, { error: err instanceof Error ? err.message : '清理记忆失败' });
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/v1/context/soul') {
        this.sendJson(res, 200, {
          soulMd: this.contextEngine.readSoulMd(),
          customSouls: this.getCustomSouls(),
        });
        return;
      }

      if (method === 'PUT' && pathname === '/api/v1/context/soul') {
        const body = await this.readJsonBody<{
          markdown?: string;
          activate?: boolean;
          upsertCustom?: { id?: string; label?: string; markdown?: string };
          deleteCustomId?: string;
        }>(req);

        let customSouls = this.getCustomSouls();

        if (body.deleteCustomId) {
          const targetId = String(body.deleteCustomId).trim();
          customSouls = customSouls.filter((item) => item.id !== targetId);
          this.db.setSetting('soul_library', { customSouls });
        }

        let upsertedItem: CustomSoulProfile | null = null;
        if (body.upsertCustom) {
          const label = String(body.upsertCustom.label ?? '').trim();
          const md = String(body.upsertCustom.markdown ?? '').trim();
          if (!label || Array.from(label).length > 16) {
            this.sendJson(res, 400, { error: '灵魂名称请控制在 1~16 个字符以内' });
            return;
          }
          if (!md) {
            this.sendJson(res, 400, { error: '灵魂设定内容不能为空' });
            return;
          }
          const incomingId = String(body.upsertCustom.id ?? '').trim();
          const resolvedId =
            incomingId && incomingId.startsWith('custom_')
              ? incomingId
              : `custom_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
          upsertedItem = { id: resolvedId, label, markdown: `${md}\n` };
          const existingIdx = customSouls.findIndex((x) => x.id === resolvedId);
          if (existingIdx >= 0) {
            customSouls[existingIdx] = upsertedItem;
          } else {
            if (customSouls.length >= 16) {
              this.sendJson(res, 400, { error: '自定义灵魂数量已达上限（最多 16 个）' });
              return;
            }
            customSouls.push(upsertedItem);
          }
          this.db.setSetting('soul_library', { customSouls });
        }

        const shouldActivate =
          body.activate !== undefined
            ? Boolean(body.activate)
            : body.markdown !== undefined && !body.upsertCustom && !body.deleteCustomId;

        let activeSoulMd = this.contextEngine.readSoulMd();
        if (shouldActivate) {
          const targetMd = upsertedItem
            ? upsertedItem.markdown
            : String(body.markdown ?? '').trim();
          activeSoulMd = this.contextEngine.writeSoulMd(targetMd);
          this.broadcastEvent({ type: 'memory.updated', scope: 'soul' });
        }

        this.sendJson(res, 200, {
          ok: true,
          activated: shouldActivate,
          soulMd: activeSoulMd,
          customSouls,
          savedCustom: upsertedItem,
        });
        return;
      }

      if ((method === 'GET' || method === 'DELETE') && pathname === '/api/v1/context/memory/file') {
        const doc = url.searchParams.get('doc') ?? '';
        if (!this.contextEngine.listMemoryFiles().includes(doc)) {
          this.sendJson(res, 404, { error: '记忆文件不存在' });
          return;
        }
        if (method === 'DELETE') {
          await this.contextEngine.clearMemoryFile(doc);
          this.broadcastEvent({ type: 'memory.updated', scope: doc });
        }
        this.sendJson(res, 200, { doc, markdown: this.contextEngine.readMemoryFile(doc) });
        return;
      }

      if (method === 'PUT' && pathname === '/api/v1/context/memory') {
        const body = await this.readJsonBody<{ markdown: string }>(req);
        const saved = await this.contextEngine.writeStartupMemoryMd(String(body.markdown ?? ''));
        this.broadcastEvent({ type: 'memory.updated', scope: 'global' });
        this.sendJson(res, 200, { memoryMd: saved });
        return;
      }

      if (method === 'GET' && pathname === '/api/v1/context/search') {
        const q = url.searchParams.get('q') || '';
        this.sendJson(res, 200, { results: this.contextEngine.search(q, 12) });
        return;
      }

      const projContextMatch = pathname.match(/^\/api\/v1\/context\/projects\/([^/]+)$/);
      if (projContextMatch && (method === 'GET' || method === 'PUT')) {
        const projectId = decodeURIComponent(projContextMatch[1]!);
        if (method === 'GET') {
          this.sendJson(res, 200, {
            projectId,
            markdown: this.contextEngine.readProjectAgentNotes(projectId) ?? '',
          });
        } else {
          const body = await this.readJsonBody<{ markdown: string }>(req);
          const saved = this.contextEngine.writeProjectAgentNotes(projectId, String(body.markdown ?? ''));
          this.broadcastEvent({ type: 'memory.updated', scope: `shared:${projectId}` });
          this.sendJson(res, 200, { projectId, markdown: saved });
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/v1/settings/models') {
        await this.brain.ensureQuotasWarm(1200);
        const cfgs = this.brain.getConfigs();
        const machines = this.db.listMachines();
        this.sendJson(res, 200, {
          runtime: this.brain.getRuntimeSnapshot(machines),
          providers: this.brain.getProviderChoices(machines),
          router: {
            ...cfgs.router,
            api_key: '',
            masked_api_key: maskSecret(cfgs.router.api_key),
            has_api_key: Boolean(cfgs.router.api_key),
          },
          planner: {
            ...cfgs.planner,
            api_key: '',
            masked_api_key: maskSecret(cfgs.planner.api_key),
            has_api_key: Boolean(cfgs.planner.api_key),
          },
          presets: [
            {
              id: 'codex',
              label: 'OpenAI GPT',
              base_url: '',
              router_model: 'codex-default',
              planner_model: 'codex-default',
            },
            {
              id: 'gemini',
              label: 'Google Gemini',
              base_url: '',
              router_model: 'gemini-4-neon-low',
              planner_model: 'gemini-4-neon-medium',
            },
            {
              id: 'deepseek',
              label: 'DeepSeek',
              base_url: 'https://api.deepseek.com/v1',
              router_model: 'deepseek-chat',
              planner_model: 'deepseek-reasoner',
            },
            {
              id: 'doubao',
              label: '豆包',
              base_url: 'https://ark.cn-beijing.volces.com/api/v3',
              router_model: 'doubao-seed-1-6-flash-250828',
              planner_model: 'doubao-seed-1-6-thinking-250715',
            },
          ],
        });
        return;
      }

      if (method === 'PUT' && pathname === '/api/v1/settings/models') {
        const body = await this.readJsonBody<{
          activate?: boolean;
          router?: Partial<ModelEndpointConfig>;
          planner?: Partial<ModelEndpointConfig>;
        }>(req);
        const shouldActivate = body.activate !== false;

        if (body.router?.provider) {
          const targetProv = body.router.provider;
          if (
            targetProv === 'deepseek' ||
            targetProv === 'doubao' ||
            targetProv === 'openai-compatible'
          ) {
            const incomingKey =
              body.router.api_key && body.router.api_key !== '__KEEP__'
                ? body.router.api_key.trim()
                : '';
            const savedProfile = this.brain.getSavedProfileForProvider(targetProv);
            const curCfg = this.brain.getConfigs().router;
            const existingKey =
              savedProfile?.api_key?.trim() ||
              (curCfg.provider === targetProv ? curCfg.api_key.trim() : '');
            if (!incomingKey && !existingKey) {
              this.sendJson(res, 400, {
                error: shouldActivate
                  ? '请先填写 API Key 后再启用该模型'
                  : '请先填写 API Key 后再保存配置',
              });
              return;
            }
          }
        }

        const updated =
          !shouldActivate && body.router?.provider
            ? this.brain.saveProviderProfileOnly(body.router.provider, body.router)
            : this.brain.updateConfigs(body);
        this.db.setSetting('models', updated);
        this.broadcastEvent({ type: 'config.updated' });
        const machines = this.db.listMachines();
        this.sendJson(res, 200, {
          ok: true,
          activated: shouldActivate,
          runtime: this.brain.getRuntimeSnapshot(machines),
          providers: this.brain.getProviderChoices(machines),
          router: {
            ...updated.router,
            api_key: '',
            masked_api_key: maskSecret(updated.router.api_key),
            has_api_key: Boolean(updated.router.api_key),
          },
          planner: {
            ...updated.planner,
            api_key: '',
            masked_api_key: maskSecret(updated.planner.api_key),
            has_api_key: Boolean(updated.planner.api_key),
          },
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/settings/models/test') {
        const body = await this.readJsonBody<{
          slot?: 'router' | 'planner';
          draft?: Partial<ModelEndpointConfig>;
        }>(req);
        const report = await this.brain.testModelSlot(
          body.slot === 'planner' ? 'planner' : 'router',
          body.draft,
        );
        this.sendJson(res, 200, report);
        return;
      }

      if (method === 'GET' && pathname === '/api/v1/settings/appearance') {
        const profile = this.getAssistantProfile();
        this.sendJson(res, 200, {
          ...profile,
          isCustom: profile.isCustomAvatar,
        });
        return;
      }

      // ======================================================================
      // Proactive Perception & Notification Center APIs
      // ======================================================================

      if (method === 'GET' && pathname === '/api/v1/notifications') {
        const statusParam = url.searchParams.get('status') || 'all';
        const priorityParam = url.searchParams.get('priority') || 'all';
        const scopeParam = url.searchParams.get('scope') || 'all';
        const limit = Number(url.searchParams.get('limit') || '60');
        const status = (
          statusParam === 'unread' || statusParam === 'read' || statusParam === 'archived'
            ? statusParam
            : 'all'
        ) as 'all' | NotificationStatus;
        const priority = (
          priorityParam === 'P0' || priorityParam === 'P1' || priorityParam === 'P2'
            ? priorityParam
            : 'all'
        ) as 'all' | NotificationPriority;
        const scope = (
          scopeParam === 'personal' || scopeParam === 'work' ? scopeParam : 'all'
        ) as 'all' | NotificationScope;

        const notifications = this.db.listNotifications({ status, priority, scope, limit });
        const counts = this.db.getUnreadNotificationCounts();
        this.sendJson(res, 200, {
          notifications,
          unreadCount: counts.unreadCount,
          p0UnreadCount: counts.p0UnreadCount,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/notifications/read-all') {
        const body = await this.readJsonBody<{ scope?: NotificationScope }>(req);
        const scope = body.scope === 'personal' || body.scope === 'work' ? body.scope : undefined;
        this.proactive.markAllNotificationsRead(scope);
        const counts = this.db.getUnreadNotificationCounts();
        this.broadcastEvent({
          type: 'notifications.read_all',
          unreadCount: counts.unreadCount,
        });
        this.sendJson(res, 200, {
          ok: true,
          unreadCount: counts.unreadCount,
          p0UnreadCount: counts.p0UnreadCount,
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/v1/notifications/settings') {
        this.sendJson(res, 200, {
          settings: this.proactive.getSanitizedSettings(),
        });
        return;
      }

      if (method === 'PUT' && pathname === '/api/v1/notifications/settings') {
        const body = await this.readJsonBody<{
          enabled?: boolean;
          activeScopes?: NotificationScope[];
          quietHours?: { enabled?: boolean; start?: string; end?: string; timezone?: string };
          dailyDigest?: { enabled?: boolean; time?: string };
          readCooldownSec?: number;
          emailChannel?: {
            enabled?: boolean;
            useSecuritySmtp?: boolean;
            recipients?: string[];
            smtp?: Partial<SmtpConfig>;
          };
          rules?: Array<Partial<WatchRule> & { id: string }>;
          mutedDedupePrefixes?: string[];
          elevatedDedupePrefixes?: string[];
        }>(req);
        try {
          this.proactive.updateSettings(body);
          const tok = this.extractAuthToken(req, url);
          const sess = tok ? this.db.getWebSessionByToken(tok) : null;
          this.recordAudit({
            category: 'config',
            action: 'config.notifications_updated',
            severity: 'info',
            actor: sess?.email || 'admin',
            ipAddress: extractClientIp(req),
            summary: '已更新主动感知与通知系统配置',
          });
          this.sendJson(res, 200, {
            ok: true,
            settings: this.proactive.getSanitizedSettings(),
          });
        } catch (err) {
          this.sendJson(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : '保存主动通知配置失败',
          });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/notifications/test-email') {
        const body = await this.readJsonBody<{
          to?: string;
          useSecuritySmtp?: boolean;
          smtp?: Partial<SmtpConfig>;
        }>(req);
        const result = await this.proactive.sendTestEmail(body);
        this.sendJson(res, result.ok ? 200 : result.error?.includes('填写') || result.error?.includes('自动填充') ? 400 : 502, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/notifications/digest/send') {
        const outcome = await this.proactive.generateAndSendDailyDigest({ force: true });
        this.sendJson(res, 200, {
          ok: outcome.accepted,
          notification: outcome.notification,
          emailAttempted: Boolean(outcome.emailAttempted),
          emailDelivered: Boolean(outcome.emailDelivered),
          emailError: outcome.emailError || null,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/notifications/probe') {
        const report = await this.proactive.runEvaluationCycle();
        const counts = this.db.getUnreadNotificationCounts();
        this.sendJson(res, 200, {
          ok: true,
          ...report,
          unreadCount: counts.unreadCount,
          p0UnreadCount: counts.p0UnreadCount,
        });
        return;
      }

      const notifReadMatch = pathname.match(/^\/api\/v1\/notifications\/([^/]+)\/read$/);
      if (method === 'POST' && notifReadMatch) {
        const notifId = decodeURIComponent(notifReadMatch[1]!);
        const updated = this.proactive.markNotificationRead(notifId);
        if (!updated) {
          this.sendJson(res, 404, { error: '通知不存在' });
          return;
        }
        const counts = this.db.getUnreadNotificationCounts();
        this.broadcastEvent({
          type: 'notification.updated',
          notification: updated,
          unreadCount: counts.unreadCount,
        });
        this.sendJson(res, 200, {
          ok: true,
          notification: updated,
          unreadCount: counts.unreadCount,
          p0UnreadCount: counts.p0UnreadCount,
        });
        return;
      }

      const notifFeedbackMatch = pathname.match(/^\/api\/v1\/notifications\/([^/]+)\/feedback$/);
      if (method === 'POST' && notifFeedbackMatch) {
        const notifId = decodeURIComponent(notifFeedbackMatch[1]!);
        const body = await this.readJsonBody<{ feedback?: NotificationFeedbackKind }>(req);
        if (body.feedback !== 'mute_similar' && body.feedback !== 'raise_priority') {
          this.sendJson(res, 400, { error: '无效的反馈类型' });
          return;
        }
        try {
          const result = await this.proactive.submitFeedback(notifId, body.feedback);
          const counts = this.db.getUnreadNotificationCounts();
          this.sendJson(res, 200, {
            ok: true,
            ...result,
            unreadCount: counts.unreadCount,
            p0UnreadCount: counts.p0UnreadCount,
          });
        } catch (err) {
          this.sendJson(res, 404, { error: err instanceof Error ? err.message : '操作失败' });
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/v1/security/overview') {
        const sec = this.getSecurityConfig();
        const tok = this.extractAuthToken(req, url);
        const sessions = this.db.listActiveWebSessions(tok);
        const audits = this.db.listAuditLogs({ limit: 80 });
        const stats24h = this.db.getAuditStatsSince(Date.now() - 24 * 3600 * 1000);
        this.sendJson(res, 200, {
          config: {
            allowedEmails: sec.allowedEmails,
            sessionTtlDays: sec.sessionTtlDays,
            smtpConfigured: isSmtpConfigured(sec.smtp),
            smtp: {
              host: sec.smtp.host,
              port: sec.smtp.port,
              secure: sec.smtp.secure,
              user: sec.smtp.user,
              fromName: sec.smtp.fromName || 'D.va 安全中心',
              fromEmail: sec.smtp.fromEmail || sec.smtp.user,
              hasPass: Boolean(sec.smtp.pass),
              maskedPass: maskSecret(sec.smtp.pass),
            },
            reporting: sec.reporting,
          },
          sessions,
          audits,
          stats24h,
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/v1/security/audits') {
        const category = url.searchParams.get('category') || 'all';
        const limit = Number(url.searchParams.get('limit') || '80');
        this.sendJson(res, 200, {
          audits: this.db.listAuditLogs({ category, limit }),
          stats24h: this.db.getAuditStatsSince(Date.now() - 24 * 3600 * 1000),
        });
        return;
      }

      if (method === 'PUT' && pathname === '/api/v1/security/settings') {
        const body = await this.readJsonBody<{
          allowedEmails?: string[];
          sessionTtlDays?: number;
          smtp?: Partial<SmtpConfig>;
          reporting?: Partial<SecuritySettingsConfig['reporting']>;
        }>(req);

        const current = this.getSecurityConfig();
        const nextAllowed = (body.allowedEmails ?? current.allowedEmails)
          .map((e) => String(e).trim().toLowerCase())
          .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));

        if (nextAllowed.length === 0) {
          this.sendJson(res, 400, { error: '至少需要保留一个有效的管理员白名单邮箱' });
          return;
        }

        const rawPass = body.smtp?.pass;
        const trimmedRawPass =
          rawPass === undefined || rawPass === '__KEEP__' || rawPass === ''
            ? ''
            : String(rawPass).trim();

        if (trimmedRawPass && this.requiredAdminToken && trimmedRawPass === this.requiredAdminToken) {
          this.sendJson(res, 400, {
            error: '检测到 SMTP 授权码与 D.va 引导口令相同，疑似被浏览器自动填充覆盖；如需保留原授权码请留空',
          });
          return;
        }

        const nextPass = trimmedRawPass || current.smtp.pass;

        const nextSmtp: SmtpConfig = {
          host: String(body.smtp?.host ?? current.smtp.host).trim(),
          port: Number(body.smtp?.port ?? current.smtp.port) || 465,
          secure: body.smtp?.secure ?? (Number(body.smtp?.port ?? current.smtp.port) === 465),
          user: String(body.smtp?.user ?? current.smtp.user).trim(),
          pass: nextPass,
          fromName: String(body.smtp?.fromName ?? current.smtp.fromName ?? 'D.va 安全中心').trim(),
          fromEmail: String(
            body.smtp?.fromEmail ?? body.smtp?.user ?? current.smtp.fromEmail ?? current.smtp.user,
          ).trim(),
        };

        const nextRecipients = (body.reporting?.recipients ?? current.reporting.recipients)
          .map((e) => String(e).trim().toLowerCase())
          .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));

        const updated: SecuritySettingsConfig = {
          allowedEmails: Array.from(new Set(nextAllowed)),
          sessionTtlDays: Math.max(
            1,
            Math.min(30, Number(body.sessionTtlDays ?? current.sessionTtlDays) || DEFAULT_SESSION_TTL_DAYS),
          ),
          smtp: nextSmtp,
          reporting: {
            recipients: nextRecipients.length > 0 ? Array.from(new Set(nextRecipients)) : Array.from(new Set(nextAllowed)),
            notifyOnLogin: body.reporting?.notifyOnLogin ?? current.reporting.notifyOnLogin,
            notifyOnTaskDone: body.reporting?.notifyOnTaskDone ?? current.reporting.notifyOnTaskDone,
            notifyOnTaskFailed: body.reporting?.notifyOnTaskFailed ?? current.reporting.notifyOnTaskFailed,
            notifyOnHighRiskHitl: body.reporting?.notifyOnHighRiskHitl ?? current.reporting.notifyOnHighRiskHitl,
          },
        };

        this.db.setSetting('security', updated);
        const tok = this.extractAuthToken(req, url);
        const sess = tok ? this.db.getWebSessionByToken(tok) : null;
        this.recordAudit({
          category: 'config',
          action: 'config.security_updated',
          severity: 'info',
          actor: sess?.email || 'admin',
          ipAddress: extractClientIp(req),
          summary: `已更新安全认证与邮件汇报配置（SMTP: ${
            isSmtpConfigured(updated.smtp) ? `${updated.smtp.host}:${updated.smtp.port} 已就绪` : '未配置'
          } · 白名单 ${updated.allowedEmails.length} 个）`,
        });
        this.broadcastEvent({ type: 'config.updated' });

        this.sendJson(res, 200, {
          ok: true,
          smtpConfigured: isSmtpConfigured(updated.smtp),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/security/smtp/test') {
        const body = await this.readJsonBody<{
          to?: string;
          smtp?: Partial<SmtpConfig>;
        }>(req);
        const current = this.getSecurityConfig();
        const rawTestPass =
          body.smtp?.pass && body.smtp.pass !== '__KEEP__' ? String(body.smtp.pass).trim() : '';
        if (rawTestPass && this.requiredAdminToken && rawTestPass === this.requiredAdminToken) {
          this.sendJson(res, 400, {
            ok: false,
            error: '检测到 SMTP 授权码与 D.va 引导口令相同，疑似被浏览器自动填充覆盖；请清空授权码输入框重试',
          });
          return;
        }
        const candidateSmtp: SmtpConfig = {
          host: String(body.smtp?.host ?? current.smtp.host).trim(),
          port: Number(body.smtp?.port ?? current.smtp.port) || 465,
          secure: body.smtp?.secure ?? current.smtp.secure,
          user: String(body.smtp?.user ?? current.smtp.user).trim(),
          pass: rawTestPass || current.smtp.pass,
          fromName: 'D.va 安全中心',
          fromEmail: String(body.smtp?.user ?? current.smtp.user).trim(),
        };

        if (!isSmtpConfigured(candidateSmtp)) {
          this.sendJson(res, 400, { ok: false, error: '请先填写完整的 SMTP 服务器、发信邮箱与授权码' });
          return;
        }

        const recipient =
          body.to?.trim() ||
          current.reporting.recipients[0] ||
          current.allowedEmails[0] ||
          candidateSmtp.user;

        try {
          await sendSmtpMail(candidateSmtp, {
            to: recipient,
            subject: '[D.va] 邮箱验证码与安全汇报通道就绪',
            html: buildSecurityReportEmailHtml({
              badge: '通道验证通过',
              badgeColor: '#16a34a',
              title: 'D.va SMTP 安全邮件通道已连通',
              rows: [
                { label: '发信服务器', value: escapeEmailHtml(`${candidateSmtp.host}:${candidateSmtp.port}`) },
                { label: '发信账号', value: escapeEmailHtml(candidateSmtp.user) },
                { label: '接收邮箱', value: escapeEmailHtml(recipient) },
              ],
              bodyHtml: '保存配置后，D.va 登录将全面切换为白名单邮箱验证码认证（7 天有效期），并按策略向你推送任务完成与高危拦截汇报。',
              hubUrl: this.options.config.server.public_base_url,
            }),
          });
          this.sendJson(res, 200, { ok: true, detail: `测试邮件已投递至 ${recipient}` });
        } catch (err) {
          this.sendJson(res, 502, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/security/report/send') {
        const sec = this.getSecurityConfig();
        if (!isSmtpConfigured(sec.smtp)) {
          this.sendJson(res, 400, { ok: false, error: '请先在安全设置中配置并保存 SMTP 发信参数' });
          return;
        }
        const since24h = Date.now() - 24 * 3600 * 1000;
        const stats = this.db.getAuditStatsSince(since24h);
        const recentAudits = this.db.listAuditLogs({ limit: 15 });
        const sessions = this.db.listActiveWebSessions();
        const onlineNodes = this.db.listMachines().filter((m) => m.status === 'online');

        const timelineHtml =
          recentAudits.length === 0
            ? '<div>近期暂无审计事件。</div>'
            : `<ul style="margin:0;padding-left:18px;">
                ${recentAudits
                  .map((a) => {
                    const t = new Date(a.createdAt).toLocaleTimeString('zh-CN', {
                      timeZone: 'Asia/Shanghai',
                      hour12: false,
                    });
                    return `<li style="margin-bottom:4px;"><span style="color:#6b6a63;font-family:monospace;">${t}</span> ${escapeEmailHtml(a.summary)}</li>`;
                  })
                  .join('')}
               </ul>`;

        try {
          await this.sendSecurityReportEmail({
            subject: `[D.va 活动汇总] 24h 任务 ${stats.taskEvents} 项 · 客户端动作 ${stats.clientActions} 次`,
            badge: '安全与执行汇总',
            badgeColor: '#181816',
            title: 'D.va 近 24 小时运行与安全审计报告',
            rows: [
              { label: '在线客户端', value: escapeEmailHtml(onlineNodes.map((m) => m.displayName).join('、') || '无在线设备') },
              { label: '24h 派发任务', value: `${stats.taskEvents} 项` },
              { label: '24h 客户端动作', value: `${stats.clientActions} 次` },
              { label: '24h 安全告警', value: `${stats.alertsCount} 次` },
              { label: '活跃登录设备', value: `${sessions.length} 台` },
            ],
            bodyHtml: `<div style="font-weight:600;margin-bottom:8px;">最近 15 条操作审计轨迹：</div>${timelineHtml}`,
          });
          this.sendJson(res, 200, {
            ok: true,
            detail: `汇总报告已发送至 ${sec.reporting.recipients.join(', ')}`,
          });
        } catch (err) {
          this.sendJson(res, 502, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      const revokeSessionMatch = pathname.match(/^\/api\/v1\/security\/sessions\/([^/]+)$/);
      if (method === 'DELETE' && revokeSessionMatch) {
        const targetSessionId = decodeURIComponent(revokeSessionMatch[1]!);
        const tok = this.extractAuthToken(req, url);
        const actorSess = tok ? this.db.getWebSessionByToken(tok) : null;
        const deleted = this.db.revokeWebSessionById(targetSessionId);
        if (deleted) {
          this.recordAudit({
            category: 'auth',
            action: 'auth.session_revoked',
            severity: 'info',
            actor: actorSess?.email || 'admin',
            ipAddress: extractClientIp(req),
            target: targetSessionId,
            summary: `已吊销登录会话 ${targetSessionId}`,
          });
        }
        this.sendJson(res, 200, { ok: true, deleted });
        return;
      }

      if (method === 'PUT' && pathname === '/api/v1/settings/appearance') {
        const body = await this.readJsonBody<{
          name?: string;
          welcomeTitle?: string;
          avatarUrl?: string;
          faviconUrl?: string;
        }>(req, 3 * 1024 * 1024);

        const prev = this.db.getSetting<{
          name?: string;
          welcomeTitle?: string;
          rawAvatar?: string;
          rawFavicon?: string;
          updatedAt?: number;
        }>('appearance');
        const curProfile = this.getAssistantProfile();

        let nextName = curProfile.name;
        if (body.name !== undefined) {
          const trimmedName = String(body.name).trim();
          if (!trimmedName) {
            this.sendJson(res, 400, { error: '助手名称不能为空' });
            return;
          }
          if (Array.from(trimmedName).length > 24) {
            this.sendJson(res, 400, { error: '助手名称请控制在 24 个字符以内' });
            return;
          }
          nextName = trimmedName;
        }

        let nextWelcome =
          body.name !== undefined &&
          body.welcomeTitle === undefined &&
          prev?.welcomeTitle === undefined
            ? `嗨，我是 ${nextName}`
            : curProfile.welcomeTitle;
        if (body.welcomeTitle !== undefined) {
          const trimmedWelcome = String(body.welcomeTitle).trim();
          if (Array.from(trimmedWelcome).length > 48) {
            this.sendJson(res, 400, { error: '首页欢迎语请控制在 48 个字符以内' });
            return;
          }
          nextWelcome = trimmedWelcome || `嗨，我是 ${nextName}`;
        }

        const validateImageSetting = (
          rawInput: string,
          defaultFallback: string,
          allowIcoSvg: boolean,
        ): { ok: true; value: string } | { ok: false; error: string } => {
          const raw = rawInput.trim();
          if (!raw || raw === 'default' || raw === defaultFallback) {
            return { ok: true, value: defaultFallback };
          }
          const dataRe = allowIcoSvg
            ? /^data:image\/(png|jpeg|jpg|webp|gif|svg\+xml|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/=\s]+$/
            : /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/;
          if (dataRe.test(raw)) {
            if (Buffer.byteLength(raw, 'utf8') > 2 * 1024 * 1024) {
              return { ok: false, error: '图片体积过大，请选择 2MB 以内的图片' };
            }
            return { ok: true, value: raw };
          }
          if (/^\.\/[a-zA-Z0-9._-]+(\?[a-zA-Z0-9=&._-]+)?$/.test(raw)) {
            return { ok: true, value: raw };
          }
          if (/^https?:\/\/[^\s"'<>]+$/i.test(raw) && raw.length <= 2048) {
            return { ok: true, value: raw };
          }
          return { ok: false, error: '不支持的图片格式，请上传图片或输入有效的图片链接' };
        };

        let nextRawAvatar =
          prev?.rawAvatar?.trim() ||
          this.options.config.assistant?.avatar_url?.trim() ||
          './dva2.jpg';
        if (body.avatarUrl !== undefined) {
          const checked = validateImageSetting(String(body.avatarUrl ?? ''), './dva2.jpg', false);
          if (!checked.ok) {
            this.sendJson(res, 400, { error: checked.error });
            return;
          }
          nextRawAvatar = checked.value;
        }

        let nextRawFavicon =
          prev?.rawFavicon?.trim() ||
          this.options.config.assistant?.favicon_url?.trim() ||
          './favicon.png?v=black';
        if (body.faviconUrl !== undefined) {
          const checked = validateImageSetting(
            String(body.faviconUrl ?? ''),
            './favicon.png?v=black',
            true,
          );
          if (!checked.ok) {
            this.sendJson(res, 400, { error: checked.error });
            return;
          }
          nextRawFavicon = checked.value;
        }

        const updatedAt = Date.now();
        this.db.setSetting('appearance', {
          name: nextName,
          welcomeTitle: nextWelcome,
          rawAvatar: nextRawAvatar,
          rawFavicon: nextRawFavicon,
          updatedAt,
        });
        this.broadcastEvent({ type: 'config.updated' });
        const nextProfile = this.getAssistantProfile();
        this.sendJson(res, 200, {
          ok: true,
          ...nextProfile,
          isCustom: nextProfile.isCustomAvatar,
        });
        return;
      }

      // ======================================================================
      // Multi-Client Image Attachments (Web JSON, H5 FormData, iOS Binary)
      // ======================================================================

      if (method === 'POST' && pathname === '/api/v1/attachments') {
        const rawContentType = String(req.headers['content-type'] || '');
        const contentType = rawContentType.toLowerCase();
        const headerChannel = this.resolveClientChannel(req);
        const headerDeviceId =
          typeof req.headers['x-dva-device-id'] === 'string'
            ? req.headers['x-dva-device-id'].trim() || null
            : null;

        try {
          if (contentType.startsWith('application/json')) {
            type JsonAttachmentItem = {
              dataUrl?: string;
              dataBase64?: string;
              mimeType?: string;
              fileName?: string;
              width?: number;
              height?: number;
            };
            const body = await this.readJsonBody<
              JsonAttachmentItem & {
                items?: JsonAttachmentItem[];
                channel?: ChannelKind;
                sourceDeviceId?: string;
              }
            >(req, MAX_BATCH_UPLOAD_JSON_BYTES);

            const channel = this.resolveClientChannel(req, body.channel);
            const deviceId = body.sourceDeviceId ?? headerDeviceId;

            const decodeAndStoreJsonItem = (
              item: JsonAttachmentItem,
            ): { ok: true; attachment: MessageAttachment } | { ok: false; status: number; error: string } => {
              let mime = normalizeImageMime(item.mimeType);
              let base64Str = (item.dataBase64 || '').trim();
              if (item.dataUrl) {
                const m = item.dataUrl.match(/^data:([^;]+);base64,([A-Za-z0-9+/=\s]+)$/);
                if (!m) {
                  return { ok: false, status: 400, error: '无效的图片 dataUrl 格式' };
                }
                mime = normalizeImageMime(m[1]);
                base64Str = m[2]!.replace(/\s+/g, '');
              }
              if (!mime) {
                return {
                  ok: false,
                  status: 400,
                  error: '不支持的图片格式，请上传 PNG / JPEG / WebP / GIF / HEIC',
                };
              }
              if (!base64Str) {
                return { ok: false, status: 400, error: '缺少图片内容' };
              }
              const buf = Buffer.from(base64Str, 'base64');
              if (buf.length === 0 || buf.length > MAX_ATTACHMENT_BYTES) {
                return { ok: false, status: 413, error: '单张图片不能超过 10MB' };
              }
              const saved = this.storeImageAttachment({
                buffer: buf,
                mimeType: mime,
                fileName: item.fileName,
                width:
                  typeof item.width === 'number' && Number.isFinite(item.width)
                    ? Math.round(item.width)
                    : null,
                height:
                  typeof item.height === 'number' && Number.isFinite(item.height)
                    ? Math.round(item.height)
                    : null,
                sourceChannel: channel,
                sourceDeviceId: deviceId,
              });
              const { storagePath: _sp, ...publicAtt } = saved;
              return { ok: true, attachment: publicAtt };
            };

            if (Array.isArray(body.items)) {
              if (body.items.length === 0) {
                this.sendJson(res, 400, { error: '批量上传列表不能为空' });
                return;
              }
              const attachments: MessageAttachment[] = [];
              const failed: Array<{ index: number; fileName?: string; error: string }> = [];
              let firstErrStatus = 400;
              for (let i = 0; i < body.items.length; i++) {
                const item = body.items[i] ?? {};
                const outcome = decodeAndStoreJsonItem(item);
                if (outcome.ok) {
                  attachments.push(outcome.attachment);
                } else {
                  if (failed.length === 0) firstErrStatus = outcome.status;
                  failed.push({ index: i, fileName: item.fileName, error: outcome.error });
                }
              }
              if (attachments.length === 0) {
                this.sendJson(res, firstErrStatus, {
                  error: failed[0]?.error || '图片上传失败',
                  attachments: [],
                  failed,
                });
                return;
              }
              this.sendJson(res, 201, { attachments, failed });
              return;
            }

            const single = decodeAndStoreJsonItem(body);
            if (!single.ok) {
              this.sendJson(res, single.status, { error: single.error });
              return;
            }
            this.sendJson(res, 201, { attachment: single.attachment });
            return;
          }

          if (contentType.startsWith('multipart/form-data')) {
            const boundaryMatch = rawContentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
            const boundary = boundaryMatch?.[1] || boundaryMatch?.[2];
            if (!boundary) {
              this.sendJson(res, 400, { error: 'multipart/form-data 缺少 boundary' });
              return;
            }
            const rawBody = await this.readRawBody(req, MAX_BATCH_UPLOAD_MULTIPART_BYTES);
            const parts = parseMultipartFormData(rawBody, boundary);
            const fileParts = parts.filter(
              (p) => p.name === 'file' || p.name === 'files' || Boolean(p.fileName),
            );
            if (fileParts.length === 0) {
              this.sendJson(res, 400, { error: '未检测到上传的图片文件' });
              return;
            }
            const getTextPart = (n: string) => parts.find((p) => p.name === n)?.data.toString('utf8').trim();
            const sourceChannel = this.resolveClientChannel(
              req,
              getTextPart('channel') as ChannelKind | undefined,
            );
            const sourceDeviceId = getTextPart('sourceDeviceId') || headerDeviceId;
            const wNum = Number(getTextPart('width'));
            const hNum = Number(getTextPart('height'));

            const storePart = (
              filePart: ParsedMultipartPart,
              useDims: boolean,
            ): { ok: true; attachment: MessageAttachment } | { ok: false; status: number; error: string } => {
              if (filePart.data.length === 0) {
                return { ok: false, status: 400, error: '图片内容为空' };
              }
              if (filePart.data.length > MAX_ATTACHMENT_BYTES) {
                return { ok: false, status: 413, error: '单张图片不能超过 10MB' };
              }
              const mime =
                normalizeImageMime(filePart.contentType) ||
                normalizeImageMime(this.inferMimeFromFileName(filePart.fileName));
              if (!mime) {
                return {
                  ok: false,
                  status: 400,
                  error: '不支持的图片格式，请上传 PNG / JPEG / WebP / GIF / HEIC',
                };
              }
              const saved = this.storeImageAttachment({
                buffer: filePart.data,
                mimeType: mime,
                fileName: filePart.fileName,
                width: useDims && Number.isFinite(wNum) && wNum > 0 ? Math.round(wNum) : null,
                height: useDims && Number.isFinite(hNum) && hNum > 0 ? Math.round(hNum) : null,
                sourceChannel,
                sourceDeviceId,
              });
              const { storagePath: _sp, ...publicAtt } = saved;
              return { ok: true, attachment: publicAtt };
            };

            if (fileParts.length === 1) {
              const single = storePart(fileParts[0]!, true);
              if (!single.ok) {
                this.sendJson(res, single.status, { error: single.error });
                return;
              }
              this.sendJson(res, 201, { attachment: single.attachment });
              return;
            }

            const attachments: MessageAttachment[] = [];
            const failed: Array<{ index: number; fileName?: string; error: string }> = [];
            let firstErrStatus = 400;
            for (let i = 0; i < fileParts.length; i++) {
              const part = fileParts[i]!;
              const outcome = storePart(part, false);
              if (outcome.ok) {
                attachments.push(outcome.attachment);
              } else {
                if (failed.length === 0) firstErrStatus = outcome.status;
                failed.push({ index: i, fileName: part.fileName, error: outcome.error });
              }
            }
            if (attachments.length === 0) {
              this.sendJson(res, firstErrStatus, {
                error: failed[0]?.error || '图片上传失败',
                attachments: [],
                failed,
              });
              return;
            }
            this.sendJson(res, 201, { attachments, failed });
            return;
          }

          const rawMime = normalizeImageMime(contentType);
          if (rawMime) {
            const buf = await this.readRawBody(req, MAX_ATTACHMENT_BYTES);
            if (buf.length === 0) {
              this.sendJson(res, 400, { error: '图片内容为空' });
              return;
            }
            const rawNameHeader = typeof req.headers['x-file-name'] === 'string' ? req.headers['x-file-name'] : '';
            let decodedName = rawNameHeader;
            try {
              decodedName = decodeURIComponent(rawNameHeader);
            } catch {
              // keep raw
            }
            const wNum = Number(req.headers['x-image-width']);
            const hNum = Number(req.headers['x-image-height']);
            const saved = this.storeImageAttachment({
              buffer: buf,
              mimeType: rawMime,
              fileName: decodedName || undefined,
              width: Number.isFinite(wNum) && wNum > 0 ? Math.round(wNum) : null,
              height: Number.isFinite(hNum) && hNum > 0 ? Math.round(hNum) : null,
              sourceChannel: headerChannel,
              sourceDeviceId: headerDeviceId,
            });
            const { storagePath: _sp, ...publicAtt } = saved;
            this.sendJson(res, 201, { attachment: publicAtt });
            return;
          }

          this.sendJson(res, 415, { error: '请使用 JSON、multipart/form-data 或 image/* 二进制上传图片' });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const status = /超出大小限制/.test(msg) ? 413 : 400;
          this.sendJson(res, status, { error: msg });
        }
        return;
      }

      const attachmentMatch = pathname.match(/^\/api\/v1\/attachments\/([^/]+)$/);
      if ((method === 'GET' || method === 'HEAD') && attachmentMatch) {
        const attachmentId = decodeURIComponent(attachmentMatch[1]!);
        const rec = this.db.getAttachment(attachmentId);
        if (!rec || !rec.storagePath || !fs.existsSync(rec.storagePath)) {
          this.sendJson(res, 404, { error: '图片不存在或已清理' });
          return;
        }
        const stat = fs.statSync(rec.storagePath);
        res.writeHead(200, {
          'Content-Type': rec.mimeType,
          'Content-Length': stat.size,
          'Cache-Control': 'private, max-age=31536000, immutable',
          'X-Content-Type-Options': 'nosniff',
        });
        if (method === 'HEAD') {
          res.end();
        } else {
          fs.createReadStream(rec.storagePath).pipe(res);
        }
        return;
      }

      // ======================================================================
      // Gateway Inbound, Tasks, Worktree Review/Merge/Rework & HITL
      // ======================================================================

      if (method === 'POST' && pathname === '/api/v1/gateway/cancel') {
        const body = await this.readJsonBody<{ requestId?: string }>(req);
        const reqId = String(body.requestId ?? '').trim();
        const ctrl = reqId ? this.activeInboundAborts.get(reqId) : undefined;
        if (ctrl) {
          ctrl.abort();
          this.activeInboundAborts.delete(reqId);
        } else if (!reqId) {
          for (const [k, c] of this.activeInboundAborts.entries()) {
            c.abort();
            this.activeInboundAborts.delete(k);
          }
        }
        this.sendJson(res, 200, { ok: true, cancelled: Boolean(ctrl || !reqId) });
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/voice/asr') {
        const started = Date.now();
        const controller = new AbortController();
        const cancel = () => controller.abort();
        res.once('close', cancel);
        try {
          const mime = req.headers['content-type'] || '';
          let bytes: Buffer;
          let format: InboundEnvelope['audioFormat'];
          if (mime.startsWith('application/json')) {
            const body = await this.readJsonBody<Partial<InboundEnvelope>>(req, 6 * 1024 * 1024);
            bytes = decodeClip(body?.audioBufferBase64);
            format = audioFormat(body.audioFormat ?? 'webm');
          } else {
            format = audioFormat(mime);
            bytes = await this.readRawBody(req, clipLimit);
          }
          const text = await this.transcribeClip(bytes, format, controller.signal);
          if (!res.destroyed) this.sendJson(res, 200, { text, transcript: text, elapsedMs: Date.now() - started });
        } catch (err) {
          if (!res.destroyed) {
            this.sendJson(res, err instanceof VoiceRequestError ? err.status : 500, {
              error: err instanceof Error ? err.message : '语音识别失败',
              elapsedMs: Date.now() - started,
            });
          }
        } finally {
          res.off('close', cancel);
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/voice/tts') {
        const body = await this.readJsonBody<{ text?: string }>(req, 128 * 1024);
        if (typeof body?.text !== 'string' || !body.text.trim()) {
          throw new VoiceRequestError(400, '请提供播报文本');
        }
        try {
          const synth = await this.voiceEngine.synthesizeFull(body.text, 110);
          this.sendJson(res, 200, {
            spokenText: synth.cleanText,
            audioBase64: synth.audioBuffer.toString('base64'),
            mimeType: synth.mimeType,
            audioMimeType: synth.mimeType,
          });
        } catch {
          this.sendJson(res, 502, {
            error: '语音合成失败',
            spokenText: sanitizeVoiceBrief(body.text, 110),
          });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/gateway/inbound') {
        const body = await this.readJsonBody<Partial<InboundEnvelope>>(
          req,
          MAX_INBOUND_BODY_BYTES,
        );
        const resolvedChannel = this.resolveClientChannel(req, body.channel);
        const headerDeviceId =
          typeof req.headers['x-dva-device-id'] === 'string'
            ? req.headers['x-dva-device-id'].trim() || null
            : null;
        const envelope: InboundEnvelope = {
          requestId: body.requestId || `req_${crypto.randomUUID().slice(0, 10)}`,
          channel: resolvedChannel,
          sourceDeviceId: body.sourceDeviceId ?? headerDeviceId,
          conversationId: body.conversationId ?? null,
          inputModality: body.inputModality || 'text',
          text: body.text,
          attachmentIds: Array.isArray(body.attachmentIds) ? body.attachmentIds : undefined,
          attachments: Array.isArray(body.attachments) ? body.attachments : undefined,
          audioBufferBase64: body.audioBufferBase64,
          audioFormat: body.audioFormat,
          replyToTaskId: body.replyToTaskId,
          requestedVoiceCallback: body.requestedVoiceCallback,
          handsFreeActive: body.handsFreeActive,
          explicitTargetMachine: body.explicitTargetMachine,
          explicitTargetProject: body.explicitTargetProject,
          explicitTargetAgent: body.explicitTargetAgent,
          explicitMode: body.explicitMode,
          sourceMeta: body.sourceMeta,
        };
        // Idempotency & mobile network-drop recovery: reuse in-flight or recently completed
        // response for the same client-generated requestId instead of duplicating turns.
        const now = Date.now();
        const cachedRecent = this.recentInboundResults.get(envelope.requestId);
        if (cachedRecent && cachedRecent.expiresAt > now) {
          if (!res.writableEnded) {
            this.sendJson(res, 200, cachedRecent.reply);
          }
          return;
        }
        const existingInFlight = this.activeInboundPromises.get(envelope.requestId);
        if (existingInFlight) {
          const reply = await existingInFlight;
          if (!res.writableEnded) {
            this.sendJson(res, 200, reply);
          }
          return;
        }

        const abortCtrl = new AbortController();
        this.activeInboundAborts.set(envelope.requestId, abortCtrl);
        // Only explicit `POST /api/v1/gateway/cancel` aborts the Brain turn; transient mobile/H5
        // socket drops (screen lock, Wi-Fi/5G switch) allow the turn to complete and persist to DB/SSE.
        const runPromise = this.processInbound(envelope, abortCtrl.signal)
          .then((reply) => {
            this.recentInboundResults.set(envelope.requestId, {
              reply,
              expiresAt: Date.now() + 120_000,
            });
            if (this.recentInboundResults.size > 120) {
              const cutoff = Date.now();
              for (const [k, entry] of this.recentInboundResults.entries()) {
                if (entry.expiresAt <= cutoff) this.recentInboundResults.delete(k);
              }
            }
            return reply;
          })
          .finally(() => {
            this.activeInboundPromises.delete(envelope.requestId);
            this.activeInboundAborts.delete(envelope.requestId);
          });
        this.activeInboundPromises.set(envelope.requestId, runPromise);

        const reply = await runPromise;
        if (!res.writableEnded) {
          this.sendJson(res, 200, reply);
        }
        return;
      }

      // Reserved CarPlay / Voice endpoints (remain protocol-compatible for Phase 2/3)
      if (method === 'POST' && pathname === '/api/v1/car/utterance') {
        const startMs = Date.now();
        const body = await this.readJsonBody<{ text?: string; replyToTaskId?: string }>(req);
        const utterance = String(body.text ?? '').trim();
        if (!utterance) {
          this.sendJson(res, 400, { spokenAck: '没听清你的指令，请再说一次。', needsFollowup: true });
          return;
        }
        const maxChars = this.options.config.channels.car.max_tts_chars || 40;
        const snapshot = {
          machines: this.db.listMachines(),
          projects: this.db.listProjects(),
          recentTasks: this.db.listTasks(6),
          pendingInteractions: this.db.listPendingInteractions(),
        };
        const carEnvelope: InboundEnvelope = {
          requestId: `car_${crypto.randomUUID().slice(0, 8)}`,
          channel: 'car',
          inputModality: 'audio',
          text: utterance,
          replyToTaskId: body.replyToTaskId ?? null,
          requestedVoiceCallback: true,
        };

        let deadlineTimer: NodeJS.Timeout | undefined;
        const decision = await Promise.race([
          this.brain.route(carEnvelope, snapshot),
          new Promise<never>((_, reject) => {
            deadlineTimer = setTimeout(() => reject(new Error('car_router_budget_exceeded')), 1850);
          }),
        ])
          .catch(() => ({
            intent: 'dispatch_single' as const,
            target_machine: snapshot.projects[0]?.machineId ?? null,
            target_project: snapshot.projects[0]?.projectId ?? null,
            target_agent: snapshot.projects[0]?.defaultAgent ?? 'codex',
            target_task_id: null,
            modality_override: 'force_voice' as const,
            voice_ack: '好，已收下任务并在后台派发。',
            confidence: 0.8,
            clarify_question: snapshot.projects[0] ? null : '请先配对一台电脑项目。',
          }))
          .finally(() => {
            if (deadlineTimer) clearTimeout(deadlineTimer);
          });

        if (decision.intent === 'chat') {
          const chatReply = decision.chat_reply?.trim() || decision.voice_ack || '你好，我是 D.va！';
          this.sendJson(res, 200, {
            spokenAck: sanitizeVoiceBrief(chatReply, 60),
            needsFollowup: false,
            latencyMs: Date.now() - startMs,
          });
          return;
        }

        if (decision.clarify_question && !decision.target_project && decision.intent !== 'query_status') {
          this.sendJson(res, 200, {
            spokenAck: sanitizeVoiceBrief(decision.clarify_question, 55),
            needsFollowup: true,
            latencyMs: Date.now() - startMs,
          });
          return;
        }

        if (decision.intent === 'query_status') {
          const brief = this.brain.buildGlobalVoiceBriefing(
            snapshot.recentTasks,
            snapshot.pendingInteractions.length,
            60,
          );
          this.sendJson(res, 200, {
            spokenAck: brief,
            needsFollowup: false,
            latencyMs: Date.now() - startMs,
          });
          return;
        }

        let createdTaskId: string | null = null;
        if (decision.target_project) {
          const preTask = this.db.createTask({
            projectId: decision.target_project,
            title: utterance.slice(0, 48),
            prompt: utterance,
            assignedAgent: decision.target_agent || 'codex',
            mode: 'direct',
            sourceChannel: 'car',
            requestedVoiceCallback: true,
            status:
              decision.target_machine && this.nodeMux.isMachineOnline(decision.target_machine)
                ? 'running'
                : 'queued_offline',
          });
          createdTaskId = preTask.taskId;
          this.broadcastEvent({ type: 'task.updated', task: preTask });
        }

        const spokenAck = sanitizeVoiceBrief(decision.voice_ack || '好，已记下并派发。', maxChars);
        this.sendJson(res, 200, {
          taskId: createdTaskId,
          spokenAck,
          twoLineFallback: this.modalityResolver.buildTwoLineFallback(utterance.slice(0, 24), spokenAck),
          needsFollowup: false,
          latencyMs: Date.now() - startMs,
        });
        return;
      }

      if ((method === 'GET' || method === 'POST') && pathname === '/api/v1/car/briefing') {
        const tasks = this.db.listTasks(10);
        const pendingHitl = this.db.listPendingInteractions();
        const spokenBrief = this.brain.buildGlobalVoiceBriefing(tasks, pendingHitl.length, 65);
        this.sendJson(res, 200, {
          spokenBrief,
          totalTasks: tasks.length,
          pendingHitlCount: pendingHitl.length,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/car/idea') {
        const body = await this.readJsonBody<{ text?: string }>(req);
        const ideaText = String(body.text ?? '').trim();
        const projects = this.db.listProjects();
        let memoTask: TaskRecord | null = null;
        if (ideaText && projects[0]) {
          memoTask = this.db.createTask({
            projectId: projects[0].projectId,
            title: `[灵感暂存] ${ideaText.slice(0, 42)}`,
            prompt: ideaText,
            mode: 'direct',
            sourceChannel: 'car',
            status: 'parked',
          });
        }
        this.sendJson(res, 200, { spokenAck: '好，灵感已帮你暂存到工作台。', task: memoTask });
        return;
      }

      const threadMsgMatch = pathname.match(/^\/api\/v1\/threads\/([^/]+)\/messages$/);
      if (method === 'GET' && threadMsgMatch) {
        const threadId = decodeURIComponent(threadMsgMatch[1]!);
        this.sendJson(res, 200, {
          threadId,
          messages: this.db.listThreadMessages(threadId, 150),
        });
        return;
      }

      if (method === 'DELETE' && threadMsgMatch) {
        const threadId = decodeURIComponent(threadMsgMatch[1]!);
        this.db.clearThreadMessages(threadId);
        this.sendJson(res, 200, { ok: true, threadId });
        return;
      }

      if (method === 'GET' && pathname === '/api/v1/tasks') {
        this.sendJson(res, 200, { tasks: this.db.listTasks(50) });
        return;
      }

      const taskDetailMatch = pathname.match(/^\/api\/v1\/tasks\/([^/]+)$/);
      if (method === 'DELETE' && taskDetailMatch) {
        const taskId = decodeURIComponent(taskDetailMatch[1]!);
        const deleted = this.db.deleteTask(taskId);
        if (deleted) {
          this.broadcastEvent({ type: 'task.deleted', taskId });
        }
        this.sendJson(res, 200, { ok: true, deleted });
        return;
      }

      if (method === 'GET' && taskDetailMatch) {
        const taskId = decodeURIComponent(taskDetailMatch[1]!);
        const task = this.db.getTask(taskId);
        if (!task) {
          this.sendJson(res, 404, { error: 'Task not found' });
          return;
        }
        this.sendJson(res, 200, {
          task,
          milestones: this.db.listMilestones(taskId),
          results: this.db.listThreadMessages(taskId, 150).filter(
            (msg) => msg.role === 'assistant' && msg.meta?.kind === 'result',
          ),
          sessions: this.db.listSessionsForTask(taskId),
          childTasks: this.db.listChildTasks(taskId),
          interactions: this.db.listPendingInteractions(taskId),
        });
        return;
      }

      const taskDiffMatch = pathname.match(/^\/api\/v1\/tasks\/([^/]+)\/diff$/);
      if (method === 'GET' && taskDiffMatch) {
        const taskId = decodeURIComponent(taskDiffMatch[1]!);
        const diff = await this.orchestrator.getTaskWorktreeDiff(taskId);
        this.sendJson(res, 200, diff);
        return;
      }

      const taskMergeMatch = pathname.match(/^\/api\/v1\/tasks\/([^/]+)\/merge$/);
      if (method === 'POST' && taskMergeMatch) {
        const taskId = decodeURIComponent(taskMergeMatch[1]!);
        const body = await this.readJsonBody<{ cleanupWorktree?: boolean }>(req);
        const merged = await this.orchestrator.mergeTaskWorktree(
          taskId,
          body.cleanupWorktree ?? true,
        );
        if (merged.merged) {
          const t = this.db.getTask(taskId);
          this.recordAudit({
            category: 'file',
            action: 'worktree.merged',
            severity: 'info',
            actor: 'web',
            ipAddress: extractClientIp(req),
            target: t?.title || taskId,
            summary: `合并任务分支至主分支：${t?.title || taskId} (${merged.message})`,
          });
        }
        this.sendJson(res, 200, merged);
        return;
      }

      const taskReworkMatch = pathname.match(/^\/api\/v1\/tasks\/([^/]+)\/rework$/);
      if (method === 'POST' && taskReworkMatch) {
        const taskId = decodeURIComponent(taskReworkMatch[1]!);
        const body = await this.readJsonBody<{
          prompt?: string;
          lineComments?: InteractionLineComment[];
        }>(req);
        const lessons = (body.lineComments ?? []).map(
          (c) => `${c.filePath}:${c.line} — ${c.comment}`,
        );
        const combinedPrompt = [
          body.prompt?.trim() || '请根据审阅批注返工修改：',
          ...lessons.map((l) => `- ${l}`),
        ].join('\n');
        const task = await this.orchestrator.reworkTaskWithLessons({
          taskId,
          prompt: combinedPrompt,
          lessons: body.prompt?.trim() ? [body.prompt.trim(), ...lessons] : lessons,
        });
        const reworkMsg = this.db.addThreadMessage({
          threadId: taskId,
          role: 'user',
          contentMd: combinedPrompt,
          meta: { kind: 'rework' },
        });
        this.broadcastEvent({ type: 'message.created', message: reworkMsg });
        this.sendJson(res, 200, { task });
        return;
      }

      const taskFollowupMatch = pathname.match(/^\/api\/v1\/tasks\/([^/]+)\/followup$/);
      if (method === 'POST' && taskFollowupMatch) {
        const taskId = decodeURIComponent(taskFollowupMatch[1]!);
        const body = await this.readJsonBody<{
          prompt: string;
          mode?: 'resume' | 'steer' | 'fork';
        }>(req);
        if (body.prompt?.trim()) {
          const followMsg = this.db.addThreadMessage({
            threadId: taskId,
            role: 'user',
            contentMd: body.prompt.trim(),
            meta: { kind: 'followup', mode: body.mode || 'resume' },
          });
          this.broadcastEvent({ type: 'message.created', message: followMsg });
        }
        const updated = await this.orchestrator.followupTask({
          taskId,
          prompt: body.prompt,
          sourceChannel: 'web',
          mode: body.mode,
        });
        this.sendJson(res, 200, { task: updated });
        return;
      }

      const taskRetryMatch = pathname.match(/^\/api\/v1\/tasks\/([^/]+)\/retry$/);
      if (method === 'POST' && taskRetryMatch) {
        const taskId = decodeURIComponent(taskRetryMatch[1]!);
        const body = await this.readJsonBody<{ prompt?: string }>(req);
        try {
          const updated = await this.orchestrator.retryTask({
            taskId,
            sourceChannel: 'web',
            promptOverride: body.prompt,
          });
          const retryNotice = this.db.addThreadMessage({
            threadId: taskId,
            role: 'assistant',
            contentMd: '已重新启动客户端任务会话，正在执行…',
            meta: { kind: 'retry_ack', taskId },
          });
          this.broadcastEvent({ type: 'message.created', message: retryNotice });
          this.sendJson(res, 200, { ok: true, task: updated });
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          const errNotice = this.db.addThreadMessage({
            threadId: taskId,
            role: 'assistant',
            contentMd: `重新执行失败：${errMsg}`,
            meta: { kind: 'error', error: errMsg, taskId },
          });
          this.broadcastEvent({ type: 'message.created', message: errNotice });
          this.sendJson(res, 500, { error: errMsg });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/bench/verify-node') {
        const body = await this.readJsonBody<{
          machineId?: string;
          agentKind?: string;
          runScratchTurn?: boolean;
          timeoutMs?: number;
        }>(req);
        const onlineMachines = this.db
          .listMachines()
          .filter((m) => m.status === 'online' && this.nodeMux.isMachineOnline(m.machineId));
        const targetMachine = body.machineId
          ? onlineMachines.find((m) => m.machineId === body.machineId)
          : onlineMachines[0];
        if (!targetMachine) {
          this.sendJson(res, 503, { ok: false, error: '当前无在线客户端节点' });
          return;
        }
        const timeoutMs = body.timeoutMs ?? (body.runScratchTurn ? 65_000 : 12_000);
        const [inspectRes, benchRes] = await Promise.all([
          this.nodeMux.sendRequest<NodeInspectResult>(
            targetMachine.machineId,
            'node.inspect',
            { query: 'bench' },
            8000,
          ),
          this.nodeMux.sendRequest<NodeBenchResult>(
            targetMachine.machineId,
            'node.bench',
            {
              agentKind: body.agentKind,
              runScratchTurn: Boolean(body.runScratchTurn),
              timeoutMs,
            },
            timeoutMs,
          ),
        ]);
        this.sendJson(res, benchRes.ok ? 200 : 502, {
          ok: benchRes.ok,
          machineId: targetMachine.machineId,
          displayName: targetMachine.displayName,
          repoCount: inspectRes.repos.length,
          bench: benchRes,
        });
        return;
      }

      const taskInterruptMatch = pathname.match(/^\/api\/v1\/tasks\/([^/]+)\/interrupt$/);
      if (method === 'POST' && taskInterruptMatch) {
        const taskId = decodeURIComponent(taskInterruptMatch[1]!);
        const body = await this.readJsonBody<{ reason?: string }>(req);
        const interrupted = await this.orchestrator.interruptTask(taskId, body.reason);
        this.sendJson(res, 200, { interrupted });
        return;
      }

      const taskTtsMatch = pathname.match(/^\/api\/v1\/tasks\/([^/]+)\/tts$/);
      if (method === 'POST' && taskTtsMatch) {
        const taskId = decodeURIComponent(taskTtsMatch[1]!);
        const task = this.db.getTask(taskId);
        if (!task) {
          this.sendJson(res, 404, { error: 'Task not found' });
          return;
        }
        const spokenSource = task.voiceBrief || `${task.title}当前状态为 ${task.status}。`;
        const synth = await this.voiceEngine.synthesizeFull(spokenSource, 110);
        this.sendJson(res, 200, {
          spokenText: synth.cleanText,
          audioBase64: synth.audioBuffer.toString('base64'),
          mimeType: synth.mimeType,
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/v1/interactions') {
        this.sendJson(res, 200, {
          interactions: this.db.listInteractions(50),
          pending: this.db.listPendingInteractions(),
        });
        return;
      }

      const hitlResolveMatch = pathname.match(/^\/api\/v1\/interactions\/([^/]+)\/resolve$/);
      if (method === 'POST' && hitlResolveMatch) {
        const interactionId = decodeURIComponent(hitlResolveMatch[1]!);
        const body = await this.readJsonBody<{
          decision: InteractionDecision;
          resolvedBy?: InteractionResolvedBy;
        }>(req);
        const result = await this.interactionBus.resolve(
          interactionId,
          body.decision,
          body.resolvedBy || 'web',
        );
        this.sendJson(res, result.wonLock ? 200 : 409, result);
        return;
      }

      this.sendJson(res, 404, { error: `Route ${method} ${pathname} not found` });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.sendJson(res, err instanceof VoiceRequestError ? err.status : 500, { error: message });
    }
  }

  // ==========================================================================
  // WebSocket Upgrade Routing (supports both `/ws/*` and `/dva/ws/*`)
  // ==========================================================================

  private setupWebSocketUpgrades(): void {
    this.httpServer.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = this.stripBasePath(url.pathname);

      // Client daemon authenticates via machine token inside `node.hello`
      if (pathname === '/ws/node') {
        this.wssNode.handleUpgrade(req, socket, head, (ws) => {
          this.nodeMux.handleNodeSocket(ws);
        });
        return;
      }

      if (!this.isAuthorized(req, url)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      if (pathname === '/ws/events') {
        this.wssEvents.handleUpgrade(req, socket, head, (ws) => {
          this.eventClients.add(ws);
          ws.on('close', () => this.eventClients.delete(ws));
        });
        return;
      }

      const watchMatch = pathname.match(/^\/ws\/watch\/([^/]+)$/);
      if (watchMatch) {
        const sessionRefId = decodeURIComponent(watchMatch[1]!);
        this.wssWatch.handleUpgrade(req, socket, head, (ws) => {
          void this.nodeMux.addWatcher(sessionRefId, ws);
        });
        return;
      }

      if (pathname === '/ws/voice') {
        this.wssVoice.handleUpgrade(req, socket, head, (ws) => {
          this.handleVoiceIntercomSocket(ws);
        });
        return;
      }

      socket.destroy();
    });
  }

  private handleVoiceIntercomSocket(ws: WebSocket): void {
    const audioBuffers: Buffer[] = [];
    let currentTtsAbort: AbortController | null = null;
    let format: InboundEnvelope['audioFormat'] = 'webm';

    ws.on('close', () => {
      currentTtsAbort?.abort();
      this.handsFreeVoiceClients.delete(ws);
    });

    const handleMessage = async (rawData: WebSocket.RawData, isBinary: boolean) => {
      if (isBinary) {
        audioBuffers.push(Buffer.from(rawData as Buffer));
        return;
      }

      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(rawData.toString('utf8')) as Record<string, unknown>;
      } catch {
        return;
      }

      const type = String(msg.type ?? '');

      if (type === 'voice.barge_in') {
        currentTtsAbort?.abort();
        currentTtsAbort = null;
        ws.send(JSON.stringify({ type: 'voice.interrupted' }));
        return;
      }

      if (type === 'session.mode') {
        if (msg.handsFree) this.handsFreeVoiceClients.add(ws);
        else this.handsFreeVoiceClients.delete(ws);
        ws.send(JSON.stringify({ type: 'session.mode.ack', handsFree: Boolean(msg.handsFree) }));
        return;
      }

      if (type === 'audio.format' && typeof msg.format === 'string') {
        format = audioFormat(msg.format);
        return;
      }

      if (type === 'audio.commit' || type === 'text.utterance') {
        currentTtsAbort?.abort();
        const abortController = new AbortController();
        currentTtsAbort = abortController;

        let transcript = typeof msg.text === 'string' ? msg.text.trim() : '';
        if (!transcript && audioBuffers.length > 0) {
          const merged = Buffer.concat(audioBuffers);
          audioBuffers.length = 0;
          transcript = await this.transcribeClip(merged, format, abortController.signal);
        } else {
          audioBuffers.length = 0;
        }

        if (!transcript) {
          ws.send(JSON.stringify({ type: 'voice.error', message: '未识别到有效语音内容' }));
          return;
        }

        ws.send(JSON.stringify({ type: 'voice.transcript', text: transcript }));

        const reply = await this.processInbound({
          requestId: `voice_${crypto.randomUUID().slice(0, 8)}`,
          channel: msg.channel === 'car' ? 'car' : 'web',
          inputModality: 'audio',
          text: transcript,
          replyToTaskId: typeof msg.replyToTaskId === 'string' ? msg.replyToTaskId : null,
          handsFreeActive: this.handsFreeVoiceClients.has(ws),
        });

        ws.send(
          JSON.stringify({
            type: 'voice.reply.meta',
            intent: reply.intent,
            outputModality: reply.outputModality,
            twoLineFallbackText: reply.twoLineFallbackText,
            textReply: reply.textReply,
            spokenText: reply.spokenText,
            task: reply.task ?? null,
          }),
        );

        if (reply.outputModality === 'speak' && reply.spokenText) {
          for await (const chunk of this.voiceEngine.synthesizeStreaming(
            reply.spokenText,
            msg.channel === 'car' ? 50 : 120,
            abortController.signal,
          )) {
            if (abortController.signal.aborted || ws.readyState !== ws.OPEN) break;
            ws.send(
              JSON.stringify({
                type: 'voice.tts.chunk',
                sentenceIndex: chunk.sentenceIndex,
                sentenceText: chunk.sentenceText,
                mimeType: chunk.mimeType,
                audioBase64: chunk.audioBuffer.toString('base64'),
              }),
            );
          }
        }

        if (!abortController.signal.aborted && ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: 'voice.turn.done' }));
        }
      }
    };
    ws.on('message', (data, binary) => {
      void handleMessage(data, binary).catch(() => {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: 'voice.error', message: '语音处理失败' }));
        }
      });
    });
  }

  private async collectOnlineNodesInspection(
    queryText: string,
    serviceProbes?: LocalServiceProbeConfig[],
  ): Promise<NodeInspectResult[]> {
    const onlineMachines = this.db
      .listMachines()
      .filter((m) => m.status === 'online' && this.nodeMux.isMachineOnline(m.machineId));
    if (onlineMachines.length === 0) return [];

    const settled = await Promise.all(
      onlineMachines.map(async (m) => {
        const res = await this.nodeMux
          .sendRequest<NodeInspectResult>(
            m.machineId,
            'node.inspect',
            {
              query: queryText,
              ...(serviceProbes && serviceProbes.length > 0 ? { serviceProbes } : {}),
            },
            serviceProbes && serviceProbes.length > 0 ? 4500 : 2800,
          )
          .catch(() => null);
        if (!res) return null;
        if (m.dataCompliance) {
          return {
            ...res,
            repos: res.repos.map((r) => ({ ...r, progressDocExcerpt: null })),
          };
        }
        return res;
      }),
    );
    return settled.filter((item): item is NodeInspectResult => item !== null);
  }

  private broadcastEvent(ev: HubBroadcastEvent): void {
    this.sseBroker.publishNamedEvent(
      ev.type,
      ev,
      ev.type !== 'stream.delta' && ev.type !== 'task.activity',
    );
    const json = JSON.stringify(ev);
    for (const ws of this.eventClients) {
      if (ws.readyState === ws.OPEN) {
        ws.send(json);
      }
    }

    // Mirror client execution milestones & machine transitions into Security Audit Monitor & Proactive Engine
    if (ev.type === 'machine.updated') {
      const prevStatus = this.lastKnownMachineStatus.get(ev.machine.machineId);
      this.lastKnownMachineStatus.set(ev.machine.machineId, ev.machine.status);
      void this.proactive.onMachineUpdated(ev.machine, prevStatus).catch(() => undefined);
    }

    if (ev.type === 'milestone.created') {
      const m = ev.milestone;
      const taskForMilestone = this.db.getTask(m.taskId);
      if (taskForMilestone) {
        void this.proactive.onTaskMilestone(taskForMilestone, m).catch(() => undefined);
      }
      if (
        (m.phase === 'activity' || m.phase === 'dispatched') &&
        !/^Codex 执行 (userMessage|agentMessage|reasoning)$/i.test(m.summaryText.trim())
      ) {
        const cleanText = m.summaryText
          .replace(/Codex 执行 (userMessage|agentMessage|reasoning)[；;、,\s]*/gi, '')
          .replace(/Codex 执行 commandExecution/gi, '执行终端命令')
          .replace(/Codex 执行 fileChange/gi, '写入文件变更')
          .trim();
        if (cleanText) {
          const task = this.db.getTask(m.taskId);
          const isFileOp = /写入文件|fileChange|write_file|edit_file/i.test(m.summaryText);
          this.recordAudit({
            category: isFileOp ? 'file' : 'command',
            action: 'client.activity',
            severity: 'info',
            actor: task?.assignedAgent || 'agent',
            target: task ? `${task.title} (${m.taskId})` : m.taskId,
            summary: `${task ? `[${task.title}] ` : ''}${cleanText.slice(0, 180)}`,
            detail: { taskId: m.taskId, milestoneId: m.id, phase: m.phase },
          });
        }
      }
    }
  }

  public getSecurityConfig(): SecuritySettingsConfig {
    const saved = this.db.getSetting<Partial<SecuritySettingsConfig>>('security');
    const assistantName = this.getAssistantProfile().name;
    const envAllowed = (process.env.DVA_ALLOWED_EMAILS || '')
      .split(/[,，;\s]+/)
      .map((s) => s.trim().toLowerCase())
      .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
    const allowedEmails =
      saved?.allowedEmails && saved.allowedEmails.length > 0
        ? saved.allowedEmails
        : envAllowed.length > 0
          ? envAllowed
          : [...DEFAULT_ALLOWED_EMAILS];

    const smtpPort = Number(saved?.smtp?.port ?? process.env.DVA_SMTP_PORT ?? 465) || 465;
    const smtp: SmtpConfig = {
      host: saved?.smtp?.host ?? process.env.DVA_SMTP_HOST ?? '',
      port: smtpPort,
      secure: saved?.smtp?.secure ?? smtpPort === 465,
      user: saved?.smtp?.user ?? process.env.DVA_SMTP_USER ?? '',
      pass: saved?.smtp?.pass ?? process.env.DVA_SMTP_PASS ?? '',
      fromName: saved?.smtp?.fromName || `${assistantName} 安全中心`,
      fromEmail: saved?.smtp?.fromEmail || saved?.smtp?.user || process.env.DVA_SMTP_USER || '',
    };

    return {
      allowedEmails,
      sessionTtlDays: saved?.sessionTtlDays || DEFAULT_SESSION_TTL_DAYS,
      smtp,
      reporting: {
        recipients:
          saved?.reporting?.recipients && saved.reporting.recipients.length > 0
            ? saved.reporting.recipients
            : [...allowedEmails],
        notifyOnLogin: saved?.reporting?.notifyOnLogin ?? true,
        notifyOnTaskDone: saved?.reporting?.notifyOnTaskDone ?? true,
        notifyOnTaskFailed: saved?.reporting?.notifyOnTaskFailed ?? true,
        notifyOnHighRiskHitl: saved?.reporting?.notifyOnHighRiskHitl ?? true,
      },
    };
  }

  public recordAudit(input: {
    category: AuditCategory;
    action: string;
    severity?: AuditSeverity;
    actor: string;
    ipAddress?: string | null;
    target?: string | null;
    summary: string;
    detail?: Record<string, unknown> | null;
  }): SecurityAuditRecord {
    const audit = this.db.addAuditLog(input);
    this.sseBroker.publishNamedEvent('audit.created', { type: 'audit.created', audit }, true);
    const json = JSON.stringify({ type: 'audit.created', audit });
    for (const ws of this.eventClients) {
      if (ws.readyState === ws.OPEN) ws.send(json);
    }
    return audit;
  }

  private async sendSecurityReportEmail(input: {
    subject: string;
    badge: string;
    badgeColor: string;
    title: string;
    rows: Array<{ label: string; value: string }>;
    bodyHtml?: string;
  }): Promise<void> {
    const sec = this.getSecurityConfig();
    if (!isSmtpConfigured(sec.smtp)) return;
    const recipients = sec.reporting.recipients.filter(Boolean);
    if (recipients.length === 0) return;

    await sendSmtpMail(sec.smtp, {
      to: recipients,
      subject: input.subject,
      html: buildSecurityReportEmailHtml({
        badge: input.badge,
        badgeColor: input.badgeColor,
        title: input.title,
        rows: input.rows,
        bodyHtml: input.bodyHtml,
        hubUrl: this.options.config.server.public_base_url,
      }),
    }).catch((err) => {
      this.db.addAuditLog({
        category: 'config',
        action: 'report.email_failed',
        severity: 'warn',
        actor: 'hub-mailer',
        summary: `安全汇报邮件投递失败：${err instanceof Error ? err.message : String(err)}`,
      });
    });
  }

  private serveStaticWebAsset(
    pathname: string,
    res: http.ServerResponse,
    headOnly: boolean = false,
  ): void {
    if (!fs.existsSync(this.webDistDir)) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(headOnly ? undefined : 'D.va Hub is running. Build @dva/web to serve the Web Console.');
      return;
    }

    const safeRel =
      pathname === '/'
        ? 'index.html'
        : pathname === '/memory'
          ? 'memory.html'
          : pathname.replace(/^\/+/, '');
    const candidate = path.resolve(this.webDistDir, safeRel);
    if (!candidate.startsWith(path.resolve(this.webDistDir))) {
      this.sendJson(res, 403, { error: 'Forbidden' });
      return;
    }

    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const ext = path.extname(candidate).toLowerCase();
      const immutableAsset = ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp' || ext === '.ico';
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': immutableAsset
          ? 'public, max-age=300'
          : 'no-store, no-cache, must-revalidate',
      });
      if (headOnly) {
        res.end();
      } else {
        fs.createReadStream(candidate).pipe(res);
      }
      return;
    }

    const indexHtml = path.join(this.webDistDir, 'index.html');
    if (fs.existsSync(indexHtml)) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
      });
      if (headOnly) {
        res.end();
      } else {
        fs.createReadStream(indexHtml).pipe(res);
      }
      return;
    }

    this.sendJson(res, 404, { error: 'Web asset not found' });
  }

  private parseListen(listenStr: string): [string, number] {
    const idx = listenStr.lastIndexOf(':');
    if (idx === -1) {
      const trimmed = listenStr.trim();
      const parsed = Number(trimmed);
      return ['0.0.0.0', trimmed !== '' && Number.isFinite(parsed) ? parsed : 18800];
    }
    const host = listenStr.slice(0, idx) || '0.0.0.0';
    const portPart = listenStr.slice(idx + 1).trim();
    const parsed = Number(portPart);
    return [host, portPart !== '' && Number.isFinite(parsed) ? parsed : 18800];
  }

  private getCustomSouls(): CustomSoulProfile[] {
    const saved = this.db.getSetting<{ customSouls?: CustomSoulProfile[] }>('soul_library');
    if (!Array.isArray(saved?.customSouls)) return [];
    return saved.customSouls.filter(
      (x) =>
        x &&
        typeof x.id === 'string' &&
        typeof x.label === 'string' &&
        typeof x.markdown === 'string',
    );
  }

  private getPublicAvatarUrl(): string {
    const appearance = this.db.getSetting<{ rawAvatar?: string; updatedAt?: number }>('appearance');
    const raw =
      appearance?.rawAvatar?.trim() || this.options.config.assistant?.avatar_url?.trim() || '';
    if (!raw || raw === './dva2.jpg') {
      return './dva2.jpg';
    }
    if (raw.startsWith('data:image/')) {
      return `/api/v1/avatar?v=${appearance?.updatedAt || 1}`;
    }
    return raw;
  }

  private getPublicFaviconUrl(): string {
    const appearance = this.db.getSetting<{ rawFavicon?: string; updatedAt?: number }>('appearance');
    const raw =
      appearance?.rawFavicon?.trim() || this.options.config.assistant?.favicon_url?.trim() || '';
    if (!raw || raw === './favicon.png?v=black') {
      return './favicon.png?v=black';
    }
    if (raw.startsWith('data:image/')) {
      return `/api/v1/favicon?v=${appearance?.updatedAt || 1}`;
    }
    return raw;
  }

  public getAssistantProfile(): AssistantAppearanceProfile {
    const saved = this.db.getSetting<{
      name?: string;
      welcomeTitle?: string;
      rawAvatar?: string;
      rawFavicon?: string;
      updatedAt?: number;
    }>('appearance');
    const cfgAssistant = this.options.config.assistant;
    const name =
      (saved?.name ?? cfgAssistant?.name ?? process.env.DVA_ASSISTANT_NAME ?? 'D.va').trim() ||
      'D.va';
    const welcomeTitle =
      (
        saved?.welcomeTitle ??
        cfgAssistant?.welcome_title ??
        process.env.DVA_WELCOME_TITLE ??
        `嗨，我是 ${name}`
      ).trim() || `嗨，我是 ${name}`;
    const avatarUrl = this.getPublicAvatarUrl();
    const faviconUrl = this.getPublicFaviconUrl();
    return {
      name,
      welcomeTitle,
      avatarUrl,
      faviconUrl,
      isCustomAvatar: avatarUrl !== './dva2.jpg',
      isCustomFavicon: faviconUrl !== './favicon.png?v=black',
      updatedAt: saved?.updatedAt ?? 0,
    };
  }

  private getHubCapabilities() {
    return {
      apiVersion: '1.1',
      supportedChannels: ['web', 'h5', 'ios', 'feishu', 'car', 'cli'] as ChannelKind[],
      attachments: {
        enabled: true,
        maxFiles: null as number | null,
        unlimited: true,
        batchSize: ATTACHMENT_UPLOAD_BATCH_SIZE,
        recommendedConcurrency: ATTACHMENT_UPLOAD_CONCURRENCY,
        maxFileBytes: MAX_ATTACHMENT_BYTES,
        acceptedMimeTypes: Object.keys(ACCEPTED_IMAGE_MIME_TO_EXT),
        uploadModes: ['json', 'multipart', 'binary', 'batch-json', 'batch-multipart'],
      },
    };
  }

  private resolveClientChannel(
    req: http.IncomingMessage,
    explicitChannel?: ChannelKind | null,
  ): ChannelKind {
    if (explicitChannel && VALID_CHANNELS.has(explicitChannel)) {
      return explicitChannel;
    }
    const headerClient =
      typeof req.headers['x-dva-client'] === 'string'
        ? (req.headers['x-dva-client'].trim().toLowerCase() as ChannelKind)
        : undefined;
    if (headerClient && VALID_CHANNELS.has(headerClient)) {
      return headerClient;
    }
    const ua = String(req.headers['user-agent'] || '');
    if (/DvaIOS|DvaNative/i.test(ua)) return 'ios';
    if (/iPhone|iPad|iPod|Android|Mobile|MicroMessenger|Lark/i.test(ua)) return 'h5';
    return 'web';
  }

  private inferMimeFromFileName(fileName?: string): string | null {
    if (!fileName) return null;
    const ext = path.extname(fileName).toLowerCase();
    return MIME_TYPES[ext] || null;
  }

  private storeImageAttachment(input: {
    buffer: Buffer;
    mimeType: string;
    fileName?: string;
    width?: number | null;
    height?: number | null;
    sourceChannel?: ChannelKind | null;
    sourceDeviceId?: string | null;
  }): MessageAttachment & { storagePath: string } {
    const ext = ACCEPTED_IMAGE_MIME_TO_EXT[input.mimeType] || '.png';
    const attachmentId = `att_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const safeName = sanitizeFileName(input.fileName, ext);
    fs.mkdirSync(this.attachmentsDir, { recursive: true });
    const storagePath = path.join(this.attachmentsDir, `${attachmentId}${ext}`);
    fs.writeFileSync(storagePath, input.buffer);
    return this.db.createAttachment({
      attachmentId,
      kind: 'image',
      mimeType: input.mimeType,
      fileName: safeName,
      sizeBytes: input.buffer.length,
      width: input.width ?? null,
      height: input.height ?? null,
      storagePath,
      sourceChannel: input.sourceChannel ?? null,
      sourceDeviceId: input.sourceDeviceId ?? null,
    });
  }

  private resolveInboundAttachments(envelope: InboundEnvelope): {
    publicAttachments: MessageAttachment[];
    brainImages: Array<{
      attachmentId: string;
      fileName: string;
      mimeType: string;
      storagePath: string;
      dataUrl: string;
    }>;
    taskAttachments: TaskAttachmentPayload[];
  } {
    const records: Array<MessageAttachment & { storagePath: string }> = [];
    const seen = new Set<string>();

    const ids: string[] = [];
    if (Array.isArray(envelope.attachmentIds)) {
      ids.push(...envelope.attachmentIds);
    }
    if (Array.isArray(envelope.attachments)) {
      for (const item of envelope.attachments) {
        if (item.attachmentId) ids.push(item.attachmentId);
      }
    }

    for (const rec of this.db.getAttachmentsByIds(ids)) {
      if (!seen.has(rec.attachmentId)) {
        seen.add(rec.attachmentId);
        records.push(rec);
      }
    }

    if (Array.isArray(envelope.attachments)) {
      for (const item of envelope.attachments) {
        if (item.attachmentId && seen.has(item.attachmentId)) continue;
        let mime = normalizeImageMime(item.mimeType);
        let base64Str = (item.dataBase64 || '').trim();
        if (item.dataUrl) {
          const m = item.dataUrl.match(/^data:([^;]+);base64,([A-Za-z0-9+/=\s]+)$/);
          if (m) {
            mime = normalizeImageMime(m[1]);
            base64Str = m[2]!.replace(/\s+/g, '');
          }
        }
        if (!mime || !base64Str) continue;
        const buf = Buffer.from(base64Str, 'base64');
        if (buf.length === 0 || buf.length > MAX_ATTACHMENT_BYTES) continue;
        const saved = this.storeImageAttachment({
          buffer: buf,
          mimeType: mime,
          fileName: item.fileName,
          width: item.width ?? null,
          height: item.height ?? null,
          sourceChannel: envelope.channel,
          sourceDeviceId: envelope.sourceDeviceId ?? null,
        });
        seen.add(saved.attachmentId);
        records.push(saved);
      }
    }

    const publicAttachments: MessageAttachment[] = [];
    const brainImages: Array<{
      attachmentId: string;
      fileName: string;
      mimeType: string;
      storagePath: string;
      dataUrl: string;
    }> = [];
    const taskAttachments: TaskAttachmentPayload[] = [];
    let inlineBrainBytes = 0;
    let inlineTaskBytes = 0;

    for (const rec of records) {
      const { storagePath, ...pub } = rec;
      publicAttachments.push(pub);
      if (storagePath && fs.existsSync(storagePath)) {
        try {
          const bytes = fs.readFileSync(storagePath);
          const includeBrainInline = inlineBrainBytes + bytes.length <= MAX_INLINE_BRAIN_IMAGES_BYTES;
          const includeTaskInline =
            bytes.length <= 4 * 1024 * 1024 &&
            inlineTaskBytes + bytes.length <= MAX_INLINE_TASK_ATTACHMENTS_BYTES;
          const b64 = includeBrainInline || includeTaskInline ? bytes.toString('base64') : '';
          if (includeBrainInline) inlineBrainBytes += bytes.length;
          if (includeTaskInline) inlineTaskBytes += bytes.length;

          brainImages.push({
            attachmentId: rec.attachmentId,
            fileName: rec.fileName,
            mimeType: rec.mimeType,
            storagePath,
            dataUrl: includeBrainInline ? `data:${rec.mimeType};base64,${b64}` : '',
          });
          taskAttachments.push({
            attachmentId: rec.attachmentId,
            kind: 'image',
            mimeType: rec.mimeType,
            fileName: rec.fileName,
            sizeBytes: bytes.length,
            url: rec.url,
            ...(includeTaskInline ? { dataBase64: b64 } : {}),
          });
        } catch {
          // ignore unreadable attachment file
        }
      }
    }

    return { publicAttachments, brainImages, taskAttachments };
  }

  private async readRawBody(
    req: http.IncomingMessage,
    maxBytes: number = MAX_ATTACHMENT_BYTES,
  ): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        throw new VoiceRequestError(413, '请求体超出大小限制');
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks);
  }

  private async readJsonBody<T>(
    req: http.IncomingMessage,
    maxBytes: number = 4 * 1024 * 1024,
  ): Promise<T> {
    const raw = (await this.readRawBody(req, maxBytes)).toString('utf8').trim();
    if (!raw) return {} as T;
    try {
      return JSON.parse(raw) as T;
    } catch {
      throw new VoiceRequestError(400, 'JSON 格式错误');
    }
  }

  private sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  }
}
