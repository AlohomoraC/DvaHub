import crypto from 'node:crypto';
import {
  createDefaultProactiveSettings,
  createDefaultWatchRules,
  type HubBroadcastEvent,
  type InteractionRecord,
  type LocalServiceProbeConfig,
  type LocalServiceProbeResult,
  type MachineRecord,
  type MilestoneRecord,
  type NodeInspectResult,
  type NotificationChannelKind,
  type NotificationEventType,
  type NotificationFeedbackKind,
  type NotificationPriority,
  type NotificationRecord,
  type NotificationScope,
  type NotificationStatusItem,
  type ProactiveNotificationSettings,
  type QuietHoursConfig,
  type TaskRecord,
  type WatchRule,
  type WatchRuleSource,
} from '@dva/protocol';
import type { HubDatabase } from './db.js';
import type { BrainRuntimeSnapshot } from './brain.js';
import type { FileFirstContextEngine } from './context-memory.js';
import { isSmtpConfigured, sendSmtpMail, type SmtpConfig } from './smtp-mailer.js';
import {
  buildProactiveEmailHtml,
  buildProactiveEmailSubject,
  createDefaultNotificationChannelRegistry,
  type MailSenderFn,
  type NotificationChannelRegistry,
  type NotificationDeliveryContext,
} from './notification-channels.js';

export interface ProactiveSignalInput {
  ruleId: string;
  scope?: NotificationScope;
  source: WatchRuleSource;
  priority: NotificationPriority;
  eventType?: NotificationEventType;
  dedupeKey: string;
  title: string;
  conclusion: string;
  bodyMd?: string;
  statusItems?: NotificationStatusItem[];
  actionUrl?: string | null;
  actionLabel?: string | null;
  targetThreadId?: string | null;
  targetTaskId?: string | null;
  targetInteractionId?: string | null;
  channels?: NotificationChannelKind[];
  cooldownSec?: number;
  bypassQuietHours?: boolean;
}

export interface ProactiveSignalOutcome {
  accepted: boolean;
  reason?: string;
  notification: NotificationRecord | null;
  merged?: boolean;
  deferred?: boolean;
  emailAttempted?: boolean;
  emailDelivered?: boolean;
  emailError?: string;
}

export interface ProactiveEngineDeps {
  db: HubDatabase;
  contextEngine: FileFirstContextEngine;
  broadcast: (ev: HubBroadcastEvent) => void;
  getAssistantName: () => string;
  getPublicBaseUrl: () => string;
  getSecuritySmtp: () => { smtp: SmtpConfig; recipients: string[] };
  getBrainRuntime: () => BrainRuntimeSnapshot | null;
  inspectOnlineMachines: (probes: LocalServiceProbeConfig[]) => Promise<NodeInspectResult[]>;
  isMachineOnline: (machineId: string) => boolean;
  requiredAdminToken?: string;
  channelRegistry?: NotificationChannelRegistry;
  sendMail?: MailSenderFn;
  now?: () => number;
}

function maskSecret(secret: string): string {
  if (!secret) return '';
  if (secret.length <= 8) return '********';
  return `${secret.slice(0, 4)}****${secret.slice(-4)}`;
}

function normalizeProactiveFromName(raw: unknown, assistantName: string): string {
  const cleanAssistant = assistantName.trim() || 'D.va';
  const val = String(raw ?? '').trim();
  if (!val || val === 'D.va 主动助手' || val === `${cleanAssistant} 主动助手`) {
    return cleanAssistant;
  }
  return val;
}

export function parseClockMinutes(hhmm: string, fallbackMinutes: number): number {
  const m = String(hhmm || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallbackMinutes;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return fallbackMinutes;
  }
  return hh * 60 + mm;
}

export function getLocalClockParts(
  nowMs: number,
  timeZone: string = 'Asia/Shanghai',
): { dateKey: string; hour: number; minute: number; minutes: number } {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
  }
  const parts = formatter.formatToParts(new Date(nowMs));
  const lookup = (type: string) => parts.find((p) => p.type === type)?.value || '00';
  const year = lookup('year');
  const month = lookup('month');
  const day = lookup('day');
  const hour = Number(lookup('hour')) % 24;
  const minute = Number(lookup('minute')) % 60;
  return {
    dateKey: `${year}-${month}-${day}`,
    hour,
    minute,
    minutes: hour * 60 + minute,
  };
}

export function isWithinQuietHours(nowMs: number, quietHours: QuietHoursConfig): boolean {
  if (!quietHours.enabled) return false;
  const startMin = parseClockMinutes(quietHours.start, 23 * 60);
  const endMin = parseClockMinutes(quietHours.end, 8 * 60);
  if (startMin === endMin) return false;
  const { minutes } = getLocalClockParts(nowMs, quietHours.timezone);
  if (startMin > endMin) {
    // Overnight window, e.g. 23:00 -> 08:00
    return minutes >= startMin || minutes < endMin;
  }
  return minutes >= startMin && minutes < endMin;
}

export function computeNextQuietHoursEndMs(nowMs: number, quietHours: QuietHoursConfig): number {
  const endMin = parseClockMinutes(quietHours.end, 8 * 60);
  const { minutes } = getLocalClockParts(nowMs, quietHours.timezone);
  let deltaMinutes = endMin - minutes;
  if (deltaMinutes <= 0) {
    deltaMinutes += 24 * 60;
  }
  // Align cleanly to minute boundary
  const baseMs = Math.floor(nowMs / 60_000) * 60_000;
  return baseMs + deltaMinutes * 60_000;
}

export function extractDedupePrefix(dedupeKey: string): string {
  const parts = dedupeKey.split(':').filter(Boolean);
  if (parts.length <= 2) return dedupeKey;
  // Preserve per-driver granularity so muting one driver (e.g. claude) never mutes codex/antigravity.
  if (parts[0] === 'node_health' && parts[1] === 'driver' && parts.length >= 4) {
    return parts.slice(0, 4).join(':');
  }
  return parts.slice(0, 2).join(':');
}

export function normalizeReadCooldownSec(raw: unknown, fallback: number = 21_600): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.max(1800, Math.min(604_800, Math.round(num)));
}

export function computeEffectiveAlertCooldownMs(params: {
  baseCooldownMs: number;
  readCooldownMs: number;
  acknowledged: boolean;
  ackNotifyCount: number;
}): number {
  if (!params.acknowledged) {
    return params.baseCooldownMs;
  }
  const baseReadMs = Math.max(params.baseCooldownMs, params.readCooldownMs);
  const step = Math.max(0, Math.min(2, Math.floor(params.ackNotifyCount)));
  const maxMs = Math.max(24 * 3600 * 1000, baseReadMs);
  return Math.min(baseReadMs * Math.pow(2, step), maxMs);
}

function elevatePriority(priority: NotificationPriority): NotificationPriority {
  if (priority === 'P2') return 'P1';
  if (priority === 'P1') return 'P0';
  return 'P0';
}

function cleanEmailList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return Array.from(
    new Set(
      raw
        .map((e) => String(e).trim().toLowerCase())
        .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)),
    ),
  );
}

function normalizeClockString(raw: unknown, fallback: string): string {
  const str = String(raw || '').trim();
  const m = str.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallback;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return fallback;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export class ProactiveNotificationEngine {
  public readonly channels: NotificationChannelRegistry;
  private readonly sendMail: MailSenderFn;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;
  private evaluating = false;
  private readonly machineOfflineSince = new Map<string, number>();
  private readonly serviceEverSeenAlive = new Set<string>();
  private readonly lastNativeGoalUpdatedMs = new Map<string, number>();
  private lastDigestDateKey: string | null = null;

  constructor(private readonly deps: ProactiveEngineDeps) {
    this.channels = deps.channelRegistry ?? createDefaultNotificationChannelRegistry();
    this.sendMail = deps.sendMail ?? sendSmtpMail;
    this.now = deps.now ?? (() => Date.now());
  }

  start(intervalMs: number = 60_000): void {
    this.stop();
    this.timer = setInterval(() => {
      void this.runEvaluationCycle().catch((err) => {
        console.error('[proactive] evaluation cycle failed:', err);
      });
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  // ==========================================================================
  // Settings Persistence & Sanitization
  // ==========================================================================

  getSettings(): ProactiveNotificationSettings {
    const defaults = createDefaultProactiveSettings();
    const saved = this.deps.db.getSetting<Partial<ProactiveNotificationSettings>>(
      'proactive_notifications',
    );
    if (!saved) {
      return defaults;
    }

    const defaultRules = createDefaultWatchRules();
    const savedRules = Array.isArray(saved.rules) ? saved.rules : [];
    const savedById = new Map(savedRules.map((r) => [r.id, r]));
    const mergedRules: WatchRule[] = [];

    for (const defRule of defaultRules) {
      const override = savedById.get(defRule.id);
      if (override) {
        mergedRules.push({
          ...defRule,
          ...override,
          scope: override.scope === 'work' ? 'work' : defRule.scope,
          schedule: { ...defRule.schedule, ...(override.schedule ?? {}) },
          config: { ...defRule.config, ...(override.config ?? {}) },
        });
        savedById.delete(defRule.id);
      } else {
        mergedRules.push(defRule);
      }
    }
    for (const extraRule of savedById.values()) {
      mergedRules.push(extraRule);
    }

    const activeScopes: NotificationScope[] =
      Array.isArray(saved.activeScopes) && saved.activeScopes.length > 0
        ? saved.activeScopes.filter((s): s is NotificationScope => s === 'personal' || s === 'work')
        : ['personal'];

    const smtpSaved = saved.emailChannel?.smtp;
    const port = Number(smtpSaved?.port ?? defaults.emailChannel.smtp.port) || 465;

    return {
      enabled: saved.enabled ?? defaults.enabled,
      activeScopes: activeScopes.length > 0 ? activeScopes : ['personal'],
      quietHours: {
        enabled: saved.quietHours?.enabled ?? defaults.quietHours.enabled,
        start: normalizeClockString(saved.quietHours?.start, defaults.quietHours.start),
        end: normalizeClockString(saved.quietHours?.end, defaults.quietHours.end),
        timezone: saved.quietHours?.timezone || defaults.quietHours.timezone,
      },
      dailyDigest: {
        enabled: saved.dailyDigest?.enabled ?? defaults.dailyDigest.enabled,
        time: normalizeClockString(saved.dailyDigest?.time, defaults.dailyDigest.time),
      },
      readCooldownSec: normalizeReadCooldownSec(saved.readCooldownSec, defaults.readCooldownSec),
      emailChannel: {
        enabled: saved.emailChannel?.enabled ?? defaults.emailChannel.enabled,
        useSecuritySmtp: saved.emailChannel?.useSecuritySmtp ?? defaults.emailChannel.useSecuritySmtp,
        recipients:
          Array.isArray(saved.emailChannel?.recipients)
            ? cleanEmailList(saved.emailChannel.recipients)
            : defaults.emailChannel.recipients,
        smtp: {
          host: String(smtpSaved?.host ?? defaults.emailChannel.smtp.host).trim(),
          port,
          secure: smtpSaved?.secure ?? port === 465,
          user: String(smtpSaved?.user ?? defaults.emailChannel.smtp.user).trim(),
          pass: String(smtpSaved?.pass ?? defaults.emailChannel.smtp.pass),
          fromName: normalizeProactiveFromName(
            smtpSaved?.fromName ?? defaults.emailChannel.smtp.fromName,
            this.deps.getAssistantName(),
          ),
          fromEmail: String(
            smtpSaved?.fromEmail ?? smtpSaved?.user ?? defaults.emailChannel.smtp.fromEmail ?? '',
          ).trim(),
        },
      },
      channels: {
        ...defaults.channels,
        ...(saved.channels ?? {}),
      },
      rules: mergedRules,
      mutedDedupePrefixes: Array.isArray(saved.mutedDedupePrefixes)
        ? Array.from(new Set(saved.mutedDedupePrefixes.map((s) => String(s).trim()).filter(Boolean)))
        : [],
      elevatedDedupePrefixes: Array.isArray(saved.elevatedDedupePrefixes)
        ? Array.from(new Set(saved.elevatedDedupePrefixes.map((s) => String(s).trim()).filter(Boolean)))
        : [],
    };
  }

  resolveEffectiveSmtp(
    settings: ProactiveNotificationSettings = this.getSettings(),
    draftOverride?: { smtp?: Partial<SmtpConfig>; recipients?: string[]; useSecuritySmtp?: boolean },
  ): { smtp: SmtpConfig; recipients: string[]; source: 'dedicated' | 'security' | 'env' | 'none' } {
    const assistantName = this.deps.getAssistantName();
    const sec = this.deps.getSecuritySmtp();

    const useSec = draftOverride?.useSecuritySmtp ?? settings.emailChannel.useSecuritySmtp;
    const rawPass =
      draftOverride?.smtp?.pass && draftOverride.smtp.pass !== '__KEEP__'
        ? String(draftOverride.smtp.pass).trim()
        : '';

    const dedicatedPort =
      Number(draftOverride?.smtp?.port ?? settings.emailChannel.smtp.port) || 465;
    const dedicated: SmtpConfig = {
      host: String(draftOverride?.smtp?.host ?? settings.emailChannel.smtp.host).trim(),
      port: dedicatedPort,
      secure: draftOverride?.smtp?.secure ?? dedicatedPort === 465,
      user: String(draftOverride?.smtp?.user ?? settings.emailChannel.smtp.user).trim(),
      pass: rawPass || settings.emailChannel.smtp.pass,
      fromName: normalizeProactiveFromName(
        draftOverride?.smtp?.fromName ?? settings.emailChannel.smtp.fromName,
        assistantName,
      ),
      fromEmail: String(
        draftOverride?.smtp?.fromEmail ??
          draftOverride?.smtp?.user ??
          settings.emailChannel.smtp.fromEmail ??
          settings.emailChannel.smtp.user,
      ).trim(),
    };

    const explicitRecipients =
      draftOverride?.recipients !== undefined
        ? cleanEmailList(draftOverride.recipients)
        : settings.emailChannel.recipients;
    const fallbackRecipients =
      explicitRecipients.length > 0
        ? explicitRecipients
        : sec.recipients.length > 0
          ? sec.recipients
          : dedicated.user
            ? [dedicated.user]
            : sec.smtp.user
              ? [sec.smtp.user]
              : [];

    const resolvedFromName = normalizeProactiveFromName(dedicated.fromName, assistantName);
    const dedicatedReady = isSmtpConfigured(dedicated);
    const securityReady = isSmtpConfigured(sec.smtp);

    if (dedicatedReady && (!useSec || Boolean(draftOverride?.smtp?.host))) {
      return { smtp: dedicated, recipients: fallbackRecipients, source: 'dedicated' };
    }
    if (useSec && securityReady) {
      return {
        smtp: {
          ...sec.smtp,
          fromName: resolvedFromName,
        },
        recipients: fallbackRecipients,
        source: 'security',
      };
    }
    if (dedicatedReady) {
      return { smtp: dedicated, recipients: fallbackRecipients, source: 'dedicated' };
    }
    if (securityReady) {
      return {
        smtp: {
          ...sec.smtp,
          fromName: resolvedFromName,
        },
        recipients: fallbackRecipients,
        source: 'security',
      };
    }
    return { smtp: dedicated, recipients: fallbackRecipients, source: 'none' };
  }

  getSanitizedSettings() {
    const settings = this.getSettings();
    const effective = this.resolveEffectiveSmtp(settings);
    const sec = this.deps.getSecuritySmtp();
    return {
      ...settings,
      emailChannel: {
        ...settings.emailChannel,
        smtp: {
          host: settings.emailChannel.smtp.host,
          port: settings.emailChannel.smtp.port,
          secure: settings.emailChannel.smtp.secure,
          user: settings.emailChannel.smtp.user,
          fromName: normalizeProactiveFromName(
            settings.emailChannel.smtp.fromName,
            this.deps.getAssistantName(),
          ),
          fromEmail: settings.emailChannel.smtp.fromEmail || settings.emailChannel.smtp.user,
          hasPass: Boolean(settings.emailChannel.smtp.pass),
          maskedPass: maskSecret(settings.emailChannel.smtp.pass),
        },
        securitySmtpAvailable: isSmtpConfigured(sec.smtp),
        effectiveSmtpReady: isSmtpConfigured(effective.smtp) && effective.recipients.length > 0,
        effectiveSmtpSource: effective.source,
        effectiveRecipients: effective.recipients,
      },
      registeredChannels: this.channels.list().map((c) => ({
        kind: c.kind,
        label: c.label,
      })),
    };
  }

  updateSettings(patch: {
    enabled?: boolean;
    activeScopes?: NotificationScope[];
    quietHours?: Partial<QuietHoursConfig>;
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
  }): ProactiveNotificationSettings {
    const current = this.getSettings();

    const rawPass = patch.emailChannel?.smtp?.pass;
    const trimmedPass =
      rawPass === undefined || rawPass === '__KEEP__' || rawPass === ''
        ? ''
        : String(rawPass).trim();

    if (
      trimmedPass &&
      this.deps.requiredAdminToken &&
      trimmedPass === this.deps.requiredAdminToken
    ) {
      throw new Error(
        '检测到 SMTP 授权码与 D.va 引导口令相同，疑似被浏览器自动填充覆盖；如需保留原授权码请留空',
      );
    }

    const nextPort =
      Number(patch.emailChannel?.smtp?.port ?? current.emailChannel.smtp.port) || 465;
    const nextSmtp: SmtpConfig = {
      host: String(patch.emailChannel?.smtp?.host ?? current.emailChannel.smtp.host).trim(),
      port: nextPort,
      secure:
        patch.emailChannel?.smtp?.secure !== undefined
          ? Boolean(patch.emailChannel.smtp.secure)
          : nextPort === 465,
      user: String(patch.emailChannel?.smtp?.user ?? current.emailChannel.smtp.user).trim(),
      pass: trimmedPass || current.emailChannel.smtp.pass,
      fromName: normalizeProactiveFromName(
        patch.emailChannel?.smtp?.fromName ?? current.emailChannel.smtp.fromName,
        this.deps.getAssistantName(),
      ),
      fromEmail: String(
        patch.emailChannel?.smtp?.fromEmail ??
          patch.emailChannel?.smtp?.user ??
          current.emailChannel.smtp.fromEmail ??
          current.emailChannel.smtp.user,
      ).trim(),
    };

    const nextDailyTime = normalizeClockString(
      patch.dailyDigest?.time,
      current.dailyDigest.time,
    );
    const nextDailyEnabled =
      patch.dailyDigest?.enabled ?? current.dailyDigest.enabled;

    let nextRules = current.rules.map((r) => ({ ...r, schedule: { ...r.schedule }, config: { ...r.config } }));
    if (Array.isArray(patch.rules)) {
      const ruleMap = new Map(nextRules.map((r) => [r.id, r]));
      for (const incoming of patch.rules) {
        if (!incoming?.id) continue;
        const existing = ruleMap.get(incoming.id);
        if (existing) {
          ruleMap.set(incoming.id, {
            ...existing,
            enabled: incoming.enabled !== undefined ? Boolean(incoming.enabled) : existing.enabled,
            defaultPriority:
              incoming.defaultPriority === 'P0' ||
              incoming.defaultPriority === 'P1' ||
              incoming.defaultPriority === 'P2'
                ? incoming.defaultPriority
                : existing.defaultPriority,
            cooldownSec:
              typeof incoming.cooldownSec === 'number' && incoming.cooldownSec >= 60
                ? Math.min(86_400, Math.round(incoming.cooldownSec))
                : existing.cooldownSec,
            channels: Array.isArray(incoming.channels) && incoming.channels.length > 0
              ? incoming.channels
              : existing.channels,
            schedule: { ...existing.schedule, ...(incoming.schedule ?? {}) },
            config: { ...existing.config, ...(incoming.config ?? {}) },
          });
        }
      }
      nextRules = Array.from(ruleMap.values());
    }

    // Keep daily_digest rule synchronized with top-level dailyDigest settings
    nextRules = nextRules.map((rule) =>
      rule.source === 'daily_digest' && rule.scope === 'personal'
        ? {
            ...rule,
            enabled: patch.dailyDigest?.enabled !== undefined ? nextDailyEnabled : rule.enabled,
            schedule: { ...rule.schedule, cronTime: nextDailyTime },
            config: { ...rule.config, time: nextDailyTime },
          }
        : rule,
    );

    const nextActiveScopes: NotificationScope[] =
      Array.isArray(patch.activeScopes) && patch.activeScopes.length > 0
        ? Array.from(
            new Set(
              patch.activeScopes.filter((s): s is NotificationScope => s === 'personal' || s === 'work'),
            ),
          )
        : current.activeScopes;

    const updated: ProactiveNotificationSettings = {
      enabled: patch.enabled ?? current.enabled,
      activeScopes: nextActiveScopes.length > 0 ? nextActiveScopes : ['personal'],
      quietHours: {
        enabled: patch.quietHours?.enabled ?? current.quietHours.enabled,
        start: normalizeClockString(patch.quietHours?.start, current.quietHours.start),
        end: normalizeClockString(patch.quietHours?.end, current.quietHours.end),
        timezone: String(patch.quietHours?.timezone || current.quietHours.timezone || 'Asia/Shanghai'),
      },
      dailyDigest: {
        enabled: nextDailyEnabled,
        time: nextDailyTime,
      },
      readCooldownSec:
        patch.readCooldownSec !== undefined
          ? normalizeReadCooldownSec(patch.readCooldownSec, current.readCooldownSec)
          : current.readCooldownSec,
      emailChannel: {
        enabled: patch.emailChannel?.enabled ?? current.emailChannel.enabled,
        useSecuritySmtp:
          patch.emailChannel?.useSecuritySmtp ?? current.emailChannel.useSecuritySmtp,
        recipients:
          patch.emailChannel?.recipients !== undefined
            ? cleanEmailList(patch.emailChannel.recipients)
            : current.emailChannel.recipients,
        smtp: nextSmtp,
      },
      channels: {
        ...current.channels,
        in_app: { enabled: true },
        email: { enabled: patch.emailChannel?.enabled ?? current.emailChannel.enabled },
      },
      rules: nextRules,
      mutedDedupePrefixes:
        patch.mutedDedupePrefixes !== undefined
          ? Array.from(new Set(patch.mutedDedupePrefixes.map((s) => String(s).trim()).filter(Boolean)))
          : current.mutedDedupePrefixes,
      elevatedDedupePrefixes:
        patch.elevatedDedupePrefixes !== undefined
          ? Array.from(new Set(patch.elevatedDedupePrefixes.map((s) => String(s).trim()).filter(Boolean)))
          : current.elevatedDedupePrefixes,
    };

    this.deps.db.setSetting('proactive_notifications', updated);
    this.deps.broadcast({ type: 'config.updated' });
    return updated;
  }

  markNotificationRead(notificationId: string): NotificationRecord | null {
    return this.deps.db.markNotificationRead(notificationId, this.now());
  }

  markAllNotificationsRead(scope?: NotificationScope): number {
    return this.deps.db.markAllNotificationsRead(scope, this.now());
  }

  // ==========================================================================
  // Core Anti-Disturb Gating & Multi-Channel Dispatch
  // ==========================================================================

  private buildDeliveryContext(
    settings: ProactiveNotificationSettings,
    unreadCount: number,
  ): NotificationDeliveryContext {
    return {
      settings,
      assistantName: this.deps.getAssistantName(),
      publicBaseUrl: this.deps.getPublicBaseUrl(),
      unreadCount,
      resolveEffectiveSmtp: () => this.resolveEffectiveSmtp(settings),
      broadcast: this.deps.broadcast,
      sendMail: this.sendMail,
    };
  }

  async emitSignal(input: ProactiveSignalInput): Promise<ProactiveSignalOutcome> {
    const settings = this.getSettings();
    const nowMs = this.now();
    const eventType: NotificationEventType = input.eventType ?? 'alert';

    if (!settings.enabled && eventType !== 'test') {
      return { accepted: false, reason: 'notifications_disabled', notification: null };
    }

    const rule = settings.rules.find((r) => r.id === input.ruleId);
    const scope: NotificationScope = input.scope ?? rule?.scope ?? 'personal';
    if (eventType !== 'test' && !settings.activeScopes.includes(scope)) {
      return { accepted: false, reason: 'scope_inactive', notification: null };
    }
    if (rule && !rule.enabled && eventType !== 'test' && eventType !== 'recovery') {
      return { accepted: false, reason: 'rule_disabled', notification: null };
    }

    // Apply user feedback memory preferences (`mute_similar` / `raise_priority`)
    const dedupePrefix = extractDedupePrefix(input.dedupeKey);
    const isMuted =
      eventType !== 'test' &&
      eventType !== 'digest' &&
      settings.mutedDedupePrefixes.some(
        (prefix) => input.dedupeKey === prefix || input.dedupeKey.startsWith(`${prefix}:`) || dedupePrefix === prefix,
      );
    if (isMuted) {
      return { accepted: false, reason: 'muted_by_feedback', notification: null };
    }

    const isElevated = settings.elevatedDedupePrefixes.some(
      (prefix) => input.dedupeKey === prefix || input.dedupeKey.startsWith(`${prefix}:`) || dedupePrefix === prefix,
    );
    const priority: NotificationPriority = isElevated ? elevatePriority(input.priority) : input.priority;

    const cooldownSec = input.cooldownSec ?? rule?.cooldownSec ?? 1800;
    const cooldownMs = Math.max(60, cooldownSec) * 1000;
    const readCooldownSec = normalizeReadCooldownSec(settings.readCooldownSec, 21_600);
    const readCooldownMs = readCooldownSec * 1000;
    const targetChannels: NotificationChannelKind[] =
      input.channels ?? rule?.channels ?? ['in_app', 'email'];
    const quietNow = isWithinQuietHours(nowMs, settings.quietHours);

    // ------------------------------------------------------------------------
    // P2: Routine Checks — never pop external email/alert; store for digest/history
    // ------------------------------------------------------------------------
    if (priority === 'P2' && eventType !== 'digest' && eventType !== 'test') {
      const existingRecent = this.deps.db.findRecentNotificationByDedupeKey(
        input.dedupeKey,
        nowMs - cooldownMs,
      );
      if (existingRecent) {
        const updated = this.deps.db.updateNotification(existingRecent.notificationId, {
          conclusion: input.conclusion,
          bodyMd: input.bodyMd ?? existingRecent.bodyMd,
          statusItems: input.statusItems ?? existingRecent.statusItems,
          mergedCount: existingRecent.mergedCount + 1,
          updatedAt: nowMs,
        })!;
        return { accepted: true, merged: true, notification: updated };
      }

      const created = this.deps.db.createNotification({
        ruleId: input.ruleId,
        scope,
        source: input.source,
        priority: 'P2',
        eventType,
        dedupeKey: input.dedupeKey,
        title: input.title,
        conclusion: input.conclusion,
        bodyMd: input.bodyMd ?? '',
        statusItems: input.statusItems ?? [],
        actionUrl: input.actionUrl ?? null,
        actionLabel: input.actionLabel ?? null,
        targetThreadId: input.targetThreadId ?? null,
        targetTaskId: input.targetTaskId ?? null,
        targetInteractionId: input.targetInteractionId ?? null,
        deliveredChannels: ['in_app'],
        deliveryState: 'digest_only',
        status: 'read',
        createdAt: nowMs,
      });
      return { accepted: true, notification: created };
    }

    // ------------------------------------------------------------------------
    // P0 / P1 Ongoing Alerts — unread uses base cooldown (P0 penetrates quiet hours);
    // once read/acknowledged, switches to extended exponential backoff (readCooldownSec
    // -> 2x -> 4x, capped at 24h) and respects quiet hours until recovery resets state.
    // ------------------------------------------------------------------------
    if ((priority === 'P0' || priority === 'P1') && eventType === 'alert') {
      const alertState = this.deps.db.getNotificationAlertState(input.dedupeKey);
      const prevNotif = alertState?.lastNotificationId
        ? this.deps.db.getNotification(alertState.lastNotificationId)
        : this.deps.db.findLatestNotificationByDedupeKey(input.dedupeKey);

      let derivedAckAt: number | null = null;
      let isAcknowledged = false;
      if (alertState?.active) {
        derivedAckAt =
          alertState.acknowledgedAt ??
          (prevNotif && (prevNotif.status === 'read' || prevNotif.readAt !== null)
            ? prevNotif.readAt ?? prevNotif.updatedAt
            : null);
        isAcknowledged = derivedAckAt !== null;

        const effectiveCooldownMs = computeEffectiveAlertCooldownMs({
          baseCooldownMs: cooldownMs,
          readCooldownMs,
          acknowledged: isAcknowledged,
          ackNotifyCount: alertState.ackNotifyCount,
        });
        const lastTouchMs = isAcknowledged
          ? Math.max(alertState.lastNotifiedAt, derivedAckAt!)
          : alertState.lastNotifiedAt;

        if (nowMs - lastTouchMs < effectiveCooldownMs) {
          this.deps.db.upsertNotificationAlertState({
            ...alertState,
            suppressedCount: alertState.suppressedCount + 1,
            lastSummary: input.conclusion,
            acknowledgedAt: derivedAckAt,
            updatedAt: nowMs,
          });
          if (prevNotif) {
            this.deps.db.updateNotification(prevNotif.notificationId, {
              mergedCount: prevNotif.mergedCount + 1,
              updatedAt: isAcknowledged ? prevNotif.updatedAt : nowMs,
            });
          }
          return {
            accepted: false,
            reason: isAcknowledged
              ? 'read_cooldown_active'
              : priority === 'P0'
                ? 'p0_cooldown_active'
                : 'p1_cooldown_active',
            notification: prevNotif ? this.deps.db.getNotification(prevNotif.notificationId) : null,
            merged: true,
          };
        }

        // Already-read ongoing alerts must not wake the user during quiet hours.
        if (isAcknowledged && quietNow && !input.bypassQuietHours) {
          this.deps.db.upsertNotificationAlertState({
            ...alertState,
            suppressedCount: alertState.suppressedCount + 1,
            lastSummary: input.conclusion,
            acknowledgedAt: derivedAckAt,
            updatedAt: nowMs,
          });
          return {
            accepted: false,
            reason: 'read_quiet_hours_suppressed',
            notification: prevNotif,
            merged: true,
          };
        }
      }

      const nextAckAt = alertState?.active ? derivedAckAt : null;
      const nextAckNotifyCount = alertState?.active && isAcknowledged ? alertState.ackNotifyCount + 1 : 0;

      // Unread P1 alert during quiet hours defers external channels until quiet hours end
      if (priority === 'P1' && quietNow && !input.bypassQuietHours) {
        const deferredUntil = computeNextQuietHoursEndMs(nowMs, settings.quietHours);
        const deferredNotif = this.deps.db.createNotification({
          ruleId: input.ruleId,
          scope,
          source: input.source,
          priority: 'P1',
          eventType: 'alert',
          dedupeKey: input.dedupeKey,
          title: input.title,
          conclusion: input.conclusion,
          bodyMd: input.bodyMd ?? '',
          statusItems: input.statusItems ?? [],
          actionUrl: input.actionUrl ?? null,
          actionLabel: input.actionLabel ?? `打开 ${this.deps.getAssistantName()} 查看`,
          targetThreadId: input.targetThreadId ?? null,
          targetTaskId: input.targetTaskId ?? null,
          targetInteractionId: input.targetInteractionId ?? null,
          deliveredChannels: ['in_app'],
          deliveryState: 'deferred_quiet',
          deferredUntil,
          createdAt: nowMs,
        });
        this.deps.db.upsertNotificationAlertState({
          dedupeKey: input.dedupeKey,
          ruleId: input.ruleId,
          scope,
          priority: 'P1',
          active: true,
          lastNotifiedAt: nowMs,
          lastNotificationId: deferredNotif.notificationId,
          suppressedCount: 0,
          lastSummary: input.conclusion,
          acknowledgedAt: nextAckAt,
          ackNotifyCount: nextAckNotifyCount,
          updatedAt: nowMs,
        });
        const unreadCount = this.deps.db.getUnreadNotificationCounts().unreadCount;
        const inApp = this.channels.get('in_app');
        if (inApp) {
          await inApp.deliver(deferredNotif, this.buildDeliveryContext(settings, unreadCount));
        }
        return { accepted: true, deferred: true, notification: deferredNotif };
      }

      const created = this.deps.db.createNotification({
        ruleId: input.ruleId,
        scope,
        source: input.source,
        priority,
        eventType: 'alert',
        dedupeKey: input.dedupeKey,
        title: input.title,
        conclusion: input.conclusion,
        bodyMd: input.bodyMd ?? '',
        statusItems: input.statusItems ?? [],
        actionUrl: input.actionUrl ?? null,
        actionLabel: input.actionLabel ?? `打开 ${this.deps.getAssistantName()} 处理`,
        targetThreadId: input.targetThreadId ?? null,
        targetTaskId: input.targetTaskId ?? null,
        targetInteractionId: input.targetInteractionId ?? null,
        deliveredChannels: [],
        deliveryState: 'delivered',
        createdAt: nowMs,
      });

      this.deps.db.upsertNotificationAlertState({
        dedupeKey: input.dedupeKey,
        ruleId: input.ruleId,
        scope,
        priority,
        active: true,
        lastNotifiedAt: nowMs,
        lastNotificationId: created.notificationId,
        suppressedCount: 0,
        lastSummary: input.conclusion,
        acknowledgedAt: nextAckAt,
        ackNotifyCount: nextAckNotifyCount,
        updatedAt: nowMs,
      });

      return this.deliverToChannels(created, targetChannels, settings, false);
    }

    // ------------------------------------------------------------------------
    // P1: Important Progress — 30m cooldown coalescing, post-read throttle & Quiet Hours deferral
    // ------------------------------------------------------------------------
    if (priority === 'P1' && eventType !== 'recovery' && eventType !== 'digest' && eventType !== 'test') {
      const lookbackMs = Math.max(cooldownMs, readCooldownMs);
      const existingRecent = this.deps.db.findRecentNotificationByDedupeKey(
        input.dedupeKey,
        nowMs - lookbackMs,
      );
      if (existingRecent && existingRecent.eventType === eventType) {
        const alreadyRead = existingRecent.status === 'read' || existingRecent.readAt !== null;
        if (alreadyRead) {
          const anchorMs = Math.max(existingRecent.readAt ?? 0, existingRecent.updatedAt);
          if (nowMs - anchorMs < readCooldownMs) {
            const merged = this.deps.db.updateNotification(existingRecent.notificationId, {
              title: input.title,
              conclusion: input.conclusion,
              bodyMd: input.bodyMd ?? existingRecent.bodyMd,
              statusItems: input.statusItems ?? existingRecent.statusItems,
              mergedCount: existingRecent.mergedCount + 1,
              status: existingRecent.status,
              readAt: existingRecent.readAt,
              updatedAt: existingRecent.updatedAt,
            })!;
            return { accepted: false, reason: 'read_cooldown_active', merged: true, notification: merged };
          }
        } else if (nowMs - existingRecent.createdAt < cooldownMs) {
          const merged = this.deps.db.updateNotification(existingRecent.notificationId, {
            title: input.title,
            conclusion: input.conclusion,
            bodyMd: input.bodyMd ?? existingRecent.bodyMd,
            statusItems: input.statusItems ?? existingRecent.statusItems,
            mergedCount: existingRecent.mergedCount + 1,
            status: 'unread',
            readAt: null,
            updatedAt: nowMs,
          })!;
          const unreadCount = this.deps.db.getUnreadNotificationCounts().unreadCount;
          const inApp = this.channels.get('in_app');
          if (inApp) {
            await inApp.deliver(merged, this.buildDeliveryContext(settings, unreadCount), {
              isUpdate: true,
            });
          }
          return { accepted: true, merged: true, notification: merged };
        }
      }

      if (quietNow && !input.bypassQuietHours) {
        const deferredUntil = computeNextQuietHoursEndMs(nowMs, settings.quietHours);
        const deferredNotif = this.deps.db.createNotification({
          ruleId: input.ruleId,
          scope,
          source: input.source,
          priority: 'P1',
          eventType,
          dedupeKey: input.dedupeKey,
          title: input.title,
          conclusion: input.conclusion,
          bodyMd: input.bodyMd ?? '',
          statusItems: input.statusItems ?? [],
          actionUrl: input.actionUrl ?? null,
          actionLabel: input.actionLabel ?? `打开 ${this.deps.getAssistantName()} 查看`,
          targetThreadId: input.targetThreadId ?? null,
          targetTaskId: input.targetTaskId ?? null,
          targetInteractionId: input.targetInteractionId ?? null,
          deliveredChannels: ['in_app'],
          deliveryState: 'deferred_quiet',
          deferredUntil,
          createdAt: nowMs,
        });
        const unreadCount = this.deps.db.getUnreadNotificationCounts().unreadCount;
        const inApp = this.channels.get('in_app');
        if (inApp) {
          await inApp.deliver(deferredNotif, this.buildDeliveryContext(settings, unreadCount));
        }
        return { accepted: true, deferred: true, notification: deferredNotif };
      }
    }

    // Immediate delivery path (P1 outside quiet hours, recovery, digest, test)
    const created = this.deps.db.createNotification({
      ruleId: input.ruleId,
      scope,
      source: input.source,
      priority,
      eventType,
      dedupeKey: input.dedupeKey,
      title: input.title,
      conclusion: input.conclusion,
      bodyMd: input.bodyMd ?? '',
      statusItems: input.statusItems ?? [],
      actionUrl: input.actionUrl ?? null,
      actionLabel: input.actionLabel ?? `打开 ${this.deps.getAssistantName()} 处理`,
      targetThreadId: input.targetThreadId ?? null,
      targetTaskId: input.targetTaskId ?? null,
      targetInteractionId: input.targetInteractionId ?? null,
      deliveredChannels: [],
      deliveryState: 'delivered',
      createdAt: nowMs,
    });

    return this.deliverToChannels(created, targetChannels, settings, false);
  }

  private async deliverToChannels(
    notification: NotificationRecord,
    targetChannels: NotificationChannelKind[],
    settings: ProactiveNotificationSettings,
    isUpdate: boolean,
  ): Promise<ProactiveSignalOutcome> {
    const delivered = new Set<NotificationChannelKind>(notification.deliveredChannels);
    const unreadCount = this.deps.db.getUnreadNotificationCounts().unreadCount;
    const ctx = this.buildDeliveryContext(settings, unreadCount);

    let emailAttempted = false;
    let emailDelivered = false;
    let emailError: string | undefined;

    for (const kind of targetChannels) {
      const channel = this.channels.get(kind);
      if (!channel) continue;
      if (kind === 'email') {
        emailAttempted = true;
      }
      const res = await channel.deliver(notification, ctx, { isUpdate });
      if (res.ok) {
        delivered.add(kind);
        if (kind === 'email') emailDelivered = true;
      } else if (kind === 'email' && res.error) {
        emailError = res.error;
      }
    }

    const updated =
      this.deps.db.updateNotification(notification.notificationId, {
        deliveredChannels: Array.from(delivered),
        updatedAt: this.now(),
      }) ?? notification;

    return {
      accepted: true,
      notification: updated,
      emailAttempted,
      emailDelivered,
      emailError,
    };
  }

  async resolveSignal(
    dedupeKey: string,
    recovery: {
      title: string;
      conclusion: string;
      bodyMd?: string;
      statusItems?: NotificationStatusItem[];
      actionUrl?: string | null;
      actionLabel?: string | null;
      targetThreadId?: string | null;
      targetTaskId?: string | null;
      source?: WatchRuleSource;
    },
  ): Promise<ProactiveSignalOutcome> {
    const state = this.deps.db.getNotificationAlertState(dedupeKey);
    if (!state || !state.active) {
      return { accepted: false, reason: 'not_active', notification: null };
    }
    const nowMs = this.now();
    this.deps.db.upsertNotificationAlertState({
      ...state,
      active: false,
      suppressedCount: 0,
      lastSummary: recovery.conclusion,
      acknowledgedAt: null,
      ackNotifyCount: 0,
      updatedAt: nowMs,
    });

    const rule = this.getSettings().rules.find((r) => r.id === state.ruleId);
    return this.emitSignal({
      ruleId: state.ruleId,
      scope: state.scope,
      source: recovery.source ?? rule?.source ?? 'custom',
      priority: state.priority === 'P0' ? 'P1' : 'P1',
      eventType: 'recovery',
      dedupeKey: `${dedupeKey}:recovered:${Math.floor(nowMs / 1000)}`,
      title: recovery.title,
      conclusion: recovery.conclusion,
      bodyMd: recovery.bodyMd,
      statusItems: recovery.statusItems,
      actionUrl: recovery.actionUrl,
      actionLabel: recovery.actionLabel ?? `打开 ${this.deps.getAssistantName()} 查看`,
      targetThreadId: recovery.targetThreadId,
      targetTaskId: recovery.targetTaskId,
      bypassQuietHours: state.priority === 'P0',
    });
  }

  async flushDeferredNotifications(): Promise<number> {
    const settings = this.getSettings();
    const nowMs = this.now();
    if (isWithinQuietHours(nowMs, settings.quietHours)) {
      return 0;
    }

    const due = this.deps.db.listDueDeferredNotifications(nowMs);
    let flushed = 0;
    for (const notif of due) {
      // Skip external push if the user already read the deferred notification in-app.
      if (notif.status === 'read' || notif.readAt !== null) {
        this.deps.db.updateNotification(notif.notificationId, {
          deliveryState: 'delivered',
          deferredUntil: null,
          updatedAt: notif.updatedAt,
        });
        continue;
      }
      const rule = settings.rules.find((r) => r.id === notif.ruleId);
      const extChannels = (rule?.channels ?? ['in_app', 'email']).filter((c) => c !== 'in_app');
      const delivered = new Set<NotificationChannelKind>(notif.deliveredChannels);
      const unreadCount = this.deps.db.getUnreadNotificationCounts().unreadCount;
      const ctx = this.buildDeliveryContext(settings, unreadCount);
      for (const chKind of extChannels) {
        const ch = this.channels.get(chKind);
        if (!ch) continue;
        const res = await ch.deliver(notif, ctx);
        if (res.ok) delivered.add(chKind);
      }
      const updated = this.deps.db.updateNotification(notif.notificationId, {
        deliveredChannels: Array.from(delivered),
        deliveryState: 'delivered',
        deferredUntil: null,
        updatedAt: nowMs,
      });
      if (updated) {
        this.deps.broadcast({
          type: 'notification.updated',
          notification: updated,
          unreadCount,
        });
      }
      flushed++;
    }
    return flushed;
  }

  // ==========================================================================
  // Event-Driven Signal Hooks (Tasks, HITL, Machines)
  // ==========================================================================

  private isPersonalMachine(machineId: string): boolean {
    const machine = this.deps.db.getMachine(machineId);
    const label = `${machineId} ${machine?.displayName || ''}`.toLowerCase();
    // Reserve explicit "pro" / "corp" / "company" machines for `work` scope when multiple devices exist
    const allMachines = this.deps.db.listMachines();
    if (allMachines.length > 1 && /\b(pro|corp|company|work)\b/.test(label) && !/\bair\b/.test(label)) {
      return false;
    }
    return true;
  }

  private taskActionLink(task: TaskRecord): { actionUrl: string; targetThreadId: string | null } {
    if (task.originConversationId) {
      return {
        actionUrl: `/?thread=${encodeURIComponent(task.originConversationId)}&task=${encodeURIComponent(task.taskId)}`,
        targetThreadId: task.originConversationId,
      };
    }
    return {
      actionUrl: `/?task=${encodeURIComponent(task.taskId)}`,
      targetThreadId: task.taskId,
    };
  }

  async onTaskMilestone(task: TaskRecord, milestone: MilestoneRecord): Promise<void> {
    const settings = this.getSettings();
    const rule = settings.rules.find((r) => r.id === 'personal_long_task');
    if (!rule || !rule.enabled) return;

    const project = this.deps.db.getProject(task.projectId);
    if (project && !this.isPersonalMachine(project.machineId)) return;

    // Clear any active stall alert as soon as the task makes progress
    await this.resolveSignal(`long_task:stall:${task.taskId}`, {
      title: `任务已恢复推进：${task.title}`,
      conclusion: `任务「${task.title}」已产生新进度：${milestone.summaryText.slice(0, 80)}`,
      statusItems: [
        { label: '任务', value: task.title },
        { label: '最新进展', value: milestone.summaryText.slice(0, 120) },
      ],
      ...this.taskActionLink(task),
      targetTaskId: task.taskId,
      source: 'long_task',
    });

    if (milestone.phase === 'plan_updated' && rule.config.notifyMilestones !== false) {
      const doneSteps = (milestone.checklist ?? []).filter((c) => c.status === 'done').length;
      const totalSteps = (milestone.checklist ?? []).length;
      const stepNote = totalSteps > 0 ? `（已完成 ${doneSteps}/${totalSteps} 步）` : '';
      await this.emitSignal({
        ruleId: rule.id,
        scope: rule.scope,
        source: 'long_task',
        priority: 'P1',
        eventType: 'progress',
        dedupeKey: `long_task:milestone:${task.taskId}`,
        title: `阶段里程碑：${task.title}`,
        conclusion: `${milestone.summaryText.slice(0, 100)}${stepNote}`,
        statusItems: [
          { label: '任务', value: task.title },
          { label: '项目', value: project?.name || task.projectId },
          { label: '执行 Agent', value: task.assignedAgent || project?.defaultAgent || 'codex' },
        ],
        ...this.taskActionLink(task),
        actionLabel: `打开 ${this.deps.getAssistantName()} 查看进展`,
        targetTaskId: task.taskId,
      });
    }
  }

  async onTaskCompleted(task: TaskRecord): Promise<void> {
    const settings = this.getSettings();
    const rule = settings.rules.find((r) => r.id === 'personal_long_task');
    if (!rule || !rule.enabled) return;

    const project = this.deps.db.getProject(task.projectId);
    if (project && !this.isPersonalMachine(project.machineId)) return;

    const link = this.taskActionLink(task);

    if (task.status === 'failed') {
      if (rule.config.notifyFailure === false) return;
      await this.emitSignal({
        ruleId: rule.id,
        scope: rule.scope,
        source: 'long_task',
        priority: 'P0',
        eventType: 'alert',
        dedupeKey: `long_task:failed:${task.taskId}`,
        title: `任务异常中断：${task.title}`,
        conclusion: task.voiceBrief || `任务「${task.title}」执行失败，需要介入排查。`,
        bodyMd: (task.finalSummaryMd || '').slice(0, 500),
        statusItems: [
          { label: '任务', value: task.title },
          { label: '项目', value: project?.name || task.projectId },
          { label: '执行 Agent', value: task.assignedAgent || project?.defaultAgent || 'codex' },
          { label: '状态', value: '执行失败' },
        ],
        ...link,
        actionLabel: `打开 ${this.deps.getAssistantName()} 排查`,
        targetTaskId: task.taskId,
      });
      return;
    }

    if (task.status === 'done') {
      await this.resolveSignal(`long_task:stall:${task.taskId}`, {
        title: `任务已完成：${task.title}`,
        conclusion: task.voiceBrief || `任务「${task.title}」已顺利完成。`,
        ...link,
        targetTaskId: task.taskId,
        source: 'long_task',
      });
      await this.resolveSignal(`long_task:failed:${task.taskId}`, {
        title: `任务已恢复完成：${task.title}`,
        conclusion: task.voiceBrief || `任务「${task.title}」重新执行成功。`,
        ...link,
        targetTaskId: task.taskId,
        source: 'long_task',
      });

      if (rule.config.notifyMilestones !== false) {
        const filesCount = task.diffStat?.filesChanged ?? 0;
        await this.emitSignal({
          ruleId: rule.id,
          scope: rule.scope,
          source: 'long_task',
          priority: 'P1',
          eventType: 'progress',
          dedupeKey: `long_task:done:${task.taskId}`,
          title: `任务完成：${task.title}`,
          conclusion: task.voiceBrief || `任务「${task.title}」已完成${filesCount > 0 ? `（变更 ${filesCount} 个文件）` : ''}。`,
          bodyMd: (task.finalSummaryMd || '').slice(0, 400),
          statusItems: [
            { label: '项目', value: project?.name || task.projectId },
            { label: '执行 Agent', value: task.assignedAgent || project?.defaultAgent || 'codex' },
            { label: '文件变更', value: filesCount > 0 ? `${filesCount} 个文件` : '无文件变更' },
          ],
          ...link,
          actionLabel: `打开 ${this.deps.getAssistantName()} 验收`,
          targetTaskId: task.taskId,
        });
      }
    }
  }

  async onInteractionCreated(interaction: InteractionRecord, task: TaskRecord | null): Promise<void> {
    const settings = this.getSettings();
    const rule = settings.rules.find((r) => r.id === 'personal_long_task');
    if (!rule || !rule.enabled || rule.config.notifyHitl === false) return;

    const project = task ? this.deps.db.getProject(task.projectId) : null;
    if (project && !this.isPersonalMachine(project.machineId)) return;

    const cmdOrSummary = String(
      interaction.payload.command ||
        interaction.payload.summary ||
        interaction.payload.title ||
        interaction.payload.question ||
        interaction.kind,
    ).slice(0, 140);

    const threadId = task?.originConversationId || interaction.taskId;
    await this.emitSignal({
      ruleId: rule.id,
      scope: rule.scope,
      source: 'long_task',
      priority: 'P0',
      eventType: 'alert',
      dedupeKey: `long_task:hitl:${interaction.interactionId}`,
      title: `待你拍板审批：${task?.title || interaction.kind}`,
      conclusion: `任务卡在人工确认（${interaction.riskLevel} 风险）：${cmdOrSummary}`,
      statusItems: [
        { label: '任务', value: task?.title || interaction.taskId },
        { label: '拦截类型', value: `${interaction.kind} · ${interaction.riskLevel}` },
        { label: '请求内容', value: cmdOrSummary },
      ],
      actionUrl: `/?thread=${encodeURIComponent(threadId)}&hitl=${encodeURIComponent(interaction.interactionId)}`,
      actionLabel: '前往 D.va 审批',
      targetThreadId: threadId,
      targetTaskId: interaction.taskId,
      targetInteractionId: interaction.interactionId,
    });
  }

  async onInteractionResolved(interaction: InteractionRecord, task: TaskRecord | null): Promise<void> {
    await this.resolveSignal(`long_task:hitl:${interaction.interactionId}`, {
      title: `审批已解除：${task?.title || interaction.kind}`,
      conclusion: `待确认项已处理（${interaction.decision?.action || 'resolved'}），任务继续推进。`,
      actionUrl: task?.originConversationId
        ? `/?thread=${encodeURIComponent(task.originConversationId)}`
        : `/?task=${encodeURIComponent(interaction.taskId)}`,
      targetThreadId: task?.originConversationId || interaction.taskId,
      targetTaskId: interaction.taskId,
      source: 'long_task',
    });
  }

  async onMachineUpdated(machine: MachineRecord, prevStatus?: 'online' | 'offline'): Promise<void> {
    const settings = this.getSettings();
    const rule = settings.rules.find((r) => r.id === 'personal_node_health');
    if (!rule || !rule.enabled) return;
    if (!this.isPersonalMachine(machine.machineId)) return;

    const nowMs = this.now();
    if (machine.status === 'offline') {
      if (!this.machineOfflineSince.has(machine.machineId)) {
        this.machineOfflineSince.set(machine.machineId, nowMs);
      }
      const graceSec = Number(rule.config.offlineGraceSec ?? 90);
      if (graceSec <= 0 && prevStatus === 'online') {
        await this.emitNodeOfflineAlert(machine, rule);
      }
    } else if (machine.status === 'online') {
      this.machineOfflineSince.delete(machine.machineId);
      await this.resolveSignal(`node_health:offline:${machine.machineId}`, {
        title: `客户端已恢复上线：${machine.displayName}`,
        conclusion: `${machine.displayName} 已重新连接 D.va Hub，任务调度恢复正常。`,
        statusItems: [
          { label: '设备', value: machine.displayName },
          {
            label: '就绪 Agent',
            value:
              machine.drivers
                .filter((d) => d.enabled && d.healthy)
                .map((d) => d.agentKind)
                .join('、') || '无',
          },
        ],
        actionUrl: '/?open=nodes',
        source: 'node_health',
      });

      // Evaluate driver health transitions immediately upon hello/update
      await this.evaluateMachineDrivers(machine, rule);
    }
  }

  private async emitNodeOfflineAlert(machine: MachineRecord, rule: WatchRule): Promise<void> {
    await this.emitSignal({
      ruleId: rule.id,
      scope: rule.scope,
      source: 'node_health',
      priority: 'P0',
      eventType: 'alert',
      dedupeKey: `node_health:offline:${machine.machineId}`,
      title: `设备离线告警：${machine.displayName}`,
      conclusion: `${machine.displayName} 已与 D.va 断开连接，本机长跑任务与巡检暂不可用。`,
      statusItems: [
        { label: '设备', value: machine.displayName },
        {
          label: '最后心跳',
          value: new Date(machine.lastSeenAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }),
        },
      ],
      actionUrl: '/?open=nodes',
      actionLabel: `打开 ${this.deps.getAssistantName()} 检查设备`,
    });
  }

  private async evaluateMachineDrivers(machine: MachineRecord, rule: WatchRule): Promise<void> {
    const watchedKinds = new Set(['codex', 'antigravity', 'claude']);
    for (const drv of machine.drivers) {
      if (!drv.enabled || !watchedKinds.has(drv.agentKind)) continue;
      const key = `node_health:driver:${machine.machineId}:${drv.agentKind}`;
      if (!drv.healthy) {
        await this.emitSignal({
          ruleId: rule.id,
          scope: rule.scope,
          source: 'node_health',
          priority: 'P0',
          eventType: 'alert',
          dedupeKey: key,
          title: `驱动健康异常：${machine.displayName} · ${drv.agentKind}`,
          conclusion: `${machine.displayName} 上的 ${drv.agentKind} 驱动当前不可用，请检查登录态或本地服务。`,
          statusItems: [
            { label: '设备', value: machine.displayName },
            { label: '驱动', value: drv.agentKind },
            { label: '状态', value: '异常 (unhealthy)' },
          ],
          actionUrl: '/?open=nodes',
          actionLabel: `打开 ${this.deps.getAssistantName()} 诊断`,
        });
      } else {
        await this.resolveSignal(key, {
          title: `驱动已恢复：${machine.displayName} · ${drv.agentKind}`,
          conclusion: `${machine.displayName} 上的 ${drv.agentKind} 驱动已恢复健康。`,
          statusItems: [
            { label: '设备', value: machine.displayName },
            { label: '驱动', value: drv.agentKind },
          ],
          actionUrl: '/?open=nodes',
          source: 'node_health',
        });
      }
    }
  }

  // ==========================================================================
  // Periodic Evaluation Cycle (Stall Detection, Service Probes, Health, Digest)
  // ==========================================================================

  async runEvaluationCycle(): Promise<{
    checkedAt: number;
    flushedDeferred: number;
    probedServices: LocalServiceProbeResult[];
    digestSent: boolean;
  }> {
    if (this.evaluating) {
      return { checkedAt: this.now(), flushedDeferred: 0, probedServices: [], digestSent: false };
    }
    this.evaluating = true;
    const nowMs = this.now();
    const probedServices: LocalServiceProbeResult[] = [];
    let flushedDeferred = 0;
    let digestSent = false;

    try {
      flushedDeferred = await this.flushDeferredNotifications();
      const settings = this.getSettings();
      if (!settings.enabled) {
        return { checkedAt: nowMs, flushedDeferred, probedServices, digestSent };
      }

      const activeRules = settings.rules.filter(
        (r) => r.enabled && settings.activeScopes.includes(r.scope),
      );

      const longTaskRule = activeRules.find((r) => r.source === 'long_task');
      const liveServiceRules = activeRules.filter((r) => r.source === 'live_service');
      const nodeHealthRule = activeRules.find((r) => r.source === 'node_health');

      // 1. Evaluate D.va managed running tasks for stalls (> 15 min)
      if (longTaskRule) {
        const stallMinutes = Math.max(1, Number(longTaskRule.config.stallMinutes ?? 15));
        const stallMs = stallMinutes * 60_000;
        const runningTasks = this.deps.db
          .listTasks(50)
          .filter((t) => t.status === 'running');
        for (const task of runningTasks) {
          const project = this.deps.db.getProject(task.projectId);
          if (project && !this.isPersonalMachine(project.machineId)) continue;
          const milestones = this.deps.db.listMilestones(task.taskId);
          const lastActivityMs = Math.max(
            task.updatedAt,
            milestones.length > 0 ? milestones[milestones.length - 1]!.createdAt : 0,
          );
          if (nowMs - lastActivityMs >= stallMs) {
            const stalledMin = Math.round((nowMs - lastActivityMs) / 60_000);
            const link = this.taskActionLink(task);
            await this.emitSignal({
              ruleId: longTaskRule.id,
              scope: longTaskRule.scope,
              source: 'long_task',
              priority: 'P0',
              eventType: 'alert',
              dedupeKey: `long_task:stall:${task.taskId}`,
              title: `长跑任务疑似卡死：${task.title}`,
              conclusion: `任务「${task.title}」已超过 ${stalledMin} 分钟无新进展（阈值 ${stallMinutes} 分钟）。`,
              statusItems: [
                { label: '任务', value: task.title },
                { label: '项目', value: project?.name || task.projectId },
                { label: '无响应时长', value: `${stalledMin} 分钟` },
              ],
              ...link,
              actionLabel: `打开 ${this.deps.getAssistantName()} 查看`,
              targetTaskId: task.taskId,
            });
          }
        }
      }

      // 2. Inspect online personal nodes (Codex native goals + live service probes)
      const serviceProbes: LocalServiceProbeConfig[] = liveServiceRules.map((r) => ({
        id: r.id,
        serviceName: String(r.config.serviceName || r.name || 'odysseus-live'),
        processPattern: r.config.processPattern ? String(r.config.processPattern) : undefined,
        healthUrl: r.config.healthUrl ? String(r.config.healthUrl) : undefined,
        signalFilePath: r.config.signalFilePath ? String(r.config.signalFilePath) : undefined,
        maxSignalAgeMinutes: Number(r.config.maxSignalAgeMinutes ?? 20) || 20,
        riskKeywords: Array.isArray(r.config.riskKeywords)
          ? r.config.riskKeywords.map((x) => String(x))
          : undefined,
        requireAlwaysRunning: Boolean(r.config.requireAlwaysRunning),
      }));

      if (longTaskRule || serviceProbes.length > 0) {
        const inspections = await this.deps
          .inspectOnlineMachines(serviceProbes)
          .catch(() => [] as NodeInspectResult[]);

        for (const insp of inspections) {
          if (!this.isPersonalMachine(insp.machineId)) continue;

          // 2a. Native long-running goals (e.g., Wildward Codex Goal)
          if (longTaskRule && Array.isArray(insp.nativeGoals)) {
            const stallMinutes = Math.max(1, Number(longTaskRule.config.stallMinutes ?? 15));
            const stallMs = stallMinutes * 60_000;
            const nativeThreads = Array.isArray(insp.nativeThreads) ? insp.nativeThreads : [];
            const threadById = new Map(nativeThreads.map((t) => [t.threadId, t]));
            const hasCodexThreads = nativeThreads.some((t) => t.agentKind === 'codex');
            const normalizeCwd = (cwd?: string | null): string =>
              String(cwd ?? '')
                .trim()
                .replace(/\/+$/, '')
                .toLowerCase();

            // Track the newest active/running Codex session per project directory so old superseded
            // goals (left with status='active' in Codex goals_*.sqlite) never trigger false P0 alerts.
            const newestActiveByCwd = new Map<string, { threadId: string; updatedAtMs: number }>();
            const recordActiveForCwd = (cwd: string | null | undefined, threadId: string, updatedAtMs: number) => {
              const key = normalizeCwd(cwd);
              if (!key) return;
              const prev = newestActiveByCwd.get(key);
              if (!prev || updatedAtMs > prev.updatedAtMs) {
                newestActiveByCwd.set(key, { threadId, updatedAtMs });
              }
            };
            for (const t of nativeThreads) {
              if (t.agentKind === 'codex' && (t.isRunningNow || (t.status || '').toLowerCase() === 'inprogress')) {
                recordActiveForCwd(t.cwd, t.threadId, (t.updatedAtSec || 0) * 1000);
              }
            }
            for (const g of insp.nativeGoals) {
              if (g.status !== 'active') continue;
              const t = threadById.get(g.threadId);
              const tStatus = (t?.status || '').toLowerCase();
              const stopped = Boolean(
                t && !t.isRunningNow && tStatus && tStatus !== 'inprogress' && tStatus !== 'unknown',
              );
              if (!stopped && t?.cwd) {
                recordActiveForCwd(t.cwd, g.threadId, g.updatedAtMs);
              }
            }

            const silenceSupersededGoalAlert = (goalKey: string) => {
              const existingState = this.deps.db.getNotificationAlertState(goalKey);
              if (existingState?.active) {
                this.deps.db.upsertNotificationAlertState({
                  dedupeKey: goalKey,
                  ruleId: existingState.ruleId,
                  scope: existingState.scope,
                  priority: existingState.priority,
                  active: false,
                  lastNotifiedAt: existingState.lastNotifiedAt,
                  lastNotificationId: existingState.lastNotificationId,
                  suppressedCount: existingState.suppressedCount,
                  lastSummary: '已结束或由同项目新会话接管',
                  acknowledgedAt: null,
                  ackNotifyCount: 0,
                  updatedAt: nowMs,
                });
              }
            };

            for (const goal of insp.nativeGoals) {
              if (goal.status !== 'active') continue;
              const goalKey = `long_task:native_goal:${insp.machineId}:${goal.threadId}`;
              const thread = threadById.get(goal.threadId);
              const threadStatus = (thread?.status || '').toLowerCase();
              const isThreadStopped = Boolean(
                thread &&
                  !thread.isRunningNow &&
                  threadStatus &&
                  threadStatus !== 'inprogress' &&
                  threadStatus !== 'unknown',
              );
              const isMissingFromActiveCodexThreads = hasCodexThreads && !thread;
              const cwdKey = normalizeCwd(thread?.cwd);
              const newerInProject = cwdKey ? newestActiveByCwd.get(cwdKey) : undefined;
              const isSupersededByNewerSession = Boolean(
                newerInProject &&
                  newerInProject.threadId !== goal.threadId &&
                  newerInProject.updatedAtMs > goal.updatedAtMs,
              );

              if (isThreadStopped || isMissingFromActiveCodexThreads || isSupersededByNewerSession) {
                silenceSupersededGoalAlert(goalKey);
                continue;
              }

              const prevSeen = this.lastNativeGoalUpdatedMs.get(goalKey);
              this.lastNativeGoalUpdatedMs.set(goalKey, goal.updatedAtMs);

              const idleMs = nowMs - goal.updatedAtMs;
              if (idleMs >= stallMs) {
                const stalledMin = Math.round(idleMs / 60_000);
                await this.emitSignal({
                  ruleId: longTaskRule.id,
                  scope: longTaskRule.scope,
                  source: 'long_task',
                  priority: 'P0',
                  eventType: 'alert',
                  dedupeKey: goalKey,
                  title: `本机长跑目标卡滞：${goal.objective.slice(0, 22)}`,
                  conclusion: `${insp.displayName} 的 Codex 目标已 ${stalledMin} 分钟未推进。`,
                  bodyMd: goal.objective,
                  statusItems: [
                    { label: '设备', value: insp.displayName },
                    { label: '已用 Tokens', value: String(goal.tokensUsed || 0) },
                    { label: '停滞时长', value: `${stalledMin} 分钟` },
                  ],
                  actionUrl: '/?open=notifications',
                  actionLabel: `打开 ${this.deps.getAssistantName()} 查看`,
                });
              } else if (prevSeen !== undefined && goal.updatedAtMs > prevSeen) {
                await this.resolveSignal(goalKey, {
                  title: `本机长跑目标恢复推进`,
                  conclusion: `${insp.displayName} 的 Codex 目标已恢复更新：${goal.objective.slice(0, 60)}`,
                  actionUrl: '/?open=notifications',
                  source: 'long_task',
                });
              }
            }
          }

          // 2b. Live trading / critical service probes (e.g., odysseus-live)
          if (Array.isArray(insp.serviceProbes)) {
            for (const res of insp.serviceProbes) {
              probedServices.push(res);
              const rule = liveServiceRules.find((r) => r.id === res.id);
              if (!rule) continue;
              const serviceKey = `live_service:${insp.machineId}:${res.serviceName}`;

              if (res.processAlive === true) {
                this.serviceEverSeenAlive.add(serviceKey);
              }
              const disappearedAfterSeen =
                res.processAlive === false && this.serviceEverSeenAlive.has(serviceKey);

              if (!res.healthy || disappearedAfterSeen) {
                const reasonText = disappearedAfterSeen && res.healthy
                  ? `${res.serviceName} 进程已退出（此前运行中）`
                  : res.summary;
                const statusItems: NotificationStatusItem[] = [
                  { label: '设备', value: insp.displayName },
                  { label: '服务', value: res.serviceName },
                  {
                    label: '进程状态',
                    value:
                      res.processAlive === null
                        ? '未启用进程检测'
                        : res.processAlive
                          ? `运行中 (${res.processCount})`
                          : '未运行',
                  },
                ];
                if (res.healthOk !== null) {
                  statusItems.push({
                    label: '健康接口',
                    value: res.healthOk
                      ? `正常 (HTTP ${res.healthStatus ?? 200})`
                      : `异常 (${res.healthError || `HTTP ${res.healthStatus}`})`,
                  });
                }
                if (res.signalFileExists !== null) {
                  statusItems.push({
                    label: '核心信号',
                    value: !res.signalFileExists
                      ? '文件缺失'
                      : res.signalStale
                        ? `超时 ${res.signalAgeMinutes} 分钟未更新`
                        : `正常 (${res.signalAgeMinutes} 分钟前)`,
                  });
                }
                if (res.riskTriggered) {
                  statusItems.push({
                    label: '风控命中',
                    value: res.riskMatches.join('、'),
                  });
                }

                await this.emitSignal({
                  ruleId: rule.id,
                  scope: rule.scope,
                  source: 'live_service',
                  priority: 'P0',
                  eventType: 'alert',
                  dedupeKey: serviceKey,
                  title: `${res.serviceName} 异常告警`,
                  conclusion: reasonText,
                  statusItems,
                  actionUrl: '/?open=notifications',
                  actionLabel: `打开 ${this.deps.getAssistantName()} 处理`,
                });
              } else {
                await this.resolveSignal(serviceKey, {
                  title: `${res.serviceName} 已恢复正常`,
                  conclusion: res.summary,
                  statusItems: [
                    { label: '设备', value: insp.displayName },
                    { label: '服务', value: res.serviceName },
                    { label: '状态', value: '健康' },
                  ],
                  actionUrl: '/?open=notifications',
                  source: 'live_service',
                });

                // Record quiet P2 routine check if actively monitored (throttled every 6h)
                const activelyMonitored =
                  res.processAlive === true || res.healthOk === true || res.signalFileExists === true;
                if (activelyMonitored) {
                  await this.emitSignal({
                    ruleId: rule.id,
                    scope: rule.scope,
                    source: 'live_service',
                    priority: 'P2',
                    eventType: 'progress',
                    dedupeKey: `live_service:ok:${insp.machineId}:${res.serviceName}`,
                    title: `${res.serviceName} 巡检正常`,
                    conclusion: res.summary,
                    statusItems: [
                      { label: '设备', value: insp.displayName },
                      { label: '状态', value: '运行正常' },
                    ],
                    cooldownSec: 6 * 3600,
                  });
                }
              }
            }
          }
        }
      }

      // 3. Node offline grace check & Brain quota warning
      if (nodeHealthRule) {
        const graceMs = Math.max(0, Number(nodeHealthRule.config.offlineGraceSec ?? 90)) * 1000;
        for (const machine of this.deps.db.listMachines()) {
          if (!this.isPersonalMachine(machine.machineId)) continue;
          const online = machine.status === 'online' && this.deps.isMachineOnline(machine.machineId);
          if (!online) {
            const since = this.machineOfflineSince.get(machine.machineId) ?? machine.lastSeenAt;
            this.machineOfflineSince.set(machine.machineId, since);
            if (nowMs - since >= graceMs) {
              await this.emitNodeOfflineAlert(machine, nodeHealthRule);
            }
          } else {
            this.machineOfflineSince.delete(machine.machineId);
            await this.evaluateMachineDrivers(machine, nodeHealthRule);
          }
        }

        const brainRuntime = this.deps.getBrainRuntime();
        const quota = brainRuntime?.quota;
        const warnThreshold = Math.max(1, Number(nodeHealthRule.config.quotaWarnPercent ?? 15));
        if (quota?.available && typeof quota.remainingPercent === 'number') {
          const quotaKey = `node_health:quota:${brainRuntime!.activeProvider}`;
          if (quota.remainingPercent <= warnThreshold || quota.tone === 'low') {
            await this.emitSignal({
              ruleId: nodeHealthRule.id,
              scope: nodeHealthRule.scope,
              source: 'node_health',
              priority: quota.remainingPercent <= 5 ? 'P0' : 'P1',
              eventType: 'alert',
              dedupeKey: quotaKey,
              title: `模型额度预警：${brainRuntime!.activeProviderLabel} 剩余 ${quota.remainingPercent}%`,
              conclusion: `${brainRuntime!.activeProviderLabel} 剩余额度仅 ${quota.remainingPercent}%${quota.resetLabel ? `（${quota.resetLabel}）` : ''}，建议留意切换备用模型。`,
              statusItems: [
                { label: '当前模型', value: `${brainRuntime!.activeProviderLabel} · ${brainRuntime!.resolvedModel}` },
                { label: '剩余额度', value: `${quota.remainingPercent}%` },
                ...(quota.resetLabel ? [{ label: '重置时间', value: quota.resetLabel }] : []),
              ],
              actionUrl: '/?open=models',
              actionLabel: '切换模型配置',
            });
          } else {
            await this.resolveSignal(quotaKey, {
              title: `模型额度已恢复：${brainRuntime!.activeProviderLabel}`,
              conclusion: `${brainRuntime!.activeProviderLabel} 剩余额度恢复至 ${quota.remainingPercent}%。`,
              actionUrl: '/?open=models',
              source: 'node_health',
            });
          }
        }
      }

      // 4. Scheduled Daily Digest
      if (settings.dailyDigest.enabled && settings.activeScopes.includes('personal')) {
        const digestRule = activeRules.find((r) => r.source === 'daily_digest');
        if (digestRule) {
          const tz = settings.quietHours.timezone || 'Asia/Shanghai';
          const clock = getLocalClockParts(nowMs, tz);
          const targetMin = parseClockMinutes(settings.dailyDigest.time, 22 * 60);
          const alreadySentKey = `digest:personal:${clock.dateKey}`;
          const existingToday = this.deps.db.findRecentNotificationByDedupeKey(
            alreadySentKey,
            nowMs - 24 * 3600 * 1000,
          );
          if (
            clock.minutes >= targetMin &&
            this.lastDigestDateKey !== clock.dateKey &&
            !existingToday
          ) {
            const digestOutcome = await this.generateAndSendDailyDigest({ force: false });
            if (digestOutcome.accepted) {
              this.lastDigestDateKey = clock.dateKey;
              digestSent = true;
            }
          }
        }
      }

      return { checkedAt: nowMs, flushedDeferred, probedServices, digestSent };
    } finally {
      this.evaluating = false;
    }
  }

  // ==========================================================================
  // Daily Digest, Test Email & Feedback -> Memory Linkage
  // ==========================================================================

  async generateAndSendDailyDigest(opts: { force?: boolean } = {}): Promise<ProactiveSignalOutcome> {
    const settings = this.getSettings();
    const nowMs = this.now();
    const tz = settings.quietHours.timezone || 'Asia/Shanghai';
    const { dateKey } = getLocalClockParts(nowMs, tz);
    const since24h = nowMs - 24 * 3600 * 1000;

    const recentTasks = this.deps.db
      .listTasks(60)
      .filter((t) => t.updatedAt >= since24h);
    const doneTasks = recentTasks.filter((t) => t.status === 'done');
    const runningTasks = recentTasks.filter((t) => t.status === 'running' || t.status === 'waiting_hitl');
    const failedTasks = recentTasks.filter((t) => t.status === 'failed');
    const pendingHitls = this.deps.db.listPendingInteractions();
    const machines = this.deps.db.listMachines().filter((m) => this.isPersonalMachine(m.machineId));
    const onlineMachines = machines.filter((m) => m.status === 'online');
    const p2Today = this.deps.db.listNotifications({
      priority: 'P2',
      scope: 'personal',
      sinceMs: since24h,
      limit: 30,
    });

    const conclusion = `今日完成 ${doneTasks.length} 项任务${runningTasks.length > 0 ? `，${runningTasks.length} 项进行中` : ''}${failedTasks.length > 0 ? `，${failedTasks.length} 项异常` : ''}${pendingHitls.length > 0 ? `，${pendingHitls.length} 项待审批` : ''}；在线设备 ${onlineMachines.length}/${machines.length} 台。`;

    const bodyLines: string[] = [];
    if (doneTasks.length > 0) {
      bodyLines.push('已完成任务：');
      for (const t of doneTasks.slice(0, 5)) {
        bodyLines.push(`- ${t.title}${t.voiceBrief ? `：${t.voiceBrief.slice(0, 60)}` : ''}`);
      }
    }
    if (pendingHitls.length > 0 || failedTasks.length > 0 || runningTasks.length > 0) {
      bodyLines.push('待关注事项：');
      for (const h of pendingHitls.slice(0, 3)) {
        bodyLines.push(`- 待审批：${String(h.payload.command || h.payload.summary || h.kind).slice(0, 60)}`);
      }
      for (const f of failedTasks.slice(0, 3)) {
        bodyLines.push(`- 异常任务：${f.title}`);
      }
      for (const r of runningTasks.slice(0, 3)) {
        bodyLines.push(`- 运行中：${r.title}`);
      }
    }
    if (p2Today.length > 0) {
      bodyLines.push(`日常巡检（P2 汇总 ${p2Today.length} 条）：`);
      for (const item of p2Today.slice(0, 4)) {
        bodyLines.push(`- ${item.title}：${item.conclusion}`);
      }
    }
    if (bodyLines.length === 0) {
      bodyLines.push('- 今日运行平稳，无异常告警或未处理待办。');
    }

    const digestRule = settings.rules.find((r) => r.source === 'daily_digest' && r.scope === 'personal');
    const dedupeKey = opts.force
      ? `digest:personal:${dateKey}:manual:${Math.floor(nowMs / 1000)}`
      : `digest:personal:${dateKey}`;

    return this.emitSignal({
      ruleId: digestRule?.id || 'personal_daily_digest',
      scope: 'personal',
      source: 'daily_digest',
      priority: 'P1',
      eventType: 'digest',
      dedupeKey,
      title: `Air 今日战报 (${dateKey})`,
      conclusion,
      bodyMd: bodyLines.join('\n'),
      statusItems: [
        { label: '在线设备', value: onlineMachines.map((m) => m.displayName).join('、') || '暂无在线设备' },
        { label: '今日完成', value: `${doneTasks.length} 项` },
        { label: '进行中 / 待审批', value: `${runningTasks.length} 项 / ${pendingHitls.length} 项` },
        { label: '日常巡检汇总', value: `${p2Today.length} 条` },
      ],
      actionUrl: '/?open=notifications',
      actionLabel: `打开 ${this.deps.getAssistantName()} 查看详情`,
      bypassQuietHours: true,
    });
  }

  async sendTestEmail(draft?: {
    to?: string;
    useSecuritySmtp?: boolean;
    smtp?: Partial<SmtpConfig>;
  }): Promise<{ ok: boolean; detail?: string; error?: string }> {
    const rawPass = draft?.smtp?.pass && draft.smtp.pass !== '__KEEP__' ? String(draft.smtp.pass).trim() : '';
    if (rawPass && this.deps.requiredAdminToken && rawPass === this.deps.requiredAdminToken) {
      return {
        ok: false,
        error: '检测到 SMTP 授权码与 D.va 引导口令相同，疑似被浏览器自动填充覆盖；请清空授权码输入框重试',
      };
    }

    const settings = this.getSettings();
    const resolved = this.resolveEffectiveSmtp(settings, {
      useSecuritySmtp: draft?.useSecuritySmtp,
      smtp: draft?.smtp,
      recipients: draft?.to ? draft.to.split(/[,，;\s]+/).filter(Boolean) : undefined,
    });

    if (!isSmtpConfigured(resolved.smtp)) {
      return {
        ok: false,
        error: '请先填写完整的 SMTP 服务器、端口、发件邮箱与授权码（或在安全设置中配置 SMTP）',
      };
    }
    if (resolved.recipients.length === 0) {
      return { ok: false, error: '请填写至少一个有效的收件邮箱' };
    }

    const nowMs = this.now();
    const assistantName = this.deps.getAssistantName();
    const sampleNotif: NotificationRecord = {
      notificationId: `notif_test_${crypto.randomUUID().slice(0, 8)}`,
      ruleId: 'test',
      scope: 'personal',
      source: 'custom',
      priority: 'P1',
      eventType: 'test',
      dedupeKey: `test:${nowMs}`,
      title: '主动通知邮件通道已连通',
      conclusion: 'SMTP 邮箱推送验证通过，后续 P0 告警、P1 进展与每日简报将按防打扰规则直达此邮箱。',
      bodyMd: '- P0 紧急告警：立即强推送，穿透免打扰，恢复正常后自动补发已恢复通知\n- P1 重要进展：30 分钟冷却合并，夜间免打扰自动顺延至次日早间\n- P2 日常巡检：不单独打扰，自动汇总至每日简报',
      statusItems: [
        { label: '发信服务器', value: `${resolved.smtp.host}:${resolved.smtp.port} (${resolved.smtp.secure ? 'SSL' : 'STARTTLS'})` },
        { label: '发件账号', value: resolved.smtp.user },
        { label: '收件邮箱', value: resolved.recipients.join(', ') },
        { label: '免打扰时段', value: settings.quietHours.enabled ? `${settings.quietHours.start}–${settings.quietHours.end}` : '未开启' },
      ],
      actionUrl: '/?open=notifications',
      actionLabel: `打开 ${assistantName} 处理`,
      targetThreadId: null,
      targetTaskId: null,
      targetInteractionId: null,
      deliveredChannels: ['email'],
      deliveryState: 'delivered',
      deferredUntil: null,
      status: 'read',
      feedback: null,
      mergedCount: 1,
      createdAt: nowMs,
      updatedAt: nowMs,
      readAt: nowMs,
    };

    try {
      await this.sendMail(resolved.smtp, {
        to: resolved.recipients,
        subject: buildProactiveEmailSubject(sampleNotif, assistantName),
        html: buildProactiveEmailHtml({
          notification: sampleNotif,
          assistantName,
          publicBaseUrl: this.deps.getPublicBaseUrl(),
        }),
      });
      return { ok: true, detail: `测试邮件已投递至 ${resolved.recipients.join(', ')}` };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async submitFeedback(
    notificationId: string,
    feedback: NotificationFeedbackKind,
  ): Promise<{ notification: NotificationRecord; memorySaved: boolean; memoryText: string }> {
    const existing = this.deps.db.getNotification(notificationId);
    if (!existing) {
      throw new Error('通知不存在');
    }

    const prefix = extractDedupePrefix(existing.dedupeKey);
    const settings = this.getSettings();
    let muted = [...settings.mutedDedupePrefixes];
    let elevated = [...settings.elevatedDedupePrefixes];

    if (feedback === 'mute_similar') {
      if (!muted.includes(prefix)) muted.push(prefix);
      elevated = elevated.filter((p) => p !== prefix);
    } else if (feedback === 'raise_priority') {
      if (!elevated.includes(prefix)) elevated.push(prefix);
      muted = muted.filter((p) => p !== prefix);
    }

    this.updateSettings({
      mutedDedupePrefixes: muted,
      elevatedDedupePrefixes: elevated,
    });

    const updated = this.deps.db.updateNotification(notificationId, {
      feedback,
      status: 'read',
      readAt: existing.readAt ?? this.now(),
      updatedAt: this.now(),
    })!;

    const memoryText =
      feedback === 'mute_similar'
        ? `主动通知偏好：不再提醒同类事件「${existing.title}」（规则前缀 ${prefix}）`
        : `主动通知偏好：提高关注度「${existing.title}」（规则前缀 ${prefix}，升级推送级别）`;

    let memorySaved = false;
    try {
      await this.deps.contextEngine.addMemoryEntry({
        tier: 'L1',
        group: 'domain',
        scope: 'communication',
        text: memoryText,
      });
      memorySaved = true;
      this.deps.broadcast({ type: 'memory.updated', scope: 'memory/domains/communication.md' });
    } catch (err) {
      console.error('[proactive] failed to persist feedback to memory:', err);
    }

    const unreadCount = this.deps.db.getUnreadNotificationCounts().unreadCount;
    this.deps.broadcast({
      type: 'notification.updated',
      notification: updated,
      unreadCount,
    });

    return { notification: updated, memorySaved, memoryText };
  }
}
