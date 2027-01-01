import { loginWorkBuddy } from './workbuddy-auth.js';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

const DEFAULT_WORKBUDDY_CLI =
  '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy';

export function detectWorkBuddyBinary(configured?: string): string | null {
  if (configured) {
    const exp = expandHomePath(configured);
    if (exp.includes('/')) {
      return fs.existsSync(exp) ? exp : null;
    }
    for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      const candidate = path.join(dir, exp);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  if (fs.existsSync(DEFAULT_WORKBUDDY_CLI)) {
    return DEFAULT_WORKBUDDY_CLI;
  }
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, 'codebuddy');
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function resolveWorkBuddyNodeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: process.env.HOME || os.homedir(),
    CODEBUDDY_FORCE_LITE_WB_BUNDLE: '1',
  };
  const wbBinDir = path.join(os.homedir(), '.workbuddy', 'binaries', 'node', 'bin');
  const wbRootBin = path.join(os.homedir(), '.workbuddy', 'binaries');
  const extraPaths = [wbBinDir, wbRootBin].filter((p) => fs.existsSync(p));
  if (extraPaths.length > 0) {
    env.PATH = [...extraPaths, env.PATH || ''].filter(Boolean).join(path.delimiter);
  }
  return env;
}

/**
 * WorkBuddy Local Agent Driver (`codebuddy -p --output-format stream-json`).
 * Direct domestic network connection (`www.workbuddy.cn`), capable of acting as both
 * Client Manager (`readOnly` planning/contract) and isolated Worktree Worker.
 */
export class WorkBuddyStreamJsonDriver implements AgentDriver {
  public readonly supportsIsolatedRetry = true;
  public readonly agentKind = 'workbuddy' as const;
  private readonly runningProcs = new Map<string, ChildProcess>();
  private cachedHealth: { expiresAt: number; report: DriverHealthReport } | null = null;

  constructor(private readonly config: NodeDriverConfig) {}

  private relayKey?: string;
  private relayAuthenticated = false;

  async startAuth(ctx: import('@dva/protocol').AuthContext) {
    const bin = detectWorkBuddyBinary(this.config.binary);
    if (!bin || !this.config.enabled) return false;
    const result = await loginWorkBuddy(bin, resolveWorkBuddyNodeEnv(), ctx);
    if (!result.ok || ctx.signal.aborted) return false;
    this.relayKey = result.key;
    this.relayAuthenticated = true;
    this.cachedHealth = null;
    return true;
  }

  async getDescriptor(): Promise<DriverCapabilityDescriptor> {
    const health = await this.doctor();
    return {
      agentKind: 'workbuddy',
      enabled: this.config.enabled,
      healthy: health.healthy,
      supportsResume: true,
      supportsSteer: false,
      supportsFork: true,
      supportsNativePlan: true,
      voiceAliases: this.config.voice_aliases ?? ['workbuddy', 'codebuddy', '工友'],
      capabilitiesTags: this.config.capabilities_tags ?? ['direct-cn', 'coding', 'docs', 'manager'],
      version: health.version,
    };
  }

  async doctor(): Promise<DriverHealthReport> {
    if (this.cachedHealth && Date.now() < this.cachedHealth.expiresAt) {
      return this.cachedHealth.report;
    }
    const bin = detectWorkBuddyBinary(this.config.binary);
    if (!bin) {
      const report: DriverHealthReport = {
        healthy: false,
        detail: '未检测到本机 WorkBuddy CLI',
      };
      this.cachedHealth = { expiresAt: Date.now() + 30_000, report };
      return report;
    }

    const env = resolveWorkBuddyNodeEnv();
    const version = await new Promise<string | undefined>((resolve) => {
      const child = spawn(bin, ['--version'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve(undefined);
      }, 3500);
      child.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
      child.on('error', () => {
        clearTimeout(timer);
        resolve(undefined);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve(code === 0 ? out.trim().split(/\r?\n/).pop()?.trim() : undefined);
      });
    });

    if (!version) {
      const report: DriverHealthReport = {
        healthy: false,
        detail: `WorkBuddy CLI 无法启动 (${bin})`,
      };
      this.cachedHealth = { expiresAt: Date.now() + 30_000, report };
      return report;
    }

    // Check local auth credentials under ~/.codebuddy or ~/.workbuddy so we don't spawn full LLM turn on every heartbeat
    const home = env.HOME || os.homedir();
    const authCandidates = [
      path.join(home, '.codebuddy', 'auth.json'),
      path.join(home, '.codebuddy', 'credentials.json'),
      path.join(home, '.codebuddy', 'config.json'),
      path.join(home, '.workbuddy', 'auth.json'),
    ];
    let hasSavedToken = Boolean(this.relayAuthenticated || env.CODEBUDDY_API_KEY || this.config.api_key);
    for (const p of authCandidates) {
      try {
        if (fs.existsSync(p)) {
          const raw = fs.readFileSync(p, 'utf8');
          if (/token|apiKey|access_token|session/i.test(raw)) {
            hasSavedToken = true;
            break;
          }
        }
      } catch {
        // ignore
      }
    }

    const report: DriverHealthReport = hasSavedToken
      ? {
          healthy: true,
          version,
          authenticated: true,
          detail: `WorkBuddy (${version}) 已就绪`,
        }
      : {
          healthy: false,
          version,
          authenticated: false,
          detail: `WorkBuddy (${version}) 未完成 CLI 登录 (/login)`,
        };
    this.cachedHealth = { expiresAt: Date.now() + 30_000, report };
    return report;
  }

  async runTurn(input: DriverStartTurnInput): Promise<DriverTurnResult> {
    const bin = detectWorkBuddyBinary(this.config.binary);
    if (!bin) {
      return {
        nativeSessionId: input.nativeSessionId || '',
        status: 'failed',
        finalSummaryMd: '本机未找到 WorkBuddy CLI',
        errorMessage: 'WorkBuddy CLI binary missing',
      };
    }

    const args = ['-p', '--output-format', 'stream-json', '--verbose'];
    if (!input.readOnly) {
      args.push('--dangerously-skip-permissions');
    }
    if (input.nativeSessionId && input.mode && input.mode !== 'new') {
      args.push('--resume', input.nativeSessionId);
      if (input.mode === 'fork') args.push('--fork-session');
    }

    const promptParts: string[] = [];
    if (input.sharedContractMd) {
      promptParts.push(`<SHARED_CONTRACT>\n${input.sharedContractMd}\n</SHARED_CONTRACT>`);
    }
    if (input.projectMemoryMd) {
      promptParts.push(`<PROJECT_MEMORY>\n${input.projectMemoryMd}\n</PROJECT_MEMORY>`);
    }
    if (input.handoffMd && (!input.mode || input.mode === 'new')) {
      promptParts.push(`<HANDOFF>\n${input.handoffMd}\n</HANDOFF>`);
    }
    promptParts.push(input.prompt);
    args.push(promptParts.join('\n\n'));

    const env = agentChildEnv(resolveWorkBuddyNodeEnv(), {}, input.retryRoute);
    const key = this.relayKey || this.config.api_key;
    if (key) env.CODEBUDDY_API_KEY = key;
    if (this.relayKey) {
      delete env.CODEBUDDY_API_KEY_DISABLED;
      delete env.CODEBUDDY_AUTH_TOKEN;
      delete env.AUTH_TOKEN;
    }
    return new Promise<DriverTurnResult>((resolve) => {
      const child = spawn(bin, args, {
        cwd: input.cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.runningProcs.set(input.sessionRefId, child);

      let sessionId = input.nativeSessionId || `wb_${Date.now()}`;
      let finalText = '';
      let errorText = '';
      let buf = '';

      child.stdout.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        let nl: number;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith('{')) continue;
          try {
            const ev = JSON.parse(key ? line.replaceAll(key, '[redacted]') : line) as Record<string, unknown>;
            if (typeof ev.session_id === 'string') sessionId = ev.session_id;
            if (ev.type === 'result') {
              if (ev.is_error && Array.isArray(ev.errors)) {
                errorText = ev.errors.map(String).join('; ');
              } else if (typeof ev.result === 'string') {
                finalText = ev.result;
              }
            } else if (ev.type === 'assistant') {
              this.handleAssistantFrame(ev, input.callbacks, (t) => (finalText = t));
            }
          } catch {
            // ignore non-json mod lines
          }
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        if (!key) input.callbacks.onStreamChunk('stderr', chunk.toString('utf8'));
      });

      child.on('error', (err) => {
        this.runningProcs.delete(input.sessionRefId);
        resolve({
          nativeSessionId: sessionId,
          status: 'failed',
          finalSummaryMd: `WorkBuddy 启动失败：${err.message}`,
          errorMessage: err.message,
        });
      });

      child.on('close', (code) => {
        this.runningProcs.delete(input.sessionRefId);
        const failed = code !== 0 || Boolean(errorText);
        resolve({
          nativeSessionId: sessionId,
          status: failed ? 'failed' : 'done',
          finalSummaryMd:
            finalText.trim() ||
            (failed ? `WorkBuddy 执行失败：${errorText || `退出码 ${code}`}` : 'WorkBuddy 已完成处理。'),
          errorMessage: failed ? errorText || `Exit code ${code}` : null,
        });
      });
    });
  }

  private handleAssistantFrame(
    ev: Record<string, unknown>,
    callbacks: DriverTurnCallbacks,
    onText: (t: string) => void,
  ): void {
    const msg = (ev.message ?? {}) as { content?: Array<Record<string, unknown>> };
    for (const item of msg.content ?? []) {
      if (item.type === 'text' && typeof item.text === 'string') {
        callbacks.onStreamChunk('stdout', item.text);
        onText(item.text);
      } else if (item.type === 'tool_use') {
        const toolName = String(item.name ?? 'tool');
        const toolInput = (item.input ?? {}) as Record<string, unknown>;
        if (toolName === 'TodoWrite' && Array.isArray(toolInput.todos)) {
          const steps: ChecklistItem[] = (
            toolInput.todos as Array<{ content?: string; status?: string }>
          ).map((t) => ({
            title: String(t.content ?? '步骤'),
            status:
              t.status === 'completed'
                ? 'done'
                : t.status === 'in_progress'
                  ? 'in_progress'
                  : 'pending',
          }));
          callbacks.onNativePlanUpdated(steps);
        } else {
          callbacks.onToolActivity(`WorkBuddy 调用工具 ${toolName}`);
        }
      }
    }
  }

  async interrupt(sessionRefId: string): Promise<boolean> {
    const proc = this.runningProcs.get(sessionRefId);
    if (!proc) return false;
    proc.kill('SIGINT');
    this.runningProcs.delete(sessionRefId);
    return true;
  }

  async dispose(): Promise<void> {
    this.relayKey = undefined;
    this.relayAuthenticated = false;
    this.cachedHealth = null;
    for (const proc of this.runningProcs.values()) {
      proc.kill('SIGTERM');
    }
    this.runningProcs.clear();
  }
}
