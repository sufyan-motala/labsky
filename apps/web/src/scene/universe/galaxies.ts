// Galaxies: spiral dust (points orbiting on the GPU) per host, plus an asteroid-belt arc per disk body.
import { BufferAttribute, BufferGeometry, Color, Matrix4, Points } from 'three';
import type { Galaxy, Quality, UniverseState } from './types.ts';
import { BELT_CAP, gainFor } from '../../quality.ts';
import { orbitDustMaterial, wholeTurns } from '../materials.ts';
import { GALAXY, gauss, hash, rng } from '../util.ts';
import { PINK, TAU, WARM, WHITE } from '../palette.ts';
import { isUnder } from './focus.ts';

const tmpCol = new Color();

export function buildGalaxies(uni: UniverseState, q: Quality): void {
  const budget = 13000 * q.dust;
  const want = uni.galaxies.map((g) => {
    let d = 0;
    for (const x of uni.bodies) if (isUnder(uni.bodies, x, g.body)) d++;
    return Math.min(6500 * q.dust, (2200 + 140 * d) * q.dust);
  });
  const sum = want.reduce((a, b) => a + b, 0) || 1;
  const scale = Math.min(1, budget / sum);
  uni.galaxies.forEach((g, gi) => buildGalaxy(uni, g, want[gi], scale, q));
}

/** Per-point brightness of one belt arc: the first `count` draws of an id-seeded stream (what refresh used to redraw). */
function beltBrightness(id: string, count: number): Float64Array {
  const rr = rng(hash(id));
  const f = new Float64Array(count);
  for (let k = 0; k < count; k++) f[k] = 0.35 + rr() * 0.5;
  return f;
}

/** Writes the dust of one galaxy into (pos, misc, col): pos = (radius, angle0, height), misc = (spin, size, bulge). */
function fillDust(
  q: Quality,
  g: Galaxy,
  r: () => number,
  tint: Color,
  arms: number,
  wind: number,
  nDust: number,
  pos: Float32Array,
  misc: Float32Array,
  col: Float32Array,
): void {
  const R = g.radius;
  for (let i = 0; i < nDust; i++) {
    const u = r();
    let rr: number;
    let th: number;
    let y: number;
    let sz: number;
    let bulge = 0;
    let om = g.spin;
    if (u < 0.12) {
      rr = Math.abs(gauss(r)) * 0.12 * R;
      th = r() * TAU;
      y = gauss(r) * 0.07 * R * (1 - rr / (0.5 * R));
      tmpCol
        .copy(WARM)
        .lerp(WHITE, r() * 0.4)
        .multiplyScalar(0.12 + r() * 0.2);
      sz = 0.08 + r() * 0.16;
      bulge = 1;
      om = wholeTurns(g.spin * 1.8);
    } else if (u < 0.92) {
      const t = Math.pow(r(), 0.85);
      rr = R * (0.08 + 0.92 * t);
      const arm = Math.floor(r() * arms);
      // A tight bright spine inside a wider, dimmer arm: reads as structure, not fog.
      const spine = r() < 0.35;
      th = (arm / arms) * TAU + t * wind + gauss(r) * (spine ? 0.05 + 0.08 * (1 - t) : 0.16 + 0.2 * (1 - t));
      y = gauss(r) * R * 0.02 * (1.3 - t);
      const hii = r() < 0.03;
      tmpCol
        .copy(hii ? PINK : tint)
        .lerp(WHITE, r() * (spine ? 0.55 : 0.25) * (1 - 0.6 * t))
        .multiplyScalar((spine ? 0.55 + r() * 0.5 : 0.18 + r() * 0.35) * (1.2 - 0.55 * t));
      sz = hii ? 0.28 + r() * 0.25 : spine ? 0.07 + r() * 0.13 : 0.1 + r() * 0.2;
      if (!spine && r() < 0.14) {
        // Gas: big, faint sprites along the arm give it a continuous glow behind the stars.
        th = (arm / arms) * TAU + t * wind + gauss(r) * 0.09;
        tmpCol
          .copy(tint)
          .lerp(PINK, r() * 0.3)
          .multiplyScalar(0.03 + r() * 0.035);
        sz = 0.9 + r() * 1.3;
      }
      if (r() < 0.012) {
        tmpCol.copy(WHITE).multiplyScalar(0.9);
        sz = 0.35;
      }
    } else {
      rr = R * Math.sqrt(r()) * 1.05;
      th = r() * TAU;
      y = gauss(r) * R * 0.04;
      tmpCol.copy(tint).multiplyScalar(0.07 + r() * 0.1);
      sz = 0.1 + r() * 0.16;
    }
    pos[i * 3] = rr;
    pos[i * 3 + 1] = th;
    pos[i * 3 + 2] = y;
    misc[i * 3] = om;
    misc[i * 3 + 1] = sz;
    misc[i * 3 + 2] = bulge;
    col[i * 3] = tmpCol.r;
    col[i * 3 + 1] = tmpCol.g;
    col[i * 3 + 2] = tmpCol.b;
  }
  // Denser galaxies keep the same total light: more, fainter points (smoother, not brighter).
  if (q.dust > 1) {
    const k = gainFor(q.dust);
    for (let i = 0; i < nDust * 3; i++) col[i] *= k;
  }
}

function buildGalaxy(uni: UniverseState, g: Galaxy, wantN: number, scale: number, q: Quality): void {
  const hb = uni.bodies[g.body];
  const r = rng(hash(hb.id) ^ 0x9e3779b9);
  const tint = new Color(GALAXY[hb.tint]);
  const disks = uni.bodies.map((b, i) => (b.parent === g.body && b.kind === 'disk' ? i : -1)).filter((i) => i >= 0);
  const nDisksAll = uni.bodies.reduce((n, x) => n + (x.kind === 'disk' ? 1 : 0), 0);
  const perDisk = Math.min(Math.round(160 * q.dust), Math.floor(BELT_CAP / Math.max(1, nDisksAll)));
  const nDust = Math.max(600, Math.round(wantN * scale));
  const total = nDust + disks.length * perDisk;
  const pos = new Float32Array(total * 3);
  const misc = new Float32Array(total * 3);
  const col = new Float32Array(total * 3);
  const arms = 2 + (hash(hb.id) % 3);
  const wind = 2.4 + r() * 1.8;
  const R = g.radius;
  fillDust(q, g, r, tint, arms, wind, nDust, pos, misc, col);
  // Asteroid belt: one arc segment per disk, recoloured in place when disk status changes.
  let o = nDust;
  g.belt = [];
  for (const di of disks) {
    const db = uni.bodies[di];
    const span = (TAU / disks.length) * 0.85;
    g.belt.push({ disk: di, start: o, count: perDisk, f: beltBrightness(db.id, perDisk), lr: -1, lg: -1, lb: -1 });
    for (let k = 0; k < perDisk; k++, o++) {
      pos[o * 3] = R * 1.12 + gauss(r) * 0.35;
      pos[o * 3 + 1] = db.theta + (r() - 0.5) * span;
      pos[o * 3 + 2] = gauss(r) * 0.12;
      misc[o * 3] = db.omega;
      misc[o * 3 + 1] = 0.06 + r() * 0.12;
      misc[o * 3 + 2] = 0;
    }
  }
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(pos, 3));
  geo.setAttribute('aMisc', new BufferAttribute(misc, 3));
  g.colors = new BufferAttribute(col, 3);
  geo.setAttribute('color', g.colors);
  const mat = orbitDustMaterial();
  const pts = new Points(geo, mat);
  pts.frustumCulled = false;
  pts.position.copy(hb.pos);
  // Local XZ plane -> galaxy plane (ax, bx).
  pts.quaternion.setFromRotationMatrix(new Matrix4().makeBasis(hb.ax, hb.nx, hb.bx));
  g.points = pts;
  g.mat = mat;
  uni.dustMats.push(mat);
  uni.dustGeos.push(geo);
  uni.group.add(pts);
  uni.disposables.push(geo, mat);
}
