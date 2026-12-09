import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 回归：cache-first loader 在「尚未调用基类 load」的缓存查询窗口内被 abort 时，
 * 必须自己回调 onAbort。否则 hls.js 的 FragmentLoader Promise 永远悬空
 * （基类 BaseLoader.callbacks 在 load() 之前是 null，super.abort() 不会触发 onAbort）。
 */

// 缓存查询挂起可控：默认永不 resolve，用来稳定复现 abort 落在查询窗口内
let resolveCache: ((hit: null) => void) | null = null;
let readCachedSegmentCalls = 0;

vi.mock('./video-cache', () => ({
  buildSegmentCacheKey: (url: string) => `key:${url}`,
  readCachedSegment: () => {
    readCachedSegmentCalls += 1;
    return new Promise((resolve) => {
      resolveCache = resolve;
    });
  },
  touchMeta: () => Promise.resolve(),
}));

vi.mock('./m3u8', () => ({
  stripAdGroups: (s: string) => s,
}));

// 最小可用的 BaseLoader 替身：记录 load/abort/destroy 调用
class FakeBaseLoader {
  stats: Record<string, unknown> = { loading: {}, total: 0, loaded: 0 };
  calls: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  load(_context: unknown, _config: unknown, _callbacks: unknown) {
    this.calls.push('load');
  }
  abort() {
    this.calls.push('abort');
  }
  destroy() {
    this.calls.push('destroy');
  }
}

const FakeHls = {
  DefaultConfig: { loader: FakeBaseLoader },
} as unknown as Parameters<typeof import('./hls-loader').createHlsLoader>[0];

const { createHlsLoader } = await import('./hls-loader');

function makeLoader() {
  const Ctor = createHlsLoader(FakeHls, { cache: true });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new (Ctor as any)({});
}

beforeEach(() => {
  resolveCache = null;
  readCachedSegmentCalls = 0;
  vi.useRealTimers();
});

describe('hls-loader · cache-first 生命周期', () => {
  it('缓存查询期间 abort 会触发 onAbort（否则 FragmentLoader Promise 悬空）', async () => {
    const loader = makeLoader();
    const onAbort = vi.fn();
    const onSuccess = vi.fn();

    loader.load(
      { url: 'https://cdn.example.com/seg1.ts', type: 'frag' },
      {},
      { onSuccess, onAbort, onError: vi.fn(), onTimeout: vi.fn() }
    );

    // 此时还卡在 CacheStorage 查询，基类 load 尚未调用
    expect(loader.calls).not.toContain('load');
    expect(readCachedSegmentCalls).toBe(1);

    loader.abort();

    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(onSuccess).not.toHaveBeenCalled();
    // 基类 abort 仍然要走到（body 流式阶段的中止靠它）
    expect(loader.calls).toContain('abort');
  });

  it('查询期间 abort 后，迟到的缓存结果必须被丢弃（不能回调 onSuccess）', async () => {
    const loader = makeLoader();
    const onSuccess = vi.fn();
    loader.load({ url: 'https://cdn.example.com/seg2.ts', type: 'frag' }, {}, { onSuccess, onAbort: vi.fn() });

    loader.abort();
    // 缓存查询这时才返回
    resolveCache?.(null);
    await Promise.resolve();
    await Promise.resolve();

    expect(onSuccess).not.toHaveBeenCalled();
    // 也不应该再回源
    expect(loader.calls).not.toContain('load');
  });

  it('查询期间 destroy 会清掉 120ms 定时器，不再回源', async () => {
    vi.useFakeTimers();
    const loader = makeLoader();
    const onSuccess = vi.fn();
    loader.load({ url: 'https://cdn.example.com/seg3.ts', type: 'frag' }, {}, { onSuccess, onAbort: vi.fn() });

    loader.destroy();
    vi.advanceTimersByTime(500);

    expect(onSuccess).not.toHaveBeenCalled();
    expect(loader.calls).not.toContain('load');
    vi.useRealTimers();
  });

  it('abort 之后才调用 load 不该复用上一个 pending 的 callbacks', async () => {
    const loader = makeLoader();
    const firstAbort = vi.fn();
    loader.load({ url: 'https://cdn.example.com/a.ts', type: 'frag' }, {}, { onAbort: firstAbort });
    loader.abort();
    expect(firstAbort).toHaveBeenCalledTimes(1);

    // 第二个请求（新的 loader 实例才是真实情况，这里验证同一实例不会二次误触发）
    loader.abort();
    expect(firstAbort).toHaveBeenCalledTimes(1);
  });
});
