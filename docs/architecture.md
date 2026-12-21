# 相亲军师 AIX 架构

这份文档说明客户端的边界、数据流和协议。配套后端见 [xiangqin-aiui-agent-service](https://github.com/deuord/xiangqin-aiui-agent-service)。

## 边界

客户端只负责三件事：在 AIUI 上取麦克风音频与提供屏幕/按键；把自己听到的音频送到自建 ASR；根据转写向自有 agent 要建议并显示。以下内置能力**不使用**：`LanguageModel`、讯飞 WebSocket、讯飞凭据、`SpeechRecognitionSession`、`MediaRecorder`。

```text
getUserMedia (AIUI)
  → AudioContext → lowpass → 16 kHz mono s16le PCM
  → WebSocket /v1/asr → backend → 豆包 Seed ASR
  → interim / final (speakerId)
  → speaker anchor → state machine → POST /v1/advice → 自有 LLM
  → suggestion + fallback + action → HUD / TTS-free display
```

## 模块

- `pages/realtime/index.ink`：页面状态与事件总线，负责登录、启停 ASR、锚定、状态机 tick、建议队列去重（epoch）和 HUD 数据。
- `lib/asr.js`：`createRecognizer()` 对外暴露 **未改动接口**：`start()` / `abort()`。内部替换了采集与传输：Web Audio PCM pump + WebSocket。
- `lib/auth.js`：登录 HTTP 客户端，负责 `normalizeSpoken`（中文数字转 ASCII）、请求超时、Bearer access token。
- `lib/chat.js`：`createChat()` 的 `start()` / `ask()` / `destroy()` 接口保留，但内部改为调用 `/v1/advice`，不再创建 AIUI 模型。
- `lib/speaker-anchor.js`：锚句识别与 speakerId→me 绑定，纯函数便于测试。
- `lib/state-machine.js`：IDLE / OPENING / FLOWING / SILENCE / CLOSING 五态，无 UI 依赖。
- `lib/settings.js`：只读写 `xq.mode`。
- `lib/config.js`：服务地址、共享 token、采集模式；**仓库只有占位值**。
- `lib/prompts.js`：模式文案、动作枚举与主/备选建议的解析。模型提示词现在在服务端 `service/prompts.py`。
- `scripts/validate.mjs` 与 `test/`：Node 内置测试，不联网、不需要 npm install。

## AIUI 麦克风采集

`lib/asr.js` 的 `createMicPump()` 从浏览器标准 API 取 `getUserMedia`。约束优先级：

1. `{ captureSource: "microphone", microphoneMode, echoCancellation: false }`
2. `{ captureSource: "microphone", microphoneMode }`
3. `{ captureSource: "microphone" }`
4. `true`

只有 `OverconstrainedError` 才会降级；其它错误（例如拒绝权限）直接上报。`microphoneMode` 用普通字符串，不能用 `{exact:…}`。APP 用 `wearer` 登录，`omnidirectional` 正式对话；**不能**静默退化成没有 microphoneMode 的默认值。启动后应通过 `track.getSettings().microphoneMode` 确认实际模式。

`AudioContext({ sampleRate: 16000 })` 的实际采样率可能由设备决定（48 kHz）：若是 16 kHz 的整数倍，经 7200 Hz 低通滤波后用整数倍抽取得到 16 kHz 单声道 s16le PCM；`AnalyserNode` 每次取 4096 采样窗口，由定时器取出后 `onChunk` 回调。麦克风、AudioContext 和定时器在 `abort()` / 页面隐藏 / 退出时全部释放。

## /v1/asr WebSocket 协议

连接：`wss://<agentBaseUrl>/v1/asr`。服务端 `accept` 后客户端**首先发一条文本 JSON**：

```json
{"type":"start","purpose":"login","token":"<AIUI_APP_TOKEN>","sampleRate":16000,"channels":1,"bits":16}
```

或

```json
{"type":"start","purpose":"conversation","accessToken":"<accessToken>","conversationId":"<uuid>","sampleRate":16000,"channels":1,"bits":16}
```

- `purpose` 缺省/普通对话只接受 `accessToken`+`conversationId`；`purpose: "login"` 才接受客户端共享 token。服务端不会用共享 token 记正式对话。
- 客户端之后发送二进制帧：16 kHz、16-bit little-endian、单声道 PCM。服务端把这些音频帧转成豆包 SAUC 帧并解出结果。
- `ready` 前会缓冲音频（最多 2 MiB），避免启动握手期间丢失开口；超过后按服务端错误处理。

服务端文本事件：

| `type` | 字段 | 说明 |
| --- | --- | --- |
| `connecting` | — | 已收到 start，正在连接上游 |
| `ready` | — | 豆包会话已启动 |
| `interim` | `text` | 中间结果，可反复覆盖 |
| `final` | `sentenceId` (int), `text`, `speakerId` (int), `start`, `end` | 最终句；时间戳单位毫秒，不可用为 `-1` |
| `ended` | — | 上游结束；客户端按 onend 处理 |
| `error` | `code`, `message` | 之后连接会关闭；常见 code: `auth_failed`, `bad_start`, `bad_audio_format`, `conversation_invalid`, `start_timeout`, `asr_idle_timeout`, `doubao_asr_error` |

客户端 `abort()` 直接关闭 WebSocket，并在 `onclose` 前把 state 置为 idle，避免把主动停止误判为网络失败。

## 登录状态机

1. `createAuthClient().verifyUsername(spoken)` → `POST /v1/auth/verify-username`，返回 `challengeToken`（300 秒有效、一次性）。
2. `login(challengeToken, password)` → `POST /v1/auth/login`，返回 12 小时 `accessToken`。
3. `POST /v1/sessions`（Bearer）→ `{id}`，存入 `conversationId`。
4. 登录语音 ASR 结束，开始正式对话 ASR；退出时调用 `POST /v1/sessions/{id}/end`。

用户名/密码都经过 `normalizeSpoken()`：NFKC、转小写、中文数字转 ASCII，只保留 `[a-z0-9]`。密码是语音转写结果，不存本地。错误时页面展示 `code`/`message` 并允许重试，超时按 `timeout` 处理。

## 说话人锚定（不是声纹）

- 正式对话的 `final` 带有 `speakerId`。每段 ASR 连接开始时没有 `me`。
- 文本规范化后包含「开始吧」或「开始对话」且 `speakerId >= 0`：**第一个**这样的 speakerId 永久绑定为该 ASR 连接的 `me`。
- 之后相同 id → `speaker: "me"`（界面转写加「我：」），其他 id → `"them"`。
- 锚定前所有 final 只显示听到片段，客户端**不**推状态机，也**不**请求建议；服务端对未锚定 final 仍会记 transcript，speaker 暂记 `them`。
- 暂停/恢复、重连、页面重建会重置锚定，需要再说一次。
- 限制：不是生物识别，无法防止别人先说锚句，也不支持改绑或多人重叠；它依赖豆包 `speakerId` 的稳定性。

## 状态机与建议生成

- IDLE → OPENING（首次对方发言）→ FLOWING（对方发言 ≥3 轮）→ SILENCE（默认 8 秒无转写；初始 6 秒未开口）→ CLOSING（收尾短语）。
- `speaker === "me"` 的发言只更新时间，不增加对方轮次。
- 每个被接受的 final 触发 `queueAdvice({text, speaker})`；SILENCE tick 触发 `queueAdvice({silence: true})`；切模式用带 `note` 的重新请求。
- 建议队列串行执行（`askQueue`），用 `epoch` 屏蔽过期响应；IDLE 状态下的静默建议会被丢弃。`chat.start()` 是兼容性空操作，真正的系统提示词在服务端。
- `/v1/advice` 请求字段见服务端 README；返回 `skip` 为 true 时丢弃该条；否则展示 `suggestion`（主）和 `fallback`（备选）。
- Mode: `business` / `humor` / `heart`，默认 `heart`；模式切换会写 `xq.mode` 并立即向服务端用新风格要建议。
- 镜腿轻触与 `GlobalHook` 有 350ms 去重；加载 1 秒内的 Enter 忽略，防止误触退出。

## 运行时地址刷新

`refreshRuntimeConfig()` 读取 `RUNTIME_CONFIG_URLS`（可选），解析 JSON 的 `agentBaseUrl` 字段；只在 `https?://` 且长度 ≤300 时接受。每个 URL 2 秒超时、最短 5 秒缓存、in-flight 去重；全部失败时返回 `AGENT_BASE_URL` 回退。`getAsrWsUrl()` 把 `http`→`ws` 并拼 `/v1/asr`。因此改临时隧道地址无需重打 AIX，配置源不可达时仍可工作。

## 隐私与安全

客户端不保存音频与转写；只写 `xq.mode`，其余状态都在内存。页面 `onHide` / `onUnload` 停止录音并清理 ASR、计时器和会话。`AIUI_APP_TOKEN` 随 AIX 分发，是 POC 共享凭据；后端应限流、轮换，生产应替换为更可靠的客户端认证。请勿把真实 `.env`、地址、token 或个人账号写进 README、测试或提交历史。
