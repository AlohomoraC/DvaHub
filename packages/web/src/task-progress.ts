export interface ProgressChecklistItem {
  title: string;
  status: string;
}

export interface ProgressMilestoneInput {
  id?: number;
  phase: string;
  summaryText: string;
  checklist?: ProgressChecklistItem[] | null;
  createdAt?: number;
}

export interface ProgressSessionInput {
  agentKind?: string | null;
  status?: string;
}

export interface ProgressTaskInput {
  taskId: string;
  status: string;
  assignedAgent?: string | null;
  collaborative?: boolean;
  mode?: string;
  title?: string;
  finalSummaryMd?: string | null;
  createdAt?: number;
  updatedAt?: number;
}

export type AgentVisualStatus = 'running' | 'done' | 'failed' | 'waiting_hitl' | 'pending';

export interface AgentSemanticState {
  agentKey: string;
  agentLabel: string;
  roleLabel?: string;
  status: AgentVisualStatus;
  headline: string;
  completed: string[];
  recentHighlights: string[];
  checklist: ProgressChecklistItem[];
  updatedAt?: number;
}

export interface TechnicalLogEntry {
  id?: number;
  phase: string;
  agentKey: string;
  agentLabel: string;
  text: string;
  isNoise: boolean;
  checklist?: ProgressChecklistItem[];
  createdAt?: number;
}

export interface SemanticTaskProgress {
  headline: string;
  agents: AgentSemanticState[];
  technicalLogs: TechnicalLogEntry[];
  semanticStepCount: number;
  rawLogCount: number;
  filteredNoiseCount: number;
  durationSec: number;
}

const KNOWN_AGENT_KEYS = new Set([
  'codex',
  'antigravity',
  'claude',
  'workbuddy',
  'dsh',
  'deepseek',
  'doubao',
  'doubao-rescue',
  'doubao-work',
  'builtin',
]);

export function formatSemanticAgentName(raw?: string | null): string {
  const k = (raw || 'unknown').trim().toLowerCase();
  if (k === 'unknown') return '待分配';
  const slot = k.match(/^(.+)-worker-([ab])$/);
  if (slot) return `${formatSemanticAgentName(slot[1])} ${slot[2]!.toUpperCase()}`;
  if (k === 'codex') return 'Codex';
  if (k === 'antigravity' || k === 'agy') return 'Antigravity';
  if (k === 'claude') return 'Claude';
  if (k === 'workbuddy') return 'WorkBuddy';
  if (k === 'dsh') return 'DSH';
  if (k === 'deepseek') return 'DeepSeek';
  if (k === 'doubao' || k === 'doubao-rescue' || k === 'doubao-work') return '豆包';
  if (k === 'builtin') return '内置引擎';
  return raw?.trim() || 'Codex';
}

export function normalizeAgentKey(raw?: string | null): string {
  const k = (raw || 'codex').trim().toLowerCase();
  if (k === 'agy') return 'antigravity';
  if (k === 'doubao-work') return 'doubao-rescue';
  return k || 'codex';
}

function truncateText(raw: string, maxChars: number): string {
  const s = raw.trim();
  const chars = Array.from(s);
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : s;
}

function stripParentheticalNotes(raw: string): string {
  return raw
    .replace(/\s*[（(][^）)]{0,40}[）)]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function unwrapShellCommand(raw: string): string {
  let s = raw.trim();
  s = s.replace(/^(?:执行(?:终端)?命令|run_command|Codex 执行 commandExecution)\s*[:：]?\s*/i, '');
  s = s.replace(/^\/bin\/(?:z?sh|bash)\s+-(?:l?c|c)\s+/i, '');
  s = s.replace(/^(?:zsh|bash|sh)\s+-(?:l?c|c)\s+/i, '');
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function splitShellSubcommands(cmd: string): string[] {
  return cmd
    .split(/\s*(?:&&|\|\||;|\|)\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
}

const PURE_SCAFFOLDING_SUBCMD_RE =
  /^(?:cat\s+<<|(?:cd|pwd|ls|ll|la|dir|mkdir|rmdir|touch|cp|mv|rm|stat|wc|which|where|type|command\s+-v|env|printenv|export|unset|set|echo|printf|true|false|sleep|uname|ps|date|whoami|id|hostname|clear|tee|xargs|tr|cut|sort|uniq|basename|dirname|realpath)\b)/i;

const GIT_SCAFFOLDING_RE =
  /^git\s+(?:(?:-C|-c)\s+\S+\s+)*(?:worktree|status|rev-parse|branch|fetch|checkout|switch|log|show|diff|add|reset|restore|config|remote|symbolic-ref|merge-base|ls-files|ls-tree|describe|tag|stash|clean|prune|gc|init)\b/i;

const PKG_SCAFFOLDING_RE =
  /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\b|ci\b|install\b|i\b|add\b|remove\b|exec\b|config\b|-v|--version|list\b|ls\b|outdated\b|audit\b|cache\b)|npx\s+|pnpx\s+|tsc\b|eslint\b|prettier\b|vite\b|esbuild\b|webpack\b|rollup\b|node\s+(?:-v|--version|-e\b)|cargo\s+(?:check|build|metadata|fmt|clippy)\b|go\s+(?:build|mod|env|vet)\b|python3?\s+-m\s+(?:pip|venv)\b)/i;

const MEANINGFUL_TEST_RE =
  /\b(?:node\s+--test|vitest|jest|pytest|cargo\s+test|go\s+test|playwright|mocha|ava|bench:(?:local|live))\b/i;

const MEANINGFUL_EDIT_CMD_RE =
  /\b(?:apply_patch|git\s+apply|sed\s+-i|perl\s+-pi)\b/i;

const CODE_READ_CMD_RE =
  /^(?:rg|grep|egrep|fgrep|sed|awk|cat|head|tail|nl)\b/i;

const SOURCE_FILE_RE =
  /([a-zA-Z0-9._/-]+\.(?:ts|tsx|js|jsx|mjs|cjs|css|scss|html|vue|svelte|py|go|rs|java|kt|swift|sql|yaml|yml|json|md))\b/g;

function extractMeaningfulFilePath(raw: string): string {
  const matches = Array.from(raw.matchAll(SOURCE_FILE_RE)).map((m) => m[1]!);
  const filtered = matches.filter((m) => {
    const base = m.split('/').pop() || m;
    if (/^(?:package-lock\.json|pnpm-lock\.yaml|tsconfig(?:\.\w+)?\.json|cli\.js|index\.d\.ts)$/i.test(base)) {
      return false;
    }
    return true;
  });
  return filtered[0] || '';
}

export function describeTargetFile(filePathOrName: string): string {
  const normalized = filePathOrName.replace(/\\/g, '/').trim();
  const base = normalized.split('/').pop() || normalized;
  if (!base) return '';

  if (/\.test\.(?:ts|tsx|js|mjs)$/i.test(base) || /acceptance\.test\./i.test(base)) {
    return `测试用例 ${base}`;
  }
  if (/\.css$|\.scss$/i.test(base)) {
    return `界面样式 ${base}`;
  }
  if (/\.html$/i.test(base)) {
    return `页面结构 ${base}`;
  }
  if (normalized.includes('packages/web/') || base === 'app.ts' || base === 'task-progress.ts') {
    return `前端模块 ${base}`;
  }
  if (normalized.includes('packages/hub/') || base === 'server.ts') {
    if (base === 'server.ts') return 'Hub 接口 server.ts';
    if (base === 'db.ts') return '数据库逻辑 db.ts';
    if (base === 'brain.ts') return '意图路由 brain.ts';
    if (base === 'orchestrator.ts') return '任务编排 orchestrator.ts';
    return `Hub 服务端 ${base}`;
  }
  if (normalized.includes('packages/node/') || base === 'daemon.ts') {
    return `客户端节点 ${base}`;
  }
  if (normalized.includes('packages/protocol/')) {
    return `协议定义 ${base}`;
  }
  if (normalized.includes('packages/drivers/')) {
    return `Agent 驱动 ${base}`;
  }
  return base;
}

function isCommandLikeText(raw: string): boolean {
  return (
    /^(?:执行(?:终端)?命令|run_command|Codex 执行 commandExecution)(?:\s*[:：]|\s|$)/i.test(raw) ||
    /\/bin\/(?:z?sh|bash)\s+-(?:l?c|c)/i.test(raw) ||
    /^(?:git|cd|npm|pnpm|yarn|npx|tsc|node|ls|mkdir|pwd|rg|grep|cat|head|tail|sed|awk|find|stat|wc|curl|ssh|rsync|docker)\s/i.test(
      raw,
    )
  );
}

/**
 * Determine whether a single milestone item is low-level scaffolding/boilerplate noise
 * that should be filtered out of the default human-readable progress view
 * (while remaining preserved inside the collapsed technical execution log).
 */
export function isScaffoldingNoise(rawItem: string): boolean {
  const s = rawItem.trim();
  if (!s) return true;

  if (/^Codex 执行 (?:userMessage|agentMessage|reasoning)$/i.test(s)) {
    return true;
  }
  if (/^执行步骤:\s*(?:userMessage|agentMessage|reasoning|subAgentActivity)$/i.test(s)) {
    return true;
  }
  if (/^执行终端命令$/i.test(s)) {
    return true;
  }
  if (/^(?:Antigravity|Claude|WorkBuddy)\s+调用(?:工具)?\s+(?:list_dir|find_by_name|run_command|update_steps)$/i.test(s)) {
    return true;
  }

  if (isCommandLikeText(s)) {
    const cmd = unwrapShellCommand(s);
    if (!cmd) return true;

    // Explicit scaffolding commands listed by user: git worktree, npm run, cd, etc.
    const parts = splitShellSubcommands(cmd);
    if (parts.length === 0) return true;

    let hasMeaningfulPart = false;
    for (const part of parts) {
      if (MEANINGFUL_EDIT_CMD_RE.test(part)) {
        hasMeaningfulPart = true;
        continue;
      }
      if (MEANINGFUL_TEST_RE.test(part)) {
        // Explicit `npm run ...` is treated as scaffolding noise unless it's direct test runner invocation
        if (/^(?:npm|pnpm|yarn)\s+run\b/i.test(part) && !/bench:(?:local|live)/i.test(part)) {
          continue;
        }
        hasMeaningfulPart = true;
        continue;
      }
      if (GIT_SCAFFOLDING_RE.test(part) || PKG_SCAFFOLDING_RE.test(part) || PURE_SCAFFOLDING_SUBCMD_RE.test(part)) {
        continue;
      }
      if (/^find\b/i.test(part)) {
        continue;
      }
      if (CODE_READ_CMD_RE.test(part)) {
        if (extractMeaningfulFilePath(part)) {
          hasMeaningfulPart = true;
        }
        continue;
      }
      // Unknown shell script snippet: keep only if it references an actual code file
      if (extractMeaningfulFilePath(part)) {
        hasMeaningfulPart = true;
      }
    }
    return !hasMeaningfulPart;
  }

  return false;
}

export function extractAgentAttribution(
  rawItem: string,
  fallbackAgentKey: string,
): { agentKey: string; body: string; isManager?: boolean; explicit: boolean } {
  const s = rawItem.trim();

  // 1. Explicit bracket prefix: [codex] ..., [antigravity] ...
  const bracketMatch = s.match(/^\[([a-z0-9_-]+)\]\s*(.+)$/i);
  if (bracketMatch) {
    const key = normalizeAgentKey(bracketMatch[1]);
    if (KNOWN_AGENT_KEYS.has(key.replace(/-worker-[ab]$/, ''))) {
      return { agentKey: key, body: bracketMatch[2]!.trim(), explicit: true };
    }
  }

  // 2. Local manager prefix: 本机 Manager (codex) ...
  const managerMatch = s.match(/^本机\s*Manager\s*[（(]([a-z0-9_-]+)[）)]\s*(.*)$/i);
  if (managerMatch) {
    return {
      agentKey: normalizeAgentKey(managerMatch[1]),
      body: managerMatch[2]!.trim() || s,
      isManager: true,
      explicit: true,
    };
  }

  // 3. Worker completion or subtask prefix: codex · 修复 Hub 图片上传 已执行完毕
  const dotPrefix = s.match(/^([a-z0-9_-]+)\s*·\s*(.+)$/i);
  if (dotPrefix) {
    const key = normalizeAgentKey(dotPrefix[1]);
    if (KNOWN_AGENT_KEYS.has(key.replace(/-worker-[ab]$/, ''))) {
      return { agentKey: key, body: dotPrefix[2]!.trim(), explicit: true };
    }
  }

  // 4. Driver-prefixed activity: Antigravity 调用 ..., Claude 调用工具 ..., WorkBuddy 调用工具 ..., Codex 执行 ...
  const driverPrefix = s.match(
    /^(Codex|Antigravity|Claude|WorkBuddy|DSH)\s+(?:执行|调用工具|调用|已|正在)(.+)$/i,
  );
  if (driverPrefix) {
    return {
      agentKey: normalizeAgentKey(driverPrefix[1]),
      body: s,
      explicit: true,
    };
  }

  // 5. Dispatch receipt: 已派发至 Air · Dva · codex
  const dispatchMatch = s.match(/^已派发至\s+.+·\s*([a-z0-9_-]+)\s*$/i);
  if (dispatchMatch) {
    const key = normalizeAgentKey(dispatchMatch[1]);
    if (KNOWN_AGENT_KEYS.has(key.replace(/-worker-[ab]$/, ''))) {
      return { agentKey: key, body: s, explicit: true };
    }
  }

  return { agentKey: fallbackAgentKey, body: s, explicit: false };
}

function splitAggregatedMilestoneText(rawText: string): string[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];

  const aggMatch = trimmed.match(/^近\s*\d+\s*秒聚合\s*\d+\s*项操作[：:]\s*([\s\S]+)$/);
  if (aggMatch) {
    const body = aggMatch[1]!.replace(/\s*等$/, '').trim();
    return body
      .split('；')
      .map((part) => part.trim())
      .filter(Boolean);
  }

  if (trimmed.includes('；') && /\[[a-z0-9_-]+\]/i.test(trimmed)) {
    return trimmed
      .split('；')
      .map((part) => part.trim())
      .filter(Boolean);
  }

  return [trimmed];
}

function ensurePresentProgressive(phrase: string): string {
  const clean = stripParentheticalNotes(phrase).replace(/^正在正在/, '正在').trim();
  if (!clean) return '';
  if (/^(?:正在|已完成|已|等待|执行中断|切换|准备)/.test(clean)) {
    return clean;
  }
  return `正在${clean}`;
}

export function describeSemanticAction(rawBody: string, phase: string): string | null {
  const s = rawBody.trim();
  if (!s) return null;

  if (phase === 'hitl' || /等待.*确认|待确认/.test(s)) {
    return '等待你确认操作';
  }
  if (/^已派发至\s+/.test(s)) {
    return null;
  }
  if (/^任务已完成[：:]/.test(s)) {
    return null;
  }
  if (/正在扫描本地代码结构并制定协同契约/.test(s)) {
    return '正在分析项目结构并拆解协同任务';
  }
  if (/已立约并拉起双\s*Worktree\s*并行/.test(s)) {
    return '已完成任务拆解，正在协同推进';
  }
  const workerDoneMatch = s.match(/^(.+?)\s*已执行完毕$/);
  if (workerDoneMatch) {
    const label = stripParentheticalNotes(workerDoneMatch[1]!);
    if (!label || /^Worktree\s*[AB]$/i.test(label) || /^隔离\s*Worktree$/i.test(label)) {
      return '已完成负责模块';
    }
    return `已完成「${truncateText(label, 24)}」`;
  }

  // Native step progress forwarded from update_steps / update_plan
  const planStepMatch = s.match(/^(?:进度|步骤)\s*[:：]\s*(.+)$/);
  if (planStepMatch) {
    return truncateText(ensurePresentProgressive(planStepMatch[1]!), 38);
  }
  const nativePlanMatch = s.match(/正在执行「([^」]+)」/);
  if (nativePlanMatch) {
    return truncateText(ensurePresentProgressive(nativePlanMatch[1]!), 38);
  }
  if (/^步骤计划已更新/.test(s)) {
    return null;
  }

  // Failover / rescue notices
  if (/额度已达上限/.test(s)) {
    return truncateText(stripParentheticalNotes(s), 44);
  }
  if (/遇到网络\/代理异常/.test(s)) {
    return '正在排查网络异常并尝试恢复';
  }
  if (/已修复本机代理环境/.test(s)) {
    return '已恢复网络环境，继续执行任务';
  }

  // Reasoning/analysis summaries from Codex
  const analysisMatch = s.match(/^分析\s*[:：]\s*(.+)$/);
  if (analysisMatch) {
    const cleaned = analysisMatch[1]!
      .replace(/[`*_#]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) return null;
    return truncateText(ensurePresentProgressive(cleaned), 40);
  }

  // File editing / writing
  const editMatch = s.match(/^(?:编辑文件|edit_file|write_file|写入文件)\s*[:：]\s*(.+)$/i);
  if (editMatch) {
    const fileTarget = extractMeaningfulFilePath(editMatch[1]!) || editMatch[1]!.split(',')[0]!.trim();
    const described = describeTargetFile(fileTarget);
    return described ? `正在修改 ${described}` : '正在修改代码文件';
  }
  if (/写入文件变更|fileChange/i.test(s)) {
    return '正在写入代码变更';
  }

  // File reading / inspecting
  const readMatch = s.match(/^(?:读取文件|read_file|读取|view_file)\s*[:：]?\s*(.+)$/i);
  if (readMatch) {
    const fileTarget = extractMeaningfulFilePath(readMatch[1]!) || readMatch[1]!.trim();
    const described = describeTargetFile(fileTarget);
    return described ? `正在查看 ${described}` : '正在查阅项目代码';
  }

  // Web / codebase search
  const searchMatch = s.match(/^(?:检索|search_web|grep_search)\s*[:：]\s*(.+)$/i);
  if (searchMatch) {
    return `正在检索 ${truncateText(searchMatch[1]!.trim(), 24)}`;
  }
  if (/^网页检索$/.test(s)) {
    return '正在检索参考资料';
  }

  // Shell commands that passed the scaffolding noise filter
  if (isCommandLikeText(s)) {
    const cmd = unwrapShellCommand(s);
    const target = extractMeaningfulFilePath(cmd);
    if (MEANINGFUL_EDIT_CMD_RE.test(cmd)) {
      return target ? `正在修改 ${describeTargetFile(target)}` : '正在修改代码文件';
    }
    if (MEANINGFUL_TEST_RE.test(cmd)) {
      return target && /\.test\./i.test(target)
        ? `正在运行 ${describeTargetFile(target)}`
        : '正在运行测试校验';
    }
    if (target) {
      return `正在排查 ${describeTargetFile(target)}`;
    }
    return null;
  }

  // Explicit test label (e.g. unit test fixture '执行单元测试')
  if (/执行单元测试|运行测试/.test(s)) {
    return '正在运行单元测试';
  }

  // External / MCP tools
  const toolMatch = s.match(/^(?:调用工具|(?:Antigravity|Claude|WorkBuddy)\s+调用(?:工具)?)\s*[:：]?\s*(.+)$/i);
  if (toolMatch) {
    const tool = toolMatch[1]!.trim();
    if (/^(?:read_file|view_file)$/i.test(tool)) return '正在查阅项目代码';
    if (/^(?:edit_file|write_file|replace_file_content|multi_replace_file_content)$/i.test(tool)) {
      return '正在修改代码文件';
    }
    if (/^(?:grep_search|search_web|find_by_name)$/i.test(tool)) return '正在检索代码与资料';
    if (/^run_command$/i.test(tool)) return null;
    return `正在调用 ${truncateText(tool, 24)}`;
  }

  if (isScaffoldingNoise(s)) {
    return null;
  }

  return truncateText(stripParentheticalNotes(s), 44) || null;
}

function parseChecklistAgentEntry(
  title: string,
): { agentKey: string; roleLabel?: string; isManager?: boolean } | null {
  const s = title.trim();
  const mgr = s.match(/^本机\s*Manager\s*[（(]([a-z0-9_-]+)[）)]/i);
  if (mgr) {
    return { agentKey: normalizeAgentKey(mgr[1]), isManager: true };
  }

  const workerDot = s.match(/^([a-z0-9_-]+)\s*·\s*(.+)$/i);
  if (workerDot) {
    const key = normalizeAgentKey(workerDot[1]);
    if (KNOWN_AGENT_KEYS.has(key.replace(/-worker-[ab]$/, ''))) {
      const rawRole = stripParentheticalNotes(workerDot[2]!);
      const isGeneric = /^Worktree\s*[AB]$/i.test(rawRole) || /^隔离\s*Worktree$/i.test(rawRole);
      return {
        agentKey: key,
        roleLabel: isGeneric ? undefined : truncateText(rawRole, 28),
      };
    }
  }
  return null;
}

function mapChecklistStatus(status: string): AgentVisualStatus {
  if (status === 'done') return 'done';
  if (status === 'failed') return 'failed';
  if (status === 'in_progress') return 'running';
  return 'pending';
}

export function formatRawTechnicalLine(raw: string): string {
  return raw
    .trim()
    .replace(/Codex 执行 (?:userMessage|agentMessage|reasoning)[；;、,\s]*/gi, '')
    .replace(/Codex 执行 commandExecution/gi, '执行命令')
    .replace(/Codex 执行 fileChange/gi, '写入文件变更')
    .replace(/\/bin\/(?:z?sh|bash)\s+-lc\s+/g, '')
    .trim();
}

function resultPreview(markdown: string): string {
  const lines = markdown.replace(/(?:```|~~~)[\s\S]*?(?:```|~~~|$)/g, '').split('\n');
  for (const line of lines) {
    if (/^\s*#/.test(line)) continue;
    const text = line.replace(/^\s*(?:#+\s*|[-*+]\s+|\d+[.)、]\s*)/, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*`]/g, '').trim();
    if (!text || /^(?:已完成|完成|总结|任务总结|修改内容|已完成分配模块处理。|变更|结果|本次修改|执行结果)[：:。！!]*$/.test(text)
      || /[：:]$|^[-|>]/.test(text)) continue;
    return truncateText(text.split('。')[0]!, 68);
  }
  return '';
}

export function currentTurnMilestones<T extends ProgressMilestoneInput>(status: string, milestones: T[]): T[] {
  let start = milestones.length;
  if (status === 'done' || status === 'failed' || status === 'parked') {
    while (start && milestones[start - 1]?.phase === 'completed') start--;
  }
  while (start && milestones[start - 1]?.phase !== 'completed') start--;
  return milestones.slice(start);
}

export function buildSemanticTaskProgress(
  task: ProgressTaskInput,
  milestones: ProgressMilestoneInput[],
  sessions: ProgressSessionInput[] = [],
): SemanticTaskProgress {
  const isLiveRunning = task.status === 'running' || task.status === 'waiting_hitl';
  const latestSessionAgent = sessions[sessions.length - 1]?.agentKind;
  const defaultAgentKey = normalizeAgentKey(latestSessionAgent || task.assignedAgent || 'unknown');

  const firstTs = milestones[0]?.createdAt ?? 0;
  const lastTs = milestones[milestones.length - 1]?.createdAt ?? firstTs;
  const durationSec =
    firstTs && lastTs >= firstTs ? Math.max(1, Math.round((lastTs - firstTs) / 1000)) : 0;

  const agentOrder: string[] = [];
  const agentMap = new Map<
    string,
    {
      agentKey: string;
      agentLabel: string;
      roleLabel?: string;
      status: AgentVisualStatus;
      latestSemantic?: string;
      recentHighlights: string[];
      checklist: ProgressChecklistItem[];
      updatedAt?: number;
      hasExplicitActivity: boolean;
    }
  >();

  const ensureAgent = (agentKey: string) => {
    const key = normalizeAgentKey(agentKey);
    let rec = agentMap.get(key);
    if (!rec) {
      rec = {
        agentKey: key,
        agentLabel: formatSemanticAgentName(key),
        status: 'running',
        recentHighlights: [],
        checklist: [],
        hasExplicitActivity: false,
      };
      agentMap.set(key, rec);
      agentOrder.push(key);
    }
    return rec;
  };

  const pushHighlight = (rec: ReturnType<typeof ensureAgent>, phrase: string, ts?: number) => {
    if (!phrase) return;
    rec.latestSemantic = phrase;
    rec.hasExplicitActivity = true;
    if (ts) rec.updatedAt = ts;
    if (rec.recentHighlights[rec.recentHighlights.length - 1] !== phrase) {
      rec.recentHighlights.push(phrase);
      if (rec.recentHighlights.length > 4) {
        rec.recentHighlights.shift();
      }
    }
  };

  const technicalLogs: TechnicalLogEntry[] = [];
  let semanticStepCount = 0;
  let filteredNoiseCount = 0;

  for (const m of milestones) {
    // Skip verbose final completed markdown echo in trace
    if (!isLiveRunning && m.phase === 'completed' && m.summaryText.startsWith('任务已完成：')) {
      continue;
    }

    const parts = splitAggregatedMilestoneText(m.summaryText);
    const hasCollaborativeChecklist =
      Array.isArray(m.checklist) &&
      m.checklist.some((c) => parseChecklistAgentEntry(c.title) !== null);

    // 1. Extract structured checklist attribution first (highest semantic clarity)
    if (Array.isArray(m.checklist) && m.checklist.length > 0) {
      if (hasCollaborativeChecklist) {
        const parsedEntries = m.checklist
          .map((item) => ({ item, parsed: parseChecklistAgentEntry(item.title) }))
          .filter((x): x is { item: ProgressChecklistItem; parsed: NonNullable<ReturnType<typeof parseChecklistAgentEntry>> } => x.parsed !== null);
        const workerKeys = new Set(
          parsedEntries.filter((x) => !x.parsed.isManager).map((x) => x.parsed.agentKey),
        );
        for (const { item, parsed } of parsedEntries) {
          const rec = ensureAgent(parsed.agentKey);
          if (parsed.roleLabel) {
            rec.roleLabel = parsed.roleLabel;
          }
          if (!parsed.isManager) {
            if (!parsed.roleLabel && rec.roleLabel === '协同任务拆解') rec.roleLabel = undefined;
            rec.status = mapChecklistStatus(item.status);
          } else {
            if (!workerKeys.has(parsed.agentKey)) {
              rec.status = mapChecklistStatus(item.status);
              if (!rec.roleLabel) rec.roleLabel = '协同任务拆解';
            }
            if (item.status === 'in_progress' && !rec.latestSemantic) {
              pushHighlight(rec, '正在分析项目结构并拆解协同任务', m.createdAt);
            }
          }
          if (m.createdAt) rec.updatedAt = m.createdAt;
        }
      } else {
        const rec = ensureAgent(extractAgentAttribution(m.summaryText, defaultAgentKey).agentKey);
        rec.checklist = m.checklist.map((item) => ({
          title: stripParentheticalNotes(item.title),
          status: item.status,
        }));
        const activeStep = rec.checklist.find((item) => item.status === 'in_progress');
        if (activeStep?.title) {
          pushHighlight(rec, ensurePresentProgressive(activeStep.title), m.createdAt);
          semanticStepCount += 1;
        }
      }
    }

    // 2. Process milestone text items for both semantic feed and technical log
    for (const part of parts) {
      const attr = extractAgentAttribution(part, defaultAgentKey);
      const formattedRaw = formatRawTechnicalLine(part);
      const noise = isScaffoldingNoise(attr.body);

      if (formattedRaw) {
        technicalLogs.push({
          id: m.id,
          phase: m.phase,
          agentKey: attr.agentKey,
          agentLabel: formatSemanticAgentName(attr.agentKey),
          text: formattedRaw,
          isNoise: noise,
          checklist: parts.length === 1 && m.checklist ? m.checklist : undefined,
          createdAt: m.createdAt,
        });
      }

      if (noise) {
        filteredNoiseCount += 1;
        continue;
      }

      // Parse parallel workers announced in Manager milestone e.g. （codex + antigravity）
      const parallelMatch = attr.body.match(/[（(]([a-z0-9_-]+)\s*\+\s*([a-z0-9_-]+)[）)]/i);
      if (parallelMatch) {
        ensureAgent(parallelMatch[1]!);
        ensureAgent(parallelMatch[2]!);
      }

      // Worker status comes from the checklist, even for legacy failure events labelled 已执行完毕.
      if (hasCollaborativeChecklist && !attr.isManager) continue;
      if (m.phase === 'completed') continue;
      const semantic = describeSemanticAction(attr.body, m.phase);
      if (semantic) {
        const rec = ensureAgent(attr.agentKey);
        pushHighlight(rec, semantic, m.createdAt);
        semanticStepCount += 1;
        if (/已执行完毕$/.test(attr.body)) {
          rec.status = 'done';
        } else if (m.phase === 'hitl') {
          rec.status = 'waiting_hitl';
        }
      }
    }
  }

  const results = new Map<string, string>();
  if (task.status === 'done' || task.status === 'failed') {
    const summary = task.finalSummaryMd || '';
    const sections = summary.split(/^#### [12]\. ([\w-]+) · .*$/gm);
    if (sections.length > 1) {
      for (let i = 1; i < sections.length; i += 2) {
        const key = normalizeAgentKey(sections[i]);
        ensureAgent(key);
        results.set(key, resultPreview(sections[i + 1] || ''));
      }
    } else if (agentOrder.length <= 1 && !task.collaborative) {
      if (!agentOrder.length) ensureAgent(defaultAgentKey);
      results.set(agentOrder[0]!, resultPreview(summary));
    }
  }

  if (!agentOrder.length) ensureAgent(defaultAgentKey);
  const agents: AgentSemanticState[] = agentOrder.map((key) => {
    const rec = agentMap.get(key)!;
    let status: AgentVisualStatus = rec.status;
    if (task.status === 'done' && status !== 'failed') {
      status = 'done';
    } else if (task.status === 'failed' && status === 'running') {
      status = 'failed';
    } else if (task.status === 'waiting_hitl' && status === 'running') {
      status = 'waiting_hitl';
    } else if ((task.status === 'parked' || task.status === 'queued_offline') && status === 'running') {
      status = 'pending';
    }

    const completed = rec.checklist.filter((item) => item.status === 'done').map((item) => item.title);
    const active = rec.checklist.find((item) => item.status === 'in_progress')?.title;
    const target = rec.roleLabel || task.title || '';
    const result = results.get(key);
    let headline = active ? ensurePresentProgressive(active) : rec.latestSemantic || '';
    if (status === 'waiting_hitl') {
      headline = '等待你确认操作';
    } else if (status === 'done') {
      headline = result || (rec.roleLabel ? `已完成「${rec.roleLabel}」`
        : completed.length ? `已完成 · ${completed.at(-1)}`
        : target ? `已完成「${target}」` : '已完成');
    } else if (status === 'failed') {
      headline = target ? `处理「${target}」时中断` : '执行中断';
    } else if (status === 'pending') {
      headline = task.status === 'queued_offline' ? '等待客户端上线'
        : task.status === 'parked' ? '任务已暂停' : `待开始 · ${target}`;
    } else if (completed.length && rec.checklist.every((item) => ['done', 'skipped'].includes(item.status))) {
      headline = '等待执行结果';
    } else if (!headline || (rec.roleLabel && headline.includes('正在协同推进'))) {
      headline = target ? `正在推进「${target}」` : '正在准备执行';
    }

    return {
      agentKey: rec.agentKey,
      agentLabel: rec.agentLabel,
      roleLabel: rec.roleLabel,
      status,
      headline,
      completed: completed.filter((step) => step && !headline.includes(step)),
      recentHighlights: rec.recentHighlights.slice(-3),
      checklist: rec.checklist,
      updatedAt: rec.updatedAt,
    };
  });

  // Derive top-level single-line headline for the live card header
  let topHeadline = '正在唤醒客户端执行…';
  if (task.status === 'waiting_hitl') {
    topHeadline = '等待你确认操作';
  } else if (task.status === 'done') {
    topHeadline =
      agents.length > 1
        ? `${agents.map((a) => a.agentLabel).join('、')} 已完成协同处理`
        : `${agents[0]!.agentLabel} 已完成处理`;
  } else if (task.status === 'failed') {
    topHeadline = '任务执行中断';
  } else if (agents.length > 1) {
    const activeAgents = agents.filter((a) => a.status === 'running' || a.status === 'waiting_hitl');
    if (activeAgents.length > 1) {
      topHeadline = `${activeAgents.map((a) => a.agentLabel).join(' 与 ')} 正在并行处理`;
    } else if (activeAgents.length === 1) {
      topHeadline = `${activeAgents[0]!.agentLabel}：${activeAgents[0]!.headline}`;
    } else {
      topHeadline = `${agents[0]!.agentLabel}：${agents[0]!.headline}`;
    }
  } else if (agents.length === 1) {
    topHeadline = `${agents[0]!.agentLabel}：${agents[0]!.headline}`;
  }

  return {
    headline: topHeadline,
    agents,
    technicalLogs,
    semanticStepCount,
    rawLogCount: technicalLogs.length,
    filteredNoiseCount,
    durationSec,
  };
}

interface ReportMessage {
  messageId: string;
  createdAt: number;
  contentMd: string;
  meta: Record<string, unknown> | null;
}

export interface TaskReport {
  key: string;
  label: string;
  preview: string;
  points: string[];
  markdown: string;
}

function confirmedPoints(milestones: ProgressMilestoneInput[], agent?: string | null): string[] {
  const points = new Set<string>();
  for (const m of milestones) {
    const owner = extractAgentAttribution(m.summaryText, agent || 'unknown');
    for (const item of m.checklist ?? []) {
      if (item.status !== 'done') continue;
      const worker = parseChecklistAgentEntry(item.title);
      const name = worker?.agentKey || owner.agentKey;
      const title = worker?.isManager ? '拆解任务' : worker?.roleLabel || item.title.trim();
      if (title) points.add(`${name === 'unknown' ? '' : formatSemanticAgentName(name) + ' · '}已完成 · ${title}`);
    }
    if (m.phase !== 'activity' && m.phase !== 'plan_updated') continue;
    for (const part of splitAggregatedMilestoneText(m.summaryText)) {
      const { agentKey, body } = extractAgentAttribution(part, owner.agentKey);
      if (!/^(?:关键结论|结论|已确认|已定位|已查明|根因|验证通过|验证失败|已修复|发现问题|阻塞原因)/.test(body)) continue;
      const conclusion = body.replace(/^关键结论\s*[·：:]\s*/, '');
      points.add(agentKey === 'unknown' ? conclusion : `${formatSemanticAgentName(agentKey)} · ${conclusion}`);
    }
  }
  return [...points];
}

// Results live in the task thread. The conversation only stores dispatch links.
// Use Hub timestamps for links and milestone IDs for client events (device clocks can differ).
export function buildTaskReports(
  task: ProgressTaskInput,
  links: ReportMessage[],
  results: ReportMessage[],
  milestones: ProgressMilestoneInput[],
): Map<string, TaskReport[]> {
  const groups = new Map<string, TaskReport[]>();
  if (!links.length) return groups;
  const latest = links[links.length - 1]!;
  const append = (link: ReportMessage, report: Omit<TaskReport, 'key'>) => {
    const group = groups.get(link.messageId) ?? [];
    group.push({ ...report, key: `${link.messageId}-${group.length}` });
    groups.set(link.messageId, group);
  };
  let cursor = 0;
  let linkIndex = 0;
  for (const result of results) {
    while (linkIndex + 1 < links.length && links[linkIndex + 1]!.createdAt <= result.createdAt) linkIndex++;
    const boundary = result.meta?.milestoneId;
    const end = milestones.findIndex((m, i) => i >= cursor && (typeof boundary === 'number'
      ? m.id === boundary
      : m.phase === 'completed' && /^任务已完成|^任务结束/.test(m.summaryText)));
    const agent = typeof result.meta?.agent === 'string' ? result.meta.agent : task.assignedAgent;
    const points = end < 0 ? [] : confirmedPoints(milestones.slice(cursor, end), agent);
    if (end >= 0) cursor = end + 1;
    const status = result.meta?.status;
    append(links[linkIndex]!, {
      label: status === 'failed' ? '执行中断' : status === 'parked' ? '已暂停' : '本轮结果',
      preview: resultPreview(result.contentMd) || points.at(-1) || task.title || '查看详情',
      points,
      markdown: result.contentMd,
    });
  }
  const remaining = milestones.slice(cursor);
  const points = confirmedPoints(remaining, task.assignedAgent);
  const terminal = task.status === 'done' || task.status === 'failed' || task.status === 'parked';
  const summary = terminal && task.finalSummaryMd && results.at(-1)?.contentMd !== task.finalSummaryMd
    ? task.finalSummaryMd : '';
  if (summary || points.length) {
    append(latest, {
      label: summary ? (task.status === 'failed' ? '执行中断' : task.status === 'parked' ? '已暂停' : '本轮结果') : '关键进展',
      preview: resultPreview(summary) || points.at(-1) || task.title || '查看详情',
      points,
      markdown: summary,
    });
  }
  return groups;
}
