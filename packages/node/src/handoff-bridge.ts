import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { expandHomePath, type AgentKind, type DiffStatSummary } from '@dva/protocol';

const execFileAsync = promisify(execFile);

export interface HandoffMetadata {
  lastAgentKind: AgentKind;
  lastTaskId: string;
  updatedAt: number;
  markdown: string;
}

/**
 * Architecture Section 4.2.3: Cross-Agent Local Context Bridge (`.dva/handoff.md`)
 * - Maintains a concise 300-500 char local handoff note in `<projectRoot>/.dva/handoff.md`
 *   without polluting Git commits.
 * - Automatically injected when switching agents (e.g. Codex -> Antigravity) or starting a new task session.
 */
export class LocalHandoffBridge {
  /**
   * Layer 2 Local Project Long-Term Pitfall Memory (`<projectRoot>/.dva/memory.md`).
   * Stays 100% on the client machine; auto-accumulates rules whenever the user rejects a patch or requests rework.
   */
  readProjectMemory(projectRootCwd: string): string | null {
    const root = expandHomePath(projectRootCwd);
    const memPath = path.join(root, '.dva', 'memory.md');
    if (!fs.existsSync(memPath)) return null;
    return fs.readFileSync(memPath, 'utf8').trim() || null;
  }

  appendProjectMemoryLessons(
    projectRootCwd: string,
    lessons: string[],
    sourceTaskId: string,
  ): string {
    const valid = lessons.map((l) => l.trim()).filter(Boolean);
    const root = expandHomePath(projectRootCwd);
    const dvaDir = path.join(root, '.dva');
    fs.mkdirSync(dvaDir, { recursive: true });
    const memPath = path.join(dvaDir, 'memory.md');

    const existing = fs.existsSync(memPath)
      ? fs.readFileSync(memPath, 'utf8').trimEnd()
      : '# Project Long-Term Engineering Memory (.dva/memory.md)\n';

    if (valid.length === 0) return existing;

    const dateTag = new Date().toISOString().slice(0, 10);
    const bullets = valid.map((l) => `- [${dateTag} · ${sourceTaskId}] ${l.replace(/^[-*+]\s*/, '')}`);
    const updated = `${existing}\n${bullets.join('\n')}\n`;
    fs.writeFileSync(memPath, updated, 'utf8');
    return updated;
  }

  readHandoff(projectRootCwd: string): HandoffMetadata | null {
    const root = expandHomePath(projectRootCwd);
    const mdPath = path.join(root, '.dva', 'handoff.md');
    const metaPath = path.join(root, '.dva', 'handoff.meta.json');
    if (!fs.existsSync(mdPath)) return null;

    const markdown = fs.readFileSync(mdPath, 'utf8').trim();
    if (!markdown) return null;

    let meta: Partial<HandoffMetadata> = {};
    if (fs.existsSync(metaPath)) {
      try {
        meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Partial<HandoffMetadata>;
      } catch {
        meta = {};
      }
    }

    return {
      lastAgentKind: meta.lastAgentKind ?? 'codex',
      lastTaskId: meta.lastTaskId ?? 'unknown',
      updatedAt: meta.updatedAt ?? Date.now(),
      markdown,
    };
  }

  async refreshHandoff(input: {
    projectRootCwd: string;
    worktreeCwd: string;
    agentKind: AgentKind;
    taskId: string;
    taskTitle: string;
    finalSummaryMd: string;
    diffStat?: DiffStatSummary | null;
  }): Promise<string> {
    const root = expandHomePath(input.projectRootCwd);
    const dvaDir = path.join(root, '.dva');
    fs.mkdirSync(dvaDir, { recursive: true });

    const gitStatusLines = await this.readGitShortStatus(input.worktreeCwd);
    const modifiedFiles =
      input.diffStat && input.diffStat.files.length > 0
        ? input.diffStat.files
            .slice(0, 8)
            .map((f) => `${f.path} (+${f.additions}/-${f.deletions})`)
            .join(', ')
        : gitStatusLines || '无未提交文件变更';

    const cleanGoal = input.taskTitle.replace(/\s+/g, ' ').trim().slice(0, 80);
    const cleanSummary = input.finalSummaryMd
      .replace(/```[\s\S]*?```/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 220);

    const handoffMd = [
      '# D.va Local Cross-Agent Handoff',
      `- **最近执行 Agent**: ${input.agentKind} (任务 \`${input.taskId}\` · ${new Date().toISOString()})`,
      `- **最近改动目标**: ${cleanGoal}`,
      `- **已修改文件与工作区**: ${modifiedFiles}`,
      `- **核心结论与设计约定**: ${cleanSummary || '已完成上一轮操作'}`,
    ].join('\n');

    // Also mirror into worktreeCwd if isolated so follow-ups inside worktree see it
    fs.writeFileSync(path.join(dvaDir, 'handoff.md'), handoffMd, 'utf8');
    fs.writeFileSync(
      path.join(dvaDir, 'handoff.meta.json'),
      JSON.stringify(
        {
          lastAgentKind: input.agentKind,
          lastTaskId: input.taskId,
          updatedAt: Date.now(),
        },
        null,
        2,
      ),
      'utf8',
    );

    if (path.resolve(input.worktreeCwd) !== path.resolve(root)) {
      const wtDva = path.join(input.worktreeCwd, '.dva');
      fs.mkdirSync(wtDva, { recursive: true });
      fs.writeFileSync(path.join(wtDva, 'handoff.md'), handoffMd, 'utf8');
    }

    return handoffMd;
  }

  private async readGitShortStatus(cwd: string): Promise<string> {
    try {
      const { stdout } = await execFileAsync('git', ['status', '--short'], {
        cwd,
        timeout: 2500,
      });
      return stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.includes('.dva/'))
        .slice(0, 6)
        .join('; ');
    } catch {
      return '';
    }
  }
}
