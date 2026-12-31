import net from 'node:net';
import crypto from 'node:crypto';
import {
  createRpcNotification,
  createRpcRequest,
  createRpcResponse,
  expandHomePath,
  isRpcRequest,
  isRpcResponse,
  type ChecklistItem,
  type ExternalRuntimeStartParams,
  type InteractionDecision,
  type InteractionKind,
  type JsonRpcMessage,
  type RiskLevel,
} from '@dva/protocol';

export interface DshSessionControllerAdapter {
  startOrSendSession: (params: {
    sessionId?: string;
    cwd: string;
    prompt: string;
    onPlan?: (steps: ChecklistItem[]) => void;
    onOutput?: (chunk: string) => void;
    askApproval?: (kind: InteractionKind, risk: RiskLevel, payload: Record<string, unknown>) => Promise<InteractionDecision>;
  }) => Promise<{ sessionId: string; summaryMd: string }>;
  interruptSession?: (sessionId: string) => Promise<void>;
}

export interface DshBridgePluginConfig {
  runtimeSocket?: string;
  agentKind?: string;
  version?: string;
}

/**
 * Cordis-compatible runtime bridge connecting `dsh web` (or any custom agent) to `~/.dva/runtime.sock`.
 */
export class DshRuntimeSocketBridge {
  private socket: net.Socket | null = null;
  private buffer = '';
  private readonly pendingRpc = new Map<string, (val: unknown) => void>();

  constructor(
    private readonly controller: DshSessionControllerAdapter,
    private readonly config: DshBridgePluginConfig = {},
  ) {}

  async connect(): Promise<void> {
    const sockPath = expandHomePath(this.config.runtimeSocket || '~/.dva/runtime.sock');
    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection(sockPath, () => {
        this.socket = sock;
        void this.sendRequest('runtime.hello', {
          agentKind: this.config.agentKind || 'dsh',
          version: this.config.version || '0.1.0',
          supportsResume: true,
          supportsSteer: true,
          supportsFork: false,
          supportsNativePlan: true,
          voiceAliases: ['dsh', '深度求索'],
          capabilitiesTags: ['research', 'harness'],
        }).then(() => resolve(), reject);
      });

      sock.once('error', reject);
      sock.on('data', (chunk) => {
        this.buffer += chunk.toString('utf8');
        let idx: number;
        while ((idx = this.buffer.indexOf('\n')) !== -1) {
          const line = this.buffer.slice(0, idx).trim();
          this.buffer = this.buffer.slice(idx + 1);
          if (line) void this.handleLine(line);
        }
      });
    });
  }

  disconnect(): void {
    this.socket?.destroy();
    this.socket = null;
  }

  private async handleLine(line: string): Promise<void> {
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(line) as JsonRpcMessage;
    } catch {
      return;
    }

    if (isRpcResponse(msg)) {
      const cb = this.pendingRpc.get(String(msg.id));
      if (cb) {
        this.pendingRpc.delete(String(msg.id));
        cb('result' in msg ? msg.result : null);
      }
      return;
    }

    if (isRpcRequest(msg)) {
      if (msg.method === 'session.start' || msg.method === 'session.send') {
        const params = msg.params as ExternalRuntimeStartParams;
        this.writeFrame(createRpcResponse(msg.id, { accepted: true }));
        void this.runControllerTurn(params);
        return;
      }

      if (msg.method === 'session.interrupt') {
        const p = msg.params as { nativeSessionId: string };
        await this.controller.interruptSession?.(p.nativeSessionId);
        this.writeFrame(createRpcResponse(msg.id, { interrupted: true }));
      }
    }
  }

  private async runControllerTurn(params: ExternalRuntimeStartParams): Promise<void> {
    try {
      const res = await this.controller.startOrSendSession({
        sessionId: params.nativeSessionId,
        cwd: params.cwd,
        prompt: params.prompt,
        onPlan: (steps) => {
          this.writeFrame(
            createRpcNotification('session.plan', {
              sessionRefId: params.sessionRefId,
              steps,
            }),
          );
        },
        onOutput: (chunk) => {
          this.writeFrame(
            createRpcNotification('session.stream', {
              sessionRefId: params.sessionRefId,
              stream: 'stdout',
              chunk,
            }),
          );
        },
        askApproval: async (kind, riskLevel, payload) => {
          const resp = (await this.sendRequest('interaction.ask', {
            sessionRefId: params.sessionRefId,
            taskId: params.taskId,
            kind,
            riskLevel,
            payload,
          })) as { decision: InteractionDecision };
          return resp.decision;
        },
      });

      this.writeFrame(
        createRpcNotification('session.result', {
          sessionRefId: params.sessionRefId,
          nativeSessionId: res.sessionId,
          status: 'done',
          finalSummaryMd: res.summaryMd,
        }),
      );
    } catch (err) {
      this.writeFrame(
        createRpcNotification('session.result', {
          sessionRefId: params.sessionRefId,
          nativeSessionId: params.nativeSessionId || params.sessionRefId,
          status: 'failed',
          finalSummaryMd: `DSH 执行异常：${err instanceof Error ? err.message : String(err)}`,
          errorMessage: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }

  private sendRequest(method: string, params: unknown): Promise<unknown> {
    const id = `dsh_${crypto.randomUUID().slice(0, 10)}`;
    return new Promise((resolve) => {
      this.pendingRpc.set(id, resolve);
      this.writeFrame(createRpcRequest(id, method, params));
    });
  }

  private writeFrame(frame: unknown): void {
    if (this.socket && !this.socket.destroyed) {
      this.socket.write(JSON.stringify(frame) + '\n');
    }
  }
}

// Standard Cordis Plugin Entry (`export const name` + `export function apply(ctx, config)`)
export const name = 'dva-bridge';

export interface CordisLikeContext {
  on?: (event: string, listener: () => void) => void;
  dsh?: {
    sessionController?: DshSessionControllerAdapter;
  };
}

export function apply(ctx: CordisLikeContext, config: DshBridgePluginConfig = {}): DshRuntimeSocketBridge | null {
  const controller = ctx.dsh?.sessionController;
  if (!controller) return null;

  const bridge = new DshRuntimeSocketBridge(controller, config);
  void bridge.connect().catch(() => undefined);
  ctx.on?.('dispose', () => bridge.disconnect());
  return bridge;
}
