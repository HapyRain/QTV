'use client';

import type { SearchResponse, SearchStreamEvent, SourceSearchOutcome, VideoDetail, DoubanResponse, BangumiCalendarResponse, AuthStatusResponse, SourceConfig, SearchResultItem, LivePlaylistResponse, LiveEpgResponse, SourceListPayload, QualityProbeItem, QualityProbeResult } from './types';
import { isDesktopShell } from './desktop';

/**
 * 客户端 API 封装。401 时触发全局事件打开登录框，
 * 替代旧版在每个函数里手工检查 isPasswordVerified 的散弹式写法。
 */

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

const UNAUTHORIZED_EVENT = 'libretv:unauthorized';

/** 单条测活结果（/api/live/probe，JSON 与 NDJSON 流共用同一结构） */
export interface LiveProbeResult {
  url: string;
  ok: boolean;
  status?: number;
  /** 分片级探测：仅统计分片往返耗时 */
  ms?: number;
  /** segment=分片级（最可信）/ manifest=仅列表可达 / head=直链单级 */
  level?: 'segment' | 'manifest' | 'head';
  error?: string;
  /** master playlist 的 CODECS，用于前端提示 H.265 等不可解码情况 */
  codec?: string;
  /** 因超时失败：源可能只是慢，前端以琥珀色区分于真正的不可达 */
  timedOut?: boolean;
  /** 分片吞吐估算（kbps）：低于阈值的源前端标记为「源限速」 */
  kbps?: number;
}

/** /api/status 的 React Query key：Providers 与 AuthProvider 共用，避免同一页面重复请求 */
export const STATUS_QUERY_KEY = ['app-status'] as const;

export function onUnauthorized(handler: (event: CustomEvent) => void): () => void {
  const wrapped = (e: Event) => handler(e as CustomEvent);
  window.addEventListener(UNAUTHORIZED_EVENT, wrapped);
  return () => window.removeEventListener(UNAUTHORIZED_EVENT, wrapped);
}

/** 401/503 统一处理：分发全局事件打开登录框并抛 ApiError（普通与流式请求共用） */
function throwForAuthStatus(res: Response): void {
  if (res.status === 401) {
    window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
    throw new ApiError('需要登录', 401);
  }
  if (res.status === 503) {
    window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT, { detail: 'setup' }));
    throw new ApiError('服务器未配置密码', 503);
  }
}

/** NDJSON 流读取：按行解析 JSON 并回调，坏行跳过不影响其余结果 */
async function consumeNdjson<T>(res: Response, onEvent: (event: T) => void): Promise<void> {
  if (!res.body) throw new ApiError(`请求失败 (${res.status})`, res.status);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const consume = (line: string) => {
    const text = line.trim();
    if (!text) return;
    try {
      onEvent(JSON.parse(text) as T);
    } catch {
      // 坏行跳过，不影响其余结果
    }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        consume(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
      }
    }
    buffer += decoder.decode();
    consume(buffer);
  } finally {
    // 提前退出（abort / 抛错 / 看门狗）时必须释放流，否则连接与锁一直挂着
    try { await reader.cancel(); } catch { /* ignore */ }
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError('网络请求失败，请检查网络连接', 0);
  }
  throwForAuthStatus(res);
  if (!res.ok) {
    let msg = `请求失败 (${res.status})`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data?.error) msg = data.error;
    } catch { /* 忽略解析失败 */ }
    throw new ApiError(msg, res.status);
  }
  return (await res.json()) as T;
}

export const api = {
  status: () => request<AuthStatusResponse>('/api/status'),

  login: (password: string) =>
    request<{ success: boolean }>('/api/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    }),

  logout: () => request<{ success: boolean }>('/api/auth', { method: 'DELETE' }),

  /**
   * 聚合搜索。传入 onSource 时走 /api/search?stream=1 的 NDJSON 流：
   * 每个源结算立即回调（健康源结果不再等坏源超时），最终以聚合结果 resolve。
   * 未传 onSource 或流不可用时回退为一次性 JSON 请求。
   */
  search: async (
    wd: string,
    sources: SourceConfig[],
    filterAdult: boolean,
    opts?: { signal?: AbortSignal; onSource?: (outcome: SourceSearchOutcome) => void }
  ): Promise<SearchResponse> => {
    const signal = opts?.signal;
    const onSource = opts?.onSource;
    if (!onSource) {
      return request<SearchResponse>('/api/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ wd, sources, filterAdult }),
        signal,
      });
    }
    // WebView 的 shouldInterceptRequest 会把 NDJSON 流缓冲到结束才交给页面，
    // 原生壳里改为「一个源一个请求」，谁先回谁先上屏。
    const nativeShell = typeof window !== 'undefined' && Boolean((window as { QTV?: unknown }).QTV);
    if (!isDesktopShell() && nativeShell) {
      return searchPerSource(wd, sources, filterAdult, onSource, signal);
    }
    return searchStream(wd, sources, filterAdult, onSource, signal);
  },

  detail: (id: string, source: SourceConfig, signal?: AbortSignal) => {
    const sp = new URLSearchParams({ id, source: JSON.stringify(source) });
    return request<VideoDetail>(`/api/detail?${sp.toString()}`, { signal });
  },

  /**
   * 批量画质探测（NDJSON 流式）：展开来源面板时逐条回调，先到的源先显示画质。
   * 结果里的 height 缺失代表「测不出」（单码率 m3u8 / 直链 / 防盗链），不是失败。
   *
   * 传输层失败（请求没发出去 / 流中途断开）不再原样冒泡：调用方原先只能静默成
   * 「未测到」，线上出问题时无法区分「网关拦了」「容器崩了」「探测本身失败」。
   * 服务端开流即写一行心跳，收到过首字节说明请求确实进了应用，据此给出不同文案。
   */
  qualityProbeStream: async (
    items: QualityProbeItem[],
    onResult: (result: QualityProbeResult) => void,
    signal?: AbortSignal
  ): Promise<void> => {
    // 同搜索：WebView 会把 NDJSON 缓冲到结束，原生壳改为逐条请求，先探到的先回调
    const nativeShell = typeof window !== 'undefined' && Boolean((window as { QTV?: unknown }).QTV);
    if (!isDesktopShell() && nativeShell) {
      await Promise.all(
        items.map(async (item) => {
          try {
            const res = await request<{ results: QualityProbeResult[] }>('/api/quality', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ items: [item] }),
              signal,
            });
            for (const result of res.results ?? []) onResult(result);
          } catch (err) {
            // abort 是用户取消，不能当成探测失败（否则会把正常片源记为不健康）
            if (err instanceof DOMException && err.name === 'AbortError') return;
            onResult({
              sourceKey: item.source.key,
              vodId: item.id,
              error: err instanceof Error ? err.message : '探测失败',
            });
          }
        })
      );
      return;
    }
    let res: Response;
    try {
      res = await fetch('/api/quality?stream=1', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items }),
        signal,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') throw err;
      throw new ApiError('探测请求没能送达服务器（网络或反向代理中断）', 0);
    }
    throwForAuthStatus(res);
    if (!res.ok || !res.body) throw new ApiError(`请求失败 (${res.status})`, res.status);

    let firstByte = false;
    try {
      await consumeNdjson<QualityProbeResult | { ping: true }>(res, (event) => {
        // 心跳行不是结果：收到它就证明请求确实进了 Next，后面的失败才归因于探测本身
        if ('ping' in event) {
          firstByte = true;
          return;
        }
        firstByte = true;
        onResult(event);
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') throw err;
      throw new ApiError(
        firstByte
          ? '探测连接中途被断开（已收到部分结果，多为网关超时）'
          : '探测请求被网关拦截（未收到任何响应）',
        0
      );
    }
  },

  douban: (type: 'movie' | 'tv', tag: string, pageStart: number, pageSize: number, signal?: AbortSignal) => {
    const sp = new URLSearchParams({ type, tag, pageStart: String(pageStart), pageSize: String(pageSize) });
    return request<DoubanResponse>(`/api/douban?${sp.toString()}`, { signal });
  },

  /** Bangumi 每日放送（免 key），首页推荐的另一数据源 */
  bangumiCalendar: (signal?: AbortSignal) => request<BangumiCalendarResponse>('/api/bangumi/calendar', { signal }),

  /** 影视热榜（60s API 免 key）：豆瓣周榜五个类目 + 百度热播剧 */
  hotList: (id: string, signal?: AbortSignal) => {
    const sp = new URLSearchParams({ id });
    return request<DoubanResponse>(`/api/hot-list?${sp.toString()}`, { signal });
  },

  /** 换源：按标题跨源搜索并取详情，附带接口耗时（测速）；支持 signal 以便关闭弹窗时中止在途请求 */
  detailSpeed: async (id: string, source: SourceConfig, signal?: AbortSignal) => {
    const start = performance.now();
    try {
      const detail = await api.detail(id, source, signal);
      return { ok: true, ms: Math.round(performance.now() - start), detail };
    } catch (err) {
      return { ok: false, ms: Math.round(performance.now() - start), detail: undefined as VideoDetail | undefined, error: err instanceof Error ? err.message : '失败' };
    }
  },

  /** 点播源探活：以搜索 "test" 的耗时与结果量衡量可用性 */
  testSource: (url: string) =>
    request<{ ok: boolean; ms: number; count?: number; error?: string }>('/api/source/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    }),

  /** 拉取远程数据源订阅（自动识别 LibreTV-SourceList JSON 与 TVBOX 配置 JSON） */
  fetchSourceList: (url: string) => {
    const sp = new URLSearchParams({ url });
    return request<SourceListPayload>(`/api/source-list?${sp.toString()}`);
  },

  /** 把源列表发布到公开粘贴板换回订阅链接（走服务端代理：绕开 CORS，且目标域名固定不可控） */
  publishSourceList: (payload: {
    name?: string;
    sources: { name: string; url: string }[];
    liveSources: { name: string; url: string; epg?: string }[];
  }) =>
    request<{ url: string; provider: string; sources: number; liveSources: number }>('/api/publish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  /** —— 直播 / IPTV —— */

  /** 拉取并解析 M3U 订阅；force=1 跳过服务端缓存 */
  livePlaylist: (url: string, force = false, signal?: AbortSignal) => {
    const sp = new URLSearchParams({ url });
    if (force) sp.set('force', '1');
    return request<LivePlaylistResponse>(`/api/live/playlist?${sp.toString()}`, { signal });
  },

  /** 查询某频道的节目单（服务端缓存 6h） */
  liveEpg: (epgUrl: string, tvgId: string, force = false, signal?: AbortSignal) => {
    const sp = new URLSearchParams({ url: epgUrl, channel: tvgId });
    if (force) sp.set('force', '1');
    return request<LiveEpgResponse>(`/api/live/epg?${sp.toString()}`, { signal });
  },

  /** 直播订阅探活：以拉取解析耗时与频道数衡量可用性 */
  liveTest: async (url: string) => {
    const start = performance.now();
    try {
      const playlist = await api.livePlaylist(url, true);
      return { ok: true, ms: Math.round(performance.now() - start), count: playlist.channels.length, error: undefined as string | undefined };
    } catch (err) {
      return { ok: false, ms: Math.round(performance.now() - start), count: 0, error: err instanceof Error ? err.message : '失败' };
    }
  },

  /** 订阅导出（.m3u）下载地址 */
  liveExportUrl: (url: string) => {
    const sp = new URLSearchParams({ url, format: 'm3u' });
    return `/api/live/playlist?${sp.toString()}`;
  },

  /** 批量测活：分片级探测频道可达性与延迟（单批最多 50 条） */
  liveProbe: (urls: string[], signal?: AbortSignal) =>
    request<{ results: LiveProbeResult[] }>(
      '/api/live/probe',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ urls }),
        signal,
      }
    ),

  /**
   * 流式测活：服务端以 NDJSON 逐条推送（命中缓存的立即返回），
   * 结果边测边回调，列表状态点可以边测边亮。
   */
  liveProbeStream: async (
    urls: string[],
    onResult: (result: LiveProbeResult) => void,
    signal?: AbortSignal
  ): Promise<void> => {
    const res = await fetch('/api/live/probe?stream=1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls }),
      signal,
    });
    throwForAuthStatus(res);
    if (!res.ok || !res.body) throw new ApiError(`请求失败 (${res.status})`, res.status);

    await consumeNdjson<LiveProbeResult>(res, onResult);
  },
};

export interface SearchFailure {
  sourceKey: string;
  error: string;
  timedOut?: boolean;
}

/** 原生壳单源客户端兜底死线：略高于原生 6s 硬超时，防止异常 DNS/WebView 挂起拖死整次搜索 */
const PER_SOURCE_TIMEOUT_MS = 7_500;

/**
 * 原生壳专用：每个源单独请求 /api/search，单源结算即回调。
 * 需要绕过 WebView 对拦截响应的整段缓冲，配合每源硬超时避免单个死源拖住整次搜索。
 */
async function searchPerSource(
  wd: string,
  sources: SourceConfig[],
  filterAdult: boolean,
  onSource: (outcome: SourceSearchOutcome) => void,
  signal?: AbortSignal
): Promise<SearchResponse> {
  const outcomes = await Promise.all(
    sources.map(async (source) => {
      const ctrl = new AbortController();
      let sourceTimedOut = false;
      const forwardAbort = () => ctrl.abort();
      if (signal) {
        if (signal.aborted) ctrl.abort();
        else signal.addEventListener('abort', forwardAbort, { once: true });
      }
      const timer = setTimeout(() => {
        sourceTimedOut = true;
        ctrl.abort();
      }, PER_SOURCE_TIMEOUT_MS);

      try {
        const res = await request<SearchResponse>('/api/search', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ wd, sources: [source], filterAdult }),
          signal: ctrl.signal,
        });
        const failure = res.failures?.find((f) => f.sourceKey === source.key);
        const outcome: SourceSearchOutcome = failure
          ? { sourceKey: source.key, ok: false, list: [], error: failure.error, timedOut: failure.timedOut }
          : { sourceKey: source.key, ok: true, list: res.list };
        onSource(outcome);
        return outcome;
      } catch (err) {
        // 用户取消搜索/切词时 abort 不是「片源失败」：回传 ok:false 会被记进健康度，
        // 连续两次取消就足以把正常片源自动停用。
        if (!sourceTimedOut && (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError'))) {
          throw err;
        }
        const outcome: SourceSearchOutcome = sourceTimedOut
          ? { sourceKey: source.key, ok: false, list: [], error: '响应超时', timedOut: true }
          : {
              sourceKey: source.key,
              ok: false,
              list: [],
              error: err instanceof Error ? err.message : '请求失败',
            };
        onSource(outcome);
        return outcome;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', forwardAbort);
      }
    })
  );
  return {
    list: outcomes.flatMap((o) => o.list),
    failures: outcomes
      .filter((o) => !o.ok)
      .map((o) => ({ sourceKey: o.sourceKey, error: o.error || '请求失败', timedOut: o.timedOut })),
  };
}

/** 聚合搜索流式消费：逐源回调 + 最终聚合结果（NDJSON 行协议，同 liveProbeStream） */
async function searchStream(
  wd: string,
  sources: SourceConfig[],
  filterAdult: boolean,
  onSource: (outcome: SourceSearchOutcome) => void,
  signal?: AbortSignal
): Promise<SearchResponse> {
  // 本请求自己的控制器：看门狗触发时需要主动打断 reader，否则流会一直挂着、
  // 连接与锁都不释放。外部 signal 取消时同步转发。
  const controller = new AbortController();
  const forwardAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', forwardAbort, { once: true });
  }
  // done 事件缺失 / 看门狗超时 / 流被截断时，用已收到的逐源结果聚合出返回值，
  // 不能只靠流式回调（调用方拿到的函数返回值会是空的）。
  let final: SearchResponse = { list: [], failures: [] };
  const collected: SourceSearchOutcome[] = [];
  let watchdogTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const res = await fetch('/api/search?stream=1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ wd, sources, filterAdult }),
      signal: controller.signal,
    });
    throwForAuthStatus(res);
    if (!res.ok || !res.body) throw new ApiError(`请求失败 (${res.status})`, res.status);

    // 看门狗：流一旦卡死（后端异常/网络半开），16s 后主动 abort 掉 reader，
    // 以「已收到的部分源结果」落定，绝不允许「检索中」永远转下去。
    let timedOut = false;
    const watchdog = new Promise<void>((resolve) => {
      watchdogTimer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        resolve();
      }, 16_000);
    });
    await Promise.race([
      consumeNdjson<SearchStreamEvent>(res, (event) => {
        if (event.type === 'source') {
          collected.push(event);
          onSource(event);
        } else if (event.type === 'done') {
          final = { list: event.list, failures: event.failures };
        }
      }).catch((err) => {
        // 看门狗触发的 abort 属于预期终止，吞掉；用户主动取消/真实错误继续抛
        if (!timedOut) throw err;
      }),
      watchdog,
    ]);

    // 没有收到 done（超时/截断）：用逐源结果聚合，保住已搜到的部分
    if (final.list.length === 0 && final.failures.length === 0 && collected.length > 0) {
      final = {
        list: collected.flatMap((o) => o.list),
        failures: collected
          .filter((o) => !o.ok)
          .map((o) => ({ sourceKey: o.sourceKey, error: o.error || '请求失败', timedOut: o.timedOut })),
      };
    }
    return final;
  } finally {
    if (watchdogTimer) clearTimeout(watchdogTimer);
    signal?.removeEventListener('abort', forwardAbort);
  }
}

export type { SearchResponse, SearchResultItem };
