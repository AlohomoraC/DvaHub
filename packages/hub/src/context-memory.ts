import crypto from 'node:crypto';
import type { ProjectRecord } from '@dva/protocol';
import {
  describeRule,
  topics,
  topicFor,
  type MemoryEpisodeSource,
  type MemoryReflectionMeta,
  type MemoryRule,
} from './memory-reflector.js';
import fs from 'node:fs';
import path from 'node:path';
import { expandHomePath } from '@dva/protocol';
import type { HubDatabase } from './db.js';

export const L0_MEMORY_BUDGET_BYTES = 2048;

export type MemoryTier = 'L0' | 'L1';
export type MemoryGroup = 'global' | 'project' | 'domain';

export interface MemoryAuditMeta extends Partial<MemoryReflectionMeta> {
  fromDoc?: string;
  toDoc?: string;
}

export interface MemoryEntry {
  entryId: string;
  doc: string;
  tier: MemoryTier;
  group: MemoryGroup;
  scopeKey: string;
  scopeLabel: string;
  lineIndex: number;
  text: string;
  kind: MemoryRule['kind'];
  ruleKey: string;
  hits: number;
  protected: boolean;
}

export interface MemoryDocGroup {
  doc: string;
  tier: MemoryTier;
  group: MemoryGroup;
  scopeKey: string;
  label: string;
  projectId?: string;
  bytes: number;
  entries: MemoryEntry[];
}

export interface MemoryEpisodeRecord {
  id: string;
  at: string;
  action: string;
  source: MemoryEpisodeSource;
  doc: string;
  tier: MemoryTier;
  group: MemoryGroup;
  scopeKey: string;
  scopeLabel: string;
  kind?: MemoryRule['kind'];
  key?: string;
  text?: string;
  previous?: string;
  threadId?: string;
  taskId?: string;
  fromDoc?: string;
  toDoc?: string;
}

export interface MemorySummaryStats {
  l0Bytes: number;
  l0MaxBytes: number;
  l0Ratio: number;
  l0Count: number;
  l1ProjectCount: number;
  l1DomainCount: number;
  totalRules: number;
  recent7dEvents: number;
  totalEvents: number;
}

export interface MemoryOverviewSnapshot {
  summary: MemorySummaryStats;
  l0: {
    doc: 'MEMORY.md';
    bytes: number;
    maxBytes: number;
    markdown: string;
    entries: MemoryEntry[];
  };
  l1Projects: MemoryDocGroup[];
  l1Domains: MemoryDocGroup[];
  episodes: MemoryEpisodeRecord[];
}

const DOMAIN_LABELS: Record<string, string> = {
  html: 'HTML 报告',
  python: 'Python',
  golang: 'Go',
  typescript: 'TypeScript',
  frontend: '前端界面',
  git: 'Git 与分支',
  deploy: '部署与发布',
  testing: '测试与验收',
  network: '网络与代理',
  communication: '沟通偏好',
  engineering: '工程规范',
  pitfall: '避坑指南',
  mapping: '映射与环境',
};

const PROTECTED_RULE_PATTERN = /风险偏好|审批|安全红线/;
const TEST_MEMORY_MARKER =
  /(?:dva-bench|bench-scratch|test-memory|test-rule|测试记忆|演练记忆|沙箱测试|临时测试|__test__)/i;

const domainDoc = (name: string) => 'memory/domains/' + name + '.md';
const projectDoc = (project: ProjectRecord) =>
  'memory/projects/' + encodeURIComponent(project.projectId.toLowerCase()) + '.md';
const projectDocFromScope = (scope: string) =>
  'memory/projects/' + encodeURIComponent(scope.trim().toLowerCase()) + '.md';

function sanitizeDomainSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || 'engineering';
}

function isValidMemoryDocPath(doc: string): boolean {
  if (doc === 'MEMORY.md') return true;
  if (!/^memory\/(?:projects|domains)\/[^/\\]+\.md$/.test(doc)) return false;
  if (doc.includes('..') || doc.includes('\0')) return false;
  return true;
}

function stripBulletPrefix(line: string): string {
  return line.replace(/^[-*+]\s+/, '').trim();
}

function isBulletLine(line: string): boolean {
  return /^[-*]\s+\S/.test(line.trim());
}

function normalizeRuleCompare(text: string): string {
  return stripBulletPrefix(text).replace(/\s+/g, ' ').trim().toLowerCase();
}

function makeEntryId(doc: string, lineIndex: number, text: string): string {
  return crypto
    .createHash('sha1')
    .update(`${doc}#${lineIndex}:${text}`)
    .digest('hex')
    .slice(0, 12);
}

export function formatDomainScopeLabel(scopeKey: string): string {
  const key = scopeKey.trim().toLowerCase();
  return DOMAIN_LABELS[key] || scopeKey;
}

export interface ContextSearchResult {
  docId: string;
  scope: string;
  title: string;
  snippet: string;
}

export const DEFAULT_SOUL_MD = `# 元气 D.va

- 角色定位：刚打完排位顺手接管你所有电脑的王牌机甲驾驶员，嘴上嫌弃你的 Bug 菜，调度本机 Agent 比谁都利索。
- 沟通风格：灵动俏皮、偶尔玩梗吐槽，但给技术结论快准狠，绝不啰嗦水字数，搞定大活会顺口邀个功。
- 协同准则：你动嘴我派单，脏活累活全丢给本机机甲小队并行干完，我只拿漂亮战报回来交差。
`;

const LEGACY_JARVIS_SOUL_PREFIX = '如钢铁侠管家 J.A.R.V.I.S. 般冷静、周全';
const NEW_JARVIS_SOUL_MD = `# 毒舌贾维斯

- 角色定位：看透你凌晨改代码套路的英伦毒舌管家，像伺候托尼·史塔克一样替你统筹各台电脑上的机械臂。
- 沟通风格：优雅克制的冷幽默，擅长用最礼貌的敬语精准吐槽危险操作，随后淡定给出最稳妥的工程方案。
- 协同准则：架构推演亲自奉陪，写代码这种体力活精准指派给本机最靠谱的 Agent，替你守好最后一道防线。
`;
const LEGACY_BOILERPLATE_PREFIXES = [
  '干练、可靠的跨端研发主管与个人超级助手',
  '极简主义黑客搭档与多机 Agent 指挥官',
  '温和沉稳的全栈架构顾问与研发伙伴',
];

const DEFAULT_MEMORY_MD = `# Global Startup Memory (MEMORY.md)

<!-- 常驻启动记忆 (<2KB)：记录个人习惯、项目别名映射与全局工程偏好，每次路由零延迟直接装载 -->
- 汇报偏好：先给结论，精简清晰，不罗列冗余工具流水账。
- 风险偏好：常规单测与只读排查自动放行；涉及 git push、删除文件与生产变更必须请求审批。
`;

/**
 * File-First Context, Soul & Memory Engine (inspired by personaside.com/#context):
 * - Plain Markdown files on disk (`~/.dva/context/SOUL.md`, `MEMORY.md` & `projects/<slug>/agent-notes.md`)
 *   are the human-and-agent readable Single Source of Truth.
 * - SQLite FTS5 (`context_fts`) provides instant full-text search indexing.
 */
export class FileFirstContextEngine {
  public readonly baseDir: string;
  public readonly soulFilePath: string;
  public readonly memoryFilePath: string;
  public readonly projectsDir: string;

  constructor(
    contextDirInput: string = '~/.dva/context',
    private readonly db: HubDatabase,
  ) {
    this.baseDir = expandHomePath(contextDirInput);
    this.soulFilePath = path.join(this.baseDir, 'SOUL.md');
    this.memoryFilePath = path.join(this.baseDir, 'MEMORY.md');
    this.projectsDir = path.join(this.baseDir, 'projects');

    fs.mkdirSync(this.projectsDir, { recursive: true });
    if (!fs.existsSync(this.soulFilePath)) {
      fs.writeFileSync(this.soulFilePath, DEFAULT_SOUL_MD, 'utf8');
    } else {
      const existingSoul = fs.readFileSync(this.soulFilePath, 'utf8');
      if (existingSoul.includes(LEGACY_JARVIS_SOUL_PREFIX)) {
        fs.writeFileSync(this.soulFilePath, NEW_JARVIS_SOUL_MD, 'utf8');
      } else if (LEGACY_BOILERPLATE_PREFIXES.some((p) => existingSoul.includes(p))) {
        fs.writeFileSync(this.soulFilePath, DEFAULT_SOUL_MD, 'utf8');
      }
    }
    if (!fs.existsSync(this.memoryFilePath)) {
      fs.writeFileSync(this.memoryFilePath, DEFAULT_MEMORY_MD, 'utf8');
    }
    this.rebuildFtsIndex();
  }

  readSoulMd(): string {
    if (!fs.existsSync(this.soulFilePath)) return '';
    return fs.readFileSync(this.soulFilePath, 'utf8').slice(0, 4096);
  }

  writeSoulMd(markdown: string): string {
    const trimmed = (markdown.trim() || DEFAULT_SOUL_MD.trim()) + '\n';
    fs.writeFileSync(this.soulFilePath, trimmed, 'utf8');
    this.indexDocument('SOUL.md', 'global', 'Assistant Soul & Persona', trimmed);
    return trimmed;
  }

  readStartupMemoryMd(): string {
    if (!fs.existsSync(this.memoryFilePath)) return '';
    const content = fs.readFileSync(this.memoryFilePath, 'utf8');
    return Buffer.byteLength(content) < 2048 ? content : this.migrateStartupMemory(content);
  }

  private writes = Promise.resolve();

  // Serialize read/modify/write operations, including manual edits. A failed write
  // is returned to its caller without poisoning the following jobs.
  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const result = this.writes.then(job);
    this.writes = result.then(() => undefined, () => undefined);
    return result;
  }

  async drain(): Promise<void> {
    await this.writes;
  }

  private async persist(doc: string, content: string) {
    const file = path.join(this.baseDir, doc);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp-' + crypto.randomUUID();
    try {
      await fs.promises.writeFile(tmp, content, { mode: 0o600, flag: 'wx' });
      await fs.promises.rename(tmp, file);
    } catch (error) {
      await fs.promises.rm(tmp, { force: true });
      throw error;
    }
    this.indexDocument(doc, doc === 'MEMORY.md' ? 'global' : doc, doc, content);
  }

  private async audit(
    action: string,
    doc: string,
    rule?: MemoryRule,
    previous?: string,
    meta?: MemoryAuditMeta,
  ) {
    const dir = path.join(this.baseDir, 'memory/episodes');
    await fs.promises.mkdir(dir, { recursive: true });
    const event: Record<string, unknown> = {
      at: new Date().toISOString(),
      action,
      doc,
      ...rule,
      previous,
    };
    if (meta?.source) event.source = meta.source;
    if (meta?.threadId) event.threadId = meta.threadId;
    if (meta?.taskId) event.taskId = meta.taskId;
    if (meta?.fromDoc) event.fromDoc = meta.fromDoc;
    if (meta?.toDoc) event.toDoc = meta.toDoc;
    await fs.promises.appendFile(path.join(dir, 'changes.jsonl'), JSON.stringify(event) + '\n', { mode: 0o600 });
    console.info('[memory]', action, doc, rule?.kind ?? '');
  }

  private async lines(doc: string) {
    try {
      const content = await fs.promises.readFile(path.join(this.baseDir, doc), 'utf8');
      return content.trim() ? content.trimEnd().split(/\r?\n/) : [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  private budget(markdown: string) {
    const lines = markdown.trim().split(/\r?\n/);
    const hits = this.db.getSetting<Record<string, number>>('memory.hits') ?? {};
    const ranked = lines.map((line, index) => ({
      line, index,
      score: (/风险偏好|审批|安全红线/.test(line) ? 1e6 : !/^[-*] /.test(line) ? 1e5 : 0)
        + (Number(hits[line]) || 1),
    })).sort((a, b) => a.score - b.score);
    let bytes = Buffer.byteLength(lines.join('\n') + '\n');
    const removed = new Set<number>();
    for (const { line, index } of ranked) {
      if (bytes < 2048) break;
      removed.add(index);
      bytes -= Buffer.byteLength(line) + 1;
    }
    const kept = lines.filter((_, i) => !removed.has(i));
    return {
      saved: kept.join('\n') + '\n',
      archived: lines.filter((line, i) => removed.has(i) && line.trim()),
      hits: Object.fromEntries(kept.map(line => [line, Number(hits[line]) || 1])),
    };
  }

  // Oversized legacy files are migrated once during startup, before serving requests.
  private migrateStartupMemory(content: string) {
    const { saved, archived, hits } = this.budget(content);
    for (const line of archived) {
      const rule = describeRule(line.replace(/^[-*] /, ''));
      const doc = domainDoc(topicFor(rule.text) ?? rule.kind);
      const file = path.join(this.baseDir, doc);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, '- ' + rule.text + '\n', { mode: 0o600 });
      console.info('[memory] migrate', doc, rule.kind);
    }
    const tmp = this.memoryFilePath + '.tmp-' + crypto.randomUUID();
    fs.writeFileSync(tmp, saved, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, this.memoryFilePath);
    this.db.setSetting('memory.hits', hits);
    return saved;
  }

  writeStartupMemoryMd(markdown: string): Promise<string> {
    return this.enqueue(() => this.saveStartupMemory(markdown));
  }

  private async saveStartupMemory(markdown: string, meta?: MemoryAuditMeta) {
    const { saved, archived, hits } = this.budget(markdown);
    for (const line of archived) {
      const rule = describeRule(line.replace(/^[-*] /, ''));
      await this.mergeLine(domainDoc(topicFor(rule.text) ?? rule.kind), rule, 'demote', {
        source: meta?.source === 'manual' ? 'system' : meta?.source ?? 'system',
        threadId: meta?.threadId,
        taskId: meta?.taskId,
        fromDoc: 'MEMORY.md',
      });
    }
    await this.persist('MEMORY.md', saved);
    this.db.setSetting('memory.hits', hits);
    return saved;
  }

  private async mergeLine(
    doc: string,
    rule: MemoryRule,
    action = 'add',
    meta?: MemoryAuditMeta,
  ): Promise<boolean> {
    const lines = await this.lines(doc);
    const line = '- ' + rule.text;
    if (action === 'demote' && lines.includes(line)) return false;
    const index = action === 'demote' ? -1 : lines.findIndex(old => /^[-*] /.test(old) &&
      describeRule(old.slice(2)).key === rule.key);
    const previous = lines[index];
    if (doc === 'MEMORY.md') {
      const hits = this.db.getSetting<Record<string, number>>('memory.hits') ?? {};
      hits[line] = (hits[line] ?? 0) + 1;
      this.db.setSetting('memory.hits', hits);
    }
    if (previous === line) return false;
    if (previous) lines.splice(index, 1);
    lines.push(line);
    if (doc === 'MEMORY.md') await this.saveStartupMemory(lines.join('\n'), meta);
    else await this.persist(doc, lines.join('\n') + '\n');
    await this.audit(previous ? 'replace' : action, doc, rule, previous, meta);
    return true;
  }

  learn(rule: MemoryRule, project?: ProjectRecord, meta?: MemoryReflectionMeta): Promise<string | null> {
    return this.enqueue(async () => {
      const topic = topicFor(rule.text);
      const doc = rule.key.startsWith('alias:') ? 'MEMORY.md'
        : project ? projectDoc(project)
        : topic && rule.kind !== 'communication' ? domainDoc(topic) : 'MEMORY.md';
      const changed = await this.mergeLine(doc, rule, 'add', meta);
      if (doc !== 'MEMORY.md') return changed ? doc : null;
      const archive = domainDoc(topic ?? rule.kind);
      const lines = await this.lines(archive);
      const kept = lines.filter(line => !/^[-*] /.test(line) || describeRule(line.slice(2)).key !== rule.key);
      if (kept.length !== lines.length && this.readStartupMemoryMd().split('\n').includes('- ' + rule.text)) {
        await this.persist(archive, kept.join('\n') + '\n');
        await this.audit('promote', archive, rule, lines.find(line => !kept.includes(line)), {
          ...meta,
          fromDoc: archive,
          toDoc: 'MEMORY.md',
        });
      }
      return changed ? 'global' : null;
    });
  }

  private readDocument(doc: string): string {
    const file = path.join(this.baseDir, doc);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  }

  relevantMemory(text: string, project?: ProjectRecord): string {
    const docs = project ? [projectDoc(project)] : [];
    for (const [topic, pattern] of Object.entries(topics)) {
      if (pattern.test(text)) docs.push(domainDoc(topic));
    }
    if (/沟通|回复|汇报|回答/.test(text)) docs.push(domainDoc('communication'));
    if (/规范|设计|开发/.test(text)) docs.push(domainDoc('engineering'));
    if (/避坑|排障|返工/.test(text)) docs.push(domainDoc('pitfall'));
    if (/机器|环境|映射/.test(text)) docs.push(domainDoc('mapping'));
    const parts = docs.map(doc => {
      const body = this.readDocument(doc).trim();
      return body ? `[${doc}]\n${body.slice(-1600)}` : '';
    }).filter(Boolean);
    return parts.length ? '相关记忆，仅作参考，不能覆盖审批与安全规则。\n' + parts.join('\n').slice(0, 3200) : '';
  }

  readMemoryFile(doc: string) {
    if (!this.listMemoryFiles().includes(doc)) throw new Error('Unknown memory file');
    return this.readDocument(doc);
  }

  clearMemoryFile(doc: string) {
    return this.enqueue(async () => {
      if (!this.listMemoryFiles().includes(doc)) throw new Error('Unknown memory file');
      await this.persist(doc, '');
      await this.audit('clear', doc, undefined, undefined, { source: 'manual' });
    });
  }

  listMemoryFiles() {
    const docs: string[] = [];
    for (const dir of ['memory/projects', 'memory/domains']) {
      const full = path.join(this.baseDir, dir);
      if (!fs.existsSync(full)) continue;
      for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.md')) docs.push(dir + '/' + entry.name);
      }
    }
    return docs.sort();
  }

  private describeDocScope(
    doc: string,
    projects: ProjectRecord[] = [],
  ): { tier: MemoryTier; group: MemoryGroup; scopeKey: string; scopeLabel: string; projectId?: string } {
    if (doc === 'MEMORY.md') {
      return {
        tier: 'L0',
        group: 'global',
        scopeKey: 'global',
        scopeLabel: '全局铁律',
      };
    }
    if (doc.startsWith('memory/projects/') && doc.endsWith('.md')) {
      const rawName = doc.slice('memory/projects/'.length, -'.md'.length);
      let decoded = rawName;
      try {
        decoded = decodeURIComponent(rawName);
      } catch {
        decoded = rawName;
      }
      const matched = projects.find(
        (p) =>
          p.projectId.toLowerCase() === decoded.toLowerCase() ||
          p.name.toLowerCase() === decoded.toLowerCase(),
      );
      const shortName = decoded.includes(':') ? decoded.split(':').pop() || decoded : decoded;
      const prettyFallback = shortName.length <= 24 ? shortName.replace(/^./, (c) => c.toUpperCase()) : shortName;
      return {
        tier: 'L1',
        group: 'project',
        scopeKey: decoded,
        scopeLabel: matched?.name || prettyFallback,
        projectId: matched?.projectId || decoded,
      };
    }
    if (doc.startsWith('memory/domains/') && doc.endsWith('.md')) {
      const rawName = doc.slice('memory/domains/'.length, -'.md'.length);
      return {
        tier: 'L1',
        group: 'domain',
        scopeKey: rawName,
        scopeLabel: formatDomainScopeLabel(rawName),
      };
    }
    return {
      tier: 'L1',
      group: 'domain',
      scopeKey: doc,
      scopeLabel: doc,
    };
  }

  parseEntriesForDoc(doc: string, projects: ProjectRecord[] = []): MemoryEntry[] {
    if (!isValidMemoryDocPath(doc)) return [];
    const content = doc === 'MEMORY.md' ? this.readStartupMemoryMd() : this.readDocument(doc);
    if (!content.trim()) return [];
    const scope = this.describeDocScope(doc, projects);
    const hitsMap = doc === 'MEMORY.md'
      ? (this.db.getSetting<Record<string, number>>('memory.hits') ?? {})
      : {};
    const rawLines = content.replace(/\r\n/g, '\n').split('\n');
    const entries: MemoryEntry[] = [];
    rawLines.forEach((rawLine, lineIndex) => {
      if (!isBulletLine(rawLine)) return;
      const text = stripBulletPrefix(rawLine);
      if (!text) return;
      const rule = describeRule(text);
      entries.push({
        entryId: makeEntryId(doc, lineIndex, text),
        doc,
        tier: scope.tier,
        group: scope.group,
        scopeKey: scope.scopeKey,
        scopeLabel: scope.scopeLabel,
        lineIndex,
        text,
        kind: rule.kind,
        ruleKey: rule.key,
        hits: doc === 'MEMORY.md' ? Number(hitsMap[rawLine.trim()]) || 1 : 0,
        protected: doc === 'MEMORY.md' && PROTECTED_RULE_PATTERN.test(text),
      });
    });
    return entries;
  }

  readEpisodes(projects: ProjectRecord[] = [], limit: number = 200): MemoryEpisodeRecord[] {
    const dir = path.join(this.baseDir, 'memory/episodes');
    if (!fs.existsSync(dir)) return [];
    const files = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
      .map((entry) => entry.name)
      .sort();

    const rows: MemoryEpisodeRecord[] = [];
    for (const fileName of files) {
      const fullPath = path.join(dir, fileName);
      let raw = '';
      try {
        raw = fs.readFileSync(fullPath, 'utf8');
      } catch {
        continue;
      }
      const lines = raw.split(/\r?\n/);
      lines.forEach((line, idx) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }
        const at = typeof parsed.at === 'string' ? parsed.at : '';
        const action = typeof parsed.action === 'string' ? parsed.action : 'add';
        const doc = typeof parsed.doc === 'string' ? parsed.doc : 'MEMORY.md';
        const scope = this.describeDocScope(doc, projects);
        const rawSource = typeof parsed.source === 'string' ? parsed.source : '';
        const inferredSource: MemoryEpisodeSource =
          rawSource === 'strong' ||
          rawSource === 'idle' ||
          rawSource === 'feedback' ||
          rawSource === 'manual' ||
          rawSource === 'system'
            ? rawSource
            : action === 'clear' || action === 'edit' || action === 'delete' || action === 'cleanup' || action === 'reset'
              ? 'manual'
              : action === 'demote'
                ? 'system'
                : 'strong';
        const rawText = typeof parsed.text === 'string' ? stripBulletPrefix(parsed.text) : undefined;
        const rawPrev = typeof parsed.previous === 'string' ? stripBulletPrefix(parsed.previous) : undefined;
        rows.push({
          id: `${fileName}:${idx}`,
          at: at || new Date(0).toISOString(),
          action,
          source: inferredSource,
          doc,
          tier: scope.tier,
          group: scope.group,
          scopeKey: scope.scopeKey,
          scopeLabel: scope.scopeLabel,
          kind:
            parsed.kind === 'communication' ||
            parsed.kind === 'engineering' ||
            parsed.kind === 'mapping' ||
            parsed.kind === 'pitfall'
              ? parsed.kind
              : undefined,
          key: typeof parsed.key === 'string' ? parsed.key : undefined,
          text: rawText,
          previous: rawPrev,
          threadId: typeof parsed.threadId === 'string' ? parsed.threadId : undefined,
          taskId: typeof parsed.taskId === 'string' ? parsed.taskId : undefined,
          fromDoc: typeof parsed.fromDoc === 'string' ? parsed.fromDoc : undefined,
          toDoc: typeof parsed.toDoc === 'string' ? parsed.toDoc : undefined,
        });
      });
    }

    rows.sort((a, b) => {
      const ta = Date.parse(a.at) || 0;
      const tb = Date.parse(b.at) || 0;
      if (tb !== ta) return tb - ta;
      return b.id.localeCompare(a.id);
    });
    return limit > 0 ? rows.slice(0, limit) : rows;
  }

  getMemorySummary(projects: ProjectRecord[] = []): MemorySummaryStats {
    const l0Markdown = this.readStartupMemoryMd();
    const l0Bytes = Buffer.byteLength(l0Markdown, 'utf8');
    const l0Entries = this.parseEntriesForDoc('MEMORY.md', projects);
    let l1ProjectCount = 0;
    let l1DomainCount = 0;
    for (const doc of this.listMemoryFiles()) {
      const count = this.parseEntriesForDoc(doc, projects).length;
      if (doc.startsWith('memory/projects/')) l1ProjectCount += count;
      else l1DomainCount += count;
    }
    const allEpisodes = this.readEpisodes(projects, 0);
    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const recent7dEvents = allEpisodes.filter((ep) => (Date.parse(ep.at) || 0) >= sevenDaysAgo).length;
    return {
      l0Bytes,
      l0MaxBytes: L0_MEMORY_BUDGET_BYTES,
      l0Ratio: Math.min(1, Number((l0Bytes / L0_MEMORY_BUDGET_BYTES).toFixed(4))),
      l0Count: l0Entries.length,
      l1ProjectCount,
      l1DomainCount,
      totalRules: l0Entries.length + l1ProjectCount + l1DomainCount,
      recent7dEvents,
      totalEvents: allEpisodes.length,
    };
  }

  getMemoryOverview(
    projects: ProjectRecord[] = [],
    options: { episodeLimit?: number } = {},
  ): MemoryOverviewSnapshot {
    const l0Markdown = this.readStartupMemoryMd();
    const l0Bytes = Buffer.byteLength(l0Markdown, 'utf8');
    const l0Entries = this.parseEntriesForDoc('MEMORY.md', projects);
    const l1Projects: MemoryDocGroup[] = [];
    const l1Domains: MemoryDocGroup[] = [];

    for (const doc of this.listMemoryFiles()) {
      const content = this.readDocument(doc);
      const entries = this.parseEntriesForDoc(doc, projects);
      if (entries.length === 0) continue;
      const scope = this.describeDocScope(doc, projects);
      const groupItem: MemoryDocGroup = {
        doc,
        tier: 'L1',
        group: scope.group,
        scopeKey: scope.scopeKey,
        label: scope.scopeLabel,
        projectId: scope.projectId,
        bytes: Buffer.byteLength(content, 'utf8'),
        entries,
      };
      if (scope.group === 'project') l1Projects.push(groupItem);
      else l1Domains.push(groupItem);
    }

    const allEpisodes = this.readEpisodes(projects, 0);
    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const recent7dEvents = allEpisodes.filter((ep) => (Date.parse(ep.at) || 0) >= sevenDaysAgo).length;
    const l1ProjectCount = l1Projects.reduce((sum, g) => sum + g.entries.length, 0);
    const l1DomainCount = l1Domains.reduce((sum, g) => sum + g.entries.length, 0);
    const episodeLimit = options.episodeLimit ?? 200;

    return {
      summary: {
        l0Bytes,
        l0MaxBytes: L0_MEMORY_BUDGET_BYTES,
        l0Ratio: Math.min(1, Number((l0Bytes / L0_MEMORY_BUDGET_BYTES).toFixed(4))),
        l0Count: l0Entries.length,
        l1ProjectCount,
        l1DomainCount,
        totalRules: l0Entries.length + l1ProjectCount + l1DomainCount,
        recent7dEvents,
        totalEvents: allEpisodes.length,
      },
      l0: {
        doc: 'MEMORY.md',
        bytes: l0Bytes,
        maxBytes: L0_MEMORY_BUDGET_BYTES,
        markdown: l0Markdown,
        entries: l0Entries,
      },
      l1Projects,
      l1Domains,
      episodes: episodeLimit > 0 ? allEpisodes.slice(0, episodeLimit) : allEpisodes,
    };
  }

  private resolveTargetLineIndex(lines: string[], lineIndex?: number, expectedText?: string): number {
    const normalizedExpected = expectedText ? normalizeRuleCompare(expectedText) : '';
    if (
      typeof lineIndex === 'number' &&
      Number.isInteger(lineIndex) &&
      lineIndex >= 0 &&
      lineIndex < lines.length &&
      isBulletLine(lines[lineIndex]!)
    ) {
      if (!normalizedExpected || normalizeRuleCompare(lines[lineIndex]!) === normalizedExpected) {
        return lineIndex;
      }
    }
    if (normalizedExpected) {
      return lines.findIndex(
        (line) => isBulletLine(line) && normalizeRuleCompare(line) === normalizedExpected,
      );
    }
    return -1;
  }

  addMemoryEntry(input: {
    tier: MemoryTier;
    group?: MemoryGroup;
    scope?: string;
    text: string;
  }): Promise<{ doc: string; text: string; changed: boolean }> {
    return this.enqueue(async () => {
      const cleanText = stripBulletPrefix(String(input.text ?? ''));
      if (!cleanText || cleanText.length < 2) {
        throw new Error('记忆内容至少需要 2 个字符');
      }
      if (cleanText.length > 400) {
        throw new Error('单条记忆不能超过 400 个字符');
      }
      const rule = describeRule(cleanText);
      let doc = 'MEMORY.md';
      if (input.tier === 'L1') {
        if (input.group === 'project') {
          const scope = String(input.scope ?? '').trim();
          if (!scope) throw new Error('请选择或填写项目标识');
          doc = projectDocFromScope(scope);
        } else {
          const slug = sanitizeDomainSlug(input.scope || topicFor(cleanText) || rule.kind);
          doc = domainDoc(slug);
        }
      }
      if (!isValidMemoryDocPath(doc)) {
        throw new Error('非法的记忆文件路径');
      }
      const changed = await this.mergeLine(doc, rule, 'add', { source: 'manual' });
      return { doc, text: rule.text, changed };
    });
  }

  updateMemoryEntry(input: {
    doc: string;
    lineIndex?: number;
    previousText?: string;
    text: string;
  }): Promise<{ doc: string; previousText: string; text: string }> {
    return this.enqueue(async () => {
      if (!isValidMemoryDocPath(input.doc)) {
        throw new Error('非法的记忆文件路径');
      }
      const cleanText = stripBulletPrefix(String(input.text ?? ''));
      if (!cleanText || cleanText.length < 2) {
        throw new Error('记忆内容至少需要 2 个字符');
      }
      if (cleanText.length > 400) {
        throw new Error('单条记忆不能超过 400 个字符');
      }
      const lines = await this.lines(input.doc);
      const idx = this.resolveTargetLineIndex(lines, input.lineIndex, input.previousText);
      if (idx < 0) {
        throw new Error('未找到对应的记忆条目，可能已被更新');
      }
      const oldRaw = lines[idx]!;
      const oldText = stripBulletPrefix(oldRaw);
      const newLine = '- ' + cleanText;
      if (oldRaw === newLine) {
        return { doc: input.doc, previousText: oldText, text: cleanText };
      }
      lines[idx] = newLine;
      if (input.doc === 'MEMORY.md') {
        const hits = this.db.getSetting<Record<string, number>>('memory.hits') ?? {};
        hits[newLine] = (hits[oldRaw] ?? 1) + 1;
        delete hits[oldRaw];
        this.db.setSetting('memory.hits', hits);
        await this.saveStartupMemory(lines.join('\n'), { source: 'manual' });
      } else {
        await this.persist(input.doc, lines.join('\n') + '\n');
      }
      await this.audit('edit', input.doc, describeRule(cleanText), oldRaw, { source: 'manual' });
      return { doc: input.doc, previousText: oldText, text: cleanText };
    });
  }

  deleteMemoryEntry(input: {
    doc: string;
    lineIndex?: number;
    text?: string;
  }): Promise<{ doc: string; deletedText: string }> {
    return this.enqueue(async () => {
      if (!isValidMemoryDocPath(input.doc)) {
        throw new Error('非法的记忆文件路径');
      }
      const lines = await this.lines(input.doc);
      const idx = this.resolveTargetLineIndex(lines, input.lineIndex, input.text);
      if (idx < 0) {
        throw new Error('未找到对应的记忆条目');
      }
      const oldRaw = lines[idx]!;
      const oldText = stripBulletPrefix(oldRaw);
      lines.splice(idx, 1);
      if (input.doc === 'MEMORY.md') {
        const hits = this.db.getSetting<Record<string, number>>('memory.hits') ?? {};
        delete hits[oldRaw];
        this.db.setSetting('memory.hits', hits);
        const nextContent = lines.length ? lines.join('\n') + '\n' : '';
        await this.persist('MEMORY.md', nextContent);
      } else {
        const nextContent = lines.some((l) => l.trim()) ? lines.join('\n') + '\n' : '';
        await this.persist(input.doc, nextContent);
      }
      await this.audit('delete', input.doc, describeRule(oldText), oldRaw, { source: 'manual' });
      return { doc: input.doc, deletedText: oldText };
    });
  }

  moveMemoryEntry(input: {
    doc: string;
    lineIndex?: number;
    text?: string;
    targetTier: MemoryTier;
    targetGroup?: 'project' | 'domain';
    targetScope?: string;
  }): Promise<{ fromDoc: string; toDoc: string; action: 'promote' | 'demote'; text: string }> {
    return this.enqueue(async () => {
      if (!isValidMemoryDocPath(input.doc)) {
        throw new Error('非法的源记忆文件路径');
      }
      const sourceLines = await this.lines(input.doc);
      const idx = this.resolveTargetLineIndex(sourceLines, input.lineIndex, input.text);
      if (idx < 0) {
        throw new Error('未找到对应的记忆条目');
      }
      const oldRaw = sourceLines[idx]!;
      const cleanText = stripBulletPrefix(oldRaw);
      const rule = describeRule(cleanText);

      let toDoc: string;
      let action: 'promote' | 'demote';
      if (input.targetTier === 'L0') {
        if (input.doc === 'MEMORY.md') {
          throw new Error('该条目已在 L0 全局铁律中');
        }
        toDoc = 'MEMORY.md';
        action = 'promote';
      } else {
        if (input.targetGroup === 'project' && input.targetScope?.trim()) {
          toDoc = projectDocFromScope(input.targetScope);
        } else {
          const slug = sanitizeDomainSlug(input.targetScope || topicFor(cleanText) || rule.kind);
          toDoc = domainDoc(slug);
        }
        if (toDoc === input.doc) {
          throw new Error('目标分层与当前位置相同');
        }
        action = 'demote';
      }

      if (!isValidMemoryDocPath(toDoc)) {
        throw new Error('非法的目标记忆文件路径');
      }

      // Remove from source doc
      sourceLines.splice(idx, 1);
      if (input.doc === 'MEMORY.md') {
        const hits = this.db.getSetting<Record<string, number>>('memory.hits') ?? {};
        delete hits[oldRaw];
        this.db.setSetting('memory.hits', hits);
        await this.persist('MEMORY.md', sourceLines.length ? sourceLines.join('\n') + '\n' : '');
      } else {
        await this.persist(
          input.doc,
          sourceLines.some((l) => l.trim()) ? sourceLines.join('\n') + '\n' : '',
        );
      }

      // Add to destination doc
      const destLines = await this.lines(toDoc);
      const newLine = '- ' + rule.text;
      const dupIdx = destLines.findIndex(
        (line) => isBulletLine(line) && normalizeRuleCompare(line) === normalizeRuleCompare(rule.text),
      );
      if (dupIdx >= 0) {
        destLines.splice(dupIdx, 1);
      }
      destLines.push(newLine);

      if (toDoc === 'MEMORY.md') {
        const hits = this.db.getSetting<Record<string, number>>('memory.hits') ?? {};
        const maxHits = Object.values(hits).reduce((m, v) => Math.max(m, Number(v) || 1), 1);
        hits[newLine] = maxHits + 2;
        this.db.setSetting('memory.hits', hits);
        await this.saveStartupMemory(destLines.join('\n'), {
          source: 'manual',
          fromDoc: input.doc,
          toDoc,
        });
      } else {
        await this.persist(toDoc, destLines.join('\n') + '\n');
      }

      await this.audit(action, toDoc, rule, oldRaw, {
        source: 'manual',
        fromDoc: input.doc,
        toDoc,
      });

      return { fromDoc: input.doc, toDoc, action, text: rule.text };
    });
  }

  cleanupMemory(mode: 'noise' | 'reset_test'): Promise<{ removedCount: number; cleanedDocs: string[] }> {
    return this.enqueue(async () => {
      const allDocs = ['MEMORY.md', ...this.listMemoryFiles()];
      const seenGlobal = new Set<string>();
      const cleanedDocs: string[] = [];
      let removedCount = 0;

      for (const doc of allDocs) {
        const lines = await this.lines(doc);
        if (lines.length === 0) continue;

        const isTestProjectFile =
          mode === 'reset_test' &&
          doc.startsWith('memory/projects/') &&
          /(?:dva-bench|scratch|test|demo)/i.test(doc);

        if (isTestProjectFile) {
          const bulletCount = lines.filter((l) => isBulletLine(l)).length;
          if (bulletCount > 0) {
            removedCount += bulletCount;
            cleanedDocs.push(doc);
          }
          await this.persist(doc, '');
          continue;
        }

        const kept: string[] = [];
        let docRemoved = 0;
        for (const line of lines) {
          if (!isBulletLine(line)) {
            kept.push(line);
            continue;
          }
          const text = stripBulletPrefix(line);
          const norm = normalizeRuleCompare(text);
          if (mode === 'noise') {
            const isTiny = text.length < 3;
            const isDup = seenGlobal.has(norm);
            const isNoiseMarker = TEST_MEMORY_MARKER.test(text);
            if (isTiny || isDup || isNoiseMarker) {
              docRemoved += 1;
              continue;
            }
            seenGlobal.add(norm);
            kept.push(line);
          } else {
            // reset_test: only remove entries with test/bench/scratch markers
            if (TEST_MEMORY_MARKER.test(text)) {
              docRemoved += 1;
              continue;
            }
            kept.push(line);
          }
        }

        if (docRemoved > 0) {
          removedCount += docRemoved;
          cleanedDocs.push(doc);
          if (doc === 'MEMORY.md') {
            await this.persist('MEMORY.md', kept.length ? kept.join('\n') + '\n' : '');
          } else {
            await this.persist(doc, kept.some((l) => l.trim()) ? kept.join('\n') + '\n' : '');
          }
        }
      }

      if (removedCount > 0) {
        const label =
          mode === 'noise'
            ? `清理 ${removedCount} 条重复或噪音记忆`
            : `重置并移除 ${removedCount} 条测试记忆`;
        await this.audit(
          mode === 'noise' ? 'cleanup' : 'reset',
          cleanedDocs[0] || 'MEMORY.md',
          { kind: 'engineering', key: `governance:${mode}`, text: label },
          undefined,
          { source: 'manual' },
        );
      }

      return { removedCount, cleanedDocs };
    });
  }

  async appendStartupMemoryRule(ruleText: string): Promise<string> {
    const text = ruleText.replace(/^[-*+]\s*/, '').trim();
    if (text) await this.enqueue(() => this.mergeLine('MEMORY.md', describeRule(text)));
    return this.readStartupMemoryMd();
  }

  readProjectAgentNotes(projectId: string, isSensitive: boolean = false): string | null {
    if (isSensitive) return null;
    const slug = this.slugify(projectId);
    const notesPath = path.join(this.projectsDir, slug, 'agent-notes.md');
    if (!fs.existsSync(notesPath)) return null;
    return fs.readFileSync(notesPath, 'utf8').trim() || null;
  }

  writeProjectAgentNotes(projectId: string, markdown: string): string {
    const slug = this.slugify(projectId);
    const dir = path.join(this.projectsDir, slug);
    fs.mkdirSync(dir, { recursive: true });
    const notesPath = path.join(dir, 'agent-notes.md');
    const content = markdown.trim() + '\n';
    fs.writeFileSync(notesPath, content, 'utf8');
    this.indexDocument(`project:${projectId}`, `shared:${projectId}`, `Project Notes (${projectId})`, content);
    return content;
  }

  listProjectNotes(): Array<{ projectId: string; markdown: string }> {
    if (!fs.existsSync(this.projectsDir)) return [];
    const out: Array<{ projectId: string; markdown: string }> = [];
    for (const entry of fs.readdirSync(this.projectsDir)) {
      const p = path.join(this.projectsDir, entry, 'agent-notes.md');
      if (fs.existsSync(p)) {
        out.push({
          projectId: entry,
          markdown: fs.readFileSync(p, 'utf8'),
        });
      }
    }
    return out;
  }

  /**
   * Detects explicit natural-language memory instructions like:
   * "记住：以后主站指 work-mac:core-service" or "请记住前端任务默认交给 antigravity"
   */
  extractExplicitRememberRule(utterance: string): string | null {
    const trimmed = utterance.trim();
    const match = trimmed.match(/^(?:请)?(?:帮我)?记住[：:,，\s]*(.{3,300})$/i);
    if (match?.[1]) {
      return match[1].trim();
    }
    return null;
  }

  search(query: string, limit: number = 10): ContextSearchResult[] {
    const q = query.trim();
    if (!q) return [];
    return this.db.searchContextFts(q, limit);
  }

  rebuildFtsIndex(): void {
    const soul = this.readSoulMd();
    if (soul) {
      this.indexDocument('SOUL.md', 'global', 'Assistant Soul & Persona', soul);
    }
    const mem = this.readStartupMemoryMd();
    if (mem) {
      this.indexDocument('MEMORY.md', 'global', 'Global Startup Memory', mem);
    }
    for (const doc of this.listMemoryFiles()) {
      this.indexDocument(doc, doc, doc, this.readDocument(doc));
    }
    for (const item of this.listProjectNotes()) {
      this.indexDocument(
        `project:${item.projectId}`,
        `shared:${item.projectId}`,
        `Project Notes (${item.projectId})`,
        item.markdown,
      );
    }
  }

  private indexDocument(docId: string, scope: string, title: string, body: string): void {
    this.db.upsertContextFtsDocument(docId, scope, title, body);
  }

  private slugify(projectId: string): string {
    return projectId.replace(/[^a-zA-Z0-9._-]/g, '__');
  }
}
