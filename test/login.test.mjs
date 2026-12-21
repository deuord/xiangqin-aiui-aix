import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStartPayload, createRecognizer } from '../lib/asr.js';
import { createAuthClient, normalizeSpoken } from '../lib/auth.js';
import { createChat } from '../lib/chat.js';

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}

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

test('buildStartPayload 区分 login 与 conversation 两种握手', () => {
  assert.deepEqual(buildStartPayload({ purpose: 'login', token: 't' }), {
    type: 'start', sampleRate: 16000, channels: 1, bits: 16, purpose: 'login', token: 't',
  });
  assert.deepEqual(buildStartPayload({ purpose: 'conversation', accessToken: 'a', conversationId: 'c' }), {
    type: 'start', sampleRate: 16000, channels: 1, bits: 16, purpose: 'conversation', accessToken: 'a', conversationId: 'c',
  });
  assert.throws(() => buildStartPayload({ purpose: 'bogus' }), (error) => error.message.includes('语音识别用途'));
});

test('createRecognizer 对话用途带 accessToken 与 conversationId，不带共享 token', () => {
  const previous = globalThis.WebSocket;
  globalThis.WebSocket = FakeWebSocket;
  try {
    const rec = createRecognizer({
      url: 'https://agent.example/v1/asr',
      token: 'shared-must-not-be-sent',
      purpose: 'conversation',
      accessToken: 'access-1',
      conversationId: 'sess-1',
    });
    const errors = [];
    rec.onerror = (event) => { errors.push(event); };
    rec.start();
    const sock = FakeWebSocket.instances.at(-1);
    sock.onopen();
    const hello = JSON.parse(sock.sent[0]);
    assert.equal(hello.purpose, 'conversation');
    assert.equal(hello.accessToken, 'access-1');
    assert.equal(hello.conversationId, 'sess-1');
    assert.equal(Object.hasOwn(hello, 'token'), false);
    assert.equal(errors.length, 0);
    rec.abort();
  } finally {
    globalThis.WebSocket = previous;
  }
});

test('createRecognizer 对话用途缺登录凭证时直接报 startFailed', () => {
  const rec = createRecognizer({
    url: 'https://agent.example/v1/asr',
    purpose: 'conversation',
    accessToken: '',
    conversationId: '',
  });
  let seen = null;
  rec.onerror = (event) => { seen = event; };
  rec.start();
  assert.equal(seen.key, 'startFailed');
  assert.ok(seen.message.includes('登录凭证'));
});

test('normalizeSpoken 兼容中文数字、空格、标点与全角字符', () => {
  assert.equal(normalizeSpoken(' 一 二 三 四 '), '1234');
  assert.equal(normalizeSpoken('零〇两幺'), '0021');
  assert.equal(normalizeSpoken('A b-C！'), 'abc');
  assert.equal(normalizeSpoken('用户名：１２３４'), '1234');
  assert.equal(normalizeSpoken(''), '');
});

test('createAuthClient 走完用户名→密码→建会话→结束会话，并正确带 Bearer', async () => {
  const calls = [];
  const auth = createAuthClient({
    baseUrl: 'https://agent.example/',
    timeoutMs: 1000,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      const path = new URL(url).pathname;
      if (path === '/v1/auth/verify-username') return jsonResponse(200, { challengeToken: 'ch-1' });
      if (path === '/v1/auth/login') return jsonResponse(200, { accessToken: 'access-1', user: { id: 'u-1' } });
      if (path === '/v1/sessions') return jsonResponse(201, { id: 'sess-1', status: 'active' });
      if (path === '/v1/sessions/sess-1/end') return jsonResponse(200, { id: 'sess-1', status: 'ended' });
      throw new Error('unexpected path ' + path);
    },
  });

  const challenge = await auth.verifyUsername('一 二 三 四');
  assert.equal(challenge.challengeToken, 'ch-1');
  assert.equal(calls[0].url, 'https://agent.example/v1/auth/verify-username');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['bypass-tunnel-reminder'], '1');
  assert.equal(calls[0].init.headers.Authorization, undefined);
  assert.deepEqual(JSON.parse(calls[0].init.body), { username: '1234' });

  const login = await auth.login(challenge.challengeToken, 'Abc 123');
  assert.equal(login.accessToken, 'access-1');
  assert.deepEqual(JSON.parse(calls[1].init.body), { challengeToken: 'ch-1', password: 'abc123' });
  auth.setAccessToken(login.accessToken);

  const session = await auth.createSession({ mode: 'humor', clientVersion: 'aiui-1.7.0', device: 'RokidGlasses1' });
  assert.equal(session.id, 'sess-1');
  assert.equal(calls[2].url, 'https://agent.example/v1/sessions');
  assert.equal(calls[2].init.headers.Authorization, 'Bearer access-1');
  assert.deepEqual(JSON.parse(calls[2].init.body), {
    mode: 'humor', clientVersion: 'aiui-1.7.0', device: 'RokidGlasses1',
  });

  await auth.endSession('sess-1');
  assert.equal(calls[3].url, 'https://agent.example/v1/sessions/sess-1/end');
  assert.equal(calls[3].init.headers.Authorization, 'Bearer access-1');
  assert.deepEqual(JSON.parse(calls[3].init.body), { reason: 'user_exit' });
});

test('createAuthClient 保留服务端错误 code，无 access token 不发请求，chat 无 token 报 unauthorized', async () => {
  const failing = createAuthClient({
    baseUrl: 'https://agent.example',
    timeoutMs: 1000,
    fetchImpl: async () => jsonResponse(401, { error: { code: 'invalid_credentials', message: '用户名或密码不正确' } }),
  });
  await assert.rejects(failing.verifyUsername('1234'), (error) => (
    error.code === 'invalid_credentials' && error.status === 401 && error.message.includes('用户名或密码不正确')
  ));
  await assert.rejects(failing.verifyUsername('  '), (error) => error.code === 'empty_spoken_username');

  let fetched = 0;
  const noAuth = createAuthClient({
    baseUrl: 'https://agent.example', timeoutMs: 1000,
    fetchImpl: async () => { fetched += 1; return jsonResponse(200, {}); },
  });
  await assert.rejects(noAuth.createSession(), (error) => error.code === 'unauthorized' && error.status === 401);
  assert.equal(fetched, 0);

  const noTokenChat = createChat({ baseUrl: 'https://agent.example', timeoutMs: 1000 });
  await assert.rejects(noTokenChat.ask({}), (error) => error.code === 'unauthorized' && error.status === 401);
});
