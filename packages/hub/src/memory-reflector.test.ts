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
