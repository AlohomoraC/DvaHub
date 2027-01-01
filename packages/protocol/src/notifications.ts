export type NotificationPriority = 'P0' | 'P1' | 'P2';
export type NotificationStatus = 'unread' | 'read' | 'archived';
export type NotificationScope = 'personal' | 'work';
export type NotificationChannelKind = 'in_app' | 'email' | (string & {});
export type NotificationEventType = 'alert' | 'recovery' | 'progress' | 'digest' | 'test';
export type NotificationDeliveryState =
  | 'delivered'
  | 'deferred_quiet'
  | 'suppressed_cooldown'
  | 'digest_only';
export type NotificationFeedbackKind = 'mute_similar' | 'raise_priority';

export type WatchRuleSource =
  | 'long_task'
  | 'live_service'
  | 'node_health'
  | 'daily_digest'
  | 'custom';

export interface WatchRuleSchedule {
  intervalSec?: number;
  cronTime?: string;
  timezone?: string;
}

export interface WatchRule {
  id: string;
  name: string;
  description: string;
  scope: NotificationScope;
  source: WatchRuleSource;
  enabled: boolean;
  defaultPriority: NotificationPriority;
  channels: NotificationChannelKind[];
  schedule: WatchRuleSchedule;
  cooldownSec: number;
  targetMachineHints?: string[];
  config: Record<string, unknown>;
}

export interface QuietHoursConfig {
  enabled: boolean;
  start: string;
  end: string;
  timezone: string;
}

export interface DailyDigestConfig {
  enabled: boolean;
  time: string;
}

export interface NotificationSmtpSettings {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  fromName?: string;
  fromEmail?: string;
}

export interface EmailChannelSettings {
  enabled: boolean;
  useSecuritySmtp: boolean;
  recipients: string[];
  smtp: NotificationSmtpSettings;
}

export interface ExtensibleChannelConfig {
  enabled: boolean;
  config?: Record<string, unknown>;
}

export interface ProactiveNotificationSettings {
  enabled: boolean;
  activeScopes: NotificationScope[];
  quietHours: QuietHoursConfig;
  dailyDigest: DailyDigestConfig;
  readCooldownSec: number;
  emailChannel: EmailChannelSettings;
  channels: Record<string, ExtensibleChannelConfig>;
  rules: WatchRule[];
  mutedDedupePrefixes: string[];
  elevatedDedupePrefixes: string[];
}

export interface NotificationStatusItem {
  label: string;
  value: string;
}

export interface NotificationRecord {
  notificationId: string;
  ruleId: string;
  scope: NotificationScope;
  source: WatchRuleSource;
  priority: NotificationPriority;
  eventType: NotificationEventType;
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
  deliveredChannels: NotificationChannelKind[];
  deliveryState: NotificationDeliveryState;
  deferredUntil: number | null;
  status: NotificationStatus;
  feedback: NotificationFeedbackKind | null;
  mergedCount: number;
  createdAt: number;
  updatedAt: number;
  readAt: number | null;
}

export interface NotificationAlertStateRecord {
  dedupeKey: string;
  ruleId: string;
  scope: NotificationScope;
  priority: NotificationPriority;
  active: boolean;
  lastNotifiedAt: number;
  lastNotificationId: string | null;
  suppressedCount: number;
  lastSummary: string | null;
  acknowledgedAt: number | null;
  ackNotifyCount: number;
  updatedAt: number;
}

export interface LocalServiceProbeConfig {
  id: string;
  serviceName: string;
  processPattern?: string;
  healthUrl?: string;
  signalFilePath?: string;
  maxSignalAgeMinutes?: number;
  riskKeywords?: string[];
  requireAlwaysRunning?: boolean;
}

export interface LocalServiceProbeResult {
  id: string;
  serviceName: string;
  checkedAt: number;
  processAlive: boolean | null;
  processCount: number;
  healthOk: boolean | null;
  healthStatus?: number | null;
  healthError?: string | null;
  signalFileExists: boolean | null;
  signalAgeMinutes: number | null;
  signalStale: boolean;
  riskTriggered: boolean;
  riskMatches: string[];
  healthy: boolean;
  summary: string;
}

export function createDefaultWatchRules(): WatchRule[] {
  return [
    {
      id: 'personal_long_task',
      name: '长跑研发任务监控',
      description: 'Wildward 等长跑任务达成里程碑、中断、卡死超 15 分钟或卡在审批时提醒',
      scope: 'personal',
      source: 'long_task',
      enabled: true,
      defaultPriority: 'P0',
      channels: ['in_app', 'email'],
      schedule: { intervalSec: 60 },
      cooldownSec: 1800,
      targetMachineHints: ['air'],
      config: {
        stallMinutes: 15,
        notifyMilestones: true,
        notifyHitl: true,
        notifyFailure: true,
      },
    },
    {
      id: 'personal_live_service_odysseus',
      name: '实盘与关键服务巡检',
      description: '定时探测 odysseus-live 服务存活、风控触发或核心信号超时未更新',
      scope: 'personal',
      source: 'live_service',
      enabled: true,
      defaultPriority: 'P0',
      channels: ['in_app', 'email'],
      schedule: { intervalSec: 120 },
      cooldownSec: 1800,
      targetMachineHints: ['air'],
      config: {
        serviceName: 'odysseus-live',
        processPattern: 'odysseus-live',
        healthUrl: '',
        signalFilePath: '',
        maxSignalAgeMinutes: 20,
        riskKeywords: ['RISK_TRIGGER', 'CIRCUIT_BREAKER', 'STOP_LOSS_HALT', 'FATAL'],
        requireAlwaysRunning: false,
      },
    },
    {
      id: 'personal_node_health',
      name: '本机节点与驱动健康',
      description: 'Air 节点离线、Codex / Antigravity 驱动异常或模型额度预警',
      scope: 'personal',
      source: 'node_health',
      enabled: true,
      defaultPriority: 'P0',
      channels: ['in_app', 'email'],
      schedule: { intervalSec: 60 },
      cooldownSec: 1800,
      targetMachineHints: ['air'],
      config: {
        offlineGraceSec: 90,
        quotaWarnPercent: 15,
      },
    },
    {
      id: 'personal_daily_digest',
      name: '每日战报简报',
      description: '每日定时汇总当天 Air 推进进展、待办与 P2 巡检记录',
      scope: 'personal',
      source: 'daily_digest',
      enabled: true,
      defaultPriority: 'P2',
      channels: ['in_app', 'email'],
      schedule: { cronTime: '22:00', timezone: 'Asia/Shanghai' },
      cooldownSec: 3600,
      targetMachineHints: ['air'],
      config: {
        time: '22:00',
        includeP2Summary: true,
      },
    },
    {
      id: 'work_pro_placeholder',
      name: '公司事项监控（预留）',
      description: 'Pro 公司设备研发任务与关键服务监控，数据结构已隔离预留',
      scope: 'work',
      source: 'long_task',
      enabled: false,
      defaultPriority: 'P1',
      channels: ['in_app'],
      schedule: { intervalSec: 120 },
      cooldownSec: 1800,
      targetMachineHints: ['pro'],
      config: {
        stallMinutes: 20,
      },
    },
  ];
}

export function createDefaultProactiveSettings(): ProactiveNotificationSettings {
  const envRecipients = (process.env.DVA_NOTIFY_EMAIL_TO || process.env.DVA_ALLOWED_EMAILS || '')
    .split(/[,，;\s]+/)
    .map((e) => e.trim().toLowerCase())
    .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
  const smtpPort = Number(process.env.DVA_SMTP_PORT ?? 465) || 465;

  return {
    enabled: true,
    activeScopes: ['personal'],
    quietHours: {
      enabled: true,
      start: '23:00',
      end: '08:00',
      timezone: 'Asia/Shanghai',
    },
    dailyDigest: {
      enabled: true,
      time: '22:00',
    },
    readCooldownSec: 21_600,
    emailChannel: {
      enabled: true,
      useSecuritySmtp: true,
      recipients: envRecipients,
      smtp: {
        host: process.env.DVA_SMTP_HOST ?? '',
        port: smtpPort,
        secure: smtpPort === 465,
        user: process.env.DVA_SMTP_USER ?? '',
        pass: process.env.DVA_SMTP_PASS ?? '',
        fromName: 'D.va',
        fromEmail: process.env.DVA_SMTP_FROM || process.env.DVA_SMTP_USER || '',
      },
    },
    channels: {
      in_app: { enabled: true },
      email: { enabled: true },
      bark: { enabled: false, config: {} },
      feishu: { enabled: false, config: {} },
    },
    rules: createDefaultWatchRules(),
    mutedDedupePrefixes: [],
    elevatedDedupePrefixes: [],
  };
}
