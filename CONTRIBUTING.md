# DvaHub 贡献指南（Contributing Guide）

感谢你关注并参与本项目的共建！为了保持代码库的高可靠性、极简交互品质与跨端一致性，提交代码前请阅读以下工程契约。

## 1. 开发环境准备

- **Node.js**：`>= 22.5.0`（推荐 Node.js 24 LTS，使用内置 `node:sqlite` 与原生测试运行器）
- **Git**：`>= 2.38`（用于多 Agent 并行 `git worktree` 隔离测试）

```bash
git clone <your-fork-url>
cd DvaHub
cp .env.example .env
npm install
npm run build
```

## 2. Monorepo 模块职责边界

| 包路径 | 核心职责 | 依赖约束 |
| :--- | :--- | :--- |
| `packages/protocol` | Hub ↔ Node JSON-RPC 2.0 报文、实体类型、`AgentDriver` SPI 与配置契约 | 零运行时重依赖，纯类型与轻量工具函数 |
| `packages/hub` | 中心控制面：HTTP/Named-Frame SSE 网关、Dual-Tier Brain、SQLite+FTS5、`SOUL.md` / `MEMORY.md` 引擎、反向 WSS 节点复用器 | 绝不存储或克隆客户端业务代码仓库；严守数据合规入站二次脱敏 |
| `packages/node` | 客户端守护进程：反向 WSS 保活、项目自动发现、Client Manager 共享契约拆解、`git worktree` 隔离并发、本地合规脱敏与 `.dva/handoff.md` 桥接 | 所有真实代码执行 100% 发生在本模块驱动的客户端本机 |
| `packages/drivers/*` | 本地 Agent 驱动插件（`codex`、`claude`、`antigravity`、`dsh`、`external-sock`、`builtin`） | 必须基于真实本地探活（`enabled && healthy`）上报可用状态 |
| `packages/web` | 零重型框架依赖的原生 TypeScript + 现代 CSS 响应式控制台（Web / Mobile H5 PWA） | 严格遵循 `AGENTS.md` 中的 Claude 极简美学与 0ms 交互规范 |

## 3. 前端与交互红线（详见 [`AGENTS.md`](./AGENTS.md)）

所有涉及 `packages/web` 的改动必须遵守以下设计准则：
- **Claude 极简双主题美学**：温暖纸感浅色（`#faf9f5`）与温润黑曜深色（`#191917`），采用原生 `light-dark()`，严禁霓虹渐变与装饰性冗余图标。
- **单一对话列表 + 会话内联折叠任务卡片**：左侧仅保留单一对话列表，任务直接在其所属对话轮次下方以 `<details class="inline-task-fold">` 原地展开/收起，尊重用户手动折叠偏好。
- **零冗余文案与严格命名预算**：界面严禁出现 `（...）` 括号解释说明；自动生成的会话标题 `<= 8` 字，任务标题 `<= 10` 字。
- **0ms 响应与细粒度 SSE 修补**：利用内存快照缓存与按键控 DOM 调和（`reconcileKeyedChildren`）做局部更新，后台任务运行严禁触发整页重绘或重置输入框焦点。

## 4. 扩展新的本地 Agent 驱动（`AgentDriver` SPI）

接入一个新的本地 CLI 或 IDE Agent 只需三步：
1. 在 `packages/drivers/` 下新建包并实现 `@dva/protocol` 中的 `AgentDriver` 接口（`getDescriptor` 真实健康探活、`runTurn` 新建/续接会话、`interrupt` 中止回合）；
2. 将原生进度与权限请求归一化为 `MilestoneEvent` 与 `InteractionRequest`；
3. 在 `packages/node` 注册驱动并补充对应的单元测试（或者直接通过 `~/.dva/runtime.sock` 外部行分隔 JSON-RPC 协议免改源码接入）。

## 5. 提交前的强制质量门禁（Mandatory Quality Gate）

任何 Pull Request 在提交前必须在本地完整通过以下四项门禁：

```bash
npm run build && npm run typecheck && npm test && npm run bench:local
```

同时请确保**零私有信息泄漏**：
- 严禁在源码、测试、部署脚本或文档注释中硬编码真实 API Key、个人邮箱、私有服务器 IP/域名或宿主机私有目录；
- 所有新增可配置项必须在 `.env.example`、`config/*.example.yaml` 与 [`docs/CONFIGURATION.md`](./docs/CONFIGURATION.md) 中同步补充说明。

## 分支与发布

每次开发从最新主干创建分支。

```bash
git fetch origin
git switch --no-track -c dev/my-feature origin/master
```

发版时在开发分支运行 `npm version X.Y.Z --no-git-tag-version`，提交根清单和锁文件，按 [工程规范](AGENTS.md) 完成本地全量验收，再合入 master。若合并改变了代码，重新验收。

```bash
git switch master
git pull --ff-only origin master
tag="release-$(node -p "require('./package.json').version")"
git tag -a "$tag" master -m "DvaHub $tag"
git push --atomic origin master "refs/tags/$tag"
```

从该标签的干净副本部署，核对 `/api/v1/health` 的 `version`，运行 `npm run bench:live`。首个版本为 `release-0.0.1`。
