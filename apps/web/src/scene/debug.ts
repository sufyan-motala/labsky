// Debug surfaces: the ?debug / ?fps overlay (FrameMeter, FpsChip, verbose panel) and the read-only window hooks
// `__labskyScene` (state dump) and `__labskyCtl` (screenshot controls). New state goes in __labskyScene, never in the
// perf-meter object (FrameMeter).
import type { WebGLRenderer } from 'three';
import type { LabEvent } from '@labsky/model';
import { FpsChip, FrameMeter, formatDebug, parseDebug, type DebugLevel } from '../overlay.ts';
import { percentile } from '../quality.ts';
import type { Director } from './camera.ts';
import type { SceneCtx } from './ctx.ts';
import type { FrameLoop } from './frameloop.ts';
import type { RenderRig } from './governor.ts';
import { TOOL_NAMES, pulsePos } from './universe/pulses.ts';
import { describeConstellations } from './universe/constellation-draw.ts';
import { ndcToX, ndcToY } from './math.ts';

export interface DebugOptions {
  fps: number; // 0 = uncapped
  debug: string | null; // raw ?debug value (null = parameter absent)
  debugDefault: string | null; // LABSKY_DEBUG from the server
}

export class DebugOverlay {
  readonly level: DebugLevel;
  readonly meter: FrameMeter | null;
  private readonly chip: FpsChip | null;
  private readonly panel: HTMLElement | null;
  private readonly renderer: WebGLRenderer;
  private readonly ctx: SceneCtx;
  private readonly rig: RenderRig;
  private readonly fps: number;
  private readonly gpuName: string;
  private at = 0;

  constructor(o: DebugOptions, renderer: WebGLRenderer, ctx: SceneCtx, rig: RenderRig, gpuName: string) {
    this.level = parseDebug(o.debug, o.debugDefault);
    this.renderer = renderer;
    this.ctx = ctx;
    this.rig = rig;
    this.fps = o.fps;
    this.gpuName = gpuName;
    const show = this.level !== 'off';
    this.meter = show ? new FrameMeter(o.fps) : null;
    // fps = the header chip only (second header row); verbose = the chip plus a detail panel in the corner.
    this.chip = show ? new FpsChip(document.getElementById('top') ?? document.body) : null;
    this.panel = this.level === 'verbose' ? document.createElement('div') : null;
    if (this.panel) {
      this.panel.style.cssText =
        'position:fixed;right:8px;bottom:6px;font:11px/1.35 ui-monospace,monospace;white-space:pre;text-align:right;color:#8fa;background:#04080e;border:1px solid rgba(143,255,170,.18);padding:3px 7px;pointer-events:none;z-index:9';
      document.body.appendChild(this.panel);
      // Draw calls and triangles are summed over every pass of a frame (bloom, output), not just the last one.
      renderer.info.autoReset = false;
    }
  }

  get show(): boolean {
    return this.level !== 'off';
  }

  /** Start of a frame: the verbose panel sums draw calls over the whole frame. */
  beginFrame(): void {
    if (this.level === 'verbose') this.renderer.info.reset();
  }

  /** After the render: refreshes the chip and panel at most twice a second. */
  update(now: number): void {
    const meter = this.meter;
    if (!meter || now - this.at <= 500) return;
    this.at = now;
    const sum = meter.summary();
    this.chip?.update(sum, meter, this.fps);
    if (!this.panel) return;
    const ri = this.renderer.info;
    const rig = this.rig;
    const heap = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
    this.panel.textContent = formatDebug(this.level, sum, {
      cap: this.fps,
      tier: rig.tier,
      tierMode: rig.choice.auto ? 'auto' : 'fixed',
      tierMax: rig.choice.max,
      pixelRatio: this.ctx.pr,
      width: this.renderer.domElement.width,
      height: this.renderer.domElement.height,
      jsP95: rig.costWin.length ? percentile(rig.costWin, 0.95) : NaN,
      calls: ri.render.calls,
      triangles: ri.render.triangles,
      geometries: ri.memory.geometries,
      textures: ri.memory.textures,
      bodies: this.ctx.uni.bodies.length,
      gpu: this.gpuName,
      heapMB: heap ? heap.usedJSHeapSize / 1e6 : NaN,
    });
  }
}

type Win = Record<string, unknown>;

/** Read-only introspection for debugging on the kiosk (`?debug` in the URL). */
export function installSceneDump(ctx: SceneCtx, rig: RenderRig, dir: Director, loop: FrameLoop): void {
  (window as unknown as Win).__labskyScene = () => ({
    frames: loop.frames,
    level: rig.level,
    ladderAt: rig.ladderAt,
    tier: rig.tier,
    auto: rig.choice.auto,
    cost: +rig.lastCost.toFixed(1),
    pr: ctx.pr,
    cam: ctx.camera.position.toArray().map((v) => +v.toFixed(1)),
    dist: +dir.cur.dist.toFixed(1),
    bodies: ctx.uni.bodies.length,
    activity: +ctx.uni.activity.toFixed(2),
    embers: ctx.uni.bodies.filter((b) => b.ember > 0).map((b) => `${b.e.label}:${b.ember.toFixed(3)}`),
    emberHalfLifeH: +(ctx.uni.emberHl / 3600).toFixed(2),
    hot: ctx.uni.edges.filter((e) => e.heat > 0).length,
    meteors: ctx.uni.mtBody.filter((b) => b >= 0).length,
    fx: ctx.uni.bodies
      .filter((b) => b.nova > 0 || b.deploy > 0)
      .map((b) => `${b.e.label}:${b.nova.toFixed(2)}/${b.deploy.toFixed(2)}`),
    pulses: ctx.uni.beams
      .filter((b) => b.tool > 0 && pulsePos(b.age, b.travel) >= 0)
      .map(
        (b) => `${ctx.uni.bodies[b.from].e.label}:${TOOL_NAMES[b.tool - 1]}:${pulsePos(b.age, b.travel).toFixed(2)}`,
      ),
    moons: ctx.uni.bodies.filter((b) => b.moon).map((b) => `${b.e.label}:${b.moon?.[0].toFixed(2)}/${b.moon?.[1]}`),
    constellations: describeConstellations(ctx.uni),
    beams: ctx.uni.beams.filter((b) => b.on).map((b) => `${ctx.uni.bodies[b.from].e.label}:#${b.color.getHexString()}`),
    extent: ctx.uni.extent,
    phase: dir.phase,
    phaseT: +dir.phaseT.toFixed(1),
    zw: +dir.zw.toFixed(2),
    spotId: dir.spotId,
    replayLeft: loop.replay.length,
    fit: {
      mul: +dir.fit.mul.toFixed(2),
      ox: Math.round(dir.fit.ox),
      oy: Math.round(dir.fit.oy),
      lim: [...dir.lim].map(Math.round),
      lay: ctx.lay,
    },
  });
}

/** Debug-only controls for screenshots and manual checks (`?debug`). */
export function installControls(ctx: SceneCtx, dir: Director, loop: FrameLoop): void {
  (window as unknown as Win).__labskyCtl = {
    spot(id: string, s = 30) {
      const i = ctx.uni.byId.get(id);
      if (i === undefined) return false;
      dir.debugSpot(i, s);
      return true;
    },
    overview(s = 60) {
      dir.debugOverview(s);
    },
    /** Sim-time multiplier, for capturing camera sequences on slow software renderers. */
    speed(k = 1) {
      loop.dbgSpeed = Math.max(0.1, Math.min(20, k));
    },
    fire(e: LabEvent) {
      ctx.hud.events([e]);
      return ctx.uni.event(e);
    },
    where(id: string) {
      const i = ctx.uni.byId.get(id);
      if (i === undefined) return null;
      const v = ctx.uni.bodies[i].pos.clone().project(ctx.camera);
      return [Math.round(ndcToX(v.x, ctx.W)), Math.round(ndcToY(v.y, ctx.H))];
    },
  };
}
