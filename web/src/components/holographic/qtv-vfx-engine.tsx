'use client';

import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import type { VisualTheme } from '@/components/theme';

/**
 * QTV v2.0.0 60fps 双层光学体积光与粒子引擎（Windows 向下投影 / 移动端向上投影共用）
 * - 背景层（z-index: 4，位于电影海报下方）：156° 广角柔和体积光幕、慢速电影体积光雾、
 *   以及首页待机 2.5s 后才启动的四套主题专属环境点缀（光刻流星 / 精密 5 层熔岩地缝 / 星晖白昼星轨光泡）。
 * - 前景层（z-index: 24，位于电影海报上方）：漂浮星芒微粒、春风拂面流光丝带、聚能旋涡、
 *   以及液态曜石 2.5D 侧身蝴蝶（可停落 Q 标触发微亮）。
 */

export interface VfxEngineHandle {
  spawnStarBurst: (x: number, y: number, count?: number, speed?: number) => void;
  spawnSpringBreeze: (x: number, y: number, w?: number, h?: number) => void;
  spawnEnergyCharge: (x: number, y: number) => void;
  spawnScanWave: () => void;
  setBeamTarget: (alpha: number) => void;
  setBeamOrigin: (normX: number, pixelY: number) => void;
  scheduleAmbient: (delayMs: number) => void;
  setAstrolabe: (active: boolean, litNodes?: number, charge?: number) => void;
  fireChromaticWave: () => void;
}

interface Props {
  theme: VisualTheme;
  upward?: boolean;
  projected: boolean;
  qAnchorNormX?: number;
  qAnchorNormY?: number;
  onButterflyPerch?: (perched: boolean) => void;
  onMagmaPulse?: () => void;
}

const PALETTES: Record<VisualTheme, { stars: string[]; beam: [string, string, string]; flare: string }> = {
  gemini: {
    stars: ['#4285f4', '#8e75ff', '#ec4899', '#f59e0b', '#10b981', '#38bdf8'],
    beam: ['rgba(66,133,244,', 'rgba(142,117,255,', 'rgba(236,72,153,'],
    flare: '#4285f4',
  },
  optical: {
    stars: ['#ffd27d', '#fff6e5', '#ff9f43', '#93c5fd', '#fda4af', '#fde68a'],
    beam: ['rgba(242,179,94,', 'rgba(255,232,190,', 'rgba(147,197,253,'],
    flare: '#ffd27d',
  },
  liquid: {
    stars: ['#38bdf8', '#a78bfa', '#f472b6', '#34d399', '#e0f2fe', '#c084fc'],
    beam: ['rgba(56,189,248,', 'rgba(168,85,247,', 'rgba(244,114,182,'],
    flare: '#7dd3fc',
  },
  precision: {
    stars: ['#ff5a1f', '#fbbf24', '#f8fafc', '#60a5fa', '#fb923c', '#e2e8f0'],
    beam: ['rgba(255,90,31,', 'rgba(251,191,36,', 'rgba(226,232,240,'],
    flare: '#ff5a1f',
  },
};

const rand = (a: number, b: number) => a + Math.random() * (b - a);

function sizeCanvas(canvas: HTMLCanvasElement | null) {
  if (!canvas) return null;
  // 每帧调用 getBoundingClientRect() 会触发同步布局（两张画布 × 60fps = 120 次/秒），
  // 尺寸只在 resize 时变，缓存上一次的 CSS 尺寸避免布局抖动。
  const cached = canvasSizeCache.get(canvas);
  let cssW: number;
  let cssH: number;
  if (cached) {
    cssW = cached.w;
    cssH = cached.h;
  } else {
    const rect = canvas.getBoundingClientRect();
    cssW = rect.width;
    cssH = rect.height;
    // 尺寸为 0 时绝不写缓存：首帧 rAF 往往早于布局完成，一旦把 {0,0} 缓存下来，
    // 要等到下一次 window.resize 才会恢复，期间画布一直是一块空白。
    if (cssW && cssH) canvasSizeCache.set(canvas, { w: cssW, h: cssH });
  }
  if (!cssW || !cssH) return null;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.round(cssW * dpr);
  const h = Math.round(cssH * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w: cssW, h: cssH };
}

/** 画布 CSS 尺寸缓存：resize / 尺寸变化时清空 */
const canvasSizeCache = new WeakMap<HTMLCanvasElement, { w: number; h: number }>();

function invalidateCanvasSize(canvas: HTMLCanvasElement | null) {
  if (canvas) canvasSizeCache.delete(canvas);
}

function drawStar(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  points: number,
  rot: number,
  color: string,
  alpha: number,
  isLight: boolean
) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rot);
  ctx.globalAlpha = alpha;
  const g = ctx.createRadialGradient(0, 0, 0, 0, 0, r * 2.5);
  g.addColorStop(0, color);
  g.addColorStop(0.42, `${color}55`);
  g.addColorStop(1, 'transparent');
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(0, 0, r * 2.5, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = isLight ? color : '#ffffff';
  ctx.beginPath();
  for (let i = 0; i < points * 2; i++) {
    const rad = i % 2 === 0 ? r : r * 0.24;
    const ang = (i * Math.PI) / points;
    if (i === 0) ctx.moveTo(Math.cos(ang) * rad, Math.sin(ang) * rad);
    else ctx.lineTo(Math.cos(ang) * rad, Math.sin(ang) * rad);
  }
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

export const QtvVfxCanvas = forwardRef<VfxEngineHandle, Props>(function QtvVfxCanvas(
  { theme, upward = false, projected, qAnchorNormX = 0.5, qAnchorNormY = 0.4, onButterflyPerch, onMagmaPulse },
  ref
) {
  const bgRef = useRef<HTMLCanvasElement>(null);
  const fgRef = useRef<HTMLCanvasElement>(null);
  const propsRef = useRef({ theme, upward, projected, qAnchorNormX, qAnchorNormY, onButterflyPerch, onMagmaPulse });
  propsRef.current = { theme, upward, projected, qAnchorNormX, qAnchorNormY, onButterflyPerch, onMagmaPulse };

  const stateRef = useRef({
    t: 0,
    beamAlpha: 0,
    beamTarget: 0,
    beamSpread: 0,
    beamOriginX: 0.5,
    beamOriginY: 0,
    ambientFade: 0,
    ambientArmed: false,
    ambientTimer: null as ReturnType<typeof setTimeout> | null,
    perched: false,
    particles: [] as Array<{
      kind: 'star' | 'orb' | 'shard';
      x: number; y: number; vx: number; vy: number;
      r: number; points: number; rot: number; vrot: number;
      color: string; life: number; decay: number; drag: number;
      breeze: boolean; phase: number; trail: Array<{ x: number; y: number }>;
    }>,
    ribbons: [] as Array<{
      x: number; y: number; vx: number; vy: number;
      phase: number; freq: number; amp: number; width: number;
      color: string; life: number; decay: number; pts: Array<{ x: number; y: number }>;
    }>,
    scanWaves: [] as Array<{ progress: number; speed: number; direction: number; color: string }>,
    dust: [] as Array<{ nx: number; ny: number; vx: number; vy: number; r: number; phase: number; colorIdx: number }>,
    mist: [] as Array<{ angleNorm: number; dist: number; speed: number; radiusX: number; radiusY: number; swayPhase: number; colorIdx: number }>,
    meteors: [] as Array<{ x: number; y: number; angle: number; speed: number; curve: number; r: number; color: string; life: number; decay: number; pts: Array<{ x: number; y: number }> }>,
    nextMeteorAt: 40,
    butterfly: { x: 240, y: 200, vx: 1.1, vy: -0.3, angle: 0, facing: 1, wingPhase: 0, state: 'flying' as 'flying' | 'resting' | 'resting_on_q', timer: 180, targetX: 400, targetY: 220, restOnQ: false },
    magmaVeins: [] as Array<{ originX: number; originY: number; x: number; y: number; dx: number; dy: number; stepProgress: number; speed: number; stepsLeft: number; life: number; decay: number; phase: number; pts: Array<{ x: number; y: number }> }>,
    nextMagmaAt: 50,
    geminiOrbs: [] as Array<{ nx: number; ny: number; vx: number; vy: number; r: number; kind: 'sparkle' | 'bubble'; phase: number; color: string }>,
    astroAlpha: 0,
    astroTarget: 0,
    astroScale: 1,
    astroLit: 0,
    astroCharge: 0,
    astroNodes: Array.from({ length: 12 }, (_, i) => ({
      baseAng: (i / 12) * Math.PI * 2,
      rMul: i % 2 === 0 ? 1.0 : 0.78,
      zTilt: ((i % 3) - 1) * 0.14,
      bend: (i % 2 === 0 ? 1 : -1) * (42 + (i * 17) % 44),
      photons: [(i * 0.19) % 1, (i * 0.19 + 0.5) % 1],
    })),
    astroRipples: [] as Array<{ r: number; speed: number; life: number; ci: number }>,
    chromaticWaves: [] as Array<{ progress: number; speed: number; dir: number }>, 
  });

  useImperativeHandle(ref, () => ({
    spawnStarBurst(x, y, count = 32, speed = 1) {
      const st = stateRef.current;
      const colors = PALETTES[propsRef.current.theme].stars;
      for (let i = 0; i < count; i++) {
        const ang = Math.random() * Math.PI * 2;
        const spd = rand(1.2, 5.8) * speed;
        const kind = Math.random() < 0.6 ? 'star' : Math.random() < 0.8 ? 'orb' : 'shard';
        st.particles.push({
          kind, x, y, vx: Math.cos(ang) * spd, vy: Math.sin(ang) * spd,
          r: kind === 'star' ? rand(3.2, 8.6) : rand(2, 5.8),
          points: Math.random() < 0.7 ? 4 : 6, rot: rand(0, Math.PI), vrot: rand(-0.08, 0.08),
          color: colors[Math.floor(Math.random() * colors.length)],
          life: 1, decay: rand(0.013, 0.025), drag: 0.96, breeze: false, phase: 0, trail: [],
        });
      }
    },
    spawnSpringBreeze(x, y, w = 600, h = 400) {
      const st = stateRef.current;
      const colors = PALETTES[propsRef.current.theme].stars;
      for (let i = 0; i < 8; i++) {
        st.ribbons.push({
          x: x + rand(-w * 0.35, w * 0.1), y: y + rand(-h * 0.16, h * 0.2),
          vx: rand(5.2, 9.8), vy: rand(-2.5, 1.3),
          phase: rand(0, Math.PI * 2), freq: rand(0.06, 0.11), amp: rand(1.3, 2.8),
          width: rand(1.4, 3.2), color: colors[Math.floor(Math.random() * colors.length)],
          life: 1, decay: rand(0.013, 0.021), pts: [],
        });
      }
      for (let i = 0; i < 42; i++) {
        st.particles.push({
          kind: Math.random() < 0.65 ? 'star' : 'orb',
          x: x + rand(-w * 0.28, w * 0.18), y: y + rand(-h * 0.2, h * 0.2),
          vx: rand(2.2, 6.8), vy: rand(-2.2, 1.1),
          r: rand(2.6, 7.2), points: 4, rot: rand(0, Math.PI), vrot: rand(-0.06, 0.06),
          color: colors[Math.floor(Math.random() * colors.length)],
          life: 1, decay: rand(0.01, 0.018), drag: 0.985, breeze: true, phase: rand(0, Math.PI * 2), trail: [],
        });
      }
    },
    spawnEnergyCharge(x, y) {
      const st = stateRef.current;
      const colors = PALETTES[propsRef.current.theme].stars;
      for (let i = 0; i < 30; i++) {
        const ang = (i / 30) * Math.PI * 2 + rand(-0.1, 0.1);
        const dist = rand(60, 145);
        st.particles.push({
          kind: Math.random() < 0.72 ? 'star' : 'orb',
          x: x + Math.cos(ang) * dist, y: y + Math.sin(ang) * dist * 0.65,
          vx: -Math.cos(ang) * rand(3.2, 6.2), vy: -Math.sin(ang) * rand(2.2, 4.4),
          r: rand(2.8, 6.8), points: 4, rot: ang, vrot: 0.12,
          color: colors[Math.floor(Math.random() * colors.length)],
          life: 1, decay: rand(0.022, 0.036), drag: 0.96, breeze: false, phase: 0, trail: [],
        });
      }
    },
    spawnScanWave() {
      const st = stateRef.current;
      st.scanWaves.push({
        progress: 0,
        speed: 0.024,
        direction: propsRef.current.upward ? -1 : 1,
        color: PALETTES[propsRef.current.theme].flare,
      });
    },
    setBeamTarget(alpha) {
      stateRef.current.beamTarget = alpha;
      if (alpha === 0) stateRef.current.beamSpread = 0;
    },
    setBeamOrigin(normX, pixelY) {
      stateRef.current.beamOriginX = normX;
      stateRef.current.beamOriginY = pixelY;
    },
    scheduleAmbient(delayMs) {
      const st = stateRef.current;
      if (st.ambientTimer) clearTimeout(st.ambientTimer);
      st.ambientArmed = false;
      st.meteors.length = 0;
      st.magmaVeins.length = 0;
      if (st.perched) {
        st.perched = false;
        propsRef.current.onButterflyPerch?.(false);
      }
      st.ambientTimer = setTimeout(() => {
        st.ambientArmed = true;
        st.nextMeteorAt = st.t + 18;
        st.nextMagmaAt = st.t + 18;
      }, delayMs);
    },
    setAstrolabe(active, litNodes, charge) {
      const st = stateRef.current;
      st.astroTarget = active ? 1 : 0;
      if (active && st.astroAlpha < 0.05) st.astroScale = 0.84;
      if (typeof litNodes === 'number') {
        if (litNodes > st.astroLit) {
          st.astroRipples.push({ r: 22, speed: 3.2, life: 1, ci: litNodes % 6 });
        }
        st.astroLit = litNodes;
      }
      if (typeof charge === 'number') st.astroCharge = charge;
    },
    fireChromaticWave() {
      const st = stateRef.current;
      st.chromaticWaves.push({
        progress: 0,
        speed: 0.015,
        dir: propsRef.current.upward ? -1 : 1,
      });
    },
  }));

  useEffect(() => {
    // 始终运行 QTV 全息光学粒子引擎，避免 Windows 省电/系统动效开关静默清空特效

    const st = stateRef.current;
    // Seed ambient dust & slow mist once
    if (st.dust.length < 40) {
      for (let i = st.dust.length; i < 40; i++) {
        st.dust.push({ nx: rand(0.04, 0.96), ny: rand(0.04, 0.96), vx: rand(-0.0002, 0.0002), vy: rand(-0.00042, -0.00012), r: rand(1.3, 3.5), phase: rand(0, Math.PI * 2), colorIdx: i % 6 });
      }
    }
    if (st.mist.length < 24) {
      for (let i = st.mist.length; i < 24; i++) {
        st.mist.push({ angleNorm: rand(-0.92, 0.92), dist: rand(0.06, 0.98), speed: rand(0.00075, 0.0015), radiusX: rand(95, 190), radiusY: rand(42, 82), swayPhase: rand(0, Math.PI * 2), colorIdx: i % 3 });
      }
    }

    let rafId = 0;
    const tick = () => {
      st.t += 1;
      const { theme: curTheme, upward: isUp, projected: isProj, qAnchorNormX: qnx, qAnchorNormY: qny } = propsRef.current;
      const isLight = curTheme === 'gemini';
      const pal = PALETTES[curTheme];
      const alphaRate = isUp ? 0.036 : 0.052;
      const spreadRate = isUp ? 0.028 : 0.042;
      st.beamAlpha += (st.beamTarget - st.beamAlpha) * alphaRate;
      st.beamSpread += ((st.beamTarget > 0.2 ? 1 : 0) - st.beamSpread) * spreadRate;
      st.astroAlpha += (st.astroTarget - st.astroAlpha) * 0.055;
      if (st.astroTarget === 0 && st.astroAlpha > 0.01) st.astroScale += (1.36 - st.astroScale) * 0.04;
      else st.astroScale += (1.0 - st.astroScale) * 0.06;

      const ambientActive = st.ambientArmed && !isProj;
      st.ambientFade += ((ambientActive ? 1 : 0) - st.ambientFade) * 0.08;
      if (!ambientActive && st.perched) {
        st.perched = false;
        propsRef.current.onButterflyPerch?.(false);
      }

      const bg = sizeCanvas(bgRef.current);
      const fg = sizeCanvas(fgRef.current);

      if (bg) {
        const { ctx, w, h } = bg;
        ctx.clearRect(0, 0, w, h);
        const ox = w * st.beamOriginX;
        const oy = isUp ? (st.beamOriginY || h - 58) : st.beamOriginY;
        const qx = isProj ? ox : w * qnx;
        const qy = isProj ? oy : h * qny;

        // 1. Zen-Home-only ambient background souls (1.5s post-boot)
        if (st.ambientFade > 0.02) {
          ctx.save();
          ctx.globalAlpha = st.ambientFade;
          ctx.globalCompositeOperation = isLight ? 'source-over' : 'lighter';

          if (curTheme === 'gemini') {
            if (st.geminiOrbs.length < 18) {
              for (let i = st.geminiOrbs.length; i < 18; i++) {
                st.geminiOrbs.push({ nx: rand(0.08, 0.92), ny: rand(0.1, 0.9), vx: rand(-0.00026, 0.00026), vy: rand(-0.0004, -0.00012), r: rand(4.5, 13), kind: i % 3 === 0 ? 'sparkle' : 'bubble', phase: rand(0, Math.PI * 2), color: pal.stars[i % pal.stars.length] });
              }
            }
            const pts = st.geminiOrbs.map((o) => {
              o.nx += o.vx + Math.sin(st.t * 0.01 + o.phase) * 0.0002;
              o.ny += o.vy;
              if (o.ny < 0.04) { o.ny = 0.96; o.nx = rand(0.08, 0.92); }
              else if (o.ny > 0.98) o.ny = 0.04;
              if (o.nx < 0.04) o.nx = 0.96; else if (o.nx > 0.96) o.nx = 0.04;
              return { x: o.nx * w, y: o.ny * h, o };
            });
            for (let i = 0; i < pts.length; i++) {
              for (let j = i + 1; j < pts.length; j++) {
                const d = Math.hypot(pts[i].x - pts[j].x, pts[i].y - pts[j].y);
                if (d < 135) {
                  const lg = ctx.createLinearGradient(pts[i].x, pts[i].y, pts[j].x, pts[j].y);
                  lg.addColorStop(0, pts[i].o.color);
                  lg.addColorStop(1, pts[j].o.color);
                  ctx.strokeStyle = lg;
                  ctx.globalAlpha = (1 - d / 135) * 0.22 * st.ambientFade;
                  ctx.lineWidth = 0.9;
                  ctx.beginPath();
                  ctx.moveTo(pts[i].x, pts[i].y);
                  ctx.lineTo(pts[j].x, pts[j].y);
                  ctx.stroke();
                }
              }
            }
            for (const { x, y, o } of pts) {
              const br = 0.65 + 0.35 * Math.sin(st.t * 0.024 + o.phase);
              if (o.kind === 'sparkle') {
                const r = o.r * (0.7 + 0.3 * br);
                ctx.save();
                ctx.translate(x, y);
                ctx.rotate(Math.sin(st.t * 0.012 + o.phase) * 0.22);
                ctx.globalAlpha = 0.72 * br * st.ambientFade;
                ctx.fillStyle = o.color;
                ctx.beginPath();
                ctx.moveTo(0, -r); ctx.quadraticCurveTo(0, 0, r, 0);
                ctx.quadraticCurveTo(0, 0, 0, r); ctx.quadraticCurveTo(0, 0, -r, 0);
                ctx.quadraticCurveTo(0, 0, 0, -r); ctx.closePath(); ctx.fill();
                ctx.restore();
              } else {
                const r = o.r * (0.85 + 0.15 * br);
                const bgG = ctx.createRadialGradient(x - r * 0.3, y - r * 0.3, 1, x, y, r);
                bgG.addColorStop(0, 'rgba(255,255,255,0.85)');
                bgG.addColorStop(0.55, `${o.color}26`);
                bgG.addColorStop(0.88, `${o.color}44`);
                bgG.addColorStop(1, 'transparent');
                ctx.globalAlpha = 0.75 * br * st.ambientFade;
                ctx.fillStyle = bgG;
                ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
                ctx.strokeStyle = `${o.color}55`; ctx.lineWidth = 0.75; ctx.stroke();
              }
            }
          } else if (curTheme === 'optical') {
            if (st.t >= st.nextMeteorAt) {
              const fromLeft = Math.random() < 0.72;
              const mx = fromLeft ? rand(w * 0.06, w * 0.62) : rand(w * 0.38, w * 0.94);
              const my = rand(h * 0.05, h * 0.36);
              const ang = fromLeft ? rand(0.26, 0.52) : rand(Math.PI - 0.52, Math.PI - 0.26);
              st.meteors.push({ x: mx, y: my, angle: ang, speed: rand(2.9, 5.2), curve: rand(-0.0022, 0.0022), r: rand(2.2, 3.6), color: pal.stars[Math.floor(Math.random() * pal.stars.length)], life: 1, decay: rand(0.0062, 0.0105), pts: [] });
              st.nextMeteorAt = st.t + Math.floor(rand(240, 450));
            }
            for (let i = st.meteors.length - 1; i >= 0; i--) {
              const m = st.meteors[i];
              m.angle += m.curve; m.x += Math.cos(m.angle) * m.speed; m.y += Math.sin(m.angle) * m.speed; m.life -= m.decay;
              m.pts.push({ x: m.x, y: m.y }); if (m.pts.length > 42) m.pts.shift();
              if (m.pts.length > 2) {
                for (let j = 1; j < m.pts.length; j++) {
                  const ratio = j / m.pts.length;
                  ctx.strokeStyle = m.color; ctx.globalAlpha = Math.max(0, m.life * Math.pow(ratio, 1.7) * 0.82 * st.ambientFade);
                  ctx.lineWidth = m.r * ratio * 1.15; ctx.lineCap = 'round';
                  ctx.beginPath(); ctx.moveTo(m.pts[j - 1].x, m.pts[j - 1].y); ctx.lineTo(m.pts[j].x, m.pts[j].y); ctx.stroke();
                }
                drawStar(ctx, m.x, m.y, m.r * 2.2, 4, m.angle, m.color, Math.max(0, m.life) * st.ambientFade, false);
              }
              if (m.life <= 0 || m.x < -100 || m.x > w + 100 || m.y > h + 100) st.meteors.splice(i, 1);
            }
          } else if (curTheme === 'precision') {
            if (st.t >= st.nextMagmaAt) {
              const gx = Math.round(qx / 40) * 40;
              const gy = Math.round(qy / 40) * 40;
              const dirs: [number, number][] = [[1, 0], [-1, 0], [0, 1], [0, -1]];
              propsRef.current.onMagmaPulse?.();
              for (let i = 0; i < 8; i++) {
                const [dx, dy] = dirs[i % 4];
                st.magmaVeins.push({ originX: gx, originY: gy, x: gx, y: gy, dx, dy, stepProgress: 0, speed: rand(0.55, 0.95), stepsLeft: Math.floor(rand(6, 12)), life: 1, decay: 0.0028, phase: rand(0, Math.PI * 2), pts: [{ x: gx, y: gy }] });
              }
              st.nextMagmaAt = st.t + Math.floor(rand(450, 580));
            }
            const qb = 0.5 + 0.5 * Math.sin(st.t * 0.021);
            const coreG = ctx.createRadialGradient(qx, qy, 4, qx, qy, 92 + qb * 38);
            coreG.addColorStop(0, `rgba(255,220,160,${(0.22 + 0.16 * qb).toFixed(3)})`);
            coreG.addColorStop(0.35, `rgba(255,90,31,${(0.14 + 0.12 * qb).toFixed(3)})`);
            coreG.addColorStop(1, 'transparent');
            ctx.fillStyle = coreG; ctx.beginPath(); ctx.arc(qx, qy, 130, 0, Math.PI * 2); ctx.fill();
            for (let i = st.magmaVeins.length - 1; i >= 0; i--) {
              const v = st.magmaVeins[i];
              if (v.stepsLeft > 0) {
                v.x += v.dx * v.speed; v.y += v.dy * v.speed; v.stepProgress += v.speed;
                if (v.stepProgress >= 40) {
                  v.x = Math.round(v.x / 40) * 40; v.y = Math.round(v.y / 40) * 40;
                  v.pts.push({ x: v.x, y: v.y }); v.stepProgress = 0; v.stepsLeft -= 1;
                  if (Math.random() < 0.45) {
                    if (v.dx !== 0) { v.dx = 0; v.dy = v.y >= qy ? 1 : -1; }
                    else { v.dy = 0; v.dx = v.x >= qx ? 1 : -1; }
                  }
                }
              }
              v.life -= v.decay;
              const pts = [...v.pts, { x: v.x, y: v.y }];
              if (pts.length >= 2) {
                const a = Math.max(0, v.life) * st.ambientFade;
                const trace = () => { ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y); for (let k = 1; k < pts.length; k++) ctx.lineTo(pts[k].x, pts[k].y); };
                ctx.lineCap = 'square'; ctx.lineJoin = 'miter';
                trace(); ctx.strokeStyle = `rgba(190,38,12,${(0.22 * a).toFixed(3)})`; ctx.lineWidth = 11; ctx.stroke();
                trace(); ctx.strokeStyle = `rgba(255,82,26,${(0.38 * a).toFixed(3)})`; ctx.lineWidth = 5.2; ctx.stroke();
                trace(); ctx.strokeStyle = `rgba(255,246,224,${(0.55 * a).toFixed(3)})`; ctx.lineWidth = 1; ctx.stroke();
              }
              if (v.life <= 0) st.magmaVeins.splice(i, 1);
            }
          }
          ctx.restore();
        }

        // 2. Wide 156° Soft Volumetric Projection Beam + Slow Cinema Mist (under movie cards)
        if (st.beamAlpha > 0.008) {
          ctx.save();
          ctx.globalCompositeOperation = isLight ? 'source-over' : 'lighter';
          const maxReach = Math.hypot(w, h) * 1.15;
          const openF = 0.25 + 0.75 * st.beamSpread;
          const halfAngle = 1.36 * openF;
          const baseAxis = isUp ? -Math.PI / 2 : Math.PI / 2;
          const reach = maxReach * (0.28 + 0.72 * st.beamSpread);
          const lx = ox + Math.cos(baseAxis - halfAngle) * reach;
          const ly = oy + Math.sin(baseAxis - halfAngle) * reach;
          const rx = ox + Math.cos(baseAxis + halfAngle) * reach;
          const ry = oy + Math.sin(baseAxis + halfAngle) * reach;
          const endY = isUp ? oy - h * 0.96 : oy + h * 0.96;

          const mainG = ctx.createRadialGradient(ox, oy, 8, ox, oy, Math.max(w, h) * 0.92);
          mainG.addColorStop(0, `${pal.beam[0]}${(0.22 * st.beamAlpha).toFixed(3)})`);
          mainG.addColorStop(0.28, `${pal.beam[1]}${(0.10 * st.beamAlpha).toFixed(3)})`);
          mainG.addColorStop(0.62, `${pal.beam[2]}${(0.04 * st.beamAlpha).toFixed(3)})`);
          mainG.addColorStop(1, 'rgba(0,0,0,0)');
          ctx.fillStyle = mainG;
          ctx.beginPath(); ctx.moveTo(ox, oy); ctx.lineTo(lx, ly); ctx.lineTo(isUp ? 0 : w, endY); ctx.lineTo(isUp ? w : 0, endY); ctx.lineTo(rx, ry); ctx.closePath(); ctx.fill();

          for (let i = 0; i < 13; i++) {
            const norm = (i - 6) / 6;
            const ang = baseAxis + norm * halfAngle * 0.92 + Math.sin(st.t * 0.012 + i * 1.1) * 0.045;
            const pulse = 0.55 + 0.45 * Math.sin(st.t * 0.018 + i * 0.85);
            const sh = 0.085 * openF;
            const sG = ctx.createRadialGradient(ox, oy, 6, ox, oy, Math.max(w, h) * 0.88);
            const c = pal.beam[i % 3];
            sG.addColorStop(0, `${c}${(0.13 * pulse * st.beamAlpha).toFixed(3)})`);
            sG.addColorStop(0.4, `${c}${(0.048 * pulse * st.beamAlpha).toFixed(3)})`);
            sG.addColorStop(1, 'rgba(0,0,0,0)');
            ctx.fillStyle = sG;
            ctx.beginPath(); ctx.moveTo(ox, oy); ctx.lineTo(ox + Math.cos(ang - sh) * reach, oy + Math.sin(ang - sh) * reach); ctx.lineTo(ox + Math.cos(ang + sh) * reach, oy + Math.sin(ang + sh) * reach); ctx.closePath(); ctx.fill();
          }

          const flowAlpha = Math.max(0, (st.beamSpread - 0.3) / 0.7) * st.beamAlpha;
          if (flowAlpha > 0.01) {
            for (const fs of st.mist) {
              fs.dist += fs.speed;
              if (fs.dist > 1.08) { fs.dist = rand(0.02, 0.08); fs.angleNorm = rand(-0.92, 0.92); }
              const ang = baseAxis + fs.angleNorm * halfAngle * 0.88 + Math.sin(st.t * 0.008 + fs.swayPhase) * 0.04;
              const travel = fs.dist * Math.max(w, h) * 0.86;
              const px = ox + Math.cos(ang) * travel;
              const py = oy + Math.sin(ang) * travel;
              const strength = Math.min(1, fs.dist / 0.18) * Math.pow(Math.max(0, 1 - fs.dist / 1.06), 1.85) * flowAlpha;
              if (strength <= 0.006) continue;
              const sc = 0.55 + fs.dist * 1.15;
              const mrx = fs.radiusX * sc;
              const mry = fs.radiusY * sc;
              const c = pal.beam[fs.colorIdx % 3];
              ctx.save(); ctx.translate(px, py); ctx.rotate(ang + Math.PI / 2); ctx.scale(1, mry / mrx);
              const mg = ctx.createRadialGradient(0, 0, 2, 0, 0, mrx);
              mg.addColorStop(0, `${c}${(0.11 * strength).toFixed(3)})`);
              mg.addColorStop(0.45, `${c}${(0.04 * strength).toFixed(3)})`);
              mg.addColorStop(1, 'rgba(0,0,0,0)');
              ctx.fillStyle = mg; ctx.beginPath(); ctx.arc(0, 0, mrx, 0, Math.PI * 2); ctx.fill();
              ctx.restore();
            }
          }
          // Chromatic dispersion fringes along outer cone edges + anamorphic aperture flare
          for (const side of [-1, 1]) {
            const edgeAng = baseAxis + side * halfAngle * 0.98;
            const eG = ctx.createLinearGradient(ox, oy, ox + Math.cos(edgeAng) * reach * 0.7, oy + Math.sin(edgeAng) * reach * 0.7);
            eG.addColorStop(0, `${pal.beam[side > 0 ? 0 : 2]}${((isLight ? 0.24 : 0.38) * st.beamAlpha).toFixed(3)})`);
            eG.addColorStop(0.55, `${pal.beam[1]}${((isLight ? 0.08 : 0.13) * st.beamAlpha).toFixed(3)})`);
            eG.addColorStop(1, 'rgba(0,0,0,0)');
            ctx.strokeStyle = eG;
            ctx.lineWidth = 2.0;
            ctx.beginPath();
            ctx.moveTo(ox, oy);
            ctx.lineTo(ox + Math.cos(edgeAng) * reach * 0.72, oy + Math.sin(edgeAng) * reach * 0.72);
            ctx.stroke();
          }
          const flW = Math.min(w * 0.38, 320) * st.beamAlpha;
          const flG = ctx.createLinearGradient(ox - flW, oy, ox + flW, oy);
          flG.addColorStop(0, 'rgba(0,0,0,0)');
          flG.addColorStop(0.35, `${pal.beam[0]}${((isLight ? 0.15 : 0.3) * st.beamAlpha).toFixed(3)})`);
          flG.addColorStop(0.5, `${pal.beam[1]}${((isLight ? 0.28 : 0.56) * st.beamAlpha).toFixed(3)})`);
          flG.addColorStop(0.65, `${pal.beam[2]}${((isLight ? 0.15 : 0.3) * st.beamAlpha).toFixed(3)})`);
          flG.addColorStop(1, 'rgba(0,0,0,0)');
          ctx.fillStyle = flG;
          ctx.fillRect(ox - flW, oy - 2, flW * 2, 4);

          ctx.restore();
        }

        // 3. 3D Gyroscopic Optical Astrolabe (Active during smart search gathering)
        if (st.astroAlpha > 0.01) {
          const aa = st.astroAlpha;
          const acx = w * 0.5;
          const acy = h * (isUp ? 0.42 : 0.44);
          const baseR = Math.min(w, h) * (isUp ? 0.34 : 0.26) * st.astroScale;
          ctx.save();
          ctx.globalCompositeOperation = isLight ? 'source-over' : 'lighter';

          const ringSpecs = [
            { rx: baseR * 1.12, ry: baseR * 0.72, rot: st.t * 0.004, tilt: 0.18, dash: [2, 8], lw: 1.1, ci: 0 },
            { rx: baseR * 0.94, ry: baseR * 0.78, rot: -st.t * 0.007, tilt: -0.24, dash: [18, 10, 4, 10], lw: 1.5, ci: 1 },
            { rx: baseR * 0.68, ry: baseR * 0.54, rot: st.t * 0.011, tilt: 0.32, dash: [] as number[], lw: 1.0, ci: 2 },
            { rx: baseR * 0.44, ry: baseR * 0.44, rot: -st.t * 0.016, tilt: 0, dash: [3, 5], lw: 1.3, ci: 0 },
          ];
          for (const rs of ringSpecs) {
            ctx.save();
            ctx.translate(acx, acy);
            ctx.rotate(rs.tilt);
            ctx.strokeStyle = `${pal.beam[rs.ci]}${((isLight ? 0.32 : 0.46) * aa).toFixed(3)})`;
            ctx.lineWidth = rs.lw;
            ctx.setLineDash(rs.dash);
            ctx.beginPath();
            ctx.ellipse(0, 0, rs.rx, rs.ry, rs.rot, 0, Math.PI * 2);
            ctx.stroke();
            ctx.setLineDash([]);
            ctx.restore();
          }

          const pts = st.astroNodes.map((n, i) => {
            const ang = n.baseAng + st.t * (i % 2 === 0 ? 0.0055 : -0.004);
            const r = baseR * n.rMul;
            return {
              x: acx + Math.cos(ang) * r,
              y: acy + Math.sin(ang) * r * 0.74 + Math.sin(ang * 2) * r * n.zTilt,
              lit: i < st.astroLit,
              n,
              i,
            };
          });

          for (const p of pts) {
            const col = pal.stars[p.i % pal.stars.length];
            const beamCol = pal.beam[p.i % 3];
            if (p.lit) {
              const mx = (p.x + acx) * 0.5 + Math.cos(p.n.baseAng + 1.57) * p.n.bend;
              const my = (p.y + acy) * 0.5 + Math.sin(p.n.baseAng + 1.57) * p.n.bend * 0.7;
              ctx.lineCap = 'round';
              ctx.strokeStyle = `${beamCol}${((isLight ? 0.18 : 0.3) * aa).toFixed(3)})`;
              ctx.lineWidth = 6;
              ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.quadraticCurveTo(mx, my, acx, acy); ctx.stroke();
              ctx.strokeStyle = `${beamCol}${((isLight ? 0.5 : 0.74) * aa).toFixed(3)})`;
              ctx.lineWidth = 1.6;
              ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.quadraticCurveTo(mx, my, acx, acy); ctx.stroke();
              for (let k = 0; k < p.n.photons.length; k++) {
                p.n.photons[k] = (p.n.photons[k] + 0.016) % 1;
                const u = p.n.photons[k];
                const iu = 1 - u;
                const bx = iu * iu * p.x + 2 * iu * u * mx + u * u * acx;
                const by = iu * iu * p.y + 2 * iu * u * my + u * u * acy;
                drawStar(ctx, bx, by, 3.8 + u * 2.2, 4, st.t * 0.08, col, aa * (0.55 + u * 0.45), isLight);
              }
            }
            ctx.fillStyle = p.lit ? col : `${beamCol}${(0.35 * aa).toFixed(3)})`;
            ctx.beginPath();
            ctx.arc(p.x, p.y, p.lit ? 3.8 : 2.2, 0, Math.PI * 2);
            ctx.fill();
          }

          drawStar(ctx, acx, acy, 16 + st.astroCharge * 10, 4, st.t * 0.024, pal.stars[0], aa, isLight);
          drawStar(ctx, acx, acy, 11 + st.astroCharge * 6, 4, -st.t * 0.032 + 0.78, pal.stars[2], aa * 0.82, isLight);

          for (let i = st.astroRipples.length - 1; i >= 0; i--) {
            const rp = st.astroRipples[i];
            rp.r += rp.speed;
            rp.life -= 0.018;
            if (rp.life <= 0) { st.astroRipples.splice(i, 1); continue; }
            ctx.strokeStyle = `${pal.beam[rp.ci % 3]}${(rp.life * (isLight ? 0.45 : 0.7) * aa).toFixed(3)})`;
            ctx.lineWidth = 1.6 * rp.life;
            ctx.beginPath(); ctx.arc(acx, acy, rp.r, 0, Math.PI * 2); ctx.stroke();
          }
          ctx.restore();
        }
      }

      if (fg) {
        const { ctx, w, h } = fg;
        ctx.clearRect(0, 0, w, h);
        ctx.save();
        ctx.globalCompositeOperation = isLight ? 'source-over' : 'lighter';

        // 1. Foreground Stars over Projected Movie Cards
        if (st.beamAlpha > 0.02) {
          const oy = isUp ? (st.beamOriginY || h - 58) : st.beamOriginY;
          for (const d of st.dust) {
            d.nx += d.vx; d.ny += isUp ? d.vy : -d.vy * 0.85;
            if (d.ny < 0.02) d.ny = 0.98; else if (d.ny > 0.98) d.ny = 0.02;
            if (d.nx < 0.02) d.nx = 0.98; else if (d.nx > 0.98) d.nx = 0.02;
            const px = d.nx * w; const py = d.ny * h;
            const depth = isUp ? (oy - py) / Math.max(1, oy) : (py - oy) / Math.max(1, h - oy);
            if (depth < 0 || depth > 1) continue;
            const a = (0.35 + 0.65 * Math.abs(Math.sin(st.t * 0.028 + d.phase))) * st.beamAlpha * (0.95 - depth * 0.45);
            const col = pal.stars[d.colorIdx % pal.stars.length];
            if (d.r > 2.6) drawStar(ctx, px, py, d.r * 1.05, 4, st.t * 0.01 + d.phase, col, a * 0.85, isLight);
            else { ctx.globalAlpha = a * 0.7; ctx.fillStyle = col; ctx.beginPath(); ctx.arc(px, py, d.r, 0, Math.PI * 2); ctx.fill(); }
          }
        }

        // 2. Liquid Prism 2.5D Side-Profile Butterfly (Zen Home standby only!)
        if (curTheme === 'liquid' && st.ambientFade > 0.02) {
          const b = st.butterfly;
          const qx = w * qnx; const qy = h * qny;
          if (b.x > w + 40 || b.y > h + 40 || b.x < -40 || b.y < -40) { b.x = w * 0.28; b.y = h * 0.34; }
          b.timer -= 1;
          if (b.state === 'flying') {
            if (st.perched) { st.perched = false; propsRef.current.onButterflyPerch?.(false); }
            const dx = b.targetX - b.x; const dy = b.targetY - b.y; const dist = Math.hypot(dx, dy);
            if (dist < 18 || b.timer <= 0) {
              if (b.restOnQ && dist < 26) { b.state = 'resting_on_q'; b.timer = Math.floor(rand(220, 360)); b.vx = 0; b.vy = 0; }
              else if (Math.random() < 0.44) { b.restOnQ = true; b.targetX = qx + rand(-12, 16); b.targetY = qy - 36; b.timer = 320; }
              else { b.restOnQ = false; b.targetX = rand(w * 0.14, w * 0.86); b.targetY = rand(h * 0.16, h * 0.68); b.timer = Math.floor(rand(200, 340)); }
            } else {
              b.vx += ((dx / dist) * 1.12 - b.vx) * 0.032; b.vy += ((dy / dist) * 1.12 - b.vy) * 0.032;
              b.x += b.vx; b.y += b.vy;
              if (Math.abs(b.vx) > 0.18) b.facing = b.vx >= 0 ? 1 : -1;
              b.angle += (Math.max(-0.3, Math.min(0.3, b.vy * 0.18)) - b.angle) * 0.07;
            }
            b.wingPhase += 0.23;
          } else {
            if (b.state === 'resting_on_q') {
              if (!st.perched) { st.perched = true; propsRef.current.onButterflyPerch?.(true); }
              b.x += (qx + 10 - b.x) * 0.08; b.y += (qy - 35 - b.y) * 0.08; b.angle += (-0.16 - b.angle) * 0.06;
            }
            b.wingPhase += 0.024;
            if (b.timer <= 0) { b.state = 'flying'; b.restOnQ = false; b.targetX = rand(w * 0.14, w * 0.86); b.targetY = rand(h * 0.16, h * 0.66); b.timer = 240; }
          }
          const u = 0.5 - 0.5 * Math.cos(b.wingPhase);
          const nearSY = b.state === 'flying' ? (0.96 - u * 1.54) : (0.95 - u * 0.52);
          const farSY = b.state === 'flying' ? (0.88 - u * 1.18) : (0.86 - u * 0.36);
          const bobY = b.state === 'flying' ? ((0.5 - u) * 5) : 0;
          const drawWings = (isFar: boolean) => {
            const sy = isFar ? farSY : nearSY;
            ctx.save(); ctx.translate(isFar ? 3 : 0, isFar ? -2 : 0);
            ctx.transform(isFar ? 0.9 : 1, 0, isFar ? -0.22 : -0.1, sy, 0, 0);
            ctx.globalAlpha = (isFar ? 0.5 : 0.92) * (0.35 + 0.65 * Math.min(1, Math.abs(sy) * 2.2)) * st.ambientFade;
            // Same dorsal half-plane (y <= 0): hindwing + forewing move as ONE plane
            ctx.fillStyle = isFar ? 'rgba(139,92,246,0.65)' : 'rgba(56,189,248,0.84)';
            ctx.beginPath(); ctx.moveTo(-1, 0); ctx.bezierCurveTo(-8, -2, -19, -4, -22, -10); ctx.lineTo(-27, -7); ctx.lineTo(-20, -13); ctx.bezierCurveTo(-15, -18, -5, -14, 0, -2); ctx.closePath(); ctx.fill();
            const wg = ctx.createLinearGradient(5, -24, -20, 0);
            wg.addColorStop(0, 'rgba(240,249,255,0.95)'); wg.addColorStop(0.4, 'rgba(56,189,248,0.85)'); wg.addColorStop(1, 'rgba(244,114,182,0.78)');
            ctx.fillStyle = wg; ctx.strokeStyle = 'rgba(255,255,255,0.75)'; ctx.lineWidth = 0.7;
            ctx.beginPath(); ctx.moveTo(2, 0); ctx.bezierCurveTo(10, -16, 4, -28, -9, -25); ctx.bezierCurveTo(-17, -23, -18, -11, -2, 0); ctx.closePath(); ctx.fill(); ctx.stroke();
            ctx.restore();
          };
          ctx.save(); ctx.translate(b.x, b.y + bobY); ctx.scale(b.facing * 1.1, 1.1); ctx.rotate(b.angle);
          drawWings(true);
          ctx.fillStyle = '#ffffff'; ctx.globalAlpha = st.ambientFade;
          ctx.beginPath(); ctx.ellipse(1, 1.5, 4.5, 1.4, -0.3, 0, Math.PI * 2); ctx.fill();
          drawWings(false);
          ctx.restore();
        }

        // 3. Spring Breeze Silk Ribbons & Multicolor Star Particles
        for (let i = st.ribbons.length - 1; i >= 0; i--) {
          const rb = st.ribbons[i];
          rb.x += rb.vx; rb.y += rb.vy + Math.sin(st.t * rb.freq + rb.phase) * rb.amp; rb.vx *= 0.988; rb.life -= rb.decay;
          rb.pts.push({ x: rb.x, y: rb.y }); if (rb.pts.length > 26) rb.pts.shift();
          for (let j = 1; j < rb.pts.length; j++) {
            const ratio = j / rb.pts.length;
            ctx.strokeStyle = rb.color; ctx.globalAlpha = Math.max(0, rb.life * ratio * 0.75);
            ctx.lineWidth = rb.width * ratio; ctx.lineCap = 'round';
            ctx.beginPath(); ctx.moveTo(rb.pts[j - 1].x, rb.pts[j - 1].y); ctx.lineTo(rb.pts[j].x, rb.pts[j].y); ctx.stroke();
          }
          if (rb.life <= 0) st.ribbons.splice(i, 1);
        }
        for (let i = st.particles.length - 1; i >= 0; i--) {
          const p = st.particles[i];
          if (p.breeze) p.vy += Math.sin(st.t * 0.08 + p.phase) * 0.14 - 0.03;
          p.x += p.vx; p.y += p.vy; p.vx *= p.drag; p.vy *= p.drag; p.rot += p.vrot; p.life -= p.decay;
          const a = Math.max(0, p.life);
          if (p.kind === 'star') drawStar(ctx, p.x, p.y, p.r * (0.5 + 0.5 * a), p.points, p.rot, p.color, a, isLight);
          else { ctx.globalAlpha = a * 0.8; ctx.fillStyle = p.color; ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2); ctx.fill(); }
          if (p.life <= 0) st.particles.splice(i, 1);
        }
        for (let i = st.scanWaves.length - 1; i >= 0; i--) {
          const sw = st.scanWaves[i];
          sw.progress += sw.speed;
          if (sw.progress >= 1) { st.scanWaves.splice(i, 1); continue; }
          const y = sw.direction > 0 ? sw.progress * h : (1 - sw.progress) * h;
          const g = ctx.createLinearGradient(0, y - 50, 0, y + 50);
          g.addColorStop(0, 'transparent'); g.addColorStop(0.5, `${sw.color}55`); g.addColorStop(1, 'transparent');
          ctx.globalAlpha = Math.sin(sw.progress * Math.PI) * 0.8; ctx.fillStyle = g; ctx.fillRect(0, y - 50, w, 100);
        }
        // 4. Parabolic Chromatic Light-Wave Reforge (Macro stage transitions only)
        for (let i = st.chromaticWaves.length - 1; i >= 0; i--) {
          const lw = st.chromaticWaves[i];
          lw.progress += lw.speed;
          if (lw.progress >= 1) { st.chromaticWaves.splice(i, 1); continue; }
          const p = lw.progress;
          const wy = lw.dir > 0 ? p * (h + 120) - 60 : (1 - p) * (h + 120) - 60;
          const fade = Math.sin(p * Math.PI);
          const bow = lw.dir * 48 * Math.sin(p * Math.PI);
          const shifts = [-9, 0, 9];
          shifts.forEach((sh, si) => {
            ctx.strokeStyle = `${pal.beam[si]}${(fade * (si === 1 ? 0.68 : 0.34)).toFixed(3)})`;
            ctx.lineWidth = si === 1 ? 4.2 : 14;
            ctx.beginPath();
            ctx.moveTo(-20, wy + sh);
            ctx.quadraticCurveTo(w * 0.5, wy + sh + bow, w + 20, wy + sh);
            ctx.stroke();
          });
          ctx.strokeStyle = `rgba(255,255,255,${(fade * (isLight ? 0.6 : 0.88)).toFixed(3)})`;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(-20, wy);
          ctx.quadraticCurveTo(w * 0.5, wy + bow, w + 20, wy);
          ctx.stroke();
        }
        ctx.restore();
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);

    // 尺寸变化时清缓存；页面隐藏 / 窗口收进托盘时停 rAF，避免后台 60fps 空转烧 CPU/GPU
    const onResize = () => {
      invalidateCanvasSize(bgRef.current);
      invalidateCanvasSize(fgRef.current);
    };
    const onVisibility = () => {
      if (document.hidden) {
        cancelAnimationFrame(rafId);
        rafId = 0;
        return;
      }
      if (!rafId) rafId = requestAnimationFrame(tick);
    };
    window.addEventListener('resize', onResize);
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      // 只停渲染循环。环境点缀定时器由页面通过 scheduleAmbient 统一管理：
      // 在 StrictMode 的「挂载 → 卸载 → 再挂载」过程中，若此处清掉它，第二次挂载
      // 不会再收到 scheduleAmbient，待机点缀将永远不出现。
      window.removeEventListener('resize', onResize);
      document.removeEventListener('visibilitychange', onVisibility);
      cancelAnimationFrame(rafId);
      rafId = 0;
    };
  }, []);

  return (
    <>
      <canvas ref={bgRef} className="qtv-vfx-bg" aria-hidden="true" />
      <canvas ref={fgRef} className="qtv-vfx-fg" aria-hidden="true" />
    </>
  );
});
