# D.va iOS Siri / Action Button / CarPlay 快捷指令模板

本目录提供架构方案 §1.1 与 §5.4 规定的 **3 个免原生 App 车载与随身语音快捷指令模板**，可直接绑定至 **Siri 语音唤醒、iPhone 侧边操作按钮（Action Button）以及车载 CarPlay 方向盘语音键**。

## 快捷指令清单

| 快捷指令名称 | 唤醒词示例 | 对接 `dva-hub` 接口 | 核心体验契约 |
| :--- | :--- | :--- | :--- |
| **`交代 Dva`** (`dispatch-dva.shortcut.json`) | *"嘿 Siri，交代 Dva"* | `POST /api/v1/car/utterance` | `< 2000ms` 极速口语回执；若返回 `needsFollowup: true` 自动追问 1 轮澄清；高危动作自动静默挂起至手机待批卡（`parked_safety`）。 |
| **`Dva 播报进度`** (`briefing-dva.shortcut.json`) | *"嘿 Siri，Dva 播报进度"* | `GET /api/v1/car/briefing` | `< 1000ms` 直读预提炼 `voice_brief`，60 字内按「总—分—收」播报纯结果高管简报。 |
| **`Dva 暂存灵感`** (`capture-idea-dva.shortcut.json`) | *"嘿 Siri，Dva 暂存灵感"* | `POST /api/v1/car/idea` | 一句话记录驾驶/散步途中的临时灵感，落库为工作台 `parked` 待办卡片。 |

## 在 iPhone「快捷指令」App 中配置步骤（2 分钟）

1. 打开 iPhone **快捷指令（Shortcuts）** App，新建以下 3 个快捷指令，将变量 `DVA_HUB_URL` 设为你的 `dva-hub` 地址（例如 `https://dva.example.com` 或 Tailscale 地址）。
2. **`交代 Dva`** 动作编排：
   - **听写文本（Dictate Text）**：语言选「中文（中国大陆）」，停顿时结束；
   - **获取 URL 内容（Get Contents of URL）**：
     - URL: `${DVA_HUB_URL}/api/v1/car/utterance`
     - 方法：`POST`，请求体 JSON：`{ "text": "<听写文本>" }`
   - **获取词典值**：读取 `spokenAck` 与 `needsFollowup`；
   - **朗读文本（Speak Text）**：朗读 `spokenAck`；
   - **如果（If）** `needsFollowup` 为真：再执行一次 **听写文本** → `POST /api/v1/car/utterance` → **朗读文本** `spokenAck`（最多 1 轮追问澄清）。
3. **`Dva 播报进度`** 动作编排：
   - **获取 URL 内容**：`GET ${DVA_HUB_URL}/api/v1/car/briefing`
   - **获取词典值**：读取 `spokenBrief`
   - **朗读文本**：朗读 `spokenBrief`。
4. **`Dva 暂存灵感`** 动作编排：
   - **听写文本** → `POST ${DVA_HUB_URL}/api/v1/car/idea`（JSON `{ "text": "<听写文本>" }`）→ **朗读文本** `spokenAck`。
