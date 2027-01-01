import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  createRpcNotification,
  createRpcRequest,
  createRpcResponse,
  detectExplicitModalityOverride,
  expandHomePath,
  isRpcNotification,
  isRpcRequest,
  isRpcResponse,
  normalizeVoiceAliases,
  sanitizeVoiceBrief,
  withNetworkSafety,
  type AgentKind,
  type AliasEntry,
  type BrainProviderKind,
  type DagPlan,
  type DagSynthesisReport,
  type InboundEnvelope,
  type JsonRpcMessage,
  type MachineRecord,
  type ModelEndpointConfig,
  type NodeInspectResult,
  type ProjectRecord,
  type RouterContextSnapshot,
  type RouterDecision,
  type TaskRecord,
} from '@dva/protocol';

export interface BrainImageAttachment {
  attachmentId: string;
  fileName: string;
  mimeType: string;
  storagePath: string;
  dataUrl: string;
}

export interface StagedBrainImagesHandle {
  stageDir: string | null;
  stagedImages: BrainImageAttachment[];
  cleanup: () => void;
}

const MIME_EXT_FALLBACK: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

/**
 * Stages Brain image attachments into a world-traversable (`0755`) ephemeral workspace
 * directory under `/tmp` with `0644` file permissions so privilege-dropped CLI runtimes
 * (such as `agy-hub-proxy.py` dropping root -> non-root UID, or read-only Codex sandboxes)
 * can always read attached screenshots without opening `/data` (`0700`) permissions.
 */
export function stageBrainImagesForCli(images?: BrainImageAttachment[]): StagedBrainImagesHandle {
  if (!images || images.length === 0) {
    return { stageDir: null, stagedImages: [], cleanup: () => undefined };
  }

  const baseTmp =
    process.platform !== 'win32' && fs.existsSync('/tmp') && fs.statSync('/tmp').isDirectory()
      ? '/tmp'
      : os.tmpdir();
  const stageDir = path.join(baseTmp, `dva-brain-img-${crypto.randomUUID()}`);
  fs.mkdirSync(stageDir, { recursive: true, mode: 0o755 });
  try {
    fs.chmodSync(stageDir, 0o755);
  } catch {
    // ignore on platforms without POSIX chmod
  }

  const stagedImages: BrainImageAttachment[] = [];
  for (let i = 0; i < images.length; i++) {
    const img = images[i]!;
    let bytes: Buffer | null = null;
    if (img.storagePath && fs.existsSync(img.storagePath)) {
      try {
        bytes = fs.readFileSync(img.storagePath);
      } catch {
        bytes = null;
      }
    }
    if (!bytes && img.dataUrl) {
      const m = img.dataUrl.match(/^data:([^;]+);base64,([A-Za-z0-9+/=\s]+)$/);
      if (m?.[2]) {
        bytes = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
      }
    }
    if (!bytes || bytes.length === 0) continue;

    const fallbackExt = MIME_EXT_FALLBACK[img.mimeType] || '.png';
    const rawBase = path
      .basename(img.fileName || `attachment-${i + 1}${fallbackExt}`)
      .replace(/[^a-zA-Z0-9._-]/g, '_');
    const safeName = path.extname(rawBase) ? rawBase : `${rawBase}${fallbackExt}`;
    const stagedPath = path.join(stageDir, `${i + 1}-${safeName}`);
    try {
      fs.writeFileSync(stagedPath, bytes, { mode: 0o644 });
      fs.chmodSync(stagedPath, 0o644);
      stagedImages.push({
        ...img,
        storagePath: stagedPath,
      });
    } catch {
      // ignore single failed attachment copy
    }
  }

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      fs.rmSync(stageDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup races
    }
  };

  if (stagedImages.length === 0) {
    cleanup();
    return { stageDir: null, stagedImages: [], cleanup: () => undefined };
  }

  return { stageDir, stagedImages, cleanup };
}

type ChatMessageContent =
  | string
  | Array<
      | { type: 'text'; text: string }
      | { type: 'image_url'; image_url: { url: string } }
    >;

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: ChatMessageContent;
}

export interface ProviderStreamCallbacks {
  signal?: AbortSignal;
  onThinkingDelta?: (delta: string) => void;
  onContentDelta?: (delta: string) => void;
}

export interface BrainRouteOptions {
  memoryProject?: ProjectRecord;
  signal?: AbortSignal;
  recentMessages?: Array<{
    role: 'user' | 'assistant' | 'system';
    contentMd: string;
    meta?: Record<string, unknown> | null;
  }>;
  clientInspections?: NodeInspectResult[];
  attachments?: BrainImageAttachment[];
  onThinkingDelta?: (delta: string) => void;
  onReplyDelta?: (delta: string) => void;
}

class WarmCodexAppServerClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<void> | null = null;
  private activeKey = '';
  private stdoutBuffer = '';
  private idleThreadPromise: Promise<string> | null = null;

  private readonly pendingRpc = new Map<
    string,
    { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();

  private readonly activeTurns = new Map<
    string,
    {
      turnId: string | null;
      accumulated: string;
      callbacks?: ProviderStreamCallbacks;
      resolve: (text: string) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();

  async warmup(cfg: ModelEndpointConfig): Promise<void> {
    if (cfg.provider !== 'codex') return;
    const bin = cfg.codex_binary || 'codex';
    if (!hasLocalBinary(bin)) return;
    try {
      await this.ensureStarted(cfg);
      this.ensureIdleThread();
    } catch {
      // Ignore background warmup failures; turn execution falls back safely
    }
  }

  async readRateLimits(cfg: ModelEndpointConfig): Promise<Record<string, unknown> | null> {
    const bin = cfg.codex_binary || 'codex';
    if (!hasLocalBinary(bin)) return null;
    try {
      await this.ensureStarted(cfg);
      const res = await this.callRpc('account/rateLimits/read', null, 4500);
      return res && typeof res === 'object' ? (res as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  async runTurn(
    cfg: ModelEndpointConfig,
    combinedPrompt: string,
    timeoutMs: number,
    callbacks?: ProviderStreamCallbacks,
    images?: BrainImageAttachment[],
  ): Promise<string> {
    if (callbacks?.signal?.aborted) {
      throw new Error('DVA_ABORTED');
    }
    await this.ensureStarted(cfg);
    if (callbacks?.signal?.aborted) {
      throw new Error('DVA_ABORTED');
    }
    const threadId = await this.claimWarmThread();

    let cleanupAbort: (() => void) | undefined;
    const turnDone = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.activeTurns.delete(threadId);
        reject(new Error(`Warm codex app-server turn timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.activeTurns.set(threadId, {
        turnId: null,
        accumulated: '',
        callbacks,
        resolve,
        reject,
        timer,
      });

      if (callbacks?.signal) {
        const onAbort = () => {
          const entry = this.activeTurns.get(threadId);
          if (!entry) return;
          clearTimeout(entry.timer);
          this.activeTurns.delete(threadId);
          if (entry.turnId) {
            void this.callRpc(
              'turn/interrupt',
              { threadId, turnId: entry.turnId },
              2500,
            ).catch(() => undefined);
          }
          entry.reject(new Error('DVA_ABORTED'));
        };
        callbacks.signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => callbacks.signal?.removeEventListener('abort', onAbort);
      }
    });

    const staged = stageBrainImagesForCli(images);
    const inputItems: Array<Record<string, unknown>> = [
      { type: 'text', text: combinedPrompt, text_elements: [] },
    ];
    for (const img of staged.stagedImages) {
      inputItems.push({ type: 'localImage', path: img.storagePath });
    }
    const params: Record<string, unknown> = {
      threadId,
      cwd: staged.stageDir || os.tmpdir(),
      effort: 'low',
      input: inputItems,
    };
    if (cfg.model && cfg.model !== 'codex-default' && cfg.model !== 'auto') {
      params.model = cfg.model;
    }

    try {
      const started = (await this.callRpc(
        'turn/start',
        params,
        Math.min(timeoutMs, 15_000),
      )) as { turn?: { id?: string } } | undefined;
      const entry = this.activeTurns.get(threadId);
      if (entry && started?.turn?.id) {
        entry.turnId = started.turn.id;
      }
      if (callbacks?.signal?.aborted) {
        if (entry) {
          clearTimeout(entry.timer);
          this.activeTurns.delete(threadId);
          if (entry.turnId) {
            void this.callRpc('turn/interrupt', { threadId, turnId: entry.turnId }, 2500).catch(
              () => undefined,
            );
          }
        }
        throw new Error('DVA_ABORTED');
      }
    } catch (err) {
      cleanupAbort?.();
      staged.cleanup();
      const entry = this.activeTurns.get(threadId);
      if (entry) {
        clearTimeout(entry.timer);
        this.activeTurns.delete(threadId);
      }
      throw err;
    }

    return turnDone.finally(() => {
      cleanupAbort?.();
      staged.cleanup();
    });
  }

  dispose(reason = new Error('Warm codex client disposed')): void {
    this.idleThreadPromise = null;
    this.startPromise = null;
    for (const p of this.pendingRpc.values()) {
      clearTimeout(p.timer);
      p.reject(reason);
    }
    this.pendingRpc.clear();

    for (const t of this.activeTurns.values()) {
      clearTimeout(t.timer);
      t.reject(reason);
    }
    this.activeTurns.clear();

    if (this.proc) {
      try {
        this.proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      this.proc = null;
    }
  }

  private async ensureStarted(cfg: ModelEndpointConfig): Promise<void> {
    const bin = expandHomePath(cfg.codex_binary || 'codex');
    const home = cfg.codex_home ? expandHomePath(cfg.codex_home) : '';
    const key = `${bin}::${home}`;

    if (this.proc && this.activeKey !== key) {
      this.dispose();
    }
    if (this.proc && !this.startPromise) return;
    if (this.startPromise) return this.startPromise;

    this.activeKey = key;
    this.startPromise = (async () => {
      const env = { ...process.env };
      if (home) env.CODEX_HOME = home;

      const child = spawn(
        bin,
        ['-c', 'model_reasoning_effort="low"', 'app-server', '--listen', 'stdio://'],
        { env, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      this.proc = child;
      this.stdoutBuffer = '';

      child.stdout.on('data', (chunk: Buffer) => {
        this.stdoutBuffer += chunk.toString('utf8');
        let idx: number;
        while ((idx = this.stdoutBuffer.indexOf('\n')) !== -1) {
          const line = this.stdoutBuffer.slice(0, idx).trim();
          this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
          if (line) this.handleFrame(line);
        }
      });

      // A pending write can fail after teardown. Only fail the owning process's RPCs.
      const onTransportError = (error: Error) => {
        if (this.proc === child) this.dispose(error);
      };
      child.on('error', onTransportError);
      child.stdin.on('error', onTransportError);
      child.on('exit', () => {
        if (this.proc !== child) return;
        this.proc = null;
        this.dispose(new Error('codex app-server exited'));
      });

      await this.callRpc(
        'initialize',
        {
          clientInfo: { name: 'dva-hub', title: 'D.va Hub Brain', version: '0.1.0' },
          capabilities: null,
        },
        15_000,
      );
      this.writeRaw(createRpcNotification('initialized', undefined));
    })();

    try {
      await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  private ensureIdleThread(): Promise<string> {
    if (!this.idleThreadPromise) {
      this.idleThreadPromise = this.callRpc(
        'thread/start',
        { cwd: os.tmpdir(), ephemeral: true, sandbox: 'read-only' },
        20_000,
      )
        .then((res) => (res as { thread: { id: string } }).thread.id)
        .catch((err) => {
          this.idleThreadPromise = null;
          throw err;
        });
    }
    return this.idleThreadPromise;
  }

  private async claimWarmThread(): Promise<string> {
    const claimed = this.ensureIdleThread();
    this.idleThreadPromise = null;
    const threadId = await claimed;
    // Immediately replenish next warm thread in background for 0ms thread/start on subsequent turn
    void this.ensureIdleThread().catch(() => undefined);
    return threadId;
  }

  private handleFrame(line: string): void {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!raw || typeof raw !== 'object') return;

    const hasId = 'id' in raw && raw.id !== undefined && raw.id !== null;
    const hasMethod = typeof raw.method === 'string';

    // Codex app-server omits `"jsonrpc":"2.0"` on outgoing responses/notifications
    if (hasId && !hasMethod && ('result' in raw || 'error' in raw)) {
      const p = this.pendingRpc.get(String(raw.id));
      if (p) {
        clearTimeout(p.timer);
        this.pendingRpc.delete(String(raw.id));
        const errObj = raw.error as { message?: string } | undefined;
        if (errObj) p.reject(new Error(errObj.message || 'codex rpc error'));
        else p.resolve(raw.result);
      }
      return;
    }

    if (hasId && hasMethod) {
      // Strictly decline any tool/exec approval inside Hub Brain
      this.writeRaw(createRpcResponse(raw.id as string | number, { decision: 'decline' }));
      return;
    }

    if (hasMethod && !hasId) {
      const method = String(raw.method);
      const p = (raw.params ?? {}) as Record<string, unknown>;
      const threadId = String(p.threadId ?? '');
      const turnState = this.activeTurns.get(threadId);
      if (!turnState) return;

      if (method === 'turn/started') {
        const turn = p.turn as { id?: string } | undefined;
        if (turn?.id) turnState.turnId = turn.id;
      } else if (method === 'item/agentMessage/delta') {
        const delta = String(p.delta ?? '');
        if (delta) {
          turnState.accumulated += delta;
          turnState.callbacks?.onContentDelta?.(delta);
        }
      } else if (
        method === 'item/reasoning/summaryTextDelta' ||
        method === 'item/reasoning/textDelta'
      ) {
        const delta = String(p.delta ?? '');
        if (delta) {
          turnState.callbacks?.onThinkingDelta?.(delta);
        }
      } else if (method === 'turn/completed') {
        clearTimeout(turnState.timer);
        this.activeTurns.delete(threadId);
        const turn = (p.turn ?? {}) as { status?: string; error?: { message?: string } | null };
        if (turn.status === 'failed') {
          turnState.reject(new Error(turn.error?.message || 'codex turn failed'));
        } else {
          turnState.resolve(turnState.accumulated.trim());
        }
      }
    }
  }

  private callRpc(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (!this.proc) return Promise.reject(new Error('codex app-server not running'));
    const id = `brain_${crypto.randomUUID().slice(0, 10)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        reject(new Error(`codex app-server '${method}' timed out`));
      }, timeoutMs);
      this.pendingRpc.set(id, { resolve, reject, timer });
      this.writeRaw(createRpcRequest(id, method, params));
    });
  }

  private writeRaw(frame: unknown): void {
    if (this.proc && !this.proc.killed) {
      this.proc.stdin.write(JSON.stringify(frame) + '\n');
    }
  }
}

export interface DelegatedInferOutput {
  text: string;
  machineId?: string;
  displayName?: string;
  usedAgentKind?: AgentKind;
  driverVersion?: string;
}

export type DelegatedNodeInferFn = (
  agentKind: AgentKind,
  systemPrompt: string,
  userPrompt: string,
  timeoutMs: number,
  model?: string,
) => Promise<string | DelegatedInferOutput | null>;

export interface BrainProviderSavedProfile {
  model: string;
  base_url: string;
  api_key: string;
}

export interface BrainQuotaInfo {
  available: boolean;
  remainingPercent: number | null;
  secondaryRemainingPercent?: number | null;
  summaryText: string;
  shortBadge: string;
  resetLabel?: string | null;
  tone: 'ok' | 'warn' | 'low';
  updatedAt: number;
}

export interface BrainRuntimeSnapshot {
  configuredProvider: BrainProviderKind;
  configuredModel: string;
  activeProvider: BrainProviderKind | AgentKind;
  activeProviderLabel: string;
  resolvedModel: string;
  status: 'ready' | 'failover' | 'unconfigured';
  locationLabel: string;
  detail: string;
  composerBadge: string;
  codexDefaultModel: string | null;
  codexCliVersion: string | null;
  quota?: BrainQuotaInfo | null;
}

export interface BrainProviderChoiceDescriptor {
  id: BrainProviderKind;
  label: string;
  needsApiKey: boolean;
  ready: boolean;
  statusTone: 'online' | 'warn' | 'unready';
  statusBadge: string;
  hasApiKey: boolean;
  maskedApiKey: string;
  defaultModel: string;
  savedModel: string;
  savedBaseUrl: string;
  suggestedModels: Array<{ id: string; label: string }>;
  quota?: BrainQuotaInfo | null;
}

const execFileAsync = promisify(execFile);

const PROVIDER_LABELS: Record<string, string> = {
  codex: 'OpenAI GPT',
  gemini: 'Google Gemini',
  antigravity: 'Google Gemini',
  claude: 'Claude',
  deepseek: 'DeepSeek',
  doubao: '豆包',
  'openai-compatible': 'OpenAI 兼容',
  mock: '内置规则',
};

const DEFAULT_BASE_URLS: Partial<Record<BrainProviderKind, string>> = {
  deepseek: 'https://api.deepseek.com/v1',
  doubao: 'https://ark.cn-beijing.volces.com/api/v3',
  'openai-compatible': 'https://api.openai.com/v1',
};

function maskApiKey(val: string | undefined): string {
  if (!val) return '';
  if (val.length <= 8) return '****';
  return `${val.slice(0, 4)}****${val.slice(-4)}`;
}

function compactVer(v: string | undefined): string {
  if (!v) return '';
  const m = v.match(/\d+\.\d+(?:\.\d+)?/);
  return m ? m[0] : v.trim();
}

function extractUrlHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).host;
  } catch {
    return rawUrl.replace(/^https?:\/\//, '').split('/')[0] || 'API';
  }
}

let cachedCodexEnv: {
  key: string;
  expiresAt: number;
  defaultModel: string | null;
  reasoningEffort: string | null;
  cliVersion: string | null;
  discoveredModels: string[];
} | null = null;

function inspectLocalCodexEnvironment(cfg: ModelEndpointConfig): {
  defaultModel: string | null;
  reasoningEffort: string | null;
  cliVersion: string | null;
  discoveredModels: string[];
} {
  const bin = cfg.codex_binary || 'codex';
  const homeDir = expandHomePath(cfg.codex_home || process.env.CODEX_HOME || '~/.codex');
  const key = `${bin}::${homeDir}`;
  if (cachedCodexEnv && cachedCodexEnv.key === key && Date.now() < cachedCodexEnv.expiresAt) {
    return cachedCodexEnv;
  }

  let defaultModel: string | null = null;
  let reasoningEffort: string | null;
  reasoningEffort = null;
  const discoveredModels: string[] = [];

  const tomlPath = path.join(homeDir, 'config.toml');
  try {
    if (fs.existsSync(tomlPath)) {
      const tomlRaw = fs.readFileSync(tomlPath, 'utf8');
      const mModel = tomlRaw.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
      if (mModel?.[1]) defaultModel = mModel[1].trim();
      const mEffort = tomlRaw.match(/^\s*model_reasoning_effort\s*=\s*["']([^"']+)["']/m);
      if (mEffort?.[1]) reasoningEffort = mEffort[1].trim();
    }
  } catch {
    // ignore
  }

  const modelsCachePath = path.join(homeDir, 'models_cache.json');
  try {
    if (fs.existsSync(modelsCachePath)) {
      const parsedCache = JSON.parse(fs.readFileSync(modelsCachePath, 'utf8')) as {
        client_version?: string;
        models?: Array<{ slug?: string; default_reasoning_level?: string; visibility?: string }>;
      };
      const list = Array.isArray(parsedCache.models) ? parsedCache.models : [];
      for (const item of list) {
        if (item?.slug && item.visibility !== 'hide' && discoveredModels.length < 5) {
          discoveredModels.push(item.slug);
        }
      }
      if (!defaultModel && list[0]?.slug) {
        defaultModel = list[0].slug;
      }
      if (!reasoningEffort && list[0]?.default_reasoning_level) {
        reasoningEffort = list[0].default_reasoning_level;
      }
    }
  } catch {
    // ignore
  }

  let cliVersion: string | null = null;
  if (hasLocalBinary(bin)) {
    try {
      const resolvedBin = bin.includes('/') ? expandHomePath(bin) : bin;
      // Synchronous lightweight check only once per 30s
      const child = spawn(resolvedBin, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] });
      child.on('error', () => undefined);
      let out = '';
      child.stdout?.on('data', (d: Buffer) => {
        out += d.toString('utf8');
      });
      child.on('close', (code) => {
        if (code === 0 && out.trim() && cachedCodexEnv && cachedCodexEnv.key === key) {
          cachedCodexEnv.cliVersion = out.trim().split(/\r?\n/)[0]?.trim() || null;
        }
      });
    } catch {
      // ignore
    }
  }

  const prevVer = cachedCodexEnv?.key === key ? cachedCodexEnv.cliVersion : null;
  cachedCodexEnv = {
    key,
    expiresAt: Date.now() + 30_000,
    defaultModel,
    reasoningEffort,
    cliVersion: cliVersion || prevVer,
    discoveredModels,
  };
  return cachedCodexEnv;
}

interface HubGeminiRunner {
  command: string;
  prefixArgs: string[];
  displayPath: string;
}

function resolveHubGeminiRunner(): HubGeminiRunner | null {
  const optAgy = '/opt/agy-cli/agy';
  if (fs.existsSync(optAgy)) {
    const proxyCandidates = [
      path.resolve(process.cwd(), 'deploy/server/agy-hub-proxy.py'),
      '/app/deploy/server/agy-hub-proxy.py',
      path.resolve(process.cwd(), 'deploy/hh-server/agy-hub-proxy.py'),
      '/app/deploy/hh-server/agy-hub-proxy.py',
    ];
    for (const scriptPath of proxyCandidates) {
      if (fs.existsSync(scriptPath)) {
        return {
          command: 'python3',
          prefixArgs: ['-I', scriptPath],
          displayPath: optAgy,
        };
      }
    }
    return { command: optAgy, prefixArgs: [], displayPath: optAgy };
  }

  const candidates = [
    path.join(os.homedir(), '.local', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
  ];
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    candidates.push(path.join(dir, 'agy'));
  }
  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) {
        fs.accessSync(c, fs.constants.X_OK);
        return { command: c, prefixArgs: [], displayPath: c };
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function normalizeGeminiModelSlug(raw: string | undefined): string {
  const trimmed = (raw || '').trim();
  if (!trimmed || trimmed === 'default' || trimmed === 'codex-default' || trimmed === 'auto') {
    return 'gemini-4-neon-low';
  }
  if (trimmed === 'pro') return 'gemini-4-neon-medium';
  if (trimmed === 'flash') return 'gemini-4-hydrogen-low';
  return trimmed;
}

let cachedGeminiEnv: {
  expiresAt: number;
  ready: boolean;
  cliVersion: string | null;
} | null = null;

function inspectLocalGeminiEnvironment(): {
  ready: boolean;
  cliVersion: string | null;
} {
  if (cachedGeminiEnv && Date.now() < cachedGeminiEnv.expiresAt) {
    return cachedGeminiEnv;
  }
  const runner = resolveHubGeminiRunner();
  if (!runner) {
    cachedGeminiEnv = { expiresAt: Date.now() + 30_000, ready: false, cliVersion: null };
    return cachedGeminiEnv;
  }

  const agyHome = process.env.AGY_HOME || os.homedir();
  const hasAuthDir =
    fs.existsSync(path.join(agyHome, '.gemini')) ||
    fs.existsSync(path.join(os.homedir(), '.gemini', 'antigravity'));

  const prevReady = cachedGeminiEnv?.ready ?? hasAuthDir;
  const prevVer = cachedGeminiEnv?.cliVersion ?? null;
  cachedGeminiEnv = {
    expiresAt: Date.now() + 60_000,
    ready: prevReady || true,
    cliVersion: prevVer,
  };

  try {
    const verChild = spawn(runner.command, [...runner.prefixArgs, '--version'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    verChild.on('error', () => undefined);
    let verOut = '';
    verChild.stdout?.on('data', (d: Buffer) => (verOut += d.toString('utf8')));
    verChild.on('close', (code) => {
      if (code === 0 && verOut.trim() && cachedGeminiEnv) {
        cachedGeminiEnv.cliVersion = verOut.trim().split(/\r?\n/)[0]?.trim() || null;
      }
    });

    const statusChild = spawn(runner.command, [...runner.prefixArgs, 'login', '--status'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    statusChild.on('error', () => undefined);
    statusChild.on('close', (code) => {
      if (cachedGeminiEnv) {
        cachedGeminiEnv.ready = code === 0 || Boolean(process.env.GEMINI_API_KEY);
      }
    });
  } catch {
    // ignore
  }

  return cachedGeminiEnv;
}

function hasLocalBinary(binPath: string): boolean {
  if (!binPath) return false;
  if (binPath.includes('/')) {
    return fs.existsSync(expandHomePath(binPath));
  }
  const pathDirs = (process.env.PATH || '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin').split(':');
  return pathDirs.some((dir) => dir && fs.existsSync(path.join(dir, binPath)));
}

export interface AssistantPersonaSnapshot {
  name: string;
  soulMd: string;
}

export class DualTierBrain {
  private routerConfig: ModelEndpointConfig;
  private plannerConfig: ModelEndpointConfig;
  private providerProfiles: Partial<Record<BrainProviderKind, BrainProviderSavedProfile>> = {};
  private relatedMemory: (text: string, project?: ProjectRecord) => string = () => '';

  setRelatedMemoryProvider(fn: (text: string, project?: ProjectRecord) => string): void {
    this.relatedMemory = fn;
  }

  private startupMemoryProvider: () => string = () => '';
  private assistantPersonaProvider: () => AssistantPersonaSnapshot = () => ({
    name: 'D.va',
    soulMd: '',
  });
  private delegatedNodeInfer: DelegatedNodeInferFn | null = null;
  private readonly warmCodex = new WarmCodexAppServerClient();
  private localCodexCooldownUntil = 0;
  private readonly quotaCache = new Map<
    string,
    { expiresAt: number; info: BrainQuotaInfo | null; inflight?: Promise<void> }
  >();

  constructor(
    routerConfig: ModelEndpointConfig,
    plannerConfig: ModelEndpointConfig,
    initialProfiles?: Partial<Record<BrainProviderKind, BrainProviderSavedProfile>>,
  ) {
    this.routerConfig = this.normalizeSlotConfig({ ...routerConfig });
    this.plannerConfig = this.normalizeSlotConfig({ ...plannerConfig });
    if (initialProfiles) {
      for (const [k, v] of Object.entries(initialProfiles)) {
        if (v) {
          this.providerProfiles[k as BrainProviderKind] = { ...v };
        }
      }
    }
    this.syncProfileFromSlot(this.routerConfig);
    void inspectLocalCodexEnvironment(this.routerConfig);
    void inspectLocalGeminiEnvironment();
  }

  private normalizeProviderId(provider: BrainProviderKind): BrainProviderKind {
    if (provider === 'antigravity') return 'gemini';
    return provider;
  }

  private syncProfileFromSlot(slot: ModelEndpointConfig): void {
    const normProv = this.normalizeProviderId(slot.provider);
    const existing = this.providerProfiles[normProv];
    this.providerProfiles[normProv] = {
      model: slot.model || existing?.model || '',
      base_url: slot.base_url || existing?.base_url || DEFAULT_BASE_URLS[normProv] || '',
      api_key: slot.api_key || existing?.api_key || '',
    };
  }

  async warmup(): Promise<void> {
    inspectLocalCodexEnvironment(this.routerConfig);
    inspectLocalGeminiEnvironment();
    await this.warmCodex.warmup(this.routerConfig);
    if (this.routerConfig.provider !== 'mock') {
      await this.ensureQuotasWarm(1800);
    }
  }

  async ensureQuotasWarm(maxWaitMs: number = 1200): Promise<void> {
    if (this.routerConfig.provider === 'mock') return;
    const tasks: Promise<void>[] = [];
    if (hasLocalBinary(this.routerConfig.codex_binary || 'codex')) {
      tasks.push(this.refreshProviderQuota('codex'));
    }
    if (resolveHubGeminiRunner()) {
      tasks.push(this.refreshProviderQuota('gemini'));
    }
    if (this.providerProfiles.deepseek?.api_key?.trim()) {
      tasks.push(this.refreshProviderQuota('deepseek'));
    }
    if (tasks.length === 0) return;
    await Promise.race([
      Promise.allSettled(tasks).then(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, maxWaitMs)),
    ]);
  }

  private getCachedQuota(provider: BrainProviderKind): BrainQuotaInfo | null {
    if (this.routerConfig.provider === 'mock') return null;
    const norm = this.normalizeProviderId(provider);
    const entry = this.quotaCache.get(norm);
    if (!entry || Date.now() >= entry.expiresAt) {
      void this.refreshProviderQuota(norm);
    }
    return entry?.info ?? null;
  }

  private refreshProviderQuota(provider: BrainProviderKind): Promise<void> {
    const norm = this.normalizeProviderId(provider);
    const now = Date.now();
    const cur = this.quotaCache.get(norm);
    if (cur && now < cur.expiresAt) return Promise.resolve();
    if (cur?.inflight) return cur.inflight;

    const inflight = (async () => {
      let info: BrainQuotaInfo | null = null;
      try {
        if (norm === 'codex') {
          info = await this.probeCodexQuota();
        } else if (norm === 'gemini') {
          info = await this.probeGeminiQuota();
        } else if (norm === 'deepseek') {
          info = await this.probeDeepSeekQuota();
        }
      } catch {
        info = cur?.info ?? null;
      }
      const resolvedInfo = info ?? cur?.info ?? null;
      this.quotaCache.set(norm, {
        expiresAt: Date.now() + (resolvedInfo ? 180_000 : 25_000),
        info: resolvedInfo,
      });
    })();

    this.quotaCache.set(norm, {
      expiresAt: cur?.expiresAt ?? 0,
      info: cur?.info ?? null,
      inflight,
    });
    return inflight;
  }

  private formatResetTime(rawSecOrMs: number, windowMins: number): string | null {
    if (!Number.isFinite(rawSecOrMs) || rawSecOrMs <= 0) return null;
    const ms = rawSecOrMs < 10_000_000_000 ? rawSecOrMs * 1000 : rawSecOrMs;
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return null;
    if (windowMins >= 1440) {
      const fmt = d.toLocaleDateString('zh-CN', {
        timeZone: 'Asia/Shanghai',
        month: '2-digit',
        day: '2-digit',
      });
      return `${fmt.replace(/\//g, '-')} 重置`;
    }
    const fmt = d.toLocaleTimeString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    return `${fmt} 重置`;
  }

  private async probeCodexQuota(): Promise<BrainQuotaInfo | null> {
    const res = await this.warmCodex.readRateLimits(this.routerConfig);
    const rl = (res?.rateLimits ?? res) as
      | {
          primary?: { usedPercent?: number; windowDurationMins?: number; resetsAt?: number } | null;
          secondary?: { usedPercent?: number; windowDurationMins?: number; resetsAt?: number } | null;
        }
      | undefined;
    const primary = rl?.primary;
    if (!primary || typeof primary.usedPercent !== 'number') return null;

    const pRem = Math.max(0, Math.min(100, Math.round(100 - primary.usedPercent)));
    const pMins = Number(primary.windowDurationMins || 0);
    const pLabel = pMins >= 9000 ? '周剩余' : pMins >= 240 ? '5h 剩余' : '剩余';
    const resetLabel = this.formatResetTime(Number(primary.resetsAt || 0), pMins);

    let sRem: number | null = null;
    const parts = [`${pLabel} ${pRem}%`];
    if (rl?.secondary && typeof rl.secondary.usedPercent === 'number') {
      sRem = Math.max(0, Math.min(100, Math.round(100 - rl.secondary.usedPercent)));
      const sMins = Number(rl.secondary.windowDurationMins || 0);
      const sLabel = sMins >= 9000 ? '周剩余' : sMins >= 240 ? '5h 剩余' : '剩余';
      parts.push(`${sLabel} ${sRem}%`);
    }
    if (resetLabel) parts.push(resetLabel);

    const minRem = sRem !== null ? Math.min(pRem, sRem) : pRem;
    return {
      available: true,
      remainingPercent: pRem,
      secondaryRemainingPercent: sRem,
      summaryText: parts.join(' · '),
      shortBadge: `${pRem}%`,
      resetLabel,
      tone: minRem <= 15 ? 'low' : minRem <= 35 ? 'warn' : 'ok',
      updatedAt: Date.now(),
    };
  }

  private async probeGeminiQuota(): Promise<BrainQuotaInfo | null> {
    const runner = resolveHubGeminiRunner();
    if (!runner) return null;
    const { stdout } = await execFileAsync(runner.command, [...runner.prefixArgs, 'usage'], {
      timeout: 16_000,
    });
    const mFive = stdout.match(/Gemini Models\tFive Hour Limit Remaining\t(\d+)%/i);
    const mWeek = stdout.match(/Gemini Models\tWeekly Limit Remaining\t(\d+)%/i);
    const fiveRem = mFive?.[1] !== undefined ? Number(mFive[1]) : null;
    const weekRem = mWeek?.[1] !== undefined ? Number(mWeek[1]) : null;
    if (fiveRem === null && weekRem === null) return null;

    const primaryRem = fiveRem ?? weekRem ?? 0;
    const parts: string[] = [];
    if (fiveRem !== null) parts.push(`5h 剩余 ${fiveRem}%`);
    if (weekRem !== null) parts.push(`周剩余 ${weekRem}%`);
    const minRem =
      fiveRem !== null && weekRem !== null ? Math.min(fiveRem, weekRem) : primaryRem;

    return {
      available: true,
      remainingPercent: primaryRem,
      secondaryRemainingPercent: fiveRem !== null ? weekRem : null,
      summaryText: parts.join(' · '),
      shortBadge: `${primaryRem}%`,
      resetLabel: null,
      tone: minRem <= 15 ? 'low' : minRem <= 35 ? 'warn' : 'ok',
      updatedAt: Date.now(),
    };
  }

  private async probeDeepSeekQuota(): Promise<BrainQuotaInfo | null> {
    const prof = this.providerProfiles.deepseek;
    const apiKey = prof?.api_key?.trim();
    if (!apiKey) return null;
    const baseUrl = prof?.base_url?.trim() || DEFAULT_BASE_URLS.deepseek!;
    let origin = 'https://api.deepseek.com';
    try {
      origin = new URL(baseUrl).origin;
    } catch {
      // fallback default origin
    }
    const resp = await fetch(`${origin}/user/balance`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(4500),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as {
      is_available?: boolean;
      balance_infos?: Array<{ currency?: string; total_balance?: string }>;
    };
    const info = data.balance_infos?.[0];
    if (!info?.total_balance) return null;
    const sym = info.currency === 'USD' ? '$' : '¥';
    const num = Number(info.total_balance);
    return {
      available: data.is_available !== false,
      remainingPercent: null,
      summaryText: `余额 ${sym}${info.total_balance}`,
      shortBadge: `${sym}${info.total_balance}`,
      resetLabel: null,
      tone: num <= 0 ? 'low' : num < 5 ? 'warn' : 'ok',
      updatedAt: Date.now(),
    };
  }

  dispose(): void {
    this.warmCodex.dispose();
  }

  setStartupMemoryProvider(fn: () => string): void {
    this.startupMemoryProvider = fn;
  }

  setAssistantPersonaProvider(fn: () => AssistantPersonaSnapshot): void {
    this.assistantPersonaProvider = fn;
  }

  setDelegatedNodeInfer(fn: DelegatedNodeInferFn): void {
    this.delegatedNodeInfer = fn;
  }

  getConfigs(): {
    router: ModelEndpointConfig;
    planner: ModelEndpointConfig;
    profiles: Partial<Record<BrainProviderKind, BrainProviderSavedProfile>>;
  } {
    const profilesCopy: Partial<Record<BrainProviderKind, BrainProviderSavedProfile>> = {};
    for (const [k, v] of Object.entries(this.providerProfiles)) {
      if (v) profilesCopy[k as BrainProviderKind] = { ...v };
    }
    return {
      router: { ...this.routerConfig },
      planner: { ...this.plannerConfig },
      profiles: profilesCopy,
    };
  }

  getSavedProfileForProvider(provider: BrainProviderKind): BrainProviderSavedProfile | undefined {
    return this.providerProfiles[this.normalizeProviderId(provider)];
  }

  saveProviderProfileOnly(
    provider: BrainProviderKind,
    patch: Partial<ModelEndpointConfig>,
  ): {
    router: ModelEndpointConfig;
    planner: ModelEndpointConfig;
    profiles: Partial<Record<BrainProviderKind, BrainProviderSavedProfile>>;
  } {
    const normProvider = this.normalizeProviderId(provider);
    if (normProvider === this.normalizeProviderId(this.routerConfig.provider)) {
      return this.updateConfigs({
        router: { ...patch, provider: normProvider },
        planner: {
          ...patch,
          provider: normProvider,
          model:
            normProvider === 'deepseek' && patch.model === 'deepseek-chat'
              ? 'deepseek-reasoner'
              : normProvider === 'gemini' && patch.model === 'gemini-4-hydrogen-low'
                ? 'gemini-4-neon-medium'
                : patch.model ?? this.plannerConfig.model,
        },
      });
    }

    const existing = this.providerProfiles[normProvider];
    const resolvedKey =
      patch.api_key === '__KEEP__' || patch.api_key === undefined
        ? existing?.api_key ?? ''
        : patch.api_key;
    const resolvedUrl =
      (patch.base_url !== undefined ? patch.base_url.trim() : existing?.base_url) ||
      DEFAULT_BASE_URLS[normProvider] ||
      '';
    const resolvedModel = (patch.model ?? existing?.model ?? '').trim();

    this.providerProfiles[normProvider] = {
      model: resolvedModel,
      base_url: resolvedUrl,
      api_key: resolvedKey,
    };
    return this.getConfigs();
  }

  updateConfigs(patch: {
    router?: Partial<ModelEndpointConfig>;
    planner?: Partial<ModelEndpointConfig>;
  }): {
    router: ModelEndpointConfig;
    planner: ModelEndpointConfig;
    profiles: Partial<Record<BrainProviderKind, BrainProviderSavedProfile>>;
  } {
    if (patch.router) {
      const nextProvider = this.normalizeProviderId(
        (patch.router.provider ?? this.routerConfig.provider) as BrainProviderKind,
      );
      const savedForTarget = this.providerProfiles[nextProvider];
      const fallbackExistingKey =
        savedForTarget?.api_key ??
        (this.normalizeProviderId(this.routerConfig.provider) === nextProvider
          ? this.routerConfig.api_key
          : '');

      const resolvedKey =
        patch.router.api_key === '__KEEP__' || patch.router.api_key === undefined
          ? fallbackExistingKey
          : patch.router.api_key;

      this.routerConfig = this.normalizeSlotConfig({
        ...this.routerConfig,
        ...patch.router,
        provider: nextProvider,
        base_url:
          patch.router.base_url !== undefined
            ? patch.router.base_url
            : this.normalizeProviderId(this.routerConfig.provider) === nextProvider
              ? this.routerConfig.base_url
              : savedForTarget?.base_url ?? DEFAULT_BASE_URLS[nextProvider] ?? '',
        api_key: resolvedKey,
      });
      this.syncProfileFromSlot(this.routerConfig);
    }
    if (patch.planner) {
      const nextPlannerProvider = this.normalizeProviderId(
        (patch.planner.provider ?? this.plannerConfig.provider) as BrainProviderKind,
      );
      const savedForTarget = this.providerProfiles[nextPlannerProvider];
      const fallbackExistingKey =
        savedForTarget?.api_key ??
        (this.normalizeProviderId(this.plannerConfig.provider) === nextPlannerProvider
          ? this.plannerConfig.api_key
          : '');

      this.plannerConfig = this.normalizeSlotConfig({
        ...this.plannerConfig,
        ...patch.planner,
        provider: nextPlannerProvider,
        api_key:
          patch.planner.api_key === '__KEEP__' || patch.planner.api_key === undefined
            ? fallbackExistingKey
            : patch.planner.api_key,
      });
    }
    if (this.routerConfig.provider === 'codex') {
      void this.warmCodex.warmup(this.routerConfig);
    } else if (!hasLocalBinary(this.routerConfig.codex_binary || 'codex')) {
      this.warmCodex.dispose();
    }
    return this.getConfigs();
  }

  getRuntimeSnapshot(_machines: MachineRecord[] = []): BrainRuntimeSnapshot {
    const cfg = this.routerConfig;
    const normProv = this.normalizeProviderId(cfg.provider);
    const codexEnv = inspectLocalCodexEnvironment(cfg);
    const geminiEnv = inspectLocalGeminiEnvironment();
    const configuredLabel = PROVIDER_LABELS[normProv] || normProv;

    if (normProv === 'codex') {
      const explicitModel =
        cfg.model && cfg.model !== 'codex-default' && cfg.model !== 'auto' ? cfg.model.trim() : '';
      const resolvedCodexModel = explicitModel || codexEnv.defaultModel || 'gpt-5.4';
      const localHasBin = hasLocalBinary(cfg.codex_binary || 'codex');
      const inCooldown = Date.now() < this.localCodexCooldownUntil;

      if (localHasBin && !inCooldown) {
        const quota = this.getCachedQuota('codex');
        const parts = ['OpenAI GPT', 'Hub 服务端'];
        if (codexEnv.reasoningEffort) parts.push(`推理强度 ${codexEnv.reasoningEffort}`);
        if (quota?.summaryText) parts.push(quota.summaryText);
        return {
          configuredProvider: 'codex',
          configuredModel: cfg.model,
          activeProvider: 'codex',
          activeProviderLabel: 'OpenAI GPT',
          resolvedModel: resolvedCodexModel,
          status: 'ready',
          locationLabel: 'Hub 服务端',
          detail: parts.join(' · '),
          composerBadge: resolvedCodexModel,
          codexDefaultModel: codexEnv.defaultModel,
          codexCliVersion: codexEnv.cliVersion,
          quota,
        };
      }

      if (inCooldown && geminiEnv.ready) {
        const fallbackGeminiModel = normalizeGeminiModelSlug(this.providerProfiles.gemini?.model);
        const quota = this.getCachedQuota('gemini');
        return {
          configuredProvider: 'codex',
          configuredModel: cfg.model,
          activeProvider: 'gemini',
          activeProviderLabel: 'Google Gemini',
          resolvedModel: fallbackGeminiModel,
          status: 'failover',
          locationLabel: 'Hub 服务端',
          detail: 'OpenAI GPT 额度受限 · 已自动切换至服务端 Google Gemini',
          composerBadge: fallbackGeminiModel,
          codexDefaultModel: codexEnv.defaultModel,
          codexCliVersion: codexEnv.cliVersion,
          quota,
        };
      }

      return {
        configuredProvider: 'codex',
        configuredModel: cfg.model,
        activeProvider: 'codex',
        activeProviderLabel: 'OpenAI GPT',
        resolvedModel: resolvedCodexModel,
        status: 'unconfigured',
        locationLabel: 'Hub 服务端',
        detail: inCooldown ? 'OpenAI GPT 额度受限' : 'Hub 服务端未检测到 GPT 运行环境',
        composerBadge: `${resolvedCodexModel} · 未就绪`,
        codexDefaultModel: codexEnv.defaultModel,
        codexCliVersion: codexEnv.cliVersion,
      };
    }

    if (normProv === 'gemini') {
      const resolvedGeminiModel = normalizeGeminiModelSlug(cfg.model);
      if (geminiEnv.ready) {
        const quota = this.getCachedQuota('gemini');
        const parts = ['Google Gemini', 'Hub 服务端'];
        if (geminiEnv.cliVersion) parts.push(`运行时 ${geminiEnv.cliVersion}`);
        if (quota?.summaryText) parts.push(quota.summaryText);
        return {
          configuredProvider: 'gemini',
          configuredModel: resolvedGeminiModel,
          activeProvider: 'gemini',
          activeProviderLabel: 'Google Gemini',
          resolvedModel: resolvedGeminiModel,
          status: 'ready',
          locationLabel: 'Hub 服务端',
          detail: parts.join(' · '),
          composerBadge: resolvedGeminiModel,
          codexDefaultModel: codexEnv.defaultModel,
          codexCliVersion: codexEnv.cliVersion,
          quota,
        };
      }
      return {
        configuredProvider: 'gemini',
        configuredModel: resolvedGeminiModel,
        activeProvider: 'gemini',
        activeProviderLabel: 'Google Gemini',
        resolvedModel: resolvedGeminiModel,
        status: 'unconfigured',
        locationLabel: 'Hub 服务端',
        detail: 'Hub 服务端尚未完成 Google Gemini 登录授权',
        composerBadge: 'Gemini · 未登录',
        codexDefaultModel: codexEnv.defaultModel,
        codexCliVersion: codexEnv.cliVersion,
      };
    }

    if (normProv === 'mock') {
      return {
        configuredProvider: 'mock',
        configuredModel: cfg.model || 'deterministic',
        activeProvider: 'mock',
        activeProviderLabel: '内置规则',
        resolvedModel: 'deterministic',
        status: 'ready',
        locationLabel: 'Hub 服务端',
        detail: '内置确定性规则引擎',
        composerBadge: '内置规则',
        codexDefaultModel: codexEnv.defaultModel,
        codexCliVersion: codexEnv.cliVersion,
      };
    }

    const resolvedApiModel = cfg.model || 'default';
    const hasKey = Boolean(cfg.api_key && cfg.api_key.trim());
    const host = extractUrlHost(cfg.base_url || DEFAULT_BASE_URLS[normProv] || '');
    if (hasKey) {
      const quota = normProv === 'deepseek' ? this.getCachedQuota('deepseek') : null;
      const parts = [configuredLabel, host];
      if (quota?.summaryText) parts.push(quota.summaryText);
      return {
        configuredProvider: normProv,
        configuredModel: cfg.model,
        activeProvider: normProv,
        activeProviderLabel: configuredLabel,
        resolvedModel: resolvedApiModel,
        status: 'ready',
        locationLabel: 'API 直连',
        detail: parts.join(' · '),
        composerBadge: resolvedApiModel,
        codexDefaultModel: codexEnv.defaultModel,
        codexCliVersion: codexEnv.cliVersion,
        quota,
      };
    }

    return {
      configuredProvider: normProv,
      configuredModel: cfg.model,
      activeProvider: normProv,
      activeProviderLabel: configuredLabel,
      resolvedModel: resolvedApiModel,
      status: 'unconfigured',
      locationLabel: '未配置密钥',
      detail: `尚未填写 ${configuredLabel} API Key`,
      composerBadge: `${configuredLabel} · 未配密钥`,
      codexDefaultModel: codexEnv.defaultModel,
      codexCliVersion: codexEnv.cliVersion,
    };
  }

  getProviderChoices(_machines: MachineRecord[] = []): BrainProviderChoiceDescriptor[] {
    const codexEnv = inspectLocalCodexEnvironment(this.routerConfig);
    const geminiEnv = inspectLocalGeminiEnvironment();

    const codexLocalOk = hasLocalBinary(this.routerConfig.codex_binary || 'codex');
    const codexCooldown = Date.now() < this.localCodexCooldownUntil;

    const codexDefaultLabel = codexEnv.defaultModel || 'gpt-5.4';
    const codexSaved =
      this.providerProfiles.codex?.model && this.providerProfiles.codex.model !== 'codex-default'
        ? this.providerProfiles.codex.model
        : '';

    const geminiSaved = normalizeGeminiModelSlug(
      this.providerProfiles.gemini?.model || this.providerProfiles.antigravity?.model,
    );

    const dsProfile = this.providerProfiles.deepseek;
    const dsHasKey = Boolean(dsProfile?.api_key?.trim());

    const dbProfile = this.providerProfiles.doubao;
    const dbHasKey = Boolean(dbProfile?.api_key?.trim());

    const oaiProfile = this.providerProfiles['openai-compatible'];
    const oaiHasKey = Boolean(oaiProfile?.api_key?.trim());

    const codexQuota = codexLocalOk ? this.getCachedQuota('codex') : null;
    const geminiQuota = geminiEnv.ready ? this.getCachedQuota('gemini') : null;
    const dsQuota = dsHasKey ? this.getCachedQuota('deepseek') : null;

    return [
      {
        id: 'codex',
        label: 'OpenAI GPT',
        needsApiKey: false,
        ready: codexLocalOk && !codexCooldown,
        statusTone: codexLocalOk && !codexCooldown ? 'online' : codexCooldown ? 'warn' : 'unready',
        statusBadge:
          codexLocalOk && !codexCooldown
            ? `已就绪 · ${codexSaved || codexEnv.defaultModel || 'Hub 服务端'}`
            : codexCooldown
              ? '额度受限 · 自动接管'
              : '服务端未就绪',
        hasApiKey: false,
        maskedApiKey: '',
        defaultModel: codexEnv.defaultModel || '',
        savedModel: codexSaved,
        savedBaseUrl: '',
        quota: codexQuota,
        suggestedModels: [
          { id: '', label: `默认 ${codexDefaultLabel}` },
          ...(codexEnv.discoveredModels.length > 0
            ? codexEnv.discoveredModels
                .filter((slug) => slug !== codexEnv.defaultModel)
                .slice(0, 4)
                .map((slug) => ({ id: slug, label: slug }))
            : [
                { id: 'gpt-5.4', label: 'gpt-5.4' },
                { id: 'gpt-5.3-codex', label: 'gpt-5.3-codex' },
                { id: 'o3', label: 'o3' },
              ]),
        ],
      },
      {
        id: 'gemini',
        label: 'Google Gemini',
        needsApiKey: false,
        ready: geminiEnv.ready,
        statusTone: geminiEnv.ready ? 'online' : 'unready',
        statusBadge: geminiEnv.ready ? `已就绪 · ${geminiSaved}` : '服务端未就绪',
        hasApiKey: false,
        maskedApiKey: '',
        defaultModel: 'gemini-4-neon-low',
        savedModel: geminiSaved,
        savedBaseUrl: '',
        quota: geminiQuota,
        suggestedModels: [
          { id: 'gemini-4-neon-low', label: 'gemini-4-neon-low' },
          { id: 'gemini-4-neon-medium', label: 'gemini-4-neon-medium' },
          { id: 'gemini-4-neon-high', label: 'gemini-4-neon-high' },
          { id: 'gemini-4-carbon-medium', label: 'gemini-4-carbon-medium' },
          { id: 'gemini-4-hydrogen-low', label: 'gemini-4-hydrogen-low' },
          { id: 'gemini-4-hydrogen-medium', label: 'gemini-4-hydrogen-medium' },
        ],
      },
      {
        id: 'deepseek',
        label: 'DeepSeek',
        needsApiKey: true,
        ready: dsHasKey,
        statusTone: dsHasKey ? 'online' : 'unready',
        statusBadge: dsHasKey ? `已配置 · ${dsProfile?.model || 'deepseek-chat'}` : '未配置密钥',
        hasApiKey: dsHasKey,
        maskedApiKey: maskApiKey(dsProfile?.api_key),
        defaultModel: 'deepseek-chat',
        savedModel: dsProfile?.model || 'deepseek-chat',
        savedBaseUrl: dsProfile?.base_url || DEFAULT_BASE_URLS.deepseek!,
        quota: dsQuota,
        suggestedModels: [
          { id: 'deepseek-chat', label: 'deepseek-chat' },
          { id: 'deepseek-reasoner', label: 'deepseek-reasoner' },
        ],
      },
      {
        id: 'doubao',
        label: '豆包',
        needsApiKey: true,
        ready: dbHasKey,
        statusTone: dbHasKey ? 'online' : 'unready',
        statusBadge: dbHasKey ? `已配置 · ${dbProfile?.model || 'doubao'}` : '未配置密钥',
        hasApiKey: dbHasKey,
        maskedApiKey: maskApiKey(dbProfile?.api_key),
        defaultModel: 'doubao-seed-1-6-flash-250828',
        savedModel: dbProfile?.model || 'doubao-seed-1-6-flash-250828',
        savedBaseUrl: dbProfile?.base_url || DEFAULT_BASE_URLS.doubao!,
        suggestedModels: [
          { id: 'doubao-seed-1-6-flash-250828', label: 'doubao-seed-1.6-flash' },
          { id: 'doubao-seed-1-6-thinking-250715', label: 'doubao-seed-1.6-thinking' },
        ],
      },
      {
        id: 'openai-compatible',
        label: 'OpenAI 兼容',
        needsApiKey: true,
        ready: oaiHasKey,
        statusTone: oaiHasKey ? 'online' : 'unready',
        statusBadge: oaiHasKey ? `已配置 · ${oaiProfile?.model || 'API'}` : '未配置密钥',
        hasApiKey: oaiHasKey,
        maskedApiKey: maskApiKey(oaiProfile?.api_key),
        defaultModel: 'gpt-4.1',
        savedModel: oaiProfile?.model || 'gpt-4.1',
        savedBaseUrl: oaiProfile?.base_url || DEFAULT_BASE_URLS['openai-compatible']!,
        suggestedModels: [
          { id: 'gpt-4.1', label: 'gpt-4.1' },
          { id: 'gpt-4o', label: 'gpt-4o' },
        ],
      },
    ];
  }

  async testModelSlot(
    slot: 'router' | 'planner',
    draft?: Partial<ModelEndpointConfig>,
  ): Promise<{ ok: boolean; provider: string; model: string; detail: string; latencyMs: number }> {
    const baseCfg = slot === 'router' ? this.routerConfig : this.plannerConfig;
    let cfg = baseCfg;
    if (draft && draft.provider) {
      const targetProv = this.normalizeProviderId(draft.provider as BrainProviderKind);
      const savedProf = this.providerProfiles[targetProv];
      const draftKey =
        draft.api_key && draft.api_key !== '__KEEP__'
          ? draft.api_key
          : savedProf?.api_key ??
            (this.normalizeProviderId(baseCfg.provider) === targetProv ? baseCfg.api_key : '');
      cfg = this.normalizeSlotConfig({
        ...baseCfg,
        ...draft,
        provider: targetProv,
        base_url: draft.base_url || savedProf?.base_url || DEFAULT_BASE_URLS[targetProv] || '',
        api_key: draftKey,
        model: draft.model ?? savedProf?.model ?? baseCfg.model,
      });
    }
    const t0 = Date.now();
    const codexEnv = inspectLocalCodexEnvironment(cfg);
    const normProv = this.normalizeProviderId(cfg.provider);
    const displayModel =
      normProv === 'codex' && (!cfg.model || cfg.model === 'codex-default')
        ? codexEnv.defaultModel || 'gpt-5.4'
        : normProv === 'gemini'
          ? normalizeGeminiModelSlug(cfg.model)
          : cfg.model;

    if (normProv === 'mock') {
      return {
        ok: true,
        provider: normProv,
        model: displayModel,
        detail: '当前处于内置确定性规则引擎模式',
        latencyMs: Date.now() - t0,
      };
    }

    if (
      (normProv === 'deepseek' || normProv === 'doubao' || normProv === 'openai-compatible') &&
      !cfg.api_key
    ) {
      return {
        ok: false,
        provider: normProv,
        model: displayModel,
        detail: '该预留接口尚未配置 API Key · 请先填写密钥后再测试或启用',
        latencyMs: Date.now() - t0,
      };
    }

    try {
      const timeoutCap =
        normProv === 'codex' || normProv === 'gemini' || normProv === 'claude' ? 35000 : 10000;
      const reply = await this.invokeProvider(
        { ...cfg, provider: normProv },
        'You are D.va health check. Reply with OK.',
        'ping',
        Math.min(cfg.timeout_ms ?? timeoutCap, timeoutCap),
        false,
      );
      return {
        ok: Boolean(reply.trim()),
        provider: normProv,
        model: displayModel,
        detail: `连接成功 · ${reply.trim().slice(0, 80)}`,
        latencyMs: Date.now() - t0,
      };
    } catch (err) {
      return {
        ok: false,
        provider: normProv,
        model: displayModel,
        detail: `连接失败 · ${err instanceof Error ? err.message : String(err)}`,
        latencyMs: Date.now() - t0,
      };
    }
  }

  /**
   * Slot 1: Lightweight Resident Router (`deepseek-chat` / Doubao / Codex / Antigravity).
   * Injects `MEMORY.md` startup index with zero extra round-trip.
   */
  async route(
    envelope: InboundEnvelope,
    ctx: RouterContextSnapshot,
    options: BrainRouteOptions = {},
  ): Promise<RouterDecision> {
    const rawText = (envelope.text ?? '').trim();
    const explicitModality = detectExplicitModalityOverride(rawText);
    const startupMemory = this.startupMemoryProvider();

    const aliasEntries: AliasEntry[] = [
      ...ctx.machines.map((m) => ({
        canonical: `machine:${m.machineId}`,
        aliases: [m.machineId, m.displayName, ...m.voiceAliases],
      })),
      ...ctx.projects.map((p) => ({
        canonical: `project:${p.projectId}`,
        aliases: [p.projectId, p.name, ...p.voiceAliases],
      })),
      ...this.parseMemoryAliases(startupMemory, ctx.projects),
    ];

    const aliasMatch = normalizeVoiceAliases(rawText, aliasEntries);
    const target = envelope.explicitTargetProject ||
      aliasMatch.matchedCustom.find(key => key.startsWith('project:'))?.slice(8);
    const project = options.memoryProject ?? ctx.projects.find(p => p.projectId === target || p.name === target);
    const related = this.relatedMemory(rawText, project);

    // Zero-wait deterministic fast path ONLY for exact global status button clicks & single-word approvals
    const isUnambiguousFastCommand =
      /^(汇总当前在线客户端与任务状态|查看任务状态|任务状态|全局任务状态)[？?。!]*$/.test(rawText) ||
      (ctx.pendingInteractions.length > 0 &&
        /^(批准|同意|放行|允许|驳回|拒绝|approve|allow|deny|reject)$/i.test(rawText));

    if (!isUnambiguousFastCommand && this.canInvokeProvider(this.routerConfig)) {
      try {
        const llmDecision = await this.callRouterLlm(
          aliasMatch.normalizedText,
          envelope,
          ctx,
          explicitModality,
          [startupMemory, related].filter(Boolean).join('\n'),
          options,
        );
        if (options.signal?.aborted) {
          throw new Error('DVA_ABORTED');
        }
        if (llmDecision) {
          return this.applyExplicitEnvelopeOverrides(llmDecision, envelope, explicitModality);
        }
      } catch (err) {
        if (
          options.signal?.aborted ||
          (err instanceof Error && err.message === 'DVA_ABORTED')
        ) {
          throw new Error('DVA_ABORTED');
        }
        // Fall through to deterministic low-latency router
      }
    }

    const heuristic = this.heuristicRoute(
      aliasMatch.normalizedText,
      aliasMatch.matchedAgents,
      aliasMatch.matchedCustom,
      envelope,
      ctx,
      explicitModality,
    );
    return this.applyExplicitEnvelopeOverrides(heuristic, envelope, explicitModality);
  }

  async planDag(
    prompt: string,
    project: ProjectRecord,
    availableAgents: AgentKind[],
  ): Promise<DagPlan> {
    const startupMemory = [this.startupMemoryProvider(), this.relatedMemory(prompt, project)].filter(Boolean).join('\n');
    const persona = this.assistantPersonaProvider();
    const assistantName = (persona.name || 'D.va').trim() || 'D.va';
    const soulMd = (persona.soulMd || '').trim();
    if (this.canInvokeProvider(this.plannerConfig)) {
      try {
        const raw = await this.invokeProvider(
          this.plannerConfig,
          [
            `你是 ${assistantName} 顶层多 Agent 协同架构师（Planner）。`,
            '请将用户跨模块需求拆解为「共享接口契约 sharedContractMd + 2~3 个并行隔离 Git Worktree 子任务列表」。',
            '严格只输出 JSON：{ "title": string, "sharedContractMd": string, "subtasks": [{ "subtaskKey": string, "title": string, "agentKind": string, "prompt": string, "dependsOnKeys": string[] }] }。',
            '要求：title 与每个 subtask.title 必须浓缩在 10 个字以内（不带标点）；每个 subtask 的 agentKind 必须严格从下方可用本地 Agent 列表中选取（若当前仅 1 种健康引擎如 ["codex"]，则将不同专业职责子任务都分配给该引擎在并行 Worktree 中同时执行）。',
            `可用健康本地 Agent 列表: ${JSON.stringify(availableAgents)}。`,
            soulMd ? `\n助手灵魂与人设设定 (SOUL.md):\n${soulMd}` : '',
            startupMemory ? `\n全局偏好记忆 (MEMORY.md):\n${startupMemory}` : '',
          ].join('\n'),
          `目标项目: ${project.name} (${project.rootCwd})\n用户总需求:\n${prompt}`,
          this.plannerConfig.timeout_ms ?? 30000,
          true,
        );
        const parsed = this.extractJson<DagPlan>(raw);
        if (parsed && Array.isArray(parsed.subtasks) && parsed.subtasks.length >= 2) {
          return parsed;
        }
      } catch {
        // Fall back to deterministic split
      }
    }

    return this.heuristicPlanDag(prompt, project, availableAgents);
  }

  async synthesizeDag(rootTask: TaskRecord, childTasks: TaskRecord[]): Promise<DagSynthesisReport> {
    const allDone = childTasks.every((t) => t.status === 'done');
    const childReportBlock = childTasks
      .map(
        (t, idx) =>
          `### 子任务 ${idx + 1}: ${t.title} (${t.assignedAgent ?? 'agent'} · ${t.status})\n${
            t.finalSummaryMd ?? '（无输出）'
          }`,
      )
      .join('\n\n');

    const mergeInstructions = childTasks.map(
      (t) => `git merge --no-ff dva/${t.taskId} -m "merge(${t.assignedAgent ?? 'subtask'}): ${t.title}"`,
    );

    const assistantName = (this.assistantPersonaProvider().name || 'D.va').trim() || 'D.va';
    if (this.canInvokeProvider(this.plannerConfig)) {
      try {
        const raw = await this.invokeProvider(
          this.plannerConfig,
          [
            `你是 ${assistantName} 多 Agent DAG 汇总验收器（Synthesis）。`,
            '请核对各并行子任务产出是否与 shared-contract.md 接口边界一致，并输出严格 JSON：',
            '{ "compatible": boolean, "summaryMd": string, "voiceBrief": string }。',
          ].join('\n'),
          `共享契约:\n${rootTask.sharedContractMd ?? '无'}\n\n各子任务报告:\n${childReportBlock}`,
          this.plannerConfig.timeout_ms ?? 25000,
          true,
        );
        const parsed = this.extractJson<{ compatible: boolean; summaryMd: string; voiceBrief: string }>(raw);
        if (parsed?.summaryMd) {
          return {
            compatible: parsed.compatible ?? allDone,
            summaryMd: parsed.summaryMd,
            voiceBrief: sanitizeVoiceBrief(parsed.voiceBrief || parsed.summaryMd, 90),
            mergeInstructions,
          };
        }
      } catch {
        // Fallback below
      }
    }

    const summaryMd = [
      `## 多 Agent 协同汇总报告：${rootTask.title}`,
      '',
      `- **契约一致性校验**：${allDone ? '通过（所有子任务均按共享契约完成）' : '存在未完成或失败子任务，请检查明细'}`,
      `- **子任务完成度**：${childTasks.filter((t) => t.status === 'done').length} / ${childTasks.length}`,
      '',
      childReportBlock,
      '',
      '### 合并 Worktree 分支命令（或直接在 Inbox 点击一键合并）',
      '```bash',
      ...mergeInstructions,
      '```',
    ].join('\n');

    const voiceBrief = sanitizeVoiceBrief(
      allDone
        ? `${rootTask.title}多智能体协同已完成，${childTasks.length}个并行模块接口校验一致，可一键确认合并。`
        : `${rootTask.title}协同执行结束，有子任务需要人工介入，请在控制台查看汇总。`,
      90,
    );

    return {
      compatible: allDone,
      summaryMd,
      voiceBrief,
      mergeInstructions,
    };
  }

  async generateVoiceBrief(
    taskTitle: string,
    status: 'done' | 'failed' | 'parked' | 'waiting_hitl',
    finalSummaryMd: string,
  ): Promise<string> {
    const assistantName = (this.assistantPersonaProvider().name || 'D.va').trim() || 'D.va';
    if (this.canInvokeProvider(this.routerConfig)) {
      try {
        const raw = await this.invokeProvider(
          this.routerConfig,
          [
            `你是 ${assistantName} 高信噪比结论提炼器。请将完整技术报告浓缩为 40~80 字的核心结论摘要。`,
            '严禁包含：排查过程流水账、文件路径、函数名、Commit Hash、URL、Markdown符号。',
            '必须包含：1.当前状态定性 2.一句话核心结果 3.下一步是否需要用户动作。',
          ].join('\n'),
          `任务标题: ${taskTitle}\n任务状态: ${status}\n完整报告:\n${finalSummaryMd.slice(0, 3000)}`,
          this.routerConfig.timeout_ms ?? 3000,
          false,
        );
        if (raw.trim()) {
          return sanitizeVoiceBrief(raw.trim(), 95);
        }
      } catch {
        // Fallback below
      }
    }

    const statusPhrase =
      status === 'done'
        ? '已完成'
        : status === 'waiting_hitl'
          ? '正在等待你拍板确认'
          : status === 'parked'
            ? '已安全挂起等待处理'
            : '执行遇到异常已暂停';

    const nextStepPhrase =
      status === 'done'
        ? '无需额外操作。'
        : status === 'waiting_hitl' || status === 'parked'
          ? '请在收件箱确认是否批准继续。'
          : '建议在控制台查看异常原因。';

    const lines = finalSummaryMd
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 4 && !l.startsWith('```') && !l.startsWith('|') && !l.startsWith('#'));
    const coreSentence = lines[0] ? sanitizeVoiceBrief(lines[0], 48).replace(/[。！？.!?]+$/, '') : taskTitle;

    return sanitizeVoiceBrief(`${taskTitle}${statusPhrase}，${coreSentence}，${nextStepPhrase}`, 95);
  }

  buildGlobalVoiceBriefing(tasks: TaskRecord[], pendingHitlCount: number, maxChars: number = 140): string {
    if (tasks.length === 0) {
      return '当前没有任何进行中或近期任务，随时可以给我派活。';
    }
    const running = tasks.filter((t) => t.status === 'running' || t.status === 'queued_offline');
    const waiting = tasks.filter((t) => t.status === 'waiting_hitl' || t.status === 'parked');
    const done = tasks.filter((t) => t.status === 'done');
    const failed = tasks.filter((t) => t.status === 'failed');

    const parts: string[] = [`当前共跟踪${tasks.length}项任务`];
    if (done.length > 0) {
      const latestDone = done[0]!;
      const brief = latestDone.voiceBrief
        ? latestDone.voiceBrief.replace(/[。！？]+$/, '')
        : `${latestDone.title}已完成`;
      parts.push(`已完成${done.length}项，最新结论：${brief}`);
    }
    if (waiting.length > 0 || pendingHitlCount > 0) {
      const count = Math.max(waiting.length, pendingHitlCount);
      parts.push(`有${count}项待你确认审批`);
    }
    if (failed.length > 0) {
      parts.push(`有${failed.length}项异常暂停`);
    }
    if (running.length > 0) {
      parts.push(`其余${running.length}项在后台正常运行`);
    }
    parts.push(waiting.length > 0 ? '请在收件箱处理待批项' : '目前无需你额外介入');

    return sanitizeVoiceBrief(parts.join('，'), maxChars);
  }

  // ==========================================================================
  // Multi-Provider Invocation & Memory Nickname Extraction
  // ==========================================================================

  private normalizeSlotConfig(cfg: ModelEndpointConfig): ModelEndpointConfig {
    const defaultUrl = DEFAULT_BASE_URLS[cfg.provider];
    return {
      ...cfg,
      base_url: cfg.base_url?.trim() || defaultUrl || '',
    };
  }

  private canInvokeProvider(cfg: ModelEndpointConfig): boolean {
    const normProv = this.normalizeProviderId(cfg.provider);
    if (normProv === 'mock') return false;
    if (normProv === 'codex') {
      return (
        hasLocalBinary(cfg.codex_binary || 'codex') ||
        Boolean(resolveHubGeminiRunner()) ||
        Boolean(this.delegatedNodeInfer)
      );
    }
    if (normProv === 'gemini') {
      return Boolean(resolveHubGeminiRunner()) || Boolean(this.delegatedNodeInfer);
    }
    if (normProv === 'claude') {
      return Boolean(this.delegatedNodeInfer);
    }
    return Boolean(cfg.api_key && (cfg.base_url || DEFAULT_BASE_URLS[normProv]));
  }

  private async invokeProvider(
    cfg: ModelEndpointConfig,
    baseSystemPrompt: string,
    userPrompt: string,
    timeoutMs: number,
    jsonMode: boolean,
    streamCallbacks?: ProviderStreamCallbacks,
    images?: BrainImageAttachment[],
  ): Promise<string> {
    const normProv = this.normalizeProviderId(cfg.provider);
    const systemPrompt = withNetworkSafety(baseSystemPrompt);
    const validImages = (images ?? []).filter((img) => Boolean(img.dataUrl || img.storagePath));

    if (normProv === 'codex') {
      const bin = cfg.codex_binary || 'codex';
      let localErr: unknown = null;
      if (hasLocalBinary(bin) && Date.now() >= this.localCodexCooldownUntil) {
        const combined = `${systemPrompt}\n\n---\n\n${userPrompt}`;
        try {
          return await this.warmCodex.runTurn(cfg, combined, timeoutMs, streamCallbacks, validImages);
        } catch (warmErr) {
          const warmMsg = warmErr instanceof Error ? warmErr.message : String(warmErr);
          if (streamCallbacks?.signal?.aborted || warmMsg === 'DVA_ABORTED') {
            throw new Error('DVA_ABORTED');
          }
          if (/hit your usage limit|usage_limit|insufficient_quota|quota/i.test(warmMsg)) {
            this.localCodexCooldownUntil = Date.now() + 10 * 60 * 1000;
            localErr = warmErr;
          } else {
            try {
              return await this.runLocalCodexExec(
                cfg,
                systemPrompt,
                userPrompt,
                timeoutMs,
                streamCallbacks,
                validImages,
              );
            } catch (execErr) {
              const msg = execErr instanceof Error ? execErr.message : String(execErr);
              if (streamCallbacks?.signal?.aborted || msg === 'DVA_ABORTED') {
                throw new Error('DVA_ABORTED');
              }
              localErr = execErr;
              if (/hit your usage limit|usage_limit|insufficient_quota|quota/i.test(msg)) {
                this.localCodexCooldownUntil = Date.now() + 10 * 60 * 1000;
              }
            }
          }
        }
      }

      if (streamCallbacks?.signal?.aborted) {
        throw new Error('DVA_ABORTED');
      }

      // First-choice failover on Hub itself: local Google Gemini runtime on Hub server
      if (resolveHubGeminiRunner()) {
        try {
          const fallbackGeminiModel = normalizeGeminiModelSlug(this.providerProfiles.gemini?.model);
          return await this.runLocalHubGemini(
            fallbackGeminiModel,
            systemPrompt,
            userPrompt,
            Math.max(timeoutMs, 35_000),
            streamCallbacks,
            validImages,
          );
        } catch (gErr) {
          localErr = localErr || gErr;
        }
      }

      if (localErr) throw localErr;
      throw new Error('Hub 服务端本地 OpenAI GPT 运行环境不可用');
    }

    if (normProv === 'gemini') {
      const geminiModel = normalizeGeminiModelSlug(cfg.model);
      if (resolveHubGeminiRunner()) {
        return this.runLocalHubGemini(
          geminiModel,
          systemPrompt,
          userPrompt,
          timeoutMs,
          streamCallbacks,
          validImages,
        );
      }
      if (this.delegatedNodeInfer) {
        const res = await this.delegatedNodeInfer(
          'antigravity',
          systemPrompt,
          userPrompt,
          timeoutMs,
          geminiModel,
        );
        const text = typeof res === 'string' ? res : res?.text ?? '';
        if (!text) throw new Error('Gemini inference returned empty result');
        streamCallbacks?.onContentDelta?.(text);
        return text;
      }
      throw new Error('Hub 服务端未检测到 Google Gemini 运行时');
    }

    if (normProv === 'claude') {
      if (!this.delegatedNodeInfer) {
        throw new Error(`No online dva-client node available for delegated '${normProv}' inference`);
      }
      const res = await this.delegatedNodeInfer(
        'claude',
        systemPrompt,
        userPrompt,
        timeoutMs,
        cfg.model && cfg.model !== 'codex-default' ? cfg.model : undefined,
      );
      const text = typeof res === 'string' ? res : res?.text ?? '';
      if (!text) {
        throw new Error(`Delegated '${normProv}' inference returned empty result`);
      }
      streamCallbacks?.onContentDelta?.(text);
      return text;
    }

    const inlineVisionImages = validImages.filter((img) => Boolean(img.dataUrl));
    const omittedInlineCount = validImages.length - inlineVisionImages.length;
    const visionTextPrompt =
      omittedInlineCount > 0
        ? `${userPrompt}\n\n[注：用户共附带 ${validImages.length} 张图片，受单次 HTTP 视觉请求体积限制，当前已内联载入前 ${inlineVisionImages.length} 张，其余 ${omittedInlineCount} 张仅列出文件名]`
        : userPrompt;

    const userMessageContent: ChatMessageContent =
      inlineVisionImages.length > 0
        ? [
            { type: 'text', text: visionTextPrompt },
            ...inlineVisionImages.map((img) => ({
              type: 'image_url' as const,
              image_url: { url: img.dataUrl },
            })),
          ]
        : visionTextPrompt;

    const normalizedCfg = this.normalizeSlotConfig(cfg);
    if (streamCallbacks) {
      try {
        return await this.chatCompletionStream(
          normalizedCfg,
          [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userMessageContent },
          ],
          timeoutMs,
          streamCallbacks,
        );
      } catch (err) {
        // Fallback cleanly if a text-only OpenAI-compatible endpoint (e.g. deepseek-chat) rejects image_url parts
        if (validImages.length > 0 && /HTTP 400|image_url|vision|multimodal|content.*string/i.test(String(err))) {
          return this.chatCompletionStream(
            normalizedCfg,
            [
              { role: 'system', content: systemPrompt },
              {
                role: 'user',
                content: `${userPrompt}\n\n[注：用户附带了 ${validImages.length} 张图片，但当前模型接口不支持直接识图，请友好提示用户可切换至支持视觉的模型（如 GPT / Gemini）或补充文字描述]`,
              },
            ],
            timeoutMs,
            streamCallbacks,
          );
        }
        throw err;
      }
    }

    try {
      return await this.chatCompletion(
        normalizedCfg,
        [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userMessageContent },
        ],
        timeoutMs,
        jsonMode,
      );
    } catch (err) {
      if (validImages.length > 0 && /HTTP 400|image_url|vision|multimodal|content.*string/i.test(String(err))) {
        return this.chatCompletion(
          normalizedCfg,
          [
            { role: 'system', content: systemPrompt },
            {
              role: 'user',
              content: `${userPrompt}\n\n[注：用户附带了 ${validImages.length} 张图片，当前模型不支持直接识图]`,
            },
          ],
          timeoutMs,
          jsonMode,
        );
      }
      throw err;
    }
  }

  /**
   * Executes Hub-local Google Gemini via `/opt/agy-cli/agy` (`--output-format stream-json`)
   * with token-by-token `text_delta` streaming directly on the Hub server.
   */
  private async runLocalHubGemini(
    model: string,
    systemPrompt: string,
    userPrompt: string,
    timeoutMs: number,
    streamCallbacks?: ProviderStreamCallbacks,
    images?: BrainImageAttachment[],
  ): Promise<string> {
    const runner = resolveHubGeminiRunner();
    if (!runner) {
      throw new Error('Hub 服务端未安装 Google Gemini 运行时');
    }

    const staged = stageBrainImagesForCli(images);
    const existingImages = staged.stagedImages;
    const imageHint =
      existingImages.length > 0
        ? `\n\n[用户附带图片文件（可调用 read_file 查看图片内容，禁止修改任何文件）：\n${existingImages
            .map((img, i) => `${i + 1}. ${img.fileName} (${img.mimeType}) -> ${img.storagePath}`)
            .join('\n')}]`
        : '';

    const combinedPrompt = [
      existingImages.length > 0
        ? '【重要约束：当前为大脑路由与多模态问答模式，仅允许使用 read_file 查看上述附带图片，严禁修改任何文件，请直接按格式要求输出纯文本内容，且不要用 ``` 代码块包裹 @@DVA_META@@ 首行】'
        : '【重要约束：当前为纯文本大脑路由与问答推理模式，严禁调用任何工具或读写文件，请直接按格式要求输出纯文本内容，且不要用 ``` 代码块包裹 @@DVA_META@@ 首行】',
      systemPrompt,
      '---',
      `${userPrompt}${imageHint}`,
    ].join('\n\n');
    const args = [
      ...runner.prefixArgs,
      '-p',
      combinedPrompt,
      '--model',
      normalizeGeminiModelSlug(model),
      '--output-format',
      'stream-json',
      '--disable-slash-commands',
    ];

    return new Promise<string>((resolve, reject) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(runner.command, args, {
          cwd: staged.stageDir || os.tmpdir(),
          env: { ...process.env, HOME: process.env.HOME || os.homedir() },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        staged.cleanup();
        reject(err);
        return;
      }

      let accumulated = '';
      let finalResultResponse = '';
      let resultErr = '';
      let stderrText = '';
      let stdoutBuf = '';
      let discoveredConversationId = '';
      let cleanedUpConversation = false;

      const cleanupEphemeralConversation = () => {
        if (cleanedUpConversation || !discoveredConversationId) return;
        cleanedUpConversation = true;
        try {
          const cleaner = spawn(
            runner.command,
            [...runner.prefixArgs, 'conversations', 'clean', '--yes', discoveredConversationId],
            {
              cwd: os.tmpdir(),
              env: { ...process.env, HOME: process.env.HOME || os.homedir() },
              stdio: 'ignore',
            },
          );
          cleaner.on('error', () => undefined);
          const cleanTimer = setTimeout(() => {
            try {
              cleaner.kill('SIGKILL');
            } catch {
              // ignore
            }
          }, 8000);
          cleanTimer.unref();
          cleaner.on('close', () => clearTimeout(cleanTimer));
          cleaner.unref();
        } catch {
          // ignore cleanup failure
        }
      };

      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        cleanupEphemeralConversation();
        reject(new Error(`Local Gemini inference timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      const onAbort = () => {
        clearTimeout(timer);
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        cleanupEphemeralConversation();
        reject(new Error('DVA_ABORTED'));
      };
      streamCallbacks?.signal?.addEventListener('abort', onAbort, { once: true });

      const handleLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const ev = JSON.parse(trimmed) as Record<string, unknown>;
          if (typeof ev.conversation_id === 'string' && ev.conversation_id) {
            discoveredConversationId = ev.conversation_id;
          }
          if (ev.event === 'step_update' && ev.step_update && typeof ev.step_update === 'object') {
            const su = ev.step_update as Record<string, unknown>;
            if (typeof su.conversation_id === 'string' && su.conversation_id) {
              discoveredConversationId = su.conversation_id;
            }
            if (
              su.step_type === 'agent_response' &&
              typeof su.text_delta === 'string' &&
              su.text_delta.length > 0
            ) {
              accumulated += su.text_delta;
              streamCallbacks?.onContentDelta?.(su.text_delta);
            }
          } else if (ev.event === 'result' && ev.result && typeof ev.result === 'object') {
            const res = ev.result as Record<string, unknown>;
            if (typeof res.conversation_id === 'string' && res.conversation_id) {
              discoveredConversationId = res.conversation_id;
            }
            if (typeof res.response === 'string') {
              finalResultResponse = res.response;
            }
            if (typeof res.status === 'string' && res.status !== 'SUCCESS') {
              resultErr = typeof res.error === 'string' ? res.error : `Gemini status ${res.status}`;
            }
          }
        } catch {
          // ignore non-JSON diagnostic lines
        }
      };

      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        let nl: number;
        while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, nl);
          stdoutBuf = stdoutBuf.slice(nl + 1);
          handleLine(line);
        }
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        stderrText += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        staged.cleanup();
        cleanupEphemeralConversation();
        reject(err);
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        staged.cleanup();
        streamCallbacks?.signal?.removeEventListener('abort', onAbort);
        if (stdoutBuf.trim()) handleLine(stdoutBuf);
        cleanupEphemeralConversation();
        if (streamCallbacks?.signal?.aborted) {
          reject(new Error('DVA_ABORTED'));
          return;
        }
        const out = (accumulated || finalResultResponse).trim();
        if (code === 0 && !resultErr && out) {
          if (!accumulated && finalResultResponse.trim()) {
            streamCallbacks?.onContentDelta?.(finalResultResponse.trim());
          }
          resolve(out);
        } else {
          reject(
            new Error(
              resultErr ||
                stderrText.trim().slice(0, 200) ||
                `Gemini exited with code ${code ?? 1}`,
            ),
          );
        }
      });
    });
  }

  /**
   * Executes Hub-local `codex exec --skip-git-repo-check --ephemeral -s read-only -o <tmpFile>`
   * so `dva-hub` directly reuses the host's authenticated Codex CLI when available.
   */
  private async runLocalCodexExec(
    cfg: ModelEndpointConfig,
    systemPrompt: string,
    userPrompt: string,
    timeoutMs: number,
    streamCallbacks?: ProviderStreamCallbacks,
    images?: BrainImageAttachment[],
  ): Promise<string> {
    const bin = expandHomePath(cfg.codex_binary || 'codex');
    const tmpOut = path.join(os.tmpdir(), `dva-codex-brain-${crypto.randomUUID()}.txt`);
    const staged = stageBrainImagesForCli(images);
    const args = [
      'exec',
      '--skip-git-repo-check',
      '--ephemeral',
      '--color',
      'never',
      '-c',
      'model_reasoning_effort="low"',
      '-s',
      'read-only',
      '-C',
      staged.stageDir || os.tmpdir(),
      '-o',
      tmpOut,
    ];
    if (cfg.model && cfg.model !== 'codex-default' && cfg.model !== 'auto') {
      args.push('-m', cfg.model);
    }
    for (const img of staged.stagedImages) {
      args.push('-i', img.storagePath);
    }

    const combinedPrompt = [
      '【重要约束：当前为纯文本大脑路由与问答推理模式，严禁调用任何工具或读写文件，请直接按格式要求输出纯文本内容，且不要用 ``` 代码块包裹 @@DVA_META@@ 首行】',
      systemPrompt,
      '---',
      userPrompt,
    ].join('\n\n');
    const env = { ...process.env };
    if (cfg.codex_home) {
      env.CODEX_HOME = expandHomePath(cfg.codex_home);
    }

    return new Promise<string>((resolve, reject) => {
      const child = spawn(bin, args, {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stderr = '';
      let stdout = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`Local codex exec timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      const onAbort = () => {
        clearTimeout(timer);
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        reject(new Error('DVA_ABORTED'));
      };
      streamCallbacks?.signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
      child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
      child.on('error', (err) => {
        clearTimeout(timer);
        staged.cleanup();
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        staged.cleanup();
        streamCallbacks?.signal?.removeEventListener('abort', onAbort);
        if (streamCallbacks?.signal?.aborted) {
          reject(new Error('DVA_ABORTED'));
          return;
        }
        let output = '';
        if (fs.existsSync(tmpOut)) {
          output = fs.readFileSync(tmpOut, 'utf8').trim();
          try {
            fs.unlinkSync(tmpOut);
          } catch {
            // ignore
          }
        }
        if (code === 0 && (output || stdout.trim())) {
          const finalOut = output || stdout.trim();
          streamCallbacks?.onContentDelta?.(finalOut);
          resolve(finalOut);
        } else {
          reject(new Error(`codex exec exited ${code}: ${(stderr || stdout).trim().slice(0, 200)}`));
        }
      });

      child.stdin.write(combinedPrompt);
      child.stdin.end();
    });
    void execFileAsync;
  }

  /**
   * Parses user-written alias rules from `MEMORY.md` such as:
   * "- 主站指 work-mac:core-service" or "- 主站 = core-service"
   */
  memoryAliasProject(text: string, projects: ProjectRecord[]): ProjectRecord | undefined {
    const aliases = this.parseMemoryAliases(this.startupMemoryProvider(), projects);
    const matches = normalizeVoiceAliases(text, aliases).matchedCustom;
    return matches.length === 1 ? projects.find(p => 'project:' + p.projectId === matches[0]) : undefined;
  }

  private parseMemoryAliases(memoryMd: string, projects: ProjectRecord[]): AliasEntry[] {
    if (!memoryMd) return [];
    const entries: AliasEntry[] = [];
    for (const line of memoryMd.split(/\r?\n/)) {
      const m = line.match(/['"“「]?([\u4e00-\u9fa5A-Za-z0-9_-]{2,20})['"”」]?\s*(?:指代?|是指|=|->|对应)\s*([A-Za-z0-9:_-]+)/);
      if (m?.[1] && m[2]) {
        const alias = m[1].trim();
        const target = m[2].trim();
        const matchedProj = projects.find(
          (p) => p.projectId === target || p.projectId.endsWith(`:${target}`) || p.name === target,
        );
        if (matchedProj) {
          entries.push({ canonical: `project:${matchedProj.projectId}`, aliases: [alias] });
        }
      }
    }
    return entries;
  }

  private applyExplicitEnvelopeOverrides(
    decision: RouterDecision,
    envelope: InboundEnvelope,
    explicitModality: RouterDecision['modality_override'],
  ): RouterDecision {
    const out = { ...decision };
    if (explicitModality !== 'auto') {
      out.modality_override = explicitModality;
    }
    if (envelope.explicitMode === 'dag') {
      out.intent = 'orchestrate_dag';
    }
    if (envelope.replyToTaskId && out.intent === 'dispatch_single') {
      out.intent = 'followup_task';
      out.target_task_id = envelope.replyToTaskId;
    }
    if (envelope.explicitTargetMachine) {
      out.target_machine = envelope.explicitTargetMachine;
    }
    if (envelope.explicitTargetProject) {
      out.target_project = envelope.explicitTargetProject;
    }
    if (envelope.explicitTargetAgent) {
      out.target_agent = envelope.explicitTargetAgent;
    }
    return out;
  }

  private async callRouterLlm(
    normalizedText: string,
    envelope: InboundEnvelope,
    ctx: RouterContextSnapshot,
    explicitModality: RouterDecision['modality_override'],
    startupMemory: string,
    options: BrainRouteOptions = {},
  ): Promise<RouterDecision | null> {
    const persona = this.assistantPersonaProvider();
    const assistantName = (persona.name || 'D.va').trim() || 'D.va';
    const soulMd = (persona.soulMd || '').trim();

    const systemPrompt = [
      `你是 ${assistantName}（个人超级助手与跨端多 Agent 调度总控）。请采用「单行元数据头 + 流式 Markdown 正文」格式输出：`,
      '第 1 行必须严格以 @@DVA_META@@ 开头，后接单行 JSON（不可换行）：',
      '@@DVA_META@@ {"intent":"chat"|"dispatch_single"|"followup_task"|"query_status"|"resolve_hitl"|"orchestrate_dag","conv_title":string,"task_title":string|null,"task_prompt":string|null,"target_machine":string|null,"target_project":string|null,"target_agent":string|null,"target_task_id":string|null,"target_interaction_id":string|null,"hitl_action":"allow"|"deny"|"answer"|null,"hitl_answer":string|null,"modality_override":"auto"|"force_voice"|"force_text","voice_ack":string,"confidence":number,"clarify_question":string|null}',
      '其中 conv_title 是当前对话简短标题（严格 8 个字以内，不带标点）；当 intent 为 dispatch_single 或 orchestrate_dag 时，task_title 必须填写 10 个字以内的精炼任务名称（不带标点，如 "提交推送仓库代码"、"新建启动速查文档"），其余 intent 填 null。',
      '【自包含工单契约 task_prompt（极其关键）】：客户端本机 Agent 看不到云端聊天记录！因此当 intent 为 dispatch_single、orchestrate_dag 或 followup_task 时，你必须在 task_prompt 中输出一份自包含、无指代缺失的完整研发工单指令：若用户最新输入是指代词或简短确认（如"认可"、"好的开始吧"、"按方案二做"、"把刚才说的第二点也修了"），必须结合 `当前会话历史` 将本轮讨论敲定的需求背景、具体改造方案、涉及模块及约束完整展开写进 task_prompt；若用户最新输入本身已是详细独立需求，则完整保留用户原始细节、路径和参数，不可删减。其余 intent 时 task_prompt 填 null。',
      '第 2 行起输出规则：',
      '- 若 intent="chat"：从第 2 行开始直接用自然流畅的 Markdown 输出完整回答正文（严禁再用 JSON 包裹正文，以便前端逐字流式渲染）；',
      '- 若 intent 为其他值（如 dispatch_single / orchestrate_dag / query_status / resolve_hitl / followup_task）：输出完第 1 行后立即结束，不要输出第 2 行。',
      '判定规则（用户无需手动选择环境、工具或模式，全部由你作为研发主管自主判断）：',
      '- 1. 意图与模式分流：',
      '  · 日常闲聊、通用技术/架构问答 → intent="chat"；',
      '  · 【重点】询问某个本地项目目前的开发进度、最近提交、分支现状，或客户端电脑本机正在运行的 Codex/Agent 任务进展（如"帮我看下核心服务现在开发的进度"、"客户端现在在跑什么任务"）→ 必须设 intent="chat"！直接依据下方注入的 `在线客户端实时巡检快照`（含本机活跃 Codex Goal、运行中会话、Git 最新提交记录、Worktree 分支及开发文档摘要）在第 2 行起用结构清晰的 Markdown 详实回答，严禁误判为空洞的 query_status 或新建改代码任务！',
      `  · 仅当用户单纯查询 ${assistantName} 调度台自身的任务队列概览且无需分析具体仓库进展时 → intent="query_status"；`,
      '  · 对待审批项放行/驳回 → intent="resolve_hitl"；',
      '  · 追问或补充已有任务（含 replyToTaskId 不为空，或当前会话刚派发的内联任务在结果摘要中停下反问用户确认而用户紧接着答复时）→ intent="followup_task" 并指向该 target_task_id；',
      '  · 明确要求客户端电脑动手排查 Bug、写代码、改文件、跑测试或执行操作 → intent="dispatch_single"；',
      '  · 跨前后端或多模块复杂需求适合多 Agent 并行隔离 Worktree 协同开发 → intent="orchestrate_dag"。',
      '- 2. 自动选择环境与项目 (target_machine / target_project)：结合用户输入、项目路径/名称及 MEMORY.md 简称自动匹配（优先选 online 在线设备）；仅当存在多个候选项目且语义完全无法区分时，才在 clarify_question 中简短反问一句。',
      '- 3. 自动选择执行工具 (target_agent)：若用户口头点名了工具则按用户说的办；否则根据目标机器已启用的 drivers 自动挑选最擅长工具（前端/页面/浏览器交互优先 antigravity，架构设计/大规模重构优先 claude，后端排障/编码/单测优先项目 defaultAgent 或 codex）。',
      '- 4. voice_ack 保持 40 字以内简洁主管口吻回执。',
      soulMd ? `\n助手灵魂与人设设定 (SOUL.md):\n${soulMd}` : '',
      startupMemory ? `\n全局常驻记忆 (MEMORY.md):\n${startupMemory}` : '',
    ].join('\n');

    const contextSummary = JSON.stringify({
      channel: envelope.channel,
      sourceDeviceId: envelope.sourceDeviceId ?? null,
      replyToTaskId: envelope.replyToTaskId ?? null,
      explicitModality,
      machines: ctx.machines.map((m) => ({
        id: m.machineId,
        name: m.displayName,
        status: m.status,
        aliases: m.voiceAliases,
        managerAgent: m.managerAgent || 'auto',
        drivers: m.drivers
          .filter((d) => d.enabled)
          .map((d) => ({ kind: d.agentKind, healthy: Boolean(d.healthy), tags: d.capabilitiesTags })),
      })),
      projects: ctx.projects.map((p) => ({
        id: p.projectId,
        machineId: p.machineId,
        name: p.name,
        cwd: p.rootCwd,
        aliases: p.voiceAliases,
        defaultAgent: p.defaultAgent,
      })),
      recentTasks: ctx.recentTasks.slice(0, 6).map((t) => ({
        id: t.taskId,
        title: t.title,
        projectId: t.projectId,
        originConversationId: t.originConversationId ?? null,
        status: t.status,
        filesChanged: t.diffStat?.filesChanged ?? 0,
        summaryPreview: (t.finalSummaryMd || t.voiceBrief || '').slice(0, 240),
      })),
      pendingInteractions: ctx.pendingInteractions.slice(0, 5).map((i) => ({
        id: i.interactionId,
        taskId: i.taskId,
        kind: i.kind,
        riskLevel: i.riskLevel,
      })),
    });

    const taskById = new Map(ctx.recentTasks.map((t) => [t.taskId, t]));
    const historyLines = (options.recentMessages ?? [])
      .slice(-10)
      .map((m) => {
        const base = `${m.role === 'user' ? '用户' : assistantName}: ${m.contentMd.slice(0, 1400)}`;
        const linkedId = typeof m.meta?.taskId === 'string' ? m.meta.taskId : '';
        const linkedTask = linkedId ? taskById.get(linkedId) : undefined;
        if (linkedTask?.finalSummaryMd) {
          return `${base}\n  [内联任务 ${linkedTask.taskId} (${linkedTask.status}) 汇报摘要]: ${linkedTask.finalSummaryMd.slice(0, 420)}`;
        }
        return base;
      })
      .join('\n');

    const inspectionBlock =
      options.clientInspections && options.clientInspections.length > 0
        ? `\n在线客户端实时巡检快照 (本机活跃任务与仓库真实进度):\n${JSON.stringify(options.clientInspections)}`
        : '';

    const attachmentSummary =
      options.attachments && options.attachments.length > 0
        ? (() => {
            const previewList = options.attachments
              .slice(0, 20)
              .map((a) => `${a.fileName} (${a.mimeType})`)
              .join('、');
            const suffix =
              options.attachments.length > 20
                ? ` 等共 ${options.attachments.length} 张`
                : '';
            return `\n用户本轮附带图片 (${options.attachments.length} 张): ${previewList}${suffix}`;
          })()
        : '';

    const userPrompt = [
      `上下文:\n${contextSummary}`,
      inspectionBlock,
      historyLines ? `\n当前会话历史:\n${historyLines}` : '',
      attachmentSummary,
      `\n用户最新输入:\n${normalizedText}`,
    ]
      .filter(Boolean)
      .join('\n');

    let headerParsed = false;
    let legacyJsonFallback = false;
    let plainChatStreaming = false;
    let headerDecision: RouterDecision | null = null;
    let headerBuffer = '';
    let streamedReply = '';

    const raw = await this.invokeProvider(
      this.routerConfig,
      systemPrompt,
      userPrompt,
      this.routerConfig.timeout_ms ?? 35000,
      false,
      {
        signal: options.signal,
        onThinkingDelta: (delta) => {
          options.onThinkingDelta?.(delta);
        },
        onContentDelta: (chunk) => {
          if (plainChatStreaming) {
            streamedReply += chunk;
            options.onReplyDelta?.(chunk);
            return;
          }
          if (legacyJsonFallback) return;
          if (!headerParsed) {
            headerBuffer += chunk;
            const trimmedStart = headerBuffer.trimStart();
            if (!trimmedStart) return;
            if (!'@@DVA_META@@'.startsWith(trimmedStart.slice(0, 12)) && !trimmedStart.startsWith('@@DVA_META@@')) {
              if (trimmedStart.startsWith('{') || trimmedStart.startsWith('```')) {
                legacyJsonFallback = true;
                return;
              }
              plainChatStreaming = true;
              streamedReply += trimmedStart;
              options.onReplyDelta?.(trimmedStart);
              return;
            }
            const nlIdx = trimmedStart.indexOf('\n');
            if (nlIdx === -1) return;

            const metaJsonStr = trimmedStart.slice('@@DVA_META@@'.length, nlIdx).trim();
            headerDecision = this.extractJson<RouterDecision>(metaJsonStr);
            headerParsed = true;

            const remainder = trimmedStart.slice(nlIdx + 1).replace(/^\n+/, '');
            if (remainder && (!headerDecision || headerDecision.intent === 'chat')) {
              streamedReply += remainder;
              options.onReplyDelta?.(remainder);
            }
            return;
          }

          if (!headerDecision || headerDecision.intent === 'chat') {
            if (!streamedReply) {
              const cleanedFirst = chunk.replace(/^\n+/, '');
              if (!cleanedFirst) return;
              streamedReply += cleanedFirst;
              options.onReplyDelta?.(cleanedFirst);
            } else {
              streamedReply += chunk;
              options.onReplyDelta?.(chunk);
            }
          }
        },
      },
      options.attachments,
    );

    if (!headerParsed && !legacyJsonFallback && !plainChatStreaming && headerBuffer.trimStart().startsWith('@@DVA_META@@')) {
      const metaJsonStr = headerBuffer.trimStart().slice('@@DVA_META@@'.length).trim();
      headerDecision = this.extractJson<RouterDecision>(metaJsonStr);
      headerParsed = true;
    }

    if (headerParsed && headerDecision) {
      if (headerDecision.intent === 'chat') {
        const finalChat =
          streamedReply.trim() || headerDecision.chat_reply || headerDecision.voice_ack || '';
        if (!streamedReply.trim() && finalChat) {
          options.onReplyDelta?.(finalChat);
        }
        headerDecision.chat_reply = finalChat;
      }
      return headerDecision;
    }

      const cleanedRaw = raw
        .trim()
        .replace(/^```[a-zA-Z0-9_-]*\s*\n/, '')
        .replace(/\n```\s*$/, '')
        .trim();

      if (cleanedRaw.includes('@@DVA_META@@')) {
        const idx = cleanedRaw.indexOf('@@DVA_META@@');
        const afterTag = cleanedRaw.slice(idx + '@@DVA_META@@'.length);
        const nl = afterTag.indexOf('\n');
        const metaPart = (nl === -1 ? afterTag : afterTag.slice(0, nl)).trim();
        const bodyPart = (nl === -1 ? '' : afterTag.slice(nl + 1)).trim();
        const recovered = this.extractJson<RouterDecision>(metaPart);
        if (recovered) {
          if (recovered.intent === 'chat') {
            const finalChat =
              streamedReply.trim() || bodyPart || recovered.chat_reply || recovered.voice_ack || '';
            if (!streamedReply.trim() && finalChat) {
              options.onReplyDelta?.(finalChat);
            }
            recovered.chat_reply = finalChat;
          }
          return recovered;
        }
      }

      const fallbackParsed = this.extractJson<RouterDecision>(cleanedRaw);
      if (fallbackParsed) {
        if (fallbackParsed.intent === 'chat') {
          const finalChat = fallbackParsed.chat_reply || fallbackParsed.voice_ack || '';
          if (finalChat && !streamedReply) {
            options.onReplyDelta?.(finalChat);
          }
          fallbackParsed.chat_reply = finalChat;
        }
        return fallbackParsed;
      }

    const plainText = raw.trim();
    if (plainText) {
      if (!streamedReply) {
        options.onReplyDelta?.(plainText);
      }
      return {
        intent: 'chat',
        target_machine: null,
        target_project: null,
        target_agent: null,
        target_task_id: null,
        modality_override: explicitModality,
        voice_ack: sanitizeVoiceBrief(plainText, 48),
        chat_reply: plainText,
        confidence: 0.9,
        clarify_question: null,
      };
    }

    return null;
  }

  private heuristicRoute(
    normalizedText: string,
    matchedAgents: string[],
    matchedCustom: string[],
    envelope: InboundEnvelope,
    ctx: RouterContextSnapshot,
    explicitModality: RouterDecision['modality_override'],
  ): RouterDecision {
    const lower = normalizedText.toLowerCase();
    const assistantName = (this.assistantPersonaProvider().name || 'D.va').trim() || 'D.va';

    // 0. Conversational greeting / general Q&A or image-only heuristic when no project/agent/action verb is targeted
    const hasAttachedImages =
      (envelope.attachmentIds?.length ?? 0) > 0 || (envelope.attachments?.length ?? 0) > 0;
    if (
      !envelope.replyToTaskId &&
      matchedAgents.length === 0 &&
      matchedCustom.length === 0 &&
      hasAttachedImages &&
      !/(帮我排查|新建|排查|修复|开发|实现|拉取|重构|改一下|修一下|提交|推送)/.test(normalizedText)
    ) {
      return {
        intent: 'chat',
        conv_title: '图片咨询',
        target_machine: null,
        target_project: null,
        target_agent: null,
        target_task_id: null,
        modality_override: explicitModality,
        voice_ack: '已收到图片。',
        chat_reply: `已收到你上传的图片。当前模型未启用在线视觉推理，请切换至支持视觉的 ${assistantName} 模型（如 GPT / Gemini）或补充说明你想让我基于这张图处理的具体问题。`,
        confidence: 0.9,
        clarify_question: null,
      };
    }

    if (
      !envelope.replyToTaskId &&
      matchedAgents.length === 0 &&
      matchedCustom.length === 0 &&
      /^(你好|嗨|hi|hello|你是谁|介绍一下|你能做什么|help|\?)/i.test(normalizedText.trim())
    ) {
      const onlineCount = ctx.machines.filter((m) => m.status === 'online').length;
      return {
        intent: 'chat',
        target_machine: null,
        target_project: null,
        target_agent: null,
        target_task_id: null,
        modality_override: explicitModality,
        voice_ack: `你好，我是 ${assistantName}！`,
        chat_reply: `嗨！我是 **${assistantName}** —— 你的跨端个人超级助手与多 Agent 调度中心。\n\n- 当前已连接在线电脑：**${onlineCount}** 台（共注册 ${ctx.projects.length} 个项目）\n- 你可以直接向我提问讨论架构方案，也可以随时派发本地研发任务（每个任务都会在当前对话内联跟踪实时进度、代码改动与审批记录）。`,
        confidence: 0.98,
        clarify_question: null,
      };
    }

    if (ctx.pendingInteractions.length > 0) {
      const targetHitl = envelope.replyToTaskId
        ? ctx.pendingInteractions.find((i) => i.taskId === envelope.replyToTaskId) ?? ctx.pendingInteractions[0]!
        : ctx.pendingInteractions[0]!;

      if (
        /^(批准|同意|放行|允许|可以|确认合并|通过|approve|allow|yes|ok)$/i.test(normalizedText.trim()) ||
        /(批准|放行|允许)(刚|那|这|它|该)?(个|条|项)?(请求|审批|补丁|命令|合并)?/.test(normalizedText)
      ) {
        return {
          intent: 'resolve_hitl',
          target_machine: null,
          target_project: null,
          target_agent: null,
          target_task_id: targetHitl.taskId,
          target_interaction_id: targetHitl.interactionId,
          hitl_action: 'allow',
          hitl_answer: null,
          modality_override: explicitModality,
          voice_ack: '好，已批准该操作，客户端继续执行。',
          confidence: 0.94,
          clarify_question: null,
        };
      }

      if (
        /^(拒绝|驳回|取消|不批|不允许|deny|reject)$/i.test(normalizedText.trim()) ||
        /(拒绝|驳回|取消)(刚|那|这)?(个|条|项)?(请求|审批|补丁|命令)/.test(normalizedText)
      ) {
        return {
          intent: 'resolve_hitl',
          target_machine: null,
          target_project: null,
          target_agent: null,
          target_task_id: targetHitl.taskId,
          target_interaction_id: targetHitl.interactionId,
          hitl_action: 'deny',
          hitl_answer: normalizedText,
          modality_override: explicitModality,
          voice_ack: '好，已驳回该操作并记录原因。',
          confidence: 0.93,
          clarify_question: null,
        };
      }
    }

    if (
      /(进度|怎么样了|跑完没|做完没|汇报|汇总|播报|什么状态|任务状态|设备状态|在线客户端|在线设备|有哪些任务|总结下目前|全局情况)/.test(
        normalizedText,
      ) &&
      !/(帮我排查|新建|排查|修复|开发|实现|拉取|重构)/.test(normalizedText)
    ) {
      const targetTask = envelope.replyToTaskId ?? ctx.recentTasks[0]?.taskId ?? null;
      return {
        intent: 'query_status',
        target_machine: null,
        target_project: null,
        target_agent: null,
        target_task_id: /(全局|所有|全部|目前任务|进度播报|汇总|任务状态|在线客户端|在线设备|设备状态)/.test(
          normalizedText,
        )
          ? null
          : targetTask,
        modality_override: explicitModality,
        voice_ack: '正在为你汇总最新任务状态。',
        confidence: 0.95,
        clarify_question: null,
      };
    }

    const matchedMachineId = matchedCustom.find((c) => c.startsWith('machine:'))?.slice('machine:'.length);
    const matchedProjectId = matchedCustom.find((c) => c.startsWith('project:'))?.slice('project:'.length);

    let project = matchedProjectId
      ? ctx.projects.find((p) => p.projectId === matchedProjectId) ?? null
      : null;

    if (!project && matchedMachineId) {
      project = ctx.projects.find((p) => p.machineId === matchedMachineId) ?? null;
    }
    if (!project) {
      const onlineMachineIds = new Set(ctx.machines.filter((m) => m.status === 'online').map((m) => m.machineId));
      project = ctx.projects.find((p) => onlineMachineIds.has(p.machineId)) ?? ctx.projects[0] ?? null;
    }

    const machineId = matchedMachineId ?? project?.machineId ?? ctx.machines[0]?.machineId ?? null;
    const projectId = project?.projectId ?? null;

    if (
      envelope.replyToTaskId ||
      (/(刚才那个|上一个任务|继续改|接着刚才|顺便把刚)/.test(normalizedText) && ctx.recentTasks.length > 0)
    ) {
      const taskId = envelope.replyToTaskId ?? ctx.recentTasks[0]!.taskId;
      return {
        intent: 'followup_task',
        target_machine: machineId,
        target_project: projectId,
        target_agent: (matchedAgents[0] as AgentKind | undefined) ?? project?.defaultAgent ?? 'codex',
        target_task_id: taskId,
        modality_override: explicitModality,
        voice_ack: '好，已在原任务会话上继续跟进。',
        confidence: 0.92,
        clarify_question: null,
      };
    }

    const wantsDag =
      matchedAgents.length >= 2 ||
      /(分别让|协同开发|并行拆解|拆给|多\s*agent|一起开发|共享契约)/i.test(lower);

    if (wantsDag) {
      return {
        intent: 'orchestrate_dag',
        target_machine: machineId,
        target_project: projectId,
        target_agent: null,
        target_task_id: null,
        modality_override: explicitModality,
        voice_ack: '好，正在制定共享接口契约并启动多智能体并行开发。',
        confidence: 0.91,
        clarify_question: projectId ? null : '请先指定要执行协同开发的目标项目。',
      };
    }

    let selectedAgent: AgentKind = (matchedAgents[0] as AgentKind | undefined) ?? project?.defaultAgent ?? 'codex';
    if (matchedAgents.length === 0 && machineId) {
      const machine = ctx.machines.find((m) => m.machineId === machineId);
      if (machine) {
        if (/(前端|页面|样式|浏览器|ui|组件)/i.test(lower)) {
          const agy = machine.drivers.find((d) => d.enabled && d.agentKind === 'antigravity');
          if (agy) selectedAgent = 'antigravity';
        } else if (/(架构|重构|设计方案)/i.test(lower)) {
          const claude = machine.drivers.find((d) => d.enabled && d.agentKind === 'claude');
          if (claude) selectedAgent = 'claude';
        }
      }
    }

    const machineObj = ctx.machines.find((m) => m.machineId === machineId);
    const machineLabel = machineObj?.displayName ?? machineId ?? '目标电脑';
    const offlineSuffix = machineObj && machineObj.status !== 'online' ? '，设备离线已暂存排队' : '';

    return {
      intent: 'dispatch_single',
      target_machine: machineId,
      target_project: projectId,
      target_agent: selectedAgent,
      target_task_id: null,
      modality_override: explicitModality,
      voice_ack: sanitizeVoiceBrief(`好，已派给${machineLabel}的 ${selectedAgent} 处理${offlineSuffix}。`, 48),
      confidence: projectId ? 0.92 : 0.55,
      clarify_question: projectId ? null : '当前还没有已连接注册的客户端项目，请先配对并启动一台 dva-node。',
    };
  }

  private heuristicPlanDag(
    prompt: string,
    project: ProjectRecord,
    availableAgents: AgentKind[],
  ): DagPlan {
    const normalized = normalizeVoiceAliases(prompt);
    const agents =
      normalized.matchedAgents.length >= 2
        ? (normalized.matchedAgents as AgentKind[])
        : availableAgents.length >= 2
          ? availableAgents.slice(0, 2)
          : (['codex', 'antigravity'] as AgentKind[]);

    const agentA = agents[0] ?? 'codex';
    const agentB = agents[1] ?? agents[0] ?? 'antigravity';
    const shortTitle = prompt.trim().slice(0, 36) || `${project.name} 协同开发`;

    const sharedContractMd = [
      `# Shared Interface Contract — ${shortTitle}`,
      '',
      '## 1. 模块职责边界',
      `- **Module A (${agentA})**: 核心领域状态、后端/引擎逻辑与自动化单测，严禁直接耦合 UI 视图层。`,
      `- **Module B (${agentB})**: 交互表现层、视图组件与端到端体验验证，严格通过契约类型与事件总线调用 Module A。`,
      '',
      '## 2. 跨模块接口约定',
      '- 所有共享数据结构统一导出于共享协议层。',
      '- 若需调整字段或事件签名，必须在输出中附上 `ContractChangeProposal` 以便 Hub 实时同步给对端 Worktree。',
    ].join('\n');

    return {
      title: shortTitle,
      sharedContractMd,
      subtasks: [
        {
          subtaskKey: 'module_a',
          title: `${shortTitle} · 核心逻辑与数据层 (${agentA})`,
          agentKind: agentA,
          prompt: `请严格遵循注入的 shared-contract.md，在独立 Worktree 中完成核心逻辑、接口实现与单元测试。\n总需求：${prompt}`,
          dependsOnKeys: [],
        },
        {
          subtaskKey: 'module_b',
          title: `${shortTitle} · 界面交互与集成层 (${agentB})`,
          agentKind: agentB,
          prompt: `请严格遵循注入的 shared-contract.md，在独立 Worktree 中完成前端/交互表现层与联调校验。\n总需求：${prompt}`,
          dependsOnKeys: [],
        },
      ],
    };
  }

  private async chatCompletion(
    cfg: ModelEndpointConfig,
    messages: ChatMessage[],
    timeoutMs: number,
    jsonMode: boolean,
    signal?: AbortSignal,
  ): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = () => controller.abort();
    signal?.addEventListener('abort', onExternalAbort, { once: true });
    try {
      const url = `${cfg.base_url.replace(/\/+$/, '')}/chat/completions`;
      const body: Record<string, unknown> = {
        model: cfg.model,
        messages,
        temperature: 0.1,
      };
      if (jsonMode && !cfg.model.includes('reasoner')) {
        body.response_format = { type: 'json_object' };
      }

      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.api_key}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        throw new Error(`LLM HTTP ${res.status} ${errBody.slice(0, 120)}`);
      }
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      return data.choices?.[0]?.message?.content ?? '';
    } catch (err) {
      if (signal?.aborted) {
        throw new Error('DVA_ABORTED');
      }
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  /**
   * Unified OpenAI-compatible SSE streaming (`stream: true`) supporting DeepSeek (`deepseek-chat` &
   * `deepseek-reasoner` `reasoning_content`), Doubao Ark Thinking, and standard OpenAI endpoints.
   */
  private async chatCompletionStream(
    cfg: ModelEndpointConfig,
    messages: ChatMessage[],
    timeoutMs: number,
    callbacks: ProviderStreamCallbacks,
  ): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = () => controller.abort();
    callbacks.signal?.addEventListener('abort', onExternalAbort, { once: true });
    try {
      const url = `${cfg.base_url.replace(/\/+$/, '')}/chat/completions`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.api_key}`,
        },
        body: JSON.stringify({
          model: cfg.model,
          messages,
          temperature: 0.2,
          stream: true,
        }),
        signal: controller.signal,
      });

      if (!res.ok || !res.body) {
        const errBody = await res.text().catch(() => '');
        throw new Error(`LLM HTTP ${res.status} ${errBody.slice(0, 120)}`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let sseBuf = '';
      let fullContent = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sseBuf += decoder.decode(value, { stream: true });
        let nlIdx: number;
        while ((nlIdx = sseBuf.indexOf('\n')) !== -1) {
          const line = sseBuf.slice(0, nlIdx).trim();
          sseBuf = sseBuf.slice(nlIdx + 1);
          if (!line.startsWith('data:')) continue;
          const dataStr = line.slice(5).trim();
          if (!dataStr || dataStr === '[DONE]') continue;
          try {
            const parsed = JSON.parse(dataStr) as {
              choices?: Array<{
                delta?: { content?: string | null; reasoning_content?: string | null };
              }>;
            };
            const delta = parsed.choices?.[0]?.delta;
            if (delta?.reasoning_content) {
              callbacks.onThinkingDelta?.(delta.reasoning_content);
            }
            if (delta?.content) {
              fullContent += delta.content;
              callbacks.onContentDelta?.(delta.content);
            }
          } catch {
            // ignore partial/comment SSE line
          }
        }
      }

      return fullContent;
    } catch (err) {
      if (callbacks.signal?.aborted) {
        throw new Error('DVA_ABORTED');
      }
      throw err;
    } finally {
      clearTimeout(timer);
      callbacks.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  private extractJson<T>(raw: string): T | null {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      return JSON.parse(trimmed) as T;
    } catch {
      const match = trimmed.match(/\{[\s\S]*\}/);
      if (!match) return null;
      try {
        return JSON.parse(match[0]) as T;
      } catch {
        return null;
      }
    }
  }
}
