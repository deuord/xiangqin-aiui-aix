// Fill these values for your own deployment. The checked-in values are examples
// only — never commit real secrets.
//
// AGENT_BASE_URL is the fallback HTTP(S) base URL for the advice service.
// RUNTIME_CONFIG_URLS is optional: one or more public HTTPS URLs that return
// {"agentBaseUrl":"https://your-agent-service.example.com"}. It is refreshed
// before every ASR start so a temporary tunnel can change without rebuilding the AIX.
export const AGENT_BASE_URL = "https://your-agent-service.example.com";
export const RUNTIME_CONFIG_URLS = ["https://config.example.com/xiangqin-aiui.json"];
const RUNTIME_CONFIG_TIMEOUT_MS = 2000;
const RUNTIME_CONFIG_MIN_INTERVAL_MS = 5000;

let runtimeAgentBaseUrl = '';
let runtimeConfigFetchedAt = 0;
let runtimeConfigInflight = null;

function normalizeAgentBaseUrl(raw) {
  const value = String(raw == null ? '' : raw).trim().replace(/\/+$/, '');
  if (!value || value.length > 300 || !/^https?:\/\/[^\s]+$/i.test(value)) return '';
  return value;
}

// The build-time URL above is only a fallback when the config JSON is
// unreachable. Never throw: a stale fallback is still better than a dead screen.
export function getAgentBaseUrl() {
  return runtimeAgentBaseUrl || normalizeAgentBaseUrl(AGENT_BASE_URL);
}

export function getAsrWsUrl() {
  return getAgentBaseUrl().replace(/^http/, 'ws') + '/v1/asr';
}

export function refreshRuntimeConfig() {
  if (runtimeConfigInflight) return runtimeConfigInflight;
  if (runtimeConfigFetchedAt && Date.now() - runtimeConfigFetchedAt < RUNTIME_CONFIG_MIN_INTERVAL_MS) {
    return Promise.resolve(getAgentBaseUrl());
  }
  runtimeConfigInflight = (async () => {
    try {
      const fetchImpl = typeof fetch === 'function' ? fetch.bind(globalThis) : null;
      if (!fetchImpl) return getAgentBaseUrl();
      for (const url of RUNTIME_CONFIG_URLS) {
        let timer = null;
        try {
          const response = await Promise.race([
            fetchImpl(url, { method: 'GET', cache: 'no-store' }),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error('runtime config timeout')), RUNTIME_CONFIG_TIMEOUT_MS);
            }),
          ]);
          if (!response || !response.ok) continue;
          const data = typeof response.json === 'function' ? await response.json() : null;
          const resolved = normalizeAgentBaseUrl(data && data.agentBaseUrl);
          if (resolved) {
            runtimeAgentBaseUrl = resolved;
            runtimeConfigFetchedAt = Date.now();
            console.log('[xq] runtime config loaded | base =', resolved);
            return resolved;
          }
        } catch (_) {
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      return getAgentBaseUrl();
    } finally {
      runtimeConfigInflight = null;
    }
  })();
  return runtimeConfigInflight;
}
// Shared client token for the login ASR purpose. Must match AIUI_APP_TOKEN in
// the service's .env. The token is visible inside a distributed AIX, so treat
// it as a POC shared secret, rotate it, and add rate limiting before production.
export const AIUI_APP_TOKEN = "replace-with-your-aiui-app-token";
export const ASR_WS_URL = AGENT_BASE_URL.replace(/^http/, "ws") + "/v1/asr";
export const ADVICE_TIMEOUT_MS = 30000;
export const CAPTURE_MODE = "omnidirectional"; // 全向：同时收佩戴者与对方（官方 media-capture 文档）
export const CLIENT_VERSION = "aiui-1.8.0"; // 随请求上报，仅用于诊断
