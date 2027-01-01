import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readCodexActivity, selectNativeThreads } from './codex-activity.js';
import {
  expandHomePath,
  type LocalProjectRepoProgressSnapshot,
  type LocalServiceProbeConfig,
  type LocalServiceProbeResult,
  type NodeConfig,
  type NodeInspectParams,
  type NodeInspectResult,
  type NodeProjectConfig,
} from '@dva/protocol';

const DEFAULT_HITL_POLICY = {
  auto_approve_commands: [
    'pytest *',
    'npm test*',
    'pnpm test*',
    'node --test*',
    'git status*',
    'git diff*',
    'git log*',
    'ls *',
    'lsof -i*',
  ],
  require_approval: ['git push*', 'rm -rf *', 'git reset --hard*'],
};

function isMainGitRepository(dirPath: string): boolean {
  try {
    const gitEntry = path.join(dirPath, '.git');
    return fs.existsSync(gitEntry) && fs.statSync(gitEntry).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Automatically discovers main Git repositories up to depth 2 under configured roots (default `~/Projects`),
 * skipping auxiliary git worktree folders where `.git` is a gitdir pointer file.
 */
export function discoverLocalGitProjects(
  roots: string[],
  configuredProjects: NodeProjectConfig[],
): NodeProjectConfig[] {
  const merged = [...configuredProjects];
  const seenCwds = new Set(
    configuredProjects.map((p) => path.resolve(expandHomePath(p.cwd))),
  );
  const seenIds = new Set(configuredProjects.map((p) => p.id.toLowerCase()));

  const addRepo = (repoDir: string) => {
    const resolved = path.resolve(repoDir);
    if (seenCwds.has(resolved)) return;
    seenCwds.add(resolved);

    const baseName = path.basename(resolved);
    let slug = baseName.toLowerCase().replace(/[^a-z0-9_-]/g, '-') || 'repo';
    if (seenIds.has(slug)) {
      slug = `${path.basename(path.dirname(resolved)).toLowerCase()}-${slug}`;
    }
    seenIds.add(slug);

    merged.push({
      id: slug,
      name: baseName,
      cwd: resolved,
      sensitive: false,
      voice_aliases: [baseName],
      default_agent: 'codex',
      concurrency_policy: 'auto-worktree',
      hitl_policy: DEFAULT_HITL_POLICY,
    });
  };

  for (const rawRoot of roots) {
    const rootDir = expandHomePath(rawRoot);
    if (!rootDir || !fs.existsSync(rootDir)) continue;
    let level1: fs.Dirent[];
    try {
      level1 = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const d1 of level1) {
      if (!d1.isDirectory() || d1.name.startsWith('.') || d1.name === 'node_modules') continue;
      const p1 = path.join(rootDir, d1.name);
      if (isMainGitRepository(p1)) {
        addRepo(p1);
        continue;
      }

      let level2: fs.Dirent[];
      try {
        level2 = fs.readdirSync(p1, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const d2 of level2) {
        if (!d2.isDirectory() || d2.name.startsWith('.') || d2.name === 'node_modules') continue;
        const p2 = path.join(p1, d2.name);
        if (isMainGitRepository(p2)) {
          addRepo(p2);
        }
      }
    }
  }

  if (merged.length > 1) {
    return merged.filter(
      (p) => !path.resolve(expandHomePath(p.cwd)).endsWith(path.join('.dva', 'client-runtime')),
    );
  }
  return merged;
}

function inferProjectNameFromCwd(cwd: string): string {
  const clean = cwd.replace(/\/+$/, '');
  return path.basename(clean) || clean;
}

function readLocalNativeActivity() {
  const { goals, threads, warnings } = readCodexActivity();

  // Also collect recent Antigravity Desktop & CLI conversations (`~/.gemini/antigravity/brain/<uuid>`)
  const agyBrainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  if (fs.existsSync(agyBrainDir)) {
    try {
      const convDirs = fs
        .readdirSync(agyBrainDir, { withFileTypes: true })
        .filter(
          (d) =>
            d.isDirectory() &&
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(d.name),
        )
        .map((d) => {
          const logPath = path.join(
            agyBrainDir,
            d.name,
            '.system_generated',
            'logs',
            'transcript.jsonl',
          );
          try {
            const st = fs.statSync(logPath);
            return { id: d.name, logPath, mtimeMs: st.mtimeMs, size: st.size };
          } catch {
            return null;
          }
        })
        .filter((x): x is NonNullable<typeof x> => x !== null && x.size > 0)
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, 24);

      let agyCollected = 0;
      for (const item of convDirs) {
        if (agyCollected >= 8) break;
        const fd = fs.openSync(item.logPath, 'r');
        let headText = '';
        let tailText = '';
        try {
          // System prompts (<identity>, <skills>, <user_rules>) occupy 30-70 KB before the first USER_INPUT
          const headBuf = Buffer.alloc(Math.min(98_304, item.size));
          fs.readSync(fd, headBuf, 0, headBuf.length, 0);
          headText = headBuf.toString('utf8');

          const tailLen = Math.min(32_768, item.size);
          const tailBuf = Buffer.alloc(tailLen);
          fs.readSync(fd, tailBuf, 0, tailLen, Math.max(0, item.size - tailLen));
          tailText = tailBuf.toString('utf8');
        } finally {
          fs.closeSync(fd);
        }

        let extractedTitle = '';
        let extractedCwd = '';
        const wsMatch = headText.match(/Active Workspaces:\s*-\s*([^\r\n]+)/);
        if (wsMatch?.[1]) extractedCwd = wsMatch[1].trim();

        const extractUserRequests = (chunk: string): string[] => {
          const out: string[] = [];
          for (const line of chunk.split('\n')) {
            if (!line.includes('"USER_INPUT"') && !line.includes('<USER_REQUEST>')) continue;
            const reqMatch = line.match(/<USER_REQUEST>(?:\\n|\s)*([\s\S]*?)(?:\\n|\s)*<\/USER_REQUEST>/);
            if (reqMatch?.[1]) {
              const cleaned = reqMatch[1].replace(/\\n/g, ' ').replace(/\s+/g, ' ').trim();
              if (cleaned && !cleaned.includes('bench-probe.txt')) out.push(cleaned);
            }
          }
          return out;
        };

        const tailReqs = extractUserRequests(tailText);
        const headReqs = tailReqs.length > 0 ? [] : extractUserRequests(headText);
        extractedTitle = tailReqs[tailReqs.length - 1] || headReqs[0] || '';
        if (!extractedTitle) continue;

        const lastNonEmpty = tailText.trim().split('\n').pop() || '';
        const hasPendingToolCalls = lastNonEmpty.includes('"tool_calls"');
        const isRunningNow =
          Date.now() - item.mtimeMs < 90_000 &&
          (hasPendingToolCalls || !lastNonEmpty.includes('"PLANNER_RESPONSE"'));

        threads.push({
          client: 'Antigravity',
          agentKind: 'antigravity',
          threadId: item.id,
          cwd: extractedCwd,
          projectName: extractedCwd ? inferProjectNameFromCwd(extractedCwd) : 'Antigravity',
          title: `[Antigravity] ${extractedTitle.slice(0, 96)}`,
          gitBranch: null,
          isRunningNow,
          updatedAtSec: Math.floor(item.mtimeMs / 1000),
        });
        agyCollected++;
      }
    } catch {
      // ignore
    }
  }

  return { goals, threads, warnings };
}

function runGitSafe(cwd: string, args: string[]): string {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      timeout: 1800,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString('utf8')
      .trim();
  } catch {
    return '';
  }
}

function readBestProgressDocExcerpt(repoCwd: string): string | null {
  const candidates = [
    path.join(repoCwd, 'docs', 'development', 'README.md'),
    path.join(repoCwd, 'docs', 'ROADMAP.md'),
    path.join(repoCwd, 'ROADMAP.md'),
    path.join(repoCwd, 'docs', 'PROJECT.md'),
    path.join(repoCwd, 'README.md'),
  ];
  for (const file of candidates) {
    try {
      if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        const rel = path.relative(repoCwd, file);
        const content = fs.readFileSync(file, 'utf8').trim().slice(0, 1600);
        if (content) return `[${rel}]\n${content}`;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function inspectProjectRepo(proj: NodeProjectConfig, includeDoc: boolean): LocalProjectRepoProgressSnapshot | null {
  const cwd = expandHomePath(proj.cwd);
  if (!fs.existsSync(cwd)) return null;

  const branchStatus = runGitSafe(cwd, ['status', '-sb']).split(/\r?\n/).slice(0, 8).join('\n');
  const recentCommits = runGitSafe(cwd, ['log', '-n', '6', '--date=short', '--format=%h %cd %s'])
    .split(/\r?\n/)
    .filter(Boolean);
  const worktrees = runGitSafe(cwd, ['worktree', 'list'])
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(0, 8);

  return {
    projectId: proj.id,
    name: proj.name,
    cwd,
    branchStatus,
    recentCommits,
    worktrees,
    progressDocExcerpt: includeDoc ? readBestProgressDocExcerpt(cwd) : null,
  };
}

export function inspectLocalClientState(
  config: NodeConfig,
  params: NodeInspectParams = {},
): NodeInspectResult {
  const { goals, threads: allThreads, warnings } = readLocalNativeActivity();
  const threads = selectNativeThreads(allThreads, params.query, params.includeAllSessions);
  const qLower = (params.query || '').toLowerCase();
  const requestedNames = new Set((params.projectNames || []).map((n) => n.toLowerCase()));

  const matchedProjects = config.projects.filter((p) => {
    const names = [p.id, p.name, ...p.voice_aliases].map((s) => s.toLowerCase());
    if (names.some((n) => requestedNames.has(n))) return true;
    if (
      qLower &&
      names.some(
        (n) => (n.length >= 2 && qLower.includes(n)) || (qLower.length >= 3 && n.includes(qLower)),
      )
    ) {
      return true;
    }
    return false;
  });

  const targetProjects: NodeProjectConfig[] = [...matchedProjects];
  if (targetProjects.length === 0) {
    // Include projects currently active in local Codex threads
    const activeProjNames = new Set(
      threads.slice(0, 5).map((t) => t.projectName.toLowerCase()),
    );
    for (const p of config.projects) {
      if (activeProjNames.has(p.name.toLowerCase()) || activeProjNames.has(p.id.toLowerCase())) {
        targetProjects.push(p);
      }
      if (targetProjects.length >= 3) break;
    }
  }
  if (targetProjects.length === 0) {
    targetProjects.push(...config.projects.slice(0, 3));
  }

  const complianceEnabled = Boolean(
    config.node.compliance_lock || config.node.data_compliance,
  );
  const repos: LocalProjectRepoProgressSnapshot[] = [];
  for (const proj of targetProjects.slice(0, 4)) {
    const allowDoc =
      !complianceEnabled &&
      !proj.sensitive &&
      (matchedProjects.length > 0 || targetProjects.length === 1);
    const snap = inspectProjectRepo(proj, allowDoc);
    if (snap) repos.push(snap);
  }

  return {
    machineId: config.node.machine_id,
    displayName: config.node.display_name,
    inspectedAt: Date.now(),
    nativeGoals: goals,
    nativeThreads: threads,
    nativeThreadCount: allThreads.length,
    ...(warnings.length ? { sessionReadWarnings: warnings } : {}),
    repos,
  };
}

function checkProcessPatternAlive(pattern: string): { alive: boolean; count: number } {
  const clean = pattern.trim();
  if (!clean) return { alive: false, count: 0 };
  try {
    const out = execFileSync('pgrep', ['-f', '--', clean], {
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString('utf8')
      .trim();
    const pids = out
      .split(/\r?\n/)
      .map((s) => Number(s.trim()))
      .filter((pid) => Number.isFinite(pid) && pid > 0 && pid !== process.pid);
    return { alive: pids.length > 0, count: pids.length };
  } catch {
    return { alive: false, count: 0 };
  }
}

export async function probeLocalService(
  probe: LocalServiceProbeConfig,
): Promise<LocalServiceProbeResult> {
  const checkedAt = Date.now();
  let processAlive: boolean | null = null;
  let processCount = 0;
  let healthOk: boolean | null = null;
  let healthStatus: number | null = null;
  let healthError: string | null = null;
  let signalFileExists: boolean | null = null;
  let signalAgeMinutes: number | null = null;
  let signalStale = false;
  let riskTriggered = false;
  const riskMatches: string[] = [];
  const issues: string[] = [];

  if (probe.processPattern && probe.processPattern.trim()) {
    const proc = checkProcessPatternAlive(probe.processPattern);
    processAlive = proc.alive;
    processCount = proc.count;
    if (!proc.alive && probe.requireAlwaysRunning) {
      issues.push('进程未运行');
    }
  }

  if (probe.healthUrl && /^https?:\/\//i.test(probe.healthUrl.trim())) {
    try {
      const res = await fetch(probe.healthUrl.trim(), {
        method: 'GET',
        signal: AbortSignal.timeout(2500),
      });
      healthStatus = res.status;
      healthOk = res.ok;
      if (!res.ok) {
        issues.push(`健康接口返回 HTTP ${res.status}`);
      }
    } catch (err) {
      healthOk = false;
      healthError = err instanceof Error ? err.message : String(err);
      issues.push(`健康探测失败 (${healthError.slice(0, 60)})`);
    }
  }

  if (probe.signalFilePath && probe.signalFilePath.trim()) {
    const resolvedPath = expandHomePath(probe.signalFilePath.trim());
    try {
      const stat = fs.statSync(resolvedPath);
      signalFileExists = true;
      signalAgeMinutes = Math.max(0, Number(((checkedAt - stat.mtimeMs) / 60_000).toFixed(1)));
      const maxAge =
        typeof probe.maxSignalAgeMinutes === 'number' && probe.maxSignalAgeMinutes > 0
          ? probe.maxSignalAgeMinutes
          : 20;
      if (signalAgeMinutes > maxAge) {
        signalStale = true;
        issues.push(`信号文件已 ${signalAgeMinutes} 分钟未更新（阈值 ${maxAge} 分钟）`);
      }

      const keywords = (probe.riskKeywords ?? [])
        .map((k) => k.trim())
        .filter((k) => k.length > 0);
      if (keywords.length > 0 && stat.size > 0) {
        const readLen = Math.min(8192, stat.size);
        const fd = fs.openSync(resolvedPath, 'r');
        try {
          const buf = Buffer.alloc(readLen);
          fs.readSync(fd, buf, 0, readLen, Math.max(0, stat.size - readLen));
          const tail = buf.toString('utf8');
          const tailUpper = tail.toUpperCase();
          for (const kw of keywords) {
            if (tailUpper.includes(kw.toUpperCase())) {
              riskTriggered = true;
              riskMatches.push(kw);
            }
          }
          if (riskTriggered) {
            issues.push(`检测到风控/异常信号：${riskMatches.join('、')}`);
          }
        } finally {
          fs.closeSync(fd);
        }
      }
    } catch {
      signalFileExists = false;
      signalStale = true;
      issues.push('信号文件不存在或不可读');
    }
  }

  const healthy = issues.length === 0;
  const summary = healthy
    ? processAlive
      ? `${probe.serviceName} 运行正常（${processCount} 个进程）`
      : `${probe.serviceName} 巡检正常`
    : `${probe.serviceName} 异常：${issues.join('；')}`;

  return {
    id: probe.id,
    serviceName: probe.serviceName,
    checkedAt,
    processAlive,
    processCount,
    healthOk,
    healthStatus,
    healthError,
    signalFileExists,
    signalAgeMinutes,
    signalStale,
    riskTriggered,
    riskMatches,
    healthy,
    summary,
  };
}

export async function inspectLocalClientStateWithProbes(
  config: NodeConfig,
  params: NodeInspectParams = {},
): Promise<NodeInspectResult> {
  const base = inspectLocalClientState(config, params);
  if (!params.serviceProbes || params.serviceProbes.length === 0) {
    return base;
  }
  const results = await Promise.all(
    params.serviceProbes.slice(0, 8).map((p) => probeLocalService(p)),
  );
  return {
    ...base,
    serviceProbes: results,
  };
}
