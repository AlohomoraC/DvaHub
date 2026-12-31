import fs from 'node:fs';
import YAML from 'yaml';
import {
  createDefaultHubConfig,
  expandHomePath,
  interpolateEnvVars,
  type HubConfig,
} from '@dva/protocol';

export function loadHubConfig(configPath?: string): HubConfig {
  const defaults = createDefaultHubConfig();
  const candidate = expandHomePath(configPath || process.env.DVA_HUB_CONFIG || '~/.dva/hub.config.yaml');
  if (!fs.existsSync(candidate)) {
    return defaults;
  }

  const rawYaml = interpolateEnvVars(fs.readFileSync(candidate, 'utf8'));
  const parsed = (YAML.parse(rawYaml) ?? {}) as Partial<HubConfig>;

  return {
    assistant: { ...defaults.assistant!, ...(parsed.assistant ?? {}) },
    server: { ...defaults.server, ...(parsed.server ?? {}) },
    features: { ...defaults.features, ...(parsed.features ?? {}) },
    models: {
      router: { ...defaults.models.router, ...(parsed.models?.router ?? {}) },
      planner: { ...defaults.models.planner, ...(parsed.models?.planner ?? {}) },
    },
    voice: {
      asr: { ...defaults.voice.asr, ...(parsed.voice?.asr ?? {}) },
      tts: { ...defaults.voice.tts, ...(parsed.voice?.tts ?? {}) },
    },
    channels: {
      web_pwa: { ...defaults.channels.web_pwa, ...(parsed.channels?.web_pwa ?? {}) },
      feishu: { ...defaults.channels.feishu, ...(parsed.channels?.feishu ?? {}) },
      car: { ...defaults.channels.car, ...(parsed.channels?.car ?? {}) },
    },
  };
}
