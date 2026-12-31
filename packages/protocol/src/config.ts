import os from 'node:os';
import path from 'node:path';
import type { AgentKind, ConcurrencyPolicy } from './entities.js';

export type BrainProviderKind =
  | 'deepseek'
  | 'doubao'
  | 'openai-compatible'
  | 'codex'
  | 'gemini'
  | 'antigravity'
  | 'claude'
  | 'mock';

export interface ModelEndpointConfig {
  provider: BrainProviderKind;
  base_url: string;
  api_key: string;
  model: string;
  codex_binary?: string;
  codex_home?: string;
  timeout_ms?: number;
}

export interface AssistantIdentityConfig {
  name: string;
  welcome_title?: string;
  avatar_url?: string;
  favicon_url?: string;
}

export interface HubFeaturesConfig {
  voice_enabled: boolean;
  car_enabled: boolean;
}

export interface HubConfig {
  assistant?: AssistantIdentityConfig;
  server: {
    listen: string;
    public_base_url: string;
    base_path?: string;
    db_path: string;
    context_dir?: string;
    admin_token?: string;
  };
  features: HubFeaturesConfig;
  models: {
    router: ModelEndpointConfig;
    planner: ModelEndpointConfig;
  };
  voice: {
    asr: {
      provider: 'doubao-streaming' | 'openai-whisper' | 'local-sensevoice' | 'passthrough';
      endpoint?: string;
      api_key?: string;
      model?: string;
    };
    tts: {
      provider: 'doubao-tts' | 'openai-tts' | 'edge-tts' | 'silent-wav';
      endpoint?: string;
      api_key?: string;
      voice_id?: string;
      speed?: number;
    };
  };
  channels: {
    web_pwa: {
      enabled: boolean;
    };
    feishu: {
      enabled: boolean;
      mode: 'websocket';
      app_id: string;
      app_secret: string;
      enable_native_voice_bubble: boolean;
    };
    car: {
      enabled: boolean;
      max_tts_chars: number;
      defer_high_risk_hitl: boolean;
    };
  };
}

export interface HitlPolicyConfig {
  auto_approve_commands: string[];
  require_approval: string[];
}

export interface NodeDriverConfig {
  enabled: boolean;
  binary?: string;
  mode?: string;
  network_mode?: 'auto' | 'proxy' | 'direct';
  proxy_url?: string;
  base_url?: string;
  api_key?: string;
  model?: string;
  env?: Record<string, string>;
  dsh_home?: string;
  wake_command?: string;
  ls_address?: string;
  csrf_token?: string;
  voice_aliases: string[];
  capabilities_tags: string[];
}

export interface NodeProjectConfig {
  id: string;
  name: string;
  cwd: string;
  sensitive?: boolean;
  voice_aliases: string[];
  default_agent: AgentKind;
  concurrency_policy: ConcurrencyPolicy;
  hitl_policy: HitlPolicyConfig;
}

export interface NodeConfig {
  node: {
    machine_id: string;
    display_name: string;
    voice_aliases: string[];
    hub_wss_url: string;
    hub_bypass_proxy?: boolean;
    rescue_agent?: AgentKind | null;
    runtime_socket: string;
    token_path?: string;
    worktrees_dir?: string;
    auto_discover_roots?: string[];
    data_compliance?: boolean;
    compliance_lock?: boolean;
    manager_agent?: string;
    prevent_sleep_while_running: boolean;
  };
  drivers: Record<string, NodeDriverConfig>;
  projects: NodeProjectConfig[];
}

export function expandHomePath(inputPath: string): string {
  if (!inputPath) return inputPath;
  if (inputPath === '~') return os.homedir();
  if (inputPath.startsWith('~/')) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

export function interpolateEnvVars(raw: string, env: NodeJS.ProcessEnv = process.env): string {
  return raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_match, key: string, fallback?: string) => {
    const val = env[key];
    if (val !== undefined && val !== '') return val;
    return fallback ?? '';
  });
}

export function createDefaultHubConfig(): HubConfig {
  const defaultName = (process.env.DVA_ASSISTANT_NAME || 'D.va').trim() || 'D.va';
  return {
    assistant: {
      name: defaultName,
      welcome_title: (process.env.DVA_WELCOME_TITLE || `嗨，我是 ${defaultName}`).trim(),
      avatar_url: (process.env.DVA_AVATAR_URL || './dva2.jpg').trim() || './dva2.jpg',
      favicon_url:
        (process.env.DVA_FAVICON_URL || './favicon.png?v=black').trim() || './favicon.png?v=black',
    },
    server: {
      listen: '0.0.0.0:18800',
      public_base_url: 'http://127.0.0.1:18800',
      base_path: '',
      db_path: '~/.dva/dva.sqlite',
      context_dir: '~/.dva/context',
      admin_token: process.env.DVA_ADMIN_TOKEN || '',
    },
    features: {
      voice_enabled: false,
      car_enabled: false,
    },
    models: {
      router: {
        provider: process.env.DEEPSEEK_API_KEY ? 'deepseek' : 'codex',
        base_url: process.env.DVA_MODEL_BASE_URL || 'https://api.deepseek.com/v1',
        api_key: process.env.DEEPSEEK_API_KEY || '',
        model: process.env.DEEPSEEK_API_KEY ? 'deepseek-chat' : 'codex-default',
        codex_binary: process.env.DVA_CODEX_BINARY || 'codex',
        codex_home: process.env.CODEX_HOME || '',
        timeout_ms: 45000,
      },
      planner: {
        provider: process.env.DEEPSEEK_API_KEY ? 'deepseek' : 'codex',
        base_url: process.env.DVA_MODEL_BASE_URL || 'https://api.deepseek.com/v1',
        api_key: process.env.DEEPSEEK_API_KEY || '',
        model: process.env.DEEPSEEK_API_KEY ? 'deepseek-reasoner' : 'codex-default',
        codex_binary: process.env.DVA_CODEX_BINARY || 'codex',
        codex_home: process.env.CODEX_HOME || '',
        timeout_ms: 60000,
      },
    },
    voice: {
      asr: {
        provider: process.env.OPENAI_API_KEY ? 'openai-whisper' : 'passthrough',
        api_key: process.env.OPENAI_API_KEY || '',
      },
      tts: {
        provider: 'silent-wav',
        voice_id: 'zh_female_cancan',
        speed: 1.08,
      },
    },
    channels: {
      web_pwa: {
        enabled: true,
      },
      feishu: {
        enabled: Boolean(process.env.FEISHU_APP_ID && process.env.FEISHU_APP_SECRET),
        mode: 'websocket',
        app_id: process.env.FEISHU_APP_ID || '',
        app_secret: process.env.FEISHU_APP_SECRET || '',
        enable_native_voice_bubble: true,
      },
      car: {
        enabled: false,
        max_tts_chars: 40,
        defer_high_risk_hitl: true,
      },
    },
  };
}

export function createDefaultNodeConfig(cwd: string = process.cwd()): NodeConfig {
  const hostname = os.hostname().replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase() || 'local-mac';
  return {
    node: {
      machine_id: hostname,
      display_name: `${os.hostname()} (${os.platform()})`,
      voice_aliases: ['本机', '当前电脑', '开发机', '工作电脑'],
      hub_wss_url: 'ws://127.0.0.1:18800/ws/node',
      hub_bypass_proxy: true,
      rescue_agent: 'doubao-rescue',
      runtime_socket: '~/.dva/runtime.sock',
      token_path: '~/.dva/node.token',
      worktrees_dir: '~/.dva/worktrees',
      auto_discover_roots: ['~/Projects'],
      prevent_sleep_while_running: true,
    },
    drivers: {
      codex: {
        enabled: true,
        binary: 'codex',
        mode: 'app-server',
        network_mode: 'auto',
        voice_aliases: ['codex', '扣代克斯', '口代克斯'],
        capabilities_tags: ['backend', 'bugfix', 'oncall', 'testing'],
      },
      claude: {
        enabled: true,
        binary: 'claude',
        network_mode: 'auto',
        voice_aliases: ['claude', '克劳德'],
        capabilities_tags: ['architecture', 'refactor', 'coding'],
      },
      antigravity: {
        enabled: true,
        mode: 'conversation-service',
        network_mode: 'auto',
        voice_aliases: ['antigravity', '反重力', '安提', '杰米奈'],
        capabilities_tags: ['frontend', 'browser-verify', 'multimodal', 'design'],
      },
      'doubao-rescue': {
        enabled: true,
        mode: 'builtin-direct',
        network_mode: 'direct',
        base_url: process.env.ARK_BASE_URL || process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1',
        api_key: process.env.ARK_API_KEY || process.env.DEEPSEEK_API_KEY || '',
        model: process.env.ARK_MODEL || 'deepseek-chat',
        voice_aliases: ['豆包', '豆包工作', 'doubao'],
        capabilities_tags: ['rescue', 'network-repair', 'direct-fallback'],
      },
      dsh: {
        enabled: false,
        dsh_home: '~/.dsh',
        network_mode: 'direct',
        wake_command: 'launchctl kickstart gui/$(id -u)/com.dsh.web',
        voice_aliases: ['dsh', '深度求索'],
        capabilities_tags: ['research', 'harness', 'automation'],
      },
    },
    projects: [
      {
        id: path.basename(cwd).toLowerCase() || 'default',
        name: path.basename(cwd) || 'Default Project',
        cwd,
        sensitive: false,
        voice_aliases: ['默认项目', path.basename(cwd)],
        default_agent: 'codex',
        concurrency_policy: 'auto-worktree',
        hitl_policy: {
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
        },
      },
    ],
  };
}
