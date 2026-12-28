/// <reference types="node" />
// `?replay=` shows past agent work: it may glow inside the replay, but must not be saved as if it had just happened,
// or the live wall (which restores embers from localStorage) glows with it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Scene } from 'three';
import type { Entity, LabEvent, Snapshot } from '@labsky/model';
import type { LoopParts } from '../src/scene/frameloop.ts';
import { EMBER_HALF_LIFE_S, EMBER_KEY } from '../src/scene/universe/afterglow.ts';
import { startReplay } from '../src/replay.ts';
import { Store } from '../src/state.ts';
import { QUALITY } from './universe-golden.ts';

const saved = new Map<string, string>();
const g = globalThis as Record<string, unknown>;
g.location = { search: '?replay=24h' };
g.localStorage = {
  getItem: (k: string) => saved.get(k) ?? null,
  setItem: (k: string, v: string) => void saved.set(k, v),
};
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
const work: LabEvent = { id: 1, ts: 500, source: 't', level: 'info', text: 'w', actor: 'bot', target: 'svc' };
const snapshot = (events: LabEvent[]): Snapshot => ({
  rev: 0,
  boot: 'b',
  site: 'lab',
  entities: [E('core', 'core'), E('host', 'host'), E('svc', 'service', 'host'), E('bot', 'agent', 'host')],
  edges: [],
  events,
  sources: [],
});

/** A universe fed the store's events for a few seconds, long enough for embers to be persisted. */
function show(store: Store) {
  const uni = new Universe(store, QUALITY);
  for (const e of store.recent) uni.event(e);
  for (let i = 1; i <= 100; i++) uni.update(i * 0.1, 0.1, 1);
  return uni;
}

async function replaying(store: Store, ok: boolean, clock = { now: 0, tick: () => {} }): Promise<void> {
  const data = { from: 1000, to: 11_000, base: snapshot([work]), frames: [] };
  const fetchFn = (async () => ({ ok, status: 503, json: async () => data })) as unknown as typeof fetch;
  const interval = globalThis.setInterval;
  globalThis.setInterval = ((tick: () => void) => {
    clock.tick = tick;
    return 0;
  }) as unknown as typeof setInterval;
  try {
    await startReplay(
      store,
      { windowMs: 1, speed: 1, step: 0, loop: true },
      { chip() {}, clock() {}, clear() {}, fallback() {} },
      fetchFn,
      () => clock.now,
    );
  } finally {
    globalThis.setInterval = interval;
  }
}

test('replayed agent work glows in the replay but is not saved', async () => {
  saved.clear();
  const store = new Store();
  await replaying(store, true);
  const uni = show(store);
  assert.ok(uni.bodies[uni.byId.get('svc')!].ember > 0, 'the replay itself still shows the afterglow');
  assert.equal(saved.get(EMBER_KEY), undefined);
});

test('a replay that falls back to the live stream still saves embers', async () => {
  saved.clear();
  const store = new Store();
  await replaying(store, false);
  store.applySnapshot(snapshot([work]));
  show(store);
  assert.match(saved.get(EMBER_KEY) ?? '', /svc/);
});

/** What a frame does with the store's changes, late enough for a pending rebuild and the first-snapshot beams. */
function frame(loop: InstanceType<typeof FrameLoop>): void {
  loop.clock = 10;
  (loop as unknown as { syncData(now: number): void }).syncData(performance.now() + 10_000);
}

/** A frame loop over a replay whose agent has just worked on `svc`. */
async function rig() {
  saved.clear();
  const store = new Store();
  const clock = { now: 0, tick: () => {} };
  await replaying(store, true, clock);
  const ctx = { uni: show(store), backdrop: { setWan() {} } };
  const loop = new FrameLoop({
    store,
    ctx,
    scene: new Scene(),
    rig: { tier: 0, choice: { auto: false }, applyDust() {} },
    dir: { rebind() {} },
    dbg: { level: 'off' },
    fps: 0,
  } as unknown as LoopParts);
  const ember = () => {
    const i = ctx.uni.byId.get('svc');
    return i === undefined ? undefined : ctx.uni.bodies[i].ember;
  };
  /** Replay the whole window, so that the next tick starts the second pass. */
  const nextPass = () => {
    clock.now += 10_000;
    clock.tick();
  };
  return { store, loop, ember, nextPass };
}

test('a rebuild keeps the embers the replay never saved', async () => {
  const { loop, ember } = await rig();
  const before = ember();
  loop.rebuild();
  assert.equal(ember(), before);
});

test('a body removed and back later in the replay still glows, cooled by the time it was away', async (t) => {
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  const { store, loop, ember } = await rig();
  const before = ember()!;
  assert.ok(before > 0.25);
  store.applyDelta({ rev: 0, remove: ['svc'] });
  loop.rebuild();
  assert.equal(ember(), undefined);
  now += 1000;
  loop.rebuild(); // another change while it is away
  now += (EMBER_HALF_LIFE_S - 1) * 1000;
  store.applyDelta({ rev: 0, upsert: [E('svc', 'service', 'host')] });
  loop.rebuild();
  assert.ok(Math.abs(ember()! - before / 2) < 1e-9);
  assert.equal(saved.get(EMBER_KEY), undefined);
});

test('the next pass of a looping replay starts without the glow of the last one', async () => {
  const { loop, ember, nextPass } = await rig();
  assert.ok(ember()! > 0);
  nextPass(); // back to the start of the window: the work has not happened yet
  assert.equal(ember(), 0);
  loop.rebuild();
  assert.equal(ember(), 0);
});

test('a body that was away when the replay rewound does not come back glowing', async () => {
  const { store, loop, ember, nextPass } = await rig();
  store.applyDelta({ rev: 0, remove: ['svc'] });
  loop.rebuild();
  nextPass();
  loop.rebuild();
  assert.equal(ember(), 0);
});

test("a scene that loads during a replay does not show the live page's embers in the past", async () => {
  saved.clear();
  saved.set(EMBER_KEY, JSON.stringify({ at: Date.now(), h: { svc: 0.8 } }));
  const store = new Store();
  await replaying(store, true);
  const uni = new Universe(store, QUALITY);
  assert.equal(uni.bodies[uni.byId.get('svc')!].ember, 0);
});

test('a scene that loaded before the replay history arrived drops the live embers at the start', async () => {
  saved.clear();
  saved.set(EMBER_KEY, JSON.stringify({ at: Date.now(), h: { svc: 0.8 } }));
  const store = new Store();
  store.applySnapshot(snapshot([]));
  const ctx = { uni: new Universe(store, QUALITY) };
  new FrameLoop({
    store,
    ctx,
    rig: { choice: { auto: false } },
    dbg: { level: 'off' },
    fps: 0,
  } as unknown as LoopParts);
  await replaying(store, true);
  assert.equal(ctx.uni.bodies[ctx.uni.byId.get('svc')!].ember, 0);
});

test('work of the last pass still waiting to be drawn (hidden tab) is not drawn in the next one', async () => {
  const { store, loop, ember, nextPass } = await rig();
  frame(loop); // the first-snapshot beams are out of the way
  assert.equal(loop.replay.length, 0);
  store.applyDelta({ rev: 0, events: [{ ...work, id: 2 }] });
  nextPass();
  frame(loop);
  assert.equal(ember(), 0);
  store.applyDelta({ rev: 0, events: [{ ...work, id: 3 }] });
  frame(loop);
  assert.ok(ember()! > 0, 'the work of this pass does glow');
});

test('live events waiting to open the scene are not drawn once the replay starts', async () => {
  saved.clear();
  const store = new Store();
  store.applySnapshot(snapshot([work]));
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
  assert.equal(loop.replay.length, 1);
  await replaying(store, true);
  frame(loop);
  assert.equal(ctx.uni.bodies[ctx.uni.byId.get('svc')!].ember, 0);
});
