'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Icon, type IconName } from '@/components/icon';
import { QEmblem } from '@/components/holographic/q-emblem';
import { useTheme, type VisualTheme } from '@/components/theme';
import { useAppStore } from '@/lib/store';
import { useAuth } from '@/components/auth';
import { requestShowDownloadManager } from '@/components/download-manager';
import { cn } from '@/lib/utils';

export type MobilePortalId = 'back' | 'home' | 'hot' | 'settings';

interface MobilePortalDef {
  id: MobilePortalId;
  label: string;
  sublabel: string;
  icon: IconName;
  /** 相对底部 Q 中心的极角（弧度，-PI 为正左，-PI/2 为正上，0 为正右） */
  angleRad: number;
  /** 相对基础弧半径 R 的倍率 */
  radiusMul: number;
  /** 磁吸锁定半径（像素） */
  lockRadius: number;
  /** 磁场感应半径（像素） */
  senseRadius: number;
  /** 扇形绽放延迟（毫秒） */
  staggerMs: number;
}

function buildMobilePortals(
  isOnHot: boolean,
  isOnSettings: boolean,
  backSublabel?: string
): MobilePortalDef[] {
  // 顺序严格从左到右：设置(-150°) → 推荐(-110°) → 首页(-70°) → 返回(-30°)，契合单手右手拇指高频区
  return [
    isOnSettings
      ? {
          id: 'settings',
          label: '直播',
          sublabel: '电视频道',
          icon: 'tv',
          angleRad: (-150 * Math.PI) / 180,
          radiusMul: 1.0,
          lockRadius: 56,
          senseRadius: 138,
          staggerMs: 0,
        }
      : {
          id: 'settings',
          label: '设置',
          sublabel: '主题片源',
          icon: 'sliders',
          angleRad: (-150 * Math.PI) / 180,
          radiusMul: 1.0,
          lockRadius: 56,
          senseRadius: 138,
          staggerMs: 0,
        },
    isOnHot
      ? {
          id: 'hot',
          label: '历史',
          sublabel: '最近观看',
          icon: 'clock',
          angleRad: (-110 * Math.PI) / 180,
          radiusMul: 1.02,
          lockRadius: 56,
          senseRadius: 138,
          staggerMs: 28,
        }
      : {
          id: 'hot',
          label: '推荐',
          sublabel: '热门影单',
          icon: 'sparkles',
          angleRad: (-110 * Math.PI) / 180,
          radiusMul: 1.02,
          lockRadius: 56,
          senseRadius: 138,
          staggerMs: 28,
        },
    {
      id: 'home',
      label: '首页',
      sublabel: '极简待机',
      icon: 'home',
      angleRad: (-70 * Math.PI) / 180,
      radiusMul: 1.02,
      lockRadius: 56,
      senseRadius: 138,
      staggerMs: 56,
    },
    {
      id: 'back',
      label: '返回',
      sublabel: backSublabel || '上一页',
      icon: 'chevronLeft',
      angleRad: (-30 * Math.PI) / 180,
      radiusMul: 1.0,
      lockRadius: 56,
      senseRadius: 138,
      staggerMs: 84,
    },
  ];
}

interface ThemePalette {
  primary: string;
  secondary: string;
  tertiary: string;
  beamRgb: [string, string, string];
  particles: string[];
  isLight: boolean;
}

const THEME_PALETTES: Record<VisualTheme, ThemePalette> = {
  gemini: {
    primary: '#4285f4',
    secondary: '#8e75ff',
    tertiary: '#ec4899',
    beamRgb: ['rgba(66,133,244,', 'rgba(142,117,255,', 'rgba(236,72,153,'],
    particles: ['#4285f4', '#8e75ff', '#ec4899', '#f59e0b', '#10b981', '#38bdf8'],
    isLight: true,
  },
  optical: {
    primary: '#f2b35e',
    secondary: '#ffe2b0',
    tertiary: '#93c5fd',
    beamRgb: ['rgba(242,179,94,', 'rgba(255,226,176,', 'rgba(147,197,253,'],
    particles: ['#f2b35e', '#ffd27d', '#fff5e0', '#ff9f43', '#93c5fd'],
    isLight: false,
  },
  liquid: {
    primary: '#38bdf8',
    secondary: '#a78bfa',
    tertiary: '#f472b6',
    beamRgb: ['rgba(56,189,248,', 'rgba(167,139,250,', 'rgba(244,114,182,'],
    particles: ['#38bdf8', '#7dd3fc', '#a78bfa', '#f472b6', '#34d399'],
    isLight: false,
  },
  precision: {
    primary: '#ff5a1f',
    secondary: '#fbbf24',
    tertiary: '#e2e8f0',
    beamRgb: ['rgba(255,90,31,', 'rgba(251,191,36,', 'rgba(226,232,240,'],
    particles: ['#ff5a1f', '#ff7a45', '#fbbf24', '#f8fafc', '#60a5fa'],
    isLight: false,
  },
};

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  rot: number;
  vrot: number;
  life: number;
  decay: number;
  color: string;
  kind: 'star' | 'orb';
}

interface DustMote {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  phase: number;
  speed: number;
  colorIdx: number;
  bokeh: boolean;
}

interface MistCloud {
  angleNorm: number;
  dist: number;
  speed: number;
  rx: number;
  ry: number;
  swayPhase: number;
  colorIdx: number;
}

interface Ripple {
  x: number;
  y: number;
  r: number;
  maxR: number;
  life: number;
  color: string;
  width: number;
}

const HOLD_DELAY_MS = 170;
const DRAG_SLOP_PX = 10;
const OPENING_DURATION_MS = 1080;

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
const smoothstep = (t: number) => {
  const c = clamp(t, 0, 1);
  return c * c * (3 - 2 * c);
};

function haptic(ms: number) {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(ms);
    }
  } catch {
    /* iOS Safari 等无 vibrate 接口时静默跳过 */
  }
}

function drawStarShape(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  rot: number,
  color: string,
  alpha: number,
  isLight: boolean
) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rot);
  ctx.globalAlpha = alpha;
  const g = ctx.createRadialGradient(0, 0, 0, 0, 0, r * 2.3);
  g.addColorStop(0, color);
  g.addColorStop(0.45, `${color}55`);
  g.addColorStop(1, 'transparent');
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(0, 0, r * 2.3, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = isLight ? color : '#ffffff';
  ctx.beginPath();
  for (let i = 0; i < 8; i++) {
    const rad = i % 2 === 0 ? r : r * 0.24;
    const ang = (i * Math.PI) / 4;
    if (i === 0) ctx.moveTo(Math.cos(ang) * rad, Math.sin(ang) * rad);
    else ctx.lineTo(Math.cos(ang) * rad, Math.sin(ang) * rad);
  }
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function prepareCanvas(canvas: HTMLCanvasElement | null, vw: number, vh: number) {
  if (!canvas) return null;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const cw = Math.round(vw * dpr);
  const ch = Math.round(vh * dpr);
  if (canvas.width !== cw || canvas.height !== ch) {
    canvas.width = cw;
    canvas.height = ch;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, vw, vh);
  return ctx;
}

export interface MobileProjectorProps {
  /** 'watch' 播放页模式（播放时自动熄灯缩成暗场晶核 + 底部向上影院光）；'page' 常规移动页模式 */
  mode?: 'watch' | 'page';
  /** 视频是否正在播放 */
  isPlaying?: boolean;
  /** 是否处于全屏（网页全屏或系统全屏）：全屏时彻底隐去 */
  fullscreen?: boolean;
  /** 从选集/历史衔接进入播放页时触发「底部向上三明治立体光幕开幕」 */
  entering?: boolean;
  /** 实时输出轮盘展开/拉动进度给页面容器做景深微缩联动 */
  stageRef?: React.RefObject<HTMLDivElement | null>;
  /** 自定义四向扇形轮盘动作回调：返回 true 表示由宿主就地处理并自动复位弹簧 */
  onPortalAction?: (portalId: MobilePortalId) => boolean | void;
  /** 自定义底部抽屉项点击回调：返回 true 表示由宿主就地切换 */
  onNavSelect?: (action: string) => boolean | void;
  /** 自定义左翼「返回」副标题（例如在选集详情页显示「退回选片」） */
  backSublabel?: string;
  /** 当前投影面板标识（用于抽屉高亮与上下文切换） */
  activePanel?: 'search' | 'hot' | 'history' | 'live' | 'settings';
  /** 同页切换键值，用于确保就地路由变化时复位 committing 状态 */
  routeKey?: string;
  /** 隐藏静态前后 CSS 柔光层（在已自带 QtvVfxCanvas 的首页投影态开启，避免叠重） */
  hideAmbientLayers?: boolean;
}

/**
 * 移动端全站贯穿式「底部 Q 放映机」（掌心倒扇形按住轮盘 + 底部向上三明治立体光）：
 *
 * 交互模型（专为单手拇指打造，避开系统左右边滑与最底 Home 条）：
 * - 按住 >= 170ms 或 向上/斜向拖出 >= 10px：轻震弹出掌心倒扇形四向轮盘（↖ 返回 / ↑ 首页 / ↗ 推荐 / ↗ 设置），
 *   拇指顺势滑入任意星环即磁吸锁定，松手跳转；原地松手则优雅收回，零误触。
 * - 轻点（< 170ms 且无位移）：从底部正中 Q 上方平滑展开完整全息导航菜单（7 项全收口）。
 * - 播放暗场：watch 模式下播放 1.1s 后自动缩为 28px 半透明暗光晶核，不挡选集也不扰观影；横屏全屏彻底隐藏。
 * - 性能护栏：仅在开幕 1s 与轮盘交互期间跑 60fps 双画布，静止观影 0 CPU/电量开销。
 */
export function MobileProjector({
  mode = 'page',
  isPlaying = false,
  fullscreen = false,
  entering = false,
  stageRef,
  onPortalAction,
  onNavSelect,
  backSublabel,
  activePanel,
  routeKey,
  hideAmbientLayers = false,
}: MobileProjectorProps) {
  const router = useRouter();
  const pathname = usePathname() || '';
  const { visualTheme } = useTheme();
  const { version } = useAuth();
  const selectedKeys = useAppStore((s) => s.selectedKeys);
  const liveSelectedUrls = useAppStore((s) => s.liveSelectedUrls);

  const isOnHot = activePanel === 'hot';
  const isOnSettings = activePanel === 'settings' || pathname === '/about';
  const portals = useMemo(
    () => buildMobilePortals(isOnHot, isOnSettings, backSublabel),
    [isOnHot, isOnSettings, backSublabel]
  );
  const portalsRef = useRef(portals);
  portalsRef.current = portals;

  const [wheelOpen, setWheelOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [armedPortal, setArmedPortal] = useState<MobilePortalId | null>(null);
  const [committing, setCommitting] = useState<MobilePortalId | null>(null);
  const [dimmed, setDimmed] = useState(false);
  const [docFullscreen, setDocFullscreen] = useState(false);
  const [cradlePos, setCradlePos] = useState({ x: 195, y: 760, arcR: 138 });

  const effectiveFullscreen = fullscreen || docFullscreen;

  useEffect(() => {
    const syncFs = () => setDocFullscreen(Boolean(document.fullscreenElement));
    syncFs();
    document.addEventListener('fullscreenchange', syncFs);
    return () => document.removeEventListener('fullscreenchange', syncFs);
  }, []);

  useEffect(() => {
    if (mode !== 'watch' || !isPlaying || wheelOpen || drawerOpen || committing || entering) {
      setDimmed(false);
      return;
    }
    const timer = window.setTimeout(() => setDimmed(true), 1100);
    return () => window.clearTimeout(timer);
  }, [mode, isPlaying, wheelOpen, drawerOpen, committing, entering]);

  useEffect(() => {
    if (effectiveFullscreen) {
      setDrawerOpen(false);
      setWheelOpen(false);
    }
  }, [effectiveFullscreen]);

  const backCanvasRef = useRef<HTMLCanvasElement>(null);
  const frontCanvasRef = useRef<HTMLCanvasElement>(null);
  const cradleWrapRef = useRef<HTMLDivElement>(null);
  const orbRef = useRef<HTMLDivElement>(null);
  const portalRefs = useRef<Record<MobilePortalId, HTMLDivElement | null>>({
    back: null,
    home: null,
    hot: null,
    settings: null,
  });

  const themeRef = useRef(visualTheme);
  themeRef.current = visualTheme;
  const modeRef = useRef(mode);
  modeRef.current = mode;

  /** 读取底部 Q 晶核中心在视口中的精确坐标（自动包含 safe-area-inset-bottom） */
  const measureCradle = useCallback(() => {
    const vw = window.innerWidth || 390;
    const vh = window.innerHeight || 844;
    const rect = cradleWrapRef.current?.getBoundingClientRect();
    const cx = rect && rect.width > 0 ? rect.left + rect.width * 0.5 : vw * 0.5;
    const cy = rect && rect.height > 0 ? rect.top + rect.height * 0.5 : vh - 40;
    const arcR = clamp(vw * 0.36, 118, 150);
    return { vw, vh, cx, cy, arcR };
  }, []);

  useEffect(() => {
    const sync = () => {
      const m = measureCradle();
      setCradlePos({ x: m.cx, y: m.cy, arcR: m.arcR });
    };
    sync();
    window.addEventListener('resize', sync);
    window.addEventListener('orientationchange', sync);
    return () => {
      window.removeEventListener('resize', sync);
      window.removeEventListener('orientationchange', sync);
    };
  }, [measureCradle]);

  const physRef = useRef({
    active: false,
    holding: false,
    wheelActive: false,
    committing: null as MobilePortalId | null,
    commitStart: 0,
    startX: 0,
    startY: 0,
    cx: 195,
    cy: 760,
    arcR: 138,
    x: 195,
    y: 760,
    vx: 0,
    vy: 0,
    tx: 195,
    ty: 760,
    scale: 1,
    vScale: 0,
    tScale: 1,
    beamAlpha: 0,
    openingActive: false,
    openingStart: 0,
    armed: null as MobilePortalId | null,
    particles: [] as Particle[],
    dust: [] as DustMote[],
    mist: [] as MistCloud[],
    ripples: [] as Ripple[],
    rafId: 0,
    lastTime: 0,
    trailAccum: 0,
  });

  const holdTimerRef = useRef<number | null>(null);
  const navTimerRef = useRef<number | null>(null);

  const clearHoldTimer = useCallback(() => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  }, []);

  const applyStageCoupling = useCallback(
    (pull: number) => {
      const el = stageRef?.current;
      if (!el) return;
      if (pull <= 0.004) {
        el.classList.remove('qtv-m-stage-coupling');
        el.style.removeProperty('--qtv-m-pull');
      } else {
        el.classList.add('qtv-m-stage-coupling');
        el.style.setProperty('--qtv-m-pull', pull.toFixed(4));
      }
    },
    [stageRef]
  );

  useEffect(
    () => () => {
      const p = physRef.current;
      if (p.rafId) cancelAnimationFrame(p.rafId);
      clearHoldTimer();
      if (navTimerRef.current !== null) window.clearTimeout(navTimerRef.current);
      const el = stageRef?.current;
      if (el) {
        el.style.removeProperty('--qtv-m-pull');
        el.classList.remove('qtv-m-stage-coupling', 'qtv-m-stage-committing');
      }
    },
    [clearHoldTimer, stageRef]
  );

  const spawnBurst = useCallback((x: number, y: number, count: number, speedMul = 1) => {
    const pal = THEME_PALETTES[themeRef.current];
    const list = physRef.current.particles;
    for (let i = 0; i < count; i++) {
      const ang = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.45;
      const spd = (1.8 + Math.random() * 4.4) * speedMul;
      list.push({
        x,
        y,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd,
        r: Math.random() < 0.58 ? 2.6 + Math.random() * 4.2 : 1.8 + Math.random() * 3.2,
        rot: Math.random() * Math.PI,
        vrot: (Math.random() - 0.5) * 0.14,
        life: 1,
        decay: 0.02 + Math.random() * 0.02,
        color: pal.particles[Math.floor(Math.random() * pal.particles.length)],
        kind: Math.random() < 0.58 ? 'star' : 'orb',
      });
    }
  }, []);

  const spawnRipple = useCallback((x: number, y: number, maxR: number, width = 2) => {
    const pal = THEME_PALETTES[themeRef.current];
    physRef.current.ripples.push({
      x,
      y,
      r: 12,
      maxR,
      life: 1,
      color: pal.primary,
      width,
    });
  }, []);

  const portalCoords = useCallback((portal: MobilePortalDef, cx: number, cy: number, arcR: number, vw: number) => {
    const r = arcR * portal.radiusMul;
    const rawX = cx + Math.cos(portal.angleRad) * r;
    const px = clamp(rawX, 52, vw - 52);
    const py = Math.max(76, cy + Math.sin(portal.angleRad) * r);
    return { px, py };
  }, []);

  const ensureLoop = useCallback(() => {
    const p = physRef.current;
    if (p.rafId) return;
    p.active = true;
    p.lastTime = performance.now();

    const step = (now: number) => {
      const dt = Math.min(0.032, Math.max(0.004, (now - p.lastTime) / 1000));
      p.lastTime = now;
      const vw = window.innerWidth || 390;
      const vh = window.innerHeight || 844;
      const pal = THEME_PALETTES[themeRef.current];
      const curPortals = portalsRef.current;

      // 物理阻尼弹簧
      const stiffness = p.wheelActive ? 420 : p.committing ? 300 : 250;
      const damping = p.wheelActive ? 26 : p.committing ? 20 : 19;
      p.vx += ((p.tx - p.x) * stiffness - p.vx * damping) * dt;
      p.vy += ((p.ty - p.y) * stiffness - p.vy * damping) * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;

      p.vScale += ((p.tScale - p.scale) * 320 - p.vScale * 22) * dt;
      p.scale += p.vScale * dt;

      const orb = orbRef.current;
      if (orb) {
        orb.style.transform = `translate3d(${(p.x - p.cx).toFixed(2)}px, ${(p.y - p.cy).toFixed(2)}px, 0) scale(${p.scale.toFixed(4)})`;
      }

      const dist = Math.hypot(p.x - p.cx, p.y - p.cy);
      const pull = p.committing
        ? Math.min(1, 0.55 + smoothstep((now - p.commitStart) / 220) * 0.45)
        : p.wheelActive
          ? Math.max(0.32, smoothstep(dist / (p.arcR * 1.15)))
          : dist > 2
            ? smoothstep(dist / (p.arcR * 1.15))
            : 0;
      applyStageCoupling(pull);

      // 更新 4 个掌心星环磁场接近度
      if (p.wheelActive) {
        for (const portal of curPortals) {
          const el = portalRefs.current[portal.id];
          if (!el) continue;
          const { px, py } = portalCoords(portal, p.cx, p.cy, p.arcR, vw);
          const d = Math.hypot(p.x - px, p.y - py);
          const prox = smoothstep(1 - d / portal.senseRadius);
          el.style.setProperty('--qtv-prox', prox.toFixed(3));
        }
      }

      // 滑动微粒拖尾
      const speed = Math.hypot(p.vx, p.vy);
      if (p.wheelActive && speed > 55) {
        p.trailAccum += dt * Math.min(speed * 0.12, 32);
        while (p.trailAccum >= 1) {
          p.trailAccum -= 1;
          const ang = Math.atan2(p.vy, p.vx) + Math.PI + (Math.random() - 0.5) * 1.0;
          const spd = 0.5 + Math.random() * 1.6;
          p.particles.push({
            x: p.x + (Math.random() - 0.5) * 12,
            y: p.y + (Math.random() - 0.5) * 12,
            vx: Math.cos(ang) * spd,
            vy: Math.sin(ang) * spd,
            r: 1.8 + Math.random() * 3.0,
            rot: Math.random() * Math.PI,
            vrot: (Math.random() - 0.5) * 0.12,
            life: 0.85,
            decay: 0.03 + Math.random() * 0.02,
            color: pal.particles[Math.floor(Math.random() * pal.particles.length)],
            kind: Math.random() < 0.6 ? 'star' : 'orb',
          });
        }
      }

      const targetBeam = p.wheelActive ? 1 : p.committing ? 1.15 : 0;
      p.beamAlpha += (targetBeam - p.beamAlpha) * Math.min(1, dt * 12);

      // 开幕包络（底部向上展开）
      let openEnv = 0;
      let openProg = 0;
      let openSpread = 0;
      if (p.openingActive) {
        const elapsed = now - p.openingStart;
        if (elapsed >= OPENING_DURATION_MS) {
          p.openingActive = false;
          p.dust.length = 0;
          p.mist.length = 0;
        } else {
          openProg = elapsed / OPENING_DURATION_MS;
          openEnv =
            openProg < 0.18
              ? smoothstep(openProg / 0.18)
              : openProg < 0.44
                ? 1
                : 1 - smoothstep((openProg - 0.44) / 0.56);
          openSpread = 1 - Math.pow(1 - Math.min(1, openProg / 0.56), 3);
        }
      }

      const backCtx = prepareCanvas(backCanvasRef.current, vw, vh);
      const frontCtx = prepareCanvas(frontCanvasRef.current, vw, vh);
      const timeSec = now * 0.001;
      const upAxis = -Math.PI * 0.5;

      // =========================================================================
      // LAYER 1 — BACK CANVAS (z-[1]，位于页面最下层，由底部 Q 向上投射)
      // =========================================================================
      if (backCtx) {
        backCtx.save();
        backCtx.globalCompositeOperation = pal.isLight ? 'source-over' : 'lighter';

        if (openEnv > 0.005) {
          const maxReach = Math.hypot(vw, vh) * 1.1;
          const halfAng = 0.34 + 0.92 * openSpread;
          const reach = maxReach * (0.38 + 0.62 * openSpread);
          const lx = p.cx + Math.cos(upAxis - halfAng) * reach;
          const ly = p.cy + Math.sin(upAxis - halfAng) * reach;
          const rx = p.cx + Math.cos(upAxis + halfAng) * reach;
          const ry = p.cy + Math.sin(upAxis + halfAng) * reach;

          const mainG = backCtx.createRadialGradient(p.cx, p.cy, 8, p.cx, p.cy, Math.max(vw, vh) * 0.94);
          const ma = (pal.isLight ? 0.22 : 0.28) * openEnv;
          mainG.addColorStop(0, `${pal.beamRgb[0]}${ma.toFixed(3)})`);
          mainG.addColorStop(0.32, `${pal.beamRgb[1]}${(ma * 0.48).toFixed(3)})`);
          mainG.addColorStop(0.68, `${pal.beamRgb[2]}${(ma * 0.2).toFixed(3)})`);
          mainG.addColorStop(1, 'rgba(0,0,0,0)');
          backCtx.fillStyle = mainG;
          backCtx.beginPath();
          backCtx.moveTo(p.cx, p.cy);
          backCtx.lineTo(lx, ly);
          backCtx.lineTo(0, 0);
          backCtx.lineTo(vw, 0);
          backCtx.lineTo(rx, ry);
          backCtx.closePath();
          backCtx.fill();

          // 9 条向上呼吸的体积光柱
          for (let i = 0; i < 9; i++) {
            const norm = (i - 4) / 4;
            const ang = upAxis + norm * halfAng * 0.9 + Math.sin(timeSec * 0.95 + i * 1.3) * 0.036;
            const pulse = 0.56 + 0.44 * Math.sin(timeSec * 1.45 + i * 0.9);
            const sh = (0.055 + (i % 3) * 0.018) * (0.4 + 0.6 * openSpread);
            const c = pal.beamRgb[i % 3];
            const sG = backCtx.createRadialGradient(p.cx, p.cy, 8, p.cx, p.cy, Math.max(vw, vh) * 0.9);
            const sa = (pal.isLight ? 0.1 : 0.15) * pulse * openEnv;
            sG.addColorStop(0, `${c}${sa.toFixed(3)})`);
            sG.addColorStop(0.42, `${c}${(sa * 0.35).toFixed(3)})`);
            sG.addColorStop(1, 'rgba(0,0,0,0)');
            backCtx.fillStyle = sG;
            backCtx.beginPath();
            backCtx.moveTo(p.cx, p.cy);
            backCtx.lineTo(p.cx + Math.cos(ang - sh) * reach, p.cy + Math.sin(ang - sh) * reach);
            backCtx.lineTo(p.cx + Math.cos(ang + sh) * reach, p.cy + Math.sin(ang + sh) * reach);
            backCtx.closePath();
            backCtx.fill();
          }

          // 12 团缓慢上升的体积光雾
          for (const mc of p.mist) {
            mc.dist += mc.speed * (dt * 60);
            if (mc.dist > 1.05) mc.dist = 0.06;
            const ang = upAxis + mc.angleNorm * halfAng * 0.86 + Math.sin(timeSec * 0.7 + mc.swayPhase) * 0.03;
            const travel = mc.dist * Math.max(vw, vh) * 0.84;
            const mx = p.cx + Math.cos(ang) * travel;
            const my = p.cy + Math.sin(ang) * travel;
            const strength =
              Math.min(1, mc.dist / 0.18) * Math.pow(Math.max(0, 1 - mc.dist / 1.06), 1.8) * openEnv;
            if (strength <= 0.008) continue;
            const sc = 0.55 + mc.dist * 0.95;
            const mrx = mc.rx * sc;
            const mry = mc.ry * sc;
            const c = pal.beamRgb[mc.colorIdx % 3];
            backCtx.save();
            backCtx.translate(mx, my);
            backCtx.rotate(ang + Math.PI * 0.5);
            backCtx.scale(1, mry / mrx);
            const mg = backCtx.createRadialGradient(0, 0, 2, 0, 0, mrx);
            mg.addColorStop(0, `${c}${((pal.isLight ? 0.08 : 0.13) * strength).toFixed(3)})`);
            mg.addColorStop(0.5, `${c}${((pal.isLight ? 0.03 : 0.05) * strength).toFixed(3)})`);
            mg.addColorStop(1, 'rgba(0,0,0,0)');
            backCtx.fillStyle = mg;
            backCtx.beginPath();
            backCtx.arc(0, 0, mrx, 0, Math.PI * 2);
            backCtx.fill();
            backCtx.restore();
          }
        }

        // 轮盘展开期间的底部扇形深空光域
        if (p.beamAlpha > 0.01) {
          const r = p.arcR * 2.15;
          const bgG = backCtx.createRadialGradient(p.cx, p.cy, 8, p.cx, p.cy, r);
          const a0 = (pal.isLight ? 0.18 : 0.24) * p.beamAlpha;
          bgG.addColorStop(0, `${pal.beamRgb[0]}${a0.toFixed(3)})`);
          bgG.addColorStop(0.52, `${pal.beamRgb[1]}${(a0 * 0.42).toFixed(3)})`);
          bgG.addColorStop(1, 'rgba(0,0,0,0)');
          backCtx.fillStyle = bgG;
          backCtx.beginPath();
          backCtx.arc(p.cx, p.cy, r, Math.PI, 0);
          backCtx.closePath();
          backCtx.fill();
        }

        backCtx.restore();
      }

      // =========================================================================
      // LAYER 3 — FRONT CANVAS (z-[30] 开幕 / z-[56] 轮盘交互，位于页面最上层)
      // =========================================================================
      if (frontCtx) {
        frontCtx.save();

        // 3A. 开幕底部向上前景柔光幕 + 色散棱边 + 变形炫光 + 上扫柔焦光帘 + 上升空气微尘
        if (openEnv > 0.005) {
          frontCtx.save();
          frontCtx.globalCompositeOperation = pal.isLight ? 'source-over' : 'lighter';
          const frontHalfAng = 0.22 + 0.52 * openSpread;
          const frontReach = vh * (0.36 + 0.54 * openSpread);

          for (const sl of [
            { angMul: 1.0, reachMul: 0.94, alphaMul: 0.4, ci: 2 },
            { angMul: 0.72, reachMul: 0.86, alphaMul: 0.62, ci: 1 },
            { angMul: 0.42, reachMul: 0.74, alphaMul: 0.75, ci: 0 },
            { angMul: 0.18, reachMul: 0.58, alphaMul: 0.6, ci: 1 },
          ]) {
            const a = frontHalfAng * sl.angMul;
            const r = frontReach * sl.reachMul;
            const g = frontCtx.createRadialGradient(p.cx, p.cy, 4, p.cx, p.cy, r);
            const peak = (pal.isLight ? 0.062 : 0.098) * sl.alphaMul * openEnv;
            g.addColorStop(0, `${pal.beamRgb[sl.ci]}${peak.toFixed(3)})`);
            g.addColorStop(0.4, `${pal.beamRgb[sl.ci]}${(peak * 0.4).toFixed(3)})`);
            g.addColorStop(1, 'rgba(0,0,0,0)');
            frontCtx.fillStyle = g;
            frontCtx.beginPath();
            frontCtx.moveTo(p.cx, p.cy);
            frontCtx.lineTo(p.cx + Math.cos(upAxis - a) * r, p.cy + Math.sin(upAxis - a) * r);
            frontCtx.lineTo(p.cx + Math.cos(upAxis + a) * r, p.cy + Math.sin(upAxis + a) * r);
            frontCtx.closePath();
            frontCtx.fill();
          }

          // 左右色散棱边
          for (const side of [-1, 1]) {
            const edgeAng = upAxis + side * frontHalfAng * 0.95;
            const eReach = frontReach * 0.72;
            const ex = p.cx + Math.cos(edgeAng) * eReach;
            const ey = p.cy + Math.sin(edgeAng) * eReach;
            const eG = frontCtx.createLinearGradient(p.cx, p.cy, ex, ey);
            eG.addColorStop(0, `${pal.beamRgb[side < 0 ? 0 : 2]}${((pal.isLight ? 0.18 : 0.32) * openEnv).toFixed(3)})`);
            eG.addColorStop(0.48, `${pal.beamRgb[1]}${((pal.isLight ? 0.06 : 0.11) * openEnv).toFixed(3)})`);
            eG.addColorStop(1, 'rgba(0,0,0,0)');
            frontCtx.strokeStyle = eG;
            frontCtx.lineWidth = 1.4;
            frontCtx.beginPath();
            frontCtx.moveTo(p.cx, p.cy);
            frontCtx.lineTo(ex, ey);
            frontCtx.stroke();
          }

          // 底部水平变形宽银幕镜头炫光
          const flareW = Math.min(vw * 0.48, 220) * (0.45 + 0.55 * openSpread) * openEnv;
          if (flareW > 10) {
            const flG = frontCtx.createLinearGradient(p.cx - flareW, p.cy, p.cx + flareW, p.cy);
            flG.addColorStop(0, 'rgba(0,0,0,0)');
            flG.addColorStop(0.28, `${pal.beamRgb[0]}${((pal.isLight ? 0.16 : 0.32) * openEnv).toFixed(3)})`);
            flG.addColorStop(
              0.5,
              pal.isLight
                ? `${pal.beamRgb[1]}${(0.42 * openEnv).toFixed(3)})`
                : `rgba(255,255,255,${(0.66 * openEnv).toFixed(3)})`
            );
            flG.addColorStop(0.72, `${pal.beamRgb[2]}${((pal.isLight ? 0.16 : 0.32) * openEnv).toFixed(3)})`);
            flG.addColorStop(1, 'rgba(0,0,0,0)');
            frontCtx.fillStyle = flG;
            frontCtx.fillRect(p.cx - flareW, p.cy - 1.5, flareW * 2, 3);
          }

          // 自下而上的羽化柔焦显影光帘
          const sweepP = Math.min(1, openProg / 0.62);
          const sweepAlpha = Math.sin(sweepP * Math.PI);
          if (sweepP < 1 && sweepAlpha > 0.02) {
            const sweepY = p.cy - 20 - (1 - Math.pow(1 - sweepP, 2.3)) * (vh * 0.82);
            const wakeH = 92;
            const wakeGrad = frontCtx.createLinearGradient(0, sweepY - 14, 0, sweepY + wakeH);
            const wa = (pal.isLight ? 0.11 : 0.15) * sweepAlpha;
            wakeGrad.addColorStop(0, 'rgba(0,0,0,0)');
            wakeGrad.addColorStop(0.16, `${pal.beamRgb[0]}${wa.toFixed(3)})`);
            wakeGrad.addColorStop(0.45, `${pal.beamRgb[1]}${(wa * 0.42).toFixed(3)})`);
            wakeGrad.addColorStop(1, 'rgba(0,0,0,0)');
            frontCtx.fillStyle = wakeGrad;
            frontCtx.fillRect(0, sweepY - 14, vw, wakeH + 14);

            const lg = frontCtx.createLinearGradient(0, sweepY, vw, sweepY);
            lg.addColorStop(0, 'rgba(0,0,0,0)');
            lg.addColorStop(0.2, `${pal.beamRgb[0]}${(sweepAlpha * 0.45).toFixed(3)})`);
            lg.addColorStop(
              0.5,
              pal.isLight
                ? `${pal.beamRgb[1]}${(sweepAlpha * 0.68).toFixed(3)})`
                : `rgba(255,255,255,${(sweepAlpha * 0.62).toFixed(3)})`
            );
            lg.addColorStop(0.8, `${pal.beamRgb[2]}${(sweepAlpha * 0.45).toFixed(3)})`);
            lg.addColorStop(1, 'rgba(0,0,0,0)');
            frontCtx.strokeStyle = lg;
            frontCtx.lineWidth = 1.4;
            frontCtx.beginPath();
            frontCtx.moveTo(0, sweepY);
            frontCtx.lineTo(vw, sweepY);
            frontCtx.stroke();
          }

          // 前景缓慢上升的微尘与浅景深微光斑
          for (const dm of p.dust) {
            dm.x += dm.vx * (dt * 60) + Math.sin(timeSec * 1.1 + dm.phase) * 0.12;
            dm.y += dm.vy * (dt * 60);
            const dx = dm.x - p.cx;
            const dy = p.cy - dm.y;
            if (dy <= 6) continue;
            const angFromAxis = Math.abs(Math.atan2(dx, dy));
            const inCone = smoothstep(1 - angFromAxis / Math.max(0.2, frontHalfAng * 1.05));
            const distFade = smoothstep(1 - dy / (vh * 0.85));
            const twinkle = 0.52 + 0.48 * Math.sin(timeSec * dm.speed + dm.phase);
            const alpha = inCone * distFade * twinkle * openEnv * (dm.bokeh ? 0.3 : 0.72);
            if (alpha < 0.015) continue;

            const c = pal.beamRgb[dm.colorIdx % 3];
            if (dm.bokeh) {
              const bg = frontCtx.createRadialGradient(dm.x, dm.y, 0, dm.x, dm.y, dm.r * 3);
              bg.addColorStop(0, `${c}${alpha.toFixed(3)})`);
              bg.addColorStop(0.45, `${c}${(alpha * 0.35).toFixed(3)})`);
              bg.addColorStop(1, 'rgba(0,0,0,0)');
              frontCtx.fillStyle = bg;
              frontCtx.beginPath();
              frontCtx.arc(dm.x, dm.y, dm.r * 3, 0, Math.PI * 2);
              frontCtx.fill();
            } else {
              frontCtx.fillStyle = pal.isLight ? `${c}${alpha.toFixed(3)})` : `rgba(255,255,255,${alpha.toFixed(3)})`;
              frontCtx.beginPath();
              frontCtx.arc(dm.x, dm.y, dm.r, 0, Math.PI * 2);
              frontCtx.fill();
            }
          }

          frontCtx.restore();
        }

        // 3B. 轮盘展开期间：倒扇形引导弧 + 弹性光弦 + 能量光珠
        if (p.beamAlpha > 0.01) {
          frontCtx.save();
          // 柔和半圆刻度弧（把 4 个星环视觉连成一体掌心轮盘）
          frontCtx.globalAlpha = 0.32 * p.beamAlpha;
          frontCtx.strokeStyle = pal.primary;
          frontCtx.lineWidth = 1.25;
          frontCtx.setLineDash([4, 7]);
          frontCtx.beginPath();
          frontCtx.arc(p.cx, p.cy, p.arcR, (-158 * Math.PI) / 180, (-22 * Math.PI) / 180);
          frontCtx.stroke();
          frontCtx.setLineDash([]);

          if (dist > 6) {
            const ctrlX = (p.cx + p.x) * 0.5 - clamp(p.vx * 0.035, -48, 48);
            const ctrlY = (p.cy + p.y) * 0.5 - clamp(p.vy * 0.035, -48, 48);
            const tetherGrad = frontCtx.createLinearGradient(p.cx, p.cy, p.x, p.y);
            tetherGrad.addColorStop(0, `${pal.beamRgb[0]}${(0.18 * p.beamAlpha).toFixed(3)})`);
            tetherGrad.addColorStop(0.55, `${pal.beamRgb[1]}${(0.75 * p.beamAlpha).toFixed(3)})`);
            tetherGrad.addColorStop(1, pal.primary);

            frontCtx.lineCap = 'round';
            frontCtx.globalAlpha = 1;
            frontCtx.strokeStyle = `${pal.beamRgb[0]}${(0.26 * p.beamAlpha).toFixed(3)})`;
            frontCtx.lineWidth = p.armed ? 9 : 6;
            frontCtx.beginPath();
            frontCtx.moveTo(p.cx, p.cy);
            frontCtx.quadraticCurveTo(ctrlX, ctrlY, p.x, p.y);
            frontCtx.stroke();

            frontCtx.strokeStyle = tetherGrad;
            frontCtx.lineWidth = p.armed ? 2.4 : 1.7;
            frontCtx.beginPath();
            frontCtx.moveTo(p.cx, p.cy);
            frontCtx.quadraticCurveTo(ctrlX, ctrlY, p.x, p.y);
            frontCtx.stroke();

            const phase = (now * 0.0022) % 1;
            for (let b = 0; b < 3; b++) {
              const t = (phase + b / 3) % 1;
              const inv = 1 - t;
              const bx = inv * inv * p.cx + 2 * inv * t * ctrlX + t * t * p.x;
              const by = inv * inv * p.cy + 2 * inv * t * ctrlY + t * t * p.y;
              const beadR = (p.armed ? 3.8 : 2.6) * Math.sin(t * Math.PI);
              if (beadR > 0.4) {
                frontCtx.fillStyle = pal.isLight ? pal.primary : '#ffffff';
                frontCtx.globalAlpha = 0.85 * p.beamAlpha * Math.sin(t * Math.PI);
                frontCtx.beginPath();
                frontCtx.arc(bx, by, beadR, 0, Math.PI * 2);
                frontCtx.fill();
              }
            }
          }
          frontCtx.restore();
        }

        // 3C. 扩散光学涟漪
        for (let i = p.ripples.length - 1; i >= 0; i--) {
          const rp = p.ripples[i];
          rp.r += (rp.maxR - rp.r) * Math.min(1, dt * 9);
          rp.life -= dt * 2.3;
          if (rp.life <= 0) {
            p.ripples.splice(i, 1);
            continue;
          }
          frontCtx.save();
          frontCtx.globalAlpha = rp.life * 0.65;
          frontCtx.strokeStyle = rp.color;
          frontCtx.lineWidth = rp.width * rp.life;
          frontCtx.beginPath();
          frontCtx.arc(rp.x, rp.y, rp.r, 0, Math.PI * 2);
          frontCtx.stroke();
          frontCtx.restore();
        }

        // 3D. 主题微粒
        for (let i = p.particles.length - 1; i >= 0; i--) {
          const pt = p.particles[i];
          pt.vx *= 0.95;
          pt.vy *= 0.95;
          pt.x += pt.vx;
          pt.y += pt.vy;
          pt.rot += pt.vrot;
          pt.life -= pt.decay;
          if (pt.life <= 0) {
            p.particles.splice(i, 1);
            continue;
          }
          if (pt.kind === 'star') {
            drawStarShape(frontCtx, pt.x, pt.y, pt.r * pt.life, pt.rot, pt.color, pt.life, pal.isLight);
          } else {
            frontCtx.save();
            frontCtx.globalAlpha = pt.life * 0.82;
            frontCtx.fillStyle = pt.color;
            frontCtx.beginPath();
            frontCtx.arc(pt.x, pt.y, pt.r * pt.life, 0, Math.PI * 2);
            frontCtx.fill();
            frontCtx.restore();
          }
        }

        frontCtx.restore();
      }

      const settled =
        !p.wheelActive &&
        !p.committing &&
        !p.openingActive &&
        Math.hypot(p.x - p.tx, p.y - p.ty) < 0.4 &&
        Math.hypot(p.vx, p.vy) < 4 &&
        Math.abs(p.scale - p.tScale) < 0.005 &&
        p.beamAlpha < 0.01 &&
        p.particles.length === 0 &&
        p.ripples.length === 0;

      if (settled) {
        p.rafId = 0;
        p.active = false;
        p.x = p.cx;
        p.y = p.cy;
        p.vx = 0;
        p.vy = 0;
        p.scale = 1;
        p.vScale = 0;
        if (orbRef.current) orbRef.current.style.transform = '';
        applyStageCoupling(0);
        for (const c of [backCanvasRef.current, frontCanvasRef.current]) {
          if (c) c.getContext('2d')?.clearRect(0, 0, c.width, c.height);
        }
        return;
      }

      p.rafId = requestAnimationFrame(step);
    };

    p.rafId = requestAnimationFrame(step);
  }, [applyStageCoupling, portalCoords]);

  // 开播跨页底部向上立体光幕开幕
  const openingPlayedRef = useRef(false);
  useEffect(() => {
    if (!entering || openingPlayedRef.current || effectiveFullscreen) return;
    openingPlayedRef.current = true;
    const m = measureCradle();
    setCradlePos({ x: m.cx, y: m.cy, arcR: m.arcR });
    const p = physRef.current;
    p.cx = m.cx;
    p.cy = m.cy;
    p.arcR = m.arcR;
    p.x = m.cx;
    p.y = m.cy;
    p.tx = m.cx;
    p.ty = m.cy;
    p.scale = 1.14;
    p.tScale = 1;
    p.vScale = 0;
    p.openingActive = true;
    p.openingStart = performance.now();

    p.mist = Array.from({ length: 12 }, (_, i) => ({
      angleNorm: -0.9 + (i / 11) * 1.8 + (Math.random() - 0.5) * 0.14,
      dist: 0.08 + Math.random() * 0.72,
      speed: 0.0024 + Math.random() * 0.0026,
      rx: 68 + Math.random() * 95,
      ry: 32 + Math.random() * 48,
      swayPhase: Math.random() * Math.PI * 2,
      colorIdx: i % 3,
    }));

    p.dust = Array.from({ length: 26 }, (_, i) => {
      const ang = (Math.random() - 0.5) * 1.25;
      const dist = 36 + Math.random() * (m.vh * 0.68);
      const bokeh = i % 5 === 0;
      return {
        x: m.cx + Math.sin(ang) * dist,
        y: m.cy - Math.cos(ang) * dist,
        vx: Math.sin(ang) * (0.14 + Math.random() * 0.28),
        vy: -(0.24 + Math.random() * 0.52),
        r: bokeh ? 2.6 + Math.random() * 4.2 : 0.8 + Math.random() * 1.6,
        phase: Math.random() * Math.PI * 2,
        speed: 2.2 + Math.random() * 3.2,
        colorIdx: i % 3,
        bokeh,
      };
    });

    spawnRipple(m.cx, m.cy, 110, 1.8);
    ensureLoop();
  }, [entering, effectiveFullscreen, ensureLoop, measureCradle, spawnRipple]);

  // 同页投影切换 / 回退时自动复位 committing 状态
  useEffect(() => {
    const p = physRef.current;
    if (!p.committing) return;
    p.committing = null;
    p.armed = null;
    p.tx = p.cx;
    p.ty = p.cy;
    p.tScale = 1;
    setCommitting(null);
    setArmedPortal(null);
    stageRef?.current?.classList.remove('qtv-m-stage-committing');
    ensureLoop();
  }, [pathname, activePanel, routeKey, ensureLoop, stageRef]);

  const openWheel = useCallback(() => {
    const p = physRef.current;
    if (p.wheelActive || p.committing) return;
    p.wheelActive = true;
    setDrawerOpen(false);
    setWheelOpen(true);
    p.tScale = 1.1;
    haptic(10);
    spawnRipple(p.cx, p.cy, p.arcR * 1.12, 1.8);
    spawnBurst(p.cx, p.cy, 14, 0.68);
    ensureLoop();
  }, [ensureLoop, spawnBurst, spawnRipple]);

  const executePortal = useCallback(
    (portalId: MobilePortalId): boolean => {
      if (onPortalAction?.(portalId) === true) return true;
      if (portalId === 'back') {
        if (window.history.length > 1) router.back();
        else router.push('/');
      } else if (portalId === 'home') {
        router.push('/');
      } else if (portalId === 'hot') {
        router.push(isOnHot ? '/?proj=history' : '/?proj=hot');
      } else if (portalId === 'settings') {
        router.push(isOnSettings ? '/live' : '/?proj=settings');
      }
      return false;
    },
    [router, isOnHot, isOnSettings, onPortalAction]
  );

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (committing) return;
    e.stopPropagation();
    const m = measureCradle();
    setCradlePos({ x: m.cx, y: m.cy, arcR: m.arcR });

    const p = physRef.current;
    p.holding = true;
    p.wheelActive = false;
    p.armed = null;
    p.cx = m.cx;
    p.cy = m.cy;
    p.arcR = m.arcR;
    p.startX = e.clientX;
    p.startY = e.clientY;
    p.x = m.cx;
    p.y = m.cy;
    p.tx = m.cx;
    p.ty = m.cy;
    p.vx = 0;
    p.vy = 0;
    p.tScale = 1.06;

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }

    // 核心手势：按住 170ms 自动轻震绽放掌心倒扇形轮盘
    clearHoldTimer();
    holdTimerRef.current = window.setTimeout(() => {
      holdTimerRef.current = null;
      if (physRef.current.holding) {
        openWheel();
      }
    }, HOLD_DELAY_MS);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const p = physRef.current;
    if (!p.holding || committing) return;

    const dx = e.clientX - p.startX;
    const dy = e.clientY - p.startY;
    // 老手直接向上/斜向滑动 >= 10px 时不等 170ms，立即弹出轮盘
    if (!p.wheelActive) {
      if (Math.hypot(dx, dy) < DRAG_SLOP_PX) return;
      clearHoldTimer();
      openWheel();
    }

    const vw = window.innerWidth || 390;
    const vh = window.innerHeight || 844;
    const rawX = clamp(e.clientX, 28, vw - 28);
    const rawY = clamp(e.clientY, 56, vh - 24);

    let best: MobilePortalDef | null = null;
    let bestDist = Infinity;
    for (const portal of portalsRef.current) {
      const { px, py } = portalCoords(portal, p.cx, p.cy, p.arcR, vw);
      const d = Math.hypot(rawX - px, rawY - py);
      if (d < portal.lockRadius && d < bestDist) {
        best = portal;
        bestDist = d;
      }
    }

    if (best) {
      const { px, py } = portalCoords(best, p.cx, p.cy, p.arcR, vw);
      p.tx = px * 0.74 + rawX * 0.26;
      p.ty = py * 0.74 + rawY * 0.26;
      p.tScale = 1.18;
      if (p.armed !== best.id) {
        p.armed = best.id;
        setArmedPortal(best.id);
        haptic(14);
        spawnRipple(px, py, 86, 2.2);
        spawnBurst(px, py, 10, 0.58);
      }
    } else {
      // 未进磁吸区时，限制晶核在轮盘半径内柔和跟手
      const ox = rawX - p.cx;
      const oy = Math.min(18, rawY - p.cy);
      const dist = Math.hypot(ox, oy);
      const maxR = p.arcR * 1.12;
      const k = dist > maxR ? maxR / dist : 1;
      p.tx = p.cx + ox * k;
      p.ty = p.cy + oy * k;
      p.tScale = 1.08;
      if (p.armed !== null) {
        p.armed = null;
        setArmedPortal(null);
      }
    }
  };

  const finishPointer = (e: ReactPointerEvent<HTMLDivElement>) => {
    const p = physRef.current;
    if (!p.holding) return;
    p.holding = false;
    clearHoldTimer();
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      /* ignore */
    }

    // 未展开轮盘（轻点 < 170ms 且位移 < 10px）→ 切换底部居中全息导航抽屉
    if (!p.wheelActive) {
      p.tScale = 1;
      setDrawerOpen((v) => !v);
      return;
    }

    const vw = window.innerWidth || 390;
    p.wheelActive = false;
    setWheelOpen(false);

    if (p.armed) {
      const targetId = p.armed;
      const portal = portalsRef.current.find((pt) => pt.id === targetId)!;
      const { px, py } = portalCoords(portal, p.cx, p.cy, p.arcR, vw);
      p.committing = targetId;
      p.commitStart = performance.now();
      p.tx = px;
      p.ty = py;
      p.tScale = 1.24;
      setCommitting(targetId);
      stageRef?.current?.classList.add('qtv-m-stage-committing');
      haptic(18);
      spawnRipple(px, py, Math.min(vw, 380) * 0.65, 2.6);
      spawnBurst(px, py, 24, 1.05);
      ensureLoop();

      navTimerRef.current = window.setTimeout(() => {
        navTimerRef.current = null;
        const handledLocally = executePortal(targetId);
        if (handledLocally) {
          p.committing = null;
          p.armed = null;
          p.tx = p.cx;
          p.ty = p.cy;
          p.tScale = 1;
          setCommitting(null);
          setArmedPortal(null);
          stageRef?.current?.classList.remove('qtv-m-stage-committing');
          ensureLoop();
        }
      }, 220);
      return;
    }

    // 原地松手或滑回空白处：轮盘优雅收回，Q 弹回底部卡槽，播放完全不中断
    p.tx = p.cx;
    p.ty = p.cy;
    p.tScale = 1;
    setArmedPortal(null);
    spawnRipple(p.cx, p.cy, 56, 1.4);
    ensureLoop();
  };

  const navItems: { label: string; icon: IconName; action: string; href?: string; active: boolean; badge?: number }[] = [
    { label: '探索首页', icon: 'compass', action: 'home', href: '/', active: false },
    { label: '热门推荐', icon: 'sparkles', action: 'hot', href: '/?proj=hot', active: activePanel === 'hot' },
    { label: '电视直播', icon: 'tv', action: 'live', href: '/live', active: pathname.startsWith('/live') || activePanel === 'live', badge: liveSelectedUrls.length || undefined },
    { label: '观看历史', icon: 'clock', action: 'history', href: '/?proj=history', active: activePanel === 'history' },
    { label: '离线缓存', icon: 'download', action: 'downloads', active: false },
    { label: '片源管理', icon: 'link', action: 'sources', active: false, badge: selectedKeys.length || undefined },
    { label: '主题与设置', icon: 'sliders', action: 'settings', href: '/?proj=settings', active: activePanel === 'settings' || pathname === '/about' },
  ];

  const handleDrawerItem = (item: (typeof navItems)[number], e?: React.MouseEvent) => {
    setDrawerOpen(false);
    if (onNavSelect?.(item.action) === true) {
      e?.preventDefault();
      return;
    }
    if (item.action === 'downloads') {
      e?.preventDefault();
      requestShowDownloadManager();
      return;
    }
    if (item.action === 'sources') {
      e?.preventDefault();
      window.dispatchEvent(new CustomEvent('libretv:open-settings', { detail: 'sources' }));
    }
  };

  if (effectiveFullscreen) return null;

  const isAwake = wheelOpen || drawerOpen || Boolean(committing) || entering;
  const isPausedWarm = mode === 'watch' ? !isPlaying && !isAwake : !isAwake;
  const isElevated = wheelOpen || Boolean(committing);
  const vw = typeof window !== 'undefined' ? window.innerWidth || 390 : 390;

  return (
    <>
      {/* LAYER 1 (z-[1])：底部向上底层环境光 + 60fps 深空光柱/光雾画布 */}
      {!hideAmbientLayers && (
        <div
          aria-hidden="true"
          className={cn(
            'qtv-m-ambient-back fixed inset-0 z-[1] pointer-events-none',
            mode === 'page' && 'is-page-mode',
            dimmed && 'is-dimmed',
            isAwake && 'is-awake',
            entering && 'is-entering'
          )}
        />
      )}
      <canvas
        ref={backCanvasRef}
        aria-hidden="true"
        className={cn(
          'fixed inset-0 z-[1] w-full h-full pointer-events-none',
          visualTheme === 'gemini' ? 'mix-blend-normal' : 'mix-blend-screen'
        )}
      />

      {/* LAYER 3 (z-[25]/z-[30])：底部前沿斜掠柔光（绝不盖住上方视频画面）+ 前景光学画布 */}
      {!hideAmbientLayers && (
        <div
          aria-hidden="true"
          className={cn(
            'qtv-m-ambient-front fixed inset-0 z-[25] pointer-events-none',
            mode === 'page' && 'is-page-mode',
            dimmed && 'is-dimmed',
            isAwake && 'is-awake',
            entering && 'is-entering'
          )}
        />
      )}
      <canvas
        ref={frontCanvasRef}
        aria-hidden="true"
        className={cn(
          'fixed inset-0 w-full h-full pointer-events-none',
          isElevated ? 'z-[56]' : 'z-[30]',
          visualTheme === 'gemini' ? 'mix-blend-normal' : 'mix-blend-screen'
        )}
      />

      {/* LAYER 4 (z-[55])：按住绽放的掌心倒扇形四向拇指轮盘 */}
      <div
        aria-hidden={!wheelOpen && !committing}
        className={cn(
          'fixed inset-0 z-[55] pointer-events-none transition-opacity duration-250',
          wheelOpen || committing ? 'opacity-100' : 'opacity-0'
        )}
      >
        <div
          className={cn(
            'absolute inset-0 transition-opacity duration-250',
            visualTheme === 'gemini'
              ? 'bg-[radial-gradient(ellipse_85%_55%_at_50%_100%,rgb(66_133_244_/_0.16),rgb(240_245_255_/_0.82)_65%)]'
              : 'bg-[radial-gradient(ellipse_85%_55%_at_50%_100%,rgb(var(--c-accent)_/_0.2),rgb(4_6_12_/_0.8)_65%)]'
          )}
        />

        {/* 轮盘顶部柔和提示 */}
        <div
          style={{ top: `${Math.max(52, cradlePos.y - cradlePos.arcR - 86)}px` }}
          className={cn(
            'absolute left-1/2 -translate-x-1/2 whitespace-nowrap px-3 py-1 rounded-full text-[11px] font-semibold border border-line/60 bg-surface-raised/90 text-muted transition-all duration-200',
            wheelOpen ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-2'
          )}
        >
          {armedPortal
            ? `松手 · ${portals.find((pt) => pt.id === armedPortal)?.label}`
            : '滑动到星环松手 · 原地松手取消'}
        </div>

        {portals.map((portal) => {
          const { px, py } = portalCoords(portal, cradlePos.x, cradlePos.y, cradlePos.arcR, vw);
          const isArmed = armedPortal === portal.id;
          const isCommitting = committing === portal.id;
          return (
            <div
              key={portal.id}
              ref={(el) => {
                portalRefs.current[portal.id] = el;
              }}
              style={{
                left: `${px}px`,
                top: `${py}px`,
                transitionDelay: wheelOpen ? `${portal.staggerMs}ms` : '0ms',
              }}
              className={cn(
                'qtv-m-wheel-portal',
                (wheelOpen || committing) && 'is-open',
                isArmed && 'is-armed',
                isCommitting && 'is-committing',
                committing && !isCommitting && 'is-dismissed'
              )}
            >
              <span className="qtv-proj-ring-outer" />
              <span className="qtv-proj-ring-inner" />
              <div className="qtv-m-wheel-core">
                <Icon name={portal.icon} className="w-[18px] h-[18px]" />
              </div>
              <div className="qtv-m-wheel-label">
                <span className="qtv-m-wheel-title">{portal.label}</span>
                <span className="qtv-m-wheel-sub">{portal.sublabel}</span>
              </div>
            </div>
          );
        })}
      </div>

      {/* LAYER 5 (z-[60])：底部安全区之上的掌心 Q 放映机晶核（中心距底 43px，与首页落座 1:1 像素对齐） */}
      <div
        ref={cradleWrapRef}
        className="fixed left-1/2 -translate-x-1/2 bottom-[calc(17px_+_env(safe-area-inset-bottom))] z-[60] w-[52px] h-[52px] flex items-center justify-center pointer-events-none select-none"
      >
        <span
          aria-hidden="true"
          className={cn(
            'qtv-m-cradle-glow',
            dimmed && 'is-dimmed',
            isAwake && 'is-awake'
          )}
        />

        <div
          ref={orbRef}
          role="button"
          tabIndex={0}
          aria-label="QTV 放映机：轻点打开导航，按住弹出轮盘"
          aria-expanded={drawerOpen}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={finishPointer}
          onPointerCancel={finishPointer}
          onContextMenu={(e) => e.preventDefault()}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setDrawerOpen((v) => !v);
            }
          }}
          className={cn(
            'qtv-m-projector-orb pointer-events-auto relative flex items-center justify-center w-[52px] h-[52px] rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60',
            wheelOpen && 'is-dragging',
            armedPortal && 'is-locked'
          )}
        >
          <div
            className={cn(
              'qtv-watch-projector-visual relative flex items-center justify-center w-11 h-11 rounded-full',
              dimmed && 'is-dimmed',
              isPausedWarm && 'is-paused-warm',
              isAwake && 'is-awake',
              wheelOpen && 'is-dragging',
              armedPortal && 'is-locked'
            )}
          >
            <span aria-hidden="true" className="qtv-watch-projector-halo" />
            <QEmblem theme={visualTheme} size={38} uid={mode === 'watch' ? 'm-watch-proj' : 'm-page-proj'} className="relative z-10" />
          </div>
        </div>
      </div>

      {/* 轻点 Q 呼出的底部居中全息导航菜单（7 项全收口） */}
      {drawerOpen && (
        <>
          <div
            className="fixed inset-0 z-[54] bg-black/25"
            onClick={() => setDrawerOpen(false)}
            aria-hidden="true"
          />
          <nav
            aria-label="移动端全息导航"
            className="qtv-drawer-panel qtv-m-drawer-in fixed bottom-[calc(78px_+_env(safe-area-inset-bottom))] left-1/2 z-[59] w-[min(272px,calc(100vw-32px))] p-2 space-y-1"
          >
            <div className="px-3 py-1.5 flex items-center justify-between text-[10px] font-medium text-faint border-b border-line/50 mb-1">
              <span>放映机快捷导航</span>
              <span className="text-accent/85">按住 Q 弹轮盘</span>
            </div>
            {navItems.map((item) =>
              item.href ? (
                <Link
                  key={item.action}
                  href={item.href}
                  onClick={(e) => handleDrawerItem(item, e)}
                  className={cn('qtv-drawer-item', item.active && 'active')}
                >
                  <span className="flex items-center gap-2.5">
                    <Icon name={item.icon} className="w-4 h-4" />
                    {item.label}
                  </span>
                  {item.badge !== undefined && (
                    <span className="text-[10px] font-mono text-faint num">{item.badge}</span>
                  )}
                </Link>
              ) : (
                <button
                  key={item.action}
                  type="button"
                  onClick={() => handleDrawerItem(item)}
                  className={cn('qtv-drawer-item w-full', item.active && 'active')}
                >
                  <span className="flex items-center gap-2.5">
                    <Icon name={item.icon} className="w-4 h-4" />
                    {item.label}
                  </span>
                  {item.badge !== undefined && (
                    <span className="text-[10px] font-mono text-faint num">{item.badge}</span>
                  )}
                </button>
              )
            )}
            <div className="pt-1 mt-1 border-t border-line/60 px-3 py-1 flex items-center justify-between text-[10px] font-mono text-faint">
              <span>QTV v{version ?? '2.0.0'}</span>
              <span>HapyRain</span>
            </div>
          </nav>
        </>
      )}
    </>
  );
}
