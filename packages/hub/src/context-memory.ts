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
