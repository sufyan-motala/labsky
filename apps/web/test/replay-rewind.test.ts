/// <reference types="node" />
// A looping `?replay=` goes back to the start of its window: what the scene drew from the last pass has not happened
// yet. (Its afterglow: replay-embers.test.ts.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Scene } from 'three';
import type { Entity, LabEvent, Snapshot } from '@labsky/model';
import type { LoopParts } from '../src/scene/frameloop.ts';
import { type HistoryFrame, startReplay } from '../src/replay.ts';
import { Store } from '../src/state.ts';
import { QUALITY } from './universe-golden.ts';

const g = globalThis as Record<string, unknown>;
g.window = {};
g.requestAnimationFrame = () => 0;
g.cancelAnimationFrame = () => {};
const { FrameLoop } = await import('../src/scene/frameloop.ts');
const { Universe } = await import('../src/scene/universe.ts');

const E = (id: string, kind: Entity['kind'], parent?: string): Entity => ({
  id,
  kind,
  label: id,
  status: 'ok',
  source: 't',
  parent,
});
const ev = (id: number, actor: string, target: string, tool?: LabEvent['tool']): LabEvent => ({
  id,
  ts: id,
  source: 't',
  level: 'info',
  text: `e${id}`,
  actor,
  target,
  tool,
});
const SPAN = 100_000;

/** A running replay of `frames` (`t`: ms into the window) at speed 1, from a lab that also has `more`. */
async function replay(frames: HistoryFrame[], more: Entity[] = []) {
  const base: Snapshot = {
    rev: 0,
    boot: 'b',
    site: 'lab',
    entities: [E('core', 'core'), E('host', 'host'), E('svc', 'service', 'host'), E('bot', 'agent', 'host'), ...more],
    edges: [],
    events: [],
    sources: [],
  };
  const store = new Store();
  store.applySnapshot(base);
  const ctx = { uni: new Universe(store, QUALITY), backdrop: { setWan() {} } };
  const loop = new FrameLoop({
    store,
    ctx,
    scene: new Scene(),
    rig: { tier: 0, choice: { auto: false }, applyDust() {} },
    dir: { rebind() {} },
    dbg: { level: 'off' },
    fps: 0,
  } as unknown as LoopParts);
  let now = 0;
  let tick = () => {};
  const interval = globalThis.setInterval;
  globalThis.setInterval = ((f: () => void) => {
    tick = f;
    return 0;
  }) as unknown as typeof setInterval;
  try {
    await startReplay(
      store,
      { windowMs: SPAN, speed: 1, step: 0, loop: true },
      { chip() {}, clock() {}, clear() {}, fallback() {} },
      (async () => ({ ok: true, json: async () => ({ from: 0, to: SPAN, base, frames }) })) as unknown as typeof fetch,
      () => now,
    );
  } finally {
    globalThis.setInterval = interval;
  }
  let t = 0;
  let wall = performance.now();
  return {
    ctx,
    /** Move the replay to `at` ms since it started and draw `frames` tenths of a second of it. */
    to(at: number, frames = 50) {
      now = at;
      tick();
      for (let i = 0; i < frames; i++) {
        wall += 100;
        (loop as unknown as { syncData(now: number): void }).syncData(wall);
        ctx.uni.update((t += 0.1), 0.1, 1);
      }
    },
    shapes: () => ctx.uni.cn.tr.slots.filter((s) => s.used),
    /** How far `id` is from the agent it belongs to. */
    apart(id: string, parent: string) {
      const { bodies, byId } = ctx.uni;
      return bodies[byId.get(id)!].pos.distanceTo(bodies[byId.get(parent)!].pos);
    },
  };
}

test('the next pass starts without the constellations of the last one, and draws its own', async () => {
  const r = await replay([{ rev: 1, t: 50_000, events: [ev(1, 'bot', 'svc', 'read'), ev(2, 'bot', 'svc', 'write')] }]);
  r.to(60_000);
  assert.deepEqual(
    r.shapes().map((s) => s.n),
    [2],
  );
  r.to(SPAN + 10_000); // before the work
  assert.equal(r.shapes().length, 0);
  const { glowBase } = r.ctx.uni.cn;
  assert.ok(
    r.ctx.uni.glowSize.subarray(glowBase).every((s) => s === 0),
    'its dots are gone too',
  );
  r.to(SPAN + 60_000);
  assert.deepEqual(
    r.shapes().map((s) => s.n),
    [2],
    'not joined to the run of the last pass',
  );
});

test('a subagent that reported back in the last pass splits off again in the next one', async () => {
  const r = await replay([
    { rev: 1, t: 20_000, upsert: [E('sub', 'agent', 'bot')] },
    { rev: 2, t: 50_000, events: [ev(1, 'bot', 'sub')] },
    { rev: 3, t: 80_000, remove: ['sub'] },
  ]);
  r.to(30_000);
  const out = r.apart('sub', 'bot');
  assert.ok(out > 0.1, `split off: ${out}`);
  r.to(60_000);
  assert.ok(r.apart('sub', 'bot') < 1e-6, 'rejoined');
  r.to(90_000);
  assert.equal(r.ctx.uni.byId.get('sub'), undefined);
  r.to(SPAN + 30_000);
  assert.ok(r.apart('sub', 'bot') > 0.1, `second pass: ${r.apart('sub', 'bot')} from its parent, was ${out}`);
});

test('a subagent that is there from the start of the window does not split off again in each pass', async () => {
  const r = await replay([{ rev: 1, t: 50_000, events: [ev(1, 'bot', 'sub')] }], [E('sub', 'agent', 'bot')]);
  r.to(30_000);
  const out = r.apart('sub', 'bot');
  assert.ok(out > 0.1, `split off: ${out}`);
  r.to(60_000);
  assert.ok(r.apart('sub', 'bot') < 1e-6, 'rejoined');
  r.to(SPAN + 10_000, 1);
  const next = r.apart('sub', 'bot');
  assert.ok(Math.abs(next - out) < out * 0.1, `first frame of the second pass: ${next} from its parent, was ${out}`);
});

test('a subagent still drawn after the rewind splits off from its parent in the next pass', async () => {
  const r = await replay([{ rev: 1, t: 90_000, upsert: [E('sub', 'agent', 'bot')] }]);
  r.to(10_000);
  r.to(95_000, 10); // the scene is rebuilt with it, so the rewind has to wait for the next rebuild
  r.to(SPAN + 10_000, 3);
  assert.notEqual(r.ctx.uni.byId.get('sub'), undefined, 'still drawn');
  r.to(SPAN + 20_000);
  assert.equal(r.ctx.uni.byId.get('sub'), undefined);
  r.to(SPAN + 95_000, 1);
  const start = r.apart('sub', 'bot');
  r.to(SPAN + 96_000);
  const out = r.apart('sub', 'bot');
  assert.ok(start < out / 2, `starts ${start} from its parent, ends ${out}`);
});
