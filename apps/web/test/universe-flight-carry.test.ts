/// <reference types="node" />
// A topology change rebuilds the universe: comets and beams already in the air must finish their flight between the same
// two bodies, and those whose ends are gone must be dropped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Scene } from 'three';
import type { Entity, LabEvent } from '@labsky/model';
import type { LoopParts } from '../src/scene/frameloop.ts';
import { Store } from '../src/state.ts';
import { QUALITY } from './universe-golden.ts';

const g = globalThis as Record<string, unknown>;
g.requestAnimationFrame = () => 0;
g.cancelAnimationFrame = () => {};
const { FrameLoop } = await import('../src/scene/frameloop.ts');
const { Universe } = await import('../src/scene/universe.ts');

const DT = 1 / 60;
const E = (id: string, kind: Entity['kind'], parent?: string): Entity => ({
  id,
  kind,
  label: id,
  status: 'ok',
  source: 't',
  parent,
});
const EVENT: LabEvent = {
  id: 'e1',
  ts: 0,
  text: 'deployed',
  source: 't',
  level: 'info',
  actor: 'bot',
  target: 'web',
  fx: 'deploy',
  tool: 'shell',
};

/** The real FrameLoop.rebuild() around a real universe with one deploy comet and its beam half a second into flight. */
function flying(realCore = true) {
  const store = new Store();
  store.applySnapshot({
    rev: 1,
    // `filler` sits before both ends, so removing it moves their body indices.
    entities: [
      ...(realCore ? [E('core', 'core')] : []),
      E('filler', 'client', 'core'),
      E('host', 'host', 'core'),
      E('stack', 'stack', 'host'),
      E('web', 'service', 'stack'),
      E('bot', 'agent', 'host'),
    ],
    edges: [],
    events: [],
    sources: [],
    serverTime: 0,
  });
  const ctx = { uni: new Universe(store, QUALITY) };
  const loop = new FrameLoop({
    store,
    ctx,
    scene: new Scene(),
    rig: { tier: 0, choice: { auto: false }, applyDust() {} },
    dir: { rebind() {} },
    dbg: { level: 'off' },
    fps: 0,
  } as unknown as LoopParts);
  let t = 0;
  const step = (n = 1) => {
    for (let i = 0; i < n; i++) ctx.uni.update((t += DT), DT, 1);
  };
  ctx.uni.nextAmbient = Infinity; // only the event's own flight
  ctx.uni.event(EVENT);
  step(30);
  const delta = (d: { upsert?: Entity[]; remove?: string[] }) => {
    store.applyDelta({ rev: store.rev + 1, ...d });
    loop.rebuild();
    ctx.uni.nextAmbient = Infinity;
  };
  return { store, ctx, step, delta };
}

const ids = (u: InstanceType<typeof Universe>, f: { from: number; to: number }) => [
  u.bodies[f.from].id,
  u.bodies[f.to].id,
];
const inFlight = (u: InstanceType<typeof Universe>) => ({
  comets: u.comets.filter((c) => c.on),
  beams: u.beams.filter((b) => b.on),
});

test('a comet and beam in flight carry on between the same bodies', () => {
  const x = flying();
  const [c0] = inFlight(x.ctx.uni).comets;
  const [b0] = inFlight(x.ctx.uni).beams;
  const was = { t: c0.t, dur: c0.dur, size: c0.size, age: b0.age, tool: b0.tool };
  const index = c0.to;
  x.delta({ remove: ['filler'] });
  const { comets, beams } = inFlight(x.ctx.uni);
  assert.equal(comets.length, 1);
  assert.equal(beams.length, 1);
  assert.notEqual(comets[0].to, index, 'the target moved to another index');
  assert.deepEqual(ids(x.ctx.uni, comets[0]), ['bot', 'web']);
  assert.deepEqual(ids(x.ctx.uni, beams[0]), ['bot', 'web']);
  const c = comets[0];
  assert.deepEqual({ t: c.t, dur: c.dur, size: c.size, age: beams[0].age, tool: beams[0].tool }, was);
  assert.equal(c.fx, 'deploy');
  x.step(Math.ceil(c.dur * 60));
  assert.ok(x.ctx.uni.bodies[x.ctx.uni.byId.get('web')!].deploy > 0, 'it lands and deploys');
});

for (const gone of ['web', 'bot']) {
  test(`a flight whose ${gone === 'web' ? 'target' : 'source'} is gone is dropped`, () => {
    const x = flying();
    x.delta({ remove: [gone, 'filler'] });
    assert.deepEqual(inFlight(x.ctx.uni), { comets: [], beams: [] });
    x.step(200); // no pool slot still points past the bodies
  });
}

test('a rebuild after the pools went quiet survives a much smaller universe', () => {
  const x = flying();
  x.step(600);
  x.delta({ remove: ['filler', 'host', 'stack', 'web', 'bot'] });
  x.step(2);
  assert.deepEqual(inFlight(x.ctx.uni), { comets: [], beams: [] });
});

test("a replay's rewind drops what is in the air", () => {
  const x = flying();
  x.store.replaying = true;
  x.store.applySnapshot({
    rev: 1,
    entities: [...x.store.entities.values()],
    edges: [],
    events: [],
    sources: [],
    serverTime: 0,
  });
  assert.deepEqual(inFlight(x.ctx.uni), { comets: [], beams: [] });
});

test('a flight from the core stays when a real core replaces the virtual one', () => {
  const x = flying(false);
  x.ctx.uni.event({ ...EVENT, id: 'e2', actor: undefined });
  const virtual = x.ctx.uni.bodies[0].id;
  x.delta({ upsert: [E('gateway', 'core')] });
  assert.notEqual(x.ctx.uni.bodies[0].id, virtual);
  const { comets } = inFlight(x.ctx.uni);
  assert.ok(comets.some((c) => ids(x.ctx.uni, c).join() === 'gateway,web'));
});
