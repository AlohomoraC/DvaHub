import type http from 'node:http';
import type { StreamChunkParams } from '@dva/protocol';

interface SseFrame {
  id: number;
  event: string;
  dataJson: string;
}

/**
 * Named-Frame SSE Broker with `Last-Event-ID` Replay & On-Demand Session Stream Multiplexing.
 * Designed as the primary real-time transport for both Phase 1 Web Console and Phase 2 Native iOS App.
 */
export class NamedSseBroker {
  private seq = 1;
  private readonly ringBuffer: SseFrame[] = [];
  private readonly maxBufferSize = 250;
  private readonly sessionHistory = new Map<string, StreamChunkParams[]>();
  private readonly maxSessionHistoryChunks = 80;
  private readonly maxTrackedSessions = 60;
  private readonly globalClients = new Set<http.ServerResponse>();
  private readonly sessionClients = new Map<string, Set<http.ServerResponse>>();
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly onFirstSessionSubscriber?: (sessionRefId: string) => void,
    private readonly onLastSessionSubscriber?: (sessionRefId: string) => void,
  ) {}

  startHeartbeat(intervalMs: number = 15_000): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      const commentFrame = `: heartbeat ${Date.now()}\n\n`;
      for (const client of Array.from(this.globalClients)) {
        if (!this.safeWrite(client, commentFrame)) {
          this.globalClients.delete(client);
        }
      }
      for (const [sessionRefId, set] of Array.from(this.sessionClients.entries())) {
        for (const client of Array.from(set)) {
          if (!this.safeWrite(client, commentFrame)) {
            set.delete(client);
          }
        }
        if (set.size === 0) {
          this.sessionClients.delete(sessionRefId);
          this.onLastSessionSubscriber?.(sessionRefId);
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

  subscribeGlobal(req: http.IncomingMessage, res: http.ServerResponse, lastEventId?: number): void {
    req.socket?.setKeepAlive?.(true, 15_000);
    res.setTimeout?.(0);
    this.writeSseHeaders(res);
    this.globalClients.add(res);

    const cleanup = () => {
      this.globalClients.delete(res);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);

    if (
      !this.safeWrite(
        res,
        this.formatFrame({
          id: this.seq,
          event: 'connected',
          dataJson: JSON.stringify({ time: Date.now(), currentSeq: this.seq }),
        }),
      )
    ) {
      cleanup();
      return;
    }

    if (lastEventId !== undefined && Number.isFinite(lastEventId)) {
      for (const frame of this.ringBuffer) {
        if (frame.id > lastEventId) {
          if (!this.safeWrite(res, this.formatFrame(frame))) {
            cleanup();
            return;
          }
        }
      }
    }
  }

  subscribeSessionStream(
    sessionRefId: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void {
    req.socket?.setKeepAlive?.(true, 15_000);
    res.setTimeout?.(0);
    this.writeSseHeaders(res);
    let set = this.sessionClients.get(sessionRefId);
    const wasEmpty = !set || set.size === 0;
    if (!set) {
      set = new Set();
      this.sessionClients.set(sessionRefId, set);
    }
    set.add(res);

    const cleanup = () => {
      const currentSet = this.sessionClients.get(sessionRefId);
      if (!currentSet || !currentSet.has(res)) return;
      currentSet.delete(res);
      if (currentSet.size === 0) {
        this.sessionClients.delete(sessionRefId);
        this.onLastSessionSubscriber?.(sessionRefId);
      }
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);

    if (
      !this.safeWrite(
        res,
        `event: subscribed\ndata: ${JSON.stringify({ sessionRefId, time: Date.now() })}\n\n`,
      )
    ) {
      cleanup();
      return;
    }

    const buffered = this.sessionHistory.get(sessionRefId);
    if (buffered && buffered.length > 0) {
      for (const chunk of buffered) {
        if (!this.safeWrite(res, `event: ${chunk.stream}\ndata: ${JSON.stringify(chunk)}\n\n`)) {
          cleanup();
          return;
        }
      }
    }

    if (wasEmpty) {
      this.onFirstSessionSubscriber?.(sessionRefId);
    }
  }

  publishNamedEvent(eventName: string, payload: unknown, recordInReplayBuffer: boolean = true): number {
    const id = ++this.seq;
    const frame: SseFrame = {
      id,
      event: eventName,
      dataJson: JSON.stringify(payload),
    };
    if (recordInReplayBuffer) {
      this.ringBuffer.push(frame);
      if (this.ringBuffer.length > this.maxBufferSize) {
        this.ringBuffer.shift();
      }
    }

    const wire = this.formatFrame(frame);
    for (const client of Array.from(this.globalClients)) {
      if (!this.safeWrite(client, wire)) {
        this.globalClients.delete(client);
      }
    }
    return id;
  }

  publishSessionChunk(chunk: StreamChunkParams): void {
    let history = this.sessionHistory.get(chunk.sessionRefId);
    if (!history) {
      if (this.sessionHistory.size >= this.maxTrackedSessions) {
        const oldestKey = this.sessionHistory.keys().next().value;
        if (oldestKey) this.sessionHistory.delete(oldestKey);
      }
      history = [];
      this.sessionHistory.set(chunk.sessionRefId, history);
    }
    history.push(chunk);
    if (history.length > this.maxSessionHistoryChunks) {
      history.shift();
    }

    const set = this.sessionClients.get(chunk.sessionRefId);
    if (!set || set.size === 0) return;
    const wire = `event: ${chunk.stream}\ndata: ${JSON.stringify(chunk)}\n\n`;
    for (const client of Array.from(set)) {
      if (!this.safeWrite(client, wire)) {
        set.delete(client);
      }
    }
    if (set.size === 0) {
      this.sessionClients.delete(chunk.sessionRefId);
      this.onLastSessionSubscriber?.(chunk.sessionRefId);
    }
  }

  hasSessionSubscribers(sessionRefId: string): boolean {
    return (this.sessionClients.get(sessionRefId)?.size ?? 0) > 0;
  }

  closeAll(): void {
    this.stopHeartbeat();
    for (const c of this.globalClients) c.end();
    this.globalClients.clear();
    for (const set of this.sessionClients.values()) {
      for (const c of set) c.end();
    }
    this.sessionClients.clear();
  }

  private safeWrite(client: http.ServerResponse, chunk: string): boolean {
    if (client.writableEnded || client.destroyed) return false;
    try {
      client.write(chunk);
      return true;
    } catch {
      return false;
    }
  }

  private writeSseHeaders(res: http.ServerResponse): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
  }

  private formatFrame(frame: SseFrame): string {
    return `id: ${frame.id}\nevent: ${frame.event}\ndata: ${frame.dataJson}\n\n`;
  }
}
