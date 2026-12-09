'use client';

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useLiveQuery } from 'dexie-react-hooks';
import { Header, requestShowHistory, requestShowSettings } from '@/components/header';
import { requestShowDownloadManager } from '@/components/download-manager';
import { useAppStore, resolveSource, isInDisabledSubscription, isSourceDisabled } from '@/lib/store';
import { api } from '@/lib/client-api';
import type { SourceSearchOutcome } from '@/lib/types';
import { useSearchHistory } from '@/components/search-history';
import { buildWatchUrl, cn, formatDisableTtl, formatTime, validateSourceUrl } from '@/lib/utils';
import { useToast } from '@/components/toast';
import { EmptyState } from '@/components/states';
import { Icon } from '@/components/icon';
import { SiteFooter } from '@/components/site-footer';
import { SmartImage } from '@/components/smart-image';
import { useTheme } from '@/components/theme';
import { useAuth } from '@/components/auth';
import { Switch } from '@/components/settings-shared';
import { db } from '@/lib/db';
import { playedMinutesToday } from '@/lib/playtime-reminder';
import { useDesktopMode, useNativeOrDesktopShell } from '@/lib/desktop';
import { DesktopExplore } from '@/components/desktop/home/desktop-explore';
import { QEmblem } from '@/components/holographic/q-emblem';
import { QtvVfxCanvas, type VfxEngineHandle } from '@/components/holographic/qtv-vfx-engine';
import { ThemeSelector } from '@/components/holographic/theme-selector';
import { MobileLiveWorkbench } from '@/components/holographic/mobile-live-workbench';
import {
  SmartSearchStage,
  type SmartSearchPhase,
  type SmartSearchStageHandle,
} from '@/components/holographic/smart-search-stage';
import { MobileProjector, type MobilePortalId } from '@/components/holographic/mobile-projector';
import { markCinemaLaunchHandoff } from '@/lib/cinema-handoff';

type MobilePanel = 'search' | 'hot' | 'history' | 'live' | 'settings';

/** 按当前时段生成简短问候语 */
function getTimeGreeting(): string {
  const hour = new Date().getHours();
  if (hour >= 5 && hour < 11) return '早安，今天想看点什么？';
  if (hour >= 11 && hour < 14) return '午安，挑一部下饭好剧？';
  if (hour >= 14 && hour < 18) return '下午好，随时开启影院';
  if (hour >= 18 && hour < 23) return '晚上好，今天看点什么？';
  return '夜深了，看一集早点休息';
}

export default function HomePage() {
  return (
    <Suspense>
      <HomeContent />
    </Suspense>
  );
}

function HomeContent() {
  const searchParams = useSearchParams();
  const mode = useDesktopMode();
  const activeTab = searchParams.get('tab') || 'explore';

  if (activeTab === 'profile') {
    return <ProfileHubView />;
  }
  // 还没判定环境前先渲染空壳：否则桌面壳会先按移动端挂载整套 ExploreView +
  // 全息 VFX 画布，判定完成后再整体销毁重挂，白白跑一轮特效和布局。
  if (mode === 'pending') {
    return <div className="min-h-screen bg-page" aria-hidden />;
  }
  if (mode === 'desktop') {
    return <DesktopExplore />;
  }
  return <ExploreView />;
}

/**
 * 移动端 v2.0.0 光影投影主页
 * - 启动：Q 弹跳入场 -> 360° 旋转 + 春风拂面星芒丝带展开极简禅意首页 -> 2.5s 后启动主题专属点缀
 * - 四拍非线性投影：慢收工作区 -> 中央蓄能旋转 -> 280ms 高速非线性下冲落入底座 -> 慢速向上展开全息光幕 -> 卡片浮现
 * - 投影态上拉 Q 返回首页；切换底部导航时 Q 在底座原地 360° 聚能旋转切换投影内容
 */
function ExploreView() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const { toast } = useToast();
  const { visualTheme } = useTheme();
  const { version } = useAuth();
  const urlQuery = searchParams.get('s') || '';
  const urlProj = searchParams.get('proj') || '';
  const initialPanel: MobilePanel | null = urlQuery
    ? 'search'
    : urlProj === 'hot' || urlProj === 'history' || urlProj === 'live' || urlProj === 'settings'
      ? urlProj
      : null;
  const hasInitialProj = initialPanel !== null;

  const customAPIs = useAppStore((s) => s.customAPIs);
  const envSources = useAppStore((s) => s.envSources);
  const selectedKeys = useAppStore((s) => s.selectedKeys);
  const yellowFilter = useAppStore((s) => s.yellowFilter);
  const sourceHealth = useAppStore((s) => s.sourceHealth);
  const subscriptions = useAppStore((s) => s.subscriptions);
  const imageProxyMode = useAppStore((s) => s.imageProxyMode);
  const customImageProxy = useAppStore((s) => s.customImageProxy);

  const stageRef = useRef<HTMLDivElement>(null);
  const projScrollRef = useRef<HTMLDivElement>(null);
  const smartSearchRef = useRef<SmartSearchStageHandle>(null);
  const vfxRef = useRef<VfxEngineHandle>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const timersRef = useRef<number[]>([]);

  const [input, setInput] = useState(urlQuery);
  const [streamedOutcomes, setStreamedOutcomes] = useState<SourceSearchOutcome[]>([]);
  const [greeting, setGreeting] = useState('晚上好，今天看点什么？');

  // Q 放映机光影编排状态
  const [bootPhase, setBootPhase] = useState<'booting' | 'ready'>(() => (hasInitialProj ? 'ready' : 'booting'));
  const [qAnimClass, setQAnimClass] = useState(() => (hasInitialProj ? '' : 'qtv-boot-in'));
  const [folding, setFolding] = useState(false);
  const [docked, setDocked] = useState(hasInitialProj);
  const [projected, setProjected] = useState(hasInitialProj);
  const [cardsVisible, setCardsVisible] = useState(hasInitialProj);
  const [activePanel, setActivePanel] = useState<MobilePanel>(initialPanel ?? 'search');
  const [searchPhase, setSearchPhase] = useState<SmartSearchPhase>('gathering');
  const [cinemaLaunch, setCinemaLaunch] = useState<'idle' | 'launching'>('idle');
  const [perchedGlow, setPerchedGlow] = useState(false);
  const [magmaPulse, setMagmaPulse] = useState(false);

  const [homeTab, setHomeTab] = useState<'tv' | 'movie'>('tv');

  const clearTimers = useCallback(() => {
    timersRef.current.forEach((id) => window.clearTimeout(id));
    timersRef.current = [];
  }, []);

  const schedule = useCallback((fn: () => void, ms: number) => {
    const id = window.setTimeout(fn, ms);
    timersRef.current.push(id);
    return id;
  }, []);

  useEffect(() => {
    setGreeting(getTimeGreeting());
  }, []);

  const prevRouteRef = useRef({ s: urlQuery, proj: urlProj });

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
      if (!projected || activePanel !== 'search') triggerProjection('search');
    } else if (urlProj === 'hot' || urlProj === 'history' || urlProj === 'live' || urlProj === 'settings') {
      if (!projected || activePanel !== urlProj) triggerProjection(urlProj);
    } else if (projected || docked) {
      returnToZenHome(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urlQuery, urlProj]);

  // 首次启动编排：弹跳入场 -> 旋转 + 春风拂面 -> 2.5s 后启动环境点缀
  useEffect(() => {
    const rect = stageRef.current?.getBoundingClientRect();
    const cx = rect ? rect.width * 0.5 : window.innerWidth * 0.5;
    const cy = rect ? rect.height * 0.37 : window.innerHeight * 0.37;

    if (hasInitialProj && initialPanel) {
      setBootPhase('ready');
      setQAnimClass('');
      setDocked(true);
      setProjected(true);
      setCardsVisible(true);
      setActivePanel(initialPanel);
      if (rect) {
        vfxRef.current?.setBeamOrigin(0.5, rect.height - 43);
        vfxRef.current?.setBeamTarget(1);
      }
      return;
    }

    schedule(() => {
      setQAnimClass('qtv-spin');
      vfxRef.current?.spawnSpringBreeze(cx, cy, rect?.width, rect?.height);
    }, 520);

    schedule(() => {
      setBootPhase('ready');
      setQAnimClass('');
      vfxRef.current?.scheduleAmbient(1500);
    }, 1250);

    return () => clearTimers();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const recommendations = useQuery({
    queryKey: ['mobile-douban', homeTab],
    queryFn: ({ signal }) => api.douban(homeTab, '热门', 0, 12, signal),
    enabled: activePanel === 'hot' && projected,
    staleTime: 30 * 60_000,
    placeholderData: keepPreviousData,
  });

  const recommendItems = recommendations.data?.items?.slice(0, 12) ?? [];

  const recentHistory = useLiveQuery(
    () => db.history.orderBy('timestamp').reverse().limit(16).toArray(),
    []
  );

  const sourceName = (key: string) =>
    customAPIs.find((a) => a.key === key)?.name ??
    envSources.find((a) => a.key === key)?.name ??
    key;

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

  const searchQuery = useQuery({
    queryKey: ['search', urlQuery, selectedKeys, yellowFilter],
    queryFn: ({ signal }) => {
      setStreamedOutcomes([]);
      return api.search(urlQuery.slice(0, 100), selectedSources, yellowFilter, {
        signal,
        onSource: (outcome) => {
          setStreamedOutcomes((prev) => [
            ...prev.filter((o) => o.sourceKey !== outcome.sourceKey),
            outcome,
          ]);
          for (const ev of useAppStore.getState().recordSourceHealth([outcome])) {
            toast(
              ev.permanent
                ? `「${sourceName(ev.key)}」多次无响应，已自动停用`
                : `「${sourceName(ev.key)}」超时，暂停 ${formatDisableTtl(ev.ttlMs ?? 0)}`,
              'warning'
            );
          }
        },
      });
    },
    enabled: Boolean(urlQuery) && selectedSources.length > 0,
    staleTime: 300_000,
  });

  const searchHistory = useSearchHistory('');

  /** 触发四拍非线性投影或投影态原地聚能切换 */
  const triggerProjection = useCallback(
    (panel: MobilePanel) => {
      clearTimers();
      const rect = stageRef.current?.getBoundingClientRect();
      const w = rect?.width || window.innerWidth;
      const h = rect?.height || window.innerHeight;
      const dockY = h - 43;

      if (projected && activePanel === panel && panel !== 'search') {
        projScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
        return;
      }
      if (projected) {
        // 已投影态：Q 在底座原地 360° 聚能旋转，垂直位置零抖动
        setCardsVisible(false);
        setQAnimClass('qtv-spin');
        vfxRef.current?.spawnEnergyCharge(w * 0.5, dockY);
        schedule(() => {
          setActivePanel(panel);
          setQAnimClass('');
          setCardsVisible(true);
          vfxRef.current?.spawnStarBurst(w * 0.5, dockY - 40, 14, 1.1);
        }, 420);
        return;
      }

      // 首页 -> 投影态：紧凑利落的四拍时序（总时长 860ms，不拖慢搜索首屏出结果）
      // 1) 轻收工作区（0~240ms）
      setFolding(true);
      setCardsVisible(false);
      setActivePanel(panel);
      vfxRef.current?.setBeamTarget(0);

      // 2) 中央微聚能（180~440ms）
      schedule(() => {
        setQAnimClass('qtv-spin');
        vfxRef.current?.spawnEnergyCharge(w * 0.5, h * 0.37);
      }, 180);

      // 3) 高速 280ms 非线性下冲落座（420~700ms）
      schedule(() => {
        setDocked(true);
        setProjected(true);
      }, 420);

      // 4) 落座后展开向上体积光幕并迅速呈现内容
      schedule(() => {
        setQAnimClass('');
        setFolding(false);
        vfxRef.current?.setBeamOrigin(0.5, dockY);
        vfxRef.current?.setBeamTarget(1);
        vfxRef.current?.spawnStarBurst(w * 0.5, dockY - 12, 16, 1.1);
      }, 700);

      schedule(() => {
        setCardsVisible(true);
      }, 860);
    },
    [activePanel, clearTimers, projected, schedule]
  );

  /** 关闭投影返回极简首页；等 Q 落位到 37% 后再喷粒子，1.5s 后恢复环境点缀 */
  const returnToZenHome = useCallback(
    (skipRouterPush = false) => {
      clearTimers();
      setCardsVisible(false);
      setSearchPhase('gathering');
      vfxRef.current?.setBeamTarget(0);
      const burst = () => {
        const rect = stageRef.current?.getBoundingClientRect();
        vfxRef.current?.spawnSpringBreeze(
          (rect?.width || window.innerWidth || 360) * 0.5,
          (rect?.height || window.innerHeight || 720) * 0.37,
          rect?.width,
          rect?.height
        );
      };

      schedule(() => {
        setDocked(false);
        setProjected(false);
        setFolding(false);
        setQAnimClass('qtv-spin');
        if (!skipRouterPush && (urlQuery || urlProj)) {
          setInput('');
          router.push('/', { scroll: false });
        }
      }, 160);

      schedule(() => {
        setQAnimClass('');
        burst();
        vfxRef.current?.scheduleAmbient(1500);
      }, 820);
    },
    [clearTimers, router, schedule, urlProj, urlQuery]
  );

  const openProjectedPanel = useCallback(
    (panel: Exclude<MobilePanel, 'search'>) => {
      triggerProjection(panel);
      router.push(`/?proj=${panel}`, { scroll: false });
    },
    [router, triggerProjection]
  );

  // Android 返回键：先从选集详情退回选片展台，再收起投影回到极简首页
  useEffect(() => {
    const w = window as unknown as { __qtvCloseProjection?: () => boolean };
    const close = () => {
      if (!projected) return false;
      if (activePanel === 'search' && smartSearchRef.current?.exitFinalist()) {
        return true;
      }
      returnToZenHome();
      return true;
    };
    w.__qtvCloseProjection = close;
    return () => {
      if (w.__qtvCloseProjection === close) delete w.__qtvCloseProjection;
    };
  }, [activePanel, projected, returnToZenHome]);

  const runSearch = (q: string) => {
    const query = q.trim().slice(0, 100);
    if (!query) {
      toast('请输入想看的影视名称', 'info');
      inputRef.current?.focus();
      return;
    }
    if (selectedSources.length === 0) {
      toast('请先添加并启用至少一个点播源', 'warning');
      requestShowSettings('sources');
      return;
    }
    inputRef.current?.blur();
    searchHistory.record(query);
    router.push(`/?s=${encodeURIComponent(query)}`, { scroll: false });
    triggerProjection('search');
  };

  // 移动端开播衔接：舞台柔和淡入暗场 + 底部 Q 光圈对焦炫光 → 无缝进入 /watch 自下而上显影秒播
  const triggerMobileCinemaLaunch = (href: string, title?: string) => {
    if (cinemaLaunch !== 'idle') return;
    clearTimers();
    markCinemaLaunchHandoff(title);
    setCinemaLaunch('launching');
    const rect = stageRef.current?.getBoundingClientRect();
    const w = rect?.width || window.innerWidth || 390;
    const h = rect?.height || window.innerHeight || 844;
    vfxRef.current?.spawnEnergyCharge(w * 0.5, h - 43);
    vfxRef.current?.fireChromaticWave();
    vfxRef.current?.setBeamTarget(0.2);
    schedule(() => {
      router.push(href);
    }, 380);
  };

  // 底部掌心轮盘四向交互状态机（按住 Q 弹出）
  const handleMobilePortal = useCallback(
    (portalId: MobilePortalId): boolean => {
      if (portalId === 'back') {
        if (activePanel === 'search' && smartSearchRef.current?.exitFinalist()) {
          return true;
        }
        if (window.history.length > 1) {
          router.back();
          return false;
        }
        returnToZenHome();
        return false;
      }
      if (portalId === 'home') {
        returnToZenHome();
        return false;
      }
      if (portalId === 'hot') {
        openProjectedPanel(activePanel === 'hot' ? 'history' : 'hot');
        return true;
      }
      if (portalId === 'settings') {
        if (activePanel === 'settings') {
          router.push('/live');
          return false;
        }
        openProjectedPanel('settings');
        return true;
      }
      return false;
    },
    [activePanel, openProjectedPanel, returnToZenHome, router]
  );

  // 底部轻点抽屉菜单就地切换
  const handleMobileNavSelect = useCallback(
    (action: string): boolean => {
      if (action === 'home') {
        returnToZenHome();
        return true;
      }
      if (action === 'hot' || action === 'history' || action === 'settings') {
        openProjectedPanel(action);
        return true;
      }
      return false;
    },
    [openProjectedPanel, returnToZenHome]
  );

  const showUnifiedMobileProjector = projected && docked && !folding && cinemaLaunch === 'idle';

  const isSearching = Boolean(urlQuery) && searchQuery.isFetching && !searchQuery.data;
  const streamedList = useMemo(() => streamedOutcomes.flatMap((o) => o.list), [streamedOutcomes]);
  const list = useMemo(() => {
    if (searchQuery.data) {
      if (streamedOutcomes.length > 0) return streamedList;
      return searchQuery.data.list;
    }
    return isSearching ? streamedList : [];
  }, [searchQuery.data, isSearching, streamedList, streamedOutcomes.length]);

  const searchTotal = selectedSources.length;
  const searchFinished = Boolean(searchQuery.data) && !searchQuery.isFetching;
  const searchDone = searchFinished
    ? searchTotal
    : Math.min(searchTotal, new Set(streamedOutcomes.map((o) => o.sourceKey)).size);

  return (
    <div
      ref={stageRef}
      className="qtv-stage relative min-h-screen-safe h-[100dvh] w-full overflow-hidden select-none"
    >
      {/* 双层 60fps 光学体积光与四套主题环境点缀引擎（移动端向上投影） */}
      <QtvVfxCanvas
        ref={vfxRef}
        theme={visualTheme}
        upward
        projected={projected}
        qAnchorNormX={0.5}
        qAnchorNormY={0.37}
        onButterflyPerch={setPerchedGlow}
        onMagmaPulse={() => {
          setMagmaPulse(true);
          window.setTimeout(() => setMagmaPulse(false), 1100);
        }}
      />

      {/* 核心 Q 放映机（待机居中，投影下冲至底栏中央 43px 处后 1:1 交接给底部 MobileProjector） */}
      {!showUnifiedMobileProjector && cinemaLaunch === 'idle' && (
        <div className={cn('qtv-m-q-actor', docked && 'docked')}>
          <div className="relative flex items-center justify-center">
            {/* 移动端问候气泡固定于 Q 右上角，留出呼吸空间 */}
            {!projected && !folding && bootPhase === 'ready' && (
              <div
                className="pointer-events-none absolute -top-9 left-[76%] whitespace-nowrap rounded-2xl rounded-bl-sm border border-line/70 bg-card/85 px-3 py-1.5 text-[11px] font-medium text-content shadow-card backdrop-blur-md animate-fade-in"
              >
                {greeting}
              </div>
            )}

            <button
              type="button"
              aria-label="QTV 核心投影仪"
              onClick={() => {
                if (projected) return;
                setQAnimClass('qtv-spin');
                const rect = stageRef.current?.getBoundingClientRect();
                if (rect) vfxRef.current?.spawnStarBurst(rect.width * 0.5, rect.height * 0.37, 16, 1.0);
                schedule(() => setQAnimClass(''), 620);
              }}
              className={cn(
                'relative rounded-full p-1 transition-transform duration-300 focus:outline-none',
                qAnimClass,
                perchedGlow && 'scale-[1.06] drop-shadow-[0_0_22px_rgba(125,211,252,0.75)]',
                magmaPulse && 'scale-[1.08] drop-shadow-[0_0_24px_rgba(255,90,31,0.85)]'
              )}
            >
              <QEmblem theme={visualTheme} size={78} uid="mobile-stage" />
            </button>
          </div>
        </div>
      )}

      {/* 禅意首页中央搜索工作区（与 Q 保持舒展垂直间距） */}
      {!projected && (
        <div
          className={cn(
            'absolute inset-x-0 top-[47%] z-20 px-5 transition-all duration-500',
            bootPhase !== 'ready' && 'opacity-0 translate-y-4 pointer-events-none',
            folding && 'opacity-0 -translate-y-12 scale-90 pointer-events-none'
          )}
        >
          <div className="mx-auto w-full max-w-md space-y-3.5">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                runSearch(input);
              }}
            >
              <div className="mobile-search-shell flex items-center min-h-[50px] pl-4 pr-1.5 rounded-full border border-line/75 bg-card/85 shadow-card backdrop-blur-xl">
                <Icon name="search" className="w-4 h-4 text-faint shrink-0 mr-2.5" />
                <input
                  ref={inputRef}
                  className="flex-1 min-w-0 bg-transparent text-sm text-content placeholder:text-faint focus:outline-none"
                  placeholder="搜索电影、剧集、综艺、动漫..."
                  value={input}
                  maxLength={100}
                  onChange={(e) => setInput(e.target.value)}
                  aria-label="搜索影片"
                />
                {input && (
                  <button
                    type="button"
                    className="pressable shrink-0 p-1.5 mr-1 rounded-full text-faint hover:text-content"
                    onClick={() => setInput('')}
                    aria-label="清空输入"
                  >
                    <Icon name="close" className="w-4 h-4" />
                  </button>
                )}
                <button
                  type="submit"
                  className="btn-primary !py-2 !px-4 !rounded-full text-xs font-semibold shrink-0"
                >
                  投影
                </button>
              </div>
            </form>

            {searchHistory.matches.length > 0 && (
              <div className="flex flex-wrap justify-center gap-1.5 px-1">
                {searchHistory.matches.slice(0, 6).map((h) => (
                  <button
                    key={h.text}
                    type="button"
                    onClick={() => {
                      setInput(h.text);
                      runSearch(h.text);
                    }}
                    className="pressable rounded-full border border-line/60 bg-card/75 px-3 py-1 text-[11px] text-muted hover:text-content backdrop-blur-md truncate max-w-[9rem]"
                  >
                    {h.text}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* 首页底部微标：左下源就绪雷达 + 右下作者与版本号 */}
      {!projected && bootPhase === 'ready' && !folding && (
        <div className="pointer-events-none fixed inset-x-4 bottom-[calc(92px_+_env(safe-area-inset-bottom))] z-20 flex items-center justify-between text-[11px] text-faint">
          <button
            type="button"
            onClick={() => requestShowSettings('sources')}
            className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-line/60 bg-card/70 px-2.5 py-1 backdrop-blur-md text-muted hover:text-content transition-colors"
          >
            <span className={cn('qtv-src-radar', selectedSources.length > 0 ? 'text-emerald-500' : 'text-amber-500')}>
              <i />
              <span className="h-1.5 w-1.5 rounded-full bg-current" />
            </span>
            <span className="num">
              {selectedSources.length > 0 ? `${selectedSources.length} 源就绪` : '配置片源'}
            </span>
          </button>

          <span className="font-mono text-[10px] tracking-wider opacity-75">
            HapyRain · v{version ?? '2.0.0'}
          </span>
        </div>
      )}

      {/* 全息投影内容画布（位于背景光幕之上、前景星芒之下；无顶部返回按钮，由底部 Q 放映机轮盘统一接管） */}
      {projected && (
        <div
          ref={projScrollRef}
          className={cn(
            'qtv-m-stage-coupled relative z-10 h-full overflow-y-auto overflow-x-hidden px-4 safe-top-sm pb-[calc(96px_+_env(safe-area-inset-bottom))] transition-all duration-500',
            cardsVisible ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-6 pointer-events-none',
            cinemaLaunch !== 'idle' && 'qtv-stage-absorbing'
          )}
        >
          <div className="mx-auto max-w-3xl space-y-3.5">
            {/* 顶部极简内容条（彻底移除旧版「← 首页」按钮） */}
            <div className="flex items-center gap-2">
              {activePanel === 'search' ? (
                <form
                  className="flex-1 min-w-0"
                  onSubmit={(e) => {
                    e.preventDefault();
                    runSearch(input);
                  }}
                >
                  <div className="flex items-center h-9 pl-3.5 pr-1 rounded-full border border-line/70 bg-card/85 backdrop-blur-md">
                    <Icon name="search" className="w-3.5 h-3.5 text-faint shrink-0 mr-2" />
                    <input
                      className="flex-1 min-w-0 bg-transparent text-xs text-content placeholder:text-faint focus:outline-none"
                      placeholder="继续搜索片名..."
                      value={input}
                      maxLength={100}
                      onChange={(e) => setInput(e.target.value)}
                    />
                    <button
                      type="submit"
                      className="btn-primary !py-1 !px-3 !rounded-full text-[11px] font-semibold shrink-0"
                    >
                      搜索
                    </button>
                  </div>
                </form>
              ) : (
                <div className="flex-1 min-w-0 flex items-center justify-between px-0.5">
                  <h2 className="text-sm font-bold text-content truncate min-w-0">
                    {activePanel === 'hot' ? '热门影单' : activePanel === 'history' ? '最近观看' : activePanel === 'live' ? '电视直播' : '设置与片库'}
                  </h2>
                  {activePanel === 'hot' && (
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => setHomeTab('tv')}
                        className={cn('chip !py-1 !text-[11px]', homeTab === 'tv' && 'bg-accent/15 text-accent border-accent/30')}
                      >
                        剧集
                      </button>
                      <button
                        type="button"
                        onClick={() => setHomeTab('movie')}
                        className={cn('chip !py-1 !text-[11px]', homeTab === 'movie' && 'bg-accent/15 text-accent border-accent/30')}
                      >
                        电影
                      </button>
                    </div>
                  )}
                  {activePanel === 'history' && (
                    <button
                      type="button"
                      onClick={requestShowHistory}
                      className="text-xs font-medium text-accent shrink-0"
                    >
                      管理全部
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* 投影面板 1：智能全息寻片舞台 */}
            {activePanel === 'search' && (
              <SmartSearchStage
                ref={smartSearchRef}
                query={urlQuery}
                list={list}
                isSearching={Boolean(urlQuery) && searchQuery.isFetching}
                searchDone={searchDone}
                searchTotal={searchTotal}
                hasSources={selectedSources.length > 0}
                mobile
                vfxRef={vfxRef}
                onPhaseChange={setSearchPhase}
                onLaunchWatch={(href, meta) => triggerMobileCinemaLaunch(href, meta.title)}
              />
            )}

            {/* 投影面板 2：热门影单 */}
            {activePanel === 'hot' && (
              <section aria-label="热门影单">
                {recommendItems.length > 0 ? (
                  <div className="grid grid-cols-3 gap-2.5">
                    {recommendItems.map((item) => (
                      <button
                        key={`${homeTab}_${item.id}`}
                        type="button"
                        onClick={() => {
                          setInput(item.title);
                          runSearch(item.title);
                        }}
                        className="spatial-card pressable relative aspect-[2/3] !rounded-2xl text-left overflow-hidden border border-line/60 bg-card"
                      >
                        <SmartImage
                          url={item.cover}
                          mode={homeTab === 'movie' ? 'proxy' : imageProxyMode}
                          customProxy={homeTab === 'movie' ? undefined : customImageProxy}
                          alt={item.title}
                          className="absolute inset-0 w-full h-full object-cover"
                        />
                        <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-transparent to-transparent" />
                        {item.rating && (
                          <span className="absolute top-1.5 right-1.5 rounded-md bg-black/60 px-1.5 py-0.5 text-[9px] font-semibold text-amber-300 backdrop-blur">
                            {item.rating}
                          </span>
                        )}
                        <span className="absolute inset-x-2 bottom-2 text-[11px] font-semibold text-white truncate">
                          {item.title}
                        </span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="card p-10 text-center text-xs text-faint bg-card/80">
                    {recommendations.isError ? '热门榜单加载失败，请稍后重试' : '正在加载热门榜单...'}
                  </div>
                )}
              </section>
            )}

            {/* 投影面板 3：观看历史 */}
            {activePanel === 'history' && (
              <section aria-label="观看历史">
                {recentHistory && recentHistory.length > 0 ? (
                  <div className="grid grid-cols-3 gap-2.5">
                    {recentHistory.map((item) => {
                      const src = resolveSource({ customAPIs, envSources }, item.sourceKey);
                      const hasPct =
                        item.playbackPosition > 10 &&
                        item.duration > 0 &&
                        item.playbackPosition < item.duration * 0.95;
                      const pct = hasPct ? Math.round((item.playbackPosition / item.duration) * 100) : 0;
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
                          key={`${item.sourceKey}_${item.vodId}`}
                          href={href}
                          onClick={(e) => {
                            e.preventDefault();
                            triggerMobileCinemaLaunch(href, item.title);
                          }}
                          className="pressable group relative rounded-2xl overflow-hidden border border-line/60 bg-card shadow-card"
                        >
                          <div className="relative aspect-[2/3] bg-chip">
                            {item.pic ? (
                              <SmartImage
                                url={item.pic}
                                mode={imageProxyMode}
                                customProxy={customImageProxy}
                                alt={item.title}
                                className="w-full h-full object-cover"
                              />
                            ) : (
                              <div className="w-full h-full flex items-center justify-center">
                                <Icon name="play" className="w-6 h-6 text-faint" />
                              </div>
                            )}
                            <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/15 to-transparent" />
                            <div className="absolute bottom-2 inset-x-2">
                              <span className="block text-[10px] font-medium text-white/90 num truncate">
                                {item.totalEpisodes > 1 ? `第 ${item.episodeIndex + 1} 集` : '正片'}
                                {hasPct ? ` · ${formatTime(item.playbackPosition)}` : ''}
                              </span>
                              {hasPct && (
                                <div className="mt-1 h-1 w-full rounded-full bg-white/25 overflow-hidden">
                                  <div className="h-full bg-accent rounded-full" style={{ width: `${pct}%` }} />
                                </div>
                              )}
                            </div>
                          </div>
                          <div className="p-2">
                            <div className="text-[11px] font-semibold text-content truncate">{item.title}</div>
                          </div>
                        </Link>
                      );
                    })}
                  </div>
                ) : (
                  <EmptyState
                    icon="clock"
                    title="暂无观看记录"
                    description="开始播放任意影片后，这里会自动记录进度"
                    className="!py-12"
                  />
                )}
              </section>
            )}

            {/* 投影面板 4：电视直播（内嵌在全息画布内，不跳出五槽底栏） */}
            {activePanel === 'live' && <div className="qtv-panel-enter"><MobileLiveWorkbench /></div>}

            {/* 投影面板 5：设置与片库（四套主题切换 + 片源与偏好直控） */}
            {activePanel === 'settings' && <div className="qtv-panel-enter"><ProfileHubContent /></div>}
          </div>
        </div>
      )}

      {/* 禅意首页对称快捷底栏：仅在待机首页展示；进入投影态后优雅淡隐，交由掌心 Q 放映机轮盘全权接管 */}
      <nav
        aria-label="主导航"
        className={cn(
          'fixed inset-x-3 bottom-[calc(10px_+_env(safe-area-inset-bottom))] z-30 flex justify-center pointer-events-none transition-all duration-300',
          (projected || folding || bootPhase !== 'ready') && 'opacity-0 translate-y-4 pointer-events-none'
        )}
      >
        <div className={cn('qtv-m-dock', !projected && !folding && bootPhase === 'ready' ? 'pointer-events-auto' : 'pointer-events-none')}>
          <button
            type="button"
            onClick={() => openProjectedPanel('history')}
            className="qtv-m-dock-btn pressable h-[52px]"
          >
            <Icon name="clock" className="w-[18px] h-[18px]" />
            <span>历史</span>
          </button>

          <button
            type="button"
            onClick={() => openProjectedPanel('hot')}
            className="qtv-m-dock-btn pressable h-[52px]"
          >
            <Icon name="compass" className="w-[18px] h-[18px]" />
            <span>热门</span>
          </button>

          {/* 中央 Q 投影底座槽 */}
          <div className="flex items-center justify-center">
            <div
              className="h-12 w-12 rounded-full border border-dashed border-line/70 bg-chip/35 transition-all duration-300"
              aria-hidden="true"
            />
          </div>

          <button
            type="button"
            onClick={() => router.push('/live')}
            className="qtv-m-dock-btn pressable h-[52px]"
          >
            <Icon name="tv" className="w-[18px] h-[18px]" />
            <span>直播</span>
          </button>

          <button
            type="button"
            onClick={() => openProjectedPanel('settings')}
            className="qtv-m-dock-btn pressable h-[52px]"
          >
            <Icon name="sliders" className="w-[18px] h-[18px]" />
            <span>设置</span>
          </button>
        </div>
      </nav>

      {/* 投影态底部掌心「Q 放映机」（轻点菜单 / 按住弹出四向扇形轮盘，零断层衔接播放页与二级页） */}
      {showUnifiedMobileProjector && (
        <MobileProjector
          mode="page"
          hideAmbientLayers
          activePanel={activePanel}
          routeKey={`${urlQuery}|${urlProj}`}
          backSublabel={activePanel === 'search' && searchPhase === 'finalist' ? '退回选片' : undefined}
          stageRef={projScrollRef}
          onPortalAction={handleMobilePortal}
          onNavSelect={handleMobileNavSelect}
        />
      )}

      {/* 移动端开播跨页光学衔接（底部原位对焦炫光 + 四周暗角柔合） */}
      {cinemaLaunch !== 'idle' && (
        <>
          <div aria-hidden="true" className="qtv-launch-vignette fixed inset-0 z-[65] pointer-events-none" />
          <div
            aria-hidden="true"
            className="qtv-m-launch-dock-actor fixed left-1/2 bottom-[calc(17px_+_env(safe-area-inset-bottom))] z-[70] w-[52px] h-[52px] flex items-center justify-center pointer-events-none select-none"
          >
            <span className="qtv-launch-dock-flare" />
            <span className="qtv-launch-dock-ring" />
            <QEmblem theme={visualTheme} size={38} uid="m-launch-dock" className="relative z-10" />
          </div>
        </>
      )}

      <Header hideProjector />
    </div>
  );
}

/**
 * 移动端个人中心与设置页（集成四套原创主题切换、片源与观影偏好）
 */
function ProfileHubView() {
  const { version } = useAuth();
  const [playedMin, setPlayedMin] = useState(0);

  useEffect(() => {
    setPlayedMin(playedMinutesToday());
  }, []);

  return (
    <div className="min-h-screen-safe flex flex-col pb-[calc(92px_+_env(safe-area-inset-bottom))]">
      <header className="safe-top-md px-4 pb-2 flex items-center justify-between">
        <div>
          <h1 className="text-lg font-extrabold tracking-tight text-content">设置与片库</h1>
          {playedMin > 0 && (
            <p className="text-[11px] text-faint mt-0.5 num">今日已观影 {playedMin} 分钟</p>
          )}
        </div>
        <span className="rounded-full border border-line/70 bg-card px-3 py-1 text-[11px] font-mono text-muted">
          v{version ?? '2.0.0'}
        </span>
      </header>

      <main className="page-in flex-1 max-w-2xl w-full mx-auto px-4 pt-2 pb-4">
        <ProfileHubContent />
      </main>

      <Header />
    </div>
  );
}

function ProfileHubContent() {
  const store = useAppStore();
  const { version } = useAuth();
  const [aboutOpen, setAboutOpen] = useState(false);
  const nativeShell = useNativeOrDesktopShell();

  const historyCount = useLiveQuery(() => db.history.count(), []) ?? 0;
  const downloadCount = useLiveQuery(() => db.downloads.count(), []) ?? 0;

  const enabledVodCount = store.selectedKeys.length;
  const totalVodCount = store.customAPIs.length + store.envSources.length;
  const enabledLiveCount = store.liveSelectedUrls.length;
  const skipMarkMovies = Object.keys(store.skipMarks).length;

  return (
    <div className="space-y-4">
        {/* 四套原创视觉主题切换 */}
        <section className="card p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-bold tracking-wide text-muted">外观与视觉主题</h2>
            <span className="text-[11px] text-faint">全端实时同步</span>
          </div>
          <ThemeSelector compact />
        </section>

        {/* 核心片库与数据源四宫格 */}
        <section className="grid grid-cols-2 gap-2.5">
          <button
            type="button"
            onClick={requestShowHistory}
            className="pressable card p-3.5 text-left flex flex-col justify-between gap-2"
          >
            <div className="flex items-center justify-between">
              <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-accent/15 text-accent">
                <Icon name="clock" className="w-4 h-4" />
              </span>
              <span className="text-xs font-bold text-content num">{historyCount} 条</span>
            </div>
            <div>
              <div className="text-sm font-semibold text-content">观看历史</div>
              <div className="text-[11px] text-faint">断点续播与记录管理</div>
            </div>
          </button>

          <button
            type="button"
            onClick={requestShowDownloadManager}
            className="pressable card p-3.5 text-left flex flex-col justify-between gap-2"
          >
            <div className="flex items-center justify-between">
              <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-indigo-500/15 text-indigo-400">
                <Icon name="download" className="w-4 h-4" />
              </span>
              <span className="text-xs font-bold text-content num">{downloadCount} 任务</span>
            </div>
            <div>
              <div className="text-sm font-semibold text-content">离线下载</div>
              <div className="text-[11px] text-faint">本机边下边存为 MP4</div>
            </div>
          </button>

          <button
            type="button"
            onClick={() => requestShowSettings('sources')}
            className="pressable card p-3.5 text-left flex flex-col justify-between gap-2"
          >
            <div className="flex items-center justify-between">
              <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400">
                <Icon name="link" className="w-4 h-4" />
              </span>
              <span className="text-xs font-bold text-accent num">
                {enabledVodCount}/{totalVodCount} 源
              </span>
            </div>
            <div>
              <div className="text-sm font-semibold text-content">数据源与订阅</div>
              <div className="text-[11px] text-faint">点播源 · 直播 {enabledLiveCount} 个</div>
            </div>
          </button>

          <button
            type="button"
            onClick={() => requestShowSettings('data')}
            className="pressable card p-3.5 text-left flex flex-col justify-between gap-2"
          >
            <div className="flex items-center justify-between">
              <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-amber-500/15 text-amber-400">
                <Icon name="sliders" className="w-4 h-4" />
              </span>
              <Icon name="chevronRight" className="w-4 h-4 text-faint" />
            </div>
            <div>
              <div className="text-sm font-semibold text-content">备份与高级设置</div>
              <div className="text-[11px] text-faint">配置导入导出与缓存清理</div>
            </div>
          </button>
        </section>

        {/* 观影与播放偏好直切 */}
        <section className="card divide-y divide-line/60 overflow-hidden">
          <div className="px-4 py-2.5 bg-surface/60">
            <h2 className="text-xs font-bold tracking-wide text-muted">观影体验与智能过滤</h2>
          </div>

          <div className="px-4 py-3 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-sm font-medium text-content">智能去广告切片</div>
              <div className="text-xs text-faint">播放时自动跳过插播广告</div>
            </div>
            <Switch
              checked={store.adFilter}
              onChange={(v) => store.updateSettings({ adFilter: v })}
              label="智能去广告切片"
            />
          </div>

          <div className="px-4 py-3 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-sm font-medium text-content">剧集自动连播</div>
              <div className="text-xs text-faint">本集播完后自动无缝切入下一集</div>
            </div>
            <Switch
              checked={store.autoplayNext}
              onChange={(v) => store.updateSettings({ autoplayNext: v })}
              label="剧集自动连播"
            />
          </div>

          <div className="px-4 py-3 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-sm font-medium text-content">
                自动跳过片头片尾{skipMarkMovies > 0 ? ` · 已标 ${skipMarkMovies} 部` : ''}
              </div>
              <div className="text-xs text-faint">命中标记的片头与片尾区间时自动跳过</div>
            </div>
            <Switch
              checked={store.autoSkipSegments}
              onChange={(v) => store.updateSettings({ autoSkipSegments: v })}
              label="自动跳过片头片尾"
            />
          </div>

          <div className="px-4 py-3 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-sm font-medium text-content">人声音量增强</div>
              <div className="text-xs text-faint">人声偏小时自动提升响度</div>
            </div>
            <Switch
              checked={store.volumeBoost}
              onChange={(v) => store.updateSettings({ volumeBoost: v })}
              label="人声音量增强"
            />
          </div>

          <div className="px-4 py-3 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-sm font-medium text-content">息屏底边细进度条</div>
              <div className="text-xs text-faint">全屏收起控制栏后保留底边细进度线</div>
            </div>
            <Switch
              checked={store.miniProgressBar}
              onChange={(v) => store.updateSettings({ miniProgressBar: v })}
              label="息屏底边细进度条"
            />
          </div>

          {nativeShell && (
            <div className="px-4 py-3 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-sm font-medium text-content">允许内网直播源</div>
                <div className="text-xs text-faint">仅放行局域网自建 IPTV（如 192.168.x.x / udpxy），点播代理与本机回环仍严格拦截</div>
              </div>
              <Switch
                checked={store.liveAllowPrivate}
                onChange={(v) => store.updateSettings({ liveAllowPrivate: v })}
                label="允许内网直播源"
              />
            </div>
          )}
        </section>

        <button
          type="button"
          onClick={() => setAboutOpen(true)}
          className="pressable card w-full p-3.5 flex items-center justify-between gap-3 text-left"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-chip text-muted">
              <Icon name="shield" className="w-4 h-4" />
            </span>
            <div className="min-w-0">
              <div className="text-sm font-medium text-content">关于 QTV</div>
              <div className="text-[11px] text-faint truncate">
                版本 v{version ?? '2.0.0'} · 开源协议 · 致谢
              </div>
            </div>
          </div>
          <Icon name="chevronRight" className="w-4 h-4 text-faint shrink-0" />
        </button>

      <SiteFooter />
      <AboutDialog open={aboutOpen} onClose={() => setAboutOpen(false)} version={version} />
    </div>
  );
}

const REPO_URL = 'https://github.com/HapyRain/QTV';

function AboutDialog({
  open,
  onClose,
  version,
}: {
  open: boolean;
  onClose: () => void;
  version: string | null;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open || typeof document === 'undefined') return null;

  // 弹窗挂在 body 下：外层投影容器的 transform/overflow 会把 position:fixed 劫持成局部定位
  return createPortal(
    <div
      className="fixed inset-0 z-[120] flex items-center justify-center px-4 py-6 bg-black/45 backdrop-blur-md animate-fade-in"
      role="dialog"
      aria-modal="true"
      aria-label="关于 QTV"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="qtv-drawer-panel qtv-panel-enter relative w-full max-w-sm max-h-[82dvh] overflow-y-auto p-5">
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭"
          className="pressable absolute right-3 top-3 p-1.5 rounded-full bg-chip text-muted hover:text-content"
        >
          <Icon name="close" className="w-4 h-4" />
        </button>

        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/icons/icon-192.png"
          alt="QTV"
          className="w-12 h-12 rounded-2xl ring-1 ring-white/10"
        />
        <h2 className="mt-3 text-base font-extrabold tracking-tight text-content">
          QTV <span className="text-xs font-medium text-faint num">v{version ?? '2.0.0'}</span>
        </h2>
        <p className="mt-1 text-[11px] text-faint">本机影视聚合播放器</p>

        <p className="mt-3 text-xs leading-relaxed text-muted">
          本应用只负责聚合你自行配置的第三方数据源，并播放你选中的流。不存储、不分发任何影视资源，
          内容与版权均归第三方站点及权利人所有。
        </p>

        <div className="mt-4 space-y-2 text-xs">
          <a
            href={REPO_URL}
            className="pressable flex items-center justify-between gap-3 rounded-xl bg-chip/70 px-3 py-2.5 text-content"
          >
            <span className="flex items-center gap-2 shrink-0">
              <Icon name="link" className="w-4 h-4 text-accent" />
              开源仓库
            </span>
            <span className="text-faint truncate">github.com/HapyRain/QTV</span>
          </a>
          <div className="flex items-center justify-between gap-3 rounded-xl bg-chip/70 px-3 py-2.5">
            <span className="flex items-center gap-2 text-content">
              <Icon name="shield" className="w-4 h-4 text-accent" />
              开源协议
            </span>
            <span className="text-faint">GNU AGPL-3.0</span>
          </div>
          <div className="rounded-xl bg-chip/70 px-3 py-2.5 text-faint leading-relaxed">
            致谢：ArtPlayer · hls.js · Next.js，以及所有公开数据源的作者
          </div>
        </div>

        <p className="mt-4 text-center text-[11px] text-faint">感谢使用，欢迎在仓库点亮 Star 支持项目</p>
      </div>
    </div>,
    document.body
  );
}
