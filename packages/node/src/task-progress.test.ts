import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(currentDir, '../../..');
const webProgressModulePath = path.join(repoRoot, 'packages/web/dist/public/assets/task-progress.js');

async function loadProgressModule() {
  return (await import(pathToFileURL(webProgressModulePath).href)) as {
    isScaffoldingNoise: (raw: string) => boolean;
    describeSemanticAction: (raw: string, phase: string) => string | null;
    buildSemanticTaskProgress: (
      task: {
        taskId: string;
        status: string;
        assignedAgent?: string | null;
        finalSummaryMd?: string | null;
        collaborative?: boolean;
      },
      milestones: Array<{
        id?: number;
        phase: string;
        summaryText: string;
        checklist?: Array<{ title: string; status: string }>;
        createdAt?: number;
      }>,
      sessions?: Array<{ agentKind?: string | null; status?: string }>,
    ) => {
      headline: string;
      agents: Array<{
        agentKey: string;
        agentLabel: string;
        roleLabel?: string;
        status: string;
        headline: string;
        recentHighlights: string[];
        completed: string[];
        checklist: Array<{ title: string; status: string }>;
      }>;
      technicalLogs: Array<{
        agentKey: string;
        agentLabel: string;
        text: string;
        isNoise: boolean;
      }>;
      semanticStepCount: number;
      rawLogCount: number;
      filteredNoiseCount: number;
      durationSec: number;
    };
  };
}

test('filters git worktree, npm run, cd and shell scaffolding noise while preserving technical logs', async () => {
  const { isScaffoldingNoise, buildSemanticTaskProgress } = await loadProgressModule();

  const noiseSamples = [
    '执行命令: git worktree list',
    '执行命令: cd /Users/young/Projects/Dva && git status -sb',
    '执行命令: /bin/zsh -lc "npm run build && npm run typecheck"',
    '执行命令: mkdir -p dist && ls -la',
    '执行命令: git rev-parse --abbrev-ref HEAD',
    '执行命令: pnpm install --frozen-lockfile',
    'Codex 执行 reasoning',
    '执行终端命令',
  ];

  for (const sample of noiseSamples) {
    assert.equal(isScaffoldingNoise(sample), true, `Expected scaffolding noise to be filtered: ${sample}`);
  }

  const meaningfulSamples = [
    '编辑文件: packages/hub/src/server.ts',
    '读取文件: packages/web/public/styles.css',
    '进度: 修复设置页余额溢出样式',
    '分析: 检查图片上传体积校验逻辑',
    '执行命令: node --test packages/hub/dist/hub.test.js',
  ];

  for (const sample of meaningfulSamples) {
    assert.equal(isScaffoldingNoise(sample), false, `Expected meaningful action to be kept: ${sample}`);
  }

  const progress = buildSemanticTaskProgress(
    { taskId: 't_noise', status: 'running', assignedAgent: 'codex' },
    [
      { id: 1, phase: 'activity', summaryText: '执行命令: cd /repo && git worktree list', createdAt: 1000 },
      { id: 2, phase: 'activity', summaryText: '执行命令: npm run build', createdAt: 2000 },
      { id: 3, phase: 'activity', summaryText: '编辑文件: packages/hub/src/server.ts', createdAt: 4000 },
      { id: 4, phase: 'activity', summaryText: '执行命令: git status', createdAt: 5000 },
    ],
  );

  assert.equal(progress.agents.length, 1);
  assert.equal(progress.agents[0]!.agentLabel, 'Codex');
  assert.equal(progress.agents[0]!.headline, '正在修改 Hub 接口 server.ts');
  assert.equal(progress.filteredNoiseCount, 3);
  assert.equal(progress.rawLogCount, 4);
  assert.equal(progress.technicalLogs.filter((l) => l.isNoise).length, 3);
  assert.ok(progress.technicalLogs.some((l) => l.text.includes('git worktree list')));
});

test('groups collaborative Codex and Antigravity activities into concise per-Agent progress rows', async () => {
  const { buildSemanticTaskProgress } = await loadProgressModule();

  const progress = buildSemanticTaskProgress(
    { taskId: 't_collab', status: 'running', assignedAgent: 'codex', collaborative: true },
    [
      {
        id: 1,
        phase: 'plan_updated',
        summaryText: '本机 Manager (codex) 已立约并拉起双 Worktree 并行（codex + antigravity）',
        checklist: [
          { title: '本机 Manager (codex) 拆解契约', status: 'done' },
          { title: 'codex · 修改 Hub 图片上传接口', status: 'in_progress' },
          { title: 'antigravity · 排查设置页余额溢出样式', status: 'in_progress' },
        ],
        createdAt: 1000,
      },
      {
        id: 2,
        phase: 'activity',
        summaryText:
          '近 3 秒聚合 3 项操作：[codex] 执行命令: cd /repo && git worktree list；[codex] 编辑文件: packages/hub/src/server.ts；[antigravity] 读取文件: packages/web/public/styles.css',
        createdAt: 4000,
      },
      {
        id: 3,
        phase: 'activity',
        summaryText: '[antigravity] 进度: 排查设置页余额溢出样式',
        createdAt: 7000,
      },
    ],
  );

  assert.equal(progress.agents.length, 2);
  const codex = progress.agents.find((a) => a.agentKey === 'codex');
  const agy = progress.agents.find((a) => a.agentKey === 'antigravity');
  assert.ok(codex, 'Codex row should exist');
  assert.ok(agy, 'Antigravity row should exist');

  assert.equal(codex.agentLabel, 'Codex');
  assert.equal(codex.roleLabel, '修改 Hub 图片上传接口');
  assert.equal(codex.status, 'running');
  assert.equal(codex.headline, '正在修改 Hub 接口 server.ts');

  assert.equal(agy.agentLabel, 'Antigravity');
  assert.equal(agy.roleLabel, '排查设置页余额溢出样式');
  assert.equal(agy.status, 'running');
  assert.equal(agy.headline, '正在排查设置页余额溢出样式');

  assert.match(progress.headline, /Codex.*Antigravity.*并行处理/);
  assert.equal(progress.filteredNoiseCount, 1);
  assert.equal(progress.technicalLogs.length, 5);
});

test('marks Manager-only Agent done when delegating to two distinct Workers', async () => {
  const { buildSemanticTaskProgress } = await loadProgressModule();

  const progress = buildSemanticTaskProgress(
    { taskId: 't_mgr_split', status: 'running', assignedAgent: 'codex', collaborative: true },
    [
      {
        id: 1,
        phase: 'plan_updated',
        summaryText: '本机 Manager (codex) 已立约并拉起双 Worktree 并行（claude + antigravity）',
        checklist: [
          { title: '本机 Manager (codex) 拆解契约', status: 'done' },
          { title: 'claude · 重构权限策略', status: 'in_progress' },
          { title: 'antigravity · 优化设置弹窗布局', status: 'done' },
        ],
        createdAt: 1000,
      },
    ],
  );

  const codex = progress.agents.find((a) => a.agentKey === 'codex');
  const claude = progress.agents.find((a) => a.agentKey === 'claude');
  const agy = progress.agents.find((a) => a.agentKey === 'antigravity');

  assert.equal(codex?.status, 'done');
  assert.equal(claude?.status, 'running');
  assert.equal(claude?.headline, '正在推进「重构权限策略」');
  assert.equal(agy?.status, 'done');
  assert.equal(agy?.headline, '已完成「优化设置弹窗布局」');
});

test('compiled web bundle exposes semantic Agent progress UI and default-collapsed technical logs', () => {
  const appJs = fs.readFileSync(path.join(repoRoot, 'packages/web/dist/public/assets/app.js'), 'utf8');
  const stylesCss = fs.readFileSync(path.join(repoRoot, 'packages/web/dist/public/styles.css'), 'utf8');

  assert.ok(appJs.includes('buildSemanticTaskProgress'), 'app.js should use buildSemanticTaskProgress');
  assert.ok(appJs.includes('查看执行日志与技术细节'), 'app.js should label collapsed technical log disclosure');
  assert.ok(appJs.includes('agent-progress-list'), 'app.js should render .agent-progress-list');
  assert.ok(stylesCss.includes('.agent-progress-list'), 'styles.css should style .agent-progress-list');
  assert.ok(stylesCss.includes('.turn-trace-fold::details-content'), 'styles.css should style ::details-content transition');
});

test('shows confirmed work separately from the current plan, even after tool activity', async () => {
  const { buildSemanticTaskProgress } = await loadProgressModule();
  const progress = buildSemanticTaskProgress({ taskId: 'plan', status: 'running', assignedAgent: 'codex' }, [
    { phase: 'plan_updated', summaryText: '[claude] 步骤计划已更新', checklist: [
      { title: '修复上传超时', status: 'done' },
      { title: '验证重试逻辑', status: 'in_progress' },
      { title: '发布', status: 'pending' },
    ] },
    { phase: 'activity', summaryText: '[claude] 读取文件: app.ts' },
  ]);
  assert.equal(progress.agents.length, 1);
  assert.equal(progress.agents[0]?.agentLabel, 'Claude');
  assert.equal(progress.agents[0]?.headline, '正在验证重试逻辑');
  assert.deepEqual(progress.agents[0]?.completed, ['修复上传超时']);
});

test('keeps failed and successful workers distinct and respects legacy checklist failures', async () => {
  const { buildSemanticTaskProgress } = await loadProgressModule();
  const progress = buildSemanticTaskProgress({
    taskId: 'workers', status: 'failed', collaborative: true,
    finalSummaryMd: '#### 1. codex-worker-a · 图片上传\n上传失败\n#### 2. codex-worker-b · 界面\n已修复按钮错位。',
  }, [
    { phase: 'plan_updated', summaryText: 'codex-worker-a · 图片上传 已执行完毕', checklist: [
      { title: 'codex-worker-a · 图片上传', status: 'failed' },
      { title: 'codex-worker-b · 界面', status: 'done' },
    ] },
  ]);
  assert.deepEqual(progress.agents.map(a => [a.agentLabel, a.status, a.headline]), [
    ['Codex A', 'failed', '处理「图片上传」时中断'],
    ['Codex B', 'done', '已修复按钮错位'],
  ]);
});

test('previews actual results and isolates retry progress without marking paused tasks done', async () => {
  const { buildSemanticTaskProgress } = await loadProgressModule();
  const { currentTurnMilestones } = await import(pathToFileURL(webProgressModulePath).href);
  const history = [{ phase: 'completed', summaryText: '上轮结果' }, { phase: 'activity', summaryText: '读取文件: app.ts' }];
  assert.deepEqual(currentTurnMilestones('running', history), history.slice(1));
  assert.equal(currentTurnMilestones('done', [...history, history[0]]).length, 2);
  const task = { taskId: 'result', assignedAgent: 'codex', finalSummaryMd: '## 已完成\n- **修复图片预览**。通过测试。' };
  assert.equal(buildSemanticTaskProgress({ ...task, status: 'done' }, []).agents[0]?.headline, '修复图片预览');
  for (const status of ['parked', 'queued_offline']) {
    assert.equal(buildSemanticTaskProgress({ ...task, status }, []).agents[0]?.status, 'pending');
  }
});

test('external reports retain prior Markdown across followups and filter speculative activity', async () => {
  const { buildTaskReports } = await import(pathToFileURL(webProgressModulePath).href);
  const links = [{ messageId: 'first', createdAt: 10 }, { messageId: 'followup', createdAt: 30 }];
  const task = { taskId: 't', status: 'running', assignedAgent: 'codex' };
  const results = [{ messageId: 'r1', createdAt: 20, contentMd: '**已修复上传**。\n详见测试。', meta: { milestoneId: 2, status: 'done' } }];
  const milestones = [
    { id: 1, phase: 'plan_updated', summaryText: '更新计划', checklist: [{ title: '限制上传大小', status: 'done' }] },
    { id: 2, phase: 'completed', summaryText: '任务已完成', createdAt: 1000 },
    { id: 3, phase: 'activity', summaryText: '分析: 猜测是网络问题' },
    { id: 4, phase: 'activity', summaryText: '执行命令: git status' },
    { id: 5, phase: 'activity', summaryText: '[claude] 关键结论 · 已定位缓存问题' },
    { id: 6, phase: 'plan_updated', summaryText: '[claude] 步骤计划已更新', checklist: [
      { title: '清理缓存', status: 'done' }, { title: '发布', status: 'pending' },
    ] },
  ];
  const live = buildTaskReports(task, links, results, milestones);
  assert.equal(live.get('first')[0].markdown, results[0]!.contentMd);
  assert.equal(live.get('first')[0].preview, '已修复上传');
  assert.deepEqual(live.get('first')[0].points, ['Codex · 已完成 · 限制上传大小']);
  assert.deepEqual(live.get('followup')[0].points, ['Claude · 已定位缓存问题', 'Claude · 已完成 · 清理缓存']);
  const final = { messageId: 'r2', createdAt: 40, contentMd: '已修复缓存', meta: { milestoneId: 7, status: 'done' } };
  const done = buildTaskReports({ ...task, status: 'done', finalSummaryMd: final.contentMd }, links,
    [...results, final], [...milestones, { id: 7, phase: 'completed', summaryText: '任务已完成' }]);
  assert.deepEqual(done.get('first'), live.get('first'));
  assert.equal(done.get('followup').length, 1);
  assert.equal(done.get('followup')[0].key, live.get('followup')[0].key);
  assert.equal(done.get('followup')[0].preview, '已修复缓存');
});

test('retry on one link keeps the prior failure and new result separately expandable', async () => {
  const { buildTaskReports } = await import(pathToFileURL(webProgressModulePath).href);
  const groups = buildTaskReports({ taskId: 'retry', status: 'done', finalSummaryMd: '回归通过' },
    [{ messageId: 'link', createdAt: 10 }], [
      { messageId: 'failure', createdAt: 15, contentMd: '测试失败', meta: { status: 'failed' } },
      { messageId: 'success', createdAt: 16, contentMd: '回归通过', meta: { status: 'done' } },
    ], []);
  const reports = groups.get('link');
  assert.equal(reports.length, 2);
  assert.equal(reports[0].label, '执行中断');
  assert.equal(reports[1].preview, '回归通过');
  assert.notEqual(reports[0].key, reports[1].key);
});
