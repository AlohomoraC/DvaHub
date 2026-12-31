import { exec } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import {
  expandHomePath,
  type AgentDriver,
  type DriverCapabilityDescriptor,
  type DriverHealthReport,
  type DriverStartTurnInput,
  type DriverTurnResult,
  type NodeDriverConfig,
} from '@dva/protocol';
import type { ExternalSocketRuntimeHost } from '@dva/driver-external-sock';

const execAsync = promisify(exec);

/**
 * Architecture Section 4.2.6: DeepSeek Harness (`dsh`) Driver
 * Bridges `dsh web` via D.va's Cordis plugin over `~/.dva/runtime.sock`.
 * Automatically triggers `wake_command` when DSH is asleep/offline and awaits handshake.
 */
export class DshHarnessDriver implements AgentDriver {
  public readonly agentKind = 'dsh' as const;

  constructor(
    private readonly config: NodeDriverConfig,
    private readonly externalHost: ExternalSocketRuntimeHost,
  ) {}

  async getDescriptor(): Promise<DriverCapabilityDescriptor> {
    const health = await this.doctor();
    return {
      agentKind: 'dsh',
      enabled: this.config.enabled,
      healthy: health.healthy,
      supportsResume: true,
      supportsSteer: true,
      supportsFork: false,
      supportsNativePlan: true,
      voiceAliases: this.config.voice_aliases ?? ['dsh', '深度求索'],
      capabilitiesTags: this.config.capabilities_tags ?? ['research', 'harness'],
      version: health.version,
    };
  }

  async doctor(): Promise<DriverHealthReport> {
    const client = this.externalHost.getClient('dsh');
    if (client) {
      return {
        healthy: true,
        version: client.hello.version || '0.1.0',
        authenticated: true,
        detail: `DSH Cordis plugin connected via ${this.externalHost.socketPath}`,
      };
    }

    const dshHome = expandHomePath(this.config.dsh_home || '~/.dsh');
    const exists = fs.existsSync(dshHome);
    return {
      healthy: exists || Boolean(this.config.wake_command),
      detail: exists
        ? `DSH home detected (${dshHome}); asleep until woken by '${this.config.wake_command || 'dsh web'}'`
        : `DSH currently offline (wake_command: ${this.config.wake_command || 'none'})`,
    };
  }

  async runTurn(input: DriverStartTurnInput): Promise<DriverTurnResult> {
    if (!this.externalHost.getClient('dsh')) {
      if (!this.config.wake_command) {
        throw new Error(`DSH is not connected to ${this.externalHost.socketPath} and no wake_command is configured`);
      }
      input.callbacks.onToolActivity('正在自动唤醒本地 DSH 服务...');
      await execAsync(this.config.wake_command, { timeout: 8000 }).catch(() => undefined);
      const connected = await this.externalHost.waitForAgentConnection('dsh', 12_000);
      if (!connected) {
        throw new Error(`DSH failed to connect to ${this.externalHost.socketPath} within 12s after wake_command`);
      }
    }

    return this.externalHost.executeTurnOnClient('dsh', input);
  }

  async interrupt(sessionRefId: string, nativeSessionId: string): Promise<boolean> {
    return this.externalHost.interruptOnClient('dsh', sessionRefId, nativeSessionId);
  }
}
