import product from '../../../package.json' with { type: 'json' };
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createDefaultHubConfig } from '@dva/protocol';
import { DvaHubServer } from './server.js';
import { ReplyModalityResolver } from './modality.js';

describe('@dva/hub control plane', () => {
  let hub: DvaHubServer;
  let baseUrl: string;
  let wsBaseUrl: string;
  let tmpContextDir: string;

  beforeEach(async () => {
    tmpContextDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-ctx-'));
    const cfg = createDefaultHubConfig();
    cfg.server.listen = '127.0.0.1:0';
    cfg.server.db_path = ':memory:';
    cfg.server.context_dir = tmpContextDir;
    cfg.server.admin_token = '';
    cfg.models.router.provider = 'deepseek';
    cfg.models.router.api_key = '';
    cfg.models.planner.provider = 'deepseek';
    cfg.models.planner.api_key = '';
    cfg.voice.asr.provider = 'passthrough';
    cfg.voice.tts.provider = 'silent-wav';
    cfg.channels.feishu.enabled = false;

    hub = new DvaHubServer({ config: cfg });
    const { port } = await hub.start();
    baseUrl = `http://127.0.0.1:${port}`;
    wsBaseUrl = `ws://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    try {
      for (const conv of hub.db.listConversations(200)) {
        await fetch(`${baseUrl}/api/v1/conversations/${encodeURIComponent(conv.conversationId)}`, {
          method: 'DELETE',
        }).catch(() => undefined);
      }
      assert.equal(hub.db.listConversations(200).length, 0, 'Test conversations must be cleaned up');
    } finally {
      await hub.stop();
      fs.rmSync(tmpContextDir, { recursive: true, force: true });
    }
  });

  it('requires a live browser session for reports and hides history', async () => {
    const cfg = createDefaultHubConfig();
    cfg.server.listen = '127.0.0.1:0';
    cfg.server.base_path = '/dva';
    cfg.server.db_path = path.join(tmpContextDir, 'test.sqlite');
    cfg.server.context_dir = tmpContextDir;
    cfg.server.admin_token = 'secret';
    cfg.models.router.provider = 'deepseek';
    cfg.models.router.api_key = '';
    cfg.models.planner.provider = 'deepseek';
    cfg.models.planner.api_key = '';
    const server = new DvaHubServer({ config: cfg });
    const { port } = await server.start();
    try {
      const route = '/reports/2026/investment/annual-review/';
      const url = 'http://127.0.0.1:' + port + '/dva' + route;
      const dir = path.join(tmpContextDir, route);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'index.html'), 'private');
      const anon = await fetch(url + '?token=secret', { redirect: 'manual' });
      assert.equal(anon.status, 303);
      assert.equal(anon.headers.get('location'), '/dva/?report=' + encodeURIComponent(route));
      const { token } = server.db.createWebSession();
      const headers = { Cookie: 'dva_session=' + token };
      const report = await fetch(url, { headers });
      assert.equal(await report.text(), 'private');
      assert.match(report.headers.get('cache-control')!, /no-store/);
      assert.equal((await fetch(url + 'history/', { headers })).status, 404);
      server.db.revokeWebSession(token);
      assert.equal((await fetch(url, { headers, redirect: 'manual' })).status, 303);
    } finally {
      await server.stop();
    }
  });

  it('transcribes WebM without dispatch, and routes MP4 once through the audio gateway', async () => {
    const clip = Buffer.from('TEXT:你好，扣代克斯');
    const asr = await fetch(baseUrl + '/dva/api/v1/voice/asr', {
      method: 'POST',
      body: clip,
      headers: { 'Content-Type': 'audio/webm;codecs=opus' },
    });
    assert.equal(asr.status, 200);
    const draft = await asr.json() as { text: string; elapsedMs: number };
    assert.equal(draft.text, '你好，codex');
    assert.ok(draft.elapsedMs >= 0);
    assert.equal(hub.db.listConversations(10).length, 0);
    const result = await fetch(baseUrl + '/api/v1/gateway/inbound', {
      method: 'POST',
      body: JSON.stringify({
        inputModality: 'audio',
        audioFormat: 'audio/mp4; codecs=mp4a.40.2',
        conversationId: 'conv_audio',
        audioBufferBase64: clip.toString('base64'),
        sourceMeta: { voiceDurationMs: 2400, voiceMimeType: 'audio/mp4' },
      }),
    });
    assert.equal(result.status, 200);
    const reply = (await result.json()) as { transcript: string; audioBase64: string; outputModality: string };
    assert.equal(reply.transcript, '你好，codex');
    assert.equal(reply.outputModality, 'speak');
    assert.equal(Buffer.from(reply.audioBase64, 'base64').toString('ascii', 0, 4), 'RIFF');
    const messages = hub.db.listThreadMessages('conv_audio', 10).filter((m) => m.role === 'user');
    assert.deepEqual(messages.map((m) => m.contentMd), [reply.transcript]);
    assert.equal(messages[0]?.meta?.inputModality, 'audio');
    assert.equal(messages[0]?.meta?.voiceDurationMs, 2400);
  });

  it('returns ASR errors without dispatch and speaks only after a dictated draft is submitted', async () => {
    for (const [body, status] of [['', 400], ['TEXT:', 422], ['bad', 502]] as const) {
      const res = await fetch(baseUrl + '/api/v1/voice/asr', {
        method: 'POST', headers: { 'Content-Type': 'audio/mp4' }, body,
      });
      assert.equal(res.status, status);
      const failure = await res.json() as { error: string; elapsedMs: number };
      assert.ok(failure.error && failure.elapsedMs >= 0);
    }
    assert.equal(hub.db.listConversations(10).length, 0);
    const sent = await fetch(baseUrl + '/api/v1/gateway/inbound', {
      method: 'POST',
      body: JSON.stringify({
        conversationId: 'conv_draft', inputModality: 'text', text: '你好，扣代克斯',
        sourceMeta: { dictated: true },
      }),
    });
    const reply = await sent.json() as { outputModality: string; audioBase64: string };
    assert.equal(reply.outputModality, 'speak');
    assert.ok(reply.audioBase64);
    const messages = hub.db.listThreadMessages('conv_draft', 10).filter(m => m.role === 'user');
    assert.deepEqual(messages.map(m => m.contentMd), ['你好，扣代克斯']);
  });

  it('rejects invalid clips, silence and unavailable ASR before creating messages', async () => {
    for (const [payload, status] of [['!', 400], ['TEXT:', 422], ['not audio', 502]] as const) {
      const result = await fetch(baseUrl + '/api/v1/gateway/inbound', {
        method: 'POST',
        body: JSON.stringify({
          inputModality: 'audio',
          conversationId: 'conv_bad',
          audioBufferBase64: payload === '!' ? payload : Buffer.from(payload).toString('base64'),
        }),
      });
      assert.equal(result.status, status);
    }
    assert.equal(hub.db.listThreadMessages('conv_bad', 10).length, 0);
    const unsupported = await fetch(baseUrl + '/api/v1/voice/asr', { method: 'POST', body: 'text' });
    assert.equal(unsupported.status, 415);
  });

  it('cleans the conclusion for replay and preserves the conversation on TTS failure', async (t) => {
    const text = '背景\n### 核心结论\n修复完成。\n[INFO] secret\n```ts\nconst key = 1;\n```\n### 详情\n/tmp/log';
    const result = await fetch(baseUrl + '/api/v1/voice/tts', {
      method: 'POST',
      body: JSON.stringify({ text }),
    });
    assert.equal(result.status, 200);
    assert.equal(((await result.json()) as { spokenText: string }).spokenText, '修复完成。');
    t.mock.method(hub.voiceEngine, 'synthesizeFull', async () => {
      throw new Error('unavailable');
    });
    const reply = await hub.processInbound({
      requestId: 'voice-test',
      channel: 'web',
      inputModality: 'audio',
      text: '你好',
      conversationId: 'conv_fail',
    });
    assert.ok(reply.textReply);
    assert.ok(reply.audioError);
    assert.equal(reply.audioBase64, null);
    assert.equal(hub.db.listThreadMessages('conv_fail', 10).filter((m) => m.role === 'assistant').length, 1);
  });

  it(' enforces ReplyModalityResolver 3-priority matrix and 2-line text fallback', () => {
    const resolver = new ReplyModalityResolver();

    // Priority 1: Explicit override beats input modality
    assert.equal(
      resolver.resolve({
        isAsyncCompletion: false,
        inputModality: 'text',
        explicitOverride: 'force_voice',
      }).outputModality,
      'speak',
    );
    assert.equal(
      resolver.resolve({
        isAsyncCompletion: false,
        inputModality: 'audio',
        explicitOverride: 'force_text',
      }).outputModality,
      'text_only',
    );

    // Priority 2: Modality mirroring
    assert.equal(
      resolver.resolve({
        isAsyncCompletion: false,
        inputModality: 'audio',
        explicitOverride: 'auto',
      }).outputModality,
      'speak',
    );
    assert.equal(
      resolver.resolve({
        isAsyncCompletion: false,
        inputModality: 'text',
        explicitOverride: 'auto',
      }).outputModality,
      'text_only',
    );

    // Priority 3: Async completion anti-disturb default vs callback opt-in
    assert.equal(
      resolver.resolve({
        isAsyncCompletion: true,
        explicitOverride: 'auto',
        requestedVoiceCallback: false,
        handsFreeActive: false,
      }).outputModality,
      'text_only',
    );
    assert.equal(
      resolver.resolve({
        isAsyncCompletion: true,
        explicitOverride: 'auto',
        requestedVoiceCallback: true,
      }).outputModality,
      'speak',
    );

    const fallback = resolver.buildTwoLineFallback('核心服务排查', '空指针已修复，单测通过');
    assert.equal(fallback.split('\n').length, 2);
  });

  it('issues 6-digit pairing codes and exchanges them once for a device token', async () => {
    const codeRes = await fetch(`${baseUrl}/api/v1/pairing/code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ machineHint: 'work-mac' }),
    });
    assert.equal(codeRes.status, 200);
    const { code } = (await codeRes.json()) as { code: string };
    assert.match(code, /^\d{6}$/);

    const ex1 = await fetch(`${baseUrl}/api/v1/pairing/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code,
        machineId: 'work-mac',
        displayName: '工作电脑',
        voiceAliases: ['公司电脑'],
      }),
    });
    assert.equal(ex1.status, 200);
    const { token } = (await ex1.json()) as { token: string };
    assert.ok(token.startsWith('dva_node_'));
    assert.equal(hub.db.verifyMachineToken('work-mac', token), true);

    // Reusing one-time pairing code must fail
    const ex2 = await fetch(`${baseUrl}/api/v1/pairing/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, machineId: 'work-mac', displayName: '工作电脑' }),
    });
    assert.equal(ex2.status, 401);
  });

  it('guarantees First-Responder optimistic lock across concurrent Web and Feishu approvals', async () => {
    hub.db.registerMachineWithPresetToken({
      machineId: 'm1',
      displayName: 'Mac 1',
      token: 'secret',
    });
    hub.db.upsertProject({
      projectId: 'm1:svc',
      machineId: 'm1',
      name: 'Service',
      rootCwd: '/tmp/svc',
      voiceAliases: [],
      defaultAgent: 'codex',
      concurrencyPolicy: 'auto-worktree',
    });
    const task = hub.db.createTask({
      projectId: 'm1:svc',
      title: 'Deploy fix',
      mode: 'direct',
      sourceChannel: 'web',
      status: 'running',
    });
    hub.db.upsertSession({
      sessionRefId: 'sess_1',
      taskId: task.taskId,
      agentKind: 'codex',
      nativeSessionId: 'th_1',
      worktreeCwd: '/tmp/svc',
      status: 'waiting_hitl',
    });

    const interaction = await hub.interactionBus.registerIncomingInteraction({
      interactionId: 'hitl_race_1',
      taskId: task.taskId,
      sessionRefId: 'sess_1',
      kind: 'command_approval',
      riskLevel: 'high',
      payload: { command: 'git push origin main', cwd: '/tmp/svc' },
      timestamp: Date.now(),
    });

    const [r1, r2] = await Promise.all([
      hub.interactionBus.resolve(interaction.interactionId, { action: 'allow' }, 'web'),
      hub.interactionBus.resolve(interaction.interactionId, { action: 'deny' }, 'feishu'),
    ]);

    assert.equal(Number(r1.wonLock) + Number(r2.wonLock), 1);
    const finalRec = hub.db.getInteraction(interaction.interactionId)!;
    assert.equal(finalRec.status, 'resolved');
  });

  it('meets <2000ms CarPlay fast receipt SLA and supports /ws/voice streaming + barge-in', async () => {
    hub.db.registerMachineWithPresetToken({
      machineId: 'work-mac',
      displayName: '工作电脑',
      token: 'tok',
      voiceAliases: ['公司电脑'],
    });
    hub.db.upsertProject({
      projectId: 'work-mac:core',
      machineId: 'work-mac',
      name: '核心服务',
      rootCwd: '/tmp/core',
      voiceAliases: ['核心服务'],
      defaultAgent: 'codex',
      concurrencyPolicy: 'auto-worktree',
    });

    const t0 = Date.now();
    const carRes = await fetch(`${baseUrl}/api/v1/car/utterance`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '让公司电脑的扣代克斯排查核心服务超时告警' }),
    });
    const elapsed = Date.now() - t0;
    assert.equal(carRes.status, 200);
    assert.ok(elapsed < 2000, `Expected <2000ms CarPlay receipt, got ${elapsed}ms`);

    const carBody = (await carRes.json()) as { taskId: string; spokenAck: string };
    assert.ok(carBody.taskId);
    assert.ok(carBody.spokenAck.length <= 42);

    const briefRes = await fetch(`${baseUrl}/api/v1/car/briefing`);
    const briefBody = (await briefRes.json()) as { spokenBrief: string; totalTasks: number };
    assert.equal(briefBody.totalTasks, 1);
    assert.match(briefBody.spokenBrief, /1项任务/);

    // Test /ws/voice streaming TTS & Barge-in
    const frames: Array<Record<string, unknown>> = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`${wsBaseUrl}/ws/voice`);
      ws.on('error', reject);
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'text.utterance', text: '播报目前任务进度' }));
      });
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
        frames.push(msg);
        if (msg.type === 'voice.turn.done') {
          ws.send(JSON.stringify({ type: 'voice.barge_in' }));
        } else if (msg.type === 'voice.interrupted') {
          ws.close();
          resolve();
        }
      });
    });

    assert.ok(frames.some((f) => f.type === 'voice.reply.meta'));
    assert.ok(frames.some((f) => f.type === 'voice.tts.chunk'));
    assert.ok(frames.some((f) => f.type === 'voice.interrupted'));
  });

  it('supports /dva subpath, File-First MEMORY.md nickname routing, DeepSeek model slot config, and Named-Frame SSE Last-Event-ID replay', async () => {
    hub.db.registerMachineWithPresetToken({
      machineId: 'work-mac',
      displayName: '工作电脑',
      token: 'tok',
    });
    hub.db.upsertProject({
      projectId: 'work-mac:core-service',
      machineId: 'work-mac',
      name: 'Core Service',
      rootCwd: '/tmp/core',
      voiceAliases: [],
      defaultAgent: 'codex',
      concurrencyPolicy: 'auto-worktree',
    });

    // 1. Capture natural-language memory rule via `/dva/api/v1/gateway/inbound` subpath!
    const memRes = await fetch(`${baseUrl}/dva/api/v1/gateway/inbound`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'web', inputModality: 'text', text: '记住：主站指 work-mac:core-service' }),
    });
    assert.equal(memRes.status, 200);
    await hub.contextEngine.drain();
    assert.match(hub.contextEngine.readStartupMemoryMd(), /主站指 work-mac:core-service/);

    // FTS5 search
    const searchRes = await fetch(`${baseUrl}/dva/api/v1/context/search?q=${encodeURIComponent('主站')}`);
    const searchData = (await searchRes.json()) as { results: Array<{ docId: string }> };
    assert.ok(searchData.results.some((r) => r.docId === 'MEMORY.md'));

    // 2. Dispatch using the remembered nickname "主站" with explicit `ios` sourceChannel & `sourceDeviceId`
    const dispatchRes = await fetch(`${baseUrl}/dva/api/v1/gateway/inbound`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channel: 'ios',
        sourceDeviceId: 'iphone-16-pro',
        conversationId: 'conv_first',
        inputModality: 'text',
        text: '帮我排查主站接口延迟问题',
      }),
    });
    const dispatchBody = (await dispatchRes.json()) as {
      conversationId: string;
      task: { taskId: string; projectId: string; sourceChannel: string; sourceDeviceId: string };
    };
    assert.equal(dispatchBody.conversationId, 'conv_first');
    assert.equal(dispatchBody.task.projectId, 'work-mac:core-service');
    assert.equal(dispatchBody.task.sourceChannel, 'ios');
    assert.equal(dispatchBody.task.sourceDeviceId, 'iphone-16-pro');

    // Dedicated Task Thread (`threadId = taskId`) is seeded with user prompt + dispatch reply
    const taskThreadRes = await fetch(`${baseUrl}/dva/api/v1/threads/${dispatchBody.task.taskId}/messages`);
    assert.equal(taskThreadRes.status, 200);
    const taskThreadBody = (await taskThreadRes.json()) as { messages: Array<{ role: string }> };
    assert.ok(taskThreadBody.messages.length >= 2);

    // Starting a second New Conversation preserves the first conversation in `/api/v1/conversations`
    const chatRes = await fetch(`${baseUrl}/dva/api/v1/gateway/inbound`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channel: 'web',
        sourceDeviceId: 'mac-web-01',
        inputModality: 'text',
        text: '你好',
      }),
    });
    const chatBody = (await chatRes.json()) as {
      conversationId: string;
      intent: string;
      task: unknown;
    };
    assert.equal(chatBody.intent, 'chat');
    assert.equal(chatBody.task, null);
    assert.ok(chatBody.conversationId.startsWith('conv_'));

    const convsRes = await fetch(`${baseUrl}/dva/api/v1/conversations`);
    const convsBody = (await convsRes.json()) as {
      conversations: Array<{ conversationId: string; title: string }>;
    };
    assert.equal(convsBody.conversations.length, 3);
    for (const c of convsBody.conversations) {
      assert.ok(Array.from(c.title).length <= 8, `Expected <=8 char title, got '${c.title}'`);
    }

    const secondThreadRes = await fetch(`${baseUrl}/dva/api/v1/threads/${chatBody.conversationId}/messages`);
    const secondThreadBody = (await secondThreadRes.json()) as { messages: Array<{ contentMd: string }> };
    assert.ok(secondThreadBody.messages.some((m) => m.contentMd === '你好'));

    // Client renaming persists across subsequent `upsertMachineOnline` reconnects
    const renameRes = await fetch(`${baseUrl}/dva/api/v1/machines/work-mac`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: '我的主力开发本' }),
    });
    assert.equal(renameRes.status, 200);
    const reconnected = hub.db.upsertMachineOnline({
      machineId: 'work-mac',
      displayName: 'old-default-hostname.local',
      voiceAliases: [],
      drivers: [],
    });
    assert.equal(reconnected.displayName, '我的主力开发本');

    // One-line node onboarding script endpoint
    const installScriptRes = await fetch(`${baseUrl}/dva/install-node.sh`);
    assert.equal(installScriptRes.status, 200);
    assert.match(await installScriptRes.text(), /dva-node/);

    // 3. Verify DeepSeek reserved model settings & test endpoint
    const testSlotRes = await fetch(`${baseUrl}/dva/api/v1/settings/models/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slot: 'router' }),
    });
    const testReport = (await testSlotRes.json()) as { provider: string; detail: string };
    assert.equal(testReport.provider, 'deepseek');
    assert.match(testReport.detail, /预留/);

    // 4. Verify Named-Frame SSE with Last-Event-ID replay
    const sseController = new AbortController();
    const sseRes = await fetch(`${baseUrl}/dva/api/v1/stream/events?lastEventId=1`, {
      signal: sseController.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const firstChunk = new TextDecoder().decode((await reader.read()).value);
    sseController.abort();
    assert.match(firstChunk, /event: connected/);
  });

  it('supports multi-client (web / h5 / ios) capabilities and JSON / multipart / binary image attachment uploads', async () => {
    const attContextDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-att-ctx-'));
    const cfg = createDefaultHubConfig();
    cfg.server.listen = '127.0.0.1:0';
    cfg.server.db_path = ':memory:';
    cfg.server.admin_token = 'test-secret-token';
    cfg.server.context_dir = attContextDir;
    cfg.models.router = {
      provider: 'mock',
      model: 'mock',
      base_url: '',
      api_key: '',
    };

    const hub = new DvaHubServer({ config: cfg });
    const { port } = await hub.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const authHeaders = { Authorization: 'Bearer test-secret-token' };

    try {
      // 1. Capabilities discovery reports web / h5 / ios channels & attachments support
      const healthRes = await fetch(`${baseUrl}/api/v1/health`);
      assert.equal(healthRes.status, 200);
      const healthBody = (await healthRes.json()) as {
        version: string;
        capabilities: {
          supportedChannels: string[];
          attachments: {
            enabled: boolean;
            maxFiles: number | null;
            unlimited: boolean;
            batchSize: number;
            uploadModes: string[];
          };
        };
      };
      assert.equal(healthBody.version, product.version);
      assert.ok(healthBody.capabilities.supportedChannels.includes('web'));
      assert.ok(healthBody.capabilities.supportedChannels.includes('h5'));
      assert.ok(healthBody.capabilities.supportedChannels.includes('ios'));
      assert.equal(healthBody.capabilities.attachments.enabled, true);
      assert.equal(healthBody.capabilities.attachments.maxFiles, null);
      assert.equal(healthBody.capabilities.attachments.unlimited, true);
      assert.equal(healthBody.capabilities.attachments.batchSize, 6);
      assert.ok(healthBody.capabilities.attachments.uploadModes.includes('binary'));
      assert.ok(healthBody.capabilities.attachments.uploadModes.includes('batch-json'));
      assert.ok(healthBody.capabilities.attachments.uploadModes.includes('batch-multipart'));

      // 1x1 PNG sample bytes
      const pngBytes = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
        'base64',
      );
      const pngDataUrl = `data:image/png;base64,${pngBytes.toString('base64')}`;

      // 2a. Web/H5 JSON dataUrl upload
      const jsonUploadRes = await fetch(`${baseUrl}/api/v1/attachments`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
          'X-Dva-Client': 'h5',
          'X-Dva-Device-Id': 'h5-iphone-1',
        },
        body: JSON.stringify({
          dataUrl: pngDataUrl,
          fileName: 'h5-screenshot.png',
          width: 1,
          height: 1,
        }),
      });
      assert.equal(jsonUploadRes.status, 201);
      const jsonUploadBody = (await jsonUploadRes.json()) as {
        attachment: { attachmentId: string; url: string; mimeType: string; width: number; height: number };
      };
      assert.ok(jsonUploadBody.attachment.attachmentId.startsWith('att_'));
      assert.equal(jsonUploadBody.attachment.mimeType, 'image/png');
      assert.equal(jsonUploadBody.attachment.width, 1);

      // 2b. H5 multipart/form-data upload
      const form = new FormData();
      form.append('file', new Blob([pngBytes], { type: 'image/png' }), 'mobile-photo.png');
      form.append('channel', 'h5');
      const multipartRes = await fetch(`${baseUrl}/api/v1/attachments`, {
        method: 'POST',
        headers: authHeaders,
        body: form,
      });
      assert.equal(multipartRes.status, 201);
      const multipartBody = (await multipartRes.json()) as {
        attachment: { attachmentId: string; fileName: string };
      };
      assert.equal(multipartBody.attachment.fileName, 'mobile-photo.png');

      // 2c. Native iOS raw binary upload (`Content-Type: image/png`)
      const binaryRes = await fetch(`${baseUrl}/api/v1/attachments`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'image/png',
          'X-Dva-Client': 'ios',
          'X-File-Name': encodeURIComponent('ios-capture.png'),
          'X-Image-Width': '1',
          'X-Image-Height': '1',
        },
        body: pngBytes,
      });
      assert.equal(binaryRes.status, 201);
      const binaryBody = (await binaryRes.json()) as {
        attachment: { attachmentId: string; url: string; fileName: string };
      };
      assert.equal(binaryBody.attachment.fileName, 'ios-capture.png');

      // 3. Authenticated attachment fetch (401 without token, 200 with ?token= query for <img>)
      const unauthImgRes = await fetch(`${baseUrl}${binaryBody.attachment.url}`);
      assert.equal(unauthImgRes.status, 401);

      const authImgRes = await fetch(
        `${baseUrl}${binaryBody.attachment.url}?token=${encodeURIComponent('test-secret-token')}`,
      );
      assert.equal(authImgRes.status, 200);
      assert.equal(authImgRes.headers.get('content-type'), 'image/png');
      const fetchedBytes = Buffer.from(await authImgRes.arrayBuffer());
      assert.deepEqual(fetchedBytes, pngBytes);

      // 4. Image-only H5 inbound chat message persists attachments in thread history
      const inboundRes = await fetch(`${baseUrl}/api/v1/gateway/inbound`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
          'X-Dva-Client': 'h5',
          'X-Dva-Device-Id': 'h5-iphone-1',
        },
        body: JSON.stringify({
          inputModality: 'text',
          text: '',
          attachmentIds: [
            jsonUploadBody.attachment.attachmentId,
            binaryBody.attachment.attachmentId,
          ],
        }),
      });
      assert.equal(inboundRes.status, 200);
      const inboundBody = (await inboundRes.json()) as {
        conversationId: string;
        intent: string;
        textReply: string;
      };
      assert.equal(inboundBody.intent, 'chat');
      assert.ok(inboundBody.conversationId.startsWith('conv_'));

      const msgsRes = await fetch(
        `${baseUrl}/api/v1/threads/${encodeURIComponent(inboundBody.conversationId)}/messages`,
        { headers: authHeaders },
      );
      assert.equal(msgsRes.status, 200);
      const msgsBody = (await msgsRes.json()) as {
        messages: Array<{
          role: string;
          sourceChannel: string;
          meta: { attachments?: Array<{ attachmentId: string; url: string }> } | null;
        }>;
      };
      const userMsg = msgsBody.messages.find((m) => m.role === 'user');
      assert.ok(userMsg);
      assert.equal(userMsg.sourceChannel, 'h5');
      assert.equal(userMsg.meta?.attachments?.length, 2);
      assert.equal(
        userMsg.meta?.attachments?.[0]?.attachmentId,
        jsonUploadBody.attachment.attachmentId,
      );

      // 5. Batch JSON & batch multipart uploads + sending > 6 images (14 total) without truncation
      const batchJsonRes = await fetch(`${baseUrl}/api/v1/attachments`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
          'X-Dva-Client': 'web',
        },
        body: JSON.stringify({
          items: [
            ...Array.from({ length: 6 }, (_, i) => ({
              dataUrl: pngDataUrl,
              fileName: `batch-json-${i + 1}.png`,
              width: 1,
              height: 1,
            })),
            // Include 1 invalid entry to verify partial failure isolation
            { dataUrl: 'data:text/plain;base64,aGVsbG8=', fileName: 'bad.txt' },
          ],
        }),
      });
      assert.equal(batchJsonRes.status, 201);
      const batchJsonBody = (await batchJsonRes.json()) as {
        attachments: Array<{ attachmentId: string; fileName: string }>;
        failed: Array<{ index: number; error: string }>;
      };
      assert.equal(batchJsonBody.attachments.length, 6);
      assert.equal(batchJsonBody.failed.length, 1);
      assert.equal(batchJsonBody.failed[0]?.index, 6);

      const batchForm = new FormData();
      for (let i = 0; i < 6; i++) {
        batchForm.append(
          'files',
          new Blob([pngBytes], { type: 'image/png' }),
          `batch-mp-${i + 1}.png`,
        );
      }
      batchForm.append('channel', 'h5');
      const batchMpRes = await fetch(`${baseUrl}/api/v1/attachments`, {
        method: 'POST',
        headers: authHeaders,
        body: batchForm,
      });
      assert.equal(batchMpRes.status, 201);
      const batchMpBody = (await batchMpRes.json()) as {
        attachments: Array<{ attachmentId: string; fileName: string }>;
        failed: Array<{ index: number; error: string }>;
      };
      assert.equal(batchMpBody.attachments.length, 6);
      assert.equal(batchMpBody.failed.length, 0);

      const allFourteenIds = [
        jsonUploadBody.attachment.attachmentId,
        multipartBody.attachment.attachmentId,
        ...batchJsonBody.attachments.map((a) => a.attachmentId),
        ...batchMpBody.attachments.map((a) => a.attachmentId),
      ];
      assert.equal(allFourteenIds.length, 14);

      const manyInboundRes = await fetch(`${baseUrl}/api/v1/gateway/inbound`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
          'X-Dva-Client': 'web',
        },
        body: JSON.stringify({
          inputModality: 'text',
          text: '请帮我汇总这 14 张图',
          attachmentIds: allFourteenIds,
        }),
      });
      assert.equal(manyInboundRes.status, 200);
      const manyInboundBody = (await manyInboundRes.json()) as {
        conversationId: string;
        intent: string;
      };
      const manyMsgsRes = await fetch(
        `${baseUrl}/api/v1/threads/${encodeURIComponent(manyInboundBody.conversationId)}/messages`,
        { headers: authHeaders },
      );
      assert.equal(manyMsgsRes.status, 200);
      const manyMsgsBody = (await manyMsgsRes.json()) as {
        messages: Array<{
          role: string;
          meta: { attachments?: Array<{ attachmentId: string }> } | null;
        }>;
      };
      const manyUserMsg = manyMsgsBody.messages.find((m) => m.role === 'user');
      assert.ok(manyUserMsg);
      assert.equal(manyUserMsg.meta?.attachments?.length, 14);
      assert.deepEqual(
        manyUserMsg.meta?.attachments?.map((a) => a.attachmentId),
        allFourteenIds,
      );
    } finally {
      for (const conv of hub.db.listConversations(200)) {
        await fetch(`${baseUrl}/api/v1/conversations/${encodeURIComponent(conv.conversationId)}`, {
          method: 'DELETE',
          headers: authHeaders,
        }).catch(() => undefined);
      }
      assert.equal(hub.db.listConversations(200).length, 0);
      await hub.stop();
      fs.rmSync(attContextDir, { recursive: true, force: true });
    }
  });

  it('deduplicates retried gateway inbound requests sharing the same requestId', async () => {
    const cfg = createDefaultHubConfig();
    cfg.server.listen = '127.0.0.1:0';
    cfg.server.db_path = ':memory:';
    cfg.server.context_dir = tmpContextDir;
    cfg.server.admin_token = 'test-secret-token';
    cfg.models.router.provider = 'mock';
    cfg.models.planner.provider = 'mock';
    cfg.channels.feishu.enabled = false;

    const testHub = new DvaHubServer({
      config: cfg,
      allowDevAutoRegister: true,
    });
    const { port } = await testHub.start();
    const testBaseUrl = `http://127.0.0.1:${port}`;
    const authHeaders = {
      Authorization: 'Bearer test-secret-token',
      'Content-Type': 'application/json',
    };

    try {
      const reqId = 'req_idempotent_retry_01';
      const convId = 'conv_idempotent_01';
      const payload = JSON.stringify({
        requestId: reqId,
        channel: 'h5',
        conversationId: convId,
        inputModality: 'text',
        text: '你好，测试弱网重试去重',
      });

      const [r1, r2] = await Promise.all([
        fetch(`${testBaseUrl}/api/v1/gateway/inbound`, {
          method: 'POST',
          headers: authHeaders,
          body: payload,
        }),
        fetch(`${testBaseUrl}/api/v1/gateway/inbound`, {
          method: 'POST',
          headers: authHeaders,
          body: payload,
        }),
      ]);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      const b1 = (await r1.json()) as { conversationId: string; requestId: string; textReply: string };
      const b2 = (await r2.json()) as { conversationId: string; requestId: string; textReply: string };
      assert.equal(b1.conversationId, convId);
      assert.equal(b2.conversationId, convId);
      assert.equal(b1.requestId, reqId);
      assert.equal(b2.requestId, reqId);

      // Sequential replay shortly after completion also reuses the cached reply without duplicating DB rows
      const r3 = await fetch(`${testBaseUrl}/api/v1/gateway/inbound`, {
        method: 'POST',
        headers: authHeaders,
        body: payload,
      });
      assert.equal(r3.status, 200);

      const msgsRes = await fetch(`${testBaseUrl}/api/v1/threads/${encodeURIComponent(convId)}/messages`, {
        headers: { Authorization: 'Bearer test-secret-token' },
      });
      assert.equal(msgsRes.status, 200);
      const msgsBody = (await msgsRes.json()) as { messages: Array<{ role: string }> };
      const userMsgs = msgsBody.messages.filter((m) => m.role === 'user');
      const assistantMsgs = msgsBody.messages.filter((m) => m.role === 'assistant');
      assert.equal(userMsgs.length, 1);
      assert.equal(assistantMsgs.length, 1);
    } finally {
      for (const conv of testHub.db.listConversations(200)) {
        await fetch(`${testBaseUrl}/api/v1/conversations/${encodeURIComponent(conv.conversationId)}`, {
          method: 'DELETE',
          headers: { Authorization: 'Bearer test-secret-token' },
        }).catch(() => undefined);
      }
      assert.equal(testHub.db.listConversations(200).length, 0);
      await testHub.stop();
    }
  });

  it('serves standalone /memory route and full memory visualizer governance APIs', async () => {
    // 1. Standalone route /memory and /dva/memory + trailing slash redirect
    const pageRes = await fetch(`${baseUrl}/memory`);
    assert.equal(pageRes.status, 200);
    const html = await pageRes.text();
    assert.ok(html.includes('进化'), 'memory.html should render title 进化');
    assert.ok(html.includes('tab-timeline') && html.includes('tab-library') && html.includes('tab-governance'));

    const subpathPageRes = await fetch(`${baseUrl}/dva/memory`);
    assert.equal(subpathPageRes.status, 200);
    await subpathPageRes.text();

    const slashRedirect = await fetch(`${baseUrl}/dva/memory/`, { redirect: 'manual' });
    assert.equal(slashRedirect.status, 308);
    assert.equal(slashRedirect.headers.get('location'), '/dva/memory');
    await slashRedirect.text();

    // 2. GET /api/v1/context includes memorySummary for Settings entry card
    const ctxRes = await fetch(`${baseUrl}/api/v1/context`);
    assert.equal(ctxRes.status, 200);
    const ctxData = (await ctxRes.json()) as { memorySummary?: { l0Bytes: number; l0MaxBytes: number; totalRules: number } };
    assert.ok(ctxData.memorySummary);
    assert.equal(ctxData.memorySummary.l0MaxBytes, 2048);
    assert.ok(ctxData.memorySummary.l0Bytes > 0);

    // 3. CRUD + promote/demote + cleanup via /api/v1/memory/*
    const addRes = await fetch(`${baseUrl}/api/v1/memory/entries`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tier: 'L1', group: 'project', scope: 'air:dva', text: '提交前必过 bench:local' }),
    });
    assert.equal(addRes.status, 200);
    await addRes.json();

    const ov1Res = await fetch(`${baseUrl}/api/v1/memory/overview`);
    assert.equal(ov1Res.status, 200);
    const ov1 = (await ov1Res.json()) as {
      summary: { totalRules: number; recent7dEvents: number };
      l1Projects: Array<{ doc: string; entries: Array<{ lineIndex: number; text: string }> }>;
      episodes: Array<{ action: string; source: string; text?: string }>;
    };
    assert.ok(ov1.summary.totalRules >= 2);
    assert.ok(ov1.summary.recent7dEvents >= 1);
    const projEntry = ov1.l1Projects[0]!.entries[0]!;
    assert.equal(projEntry.text, '提交前必过 bench:local');

    // Edit
    const editRes = await fetch(`${baseUrl}/api/v1/memory/entries`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        doc: ov1.l1Projects[0]!.doc,
        lineIndex: projEntry.lineIndex,
        previousText: projEntry.text,
        text: '提交前必须通过全量门禁',
      }),
    });
    assert.equal(editRes.status, 200);
    await editRes.json();

    // Promote L1 -> L0
    const moveRes = await fetch(`${baseUrl}/api/v1/memory/entries/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        doc: ov1.l1Projects[0]!.doc,
        lineIndex: projEntry.lineIndex,
        text: '提交前必须通过全量门禁',
        targetTier: 'L0',
      }),
    });
    assert.equal(moveRes.status, 200);
    await moveRes.json();

    // Cleanup test memory
    const addTestRes = await fetch(`${baseUrl}/api/v1/memory/entries`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tier: 'L0', text: 'dva-bench 临时测试记忆' }),
    });
    assert.equal(addTestRes.status, 200);
    await addTestRes.json();
    const cleanupRes = await fetch(`${baseUrl}/api/v1/memory/cleanup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'reset_test' }),
    });
    assert.equal(cleanupRes.status, 200);
    const cleanupOut = (await cleanupRes.json()) as { removedCount: number };
    assert.ok(cleanupOut.removedCount >= 1);
  });
});
