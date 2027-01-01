import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  NETWORK_SAFETY_PROMPT,
  createDefaultHubConfig,
  createDefaultNodeConfig,
  type AgentDriver,
  type DriverCapabilityDescriptor,
  type DriverHealthReport,
  type DriverStartTurnInput,
  type DriverTurnResult,
} from '@dva/protocol';
import { DvaHubServer, stageBrainImagesForCli } from '@dva/hub';
import { AntigravityConversationDriver } from '@dva/driver-antigravity';
import { selectHighestSemverBinary } from '@dva/driver-codex';
import { DvaNodeDaemon } from './daemon.js';
import { discoverLocalGitProjects } from './local-inspector.js';

class BenchProgrammableDriver implements AgentDriver {
  public readonly turns: DriverStartTurnInput[] = [];
  public readonly deletedSessions: string[] = [];

  constructor(
    public readonly agentKind: string,
    private readonly fn: (input: DriverStartTurnInput, attempt: number) => Promise<DriverTurnResult>,
  ) {}

  async getDescriptor(): Promise<DriverCapabilityDescriptor> {
    return {
      agentKind: this.agentKind,
      enabled: true,
      healthy: true,
      supportsResume: true,
      supportsSteer: true,
      supportsFork: true,
      supportsNativePlan: true,
      voiceAliases: [this.agentKind],
      capabilitiesTags: ['bench'],
      version: '0.180.0-bench',
    };
  }

  async doctor(): Promise<DriverHealthReport> {
    return {
      healthy: true,
      version: '0.180.0-bench',
      authenticated: true,
      detail: 'Bench programmable driver healthy',
    };
  }

  async runTurn(input: DriverStartTurnInput): Promise<DriverTurnResult> {
    this.turns.push(input);
    return this.fn(input, this.turns.length);
  }

  async interrupt(): Promise<boolean> {
    return true;
  }

  async deleteSession(nativeSessionId: string): Promise<boolean> {
    this.deletedSessions.push(nativeSessionId);
    return true;
  }
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number = 8000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 35));
  }
  throw new Error(`Acceptance condition timed out after ${timeoutMs}ms`);
}

function initTempGitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'bench@dva.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'D.va Bench'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Isolated Bench Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'chore: init bench repo'], { cwd: dir });
}

describe('D.va Mandatory Isolated Acceptance Benchcase Suite (BC-01 .. BC-08)', () => {
  let tmpRoot: string;
  let projectsScanRoot: string;
  let primaryRepoDir: string;
  let nestedRepoDir: string;
  let hub: DvaHubServer;
  let daemon: DvaNodeDaemon | null = null;
  let mockLlmServer: http.Server | null = null;
  let hubPort: number;
  let baseUrl: string;
  const adminToken = 'bench_admin_secret_token';
  const nodeToken = 'bench_node_secret_token';

  const authHeaders = {
    Authorization: `Bearer ${adminToken}`,
    'Content-Type': 'application/json',
  };

  beforeEach(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-acceptance-bench-'));
    projectsScanRoot = path.join(tmpRoot, 'Projects');
    primaryRepoDir = path.join(projectsScanRoot, 'dva-bench-app');
    nestedRepoDir = path.join(projectsScanRoot, 'studio', 'quest-demo');
    initTempGitRepo(primaryRepoDir);
    initTempGitRepo(nestedRepoDir);

    const hubCfg = createDefaultHubConfig();
    hubCfg.server.listen = '127.0.0.1:0';
    hubCfg.server.base_path = '/dva';
    hubCfg.server.admin_token = adminToken;
    hubCfg.server.db_path = path.join(tmpRoot, 'hub.sqlite');
    hubCfg.server.context_dir = path.join(tmpRoot, 'context');
    hubCfg.models.router.provider = 'mock';
    hubCfg.models.planner.provider = 'mock';
    hubCfg.channels.feishu.enabled = false;

    hub = new DvaHubServer({ config: hubCfg });
    const started = await hub.start();
    hubPort = started.port;
    baseUrl = `http://127.0.0.1:${hubPort}/dva`;

    hub.db.registerMachineWithPresetToken({
      machineId: 'bench-mac',
      displayName: '默认主机名',
      token: nodeToken,
      voiceAliases: ['测试本机'],
    });
  });

  afterEach(async () => {
    try {
      for (const conv of hub.db.listConversations(200)) {
        await fetch(`${baseUrl}/api/v1/conversations/${encodeURIComponent(conv.conversationId)}`, {
          method: 'DELETE',
          headers: authHeaders,
        }).catch(() => undefined);
      }
      assert.equal(
        hub.db.listConversations(200).length,
        0,
        'All test conversations created during bench must be deleted cleanly',
      );
    } finally {
      if (daemon) {
        await daemon.stop();
        daemon = null;
      }
      if (mockLlmServer) {
        await new Promise<void>((r) => mockLlmServer!.close(() => r()));
        mockLlmServer = null;
      }
      await hub.stop();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  async function startBenchDaemon(
    driverOrList: AgentDriver | AgentDriver[],
  ): Promise<DvaNodeDaemon> {
    const driversArr = Array.isArray(driverOrList) ? driverOrList : [driverOrList];
    const discovered = discoverLocalGitProjects([projectsScanRoot], []);
    const nodeCfg = createDefaultNodeConfig(primaryRepoDir);
    nodeCfg.node.machine_id = 'bench-mac';
    nodeCfg.node.display_name = '默认主机名';
    nodeCfg.node.hub_wss_url = `ws://127.0.0.1:${hubPort}/dva/ws/node`;
    nodeCfg.node.runtime_socket = path.join(tmpRoot, `runtime-${Date.now()}.sock`);
    nodeCfg.node.token_path = path.join(tmpRoot, 'node.token');
    nodeCfg.node.worktrees_dir = path.join(tmpRoot, 'worktrees');
    nodeCfg.node.prevent_sleep_while_running = false;
    nodeCfg.projects = discovered;

    const d = new DvaNodeDaemon({
      config: nodeCfg,
      token: nodeToken,
      customDrivers: new Map<string, AgentDriver>(driversArr.map((drv) => [drv.agentKind, drv])),
      milestoneWindowMs: 40,
    });
    await d.start();
    await waitFor(() => hub.nodeMux.isMachineOnline('bench-mac'));
    return d;
  }

  it('BC-01 & BC-02: streams multi-chunk SSE deltas without @@DVA_META@@ leakage, handles plain LLM chat without misrouting to tasks, auto-names <=8 chars, preserves multi-chat history & tracks device source', async () => {
    await hub.contextEngine.learn({ kind: 'engineering', key: 'html', text: 'HTML 报告统一交付至测试站' });
    const requests: string[] = [];
    let llmCallCount = 0;
    mockLlmServer = http.createServer((_req, res) => {
      let body = '';
      _req.setEncoding('utf8').on('data', chunk => { body += chunk; });
      _req.on('end', () => requests.push(body));
      llmCallCount++;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      // Call 2 simulates an LLM obeying "only reply 4 chars" without @@DVA_META@@ header
      const frames =
        llmCallCount === 2
          ? [{ choices: [{ delta: { content: '验收通过' } }] }]
          : [
              { choices: [{ delta: { reasoning_content: '正在梳理系统分层…' } }] },
              { choices: [{ delta: { content: '@@DVA_META@@{"intent":"chat",' } }] },
              { choices: [{ delta: { content: '"conv_title":"跨端架构方案探讨超长裁剪测试","voice_ack":"好"}\n' } }] },
              { choices: [{ delta: { content: '## 核心结论\n' } }] },
              { choices: [{ delta: { content: '采用 Hub 中心编排' } }] },
              { choices: [{ delta: { content: '与反向 WSS 节点连接。' } }] },
            ];
      let idx = 0;
      const timer = setInterval(() => {
        if (idx >= frames.length) {
          clearInterval(timer);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.write(`data: ${JSON.stringify(frames[idx++])}\n\n`);
      }, 15);
    });
    await new Promise<void>((r) => mockLlmServer!.listen(0, '127.0.0.1', () => r()));
    const llmAddr = mockLlmServer.address() as { port: number };

    await fetch(`${baseUrl}/api/v1/settings/models`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        router: {
          provider: 'openai-compatible',
          model: 'bench-stream-model',
          base_url: `http://127.0.0.1:${llmAddr.port}/v1`,
          api_key: 'sk-bench',
        },
      }),
    });

    // Subscribe to real SSE stream
    const receivedContentDeltas: string[] = [];
    const receivedThinkingDeltas: string[] = [];
    const sseAbort = new AbortController();
    const sseReady = new Promise<void>((resolve) => {
      const req = http.get(
        `${baseUrl}/api/v1/stream/events?token=${encodeURIComponent(adminToken)}`,
        { signal: sseAbort.signal },
        (res) => {
          let buf = '';
          let curEvent = '';
          res.on('data', (chunk: Buffer) => {
            buf += chunk.toString('utf8');
            let nl: number;
            while ((nl = buf.indexOf('\n')) !== -1) {
              const line = buf.slice(0, nl).trimEnd();
              buf = buf.slice(nl + 1);
              if (line.startsWith('event:')) {
                curEvent = line.slice(6).trim();
                if (curEvent === 'connected') resolve();
              } else if (line.startsWith('data:') && curEvent === 'stream.delta') {
                const payload = JSON.parse(line.slice(5).trim()) as {
                  kind: 'thinking' | 'content';
                  delta: string;
                };
                if (payload.kind === 'thinking') receivedThinkingDeltas.push(payload.delta);
                else receivedContentDeltas.push(payload.delta);
              }
            }
          });
        },
      );
      req.on('error', () => undefined);
    });
    await sseReady;

    // Conversation 1 from iOS device
    const r1 = await fetch(`${baseUrl}/api/v1/gateway/inbound`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        requestId: 'req_bc01_a',
        channel: 'ios',
        sourceDeviceId: 'ios-iphone16pro',
        conversationId: 'conv_bench_a',
        inputModality: 'text',
        text: '和我聊聊 HTML 跨端架构设计方案',
      }),
    });
    assert.equal(r1.status, 200);
    assert.match(requests[0]!, /汇报偏好/);
    assert.match(requests[0]!, /交付至测试站/);
    const out1 = (await r1.json()) as { textReply: string; conversationId: string };
    assert.equal(out1.conversationId, 'conv_bench_a');
    assert.equal(out1.textReply.includes('@@DVA_META@@'), false);
    assert.match(out1.textReply, /反向 WSS 节点连接/);

    assert.ok(receivedThinkingDeltas.length >= 1, 'Expected thinking SSE delta');
    assert.ok(receivedContentDeltas.length >= 2, 'Expected incremental content SSE deltas');
    assert.equal(receivedContentDeltas.join('').includes('@@DVA_META@@'), false);

    // Conversation 2 ("New Chat") from Web device — plain LLM reply without @@DVA_META@@ must stay intent='chat' and emit SSE delta!
    const beforePlainDeltaCount = receivedContentDeltas.length;
    const rPlain = await fetch(`${baseUrl}/api/v1/gateway/inbound`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        requestId: 'req_bc01_plain',
        channel: 'cli',
        conversationId: 'conv_bench_plain',
        inputModality: 'text',
        text: '请只回复验收通过四个字',
      }),
    });
    assert.equal(rPlain.status, 200);
    assert.doesNotMatch(requests[1]!, /交付至测试站/);
    const outPlain = (await rPlain.json()) as { intent: string; textReply: string; task: unknown };
    assert.equal(outPlain.intent, 'chat');
    assert.equal(outPlain.textReply, '验收通过');
    assert.equal(outPlain.task, null, 'Plain chat reply must NEVER accidentally dispatch a task');
    assert.ok(receivedContentDeltas.length > beforePlainDeltaCount, 'Plain chat must still emit SSE stream.delta');

    // Conversation 3 ("New Chat") from Web device — must NOT overwrite or hide Conversation 1
    const r2 = await fetch(`${baseUrl}/api/v1/gateway/inbound`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        requestId: 'req_bc01_b',
        channel: 'web',
        sourceDeviceId: 'mac-web-air',
        conversationId: 'conv_bench_b',
        inputModality: 'text',
        text: '记住：每次提交前必须跑过验收用例',
      }),
    });
    assert.equal(r2.status, 200);
    sseAbort.abort();

    const stateRes = await fetch(`${baseUrl}/api/v1/state`, { headers: authHeaders });
    const stateJson = (await stateRes.json()) as {
      conversations: Array<{
        conversationId: string;
        title: string;
        sourceChannel: string;
        sourceDeviceId: string | null;
      }>;
    };
    const convA = stateJson.conversations.find((c) => c.conversationId === 'conv_bench_a');
    const convB = stateJson.conversations.find((c) => c.conversationId === 'conv_bench_b');
    assert.ok(convA, 'First conversation must remain preserved in history');
    assert.ok(convB, 'Second conversation must coexist in history');
    assert.ok(Array.from(convA.title).length <= 8, `Expected <=8 char title, got '${convA.title}'`);
    assert.ok(Array.from(convB.title).length <= 8, `Expected <=8 char title, got '${convB.title}'`);
    assert.equal(convA.sourceChannel, 'ios');
    assert.equal(convA.sourceDeviceId, 'ios-iphone16pro');
    assert.equal(convB.sourceChannel, 'web');
    assert.equal(convB.sourceDeviceId, 'mac-web-air');
  });

  it('BC-03 & BC-04: persists custom client rename across daemon restarts, auto-discovers nested git repos, and passes isolated /api/v1/bench/verify-node', async () => {
    const codexDriver = new BenchProgrammableDriver('codex', async (input) => {
      if (input.prompt.includes('bench-probe.txt')) {
        const marker = input.prompt.match(/BENCH_OK_[a-zA-Z0-9_-]+/)?.[0] || 'BENCH_OK';
        fs.writeFileSync(path.join(input.cwd, 'bench-probe.txt'), `${marker}\n`, 'utf8');
      }
      return {
        nativeSessionId: 'codex_bench_sess',
        status: 'done',
        finalSummaryMd: 'OK',
      };
    });

    daemon = await startBenchDaemon(codexDriver);

    // Rename machine to 'Air'
    const renameRes = await fetch(`${baseUrl}/api/v1/machines/bench-mac`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ displayName: 'Air' }),
    });
    assert.equal(renameRes.status, 200);

    // Restart daemon (sends `displayName: '默认主机名'` in `node.hello`)
    await daemon.stop();
    daemon = await startBenchDaemon(codexDriver);

    const stateRes = await fetch(`${baseUrl}/api/v1/state`, { headers: authHeaders });
    const stateData = (await stateRes.json()) as {
      machines: Array<{ machineId: string; displayName: string; status: string }>;
      projects: Array<{ projectId: string; name: string }>;
    };
    const machine = stateData.machines.find((m) => m.machineId === 'bench-mac')!;
    assert.equal(machine.displayName, 'Air', 'Custom machine name must survive daemon reconnect');
    assert.equal(stateData.projects.length, 2, 'Both top-level and nested git repos must be auto-discovered');

    // Verify configurable D.va avatar upload, binary serving, invalid rejection & reset
    const tinyPngB64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const putAvatarRes = await fetch(`${baseUrl}/api/v1/settings/appearance`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ avatarUrl: `data:image/png;base64,${tinyPngB64}` }),
    });
    assert.equal(putAvatarRes.status, 200);
    const putAvatarBody = (await putAvatarRes.json()) as {
      ok: boolean;
      avatarUrl: string;
      isCustom: boolean;
    };
    assert.equal(putAvatarBody.ok, true);
    assert.equal(putAvatarBody.isCustom, true);
    assert.match(putAvatarBody.avatarUrl, /^\/api\/v1\/avatar\?v=\d+$/);

    const avatarBinRes = await fetch(`${baseUrl}${putAvatarBody.avatarUrl}`);
    assert.equal(avatarBinRes.status, 200);
    assert.equal(avatarBinRes.headers.get('content-type'), 'image/png');
    const avatarBuf = Buffer.from(await avatarBinRes.arrayBuffer());
    assert.equal(avatarBuf.toString('base64'), tinyPngB64);

    const invalidAvatarRes = await fetch(`${baseUrl}/api/v1/settings/appearance`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ avatarUrl: 'javascript:alert(1)' }),
    });
    assert.equal(invalidAvatarRes.status, 400);

    const resetAvatarRes = await fetch(`${baseUrl}/api/v1/settings/appearance`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ avatarUrl: './dva2.jpg' }),
    });
    assert.equal(resetAvatarRes.status, 200);
    const resetAvatarBody = (await resetAvatarRes.json()) as { avatarUrl: string; isCustom: boolean };
    assert.equal(resetAvatarBody.avatarUrl, './dva2.jpg');
    assert.equal(resetAvatarBody.isCustom, false);

    // Run isolated node bench verification
    const verifyRes = await fetch(`${baseUrl}/api/v1/bench/verify-node`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ runScratchTurn: true }),
    });
    assert.equal(verifyRes.status, 200);
    const verifyJson = (await verifyRes.json()) as {
      ok: boolean;
      displayName: string;
      repoCount: number;
      bench: { scratchVerified: boolean };
    };
    assert.equal(verifyJson.ok, true);
    assert.equal(verifyJson.displayName, 'Air');
    assert.ok(verifyJson.repoCount >= 1);
    assert.equal(verifyJson.bench.scratchVerified, true);
    // Ensure isolated verify-node created ZERO tasks in Hub DB
    assert.equal(hub.db.listTasks().length, 0);
  });

  it('BC-05 & BC-06: recovers failed task after full dva-node restart (clearing activeSessions), scopes diffStat to newly created untracked files, and supports 1-click /retry', async () => {
    // Pre-existing dirty tracked file BEFORE task starts — must NOT pollute task diffStat!
    fs.writeFileSync(path.join(primaryRepoDir, 'README.md'), '# Dirty Before Task\n', 'utf8');

    let shouldFail = true;
    const codexDriver = new BenchProgrammableDriver('codex', async (input) => {
      if (shouldFail) {
        return {
          nativeSessionId: '',
          status: 'failed',
          finalSummaryMd:
            'Codex 执行失败：{"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The \'gpt-6.3-astra\' model is not supported","code":"model_not_found"}}',
          errorMessage: 'model_not_found',
        };
      }
      input.callbacks.onStreamChunk('stdout', 'Writing docs/QUICKSTART.md...\n');
      const docsDir = path.join(input.cwd, 'docs');
      fs.mkdirSync(docsDir, { recursive: true });
      fs.writeFileSync(
        path.join(docsDir, 'QUICKSTART.md'),
        '# Quickstart\n\n1. npm install\n2. npm run hub\n',
        'utf8',
      );
      return {
        nativeSessionId: 'codex_real_thread_02',
        status: 'done',
        finalSummaryMd: '已新建 `docs/QUICKSTART.md`（共 4 行），未提交 Git commit。',
      };
    });

    daemon = await startBenchDaemon(codexDriver);

    const project = hub.db.getProject('bench-mac:dva-bench-app')!;
    await hub.contextEngine.learn({ kind: 'engineering', key: '分支', text: '分支默认用旧前缀' }, project);
    // 1. Initial task dispatch fails on Attempt 1 (also verifies <=10-char task title & originConversationId mapping)
    hub.db.upsertConversation({
      conversationId: 'conv_origin_demo',
      title: '启动速查文档',
      sourceChannel: 'web',
    });
    const task = await hub.orchestrator.dispatchDirectTask({
      projectId: 'bench-mac:dva-bench-app',
      agentKind: 'codex',
      prompt: '帮我在本地项目下新建一个 docs/QUICKSTART.md，写一份极简速查说明，不要提交 git commit',
      sourceChannel: 'web',
      sourceDeviceId: 'mac-web-bench',
      originConversationId: 'conv_origin_demo',
    });
    assert.ok(
      Array.from(task.title).length <= 10,
      `Task title must be <= 10 chars, got '${task.title}'`,
    );
    assert.equal(task.originConversationId, 'conv_origin_demo');

    const pushTitleTask = await hub.orchestrator.dispatchDirectTask({
      projectId: 'bench-mac:dva-bench-app',
      agentKind: 'codex',
      prompt: '当前 Air 上 Dva 项目代码是不是都没推送？请你提交 push一下',
      sourceChannel: 'web',
      originConversationId: 'conv_origin_demo',
    });
    assert.ok(
      Array.from(pushTitleTask.title).length <= 10,
      `Second task title must be <= 10 chars, got '${pushTitleTask.title}'`,
    );
    assert.equal(pushTitleTask.originConversationId, 'conv_origin_demo');

    await waitFor(() => hub.db.getTask(task.taskId)?.status === 'failed');
    assert.match(codexDriver.turns[0]!.sharedAgentNotesMd ?? '', /旧前缀/);
    await hub.contextEngine.learn({ kind: 'engineering', key: '分支', text: '分支默认用新前缀' }, project);
    const failedTask = hub.db.getTask(task.taskId)!;
    assert.equal(failedTask.diffStat?.filesChanged ?? 0, 0, 'Pre-existing dirty README.md must not be attributed to failed task');

    // 2. Simulate full `dva-node` LaunchAgent restart -> completely wipes `activeSessions` in RAM!
    await daemon.stop();
    shouldFail = false;
    daemon = await startBenchDaemon(codexDriver);

    // 3. Follow up inside the Task Thread (`replyToTaskId`) just like typing in the Task page
    const followupStartMs = Date.now();
    const followRes = await fetch(`${baseUrl}/api/v1/gateway/inbound`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        requestId: 'req_bc05_retry',
        channel: 'web',
        sourceDeviceId: 'mac-web-bench',
        inputModality: 'text',
        text: '重新执行刚才新建 docs/QUICKSTART.md 的任务',
        replyToTaskId: task.taskId,
      }),
    });
    const followupElapsedMs = Date.now() - followupStartMs;
    assert.equal(followRes.status, 200);
    assert.ok(followupElapsedMs < 800, `Task-thread direct routing should be instant, took ${followupElapsedMs}ms`);

    await waitFor(() => hub.db.getTask(task.taskId)?.status === 'done');

    // Verify rehydrated driver turn received `mode: 'new'` (since attempt 1 never established native thread) + original task prompt!
    const recoveryTurn = codexDriver.turns[codexDriver.turns.length - 1]!;
    assert.match(recoveryTurn.sharedAgentNotesMd ?? '', /新前缀/);
    assert.doesNotMatch(recoveryTurn.sharedAgentNotesMd ?? '', /旧前缀/);
    assert.equal(recoveryTurn.mode, 'new');
    assert.match(recoveryTurn.prompt, /docs\/QUICKSTART\.md/);
    assert.match(recoveryTurn.prompt, /不要提交 git commit/);

    // Verify untracked `docs/QUICKSTART.md` IS captured in `diffStat` while pre-existing dirty `README.md` is excluded!
    const doneTask = hub.db.getTask(task.taskId)!;
    assert.equal(doneTask.diffStat?.filesChanged, 1);
    assert.equal(doneTask.diffStat?.files[0]?.path, 'docs/QUICKSTART.md');
    assert.equal(doneTask.diffStat?.files[0]?.status, 'added');

    const diffApiRes = await fetch(`${baseUrl}/api/v1/tasks/${task.taskId}/diff`, {
      headers: authHeaders,
    });
    assert.equal(diffApiRes.status, 200);
    const diffPayload = (await diffApiRes.json()) as { unifiedDiff: string };
    assert.match(diffPayload.unifiedDiff, /\+\# Quickstart/);

    // 4. Also verify 1-click `POST /api/v1/tasks/:id/retry` clears stale diffStat while running and recovers after daemon restart
    let unblockTurn: (() => void) | null = null;
    const gatedCodexDriver = new BenchProgrammableDriver('codex', async (input) => {
      await new Promise<void>((resolve) => {
        unblockTurn = resolve;
      });
      const docsDir = path.join(input.cwd, 'docs');
      fs.mkdirSync(docsDir, { recursive: true });
      fs.writeFileSync(path.join(docsDir, 'QUICKSTART.md'), '# Quickstart v2\n', 'utf8');
      return {
        nativeSessionId: 'codex_real_thread_03',
        status: 'done',
        finalSummaryMd: '已更新 `docs/QUICKSTART.md`。',
      };
    });

    await daemon.stop();
    daemon = await startBenchDaemon(gatedCodexDriver);
    const oneClickRes = await fetch(`${baseUrl}/api/v1/tasks/${task.taskId}/retry`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(oneClickRes.status, 200);
    const midRunTask = hub.db.getTask(task.taskId)!;
    assert.equal(midRunTask.status, 'running');
    assert.equal(midRunTask.diffStat, null, 'Stale diffStat from prior turn must reset to null while running');

    await waitFor(() => unblockTurn !== null);
    unblockTurn!();
    await waitFor(() => hub.db.getTask(task.taskId)?.status === 'done');
  });

  it('BC-07 & BC-08: guarantees visible error persistence when node is offline and selects highest semver codex binary', async () => {
    const codexDriver = new BenchProgrammableDriver('codex', async () => ({
      nativeSessionId: 'codex_s1',
      status: 'failed',
      finalSummaryMd: '执行失败：初始错误',
    }));
    daemon = await startBenchDaemon(codexDriver);

    const task = await hub.orchestrator.dispatchDirectTask({
      projectId: 'bench-mac:dva-bench-app',
      agentKind: 'codex',
      prompt: '测试离线异常透传',
      sourceChannel: 'web',
    });
    await waitFor(() => hub.db.getTask(task.taskId)?.status === 'failed');

    // Disconnect daemon completely so machine goes offline
    await daemon.stop();
    daemon = null;
    await waitFor(() => !hub.nodeMux.isMachineOnline('bench-mac'));

    const res = await fetch(`${baseUrl}/api/v1/gateway/inbound`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        requestId: 'req_bc07_offline',
        channel: 'web',
        inputModality: 'text',
        text: '继续执行',
        replyToTaskId: task.taskId,
      }),
    });
    assert.equal(res.status, 200);

    const msgsRes = await fetch(`${baseUrl}/api/v1/threads/${task.taskId}/messages`, {
      headers: authHeaders,
    });
    const msgsJson = (await msgsRes.json()) as {
      messages: Array<{ role: string; contentMd: string; meta: Record<string, unknown> | null }>;
    };
    const lastMsg = msgsJson.messages[msgsJson.messages.length - 1]!;
    assert.equal(lastMsg.role, 'assistant');
    assert.equal(lastMsg.meta?.kind, 'error');
    assert.match(lastMsg.contentMd, /离线/);

    // BC-08: Multi-version `codex` binary selection (`0.180.0-alpha.5.1` > `0.133.0`)
    const oldBin = path.join(tmpRoot, 'codex-0.133');
    const newBin = path.join(tmpRoot, 'codex-0.180');
    fs.writeFileSync(oldBin, '#!/usr/bin/env sh\necho "codex-cli 0.133.0"\n', { mode: 0o755 });
    fs.writeFileSync(newBin, '#!/usr/bin/env sh\necho "codex-cli 0.180.0-alpha.5.1"\n', { mode: 0o755 });
    assert.equal(selectHighestSemverBinary([oldBin, newBin], oldBin), newBin);
  });

  it('BC-09: enforces Email OTP allowlist login, disables static password once SMTP is ready, persists 7-day sessions, audits client commands/files, and emails task & digest reports', async () => {
    interface CapturedMail {
      to: string[];
      subject: string;
      html: string;
    }
    const capturedMails: CapturedMail[] = [];

    // Spin up a real local RFC 5321 SMTP server
    const smtpServer = net.createServer((sock) => {
      sock.write('220 localhost ESMTP DvaBenchMail\r\n');
      let buf = '';
      let authStage: 'none' | 'user' | 'pass' = 'none';
      let inData = false;
      let dataLines: string[] = [];
      let rcpts: string[] = [];

      sock.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        let idx: number;
        while ((idx = buf.indexOf('\r\n')) !== -1) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 2);

          if (inData) {
            if (line === '.') {
              inData = false;
              const rawMsg = dataLines.join('\n');
              const splitIdx = rawMsg.indexOf('\n\n');
              const headerPart = splitIdx !== -1 ? rawMsg.slice(0, splitIdx) : rawMsg;
              const bodyPart = splitIdx !== -1 ? rawMsg.slice(splitIdx + 2) : '';
              const subjMatch = headerPart.match(/^Subject:\s*(.+)$/im);
              let subject = subjMatch?.[1]?.trim() || '';
              const b64Subj = subject.match(/^=\?UTF-8\?B\?([^?]+)\?=$/i);
              if (b64Subj) {
                subject = Buffer.from(b64Subj[1]!, 'base64').toString('utf8');
              }
              const html = Buffer.from(bodyPart.replace(/\s+/g, ''), 'base64').toString('utf8');
              capturedMails.push({ to: [...rcpts], subject, html });
              dataLines = [];
              sock.write('250 2.0.0 Queued\r\n');
            } else {
              dataLines.push(line);
            }
            continue;
          }

          if (authStage === 'user') {
            authStage = 'pass';
            sock.write('334 UGFzc3dvcmQ6\r\n');
            continue;
          }
          if (authStage === 'pass') {
            authStage = 'none';
            sock.write('235 2.7.0 Authentication successful\r\n');
            continue;
          }

          const upper = line.toUpperCase();
          if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
            sock.write('250-localhost\r\n250 AUTH LOGIN PLAIN\r\n');
          } else if (upper === 'AUTH LOGIN') {
            authStage = 'user';
            sock.write('334 VXNlcm5hbWU6\r\n');
          } else if (upper.startsWith('AUTH PLAIN')) {
            sock.write('235 2.7.0 Authentication successful\r\n');
          } else if (upper.startsWith('MAIL FROM:')) {
            rcpts = [];
            sock.write('250 2.1.0 OK\r\n');
          } else if (upper.startsWith('RCPT TO:')) {
            const m = line.match(/<([^>]+)>/);
            if (m?.[1]) rcpts.push(m[1]);
            sock.write('250 2.1.5 OK\r\n');
          } else if (upper === 'DATA') {
            inData = true;
            dataLines = [];
            sock.write('354 End data with <CR><LF>.<CR><LF>\r\n');
          } else if (upper === 'QUIT') {
            sock.write('221 2.0.0 Bye\r\n');
            sock.end();
          } else {
            sock.write('250 OK\r\n');
          }
        }
      });
    });

    await new Promise<void>((r) => smtpServer.listen(0, '127.0.0.1', () => r()));
    const smtpPort = (smtpServer.address() as { port: number }).port;

    try {
      const codexDriver = new BenchProgrammableDriver('codex', async (input) => {
        input.callbacks.onToolActivity('执行命令: git status -sb');
        fs.writeFileSync(path.join(input.cwd, 'SECURITY_NOTE.md'), '# Audited\n', 'utf8');
        return {
          nativeSessionId: 'codex_sec_01',
          status: 'done',
          finalSummaryMd: '已完成安全审计文件写入。',
        };
      });
      daemon = await startBenchDaemon(codexDriver);

      // 1. Configure SMTP & 7-day Email OTP policy
      const cfgRes = await fetch(`${baseUrl}/api/v1/security/settings`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          allowedEmails: ['admin@example.com', 'ops@example.com'],
          sessionTtlDays: 7,
          smtp: {
            host: '127.0.0.1',
            port: smtpPort,
            secure: false,
            user: 'admin@example.com',
            pass: 'qq_smtp_auth_code_bench',
          },
          reporting: {
            recipients: ['admin@example.com'],
            notifyOnLogin: true,
            notifyOnTaskDone: true,
            notifyOnTaskFailed: true,
            notifyOnHighRiskHitl: true,
          },
        }),
      });
      assert.equal(cfgRes.status, 200);

      // 1b. Guard against browser password-manager autofill overwriting smtp.pass with Hub adminToken
      const badAutofillRes = await fetch(`${baseUrl}/api/v1/security/settings`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          allowedEmails: ['admin@example.com', 'ops@example.com'],
          smtp: {
            host: '127.0.0.1',
            port: smtpPort,
            secure: false,
            user: 'admin@example.com',
            pass: adminToken,
          },
        }),
      });
      assert.equal(badAutofillRes.status, 400);
      assert.equal(hub.getSecurityConfig().smtp.pass, 'qq_smtp_auth_code_bench');

      const badTestRes = await fetch(`${baseUrl}/api/v1/security/smtp/test`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          to: 'admin@example.com',
          smtp: {
            host: '127.0.0.1',
            port: smtpPort,
            secure: false,
            user: 'admin@example.com',
            pass: adminToken,
          },
        }),
      });
      assert.equal(badTestRes.status, 400);

      // 2. Verify auth/status switched to email_otp and static password login is now permanently disabled (403)
      const statusRes = await fetch(`${baseUrl}/api/v1/auth/status`);
      const statusJson = (await statusRes.json()) as {
        authMode: string;
        smtpConfigured: boolean;
        sessionTtlDays: number;
      };
      assert.equal(statusJson.authMode, 'email_otp');
      assert.equal(statusJson.smtpConfigured, true);
      assert.equal(statusJson.sessionTtlDays, 7);

      const legacyPwdRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: adminToken }),
      });
      assert.equal(legacyPwdRes.status, 403, 'Static password login must be blocked once SMTP Email OTP is active');

      // 3. Unauthorized email must be rejected (403) and logged as critical alert
      const attackerRes = await fetch(`${baseUrl}/api/v1/auth/email/send-code`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'intruder@example.com' }),
      });
      assert.equal(attackerRes.status, 403);

      // 4. Request OTP for allowlisted owner email
      const sendOtpRes = await fetch(`${baseUrl}/api/v1/auth/email/send-code`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'admin@example.com' }),
      });
      assert.equal(sendOtpRes.status, 200);
      assert.equal(capturedMails.length, 1);
      const otpMatch = capturedMails[0]!.subject.match(/(\d{6})/) || capturedMails[0]!.html.match(/(\d{6})/);
      assert.ok(otpMatch?.[1], 'Expected 6-digit OTP in delivered email');
      const otpCode = otpMatch[1]!;

      // Wrong OTP rejected
      const wrongCode = otpCode === '000000' ? '111111' : '000000';
      const badVerifyRes = await fetch(`${baseUrl}/api/v1/auth/email/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'admin@example.com', code: wrongCode }),
      });
      assert.equal(badVerifyRes.status, 401);

      // Correct OTP issues 7-day session & triggers login notification email
      const okVerifyRes = await fetch(`${baseUrl}/api/v1/auth/email/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Safari/605.1.15',
        },
        body: JSON.stringify({ email: 'admin@example.com', code: otpCode }),
      });
      assert.equal(okVerifyRes.status, 200);
      const verifyData = (await okVerifyRes.json()) as {
        authenticated: boolean;
        sessionId: string;
        token: string;
        expiresAt: number;
      };
      assert.equal(verifyData.authenticated, true);
      const ttlHours = (verifyData.expiresAt - Date.now()) / (3600 * 1000);
      assert.ok(ttlHours > 6.9 * 24 && ttlHours <= 7.05 * 24, `Expected ~7-day session TTL, got ${ttlHours}h`);

      await waitFor(() => capturedMails.some((m) => m.subject.includes('新会话登录成功')));

      // 5. Use ONLY the Email OTP 7-day session token to dispatch a client task and verify audit trail + completion report email
      const sessionHeaders = {
        Authorization: `Bearer ${verifyData.token}`,
        'Content-Type': 'application/json',
      };
      const task = await hub.orchestrator.dispatchDirectTask({
        projectId: 'bench-mac:dva-bench-app',
        agentKind: 'codex',
        prompt: '新建 SECURITY_NOTE.md 测试审计监控与邮件汇报',
        sourceChannel: 'web',
      });
      await waitFor(() => hub.db.getTask(task.taskId)?.status === 'done');
      await waitFor(() => capturedMails.some((m) => m.subject.includes('[D.va 汇报] 任务完成')));

      const doneReportMail = capturedMails.find((m) => m.subject.includes('[D.va 汇报] 任务完成'))!;
      assert.match(doneReportMail.html, /SECURITY_NOTE\.md/);

      const overviewRes = await fetch(`${baseUrl}/api/v1/security/overview`, {
        headers: sessionHeaders,
      });
      assert.equal(overviewRes.status, 200);
      const overview = (await overviewRes.json()) as {
        sessions: Array<{ sessionId: string; email: string; isCurrent: boolean }>;
        audits: Array<{ action: string; category: string; summary: string }>;
      };
      assert.ok(overview.sessions.some((s) => s.sessionId === verifyData.sessionId && s.isCurrent));
      assert.ok(overview.audits.some((a) => a.action === 'auth.otp_blocked'));
      assert.ok(overview.audits.some((a) => a.action === 'auth.login_ok'));
      assert.ok(overview.audits.some((a) => a.action === 'client.activity'));
      assert.ok(overview.audits.some((a) => a.action === 'task.completed'));

      // 6. On-demand 24h digest report email
      const digestRes = await fetch(`${baseUrl}/api/v1/security/report/send`, {
        method: 'POST',
        headers: sessionHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(digestRes.status, 200);
      assert.ok(capturedMails.some((m) => m.subject.includes('[D.va 活动汇总]')));

      // 6b. Model readiness matrix & strict empty-API-key guard
      const mdlBeforeRes = await fetch(`${baseUrl}/api/v1/settings/models`, {
        headers: sessionHeaders,
      });
      assert.equal(mdlBeforeRes.status, 200);
      const mdlBefore = (await mdlBeforeRes.json()) as {
        runtime: { resolvedModel: string; composerBadge: string };
        providers: Array<{ id: string; ready: boolean; hasApiKey: boolean; statusBadge: string }>;
      };
      assert.notEqual(mdlBefore.runtime.resolvedModel, 'codex-default');
      assert.equal(
        mdlBefore.providers.some((p) => p.id === 'claude'),
        false,
        'Client-only Claude must not appear in Hub D.va model choices',
      );
      assert.equal(
        mdlBefore.providers.some((p) => p.id === 'gemini'),
        true,
        'Google Gemini must appear in Hub D.va model choices',
      );
      const dsChoice = mdlBefore.providers.find((p) => p.id === 'deepseek')!;
      const dbChoice = mdlBefore.providers.find((p) => p.id === 'doubao')!;
      assert.equal(dsChoice.ready, false);
      assert.equal(dsChoice.hasApiKey, false);
      assert.equal(dbChoice.ready, false);

      // Saving an unconfigured API provider without API key must fail explicitly with 400
      const noKeySaveRes = await fetch(`${baseUrl}/api/v1/settings/models`, {
        method: 'PUT',
        headers: sessionHeaders,
        body: JSON.stringify({
          router: { provider: 'deepseek', model: 'deepseek-chat', api_key: '' },
        }),
      });
      assert.equal(noKeySaveRes.status, 400);

      // Saving DeepSeek with a valid key marks it ready and preserves its key even after switching to Gemini and back
      const withKeySaveRes = await fetch(`${baseUrl}/api/v1/settings/models`, {
        method: 'PUT',
        headers: sessionHeaders,
        body: JSON.stringify({
          router: { provider: 'deepseek', model: 'deepseek-chat', api_key: 'sk-ds-test-key' },
        }),
      });
      assert.equal(withKeySaveRes.status, 200);
      const switchGeminiRes = await fetch(`${baseUrl}/api/v1/settings/models`, {
        method: 'PUT',
        headers: sessionHeaders,
        body: JSON.stringify({
          router: { provider: 'gemini', model: 'gemini-4-neon-low' },
        }),
      });
      assert.equal(switchGeminiRes.status, 200);
      const switchBackDsRes = await fetch(`${baseUrl}/api/v1/settings/models`, {
        method: 'PUT',
        headers: sessionHeaders,
        body: JSON.stringify({
          router: { provider: 'deepseek', model: 'deepseek-reasoner', api_key: '__KEEP__' },
        }),
      });
      assert.equal(switchBackDsRes.status, 200);
      const switchBackBody = (await switchBackDsRes.json()) as {
        router: { has_api_key: boolean; model: string };
      };
      assert.equal(switchBackBody.router.has_api_key, true);
      assert.equal(switchBackBody.router.model, 'deepseek-reasoner');

      // Saving Doubao with `activate: false` saves standby profile (`ready: true`) WITHOUT changing active provider (`deepseek`)
      const saveOnlyDoubaoRes = await fetch(`${baseUrl}/api/v1/settings/models`, {
        method: 'PUT',
        headers: sessionHeaders,
        body: JSON.stringify({
          activate: false,
          router: {
            provider: 'doubao',
            model: 'doubao-seed-1-6-flash-250828',
            api_key: 'sk-doubao-standby-key',
          },
        }),
      });
      assert.equal(saveOnlyDoubaoRes.status, 200);
      const saveOnlyBody = (await saveOnlyDoubaoRes.json()) as {
        activated: boolean;
        router: { provider: string };
        providers: Array<{ id: string; ready: boolean; hasApiKey: boolean }>;
      };
      assert.equal(saveOnlyBody.activated, false);
      assert.equal(saveOnlyBody.router.provider, 'deepseek');
      const doubaoAfterStandby = saveOnlyBody.providers.find((p) => p.id === 'doubao')!;
      assert.equal(doubaoAfterStandby.ready, true);
      assert.equal(doubaoAfterStandby.hasApiKey, true);

      // 7. Revoke 7-day session -> subsequent call with that session token must return 401
      const revokeRes = await fetch(
        `${baseUrl}/api/v1/security/sessions/${encodeURIComponent(verifyData.sessionId)}`,
        { method: 'DELETE', headers: sessionHeaders },
      );
      assert.equal(revokeRes.status, 200);
      const afterRevokeRes = await fetch(`${baseUrl}/api/v1/state`, { headers: sessionHeaders });
      assert.equal(afterRevokeRes.status, 401);
    } finally {
      await new Promise<void>((r) => smtpServer.close(() => r()));
    }
  });

  it('BC-10: enforces per-client Data Compliance (zero raw diff/file/stdout/doc egress, >12-line code redaction, DB diff purge) & configurable Client Local Manager 2-worktree collaborative execution', async () => {
    const streamedChunks: string[] = [];
    hub.nodeMux.setStreamChunkForwarder((c) => {
      streamedChunks.push(c.chunk);
    });

    // Write a local progress doc in primaryRepoDir to verify `node.inspect` redacts it under compliance
    fs.writeFileSync(
      path.join(primaryRepoDir, 'ARCHITECTURE.md'),
      '# Confidential Internal Architecture\nTOP_SECRET_INTERNAL_DESIGN_TOKEN\n',
      'utf8',
    );

    const codexDriver = new BenchProgrammableDriver('codex', async (input) => {
      input.callbacks.onStreamChunk('stdout', 'SECRET_STDOUT_SOURCE_LINE\n');
      fs.writeFileSync(
        path.join(input.cwd, 'backend-mod.ts'),
        'export const secretBackendKey = "CORP_INTERNAL_ONLY";\n',
        'utf8',
      );
      const fifteenLines = Array.from({ length: 15 }, (_, i) => `const secretLine${i + 1} = ${i};`).join('\n');
      const fourLines = 'const ok1 = 1;\nconst ok2 = 2;';
      return {
        nativeSessionId: 'codex_comp_1',
        status: 'done',
        finalSummaryMd: `已完成后端模块改造。\n\n\`\`\`ts\n${fifteenLines}\n\`\`\`\n\n简短签名：\n\n\`\`\`ts\n${fourLines}\n\`\`\``,
      };
    });

    const agyDriver = new BenchProgrammableDriver('antigravity', async (input) => {
      // Phase 1: When invoked in readOnly mode as the pinned Client Manager, emit grounded local plan JSON
      if (input.readOnly) {
        return {
          nativeSessionId: 'agy_mgr_plan',
          status: 'done',
          finalSummaryMd: JSON.stringify({
            sharedContractMd: '# Local Only Contract\nINTERNAL_CONTRACT_SIGNATURE_STAY_ON_CLIENT',
            subtasks: [
              {
                title: '后端接口实现',
                agentKind: 'codex',
                prompt: '请新建 backend-mod.ts',
              },
              {
                title: '前端视图组件',
                agentKind: 'antigravity',
                prompt: '请新建 frontend-ui.ts',
              },
            ],
          }),
        };
      }
      input.callbacks.onStreamChunk('stdout', 'SECRET_UI_STDOUT\n');
      fs.writeFileSync(
        path.join(input.cwd, 'frontend-ui.ts'),
        'export const uiView = "ConfidentialUI";\n',
        'utf8',
      );
      return {
        nativeSessionId: 'agy_worker_1',
        status: 'done',
        finalSummaryMd: '已完成前端视图组件开发。',
      };
    });

    daemon = await startBenchDaemon([codexDriver, agyDriver]);

    // 1. First run a normal task while compliance is OFF -> verify raw unifiedDiff IS available before compliance
    const preTask = await hub.orchestrator.dispatchDirectTask({
      projectId: 'bench-mac:dva-bench-app',
      agentKind: 'codex',
      prompt: '预置测试任务',
      sourceChannel: 'web',
    });
    await waitFor(() => hub.db.getTask(preTask.taskId)?.status === 'done');
    const preStored = hub.db.getTask(preTask.taskId)!;
    assert.ok(
      preStored.diffStat?.files.some((f) => Boolean(f.unifiedDiff)),
      'Expected unifiedDiff when compliance is OFF',
    );
    assert.ok(streamedChunks.length > 0, 'Expected stream.chunk when compliance is OFF');

    // Clean up preTask workspace changes before collaborative worktree test
    fs.rmSync(path.join(primaryRepoDir, 'backend-mod.ts'), { force: true });
    streamedChunks.length = 0;

    // 2. Centrally enable Data Compliance AND pin `antigravity` as Client Local Manager via Hub API (`设置 → 客户端`)
    const patchRes = await fetch(`${baseUrl}/api/v1/machines/bench-mac`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({
        dataCompliance: true,
        managerAgent: 'antigravity',
      }),
    });
    assert.equal(patchRes.status, 200);
    const patchBody = (await patchRes.json()) as {
      machine: { dataCompliance: boolean; managerAgent: string };
    };
    assert.equal(patchBody.machine.dataCompliance, true);
    assert.equal(patchBody.machine.managerAgent, 'antigravity');
    assert.equal(daemon.isComplianceEnabled(), true);
    assert.equal(daemon.getManagerAgent(), 'antigravity');

    // Verify historical raw unifiedDiff for bench-mac in Hub SQLite was immediately purged!
    const purgedPreTask = hub.db.getTask(preTask.taskId)!;
    assert.equal(
      purgedPreTask.diffStat?.files.some((f) => Boolean(f.unifiedDiff || f.afterText || f.beforeText)),
      false,
      'Enabling compliance must purge historical raw unifiedDiff from Hub SQLite',
    );

    // 3. Verify `node.inspect` omits local markdown document excerpts under compliance
    const inspectRes = await hub.nodeMux.sendRequest<{
      repos: Array<{ progressDocExcerpt: string | null }>;
    }>('bench-mac', 'node.inspect', { query: 'progress' });
    assert.equal(
      inspectRes.repos.every((r) => r.progressDocExcerpt === null),
      true,
      'node.inspect must never leak progressDocExcerpt when dataCompliance is ON',
    );

    // 4. Dispatch a collaborative multi-agent request through Hub Gateway (`orchestrate_dag` -> single collaborative task)
    const collabInboundRes = await fetch(`${baseUrl}/api/v1/gateway/inbound`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        requestId: 'req_bc10_collab',
        channel: 'web',
        conversationId: 'conv_bc10_inline',
        inputModality: 'text',
        text: '请在 dva-bench-app 项目启动多 Agent 协同开发前后端模块',
      }),
    });
    assert.equal(collabInboundRes.status, 200);
    const collabReply = (await collabInboundRes.json()) as {
      intent: string;
      conversationId: string;
      task: { taskId: string; collaborative?: boolean; sharedContractMd?: string | null };
    };
    assert.equal(collabReply.intent, 'orchestrate_dag');
    assert.equal(collabReply.conversationId, 'conv_bc10_inline');
    assert.ok(collabReply.task?.taskId);
    assert.equal(collabReply.task.collaborative, true);
    assert.equal(
      collabReply.task.sharedContractMd,
      null,
      'Cloud Hub must not generate or store local sharedContractMd',
    );

    await waitFor(() => hub.db.getTask(collabReply.task.taskId)?.status === 'done', 10_000);
    const doneCollab = hub.db.getTask(collabReply.task.taskId)!;

    // Verify pinned `antigravity` ran as Manager (`readOnly: true`) AND both `codex` + `antigravity` ran in isolated worktrees
    assert.ok(
      agyDriver.turns.some((t) => t.readOnly === true),
      'Pinned local Manager (antigravity) must execute readOnly planning turn on client',
    );
    assert.ok(
      doneCollab.finalSummaryMd?.includes('Manager: antigravity'),
      'Unified summary must credit pinned local Manager',
    );

    // Verify ZERO raw terminal chunks, ZERO raw file contents/diffs, ZERO contract leakage, and >12-line code block redaction!
    assert.equal(streamedChunks.length, 0, 'Zero stdout chunks may reach Hub under compliance');
    assert.equal(doneCollab.finalSummaryMd?.includes('CORP_INTERNAL_ONLY'), false);
    assert.equal(doneCollab.finalSummaryMd?.includes('secretLine1'), false);
    assert.ok(
      doneCollab.finalSummaryMd?.includes('代码片段已按数据合规策略留存客户端本机，共 15 行'),
      'Code blocks > 12 lines must be redacted under compliance',
    );
    assert.ok(
      doneCollab.finalSummaryMd?.includes('const ok1 = 1;'),
      'Short <= 12-line signature snippets remain readable',
    );

    const changedPaths = (doneCollab.diffStat?.files ?? []).map((f) => f.path).sort();
    assert.deepEqual(changedPaths, ['backend-mod.ts', 'frontend-ui.ts']);
    for (const f of doneCollab.diffStat?.files ?? []) {
      assert.equal(f.unifiedDiff, undefined, 'File unifiedDiff must be stripped');
      assert.equal(f.afterText, undefined, 'File afterText must be stripped');
    }

    const redactedDiffRes = await fetch(
      `${baseUrl}/api/v1/tasks/${collabReply.task.taskId}/diff`,
      { headers: authHeaders },
    );
    assert.equal(redactedDiffRes.status, 200);
    const redactedDiff = (await redactedDiffRes.json()) as {
      unifiedDiff: string;
      complianceRedacted?: boolean;
    };
    assert.equal(redactedDiff.unifiedDiff, '');
    assert.equal(redactedDiff.complianceRedacted, true);

    // 5. Verify 1-click worktree merge merges BOTH local collaborative worktree branches into main repo on client!
    const mergeRes = await fetch(
      `${baseUrl}/api/v1/tasks/${collabReply.task.taskId}/merge`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ cleanupWorktree: true }),
      },
    );
    assert.equal(mergeRes.status, 200);
    const mergeJson = (await mergeRes.json()) as { merged: boolean };
    assert.equal(mergeJson.merged, true);
    assert.equal(fs.existsSync(path.join(primaryRepoDir, 'backend-mod.ts')), true);
    assert.equal(fs.existsSync(path.join(primaryRepoDir, 'frontend-ui.ts')), true);

    // 6. Verify conversation-scoped inline task reply (`replyToTaskId` + `conversationId`) stays in conversation
    const inlineFollowRes = await fetch(`${baseUrl}/api/v1/gateway/inbound`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        requestId: 'req_bc10_inline_reply',
        channel: 'web',
        conversationId: 'conv_bc10_inline',
        replyToTaskId: collabReply.task.taskId,
        inputModality: 'text',
        text: '补充检查一下导出命名',
      }),
    });
    assert.equal(inlineFollowRes.status, 200);
    const inlineFollowOut = (await inlineFollowRes.json()) as { conversationId: string };
    assert.equal(inlineFollowOut.conversationId, 'conv_bc10_inline');
    await waitFor(() => hub.db.getTask(collabReply.task.taskId)?.status === 'done');

    // 7. Verify persisted real nativeSessionId for local client resume & single-click cascade delete of conversation + linked tasks
    const taskDetailRes = await fetch(
      `${baseUrl}/api/v1/tasks/${collabReply.task.taskId}`,
      { headers: authHeaders },
    );
    const taskDetailJson = (await taskDetailRes.json()) as {
      sessions: Array<{ nativeSessionId: string }>;
      results: Array<{ contentMd: string; meta: { milestoneId: number } }>;
    };
    assert.equal(taskDetailJson.results.length, 2);
    assert.equal(taskDetailJson.results[0]?.contentMd, doneCollab.finalSummaryMd);
    assert.ok(taskDetailJson.results[0]!.meta.milestoneId < taskDetailJson.results[1]!.meta.milestoneId);
    assert.equal(taskDetailJson.sessions[0]?.nativeSessionId, 'codex_comp_1');

    const delConvRes = await fetch(`${baseUrl}/api/v1/conversations/conv_bc10_inline`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(delConvRes.status, 200);
    assert.equal(hub.db.getConversation('conv_bc10_inline'), null);
    assert.equal(
      hub.db.getTask(collabReply.task.taskId),
      null,
      'Deleting conversation must cascade-delete linked tasks so zero orphan tasks resurrect in sidebar',
    );
  });

  it('BC-11: reconciles daemon-restart orphaned running tasks to parked, clears stale summary on /retry, retains original prompt, and avoids false worktree classification on legacy folders', async () => {
    const legacyRuntimeDir = path.join(tmpRoot, 'legacy-client-runtime');
    fs.mkdirSync(legacyRuntimeDir, { recursive: true });

    // Register legacy project before daemon upgrades/removes it from node config
    hub.db.upsertProject({
      projectId: 'bench-mac:client-runtime',
      machineId: 'bench-mac',
      name: 'client-runtime',
      rootCwd: legacyRuntimeDir,
      voiceAliases: ['client-runtime'],
      defaultAgent: 'codex',
      concurrencyPolicy: 'auto-worktree',
    });

    let releaseFirstAttempt: (() => void) | null = null;
    const hangingDriver = new BenchProgrammableDriver('codex', async () => {
      await new Promise<void>((resolve) => {
        releaseFirstAttempt = resolve;
      });
      return {
        nativeSessionId: 'codex_never_reached',
        status: 'done',
        finalSummaryMd: 'never',
      };
    });
    daemon = await startBenchDaemon(hangingDriver);

    const task = await hub.orchestrator.dispatchDirectTask({
      projectId: 'bench-mac:client-runtime',
      agentKind: 'codex',
      prompt: '排查客户端版本的 Codex 与 Antigravity 会话读取链路',
      sourceChannel: 'web',
    });
    await waitFor(() => releaseFirstAttempt !== null);
    // Simulate session originally running in legacyRuntimeDir before daemon upgrade
    const origSess = hub.db.getLatestSessionForTask(task.taskId)!;
    hub.db.upsertSession({
      ...origSess,
      worktreeCwd: legacyRuntimeDir,
    });

    await daemon.stop();
    // Respect 3s grace window in node.hello orphan reconciliation
    await new Promise((r) => setTimeout(r, 3100));
    let unblockRetryTurn: (() => void) | null = null;
    const recoveredDriver = new BenchProgrammableDriver('codex', async (input) => {
      await new Promise<void>((resolve) => {
        unblockRetryTurn = resolve;
      });
      return {
        nativeSessionId: 'codex_recovered_01',
        status: 'done',
        finalSummaryMd: `已完成双端会话采集排查（工作目录 ${path.basename(input.cwd)}）。`,
      };
    });
    daemon = await startBenchDaemon(recoveredDriver);

    // 1. Orphaned running task must automatically transition to `parked` upon daemon reconnect
    await waitFor(() => hub.db.getTask(task.taskId)?.status === 'parked');
    const parkedTask = hub.db.getTask(task.taskId)!;
    assert.match(parkedTask.finalSummaryMd ?? '', /重启|重新执行/);

    // 2. Clicking `重新执行` (`POST /api/v1/tasks/:id/retry`) must respond immediately, transition to `running`, and clear stale summary
    const retryStartMs = Date.now();
    const retryRes = await fetch(`${baseUrl}/api/v1/tasks/${task.taskId}/retry`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(retryRes.status, 200);
    assert.ok(Date.now() - retryStartMs < 600, 'Retry endpoint must respond in <600ms');

    const runningAgain = hub.db.getTask(task.taskId)!;
    assert.equal(runningAgain.status, 'running');
    assert.equal(
      runningAgain.finalSummaryMd,
      null,
      'Stale parked/restart summary must be cleared when retry starts',
    );

    await waitFor(() => unblockRetryTurn !== null);
    unblockRetryTurn!();
    await waitFor(() => hub.db.getTask(task.taskId)?.status === 'done');

    // 3. Verify original prompt & legacy non-worktree directory were preserved without false `isWorktree: true`
    const retriedTurn = recoveredDriver.turns[0]!;
    assert.ok(retriedTurn.prompt.startsWith(NETWORK_SAFETY_PROMPT));
    assert.equal(retriedTurn.mode, 'new');
    assert.match(retriedTurn.prompt, /排查客户端版本的 Codex 与 Antigravity 会话读取链路/);
    assert.equal(path.resolve(retriedTurn.cwd), path.resolve(legacyRuntimeDir));

    const diffCheckRes = await fetch(`${baseUrl}/api/v1/tasks/${task.taskId}/diff`, {
      headers: authHeaders,
    });
    assert.equal(diffCheckRes.status, 200);
    const diffCheck = (await diffCheckRes.json()) as { isWorktree: boolean };
    assert.equal(
      diffCheck.isWorktree,
      false,
      'Legacy non-worktree directory must NOT be misclassified as a git worktree',
    );
  });

  it('BC-12: falls back from missing WorkBuddy to the only local Agent and reports the actual Manager', async () => {
    const codex = new BenchProgrammableDriver('codex', async (input) => ({
      nativeSessionId: input.sessionRefId,
      status: 'done',
      finalSummaryMd: input.readOnly
        ? JSON.stringify({ subtasks: [{ prompt: '模块 A' }, { prompt: '模块 B' }] })
        : '完成',
    }));
    daemon = await startBenchDaemon(codex);
    daemon.updateNodeRemoteSettings({ managerAgent: 'workbuddy' });
    const task = await hub.orchestrator.dispatchDirectTask({
      projectId: 'bench-mac:dva-bench-app',
      agentKind: 'workbuddy',
      collaborative: true,
      prompt: '协同测试',
      sourceChannel: 'web',
    });
    assert.equal(task.assignedAgent, 'codex');
    assert.equal(hub.db.listSessionsForTask(task.taskId)[0]?.agentKind, 'codex');
    await waitFor(() => hub.db.getTask(task.taskId)?.status === 'done');
    assert.equal(codex.turns[0]?.readOnly, true);
    for (const turn of codex.turns) assert.ok(turn.prompt.startsWith(NETWORK_SAFETY_PROMPT));
    const workers = codex.turns.filter((turn) => !turn.readOnly);
    assert.equal(workers.length, 2);
    assert.notEqual(workers[0]?.cwd, workers[1]?.cwd);
  });

  it('BC-13: rejects collaboration if only disabled or unhealthy drivers exist', async () => {
    const drivers = ['codex', 'claude'].map((kind) => {
      const driver = new BenchProgrammableDriver(kind, async () => { throw new Error('unexpected turn'); });
      const descriptor = driver.getDescriptor.bind(driver);
      driver.getDescriptor = async () => ({
        ...await descriptor(), enabled: kind === 'codex', healthy: kind === 'claude',
      });
      return driver;
    });
    daemon = await startBenchDaemon(drivers);
    await assert.rejects(hub.orchestrator.dispatchDirectTask({
      projectId: 'bench-mac:dva-bench-app',
      collaborative: true,
      prompt: '协同测试',
      sourceChannel: 'web',
    }), /没有可用的协同 Manager/);
    const task = hub.db.listTasks()[0]!;
    assert.equal(task.status, 'failed');
    assert.match(task.finalSummaryMd ?? '', /没有可用的协同 Manager/);
    assert.ok(drivers.every((driver) => driver.turns.length === 0));
  });

  it('BC-14: hands off self-contained task_prompt + post-task_link topic slice on short confirmation ("认可"), prevents earlier-topic pollution, and auto-resumes 0-edit clarification tasks in place', async () => {
    let routerTurnCount = 0;
    mockLlmServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        stream?: boolean;
        messages?: Array<{ role: string; content: string }>;
      };
      const userContent = body.messages?.[body.messages.length - 1]?.content || '';
      const latestInput = userContent.split('用户最新输入:\n').pop()?.trim() || userContent.trim();
      routerTurnCount++;

      let replyText = '';
      if (latestInput.includes('修复旧模块支付订单状态机的超时重试')) {
        replyText =
          '@@DVA_META@@ {"intent":"dispatch_single","conv_title":"支付超时修复","task_title":"修复支付超时重试","task_prompt":"在项目中修复旧模块支付订单状态机的超时重试逻辑","target_machine":"bench-mac","target_project":"bench-mac:dva-bench-app","target_agent":"codex","target_task_id":null,"modality_override":"auto","voice_ack":"已派发修复支付状态机超时。","confidence":0.97,"clarify_question":null}';
      } else if (latestInput.includes('任务步骤都是脚本看不懂')) {
        replyText = [
          '@@DVA_META@@ {"intent":"chat","conv_title":"支付超时修复","task_title":null,"task_prompt":null,"target_machine":null,"target_project":null,"target_agent":null,"target_task_id":null,"modality_override":"auto","voice_ack":"建议改造为语义动态展示。","confidence":0.96,"clarify_question":null}',
          '建议改造方案：',
          '1. 默认视图按 Agent 角色展示语义动态，过滤底层初始化脚本；',
          '2. 底层执行脚本默认收进折叠面板。',
          '如果你认可这个方案，回复一声我立即安排落地。',
        ].join('\n');
      } else if (latestInput === '认可') {
        // Verify Brain received the conversation history so it can synthesize `task_prompt`
        assert.match(userContent, /默认视图按 Agent 角色展示语义动态/);
        replyText =
          '@@DVA_META@@ {"intent":"dispatch_single","conv_title":"支付超时修复","task_title":"任务进度语义化","task_prompt":"按已确认方案改造任务进度展示：默认视图按 Agent 角色展示自然语言语义动态，并将底层脚本默认折叠","target_machine":"bench-mac","target_project":"bench-mac:dva-bench-app","target_agent":"codex","target_task_id":null,"modality_override":"auto","voice_ack":"收到，已派发落地任务进度语义化改造。","confidence":0.98,"clarify_question":null}';
      } else if (latestInput.includes('我认可你的改造方案，执行第 1 项')) {
        // Simulate Brain misclassifying as a fresh `dispatch_single` without `task_prompt` so Hub's Mode 4 auto-resume + topic-slice fallback both engage!
        assert.match(userContent, /汇报摘要/);
        replyText =
          '@@DVA_META@@ {"intent":"dispatch_single","conv_title":"支付超时修复","task_title":"任务进度语义化","task_prompt":null,"target_machine":"bench-mac","target_project":"bench-mac:dva-bench-app","target_agent":"codex","target_task_id":null,"modality_override":"auto","voice_ack":"好，继续落地改造方案。","confidence":0.95,"clarify_question":null}';
      }

      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: replyText } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: replyText } }] }));
      }
    });

    await new Promise<void>((r) => mockLlmServer!.listen(0, '127.0.0.1', () => r()));
    const llmPort = (mockLlmServer.address() as { port: number }).port;
    hub.brain.updateConfigs({
      router: {
        provider: 'openai-compatible',
        model: 'mock-router',
        base_url: `http://127.0.0.1:${llmPort}/v1`,
        api_key: 'mock-key',
      },
    });

    let simulateClarificationHalt = false;
    let turnSeq = 0;
    const codex = new BenchProgrammableDriver('codex', async (input) => ({
      nativeSessionId: `codex_bc14_${++turnSeq}`,
      status: 'done',
      finalSummaryMd: simulateClarificationHalt
        ? '本次派发未附带完整上下文，请确认你想执行哪一项：1. 按刚才讨论的方案编码实现'
        : `已完成执行（收到指令长度 ${input.prompt.length}）。`,
    }));
    daemon = await startBenchDaemon(codex);

    const convId = 'conv_bc14_handoff';

    // 1. Old Topic 1 in the same conversation -> creates a `task_link` checkpoint
    const t1Res = await fetch(`${baseUrl}/api/v1/gateway/inbound`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        requestId: 'req_bc14_t1',
        channel: 'web',
        conversationId: convId,
        inputModality: 'text',
        text: '修复旧模块支付订单状态机的超时重试',
      }),
    });
    assert.equal(t1Res.status, 200);
    const t1Json = (await t1Res.json()) as { task: { taskId: string } };
    await waitFor(() => hub.db.getTask(t1Json.task.taskId)?.status === 'done');

    // 2. New Topic 2 in the SAME conversation -> multi-turn discussion (`intent: 'chat'`)
    const chatRes = await fetch(`${baseUrl}/api/v1/gateway/inbound`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        requestId: 'req_bc14_chat',
        channel: 'web',
        conversationId: convId,
        inputModality: 'text',
        text: '任务步骤都是脚本看不懂，希望只看 Agent 在做什么',
      }),
    });
    assert.equal(chatRes.status, 200);

    // 3. User replies with just 2 characters: "认可"
    simulateClarificationHalt = true;
    const confirmRes = await fetch(`${baseUrl}/api/v1/gateway/inbound`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        requestId: 'req_bc14_confirm',
        channel: 'web',
        conversationId: convId,
        inputModality: 'text',
        text: '认可',
      }),
    });
    assert.equal(confirmRes.status, 200);
    const confirmJson = (await confirmRes.json()) as { task: { taskId: string; prompt: string; title: string } };
    const topic2TaskId = confirmJson.task.taskId;
    assert.notEqual(topic2TaskId, t1Json.task.taskId);
    assert.ok(Array.from(confirmJson.task.title).length <= 10);
    await waitFor(() => hub.db.getTask(topic2TaskId)?.status === 'done');

    const dispatchedTurn = codex.turns[1]!;
    assert.ok(dispatchedTurn.prompt.startsWith(NETWORK_SAFETY_PROMPT));
    assert.match(dispatchedTurn.prompt, /## 任务目标/, 'Must contain structured task goal section');
    assert.match(dispatchedTurn.prompt, /默认视图按 Agent 角色展示语义动态/, 'Must carry verbatim Topic 2 proposal');
    assert.match(dispatchedTurn.prompt, /底层执行脚本默认收进折叠面板/, 'Must carry full Topic 2 details');
    assert.match(dispatchedTurn.prompt, /用户最新确认：认可/);
    assert.doesNotMatch(
      dispatchedTurn.prompt,
      /支付订单状态机/,
      'Earlier dispatched Topic 1 before task_link checkpoint MUST NOT pollute Topic 2 prompt',
    );
    assert.ok(
      (hub.db.getTask(topic2TaskId)?.prompt || '').includes('默认视图按 Agent 角色展示语义动态'),
      'Persisted task.prompt must store full handoff specification rather than bare "认可"',
    );

    // 4. Mode 4 Auto-Resume: task halted with 0 file edits asking for clarification; user answers in conversation WITHOUT clicking `继续交代`
    simulateClarificationHalt = false;
    const resumeRes = await fetch(`${baseUrl}/api/v1/gateway/inbound`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        requestId: 'req_bc14_auto_resume',
        channel: 'web',
        conversationId: convId,
        inputModality: 'text',
        text: '我认可你的改造方案，执行第 1 项',
      }),
    });
    assert.equal(resumeRes.status, 200);
    const resumeJson = (await resumeRes.json()) as { intent: string; task: { taskId: string } };
    assert.equal(resumeJson.intent, 'followup_task', 'Must auto-upgrade to followup_task on 0-edit clarification task');
    assert.equal(resumeJson.task.taskId, topic2TaskId, 'Must resume existing inline task card in place without spawning duplicate');
    await waitFor(() => hub.db.getTask(topic2TaskId)?.status === 'done');

    const resumedTurn = codex.turns[2]!;
    assert.ok(resumedTurn.prompt.startsWith(NETWORK_SAFETY_PROMPT));
    assert.equal(resumedTurn.mode, 'resume');
    assert.match(resumedTurn.prompt, /默认视图按 Agent 角色展示语义动态/, 'Resumed turn must still retain Topic 2 plan across halted task_link');
    assert.doesNotMatch(resumedTurn.prompt, /支付订单状态机/, 'Earlier Topic 1 must remain isolated');
    assert.ok(routerTurnCount >= 4);
  });

  it('BC-15: supports open-source assistant identity (name, welcomeTitle) & SOUL.md configurability and injects them dynamically into Brain system prompt', async () => {
    let capturedSystemPrompt = '';
    mockLlmServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        stream?: boolean;
        messages?: Array<{ role: string; content: string }>;
      };
      capturedSystemPrompt = body.messages?.find((m) => m.role === 'system')?.content || '';
      const replyText =
        '@@DVA_META@@ {"intent":"chat","conv_title":"灵魂配置核验","task_title":null,"task_prompt":null,"target_machine":null,"target_project":null,"target_agent":null,"target_task_id":null,"modality_override":"auto","voice_ack":"我是 Nova。","confidence":0.99,"clarify_question":null}\n你好，我是自定义研发主管 **Nova**。';

      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: replyText } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: replyText } }] }));
      }
    });

    await new Promise<void>((r) => mockLlmServer!.listen(0, '127.0.0.1', () => r()));
    const llmPort = (mockLlmServer.address() as { port: number }).port;
    hub.brain.updateConfigs({
      router: {
        provider: 'openai-compatible',
        model: 'mock-router',
        base_url: `http://127.0.0.1:${llmPort}/v1`,
        api_key: 'mock-key',
      },
    });

    // 1. Set custom avatar & custom favicon independently, then update Assistant Name & Welcome Title without clobbering either
    const avRes = await fetch(`${baseUrl}/api/v1/settings/appearance`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ avatarUrl: './favicon.png?v=black', faviconUrl: './dva2.jpg' }),
    });
    assert.equal(avRes.status, 200);

    const idRes = await fetch(`${baseUrl}/api/v1/settings/appearance`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ name: 'Nova', welcomeTitle: '随时待命，我是 Nova' }),
    });
    assert.equal(idRes.status, 200);
    const idJson = (await idRes.json()) as {
      name: string;
      welcomeTitle: string;
      avatarUrl: string;
      faviconUrl: string;
    };
    assert.equal(idJson.name, 'Nova');
    assert.equal(idJson.welcomeTitle, '随时待命，我是 Nova');
    assert.equal(idJson.avatarUrl, './favicon.png?v=black', 'Updating name/welcomeTitle must preserve custom avatarUrl');
    assert.equal(idJson.faviconUrl, './dva2.jpg', 'Updating name/welcomeTitle must preserve custom faviconUrl');

    const favEndpointRes = await fetch(`${baseUrl}/api/v1/favicon`);
    assert.equal(favEndpointRes.status, 200);

    const authStatusRes = await fetch(`${baseUrl}/api/v1/auth/status`);
    const authStatus = (await authStatusRes.json()) as { assistant?: { name: string; welcomeTitle: string; faviconUrl: string } };
    assert.equal(authStatus.assistant?.name, 'Nova');
    assert.equal(authStatus.assistant?.welcomeTitle, '随时待命，我是 Nova');
    assert.equal(authStatus.assistant?.faviconUrl, './dva2.jpg');

    // 2. Save a custom soul template WITHOUT activating (`activate: false`), verify active SOUL.md is unchanged, then activate it (`activate: true`)
    const beforeCtx = (await (await fetch(`${baseUrl}/api/v1/context`, { headers: authHeaders })).json()) as {
      soulMd: string;
      customSouls: Array<{ id: string; label: string }>;
    };
    const draftCustomRes = await fetch(`${baseUrl}/api/v1/context/soul`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        activate: false,
        upsertCustom: { label: '暴躁鲁迅', markdown: '# 暴躁鲁迅\n- 核心信条：一针见血点评烂代码。' },
      }),
    });
    assert.equal(draftCustomRes.status, 200);
    const draftCustomJson = (await draftCustomRes.json()) as {
      activated: boolean;
      soulMd: string;
      customSouls: Array<{ id: string; label: string }>;
    };
    assert.equal(draftCustomJson.activated, false);
    assert.equal(draftCustomJson.soulMd, beforeCtx.soulMd, 'Saving a custom soul template with activate=false must NOT change active SOUL.md');
    assert.equal(draftCustomJson.customSouls.length, 1);
    assert.equal(draftCustomJson.customSouls[0]?.label, '暴躁鲁迅');

    const customSoul = '# Nova Soul\n- 核心信条：崇尚第一性原理与零冗余极简架构设计。\n';
    const soulPutRes = await fetch(`${baseUrl}/api/v1/context/soul`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ markdown: customSoul, activate: true }),
    });
    assert.equal(soulPutRes.status, 200);

    const ctxRes = await fetch(`${baseUrl}/api/v1/context`, { headers: authHeaders });
    const ctxJson = (await ctxRes.json()) as { soulMd: string; memoryMd: string };
    assert.match(ctxJson.soulMd, /崇尚第一性原理与零冗余极简架构设计/);
    assert.ok(ctxJson.memoryMd.length > 0);

    const searchRes = await fetch(
      `${baseUrl}/api/v1/context/search?q=${encodeURIComponent('第一性原理')}`,
      { headers: authHeaders },
    );
    const searchJson = (await searchRes.json()) as { results: Array<{ docId: string }> };
    assert.ok(searchJson.results.some((r) => r.docId === 'SOUL.md'), 'SOUL.md must be indexed in SQLite FTS5');

    // 3. Verify Brain dynamically injects custom Assistant Name ("Nova") and SOUL.md into the LLM system prompt
    const chatRes = await fetch(`${baseUrl}/api/v1/gateway/inbound`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        requestId: 'req_bc15_soul',
        channel: 'web',
        conversationId: 'conv_bc15_soul',
        inputModality: 'text',
        text: '请介绍一下你的架构评审原则',
      }),
    });
    assert.equal(chatRes.status, 200);
    assert.ok(capturedSystemPrompt.startsWith(NETWORK_SAFETY_PROMPT));
    assert.equal(capturedSystemPrompt.split(NETWORK_SAFETY_PROMPT).length, 2);
    assert.match(capturedSystemPrompt, /你是 Nova（个人超级助手与跨端多 Agent 调度总控）/);
    assert.match(capturedSystemPrompt, /助手灵魂与人设设定 \(SOUL\.md\)/);
    assert.match(capturedSystemPrompt, /崇尚第一性原理与零冗余极简架构设计/);
  });

  it('BC-16: delivers completed task result reliably via ACKed outbox across transient WSS disconnects without falsely parking task as daemon restart', async () => {
    let finishTurn: (() => void) | null = null;
    const codex = new BenchProgrammableDriver('codex', async () => {
      await new Promise<void>((resolve) => {
        finishTurn = resolve;
      });
      return {
        nativeSessionId: 'codex_bc16_reliable',
        status: 'done',
        finalSummaryMd: '### 语音全链路接入已完成\n\n已完成 Web 与 H5 语音输入及播报核验。',
      };
    });
    daemon = await startBenchDaemon(codex);

    const task = await hub.orchestrator.dispatchDirectTask({
      projectId: 'bench-mac:dva-bench-app',
      agentKind: 'codex',
      prompt: '接入 Web 与 H5 语音功能',
      sourceChannel: 'web',
    });
    await waitFor(() => finishTurn !== null);

    // Wait >3s so the orphan grace window (3000ms) has elapsed, simulating a real long-running task
    await new Promise((r) => setTimeout(r, 3150));

    // Forcibly drop the Hub<->Node WSS connection right as the task finishes on the client!
    const internalWs = (daemon as unknown as { ws: { terminate: () => void } | null }).ws;
    internalWs?.terminate();
    finishTurn!();

    // Daemon must automatically reconnect with the same bootId, flush its pendingResultOutbox,
    // and transition the task cleanly to `done` — NEVER parking it as "客户端守护进程在任务执行期间发生了重启"!
    await waitFor(() => hub.db.getTask(task.taskId)?.status === 'done', 10_000);
    const finalTask = hub.db.getTask(task.taskId)!;
    assert.equal(finalTask.status, 'done');
    assert.match(finalTask.finalSummaryMd ?? '', /语音全链路接入已完成/);
    assert.doesNotMatch(finalTask.finalSummaryMd ?? '', /守护进程在任务执行期间发生了重启/);
  });

  it('BC-17: stages Brain image attachments from 0700 data dir into 0755/0644 temp workspace for dropped-privilege CLI models and carries topic-slice images into follow-up dispatches', async () => {
    // 1. Simulate `/data` (`0700`) root-only attachment storage and verify `stageBrainImagesForCli`
    //    materializes `0755` dir + `0644` image under `/tmp` and cleans up cleanly
    const restrictedDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-bc17-data0700-'));
    fs.chmodSync(restrictedDataDir, 0o700);
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    const lockedImgPath = path.join(restrictedDataDir, 'att_locked.png');
    fs.writeFileSync(lockedImgPath, pngBytes, { mode: 0o600 });

    const staged = stageBrainImagesForCli([
      {
        attachmentId: 'att_bc17_1',
        fileName: 'mic-error.png',
        mimeType: 'image/png',
        storagePath: lockedImgPath,
        dataUrl: `data:image/png;base64,${pngBytes.toString('base64')}`,
      },
      {
        attachmentId: 'att_bc17_2',
        fileName: 'dataurl-only.png',
        mimeType: 'image/png',
        storagePath: '',
        dataUrl: `data:image/png;base64,${pngBytes.toString('base64')}`,
      },
    ]);

    try {
      assert.ok(staged.stageDir && fs.existsSync(staged.stageDir));
      assert.equal(staged.stagedImages.length, 2);
      const dirMode = fs.statSync(staged.stageDir!).mode & 0o777;
      const fileMode = fs.statSync(staged.stagedImages[0]!.storagePath).mode & 0o777;
      assert.equal(dirMode, 0o755, 'Staged image directory must be world-traversable (0755) for setuid CLI');
      assert.equal(fileMode, 0o644, 'Staged image file must be world-readable (0644) for setuid CLI');
      assert.notEqual(staged.stagedImages[0]!.storagePath, lockedImgPath);
      assert.deepEqual(fs.readFileSync(staged.stagedImages[1]!.storagePath), pngBytes);
    } finally {
      const dirToVerify = staged.stageDir!;
      staged.cleanup();
      assert.equal(fs.existsSync(dirToVerify), false, 'Staged image directory must be deleted on cleanup');
      fs.rmSync(restrictedDataDir, { recursive: true, force: true });
    }

    // 2. Verify Turn 1 uploaded image is inherited when Turn 2 dispatches a task in the same topic slice
    const codex = new BenchProgrammableDriver('codex', async () => ({
      nativeSessionId: 'codex_bc17_img',
      status: 'done',
      finalSummaryMd: '已根据附带截图优化麦克风权限提示。',
    }));
    daemon = await startBenchDaemon(codex);

    const convId = 'conv_bc17_img_topic';
    const turn1Res = await fetch(`http://127.0.0.1:${hubPort}/api/v1/gateway/inbound`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        requestId: 'req_bc17_turn1',
        channel: 'web',
        conversationId: convId,
        inputModality: 'text',
        text: '这是web上的异常要怎么处理?',
        attachments: [
          {
            fileName: 'web-mic-denied.png',
            mimeType: 'image/png',
            dataBase64: pngBytes.toString('base64'),
          },
        ],
      }),
    });
    assert.equal(turn1Res.status, 200);

    const turn2Res = await fetch(`http://127.0.0.1:${hubPort}/api/v1/gateway/inbound`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        requestId: 'req_bc17_turn2',
        channel: 'web',
        conversationId: convId,
        inputModality: 'text',
        text: '帮我在 dva-bench-app 里由 codex 修复这个麦克风异常提示文案',
      }),
    });
    assert.equal(turn2Res.status, 200);
    const turn2Body = (await turn2Res.json()) as { task?: { taskId: string } | null };
    assert.ok(turn2Body.task?.taskId);
    await waitFor(() => hub.db.getTask(turn2Body.task!.taskId)?.status === 'done');
    assert.equal(codex.turns.length, 1);
    assert.match(codex.turns[0]!.prompt, /web-mic-denied\.png/, 'Follow-up dispatch must inherit Turn 1 topic image');
  });

  it('BC-18: automatically deletes ephemeral probe/bench sessions (on both success and failure/failover) and leaves zero residual test conversations', async () => {
    // 1. Verify `node.bench` calls `driver.deleteSession` in `finally` on both success and quota-failover failure
    const failingPrimary = new BenchProgrammableDriver('codex', async () => ({
      nativeSessionId: 'codex_bench_quota_fail_01',
      status: 'failed',
      finalSummaryMd: 'You have hit your usage limit',
      errorMessage: 'insufficient_quota: quota exceeded',
    }));
    const succeedingPeer = new BenchProgrammableDriver('antigravity', async (input) => {
      const marker = input.prompt.match(/BENCH_OK_[a-zA-Z0-9_-]+/)?.[0] || 'BENCH_OK';
      fs.writeFileSync(path.join(input.cwd, 'bench-probe.txt'), `${marker}\n`, 'utf8');
      return {
        nativeSessionId: 'agy_bench_peer_ok_02',
        status: 'done',
        finalSummaryMd: 'OK',
      };
    });

    daemon = await startBenchDaemon([failingPrimary, succeedingPeer]);
    const verifyRes = await fetch(`${baseUrl}/api/v1/bench/verify-node`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ runScratchTurn: true }),
    });
    assert.equal(verifyRes.status, 200);
    assert.deepEqual(
      failingPrimary.deletedSessions,
      ['codex_bench_quota_fail_01'],
      'Failed primary bench session must be deleted in finally',
    );
    assert.deepEqual(
      succeedingPeer.deletedSessions,
      ['agy_bench_peer_ok_02'],
      'Succeeded failover bench session must be deleted in finally',
    );

    // 2. Verify AntigravityConversationDriver invokes `agy conversations clean --yes <id>` for `bench_*` on both success and failure
    const cleanLogPath = path.join(tmpRoot, 'agy-clean.log');
    const mockAgyBin = path.join(tmpRoot, 'mock-agy');
    fs.writeFileSync(
      mockAgyBin,
      [
        '#!/usr/bin/env sh',
        'if [ "$1" = "conversations" ] && [ "$2" = "clean" ]; then',
        `  echo "$@" >> "${cleanLogPath}"`,
        '  exit 0',
        'fi',
        'if printf "%s" "$*" | grep -q "FORCE_FAIL"; then',
        '  echo \'{"event":"result","result":{"conversation_id":"agy_probe_fail_99","status":"ERROR","error":"boom"}}\'',
        '  exit 1',
        'fi',
        'echo \'{"event":"result","result":{"conversation_id":"agy_probe_ok_88","status":"SUCCESS","response":"OK"}}\'',
        'exit 0',
      ].join('\n'),
      { mode: 0o755 },
    );

    const agyDriver = new AntigravityConversationDriver({
      enabled: true,
      binary: mockAgyBin,
      voice_aliases: ['antigravity'],
      capabilities_tags: ['bench'],
    });
    const dummyCallbacks = {
      onNativePlanUpdated: () => undefined,
      onToolActivity: () => undefined,
      onStreamChunk: () => undefined,
      onRequestInteraction: async () => ({ action: 'allow' as const }),
    };

    const okTurn = await agyDriver.runTurn({
      taskId: 'bench_clean_ok',
      sessionRefId: 'sess_clean_ok',
      cwd: tmpRoot,
      prompt: 'probe ok',
      source: 'cli',
      mode: 'new',
      callbacks: dummyCallbacks,
    });
    assert.equal(okTurn.status, 'done');

    const failTurn = await agyDriver.runTurn({
      taskId: 'bench_clean_fail',
      sessionRefId: 'sess_clean_fail',
      cwd: tmpRoot,
      prompt: 'FORCE_FAIL probe',
      source: 'cli',
      mode: 'new',
      callbacks: dummyCallbacks,
    });
    assert.equal(failTurn.status, 'failed');

    const cleanLog = fs.existsSync(cleanLogPath) ? fs.readFileSync(cleanLogPath, 'utf8') : '';
    assert.match(cleanLog, /conversations clean --yes agy_probe_ok_88/);
    assert.match(cleanLog, /conversations clean --yes agy_probe_fail_99/);

    // 3. Verify ephemeral bench conversation created via gateway/inbound is completely purged on DELETE
    const convId = 'conv_bench_cleanup_check';
    try {
      const chatRes = await fetch(`${baseUrl}/api/v1/gateway/inbound`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          requestId: 'req_bc18_chat',
          channel: 'cli',
          conversationId: convId,
          inputModality: 'text',
          text: '你好',
        }),
      });
      assert.equal(chatRes.status, 200);
      assert.ok(hub.db.getConversation(convId));
    } finally {
      const delRes = await fetch(`${baseUrl}/api/v1/conversations/${encodeURIComponent(convId)}`, {
        method: 'DELETE',
        headers: authHeaders,
      });
      assert.equal(delRes.status, 200);
    }
    assert.equal(hub.db.getConversation(convId), null);
    assert.equal(hub.db.listThreadMessages(convId, 50).length, 0);
  });
});
