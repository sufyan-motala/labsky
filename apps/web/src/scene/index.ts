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
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import type { LabEvent } from '@labsky/model';
import type { Hud } from '../hud.ts';
import type { Store } from '../state.ts';
import { Backdrop } from './backdrop.ts';
import { U } from './materials.ts';
import { Universe } from './universe.ts';

export interface SceneOptions {
  container: HTMLElement;
  store: Store;
  hud: Hud;
  quality: string | null; // 'low' | 'high' | null (adaptive)
  fps: number; // 0 = uncapped
}

const FOV = 46;
const OVERVIEW_S = 8;
const SPOT_S = 10;
const CRIT_SPOT_S = 12;
const CARD_DELAY_S = 2.4;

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

  // Quality ladder: 0 full, 1 no bloom, 2 half dust, 3 lower pixel ratio.
  const basePR = Math.min(devicePixelRatio || 1, 1.5);
  let level = o.quality === 'low' ? 2 : 0;
  let pr = o.quality === 'low' ? Math.min(basePR, 1) : basePR;
  const adaptive = o.quality !== 'high';
  const dustFor = (l: number) => (l >= 2 ? 0.5 : 1);

  const backdrop = new Backdrop(60, 2600);
  scene.add(backdrop.group);
  let uni = new Universe(store, { dust: 1 });
  scene.add(uni.group);
  backdrop.setExtent(uni.extent);
  applyDust();

  const composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(new Vector2(256, 256), 0.7, 0.5, 0.2);
  // Half-resolution bloom: the pass already blurs at /2 internally; feeding it /2 sizes keeps the
  // whole chain at a quarter of the pixels, which is what makes bloom affordable on an iGPU.
  const bloomSetSize = bloom.setSize.bind(bloom);
  bloom.setSize = (w: number, h: number) => bloomSetSize(Math.max(1, w / 2), Math.max(1, h / 2));
  composer.addPass(bloom);
  composer.addPass(new OutputPass());

  let W = 1;
  let H = 1;
  function resize(): void {
    W = Math.max(1, container.clientWidth);
    H = Math.max(1, container.clientHeight);
    renderer.setPixelRatio(pr);
    renderer.setSize(W, H, false);
    composer.setPixelRatio(pr);
    composer.setSize(W, H);
    camera.aspect = W / H;
    // Shift the universe away from the HUD: right of the landscape terminal panel, below the top bar.
    const land = W / H > 1.5 && innerWidth > innerHeight;
    camera.setViewOffset(W, H, land ? -W * 0.11 : 0, land ? H * 0.01 : H * 0.01, W, H);
    camera.updateProjectionMatrix();
    U.uScale.value = (H * pr) / (2 * Math.tan((FOV * Math.PI) / 360));
    U.uPR.value = pr;
  }
  new ResizeObserver(resize).observe(container);
  resize();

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
    if (!c.reset) for (const e of c.events) if (e.target) queued.push(e);
    if (queued.length > 40) queued.splice(0, queued.length - 40);
  });

  function rebuild(): void {
    const old = uni;
    uni = new Universe(store, { dust: 1 });
    scene.add(uni.group);
    old.dispose();
    backdrop.setExtent(uni.extent);
    applyDust();
    spotIdx = spotId ? (uni.byId.get(spotId) ?? -1) : -1;
    if (spotIdx < 0 && spotId) endSpot();
  }

  // ------------------------------------------------------------ autopilot camera
  // The camera sits at target + dir * dist; dir is smoothed as a unit vector so any switch between
  // overview and spotlight (or between two spotlights) glides without discontinuities.
  const cur = { dir: new Vector3(), dist: 120, target: new Vector3() };
  const want = { dir: new Vector3(), dist: 120, target: new Vector3() };
  let az = 0.6;
  const tmpN = new Vector3();
  const tmpR = new Vector3();
  let phase: 'overview' | 'spot' = 'overview';
  let phaseT = 0;
  let phaseLen = OVERVIEW_S * 0.6; // first spotlight comes a little sooner
  let spotId: string | null = null;
  let spotIdx = -1;
  let spotCrit = false;
  let cardOn = false;
  let pick = 0;
  let critPick = 0;
  let lastWasCrit = false;
  let firstFrame = true;
  const proj = new Vector3();

  function overviewDist(elev: number): number {
    const E = uni.extent;
    const t = Math.tan((FOV * Math.PI) / 360);
    const a = Math.max(0.5, camera.aspect);
    // Landscape leaves room for the terminal panel in the lower-left corner.
    const land = a > 1.5;
    return Math.max(E / (t * a * (land ? 0.8 : 1)), (E * (Math.sin(elev) + 0.3)) / t) * (land ? 1.1 : 1.04);
  }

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
  }

  function endSpot(): void {
    phase = 'overview';
    phaseT = 0;
    phaseLen = spotCrit ? 4 : OVERVIEW_S;
    lastWasCrit = spotCrit;
    spotIdx = -1;
    spotId = null;
    spotCrit = false;
    uni.setSpotlight(-1);
    if (cardOn) hud.spotlight(null);
    cardOn = false;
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
    az += dt * motion * (phase === 'spot' ? 0.012 : 0.028);
    if (phase === 'spot' && spotIdx >= 0 && spotIdx < uni.bodies.length) {
      const b = uni.bodies[spotIdx];
      want.target.copy(b.pos);
      want.dist = uni.frameDist(spotIdx);
      const h = uni.hostOf(spotIdx);
      if (h >= 0) {
        // Look down onto the galaxy disc from outside, so sibling planets don't block the target
        // and spiral arms read face-on.
        const hb = uni.bodies[h];
        tmpN.copy(hb.nx);
        if (tmpN.dot(cur.dir) < 0) tmpN.negate();
        tmpR.subVectors(h === spotIdx ? hb.pos : b.pos, h === spotIdx ? uni.center : hb.pos);
        tmpR.y = 0;
        if (tmpR.lengthSq() < 1e-6) tmpR.set(1, 0, 0);
        tmpR.normalize();
        want.dir.copy(tmpN).multiplyScalar(0.9).addScaledVector(tmpR, h === spotIdx ? 0.3 : 0.45).normalize();
      } else {
        const e = 0.55;
        want.dir.set(Math.cos(az) * Math.cos(e), Math.sin(e), Math.sin(az) * Math.cos(e));
      }
      if (!cardOn && phaseT > CARD_DELAY_S && phaseT < phaseLen - 1) {
        cardOn = true;
        hud.spotlight(b.id);
      }
      if (cardOn && phaseT > phaseLen - 1) {
        cardOn = false;
        hud.spotlight(null);
      }
    } else {
      const e = 0.58 + Math.sin(t * 0.045) * 0.08;
      want.dir.set(Math.cos(az) * Math.cos(e), Math.sin(e), Math.sin(az) * Math.cos(e));
      want.target.copy(uni.center);
      want.dist = overviewDist(e);
    }
    const k = firstFrame ? 1 : 1 - Math.exp(-dt * (reduced ? 0.5 : 0.85));
    if (firstFrame) cur.dir.copy(want.dir);
    firstFrame = false;
    cur.target.lerp(want.target, k);
    cur.dist = Math.exp(Math.log(cur.dist) + (Math.log(want.dist) - Math.log(cur.dist)) * k);
    cur.dir.lerp(want.dir, k).normalize();
    camera.position.copy(cur.target).addScaledVector(cur.dir, cur.dist);
    camera.lookAt(cur.target);

    if (cardOn && spotIdx >= 0) {
      camera.updateMatrixWorld();
      proj.copy(uni.bodies[spotIdx].pos).project(camera);
      const b = uni.bodies[spotIdx];
      // On-screen radius of the body (CSS px) so the marker ring hugs it instead of hiding inside it.
      const rad = b.kind === 'host' ? 0 : (b.size * U.uScale.value) / pr / Math.max(1, camera.position.distanceTo(b.pos));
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
    console.info('labsky: quality ->', level, 'pr', pr.toFixed(2));
  }

  function frame(now: number): void {
    raf = requestAnimationFrame(frame);
    if (minFrame && now - lastFrame < minFrame) return;
    const dtMs = now - last;
    last = now;
    lastFrame = now;
    const dt = Math.min(0.1, dtMs / 1000);

    if (adaptive && dtMs < 1000) {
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

    clock += dt * motion;
    U.uTime.value = clock;
    // Spotlight focus: everything else dims a little so the subject reads at a glance.
    focus += ((phase === 'spot' && phaseT > 1 ? 1 : 0) - focus) * Math.min(1, dt * 1.2);
    uni.update(clock, dt, motion, focus);
    autopilot(dt, clock);

    if (level === 0) composer.render(dt);
    else renderer.render(scene, camera);
    frames++;
  }
  let frames = 0;
  let focus = 0;
  // Read-only introspection for debugging on the kiosk (`?debug` in the URL).
  if (location.search.includes('debug'))
    (window as unknown as Record<string, unknown>).__labskyScene = () => ({
      frames,
      level,
      pr,
      cam: camera.position.toArray().map((v) => +v.toFixed(1)),
      dist: +cur.dist.toFixed(1),
      bodies: uni.bodies.length,
      extent: uni.extent,
      phase,
      phaseT: +phaseT.toFixed(1),
      spotId,
    });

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
