// Renderer / composer / bloom and the quality-tier glue: picks the starting tier, applies tier changes live, runs the
// runtime governor and the tier-0 degrade ladder. The decisions themselves are pure and live in quality.ts.
import { ACESFilmicToneMapping, Color, type Scene, Vector2, WebGLRenderer } from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import {
  TIERS,
  clampTier,
  dustFor,
  effective,
  govAction,
  governorStep,
  ladderPixelRatio,
  ladderSamples,
  ladderSlow,
  newGov,
  nextLevel,
  parseChoice,
  pickTier,
  slowThreshold,
  starsFor,
  type Choice,
  type Effective,
  type GovState,
  type Tier,
} from '../quality.ts';
import { U } from './materials.ts';
import { TAN, type SceneCtx } from './ctx.ts';
import type { Quality } from './universe.ts';

export interface GovernorOptions {
  quality: string | null; // 'low' | 'high' | null (adaptive)
  q: string | null;
  qmax: string | null;
  fps: number; // 0 = uncapped
}

/** The tier-dependent knobs the universe builds its geometry from. */
export function qualityOf(t: Tier): Quality {
  const s = TIERS[t];
  return {
    dust: s.dust,
    edgeSegs: s.edgeSegs,
    trailSegs: s.trailSegs,
    sun: s.sun,
    ring: s.ring,
    downloads: s.downloads,
    packets: s.packets,
  };
}

/** The last stable tier and banned tiers survive reloads within the browser session (no re-climb on every F5). */
export function readStored(): { tier: Tier | null; banned: boolean[] | undefined } {
  try {
    const v = JSON.parse(sessionStorage.getItem('labsky.q') ?? 'null') as { tier?: number; banned?: boolean[] } | null;
    if (v && typeof v.tier === 'number')
      return { tier: clampTier(v.tier), banned: Array.isArray(v.banned) ? v.banned.map(Boolean) : undefined };
  } catch {
    /* unavailable */
  }
  return { tier: null, banned: undefined };
}

export function createRenderer(container: HTMLElement): WebGLRenderer {
  const renderer = new WebGLRenderer({ antialias: false, powerPreference: 'high-performance', stencil: false });
  renderer.setClearColor(new Color('#02040a'), 1);
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.15;
  container.appendChild(renderer.domElement);
  return renderer;
}

export interface TierPick {
  choice: Choice;
  banned: boolean[] | undefined;
  gpuName: string;
}

/** Quality tiers (src/quality.ts): chosen from the GPU string unless ?q= pins one; the governor then moves between tiers. */
export function pickStart(renderer: WebGLRenderer, q: string | null, qmax: string | null): TierPick {
  const gl = renderer.getContext();
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  const nav = navigator as Navigator & { deviceMemory?: number };
  const gpuName = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : '';
  const picked = pickTier({
    renderer: gpuName,
    dpr: devicePixelRatio || 1,
    deviceMemory: nav.deviceMemory,
    cores: nav.hardwareConcurrency,
    width: innerWidth,
    height: innerHeight,
  });
  const stored = readStored();
  return { choice: parseChoice(q, qmax, picked, stored.tier), banned: stored.banned, gpuName };
}

/** Parts of the scene the rig has to call back into. */
export interface RigHooks {
  rebuild(): void; // the universe depends on the tier: rebuild it
  onResize(): void; // the view offset has to be re-applied after a resize
}

export class RenderRig {
  readonly renderer: WebGLRenderer;
  readonly composer: EffectComposer;
  readonly choice: Choice;
  readonly gov: GovState;
  readonly adaptive: boolean;
  tier: Tier;
  /** Inside tier 0 the original degrade ladder still exists as the last resort: 0 full, 1 no bloom, 2 half dust, 3 lower pixel ratio. */
  level: number;
  ladderAt = 0;
  lastCost = 0;
  readonly costWin: number[] = [];
  private eff: Effective;
  private bloomK: number;
  private readonly bloom: UnrealBloomPass;
  private readonly ctx: SceneCtx;
  private readonly container: HTMLElement;
  private readonly hooks: RigHooks;
  private readonly fps: number;
  private readonly slow: number;
  private readonly startAt = performance.now();
  private tierAt = 0; // when the tier last changed (the legacy ladder must not read the rebuild hitch as a verdict)
  private smoothed = 0;
  private readonly samples = new Float32Array(240);
  private ns = 0;
  private sampleT = 0;

  constructor(
    o: GovernorOptions,
    ctx: SceneCtx,
    renderer: WebGLRenderer,
    scene: Scene,
    pick: TierPick,
    hooks: RigHooks,
    container: HTMLElement,
  ) {
    this.ctx = ctx;
    this.container = container;
    this.renderer = renderer;
    this.hooks = hooks;
    this.fps = o.fps;
    this.slow = slowThreshold(o.fps);
    this.choice = pick.choice;
    this.tier = pick.choice.tier;
    this.eff = this.fitTier(this.tier, innerWidth, innerHeight);
    this.level = this.tier === 0 && o.quality === 'low' ? 2 : 0;
    ctx.pr = this.level ? Math.min(this.eff.pr, 1) : this.eff.pr;
    this.adaptive = o.quality !== 'high';
    // A fixed ?q only collects stats for the debug line: tier 0 / max 0 can neither climb nor drop.
    const now = performance.now();
    this.gov = this.choice.auto ? newGov(this.tier, this.choice.max, now, pick.banned) : newGov(0, 0, now);

    this.composer = new EffectComposer(renderer);
    this.bloomK = this.eff.bloom;
    this.applySamples();
    this.composer.addPass(new RenderPass(scene, ctx.camera));
    this.bloom = new UnrealBloomPass(new Vector2(256, 256), TIERS[this.tier].glow, 0.5, 0.2);
    // Half-resolution bloom: the pass already blurs at /2 internally; feeding it /2 sizes keeps the
    // whole chain at a quarter of the pixels, which is what makes bloom affordable on an iGPU.
    const bloomSetSize = this.bloom.setSize.bind(this.bloom);
    this.bloom.setSize = (w: number, h: number) =>
      bloomSetSize(Math.max(1, w * this.bloomK), Math.max(1, h * this.bloomK));
    this.composer.addPass(this.bloom);
    this.composer.addPass(new OutputPass());
  }

  /** Pixel ratio / MSAA / bloom size of the tier, degraded to fit the GPU-memory budget on very large buffers. */
  private fitTier(t: Tier, w: number, h: number): Effective {
    return effective(t, w, h, devicePixelRatio || 1);
  }

  resize(): void {
    const { ctx, renderer, composer, container } = this;
    ctx.W = Math.max(1, container.clientWidth);
    ctx.H = Math.max(1, container.clientHeight);
    if (this.level === 0) {
      this.eff = this.fitTier(this.tier, ctx.W, ctx.H);
      ctx.pr = this.eff.pr;
      this.bloomK = this.eff.bloom;
      this.applySamples();
    }
    renderer.setPixelRatio(ctx.pr);
    renderer.setSize(ctx.W, ctx.H, false);
    composer.setPixelRatio(ctx.pr);
    composer.setSize(ctx.W, ctx.H);
    ctx.camera.aspect = ctx.W / ctx.H;
    ctx.lay = ctx.hud.layout();
    this.hooks.onResize();
    U.uScale.value = (ctx.H * ctx.pr) / (2 * TAN);
    U.uPR.value = ctx.pr;
  }

  /** MSAA on the composer targets (WebGL2 multisampled render targets: no context re-creation needed). */
  private applySamples(): void {
    const c = this.composer;
    for (const rt of [c.renderTarget1, c.renderTarget2]) {
      // Only the first target is ever drawn into (no pass swaps), so only it pays for multisampling.
      const n = rt === c.renderTarget1 ? this.eff.msaa : 0;
      if (rt.samples === n) continue;
      rt.samples = n;
      rt.dispose(); // reallocated with the new sample count on next use
    }
  }

  applyDust(): void {
    this.ctx.uni.setDust(dustFor(this.level));
    this.ctx.backdrop.setStars(starsFor(this.level));
  }

  /** Moves to another tier live: geometry that depends on the tier is rebuilt, the rest is just re-parameterised. */
  applyTier(t: Tier): void {
    const { ctx } = this;
    const old = TIERS[this.tier];
    this.tier = t;
    this.tierAt = performance.now();
    const s = TIERS[t];
    this.level = 0;
    this.eff = this.fitTier(t, ctx.W, ctx.H);
    ctx.pr = this.eff.pr;
    this.bloomK = this.eff.bloom;
    this.bloom.strength = s.glow;
    this.applySamples();
    if (s.stars !== old.stars) ctx.backdrop.setDensity(Math.round(2600 * s.stars));
    ctx.backdrop.setWanCount(s.wan);
    this.smoothed = 0;
    this.resize();
    this.hooks.rebuild();
    this.ns = 0;
    this.sampleT = 0;
    console.info('labsky: tier ->', t, 'pr', ctx.pr.toFixed(2), 'msaa', this.eff.msaa, 'bloom', this.eff.bloom);
  }

  /** Higher tiers smooth the motion clock (exponential, frame-rate independent enough at 30..144 fps). */
  smoothDt(dtRaw: number): number {
    const sm = TIERS[this.tier].dtSmooth;
    if (sm <= 0) return dtRaw;
    this.smoothed = this.smoothed ? this.smoothed * sm + dtRaw * (1 - sm) : dtRaw;
    return this.smoothed;
  }

  /** The last tier / banned tiers, for the next reload in this browser session. */
  private remember(): void {
    try {
      sessionStorage.setItem('labsky.q', JSON.stringify({ tier: this.tier, banned: this.gov.banned }));
    } catch {
      /* private mode */
    }
  }

  /** Feeds the governor this frame's interval and JS cost; applies the tier it asks for. */
  govern(now: number, dtMs: number, cost: number | undefined): void {
    if (cost !== undefined) {
      this.costWin.push(cost);
      if (this.costWin.length > 60) this.costWin.shift();
    }
    if (this.fps !== 0) return;
    const t = governorStep(this.gov, now, dtMs, cost);
    const act = govAction(t, this.tier, this.level, this.choice.auto);
    if (act === 'apply') {
      this.applyTier(t as Tier);
      this.remember();
    } else if (act === 'sync') this.gov.tier = this.tier;
  }

  /** The tier-0 last-resort ladder: samples frame intervals and degrades one step when the 95th percentile is slow. */
  ladderTick(now: number, dtMs: number, dt: number): void {
    if (!ladderSamples(this.adaptive, this.tier, dtMs, this.choice.auto, now - this.startAt, now - this.tierAt)) return;
    this.samples[this.ns++ % this.samples.length] = dtMs;
    this.sampleT += dt;
    if (this.sampleT > 3 && this.ns >= 30) {
      const s = this.samples.slice(0, Math.min(this.ns, this.samples.length)).sort();
      if (ladderSlow(s, this.slow)) this.stepDown();
      this.ns = 0;
      this.sampleT = 0;
    }
  }

  private stepDown(): void {
    const ctx = this.ctx;
    const next = nextLevel(this.level, ctx.pr);
    if (next < 0) return;
    this.level = next;
    if (next === 2) this.applyDust();
    else if (next === 3) {
      ctx.pr = ladderPixelRatio(ctx.pr);
      this.resize();
    }
    this.ladderAt = Math.round((performance.now() - this.startAt) / 1000);
    console.info('labsky: quality ->', this.level, 'pr', ctx.pr.toFixed(2));
  }

  render(scene: Scene, dt: number): void {
    if (this.level === 0) this.composer.render(dt);
    else this.renderer.render(scene, this.ctx.camera);
  }
}
