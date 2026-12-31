# DvaHub 5 分钟快速开始（Quickstart）

本文档介绍如何在本地或云服务器上快速启动控制中心（`dva-hub`），并将你的开发电脑（`dva-node`）配对接入。支持由本地 Coding Agent（Claude Code / Codex / Antigravity）按本指南自动引导完成安装。

## 前置条件

- **Node.js `>= 22.5`**（推荐 Node.js 24 LTS）与 **Git**
- 客户端电脑已安装并登录至少一种本地编码 Agent（如 `codex`、`claude`、`antigravity` CLI，或配置直连模型 API Key）

> **给执行自动安装的 Coding Agent 的操作清单（Agent Execution Checklist）**
> 1. **确认模式**：询问用户是 **模式 A（部署新 `dva-hub` + 接入本机）** 还是 **模式 B（仅将本机作为 `dva-node` 接入已有 Hub）**。
> 2. **模式 A 执行步骤**：克隆仓库 → `cp .env.example .env` → 若为公网/Docker 部署，用 `openssl rand -hex 24` 生成 `DVA_ADMIN_TOKEN` 并填入用户提供的管理员邮箱 `DVA_ALLOWED_EMAILS`、模型密钥（如 `DEEPSEEK_API_KEY`）及可选 `DVA_ASSISTANT_NAME` → 启动 `docker compose up -d --build`（或本地 `npm install && npm run build && npm run hub`）→ 提取 6 位配对码完成本机配对。
> 3. **模式 B 执行步骤**：向用户确认已有 Hub 地址（如 `https://hub.example.com/dva`）与 6 位配对码，直接执行 `curl -fsSL <HUB_URL>/install-node.sh | bash -s -- <配对码>`（或从源码编译运行 `pair` + `service install`）；若用户要求开启本机数据合规，在 `~/.dva/node.config.yaml` 的 `node:` 下写入 `data_compliance: true`（及可选 `compliance_lock: true`）并重启 `dva-node` 服务。
> 4. **验收**：运行 `dva-node doctor`（或 `npm run node-agent -- doctor`）与 `curl -fsSL <HUB_URL>/api/v1/health` 验证 `onlineMachines >= 1`。

---

## 方式 A：源码启动（最快本地体验）

### 1. 编译并启动中心控制面 `dva-hub`

```bash
cp .env.example .env
# 按需编辑 .env：填入 DEEPSEEK_API_KEY（若本机已安装登录 codex / agy 也可直接零密钥复用），可自定义 DVA_ASSISTANT_NAME

npm install
npm run build
npm run hub
```

启动后终端会打印访问地址（默认 `http://127.0.0.1:18800/`）以及一个 **6 位一次性配对码**（10 分钟有效）。

### 2. 配对并启动客户端守护节点 `dva-node`

打开另一个终端（或在另一台开发机上克隆编译后，将地址替换为 `wss://你的域名/ws/node`）：

```bash
# 1. 环境自检（自动探测本机 Codex / Claude / Antigravity 版本、登录态与项目目录）
npm run node-agent -- doctor

# 2. 使用 6 位配对码绑定到 Hub（自动签发本机 0600 权限长效设备凭证 ~/.dva/node.token）
npm run node-agent -- pair ws://127.0.0.1:18800/ws/node <6位配对码>

# 3. 启动客户端节点（或执行 `npm run node-agent -- service install` 注册为开机自启服务）
npm run node-agent -- start
```

---

## 方式 B：Docker Compose 自托管部署（适合云服务器 / NAS）

### 1. 在服务器上一键拉起 `dva-hub`

```bash
cp .env.example .env
# 编辑 .env，务必设置强随机 DVA_ADMIN_TOKEN 与 DVA_ALLOWED_EMAILS
docker compose up -d --build
```

- 如需挂载在现有域名的子路径（例如 `https://hub.example.com/dva/`），可直接参考 [`deploy/hh-server/Caddyfile.snippet`](../deploy/hh-server/Caddyfile.snippet)（务必开启 `flush_interval -1` 以保障 SSE 逐字流式零缓冲透传）。

### 2. 网页一键生成一行命令接入任意开发机

1. 打开浏览器访问你的 Hub Web 控制台（首次启用 `DVA_ADMIN_TOKEN` 时，输入该引导口令进入 **「设置 → 安全」** 配置 SMTP 与白名单邮箱，保存后自动升级为 **邮箱验证码登录**）；
2. 打开 **「设置 → 客户端 → 接入新设备」**，复制自动生成的一行安装与配对命令：
   ```bash
   curl -fsSL https://hub.example.com/install-node.sh | bash -s -- <6位配对码>
   ```
3. 在你的工作 Mac 或家里开发机终端粘贴执行，即可自动下载客户端运行时、完成配对并注册为 `launchd` / `systemd` 后台常驻服务。

---

## 下一步：打造你的专属助手

- **自定义助手名字与头像**：打开 **「设置 → 外观」**，修改助手名称、首页欢迎语与自定义聊天头像；
- **注入助手灵魂与全局记忆**：打开 **「设置 → 记忆」**，一键切换或编写 `SOUL.md` 角色性格，并在 `MEMORY.md`（或直接对助手发送 `记住：...`）沉淀你的项目口语简称与工程偏好；
- **按设备开启数据合规**：打开 **「设置 → 客户端」**，为公司电脑开启 **「数据合规模式」**，确保源码与补丁 100% 不出本机。
