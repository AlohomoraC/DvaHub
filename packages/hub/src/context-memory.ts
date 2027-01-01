import crypto from 'node:crypto';
import type { ProjectRecord } from '@dva/protocol';
import { describeRule, topics, topicFor, type MemoryRule } from './memory-reflector.js';
import fs from 'node:fs';
import path from 'node:path';
import { expandHomePath } from '@dva/protocol';
import type { HubDatabase } from './db.js';

const domainDoc = (name: string) => 'memory/domains/' + name + '.md';
const projectDoc = (project: ProjectRecord) =>
  'memory/projects/' + encodeURIComponent(project.projectId.toLowerCase()) + '.md';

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

  private async audit(action: string, doc: string, rule?: MemoryRule, previous?: string) {
    const dir = path.join(this.baseDir, 'memory/episodes');
    await fs.promises.mkdir(dir, { recursive: true });
    const event = { at: new Date().toISOString(), action, doc, ...rule, previous };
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

  private async saveStartupMemory(markdown: string) {
    const { saved, archived, hits } = this.budget(markdown);
    for (const line of archived) {
      const rule = describeRule(line.replace(/^[-*] /, ''));
      await this.mergeLine(domainDoc(topicFor(rule.text) ?? rule.kind), rule, 'demote');
    }
    await this.persist('MEMORY.md', saved);
    this.db.setSetting('memory.hits', hits);
    return saved;
  }

  private async mergeLine(doc: string, rule: MemoryRule, action = 'add'): Promise<boolean> {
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
    if (doc === 'MEMORY.md') await this.saveStartupMemory(lines.join('\n'));
    else await this.persist(doc, lines.join('\n') + '\n');
    await this.audit(previous ? 'replace' : action, doc, rule, previous);
    return true;
  }

  learn(rule: MemoryRule, project?: ProjectRecord): Promise<string | null> {
    return this.enqueue(async () => {
      const topic = topicFor(rule.text);
      const doc = rule.key.startsWith('alias:') ? 'MEMORY.md'
        : project ? projectDoc(project)
        : topic && rule.kind !== 'communication' ? domainDoc(topic) : 'MEMORY.md';
      const changed = await this.mergeLine(doc, rule);
      if (doc !== 'MEMORY.md') return changed ? doc : null;
      const archive = domainDoc(topic ?? rule.kind);
      const lines = await this.lines(archive);
      const kept = lines.filter(line => !/^[-*] /.test(line) || describeRule(line.slice(2)).key !== rule.key);
      if (kept.length !== lines.length && this.readStartupMemoryMd().split('\n').includes('- ' + rule.text)) {
        await this.persist(archive, kept.join('\n') + '\n');
        await this.audit('promote', archive, rule, lines.find(line => !kept.includes(line)));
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
      await this.audit('clear', doc);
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
    return docs;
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
