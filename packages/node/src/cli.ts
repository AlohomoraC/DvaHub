#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { createDefaultNodeConfig, expandHomePath } from '@dva/protocol';
import { inspectLocalClientState } from './local-inspector.js';
import { loadNodeConfig, readOrSaveNodeToken } from './config-loader.js';
import { DvaNodeDaemon } from './daemon.js';
import { installDaemonService, runNodeDoctor } from './doctor.js';

// Ensure launchd / systemd service environments always populate HOME & USER for Go/Rust CLIs (e.g. agy, codex).
if (!process.env.HOME) {
  process.env.HOME = os.homedir();
}
if (!process.env.USER) {
  try {
    process.env.USER = os.userInfo().username;
  } catch {
    // ignore
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const sub = args[0] || 'start';

  const configFlagIdx = args.indexOf('--config');
  const configPath = configFlagIdx >= 0 ? args[configFlagIdx + 1] : undefined;

  if (sub === 'init-config') {
    const target = expandHomePath(args[1] || '~/.dva/node.config.yaml');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, YAML.stringify(createDefaultNodeConfig()), 'utf8');
    console.log(`[dva-node] Wrote default node configuration to ${target}`);
    return;
  }

  const config = loadNodeConfig(configPath);

  if (sub === 'sessions') {
    const snapshot = inspectLocalClientState({ ...config, projects: [] }, { includeAllSessions: true });
    if (args.includes('--json')) {
      console.log(JSON.stringify({
        sessions: snapshot.nativeThreads, goals: snapshot.nativeGoals,
        warnings: snapshot.sessionReadWarnings ?? [],
      }));
    } else {
      for (const warning of snapshot.sessionReadWarnings ?? []) console.error(warning);
      for (const t of snapshot.nativeThreads) {
        console.log([t.client, t.projectName, t.status ?? (t.isRunningNow ? 'running' : 'unknown'), t.title].join('\t'));
      }
    }
    return;
  }

  if (sub === 'pair') {
    const hubWssUrl = args[1];
    const code = args[2];
    if (!hubWssUrl || !code) {
      console.error('Usage: dva-node pair <ws(s)://hub-host/ws/node> <6-digit-code>');
      process.exit(1);
    }

    const parsedUrl = new URL(hubWssUrl);
    const basePath = parsedUrl.pathname.replace(/\/ws\/node\/?$/, '');
    const httpBase = `${parsedUrl.protocol === 'wss:' ? 'https:' : 'http:'}//${parsedUrl.host}${basePath}`;
    const res = await fetch(`${httpBase}/api/v1/pairing/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: code.trim(),
        machineId: config.node.machine_id,
        displayName: config.node.display_name,
        voiceAliases: config.node.voice_aliases,
      }),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Pairing failed (HTTP ${res.status}): ${errText}`);
    }

    const data = (await res.json()) as { token: string };
    readOrSaveNodeToken(config.node.token_path, data.token);

    const cfgFile = expandHomePath(configPath || '~/.dva/node.config.yaml');
    config.node.hub_wss_url = hubWssUrl;
    fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
    fs.writeFileSync(cfgFile, YAML.stringify(config), 'utf8');

    console.log(`[dva-node] Successfully paired machine '${config.node.machine_id}' with ${httpBase}`);
    console.log(`[dva-node] Device token saved (0600) to ${expandHomePath(config.node.token_path || '~/.dva/node.token')}`);
    return;
  }

  if (sub === 'doctor') {
    const token = readOrSaveNodeToken(config.node.token_path);
    const daemon = new DvaNodeDaemon({ config, token });
    const report = await runNodeDoctor(config, daemon.drivers);
    console.log(`\nD.va Node Doctor — Machine: ${config.node.machine_id} (${config.node.display_name})\n`);
    for (const c of report.checks) {
      const badge = c.ok ? 'PASS' : 'WARN';
      console.log(`  [${badge}] [${c.category}] ${c.name} — ${c.detail}`);
    }
    console.log('');
    process.exit(report.allHealthy ? 0 : 1);
  }

  if (sub === 'service' && args[1] === 'install') {
    const cliScriptPath = fileURLToPath(import.meta.url);
    const dryRun = args.includes('--dry-run');
    const installed = installDaemonService({ cliScriptPath, configPath, dryRun });
    console.log(`[dva-node] Service manifest (${installed.platform}): ${installed.serviceFilePath}`);
    if (installed.platform === 'darwin') {
      console.log(`  Activate with: launchctl load -w ${installed.serviceFilePath}`);
    } else {
      console.log(`  Activate with: systemctl --user enable --now dva-node.service`);
    }
    return;
  }

  const token = readOrSaveNodeToken(config.node.token_path) || 'dev-token';
  const daemon = new DvaNodeDaemon({ config, token });
  await daemon.start();
  console.log(`[dva-node] Daemon online for machine '${config.node.machine_id}' -> ${config.node.hub_wss_url}`);
  console.log(`[dva-node] External runtime socket listening at ${expandHomePath(config.node.runtime_socket)}`);

  const shutdown = async () => {
    console.log('\n[dva-node] Stopping daemon...');
    await daemon.stop();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error('[dva-node] Fatal error:', err);
  process.exit(1);
});
