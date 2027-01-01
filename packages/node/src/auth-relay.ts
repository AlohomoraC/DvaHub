import { generateKeyPairSync, privateDecrypt, createDecipheriv } from 'node:crypto';
import type { AgentDriver, AuthStart, AuthEvent, AuthSubmission } from '@dva/protocol';

interface Pending {
  agent: string;
  controller: AbortController;
  submit?: (data: AuthSubmission) => void;
}

export class ClientAuth {
  private sessions = new Map<string, Pending>();

  constructor(private emit: (event: AuthEvent) => void) {}

  start({ id, agentKind, expiresAt }: AuthStart, driver?: AgentDriver) {
    const ttl = Math.min(300_000, expiresAt - Date.now());
    if (!driver?.startAuth || !(ttl > 0) || this.sessions.has(id) ||
        [...this.sessions.values()].some(s => s.agent === agentKind)) return false;
    const controller = new AbortController();
    const { signal } = controller;
    const session: Pending = { agent: agentKind, controller };
    this.sessions.set(id, session);
    const timeout = setTimeout(() => this.cancel(id), ttl);
    const finish = (ok: boolean) => {
      clearTimeout(timeout);
      if (this.sessions.get(id) !== session) return;
      this.sessions.delete(id);
      controller.abort();
      this.emit({ id, ok });
    };
    void Promise.resolve().then(() => driver.startAuth!({
      signal,
      challenge: async challenge => {
        signal.throwIfAborted();
        const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
        const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
        if (challenge.mode === 'device') {
          this.emit({ id, challenge, publicKey });
          return '';
        }
        return new Promise<string>((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true });
          session.submit = data => {
            const key = privateDecrypt({ key: pair.privateKey, oaepHash: 'sha256' }, Buffer.from(data.wrapped, 'base64'));
            const bytes = Buffer.from(data.ciphertext, 'base64');
            const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(data.iv, 'base64'));
            decipher.setAuthTag(bytes.subarray(-16));
            const value = Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]).toString();
            if (!value || value.length > 8192 || signal.aborted) throw new Error('Invalid submission');
            resolve(value);
          };
          this.emit({ id, challenge, publicKey });
        });
      },
    })).then(finish, () => finish(false));
    return true;
  }

  submit(data: AuthSubmission) {
    const session = this.sessions.get(data.id);
    if (!session?.submit) return false;
    const submit = session.submit;
    delete session.submit;
    try { submit(data); return true; }
    catch { this.cancel(data.id); return false; }
  }

  cancel(id: string) {
    const session = this.sessions.get(id);
    this.sessions.delete(id);
    session?.controller.abort();
  }

  close() {
    for (const id of this.sessions.keys()) this.cancel(id);
  }
}
