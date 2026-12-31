import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createRpcNotification,
  createRpcRequest,
  createRpcResponse,
  detectExplicitModalityOverride,
  globMatchCommand,
  interpolateEnvVars,
  isRpcNotification,
  isRpcRequest,
  isRpcResponse,
  normalizeVoiceAliases,
  sanitizeVoiceBrief,
  splitIntoSpokenSentences,
} from './index.js';

describe('@dva/protocol', () => {
  it('validates JSON-RPC 2.0 request, notification, and response frames', () => {
    const req = createRpcRequest('req-1', 'task.dispatch', { taskId: 't1' });
    const notif = createRpcNotification('event.milestone', { taskId: 't1' });
    const res = createRpcResponse('req-1', { accepted: true });

    assert.equal(isRpcRequest(req), true);
    assert.equal(isRpcNotification(req), false);
    assert.equal(isRpcNotification(notif), true);
    assert.equal(isRpcResponse(res), true);
  });

  it('normalizes Chinese voice homophones for agents and machines', () => {
    const res = normalizeVoiceAliases('帮我让公司电脑的扣代克斯和反重力一起看下核心服务', [
      { canonical: 'work-mac', aliases: ['公司电脑', '工作电脑'] },
      { canonical: 'core-service', aliases: ['核心服务'] },
    ]);
    assert.ok(res.matchedAgents.includes('codex'));
    assert.ok(res.matchedAgents.includes('antigravity'));
    assert.ok(res.matchedCustom.includes('work-mac'));
    assert.ok(res.matchedCustom.includes('core-service'));
    assert.match(res.normalizedText, /codex/);
    assert.match(res.normalizedText, /antigravity/);
  });

  it('detects explicit voice/text modality overrides', () => {
    assert.equal(detectExplicitModalityOverride('语音总结下目前进度'), 'force_voice');
    assert.equal(detectExplicitModalityOverride('发文字就行，我在开会'), 'force_text');
    assert.equal(detectExplicitModalityOverride('帮我查下刚那个线上告警'), 'auto');
  });

  it('enforces Four Nevers sanitizer on voice_brief output', () => {
    const raw = `## 排查结果
- 已修改 \`packages/hub/src/server.ts\` 中的 \`handle_request()\`，提交 f8a9c12e。
- **核心结论**：空指针异常已修复，测试全部通过，详见 https://github.com/example/pr/12`;
    const clean = sanitizeVoiceBrief(raw, 120);
    assert.equal(clean.includes('packages/hub/src/server.ts'), false);
    assert.equal(clean.includes('handle_request'), false);
    assert.equal(clean.includes('f8a9c12e'), false);
    assert.equal(clean.includes('https://'), false);
    assert.equal(clean.includes('**'), false);
    assert.match(clean, /空指针异常已修复/);
  });

  it('splits streaming spoken text by sentence boundaries and matches HITL command globs', () => {
    const { sentences, remainder } = splitIntoSpokenSentences('已完成修复。单测全部通过！正在等待');
    assert.deepEqual(sentences, ['已完成修复。', '单测全部通过！']);
    assert.equal(remainder, '正在等待');

    assert.equal(globMatchCommand('pytest tests/api', ['pytest *', 'git status']), true);
    assert.equal(globMatchCommand('git push origin main', ['pytest *', 'git status']), false);
  });

  it('interpolates environment variables with optional defaults', () => {
    const out = interpolateEnvVars('key=${TEST_KEY:-fallback_val}', {});
    assert.equal(out, 'key=fallback_val');
  });
});
