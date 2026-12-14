// Frame-rate overlay (`?debug`, or LABSKY_DEBUG for every screen). Lives in the lazy scene chunk, so a page that
// never shows it pays nothing. The meter is a fixed ring buffer: no allocation per frame, one sort per refresh.

/** off = nothing; fps = just the number; verbose = frame times, hitches, tier, GPU, draw calls. */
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
    return { n, fps: 1000 / avg, avg, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: s[n - 1], hitches: this.hitches, total: this.n };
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
  if (level === 'off') return '';
  const head = `${s.fps ? s.fps.toFixed(0) : '--'} fps`;
  if (level === 'fps') return head;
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
