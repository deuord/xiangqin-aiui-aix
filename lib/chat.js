// Client for our own advice agent service (/v1/advice).
// The AIUI app no longer calls its built-in LanguageModel.
import { ADVICE_TIMEOUT_MS, getAgentBaseUrl } from './config.js';

export function getErrorMessage(error) {
  if (!error) return 'unknown error';
  if (typeof error === 'string') return error;
  if (error.message) return error.message;
  if (error.errMsg) return error.errMsg;
  return String(error);
}

function makeClientError(message, code, status) {
  const error = new Error(message);
  if (code) error.code = code;
  if (status) error.status = status;
  return error;
}

function safeJson(text) {
  try { return JSON.parse(text); } catch (_) { return null; }
}

export function createChat(options = {}) {
  const fixedBaseUrl = String(options.baseUrl || '').replace(/\/+$/, '');
  // The advice API uses the access token issued after the spoken login.
  // Never fall back to the shared client token: /v1/advice rejects it.
  const token = options.token || '';
  const timeoutMs = Number(options.timeoutMs || ADVICE_TIMEOUT_MS || 20000);
  const fetchImpl = options.fetchImpl || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
  let destroyed = false;

  async function request(path, init) {
    if (destroyed) throw new Error('建议服务会话已关闭');
    if (!fetchImpl) throw new Error('当前环境不支持网络请求');
    const baseUrl = fixedBaseUrl || getAgentBaseUrl();
    if (!baseUrl) throw new Error('未配置建议服务地址');
    let timer = null;
    let timeoutError = null;
    try {
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timeoutError = new Error('建议请求超时，请重试');
          reject(timeoutError);
        }, timeoutMs);
      });
      return await Promise.race([fetchImpl(baseUrl + path, init), timeoutPromise]);
    } catch (error) {
      if (error === timeoutError) throw error;
      throw makeClientError('建议服务连接失败：' + getErrorMessage(error), 'network');
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function readResponse(response) {
    let text = '';
    try { text = await response.text(); } catch (_) {}
    const data = safeJson(text);
    if (!response.ok) {
      const info = data && data.error ? data.error : {};
      throw makeClientError(info.message || ('建议服务请求失败（HTTP ' + response.status + '）'), info.code || 'http_error', response.status);
    }
    if (!data || typeof data !== 'object') throw new Error('建议服务返回的数据格式不正确');
    return data;
  }

  async function start() {
    if (destroyed) throw new Error('建议服务会话已关闭');
    const response = await request('/health', { method: 'GET', headers: { 'bypass-tunnel-reminder': '1' } });
    const data = await readResponse(response);
    if (!data.ok) throw new Error('建议服务未就绪');
    return true;
  }

  async function ask(body) {
  if (!token) throw makeClientError('登录已失效，请重新登录', 'unauthorized', 401);
    const response = await request('/v1/advice', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + token,
        'bypass-tunnel-reminder': '1',
      },
      body: JSON.stringify(body || {}),
    });
    const data = await readResponse(response);
    if (data.skip !== true && (typeof data.suggestion !== 'string' || !data.suggestion.trim())) {
      throw new Error('建议服务没有返回可用的建议');
    }
    return {
      skip: data.skip === true,
      suggestion: typeof data.suggestion === 'string' ? data.suggestion : '',
      fallback: typeof data.fallback === 'string' ? data.fallback : '',
      action: typeof data.action === 'string' ? data.action : '',
    };
  }

  function destroy() { destroyed = true; }
  return { start, ask, destroy, isDestroyed: () => destroyed };
}
