import test from 'node:test';
import assert from 'node:assert/strict';
import { createRecognizer } from '../lib/asr.js';
import { RUNTIME_CONFIG_URLS } from '../lib/config.js';

class FakeWebSocket {
  static instances = [];
  constructor(url) {
    this.url = url; this.sent = []; this.closed = false; this.readyState = 0;
    this.onopen = null; this.onmessage = null; this.onerror = null; this.onclose = null;
    FakeWebSocket.instances.push(this);
  }
  send(data) { this.sent.push(data); }
  close() { this.closed = true; this.readyState = 3; }
}

test('createRecognizer 不传 url 时先拉固定运行时配置，再连接最新 WS', async () => {
  const previousFetch = globalThis.fetch;
  const previousWebSocket = globalThis.WebSocket;
  const fetched = [];
  globalThis.fetch = async (url) => {
    fetched.push(String(url));
    return { ok: true, status: 200, json: async () => ({ agentBaseUrl: 'https://dynamic-tunnel.example/' }) };
  };
  globalThis.WebSocket = FakeWebSocket;
  try {
    const rec = createRecognizer({ token: 't' });
    rec.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(fetched[0], RUNTIME_CONFIG_URLS[0]);
    assert.equal(FakeWebSocket.instances.at(-1).url, 'wss://dynamic-tunnel.example/v1/asr');
    assert.equal(rec.errors, undefined);
    rec.abort();
  } finally {
    globalThis.fetch = previousFetch;
    globalThis.WebSocket = previousWebSocket;
  }
});
