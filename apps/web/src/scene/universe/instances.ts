// Per-frame writes of the instanced planets/moons (matrix + colour), agent halo rings, galaxy and sun uniforms.
import type { ShaderMaterial } from 'three';
import type { UniverseState } from './types.ts';
import { MESH_NONE, MESH_PLANET } from '../palette.ts';
import { AGENT_PX, DOWN_DIM, IDLE_CPU, SMALL_BODY } from './tuning.ts';
import { dimOf } from './focus.ts';

export function writeInstances(uni: UniverseState, t: number, dt: number): void {
  const B = uni.bodies;
  const pm = uni.planets.instanceMatrix.array as Float32Array;
  const mm = uni.moons.instanceMatrix.array as Float32Array;
  const pc = uni.planets.instanceColor!.array as Float32Array;
  const mc = uni.moons.instanceColor!.array as Float32Array;
  for (let i = 0; i < B.length; i++) {
    const b = B[i];
    if (b.mesh === MESH_NONE) continue;
    const arr = b.mesh === MESH_PLANET ? pm : mm;
    const carr = b.mesh === MESH_PLANET ? pc : mc;
    const o = b.inst * 16;
    // The agent keeps a minimum on-screen size: it is the one body people look for.
    const s = (b.halo ? Math.max(b.size, AGENT_PX * uni.wpp) : b.size) * (1 + 0.1 * b.think);
    arr[o] = s;
    arr[o + 1] = 0;
    arr[o + 2] = 0;
    arr[o + 3] = 0;
    arr[o + 4] = 0;
    arr[o + 5] = s;
    arr[o + 6] = 0;
    arr[o + 7] = 0;
    arr[o + 8] = 0;
    arr[o + 9] = 0;
    arr[o + 10] = s;
    arr[o + 11] = 0;
    arr[o + 12] = b.pos.x;
    arr[o + 13] = b.pos.y;
    arr[o + 14] = b.pos.z;
    arr[o + 15] = 1;
    const f = (b.e.status === 'crit' ? 0.75 + 0.35 * Math.sin(t * 5) : 1) * dimOf(uni, i) * (1 + 0.35 * b.think);
    const co = b.inst * 3;
    carr[co] = (b.color.r + b.flashColor.r * b.flash) * f;
    carr[co + 1] = (b.color.g + b.flashColor.g * b.flash) * f;
    carr[co + 2] = (b.color.b + b.flashColor.b * b.flash) * f;
    if (b.halo) {
      const d = dimOf(uni, i);
      for (let h = 0; h < 2; h++) {
        const ring = b.halo[h];
        ring.position.copy(b.pos);
        ring.scale.setScalar(s * (1 + 0.05 * Math.sin(t * 0.9 + h) + 0.12 * b.think * (h ? 1 : 0.5)));
        const ru = (ring.material as ShaderMaterial).uniforms;
        ru.uSpin.value = (ru.uSpin.value + dt * (h ? -1 : 1) * (0.05 + 0.35 * b.think)) % 1;
        ru.uThink.value = b.think;
        ru.uDim.value = d * (b.e.status === 'down' ? 0.2 : 1);
      }
    }
  }
  uni.planets.instanceMatrix.needsUpdate = true;
  uni.moons.instanceMatrix.needsUpdate = true;
  uni.planets.instanceColor!.needsUpdate = true;
  uni.moons.instanceColor!.needsUpdate = true;
}

/** Galaxy cores breathe with host CPU. During a spotlight inside a galaxy, its own dust calms down too. */
export function updateGalaxyUniforms(uni: UniverseState, t: number, sp: number, sh: number, focus: number): void {
  const B = uni.bodies;
  for (const g of uni.galaxies) {
    const cpu = uni.bodies[g.body].e.metrics?.cpu ?? IDLE_CPU;
    const base = g.mat.userData.bright ?? 1;
    const f = sp < 0 ? 0 : focus;
    // Close-ups on small bodies dim their own galaxy's dust hard: the subject, not the haze, is the story.
    const own = sp === sh ? 1 : 1 - (B[sp].size < SMALL_BODY ? 0.8 : 0.62) * f;
    g.mat.uniforms.uBright.value = base * (g.body === sh ? own : 1 - 0.65 * f);
    g.mat.uniforms.uCore.value = 0.85 + cpu * 0.9 + Math.sin(t * (0.8 + cpu * 2.5)) * 0.18 * (0.3 + cpu);
  }
  const coreCpu = B[0].e.metrics?.cpu ?? IDLE_CPU;
  uni.sun.scale.setScalar(1 + Math.sin(t * 1.3) * 0.03 * (1 + coreCpu));
  const cu = (uni.corona.material as ShaderMaterial).uniforms;
  cu.uBright.value = dimOf(uni, 0) * (B[0].e.status === 'down' ? DOWN_DIM : 1);
  cu.uPulse.value = 0.5 + 0.5 * Math.sin(t * (0.5 + coreCpu));
}
