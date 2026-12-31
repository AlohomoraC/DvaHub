import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { LocalNativeAgentGoalSnapshot, LocalNativeAgentThreadSnapshot } from '@dva/protocol';

type Row = ReturnType<ReturnType<DatabaseSync['prepare']>['all']>[number];

function databaseFile(files: string[], prefix: string): string | undefined {
  // Codex versions its stores independently. Ignore journals and backup files.
  const pattern = new RegExp(`^${prefix}_(\\d+)\\.sqlite$`);
  return files.filter(file => pattern.test(file))
    .sort((a, b) => Number(b.match(pattern)![1]) - Number(a.match(pattern)![1]))[0];
}

function readStore<T>(
  home: string, file: string | undefined, read: (db: DatabaseSync) => T,
  warnings: string[],
): T | undefined {
  if (!file) return;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path.join(home, file), { readOnly: true });
    return read(db);
  } catch (error) {
    warnings.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    db?.close();
  }
}

function clientName(row: Row): string {
  if (row.originator === 'Codex Desktop') return 'Codex Desktop';
  if (row.originator === 'dva-node') return 'DVA Codex';
  if (row.source === 'cli' || row.source === 'exec') return 'Codex CLI';
  if (row.source === 'vscode') return 'Codex IDE';
  return 'Codex';
}

export function readCodexActivity(home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')) {
  const threads: LocalNativeAgentThreadSnapshot[] = [];
  const goals: LocalNativeAgentGoalSnapshot[] = [];
  const warnings: string[] = [];
  const result = { threads, goals, warnings };
  let files: string[];
  try {
    files = fs.readdirSync(home);
  } catch (error) {
    warnings.push(`Codex home: ${error instanceof Error ? error.message : String(error)}`);
    return result;
  }
  const state = databaseFile(files, 'state');
  if (!state) {
    warnings.push('Codex session index unavailable');
    return result;
  }
  const rows = readStore(home, state, db => {
    const columns = new Set(db.prepare('PRAGMA table_info(threads)').all().map(r => r.name));
    // Only interpolate known column names. Older versions lack some of the metadata.
    const field = (key: string) => columns.has(key) ? `t.${key}` : 'NULL';
    const visibleSource = `coalesce(${field('source')}, '')`;
    const label = ['name', 'title', 'first_user_message'].map(key => `nullif(trim(${field(key)}),'')`);
    return db.prepare(`
      SELECT t.id, t.cwd, t.updated_at, ${field('git_branch')} AS git_branch,
             ${field('originator')} AS originator, ${visibleSource} AS source,
             substr(coalesce(${label.join(',')},''),1,160) AS label
      FROM threads t
      WHERE t.archived = 0 AND ${visibleSource} NOT LIKE '%"subagent"%'
        AND coalesce(${field('thread_source')}, '') NOT IN ('subagent', 'guardian_review')
        AND instr(t.cwd, 'dva-bench-') = 0
      ORDER BY t.updated_at DESC, t.id
    `).all();
  }, warnings);
  if (!rows?.length) return result;

  const visibleIds = new Set(rows.map(r => String(r.id)));
  const turns = new Map<string, string>();
  const history = databaseFile(files, 'thread_history');
  if (!history) warnings.push('Codex turn history unavailable; session status unknown');
  readStore(home, history, db => {
    // An indexed lookup for the latest turn of each visible thread, in one WAL snapshot.
    db.exec('BEGIN');
    const latest = db.prepare(`SELECT status FROM thread_turns WHERE thread_id = ?
      ORDER BY rollout_ordinal DESC LIMIT 1`);
    for (const id of visibleIds) {
      const row = latest.get(id);
      if (row) turns.set(id, String(row.status));
    }
  }, warnings);
  for (const r of rows) {
    const threadId = String(r.id);
    const cwd = String(r.cwd || '');
    const status = turns.get(threadId) || 'unknown';
    const client = clientName(r);
    threads.push({
      threadId, cwd, client, agentKind: 'codex', status,
      projectName: path.basename(cwd) || cwd,
      title: String(r.label || path.basename(cwd) || 'Codex').replace(/\s+/g, ' ').trim(),
      gitBranch: r.git_branch ? String(r.git_branch) : null,
      isRunningNow: status === 'inProgress', updatedAtSec: Number(r.updated_at),
    });
  }
  readStore(home, databaseFile(files, 'goals'), db => {
    const active = db.prepare(`SELECT thread_id, status, substr(objective,1,260) AS objective,
        updated_at_ms, tokens_used FROM thread_goals WHERE status = 'active'
        ORDER BY updated_at_ms DESC`).all();
    for (const r of active) {
      const threadId = String(r.thread_id);
      if (visibleIds.has(threadId)) goals.push({
        threadId, status: 'active', objective: String(r.objective || ''),
        tokensUsed: Number(r.tokens_used), updatedAtMs: Number(r.updated_at_ms),
      });
    }
  }, warnings);
  return result;
}

// Status briefings need a bounded list, but a busy CLI cannot evict a desktop session.
// Explicit session lookups and running turns survive the per-client preview limit.
export function selectNativeThreads(
  threads: LocalNativeAgentThreadSnapshot[], query = '', includeAll = false,
): LocalNativeAgentThreadSnapshot[] {
  const counts = new Map<string, number>();
  const text = query.toLowerCase();
  return [...threads].sort((a, b) =>
    Number(b.isRunningNow) - Number(a.isRunningNow) || b.updatedAtSec - a.updatedAtSec,
  ).filter(t => {
    if (includeAll || t.isRunningNow || (t.title.length >= 2 && text.includes(t.title.toLowerCase()))) return true;
    const client = t.client ?? 'Antigravity';
    const count = counts.get(client) ?? 0;
    counts.set(client, count + 1);
    return count < 32;
  });
}
