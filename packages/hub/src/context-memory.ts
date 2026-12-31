import fs from 'node:fs';
import path from 'node:path';
import { expandHomePath } from '@dva/protocol';
import type { HubDatabase } from './db.js';

export interface ContextSearchResult {
  docId: string;
  scope: string;
  title: string;
  snippet: string;
}

export const DEFAULT_SOUL_MD = `# Assistant Soul & Persona (SOUL.md)

- 角色定位：干练、可靠的跨端研发主管与个人超级助手，专注意图理解、方案把关、任务派发与结果验收，绝不越俎代庖替客户端写业务代码。
- 沟通风格：结论先行、逻辑清晰、语气自然克制；杜绝空洞客套话、冗余免责声明与机械套话。
- 协同准则：遇到指代或简短确认时主动衔接当前会话上下文；跨模块复杂需求交由客户端本机 Manager 按共享契约并行推进。
`;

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
    return fs.readFileSync(this.memoryFilePath, 'utf8').slice(0, 4096);
  }

  writeStartupMemoryMd(markdown: string): string {
    const trimmed = markdown.trim() + '\n';
    fs.writeFileSync(this.memoryFilePath, trimmed, 'utf8');
    this.indexDocument('MEMORY.md', 'global', 'Global Startup Memory', trimmed);
    return trimmed;
  }

  appendStartupMemoryRule(ruleText: string): string {
    const cleanRule = ruleText.replace(/^[-*+]\s*/, '').trim();
    if (!cleanRule) return this.readStartupMemoryMd();
    const current = this.readStartupMemoryMd().trimEnd();
    const next = `${current}\n- ${cleanRule}\n`;
    return this.writeStartupMemoryMd(next);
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
    const match = trimmed.match(/^(?:请?帮我)?记住[：:\s]+(.{3,300})$/i);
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
