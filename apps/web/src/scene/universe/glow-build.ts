// Allocates the shared glow-sprite buffer and the fixed comet / beam / download / ripple pools.
import { BufferAttribute, Color, DynamicDrawUsage, Points, Vector3 } from 'three';
import type { UniverseState } from './types.ts';
import { BEAMS, BEAM_PTS, COMETS, MAX_METEORS, MAX_SPARKS, METEOR_TAIL, TAIL } from '../palette.ts';
import { gauss, rng } from '../util.ts';
import { glowMaterial, rippleMaterial } from '../materials.ts';

export function buildGlow(uni: UniverseState): void {
  const n =
    uni.bodies.length +
    2 +
    uni.galaxies.length +
    uni.q.packets +
    COMETS * TAIL +
    BEAMS * BEAM_PTS +
    uni.q.downloads +
    MAX_SPARKS +
    MAX_METEORS * METEOR_TAIL +
    2;
  uni.glowPos = new Float32Array(n * 3);
  uni.glowCol = new Float32Array(n * 3);
  uni.glowSize = new Float32Array(n);
  const g = uni.glowGeo;
  g.setAttribute('position', new BufferAttribute(uni.glowPos, 3).setUsage(DynamicDrawUsage));
  g.setAttribute('color', new BufferAttribute(uni.glowCol, 3).setUsage(DynamicDrawUsage));
  g.setAttribute('size', new BufferAttribute(uni.glowSize, 1).setUsage(DynamicDrawUsage));
  const mat = glowMaterial();
  const pts = new Points(g, mat);
  pts.frustumCulled = false;
  pts.renderOrder = 2;
  uni.group.add(pts);
  uni.disposables.push(g, mat);
  for (let i = 0; i < COMETS; i++)
    uni.comets.push({
      on: false,
      from: 0,
      to: 0,
      t: 0,
      dur: 1,
      color: new Color(),
      size: 0.3,
      tail: TAIL,
      lift: new Vector3(),
      event: false,
    });
  const rr = rng(99);
  for (let i = 0; i < uni.q.downloads; i++) {
    uni.dlPhase[i] = rr();
    uni.dlSpeed[i] = 0.1 + rr() * 0.07;
    uni.dlOff[i * 3] = gauss(rr) * 0.3;
    uni.dlOff[i * 3 + 1] = gauss(rr) * 0.3;
    uni.dlOff[i * 3 + 2] = gauss(rr) * 0.3;
  }
  for (let i = 0; i < BEAMS; i++)
    uni.beams.push({
      on: false,
      from: 0,
      to: 0,
      age: 0,
      travel: 1,
      dur: 3,
      color: new Color(),
      lift: new Vector3(),
      tool: 0,
    });

  // Ripples (screen-facing rings).
  const rg = uni.ripGeo;
  rg.setAttribute('position', new BufferAttribute(uni.ripPos, 3).setUsage(DynamicDrawUsage));
  rg.setAttribute('color', new BufferAttribute(uni.ripCol, 3).setUsage(DynamicDrawUsage));
  rg.setAttribute('size', new BufferAttribute(uni.ripSize, 1).setUsage(DynamicDrawUsage));
  rg.setAttribute('aW', new BufferAttribute(uni.ripW, 1).setUsage(DynamicDrawUsage));
  const rm = rippleMaterial();
  const rp = new Points(rg, rm);
  rp.frustumCulled = false;
  rp.renderOrder = 2;
  uni.group.add(rp);
  uni.disposables.push(rg, rm);
}
