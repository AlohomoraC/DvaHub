import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePrompt, relayCallback } from './workbuddy-auth.js';
import { ClientAuth } from './auth-relay.js';
import type { AgentDriver, AuthEvent } from '@dva/protocol';

test('accept only trusted OAuth origins with a pinned loopback path and state', () => {
  const auth = 'https://www.workbuddy.cn/login?redirect_uri=http%3A%2F%2Flocalhost%3A4567%2Fcallback&state=pin';
  assert.equal(parsePrompt(auth)?.challenge.mode, 'oauth');
  for (const link of [auth.replace('cn', 'cn.example.org'), auth.replace('localhost', 'example.org'),
    auth.replace('4567', '80'), auth.replace('callback', 'admin'), auth.replace('&state=pin', '')]) {
    assert.equal(parsePrompt(link), undefined);
  }
});

test('reject callback redirects, wrong state, duplicate fields and unpinned ports before fetch', async () => {
  const base = 'http://localhost:4567/callback?code=example&state=pin';
  for (const value of [base.replace('pin', 'other'), base.replace('4567', '5678'),
    base.replace('localhost', 'localhost@remote.example'), base.replace('callback', 'admin'),
    base + '&state=pin', base + '&code=second', base + '#fragment']) {
    assert.equal(await relayCallback(value, 4567, 'pin', new AbortController().signal), false);
  }
});

test('client drops expired, tampered and replayed submissions', async () => {
  const events: AuthEvent[] = [];
  const client = new ClientAuth(e => events.push(e));
  const request = { id: 'id', agentKind: 'fake', expiresAt: Date.now() - 1 };
  const driver = { startAuth: async ({ challenge }) => Boolean(await challenge({ mode: 'key' })) } as AgentDriver;
  assert.equal(client.start(request, driver), false);
  request.expiresAt += 30000;
  assert.ok(client.start(request, driver));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.length, 1);
  const forged = { id: 'id', wrapped: 'AAAA', iv: 'BBBB', ciphertext: 'CCCC' };
  assert.equal(client.submit(forged), false);
  assert.equal(client.submit(forged), false);
  client.close();
});
