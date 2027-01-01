import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { createInterface } from 'node:readline';
import type { AuthChallenge, AuthContext } from '@dva/protocol';

type Prompt = { challenge: AuthChallenge; state?: string };

export function parsePrompt(line: string): Prompt | undefined {
  const text = line.replace(/\x1b\[[0-9;]*m/g, '').trim();
  let fields;
  try { fields = JSON.parse(text); } catch { /* CLI also emits plain links */ }
  const raw = fields?.authUrl ?? fields?.verification_uri ?? text.match(/https:\/\/[^\s"'<>]+/)?.[0];
  const qrPayload = fields?.qrPayload;
  if (qrPayload !== undefined && (typeof qrPayload !== 'string' || qrPayload.length > 2000)) return;
  const deviceCode = fields?.deviceCode ?? fields?.user_code;
  if (deviceCode !== undefined && (typeof deviceCode !== 'string' || deviceCode.length > 128)) return;
  if (!raw && typeof qrPayload === 'string') return { challenge: { mode: 'device', qrPayload } };
  if (typeof raw !== 'string' || !URL.canParse(raw)) return;
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password ||
      !/(^|\.)(workbuddy\.cn|codebuddy\.cn|tencent\.com|qq\.com)$/i.test(url.hostname)) return;
  if (typeof deviceCode === 'string' || typeof qrPayload === 'string') {
    return { challenge: { mode: 'device', authUrl: raw, deviceCode, qrPayload } };
  }
  const redirect = url.searchParams.get('redirect_uri');
  const state = url.searchParams.get('state');
  if (!redirect || !state || !/^http:\/\/(localhost|127\.0\.0\.1):\d{4,5}\/callback$/.test(redirect)
      || !URL.canParse(redirect)) return;
  const callbackPort = Number(new URL(redirect).port);
  if (callbackPort >= 1024) return { challenge: { mode: 'oauth', authUrl: raw, callbackPort }, state };
}

export async function relayCallback(value: string, port: number, state: string, signal: AbortSignal) {
  if (!/^http:\/\/(localhost|127\.0\.0\.1):\d+\/callback\?[^#\s]+$/.test(value)) return false;
  const url = new URL(value);
  const query = url.searchParams;
  if (Number(url.port) !== port || query.getAll('code').length !== 1 || !query.get('code') ||
      query.getAll('state').length !== 1 || query.get('state') !== state) return false;
  const response = await fetch(`http://127.0.0.1:${port}/callback${url.search}`, {
    redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
  });
  await response.body?.cancel();
  return response.status >= 200 && response.status < 400;
}

// Keep both login and verification out of project directories and normal task streams.
async function run(bin: string, env: NodeJS.ProcessEnv, ctx: AuthContext, key?: string) {
  const dir = await mkdtemp(join(tmpdir(), 'dva-wb-'));
  try {
    const shim = join(dir, 'open');
    for (const name of ['open', 'xdg-open']) {
      await writeFile(join(dir, name), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
    }
    const childEnv: NodeJS.ProcessEnv = { ...env, BROWSER: shim, PATH: dir + delimiter + env.PATH,
      ...(key ? { HOME: dir, CODEBUDDY_API_KEY: key } : {}) };
    if (key) {
      delete childEnv.CODEBUDDY_AUTH_TOKEN;
      delete childEnv.CODEBUDDY_API_KEY_DISABLED;
      delete childEnv.AUTH_TOKEN;
    }
    ctx.signal.throwIfAborted();
    return await new Promise<boolean | null>((resolve) => {
      const child = spawn(bin, ['-p', '--tools', '', '--output-format', 'stream-json', '--verbose',
        key ? 'Reply only OK' : '/login'], { cwd: dir, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
      let prompt: Prompt | undefined;
      let callback: Promise<boolean> | undefined;
      let verified = false;
      let denied = false;
      const kill = () => { child.kill('SIGKILL'); };
      const timer = setTimeout(kill, key ? 45000 : 15000);
      ctx.signal.addEventListener('abort', kill, { once: true });
      for (const stream of [child.stdout, child.stderr]) {
        createInterface({ input: stream }).on('line', line => {
          try {
            const event = JSON.parse(line);
            if (event?.type === 'result') {
              verified = event.is_error === false && event.subtype === 'success' && Boolean(event.result);
              denied = !verified;
            }
          } catch { /* non-JSON CLI output stays local */ }
          if (key || prompt) return;
          prompt = parsePrompt(line);
          if (!prompt) return;
          clearTimeout(timer);
          const { challenge, state } = prompt;
          callback = ctx.challenge(challenge).then(async value => {
            if (challenge.mode !== 'oauth') return true;
            const ok = await relayCallback(value, challenge.callbackPort, state!, ctx.signal);
            if (!ok) kill();
            return ok;
          }).catch(() => { kill(); return false; });
        });
      }
      child.once('error', () => resolve(false));
      child.once('close', async code => {
        clearTimeout(timer);
        ctx.signal.removeEventListener('abort', kill);
        if (key) return resolve(code === 0 && verified);
        if (!prompt) return resolve(null);
        resolve(code === 0 && !denied && !!(await callback));
      });
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function loginWorkBuddy(bin: string, env: NodeJS.ProcessEnv, ctx: AuthContext) {
  // The bundled Lite CLI has no interactive login and treats /login as a model prompt.
  const liteOnly = bin.endsWith('/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy');
  const result = liteOnly ? null : await run(bin, env, ctx);
  if (result !== null) return { ok: result };
  const key = await ctx.challenge({ mode: 'key' });
  if (!/^[!-~]{8,4096}$/.test(key)) return { ok: false };
  return { ok: await run(bin, env, ctx, key) === true, key };
}
