/// <reference types="node" />
// A topology change rebuilds the universe: what an impact (or acting) left on a body must carry on fading, and on every
// body, hosts and the core included, it must fade.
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
const EVENT: LabEvent = { id: 'e1', ts: 0, text: 'x', source: 't', level: 'info' };

/** The real FrameLoop.rebuild() around a real universe. */
function lab(realCore = true) {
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
  ctx.uni.nextAmbient = Infinity;
  const delta = (d: { upsert?: Entity[]; remove?: string[] }) => {
    store.applyDelta({ rev: store.rev + 1, ...d });
    loop.rebuild();
    ctx.uni.nextAmbient = Infinity;
  };
  return { store, ctx, step, delta };
}

type Lab = ReturnType<typeof lab>;
const body = (x: Lab, id: string) => x.ctx.uni.bodies[x.ctx.uni.byId.get(id)!];
const impact = (x: Lab, id: string) => {
  const b = body(x, id);
  return {
    flash: b.flash,
    nova: b.nova,
    deploy: b.deploy,
    think: b.think,
    flashColor: b.flashColor.getHex(),
    novaColor: b.novaColor.getHex(),
  };
};
/** Sends the event and runs until its comet has landed, plus a few frames of fading. */
const hit = (x: Lab, ev: Partial<LabEvent>) => {
  x.ctx.uni.event({ ...EVENT, actor: 'bot', ...ev });
  const c = x.ctx.uni.comets.find((c) => c.on)!;
  x.step(Math.ceil(c.dur * 60) + 5);
};

for (const target of ['web', 'host', 'core']) {
  for (const [name, ev] of [
    ['supernova', { level: 'crit' }],
    ['deploy', { fx: 'deploy' }],
  ] as const) {
    test(`a ${name} on ${target} carries over a rebuild, and fades out`, () => {
      const x = lab();
      hit(x, { ...ev, target });
      const was = impact(x, target);
      assert.ok(was.flash > 0 && (was.nova > 0 || was.deploy > 0), 'it landed');
      x.delta({ remove: ['filler'] });
      assert.deepEqual(impact(x, target), was);
      x.step(600);
      const { flash, nova, deploy } = impact(x, target);
      assert.deepEqual({ flash, nova, deploy }, { flash: 0, nova: 0, deploy: 0 });
    });
  }
}

test('an agent that just acted is still thinking after a rebuild', () => {
  const x = lab();
  x.ctx.uni.event({ ...EVENT, actor: 'bot', target: 'web' });
  x.step(30);
  const was = body(x, 'bot').think;
  assert.ok(was > 0);
  x.delta({ remove: ['filler'] });
  assert.equal(body(x, 'bot').think, was);
});

test('an impact on the core stays when the virtual one replaces a removed real core', () => {
  const x = lab();
  hit(x, { level: 'crit', target: 'core' });
  const was = impact(x, 'core');
  x.delta({ remove: ['core'] });
  const virtual = x.ctx.uni.bodies[0].id;
  assert.notEqual(virtual, 'core');
  assert.deepEqual(impact(x, virtual), was);
});

test("the core's event glow carries over a rebuild", () => {
  const x = lab();
  x.ctx.uni.event({ ...EVENT, actor: 'bot', target: 'web' });
  x.step(30);
  const { activity, pulse } = x.ctx.uni;
  assert.ok(activity > 0 && pulse > 0);
  x.delta({ remove: ['filler'] });
  assert.deepEqual([x.ctx.uni.activity, x.ctx.uni.pulse], [activity, pulse]);
});

test("a replay's rewind drops impacts, before and after the rebuild", () => {
  const x = lab();
  hit(x, { level: 'crit', target: 'web' });
  x.store.replaying = true;
  x.store.applySnapshot({
    rev: 1,
    entities: [...x.store.entities.values()],
    edges: [],
    events: [],
    sources: [],
    serverTime: 0,
  });
  const quiet = { flash: 0, nova: 0, deploy: 0, think: 0 };
  const check = () => {
    for (const id of ['web', 'bot']) {
      const { flashColor: _f, novaColor: _n, ...now } = impact(x, id);
      assert.deepEqual(now, quiet, id);
    }
    assert.deepEqual([x.ctx.uni.activity, x.ctx.uni.pulse], [0, 0]);
  };
  check();
  x.delta({ remove: ['filler'] });
  check();
});
