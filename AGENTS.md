# 相亲军师（Xiangqin Junshi）— Rokid AIUI 版本

运行在 Rokid Glasses 一代（单色单绿 480×352）上的沉浸式 AIUI 智能体。本工程基于 AIUI 初始模板改写：**AIUI 音频 + 自建豆包 ASR + 自建 agent 建议服务**，保留原来的三模式、状态机、镜腿交互与 HUD。

## 何时使用

当用户说「打开相亲军师」「相亲军师」「帮我想想怎么回」「现在该聊什么」，或正在相亲、初次见面、约会聊天需要实时回复建议时，启动本智能体。

## 打开后会发生什么

- 直接进入实时页面：登录阶段用 `wearer` 拾音（只收本人说用户名/密码），登录后的正式对话用 `omnidirectional` 全向拾音（getUserMedia → Web Audio 16k PCM），同时收佩戴者与对方。
- 登录成功后先请佩戴者说「开始吧」（也接受「开始对话」）：把该 final 的豆包匿名 speakerId 首次绑为 me；锚定前普通 final 只显示听到片段，不送状态机/建议。之后同一 speakerId→me、其他→them；暂停/恢复/重连要重新说。不是声纹。
- 每次启动/重连 ASR 前，从 `lib/config.js` 的 `RUNTIME_CONFIG_URLS`（可选公开 HTTPS JSON，返回 `agentBaseUrl`）取当前服务地址；`AGENT_BASE_URL` 只是拉不到时的 fallback。换隧道不用重载 AIX。
- 音频经 `wss://…/v1/asr` 发给自建服务，由豆包 Seed ASR 转写；不是讯飞、不是 AIUI 内置 SpeechRecognitionSession。
- 锚定后的每段 final 转写推进状态机，然后 `POST /v1/advice` 请求我们自己的 LLM 建议（不是内置 LanguageModel）。
- 镜片：顶部模式/阶段/策略；中间最近两条建议（主 ≤30 字，备选 ≤20 字）；底部单行滚动转写。
- 默认模式「心动」：商务（专业克制）、幽默（轻松有分寸）、心动（真诚有细节）。

## 对话进度与策略

- IDLE / 开场不到 3 轮（OPENING）：未开始 / 开场，策略「主导」。
- 3 轮后 FLOWING：已开始，策略「辅助」。
- 安静超过 8 秒 SILENCE：策略「辅助」，自动给救场/转场建议。
- 命中告别/收尾意图 CLOSING：策略「收尾」。

## 交互

- 镜腿轻触（GlobalHook，按下/抬起去重）：暂停/继续聆听；停止后可重新开始。
- 镜腿上下键：商务 → 幽默 → 心动 循环切换，并向服务端请求新风格建议。
- Enter：退出并停止录音、销毁会话（加载后 1 秒内忽略）。
- 页面显示/隐藏/卸载：保持原 stopSession/startSession 行为，及时停止录音。

## 能力与隐私

- 权限：RECORD_AUDIO + INTERNET（app.json）。
- 拾音：登录用 `microphoneMode:'wearer'`，正式对话用 `'omnidirectional'`；按官方 AIUI 实时 ASR 示例用普通字符串，不用 `{exact:…}` 对象。正式对话先用 echoCancellation:false，失败再去掉该约束；不许静默回退到没有 microphoneMode 的默认 wearer。实际模式用 track.getSettings().microphoneMode 核对。AudioContext 若 48k 则低通 7200Hz 并 3:1 抽取，输出 16 kHz 单声道 s16le PCM。
- 语音识别：自建 `/v1/asr` WebSocket（豆包 SAUC 协议）→ interim / final。
- 建议：自建 `/v1/advice` HTTP（Authorization Bearer）→ 自有 LLM。
- 不在客户端存讯飞凭据；不再用 MediaRecorder / Ogg / Opus / SpeechRecognitionSession。
- 说话人主体锚定（不是声纹）：锚句是「开始吧」/「开始对话」且 speakerId 有效，首次绑定该 speakerId 为 me；之后同 id=me（转写加「我：」）、其他=them。锚定前发 final 只显示听到片段、不发状态机/建议；暂停/恢复/重连会重置，需要再说一次。仍不是声纹，别人先说锚句也可能先被绑为 me。
- 不偷录、不人脸识别、不查对方资料；音频/文本只在内存处理，页面隐藏/退出立即停止录音并销毁会话。
- 唯一本地存储：用户选择的模式（xq.mode）。
- 共享 token 在 lib/config.js；不要打印。仓库中只是占位，本地填写真实值后不要提交。服务地址优先来自 RUNTIME_CONFIG_URLS，AGENT_BASE_URL 只是 fallback；不要把随机隧道域名当成固定入口。
