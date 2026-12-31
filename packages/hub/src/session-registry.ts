import crypto from 'node:crypto';
import type { AgentKind, AgentSessionRecord } from '@dva/protocol';
import type { HubDatabase } from './db.js';

export interface SessionResolutionPlan {
  sessionRefId: string;
  existingSession: AgentSessionRecord | null;
  followupMode: 'new' | 'resume' | 'steer' | 'fork';
}

/**
 * Module 4: Session Registry (Architecture Section 3.4)
 * Enforces the 3 anti-contamination rules:
 * 1. Same-task follow-up/rework -> reuse `native_session_id` (`steer` if running, `resume` if idle/done)
 * 2. Independent new task (even repetitive alerts/backtests) -> ALWAYS create brand-new session
 * 3. Branch exploration -> `fork` existing session into a new `sessionRefId`
 */
export class SessionRegistry {
  constructor(private readonly db: HubDatabase) {}

  allocateNewSessionId(): string {
    return `sess_${crypto.randomUUID().slice(0, 12)}`;
  }

  resolveForNewTask(): SessionResolutionPlan {
    return {
      sessionRefId: this.allocateNewSessionId(),
      existingSession: null,
      followupMode: 'new',
    };
  }

  resolveForFollowup(
    taskId: string,
    requestedMode?: 'resume' | 'steer' | 'fork',
  ): SessionResolutionPlan {
    const latest = this.db.getLatestSessionForTask(taskId);
    if (!latest) {
      return this.resolveForNewTask();
    }

    if (requestedMode === 'fork') {
      return {
        sessionRefId: this.allocateNewSessionId(),
        existingSession: latest,
        followupMode: 'fork',
      };
    }

    const mode: 'resume' | 'steer' =
      requestedMode ?? (latest.status === 'running' ? 'steer' : 'resume');

    return {
      sessionRefId: latest.sessionRefId,
      existingSession: latest,
      followupMode: mode,
    };
  }

  recordDispatchedSession(input: {
    sessionRefId: string;
    taskId: string;
    agentKind: AgentKind;
    nativeSessionId: string;
    worktreeCwd: string;
  }): AgentSessionRecord {
    return this.db.upsertSession({
      sessionRefId: input.sessionRefId,
      taskId: input.taskId,
      agentKind: input.agentKind,
      nativeSessionId: input.nativeSessionId,
      worktreeCwd: input.worktreeCwd,
      status: 'running',
    });
  }
}
