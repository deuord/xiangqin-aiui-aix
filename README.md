# 相亲军师 · Rokid AIUI 小程序

面向 **Rokid Glasses 一代**（单色单绿 480×352）的实时对话建议助手：在相亲或初次见面时，通过镜片给出最近两条回复建议。

语音识别与建议生成不走 AIUI 的内置模型。客户端只使用 AIUI 的麦克风、界面、镜腿按键和网络能力，自己连接配套后端：

**AIUI 拾音 → Web Audio 16 kHz PCM → `/v1/asr` WebSocket → 豆包 Seed ASR → 对话状态机 → `/v1/advice` → 自有 LLM → 镜片 HUD**

> 配套后端：[xiangqin-aiui-agent-service](https://github.com/deuord/xiangqin-aiui-agent-service)

## 功能

- **语音登录**：用语音说账号和密码，向自建服务取得 `accessToken` 与 `conversationId`；客户端不内置账号。
- **全向拾音**：登录阶段用 `wearer`（只听佩戴者）；正式对话用 `omnidirectional`，同时收佩戴者与对方。
- **说话人锚定**：登录后先说「开始吧」或「开始对话」。首个匹配的豆包 `speakerId` 被绑定为 `me`，同场其余说话人归为 `them`。不是声纹。
- **三模式**：商务 / 幽默 / 心动，按镜腿上下键循环切换；切模式会按新风格重新请求建议。
- **五态状态机**：等待开场（IDLE）→ 开场（OPENING）→ 聊天中（FLOWING）→ 冷场（SILENCE）→ 收尾（CLOSING）。
- **镜片 HUD**：顶部显示模式/阶段/策略；中间是最新主建议（≤30 字）与备选（≤20 字）；底部单行显示最近转写。
- **轻量本地状态**：只持久化用户选择的模式；登录凭证、转写、建议都在内存，页面隐藏或退出时停止录音并清理。

## 工作流程

1. `getUserMedia`（AIUI）→ `AudioContext` → 低通/抽取 → 16 kHz 单声道 s16le PCM。
2. 打开 WebSocket `/v1/asr`，发送一条 JSON `start`。登录阶段用 `purpose: "login"` 和客户端共享 token；正式对话用 `purpose: "conversation"`、登录得到的 `accessToken` 和 `conversationId`。
3. 服务端把 PCM 经豆包 SAUC 协议送 Seed ASR，回传 `interim` / `final`。登录说「用户名 → 密码」；正式对话先锚定 `me`，之后的 final 推进状态机。
4. 每段 final 向 `POST /v1/advice` 要一句建议（切模式和静默 8 秒也会请求）。建议以 JSON 返回并显示在镜片。
5. 退出时结束会话、关闭音频和 WebSocket。后端同时保存转写与建议，供登录用户复盘。

更细的协议与状态说明见 [docs/architecture.md](docs/architecture.md)。

## 目录

| 路径 | 说明 |
| --- | --- |
| `pages/realtime/index.ink` | 唯一页面：登录、录音、锚定、状态机、建议队列、按键与 HUD。 |
| `lib/asr.js` | AIUI 麦克风采集（约束链、`AudioContext`、16 kHz PCM）及 `/v1/asr` WebSocket 客户端。 |
| `lib/auth.js` | 语音登录：用户名 → 验证 challenge → 密码 → accessToken → 创建会话。 |
| `lib/chat.js` | `/v1/advice` HTTP 客户端（已替换原来的 AIUI `LanguageModel`）。 |
| `lib/prompts.js` | 三模式文案、建议解析与展示字段。 |
| `lib/state-machine.js` | 五态状态机与收尾意图识别。 |
| `lib/speaker-anchor.js` | 「开始吧」等锚句 + `speakerId` 绑定（不是声纹）。 |
| `lib/settings.js` | 在本机保存当前模式（`xq.mode`）。 |
| `lib/config.js` | 服务地址、共享 token、采集模式与客户端版本。**部署前修改，值不要提交。** |
| `test/*.test.mjs` | Node 内置测试：采集、登录、配置、锚定、状态机等。 |
| `scripts/validate.mjs` | 不依赖第三方包的清单/语法/权限自检。 |

## 快速开始

### 1. 先启动配套服务

按 [agent service README](https://github.com/deuord/xiangqin-aiui-agent-service#快速开始) 启动 PostgreSQL 与 FastAPI，确认公网或局域网可访问的 HTTPS 地址，例如 `https://your-agent-service.example.com`，并确认 `/health` 返回 200。

### 2. 填写 `lib/config.js`

仓库中的值全部是占位示例，必须替换成自己部署的值：

```js
export const AGENT_BASE_URL = "https://your-agent-service.example.com";
export const RUNTIME_CONFIG_URLS = ["https://config.example.com/xiangqin-aiui.json"];
export const AIUI_APP_TOKEN = "replace-with-your-aiui-app-token";
```

- `AGENT_BASE_URL`：服务的基础 HTTP(S) 地址，用来拼 `/v1/asr`（自动换 `ws`）和 API 的路径。
- `RUNTIME_CONFIG_URLS`：**可选**。一个或多个公开 HTTPS JSON 地址，返回 `{"agentBaseUrl":"https://..."}`。每次启动/重连 ASR、登录请求前都会拉取并缓存 5 秒；拉不到时回退 `AGENT_BASE_URL`。本地固定部署可以改成 `[]` 并自行调整对应测试。
- `AIUI_APP_TOKEN`：登录 ASR 的共享 token，必须与后端 `.env` 的 `AIUI_APP_TOKEN` 一致。它随 AIX 分发，**不是用户身份**，不能代替 `accessToken`；生产使用前请随机生成、轮换并做限流。不要把真实值提交进 Git。
- `CAPTURE_MODE` 默认是 `"omnidirectional"`（正式对话全向拾音）。登录阶段固定用 `wearer`。
- `CLIENT_VERSION` 随会话创建请求上报，用于服务端诊断。

查看占位示例：<https://github.com/deuord/xiangqin-aiui-aix>。

### 3. 本地检查

需要 Node.js 20+（开发使用 Node 24）。没有额外 npm 依赖：

```bash
node --test test/*.test.mjs    # 28 个单元测试
node scripts/validate.mjs      # 工程结构 / JS 语法 / 权限自检
```

### 4. 打包 AIX

使用 Rokid AIUI 的 `aix` 命令（也可通过 `npx` 调用）；先在可联网的机器上确认 CLI 已安装，再在项目根目录执行：

```bash
npx --yes @yodaos-pkg/aix-cli@1.0.0 check .
npx --yes @yodaos-pkg/aix-cli@1.0.0 pack . -o dist/xiangqin-aiui.aix
```

打包产物在 `dist/`，已在 `.gitignore`；`.aixignore` 会排除 `test/`、`scripts/`、`docs/`、`README.md` 与 `dist/`。将生成的 `.aix` 导入 AIUI 开发工具/眼镜，按原厂的审核、安装与调试流程加载。

> 不要提交打包后的 `.aix`：它会把你在本地临时填写的 `lib/config.js`（含 `AIUI_APP_TOKEN`）一起打进包里。

## 语音登录与说话人锚定

登录 ASR 使用 `purpose: "login"`：先说用户名，调 `POST /v1/auth/verify-username` 获取 300 秒一次性 `challengeToken`；再说密码，调 `POST /v1/auth/login` 获取 12 小时有效的 `accessToken`，然后 `POST /v1/sessions` 创建本次 `conversationId`。账号由后端管理员用 CLI 预先建立，客户端没有公开注册入口。

进入对话 ASR 后，只说普通句子时只显示「正在确认你是否是佩戴者…」这类提示，不调用状态机/建议。最终的 `speakerId` 有效且文本里含「开始吧」或「开始对话」时，首次把该 `speakerId` 绑定为 `me`；后续同 id → `me`（转写带「我：」），其他 → `them`。**锚定不是声纹识别**：它依赖豆包返回的匿名讲话人 id，每段 ASR 连接都会重置，暂停/恢复/重连需要重新说锚句。其他人先说锚句也可能先被绑定为 `me`。

## 建议协议与状态机

- `POST /v1/advice`（`Authorization: Bearer <accessToken>`）字段：`requestId`、`conversationId`、`mode`（`business` / `humor` / `heart`）、`state`、`event`（`turn` / `silence` / `mode_change`）、`speaker`（`me` / `them`）、`text`、`note`、`recentTurns` 等。`requestId` 幂等。
- 响应：`{requestId, skip, suggestion, fallback, action}`。`suggestion` ≤30 字、`fallback` ≤20 字；`action` 是 `ask|answer|share|listen|close`。`skip: true` 时客户端会移除这条占位建议。
- 状态机阈值：启动 6 秒未开口 → SILENCE；开场 3 轮后 → FLOWING；8 秒无新转写 → SILENCE；识别到告别/收尾用语 → CLOSING。
- 镜腿轻触：暂停/继续聆听；上下键：商务 → 幽默 → 心动 切换；Enter（加载 1 秒后）：退出并结束会话。页面隐藏/卸载也会停止录音。

## 安全、隐私与限制

- 这是可部署的 POC 基线，不是经过安全审计的生产系统。`AIUI_APP_TOKEN` 是客户端共享 secret，可从 AIX 中提取；不要把它当作用户身份，也不要把后端直接无条件暴露在公网。建议在反向代理上加 TLS、限流、访问日志脱敏。
- 不在客户端保存讯飞、豆包或 LLM 的 key；这些只放在后端 `.env`。仓库只提交 `.env.example` 占位。
- 浏览器/设备端不发送音频到 AIUI 内置模型；音频只发给自己的 `/v1/asr` 服务，由后端连接豆包。登录密码**会被 ASR 转写**后作为 JSON 发给后端作口令校验，应由后端哈希存储并确保 HTTPS。
- 转录与建议会持久化到后端数据库供本人复盘（需要登录身份）。页面隐藏或退出会立即停止录音并清理内存。
- 说话人区分依赖上游 `speakerId`，不是声纹；静默/多说话人重叠时会不稳定；`far-field` 与 `omnidirectional` 的实际拾音效果取决于眼镜硬件与环境。

## License

[MIT](LICENSE) © 2026 Xiangqin AIUI contributors

本项目保留原 AIUI 模板中的模式、状态机和 HUD 交互；语音识别与建议生成链路已改为自建服务。
