export type AuthChallenge =
  | { mode: 'oauth'; authUrl: string; callbackPort: number }
  | { mode: 'device'; authUrl?: string; deviceCode?: string; qrPayload?: string }
  | { mode: 'key' };

export interface AuthContext {
  signal: AbortSignal;
  challenge(value: AuthChallenge): Promise<string>;
}

export interface AuthStart {
  id: string;
  agentKind: string;
  expiresAt: number;
}

export interface AuthSubmission {
  id: string;
  wrapped: string;
  iv: string;
  ciphertext: string;
}

export type AuthEvent =
  | { id: string; challenge: AuthChallenge; publicKey: string }
  | { id: string; ok: boolean };

export interface AuthSession extends AuthStart {
  threadId: string;
  machineId: string;
  status: 'starting' | 'waiting' | 'checking' | 'done' | 'failed' | 'expired' | 'offline';
  challenge?: AuthChallenge;
  publicKey?: string;
}
