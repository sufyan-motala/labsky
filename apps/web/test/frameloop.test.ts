/// <reference types="node" />
// scene/frameloop.ts driven frame by frame with stub parts: the frame cap, the dt clamp, which store changes reach the
// universe and when. tick(now) is called directly with synthetic timestamps (no real rAF, no real clock).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LabEvent } from '@labsky/model';
import type { Change } from '../src/state.ts';
import type { LoopParts } from '../src/scene/frameloop.ts';

const g = globalThis as Record<string, unknown>;
let rafs = 0;
g.requestAnimationFrame = () => ++rafs;
g.cancelAnimationFrame = () => {};
const { FrameLoop } = await import('../src/scene/frameloop.ts');

const ev = (id: number, extra: Partial<LabEvent> = {}): LabEvent =>
  ({ id, ts: id, source: 't', level: 'info', text: `e${id}`, ...extra }) as LabEvent;
const change = (c: Partial<Change>): Change => ({
  topo: false,
  metrics: false,
  edges: false,
  sources: false,
  reset: false,
  events: [],
  ...c,
});

interface Opts {
  fps?: number;
  motion?: number;
  auto?: boolean;
  debug?: 'off' | 'fps' | 'verbose';
  recent?: LabEvent[];
}

function setup(o: Opts = {}) {
  let listener: ((c: Change) => void) | undefined;
  const seen = {
    renders: 0,
    dts: [] as number[],
    govern: 0,
    events: [] as number[],
    refresh: 0,
    wan: [] as [unknown, unknown][],
    clock: [] as number[],
  };
  const store = { recent: o.recent ?? [], on: (fn: (c: Change) => void) => void (listener = fn) };
  const uni = {
    wpp: 0,
    bodies: [{ e: { metrics: { rx: 1, tx: 2 } } }],
    update: (clock: number) => void seen.clock.push(clock),
    event: (e: LabEvent) => void seen.events.push(e.id),
    refresh: () => void seen.refresh++,
    setSpotlight: () => {},
  };
  const rig = {
    choice: { auto: o.auto ?? true },
    lastCost: 0,
    smoothDt: (d: number) => (seen.dts.push(d), d),
    ladderTick: () => {},
    render: () => void seen.renders++,
    govern: () => void seen.govern++,
  };
  const parts = {
    store,
    ctx: {
      uni,
      backdrop: { setWan: (rx: unknown, tx: unknown) => void seen.wan.push([rx, tx]) },
      hud: { declutter() {} },
      pr: 1,
    },
    scene: {},
    rig,
    dir: { phase: 'idle', phaseT: 0, dimmed: false, cur: { dist: 10 }, update() {}, rebind() {} },
    labels: { update() {} },
    dbg: { level: o.debug ?? 'off', meter: null, beginFrame() {}, update() {} },
    canvas: {},
    motion: o.motion ?? 1,
    fps: o.fps ?? 0,
  } as unknown as LoopParts;
  const loop = new FrameLoop(parts);
  let rebuilds = 0;
  loop.rebuild = () => void rebuilds++;
  const t0 = performance.now();
  const tick = (loop as unknown as { tick: (now: number) => void }).tick;
  return {
    loop,
    seen,
    t0,
    rebuilds: () => rebuilds,
    emit: (c: Partial<Change>) => listener!(change(c)),
    /** One display refresh at t0 + ms. */
    at: (ms: number) => tick(t0 + ms),
    /** `n` refreshes every `iv` ms from `from`; each timestamp off by 0, +jitter or -jitter (period 3, so every gap varies). */
    run(n: number, iv: number, from = 0, jitter = 0) {
      for (let i = 1; i <= n; i++) tick(t0 + from + i * iv + [0, jitter, -jitter][i % 3]);
    },
  };
}

test('uncapped: every display refresh renders', () => {
  const x = setup();
  x.run(120, 1000 / 60);
  assert.equal(x.seen.renders, 120);
  const y = setup();
  y.run(144, 1000 / 144);
  assert.equal(y.seen.renders, 144);
});

test('fps cap 30 on a 60 Hz display renders every other refresh, even with vsync jitter', () => {
  const x = setup({ fps: 30 });
  x.run(120, 1000 / 60);
  assert.equal(x.seen.renders, 60);
  // +-0.7 ms timestamp jitter: two refreshes can be 31.9 ms apart; the 1.5 ms slack still lets them through (no 20 fps beat)
  const j = setup({ fps: 30 });
  j.run(120, 1000 / 60, 0, 0.7);
  assert.equal(j.seen.renders, 60);
});

test('fps cap 60 on a 60 Hz display drops nothing; on 144 Hz it snaps to a divisor below the cap', () => {
  const x = setup({ fps: 60 });
  x.run(120, 1000 / 60, 0, 0.7);
  assert.equal(x.seen.renders, 120);
  const y = setup({ fps: 60 });
  y.run(144, 1000 / 144); // one second
  assert.equal(y.seen.renders, 48, 'every third refresh: never above the cap');
  const z = setup({ fps: 72 });
  z.run(144, 1000 / 144);
  assert.equal(z.seen.renders, 72);
});

test('the next frame is always requested, rendered or skipped (the loop never stalls)', () => {
  const x = setup({ fps: 30 });
  const before = rafs;
  x.run(10, 1000 / 60);
  assert.equal(rafs - before, 10);
  assert.equal(x.seen.renders, 5);
});

test('dt: seconds, clamped to 0.1 after a long gap (tab hidden, GC), scaled by the debug speed', () => {
  const x = setup();
  x.at(16);
  x.at(32);
  x.at(5032); // 5 s gap
  x.loop.dbgSpeed = 2;
  x.at(5048);
  assert.ok(Math.abs(x.seen.dts[1] - 0.016) < 1e-9);
  assert.equal(x.seen.dts[2], 0.1);
  assert.ok(Math.abs(x.seen.dts[3] - 0.016) < 1e-9, 'smoothDt sees the raw dt; the speed applies after');
  const clk = x.seen.clock;
  assert.ok(Math.abs(clk[3] - clk[2] - 0.032) < 1e-9, 'the simulation advanced by 2 x dt');
  assert.equal(x.loop.frames, 4);
});

test('motion 0 (reduced motion) freezes the simulation clock; motion scales it', () => {
  const still = setup({ motion: 0 });
  still.run(60, 1000 / 60);
  assert.equal(still.loop.clock, 0);
  const half = setup({ motion: 0.5 });
  half.run(60, 1000 / 60);
  assert.ok(Math.abs(half.loop.clock - 0.5) < 1e-3, `clock ${half.loop.clock}`);
});

test('the governor is fed only when adaptive and uncapped, or when the verbose overlay wants the cost', () => {
  const runGov = (o: Opts) => {
    const x = setup(o);
    x.run(10, 16);
    return x.seen.govern;
  };
  assert.equal(runGov({}), 10);
  assert.equal(runGov({ fps: 30 }), 0);
  assert.equal(runGov({ auto: false }), 0);
  assert.equal(runGov({ auto: false, debug: 'fps' }), 0);
  assert.equal(runGov({ auto: false, debug: 'verbose' }), 10);
  assert.equal(runGov({ fps: 30, debug: 'verbose' }), 5);
});

test('events with an actor or target become beams on the next frame; plain lines do not', () => {
  const x = setup();
  x.emit({ events: [ev(1, { target: 'a' }), ev(2), ev(3, { actor: 'b' })] });
  assert.deepEqual(x.seen.events, []);
  x.at(16);
  assert.deepEqual(x.seen.events, [1, 3]);
  x.at(32);
  assert.deepEqual(x.seen.events, [1, 3], 'delivered once');
});

test('a snapshot reset does not replay its events as beams', () => {
  const x = setup();
  x.emit({ reset: true, topo: false, events: [ev(1, { target: 'a' })] });
  x.at(16);
  assert.deepEqual(x.seen.events, []);
});

test('the beam queue keeps only the newest 40', () => {
  const x = setup();
  const many = Array.from({ length: 50 }, (_, i) => ev(i, { target: 'a' }));
  x.emit({ events: many });
  x.at(16);
  assert.equal(x.seen.events.length, 40);
  assert.equal(x.seen.events[0], 10);
  assert.equal(x.seen.events.at(-1), 49);
});

test('topology changes rebuild at most every 1.5 s; beams wait for the rebuild', () => {
  const x = setup();
  x.emit({ topo: true, events: [ev(1, { target: 'a' })] });
  x.at(16);
  assert.equal(x.rebuilds(), 0, 'too soon after the initial build');
  assert.deepEqual(x.seen.events, [], 'beams are held while a rebuild is pending');
  x.at(1499);
  assert.equal(x.rebuilds(), 0);
  x.at(1516);
  assert.equal(x.rebuilds(), 1);
  assert.deepEqual(x.seen.events, [1]);
  x.emit({ topo: true });
  x.at(1600);
  x.at(3000);
  assert.equal(x.rebuilds(), 1, 'gap counts from the last rebuild');
  x.at(3020);
  assert.equal(x.rebuilds(), 2);
  x.at(6000);
  assert.equal(x.rebuilds(), 2, 'no change, no rebuild');
});

test('metric, source and edge changes refresh in place (no rebuild) and re-read the WAN rates', () => {
  for (const k of ['metrics', 'sources', 'edges'] as const) {
    const x = setup();
    x.emit({ [k]: true });
    x.at(16);
    x.at(32);
    assert.equal(x.seen.refresh, 1, k);
    assert.deepEqual(x.seen.wan, [[1, 2]], k);
    assert.equal(x.rebuilds(), 0, k);
  }
});

test('first-snapshot replay: the newest 6 actor/target events, from 1.4 s of sim clock, 0.9 s apart', () => {
  const recent = [ev(1), ...Array.from({ length: 8 }, (_, i) => ev(10 + i, { actor: 'x' })), ev(99)];
  const x = setup({ recent });
  assert.deepEqual(
    x.loop.replay.map((e) => e.id),
    [12, 13, 14, 15, 16, 17],
  );
  const step = 1000 / 60;
  let t = 0;
  const until = (clock: number) => {
    while (x.loop.clock < clock) x.at((t += step));
  };
  until(1.38);
  assert.deepEqual(x.seen.events, []);
  until(1.42);
  assert.deepEqual(x.seen.events, [12]);
  until(2.28);
  assert.deepEqual(x.seen.events, [12]);
  until(2.36);
  assert.deepEqual(x.seen.events, [12, 13]);
  until(10);
  assert.deepEqual(x.seen.events, [12, 13, 14, 15, 16, 17]);
  assert.equal(x.loop.replay.length, 0);
});
