// Frame-rate overlay (`?debug`, or LABSKY_DEBUG for every screen). Lives in the lazy scene chunk, so a page that
// never shows it pays nothing. The meter is a fixed ring buffer: no allocation per frame, one sort per refresh.

import { CSS_COLORS } from './scene/palette-hex.ts';

/** off = nothing; fps = a header chip (number + frame-time sparkline); verbose = the chip plus a panel of frame times, hitches, tier, GPU, draw calls. */
export type DebugLevel = 'off' | 'fps' | 'verbose';

/**
 * `param` is the raw `?debug` query value (null when the parameter is absent), `dflt` the server default
 * (LABSKY_DEBUG). The URL wins, including `?debug=off` to hide a server-side default. A bare `?debug` or any
 * unknown value means verbose: that is what `?debug` has always meant.
 */
export function parseDebug(param: string | null, dflt?: string | null): DebugLevel {
  if (param === null && !dflt) return 'off';
  const raw = (param ?? dflt ?? '').trim().toLowerCase();
  if (/^(0|off|false|no|none)$/.test(raw)) return 'off';
  if (/^(fps|1|min|minimal|simple)$/.test(raw)) return 'fps';
  return 'verbose';
}

export interface FrameSummary {
  /** Frames in the window. */
  n: number;
  fps: number;
  avg: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  /** Frames slower than the hitch threshold since the meter started. */
  hitches: number;
  /** Frames since the meter started. */
  total: number;
}

const WINDOW = 300; // ~5 s at 60 fps, ~10 s at 30

export class FrameMeter {
  private ring = new Float32Array(WINDOW);
  private scratch = new Float32Array(WINDOW);
  private n = 0; // frames ever pushed
  private last = 0;
  private hitches = 0;
  /**
   * A frame longer than this is a hitch: 1.5x the usual interval, never under 25 ms (so a 30 fps stream is not "all
   * hitches"). The usual interval is the cap when there is one, otherwise learned from the first 30 frames; until
   * then nothing is judged.
   */
  private thresholdMs: number;

  constructor(capFps = 0) {
    this.thresholdMs = capFps > 0 ? Math.max(25, 1500 / capFps) : Infinity;
  }

  /** Call once per rendered frame with the rAF timestamp. Gaps over 1 s (hidden tab) are not frames. */
  tick(now: number): void {
    const first = this.last === 0;
    const dt = now - this.last;
    this.last = now;
    if (first || dt <= 0 || dt > 1000) return;
    this.ring[this.n % WINDOW] = dt;
    this.n++;
    if (dt > this.thresholdMs) this.hitches++;
  }

  /** Fills `out` with the newest intervals, oldest first; returns how many it wrote (fewer than out.length early on). */
  recent(out: Float32Array): number {
    const n = Math.min(this.n, WINDOW, out.length);
    for (let i = 0; i < n; i++) out[i] = this.ring[(this.n - n + i) % WINDOW];
    return n;
  }

  summary(): FrameSummary {
    const n = Math.min(this.n, WINDOW);
    if (!n) return { n: 0, fps: 0, avg: 0, p50: 0, p95: 0, p99: 0, max: 0, hitches: this.hitches, total: this.n };
    const s = this.scratch.subarray(0, n);
    s.set(this.ring.subarray(0, n));
    s.sort();
    let sum = 0;
    for (let i = 0; i < n; i++) sum += s[i];
    const q = (p: number) => s[Math.min(n - 1, Math.floor(n * p))];
    const avg = sum / n;
    if (n >= 30 || Number.isFinite(this.thresholdMs)) this.thresholdMs = Math.max(25, q(0.5) * 1.5);
    return {
      n,
      fps: 1000 / avg,
      avg,
      p50: q(0.5),
      p95: q(0.95),
      p99: q(0.99),
      max: s[n - 1],
      hitches: this.hitches,
      total: this.n,
    };
  }
}

/** What the scene knows that the meter cannot. Only filled in for the verbose level. */
export interface DebugExtras {
  cap: number; // 0 = uncapped
  tier: number;
  tierMode: string; // 'auto' | 'fixed'
  tierMax: number;
  pixelRatio: number;
  width: number; // drawing buffer
  height: number;
  jsP95: number; // ms of JS per frame; NaN when not measured
  calls: number;
  triangles: number;
  geometries: number;
  textures: number;
  bodies: number;
  gpu: string;
  heapMB: number; // NaN when the browser does not say
}

const f1 = (x: number) => x.toFixed(1);

/** 'ANGLE (Intel, Mesa Intel(R) HD Graphics 405 (BSW), OpenGL ES 3.2)' -> 'Intel, Mesa Intel(R) HD Graphics 405 (BSW)...' */
export function shortGpu(s: string): string {
  const inner = s.replace(/^ANGLE \((.*)\)$/, '$1');
  return inner.length > 44 ? inner.slice(0, 43) + '…' : inner;
}

export function formatDebug(level: DebugLevel, s: FrameSummary, x: DebugExtras): string {
  if (level !== 'verbose') return ''; // the fps level is the header chip (FpsChip), not text
  const head = `${s.fps ? s.fps.toFixed(0) : '--'} fps`;
  const k = (v: number) => (v >= 1000 ? (v / 1000).toFixed(1) + 'k' : String(v));
  return [
    head + (x.cap ? `  (cap ${x.cap})` : ''),
    `frame  avg ${f1(s.avg)}  p95 ${f1(s.p95)}  p99 ${f1(s.p99)}  max ${f1(s.max)} ms`,
    `hitches ${s.hitches} of ${s.total} frames`,
    Number.isNaN(x.jsP95) ? '' : `js     p95 ${f1(x.jsP95)} ms`,
    `tier ${x.tier} ${x.tierMode} (max ${x.tierMax})  px ${x.pixelRatio.toFixed(2)}  ${x.width}x${x.height}`,
    `draws ${x.calls}  tris ${k(x.triangles)}  geo ${x.geometries}  tex ${x.textures}  bodies ${x.bodies}`,
    Number.isNaN(x.heapMB) ? '' : `heap ${x.heapMB.toFixed(0)} MB`,
    shortGpu(x.gpu),
  ]
    .filter(Boolean)
    .join('\n');
}

// ---- header chip ----------------------------------------------------------------------------------------------

export type Tone = 'ok' | 'warn' | 'crit';

/** The rate the screen is aiming for: the cap, else 60 (120 when frames are clearly arriving faster than 13 ms). */
export function targetFps(cap: number, p50: number): number {
  if (cap > 0) return cap;
  return p50 > 0 && p50 < 13 ? 120 : 60;
}

/** Green within 8% of the target, amber within 25%, red below that. */
export function fpsTone(fps: number, target: number): Tone {
  if (!fps || !target) return 'ok';
  const r = fps / target;
  return r >= 0.92 ? 'ok' : r >= 0.75 ? 'warn' : 'crit';
}

/** One frame's colour in the sparkline: on time, one missed refresh, or worse. */
export function intervalTone(ms: number, target: number): Tone {
  const ideal = 1000 / target;
  return ms <= ideal * 1.25 ? 'ok' : ms <= ideal * 2.2 ? 'warn' : 'crit';
}

const COLOR: Record<Tone, string> = { ok: CSS_COLORS.ok, warn: CSS_COLORS.warn, crit: CSS_COLORS.crit };
const BARS = 24;
const CW = 72;
const CH = 20;
// The chip goes in the header's second row (beside the sources line), not in #stats: that row has the free room, and
// a chip in #stats pushes the lowest-priority stats (GPU power, downloads) out of the header on a portrait pane.
// The empty full-width ::after starts that row: without it both move up beside the stats and take their room. The
// negative margins take back the extra row gap it adds.
const CSS = `
#top.has-fps::after{content:"";order:8;flex:0 0 100%}
#top.has-fps #sources{flex:1 1 0;min-width:0;margin-top:-.6em}
#st-fps{--tone:var(--ok)}
#st-fps[data-tone=warn]{--tone:var(--warn)}#st-fps[data-tone=crit]{--tone:var(--crit)}
#top #st-fps{order:10;margin:-.5em 0 0 auto;align-self:center;flex-direction:row;align-items:center;gap:.7em}
#st-fps canvas{width:3.6em;height:1.15em;display:block;opacity:.9}
#st-fps .v{display:flex;flex-direction:column;align-items:flex-end;line-height:1.15}
#st-fps b::before{content:"";display:inline-block;width:.42em;height:.42em;border-radius:50%;margin-right:.45em;vertical-align:.08em;background:var(--tone);box-shadow:0 0 8px var(--tone)}
#st-fps[data-tone=warn] b{color:var(--warn)}#st-fps[data-tone=crit] b{color:var(--crit)}`;

/** Header stat: status dot + fps number in the HUD's own type, with a sparkline of the last ~60 frame times. */
export class FpsChip {
  private root = document.createElement('div');
  private num = document.createElement('b');
  private cv = document.createElement('canvas');
  private g: CanvasRenderingContext2D | null;
  private style = document.createElement('style');
  private buf = new Float32Array(BARS * 2); // two frames per bar
  private tone: Tone | '' = '';

  constructor(host: HTMLElement) {
    host.classList.add('has-fps');
    this.style.textContent = CSS;
    document.head.appendChild(this.style);
    this.cv.width = CW;
    this.cv.height = CH;
    this.g = this.cv.getContext('2d');
    this.root.id = 'st-fps';
    this.root.className = 'st';
    const v = document.createElement('div');
    v.className = 'v';
    const label = document.createElement('i');
    label.textContent = 'fps';
    this.num.textContent = '--';
    v.append(this.num, label);
    this.root.append(this.cv, v);
    host.appendChild(this.root);
  }

  update(s: FrameSummary, meter: FrameMeter, cap: number): void {
    const target = targetFps(cap, s.p50);
    const tone = fpsTone(s.fps, target);
    this.num.textContent = s.fps ? s.fps.toFixed(0) : '--';
    if (tone !== this.tone) {
      this.tone = tone;
      this.root.dataset.tone = tone;
    }
    const g = this.g;
    if (!g) return;
    g.clearRect(0, 0, CW, CH);
    // Height 100% = 50 ms. A faint line marks the target frame time; bars above it are frames that were late.
    const full = 50;
    const base = CH - Math.max(1, (1000 / target / full) * CH);
    g.globalAlpha = 1;
    g.fillStyle = 'rgba(127,216,255,.38)';
    for (let x = 0; x < CW; x += 4) g.fillRect(x, Math.round(base), 2, 1);
    const n = meter.recent(this.buf);
    const bars = Math.floor(n / 2);
    const bw = CW / BARS; // 3 px per bar: 2 drawn, 1 gap
    for (let i = 0; i < bars; i++) {
      const ms = (this.buf[n - 2 * (bars - i)] + this.buf[n - 2 * (bars - i) + 1]) / 2;
      const h = Math.max(2, Math.min(1, ms / full) * CH);
      const tone = intervalTone(ms, target);
      g.globalAlpha = tone === 'ok' ? 0.6 : 0.95; // good frames recede, late ones stand out
      g.fillStyle = COLOR[tone];
      g.fillRect(CW - (bars - i) * bw, CH - h, bw - 1, h);
    }
  }
}
