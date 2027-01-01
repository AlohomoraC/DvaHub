import type { NodeDriverConfig } from './config.js';

export const NETWORK_SAFETY_PROMPT = `网络代理安全红线

任何网络代理的修改、修复、切换及自动救急操作，必须保证其他 Agent 的网络不受影响。

1. 仅允许修改目标 Agent 的独立配置或子进程环境。
2. 禁止修改系统代理、共享代理规则及节点、守护进程全局代理环境和其他 Agent 的网络配置。
3. 操作前记录其他 Agent 的网络连通性与可用状态。
4. 操作后验证目标 Agent 的真实请求，并复测其他 Agent。
5. 无法保证隔离时，停止操作并向用户报告。
6. 若其他 Agent 出现异常，立即回滚本次变更，验证恢复并报告。`;

const policyPrefix = NETWORK_SAFETY_PROMPT + '\n\n';

// A delegated Hub inference can pass through both the Hub and client boundary.
export function withNetworkSafety(prompt: string): string {
  return prompt.startsWith(policyPrefix) ? prompt : policyPrefix + prompt;
}

// Drivers with a native system channel move the prefix out of user content.
export function withoutNetworkSafetyPrefix(prompt: string): string {
  return prompt.startsWith(policyPrefix) ? prompt.slice(policyPrefix.length) : prompt;
}

// Never forward arbitrary endpoints from a rescue model's response.
export function parseRetryRoute(target: string): string {
  if (target === 'DIRECT') return target;
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(target);
  if (!match || Number(match[1]) > 65535) throw new Error('拒绝无效或非本机的救急代理');
  return target;
}

export function agentChildEnv(
  base: NodeJS.ProcessEnv,
  config: Pick<NodeDriverConfig, 'network_mode' | 'proxy_url'>,
  retryRoute?: string,
): NodeJS.ProcessEnv {
  const env = { ...base };
  const route = retryRoute !== undefined ? parseRetryRoute(retryRoute)
    : config.network_mode === 'direct' ? 'DIRECT' : config.proxy_url;
  if (!route) return env;
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    if (route === 'DIRECT') delete env[key];
    else env[key] = route;
  }
  return env;
}
