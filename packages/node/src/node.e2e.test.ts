import { WorkBuddyStreamJsonDriver } from './workbuddy-driver.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import WebSocket from 'ws';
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
import { DvaHubServer } from '@dva/hub';
import { DshRuntimeSocketBridge } from '@dva/dsh-cordis-plugin';
import { DvaNodeDaemon } from './daemon.js';

class ProgrammableTestDriver implements AgentDriver {
  readonly supportsIsolatedRetry = true;
  public readonly receivedInputs: DriverStartTurnInput[] = [];

  constructor(
    public readonly agentKind: string,
    private readonly handler: (input: DriverStartTurnInput) => Promise<DriverTurnResult>,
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
      capabilitiesTags: ['testing'],
      version: 'test-1.0',
    };
  }

  async doctor(): Promise<DriverHealthReport> {
    return { healthy: true, version: 'test-1.0', authenticated: true, detail: 'Mock healthy' };
  }

  async runTurn(input: DriverStartTurnInput): Promise<DriverTurnResult> {
    this.receivedInputs.push(input);
    return this.handler(input);
  }

  async interrupt(): Promise<boolean> {
    return true;
  }
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number = 8000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('End-to-End D.va Hub <-> Node <-> Drivers <-> Worktree & Handoff', () => {
  let tmpDir: string;
  let repoDir: string;
  let hub: DvaHubServer;
  let daemon: DvaNodeDaemon | null = null;
  let hubPort: number;
  let baseUrl: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-e2e-'));
    repoDir = path.join(tmpDir, 'demo-repo');
    fs.mkdirSync(repoDir, { recursive: true });

    // Initialize a real Git repo so `git worktree`, `.git/info/exclude`, and `git diff --numstat` run for real
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'dva@test.local'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'D.va Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo Service\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    const hubCfg = createDefaultHubConfig();
    hubCfg.server.listen = '127.0.0.1:0';
    hubCfg.server.db_path = path.join(tmpDir, 'hub.sqlite');
    hubCfg.models.router.provider = 'mock';
    hubCfg.models.planner.provider = 'mock';
    hubCfg.channels.feishu.enabled = false;

    hub = new DvaHubServer({ config: hubCfg });
    const started = await hub.start();
    hubPort = started.port;
    baseUrl = `http://127.0.0.1:${hubPort}`;

    // Pre-pair work-mac
    hub.db.registerMachineWithPresetToken({
      machineId: 'work-mac',
      displayName: '工作电脑',
      token: 'test_node_token_123',
      voiceAliases: ['公司电脑'],
    });
    hub.db.upsertProject({
      projectId: 'work-mac:demo-repo',
      machineId: 'work-mac',
      name: '核心服务',
      rootCwd: repoDir,
      voiceAliases: ['核心服务'],
      defaultAgent: 'codex',
      concurrencyPolicy: 'auto-worktree',
    });
  });

  afterEach(async () => {
    if (daemon) {
      await daemon.stop();
      daemon = null;
    }
    await hub.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  for (const mode of ['oauth', 'key', 'device', 'invalid']) {
    it(`relays WorkBuddy ${mode} through authenticated HTTP and node WebSocket`, async () => {
      const binary = path.join(tmpDir, 'fake.cjs');
      fs.writeFileSync(binary, `#!/usr/bin/env node
const mode = '${mode}';
if (process.argv.includes('--version')) { console.log('test'); process.exit(0); }
if (!process.env.BROWSER.endsWith('/open')) process.exit(2);
if (mode === 'oauth') {
  const server = require('http').createServer((req, res) => {
    if (req.url !== '/callback?code=demo-secret&state=relay-test') process.exit(3);
    res.end('ok');
    server.close();
  }).listen(0, '127.0.0.1', () => {
    const redirect = 'http://localhost:' + server.address().port + '/callback';
    console.error('https://www.workbuddy.cn/login?state=relay-test&redirect_uri=' + encodeURIComponent(redirect));
  });
} else if (mode === 'device') {
  console.log(JSON.stringify({ verification_uri: 'https://www.workbuddy.cn/', user_code: 'demo-secret', qrPayload: 'demo-qr' }));
  setTimeout(() => process.exit(0), 1500);
} else if (process.argv.includes('/login')) {
  console.error('Authentication required');
  process.exit(1);
} else {
  if (process.argv.includes('demo-secret') || process.env.CODEBUDDY_API_KEY !== 'demo-secret') process.exit(4);
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: mode === 'invalid', result: 'OK' }));
}
`, { mode: 0o700 });
      const config = createDefaultNodeConfig(repoDir);
      Object.assign(config.node, { machine_id: 'work-mac', hub_wss_url: `ws://127.0.0.1:${hubPort}/ws/node`,
        runtime_socket: path.join(tmpDir, 'runtime.sock'), prevent_sleep_while_running: false });
      const driver = new WorkBuddyStreamJsonDriver({ binary, enabled: true, voice_aliases: [], capabilities_tags: [] });
      daemon = new DvaNodeDaemon({ config, token: 'test_node_token_123', customDrivers: new Map([['workbuddy', driver]]) });
      await daemon.start();
      const owner = hub.db.createWebSession().token;
      const other = hub.db.createWebSession().token;
      const api = (id = '', body?: unknown, token = owner) => fetch(baseUrl + '/api/v1/auth-relay?id=' + id, {
        method: body ? 'POST' : 'GET', body: JSON.stringify(body),
        headers: { 'X-Dva-Client': 'web', Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      });
      const start = { threadId: 'conv_relay', agentKind: 'workbuddy', machineId: 'work-mac' };
      const response = await api('', start);
      assert.equal(response.status, 200);
      const { message } = await response.json() as { message: { meta: { authId: string } } };
      const id = message.meta.authId;
      assert.equal((await api(id, undefined, other)).status, 404);
      assert.equal((await api('', start)).status, 409);
      const get = async () => (await api(id)).json() as Promise<import('@dva/protocol').AuthSession>;
      await waitForCondition(async () => (await get()).status === 'waiting');
      const s = await get();
      assert.ok(s.challenge);
      assert.equal(s.challenge.mode, mode === 'invalid' ? 'key' : mode);
      if (mode !== 'device') {
        const value = s.challenge.mode === 'oauth'
          ? `http://localhost:${s.challenge.callbackPort}/callback?code=demo-secret&state=relay-test`
          : 'demo-secret';
        const modulePath = '../../web/dist/public/assets/auth-card.js';
        const { seal } = await import(modulePath);
        const submission = await seal(id, s.publicKey, value);
        assert.ok(!JSON.stringify(submission).includes('demo-secret'));
        assert.equal((await api('', submission, other)).status, 409);
        assert.equal((await api('', submission)).status, 200);
        assert.equal((await api('', submission)).status, 409);
      }
      await waitForCondition(async () => (await get()).status === (mode === 'invalid' ? 'failed' : 'done'));
      assert.equal((await get()).challenge, undefined);
      assert.doesNotMatch(JSON.stringify(hub.db.listThreadMessages(start.threadId)), /demo-secret|demo-qr|relay-test/);
      if (mode !== 'invalid') assert.equal((await driver.doctor()).authenticated, true);
    });
  }

  it('drains Offline Store-and-Forward queue, writes clean .dva/handoff.md, and bridges context across Codex -> Antigravity', async () => {
    // 1. Dispatch while `work-mac` is OFFLINE -> must enter `queued_offline`
    const offlineTask = await hub.orchestrator.dispatchDirectTask({
      projectId: 'work-mac:demo-repo',
      agentKind: 'codex',
      prompt: '排查并修复超时逻辑',
      sourceChannel: 'web',
    });
    assert.equal(offlineTask.status, 'queued_offline');

    const codexDriver = new ProgrammableTestDriver('codex', async (input) => {
      input.callbacks.onNativePlanUpdated([
        { title: '定位空指针并补充单测', status: 'in_progress' },
      ]);
      // Bursty tool activities aggregated by 50ms test normalizer window
      input.callbacks.onToolActivity('读取 src/handler.ts');
      input.callbacks.onToolActivity('执行单元测试');

      // Tier-1 whitelist command (`pytest tests/api`) -> auto-approved locally without Hub HITL!
      const tier1Decision = await input.callbacks.onRequestInteraction({
        kind: 'command_approval',
        riskLevel: 'low',
        payload: { command: 'pytest tests/api', cwd: input.cwd },
      });
      assert.equal(tier1Decision.action, 'allow');

      fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo Service\nFixed timeout bug.\n', 'utf8');
      return {
        nativeSessionId: 'codex_thread_01',
        status: 'done',
        finalSummaryMd: '## 修复报告\n已修复 `src/handler.ts` 空指针导致的超时，单测 12/12 全部通过。',
      };
    });

    const agyDriver = new ProgrammableTestDriver('antigravity', async (input) => {
      return {
        nativeSessionId: 'agy_conv_01',
        status: 'done',
        finalSummaryMd: '已完成前端状态展示联调验证。',
      };
    });

    const nodeCfg = createDefaultNodeConfig(repoDir);
    nodeCfg.node.machine_id = 'work-mac';
    nodeCfg.node.display_name = '工作电脑';
    nodeCfg.node.hub_wss_url = `ws://127.0.0.1:${hubPort}/ws/node`;
    nodeCfg.node.runtime_socket = path.join(tmpDir, 'runtime.sock');
    nodeCfg.node.worktrees_dir = path.join(tmpDir, 'worktrees');
    nodeCfg.node.prevent_sleep_while_running = false;
    nodeCfg.projects[0]!.id = 'demo-repo';
    nodeCfg.projects[0]!.name = '核心服务';
    nodeCfg.projects[0]!.cwd = repoDir;

    daemon = new DvaNodeDaemon({
      config: nodeCfg,
      token: 'test_node_token_123',
      customDrivers: new Map<string, AgentDriver>([
        ['codex', codexDriver],
        ['antigravity', agyDriver],
      ]),
      milestoneWindowMs: 50,
    });
    await daemon.start();

    // 2. Wait for offline queued task to execute automatically and distill `voice_brief`
    await waitForCondition(() => hub.db.getTask(offlineTask.taskId)?.status === 'done');

    const completedCodexTask = hub.db.getTask(offlineTask.taskId)!;
    assert.ok(completedCodexTask.voiceBrief);
    // Four Nevers verification: `src/handler.ts` must NOT appear in spoken `voice_brief`!
    assert.equal(completedCodexTask.voiceBrief!.includes('src/handler.ts'), false);
    assert.equal(completedCodexTask.diffStat?.filesChanged, 1);

    // Tier-1 command must NOT have created a remote HITL interaction
    assert.equal(hub.db.listInteractions().length, 0);

    // Verify `.dva/handoff.md` exists on disk AND `.dva/` does NOT pollute `git status --porcelain`
    const handoffFile = path.join(repoDir, '.dva', 'handoff.md');
    assert.equal(fs.existsSync(handoffFile), true);
    const gitStatus = execFileSync('git', ['status', '--porcelain'], { cwd: repoDir }).toString('utf8');
    assert.equal(gitStatus.includes('.dva'), false);

    // 3. Switch to Antigravity on the SAME project -> `.dva/handoff.md` must be injected automatically!
    const agyTask = await hub.orchestrator.dispatchDirectTask({
      projectId: 'work-mac:demo-repo',
      agentKind: 'antigravity',
      prompt: '基于刚修好的后端接口补充前端状态提示',
      sourceChannel: 'web',
    });
    await waitForCondition(() => hub.db.getTask(agyTask.taskId)?.status === 'done');

    assert.equal(agyDriver.receivedInputs.length, 1);
    assert.ok(agyDriver.receivedInputs[0]!.handoffMd);
    assert.match(agyDriver.receivedInputs[0]!.handoffMd!, /codex/);
  });

  it('suspends Tier-2 high-risk HITL, streams on-demand /ws/watch chunks, enforces CarPlay parked_safety, and runs Multi-Agent DAG across Git Worktrees + External DSH socket', async () => {
    const codexDriver = new ProgrammableTestDriver('codex', async (input) => {
      if (input.prompt.includes('需要远程审批推送')) {
        // Wait briefly so Web watcher can subscribe, then emit stream chunk + Tier-2 high-risk command
        await new Promise((r) => setTimeout(r, 120));
        input.callbacks.onStreamChunk('stdout', 'Preparing git push...\n');
        const decision = await input.callbacks.onRequestInteraction({
          kind: 'command_approval',
          riskLevel: 'high',
          payload: { command: 'git push origin main', cwd: input.cwd },
        });
        return {
          nativeSessionId: 'codex_hitl_1',
          status: decision.action === 'allow' ? 'done' : 'failed',
          finalSummaryMd: decision.action === 'allow' ? '远程审批通过，已完成推送。' : '推送已被驳回。',
        };
      }

      // DAG parallel worktree child turn
      return {
        nativeSessionId: `codex_dag_${input.taskId}`,
        status: 'done',
        finalSummaryMd: `已在隔离分支工作区 ${path.basename(input.cwd)} 完成核心逻辑实现。`,
      };
    });

    const agyDriver = new ProgrammableTestDriver('antigravity', async (input) => {
      return {
        nativeSessionId: `agy_dag_${input.taskId}`,
        status: 'done',
        finalSummaryMd: `已在隔离分支工作区 ${path.basename(input.cwd)} 完成 UI 表现层实现。`,
      };
    });

    const nodeCfg = createDefaultNodeConfig(repoDir);
    nodeCfg.node.machine_id = 'work-mac';
    nodeCfg.node.hub_wss_url = `ws://127.0.0.1:${hubPort}/ws/node`;
    nodeCfg.node.runtime_socket = path.join(tmpDir, 'runtime.sock');
    nodeCfg.node.worktrees_dir = path.join(tmpDir, 'worktrees');
    nodeCfg.node.prevent_sleep_while_running = false;
    nodeCfg.projects[0]!.id = 'demo-repo';
    nodeCfg.projects[0]!.cwd = repoDir;

    daemon = new DvaNodeDaemon({
      config: nodeCfg,
      token: 'test_node_token_123',
      customDrivers: new Map<string, AgentDriver>([
        ['codex', codexDriver],
        ['antigravity', agyDriver],
      ]),
      milestoneWindowMs: 50,
    });
    await daemon.start();
    await waitForCondition(() => hub.nodeMux.isMachineOnline('work-mac'));

    // Part 1: Tier-2 HITL + On-Demand Watch Stream
    const hitlTask = await hub.orchestrator.dispatchDirectTask({
      projectId: 'work-mac:demo-repo',
      agentKind: 'codex',
      prompt: '需要远程审批推送至远端',
      sourceChannel: 'web',
    });

    await waitForCondition(() => hub.db.getLatestSessionForTask(hitlTask.taskId) !== null);
    const session = hub.db.getLatestSessionForTask(hitlTask.taskId)!;

    const watchedChunks: string[] = [];
    const watchWs = new WebSocket(`ws://127.0.0.1:${hubPort}/ws/watch/${session.sessionRefId}`);
    watchWs.on('message', (raw) => {
      const parsed = JSON.parse(raw.toString('utf8')) as { chunk: string };
      watchedChunks.push(parsed.chunk);
    });

    await waitForCondition(() => hub.db.listPendingInteractions(hitlTask.taskId).length === 1);
    const pendingHitl = hub.db.listPendingInteractions(hitlTask.taskId)[0]!;
    assert.equal(pendingHitl.status, 'pending');
    await waitForCondition(() => watchedChunks.some((c) => c.includes('Preparing git push')));
    watchWs.close();

    // Approve via REST API
    const approveRes = await fetch(
      `${baseUrl}/api/v1/interactions/${pendingHitl.interactionId}/resolve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: { action: 'allow' }, resolvedBy: 'web' }),
      },
    );
    assert.equal(approveRes.status, 200);
    await waitForCondition(() => hub.db.getTask(hitlTask.taskId)?.status === 'done');

    // Part 2: CarPlay Driving Safety Guardrail (`sourceChannel === 'car'` -> `parked_safety`)
    const carRiskTask = await hub.orchestrator.dispatchDirectTask({
      projectId: 'work-mac:demo-repo',
      agentKind: 'codex',
      prompt: '需要远程审批推送车载触发',
      sourceChannel: 'car',
    });
    await waitForCondition(() => hub.db.listPendingInteractions(carRiskTask.taskId).length === 1);
    const carHitl = hub.db.listPendingInteractions(carRiskTask.taskId)[0]!;
    assert.equal(carHitl.status, 'parked_safety');
    assert.equal(hub.db.getTask(carRiskTask.taskId)?.status, 'parked');
    // Unblock after parking
    await hub.interactionBus.resolve(carHitl.interactionId, { action: 'deny' }, 'web');
    await waitForCondition(() => hub.db.getTask(carRiskTask.taskId)?.status === 'failed');

    // Part 3: Multi-Agent DAG (`Shared Contract -> Parallel Git Worktrees -> Synthesis`)
    const { rootTask, childTasks } = await hub.orchestrator.dispatchDagTask({
      projectId: 'work-mac:demo-repo',
      prompt: '分别让扣代克斯和反重力协同开发肉鸽游戏战斗系统与界面系统',
      sourceChannel: 'web',
    });
    assert.equal(childTasks.length, 2);
    assert.ok(rootTask.sharedContractMd?.includes('Shared Interface Contract'));

    await waitForCondition(() => hub.db.getTask(rootTask.taskId)?.status === 'done');
    const synthesizedRoot = hub.db.getTask(rootTask.taskId)!;
    assert.match(synthesizedRoot.finalSummaryMd!, /多 Agent 协同汇总报告/);
    assert.ok(synthesizedRoot.voiceBrief);

    // Verify isolated git worktrees & `.dva/shared-contract.md` were created for both parallel child tasks
    for (const child of childTasks) {
      const childSession = hub.db.getLatestSessionForTask(child.taskId)!;
      assert.notEqual(path.resolve(childSession.worktreeCwd), path.resolve(repoDir));
      assert.equal(
        fs.existsSync(path.join(childSession.worktreeCwd, '.dva', 'shared-contract.md')),
        true,
      );
    }

    // Part 4: External Unix Socket (`~/.dva/runtime.sock`) + DSH Cordis Bridge Plugin
    const dshBridge = new DshRuntimeSocketBridge(
      {
        startOrSendSession: async (params) => {
          params.onPlan?.([{ title: 'DSH 检索分析', status: 'done' }]);
          params.onOutput?.('DSH running...\n');
          return {
            sessionId: 'dsh_sess_99',
            summaryMd: 'DSH 已通过 runtime.sock 完成量化调研报告。',
          };
        },
      },
      { runtimeSocket: nodeCfg.node.runtime_socket, agentKind: 'dsh' },
    );
    await dshBridge.connect();
    await waitForCondition(() => daemon!.externalHost.getDriver('dsh') !== undefined);

    const dshTask = await hub.orchestrator.dispatchDirectTask({
      projectId: 'work-mac:demo-repo',
      agentKind: 'dsh',
      prompt: '运行量化因子调研',
      sourceChannel: 'web',
    });
    await waitForCondition(() => hub.db.getTask(dshTask.taskId)?.status === 'done');
    assert.match(hub.db.getTask(dshTask.taskId)!.finalSummaryMd!, /DSH 已通过 runtime\.sock/);
    dshBridge.disconnect();
  });

  it('triggers RescueHook on primary network error and completes Worktree Diff, Rework (.dva/memory.md learning), and 1-Click Merge', async () => {
    const proxyBefore = process.env.HTTPS_PROXY;
    let codexAttempts = 0;
    const flakyNetworkCodex = new ProgrammableTestDriver('codex', async (input) => {
      codexAttempts++;
      if (codexAttempts === 1) {
        throw new Error('connect ECONNREFUSED 127.0.0.1:7897 (proxy unreachable)');
      }
      fs.writeFileSync(path.join(input.cwd, 'feature.txt'), `Implemented: ${input.prompt}\n`, 'utf8');
      return {
        nativeSessionId: 'codex_recovered_1',
        status: 'done',
        finalSummaryMd: 'Codex 已在独立 Worktree 分支完成 feature.txt 开发。',
      };
    });

    const rescueDoubao = new ProgrammableTestDriver('doubao-rescue', async (input) => {
      if (input.prompt.includes('测试代理自愈重试')) {
        return {
          nativeSessionId: 'doubao_netfix_1',
          status: 'done',
          finalSummaryMd: '[NETWORK_REPAIRED] DIRECT\n已清理失效本地代理端口，通知重跑 Codex。',
        };
      }
      return {
        nativeSessionId: 'doubao_takeover_1',
        status: 'done',
        finalSummaryMd: '外网不可达，已由豆包救急驱动直接代班完成排查。',
      };
    });

    const nodeCfg = createDefaultNodeConfig(repoDir);
    nodeCfg.node.machine_id = 'work-mac';
    nodeCfg.node.hub_wss_url = `ws://127.0.0.1:${hubPort}/dva/ws/node`;
    nodeCfg.node.rescue_agent = 'doubao-rescue';
    nodeCfg.node.runtime_socket = path.join(tmpDir, 'runtime.sock');
    nodeCfg.node.worktrees_dir = path.join(tmpDir, 'worktrees');
    nodeCfg.node.prevent_sleep_while_running = false;
    nodeCfg.projects[0]!.id = 'demo-repo';
    nodeCfg.projects[0]!.cwd = repoDir;

    daemon = new DvaNodeDaemon({
      config: nodeCfg,
      token: 'test_node_token_123',
      customDrivers: new Map<string, AgentDriver>([
        ['codex', flakyNetworkCodex],
        ['doubao-rescue', rescueDoubao],
      ]),
      milestoneWindowMs: 50,
    });
    await daemon.start();
    await waitForCondition(() => hub.nodeMux.isMachineOnline('work-mac'));

    // 1. Dispatch in isolated worktree: Codex fails on attempt 1 with ECONNREFUSED -> RescueHook repairs -> Codex succeeds on attempt 2!
    const wtTask = await hub.orchestrator.dispatchDirectTask({
      projectId: 'work-mac:demo-repo',
      agentKind: 'codex',
      prompt: '测试代理自愈重试并新建 feature.txt',
      sourceChannel: 'web',
      forceWorktree: true,
    });
    await waitForCondition(() => hub.db.getTask(wtTask.taskId)?.status === 'done');
    assert.equal(codexAttempts, 2);
    for (const turn of [...flakyNetworkCodex.receivedInputs, ...rescueDoubao.receivedInputs]) {
      assert.ok(turn.prompt.startsWith(NETWORK_SAFETY_PROMPT));
    }
    assert.equal(flakyNetworkCodex.receivedInputs[0]?.retryRoute, undefined);
    assert.equal(flakyNetworkCodex.receivedInputs[1]?.retryRoute, 'DIRECT');
    assert.equal(rescueDoubao.receivedInputs[0]?.retryRoute, undefined);
    assert.equal(process.env.HTTPS_PROXY, proxyBefore);

    // 2. Request Rework with review lesson -> verifies lesson is persisted to `<repo>/.dva/memory.md`
    await fetch(`${baseUrl}/dva/api/v1/tasks/${wtTask.taskId}/rework`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: '请在文件末尾补充版本号注释',
        lineComments: [{ filePath: 'feature.txt', line: 1, side: 'new', comment: '必须包含 v1 标记' }],
      }),
    });
    await waitForCondition(() => hub.db.getTask(wtTask.taskId)?.status === 'done' && codexAttempts >= 3);

    const memoryMdPath = path.join(repoDir, '.dva', 'memory.md');
    assert.equal(fs.existsSync(memoryMdPath), true);
    assert.match(fs.readFileSync(memoryMdPath, 'utf8'), /必须包含 v1 标记/);

    // 3. One-click Worktree Merge back into main branch & cleanup
    const mergeRes = await fetch(`${baseUrl}/dva/api/v1/tasks/${wtTask.taskId}/merge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cleanupWorktree: true }),
    });
    const mergeData = (await mergeRes.json()) as { merged: boolean; message: string };
    assert.equal(mergeData.merged, true);
    assert.equal(fs.existsSync(path.join(repoDir, 'feature.txt')), true);
  });
});
