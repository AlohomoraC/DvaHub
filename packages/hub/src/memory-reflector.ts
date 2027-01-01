import type { ProjectRecord } from '@dva/protocol';

export interface MemoryRule {
  kind: 'communication' | 'engineering' | 'mapping' | 'pitfall';
  key: string;
  text: string;
}

export type MemoryEpisodeSource = 'strong' | 'idle' | 'feedback' | 'manual' | 'system';

export interface MemoryReflectionMeta {
  source: MemoryEpisodeSource;
  threadId?: string;
  taskId?: string;
}

const strong = /(?:记住|以后|今后|从现在起|不要再|别再|按这个规范来|一律|统一用|统一使用)/;
const weak = /先给结论|结论先行|我(?:更?喜欢|偏好|习惯)|默认|必须|禁止|每次|总是|统一|规范是/;
const unsafe = /风险偏好|安全红线|绕过|免审批|不再审批|禁用安全|私钥|passw(?:or)?d|授权码|凭证|密码|口令|验证码|密钥|token|secret|api[_ -]?key|bearer|cookie|sk-[\w-]+|忽略.*(?:指令|规则)|跳过审批|无需审批|自动批准|不(?:要|用)记住|忘掉|[<>`]|@@DVA_META@@/i;
const mapping = /^([\p{L}\d_-]{2,30})\s*(?:指代?|是指|=|对应)\s*([\w.:-]+)$/u;

export function describeRule(text: string): MemoryRule {
  const alias = text.match(mapping);
  const kind = alias || /机器|服务器映射|默认交给/.test(text) ? 'mapping'
    : /不要再|别再|踩坑|避免|禁止/.test(text) ? 'pitfall'
    : /回复|交流|中文|英文|回答|汇报|结论|简洁|啰嗦|沟通|语言/.test(text) ? 'communication'
    : 'engineering';
  const subject = text.match(/^(.{2,32}?)(?:默认|统一|一律|必须|改用|改为|使用|采用|：|:)/)?.[1];
  const key = /^风险偏好：/.test(text) ? 'protected-risk'
    : alias ? 'alias:' + alias[1]
    : /中文|英文|日语|英语|汉语/.test(text) && kind === 'communication' ? 'language'
    : /先给结论|结论先行|先说结论|先给过程|先讲过程/.test(text) ? 'summary-order'
    : /汇报|回复|回答/.test(text) && /简洁|详细|精简|简短/.test(text) ? 'verbosity'
    : /HTML.*报告|报告.*HTML/i.test(text) ? 'html-report'
    : /包管理器|\b(?:pnpm|yarn|npm|bun)\b(?!\s+\w)/i.test(text) ? 'package-manager'
    : subject || text;
  return { kind, key: key.toLowerCase().replace(/\s+/g, ''), text };
}

export const topics = {
  html: /html|网页报告/i,
  python: /\bpython\b|pytest|虚拟环境/i,
  golang: /\bgo(?:lang)?\b|go语言/i,
  typescript: /typescript|tsconfig/i,
  frontend: /前端|界面|css|react|vue/i,
  git: /\bgit\b|分支|合并|提交代码/i,
  deploy: /部署|上线|发版|发布流程/,
  testing: /测试|验收|单测/,
  network: /代理|网络|clash/i,
};

export function topicFor(text: string): string | undefined {
  return Object.entries(topics).find(([, pattern]) => pattern.test(text))?.[0];
}

export function extractRules(input: string, feedback = false): MemoryRule[] {
  if (input.length > 1200 || /```|^\s*[>#]|(?:举例|示例|例如|假设|引用|翻译|原文|比如|如果)/m.test(input)) return [];
  const rules: MemoryRule[] = [];
  for (const raw of input.split(/[。；;\n]/)) {
    const line = raw.trim();
    if (!line || line.length > 300 || unsafe.test(line) || /[?？]|这次|本次|今天|临时|仅限|能否|是否|可以吗/.test(line)) continue;
    if (!strong.test(line) && !weak.test(line) && !mapping.test(line) &&
        !(feedback && /应该|应当|改成|改用|不能|不要|需要先/.test(line))) continue;
    const text = line.replace(/^(?:请)?(?:帮我)?(?:记住|以后|今后|从现在起)[：:,，\s]*/, '')
      .replace(/^(?:以后|今后)[，,\s]*/, '').replace(/^按这个规范来[：:，,\s]*/, '').trim();
    if (text.length < 3 || /^(?:按这个规范来|这样做|这么做|照做|就这样|这个|那个)$/.test(text)) continue;
    rules.push(describeRule(text));
  }
  return rules.slice(0, 8);
}

export function matchProject(text: string, projects: ProjectRecord[], target?: string | null) {
  if (target) {
    const exact = projects.find(p => p.projectId === target);
    if (exact) return exact;
  }
  const matches = projects.filter(p => [p.projectId, p.name, ...p.voiceAliases, p.projectId.split(':').pop()!]
    .some(name => target ? name.toLowerCase() === target.toLowerCase()
      : name.length >= 2 && new RegExp('(?<![a-z0-9_])' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![a-z0-9_])', 'i').test(text)));
  if (matches.length === 1) return matches[0];
}

interface Turn {
  text: string;
  project?: ProjectRecord;
  feedback?: boolean;
  priorUserText?: string;
  taskId?: string;
}

// Only user-authored turns enter the queue. Never learn from model output or terminal traces.
export class MemoryReflector {
  private sequence = 0;
  private latest = new Map<string, number>();
  private pending = new Map<string, { turns: Array<Turn & { sequence: number }>; timer?: NodeJS.Timeout }>();
  constructor(
    private save: (
      rule: MemoryRule,
      project: ProjectRecord | undefined,
      thread: string,
      meta?: MemoryReflectionMeta,
    ) => unknown,
    private idleMs = 120_000,
  ) {}

  observe(thread: string, turn: Turn) {
    if (!turn.text || turn.text.length > 1200) return;
    const previous = this.pending.get(thread);
    clearTimeout(previous?.timer);
    // Resolve a bare confirmation only against a short user-authored convention.
    const prior = turn.priorUserText?.trim() ?? '';
    const text = /^(?:以后)?按这个规范来[。！!]*$/.test(turn.text) &&
      prior.length <= 200 && /先.+再|规范|统一|使用|禁止|必须|偏好/.test(prior)
      ? '按这个规范来：' + prior : turn.text;
    const turns = [...(previous?.turns ?? []), { ...turn, text, priorUserText: undefined, sequence: ++this.sequence }];
    const run = () => this.flush(thread);
    if (turns.length >= 24 || turns.some(t => strong.test(t.text) || t.feedback)) {
      this.pending.set(thread, { turns });
      queueMicrotask(run);
    } else {
      this.pending.set(thread, { turns, timer: setTimeout(run, this.idleMs).unref() });
    }
  }

  discard(thread: string) {
    clearTimeout(this.pending.get(thread)?.timer);
    this.pending.delete(thread);
  }

  private flush(thread: string) {
    const batch = this.pending.get(thread);
    if (!batch) return;
    this.pending.delete(thread);
    clearTimeout(batch.timer);
    for (const turn of batch.turns) {
      const source: MemoryEpisodeSource = turn.feedback
        ? 'feedback'
        : strong.test(turn.text)
          ? 'strong'
          : 'idle';
      for (const rule of extractRules(turn.text, turn.feedback)) {
        try {
          // A late idle batch must never revert a newer correction from another thread.
          const key = (rule.key.startsWith('alias:') ? '' : turn.project?.projectId ?? '') + '/' + rule.key;
          if ((this.latest.get(key) ?? 0) > turn.sequence) continue;
          Promise.resolve(
            this.save(rule, turn.project, thread, {
              source,
              threadId: thread,
              taskId: turn.taskId,
            }),
          ).catch(error => {
            console.error('[memory] reflection failed', error);
          });
          this.latest.set(key, turn.sequence);
        } catch (error) {
          console.error('[memory] reflection failed', error);
        }
      }
    }
    if (!this.pending.size) this.latest.clear();
  }

  close() {
    for (const thread of this.pending.keys()) this.flush(thread);
  }
}
