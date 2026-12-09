'use client';

import dynamic from 'next/dynamic';
import { useEffect, useRef, useState } from 'react';
import { Header } from '@/components/header';
import { WatchProjector } from '@/components/holographic/watch-projector';
import { SwitchSourceModal } from '@/components/switch-source';
import { SkipMarkPanel } from '@/components/skip-mark-panel';
import { EmptyState, LoadingState, Spinner } from '@/components/states';
import { Icon } from '@/components/icon';
import { enqueueDownload, requestShowDownloadManager } from '@/components/download-manager';
import { consumeCinemaLaunchHandoff } from '@/lib/cinema-handoff';
import { cn } from '@/lib/utils';
import type { VideoInfo } from '@/lib/types';

const PlayerShell = dynamic(() => import('@/components/player-shell').then((m) => m.PlayerShell), {
  ssr: false,
  loading: () => (
    <div className="w-full h-full flex items-center justify-center">
      <Spinner size="lg" />
    </div>
  ),
});

/** 播放器实例属性类型直接取自 PlayerShell，桌面端换源/换集时与移动端保持同一份 props */
export type DesktopPlayerProps = React.ComponentProps<typeof PlayerShell>;
export type WatchTab = 'episodes' | 'skip' | 'info';
type PlayerClockGetter = NonNullable<React.ComponentProps<typeof SkipMarkPanel>['getPlayerClock']>;

export interface DesktopWatchProps {
  player: DesktopPlayerProps;
  sourceKey: string;
  vodId: string;
  title: string;
  sourceName: string;
  qualityLabel: string | null;
  info?: VideoInfo;
  currentIndex: number;
  /** 当前集是否已有离线缓存（页面层查库后传入） */
  cachedLocal?: boolean;
  episodeCount: number;
  tab: WatchTab;
  onTabChange: (tab: WatchTab) => void;
  reversed: boolean;
  onToggleReversed: () => void;
  chunked: boolean;
  chunks: { idx: number; label: string }[];
  chunkIndex: number;
  onChunkChange: (index: number) => void;
  visibleEpisodes: number[];
  onSelectEpisode: (index: number) => void;
  onPrevEpisode: () => void;
  onNextEpisode: () => void;
  markedCount: number;
  markKey: string;
  pendingStart: number | null;
  onPendingStart: (start: number | null) => void;
  getPlayerClock: PlayerClockGetter;
  detailLoading: boolean;
  detailError: boolean;
}

/**
 * Windows 桌面宽屏点播页：左侧 16:9 影院播放器 + 右侧 340px 工作台。
 *
 * 状态与副作用（继续观看记录、进度上报、自动连播、片头片尾打点）全部留在 watch/page.tsx，
 * 这里只做渲染，保证桌面/移动两个分支共用同一套数据链路，不存在两套播放逻辑。
 */
export function DesktopWatch({
  player,
  sourceKey,
  vodId,
  title,
  sourceName,
  qualityLabel,
  info,
  currentIndex,
  cachedLocal = false,
  episodeCount,
  tab,
  onTabChange,
  reversed,
  onToggleReversed,
  chunked,
  chunks,
  chunkIndex,
  onChunkChange,
  visibleEpisodes,
  onSelectEpisode,
  onPrevEpisode,
  onNextEpisode,
  markedCount,
  markKey,
  pendingStart,
  onPendingStart,
  getPlayerClock,
  detailLoading,
  detailError,
}: DesktopWatchProps) {
  const [switchOpen, setSwitchOpen] = useState(false);
  const [theater, setTheater] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  // 若从搜索/选集页经「放映机光幕」衔接进入：开光显影期间延迟 play()（HLS 已提前拉流解首帧），680ms 落幕即刻秒播
  const [revealing, setRevealing] = useState(() => Boolean(consumeCinemaLaunchHandoff()));
  const watchStageRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!revealing) return;
    const timer = window.setTimeout(() => setRevealing(false), 680);
    return () => window.clearTimeout(timer);
  }, [revealing]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        target?.isContentEditable ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey
      ) {
        return;
      }
      if (e.key === 't' || e.key === 'T') {
        e.preventDefault();
        setTheater((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div className="desktop-main desktop-watch">
      {/* 处于 z-[10] 中层：被 WatchProjector 的底层深空体积光 (z-[1]) 与前景斜掠柔光 (z-[25]/z-[30]) 前后夹住 */}
      <div
        ref={watchStageRef}
        className={cn(
          'desktop-watch-shell qtv-page-stage qtv-watch-stage-coupled relative z-[10] flex-1 min-h-0 p-4 pt-2',
          revealing && 'qtv-watch-revealing'
        )}
      >
        <div className={cn("desktop-watch-grid grid h-full min-h-0 transition-all duration-300", theater ? "grid-cols-[minmax(0,1fr)_0px] gap-0" : "grid-cols-[minmax(0,1fr)_356px] gap-4")}>
          {/* 左：悬浮圆角影院框（顶部物理受光切边 + 控制条 + 16:9 播放器） */}
          <section
            className={cn(
              'desktop-watch-panel qtv-watch-panel-lit relative flex flex-col min-w-0 min-h-0 overflow-hidden rounded-2xl border border-line/60 bg-surface-raised/60 shadow-2xl',
              revealing && 'qtv-watch-panel-emerge',
              isPlaying && !revealing && 'is-playing-dim'
            )}
          >
            <header className="desktop-watch-header h-12 shrink-0 flex items-center gap-3 px-4 bg-surface/55 border-b border-line/50 backdrop-blur-xl">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <h1 className="text-sm font-semibold text-content truncate">{title}</h1>
                {qualityLabel && (
                  <span className="shrink-0 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-accent/15 text-accent tabular-nums">
                    {qualityLabel}
                  </span>
                )}
              </div>
              <p className="text-[11px] text-faint truncate tabular-nums">
                {sourceName}
                {episodeCount > 0 && ` · 第 ${currentIndex + 1} / ${episodeCount} 集`}
              </p>
            </div>

            <div className="ml-auto flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                className="btn-ghost btn-sm !px-2.5 !py-1.5 text-xs"
                disabled={currentIndex <= 0}
                onClick={onPrevEpisode}
              >
                <Icon name="chevronLeft" className="w-3.5 h-3.5" />
                上一集
              </button>
              <button
                type="button"
                className="btn-ghost btn-sm !px-2.5 !py-1.5 text-xs"
                disabled={episodeCount === 0 || currentIndex >= episodeCount - 1}
                onClick={onNextEpisode}
              >
                下一集
                <Icon name="chevronRight" className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                className="btn-ghost btn-sm !px-2.5 !py-1.5 text-xs"
                onClick={() => setSwitchOpen(true)}
              >
                <Icon name="refresh" className="w-3.5 h-3.5" />
                换源
              </button>
              <button
                type="button"
                className={cn('btn-ghost btn-sm !px-2.5 !py-1.5 text-xs', theater && 'bg-accent/15 text-accent')}
                onClick={() => setTheater((v) => !v)}
                title="影院宽屏模式 (T)"
              >
                {theater ? '退出宽屏' : '宽屏'}
              </button>
              <button
                type="button"
                className="btn-ghost btn-sm !px-2.5 !py-1.5 text-xs"
                aria-label={cachedLocal ? '已缓存，打开缓存中心' : '缓存本集'}
                onClick={() => {
                  if (cachedLocal) {
                    requestShowDownloadManager();
                    return;
                  }
                  if (!player.url) return;
                  enqueueDownload({
                    url: player.url,
                    title: `${title}${episodeCount > 1 ? ` 第${currentIndex + 1}集` : ''}`,
                    format: 'MP4',
                    episodeKey: player.episodeKey,
                    sourceKey,
                    vodId,
                    episodeIndex: currentIndex,
                  });
                }}
              >
                <Icon name="download" className="w-3.5 h-3.5" />
                {cachedLocal ? '已缓存' : '缓存'}
              </button>
            </div>
          </header>

          <div className="desktop-watch-stage flex-1 min-h-0 desk-cinema-stage flex items-center justify-center overflow-hidden">
            <div className="desktop-watch-player-frame relative w-full aspect-video max-h-full bg-black overflow-hidden">
              {player.url ? (
                <PlayerShell
                  {...player}
                  deferPlay={revealing}
                  onPlayStateChange={(playing) => {
                    setIsPlaying(playing);
                    player.onPlayStateChange?.(playing);
                  }}
                  onFullscreenChange={(fs) => {
                    setIsFullscreen(fs);
                    player.onFullscreenChange?.(fs);
                  }}
                />
              ) : (
                <div className="w-full h-full flex items-center justify-center">
                  {detailLoading ? (
                    <Spinner size="lg" />
                  ) : (
                    <p className="text-faint text-sm">
                      {detailError ? '视频加载失败，请点右上角「换源」重试' : '暂无可用播放地址'}
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>
        </section>

        {/* 右：悬浮毛玻璃工作台（选集 / 片头片尾 / 简介），随四套主题切换材质 */}
        <aside
          className={cn(
            'desktop-watch-sidebar card flex flex-col min-h-0 overflow-hidden transition-all duration-300',
            theater ? 'w-0 min-w-0 opacity-0 pointer-events-none border-0' : 'opacity-100',
            revealing && 'qtv-watch-sidebar-emerge'
          )}
        >
          <div className="shrink-0 p-2.5 border-b border-line/60">
            <div className="flex p-1 rounded-xl bg-chip/70 border border-line/60" role="tablist" aria-label="播放工作台">
              <TabButton active={tab === 'episodes'} onClick={() => onTabChange('episodes')}>
                选集 {episodeCount > 0 ? episodeCount : ''}
              </TabButton>
              <TabButton active={tab === 'skip'} onClick={() => onTabChange('skip')}>
                片头片尾 {markedCount > 0 ? markedCount : ''}
              </TabButton>
              <TabButton active={tab === 'info'} onClick={() => onTabChange('info')}>
                简介
              </TabButton>
            </div>
          </div>

          <div className="flex-1 min-h-0 desktop-scroll p-3.5">
            {tab === 'episodes' && (
              <div className="space-y-3 animate-fade-in">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs text-muted">
                    当前播放：<span className="text-content font-semibold">第 {currentIndex + 1} 集</span>
                  </div>
                  {episodeCount > 1 && (
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-muted hover:text-content"
                      onClick={onToggleReversed}
                    >
                      <Icon
                        name="arrowDown"
                        className={cn('w-3 h-3 transition-transform', reversed && 'rotate-180')}
                      />
                      {reversed ? '正序' : '倒序'}
                    </button>
                  )}
                </div>

                {chunked && (
                  <div className="flex flex-wrap gap-1.5">
                    {chunks.map((c) => (
                      <button
                        key={c.idx}
                        type="button"
                        className={cn(
                          'chip tabular-nums',
                          chunkIndex === c.idx
                            ? 'bg-accent/15 text-accent font-semibold border border-accent/30'
                            : 'text-muted hover:text-content'
                        )}
                        onClick={() => onChunkChange(c.idx)}
                      >
                        {c.label} 集
                      </button>
                    ))}
                  </div>
                )}

                {episodeCount === 0 ? (
                  detailLoading ? (
                    <LoadingState />
                  ) : (
                    <EmptyState variant="plain" title={detailError ? '获取剧集失败' : '暂无剧集列表'} />
                  )
                ) : (
                  <div className="grid grid-cols-6 gap-2">
                    {visibleEpisodes.map((realIndex) => (
                      <button
                        key={realIndex}
                        type="button"
                        className={cn(
                          'aspect-square rounded-xl text-xs font-medium tabular-nums transition-colors',
                          realIndex === currentIndex
                            ? 'episode-active shadow-sm'
                            : 'bg-chip/60 text-muted hover:text-content hover:bg-hover'
                        )}
                        onClick={() => onSelectEpisode(realIndex)}
                      >
                        {realIndex + 1}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {tab === 'skip' && (
              <div className="animate-fade-in">
                <SkipMarkPanel
                  open
                  inline
                  onClose={() => onTabChange('episodes')}
                  markKey={markKey}
                  pendingStart={pendingStart}
                  onPendingStart={onPendingStart}
                  getPlayerClock={getPlayerClock}
                />
              </div>
            )}

            {tab === 'info' && (
              <div className="space-y-3 animate-fade-in">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="chip bg-accent/15 text-accent font-medium">{sourceName}</span>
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
              </div>
            )}
          </div>
        </aside>
        </div>
      </div>

      {switchOpen && (
        <SwitchSourceModal
          currentTitle={title}
          currentSourceKey={sourceKey}
          currentVodId={vodId}
          currentIndex={currentIndex}
          onClose={() => setSwitchOpen(false)}
        />
      )}

      <Header hideProjector />
      <WatchProjector
        mode="watch"
        isPlaying={isPlaying}
        fullscreen={isFullscreen}
        entering={revealing}
        stageRef={watchStageRef}
      />
    </div>
  );
}

function TabButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      className={cn(
        'flex-1 py-1.5 text-xs font-medium rounded-lg transition-all tabular-nums',
        active ? 'bg-surface-raised text-accent shadow-sm' : 'text-muted hover:text-content'
      )}
      onClick={onClick}
    >
      {children}
    </button>
  );
}
