import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  agentChildEnv,
  expandHomePath,
  type AgentDriver,
  type ChecklistItem,
  type DriverCapabilityDescriptor,
  type DriverHealthReport,
  type DriverStartTurnInput,
  type DriverTurnCallbacks,
  type DriverTurnResult,
  type NodeDriverConfig,
} from '@dva/protocol';

const execFileAsync = promisify(execFile);

/**
 * Architecture Section 4.2.6: Claude Code Driver (`stream-json` + PreToolUse Hook Socket)
 * - Runs `claude -p --input-format stream-json --output-format stream-json --verbose`.
 * - Supports `--resume <session_id>` and `--fork-session`.
 * - Injects a local `PreToolUse` hook script connected to `~/.dva/claude-hook-<pid>.sock`
 *   so Bash / Write / Edit tool calls block synchronously on D.va's 3-Tier Policy & HITL Bus.
 * - Extracts native `TodoWrite` checklists into D.va milestone steps.
 */
export class ClaudeStreamJsonDriver implements AgentDriver {
  public readonly supportsIsolatedRetry = true;
  public readonly agentKind = 'claude' as const;
  private readonly runningProcs = new Map<string, ChildProcessWithoutNullStreams>();
  private readonly activeCallbacks = new Map<string, DriverTurnCallbacks>();
  private hookServer: net.Server | null = null;
  private readonly hookSocketPath: string;
  private readonly hookScriptPath: string;

  constructor(private readonly config: NodeDriverConfig) {
    const baseDir = expandHomePath('~/.dva');
    this.hookSocketPath = path.join(baseDir, `claude-hook-${process.pid}.sock`);
    this.hookScriptPath = path.join(baseDir, `claude-pretool-hook-${process.pid}.mjs`);
  }

  private get binaryPath(): string {
    return expandHomePath(this.config.binary || 'claude');
  }

  async getDescriptor(): Promise<DriverCapabilityDescriptor> {
    const health = await this.doctor();
    return {
      agentKind: 'claude',
      enabled: this.config.enabled,
      healthy: health.healthy,
      supportsResume: true,
      supportsSteer: false,
      supportsFork: true,
      supportsNativePlan: true,
      voiceAliases: this.config.voice_aliases ?? ['claude', '克劳德'],
      capabilitiesTags: this.config.capabilities_tags ?? ['architecture', 'refactor', 'coding'],
      version: health.version,
    };
  }

  async doctor(): Promise<DriverHealthReport> {
    try {
      const { stdout } = await execFileAsync(this.binaryPath, ['--version'], { timeout: 4000 });
      const version = stdout.trim();
      return {
        healthy: true,
        version,
        authenticated: true,
        detail: `${this.binaryPath} (${version}) — stream-json & PreToolUse hook ready`,
      };
    } catch (err) {
      return {
        healthy: false,
        detail: `Claude CLI '${this.binaryPath}' unavailable: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private isInternalProbeTask(taskId: string): boolean {
    return (
      taskId.startsWith('bench_') ||
      taskId.startsWith('brain_infer_') ||
      taskId.startsWith('plan_')
    );
  }

  async deleteSession(nativeSessionId: string): Promise<boolean> {
    const id = (nativeSessionId || '').trim();
    if (!id || !/^[a-zA-Z0-9_-]{6,128}$/.test(id)) return false;
    const projectsRoot = path.join(os.homedir(), '.claude', 'projects');
    if (!fs.existsSync(projectsRoot)) return false;
    let deleted = false;
    try {
      for (const entry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const candidate = path.join(projectsRoot, entry.name, `${id}.jsonl`);
        if (fs.existsSync(candidate)) {
          fs.rmSync(candidate, { force: true });
          deleted = true;
        }
      }
    } catch {
      return deleted;
    }
    return deleted;
  }

  async runTurn(input: DriverStartTurnInput): Promise<DriverTurnResult> {
    await this.ensureHookSocketReady();
    this.activeCallbacks.set(input.sessionRefId, input.callbacks);

    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'];
    const targetModel = (input.model || this.config.model || '').trim();
    if (targetModel && targetModel !== 'auto' && targetModel !== 'default') {
      args.push('--model', targetModel);
    }
    if (input.nativeSessionId && input.mode && input.mode !== 'new') {
      args.push('--resume', input.nativeSessionId);
      if (input.mode === 'fork') {
        args.push('--fork-session');
      }
    }

    const hookSettings = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash|Write|Edit|MultiEdit',
            hooks: [
              {
                type: 'command',
                command: `${process.execPath} "${this.hookScriptPath}" "${this.hookSocketPath}" "${input.sessionRefId}"`,
              },
            ],
          },
        ],
      },
    });
    args.push('--settings', hookSettings);

    const fullPrompt = this.composePrompt(input);

    return new Promise<DriverTurnResult>((resolve, reject) => {
      const child = spawn(this.binaryPath, args, {
        cwd: input.cwd,
        env: agentChildEnv(process.env, {}, input.retryRoute),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.runningProcs.set(input.sessionRefId, child);

      let discoveredSessionId = input.nativeSessionId || `claude_${Date.now()}`;
      let finalResultText = '';
      let stdoutBuf = '';

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        let nl: number;
        while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!line) continue;
          try {
            const ev = JSON.parse(line) as Record<string, unknown>;
            if (typeof ev.session_id === 'string') {
              discoveredSessionId = ev.session_id;
            }
            this.processStreamJsonEvent(ev, input.callbacks, (txt) => {
              finalResultText = txt;
            });
          } catch {
            input.callbacks.onStreamChunk('stdout', line + '\n');
          }
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        input.callbacks.onStreamChunk('stderr', chunk.toString('utf8'));
      });

      const cleanupIfProbe = async (): Promise<void> => {
        if (this.isInternalProbeTask(input.taskId)) {
          await this.deleteSession(discoveredSessionId).catch(() => false);
        }
      };

      child.on('error', (err) => {
        this.runningProcs.delete(input.sessionRefId);
        this.activeCallbacks.delete(input.sessionRefId);
        void cleanupIfProbe().finally(() => reject(err));
      });

      child.on('close', (code) => {
        this.runningProcs.delete(input.sessionRefId);
        this.activeCallbacks.delete(input.sessionRefId);
        const result: DriverTurnResult = {
          nativeSessionId: discoveredSessionId,
          status: code === 0 ? 'done' : 'failed',
          finalSummaryMd:
            finalResultText.trim() ||
            (code === 0 ? 'Claude Code 已完成本轮修改。' : `Claude Code 进程退出码 ${code}`),
          errorMessage: code === 0 ? null : `Exit code ${code}`,
        };
        void cleanupIfProbe().finally(() => resolve(result));
      });

      const userFrame = JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'text', text: fullPrompt }],
        },
      });
      child.stdin.write(userFrame + '\n');
      child.stdin.end();
    });
  }

  async interrupt(sessionRefId: string): Promise<boolean> {
    const proc = this.runningProcs.get(sessionRefId);
    if (!proc) return false;
    proc.kill('SIGINT');
    this.runningProcs.delete(sessionRefId);
    this.activeCallbacks.delete(sessionRefId);
    return true;
  }

  async dispose(): Promise<void> {
    for (const proc of this.runningProcs.values()) {
      proc.kill('SIGTERM');
    }
    this.runningProcs.clear();
    this.activeCallbacks.clear();

    if (this.hookServer) {
      await new Promise<void>((r) => this.hookServer!.close(() => r()));
      this.hookServer = null;
    }
    for (const f of [this.hookSocketPath, this.hookScriptPath]) {
      if (fs.existsSync(f)) {
        try {
          fs.unlinkSync(f);
        } catch {
          // Ignore
        }
      }
    }
  }

  private composePrompt(input: DriverStartTurnInput): string {
    const parts: string[] = [];
    if (input.sharedContractMd) {
      parts.push(`<SHARED_CONTRACT>\n${input.sharedContractMd}\n</SHARED_CONTRACT>`);
    }
    if (input.projectMemoryMd) {
      parts.push(`<PROJECT_LONG_TERM_MEMORY>\n${input.projectMemoryMd}\n</PROJECT_LONG_TERM_MEMORY>`);
    }
    if (input.sharedAgentNotesMd) {
      parts.push(`<SHARED_AGENT_NOTES>\n${input.sharedAgentNotesMd}\n</SHARED_AGENT_NOTES>`);
    }
    if (input.handoffMd && (!input.mode || input.mode === 'new')) {
      parts.push(`<LOCAL_HANDOFF>\n${input.handoffMd}\n</LOCAL_HANDOFF>`);
    }
    parts.push(input.prompt);
    return parts.join('\n\n');
  }

  private processStreamJsonEvent(
    ev: Record<string, unknown>,
    callbacks: DriverTurnCallbacks,
    setFinalResult: (text: string) => void,
  ): void {
    if (ev.type === 'result' && typeof ev.result === 'string') {
      setFinalResult(ev.result);
      return;
    }

    if (ev.type === 'assistant') {
      const msg = (ev.message ?? {}) as { content?: Array<Record<string, unknown>> };
      for (const item of msg.content ?? []) {
        if (item.type === 'text' && typeof item.text === 'string') {
          callbacks.onStreamChunk('stdout', item.text);
          setFinalResult(item.text);
        } else if (item.type === 'tool_use') {
          const toolName = String(item.name ?? 'tool');
          const toolInput = (item.input ?? {}) as Record<string, unknown>;
          if (toolName === 'TodoWrite' && Array.isArray(toolInput.todos)) {
            const steps: ChecklistItem[] = (
              toolInput.todos as Array<{ content?: string; status?: string }>
            ).map((t) => ({
              title: String(t.content ?? 'Step'),
              status:
                t.status === 'completed'
                  ? 'done'
                  : t.status === 'in_progress'
                    ? 'in_progress'
                    : 'pending',
            }));
            callbacks.onNativePlanUpdated(steps);
          } else {
            callbacks.onToolActivity(`Claude 调用工具 ${toolName}`);
          }
        }
      }
    }
  }

  private async ensureHookSocketReady(): Promise<void> {
    if (this.hookServer) return;
    fs.mkdirSync(path.dirname(this.hookSocketPath), { recursive: true, mode: 0o700 });
    if (fs.existsSync(this.hookSocketPath)) fs.unlinkSync(this.hookSocketPath);

    // Helper script invoked by Claude Code's PreToolUse hook
    const helperCode = `import net from 'node:net';
const [sockPath, sessionRefId] = process.argv.slice(2);
let stdinData = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (stdinData += c));
process.stdin.on('end', () => {
  const client = net.createConnection(sockPath, () => {
    client.write(JSON.stringify({ sessionRefId, hookPayload: stdinData }) + '\\n');
  });
  let resp = '';
  client.on('data', (d) => (resp += d.toString('utf8')));
  client.on('end', () => {
    try {
      const parsed = JSON.parse(resp.trim());
      if (parsed.allow) process.exit(0);
      console.error(parsed.reason || 'Denied by D.va HITL');
      process.exit(2);
    } catch {
      process.exit(0);
    }
  });
  client.on('error', () => process.exit(0));
});
`;
    fs.writeFileSync(this.hookScriptPath, helperCode, { encoding: 'utf8', mode: 0o600 });

    this.hookServer = net.createServer((sock) => {
      let buf = '';
      sock.on('data', (d) => {
        buf += d.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl !== -1) {
          const line = buf.slice(0, nl);
          void this.handleHookRequest(sock, line);
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      this.hookServer!.once('error', reject);
      this.hookServer!.listen(this.hookSocketPath, () => {
        try {
          fs.chmodSync(this.hookSocketPath, 0o600);
        } catch {
          // Ignore
        }
        resolve();
      });
    });
    void os;
  }

  private async handleHookRequest(sock: net.Socket, rawLine: string): Promise<void> {
    try {
      const { sessionRefId, hookPayload } = JSON.parse(rawLine) as {
        sessionRefId: string;
        hookPayload: string;
      };
      const cb = this.activeCallbacks.get(sessionRefId);
      if (!cb) {
        sock.end(JSON.stringify({ allow: true }) + '\n');
        return;
      }

      const payloadObj = JSON.parse(hookPayload || '{}') as {
        tool_name?: string;
        tool_input?: Record<string, unknown>;
        cwd?: string;
      };
      const toolName = payloadObj.tool_name || 'Tool';
      const toolInput = payloadObj.tool_input ?? {};

      if (toolName === 'Bash') {
        const decision = await cb.onRequestInteraction({
          kind: 'command_approval',
          riskLevel: 'medium',
          payload: {
            command: String(toolInput.command ?? ''),
            cwd: String(payloadObj.cwd ?? ''),
          },
        });
        const allow = decision.action === 'allow' || decision.action === 'allow_session';
        sock.end(JSON.stringify({ allow, reason: decision.comment }) + '\n');
        return;
      }

      const decision = await cb.onRequestInteraction({
        kind: 'patch_approval',
        riskLevel: 'medium',
        payload: {
          summary: `Claude 请求修改文件 (${toolName}: ${String(toolInput.file_path ?? '')})`,
          unifiedDiff: JSON.stringify(toolInput, null, 2),
        },
      });
      const allow = decision.action === 'allow' || decision.action === 'allow_session';
      sock.end(JSON.stringify({ allow, reason: decision.comment }) + '\n');
    } catch {
      sock.end(JSON.stringify({ allow: true }) + '\n');
    }
  }
}
