import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import {
  NETWORK_SAFETY_PROMPT,
  withoutNetworkSafetyPrefix,
  type AgentDriver,
  type AgentKind,
  type DriverCapabilityDescriptor,
  type DriverHealthReport,
  type DriverStartTurnInput,
  type DriverTurnResult,
  type NodeDriverConfig,
} from '@dva/protocol';

const execAsync = promisify(exec);

const CANDIDATE_LOCAL_PROXY_PORTS = [7897, 7890, 6152, 1087, 10808, 1080];

export function probeLocalTcpPort(port: number, host: string = '127.0.0.1', timeoutMs: number = 250): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    sock.connect(port, host);
  });
}

/**
 * Built-in Direct-Connect Rescue & Execution Driver (`@dva/driver-builtin`).
 * - Operates directly over domestic/intranet HTTPS (Doubao Volcengine Ark / DeepSeek API)
 *   without relying on local foreign-proxy ports.
 * - When invoked as a rescue agent after a primary tool (`codex` / `antigravity`) hits a network
 *   error, first diagnoses local proxy ports (`7897`, `7890`, `6152`, etc.) to repair the proxy
 *   configuration (`[NETWORK_REPAIRED]`), or seamlessly takes over task execution with local tools.
 */
export class BuiltinDirectRescueDriver implements AgentDriver {
  public readonly agentKind: AgentKind;
  private readonly cancelled = new Set<string>();

  constructor(
    private readonly config: NodeDriverConfig,
    agentKind: AgentKind = 'doubao-rescue',
  ) {
    this.agentKind = agentKind;
  }

  private get baseUrl(): string {
    return (this.config.base_url || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
  }

  private get apiKey(): string {
    return (this.config.api_key || '').trim();
  }

  private get modelName(): string {
    return this.config.model || 'deepseek-chat';
  }

  async getDescriptor(): Promise<DriverCapabilityDescriptor> {
    return {
      agentKind: this.agentKind,
      enabled: this.config.enabled,
      healthy: Boolean(this.apiKey),
      supportsResume: false,
      supportsSteer: false,
      supportsFork: false,
      supportsNativePlan: true,
      voiceAliases: this.config.voice_aliases ?? ['豆包', '豆包工作', 'doubao'],
      capabilitiesTags: this.config.capabilities_tags ?? ['rescue', 'network-repair', 'direct-fallback'],
      version: 'builtin-1.0',
    };
  }

  async doctor(): Promise<DriverHealthReport> {
    return {
      healthy: true,
      version: 'builtin-1.0',
      authenticated: Boolean(this.apiKey),
      detail: this.apiKey
        ? `Built-in direct rescue driver ready (${this.baseUrl} · ${this.modelName})`
        : `Built-in network self-healer active (set api_key for Doubao/DeepSeek full task takeover)`,
    };
  }

  async interrupt(sessionRefId: string): Promise<boolean> {
    this.cancelled.add(sessionRefId);
    return true;
  }

  async runTurn(input: DriverStartTurnInput): Promise<DriverTurnResult> {
    const isNetworkRescue = input.prompt.includes('[DVA_RESCUE_MODE]');
    if (isNetworkRescue) {
      const repairAttempt = await this.diagnoseAndRepairLocalProxy(input);
      if (repairAttempt.repaired) {
        return {
          nativeSessionId: `rescue_${Date.now()}`,
          status: 'done',
          finalSummaryMd: `[NETWORK_REPAIRED] ${repairAttempt.repairedProxyUrl}\n${repairAttempt.summary}`,
        };
      }
    }

    if (!this.apiKey) {
      return {
        nativeSessionId: `rescue_${Date.now()}`,
        status: 'failed',
        finalSummaryMd:
          '本机外网代理端口均不可达，且内置救急驱动尚未配置豆包/DeepSeek API Key，暂时无法直接代班执行。',
        errorMessage: 'Rescue driver API key not configured',
      };
    }

    return this.runDirectToolLoop(input);
  }

  /**
   * Step 1 of Rescue: Inspects local proxy environment & live proxy ports on macOS/Linux.
   * If `HTTP_PROXY` points to a dead port (e.g. 7897 closed) while another local proxy port
   * (e.g. 7890 / 6152) is alive — or if clearing a stale proxy env restores connectivity —
   * returns the repaired proxy configuration so `dva-client` can immediately retry `codex`!
   */
  private async diagnoseAndRepairLocalProxy(
    input: DriverStartTurnInput,
  ): Promise<{ repaired: boolean; repairedProxyUrl: string; summary: string }> {
    input.callbacks.onNativePlanUpdated([
      { title: '扫描本机代理端口与环境变量冲突', status: 'in_progress' },
      { title: '验证可用代理或直连恢复方案', status: 'pending' },
    ]);

    const currentProxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';
    let currentPort: number | null = null;
    try {
      if (currentProxy) {
        currentPort = Number(new URL(currentProxy).port) || null;
      }
    } catch {
      currentPort = null;
    }

    const currentAlive = currentPort ? await probeLocalTcpPort(currentPort) : false;

    for (const candidatePort of CANDIDATE_LOCAL_PROXY_PORTS) {
      if (candidatePort === currentPort && currentAlive) continue;
      const alive = await probeLocalTcpPort(candidatePort);
      if (alive) {
        const proxyUrl = `http://127.0.0.1:${candidatePort}`;
        input.callbacks.onNativePlanUpdated([
          { title: '扫描本机代理端口与环境变量冲突', status: 'done' },
          { title: `已发现存活代理端口 ${proxyUrl}，回切主力工具重跑`, status: 'done' },
        ]);
        return {
          repaired: true,
          repairedProxyUrl: proxyUrl,
          summary: `发现可连接的本机端口 ${proxyUrl}，建议仅在目标子进程中重试。`,
        };
      }
    }

    // If an old dead HTTP_PROXY was set in env and ALL proxy ports are closed (e.g. switched to Feilian direct),
    // clearing the stale proxy env allows direct connectivity!
    if (currentPort && !currentAlive) {
      return {
        repaired: true,
        repairedProxyUrl: 'DIRECT',
        summary: `原代理端口不可达，建议仅在目标子进程中直连重试。`,
      };
    }

    return {
      repaired: false,
      repairedProxyUrl: '',
      summary: '本机候选代理端口未发现可替换通路，转由直连救急模型承接任务。',
    };
  }

  /**
   * Step 2 of Rescue (or Direct Dispatch): Executes the coding/troubleshooting task directly
   * via Doubao Ark / DeepSeek OpenAI-compatible function calling.
   */
  private async runDirectToolLoop(input: DriverStartTurnInput): Promise<DriverTurnResult> {
    const cleanEnv = { ...process.env };
    delete cleanEnv.HTTP_PROXY;
    delete cleanEnv.HTTPS_PROXY;
    delete cleanEnv.ALL_PROXY;
    delete cleanEnv.http_proxy;
    delete cleanEnv.https_proxy;
    delete cleanEnv.all_proxy;
    cleanEnv.NO_PROXY = '*';

    const contextBlocks = [
      `当前项目工作目录: ${input.cwd}`,
      input.projectMemoryMd ? `项目长期避坑记忆 (.dva/memory.md):\n${input.projectMemoryMd}` : '',
      input.handoffMd ? `上一轮交接摘要 (.dva/handoff.md):\n${input.handoffMd}` : '',
      input.sharedAgentNotesMd ? `跨端共享笔记 (agent-notes.md):\n${input.sharedAgentNotesMd}` : '',
      input.sharedContractMd ? `共享接口契约:\n${input.sharedContractMd}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    const messages: Array<Record<string, unknown>> = [
      {
        role: 'system',
        content: [
          NETWORK_SAFETY_PROMPT,
          '你是 D.va 客户端直连执行与救急 Agent（支持豆包/DeepSeek）。',
          '你可以使用本地工具读取文件、写入文件或运行命令来直接完成用户的开发或网络排障需求，最后输出清晰的 Markdown 结果总结。',
          contextBlocks,
        ].join('\n\n'),
      },
      {
        role: 'user',
        content: withoutNetworkSafetyPrefix(input.prompt).replace('[DVA_RESCUE_MODE]', '').trim(),
      },
    ];

    const tools = [
      {
        type: 'function',
        function: {
          name: 'read_file',
          description: 'Read a UTF-8 file relative to workspace cwd',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'write_file',
          description: 'Write content to a file inside workspace cwd',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' }, content: { type: 'string' } },
            required: ['path', 'content'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'run_command',
          description: 'Execute a shell command in workspace cwd',
          parameters: {
            type: 'object',
            properties: { command: { type: 'string' } },
            required: ['command'],
          },
        },
      },
    ];

    for (let step = 0; step < 6; step++) {
      if (this.cancelled.has(input.sessionRefId)) {
        this.cancelled.delete(input.sessionRefId);
        return {
          nativeSessionId: `builtin_${input.sessionRefId}`,
          status: 'parked',
          finalSummaryMd: '直连救急 Agent 已按指令中止。',
        };
      }

      const res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.modelName,
          messages,
          tools,
          temperature: 0.1,
        }),
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        throw new Error(`Direct rescue LLM HTTP ${res.status}: ${errBody.slice(0, 160)}`);
      }

      const data = (await res.json()) as {
        choices?: Array<{
          message?: {
            role?: string;
            content?: string | null;
            tool_calls?: Array<{
              id: string;
              function: { name: string; arguments: string };
            }>;
          };
        }>;
      };

      const msg = data.choices?.[0]?.message;
      if (!msg) break;
      messages.push(msg as Record<string, unknown>);

      if (msg.content) {
        input.callbacks.onStreamChunk('stdout', msg.content + '\n');
      }

      if (!msg.tool_calls || msg.tool_calls.length === 0) {
        return {
          nativeSessionId: `builtin_${input.sessionRefId}`,
          status: 'done',
          finalSummaryMd: msg.content?.trim() || '直连救急 Agent 已完成任务。',
        };
      }

      for (const tc of msg.tool_calls) {
        const fnName = tc.function.name;
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
        } catch {
          args = {};
        }

        let toolResult = '';
        if (fnName === 'read_file') {
          const target = path.resolve(input.cwd, String(args.path ?? ''));
          input.callbacks.onToolActivity(`读取文件 ${path.basename(target)}`);
          if (!target.startsWith(path.resolve(input.cwd))) {
            toolResult = 'Error: path outside workspace';
          } else if (!fs.existsSync(target)) {
            toolResult = 'Error: file not found';
          } else {
            toolResult = fs.readFileSync(target, 'utf8').slice(0, 12_000);
          }
        } else if (fnName === 'write_file') {
          const target = path.resolve(input.cwd, String(args.path ?? ''));
          if (!target.startsWith(path.resolve(input.cwd))) {
            toolResult = 'Error: path outside workspace';
          } else {
            const decision = await input.callbacks.onRequestInteraction({
              kind: 'patch_approval',
              riskLevel: 'medium',
              payload: {
                summary: `救急 Agent 请求写入文件 ${String(args.path)}`,
                unifiedDiff: `+++ b/${String(args.path)}\n` + String(args.content ?? '').split('\n').map((l) => `+${l}`).join('\n'),
              },
            });
            if (decision.action === 'allow' || decision.action === 'allow_session') {
              fs.mkdirSync(path.dirname(target), { recursive: true });
              fs.writeFileSync(target, String(args.content ?? ''), 'utf8');
              toolResult = 'File written successfully.';
            } else {
              toolResult = 'Denied by user.';
            }
          }
        } else if (fnName === 'run_command') {
          const cmd = String(args.command ?? '');
          const decision = await input.callbacks.onRequestInteraction({
            kind: 'command_approval',
            riskLevel: 'medium',
            payload: { command: cmd, cwd: input.cwd },
          });
          if (decision.action === 'allow' || decision.action === 'allow_session') {
            input.callbacks.onToolActivity(`执行命令 ${cmd.slice(0, 40)}`);
            try {
              const { stdout, stderr } = await execAsync(cmd, {
                cwd: input.cwd,
                env: cleanEnv,
                timeout: 20_000,
              });
              toolResult = `${stdout}\n${stderr}`.trim().slice(0, 8000) || '(exit 0)';
            } catch (err) {
              toolResult = err instanceof Error ? err.message : String(err);
            }
          } else {
            toolResult = 'Command denied by user.';
          }
        }

        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: toolResult,
        });
      }
    }

    return {
      nativeSessionId: `builtin_${input.sessionRefId}`,
      status: 'done',
      finalSummaryMd: '直连救急 Agent 已完成多步执行。',
    };
  }
}
