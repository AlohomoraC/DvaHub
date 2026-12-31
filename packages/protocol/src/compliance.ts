import type { DiffFileChange, DiffStatSummary } from './entities.js';

export const DEFAULT_COMPLIANCE_MAX_CODE_LINES = 12;

/**
 * Strips raw file text (`beforeText`, `afterText`) and raw patches (`unifiedDiff`)
 * from `DiffStatSummary`, retaining strictly file-path & line-count metadata.
 */
export function stripDiffStatPayloads(
  diffStat: DiffStatSummary | null | undefined,
): DiffStatSummary | null {
  if (!diffStat) return null;
  const cleanFiles: DiffFileChange[] = (diffStat.files ?? []).map((f) => ({
    path: f.path,
    additions: f.additions,
    deletions: f.deletions,
    status: f.status,
  }));
  return {
    filesChanged: diffStat.filesChanged,
    insertions: diffStat.insertions,
    deletions: diffStat.deletions,
    files: cleanFiles,
  };
}

/**
 * Collapses fenced code blocks exceeding `maxLines` in a task summary so
 * proprietary multi-line source files cannot leak into Hub summaries under compliance mode.
 */
export function sanitizeSummaryCodeBlocks(
  markdown: string | null | undefined,
  maxLines: number = DEFAULT_COMPLIANCE_MAX_CODE_LINES,
): string {
  if (!markdown) return '';
  return markdown.replace(/```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g, (full, _lang: string, body: string) => {
    const trimmedBody = String(body).replace(/\r\n/g, '\n').replace(/\n$/, '');
    const lines = trimmedBody.length === 0 ? [] : trimmedBody.split('\n');
    if (lines.length <= maxLines) {
      return full;
    }
    return `\`\`\`text\n[代码片段已按数据合规策略留存客户端本机，共 ${lines.length} 行]\n\`\`\``;
  });
}

/**
 * Removes raw patches or source text from HITL interaction payloads while preserving
 * file names, line counts, commands, and approval prompts.
 */
export function sanitizeInteractionPayloadForCompliance(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const clean: Record<string, unknown> = { ...payload };
  delete clean.unifiedDiff;
  delete clean.beforeText;
  delete clean.afterText;
  if (typeof clean.planMarkdown === 'string') {
    clean.planMarkdown = sanitizeSummaryCodeBlocks(clean.planMarkdown);
  }
  if (Array.isArray(clean.files)) {
    clean.files = clean.files.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const f = item as Record<string, unknown>;
      return {
        path: f.path,
        additions: f.additions,
        deletions: f.deletions,
        status: f.status,
      };
    });
  }
  return clean;
}

/**
 * Strips fenced code blocks and raw diff headers from `thinking` stream chunks so
 * high-level reasoning progress remains observable in the UI without leaking source code.
 */
export function sanitizeThinkingChunkForCompliance(raw: string): string {
  if (!raw) return '';
  if (raw.includes('```')) return '';
  const filtered = raw
    .split(/\r?\n/)
    .filter((line) => {
      const t = line.trim();
      if (/^(diff --git|\+\+\+ |--- |@@ )/.test(t)) return false;
      if (/^(import |export |function |class |const |let |var )/.test(t) && t.includes('{')) {
        return false;
      }
      return true;
    })
    .join('\n');
  return filtered;
}
