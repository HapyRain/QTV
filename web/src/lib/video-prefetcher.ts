import { parseM3u8Playlist, type ParsedPlaylist } from './m3u8-parse';
import {
  buildSegmentCacheKey,
  hasCachedSegment,
  loadCacheSettings,
  putCachedSegmentResilient,
  enforceQuota,
  ensurePersistentStorage,
  type CacheSettings,
} from './video-cache';

/**
 * 前向片段预取器（v2.0 算法优化版）：
 * - 前缀和 + 二分查找：indexAtTime / computeWindow / 回看队列构造从 O(N²) 降至 O(N + log N)；
 * - 事件驱动节流唤醒：用 this.waiters 替代 500ms setInterval 轮询，解除节流 0ms 即时恢复；
 * - 修复 waitForResume 唤醒后未二次校验 generation 导致旧任务泄漏请求的问题。
 */

export type PrefetchState = 'idle' | 'parsing' | 'running' | 'done' | 'error' | 'disabled';

export interface PrefetchStats {
  state: PrefetchState;
  cached: number;
  total: number;
  bytes: number;
  message?: string;
}

export interface PrefetchOptions {
  m3u8Url: string;
  currentTime: number;
  episodeKey: string;
  horizonSeconds?: number;
  lookBehindSeconds?: number;
  concurrency?: number;
  onProgress?: (stats: PrefetchStats) => void;
}

interface RunDescriptor {
  m3u8Url: string;
  episodeKey: string;
  horizonSeconds: number;
}

const FORWARD_MARGIN_SECONDS = 60;
const ANCHOR_EPSILON_SECONDS = 1;
const LOOK_BEHIND_SECONDS_DEFAULT = 30;
const FALLBACK_MAX_SEGMENTS = 200;
const PROGRESS_EMIT_INTERVAL_MS = 250;
const EVICT_INTERVAL_MS = 15_000;

/** 构造前缀和数组 prefix[i] = sum(durations[0..i-1])，长度 durations.length + 1 */
function buildPrefixSums(durations: number[]): Float64Array {
  const prefix = new Float64Array(durations.length + 1);
  for (let i = 0; i < durations.length; i++) {
    prefix[i + 1] = prefix[i] + durations[i];
  }
  return prefix;
}

/** 二分查找第一个满足 prefix[i + 1] >= time 的分片下标 O(log N) */
function indexAtTimePrefix(prefix: Float64Array, len: number, time: number): number {
  if (len <= 0) return 0;
  let lo = 0;
  let hi = len - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (prefix[mid + 1] >= time) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** 纯函数：按累计时长定位时间点对应的分片下标（第一个「累计结束 ≥ t」的分片） */
export function indexAtTime(durations: number[], time: number): number {
  if (durations.length === 0) return 0;
  const prefix = buildPrefixSums(durations);
  return indexAtTimePrefix(prefix, durations.length, time);
}

/**
 * 纯函数：计算预取窗口 [fromIdx, toIdx)（左闭右开）。
 */
export function computeWindow(
  durations: number[],
  currentTime: number,
  horizonSeconds: number,
  lookBehindSeconds = LOOK_BEHIND_SECONDS_DEFAULT
): { fromIdx: number; toIdx: number } {
  const prefix = buildPrefixSums(durations);
  const total = prefix[durations.length];
  const cur = Math.max(0, Math.min(currentTime, total));
  const fromIdx = indexAtTimePrefix(prefix, durations.length, Math.max(0, cur - lookBehindSeconds));
  if (total === 0) {
    return { fromIdx, toIdx: Math.min(durations.length, fromIdx + FALLBACK_MAX_SEGMENTS) };
  }
  if (horizonSeconds <= 0) return { fromIdx, toIdx: durations.length };
  const toTime = Math.min(total, cur + horizonSeconds);
  const toIdx = Math.min(durations.length, indexAtTimePrefix(prefix, durations.length, toTime) + 1);
  return { fromIdx, toIdx };
}

export function shouldPrefetch(): boolean {
  if (typeof navigator === 'undefined') return true;
  const conn = (navigator as { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  if (!conn) return true;
  if (conn.saveData) return false;
  if (conn.effectiveType && /^(slow-)?2g$/.test(conn.effectiveType)) return false;
  return true;
}

export class VideoPrefetcher {
  private generation = 0;
  private abort = new AbortController();
  private throttled = false;
  private waiters: Array<() => void> = [];
  private stats: PrefetchStats = { state: 'idle', cached: 0, total: 0, bytes: 0 };
  private onProgress?: (stats: PrefetchStats) => void;
  private lastEmit = 0;

  private descriptor?: RunDescriptor;
  private currentTime = 0;
  private windowFromTime = 0;
  private windowToTime = 0;

  private flushWaiters(): void {
    const list = this.waiters.splice(0);
    for (const w of list) w();
  }

  ensure(options: PrefetchOptions): void {
    const settings = loadCacheSettings();
    if (!settings.enabled || !shouldPrefetch()) {
      this.setState({ state: 'disabled', cached: 0, total: 0, bytes: 0 });
      return;
    }
    const horizon = options.horizonSeconds ?? settings.horizonSeconds;
    const descriptor: RunDescriptor = {
      m3u8Url: options.m3u8Url,
      episodeKey: options.episodeKey,
      horizonSeconds: horizon,
    };

    const sameRun =
      !!this.descriptor &&
      this.descriptor.m3u8Url === descriptor.m3u8Url &&
      this.descriptor.episodeKey === descriptor.episodeKey &&
      this.descriptor.horizonSeconds === descriptor.horizonSeconds;
    if (sameRun) {
      if (
        this.stats.state === 'parsing' &&
        Math.abs(options.currentTime - this.currentTime) < ANCHOR_EPSILON_SECONDS
      ) {
        return;
      }
      if (
        this.stats.state === 'running' &&
        options.currentTime + FORWARD_MARGIN_SECONDS < this.windowToTime &&
        options.currentTime >= this.windowFromTime
      ) {
        return;
      }
    }

    void this.run(options, settings, descriptor);
  }

  stop(): void {
    this.generation += 1;
    this.abort.abort();
    this.flushWaiters();
    this.setState({ state: 'idle', cached: 0, total: 0, bytes: 0 });
  }

  setThrottled(value: boolean): void {
    this.throttled = value;
    if (!value) {
      this.flushWaiters();
    }
  }

  getStats(): PrefetchStats {
    return this.stats;
  }

  private setState(next: PrefetchStats): void {
    this.stats = next;
    const now = Date.now();
    if (now - this.lastEmit >= PROGRESS_EMIT_INTERVAL_MS || next.state !== 'running') {
      this.lastEmit = now;
      this.onProgress?.(next);
    }
  }

  private waitForResume(generation: number): Promise<void> {
    if (!this.throttled || generation !== this.generation) return Promise.resolve();
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  private async run(options: PrefetchOptions, settings: CacheSettings, descriptor: RunDescriptor): Promise<void> {
    const generation = ++this.generation;
    this.abort.abort();
    this.flushWaiters();
    this.abort = new AbortController();
    this.onProgress = options.onProgress;
    this.descriptor = descriptor;
    this.currentTime = options.currentTime;
    this.setState({ state: 'parsing', cached: 0, total: 0, bytes: 0 });

    void ensurePersistentStorage();

    let parsed: ParsedPlaylist;
    try {
      parsed = await parseM3u8Playlist(options.m3u8Url, 0, undefined, { signal: this.abort.signal });
    } catch (err) {
      if (generation !== this.generation) return;
      this.setState({
        state: 'error',
        cached: 0,
        total: 0,
        bytes: 0,
        message: err instanceof Error ? err.message : 'm3u8 解析失败',
      });
      return;
    }
    if (generation !== this.generation) return;
    if (parsed.byterange) {
      this.setState({ state: 'error', cached: 0, total: 0, bytes: 0, message: '该集使用 BYTERANGE 分片，不支持本地缓存' });
      return;
    }

    const durations = parsed.segments.map((s) => s.duration);
    const prefix = buildPrefixSums(durations);
    const horizon = descriptor.horizonSeconds;
    const { fromIdx, toIdx } = computeWindow(durations, options.currentTime, horizon, options.lookBehindSeconds);
    this.windowFromTime = prefix[fromIdx];
    this.windowToTime = prefix[toIdx];
    this.currentTime = options.currentTime;

    const queue: Array<{ url: string; index: number }> = [];
    for (let i = fromIdx; i < toIdx; i++) queue.push({ url: parsed.segments[i].url, index: i + 1 });
    const lookBehind = options.lookBehindSeconds ?? LOOK_BEHIND_SECONDS_DEFAULT;
    for (let i = Math.max(0, fromIdx - 1); i >= 0; i--) {
      if (options.currentTime - prefix[i] > lookBehind) break;
      queue.push({ url: parsed.segments[i].url, index: i + 1 });
    }
    const seen = new Set<string>();
    const taskQueue = queue.filter((t) => {
      const key = buildSegmentCacheKey(t.url);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    this.setState({ state: 'running', cached: 0, total: taskQueue.length, bytes: 0 });
    let cursor = 0;
    let cached = 0;
    let bytes = 0;
    let lastEvict = Date.now();
    // 默认并发从 2 降到 1：预取与 hls.js 共用同一个 origin 的连接池（Chromium 限 6 条），
    // 并发越高，起播/seek 的分片越容易被排到后面而首字节超时（表现为卡 10 秒）。
    // 预取只是后台预热，串行下载完全不影响观看体验，却能给前台留出足够连接。
    const concurrency = Math.min(options.concurrency ?? 1, 2);

    const worker = async (): Promise<void> => {
      while (cursor < taskQueue.length) {
        if (generation !== this.generation) return;
        await this.waitForResume(generation);
        if (generation !== this.generation) return;
        const task = taskQueue[cursor++];
        if (!task) return;
        const key = buildSegmentCacheKey(task.url);
        // 命中已有分片直接跳过：换窗/seek/暂停恢复时不要重新下载整段窗口，
        // 也不要重写缓存（会把 LRU 顺序刷乱）
        if (await hasCachedSegment(key)) {
          cached += 1;
          this.setState({ state: 'running', cached, total: taskQueue.length, bytes });
          continue;
        }
        const started = performance.now();
        try {
          const res = await fetch(task.url, { signal: this.abort.signal, headers: { Accept: '*/*' } });
          if (!res.ok) continue;
          const buffer = await res.arrayBuffer();
          if (generation !== this.generation) return;
          const costMs = performance.now() - started;
          const result = await putCachedSegmentResilient(key, buffer, {
            episodeKey: options.episodeKey,
            index: task.index,
            costMs,
            settings,
          });
          if (result === 'ok') {
            cached += 1;
            bytes += buffer.byteLength;
            this.setState({ state: 'running', cached, total: taskQueue.length, bytes });
          } else if (result === 'quota') {
            this.setState({ state: 'done', cached, total: taskQueue.length, bytes, message: '存储空间已满，已停止预取' });
            this.generation += 1;
            this.abort.abort();
            this.flushWaiters();
            return;
          }
        } catch {
          if (generation !== this.generation) return;
        }
        if (Date.now() - lastEvict > EVICT_INTERVAL_MS) {
          lastEvict = Date.now();
          void enforceQuota(settings);
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, worker));
    if (generation !== this.generation) return;
    this.setState({
      state: 'done',
      cached,
      total: taskQueue.length,
      bytes,
      message: cached < taskQueue.length ? '部分分片未缓存（源不可达或存储受限）' : undefined,
    });
  }
}

let currentPrefetcher: VideoPrefetcher | undefined;
export function getVideoPrefetcher(): VideoPrefetcher {
  currentPrefetcher ??= new VideoPrefetcher();
  return currentPrefetcher;
}

let nextEpisodePrefetcher: VideoPrefetcher | undefined;
export function getNextEpisodePrefetcher(): VideoPrefetcher {
  nextEpisodePrefetcher ??= new VideoPrefetcher();
  return nextEpisodePrefetcher;
}

