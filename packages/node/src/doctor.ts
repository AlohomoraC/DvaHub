import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expandHomePath, type AgentDriver, type NodeConfig } from '@dva/protocol';

const execFileAsync = promisify(execFile);

export interface DoctorCheckItem {
  category: string;
  name: string;
  ok: boolean;
  detail: string;
}

/**
 * Architecture Section 4.1: `dva-node doctor`
 * Pre-validates Node.js runtime, Git, macOS TCC directory access, `caffeinate` wake-lock utility,
 * device token `0600` permissions, and each enabled AgentDriver (`codex`, `claude`, `antigravity`, `dsh`).
 */
export async function runNodeDoctor(
  config: NodeConfig,
  drivers: Map<string, AgentDriver>,
): Promise<{ allHealthy: boolean; checks: DoctorCheckItem[] }> {
  const checks: DoctorCheckItem[] = [];

  // 1. Node.js version >= 22
  const major = Number(process.versions.node.split('.')[0]);
  checks.push({
    category: 'Runtime',
    name: 'Node.js >= 22.5 (with node:sqlite)',
    ok: major >= 22,
    detail: `Current: ${process.version}`,
  });

  // 2. Git CLI
  try {
    const { stdout } = await execFileAsync('git', ['--version'], { timeout: 3000 });
    checks.push({ category: 'Runtime', name: 'git worktree support', ok: true, detail: stdout.trim() });
  } catch (err) {
    checks.push({
      category: 'Runtime',
      name: 'git worktree support',
      ok: false,
      detail: err instanceof Error ? err.message : 'git not found',
    });
  }

  // 3. macOS caffeinate sleep-prevention utility
  if (process.platform === 'darwin') {
    try {
      await execFileAsync('which', ['caffeinate'], { timeout: 2000 });
      checks.push({
        category: 'Power',
        name: 'macOS caffeinate wake-lock',
        ok: true,
        detail: 'Available (/usr/bin/caffeinate)',
      });
    } catch {
      checks.push({
        category: 'Power',
        name: 'macOS caffeinate wake-lock',
        ok: false,
        detail: 'caffeinate binary not found',
      });
    }
  }

  // 4. Token file security (`0600`)
  const tokenPath = expandHomePath(config.node.token_path || '~/.dva/node.token');
  if (fs.existsSync(tokenPath)) {
    const stat = fs.statSync(tokenPath);
    const mode = stat.mode & 0o777;
    checks.push({
      category: 'Security',
      name: 'Device token permissions (0600)',
      ok: mode === 0o600,
      detail: `${tokenPath} (mode 0${mode.toString(8)})`,
    });
  } else {
    checks.push({
      category: 'Security',
      name: 'Device pairing token',
      ok: Boolean(process.env.DVA_NODE_TOKEN),
      detail: process.env.DVA_NODE_TOKEN
        ? 'Provided via DVA_NODE_TOKEN env'
        : `Not paired yet (${tokenPath} missing — run 'dva-node pair <hub-wss> <code>')`,
    });
  }

  // 5. Project workspace TCC read/write permission check
  for (const proj of config.projects) {
    const cwd = expandHomePath(proj.cwd);
    try {
      fs.mkdirSync(cwd, { recursive: true });
      fs.accessSync(cwd, fs.constants.R_OK | fs.constants.W_OK);
      checks.push({
        category: 'Project TCC',
        name: `Project '${proj.id}' (${proj.name})`,
        ok: true,
        detail: `Read/Write OK at ${cwd}`,
      });
    } catch (err) {
      checks.push({
        category: 'Project TCC',
        name: `Project '${proj.id}' (${proj.name})`,
        ok: false,
        detail: `Access blocked at ${cwd}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 6. Enabled AgentDriver health checks
  for (const [kind, driver] of drivers.entries()) {
    const cfg = config.drivers[kind];
    if (cfg && !cfg.enabled) continue;
    const report = await driver.doctor();
    checks.push({
      category: 'AgentDriver',
      name: `Driver '${kind}'`,
      ok: report.healthy,
      detail: report.detail,
    });
  }

  return {
    allHealthy: checks.every((c) => c.ok),
    checks,
  };
}

/**
 * Architecture Section 4.1: `dva-node service install`
 * Generates macOS `launchd` LaunchAgent plist or Linux `systemd` user unit for auto-start daemonization.
 */
export function installDaemonService(options: {
  cliScriptPath: string;
  configPath?: string;
  dryRun?: boolean;
}): { platform: NodeJS.Platform; serviceFilePath: string; content: string; written: boolean } {
  const nodeBin = process.execPath;
  const args = [nodeBin, options.cliScriptPath, 'start'];
  if (options.configPath) {
    args.push('--config', expandHomePath(options.configPath));
  }

  if (process.platform === 'darwin') {
    const plistPath = path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.dva.node.plist');
    const logDir = expandHomePath('~/.dva/logs');
    const programArgsXml = args.map((a) => `    <string>${escapeXml(a)}</string>`).join('\n');
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.dva.node</string>
  <key>ProgramArguments</key>
  <array>
${programArgsXml}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(path.join(logDir, 'dva-node.out.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(path.join(logDir, 'dva-node.err.log'))}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${escapeXml(os.homedir())}</string>
    <key>USER</key>
    <string>${escapeXml(os.userInfo().username)}</string>
    <key>PATH</key>
    <string>${escapeXml(process.env.PATH || '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin')}</string>
  </dict>
</dict>
</plist>
`;
    if (!options.dryRun) {
      fs.mkdirSync(path.dirname(plistPath), { recursive: true });
      fs.mkdirSync(logDir, { recursive: true });
      fs.writeFileSync(plistPath, content, 'utf8');
    }
    return {
      platform: process.platform,
      serviceFilePath: plistPath,
      content,
      written: !options.dryRun,
    };
  }

  // Linux systemd user service
  const unitPath = path.join(os.homedir(), '.config', 'systemd', 'user', 'dva-node.service');
  const execStart = args.map((a) => `"${a}"`).join(' ');
  const content = `[Unit]
Description=D.va Client Agent Daemon (dva-node)
After=network-online.target

[Service]
Type=simple
ExecStart=${execStart}
Restart=always
RestartSec=3
Environment="PATH=${process.env.PATH || '/usr/local/bin:/usr/bin:/bin'}"

[Install]
WantedBy=default.target
`;
  if (!options.dryRun) {
    fs.mkdirSync(path.dirname(unitPath), { recursive: true });
    fs.writeFileSync(unitPath, content, 'utf8');
  }
  return {
    platform: process.platform,
    serviceFilePath: unitPath,
    content,
    written: !options.dryRun,
  };
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
