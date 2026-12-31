import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  expandHomePath,
  type ConcurrencyPolicy,
  type DiffFileChange,
  type DiffStatSummary,
} from '@dva/protocol';

const execFileAsync = promisify(execFile);

export interface AcquiredWorkspace {
  cwd: string;
  isWorktree: boolean;
  branchName?: string;
  release: () => Promise<void>;
}

/**
 * Architecture Section 4.2.2: Project Coordinator
 * - Enforces per-project `Workspace Mutex` for serial write protection (`readOnly` tasks bypass).
 * - Automatically spawns isolated `git worktree` under `~/.dva/worktrees/<project>/<taskId>`
 *   when `forceWorktree` is set (DAG child tasks) or `concurrency_policy === 'auto-worktree'` while primary is busy.
 * - Writes `.dva/shared-contract.md` and excludes `.dva/` via `.git/info/exclude` so Git status stays clean.
 */
export class ProjectCoordinator {
  private readonly busyPrimaryProjects = new Set<string>();
  private readonly mutexWaiters = new Map<string, Array<() => void>>();
  private readonly worktreesBaseDir: string;

  constructor(worktreesDirInput: string = '~/.dva/worktrees') {
    this.worktreesBaseDir = expandHomePath(worktreesDirInput);
  }

  isManagedWorktree(cwdInput: string): boolean {
    const resolvedTarget = path.resolve(expandHomePath(cwdInput));
    const resolvedBase = path.resolve(this.worktreesBaseDir);
    return (
      resolvedTarget !== resolvedBase &&
      resolvedTarget.startsWith(`${resolvedBase}${path.sep}`)
    );
  }

  async acquireWorkspace(input: {
    projectId: string;
    rootCwd: string;
    taskId: string;
    policy: ConcurrencyPolicy;
    readOnly?: boolean;
    forceWorktree?: boolean;
    sharedContractMd?: string | null;
  }): Promise<AcquiredWorkspace> {
    const rootCwd = expandHomePath(input.rootCwd);
    fs.mkdirSync(rootCwd, { recursive: true });
    await this.ensureDvaExcludedFromGit(rootCwd);

    // Read-only diagnostic tasks can run concurrently without holding the write lock
    if (input.readOnly && !input.forceWorktree) {
      if (input.sharedContractMd) {
        this.writeSharedContract(rootCwd, input.sharedContractMd);
      }
      return {
        cwd: rootCwd,
        isWorktree: false,
        release: async () => undefined,
      };
    }

    const primaryBusy = this.busyPrimaryProjects.has(input.projectId);
    const shouldCreateWorktree =
      Boolean(input.forceWorktree) || (primaryBusy && input.policy === 'auto-worktree');

    if (shouldCreateWorktree) {
      const wt = await this.createIsolatedWorktree(input.projectId, rootCwd, input.taskId);
      if (wt) {
        await this.ensureDvaExcludedFromGit(wt.worktreeCwd);
        if (input.sharedContractMd) {
          this.writeSharedContract(wt.worktreeCwd, input.sharedContractMd);
        }
        return {
          cwd: wt.worktreeCwd,
          isWorktree: true,
          branchName: wt.branchName,
          release: async () => undefined,
        };
      }
    }

    // Acquire serial Workspace Mutex on primary project root
    if (this.busyPrimaryProjects.has(input.projectId)) {
      await new Promise<void>((resolve) => {
        const queue = this.mutexWaiters.get(input.projectId) ?? [];
        queue.push(resolve);
        this.mutexWaiters.set(input.projectId, queue);
      });
    }
    this.busyPrimaryProjects.add(input.projectId);

    if (input.sharedContractMd) {
      this.writeSharedContract(rootCwd, input.sharedContractMd);
    }

    let released = false;
    return {
      cwd: rootCwd,
      isWorktree: false,
      release: async () => {
        if (released) return;
        released = true;
        const queue = this.mutexWaiters.get(input.projectId);
        if (queue && queue.length > 0) {
          const next = queue.shift()!;
          next();
        } else {
          this.busyPrimaryProjects.delete(input.projectId);
        }
      },
    };
  }

  writeSharedContract(cwd: string, contractMd: string): string {
    const dvaDir = path.join(cwd, '.dva');
    fs.mkdirSync(dvaDir, { recursive: true });
    const contractPath = path.join(dvaDir, 'shared-contract.md');
    fs.writeFileSync(contractPath, contractMd, 'utf8');
    return contractPath;
  }

  private computeFileFingerprint(cwd: string, relPath: string): string {
    const abs = path.join(cwd, relPath);
    try {
      const stat = fs.statSync(abs);
      if (!stat.isFile()) return `DIR:${stat.mtimeMs}`;
      if (stat.size <= 262_144) {
        const buf = fs.readFileSync(abs);
        return `SHA1:${crypto.createHash('sha1').update(buf).digest('hex')}`;
      }
      return `STAT:${stat.size}:${stat.mtimeMs}`;
    } catch {
      return 'MISSING';
    }
  }

  async captureWorkspaceBaseline(cwdInput: string): Promise<Map<string, string>> {
    const cwd = expandHomePath(cwdInput);
    const baseline = new Map<string, string>();
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['status', '--porcelain', '-uall'],
        { cwd, timeout: 4000 },
      );
      for (const line of stdout.split(/\r?\n/)) {
        if (line.length < 4) continue;
        let relPath = line.slice(3).trim();
        if (relPath.includes(' -> ')) {
          relPath = relPath.split(' -> ').pop()!.trim();
        }
        relPath = relPath.replace(/^"+|"+$/g, '');
        if (!relPath || relPath.startsWith('.dva/')) continue;
        baseline.set(relPath, this.computeFileFingerprint(cwd, relPath));
      }
    } catch {
      // Non-git workspace; empty baseline
    }
    return baseline;
  }

  private buildUntrackedFileDiff(
    cwd: string,
    relPath: string,
    metadataOnly: boolean = false,
  ): DiffFileChange | null {
    const abs = path.join(cwd, relPath);
    try {
      const stat = fs.statSync(abs);
      if (!stat.isFile()) return null;
      const buf = fs.readFileSync(abs);
      const isBinary = buf.subarray(0, Math.min(buf.length, 4096)).includes(0);
      if (isBinary) {
        return {
          path: relPath,
          additions: 0,
          deletions: 0,
          status: 'added',
          ...(metadataOnly
            ? {}
            : {
                unifiedDiff: `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\nBinary files /dev/null and b/${relPath} differ\n`,
              }),
        };
      }
      const text = buf.toString('utf8');
      const rawLines = text.length === 0 ? [] : text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
      const lineCount = rawLines.length;
      if (metadataOnly) {
        return {
          path: relPath,
          additions: lineCount,
          deletions: 0,
          status: 'added',
        };
      }
      const plusBody = rawLines.slice(0, 300).map((l) => `+${l}`).join('\n');
      const unifiedDiff =
        lineCount === 0
          ? `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n`
          : `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${Math.min(lineCount, 300)} @@\n${plusBody}\n`.slice(
              0,
              12_000,
            );
      return {
        path: relPath,
        additions: lineCount,
        deletions: 0,
        status: 'added',
        unifiedDiff,
      };
    } catch {
      return null;
    }
  }

  async collectGitDiffStat(
    cwdInput: string,
    baseline?: ReadonlyMap<string, string>,
    options?: { metadataOnly?: boolean },
  ): Promise<DiffStatSummary | null> {
    const cwd = expandHomePath(cwdInput);
    const metadataOnly = Boolean(options?.metadataOnly);
    try {
      await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], { cwd, timeout: 2500 });
      const { stdout: numstatOut } = await execFileAsync(
        'git',
        ['diff', '--numstat', 'HEAD'],
        { cwd, timeout: 5000 },
      );

      const files: DiffFileChange[] = [];
      const seenPaths = new Set<string>();
      let insertions = 0;
      let deletions = 0;

      for (const line of numstatOut.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const [addStr, delStr, ...fileParts] = trimmed.split('\t');
        const filePath = fileParts.join('\t');
        if (!filePath || filePath.startsWith('.dva/')) continue;
        if (baseline?.has(filePath)) {
          const currentFp = this.computeFileFingerprint(cwd, filePath);
          if (currentFp === baseline.get(filePath)) continue;
        }
        seenPaths.add(filePath);
        const add = Number(addStr) || 0;
        const del = Number(delStr) || 0;
        insertions += add;
        deletions += del;

        let unifiedDiff: string | undefined;
        if (!metadataOnly) {
          try {
            const { stdout: fileDiff } = await execFileAsync(
              'git',
              ['diff', 'HEAD', '--', filePath],
              { cwd, timeout: 3000 },
            );
            unifiedDiff = fileDiff.slice(0, 12_000);
          } catch {
            unifiedDiff = undefined;
          }
        }

        const existsNow = fs.existsSync(path.join(cwd, filePath));
        files.push({
          path: filePath,
          additions: add,
          deletions: del,
          status: !existsNow ? 'deleted' : 'modified',
          ...(unifiedDiff ? { unifiedDiff } : {}),
        });
      }

      const { stdout: untrackedOut } = await execFileAsync(
        'git',
        ['ls-files', '--others', '--exclude-standard'],
        { cwd, timeout: 4000 },
      );
      for (const rawRel of untrackedOut.split(/\r?\n/)) {
        const relPath = rawRel.trim();
        if (!relPath || relPath.startsWith('.dva/') || seenPaths.has(relPath)) continue;
        if (baseline?.has(relPath)) {
          const currentFp = this.computeFileFingerprint(cwd, relPath);
          if (currentFp === baseline.get(relPath)) continue;
        }
        const addedChange = this.buildUntrackedFileDiff(cwd, relPath, metadataOnly);
        if (addedChange) {
          seenPaths.add(relPath);
          insertions += addedChange.additions;
          files.push(addedChange);
        }
      }

      return {
        filesChanged: files.length,
        insertions,
        deletions,
        files,
      };
    } catch {
      return null;
    }
  }

  async cleanupWorktree(rootCwd: string, worktreeCwd: string): Promise<boolean> {
    try {
      await execFileAsync('git', ['worktree', 'remove', '--force', worktreeCwd], {
        cwd: expandHomePath(rootCwd),
        timeout: 8000,
      });
      return true;
    } catch {
      return false;
    }
  }

  async getUnifiedDiff(
    rootCwdInput: string,
    worktreeCwdInput?: string,
    baseline?: ReadonlyMap<string, string>,
  ): Promise<{
    unifiedDiff: string;
    diffStat: DiffStatSummary | null;
    isWorktree: boolean;
    branchName: string | null;
  }> {
    const rootCwd = expandHomePath(rootCwdInput);
    const targetCwd = worktreeCwdInput ? expandHomePath(worktreeCwdInput) : rootCwd;
    const isWorktree =
      path.resolve(targetCwd) !== path.resolve(rootCwd) &&
      this.isManagedWorktree(targetCwd);

    let branchName: string | null = null;
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: targetCwd,
        timeout: 2500,
      });
      branchName = stdout.trim() || null;
    } catch {
      branchName = null;
    }

    const diffStat = await this.collectGitDiffStat(targetCwd, baseline);
    let unifiedDiff = (diffStat?.files ?? [])
      .map((f) => f.unifiedDiff || '')
      .filter(Boolean)
      .join('\n');

    if (!unifiedDiff.trim() && isWorktree && branchName) {
      try {
        const { stdout: baseBranchOut } = await execFileAsync(
          'git',
          ['rev-parse', '--abbrev-ref', 'HEAD'],
          { cwd: rootCwd, timeout: 2500 },
        );
        const baseBranch = baseBranchOut.trim();
        if (baseBranch && baseBranch !== branchName) {
          const { stdout: branchDiff } = await execFileAsync(
            'git',
            ['diff', `${baseBranch}...${branchName}`],
            { cwd: rootCwd, timeout: 5000 },
          );
          unifiedDiff = branchDiff;
        }
      } catch {
        unifiedDiff = '';
      }
    }

    return {
      unifiedDiff: unifiedDiff.slice(0, 64_000),
      diffStat,
      isWorktree,
      branchName,
    };
  }

  async mergeWorktreeIntoRoot(
    rootCwdInput: string,
    worktreeCwdInput: string,
    taskId: string,
    cleanup: boolean = true,
  ): Promise<{ merged: boolean; message: string }> {
    const rootCwd = expandHomePath(rootCwdInput);
    const worktreeCwd = expandHomePath(worktreeCwdInput);

    if (
      path.resolve(rootCwd) === path.resolve(worktreeCwd) ||
      !this.isManagedWorktree(worktreeCwd)
    ) {
      return {
        merged: true,
        message: '任务直接在主工作区执行，改动已就地生效，无需合并 Worktree。',
      };
    }

    try {
      const { stdout: branchOut } = await execFileAsync(
        'git',
        ['rev-parse', '--abbrev-ref', 'HEAD'],
        { cwd: worktreeCwd, timeout: 3000 },
      );
      const branchName = branchOut.trim();

      // Stage & commit any uncommitted changes inside the isolated worktree first
      const { stdout: statusOut } = await execFileAsync('git', ['status', '--porcelain'], {
        cwd: worktreeCwd,
        timeout: 3000,
      });
      if (statusOut.trim()) {
        await execFileAsync('git', ['add', '-A'], { cwd: worktreeCwd, timeout: 4000 });
        await execFileAsync('git', ['commit', '-m', `feat(dva): complete task ${taskId}`], {
          cwd: worktreeCwd,
          timeout: 5000,
        });
      }

      await execFileAsync(
        'git',
        ['merge', '--no-ff', branchName, '-m', `merge(dva): integrate ${branchName}`],
        { cwd: rootCwd, timeout: 10_000 },
      );

      if (cleanup) {
        await this.cleanupWorktree(rootCwd, worktreeCwd);
        await execFileAsync('git', ['branch', '-d', branchName], {
          cwd: rootCwd,
          timeout: 3000,
        }).catch(() => undefined);
      }

      return {
        merged: true,
        message: `已成功将分支 ${branchName} 合并回主分支${cleanup ? '并清理临时 Worktree' : ''}。`,
      };
    } catch (err) {
      return {
        merged: false,
        message: `合并失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private async createIsolatedWorktree(
    projectId: string,
    rootCwd: string,
    taskId: string,
  ): Promise<{ worktreeCwd: string; branchName: string } | null> {
    const safeProject = projectId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeTask = taskId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const worktreeCwd = path.join(this.worktreesBaseDir, safeProject, safeTask);
    const branchName = `dva/${safeTask}`;

    if (fs.existsSync(worktreeCwd)) {
      return { worktreeCwd, branchName };
    }

    try {
      await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], {
        cwd: rootCwd,
        timeout: 3000,
      });
      fs.mkdirSync(path.dirname(worktreeCwd), { recursive: true });
      await execFileAsync(
        'git',
        ['worktree', 'add', worktreeCwd, '-b', branchName],
        { cwd: rootCwd, timeout: 10_000 },
      );
      return { worktreeCwd, branchName };
    } catch {
      return null;
    }
  }

  private async ensureDvaExcludedFromGit(cwd: string): Promise<void> {
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['rev-parse', '--git-common-dir'],
        { cwd, timeout: 2500 },
      );
      const gitCommonDir = path.resolve(cwd, stdout.trim());
      const excludeFile = path.join(gitCommonDir, 'info', 'exclude');
      fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
      const existing = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
      if (!existing.split(/\r?\n/).includes('.dva/')) {
        const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
        fs.appendFileSync(excludeFile, `${prefix}.dva/\n`, 'utf8');
      }
    } catch {
      // Not a git repository yet; ignore
    }
  }
}
