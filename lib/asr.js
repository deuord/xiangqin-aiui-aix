// AIUI microphone capture → our Doubao ASR WebSocket service.
//
// We deliberately do NOT use SpeechRecognitionSession or iFlytek here.
// AIUI's getUserMedia (omnidirectional microphoneMode) gives us the glasses
// audio; this module converts it to 16 kHz s16le PCM and streams it to our service.
// omnidirectional = full-direction pickup. far-field was too directional and
// missed the wearer (2026-12-19 user report; official AIUI media-capture docs).
import { AIUI_APP_TOKEN, CAPTURE_MODE, getAsrWsUrl, refreshRuntimeConfig } from './config.js';

const TARGET_PCM_RATE = 16000;
const TAP_FFT_SIZE = 4096;
const LOWPASS_HZ = 7200;
const CONNECT_TIMEOUT_MS = 15000;

export const MICROPHONE_MODES = Object.freeze(['wearer', 'near-field', 'far-field', 'omnidirectional']);
const DEFAULT_CAPTURE_MODE = 'omnidirectional';

function recognizerError(key, detail) {
  return Object.assign(new Error(detail || key), { key });
}

function getMediaApi() {
  const mediaDevices = typeof navigator !== 'undefined' && navigator && navigator.mediaDevices;
  return {
    getUserMedia: mediaDevices && mediaDevices.getUserMedia
      ? mediaDevices.getUserMedia.bind(mediaDevices)
      : null,
    AudioContextCtor: typeof AudioContext !== 'undefined' ? AudioContext : null,
  };
}

export function buildAudioConstraintChain(captureMode) {
  const microphoneMode = MICROPHONE_MODES.includes(captureMode) ? captureMode : DEFAULT_CAPTURE_MODE;
  // Pass the mode as a plain string, matching the official AIUI real-time ASR
  // sample. Some host implementations only understand string microphoneMode;
  // the {exact} object form can fail before getUserMedia returns a stream.
  // Never degrade to a constraint without microphoneMode: that defaults to
  // wearer and would repeat the 14:53 bug. getSettings() below verifies that
  // the requested mode actually took effect.
  return [
    { captureSource: 'microphone', microphoneMode, echoCancellation: false },
    { captureSource: 'microphone', microphoneMode },
  ];
}

function readAudioTrackSettings(stream) {
  try {
    const tracks = stream && typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks() : [];
    const track = tracks && tracks[0];
    if (!track || typeof track.getSettings !== 'function') return null;
    const settings = track.getSettings() || {};
    return {
      captureSource: settings.captureSource,
      microphoneMode: settings.microphoneMode,
      echoCancellation: settings.echoCancellation,
    };
  } catch (_) {
    return null;
  }
}

async function openAudioStream(captureMode) {
  const { getUserMedia } = getMediaApi();
  if (!getUserMedia) throw recognizerError('recorderUnsupported', 'audio capture unavailable');
  const wanted = MICROPHONE_MODES.includes(captureMode) ? captureMode : DEFAULT_CAPTURE_MODE;
  for (const audio of buildAudioConstraintChain(wanted)) {
    let stream;
    try {
      stream = await getUserMedia({ audio });
    } catch (error) {
      if (!error || error.name !== 'OverconstrainedError') {
        throw recognizerError('micUnsupported', (error && (error.message || error.name)) || String(error));
      }
      console.warn('[xq] audio constraint rejected | mode =', wanted, '|', error.name);
      continue;
    }
    const actual = readAudioTrackSettings(stream);
    const actualMode = actual && actual.microphoneMode;
    console.log('[xq] audio stream opened | requested =', wanted, '| actual =', actualMode || 'unknown',
      '| settings =', JSON.stringify(actual), '| constraints =', JSON.stringify(audio));
    if (actualMode && actualMode !== wanted) {
      try { stream.getTracks().forEach((track) => track.stop()); } catch (_) {}
      throw recognizerError('micModeMismatch', '拾音模式未生效（实际 ' + actualMode + '），可能只听到一方');
    }
    return stream;
  }
  throw recognizerError('micModeUnsupported', '当前设备不支持所选拾音模式（' + wanted + '）；请确认系统已更新后重试');
}

function createMicPump({ captureMode, onChunk, onError } = {}) {
  let handle = null;

  async function start() {
    const stream = await openAudioStream(captureMode || CAPTURE_MODE);
    const { AudioContextCtor } = getMediaApi();
    if (!AudioContextCtor) throw recognizerError('recorderUnsupported', 'AudioContext unavailable');

    const context = new AudioContextCtor({ sampleRate: TARGET_PCM_RATE });
    const source = context.createMediaStreamSource(stream);
    const contextRate = context.sampleRate;
    const factor = contextRate > TARGET_PCM_RATE && contextRate % TARGET_PCM_RATE === 0
      ? contextRate / TARGET_PCM_RATE
      : 1;

    let tapInput = source;
    if (factor > 1) {
      const filter = context.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = LOWPASS_HZ;
      source.connect(filter);
      tapInput = filter;
    }
    const analyser = context.createAnalyser();
    analyser.fftSize = TAP_FFT_SIZE;
    tapInput.connect(analyser);
    await context.resume();

    const waveform = new Float32Array(analyser.fftSize);
    const outLength = analyser.fftSize / factor;
    const intervalMs = Math.max(40, Math.round((analyser.fftSize / contextRate) * 1000));
    const outputRate = contextRate / factor;
    let timer = setInterval(() => {
      try {
        analyser.getFloatTimeDomainData(waveform);
        const pcm = new Int16Array(outLength);
        for (let index = 0; index < outLength; index += 1) {
          const sample = Math.max(-1, Math.min(1, waveform[index * factor]));
          pcm[index] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
        }
        onChunk(pcm.buffer, outputRate);
      } catch (error) {
        if (timer) { clearInterval(timer); timer = null; }
        onError && onError(error);
      }
    }, intervalMs);

    handle = { stream, context, source, timer };
    console.log('[xq] mic pump started | ctx rate =', contextRate, '| output rate =', outputRate);
    return { outputRate };
  }

  function release() {
    if (!handle) return;
    if (handle.timer) { clearInterval(handle.timer); handle.timer = null; }
    try { handle.source.disconnect(); } catch (_) {}
    try { handle.stream.getTracks().forEach((track) => track.stop()); } catch (_) {}
    try {
      if (handle.context && handle.context.state !== 'closed') {
        Promise.resolve(handle.context.close()).catch(() => {});
      }
    } catch (_) {}
    handle = null;
  }

  return { start, release };
}

function normalizeWsUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (raw.indexOf('ws://') === 0 || raw.indexOf('wss://') === 0) return raw;
  return raw.replace(/^http/, 'ws');
}

// Two WS purposes share one endpoint:
// - login: shared app token, used only while saying verification code and password;
// - conversation: short-lived access token + server session id (no shared token).
export function buildStartPayload({
  purpose = 'login', token = '', accessToken = '', conversationId = '',
} = {}) {
  const base = { type: 'start', sampleRate: TARGET_PCM_RATE, channels: 1, bits: 16 };
  if (purpose === 'login') return { ...base, purpose: 'login', token };
  if (purpose === 'conversation') return { ...base, purpose: 'conversation', accessToken: accessToken || '', conversationId: conversationId || '' };
  throw recognizerError('startFailed', '未知的语音识别用途');
}

export function createRecognizer(options = {}) {
  const explicitStreamUrl = normalizeWsUrl(options.url || '');
  let streamUrl = explicitStreamUrl || normalizeWsUrl(getAsrWsUrl());
  const token = options.token || AIUI_APP_TOKEN || '';
  const purpose = options.purpose === 'login' || options.purpose === 'conversation'
    ? options.purpose
    : (options.accessToken ? 'conversation' : 'login');
  const accessToken = String(options.accessToken || '');
  const conversationId = String(options.conversationId || '');
  const captureMode = options.captureMode || CAPTURE_MODE || DEFAULT_CAPTURE_MODE;
  const api = { oninterim: null, onsegment: null, onerror: null, onend: null, onready: null };
  let generation = 0;
  let state = 'idle';
  let socket = null;
  let pump = null;
  let connectTimer = null;

  function clearConnectTimer() {
    if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
  }

  function teardown() {
    clearConnectTimer();
    const oldSocket = socket;
    socket = null;
    if (oldSocket) {
      try { oldSocket.onopen = null; oldSocket.onmessage = null; oldSocket.onerror = null; oldSocket.onclose = null; } catch (_) {}
      try { oldSocket.close(); } catch (_) {}
    }
    const oldPump = pump;
    pump = null;
    if (oldPump) { try { oldPump.release(); } catch (_) {} }
  }

  function fail(key, detail) {
    if (state === 'closed' || state === 'idle') return;
    state = 'closed';
    generation += 1;
    teardown();
    console.error('[xq] recognizer error | key =', key, '| detail =', detail || '');
    if (api.onerror) api.onerror({ key, message: detail || '' });
  }

  function end() {
    if (state === 'closed' || state === 'idle') return;
    state = 'closed';
    generation += 1;
    teardown();
    if (api.onend) api.onend();
  }

  function beginPump(myGeneration) {
    if (myGeneration !== generation || state !== 'listening' || pump) return;
    const localPump = createMicPump({
      captureMode,
      onChunk: (buffer) => {
        if (myGeneration !== generation || state !== 'listening') return;
        if (!socket || socket.readyState !== 1) return;
        try { socket.send(buffer); } catch (error) { fail('network', '语音识别发送失败'); }
      },
      onError: (error) => {
        if (myGeneration !== generation) return;
        fail('micUnsupported', (error && error.message) || '麦克风采集中断，请重试');
      },
    });
    pump = localPump;
    Promise.resolve().then(() => localPump.start()).then((info) => {
      if (myGeneration !== generation) { localPump.release(); return; }
      console.log('[xq] asr streaming | pcm rate =', info && info.outputRate);
    }).catch((error) => {
      if (myGeneration !== generation) return;
      if (pump === localPump) pump = null;
      localPump.release();
      fail((error && error.key) || 'micUnsupported', (error && error.message) || '麦克风不可用');
    });
  }

  function handleMessage(myGeneration, raw) {
    if (myGeneration !== generation || state === 'closed' || state === 'idle') return;
    let message = null;
    try { message = JSON.parse(typeof raw === 'string' ? raw : String(raw)); } catch (_) {}
    if (!message || typeof message !== 'object') return;
    const kind = message.type || message.kind;
    if (kind === 'connecting') return;
    if (kind === 'ready') {
      if (state !== 'connecting') return;
      clearConnectTimer();
      state = 'listening';
      console.log('[xq] asr ready | mode =', captureMode);
      if (api.onready) api.onready();
      beginPump(myGeneration);
      return;
    }
    if (kind === 'interim') {
      if (message.text && api.oninterim) {
        api.oninterim({
          text: message.text,
          speakerId: Number.isInteger(message.speakerId) ? message.speakerId : -1,
        });
      }
      return;
    }
    if (kind === 'final') {
      if (message.text && api.onsegment) {
        api.onsegment({
          text: message.text,
          speakerId: Number.isInteger(message.speakerId) ? message.speakerId : -1,
          sentenceId: message.sentenceId,
        });
      }
      return;
    }
    if (kind === 'ended') { end(); return; }
    if (kind === 'error') {
      fail(message.code || 'recognitionFailed', message.message || '语音识别服务返回错误');
    }
  }

  function startSocket(myGeneration) {
    if (myGeneration !== generation || state !== 'connecting') return;
    if (!streamUrl) { fail('startFailed', '未配置语音识别服务地址'); return; }
    let nextSocket;
    try {
      nextSocket = new WebSocket(streamUrl);
    } catch (error) {
      fail('network', '无法创建语音识别连接');
      return;
    }
    socket = nextSocket;
    try { nextSocket.binaryType = 'arraybuffer'; } catch (_) {}
    connectTimer = setTimeout(() => {
      if (myGeneration === generation && state === 'connecting') fail('startFailed', '语音识别启动超时');
    }, CONNECT_TIMEOUT_MS);
    nextSocket.onopen = () => {
      if (myGeneration !== generation) return;
      try {
        nextSocket.send(JSON.stringify(
          buildStartPayload({ purpose, token, accessToken, conversationId }),
        ));
      } catch (error) {
        fail('network', '语音识别握手发送失败');
      }
    };
    nextSocket.onmessage = (event) => handleMessage(myGeneration, event && event.data);
    nextSocket.onerror = () => {
      if (myGeneration !== generation) return;
      fail('network', '语音识别连接失败，请检查网络');
    };
    nextSocket.onclose = () => {
      if (myGeneration !== generation) return;
      if (state === 'closed' || state === 'idle') return;
      fail('network', '语音识别连接已断开');
    };
  }

  function start() {
    generation += 1;
    const myGeneration = generation;
    teardown();
    state = 'connecting';
    if (purpose === 'login' && !token) { fail('startFailed', '未配置语音识别服务地址或令牌'); return; }
    if (purpose === 'conversation' && (!accessToken || !conversationId)) {
      fail('startFailed', '缺少登录凭证，请先完成验证');
      return;
    }
    // Explicit options.url is used by unit tests. The real app omits url and
    // resolves the latest tunnel endpoint from the fixed runtime config JSON
    // on every start, so swapping a tunnel does not require reloading the AIX.
    if (explicitStreamUrl) { startSocket(myGeneration); return; }
    Promise.resolve(refreshRuntimeConfig()).then(() => {
      if (myGeneration !== generation || state !== 'connecting') return;
      streamUrl = normalizeWsUrl(getAsrWsUrl());
      startSocket(myGeneration);
    }).catch(() => {
      if (myGeneration !== generation || state !== 'connecting') return;
      streamUrl = normalizeWsUrl(getAsrWsUrl());
      startSocket(myGeneration);
    });
  }

  function abort() {
    generation += 1;
    state = 'idle';
    teardown();
  }

  api.start = start;
  api.abort = abort;
  api.stop = abort;
  return api;
}
