// Scene entry (lazy chunk): wires the renderer rig, camera director, labels, debug hooks and the frame loop together.
// The pieces are explicit modules sharing one SceneCtx (see ctx.ts); this file only constructs them and starts the loop.
import { PerspectiveCamera, Scene } from 'three';
import type { Hud } from '../hud.ts';
import type { Store } from '../state.ts';
import { TIERS } from '../quality.ts';
import { Backdrop } from './backdrop.ts';
import { Director } from './camera.ts';
import { FOV, type SceneCtx } from './ctx.ts';
import { DebugOverlay, installControls, installSceneDump } from './debug.ts';
import { FrameLoop } from './frameloop.ts';
import { RenderRig, createRenderer, pickStart, qualityOf } from './governor.ts';
import { Labels } from './labels.ts';
import { U } from './materials.ts';
import { Universe } from './universe.ts';

export interface SceneOptions {
  container: HTMLElement;
  store: Store;
  hud: Hud;
  quality: string | null; // 'low' | 'high' | null (adaptive)
  q: string | null; // '0'..'4' fixed tier, 'auto' / null = capability guess + runtime governor
  qmax: string | null; // highest tier the governor may use
  fps: number; // 0 = uncapped
  view: string | null; // '2d' = fixed top-down camera
  debug: string | null; // raw ?debug value (null = parameter absent): the frame-rate overlay, see overlay.ts
  debugDefault: string | null; // LABSKY_DEBUG from the server
}

export function start(o: SceneOptions): void {
  const { container, store, hud } = o;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const motion = reduced ? 0.35 : 1;

  const renderer = createRenderer(container);
  const scene = new Scene();
  const camera = new PerspectiveCamera(FOV, 1, 0.1, 4000);
  const pick = pickStart(renderer, o.q, o.qmax);
  const tier = pick.choice.tier;

  const backdrop = new Backdrop(Math.round(2600 * TIERS[tier].stars), TIERS[tier].wan);
  scene.add(backdrop.group);
  const uni = new Universe(store, qualityOf(tier));
  scene.add(uni.group);
  const ctx: SceneCtx = {
    camera,
    hud,
    backdrop,
    uni,
    uScale: U.uScale,
    W: 1,
    H: 1,
    pr: 1,
    lay: { top: 80, term: { l: 0, t: 0, r: 0, b: 0 }, portrait: false },
  };

  const dir = new Director(ctx, motion, reduced, o.view === '2d');
  const labels = new Labels(ctx, dir);
  // The rig and the loop call into each other (a tier change rebuilds the universe), so the rig gets late-bound hooks.
  let loop: FrameLoop | null = null;
  const rig = new RenderRig(
    o,
    ctx,
    renderer,
    scene,
    pick,
    { rebuild: () => loop?.rebuild(), onResize: () => dir.applyOffset() },
    container,
  );
  rig.applyDust();
  new ResizeObserver(() => rig.resize()).observe(container);
  rig.resize();
  new ResizeObserver(() => labels.resetGateway()).observe(container);
  hud.onLayout = () => {
    ctx.lay = hud.layout();
  };

  const dbg = new DebugOverlay(o, renderer, ctx, rig, pick.gpuName);
  loop = new FrameLoop({ store, ctx, scene, rig, dir, labels, dbg, canvas: renderer.domElement, motion, fps: o.fps });
  if (dbg.show) installSceneDump(ctx, rig, dir, loop);
  if (location.search.includes('debug')) installControls(ctx, dir, loop);
  loop.start();
}
