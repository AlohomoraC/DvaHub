# Hub 短语音

在仓库根目录运行以下命令。macOS 自带 say，Linux 需安装 espeak-ng。Docker 镜像已声明这些依赖。

```sh
python3 -m venv .dva/voice
.dva/voice/bin/python -m pip install -r packages/hub/voice/requirements.txt
export DVA_VOICE_PYTHON="$PWD/.dva/voice/bin/python"
npm run build
npm run hub -- start
```

默认 local-whisper 首次从 Hugging Face 下载 tiny 模型，后续优先使用缓存。离线主机可以将 `voice.asr.model` 设为已下载的 faster-whisper 模型绝对目录。Docker 缓存位于 /data/voice-cache。每个 Hub 同时处理一条本地转写，录音上限 4 MiB、65 秒。

在 `~/.dva/hub.config.yaml` 或启动时指定的配置文件修改 voice 后重启 Hub。已有 passthrough 和 silent-wav 仅供测试，使用时请替换为 local-whisper 和 system。配置示例见 `config/hub.config.example.yaml`。切换到商业服务会将录音或清洗后的文本发送到对应服务，可能产生费用。

```yaml
voice:
  asr:
    provider: openai-whisper
    model: whisper-1
    api_key: "${OPENAI_API_KEY}"
  tts:
    provider: openai-tts
    voiceId: nova
    speed: 1.05
    api_key: "${OPENAI_API_KEY}"
```

## Web / H5 接口

沿用 Hub 登录态和 /dva 前缀规则。每次录音仅选用一种发送方式。

- 一次发送用 POST `/api/v1/gateway/inbound`，JSON 传入 `inputModality: "audio"`、`audioBufferBase64`、`audioFormat` 和原有会话字段。响应包含 transcript、textReply、outputModality、spokenText、audioBase64、audioMimeType。合成失败会保留文字和 audioError，勿重发任务。
- 先预览用 POST `/api/v1/voice/asr`，直接传 audio/webm 或 audio/mp4 二进制，也可用上述 JSON。取 text 字段作为网关的 text，同时保留 audio 输入模态。此接口本身不会派发任务。
- 单独重播用 POST `/api/v1/voice/tts`，JSON 传入 text，返回 spokenText、audioBase64 和 mimeType。合成失败时可取 502 响应的 spokenText 用浏览器朗读。
