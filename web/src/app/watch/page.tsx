'use client';

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { useLiveQuery } from 'dexie-react-hooks';
import { api } from '@/lib/client-api';
const PlayerShell = dynamic(() => import('@/components/player-shell').then((m) => m.PlayerShell), {
  ssr: false,
  loading: () => (
    <div className="w-full h-full flex items-center justify-center">
      <Spinner size="lg" />
    </div>
  ),
});
import { EmptyState, LoadingState, Spinner } from '@/components/states';
import { DesktopWatch, type DesktopPlayerProps } from '@/components/desktop/watch/desktop-watch';
import { SwitchSourceModal } from '@/components/switch-source';
import { SkipMarkPanel } from '@/components/skip-mark-panel';
import { skipMarkKey, validateSegment, type SkipSegment } from '@/lib/skip-marks';
import type { PlayerSkipApi } from '@/components/player-shell';
import { useToast } from '@/components/toast';
import { enqueueDownload, requestShowDownloadManager } from '@/components/download-manager';
import { Icon } from '@/components/icon';
import { Header } from '@/components/header';
import { MobileProjector } from '@/components/holographic/mobile-projector';
import { consumeCinemaLaunchHandoff } from '@/lib/cinema-handoff';
import { useAuth } from '@/components/auth';
import { resolveSource, useAppStore } from '@/lib/store';
import { qualityKey, qualityLabel } from '@/lib/quality';
import { useDesktopMode } from '@/lib/desktop';
import {
  clearProgress,
  progressKeyOf,
  saveProgress,
  updateHistoryProgress,
  upsertHistory,
  db,
} from '@/lib/db';
import { cn, buildWatchUrl } from '@/lib/utils';
import { loadWatchBackupRoutes } from '@/lib/smart-route-picker';

const EPISODE_CHUNK_SIZE = 50;
const AUTO_FAILOVER_KEY = 'qtv-watch-auto-tried-v1';
const AUTO_FAILOVER_TTL = 60 * 60_000;

function readTriedRoutes(title: string): Set<string> {
  try {
    const raw = sessionStorage.getItem(`${AUTO_FAILOVER_KEY}:${title}`);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as { at?: number; keys?: string[] };
    if (!parsed.keys || Date.now() - (parsed.at ?? 0) > AUTO_FAILOVER_TTL) return new Set();
    return new Set(parsed.keys);
  } catch {
    return new Set();
  }
}

function saveTriedRoutes(title: string, keys: Set<string>): void {
  try {
    sessionStorage.setItem(
      `${AUTO_FAILOVER_KEY}:${title}`,
      JSON.stringify({ at: Date.now(), keys: [...keys] })
    );
  } catch {
    /* ignore */
  }
}

type WatchTab = 'episodes' | 'skip' | 'info';

export default function WatchPage() {
  return (
    <Suspense>
      <WatchContent />
    </Suspense>
  );
}

function WatchContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const desktopMode = useDesktopMode();
  const desktop = desktopMode === 'desktop';
  const store = useAppStore();
  const { verified } = useAuth();
  const { toast } = useToast();

  const sourceKey = searchParams.get('source') || '';
  const vodId = searchParams.get('id') || '';
  const directUrl = searchParams.get('url') || '';
  const titleParam = searchParams.get('title') || '';
  const indexParam = parseInt(searchParams.get('index') || '0', 10) || 0;

  const [activeTab, setActiveTab] = useState<WatchTab>('episodes');
  const [reversed, setReversed] = useState(false);
  const [chunkIndex, setChunkIndex] = useState(0);
  const [switchOpen, setSwitchOpen] = useState(false);
  const playerApiRef = useRef<PlayerSkipApi | null>(null);

  const source = resolveSource(store, sourceKey, {
    url: searchParams.get('sourceUrl') || undefined,
    detail: searchParams.get('detail') || undefined,
  });

  const detailQuery = useQuery({
    queryKey: ['detail', sourceKey, vodId, source?.url],
    queryFn: ({ signal }) => api.detail(vodId, source!, signal),
    enabled: Boolean(source && vodId && verified),
    staleTime: 5 * 60_000,
  });

  const episodes = useMemo(() => detailQuery.data?.episodes ?? [], [detailQuery.data]);
  const info = detailQuery.data?.videoInfo;
  const videoTitle = titleParam || info?.title || '未知视频';

  const currentUrl = useMemo(() => {
    if (episodes.length > 0) {
      const idx = Math.min(Math.max(indexParam, 0), episodes.length - 1);
      return episodes[idx] || directUrl;
    }
    return directUrl;
  }, [episodes, indexParam, directUrl]);

  const currentIndex = useMemo(() => {
    if (episodes.length > 0) return Math.min(Math.max(indexParam, 0), episodes.length - 1);
    return indexParam;
  }, [episodes, indexParam]);

  // 当前集变化时，自动切换到对应的 50 集分段
  useEffect(() => {
    setChunkIndex(Math.floor(currentIndex / EPISODE_CHUNK_SIZE));
  }, [currentIndex]);

  // 播放页关闭毛玻璃：Windows 透明窗会禁用视频硬件叠加层，blur 会迫使每帧走软件合成
  useEffect(() => {
    const root = document.documentElement;
    root.classList.add('qtv-watching');
    return () => root.classList.remove('qtv-watching');
  }, []);

  const skipMarkFallback = `${sourceKey}:${vodId || currentUrl}`;
  const markKey = useMemo(
    () => skipMarkKey(videoTitle, skipMarkFallback),
    [videoTitle, skipMarkFallback]
  );
  const skipMark = store.skipMarks[markKey];
  const markedCount = skipMark?.segments.length ?? 0;

  const currentQualityLabel = useMemo(() => {
    if (!sourceKey || !vodId) return null;
    const q = store.qualityMap[qualityKey(sourceKey, vodId)];
    return qualityLabel(q?.height);
  }, [store.qualityMap, sourceKey, vodId]);

  const [pendingStart, setPendingStart] = useState<number | null>(null);
  useEffect(() => setPendingStart(null), [sourceKey, vodId, currentIndex]);

  const goEpisode = useCallback(
    (index: number) => {
      // 手动切集要取消待触发的自动连播：否则 800ms 后旧定时器又切回下一集
      if (autoNextTimer.current) {
        clearTimeout(autoNextTimer.current);
        autoNextTimer.current = null;
      }
      const sp = new URLSearchParams(searchParams.toString());
      sp.set('index', String(index));
      sp.set('url', episodes[index] || directUrl);
      sp.delete('position');
      router.replace(`/watch?${sp.toString()}`, { scroll: false });
    },
    [router, searchParams, episodes, directUrl]
  );

  const getRestorePosition = useCallback(async () => {
    const urlPos = parseInt(searchParams.get('position') || '0', 10) || 0;
    if (urlPos > 0) return urlPos;
    if (!vodId) return 0;
    const entry = await db.progress.get(progressKeyOf(sourceKey, vodId, currentIndex));
    return entry?.position ?? 0;
  }, [searchParams, sourceKey, vodId, currentIndex]);

  useEffect(() => {
    if (!verified || !sourceKey || !currentUrl) return;
    const timer = setTimeout(() => {
      upsertHistory({
        sourceKey,
        sourceUrl: source?.url,
        vodId: vodId || currentUrl,
        title: videoTitle,
        pic: info?.cover,
        episodeIndex: currentIndex,
        totalEpisodes: episodes.length,
        playbackPosition: 0,
        duration: 0,
        timestamp: Date.now(),
      }).catch(() => {});
    }, 1500);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [verified, sourceKey, vodId, currentIndex, videoTitle, currentUrl, info?.cover]);

  const handleProgress = useCallback(
    (position: number, duration: number) => {
      if (vodId) {
        saveProgress(sourceKey, vodId, currentIndex, position, duration).catch(() => {});
        updateHistoryProgress(sourceKey, vodId || currentUrl, position, duration).catch(() => {});
      }
    },
    [sourceKey, vodId, currentIndex, currentUrl]
  );

  const autoNextTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (autoNextTimer.current) clearTimeout(autoNextTimer.current);
  }, []);

  const handleEnded = useCallback(() => {
    if (vodId) clearProgress(sourceKey, vodId, currentIndex).catch(() => {});
    if (store.autoplayNext && currentIndex < episodes.length - 1) {
      autoNextTimer.current = setTimeout(() => goEpisode(currentIndex + 1), 800);
    }
  }, [store.autoplayNext, currentIndex, episodes.length, goEpisode, sourceKey, vodId]);

  const handleRecordSegment = useCallback(
    (segment: SkipSegment) => {
      const duration = playerApiRef.current?.getDuration() ?? 0;
      const existing = useAppStore.getState().skipMarks[markKey]?.segments ?? [];
      const error = validateSegment(segment, duration, existing);
      if (error) {
        toast(error, 'error');
        return;
      }
      useAppStore.getState().setSkipMark(markKey, [...existing, segment]);
      const label =
        segment.type === 'opening' ? '片头结束' : segment.type === 'ending' ? '片尾开始' : '中段片段';
      const hint =
        segment.type === 'middle'
          ? useAppStore.getState().autoSkipSegments
            ? '，命中时将自动跳过'
            : '，命中时显示跳过按钮'
          : '';
      toast(`已记录${label}${hint}`, 'success');
    },
    [markKey, toast]
  );

  // 打点面板需要的实时播放时钟：桌面与移动两个分支共用同一实现
  const getPlayerClock = useCallback(() => {
    const api = playerApiRef.current;
    if (!api) return null;
    return {
      currentTime: api.getCurrentTime(),
      duration: api.getDuration(),
      seek: (s: number) => api.seek(s),
      pause: () => api.pause(),
      isPaused: () => api.isPaused(),
    };
  }, []);

  // 分段计算（超过 40 集时启用 50 集分段胶囊）
  const useChunking = episodes.length > 40;
  const totalChunks = Math.ceil(episodes.length / EPISODE_CHUNK_SIZE);
  const chunks = useMemo(() => {
    if (!useChunking) return [];
    return Array.from({ length: totalChunks }, (_, idx) => {
      const start = idx * EPISODE_CHUNK_SIZE;
      const end = Math.min(episodes.length - 1, start + EPISODE_CHUNK_SIZE - 1);
      return { idx, label: `${start + 1}-${end + 1}`, start, end };
    });
  }, [useChunking, totalChunks, episodes.length]);

  const visibleEpisodes = useMemo(() => {
    const indices = episodes.map((_, i) => i);
    const sliced = useChunking
      ? indices.slice(chunkIndex * EPISODE_CHUNK_SIZE, (chunkIndex + 1) * EPISODE_CHUNK_SIZE)
      : indices;
    return reversed ? [...sliced].reverse() : sliced;
  }, [episodes, useChunking, chunkIndex, reversed]);

  const episodeKey = `${sourceKey}:${vodId}:${currentIndex}`;

  /**
   * 离线缓存命中：下载完成后会把保存位置写进 downloads 表，
   * 这里按「源 + 影片 + 集」找它。命中时播放本机文件，不再走在线地址——
   * 这正是「缓存完了回来看还在走在线线路」的根因。
   */
  const cachedDownload = useLiveQuery(async () => {
    if (!sourceKey || !vodId) return undefined;
    const all = await db.downloads.toArray();
    return all.find(
      (t) => t.status === 'completed' && !!t.filePath && t.episodeKey === episodeKey
    );
  }, [episodeKey]);

  const localPlaybackUrl = cachedDownload?.filePath
    ? `/api/local-file?path=${encodeURIComponent(cachedDownload.filePath)}`
    : null;

  /**
   * 静默兜底：详情失败或播放器致命错误时，从本页搜索时保存的备用线路队列里
   * 取下一条没试过的源无感切换。tried 集合跨页面加载保存在 sessionStorage，
   * 避免多源连续失败时来回跳。
   */
  const autoFailoverRef = useRef(false);
  const tryBackupRoute = useCallback(
    (reason: string) => {
      if (autoFailoverRef.current) return;
      autoFailoverRef.current = true;
      void reason;
      const routes = loadWatchBackupRoutes(videoTitle);
      if (routes.length === 0) return;
      const tried = readTriedRoutes(videoTitle);
      const currentKey = `${sourceKey}:${vodId || currentUrl}`;
      tried.add(currentKey);
      const next = routes.find((r) => {
        const key = `${r.sourceKey}:${r.vodId}`;
        return key !== currentKey && !tried.has(key);
      });
      saveTriedRoutes(videoTitle, tried);
      if (!next) return;
      tried.add(`${next.sourceKey}:${next.vodId}`);
      saveTriedRoutes(videoTitle, tried);
      toast('当前线路不可用，已自动切换至备用线路', 'info');
      router.replace(
        buildWatchUrl({
          sourceKey: next.sourceKey,
          vodId: next.vodId,
          index: currentIndex,
          title: videoTitle,
          sourceUrl: next.sourceUrl,
          detail: next.detail,
        }),
        { scroll: false }
      );
    },
    [videoTitle, sourceKey, vodId, currentUrl, currentIndex, router, toast]
  );

  useEffect(() => {
    if (detailQuery.isError) tryBackupRoute('详情加载失败');
  }, [detailQuery.isError, tryBackupRoute]);

  // 换源/换集成功后必须重置闸门：否则备用源 2 再失败时会直接 return，永远试不到备用源 3+
  useEffect(() => {
    autoFailoverRef.current = false;
  }, [sourceKey, vodId, currentIndex]);

  // 播放器 props 只在这里构造一次：桌面与移动两个分支渲染同一个播放器配置，换源/换集行为一致
  const playerProps: DesktopPlayerProps = {
    url: localPlaybackUrl ?? currentUrl,
    title: videoTitle,
    adFilter: store.adFilter,
    autoplayNext: store.autoplayNext,
    skipMark,
    autoSkipSegments: store.autoSkipSegments,
    volumeBoost: store.volumeBoost,
    miniProgressBar: store.miniProgressBar,
    pendingStart,
    onPendingStart: setPendingStart,
    onPlayerApi: (playerApi) => {
      playerApiRef.current = playerApi;
    },
    onRecordSegment: handleRecordSegment,
    episodeKey: `${sourceKey}:${vodId}:${currentIndex}`,
    nextUrl: currentIndex + 1 < episodes.length ? episodes[currentIndex + 1] : undefined,
    nextEpisodeKey:
      currentIndex + 1 < episodes.length ? `${sourceKey}:${vodId}:${currentIndex + 1}` : undefined,
    getRestorePosition,
    onTimeUpdate: handleProgress,
    onPause: handleProgress,
    onEnded: handleEnded,
    hasPrevEpisode: currentIndex > 0,
    hasNextEpisode: episodes.length > 0 && currentIndex < episodes.length - 1,
    onPrevEpisode: () => goEpisode(currentIndex - 1),
    onNextEpisode: () => goEpisode(currentIndex + 1),
    onQuality: (height: number) => {
      if (!sourceKey || !vodId) return;
      useAppStore.getState().setQuality({
        [qualityKey(sourceKey, vodId)]: { height, from: 'play', timestamp: Date.now() },
      });
    },
    onRequestSwitchSource: (reason) => tryBackupRoute(reason),
  };

  // 环境判定完成前先占位：避免桌面壳首帧按移动端布局挂载一次播放器、随后再重挂（重复拉流）
  if (desktopMode === 'pending') {
    return <div className="min-h-[100dvh] bg-page" />;
  }

  if (!source) {
    const notice = (
      <div className="text-center max-w-md card p-6">
        <h1 className="text-content font-semibold mb-2">未找到对应的点播源</h1>
        <p className="text-sm text-muted mb-4">
          该影片来自点播源「{sourceKey}」，可能已被移除或尚未导入。
        </p>
        <Link href="/" className="btn-primary">
          返回探索首页
        </Link>
      </div>
    );
    // 桌面壳是无边框窗口，标题栏由 Header 提供；这一页没有播放器也要把外壳渲染出来，
    // 否则用户既关不掉窗口也拖不动它。
    if (desktop) {
      return (
        <>
          <div className="desktop-main bg-page">
            <div className="h-full flex items-center justify-center px-4">{notice}</div>
          </div>
          <Header />
        </>
      );
    }
    return (
      <>
        <div className="min-h-screen-safe flex items-center justify-center px-4 pb-[calc(88px_+_env(safe-area-inset-bottom))]">{notice}</div>
        <Header />
      </>
    );
  }

  if (desktop) {
    return (
      <DesktopWatch
        player={playerProps}
        sourceKey={sourceKey}
        vodId={vodId}
        title={videoTitle}
        sourceName={source.name}
        qualityLabel={currentQualityLabel ?? null}
        info={info}
        currentIndex={currentIndex}
        cachedLocal={Boolean(localPlaybackUrl)}
        episodeCount={episodes.length}
        tab={activeTab}
        onTabChange={setActiveTab}
        reversed={reversed}
        onToggleReversed={() => setReversed((v) => !v)}
        chunked={useChunking}
        chunks={chunks}
        chunkIndex={chunkIndex}
        onChunkChange={setChunkIndex}
        visibleEpisodes={visibleEpisodes}
        onSelectEpisode={goEpisode}
        onPrevEpisode={() => goEpisode(currentIndex - 1)}
        onNextEpisode={() => goEpisode(currentIndex + 1)}
        markedCount={markedCount}
        markKey={markKey}
        pendingStart={pendingStart}
        onPendingStart={setPendingStart}
        getPlayerClock={getPlayerClock}
        detailLoading={detailQuery.isLoading}
        detailError={detailQuery.isError}
      />
    );
  }

  return (
    <MobileWatchSurface>
      {({ revealing, setIsPlaying, setIsFullscreen, stageRef }) => (
        <div className="min-h-screen-safe flex flex-col bg-page">
          <div
            ref={stageRef}
            className={cn(
              'qtv-m-stage-coupled relative z-[10] flex-1 flex flex-col',
              revealing && 'qtv-m-watch-emerge'
            )}
          >
            {/* 方案 A 极简顶栏 + 16:9 沉浸影院吸顶区：彻底去除左上返回与右上首页按钮，由底部 Q 放映机轮盘接管 */}
            <div className="sticky top-0 z-40 bg-surface/95 backdrop-blur-xl border-b border-line/60 pt-[env(safe-area-inset-top)]">
              <header className="max-w-5xl mx-auto px-3.5 h-11 flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <h1 className="text-sm font-semibold text-content truncate">{videoTitle}</h1>
                    {currentQualityLabel && (
                      <span className="shrink-0 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-accent/15 text-accent tabular-nums">
                        {currentQualityLabel}
                      </span>
                    )}
                    {localPlaybackUrl && (
                      <span className="shrink-0 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-success/15 text-success">
                        已缓存
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-faint truncate tabular-nums">
                    {source.name}
                    {episodes.length > 0 && ` · 第 ${currentIndex + 1} / ${episodes.length} 集`}
                  </p>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    className="btn-ghost btn-sm !px-2.5 !py-1.5 text-xs"
                    onClick={() => setSwitchOpen(true)}
                  >
                    <Icon name="refresh" className="w-3.5 h-3.5" />
                    <span>换源</span>
                  </button>
                  <button
                    type="button"
                    className="btn-ghost btn-sm !px-2.5 !py-1.5 text-xs"
                    onClick={() => {
                      if (localPlaybackUrl) {
                        requestShowDownloadManager();
                        return;
                      }
                      if (!currentUrl) return;
                      enqueueDownload({
                        url: currentUrl,
                        title: `${videoTitle}${episodes.length > 1 ? ` 第${currentIndex + 1}集` : ''}`,
                        format: 'MP4',
                        episodeKey,
                        sourceKey,
                        vodId,
                        episodeIndex: currentIndex,
                      });
                    }}
                    aria-label={localPlaybackUrl ? '已缓存，打开缓存中心' : '缓存本集'}
                  >
                    <Icon name="download" className="w-3.5 h-3.5" />
                    <span className="sm:inline hidden">{localPlaybackUrl ? '已缓存' : '缓存'}</span>
                  </button>
                </div>
              </header>

              {/* 16:9 播放器容器（底部带微弱受光边缘，承接掌心 Q 向上投射光束） */}
              <div className="max-w-5xl mx-auto w-full bg-black">
                <div className="qtv-m-player-frame aspect-video w-full bg-black overflow-hidden relative">
                  {localPlaybackUrl || currentUrl ? (
                    <PlayerShell
                      {...playerProps}
                      deferPlay={revealing}
                      onPlayStateChange={setIsPlaying}
                      onFullscreenChange={setIsFullscreen}
                    />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center">
                      {detailQuery.isLoading ? (
                        <Spinner size="lg" />
                      ) : (
                        <p className="text-faint text-sm">
                          {detailQuery.isError ? '视频加载失败，请点右上角「换源」重试' : '暂无可用播放地址'}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* 下半屏移动端一体化工作台（底部预留安全内边距，避免末行选集被掌心 Q 晶核遮挡） */}
            <main className="flex-1 max-w-5xl w-full mx-auto px-3.5 pt-3 pb-[calc(96px_+_env(safe-area-inset-bottom))] space-y-3">
        {/* 快捷控制胶囊条：上一集 / 下一集 / 自动连播 / 离线队列 */}
        <div className="flex items-center gap-2 overflow-x-auto hide-scrollbar py-0.5">
          <button
            type="button"
            className="btn-ghost btn-sm shrink-0"
            disabled={currentIndex <= 0}
            onClick={() => goEpisode(currentIndex - 1)}
          >
            <Icon name="chevronLeft" className="w-3.5 h-3.5" />
            上一集
          </button>
          <button
            type="button"
            className="btn-ghost btn-sm shrink-0"
            disabled={episodes.length === 0 || currentIndex >= episodes.length - 1}
            onClick={() => goEpisode(currentIndex + 1)}
          >
            下一集
            <Icon name="chevronRight" className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            className={cn(
              'chip shrink-0 flex items-center gap-1.5 py-1.5 px-3',
              store.autoplayNext ? 'bg-accent/15 text-accent border border-accent/30' : 'text-muted'
            )}
            onClick={() => store.updateSettings({ autoplayNext: !store.autoplayNext })}
          >
            <span className={cn('w-1.5 h-1.5 rounded-full', store.autoplayNext ? 'bg-accent' : 'bg-faint')} />
            自动连播
          </button>
          <button
            type="button"
            className="chip shrink-0 flex items-center gap-1 py-1.5 px-3 text-muted hover:text-content ml-auto"
            onClick={() => requestShowDownloadManager()}
          >
            <Icon name="download" className="w-3.5 h-3.5" />
            下载队列
          </button>
        </div>

        {/* 三栏 Segmented Control：选集 / 片头片尾打点 / 影片简介 */}
        <div className="flex p-1 rounded-xl bg-chip border border-line/60" role="tablist" aria-label="播放工作台">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'episodes'}
            className={cn(
              'flex-1 py-1.5 text-xs font-medium rounded-lg transition-all tabular-nums',
              activeTab === 'episodes' ? 'bg-surface-raised text-accent shadow-sm' : 'text-muted hover:text-content'
            )}
            onClick={() => setActiveTab('episodes')}
          >
            选集 {episodes.length > 0 ? `(${episodes.length})` : ''}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'skip'}
            className={cn(
              'flex-1 py-1.5 text-xs font-medium rounded-lg transition-all tabular-nums',
              activeTab === 'skip' ? 'bg-surface-raised text-accent shadow-sm' : 'text-muted hover:text-content'
            )}
            onClick={() => setActiveTab('skip')}
          >
            跳过片头片尾 {markedCount > 0 ? `(${markedCount})` : ''}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'info'}
            className={cn(
              'flex-1 py-1.5 text-xs font-medium rounded-lg transition-all',
              activeTab === 'info' ? 'bg-surface-raised text-accent shadow-sm' : 'text-muted hover:text-content'
            )}
            onClick={() => setActiveTab('info')}
          >
            影片简介
          </button>
        </div>

        {/* Tab 1: 选集面板（含 50 集分段胶囊与正倒序） */}
        {activeTab === 'episodes' && (
          <section className="card p-3.5 space-y-3 animate-fade-in">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs text-muted">
                当前播放：<span className="text-content font-semibold">第 {currentIndex + 1} 集</span>
              </div>
              {episodes.length > 1 && (
                <button
                  type="button"
                  className="btn-ghost btn-sm !py-1 !px-2.5 text-xs"
                  onClick={() => setReversed((v) => !v)}
                >
                  <Icon
                    name="arrowDown"
                    className={cn('w-3.5 h-3.5 transition-transform', reversed && 'rotate-180')}
                  />
                  {reversed ? '正序排列' : '倒序排列'}
                </button>
              )}
            </div>

            {useChunking && (
              <div className="flex items-center gap-1.5 overflow-x-auto hide-scrollbar pb-1">
                {chunks.map((c) => (
                  <button
                    key={c.idx}
                    type="button"
                    className={cn(
                      'chip shrink-0 tabular-nums',
                      chunkIndex === c.idx
                        ? 'bg-accent/15 text-accent font-semibold border border-accent/30'
                        : 'text-muted hover:text-content'
                    )}
                    onClick={() => setChunkIndex(c.idx)}
                  >
                    {c.label} 集
                  </button>
                ))}
              </div>
            )}

            {episodes.length === 0 ? (
              detailQuery.isLoading ? (
                <LoadingState />
              ) : (
                <EmptyState variant="plain" title={detailQuery.isError ? '获取剧集失败' : '暂无剧集列表'} />
              )
            ) : (
              <div className="grid grid-cols-4 sm:grid-cols-6 md:grid-cols-8 gap-2">
                {visibleEpisodes.map((realIndex) => (
                  <EpisodeButton
                    key={realIndex}
                    index={realIndex}
                    active={realIndex === currentIndex}
                    onClick={() => goEpisode(realIndex)}
                  />
                ))}
              </div>
            )}
          </section>
        )}

        {/* Tab 2: 内嵌式片头/片尾一键打点面板 */}
        {activeTab === 'skip' && (
          <section className="card p-3.5 animate-fade-in">
            <SkipMarkPanel
              open={true}
              inline={true}
              onClose={() => setActiveTab('episodes')}
              markKey={markKey}
              pendingStart={pendingStart}
              onPendingStart={setPendingStart}
              getPlayerClock={getPlayerClock}
            />
          </section>
        )}

        {/* Tab 3: 影片简介与演职员元数据 */}
        {activeTab === 'info' && (
          <section className="card p-4 space-y-3 animate-fade-in">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="chip bg-accent/15 text-accent font-medium">{source.name}</span>
              {info?.typeName && <span className="chip">{info.typeName}</span>}
              {info?.year && <span className="chip tabular-nums">{info.year}</span>}
              {info?.area && <span className="chip">{info.area}</span>}
              {info?.remarks && <span className="chip">{info.remarks}</span>}
            </div>
            {(info?.director || info?.actor) && (
              <div className="space-y-1 text-xs text-muted">
                {info?.director && (
                  <p>
                    <span className="text-faint">导演：</span>
                    {info.director}
                  </p>
                )}
                {info?.actor && (
                  <p>
                    <span className="text-faint">主演：</span>
                    {info.actor}
                  </p>
                )}
              </div>
            )}
            <p className="text-xs text-muted leading-relaxed whitespace-pre-line">
              {info?.desc ? info.desc.replace(/<[^>]+>/g, '').trim() : '暂无详细剧情简介。'}
            </p>
            <div className="pt-2 border-t border-line/60 flex items-center justify-between text-[11px] text-faint">
              <span>全屏手势：双击左右快进退 10s · 长按 3x 倍速 · 左右侧竖滑调光与音量</span>
            </div>
          </section>
        )}
            </main>
          </div>

          {switchOpen && (
            <SwitchSourceModal
              currentTitle={videoTitle}
              currentSourceKey={sourceKey}
              currentVodId={vodId}
              currentIndex={currentIndex}
              onClose={() => setSwitchOpen(false)}
            />
          )}
        </div>
      )}
    </MobileWatchSurface>
  );
}

/** 仅在移动端挂载的放映机衔接与影院暗场壳层（避免在桌面端提前消费跨页衔接令牌） */
function MobileWatchSurface({
  children,
}: {
  children: (ctx: {
    revealing: boolean;
    setIsPlaying: (playing: boolean) => void;
    setIsFullscreen: (fs: boolean) => void;
    stageRef: React.RefObject<HTMLDivElement | null>;
  }) => React.ReactNode;
}) {
  const [isPlaying, setIsPlaying] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [revealing, setRevealing] = useState(() => Boolean(consumeCinemaLaunchHandoff()));
  const stageRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!revealing) return;
    const timer = window.setTimeout(() => setRevealing(false), 580);
    return () => window.clearTimeout(timer);
  }, [revealing]);

  return (
    <>
      {children({ revealing, setIsPlaying, setIsFullscreen, stageRef })}
      <Header hideProjector />
      <MobileProjector
        mode="watch"
        isPlaying={isPlaying}
        fullscreen={isFullscreen}
        entering={revealing}
        stageRef={stageRef}
      />
    </>
  );
}

function EpisodeButton({ index, active, onClick }: { index: number; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      className={cn(
        'btn btn-sm !px-1.5 !py-2 tabular-nums text-xs font-medium rounded-xl',
        active ? 'episode-active shadow-sm' : 'btn-ghost bg-chip/60'
      )}
      onClick={onClick}
    >
      {index + 1}
    </button>
  );
}
