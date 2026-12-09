/** 服务端上游请求工具：超时、重试、安全跳转、JSON 解析 */

import { checkLiveUrlAllowed, checkUpstreamAllowed, runWithSSRFProtection } from './ssrf';

export interface FetchOptions extends RequestInit {
  timeoutMs?: number;
  retries?: number;
  /**
   * 安全跳转（默认开启）：禁用 fetch 的自动跟随，改为手动逐跳跟随，
   * 每一跳重新执行 SSRF 校验——否则公网 URL 可 302 跳转到内网地址绕过预检。
   */
  safeRedirects?: boolean;
  /**
   * 直播场景放行内网地址（自建 IPTV）：仅在部署者设置 LIVE_ALLOW_PRIVATE=1 时生效。
   * 校验复用 checkLiveUrlAllowed，与直播流代理使用同一把尺子。
   */
  allowPrivate?: boolean;
  /** 每一跳都必须满足的主机白名单（未登录图片代理用） */
  allowedHost?: (host: string) => boolean;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECT_HOPS = 5;

export interface FetchResult {
  res: Response;
  /** 跟随重定向后的最终 URL（manual 模式下 res.url 不可靠，须自行跟踪）。
   *  解析 manifest 内的相对地址必须用它，否则分片路径会指向错误目录。 */
  finalUrl: string;
}

export interface SafeRedirectOptions {
  /**
   * 直播场景放行内网地址（自建 IPTV）：仅在部署者设置 LIVE_ALLOW_PRIVATE=1 时生效。
   * 校验复用 checkLiveUrlAllowed，与直播流代理使用同一把尺子。
   */
  allowPrivate?: boolean;
  /**
   * 仅对「响应头等待」限时（直播流专用）：对整个 body 限时会切断
   * HTTP-FLV 单一无限长连接，故拿到响应头后立即清除计时器，body 不再受限。
   * 超时触发即整链失败（内部 controller 已 abort，对齐直播路由原行为）。
   */
  headerTimeoutMs?: number;
  /** 每一跳（含首跳）都必须满足的主机白名单；未登录图片代理用它锁死跳转逃逸 */
  allowedHost?: (host: string) => boolean;
}

/** 带上限读取响应体：超过上限立即取消流，避免把 GB 级响应读进内存 */
export async function readBodyBytesCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* ignore */ }
        throw new Error('上游响应体超过大小上限');
      }
      parts.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

export async function readBodyTextCapped(res: Response, maxBytes: number): Promise<string> {
  return new TextDecoder().decode(await readBodyBytesCapped(res, maxBytes));
}

/** 归一化连接层 SSRF 拦截错误为用户友好提示 */
function normalizeSSRFError(err: unknown): never {
  if (
    err &&
    typeof err === 'object' &&
    'cause' in err &&
    err.cause &&
    typeof err.cause === 'object' &&
    'code' in err.cause &&
    (err.cause as { code?: string }).code === 'ERR_SSRF_BLOCKED'
  ) {
    const cause = err.cause as { message?: string };
    throw new Error(`连接目标被拒绝: ${cause.message || '目标地址被拒绝'}`);
  }
  throw err;
}

/**
 * 手动逐跳跟随重定向，每一跳重新执行 SSRF 校验。
 * 不能用 redirect:'follow'——预检之后 fetch 自动跟随的 3xx 可把请求
 * 带进内网/元数据地址，绕过对首跳的校验。
 */
export async function fetchWithSafeRedirects(
  url: string,
  init: Omit<RequestInit, 'redirect'> = {},
  options: SafeRedirectOptions = {}
): Promise<FetchResult> {
  const { allowPrivate = false, headerTimeoutMs, allowedHost } = options;
  return runWithSSRFProtection({ allowPrivate }, async () => {
    let current = url;
    // headerTimeout 超时即 abort 内部 controller；外部 signal（调用方死线/客户端断开）链入同一 controller
    const controller = new AbortController();
    const onAbort = () => controller.abort(init.signal?.reason);
    if (init.signal) {
      if (init.signal.aborted) controller.abort(init.signal.reason);
      else init.signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
        if (allowedHost) {
          let host = '';
          try { host = new URL(current).hostname; } catch { /* 非法 URL 交给下面的校验 */ }
          if (!allowedHost(host)) throw new Error('跳转目标不在允许范围内');
        }
        const verdict = allowPrivate
          ? await checkLiveUrlAllowed(current)
          : await checkUpstreamAllowed(current);
        if (!verdict.ok) {
          throw new Error(`跳转目标被拒绝: ${verdict.reason}`);
        }
        const timer = headerTimeoutMs ? setTimeout(() => controller.abort(), headerTimeoutMs) : null;
        let res: Response;
        try {
          res = await fetch(current, { ...init, signal: controller.signal, redirect: 'manual' });
        } catch (err: unknown) {
          normalizeSSRFError(err);
        } finally {
          if (timer) clearTimeout(timer);
        }
        if (!REDIRECT_STATUSES.has(res.status)) return { res, finalUrl: current };
        const location = res.headers.get('location');
        if (!location) return { res, finalUrl: current };
        // 丢弃 3xx 的响应体，否则 socket 无法归还连接池（长连接代理会累积泄漏）
        try { await res.body?.cancel(); } catch { /* ignore */ }
        current = new URL(location, current).href;
      }
      throw new Error('重定向次数过多');
    } finally {
      init.signal?.removeEventListener('abort', onAbort);
    }
  });
}

export async function fetchUpstream(url: string, options: FetchOptions = {}): Promise<Response> {
  return (await fetchUpstreamWithMeta(url, options)).res;
}

/** 同 fetchUpstream，额外返回重定向后的最终 URL */
export async function fetchUpstreamWithMeta(url: string, options: FetchOptions = {}): Promise<FetchResult> {
  const { timeoutMs = 8000, retries = 0, safeRedirects = true, allowPrivate = false, allowedHost, ...init } = options;
  // 外部 signal（调用方的总死线中断）与单次超时合并：任一触发即中断请求
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = init.signal
    ? AbortSignal.any([init.signal, timeoutSignal])
    : timeoutSignal;
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      if (!safeRedirects) {
        try {
          const res = await runWithSSRFProtection({ allowPrivate }, () =>
            fetch(url, {
              ...init,
              signal,
              redirect: init.redirect ?? 'follow',
            })
          );
          return { res, finalUrl: res.url || url };
        } catch (err: unknown) {
          normalizeSSRFError(err);
        }
      }
      // 手动逐跳跟随，每一跳重新过 SSRF 校验
      return await fetchWithSafeRedirects(url, { ...init, signal }, { allowPrivate, allowedHost });
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('上游请求失败');
}

export async function fetchUpstreamJson<T = unknown>(url: string, options: FetchOptions = {}): Promise<T> {
  const res = await fetchUpstream(url, options);
  if (!res.ok) throw new Error(`上游请求失败: ${res.status}`);
  const data = (await res.json()) as T;
  return data;
}

/** 内存 TTL 缓存（豆瓣推荐等热点数据） */
const cache = new Map<string, { value: unknown; expiresAt: number }>();

export function getCache<T>(key: string): T | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return undefined;
  }
  return entry.value as T;
}

export function setCache(key: string, value: unknown, ttlMs: number): void {
  if (cache.size > 500) {
    // 只淘汰最旧的，绝不整体 clear：一次批量搜索不应把豆瓣/详情缓存全部打空
    const now = Date.now();
    for (const [k, v] of cache) {
      if (now > v.expiresAt) cache.delete(k);
    }
    let overflow = cache.size - 500;
    for (const k of cache.keys()) {
      if (overflow-- <= 0) break;
      cache.delete(k);
    }
  }
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
}
