import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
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

interface AntigravityConversation {
  id: string;
  state?: {
    summary?: string;
    runState?: 'RUN_STATE_IDLE' | 'RUN_STATE_RUNNING' | 'RUN_STATE_CANCELLING' | string;
    updateTime?: string;
  };
}

/**
 * Architecture Section 4.2.6: Antigravity Driver
 * Primary mode: Antigravity CLI (`agy -p ... --output-format stream-json --dangerously-skip-permissions`)
 * sharing unified local Apple Keychain / OS keyring sign-in with Antigravity App (`agy login --status`).
 * Fallback mode: Connect HTTP+JSON `ConversationService` (`ls_address` + `csrf_token`).
 */
export class AntigravityConversationDriver implements AgentDriver {
  public readonly supportsIsolatedRetry = true;
  public readonly agentKind = 'antigravity' as const;
  private readonly cancelledSessions = new Set<string>();
  private readonly runningProcs = new Map<string, ChildProcess>();
  private readonly brainBaseDir: string;

  constructor(
    private readonly config: NodeDriverConfig,
    brainBaseDir?: string,
  ) {
    this.brainBaseDir =
      brainBaseDir || path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  }

  private get lsAddress(): string {
    return this.config.ls_address || '';
  }

  private get csrfToken(): string {
    return this.config.csrf_token || process.env.ANTIGRAVITY_CSRF_TOKEN || '';
  }

  public resolveAgyBinary(): string | null {
    const candidates: string[] = [];
    if (this.config.binary) {
      const configured = expandHomePath(this.config.binary);
      if (configured.includes('/')) {
        candidates.push(configured);
      } else {
        for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
          candidates.push(path.join(dir, configured));
        }
      }
    }
    candidates.push(
      path.join(os.homedir(), '.local', 'bin', 'agy'),
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy',
    );
    for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      candidates.push(path.join(dir, 'agy'));
    }

    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          fs.accessSync(candidate, fs.constants.X_OK);
          return candidate;
        }
      } catch {
        // try next candidate
      }
    }
    return null;
  }

  private buildChildEnv(binPath: string): NodeJS.ProcessEnv {
    const binDir = path.dirname(binPath);
    const curPath = process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin';
    const nextPath = curPath.split(path.delimiter).includes(binDir)
      ? curPath
      : `${binDir}${path.delimiter}${curPath}`;
    const homeDir = process.env.HOME || os.homedir();
    let userName = process.env.USER;
    if (!userName) {
      try {
        userName = os.userInfo().username;
      } catch {
        userName = undefined;
      }
    }
    return agentChildEnv({
      ...process.env,
      HOME: homeDir,
      ...(userName ? { USER: userName } : {}),
      ...(this.config.env ?? {}),
      PATH: nextPath,
    }, this.config);
  }

  async getDescriptor(): Promise<DriverCapabilityDescriptor> {
    const health = await this.doctor();
    const hasCli = Boolean(this.resolveAgyBinary());
    return {
      agentKind: 'antigravity',
      enabled: this.config.enabled,
      healthy: health.healthy,
      supportsResume: hasCli,
      supportsSteer: false,
      supportsFork: false,
      supportsNativePlan: true,
      voiceAliases: this.config.voice_aliases ?? ['antigravity', '反重力', '安提', '杰米奈'],
      capabilitiesTags: this.config.capabilities_tags ?? [
        'frontend',
        'browser-verify',
        'multimodal',
        'design',
      ],
      version: health.version,
    };
  }

  async doctor(): Promise<DriverHealthReport> {
    const agyBin = this.resolveAgyBinary();
    if (agyBin) {
      const env = this.buildChildEnv(agyBin);
      let version = 'agy';
      try {
        const { stdout } = await execFileAsync(agyBin, ['--version'], { timeout: 5000, env });
        version = stdout.trim().split(/\r?\n/)[0]?.trim() || 'agy';
      } catch (err) {
        return {
          healthy: false,
          detail: `Antigravity CLI (${agyBin}) execution failed: ${err instanceof Error ? err.message : String(err)}`,
        };
      }

      try {
        await execFileAsync(agyBin, ['login', '--status'], { timeout: 6000, env });
        return {
          healthy: true,
          version,
          authenticated: true,
          detail: `${agyBin} (${version}) — signed in & stream-json ready`,
        };
      } catch {
        if (env.GEMINI_API_KEY) {
          return {
            healthy: true,
            version,
            authenticated: true,
            detail: `${agyBin} (${version}) — GEMINI_API_KEY configured`,
          };
        }
        if (!this.lsAddress) {
          return {
            healthy: false,
            version,
            authenticated: false,
            detail: `${agyBin} (${version}) installed, awaiting sign-in ('agy login')`,
          };
        }
      }
    }

    if (!this.lsAddress) {
      const brainExists = fs.existsSync(this.brainBaseDir);
      return {
        healthy: false,
        authenticated: Boolean(this.csrfToken),
        detail: brainExists
          ? `Antigravity App detected; install 'agy' CLI (~/.local/bin/agy) and sign in to enable headless execution`
          : 'Antigravity CLI (agy) not installed',
      };
    }

    try {
      await this.callConnectRpc('ListConversations', { pageSize: 1 });
      return {
        healthy: true,
        version: 'Connect-v1',
        authenticated: true,
        detail: `Connected to Antigravity ConversationService at http://${this.lsAddress}`,
      };
    } catch (err) {
      return {
        healthy: false,
        detail: `Antigravity ConversationService unreachable at ${this.lsAddress}: ${
          err instanceof Error ? err.message : String(err)
        }`,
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
    if (!id || id.startsWith('agy_pending_')) return false;

    const agyBin = this.resolveAgyBinary();
    if (agyBin) {
      const env = this.buildChildEnv(agyBin);
      try {
        await execFileAsync(agyBin, ['conversations', 'clean', '--yes', id], {
          timeout: 10_000,
          env,
        });
        return true;
      } catch {
        // fall through to Connect RPC fallback if configured
      }
    }

    if (this.lsAddress) {
      try {
        await this.callConnectRpc('DeleteConversation', { conversationId: id });
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  async runTurn(input: DriverStartTurnInput): Promise<DriverTurnResult> {
    const agyBin = this.resolveAgyBinary();
    if (agyBin) {
      return this.runTurnViaAgyCli(agyBin, input);
    }

    if (input.retryRoute) throw new Error('共享 Antigravity 服务不支持独立代理重试');
    if (!this.lsAddress) {
      throw new Error(
        'Antigravity CLI (agy) is not installed at ~/.local/bin/agy and drivers.antigravity.ls_address is not configured',
      );
    }

    const fullPrompt = this.composePrompt(input);
    const projectId = process.env.ANTIGRAVITY_PROJECT_ID;

    const createRes = (await this.callConnectRpc('CreateConversation', {
      title: `D.va · ${input.taskId}`,
      model: input.model || this.config.model || 'pro',
      tags: ['dva', input.taskId],
      ...(projectId ? { projectId } : {}),
      prompt: [{ text: fullPrompt }],
    })) as { conversation?: AntigravityConversation };

    const conversationId = createRes.conversation?.id;
    if (!conversationId) {
      throw new Error('CreateConversation did not return a conversation.id');
    }

    try {
      return await this.pollConversationAndTranscript(
        conversationId,
        input.sessionRefId,
        input.callbacks,
      );
    } finally {
      if (this.isInternalProbeTask(input.taskId)) {
        await this.deleteSession(conversationId).catch(() => false);
      }
    }
  }

  private runTurnViaAgyCli(
    agyBin: string,
    input: DriverStartTurnInput,
  ): Promise<DriverTurnResult> {
    const fullPrompt = this.composeCliPrompt(input);
    const args: string[] = [
      '-p',
      fullPrompt,
      '--output-format',
      'stream-json',
      '--dangerously-skip-permissions',
    ];
    if (
      input.nativeSessionId &&
      input.mode &&
      input.mode !== 'new' &&
      !input.nativeSessionId.startsWith('agy_pending_')
    ) {
      args.push('--conversation', input.nativeSessionId);
    }
    const targetModel = (input.model || this.config.model || '').trim();
    if (targetModel && targetModel !== 'auto' && targetModel !== 'default') {
      args.push('--model', targetModel);
    }

    if (input.retryRoute || this.config.proxy_url || this.config.network_mode === 'direct') {
      args.push('--no-server');
    }
    const env = agentChildEnv(this.buildChildEnv(agyBin), {}, input.retryRoute);

    return new Promise<DriverTurnResult>((resolve, reject) => {
      const child = spawn(agyBin, args, {
        cwd: input.cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.runningProcs.set(input.sessionRefId, child);

      let discoveredSessionId = input.nativeSessionId || `agy_pending_${Date.now()}`;
      let streamedText = '';
      let finalResultText = '';
      let resultErrorText = '';
      let resultStatus = '';
      let stderrText = '';
      let stdoutBuf = '';
      const reportedSteps = new Set<number>();

      const handleNdjsonLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const ev = JSON.parse(trimmed) as Record<string, unknown>;
          if (typeof ev.conversation_id === 'string' && ev.conversation_id) {
            discoveredSessionId = ev.conversation_id;
          }

          if (ev.event === 'step_update' && ev.step_update && typeof ev.step_update === 'object') {
            const su = ev.step_update as Record<string, unknown>;
            if (typeof su.conversation_id === 'string' && su.conversation_id) {
              discoveredSessionId = su.conversation_id;
            }
            const stepType = String(su.step_type ?? '');
            const stepIdx = typeof su.step_index === 'number' ? su.step_index : -1;

            if (stepType === 'agent_response' && typeof su.text_delta === 'string' && su.text_delta) {
              streamedText += su.text_delta;
              input.callbacks.onStreamChunk('stdout', su.text_delta);
            } else if (stepType === 'tool') {
              const toolInfo = (su.tool_info ?? {}) as Record<string, unknown>;
              const toolName = String(su.tool_name || toolInfo.name || 'tool');
              const params = (toolInfo.parameters ?? {}) as Record<string, unknown>;

              if (toolName === 'update_steps' && Array.isArray(params.steps)) {
                const steps: ChecklistItem[] = (
                  params.steps as Array<{ title?: string; status?: string }>
                ).map((s) => ({
                  title: String(s.title ?? 'Step'),
                  status:
                    s.status === 'done'
                      ? 'done'
                      : s.status === 'in_progress'
                        ? 'in_progress'
                        : s.status === 'failed'
                          ? 'failed'
                          : s.status === 'skipped'
                            ? 'skipped'
                            : 'pending',
                }));
                input.callbacks.onNativePlanUpdated(steps);
              } else if (stepIdx === -1 || !reportedSteps.has(stepIdx)) {
                if (stepIdx !== -1) reportedSteps.add(stepIdx);
                let label = `Antigravity 调用 ${toolName}`;
                if (toolName === 'run_command' && typeof params.CommandLine === 'string') {
                  label = `执行命令: ${params.CommandLine.slice(0, 80)}`;
                } else if (
                  (toolName === 'edit_file' || toolName === 'write_file') &&
                  typeof params.Path === 'string'
                ) {
                  label = `编辑文件: ${params.Path}`;
                } else if (toolName === 'read_file' && typeof params.Path === 'string') {
                  label = `读取文件: ${params.Path}`;
                } else if (toolName === 'search_web' && typeof params.query === 'string') {
                  label = `检索: ${params.query.slice(0, 50)}`;
                } else if (typeof params.Path === 'string') {
                  label = `${toolName}: ${path.basename(params.Path)}`;
                }
                input.callbacks.onToolActivity(label);
              }
            }
          } else if (ev.event === 'result' && ev.result && typeof ev.result === 'object') {
            const resObj = ev.result as Record<string, unknown>;
            if (typeof resObj.conversation_id === 'string' && resObj.conversation_id) {
              discoveredSessionId = resObj.conversation_id;
            }
            if (typeof resObj.status === 'string') {
              resultStatus = resObj.status;
            }
            if (typeof resObj.response === 'string' && resObj.response.trim()) {
              finalResultText = resObj.response;
            }
            if (typeof resObj.error === 'string' && resObj.error.trim()) {
              resultErrorText = resObj.error;
            }
          }
        } catch {
          input.callbacks.onStreamChunk('stdout', trimmed + '\n');
        }
      };

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        let nl: number;
        while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, nl);
          stdoutBuf = stdoutBuf.slice(nl + 1);
          handleNdjsonLine(line);
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        stderrText += text;
        input.callbacks.onStreamChunk('stderr', text);
      });

      const cleanupIfProbe = async (): Promise<void> => {
        if (this.isInternalProbeTask(input.taskId)) {
          await this.deleteSession(discoveredSessionId).catch(() => false);
        }
      };

      child.on('error', (err) => {
        this.runningProcs.delete(input.sessionRefId);
        void cleanupIfProbe().finally(() => reject(err));
      });

      child.on('close', (code) => {
        if (stdoutBuf.trim()) {
          handleNdjsonLine(stdoutBuf);
        }
        this.runningProcs.delete(input.sessionRefId);
        const wasCancelled = this.cancelledSessions.delete(input.sessionRefId);
        const buildResult = (): DriverTurnResult => {
          if (wasCancelled || resultStatus === 'CANCELED' || resultStatus === 'INTERRUPTED') {
            return {
              nativeSessionId: discoveredSessionId,
              status: 'parked',
              finalSummaryMd: (finalResultText || streamedText).trim() || 'Antigravity 执行已按指令停止。',
            };
          }

          const ok = code === 0 && (resultStatus === '' || resultStatus === 'SUCCESS');
          const summary = (finalResultText || streamedText).trim();
          const errDetail = resultErrorText || stderrText.trim() || `Exit code ${code}`;

          return {
            nativeSessionId: discoveredSessionId,
            status: ok ? 'done' : 'failed',
            finalSummaryMd: ok
              ? summary || 'Antigravity 已完成本轮任务。'
              : `Antigravity 执行失败：${errDetail}`,
            errorMessage: ok ? null : errDetail,
          };
        };

        void cleanupIfProbe().finally(() => resolve(buildResult()));
      });
    });
  }

  async interrupt(sessionRefId: string): Promise<boolean> {
    this.cancelledSessions.add(sessionRefId);
    const proc = this.runningProcs.get(sessionRefId);
    if (proc) {
      proc.kill('SIGINT');
      this.runningProcs.delete(sessionRefId);
    }
    return true;
  }

  async dispose(): Promise<void> {
    for (const proc of this.runningProcs.values()) {
      proc.kill('SIGTERM');
    }
    this.runningProcs.clear();
  }

  private composeCliPrompt(input: DriverStartTurnInput): string {
    const sections: string[] = [];
    if (input.sharedContractMd) {
      sections.push(`<SHARED_CONTRACT>\n${input.sharedContractMd}\n</SHARED_CONTRACT>`);
    }
    if (input.projectMemoryMd) {
      sections.push(`<PROJECT_LONG_TERM_MEMORY>\n${input.projectMemoryMd}\n</PROJECT_LONG_TERM_MEMORY>`);
    }
    if (input.sharedAgentNotesMd) {
      sections.push(`<SHARED_AGENT_NOTES>\n${input.sharedAgentNotesMd}\n</SHARED_AGENT_NOTES>`);
    }
    if (input.handoffMd && (!input.mode || input.mode === 'new')) {
      sections.push(`<PROJECT_HANDOFF>\n${input.handoffMd}\n</PROJECT_HANDOFF>`);
    }
    sections.push(input.prompt);
    return sections.join('\n\n');
  }

  private composePrompt(input: DriverStartTurnInput): string {
    const sections: string[] = [
      `Workspace Directory: ${input.cwd}`,
    ];
    if (input.sharedContractMd) {
      sections.push(`<SHARED_CONTRACT>\n${input.sharedContractMd}\n</SHARED_CONTRACT>`);
    }
    if (input.projectMemoryMd) {
      sections.push(`<PROJECT_LONG_TERM_MEMORY>\n${input.projectMemoryMd}\n</PROJECT_LONG_TERM_MEMORY>`);
    }
    if (input.sharedAgentNotesMd) {
      sections.push(`<SHARED_AGENT_NOTES>\n${input.sharedAgentNotesMd}\n</SHARED_AGENT_NOTES>`);
    }
    if (input.handoffMd) {
      sections.push(`<PROJECT_HANDOFF>\n${input.handoffMd}\n</PROJECT_HANDOFF>`);
    }
    sections.push(input.prompt);
    return sections.join('\n\n');
  }

  private async pollConversationAndTranscript(
    conversationId: string,
    sessionRefId: string,
    callbacks: DriverTurnCallbacks,
  ): Promise<DriverTurnResult> {
    const transcriptPath = path.join(
      this.brainBaseDir,
      conversationId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );

    let processedLines = 0;
    let latestAssistantText = '';
    let seenRunning = false;
    let idlePollsAfterStart = 0;

    while (!this.cancelledSessions.has(sessionRefId)) {
      // Tail new lines in transcript.jsonl
      if (fs.existsSync(transcriptPath)) {
        const lines = fs.readFileSync(transcriptPath, 'utf8').split(/\r?\n/).filter(Boolean);
        while (processedLines < lines.length) {
          const line = lines[processedLines++]!;
          const extracted = this.inspectTranscriptLine(line, callbacks);
          if (extracted) {
            latestAssistantText = extracted;
          }
        }
      }

      const conv = (await this.callConnectRpc('GetConversation', {
        conversationId,
      })) as AntigravityConversation;

      const runState = conv.state?.runState;
      if (runState === 'RUN_STATE_RUNNING') {
        seenRunning = true;
        idlePollsAfterStart = 0;
      } else if (runState === 'RUN_STATE_IDLE') {
        idlePollsAfterStart++;
        if (seenRunning || idlePollsAfterStart >= 3) {
          return {
            nativeSessionId: conversationId,
            status: 'done',
            finalSummaryMd:
              latestAssistantText.trim() ||
              conv.state?.summary ||
              `Antigravity 会话 (${conversationId}) 已执行完毕。`,
          };
        }
      }

      await new Promise((r) => setTimeout(r, 1000));
    }

    this.cancelledSessions.delete(sessionRefId);
    return {
      nativeSessionId: conversationId,
      status: 'parked',
      finalSummaryMd: 'Antigravity 会话监控已按指令停止。',
    };
  }

  private inspectTranscriptLine(
    rawLine: string,
    callbacks: DriverTurnCallbacks,
  ): string | null {
    try {
      const entry = JSON.parse(rawLine) as Record<string, unknown>;
      // Extract native `update_steps` tool calls
      if (entry.tool_name === 'update_steps' || entry.name === 'update_steps') {
        const args = (entry.args ?? entry.arguments ?? {}) as {
          steps?: Array<{ title?: string; status?: string }>;
        };
        if (Array.isArray(args.steps)) {
          const steps: ChecklistItem[] = args.steps.map((s) => ({
            title: String(s.title ?? 'Step'),
            status:
              s.status === 'done'
                ? 'done'
                : s.status === 'in_progress'
                  ? 'in_progress'
                  : s.status === 'failed'
                    ? 'failed'
                    : s.status === 'skipped'
                      ? 'skipped'
                      : 'pending',
          }));
          callbacks.onNativePlanUpdated(steps);
        }
      } else if (typeof entry.tool_name === 'string') {
        callbacks.onToolActivity(`Antigravity 调用 ${entry.tool_name}`);
      }

      if (entry.role === 'model' || entry.role === 'assistant') {
        const text = typeof entry.content === 'string' ? entry.content : typeof entry.text === 'string' ? entry.text : '';
        if (text) {
          callbacks.onStreamChunk('stdout', text);
          return text;
        }
      }
    } catch {
      // Ignore malformed line
    }
    return null;
  }

  private async callConnectRpc(method: string, body: Record<string, unknown>): Promise<unknown> {
    const url = `http://${this.lsAddress}/product.v1.ConversationService/${method}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': this.csrfToken,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`ConversationService/${method} HTTP ${res.status}`);
    }
    return res.json();
  }
}
