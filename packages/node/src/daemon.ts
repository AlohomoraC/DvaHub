import { ClientAuth } from './auth-relay.js';
import type { AuthStart, AuthSubmission } from '@dva/protocol';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import {
  createRpcError,
  createRpcNotification,
  createRpcRequest,
  createRpcResponse,
  expandHomePath,
  isRpcRequest,
  isRpcResponse,
  sanitizeInteractionPayloadForCompliance,
  sanitizeSummaryCodeBlocks,
  sanitizeThinkingChunkForCompliance,
  stripDiffStatPayloads,
  parseRetryRoute,
  withNetworkSafety,
  type DriverStartTurnInput,
  type AgentDriver,
  type AgentKind,
  type BrainInferParams,
  type BrainInferResult,
  type ChannelKind,
  type DiffFileChange,
  type DiffStatSummary,
  type DriverCapabilityDescriptor,
  type DriverTurnResult,
  type EventResultParams,
  type InteractionResolveParams,
  type JsonRpcMessage,
  type NodeActiveTaskSnapshot,
  type NodeBenchParams,
  type NodeBenchResult,
  type NodeConfig,
  type NodeHelloParams,
  type NodeHelloResult,
  type NodeInspectParams,
  type NodeProjectConfig,
  type NodeSetComplianceParams,
  type NodeSetComplianceResult,
  type NodeUpgradeResult,
  type StreamChannelKind,
  type TaskDispatchParams,
  type TaskDispatchResult,
  type TaskFollowupParams,
  type TaskFollowupResult,
  type TaskInterruptParams,
  type TaskInterruptResult,
  type WatchControlParams,
  type WorktreeDiffParams,
  type WorktreeDiffResult,
  type WorktreeMergeParams,
  type WorktreeMergeResult,
  type WorktreeReworkParams,
} from '@dva/protocol';
import { ExternalSocketRuntimeHost } from '@dva/driver-external-sock';
import { CodexAppServerDriver } from '@dva/driver-codex';
import { ClaudeStreamJsonDriver } from '@dva/driver-claude';
import { AntigravityConversationDriver } from '@dva/driver-antigravity';
import { DshHarnessDriver } from '@dva/driver-dsh';
import { BuiltinDirectRescueDriver } from '@dva/driver-builtin';
import { WorkBuddyStreamJsonDriver, detectWorkBuddyBinary } from './workbuddy-driver.js';
import { PowerKeeper } from './power-keeper.js';
import { ProjectCoordinator, type AcquiredWorkspace } from './project-coordinator.js';
import { LocalHandoffBridge } from './handoff-bridge.js';
import { MilestoneNormalizer } from './milestone-normalizer.js';
import { LocalPolicyEngine } from './policy-engine.js';
import { inspectLocalClientStateWithProbes } from './local-inspector.js';

interface CollaborativeDrivers {
  manager: AgentDriver;
  workers: [AgentDriver, AgentDriver];
  healthyKinds: AgentKind[];
}

// Apply at dispatch so stored task text and generated titles stay unchanged.
function runAgentTurn(driver: AgentDriver, input: DriverStartTurnInput): Promise<DriverTurnResult> {
  return driver.runTurn({ ...input, prompt: withNetworkSafety(input.prompt) });
}

interface ActiveSessionRuntime {
  taskId: string;
  taskTitle: string;
  sessionRefId: string;
  nativeSessionId: string;
  projectId: string;
  projectConfig: NodeProjectConfig;
  agentKind: AgentKind;
  workspace: AcquiredWorkspace;
  source: ChannelKind;
  status: 'running' | 'waiting_hitl' | 'idle';
  sharedContractMd: string | null;
  sharedAgentNotesMd: string | null;
  baselineHashes?: Map<string, string>;
}

export interface DvaNodeDaemonOptions {
  config: NodeConfig;
  token: string;
  customDrivers?: Map<string, AgentDriver>;
  milestoneWindowMs?: number;
}

const NETWORK_FAILURE_PATTERNS = [
  /ECONNREFUSED/i,
  /ECONNRESET/i,
  /ETIMEDOUT/i,
  /ENOTFOUND/i,
  /EHOSTUNREACH/i,
  /ENETUNREACH/i,
  /socket hang up/i,
  /TLS handshake/i,
  /proxy/i,
  /HTTP 407/i,
  /HTTP 502/i,
  /HTTP 503/i,
  /HTTP 504/i,
  /network error/i,
  /fetch failed/i,
  /unreachable/i,
  /stream disconnected/i,
];

export function isNetworkOrProxyError(message: string): boolean {
  return NETWORK_FAILURE_PATTERNS.some((re) => re.test(message));
}

const QUOTA_EXHAUSTED_PATTERNS = [
  /hit your usage limit/i,
  /usage_limit_reached/i,
  /insufficient_quota/i,
  /quota exceeded/i,
  /out of credits/i,
];

export function isQuotaExhaustedError(message: string): boolean {
  return QUOTA_EXHAUSTED_PATTERNS.some((re) => re.test(message));
}

export const DVA_NODE_RUNTIME_VERSION = '0.2.4';

export class DvaNodeDaemon {
  public readonly drivers = new Map<string, AgentDriver>();
  public readonly externalHost: ExternalSocketRuntimeHost;
  public readonly powerKeeper: PowerKeeper;
  public readonly coordinator: ProjectCoordinator;
  public readonly handoffBridge: LocalHandoffBridge;
  public readonly milestoneNormalizer: MilestoneNormalizer;
  public readonly policyEngine: LocalPolicyEngine;

  private readonly bootId = crypto.randomUUID();
  private authRelay = new ClientAuth(event => {
    this.sendNotificationToHub('challenge' in event ? 'auth.challenge' : 'auth.result', event);
  });
  private ws: WebSocket | null = null;
  private stopped = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private flushResultsInFlight: Promise<void> | null = null;
  private reconnectAttempt = 0;
  private readonly activeSessions = new Map<string, ActiveSessionRuntime>();
  private readonly pendingResultOutbox = new Map<string, EventResultParams>();
  private readonly collaborativeWorktrees = new Map<string, string[]>();
  private readonly watchedSessions = new Set<string>();
  private readonly pendingHubRequests = new Map<
    string,
    { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();

  constructor(private readonly options: DvaNodeDaemonOptions) {
    const { config } = options;
    this.externalHost = new ExternalSocketRuntimeHost(
      expandHomePath(config.node.runtime_socket || '~/.dva/runtime.sock'),
    );
    this.powerKeeper = new PowerKeeper(config.node.prevent_sleep_while_running);
    this.coordinator = new ProjectCoordinator(config.node.worktrees_dir || '~/.dva/worktrees');
    this.handoffBridge = new LocalHandoffBridge();

    this.milestoneNormalizer = new MilestoneNormalizer(
      (params) => this.sendNotificationToHub('event.milestone', params),
      options.milestoneWindowMs ?? 3000,
    );

    this.policyEngine = new LocalPolicyEngine(async (params) => {
      const sess = this.activeSessions.get(params.sessionRefId);
      if (sess) sess.status = 'waiting_hitl';
      const safeParams = this.isComplianceEnabled()
        ? {
            ...params,
            payload: sanitizeInteractionPayloadForCompliance(params.payload),
          }
        : params;
      this.sendNotificationToHub('event.interaction', safeParams);
    });

    this.initializeDrivers();
    this.loadPersistedResultOutbox();
  }

  public isComplianceLocked(): boolean {
    return Boolean(this.options.config.node.compliance_lock);
  }

  public isComplianceEnabled(): boolean {
    return Boolean(
      this.options.config.node.compliance_lock || this.options.config.node.data_compliance,
    );
  }

  public getManagerAgent(): string {
    const raw = (this.options.config.node.manager_agent || 'auto').trim();
    return raw || 'auto';
  }

  public updateNodeRemoteSettings(patch: NodeSetComplianceParams): NodeSetComplianceResult {
    if (typeof patch.dataCompliance === 'boolean') {
      if (this.isComplianceLocked() && !patch.dataCompliance) {
        return {
          ok: false,
          dataCompliance: true,
          complianceLocked: true,
          managerAgent: this.getManagerAgent(),
          error: '该客户端已由本机配置文件锁定数据合规模式，无法远程关闭',
        };
      }
      this.options.config.node.data_compliance = patch.dataCompliance;
    }
    if (typeof patch.managerAgent === 'string' && patch.managerAgent.trim()) {
      this.options.config.node.manager_agent = patch.managerAgent.trim();
    }
    const stateDir = path.dirname(
      expandHomePath(
        this.options.config.node.token_path ||
          this.options.config.node.runtime_socket ||
          '~/.dva/node.token',
      ),
    );
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(
        path.join(stateDir, 'compliance.json'),
        JSON.stringify(
          {
            dataCompliance: this.isComplianceEnabled(),
            managerAgent: this.getManagerAgent(),
            updatedAt: Date.now(),
          },
          null,
          2,
        ),
        'utf8',
      );
    } catch {
      // ignore read-only test fs
    }
    return {
      ok: true,
      dataCompliance: this.isComplianceEnabled(),
      complianceLocked: this.isComplianceLocked(),
      managerAgent: this.getManagerAgent(),
      nodeVersion: DVA_NODE_RUNTIME_VERSION,
    };
  }

  public setComplianceEnabled(enabled: boolean): NodeSetComplianceResult {
    return this.updateNodeRemoteSettings({ dataCompliance: enabled });
  }

  private initializeDrivers(): void {
    this.externalHost.onDriverRegistered((extDriver) => {
      this.drivers.set(extDriver.agentKind, extDriver);
    });

    if (this.options.customDrivers) {
      for (const [kind, drv] of this.options.customDrivers.entries()) {
        this.drivers.set(kind, drv);
      }
      return;
    }

    const { drivers } = this.options.config;
    if (drivers.codex?.enabled) {
      this.drivers.set('codex', new CodexAppServerDriver(drivers.codex));
    }
    if (drivers.claude?.enabled) {
      this.drivers.set('claude', new ClaudeStreamJsonDriver(drivers.claude));
    }
    if (drivers.antigravity?.enabled) {
      this.drivers.set('antigravity', new AntigravityConversationDriver(drivers.antigravity));
    }
    if (
      drivers.workbuddy?.enabled ||
      (drivers.workbuddy === undefined && detectWorkBuddyBinary() !== null)
    ) {
      this.drivers.set(
        'workbuddy',
        new WorkBuddyStreamJsonDriver(
          drivers.workbuddy ?? {
            enabled: true,
            network_mode: 'direct',
            voice_aliases: ['workbuddy', 'codebuddy', '工友'],
            capabilities_tags: ['direct-cn', 'coding', 'docs', 'manager'],
          },
        ),
      );
    }
    if (drivers.dsh?.enabled) {
      this.drivers.set('dsh', new DshHarnessDriver(drivers.dsh, this.externalHost));
    }

    for (const [driverName, cfg] of Object.entries(drivers)) {
      if (cfg.enabled && (cfg.mode === 'builtin-direct' || driverName === 'doubao-rescue')) {
        this.drivers.set(driverName, new BuiltinDirectRescueDriver(cfg, driverName));
      }
    }
  }

  private getPendingResultsSpoolPath(): string | null {
    if (this.options.customDrivers) return null;
    const stateDir = path.dirname(
      expandHomePath(this.options.config.node.token_path || '~/.dva/node.token'),
    );
    return path.join(stateDir, 'pending-results.json');
  }

  private loadPersistedResultOutbox(): void {
    const spoolPath = this.getPendingResultsSpoolPath();
    if (!spoolPath || !fs.existsSync(spoolPath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(spoolPath, 'utf8')) as EventResultParams[];
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item.taskId === 'string') {
            this.pendingResultOutbox.set(item.taskId, item);
          }
        }
      }
    } catch {
      // ignore corrupted spool file
    }
  }

  private persistResultOutbox(): void {
    const spoolPath = this.getPendingResultsSpoolPath();
    if (!spoolPath) return;
    try {
      if (this.pendingResultOutbox.size === 0) {
        if (fs.existsSync(spoolPath)) fs.unlinkSync(spoolPath);
        return;
      }
      fs.mkdirSync(path.dirname(spoolPath), { recursive: true });
      fs.writeFileSync(
        spoolPath,
        JSON.stringify([...this.pendingResultOutbox.values()]),
        'utf8',
      );
    } catch {
      // ignore spool write errors
    }
  }

  private async deliverResultReliably(params: EventResultParams): Promise<void> {
    this.pendingResultOutbox.set(params.taskId, params);
    this.persistResultOutbox();
    try {
      await this.sendRequestToHub('event.result', params, 20_000);
      this.pendingResultOutbox.delete(params.taskId);
      this.persistResultOutbox();
    } catch {
      // Keep in `pendingResultOutbox`; will be re-delivered automatically on reconnect or retry timer
      if (!this.stopped) {
        const retryTimer = setTimeout(() => {
          void this.flushPendingResults();
        }, 2500);
        retryTimer.unref();
      }
    }
  }

  private async flushPendingResults(): Promise<void> {
    if (this.stopped || this.pendingResultOutbox.size === 0) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.flushResultsInFlight) return this.flushResultsInFlight;

    this.flushResultsInFlight = (async () => {
      try {
        for (const [taskId, params] of [...this.pendingResultOutbox.entries()]) {
          if (this.stopped || !this.ws || this.ws.readyState !== WebSocket.OPEN) break;
          try {
            await this.sendRequestToHub('event.result', params, 20_000);
            this.pendingResultOutbox.delete(taskId);
            this.persistResultOutbox();
          } catch {
            break;
          }
        }
      } finally {
        this.flushResultsInFlight = null;
      }
    })();

    return this.flushResultsInFlight;
  }

  private getDaemonPidFilePath(): string | null {
    if (this.options.customDrivers) return null;
    const stateDir = path.dirname(
      expandHomePath(this.options.config.node.token_path || '~/.dva/node.token'),
    );
    return path.join(stateDir, 'daemon.pid');
  }

  private claimSingleInstancePidLock(): void {
    const pidFile = this.getDaemonPidFilePath();
    if (!pidFile) return;
    try {
      fs.mkdirSync(path.dirname(pidFile), { recursive: true });
      if (fs.existsSync(pidFile)) {
        const oldPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
        if (Number.isInteger(oldPid) && oldPid > 1 && oldPid !== process.pid) {
          try {
            process.kill(oldPid, 'SIGTERM');
          } catch {
            // old process already exited
          }
        }
      }
      fs.writeFileSync(pidFile, `${process.pid}\n`, 'utf8');
    } catch {
      // ignore fs permission issues in restricted sandboxes
    }
  }

  private releaseSingleInstancePidLock(): void {
    const pidFile = this.getDaemonPidFilePath();
    if (!pidFile) return;
    try {
      if (fs.existsSync(pidFile)) {
        const recorded = Number(fs.readFileSync(pidFile, 'utf8').trim());
        if (recorded === process.pid) {
          fs.unlinkSync(pidFile);
        }
      }
    } catch {
      // ignore
    }
  }

  private isSupersededByAnotherLocalDaemon(): boolean {
    const pidFile = this.getDaemonPidFilePath();
    if (!pidFile) return false;
    try {
      if (!fs.existsSync(pidFile)) return false;
      const recorded = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (!Number.isInteger(recorded) || recorded <= 1 || recorded === process.pid) {
        return false;
      }
      process.kill(recorded, 0);
      return true;
    } catch {
      return false;
    }
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.claimSingleInstancePidLock();
    await this.externalHost.start();
    await this.connectToHub();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.releaseSingleInstancePidLock();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.milestoneNormalizer.dispose();
    this.powerKeeper.dispose();

    for (const pending of this.pendingHubRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Node shutting down'));
    }
    this.pendingHubRequests.clear();

    this.authRelay.close();
    if (this.ws) {
      this.ws.terminate();
      this.ws = null;
    }

    for (const drv of this.drivers.values()) {
      await drv.dispose?.();
    }
    await this.externalHost.stop();
  }

  // ==========================================================================
  // Outbound WSS Reverse Connection (bypasses broken local proxy by default)
  // ==========================================================================

  private async connectToHub(): Promise<void> {
    if (this.stopped) return;
    const url = this.options.config.node.hub_wss_url;

    await new Promise<void>((resolve) => {
      let settled = false;
      let lastHubActivityAt = Date.now();
      let clientPingTimer: NodeJS.Timeout | null = null;
      const clearClientPing = () => {
        if (clientPingTimer) {
          clearInterval(clientPingTimer);
          clientPingTimer = null;
        }
      };

      // `ws` without explicit `agent` connects directly over TCP/TLS, naturally avoiding dead HTTP_PROXY
      const ws = new WebSocket(url, { handshakeTimeout: 10_000 });
      this.ws = ws;

      ws.on('ping', () => {
        lastHubActivityAt = Date.now();
      });

      ws.on('pong', () => {
        lastHubActivityAt = Date.now();
      });

      ws.on('open', async () => {
        lastHubActivityAt = Date.now();
        this.reconnectAttempt = 0;
        clientPingTimer = setInterval(() => {
          if (ws.readyState !== WebSocket.OPEN) {
            clearClientPing();
            return;
          }
          const idleMs = Date.now() - lastHubActivityAt;
          const timeoutBudgetMs = ws.bufferedAmount > 0 ? 120_000 : 75_000;
          if (idleMs > timeoutBudgetMs) {
            clearClientPing();
            ws.terminate();
            return;
          }
          try {
            ws.ping();
          } catch {
            clearClientPing();
            ws.terminate();
          }
        }, 20_000);
        clientPingTimer.unref();

        try {
          await this.sendNodeHello();
        } catch {
          ws.close();
        }
        if (!settled) {
          settled = true;
          resolve();
        }
      });

      ws.on('message', (raw) => {
        lastHubActivityAt = Date.now();
        void this.handleHubMessage(raw.toString('utf8'));
      });

      ws.on('close', (code) => {
        if (this.ws === ws) this.authRelay.close();
        clearClientPing();
        if (!settled) {
          settled = true;
          resolve();
        }
        if (code === 4000) {
          const hasActiveWork = [...this.activeSessions.values()].some(
            (s) => s.status === 'running' || s.status === 'waiting_hitl',
          );
          if (!hasActiveWork && this.isSupersededByAnotherLocalDaemon()) {
            void this.stop().then(() => process.exit(0));
            return;
          }
        }
        if (!this.stopped) {
          this.scheduleReconnect();
        }
      });

      ws.on('error', () => {
        clearClientPing();
        if (!settled) {
          settled = true;
          resolve();
        }
      });
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const baseMs = Math.min(30_000, 1000 * Math.pow(2, this.reconnectAttempt));
    const jitterMs = Math.floor(Math.random() * 400);
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectToHub();
    }, baseMs + jitterMs);
    this.reconnectTimer.unref();
  }

  private async sendNodeHello(): Promise<NodeHelloResult> {
    const descriptors: DriverCapabilityDescriptor[] = [];
    for (const drv of this.drivers.values()) {
      descriptors.push({ ...await drv.getDescriptor(), supportsAuth: !!drv.startAuth });
    }
    for (const extDesc of this.externalHost.listConnectedDescriptors()) {
      if (!descriptors.some((d) => d.agentKind === extDesc.agentKind)) {
        descriptors.push(extDesc);
      }
    }

    const activeTasks: NodeActiveTaskSnapshot[] = [];
    for (const sess of this.activeSessions.values()) {
      if (sess.status === 'running' || sess.status === 'waiting_hitl') {
        activeTasks.push({
          taskId: sess.taskId,
          sessionRefId: sess.sessionRefId,
          nativeSessionId: sess.nativeSessionId,
          agentKind: sess.agentKind,
          worktreeCwd: sess.workspace.cwd,
          status: sess.status,
        });
      }
    }

    const helloParams: NodeHelloParams = {
      machineId: this.options.config.node.machine_id,
      displayName: this.options.config.node.display_name,
      token: this.options.token,
      voiceAliases: this.options.config.node.voice_aliases,
      projects: this.options.config.projects.map((p) => ({
        id: p.id,
        name: p.name,
        cwd: expandHomePath(p.cwd),
        voiceAliases: p.voice_aliases,
        defaultAgent: p.default_agent,
        concurrencyPolicy: p.concurrency_policy,
      })),
      drivers: descriptors,
      activeTasks,
      pendingResultTaskIds: [...this.pendingResultOutbox.keys()],
      bootId: this.bootId,
      dataCompliance: this.isComplianceEnabled(),
      complianceLocked: this.isComplianceLocked(),
      managerAgent: this.getManagerAgent(),
      nodeVersion: DVA_NODE_RUNTIME_VERSION,
    };

    const helloRes = await this.sendRequestToHub<NodeHelloResult>('node.hello', helloParams);
    void this.flushPendingResults();
    const syncPatch: NodeSetComplianceParams = {};
    if (
      typeof helloRes?.dataCompliance === 'boolean' &&
      !this.isComplianceLocked() &&
      helloRes.dataCompliance !== this.isComplianceEnabled()
    ) {
      syncPatch.dataCompliance = helloRes.dataCompliance;
    }
    if (
      typeof helloRes?.managerAgent === 'string' &&
      helloRes.managerAgent.trim() &&
      helloRes.managerAgent.trim() !== this.getManagerAgent()
    ) {
      syncPatch.managerAgent = helloRes.managerAgent.trim();
    }
    if (syncPatch.dataCompliance !== undefined || syncPatch.managerAgent !== undefined) {
      this.updateNodeRemoteSettings(syncPatch);
    }
    return helloRes;
  }

  // ==========================================================================
  // Hub -> Node RPC Handlers
  // ==========================================================================

  private async handleHubMessage(rawJson: string): Promise<void> {
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(rawJson) as JsonRpcMessage;
    } catch {
      return;
    }

    if (isRpcResponse(msg)) {
      const pending = this.pendingHubRequests.get(String(msg.id));
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingHubRequests.delete(String(msg.id));
        if ('error' in msg) {
          pending.reject(new Error(msg.error.message));
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }

    if (isRpcRequest(msg)) {
      try {
        const result = await this.dispatchHubRequest(msg.method, msg.params);
        this.sendRaw(createRpcResponse(msg.id, result));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.sendRaw(createRpcError(msg.id, -32000, message));
      }
    }
  }

  private async dispatchHubRequest(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case 'auth.start': {
        const request = params as AuthStart;
        return this.authRelay.start(request, this.drivers.get(request.agentKind));
      }
      case 'auth.submit':
        return this.authRelay.submit(params as AuthSubmission);
      case 'auth.cancel':
        this.authRelay.cancel((params as AuthStart).id);
        return true;
      case 'task.dispatch':
        return this.handleTaskDispatch(params as TaskDispatchParams);
      case 'task.followup':
        return this.handleTaskFollowup(params as TaskFollowupParams);
      case 'task.interrupt':
        return this.handleTaskInterrupt(params as TaskInterruptParams);
      case 'interaction.resolve':
        return this.handleInteractionResolve(params as InteractionResolveParams);
      case 'watch.subscribe': {
        const p = params as WatchControlParams;
        this.watchedSessions.add(p.sessionRefId);
        return { watching: true };
      }
      case 'watch.unsubscribe': {
        const p = params as WatchControlParams;
        this.watchedSessions.delete(p.sessionRefId);
        return { watching: false };
      }
      case 'worktree.diff':
        return this.handleWorktreeDiff(params as WorktreeDiffParams);
      case 'worktree.merge':
        return this.handleWorktreeMerge(params as WorktreeMergeParams);
      case 'worktree.rework':
        return this.handleWorktreeRework(params as WorktreeReworkParams);
      case 'brain.infer':
        return this.handleBrainInfer(params as BrainInferParams);
      case 'node.inspect':
        return inspectLocalClientStateWithProbes(
          this.options.config,
          (params ?? {}) as NodeInspectParams,
        );
      case 'node.bench':
        return this.handleNodeBench((params ?? {}) as NodeBenchParams);
      case 'node.set_compliance':
        return this.updateNodeRemoteSettings((params ?? {}) as NodeSetComplianceParams);
      case 'node.upgrade':
        return this.handleNodeUpgrade();
      default:
        throw new Error(`Unsupported RPC method: ${method}`);
    }
  }

  private handleNodeUpgrade(): NodeUpgradeResult {
    const wssUrl = this.options.config.node.hub_wss_url;
    let httpBase = '';
    try {
      const u = new URL(wssUrl);
      const basePath = u.pathname.replace(/\/ws\/node\/?$/, '');
      httpBase = `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}${basePath}`;
    } catch {
      return { ok: false, message: `无法解析 Hub 地址 (${wssUrl})` };
    }

    const selfPath = fileURLToPath(import.meta.url);
    const runtimeDir = expandHomePath('~/.dva/client-runtime');
    const isStandaloneBundle = path.resolve(selfPath).startsWith(path.resolve(runtimeDir));

    if (!isStandaloneBundle) {
      // Running directly from local git checkout (e.g. dev machine LaunchAgent): exit cleanly so KeepAlive restarts latest build
      setTimeout(() => {
        void this.stop().finally(() => process.exit(0));
      }, 400);
      return {
        ok: true,
        message: '当前客户端运行于本地仓库目录，已触发守护进程热重启加载最新构建',
      };
    }

    const logFile = expandHomePath('~/.dva/logs/upgrade.log');
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      const outFd = fs.openSync(logFile, 'a');
      const child = spawn(
        '/bin/bash',
        ['-c', `sleep 1 && curl -fsSL "${httpBase}/upgrade-node.sh" | bash`],
        {
          detached: true,
          stdio: ['ignore', outFd, outFd],
          env: {
            ...process.env,
            HOME: process.env.HOME || os.homedir(),
          },
        },
      );
      child.unref();
      fs.closeSync(outFd);
      return {
        ok: true,
        message: '已在客户端后台启动热升级，约 8 秒后自动重连上线',
      };
    } catch (err) {
      return {
        ok: false,
        message: `触发客户端自升级失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private async handleTaskDispatch(params: TaskDispatchParams): Promise<TaskDispatchResult> {
    const projCfg = this.findProjectConfig(params.projectLocalId, params.projectId);
    const attachmentSection = this.materializeTaskAttachments(params.taskId, params.attachments);
    const enrichedPrompt = attachmentSection
      ? `${params.prompt}\n\n${attachmentSection}`
      : params.prompt;
    if (params.collaborative && !params.readOnly) {
      const picked = await this.pickHealthyCollaborativeDrivers(
        params.agentKind,
        Boolean(params.explicitAgent),
      );
      const sessionRefId = `sess_${crypto.randomUUID().slice(0, 12)}`;
      const nativeSessionIdPlaceholder = `native_mgr_${crypto.randomUUID().slice(0, 8)}`;
      const rootCwd = expandHomePath(projCfg.cwd);
      this.powerKeeper.acquire(params.taskId);
      void this.executeLocalCollaborativeManager(
        { ...params, prompt: enrichedPrompt },
        projCfg,
        sessionRefId,
        nativeSessionIdPlaceholder,
        picked,
      );
      return {
        accepted: true,
        sessionRefId,
        nativeSessionId: nativeSessionIdPlaceholder,
        worktreeCwd: rootCwd,
        managerAgent: picked.manager.agentKind,
      };
    }

    const driver = this.resolveDriver(params.agentKind, projCfg.default_agent);
    const workspace = await this.coordinator.acquireWorkspace({
      projectId: projCfg.id,
      rootCwd: projCfg.cwd,
      taskId: params.taskId,
      policy: projCfg.concurrency_policy,
      readOnly: params.readOnly,
      forceWorktree: params.forceWorktree,
      sharedContractMd: params.sharedContractMd,
    });

    const sessionRefId = `sess_${crypto.randomUUID().slice(0, 12)}`;
    const nativeSessionIdPlaceholder = `native_${crypto.randomUUID().slice(0, 10)}`;

    const handoff = this.handoffBridge.readHandoff(projCfg.cwd);
    const projectMemoryMd = this.handoffBridge.readProjectMemory(projCfg.cwd);
    const sharedAgentNotesMd = projCfg.sensitive ? null : params.sharedAgentNotesMd ?? null;
    const baselineHashes = await this.coordinator.captureWorkspaceBaseline(workspace.cwd);

    const runtime: ActiveSessionRuntime = {
      taskId: params.taskId,
      taskTitle: params.title,
      sessionRefId,
      nativeSessionId: nativeSessionIdPlaceholder,
      projectId: params.projectId,
      projectConfig: projCfg,
      agentKind: driver.agentKind,
      workspace,
      source: params.source,
      status: 'running',
      sharedContractMd: params.sharedContractMd ?? null,
      sharedAgentNotesMd,
      baselineHashes,
    };
    this.activeSessions.set(sessionRefId, runtime);

    void this.executeAgentTurn(driver, runtime, {
      prompt: enrichedPrompt,
      handoffMd: handoff?.markdown ?? null,
      projectMemoryMd,
      sharedAgentNotesMd,
      sharedContractMd: params.sharedContractMd ?? null,
      readOnly: params.readOnly,
      mode: 'new',
    });

    return {
      accepted: true,
      sessionRefId,
      nativeSessionId: nativeSessionIdPlaceholder,
      worktreeCwd: workspace.cwd,
    };
  }

  private async acquireWorkspaceForFollowup(
    projCfg: NodeProjectConfig,
    taskId: string,
    preferredWorktreeCwd?: string,
    requestedProjectLocalId?: string,
  ): Promise<AcquiredWorkspace> {
    if (preferredWorktreeCwd) {
      const resolvedWt = expandHomePath(preferredWorktreeCwd);
      const resolvedRoot = expandHomePath(projCfg.cwd);
      if (fs.existsSync(resolvedWt)) {
        // Only classify as an isolated Git worktree when located under managed worktrees directory
        if (this.coordinator.isManagedWorktree(resolvedWt)) {
          return {
            cwd: resolvedWt,
            isWorktree: true,
            release: async () => undefined,
          };
        }
        // Preserve original non-worktree working directory when the task originally ran in a legacy/custom folder
        const exactProjMatch =
          Boolean(requestedProjectLocalId) &&
          (projCfg.id === requestedProjectLocalId ||
            projCfg.id.endsWith(`:${requestedProjectLocalId}`));
        if (!exactProjMatch && path.resolve(resolvedWt) !== path.resolve(resolvedRoot)) {
          return {
            cwd: resolvedWt,
            isWorktree: false,
            release: async () => undefined,
          };
        }
      }
    }
    return this.coordinator.acquireWorkspace({
      projectId: projCfg.id,
      rootCwd: projCfg.cwd,
      taskId,
      policy: projCfg.concurrency_policy,
    });
  }

  private async handleTaskFollowup(params: TaskFollowupParams): Promise<TaskFollowupResult> {
    let existing = this.activeSessions.get(params.sessionRefId);

    // Stateless Session Rehydration: survive `dva-node` restarts without breaking ongoing or failed tasks
    if (!existing) {
      const projCfg = this.findProjectConfig(
        params.projectLocalId || '',
        params.projectId || '',
      );
      const requestedKind = params.agentKind || projCfg.default_agent;
      const driver = this.resolveDriver(requestedKind, projCfg.default_agent);
      const workspace = await this.acquireWorkspaceForFollowup(
        projCfg,
        params.taskId,
        params.worktreeCwd,
        params.projectLocalId,
      );
      const baselineHashes = await this.coordinator.captureWorkspaceBaseline(workspace.cwd);

      existing = {
        taskId: params.taskId,
        taskTitle: params.taskTitle || params.prompt.slice(0, 48),
        sessionRefId: params.sessionRefId,
        nativeSessionId: params.nativeSessionId || `native_${crypto.randomUUID().slice(0, 10)}`,
        projectId: params.projectId || `${this.options.config.node.machine_id}:${projCfg.id}`,
        projectConfig: projCfg,
        agentKind: driver.agentKind,
        workspace,
        source: params.source,
        status: 'idle',
        sharedContractMd: params.contractUpdateMd ?? null,
        sharedAgentNotesMd: null,
        baselineHashes,
      };
      this.activeSessions.set(params.sessionRefId, existing);
    } else if (
      existing.status === 'idle' &&
      (!existing.workspace.isWorktree || !fs.existsSync(existing.workspace.cwd))
    ) {
      // Re-acquire primary workspace mutex (or fall back to root workspace after a merged worktree was cleaned up)
      existing.workspace = await this.acquireWorkspaceForFollowup(
        existing.projectConfig,
        existing.taskId,
        existing.workspace.cwd,
      );
    }

    const driver = this.resolveDriver(existing.agentKind, existing.projectConfig.default_agent);
    let targetRuntime = existing;

    if (params.sharedAgentNotesMd !== undefined) {
      existing.sharedAgentNotesMd = existing.projectConfig.sensitive ? null : params.sharedAgentNotesMd;
    }
    if (params.contractUpdateMd) {
      existing.sharedContractMd = params.contractUpdateMd;
      this.coordinator.writeSharedContract(existing.workspace.cwd, params.contractUpdateMd);
    }

    if (params.mode === 'fork') {
      const forkedSessionRefId = `sess_${crypto.randomUUID().slice(0, 12)}`;
      targetRuntime = {
        ...existing,
        sessionRefId: forkedSessionRefId,
        status: 'running',
      };
      this.activeSessions.set(forkedSessionRefId, targetRuntime);
    } else {
      existing.status = 'running';
    }

    const hasEstablishedNativeSession = Boolean(
      targetRuntime.nativeSessionId && !targetRuntime.nativeSessionId.startsWith('native_'),
    );
    const effectiveMode: 'new' | 'resume' | 'steer' | 'fork' = !hasEstablishedNativeSession
      ? 'new'
      : params.mode;

    const cleanOrig = params.originalTaskPrompt?.trim() || '';
    const cleanFollow = params.prompt.trim();
    const followupAttachmentSection = this.materializeTaskAttachments(
      params.taskId,
      params.attachments,
    );
    const basePrompt =
      cleanOrig && cleanOrig !== cleanFollow
        ? `原始任务目标：\n${cleanOrig}\n\n最新要求：\n${cleanFollow}`
        : cleanFollow || cleanOrig;
    const effectivePrompt = followupAttachmentSection
      ? `${basePrompt}\n\n${followupAttachmentSection}`
      : basePrompt;

    const projectMemoryMd = this.handoffBridge.readProjectMemory(targetRuntime.projectConfig.cwd);
    const handoff =
      effectiveMode === 'new'
        ? this.handoffBridge.readHandoff(targetRuntime.projectConfig.cwd)
        : null;

    void this.executeAgentTurn(driver, targetRuntime, {
      prompt: effectivePrompt,
      handoffMd: handoff?.markdown ?? null,
      projectMemoryMd,
      sharedAgentNotesMd: targetRuntime.sharedAgentNotesMd,
      sharedContractMd: targetRuntime.sharedContractMd,
      mode: effectiveMode,
    });

    return {
      accepted: true,
      sessionRefId: targetRuntime.sessionRefId,
      nativeSessionId: targetRuntime.nativeSessionId,
      worktreeCwd: targetRuntime.workspace.cwd,
    };
  }

  private materializeTaskAttachments(
    taskId: string,
    attachments?: TaskDispatchParams['attachments'],
  ): string {
    if (!attachments || attachments.length === 0) return '';
    const dir = path.join(os.tmpdir(), 'dva-task-attachments', taskId.replace(/[^a-zA-Z0-9_-]/g, '_'));
    fs.mkdirSync(dir, { recursive: true });
    const lines: string[] = [];
    const omitted: string[] = [];
    for (let i = 0; i < attachments.length; i++) {
      const att = attachments[i]!;
      const safeName = path
        .basename(att.fileName || `image-${i + 1}.png`)
        .replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, '_');
      if (!att.dataBase64) {
        omitted.push(`- ${safeName} (${att.mimeType}, ${(att.sizeBytes / (1024 * 1024)).toFixed(2)} MB, 未内联传输)`);
        continue;
      }
      const targetPath = path.join(dir, `${i + 1}-${safeName}`);
      try {
        fs.writeFileSync(targetPath, Buffer.from(att.dataBase64, 'base64'));
        lines.push(`- ${safeName} (${att.mimeType}): ${targetPath}`);
      } catch {
        // ignore unwritable temp image
      }
    }
    if (lines.length === 0 && omitted.length === 0) return '';
    const sections: string[] = [];
    if (lines.length > 0) {
      sections.push(`请直接读取查看以下本地图片路径以理解 UI/报错截图细节：\n${lines.join('\n')}`);
    }
    if (omitted.length > 0) {
      sections.push(`以下图片因体积超出单次内联上限而保留在 Hub（共 ${omitted.length} 张）：\n${omitted.join('\n')}`);
    }
    return `## 用户附带参考图片（共 ${attachments.length} 张）\n${sections.join('\n\n')}`;
  }

  private findBaselineForTask(taskId: string): Map<string, string> | undefined {
    for (const sess of this.activeSessions.values()) {
      if (sess.taskId === taskId && sess.baselineHashes) {
        return sess.baselineHashes;
      }
    }
    return undefined;
  }

  private async handleWorktreeDiff(params: WorktreeDiffParams): Promise<WorktreeDiffResult> {
    const proj = this.findProjectConfig(params.projectLocalId, params.projectLocalId);
    const baseline = this.findBaselineForTask(params.taskId);
    const collabCwds = this.collaborativeWorktrees.get(params.taskId);
    const complianceActive = this.isComplianceEnabled() || Boolean(proj.sensitive);

    if (collabCwds && collabCwds.length > 0) {
      const activeCwds = collabCwds.filter((c) => fs.existsSync(c));
      if (activeCwds.length > 0) {
        if (complianceActive) {
          const stats = await Promise.all(
            activeCwds.map((cwd) =>
              this.coordinator.collectGitDiffStat(cwd, baseline, { metadataOnly: true }),
            ),
          );
          const merged = this.mergeDiffStats(stats);
          return {
            unifiedDiff: '',
            diffStat: stripDiffStatPayloads(merged),
            isWorktree: true,
            branchName: null,
            complianceRedacted: true,
          };
        }
        const diffs = await Promise.all(
          activeCwds.map((cwd) => this.coordinator.getUnifiedDiff(proj.cwd, cwd, baseline)),
        );
        return {
          unifiedDiff: diffs.map((d) => d.unifiedDiff).filter(Boolean).join('\n'),
          diffStat: this.mergeDiffStats(diffs.map((d) => d.diffStat)),
          isWorktree: diffs.some((d) => d.isWorktree),
          branchName: diffs.map((d) => d.branchName).filter(Boolean).join(', ') || null,
        };
      }
    }

    if (complianceActive) {
      const targetCwd = params.worktreeCwd ? expandHomePath(params.worktreeCwd) : expandHomePath(proj.cwd);
      const isWorktree =
        path.resolve(targetCwd) !== path.resolve(expandHomePath(proj.cwd)) &&
        this.coordinator.isManagedWorktree(targetCwd);
      const stat = await this.coordinator.collectGitDiffStat(targetCwd, baseline, {
        metadataOnly: true,
      });
      return {
        unifiedDiff: '',
        diffStat: stripDiffStatPayloads(stat),
        isWorktree,
        branchName: null,
        complianceRedacted: true,
      };
    }
    return this.coordinator.getUnifiedDiff(proj.cwd, params.worktreeCwd, baseline);
  }

  private async handleWorktreeMerge(params: WorktreeMergeParams): Promise<WorktreeMergeResult> {
    const proj = this.findProjectConfig(params.projectLocalId, params.projectLocalId);
    const collabCwds = this.collaborativeWorktrees.get(params.taskId);
    if (collabCwds && collabCwds.length > 0) {
      const activeCwds = collabCwds.filter((c) => fs.existsSync(c));
      if (activeCwds.length > 0) {
        const messages: string[] = [];
        for (const wtCwd of activeCwds) {
          const res = await this.coordinator.mergeWorktreeIntoRoot(
            proj.cwd,
            wtCwd,
            params.taskId,
            params.cleanupWorktree ?? true,
          );
          messages.push(res.message);
          if (!res.merged) {
            return { merged: false, message: messages.join('；') };
          }
        }
        if (params.cleanupWorktree ?? true) {
          this.collaborativeWorktrees.delete(params.taskId);
        }
        return {
          merged: true,
          message: `已成功合并本机 ${activeCwds.length} 个协同 Worktree 分支回主分支。`,
        };
      }
    }
    return this.coordinator.mergeWorktreeIntoRoot(
      proj.cwd,
      params.worktreeCwd,
      params.taskId,
      params.cleanupWorktree ?? true,
    );
  }

  private async handleWorktreeRework(params: WorktreeReworkParams): Promise<TaskFollowupResult> {
    const proj = this.findProjectConfig(params.projectLocalId, params.projectLocalId);
    if (params.lessons && params.lessons.length > 0) {
      this.handoffBridge.appendProjectMemoryLessons(proj.cwd, params.lessons, params.taskId);
    }
    return this.handleTaskFollowup({
      taskId: params.taskId,
      sessionRefId: params.sessionRefId,
      projectLocalId: params.projectLocalId,
      prompt: params.prompt,
      mode: 'resume',
      source: 'web',
    });
  }

  private async handleNodeBench(params: NodeBenchParams): Promise<NodeBenchResult> {
    const startMs = Date.now();
    const defaultAgent = this.options.config.projects[0]?.default_agent || 'codex';
    const driver = this.resolveDriver(params.agentKind || defaultAgent, defaultAgent);
    const health = await driver.doctor();

    if (!health.healthy) {
      return {
        ok: false,
        machineId: this.options.config.node.machine_id,
        displayName: this.options.config.node.display_name,
        agentKind: driver.agentKind,
        driverVersion: health.version,
        driverDetail: health.detail,
        scratchVerified: false,
        latencyMs: Date.now() - startMs,
        error: health.detail,
      };
    }

    if (!params.runScratchTurn) {
      return {
        ok: true,
        machineId: this.options.config.node.machine_id,
        displayName: this.options.config.node.display_name,
        agentKind: driver.agentKind,
        driverVersion: health.version,
        driverDetail: health.detail,
        scratchVerified: false,
        latencyMs: Date.now() - startMs,
      };
    }

    const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-bench-scratch-'));
    const createdEphemeralSessions: Array<{ driver: AgentDriver; nativeSessionId: string }> = [];
    try {
      const marker = `BENCH_OK_${crypto.randomUUID().slice(0, 8)}`;
      const runScratchWith = async (drv: AgentDriver) => {
        const turnRes = await runAgentTurn(drv, {
          taskId: `bench_${Date.now()}`,
          sessionRefId: `bench_sess_${crypto.randomUUID().slice(0, 8)}`,
          cwd: scratchDir,
          prompt: `在当前目录下直接新建文件 bench-probe.txt，内容仅写一行 ${marker}，完成后只回复 OK`,
          source: 'cli',
          readOnly: false,
          mode: 'new',
          callbacks: {
            onNativePlanUpdated: () => undefined,
            onToolActivity: () => undefined,
            onStreamChunk: () => undefined,
            onRequestInteraction: async () => ({ action: 'allow' }),
          },
        });
        if (turnRes.nativeSessionId) {
          createdEphemeralSessions.push({
            driver: drv,
            nativeSessionId: turnRes.nativeSessionId,
          });
        }
        return turnRes;
      };

      let activeDriver = driver;
      let activeHealth = health;
      let res = await runScratchWith(activeDriver);
      if (
        res.status === 'failed' &&
        !params.agentKind &&
        isQuotaExhaustedError(`${res.errorMessage ?? ''} ${res.finalSummaryMd}`)
      ) {
        const peer = await this.findHealthyPeerFailoverDriver(activeDriver.agentKind);
        if (peer) {
          activeDriver = peer;
          activeHealth = await peer.doctor();
          res = await runScratchWith(peer);
        }
      }

      const probePath = path.join(scratchDir, 'bench-probe.txt');
      const written = fs.existsSync(probePath)
        ? fs.readFileSync(probePath, 'utf8').trim()
        : '';
      const scratchVerified = res.status === 'done' && written.includes(marker);
      return {
        ok: scratchVerified,
        machineId: this.options.config.node.machine_id,
        displayName: this.options.config.node.display_name,
        agentKind: activeDriver.agentKind,
        driverVersion: activeHealth.version,
        driverDetail: activeHealth.detail,
        scratchVerified,
        latencyMs: Date.now() - startMs,
        error: scratchVerified
          ? undefined
          : res.errorMessage || `Scratch verification failed (status=${res.status}, content='${written.slice(0, 40)}')`,
      };
    } catch (err) {
      return {
        ok: false,
        machineId: this.options.config.node.machine_id,
        displayName: this.options.config.node.display_name,
        agentKind: driver.agentKind,
        driverVersion: health.version,
        driverDetail: health.detail,
        scratchVerified: false,
        latencyMs: Date.now() - startMs,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      for (const entry of createdEphemeralSessions) {
        await entry.driver.deleteSession?.(entry.nativeSessionId).catch(() => false);
      }
      fs.rmSync(scratchDir, { recursive: true, force: true });
    }
  }

  private async handleBrainInfer(params: BrainInferParams): Promise<BrainInferResult> {
    const createdEphemeralSessions: Array<{ driver: AgentDriver; nativeSessionId: string }> = [];
    const runInferOn = async (drv: AgentDriver, modelOverride?: string) => {
      const turnRes = await runAgentTurn(drv, {
        taskId: `brain_infer_${Date.now()}`,
        sessionRefId: `brain_sess_${crypto.randomUUID().slice(0, 8)}`,
        cwd: os.tmpdir(),
        prompt: `${params.systemPrompt}\n\n${params.userPrompt}`,
        model: modelOverride,
        source: 'web',
        readOnly: true,
        mode: 'new',
        callbacks: {
          onNativePlanUpdated: () => undefined,
          onToolActivity: () => undefined,
          onStreamChunk: () => undefined,
          onRequestInteraction: async () => ({ action: 'deny', comment: 'Read-only brain infer' }),
        },
      });
      if (turnRes.nativeSessionId) {
        createdEphemeralSessions.push({
          driver: drv,
          nativeSessionId: turnRes.nativeSessionId,
        });
      }
      return turnRes;
    };

    try {
      const driver = this.resolveDriver(params.agentKind, params.agentKind);
      let usedDriver = driver;
      let res = await runInferOn(driver, params.model);
      if (
        res.status !== 'done' &&
        isQuotaExhaustedError(`${res.errorMessage ?? ''} ${res.finalSummaryMd}`)
      ) {
        const peer = await this.findHealthyPeerFailoverDriver(driver.agentKind);
        if (peer) {
          usedDriver = peer;
          res = await runInferOn(peer, undefined);
        }
      }
      if (res.status !== 'done') {
        throw new Error(res.errorMessage || res.finalSummaryMd || 'Brain infer failed');
      }
      return { text: res.finalSummaryMd, usedAgentKind: usedDriver.agentKind };
    } finally {
      for (const entry of createdEphemeralSessions) {
        await entry.driver.deleteSession?.(entry.nativeSessionId).catch(() => false);
      }
    }
  }

  private async healthyPeers(exclude: AgentKind): Promise<AgentKind[]> {
    const peers = [...this.drivers.values()].filter((d) => d.agentKind !== exclude);
    const reports = await Promise.all(peers.map((d) => d.doctor().catch(() => ({ healthy: false }))));
    return peers.filter((_, i) => reports[i]?.healthy).map((d) => d.agentKind);
  }

  private async findHealthyPeerFailoverDriver(excludedKind: string): Promise<AgentDriver | null> {
    const preferredOrder = ['antigravity', 'claude', 'codex'];
    for (const kind of preferredOrder) {
      if (kind === excludedKind) continue;
      const drv = this.drivers.get(kind);
      if (!drv) continue;
      const h = await drv.doctor().catch(() => ({ healthy: false }));
      if (h.healthy) return drv;
    }
    return null;
  }

  private async handleTaskInterrupt(params: TaskInterruptParams): Promise<TaskInterruptResult> {
    const targets = [
      this.activeSessions.get(params.sessionRefId),
      this.activeSessions.get(`${params.sessionRefId}_a`),
      this.activeSessions.get(`${params.sessionRefId}_b`),
    ].filter((r): r is ActiveSessionRuntime => Boolean(r));
    if (targets.length === 0) return { interrupted: false };

    let anyOk = false;
    for (const runtime of targets) {
      this.policyEngine.cancelSessionInteractions(runtime.sessionRefId);
      const driver =
        this.drivers.get(runtime.agentKind) ?? this.externalHost.getDriver(runtime.agentKind);
      const ok = driver
        ? await driver.interrupt(runtime.sessionRefId, runtime.nativeSessionId)
        : false;
      if (ok) anyOk = true;
      runtime.status = 'idle';
      this.powerKeeper.release(runtime.taskId);
      await runtime.workspace.release();
    }
    return { interrupted: anyOk };
  }

  private async handleInteractionResolve(
    params: InteractionResolveParams,
  ): Promise<{ resumed: boolean }> {
    const runtime = this.activeSessions.get(params.sessionRefId);
    if (runtime) {
      runtime.status = 'running';
      // Negative-feedback auto-learning: persist user rejection reason into `<repo>/.dva/memory.md`
      if (params.decision.action === 'deny' && params.decision.comment) {
        this.handoffBridge.appendProjectMemoryLessons(
          runtime.projectConfig.cwd,
          [`审批驳回经验：${params.decision.comment}`],
          runtime.taskId,
        );
      }
    }
    const resumed = this.policyEngine.resolveInteraction(params.interactionId, params.decision);
    return { resumed };
  }

  // ==========================================================================
  // Agent Turn Execution Pipeline (+ Pluggable Network RescueHook)
  // ==========================================================================

  private async executeAgentTurn(
    driver: AgentDriver,
    runtime: ActiveSessionRuntime,
    turnOpts: {
      prompt: string;
      handoffMd: string | null;
      projectMemoryMd: string | null;
      sharedAgentNotesMd: string | null;
      sharedContractMd: string | null;
      readOnly?: boolean;
      mode: 'new' | 'resume' | 'steer' | 'fork';
    },
  ): Promise<void> {
    this.powerKeeper.acquire(runtime.taskId);
    let proposedContractChange: { proposedByAgent: AgentKind; summary: string; updatedContractMd: string } | null =
      null;

    const callbacks = {
      onNativePlanUpdated: (steps: Parameters<typeof this.milestoneNormalizer.reportNativePlan>[2], explanation?: string) => {
        this.milestoneNormalizer.reportNativePlan(
          runtime.taskId,
          runtime.sessionRefId,
          steps,
          explanation,
        );
      },
      onProgressReport: (conclusion: string) => {
        if (this.isComplianceEnabled() || runtime.projectConfig.sensitive) return;
        this.sendNotificationToHub('event.milestone', {
          taskId: runtime.taskId, sessionRefId: runtime.sessionRefId,
          phase: 'activity', summaryText: `[${runtime.agentKind}] 关键结论 · ${conclusion}`, timestamp: Date.now(),
        });
      },
      onToolActivity: (summary: string) => {
        this.milestoneNormalizer.recordToolActivity(runtime.taskId, runtime.sessionRefId, summary);
      },
      onStreamChunk: (stream: StreamChannelKind, chunk: string) => {
        this.policyEngine.detectAndForwardOAuthUrl({
          taskId: runtime.taskId,
          sessionRefId: runtime.sessionRefId,
          provider: runtime.agentKind,
          outputChunk: chunk,
        });
        if (this.isComplianceEnabled() || runtime.projectConfig.sensitive) {
          if (stream !== 'thinking') return;
          const safeThinking = sanitizeThinkingChunkForCompliance(chunk);
          if (!safeThinking) return;
          this.sendNotificationToHub('stream.chunk', {
            sessionRefId: runtime.sessionRefId,
            taskId: runtime.taskId,
            stream: 'thinking',
            chunk: safeThinking,
            timestamp: Date.now(),
          });
          return;
        }
        this.sendNotificationToHub('stream.chunk', {
          sessionRefId: runtime.sessionRefId,
          taskId: runtime.taskId,
          stream,
          chunk,
          timestamp: Date.now(),
        });
      },
      onRequestInteraction: async (req: Parameters<typeof this.policyEngine.handleDriverInteraction>[0]['request']) => {
        const decision = await this.policyEngine.handleDriverInteraction({
          taskId: runtime.taskId,
          sessionRefId: runtime.sessionRefId,
          source: runtime.source,
          policy: runtime.projectConfig.hitl_policy,
          request: req,
        });
        runtime.status = 'running';
        return decision;
      },
      onContractChangeProposal: (proposal: NonNullable<typeof proposedContractChange>) => {
        proposedContractChange = proposal;
      },
    };

    const complianceActive = this.isComplianceEnabled() || Boolean(runtime.projectConfig.sensitive);
    const complianceSuffix = complianceActive
      ? '\n\n【数据合规要求：当前设备已开启严格数据合规模式，最终回复仅汇报修改结论、影响范围与验证结果，严禁大段粘贴源代码文件原文】'
      : '';

    const runDriverOnce = (targetDriver: AgentDriver, customPrompt?: string, retryRoute?: string) =>
      runAgentTurn(targetDriver, {
        retryRoute,
        taskId: runtime.taskId,
        sessionRefId: runtime.sessionRefId,
        nativeSessionId: turnOpts.mode === 'new' ? undefined : runtime.nativeSessionId,
        cwd: runtime.workspace.cwd,
        prompt: `${customPrompt ?? turnOpts.prompt}${complianceSuffix}`,
        handoffMd: turnOpts.handoffMd,
        projectMemoryMd: turnOpts.projectMemoryMd,
        sharedAgentNotesMd: turnOpts.sharedAgentNotesMd,
        sharedContractMd: turnOpts.sharedContractMd,
        source: runtime.source,
        readOnly: turnOpts.readOnly,
        mode: turnOpts.mode,
        callbacks,
      });

    try {
      let turnResult: DriverTurnResult;
      try {
        turnResult = await runDriverOnce(driver);
        if (
          turnResult.status === 'failed' &&
          isQuotaExhaustedError(`${turnResult.errorMessage ?? ''} ${turnResult.finalSummaryMd}`)
        ) {
          const peerDriver = await this.findHealthyPeerFailoverDriver(driver.agentKind);
          if (peerDriver) {
            this.sendNotificationToHub('event.milestone', {
              taskId: runtime.taskId,
              sessionRefId: runtime.sessionRefId,
              phase: 'activity',
              summaryText: `${driver.agentKind} 额度已达上限，已自动切换至本机 ${peerDriver.agentKind} 继续执行`,
              timestamp: Date.now(),
            });
            runtime.agentKind = peerDriver.agentKind;
            runtime.nativeSessionId = '';
            driver = peerDriver;
            turnResult = await runDriverOnce(driver);
          }
        }
        if (
          turnResult.status === 'failed' &&
          isNetworkOrProxyError(`${turnResult.errorMessage ?? ''} ${turnResult.finalSummaryMd}`)
        ) {
          throw new Error(turnResult.errorMessage || turnResult.finalSummaryMd);
        }
      } catch (primaryErr) {
        const errMsg = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
        const rescueDriver = this.findRescueDriver(driver.agentKind);
        if (!rescueDriver || !isNetworkOrProxyError(errMsg)) {
          throw primaryErr;
        }

        // Pluggable RescueHook: ask rescue driver (e.g. Doubao Work via runtime.sock or BuiltinDirectRescueDriver)
        // to repair local proxy/network OR take over task execution directly!
        this.sendNotificationToHub('event.milestone', {
          taskId: runtime.taskId,
          sessionRefId: runtime.sessionRefId,
          phase: 'activity',
          summaryText: `⚠️ 主力工具 ${driver.agentKind} 遇到网络/代理异常（${errMsg.slice(0, 80)}），已转交救急 Agent (${rescueDriver.agentKind}) 诊断网络或代班执行…`,
          timestamp: Date.now(),
        });

        const rescuePrompt = [
          '[DVA_RESCUE_MODE]',
          `主力工具 '${driver.agentKind}' 启动或连接时发生网络异常：${errMsg}`,
          '只读诊断，不得改动本机网络配置。可在首行建议 [NETWORK_REPAIRED] http://127.0.0.1:端口 或 [NETWORK_REPAIRED] DIRECT，仅供目标工具独立重试。',
          '若当前外网环境确实无法恢复，请直接在当前项目工作区代班完成以下原定任务：',
          turnOpts.prompt,
        ].join('\n\n');

        const rescueOutcome = await runDriverOnce(rescueDriver, rescuePrompt);
        if (rescueOutcome.finalSummaryMd.startsWith('[NETWORK_REPAIRED]')) {
          const firstLine = rescueOutcome.finalSummaryMd.split(/\r?\n/)[0]!;
          if (rescueOutcome.status !== 'done' || !driver.supportsIsolatedRetry) {
            throw new Error(`${driver.agentKind} 无法安全应用独立代理重试，已保留原网络配置`);
          }
          const retryRoute = parseRetryRoute(firstLine.slice('[NETWORK_REPAIRED]'.length).trim());

          this.sendNotificationToHub('event.milestone', {
            taskId: runtime.taskId,
            sessionRefId: runtime.sessionRefId,
            phase: 'activity',
            summaryText: `${driver.agentKind} 正在使用独立网络配置重试`,
            timestamp: Date.now(),
          });

          const before = await this.healthyPeers(driver.agentKind);
          if (runtime.status === 'idle') return;
          try {
            turnResult = await runDriverOnce(driver, undefined, retryRoute);
          } finally {
            // The temporary child has exited. No shared state needs restoring.
            const after = await this.healthyPeers(driver.agentKind);
            const degraded = before.filter((kind) => !after.includes(kind));
            if (degraded.length) {
              this.sendNotificationToHub('event.milestone', {
                taskId: runtime.taskId,
                sessionRefId: runtime.sessionRefId,
                phase: 'activity',
                summaryText: `独立重试已结束，以下 Agent 探活异常：${degraded.join('、')}`,
                timestamp: Date.now(),
              });
            }
          }
        } else {
          runtime.agentKind = rescueDriver.agentKind;
          turnResult = {
            ...rescueOutcome,
            finalSummaryMd: `> ⚠️ **网络救急代班说明**：原工具 \`${driver.agentKind}\` 网络连接受阻（${errMsg.slice(0, 90)}），已由本机 \`${rescueDriver.agentKind}\` 接手完成。\n\n${rescueOutcome.finalSummaryMd}`,
          };
        }
      }

      runtime.nativeSessionId = turnResult.nativeSessionId || runtime.nativeSessionId;
      this.milestoneNormalizer.flushSession(runtime.sessionRefId);

      const rawDiffStat =
        turnResult.diffStat ??
        (await this.coordinator.collectGitDiffStat(
          runtime.workspace.cwd,
          runtime.baselineHashes,
          { metadataOnly: complianceActive },
        ));
      const egressDiffStat = complianceActive ? stripDiffStatPayloads(rawDiffStat) : rawDiffStat;

      const handoffMd = await this.handoffBridge.refreshHandoff({
        projectRootCwd: runtime.projectConfig.cwd,
        worktreeCwd: runtime.workspace.cwd,
        agentKind: runtime.agentKind,
        taskId: runtime.taskId,
        taskTitle: runtime.taskTitle,
        finalSummaryMd: turnResult.finalSummaryMd,
        diffStat: rawDiffStat,
      });

      const egressSummaryMd = complianceActive
        ? sanitizeSummaryCodeBlocks(turnResult.finalSummaryMd)
        : turnResult.finalSummaryMd;

      const resultPayload: EventResultParams = {
        taskId: runtime.taskId,
        sessionRefId: runtime.sessionRefId,
        nativeSessionId: runtime.nativeSessionId,
        worktreeCwd: runtime.workspace.cwd,
        status: turnResult.status,
        finalSummaryMd: egressSummaryMd,
        diffStat: egressDiffStat,
        handoffMd: complianceActive ? null : handoffMd,
        contractChangeProposal: complianceActive ? null : proposedContractChange,
        errorMessage: turnResult.errorMessage ?? null,
        timestamp: Date.now(),
      };
      this.pendingResultOutbox.set(runtime.taskId, resultPayload);
      runtime.status = 'idle';
      await this.deliverResultReliably(resultPayload);
    } catch (err) {
      this.milestoneNormalizer.flushSession(runtime.sessionRefId);
      const message = err instanceof Error ? err.message : String(err);
      const errPayload: EventResultParams = {
        taskId: runtime.taskId,
        sessionRefId: runtime.sessionRefId,
        nativeSessionId: runtime.nativeSessionId,
        worktreeCwd: runtime.workspace.cwd,
        status: 'failed',
        finalSummaryMd: `### 执行异常\n\n客户端 Agent (\`${runtime.agentKind}\`) 运行失败：${message}`,
        errorMessage: message,
        timestamp: Date.now(),
      };
      this.pendingResultOutbox.set(runtime.taskId, errPayload);
      runtime.status = 'idle';
      await this.deliverResultReliably(errPayload);
    } finally {
      this.powerKeeper.release(runtime.taskId);
      await runtime.workspace.release();
    }
  }

  private mergeDiffStats(stats: Array<DiffStatSummary | null | undefined>): DiffStatSummary | null {
    const byPath = new Map<string, DiffFileChange>();
    for (const st of stats) {
      if (!st?.files) continue;
      for (const f of st.files) {
        const prev = byPath.get(f.path);
        if (!prev) {
          byPath.set(f.path, { ...f });
        } else {
          byPath.set(f.path, {
            ...f,
            additions: prev.additions + f.additions,
            deletions: prev.deletions + f.deletions,
            unifiedDiff: [prev.unifiedDiff, f.unifiedDiff].filter(Boolean).join('\n') || undefined,
          });
        }
      }
    }
    const files = Array.from(byPath.values());
    if (files.length === 0) return null;
    return {
      filesChanged: files.length,
      insertions: files.reduce((sum, f) => sum + f.additions, 0),
      deletions: files.reduce((sum, f) => sum + f.deletions, 0),
      files,
    };
  }

  private inspectLocalDirectorySummary(rootCwd: string): string[] {
    try {
      const ignored = new Set(['.git', 'node_modules', 'dist', '.dva', '.DS_Store', '.next', 'coverage']);
      return fs
        .readdirSync(rootCwd, { withFileTypes: true })
        .filter((e) => !ignored.has(e.name))
        .slice(0, 24)
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    } catch {
      return [];
    }
  }

  private async pickHealthyCollaborativeDrivers(
    preferred: AgentKind,
    explicitAgent: boolean = false,
  ): Promise<CollaborativeDrivers> {
    const configured = this.getManagerAgent();
    const prioritySeeds: AgentKind[] =
      configured !== 'auto'
        ? [configured, 'claude', 'codex', 'antigravity', 'workbuddy']
        : explicitAgent
          ? [preferred, 'claude', 'codex', 'antigravity', 'workbuddy']
          : ['claude', 'codex', 'antigravity', 'workbuddy', preferred];
    const order = new Set<AgentKind>([...prioritySeeds, ...this.drivers.keys()]);
    const candidates = await Promise.all(
      [...order].map(async (kind) => {
        if (kind === 'doubao-rescue' || kind === 'doubao-work') return null;
        const driver = this.drivers.get(kind) ?? this.externalHost.getDriver(kind);
        if (!driver) return null;
        // Keep selection inside the Hub's 15s dispatch deadline even if a probe hangs.
        let timer: NodeJS.Timeout | undefined;
        try {
          const descriptor = await Promise.race([
            driver.getDescriptor(),
            new Promise<null>((resolve) => {
              timer = setTimeout(() => resolve(null), 8000);
            }),
          ]);
          return descriptor?.enabled && descriptor.healthy ? driver : null;
        } catch {
          return null;
        } finally {
          clearTimeout(timer);
        }
      }),
    );
    const healthy = candidates.filter((d): d is AgentDriver => d !== null);
    const first = healthy[0];
    if (!first) {
      throw new Error('本机没有可用的协同 Manager，请检查 Agent 是否已启用并通过健康检查');
    }
    const manager =
      configured !== 'auto'
        ? healthy.find((d) => d.agentKind === configured) ?? first
        : first;
    const workerA = healthy.find((d) => d.agentKind === preferred) ?? manager;
    return {
      manager,
      workers: [workerA, healthy.find((d) => d !== workerA) ?? workerA],
      healthyKinds: healthy.map((d) => d.agentKind),
    };
  }

  private async runLocalManagerPlanTurn(
    managerDriver: AgentDriver,
    rootCwd: string,
    prompt: string,
    topEntries: string[],
    healthyKinds: AgentKind[],
  ): Promise<{
    sharedContractMd: string;
    subtasks: [
      { title: string; agentKind: AgentKind; prompt: string },
      { title: string; agentKind: AgentKind; prompt: string },
    ];
  } | null> {
    const planPrompt = [
      '你是当前客户端电脑本机的 Client Manager。请在只读模式下根据项目本机目录结构，把需求拆解为 2 个无文件冲突的并行 Git Worktree 子任务，并只输出单行或代码块 JSON：',
      '{"sharedContractMd": string, "subtasks": [{"title": string, "agentKind": string, "prompt": string}, {"title": string, "agentKind": string, "prompt": string}]}',
      `本机项目顶层目录: ${topEntries.join(', ') || '(根目录)'}`,
      `本机健康可用 Worker Agent 列表: ${JSON.stringify(healthyKinds)}（前端/UI 优先 antigravity，架构/重构优先 claude，后端/单测优先 codex 或 workbuddy）`,
      `用户需求:\n${prompt}`,
    ].join('\n');

    const sessId = `mgr_plan_${crypto.randomUUID().slice(0, 8)}`;
    let timer: NodeJS.Timeout | undefined;
    try {
      const turnRes = await Promise.race([
        runAgentTurn(managerDriver, {
          taskId: `plan_${Date.now()}`,
          sessionRefId: sessId,
          cwd: rootCwd,
          prompt: planPrompt,
          source: 'cli',
          readOnly: true,
          mode: 'new',
          callbacks: {
            onNativePlanUpdated: () => undefined,
            onToolActivity: () => undefined,
            onStreamChunk: () => undefined,
            onRequestInteraction: async () => ({ action: 'deny', comment: 'Read-only manager plan' }),
          },
        }),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            void managerDriver.interrupt(sessId, '').catch(() => undefined);
            resolve(null);
          }, 16_000);
        }),
      ]);
      if (!turnRes || turnRes.status !== 'done' || !turnRes.finalSummaryMd) return null;
      const cleaned = turnRes.finalSummaryMd
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/, '')
        .trim();
      const firstBrace = cleaned.indexOf('{');
      const lastBrace = cleaned.lastIndexOf('}');
      if (firstBrace === -1 || lastBrace <= firstBrace) return null;
      const parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1)) as {
        sharedContractMd?: string;
        subtasks?: Array<{ title?: string; agentKind?: string; prompt?: string }>;
      };
      if (!Array.isArray(parsed.subtasks) || parsed.subtasks.length < 2) return null;
      const s0 = parsed.subtasks[0]!;
      const s1 = parsed.subtasks[1]!;
      if (!s0.prompt || !s1.prompt) return null;
      return {
        sharedContractMd: (parsed.sharedContractMd || '').trim(),
        subtasks: [
          {
            title: (s0.title || '模块 A').slice(0, 18),
            agentKind: healthyKinds.includes(s0.agentKind as AgentKind)
              ? (s0.agentKind as AgentKind)
              : healthyKinds[0]!,
            prompt: s0.prompt,
          },
          {
            title: (s1.title || '模块 B').slice(0, 18),
            agentKind: healthyKinds.includes(s1.agentKind as AgentKind)
              ? (s1.agentKind as AgentKind)
              : healthyKinds[1] ?? healthyKinds[0]!,
            prompt: s1.prompt,
          },
        ],
      };
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async executeLocalCollaborativeManager(
    params: TaskDispatchParams,
    projCfg: NodeProjectConfig,
    rootSessionRefId: string,
    rootNativeSessionId: string,
    picked: CollaborativeDrivers,
  ): Promise<void> {
    const rootCwd = expandHomePath(projCfg.cwd);
    const complianceActive = this.isComplianceEnabled() || Boolean(projCfg.sensitive);
    const handoff = this.handoffBridge.readHandoff(projCfg.cwd);
    const projectMemoryMd = this.handoffBridge.readProjectMemory(projCfg.cwd);
    const sharedAgentNotesMd = projCfg.sensitive ? null : params.sharedAgentNotesMd ?? null;

    let wsA: AcquiredWorkspace | null = null;
    let wsB: AcquiredWorkspace | null = null;
    const sessRefA = `${rootSessionRefId}_a`;
    const sessRefB = `${rootSessionRefId}_b`;

    const rootRuntime: ActiveSessionRuntime = {
      taskId: params.taskId,
      taskTitle: params.title,
      sessionRefId: rootSessionRefId,
      nativeSessionId: rootNativeSessionId,
      projectId: params.projectId,
      projectConfig: projCfg,
      agentKind: picked.manager.agentKind,
      workspace: { cwd: rootCwd, isWorktree: false, release: async () => undefined },
      source: params.source,
      status: 'running',
      sharedContractMd: null,
      sharedAgentNotesMd,
    };
    this.activeSessions.set(rootSessionRefId, rootRuntime);

    try {
      const topEntries = this.inspectLocalDirectorySummary(rootCwd);
      const managerDriver = picked.manager;
      let [driverA, driverB] = picked.workers;

      this.sendNotificationToHub('event.milestone', {
        taskId: params.taskId,
        sessionRefId: rootSessionRefId,
        phase: 'plan_updated',
        summaryText: `本机 Manager (${managerDriver.agentKind}) 正在扫描本地代码结构并制定协同契约`,
        checklist: [
          { title: `本机 Manager (${managerDriver.agentKind}) 拆解契约`, status: 'in_progress' },
          { title: 'Worker A · 隔离 Worktree', status: 'pending' },
          { title: 'Worker B · 隔离 Worktree', status: 'pending' },
        ],
        timestamp: Date.now(),
      });

      const managerPlan = await this.runLocalManagerPlanTurn(
        managerDriver,
        rootCwd,
        params.prompt,
        topEntries,
        picked.healthyKinds,
      );

      if (managerPlan) {
        driverA = this.resolveDriver(managerPlan.subtasks[0].agentKind, driverA.agentKind);
        driverB = this.resolveDriver(managerPlan.subtasks[1].agentKind, driverB.agentKind);
      }

      const sameDriver = driverA.agentKind === driverB.agentKind;
      const keyA = sameDriver ? `${driverA.agentKind}-worker-a` : driverA.agentKind;
      const keyB = sameDriver ? `${driverB.agentKind}-worker-b` : driverB.agentKind;
      const labelA = `${keyA} · ${managerPlan?.subtasks[0].title || '核心实现'}`;
      const labelB = `${keyB} · ${managerPlan?.subtasks[1].title || '配套模块与验证'}`;

      const sharedContractMd =
        managerPlan?.sharedContractMd ||
        [
          `# 本机协同共享契约 (${projCfg.name} · Manager: ${managerDriver.agentKind})`,
          `- 协同总目标：${params.prompt}`,
          `- 本机目录结构：${topEntries.length > 0 ? topEntries.join(', ') : '标准项目根目录'}`,
          `- 协同边界（严禁跨边界覆盖对方文件）：`,
          `  1. Worker A (${driverA.agentKind})：负责需求前半部分 / 子任务 1 / 核心实现模块；`,
          `  2. Worker B (${driverB.agentKind})：负责需求后半部分 / 子任务 2 / 配套模块与验证。`,
        ].join('\n');

      this.sendNotificationToHub('event.milestone', {
        taskId: params.taskId,
        sessionRefId: rootSessionRefId,
        phase: 'plan_updated',
        summaryText: `本机 Manager (${managerDriver.agentKind}) 已立约并拉起双 Worktree 并行（${keyA} + ${keyB}）`,
        checklist: [
          { title: `本机 Manager (${managerDriver.agentKind}) 拆解契约`, status: 'done' },
          { title: labelA, status: 'in_progress' },
          { title: labelB, status: 'in_progress' },
        ],
        timestamp: Date.now(),
      });

      wsA = await this.coordinator.acquireWorkspace({
        projectId: projCfg.id,
        rootCwd: projCfg.cwd,
        taskId: `${params.taskId}_a`,
        policy: 'auto-worktree',
        forceWorktree: true,
        sharedContractMd,
      });
      wsB = await this.coordinator.acquireWorkspace({
        projectId: projCfg.id,
        rootCwd: projCfg.cwd,
        taskId: `${params.taskId}_b`,
        policy: 'auto-worktree',
        forceWorktree: true,
        sharedContractMd,
      });

      const worktreeList = Array.from(
        new Set([wsA, wsB].filter((w) => w.isWorktree).map((w) => w.cwd)),
      );
      if (worktreeList.length > 0) {
        this.collaborativeWorktrees.set(params.taskId, worktreeList);
      }

      const baselineA = await this.coordinator.captureWorkspaceBaseline(wsA.cwd);
      const baselineB = await this.coordinator.captureWorkspaceBaseline(wsB.cwd);
      rootRuntime.baselineHashes = baselineA;
      rootRuntime.sharedContractMd = sharedContractMd;
      if (wsA.isWorktree) {
        rootRuntime.workspace = { cwd: wsA.cwd, isWorktree: true, release: async () => undefined };
      }

      const complianceSuffix = complianceActive
        ? '\n\n【数据合规要求：当前设备已开启严格数据合规模式，最终回复仅汇报修改结论、影响范围与验证结果，严禁大段粘贴源代码文件原文】'
        : '';

      const runWorker = async (
        workerLabel: string,
        workerRoleInstruction: string,
        drv: AgentDriver,
        sessRef: string,
        ws: AcquiredWorkspace,
        baseline: Map<string, string>,
      ): Promise<{
        result: DriverTurnResult;
        diffStat: DiffStatSummary | null;
        agentKind: AgentKind;
      }> => {
        const workerRuntime: ActiveSessionRuntime = {
          taskId: params.taskId,
          taskTitle: `${params.title} (${workerLabel})`,
          sessionRefId: sessRef,
          nativeSessionId: `native_${crypto.randomUUID().slice(0, 8)}`,
          projectId: params.projectId,
          projectConfig: projCfg,
          agentKind: drv.agentKind,
          workspace: ws,
          source: params.source,
          status: 'running',
          sharedContractMd,
          sharedAgentNotesMd,
          baselineHashes: baseline,
        };
        this.activeSessions.set(sessRef, workerRuntime);

        const workerPrompt = [
          `你正在参与客户端本机多 Agent 隔离 Worktree 协同任务。`,
          workerRoleInstruction,
          `完整用户需求：\n${params.prompt}${complianceSuffix}`,
        ].join('\n\n');

        const turnRes = await runAgentTurn(drv, {
          taskId: params.taskId,
          sessionRefId: rootSessionRefId,
          cwd: ws.cwd,
          prompt: workerPrompt,
          handoffMd: handoff?.markdown ?? null,
          projectMemoryMd,
          sharedAgentNotesMd,
          sharedContractMd,
          source: params.source,
          readOnly: false,
          mode: 'new',
          callbacks: {
            onNativePlanUpdated: (steps) => {
              const workerKey = workerLabel === labelA ? keyA : keyB;
              if (complianceActive || projCfg.sensitive) {
                const active = steps.find((step) => step.status === 'in_progress');
                if (active?.title) {
                  this.milestoneNormalizer.recordToolActivity(
                    params.taskId, rootSessionRefId, `[${workerKey}] 进度: ${active.title}`,
                  );
                }
                return;
              }
              this.milestoneNormalizer.reportNativePlan(
                params.taskId,
                rootSessionRefId,
                steps,
                `[${workerKey}] 步骤计划已更新`,
              );
            },
            onProgressReport: (conclusion) => {
              if (complianceActive) return;
              this.sendNotificationToHub('event.milestone', {
                taskId: params.taskId, sessionRefId: rootSessionRefId, phase: 'activity',
                summaryText: `[${workerLabel === labelA ? keyA : keyB}] 关键结论 · ${conclusion}`, timestamp: Date.now(),
              });
            },
            onToolActivity: (summary: string) => {
              this.milestoneNormalizer.recordToolActivity(
                params.taskId,
                rootSessionRefId,
                `[${workerLabel === labelA ? keyA : keyB}] ${summary}`,
              );
            },
            onStreamChunk: (stream: StreamChannelKind, chunk: string) => {
              this.policyEngine.detectAndForwardOAuthUrl({
                taskId: params.taskId,
                sessionRefId: rootSessionRefId,
                provider: drv.agentKind,
                outputChunk: chunk,
              });
              if (complianceActive) {
                if (stream !== 'thinking') return;
                const safeThinking = sanitizeThinkingChunkForCompliance(chunk);
                if (!safeThinking) return;
                this.sendNotificationToHub('stream.chunk', {
                  sessionRefId: rootSessionRefId,
                  taskId: params.taskId,
                  stream: 'thinking',
                  chunk: safeThinking,
                  timestamp: Date.now(),
                });
                return;
              }
              this.sendNotificationToHub('stream.chunk', {
                sessionRefId: rootSessionRefId,
                taskId: params.taskId,
                stream,
                chunk,
                timestamp: Date.now(),
              });
            },
            onRequestInteraction: async (req) => {
              return this.policyEngine.handleDriverInteraction({
                taskId: params.taskId,
                sessionRefId: rootSessionRefId,
                source: params.source,
                policy: projCfg.hitl_policy,
                request: req,
              });
            },
          },
        });

        workerRuntime.status = 'idle';
        workerRuntime.nativeSessionId = turnRes.nativeSessionId || workerRuntime.nativeSessionId;
        const rawStat =
          turnRes.diffStat ??
          (await this.coordinator.collectGitDiffStat(ws.cwd, baseline, {
            metadataOnly: complianceActive,
          }));
        return {
          result: turnRes,
          diffStat: rawStat,
          agentKind: drv.agentKind,
        };
      };

      const workerStates: Record<string, 'done' | 'failed' | 'in_progress'> = {
        [labelA]: 'in_progress',
        [labelB]: 'in_progress',
      };
      const emitChecklistProgress = (label: string, succeeded: boolean) => {
        workerStates[label] = succeeded ? 'done' : 'failed';
        const summaryText = `${label} ${succeeded ? '已执行完毕' : '执行中断'}`;
        this.sendNotificationToHub('event.milestone', {
          taskId: params.taskId,
          sessionRefId: rootSessionRefId,
          phase: 'plan_updated',
          summaryText,
          checklist: [
            { title: `本机 Manager (${managerDriver.agentKind}) 拆解契约`, status: 'done' },
            { title: labelA, status: workerStates[labelA]! },
            { title: labelB, status: workerStates[labelB]! },
          ],
          timestamp: Date.now(),
        });
      };

      const rolePromptA = managerPlan
        ? `你的身份是 **${labelA}**：请严格按以下本机 Manager 分配的子任务执行（避免修改其他子任务负责的文件）：\n${managerPlan.subtasks[0].prompt}`
        : `你的身份是 **Worker A (${driverA.agentKind})**：请严格聚焦完成本次需求的第一部分（或子任务 1 / 主模块），将改动保存在当前隔离 Worktree 中，不要重复编写 Worker B 负责的第二部分文件。`;
      const rolePromptB = managerPlan
        ? `你的身份是 **${labelB}**：请严格按以下本机 Manager 分配的子任务执行（避免修改其他子任务负责的文件）：\n${managerPlan.subtasks[1].prompt}`
        : `你的身份是 **Worker B (${driverB.agentKind})**：请严格聚焦完成本次需求的第二部分（或子任务 2 / 配套模块与验证），将改动保存在当前隔离 Worktree 中，不要重复编写 Worker A 负责的第一部分文件。`;

      const [outA, outB] = await Promise.all([
        runWorker(
          labelA,
          rolePromptA,
          driverA,
          sessRefA,
          wsA,
          baselineA,
        ).then((res) => {
          emitChecklistProgress(labelA, res.result.status === 'done');
          return res;
        }),
        runWorker(
          labelB,
          rolePromptB,
          driverB,
          sessRefB,
          wsB,
          baselineB,
        ).then((res) => {
          emitChecklistProgress(labelB, res.result.status === 'done');
          return res;
        }),
      ]);

      this.milestoneNormalizer.flushSession(rootSessionRefId);
      if (outA.result.nativeSessionId) {
        rootRuntime.nativeSessionId = outA.result.nativeSessionId;
        rootRuntime.agentKind = outA.agentKind;
      }

      const combinedRawStat = this.mergeDiffStats([outA.diffStat, outB.diffStat]);
      const egressDiffStat = complianceActive
        ? stripDiffStatPayloads(combinedRawStat)
        : combinedRawStat;

      const allSucceeded = outA.result.status === 'done' && outB.result.status === 'done';
      const rawCombinedSummary = [
        `### ${allSucceeded ? '协同结果' : '协同中断'} · Manager: ${managerDriver.agentKind}`,
        `#### 1. ${labelA}`,
        outA.result.finalSummaryMd.trim() || outA.result.errorMessage || (outA.result.status === 'done' ? '已完成' : '执行中断'),
        `#### 2. ${labelB}`,
        outB.result.finalSummaryMd.trim() || outB.result.errorMessage || (outB.result.status === 'done' ? '已完成' : '执行中断'),
      ].join('\n\n');

      const egressSummaryMd = complianceActive
        ? sanitizeSummaryCodeBlocks(rawCombinedSummary)
        : rawCombinedSummary;

      await this.handoffBridge.refreshHandoff({
        projectRootCwd: projCfg.cwd,
        worktreeCwd: wsA.cwd,
        agentKind: outA.agentKind,
        taskId: params.taskId,
        taskTitle: params.title,
        finalSummaryMd: rawCombinedSummary,
        diffStat: combinedRawStat,
      });

      const collabResultPayload: EventResultParams = {
        taskId: params.taskId,
        sessionRefId: rootSessionRefId,
        nativeSessionId: rootRuntime.nativeSessionId,
        worktreeCwd: wsA.cwd,
        status: allSucceeded ? 'done' : 'failed',
        finalSummaryMd: egressSummaryMd,
        diffStat: egressDiffStat,
        handoffMd: null,
        contractChangeProposal: null,
        errorMessage: allSucceeded
          ? null
          : [outA.result.errorMessage, outB.result.errorMessage].filter(Boolean).join('；') ||
            '部分本机协同子工作区执行失败',
        timestamp: Date.now(),
      };
      this.pendingResultOutbox.set(params.taskId, collabResultPayload);
      rootRuntime.status = 'idle';
      await this.deliverResultReliably(collabResultPayload);
    } catch (err) {
      this.milestoneNormalizer.flushSession(rootSessionRefId);
      const message = err instanceof Error ? err.message : String(err);
      const collabErrPayload: EventResultParams = {
        taskId: params.taskId,
        sessionRefId: rootSessionRefId,
        nativeSessionId: rootNativeSessionId,
        worktreeCwd: rootCwd,
        status: 'failed',
        finalSummaryMd: `### 本机协同管理异常\n\n${message}`,
        errorMessage: message,
        timestamp: Date.now(),
      };
      this.pendingResultOutbox.set(params.taskId, collabErrPayload);
      rootRuntime.status = 'idle';
      await this.deliverResultReliably(collabErrPayload);
    } finally {
      this.activeSessions.delete(sessRefA);
      this.activeSessions.delete(sessRefB);
      this.powerKeeper.release(params.taskId);
      await wsA?.release();
      await wsB?.release();
    }
  }

  private findRescueDriver(failedPrimaryKind: AgentKind): AgentDriver | null {
    // 1. Prefer an external `doubao-work` runtime connected over ~/.dva/runtime.sock if online
    const extDoubao = this.externalHost.getDriver('doubao-work');
    if (extDoubao && extDoubao.agentKind !== failedPrimaryKind) {
      return extDoubao;
    }

    // 2. Configured `node.rescue_agent` (default: 'doubao-rescue')
    const configuredRescue = this.options.config.node.rescue_agent;
    if (configuredRescue && configuredRescue !== failedPrimaryKind) {
      const drv = this.drivers.get(configuredRescue) ?? this.externalHost.getDriver(configuredRescue);
      if (drv) return drv;
    }

    return null;
  }

  private findProjectConfig(localId: string, fullId: string): NodeProjectConfig {
    const found =
      this.options.config.projects.find((p) => p.id === localId || p.id === fullId) ??
      this.options.config.projects[0];
    if (!found) {
      throw new Error(`No projects configured on node ${this.options.config.node.machine_id}`);
    }
    return found;
  }

  private resolveDriver(requested: AgentKind, fallback: AgentKind): AgentDriver {
    const direct = this.drivers.get(requested) ?? this.externalHost.getDriver(requested);
    if (direct) return direct;
    const fb = this.drivers.get(fallback) ?? this.externalHost.getDriver(fallback);
    if (fb) return fb;
    const first = this.drivers.values().next().value as AgentDriver | undefined;
    if (first) return first;
    throw new Error(`Requested driver '${requested}' is not enabled on this node`);
  }

  private sendNotificationToHub(method: string, params: unknown): void {
    this.sendRaw(createRpcNotification(method, params));
  }

  private sendRequestToHub<TResult>(
    method: string,
    params: unknown,
    timeoutMs: number = 10_000,
  ): Promise<TResult> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('Hub WSS socket is not connected'));
    }
    const id = `node_${crypto.randomUUID().slice(0, 12)}`;
    return new Promise<TResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingHubRequests.delete(id);
        reject(new Error(`Node->Hub RPC ${method} timed out`));
      }, timeoutMs);
      this.pendingHubRequests.set(id, {
        resolve: (v) => resolve(v as TResult),
        reject,
        timer,
      });
      this.sendRaw(createRpcRequest(id, method, params));
    });
  }

  private sendRaw(payload: unknown): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }
}
