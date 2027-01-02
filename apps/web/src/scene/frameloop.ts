// The frame loop: data hooks (store -> universe), the simulation step, camera + labels, render, governor feed.
// Everything per frame is a method on this object (bound once); nothing is allocated inside the loop.
import type { Scene } from 'three';
import type { LabEvent } from '@labsky/model';
import type { Store } from '../state.ts';
import { focusStep, type Director } from './camera.ts';
import type { SceneCtx } from './ctx.ts';
import type { DebugOverlay } from './debug.ts';
import type { RenderRig } from './governor.ts';
import { qualityOf } from './governor.ts';
import type { Labels } from './labels.ts';
import { U, shaderTime } from './materials.ts';
import { createLossGuard, readLastReload, writeLastReload, type LossAction } from './contextloss.ts';
import { Universe } from './universe.ts';
import { carryEmbers, dropEmbers } from './universe/afterglow.ts';
import { carryFlights, carryOrbits, dropFlights } from './universe/carry.ts';
import { dropRuns } from './universe/constellation.ts';
import { carryLinks } from './universe/links-build.ts';
import { dropMoons } from './universe/pulses.ts';

const REPLAY = 6; // events from the first snapshot replayed as beams once the scene is up
const REBUILD_GAP_MS = 1500; // topology changes rebuild the universe at most this often

export interface LoopParts {
  store: Store;
  ctx: SceneCtx;
  scene: Scene;
  rig: RenderRig;
  dir: Director;
  labels: Labels;
  dbg: DebugOverlay;
  canvas: HTMLCanvasElement;
  motion: number;
  fps: number; // 0 = uncapped
}

export class FrameLoop {
  frames = 0;
  focus = 0;
  clock = 0;
  dbgSpeed = 1;
  readonly replay: LabEvent[];
  private replayAt = 1.4;
  private topoDirty = false;
  private refreshDirty = false;
  private lastBuild = performance.now();
  private readonly queued: LabEvent[] = [];
  private last = performance.now();
  private lastFrame = 0;
  private raf = 0;
  private readonly p: LoopParts;
  private readonly minFrame: number;
  private readonly measure: boolean;

  constructor(p: LoopParts) {
    this.p = p;
    this.minFrame = p.fps > 0 ? 1000 / p.fps - 1.5 : 0;
    // JS cost per frame feeds the governor, and the verbose overlay shows it. The fps-only overlay measures nothing extra.
    this.measure = (p.rig.choice.auto && p.fps === 0) || p.dbg.level === 'verbose';
    this.replay = p.store.recent.filter((e) => e.target || e.actor).slice(-REPLAY);
    p.store.on((c) => {
      if (c.reset && p.store.replaying) {
        // Only a replay's rewind resets while replaying. Work not drawn yet is as much in the future as its glow.
        dropEmbers(p.ctx.uni);
        dropRuns(p.ctx.uni.cn.tr);
        dropMoons(p.ctx.uni);
        dropFlights(p.ctx.uni);
        this.queued.length = 0;
        this.replay.length = 0;
      }
      if (c.topo) this.topoDirty = true;
      if (c.metrics || c.sources || c.edges) this.refreshDirty = true;
      if (!c.reset) for (const e of c.events) if (e.target || e.actor) this.queued.push(e);
      if (this.queued.length > 40) this.queued.splice(0, this.queued.length - 40);
    });
  }

  /** A new universe for the current tier; the gateway, the orbits, the links, the flights, the impacts and the spotlight subject carry over. */
  rebuild(): void {
    const { ctx, scene, store, rig, dir } = this.p;
    const old = ctx.uni;
    ctx.uni = new Universe(store, qualityOf(rig.tier));
    carryOrbits(ctx.uni, old);
    carryLinks(ctx.uni, old);
    carryFlights(ctx.uni, old);
    carryEmbers(ctx.uni, old, performance.now());
    ctx.uni.gateway.copy(old.gateway);
    ctx.uni.gwSize = old.gwSize;
    ctx.uni.wpp = old.wpp;
    ctx.uni.activity = old.activity;
    ctx.uni.pulse = old.pulse;
    scene.add(ctx.uni.group);
    old.dispose();
    rig.applyDust();
    dir.rebind();
  }

  /** Starts rendering: context-loss and tab-visibility handling, the first frame, the boot overlay fade. */
  start(): void {
    const { canvas, ctx } = this.p;
    document.addEventListener('visibilitychange', () => {
      cancelAnimationFrame(this.raf);
      if (!document.hidden && !this.p.rig.renderer.getContext().isContextLost()) {
        this.last = performance.now();
        this.raf = requestAnimationFrame(this.tick);
      }
    });
    this.watchContext(canvas);
    const core = ctx.uni.bodies[0].e.metrics;
    ctx.backdrop.setWan(core?.rx, core?.tx);
    this.raf = requestAnimationFrame(this.tick);
    requestAnimationFrame(() => {
      canvas.classList.add('on');
      document.getElementById('boot')?.classList.add('off');
    });
  }

  /**
   * GPU context loss (unattended wall screen): pause, and resume when the browser restores it. three.js rebuilds its own
   * state on restore and re-uploads buffers, textures, programs and the composer's render targets lazily (its property
   * tables are reset), so nothing of the universe has to be recreated; we only re-apply sizes and reset the clock.
   * No restore within RESTORE_MS reloads the page, at most once per RELOAD_GUARD_MS (contextloss.ts).
   */
  private watchContext(canvas: HTMLCanvasElement): void {
    const guard = createLossGuard(readLastReload(), writeLastReload);
    let poll = 0;
    const act = (a: LossAction): void => {
      if (a === 'pause') {
        cancelAnimationFrame(this.raf);
        this.raf = 0;
        poll = window.setInterval(() => act(guard.poll(Date.now())), 1000);
      } else if (a === 'resume') {
        clearInterval(poll);
        this.p.rig.resize();
        this.last = performance.now();
        if (!document.hidden && !this.raf) this.raf = requestAnimationFrame(this.tick);
      } else if (a === 'reload') location.reload();
    };
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      act(guard.lost(Date.now()));
    });
    canvas.addEventListener('webglcontextrestored', () => act(guard.restored(Date.now())));
  }

  /** Applies what the store reported since the last frame to the universe. */
  private syncData(now: number): void {
    const { ctx } = this.p;
    const backdrop = ctx.backdrop;
    if (this.topoDirty && now - this.lastBuild > REBUILD_GAP_MS) {
      this.topoDirty = false;
      this.lastBuild = now;
      this.rebuild();
    }
    if (this.refreshDirty) {
      this.refreshDirty = false;
      ctx.uni.refresh();
      const core = ctx.uni.bodies[0].e.metrics;
      backdrop.setWan(core?.rx, core?.tx);
    }
    if (this.queued.length && !this.topoDirty) for (const e of this.queued.splice(0)) ctx.uni.event(e);
    // First-snapshot events, replayed one by one so the sky does not open silent.
    if (this.replay.length && this.clock >= this.replayAt && !this.topoDirty) {
      ctx.uni.event(this.replay.shift()!);
      this.replayAt = this.clock + 0.9;
    }
  }

  /** Simulation step: the motion clock, spotlight dimming, shader uniforms, the universe. */
  private advance(dt: number): void {
    const { ctx, dir, motion } = this.p;
    this.clock += dt * motion;
    U.uTime.value = shaderTime(this.clock);
    // Spotlight focus: everything else dims a little so the subject reads at a glance.
    this.focus = focusStep(this.focus, dir.phase === 'spot', dir.phaseT, dt);
    if (dir.dimmed && dir.phase !== 'spot' && this.focus < 0.01) {
      dir.dimmed = false;
      ctx.uni.setSpotlight(-1);
    }
    ctx.uni.wpp = (dir.cur.dist * ctx.pr) / U.uScale.value;
    U.uNear.value = 0.5 + (dir.cur.dist * 0.55 - 0.5) * this.focus;
    ctx.uni.update(this.clock, dt, motion, this.focus);
  }

  private readonly tick = (now: number): void => {
    const { ctx, scene, rig, dir, labels, dbg } = this.p;
    this.raf = requestAnimationFrame(this.tick);
    if (this.minFrame && now - this.lastFrame < this.minFrame) return;
    dbg.meter?.tick(now);
    const dtMs = now - this.last;
    this.last = now;
    this.lastFrame = now;
    const dt = rig.smoothDt(Math.min(0.1, dtMs / 1000)) * this.dbgSpeed;
    const frameStart = this.measure ? performance.now() : 0;

    rig.ladderTick(now, dtMs, dt);
    this.syncData(now);
    this.advance(dt);
    dir.update(dt, this.clock);
    labels.update(dt, this.clock);
    ctx.hud.declutter(now);

    dbg.beginFrame();
    rig.render(scene, dt);
    this.frames++;
    dbg.update(now);
    if (this.measure) {
      // Cost = JS time of the whole frame (cheap, every frame, does not disturb the GPU pipeline). Measured on the
      // kiosk: blocking probes (gl.finish / readPixels) cost a weak iGPU enough frames to trip the degrade ladder.
      // The GPU's verdict is the frame interval instead: a tier that does not fit is dropped again within seconds.
      const cost = performance.now() - frameStart;
      rig.lastCost = cost;
      rig.govern(now, dtMs, cost);
    }
  };
}
