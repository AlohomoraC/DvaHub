import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  expandHomePath,
  sanitizeInteractionPayloadForCompliance,
  stripDiffStatPayloads,
  type AgentKind,
  type AgentSessionRecord,
  type AgentSessionStatus,
  type AuditCategory,
  type AuditSeverity,
  type ChannelKind,
  type ChecklistItem,
  type ConcurrencyPolicy,
  type ConversationRecord,
  type DiffStatSummary,
  type DriverCapabilityDescriptor,
  type InteractionDecision,
  type InteractionKind,
  type InteractionRecord,
  type InteractionResolvedBy,
  type InteractionStatus,
  type MachineRecord,
  type MachineStatus,
  type MessageAttachment,
  type MilestonePhase,
  type MilestoneRecord,
  type NotificationAlertStateRecord,
  type NotificationChannelKind,
  type NotificationDeliveryState,
  type NotificationEventType,
  type NotificationFeedbackKind,
  type NotificationPriority,
  type NotificationRecord,
  type NotificationScope,
  type NotificationStatus,
  type NotificationStatusItem,
  type ProjectRecord,
  type RiskLevel,
  type SecurityAuditRecord,
  type TaskMode,
  type TaskRecord,
  type TaskStatus,
  type ThreadMessageRecord,
  type WatchRuleSource,
  type WebSessionInfo,
} from '@dva/protocol';

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function compactShortConvTitle(raw: string): string {
  const stripped = raw
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(请帮我看下|请帮我看看|请帮我|帮我看一下|帮我看下|帮我看看|帮我汇总一下|帮我汇总|汇总当前|和我讨论一下|和我聊聊|查看一下|查看|记住[：:]\s*)/, '')
    .replace(/[？?！!。，,、：:；;“”"'‘’（）()【】[\]….\s]+/g, '')
    .trim();
  const base = stripped || raw.replace(/\s+/g, '').trim() || '新对话';
  return Array.from(base).slice(0, 8).join('');
}

export function compactShortTaskTitle(raw: string): string {
  const firstLine = (raw.split(/\r?\n/)[0] || '').replace(/\s+/g, ' ').trim();
  if (!firstLine) return '新任务';

  // If already <= 10 chars and clean, keep directly
  const simpleClean = firstLine.replace(/[？?！!。，,、：:；;“”"'‘’（）()【】[\]….]+/g, '').trim();
  if (Array.from(simpleClean).length > 0 && Array.from(simpleClean).length <= 10) {
    return simpleClean;
  }

  // If prompt asks a question then gives an imperative action ("是不是都没推送？请你提交 push一下"), prefer the action clause
  let targetClause = firstLine;
  if (/[？?]/.test(firstLine)) {
    const afterQ = firstLine.split(/[？?]/).slice(1).join(' ').trim();
    if (afterQ && Array.from(afterQ).length >= 3) {
      targetClause = afterQ;
    }
  }

  // Extract file basename if creating/editing a specific file path (e.g. "新建一个 docs/QUICKSTART.md，写一份...")
  const fileMatch = firstLine.match(/(新建|创建|修改|更新|修复|编写|重构)[^，,。；;]{0,16}?([a-zA-Z0-9_-]+\.[a-zA-Z0-9]+)/);
  if (fileMatch) {
    const verb = fileMatch[1]!;
    const fileStem = fileMatch[2]!.replace(/\.[a-zA-Z0-9]+$/, '');
    const candidate = `${verb}${fileStem}`;
    if (Array.from(candidate).length <= 10) {
      return candidate;
    }
  }

  let stripped = targetClause
    .replace(/^(请帮我在|帮我在|请在|帮我给|请给|请帮我|帮我|麻烦帮我|请你|请)\s*/g, '')
    .replace(/^(当前|目前)\s*/g, '')
    .replace(/^[a-zA-Z0-9_-]+\s*(电脑|设备|机器)?(上|里|中)\s*/g, '')
    .replace(/^(本地|客户端|电脑上的|本机)\s*/g, '')
    .replace(/[a-zA-Z0-9_-]+\s*项目(下|里|中|的)?\s*/g, '')
    .replace(/(是不是都没|有没有|是否)/g, '')
    .replace(/(一个|一份|一下)/g, '')
    .replace(/\bpush\b/gi, '推送')
    .replace(/\bcommit\b/gi, '提交')
    .split(/[，,。；;！!？?]/)[0]!
    .replace(/[？?！!。，,、：:；;“”"'‘’（）()【】[\]…/\s]+/g, '')
    .trim();

  if (stripped === '提交推送' || stripped === '提交并推送') {
    stripped = '提交并推送代码';
  }

  const base = stripped || simpleClean || '新任务';
  return Array.from(base).slice(0, 10).join('');
}

export class HubDatabase {
  public readonly db: DatabaseSync;

  constructor(dbPathInput: string) {
    const resolved = dbPathInput === ':memory:' ? ':memory:' : expandHomePath(dbPathInput);
    if (resolved !== ':memory:') {
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
    }
    this.db = new DatabaseSync(resolved);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS machines (
        machine_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        voice_aliases_json TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        drivers_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'offline',
        last_seen_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS projects (
        project_id TEXT PRIMARY KEY,
        machine_id TEXT NOT NULL REFERENCES machines(machine_id),
        name TEXT NOT NULL,
        root_cwd TEXT NOT NULL,
        voice_aliases_json TEXT NOT NULL,
        default_agent TEXT NOT NULL,
        concurrency_policy TEXT NOT NULL DEFAULT 'auto-worktree'
      );

      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        parent_task_id TEXT REFERENCES tasks(task_id),
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        title TEXT NOT NULL,
        prompt TEXT,
        shared_contract_md TEXT,
        assigned_agent TEXT,
        mode TEXT NOT NULL,
        source_channel TEXT NOT NULL,
        requested_voice_callback INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        final_summary_md TEXT,
        voice_brief TEXT,
        diff_stat_json TEXT,
        feishu_card_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_sessions (
        session_ref_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(task_id),
        agent_kind TEXT NOT NULL,
        native_session_id TEXT NOT NULL,
        worktree_cwd TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS milestones (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL REFERENCES tasks(task_id),
        phase TEXT NOT NULL,
        summary_text TEXT NOT NULL,
        checklist_json TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS interactions (
        interaction_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(task_id),
        session_ref_id TEXT NOT NULL REFERENCES agent_sessions(session_ref_id),
        kind TEXT NOT NULL,
        risk_level TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        decision_json TEXT,
        resolved_by TEXT,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS pairing_codes (
        code TEXT PRIMARY KEY,
        machine_hint TEXT,
        expires_at INTEGER NOT NULL,
        used INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS hub_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS web_sessions (
        token_hash TEXT PRIMARY KEY,
        label TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS email_otp_codes (
        otp_id TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        code_hash TEXT NOT NULL,
        request_ip TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        used INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_email_otp_lookup ON email_otp_codes(email, created_at DESC);

      CREATE TABLE IF NOT EXISTS security_audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        category TEXT NOT NULL,
        action TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'info',
        actor TEXT NOT NULL,
        ip_address TEXT,
        target TEXT,
        summary TEXT NOT NULL,
        detail_json TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_security_audit_created ON security_audit_logs(id DESC);

      CREATE TABLE IF NOT EXISTS conversations (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        source_channel TEXT NOT NULL DEFAULT 'web',
        source_device_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_conversations_updated ON conversations(updated_at DESC);

      CREATE TABLE IF NOT EXISTS thread_messages (
        message_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content_md TEXT NOT NULL,
        source_channel TEXT,
        source_device_id TEXT,
        meta_json TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_thread_messages_thread ON thread_messages(thread_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS attachments (
        attachment_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL DEFAULT 'image',
        mime_type TEXT NOT NULL,
        file_name TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        width INTEGER,
        height INTEGER,
        storage_path TEXT NOT NULL,
        source_channel TEXT,
        source_device_id TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_attachments_created ON attachments(created_at DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS context_fts USING fts5(
        doc_id UNINDEXED,
        scope UNINDEXED,
        title,
        body
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_status_updated ON tasks(status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id);
      CREATE INDEX IF NOT EXISTS idx_interactions_status ON interactions(status, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_milestones_task ON milestones(task_id, id ASC);

      CREATE TABLE IF NOT EXISTS notifications (
        notification_id TEXT PRIMARY KEY,
        rule_id TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'personal',
        source TEXT NOT NULL,
        priority TEXT NOT NULL,
        event_type TEXT NOT NULL,
        dedupe_key TEXT NOT NULL,
        title TEXT NOT NULL,
        conclusion TEXT NOT NULL,
        body_md TEXT NOT NULL,
        status_items_json TEXT,
        action_url TEXT,
        action_label TEXT,
        target_thread_id TEXT,
        target_task_id TEXT,
        target_interaction_id TEXT,
        delivered_channels_json TEXT NOT NULL DEFAULT '[]',
        delivery_state TEXT NOT NULL DEFAULT 'delivered',
        deferred_until INTEGER,
        status TEXT NOT NULL DEFAULT 'unread',
        feedback TEXT,
        merged_count INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        read_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_notifications_status_created ON notifications(status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_notifications_dedupe_created ON notifications(dedupe_key, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_notifications_deferred ON notifications(delivery_state, deferred_until);

      CREATE TABLE IF NOT EXISTS notification_alert_states (
        dedupe_key TEXT PRIMARY KEY,
        rule_id TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'personal',
        priority TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 0,
        last_notified_at INTEGER NOT NULL DEFAULT 0,
        last_notification_id TEXT,
        suppressed_count INTEGER NOT NULL DEFAULT 0,
        last_summary TEXT,
        acknowledged_at INTEGER,
        ack_notify_count INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
    `);

    this.ensureColumn('notification_alert_states', 'acknowledged_at', 'INTEGER');
    this.ensureColumn('notification_alert_states', 'ack_notify_count', 'INTEGER NOT NULL DEFAULT 0');

    this.ensureColumn('machines', 'custom_name', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('machines', 'data_compliance', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('machines', 'compliance_locked', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('machines', 'manager_agent', "TEXT NOT NULL DEFAULT 'auto'");
    this.ensureColumn('machines', 'node_version', 'TEXT');
    this.ensureColumn('tasks', 'source_device_id', 'TEXT');
    this.ensureColumn('tasks', 'origin_conversation_id', 'TEXT');
    this.ensureColumn('tasks', 'collaborative', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('thread_messages', 'source_channel', 'TEXT');
    this.ensureColumn('thread_messages', 'source_device_id', 'TEXT');
    this.ensureColumn('web_sessions', 'session_id', 'TEXT');
    this.ensureColumn('web_sessions', 'email', 'TEXT');
    this.ensureColumn('web_sessions', 'ip_address', 'TEXT');
    this.ensureColumn('web_sessions', 'user_agent', 'TEXT');
    this.ensureColumn('web_sessions', 'last_seen_at', 'INTEGER');
    this.db.exec(`
      UPDATE web_sessions
      SET session_id = 'sess_' || substr(token_hash, 1, 12),
          last_seen_at = COALESCE(last_seen_at, created_at)
      WHERE session_id IS NULL;
    `);

    // Normalize any historical >8-char conversation titles
    const oldConvs = this.db
      .prepare('SELECT conversation_id, title FROM conversations')
      .all() as Array<{ conversation_id: string; title: string }>;
    const fixStmt = this.db.prepare('UPDATE conversations SET title = ? WHERE conversation_id = ?');
    for (const c of oldConvs) {
      if (Array.from(c.title).length > 8) {
        fixStmt.run(compactShortConvTitle(c.title), c.conversation_id);
      }
    }

    // Normalize any historical >10-char task titles (preserving full instruction in tasks.prompt)
    const oldTasks = this.db
      .prepare('SELECT task_id, title, prompt, origin_conversation_id FROM tasks')
      .all() as Array<{
      task_id: string;
      title: string;
      prompt: string | null;
      origin_conversation_id: string | null;
    }>;
    const fixTaskTitleStmt = this.db.prepare('UPDATE tasks SET title = ? WHERE task_id = ?');
    for (const t of oldTasks) {
      if (Array.from(t.title).length > 10) {
        fixTaskTitleStmt.run(compactShortTaskTitle(t.prompt || t.title), t.task_id);
      }
    }

    // Backfill origin_conversation_id from conversation thread_messages task_link metadata
    const unlinkedTasks = oldTasks.filter((t) => !t.origin_conversation_id);
    if (unlinkedTasks.length > 0) {
      const linkMsgs = this.db
        .prepare(
          `SELECT thread_id, meta_json FROM thread_messages
           WHERE thread_id LIKE 'conv_%' AND meta_json LIKE '%"taskId"%'`,
        )
        .all() as Array<{ thread_id: string; meta_json: string }>;
      const setOriginStmt = this.db.prepare(
        'UPDATE tasks SET origin_conversation_id = ? WHERE task_id = ? AND origin_conversation_id IS NULL',
      );
      for (const row of linkMsgs) {
        try {
          const meta = JSON.parse(row.meta_json) as { taskId?: string };
          if (meta.taskId) {
            setOriginStmt.run(row.thread_id, meta.taskId);
          }
        } catch {
          // ignore malformed meta_json
        }
      }
    }
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  close(): void {
    this.db.close();
  }

  // ==========================================================================
  // Persistent Settings, Web Auth Sessions & FTS5 Context Index
  // ==========================================================================

  getSetting<T>(key: string): T | null {
    const row = this.db
      .prepare('SELECT value_json FROM hub_settings WHERE key = ?')
      .get(key) as { value_json: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return null;
    }
  }

  setSetting(key: string, value: unknown): void {
    this.db
      .prepare(
        `INSERT INTO hub_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), Date.now());
  }

  createWebSession(
    input:
      | string
      | {
          label?: string;
          email?: string | null;
          ipAddress?: string | null;
          userAgent?: string | null;
          ttlMs?: number;
        } = 'web',
    ttlMsArg: number = 7 * 24 * 3600 * 1000,
  ): { sessionId: string; token: string; expiresAt: number } {
    const opts = typeof input === 'string' ? { label: input, ttlMs: ttlMsArg } : input;
    const ttlMs = opts.ttlMs ?? ttlMsArg;
    const token = `dva_sess_${crypto.randomBytes(32).toString('hex')}`;
    const tokHash = hashToken(token);
    const sessionId = `sess_${tokHash.slice(0, 12)}`;
    const now = Date.now();
    const expiresAt = now + ttlMs;
    this.db
      .prepare(
        `INSERT INTO web_sessions (
           token_hash, session_id, email, label, ip_address, user_agent, created_at, last_seen_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        tokHash,
        sessionId,
        opts.email ?? null,
        opts.label || 'web',
        opts.ipAddress ?? null,
        opts.userAgent ?? null,
        now,
        now,
        expiresAt,
      );
    return { sessionId, token, expiresAt };
  }

  verifyWebSession(token: string): boolean {
    if (!token) return false;
    const tokHash = hashToken(token);
    const now = Date.now();
    const row = this.db
      .prepare('SELECT expires_at, last_seen_at FROM web_sessions WHERE token_hash = ?')
      .get(tokHash) as { expires_at: number; last_seen_at: number | null } | undefined;
    if (!row || row.expires_at <= now) return false;
    if (!row.last_seen_at || now - row.last_seen_at > 60_000) {
      this.db
        .prepare('UPDATE web_sessions SET last_seen_at = ? WHERE token_hash = ?')
        .run(now, tokHash);
    }
    return true;
  }

  getWebSessionByToken(token: string): WebSessionInfo | null {
    if (!token) return null;
    const tokHash = hashToken(token);
    const now = Date.now();
    const row = this.db
      .prepare('SELECT * FROM web_sessions WHERE token_hash = ? AND expires_at > ?')
      .get(tokHash, now) as Record<string, unknown> | undefined;
    return row ? this.mapWebSession(row, tokHash) : null;
  }

  listActiveWebSessions(currentToken?: string): WebSessionInfo[] {
    const now = Date.now();
    this.db.prepare('DELETE FROM web_sessions WHERE expires_at <= ?').run(now);
    const currentHash = currentToken ? hashToken(currentToken) : '';
    const rows = this.db
      .prepare('SELECT * FROM web_sessions WHERE expires_at > ? ORDER BY last_seen_at DESC, created_at DESC')
      .all(now) as Record<string, unknown>[];
    return rows.map((r) => this.mapWebSession(r, currentHash));
  }

  revokeWebSession(token: string): void {
    if (!token) return;
    this.db.prepare('DELETE FROM web_sessions WHERE token_hash = ?').run(hashToken(token));
  }

  revokeWebSessionById(sessionId: string): boolean {
    if (!sessionId) return false;
    const res = this.db.prepare('DELETE FROM web_sessions WHERE session_id = ?').run(sessionId);
    return Number(res.changes) > 0;
  }

  checkEmailOtpCooldown(
    email: string,
    ipAddress: string | null,
    cooldownMs: number = 45_000,
  ): { allowed: boolean; retryAfterSec: number } {
    const now = Date.now();
    const normEmail = email.trim().toLowerCase();
    const latest = this.db
      .prepare('SELECT created_at FROM email_otp_codes WHERE email = ? ORDER BY created_at DESC LIMIT 1')
      .get(normEmail) as { created_at: number } | undefined;
    if (latest && now - latest.created_at < cooldownMs) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((cooldownMs - (now - latest.created_at)) / 1000)),
      };
    }

    if (ipAddress) {
      const windowStart = now - 15 * 60 * 1000;
      const ipCountRow = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM email_otp_codes WHERE request_ip = ? AND created_at >= ?')
        .get(ipAddress, windowStart) as { cnt: number };
      if (Number(ipCountRow.cnt) >= 15) {
        return { allowed: false, retryAfterSec: 60 };
      }
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  createEmailOtp(
    email: string,
    code: string,
    requestIp: string | null,
    ttlMs: number = 5 * 60 * 1000,
  ): { otpId: string; expiresAt: number } {
    const now = Date.now();
    const normEmail = email.trim().toLowerCase();
    const otpId = `otp_${crypto.randomUUID().slice(0, 12)}`;
    const expiresAt = now + ttlMs;
    const codeHash = hashToken(`${normEmail}:${code.trim()}`);

    // Invalidate prior unused OTPs for this email so only the newest code is valid
    this.db
      .prepare('UPDATE email_otp_codes SET used = 1 WHERE email = ? AND used = 0')
      .run(normEmail);

    this.db
      .prepare(
        `INSERT INTO email_otp_codes (otp_id, email, code_hash, request_ip, attempts, used, expires_at, created_at)
         VALUES (?, ?, ?, ?, 0, 0, ?, ?)`,
      )
      .run(otpId, normEmail, codeHash, requestIp, expiresAt, now);

    return { otpId, expiresAt };
  }

  verifyAndConsumeEmailOtp(
    email: string,
    code: string,
  ): { ok: boolean; reason?: 'expired_or_missing' | 'too_many_attempts' | 'invalid_code' } {
    const now = Date.now();
    const normEmail = email.trim().toLowerCase();
    const row = this.db
      .prepare(
        `SELECT otp_id, code_hash, attempts, expires_at
         FROM email_otp_codes
         WHERE email = ? AND used = 0
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(normEmail) as
      | { otp_id: string; code_hash: string; attempts: number; expires_at: number }
      | undefined;

    if (!row || row.expires_at <= now) {
      return { ok: false, reason: 'expired_or_missing' };
    }
    if (row.attempts >= 5) {
      this.db.prepare('UPDATE email_otp_codes SET used = 1 WHERE otp_id = ?').run(row.otp_id);
      return { ok: false, reason: 'too_many_attempts' };
    }

    const candidateHash = hashToken(`${normEmail}:${code.trim()}`);
    const expectedBuf = Buffer.from(row.code_hash, 'utf8');
    const actualBuf = Buffer.from(candidateHash, 'utf8');
    const matched =
      expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf);

    if (!matched) {
      const nextAttempts = row.attempts + 1;
      this.db
        .prepare('UPDATE email_otp_codes SET attempts = ?, used = ? WHERE otp_id = ?')
        .run(nextAttempts, nextAttempts >= 5 ? 1 : 0, row.otp_id);
      return {
        ok: false,
        reason: nextAttempts >= 5 ? 'too_many_attempts' : 'invalid_code',
      };
    }

    this.db.prepare('UPDATE email_otp_codes SET used = 1 WHERE otp_id = ?').run(row.otp_id);
    return { ok: true };
  }

  addAuditLog(input: {
    category: AuditCategory;
    action: string;
    severity?: AuditSeverity;
    actor: string;
    ipAddress?: string | null;
    target?: string | null;
    summary: string;
    detail?: Record<string, unknown> | null;
  }): SecurityAuditRecord {
    const now = Date.now();
    const res = this.db
      .prepare(
        `INSERT INTO security_audit_logs (
           category, action, severity, actor, ip_address, target, summary, detail_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.category,
        input.action,
        input.severity ?? 'info',
        input.actor || 'system',
        input.ipAddress ?? null,
        input.target ?? null,
        input.summary,
        input.detail ? JSON.stringify(input.detail) : null,
        now,
      );
    const id = Number(res.lastInsertRowid);
    const row = this.db
      .prepare('SELECT * FROM security_audit_logs WHERE id = ?')
      .get(id) as Record<string, unknown>;
    return this.mapAuditLog(row);
  }

  listAuditLogs(opts: { limit?: number; category?: string } = {}): SecurityAuditRecord[] {
    const limit = Math.max(1, Math.min(200, opts.limit ?? 80));
    const cat = opts.category?.trim();
    const rows = (
      cat && cat !== 'all'
        ? this.db
            .prepare(
              'SELECT * FROM security_audit_logs WHERE category = ? ORDER BY id DESC LIMIT ?',
            )
            .all(cat, limit)
        : this.db
            .prepare('SELECT * FROM security_audit_logs ORDER BY id DESC LIMIT ?')
            .all(limit)
    ) as Record<string, unknown>[];
    return rows.map((r) => this.mapAuditLog(r));
  }

  getAuditStatsSince(sinceMs: number): {
    totalEvents: number;
    taskEvents: number;
    clientActions: number;
    alertsCount: number;
    loginsCount: number;
  } {
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total_events,
           SUM(CASE WHEN action = 'task.dispatched' THEN 1 ELSE 0 END) AS task_events,
           SUM(CASE WHEN category IN ('command', 'file') THEN 1 ELSE 0 END) AS client_actions,
           SUM(CASE WHEN severity IN ('warn', 'critical') THEN 1 ELSE 0 END) AS alerts_count,
           SUM(CASE WHEN action IN ('auth.login_ok', 'auth.bootstrap_login') THEN 1 ELSE 0 END) AS logins_count
         FROM security_audit_logs
         WHERE created_at >= ?`,
      )
      .get(sinceMs) as Record<string, unknown>;
    return {
      totalEvents: Number(row?.total_events ?? 0),
      taskEvents: Number(row?.task_events ?? 0),
      clientActions: Number(row?.client_actions ?? 0),
      alertsCount: Number(row?.alerts_count ?? 0),
      loginsCount: Number(row?.logins_count ?? 0),
    };
  }

  upsertConversation(input: {
    conversationId: string;
    title?: string;
    sourceChannel?: ChannelKind;
    sourceDeviceId?: string | null;
  }): ConversationRecord {
    const now = Date.now();
    const existing = this.getConversation(input.conversationId);
    if (existing) {
      this.db
        .prepare(
          `UPDATE conversations
           SET updated_at = ?,
               source_channel = COALESCE(?, source_channel),
               source_device_id = COALESCE(?, source_device_id)
           WHERE conversation_id = ?`,
        )
        .run(
          now,
          input.sourceChannel ?? null,
          input.sourceDeviceId ?? null,
          input.conversationId,
        );
      return this.getConversation(input.conversationId)!;
    }

    const cleanTitle = compactShortConvTitle(input.title || '新对话');
    this.db
      .prepare(
        `INSERT INTO conversations (conversation_id, title, source_channel, source_device_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.conversationId,
        cleanTitle,
        input.sourceChannel ?? 'web',
        input.sourceDeviceId ?? null,
        now,
        now,
      );
    return this.getConversation(input.conversationId)!;
  }

  renameConversationTitle(conversationId: string, rawTitle: string): ConversationRecord | null {
    const existing = this.getConversation(conversationId);
    if (!existing) return null;
    const shortTitle = compactShortConvTitle(rawTitle);
    if (!shortTitle) return existing;
    this.db
      .prepare('UPDATE conversations SET title = ? WHERE conversation_id = ?')
      .run(shortTitle, conversationId);
    return this.getConversation(conversationId);
  }

  getConversation(conversationId: string): ConversationRecord | null {
    const row = this.db
      .prepare('SELECT * FROM conversations WHERE conversation_id = ?')
      .get(conversationId) as Record<string, unknown> | undefined;
    return row ? this.mapConversation(row) : null;
  }

  listConversations(limit: number = 60): ConversationRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM conversations ORDER BY updated_at DESC LIMIT ?')
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapConversation(r));
  }

  listTasksForConversation(conversationId: string): TaskRecord[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM tasks WHERE origin_conversation_id = ? ORDER BY created_at ASC, rowid ASC',
      )
      .all(conversationId) as Record<string, unknown>[];
    return rows.map((r) => this.mapTask(r));
  }

  deleteConversation(conversationId: string): boolean {
    const linkedRoots = this.listTasksForConversation(conversationId).filter(
      (t) => !t.parentTaskId,
    );
    for (const t of linkedRoots) {
      this.deleteTask(t.taskId);
    }
    this.db.prepare('DELETE FROM thread_messages WHERE thread_id = ?').run(conversationId);
    const res = this.db
      .prepare('DELETE FROM conversations WHERE conversation_id = ?')
      .run(conversationId);
    return Number(res.changes) > 0 || linkedRoots.length > 0;
  }

  finishAuthCard(threadId: string, id: string, status: string) {
    this.db.prepare(`UPDATE thread_messages SET meta_json = json_set(meta_json, '$.authStatus', ?)
      WHERE thread_id = ? AND json_extract(meta_json, '$.authId') = ?`).run(status, threadId, id);
  }

  addThreadMessage(input: {
    threadId: string;
    role: 'user' | 'assistant' | 'system';
    contentMd: string;
    sourceChannel?: ChannelKind | null;
    sourceDeviceId?: string | null;
    meta?: Record<string, unknown> | null;
  }): ThreadMessageRecord {
    const messageId = `msg_${crypto.randomUUID().slice(0, 12)}`;
    const createdAt = Date.now();
    this.db
      .prepare(
        `INSERT INTO thread_messages (
           message_id, thread_id, role, content_md, source_channel, source_device_id, meta_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        messageId,
        input.threadId,
        input.role,
        input.contentMd,
        input.sourceChannel ?? null,
        input.sourceDeviceId ?? null,
        input.meta ? JSON.stringify(input.meta) : null,
        createdAt,
      );
    return {
      messageId,
      threadId: input.threadId,
      role: input.role,
      contentMd: input.contentMd,
      sourceChannel: input.sourceChannel ?? null,
      sourceDeviceId: input.sourceDeviceId ?? null,
      meta: input.meta ?? null,
      createdAt,
    };
  }

  listThreadMessages(threadId: string, limit: number = 120): ThreadMessageRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT *, rowid AS rid FROM thread_messages
           WHERE thread_id = ?
           ORDER BY created_at DESC, rid DESC
           LIMIT ?
         ) ORDER BY created_at ASC, rid ASC`,
      )
      .all(threadId, limit) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      messageId: String(r.message_id),
      threadId: String(r.thread_id),
      role: String(r.role) as 'user' | 'assistant' | 'system',
      contentMd: String(r.content_md),
      sourceChannel: r.source_channel ? (String(r.source_channel) as ChannelKind) : null,
      sourceDeviceId: r.source_device_id ? String(r.source_device_id) : null,
      meta: r.meta_json ? (JSON.parse(String(r.meta_json)) as Record<string, unknown>) : null,
      createdAt: Number(r.created_at),
    }));
  }

  clearThreadMessages(threadId: string): void {
    this.db.prepare('DELETE FROM thread_messages WHERE thread_id = ?').run(threadId);
  }

  upsertContextFtsDocument(docId: string, scope: string, title: string, body: string): void {
    this.db.prepare('DELETE FROM context_fts WHERE doc_id = ?').run(docId);
    this.db
      .prepare('INSERT INTO context_fts (doc_id, scope, title, body) VALUES (?, ?, ?, ?)')
      .run(docId, scope, title, body);
  }

  searchContextFts(
    query: string,
    limit: number = 10,
  ): Array<{ docId: string; scope: string; title: string; snippet: string }> {
    const safeLike = `%${query}%`;
    const rows = this.db
      .prepare(
        `SELECT doc_id, scope, title, substr(body, 1, 260) AS snippet
         FROM context_fts
         WHERE body LIKE ? OR title LIKE ?
         LIMIT ?`,
      )
      .all(safeLike, safeLike, limit) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      docId: String(r.doc_id),
      scope: String(r.scope),
      title: String(r.title),
      snippet: String(r.snippet),
    }));
  }

  // ==========================================================================
  // Pairing & Machines
  // ==========================================================================

  createPairingCode(ttlMs: number = 5 * 60 * 1000, machineHint?: string): { code: string; expiresAt: number } {
    const code = String(crypto.randomInt(100000, 1000000));
    const expiresAt = Date.now() + ttlMs;
    this.db
      .prepare('INSERT OR REPLACE INTO pairing_codes (code, machine_hint, expires_at, used) VALUES (?, ?, ?, 0)')
      .run(code, machineHint ?? null, expiresAt);
    return { code, expiresAt };
  }

  consumePairingCodeAndIssueToken(
    code: string,
    machineId: string,
    displayName: string,
    voiceAliases: string[] = [],
  ): { token: string; machine: MachineRecord } | null {
    const row = this.db
      .prepare('SELECT code, expires_at, used FROM pairing_codes WHERE code = ?')
      .get(code) as { code: string; expires_at: number; used: number } | undefined;
    if (!row || row.used !== 0 || row.expires_at < Date.now()) {
      return null;
    }

    this.db.prepare('UPDATE pairing_codes SET used = 1 WHERE code = ?').run(code);
    const token = `dva_node_${crypto.randomBytes(32).toString('hex')}`;
    const tokenHash = hashToken(token);
    const now = Date.now();

    const existing = this.getMachine(machineId);
    if (existing) {
      this.db
        .prepare(
          `UPDATE machines
           SET display_name = CASE WHEN custom_name = 1 THEN display_name ELSE ? END,
               voice_aliases_json = ?, token_hash = ?, last_seen_at = ?
           WHERE machine_id = ?`,
        )
        .run(
          displayName,
          JSON.stringify(voiceAliases.length ? voiceAliases : existing.voiceAliases),
          tokenHash,
          now,
          machineId,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO machines (machine_id, display_name, voice_aliases_json, token_hash, drivers_json, status, last_seen_at)
           VALUES (?, ?, ?, ?, '[]', 'offline', ?)`,
        )
        .run(machineId, displayName, JSON.stringify(voiceAliases), tokenHash, now);
    }

    return { token, machine: this.getMachine(machineId)! };
  }

  registerMachineWithPresetToken(input: {
    machineId: string;
    displayName: string;
    token: string;
    voiceAliases?: string[];
    drivers?: DriverCapabilityDescriptor[];
  }): MachineRecord {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO machines (machine_id, display_name, voice_aliases_json, token_hash, drivers_json, status, last_seen_at)
         VALUES (?, ?, ?, ?, ?, 'offline', ?)
         ON CONFLICT(machine_id) DO UPDATE SET
           display_name = excluded.display_name,
           voice_aliases_json = excluded.voice_aliases_json,
           token_hash = excluded.token_hash,
           drivers_json = excluded.drivers_json,
           last_seen_at = excluded.last_seen_at`,
      )
      .run(
        input.machineId,
        input.displayName,
        JSON.stringify(input.voiceAliases ?? []),
        hashToken(input.token),
        JSON.stringify(input.drivers ?? []),
        now,
      );
    return this.getMachine(input.machineId)!;
  }

  verifyMachineToken(machineId: string, token: string): boolean {
    const row = this.db
      .prepare('SELECT token_hash FROM machines WHERE machine_id = ?')
      .get(machineId) as { token_hash: string } | undefined;
    if (!row) return false;
    const expected = Buffer.from(row.token_hash, 'hex');
    const actual = Buffer.from(hashToken(token), 'hex');
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  }

  upsertMachineOnline(input: {
    machineId: string;
    displayName: string;
    voiceAliases: string[];
    drivers: DriverCapabilityDescriptor[];
    dataCompliance?: boolean;
    complianceLocked?: boolean;
    managerAgent?: string;
    nodeVersion?: string;
  }): MachineRecord {
    const now = Date.now();
    const existing = this.getMachine(input.machineId);
    const mergedAliases = existing
      ? Array.from(new Set([...existing.voiceAliases, ...input.voiceAliases]))
      : input.voiceAliases;
    const locked = Boolean(input.complianceLocked);
    const nextCompliance = locked
      ? true
      : existing
        ? Boolean(existing.dataCompliance)
        : Boolean(input.dataCompliance);
    const nextManager =
      existing?.managerAgent && existing.managerAgent.trim()
        ? existing.managerAgent
        : (input.managerAgent || 'auto').trim() || 'auto';

    this.db
      .prepare(
        `UPDATE machines
         SET display_name = CASE WHEN custom_name = 1 THEN display_name ELSE ? END,
             voice_aliases_json = ?, drivers_json = ?, status = 'online', last_seen_at = ?,
             data_compliance = ?, compliance_locked = ?, manager_agent = ?, node_version = ?
         WHERE machine_id = ?`,
      )
      .run(
        input.displayName,
        JSON.stringify(mergedAliases),
        JSON.stringify(input.drivers),
        now,
        nextCompliance ? 1 : 0,
        locked ? 1 : 0,
        nextManager,
        input.nodeVersion ?? null,
        input.machineId,
      );
    if (nextCompliance) {
      this.purgeMachineRawPayloads(input.machineId);
    }
    return this.getMachine(input.machineId)!;
  }

  updateMachineSettings(
    machineId: string,
    patch: {
      displayName?: string;
      dataCompliance?: boolean;
      managerAgent?: string;
    },
  ): MachineRecord | null {
    const existing = this.getMachine(machineId);
    if (!existing) return null;

    if (typeof patch.displayName === 'string' && patch.displayName.trim()) {
      const clean = patch.displayName.trim();
      const aliases = Array.from(new Set([clean, ...existing.voiceAliases]));
      this.db
        .prepare(
          `UPDATE machines
           SET display_name = ?, custom_name = 1, voice_aliases_json = ?
           WHERE machine_id = ?`,
        )
        .run(clean, JSON.stringify(aliases), machineId);
    }

    if (typeof patch.dataCompliance === 'boolean') {
      const effectiveCompliance = existing.complianceLocked ? true : patch.dataCompliance;
      this.db
        .prepare('UPDATE machines SET data_compliance = ? WHERE machine_id = ?')
        .run(effectiveCompliance ? 1 : 0, machineId);
      if (effectiveCompliance) {
        this.purgeMachineRawPayloads(machineId);
      }
    }

    if (typeof patch.managerAgent === 'string' && patch.managerAgent.trim()) {
      this.db
        .prepare('UPDATE machines SET manager_agent = ? WHERE machine_id = ?')
        .run(patch.managerAgent.trim(), machineId);
    }

    return this.getMachine(machineId);
  }

  purgeMachineRawPayloads(machineId: string): void {
    const taskRows = this.db
      .prepare(
        `SELECT t.task_id, t.diff_stat_json
         FROM tasks t
         JOIN projects p ON p.project_id = t.project_id
         WHERE p.machine_id = ? AND t.diff_stat_json IS NOT NULL`,
      )
      .all(machineId) as Array<{ task_id: string; diff_stat_json: string }>;

    const updateTaskDiff = this.db.prepare(
      'UPDATE tasks SET diff_stat_json = ? WHERE task_id = ?',
    );
    for (const row of taskRows) {
      try {
        const parsed = JSON.parse(row.diff_stat_json) as DiffStatSummary;
        const stripped = stripDiffStatPayloads(parsed);
        updateTaskDiff.run(stripped ? JSON.stringify(stripped) : null, row.task_id);
      } catch {
        // ignore malformed json
      }
    }

    const hitlRows = this.db
      .prepare(
        `SELECT i.interaction_id, i.payload_json
         FROM interactions i
         JOIN tasks t ON t.task_id = i.task_id
         JOIN projects p ON p.project_id = t.project_id
         WHERE p.machine_id = ?`,
      )
      .all(machineId) as Array<{ interaction_id: string; payload_json: string }>;

    const updateHitl = this.db.prepare(
      'UPDATE interactions SET payload_json = ? WHERE interaction_id = ?',
    );
    for (const row of hitlRows) {
      try {
        const parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
        const sanitized = sanitizeInteractionPayloadForCompliance(parsed);
        updateHitl.run(JSON.stringify(sanitized), row.interaction_id);
      } catch {
        // ignore
      }
    }
  }

  renameMachine(machineId: string, displayName: string): MachineRecord | null {
    return this.updateMachineSettings(machineId, { displayName });
  }

  setMachineStatus(machineId: string, status: MachineStatus): MachineRecord | null {
    this.db
      .prepare('UPDATE machines SET status = ?, last_seen_at = ? WHERE machine_id = ?')
      .run(status, Date.now(), machineId);
    return this.getMachine(machineId);
  }

  touchMachineHeartbeat(machineId: string): void {
    this.db
      .prepare('UPDATE machines SET last_seen_at = ? WHERE machine_id = ?')
      .run(Date.now(), machineId);
  }

  getMachine(machineId: string): MachineRecord | null {
    const row = this.db
      .prepare('SELECT * FROM machines WHERE machine_id = ?')
      .get(machineId) as Record<string, unknown> | undefined;
    return row ? this.mapMachine(row) : null;
  }

  listMachines(): MachineRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM machines ORDER BY status DESC, machine_id ASC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapMachine(r));
  }

  // ==========================================================================
  // Projects
  // ==========================================================================

  upsertProject(project: ProjectRecord): ProjectRecord {
    this.db
      .prepare(
        `INSERT INTO projects (project_id, machine_id, name, root_cwd, voice_aliases_json, default_agent, concurrency_policy)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           machine_id = excluded.machine_id,
           name = excluded.name,
           root_cwd = excluded.root_cwd,
           voice_aliases_json = excluded.voice_aliases_json,
           default_agent = excluded.default_agent,
           concurrency_policy = excluded.concurrency_policy`,
      )
      .run(
        project.projectId,
        project.machineId,
        project.name,
        project.rootCwd,
        JSON.stringify(project.voiceAliases),
        project.defaultAgent,
        project.concurrencyPolicy,
      );
    return this.getProject(project.projectId)!;
  }

  getProject(projectId: string): ProjectRecord | null {
    const row = this.db
      .prepare('SELECT * FROM projects WHERE project_id = ?')
      .get(projectId) as Record<string, unknown> | undefined;
    return row ? this.mapProject(row) : null;
  }

  listProjects(machineId?: string): ProjectRecord[] {
    const rows = (
      machineId
        ? this.db.prepare('SELECT * FROM projects WHERE machine_id = ? ORDER BY project_id ASC').all(machineId)
        : this.db.prepare('SELECT * FROM projects ORDER BY project_id ASC').all()
    ) as Record<string, unknown>[];
    return rows.map((r) => this.mapProject(r));
  }

  // ==========================================================================
  // Tasks
  // ==========================================================================

  createTask(input: {
    taskId?: string;
    parentTaskId?: string | null;
    originConversationId?: string | null;
    projectId: string;
    title: string;
    prompt?: string;
    sharedContractMd?: string | null;
    assignedAgent?: AgentKind | null;
    mode: TaskMode;
    collaborative?: boolean;
    sourceChannel: ChannelKind;
    sourceDeviceId?: string | null;
    requestedVoiceCallback?: boolean;
    status: TaskStatus;
    feishuCardId?: string | null;
  }): TaskRecord {
    const taskId = input.taskId ?? `task_${crypto.randomUUID().slice(0, 12)}`;
    const shortTitle = compactShortTaskTitle(input.title || input.prompt || '新任务');
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO tasks (
           task_id, parent_task_id, origin_conversation_id, project_id, title, prompt, shared_contract_md, assigned_agent,
           mode, collaborative, source_channel, source_device_id, requested_voice_callback, status, final_summary_md, voice_brief,
           diff_stat_json, feishu_card_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)`,
      )
      .run(
        taskId,
        input.parentTaskId ?? null,
        input.originConversationId ?? null,
        input.projectId,
        shortTitle,
        input.prompt ?? null,
        input.sharedContractMd ?? null,
        input.assignedAgent ?? null,
        input.mode,
        input.collaborative ? 1 : 0,
        input.sourceChannel,
        input.sourceDeviceId ?? null,
        input.requestedVoiceCallback ? 1 : 0,
        input.status,
        input.feishuCardId ?? null,
        now,
        now,
      );
    return this.getTask(taskId)!;
  }

  updateTask(
    taskId: string,
    patch: Partial<{
      assignedAgent: AgentKind;
      prompt: string | null;
      status: TaskStatus;
      finalSummaryMd: string | null;
      voiceBrief: string | null;
      diffStat: DiffStatSummary | null;
      feishuCardId: string | null;
      sharedContractMd: string | null;
      requestedVoiceCallback: boolean;
    }>,
  ): TaskRecord | null {
    const current = this.getTask(taskId);
    if (!current) return null;

    const prompt = (patch.prompt !== undefined ? patch.prompt : current.prompt) ?? null;
    const status = patch.status ?? current.status;
    const finalSummaryMd = patch.finalSummaryMd !== undefined ? patch.finalSummaryMd : current.finalSummaryMd;
    const voiceBrief = patch.voiceBrief !== undefined ? patch.voiceBrief : current.voiceBrief;
    const diffStat = patch.diffStat !== undefined ? patch.diffStat : current.diffStat;
    const feishuCardId = patch.feishuCardId !== undefined ? patch.feishuCardId : current.feishuCardId;
    const sharedContractMd =
      patch.sharedContractMd !== undefined ? patch.sharedContractMd : current.sharedContractMd ?? null;
    const requestedVoiceCallback =
      patch.requestedVoiceCallback !== undefined ? patch.requestedVoiceCallback : current.requestedVoiceCallback;

    this.db
      .prepare(
        `UPDATE tasks
         SET assigned_agent = ?, prompt = ?, status = ?, final_summary_md = ?, voice_brief = ?, diff_stat_json = ?,
             feishu_card_id = ?, shared_contract_md = ?, requested_voice_callback = ?, updated_at = ?
         WHERE task_id = ?`,
      )
      .run(
        patch.assignedAgent ?? current.assignedAgent ?? null,
        prompt,
        status,
        finalSummaryMd,
        voiceBrief,
        diffStat ? JSON.stringify(diffStat) : null,
        feishuCardId,
        sharedContractMd,
        requestedVoiceCallback ? 1 : 0,
        Date.now(),
        taskId,
      );
    return this.getTask(taskId);
  }

  getTask(taskId: string): TaskRecord | null {
    const row = this.db
      .prepare('SELECT * FROM tasks WHERE task_id = ?')
      .get(taskId) as Record<string, unknown> | undefined;
    return row ? this.mapTask(row) : null;
  }

  listTasks(limit: number = 50): TaskRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM tasks ORDER BY updated_at DESC, rowid DESC LIMIT ?')
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapTask(r));
  }

  deleteTask(taskId: string): boolean {
    const children = this.listChildTasks(taskId);
    for (const child of children) {
      this.deleteTask(child.taskId);
    }
    this.db.prepare('DELETE FROM interactions WHERE task_id = ?').run(taskId);
    this.db.prepare('DELETE FROM milestones WHERE task_id = ?').run(taskId);
    this.db.prepare('DELETE FROM agent_sessions WHERE task_id = ?').run(taskId);
    this.db.prepare('DELETE FROM thread_messages WHERE thread_id = ?').run(taskId);
    const res = this.db.prepare('DELETE FROM tasks WHERE task_id = ?').run(taskId);
    return Number(res.changes) > 0;
  }

  listChildTasks(parentTaskId: string): TaskRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM tasks WHERE parent_task_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(parentTaskId) as Record<string, unknown>[];
    return rows.map((r) => this.mapTask(r));
  }

  listQueuedOfflineTasksForMachine(machineId: string): TaskRecord[] {
    const rows = this.db
      .prepare(
        `SELECT t.* FROM tasks t
         JOIN projects p ON p.project_id = t.project_id
         WHERE p.machine_id = ? AND t.status = 'queued_offline' AND t.mode != 'dag_root'
         ORDER BY t.created_at ASC, t.rowid ASC`,
      )
      .all(machineId) as Record<string, unknown>[];
    return rows.map((r) => this.mapTask(r));
  }

  listRunningTasksForMachine(machineId: string): TaskRecord[] {
    const rows = this.db
      .prepare(
        `SELECT t.* FROM tasks t
         JOIN projects p ON p.project_id = t.project_id
         WHERE p.machine_id = ? AND t.status IN ('running', 'waiting_hitl') AND t.mode != 'dag_root'
         ORDER BY t.created_at ASC, t.rowid ASC`,
      )
      .all(machineId) as Record<string, unknown>[];
    return rows.map((r) => this.mapTask(r));
  }

  // ==========================================================================
  // Agent Sessions
  // ==========================================================================

  upsertSession(input: {
    sessionRefId: string;
    taskId: string;
    agentKind: AgentKind;
    nativeSessionId: string;
    worktreeCwd: string;
    status: AgentSessionStatus;
  }): AgentSessionRecord {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO agent_sessions (session_ref_id, task_id, agent_kind, native_session_id, worktree_cwd, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_ref_id) DO UPDATE SET
           native_session_id = excluded.native_session_id,
           worktree_cwd = excluded.worktree_cwd,
           status = excluded.status`,
      )
      .run(
        input.sessionRefId,
        input.taskId,
        input.agentKind,
        input.nativeSessionId,
        input.worktreeCwd,
        input.status,
        now,
      );
    return this.getSession(input.sessionRefId)!;
  }

  updateSessionStatus(
    sessionRefId: string,
    status: AgentSessionStatus,
    nativeSessionId?: string,
    worktreeCwd?: string,
  ): AgentSessionRecord | null {
    const cleanNative =
      nativeSessionId && !nativeSessionId.startsWith('native_') ? nativeSessionId : null;
    this.db
      .prepare(
        `UPDATE agent_sessions
         SET status = ?,
             native_session_id = COALESCE(?, native_session_id),
             worktree_cwd = COALESCE(?, worktree_cwd)
         WHERE session_ref_id = ?`,
      )
      .run(status, cleanNative, worktreeCwd ?? null, sessionRefId);
    return this.getSession(sessionRefId);
  }

  getSession(sessionRefId: string): AgentSessionRecord | null {
    const row = this.db
      .prepare('SELECT * FROM agent_sessions WHERE session_ref_id = ?')
      .get(sessionRefId) as Record<string, unknown> | undefined;
    return row ? this.mapSession(row) : null;
  }

  getLatestSessionForTask(taskId: string): AgentSessionRecord | null {
    const row = this.db
      .prepare('SELECT * FROM agent_sessions WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
      .get(taskId) as Record<string, unknown> | undefined;
    return row ? this.mapSession(row) : null;
  }

  listSessionsForTask(taskId: string): AgentSessionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM agent_sessions WHERE task_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(taskId) as Record<string, unknown>[];
    return rows.map((r) => this.mapSession(r));
  }

  // ==========================================================================
  // Milestones
  // ==========================================================================

  addMilestone(input: {
    taskId: string;
    phase: MilestonePhase;
    summaryText: string;
    checklist?: ChecklistItem[] | null;
    createdAt?: number;
  }): MilestoneRecord {
    const createdAt = input.createdAt ?? Date.now();
    const res = this.db
      .prepare(
        `INSERT INTO milestones (task_id, phase, summary_text, checklist_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        input.taskId,
        input.phase,
        input.summaryText,
        input.checklist ? JSON.stringify(input.checklist) : null,
        createdAt,
      );
    const id = Number(res.lastInsertRowid);
    return {
      id,
      taskId: input.taskId,
      phase: input.phase,
      summaryText: input.summaryText,
      checklist: input.checklist ?? null,
      createdAt,
    };
  }

  listMilestones(taskId: string): MilestoneRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM milestones WHERE task_id = ? ORDER BY id ASC')
      .all(taskId) as Record<string, unknown>[];
    return rows.map((r) => this.mapMilestone(r));
  }

  // ==========================================================================
  // Interactions (Channel-Agnostic HITL with First-Responder Optimistic Lock)
  // ==========================================================================

  createInteraction(input: {
    interactionId?: string;
    taskId: string;
    sessionRefId: string;
    kind: InteractionKind;
    riskLevel: RiskLevel;
    payload: Record<string, unknown>;
    status?: InteractionStatus;
  }): InteractionRecord {
    const interactionId = input.interactionId ?? `hitl_${crypto.randomUUID().slice(0, 12)}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO interactions (
           interaction_id, task_id, session_ref_id, kind, risk_level, payload_json,
           status, decision_json, resolved_by, created_at, resolved_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL)`,
      )
      .run(
        interactionId,
        input.taskId,
        input.sessionRefId,
        input.kind,
        input.riskLevel,
        JSON.stringify(input.payload),
        input.status ?? 'pending',
        now,
      );
    return this.getInteraction(interactionId)!;
  }

  /**
   * First-Responder optimistic lock:
   * Only succeeds if current status is 'pending' or 'parked_safety'.
   */
  resolveInteractionOptimistic(
    interactionId: string,
    decision: InteractionDecision,
    resolvedBy: InteractionResolvedBy,
  ): { wonLock: boolean; record: InteractionRecord | null } {
    const now = Date.now();
    const res = this.db
      .prepare(
        `UPDATE interactions
         SET status = 'resolved', decision_json = ?, resolved_by = ?, resolved_at = ?
         WHERE interaction_id = ? AND status IN ('pending', 'parked_safety')`,
      )
      .run(JSON.stringify(decision), resolvedBy, now, interactionId);
    return {
      wonLock: Number(res.changes) === 1,
      record: this.getInteraction(interactionId),
    };
  }

  parkExpiredInteractions(maxAgeMs: number = 2 * 60 * 60 * 1000): InteractionRecord[] {
    const cutoff = Date.now() - maxAgeMs;
    const rows = this.db
      .prepare(`SELECT * FROM interactions WHERE status = 'pending' AND created_at <= ?`)
      .all(cutoff) as Record<string, unknown>[];
    if (rows.length === 0) return [];

    const stmt = this.db.prepare(
      `UPDATE interactions SET status = 'parked_timeout', resolved_at = ? WHERE interaction_id = ? AND status = 'pending'`,
    );
    const now = Date.now();
    const parked: InteractionRecord[] = [];
    for (const row of rows) {
      const id = String(row.interaction_id);
      const changed = stmt.run(now, id);
      if (Number(changed.changes) === 1) {
        parked.push(this.getInteraction(id)!);
      }
    }
    return parked;
  }

  getInteraction(interactionId: string): InteractionRecord | null {
    const row = this.db
      .prepare('SELECT * FROM interactions WHERE interaction_id = ?')
      .get(interactionId) as Record<string, unknown> | undefined;
    return row ? this.mapInteraction(row) : null;
  }

  listPendingInteractions(taskId?: string): InteractionRecord[] {
    const rows = (
      taskId
        ? this.db
            .prepare(
              `SELECT * FROM interactions
               WHERE task_id = ? AND status IN ('pending', 'parked_safety')
               ORDER BY created_at ASC`,
            )
            .all(taskId)
        : this.db
            .prepare(
              `SELECT * FROM interactions
               WHERE status IN ('pending', 'parked_safety')
               ORDER BY created_at ASC`,
            )
            .all()
    ) as Record<string, unknown>[];
    return rows.map((r) => this.mapInteraction(r));
  }

  listInteractions(limit: number = 50): InteractionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM interactions ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapInteraction(r));
  }

  // ==========================================================================
  // Row Mappers
  // ==========================================================================

  private mapMachine(row: Record<string, unknown>): MachineRecord {
    const locked = Number(row.compliance_locked ?? 0) === 1;
    return {
      machineId: String(row.machine_id),
      displayName: String(row.display_name),
      voiceAliases: JSON.parse(String(row.voice_aliases_json || '[]')) as string[],
      drivers: JSON.parse(String(row.drivers_json || '[]')) as DriverCapabilityDescriptor[],
      status: String(row.status) as MachineStatus,
      lastSeenAt: Number(row.last_seen_at),
      dataCompliance: locked || Number(row.data_compliance ?? 0) === 1,
      complianceLocked: locked,
      managerAgent: row.manager_agent ? String(row.manager_agent) : 'auto',
      nodeVersion: row.node_version ? String(row.node_version) : undefined,
    };
  }

  private mapProject(row: Record<string, unknown>): ProjectRecord {
    return {
      projectId: String(row.project_id),
      machineId: String(row.machine_id),
      name: String(row.name),
      rootCwd: String(row.root_cwd),
      voiceAliases: JSON.parse(String(row.voice_aliases_json || '[]')) as string[],
      defaultAgent: String(row.default_agent),
      concurrencyPolicy: String(row.concurrency_policy) as ConcurrencyPolicy,
    };
  }

  private mapConversation(row: Record<string, unknown>): ConversationRecord {
    return {
      conversationId: String(row.conversation_id),
      title: String(row.title),
      sourceChannel: String(row.source_channel || 'web') as ChannelKind,
      sourceDeviceId: row.source_device_id ? String(row.source_device_id) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  private mapTask(row: Record<string, unknown>): TaskRecord {
    return {
      taskId: String(row.task_id),
      parentTaskId: row.parent_task_id ? String(row.parent_task_id) : null,
      originConversationId: row.origin_conversation_id ? String(row.origin_conversation_id) : null,
      projectId: String(row.project_id),
      title: String(row.title),
      prompt: row.prompt ? String(row.prompt) : undefined,
      sharedContractMd: row.shared_contract_md ? String(row.shared_contract_md) : null,
      assignedAgent: row.assigned_agent ? String(row.assigned_agent) : null,
      mode: String(row.mode) as TaskMode,
      collaborative: Number(row.collaborative ?? 0) === 1,
      sourceChannel: String(row.source_channel) as ChannelKind,
      sourceDeviceId: row.source_device_id ? String(row.source_device_id) : null,
      requestedVoiceCallback: Number(row.requested_voice_callback) === 1,
      status: String(row.status) as TaskStatus,
      finalSummaryMd: row.final_summary_md ? String(row.final_summary_md) : null,
      voiceBrief: row.voice_brief ? String(row.voice_brief) : null,
      diffStat: row.diff_stat_json ? (JSON.parse(String(row.diff_stat_json)) as DiffStatSummary) : null,
      feishuCardId: row.feishu_card_id ? String(row.feishu_card_id) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  private mapSession(row: Record<string, unknown>): AgentSessionRecord {
    return {
      sessionRefId: String(row.session_ref_id),
      taskId: String(row.task_id),
      agentKind: String(row.agent_kind),
      nativeSessionId: String(row.native_session_id),
      worktreeCwd: String(row.worktree_cwd),
      status: String(row.status) as AgentSessionStatus,
      createdAt: Number(row.created_at),
    };
  }

  private mapMilestone(row: Record<string, unknown>): MilestoneRecord {
    return {
      id: Number(row.id),
      taskId: String(row.task_id),
      phase: String(row.phase) as MilestonePhase,
      summaryText: String(row.summary_text),
      checklist: row.checklist_json ? (JSON.parse(String(row.checklist_json)) as ChecklistItem[]) : null,
      createdAt: Number(row.created_at),
    };
  }

  private mapInteraction(row: Record<string, unknown>): InteractionRecord {
    return {
      interactionId: String(row.interaction_id),
      taskId: String(row.task_id),
      sessionRefId: String(row.session_ref_id),
      kind: String(row.kind) as InteractionKind,
      riskLevel: String(row.risk_level) as RiskLevel,
      payload: JSON.parse(String(row.payload_json || '{}')) as Record<string, unknown>,
      status: String(row.status) as InteractionStatus,
      decision: row.decision_json ? (JSON.parse(String(row.decision_json)) as InteractionDecision) : null,
      resolvedBy: row.resolved_by ? (String(row.resolved_by) as InteractionResolvedBy) : null,
      createdAt: Number(row.created_at),
      resolvedAt: row.resolved_at ? Number(row.resolved_at) : null,
    };
  }

  private mapWebSession(row: Record<string, unknown>, currentTokenHash: string): WebSessionInfo {
    const tokHash = String(row.token_hash);
    return {
      sessionId: String(row.session_id || `sess_${tokHash.slice(0, 12)}`),
      email: row.email ? String(row.email) : null,
      label: String(row.label || 'web'),
      ipAddress: row.ip_address ? String(row.ip_address) : null,
      userAgent: row.user_agent ? String(row.user_agent) : null,
      createdAt: Number(row.created_at),
      lastSeenAt: Number(row.last_seen_at || row.created_at),
      expiresAt: Number(row.expires_at),
      isCurrent: Boolean(currentTokenHash && tokHash === currentTokenHash),
    };
  }

  private mapAuditLog(row: Record<string, unknown>): SecurityAuditRecord {
    return {
      id: Number(row.id),
      category: String(row.category) as AuditCategory,
      action: String(row.action),
      severity: String(row.severity || 'info') as AuditSeverity,
      actor: String(row.actor || 'system'),
      ipAddress: row.ip_address ? String(row.ip_address) : null,
      target: row.target ? String(row.target) : null,
      summary: String(row.summary),
      detail: row.detail_json ? (JSON.parse(String(row.detail_json)) as Record<string, unknown>) : null,
      createdAt: Number(row.created_at),
    };
  }

  // ==========================================================================
  // Attachments (Web / H5 / iOS Image Uploads)
  // ==========================================================================

  createAttachment(input: {
    attachmentId: string;
    kind?: 'image';
    mimeType: string;
    fileName: string;
    sizeBytes: number;
    width?: number | null;
    height?: number | null;
    storagePath: string;
    sourceChannel?: ChannelKind | null;
    sourceDeviceId?: string | null;
  }): MessageAttachment & { storagePath: string } {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO attachments
          (attachment_id, kind, mime_type, file_name, size_bytes, width, height, storage_path, source_channel, source_device_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.attachmentId,
        input.kind ?? 'image',
        input.mimeType,
        input.fileName,
        input.sizeBytes,
        input.width ?? null,
        input.height ?? null,
        input.storagePath,
        input.sourceChannel ?? null,
        input.sourceDeviceId ?? null,
        now,
      );
    return {
      attachmentId: input.attachmentId,
      kind: input.kind ?? 'image',
      mimeType: input.mimeType,
      fileName: input.fileName,
      sizeBytes: input.sizeBytes,
      width: input.width ?? null,
      height: input.height ?? null,
      url: `/api/v1/attachments/${encodeURIComponent(input.attachmentId)}`,
      createdAt: now,
      storagePath: input.storagePath,
    };
  }

  getAttachment(attachmentId: string): (MessageAttachment & { storagePath: string }) | null {
    const row = this.db
      .prepare('SELECT * FROM attachments WHERE attachment_id = ?')
      .get(attachmentId) as Record<string, unknown> | undefined;
    return row ? this.mapAttachment(row) : null;
  }

  getAttachmentsByIds(ids: string[]): Array<MessageAttachment & { storagePath: string }> {
    const cleanIds = Array.from(new Set(ids.map((s) => s.trim()).filter(Boolean)));
    if (cleanIds.length === 0) return [];
    const results: Array<MessageAttachment & { storagePath: string }> = [];
    for (const id of cleanIds) {
      const rec = this.getAttachment(id);
      if (rec) results.push(rec);
    }
    return results;
  }

  private mapAttachment(row: Record<string, unknown>): MessageAttachment & { storagePath: string } {
    const attachmentId = String(row.attachment_id);
    return {
      attachmentId,
      kind: 'image',
      mimeType: String(row.mime_type || 'image/png'),
      fileName: String(row.file_name || 'image.png'),
      sizeBytes: Number(row.size_bytes || 0),
      width: row.width !== null && row.width !== undefined ? Number(row.width) : null,
      height: row.height !== null && row.height !== undefined ? Number(row.height) : null,
      url: `/api/v1/attachments/${encodeURIComponent(attachmentId)}`,
      createdAt: Number(row.created_at || Date.now()),
      storagePath: String(row.storage_path || ''),
    };
  }

  // ==========================================================================
  // Proactive Notifications & Alert State Machine Persistence
  // ==========================================================================

  createNotification(input: {
    notificationId?: string;
    ruleId: string;
    scope: NotificationScope;
    source: WatchRuleSource;
    priority: NotificationPriority;
    eventType: NotificationEventType;
    dedupeKey: string;
    title: string;
    conclusion: string;
    bodyMd: string;
    statusItems?: NotificationStatusItem[];
    actionUrl?: string | null;
    actionLabel?: string | null;
    targetThreadId?: string | null;
    targetTaskId?: string | null;
    targetInteractionId?: string | null;
    deliveredChannels?: NotificationChannelKind[];
    deliveryState?: NotificationDeliveryState;
    deferredUntil?: number | null;
    status?: NotificationStatus;
    createdAt?: number;
  }): NotificationRecord {
    const now = input.createdAt ?? Date.now();
    const notificationId = input.notificationId || `notif_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
    this.db
      .prepare(
        `INSERT INTO notifications (
           notification_id, rule_id, scope, source, priority, event_type, dedupe_key,
           title, conclusion, body_md, status_items_json, action_url, action_label,
           target_thread_id, target_task_id, target_interaction_id,
           delivered_channels_json, delivery_state, deferred_until, status,
           feedback, merged_count, created_at, updated_at, read_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, ?, NULL)`,
      )
      .run(
        notificationId,
        input.ruleId,
        input.scope,
        input.source,
        input.priority,
        input.eventType,
        input.dedupeKey,
        input.title,
        input.conclusion,
        input.bodyMd,
        JSON.stringify(input.statusItems ?? []),
        input.actionUrl ?? null,
        input.actionLabel ?? null,
        input.targetThreadId ?? null,
        input.targetTaskId ?? null,
        input.targetInteractionId ?? null,
        JSON.stringify(input.deliveredChannels ?? []),
        input.deliveryState ?? 'delivered',
        input.deferredUntil ?? null,
        input.status ?? 'unread',
        now,
        now,
      );
    return this.getNotification(notificationId)!;
  }

  getNotification(notificationId: string): NotificationRecord | null {
    const row = this.db
      .prepare('SELECT * FROM notifications WHERE notification_id = ?')
      .get(notificationId) as Record<string, unknown> | undefined;
    return row ? this.mapNotification(row) : null;
  }

  listNotifications(opts: {
    status?: 'all' | NotificationStatus;
    priority?: 'all' | NotificationPriority;
    scope?: 'all' | NotificationScope;
    sinceMs?: number;
    limit?: number;
  } = {}): NotificationRecord[] {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (opts.status && opts.status !== 'all') {
      where.push('status = ?');
      args.push(opts.status);
    }
    if (opts.priority && opts.priority !== 'all') {
      where.push('priority = ?');
      args.push(opts.priority);
    }
    if (opts.scope && opts.scope !== 'all') {
      where.push('scope = ?');
      args.push(opts.scope);
    }
    if (typeof opts.sinceMs === 'number' && Number.isFinite(opts.sinceMs)) {
      where.push('created_at >= ?');
      args.push(opts.sinceMs);
    }
    const limit = Math.max(1, Math.min(200, opts.limit ?? 60));
    args.push(limit);
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM notifications ${clause} ORDER BY updated_at DESC, created_at DESC LIMIT ?`)
      .all(...args) as Record<string, unknown>[];
    return rows.map((r) => this.mapNotification(r));
  }

  getUnreadNotificationCounts(scope?: NotificationScope): {
    unreadCount: number;
    p0UnreadCount: number;
  } {
    const row = (
      scope
        ? this.db
            .prepare(
              `SELECT
                 COUNT(*) AS total,
                 SUM(CASE WHEN priority = 'P0' THEN 1 ELSE 0 END) AS p0
               FROM notifications
               WHERE status = 'unread' AND scope = ?`,
            )
            .get(scope)
        : this.db
            .prepare(
              `SELECT
                 COUNT(*) AS total,
                 SUM(CASE WHEN priority = 'P0' THEN 1 ELSE 0 END) AS p0
               FROM notifications
               WHERE status = 'unread'`,
            )
            .get()
    ) as { total?: number; p0?: number } | undefined;
    return {
      unreadCount: Number(row?.total ?? 0),
      p0UnreadCount: Number(row?.p0 ?? 0),
    };
  }

  findRecentNotificationByDedupeKey(dedupeKey: string, sinceMs: number): NotificationRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM notifications
         WHERE dedupe_key = ? AND created_at >= ?
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(dedupeKey, sinceMs) as Record<string, unknown> | undefined;
    return row ? this.mapNotification(row) : null;
  }

  findLatestNotificationByDedupeKey(dedupeKey: string): NotificationRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM notifications
         WHERE dedupe_key = ?
         ORDER BY created_at DESC, updated_at DESC LIMIT 1`,
      )
      .get(dedupeKey) as Record<string, unknown> | undefined;
    return row ? this.mapNotification(row) : null;
  }

  updateNotification(
    notificationId: string,
    patch: {
      title?: string;
      conclusion?: string;
      bodyMd?: string;
      statusItems?: NotificationStatusItem[];
      deliveredChannels?: NotificationChannelKind[];
      deliveryState?: NotificationDeliveryState;
      deferredUntil?: number | null;
      status?: NotificationStatus;
      feedback?: NotificationFeedbackKind | null;
      mergedCount?: number;
      readAt?: number | null;
      updatedAt?: number;
    },
  ): NotificationRecord | null {
    const existing = this.getNotification(notificationId);
    if (!existing) return null;
    const now = patch.updatedAt ?? Date.now();
    this.db
      .prepare(
        `UPDATE notifications
         SET title = ?,
             conclusion = ?,
             body_md = ?,
             status_items_json = ?,
             delivered_channels_json = ?,
             delivery_state = ?,
             deferred_until = ?,
             status = ?,
             feedback = ?,
             merged_count = ?,
             read_at = ?,
             updated_at = ?
         WHERE notification_id = ?`,
      )
      .run(
        patch.title ?? existing.title,
        patch.conclusion ?? existing.conclusion,
        patch.bodyMd ?? existing.bodyMd,
        JSON.stringify(patch.statusItems ?? existing.statusItems),
        JSON.stringify(patch.deliveredChannels ?? existing.deliveredChannels),
        patch.deliveryState ?? existing.deliveryState,
        patch.deferredUntil !== undefined ? patch.deferredUntil : existing.deferredUntil,
        patch.status ?? existing.status,
        patch.feedback !== undefined ? patch.feedback : existing.feedback,
        patch.mergedCount ?? existing.mergedCount,
        patch.readAt !== undefined ? patch.readAt : existing.readAt,
        now,
        notificationId,
      );
    return this.getNotification(notificationId);
  }

  markNotificationRead(notificationId: string, nowMs?: number): NotificationRecord | null {
    const existing = this.getNotification(notificationId);
    if (!existing) return null;
    const now = nowMs ?? Date.now();
    if (existing.status !== 'read') {
      this.db
        .prepare('UPDATE notifications SET status = ?, read_at = ? WHERE notification_id = ?')
        .run('read', now, notificationId);
    }
    const ackAt = existing.readAt ?? now;
    this.db
      .prepare(
        `UPDATE notification_alert_states
         SET acknowledged_at = CASE
           WHEN acknowledged_at IS NULL OR acknowledged_at < ? THEN ?
           ELSE acknowledged_at
         END,
         updated_at = ?
         WHERE dedupe_key = ? AND active = 1`,
      )
      .run(ackAt, ackAt, now, existing.dedupeKey);
    return this.getNotification(notificationId);
  }

  markAllNotificationsRead(scope?: NotificationScope, nowMs?: number): number {
    const now = nowMs ?? Date.now();
    if (scope) {
      this.db
        .prepare(
          `UPDATE notification_alert_states
           SET acknowledged_at = CASE
             WHEN acknowledged_at IS NULL OR acknowledged_at < ? THEN ?
             ELSE acknowledged_at
           END,
           updated_at = ?
           WHERE active = 1
             AND dedupe_key IN (
               SELECT DISTINCT dedupe_key FROM notifications
               WHERE status = 'unread' AND scope = ?
             )`,
        )
        .run(now, now, now, scope);
    } else {
      this.db
        .prepare(
          `UPDATE notification_alert_states
           SET acknowledged_at = CASE
             WHEN acknowledged_at IS NULL OR acknowledged_at < ? THEN ?
             ELSE acknowledged_at
           END,
           updated_at = ?
           WHERE active = 1
             AND dedupe_key IN (
               SELECT DISTINCT dedupe_key FROM notifications
               WHERE status = 'unread'
             )`,
        )
        .run(now, now, now);
    }
    const res = scope
      ? this.db
          .prepare('UPDATE notifications SET status = ?, read_at = ? WHERE status = ? AND scope = ?')
          .run('read', now, 'unread', scope)
      : this.db
          .prepare('UPDATE notifications SET status = ?, read_at = ? WHERE status = ?')
          .run('read', now, 'unread');
    return Number(res.changes);
  }

  listDueDeferredNotifications(nowMs: number): NotificationRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM notifications
         WHERE delivery_state = 'deferred_quiet' AND deferred_until IS NOT NULL AND deferred_until <= ?
         ORDER BY created_at ASC`,
      )
      .all(nowMs) as Record<string, unknown>[];
    return rows.map((r) => this.mapNotification(r));
  }

  getNotificationAlertState(dedupeKey: string): NotificationAlertStateRecord | null {
    const row = this.db
      .prepare('SELECT * FROM notification_alert_states WHERE dedupe_key = ?')
      .get(dedupeKey) as Record<string, unknown> | undefined;
    return row ? this.mapNotificationAlertState(row) : null;
  }

  upsertNotificationAlertState(state: {
    dedupeKey: string;
    ruleId: string;
    scope: NotificationScope;
    priority: NotificationPriority;
    active: boolean;
    lastNotifiedAt: number;
    lastNotificationId: string | null;
    suppressedCount: number;
    lastSummary: string | null;
    acknowledgedAt?: number | null;
    ackNotifyCount?: number;
    updatedAt?: number;
  }): NotificationAlertStateRecord {
    const now = state.updatedAt ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO notification_alert_states (
           dedupe_key, rule_id, scope, priority, active,
           last_notified_at, last_notification_id, suppressed_count, last_summary,
           acknowledged_at, ack_notify_count, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(dedupe_key) DO UPDATE SET
           rule_id = excluded.rule_id,
           scope = excluded.scope,
           priority = excluded.priority,
           active = excluded.active,
           last_notified_at = excluded.last_notified_at,
           last_notification_id = excluded.last_notification_id,
           suppressed_count = excluded.suppressed_count,
           last_summary = excluded.last_summary,
           acknowledged_at = excluded.acknowledged_at,
           ack_notify_count = excluded.ack_notify_count,
           updated_at = excluded.updated_at`,
      )
      .run(
        state.dedupeKey,
        state.ruleId,
        state.scope,
        state.priority,
        state.active ? 1 : 0,
        state.lastNotifiedAt,
        state.lastNotificationId,
        state.suppressedCount,
        state.lastSummary,
        state.acknowledgedAt !== undefined ? state.acknowledgedAt : null,
        Math.max(0, Math.round(state.ackNotifyCount ?? 0)),
        now,
      );
    return this.getNotificationAlertState(state.dedupeKey)!;
  }

  private mapNotification(row: Record<string, unknown>): NotificationRecord {
    let statusItems: NotificationStatusItem[] = [];
    let deliveredChannels: NotificationChannelKind[] = [];
    try {
      const parsed = JSON.parse(String(row.status_items_json || '[]'));
      if (Array.isArray(parsed)) statusItems = parsed as NotificationStatusItem[];
    } catch {
      statusItems = [];
    }
    try {
      const parsed = JSON.parse(String(row.delivered_channels_json || '[]'));
      if (Array.isArray(parsed)) deliveredChannels = parsed as NotificationChannelKind[];
    } catch {
      deliveredChannels = [];
    }
    return {
      notificationId: String(row.notification_id),
      ruleId: String(row.rule_id),
      scope: (row.scope === 'work' ? 'work' : 'personal') as NotificationScope,
      source: String(row.source || 'custom') as WatchRuleSource,
      priority: (row.priority === 'P0' || row.priority === 'P1' ? row.priority : 'P2') as NotificationPriority,
      eventType: String(row.event_type || 'alert') as NotificationEventType,
      dedupeKey: String(row.dedupe_key),
      title: String(row.title),
      conclusion: String(row.conclusion),
      bodyMd: String(row.body_md || ''),
      statusItems,
      actionUrl: row.action_url ? String(row.action_url) : null,
      actionLabel: row.action_label ? String(row.action_label) : null,
      targetThreadId: row.target_thread_id ? String(row.target_thread_id) : null,
      targetTaskId: row.target_task_id ? String(row.target_task_id) : null,
      targetInteractionId: row.target_interaction_id ? String(row.target_interaction_id) : null,
      deliveredChannels,
      deliveryState: String(row.delivery_state || 'delivered') as NotificationDeliveryState,
      deferredUntil: row.deferred_until !== null && row.deferred_until !== undefined ? Number(row.deferred_until) : null,
      status: String(row.status || 'unread') as NotificationStatus,
      feedback: row.feedback ? (String(row.feedback) as NotificationFeedbackKind) : null,
      mergedCount: Number(row.merged_count || 1),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      readAt: row.read_at !== null && row.read_at !== undefined ? Number(row.read_at) : null,
    };
  }

  private mapNotificationAlertState(row: Record<string, unknown>): NotificationAlertStateRecord {
    return {
      dedupeKey: String(row.dedupe_key),
      ruleId: String(row.rule_id),
      scope: (row.scope === 'work' ? 'work' : 'personal') as NotificationScope,
      priority: (row.priority === 'P0' || row.priority === 'P1' ? row.priority : 'P2') as NotificationPriority,
      active: Number(row.active) === 1,
      lastNotifiedAt: Number(row.last_notified_at || 0),
      lastNotificationId: row.last_notification_id ? String(row.last_notification_id) : null,
      suppressedCount: Number(row.suppressed_count || 0),
      lastSummary: row.last_summary ? String(row.last_summary) : null,
      acknowledgedAt:
        row.acknowledged_at !== null && row.acknowledged_at !== undefined
          ? Number(row.acknowledged_at)
          : null,
      ackNotifyCount: Number(row.ack_notify_count || 0),
      updatedAt: Number(row.updated_at || 0),
    };
  }
}
