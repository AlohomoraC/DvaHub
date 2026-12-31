import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import {
  createDefaultNodeConfig,
  expandHomePath,
  interpolateEnvVars,
  type NodeConfig,
} from '@dva/protocol';

import { discoverLocalGitProjects } from './local-inspector.js';

function applyPersistedComplianceState(cfg: NodeConfig): NodeConfig {
  const stateDir = path.dirname(
    expandHomePath(cfg.node.token_path || cfg.node.runtime_socket || '~/.dva/node.token'),
  );
  const complianceFile = path.join(stateDir, 'compliance.json');
  try {
    if (fs.existsSync(complianceFile)) {
      const parsed = JSON.parse(fs.readFileSync(complianceFile, 'utf8')) as {
        dataCompliance?: boolean;
        managerAgent?: string;
      };
      if (!cfg.node.compliance_lock && typeof parsed.dataCompliance === 'boolean') {
        cfg.node.data_compliance = parsed.dataCompliance;
      }
      if (typeof parsed.managerAgent === 'string' && parsed.managerAgent.trim()) {
        cfg.node.manager_agent = parsed.managerAgent.trim();
      }
    }
  } catch {
    // ignore malformed compliance state file
  }
  if (cfg.node.compliance_lock) {
    cfg.node.data_compliance = true;
  }
  return cfg;
}

export function loadNodeConfig(configPath?: string): NodeConfig {
  const defaults = createDefaultNodeConfig();
  const candidate = expandHomePath(configPath || process.env.DVA_NODE_CONFIG || '~/.dva/node.config.yaml');
  if (!fs.existsSync(candidate)) {
    return applyPersistedComplianceState({
      ...defaults,
      projects: discoverLocalGitProjects(defaults.node.auto_discover_roots ?? ['~/Projects'], defaults.projects),
    });
  }

  const rawYaml = interpolateEnvVars(fs.readFileSync(candidate, 'utf8'));
  const parsed = (YAML.parse(rawYaml) ?? {}) as Partial<NodeConfig>;
  const nodeSection = { ...defaults.node, ...(parsed.node ?? {}) };
  const baseProjects =
    Array.isArray(parsed.projects) && parsed.projects.length > 0 ? parsed.projects : defaults.projects;

  return applyPersistedComplianceState({
    node: nodeSection,
    drivers: { ...defaults.drivers, ...(parsed.drivers ?? {}) },
    projects: discoverLocalGitProjects(nodeSection.auto_discover_roots ?? ['~/Projects'], baseProjects),
  });
}

export function readOrSaveNodeToken(tokenPathInput: string | undefined, newToken?: string): string {
  const tokenPath = expandHomePath(tokenPathInput || '~/.dva/node.token');
  if (newToken !== undefined) {
    fs.mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tokenPath, newToken.trim(), { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(tokenPath, 0o600);
    } catch {
      // Ignore on filesystems without POSIX chmod
    }
    return newToken.trim();
  }

  if (process.env.DVA_NODE_TOKEN) {
    return process.env.DVA_NODE_TOKEN.trim();
  }

  if (fs.existsSync(tokenPath)) {
    return fs.readFileSync(tokenPath, 'utf8').trim();
  }

  return '';
}
