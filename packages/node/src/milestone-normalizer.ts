import type { ChecklistItem, EventMilestoneParams } from '@dva/protocol';

/**
 * Architecture Section 4.2.4: Native Plan Extractor & 3-Second Sliding-Window Normalizer
 * - Immediately emits structured native plan updates (`update_plan`, `TodoWrite`, `update_steps`).
 * - Aggregates bursty tool calls (`read_file`, `grep`, `bash`) into a single 3-second window
 *   summary with zero LLM overhead and zero UI spam.
 */
export class MilestoneNormalizer {
  private readonly pendingActivities = new Map<
    string,
    {
      taskId: string;
      items: string[];
      timer: NodeJS.Timeout;
    }
  >();

  constructor(
    private readonly emitMilestone: (params: EventMilestoneParams) => void,
    private readonly windowMs: number = 3000,
  ) {}

  reportNativePlan(
    taskId: string,
    sessionRefId: string,
    steps: ChecklistItem[],
    explanation?: string,
  ): void {
    const inProgress = steps.find((s) => s.status === 'in_progress');
    const doneCount = steps.filter((s) => s.status === 'done').length;
    const summaryText =
      explanation?.trim() ||
      (inProgress
        ? `步骤进度 (${doneCount}/${steps.length})：正在执行「${inProgress.title}」`
        : `步骤计划已更新 (${doneCount}/${steps.length} 已完成)`);

    this.emitMilestone({
      taskId,
      sessionRefId,
      phase: 'plan_updated',
      summaryText,
      checklist: steps,
      timestamp: Date.now(),
    });
  }

  recordToolActivity(taskId: string, sessionRefId: string, activity: string): void {
    const trimmed = activity.trim();
    if (!trimmed) return;

    const existing = this.pendingActivities.get(sessionRefId);
    if (existing) {
      existing.items.push(trimmed);
      return;
    }

    const timer = setTimeout(() => {
      this.flushSession(sessionRefId);
    }, this.windowMs);
    timer.unref();

    this.pendingActivities.set(sessionRefId, {
      taskId,
      items: [trimmed],
      timer,
    });
  }

  flushSession(sessionRefId: string): void {
    const entry = this.pendingActivities.get(sessionRefId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pendingActivities.delete(sessionRefId);

    if (entry.items.length === 0) return;

    const unique = [...new Set(entry.items)];
    const preview = unique.slice(0, 3).join('；');
    const summaryText =
      entry.items.length === 1
        ? preview
        : `近 ${(this.windowMs / 1000).toFixed(0)} 秒聚合 ${entry.items.length} 项操作：${preview}${
            unique.length > 3 ? ' 等' : ''
          }`;

    this.emitMilestone({
      taskId: entry.taskId,
      sessionRefId,
      phase: 'activity',
      summaryText,
      timestamp: Date.now(),
    });
  }

  dispose(): void {
    for (const entry of this.pendingActivities.values()) {
      clearTimeout(entry.timer);
    }
    this.pendingActivities.clear();
  }
}
