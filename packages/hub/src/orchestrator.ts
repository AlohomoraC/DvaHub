import {
  sanitizeVoiceBrief,
  stripDiffStatPayloads,
  type AgentKind,
  type ChannelKind,
  type EventMilestoneParams,
  type EventResultParams,
  type HubBroadcastEvent,
  type ProjectRecord,
  type TaskAttachmentPayload,
  type TaskDispatchParams,
  type TaskDispatchResult,
  type TaskFollowupResult,
  type TaskRecord,
  type WorktreeDiffResult,
  type WorktreeMergeResult,
} from '@dva/protocol';
import { compactShortTaskTitle, type HubDatabase } from './db.js';
import type { DualTierBrain } from './brain.js';
import type { SessionRegistry } from './session-registry.js';
import type { NodeMultiplexer } from './node-mux.js';
import type { InteractionBus } from './interaction-bus.js';

export type AsyncCompletionListener = (task: TaskRecord, milestoneId: number) => void | Promise<void>;

export function smartTaskTitle(rawPrompt: string, explicitTitle?: string): string {
  const cleanedFallback = rawPrompt
    .replace(/^#+\s*(?:任务目标|关联对话上下文[^\n]*)\s*/gim, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean) || rawPrompt;
  return compactShortTaskTitle(explicitTitle?.trim() || cleanedFallback);
}

/**
 * Module 3: Task, DAG Orchestrator & Offline Store-and-Forward Queue (Architecture Section 3.3)
 */
export class TaskOrchestrator {
  private readonly completionListeners = new Set<AsyncCompletionListener>();
  private projectNotesReader: (projectId: string, prompt: string) => string | null = () => null;

  constructor(
    private readonly db: HubDatabase,
    private readonly brain: DualTierBrain,
    private readonly sessions: SessionRegistry,
    private readonly nodeMux: NodeMultiplexer,
    private readonly interactionBus: InteractionBus,
    private readonly broadcast: (ev: HubBroadcastEvent) => void,
  ) {
    this.nodeMux.setHandlers({
      onNodeOnline: (machineId) => this.flushOfflineQueue(machineId),
      onMilestone: (_machineId, params) => this.handleMilestone(params),
      onInteraction: (_machineId, params) =>
        this.interactionBus.registerIncomingInteraction(params).then(() => undefined),
      onResult: (_machineId, params) => this.handleResult(params),
    });
  }

  onTaskCompleted(listener: AsyncCompletionListener): () => void {
    this.completionListeners.add(listener);
    return () => this.completionListeners.delete(listener);
  }

  setProjectNotesReader(fn: (projectId: string, prompt: string) => string | null): void {
    this.projectNotesReader = fn;
  }

  async getTaskWorktreeDiff(taskId: string): Promise<WorktreeDiffResult> {
    const task = this.db.getTask(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);

    if (task.mode === 'dag_root') {
      const children = this.db.listChildTasks(taskId);
      const childDiffs = await Promise.all(
        children.map((c) => this.getTaskWorktreeDiff(c.taskId).catch(() => null)),
      );
      const valid = childDiffs.filter((d): d is WorktreeDiffResult => d !== null);
      const files = valid.flatMap((d) => d.diffStat?.files ?? []);
      return {
        unifiedDiff: valid.map((d) => d.unifiedDiff).filter(Boolean).join('\n'),
        diffStat:
          files.length > 0
            ? {
                filesChanged: files.length,
                insertions: files.reduce((a, f) => a + f.additions, 0),
                deletions: files.reduce((a, f) => a + f.deletions, 0),
                files,
              }
            : task.diffStat,
        isWorktree: valid.some((d) => d.isWorktree),
        branchName: valid.map((d) => d.branchName).filter(Boolean).join(', ') || '多分支汇总',
      };
    }

    const project = this.requireProject(task.projectId);
    const machine = this.db.getMachine(project.machineId);
    if (machine?.dataCompliance) {
      return {
        unifiedDiff: '',
        diffStat: stripDiffStatPayloads(task.diffStat),
        isWorktree: false,
        branchName: null,
        complianceRedacted: true,
      };
    }
    const session = this.db.getLatestSessionForTask(taskId);
    const projectLocalId = project.projectId.includes(':')
      ? project.projectId.split(':').slice(1).join(':')
      : project.projectId;

    if (this.nodeMux.isMachineOnline(project.machineId)) {
      return this.nodeMux.sendRequest<WorktreeDiffResult>(project.machineId, 'worktree.diff', {
        taskId,
        projectLocalId,
        worktreeCwd: session?.worktreeCwd,
      });
    }

    const fallbackDiff = (task.diffStat?.files ?? [])
      .map((f) => f.unifiedDiff || '')
      .filter(Boolean)
      .join('\n');
    return {
      unifiedDiff: fallbackDiff,
      diffStat: task.diffStat,
      isWorktree: Boolean(session && session.worktreeCwd !== project.rootCwd),
      branchName: null,
    };
  }

  async mergeTaskWorktree(taskId: string, cleanupWorktree: boolean = true): Promise<WorktreeMergeResult> {
    const task = this.db.getTask(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);

    if (task.mode === 'dag_root') {
      const children = this.db.listChildTasks(taskId);
      const messages: string[] = [];
      for (const child of children) {
        const r = await this.mergeTaskWorktree(child.taskId, cleanupWorktree);
        messages.push(`${child.title}: ${r.message}`);
        if (!r.merged) {
          return { merged: false, message: messages.join('；') };
        }
      }
      const milestone = this.db.addMilestone({
        taskId,
        phase: 'completed',
        summaryText: `已合并全部 ${children.length} 个并行子任务分支回主分支`,
      });
      this.broadcast({ type: 'milestone.created', milestone });
      return { merged: true, message: `已合并全部 ${children.length} 个并行子任务分支。` };
    }

    const project = this.requireProject(task.projectId);
    const session = this.db.getLatestSessionForTask(taskId);
    if (!session) throw new Error('No session worktree associated with this task');
    if (!this.nodeMux.isMachineOnline(project.machineId)) {
      throw new Error(`Machine ${project.machineId} is offline; cannot merge worktree`);
    }
    const projectLocalId = project.projectId.includes(':')
      ? project.projectId.split(':').slice(1).join(':')
      : project.projectId;

    const result = await this.nodeMux.sendRequest<WorktreeMergeResult>(
      project.machineId,
      'worktree.merge',
      {
        taskId,
        projectLocalId,
        worktreeCwd: session.worktreeCwd,
        cleanupWorktree,
      },
      20_000,
    );

    if (result.merged) {
      const milestone = this.db.addMilestone({
        taskId,
        phase: 'completed',
        summaryText: `分支已合并回主分支：${result.message}`,
      });
      this.broadcast({ type: 'milestone.created', milestone });
    }
    return result;
  }

  async reworkTaskWithLessons(input: {
    taskId: string;
    prompt: string;
    lessons?: string[];
  }): Promise<TaskRecord> {
    const task = this.db.getTask(input.taskId);
    if (!task) throw new Error(`Task ${input.taskId} not found`);
    const project = this.requireProject(task.projectId);
    const session = this.db.getLatestSessionForTask(input.taskId);
    if (!session) {
      return this.followupTask({
        taskId: input.taskId,
        prompt: input.prompt,
        sourceChannel: 'web',
      });
    }
    if (!this.nodeMux.isMachineOnline(project.machineId)) {
      throw new Error(`Machine ${project.machineId} is offline; cannot run rework`);
    }

    const projectLocalId = project.projectId.includes(':')
      ? project.projectId.split(':').slice(1).join(':')
      : project.projectId;

    const res = await this.nodeMux.sendRequest<TaskFollowupResult>(
      project.machineId,
      'worktree.rework',
      {
        taskId: task.taskId,
        sessionRefId: session.sessionRefId,
        projectLocalId,
        prompt: input.prompt,
        lessons: input.lessons ?? [],
      },
    );

    this.nodeMux.bindSessionMachine(res.sessionRefId, project.machineId);
    this.sessions.recordDispatchedSession({
      sessionRefId: res.sessionRefId,
      taskId: task.taskId,
      agentKind: session.agentKind,
      nativeSessionId: res.nativeSessionId,
      worktreeCwd: session.worktreeCwd,
    });

    const updated = this.db.updateTask(task.taskId, {
      status: 'running',
      diffStat: null,
    })!;
    const milestone = this.db.addMilestone({
      taskId: task.taskId,
      phase: 'activity',
      summaryText: `已携带审阅意见打回返工（并沉淀至本地 .dva/memory.md）：${input.prompt.slice(0, 50)}`,
    });
    this.broadcast({ type: 'task.updated', task: updated });
    this.broadcast({ type: 'milestone.created', milestone });
    return updated;
  }

  /**
   * Direct single-agent dispatch with automatic Offline Store-and-Forward fallback.
   */
  async dispatchDirectTask(input: {
    projectId: string;
    agentKind?: AgentKind | null;
    title?: string;
    prompt: string;
    sourceChannel: ChannelKind;
    sourceDeviceId?: string | null;
    originConversationId?: string | null;
    requestedVoiceCallback?: boolean;
    parentTaskId?: string | null;
    sharedContractMd?: string | null;
    forceWorktree?: boolean;
    collaborative?: boolean;
    attachments?: TaskAttachmentPayload[];
  }): Promise<TaskRecord> {
    const project = this.requireProject(input.projectId);
    const explicitAgent = Boolean(input.agentKind);
    const agentKind = input.agentKind || project.defaultAgent || 'codex';
    const title = smartTaskTitle(input.prompt, input.title);
    const online = this.nodeMux.isMachineOnline(project.machineId);

    const task = this.db.createTask({
      parentTaskId: input.parentTaskId ?? null,
      originConversationId: input.originConversationId ?? null,
      projectId: project.projectId,
      title,
      prompt: input.prompt,
      sharedContractMd: input.sharedContractMd ?? null,
      assignedAgent: agentKind,
      mode: input.parentTaskId ? 'dag_child' : 'direct',
      collaborative: Boolean(input.collaborative),
      sourceChannel: input.sourceChannel,
      sourceDeviceId: input.sourceDeviceId ?? null,
      requestedVoiceCallback: input.requestedVoiceCallback ?? false,
      status: online ? 'running' : 'queued_offline',
    });

    this.broadcast({ type: 'task.updated', task });

    if (!online) {
      const milestone = this.db.addMilestone({
        taskId: task.taskId,
        phase: 'dispatched',
        summaryText: `目标设备 ${project.machineId} 当前离线，任务已进入离线暂存队列（上线即按 FIFO 自动补发）`,
      });
      this.broadcast({ type: 'milestone.created', milestone });
      return task;
    }

    await this.sendTaskDispatchToNode(
      task,
      project,
      agentKind,
      input.forceWorktree ?? false,
      undefined,
      Boolean(input.collaborative),
      explicitAgent,
      input.attachments,
    );
    return this.db.getTask(task.taskId)!;
  }

  /**
   * Multi-Agent DAG Orchestration:
   * 1. Contract First (`shared-contract.md`)
   * 2. Parallel Isolated Worktrees (`dag_child` tasks with `forceWorktree: true`)
   * 3. Mid-flight `ContractChangeProposal` broadcast via `steer`
   * 4. Cross-module Synthesis when all children finish
   */
  async dispatchDagTask(input: {
    projectId: string;
    title?: string;
    prompt: string;
    sourceChannel: ChannelKind;
    sourceDeviceId?: string | null;
    originConversationId?: string | null;
    requestedVoiceCallback?: boolean;
  }): Promise<{ rootTask: TaskRecord; childTasks: TaskRecord[] }> {
    const project = this.requireProject(input.projectId);
    const machine = this.db.getMachine(project.machineId);
    const healthyPrimaryAgents: AgentKind[] =
      machine && machine.drivers.length > 0
        ? machine.drivers
            .filter((d) => d.enabled && d.healthy && d.agentKind !== 'doubao-rescue')
            .map((d) => d.agentKind)
        : [];
    const enabledAgents: AgentKind[] =
      healthyPrimaryAgents.length > 0
        ? healthyPrimaryAgents
        : [project.defaultAgent || 'codex'];

    const dagPlan = await this.brain.planDag(input.prompt, project, enabledAgents);
    const online = this.nodeMux.isMachineOnline(project.machineId);

    const rootTask = this.db.createTask({
      originConversationId: input.originConversationId ?? null,
      projectId: project.projectId,
      title: smartTaskTitle(input.title || dagPlan.title || input.prompt),
      prompt: input.prompt,
      sharedContractMd: dagPlan.sharedContractMd,
      mode: 'dag_root',
      sourceChannel: input.sourceChannel,
      sourceDeviceId: input.sourceDeviceId ?? null,
      requestedVoiceCallback: input.requestedVoiceCallback ?? false,
      status: online ? 'running' : 'queued_offline',
    });
    this.broadcast({ type: 'task.updated', task: rootTask });

    const contractMilestone = this.db.addMilestone({
      taskId: rootTask.taskId,
      phase: 'plan_updated',
      summaryText: `已生成共享接口契约（shared-contract.md），并行拆解为 ${dagPlan.subtasks.length} 个隔离 Worktree 子任务`,
      checklist: dagPlan.subtasks.map((s) => ({
        title: `${s.title}`,
        status: online ? 'in_progress' : 'pending',
      })),
    });
    this.broadcast({ type: 'milestone.created', milestone: contractMilestone });

    const childTasks: TaskRecord[] = [];
    for (let i = 0; i < dagPlan.subtasks.length; i++) {
      const sub = dagPlan.subtasks[i]!;
      const resolvedAgent = enabledAgents.includes(sub.agentKind)
        ? sub.agentKind
        : enabledAgents[i % enabledAgents.length] || project.defaultAgent || 'codex';
      const child = await this.dispatchDirectTask({
        parentTaskId: rootTask.taskId,
        originConversationId: input.originConversationId ?? null,
        projectId: project.projectId,
        agentKind: resolvedAgent,
        title: smartTaskTitle(sub.title),
        prompt: sub.prompt,
        sharedContractMd: dagPlan.sharedContractMd,
        sourceChannel: input.sourceChannel,
        sourceDeviceId: input.sourceDeviceId ?? null,
        requestedVoiceCallback: false,
        forceWorktree: true,
      });
      childTasks.push(child);
    }

    return { rootTask: this.db.getTask(rootTask.taskId)!, childTasks };
  }

  /**
   * Follow-up / Mid-turn Steer / Fork on an existing task session.
   */
  async followupTask(input: {
    taskId: string;
    prompt: string;
    sourceChannel: ChannelKind;
    mode?: 'resume' | 'steer' | 'fork';
    contractUpdateMd?: string;
    attachments?: TaskAttachmentPayload[];
  }): Promise<TaskRecord> {
    const task = this.db.getTask(input.taskId);
    if (!task) throw new Error(`Task ${input.taskId} not found`);
    const project = this.requireProject(task.projectId);

    const plan = this.sessions.resolveForFollowup(task.taskId, input.mode);
    const machineOnline = await this.nodeMux.waitForMachineOnline(project.machineId, 2500);
    if (!plan.existingSession) {
      // Task had never started a session (e.g. was queued offline); update prompt or dispatch fresh
      if (machineOnline) {
        const isRetrySamePrompt = input.prompt.trim() === (task.prompt ?? task.title).trim();
        await this.sendTaskDispatchToNode(
          task,
          project,
          task.assignedAgent || project.defaultAgent,
          task.mode === 'dag_child',
          isRetrySamePrompt
            ? task.prompt ?? task.title
            : `${task.prompt ?? task.title}\n\n补充说明：${input.prompt}`,
          Boolean(task.collaborative),
          false,
          input.attachments,
        );
      } else {
        throw new Error(`目标客户端 ${project.machineId} 当前离线，无法继续执行该任务`);
      }
      return this.db.getTask(task.taskId)!;
    }

    if (!machineOnline) {
      throw new Error(`目标客户端 ${project.machineId} 当前离线，无法继续执行该任务`);
    }

    const projectLocalId = project.projectId.includes(':')
      ? project.projectId.split(':').slice(1).join(':')
      : project.projectId;

    const wasRestart = task.status === 'failed' || task.status === 'parked';

    const res = await this.nodeMux.sendRequest<TaskFollowupResult>(
      project.machineId,
      'task.followup',
      {
        taskId: task.taskId,
        sessionRefId: plan.existingSession.sessionRefId,
        prompt: input.prompt,
        mode: plan.followupMode === 'new' ? 'resume' : plan.followupMode,
        source: input.sourceChannel,
        sharedAgentNotesMd: this.projectNotesReader(project.projectId, input.prompt),
        contractUpdateMd: input.contractUpdateMd,
        projectId: project.projectId,
        projectLocalId,
        taskTitle: task.title,
        agentKind: plan.existingSession.agentKind,
        nativeSessionId: plan.existingSession.nativeSessionId,
        worktreeCwd: plan.existingSession.worktreeCwd,
        originalTaskPrompt: wasRestart ? task.prompt || task.title : undefined,
        attachments: input.attachments,
      },
      10_000,
    );

    this.nodeMux.bindSessionMachine(res.sessionRefId, project.machineId);
    this.sessions.recordDispatchedSession({
      sessionRefId: res.sessionRefId,
      taskId: task.taskId,
      agentKind: plan.existingSession.agentKind,
      nativeSessionId: res.nativeSessionId,
      worktreeCwd: res.worktreeCwd || plan.existingSession.worktreeCwd,
    });

    const shouldUpgradePlaceholderPrompt =
      Array.from((task.prompt ?? '').trim()).length <= 16 &&
      Array.from(input.prompt.trim()).length > 20;
    const updated = this.db.updateTask(task.taskId, {
      ...(shouldUpgradePlaceholderPrompt ? { prompt: input.prompt.trim() } : {}),
      status: 'running',
      finalSummaryMd: null,
      voiceBrief: null,
      diffStat: null,
    })!;
    const milestone = this.db.addMilestone({
      taskId: task.taskId,
      phase: 'activity',
      summaryText: wasRestart
        ? `重新启动任务执行：${input.prompt.slice(0, 60)}`
        : plan.followupMode === 'steer'
          ? `向运行中会话实时补充指令：${input.prompt.slice(0, 60)}`
          : plan.followupMode === 'fork'
            ? `基于原会话分叉新探索分支：${input.prompt.slice(0, 60)}`
            : `在原任务上下文继续执行：${input.prompt.slice(0, 60)}`,
    });

    this.broadcast({ type: 'task.updated', task: updated });
    this.broadcast({ type: 'milestone.created', milestone });
    return updated;
  }

  async retryTask(input: {
    taskId: string;
    sourceChannel: ChannelKind;
    promptOverride?: string;
  }): Promise<TaskRecord> {
    const task = this.db.getTask(input.taskId);
    if (!task) throw new Error(`任务 ${input.taskId} 不存在`);
    const retryPrompt = input.promptOverride?.trim() || task.prompt || task.title;
    return this.followupTask({
      taskId: task.taskId,
      prompt: retryPrompt,
      sourceChannel: input.sourceChannel,
      mode: 'resume',
    });
  }

  async interruptTask(taskId: string, reason?: string): Promise<boolean> {
    const task = this.db.getTask(taskId);
    if (!task) return false;

    if (task.mode === 'dag_root') {
      const children = this.db.listChildTasks(taskId);
      for (const child of children) {
        if (child.status === 'running' || child.status === 'waiting_hitl') {
          await this.interruptTask(child.taskId, reason);
        }
      }
    }

    const pendingHitls = this.db.listPendingInteractions(taskId);
    for (const hitl of pendingHitls) {
      await this.interactionBus
        .resolve(hitl.interactionId, { action: 'deny', comment: '任务已手动终止' }, 'web')
        .catch(() => undefined);
    }

    const project = this.db.getProject(task.projectId);
    const session = this.db.getLatestSessionForTask(taskId);
    if (project && session && this.nodeMux.isMachineOnline(project.machineId)) {
      await this.nodeMux
        .sendRequest(
          project.machineId,
          'task.interrupt',
          {
            taskId,
            sessionRefId: session.sessionRefId,
            reason,
          },
          3500,
        )
        .catch(() => undefined);
    }
    if (session) {
      this.db.updateSessionStatus(session.sessionRefId, 'interrupted');
    }

    const updated = this.db.updateTask(taskId, {
      status: 'parked',
      voiceBrief: '已手动终止',
    });
    if (updated) {
      const milestone = this.db.addMilestone({
        taskId,
        phase: 'completed',
        summaryText: '已手动终止任务',
      });
      this.broadcast({ type: 'task.updated', task: updated });
      this.broadcast({ type: 'milestone.created', milestone });
    }
    return true;
  }

  /**
   * Store-and-Forward drain on `node.hello`.
   */
  async flushOfflineQueue(machineId: string): Promise<number> {
    const queued = this.db.listQueuedOfflineTasksForMachine(machineId);
    let dispatchedCount = 0;
    for (const task of queued) {
      if (!this.nodeMux.isMachineOnline(machineId)) break;
      const project = this.db.getProject(task.projectId);
      if (!project) continue;
      if (task.parentTaskId) {
        this.db.updateTask(task.parentTaskId, { status: 'running' });
      }
      await this.sendTaskDispatchToNode(
        task,
        project,
        task.assignedAgent || project.defaultAgent,
        task.mode === 'dag_child',
        undefined,
        Boolean(task.collaborative),
      );
      dispatchedCount++;
    }
    return dispatchedCount;
  }

  // ==========================================================================
  // Inbound Node Events (`event.milestone` & `event.result`)
  // ==========================================================================

  private async handleMilestone(params: EventMilestoneParams): Promise<void> {
    if (params.phase === 'activity') {
      const cur = this.db.getTask(params.taskId);
      if (cur && cur.status === 'parked') {
        const restored = this.db.updateTask(params.taskId, {
          status: 'running',
          finalSummaryMd: null,
          voiceBrief: null,
        });
        if (restored) {
          this.broadcast({ type: 'task.updated', task: restored });
        }
      }
    }
    const milestone = this.db.addMilestone({
      taskId: params.taskId,
      phase: params.phase,
      summaryText: params.summaryText,
      checklist: params.checklist ?? null,
      createdAt: params.timestamp,
    });
    this.broadcast({ type: 'milestone.created', milestone });
  }

  private buildFastDeterministicBrief(
    taskTitle: string,
    status: EventResultParams['status'],
    finalSummaryMd: string,
  ): string {
    const statusPhrase =
      status === 'done'
        ? '已完成'
        : status === 'parked'
          ? '已安全挂起等待处理'
          : '执行遇到异常已暂停';
    const lines = finalSummaryMd
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/^[-*+>\d.)\s]+/, ''))
      .filter((l) => l.length > 4 && !l.startsWith('```') && !l.startsWith('|') && !l.startsWith('#'));
    const core = sanitizeVoiceBrief(lines[0] || taskTitle, 64).replace(/[。！？.!?]+$/, '');
    return sanitizeVoiceBrief(`${taskTitle}${statusPhrase}，${core}。`, 95);
  }

  private async handleResult(params: EventResultParams): Promise<void> {
    const task = this.db.getTask(params.taskId);
    if (!task) return;

    // Idempotency guard for at-least-once ACKed `event.result` retries across WSS reconnects
    if (task.status === params.status && task.finalSummaryMd === params.finalSummaryMd) {
      return;
    }

    this.db.updateSessionStatus(
      params.sessionRefId,
      params.status === 'done' ? 'completed' : params.status === 'failed' ? 'failed' : 'idle',
      params.nativeSessionId,
      params.worktreeCwd,
    );

    // 1. Persist terminal status & full Markdown IMMEDIATELY in <10ms so `event.result` RPC ACK
    //    returns right away and concurrent WSS reconnects never see a stale `running` state.
    const fastBrief = this.buildFastDeterministicBrief(
      task.title,
      params.status,
      params.finalSummaryMd,
    );

    const updatedTask = this.db.updateTask(task.taskId, {
      status: params.status,
      finalSummaryMd: params.finalSummaryMd,
      voiceBrief: fastBrief,
      diffStat: params.diffStat ?? null,
    })!;

    const milestone = this.db.addMilestone({
      taskId: task.taskId,
      phase: 'completed',
      summaryText:
        params.status === 'done'
          ? `任务已完成：${fastBrief}`
          : `任务结束（${params.status}）：${params.errorMessage || fastBrief}`,
      createdAt: params.timestamp,
    });

    this.broadcast({ type: 'task.updated', task: updatedTask });
    this.broadcast({ type: 'milestone.created', milestone });

    // Broadcast ContractChangeProposal to sibling DAG tasks if proposed
    if (params.contractChangeProposal && task.parentTaskId) {
      await this.propagateContractChange(task, params.contractChangeProposal.updatedContractMd);
    }

    // If this is a DAG child task, check if all sibling subtasks have reached terminal status
    if (task.parentTaskId) {
      await this.trySynthesizeParentDag(task.parentTaskId);
      return;
    }

    for (const listener of this.completionListeners) {
      await listener(updatedTask, milestone.id);
    }

    // 2. Refine spoken `voice_brief` via LLM asynchronously in background only when voice callback was requested
    if (task.requestedVoiceCallback) {
      void this.brain
        .generateVoiceBrief(task.title, params.status, params.finalSummaryMd)
        .then((refined) => {
          if (refined && refined !== fastBrief) {
            const patched = this.db.updateTask(task.taskId, { voiceBrief: refined });
            if (patched) this.broadcast({ type: 'task.updated', task: patched });
          }
        })
        .catch(() => undefined);
    }
  }

  private async propagateContractChange(sourceChild: TaskRecord, updatedContractMd: string): Promise<void> {
    if (!sourceChild.parentTaskId) return;
    this.db.updateTask(sourceChild.parentTaskId, { sharedContractMd: updatedContractMd });
    const siblings = this.db
      .listChildTasks(sourceChild.parentTaskId)
      .filter((s) => s.taskId !== sourceChild.taskId && s.status === 'running');

    for (const sibling of siblings) {
      await this.followupTask({
        taskId: sibling.taskId,
        prompt: '共享接口契约已更新，请同步最新契约签名并保持兼容。',
        sourceChannel: sibling.sourceChannel,
        mode: 'steer',
        contractUpdateMd: updatedContractMd,
      }).catch(() => undefined);
    }
  }

  private async trySynthesizeParentDag(parentTaskId: string): Promise<void> {
    const rootTask = this.db.getTask(parentTaskId);
    if (!rootTask) return;
    const children = this.db.listChildTasks(parentTaskId);
    if (children.length === 0) return;

    const checklist = children.map((c) => ({
      title: c.title,
      status:
        c.status === 'done'
          ? ('done' as const)
          : c.status === 'failed'
            ? ('failed' as const)
            : ('in_progress' as const),
    }));

    const anyRunning = children.some(
      (c) => c.status === 'running' || c.status === 'queued_offline' || c.status === 'waiting_hitl',
    );
    if (anyRunning) {
      const progressMilestone = this.db.addMilestone({
        taskId: parentTaskId,
        phase: 'plan_updated',
        summaryText: `DAG 子任务进度：${children.filter((c) => c.status === 'done').length}/${children.length} 已完成`,
        checklist,
      });
      this.broadcast({ type: 'milestone.created', milestone: progressMilestone });
      return;
    }

    const synthesis = await this.brain.synthesizeDag(rootTask, children);
    const allDone = children.every((c) => c.status === 'done');

    // Aggregate produced/changed files across all parallel Git Worktree child tasks onto the parent DAG root
    const aggregatedFiles = children.flatMap((c) => c.diffStat?.files ?? []);
    const aggregatedDiffStat =
      aggregatedFiles.length > 0
        ? {
            filesChanged: aggregatedFiles.length,
            insertions: aggregatedFiles.reduce((acc, f) => acc + f.additions, 0),
            deletions: aggregatedFiles.reduce((acc, f) => acc + f.deletions, 0),
            files: aggregatedFiles,
          }
        : null;

    const finalRoot = this.db.updateTask(parentTaskId, {
      status: allDone ? 'done' : 'failed',
      finalSummaryMd: synthesis.summaryMd,
      voiceBrief: synthesis.voiceBrief,
      diffStat: aggregatedDiffStat,
    })!;

    const doneMilestone = this.db.addMilestone({
      taskId: parentTaskId,
      phase: 'completed',
      summaryText: synthesis.voiceBrief,
      checklist,
    });

    this.broadcast({ type: 'task.updated', task: finalRoot });
    this.broadcast({ type: 'milestone.created', milestone: doneMilestone });

    for (const listener of this.completionListeners) {
      await listener(finalRoot, doneMilestone.id);
    }
  }

  private async sendTaskDispatchToNode(
    task: TaskRecord,
    project: ProjectRecord,
    agentKind: AgentKind,
    forceWorktree: boolean,
    overridePrompt?: string,
    collaborative?: boolean,
    explicitAgent: boolean = false,
    attachments?: TaskAttachmentPayload[],
  ): Promise<void> {
    const projectLocalId = project.projectId.includes(':')
      ? project.projectId.split(':').slice(1).join(':')
      : project.projectId;

    const sessionPlan = this.sessions.resolveForNewTask();
    const payload: TaskDispatchParams = {
      taskId: task.taskId,
      parentTaskId: task.parentTaskId,
      projectId: project.projectId,
      projectLocalId,
      agentKind,
      title: task.title,
      prompt: overridePrompt ?? task.prompt ?? task.title,
      sharedContractMd: task.sharedContractMd ?? null,
      sharedAgentNotesMd: this.projectNotesReader(project.projectId, overridePrompt ?? task.prompt ?? task.title),
      source: task.sourceChannel,
      readOnly: task.sourceChannel === 'car' && /排查|看看|查询|检查|回测/.test(task.prompt ?? task.title),
      forceWorktree,
      collaborative: collaborative || Boolean(task.collaborative),
      explicitAgent,
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
    };

    try {
      const res = await this.nodeMux.sendRequest<TaskDispatchResult>(
        project.machineId,
        'task.dispatch',
        payload,
      );
      const assignedAgent = payload.collaborative ? res.managerAgent ?? agentKind : agentKind;
      this.nodeMux.bindSessionMachine(res.sessionRefId, project.machineId);
      this.sessions.recordDispatchedSession({
        sessionRefId: res.sessionRefId,
        taskId: task.taskId,
        agentKind: assignedAgent,
        nativeSessionId: res.nativeSessionId,
        worktreeCwd: res.worktreeCwd,
      });
      const updated = this.db.updateTask(task.taskId, {
        assignedAgent,
        status: 'running',
        diffStat: null,
      })!;
      const machine = this.db.getMachine(project.machineId);
      const machineLabel = machine?.displayName || project.machineId;
      const milestone = this.db.addMilestone({
        taskId: task.taskId,
        phase: 'dispatched',
        summaryText: `已派发至 ${machineLabel} · ${project.name} · ${assignedAgent}`,
      });
      this.broadcast({ type: 'task.updated', task: updated });
      this.broadcast({ type: 'milestone.created', milestone });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (!this.nodeMux.isMachineOnline(project.machineId) || /offline|disconnected/i.test(errMsg)) {
        const queued = this.db.updateTask(task.taskId, { status: 'queued_offline' })!;
        this.broadcast({ type: 'task.updated', task: queued });
      } else {
        const failed = this.db.updateTask(task.taskId, {
          status: 'failed',
          finalSummaryMd: `派发失败：${errMsg}`,
          voiceBrief: '客户端派发失败，请检查驱动状态。',
        })!;
        const milestone = this.db.addMilestone({
          taskId: task.taskId,
          phase: 'completed',
          summaryText: `派发异常：${errMsg}`,
        });
        this.broadcast({ type: 'task.updated', task: failed });
        this.broadcast({ type: 'milestone.created', milestone });
        throw err;
      }
    }
    void sessionPlan;
  }

  private requireProject(projectId: string): ProjectRecord {
    const project = this.db.getProject(projectId);
    if (!project) {
      throw new Error(`Project '${projectId}' is not registered in D.va Hub`);
    }
    return project;
  }
}
