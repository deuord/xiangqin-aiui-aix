import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DEFAULT_MODE, MODE_ORDER, getMode, nextMode } from '../lib/prompts.js';
import { MICROPHONE_MODES, buildAudioConstraintChain, buildStartPayload, createRecognizer } from '../lib/asr.js';
import { CAPTURE_MODE, RUNTIME_CONFIG_URLS, getAgentBaseUrl, getAsrWsUrl, refreshRuntimeConfig } from '../lib/config.js';
import { createChat, getErrorMessage } from '../lib/chat.js';
import { createAuthClient, normalizeSpoken } from '../lib/auth.js';

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}

test('三种模式保留，默认心动，顺序循环', () => {
  assert.equal(DEFAULT_MODE, 'heart');
  assert.deepEqual(MODE_ORDER, ['business', 'humor', 'heart']);
  assert.equal(nextMode('business', 1), 'humor');
  assert.equal(nextMode('humor', 1), 'heart');
  assert.equal(nextMode('heart', 1), 'business');
  assert.equal(nextMode('business', -1), 'heart');
  assert.equal(getMode('nope').key, 'heart');
  assert.equal(new Set(MODE_ORDER.map((key) => getMode(key).instruction)).size, 3);
});

test('拾音约束用官方字符串写法，不回退到 wearer', () => {
  assert.equal(CAPTURE_MODE, 'omnidirectional');
  assert.deepEqual(MICROPHONE_MODES, ['wearer', 'near-field', 'far-field', 'omnidirectional']);
  const chain = buildAudioConstraintChain('omnidirectional');
  assert.equal(chain.length, 2);
  assert.deepEqual(chain[0], {
    captureSource: 'microphone',
    microphoneMode: 'omnidirectional',
    echoCancellation: false,
  });
  assert.deepEqual(chain[1], {
    captureSource: 'microphone',
    microphoneMode: 'omnidirectional',
  });
  assert.equal(chain.some((audio) => audio === true || !audio.microphoneMode), false);
  assert.equal(buildAudioConstraintChain('bogus')[0].microphoneMode, 'omnidirectional');
});

test('createChat.start 调我们自己的 /health', async () => {
  const calls = [];
  const chat = createChat({
    baseUrl: 'https://agent.example',
    token: 'test-token',
    timeoutMs: 500,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return jsonResponse(200, { ok: true, service: 'xiangqin-aiui-agent' });
    },
  });
  assert.equal(await chat.start(), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://agent.example/health');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.headers['bypass-tunnel-reminder'], '1');
});

test('createChat.ask 发结构化建议请求并返回解析结果', async () => {
  let seenUrl = '';
  let seenInit = null;
  const payload = {
    requestId: 'req-1',
    conversationId: 'conv-1',
    mode: 'humor',
    state: 'FLOWING',
    event: 'turn',
    text: '我平时喜欢爬山',
    speaker: 'them',
    note: '',
    recentTurns: [{ speaker: 'them', text: '我平时喜欢爬山' }],
  };
  const chat = createChat({
    baseUrl: 'https://agent.example/',
    token: 'test-token',
    timeoutMs: 500,
    fetchImpl: async (url, init) => {
      seenUrl = url;
      seenInit = init;
      return jsonResponse(200, { requestId: 'req-1', skip: false, suggestion: '我也爱爬山', fallback: '你常去吗', action: 'share' });
    },
  });
  const advice = await chat.ask(payload);
  assert.equal(seenUrl, 'https://agent.example/v1/advice');
  assert.equal(seenInit.method, 'POST');
  assert.equal(seenInit.headers.Authorization, 'Bearer test-token');
  assert.match(seenInit.headers['Content-Type'], /json/);
  assert.deepEqual(JSON.parse(seenInit.body), payload);
  assert.deepEqual(advice, { skip: false, suggestion: '我也爱爬山', fallback: '你常去吗', action: 'share' });
});

test('createChat 接受 skip，并把 HTTP 错误转成带 code 的 Error', async () => {
  const skipChat = createChat({
    baseUrl: 'https://agent.example', token: 't', timeoutMs: 500,
    fetchImpl: async () => jsonResponse(200, { skip: true, suggestion: '', fallback: '', action: '' }),
  });
  assert.equal((await skipChat.ask({})).skip, true);

  const errorChat = createChat({
    baseUrl: 'https://agent.example', token: 't', timeoutMs: 500,
    fetchImpl: async () => jsonResponse(502, { error: { code: 'llm_error', message: '模型暂时不可用' } }),
  });
  await assert.rejects(errorChat.ask({}), (error) => error.code === 'llm_error' && /模型暂时不可用/.test(error.message));
});

test('createChat 请求超时与 destroy 后拒绝调用', async () => {
  const hanging = createChat({
    baseUrl: 'https://agent.example', token: 't', timeoutMs: 20,
    fetchImpl: () => new Promise(() => {}),
  });
  await assert.rejects(hanging.ask({}), /超时/);

  const chat = createChat({ baseUrl: 'https://agent.example', token: 't', timeoutMs: 100 });
  chat.destroy();
  await assert.rejects(chat.start(), /已关闭/);
  assert.equal(chat.isDestroyed(), true);
  assert.equal(getErrorMessage({ message: 'x' }), 'x');
});

class FakeWebSocket {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.closed = false;
    this.readyState = 0;
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    FakeWebSocket.instances.push(this);
  }
  send(data) { this.sent.push(data); }
  close() { this.closed = true; this.readyState = 3; }
}

test('createRecognizer 只用自建 WS：start JSON、ready/interim/final/ended', async () => {
  const previous = globalThis.WebSocket;
  globalThis.WebSocket = FakeWebSocket;
  try {
    const rec = createRecognizer({ url: 'https://agent.example/v1/asr', token: 'test-token' });
    const events = { ready: 0, interim: [], final: [], end: 0, errors: [] };
    rec.onready = () => { events.ready += 1; };
    rec.oninterim = (v) => { events.interim.push(v); };
    rec.onsegment = (v) => { events.final.push(v); };
    rec.onend = () => { events.end += 1; };
    rec.onerror = (e) => { events.errors.push(e); };
    rec.start();
    const sock = FakeWebSocket.instances.at(-1);
    assert.equal(sock.url, 'wss://agent.example/v1/asr');
    sock.onopen();
    assert.deepEqual(JSON.parse(sock.sent[0]), {
      type: 'start', purpose: 'login', token: 'test-token', sampleRate: 16000, channels: 1, bits: 16,
    });
    sock.onmessage({ data: JSON.stringify({ type: 'connecting' }) });
    sock.onmessage({ data: JSON.stringify({ type: 'ready' }) });
    sock.onmessage({ data: JSON.stringify({ type: 'interim', text: '你好', speakerId: 1 }) });
    sock.onmessage({ data: JSON.stringify({ type: 'final', text: '你好呀', speakerId: 3, sentenceId: 7 }) });
    sock.onmessage({ data: JSON.stringify({ type: 'ended' }) });
    assert.equal(events.ready, 1);
    assert.deepEqual(events.interim, [{ text: '你好', speakerId: 1 }]);
    assert.deepEqual(events.final, [{ text: '你好呀', speakerId: 3, sentenceId: 7 }]);
    assert.equal(events.end, 1);
    assert.equal(events.errors.length, 0);
    assert.equal(sock.closed, true);
    await Promise.resolve();
  } finally {
    globalThis.WebSocket = previous;
  }
});

test('createRecognizer 把服务端 error 交给 onerror，并关闭旧 socket', async () => {
  const previous = globalThis.WebSocket;
  globalThis.WebSocket = FakeWebSocket;
  try {
    const rec = createRecognizer({ url: 'https://agent.example', token: 'bad-token' });
    let reason = null;
    rec.onerror = (e) => { reason = e; };
    rec.start();
    const sock = FakeWebSocket.instances.at(-1);
    sock.onopen();
    sock.onmessage({ data: JSON.stringify({ type: 'error', code: 'auth_failed', message: 'AIUI 客户端令牌无效' }) });
    assert.deepEqual(reason, { key: 'auth_failed', message: 'AIUI 客户端令牌无效' });
    assert.equal(sock.closed, true);
  } finally {
    globalThis.WebSocket = previous;
  }
});

test('页面不再使用讯飞或 LanguageModel，豆包与建议走自建服务', () => {
  const page = fs.readFileSync(new URL('../pages/realtime/index.ink', import.meta.url), 'utf8');
  assert.match(page, /createRecognizer\(\{\s*token: AIUI_APP_TOKEN/);
  assert.match(page, /createRecognizer\(\{\s*captureMode: CAPTURE_MODE/);
  assert.doesNotMatch(page, /ASR_WS_URL/);
  assert.match(page, /chat\.ask\(\{/);
  assert.match(page, /createAuthClient\(/);
  assert.match(page, /purpose: 'login'/);
  assert.match(page, /purpose: 'conversation'/);
  assert.match(page, /createSpeakerAnchor\(/);
  assert.match(page, /this\.anchor\.accept\(\{ text, speakerId \}\)/);
  assert.match(page, /const LOGIN_CAPTURE_MODE = 'wearer'/);
  assert.match(page, /captureMode: LOGIN_CAPTURE_MODE/);
  assert.match(page, /accessToken: this\.accessToken/);
  assert.match(page, /conversationId: this\.conversationId/);
  assert.doesNotMatch(page, /SpeechRecognitionSession|LanguageModel/);
  assert.doesNotMatch(page, /iflyaisol\.com/);
  const asr = fs.readFileSync(new URL('../lib/asr.js', import.meta.url), 'utf8');
  const asrCode = asr.replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(asrCode, /iflyaisol\.com|SpeechRecognitionSession/);
  assert.match(asr, /new WebSocket\(streamUrl\)/);
  assert.match(asr, /refreshRuntimeConfig\(\)/);
});

test('运行时配置：从固定 JSON 刷新最新服务地址，ASR WS URL 同步派生', async () => {
  assert.ok(RUNTIME_CONFIG_URLS.length > 0);
  assert.match(RUNTIME_CONFIG_URLS[0], /^https:\/\//);
  const previousFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    return { ok: true, status: 200, json: async () => ({ agentBaseUrl: 'https://new-tunnel.example/' }) };
  };
  try {
    const resolved = await refreshRuntimeConfig();
    assert.equal(resolved, 'https://new-tunnel.example');
    assert.equal(getAgentBaseUrl(), 'https://new-tunnel.example');
    assert.equal(getAsrWsUrl(), 'wss://new-tunnel.example/v1/asr');
    assert.equal(seen[0], RUNTIME_CONFIG_URLS[0]);
  } finally {
    globalThis.fetch = previousFetch;
  }
});
