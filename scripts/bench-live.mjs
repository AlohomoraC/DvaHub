#!/usr/bin/env node
/**
 * Non-Destructive Live Production Acceptance Benchcase (`npm run bench:live`)
 *
 * Strictly isolated from user main flows:
 * - Zero tasks created or mutated in Hub `tasks` table
 * - Zero user git repositories touched (`node.bench` uses ephemeral `/tmp/dva-bench-scratch-*` and deletes it immediately)
 * - Ephemeral SSE test conversation `conv_bench_*` is unconditionally deleted in `finally`
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const baseUrl = (process.env.DVA_BENCH_HUB_URL || 'http://127.0.0.1:18800').replace(/\/+$/, '');
const cliTokenIdx = process.argv.indexOf('--token');
const adminToken =
  (cliTokenIdx !== -1 ? process.argv[cliTokenIdx + 1] : '') ||
  process.env.DVA_BENCH_TOKEN ||
  '';
const skipScratch = process.argv.includes('--skip-scratch');

if (!adminToken) {
  console.error('用法: DVA_BENCH_TOKEN=<token> npm run bench:live [-- --skip-scratch]');
  process.exit(1);
}

const authHeaders = {
  Authorization: `Bearer ${adminToken}`,
  'Content-Type': 'application/json',
};

function logPass(id, detail) {
  console.log(`  PASS  ${id}  ${detail}`);
}

function subscribeSseDeltas(eventsUrl, threadId, signal) {
  const deltas = [];
  const ready = (async () => {
    const res = await fetch(eventsUrl, { signal });
    if (!res.ok || !res.body) {
      throw new Error(`SSE HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let curEvent = '';

    await new Promise((resolveConnected, rejectConnected) => {
      let connected = false;
      (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let idx;
            while ((idx = buf.indexOf('\n')) !== -1) {
              const line = buf.slice(0, idx).trimEnd();
              buf = buf.slice(idx + 1);
              if (line.startsWith('event:')) {
                curEvent = line.slice(6).trim();
                if (curEvent === 'connected' && !connected) {
                  connected = true;
                  resolveConnected();
                }
              } else if (line.startsWith('data:') && curEvent === 'stream.delta') {
                try {
                  const frame = JSON.parse(line.slice(5).trim());
                  if (frame.threadId === threadId && frame.kind === 'content') {
                    deltas.push(frame.delta);
                  }
                } catch {
                  // ignore malformed frame
                }
              }
            }
          }
          if (!connected && !signal.aborted) {
            rejectConnected(new Error('SSE stream ended before connected frame'));
          }
        } catch (err) {
          if (!connected && !signal.aborted) rejectConnected(err);
        }
      })();
    });
  })();
  return { ready, deltas };
}

async function runLiveBench() {
  console.log(`\n[D.va Live Bench] Target: ${baseUrl}\n`);

  // LIVE-01: Hub Health & Deployed Web Assets Integrity (with post-deploy boot & WSS reconnect readiness retry)
  let health = null;
  for (let attempt = 1; attempt <= 8; attempt++) {
    try {
      const healthRes = await fetch(`${baseUrl}/api/v1/health`);
      if (healthRes.status === 200) {
        const body = await healthRes.json();
        if (body.ok && (body.onlineMachines >= 1 || attempt === 8)) {
          health = body;
          break;
        }
      }
    } catch (err) {
      if (attempt === 8) throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  assert.ok(health && health.ok, 'Health endpoint failed');
  assert.equal(
    health.capabilities?.attachments?.unlimited,
    true,
    'Deployed Hub must expose unlimited batched attachment uploads',
  );
  assert.equal(
    health.capabilities?.attachments?.maxFiles,
    null,
    'Deployed Hub must not enforce legacy 6-file maxFiles ceiling',
  );

  const [htmlRes, cssRes, jsRes] = await Promise.all([
    fetch(`${baseUrl}/`),
    fetch(`${baseUrl}/styles.css`),
    fetch(`${baseUrl}/assets/app.js`),
  ]);
  assert.equal(htmlRes.status, 200);
  assert.equal(cssRes.status, 200);
  assert.equal(jsRes.status, 200);
  const [htmlText, cssText, jsText] = await Promise.all([
    htmlRes.text(),
    cssRes.text(),
    jsRes.text(),
  ]);
  assert.ok(htmlText.includes('btn-collapse-sidebar'), 'Deployed index.html missing collapsible sidebar button');
  assert.ok(htmlText.includes('collab-tabs-bar'), 'Deployed index.html missing multi-agent collab tabs');
  assert.ok(htmlText.includes('stab-appearance'), 'Deployed index.html missing configurable avatar appearance tab');
  assert.ok(htmlText.includes('stab-security'), 'Deployed index.html missing security & audit monitor tab');
  assert.ok(htmlText.includes('login-email-flow'), 'Deployed index.html missing Email OTP login flow');
  assert.equal(htmlText.includes('conv-tasks-strip'), false, 'Top multi-task strip must not exist in index.html');
  assert.equal(htmlText.includes('task-context-strip'), false, 'Stacked task-context-strip must not exist in index.html');
  assert.equal(htmlText.includes('sec-tasks'), false, 'Separate sidebar sec-tasks list must be removed in Scheme A');
  assert.ok(htmlText.includes('composer-reply-bar'), 'Deployed index.html missing inline task composer-reply-bar');
  assert.ok(htmlText.includes('composer-attachments-panel'), 'Deployed index.html missing batched composer-attachments-panel');
  assert.ok(cssText.includes('.sidebar-collapsed'), 'Deployed styles.css missing .sidebar-collapsed');
  assert.ok(cssText.includes('.inline-task-fold'), 'Deployed styles.css missing Scheme A .inline-task-fold');
  assert.ok(cssText.includes('.dva-switch'), 'Deployed styles.css missing per-client compliance .dva-switch');
  assert.ok(cssText.includes('.quota-meter-row'), 'Deployed styles.css missing real-time model .quota-meter-row');
  assert.ok(cssText.includes('.avatar-config-card'), 'Deployed styles.css missing .avatar-config-card');
  assert.ok(cssText.includes('.audit-feed-box'), 'Deployed styles.css missing .audit-feed-box');
  assert.ok(htmlText.includes('dva-model-runtime-card'), 'Deployed index.html missing live model runtime card');
  assert.ok(htmlText.includes('btn-composer-model'), 'Deployed index.html missing composer model pill');
  assert.ok(htmlText.includes('composer-model-menu'), 'Deployed index.html missing composer quick model switcher menu');
  assert.ok(htmlText.includes('btn-save-only-model'), 'Deployed index.html missing standby save-only model button');
  assert.ok(cssText.includes('.client-node-card'), 'Deployed styles.css missing .client-node-card');
  assert.ok(cssText.includes('.agent-status-pill'), 'Deployed styles.css missing .agent-status-pill');
  assert.ok(cssText.includes('.provider-choice-card'), 'Deployed styles.css missing .provider-choice-card');
  assert.ok(cssText.includes('.composer-model-pill'), 'Deployed styles.css missing .composer-model-pill');
  assert.ok(cssText.includes('#faf9f5'), 'Deployed styles.css missing Claude warm parchment palette');
  assert.ok(jsText.includes('scheduleBackgroundPrefetch'), 'Deployed app.js missing 0ms thread prefetch cache');
  assert.ok(jsText.includes('setupSidebarCollapseAndSections'), 'Deployed app.js missing sidebar collapse handler');
  assert.ok(jsText.includes('applyDvaAvatar'), 'Deployed app.js missing configurable avatar sync');
  assert.ok(jsText.includes('renderSecurityMonitorView'), 'Deployed app.js missing security audit monitor view');
  assert.ok(jsText.includes('renderComposerModelBadge'), 'Deployed app.js missing composer model badge renderer');
  assert.ok(jsText.includes('reconcileKeyedChildren'), 'Deployed app.js missing non-destructive keyed DOM reconciler');
  assert.ok(jsText.includes('flushLiveStreamRowPatch'), 'Deployed app.js missing rAF-coalesced in-place SSE stream patcher');
  assert.ok(jsText.includes('AttachmentUploadQueue'), 'Deployed app.js missing batched AttachmentUploadQueue');

  const mdlSettingsRes = await fetch(`${baseUrl}/api/v1/settings/models`, { headers: authHeaders });
  assert.equal(mdlSettingsRes.status, 200, 'GET /api/v1/settings/models failed');
  const mdlSettings = await mdlSettingsRes.json();
  assert.ok(mdlSettings.runtime && mdlSettings.runtime.resolvedModel !== 'codex-default', 'Model runtime must resolve actual model name instead of codex-default');
  assert.ok(Array.isArray(mdlSettings.providers) && mdlSettings.providers.some((p) => p.id === 'gemini' && p.ready), 'Model providers list must include ready Google Gemini on Hub server');
  assert.ok(
    mdlSettings.providers.some((p) => (p.id === 'codex' || p.id === 'gemini') && p.quota && p.quota.available),
    'Model providers on Hub server must report live remaining quota telemetry',
  );
  assert.equal(mdlSettings.providers.some((p) => p.id === 'claude'), false, 'Client-only claude must not appear in Hub D.va model choices');
  assert.equal(jsText.includes('is-linked-conv'), false, 'Left sidebar cross-linkage must be removed');
  assert.equal(jsText.includes('conv-tasks-strip'), false, 'conv-tasks-strip logic must be removed from app.js');

  const avatarRes = await fetch(`${baseUrl}/api/v1/avatar`);
  assert.equal(avatarRes.status, 200, 'Public /api/v1/avatar endpoint failed');
  logPass('LIVE-01', `Hub 在线且最新高质感前端静态资源校验通过 (onlineMachines=${health.onlineMachines})`);

  // LIVE-02: Online Client & Driver Readiness
  const stateRes = await fetch(`${baseUrl}/api/v1/state`, { headers: authHeaders });
  assert.equal(stateRes.status, 200, 'State endpoint unauthorized or failed');
  const state = await stateRes.json();
  const onlineMachines = state.machines.filter((m) => m.status === 'online');
  assert.ok(onlineMachines.length >= 1, 'Expected at least 1 online client node');
  const primaryMachine = onlineMachines[0];
  const healthyDrivers = primaryMachine.drivers.filter((d) => d.enabled && d.healthy);
  assert.ok(healthyDrivers.length >= 1, 'Expected at least 1 healthy driver on client node');
  for (const t of state.tasks) {
    assert.ok(
      Array.from(t.title).length <= 10,
      `Live task '${t.taskId}' title exceeds 10 chars: '${t.title}'`,
    );
  }
  logPass(
    'LIVE-02',
    `客户端 '${primaryMachine.displayName}' 在线 · 驱动 ${healthyDrivers.map((d) => `${d.agentKind}@${d.version || 'ok'}`).join(', ')} · 项目 ${state.projects.length} 个`,
  );

  const deleteConversationWithRetry = async (convId) => {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(`${baseUrl}/api/v1/conversations/${encodeURIComponent(convId)}`, {
          method: 'DELETE',
          headers: authHeaders,
        });
        if (res.ok || res.status === 404) return true;
      } catch {
        // retry transient failure
      }
      if (attempt < 3) await new Promise((r) => setTimeout(r, 300 * attempt));
    }
    return false;
  };

  const sweepBenchConversations = async (extraIds = []) => {
    const ids = new Set(extraIds.filter(Boolean));
    try {
      const listRes = await fetch(`${baseUrl}/api/v1/conversations`, { headers: authHeaders });
      if (listRes.ok) {
        const data = await listRes.json();
        for (const c of data.conversations || []) {
          if (typeof c.conversationId === 'string' && c.conversationId.startsWith('conv_bench_')) {
            ids.add(c.conversationId);
          }
        }
      }
    } catch {
      // ignore list failure during best-effort sweep
    }
    for (const id of ids) {
      await deleteConversationWithRetry(id);
    }
  };

  // LIVE-03: Ephemeral SSE Streaming & <=8-Char Auto-Naming (Guaranteed Cleanup)
  const benchConvId = `conv_bench_${crypto.randomUUID().slice(0, 10)}`;
  let accidentalTaskId = null;
  const sseAbort = new AbortController();
  try {
    const sse = subscribeSseDeltas(
      `${baseUrl}/api/v1/stream/events?token=${encodeURIComponent(adminToken)}`,
      benchConvId,
      sseAbort.signal,
    );
    await sse.ready;

    const t0 = Date.now();
    const chatRes = await fetch(`${baseUrl}/api/v1/gateway/inbound`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        requestId: `req_live_${crypto.randomUUID().slice(0, 8)}`,
        channel: 'cli',
        sourceDeviceId: 'dva-bench-runner',
        conversationId: benchConvId,
        inputModality: 'text',
        text: '嗨，用一句话简单向我打个招呼',
      }),
    });
    assert.equal(chatRes.status, 200);
    const chatOut = await chatRes.json();
    if (chatOut.task?.taskId) {
      accidentalTaskId = chatOut.task.taskId;
    }
    const chatMs = Date.now() - t0;
    assert.equal(chatOut.intent, 'chat', `Expected chat intent, got ${chatOut.intent}`);
    assert.equal(chatOut.task, null, 'Chat check must not create any task');
    assert.ok(chatOut.textReply.trim().length > 0, 'Empty chat reply');
    assert.equal(chatOut.textReply.includes('@@DVA_META@@'), false);
    assert.ok(sse.deltas.length >= 1, 'Expected live SSE stream.delta chunks');

    const convRes = await fetch(`${baseUrl}/api/v1/conversations`, { headers: authHeaders });
    const convData = await convRes.json();
    const createdConv = convData.conversations.find((c) => c.conversationId === benchConvId);
    assert.ok(createdConv, 'Ephemeral bench conversation not persisted');
    assert.ok(Array.from(createdConv.title).length <= 8, `Title > 8 chars: ${createdConv.title}`);

    logPass(
      'LIVE-03',
      `Brain SSE 流式响应通过 (${sse.deltas.length} chunks, ${chatMs}ms, 自动命名='${createdConv.title}')`,
    );
  } finally {
    sseAbort.abort();
    await sweepBenchConversations([benchConvId]);
    if (accidentalTaskId) {
      await fetch(`${baseUrl}/api/v1/tasks/${encodeURIComponent(accidentalTaskId)}`, {
        method: 'DELETE',
        headers: authHeaders,
      }).catch(() => undefined);
    }
  }

  // Verify zero leftover bench conversations
  const afterConvsRes = await fetch(`${baseUrl}/api/v1/conversations`, { headers: authHeaders });
  const afterConvs = await afterConvsRes.json();
  assert.equal(
    afterConvs.conversations.some((c) => c.conversationId.startsWith('conv_bench_')),
    false,
    'Bench conversation cleanup failed!',
  );

  // LIVE-04: Live Hub <-> Client WSS Tunnel & Isolated /tmp Scratch Agent Turn
  const t1 = Date.now();
  const verifyNodeRes = await fetch(`${baseUrl}/api/v1/bench/verify-node`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      machineId: primaryMachine.machineId,
      runScratchTurn: !skipScratch,
      timeoutMs: 65_000,
    }),
  });
  const verifyBody = await verifyNodeRes.json();
  assert.equal(
    verifyNodeRes.status,
    200,
    `Node bench verification failed: ${JSON.stringify(verifyBody)}`,
  );
  assert.equal(verifyBody.ok, true);
  if (!skipScratch) {
    assert.equal(verifyBody.bench.scratchVerified, true);
  }
  logPass(
    'LIVE-04',
    `Hub <-> '${verifyBody.displayName}' 端到端隔离沙箱执行通过 (${Date.now() - t1}ms, 零污染主链路)`,
  );

  console.log('\nALL LIVE ACCEPTANCE BENCHCASES PASSED.\n');
}

runLiveBench().catch((err) => {
  console.error('\n[D.va Live Bench] FAILED:', err);
  process.exit(1);
});
