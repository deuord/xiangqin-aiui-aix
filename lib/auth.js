// Login client for our own Xiangqin AIUI agent service.
// Flow: say username -> say password -> receive access token -> create a server session.
import { ADVICE_TIMEOUT_MS, getAgentBaseUrl } from './config.js';

const SPOKEN_DIGITS = {
  '零': '0', '〇': '0', '一': '1', '幺': '1', '二': '2', '两': '2',
  '三': '3', '四': '4', '五': '5', '六': '6', '七': '7', '八': '8', '九': '9',
};

function messageOf(error) {
  if (!error) return 'unknown error';
  if (typeof error === 'string') return error;
  return error.message || error.errMsg || String(error);
}

// Voice transcripts may contain spaces, punctuation or Chinese digit words.
// Keep ASCII letters/digits only; the service does the final folding too.
export function normalizeSpoken(raw) {
  let text = String(raw == null ? '' : raw);
  try { text = text.normalize('NFKC'); } catch (_) {}
  text = text.toLowerCase();
  let out = '';
  for (const ch of text) out += Object.prototype.hasOwnProperty.call(SPOKEN_DIGITS, ch) ? SPOKEN_DIGITS[ch] : ch;
  return out.replace(/[^a-z0-9]/g, '');
}

function clientError(message, code, status) {
  const error = new Error(message);
  if (code) error.code = code;
  if (status) error.status = status;
  return error;
}

function safeJson(text) {
  try { return JSON.parse(text); } catch (_) { return null; }
}

export function createAuthClient(options = {}) {
  // Tests (and embedders) may pin a baseUrl; normally read the latest runtime
  // config value at request time so a replaced tunnel needs no AIX reload.
  const fixedBaseUrl = String(options.baseUrl || '').replace(/\/+$/, '');
  const timeoutMs = Number(options.timeoutMs || ADVICE_TIMEOUT_MS || 20000);
  const fetchImpl = options.fetchImpl || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
  let accessToken = String(options.accessToken || '');

  function setAccessToken(value) { accessToken = String(value || ''); }

  async function request(path, { method = 'GET', body, needsAuth = false } = {}) {
    if (!fetchImpl) throw clientError('当前环境不支持网络请求', 'network');
    const baseUrl = fixedBaseUrl || getAgentBaseUrl();
    if (!baseUrl) throw clientError('未配置服务地址', 'config');
    if (needsAuth && !accessToken) throw clientError('登录已失效，请重新登录', 'unauthorized', 401);
    const headers = { 'bypass-tunnel-reminder': '1' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (needsAuth) headers.Authorization = 'Bearer ' + accessToken;
    const init = { method, headers };
    if (body !== undefined) init.body = JSON.stringify(body);
    let timer = null;
    let timedOut = false;
    try {
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(clientError('登录请求超时，请重试', 'timeout'));
        }, timeoutMs);
      });
      const response = await Promise.race([fetchImpl(baseUrl + path, init), timeoutPromise]);
      let text = '';
      try { text = await response.text(); } catch (_) {}
      const data = safeJson(text);
      if (!response.ok) {
        const info = data && data.error ? data.error : {};
        throw clientError(info.message || ('登录请求失败（HTTP ' + response.status + '）'), info.code || 'http_error', response.status);
      }
      if (!data || typeof data !== 'object') throw clientError('服务返回的数据格式不正确', 'bad_response');
      return data;
    } catch (error) {
      if (timedOut || (error && error.code)) throw error;
      throw clientError('服务连接失败：' + messageOf(error), 'network');
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function verifyUsername(username) {
    const value = normalizeSpoken(username);
    if (!value) throw clientError('没听清用户名，请再说一遍', 'empty_spoken_username');
    const data = await request('/v1/auth/verify-username', { method: 'POST', body: { username: value } });
    if (!data.challengeToken) throw clientError('登录服务返回的数据不完整', 'bad_response');
    return data;
  }

  async function login(challengeToken, password) {
    const value = normalizeSpoken(password);
    if (!value) throw clientError('没听清密码，请再说一遍', 'empty_spoken_password');
    const data = await request('/v1/auth/login', {
      method: 'POST',
      body: { challengeToken: String(challengeToken || ''), password: value },
    });
    if (!data.accessToken) throw clientError('登录服务返回的数据不完整', 'bad_response');
    return data;
  }

  async function createSession(input = {}) {
    const body = { mode: input.mode || 'heart' };
    if (input.clientVersion !== undefined) body.clientVersion = input.clientVersion;
    if (input.device !== undefined) body.device = input.device;
    const data = await request('/v1/sessions', { method: 'POST', body, needsAuth: true });
    if (!data.id) throw clientError('创建对话失败：服务返回的数据不完整', 'bad_response');
    return data;
  }

  async function endSession(sessionId, reason = 'user_exit') {
    if (!sessionId) throw clientError('缺少对话编号', 'bad_request');
    return request('/v1/sessions/' + encodeURIComponent(sessionId) + '/end', {
      method: 'POST', body: { reason: reason || 'user_exit' }, needsAuth: true,
    });
  }

  async function me() { return request('/v1/auth/me', { needsAuth: true }); }
  async function logout() { return request('/v1/auth/logout', { method: 'POST', body: {}, needsAuth: true }); }

  return { setAccessToken, verifyUsername, verifyCode: verifyUsername, login, createSession, endSession, me, logout };
}
