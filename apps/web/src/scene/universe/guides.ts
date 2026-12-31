// Static guides and decorative dust: the host-ring circle, the orbit-trail buffers, and the sun's corona / inter-galactic disc.
import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  Color,
  DynamicDrawUsage,
  LineBasicMaterial,
  LineSegments,
  Points,
} from 'three';
import type { Quality, UniverseState } from './types.ts';
import { GAIN_REF, gainFor } from '../../quality.ts';
import { orbitDustMaterial, wholeTurns } from '../materials.ts';
import { gauss, rng } from '../util.ts';
import { MAX_TRAILS, MESH_PLANET, ORANGE, ORBIT_C, TAU, WARM, WHITE } from '../palette.ts';

const tmpCol = new Color();

/**
 * Orbits, one style everywhere: the host ring is a static faint circle; planets, devices and agents draw
 * their own orbit as a trail (faint full circle, brighter just behind the body) in update(). Network links
 * are dashed and flowing (buildEdges), so they never read as orbits.
 */
export function buildGuides(uni: UniverseState, R: number): void {
  const v: number[] = [];
  const c: number[] = [];
  if (uni.galaxies.length > 1) {
    const seg = 192;
    for (let i = 0; i < seg; i++) {
      const a0 = (i / seg) * TAU;
      const a1 = ((i + 1) / seg) * TAU;
      v.push(Math.cos(a0) * R, 0, Math.sin(a0) * R, Math.cos(a1) * R, 0, Math.sin(a1) * R);
      for (let k = 0; k < 2; k++) c.push(ORBIT_C.r * 0.075, ORBIT_C.g * 0.075, ORBIT_C.b * 0.075);
    }
  }
  // Trails: planet-like bodies on a host or the core, devices, agents. A host with a crowd of bare
  // services (no stacks) gets none: dozens of rings would be noise.
  const direct = new Map<number, number>();
  for (const b of uni.bodies)
    if (b.parent > 0 && b.kind === 'service') direct.set(b.parent, (direct.get(b.parent) || 0) + 1);
  uni.trailIdx = [];
  for (let i = 0; i < uni.bodies.length && uni.trailIdx.length < MAX_TRAILS; i++) {
    const b = uni.bodies[i];
    if (b.parent < 0) continue;
    const pk = uni.bodies[b.parent].kind;
    const top = pk === 'host' || pk === 'core';
    if (
      b.kind === 'agent' ||
      b.kind === 'device' ||
      (top && b.mesh === MESH_PLANET) ||
      (b.kind === 'service' && pk === 'host' && (direct.get(b.parent) || 0) <= 12)
    )
      uni.trailIdx.push(i);
  }
  const nT = uni.trailIdx.length * uni.q.trailSegs * 2;
  uni.trailPos = new Float32Array(Math.max(1, nT) * 3);
  uni.trailCol = new Float32Array(Math.max(1, nT) * 3);
  uni.trailGeo.setAttribute('position', new BufferAttribute(uni.trailPos, 3).setUsage(DynamicDrawUsage));
  uni.trailGeo.setAttribute('color', new BufferAttribute(uni.trailCol, 3).setUsage(DynamicDrawUsage));
  uni.trailGeo.setDrawRange(0, nT);
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(new Float32Array(v), 3));
  geo.setAttribute('color', new BufferAttribute(new Float32Array(c), 3));
  const mat = new LineBasicMaterial({
    vertexColors: true,
    transparent: true,
    blending: AdditiveBlending,
    depthWrite: false,
  });
  const ring = new LineSegments(geo, mat);
  const trails = new LineSegments(uni.trailGeo, mat);
  trails.frustumCulled = false;
  uni.group.add(ring, trails);
  uni.disposables.push(geo, mat, uni.trailGeo);
}

/** Corona around the sun + a faint inter-galactic disc so even one host fills the frame. */
export function buildCoreDust(uni: UniverseState, q: Quality, R: number): void {
  const r = rng(1337);
  const nC = Math.round(320 * q.dust);
  const nD = Math.round(2400 * q.dust);
  const total = nC + nD;
  const pos = new Float32Array(total * 3);
  const misc = new Float32Array(total * 3);
  const col = new Float32Array(total * 3);
  const disc = new Color('#5b6fd6');
  const disc2 = new Color('#9a5bd6');
  const gain = gainFor(q.dust, GAIN_REF); // the corona sits right on the sun: extra points must not stack into a brighter core
  for (let i = 0; i < total; i++) {
    let rr: number;
    let y: number;
    let om: number;
    let sz: number;
    if (i < nC) {
      rr = 1.1 + Math.pow(r(), 2) * 2.4;
      y = gauss(r) * 0.6 * (1 - (rr - 1.1) / 3);
      om = 0.25 + r() * 0.35;
      tmpCol
        .copy(WARM)
        .lerp(ORANGE, r())
        .multiplyScalar(0.08 + r() * 0.14);
      sz = 0.06 + r() * 0.12;
    } else {
      rr = 5 + Math.pow(r(), 0.7) * (R + 14);
      y = gauss(r) * (0.4 + rr * 0.035);
      om = 0.9 / (rr + 8);
      tmpCol
        .copy(r() < 0.5 ? disc : disc2)
        .lerp(WHITE, r() * 0.3)
        .multiplyScalar(0.06 + r() * 0.12);
      sz = 0.12 + r() * 0.25;
    }
    pos[i * 3] = rr;
    pos[i * 3 + 1] = r() * TAU;
    pos[i * 3 + 2] = y;
    misc[i * 3] = wholeTurns(om);
    misc[i * 3 + 1] = sz;
    misc[i * 3 + 2] = i < nC ? 1 : 0;
    col[i * 3] = tmpCol.r * gain;
    col[i * 3 + 1] = tmpCol.g * gain;
    col[i * 3 + 2] = tmpCol.b * gain;
  }
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(pos, 3));
  geo.setAttribute('aMisc', new BufferAttribute(misc, 3));
  geo.setAttribute('color', new BufferAttribute(col, 3));
  const mat = orbitDustMaterial();
  const pts = new Points(geo, mat);
  pts.frustumCulled = false;
  pts.rotation.x = 0.04;
  uni.dustMats.push(mat);
  uni.dustGeos.push(geo);
  uni.group.add(pts);
  uni.disposables.push(geo, mat);
}
