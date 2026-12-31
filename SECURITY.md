# DvaHub Security Policy

## 安全设计原则（Security Architecture）

本项目用于连接并编排开发者多台本地电脑上的高权限编码 Agent（Codex、Claude Code、Antigravity 等），因此在架构层内置了五道纵深防御机制：

1. **反向 WSS 长连接（客户端零端口暴露）**
   - 客户端守护进程 `dva-node` 仅主动向 `dva-hub` 发起出站 TLS WebSocket 连接（`/ws/node`），客户端本机不监听任何公网端口，天然穿透家庭与企业 NAT。
   - 新设备接入采用 **5 分钟有效的一次性 6 位短配对码** 换取绑定 `machine_id` 的高熵长效设备密钥（本机 `0600` 权限落盘，服务端仅存储 SHA-256 哈希）。

2. **白名单邮箱验证码认证（Email OTP + 7 天设备会话）**
   - 配置 SMTP 发信服务与管理员邮箱白名单后，系统自动停用初始静态引导口令，强制切换为单次 6 位邮箱验证码登录（含发送冷却限流与连续输错锁定）。
   - 支持在 `设置 → 安全` 实时查看所有活跃登录终端并一键远程吊销会话。

3. **分客户端数据合规双保险（Per-Client Data Compliance）**
   - 针对企业办公电脑，支持按客户端独立开启 **数据合规模式**，并在客户端本地 `node.config.yaml` 提供 `compliance_lock: true` 物理硬锁（防止从 Web 端远程关闭）。
   - 开启后执行 **客户端出站 + Hub 入站双重剥离**：彻底移除全部源码全文、`unifiedDiff` 补丁、项目文档摘录与原始终端流，并将任务总结中超过 12 行的代码块自动折叠脱敏，Hub 仅接收高管级文字总结与变更文件名行数统计。

4. **三级本地策略与远程人工确认（3-Tier HITL）**
   - 只读命令与项目内常规单测可在本地白名单自动放行；涉及 `git push`、`rm -rf`、越界写文件等高危动作自动挂起本地进程句柄，推送多端审批卡片（`First-Responder` 乐观锁防重放，超时安全挂起绝不默认盲批）。

5. **全链路操作审计与邮件告警**
   - 所有登录核验、任务派发、客户端命令执行、文件修改、审批决策与配置变更均实时写入 SQLite 审计日志并推送到安全监控台，支持关键事件自动邮件通知。

## 自托管安全核查清单（Self-Hosting Checklist）

在将 `dva-hub` 部署至公网前，请确认：

- [ ] 已在 `.env` 或 `hub.config.yaml` 中设置高强度随机 `DVA_ADMIN_TOKEN`（例如 `openssl rand -hex 24`），切勿留空裸奔于公网；
- [ ] 已通过 Caddy / Nginx 启用 HTTPS 与 `wss://`，避免明文传输会话凭证；
- [ ] 首次登录后已在 `设置 → 安全` 配置管理员白名单邮箱与 SMTP 发信通道，完成从初始引导口令到邮箱 OTP 登录的切换；
- [ ] 涉及企业内部代码的客户端电脑已在 `~/.dva/node.config.yaml` 中设置 `data_compliance: true` 与 `compliance_lock: true`；
- [ ] 提交代码或分享配置前，请确保未将 `.env`、`*.local.yaml`、`*.sqlite` 或 `~/.dva/node.token` 提交至公开仓库。

## 报告安全漏洞（Reporting a Vulnerability）

如果你在本项目中发现了潜在的安全绕过、鉴权缺陷、合规脱敏遗漏或远程命令注入风险：

1. **请勿直接提交公开的 GitHub Issue 或 Pull Request** 披露漏洞利用细节；
2. 请优先通过 GitHub 仓库的 **Private Vulnerability Reporting（Security Advisories）** 私密上报，附上复现步骤、受影响模块及修复建议；
3. 维护者将在收到报告后尽快确认影响范围、发布修复补丁并致谢。
