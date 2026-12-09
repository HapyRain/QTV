import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('playback-trace', () => {
  let originalTitle = '';

  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('window', {
      location: { search: '?diag=1' },
      localStorage: { getItem: () => null },
    });
    vi.stubGlobal('document', { title: originalTitle || 'QTV' });
    originalTitle = 'QTV';
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('未开启（没有 ?diag=1 且无 localStorage）时所有方法都是空操作', async () => {
    (globalThis as unknown as { window: unknown }).window = {
      location: { search: '' },
      localStorage: { getItem: () => null },
    };
    const { PlaybackTrace } = await import('./playback-trace');
    const t = new PlaybackTrace();
    expect(t.isEnabled).toBe(false);
    t.reset('test');
    t.mark('x');
    expect(t.dump()).toBe('');
    expect(console.log).not.toHaveBeenCalled();
  });

  it('?diag=1 时记录各节点相对时间并写入 dump', async () => {
    const { PlaybackTrace } = await import('./playback-trace');
    const t = new PlaybackTrace();
    expect(t.isEnabled).toBe(true);

    vi.spyOn(performance, 'now').mockReturnValue(1000);
    t.reset('setupHls direct');
    vi.spyOn(performance, 'now').mockReturnValue(1000);
    t.mark('MANIFEST_PARSED');
    vi.spyOn(performance, 'now').mockReturnValue(4000);
    t.mark('video:canplay');
    vi.spyOn(performance, 'now').mockReturnValue(13000);
    t.mark('video:playing');

    const dump = t.dump();
    expect(dump).toContain('START(setupHls direct)');
    expect(dump).toContain('+0ms');
    expect(dump).toContain('MANIFEST_PARSED');
    // 关键：canplay → playing 之间的 9000ms 能被直接读出来
    expect(dump).toContain('+9000ms');
    expect(dump).toContain('video:playing');
  });

  it('mark 在 reset 之前不产生记录（避免无锚点的时间戳）', async () => {
    const { PlaybackTrace } = await import('./playback-trace');
    const t = new PlaybackTrace();
    t.mark('orphan');
    expect(t.dump()).toBe('');
  });
});
