import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ProjectRecord } from '@dva/protocol';
import { HubDatabase } from './db.js';
import { FileFirstContextEngine } from './context-memory.js';
import { describeRule, extractRules, matchProject, MemoryReflector } from './memory-reflector.js';

const project: ProjectRecord = {
  projectId: 'air:dva', name: 'Dva', machineId: 'air', voiceAliases: ['兔子'],
  rootCwd: '/tmp/dva', defaultAgent: 'codex', concurrencyPolicy: 'auto-worktree',
};

function context(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-reflector-'));
  const db = new HubDatabase(':memory:');
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return new FileFirstContextEngine(dir, db);
}

test('four categories, explicit corrections, idle preferences and feedback only', () => {
  assert.deepEqual(extractRules('以后统一用中文回答。按这个规范来：先开分支。记住：主站指 air:dva。不要再直接上线')
    .map(r => r.kind), ['communication', 'engineering', 'mapping', 'pitfall']);
  for (const text of ['你好', '这次必须用英文', '以后用英文吗？', '记住：密码是 abc', '例如以后统一回复英文', '应该先测试']) {
    assert.deepEqual(extractRules(text), []);
  }
  assert.equal(extractRules('应该先测试', true)[0]?.text, '应该先测试');
});

test('strong signals run asynchronously, older idle turns cannot undo corrections', async () => {
  const saved: string[] = [];
  const reflector = new MemoryReflector(rule => saved.push(rule.text), 40);
  reflector.observe('old', { text: '我喜欢英文回复' });
  reflector.observe('new', { text: '以后用中文回答' });
  reflector.observe('new', { text: '谢谢' });
  reflector.observe('feedback', { text: '应该先开分支', feedback: true });
  reflector.observe('confirmation', { text: '按这个规范来', priorUserText: '先开分支再提交' });
  reflector.observe('idle', { text: '我偏好简洁汇报' });
  assert.equal(saved.length, 0);
  await Promise.resolve();
  assert.deepEqual(saved, ['用中文回答', '应该先开分支', '先开分支再提交']);
  await delay(50);
  assert.deepEqual(saved, ['用中文回答', '应该先开分支', '先开分支再提交', '我偏好简洁汇报']);
  reflector.close();
});

test('deduplicates, replaces conflicts, records history and updates search', async t => {
  const engine = context(t);
  await engine.learn(describeRule('用英文回答'));
  assert.equal(await engine.learn(describeRule('用英文回答')), null);
  await engine.learn(describeRule('用中文回答'));
  assert.doesNotMatch(engine.readStartupMemoryMd(), /英文/);
  assert.equal(engine.search('用中文回答').length, 1);
  assert.equal(engine.search('用英文回答').length, 0);
  const events = fs.readFileSync(path.join(engine.baseDir, 'memory/episodes/changes.jsonl'), 'utf8').trim().split('\n');
  assert.equal(events.length, 2);
  assert.equal(JSON.parse(events[1]!).previous, '- 用英文回答');
});

test('UTF-8 budget preserves frequently reinforced rules, migrates legacy overflow without truncation', async t => {
  const engine = context(t);
  await engine.writeStartupMemoryMd('');
  for (let i = 0; i < 3; i++) await engine.learn(describeRule('保留热规则'));
  await engine.learn(describeRule('较冷的约定'));
  const hot = engine.readStartupMemoryMd();
  fs.writeFileSync(engine.memoryFilePath, hot + '- ' + '字'.repeat(Math.ceil((2048 - Buffer.byteLength(hot)) / 3)));
  const result = engine.readStartupMemoryMd();
  assert.ok(Buffer.byteLength(result) < 2048);
  assert.match(result, /保留热规则/);
  assert.doesNotMatch(result, /较冷的约定/);
  assert.match(engine.relevantMemory('开发规范'), /较冷的约定/);
  assert.ok(fs.statSync(engine.memoryFilePath).size < 2048);
});

test('matches aliases, separates projects across machines and selects domains on demand', async t => {
  const engine = context(t);
  const other = { ...project, projectId: 'other:dva' };
  assert.equal(matchProject('兔子项目', [project]), project);
  assert.equal(matchProject('Dva', [project, other]), undefined);
  assert.equal(matchProject('ADvanced', [project]), undefined);
  await engine.learn(describeRule('默认先跑本地门禁'), project);
  await engine.learn(describeRule('HTML 报告统一发布到 HH'));
  assert.equal(engine.relevantMemory('你好', other), '');
  assert.match(engine.relevantMemory('继续', project), /本地门禁/);
  assert.doesNotMatch(engine.relevantMemory('继续', project), /HH/);
  assert.match(engine.relevantMemory('生成 HTML'), /HH/);
  assert.doesNotMatch(engine.readStartupMemoryMd(), /HH|本地门禁/);
});

test('concurrent writes serialize, demote cold rules, and clear only known L1 files', async t => {
  const engine = context(t);
  await engine.writeStartupMemoryMd('- 开发旧约定\n- ' + '字'.repeat(670));
  await Promise.all(['用英文回答', '用中文回答', '我偏好简洁汇报'].map(text => engine.learn(describeRule(text))));
  assert.ok(fs.statSync(engine.memoryFilePath).size < 2048);
  assert.match(engine.readStartupMemoryMd(), /中文回答/);
  assert.doesNotMatch(engine.readStartupMemoryMd(), /英文回答/);
  const doc = 'memory/domains/engineering.md';
  assert.match(engine.readMemoryFile(doc), /开发旧约定/);
  await assert.rejects(engine.clearMemoryFile('../MEMORY.md'));
  await engine.clearMemoryFile(doc);
  assert.equal(engine.readMemoryFile(doc), '');
  assert.equal(engine.search('开发旧约定').length, 0);
});

test('memory visualizer engine supports CRUD, promote/demote, multi-jsonl episodes and governance cleanup', async t => {
  const engine = context(t);
  await engine.writeStartupMemoryMd('# Global Startup Memory\n- 汇报偏好：先给结论\n');

  // Record metadata from reflector (strong, feedback, idle)
  const captured: Array<{ source?: string; threadId?: string; taskId?: string; text: string }> = [];
  const reflector = new MemoryReflector((rule, _proj, _thread, meta) => {
    captured.push({ source: meta?.source, threadId: meta?.threadId, taskId: meta?.taskId, text: rule.text });
  }, 25);
  reflector.observe('conv_a', { text: '以后统一用中文回答' });
  reflector.observe('conv_b', { text: '应该先运行单测', feedback: true, taskId: 'task_99' });
  reflector.observe('conv_c', { text: '我偏好简洁汇报' });
  await Promise.resolve();
  await delay(40);
  reflector.close();

  assert.equal(captured.find((c) => c.threadId === 'conv_a')?.source, 'strong');
  assert.equal(captured.find((c) => c.threadId === 'conv_b')?.source, 'feedback');
  assert.equal(captured.find((c) => c.threadId === 'conv_b')?.taskId, 'task_99');
  assert.equal(captured.find((c) => c.threadId === 'conv_c')?.source, 'idle');

  // Add L0 and L1 entries
  await engine.addMemoryEntry({ tier: 'L0', group: 'global', text: '前端改版必须实测 H5 适配' });
  await engine.addMemoryEntry({ tier: 'L1', group: 'project', scope: 'air:dva', text: '分支从 master 拉取' });
  await engine.addMemoryEntry({ tier: 'L1', group: 'domain', scope: 'git', text: '禁止强推主干分支' });

  // Add a second episodes jsonl file to ensure all memory/episodes/*.jsonl are merged in reverse order
  fs.writeFileSync(
    path.join(engine.baseDir, 'memory/episodes/2027-01.jsonl'),
    JSON.stringify({
      at: '2027-01-01T00:00:00.000Z',
      action: 'replace',
      source: 'feedback',
      doc: 'MEMORY.md',
      text: '先给结论再展开细节',
      previous: '- 先给过程',
      threadId: 'conv_hist',
      taskId: 'task_hist',
    }) + '\n',
    'utf8',
  );

  const initialOverview = engine.getMemoryOverview([project]);
  assert.equal(initialOverview.l0.entries.length, 2);
  assert.equal(initialOverview.l1Projects.length, 1);
  assert.equal(initialOverview.l1Projects[0]?.label, 'Dva');
  assert.equal(initialOverview.l1Domains.length, 1);
  assert.ok(initialOverview.episodes.some((ep) => ep.threadId === 'conv_hist' && ep.taskId === 'task_hist'));

  // Edit entry
  const l0Target = initialOverview.l0.entries.find((e) => e.text.includes('H5'))!;
  await engine.updateMemoryEntry({
    doc: l0Target.doc,
    lineIndex: l0Target.lineIndex,
    previousText: l0Target.text,
    text: '前端改版必须实测 Web 与 H5 双端',
  });
  assert.match(engine.readStartupMemoryMd(), /Web 与 H5 双端/);

  // Demote L0 -> L1 domain
  const afterEdit = engine.getMemoryOverview([project]);
  const updatedL0 = afterEdit.l0.entries.find((e) => e.text.includes('Web 与 H5 双端'))!;
  const demoted = await engine.moveMemoryEntry({
    doc: updatedL0.doc,
    lineIndex: updatedL0.lineIndex,
    text: updatedL0.text,
    targetTier: 'L1',
    targetGroup: 'domain',
    targetScope: 'frontend',
  });
  assert.equal(demoted.action, 'demote');
  assert.equal(demoted.toDoc, 'memory/domains/frontend.md');
  assert.doesNotMatch(engine.readStartupMemoryMd(), /Web 与 H5 双端/);

  // Promote L1 -> L0
  const afterDemote = engine.getMemoryOverview([project]);
  const frontendEntry = afterDemote.l1Domains
    .find((d) => d.scopeKey === 'frontend')!
    .entries.find((e) => e.text.includes('Web 与 H5 双端'))!;
  const promoted = await engine.moveMemoryEntry({
    doc: frontendEntry.doc,
    lineIndex: frontendEntry.lineIndex,
    text: frontendEntry.text,
    targetTier: 'L0',
  });
  assert.equal(promoted.action, 'promote');
  assert.equal(promoted.toDoc, 'MEMORY.md');
  assert.match(engine.readStartupMemoryMd(), /Web 与 H5 双端/);

  // Delete entry
  const afterPromote = engine.getMemoryOverview([project]);
  const gitEntry = afterPromote.l1Domains.find((d) => d.scopeKey === 'git')!.entries[0]!;
  await engine.deleteMemoryEntry({ doc: gitEntry.doc, lineIndex: gitEntry.lineIndex, text: gitEntry.text });
  assert.equal(engine.getMemoryOverview([project]).l1Domains.find((d) => d.scopeKey === 'git'), undefined);

  // Governance cleanup: noise & reset_test
  await engine.addMemoryEntry({ tier: 'L1', group: 'project', scope: 'dva-bench-scratch', text: '临时测试规则' });
  await engine.addMemoryEntry({ tier: 'L0', group: 'global', text: 'dva-bench 测试记忆条目' });
  const resetRes = await engine.cleanupMemory('reset_test');
  assert.ok(resetRes.removedCount >= 2);
  assert.doesNotMatch(engine.readStartupMemoryMd(), /dva-bench/);
});
