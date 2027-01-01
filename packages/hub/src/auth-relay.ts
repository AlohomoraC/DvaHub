import { randomUUID } from 'node:crypto';
import type { AuthEvent, AuthSession, AuthSubmission } from '@dva/protocol';
import type { NodeMultiplexer } from './node-mux.js';

type Entry = { owner: string; session: AuthSession; timer: NodeJS.Timeout };
const active = (s: AuthSession) => ['starting', 'waiting', 'checking'].includes(s.status);

export class AuthRelay {
  private entries = new Map<string, Entry>();

  constructor(private mux: Pick<NodeMultiplexer, 'sendRequest'>,
    private changed: (session: AuthSession) => void) {}

  get(owner: string, id: string) {
    const entry = this.entries.get(id);
    if (!entry || entry.owner !== owner) return;
    if (active(entry.session) && Date.now() >= entry.session.expiresAt) this.finish(entry.session, 'expired');
    return entry.session;
  }

  start(owner: string, machineId: string, agentKind: string, threadId: string) {
    for (const { session } of this.entries.values()) {
      if (session.machineId === machineId && session.agentKind === agentKind && active(session)) return;
    }
    const id = randomUUID();
    const expiresAt = Date.now() + 300_000;
    const session: AuthSession = { id, threadId, machineId, agentKind, expiresAt, status: 'starting' };
    const timer = setTimeout(() => this.finish(session, 'expired'), 300_000).unref();
    this.entries.set(id, { owner, session, timer });
    void this.mux.sendRequest(machineId, 'auth.start', { id, agentKind, expiresAt })
      .then(ok => { if (ok !== true) this.finish(session, 'failed'); })
      .catch(() => this.finish(session, 'failed'));
    return session;
  }

  receive(machineId: string, event: AuthEvent) {
    const s = this.entries.get(event?.id)?.session;
    if (!s || machineId !== s.machineId || !active(s)) return;
    if (Date.now() >= s.expiresAt) return this.finish(s, 'expired');
    if ('ok' in event) {
      const ready = s.status === 'checking' || s.challenge?.mode === 'device';
      this.finish(s, ready && event.ok === true ? 'done' : 'failed');
      return;
    }
    if (s.status !== 'starting' || !event.challenge || typeof event.publicKey !== 'string'
        || JSON.stringify(event).length > 16384) return this.finish(s, 'failed');
    s.status = 'waiting';
    s.challenge = event.challenge;
    s.publicKey = event.publicKey;
    this.changed(s);
  }

  async submit(owner: string, data: AuthSubmission) {
    const s = this.get(owner, data.id);
    if (s?.status !== 'waiting' || s.challenge?.mode === 'device') return false;
    const { id, iv, wrapped, ciphertext } = data;
    if (![iv, wrapped, ciphertext].every(v => typeof v === 'string' && /^[a-zA-Z0-9+/]+=*$/.test(v))) return false;
    s.status = 'checking';
    delete s.challenge;
    delete s.publicKey;
    this.changed(s);
    const ok = await this.mux.sendRequest(s.machineId, 'auth.submit', { id, iv, wrapped, ciphertext })
      .catch(() => false);
    if (ok !== true) this.finish(s, 'failed');
    return ok === true;
  }

  offline(machineId: string) {
    for (const { session } of this.entries.values()) {
      if (session.machineId === machineId) this.finish(session, 'offline');
    }
  }

  private finish(s: AuthSession, status: AuthSession['status']) {
    if (!active(s)) return;
    s.status = status;
    delete s.challenge;
    delete s.publicKey;
    const entry = this.entries.get(s.id)!;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => this.entries.delete(s.id), 3600_000).unref();
    if (status === 'failed' || status === 'expired') {
      void this.mux.sendRequest(s.machineId, 'auth.cancel', { id: s.id }).catch(() => {});
    }
    this.changed(s);
  }
}
