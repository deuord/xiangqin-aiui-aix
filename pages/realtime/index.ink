<script type="application/json" def>
{
  "navigationBarTitleText": "相亲军师"
}
</script>

<script setup>
import wx from 'wx';
import { createRecognizer } from '../../lib/asr.js';
import { createChat, getErrorMessage } from '../../lib/chat.js';
import { createAuthClient, normalizeSpoken } from '../../lib/auth.js';
import { STATE, STATE_META, createStateMachine } from '../../lib/state-machine.js';
import { getMode, nextMode } from '../../lib/prompts.js';
import { readMode, writeMode } from '../../lib/settings.js';
import { createSpeakerAnchor } from '../../lib/speaker-anchor.js';
import { AIUI_APP_TOKEN, CAPTURE_MODE, CLIENT_VERSION } from '../../lib/config.js';

const TICK_MS = 1000;
const MAX_ROUNDS = 2;
const MAX_TRANSCRIPT_CHARS = 100;
const ROUND_GAP = '\u00A0'.repeat(10);

const HINT_ACTIVE = '轻触镜腿 暂停 ｜ 上下键 切换模式 ｜ 返回 退出';
const HINT_PAUSED = '已暂停｜轻触镜腿继续 ｜ 上下键 换模式 ｜ 返回 退出';
const HINT_ENDED = '已停止｜轻触镜腿重新开始 ｜ 返回 退出';
const EMPTY_DEFAULT = '说话后，这里会出现回复建议';
const EMPTY_PAUSED = '已暂停聆听';
const EMPTY_STOPPED = '已停止聆听';
const ANCHOR_PROMPT = '请佩戴者说：开始吧';
const ANCHOR_EMPTY = '请佩戴者说「开始吧」确认你的声音';
const ANCHOR_SUCCESS_NOTICE = '已认出你 ✓ 现在开始对话';
const ANCHOR_RETRY_NOTICE = '还没认出你，请再说：开始吧';
const LOGIN_HINT = '说出用户名或密码 ｜ 轻触镜腿 重听 ｜ 返回 退出';
const LOGIN_RETRY_HINT = '轻触镜腿 重试 ｜ 返回 退出';
// 用户名和密码只需要佩戴者本人说，登录段用 wearer，以免全向约束失败时
// 连门都进不去。登录后的正式对话仍用 config.CAPTURE_MODE（omnidirectional）。
const LOGIN_CAPTURE_MODE = 'wearer';

const ASR_ERROR_TEXT = {
  sessionUnsupported: '这台设备不支持语音识别',
  startFailed: '语音识别启动失败',
  micUnsupported: '麦克风不可用，可能未授权',
  micModeUnsupported: '当前设备不支持所选拾音模式，请更新系统后重试',
  micModeMismatch: '拾音模式未生效，可能只听到一方，请重试',
  recorderUnsupported: '音频采集不可用',
  noSpeech: '没听到说话声',
  network: '网络异常，识别中断',
  aborted: '识别已取消',
  recognitionFailed: '识别失败',
};

function describeAsrError(payload = {}) {
  return ASR_ERROR_TEXT[payload.key] || payload.message || payload.key || '未知错误';
}

function makeId(prefix) {
  return prefix + '-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8);
}

export default {
  data: {
    modeKey: 'heart',
    modeLabel: '心动',
    stateLabel: '等待开场',
    strategyLabel: '主导',
    listenLabel: '正在听',
    paused: false,
    rounds: [],
    emptyText: ANCHOR_EMPTY,
    transcript: ANCHOR_PROMPT,
    notice: '',
    hint: HINT_ACTIVE,
    loggedIn: false,
    loginStep: 'code',
    loginTitle: '请说用户名',
    loginMessage: '相亲军师仅向受邀用户开放 · 第 1 步 / 2',
    loginTranscript: '正在听，请说出用户名',
    loginNotice: '',
    loginHint: LOGIN_HINT,
  },

  onLoad() {
    this.exiting = false;
    this.hiddenOnce = false;
    this.active = false;
    this.paused = false;
    this.asrError = false;
    this.asrStarted = false;
    this.epoch = 0;
    this.loadedAt = Date.now();
    this.hookDownAt = null;
    this.lastTempleAt = 0;
    this.askQueue = Promise.resolve();
    this.voice = null;
    this.chat = null;
    this.timer = null;
    this.sm = createStateMachine();
    this.anchor = createSpeakerAnchor();
    this.modeKey = readMode();
    this.userBuffer = '';
    this.lastTurnText = '';
    this.lastSpeaker = 'them';
    // The page starts locked. onReady starts a login-only ASR stream; a
    // conversation session is created only after code + password succeed.
    this.auth = createAuthClient();
    this.accessToken = '';
    this.conversationId = '';
    this.challengeToken = '';
    this.loginEpoch = 0;
    this.loginBusy = false;
    this.loginError = false;
    this.loggedIn = false;
    this.lastSentenceId = '';
    this.showLoginPrompt('code');
  },

  onReady() {
    // First frame rendered — InkView is now interactive. Start login ASR here.
    if (this.loggedIn) this.startAsr();
    else this.startLoginAsr();
  },

  onShow() {
    if (this.hiddenOnce) {
      this.hiddenOnce = false;
      if (this.loggedIn) this.startSession();
      else this.startLoginAsr();
    }
  },

  onHide() {
    if (!this.exiting) {
      this.hiddenOnce = true;
      if (!this.loggedIn) {
        // Cancel any in-flight login request and restart from step 1 on return.
        this.loginEpoch += 1;
        this.loginBusy = false;
        this.loginError = false;
        this.challengeToken = '';
        this.accessToken = '';
        if (this.auth) this.auth.setAccessToken('');
        this.showLoginPrompt('code');
      }
      this.stopSession();
    }
  },

  onUnload() {
    this.exiting = true;
    this.endRemoteSession('user_exit');
    this.stopSession();
  },

  // ---- Login gate: spoken username first, then spoken password ----
  showLoginPrompt(step = 'code') {
    const isCode = step !== 'password';
    this.loginStep = isCode ? 'code' : 'password';
    this.setData({
      loginStep: this.loginStep,
      loginTitle: isCode ? '请说用户名' : '请说密码',
      loginMessage: isCode
        ? '相亲军师仅向受邀用户开放 · 第 1 步 / 2'
        : '用户名已确认 · 第 2 步 / 2',
      loginTranscript: isCode ? '正在听，请说出用户名' : '正在听，请说密码',
      loginNotice: '',
      loginHint: LOGIN_HINT,
    });
  },

  startLoginAsr() {
    if (this.exiting || this.loggedIn) return;
    if (this.voice) {
      try { this.voice.abort(); } catch (_) {}
    }
    const voice = createRecognizer({
      token: AIUI_APP_TOKEN,
      captureMode: LOGIN_CAPTURE_MODE,
      purpose: 'login',
    });
    this.voice = voice;
    this.loginError = false;
    voice.oninterim = ({ text } = {}) => {
      if (this.exiting || this.loggedIn || this.voice !== voice || !text) return;
      this.setData({
        loginTranscript: String(text).slice(-MAX_TRANSCRIPT_CHARS),
        loginNotice: '',
        loginHint: LOGIN_HINT,
      });
    };
    voice.onsegment = ({ text } = {}) => {
      if (this.exiting || this.loggedIn || this.voice !== voice || !text) return;
      this.setData({ loginTranscript: String(text).slice(-MAX_TRANSCRIPT_CHARS) });
      this.handleLoginSegment(text);
    };
    voice.onerror = (payload = {}) => {
      if (this.exiting || this.loggedIn || this.voice !== voice) return;
      console.error('[xq] login asr error | key =', payload.key, '| detail =', payload.message);
      if (payload.key === 'noSpeech' || payload.key === 'aborted') return;
      this.loginError = true;
      this.setData({
        loginNotice: '没听清：' + describeAsrError(payload) + '。轻触镜腿重试。',
        loginHint: LOGIN_RETRY_HINT,
      });
    };
    voice.onend = () => {
      if (this.exiting || this.loggedIn || this.voice !== voice) return;
      if (this.loginBusy || this.loginError) return;
      this.loginError = true;
      this.setData({
        loginNotice: '聆听意外结束。轻触镜腿重试。',
        loginHint: LOGIN_RETRY_HINT,
      });
    };
    voice.start();
  },

  async handleLoginSegment(text) {
    if (this.exiting || this.loggedIn || this.loginBusy) return;
    const value = normalizeSpoken(text);
    if (!value) {
      this.setData({
        loginNotice: '没听清。请只说数字或字母，例如 1 2 3 4。',
        loginHint: LOGIN_HINT,
      });
      this.startLoginAsr();
      return;
    }
    const loginEpoch = this.loginEpoch;
    this.loginBusy = true;
    if (this.voice) {
      try { this.voice.abort(); } catch (_) {}
    }
    this.setData({ loginNotice: '', loginTranscript: '正在验证…', loginHint: '正在验证，请稍候…' });
    try {
      if (this.loginStep === 'code') {
        const result = await this.auth.verifyUsername(value);
        if (this.exiting || loginEpoch !== this.loginEpoch || this.loggedIn) return;
        this.challengeToken = String((result && result.challengeToken) || '');
        this.loginBusy = false;
        this.showLoginPrompt('password');
        this.startLoginAsr();
        return;
      }
      if (this.loginStep === 'password') {
        const result = await this.auth.login(this.challengeToken, value);
        if (this.exiting || loginEpoch !== this.loginEpoch || this.loggedIn) return;
        this.accessToken = String((result && result.accessToken) || '');
        this.auth.setAccessToken(this.accessToken);
        try {
          const session = await this.auth.createSession({
            mode: this.modeKey,
            clientVersion: CLIENT_VERSION,
            device: 'RokidGlasses1',
          });
          if (this.exiting || loginEpoch !== this.loginEpoch || this.loggedIn) return;
          this.conversationId = String((session && session.id) || '');
          this.loginBusy = false;
          this.loginStep = 'done';
          this.loggedIn = true;
          this.setData({ loggedIn: true, loginNotice: '', loginTranscript: '', loginHint: LOGIN_HINT });
          this.initSession();
          this.startAsr();
          return;
        } catch (sessionError) {
          if (this.exiting || loginEpoch !== this.loginEpoch) return;
          this.loginBusy = false;
          this.accessToken = '';
          this.challengeToken = '';
          this.auth.setAccessToken('');
          this.showLoginPrompt('code');
          this.setData({
            loginNotice: '已登录，但创建对话失败：' + getErrorMessage(sessionError) + '。请重新说用户名。',
            loginHint: LOGIN_HINT,
          });
          this.startLoginAsr();
          return;
        }
      }
    } catch (error) {
      if (this.exiting || loginEpoch !== this.loginEpoch) return;
      this.loginBusy = false;
      const code = error && error.code;
      console.error('[xq] login failed | step =', this.loginStep, '| code =', code || '', '| message =', getErrorMessage(error));
      if (this.loginStep === 'code' && code === 'invalid_credentials') {
        this.showLoginPrompt('code');
        this.setData({ loginNotice: '用户名不对，请再说一遍', loginHint: LOGIN_HINT });
        this.startLoginAsr();
        return;
      }
      if (this.loginStep === 'password' && code === 'invalid_credentials') {
        this.setData({ loginNotice: '密码不对，请再说一遍', loginHint: LOGIN_HINT });
        this.startLoginAsr();
        return;
      }
      if (this.loginStep === 'password' && (code === 'challenge_invalid' || code === 'too_many_attempts')) {
        this.challengeToken = '';
        this.showLoginPrompt('code');
        this.setData({ loginNotice: '登录验证已过期，请重新说用户名', loginHint: LOGIN_HINT });
        this.startLoginAsr();
        return;
      }
      this.loginError = true;
      this.setData({
        loginNotice: '登录失败：' + getErrorMessage(error) + '。轻触镜腿重试。',
        loginHint: LOGIN_RETRY_HINT,
      });
    }
  },

  handleSessionExpired(message = '登录已失效，请重新登录') {
    if (this.exiting) return;
    this.loginEpoch += 1;
    this.loggedIn = false;
    this.accessToken = '';
    this.conversationId = '';
    this.challengeToken = '';
    this.loginBusy = false;
    this.loginError = false;
    if (this.auth) this.auth.setAccessToken('');
    this.stopSession();
    this.setData({
      loggedIn: false,
      paused: false,
      rounds: [],
      emptyText: EMPTY_DEFAULT,
      transcript: '',
      notice: '',
      hint: HINT_ACTIVE,
    });
    this.showLoginPrompt('code');
    this.setData({ loginNotice: message });
    this.startLoginAsr();
  },

  endRemoteSession(reason) {
    const sessionId = this.conversationId;
    const auth = this.auth;
    const token = this.accessToken;
    if (!sessionId || !auth || !token) return;
    this.conversationId = '';
    Promise.resolve()
      .then(() => auth.endSession(sessionId, reason || 'user_exit'))
      .catch((error) => console.warn('[xq] end session failed:', getErrorMessage(error)));
  },

  // Initialize session without starting ASR. Called from onLoad — the page
  // is loaded but not yet rendered, so SpeechRecognition.start() would fail
  // with "unavailable while InkView is non-interactive". ASR is started
  // separately in onReady once the first frame is rendered.
  initSession() {
    if (this.exiting || !this.loggedIn || !this.accessToken || !this.conversationId) return;
    this.epoch += 1;
    this.active = true;
    this.paused = false;
    this.asrError = false;
    this.sm = createStateMachine();
    this.anchor.reset();
    this.userBuffer = '';
    this.lastTurnText = '';
    this.lastSpeaker = 'them';
    this.recentTurns = [];
    this.askQueue = Promise.resolve();
    this.hookDownAt = null;

    this.setData({
      paused: false,
      rounds: [],
      emptyText: ANCHOR_EMPTY,
      transcript: ANCHOR_PROMPT,
      notice: '',
      hint: HINT_ACTIVE,
    });

    if (this.chat) {
      try { this.chat.destroy(); } catch (_) {}
    }
    const chat = createChat({ token: this.accessToken });
    this.chat = chat;
    chat.start().catch((error) => {
      if (this.chat !== chat || this.exiting) return;
      this.showNotice('大模型暂时用不了：' + getErrorMessage(error));
    });

    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.syncLabels();
  },

  // Full session restart including ASR — used by onShow (page already
  // rendered and interactive) and toggleTemple when session was stopped.
  startSession() {
    if (this.exiting) return;
    if (!this.loggedIn) {
      this.startLoginAsr();
      return;
    }
    this.initSession();
    this.startAsr();
  },

  // Start (or restart) just the ASR recognizer. Does NOT touch the LLM chat
  // session — that persists across ASR restarts so advice generation stays
  // continuous even after a transient ASR error.
  startAsr() {
    if (this.exiting || !this.loggedIn || !this.accessToken || !this.conversationId) return;
    if (this.voice) {
      try { this.voice.abort(); } catch (_) {}
    }
    this.voice = createRecognizer({
      captureMode: CAPTURE_MODE,
      purpose: 'conversation',
      accessToken: this.accessToken,
      conversationId: this.conversationId,
    });
    this.anchor.reset();
    this.setData({ emptyText: ANCHOR_EMPTY, transcript: ANCHOR_PROMPT, notice: '' });
    this.syncLabels();

    this.voice.oninterim = ({ text } = {}) => {
      if (this.exiting || this.paused || !this.active || !text) return;
      if (!this.anchor.isAnchored()) {
        this.setData({ transcript: ('听到：' + text + ' · ' + ANCHOR_PROMPT).slice(-MAX_TRANSCRIPT_CHARS) });
        return;
      }
      this.setData({ transcript: this.joinRound(this.userBuffer, text).slice(-MAX_TRANSCRIPT_CHARS) });
    };

    this.voice.onsegment = ({ text, speakerId, sentenceId } = {}) => {
      if (this.exiting || this.paused || !this.active || !text) return;
      const anchorResult = this.anchor.accept({ text, speakerId });
      if (!anchorResult.accepted) {
        this.setData({
          transcript: ('听到：' + text + ' · ' + ANCHOR_PROMPT).slice(-MAX_TRANSCRIPT_CHARS),
          emptyText: ANCHOR_EMPTY,
          notice: ANCHOR_RETRY_NOTICE,
        });
        this.syncLabels();
        return;
      }
      if (anchorResult.justAnchored) {
        this.setData({
          transcript: '已认出你，现在开始对话',
          emptyText: EMPTY_DEFAULT,
          notice: ANCHOR_SUCCESS_NOTICE,
        });
        this.syncLabels();
        return;
      }
      if (this.data.notice) this.setData({ notice: '' });
      const speaker = anchorResult.speaker;
      this.userBuffer = this.joinRound(this.userBuffer, text).slice(-MAX_TRANSCRIPT_CHARS);
      this.lastTurnText = text;
      this.lastSpeaker = speaker;
      this.lastSentenceId = sentenceId ? String(sentenceId) : '';
      const tag = speaker === 'me' ? '我：' : '';
      this.setData({ transcript: tag + this.userBuffer });
      this.sm.onTurn(text, Date.now(), speaker);
      this.syncLabels();
      this.queueAdvice({ text, speaker, transcriptSentenceId: this.lastSentenceId });
      this.recentTurns.push({ text, speaker: speaker === 'me' ? 'me' : 'them' });
      if (this.recentTurns.length > 20) this.recentTurns = this.recentTurns.slice(-20);
    };

    // ASR error handling:
    // - noSpeech / aborted: benign in continuous mode (host fires these
    //   during inter-utterance silence). Do NOT mark error — asr.js will
    //   auto-restart via onend. Logging only.
    // - Other errors (micUnsupported, network, recognitionFailed, etc.):
    //   mark asrError, abort recognizer, notify user. Chat session stays
    //   alive so the user can tap to restart ASR without losing LLM context.
    this.voice.onerror = (payload = {}) => {
      if (this.exiting || !this.active) return;
      console.error('[xq] asr error | key =', payload.key, '| speaker =', payload.speaker, '| detail =', payload.message);
      if (payload.key === 'auth_failed' || payload.key === 'unauthorized' || payload.key === 'conversation_invalid') {
        this.handleSessionExpired(payload.message || '登录已失效，请重新登录');
        return;
      }
      if (payload.key === 'noSpeech' || payload.key === 'aborted') return;
      this.asrError = true;
      if (this.voice) {
        try { this.voice.abort(); } catch (_) {}
      }
      const speakerLabel = '';
      this.showNotice('没听清：' + describeAsrError(payload) + speakerLabel + '。轻触镜腿重试。');
      this.syncLabels();
    };

    // ASR ended on its own — one session exhausted auto-restart attempts.
    this.voice.onend = () => {
      if (this.exiting || this.paused || !this.active) return;
      this.asrError = true;
      this.showNotice('聆听意外结束。轻触镜腿重试。');
      this.syncLabels();
    };

    this.voice.start();
  },

  stopSession() {
    this.epoch += 1;
    this.active = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.voice) {
      try { this.voice.abort(); } catch (_) {}
      this.voice = null;
    }
    if (this.chat) {
      try { this.chat.destroy(); } catch (_) {}
      this.chat = null;
    }
  },

  pause() {
    this.paused = true;
    this.epoch += 1;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.voice) {
      try { this.voice.abort(); } catch (_) {}
    }
    this.dropPendingRounds();
    this.setData({ paused: true, hint: HINT_PAUSED, emptyText: EMPTY_PAUSED, notice: '' });
    this.syncLabels();
  },

  resume() {
    // If ASR was error-stopped or voice was lost, just restart ASR (keep chat).
    if (!this.voice || this.asrError) {
      this.paused = false;
      this.asrError = false;
      this.userBuffer = '';
      if (this.sm) this.sm.resume(Date.now());
      this.anchor.reset();
      this.setData({
        paused: false,
        hint: HINT_ACTIVE,
        emptyText: ANCHOR_EMPTY,
        transcript: ANCHOR_PROMPT,
        notice: '',
      });
      this.syncLabels();
      this.startAsr();
      if (this.timer) clearInterval(this.timer);
      this.timer = setInterval(() => this.tick(), TICK_MS);
      return;
    }
    this.epoch += 1;
    this.paused = false;
    this.userBuffer = '';
    if (this.sm) this.sm.resume(Date.now());
    this.anchor.reset();
    this.setData({
      paused: false,
      hint: HINT_ACTIVE,
      emptyText: ANCHOR_EMPTY,
      transcript: ANCHOR_PROMPT,
      notice: '',
    });
    this.syncLabels();
    this.voice.start();
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), TICK_MS);
  },

  toggleTemple() {
    if (this.exiting) return;
    if (!this.loggedIn) {
      if (this.loginBusy) return;
      this.loginError = false;
      this.setData({ loginNotice: '', loginHint: LOGIN_HINT });
      this.startLoginAsr();
      return;
    }
    if (!this.active) {
      this.startSession();
      return;
    }
    if (this.paused || this.asrError) this.resume();
    else this.pause();
  },

  tick() {
    if (this.exiting || this.paused || !this.active) return;
    if (!this.anchor || !this.anchor.isAnchored()) return;
    const result = this.sm.tick(Date.now());
    if (result.changed && result.state === STATE.SILENCE) {
      this.syncLabels();
      this.queueAdvice({ silence: true });
    }
  },

  cycleMode(step) {
    if (!this.loggedIn) return;
    const next = nextMode(this.modeKey, step);
    if (next === this.modeKey) return;
    this.modeKey = next;
    writeMode(next);
    this.epoch += 1;
    this.dropPendingRounds();
    this.syncLabels();
    if (this.active && !this.paused && !this.asrError && this.anchor.isAnchored() && this.lastTurnText) {
      this.queueAdvice({
        text: this.lastTurnText,
        speaker: this.lastSpeaker || 'them',
        event: 'mode_change',
        transcriptSentenceId: this.lastSentenceId || '',
        note: '佩戴者刚切换到「' + getMode(next).label + '」模式：请按新风格重新给一句建议，不要重复之前的措辞。',
      });
    }
  },

  queueAdvice({ text = '', silence = false, note = '', speaker = 'them', event = '', transcriptSentenceId = '' } = {}) {
    if (this.exiting || this.paused || !this.active) return;
    const epoch = this.epoch;
    const adviceEvent = event || (silence ? 'silence' : 'turn');
    const state = this.sm.state;
    const mode = this.modeKey;
    const recentSource = this.recentTurns || [];
    const recentSnapshot = adviceEvent === 'mode_change' && recentSource.length > 0
      && recentSource[recentSource.length - 1].text === text
      ? recentSource.slice(0, -1)
      : recentSource;
    const recentTurns = recentSnapshot.slice(-12).map((turn) => ({
      speaker: turn.speaker === 'me' ? 'me' : 'them',
      text: String(turn.text || ''),
    }));
    this.askQueue = this.askQueue.then(async () => {
      if (this.exiting || this.paused || epoch !== this.epoch || !this.chat) return;
      const id = makeId('advice');
      this.pushRound(id);
      try {
        const advice = await this.chat.ask({
          requestId: id,
          conversationId: this.conversationId,
          mode,
          state,
          event: adviceEvent,
          text: silence ? '' : text,
          speaker: speaker === 'me' ? 'me' : 'them',
          note,
          recentTurns,
          transcriptSentenceId: transcriptSentenceId || undefined,
        });
        if (this.exiting || this.paused || epoch !== this.epoch) return;
        if (advice.skip) {
          this.dropRound(id);
          return;
        }
        this.updateRound(id, advice);
        if (this.data.notice) this.setData({ notice: '' });
      } catch (error) {
        if (this.exiting || this.paused || epoch !== this.epoch) return;
        if (error && (error.status === 401 || error.code === 'unauthorized' || error.code === 'session_ended' || error.code === 'session_not_found')) {
          this.handleSessionExpired(error.message || '登录已失效，请重新登录');
          return;
        }
        console.error('[xq] advice failed:', getErrorMessage(error));
        this.updateRound(id, { suggestion: '这句没接住，等下再说', fallback: '', action: '' });
        this.showNotice('建议失败：' + getErrorMessage(error));
      }
    });
    this.askQueue = this.askQueue.catch(() => {});
  },
  pushRound(id) {
    const rounds = (this.data.rounds || []).map((round) => ({ ...round, cls: 'round round-old' }));
    rounds.push({
      id,
      suggestion: '…',
      fallback: '',
      action: '',
      pending: true,
      cls: 'round round-new',
    });
    this.setData({ rounds: rounds.slice(-MAX_ROUNDS) });
  },

  updateRound(id, advice) {
    const rounds = (this.data.rounds || []).map((round) => (round.id === id
      ? {
        ...round,
        suggestion: advice.suggestion,
        fallback: advice.fallback || '',
        action: advice.action || '',
        pending: false,
      }
      : round));
    this.setData({ rounds });
  },

  dropRound(id) {
    const kept = (this.data.rounds || []).filter((round) => round.id !== id);
    this.setData({ rounds: this.reclassifyRounds(kept) });
  },

  dropPendingRounds() {
    const kept = (this.data.rounds || []).filter((round) => !round.pending);
    this.setData({ rounds: this.reclassifyRounds(kept) });
  },

  reclassifyRounds(list) {
    return list.map((round, index) => ({
      ...round,
      cls: index === list.length - 1 ? 'round round-new' : 'round round-old',
    }));
  },

  joinRound(buffer, text) {
    return buffer ? buffer + ROUND_GAP + text : text;
  },

  syncLabels() {
    const mode = getMode(this.modeKey);
    const meta = STATE_META[this.sm.state] || STATE_META[STATE.IDLE];
    let stateLabel = meta.label;
    let strategyLabel = meta.strategyLabel;
    let listenLabel = '正在听';
    if (this.paused) {
      stateLabel = '已暂停';
      strategyLabel = '—';
      listenLabel = '已暂停';
    } else if (!this.active) {
      stateLabel = '已停止';
      strategyLabel = '—';
      listenLabel = '已停止';
    } else if (this.asrError) {
      stateLabel = '聆听中断';
      strategyLabel = '—';
      listenLabel = '已暂停';
    } else if (!this.anchor || !this.anchor.isAnchored()) {
      stateLabel = '确认说话人';
      strategyLabel = '—';
      listenLabel = '确认中';
    }
    this.setData({
      modeKey: this.modeKey,
      modeLabel: mode.label,
      stateLabel,
      strategyLabel,
      listenLabel,
    });
  },

  showNotice(text) {
    this.setData({ notice: text });
  },

  onTempleTap() {
    const now = Date.now();
    if (now - (this.lastTempleAt || 0) < 350) return;
    this.lastTempleAt = now;
    this.toggleTemple();
  },

  onKeyDown(event) {
    if (!event) return;
    if (event.code === 'GlobalHook') {
      this.hookDownAt = Date.now();
      this.onTempleTap();
    }
  },

  onKeyUp(event) {
    if (!event) return;
    if (event.code === 'GlobalHook') {
      const downAt = this.hookDownAt;
      this.hookDownAt = null;
      if (downAt === null || downAt === undefined || Date.now() - downAt < 350) {
        this.onTempleTap();
      }
      return;
    }
    if (event.code === 'ArrowUp' || event.code === 'ArrowDown') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      this.cycleMode(event.code === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (event.code === 'Enter') {
      if (Date.now() - (this.loadedAt || 0) < 1000) return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      this.endConversation();
    }
  },

  endConversation() {
    this.endRemoteSession('user_exit');
    this.stopSession();
    wx.navigateBack({});
  },
};
</script>

<page>
  <view class="stage">
    <view ink:if="{{loggedIn}}" class="main-stage">
    <view class="topbar">
      <view class="brand-group">
        <text class="brand">相亲军师</text>
        <text class="listen-label">{{listenLabel}}</text>
      </view>
      <view class="chips">
        <text class="chip">{{modeLabel}}</text>
        <text class="chip">{{stateLabel}}</text>
        <text class="chip chip-accent">{{strategyLabel}}</text>
      </view>
    </view>

    <view class="feed">
      <view ink:for="{{rounds}}" ink:key="id" class="{{item.cls}}">
        <text class="advice">{{item.suggestion}}</text>
        <text ink:if="{{item.fallback}}" class="fallback">备选：{{item.fallback}}</text>
      </view>
      <view ink:if="{{rounds.length === 0}}" class="waiting">
        <text class="waiting-text">{{emptyText}}</text>
      </view>
    </view>

    <view class="notice" ink:if="{{notice}}">
      <text class="notice-text">{{notice}}</text>
    </view>

    <view class="divider"></view>

    <view class="transcript">
      <text class="transcript-text">{{transcript}}</text>
    </view>
    <view class="hint-line">
      <text class="hint-text">{{hint}}</text>
    </view>
    </view>

    <view ink:if="{{!loggedIn}}" class="login-stage">
      <text class="login-brand">相亲军师</text>
      <text class="login-title">{{loginTitle}}</text>
      <text class="login-message">{{loginMessage}}</text>
      <text class="login-transcript">{{loginTranscript}}</text>
      <view class="login-notice" ink:if="{{loginNotice}}">
        <text class="login-notice-text">{{loginNotice}}</text>
      </view>
      <text class="login-hint">{{loginHint}}</text>
    </view>
  </view>
</page>

<style>
.stage {
  width: 100%;
  height: 100%;
  box-sizing: border-box;
  padding: 12px 16px;
  display: flex;
  flex-direction: column;
  background-color: #000000;
}

.main-stage {
  flex: 1 1 auto;
  width: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.login-stage {
  flex: 1 1 auto;
  width: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 10px;
}

.login-brand {
  font-size: 13px;
  line-height: 18px;
  font-weight: 700;
  color: var(--xq-primary-72);
}

.login-title {
  font-size: 30px;
  line-height: 38px;
  font-weight: 700;
  color: var(--xq-primary);
}

.login-message {
  font-size: 13px;
  line-height: 20px;
  color: var(--xq-primary-72);
}

.login-transcript {
  font-size: 18px;
  line-height: 26px;
  color: var(--xq-primary);
}

.login-notice {
  padding: 4px 8px;
  border: 1px solid var(--xq-primary-48);
  border-radius: 2px;
  background-color: var(--xq-primary-06);
}

.login-notice-text {
  font-size: 12px;
  line-height: 18px;
  color: var(--xq-primary-72);
}

.login-hint {
  font-size: 10px;
  line-height: 14px;
  color: var(--xq-primary-48);
}

.topbar {
  display: flex;
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
}

.brand-group {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 8px;
}

.brand {
  font-size: 13px;
  font-weight: 700;
  color: var(--xq-primary);
}

.listen-label {
  font-size: 10px;
  color: var(--xq-primary-48);
}

.chips {
  display: flex;
  flex-direction: row;
  gap: 4px;
}

.chip {
  font-size: 12px;
  line-height: 18px;
  padding: 1px 6px;
  color: var(--xq-primary-72);
  border: 1px solid var(--xq-primary-24);
  border-radius: 4px;
}

.chip-accent {
  color: var(--xq-primary);
  border-color: var(--xq-primary-48);
}

.feed {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  gap: 8px;
  overflow: hidden;
  padding: 8px 0;
}

.round {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.advice {
  font-size: 20px;
  line-height: 28px;
  color: var(--xq-primary);
}

.round-old .advice {
  font-size: 14px;
  line-height: 20px;
  color: var(--xq-primary-48);
}

.fallback {
  font-size: 13px;
  line-height: 18px;
  color: var(--xq-primary-72);
}

.round-old .fallback {
  color: var(--xq-primary-24);
}

.waiting {
  padding-bottom: 8px;
}

.waiting-text {
  font-size: 15px;
  line-height: 22px;
  color: var(--xq-primary-48);
}

.notice {
  margin-bottom: 4px;
  padding: 3px 8px;
  border: 1px solid var(--xq-primary-48);
  border-radius: 2px;
  background-color: var(--xq-primary-06);
}

.notice-text {
  font-size: 12px;
  line-height: 18px;
  color: var(--xq-primary-72);
}

.divider {
  height: 1px;
  background-color: var(--xq-primary-24);
}

.transcript {
  min-height: 22px;
  padding-top: 6px;
  display: flex;
  flex-direction: row;
  justify-content: flex-end;
  overflow: hidden;
}

.transcript-text {
  flex-shrink: 0;
  font-size: 14px;
  line-height: 22px;
  white-space: nowrap;
  color: var(--xq-primary-72);
}

.hint-line {
  margin-top: 4px;
}

.hint-text {
  font-size: 10px;
  line-height: 14px;
  color: var(--xq-primary-48);
}
</style>
