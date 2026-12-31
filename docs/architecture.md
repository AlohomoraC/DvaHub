# DvaHub 系统详细架构设计方案（v3.0 · Web 全控面与多端 SSE 基座）

**DvaHub**（**D**istributed **V**irtual **A**gents **Hub**）是一个自托管的跨端个人超级助手与多 Agent 协同调度中心。

> [!NOTE]
> **v3.0 分期落地策略（当前处于一期 Phase 1）**
> - **一期（Phase 1 · 当前）**：聚焦 **Web 全功能控制台（桌面 + 手机浏览器自适应）+ `dva-hub`（自托管云服务器或本地容器，支持 `https://hub.example.com/dva/` 子路径挂载）+ `dva-node`（本机守护节点）**。将所有中心控制能力（多模型大脑热配置、DeepSeek / OpenAI 兼容 API 接入、File-First `SOUL.md` & `MEMORY.md` 灵魂与三层记忆、审批与 Worktree Diff 一键合并、客户端网络异常救急转交 `RescueHook`）全部沉淀为标准 REST API 与支持 `Last-Event-ID` 断点续传的 **命名帧 SSE 流**；语音与车载入口默认通过特性开关按需启用。
> - **二期（Phase 2 · 规划）**：直接复用一期定型的 `dva-hub` 标准 REST + 命名帧 SSE 接口，构建原生 Swift 6 + SwiftUI `dva-ios` 客户端及恢复语音/车载端，服务端无需返工。

> [!IMPORTANT]
> **五大核心架构原则**
> 1. **薄路由 + 按需 DAG 编排**：`dva-hub` 不复制客户端本地的研发凭证与专用 CLI/MCP 工具，业务上下文由客户端 Agent 就地拉取；仅在跨模块多 Agent 协同任务时启动顶层契约与 DAG 编排。
> 2. **摘要常推，明细按需拉（Push Summary, Pull Detail）**：关键里程碑步骤、HITL 请求、最终 Markdown 结论与语音摘要经 WSS 实时落库 Hub（客户端离线仍可随时查阅/听取）；高频终端流与大体积 Diff 仅在 Web 端主动打开详情时按需推流。
> 3. **双视图产出与模态镜像语音（Dual-View & Modality Mirroring）**：任务结项时后台自动预提炼眼看的 `final_summary_md` 与耳听的纯结果 `voice_brief`（四不讲、三必讲）；默认“语音问回语音、打字问回文字”，支持一句话显式覆盖，且发语音必附 2 行文字兜底。
> 4. **渠道无关的交互总线（Channel-Agnostic HITL）**：权限与决策请求抽象为统一协议，在 Web（Side-by-Side Diff / 快捷键）、IM（交互卡片）、车载（安全静默挂起）多端同步呈现，采用 `First-Responder` 乐观锁实现任一端响应即全局消警。
> 5. **插件化 Runtime SPI**：通过声明式配置与统一 `AgentDriver` 接口（加本地 `~/.dva/runtime.sock` 外部进程协议），原生覆盖 `codex`、`claude`、`antigravity`、`dsh` 并支持零侵入扩展新 Agent。

---

## 1. D.va 产品形态、硬件设备与前置准备

### 1.1 D.va 是什么形式？（免原生 App 开发的轻量化四位一体形态）

D.va **不是一个需要上架应用商店的重型原生 App**，而是由 **「1 个轻量中心服务 + N 个客户端后台守护进程 + 3 类随手可达的交互入口」** 组成的个人智能体网络：

| 组成部分 | 运行形态 | 你日常怎么感知它 |
| :--- | :--- | :--- |
| **服务端 `dva-hub`** | 一个极轻量的 Node.js/TypeScript 常驻进程 + 单文件 SQLite（内存占用 `< 150MB`） | 平时无感常驻运行；作为你所有设备、IM 机器人和语音快捷指令的唯一通信与状态中心。 |
| **客户端 `dva-node`** | 安装在工作电脑、家里电脑上的后台守护服务（macOS `launchd` / Linux `systemd`） | 开机自启、断网自动重连 Hub；不抢占你的前台终端，你在电脑上打开原生 Codex / Antigravity 仍能直接接管同一会话。 |
| **入口 1：Web / Mobile PWA** | `dva-hub` 直接托管的响应式前端（可一键添加到 iPhone 主屏幕与桌面浏览器） | **重度工作台 & 随身对讲机**：在电脑上看全局看板、审代码 Diff、看实时终端流；在手机上打开「实时语音对讲页」直接跟 D.va 说话听结果。 |
| **入口 2：IM 机器人（飞书）** | 飞书开放平台个人自建企业应用（开启 **WebSocket 长连接模式**，免公网回调域名） | **零切换移动办公入口**：转发告警/工单消息直接派活；原地刷新步骤进度卡片与审批按钮；按住发语音条，收到原生 `.opus` 结果语音条。 |
| **入口 3：iOS Siri / CarPlay** | 3 个预置 iOS 快捷指令（绑定 Siri 唤醒词、iPhone 侧边操作按钮 Action Button、车载 CarPlay） | **免掏手机 / 驾驶入口**：开车或戴 AirPods 时一句话派活，1.5 秒听到语音回执，随时口头查询全局任务结果简报。 |

### 1.2 需要的硬件设备与网络拓扑选择

你**几乎不需要额外购买昂贵硬件**，利用现有设备即可组建：

1. **托管 `dva-hub` 的常驻节点（三选一）**：
   - **方案 A（轻量云服务器 VPS，推荐用于个人/跨网可达）**：任意 **1 核 1G / 2 核 2G** 云主机（带 HTTPS 域名或 Tailscale），手机 5G、车载蜂窝网络、家里电脑随时直连。
   - **方案 B（家里常开设备 + 内网穿透/Tailscale/公网 IPv6）**：家里的 Mac mini、NAS（Docker）或软路由小主机常驻跑 `dva-hub`。
   - **方案 C（内外网合规双实例 / 工作内网常驻开发机）**：若工作电脑受企业安全策略限制不允许向外部个人域名建长连接，可在**公司常驻云桌面/开发机**部署一套工作域 `dva-hub`（直连内部飞书 Bot，工作代码与上下文 100% 不出内网），家里跑个人域实例；两者代码完全同一套。
2. **执行任务的客户端电脑（1~N 台）**：
   - **工作电脑（如公司 MacBook Pro）**：插电办公期间配合 `caffeinate` / 电源防休眠策略保持在线；合盖外出离线期间，Hub 自动暂存任务（Store-and-Forward），开盖联网自动补发执行。
   - **家里电脑（如家用 Mac mini / MacBook / Linux 主机）**：常开或支持局域网唤醒（WOL），承接个人项目、量化回测与开源调研任务。
3. **随身移动与车载设备**：
   - **iPhone**（iOS 17+ 即可，支持快捷指令、PWA 添加主屏幕、飞书客户端）；
   - **可选配件**：AirPods（免掏手机语音交互）、支持 **CarPlay 或蓝牙音频** 的车机系统。

### 1.3 前置准备清单（动手部署前准备项）

| 类别 | 具体准备内容 | 用途说明 |
| :--- | :--- | :--- |
| **1. 基础运行环境** | 各电脑安装 `Node.js >= 22`、`pnpm`、`git`、`ffmpeg`（服务端用于飞书 `.opus` 语音转码） | 运行 `dva-hub` 与 `dva-node` 进程 |
| **2. 本地 Agent 登录态** | 客户端电脑已完成 `codex login`、`claude` 登录、Antigravity 启动（或 DSH 环境） | D.va 复用各 Agent 原生订阅或本地配置，无需在 Hub 重复配置写代码模型的 Key |
| **3. D.va 大脑模型 Key** | 一个 **DeepSeek API Key**（或其他 OpenAI 兼容接口 Key） | 供 `dva-hub` 调用 `deepseek-chat`（日常路由/语音摘要）与 `deepseek-reasoner`（按需多 Agent DAG 拆解），月均开销极低 |
| **4. 语音服务凭证** | 云端方案：火山引擎豆包语音（流式 ASR + 大模型 TTS）或 OpenAI Audio Key；<br>零成本本地方案：开源 `SenseVoice`（ASR）+ `Edge-TTS` | 驱动手机语音对讲、飞书语音气泡与车载播报 |
| **5. 飞书自建机器人** | 在飞书开放平台创建自建应用：开启机器人能力、开通消息收发与卡片权限、事件订阅选择 **「使用长连接接收事件」**，记录 `App ID` 与 `App Secret` | 免公网域名与 SSL 证书即可在本地/内网收发飞书消息、语音条与交互卡片回调 |
| **6. macOS 客户端预授权** | 首次运行 `dva-node install` 时按 `dva-node doctor` 提示完成一次目录访问授权与电源防休眠配置 | 防止后台无人值守执行时被 macOS TCC 权限弹窗静默阻塞 |

---

## 2. 总体系统架构图

```mermaid
flowchart TB
    subgraph Surfaces["多端交互层 (Control Surfaces)"]
        Web["D.va Web / Mobile PWA (看板 · Diff 审批 · 按需流 · 实时语音对讲页)"]
        IM["飞书自建 Bot (长连接 · CardKit 2.0 步骤卡 · 原生 .opus 语音气泡)"]
        Car["车载与随身快捷层 (CarPlay / Siri / Action Button 快捷指令)"]
    end

    subgraph Hub["服务端: dva-hub (Control Plane · Node.js/TS + SQLite)"]
        Gateway["Multi-Channel Gateway (REST · WS/SSE · 飞书长连接 · 车载 <2s 接口)"]
        Modality["ReplyModalityResolver & Streaming VoiceEngine (ASR · 分句流 · TTS)"]
        Brain["Dual-Tier Brain (Router: DeepSeek-V3 | Planner: R1 + 双视图摘要提炼)"]
        Orchestrator["Task & DAG Orchestrator (任务树 · 会话映射 · 离线暂存队列)"]
        HITLBus["Interaction Bus (全渠道 HITL 状态机 · First-Responder 乐观锁)"]
        NodeMux["WSS Node Multiplexer (设备配对鉴权 · 心跳管理 · 按需流路由)"]
        DB[("SQLite (dva.sqlite)")]
    end

    subgraph WorkNode["客户端 1: 工作电脑 dva-node (launchd 守护)"]
        WCoord["Project Coordinator (目录互斥锁 · Git Worktree · .dva/handoff.md)"]
        WPolicy["3-Tier Auth & Policy (白名单免批 · HITL 挂起 · OAuth 扫码转发)"]
        WCodex["Codex Driver (codex app-server JSON-RPC)"]
        WAgy["Antigravity Driver (ConversationService + transcript)"]
    end

    subgraph HomeNode["客户端 2: 家里电脑 dva-node (launchd 守护)"]
        HCoord["Project Coordinator (目录互斥锁 · Git Worktree · .dva/handoff.md)"]
        HClaude["Claude Driver (stream-json + Hooks)"]
        HDSH["DSH Driver (runtime.sock + Cordis 插件 + wake)"]
    end

    Web <-->|"HTTPS + WS/SSE + 音频流"| Gateway
    IM <-->|"飞书官方 WS 长连接"| Gateway
    Car <-->|"HTTPS (<2s 快回执 / 语音简报)"| Gateway

    Gateway <--> Modality
    Modality <--> Brain
    Brain <--> Orchestrator
    Orchestrator <--> HITLBus
    Orchestrator <--> DB
    Orchestrator <--> NodeMux

    WorkNode <==>|"WSS 反向加密长连接"| NodeMux
    HomeNode <==>|"WSS 反向加密长连接"| NodeMux

    WCoord --> WPolicy
    WPolicy --> WCodex
    WPolicy --> WAgy
    HCoord --> HClaude
    HCoord --> HDSH
```

---

## 3. 服务端（`dva-hub`）详细设计

服务端的核心定位是**「状态单一事实源（Single Source of Truth）+ 多渠道协议转换器 + 轻量调度大脑」**，绝不存储或克隆业务代码仓库。内部划分为 7 个高内聚模块：

### 3.1 模块一：多渠道接入网关（`Multi-Channel Gateway`）
统一将来自不同终端的输入标准化为内部 `InboundEnvelope` 对象：
`{ requestId, channel: 'web' | 'feishu' | 'car', inputModality: 'text' | 'audio', text?, audioBuffer?, replyToTaskId?, sourceMeta }`。
- **Web & PWA 网关**：提供 REST API、全局任务状态 SSE/WebSocket 推送、按需终端流代理通道（`/ws/watch/:sessionRefId`）以及全双工语音对讲 WebSocket（`/ws/voice`）。
- **飞书长连接适配器**：基于 `@larksuiteoapi/node-sdk` 的 `WSClient` 订阅 `im.message.receive_v1`（支持文本、转发合并消息、`.opus` 语音消息）与 `card.action.trigger`（卡片按钮回调）。**无需公网固定 IP 或反向代理回调**。
- **车载与快捷指令网关**：暴露 `/api/v1/car/utterance`（2000ms 硬超时预算快回执）与 `/api/v1/car/briefing`（一键纯结果播报）。

### 3.2 模块二：双档大脑与双视图摘要器（`Dual-Tier Brain & Dual-Summary Generator`）
1. **常驻路由槽位（`router_model`，推荐 `deepseek-chat`）**：
   - 处理 ~90% 的请求，Prompt 动态注入当前**在线机器列表、已注册项目与 `voice_aliases` 同音词表、最近活跃的 Top-5 任务摘要**。
   - 强制输出严格 JSON Schema：
     ```json
     {
       "intent": "dispatch_single | followup_task | query_status | resolve_hitl | orchestrate_dag",
       "target_machine": "work-mac",
       "target_project": "service-a",
       "target_agent": "codex",
       "target_task_id": null,
       "modality_override": "auto",
       "voice_ack": "好，已派给公司电脑的 Codex 排查该告警。",
       "confidence": 0.95,
       "clarify_question": null
     }
     ```
2. **按需编排槽位（`planner_model`，推荐 `deepseek-reasoner` 或 `gpt-6.3`）**：
   - 仅当 `intent === "orchestrate_dag"`（例如“开发肉鸽游戏，拆给 Codex 和 Antigravity 分别做战斗系统 A 和 UI 系统 B”）或所有 DAG 子任务跑完需要**跨模块接口一致性校验（Synthesis）**时调用。
3. **写入时双视图预提炼器（`Write-Time Dual-Summary Generator`）**：
   - 每当客户端上报 `event.result`（任务完成或重大卡点）时，Hub 先落库完整 `final_summary_md`，随后立即异步调用一次 `router_model` 生成 **40~80 字纯口语结果摘要 `voice_brief`** 写回 `tasks` 表，供后续语音查询 `<1s` 直读。

### 3.3 模块三：任务、DAG 编排与离线队列（`Task & DAG Orchestrator`）
- **单派模式（Direct Mode）**：直接将用户原始文本/链接封装为 `TaskDispatchPayload` 发往目标机器的 `dva-node`。
- **多 Agent DAG 协同模式（Contract → Parallel Worktrees → Synthesis）**：
  1. **契约先行**：Planner 先产出 `shared-contract.md`（定义子系统间的数据结构、事件名与接口边界）及子任务拓扑（例如 `Subtask A -> codex`、`Subtask B -> antigravity`）；
  2. **隔离并行**：指令下发到 `dva-node`，由客户端自动创建独立 `git worktree` 并把 `shared-contract.md` 同时注入两个 Agent；
  3. **契约变更联动**：运行中若某一方提出 `ContractChangeProposal`，经 Hub 校验后通过 `steer` 实时同步给另一方；
  4. **汇总交付**：全部子任务完成后，Planner 交叉核对接口签名，向用户输出**单一汇总报告**与一键合并 Worktree 操作。
- **离线暂存队列（Store-and-Forward）**：若目标 `machine_id` 当前 `offline`，任务状态置为 `queued_offline` 并立即告知用户；一旦该 Node 重连握手成功，按 FIFO 自动下发。

### 3.4 模块四：会话映射引擎（`Session Registry`）
维护 `Project → Task → AgentSession` 三级映射，严格执行三条防串味铁律：
1. **同任务追问/返工**（Web 同线程发言 / 飞书话题回复原卡片 / 语音指代刚聊的任务）→ 复用同一 `native_session_id`（`resume/send`）；
2. **重复类型的独立新活**（新告警工单、每日例行回测、新 Bug）→ **强制新建全新 `native_session_id`**（仅由客户端注入轻量 `.dva/handoff.md`），彻底杜绝历史上下文污染；
3. **历史方案分叉** → 调用底层 `fork` 生成分支会话。

### 3.5 模块五：全渠道 HITL 交互总线（`Interaction Bus`）
- 统一管理所有客户端挂起的 `InteractionRequest`（工具权限、代码补丁 Diff、计划确认、选择题、OAuth 扫码链接）。
- **First-Responder 乐观锁**：使用 SQLite 条件更新 `UPDATE interactions SET status='resolved', resolved_by=? WHERE id=? AND status='pending'`。一旦你在 Web 端按下快捷键批准，Hub 立即回写唤醒客户端 Agent，同时异步调用飞书 `card entity update` 将手机卡片原地更新为 `✅ 已在 Web 端批准`，杜绝双端重复触发。
- **超时安全挂起**：默认超过 2 小时未响应的审批转为 `parked_timeout`（通知 Node 释放/挂起阻塞句柄，保留 `native_session_id` 待用户随时唤醒，**绝不自动默认批准高危操作**）。

### 3.6 模块六：WSS 节点复用网关与安全配对（`WSS Node Multiplexer & Security`）
- **配对与鉴权**：首次接入新电脑时，在 `dva-hub` 生成一次性 6 位短配对码（有效期 5 分钟）；客户端执行 `dva-node pair <hub-url> <code>` 换取设备专属高强度长效 Token（绑定 `machine_id` 存入本机 `0600` 密钥文件）。
- **心跳与按需流开关**：每 20 秒双向 Ping/Pong；维护 `activeWatchers: Map<sessionRefId, Set<WebClientConn>>`，当订阅者从 `0 -> 1` 时向 Node 发送 `watch.subscribe`，从 `1 -> 0` 时发送 `watch.unsubscribe`。

### 3.7 模块七：SQLite 核心表结构设计（`dva.sqlite`）

```sql
CREATE TABLE machines (
  machine_id TEXT PRIMARY KEY,          -- 如 'work-mac', 'home-mac'
  display_name TEXT NOT NULL,
  voice_aliases_json TEXT NOT NULL,     -- '["公司电脑","工作电脑"]'
  token_hash TEXT NOT NULL,
  drivers_json TEXT NOT NULL,           -- 已启用 drivers 及其能力集
  status TEXT NOT NULL DEFAULT 'offline',
  last_seen_at INTEGER NOT NULL
);

CREATE TABLE projects (
  project_id TEXT PRIMARY KEY,          -- 如 'work-mac:service-a'
  machine_id TEXT NOT NULL REFERENCES machines(machine_id),
  name TEXT NOT NULL,
  root_cwd TEXT NOT NULL,
  voice_aliases_json TEXT NOT NULL,
  default_agent TEXT NOT NULL,
  concurrency_policy TEXT NOT NULL DEFAULT 'auto-worktree'
);

CREATE TABLE tasks (
  task_id TEXT PRIMARY KEY,
  parent_task_id TEXT REFERENCES tasks(task_id),
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  title TEXT NOT NULL,
  mode TEXT NOT NULL,                   -- 'direct' | 'dag_root' | 'dag_child'
  source_channel TEXT NOT NULL,         -- 'web' | 'feishu' | 'car'
  requested_voice_callback INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,                 -- 'queued_offline' | 'running' | 'waiting_hitl' | 'done' | 'failed' | 'parked'
  final_summary_md TEXT,                -- 给眼看的完整结构化 Markdown 结果报告
  voice_brief TEXT,                     -- 写入时预提炼的 40~80 字纯结果口语摘要（给耳听）
  diff_stat_json TEXT,                  -- 变更文件列表与增删行数统计
  feishu_card_id TEXT,                  -- 关联的飞书 CardKit 实体 ID（用于原地刷新）
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE agent_sessions (
  session_ref_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  agent_kind TEXT NOT NULL,             -- 'codex' | 'claude' | 'antigravity' | 'dsh'
  native_session_id TEXT NOT NULL,      -- 底层真实 thread_id / session_id / conversationId
  worktree_cwd TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE milestones (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  phase TEXT NOT NULL,                  -- 'dispatched' | 'plan_updated' | 'activity' | 'hitl' | 'completed'
  summary_text TEXT NOT NULL,
  checklist_json TEXT,                  -- 原生步骤列表 JSON
  created_at INTEGER NOT NULL
);

CREATE TABLE interactions (
  interaction_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  session_ref_id TEXT NOT NULL REFERENCES agent_sessions(session_ref_id),
  kind TEXT NOT NULL,                   -- 'command_approval' | 'patch_approval' | 'plan_approval' | 'question' | 'oauth_action'
  risk_level TEXT NOT NULL,             -- 'low' | 'medium' | 'high'
  payload_json TEXT NOT NULL,           -- 命令详情 / Unified Diff / 选项 / 二维码图片或链接
  status TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'resolved' | 'parked_safety' | 'parked_timeout'
  decision_json TEXT,
  resolved_by TEXT,                     -- 'web' | 'feishu' | 'voice' | 'local_policy'
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
```

---

## 4. 客户端（`dva-node`）详细设计：客户端需要做什么？

客户端 `dva-node` 是跑在你每台电脑上的轻量本地总管。它分为**「你只需做一次的初始化动作」**与**「`dva-node` 自动承担的 6 项运行时核心职责」**：

### 4.1 用户在客户端电脑上需要做的事（仅首次安装 3 分钟）
1. **登记本机项目与启用的 Agent**：编辑 `~/.dva/node.config.yaml`，填好这台电脑上的常用项目路径（`cwd`）、语音口语别名以及启用的本地 Agent（`codex` / `claude` / `antigravity` / `dsh`）。
2. **执行自检与配对注册**：
   ```bash
   dva-node doctor                          # 自动检查 codex/claude 版本、登录态、macOS 目录权限与防休眠状态
   dva-node pair wss://<hub-host>/ws 849201 # 用配对码绑定到你的 dva-hub
   dva-node service install                 # 一键注册为 macOS launchd (或 Linux systemd) 开机自启守护服务
   ```
   完成这三步后，日常使用中客户端完全无需人工干预。

### 4.2 `dva-node` 运行时自动承担的 6 大核心职责

1. **反向长连接保活与防休眠协同（`Connection & Power Keeper`）**
   - 主动向 `dva-hub` 发起 TLS 加密的 WSS 长连接（穿透公司/家庭 NAT，本机零端口暴露）；断网采用带抖动的指数退避（1s → 30s）自动重连，重连后立即同步本机进行中任务快照。
   - 当本机有处于 `RUNNING` 状态的任务时，在 macOS 上自动派生 `caffeinate -i` 子锁防止任务跑到一半系统休眠；全部任务空闲后自动释放锁。

2. **项目协调、互斥锁与 Git Worktree 隔离（`Project Coordinator`）**
   - **串行保护**：同一项目主目录默认持有 `Workspace Mutex` 写锁，防止两个写任务踩踏同一工作区（只读诊断任务不受限可并发）。
   - **并行隔离**：当收到 DAG 并行子任务或策略设为 `auto-worktree` 且主目录正忙时，自动执行 `git worktree add ~/.dva/worktrees/<project>/<task_id> -b dva/<task_id>`，并将共享契约写入该工作树；任务合并或归档后自动清理工作树。

3. **同项目跨 Agent 本地记忆桥接（`Local Context Bridge`）**
   - 在每个项目本地维护 `.dva/handoff.md`（不污染 Git 提交）：
   - 每当本机上的 `codex`、`antigravity`、`claude` 或 `dsh` 完成一轮对话（包括你在电脑前直接用原生界面聊完的会话），Node 自动结合该轮输出摘要与 `git status / git diff --stat` 刷新 `.dva/handoff.md`（控制在 300~500 字，包含：*最近执行 Agent、改动目标、已修改文件与核心设计约定、未完成待办*）。
   - 下一次调度**另一个 Agent** 处理该项目时，自动将 `.dva/handoff.md` 作为前置背景注入，彻底消除同项目混用 Agent 的上下文同步成本。

4. **原生步骤提取与 3 秒节流归一化（`Milestone Normalizer`）**
   - 直接提取各 Agent 原生结构化计划工具（Codex `update_plan`、Claude `TodoWrite`、Antigravity `update_steps`）映射为标准步骤进度；
   - 对高频底层工具调用（连续读文件、搜索、执行测试）按 **3 秒滑动窗口** 在本地聚合成单条里程碑文本再上报 Hub，零大模型调用开销且绝不刷屏。

5. **三级客户端权限过滤与远程 OAuth 转发（`Local Policy & Auth Forwarder`）**
   - **Tier 1（本地白名单秒放）**：命中 `hitl_policy.auto_approve_commands`（如只读命令、项目内单测）直接在本地毫秒级返回 `allow`；
   - **Tier 2（高危动作挂起上报）**：未命中白名单的写文件、越界命令、`git push` 或业务提问，挂起本地回调句柄并生成 `InteractionRequest` 上报 Hub 等待远程拍板；若任务带 `source: 'car'`，自动附带 `defer_for_driving: true` 标记；
   - **Tier 3（CLI/MCP 登录态过期远程续期）**：捕获内部 CLI 非阻塞登录指令生成的 OAuth 授权 URL 或临时二维码图片，封装为 `oauth_action` 推到手机远程扫码，完成后本机自动续跑。

6. **插件化四大 Agent 驱动与外部扩展协议（`AgentDriver Runtime`）**

| Agent 驱动 | 本地通信机制 | 会话与恢复 | 审批与事件拦截 |
| :--- | :--- | :--- | :--- |
| **`codex`** | 常驻 `codex app-server --listen unix://~/.dva/codex.sock`（官方 JSON-RPC 2.0，可直接 `generate-ts`） | 绑定 `cwd` 创建/恢复 `thread_id`，支持 `steer` 与 `fork` | 拦截 `exec_approval` / `patch_approval` JSON-RPC 请求并回写决策 |
| **`claude`** | `claude -p --input-format stream-json --output-format stream-json --verbose` + Hooks | `--cwd` 启动，追问传 `--resume <session_id>` 或 `--fork-session` | 注入 `PreToolUse` / `PermissionRequest` Hook 回调 `~/.dva/node.sock` 阻塞等审批 |
| **`antigravity`** | 本机 LS Connect HTTP+JSON `ConversationService`（或 ACP 桥接） | `CreateConversation`（指定 `projectId`、`model`、`prompt`） | 监听 `GetConversation` 状态并实时 tail `brain/<id>/.system_generated/logs/transcript.jsonl` |
| **`dsh`**<br>*(DeepSeek Harness)* | `dsh web` 加载轻量 Cordis 插件连接本机 `~/.dva/runtime.sock` | 桥接 DSH `sessionController`；离线时执行 `wake_command` 自动拉起 | 挂载 DSH `approval/request` 与 `user-questions/request` 响应链 |
| **任意外部 Agent** | 第三方进程直接连入 `~/.dva/runtime.sock`（`0600` 权限，行分隔 JSON-RPC） | 发送 `runtime.hello` 声明能力并实现 `start / send / interrupt` | 调用 `interaction.ask` 接入同一套全渠道 HITL 总线 |

---

## 5. 移动语音、纯结果语音总结与车载子系统设计

### 5.1 「只讲结果、不讲细节」的纯结果语音规范

为彻底杜绝传统语音助手“念代码路径、念工具流水账、思考等待久”的痛点，所有语音汇报均基于写入时预提炼的 `voice_brief` 字段，并强制遵守 **「四不讲、三必讲」**：

- **四不讲（严禁进入 TTS 文本）**：
  1. 不讲执行过程与工具流水账（禁提“先读取了哪些文件、跑了什么排查命令”）；
  2. 不念文件路径、函数名、Commit Hash、URL 及下划线斜杠符号；
  3. 不讲中间试错弯路（多次重试修好测试，只报最终“测试已全部通过”）；
  4. 不念 Markdown 排版词（禁念“加粗、第一点、见下表”）。
- **三必讲（纯高管结论结构）**：
  1. **状态定性**（已完成 / 正常进行中 / 卡住等你确认）；
  2. **一句话业务结论或核心量化指标**（如 *“查明是空指针导致超时，修复补丁已就绪”*、*“回测完成，夏普率从 1.4 提升至 1.8”*）；
  3. **下一步是否需要你动作**（*“无需额外操作”* 或 *“你可以直接语音告诉我是否批准合并”*）。
- **多任务「总—分—收」播报与按需追问**：查询全局进度时先报总数，重点只播已出结果或待拍板项，后台正常运行的任务一句话带过；只有用户主动追问某项原因时，才从 `final_summary_md` 向下展开一层口语解释。

### 5.2 回复模态智能判定器（`ReplyModalityResolver`）

无需每次手动声明“请用语音回答”，同时严防在会议室等安静场合误发语音，判定优先级如下：

```mermaid
flowchart TD
    In["收到用户输入 / 任务完成事件"] --> CheckExplicit{"1. 是否含显式模态指令?\n(如「语音总结下」/「发文字就行」)"}
    CheckExplicit -->|"force_voice"| Speak["输出: 语音播报/语音气泡 + 2行极简文字兜底"]
    CheckExplicit -->|"force_text"| TextOnly["输出: 仅结构化文字 / 步骤卡片 (带 🔊 点播按钮)"]
    CheckExplicit -->|"auto (未显式声明)"| IsAsync{"2. 是用户实时提问\n还是后台异步完工推送?"}

    IsAsync -->|"实时提问: 模态镜像原则"| Mirror{"输入是什么模态?"}
    Mirror -->|"语音输入 (飞书语音条 / PWA语音页 / Siri车载)"| Speak
    Mirror -->|"文字输入 (飞书打字 / Web打字)"| TextOnly

    IsAsync -->|"后台任务异步跑完"| CheckCallback{"下单时是否预约了语音回执\n或当前处于免提值守在线?"}
    CheckCallback -->|"是"| Speak
    CheckCallback -->|"否 (默认防开会打扰)"| TextOnly
```

> [!TIP]
> **语音必附 2 行文字兜底**：任何触发 `Speak` 的回复（如飞书原生 `.opus` 语音气泡或 PWA 语音对讲），都会同时附带 1~2 行极简文字标题，既方便突发进入静音场合时一眼扫完结果，也保证历史聊天记录可被关键词搜索。

### 5.3 可插拔流式语音管线（`Streaming VoiceEngine`）

```text
手机音频输入 (PWA WebSocket 分片 / 飞书 .opus 语音 / Siri 听写文本)
  ──► [1. ASR 转写 (~200ms, 可配: 豆包流式 ASR / Whisper-turbo / 本地 SenseVoice)]
  ──► [2. 同音词别名纠偏 + DeepSeek-V3 流式输出口语文本 (直读 SQLite `voice_brief`, 首句 ~400ms)]
  ──► [3. 按标点流式切句，首句立即送入流式 TTS (~250ms, 可配: 豆包大模型 TTS / OpenAI TTS / Edge-TTS)]
  ──► 手机端流式播放 (首字出声总延迟 ~1.0s，支持 VAD 开口随时打断 Barge-in) 或 ffmpeg 转码 .opus 回传飞书语音条
```

### 5.4 车载 CarPlay 专属子系统设计（`D.va Car Mode`）

1. **双通道接入**：
   - **原生 CarPlay / 方向盘语音键**：预置 3 个 iOS 快捷指令——**`交代 Dva`**（下发任务，支持最多 1 轮语音追问澄清）、**`Dva 播报进度`**（60 字内全局纯结果播报）、**`Dva 暂存灵感`**；
   - **车机/支架浏览器**：Web `/car` 全黑高对比度全屏单按钮对讲页。
2. **< 2000ms 快回执契约**：`/api/v1/car/utterance` 仅同步执行 `router_model` 解析与任务入队即刻返回 `<40字` 口语确认，绝不阻塞等待客户端 Agent 启动，彻底规避 Siri 超时。
3. **中文同音词别名纠偏（`voice_aliases`）**：配置中为机器、项目、Agent 预置同音词（如 `扣代克斯 -> codex`、`反重力/安提 -> antigravity`），保障车内噪杂环境识别率。
4. **驾驶安全护栏（`source === 'car'`）**：车载发起的任务一律运行在 `safe-auto` 模式——允许只读排查、跑测试/回测、在隔离 Worktree 写草稿；一旦触发高危写权限或复杂 Diff 审批，**严禁在驾驶途中语音诱导盲批**，自动置为 `parked_safety` 并推送手机待批卡，等停车后再一键确认。

---

## 6. Hub ↔ Node WSS 双向协议报文清单

客户端与服务端之间仅维护一条双向 JSON-RPC 2.0 over WSS 连接，核心方法收敛为 10 个：

| 方向 | 方法名 | 载荷概要与用途 |
| :--- | :--- | :--- |
| `Node → Hub` | `node.hello` | 携带设备 Token、`machine_id`、在线项目列表、已就绪 `drivers` 及其能力标签 |
| `Hub → Node` | `task.dispatch` | 下发单派任务或 DAG 子任务（含 `task_id`、`project_id`、`agent_kind`、`prompt`、`shared_contract?`、`source`） |
| `Hub → Node` | `task.followup` | 复用指定 `session_ref_id` 追加用户追问，或对运行中会话执行 `steer` 中途插话 |
| `Hub → Node` | `task.interrupt` | 立即中止指定 `session_ref_id` 当前正在运行的回合 |
| `Node → Hub` | `event.milestone` | 上报归一化后的关键步骤变更（原生 Checklist 更新或 3 秒聚合活动摘要） |
| `Node → Hub` | `event.interaction` | 上报需人工介入的 `InteractionRequest`（命令/补丁审批、选择题、OAuth 二维码） |
| `Hub → Node` | `interaction.resolve` | 下发用户在任一端做出的 `allow / deny / answer` 决策以唤醒挂起的本地句柄 |
| `Node → Hub` | `event.result` | 上报回合最终结论 `final_summary_md`、`diff_stat` 与更新后的 `handoff` 摘要 |
| `Hub → Node` | `watch.subscribe` / `unsubscribe` | Web 端打开/关闭实时控制台抽屉时启停明细推流 |
| `Node → Hub` | `stream.chunk` | 仅在被 `watch.subscribe` 订阅期间推送实时 stdout / 思考流 / 完整 Diff 分片 |

---

## 7. 配置文件模板、工程目录与实施路线图

### 7.1 服务端与客户端配置示例

```yaml
# ~/.dva/hub.config.yaml (服务端配置)
server:
  listen: "0.0.0.0:18800"
  public_base_url: "https://dva.example.com"
  db_path: "~/.dva/dva.sqlite"

models:
  router:
    provider: "openai-compatible"
    base_url: "https://api.deepseek.com/v1"
    api_key: "${DEEPSEEK_API_KEY}"
    model: "deepseek-chat"          # 日常路由、预提炼纯结果 voice_brief、车载 <2s 回执
    timeout_ms: 1800
  planner:
    provider: "openai-compatible"
    base_url: "https://api.deepseek.com/v1"
    api_key: "${DEEPSEEK_API_KEY}"
    model: "deepseek-reasoner"      # 按需多 Agent DAG 拆解与接口契约校验

voice:
  asr:
    provider: "doubao-streaming"    # 可选: doubao-streaming | openai-whisper | local-sensevoice
  tts:
    provider: "doubao-tts"          # 可选: doubao-tts | openai-tts | edge-tts
    voice_id: "zh_female_cancan"
    speed: 1.08

channels:
  web_pwa:
    enabled: true
  feishu:
    enabled: true
    mode: "websocket"               # 长连接模式，无需公网 Webhook
    app_id: "${FEISHU_APP_ID}"
    app_secret: "${FEISHU_APP_SECRET}"
    enable_native_voice_bubble: true
  car:
    enabled: true
    max_tts_chars: 40
    defer_high_risk_hitl: true
```

```yaml
# ~/.dva/node.config.yaml (客户端配置，每台电脑一份)
node:
  machine_id: "work-mac"
  display_name: "工作 MacBook Pro"
  voice_aliases: ["公司电脑", "工作电脑", "工位电脑"]
  hub_wss_url: "wss://dva.example.com/ws/node"
  runtime_socket: "~/.dva/runtime.sock"
  prevent_sleep_while_running: true

drivers:
  codex:
    enabled: true
    binary: "~/.local/bin/codex"
    mode: "app-server"
    voice_aliases: ["codex", "扣代克斯", "口代克斯"]
    capabilities_tags: ["backend", "bugfix", "oncall", "testing"]
  claude:
    enabled: true
    binary: "~/.local/bin/claude"
    voice_aliases: ["claude", "克劳德"]
    capabilities_tags: ["architecture", "refactor", "coding"]
  antigravity:
    enabled: true
    mode: "conversation-service"
    voice_aliases: ["antigravity", "反重力", "安提", "杰米奈"]
    capabilities_tags: ["frontend", "browser-verify", "multimodal", "design"]
  dsh:
    enabled: false
    dsh_home: "~/.dsh"
    wake_command: "launchctl kickstart gui/$(id -u)/com.dsh.web"
    voice_aliases: ["dsh", "深度求索"]

projects:
  - id: "core-service"
    name: "核心后端服务"
    cwd: "~/projects/core-service"
    voice_aliases: ["核心服务", "主服务"]
    default_agent: "codex"
    concurrency_policy: "auto-worktree" # serial-mutex | auto-worktree
    hitl_policy:
      auto_approve_commands: ["pytest *", "npm test*", "git status", "git diff*", "git log*"]
      require_approval: ["git push*", "rm -rf *"]
```

### 7.2 Monorepo 工程结构与四阶段实施路线

```text
dva/
├── docs/
│   ├── architecture.md       # 系统详细架构设计方案 (本文档)
│   └── requirements-log.md   # 历次需求对齐与架构决策日志
├── packages/
│   ├── protocol/             # Hub↔Node WSS 协议、Milestone、HITL、Voice、AgentDriver SPI 类型定义
│   ├── hub/                  # 服务端 dva-hub (Gateway + Modality/VoiceEngine + Brain + DAG + SQLite)
│   ├── node/                 # 客户端 dva-node (Daemon/Doctor + Coordinator/Worktree/Handoff + Policy)
│   ├── drivers/              # 可插拔 Agent 驱动包
│   │   ├── driver-codex/
│   │   ├── driver-claude/
│   │   ├── driver-antigravity/
│   │   ├── driver-dsh/
│   │   └── driver-external-sock/
│   └── web/                  # 桌面/移动 PWA (看板 + Monaco Diff 审批 + 按需流 + 随身语音对讲页 + /car)
└── integrations/
    ├── ios-shortcuts/        # iOS Siri / Action Button / CarPlay 快捷指令模板
    └── dsh-cordis-plugin/    # 注入 dsh web 的轻量桥接插件
```

1. **Milestone 1 — 核心骨架与本机双主力 Agent 闭环**：完成 `protocol`、`dva-hub`（SQLite + WSS + Router + 双视图摘要提炼）、`dva-node`（项目隔离 + 本地 Policy）、`driver-codex` / `driver-claude` 以及 `web` 基础工作台（步骤卡、Diff HITL 审批、按需流抽屉）。
2. **Milestone 2 — 移动语音引擎、飞书长连接与车载 CarPlay 接入**：上线可插拔 `VoiceEngine`（流式 ASR/TTS）、`ReplyModalityResolver`、Mobile PWA 实时语音对讲页、飞书长连接机器人（CardKit 2.0 卡片 + 原生 `.opus` 语音气泡收发）及 `/api/v1/car/*` + iOS 快捷指令三件套。
3. **Milestone 3 — 同项目跨 Agent 记忆桥接与多 Agent DAG 编排**：上线 `driver-antigravity`、本地 `.dva/handoff.md` 自动提炼注入、`git worktree` 自动隔离与 `planner_model` 驱动的 `Shared Contract → Parallel → Synthesis` 多 Agent 协同开发流。
4. **Milestone 4 — DSH 适配、系统运维自检与外部插件生态**：完成 `driver-dsh`（`runtime.sock` + Cordis 插件 + 离线唤醒）、`dva-node doctor` / `service install` 守护安装工具与 CLI OAuth 远程扫码转发。
