'use client';

import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useRouter } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { useLiveQuery } from 'dexie-react-hooks';
import { SmartImage } from '@/components/smart-image';
import { Icon } from '@/components/icon';
import { EmptyState } from '@/components/states';
import { requestShowSettings } from '@/components/header';
import { classifySearchIntent, type EnrichedGroup } from '@/lib/search-intent';
import { runFinalistSelection, saveWatchBackupRoutes, type FinalistRoute } from '@/lib/smart-route-picker';
import { getVideoPrefetcher } from '@/lib/video-prefetcher';
import { useAppStore } from '@/lib/store';
import { db, progressKeyOf } from '@/lib/db';
import { buildWatchUrl, cn } from '@/lib/utils';
import type { SearchResultItem, VideoDetail } from '@/lib/types';
import type { VfxEngineHandle } from './qtv-vfx-engine';

const EP_CHUNK = 50;

function speedVerdictText(sp?: FinalistRoute['speed']): string {
  if (!sp) return '';
  if (sp.verdict === 'smooth') return '流畅';
  if (sp.verdict === 'ok') return '良好';
  if (sp.verdict === 'slow') return '偏慢';
  return '未知';
}

function speedVerdictClass(sp?: FinalistRoute['speed']): string {
  if (!sp) return '';
  if (sp.verdict === 'smooth') return 'text-emerald-500';
  if (sp.verdict === 'ok') return 'text-sky-500';
  if (sp.verdict === 'slow') return 'text-rose-400';
  return 'text-faint';
}

export type SmartSearchPhase = 'gathering' | 'showcase' | 'finalist';

export interface SmartSearchStageHandle {
  /** 若当前停留在选集/竞速详情态（finalist），中止测速并退回选片展台，返回 true；否则返回 false */
  exitFinalist: () => boolean;
}

interface Props {
  query: string;
  list: SearchResultItem[];
  isSearching: boolean;
  searchDone: number;
  searchTotal: number;
  hasSources: boolean;
  mobile?: boolean;
  vfxRef?: React.RefObject<VfxEngineHandle | null>;
  /** 桌面端开播衔接：先执行「页面退入暗场 → 镜头对焦」再推路由，同时提前预热视频流 */
  onLaunchWatch?: (href: string, meta: { title: string }) => void;
  /** 向上同步当前阶段（寻片 / 选片展台 / 选集详情），供顶栏放映机动态决定返回语义 */
  onPhaseChange?: (phase: SmartSearchPhase) => void;
}

/**
 * QTV v2.0.0 统一智能全息寻片舞台（桌面端与移动端共用）：
 * 1. 寻片期（1.5s 冷静攒源 + 3D 光学星盘汇聚）
 * 2. 自适应展台（独苗巨幕 / 多季星环 / 多版本与大 IP 3D 弧形环幕 + 动态筛选气泡）
 * 3. 直通选集（自动挑选最快高清线路 + 局部聚焦确认 + 一键开播 + 备用队列无感兜底）
 */
export const SmartSearchStage = forwardRef<SmartSearchStageHandle, Props>(function SmartSearchStage(
  {
    query,
    list,
    isSearching,
    searchDone,
    searchTotal,
    hasSources,
    mobile = false,
    vfxRef,
    onLaunchWatch,
    onPhaseChange,
  },
  ref
) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const imageProxyMode = useAppStore((s) => s.imageProxyMode);
  const customImageProxy = useAppStore((s) => s.customImageProxy);

  const [phase, setPhase] = useState<'gathering' | 'showcase' | 'finalist'>('gathering');
  const [gatherReady, setGatherReady] = useState(false);
  const [lockedList, setLockedList] = useState<SearchResultItem[]>([]);
  const [seasonIdx, setSeasonIdx] = useState(0);
  const [arcIdx, setArcIdx] = useState(0);
  const [facetCat, setFacetCat] = useState('全部');
  const [facetSub, setFacetSub] = useState('全部');

  // 选集直通态
  const [selectedGroup, setSelectedGroup] = useState<EnrichedGroup | null>(null);
  const [routes, setRoutes] = useState<FinalistRoute[]>([]);
  const [activeRoute, setActiveRoute] = useState<FinalistRoute | null>(null);
  const [detail, setDetail] = useState<VideoDetail | null>(null);
  const [routeLocked, setRouteLocked] = useState(false);
  const [justLocked, setJustLocked] = useState(false);
  const [queuedEpIdx, setQueuedEpIdx] = useState<number | null>(null);
  const [routeDrawerOpen, setRouteDrawerOpen] = useState(false);
  const [finalistFailed, setFinalistFailed] = useState(false);
  const [reversed, setReversed] = useState(false);
  const [epChunk, setEpChunk] = useState(0);

  const listRef = useRef(list);
  listRef.current = list;
  const isSearchingRef = useRef(isSearching);
  isSearchingRef.current = isSearching;
  const swipeStartRef = useRef(0);
  const routePopRef = useRef<HTMLDivElement | null>(null);
  const routeBtnRef = useRef<HTMLButtonElement | null>(null);
  const finalistAbortRef = useRef<AbortController | null>(null);
  const queuedEpIdxRef = useRef<number | null>(null);
  queuedEpIdxRef.current = queuedEpIdx;
  const lockTimerRef = useRef<number | null>(null);
  const autoLaunchTimerRef = useRef<number | null>(null);
  const launchingRef = useRef(false);

  const historyItems = useLiveQuery(() => db.history.orderBy('timestamp').reverse().limit(40).toArray(), []);

  const clearFinalistTimers = useCallback(() => {
    if (lockTimerRef.current !== null) {
      window.clearTimeout(lockTimerRef.current);
      lockTimerRef.current = null;
    }
    if (autoLaunchTimerRef.current !== null) {
      window.clearTimeout(autoLaunchTimerRef.current);
      autoLaunchTimerRef.current = null;
    }
  }, []);

  const phaseRef = useRef<SmartSearchPhase>(phase);
  phaseRef.current = phase;

  useEffect(() => {
    onPhaseChange?.(phase);
  }, [phase, onPhaseChange]);

  useImperativeHandle(
    ref,
    () => ({
      exitFinalist() {
        if (phaseRef.current !== 'finalist') return false;
        finalistAbortRef.current?.abort();
        clearFinalistTimers();
        setQueuedEpIdx(null);
        setRouteDrawerOpen(false);
        setPhase('showcase');
        return true;
      },
    }),
    [clearFinalistTimers]
  );

  // 离开页面时取消仍在进行的详情/测速请求与定时器，避免回调落到已卸载组件上
  useEffect(() => () => {
    finalistAbortRef.current?.abort();
    clearFinalistTimers();
  }, [clearFinalistTimers]);

  // 线路气泡：点外部或按 Escape 收起，不占文档流
  useEffect(() => {
    if (!routeDrawerOpen) return;
    const onDown = (e: Event) => {
      const t = e.target as Node | null;
      if (!t) return;
      if (routePopRef.current?.contains(t) || routeBtnRef.current?.contains(t)) return;
      setRouteDrawerOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setRouteDrawerOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [routeDrawerOpen]);

  // 每次新搜索词重置状态并开启 1.5s 冷静攒源 + 3D 星盘汇聚
  useEffect(() => {
    const vfx = vfxRef?.current;
    finalistAbortRef.current?.abort();
    clearFinalistTimers();
    setSelectedGroup(null);
    setRoutes([]);
    setActiveRoute(null);
    setDetail(null);
    setRouteLocked(false);
    setJustLocked(false);
    setQueuedEpIdx(null);
    setRouteDrawerOpen(false);
    setFinalistFailed(false);
    setSeasonIdx(0);
    setArcIdx(0);
    setFacetCat('全部');
    setFacetSub('全部');

    if (!query || !hasSources) {
      setPhase('showcase');
      vfx?.setAstrolabe(false);
      return;
    }

    // 从播放页左拉返回搜索页时 React Query 缓存已就绪：跳过 1.5s 寻片等待，直接以一次光学色散波秒回展台
    if (!isSearchingRef.current && listRef.current.length > 0) {
      setLockedList(listRef.current);
      setPhase('showcase');
      vfx?.setAstrolabe(false);
      vfx?.fireChromaticWave();
      return;
    }

    setPhase('gathering');
    setGatherReady(false);
    setLockedList([]);
    vfx?.setAstrolabe(true, 2, 0.15);

    // 移动端 900ms / 桌面端 1400ms 冷静攒源窗：到期有结果立刻进展台；
    // 若到期时尚无结果，记 gatherReady=true，之后任意首源一返回即刻零等待切入展台，绝不再被未响应死源锁屏
    const gatherWindowMs = mobile ? 900 : 1400;
    const timer = window.setTimeout(() => {
      setGatherReady(true);
      if (listRef.current.length > 0) {
        setLockedList(listRef.current);
        vfx?.setAstrolabe(false);
        vfx?.fireChromaticWave();
        setPhase('showcase');
      }
    }, gatherWindowMs);

    return () => {
      window.clearTimeout(timer);
      vfx?.setAstrolabe(false);
    };
  }, [query, hasSources, mobile, vfxRef, clearFinalistTimers]);

  // 寻片期实时更新 3D 星盘点亮节点数；全部源完成或攒源窗到期后首结果一到即自动切入展台
  useEffect(() => {
    if (phase !== 'gathering') return;
    const ratio = searchTotal > 0 ? Math.min(1, searchDone / searchTotal) : 0;
    vfxRef?.current?.setAstrolabe(true, Math.max(2, Math.round(ratio * 12)), ratio);

    if (!isSearching || (gatherReady && list.length > 0)) {
      setLockedList(list);
      vfxRef?.current?.setAstrolabe(false);
      if (list.length > 0) vfxRef?.current?.fireChromaticWave();
      setPhase('showcase');
    }
  }, [phase, isSearching, gatherReady, searchDone, searchTotal, list, vfxRef]);

  const effectiveList = lockedList.length > 0 ? lockedList : list;
  const lateExtraCount = Math.max(0, list.length - lockedList.length);

  const intent = useMemo(() => classifySearchIntent(query, effectiveList), [query, effectiveList]);

  // 多季模式：若观看历史命中其中某一季，自动默认选中那一季
  const watchedMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const h of historyItems ?? []) {
      map.set(h.title.trim().toLowerCase(), h.episodeIndex + 1);
    }
    return map;
  }, [historyItems]);

  useEffect(() => {
    if (intent.archetype !== 'multi-season' || intent.primary.length === 0) return;
    const watchedIdx = intent.primary.findIndex((g) => watchedMap.has(g.name.trim().toLowerCase()));
    setSeasonIdx(watchedIdx >= 0 ? watchedIdx : intent.primary.length - 1);
  }, [intent.archetype, intent.primary, watchedMap]);

  // 统一执行跳转播放：立即预热详情缓存 + 首段分片，写入备用队列，再交由放映机做无断层吸入开播
  const launchPlayback = (group: EnrichedGroup, route: FinalistRoute, allRoutes: FinalistRoute[], epIndex: number) => {
    if (launchingRef.current) return;
    launchingRef.current = true;
    clearFinalistTimers();
    finalistAbortRef.current?.abort();

    const backups = allRoutes
      .filter((r) => r.status !== 'failed')
      .map((r) => ({
        sourceKey: r.item.sourceKey,
        sourceName: r.source.name,
        vodId: r.item.vodId,
        sourceUrl: r.source.url,
        detail: r.source.detail,
        qualityText: r.qualityText,
      }));
    saveWatchBackupRoutes(group.name, backups);

    const epCount = route.detail?.episodes?.length ?? 0;
    const safeIdx = epCount > 0 ? Math.min(Math.max(0, epIndex), epCount - 1) : Math.max(0, epIndex);

    // 1) 把竞速阶段已经拉到的详情直接灌入 React Query 缓存：/watch 挂载首帧即可拿到分片地址，省掉一整次详情请求
    if (route.detail) {
      queryClient.setQueryData(
        ['detail', route.item.sourceKey, route.item.vodId, route.source.url],
        route.detail
      );
    }

    // 2) 在放映机吸入动效播放的 ~1.1s 窗口内抢先预热目标集的首段分片（弱网下等效提前 1 秒开拉）
    const episodeUrl = route.detail?.episodes?.[safeIdx];
    if (episodeUrl && !/\.(mp4|m4v|mov)(\?|$)/i.test(episodeUrl)) {
      const epKey = `${route.item.sourceKey}:${route.item.vodId}:${safeIdx}`;
      void db.progress
        .get(progressKeyOf(route.item.sourceKey, route.item.vodId, safeIdx))
        .then((entry) => {
          getVideoPrefetcher().ensure({
            m3u8Url: episodeUrl,
            currentTime: entry?.position ?? 0,
            episodeKey: epKey,
            horizonSeconds: 25,
            concurrency: 1,
          });
        })
        .catch(() => {
          getVideoPrefetcher().ensure({
            m3u8Url: episodeUrl,
            currentTime: 0,
            episodeKey: epKey,
            horizonSeconds: 25,
            concurrency: 1,
          });
        });
    }

    const href = buildWatchUrl({
      sourceKey: route.item.sourceKey,
      vodId: route.item.vodId,
      index: safeIdx,
      title: group.name,
      sourceUrl: route.source.url,
      detail: route.source.detail,
    });

    if (onLaunchWatch && !mobile) {
      onLaunchWatch(href, { title: group.name });
    } else {
      router.push(href);
    }
  };

  // 进入选集直通态：自动择优测速 + 一体化光学锁焦
  const enterFinalist = (group: EnrichedGroup) => {
    finalistAbortRef.current?.abort();
    clearFinalistTimers();
    const ctrl = new AbortController();
    finalistAbortRef.current = ctrl;

    setSelectedGroup(group);
    setPhase('finalist');
    setRoutes([]);
    setActiveRoute(null);
    setDetail(null);
    setRouteLocked(false);
    setJustLocked(false);
    setQueuedEpIdx(null);
    setRouteDrawerOpen(false);
    setFinalistFailed(false);
    setReversed(false);
    setEpChunk(0);
    vfxRef?.current?.fireChromaticWave();

    void runFinalistSelection(group.items, {
      signal: ctrl.signal,
      onFirstDetail: (d) => {
        // 只先渲染简介与选集，不把「最先返回详情」的源设为默认线路，等实测速度后再锁定
        setDetail((prev) => prev ?? d);
      },
      onUpdate: (nextRoutes) => {
        setRoutes([...nextRoutes]);
      },
      onWinner: (winner, ordered) => {
        if (ctrl.signal.aborted) return;
        setRoutes([...ordered]);
        setActiveRoute(winner);
        if (winner.detail) setDetail(winner.detail);
        setRouteLocked(true);
        setJustLocked(true);
        lockTimerRef.current = window.setTimeout(() => {
          lockTimerRef.current = null;
          setJustLocked(false);
        }, 950);

        // 若用户在测速期间已点击预约某集/开播：留 220ms 展示锁定光晕后自动直通开播
        const pendingEp = queuedEpIdxRef.current;
        if (pendingEp !== null) {
          autoLaunchTimerRef.current = window.setTimeout(() => {
            autoLaunchTimerRef.current = null;
            if (ctrl.signal.aborted || queuedEpIdxRef.current === null) return;
            launchPlayback(group, winner, ordered, pendingEp);
          }, 220);
        }
      },
    }).then(({ winner }) => {
      if (!winner && !ctrl.signal.aborted) {
        setQueuedEpIdx(null);
        setFinalistFailed(true);
      }
    }).catch(() => {
      if (!ctrl.signal.aborted) {
        setQueuedEpIdx(null);
        setFinalistFailed(true);
      }
    });
  };

  // 手动切换线路：立即中止后台测速防止被 onWinner 覆盖；若已预约开播则直接启播
  const selectRouteManually = (r: FinalistRoute) => {
    if (!selectedGroup || !r.detail || r.status === 'failed') return;
    finalistAbortRef.current?.abort();
    clearFinalistTimers();
    setActiveRoute(r);
    setDetail(r.detail);
    setRouteLocked(true);
    setJustLocked(true);
    setRouteDrawerOpen(false);
    lockTimerRef.current = window.setTimeout(() => {
      lockTimerRef.current = null;
      setJustLocked(false);
    }, 950);
    const pendingEp = queuedEpIdxRef.current;
    if (pendingEp !== null) {
      launchPlayback(selectedGroup, r, routes, pendingEp);
    }
  };

  const playEpisode = (epIndex: number, opts?: { toggleArm?: boolean }) => {
    if (!selectedGroup) return;
    // 测速尚未锁定：不弹生硬 toast 拒绝，直接切换为「预约开播」并与左侧启动主按钮联动
    if (!routeLocked || !activeRoute) {
      if (opts?.toggleArm && queuedEpIdxRef.current === epIndex) {
        setQueuedEpIdx(null);
      } else {
        setQueuedEpIdx(epIndex);
      }
      return;
    }
    launchPlayback(selectedGroup, activeRoute, routes, epIndex);
  };

  if (!hasSources) {
    return (
      <EmptyState
        icon="link"
        title="先添加片源即可开看"
        description="添加点播源或导入订阅链接后，搜片会自动为你挑好最快画质"
        action={
          <button type="button" className="btn-primary btn-sm" onClick={() => requestShowSettings('sources')}>
            去添加片源
          </button>
        }
      />
    );
  }

  // 第一幕：3D 光学星盘寻片播报（克制、自然、零技术黑话）
  if (phase === 'gathering') {
    const pct = searchTotal > 0 ? Math.min(100, Math.round((searchDone / searchTotal) * 100)) : 20;
    return (
      <div className={cn('flex flex-col items-center justify-end text-center pointer-events-none', mobile ? 'min-h-[54dvh] pb-10' : 'min-h-[62vh] pb-14')}>
        <div className="text-base font-extrabold text-content mb-1.5">
          {list.length > 0 ? `已找到「${query}」相关内容，正在整理最佳画质…` : `正在寻找「${query}」…`}
        </div>
        <div className="text-xs text-muted">
          已完成 {searchDone} / {searchTotal} 个片源
        </div>
        <div className="w-64 max-w-[78%] h-1 rounded-full bg-chip/70 overflow-hidden mt-3.5">
          <div
            className="h-full rounded-full bg-accent transition-[width] duration-300"
            style={{ width: `${Math.max(14, pct)}%` }}
          />
        </div>
      </div>
    );
  }

  // 空结果
  if (phase === 'showcase' && intent.primary.length === 0) {
    return (
      <EmptyState
        icon="search"
        title="没有找到相关影片"
        description="可以换个简短片名试试，或补充更多点播源"
      />
    );
  }

  // 第三幕：直通选集与一体化全息放映启动台（海报光学扫描 + 变形启动主按钮 + 实时竞速信号矩阵）
  if (phase === 'finalist' && selectedGroup) {
    const episodes = detail?.episodes ?? [];
    const totalEps = episodes.length;
    const watchedEp = watchedMap.get(selectedGroup.name.trim().toLowerCase());
    const startIdx = watchedEp && watchedEp <= totalEps ? watchedEp - 1 : 0;

    const indexed = episodes.map((_, i) => i);
    const orderedIdx = reversed ? [...indexed].reverse() : indexed;
    const chunkCount = Math.ceil(orderedIdx.length / EP_CHUNK);
    const visibleEps = orderedIdx.slice(epChunk * EP_CHUNK, (epChunk + 1) * EP_CHUNK);

    const finalistPool = routes.slice(0, 4);
    const probingTotal = Math.max(finalistPool.length, 1);
    const settledCount = finalistPool.filter((r) => r.status === 'failed' || Boolean(r.speed)).length;
    const probeProgress = routeLocked
      ? 1
      : Math.min(0.92, Math.max(0.14, (settledCount + (detail ? 0.35 : 0)) / (probingTotal + 0.35)));

    const leadingRoute = !routeLocked
      ? routes
          .filter((r) => r.status !== 'failed' && r.detail && r.speed)
          .sort((a, b) => b.score - a.score)[0] ?? null
      : null;

    const routeSpeed = activeRoute?.speed ? speedVerdictText(activeRoute.speed) : '';
    const activeMetaParts = activeRoute
      ? [activeRoute.source.name, activeRoute.qualityText, routeSpeed].filter(Boolean)
      : [];
    const armedTargetLabel =
      queuedEpIdx !== null
        ? totalEps === 1
          ? '正片'
          : `第 ${queuedEpIdx + 1} 集`
        : watchedEp
          ? `第 ${watchedEp} 集`
          : totalEps > 1
            ? '第 1 集'
            : '正片';
    const isArmed = !routeLocked && queuedEpIdx !== null;

    if (finalistFailed && !detail) {
      return (
        <div className="max-w-xl mx-auto qtv-panel-enter">
          <EmptyState
            icon="link"
            title="这部片暂时没有可用线路"
            description="所有线路都没能取到选集，可以返回换一部，或在片源管理里补充更多点播源"
            action={
              <button type="button" className="btn-primary btn-sm" onClick={() => setPhase('showcase')}>
                返回选片
              </button>
            }
          />
        </div>
      );
    }

    return (
      <div className="max-w-4xl mx-auto space-y-3.5 qtv-panel-enter">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => {
              finalistAbortRef.current?.abort();
              clearFinalistTimers();
              setQueuedEpIdx(null);
              setPhase('showcase');
            }}
            className="pressable inline-flex items-center gap-1 rounded-full border border-line/70 bg-card/85 px-3 py-1.5 text-xs font-semibold text-muted hover:text-content backdrop-blur-xl"
          >
            <Icon name="chevronLeft" className="w-3.5 h-3.5" />
            返回选片
          </button>
        </div>

        <div className={cn('grid gap-4 items-start', mobile ? 'grid-cols-1' : 'grid-cols-[308px_1fr]')}>
          {/* 左侧：光学取景海报 + 变形放映启动主按钮（状态与行动二合一，零重复） */}
          <div className="card p-4 space-y-3.5">
            <div className={cn('flex gap-3.5', mobile ? 'flex-row items-stretch' : 'flex-col items-center text-center')}>
              <div
                className={cn(
                  'qtv-poster-lens relative shrink-0 rounded-2xl overflow-hidden bg-chip shadow-lg',
                  !routeLocked && 'is-probing',
                  isArmed && 'is-armed',
                  justLocked && 'just-locked',
                  mobile ? 'w-[96px] h-[138px]' : 'w-[188px] aspect-[2/3]'
                )}
              >
                {selectedGroup.pic ? (
                  <SmartImage
                    url={selectedGroup.pic}
                    mode={imageProxyMode}
                    customProxy={customImageProxy}
                    alt={selectedGroup.name}
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <div className="w-full h-full flex items-center justify-center">
                    <Icon name="play" className="w-7 h-7 text-faint" />
                  </div>
                )}

                {/* 寻源期：电影镜头四角准星 + 光学扫描面；锁焦瞬间向内收敛后淡出 */}
                {(!routeLocked || justLocked) && (
                  <div className={cn('qtv-lens-overlay', routeLocked && 'is-locking')} aria-hidden>
                    <i className="qtv-lens-corner tl" />
                    <i className="qtv-lens-corner tr" />
                    <i className="qtv-lens-corner bl" />
                    <i className="qtv-lens-corner br" />
                    {!routeLocked && <span className="qtv-lens-beam" />}
                  </div>
                )}

                {/* 海报底部光学状态徽标：测速期展示领先源/进度，锁定后展示最终画质与流畅度 */}
                {!routeLocked ? (
                  <div className="qtv-poster-hud" aria-hidden>
                    <span className="qtv-poster-hud-dot" />
                    <span className="truncate num">
                      {mobile
                        ? `${settledCount}/${probingTotal}`
                        : leadingRoute
                          ? `领先 · ${leadingRoute.qualityText || leadingRoute.source.name}`
                          : `光学择优 ${settledCount}/${probingTotal}`}
                    </span>
                  </div>
                ) : (
                  activeRoute && (activeRoute.qualityText || routeSpeed) && (
                    <div className="qtv-poster-hud is-locked">
                      <Icon name="bolt" className="w-2.5 h-2.5 shrink-0 text-emerald-400" />
                      <span className="truncate">
                        {[activeRoute.qualityText, routeSpeed].filter(Boolean).join(' · ')}
                      </span>
                    </div>
                  )
                )}
              </div>

              <div className="min-w-0 flex-1 flex flex-col justify-center gap-1.5">
                <h2 className={cn('font-extrabold text-content leading-snug', mobile ? 'text-base' : 'text-xl')}>
                  {selectedGroup.name}
                </h2>
                <div className="text-xs text-muted truncate">
                  {[selectedGroup.year, selectedGroup.area, selectedGroup.category].filter(Boolean).join(' · ')}
                </div>
                {detail?.videoInfo.desc && (
                  <p className={cn('text-xs text-muted leading-relaxed', mobile ? 'line-clamp-2' : 'line-clamp-3')}>
                    {detail.videoInfo.desc.replace(/<[^>]+>/g, '').trim()}
                  </p>
                )}
              </div>
            </div>

            {/* 一体化放映启动主按钮：
                1. 测速中：光学充能进度按钮（真实进度），点击直接「预约开播」而非弹 toast 拒绝；
                2. 已预约：亮起锁焦脉冲，显示预约集数，优选锁定后 220ms 自动直通播放（再点可取消）；
                3. 已锁定：形变为实心高光放映按钮，次行展示锁定的源名/画质/流畅度。 */}
            <button
              type="button"
              disabled={!routeLocked && totalEps === 0 && routes.length === 0}
              onClick={() => {
                if (isArmed) {
                  setQueuedEpIdx(null);
                  return;
                }
                playEpisode(startIdx, { toggleArm: true });
              }}
              style={{ '--qtv-charge': `${Math.round(probeProgress * 100)}%` } as CSSProperties}
              className={cn(
                'qtv-launch-btn pressable w-full',
                routeLocked ? 'is-ready' : isArmed ? 'is-armed' : 'is-probing',
                justLocked && 'just-locked'
              )}
              aria-live="polite"
            >
              {!routeLocked && <span className="qtv-launch-fill" aria-hidden />}
              {!routeLocked && <span className="qtv-launch-sheen" aria-hidden />}
              <span className="qtv-launch-inner">
                <span className="qtv-launch-icon" aria-hidden>
                  {routeLocked ? (
                    <Icon name="play" className="w-4 h-4" />
                  ) : isArmed ? (
                    <Icon name="bolt" className="w-4 h-4" />
                  ) : (
                    <Icon name="sparkles" className="w-4 h-4" />
                  )}
                </span>
                <span className="qtv-launch-copy">
                  <span className="qtv-launch-title">
                    {routeLocked
                      ? watchedEp
                        ? `继续观看 第 ${watchedEp} 集`
                        : totalEps > 1
                          ? '立即播放 第 1 集'
                          : '立即播放'
                      : isArmed
                        ? `已预约 ${armedTargetLabel} · 就绪即播`
                        : `正在优选最佳片源 (${settledCount}/${probingTotal})`}
                  </span>
                  <span className="qtv-launch-sub">
                    {routeLocked
                      ? activeMetaParts.join(' · ') || '已就绪，点击立即进入放映'
                      : isArmed
                        ? leadingRoute
                          ? `当前领先 ${leadingRoute.source.name} · 点击可取消预约`
                          : '锁定最快线路后自动起播 · 点击取消'
                        : totalEps > 0
                          ? `点此或右侧选集可预约「${armedTargetLabel}」自动开播`
                          : '正在并行拉取剧集并实测清晰度与网速…'}
                  </span>
                </span>
                {isArmed && (
                  <span className="qtv-launch-cancel" aria-hidden>
                    <Icon name="close" className="w-3.5 h-3.5" />
                  </span>
                )}
              </span>
            </button>
          </div>

          {/* 右侧：选集矩阵 + 右上角实时竞速信号节点 / 线路切换器 */}
          <div className="card p-4 space-y-3 overflow-visible">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2">
                <span className="text-sm font-extrabold text-content">
                  {totalEps > 0 ? `选集 · 共 ${totalEps} 集` : '正在加载选集…'}
                </span>
                {totalEps > 1 && (
                  <button
                    type="button"
                    onClick={() => {
                      setReversed((v) => !v);
                      setEpChunk(0);
                    }}
                    className="pressable rounded-full bg-chip/70 px-2.5 py-0.5 text-[11px] font-medium text-muted hover:text-content"
                  >
                    {reversed ? '正序' : '倒序'}
                  </button>
                )}
              </div>

              {/* 线路竞速节点 / 切换胶囊：不再重复左侧文案，测速期展示 4 路实时光点矩阵，锁定后展示线路切换 */}
              <div className="relative shrink-0">
                <button
                  ref={routeBtnRef}
                  type="button"
                  aria-haspopup="menu"
                  aria-expanded={routeDrawerOpen}
                  onClick={() => setRouteDrawerOpen((v) => !v)}
                  className={cn(
                    'qtv-route-whisper pressable inline-flex max-w-[62vw] items-center gap-2 rounded-full border px-2.5 py-1 text-[11px] font-semibold transition-colors',
                    routeLocked
                      ? 'border-emerald-500/45 bg-emerald-500/12 text-emerald-500 hover:bg-emerald-500/18'
                      : 'border-line/70 bg-chip/70 text-muted hover:text-content hover:border-accent/50',
                    justLocked && 'just-locked'
                  )}
                >
                  {!routeLocked ? (
                    <>
                      <span className="qtv-route-nodes" aria-hidden>
                        {(finalistPool.length > 0 ? finalistPool : [null, null, null]).map((r, i) => {
                          const nodeClass = !r
                            ? 'is-pending'
                            : r.status === 'failed'
                              ? 'is-failed'
                              : r.speed?.verdict === 'smooth'
                                ? 'is-smooth'
                                : r.speed?.verdict === 'ok'
                                  ? 'is-ok'
                                  : r.speed?.verdict === 'slow'
                                    ? 'is-slow'
                                    : 'is-pending';
                          return <i key={i} className={nodeClass} />;
                        })}
                      </span>
                      <span className="truncate num">
                        {routes.length > 0 ? `线路竞速 ${settledCount}/${probingTotal}` : '扫描线路'}
                      </span>
                    </>
                  ) : (
                    <>
                      <span className="w-1.5 h-1.5 shrink-0 rounded-full bg-current" />
                      <span className="truncate">
                        {activeRoute ? `切线 · ${activeRoute.source.name}` : '切换线路'}
                      </span>
                    </>
                  )}
                  <Icon name="chevronDown" className={cn('w-3 h-3 shrink-0 transition-transform', routeDrawerOpen && 'rotate-180')} />
                </button>

                {/* 锚定在胶囊正下方的右对齐悬浮气泡：展开实时展示全部候选测速结果，点任意就绪源立刻锁定 */}
                {routeDrawerOpen && routes.length > 0 && (
                  <div
                    ref={routePopRef}
                    role="menu"
                    aria-label="切换播放线路"
                    className="qtv-drawer-panel qtv-panel-enter absolute right-0 top-full z-30 mt-2 max-h-[min(60vh,320px)] w-max min-w-[236px] max-w-[296px] space-y-1 overflow-y-auto p-2 shadow-2xl"
                  >
                    <div className="flex items-center justify-between px-3 pb-1.5 pt-0.5 text-[10px] font-semibold tracking-wider text-faint">
                      <span>{routeLocked ? '切换播放线路' : '实时竞速 · 点击直接选用'}</span>
                      <span className="num">{routes.length} 路</span>
                    </div>
                    {routes.map((r) => {
                      const isCur = activeRoute?.item.sourceKey === r.item.sourceKey && activeRoute?.item.vodId === r.item.vodId;
                      const unavailable = r.status === 'failed' || !r.detail;
                      const speedText = speedVerdictText(r.speed);
                      const latencyText = r.speed?.ms ? `${Math.round(r.speed.ms)}ms` : '';
                      const metaText = r.status === 'failed'
                        ? '失败'
                        : r.speed
                          ? [r.qualityText, latencyText].filter(Boolean).join(' ')
                          : r.detail
                            ? '测速中'
                            : '待测';
                      return (
                        <button
                          key={`${r.item.sourceKey}_${r.item.vodId}`}
                          type="button"
                          role="menuitem"
                          disabled={unavailable}
                          onClick={() => selectRouteManually(r)}
                          className={cn(
                            'qtv-drawer-item w-full !justify-between gap-2 text-left text-[11px] font-semibold',
                            isCur && 'active',
                            unavailable && 'pointer-events-none opacity-45'
                          )}
                        >
                          <span className={cn('min-w-0 truncate', r.status === 'failed' && 'line-through')}>
                            {r.source.name}
                          </span>
                          <span className="flex shrink-0 items-center gap-1.5">
                            {speedText && (
                              <span className={cn('text-[10px] font-semibold', speedVerdictClass(r.speed))}>
                                {speedText}
                              </span>
                            )}
                            {metaText && (
                              <span className="font-mono text-[10px] font-normal text-faint num">{metaText}</span>
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            {/* 长剧每 50 集分段胶囊 */}
            {chunkCount > 1 && (
              <div className="flex gap-1.5 overflow-x-auto hide-scrollbar pb-0.5">
                {Array.from({ length: chunkCount }, (_, ci) => {
                  const start = ci * EP_CHUNK + 1;
                  const end = Math.min(totalEps, (ci + 1) * EP_CHUNK);
                  return (
                    <button
                      key={ci}
                      type="button"
                      onClick={() => setEpChunk(ci)}
                      className={cn(
                        'pressable shrink-0 rounded-full px-2.5 py-1 text-[11px] font-semibold',
                        epChunk === ci ? 'bg-accent text-on-accent' : 'bg-chip/70 text-muted'
                      )}
                    >
                      {start}–{end}
                    </button>
                  );
                })}
              </div>
            )}

            {/* 选集按钮网格：测速中点击直接标记「待播」并与左侧主按钮双向联动 */}
            {totalEps > 0 ? (
              <div className={cn('grid gap-2', mobile ? 'grid-cols-3' : 'grid-cols-4 sm:grid-cols-6')}>
                {visibleEps.map((epIdx) => {
                  const isEpArmed = !routeLocked && queuedEpIdx === epIdx;
                  const isCurrentDefault = epIdx === startIdx && (!isArmed || isEpArmed);
                  return (
                    <button
                      key={epIdx}
                      type="button"
                      onClick={() => playEpisode(epIdx, { toggleArm: true })}
                      className={cn(
                        'pressable relative rounded-xl border py-2.5 px-1.5 text-xs font-bold transition-all',
                        isEpArmed
                          ? 'qtv-ep-armed border-accent bg-accent text-on-accent shadow-md'
                          : isCurrentDefault
                            ? 'border-transparent bg-accent text-on-accent shadow-sm'
                            : 'border-line/60 bg-chip/55 text-content hover:border-accent hover:text-accent'
                      )}
                    >
                      <span>{totalEps === 1 ? '正片' : `第 ${epIdx + 1} 集`}</span>
                      {isEpArmed && (
                        <span className="qtv-ep-armed-tag" aria-hidden>
                          待播
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="grid grid-cols-4 gap-2 py-2">
                {Array.from({ length: 8 }, (_, i) => (
                  <div key={i} className="h-9 rounded-xl skeleton" />
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  // 第二幕 A：独苗巨幕 & 同名多季星环
  if (intent.archetype === 'single' || intent.archetype === 'multi-season') {
    const isMulti = intent.archetype === 'multi-season';
    const current = isMulti ? intent.primary[Math.min(seasonIdx, intent.primary.length - 1)] : intent.primary[0];
    const watchedEp = watchedMap.get(current.name.trim().toLowerCase());

    return (
      <div className="qtv-monolith-wrap max-w-3xl mx-auto space-y-4 qtv-panel-enter">
        {isMulti && (
          <div className="flex items-center justify-center gap-2 flex-wrap">
            {intent.primary.map((s, idx) => {
              const sWatched = watchedMap.get(s.name.trim().toLowerCase());
              return (
                <button
                  key={s.key}
                  type="button"
                  onClick={() => {
                    setSeasonIdx(idx);
                    vfxRef?.current?.fireChromaticWave();
                  }}
                  className={cn(
                    'pressable inline-flex items-center gap-1.5 rounded-full border px-3.5 py-1.5 text-xs font-bold backdrop-blur-xl',
                    idx === seasonIdx
                      ? 'border-accent bg-accent/18 text-accent shadow-sm'
                      : 'border-line/70 bg-card/80 text-muted hover:text-content'
                  )}
                >
                  <span>{s.seasonLabel || s.name}</span>
                  {sWatched && (
                    <span className="rounded-full bg-accent px-1.5 py-0.5 text-[10px] text-on-accent">
                      看到第 {sWatched} 集
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        <div
          className={cn(
            'card relative overflow-hidden p-5 sm:p-7 grid gap-6 items-center',
            mobile ? 'grid-cols-1 text-center' : 'grid-cols-[220px_1fr]'
          )}
        >
          <div
            className={cn(
              'relative aspect-[2/3] rounded-2xl overflow-hidden bg-chip shadow-xl',
              mobile ? 'w-[168px] mx-auto' : 'w-full'
            )}
          >
            {current.pic ? (
              <SmartImage
                url={current.pic}
                mode={imageProxyMode}
                customProxy={customImageProxy}
                alt={current.name}
                className="w-full h-full object-cover"
              />
            ) : (
              <div className="w-full h-full flex items-center justify-center">
                <Icon name="play" className="w-9 h-9 text-faint" />
              </div>
            )}
            <span className="absolute top-2.5 left-2.5 rounded-full bg-black/65 backdrop-blur-md px-2.5 py-0.5 text-[10.5px] font-bold text-white">
              {current.items.length} 条线路
            </span>
          </div>

          <div className={cn('space-y-3', mobile && 'flex flex-col items-center')}>
            <div className="inline-flex items-center gap-1.5 text-[11px] font-bold tracking-wider text-accent">
              <span className="w-1.5 h-1.5 rounded-full bg-accent" />
              <span>{isMulti ? '系列多季' : '猜你想看'}</span>
            </div>
            <h2 className={cn('font-black text-content tracking-tight', mobile ? 'text-xl' : 'text-3xl')}>
              {current.name}
            </h2>
            <div className={cn('flex flex-wrap gap-1.5', mobile && 'justify-center')}>
              {current.year && <span className="chip !py-0.5 !text-[11px]">{current.year}</span>}
              <span className="chip !py-0.5 !text-[11px]">{current.category}</span>
              {current.area && <span className="chip !py-0.5 !text-[11px]">{current.area}</span>}
              {current.remarks && <span className="chip !py-0.5 !text-[11px] text-accent">{current.remarks}</span>}
            </div>
            <div className="pt-1 flex items-center gap-2.5 flex-wrap">
              <button type="button" onClick={() => enterFinalist(current)} className="btn-primary !px-6 !py-2.5 text-sm">
                <Icon name="play" className="w-4 h-4" />
                {watchedEp ? `继续第 ${watchedEp} 集` : '就是这部 · 立即选集'}
              </button>
            </div>
          </div>
        </div>

        {lateExtraCount > 0 && (
          <div className="text-center">
            <button
              type="button"
              onClick={() => setLockedList(list)}
              className="pressable inline-flex items-center gap-1.5 rounded-full border border-dashed border-accent/50 bg-accent/10 px-4 py-1.5 text-xs font-semibold text-accent"
            >
              发现新增 {lateExtraCount} 条片源 · 点击更新
            </button>
          </div>
        )}
      </div>
    );
  }

  // 第二幕 B：新老对比（2–3 部）& 大 IP 合集（≥4 部）→ 3D 弧形聚光灯环幕 + 单行横向筛选气泡
  const filteredArc = intent.primary.filter((g) => {
    const okCat = facetCat === '全部' || g.category === facetCat;
    const okSub = facetSub === '全部' || g.eraLabel === facetSub || g.subSeries === facetSub;
    return okCat && okSub;
  });
  const safeArcIdx = filteredArc.length > 0 ? Math.min(arcIdx, filteredArc.length - 1) : 0;
  const focused = filteredArc[safeArcIdx];
  const moveArc = (delta: number) => {
    if (filteredArc.length <= 1) return;
    setArcIdx((prev) => (prev + delta + filteredArc.length) % filteredArc.length);
  };

  return (
    <div className="max-w-5xl mx-auto space-y-3 qtv-panel-enter">
      {/* 动态筛选气泡条（大 IP 自动出现，移动端单行横滑不折行） */}
      {(intent.categories.length > 0 || intent.subFacets.length > 0) && (
        <div className="card p-3 space-y-2">
          {intent.categories.length > 0 && (
            <div className="flex items-center gap-1.5 overflow-x-auto hide-scrollbar">
              <span className="text-[11px] font-bold text-faint shrink-0 w-9">分类</span>
              {intent.categories.map((c) => (
                <button
                  key={c.label}
                  type="button"
                  onClick={() => {
                    setFacetCat(c.label);
                    setArcIdx(0);
                  }}
                  className={cn(
                    'pressable shrink-0 whitespace-nowrap rounded-full px-3 py-1 text-xs font-semibold',
                    facetCat === c.label ? 'bg-accent text-on-accent' : 'bg-chip/70 text-muted hover:text-content'
                  )}
                >
                  {c.label} {c.count}
                </button>
              ))}
            </div>
          )}
          {intent.subFacets.length > 0 && (
            <div className="flex items-center gap-1.5 overflow-x-auto hide-scrollbar">
              <span className="text-[11px] font-bold text-faint shrink-0 w-9">筛选</span>
              {intent.subFacets.map((f) => (
                <button
                  key={f.label}
                  type="button"
                  onClick={() => {
                    setFacetSub(f.label);
                    setArcIdx(0);
                  }}
                  className={cn(
                    'pressable shrink-0 whitespace-nowrap rounded-full px-3 py-1 text-xs font-semibold',
                    facetSub === f.label ? 'bg-accent text-on-accent' : 'bg-chip/70 text-muted hover:text-content'
                  )}
                >
                  {f.label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 3D 空间弧形环幕展台 */}
      {filteredArc.length > 0 && focused ? (
        <>
          <div
            className={cn('qtv-arc-viewport relative flex items-center justify-center select-none', mobile ? 'h-[296px]' : 'h-[372px]')}
            onPointerDown={(e) => {
              swipeStartRef.current = e.clientX;
            }}
            onPointerUp={(e) => {
              const dx = e.clientX - swipeStartRef.current;
              if (Math.abs(dx) > 40) moveArc(dx < 0 ? 1 : -1);
            }}
          >
            {filteredArc.length > 1 && (
              <>
                <button
                  type="button"
                  onClick={() => moveArc(-1)}
                  aria-label="上一部"
                  className="pressable absolute left-1 sm:left-3 z-30 w-9 h-9 rounded-full border border-line/70 bg-card/90 backdrop-blur-xl flex items-center justify-center text-content hover:border-accent"
                >
                  <Icon name="chevronLeft" className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => moveArc(1)}
                  aria-label="下一部"
                  className="pressable absolute right-1 sm:right-3 z-30 w-9 h-9 rounded-full border border-line/70 bg-card/90 backdrop-blur-xl flex items-center justify-center text-content hover:border-accent"
                >
                  <Icon name="chevronRight" className="w-4 h-4" />
                </button>
              </>
            )}

            {filteredArc.map((g, idx) => {
              let off = idx - safeArcIdx;
              if (filteredArc.length > 2) {
                if (off > filteredArc.length / 2) off -= filteredArc.length;
                if (off < -filteredArc.length / 2) off += filteredArc.length;
              }
              const abs = Math.abs(off);
              const spread = mobile ? 124 : 210;
              return (
                <button
                  key={g.key}
                  type="button"
                  onClick={() => {
                    if (idx === safeArcIdx) enterFinalist(g);
                    else setArcIdx(idx);
                  }}
                  style={{
                    zIndex: 20 - abs,
                    opacity: abs > 2 ? 0 : Math.max(0.38, 1 - abs * 0.28),
                    pointerEvents: abs > 2 ? 'none' : 'auto',
                    filter: off === 0 ? 'none' : `blur(${abs * 1.1}px) brightness(0.84)`,
                    transform: `translateX(${off * spread}px) translateZ(${-abs * (mobile ? 105 : 135)}px) rotateY(${-off * (mobile ? 24 : 28)}deg) scale(${Math.max(0.72, 1 - abs * 0.14)})`,
                  }}
                  className={cn(
                    'absolute aspect-[2/3] rounded-2xl overflow-hidden bg-chip shadow-2xl transition-all duration-500',
                    mobile ? 'w-[174px]' : 'w-[216px]',
                    off === 0 ? 'ring-2 ring-accent/85' : 'ring-1 ring-white/15'
                  )}
                >
                  {g.pic ? (
                    <SmartImage
                      url={g.pic}
                      mode={imageProxyMode}
                      customProxy={customImageProxy}
                      alt={g.name}
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center">
                      <Icon name="play" className="w-8 h-8 text-faint" />
                    </div>
                  )}
                  <span className="absolute top-2.5 left-2.5 rounded-full bg-black/65 backdrop-blur-md px-2 py-0.5 text-[10px] font-bold text-white">
                    {g.diffBadge || `${g.year || ''} ${g.category}`.trim()}
                  </span>
                  <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 via-black/35 to-transparent px-2.5 pt-6 pb-2 text-left text-[11px] font-semibold text-white flex justify-between">
                    <span className="truncate">{g.items.length} 条线路</span>
                    {g.remarks && <span className="shrink-0 opacity-85 ml-1">{g.remarks}</span>}
                  </div>
                </button>
              );
            })}
          </div>

          {/* C 位主角聚焦条 */}
          <div className={cn('card max-w-2xl mx-auto p-3.5 sm:p-4 flex gap-3', mobile ? 'flex-col text-center' : 'items-center justify-between')}>
            <div className="min-w-0 flex-1">
              <div className="text-base font-extrabold text-content truncate">{focused.name}</div>
              <div className="text-xs text-muted truncate mt-0.5">
                {[focused.year, focused.area, focused.category, focused.remarks].filter(Boolean).join(' · ')}
              </div>
            </div>
            <button type="button" onClick={() => enterFinalist(focused)} className="btn-primary !px-5 !py-2 text-xs shrink-0">
              进入选集
            </button>
          </div>
        </>
      ) : (
        <EmptyState icon="search" title="当前筛选下暂无影片" description="切换上方筛选条件即可查看全部结果" />
      )}
    </div>
  );
});
