[English](README.md) · [简体中文](README.zh-CN.md)

# DvaHub

**DvaHub**（*Distributed Virtual Agents Hub*）是一个自托管的跨设备个人助手与多 Agent 编排中心：你可以在浏览器、手机 PWA 或飞书里与可自定义身份和灵魂的主管助手对话，将研发任务派发到你各台电脑上的 **Codex**、**Claude Code**、**Antigravity**、**WorkBuddy** 或 **DeepSeek Harness (DSH)** 本地执行。

![DvaHub 系统架构图](docs/dvahub.svg)

`dva-hub` 不克隆业务仓库，也不在云端执行代码。每台开发机运行轻量守护进程 `dva-node` 并通过反向 WebSocket 主动连入 Hub（客户端零端口暴露），所有代码读写、Git Worktree 并发与原生 CLI 会话均留存本机。完整协议与子系统设计见 [系统详细架构方案 (`docs/architecture.md`)](docs/architecture.md)。

## 核心功能

- **单一对话流与内联任务卡片**：在同一对话中探讨方案并派发任务（简短确认可自动携带当前讨论上下文）；任务以可折叠卡片内联展示实时进展与结果摘要，支持一键终止、重试与追问。
- **跨设备与异构 Agent 协同**：统一纳管工作电脑与个人开发机；跨模块任务自动交由目标机器的本机 Client Manager 在隔离 `git worktree` 中并行调度多个本地 Agent 完成后汇总。
- **分客户端数据合规锁**：支持按设备独立开启「数据合规模式」（及本机 `compliance_lock: true` 物理硬锁），出站与入站双端剥离源码全文、`unifiedDiff` 与终端流，源码不出本机。
- **产出预览、Diff 批注返工与合并**：未开启合规限制的设备可在右侧检视栏直接预览 Markdown、查看代码 Diff、添加行级批注打回返工或一键合并分支。
- **原生工具无缝续接**：派发的任务直接写入本机 `Codex` / `Claude Code` / `Antigravity` 原生会话库，随时可回到桌面端或终端接管继续。
- **邮箱验证与全链路审计**：支持白名单邮箱单次验证码登录（7 天会话有效期）、高危命令远程审批、实时操作审计台与关键事件自动邮件汇报。

## 快速开始

需要 **Node.js `>=22.5`**（推荐 Node.js 24）与 **Git**。子路径反向代理与后台开机自启详见 [快速开始 (`docs/QUICKSTART.md`)](docs/QUICKSTART.md)。

### 方式一：让本地 Agent 自动安装（推荐）

直接将以下 Prompt 发给你电脑上的 **Claude Code**、**Codex** 或 **Antigravity**：

```text
请参照 https://github.com/AlohomoraC/DvaHub.git 中的 docs/QUICKSTART.md 与 docs/CONFIGURATION.md 帮我安装并配置 DvaHub：
1. 先问我是要（A）部署一套新的 dva-hub 控制面（本地或 Docker）并接入当前电脑，还是（B）仅将当前电脑作为 dva-node 客户端接入已有的 Hub 地址；
2. 按需向我确认必要配置（部署新 Hub 时确认模型 API Key 与助手名称；接入客户端时确认 Hub 地址、6 位配对码以及本机是否开启数据合规模式）；
3. 自动完成环境自检（doctor）、安装与配对、注册后台常驻服务，并验证节点已在线就绪。
```

### 方式二：手动命令部署

#### 1. 启动 `dva-hub`

**Docker Compose 部署：**

```sh
git clone https://github.com/AlohomoraC/DvaHub.git
cd DvaHub
cp .env.example .env      # 按需配置 DVA_ADMIN_TOKEN、DVA_ALLOWED_EMAILS 与模型密钥
docker compose up -d --build
```

**源码本地启动：**

```sh
cp .env.example .env
npm install && npm run build
npm run hub
```

#### 2. 配对接入客户端电脑

浏览器打开 `http://127.0.0.1:18800/`，在 **「设置 → 客户端 → 接入新设备」** 生成带 6 位配对码的安装命令，到目标 Mac / Linux 终端执行：

```sh
curl -fsSL https://hub.example.com/install-node.sh | bash -s -- <6位配对码>
```

或从本地源码目录配对启动：

```sh
npm run node-agent -- doctor
npm run node-agent -- pair ws://127.0.0.1:18800/ws/node <6位配对码>
npm run node-agent -- start
```

## 支持的配置项

所有配置项均支持通过 `.env` 环境变量、YAML 配置文件或 Web **「设置」** 弹窗可视化管理，完整字段说明见 [配置全解手册 (`docs/CONFIGURATION.md`)](docs/CONFIGURATION.md)。

| 配置维度 | 支持的配置项 | 配置入口 |
| :--- | :--- | :--- |
| **助手身份与外观** | 助手显示名称（默认 `D.va`）、首页欢迎语、自定义聊天头像（上传图片 / 预设 / 外部链接） | `.env` (`DVA_ASSISTANT_NAME`)、`hub.config.yaml` (`assistant`) 或 **设置 → 外观** |
| **灵魂设定与记忆** | `~/.dva/context/SOUL.md` 角色性格设定（内置 `研发主管` / `贾维斯` / `极简黑客` / `技术顾问` 预设）；`MEMORY.md` 全局偏好与设备别名（支持聊天发送 `记住：...`） | `~/.dva/context/` 或 **设置 → 记忆** |
| **主管大脑模型** | `deepseek`、任意 `openai-compatible` 接口、`doubao`（火山方舟），或宿主机已登录的 `codex`（OpenAI GPT）与 `gemini`（`agy`）运行时及实时额度显示 | `.env`、`hub.config.yaml` (`models`) 或 **设置 → 模型** |
| **客户端治理策略** | 设备重命名、仓库自动发现目录 `auto_discover_roots`、本机协同 `manager_agent`（`auto` / 指定引擎）、`data_compliance` 数据合规开关与本机 `compliance_lock` 硬锁 | `~/.dva/node.config.yaml` 或 **设置 → 客户端** |
| **本地 Agent 驱动** | 内置 `codex`、`claude`、`antigravity`、`dsh`、网络异常直连救急 `RescueHook`、命令审批白名单 `hitl_policy`，及 `~/.dva/runtime.sock` 外部进程接入 | `~/.dva/node.config.yaml` (`drivers` / `projects`) |
| **安全认证与多端通道** | 初始引导口令 `admin_token`、白名单邮箱 OTP + SMTP 自动汇报邮件、飞书长连接机器人（`FEISHU_APP_ID`）、语音与车载特性开关 | `.env`、`hub.config.yaml` 或 **设置 → 安全** |

## 源码构建与验证

```sh
npm run build && npm run typecheck && npm test && npm run bench:local
```

## 技术方案与文档

- [快速开始 (`docs/QUICKSTART.md`)](docs/QUICKSTART.md) — 本地、Docker 与客户端常驻服务安装步骤
- [配置手册 (`docs/CONFIGURATION.md`)](docs/CONFIGURATION.md) — 环境变量、`SOUL.md`、多源模型、合规锁与 Caddy/Nginx 反代示例
- [系统详细架构方案 (`docs/architecture.md`)](docs/architecture.md) — 总体拓扑、双向 WSS RPC 协议、SQLite 表结构与子系统设计
- [工程与前端设计规范 (`AGENTS.md`)](AGENTS.md) · [安全策略 (`SECURITY.md`)](SECURITY.md) · [贡献指南 (`CONTRIBUTING.md`)](CONTRIBUTING.md) · [MIT License](LICENSE)
