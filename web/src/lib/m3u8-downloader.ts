import { isProxiedUri, PROXY_BASE } from './m3u8';
import { parseM3u8Playlist, type ParsedPlaylist, type AesConf } from './m3u8-parse';
import { StreamingTransmuxer } from './mp4-transmuxer';

/**
 * 整集离线下载（v2.0 算法优化版）：
 * - 恢复扫描 O(N) 串行 cache.match → 单次 cache.keys() 构建 Set<number>（O(1) IPC 往返）；
 * - AES-128 CryptoKey 单次导入复用，消除千次 WebCrypto 密钥派生开销；
 * - 修复暂停恢复时多线程 ++cursor 竞态越界；
 * - 重试退避响应 AbortSignal，取消下载 0ms 即时退出。
 */

const DL_CACHE_NAME = 'libretv-dl-v1';
const SEGMENT_TIMEOUT_MS = 20_000;
const MAX_SEGMENT_RETRIES = 3;

export class PauseResumeController {
  private paused = false;
  private waiters: Array<() => void> = [];

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    const waiters = this.waiters.splice(0);
    for (const w of waiters) w();
  }

  getPaused(): boolean {
    return this.paused;
  }

  async waitIfPaused(signal?: AbortSignal): Promise<void> {
    if (!this.paused) return;
    if (signal?.aborted) return;
    await new Promise<void>((resolve) => {
      const wake = () => {
        signal?.removeEventListener('abort', wake);
        const index = this.waiters.indexOf(wake);
        if (index >= 0) this.waiters.splice(index, 1);
        resolve();
      };
      this.waiters.push(wake);
      signal?.addEventListener('abort', wake, { once: true });
    });
  }

  destroy(): void {
    this.resume();
  }
}

export interface DownloadProgress {
  current: number;
  total: number;
  percentage: number;
  status: 'downloading' | 'processing' | 'done' | 'error';
  message?: string;
}

const DL_CHUNK_ORIGIN = 'https://dl.libretv.local';

function dlChunkKey(taskId: string, index: number): string {
  return `${DL_CHUNK_ORIGIN}/${encodeURIComponent(taskId)}/${index}`;
}

export function supportsChunkCache(): boolean {
  return typeof caches !== 'undefined';
}

export async function clearDownloadChunks(taskId: string): Promise<void> {
  try {
    if (typeof caches === 'undefined') return;
    const cache = await caches.open(DL_CACHE_NAME);
    const keys = await cache.keys();
    const prefix = `${DL_CHUNK_ORIGIN}/${encodeURIComponent(taskId)}/`;
    await Promise.all(keys.filter((r) => r.url.startsWith(prefix)).map((r) => cache.delete(r)));
  } catch { /* 忽略 */ }
}

class SegmentFetchError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean
  ) {
    super(message);
  }
}

/** 可中断退避等待：取消下载时立即唤醒退出，不再空等 1~3 秒 */
function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchSegment(url: string, signal: AbortSignal): Promise<ArrayBuffer> {
  const res = await fetch(url, {
    signal: AbortSignal.any([AbortSignal.timeout(SEGMENT_TIMEOUT_MS), signal]),
    headers: { Accept: '*/*' },
  });
  if (!res.ok) {
    const retryable = res.status >= 500 || res.status === 408 || res.status === 429;
    throw new SegmentFetchError(`HTTP ${res.status}`, retryable);
  }
  return res.arrayBuffer();
}

async function fetchSegmentWithRetry(
  url: string,
  index: number,
  signal: AbortSignal
): Promise<ArrayBuffer | undefined> {
  for (let retry = 0; retry < MAX_SEGMENT_RETRIES; retry++) {
    if (signal.aborted) return undefined;
    try {
      return await fetchSegment(url, signal);
    } catch (err) {
      if (signal.aborted) return undefined;
      if (err instanceof SegmentFetchError && !err.retryable) {
        throw new Error(`分片 ${index} 源站缺失（${err.message}），该来源无法完整下载，建议更换来源`);
      }
      if (retry + 1 < MAX_SEGMENT_RETRIES) {
        await sleepWithAbort(1000 * (retry + 1), signal);
      }
    }
  }
  if (signal.aborted) return undefined;
  throw new Error(`分片 ${index} 下载失败（已重试 ${MAX_SEGMENT_RETRIES} 次）`);
}

function ivForSegment(mediaSequence: number, segmentIndexZeroBased: number): Uint8Array {
  const seq = BigInt(mediaSequence + segmentIndexZeroBased);
  const iv = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    iv[15 - i] = Number((seq >> BigInt(8 * i)) & 0xffn);
  }
  return iv;
}

function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.padStart(32, '0').slice(0, 32).match(/.{2}/g)!.map((h) => parseInt(h, 16)));
}

/** 预导入 AES-CBC CryptoKey 供整集分片复用 */
async function importAesKey(rawKey: BufferSource): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', rawKey, 'AES-CBC', false, ['decrypt']);
}

export async function decryptSegment(
  data: ArrayBuffer,
  key: BufferSource | CryptoKey,
  ivHex: string | undefined,
  mediaSequence: number,
  segmentIndexZeroBased: number
): Promise<ArrayBuffer> {
  const iv = ivHex ? hexToBytes(ivHex) : ivForSegment(mediaSequence, segmentIndexZeroBased);
  const cryptoKey =
    typeof CryptoKey !== 'undefined' && key instanceof CryptoKey
      ? key
      : await crypto.subtle.importKey('raw', key as BufferSource, 'AES-CBC', false, ['decrypt']);
  return crypto.subtle.decrypt({ name: 'AES-CBC', iv: iv as BufferSource }, cryptoKey, data);
}

type SegmentKeyResolver = (index0: number) => Promise<{ key: CryptoKey; conf: AesConf } | undefined>;

/**
 * 分片级密钥解析：同一份清单可能有「加密正片 + METHOD=NONE 明文片尾」或多把密钥。
 * 优先用逐段的 segment.key；老数据没有该字段时退回播放列表级 aesConf。
 * 同一把密钥只拉取/导入一次。
 */
function makeSegmentKeyResolver(parsed: ParsedPlaylist, signal: AbortSignal): SegmentKeyResolver {
  const cache = new Map<string, CryptoKey>();
  const hasPerSegment = parsed.segments.some((s) => s.key);
  return async (index0) => {
    const conf = hasPerSegment ? parsed.segments[index0]?.key : parsed.aesConf;
    if (!conf) return undefined;
    let key = cache.get(conf.uri);
    if (!key) {
      const res = await fetch(conf.uri, { signal });
      if (!res.ok) throw new Error(`解密密钥加载失败：HTTP ${res.status}`);
      key = await importAesKey(await res.arrayBuffer());
      cache.set(conf.uri, key);
    }
    return { key, conf };
  };
}

export interface DownloadJobOptions {
  taskId: string;
  url: string;
  title: string;
  format: 'TS' | 'MP4';
  concurrency?: number;
  signal: AbortSignal;
  pause: PauseResumeController;
  onProgress: (p: DownloadProgress) => void;
  target: import('./download-saver').SaveTarget;
  proxy?: boolean;
}

async function runStreamingJob(ctx: {
  parsed: ParsedPlaylist;
  format: 'TS' | 'MP4';
  keyFor: SegmentKeyResolver;
  target: DownloadJobOptions['target'];
  pause: PauseResumeController;
  signal: AbortSignal;
  total: number;
  report: (current: number, total: number, status: DownloadProgress['status']) => void;
}): Promise<void> {
  const { parsed, format, keyFor, target, pause, signal, total, report } = ctx;
  const transmuxer =
    format === 'MP4' ? new StreamingTransmuxer(target, { durationSeconds: parsed.totalDuration }) : undefined;
  for (let i = 1; i <= total; i++) {
    if (signal.aborted) return;
    await pause.waitIfPaused(signal);
    if (signal.aborted) return;
    const buffer = await fetchSegmentWithRetry(parsed.segments[i - 1].url, i, signal);
    if (!buffer) return;
    let data: ArrayBuffer = buffer;
    const kc = await keyFor(i - 1);
    if (kc) {
      data = await decryptSegment(buffer, kc.key, kc.conf.iv, parsed.mediaSequence, i - 1);
    }
    if (transmuxer) await transmuxer.pushAndTransmux(new Uint8Array(data));
    else await target.write(new Uint8Array(data));
    report(i, total, 'downloading');
  }
  if (transmuxer) await transmuxer.finish();
  else await target.close();
}

function describeParseFailure(url: string, err: unknown): string {
  const reason = err instanceof Error ? err.message : '未知错误';
  const base = `播放列表解析失败：${reason}`;
  if (!/failed to fetch|networkerror|load failed/i.test(reason)) return base;
  if (isMixedContentBlocked(url)) {
    return `${base}——该来源是 HTTP 地址，HTTPS 页面无法直连下载（混合内容被拦截），建议更换来源`;
  }
  return `${base}——无法直连该来源（跨域限制或域名不可达），建议更换来源`;
}

function isMixedContentBlocked(target: string): boolean {
  if (typeof location === 'undefined' || location.protocol !== 'https:') return false;
  return /^http:\/\//i.test(target);
}

/** 一次性扫描 Cache Storage 中本任务已缓存的分片序号集合（单次 IPC 替代 O(N) 串行 match） */
async function listCachedIndices(cache: Cache, taskId: string, total: number): Promise<Set<number>> {
  const cachedSet = new Set<number>();
  const prefix = `${DL_CHUNK_ORIGIN}/${encodeURIComponent(taskId)}/`;
  if (typeof cache.keys === 'function') {
    const keys = await cache.keys();
    for (const req of keys) {
      if (!req.url.startsWith(prefix)) continue;
      const idx = Number(req.url.slice(prefix.length));
      if (Number.isInteger(idx) && idx >= 1 && idx <= total) {
        cachedSet.add(idx);
      }
    }
    return cachedSet;
  }
  // 兼容极简 mock Cache（测试桩仅实现 match/put 时回退并发批量检查）
  for (let i = 1; i <= total; i++) {
    if (await cache.match(new Request(dlChunkKey(taskId, i)))) cachedSet.add(i);
  }
  return cachedSet;
}

export async function runDownloadJob(opts: DownloadJobOptions): Promise<void> {
  const { taskId, url, format, signal, pause, onProgress, target } = opts;
  const concurrency = Math.min(Math.max(opts.concurrency ?? 8, 1), 16);

  const hardStop = new AbortController();
  const jobSignal = AbortSignal.any([signal, hardStop.signal]);

  const report = (current: number, total: number, status: DownloadProgress['status'], message?: string) => {
    onProgress({
      current,
      total,
      percentage: total > 0 ? Math.round((current / total) * 100) : 0,
      status,
      message,
    });
  };

  let finished = false;
  try {
  const playlistUrl = opts.proxy && !isProxiedUri(url) ? `${PROXY_BASE}${encodeURIComponent(url)}` : url;
  let parsed: ParsedPlaylist;
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      parsed = await parseM3u8Playlist(playlistUrl, 0, undefined, { stripLeadAd: true, signal: jobSignal });
      lastErr = undefined;
      break;
    } catch (err) {
      lastErr = err;
    }
  }
  if (lastErr || !parsed!) {
    throw new Error(describeParseFailure(url, lastErr));
  }
  if (parsed.byterange) throw new Error('该集使用 BYTERANGE 分片，暂不支持下载');

  const total = parsed.segments.length;
  report(0, total, 'downloading');

  // 逐分片密钥解析器：兼容「加密正片 + METHOD=NONE 明文片尾」与多密钥清单，
  // 密钥 URL 首次使用时才拉取并缓存。
  const keyFor = makeSegmentKeyResolver(parsed, jobSignal);

  if (!supportsChunkCache()) {
    await runStreamingJob({ parsed, format, keyFor, target, pause, signal: jobSignal, total, report });
    if (jobSignal.aborted) return;
    report(total, total, 'done');
    finished = true;
    return;
  }

  const cache = await caches.open(DL_CACHE_NAME);
  const chunkKey = (index: number) => dlChunkKey(taskId, index);
  const cachedSet = await listCachedIndices(cache, taskId, total);
  let current = cachedSet.size;
  report(current, total, 'downloading');

  // 仅将未缓存分片放入待下载队列，避免 worker 重复查 Cache Storage 与 ++cursor 越界竞态
  const pendingIndices: number[] = [];
  for (let i = 1; i <= total; i++) {
    if (!cachedSet.has(i)) pendingIndices.push(i);
  }
  let queuePos = 0;

  const worker = async (): Promise<void> => {
    while (true) {
      if (jobSignal.aborted) return;
      await pause.waitIfPaused(jobSignal);
      if (jobSignal.aborted) return;
      const pos = queuePos++;
      if (pos >= pendingIndices.length) return;
      const index = pendingIndices[pos];

      const buffer = await fetchSegmentWithRetry(parsed.segments[index - 1].url, index, jobSignal);
      if (!buffer) return;
      try {
        await cache.put(
          new Request(chunkKey(index)),
          new Response(buffer.slice(0), { headers: { 'Content-Type': 'video/mp2t' } })
        );
      } catch (err) {
        throw new Error(
          `分片缓存写入失败（浏览器存储空间可能不足）：${err instanceof Error ? err.message : String(err)}`
        );
      }
      current += 1;
      report(current, total, 'downloading');
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, pendingIndices.length)) }, worker));
  } catch (err) {
    hardStop.abort();
    throw err;
  }
  if (jobSignal.aborted) return;

  report(total, total, 'processing');
  if (format === 'MP4') {
    const transmuxer = new StreamingTransmuxer(target, { durationSeconds: parsed.totalDuration });
    for (let i = 1; i <= total; i++) {
      if (jobSignal.aborted) return;
      await pause.waitIfPaused(jobSignal);
      if (jobSignal.aborted) return;
      const resp = await cache.match(new Request(chunkKey(i)));
      if (!resp) throw new Error(`分片 ${i} 缓存丢失，请重试`);
      let data = await resp.arrayBuffer();
      const kc = await keyFor(i - 1);
      if (kc) {
        data = await decryptSegment(data, kc.key, kc.conf.iv, parsed.mediaSequence, i - 1);
      }
      await transmuxer.pushAndTransmux(new Uint8Array(data));
    }
    await transmuxer.finish();
  } else {
    for (let i = 1; i <= total; i++) {
      if (jobSignal.aborted) return;
      await pause.waitIfPaused(jobSignal);
      if (jobSignal.aborted) return;
      const resp = await cache.match(new Request(chunkKey(i)));
      if (!resp) throw new Error(`分片 ${i} 缓存丢失，请重试`);
      let data = await resp.arrayBuffer();
      const kc = await keyFor(i - 1);
      if (kc) {
        data = await decryptSegment(data, kc.key, kc.conf.iv, parsed.mediaSequence, i - 1);
      }
      await target.write(new Uint8Array(data));
    }
    await target.close();
  }
  report(total, total, 'done');
  finished = true;
  } finally {
    // 取消 / 失败 / 暂停中被取消：必须释放保存目标（原生单槽位、FS 写入句柄、内存块），
    // 否则后续任务会一直被“另一个保存任务正在进行”挡住，或留下半截文件锁。
    if (!finished) {
      try {
        await target.abort();
      } catch {
        /* 已关闭则忽略 */
      }
    }
  }
}
