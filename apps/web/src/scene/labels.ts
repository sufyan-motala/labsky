// HUD tags pinned to scene points (internet gateway, agent, sun, host galaxies) and the spotlight card's anchor.
// Visibility / placement rules are pure functions; `Labels` projects with preallocated vectors, no per-frame allocation.
import { Vector3 } from 'three';
import type { Layout } from '../hud.ts';
import type { Director } from './camera.ts';
import { TAN, type SceneCtx } from './ctx.ts';
export * from './placer.ts';
import { discRadiusPx, ndcToX, ndcToY, screenRadius } from './math.ts';

export const HOST_TAGS = Array.from({ length: 12 }, (_, i) => 'h' + i);

/** Candidate gateway spots as fractions of the scene box: (x, y) pairs, the free corners. */
export const GW_SPOTS = [0.13, 0.2, 0.87, 0.2, 0.87, 0.56, 0.13, 0.56];

// ---------------------------------------------------------------- pure rules

/** In front of the camera and inside the screen with a 5 % margin (NDC). */
export function onScreenNdc(x: number, y: number, z: number): boolean {
  return z < 1 && Math.abs(x) < 0.95 && Math.abs(y) < 0.95;
}

/** The agent's name: hidden while its own spotlight card is up (the card names things then). */
export function agentTagOn(cardOnAgent: boolean, x: number, y: number, z: number): boolean {
  return !cardOnAgent && onScreenNdc(x, y, z);
}

/** The sun's name: only when a real core entity exists, hidden under its own card. */
export function coreTagOn(hasCore: boolean, cardOnCore: boolean, z: number): boolean {
  return hasCore && !cardOnCore && z < 1;
}

/** A host's name sits under its bulge: shown inside the scene box (40 px from the sides, 10 px from the HUD bands). */
export function hostTagOn(
  cardOnHost: boolean,
  z: number,
  x: number,
  y: number,
  W: number,
  H: number,
  lay: Layout,
): boolean {
  return !cardOnHost && z < 1 && x > 40 && x < W - 40 && y > lay.top + 10 && y < (lay.portrait ? lay.term.t : H) - 10;
}

/** Collision priority of a host tag (lower wins): bigger galaxies first, always after the sun (0) and the agent (0.5). */
export function hostPri(radius: number): number {
  return 1 + 1 / (1 + Math.max(0, radius));
}

/** Agent label text: only changes when the agent starts / stops working, so no per-frame strings. */
export function agentText(working: boolean, label: string): string {
  return working ? label + ' · working' : label;
}

/** Y of a gateway slot (fraction `fy`) after keeping it clear of the top bar and terminal; NaN = unusable (portrait strip). */
export function gatewaySlotY(fy: number, sx: number, H: number, lay: Layout): number {
  let sy = Math.max(fy * H, lay.top + H * 0.1);
  if (lay.portrait && sy > lay.term.t - H * 0.12) return NaN;
  if (!lay.portrait && sx < lay.term.r + 40 && sy > lay.term.t - H * 0.12) sy = lay.term.t - H * 0.14;
  return sy;
}

/** Gateway distance: far behind the universe, scaling with the camera so it never crowds the scene. */
export function gatewayDistance(camDist: number, extent: number): number {
  return Math.max(camDist * 1.7, extent * 2.6);
}

// ---------------------------------------------------------------- the labels

export class Labels {
  private readonly ctx: SceneCtx;
  private readonly dir: Director;
  private readonly proj = new Vector3();
  private readonly pt = new Vector3();
  private readonly gwNdc = new Vector3();
  // The internet gateway: a fixed spot on screen (an otherwise empty corner), far behind the universe, so the WAN
  // stream and downloads visibly arrive from somewhere instead of from the frame edge. Picked among a few free corners
  // (the one farthest from any galaxy) and glides slowly when the rotating sky crowds it.
  private readonly gw = { x: -1, y: 0, tx: 0, ty: 0, next: 0 };
  private hostTags = 0;
  private agWorking = false;
  private agLabel = '';

  constructor(ctx: SceneCtx, dir: Director) {
    this.ctx = ctx;
    this.dir = dir;
  }

  /** The scene box changed: pick the gateway spot afresh. */
  resetGateway(): void {
    this.gw.x = -1;
    this.gw.next = 0;
  }

  update(dt: number, t: number): void {
    this.placeGateway(dt, t);
    this.agentTag();
    this.coreTag();
    this.hostTagsStep();
    this.cardAnchor();
  }

  private gwScore(sx: number, sy: number): number {
    const { uni, camera, W, H } = this.ctx;
    const pt = this.pt;
    let best = 1e9;
    for (const g of uni.galaxies) {
      const hb = uni.bodies[g.body];
      pt.copy(hb.pos).project(camera);
      const x = ndcToX(pt.x, W);
      const y = ndcToY(pt.y, H);
      const r = discRadiusPx(g.radius, H, TAN, camera.position.distanceTo(hb.pos));
      best = Math.min(best, Math.hypot(x - sx, (y - sy) * 1.6) - r * 0.8);
    }
    pt.set(0, 0, 0).project(camera);
    best = Math.min(best, Math.hypot(ndcToX(pt.x, W) - sx, ndcToY(pt.y, H) - sy) - H * 0.12);
    return best;
  }

  private pickGatewaySpot(t: number): void {
    const { W, H, lay } = this.ctx;
    const gw = this.gw;
    gw.next = t + 2;
    let best = -1e9;
    for (let i = 0; i < GW_SPOTS.length; i += 2) {
      const sx = GW_SPOTS[i] * W;
      const sy = gatewaySlotY(GW_SPOTS[i + 1], sx, H, lay);
      if (sy !== sy) continue;
      // Hysteresis: only move for a clearly better spot.
      const s = this.gwScore(sx, sy) + (Math.abs(sx - gw.tx) < 1 && Math.abs(sy - gw.ty) < 1 ? H * 0.08 : 0);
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

  private placeGateway(dt: number, t: number): void {
    const { uni, camera, W, H, hud, backdrop } = this.ctx;
    const gw = this.gw;
    if (t >= gw.next) this.pickGatewaySpot(t);
    const k = 1 - Math.exp(-dt * 0.25);
    gw.x += (gw.tx - gw.x) * k;
    gw.y += (gw.ty - gw.y) * k;
    this.gwNdc
      .set((gw.x / W) * 2 - 1, 1 - (gw.y / H) * 2, 0.5)
      .unproject(camera)
      .sub(camera.position)
      .normalize();
    const D = gatewayDistance(this.dir.cur.dist, uni.extent);
    uni.gateway.copy(camera.position).addScaledVector(this.gwNdc, D);
    uni.gwSize = D * 0.055;
    backdrop.setGateway(uni.gateway);
    hud.tag('gw', gw.x, gw.y + H * 0.05, true, undefined, H * 0.05);
  }

  /** The agent wears its name. */
  private agentTag(): void {
    const { uni, camera, W, H, pr, hud, uScale } = this.ctx;
    if (!uni.agents.length) {
      hud.tag('ag', 0, 0, false);
      return;
    }
    const proj = this.proj;
    const ab = uni.bodies[uni.agents[0]];
    proj.copy(ab.pos).project(camera);
    const r = screenRadius(Math.max(ab.size, 14 * uni.wpp) * 2.5, uScale.value, pr, camera.position.distanceTo(ab.pos));
    const on = agentTagOn(this.dir.cardOn && this.dir.spotIdx === uni.agents[0], proj.x, proj.y, proj.z);
    const working = ab.think > 0.02;
    let text: string | undefined;
    if (working !== this.agWorking || ab.e.label !== this.agLabel) {
      this.agWorking = working;
      this.agLabel = ab.e.label;
      text = agentText(working, this.agLabel);
    }
    hud.tag('ag', ndcToX(proj.x, W), ndcToY(proj.y, H) + r + 4, on, text, r + 4);
  }

  /** The sun wears the gateway's name. */
  private coreTag(): void {
    const { uni, camera, W, H, pr, hud, uScale } = this.ctx;
    const proj = this.proj;
    const cb = uni.bodies[0];
    proj.copy(cb.pos).project(camera);
    const off = screenRadius(2.6, uScale.value, pr, camera.position.distanceTo(cb.pos));
    const x = ndcToX(proj.x, W);
    const y = ndcToY(proj.y, H) + off + 4;
    hud.tag('core', x, y, coreTagOn(!!cb.id, this.dir.cardOn && this.dir.spotIdx === 0, proj.z), cb.e.label, off + 4);
  }

  /** Galaxies wear their host name under the bulge (not the spotlit one while its card names it). */
  private hostTagsStep(): void {
    const { uni, camera, W, H, pr, hud, uScale, lay } = this.ctx;
    const proj = this.proj;
    for (let gi = 0; gi < uni.galaxies.length && gi < 12; gi++) {
      const g = uni.galaxies[gi];
      const hb = uni.bodies[g.body];
      proj.copy(hb.pos).project(camera);
      // Below the bright bulge, on the faint outer disc.
      const off = screenRadius(g.radius * 0.36, uScale.value, pr, camera.position.distanceTo(hb.pos));
      const x = ndcToX(proj.x, W);
      const y = ndcToY(proj.y, H) + off + 6;
      const on = hostTagOn(this.dir.cardOn && this.dir.spotIdx === g.body, proj.z, x, y, W, H, lay);
      hud.tag(HOST_TAGS[gi], x, y, on, hb.e.label, off + 6, hostPri(g.radius));
    }
    for (let gi = uni.galaxies.length; gi < this.hostTags; gi++) hud.tag(HOST_TAGS[gi], 0, 0, false);
    this.hostTags = Math.max(this.hostTags, Math.min(12, uni.galaxies.length));
  }

  /** Anchors the spotlight card to the subject, with a marker ring hugging the body. */
  private cardAnchor(): void {
    const { uni, camera, W, H, pr, hud, uScale } = this.ctx;
    const dir = this.dir;
    if (!(dir.cardOn && dir.spotIdx >= 0)) return;
    const proj = this.proj;
    camera.updateMatrixWorld();
    const b = uni.bodies[dir.spotIdx];
    proj.copy(b.pos).project(camera);
    // On-screen radius of the body (CSS px) so the marker ring hugs it instead of hiding inside it.
    // Hosts: a ring around the bulge (not the whole disc), so the card sits off the bright core.
    const size = b.kind === 'host' ? (uni.galaxies[b.galaxy]?.radius ?? 8) * 0.22 : b.size;
    const rad = screenRadius(size, uScale.value, pr, camera.position.distanceTo(b.pos));
    if (proj.z < 1) hud.place(ndcToX(proj.x, W), ndcToY(proj.y, H), W, H, rad);
  }
}
