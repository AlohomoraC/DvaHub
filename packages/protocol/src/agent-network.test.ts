import assert from 'node:assert/strict';
import { it } from 'node:test';
import { agentChildEnv, parseRetryRoute, NETWORK_SAFETY_PROMPT, withNetworkSafety, withoutNetworkSafetyPrefix } from './agent-network.js';

it('isolates simultaneous direct and proxied children from the parent and siblings', () => {
  const base = Object.freeze({ HTTP_PROXY: 'original', https_proxy: 'old', ALL_PROXY: 'socks', NO_PROXY: 'localhost' });
  const endpoint = 'http://127.0.0.1:29762';
  const direct = agentChildEnv(base, { proxy_url: endpoint }, 'DIRECT');
  const proxied = agentChildEnv(base, {}, endpoint);
  assert.deepEqual(direct, { NO_PROXY: 'localhost' });
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    assert.equal(proxied[key], endpoint);
  }
  assert.deepEqual(agentChildEnv(base, { proxy_url: endpoint }), proxied);
  assert.deepEqual(agentChildEnv(base, { network_mode: 'direct' }), direct);
  assert.deepEqual(agentChildEnv(base, {}), base);
});

it('rejects remote, malformed and credential-bearing rescue targets', () => {
  for (const route of ['http://example.org', 'http://127.0.0.1:65536', 'http://127.0.0.1:0',
    'http://127.0.0.1:80@evil.example', 'DIRECT extra', '']) {
    assert.throws(() => parseRetryRoute(route));
  }
});

it('preserves all six proxy safeguards once across Hub delegation and client dispatch', () => {
  const original = '用户任务\n保留原文';
  const delegated = withNetworkSafety(withNetworkSafety(original));
  assert.equal(delegated, NETWORK_SAFETY_PROMPT + '\n\n' + original);
  assert.equal(withoutNetworkSafetyPrefix(delegated), original);
  assert.equal(withoutNetworkSafetyPrefix(original), original);
  assert.deepEqual(NETWORK_SAFETY_PROMPT.split('\n').filter(Boolean), [
    '网络代理安全红线',
    '任何网络代理的修改、修复、切换及自动救急操作，必须保证其他 Agent 的网络不受影响。',
    '1. 仅允许修改目标 Agent 的独立配置或子进程环境。',
    '2. 禁止修改系统代理、共享代理规则及节点、守护进程全局代理环境和其他 Agent 的网络配置。',
    '3. 操作前记录其他 Agent 的网络连通性与可用状态。',
    '4. 操作后验证目标 Agent 的真实请求，并复测其他 Agent。',
    '5. 无法保证隔离时，停止操作并向用户报告。',
    '6. 若其他 Agent 出现异常，立即回滚本次变更，验证恢复并报告。',
  ]);
});
