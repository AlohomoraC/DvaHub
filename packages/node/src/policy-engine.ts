import crypto from 'node:crypto';
import {
  globMatchCommand,
  type ChannelKind,
  type DriverInteractionRequest,
  type EventInteractionParams,
  type HitlPolicyConfig,
  type InteractionDecision,
  type RiskLevel,
} from '@dva/protocol';

interface PendingLocalInteraction {
  interactionId: string;
  taskId: string;
  sessionRefId: string;
  resolve: (decision: InteractionDecision) => void;
}

/**
 * Architecture Section 4.2.5: 3-Tier Client Policy Filter & Remote OAuth Forwarder
 * - Tier 1: Millisecond local auto-approval for `hitl_policy.auto_approve_commands`
 *           (unless matched by `require_approval` like `git push*` or `rm -rf *`).
 * - Tier 2: Suspends local Promise handle and emits `event.interaction` to Hub
 *           (attaching `deferForDriving: true` when `source === 'car'`).
 * - Tier 3: Detects expired CLI/MCP OAuth URLs in tool output and forwards `oauth_action` to mobile/Web.
 */
export class LocalPolicyEngine {
  private readonly pending = new Map<string, PendingLocalInteraction>();

  constructor(private readonly sendInteractionToHub: (params: EventInteractionParams) => Promise<void>) {}

  evaluateCommandTier1(
    command: string,
    policy: HitlPolicyConfig,
  ): { autoApproved: boolean; riskLevel: RiskLevel } {
    if (globMatchCommand(command, policy.require_approval)) {
      return { autoApproved: false, riskLevel: 'high' };
    }
    if (globMatchCommand(command, policy.auto_approve_commands)) {
      return { autoApproved: true, riskLevel: 'low' };
    }
    const isDestructive = /\b(rm\s+-rf|git\s+push|git\s+reset\s+--hard|sudo|drop\s+table|curl\s+.*-X\s+POST)\b/i.test(
      command,
    );
    return {
      autoApproved: false,
      riskLevel: isDestructive ? 'high' : 'medium',
    };
  }

  async handleDriverInteraction(input: {
    taskId: string;
    sessionRefId: string;
    source: ChannelKind;
    policy: HitlPolicyConfig;
    request: DriverInteractionRequest;
  }): Promise<InteractionDecision> {
    if (input.request.kind === 'command_approval') {
      const cmd = String(input.request.payload.command ?? '');
      const tier1 = this.evaluateCommandTier1(cmd, input.policy);
      if (tier1.autoApproved) {
        return { action: 'allow', comment: 'Auto-approved by Tier-1 local policy' };
      }
      input.request.riskLevel = tier1.riskLevel;
    }

    const interactionId = `hitl_${crypto.randomUUID().slice(0, 12)}`;
    const deferForDriving = input.source === 'car' && input.request.riskLevel !== 'low';

    const decisionPromise = new Promise<InteractionDecision>((resolve) => {
      this.pending.set(interactionId, {
        interactionId,
        taskId: input.taskId,
        sessionRefId: input.sessionRefId,
        resolve,
      });
    });

    await this.sendInteractionToHub({
      interactionId,
      taskId: input.taskId,
      sessionRefId: input.sessionRefId,
      kind: input.request.kind,
      riskLevel: input.request.riskLevel,
      payload: input.request.payload,
      deferForDriving,
      timestamp: Date.now(),
    });

    return decisionPromise;
  }

  /**
   * Tier 3: Inspects CLI output chunks for non-blocking OAuth device/authorize URLs
   * and pushes `oauth_action` to mobile/Web for remote scan & continuation.
   */
  detectAndForwardOAuthUrl(input: {
    taskId: string;
    sessionRefId: string;
    provider: string;
    outputChunk: string;
  }): boolean {
    const match = input.outputChunk.match(
      /https?:\/\/[^\s"'<>]*(?:oauth|authorize|device|login)[^\s"'<>]*/i,
    );
    if (!match) return false;

    const authUrl = match[0];
    const interactionId = `oauth_${crypto.randomUUID().slice(0, 10)}`;
    void this.sendInteractionToHub({
      interactionId,
      taskId: input.taskId,
      sessionRefId: input.sessionRefId,
      kind: 'oauth_action',
      riskLevel: 'medium',
      payload: {
        provider: input.provider,
        authUrl,
        instructions: `检测到本地 ${input.provider} 登录态需续期，请在手机或电脑打开链接完成授权。`,
      },
      timestamp: Date.now(),
    });
    return true;
  }

  resolveInteraction(interactionId: string, decision: InteractionDecision): boolean {
    const handle = this.pending.get(interactionId);
    if (!handle) return false;
    this.pending.delete(interactionId);
    handle.resolve(decision);
    return true;
  }

  cancelSessionInteractions(sessionRefId: string): void {
    for (const [id, handle] of this.pending.entries()) {
      if (handle.sessionRefId === sessionRefId) {
        this.pending.delete(id);
        handle.resolve({ action: 'deny', comment: 'Session interrupted' });
      }
    }
  }
}
