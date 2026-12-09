'use client';

import { useEffect, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { SourceManagerDrawer } from './source-manager';
import { HistoryPanel } from './history-panel';
import { Icon } from './icon';
import { WatchProjector } from './holographic/watch-projector';
import { MobileProjector } from './holographic/mobile-projector';
import { OnboardingGuide, hasCompletedOnboarding } from './holographic/onboarding-guide';
import { useToast } from './toast';
import { cn } from '@/lib/utils';
import { useDesktopShell } from '@/lib/desktop';

export function requestShowHistory(): void {
  window.dispatchEvent(new CustomEvent('libretv:open-history'));
}

export function requestShowSettings(tab?: 'sources' | 'prefs' | 'data'): void {
  window.dispatchEvent(new CustomEvent('libretv:open-settings', { detail: tab }));
}

export function requestShowOnboarding(): void {
  window.dispatchEvent(new CustomEvent('qtv:open-onboarding'));
}

/** 迷你悬浮窗形态同步到根节点：CSS 与播放页据此收起侧栏/子顶栏，只留画面 */
function applyMiniMode(mini: boolean): void {
  if (typeof document === 'undefined') return;
  document.documentElement.classList.toggle('qtv-mini-mode', Boolean(mini));
}

export function Header({ showSearch = false, hideProjector = false }: { showSearch?: boolean; hideProjector?: boolean }) {
  void showSearch;
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { toast } = useToast();
  // 首帧恒为 false，静态导出的 HTML 与移动端一致，避免桌面壳 hydration 不匹配
  const desktop = useDesktopShell();

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [onboardOpen, setOnboardOpen] = useState(false);
  const [winState, setWinState] = useState({ isMaximized: false, isAlwaysOnTop: false, isMiniMode: false });

  const currentTab = searchParams?.get('tab') || '';
  // 移动端原生 WebView 可能以 /index.html 或 /assets/www/index.html 作为首页地址
  const isRootPath = pathname === '/' || /\/index\.html?$/.test(pathname || '');

  useEffect(() => {
    if (hasCompletedOnboarding()) return;
    // 延后到启动动画之后再平滑弹出首次操作引导
    const timer = window.setTimeout(() => setOnboardOpen(true), 2400);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    const desk = (window as unknown as { QTVDesktop?: { getState?: () => Promise<typeof winState>; onStateChange?: (cb: (s: typeof winState) => void) => () => void } }).QTVDesktop;
    if (desk?.getState) {
      desk.getState().then((s) => {
        if (!s) return;
        setWinState(s);
        applyMiniMode(Boolean(s.isMiniMode));
      }).catch(() => {});
    }
    if (desk?.onStateChange) {
      return desk.onStateChange((s) => {
        if (!s) return;
        setWinState(s);
        applyMiniMode(Boolean(s.isMiniMode));
      });
    }
  }, []);

  useEffect(() => {
    // 桌面端：历史 / 设置 / 缓存 / 片源改成独立整页，事件只做路由跳转；
    // 移动端保持原抽屉行为（底部导航与「我的」页仍依赖它）。
    const onShowHistory = () => {
      if (desktop) router.push('/history');
      else setHistoryOpen(true);
    };
    const onShowOnboarding = () => setOnboardOpen(true);
    const onShowSettings = (e: Event) => {
      const detail = (e as CustomEvent<string | undefined>).detail;
      if (desktop) {
        router.push(detail === 'sources' ? '/sources' : '/settings');
        return;
      }
      if (detail) {
        try {
          const raw = localStorage.getItem('libretv-settings-tab');
          const parsed = raw ? JSON.parse(raw) : {};
          localStorage.setItem('libretv-settings-tab', JSON.stringify({ ...parsed, primary: detail }));
        } catch {
          /* ignore */
        }
      }
      setSettingsOpen(true);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (pathname !== '/') router.push('/', { scroll: false });
      }
    };
    window.addEventListener('libretv:open-history', onShowHistory);
    window.addEventListener('libretv:open-settings', onShowSettings);
    window.addEventListener('qtv:open-onboarding', onShowOnboarding);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('libretv:open-history', onShowHistory);
      window.removeEventListener('libretv:open-settings', onShowSettings);
      window.removeEventListener('qtv:open-onboarding', onShowOnboarding);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [router, desktop, pathname]);

  const handleWinControl = (action: 'minimize' | 'maximize' | 'close' | 'pin' | 'mini') => {
    const desk = (window as unknown as { QTVDesktop?: Record<string, () => Promise<boolean>> }).QTVDesktop;
    if (action === 'minimize') {
      desk?.minimize?.();
    } else if (action === 'maximize') {
      if (desk?.maximize) {
        desk.maximize().then((max) => setWinState((prev) => ({ ...prev, isMaximized: Boolean(max) })));
      } else if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      } else {
        document.documentElement.requestFullscreen?.().catch(() => {});
      }
    } else if (action === 'close') {
      if (desk?.close) desk.close();
      else window.close();
    } else if (action === 'pin') {
      if (desk?.togglePin) {
        desk.togglePin().then((pinned) => {
          setWinState((prev) => ({ ...prev, isAlwaysOnTop: Boolean(pinned) }));
          toast(pinned ? '已开启窗口置顶' : '已取消窗口置顶', 'info');
        });
      } else {
        setWinState((prev) => {
          const next = !prev.isAlwaysOnTop;
          toast(next ? '已开启窗口置顶' : '已取消窗口置顶', 'info');
          return { ...prev, isAlwaysOnTop: next };
        });
      }
    } else if (action === 'mini') {
      if (desk?.toggleMini) {
        desk.toggleMini().then((mini) => {
          setWinState((prev) => ({ ...prev, isMiniMode: Boolean(mini) }));
          applyMiniMode(Boolean(mini));
        });
      }
    }
  };

  if (!desktop) {
    // 移动端彻底收口：移除旧三键底栏 qtv-m-dock-3，所有非全息首页（直播 / 关于 / 个人中心 / 播放页兜底）
    // 统一由底部掌心「Q 放映机」接管轻点菜单与按住扇形轮盘。
    const isHolographicHome = isRootPath && currentTab !== 'profile';
    const showMobileProjector = !isHolographicHome && !hideProjector;
    return (
      <>
        {showMobileProjector && <MobileProjector mode="page" />}
        <SourceManagerDrawer open={settingsOpen} onClose={() => setSettingsOpen(false)} />
        <HistoryPanel open={historyOpen} onClose={() => setHistoryOpen(false)} />
        <OnboardingGuide open={onboardOpen} onClose={() => setOnboardOpen(false)} />
      </>
    );
  }

  // v2.0.0 全端统一全息极简顶栏：
  // 左上角彻底摒弃传统软件返回/菜单按钮，所有非首页桌面页面（设置 / 直播 / 片源 / 缓存 / 历史 / 关于 / 播放）
  // 统一由顶部正中贯穿式「Q 放映机」接管轻点抽屉与四向物理拖拽导航，消除跨页交互断层。
  const isZenHome = isRootPath;
  const showPageProjector = !isZenHome && !hideProjector;

  return (
    <>
      <header className="fixed top-0 inset-x-0 z-50 desktop-titlebar qtv-titlebar-zen flex items-center justify-between px-4 select-none">
        <div className="desktop-no-drag flex items-center gap-2" />

        {/* 右侧极简原生窗口控制按钮 */}
        <div className="desktop-no-drag flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => handleWinControl('pin')}
            title={winState.isAlwaysOnTop ? '取消置顶' : '窗口置顶'}
            className={cn(
              'p-1.5 rounded-lg transition-colors',
              winState.isAlwaysOnTop ? 'bg-accent/20 text-accent' : 'text-muted hover:text-content hover:bg-hover'
            )}
          >
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className="w-3.5 h-3.5"><path d="M5.5 2.5h5l-1 4 2 2v1.5h-3v3.5l-.5 1-.5-1V10h-3V8.5l2-2-1-4Z" strokeLinejoin="round"/></svg>
          </button>
          {/* v2.0 暂不上线迷你悬浮窗：布局未收敛，先隐藏入口，后续版本恢复。
          <button
            type="button"
            onClick={() => handleWinControl('mini')}
            title="迷你悬浮窗"
            className={cn(
              'p-1.5 rounded-lg transition-colors',
              winState.isMiniMode ? 'bg-accent/20 text-accent' : 'text-muted hover:text-content hover:bg-hover'
            )}
          >
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className="w-3.5 h-3.5"><rect x="2" y="3" width="12" height="10" rx="1.8"/><rect x="7.5" y="7.5" width="5" height="4" rx="0.8" fill="currentColor" stroke="none"/></svg>
          </button>
          */}
          <div className="h-3.5 w-px bg-line/60 mx-0.5" />
          <button
            type="button"
            onClick={() => handleWinControl('minimize')}
            title="最小化"
            className="p-1.5 rounded-lg text-muted hover:text-content hover:bg-hover transition-colors"
          >
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" className="w-3.5 h-3.5"><path d="M3.5 8h9" strokeLinecap="round"/></svg>
          </button>
          <button
            type="button"
            onClick={() => handleWinControl('maximize')}
            title={winState.isMaximized ? '向下还原' : '最大化'}
            className="p-1.5 rounded-lg text-muted hover:text-content hover:bg-hover transition-colors"
          >
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className="w-3.5 h-3.5"><rect x="3.5" y="3.5" width="9" height="9" rx="1.5"/></svg>
          </button>
          <button
            type="button"
            onClick={() => handleWinControl('close')}
            title="关闭"
            className="p-1.5 rounded-lg text-muted hover:text-white hover:bg-danger transition-colors"
          >
            <Icon name="close" className="w-3.5 h-3.5" />
          </button>
        </div>
      </header>

      {/* 全站二级页共用的顶部正中贯穿式 Q 放映机（与播放页保持 1:1 同位同手感） */}
      {showPageProjector && <WatchProjector mode="page" />}

      <OnboardingGuide open={onboardOpen} onClose={() => setOnboardOpen(false)} />
    </>
  );
}
