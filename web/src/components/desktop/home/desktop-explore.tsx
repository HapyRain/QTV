'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useLiveQuery } from 'dexie-react-hooks';
import { SmartImage } from '@/components/smart-image';
import { Icon } from '@/components/icon';
import { EmptyState } from '@/components/states';
import { Header, requestShowSettings } from '@/components/header';
import { QEmblem } from '@/components/holographic/q-emblem';
import { QtvVfxCanvas, type VfxEngineHandle } from '@/components/holographic/qtv-vfx-engine';
import {
  SmartSearchStage,
  type SmartSearchPhase,
  type SmartSearchStageHandle,
} from '@/components/holographic/smart-search-stage';
import { WatchProjector, type ProjectorPortalId } from '@/components/holographic/watch-projector';
import { useTheme } from '@/components/theme';
import { api } from '@/lib/client-api';
import { db } from '@/lib/db';
import { useAppStore, resolveSource, isInDisabledSubscription, isSourceDisabled } from '@/lib/store';
import type { DoubanItem, SourceSearchOutcome } from '@/lib/types';
import { useToast } from '@/components/toast';
import { markCinemaLaunchHandoff } from '@/lib/cinema-handoff';
import { buildWatchUrl, cn, formatDisableTtl, formatTime, validateSourceUrl } from '@/lib/utils';

/**
 * QTV v2.0.0 Windows 全息放映核心首页：
 * - 启动仪式：透明桌面中央 Q 弹跳 → 旋转春风丝带展开极简窗体 → 2.5s 后启动当前主题专属点缀；
 * - 极简首页：中央 Q 放映机 + 时段问候气泡 + 搜索框 + 左上角抽屉 + 左下源就绪雷达 + 右下 HapyRain · v2.0.0；
 * - 3 种随机搜索动效（春风拂光 / 星穹跃迁 / 棱镜绽放）：搜索栏吸合进 Q → Q 跃升顶边 → 广角体积光展开 → 真实流式结果浮现；
 * - 拖拽 Q 回中央即关闭投影返回极简首页；抽屉切换「热门推荐 / 观看历史」时 Q 顶边原地聚能旋转不抽搐。
 */

const DOUBAN_PAGE_SIZE = 24;
const HISTORY_LIMIT = 12;
const CHOREOS = ['春风拂光', '星穹跃迁', '棱镜绽放'] as const;
let hasCompletedWinBoot = false;

type ProjectedMode = 'none' | 'search' | 'hot' | 'history';

function getGreetingByHour(): string {
  const h = new Date().getHours();
  if (h >= 5 && h < 11) return '早安，挑一部开启今天。';
  if (h >= 11 && h < 14) return '午后小憩，追一集下饭剧？';
  if (h >= 14 && h < 18) return '下午好，想看点什么？';
  if (h >= 18 && h < 23) return '晚上好，今天看点什么？';
  return '夜深了，来部安静的电影？';
}

export function DesktopExplore() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const urlQuery = searchParams.get('s') || '';
  const urlProj = searchParams.get('proj') || '';
  const initialProj: ProjectedMode = urlQuery
    ? 'search'
    : urlProj === 'hot' || urlProj === 'history'
      ? urlProj
      : 'none';
  const hasInitialProj = initialProj !== 'none';
  const { visualTheme } = useTheme();
  const { toast } = useToast();

  const customAPIs = useAppStore((s) => s.customAPIs);
  const envSources = useAppStore((s) => s.envSources);
  const selectedKeys = useAppStore((s) => s.selectedKeys);
  const yellowFilter = useAppStore((s) => s.yellowFilter);
  const sourceHealth = useAppStore((s) => s.sourceHealth);
  const subscriptions = useAppStore((s) => s.subscriptions);
  const imageProxyMode = useAppStore((s) => s.imageProxyMode);
  const customImageProxy = useAppStore((s) => s.customImageProxy);

  const stageRef = useRef<HTMLDivElement>(null);
  const projectedContentRef = useRef<HTMLDivElement>(null);
  const smartSearchRef = useRef<SmartSearchStageHandle>(null);
  const vfxRef = useRef<VfxEngineHandle>(null);
  const timersRef = useRef<ReturnType<typeof setTimeout>[]>([]);

  const [input, setInput] = useState(urlQuery);
  const [greeting, setGreeting] = useState('晚上好，今天看点什么？');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [bootPhase, setBootPhase] = useState<'booting' | 'ready'>(() => (hasInitialProj || hasCompletedWinBoot ? 'ready' : 'booting'));
  const [qAnim, setQAnim] = useState<'none' | 'bounce' | 'spin' | 'charge'>('none');
  const [folding, setFolding] = useState(false);
  const [qAtTop, setQAtTop] = useState(hasInitialProj);
  const [projMode, setProjMode] = useState<ProjectedMode>(initialProj);
  const [searchPhase, setSearchPhase] = useState<SmartSearchPhase>('gathering');
  const [cardsVisible, setCardsVisible] = useState(hasInitialProj);
  const [switchingCards, setSwitchingCards] = useState(false);
  const [lastChoreoIdx, setLastChoreoIdx] = useState(0);
  const [doubanTab, setDoubanTab] = useState<'tv' | 'movie'>('tv');
  const [streamedOutcomes, setStreamedOutcomes] = useState<SourceSearchOutcome[]>([]);
  const [perched, setPerched] = useState(false);
  const [magmaPulse, setMagmaPulse] = useState(false);
  // 点击开播后的跨页放映机衔接：idle → absorbing（展台退入暗场 + 镜头对焦）→ docking（暗角合拢切路由）
  const [cinemaLaunch, setCinemaLaunch] = useState<'idle' | 'absorbing' | 'docking'>('idle');

  const clearTimers = () => {
    timersRef.current.forEach((id) => clearTimeout(id));
    timersRef.current = [];
  };

  // 启动动画期间隐藏顶栏/窗口按钮：它们与舞台是兄弟节点，只能通过 html 级类名控制
  useEffect(() => {
    const root = document.documentElement;
    if (bootPhase === 'booting' && !hasInitialProj) root.classList.add('qtv-boot-ui-hidden');
    else root.classList.remove('qtv-boot-ui-hidden');
    return () => root.classList.remove('qtv-boot-ui-hidden');
  }, [bootPhase, hasInitialProj]);

  // 禅意首页：清掉页面不透明底色，让 Electron 窗口的 Mica 半透明材质透出来
  useEffect(() => {
    const root = document.documentElement;
    root.classList.add('qtv-zen-body');
    return () => root.classList.remove('qtv-zen-body');
  }, []);

  useEffect(() => {
    setGreeting(getGreetingByHour());
  }, []);

  // 抽屉支持点击外部 / Esc 关闭，避免打开后一直挂在左上角
  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDrawerOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawerOpen]);

  const prevRouteRef = useRef({ s: urlQuery, proj: urlProj });

  // 初次进入无搜索词时播放透明窗口启动仪式（等首帧真正可见后再起跳，并在完整结束 2.5s 后启动环境点缀）
  useEffect(() => {
    if (hasInitialProj) {
      hasCompletedWinBoot = true;
      document.documentElement.classList.remove('qtv-booting');
      setBootPhase('ready');
      setQAtTop(true);
      setProjMode(initialProj);
      setCardsVisible(true);
      vfxRef.current?.setBeamOrigin(0.5, 0);
      vfxRef.current?.setBeamTarget(1);
      // 从播放页放映机右拉进入快捷推荐 / 左拉回搜索时，承接一束顶边聚能绽放与扫描光波，消除切页断层
      const rect = stageRef.current?.getBoundingClientRect();
      const cx = (rect?.width || window.innerWidth || 960) * 0.5;
      vfxRef.current?.spawnStarBurst(cx, 38, 28, 0.95);
      vfxRef.current?.spawnScanWave();
      return;
    }
    if (hasCompletedWinBoot) {
      document.documentElement.classList.remove('qtv-booting');
      setBootPhase('ready');
      // 从二级页 / 抽屉返回首页时也补一束春风，和拖拽 Q 返回的表现一致
      const rect = stageRef.current?.getBoundingClientRect();
      vfxRef.current?.spawnSpringBreeze(
        (rect?.width || window.innerWidth || 960) * 0.5,
        (rect?.height || window.innerHeight || 640) * 0.4,
        rect?.width,
        rect?.height
      );
      vfxRef.current?.scheduleAmbient(1500);
      return;
    }

    document.documentElement.classList.add('qtv-booting');
    setBootPhase('booting');
    let raf1 = 0;
    let raf2 = 0;
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        // 启动画面（透明底 + 居中 Q）已就绪：通知主进程可以显示窗口，
        // 避免真透明窗下先闪一块页面默认底色。
        try {
          (window as unknown as { QTVDesktop?: { notifyBootFrame?: () => void } }).QTVDesktop?.notifyBootFrame?.();
        } catch {
          /* 浏览器/旧版壳没有该桥 */
        }
        setQAnim('bounce');
        const rect = stageRef.current?.getBoundingClientRect();
        const cx = (rect?.width || window.innerWidth || 960) * 0.5;
        const cy = (rect?.height || window.innerHeight || 640) * 0.4;

        timersRef.current.push(
          setTimeout(() => vfxRef.current?.spawnStarBurst(cx, cy + 12, 36, 0.95), 420),
          setTimeout(() => {
            document.documentElement.classList.remove('qtv-booting');
            setQAnim('spin');
            setBootPhase('ready');
            vfxRef.current?.spawnSpringBreeze(cx, cy, rect?.width || window.innerWidth || 960, rect?.height || window.innerHeight || 640);
            vfxRef.current?.spawnStarBurst(cx, cy, 44, 1.3);
          }, 960),
          setTimeout(() => {
            hasCompletedWinBoot = true;
            setQAnim('none');
          }, 1820)
        );
        vfxRef.current?.scheduleAmbient(1820 + 1500);
      });
    });

    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      document.documentElement.classList.remove('qtv-booting');
      clearTimers();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 统一同步 URL 查询串（含浏览器 / 放映机 router.back() 在 /?s=... ↔ /?proj=hot ↔ / 之间往返）
  useEffect(() => {
    const prev = prevRouteRef.current;
    prevRouteRef.current = { s: urlQuery, proj: urlProj };
    if (prev.s === urlQuery && prev.proj === urlProj) return;

    if (prev.s !== urlQuery) {
      setInput(urlQuery);
      setStreamedOutcomes([]);
      setSearchPhase('gathering');
    }

    if (urlQuery) {
      if (projMode !== 'search' || !qAtTop) {
        launchProjection('search');
      }
    } else if (urlProj === 'hot' || urlProj === 'history') {
      if (projMode !== urlProj || !qAtTop) {
        launchProjection(urlProj);
      }
    } else if (projMode !== 'none' || qAtTop) {
      returnToZen(false, true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urlQuery, urlProj]);

  const sourceNameOf = (key: string) =>
    resolveSource({ customAPIs, envSources }, key)?.name || key;

  const selectedSources = useMemo(() => {
    const seen = new Set<string>();
    return selectedKeys
      .map((key) => resolveSource({ customAPIs, envSources }, key))
      .filter((s): s is NonNullable<typeof s> => {
        if (!s || !validateSourceUrl(s.url) || seen.has(s.key)) return false;
        seen.add(s.key);
        return true;
      })
      .filter((s) => !isSourceDisabled({ sourceHealth }, s.key))
      .filter((s) => !isInDisabledSubscription({ subscriptions }, s.key));
  }, [customAPIs, envSources, selectedKeys, sourceHealth, subscriptions]);

  const recommendQuery = useQuery({
    queryKey: ['desktop-douban', doubanTab],
    queryFn: ({ signal }) => api.douban(doubanTab, '热门', 0, DOUBAN_PAGE_SIZE, signal),
    enabled: projMode === 'hot',
    staleTime: 30 * 60_000,
  });
  const posters = recommendQuery.data?.items ?? [];
  const posterMode = doubanTab === 'movie' ? 'proxy' : imageProxyMode;
  const posterProxy = doubanTab === 'movie' ? undefined : customImageProxy;

  const searchQuery = useQuery({
    queryKey: ['desktop-search', urlQuery, selectedKeys, yellowFilter],
    queryFn: ({ signal }) => {
      setStreamedOutcomes([]);
      return api.search(urlQuery.slice(0, 100), selectedSources, yellowFilter, {
        signal,
        onSource: (outcome) => {
          setStreamedOutcomes((prev) => [...prev.filter((o) => o.sourceKey !== outcome.sourceKey), outcome]);
          for (const ev of useAppStore.getState().recordSourceHealth([outcome])) {
            toast(
              ev.permanent
                ? `「${sourceNameOf(ev.key)}」多次无响应，已自动停用`
                : `「${sourceNameOf(ev.key)}」超时，暂停 ${formatDisableTtl(ev.ttlMs ?? 0)}`,
              'warning'
            );
          }
        },
      });
    },
    enabled: Boolean(urlQuery) && selectedSources.length > 0,
    staleTime: 300_000,
  });

  const streamedList = useMemo(() => streamedOutcomes.flatMap((o) => o.list), [streamedOutcomes]);
  const rawSearchList = useMemo(
    () => (searchQuery.data ? (streamedOutcomes.length > 0 ? streamedList : searchQuery.data.list) : streamedList),
    [searchQuery.data, streamedList, streamedOutcomes.length]
  );
  const searchDoneCount = searchQuery.data && !searchQuery.isFetching
    ? selectedSources.length
    : Math.min(selectedSources.length, new Set(streamedOutcomes.map((o) => o.sourceKey)).size);

  const recentHistory = useLiveQuery(
    () => db.history.orderBy('timestamp').reverse().limit(HISTORY_LIMIT).toArray(),
    []
  );

  const launchProjection = (targetMode: Exclude<ProjectedMode, 'none'>) => {
    clearTimers();
    setDrawerOpen(false);
    const rect = stageRef.current?.getBoundingClientRect();
    const cx = (rect?.width || 960) * 0.5;
    const cy = (rect?.height || 640) * 0.42;

    if (projMode === targetMode && qAtTop && targetMode !== 'search') {
      return;
    }
    if (projMode !== 'none' && qAtTop) {
      // 已处于投影态：Q 顶边原地聚能旋转（零抽搐），交叉淡入新板块
      setProjMode(targetMode);
      setQAnim('charge');
      setSwitchingCards(true);
      vfxRef.current?.spawnEnergyCharge(cx, 38);
      vfxRef.current?.setBeamTarget(0.28);
      timersRef.current.push(
        setTimeout(() => {
          setProjMode(targetMode);
          vfxRef.current?.setBeamTarget(1);
          vfxRef.current?.spawnStarBurst(cx, 38, 32, 1.0);
          vfxRef.current?.spawnScanWave();
          setSwitchingCards(false);
        }, 420),
        setTimeout(() => setQAnim('none'), 900)
      );
      return;
    }

    // 首次从极简首页进入投影：随机 3 种动效 → 折叠搜索栏 → Q 先落位顶边 → 缓缓开光 → 卡片浮现
    const nextIdx = (lastChoreoIdx + 1 + Math.floor(Math.random() * 2)) % CHOREOS.length;
    setLastChoreoIdx(nextIdx);
    // 同步进入投影态：urlQuery effect 据此跳过二次 launchProjection，
    // 否则搜索提交后 effect 又触发一次，会 clearTimers 重启编排、重复喷粒子。
    setProjMode(targetMode);
    setFolding(true);
    setQAnim('charge');
    setCardsVisible(false);
    vfxRef.current?.setBeamTarget(0);
    vfxRef.current?.setBeamOrigin(0.5, 0);

    if (nextIdx === 0) vfxRef.current?.spawnSpringBreeze(cx, cy + 36, rect?.width || 960, rect?.height || 640);
    else if (nextIdx === 1) vfxRef.current?.spawnEnergyCharge(cx, cy);
    else vfxRef.current?.spawnStarBurst(cx, cy, 48, 1.35);

    timersRef.current.push(
      setTimeout(() => {
        setQAtTop(true);
        setProjMode(targetMode);
      }, 420),
      setTimeout(() => {
        vfxRef.current?.setBeamTarget(1);
        vfxRef.current?.spawnStarBurst(cx, 38, 28, 0.95);
        vfxRef.current?.spawnScanWave();
      }, 1100),
      setTimeout(() => {
        setCardsVisible(true);
        setFolding(false);
        setQAnim('none');
      }, 1420)
    );
  };

  const returnToZen = (burstNow = false, skipRouterPush = false) => {
    clearTimers();
    setProjMode('none');
    setSearchPhase('gathering');
    setQAtTop(false);
    setCardsVisible(false);
    setFolding(false);
    vfxRef.current?.setBeamTarget(0);
    vfxRef.current?.setBeamOrigin(0.5, 0);
    const burst = () => {
      const rect = stageRef.current?.getBoundingClientRect();
      vfxRef.current?.spawnSpringBreeze(
        (rect?.width || 960) * 0.5,
        (rect?.height || 640) * 0.4,
        rect?.width,
        rect?.height
      );
    };
    if (burstNow) burst();
    else timersRef.current.push(setTimeout(burst, 700));
    vfxRef.current?.scheduleAmbient(1500);
    if (!skipRouterPush && (urlQuery || urlProj)) {
      router.push('/', { scroll: false });
    }
  };

  const openProjectedMode = (target: 'hot' | 'history') => {
    launchProjection(target);
    router.push(`/?proj=${target}`, { scroll: false });
  };

  const submitSearch = (e: FormEvent) => {
    e.preventDefault();
    const q = input.trim().slice(0, 100);
    if (!q) return;
    launchProjection('search');
    router.push(`/?s=${encodeURIComponent(q)}`, { scroll: false });
  };

  const searchByTitle = (title: string) => {
    setInput(title);
    launchProjection('search');
    router.push(`/?s=${encodeURIComponent(title.slice(0, 100))}`, { scroll: false });
  };

  // 开播光学衔接：展台柔光入暗场 → 顶栏 Q 光圈对焦 → 零跳变进入 /watch 立体夹心开光
  const triggerCinemaLaunch = (href: string, title?: string) => {
    if (cinemaLaunch !== 'idle') return;
    clearTimers();
    setDrawerOpen(false);
    markCinemaLaunchHandoff(title);

    const rect = stageRef.current?.getBoundingClientRect();
    const cx = (rect?.width || window.innerWidth || 960) * 0.5;

    setCinemaLaunch('absorbing');
    vfxRef.current?.spawnEnergyCharge(cx, 12);
    vfxRef.current?.fireChromaticWave();
    vfxRef.current?.setBeamTarget(0.24);

    timersRef.current.push(
      setTimeout(() => {
        setCinemaLaunch('docking');
        vfxRef.current?.setBeamTarget(0.06);
      }, 210),
      setTimeout(() => {
        router.push(href);
      }, 480)
    );
  };

  // 统一新版 Q 放映机在首页投影态（搜索展台 / 选集详情 / 热门 / 历史）下的四向导航与返回状态机
  const handleProjectorPortal = useCallback(
    (portalId: ProjectorPortalId): boolean => {
      if (portalId === 'back') {
        // 1. 若当前停留在选集/竞速详情页（finalist），优先退回搜索选片展台，绝不跨级跳走
        if (projMode === 'search' && smartSearchRef.current?.exitFinalist()) {
          return true;
        }
        // 2. 有上一条浏览历史（例如 /?proj=hot → /?s=xxx 或 / → /?s=xxx）则精准回退，
        //    由统一 URL effect 同步切换或收起回极简首页；否则直接收起回极简首页
        if (window.history.length > 1) {
          router.back();
          return false;
        }
        returnToZen(true);
        return false;
      }
      if (portalId === 'home') {
        returnToZen(true);
        return false;
      }
      if (portalId === 'hot') {
        openProjectedMode(projMode === 'hot' ? 'history' : 'hot');
        return true;
      }
      // 'bottom' → 默认路由前往 /settings
      return false;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [projMode, router, urlQuery, urlProj]
  );

  const handleProjectorNavSelect = useCallback(
    (href: string): boolean => {
      if (href === '/') {
        returnToZen(true);
        return true;
      }
      if (href === '/?proj=hot') {
        openProjectedMode('hot');
        return true;
      }
      return false;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [projMode, router, urlQuery, urlProj]
  );

  const isProjected = projMode !== 'none';
  const showUnifiedProjector = isProjected && qAtTop && !folding && cinemaLaunch === 'idle';

  return (
    <div className={cn('desktop-main qtv-zen-main', bootPhase === 'booting' && 'qtv-booting-stage')}>
      <div
        ref={stageRef}
        className="relative flex-1 min-h-0 overflow-hidden select-none"
      >
        <QtvVfxCanvas
          ref={vfxRef}
          theme={visualTheme}
          projected={isProjected}
          qAnchorNormX={0.5}
          qAnchorNormY={0.4}
          onButterflyPerch={setPerched}
          onMagmaPulse={() => {
            setMagmaPulse(true);
            setTimeout(() => setMagmaPulse(false), 1850);
          }}
        />

        {/* 左上角极简抽屉触发器：仅在极简待机首页展示；进入投影态后左上角彻底清空，由顶栏正中 Q 放映机统一接管 */}
        {!isProjected && (
          <div
            className={cn(
              'absolute top-4 left-5 z-30 flex items-center gap-2 transition-all duration-300',
              (bootPhase === 'booting' || folding || cinemaLaunch !== 'idle') && 'opacity-0 scale-90 pointer-events-none'
            )}
          >
            <button
              type="button"
              onClick={() => setDrawerOpen((v) => !v)}
              className="pressable w-9 h-9 rounded-xl border border-line/70 bg-surface/80 backdrop-blur-xl flex items-center justify-center text-content hover:border-accent"
              aria-label="打开快捷抽屉"
            >
              <Icon name="sliders" className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* 左上角重构高对比磨砂抽屉（仅待机首页） */}
        {!isProjected && drawerOpen && (
          <>
            <div className="absolute inset-0 z-[45]" onClick={() => setDrawerOpen(false)} aria-hidden="true" />
            <nav className="qtv-drawer-panel qtv-panel-enter absolute top-16 left-5 z-[46] w-56 p-2 space-y-1">
              <button
                type="button"
                onClick={() => openProjectedMode('hot')}
                className="qtv-drawer-item"
              >
                <span className="flex items-center gap-2.5"><Icon name="compass" className="w-4 h-4" />热门推荐</span>
              </button>
              <button
                type="button"
                onClick={() => openProjectedMode('history')}
                className="qtv-drawer-item"
              >
                <span className="flex items-center gap-2.5"><Icon name="clock" className="w-4 h-4" />观看历史</span>
              </button>
              <Link href="/live" className="qtv-drawer-item">
                <span className="flex items-center gap-2.5"><Icon name="tv" className="w-4 h-4" />电视直播</span>
              </Link>
              <Link href="/cache" className="qtv-drawer-item">
                <span className="flex items-center gap-2.5"><Icon name="download" className="w-4 h-4" />离线缓存</span>
              </Link>
              <Link href="/sources" className="qtv-drawer-item">
                <span className="flex items-center gap-2.5"><Icon name="link" className="w-4 h-4" />片源管理</span>
                <span className="text-[10px] font-mono text-faint num">{selectedSources.length}</span>
              </Link>
              <Link href="/settings" className="qtv-drawer-item">
                <span className="flex items-center gap-2.5"><Icon name="sliders" className="w-4 h-4" />主题与设置</span>
              </Link>
            </nav>
          </>
        )}

        {/* 极简搜索框（点击搜索平滑吸合进 Q） */}
        <div
          className={cn(
            'absolute left-1/2 top-[56%] -translate-x-1/2 -translate-y-1/2 z-[25] w-full max-w-lg px-4 transition-all duration-500',
            (bootPhase === 'booting' || folding || isProjected) &&
              'opacity-0 scale-50 -translate-y-24 pointer-events-none blur-sm'
          )}
        >
          <form
            onSubmit={submitSearch}
            className="flex items-center h-[52px] pl-5 pr-2 rounded-full border border-line/80 bg-surface-raised/92 backdrop-blur-2xl shadow-xl focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/25"
          >
            <input
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="输入片名，开启全息投影检索..."
              maxLength={100}
              className="flex-1 min-w-0 bg-transparent text-sm text-content placeholder:text-faint focus:outline-none"
            />
            <button
              type="submit"
              className="btn-primary !py-2 !px-5 !rounded-full text-xs font-bold shrink-0"
            >
              投影搜索
            </button>
          </form>
        </div>

        {/* 全息投影内容层（位于体积光幕上方、星芒微粒下方；支持顶部 Q 放映机实时拖拽联动与开播退场） */}
        {isProjected && (
          <div
            ref={projectedContentRef}
            className={cn(
              'qtv-watch-stage-coupled absolute inset-x-0 top-4 bottom-0 z-[15] desktop-scroll px-8 pb-10 transition-all duration-500',
              !cardsVisible || switchingCards ? 'opacity-0 translate-y-4 pointer-events-none' : 'opacity-100 translate-y-0',
              cinemaLaunch !== 'idle' && 'qtv-stage-absorbing'
            )}
          >
            <div className="max-w-6xl mx-auto space-y-5">
              {projMode !== 'search' && (
              <div className="flex items-center justify-between gap-3">
                <h2 className="text-lg font-bold text-content">
                  {projMode === 'hot' ? '热门推荐' : '继续观看'}
                </h2>
                {projMode === 'hot' && (
                  <div className="desk-seg">
                    <button
                      type="button"
                      className={doubanTab === 'tv' ? 'desk-seg-on' : ''}
                      onClick={() => setDoubanTab('tv')}
                    >
                      热门剧集
                    </button>
                    <button
                      type="button"
                      className={doubanTab === 'movie' ? 'desk-seg-on' : ''}
                      onClick={() => setDoubanTab('movie')}
                    >
                      热门电影
                    </button>
                  </div>
                )}
              </div>
              )}

              {projMode === 'search' && (
                <SmartSearchStage
                  ref={smartSearchRef}
                  query={urlQuery}
                  list={rawSearchList}
                  isSearching={Boolean(urlQuery) && searchQuery.isFetching}
                  searchDone={searchDoneCount}
                  searchTotal={selectedSources.length}
                  hasSources={selectedSources.length > 0}
                  vfxRef={vfxRef}
                  onPhaseChange={setSearchPhase}
                  onLaunchWatch={(href, meta) => triggerCinemaLaunch(href, meta.title)}
                />
              )}

              {projMode === 'hot' && (
                posters.length > 0 ? (
                  <div className="poster-grid-desktop">
                    {posters.map((item: DoubanItem) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => searchByTitle(item.title)}
                        className="spatial-card pressable group text-left"
                      >
                        <div className="relative aspect-[2/3] bg-chip overflow-hidden">
                          <SmartImage
                            url={item.cover}
                            mode={posterMode}
                            customProxy={posterProxy}
                            alt={item.title}
                            className="w-full h-full object-cover transition-transform duration-500 group-hover:scale-105"
                          />
                          {item.rating && (
                            <span className="absolute top-2 right-2 rounded-full bg-black/65 backdrop-blur-md px-2 py-0.5 text-[11px] font-semibold text-amber-300 num">
                              {item.rating}
                            </span>
                          )}
                        </div>
                        <div className="px-3 py-2.5">
                          <div className="text-xs font-semibold text-content truncate">{item.title}</div>
                        </div>
                      </button>
                    ))}
                  </div>
                ) : recommendQuery.isError ? (
                  // 上游失败（Windows 本地服务现在会明确返回 502）：不能永远停在
                  // 「正在加载」，否则首页看起来像卡死。给出可重试的提示。
                  <div className="py-16 text-center text-xs text-muted">
                    热门推荐加载失败
                    <button
                      type="button"
                      className="ml-2 text-accent hover:underline"
                      onClick={() => void recommendQuery.refetch()}
                    >
                      重试
                    </button>
                  </div>
                ) : recommendQuery.isPending || recommendQuery.isFetching ? (
                  <div className="py-16 text-center text-xs text-muted">正在加载热门推荐…</div>
                ) : (
                  // 200 + 空列表：请求成功但没有数据，不能一直显示「正在加载」
                  <div className="py-16 text-center text-xs text-muted">暂无热门推荐</div>
                )
              )}

              {projMode === 'history' && (
                recentHistory && recentHistory.length > 0 ? (
                  <div className="poster-grid-desktop">
                    {recentHistory.map((item) => {
                      const src = resolveSource({ customAPIs, envSources }, item.sourceKey);
                      const href = buildWatchUrl({
                        sourceKey: item.sourceKey,
                        vodId: item.vodId,
                        index: item.episodeIndex,
                        title: item.title,
                        sourceUrl: src?.url || item.sourceUrl,
                        detail: src?.detail,
                      });
                      return (
                        <Link
                          key={item.id}
                          href={href}
                          onClick={(e) => {
                            e.preventDefault();
                            triggerCinemaLaunch(href, item.title);
                          }}
                          className="spatial-card pressable group block"
                        >
                          <div className="relative aspect-[2/3] bg-chip overflow-hidden">
                            {item.pic && (
                              <SmartImage
                                url={item.pic}
                                mode={imageProxyMode}
                                customProxy={customImageProxy}
                                alt={item.title}
                                className="w-full h-full object-cover"
                              />
                            )}
                            <div className="absolute inset-x-2 bottom-2 text-[10px] text-white/95 drop-shadow num">
                              第 {item.episodeIndex + 1} 集 · {formatTime(item.playbackPosition)}
                            </div>
                          </div>
                          <div className="px-3 py-2.5 text-xs font-semibold text-content truncate">{item.title}</div>
                        </Link>
                      );
                    })}
                  </div>
                ) : (
                  <EmptyState icon="clock" title="暂无观看记录" description="开始看片后这里会自动记录进度" />
                )
              )}
            </div>
          </div>
        )}

        {/* 首页底部左右角微标锚点（仅极简待机态显示） */}
        {!isProjected && bootPhase === 'ready' && (
          <div className="absolute inset-x-5 bottom-4 z-[25] flex items-center justify-between pointer-events-none">
            <button
              type="button"
              onClick={() => requestShowSettings('sources')}
              className="pointer-events-auto inline-flex items-center gap-2 px-3 py-1 rounded-full border border-line/70 bg-surface/75 backdrop-blur-xl text-[11px] font-medium text-muted hover:text-content"
            >
              <span
                className={cn(
                  'qtv-src-radar',
                  selectedSources.length > 0 ? 'text-success' : 'text-warning'
                )}
              >
                <i />
                <span className="w-1.5 h-1.5 rounded-full bg-current" />
              </span>
              <span className="num">
                {selectedSources.length > 0 ? `${selectedSources.length} 源就绪` : '未配置片源'}
              </span>
            </button>
            <div className="text-[11px] font-mono text-faint opacity-80">
              HapyRain · QTV v2.0.0
            </div>
          </div>
        )}
      </div>

      {/* 中央待机 / 跃升顶栏过渡期的 Q 放映机（使用 fixed 坐标平滑飞抵顶栏 y=26px scale=0.45，精准交接给统一新版 WatchProjector） */}
      {!showUnifiedProjector && cinemaLaunch === 'idle' && (
        <div
          className={cn(
            'qtv-q-actor fixed left-1/2 -translate-x-1/2 -translate-y-1/2 z-[60] pointer-events-none select-none transition-all duration-700',
            qAtTop ? 'top-[26px] scale-[0.45]' : 'top-[calc(52px+(100vh-52px)*0.4)] scale-100',
            qAnim === 'bounce' && 'anim-boot-bounce',
            qAnim === 'spin' && 'anim-boot-spin',
            qAnim === 'charge' && 'anim-charge'
          )}
        >
          <div
            className={cn(
              'qtv-q-orb',
              perched && 'q-butterfly-perched',
              magmaPulse && 'q-magma-pulse'
            )}
          >
            <QEmblem theme={visualTheme} size={80} uid="desk" />
          </div>

          {!qAtTop && !folding && bootPhase === 'ready' && (
            <div className="absolute left-[calc(100%+14px)] top-1/2 -translate-y-1/2 whitespace-nowrap px-4 py-2 rounded-2xl rounded-bl-sm border border-line/80 bg-surface-raised/90 backdrop-blur-xl text-xs font-medium text-content shadow-lg">
              {greeting}
            </div>
          )}
        </div>
      )}

      {/* 进入投影态（搜索展台 / 选集详情 / 热门 / 历史）后，全面交由新版 Q 放映机接管：四向磁吸罗盘 + 居中抽屉，彻底取代旧版单向拉回 */}
      {showUnifiedProjector && (
        <WatchProjector
          mode="page"
          hideAmbientLayers
          activeProjMode={projMode}
          routeKey={`${urlQuery}|${urlProj}`}
          backSublabel={projMode === 'search' && searchPhase === 'finalist' ? '退回搜索选片' : undefined}
          stageRef={projectedContentRef}
          onPortalAction={handleProjectorPortal}
          onNavSelect={handleProjectorNavSelect}
        />
      )}

      {/* 开播跨页光学衔接：四周影院暗角柔和合拢 + Q 在顶栏 y=26px 原位对焦炫光，与播放页 WatchProjector 1:1 零跳变对齐 */}
      {cinemaLaunch !== 'idle' && (
        <>
          <div
            aria-hidden="true"
            className={cn(
              'qtv-launch-vignette fixed inset-0 z-[65] pointer-events-none',
              cinemaLaunch === 'docking' && 'is-docking'
            )}
          />
          <div
            aria-hidden="true"
            className={cn(
              'qtv-launch-dock-actor fixed left-1/2 z-[70] pointer-events-none select-none',
              cinemaLaunch === 'absorbing' ? 'is-absorbing' : 'is-docking'
            )}
          >
            <span className="qtv-launch-dock-flare" />
            <span className="qtv-launch-dock-ring" />
            <QEmblem theme={visualTheme} size={36} uid="launch-dock" className="relative z-10" />
          </div>
        </>
      )}

      <Header />
    </div>
  );
}
