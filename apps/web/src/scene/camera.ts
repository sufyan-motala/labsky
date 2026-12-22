// Autopilot camera director: overview orbit, spotlight poses, easing and the framing solver.
// The pure decisions are exported functions (node-testable); `Director` owns the state and reuses its vectors.
import { Vector3 } from 'three';
import type { Layout } from '../hud.ts';
import { TAN, type SceneCtx } from './ctx.ts';
import { discRadiusPx, ndcToX, ndcToY, overviewDist as overviewDistFor } from './math.ts';

// Autopilot rhythm for a wall: the overview is home (~75 % of the time, slow orbit only). A spotlight is a gentle
// partial zoom (the subject's galaxy and the sun stay in frame): ~3 s ease in, ~8 s dwell, ~3 s ease out, at most
// one per ~40 s. Crit alerts still take over at once.
export const OVERVIEW_S = 30; // from the start of the ease-out to the next spotlight
export const FIRST_SPOT_S = 18;
export const EASE_S = 3;
export const DWELL_S = 8;
export const SPOT_S = EASE_S + DWELL_S;
export const CRIT_SPOT_S = EASE_S + 13;
export const CARD_DELAY_S = EASE_S * 0.8;
export const ORBIT = 0.02; // overview azimuth drift, rad/s (a full turn every ~5 min)
export const SPOT_FOCUS = 0.55; // how far the rest of the sky dims while a spotlight dwells
export const SPOT_MIN = 0.42; // spotlight distance limits, as a fraction of the overview distance
export const SPOT_MAX = 0.68;

export type Phase = 'overview' | 'spot';

// ---------------------------------------------------------------- pure decisions

export const spotLength = (crit: boolean): number => (crit ? CRIT_SPOT_S : SPOT_S);
/** Overview length after a spotlight: a crit one is followed by a short pause, then the next crit. */
export const overviewLength = (afterCrit: boolean): number => (afterCrit ? EASE_S + 3 : OVERVIEW_S);

/** A crit interrupts a normal spotlight or overview at once; after a crit spotlight the short pause is respected. */
export function critOverride(hasCrit: boolean, phase: Phase, spotCrit: boolean, lastWasCrit: boolean): boolean {
  return hasCrit && ((phase === 'spot' && !spotCrit) || (phase === 'overview' && !lastWasCrit));
}

/** The spotlight card: +1 = show it now, -1 = hide it (a second before the ease-out), 0 = leave it. */
export function cardAction(cardOn: boolean, phaseT: number, phaseLen: number): -1 | 0 | 1 {
  if (!cardOn && phaseT > CARD_DELAY_S && phaseT < phaseLen - 1) return 1;
  if (cardOn && phaseT > phaseLen - 1) return -1;
  return 0;
}

/** Zoom weight: ramps linearly over EASE_S towards the spotlight (or back); reduced motion never leaves 0. */
export function zwStep(zw: number, dt: number, spotting: boolean, reduced: boolean): number {
  return Math.max(0, Math.min(reduced ? 0 : 1, zw + (spotting ? dt : -dt) / EASE_S));
}

export const smoothstep = (u: number): number => u * u * (3 - 2 * u);

/** Interpolates a positive scalar in log space (zooms feel even). */
export function logLerp(a: number, b: number, k: number): number {
  return Math.exp(Math.log(a) + (Math.log(b) - Math.log(a)) * k);
}

/** Overview elevation: the base angle, the solver's tilt and a slow sway. */
export const overviewElev = (elev: number, t: number): number => 0.58 + elev + Math.sin(t * 0.045) * 0.08;

/** `?view=2d`: straight down. A hair off vertical, so lookAt() and the spotlight's screen axes stay defined. */
export const TOP_ELEV = Math.PI / 2 - 0.001;
/** `?view=2d`: fixed azimuth, so world +x stays screen right. */
export const TOP_AZ = Math.PI / 2;

/** Unit vector from the target to the camera for azimuth `az`, elevation `e`. */
export function overviewDir(az: number, e: number, out: Vector3): Vector3 {
  return out.set(Math.cos(az) * Math.cos(e), Math.sin(e), Math.sin(az) * Math.cos(e));
}

/** Spotlight distance: just enough to hold the subject's frame, within SPOT_MIN..SPOT_MAX of the overview distance. */
export function spotDistance(need: number, ovDist: number): number {
  return Math.max(ovDist * SPOT_MIN, Math.min(ovDist * SPOT_MAX, need * 0.92));
}

/** Lerp factor for `rate` per second, frame-rate independent. */
export const follow = (dt: number, rate: number): number => 1 - Math.exp(-dt * rate);

/** Dimming of everything but the subject: eases towards SPOT_FOCUS once the spotlight has settled for a second. */
export function focusStep(focus: number, spotting: boolean, phaseT: number, dt: number): number {
  return focus + ((spotting && phaseT > 1 ? SPOT_FOCUS : 0) - focus) * Math.min(1, dt * 1.2);
}

/**
 * Allowed screen box of a projected point, CSS px, into out = [left, right, top, bottom]. Extents (core = false)
 * stay inside the scene box: below the top bar with breathing room, above the portrait terminal (its faded top edge
 * may take a sliver), clear of the side edges. Cores (the galaxy centres) additionally keep `margin` clear of the HUD,
 * and in landscape a core level with the terminal must sit right of it.
 */
export function frameBox(
  out: Float64Array,
  W: number,
  H: number,
  lay: Layout,
  core: boolean,
  margin: number,
  y: number,
): void {
  const pad = Math.min(W, H) * 0.035;
  const T = lay.term;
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
    if (!lay.portrait && y + margin > T.t) L = Math.max(L, T.r + margin + pad);
  }
  out[0] = L;
  out[1] = R;
  out[2] = Tp;
  out[3] = Bt;
}

/**
 * Screen shift for one axis. eLo..eHi = what the extents allow, lo..hi = the combined feasible interval. Prefers centring
 * the extents; inside the interval when there is one. With no extents (spotlight) it centres the subject in its allowed
 * region, nudged away from where the card goes.
 */
export function axisTarget(eLo: number, eHi: number, lo: number, hi: number, nudge: number): number {
  const want = eLo < -1e8 ? (lo + hi) / 2 + nudge : (eLo + eHi) / 2;
  return hi >= lo ? Math.min(hi, Math.max(lo, want)) : (lo + hi) / 2;
}

/** Spotlight nudge: left in landscape, down in portrait, so the card has open sky. */
export function axisNudge(ax: number, portrait: boolean, W: number, H: number): number {
  return ax ? (portrait ? H * 0.07 : 0) : portrait ? 0 : -W * 0.08;
}

/** Distance multiplier: aims for 2-6 % slack (fills the frame without clipping). */
export function zoomFit(mul: number, slack: number, k: number): number {
  const err = slack < 0.02 ? slack - 0.02 : slack > 0.06 ? slack - 0.06 : 0;
  return Math.max(0.4, Math.min(2, mul * (1 - err * k * 1.5)));
}

/** Spare height but tight width: look down more steeply so the disc fills the box, and back. */
export function elevFit(elev: number, slackDiff: number, k: number): number {
  return Math.max(-0.25, Math.min(0.7, elev + slackDiff * k * 0.6));
}

// ---------------------------------------------------------------- the director

const LIM0 = new Float64Array([-1e9, 1e9, -1e9, 1e9, -1e9, 1e9, -1e9, 1e9]);
const UP = new Vector3(0, 1, 0);

interface Pose {
  dir: Vector3;
  dist: number;
  target: Vector3;
}

export class Director {
  // The camera sits at target + dir * dist. Two poses are computed every frame: the overview (slow orbit around the
  // whole lab) and the spotlight (same viewing direction, dollied part-way towards the subject). `zw` ramps linearly
  // between them over EASE_S and is applied through smoothstep, so moves ease in AND out; a light exponential follow
  // on top absorbs any target switch (e.g. a crit interrupting a spotlight).
  readonly cur: Pose = { dir: new Vector3(), dist: 120, target: new Vector3() };
  private readonly want: Pose = { dir: new Vector3(), dist: 120, target: new Vector3() };
  private readonly spotPose = { target: new Vector3(), dist: 60 };
  zw = 0;
  private az = 0.6;
  phase: Phase = 'overview';
  phaseT = 0;
  phaseLen = FIRST_SPOT_S;
  dimmed = false;
  spotId: string | null = null;
  spotIdx = -1;
  private spotCrit = false;
  cardOn = false;
  private pick = 0;
  private critPick = 0;
  private lastWasCrit = false;
  private firstFrame = true;
  // Framing: a distance multiplier and a screen shift (view offset, CSS px) solved continuously so galaxy cores stay
  // clear of the HUD and the universe fills whatever frame it is given (see fitFrame()).
  readonly fit = { mul: 1, ox: 0, oy: 0, elev: 0 };
  /** Last extents (0..3) and cores (4..7) limits per axis, for the debug readout. */
  readonly lim = new Float64Array(8);
  private readonly sl = new Float64Array(2);
  private readonly box = new Float64Array(4);
  private readonly pt = new Vector3();
  private readonly tmp = new Vector3();
  private readonly camR = new Vector3();
  private readonly camU = new Vector3();

  private readonly ctx: SceneCtx;
  private readonly motion: number;
  private readonly reduced: boolean;

  private readonly topDown: boolean;

  constructor(ctx: SceneCtx, motion: number, reduced: boolean, topDown = false) {
    this.topDown = topDown;
    if (topDown) this.az = TOP_AZ;
    this.ctx = ctx;
    this.motion = motion;
    this.reduced = reduced;
  }

  overviewDist(elev: number): number {
    return overviewDistFor(this.ctx.uni.extent, elev, this.ctx.camera.aspect, TAN);
  }

  applyOffset(): void {
    const { camera, W, H } = this.ctx;
    camera.setViewOffset(W, H, this.fit.ox, this.fit.oy, W, H);
    camera.updateProjectionMatrix();
  }

  /** After a rebuild the universe has new bodies: re-find the subject by id, or end the spotlight if it is gone. */
  rebind(): void {
    const { uni } = this.ctx;
    this.spotIdx = this.spotId ? (uni.byId.get(this.spotId) ?? -1) : -1;
    if (this.spotIdx < 0 && this.spotId) this.endSpot();
    else if (this.spotIdx >= 0) uni.setSpotlight(this.spotIdx);
  }

  beginSpot(i: number, crit: boolean): void {
    const { uni } = this.ctx;
    this.spotIdx = i;
    this.spotId = uni.bodies[i].id;
    this.spotCrit = crit;
    this.phase = 'spot';
    this.phaseT = 0;
    this.phaseLen = spotLength(crit);
    uni.setSpotlight(i);
    this.dimmed = true;
  }

  endSpot(): void {
    this.phase = 'overview';
    this.phaseT = 0;
    this.phaseLen = overviewLength(this.spotCrit);
    this.lastWasCrit = this.spotCrit;
    this.spotIdx = -1;
    this.spotId = null;
    this.spotCrit = false;
    // The dimming fades out with `focus`; the universe forgets the subject once it is fully back (see the frame loop).
    this.hideCard();
  }

  /** Debug control: spotlight body i for `s` seconds. */
  debugSpot(i: number, s: number): void {
    this.hideCard();
    this.beginSpot(i, false);
    this.phaseLen = s;
  }

  /** Debug control: back to the overview, staying there for `s` seconds. */
  debugOverview(s: number): void {
    this.endSpot();
    this.phaseLen = s;
  }

  /** True while a valid spotlight subject is set. */
  get spotting(): boolean {
    return this.phase === 'spot' && this.spotIdx >= 0 && this.spotIdx < this.ctx.uni.bodies.length;
  }

  private hideCard(): void {
    if (this.cardOn) this.ctx.hud.spotlight(null);
    this.cardOn = false;
  }

  /** Spotlight candidates: the hosts interleaved with the busiest stacks/agents. Rare (once per overview), may allocate. */
  private candidates(): number[] {
    const B = this.ctx.uni.bodies;
    const hosts: number[] = [];
    const busy: number[] = [];
    for (let i = 0; i < B.length; i++) {
      const b = B[i];
      if (b.kind === 'host') hosts.push(i);
      else if (b.kind === 'stack' || b.kind === 'agent') busy.push(i);
    }
    const score = (i: number) => (B[i].e.status === 'warn' ? 2 : 0) + B[i].busy + (B[i].kind === 'agent' ? 0.5 : 0);
    busy.sort((x, y) => score(y) - score(x));
    const top = busy.slice(0, Math.max(3, hosts.length));
    const out: number[] = [];
    for (let i = 0; i < Math.max(hosts.length, top.length); i++) {
      if (i < hosts.length) out.push(hosts[i]);
      if (i < top.length) out.push(top[i]);
    }
    return out;
  }

  /**
   * Spotlight pose for body i, seen from the current overview direction: aim between the sun and the subject's
   * galaxy (biased to the subject), and pull in only as far as keeps both in the scene box (analytic fit in
   * camera space), clamped to a partial zoom of the overview distance.
   */
  private solveSpot(i: number, ovDist: number): void {
    const { uni, camera, lay, H } = this.ctx;
    const { tmp, camR, camU } = this;
    const B = uni.bodies;
    const b = B[i];
    const h = uni.hostOf(i);
    const hb = h >= 0 ? B[h] : b;
    const R = h >= 0 ? (uni.galaxies[hb.galaxy]?.radius ?? 6) : Math.max(4, b.size * 6);
    const T = this.spotPose.target;
    T.copy(uni.center).lerp(hb.pos, 0.62).addScaledVector(b.pos, 0.3).addScaledVector(hb.pos, -0.3);
    camR.crossVectors(UP, this.want.dir).normalize(); // screen right (dir points from target to camera)
    camU.crossVectors(this.want.dir, camR);
    const boxH = Math.max(0.3, ((lay.portrait ? lay.term.t : H) - lay.top) / H);
    const tv = TAN * boxH;
    const th = TAN * camera.aspect;
    let need = 0;
    for (let n = 0; n < 3; n++) {
      const p = n === 0 ? uni.center : n === 1 ? hb.pos : b.pos;
      const r = n === 0 ? uni.coreR * 0.5 : n === 1 ? R : 2;
      tmp.subVectors(p, T);
      const z = tmp.dot(this.want.dir);
      need = Math.max(need, (Math.abs(tmp.dot(camR)) + r) / th + z, (Math.abs(tmp.dot(camU)) + r) / tv + z);
    }
    this.spotPose.dist = spotDistance(need, ovDist);
  }

  /** Advances the phase clock: crit override, then the next spotlight or the return to the overview. */
  private schedule(dt: number): void {
    const { uni } = this.ctx;
    this.phaseT += dt;
    const cr = uni.crits;
    if (critOverride(cr.length > 0, this.phase, this.spotCrit, this.lastWasCrit)) {
      this.hideCard();
      this.beginSpot(cr[this.critPick++ % cr.length], true);
    }
    if (this.phaseT >= this.phaseLen) {
      if (this.phase === 'spot') this.endSpot();
      else {
        const c = cr.length ? cr : this.candidates();
        if (c.length) this.beginSpot(c[(cr.length ? this.critPick++ : this.pick++) % c.length], cr.length > 0);
        else this.phaseT = 0;
      }
    }
  }

  /** One camera step: schedule, poses, eased follow, framing solve. Labels read the result afterwards. */
  update(dt: number, t: number): void {
    const { uni, camera, hud } = this.ctx;
    const { cur, want, fit } = this;
    this.schedule(dt);
    if (!this.topDown) this.az += dt * this.motion * ORBIT;
    const spotting = this.spotting;
    // Overview pose: slow orbit, gentle elevation sway; the framing solver keeps it filling the frame.
    const e = this.topDown ? TOP_ELEV : overviewElev(fit.elev, t);
    overviewDir(this.az, e, want.dir);
    const ovDist = this.overviewDist(e) * fit.mul;
    if (spotting) {
      this.solveSpot(this.spotIdx, ovDist);
      const act = cardAction(this.cardOn, this.phaseT, this.phaseLen);
      if (act === 1) {
        this.cardOn = true;
        hud.spotlight(uni.bodies[this.spotIdx].id);
      } else if (act === -1) {
        this.cardOn = false;
        hud.spotlight(null);
      }
    }
    // Reduced motion: no camera moves at all, the spotlight is the card and marker ring only.
    this.zw = zwStep(this.zw, dt, spotting, this.reduced);
    const s = smoothstep(this.zw);
    want.target.copy(uni.center).lerp(this.spotPose.target, s);
    want.dist = logLerp(ovDist, Math.min(ovDist, this.spotPose.dist), s);
    const k = this.firstFrame ? 1 : follow(dt, 2.2);
    if (this.firstFrame) cur.dir.copy(want.dir);
    this.firstFrame = false;
    cur.target.lerp(want.target, k);
    cur.dist = logLerp(cur.dist, want.dist, k);
    cur.dir.lerp(want.dir, k).normalize();
    camera.position.copy(cur.target).addScaledVector(cur.dir, cur.dist);
    camera.lookAt(cur.target);
    this.fitFrame(dt, spotting ? this.spotIdx : -1);
  }

  // ---------------------------------------------------------------- framing
  // Each frame: project the galaxies (centres = "cores", disc rims = "extents") and solve for the screen
  // shift that keeps cores out of the terminal / top bar and extents inside the frame, then nudge the
  // distance so the slack stays small (fills the frame) but positive. Smoothed, so it never jitters.
  private project(p: Vector3, core: boolean, margin: number): void {
    const { camera, W, H, lay } = this.ctx;
    const { pt, lim, box } = this;
    pt.copy(p).project(camera);
    if (pt.z > 1) return;
    const x = ndcToX(pt.x, W);
    const y = ndcToY(pt.y, H);
    frameBox(box, W, H, lay, core, margin, y);
    const o = core ? 4 : 0;
    lim[o] = Math.max(lim[o], box[0] - x);
    lim[o + 1] = Math.min(lim[o + 1], box[1] - x);
    lim[o + 2] = Math.max(lim[o + 2], box[2] - y);
    lim[o + 3] = Math.min(lim[o + 3], box[3] - y);
  }

  /** `n` points on a circle (centre c, in the plane spanned by axes a and b, radius r) as extents. */
  private ring(c: Vector3, a: Vector3, b: Vector3, r: number, n: number): void {
    for (let k = 0; k < n; k++) {
      const ang = (k / n) * Math.PI * 2;
      this.tmp
        .copy(c)
        .addScaledVector(a, Math.cos(ang) * r)
        .addScaledVector(b, Math.sin(ang) * r);
      this.project(this.tmp, false, 0);
    }
  }

  /** Projects what must stay in frame into `lim`: the subject's galaxy and the sun's system, or the whole lab. */
  private collectLimits(spot: number): void {
    const { uni, camera, H } = this.ctx;
    const tmp = this.tmp;
    const B = uni.bodies;
    if (spot >= 0) {
      // Partial zoom: keep the subject's galaxy rim and the sun's system in frame, the subject itself clear of
      // the HUD (with room for its marker ring).
      const h = uni.hostOf(spot);
      const g = h >= 0 ? uni.galaxies[B[h].galaxy] : undefined;
      if (g) this.ring(B[h].pos, B[h].ax, B[h].bx, g.radius, 12);
      const cr = uni.coreR * 0.7;
      for (let k = 0; k < 8; k++) {
        tmp.set(Math.cos(k * 0.785) * cr, 0, Math.sin(k * 0.785) * cr).add(uni.center);
        this.project(tmp, false, 0);
      }
      this.project(B[spot].pos, true, H * 0.06);
      return;
    }
    // Extents: every galaxy rim (incl. the asteroid belt), the host ring, the core's own system, agents.
    for (const g of uni.galaxies) {
      const hb = B[g.body];
      this.project(hb.pos, true, discRadiusPx(g.radius * 0.25, H, TAN, camera.position.distanceTo(hb.pos)));
      this.ring(hb.pos, hb.ax, hb.bx, g.radius * 1.12, 12);
    }
    const rr = uni.ringR;
    if (rr > 0)
      for (let k = 0; k < 16; k++) {
        tmp.set(Math.cos((k / 16) * Math.PI * 2) * rr, 0, Math.sin((k / 16) * Math.PI * 2) * rr);
        this.project(tmp, false, 0);
      }
    this.project(B[0].pos, true, H * 0.04);
    const cr = uni.coreR;
    for (let k = 0; k < 8; k++) {
      tmp.set(Math.cos(k * 0.785) * cr, 0, Math.sin(k * 0.785) * cr);
      this.project(tmp, false, 0);
    }
    for (const ai of uni.agents) this.project(B[ai].pos, false, 0);
  }

  private fitFrame(dt: number, spot: number): void {
    const { camera, W, H, lay } = this.ctx;
    const { lim, sl, fit } = this;
    lim.set(LIM0);
    camera.updateMatrixWorld();
    this.collectLimits(spot);
    const k = follow(dt, 1.6);
    let slack = 1;
    sl[0] = sl[1] = 1;
    for (let ax = 0; ax < 2; ax++) {
      const eLo = lim[ax * 2];
      const lo = Math.max(eLo, lim[4 + ax * 2]);
      const hi = Math.min(lim[ax * 2 + 1], lim[4 + ax * 2 + 1]);
      if (lo < -1e8 || hi > 1e8) continue; // nothing to fit on this axis
      const s = axisTarget(eLo, lim[ax * 2 + 1], lo, hi, axisNudge(ax, lay.portrait, W, H));
      const span = ax ? H : W;
      sl[ax] = (hi - lo) / span;
      slack = Math.min(slack, sl[ax]);
      const ds = Math.max(-span * 0.4, Math.min(span * 0.4, s)) * k;
      if (ax) fit.oy -= ds;
      else fit.ox -= ds;
    }
    fit.ox = Math.max(-W * 0.35, Math.min(W * 0.35, fit.ox));
    fit.oy = Math.max(-H * 0.3, Math.min(H * 0.3, fit.oy));
    if (spot < 0 && this.zw === 0 && slack < 1) {
      fit.mul = zoomFit(fit.mul, slack, k);
      fit.elev = elevFit(fit.elev, sl[1] - sl[0], k);
    }
    this.applyOffset();
  }
}
