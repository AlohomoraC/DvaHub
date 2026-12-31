import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  createRpcError,
  createRpcRequest,
  createRpcResponse,
  expandHomePath,
  isRpcNotification,
  isRpcRequest,
  isRpcResponse,
  type AgentDriver,
  type AgentKind,
  type ChecklistItem,
  type DriverCapabilityDescriptor,
  type DriverHealthReport,
  type DriverStartTurnInput,
  type DriverTurnCallbacks,
  type DriverTurnResult,
  type ExternalRuntimeHelloParams,
  type ExternalRuntimeInteractionAskParams,
  type ExternalRuntimeStartParams,
  type JsonRpcMessage,
  type StreamChannelKind,
} from '@dva/protocol';

interface ConnectedExternalClient {
  socket: net.Socket;
  hello: ExternalRuntimeHelloParams;
  pendingRpc: Map<
    string,
    { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >;
}

interface ActiveExternalTurn {
  sessionRefId: string;
  callbacks: DriverTurnCallbacks;
  resolveTurn: (result: DriverTurnResult) => void;
  rejectTurn: (err: Error) => void;
}

/**
 * Wraps an external process connected over `~/.dva/runtime.sock` into a standard `AgentDriver`.
 */
export class ExternalSocketAgentDriver implements AgentDriver {
  public readonly agentKind: AgentKind;

  constructor(
    agentKind: AgentKind,
    private readonly host: ExternalSocketRuntimeHost,
  ) {
    this.agentKind = agentKind;
  }

  async getDescriptor(): Promise<DriverCapabilityDescriptor> {
    const client = this.host.getClient(this.agentKind);
    return {
      agentKind: this.agentKind,
      enabled: true,
      healthy: Boolean(client),
      supportsResume: client?.hello.supportsResume ?? true,
      supportsSteer: client?.hello.supportsSteer ?? true,
      supportsFork: client?.hello.supportsFork ?? false,
      supportsNativePlan: client?.hello.supportsNativePlan ?? true,
      voiceAliases: client?.hello.voiceAliases ?? [String(this.agentKind)],
      capabilitiesTags: client?.hello.capabilitiesTags ?? ['external'],
      version: client?.hello.version,
    };
  }

  async doctor(): Promise<DriverHealthReport> {
    const client = this.host.getClient(this.agentKind);
    return {
      healthy: Boolean(client),
      version: client?.hello.version,
      authenticated: Boolean(client),
      detail: client
        ? `Connected via ${this.host.socketPath} (v${client.hello.version || '0.1.0'})`
        : `Waiting for external agent '${this.agentKind}' on ${this.host.socketPath}`,
    };
  }

  async runTurn(input: DriverStartTurnInput): Promise<DriverTurnResult> {
    return this.host.executeTurnOnClient(this.agentKind, input);
  }

  async interrupt(sessionRefId: string, nativeSessionId: string): Promise<boolean> {
    return this.host.interruptOnClient(this.agentKind, sessionRefId, nativeSessionId);
  }
}

/**
 * Architecture Section 4.2.6: `~/.dva/runtime.sock` (`0600` line-delimited JSON-RPC 2.0)
 * Allows any 3rd-party process or DSH Cordis bridge plugin to register as a full D.va AgentDriver.
 */
export class ExternalSocketRuntimeHost {
  public readonly socketPath: string;
  private server: net.Server | null = null;
  private readonly clients = new Map<string, ConnectedExternalClient>();
  private readonly drivers = new Map<string, ExternalSocketAgentDriver>();
  private readonly activeTurns = new Map<string, ActiveExternalTurn>();
  private readonly registrationListeners = new Set<(driver: ExternalSocketAgentDriver) => void>();

  constructor(socketPathInput: string = '~/.dva/runtime.sock') {
    this.socketPath = expandHomePath(socketPathInput);
  }

  onDriverRegistered(listener: (driver: ExternalSocketAgentDriver) => void): () => void {
    this.registrationListeners.add(listener);
    return () => this.registrationListeners.delete(listener);
  }

  getClient(agentKind: string): ConnectedExternalClient | undefined {
    return this.clients.get(agentKind);
  }

  getDriver(agentKind: string): ExternalSocketAgentDriver | undefined {
    return this.drivers.get(agentKind);
  }

  listConnectedDescriptors(): DriverCapabilityDescriptor[] {
    const out: DriverCapabilityDescriptor[] = [];
    for (const [kind, client] of this.clients.entries()) {
      out.push({
        agentKind: kind,
        enabled: true,
        healthy: !client.socket.destroyed,
        supportsResume: client.hello.supportsResume ?? true,
        supportsSteer: client.hello.supportsSteer ?? true,
        supportsFork: client.hello.supportsFork ?? false,
        supportsNativePlan: client.hello.supportsNativePlan ?? true,
        voiceAliases: client.hello.voiceAliases ?? [kind],
        capabilitiesTags: client.hello.capabilitiesTags ?? ['external'],
        version: client.hello.version,
      });
    }
    return out;
  }

  async waitForAgentConnection(agentKind: string, timeoutMs: number = 12_000): Promise<boolean> {
    if (this.clients.has(agentKind)) return true;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        unsub();
        resolve(false);
      }, timeoutMs);
      const unsub = this.onDriverRegistered((drv) => {
        if (drv.agentKind === agentKind) {
          clearTimeout(timer);
          unsub();
          resolve(true);
        }
      });
    });
  }

  async start(): Promise<void> {
    if (this.server) return;
    fs.mkdirSync(path.dirname(this.socketPath), { recursive: true, mode: 0o700 });
    if (fs.existsSync(this.socketPath)) {
      fs.unlinkSync(this.socketPath);
    }

    this.server = net.createServer((socket) => this.handleConnection(socket));
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.socketPath, () => {
        try {
          fs.chmodSync(this.socketPath, 0o600);
        } catch {
          // Ignore chmod unsupported errors
        }
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    for (const client of this.clients.values()) {
      for (const p of client.pendingRpc.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('Runtime host stopping'));
      }
      client.socket.destroy();
    }
    this.clients.clear();

    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
    if (fs.existsSync(this.socketPath)) {
      try {
        fs.unlinkSync(this.socketPath);
      } catch {
        // Ignore
      }
    }
  }

  async executeTurnOnClient(
    agentKind: string,
    input: DriverStartTurnInput,
  ): Promise<DriverTurnResult> {
    const client = this.clients.get(agentKind);
    if (!client || client.socket.destroyed) {
      throw new Error(`External agent '${agentKind}' is not connected to ${this.socketPath}`);
    }

    const turnCompletion = new Promise<DriverTurnResult>((resolve, reject) => {
      this.activeTurns.set(input.sessionRefId, {
        sessionRefId: input.sessionRefId,
        callbacks: input.callbacks,
        resolveTurn: resolve,
        rejectTurn: reject,
      });
    });

    const method = input.mode && input.mode !== 'new' ? 'session.send' : 'session.start';
    const startParams: ExternalRuntimeStartParams = {
      taskId: input.taskId,
      sessionRefId: input.sessionRefId,
      nativeSessionId: input.nativeSessionId,
      cwd: input.cwd,
      prompt: this.composePromptWithContext(input),
      handoffMd: input.handoffMd,
      sharedContractMd: input.sharedContractMd,
      mode: input.mode ?? 'new',
    };

    try {
      const ack = (await this.sendRpcToClient(client, method, startParams, 30_000)) as {
        accepted?: boolean;
        immediateResult?: DriverTurnResult;
      };
      if (ack?.immediateResult) {
        this.activeTurns.delete(input.sessionRefId);
        return ack.immediateResult;
      }
      return await turnCompletion;
    } catch (err) {
      this.activeTurns.delete(input.sessionRefId);
      throw err;
    }
  }

  async interruptOnClient(
    agentKind: string,
    sessionRefId: string,
    nativeSessionId: string,
  ): Promise<boolean> {
    const client = this.clients.get(agentKind);
    if (!client || client.socket.destroyed) return false;
    const active = this.activeTurns.get(sessionRefId);
    if (active) {
      this.activeTurns.delete(sessionRefId);
      active.resolveTurn({
        nativeSessionId,
        status: 'parked',
        finalSummaryMd: '会话已按指令中断。',
      });
    }
    await this.sendRpcToClient(client, 'session.interrupt', { sessionRefId, nativeSessionId }, 5000).catch(
      () => undefined,
    );
    return true;
  }

  private composePromptWithContext(input: DriverStartTurnInput): string {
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

  private handleConnection(socket: net.Socket): void {
    let registeredAgentKind: string | null = null;
    let buffer = '';

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let newlineIdx: number;
      while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        if (!line) continue;
        void this.handleLine(socket, line, (kind) => {
          registeredAgentKind = kind;
        }, () => registeredAgentKind);
      }
    });

    socket.on('close', () => {
      if (registeredAgentKind) {
        const current = this.clients.get(registeredAgentKind);
        if (current?.socket === socket) {
          this.clients.delete(registeredAgentKind);
        }
      }
    });
  }

  private async handleLine(
    socket: net.Socket,
    line: string,
    setKind: (k: string) => void,
    getKind: () => string | null,
  ): Promise<void> {
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(line) as JsonRpcMessage;
    } catch {
      socket.write(JSON.stringify(createRpcError(null, -32700, 'Invalid JSON')) + '\n');
      return;
    }

    if (isRpcRequest(msg)) {
      if (msg.method === 'runtime.hello') {
        const hello = msg.params as ExternalRuntimeHelloParams;
        const kind = String(hello.agentKind || 'external');
        setKind(kind);

        const client: ConnectedExternalClient = {
          socket,
          hello,
          pendingRpc: new Map(),
        };
        this.clients.set(kind, client);

        let drv = this.drivers.get(kind);
        if (!drv) {
          drv = new ExternalSocketAgentDriver(kind, this);
          this.drivers.set(kind, drv);
        }
        socket.write(JSON.stringify(createRpcResponse(msg.id, { accepted: true })) + '\n');

        for (const listener of this.registrationListeners) {
          listener(drv);
        }
        return;
      }

      if (msg.method === 'interaction.ask') {
        const ask = msg.params as ExternalRuntimeInteractionAskParams;
        const active = this.activeTurns.get(ask.sessionRefId);
        if (!active) {
          socket.write(
            JSON.stringify(createRpcError(msg.id, -32004, `Unknown sessionRefId ${ask.sessionRefId}`)) + '\n',
          );
          return;
        }
        const decision = await active.callbacks.onRequestInteraction({
          kind: ask.kind,
          riskLevel: ask.riskLevel,
          payload: ask.payload,
        });
        socket.write(JSON.stringify(createRpcResponse(msg.id, { decision })) + '\n');
        return;
      }

      socket.write(JSON.stringify(createRpcError(msg.id, -32601, `Unknown method ${msg.method}`)) + '\n');
      return;
    }

    if (isRpcNotification(msg)) {
      const p = (msg.params ?? {}) as Record<string, unknown>;
      const sessionRefId = String(p.sessionRefId ?? '');
      const active = this.activeTurns.get(sessionRefId);
      if (!active) return;

      switch (msg.method) {
        case 'session.plan':
          active.callbacks.onNativePlanUpdated(
            (p.steps as ChecklistItem[]) ?? [],
            typeof p.explanation === 'string' ? p.explanation : undefined,
          );
          break;
        case 'session.activity':
          active.callbacks.onToolActivity(String(p.summary ?? ''));
          break;
        case 'session.stream':
          active.callbacks.onStreamChunk(
            (p.stream as StreamChannelKind) || 'stdout',
            String(p.chunk ?? ''),
          );
          break;
        case 'session.result': {
          this.activeTurns.delete(sessionRefId);
          active.resolveTurn({
            nativeSessionId: String(p.nativeSessionId || sessionRefId),
            status: (p.status as 'done' | 'failed' | 'parked') || 'done',
            finalSummaryMd: String(p.finalSummaryMd || '任务已完成。'),
            errorMessage: p.errorMessage ? String(p.errorMessage) : null,
          });
          break;
        }
        default:
          break;
      }
      return;
    }

    if (isRpcResponse(msg)) {
      const kind = getKind();
      if (!kind) return;
      const client = this.clients.get(kind);
      const pending = client?.pendingRpc.get(String(msg.id));
      if (pending) {
        clearTimeout(pending.timer);
        client!.pendingRpc.delete(String(msg.id));
        if ('error' in msg) {
          pending.reject(new Error(msg.error.message));
        } else {
          pending.resolve(msg.result);
        }
      }
    }
  }

  private sendRpcToClient(
    client: ConnectedExternalClient,
    method: string,
    params: unknown,
    timeoutMs: number,
  ): Promise<unknown> {
    const id = `ext_${crypto.randomUUID().slice(0, 12)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        client.pendingRpc.delete(id);
        reject(new Error(`External socket RPC '${method}' timed out`));
      }, timeoutMs);
      client.pendingRpc.set(id, { resolve, reject, timer });
      client.socket.write(JSON.stringify(createRpcRequest(id, method, params)) + '\n');
    });
  }
}
