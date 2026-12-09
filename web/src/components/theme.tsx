'use client';

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';

/**
 * QTV v2.0.0 四主题视觉系统（默认：星晖白昼 gemini 浅色主题）
 * - gemini: 星晖白昼（Google Expressive 晨雾瓷白浅色）
 * - optical: 光刻影院（暖琥珀钨丝暗室）
 * - liquid: 液态曜石（深邃极光棱镜玻璃）
 * - precision: 精密仪光（炭灰网格与信号橙熔岩）
 */

export type ThemeChoice = 'light' | 'dark' | 'system';
export type VisualTheme = 'gemini' | 'optical' | 'liquid' | 'precision';

export interface VisualThemeMeta {
  id: VisualTheme;
  name: string;
  en: string;
  mode: 'light' | 'dark';
  desc: string;
  swatches: [string, string, string];
}

export const VISUAL_THEMES: VisualThemeMeta[] = [
  {
    id: 'gemini',
    name: '星晖白昼',
    en: 'Gemini Prism',
    mode: 'light',
    desc: '晨雾瓷白玻璃与彩虹棱镜色散，默认浅色主题',
    swatches: ['#f4f7ff', '#4285f4', '#ec4899'],
  },
  {
    id: 'optical',
    name: '光刻影院',
    en: 'Optical Cinema',
    mode: 'dark',
    desc: '深邃暗室与暖琥珀放映机光束，静谧耐看',
    swatches: ['#0a0a0d', '#f2b35e', '#e8f1ff'],
  },
  {
    id: 'liquid',
    name: '液态曜石',
    en: 'Liquid Prism',
    mode: 'dark',
    desc: '液态折射玻璃与 2.5D 棱镜蝴蝶，灵动空间感',
    swatches: ['#070a16', '#38bdf8', '#c084fc'],
  },
  {
    id: 'precision',
    name: '精密仪光',
    en: 'Precision HUD',
    mode: 'dark',
    desc: '精密网格刻度与熔岩地缝呼吸脉冲，硬核工业风',
    swatches: ['#0e0f12', '#ff5a1f', '#d4dae3'],
  },
];

export const DEFAULT_VISUAL_THEME: VisualTheme = 'gemini';
const STORAGE_KEY = 'libretv-theme';
const VISUAL_STORAGE_KEY = 'qtv-visual-theme';
const LAST_DARK_KEY = 'qtv-last-dark-theme';

function isValidVisualTheme(v: string | null): v is VisualTheme {
  return v === 'gemini' || v === 'optical' || v === 'liquid' || v === 'precision';
}

interface ThemeContextValue {
  theme: ThemeChoice;
  resolved: 'light' | 'dark';
  visualTheme: VisualTheme;
  setTheme: (t: ThemeChoice) => void;
  setVisualTheme: (v: VisualTheme) => void;
}

const ThemeContext = createContext<ThemeContextValue>({
  theme: 'light',
  resolved: 'light',
  visualTheme: DEFAULT_VISUAL_THEME,
  setTheme: () => {},
  setVisualTheme: () => {},
});

export function useTheme(): ThemeContextValue {
  return useContext(ThemeContext);
}

function applyVisualTheme(vt: VisualTheme): 'light' | 'dark' {
  const isDark = vt !== 'gemini';
  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute('data-qtv-theme', vt);
    document.documentElement.classList.toggle('dark', isDark);
  }
  return isDark ? 'dark' : 'light';
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [visualTheme, setVisualThemeState] = useState<VisualTheme>(DEFAULT_VISUAL_THEME);
  const [resolved, setResolved] = useState<'light' | 'dark'>('light');

  useEffect(() => {
    try {
      const savedVisual = localStorage.getItem(VISUAL_STORAGE_KEY);
      if (isValidVisualTheme(savedVisual)) {
        setVisualThemeState(savedVisual);
        setResolved(applyVisualTheme(savedVisual));
        return;
      }
      // 首次进入 v2.0.0 默认采用星晖白昼（gemini）浅色主题
      localStorage.setItem(VISUAL_STORAGE_KEY, DEFAULT_VISUAL_THEME);
      localStorage.setItem(STORAGE_KEY, 'light');
      setVisualThemeState(DEFAULT_VISUAL_THEME);
      setResolved(applyVisualTheme(DEFAULT_VISUAL_THEME));
    } catch {
      setResolved(applyVisualTheme(DEFAULT_VISUAL_THEME));
    }
  }, []);

  const setVisualTheme = useCallback((vt: VisualTheme) => {
    const mode = applyVisualTheme(vt);
    setVisualThemeState(vt);
    setResolved(mode);
    try {
      localStorage.setItem(VISUAL_STORAGE_KEY, vt);
      localStorage.setItem(STORAGE_KEY, mode);
      if (vt !== 'gemini') {
        localStorage.setItem(LAST_DARK_KEY, vt);
      }
    } catch {
      /* ignore */
    }
  }, []);

  const setTheme = useCallback(
    (t: ThemeChoice) => {
      if (t === 'light') {
        setVisualTheme('gemini');
        return;
      }
      // 'system' 跟随系统深浅色：之前直接落到暗色，浅色系统上选“跟随系统”仍是黑的
      if (t === 'system') {
        const prefersDark =
          typeof window !== 'undefined' &&
          typeof window.matchMedia === 'function' &&
          window.matchMedia('(prefers-color-scheme: dark)').matches;
        if (!prefersDark) {
          setVisualTheme('gemini');
          return;
        }
      }
      let darkTarget: VisualTheme = 'optical';
      try {
        const lastDark = localStorage.getItem(LAST_DARK_KEY);
        if (lastDark === 'optical' || lastDark === 'liquid' || lastDark === 'precision') {
          darkTarget = lastDark;
        }
      } catch {
        /* ignore */
      }
      setVisualTheme(darkTarget);
    },
    [setVisualTheme]
  );

  return (
    <ThemeContext.Provider
      value={{
        theme: resolved,
        resolved,
        visualTheme,
        setTheme,
        setVisualTheme,
      }}
    >
      {children}
    </ThemeContext.Provider>
  );
}

/** 亮暗快捷切换按钮：在「星晖白昼」与最近使用的暗色主题间切换 */
export function ThemeToggle() {
  const { resolved, setTheme } = useTheme();
  const isDark = resolved === 'dark';
  const next: ThemeChoice = isDark ? 'light' : 'dark';
  const label = isDark ? '深色' : '浅色';
  const nextLabel = isDark ? '星晖白昼' : '深色影院';

  return (
    <button
      className="p-2 rounded-md text-muted hover:text-content hover:bg-hover active:scale-95 transition-all"
      title={`主题：${label}，点击切换为${nextLabel}`}
      aria-label={`切换主题，当前 ${label}`}
      onClick={() => setTheme(next)}
    >
      {isDark ? (
        <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z" />
        </svg>
      ) : (
        <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z" />
        </svg>
      )}
    </button>
  );
}
