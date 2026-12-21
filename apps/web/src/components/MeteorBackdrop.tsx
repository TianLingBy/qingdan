import { useEffect, useRef } from 'react';
import { planShower, planSmallShower, pickCanvasDpr, type FallPlanEntry } from './meteor-falls';

/**
 * 背景装饰：流星雨（#435；落法见 `meteor-falls.ts`）。
 *
 * 定位：**不是卡片**，是铺在整页背后的装饰层（`.meteor-bg` 固定定位、`pointer-events: none`），
 * 只用来看，不承载任何信息。页面内容正常叠在它上面（卡片自带底色，流星只在空隙里出现）。
 *
 * 可选交互模式（`interactive`）：
 *   - 监听 `window` 的 `pointermove` 做轻柔双层视差 + `160px` 指针微光与星点细连线；
 *   - `burstOrigin` 递增时从点击坐标扩散涟漪并洒出一拨克制的辐射流星；
 *   - `quiet`（输入框聚焦）时平滑放慢频率与光晕强度，不抢输入注意力；
 *   - `tone`（`error` / `success`）触发一次柔和的语义色光环与星点呼应；
 *   - 亮/暗色自动从设计令牌取值（`--accent-light` / `--text-3` / `--bad` / `--ok`）。
 *
 * 四条底线：
 *   1. **纯装饰**：`aria-hidden`，不进无障碍树、不接鼠标事件、不影响布局；
 *   2. **按需渲染**：`active=false` 时不渲染；
 *   3. **尊重减少动效**：`prefers-reduced-motion: reduce` 时只画静态星点，不落流星；
 *   4. **不烧电**：标签页在后台不绘制；DPR 最多 2×；卸载即取消 rAF 与监听。
 */

interface Star {
  x: number;
  y: number;
  r: number;
  alpha: number;
  speed: number;
  phase: number;
  depth: number;
}

interface Meteor {
  kind: 'sporadic' | 'group' | 'radiant' | 'click';
  x: number;
  y: number;
  vx: number;
  vy: number;
  /** 拖尾基准长度；radiant 成员绘制时按离辐射点距离重算（透视） */
  len: number;
  life: number;
  max: number;
  width: number;
  accent: boolean;
  tone?: 'ok' | 'bad';
  glow: boolean;
  /** 辐射点坐标（只有 radiant 成员有） */
  rx?: number;
  ry?: number;
}

interface Ripple {
  x: number;
  y: number;
  radius: number;
  maxRadius: number;
  life: number;
  max: number;
  color: string;
  alpha: number;
}

interface Pending {
  at: number;
  entry: FallPlanEntry | null;
}

interface Palette {
  accent: string;
  star: string;
  ok: string;
  bad: string;
  dark: boolean;
}

const FALLBACK_ACCENT = '#3C5A4E';
const FALLBACK_STAR = '#9AA39C';
const FALLBACK_OK = '#16794F';
const FALLBACK_BAD = '#C53030';
const MAX_METEORS = 90;
const POINTER_RADIUS = 160;
const PARALLAX_MAX = 14;

function isDarkDocument(): boolean {
  if (typeof document === 'undefined') return false;
  const mode = document.documentElement.dataset.mode;
  if (mode === 'dark') return true;
  if (mode === 'light') return false;
  return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches);
}

function readPalette(): Palette {
  if (typeof window === 'undefined') {
    return { accent: FALLBACK_ACCENT, star: FALLBACK_STAR, ok: FALLBACK_OK, bad: FALLBACK_BAD, dark: false };
  }
  const style = window.getComputedStyle(document.documentElement);
  const pick = (name: string, fallback: string) => {
    const value = style.getPropertyValue(name).trim();
    return value && !value.includes('color-mix') ? value : fallback;
  };
  return {
    accent: pick('--accent-light', FALLBACK_ACCENT),
    star: pick('--text-3', FALLBACK_STAR),
    ok: pick('--ok', FALLBACK_OK),
    bad: pick('--bad', FALLBACK_BAD),
    dark: isDarkDocument(),
  };
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export type MeteorBackdropTone = 'neutral' | 'error' | 'success';

export interface MeteorBurstOrigin {
  readonly x: number;
  readonly y: number;
  readonly seq: number;
}

export interface MeteorBackdropProps {
  /** 是否运行；false 时不渲染（亮色 / 非暗色页面由上层控制） */
  readonly active?: boolean;
  /** 每次递增会立刻撒一拨流星（进「只看星空」时用） */
  readonly burst?: number;
  /** 开启交互模式：指针视差、160px 光晕连线、点击扩散涟漪、表单状态呼应 */
  readonly interactive?: boolean;
  /** 输入聚焦时进入克制静默态，不抢注意力 */
  readonly quiet?: boolean;
  /** 表单状态联动：neutral 常规 / error 暖红轻闪 / success 翠绿涟漪 */
  readonly tone?: MeteorBackdropTone;
  /** 点击空白背景的触发坐标与序号（seq 递增即触发） */
  readonly burstOrigin?: MeteorBurstOrigin | null;
}

export function MeteorBackdrop({
  active = true,
  burst = 0,
  interactive = false,
  quiet = false,
  tone = 'neutral',
  burstOrigin = null,
}: MeteorBackdropProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const burstRef = useRef(burst);
  const quietRef = useRef(quiet);
  const toneRef = useRef<MeteorBackdropTone>(tone);
  const originRef = useRef<MeteorBurstOrigin | null>(burstOrigin);

  useEffect(() => {
    burstRef.current = burst;
  }, [burst]);

  useEffect(() => {
    quietRef.current = quiet;
  }, [quiet]);

  useEffect(() => {
    toneRef.current = tone;
  }, [tone]);

  useEffect(() => {
    originRef.current = burstOrigin;
  }, [burstOrigin]);

  useEffect(() => {
    if (!active) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const context = canvas.getContext('2d');
    if (!context) return;

    let width = 0;
    let height = 0;
    let raf = 0;
    let lastFrame = 0;
    let lastPaint = 0;
    let nextSporadicAt = 0;
    let nextSmallAt = 0;
    let nextBigAt = 0;
    let lastBurst = burstRef.current;
    let lastOriginSeq = originRef.current?.seq ?? 0;
    let lastTone: MeteorBackdropTone = toneRef.current;
    let ambientPulse = 0;
    let ambientTone: 'ok' | 'bad' = 'ok';
    let quietMix = quietRef.current ? 1 : 0;
    let palette = readPalette();
    let stars: Star[] = [];
    let meteors: Meteor[] = [];
    let ripples: Ripple[] = [];
    let pending: Pending[] = [];
    const radiant = { x: 0, y: 0 };
    const pointer = { x: -9999, y: -9999, tx: -9999, ty: -9999, active: false };

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      // DPR 按画布面积封顶：4K / 2× 屏上原本每帧重绘上千万像素，是设置页卡顿的主因
      const dpr = pickCanvasDpr(rect.width, rect.height, window.devicePixelRatio || 1);
      width = Math.max(1, Math.round(rect.width));
      height = Math.max(1, Math.round(rect.height));
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      // 辐射点压在顶部一带：流星从那里向下散开，近处短、远处长
      radiant.x = width * (0.26 + Math.random() * 0.48);
      radiant.y = height * (-0.06 + Math.random() * 0.1);
      const divisor = interactive ? 9000 : 7000;
      const count = Math.max(60, Math.min(interactive ? 160 : 220, Math.round((width * height) / divisor)));
      stars = Array.from({ length: count }, () => {
        const depth = 0.25 + Math.random() * 0.75;
        return {
          x: Math.random() * width,
          y: Math.random() * height,
          r: (interactive ? 0.55 : 0.4) + Math.random() * (interactive ? 1.35 : 1.2) * (0.5 + depth * 0.5),
          alpha: (interactive ? 0.22 : 0.2) + Math.random() * 0.58,
          speed: 0.3 + Math.random() * 0.85,
          phase: Math.random() * Math.PI * 2,
          depth,
        };
      });
    };

    const enqueue = (entries: readonly FallPlanEntry[]) => {
      const t0 = lastFrame || 0;
      for (const entry of entries) pending.push({ at: t0 + entry.at, entry });
    };

    /** 零星/辐射点个体（随机方向，或者从辐射点飞出） */
    const spawnRadiant = () => {
      const angle = Math.PI * (0.1 + Math.random() * 0.8);
      const distance = 30 + Math.random() * 170;
      const speed = 240 + Math.random() * 260;
      meteors.push({
        kind: 'radiant',
        rx: radiant.x,
        ry: radiant.y,
        x: radiant.x + Math.cos(angle) * distance,
        y: radiant.y + Math.sin(angle) * distance,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        len: 20,
        life: 0,
        max: 2.8 + Math.random() * 1.4,
        width: Math.random() < 0.18 ? 2.1 : 1.05 + Math.random() * 0.6,
        accent: Math.random() < 0.32,
        glow: Math.random() < 0.14,
      });
    };

    const spawnSporadic = () => {
      const fromLeft = Math.random() < 0.48;
      const tilt = (12 + Math.random() * 66) * (Math.PI / 180);
      const angle = fromLeft ? tilt : Math.PI - tilt;
      const speed = (interactive ? 240 : 300) + Math.random() * (interactive ? 420 : 640);
      meteors.push({
        kind: 'sporadic',
        x: fromLeft ? -(60 + Math.random() * 220) : width + 60 + Math.random() * 220,
        y: Math.random() < 0.8 ? -40 - Math.random() * 160 : Math.random() * height * 0.42,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed * (0.55 + Math.random() * 0.5),
        len: 80 + Math.random() * (interactive ? 210 : 260),
        life: 0,
        max: 1.1 + Math.random() * 1.6,
        width: 1 + Math.random() * (interactive ? 1.4 : 1.7),
        accent: Math.random() < 0.4,
        glow: Math.random() < 0.3,
      });
    };

    /** 点击空白处：扩散一圈涟漪 + 从点击点散开 3–5 条短流星 */
    const spawnClickFeedback = (x: number, y: number, colorTone?: 'ok' | 'bad') => {
      const color = colorTone === 'ok' ? palette.ok : colorTone === 'bad' ? palette.bad : palette.accent;
      ripples.push({
        x,
        y,
        radius: 6,
        maxRadius: colorTone ? Math.max(width, height) * 0.45 : 170,
        life: 0,
        max: colorTone ? 1.05 : 0.72,
        color,
        alpha: palette.dark ? (colorTone ? 0.36 : 0.3) : (colorTone ? 0.28 : 0.22),
      });
      const n = colorTone === 'ok' ? 7 : colorTone === 'bad' ? 0 : 4;
      for (let i = 0; i < n; i += 1) {
        const angle = (Math.PI * 2 * i) / n + (Math.random() - 0.5) * 0.5;
        const speed = 220 + Math.random() * 200;
        meteors.push({
          kind: 'click',
          x,
          y,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed,
          len: 52 + Math.random() * 72,
          life: 0,
          max: 0.65 + Math.random() * 0.4,
          width: 1.15 + Math.random() * 0.65,
          accent: true,
          tone: colorTone,
          glow: true,
        });
      }
      if (meteors.length > MAX_METEORS) meteors = meteors.slice(meteors.length - MAX_METEORS);
    };

    const spawnGroup = (entry: FallPlanEntry) => {
      const tilt = ((entry.tilt ?? 40) * Math.PI) / 180;
      const angle = entry.fromLeft ? tilt : Math.PI - tilt;
      const speed = entry.speed ?? 420;
      meteors.push({
        kind: 'group',
        x: entry.x ?? -200,
        y: entry.y ?? -120,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        len: entry.len ?? 180,
        life: 0,
        max: 2.2 + Math.random() * 1.1,
        width: Math.random() < 0.2 ? 2 : 1.05 + Math.random() * 0.5,
        accent: Math.random() < 0.32,
        glow: Math.random() < 0.16,
      });
    };

    const drain = (ts: number) => {
      if (!pending.length) return;
      const due = pending.filter((item) => item.at <= ts);
      if (!due.length) return;
      pending = pending.filter((item) => item.at > ts);
      for (const item of due) {
        if (!item.entry) spawnSporadic();
        else if (item.entry.kind === 'radiant') spawnRadiant();
        else spawnGroup(item.entry);
      }
      if (meteors.length > MAX_METEORS) meteors = meteors.slice(meteors.length - MAX_METEORS);
    };

    const frame = (ts: number) => {
      raf = window.requestAnimationFrame(frame);
      if (document.hidden) return;
      // 30fps 封顶：流星本来就慢，60fps 只是白烧一倍绘制；离线帧直接跳过
      if (ts - lastPaint < 30) return;
      lastPaint = ts;
      const delta = Math.min(0.05, (ts - (lastFrame || ts)) / 1000);
      lastFrame = ts;
      context.clearRect(0, 0, width, height);

      // 静默态平滑过渡（聚焦输入框时减弱交互强度，不抢注意力）
      const targetQuiet = interactive && quietRef.current ? 1 : 0;
      quietMix += (targetQuiet - quietMix) * Math.min(1, delta * 5);
      const energy = 1 - quietMix * 0.62;

      // 指针坐标平滑跟随
      if (interactive && pointer.active) {
        pointer.x += (pointer.tx - pointer.x) * Math.min(1, delta * 8);
        pointer.y += (pointer.ty - pointer.y) * Math.min(1, delta * 8);
      }

      // 表单状态切换时触发一次柔和的光环/边缘呼应
      const currentTone = toneRef.current;
      if (interactive && currentTone !== lastTone) {
        lastTone = currentTone;
        if (!prefersReducedMotion() && (currentTone === 'error' || currentTone === 'success')) {
          ambientTone = currentTone === 'success' ? 'ok' : 'bad';
          ambientPulse = 1;
          spawnClickFeedback(width * 0.5, height * 0.5, ambientTone);
        }
      }
      if (ambientPulse > 0) {
        ambientPulse = Math.max(0, ambientPulse - delta * 1.15);
        const pulseColor = ambientTone === 'ok' ? palette.ok : palette.bad;
        const grad = context.createRadialGradient(
          width * 0.5,
          height * 0.5,
          Math.min(width, height) * 0.16,
          width * 0.5,
          height * 0.5,
          Math.max(width, height) * 0.72,
        );
        grad.addColorStop(0, 'transparent');
        grad.addColorStop(1, pulseColor);
        context.globalAlpha = ambientPulse * (palette.dark ? 0.18 : 0.12);
        context.fillStyle = grad;
        context.fillRect(0, 0, width, height);
      }

      // 160px 指针微光光晕（亮暗色自适应柔和透明度）
      if (interactive && pointer.active) {
        const halo = context.createRadialGradient(
          pointer.x,
          pointer.y,
          0,
          pointer.x,
          pointer.y,
          POINTER_RADIUS,
        );
        halo.addColorStop(0, palette.accent);
        halo.addColorStop(1, 'transparent');
        context.globalAlpha = (palette.dark ? 0.12 : 0.085) * energy;
        context.fillStyle = halo;
        context.beginPath();
        context.arc(pointer.x, pointer.y, POINTER_RADIUS, 0, Math.PI * 2);
        context.fill();
      }

      // 视差基准偏移
      const normPx = interactive && pointer.active ? (pointer.x / width - 0.5) * 2 : 0;
      const normPy = interactive && pointer.active ? (pointer.y / height - 0.5) * 2 : 0;
      const starAlphaBase = palette.dark ? 1 : 0.72;
      const nearStars: { x: number; y: number; dist: number }[] = [];

      for (const star of stars) {
        const ox = -normPx * PARALLAX_MAX * star.depth * energy;
        const oy = -normPy * PARALLAX_MAX * star.depth * energy;
        const sx = star.x + ox;
        const sy = star.y + oy;
        const twinkle = 0.55 + 0.45 * Math.sin((ts / 1000) * star.speed + star.phase);
        let boost = 0;

        if (interactive && pointer.active) {
          const dist = Math.hypot(sx - pointer.x, sy - pointer.y);
          if (dist < POINTER_RADIUS) {
            boost = (1 - dist / POINTER_RADIUS) * 0.55 * energy;
            nearStars.push({ x: sx, y: sy, dist });
          }
        }

        context.globalAlpha = Math.min(1, (star.alpha * twinkle + boost) * starAlphaBase);
        context.fillStyle = boost > 0.2 ? palette.accent : palette.star;
        context.beginPath();
        context.arc(sx, sy, star.r + boost * 0.85, 0, Math.PI * 2);
        context.fill();
      }

      // 指针 160px 范围内细微星点连线（最多连 4 颗近星，克制商务感）
      if (interactive && pointer.active && nearStars.length > 0 && !prefersReducedMotion()) {
        nearStars.sort((a, b) => a.dist - b.dist);
        const pickNear = nearStars.slice(0, 4);
        context.strokeStyle = palette.accent;
        context.lineWidth = 0.8;
        for (const s of pickNear) {
          const ratio = 1 - s.dist / POINTER_RADIUS;
          context.globalAlpha = ratio * (palette.dark ? 0.26 : 0.2) * energy;
          context.beginPath();
          context.moveTo(pointer.x, pointer.y);
          context.lineTo(s.x, s.y);
          context.stroke();
        }
      }

      if (!prefersReducedMotion()) {
        if (nextSporadicAt === 0) nextSporadicAt = ts + (interactive ? 900 : 400);
        if (nextSmallAt === 0) nextSmallAt = ts + (interactive ? 12000 : 6000) + Math.random() * 8000;
        if (nextBigAt === 0) nextBigAt = ts + (interactive ? 36000 : 24000) + Math.random() * 20000;
        if (ts > nextSporadicAt) {
          pending.push({ at: ts, entry: null });
          const interval = interactive ? (950 + Math.random() * 1400) / Math.max(0.45, energy) : 150 + Math.random() * 520;
          nextSporadicAt = ts + interval;
        }
        if (ts > nextSmallAt) {
          enqueue(planSmallShower());
          nextSmallAt = ts + (interactive ? 28000 : 18000) + Math.random() * 22000;
        }
        if (ts > nextBigAt) {
          enqueue(planShower({ width, height }));
          nextBigAt = ts + 75000 + Math.random() * 60000;
        }
        if (burstRef.current !== lastBurst) {
          lastBurst = burstRef.current;
          const n = 10 + Math.round(Math.random() * 6);
          for (let k = 0; k < n; k += 1) pending.push({ at: ts + Math.random() * 1400, entry: { kind: 'radiant', at: 0 } });
        }
        const curOrigin = originRef.current;
        if (interactive && curOrigin && curOrigin.seq !== lastOriginSeq) {
          lastOriginSeq = curOrigin.seq;
          spawnClickFeedback(curOrigin.x, curOrigin.y);
        }
        drain(ts);

        // 点击 / 状态涟漪环
        for (const r of ripples) {
          r.life += delta;
          const t = Math.min(1, r.life / r.max);
          const eased = 1 - (1 - t) * (1 - t) * (1 - t);
          r.radius = 8 + (r.maxRadius - 8) * eased;
          context.globalAlpha = r.alpha * (1 - t);
          context.strokeStyle = r.color;
          context.lineWidth = Math.max(0.8, 1.8 * (1 - t * 0.6));
          context.beginPath();
          context.arc(r.x, r.y, r.radius, 0, Math.PI * 2);
          context.stroke();
        }
        ripples = ripples.filter((r) => r.life < r.max);

        const meteorAlphaScale = palette.dark ? 1 : 0.7;
        for (const meteor of meteors) {
          const speedScale = meteor.kind === 'click' ? 1 : 0.6 + 0.4 * energy;
          meteor.life += delta;
          meteor.x += meteor.vx * delta * speedScale;
          meteor.y += meteor.vy * delta * speedScale;
          // 辐射点成员的拖尾按「离辐射点的距离」算：近处短一截，远处拉长（透视）
          let length = meteor.len;
          if (meteor.kind === 'radiant' && meteor.rx !== undefined && meteor.ry !== undefined) {
            const distance = Math.hypot(meteor.x - meteor.rx, meteor.y - meteor.ry);
            length = Math.min(280, Math.max(12, distance * 0.17));
          }
          const fade = meteor.kind === 'radiant'
            ? Math.min(1, (meteor.max - meteor.life) / 0.35)
            : Math.max(0, 1 - meteor.life / meteor.max);
          const norm = Math.hypot(meteor.vx, meteor.vy) || 1;
          const dx = meteor.vx / norm;
          const dy = meteor.vy / norm;
          const tail = length * (0.55 + 0.45 * fade);
          const segments = meteor.kind === 'sporadic' || meteor.kind === 'click' ? 9 : 10;
          const color = meteor.tone === 'ok'
            ? palette.ok
            : meteor.tone === 'bad'
              ? palette.bad
              : meteor.accent
                ? palette.accent
                : palette.star;
          const base = (meteor.accent ? 0.88 : 0.62) * meteorAlphaScale;
          for (let index = 0; index < segments; index += 1) {
            const from = index / segments;
            const to = (index + 1) / segments;
            const taper = (1 - from) * (1 - from);
            context.globalAlpha = base * fade * taper;
            context.strokeStyle = color;
            context.lineWidth = meteor.width * (0.4 + (1 - from) * 0.75);
            context.lineCap = 'round';
            context.beginPath();
            context.moveTo(meteor.x - dx * tail * from, meteor.y - dy * tail * from);
            context.lineTo(meteor.x - dx * tail * to, meteor.y - dy * tail * to);
            context.stroke();
          }
          context.globalAlpha = 0.92 * fade * meteorAlphaScale;
          context.fillStyle = color;
          context.beginPath();
          context.arc(meteor.x, meteor.y, meteor.width * 1.05, 0, Math.PI * 2);
          context.fill();
          if (meteor.glow) {
            context.globalAlpha = 0.22 * fade * meteorAlphaScale;
            context.beginPath();
            context.arc(meteor.x, meteor.y, meteor.width * 3.8, 0, Math.PI * 2);
            context.fill();
          }
        }
        meteors = meteors.filter(
          (meteor) => meteor.life < meteor.max && meteor.x > -620 && meteor.x < width + 620 && meteor.y < height + 620,
        );
      } else {
        meteors = [];
        ripples = [];
        pending = [];
      }
      context.globalAlpha = 1;
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!interactive) return;
      const rect = canvas.getBoundingClientRect();
      const nx = event.clientX - rect.left;
      const ny = event.clientY - rect.top;
      if (!pointer.active) {
        pointer.x = nx;
        pointer.y = ny;
      }
      pointer.tx = nx;
      pointer.ty = ny;
      pointer.active = true;
    };

    const onPointerLeave = () => {
      pointer.active = false;
    };

    resize();
    raf = window.requestAnimationFrame(frame);

    const onResize = () => resize();
    window.addEventListener('resize', onResize);
    if (interactive) {
      window.addEventListener('pointermove', onPointerMove, { passive: true });
      document.addEventListener('pointerleave', onPointerLeave);
    }
    const observer = new MutationObserver(() => {
      palette = readPalette();
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-mode', 'data-theme', 'data-accent'] });
    const media = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    const onMediaChange = () => {
      palette = readPalette();
    };
    media?.addEventListener?.('change', onMediaChange);

    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', onResize);
      if (interactive) {
        window.removeEventListener('pointermove', onPointerMove);
        document.removeEventListener('pointerleave', onPointerLeave);
      }
      observer.disconnect();
      media?.removeEventListener?.('change', onMediaChange);
    };
  }, [active, interactive]);

  if (!active) return null;
  return (
    <div className="meteor-bg" aria-hidden="true">
      <canvas ref={canvasRef} />
    </div>
  );
}
