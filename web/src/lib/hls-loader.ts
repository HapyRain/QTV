import type HlsType from 'hls.js';
import { stripAdGroups } from './m3u8';
import { buildSegmentCacheKey, readCachedSegment, touchMeta } from './video-cache';

/**
 * hls.js loader 工厂：在同一个 loader 里组合「广告过滤」与「片段缓存命中」。
 *
 * - manifest / level：走基类网络加载；blockAd 开启时在 onSuccess 里剔除
 *   片头插入的广告段（整段移除，保留 DISCONTINUITY 时间轴标记）；
 * - fragment：cache-first——本地缓存命中直接合成响应（不回源），未命中走基类。
 *   BYTERANGE 分片（原文件切片）不缓存、直接回源。
 *
 * 关键细节：缓存命中时用预取阶段记录的**真实耗时**（costMs）合成 hls.js 的
 * loader stats——如果让加载时长为 0，ABR 会把它当成无限带宽，错误地拉高码率。
 *
 * hls.js 对每次请求都会 new 一个 loader 实例，因此实例上的 destroyed 标记
 * 生命周期安全（abort/destroy 后不再回调，防孤儿 onSuccess）。
 */
interface LoaderOptions {
  blockAd?: boolean;
  /** 是否启用片段缓存查询；关闭时所有分片直接回源 */
  cache?: boolean;
  /** 缓存命中探针（设置面板展示命中率用），可缺省 */
  onProbe?: (hit: boolean) => void;
}

/** 缓存查询最多挡在播放前面的时间；超过就走网络，缓存只作为加速而不是必经路径 */
const CACHE_LOOKUP_BUDGET_MS = 120;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type HlsLoaderCtor = new (config: any) => any;

export function createHlsLoader(
  HlsCtor: typeof HlsType,
  options: LoaderOptions = {}
): HlsLoaderCtor {
  const { blockAd = false, cache = true, onProbe } = options;

  return class CacheFirstHlsLoader extends (HlsCtor.DefaultConfig.loader as HlsLoaderCtor) {
    private destroyed = false;

    /**
     * 缓存查询阶段（尚未调用基类 load）需要自己记住 callbacks/context。
     * 基类 BaseLoader.callbacks 只有在 load() 之后才有值，此时 abort() 不会触发
     * onAbort——拖进度条恰好会在这个窗口里 abort，FragmentLoader 的 Promise 就永远
     * 悬空（既没有 onSuccess 也没有 onAbort），整个分片请求彻底丢失。
     */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private pending: { callbacks: any; context: any } | null = null;
    private pendingTimer: ReturnType<typeof setTimeout> | null = null;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    constructor(config: any) {
      super(config);
      const load = this.load.bind(this);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      this.load = (context: any, config: any, callbacks: any) => {
        const isPlaylist = context.type === 'manifest' || context.type === 'level';

        // —— 播放列表：网络加载 + 可选广告过滤 ——
        if (isPlaylist) {
           
          if (blockAd) {
             
            const onSuccess = callbacks.onSuccess;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            callbacks.onSuccess = function (response: any, stats: any, ctx: any, networkDetails: any) {
              if (response.data && typeof response.data === 'string') {
                response.data = stripAdGroups(response.data);
              }
              onSuccess(response, stats, ctx, networkDetails);
            };
          }
          load(context, config, callbacks);
          return;
        }

        // —— BYTERANGE 分片：整文件切片，无法独立缓存，直接回源 ——
        if (context.rangeStart || context.rangeEnd) {
          load(context, config, callbacks);
          return;
        }

        // —— 片段：cache-first，但缓存查询绝不能阻塞首帧/seek ——
        const startNetwork = () => {
          onProbe?.(false);
          const onSuccess = callbacks.onSuccess;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          callbacks.onSuccess = (response: any, stats: any, ctx: any, networkDetails: any) => {
            if (!this.destroyed) onSuccess(response, stats, ctx, networkDetails);
          };
          load(context, config, callbacks);
        };

        if (!cache) {
          startNetwork();
          return;
        }

        const key = buildSegmentCacheKey(context.url);
        let settled = false;

        // 进入异步查询前先登记：abort 在这个窗口里到达时必须由我们自己回调 onAbort，
        // 否则基类 callbacks 还是 null，onAbort 永远不会触发，FragmentLoader 的 Promise 悬空。
        this.pending = { callbacks, context };
        const clearPending = () => {
          if (this.pendingTimer) {
            clearTimeout(this.pendingTimer);
            this.pendingTimer = null;
          }
          this.pending = null;
        };

        const timer = setTimeout(() => {
          if (settled || this.destroyed) return;
          settled = true;
          clearPending();
          // Cache Storage 偶发被预取写入阻塞：到点直接回源，不能等它 10s
          startNetwork();
        }, CACHE_LOOKUP_BUDGET_MS);
        this.pendingTimer = timer;

        readCachedSegment(key)
          .then((hit) => {
            if (settled || this.destroyed) return;
            settled = true;
            clearPending();
            if (hit) {
              void touchMeta(key);
              onProbe?.(true);
              const now = performance.now();
              Object.assign(this.stats, {
                loading: { start: now - hit.costMs, first: now - hit.costMs + 1, end: now },
                total: hit.data.byteLength,
                loaded: hit.data.byteLength,
              });
              callbacks.onSuccess({ url: context.url, data: hit.data }, this.stats, context, undefined);
              return;
            }
            startNetwork();
          })
          .catch(() => {
            if (settled || this.destroyed) return;
            settled = true;
            clearPending();
            startNetwork();
          });
      };
    }

    /**
     * abort 的两种时机要分开处理：
     * - 还在缓存查询（pending 有值）：基类 callbacks 为空，必须手动回调 onAbort，
     *   并清掉 120ms 定时器，否则 Promise 永久悬空、定时器还会在销毁后继续跑；
     * - 已经交给基类：super.abort() 会正常触发 onAbort。
     */
    abort(): void {
      this.destroyed = true;
      const pending = this.pending;
      if (this.pendingTimer) {
        clearTimeout(this.pendingTimer);
        this.pendingTimer = null;
      }
      this.pending = null;
      if (pending) {
        try {
          pending.callbacks?.onAbort?.(this.stats, pending.context, undefined);
        } catch {
          /* 调用方已销毁则忽略 */
        }
      }
      super.abort();
    }

    destroy(): void {
      this.destroyed = true;
      if (this.pendingTimer) {
        clearTimeout(this.pendingTimer);
        this.pendingTimer = null;
      }
      this.pending = null;
      super.destroy?.();
    }
  };
}
