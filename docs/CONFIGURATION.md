# DvaHub 配置全解手册（Configuration Guide）

本项目坚持 **「配置化优先、纯文本可读（File-First）、零硬编码私密信息」** 的设计哲学。你可以通过 **环境变量（`.env`）**、**YAML 配置文件** 或 **Web 控制台「设置」弹窗** 热管理几乎所有行为。

---

## 1. 环境变量一览（`.env`）

复制仓库根目录的 [`.env.example`](../.env.example) 为 `.env` 即可按需覆盖：

| 变量名 | 默认值 | 用途说明 |
| :--- | :--- | :--- |
| `DVA_ADMIN_TOKEN` | 空（本地开发免登录） | 公网部署必填的初始引导口令与 API Bearer 凭证；在 Web 安全页配妥 SMTP 后静态口令登录自动停用 |
| `DVA_ALLOWED_EMAILS` | 空 | 允许通过邮箱 OTP 登录的管理员白名单邮箱（多个用英文逗号分隔，如 `you@example.com,ops@example.com`） |
| `DVA_ASSISTANT_NAME` | `D.va` | 助手全局显示名称（同步作用于网页标题、顶栏品牌、邮件通知前缀及大脑 System Prompt 身份） |
| `DVA_WELCOME_TITLE` | `嗨，我是 <助手名称>` | 新对话空白页的大标题欢迎语 |
| `DVA_AVATAR_URL` | `./dva2.jpg` | 默认聊天头像路径或图片 URL（支持在 Web 外观页直接上传自定义图片覆盖） |
| `DEEPSEEK_API_KEY` | 空 | DeepSeek 官方 API Key（供 `deepseek-chat` / `deepseek-reasoner` 路由与编排使用） |
| `DVA_MODEL_BASE_URL` | `https://api.deepseek.com/v1` | 默认 OpenAI 兼容模型接口地址 |
| `ARK_API_KEY` / `ARK_MODEL` | 空 | 火山方舟（豆包）API Key 与模型 ID（亦可供客户端直连救急驱动使用） |
| `DVA_SMTP_HOST` / `PORT` / `USER` / `PASS` | 空 | 邮箱验证码登录与安全审计自动汇报邮件的 SMTP 发信参数（也可在 Web 安全面板可视化配置） |
| `FEISHU_APP_ID` / `FEISHU_APP_SECRET` | 空 | 飞书自建应用长连接机器人凭证（开启后免公网回调域名即可收发卡片与语音条） |

---

## 2. 助手身份、灵魂设定（`SOUL.md`）与分层记忆（`MEMORY.md`）

### 2.1 助手身份与外观（`assistant`）
可在 `~/.dva/hub.config.yaml` 中声明初始身份，也可随时在 Web **「设置 → 外观」** 实时热改并持久化至 SQLite：

```yaml
assistant:
  name: "Jarvis"
  welcome_title: "随时待命，今天推进哪块架构？"
  avatar_url: "./dva2.jpg"
  favicon_url: "./favicon.png?v=black"
```

对应 REST 接口：
- `GET /api/v1/settings/appearance`：读取当前 `{ name, welcomeTitle, avatarUrl, faviconUrl, isCustomAvatar, isCustomFavicon }`
- `PUT /api/v1/settings/appearance`：独立或组合更新 `{ name?, welcomeTitle?, avatarUrl?, faviconUrl? }`（单独修改其中任意一项不会重置其他已存外观配置）

### 2.2 灵魂与人设文件（`~/.dva/context/SOUL.md`）
`SOUL.md` 定义云端主管的**性格基调、汇报颗粒度、沟通口吻与处事边界**。每次大脑进行意图路由、方案问答或多 Agent DAG 拆解时，均会与助手名称一起动态注入顶层 System Prompt，并自动建立 SQLite `FTS5` 全文索引。

- **草稿预览、一键新增与显式启用**：进入 Web **「设置 → 记忆 → 灵魂设定」**，内置 `元气 D.va`、`毒舌贾维斯`、`摸鱼军师` 三套趣味预设模板，同时支持点击 **`+ 新增灵魂`** 保存与管理你自己的多套自定义灵魂模板（点击标签仅预览草稿，点击「设为当前生效」才真正切换上线）。
- **API 读写**：`GET /api/v1/context/soul` 与 `PUT /api/v1/context/soul`（`{ "markdown": "..." }`）。

### 2.3 Hub 分层记忆

Hub 使用 `server.context_dir`，默认目录为 `~/.dva/context`。

| 层级 | 文件 | 用途 |
| --- | --- | --- |
| L0 | `MEMORY.md` | 每次路由与问答载入。按 UTF-8 计数，最多 2047 字节。可在「设置 → 记忆」编辑。 |
| L1 | `memory/projects/<编码后的项目 ID>.md` 和 `memory/domains/<主题>.md` | 按项目和主题匹配，随新工单和续单附带。项目 ID 包含机器标识，避免同名项目混用。 |
| L2 | `memory/episodes/changes.jsonl` | 追加记录提炼变更和被覆盖的旧规则，暂不参与自动检索。 |

输入「记住：主站指 air:dva」后，可以用「记住：主站分支默认用 feat」记录项目约定。强信号与完结任务反馈即时排队，普通会话静默两分钟后处理。规则提炼仅使用用户消息，不调用额外模型。相同规则重复出现会增加 L0 保留权重，超限时优先将低频条目移到 L1。启用记忆后请避免在偏好中写入凭证，关键词过滤无法识别所有敏感内容。

通过 `GET /api/v1/context` 的 `memoryFiles` 获取 L1 文件名。将完整文件名作为经过 URL 编码的 `doc` 查询参数传给 `/api/v1/context/memory/file`，用 GET 查看、DELETE 清空。清空会同步更新搜索索引，保留变更日志。

### 2.4 共享笔记与本机交接

Hub 继续维护 `projects/<slug>/agent-notes.md`。客户端对 `sensitive: true` 项目屏蔽共享笔记和随单附带的 L1 内容。仓库内的 `.dva/memory.md` 与 `.dva/handoff.md` 仍由客户端本地维护，后者在任务结束后结合输出摘要与变更统计刷新，供后续 Agent 接手。

---

## 3. 大脑多源模型热配置（`models`）

云端主管大脑只负责**意图理解、架构讨论、自包含工单合成（`task_prompt`）与汇总验收**，绝不直接改业务代码，Token 开销极低。支持以下五类提供方在 Web **「设置 → 模型」** 或输入框底部模型胶囊一键切换：

1. **DeepSeek API**（`provider: "deepseek"`，推荐日常路由 `deepseek-chat` + 复杂编排 `deepseek-reasoner`，自动探活账户余额）；
2. **OpenAI 兼容接口**（`provider: "openai-compatible"`，支持 OpenRouter、OneAPI、vLLM、Ollama、硅基流动等任意兼容 `/v1/chat/completions` 的服务）；
3. **火山方舟 · 豆包**（`provider: "doubao"`）；
4. **OpenAI GPT 本机运行时**（`provider: "codex"`，复用 Hub 所在机器已登录的 `codex app-server` 热进程，实时展示 5h/周剩余额度百分比并在超限时自动无感故障切换）；
5. **Google Gemini 本机运行时**（`provider: "gemini"`，复用 Hub 所在机器已登录的 `agy` 运行时，支持逐字流式推理与多模态识图）。

---

## 4. 客户端守护节点配置（`~/.dva/node.config.yaml`）

完整模板见 [`config/node.config.example.yaml`](../config/node.config.example.yaml)，关键治理字段说明如下：

```yaml
node:
  machine_id: "work-mac"
  display_name: "Work MacBook Pro"
  voice_aliases: ["工作电脑", "公司电脑"]
  hub_wss_url: "wss://hub.example.com/ws/node"
  auto_discover_roots: ["~/Projects"]   # 自动扫描一级/二级 Git 仓库注册至 Hub，修改保存后热同步
  manager_agent: "auto"                 # 本机多 Agent 协同 Manager: auto | codex | claude | antigravity | workbuddy
  data_compliance: true                 # 开启数据合规模式：源码全文、Diff 补丁与终端原始流严禁上传 Hub
  compliance_lock: true                 # 物理硬锁：开启后禁止从 Web 控制台远程关闭该设备的数据合规模式
  prevent_sleep_while_running: true     # 有运行中任务时自动挂载 macOS caffeinate 防休眠锁
```

### 客户端 Manager 自动择优准则（`manager_agent: "auto"`）
当云端下发跨模块多 Agent 协同任务（`collaborative: true`）时：
- 若你在 `设置 → 客户端` 显式指定了本机 Manager（如 `Claude`），且该驱动当前处于 `enabled && healthy` 状态，则直接使用该驱动作为本机总包工头；
- 若设为 `自动择优`（或所选驱动当前未安装/不可用），客户端自动在当前在线且健康的本地驱动中按 **`codex` → `claude` → `antigravity` → `workbuddy`** 优先级回退择优，绝不因缺少某单一工具而卡死报错。

---

## 5. 反向代理与子路径部署（Caddy / Nginx）

`dva-hub` 原生支持根路径（`/`）或任意子路径（如 `/dva/`）挂载，前端静态资源与 Service Worker 全部采用相对路径寻址。

### Caddy 示例（推荐）
```caddyfile
redir /dva /dva/ 308
handle_path /dva/* {
    reverse_proxy 127.0.0.1:18800 {
        flush_interval -1
        header_up X-Forwarded-Prefix /dva
    }
}
```

### Nginx 示例
```nginx
location = /dva {
    return 308 /dva/;
}

location /dva/ {
    proxy_pass http://127.0.0.1:18800/;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Prefix /dva;

    # 关键：关闭代理缓冲以保障 Named-Frame SSE 0ms 逐字流式推送
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 3600s;
}
```
