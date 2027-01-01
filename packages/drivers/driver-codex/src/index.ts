import { execFile, execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { promisify } from 'node:util';
import {
  createRpcNotification,
  createRpcRequest,
  createRpcResponse,
  agentChildEnv,
  NETWORK_SAFETY_PROMPT,
  withoutNetworkSafetyPrefix,
  expandHomePath,
  isRpcNotification,
  isRpcRequest,
  isRpcResponse,
  type AgentDriver,
  type ChecklistItem,
  type DriverCapabilityDescriptor,
  type DriverHealthReport,
  type DriverStartTurnInput,
  type DriverTurnCallbacks,
  type DriverTurnResult,
  type JsonRpcMessage,
  type NodeDriverConfig,
} from '@dva/protocol';

const execFileAsync = promisify(execFile);

interface ActiveCodexTurn {
  threadId: string;
  turnId: string | null;
  sessionRefId: string;
  callbacks: DriverTurnCallbacks;
  accumulatedMessage: string;
  reasoningBuf: string;
  lastReasoningMilestoneAt: number;
  resolve: (res: DriverTurnResult) => void;
  reject: (err: Error) => void;
}

export function parseSemverTuple(verLine: string): number {
  const m = verLine.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return 0;
  return Number(m[1]) * 1_000_000 + Number(m[2]) * 1_000 + Number(m[3]);
}

export function selectHighestSemverBinary(candidates: string[], fallback: string = 'codex'): string {
  let bestBin = fallback;
  let bestScore = -1;
  for (const bin of candidates) {
    try {
      const out = execFileSync(bin, ['--version'], { timeout: 2500 }).toString('utf8').trim();
      const score = parseSemverTuple(out);
      if (score > bestScore) {
        bestScore = score;
        bestBin = bin;
      }
    } catch {
      // ignore unavailable candidate
    }
  }
  return bestBin;
}

/**
 * Architecture Section 4.2.6: Official Codex `app-server` JSON-RPC 2.0 Driver
 * Directly speaks Codex v2 app-server protocol (`initialize`, `thread/start`, `thread/resume`,
 * `thread/fork`, `turn/start`, `turn/steer`, `turn/interrupt`, `turn/plan/updated`,
 * `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`) without PTY scraping.
 */
export class CodexAppServerDriver implements AgentDriver {
  public readonly supportsIsolatedRetry = true;
  public readonly agentKind = 'codex' as const;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<void> | null = null;
  private initialized = false;
  private stdoutBuffer = '';
  private readonly pendingRpc = new Map<
    string,
    { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();
  private readonly turnsByThread = new Map<string, ActiveCodexTurn>();
  private readonly sessionToThread = new Map<string, string>();
  private readonly retries = new Map<string, CodexAppServerDriver>();
  private readonly abortedSessions = new Set<string>();

  private resolvedBinaryCache: string | null = null;

  constructor(private readonly config: NodeDriverConfig) {}

  private get binaryPath(): string {
    if (this.resolvedBinaryCache) return this.resolvedBinaryCache;
    const configured = expandHomePath(this.config.binary || 'codex');
    if (configured !== 'codex' && fs.existsSync(configured)) {
      this.resolvedBinaryCache = configured;
      return configured;
    }

    const candidates = [configured];
    if (process.platform === 'darwin') {
      for (const appCli of [
        '/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex',
        '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
      ]) {
        if (fs.existsSync(appCli)) candidates.push(appCli);
      }
    }

    const bestBin = selectHighestSemverBinary(candidates, configured);
    this.resolvedBinaryCache = bestBin;
    return bestBin;
  }

  async getDescriptor(): Promise<DriverCapabilityDescriptor> {
    const health = await this.doctor();
    return {
      agentKind: 'codex',
      enabled: this.config.enabled,
      healthy: health.healthy,
      supportsResume: true,
      supportsSteer: true,
      supportsFork: true,
      supportsNativePlan: true,
      voiceAliases: this.config.voice_aliases ?? ['codex', '扣代克斯'],
      capabilitiesTags: this.config.capabilities_tags ?? ['backend', 'bugfix', 'testing'],
      version: health.version,
    };
  }

  async doctor(): Promise<DriverHealthReport> {
    try {
      const { stdout } = await execFileAsync(this.binaryPath, ['--version'], { timeout: 4000 });
      const version = stdout.trim().split(/\r?\n/).pop() || 'installed';
      return {
        healthy: true,
        version,
        authenticated: true,
        detail: `${this.binaryPath} (${version}) — app-server JSON-RPC ready`,
      };
    } catch (err) {
      return {
        healthy: false,
        detail: `Codex binary '${this.binaryPath}' unavailable: ${err instanceof Error ? err.message : String(err)}`,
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
    const threadId = (nativeSessionId || '').trim();
    if (!threadId || !this.proc) return false;
    this.turnsByThread.delete(threadId);
    for (const [sessRef, mapped] of this.sessionToThread.entries()) {
      if (mapped === threadId) this.sessionToThread.delete(sessRef);
    }
    try {
      await this.callAppServer('thread/delete', { threadId }, 5000);
      return true;
    } catch {
      try {
        await this.callAppServer('thread/archive', { threadId }, 5000);
        return true;
      } catch {
        return false;
      }
    }
  }

  async runTurn(input: DriverStartTurnInput): Promise<DriverTurnResult> {
    // A running app-server shares its environment across sessions.
    if (input.retryRoute) {
      const { retryRoute, ...turn } = input;
      const retry = new CodexAppServerDriver({
        ...this.config,
        network_mode: retryRoute === 'DIRECT' ? 'direct' : 'proxy',
        proxy_url: retryRoute === 'DIRECT' ? undefined : retryRoute,
      });
      this.retries.set(input.sessionRefId, retry);
      try {
        return await retry.runTurn(turn);
      } finally {
        this.retries.delete(input.sessionRefId);
        await retry.dispose();
      }
    }
    this.abortedSessions.delete(input.sessionRefId);
    await this.ensureAppServerStarted();
    if (this.abortedSessions.delete(input.sessionRefId)) {
      return {
        nativeSessionId: input.nativeSessionId || '',
        status: 'parked',
        finalSummaryMd: '任务已手动终止。',
      };
    }

    const developerInstructions = this.buildDeveloperInstructions(input);
    const isInternalProbe = this.isInternalProbeTask(input.taskId);
    let threadId = input.nativeSessionId;
    let turnPrompt = input.prompt;

    if (!threadId || input.mode === 'new') {
      const started = (await this.callAppServer('thread/start', {
        cwd: input.cwd,
        ...(isInternalProbe ? { ephemeral: true } : {}),
        sandbox: input.readOnly ? 'read-only' : 'workspace-write',
        approvalPolicy: 'on-request',
        developerInstructions,
      })) as { thread: { id: string } };
      threadId = started.thread.id;
      turnPrompt = withoutNetworkSafetyPrefix(input.prompt);
    } else if (input.mode === 'fork') {
      const forked = (await this.callAppServer('thread/fork', {
        threadId,
        cwd: input.cwd,
      })) as { thread: { id: string } };
      threadId = forked.thread.id;
    } else if (input.mode === 'steer') {
      const active = this.turnsByThread.get(threadId);
      if (active?.turnId) {
        await this.callAppServer('turn/steer', {
          threadId,
          expectedTurnId: active.turnId,
          input: [{ type: 'text', text: input.prompt, text_elements: [] }],
        });
        return {
          nativeSessionId: threadId,
          status: 'done',
          finalSummaryMd: '已向运行中的 Codex 回合实时注入补充指令（steer）。',
        };
      }
      await this.callAppServer('thread/resume', { threadId, cwd: input.cwd });
    } else {
      try {
        await this.callAppServer('thread/resume', { threadId, cwd: input.cwd });
      } catch {
        const started = (await this.callAppServer('thread/start', {
          cwd: input.cwd,
          ...(isInternalProbe ? { ephemeral: true } : {}),
          sandbox: input.readOnly ? 'read-only' : 'workspace-write',
          approvalPolicy: 'on-request',
          developerInstructions,
        })) as { thread: { id: string } };
        threadId = started.thread.id;
        turnPrompt = withoutNetworkSafetyPrefix(input.prompt);
      }
    }

    this.sessionToThread.set(input.sessionRefId, threadId);
    if (this.abortedSessions.delete(input.sessionRefId)) {
      if (isInternalProbe) {
        await this.deleteSession(threadId).catch(() => false);
      }
      return {
        nativeSessionId: threadId,
        status: 'parked',
        finalSummaryMd: '任务已手动终止。',
      };
    }

    const completionPromise = new Promise<DriverTurnResult>((resolve, reject) => {
      this.turnsByThread.set(threadId!, {
        threadId: threadId!,
        turnId: null,
        sessionRefId: input.sessionRefId,
        callbacks: input.callbacks,
        accumulatedMessage: '',
        reasoningBuf: '',
        lastReasoningMilestoneAt: 0,
        resolve,
        reject,
      });
    });

    const targetModel = (input.model || this.config.model || '').trim();
    const turnParams: Record<string, unknown> = {
      threadId,
      cwd: input.cwd,
      input: [{ type: 'text', text: turnPrompt, text_elements: [] }],
    };
    if (
      targetModel &&
      targetModel !== 'codex-default' &&
      targetModel !== 'auto' &&
      targetModel !== 'default'
    ) {
      turnParams.model = targetModel;
    }

    try {
      const turnStarted = (await this.callAppServer('turn/start', turnParams)) as {
        turn?: { id?: string };
      };

      const active = this.turnsByThread.get(threadId);
      if (active && turnStarted?.turn?.id) {
        active.turnId = turnStarted.turn.id;
        if (this.abortedSessions.delete(input.sessionRefId)) {
          await this.callAppServer(
            'turn/interrupt',
            { threadId, turnId: active.turnId },
            3000,
          ).catch(() => undefined);
          this.turnsByThread.delete(threadId);
          active.resolve({
            nativeSessionId: threadId,
            status: 'parked',
            finalSummaryMd: '任务已手动终止。',
          });
        }
      }

      return await completionPromise;
    } finally {
      if (isInternalProbe && threadId) {
        await this.deleteSession(threadId).catch(() => false);
      }
    }
  }

  async interrupt(sessionRefId: string, nativeSessionId: string): Promise<boolean> {
    const retry = this.retries.get(sessionRefId);
    if (retry) return retry.interrupt(sessionRefId, nativeSessionId);
    this.abortedSessions.add(sessionRefId);
    const threadId = this.sessionToThread.get(sessionRefId) || nativeSessionId;
    const active = threadId ? this.turnsByThread.get(threadId) : undefined;
    if (this.proc && threadId && active?.turnId) {
      await this.callAppServer(
        'turn/interrupt',
        {
          threadId,
          turnId: active.turnId,
        },
        3000,
      ).catch(() => undefined);
    }
    if (active && threadId) {
      this.turnsByThread.delete(threadId);
      active.resolve({
        nativeSessionId: threadId,
        status: 'parked',
        finalSummaryMd: active.accumulatedMessage.trim()
          ? `${active.accumulatedMessage.trim()}\n\n*— 已手动终止*`
          : '任务已手动终止。',
      });
    }
    return true;
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.retries.values()].map((driver) => driver.dispose()));
    for (const p of this.pendingRpc.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('Codex driver disposed'));
    }
    this.pendingRpc.clear();
    if (this.proc) {
      this.proc.kill('SIGTERM');
      this.proc = null;
    }
    this.initialized = false;
  }

  // ==========================================================================
  // Internal `codex app-server --listen stdio://` Process & JSON-RPC Multiplexer
  // ==========================================================================

  private buildDeveloperInstructions(input: DriverStartTurnInput): string | null {
    const blocks: string[] = [NETWORK_SAFETY_PROMPT];
    if (input.sharedContractMd) {
      blocks.push(`请严格遵循以下跨 Agent 共享接口契约 (shared-contract.md)：\n${input.sharedContractMd}`);
    }
    if (input.projectMemoryMd) {
      blocks.push(`本项目长期工程规矩与避坑记忆 (.dva/memory.md)：\n${input.projectMemoryMd}`);
    }
    if (input.sharedAgentNotesMd) {
      blocks.push(`跨端共享项目背景 (agent-notes.md)：\n${input.sharedAgentNotesMd}`);
    }
    if (input.handoffMd) {
      blocks.push(`同项目上一轮本地 Agent 交接摘要 (.dva/handoff.md)：\n${input.handoffMd}`);
    }
    if (input.readOnly) {
      blocks.push('当前处于安全只读排查模式（车载/移动端快查），请仅执行只读诊断，不要直接覆盖生产分支。');
    }
    return blocks.length > 0 ? blocks.join('\n\n') : null;
  }

  private resolveChildEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env, ...(this.config.env ?? {}) };
    if (this.config.network_mode === 'direct' || this.config.proxy_url) {
      return agentChildEnv(env, this.config);
    }
    if (!env.HTTPS_PROXY && !env.https_proxy && process.platform === 'darwin') {
      try {
        const out = execFileSync('scutil', ['--proxy'], { timeout: 1200 }).toString('utf8');
        const enabled = /HTTPSEnable\s*:\s*1/.test(out);
        const host = out.match(/HTTPSProxy\s*:\s*([^\s]+)/)?.[1];
        const port = out.match(/HTTPSPort\s*:\s*(\d+)/)?.[1];
        if (enabled && host && port) {
          const proxyUrl = `http://${host}:${port}`;
          env.HTTP_PROXY = proxyUrl;
          env.HTTPS_PROXY = proxyUrl;
          env.http_proxy = proxyUrl;
          env.https_proxy = proxyUrl;
        }
      } catch {
        // ignore scutil probe failure
      }
    }
    return env;
  }

  private async ensureAppServerStarted(): Promise<void> {
    if (this.proc && this.initialized) return;
    if (this.startPromise) return this.startPromise;

    this.startPromise = (async () => {
      this.proc = spawn(this.binaryPath, ['app-server', '--listen', 'stdio://'], {
        env: this.resolveChildEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      this.proc.stdout.on('data', (chunk: Buffer) => {
        this.stdoutBuffer += chunk.toString('utf8');
        let idx: number;
        while ((idx = this.stdoutBuffer.indexOf('\n')) !== -1) {
          const line = this.stdoutBuffer.slice(0, idx).trim();
          this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
          if (line) {
            void this.handleServerFrame(line);
          }
        }
      });

      this.proc.on('exit', () => {
        this.proc = null;
        this.initialized = false;
        this.startPromise = null;
        for (const turn of this.turnsByThread.values()) {
          turn.reject(new Error('codex app-server exited unexpectedly'));
        }
        this.turnsByThread.clear();
      });

      await this.callAppServer('initialize', {
        clientInfo: {
          name: 'dva-node',
          title: 'D.va Client Daemon',
          version: '0.1.0',
        },
        capabilities: null,
      });
      this.sendRaw(createRpcNotification('initialized', undefined));
      this.initialized = true;
    })().finally(() => {
      this.startPromise = null;
    });

    return this.startPromise;
  }

  private async handleServerFrame(line: string): Promise<void> {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!raw || typeof raw !== 'object') return;
    if (!('jsonrpc' in raw)) {
      raw.jsonrpc = '2.0';
    }
    const msg = raw as unknown as JsonRpcMessage;

    if (isRpcResponse(msg)) {
      const pending = this.pendingRpc.get(String(msg.id));
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRpc.delete(String(msg.id));
        if ('error' in msg) {
          pending.reject(new Error(msg.error.message));
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }

    // Server -> Client HITL Approval Requests
    if (isRpcRequest(msg)) {
      const p = (msg.params ?? {}) as Record<string, unknown>;
      const threadId = String(p.threadId ?? '');
      const active = this.turnsByThread.get(threadId);
      if (!active) {
        this.sendRaw(createRpcResponse(msg.id, { decision: 'decline' }));
        return;
      }

      if (
        msg.method === 'item/commandExecution/requestApproval' ||
        msg.method === 'execCommandApproval'
      ) {
        const commandStr = Array.isArray(p.command)
          ? (p.command as string[]).join(' ')
          : String(p.command ?? '');
        const decision = await active.callbacks.onRequestInteraction({
          kind: 'command_approval',
          riskLevel: 'medium',
          payload: {
            command: commandStr,
            cwd: String(p.cwd ?? ''),
            reason: p.reason ? String(p.reason) : undefined,
          },
        });
        const codexDecision =
          decision.action === 'allow_session'
            ? 'acceptForSession'
            : decision.action === 'allow'
              ? 'accept'
              : 'decline';
        this.sendRaw(createRpcResponse(msg.id, { decision: codexDecision }));
        return;
      }

      if (
        msg.method === 'item/fileChange/requestApproval' ||
        msg.method === 'applyPatchApproval'
      ) {
        const decision = await active.callbacks.onRequestInteraction({
          kind: 'patch_approval',
          riskLevel: 'medium',
          payload: {
            summary: String(p.reason || 'Codex 请求写入文件变更'),
            unifiedDiff: JSON.stringify(p.changes ?? p, null, 2),
          },
        });
        const codexDecision =
          decision.action === 'allow_session'
            ? 'acceptForSession'
            : decision.action === 'allow'
              ? 'accept'
              : 'decline';
        this.sendRaw(createRpcResponse(msg.id, { decision: codexDecision }));
        return;
      }

      if (msg.method === 'item/tool/requestUserInput') {
        const decision = await active.callbacks.onRequestInteraction({
          kind: 'question',
          riskLevel: 'low',
          payload: p,
        });
        this.sendRaw(
          createRpcResponse(msg.id, {
            answers: decision.answerText ? { default: { answers: [decision.answerText] } } : {},
          }),
        );
        return;
      }

      this.sendRaw(createRpcResponse(msg.id, { decision: 'decline' }));
      return;
    }

    // Server -> Client Notifications
    if (isRpcNotification(msg)) {
      const p = (msg.params ?? {}) as Record<string, unknown>;
      const threadId = String(p.threadId ?? '');
      const active = this.turnsByThread.get(threadId);
      if (!active) return;

      switch (msg.method) {
        case 'turn/started': {
          const turn = p.turn as { id?: string } | undefined;
          if (turn?.id) active.turnId = turn.id;
          break;
        }
        case 'turn/plan/updated': {
          const rawPlan = (p.plan as Array<{ step: string; status: string }>) ?? [];
          const checklist: ChecklistItem[] = rawPlan.map((item) => ({
            title: item.step,
            status:
              item.status === 'completed'
                ? 'done'
                : item.status === 'inProgress'
                  ? 'in_progress'
                  : 'pending',
          }));
          active.callbacks.onNativePlanUpdated(
            checklist,
            typeof p.explanation === 'string' ? p.explanation : undefined,
          );
          break;
        }
        case 'item/agentMessage/delta': {
          const delta = String(p.delta ?? '');
          active.accumulatedMessage += delta;
          active.callbacks.onStreamChunk('stdout', delta);
          break;
        }
        case 'item/reasoning/summaryTextDelta':
        case 'item/reasoning/textDelta': {
          const delta = String(p.delta ?? '');
          if (!delta) break;
          active.callbacks.onStreamChunk('thinking', delta);
          active.reasoningBuf += delta;
          const now = Date.now();
          if (
            now - active.lastReasoningMilestoneAt >= 4500 &&
            /[。\n.!?！？]/.test(active.reasoningBuf)
          ) {
            const cleanLine = active.reasoningBuf
              .replace(/\*\*+/g, '')
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter((s) => s.length >= 6 && !s.startsWith('```'))
              .pop();
            if (cleanLine) {
              active.lastReasoningMilestoneAt = now;
              active.reasoningBuf = '';
              active.callbacks.onToolActivity(`分析: ${cleanLine.slice(0, 64)}`);
            }
          }
          break;
        }
        case 'item/commandExecution/outputDelta': {
          active.callbacks.onStreamChunk('stdout', String(p.delta ?? ''));
          break;
        }
        case 'turn/diff/updated': {
          active.callbacks.onStreamChunk('diff', String(p.diff ?? ''));
          break;
        }
        case 'item/started': {
          const item = (p.item ?? {}) as Record<string, unknown>;
          const itemType = String(item.type ?? '');
          if (!itemType || itemType === 'userMessage' || itemType === 'agentMessage' || itemType === 'reasoning') {
            break;
          }
          if (itemType === 'commandExecution') {
            const rawCmd = Array.isArray(item.command)
              ? String(item.command[item.command.length - 1] ?? item.command.join(' '))
              : String(item.command ?? '');
            const cleanCmd = rawCmd.replace(/\s+/g, ' ').trim().slice(0, 72);
            active.callbacks.onToolActivity(cleanCmd ? `执行命令: ${cleanCmd}` : '执行终端命令');
          } else if (itemType === 'fileChange') {
            const changes = Array.isArray(item.changes)
              ? (item.changes as Array<{ path?: string }>).map((c) => c.path).filter(Boolean)
              : [];
            const fileSummary = changes.slice(0, 3).join(', ');
            active.callbacks.onToolActivity(fileSummary ? `编辑文件: ${fileSummary}` : '写入文件变更');
          } else if (itemType === 'mcpToolCall') {
            const toolName = [item.server, item.tool].filter(Boolean).join('/');
            active.callbacks.onToolActivity(toolName ? `调用工具: ${toolName}` : '调用外部工具');
          } else if (itemType === 'webSearch') {
            const q = String(item.query ?? '').trim().slice(0, 50);
            active.callbacks.onToolActivity(q ? `检索: ${q}` : '网页检索');
          } else {
            active.callbacks.onToolActivity(`执行步骤: ${itemType}`);
          }
          break;
        }
        case 'item/completed': {
          const item = (p.item ?? {}) as Record<string, unknown>;
          if (item.type !== 'agentMessage' || typeof item.text !== 'string') break;
          if (item.phase === 'final_answer') {
            active.accumulatedMessage = item.text;
          } else if (item.phase === 'commentary') {
            const finding = item.text.split(/[。！？\n]/).map((line) => line.trim())
              .find((line) => /^(?:我)?(?:已确认|已定位|已查明|已修复|找到原因|发现问题|根因|验证通过|验证失败|关键结论)/.test(line));
            if (finding) active.callbacks.onProgressReport?.(finding.slice(0, 160));
          }
          break;
        }
        case 'turn/completed': {
          this.turnsByThread.delete(threadId);
          const turn = (p.turn ?? {}) as { status?: string; error?: { message?: string } | null };
          const failed = turn.status === 'failed';
          active.resolve({
            nativeSessionId: threadId,
            status: failed ? 'failed' : turn.status === 'interrupted' ? 'parked' : 'done',
            finalSummaryMd:
              active.accumulatedMessage.trim() ||
              (failed ? `Codex 执行失败：${turn.error?.message ?? '未知错误'}` : 'Codex 已完成当前任务。'),
            errorMessage: turn.error?.message ?? null,
          });
          break;
        }
        default:
          break;
      }
    }
  }

  private callAppServer(method: string, params: unknown, timeoutMs: number = 30_000): Promise<unknown> {
    if (!this.proc) {
      return Promise.reject(new Error('codex app-server is not running'));
    }
    const id = `codex_${crypto.randomUUID().slice(0, 10)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        reject(new Error(`Codex app-server '${method}' timed out`));
      }, timeoutMs);
      this.pendingRpc.set(id, { resolve, reject, timer });
      this.sendRaw(createRpcRequest(id, method, params));
    });
  }

  private sendRaw(frame: unknown): void {
    if (this.proc && !this.proc.killed) {
      this.proc.stdin.write(JSON.stringify(frame) + '\n');
    }
  }
}
