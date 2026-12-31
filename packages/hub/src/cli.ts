#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { createDefaultHubConfig, expandHomePath } from '@dva/protocol';
import { loadHubConfig } from './config-loader.js';
import { DvaHubServer } from './server.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const subcommand = args[0] || 'start';

  if (subcommand === 'init-config') {
    const target = expandHomePath(args[1] || '~/.dva/hub.config.yaml');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, YAML.stringify(createDefaultHubConfig()), 'utf8');
    console.log(`[dva-hub] Wrote default configuration to ${target}`);
    return;
  }

  const configFlagIdx = args.indexOf('--config');
  const configPath = configFlagIdx >= 0 ? args[configFlagIdx + 1] : undefined;
  const config = loadHubConfig(configPath);
  const dbFlagIdx = args.indexOf('--db');
  if (dbFlagIdx >= 0 && args[dbFlagIdx + 1]) {
    config.server.db_path = args[dbFlagIdx + 1]!;
  }

  if (subcommand === 'pair-code') {
    const hubUrl = config.server.public_base_url.replace(/\/+$/, '');
    const res = await fetch(`${hubUrl}/api/v1/pairing/code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ machineHint: args[1] }),
    });
    if (!res.ok) {
      throw new Error(`Failed to request pairing code from ${hubUrl}: HTTP ${res.status}`);
    }
    const data = (await res.json()) as { code: string; expiresAt: number };
    console.log(`\n  D.va One-Time Pairing Code: ${data.code}`);
    console.log(`  Valid until: ${new Date(data.expiresAt).toLocaleTimeString()}`);
    console.log(`  Run on client: dva-node pair ${hubUrl.replace(/^http/, 'ws')}/ws/node ${data.code}\n`);
    return;
  }

  const devMode = args.includes('--dev');
  const hub = new DvaHubServer({ config, allowDevAutoRegister: devMode });
  const { host, port } = await hub.start();
  const pairing = hub.db.createPairingCode(10 * 60 * 1000, 'bootstrap');

  console.log(`[dva-hub] Listening on http://${host}:${port}`);
  console.log(`[dva-hub] Web/PWA Workbench: http://127.0.0.1:${port}/`);
  console.log(`[dva-hub] Mobile Voice Walkie-Talkie: http://127.0.0.1:${port}/voice`);
  console.log(`[dva-hub] CarPlay Fullscreen Mode: http://127.0.0.1:${port}/car`);
  console.log(`[dva-hub] Node WSS Endpoint: ws://127.0.0.1:${port}/ws/node`);
  console.log(`[dva-hub] Bootstrap 6-digit pairing code (10m): ${pairing.code}`);

  const shutdown = async () => {
    console.log('\n[dva-hub] Shutting down gracefully...');
    await hub.stop();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error('[dva-hub] Fatal error:', err);
  process.exit(1);
});
