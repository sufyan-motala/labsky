/// <reference types="node" />
// The sun, the galaxy cores and the GPU glows breathe at a pace that follows live cpu/gpu. A new reading changes the
// pace from here on; it must not move the breath itself, however long the page has been up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Scene, type ShaderMaterial } from 'three';
import type { Entity } from '@labsky/model';
import type { LoopParts } from '../src/scene/frameloop.ts';
import { Store } from '../src/state.ts';
import { QUALITY } from './universe-golden.ts';

const g = globalThis as Record<string, unknown>;
g.requestAnimationFrame = () => 0;
g.cancelAnimationFrame = () => {};
const { FrameLoop } = await import('../src/scene/frameloop.ts');
const { Universe } = await import('../src/scene/universe.ts');

const DT = 1 / 60;
const DAY = 86400;
/** Fastest pace at full load (rad/s), with room for float32 output buffers. */
const MAX_STEP = 3.3 * DT + 0.001;

const E = (id: string, kind: Entity['kind'], metrics: Record<string, number>): Entity => ({
  id,
  kind,
  label: id,
  status: 'ok',
  source: 't',
  metrics,
});

function running(cpu: number, gpu: number, uptime = 2 * DAY) {
  const store = new Store();
  const ctx = { uni: null as unknown as InstanceType<typeof Universe> };
  const set = (c: number, u: number) =>
    store.applyDelta({
      rev: store.rev + 1,
      upsert: [E('core', 'core', { cpu: c }), E('host', 'host', { cpu: c, gpu: u })],
    });
  set(cpu, gpu);
  ctx.uni = new Universe(store, QUALITY);
  const loop = new FrameLoop({
    store,
    ctx,
    scene: new Scene(),
    rig: { tier: 0, choice: { auto: false }, applyDust() {} },
    dir: { rebind() {} },
    dbg: { level: 'off' },
    fps: 0,
  } as unknown as LoopParts);
  let t = uptime;
  const frame = (motion = 1) => ctx.uni.update((t += DT * motion), DT, motion);
  const reading = (c: number, u: number) => {
    set((cpu = c), (gpu = u));
    ctx.uni.refresh();
  };
  /** Where each breath is (-1..1), worked back from what is drawn. */
  const breaths = () => {
    const uni = ctx.uni;
    const gal = uni.galaxies[0];
    const n = uni.bodies.length;
    let ring = 0;
    while (ring < uni.nRip && Math.abs(uni.ripW[ring] - 0.035) > 1e-6) ring++;
    assert.ok(ring < uni.nRip, 'the GPU ring is drawn');
    return {
      corona: (uni.corona.material as ShaderMaterial).uniforms.uPulse.value * 2 - 1,
      core: (gal.mat.uniforms.uCore.value - 0.85 - cpu * 0.9) / (0.18 * (0.3 + cpu)),
      coreGlow: (uni.glowSize[gal.body] / gal.radius - 0.3) / (0.07 * (0.3 + cpu)),
      gpuGlow: ((uni.glowSize[n + 2] / gal.radius - 0.08 - 0.08 * gpu) / 0.02) * 2 - 1,
      gpuRing: ((uni.ripSize[ring] / gal.radius - 0.36) / 0.1) * 2 - 1,
    };
  };
  frame();
  return { ctx, loop, store, frame, reading, breaths };
}

type Breaths = ReturnType<ReturnType<typeof running>['breaths']>;

function assertContinuous(before: Breaths, after: Breaths, when: string): void {
  for (const k of Object.keys(before) as (keyof Breaths)[]) {
    const d = Math.abs(after[k] - before[k]);
    assert.ok(d <= MAX_STEP, `${when}: ${k} jumped by ${d.toFixed(3)}`);
  }
}

test('a new cpu or gpu reading does not make any breath jump', () => {
  const x = running(0.3, 0.5);
  let prev = x.breaths();
  for (let i = 0; i < 600; i++) {
    if (i % 10 === 0) x.reading(0.2 + ((i * 7) % 60) / 100, 0.3 + ((i * 11) % 60) / 100);
    x.frame();
    const now = x.breaths();
    assertContinuous(prev, now, `frame ${i}`);
    prev = now;
  }
});

test('a rebuild does not make any breath jump', () => {
  const x = running(0.3, 0.5);
  for (let i = 0; i < 100; i++) x.frame();
  const before = x.breaths();
  x.store.applyDelta({ rev: x.store.rev + 1, upsert: [E('new', 'client', {})] });
  x.loop.rebuild();
  x.frame();
  assert.ok(x.ctx.uni.byId.has('new'));
  assertContinuous(before, x.breaths(), 'rebuild');
});

test('the sun keeps its breath when a real core replaces the virtual one', () => {
  const x = running(0.3, 0.5);
  x.store.applyDelta({ rev: x.store.rev + 1, remove: ['core'] });
  x.loop.rebuild();
  for (let i = 0; i < 100; i++) x.frame();
  const before = x.breaths().corona;
  x.reading(0.3, 0.5);
  x.loop.rebuild();
  x.frame();
  const d = Math.abs(x.breaths().corona - before);
  assert.ok(d <= MAX_STEP, `corona jumped by ${d.toFixed(3)}`);
});

test('a busier lab breathes faster, and without motion nothing breathes', () => {
  const beats = (load: number, motion: number) => {
    const x = running(load, load, 0);
    const n = { corona: 0, core: 0, coreGlow: 0, gpuGlow: 0, gpuRing: 0 };
    let prev = x.breaths();
    for (let i = 0; i < 60 * 60; i++) {
      x.frame(motion);
      const now = x.breaths();
      for (const k of Object.keys(n) as (keyof Breaths)[]) if (prev[k] < 0 && now[k] >= 0) n[k]++;
      prev = now;
    }
    return n;
  };
  const calm = beats(0.1, 1);
  const busy = beats(0.9, 1);
  for (const k of Object.keys(calm) as (keyof Breaths)[]) assert.ok(busy[k] > calm[k] && calm[k] > 0, `${k}`);
  assert.deepEqual(beats(0.9, 0), { corona: 0, core: 0, coreGlow: 0, gpuGlow: 0, gpuRing: 0 });
});
