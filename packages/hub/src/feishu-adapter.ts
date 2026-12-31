import crypto from 'node:crypto';
import type {
  GatewayDispatchResponse,
  HubConfig,
  InboundEnvelope,
  InteractionRecord,
  TaskRecord,
} from '@dva/protocol';
import type { VoiceEngine } from './voice-engine.js';

export type InboundProcessor = (envelope: InboundEnvelope) => Promise<GatewayDispatchResponse>;

export interface FeishuInteractionDecisionHandler {
  onCardDecision: (
    interactionId: string,
    action: 'allow' | 'deny',
  ) => Promise<{ wonLock: boolean; record: InteractionRecord | null }>;
}

/**
 * Architecture Section 3.1, 3.5 & 5.3: Feishu Long-Connection Bot Adapter
 * - Connects via `@larksuiteoapi/node-sdk` WSClient (no public webhook domain or SSL required).
 * - Handles `im.message.receive_v1` (text, merge_forward alerts, `.opus` audio bubbles)
 *   and `card.action.trigger` (CardKit 2.0 interactive step & HITL approval cards).
 * - Sends native `.opus` voice bubbles accompanied by 2-line concise text fallback.
 * - Updates Feishu HITL cards in-place on First-Responder global dismissal.
 */
export class FeishuLongConnAdapter {
  private tenantToken: string | null = null;
  private tenantTokenExpiresAt = 0;
  private readonly interactionChatMap = new Map<string, { messageId: string; chatId: string }>();
  private readonly taskChatMap = new Map<string, string>();
  private running = false;

  constructor(
    private readonly config: HubConfig['channels']['feishu'],
    private readonly voiceEngine: VoiceEngine,
    private readonly processInbound: InboundProcessor,
    private readonly hitlHandler: FeishuInteractionDecisionHandler,
  ) {}

  async start(): Promise<boolean> {
    if (!this.config.enabled || !this.config.app_id || !this.config.app_secret) {
      return false;
    }

    try {
      const moduleName = '@larksuiteoapi/node-sdk';
      const lark = (await import(moduleName)) as Record<string, unknown>;
      const EventDispatcherCtor = lark.EventDispatcher as new (opts: Record<string, unknown>) => {
        register: (handlers: Record<string, (data: Record<string, unknown>) => Promise<unknown>>) => unknown;
      };
      const WSClientCtor = lark.WSClient as new (opts: Record<string, unknown>) => {
        start: (opts: { eventDispatcher: unknown }) => Promise<void>;
      };

      const dispatcher = new EventDispatcherCtor({}).register({
        'im.message.receive_v1': async (data) => {
          await this.handleIncomingFeishuMessage(data);
        },
        'card.action.trigger': async (data) => {
          return this.handleCardActionTrigger(data);
        },
      });

      const wsClient = new WSClientCtor({
        appId: this.config.app_id,
        appSecret: this.config.app_secret,
      });

      await wsClient.start({ eventDispatcher: dispatcher });
      this.running = true;
      return true;
    } catch {
      // SDK optional if running pure local Web/Car mode without @larksuiteoapi/node-sdk installed
      this.running = false;
      return false;
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  buildStepOrResultCard(task: TaskRecord): Record<string, unknown> {
    return {
      schema: '2.0',
      config: { wide_screen_mode: true },
      header: {
        title: { tag: 'plain_text', content: `D.va · ${task.title}` },
        template:
          task.status === 'done'
            ? 'green'
            : task.status === 'failed'
              ? 'red'
              : task.status === 'waiting_hitl'
                ? 'orange'
                : 'blue',
      },
      body: {
        elements: [
          {
            tag: 'markdown',
            content:
              task.finalSummaryMd ||
              `状态：**${task.status}**\n项目：\`${task.projectId}\` · Agent：\`${task.assignedAgent ?? 'auto'}\``,
          },
        ],
      },
    };
  }

  buildHitlCard(record: InteractionRecord, resolvedNote?: string): Record<string, unknown> {
    const detail = JSON.stringify(record.payload, null, 2).slice(0, 900);
    const elements: Record<string, unknown>[] = [
      {
        tag: 'markdown',
        content: `**类型**: \`${record.kind}\` · **风险等级**: \`${record.riskLevel}\`\n\`\`\`json\n${detail}\n\`\`\``,
      },
    ];

    if (resolvedNote) {
      elements.push({
        tag: 'markdown',
        content: resolvedNote,
      });
    } else {
      elements.push({
        tag: 'column_set',
        columns: [
          {
            tag: 'column',
            width: 'weighted',
            weight: 1,
            elements: [
              {
                tag: 'button',
                text: { tag: 'plain_text', content: '批准执行 (Allow)' },
                type: 'primary',
                value: { interactionId: record.interactionId, decision: 'allow' },
              },
            ],
          },
          {
            tag: 'column',
            width: 'weighted',
            weight: 1,
            elements: [
              {
                tag: 'button',
                text: { tag: 'plain_text', content: '驳回 (Deny)' },
                type: 'danger',
                value: { interactionId: record.interactionId, decision: 'deny' },
              },
            ],
          },
        ],
      });
    }

    return {
      schema: '2.0',
      config: { wide_screen_mode: true },
      header: {
        title: { tag: 'plain_text', content: `D.va 待拍板确认 · ${record.kind}` },
        template: resolvedNote ? 'grey' : 'orange',
      },
      body: { elements },
    };
  }

  async notifyInteractionCreated(record: InteractionRecord): Promise<void> {
    const chatId = this.taskChatMap.get(record.taskId);
    if (!chatId || !this.config.enabled) return;
    const card = this.buildHitlCard(record);
    const msgId = await this.sendFeishuMessage(chatId, 'interactive', JSON.stringify(card));
    if (msgId) {
      this.interactionChatMap.set(record.interactionId, { messageId: msgId, chatId });
    }
  }

  async notifyInteractionResolved(record: InteractionRecord): Promise<void> {
    const ref = this.interactionChatMap.get(record.interactionId);
    if (!ref || !this.config.enabled) return;
    const actionLabel =
      record.decision?.action === 'allow' || record.decision?.action === 'allow_session'
        ? '✅ 已批准'
        : '🚫 已驳回';
    const updatedCard = this.buildHitlCard(
      record,
      `${actionLabel}（已在 **${record.resolvedBy ?? '其他终端'}** 处理，全局同步消警）`,
    );
    await this.patchFeishuCard(ref.messageId, updatedCard);
  }

  async handleIncomingFeishuMessage(data: Record<string, unknown>): Promise<void> {
    const message = (data.message ?? {}) as Record<string, unknown>;
    const chatId = String(message.chat_id ?? '');
    const msgType = String(message.message_type ?? 'text');
    const messageId = String(message.message_id ?? '');
    const contentRaw = String(message.content ?? '{}');

    let contentObj: Record<string, unknown> = {};
    try {
      contentObj = JSON.parse(contentRaw) as Record<string, unknown>;
    } catch {
      contentObj = {};
    }

    let envelope: InboundEnvelope | null = null;

    if (msgType === 'text' || msgType === 'post' || msgType === 'merge_forward') {
      const text = String(contentObj.text ?? contentObj.title ?? contentRaw);
      envelope = {
        requestId: `feishu_${messageId || crypto.randomUUID().slice(0, 8)}`,
        channel: 'feishu',
        inputModality: 'text',
        text,
        sourceMeta: { chatId, messageId, msgType },
      };
    } else if (msgType === 'audio' && contentObj.file_key) {
      const opusBytes = await this.downloadFeishuResource(messageId, String(contentObj.file_key));
      if (opusBytes) {
        envelope = {
          requestId: `feishu_audio_${messageId}`,
          channel: 'feishu',
          inputModality: 'audio',
          audioBufferBase64: opusBytes.toString('base64'),
          audioFormat: 'opus',
          sourceMeta: { chatId, messageId },
        };
      }
    }

    if (!envelope) return;

    const reply = await this.processInbound(envelope);
    if (reply.task && chatId) {
      this.taskChatMap.set(reply.task.taskId, chatId);
    }

    if (!chatId) return;

    if (reply.outputModality === 'speak' && this.config.enable_native_voice_bubble && reply.spokenText) {
      const { audioBuffer } = await this.voiceEngine.synthesizeFull(reply.spokenText, 110);
      const opus = await this.voiceEngine.transcodeToOpus(audioBuffer);
      const fileKey = await this.uploadFeishuOpus(opus.buffer, opus.durationMs);
      if (fileKey) {
        await this.sendFeishuMessage(
          chatId,
          'audio',
          JSON.stringify({ file_key: fileKey, duration: opus.durationMs }),
        );
      }
      // Mandatory 2-line text fallback alongside voice bubble
      await this.sendFeishuMessage(chatId, 'text', JSON.stringify({ text: reply.twoLineFallbackText }));
    } else if (reply.task) {
      await this.sendFeishuMessage(
        chatId,
        'interactive',
        JSON.stringify(this.buildStepOrResultCard(reply.task)),
      );
    } else {
      await this.sendFeishuMessage(chatId, 'text', JSON.stringify({ text: reply.textReply }));
    }
  }

  async handleCardActionTrigger(data: Record<string, unknown>): Promise<Record<string, unknown>> {
    const action = (data.action ?? {}) as Record<string, unknown>;
    const val = (action.value ?? {}) as Record<string, unknown>;
    const interactionId = String(val.interactionId ?? '');
    const decision = val.decision === 'deny' ? 'deny' : 'allow';

    if (!interactionId) {
      return { toast: { type: 'warning', content: '无效的审批卡片参数' } };
    }

    const res = await this.hitlHandler.onCardDecision(interactionId, decision);
    if (!res.wonLock) {
      return {
        toast: { type: 'info', content: '该请求已在其他终端处理完毕' },
      };
    }

    return {
      toast: {
        type: 'success',
        content: decision === 'allow' ? '已批准放行' : '已驳回操作',
      },
      ...(res.record
        ? {
            card: {
              type: 'raw',
              data: this.buildHitlCard(
                res.record,
                decision === 'allow' ? '✅ 已在飞书批准' : '🚫 已在飞书驳回',
              ),
            },
          }
        : {}),
    };
  }

  // ==========================================================================
  // Feishu Open API Helpers
  // ==========================================================================

  private async getTenantAccessToken(): Promise<string | null> {
    if (this.tenantToken && Date.now() < this.tenantTokenExpiresAt) {
      return this.tenantToken;
    }
    try {
      const res = await fetch(
        'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            app_id: this.config.app_id,
            app_secret: this.config.app_secret,
          }),
        },
      );
      if (!res.ok) return null;
      const data = (await res.json()) as { tenant_access_token?: string; expire?: number };
      if (!data.tenant_access_token) return null;
      this.tenantToken = data.tenant_access_token;
      this.tenantTokenExpiresAt = Date.now() + ((data.expire ?? 7200) - 120) * 1000;
      return this.tenantToken;
    } catch {
      return null;
    }
  }

  private async sendFeishuMessage(
    chatId: string,
    msgType: 'text' | 'interactive' | 'audio',
    contentJson: string,
  ): Promise<string | null> {
    const token = await this.getTenantAccessToken();
    if (!token) return null;
    try {
      const res = await fetch(
        'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            receive_id: chatId,
            msg_type: msgType,
            content: contentJson,
          }),
        },
      );
      if (!res.ok) return null;
      const data = (await res.json()) as { data?: { message_id?: string } };
      return data.data?.message_id ?? null;
    } catch {
      return null;
    }
  }

  private async patchFeishuCard(messageId: string, card: Record<string, unknown>): Promise<void> {
    const token = await this.getTenantAccessToken();
    if (!token) return;
    await fetch(`https://open.feishu.cn/open-apis/im/v1/messages/${messageId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ content: JSON.stringify(card) }),
    }).catch(() => undefined);
  }

  private async downloadFeishuResource(messageId: string, fileKey: string): Promise<Buffer | null> {
    const token = await this.getTenantAccessToken();
    if (!token) return null;
    try {
      const res = await fetch(
        `https://open.feishu.cn/open-apis/im/v1/messages/${messageId}/resources/${fileKey}?type=file`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      if (!res.ok) return null;
      return Buffer.from(await res.arrayBuffer());
    } catch {
      return null;
    }
  }

  private async uploadFeishuOpus(opusBytes: Buffer, durationMs: number): Promise<string | null> {
    const token = await this.getTenantAccessToken();
    if (!token) return null;
    try {
      const form = new FormData();
      form.append('file_type', 'opus');
      form.append('file_name', 'dva-voice-brief.opus');
      form.append('duration', String(durationMs));
      form.append('file', new Blob([new Uint8Array(opusBytes)], { type: 'audio/opus' }), 'dva-voice-brief.opus');

      const res = await fetch('https://open.feishu.cn/open-apis/im/v1/files', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { data?: { file_key?: string } };
      return data.data?.file_key ?? null;
    } catch {
      return null;
    }
  }
}
