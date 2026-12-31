/// <reference types="node" />
// A wall screen runs for weeks without a reload, and the GPU gets the shaders' clock as a 32-bit float.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LoopParts } from '../src/scene/frameloop.ts';
import { U } from '../src/scene/materials.ts';
import { Universe } from '../src/scene/universe.ts';
import { lab, QUALITY } from './universe-golden.ts';

const g = globalThis as Record<string, unknown>;
g.requestAnimationFrame = () => 1;
g.cancelAnimationFrame = () => {};
const { FrameLoop } = await import('../src/scene/frameloop.ts');

const WEEKS = 14 * 86400;
const FRAME = 1000 / 60;

/** The real frame loop around a real universe, as if it had been animating for `seconds`. */
function running(seconds: number) {
  const store = lab();
  const uni = new Universe(store, QUALITY);
  const loop = new FrameLoop({
    store,
    ctx: { uni, backdrop: { setWan() {} }, hud: { declutter() {} }, pr: 1 },
    scene: {},
    rig: { choice: { auto: false }, smoothDt: (d: number) => d, ladderTick() {}, render() {} },
    dir: { phase: 'idle', phaseT: 0, dimmed: false, cur: { dist: 10 }, update() {} },
    labels: { update() {} },
    dbg: { level: 'off', meter: null, beginFrame() {}, update() {} },
    canvas: {},
    motion: 1,
    fps: 0,
  } as unknown as LoopParts);
  loop.clock = seconds;
  const tick = (loop as unknown as { tick: (now: number) => void }).tick;
  let now = performance.now();
  return { uni, frame: () => tick((now += FRAME)) };
}

test('after weeks without a reload, every frame still moves the shader clock by about a frame', () => {
  const x = running(WEEKS);
  x.frame();
  let prev = Math.fround(U.uTime.value); // what uniform1f hands the GPU
  for (let i = 0; i < 60; i++) {
    x.frame();
    const t = Math.fround(U.uTime.value);
    const step = t - prev;
    assert.ok(step > 0.008 && step < 0.025, `frame ${i}: shader clock moved ${step} s`);
    prev = t;
  }
});

test('after weeks, each disk body still sits on the belt arc the shader draws for it', () => {
  const x = running(WEEKS);
  x.frame();
  const disks = x.uni.bodies.filter((b) => b.kind === 'disk');
  assert.ok(disks.length > 0);
  for (const d of disks) {
    const host = x.uni.bodies[d.parent].pos;
    // The belt is drawn at angle0 + uTime * omega, with angle0 = theta.
    const shader = d.theta + Math.fround(U.uTime.value) * Math.fround(d.omega);
    const rel = d.pos.clone().sub(host);
    const body = Math.atan2(rel.dot(d.bx), rel.dot(d.ax)); // in the galaxy's own (tilted) plane
    const off = Math.atan2(Math.sin(body - shader), Math.cos(body - shader));
    assert.ok(Math.abs(off) < 0.02, `${d.id} is ${off.toFixed(3)} rad off its arc`);
  }
});
