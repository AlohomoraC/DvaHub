import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { AntigravityConversationDriver } from './index.js';

it('runs simultaneous agy retries in distinct environments without changing the next turn', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-agy-network-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const binary = path.join(cwd, 'agy');
  fs.writeFileSync(binary, `#!/usr/bin/env node
const response = [process.env.HTTPS_PROXY || 'direct', process.argv.includes('--no-server')].join('/');
console.log(JSON.stringify({event:'result',result:{response}}));
`, { mode: 0o700 });
  const driver = new AntigravityConversationDriver({
    enabled: true, binary, voice_aliases: [], capabilities_tags: [], env: { HTTPS_PROXY: 'baseline' },
  });
  const run = async (sessionRefId: string, retryRoute?: string) => {
    const result = await driver.runTurn({
      taskId: sessionRefId, sessionRefId, cwd, retryRoute, prompt: 'probe', source: 'web',
      callbacks: {
        onNativePlanUpdated() {}, onToolActivity() {}, onStreamChunk() {},
        onRequestInteraction: async () => ({ action: 'deny' }),
      },
    });
    assert.equal(result.status, 'done');
    return result.finalSummaryMd;
  };
  const endpoint = 'http://127.0.0.1:29762';
  assert.deepEqual(await Promise.all([run('a', 'DIRECT'), run('b', endpoint), run('c')]),
    ['direct/true', endpoint + '/true', 'baseline/false']);
  assert.equal(await run('d'), 'baseline/false');
});
