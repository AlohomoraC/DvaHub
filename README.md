[English](README.md) · [简体中文](README.zh-CN.md)

# DvaHub

**DvaHub** (*Distributed Virtual Agents Hub*) is a self-hosted control plane that lets you chat with a customizable supervisor assistant and delegate coding tasks across your own machines running **Codex**, **Claude Code**, **Antigravity**, **WorkBuddy**, or **DeepSeek Harness (DSH)**.

![DvaHub System Architecture](docs/dvahub.svg)

`dva-hub` never clones your repositories or edits code in the cloud. Each workstation runs `dva-node`, connects outbound over WebSocket (no open client ports), executes tasks locally, and writes directly to your native CLI session history. For the full protocol and subsystem specification, see [System Architecture (`docs/architecture.md`)](docs/architecture.md).

## Features

- **Single conversation, inline tasks.** Discuss plans and dispatch work in the same chat thread. Tasks render as collapsible inline cards with live steps, summaries, and one-click retry or cancellation, and short follow-up confirmations automatically carry the discussed context.
- **Multi-device & multi-agent orchestration.** Manage work and personal machines in one place. Cross-module tasks delegate to a local Client Manager on the target machine to run multiple local agents in isolated `git worktree` branches in parallel.
- **Per-machine data compliance.** Enable **Data Compliance Mode** (plus an optional local `compliance_lock: true`) on corporate laptops so source files, raw Git diffs, and terminal streams are stripped before leaving the device.
- **Artifact preview, Diff rework & merge.** On unrestricted machines, inspect rendered Markdown, review syntax-highlighted diffs, leave line comments for rework, or merge worktree branches from the side pane.
- **Native CLI continuity.** Dispatched tasks map to real local `Codex` / `Claude Code` / `Antigravity` sessions, so you can pick up any task directly in your desktop app or terminal.
- **Security & audit.** Allowlisted email one-time passcode (OTP) login with 7-day sessions, remote approval gates for high-risk commands, live operation audit logs, and automated email digests.

## Quick start

Requires **Node.js `>=22.5`** (Node.js 24 recommended) and **Git**. See [Quickstart (`docs/QUICKSTART.md`)](docs/QUICKSTART.md) for subpath reverse-proxy and daemon setup.

### Option A: Let your coding agent set it up (recommended)

Paste the following prompt into **Claude Code**, **Codex**, or **Antigravity** on your machine:

```text
Install and configure DvaHub (https://github.com/AlohomoraC/DvaHub.git) for me by following docs/QUICKSTART.md and docs/CONFIGURATION.md:
1. Ask whether I want to (A) deploy a new dva-hub control plane (local or Docker) and pair this machine, or (B) connect this machine as a dva-node client to an existing Hub URL.
2. Ask me for the required settings (model API key and assistant name for a new Hub; or Hub URL, 6-digit pairing code, and whether to enable Data Compliance Mode for this machine).
3. Run environment checks (`doctor`), complete installation and pairing, register the background service, and verify that the node is online.
```

### Option B: Manual setup

#### 1. Start `dva-hub`

**Docker Compose:**

```sh
git clone https://github.com/AlohomoraC/DvaHub.git
cd DvaHub
cp .env.example .env      # set DVA_ADMIN_TOKEN, DVA_ALLOWED_EMAILS, and model API keys
docker compose up -d --build
```

**From source:**

```sh
cp .env.example .env
npm install && npm run build
npm run hub
```

#### 2. Pair a client machine

Open `http://127.0.0.1:18800/`, go to **Settings → Clients → Connect New Device**, and run the generated one-line command on your Mac or Linux machine:

```sh
curl -fsSL https://hub.example.com/install-node.sh | bash -s -- <6-digit-code>
```

Or pair from a local checkout:

```sh
npm run node-agent -- doctor
npm run node-agent -- pair ws://127.0.0.1:18800/ws/node <6-digit-code>
npm run node-agent -- start
```

## Configuration

All settings can be configured via `.env`, YAML files, or live in the Web **Settings** dialog. Full field reference: [Configuration Guide (`docs/CONFIGURATION.md`)](docs/CONFIGURATION.md).

| Area | Supported Options | Where to Configure |
| :--- | :--- | :--- |
| **Assistant Identity** | Custom assistant `name` (default `D.va`), `welcome_title`, and custom `avatar_url` / uploaded image | `.env` (`DVA_ASSISTANT_NAME`), `hub.config.yaml` (`assistant`), or **Settings → Appearance** |
| **Soul & Memory** | Persona & tone in `~/.dva/context/SOUL.md` (presets: *Lead*, *Jarvis*, *Hacker*, *Advisor*); startup rules & aliases in `MEMORY.md` (or send `记住：...` in chat) | `~/.dva/context/`, or **Settings → Memory** |
| **Supervisor Models** | `deepseek`, `openai-compatible` endpoints, `doubao` (Ark), or host-authenticated `codex` (OpenAI GPT) & `gemini` (`agy`) runtimes with live quota display | `.env`, `hub.config.yaml` (`models`), or **Settings → Models** |
| **Client Governance** | `display_name`, `auto_discover_roots`, local `manager_agent` (`auto` / `codex` / `claude` / `antigravity` / `workbuddy`), `data_compliance`, and `compliance_lock` | `~/.dva/node.config.yaml`, or **Settings → Clients** |
| **Local Drivers** | Built-in `codex`, `claude`, `antigravity`, `dsh`, direct API fallback (`RescueHook`), plus external agents over `~/.dva/runtime.sock` | `~/.dva/node.config.yaml` (`drivers`) |
| **Auth & Channels** | Bootstrap `admin_token`, allowlisted Email OTP + SMTP audit digests, Feishu WebSocket bot (`FEISHU_APP_ID`), and voice/CarPlay switches | `.env`, `hub.config.yaml`, or **Settings → Security** |

## Verify from source

```sh
npm run build && npm run typecheck && npm test && npm run bench:local
```

## Documentation

- [Quickstart Guide](docs/QUICKSTART.md) — Local, Docker, and client daemon installation
- [Configuration Reference](docs/CONFIGURATION.md) — Environment variables, `SOUL.md`, models, compliance, and Caddy/Nginx proxy snippets
- [System Architecture](docs/architecture.md) — Detailed technical design, RPC protocol, database schema, and subsystems
- [Engineering & UI Contract](AGENTS.md) · [Security Policy](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [MIT License](LICENSE)
