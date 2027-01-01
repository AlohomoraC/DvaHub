type MemoryTier = 'L0' | 'L1';
type MemoryGroup = 'global' | 'project' | 'domain';
type MemoryEpisodeSource = 'strong' | 'idle' | 'feedback' | 'manual' | 'system';
type EvoTabId = 'timeline' | 'library' | 'governance';

interface MemoryEntry {
  entryId: string;
  doc: string;
  tier: MemoryTier;
  group: MemoryGroup;
  scopeKey: string;
  scopeLabel: string;
  lineIndex: number;
  text: string;
  kind: 'communication' | 'engineering' | 'mapping' | 'pitfall';
  ruleKey: string;
  hits: number;
  protected: boolean;
}

interface MemoryDocGroup {
  doc: string;
  tier: MemoryTier;
  group: MemoryGroup;
  scopeKey: string;
  label: string;
  projectId?: string;
  bytes: number;
  entries: MemoryEntry[];
}

interface MemoryEpisodeRecord {
  id: string;
  at: string;
  action: string;
  source: MemoryEpisodeSource;
  doc: string;
  tier: MemoryTier;
  group: MemoryGroup;
  scopeKey: string;
  scopeLabel: string;
  kind?: string;
  key?: string;
  text?: string;
  previous?: string;
  threadId?: string;
  threadTitle?: string;
  taskId?: string;
  taskTitle?: string;
  fromDoc?: string;
  toDoc?: string;
}

interface MemorySummaryStats {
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

interface MemoryOverviewResponse {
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
  projects: Array<{ projectId: string; name: string; machineId: string }>;
}

const BASE_PATH = location.pathname
  .replace(/\/(?:memory\.html|memory|index\.html)\/?$/, '')
  .replace(/\/+$/, '');
const sessionToken = localStorage.getItem('dva_session_token') || '';

function apiUrl(route: string): string {
  return `${BASE_PATH}${route.startsWith('/') ? route : `/${route}`}`;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatKb(bytes: number): string {
  const kb = bytes / 1024;
  return kb >= 10 ? kb.toFixed(1) : kb.toFixed(2).replace(/\.?0+$/, '') || '0';
}

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts) || ts <= 0) return '刚刚';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  if (diffSec < 7 * 86400) return `${Math.floor(diffSec / 86400)} 天前`;
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

function formatClock(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

const SOURCE_LABELS: Record<MemoryEpisodeSource, string> = {
  strong: '强信号',
  idle: '静默归纳',
  feedback: '任务复盘',
  manual: '手动治理',
  system: '自动调度',
};

const ACTION_LABELS: Record<string, string> = {
  add: '新增',
  replace: '覆盖',
  demote: '降级',
  promote: '升级',
  edit: '编辑',
  delete: '删除',
  clear: '清空',
  cleanup: '清理',
  reset: '重置',
};

const KIND_LABELS: Record<string, string> = {
  communication: '沟通',
  engineering: '工程',
  mapping: '映射',
  pitfall: '避坑',
};

function isMobileViewport(): boolean {
  return window.matchMedia('(max-width: 680px)').matches;
}

async function apiFetch(route: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers || {});
  if (sessionToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${sessionToken}`);
  }
  return fetch(apiUrl(route), {
    ...init,
    headers,
    credentials: 'same-origin',
  });
}

// ============================================================================
// Page State
// ============================================================================

let overviewData: MemoryOverviewResponse | null = null;
let activeTab: EvoTabId = 'timeline';
let timelineSourceFilter: string = 'all';
let timelineActionFilter: string = 'all';
let libSearchQuery = '';
let libTagFilter = 'all';
let govTierFilter: 'all' | 'l0' | 'project' | 'domain' = 'all';
let addTargetMode: 'l0' | 'l1_project' | 'l1_domain' = 'l0';
let editingEntryKey: string | null = null;
let pendingDemoteEntry: MemoryEntry | null = null;
let bannerTimer: number | null = null;
let eventSource: EventSource | null = null;

function entryDomKey(entry: Pick<MemoryEntry, 'doc' | 'lineIndex' | 'text'>): string {
  return `${entry.doc}::${entry.lineIndex}::${entry.text}`;
}

function getAllEntries(): MemoryEntry[] {
  if (!overviewData) return [];
  return [
    ...overviewData.l0.entries,
    ...overviewData.l1Projects.flatMap((g) => g.entries),
    ...overviewData.l1Domains.flatMap((g) => g.entries),
  ];
}

function findEntryByKey(key: string): MemoryEntry | undefined {
  return getAllEntries().find((e) => entryDomKey(e) === key);
}

function showBanner(message: string, tone: 'info' | 'ok' | 'error' = 'info'): void {
  const el = document.getElementById('evo-banner');
  if (!el) return;
  if (bannerTimer !== null) {
    window.clearTimeout(bannerTimer);
    bannerTimer = null;
  }
  el.textContent = message;
  el.className = `evo-banner${tone === 'error' ? ' is-error' : tone === 'ok' ? ' is-ok' : ''}`;
  el.hidden = false;
  if (tone !== 'error') {
    bannerTimer = window.setTimeout(() => {
      el.hidden = true;
    }, 3200);
  }
}

function clearBanner(): void {
  const el = document.getElementById('evo-banner');
  if (el) el.hidden = true;
}

// ============================================================================
// Dialog Helpers (Modern Web Guidance Native Modal + closedby Fallback)
// ============================================================================

function installDialogClosedByFallback(): void {
  if ('closedBy' in HTMLDialogElement.prototype) return;
  const outside = (e: PointerEvent, dialog: HTMLDialogElement) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog[closedby="any"]')) {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = outside(e, dialog);
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && outside(e, dialog)) dialog.close();
    });
  }
}

function openConfirmDialog(title: string, description: string, confirmLabel: string): Promise<boolean> {
  const dlg = document.getElementById('evo-confirm-dialog') as HTMLDialogElement | null;
  const titleEl = document.getElementById('evo-confirm-title');
  const descEl = document.getElementById('evo-confirm-desc');
  const okBtn = document.getElementById('btn-evo-confirm-ok');
  if (!dlg || !titleEl || !descEl || !okBtn) {
    return Promise.resolve(false);
  }
  titleEl.textContent = title;
  descEl.textContent = description;
  okBtn.textContent = confirmLabel;
  dlg.returnValue = '';

  return new Promise<boolean>((resolve) => {
    const onClose = () => {
      const accepted = dlg.returnValue === 'confirm';
      dlg.returnValue = '';
      resolve(accepted);
    };
    dlg.addEventListener('close', onClose, { once: true });
    dlg.showModal();
  });
}

function openDemoteDialog(entry: MemoryEntry): void {
  const dlg = document.getElementById('evo-demote-dialog') as HTMLDialogElement | null;
  const preview = document.getElementById('evo-demote-preview');
  const groupSel = document.getElementById('evo-demote-group') as HTMLSelectElement | null;
  const domainLabel = document.getElementById('evo-demote-domain-label');
  const projectLabel = document.getElementById('evo-demote-project-label');
  const domainSel = document.getElementById('evo-demote-domain') as HTMLSelectElement | null;
  const projectInp = document.getElementById('evo-demote-project') as HTMLInputElement | null;
  if (!dlg || !preview || !groupSel || !domainLabel || !projectLabel) return;

  pendingDemoteEntry = entry;
  preview.textContent = `将规则「${entry.text}」从 L0 全局铁律降级至 L1 按需加载。`;
  groupSel.value = 'domain';
  if (domainSel) domainSel.value = '';
  if (projectInp) projectInp.value = '';
  domainLabel.hidden = false;
  projectLabel.hidden = true;
  dlg.showModal();
}

// ============================================================================
// Tab Switching
// ============================================================================

function selectTab(tab: EvoTabId, syncUrl: boolean = true): void {
  activeTab = tab;
  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-evo-tab]'));
  for (const btn of tabs) {
    const isSelected = btn.dataset.evoTab === tab;
    btn.setAttribute('aria-selected', isSelected ? 'true' : 'false');
    btn.toggleAttribute('focusgroupstart', isSelected);
  }
  const panelMap: Record<EvoTabId, string> = {
    timeline: 'panel-timeline',
    library: 'panel-library',
    governance: 'panel-governance',
  };
  for (const [key, panelId] of Object.entries(panelMap)) {
    const panel = document.getElementById(panelId);
    if (!panel) continue;
    const isSelected = key === tab;
    panel.hidden = !isSelected;
    if (isSelected) panel.setAttribute('tabindex', '0');
    else panel.removeAttribute('tabindex');
  }

  if (syncUrl) {
    const url = new URL(location.href);
    if (tab === 'timeline') url.searchParams.delete('tab');
    else url.searchParams.set('tab', tab);
    history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  }
}

// ============================================================================
// Rendering
// ============================================================================

function renderOverviewKpis(summary: MemorySummaryStats): void {
  const pct = Math.min(100, Math.round((summary.l0Bytes / Math.max(1, summary.l0MaxBytes)) * 100));
  const toneClass = pct >= 90 ? ' is-danger' : pct >= 70 ? ' is-warn' : '';

  const kpiL0Value = document.getElementById('kpi-l0-value');
  const kpiL0Pct = document.getElementById('kpi-l0-pct');
  const kpiL0Fill = document.getElementById('kpi-l0-fill') as HTMLElement | null;
  if (kpiL0Value) kpiL0Value.textContent = `${formatKb(summary.l0Bytes)} / ${formatKb(summary.l0MaxBytes)} KB`;
  if (kpiL0Pct) kpiL0Pct.textContent = `${pct}%`;
  if (kpiL0Fill) {
    kpiL0Fill.style.inlineSize = `${pct}%`;
    kpiL0Fill.className = `evo-kpi-fill${toneClass}`;
  }

  const kpiRulesValue = document.getElementById('kpi-rules-value');
  const kpiRulesSub = document.getElementById('kpi-rules-sub');
  if (kpiRulesValue) kpiRulesValue.textContent = String(summary.totalRules);
  if (kpiRulesSub) {
    kpiRulesSub.textContent = `L0 ${summary.l0Count} · 项目 ${summary.l1ProjectCount} · 领域 ${summary.l1DomainCount}`;
  }

  const kpi7dValue = document.getElementById('kpi-7d-value');
  const kpi7dSub = document.getElementById('kpi-7d-sub');
  if (kpi7dValue) kpi7dValue.textContent = String(summary.recent7dEvents);
  if (kpi7dSub) kpi7dSub.textContent = `累计 ${summary.totalEvents} 次变更`;

  // Sync Library L0 capacity bar
  const libMeta = document.getElementById('lib-l0-meta');
  const libHealth = document.getElementById('lib-l0-health');
  const libProgress = document.getElementById('lib-l0-progress') as HTMLProgressElement | null;
  const libFill = document.getElementById('lib-l0-fill') as HTMLElement | null;
  if (libMeta) {
    libMeta.textContent = `${summary.l0Bytes} / ${summary.l0MaxBytes} B · 剩余 ${Math.max(0, summary.l0MaxBytes - summary.l0Bytes)} B`;
  }
  if (libHealth) {
    libHealth.textContent = pct >= 90 ? '接近上限' : pct >= 70 ? '水位偏高' : '健康';
    libHealth.className = `evo-health-badge${toneClass}`;
  }
  if (libProgress) {
    libProgress.max = summary.l0MaxBytes;
    libProgress.value = Math.min(summary.l0Bytes, summary.l0MaxBytes);
    libProgress.textContent = `${pct}%`;
  }
  if (libFill) {
    libFill.style.inlineSize = `${pct}%`;
    libFill.className = `evo-capacity-fill${toneClass}`;
  }
}

function renderDiffMarkup(ep: MemoryEpisodeRecord): string {
  const hasPrev = Boolean(ep.previous && ep.previous.trim());
  const hasNew = Boolean(ep.text && ep.text.trim());
  const lines: string[] = [];

  if (ep.action === 'demote') {
    const lineText = ep.text || ep.previous || '';
    if (lineText) {
      lines.push(
        `<div class="evo-diff-line is-move"><span class="evo-diff-sign">↓</span><span>${escapeHtml(lineText)}</span></div>`,
      );
    }
  } else if (ep.action === 'promote') {
    const lineText = ep.text || ep.previous || '';
    if (lineText) {
      lines.push(
        `<div class="evo-diff-line is-new"><span class="evo-diff-sign">↑</span><span>${escapeHtml(lineText)}</span></div>`,
      );
    }
  } else {
    if (hasPrev) {
      lines.push(
        `<div class="evo-diff-line is-old"><span class="evo-diff-sign">-</span><span>${escapeHtml(ep.previous!)}</span></div>`,
      );
    }
    if (hasNew) {
      lines.push(
        `<div class="evo-diff-line is-new"><span class="evo-diff-sign">+</span><span>${escapeHtml(ep.text!)}</span></div>`,
      );
    }
  }

  if (lines.length === 0) {
    return `<div class="evo-diff-box"><div class="evo-diff-line"><span class="evo-diff-sign">·</span><span>${escapeHtml(ep.doc)}</span></div></div>`;
  }

  const combinedLen = (ep.previous?.length ?? 0) + (ep.text?.length ?? 0);
  const foldThreshold = isMobileViewport() ? 68 : 150;
  const diffHtml = `<div class="evo-diff-box">${lines.join('')}</div>`;

  if (combinedLen > foldThreshold) {
    const previewText = (ep.text || ep.previous || '').slice(0, 56);
    return `<details class="evo-diff-fold">
      <summary><span class="evo-diff-preview">${escapeHtml(previewText)}${(ep.text || ep.previous || '').length > 56 ? '…' : ''}</span></summary>
      <div class="evo-diff-fold-body">${diffHtml}</div>
    </details>`;
  }
  return diffHtml;
}

function renderTimeline(): void {
  const container = document.getElementById('evo-timeline-list');
  if (!container || !overviewData) return;

  const filtered = overviewData.episodes.filter((ep) => {
    if (timelineSourceFilter !== 'all' && ep.source !== timelineSourceFilter) return false;
    if (timelineActionFilter !== 'all' && ep.action !== timelineActionFilter) return false;
    return true;
  });

  if (filtered.length === 0) {
    container.innerHTML = `<div class="evo-empty-card">
      <p class="evo-empty-title">暂无匹配的进化节点</p>
      <p class="evo-empty-desc">在对话中表达长期偏好、纠偏或手动编辑规则后，这里会自动沉淀变更轨迹。</p>
    </div>`;
    return;
  }

  container.innerHTML = filtered
    .map((ep) => {
      const sourceLabel = SOURCE_LABELS[ep.source] || ep.source;
      const actionLabel = ACTION_LABELS[ep.action] || ep.action;
      const scopeTag =
        ep.tier === 'L0'
          ? 'L0 全局'
          : ep.group === 'project'
            ? `项目 · ${ep.scopeLabel}`
            : `领域 · ${ep.scopeLabel}`;
      const relTime = formatRelativeTime(ep.at);
      const exactClock = formatClock(ep.at);
      const timeDisplay = exactClock && relTime !== exactClock ? `${relTime} · ${exactClock}` : relTime;

      const links: string[] = [];
      if (ep.threadId) {
        const href = apiUrl(`/?thread=${encodeURIComponent(ep.threadId)}`);
        const label = ep.threadTitle ? `对话 · ${ep.threadTitle}` : '查看关联对话';
        links.push(`<a class="evo-source-link" href="${escapeHtml(href)}">${escapeHtml(label)} ↗</a>`);
      }
      if (ep.taskId) {
        const href = apiUrl(`/?task=${encodeURIComponent(ep.taskId)}`);
        const label = ep.taskTitle ? `任务 · ${ep.taskTitle}` : '查看关联任务';
        links.push(`<a class="evo-source-link" href="${escapeHtml(href)}">${escapeHtml(label)} ↗</a>`);
      }

      return `<article class="evo-timeline-item" data-episode-id="${escapeHtml(ep.id)}">
        <div class="evo-rail" aria-hidden="true">
          <span class="evo-rail-dot is-${escapeHtml(ep.action)}"></span>
          <span class="evo-rail-line"></span>
        </div>
        <div class="evo-node-card">
          <div class="evo-node-head">
            <div class="evo-node-badges">
              <span class="evo-badge is-action-${escapeHtml(ep.action)}">${escapeHtml(actionLabel)}</span>
              <span class="evo-badge">${escapeHtml(sourceLabel)}</span>
              <span class="evo-badge">${escapeHtml(scopeTag)}</span>
            </div>
            <time class="evo-node-time" datetime="${escapeHtml(ep.at)}">${escapeHtml(timeDisplay)}</time>
          </div>
          ${renderDiffMarkup(ep)}
          ${links.length ? `<div class="evo-node-links">${links.join('')}</div>` : ''}
        </div>
      </article>`;
    })
    .join('');
}

function renderRuleCard(entry: MemoryEntry): string {
  const key = entryDomKey(entry);
  const isEditing = editingEntryKey === key;
  const kindLabel = KIND_LABELS[entry.kind] || entry.kind;
  const tierLabel = entry.tier === 'L0' ? 'L0 全局' : entry.group === 'project' ? `项目 · ${entry.scopeLabel}` : `领域 · ${entry.scopeLabel}`;
  const moveLabel = entry.tier === 'L0' ? '降级至 L1' : '升级至 L0';
  const moveAction = entry.tier === 'L0' ? 'demote' : 'promote';

  if (isEditing) {
    return `<article class="evo-rule-card is-editing" data-entry-key="${escapeHtml(key)}">
      <div class="evo-rule-meta">
        <span class="evo-badge">${escapeHtml(tierLabel)}</span>
        <span class="evo-badge">${escapeHtml(kindLabel)}</span>
      </div>
      <div class="evo-inline-editor">
        <textarea class="evo-textarea" data-edit-input="${escapeHtml(key)}" rows="2" maxlength="400">${escapeHtml(entry.text)}</textarea>
        <div class="evo-inline-editor-actions">
          <button type="button" class="evo-mini-btn" data-cancel-edit="1">取消</button>
          <button type="button" class="btn-primary evo-compact-btn" data-save-edit="${escapeHtml(key)}">保存</button>
        </div>
      </div>
    </article>`;
  }

  return `<article class="evo-rule-card" data-entry-key="${escapeHtml(key)}">
    <div class="evo-rule-top">
      <div class="evo-rule-meta">
        <span class="evo-badge">${escapeHtml(tierLabel)}</span>
        <span class="evo-badge">${escapeHtml(kindLabel)}</span>
        ${entry.hits > 1 ? `<span class="evo-badge">命中 ${entry.hits}</span>` : ''}
        ${entry.protected ? '<span class="evo-badge">保护</span>' : ''}
      </div>
      <div class="evo-rule-actions">
        <button type="button" class="evo-mini-btn" data-start-edit="${escapeHtml(key)}">编辑</button>
        <button type="button" class="evo-mini-btn" data-move-entry="${escapeHtml(key)}" data-move-dir="${moveAction}">${moveLabel}</button>
        <button type="button" class="evo-mini-btn is-danger" data-delete-entry="${escapeHtml(key)}">删除</button>
      </div>
    </div>
    <p class="evo-rule-text">${escapeHtml(entry.text)}</p>
  </article>`;
}

function renderLibraryTagFilters(): void {
  const bar = document.getElementById('lib-tag-filters');
  if (!bar || !overviewData) return;

  const chips: Array<{ id: string; label: string }> = [
    { id: 'all', label: '全部' },
    { id: 'l0', label: 'L0 全局铁律' },
  ];

  const seenProjectLabels = new Set<string>();
  for (const grp of overviewData.l1Projects) {
    const tagId = `project:${grp.scopeKey}`;
    seenProjectLabels.add(grp.scopeKey.toLowerCase());
    chips.push({ id: tagId, label: grp.label });
  }
  for (const proj of overviewData.projects) {
    if (seenProjectLabels.has(proj.projectId.toLowerCase())) continue;
    seenProjectLabels.add(proj.projectId.toLowerCase());
    chips.push({ id: `project:${proj.projectId}`, label: proj.name });
  }
  chips.push({ id: 'domains', label: 'L1 领域规范' });

  if (!chips.some((c) => c.id === libTagFilter)) {
    libTagFilter = 'all';
  }

  bar.innerHTML = chips
    .map(
      (c) =>
        `<button type="button" class="evo-filter-chip${libTagFilter === c.id ? ' is-active' : ''}" data-lib-tag="${escapeHtml(c.id)}">${escapeHtml(c.label)}</button>`,
    )
    .join('');
}

function matchesQuery(entry: MemoryEntry, query: string): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  return (
    entry.text.toLowerCase().includes(q) ||
    entry.scopeLabel.toLowerCase().includes(q) ||
    entry.scopeKey.toLowerCase().includes(q) ||
    (KIND_LABELS[entry.kind] || '').includes(q)
  );
}

function renderLibrary(): void {
  const container = document.getElementById('lib-groups-container');
  if (!container || !overviewData) return;

  renderLibraryTagFilters();

  const q = libSearchQuery.trim();
  const sections: string[] = [];

  // 1. L0 Global Iron Rules
  if (libTagFilter === 'all' || libTagFilter === 'l0') {
    const l0Filtered = overviewData.l0.entries.filter((e) => matchesQuery(e, q));
    if (l0Filtered.length > 0 || (!q && libTagFilter === 'l0')) {
      sections.push(`<section class="evo-layer-section">
        <div class="evo-layer-header">
          <h3 class="evo-layer-title">L0 全局铁律 <span class="evo-count-tag">${l0Filtered.length}</span></h3>
        </div>
        <div class="evo-cards-grid">
          ${
            l0Filtered.length
              ? l0Filtered.map(renderRuleCard).join('')
              : '<div class="evo-empty-card"><p class="evo-empty-desc">暂无 L0 全局规则</p></div>'
          }
        </div>
      </section>`);
    }
  }

  // 2. L1 Project Norms
  const isProjectTag = libTagFilter.startsWith('project:');
  if (libTagFilter === 'all' || isProjectTag) {
    const targetProjectScope = isProjectTag ? libTagFilter.slice('project:'.length).toLowerCase() : '';
    const matchingProjectGroups = overviewData.l1Projects.filter((g) => {
      if (!targetProjectScope) return true;
      return (
        g.scopeKey.toLowerCase() === targetProjectScope ||
        g.label.toLowerCase() === targetProjectScope ||
        (g.projectId || '').toLowerCase() === targetProjectScope
      );
    });
    const projectEntries = matchingProjectGroups.flatMap((g) => g.entries).filter((e) => matchesQuery(e, q));
    if (projectEntries.length > 0 || isProjectTag) {
      sections.push(`<section class="evo-layer-section">
        <div class="evo-layer-header">
          <h3 class="evo-layer-title">L1 项目规范 <span class="evo-count-tag">${projectEntries.length}</span></h3>
        </div>
        <div class="evo-cards-grid">
          ${
            projectEntries.length
              ? projectEntries.map(renderRuleCard).join('')
              : '<div class="evo-empty-card"><p class="evo-empty-desc">该项目暂无专属记忆规则</p></div>'
          }
        </div>
      </section>`);
    }
  }

  // 3. L1 Domain Norms
  if (libTagFilter === 'all' || libTagFilter === 'domains') {
    const domainEntries = overviewData.l1Domains.flatMap((g) => g.entries).filter((e) => matchesQuery(e, q));
    if (domainEntries.length > 0 || (!q && libTagFilter === 'domains')) {
      sections.push(`<section class="evo-layer-section">
        <div class="evo-layer-header">
          <h3 class="evo-layer-title">L1 领域规范 <span class="evo-count-tag">${domainEntries.length}</span></h3>
        </div>
        <div class="evo-cards-grid">
          ${
            domainEntries.length
              ? domainEntries.map(renderRuleCard).join('')
              : '<div class="evo-empty-card"><p class="evo-empty-desc">暂无领域规范记忆</p></div>'
          }
        </div>
      </section>`);
    }
  }

  if (sections.length === 0) {
    container.innerHTML = `<div class="evo-empty-card">
      <p class="evo-empty-title">未找到匹配的记忆条目</p>
      <p class="evo-empty-desc">尝试调整关键词或切换分组标签。</p>
    </div>`;
    return;
  }

  container.innerHTML = sections.join('');
}

function renderGovernance(): void {
  const listEl = document.getElementById('gov-entries-list');
  const rawEl = document.getElementById('gov-raw-l0-editor') as HTMLTextAreaElement | null;
  const datalist = document.getElementById('gov-project-datalist');
  if (!listEl || !overviewData) return;

  if (datalist) {
    const seen = new Set<string>();
    const opts: string[] = [];
    for (const p of overviewData.projects) {
      if (seen.has(p.projectId)) continue;
      seen.add(p.projectId);
      opts.push(`<option value="${escapeHtml(p.projectId)}">${escapeHtml(p.name)}</option>`);
    }
    for (const g of overviewData.l1Projects) {
      if (seen.has(g.scopeKey)) continue;
      seen.add(g.scopeKey);
      opts.push(`<option value="${escapeHtml(g.scopeKey)}">${escapeHtml(g.label)}</option>`);
    }
    datalist.innerHTML = opts.join('');
  }

  if (rawEl && document.activeElement !== rawEl) {
    rawEl.value = overviewData.l0.markdown;
  }

  const entries = getAllEntries().filter((e) => {
    if (govTierFilter === 'l0') return e.tier === 'L0';
    if (govTierFilter === 'project') return e.group === 'project';
    if (govTierFilter === 'domain') return e.group === 'domain';
    return true;
  });

  if (entries.length === 0) {
    listEl.innerHTML = `<div class="evo-empty-card">
      <p class="evo-empty-desc">当前分组暂无可管理的规则条目。</p>
    </div>`;
    return;
  }

  listEl.innerHTML = entries.map(renderRuleCard).join('');
}

function renderAll(): void {
  if (!overviewData) return;
  renderOverviewKpis(overviewData.summary);
  renderTimeline();
  renderLibrary();
  renderGovernance();
}

// ============================================================================
// Data Loading & Mutations
// ============================================================================

async function loadOverview(showSpinner: boolean = false): Promise<void> {
  const refreshBtn = document.getElementById('btn-evo-refresh');
  if (showSpinner) refreshBtn?.classList.add('is-spinning');
  try {
    const res = await apiFetch('/api/v1/memory/overview');
    if (res.status === 401) {
      const gate = document.getElementById('evo-auth-gate');
      const workspace = document.getElementById('evo-workspace');
      const loginLink = document.getElementById('evo-login-link') as HTMLAnchorElement | null;
      if (loginLink) loginLink.href = apiUrl('/?next=%2Fmemory');
      if (gate) gate.hidden = false;
      if (workspace) workspace.hidden = true;
      return;
    }
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      showBanner(err.error || `加载记忆数据失败 · HTTP ${res.status}`, 'error');
      return;
    }
    const gate = document.getElementById('evo-auth-gate');
    const workspace = document.getElementById('evo-workspace');
    if (gate) gate.hidden = true;
    if (workspace) workspace.hidden = false;

    overviewData = (await res.json()) as MemoryOverviewResponse;
    renderAll();
  } catch (err) {
    showBanner(`网络异常：${err instanceof Error ? err.message : String(err)}`, 'error');
  } finally {
    refreshBtn?.classList.remove('is-spinning');
  }
}

async function handleSaveInlineEdit(entryKey: string, cardEl?: HTMLElement | null): Promise<void> {
  const entry = findEntryByKey(entryKey);
  if (!entry) return;
  const textarea =
    cardEl?.querySelector<HTMLTextAreaElement>('[data-edit-input]') ??
    document.querySelector<HTMLTextAreaElement>(
      `[data-edit-input="${CSS.escape(entryKey)}"]`,
    );
  const nextText = textarea?.value.trim() || '';
  if (!nextText) {
    showBanner('记忆内容不能为空', 'error');
    return;
  }
  const res = await apiFetch('/api/v1/memory/entries', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      doc: entry.doc,
      lineIndex: entry.lineIndex,
      previousText: entry.text,
      text: nextText,
    }),
  });
  const out = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) {
    showBanner(out.error || '更新失败', 'error');
    return;
  }
  editingEntryKey = null;
  showBanner('规则已更新', 'ok');
  await loadOverview();
}

async function handleDeleteEntry(entryKey: string): Promise<void> {
  const entry = findEntryByKey(entryKey);
  if (!entry) return;
  const confirmed = await openConfirmDialog(
    '删除记忆规则',
    `确认删除「${entry.text}」？此变更将记录到进化时间线。`,
    '删除',
  );
  if (!confirmed) return;

  const res = await apiFetch('/api/v1/memory/entries', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      doc: entry.doc,
      lineIndex: entry.lineIndex,
      text: entry.text,
    }),
  });
  const out = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) {
    showBanner(out.error || '删除失败', 'error');
    return;
  }
  if (editingEntryKey === entryKey) editingEntryKey = null;
  showBanner('已删除记忆规则', 'ok');
  await loadOverview();
}

async function handlePromoteEntry(entry: MemoryEntry): Promise<void> {
  const res = await apiFetch('/api/v1/memory/entries/move', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      doc: entry.doc,
      lineIndex: entry.lineIndex,
      text: entry.text,
      targetTier: 'L0',
    }),
  });
  const out = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) {
    showBanner(out.error || '升级失败', 'error');
    return;
  }
  showBanner('已升级至 L0 全局铁律', 'ok');
  await loadOverview();
}

async function handleCleanup(mode: 'noise' | 'reset_test'): Promise<void> {
  const isReset = mode === 'reset_test';
  const confirmed = await openConfirmDialog(
    isReset ? '重置测试记忆' : '清理噪音记忆',
    isReset
      ? '将移除沙箱、演练与测试项目相关的临时规则，不影响正式业务规则。确认继续？'
      : '将自动去除 L0/L1 中的重复条目、过短碎片与测试标记项。确认继续？',
    isReset ? '确认重置' : '确认清理',
  );
  if (!confirmed) return;

  const res = await apiFetch('/api/v1/memory/cleanup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode }),
  });
  const out = (await res.json().catch(() => ({}))) as {
    removedCount?: number;
    error?: string;
  };
  if (!res.ok) {
    showBanner(out.error || '清理失败', 'error');
    return;
  }
  const removed = out.removedCount ?? 0;
  showBanner(
    removed > 0
      ? isReset
        ? `已移除 ${removed} 条测试记忆`
        : `已清理 ${removed} 条噪音记忆`
      : isReset
        ? '未发现可清理的测试记忆'
        : '当前记忆很干净，无需清理',
    'ok',
  );
  await loadOverview();
}

// ============================================================================
// Live SSE Updates
// ============================================================================

function connectSse(): void {
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  const sseUrl = sessionToken
    ? apiUrl(`/api/v1/events?token=${encodeURIComponent(sessionToken)}`)
    : apiUrl('/api/v1/events');
  const es = new EventSource(sseUrl, { withCredentials: true });
  eventSource = es;
  es.addEventListener('memory.updated', () => {
    if (!editingEntryKey) {
      void loadOverview();
    }
  });
}

// ============================================================================
// Event Binding & Boot
// ============================================================================

function syncAddTargetUi(): void {
  for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-add-target]')) {
    const active = btn.dataset.addTarget === addTargetMode;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-checked', active ? 'true' : 'false');
  }
  const projWrap = document.getElementById('gov-scope-project-wrap');
  const domWrap = document.getElementById('gov-scope-domain-wrap');
  if (projWrap) projWrap.hidden = addTargetMode !== 'l1_project';
  if (domWrap) domWrap.hidden = addTargetMode !== 'l1_domain';
}

function handleCardActionsClick(ev: Event): void {
  const target = ev.target as HTMLElement;

  const startEditBtn = target.closest<HTMLButtonElement>('[data-start-edit]');
  if (startEditBtn?.dataset.startEdit) {
    const scopeRoot = startEditBtn.closest('#lib-groups-container, #gov-entries-list');
    editingEntryKey = startEditBtn.dataset.startEdit;
    renderLibrary();
    renderGovernance();
    const input = (scopeRoot ?? document).querySelector<HTMLTextAreaElement>(
      `[data-edit-input="${CSS.escape(editingEntryKey)}"]`,
    );
    input?.focus();
    return;
  }

  const cancelEditBtn = target.closest<HTMLButtonElement>('[data-cancel-edit]');
  if (cancelEditBtn) {
    editingEntryKey = null;
    renderLibrary();
    renderGovernance();
    return;
  }

  const saveEditBtn = target.closest<HTMLButtonElement>('[data-save-edit]');
  if (saveEditBtn?.dataset.saveEdit) {
    void handleSaveInlineEdit(saveEditBtn.dataset.saveEdit, saveEditBtn.closest<HTMLElement>('.evo-rule-card'));
    return;
  }

  const deleteBtn = target.closest<HTMLButtonElement>('[data-delete-entry]');
  if (deleteBtn?.dataset.deleteEntry) {
    void handleDeleteEntry(deleteBtn.dataset.deleteEntry);
    return;
  }

  const moveBtn = target.closest<HTMLButtonElement>('[data-move-entry]');
  if (moveBtn?.dataset.moveEntry) {
    const entry = findEntryByKey(moveBtn.dataset.moveEntry);
    if (!entry) return;
    if (moveBtn.dataset.moveDir === 'promote') {
      void handlePromoteEntry(entry);
    } else {
      openDemoteDialog(entry);
    }
  }
}

async function init(): Promise<void> {
  installDialogClosedByFallback();

  // Apply saved assistant title & favicon if available
  const savedName = localStorage.getItem('dva_assistant_name') || 'D.va';
  document.title = `进化 · ${savedName}`;

  const mobileMql = window.matchMedia('(max-width: 680px)');
  mobileMql.addEventListener('change', () => {
    if (overviewData) renderTimeline();
  });

  // Initial tab from URL query param
  const initialTab = new URLSearchParams(location.search).get('tab');
  if (initialTab === 'library' || initialTab === 'governance' || initialTab === 'timeline') {
    selectTab(initialTab, false);
  } else {
    selectTab('timeline', false);
  }

  // Back button
  document.getElementById('btn-memory-back')?.addEventListener('click', () => {
    const homeHref = `${BASE_PATH}/`;
    if (document.referrer) {
      try {
        const ref = new URL(document.referrer);
        if (ref.origin === location.origin && !ref.pathname.endsWith('/memory')) {
          history.back();
          return;
        }
      } catch {
        // fallback below
      }
    }
    location.assign(homeHref);
  });

  // Refresh & Quick Add
  document.getElementById('btn-evo-refresh')?.addEventListener('click', () => {
    clearBanner();
    void loadOverview(true);
  });

  document.getElementById('btn-evo-quick-add')?.addEventListener('click', () => {
    selectTab('governance');
    const input = document.getElementById('gov-rule-text') as HTMLTextAreaElement | null;
    input?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    input?.focus();
  });

  // Tablist click & arrow keyboard navigation
  const tablist = document.querySelector<HTMLElement>('.evo-tablist');
  tablist?.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-evo-tab]');
    const tab = btn?.dataset.evoTab as EvoTabId | undefined;
    if (tab) {
      selectTab(tab);
      btn?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  });

  tablist?.addEventListener('keydown', (ev) => {
    const tabs = Array.from(tablist.querySelectorAll<HTMLButtonElement>('[data-evo-tab]'));
    const currentIdx = tabs.findIndex((t) => t === document.activeElement);
    if (currentIdx < 0) return;
    let nextIdx = currentIdx;
    if (ev.key === 'ArrowRight') nextIdx = (currentIdx + 1) % tabs.length;
    else if (ev.key === 'ArrowLeft') nextIdx = (currentIdx - 1 + tabs.length) % tabs.length;
    else if (ev.key === 'Home') nextIdx = 0;
    else if (ev.key === 'End') nextIdx = tabs.length - 1;
    else return;

    ev.preventDefault();
    const targetTab = tabs[nextIdx]!;
    targetTab.focus();
    const tabId = targetTab.dataset.evoTab as EvoTabId | undefined;
    if (tabId) selectTab(tabId);
  });

  // Timeline filters
  document.getElementById('timeline-source-filters')?.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-source-filter]');
    if (!btn?.dataset.sourceFilter) return;
    timelineSourceFilter = btn.dataset.sourceFilter;
    for (const chip of document.querySelectorAll<HTMLButtonElement>('[data-source-filter]')) {
      chip.classList.toggle('is-active', chip.dataset.sourceFilter === timelineSourceFilter);
    }
    renderTimeline();
  });

  document.getElementById('timeline-action-filter')?.addEventListener('change', (ev) => {
    timelineActionFilter = (ev.target as HTMLSelectElement).value || 'all';
    renderTimeline();
  });

  // Library search & tag filters
  document.getElementById('lib-search-input')?.addEventListener('input', (ev) => {
    libSearchQuery = (ev.target as HTMLInputElement).value;
    renderLibrary();
  });

  document.getElementById('lib-tag-filters')?.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-lib-tag]');
    if (!btn?.dataset.libTag) return;
    libTagFilter = btn.dataset.libTag;
    renderLibrary();
  });

  // Card inline actions in both Library and Governance tabs
  document.getElementById('lib-groups-container')?.addEventListener('click', handleCardActionsClick);
  document.getElementById('gov-entries-list')?.addEventListener('click', handleCardActionsClick);

  // Governance tier filter
  document.getElementById('gov-tier-filters')?.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-gov-filter]');
    const val = btn?.dataset.govFilter as typeof govTierFilter | undefined;
    if (!val) return;
    govTierFilter = val;
    for (const chip of document.querySelectorAll<HTMLButtonElement>('[data-gov-filter]')) {
      chip.classList.toggle('is-active', chip.dataset.govFilter === govTierFilter);
    }
    renderGovernance();
  });

  // Add new rule selector & form
  document.getElementById('gov-tier-selector')?.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-add-target]');
    const val = btn?.dataset.addTarget as typeof addTargetMode | undefined;
    if (!val) return;
    addTargetMode = val;
    syncAddTargetUi();
  });
  syncAddTargetUi();

  document.getElementById('gov-add-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const textEl = document.getElementById('gov-rule-text') as HTMLTextAreaElement;
    const projEl = document.getElementById('gov-project-scope') as HTMLInputElement;
    const domEl = document.getElementById('gov-domain-scope') as HTMLSelectElement;
    const fbEl = document.getElementById('gov-add-feedback');
    const submitBtn = document.getElementById('btn-gov-add-submit') as HTMLButtonElement;

    const text = textEl.value.trim();
    if (!text) return;

    const payload =
      addTargetMode === 'l0'
        ? { tier: 'L0', group: 'global', text }
        : addTargetMode === 'l1_project'
          ? { tier: 'L1', group: 'project', scope: projEl.value.trim(), text }
          : { tier: 'L1', group: 'domain', scope: domEl.value, text };

    if (addTargetMode === 'l1_project' && !payload.scope) {
      if (fbEl) fbEl.textContent = '请先填写或选择一个项目标识';
      projEl.focus();
      return;
    }

    submitBtn.disabled = true;
    if (fbEl) fbEl.textContent = '保存中…';
    try {
      const res = await apiFetch('/api/v1/memory/entries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const out = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        if (fbEl) fbEl.textContent = out.error || '添加失败';
        return;
      }
      textEl.value = '';
      if (fbEl) fbEl.textContent = '已添加并同步生效';
      showBanner('新规则已生效', 'ok');
      await loadOverview();
    } finally {
      submitBtn.disabled = false;
    }
  });

  // Demote modal interactions
  document.getElementById('evo-demote-group')?.addEventListener('change', (ev) => {
    const val = (ev.target as HTMLSelectElement).value;
    const domainLabel = document.getElementById('evo-demote-domain-label');
    const projectLabel = document.getElementById('evo-demote-project-label');
    if (domainLabel) domainLabel.hidden = val !== 'domain';
    if (projectLabel) projectLabel.hidden = val !== 'project';
  });

  document.getElementById('btn-evo-demote-cancel')?.addEventListener('click', () => {
    pendingDemoteEntry = null;
    (document.getElementById('evo-demote-dialog') as HTMLDialogElement | null)?.close();
  });

  document.getElementById('evo-demote-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const dlg = document.getElementById('evo-demote-dialog') as HTMLDialogElement | null;
    if (!pendingDemoteEntry) {
      dlg?.close();
      return;
    }
    const targetGroup =
      ((document.getElementById('evo-demote-group') as HTMLSelectElement).value as 'project' | 'domain') ||
      'domain';
    const targetScope =
      targetGroup === 'project'
        ? (document.getElementById('evo-demote-project') as HTMLInputElement).value.trim()
        : (document.getElementById('evo-demote-domain') as HTMLSelectElement).value;

    if (targetGroup === 'project' && !targetScope) {
      showBanner('请输入目标项目标识', 'error');
      return;
    }

    const entry = pendingDemoteEntry;
    pendingDemoteEntry = null;
    dlg?.close();

    const res = await apiFetch('/api/v1/memory/entries/move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        doc: entry.doc,
        lineIndex: entry.lineIndex,
        text: entry.text,
        targetTier: 'L1',
        targetGroup,
        targetScope: targetScope || undefined,
      }),
    });
    const out = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) {
      showBanner(out.error || '降级失败', 'error');
      return;
    }
    showBanner('已降级至 L1 分层记忆库', 'ok');
    await loadOverview();
  });

  // Hygiene buttons
  document.getElementById('btn-cleanup-noise')?.addEventListener('click', () => {
    void handleCleanup('noise');
  });
  document.getElementById('btn-reset-test-memory')?.addEventListener('click', () => {
    void handleCleanup('reset_test');
  });

  // Raw L0 save
  document.getElementById('btn-gov-save-raw')?.addEventListener('click', async () => {
    const rawEl = document.getElementById('gov-raw-l0-editor') as HTMLTextAreaElement;
    const fbEl = document.getElementById('gov-raw-feedback');
    if (fbEl) fbEl.textContent = '保存中…';
    const res = await apiFetch('/api/v1/context/memory', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ markdown: rawEl.value }),
    });
    if (!res.ok) {
      if (fbEl) fbEl.textContent = '保存失败';
      return;
    }
    if (fbEl) fbEl.textContent = '已保存';
    showBanner('L0 原始记忆文件已保存', 'ok');
    await loadOverview();
  });

  window.addEventListener('pagehide', () => {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
  });

  await loadOverview();
  connectSse();
}

void init();
