// Scene entry (lazy chunk): renderer, bloom, adaptive quality, autopilot camera and spotlight.
import {
  ACESFilmicToneMapping,
  Color,
  PerspectiveCamera,
  Scene,
  Vector2,
  Vector3,
  WebGLRenderer,
} from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { FpsChip, FrameMeter, formatDebug, parseDebug } from '../overlay.ts';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import type { LabEvent } from '@labsky/model';
import type { Hud, Layout } from '../hud.ts';
import type { Store } from '../state.ts';
import {
  GOV,
  TIERS,
  clampTier,
  governorStep,
  newGov,
  parseChoice,
  percentile,
  pickTier,
  effective,
  stats,
  type Tier,
} from '../quality.ts';
import { Backdrop } from './backdrop.ts';
import { U } from './materials.ts';
import { Universe, type Quality } from './universe.ts';

export interface SceneOptions {
  container: HTMLElement;
  store: Store;
  hud: Hud;
  quality: string | null; // 'low' | 'high' | null (adaptive)
  q: string | null; // '0'..'4' fixed tier, 'auto' / null = capability guess + runtime governor
  qmax: string | null; // highest tier the governor may use
  fps: number; // 0 = uncapped
  debug: string | null; // raw ?debug value (null = parameter absent): the frame-rate overlay, see overlay.ts
  debugDefault: string | null; // LABSKY_DEBUG from the server
}

const FOV = 46;
// Autopilot rhythm for a wall: the overview is home (~75 % of the time, slow orbit only). A spotlight is a gentle
// partial zoom (the subject's galaxy and the sun stay in frame): ~3 s ease in, ~8 s dwell, ~3 s ease out, at most
// one per ~40 s. Crit alerts still take over at once.
const OVERVIEW_S = 30; // from the start of the ease-out to the next spotlight
const FIRST_SPOT_S = 18;
const EASE_S = 3;
const DWELL_S = 8;
const SPOT_S = EASE_S + DWELL_S;
const CRIT_SPOT_S = EASE_S + 13;
const CARD_DELAY_S = EASE_S * 0.8;
const ORBIT = 0.02; // overview azimuth drift, rad/s (a full turn every ~5 min)
const SPOT_FOCUS = 0.55; // how far the rest of the sky dims while a spotlight dwells
const SPOT_MIN = 0.42; // spotlight distance limits, as a fraction of the overview distance
const SPOT_MAX = 0.68;
const REPLAY = 6; // events from the first snapshot replayed as beams once the scene is up
const TAN = Math.tan((FOV * Math.PI) / 360);
const HOST_TAGS = Array.from({ length: 12 }, (_, i) => 'h' + i);

/** The last stable tier and banned tiers survive reloads within the browser session (no re-climb on every F5). */
function readStored(): { tier: Tier | null; banned: boolean[] | undefined } {
  try {
    const v = JSON.parse(sessionStorage.getItem('labsky.q') ?? 'null') as { tier?: number; banned?: boolean[] } | null;
    if (v && typeof v.tier === 'number') return { tier: clampTier(v.tier), banned: Array.isArray(v.banned) ? v.banned.map(Boolean) : undefined };
  } catch {
    /* unavailable */
  }
  return { tier: null, banned: undefined };
}

export function start(o: SceneOptions): void {
  const { container, store, hud } = o;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const motion = reduced ? 0.35 : 1;

  const renderer = new WebGLRenderer({ antialias: false, powerPreference: 'high-performance', stencil: false });
  renderer.setClearColor(new Color('#02040a'), 1);
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.15;
  container.appendChild(renderer.domElement);

  const scene = new Scene();
  const camera = new PerspectiveCamera(FOV, 1, 0.1, 4000);

  // Quality tiers (src/quality.ts): 0 = the original look/cost, 4 = most fidelity. Chosen from the GPU string
  // unless ?q= pins one; a runtime governor then moves between tiers without reloads.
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
  const store0 = readStored();
  const choice = parseChoice(o.q, o.qmax, picked, store0.tier);
  let tier: Tier = choice.tier;
  // Inside tier 0 the original degrade ladder still exists as the last resort:
  // 0 full, 1 no bloom, 2 half dust, 3 lower pixel ratio.
  // Pixel ratio / MSAA / bloom size of the tier, degraded to fit the GPU-memory budget on very large buffers.
  const fitTier = (t: Tier, w: number, h: number) => effective(t, w, h, devicePixelRatio || 1);
  let eff = fitTier(tier, innerWidth, innerHeight);
  let level = tier === 0 && o.quality === 'low' ? 2 : 0;
  let pr = level ? Math.min(eff.pr, 1) : eff.pr;
  const adaptive = o.quality !== 'high';
  const dustFor = (l: number) => (l >= 2 ? 0.5 : 1);
  const qualityOf = (t: Tier): Quality => {
    const s = TIERS[t];
    return { dust: s.dust, edgeSegs: s.edgeSegs, trailSegs: s.trailSegs, sun: s.sun, ring: s.ring, downloads: s.downloads, packets: s.packets };
  };

  const backdrop = new Backdrop(Math.round(2600 * TIERS[tier].stars), TIERS[tier].wan);
  scene.add(backdrop.group);
  let uni = new Universe(store, qualityOf(tier));
  scene.add(uni.group);
  applyDust();

  const composer = new EffectComposer(renderer);
  let bloomK = eff.bloom;
  applySamples();
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(new Vector2(256, 256), TIERS[tier].glow, 0.5, 0.2);
  // Half-resolution bloom: the pass already blurs at /2 internally; feeding it /2 sizes keeps the
  // whole chain at a quarter of the pixels, which is what makes bloom affordable on an iGPU.
  const bloomSetSize = bloom.setSize.bind(bloom);
  bloom.setSize = (w: number, h: number) => bloomSetSize(Math.max(1, w * bloomK), Math.max(1, h * bloomK));
  composer.addPass(bloom);
  composer.addPass(new OutputPass());

  let W = 1;
  let H = 1;
  let lay: Layout = { top: 80, term: { l: 0, t: 0, r: 0, b: 0 }, portrait: false };
  // Framing: a distance multiplier and a screen shift (view offset, CSS px) solved continuously so galaxy
  // cores stay clear of the HUD and the universe fills whatever frame it is given (see fitFrame()).
  const fit = { mul: 1, ox: 0, oy: 0, elev: 0 };
  function resize(): void {
    W = Math.max(1, container.clientWidth);
    H = Math.max(1, container.clientHeight);
    if (level === 0) {
      eff = fitTier(tier, W, H);
      pr = eff.pr;
      bloomK = eff.bloom;
      applySamples();
    }
    renderer.setPixelRatio(pr);
    renderer.setSize(W, H, false);
    composer.setPixelRatio(pr);
    composer.setSize(W, H);
    camera.aspect = W / H;
    lay = hud.layout();
    applyOffset();
    U.uScale.value = (H * pr) / (2 * TAN);
    U.uPR.value = pr;
  }
  function applyOffset(): void {
    camera.setViewOffset(W, H, fit.ox, fit.oy, W, H);
    camera.updateProjectionMatrix();
  }
  new ResizeObserver(resize).observe(container);
  resize();

  /** MSAA on the composer targets (WebGL2 multisampled render targets: no context re-creation needed). */
  function applySamples(): void {
    for (const rt of [composer.renderTarget1, composer.renderTarget2]) {
      // Only the first target is ever drawn into (no pass swaps), so only it pays for multisampling.
      const n = rt === composer.renderTarget1 ? eff.msaa : 0;
      if (rt.samples === n) continue;
      rt.samples = n;
      rt.dispose(); // reallocated with the new sample count on next use
    }
  }

  /** Moves to another tier live: geometry that depends on the tier is rebuilt, the rest is just re-parameterised. */
  function applyTier(t: Tier): void {
    const old = TIERS[tier];
    tier = t;
    tierAt = performance.now();
    const s = TIERS[t];
    level = 0;
    eff = fitTier(t, W, H);
    pr = eff.pr;
    bloomK = eff.bloom;
    bloom.strength = s.glow;
    applySamples();
    if (s.stars !== old.stars) backdrop.setDensity(Math.round(2600 * s.stars));
    backdrop.setWanCount(s.wan);
    smoothDt = 0;
    resize();
    rebuild();
    ns = 0;
    sampleT = 0;
    console.info('labsky: tier ->', t, 'pr', pr.toFixed(2), 'msaa', eff.msaa, 'bloom', eff.bloom);
  }

  function applyDust(): void {
    uni.setDust(dustFor(level));
    backdrop.setStars(level >= 2 ? 0.6 : 1);
  }

  // ------------------------------------------------------------ data hooks
  let topoDirty = false;
  let lastBuild = performance.now();
  let refreshDirty = false;
  const queued: LabEvent[] = [];
  store.on((c) => {
    if (c.topo) topoDirty = true;
    if (c.metrics || c.sources || c.edges) refreshDirty = true;
    if (!c.reset) for (const e of c.events) if (e.target || e.actor) queued.push(e);
    if (queued.length > 40) queued.splice(0, queued.length - 40);
  });

  hud.onLayout = () => {
    lay = hud.layout();
  };

  function rebuild(): void {
    const old = uni;
    uni = new Universe(store, qualityOf(tier));
    uni.gateway.copy(old.gateway);
    uni.gwSize = old.gwSize;
    uni.wpp = old.wpp;
    scene.add(uni.group);
    old.dispose();
    applyDust();
    spotIdx = spotId ? (uni.byId.get(spotId) ?? -1) : -1;
    if (spotIdx < 0 && spotId) endSpot();
    else if (spotIdx >= 0) uni.setSpotlight(spotIdx);
  }

  // ------------------------------------------------------------ autopilot camera
  // The camera sits at target + dir * dist. Two poses are computed every frame: the overview (slow orbit around
  // the whole lab) and the spotlight (same viewing direction, dollied part-way towards the subject). `zw` ramps
  // linearly between them over EASE_S and is applied through smoothstep, so moves ease in AND out; a light
  // exponential follow on top absorbs any target switch (e.g. a crit interrupting a spotlight).
  const cur = { dir: new Vector3(), dist: 120, target: new Vector3() };
  const want = { dir: new Vector3(), dist: 120, target: new Vector3() };
  const spotPose = { target: new Vector3(), dist: 60 };
  let zw = 0;
  let az = 0.6;
  const tmpR = new Vector3();
  const camR = new Vector3();
  const camU = new Vector3();
  const UP = new Vector3(0, 1, 0);
  let phase: 'overview' | 'spot' = 'overview';
  let phaseT = 0;
  let phaseLen = FIRST_SPOT_S;
  let dimmed = false;
  let dbgSpeed = 1;
  let spotId: string | null = null;
  let spotIdx = -1;
  let spotCrit = false;
  let cardOn = false;
  let pick = 0;
  let critPick = 0;
  let lastWasCrit = false;
  let firstFrame = true;
  let hostTags = 0;
  let agWorking = false;
  let agLabel = '';
  const proj = new Vector3();

  function overviewDist(elev: number): number {
    const E = uni.extent;
    const a = Math.max(0.5, camera.aspect);
    return Math.max(E / (TAN * a), (E * (Math.sin(elev) + 0.3)) / TAN) * 1.04;
  }

  // ------------------------------------------------------------ framing
  // Each frame: project the galaxies (centres = "cores", disc rims = "extents") and solve for the screen
  // shift that keeps cores out of the terminal / top bar and extents inside the frame, then nudge the
  // distance so the slack stays small (fills the frame) but positive. Smoothed, so it never jitters.
  const pt = new Vector3();
  const lim = new Float64Array(8);
  const sl = new Float64Array(2);
  const LIM0 = new Float64Array([-1e9, 1e9, -1e9, 1e9, -1e9, 1e9, -1e9, 1e9]);
  function project(p: Vector3, core: boolean, margin: number): void {
    pt.copy(p).project(camera);
    if (pt.z > 1) return;
    const x = ((pt.x + 1) / 2) * W;
    const y = ((1 - pt.y) / 2) * H;
    const pad = Math.min(W, H) * 0.035;
    const T = lay.term;
    // Extents: inside the scene box: below the top bar with breathing room, above the portrait terminal
    // (its faded top edge may take a sliver), clear of the side edges.
    let L = pad;
    let R = W - pad;
    let Tp = lay.top + pad;
    let Bt = H - pad;
    if (lay.portrait) Bt = T.t + pad * 0.6;
    if (core) {
      Tp = lay.top + margin + pad;
      Bt = (lay.portrait ? T.t : H) - margin - pad;
      L = pad + margin;
      R = W - pad - margin;
      // Landscape: a core level with the terminal must sit right of it.
      if (!lay.portrait && y + margin > T.t) L = Math.max(L, T.r + margin + pad);
    }
    const o = core ? 4 : 0;
    lim[o] = Math.max(lim[o], L - x);
    lim[o + 1] = Math.min(lim[o + 1], R - x);
    lim[o + 2] = Math.max(lim[o + 2], Tp - y);
    lim[o + 3] = Math.min(lim[o + 3], Bt - y);
  }

  function fitFrame(dt: number, spot: number): void {
    lim.set(LIM0);
    camera.updateMatrixWorld();
    const B = uni.bodies;
    if (spot >= 0) {
      // Partial zoom: keep the subject's galaxy rim and the sun's system in frame, the subject itself clear of
      // the HUD (with room for its marker ring).
      const h = uni.hostOf(spot);
      const g = h >= 0 ? uni.galaxies[B[h].galaxy] : undefined;
      if (g) {
        const hb = B[h];
        for (let k = 0; k < 12; k++) {
          const a = (k / 12) * Math.PI * 2;
          tmpR.copy(hb.pos).addScaledVector(hb.ax, Math.cos(a) * g.radius).addScaledVector(hb.bx, Math.sin(a) * g.radius);
          project(tmpR, false, 0);
        }
      }
      const cr = uni.coreR * 0.7;
      for (let k = 0; k < 8; k++) {
        tmpR.set(Math.cos(k * 0.785) * cr, 0, Math.sin(k * 0.785) * cr).add(uni.center);
        project(tmpR, false, 0);
      }
      project(B[spot].pos, true, H * 0.06);
    } else {
      // Extents: every galaxy rim (incl. the asteroid belt), the host ring, the core's own system, agents.
      for (const g of uni.galaxies) {
        const hb = B[g.body];
        const R = g.radius * 1.12;
        project(hb.pos, true, (g.radius * 0.25 * H) / (2 * TAN * Math.max(1, camera.position.distanceTo(hb.pos))));
        for (let k = 0; k < 12; k++) {
          const a = (k / 12) * Math.PI * 2;
          tmpR.copy(hb.pos).addScaledVector(hb.ax, Math.cos(a) * R).addScaledVector(hb.bx, Math.sin(a) * R);
          project(tmpR, false, 0);
        }
      }
      const rr = uni.ringR;
      if (rr > 0)
        for (let k = 0; k < 16; k++) {
          tmpR.set(Math.cos((k / 16) * Math.PI * 2) * rr, 0, Math.sin((k / 16) * Math.PI * 2) * rr);
          project(tmpR, false, 0);
        }
      project(B[0].pos, true, H * 0.04);
      const cr = uni.coreR;
      for (let k = 0; k < 8; k++) {
        tmpR.set(Math.cos(k * 0.785) * cr, 0, Math.sin(k * 0.785) * cr);
        project(tmpR, false, 0);
      }
      for (const ai of uni.agents) project(B[ai].pos, false, 0);
    }
    const k = 1 - Math.exp(-dt * 1.6);
    let slack = 1;
    sl[0] = sl[1] = 1;
    for (let ax = 0; ax < 2; ax++) {
      const eLo = lim[ax * 2];
      const eHi = lim[ax * 2 + 1];
      const lo = Math.max(eLo, lim[4 + ax * 2]);
      const hi = Math.min(eHi, lim[4 + ax * 2 + 1]);
      if (lo < -1e8 || hi > 1e8) continue; // nothing to fit on this axis
      // Prefer centring the extents; stay inside the combined feasible interval when there is one.
      // Spotlight (no extents): centre the subject in its allowed region, nudged away from where the card
      // goes (left in landscape, down in portrait) so the card has open sky.
      const nudge = ax ? (lay.portrait ? H * 0.07 : 0) : lay.portrait ? 0 : -W * 0.08;
      const want = eLo < -1e8 ? (lo + hi) / 2 + nudge : (eLo + eHi) / 2;
      const s = hi >= lo ? Math.min(hi, Math.max(lo, want)) : (lo + hi) / 2;
      const span = ax ? H : W;
      sl[ax] = (hi - lo) / span;
      slack = Math.min(slack, sl[ax]);
      const ds = Math.max(-span * 0.4, Math.min(span * 0.4, s)) * k;
      if (ax) fit.oy -= ds;
      else fit.ox -= ds;
    }
    fit.ox = Math.max(-W * 0.35, Math.min(W * 0.35, fit.ox));
    fit.oy = Math.max(-H * 0.3, Math.min(H * 0.3, fit.oy));
    // Zoom so there is 2-6 % slack: fills the frame without clipping.
    if (spot < 0 && zw === 0 && slack < 1) {
      const err = slack < 0.02 ? slack - 0.02 : slack > 0.06 ? slack - 0.06 : 0;
      fit.mul = Math.max(0.4, Math.min(2, fit.mul * (1 - err * k * 1.5)));
      // Spare height but tight width: look down more steeply so the disc fills the box, and back.
      fit.elev = Math.max(-0.25, Math.min(0.7, fit.elev + (sl[1] - sl[0]) * k * 0.6));
    }
    applyOffset();
  }

  // ------------------------------------------------------------ internet gateway
  // A fixed spot on screen (an otherwise empty corner), far behind the universe, so the WAN stream and
  // downloads visibly arrive from somewhere instead of from the frame edge.
  // The spot is picked among a few free corners (the one farthest from any galaxy) and glides slowly when the
  // rotating sky crowds it, so it always reads as a deliberate, uncluttered element.
  const gwNdc = new Vector3();
  const gw = { x: -1, y: 0, tx: 0, ty: 0, next: 0 };
  const GW_SPOTS = [0.13, 0.2, 0.87, 0.2, 0.87, 0.56, 0.13, 0.56];
  function gwScore(sx: number, sy: number): number {
    let best = 1e9;
    for (const g of uni.galaxies) {
      const hb = uni.bodies[g.body];
      pt.copy(hb.pos).project(camera);
      const x = ((pt.x + 1) / 2) * W;
      const y = ((1 - pt.y) / 2) * H;
      const r = (g.radius * H) / (2 * TAN * Math.max(1, camera.position.distanceTo(hb.pos)));
      best = Math.min(best, Math.hypot(x - sx, (y - sy) * 1.6) - r * 0.8);
    }
    pt.set(0, 0, 0).project(camera);
    best = Math.min(best, Math.hypot(((pt.x + 1) / 2) * W - sx, ((1 - pt.y) / 2) * H - sy) - H * 0.12);
    return best;
  }
  function placeGateway(dt: number, t: number): void {
    if (t >= gw.next) {
      gw.next = t + 2;
      let best = -1e9;
      for (let i = 0; i < GW_SPOTS.length; i += 2) {
        const sx = GW_SPOTS[i] * W;
        let sy = Math.max(GW_SPOTS[i + 1] * H, lay.top + H * 0.1);
        // Not under the terminal, nor in the portrait strip below the scene.
        if (lay.portrait && sy > lay.term.t - H * 0.12) continue;
        if (!lay.portrait && sx < lay.term.r + 40 && sy > lay.term.t - H * 0.12) sy = lay.term.t - H * 0.14;
        // Hysteresis: only move for a clearly better spot.
        const s = gwScore(sx, sy) + (Math.abs(sx - gw.tx) < 1 && Math.abs(sy - gw.ty) < 1 ? H * 0.08 : 0);
        if (s > best) {
          best = s;
          gw.tx = sx;
          gw.ty = sy;
        }
      }
      if (gw.x < 0) {
        gw.x = gw.tx;
        gw.y = gw.ty;
      }
    }
    const k = 1 - Math.exp(-dt * 0.25);
    gw.x += (gw.tx - gw.x) * k;
    gw.y += (gw.ty - gw.y) * k;
    gwNdc.set((gw.x / W) * 2 - 1, 1 - (gw.y / H) * 2, 0.5).unproject(camera).sub(camera.position).normalize();
    const D = Math.max(cur.dist * 1.7, uni.extent * 2.6);
    uni.gateway.copy(camera.position).addScaledVector(gwNdc, D);
    uni.gwSize = D * 0.055;
    backdrop.setGateway(uni.gateway);
    hud.tag('gw', gw.x, gw.y + H * 0.05, true, undefined, H * 0.05);
  }
  new ResizeObserver(() => (gw.x = -1, gw.next = 0)).observe(container);

  function candidates(): number[] {
    const B = uni.bodies;
    const hosts: number[] = [];
    const busy: number[] = [];
    for (let i = 0; i < B.length; i++) {
      const b = B[i];
      if (b.kind === 'host') hosts.push(i);
      else if (b.kind === 'stack' || b.kind === 'agent') busy.push(i);
    }
    busy.sort((x, y) => score(y) - score(x));
    const top = busy.slice(0, Math.max(3, hosts.length));
    const out: number[] = [];
    for (let i = 0; i < Math.max(hosts.length, top.length); i++) {
      if (i < hosts.length) out.push(hosts[i]);
      if (i < top.length) out.push(top[i]);
    }
    return out;
    function score(i: number): number {
      const b = B[i];
      return (b.e.status === 'warn' ? 2 : 0) + b.busy + (b.kind === 'agent' ? 0.5 : 0);
    }
  }

  function beginSpot(i: number, crit: boolean): void {
    spotIdx = i;
    spotId = uni.bodies[i].id;
    spotCrit = crit;
    phase = 'spot';
    phaseT = 0;
    phaseLen = crit ? CRIT_SPOT_S : SPOT_S;
    uni.setSpotlight(i);
    dimmed = true;
  }

  function endSpot(): void {
    phase = 'overview';
    phaseT = 0;
    phaseLen = spotCrit ? EASE_S + 3 : OVERVIEW_S;
    lastWasCrit = spotCrit;
    spotIdx = -1;
    spotId = null;
    spotCrit = false;
    // The dimming fades out with `focus`; the universe forgets the subject once it is fully back (see frame()).
    if (cardOn) hud.spotlight(null);
    cardOn = false;
  }

  /**
   * Spotlight pose for body i, seen from the current overview direction: aim between the sun and the subject's
   * galaxy (biased to the subject), and pull in only as far as keeps both in the scene box (analytic fit in
   * camera space), clamped to a partial zoom of the overview distance.
   */
  function solveSpot(i: number, ovDist: number): void {
    const B = uni.bodies;
    const b = B[i];
    const h = uni.hostOf(i);
    const hb = h >= 0 ? B[h] : b;
    const R = h >= 0 ? (uni.galaxies[hb.galaxy]?.radius ?? 6) : Math.max(4, b.size * 6);
    const T = spotPose.target;
    T.copy(uni.center).lerp(hb.pos, 0.62).addScaledVector(b.pos, 0.3).addScaledVector(hb.pos, -0.3);
    camR.crossVectors(UP, want.dir).normalize(); // screen right (dir points from target to camera)
    camU.crossVectors(want.dir, camR);
    const boxH = Math.max(0.3, ((lay.portrait ? lay.term.t : H) - lay.top) / H);
    const tv = TAN * boxH;
    const th = TAN * camera.aspect;
    let need = 0;
    for (let n = 0; n < 3; n++) {
      const p = n === 0 ? uni.center : n === 1 ? hb.pos : b.pos;
      const r = n === 0 ? uni.coreR * 0.5 : n === 1 ? R : 2;
      tmpR.subVectors(p, T);
      const z = tmpR.dot(want.dir);
      need = Math.max(need, (Math.abs(tmpR.dot(camR)) + r) / th + z, (Math.abs(tmpR.dot(camU)) + r) / tv + z);
    }
    spotPose.dist = Math.max(ovDist * SPOT_MIN, Math.min(ovDist * SPOT_MAX, need * 0.92));
  }

  function autopilot(dt: number, t: number): void {
    phaseT += dt;
    const cr = uni.crits;
    // Crit override: interrupt a normal spotlight or overview right away. After a crit spotlight
    // the short overview pause is respected, then the timer below cycles through the crits.
    if (cr.length && ((phase === 'spot' && !spotCrit) || (phase === 'overview' && !lastWasCrit))) {
      if (cardOn) hud.spotlight(null);
      cardOn = false;
      beginSpot(cr[critPick++ % cr.length], true);
    }
    if (phaseT >= phaseLen) {
      if (phase === 'spot') endSpot();
      else {
        const c = cr.length ? cr : candidates();
        if (c.length) beginSpot(c[(cr.length ? critPick++ : pick++) % c.length], cr.length > 0);
        else phaseT = 0;
      }
    }
    az += dt * motion * ORBIT;
    const spotting = phase === 'spot' && spotIdx >= 0 && spotIdx < uni.bodies.length;
    // Overview pose: slow orbit, gentle elevation sway; the framing solver keeps it filling the frame.
    const e = 0.58 + fit.elev + Math.sin(t * 0.045) * 0.08;
    want.dir.set(Math.cos(az) * Math.cos(e), Math.sin(e), Math.sin(az) * Math.cos(e));
    const ovDist = overviewDist(e) * fit.mul;
    if (spotting) {
      solveSpot(spotIdx, ovDist);
      const b = uni.bodies[spotIdx];
      if (!cardOn && phaseT > CARD_DELAY_S && phaseT < phaseLen - 1) {
        cardOn = true;
        hud.spotlight(b.id);
      }
      if (cardOn && phaseT > phaseLen - 1) {
        cardOn = false;
        hud.spotlight(null);
      }
    }
    // Reduced motion: no camera moves at all, the spotlight is the card and marker ring only.
    zw = Math.max(0, Math.min(reduced ? 0 : 1, zw + ((spotting ? dt : -dt) / EASE_S)));
    const s = zw * zw * (3 - 2 * zw);
    want.target.copy(uni.center).lerp(spotPose.target, s);
    want.dist = Math.exp(Math.log(ovDist) + (Math.log(Math.min(ovDist, spotPose.dist)) - Math.log(ovDist)) * s);
    const k = firstFrame ? 1 : 1 - Math.exp(-dt * 2.2);
    if (firstFrame) cur.dir.copy(want.dir);
    firstFrame = false;
    cur.target.lerp(want.target, k);
    cur.dist = Math.exp(Math.log(cur.dist) + (Math.log(want.dist) - Math.log(cur.dist)) * k);
    cur.dir.lerp(want.dir, k).normalize();
    camera.position.copy(cur.target).addScaledVector(cur.dir, cur.dist);
    camera.lookAt(cur.target);
    fitFrame(dt, phase === 'spot' && spotIdx >= 0 && spotIdx < uni.bodies.length ? spotIdx : -1);
    placeGateway(dt, t);
    // The agent wears its name (hidden while a spotlight card is up: the card names things then).
    if (uni.agents.length) {
      const ab = uni.bodies[uni.agents[0]];
      proj.copy(ab.pos).project(camera);
      const r = (Math.max(ab.size, 14 * uni.wpp) * 2.5 * U.uScale.value) / pr / Math.max(1, camera.position.distanceTo(ab.pos));
      const on = !(cardOn && spotIdx === uni.agents[0]) && proj.z < 1 && Math.abs(proj.x) < 0.95 && Math.abs(proj.y) < 0.95;
      // The label text only changes when the agent starts / stops working (no per-frame strings).
      const working = ab.think > 0.02;
      let text: string | undefined;
      if (working !== agWorking || ab.e.label !== agLabel) {
        agWorking = working;
        agLabel = ab.e.label;
        text = working ? agLabel + ' · working' : agLabel;
      }
      hud.tag('ag', ((proj.x + 1) / 2) * W, ((1 - proj.y) / 2) * H + r + 4, on, text, r + 4);
    } else hud.tag('ag', 0, 0, false);
    // The sun wears the gateway's name (only when a real core entity exists).
    {
      const cb = uni.bodies[0];
      proj.copy(cb.pos).project(camera);
      const off = (2.6 * U.uScale.value) / pr / Math.max(1, camera.position.distanceTo(cb.pos));
      const x = ((proj.x + 1) / 2) * W;
      const y = ((1 - proj.y) / 2) * H + off + 4;
      hud.tag('core', x, y, !!cb.id && !(cardOn && spotIdx === 0) && proj.z < 1, cb.e.label, off + 4);
    }
    // Galaxies wear their host name under the bulge (not the spotlit one while its card names it).
    for (let gi = 0; gi < uni.galaxies.length && gi < 12; gi++) {
      const g = uni.galaxies[gi];
      const hb = uni.bodies[g.body];
      proj.copy(hb.pos).project(camera);
      const d = Math.max(1, camera.position.distanceTo(hb.pos));
      const off = (g.radius * 0.36 * U.uScale.value) / pr / d; // below the bright bulge, on the faint outer disc
      const x = ((proj.x + 1) / 2) * W;
      const y = ((1 - proj.y) / 2) * H + off + 6;
      const on = !(cardOn && spotIdx === g.body) && proj.z < 1 && x > 40 && x < W - 40 && y > lay.top + 10 && y < (lay.portrait ? lay.term.t : H) - 10;
      hud.tag(HOST_TAGS[gi], x, y, on, hb.e.label, off + 6);
    }
    for (let gi = uni.galaxies.length; gi < hostTags; gi++) hud.tag(HOST_TAGS[gi], 0, 0, false);
    hostTags = Math.max(hostTags, Math.min(12, uni.galaxies.length));

    if (cardOn && spotIdx >= 0) {
      camera.updateMatrixWorld();
      proj.copy(uni.bodies[spotIdx].pos).project(camera);
      const b = uni.bodies[spotIdx];
      // On-screen radius of the body (CSS px) so the marker ring hugs it instead of hiding inside it.
      // Hosts: a ring around the bulge (not the whole disc), so the card sits off the bright core.
      const size = b.kind === 'host' ? (uni.galaxies[b.galaxy]?.radius ?? 8) * 0.22 : b.size;
      const rad = (size * U.uScale.value) / pr / Math.max(1, camera.position.distanceTo(b.pos));
      if (proj.z < 1) hud.place(((proj.x + 1) / 2) * W, ((1 - proj.y) / 2) * H, W, H, rad);
    }
  }

  // ------------------------------------------------------------ loop
  const samples = new Float32Array(240);
  let ns = 0;
  let sampleT = 0;
  let last = performance.now();
  let lastFrame = 0;
  let clock = 0;
  let raf = 0;
  const minFrame = o.fps > 0 ? 1000 / o.fps - 1.5 : 0;
  const slow = Math.max(28, o.fps > 0 ? (1000 / o.fps) * 1.25 : 0);

  // Tier governor (see quality.ts).
  // A fixed ?q only collects stats for the debug line: tier 0 / max 0 can neither climb nor drop.
  const gov = choice.auto ? newGov(tier, choice.max, performance.now(), store0.banned) : newGov(0, 0, performance.now());
  const debugLevel = parseDebug(o.debug, o.debugDefault);
  const showDebug = debugLevel !== 'off';
  // JS cost per frame feeds the governor, and the verbose overlay shows it. The fps-only overlay measures nothing extra.
  const measure = (choice.auto && o.fps === 0) || debugLevel === 'verbose';
  const startAt = performance.now();
  let ladderAt = 0;
  let tierAt = 0; // when the tier last changed (the legacy ladder must not read the rebuild hitch as a verdict)
  let smoothDt = 0;
  let lastCost = 0;
  const costWin: number[] = [];
  const meter = showDebug ? new FrameMeter(o.fps) : null;
  // fps = the header chip only (second header row); verbose = the chip plus a detail panel in the corner.
  const chip = showDebug ? new FpsChip(document.getElementById('top') ?? document.body) : null;
  const dbgEl = debugLevel === 'verbose' ? document.createElement('div') : null;
  if (dbgEl) {
    dbgEl.style.cssText =
      'position:fixed;right:8px;bottom:6px;font:11px/1.35 ui-monospace,monospace;white-space:pre;text-align:right;color:#8fa;background:#04080e;border:1px solid rgba(143,255,170,.18);padding:3px 7px;pointer-events:none;z-index:9';
    document.body.appendChild(dbgEl);
    // Draw calls and triangles are summed over every pass of a frame (bloom, output), not just the last one.
    renderer.info.autoReset = false;
  }
  let dbgAt = 0;
  function remember(): void {
    try {
      sessionStorage.setItem('labsky.q', JSON.stringify({ tier, banned: gov.banned }));
    } catch {
      /* private mode */
    }
  }
  function govern(now: number, dtMs: number, cost: number | undefined): void {
    if (cost !== undefined) {
      costWin.push(cost);
      if (costWin.length > 60) costWin.shift();
    }
    if (o.fps === 0) {
      const t = governorStep(gov, now, dtMs, cost);
      if (!choice.auto) {
        /* stats only */
      } else if (t !== null && !(t > tier && level > 0)) {
        applyTier(t);
        remember();
      } else if (t !== null) {
        gov.tier = tier;
      }
    }
  }

  function stepDown(): void {
    if (level === 0) {
      level = 1;
    } else if (level === 1) {
      level = 2;
      applyDust();
    } else if (pr > 0.65) {
      level = 3;
      pr = Math.max(0.6, Math.min(pr, 1) * 0.75);
      resize();
    } else return;
    ladderAt = Math.round((performance.now() - startAt) / 1000);
    console.info('labsky: quality ->', level, 'pr', pr.toFixed(2));
  }

  function frame(now: number): void {
    raf = requestAnimationFrame(frame);
    if (minFrame && now - lastFrame < minFrame) return;
    meter?.tick(now);
    const dtMs = now - last;
    last = now;
    lastFrame = now;
    let dtRaw = Math.min(0.1, dtMs / 1000);
    // Higher tiers smooth the motion clock (exponential, frame-rate independent enough at 30..144 fps).
    const sm = TIERS[tier].dtSmooth;
    if (sm > 0) {
      smoothDt = smoothDt ? smoothDt * sm + dtRaw * (1 - sm) : dtRaw;
      dtRaw = smoothDt;
    }
    const dt = dtRaw * dbgSpeed;
    const frameStart = measure ? performance.now() : 0;

    // The legacy ladder also counts the start-up hitches (shader compile, first rebuild); under the governor those
    // are not a verdict, so it waits out a warm-up first (a fixed ?q=0 keeps the original behaviour byte for byte).
    if (adaptive && tier === 0 && dtMs < 1000 && (!choice.auto || (now - startAt > 20000 && now - tierAt > 8000))) {
      samples[ns++ % samples.length] = dtMs;
      sampleT += dt;
      if (sampleT > 3 && ns >= 30) {
        const s = samples.slice(0, Math.min(ns, samples.length)).sort();
        if (s[Math.floor(s.length * 0.95)] > slow) stepDown();
        ns = 0;
        sampleT = 0;
      }
    }

    if (topoDirty && now - lastBuild > 1500) {
      topoDirty = false;
      lastBuild = now;
      rebuild();
    }
    if (refreshDirty) {
      refreshDirty = false;
      uni.refresh();
      const core = uni.bodies[0].e.metrics;
      backdrop.setWan(core?.rx, core?.tx);
    }
    if (queued.length && !topoDirty) for (const e of queued.splice(0)) uni.event(e);
    // First-snapshot events, replayed one by one so the sky does not open silent.
    if (replay.length && clock >= replayAt && !topoDirty) {
      uni.event(replay.shift()!);
      replayAt = clock + 0.9;
    }

    clock += dt * motion;
    U.uTime.value = clock;
    // Spotlight focus: everything else dims a little so the subject reads at a glance.
    focus += ((phase === 'spot' && phaseT > 1 ? SPOT_FOCUS : 0) - focus) * Math.min(1, dt * 1.2);
    if (dimmed && phase !== 'spot' && focus < 0.01) {
      dimmed = false;
      uni.setSpotlight(-1);
    }
    uni.wpp = (cur.dist * pr) / U.uScale.value;
    U.uNear.value = 0.5 + (cur.dist * 0.55 - 0.5) * focus;
    uni.update(clock, dt, motion, focus);
    autopilot(dt, clock);
    hud.declutter(now);

    if (debugLevel === 'verbose') renderer.info.reset();
    if (level === 0) composer.render(dt);
    else renderer.render(scene, camera);
    frames++;
    if (meter && now - dbgAt > 500) {
      dbgAt = now;
      const sum = meter.summary();
      chip?.update(sum, meter, o.fps);
      if (dbgEl) {
        const ri = renderer.info;
        const heap = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
        dbgEl.textContent = formatDebug(debugLevel, sum, {
          cap: o.fps,
          tier,
          tierMode: choice.auto ? 'auto' : 'fixed',
          tierMax: choice.max,
          pixelRatio: pr,
          width: renderer.domElement.width,
          height: renderer.domElement.height,
          jsP95: costWin.length ? percentile(costWin, 0.95) : NaN,
          calls: ri.render.calls,
          triangles: ri.render.triangles,
          geometries: ri.memory.geometries,
          textures: ri.memory.textures,
          bodies: uni.bodies.length,
          gpu: gpuName,
          heapMB: heap ? heap.usedJSHeapSize / 1e6 : NaN,
        });
      }
    }
    if (measure) {
      // Cost = JS time of the whole frame (cheap, every frame, does not disturb the GPU pipeline). Measured on the
      // kiosk: blocking probes (gl.finish / readPixels) cost a weak iGPU enough frames to trip the degrade ladder.
      // The GPU's verdict is the frame interval instead: a tier that does not fit is dropped again within seconds.
      const cost = performance.now() - frameStart;
      lastCost = cost;
      govern(now, dtMs, cost);
    }
  }
  let frames = 0;
  let focus = 0;
  const replay = store.recent.filter((e) => e.target || e.actor).slice(-REPLAY);
  let replayAt = 1.4;
  // Read-only introspection for debugging on the kiosk (`?debug` in the URL).
  if (showDebug)
    (window as unknown as Record<string, unknown>).__labskyScene = () => ({
      frames,
      level,
      ladderAt,
      tier,
      auto: choice.auto,
      cost: +lastCost.toFixed(1),
      pr,
      cam: camera.position.toArray().map((v) => +v.toFixed(1)),
      dist: +cur.dist.toFixed(1),
      bodies: uni.bodies.length,
      fx: uni.bodies.filter((b) => b.nova > 0 || b.deploy > 0).map((b) => `${b.e.label}:${b.nova.toFixed(2)}/${b.deploy.toFixed(2)}`),
      extent: uni.extent,
      phase,
      phaseT: +phaseT.toFixed(1),
      zw: +zw.toFixed(2),
      spotId,
      replayLeft: replay.length,
      fit: { mul: +fit.mul.toFixed(2), ox: Math.round(fit.ox), oy: Math.round(fit.oy), lim: [...lim].map(Math.round), lay },
    });
  // Debug-only controls for screenshots and manual checks.
  if (location.search.includes('debug'))
    (window as unknown as Record<string, unknown>).__labskyCtl = {
      spot(id: string, s = 30) {
        const i = uni.byId.get(id);
        if (i === undefined) return false;
        if (cardOn) hud.spotlight(null);
        cardOn = false;
        beginSpot(i, false);
        phaseLen = s;
        return true;
      },
      overview(s = 60) {
        endSpot();
        phaseLen = s;
      },
      /** Sim-time multiplier, for capturing camera sequences on slow software renderers. */
      speed(k = 1) {
        dbgSpeed = Math.max(0.1, Math.min(20, k));
      },
      fire(e: LabEvent) {
        hud.events([e]);
        return uni.event(e);
      },
      where(id: string) {
        const i = uni.byId.get(id);
        if (i === undefined) return null;
        const v = uni.bodies[i].pos.clone().project(camera);
        return [Math.round(((v.x + 1) / 2) * W), Math.round(((1 - v.y) / 2) * H)];
      },
    };

  document.addEventListener('visibilitychange', () => {
    cancelAnimationFrame(raf);
    if (!document.hidden) {
      last = performance.now();
      raf = requestAnimationFrame(frame);
    }
  });
  renderer.domElement.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    cancelAnimationFrame(raf);
  });
  renderer.domElement.addEventListener('webglcontextrestored', () => location.reload());

  const core = uni.bodies[0].e.metrics;
  backdrop.setWan(core?.rx, core?.tx);
  raf = requestAnimationFrame(frame);
  requestAnimationFrame(() => {
    renderer.domElement.classList.add('on');
    document.getElementById('boot')?.classList.add('off');
  });
}
