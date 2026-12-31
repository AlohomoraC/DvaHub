import type { ModalityOverride } from './entities.js';

export const BUILTIN_AGENT_VOICE_ALIASES: Record<string, string[]> = {
  codex: ['codex', '扣代克斯', '口代克斯', '考代克斯'],
  claude: ['claude', '克劳德', '格劳德'],
  antigravity: ['antigravity', '反重力', '安提', '杰米奈', 'gemini'],
  dsh: ['dsh', '深度求索', 'deepseek harness'],
};

export interface AliasEntry {
  canonical: string;
  aliases: string[];
}

/**
 * Replaces spoken Chinese/English homophones with canonical IDs or names
 * so noisy car/mobile ASR output routes reliably.
 */
export function normalizeVoiceAliases(
  text: string,
  customEntries: AliasEntry[] = [],
): { normalizedText: string; matchedAgents: string[]; matchedCustom: string[] } {
  let normalized = text;
  const matchedAgents = new Set<string>();
  const matchedCustom = new Set<string>();

  for (const [agent, aliases] of Object.entries(BUILTIN_AGENT_VOICE_ALIASES)) {
    for (const alias of aliases) {
      if (!alias) continue;
      const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'gi');
      if (regex.test(normalized)) {
        matchedAgents.add(agent);
        if (alias.toLowerCase() !== agent.toLowerCase()) {
          normalized = normalized.replace(regex, agent);
        }
      }
    }
  }

  for (const entry of customEntries) {
    for (const alias of entry.aliases) {
      if (!alias) continue;
      const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'gi');
      if (regex.test(normalized)) {
        matchedCustom.add(entry.canonical);
      }
    }
  }

  return {
    normalizedText: normalized,
    matchedAgents: [...matchedAgents],
    matchedCustom: [...matchedCustom],
  };
}

const FORCE_TEXT_PATTERNS = [
  /发文字/,
  /文字(就行|即可|回复|总结|汇报|发我)/,
  /不要(发|用)?语音/,
  /别发语音/,
  /我在开会/,
  /静音/,
  /只(发|回)文字/,
];

const FORCE_VOICE_PATTERNS = [
  /语音(总结|汇报|播报|回复|告诉我|讲一下|说一下)/,
  /用语音/,
  /发(条|个)?语音/,
  /念给我听/,
  /口头(总结|汇报|播报)/,
];

/**
 * Priority-1 explicit modality detector from natural user utterance.
 */
export function detectExplicitModalityOverride(text: string): ModalityOverride {
  if (!text) return 'auto';
  for (const pattern of FORCE_TEXT_PATTERNS) {
    if (pattern.test(text)) return 'force_text';
  }
  for (const pattern of FORCE_VOICE_PATTERNS) {
    if (pattern.test(text)) return 'force_voice';
  }
  return 'auto';
}

/**
 * Enforces D.va's "Four Nevers" (四不讲) post-filter on spoken voice_brief text:
 * 1. No Markdown formatting tokens (#, **, `, tables, bullets)
 * 2. No file paths (/foo/bar.ts, src/index.ts), URLs, or commit hashes
 * 3. No function/identifier snake_case or call expressions (foo_bar())
 * 4. Concise spoken punctuation suitable for low-latency TTS
 */
export function sanitizeVoiceBrief(raw: string, maxChars: number = 110): string {
  let text = raw.trim();
  if (!text) return '任务状态已更新，详情可在工作台查看。';

  // Discard unfinished fences too, e.g. when replaying a partial streaming reply.
  text = text.replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, '').replace(/`[^`\n]*`/g, '');
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(line =>
    line && !/^[a-zA-Z0-9+/=_-]{256,}/.test(line) && !/^(?:\||\$ |Traceback|at\s+\S+\s*\(|File "|(?:const|let|var|import|export|def|function|class)\s+|\d{4}-\d\d-\d\d[T ]\d\d:|\[?(?:debug|info|warn(?:ing)?|error|trace|fatal)\b|\{".*":)/i.test(line)
  );
  const conclusion = lines.findIndex(line => /^(?:#+\s*)?(?:\*\*)?(?:核心结论|结论|总结|最终结果)(?=[:：\s*]|$)/.test(line));
  const brief = conclusion >= 0 ? lines.slice(conclusion) : lines;
  const nextSection = brief.findIndex((line, i) => i > 0 && /^(?:#+\s|\*\*(?:详情|日志|具体步骤|验证过程))/.test(line));
  text = brief.slice(0, nextSection < 0 ? 3 : Math.min(nextSection, 3)).join('\n')
    .replace(/^(?:#+\s*)?(?:\*\*)?(?:核心结论|结论|总结|最终结果)(?=[:：\s*]|$)(?:\*\*)?[：:]?\s*/, '');
  if (!text) return '详情请查看文字回复。';
  text = text.slice(0, Math.max(1024, maxChars * 4));
  // Strip URLs
  text = text.replace(/https?:\/\/\S+/gi, '相关链接');
  // Unix, Windows and relative paths, including directories without extensions.
  text = text.replace(/(?:[a-zA-Z]:[\\/]|~?\/|[a-zA-Z0-9_.-]+[\\/])[a-zA-Z0-9_.\\/-]+/g, '相关文件');
  // Strip 7-40 hex commit hashes
  text = text.replace(/\b[0-9a-f]{7,40}\b/gi, '');
  // Strip function call syntax or snake_case code identifiers
  text = text.replace(/\b[a-zA-Z_][a-zA-Z0-9_]*\([^)]*\)/g, '相关逻辑');
  text = text.replace(/\b[a-zA-Z]+_[a-zA-Z0-9_]+\b/g, '对应模块');
  // Strip inline backticks & Markdown syntax
  text = text.replace(/`([^`]*)`/g, '$1');
  text = text.replace(/^#{1,6}\s+/gm, '');
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1');
  text = text.replace(/\*([^*]+)\*/g, '$1');
  text = text.replace(/^\s*[-*+]\s+/gm, '');
  text = text.replace(/^\s*\d+\.\s+/gm, '');
  text = text.replace(/\|/g, ' ');
  // Strip spoken Markdown meta-phrases
  text = text.replace(/见下表|如下表所示|如以下代码|第一点[：:、]?|第二点[：:、]?|第三点[：:、]?/g, '');
  // Replace remaining slashes/underscores
  text = text.replace(/[_/\\]+/g, ' ');
  // Collapse whitespace and newlines into clean spoken sentences
  text = text.replace(/\s*\n+\s*/g, '，').replace(/\s{2,}/g, ' ').trim();
  text = text.replace(/，{2,}/g, '，').replace(/[，,]\s*([。！？!?])/g, '$1');

  if (text.length > maxChars) {
    const slice = text.slice(0, maxChars);
    const lastPunct = Math.max(
      slice.lastIndexOf('。'),
      slice.lastIndexOf('！'),
      slice.lastIndexOf('？'),
      slice.lastIndexOf('，'),
    );
    text = (lastPunct >= Math.floor(maxChars * 0.5) ? slice.slice(0, lastPunct) : slice).replace(/[，、,\s]+$/, '') + '。';
  } else if (!/[。！？.!?]$/.test(text)) {
    text += '。';
  }

  return text;
}

/**
 * Splits streaming LLM text into incremental sentences by Chinese/English punctuation
 * so the first spoken sentence enters TTS within ~250ms.
 */
export function splitIntoSpokenSentences(text: string): { sentences: string[]; remainder: string } {
  const sentences: string[] = [];
  let start = 0;
  const punct = new Set(['。', '！', '？', '；', '!', '?', ';', '\n']);

  for (let i = 0; i < text.length; i++) {
    if (punct.has(text[i]!)) {
      const segment = text.slice(start, i + 1).trim();
      if (segment.length > 0) {
        sentences.push(segment);
      }
      start = i + 1;
    }
  }
  return {
    sentences,
    remainder: text.slice(start),
  };
}

/**
 * Glob-style command matcher for Tier-1 local HITL policy (`pytest *`, `git diff*`, `rm -rf *`).
 */
export function globMatchCommand(command: string, patterns: string[]): boolean {
  const normalized = command.trim();
  for (const pattern of patterns) {
    const trimmed = pattern.trim();
    if (!trimmed) continue;
    const regexSource =
      '^' +
      trimmed
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.') +
      '$';
    if (new RegExp(regexSource, 'i').test(normalized)) {
      return true;
    }
  }
  return false;
}
