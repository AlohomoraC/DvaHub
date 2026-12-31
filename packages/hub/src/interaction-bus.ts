import type {
  EventInteractionParams,
  HubBroadcastEvent,
  InteractionDecision,
  InteractionRecord,
  InteractionResolvedBy,
} from '@dva/protocol';
import type { HubDatabase } from './db.js';
import type { NodeMultiplexer } from './node-mux.js';

export type InteractionSyncListener = (record: InteractionRecord) => void | Promise<void>;

/**
 * Module 5: Channel-Agnostic HITL Interaction Bus (Architecture Section 3.5 & 5.4)
 * - Unifies command/patch/plan/question/OAuth requests across Web, Feishu, and Car.
 * - Uses SQLite First-Responder optimistic lock so responding on any surface
 *   immediately wakes the client agent and dismisses alerts everywhere else.
 * - Enforces CarPlay driving safety (`parked_safety`) and 2-hour safe timeout (`parked_timeout`).
 */
export class InteractionBus {
  private readonly onResolvedListeners = new Set<InteractionSyncListener>();
  private readonly onCreatedListeners = new Set<InteractionSyncListener>();
  private timeoutTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: HubDatabase,
    private readonly nodeMux: NodeMultiplexer,
    private readonly broadcast: (ev: HubBroadcastEvent) => void,
    private readonly deferHighRiskForCar: boolean = true,
  ) {}

  startTimeoutSweeper(intervalMs: number = 60_000, timeoutMs: number = 2 * 60 * 60 * 1000): void {
    this.stopTimeoutSweeper();
    this.timeoutTimer = setInterval(() => {
      const parked = this.db.parkExpiredInteractions(timeoutMs);
      for (const item of parked) {
        this.db.updateTask(item.taskId, { status: 'parked' });
        const task = this.db.getTask(item.taskId);
        if (task) {
          this.broadcast({ type: 'task.updated', task });
        }
        this.broadcast({ type: 'interaction.updated', interaction: item });
      }
    }, intervalMs);
    this.timeoutTimer.unref();
  }

  stopTimeoutSweeper(): void {
    if (this.timeoutTimer) {
      clearInterval(this.timeoutTimer);
      this.timeoutTimer = null;
    }
  }

  onInteractionCreated(listener: InteractionSyncListener): () => void {
    this.onCreatedListeners.add(listener);
    return () => this.onCreatedListeners.delete(listener);
  }

  onInteractionResolved(listener: InteractionSyncListener): () => void {
    this.onResolvedListeners.add(listener);
    return () => this.onResolvedListeners.delete(listener);
  }

  async registerIncomingInteraction(params: EventInteractionParams): Promise<InteractionRecord> {
    const task = this.db.getTask(params.taskId);
    const isDrivingHighRisk =
      this.deferHighRiskForCar &&
      (task?.sourceChannel === 'car' || params.deferForDriving === true) &&
      params.riskLevel !== 'low';

    const initialStatus = isDrivingHighRisk ? 'parked_safety' : 'pending';
    const record = this.db.createInteraction({
      interactionId: params.interactionId,
      taskId: params.taskId,
      sessionRefId: params.sessionRefId,
      kind: params.kind,
      riskLevel: params.riskLevel,
      payload: {
        ...params.payload,
        ...(isDrivingHighRisk ? { deferForDriving: true } : {}),
      },
      status: initialStatus,
    });

    this.db.updateSessionStatus(params.sessionRefId, 'waiting_hitl');
    const updatedTask = this.db.updateTask(params.taskId, {
      status: isDrivingHighRisk ? 'parked' : 'waiting_hitl',
    });

    const milestone = this.db.addMilestone({
      taskId: params.taskId,
      phase: 'hitl',
      summaryText: isDrivingHighRisk
        ? `车载安全护栏：高风险操作（${params.kind}）已静默挂起，请停车后在手机或 Web 工作台确认`
        : `等待人工确认（${params.kind} · 风险等级 ${params.riskLevel}）`,
      createdAt: params.timestamp,
    });

    if (updatedTask) {
      this.broadcast({ type: 'task.updated', task: updatedTask });
    }
    this.broadcast({ type: 'milestone.created', milestone });
    this.broadcast({ type: 'interaction.created', interaction: record });

    for (const listener of this.onCreatedListeners) {
      await listener(record);
    }

    return record;
  }

  async resolve(
    interactionId: string,
    decision: InteractionDecision,
    resolvedBy: InteractionResolvedBy,
  ): Promise<{ wonLock: boolean; record: InteractionRecord | null }> {
    const { wonLock, record } = this.db.resolveInteractionOptimistic(
      interactionId,
      decision,
      resolvedBy,
    );
    if (!wonLock || !record) {
      return { wonLock: false, record };
    }

    // Wake up local blocked callback handle on target dva-node
    const task = this.db.getTask(record.taskId);
    const project = task ? this.db.getProject(task.projectId) : null;

    if (project && this.nodeMux.isMachineOnline(project.machineId)) {
      await this.nodeMux
        .sendRequest(project.machineId, 'interaction.resolve', {
          interactionId: record.interactionId,
          taskId: record.taskId,
          sessionRefId: record.sessionRefId,
          decision,
          resolvedBy,
        })
        .catch(() => undefined);
    }

    this.db.updateSessionStatus(record.sessionRefId, 'running');
    const updatedTask = this.db.updateTask(record.taskId, { status: 'running' });
    const actionLabel =
      decision.action === 'allow' || decision.action === 'allow_session'
        ? '已批准'
        : decision.action === 'deny'
          ? '已拒绝'
          : '已回复';

    const milestone = this.db.addMilestone({
      taskId: record.taskId,
      phase: 'activity',
      summaryText: `审批${actionLabel}（来源: ${resolvedBy}），恢复执行`,
    });

    if (updatedTask) {
      this.broadcast({ type: 'task.updated', task: updatedTask });
    }
    this.broadcast({ type: 'milestone.created', milestone });
    this.broadcast({ type: 'interaction.updated', interaction: record });

    for (const listener of this.onResolvedListeners) {
      await listener(record);
    }

    return { wonLock: true, record };
  }
}
