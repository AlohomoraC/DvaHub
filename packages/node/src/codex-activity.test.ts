import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readCodexActivity, selectNativeThreads } from './codex-activity.js';

test('desktop turns and current goals survive a busy CLI, old locks and archived sessions', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-sessions-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const state = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  const history = new DatabaseSync(path.join(home, 'thread_history_1.sqlite'));
  const goals = new DatabaseSync(path.join(home, 'goals_1.sqlite'));
  t.after(() => { state.close(); history.close(); goals.close(); });
  state.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE threads(id PRIMARY KEY, cwd, updated_at, archived, originator, source,
      thread_source, name, title, first_user_message, rollout_path)`);
  history.exec('PRAGMA journal_mode=WAL; CREATE TABLE thread_turns(thread_id, rollout_ordinal, status)');
  goals.exec('CREATE TABLE thread_goals(thread_id,status,objective,updated_at_ms,tokens_used)');
  const add = state.prepare(`INSERT INTO threads VALUES(?, '/repo', ?, ?, ?, 'vscode',
    ?, ?, 'original prompt', 'first prompt', ?)`);
  const file = path.join(home, 'recent-rollout.jsonl');
  fs.writeFileSync(file, '');
  fs.mkdirSync(path.join(home, 'thread-writer-locks'));
  fs.writeFileSync(path.join(home, 'thread-writer-locks', 'done.lock'), '');
  add.run('busy', 1, 0, 'Codex Desktop', 'user', 'long running', null);
  add.run('done', 2, 0, 'Codex Desktop', 'user', 'renamed', file);
  add.run('archived', 3, 1, 'Codex Desktop', 'user', 'old game', null);
  add.run('child', 4, 0, 'Codex Desktop', 'subagent', 'child', null);
  for (let i = 0; i < 40; i++) add.run('node-' + i, 10 + i, 0, 'dva-node', null, null, null);
  history.exec(`INSERT INTO thread_turns VALUES ('busy',1,'inProgress'),('done',1,'inProgress'),
    ('done',2,'completed'),('archived',1,'inProgress'),('child',1,'inProgress')`);
  goals.exec(`INSERT INTO thread_goals VALUES ('busy','active','current',1,0),
    ('done','paused','old goal',2,0),('archived','active','archived goal',3,0),
    ('child','active','child goal',4,0)`);
  const snap = readCodexActivity(home);
  assert.deepEqual(snap.warnings, []);
  assert.deepEqual(snap.goals.map(g => g.threadId), ['busy']);
  assert.equal(snap.threads.length, 42);
  const preview = selectNativeThreads(snap.threads);
  assert.equal(preview[0].threadId, 'busy');
  assert.deepEqual(preview.filter(s => s.isRunningNow).map(s => s.threadId), ['busy']);
  const done = preview.find(s => s.threadId === 'done')!;
  assert.deepEqual([done.client, done.title, done.status], ['Codex Desktop', 'renamed', 'completed']);
  assert.equal(selectNativeThreads(snap.threads, '', true).length, 42);
  history.exec("INSERT INTO thread_turns VALUES('busy',2,'interrupted')");
  assert.equal(readCodexActivity(home).threads.some(s => s.isRunningNow), false);
});

test('old metadata schemas preserve session names and distinguish unreadable history from idle', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-legacy-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const db = new DatabaseSync(path.join(home, 'state_4.sqlite'));
  db.exec(`CREATE TABLE threads(id,cwd,updated_at,archived,title);
    INSERT INTO threads VALUES ('legacy','/repo',3,0,'old title')`);
  db.close();
  fs.writeFileSync(path.join(home, 'thread_history_1.sqlite'), 'bad database');
  const result = readCodexActivity(home);
  assert.equal(result.threads[0].title, 'old title');
  assert.equal(result.threads[0].status, 'unknown');
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /thread_history/);
  fs.unlinkSync(path.join(home, 'thread_history_1.sqlite'));
  assert.match(readCodexActivity(home).warnings.join(' '), /turn history unavailable/);
});
