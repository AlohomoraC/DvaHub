import crypto from 'node:crypto';
import type { WebSocket } from 'ws';
import {
  createRpcError,
  createRpcRequest,
  createRpcResponse,
  isRpcNotification,
  isRpcRequest,
  isRpcResponse,
  sanitizeInteractionPayloadForCompliance,
  sanitizeSummaryCodeBlocks,
  sanitizeThinkingChunkForCompliance,
  stripDiffStatPayloads,
  type EventInteractionParams,
  type EventMilestoneParams,
  type EventResultParams,
  type HubBroadcastEvent,
  type HubToNodeMethod,
  type JsonRpcMessage,
  type NodeHelloParams,
  type NodeHelloResult,
  type StreamChunkParams,
} from '@dva/protocol';
import type { HubDatabase } from './db.js';

interface ConnectedNode {
  machineId: string;
  ws: WebSocket;
  isAlive: boolean;
  pendingRequests: Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >;
}

export interface NodeEventHandlers {
  onNodeOnline: (machineId: string) => Promise<number>;
  onMilestone: (machineId: string, params: EventMilestoneParams) => Promise<void>;
  onInteraction: (machineId: string, params: EventInteractionParams) => Promise<void>;
  onResult: (machineId: string, params: EventResultParams) => Promise<void>;
}

/**
 * Module 6: WSS Node Multiplexer & Security (Architecture Section 3.6)
 * - Authenticates device tokens paired via 6-digit one-time pairing codes.
 * - Maintains 20s bidirectional Ping/Pong heartbeats.
 * - Routes `watch.subscribe` / `watch.unsubscribe` on 0->1 and 1->0 watcher transitions.
 */
export class NodeMultiplexer {
  private readonly nodes = new Map<string, ConnectedNode>();
  private readonly lastBootIdByMachine = new Map<string, string>();
  private readonly activeWatchers = new Map<string, Set<WebSocket>>();
  private readonly externalWatchRefs = new Map<string, number>();
  private readonly sessionToMachine = new Map<string, string>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  authEvent?: (machineId: string, event: import('@dva/protocol').AuthEvent) => void;
  authOffline?: (machineId: string) => void;
  private handlers: NodeEventHandlers | null = null;
  private streamChunkForwarder: ((chunk: StreamChunkParams) => void) | null = null;

  constructor(
    private readonly db: HubDatabase,
    private readonly broadcast: (ev: HubBroadcastEvent) => void,
    private readonly allowDevAutoRegister: boolean = false,
  ) {}

  setHandlers(handlers: NodeEventHandlers): void {
    this.handlers = handlers;
  }

  setStreamChunkForwarder(fn: (chunk: StreamChunkParams) => void): void {
    this.streamChunkForwarder = fn;
  }

  findAnyOnlineMachineWithDriver(agentKind: string): string | null {
    for (const machine of this.db.listMachines()) {
      if (
        machine.status === 'online' &&
        this.isMachineOnline(machine.machineId) &&
        machine.drivers.some((d) => d.enabled && d.agentKind === agentKind)
      ) {
        return machine.machineId;
      }
    }
    return null;
  }

  bindSessionMachine(sessionRefId: string, machineId: string): void {
    this.sessionToMachine.set(sessionRefId, machineId);
  }

  startHeartbeat(intervalMs: number = 20_000): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      for (const [machineId, conn] of this.nodes.entries()) {
        if (!conn.isAlive) {
          conn.ws.terminate();
          this.handleDisconnect(machineId, conn.ws);
          continue;
        }
        conn.isAlive = false;
        try {
          conn.ws.ping();
        } catch {
          conn.ws.terminate();
        }
      }
    }, intervalMs);
    this.heartbeatTimer.unref();
  }

  stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  isMachineOnline(machineId: string): boolean {
    const conn = this.nodes.get(machineId);
    return Boolean(conn && conn.ws.readyState === conn.ws.OPEN);
  }

  async waitForMachineOnline(machineId: string, maxWaitMs: number = 2500): Promise<boolean> {
    if (this.isMachineOnline(machineId)) return true;
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
      if (this.isMachineOnline(machineId)) return true;
    }
    return this.isMachineOnline(machineId);
  }

  handleNodeSocket(ws: WebSocket): void {
    let authenticatedMachineId: string | null = null;

    ws.on('pong', () => {
      if (authenticatedMachineId) {
        const conn = this.nodes.get(authenticatedMachineId);
        if (conn) conn.isAlive = true;
        this.db.touchMachineHeartbeat(authenticatedMachineId);
      }
    });

    ws.on('message', async (rawData) => {
      let msg: JsonRpcMessage;
      try {
        msg = JSON.parse(rawData.toString('utf8')) as JsonRpcMessage;
      } catch {
        ws.send(JSON.stringify(createRpcError(null, -32700, 'Parse error')));
        return;
      }

      if (authenticatedMachineId && this.nodes.get(authenticatedMachineId)?.ws !== ws) return;
      if (isRpcRequest(msg)) {
        if (msg.method === 'node.hello') {
          const params = msg.params as NodeHelloParams;
          const result = await this.handleNodeHello(ws, params);
          if (!result.ok) {
            ws.send(JSON.stringify(createRpcError(msg.id, -32001, result.error)));
            ws.close(4001, result.error);
            return;
          }
          authenticatedMachineId = params.machineId;
          ws.send(JSON.stringify(createRpcResponse<NodeHelloResult>(msg.id, result.payload)));
          // Trigger queued offline tasks flush asynchronously after hello response is delivered
          if (this.handlers) {
            await this.handlers.onNodeOnline(params.machineId);
          }
          return;
        }

        if (!authenticatedMachineId) {
          ws.send(JSON.stringify(createRpcError(msg.id, -32002, 'Unauthenticated node')));
          return;
        }

        await this.dispatchNodeInbound(authenticatedMachineId, msg.method, msg.params);
        ws.send(JSON.stringify(createRpcResponse(msg.id, { ok: true })));
        return;
      }

      if (isRpcNotification(msg)) {
        if (!authenticatedMachineId) return;
        await this.dispatchNodeInbound(authenticatedMachineId, msg.method, msg.params);
        return;
      }

      if (isRpcResponse(msg) && authenticatedMachineId) {
        const conn = this.nodes.get(authenticatedMachineId);
        const pending = conn?.pendingRequests.get(String(msg.id));
        if (pending) {
          clearTimeout(pending.timer);
          conn!.pendingRequests.delete(String(msg.id));
          if ('error' in msg) {
            pending.reject(new Error(msg.error.message));
          } else {
            pending.resolve(msg.result);
          }
        }
      }
    });

    ws.on('close', () => {
      if (authenticatedMachineId) {
        this.handleDisconnect(authenticatedMachineId, ws);
      }
    });

    ws.on('error', () => {
      if (authenticatedMachineId) {
        this.handleDisconnect(authenticatedMachineId, ws);
      }
    });
  }

  async sendRequest<TResult = unknown>(
    machineId: string,
    method: HubToNodeMethod,
    params: unknown,
    timeoutMs: number = 15_000,
  ): Promise<TResult> {
    const conn = this.nodes.get(machineId);
    if (!conn || conn.ws.readyState !== conn.ws.OPEN) {
      throw new Error(`Machine ${machineId} is offline`);
    }

    const id = `hub_${crypto.randomUUID().slice(0, 12)}`;
    const payload = JSON.stringify(createRpcRequest(id, method, params));

    return new Promise<TResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.pendingRequests.delete(id);
        reject(new Error(`RPC ${method} to ${machineId} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      conn.pendingRequests.set(id, {
        resolve: (val) => resolve(val as TResult),
        reject,
        timer,
      });

      conn.ws.send(payload, (err) => {
        if (err) {
          clearTimeout(timer);
          conn.pendingRequests.delete(id);
          reject(err);
        }
      });
    });
  }

  // ==========================================================================
  // On-Demand Live Stream Multiplexing (0 -> 1 subscribe, 1 -> 0 unsubscribe)
  // ==========================================================================

  async addWatcher(sessionRefId: string, webWs: WebSocket): Promise<void> {
    const hadAny = this.totalWatchersForSession(sessionRefId) > 0;
    let set = this.activeWatchers.get(sessionRefId);
    if (!set) {
      set = new Set();
      this.activeWatchers.set(sessionRefId, set);
    }
    set.add(webWs);

    webWs.on('close', () => {
      void this.removeWatcher(sessionRefId, webWs);
    });

    if (!hadAny) {
      await this.sendWatchToggle(sessionRefId, true);
    }
  }

  async removeWatcher(sessionRefId: string, webWs: WebSocket): Promise<void> {
    const set = this.activeWatchers.get(sessionRefId);
    if (!set) return;
    set.delete(webWs);
    if (set.size === 0) {
      this.activeWatchers.delete(sessionRefId);
    }
    if (this.totalWatchersForSession(sessionRefId) === 0) {
      await this.sendWatchToggle(sessionRefId, false);
    }
  }

  async retainExternalWatcher(sessionRefId: string): Promise<void> {
    const hadAny = this.totalWatchersForSession(sessionRefId) > 0;
    this.externalWatchRefs.set(sessionRefId, (this.externalWatchRefs.get(sessionRefId) ?? 0) + 1);
    if (!hadAny) {
      await this.sendWatchToggle(sessionRefId, true);
    }
  }

  async releaseExternalWatcher(sessionRefId: string): Promise<void> {
    const next = Math.max(0, (this.externalWatchRefs.get(sessionRefId) ?? 0) - 1);
    if (next === 0) {
      this.externalWatchRefs.delete(sessionRefId);
    } else {
      this.externalWatchRefs.set(sessionRefId, next);
    }
    if (this.totalWatchersForSession(sessionRefId) === 0) {
      await this.sendWatchToggle(sessionRefId, false);
    }
  }

  private totalWatchersForSession(sessionRefId: string): number {
    return (this.activeWatchers.get(sessionRefId)?.size ?? 0) + (this.externalWatchRefs.get(sessionRefId) ?? 0);
  }

  private async sendWatchToggle(sessionRefId: string, subscribe: boolean): Promise<void> {
    const machineId = this.resolveMachineForSession(sessionRefId);
    if (machineId && this.isMachineOnline(machineId)) {
      await this.sendRequest(
        machineId,
        subscribe ? 'watch.subscribe' : 'watch.unsubscribe',
        { sessionRefId },
      ).catch(() => undefined);
    }
  }

  closeAll(): void {
    this.stopHeartbeat();
    for (const conn of this.nodes.values()) {
      for (const p of conn.pendingRequests.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('Hub shutting down'));
      }
      conn.ws.close();
    }
    this.nodes.clear();
  }

  // ==========================================================================
  // Internal Helpers
  // ==========================================================================

  private resolveMachineForSession(sessionRefId: string): string | null {
    const cached = this.sessionToMachine.get(sessionRefId);
    if (cached) return cached;
    const session = this.db.getSession(sessionRefId);
    if (!session) return null;
    const task = this.db.getTask(session.taskId);
    if (!task) return null;
    const project = this.db.getProject(task.projectId);
    if (project) {
      this.sessionToMachine.set(sessionRefId, project.machineId);
      return project.machineId;
    }
    return null;
  }

  private async handleNodeHello(
    ws: WebSocket,
    params: NodeHelloParams,
  ): Promise<{ ok: true; payload: NodeHelloResult } | { ok: false; error: string }> {
    const existing = this.db.getMachine(params.machineId);
    if (!existing) {
      if (this.allowDevAutoRegister && params.token) {
        this.db.registerMachineWithPresetToken({
          machineId: params.machineId,
          displayName: params.displayName,
          token: params.token,
          voiceAliases: params.voiceAliases,
          drivers: params.drivers,
        });
      } else {
        return { ok: false, error: `Unknown machine '${params.machineId}'. Pair with a 6-digit code first.` };
      }
    } else if (!this.db.verifyMachineToken(params.machineId, params.token)) {
      return { ok: false, error: 'Invalid machine token' };
    }

    const prev = this.nodes.get(params.machineId);
    if (prev && prev.ws !== ws) {
      this.authOffline?.(params.machineId);
      prev.ws.close(4000, 'Replaced by newer connection');
    }

    this.nodes.set(params.machineId, {
      machineId: params.machineId,
      ws,
      isAlive: true,
      pendingRequests: new Map(),
    });

    const machine = this.db.upsertMachineOnline({
      machineId: params.machineId,
      displayName: params.displayName,
      voiceAliases: params.voiceAliases,
      drivers: params.drivers,
      dataCompliance: params.dataCompliance,
      complianceLocked: params.complianceLocked,
      managerAgent: params.managerAgent,
      nodeVersion: params.nodeVersion,
    });
    this.broadcast({ type: 'machine.updated', machine });

    for (const p of params.projects) {
      const projectId = p.id.includes(':') ? p.id : `${params.machineId}:${p.id}`;
      const project = this.db.upsertProject({
        projectId,
        machineId: params.machineId,
        name: p.name,
        rootCwd: p.cwd,
        voiceAliases: p.voiceAliases,
        defaultAgent: p.defaultAgent,
        concurrencyPolicy: p.concurrencyPolicy,
      });
      this.broadcast({ type: 'project.updated', project });
    }

    if (params.activeTasks) {
      for (const snap of params.activeTasks) {
        this.bindSessionMachine(snap.sessionRefId, params.machineId);
        const existingTask = this.db.getTask(snap.taskId);
        if (existingTask) {
          this.db.upsertSession({
            sessionRefId: snap.sessionRefId,
            taskId: snap.taskId,
            agentKind: snap.agentKind,
            nativeSessionId: snap.nativeSessionId,
            worktreeCwd: snap.worktreeCwd,
            status: snap.status,
          });
          if (existingTask.status === 'parked') {
            const restored = this.db.updateTask(snap.taskId, {
              status: snap.status,
              finalSummaryMd: null,
              voiceBrief: null,
            });
            if (restored) {
              this.broadcast({ type: 'task.updated', task: restored });
            }
          }
        }
      }

      // Reconcile orphaned `running` / `waiting_hitl` tasks ONLY when `dva-node` actually restarted (new `bootId`).
      // A transient WSS network reconnect from the SAME daemon `bootId` (or tasks buffered in `pendingResultTaskIds`)
      // must NEVER falsely mark completed/finishing tasks as daemon-restart orphans.
      const prevBootId = this.lastBootIdByMachine.get(params.machineId);
      const isSameDaemonProcess = Boolean(
        params.bootId && prevBootId && params.bootId === prevBootId,
      );
      if (params.bootId) {
        this.lastBootIdByMachine.set(params.machineId, params.bootId);
      }

      if (!isSameDaemonProcess) {
        const coveredIds = new Set<string>([
          ...params.activeTasks.map((s) => s.taskId),
          ...(params.pendingResultTaskIds ?? []),
        ]);
        const now = Date.now();
        for (const orphan of this.db.listRunningTasksForMachine(params.machineId)) {
          if (coveredIds.has(orphan.taskId)) continue;
          if (now - orphan.updatedAt < 3000) continue;
          const latestSess = this.db.getLatestSessionForTask(orphan.taskId);
          if (latestSess) {
            this.db.updateSessionStatus(latestSess.sessionRefId, 'interrupted');
          }
          const reconciled = this.db.updateTask(orphan.taskId, {
            status: 'parked',
            finalSummaryMd:
              orphan.finalSummaryMd ||
              '客户端守护进程在任务执行期间发生了重启或版本升级，原进程已退出；点击下方「重新执行」即可恢复任务。',
            voiceBrief: '客户端重启导致任务中断，可重新执行恢复',
          });
          if (reconciled) {
            const milestone = this.db.addMilestone({
              taskId: orphan.taskId,
              phase: 'completed',
              summaryText: '检测到客户端守护进程重启，已自动结束悬空运行状态',
            });
            this.broadcast({ type: 'task.updated', task: reconciled });
            this.broadcast({ type: 'milestone.created', milestone });
          }
        }
      }
    }

    const queued = this.db.listQueuedOfflineTasksForMachine(params.machineId);
    return {
      ok: true,
      payload: {
        accepted: true,
        hubTime: Date.now(),
        queuedCount: queued.length,
        dataCompliance: Boolean(machine.dataCompliance),
        managerAgent: machine.managerAgent || 'auto',
      },
    };
  }

  private async dispatchNodeInbound(machineId: string, method: string, params: unknown): Promise<void> {
    if (!this.handlers) return;
    const machine = this.db.getMachine(machineId);
    const compliant = Boolean(machine?.dataCompliance);

    switch (method) {
      case 'auth.challenge':
      case 'auth.result':
        this.authEvent?.(machineId, params as import('@dva/protocol').AuthEvent);
        return;
      case 'event.milestone':
        await this.handlers.onMilestone(machineId, params as EventMilestoneParams);
        break;
      case 'event.interaction': {
        const raw = params as EventInteractionParams;
        const safe = compliant
          ? {
              ...raw,
              payload: sanitizeInteractionPayloadForCompliance(raw.payload),
            }
          : raw;
        await this.handlers.onInteraction(machineId, safe);
        break;
      }
      case 'event.result': {
        const raw = params as EventResultParams;
        const safe: EventResultParams = compliant
          ? {
              ...raw,
              finalSummaryMd: sanitizeSummaryCodeBlocks(raw.finalSummaryMd),
              diffStat: stripDiffStatPayloads(raw.diffStat),
              handoffMd: null,
              contractChangeProposal: null,
            }
          : raw;
        await this.handlers.onResult(machineId, safe);
        break;
      }
      case 'stream.chunk': {
        const rawChunk = params as StreamChunkParams;
        if (compliant) {
          if (rawChunk.stream !== 'thinking') return;
          const safeText = sanitizeThinkingChunkForCompliance(rawChunk.chunk);
          if (!safeText) return;
          this.forwardStreamChunk({ ...rawChunk, chunk: safeText });
          return;
        }
        this.forwardStreamChunk(rawChunk);
        break;
      }
      default:
        break;
    }
  }

  private forwardStreamChunk(chunk: StreamChunkParams): void {
    this.streamChunkForwarder?.(chunk);
    const watchers = this.activeWatchers.get(chunk.sessionRefId);
    if (!watchers || watchers.size === 0) return;
    const serialized = JSON.stringify(chunk);
    for (const watcher of watchers) {
      if (watcher.readyState === watcher.OPEN) {
        watcher.send(serialized);
      }
    }
  }

  private handleDisconnect(machineId: string, ws: WebSocket): void {
    const current = this.nodes.get(machineId);
    if (!current || current.ws !== ws) return;

    for (const pending of current.pendingRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`Machine ${machineId} disconnected`));
    }
    this.nodes.delete(machineId);
    this.authOffline?.(machineId);

    const updated = this.db.setMachineStatus(machineId, 'offline');
    if (updated) {
      this.broadcast({ type: 'machine.updated', machine: updated });
    }
  }
}
