import type {
  HubBroadcastEvent,
  NotificationChannelKind,
  NotificationRecord,
  ProactiveNotificationSettings,
} from '@dva/protocol';
import { isSmtpConfigured, sendSmtpMail, type SendMailInput, type SmtpConfig } from './smtp-mailer.js';

export type MailSenderFn = (cfg: SmtpConfig, mail: SendMailInput, timeoutMs?: number) => Promise<void>;

export interface NotificationDeliveryContext {
  settings: ProactiveNotificationSettings;
  assistantName: string;
  publicBaseUrl: string;
  unreadCount: number;
  resolveEffectiveSmtp: () => { smtp: SmtpConfig; recipients: string[]; source: 'dedicated' | 'security' | 'env' | 'none' };
  broadcast: (ev: HubBroadcastEvent) => void;
  sendMail: MailSenderFn;
}

export interface ChannelDeliveryResult {
  channel: NotificationChannelKind;
  ok: boolean;
  skipped?: boolean;
  detail?: string;
  error?: string;
}

/**
 * Pluggable NotificationChannel abstraction.
 * Phase 1 implements `in_app` and `email` (SMTP); future channels (e.g. `bark`, `feishu`, `webhook`)
 * register cleanly into `NotificationChannelRegistry` without altering core gating or rules.
 */
export interface NotificationChannel {
  readonly kind: NotificationChannelKind;
  readonly label: string;
  isConfigured(ctx: NotificationDeliveryContext): boolean;
  deliver(
    notification: NotificationRecord,
    ctx: NotificationDeliveryContext,
    opts?: { isUpdate?: boolean },
  ): Promise<ChannelDeliveryResult>;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function buildProactiveEmailSubject(
  notification: NotificationRecord,
  assistantName: string = 'D.va',
): string {
  const cleanName = assistantName.trim() || 'D.va';
  if (notification.eventType === 'digest') {
    return `[${cleanName} 每日简报] ${notification.title}`;
  }
  if (notification.eventType === 'recovery') {
    return `[${cleanName} 已恢复] ${notification.title}`;
  }
  if (notification.eventType === 'test') {
    return `[${cleanName} 通知测试] ${notification.title}`;
  }
  if (notification.priority === 'P0') {
    return `[${cleanName} P0 告警] ${notification.title}`;
  }
  if (notification.priority === 'P1') {
    return `[${cleanName} P1 进展] ${notification.title}`;
  }
  return `[${cleanName} 日常巡检] ${notification.title}`;
}

export function resolveNotificationActionHref(publicBaseUrl: string, actionUrl?: string | null): string {
  const base = (publicBaseUrl || '').trim().replace(/\/+$/, '');
  if (!actionUrl) return base || '/';
  if (/^https?:\/\//i.test(actionUrl)) return actionUrl;
  if (!base) return actionUrl;
  if (actionUrl.startsWith('?')) return `${base}/${actionUrl}`;
  if (actionUrl.startsWith('/')) return `${base}${actionUrl}`;
  return `${base}/${actionUrl}`;
}

/**
 * Mobile-first compact parchment card email template:
 * - Top: priority pill + one-line core conclusion
 * - Middle: concise status key-value grid & brief markdown-stripped summary
 * - Bottom: prominent direct action CTA ("打开 D.va 处理")
 */
export function buildProactiveEmailHtml(input: {
  notification: NotificationRecord;
  assistantName: string;
  publicBaseUrl: string;
}): string {
  const { notification, assistantName, publicBaseUrl } = input;
  const badgeStyle =
    notification.eventType === 'recovery'
      ? { label: '已恢复', bg: '#16a34a' }
      : notification.eventType === 'digest'
        ? { label: '每日简报', bg: '#181816' }
        : notification.eventType === 'test'
          ? { label: '通道测试', bg: '#16a34a' }
          : notification.priority === 'P0'
            ? { label: 'P0 紧急告警', bg: '#dc2626' }
            : notification.priority === 'P1'
              ? { label: 'P1 重要进展', bg: '#d97706' }
              : { label: 'P2 日常巡检', bg: '#6b6a63' };

  const scopeTag = notification.scope === 'work' ? 'Pro 公司' : 'Air 个人';
  const timeText = new Date(notification.updatedAt || notification.createdAt).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour12: false,
  });

  const rowsHtml = (notification.statusItems || [])
    .slice(0, 8)
    .map(
      (item) => `
      <tr>
        <td style="padding:7px 10px 7px 0;color:#6b6a63;font-size:13px;white-space:nowrap;vertical-align:top;border-bottom:1px solid rgba(20,20,19,0.06);">${escapeHtml(item.label)}</td>
        <td style="padding:7px 0;color:#141413;font-size:13px;font-weight:500;word-break:break-word;border-bottom:1px solid rgba(20,20,19,0.06);">${escapeHtml(item.value)}</td>
      </tr>`,
    )
    .join('');

  const bodyLines = (notification.bodyMd || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 12)
    .map((line) => `<div style="margin-bottom:5px;">${escapeHtml(line.replace(/^[-*]\s+/, '• '))}</div>`)
    .join('');

  const actionHref = resolveNotificationActionHref(publicBaseUrl, notification.actionUrl);
  const actionLabel = notification.actionLabel?.trim() || `打开 ${assistantName} 处理`;

  return `
<div style="font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','PingFang SC',sans-serif;max-width:560px;margin:0 auto;padding:22px 18px;background:#faf9f5;color:#141413;border:1px solid rgba(20,20,19,0.1);border-radius:16px;">
  <div style="margin-bottom:12px;">
    <span style="display:inline-block;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:600;background:${badgeStyle.bg};color:#ffffff;vertical-align:middle;">${badgeStyle.label}</span>
    <span style="display:inline-block;margin-left:8px;font-size:12px;color:#6b6a63;vertical-align:middle;">${escapeHtml(scopeTag)} · ${escapeHtml(timeText)}</span>
  </div>

  <div style="font-size:18px;font-weight:700;line-height:1.38;margin-bottom:10px;color:#141413;">
    ${escapeHtml(notification.title)}
  </div>

  <div style="background:#ffffff;border:1px solid rgba(20,20,19,0.09);border-radius:12px;padding:14px 16px;margin-bottom:12px;">
    <div style="font-size:12px;font-weight:600;color:#6b6a63;margin-bottom:4px;">核心结论</div>
    <div style="font-size:14px;font-weight:600;line-height:1.55;color:#141413;">
      ${escapeHtml(notification.conclusion)}
    </div>
  </div>

  ${
    rowsHtml
      ? `<div style="background:#ffffff;border:1px solid rgba(20,20,19,0.09);border-radius:12px;padding:8px 16px;margin-bottom:12px;">
    <table style="width:100%;border-collapse:collapse;"><tbody>${rowsHtml}</tbody></table>
  </div>`
      : ''
  }

  ${
    bodyLines
      ? `<div style="background:#ffffff;border:1px solid rgba(20,20,19,0.09);border-radius:12px;padding:12px 16px;font-size:13px;line-height:1.6;color:#3d3c38;margin-bottom:16px;">${bodyLines}</div>`
      : ''
  }

  <div style="text-align:center;margin-top:6px;margin-bottom:12px;">
    <a href="${escapeHtml(actionHref)}" style="display:inline-block;padding:11px 22px;border-radius:999px;background:#181816;color:#faf9f5;font-size:14px;font-weight:600;text-decoration:none;">
      ${escapeHtml(actionLabel)}
    </a>
  </div>

  <div style="font-size:11px;color:#6b6a63;text-align:center;line-height:1.5;">
    由 ${escapeHtml(assistantName)} 主动感知引擎发送 · 可在消息铃铛中一键调整提醒频率
  </div>
</div>`.trim();
}

export class InAppNotificationChannel implements NotificationChannel {
  readonly kind: NotificationChannelKind = 'in_app';
  readonly label = '站内消息铃铛';

  isConfigured(): boolean {
    return true;
  }

  async deliver(
    notification: NotificationRecord,
    ctx: NotificationDeliveryContext,
    opts?: { isUpdate?: boolean },
  ): Promise<ChannelDeliveryResult> {
    ctx.broadcast({
      type: opts?.isUpdate ? 'notification.updated' : 'notification.created',
      notification,
      unreadCount: ctx.unreadCount,
    });
    return {
      channel: this.kind,
      ok: true,
      detail: '已推送至站内通知中心',
    };
  }
}

export class EmailNotificationChannel implements NotificationChannel {
  readonly kind: NotificationChannelKind = 'email';
  readonly label = 'SMTP 邮箱推送';

  isConfigured(ctx: NotificationDeliveryContext): boolean {
    if (!ctx.settings.emailChannel.enabled) return false;
    const resolved = ctx.resolveEffectiveSmtp();
    return isSmtpConfigured(resolved.smtp) && resolved.recipients.length > 0;
  }

  async deliver(
    notification: NotificationRecord,
    ctx: NotificationDeliveryContext,
  ): Promise<ChannelDeliveryResult> {
    if (!ctx.settings.emailChannel.enabled) {
      return { channel: this.kind, ok: false, skipped: true, detail: '邮件通道已关闭' };
    }
    const resolved = ctx.resolveEffectiveSmtp();
    if (!isSmtpConfigured(resolved.smtp)) {
      return { channel: this.kind, ok: false, skipped: true, detail: 'SMTP 尚未配置' };
    }
    if (resolved.recipients.length === 0) {
      return { channel: this.kind, ok: false, skipped: true, detail: '未配置收件邮箱' };
    }

    const subject = buildProactiveEmailSubject(notification, ctx.assistantName);
    const html = buildProactiveEmailHtml({
      notification,
      assistantName: ctx.assistantName,
      publicBaseUrl: ctx.publicBaseUrl,
    });

    try {
      await ctx.sendMail(resolved.smtp, {
        to: resolved.recipients,
        subject,
        html,
      });
      return {
        channel: this.kind,
        ok: true,
        detail: `已投递至 ${resolved.recipients.join(', ')}`,
      };
    } catch (err) {
      return {
        channel: this.kind,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

export class NotificationChannelRegistry {
  private readonly channels = new Map<NotificationChannelKind, NotificationChannel>();

  constructor(initialChannels: NotificationChannel[] = []) {
    for (const ch of initialChannels) {
      this.register(ch);
    }
  }

  register(channel: NotificationChannel): void {
    this.channels.set(channel.kind, channel);
  }

  get(kind: NotificationChannelKind): NotificationChannel | undefined {
    return this.channels.get(kind);
  }

  list(): NotificationChannel[] {
    return Array.from(this.channels.values());
  }
}

export function createDefaultNotificationChannelRegistry(): NotificationChannelRegistry {
  return new NotificationChannelRegistry([
    new InAppNotificationChannel(),
    new EmailNotificationChannel(),
  ]);
}

export { sendSmtpMail };
