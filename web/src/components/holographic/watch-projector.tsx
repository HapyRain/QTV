'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Icon, type IconName } from '@/components/icon';
import { QEmblem } from '@/components/holographic/q-emblem';
import { useTheme, type VisualTheme } from '@/components/theme';
import { useAppStore } from '@/lib/store';
import { useAuth } from '@/components/auth';
import { cn } from '@/lib/utils';

export type ProjectorPortalId = 'back' | 'home' | 'hot' | 'bottom';
type PortalId = ProjectorPortalId;

interface PortalDef {
  id: PortalId;
  label: string;
  sublabel: string;
  icon: IconName;
  /** 归一化锚点坐标（相对视口宽高） */
  nx: number;
  ny: number;
  /** 磁吸锁定半径（像素） */
  lockRadius: number;
  /** 进入磁场感应半径（像素） */
  senseRadius: number;
  /** 扇形浮现延迟（毫秒） */
  staggerMs: number;
}

function buildPortals(isOnSettings: boolean, isOnHot: boolean, backSublabel?: string): PortalDef[] {
  return [
    {
      id: 'back',
      label: '返回上一页',
      sublabel: backSublabel || '退回搜索 / 上一幕',
      icon: 'chevronLeft',
      nx: 0.22,
      ny: 0.46,
      lockRadius: 96,
      senseRadius: 230,
      staggerMs: 0,
    },
    {
      id: 'home',
      label: '极简首页',
      sublabel: '收起银幕 · 回到待机',
      icon: 'home',
      nx: 0.5,
      ny: 0.43,
      lockRadius: 96,
      senseRadius: 220,
      staggerMs: 36,
    },
    isOnHot
      ? {
          id: 'hot',
          label: '观看历史',
          sublabel: '切换最近观看记录',
          icon: 'clock',
          nx: 0.78,
          ny: 0.46,
          lockRadius: 96,
          senseRadius: 230,
          staggerMs: 72,
        }
      : {
          id: 'hot',
          label: '快捷推荐',
          sublabel: '展开全息热门片单',
          icon: 'sparkles',
          nx: 0.78,
          ny: 0.46,
          lockRadius: 96,
          senseRadius: 230,
          staggerMs: 72,
        },
    isOnSettings
      ? {
          id: 'bottom',
          label: '片源管理',
          sublabel: '拉到底部 · 管理片源',
          icon: 'link',
          nx: 0.5,
          ny: 0.81,
          lockRadius: 102,
          senseRadius: 240,
          staggerMs: 108,
        }
      : {
          id: 'bottom',
          label: '主题与设置',
          sublabel: '拉到底部 · 进入设置',
          icon: 'sliders',
          nx: 0.5,
          ny: 0.81,
          lockRadius: 102,
          senseRadius: 240,
          staggerMs: 108,
        },
  ];
}

interface ThemeVfxPalette {
  primary: string;
  secondary: string;
  tertiary: string;
  beamRgb: [string, string, string];
  particles: string[];
  isLight: boolean;
}

const THEME_PALETTES: Record<VisualTheme, ThemeVfxPalette> = {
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
  kind: 'star' | 'orb' | 'shard';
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

const CRADLE_Y = 26;
const TAP_SLOP_PX = 6;
const OPENING_DURATION_MS = 1280;

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
const smoothstep = (t: number) => {
  const c = clamp(t, 0, 1);
  return c * c * (3 - 2 * c);
};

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
  const g = ctx.createRadialGradient(0, 0, 0, 0, 0, r * 2.4);
  g.addColorStop(0, color);
  g.addColorStop(0.45, `${color}55`);
  g.addColorStop(1, 'transparent');
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(0, 0, r * 2.4, 0, Math.PI * 2);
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

export interface WatchProjectorProps {
  /** 'watch' 播放页模式（影院熄灯调光 + 强立体光幕）；'page' 常规桌面二级页模式（设置/历史/片源/缓存/直播/关于/首页投影） */
  mode?: 'watch' | 'page';
  /** 视频是否正在播放：watch 模式下播放时进入影院暗场，暂停时柔和微亮 */
  isPlaying?: boolean;
  /** 是否处于全屏（网页全屏或系统全屏）：全屏时彻底隐去 */
  fullscreen?: boolean;
  /** 从选集/搜索页衔接进入播放页时触发「多层立体夹心光幕开幕」 */
  entering?: boolean;
  /** 实时输出拖拽进度与方向给外层内容容器做非线性微缩/退场联动（通过 CSS 变量，零 React 重渲染） */
  stageRef?: React.RefObject<HTMLDivElement | null>;
  /** 自定义四向星环执行回调：返回 true 表示由宿主页面就地处理（不卸载本组件，自动复位弹簧） */
  onPortalAction?: (portalId: ProjectorPortalId) => boolean | void;
  /** 自定义抽屉项点击回调：返回 true 表示由宿主页面就地切换 */
  onNavSelect?: (href: string) => boolean | void;
  /** 自定义左侧「返回上一页」星环副标题（例如在选集详情页显示「退回搜索结果」） */
  backSublabel?: string;
  /** 首页投影态下的当前板块，用于抽屉高亮及智能切换右翼星环 */
  activeProjMode?: 'search' | 'hot' | 'history';
  /** 同页查询串变化键（如搜索词 B → A 回退），变化时自动解除 committing 并归位 */
  routeKey?: string;
  /** 隐藏静态前后 CSS 柔光层（已自带 QtvVfxCanvas 体积光的首页投影态开启，避免光场叠重） */
  hideAmbientLayers?: boolean;
}

/**
 * Windows 全站贯穿式「Q 放映机」与三明治多层立体体积光引擎：
 *
 * 空间层级（把页面夹在光场中间，塑造真实影院景深）：
 * - Layer 1（z-[1]，位于页面最底层）：156° 广角深空体积光幕 + 11 条呼吸体积光柱 + 电影慢雾 + 银幕背部溢光；
 * - Layer 2（z-[10]，位于中层）：播放页 / 二级页实体界面（顶部带物理受光切边）；
 * - Layer 3（z-[25] / z-[30]，位于页面最上层，pointer-events: none）：前景柔和斜掠光幕 + 光谱色散边缘 +
 *   变形宽银幕水平镜头炫光 + 前景空气微尘与浅景深光斑 + 开幕光学柔焦光帘；
 * - Layer 4（z-[55] / z-[56] / z-[60]）：拖拽四向磁吸罗盘 + 弹性光弦 + 实体 Q 放映核心。
 *
 * 性能护栏：开幕/拖拽/回弹期间按需跑 60fps 双画布；静止观影时 rAF 完全停止（0 CPU/GPU 开销），
 * 仅由纯 CSS 静态前/后柔光层维持克制的立体夹心氛围。
 */
export function WatchProjector({
  mode = 'watch',
  isPlaying = false,
  fullscreen = false,
  entering = false,
  stageRef,
  onPortalAction,
  onNavSelect,
  backSublabel,
  activeProjMode,
  routeKey,
  hideAmbientLayers = false,
}: WatchProjectorProps) {
  const router = useRouter();
  const pathname = usePathname() || '';
  const { visualTheme } = useTheme();
  const { version } = useAuth();
  const selectedKeys = useAppStore((s) => s.selectedKeys);
  const liveSelectedUrls = useAppStore((s) => s.liveSelectedUrls);

  const isOnSettings = pathname === '/settings';
  const isOnHot = activeProjMode === 'hot';
  const portals = useMemo(
    () => buildPortals(isOnSettings, isOnHot, backSublabel),
    [isOnSettings, isOnHot, backSublabel]
  );
  const portalsRef = useRef(portals);
  portalsRef.current = portals;

  const [hovered, setHovered] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [armedPortal, setArmedPortal] = useState<PortalId | null>(null);
  const [committing, setCommitting] = useState<PortalId | null>(null);
  const [dimmed, setDimmed] = useState(false);
  const [docFullscreen, setDocFullscreen] = useState(false);

  const effectiveFullscreen = fullscreen || docFullscreen;

  // 监听原生 Fullscreen（例如直播页进入系统全屏时自动隐藏顶部 Q 与光层）
  useEffect(() => {
    const syncFs = () => setDocFullscreen(Boolean(document.fullscreenElement));
    syncFs();
    document.addEventListener('fullscreenchange', syncFs);
    return () => document.removeEventListener('fullscreenchange', syncFs);
  }, []);

  // watch 模式下播放开始后延迟 1.1s 缓缓进入暗场；page 模式保持清晰温和的常亮微光
  useEffect(() => {
    if (mode !== 'watch' || !isPlaying || hovered || dragging || drawerOpen || committing || entering) {
      setDimmed(false);
      return;
    }
    const timer = window.setTimeout(() => setDimmed(true), 1100);
    return () => window.clearTimeout(timer);
  }, [mode, isPlaying, hovered, dragging, drawerOpen, committing, entering]);

  // Esc 关闭顶部全息抽屉
  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDrawerOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawerOpen]);

  // 全屏时自动收起抽屉
  useEffect(() => {
    if (effectiveFullscreen) setDrawerOpen(false);
  }, [effectiveFullscreen]);

  const backCanvasRef = useRef<HTMLCanvasElement>(null);
  const frontCanvasRef = useRef<HTMLCanvasElement>(null);
  const orbRef = useRef<HTMLDivElement>(null);
  const portalRefs = useRef<Record<PortalId, HTMLDivElement | null>>({
    back: null,
    home: null,
    hot: null,
    bottom: null,
  });

  const themeRef = useRef(visualTheme);
  themeRef.current = visualTheme;
  const modeRef = useRef(mode);
  modeRef.current = mode;

  // 60fps 物理弹簧与多层光学粒子状态（全部留在 ref，零高频 React 重渲染）
  const physRef = useRef({
    active: false,
    dragging: false,
    committing: null as PortalId | null,
    commitStart: 0,
    startX: 0,
    startY: 0,
    moved: false,
    x: 0,
    y: CRADLE_Y,
    vx: 0,
    vy: 0,
    tx: 0,
    ty: CRADLE_Y,
    scale: 1,
    vScale: 0,
    tScale: 1,
    rot: 0,
    beamAlpha: 0,
    openingActive: false,
    openingStart: 0,
    armed: null as PortalId | null,
    particles: [] as Particle[],
    dust: [] as DustMote[],
    mist: [] as MistCloud[],
    ripples: [] as Ripple[],
    rafId: 0,
    lastTime: 0,
    trailAccum: 0,
  });

  const getCoupledElement = useCallback((): HTMLElement | null => {
    if (stageRef?.current) return stageRef.current;
    return (
      document.querySelector<HTMLElement>('.desktop-main > .qtv-page-stage') ??
      document.querySelector<HTMLElement>('.desktop-main')
    );
  }, [stageRef]);

  const navTimerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      const p = physRef.current;
      if (p.rafId) cancelAnimationFrame(p.rafId);
      if (navTimerRef.current !== null) window.clearTimeout(navTimerRef.current);
      const el = getCoupledElement();
      if (el) {
        el.style.removeProperty('--qtv-pull');
        el.style.removeProperty('--qtv-pull-x');
        el.style.removeProperty('--qtv-pull-y');
        el.classList.remove('qtv-stage-coupling', 'qtv-watch-committing');
      }
    },
    [getCoupledElement]
  );

  const spawnBurst = useCallback((x: number, y: number, count: number, speedMul = 1) => {
    const pal = THEME_PALETTES[themeRef.current];
    const list = physRef.current.particles;
    for (let i = 0; i < count; i++) {
      const ang = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.45;
      const spd = (2.1 + Math.random() * 5.4) * speedMul;
      const rRoll = Math.random();
      list.push({
        x,
        y,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd,
        r: rRoll < 0.55 ? 2.8 + Math.random() * 5 : 2 + Math.random() * 3.8,
        rot: Math.random() * Math.PI,
        vrot: (Math.random() - 0.5) * 0.14,
        life: 1,
        decay: 0.017 + Math.random() * 0.02,
        color: pal.particles[Math.floor(Math.random() * pal.particles.length)],
        kind: rRoll < 0.55 ? 'star' : rRoll < 0.82 ? 'orb' : 'shard',
      });
    }
  }, []);

  const spawnRipple = useCallback((x: number, y: number, maxR: number, width = 2.2) => {
    const pal = THEME_PALETTES[themeRef.current];
    physRef.current.ripples.push({
      x,
      y,
      r: 14,
      maxR,
      life: 1,
      color: pal.primary,
      width,
    });
  }, []);

  const applyStageCoupling = useCallback(
    (pull: number, dxNorm: number, dyNorm: number) => {
      const el = getCoupledElement();
      if (!el) return;
      if (pull <= 0.002) {
        el.classList.remove('qtv-stage-coupling');
        el.style.removeProperty('--qtv-pull');
        el.style.removeProperty('--qtv-pull-x');
        el.style.removeProperty('--qtv-pull-y');
      } else {
        el.classList.add('qtv-stage-coupling');
        el.style.setProperty('--qtv-pull', pull.toFixed(4));
        el.style.setProperty('--qtv-pull-x', dxNorm.toFixed(4));
        el.style.setProperty('--qtv-pull-y', dyNorm.toFixed(4));
      }
    },
    [getCoupledElement]
  );

  const ensureLoop = useCallback(() => {
    const p = physRef.current;
    if (p.rafId) return;
    p.active = true;
    p.lastTime = performance.now();

    const step = (now: number) => {
      const dt = Math.min(0.032, Math.max(0.004, (now - p.lastTime) / 1000));
      p.lastTime = now;
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 720;
      const cradleX = vw * 0.5;
      const pal = THEME_PALETTES[themeRef.current];
      const curPortals = portalsRef.current;

      // 物理弹簧积分
      const stiffness = p.dragging ? 420 : p.committing ? 300 : 240;
      const damping = p.dragging ? 26 : p.committing ? 19 : 18;
      const ax = (p.tx - p.x) * stiffness - p.vx * damping;
      const ay = (p.ty - p.y) * stiffness - p.vy * damping;
      p.vx += ax * dt;
      p.vy += ay * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;

      const aScale = (p.tScale - p.scale) * 300 - p.vScale * 22;
      p.vScale += aScale * dt;
      p.scale += p.vScale * dt;

      const speed = Math.hypot(p.vx, p.vy);
      const tilt = clamp(p.vx * 0.011, -14, 14);
      if (p.committing) {
        const elapsed = (now - p.commitStart) / 300;
        p.rot = smoothstep(elapsed) * 180;
      } else {
        p.rot += (tilt - p.rot) * Math.min(1, dt * 14);
      }

      const orb = orbRef.current;
      if (orb) {
        const stretch = p.dragging ? clamp(speed / 3800, 0, 0.12) : 0;
        const sx = p.scale * (1 + stretch * 0.42);
        const sy = p.scale * (1 - stretch * 0.32);
        orb.style.transform = `translate3d(${p.x - cradleX}px, ${p.y - CRADLE_Y}px, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)}) rotate(${p.rot.toFixed(2)}deg)`;
      }

      // 页面内容耦合微缩（拖拽/提交期间激活，静止时自动移除类避免影响 fixed 弹窗）
      const distFromCradle = Math.hypot(p.x - cradleX, p.y - CRADLE_Y);
      const pull = p.committing
        ? Math.min(1, 0.45 + smoothstep((now - p.commitStart) / 280) * 0.55)
        : p.dragging || distFromCradle > 2
          ? smoothstep(distFromCradle / (vh * 0.42))
          : 0;
      const dxNorm = clamp((p.x - cradleX) / (vw * 0.4), -1, 1);
      const dyNorm = clamp((p.y - CRADLE_Y) / (vh * 0.45), 0, 1);
      applyStageCoupling(pull, dxNorm, dyNorm);

      // 四向靶环磁场接近度
      if (p.dragging) {
        for (const portal of curPortals) {
          const el = portalRefs.current[portal.id];
          if (!el) continue;
          const px = portal.nx * vw;
          const py = portal.ny * vh;
          const d = Math.hypot(p.x - px, p.y - py);
          const prox = smoothstep(1 - d / portal.senseRadius);
          el.style.setProperty('--qtv-prox', prox.toFixed(3));
        }
      }

      // 拖拽轨迹微粒
      if (p.dragging && speed > 45) {
        p.trailAccum += dt * Math.min(speed * 0.15, 44);
        while (p.trailAccum >= 1) {
          p.trailAccum -= 1;
          const ang = Math.atan2(p.vy, p.vx) + Math.PI + (Math.random() - 0.5) * 1.1;
          const spd = 0.6 + Math.random() * 2.0;
          p.particles.push({
            x: p.x + (Math.random() - 0.5) * 16,
            y: p.y + (Math.random() - 0.5) * 16,
            vx: Math.cos(ang) * spd,
            vy: Math.sin(ang) * spd,
            r: 2.0 + Math.random() * 3.8,
            rot: Math.random() * Math.PI,
            vrot: (Math.random() - 0.5) * 0.12,
            life: 0.9,
            decay: 0.025 + Math.random() * 0.02,
            color: pal.particles[Math.floor(Math.random() * pal.particles.length)],
            kind: Math.random() < 0.6 ? 'star' : 'orb',
          });
        }
      }

      const targetBeam = p.dragging ? 1 : p.committing ? 1.2 : 0;
      p.beamAlpha += (targetBeam - p.beamAlpha) * Math.min(1, dt * 11);

      // 计算开幕光幕包络（双画布共享同一时间基准，确保前后光层严丝合缝夹住播放页）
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
          // 0→0.16 迅疾丝滑开光，0.16→0.46 饱满舒展，0.46→1.0 丝绒渐收交给静态夹心层
          openEnv =
            openProg < 0.16
              ? smoothstep(openProg / 0.16)
              : openProg < 0.46
                ? 1
                : 1 - smoothstep((openProg - 0.46) / 0.54);
          openSpread = 1 - Math.pow(1 - Math.min(1, openProg / 0.56), 3);
        }
      }

      const backCtx = prepareCanvas(backCanvasRef.current, vw, vh);
      const frontCtx = prepareCanvas(frontCanvasRef.current, vw, vh);

      // =========================================================================
      // LAYER 1 — BACK CANVAS (z-[1], 位于播放页面与侧栏最下层)
      // 156° 深空体积光场 + 11 条独立呼吸光柱 + 流动电影体积光雾 + 银幕背部溢光
      // =========================================================================
      if (backCtx) {
        const timeSec = now * 0.001;
        backCtx.save();
        backCtx.globalCompositeOperation = pal.isLight ? 'source-over' : 'lighter';

        // 1A. 开幕深空背景体积光层
        if (openEnv > 0.005) {
          const maxReach = Math.hypot(vw, vh) * 1.15;
          const halfAng = (0.38 + 0.98 * openSpread); // 约 44° → 156° 广角展开
          const reach = maxReach * (0.36 + 0.64 * openSpread);
          const baseAxis = Math.PI * 0.5;
          const lx = cradleX + Math.cos(baseAxis - halfAng) * reach;
          const ly = CRADLE_Y + Math.sin(baseAxis - halfAng) * reach;
          const rx = cradleX + Math.cos(baseAxis + halfAng) * reach;
          const ry = CRADLE_Y + Math.sin(baseAxis + halfAng) * reach;

          // 底层宽幅柔光底幕
          const mainG = backCtx.createRadialGradient(cradleX, CRADLE_Y, 10, cradleX, CRADLE_Y, Math.max(vw, vh) * 0.96);
          const ma = (pal.isLight ? 0.24 : 0.3) * openEnv;
          mainG.addColorStop(0, `${pal.beamRgb[0]}${ma.toFixed(3)})`);
          mainG.addColorStop(0.28, `${pal.beamRgb[1]}${(ma * 0.52).toFixed(3)})`);
          mainG.addColorStop(0.62, `${pal.beamRgb[2]}${(ma * 0.22).toFixed(3)})`);
          mainG.addColorStop(1, 'rgba(0,0,0,0)');
          backCtx.fillStyle = mainG;
          backCtx.beginPath();
          backCtx.moveTo(cradleX, CRADLE_Y);
          backCtx.lineTo(lx, ly);
          backCtx.lineTo(vw, vh);
          backCtx.lineTo(0, vh);
          backCtx.lineTo(rx, ry);
          backCtx.closePath();
          backCtx.fill();

          // 11 条交错呼吸的深空体积光柱（God Rays）
          for (let i = 0; i < 11; i++) {
            const norm = (i - 5) / 5;
            const ang = baseAxis + norm * halfAng * 0.92 + Math.sin(timeSec * 0.9 + i * 1.25) * 0.036;
            const pulse = 0.56 + 0.44 * Math.sin(timeSec * 1.4 + i * 0.95);
            const sh = (0.055 + (i % 3) * 0.018) * (0.4 + 0.6 * openSpread);
            const c = pal.beamRgb[i % 3];
            const sG = backCtx.createRadialGradient(cradleX, CRADLE_Y, 8, cradleX, CRADLE_Y, Math.max(vw, vh) * 0.92);
            const sa = (pal.isLight ? 0.11 : 0.16) * pulse * openEnv;
            sG.addColorStop(0, `${c}${sa.toFixed(3)})`);
            sG.addColorStop(0.42, `${c}${(sa * 0.36).toFixed(3)})`);
            sG.addColorStop(1, 'rgba(0,0,0,0)');
            backCtx.fillStyle = sG;
            backCtx.beginPath();
            backCtx.moveTo(cradleX, CRADLE_Y);
            backCtx.lineTo(cradleX + Math.cos(ang - sh) * reach, CRADLE_Y + Math.sin(ang - sh) * reach);
            backCtx.lineTo(cradleX + Math.cos(ang + sh) * reach, CRADLE_Y + Math.sin(ang + sh) * reach);
            backCtx.closePath();
            backCtx.fill();
          }

          // 漂浮的电影体积光雾（沿光锥向下流动，从播放框四周与中间缝隙透出）
          for (const mc of p.mist) {
            mc.dist += mc.speed * (dt * 60);
            if (mc.dist > 1.05) mc.dist = 0.06;
            const ang = baseAxis + mc.angleNorm * halfAng * 0.88 + Math.sin(timeSec * 0.7 + mc.swayPhase) * 0.035;
            const travel = mc.dist * Math.max(vw, vh) * 0.86;
            const mx = cradleX + Math.cos(ang) * travel;
            const my = CRADLE_Y + Math.sin(ang) * travel;
            const strength =
              Math.min(1, mc.dist / 0.16) * Math.pow(Math.max(0, 1 - mc.dist / 1.06), 1.75) * openEnv;
            if (strength <= 0.008) continue;
            const sc = 0.58 + mc.dist * 1.1;
            const mrx = mc.rx * sc;
            const mry = mc.ry * sc;
            const c = pal.beamRgb[mc.colorIdx % 3];
            backCtx.save();
            backCtx.translate(mx, my);
            backCtx.rotate(ang + Math.PI * 0.5);
            backCtx.scale(1, mry / mrx);
            const mg = backCtx.createRadialGradient(0, 0, 2, 0, 0, mrx);
            mg.addColorStop(0, `${c}${((pal.isLight ? 0.09 : 0.14) * strength).toFixed(3)})`);
            mg.addColorStop(0.5, `${c}${((pal.isLight ? 0.035 : 0.055) * strength).toFixed(3)})`);
            mg.addColorStop(1, 'rgba(0,0,0,0)');
            backCtx.fillStyle = mg;
            backCtx.beginPath();
            backCtx.arc(0, 0, mrx, 0, Math.PI * 2);
            backCtx.fill();
            backCtx.restore();
          }

          // 银幕背部环境溢光（把左侧播放框从暗色背景里托起来，形成前后空间分离感）
          if (modeRef.current === 'watch') {
            const haloX = vw * 0.39;
            const haloY = vh * 0.52;
            const haloR = Math.max(vw * 0.44, vh * 0.58);
            const bgHalo = backCtx.createRadialGradient(haloX, haloY, haloR * 0.15, haloX, haloY, haloR);
            const ha = (pal.isLight ? 0.14 : 0.24) * openEnv * openSpread;
            bgHalo.addColorStop(0, `${pal.beamRgb[0]}${ha.toFixed(3)})`);
            bgHalo.addColorStop(0.52, `${pal.beamRgb[1]}${(ha * 0.42).toFixed(3)})`);
            bgHalo.addColorStop(1, 'rgba(0,0,0,0)');
            backCtx.fillStyle = bgHalo;
            backCtx.fillRect(0, 0, vw, vh);
          }
        }

        // 1B. 拖拽期间随 Q 偏转的深空底层光锥
        if (p.beamAlpha > 0.01 && distFromCradle > 8) {
          const dx = p.x - cradleX;
          const dy = p.y - CRADLE_Y;
          const len = Math.hypot(dx, dy);
          const axis = Math.atan2(dy, dx);
          const reach = Math.min(Math.hypot(vw, vh), len + 340);
          const halfAng = 0.52;
          const coneGrad = backCtx.createRadialGradient(cradleX, CRADLE_Y, 8, cradleX, CRADLE_Y, reach);
          const a0 = (pal.isLight ? 0.18 : 0.24) * p.beamAlpha;
          coneGrad.addColorStop(0, `${pal.beamRgb[0]}${a0.toFixed(3)})`);
          coneGrad.addColorStop(0.45, `${pal.beamRgb[1]}${(a0 * 0.45).toFixed(3)})`);
          coneGrad.addColorStop(1, 'rgba(0,0,0,0)');
          backCtx.fillStyle = coneGrad;
          backCtx.beginPath();
          backCtx.moveTo(cradleX, CRADLE_Y);
          backCtx.lineTo(cradleX + Math.cos(axis - halfAng) * reach, CRADLE_Y + Math.sin(axis - halfAng) * reach);
          backCtx.lineTo(cradleX + Math.cos(axis + halfAng) * reach, CRADLE_Y + Math.sin(axis + halfAng) * reach);
          backCtx.closePath();
          backCtx.fill();
        }

        backCtx.restore();
      }

      // =========================================================================
      // LAYER 3 — FRONT CANVAS (z-[30] 开幕 / z-[56] 拖拽，位于播放页面最上层)
      // 前景斜掠光幕 + 光谱色散边界 + 水平变形炫光 + 柔焦光帘 + 空气尘埃光斑 + 拖拽光弦
      // =========================================================================
      if (frontCtx) {
        const timeSec = now * 0.001;
        frontCtx.save();

        // 3A. 开幕前景光学夹心层（直接掠过播放框表层，把播放页夹在 Layer 1 与 Layer 3 中间）
        if (openEnv > 0.005) {
          frontCtx.save();
          frontCtx.globalCompositeOperation = pal.isLight ? 'source-over' : 'lighter';
          const baseAxis = Math.PI * 0.5;
          const frontHalfAng = 0.24 + 0.56 * openSpread; // 比底层窄（约 28° → 92°），形成前窄后宽的真实光学透视
          const frontReach = vh * (0.42 + 0.62 * openSpread);

          // 5 层同心羽化前景光束（彻底消除生硬的几何三角形边界）
          const subLayers = [
            { angMul: 1.04, reachMul: 0.96, alphaMul: 0.38, ci: 2 },
            { angMul: 0.84, reachMul: 0.92, alphaMul: 0.55, ci: 1 },
            { angMul: 0.62, reachMul: 0.84, alphaMul: 0.72, ci: 0 },
            { angMul: 0.38, reachMul: 0.74, alphaMul: 0.82, ci: 1 },
            { angMul: 0.18, reachMul: 0.6, alphaMul: 0.65, ci: 0 },
          ];
          for (const sl of subLayers) {
            const a = frontHalfAng * sl.angMul;
            const r = frontReach * sl.reachMul;
            const g = frontCtx.createRadialGradient(cradleX, CRADLE_Y, 4, cradleX, CRADLE_Y, r);
            const peak = (pal.isLight ? 0.068 : 0.105) * sl.alphaMul * openEnv;
            g.addColorStop(0, `${pal.beamRgb[sl.ci]}${peak.toFixed(3)})`);
            g.addColorStop(0.36, `${pal.beamRgb[sl.ci]}${(peak * 0.44).toFixed(3)})`);
            g.addColorStop(0.75, `${pal.beamRgb[sl.ci]}${(peak * 0.1).toFixed(3)})`);
            g.addColorStop(1, 'rgba(0,0,0,0)');
            frontCtx.fillStyle = g;
            frontCtx.beginPath();
            frontCtx.moveTo(cradleX, CRADLE_Y);
            frontCtx.lineTo(cradleX + Math.cos(baseAxis - a) * r, CRADLE_Y + Math.sin(baseAxis - a) * r);
            frontCtx.lineTo(cradleX + Math.cos(baseAxis + a) * r, CRADLE_Y + Math.sin(baseAxis + a) * r);
            frontCtx.closePath();
            frontCtx.fill();
          }

          // 前景光束左右两侧极细光学色散棱边（Chromatic Dispersion Fringes）
          for (const side of [-1, 1]) {
            const edgeAng = baseAxis + side * frontHalfAng * 0.96;
            const eReach = frontReach * 0.76;
            const ex = cradleX + Math.cos(edgeAng) * eReach;
            const ey = CRADLE_Y + Math.sin(edgeAng) * eReach;
            const eG = frontCtx.createLinearGradient(cradleX, CRADLE_Y, ex, ey);
            eG.addColorStop(0, `${pal.beamRgb[side < 0 ? 0 : 2]}${((pal.isLight ? 0.2 : 0.34) * openEnv).toFixed(3)})`);
            eG.addColorStop(0.45, `${pal.beamRgb[1]}${((pal.isLight ? 0.06 : 0.12) * openEnv).toFixed(3)})`);
            eG.addColorStop(1, 'rgba(0,0,0,0)');
            frontCtx.strokeStyle = eG;
            frontCtx.lineWidth = 1.6;
            frontCtx.beginPath();
            frontCtx.moveTo(cradleX, CRADLE_Y);
            frontCtx.lineTo(ex, ey);
            frontCtx.stroke();
          }

          // 变形宽银幕水平镜头炫光（Anamorphic Lens Flare，锚定于 Q 镜头中心）
          const flareW = Math.min(vw * 0.42, 420) * (0.45 + 0.55 * openSpread) * openEnv;
          if (flareW > 12) {
            const flG = frontCtx.createLinearGradient(cradleX - flareW, CRADLE_Y, cradleX + flareW, CRADLE_Y);
            flG.addColorStop(0, 'rgba(0,0,0,0)');
            flG.addColorStop(0.28, `${pal.beamRgb[0]}${((pal.isLight ? 0.16 : 0.32) * openEnv).toFixed(3)})`);
            flG.addColorStop(0.5, pal.isLight ? `${pal.beamRgb[1]}${(0.42 * openEnv).toFixed(3)})` : `rgba(255,255,255,${(0.68 * openEnv).toFixed(3)})`);
            flG.addColorStop(0.72, `${pal.beamRgb[2]}${((pal.isLight ? 0.16 : 0.32) * openEnv).toFixed(3)})`);
            flG.addColorStop(1, 'rgba(0,0,0,0)');
            frontCtx.fillStyle = flG;
            frontCtx.fillRect(cradleX - flareW, CRADLE_Y - 1.5, flareW * 2, 3);

            // 镜头光晕柔核
            const lensG = frontCtx.createRadialGradient(cradleX, CRADLE_Y, 2, cradleX, CRADLE_Y, 68 * openEnv);
            lensG.addColorStop(0, pal.isLight ? `${pal.beamRgb[0]}${(0.28 * openEnv).toFixed(3)})` : `rgba(255,255,255,${(0.42 * openEnv).toFixed(3)})`);
            lensG.addColorStop(0.4, `${pal.beamRgb[1]}${((pal.isLight ? 0.14 : 0.24) * openEnv).toFixed(3)})`);
            lensG.addColorStop(1, 'rgba(0,0,0,0)');
            frontCtx.fillStyle = lensG;
            frontCtx.beginPath();
            frontCtx.arc(cradleX, CRADLE_Y, 68 * openEnv, 0, Math.PI * 2);
            frontCtx.fill();
          }

          // 柔焦光学对焦光帘（110px 羽化拖尾波 + 极细双色散前沿，替代廉价的 2px 直线）
          const sweepP = Math.min(1, openProg / 0.64);
          const sweepAlpha = Math.sin(sweepP * Math.PI);
          if (sweepP < 1 && sweepAlpha > 0.02) {
            const sweepY = CRADLE_Y + 24 + (1 - Math.pow(1 - sweepP, 2.4)) * (vh * 0.84);
            const sweepHalfW = Math.min(vw * 0.56, (sweepY - CRADLE_Y) * Math.tan(frontHalfAng) * 1.15 + 90);
            const wakeH = 110;
            const wakeGrad = frontCtx.createLinearGradient(0, sweepY - wakeH, 0, sweepY + 18);
            const wa = (pal.isLight ? 0.12 : 0.16) * sweepAlpha;
            wakeGrad.addColorStop(0, 'rgba(0,0,0,0)');
            wakeGrad.addColorStop(0.65, `${pal.beamRgb[1]}${(wa * 0.45).toFixed(3)})`);
            wakeGrad.addColorStop(0.88, `${pal.beamRgb[0]}${wa.toFixed(3)})`);
            wakeGrad.addColorStop(1, 'rgba(0,0,0,0)');

            // 左右柔边遮罩：用径向横向羽化绘制光学扫描带，绝不出现硬切边界
            frontCtx.save();
            frontCtx.beginPath();
            frontCtx.rect(cradleX - sweepHalfW, sweepY - wakeH, sweepHalfW * 2, wakeH + 18);
            frontCtx.clip();
            frontCtx.fillStyle = wakeGrad;
            frontCtx.fillRect(cradleX - sweepHalfW, sweepY - wakeH, sweepHalfW * 2, wakeH + 18);
            frontCtx.restore();

            // 极细柔光前沿 + ±2px 微妙色散线
            for (const [dy, ci, lw, am] of [
              [-2.5, 0, 1.0, 0.34],
              [0, 1, 1.4, 0.72],
              [2.5, 2, 1.0, 0.28],
            ] as const) {
              const lg = frontCtx.createLinearGradient(cradleX - sweepHalfW, sweepY + dy, cradleX + sweepHalfW, sweepY + dy);
              lg.addColorStop(0, 'rgba(0,0,0,0)');
              lg.addColorStop(0.22, `${pal.beamRgb[ci]}${(sweepAlpha * am * 0.55).toFixed(3)})`);
              lg.addColorStop(0.5, dy === 0 && !pal.isLight ? `rgba(255,255,255,${(sweepAlpha * 0.65).toFixed(3)})` : `${pal.beamRgb[ci]}${(sweepAlpha * am).toFixed(3)})`);
              lg.addColorStop(0.78, `${pal.beamRgb[ci]}${(sweepAlpha * am * 0.55).toFixed(3)})`);
              lg.addColorStop(1, 'rgba(0,0,0,0)');
              frontCtx.strokeStyle = lg;
              frontCtx.lineWidth = lw;
              frontCtx.beginPath();
              frontCtx.moveTo(cradleX - sweepHalfW, sweepY + dy);
              frontCtx.lineTo(cradleX + sweepHalfW, sweepY + dy);
              frontCtx.stroke();
            }
          }

          // 前景空气微尘与浅景深微光斑（真实漂浮在播放画面正前方光束里的尘埃）
          for (const dm of p.dust) {
            dm.x += dm.vx * (dt * 60) + Math.sin(timeSec * 1.1 + dm.phase) * 0.14;
            dm.y += dm.vy * (dt * 60);
            const dx = dm.x - cradleX;
            const dy = dm.y - CRADLE_Y;
            if (dy <= 6) continue;
            const angFromAxis = Math.abs(Math.atan2(dx, dy));
            // 尘埃只在前景光锥内被照亮，越靠近中轴越晶莹
            const inCone = smoothstep(1 - angFromAxis / Math.max(0.2, frontHalfAng * 1.05));
            const distFade = smoothstep(1 - dy / (vh * 0.88));
            const twinkle = 0.52 + 0.48 * Math.sin(timeSec * dm.speed + dm.phase);
            const alpha = inCone * distFade * twinkle * openEnv * (dm.bokeh ? 0.34 : 0.78);
            if (alpha < 0.015) continue;

            const c = pal.beamRgb[dm.colorIdx % 3];
            if (dm.bokeh) {
              const bg = frontCtx.createRadialGradient(dm.x, dm.y, 0, dm.x, dm.y, dm.r * 3.2);
              bg.addColorStop(0, `${c}${alpha.toFixed(3)})`);
              bg.addColorStop(0.45, `${c}${(alpha * 0.36).toFixed(3)})`);
              bg.addColorStop(1, 'rgba(0,0,0,0)');
              frontCtx.fillStyle = bg;
              frontCtx.beginPath();
              frontCtx.arc(dm.x, dm.y, dm.r * 3.2, 0, Math.PI * 2);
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

        // 3B. 拖拽期间：前景光束 + 弹性贝塞尔牵引弦 + 流光光珠 + 锁定引导弧
        if (p.beamAlpha > 0.01 && distFromCradle > 8) {
          const dx = p.x - cradleX;
          const dy = p.y - CRADLE_Y;
          const len = Math.hypot(dx, dy);
          const ux = dx / Math.max(1, len);
          const uy = dy / Math.max(1, len);
          const px = -uy;
          const py = ux;
          const coneLen = Math.min(vh * 0.85, len + 180);
          const spread = 56 + len * 0.28;
          const endX = cradleX + ux * coneLen;
          const endY = CRADLE_Y + uy * coneLen;

          const coneGrad = frontCtx.createLinearGradient(cradleX, CRADLE_Y, endX, endY);
          const a0 = (pal.isLight ? 0.18 : 0.22) * p.beamAlpha;
          const a1 = (pal.isLight ? 0.08 : 0.11) * p.beamAlpha;
          coneGrad.addColorStop(0, `${pal.beamRgb[0]}${a0.toFixed(3)})`);
          coneGrad.addColorStop(0.45, `${pal.beamRgb[1]}${a1.toFixed(3)})`);
          coneGrad.addColorStop(1, 'transparent');

          frontCtx.save();
          frontCtx.fillStyle = coneGrad;
          frontCtx.beginPath();
          frontCtx.moveTo(cradleX - px * 8, CRADLE_Y - py * 8);
          frontCtx.lineTo(cradleX + px * 8, CRADLE_Y + py * 8);
          frontCtx.lineTo(endX + px * spread, endY + py * spread);
          frontCtx.lineTo(endX - px * spread, endY - py * spread);
          frontCtx.closePath();
          frontCtx.fill();

          const ctrlX = (cradleX + p.x) * 0.5 - clamp(p.vx * 0.045, -70, 70);
          const ctrlY = (CRADLE_Y + p.y) * 0.5 - clamp(p.vy * 0.03, -45, 45);
          const tetherGrad = frontCtx.createLinearGradient(cradleX, CRADLE_Y, p.x, p.y);
          tetherGrad.addColorStop(0, `${pal.beamRgb[0]}${(0.15 * p.beamAlpha).toFixed(3)})`);
          tetherGrad.addColorStop(0.55, `${pal.beamRgb[1]}${(0.75 * p.beamAlpha).toFixed(3)})`);
          tetherGrad.addColorStop(1, pal.primary);

          frontCtx.lineCap = 'round';
          frontCtx.strokeStyle = `${pal.beamRgb[0]}${(0.26 * p.beamAlpha).toFixed(3)})`;
          frontCtx.lineWidth = p.armed ? 10 : 7;
          frontCtx.beginPath();
          frontCtx.moveTo(cradleX, CRADLE_Y);
          frontCtx.quadraticCurveTo(ctrlX, ctrlY, p.x, p.y);
          frontCtx.stroke();

          frontCtx.strokeStyle = tetherGrad;
          frontCtx.lineWidth = p.armed ? 2.6 : 1.8;
          frontCtx.beginPath();
          frontCtx.moveTo(cradleX, CRADLE_Y);
          frontCtx.quadraticCurveTo(ctrlX, ctrlY, p.x, p.y);
          frontCtx.stroke();

          const phase = (now * 0.0018) % 1;
          for (let b = 0; b < 3; b++) {
            const t = (phase + b / 3) % 1;
            const inv = 1 - t;
            const bx = inv * inv * cradleX + 2 * inv * t * ctrlX + t * t * p.x;
            const by = inv * inv * CRADLE_Y + 2 * inv * t * ctrlY + t * t * p.y;
            const beadR = (p.armed ? 4.2 : 3) * Math.sin(t * Math.PI);
            if (beadR > 0.4) {
              frontCtx.fillStyle = pal.isLight ? pal.primary : '#ffffff';
              frontCtx.globalAlpha = 0.85 * p.beamAlpha * Math.sin(t * Math.PI);
              frontCtx.beginPath();
              frontCtx.arc(bx, by, beadR, 0, Math.PI * 2);
              frontCtx.fill();
            }
          }

          if (p.armed) {
            const locked = curPortals.find((pt) => pt.id === p.armed);
            if (locked) {
              const lx = locked.nx * vw;
              const ly = locked.ny * vh;
              frontCtx.globalAlpha = 0.65 * p.beamAlpha;
              frontCtx.strokeStyle = pal.primary;
              frontCtx.lineWidth = 1.5;
              frontCtx.setLineDash([4, 5]);
              frontCtx.beginPath();
              frontCtx.moveTo(p.x, p.y);
              frontCtx.lineTo(lx, ly);
              frontCtx.stroke();
              frontCtx.setLineDash([]);
            }
          }
          frontCtx.restore();
        }

        // 3C. 扩散光学涟漪
        for (let i = p.ripples.length - 1; i >= 0; i--) {
          const rp = p.ripples[i];
          rp.r += (rp.maxR - rp.r) * Math.min(1, dt * 8.5);
          rp.life -= dt * 2.1;
          if (rp.life <= 0) {
            p.ripples.splice(i, 1);
            continue;
          }
          frontCtx.save();
          frontCtx.globalAlpha = rp.life * 0.68;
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
          pt.vx *= 0.955;
          pt.vy *= 0.955;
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
          } else if (pt.kind === 'shard') {
            frontCtx.save();
            frontCtx.translate(pt.x, pt.y);
            frontCtx.rotate(pt.rot);
            frontCtx.globalAlpha = pt.life * 0.85;
            frontCtx.fillStyle = pt.color;
            frontCtx.fillRect(-pt.r, -pt.r * 0.35, pt.r * 2, pt.r * 0.7);
            frontCtx.restore();
          } else {
            frontCtx.save();
            frontCtx.globalAlpha = pt.life * 0.8;
            frontCtx.fillStyle = pt.color;
            frontCtx.beginPath();
            frontCtx.arc(pt.x, pt.y, pt.r * pt.life, 0, Math.PI * 2);
            frontCtx.fill();
            frontCtx.restore();
          }
        }

        frontCtx.restore();
      }

      // 收敛判定：全部动画结束 → 彻底停止 rAF，静止观影 0 CPU/GPU
      const settled =
        !p.dragging &&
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
        p.x = cradleX;
        p.y = CRADLE_Y;
        p.vx = 0;
        p.vy = 0;
        p.scale = 1;
        p.vScale = 0;
        p.rot = 0;
        if (orbRef.current) orbRef.current.style.transform = '';
        applyStageCoupling(0, 0, 0);
        for (const c of [backCanvasRef.current, frontCanvasRef.current]) {
          if (c) c.getContext('2d')?.clearRect(0, 0, c.width, c.height);
        }
        return;
      }

      p.rafId = requestAnimationFrame(step);
    };

    p.rafId = requestAnimationFrame(step);
  }, [applyStageCoupling]);

  // 接收跨页开播衔接：初始化底层体积雾 + 前景空气微尘，点燃双画布立体夹心光幕
  const openingPlayedRef = useRef(false);
  useEffect(() => {
    if (!entering || openingPlayedRef.current || effectiveFullscreen) return;
    openingPlayedRef.current = true;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    const cradleX = vw * 0.5;
    const p = physRef.current;
    p.x = cradleX;
    p.y = CRADLE_Y;
    p.tx = cradleX;
    p.ty = CRADLE_Y;
    p.scale = 1.12;
    p.tScale = 1;
    p.vScale = 0;
    p.openingActive = true;
    p.openingStart = performance.now();

    // 底层流动体积光雾（18 团）
    p.mist = Array.from({ length: 18 }, (_, i) => ({
      angleNorm: -0.92 + (i / 17) * 1.84 + (Math.random() - 0.5) * 0.14,
      dist: 0.08 + Math.random() * 0.78,
      speed: 0.0022 + Math.random() * 0.0026,
      rx: 90 + Math.random() * 140,
      ry: 42 + Math.random() * 68,
      swayPhase: Math.random() * Math.PI * 2,
      colorIdx: i % 3,
    }));

    // 前景漂浮尘埃与微光斑（38 颗，真实落在播放画面上方）
    p.dust = Array.from({ length: 38 }, (_, i) => {
      const ang = (Math.random() - 0.5) * 1.35;
      const dist = 42 + Math.random() * (vh * 0.72);
      const bokeh = i % 5 === 0;
      return {
        x: cradleX + Math.sin(ang) * dist,
        y: CRADLE_Y + Math.cos(ang) * dist,
        vx: Math.sin(ang) * (0.18 + Math.random() * 0.35),
        vy: 0.22 + Math.random() * 0.55,
        r: bokeh ? 3.2 + Math.random() * 5.2 : 0.9 + Math.random() * 1.8,
        phase: Math.random() * Math.PI * 2,
        speed: 2.2 + Math.random() * 3.4,
        colorIdx: i % 3,
        bokeh,
      };
    });

    spawnRipple(cradleX, CRADLE_Y, 130, 1.8);
    ensureLoop();
  }, [entering, effectiveFullscreen, ensureLoop, spawnRipple]);

  // 当同页组件内发生查询串/投影态切换（如 router.back() 从 /?s=xxx 退回 /?proj=hot 或 /?s=B 退回 /?s=A）时，
  // 本组件不会卸载，自动解除 committing 状态并让 Q 弹性归位到顶栏卡槽
  useEffect(() => {
    const p = physRef.current;
    if (!p.committing) return;
    const curVw = window.innerWidth || 1280;
    p.committing = null;
    p.armed = null;
    p.tx = curVw * 0.5;
    p.ty = CRADLE_Y;
    p.tScale = 1;
    setCommitting(null);
    setArmedPortal(null);
    getCoupledElement()?.classList.remove('qtv-watch-committing');
    ensureLoop();
  }, [pathname, activeProjMode, routeKey, ensureLoop, getCoupledElement]);

  const executePortal = useCallback(
    (portalId: PortalId): boolean => {
      if (onPortalAction?.(portalId) === true) return true;
      if (portalId === 'back') {
        if (window.history.length > 1) router.back();
        else router.push('/');
      } else if (portalId === 'home') {
        router.push('/');
      } else if (portalId === 'hot') {
        router.push(isOnHot ? '/?proj=history' : '/?proj=hot');
      } else if (portalId === 'bottom') {
        router.push(isOnSettings ? '/sources' : '/settings');
      }
      return false;
    },
    [router, isOnSettings, isOnHot, onPortalAction]
  );

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || committing) return;
    e.stopPropagation();
    const vw = window.innerWidth || 1280;
    const cradleX = vw * 0.5;
    const p = physRef.current;
    p.startX = e.clientX;
    p.startY = e.clientY;
    p.moved = false;
    p.x = cradleX;
    p.y = CRADLE_Y;
    p.tx = cradleX;
    p.ty = CRADLE_Y;
    p.vx = 0;
    p.vy = 0;
    p.tScale = 1.06;
    p.dragging = false;
    p.armed = null;
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const p = physRef.current;
    if (!e.currentTarget.hasPointerCapture(e.pointerId) || committing) return;

    const dx = e.clientX - p.startX;
    const dy = e.clientY - p.startY;
    if (!p.moved) {
      if (Math.hypot(dx, dy) < TAP_SLOP_PX) return;
      p.moved = true;
      p.dragging = true;
      setDrawerOpen(false);
      setDragging(true);
      const vw = window.innerWidth || 1280;
      spawnBurst(vw * 0.5, CRADLE_Y, 14, 0.68);
      spawnRipple(vw * 0.5, CRADLE_Y, 88, 1.8);
      ensureLoop();
    }

    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    const rawX = clamp(e.clientX, 36, vw - 36);
    const rawY = clamp(e.clientY, 20, vh - 36);

    let best: PortalDef | null = null;
    let bestDist = Infinity;
    for (const portal of portalsRef.current) {
      const px = portal.nx * vw;
      const py = portal.ny * vh;
      const d = Math.hypot(rawX - px, rawY - py);
      if (d < portal.lockRadius && d < bestDist) {
        best = portal;
        bestDist = d;
      }
    }

    if (best) {
      const px = best.nx * vw;
      const py = best.ny * vh;
      p.tx = px * 0.72 + rawX * 0.28;
      p.ty = py * 0.72 + rawY * 0.28;
      p.tScale = 1.16;
      if (p.armed !== best.id) {
        p.armed = best.id;
        setArmedPortal(best.id);
        spawnRipple(px, py, 126, 2.2);
        spawnBurst(px, py, 12, 0.6);
      }
    } else {
      p.tx = rawX;
      p.ty = rawY;
      p.tScale = 1.05;
      if (p.armed !== null) {
        p.armed = null;
        setArmedPortal(null);
      }
    }
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const p = physRef.current;
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    e.currentTarget.releasePointerCapture(e.pointerId);

    if (!p.moved) {
      p.tScale = 1;
      setDrawerOpen((v) => !v);
      return;
    }

    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    p.dragging = false;
    setDragging(false);

    if (p.armed) {
      const targetId = p.armed;
      const portal = portalsRef.current.find((pt) => pt.id === targetId)!;
      const px = portal.nx * vw;
      const py = portal.ny * vh;
      p.committing = targetId;
      p.commitStart = performance.now();
      p.tx = px;
      p.ty = py;
      p.tScale = 1.28;
      setCommitting(targetId);
      getCoupledElement()?.classList.add('qtv-watch-committing');
      spawnRipple(px, py, Math.max(vw, vh) * 0.4, 2.8);
      spawnBurst(px, py, 34, 1.2);
      ensureLoop();

      navTimerRef.current = window.setTimeout(() => {
        navTimerRef.current = null;
        const handledLocally = executePortal(targetId);
        if (handledLocally) {
          // 宿主页面就地切换（例如从选集详情退回选片展台、或热推切历史）：立即复位弹簧并解除退场样式
          const curVw = window.innerWidth || 1280;
          p.committing = null;
          p.armed = null;
          p.tx = curVw * 0.5;
          p.ty = CRADLE_Y;
          p.tScale = 1;
          setCommitting(null);
          setArmedPortal(null);
          getCoupledElement()?.classList.remove('qtv-watch-committing');
          ensureLoop();
        }
      }, 260);
      return;
    }

    p.tx = vw * 0.5;
    p.ty = CRADLE_Y;
    p.tScale = 1;
    setArmedPortal(null);
    spawnRipple(vw * 0.5, CRADLE_Y, 64, 1.5);
    ensureLoop();
  };

  const navItems: { label: string; icon: IconName; href: string; active: boolean }[] = [
    { label: '探索首页', icon: 'compass', href: '/', active: false },
    { label: '热门推荐', icon: 'sparkles', href: '/?proj=hot', active: activeProjMode === 'hot' },
    { label: '电视直播', icon: 'tv', href: '/live', active: pathname.startsWith('/live') },
    { label: '观看历史', icon: 'clock', href: '/history', active: pathname === '/history' || activeProjMode === 'history' },
    { label: '离线缓存', icon: 'download', href: '/cache', active: pathname === '/cache' },
    { label: '片源管理', icon: 'link', href: '/sources', active: pathname === '/sources' },
    { label: '主题与设置', icon: 'sliders', href: '/settings', active: pathname === '/settings' || pathname === '/about' },
  ];

  if (effectiveFullscreen) return null;

  const isAwake = hovered || dragging || drawerOpen || Boolean(committing) || entering;
  const isPausedWarm = mode === 'watch' ? !isPlaying && !isAwake : !isAwake;
  const isDragElevated = dragging || Boolean(committing);

  return (
    <>
      {/* =====================================================================
       * LAYER 1 (z-[1] 页面最下层)：底层环境体积光 + 60fps 深空光柱/雾团画布
       * 位于 .desktop-watch-shell / .qtv-page-stage (z-[10]) 下方，照亮暗场底背
       * ===================================================================== */}
      {!hideAmbientLayers && (
        <div
          aria-hidden="true"
          className={cn(
            'qtv-proj-ambient-back fixed inset-0 z-[1] pointer-events-none',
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

      {/* =====================================================================
       * LAYER 3 (z-[25] / z-[30] 页面最上层)：前景斜掠柔光 + 60fps 前景光学画布
       * 物理地落在播放页面上方，与 Layer 1 前后夹住播放页，塑造电影放映室纵深感
       * ===================================================================== */}
      {!hideAmbientLayers && (
        <div
          aria-hidden="true"
          className={cn(
            'qtv-proj-ambient-front fixed inset-0 z-[25] pointer-events-none',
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
          isDragElevated ? 'z-[56]' : 'z-[30]',
          visualTheme === 'gemini' ? 'mix-blend-normal' : 'mix-blend-screen'
        )}
      />

      {/* LAYER 4 (z-[55])：拖拽时的暗场全息空间帷幕 + 四向磁吸罗盘靶环 */}
      <div
        aria-hidden={!dragging && !committing}
        className={cn(
          'fixed inset-0 z-[55] pointer-events-none transition-opacity duration-300',
          dragging || committing ? 'opacity-100' : 'opacity-0'
        )}
      >
        <div
          className={cn(
            'absolute inset-0 transition-all duration-300',
            visualTheme === 'gemini'
              ? 'bg-[radial-gradient(ellipse_75%_55%_at_50%_0%,rgb(66_133_244_/_0.14),rgb(240_245_255_/_0.78)_68%)]'
              : 'bg-[radial-gradient(ellipse_75%_55%_at_50%_0%,rgb(var(--c-accent)_/_0.18),rgb(4_6_12_/_0.78)_68%)]'
          )}
        />

        {portals.map((portal) => {
          const isArmed = armedPortal === portal.id;
          const isCommitting = committing === portal.id;
          return (
            <div
              key={portal.id}
              ref={(el) => {
                portalRefs.current[portal.id] = el;
              }}
              style={{
                left: `${portal.nx * 100}%`,
                top: `${portal.ny * 100}%`,
                transitionDelay: dragging ? `${portal.staggerMs}ms` : '0ms',
              }}
              className={cn(
                'qtv-proj-portal',
                (dragging || committing) && 'is-open',
                isArmed && 'is-armed',
                isCommitting && 'is-committing',
                committing && !isCommitting && 'is-dismissed'
              )}
            >
              <span className="qtv-proj-ring-outer" />
              <span className="qtv-proj-ring-inner" />
              <div className="qtv-proj-core">
                <Icon name={portal.icon} className="w-5 h-5" />
              </div>
              <div className="qtv-proj-label">
                <span className="qtv-proj-title">
                  {isArmed ? `松手 · ${portal.label}` : portal.label}
                </span>
                <span className="qtv-proj-sub">{portal.sublabel}</span>
              </div>
            </div>
          );
        })}
      </div>

      {/* LAYER 5 (z-[60])：顶部中央放映机实体卡槽 */}
      <div
        className="desktop-no-drag fixed top-0 left-1/2 -translate-x-1/2 z-[60] h-[52px] flex items-center justify-center pointer-events-none select-none"
      >
        <span
          aria-hidden="true"
          className={cn(
            'qtv-proj-cradle-glow',
            dimmed && 'is-dimmed',
            isAwake && 'is-awake'
          )}
        />

        <div
          ref={orbRef}
          role="button"
          tabIndex={0}
          aria-label="QTV 放映机：轻点打开导航，下拉返回或切换页面"
          aria-expanded={drawerOpen}
          onMouseEnter={() => setHovered(true)}
          onMouseLeave={() => setHovered(false)}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setDrawerOpen((v) => !v);
            }
          }}
          className={cn(
            'qtv-watch-projector pointer-events-auto relative flex items-center justify-center w-11 h-11 rounded-full cursor-grab active:cursor-grabbing focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60',
            dragging && 'is-dragging',
            armedPortal && 'is-locked'
          )}
        >
          <div
            className={cn(
              'qtv-watch-projector-visual relative flex items-center justify-center w-full h-full rounded-full',
              dimmed && 'is-dimmed',
              isPausedWarm && 'is-paused-warm',
              isAwake && 'is-awake',
              dragging && 'is-dragging',
              armedPortal && 'is-locked'
            )}
          >
            <span aria-hidden="true" className="qtv-watch-projector-halo" />
            <QEmblem theme={visualTheme} size={36} uid={mode === 'watch' ? 'watch-proj' : 'page-proj'} className="relative z-10" />
          </div>
        </div>

        {/* 悬停轻提示 */}
        <div
          aria-hidden="true"
          className={cn(
            'qtv-proj-whisper pointer-events-none absolute top-[48px] left-1/2 whitespace-nowrap',
            hovered && !dragging && !drawerOpen && !committing ? 'is-visible' : ''
          )}
        >
          <span>轻点抽屉</span>
          <i />
          <span>左拉返回 · 下拉首页 · 右拉{isOnHot ? '历史' : '推荐'} · 拖底{isOnSettings ? '片源' : '设置'}</span>
        </div>
      </div>

      {/* 轻点放映机呼出的顶部居中全息导航抽屉 */}
      {drawerOpen && (
        <>
          <div
            className="fixed inset-0 z-[54]"
            onClick={() => setDrawerOpen(false)}
            aria-hidden="true"
          />
          <nav
            aria-label="放映机全息导航"
            className="qtv-drawer-panel qtv-proj-drawer-in fixed top-[56px] left-1/2 z-[59] w-60 p-2 space-y-1"
          >
            <div className="px-3 py-1.5 flex items-center justify-between text-[10px] font-medium text-faint border-b border-line/50 mb-1">
              <span>放映机快捷导航</span>
              <span className="text-accent/80">也可直接下拉 Q</span>
            </div>
            {navItems.map((item) => (
              <Link
                key={item.href}
                href={item.href}
                onClick={(e) => {
                  setDrawerOpen(false);
                  if (onNavSelect?.(item.href) === true) {
                    e.preventDefault();
                  }
                }}
                className={cn('qtv-drawer-item', item.active && 'active')}
              >
                <span className="flex items-center gap-2.5">
                  <Icon name={item.icon} className="w-4 h-4" />
                  {item.label}
                </span>
                {item.href === '/sources' && (
                  <span className="text-[10px] font-mono text-faint num">{selectedKeys.length}</span>
                )}
                {item.href === '/live' && liveSelectedUrls.length > 0 && (
                  <span className="text-[10px] font-mono text-faint num">{liveSelectedUrls.length}</span>
                )}
              </Link>
            ))}
            <div className="pt-1 mt-1 border-t border-line/60 px-3 py-1.5 flex items-center justify-between text-[10px] font-mono text-faint">
              <span>QTV v{version ?? '2.0.0'}</span>
              <span>HapyRain</span>
            </div>
          </nav>
        </>
      )}
    </>
  );
}
