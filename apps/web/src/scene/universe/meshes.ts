// Meshes: instanced planets + moons, the sun with its corona billboard, and the agent halo rings.
import {
  type BufferAttribute,
  Color,
  DynamicDrawUsage,
  IcosahedronGeometry,
  InstancedBufferAttribute,
  InstancedMesh,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  RingGeometry,
  SphereGeometry,
} from 'three';
import type { UniverseState } from './types.ts';
import { bodyMaterial, haloMaterial, sunMaterial, wholeTurns } from '../materials.ts';
import { hash, rng } from '../util.ts';
import { AGENT_C, CORONA, MESH_NONE, MESH_PLANET, MESH_MOON, SUN_R } from '../palette.ts';

export function buildMeshes(uni: UniverseState): void {
  let np = 0;
  let nm = 0;
  for (const b of uni.bodies) {
    if (b.mesh === MESH_PLANET) b.inst = np++;
    else if (b.mesh === MESH_MOON) b.inst = nm++;
  }
  const mat = bodyMaterial();
  const pg = new IcosahedronGeometry(1, 4);
  const mg = new IcosahedronGeometry(1, 3);
  uni.planets = new InstancedMesh(pg, mat, Math.max(1, np));
  uni.moons = new InstancedMesh(mg, mat, Math.max(1, nm));
  for (const m of [uni.planets, uni.moons]) {
    m.count = m === uni.planets ? np : nm;
    m.instanceMatrix.setUsage(DynamicDrawUsage);
    m.instanceColor = new InstancedBufferAttribute(new Float32Array(m.instanceMatrix.count * 3), 3);
    m.instanceColor.setUsage(DynamicDrawUsage);
    m.geometry.setAttribute('aInfo', new InstancedBufferAttribute(new Float32Array(m.instanceMatrix.count * 4), 4));
    m.frustumCulled = false;
    uni.group.add(m);
  }
  for (const b of uni.bodies) {
    if (b.mesh === MESH_NONE) continue;
    const a = (b.mesh === MESH_PLANET ? uni.planets : uni.moons).geometry.getAttribute('aInfo') as BufferAttribute;
    const r = rng(hash(b.id) ^ 0x51ed);
    const seed = r();
    const spin = wholeTurns((0.06 + r() * 0.12) * (r() < 0.3 ? -1 : 1));
    a.setXYZW(b.inst, seed, 0.4, b.kind === 'agent' ? 1 : 0, spin);
  }
  uni.disposables.push(mat, pg, mg, uni.planets, uni.moons);

  // Sun: a small white-hot core, a corona + slow rays billboard behind it, glow sprites in update().
  const sg = new SphereGeometry(SUN_R, uni.q.sun[0], uni.q.sun[1]);
  const sm = new MeshBasicMaterial({ color: new Color('#ffe9c8').multiplyScalar(0.82) });
  uni.sun = new Mesh(sg, sm);
  uni.group.add(uni.sun);
  const cg = new PlaneGeometry(1, 1);
  const cm = sunMaterial();
  cm.uniforms.uSize.value = CORONA;
  cm.uniforms.uCore.value = SUN_R / (CORONA / 2);
  uni.corona = new Mesh(cg, cm);
  uni.corona.frustumCulled = false;
  uni.corona.renderOrder = 1;
  uni.group.add(uni.corona);
  uni.disposables.push(sg, sm, cg, cm);

  // Agent halos: a thin inner ring with a travelling highlight and an outer ring of three arcs, counter-rotating.
  if (uni.agents.length) {
    const ga = new RingGeometry(1.62, 1.78, uni.q.ring, 1);
    const gb = new RingGeometry(2.2, 2.3, uni.q.ring, 1);
    uni.disposables.push(ga, gb);
    for (const i of uni.agents) {
      const r = rng(hash(uni.bodies[i].id) ^ 77);
      const ma = haloMaterial(AGENT_C.clone().multiplyScalar(2.2), 0, 1.62, 1.78);
      const mb = haloMaterial(new Color('#d8e6ff').multiplyScalar(1.3), 3, 2.2, 2.3);
      uni.disposables.push(ma, mb);
      const a = new Mesh(ga, ma);
      const b = new Mesh(gb, mb);
      a.rotation.set(Math.PI / 2 + (r() - 0.5) * 0.7, 0, (r() - 0.5) * 0.6, 'XYZ');
      b.rotation.set(Math.PI / 2 + (r() - 0.5) * 1.3 + 0.35, 0.3, (r() - 0.5) * 0.8, 'XYZ');
      a.renderOrder = b.renderOrder = 3;
      uni.bodies[i].halo = [a, b];
      uni.group.add(a, b);
    }
  }
}
