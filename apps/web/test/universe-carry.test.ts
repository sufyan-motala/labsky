/// <reference types="node" />
// A topology change rebuilds the universe: bodies that were already there must continue their orbit, not jump back to
// the angle they started from, and a new body must not land on one that kept its place.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Scene } from 'three';
import type { Entity } from '@labsky/model';
import type { LoopParts } from '../src/scene/frameloop.ts';
import { U } from '../src/scene/materials.ts';
import { widestGap } from '../src/scene/universe/carry.ts';
import { Store } from '../src/state.ts';
import { lab, QUALITY } from './universe-golden.ts';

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

/** The real FrameLoop.rebuild() around a real universe that has been orbiting for a while. */
function running(store: Store, seconds = 300) {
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
  step(seconds * 60);
  const at = () => new Map(ctx.uni.bodies.map((b) => [b.id, { pos: b.pos.clone(), r: b.r, theta: b.theta }]));
  return { ctx, loop, step, at };
}

/** Ids of the bodies that moved further than a hundredth of their orbit between two looks one frame apart. */
function jumped(before: ReturnType<ReturnType<typeof running>['at']>, after: typeof before): string[] {
  const out: string[] = [];
  for (const [id, b] of before) {
    const a = after.get(id);
    if (a && b.r > 0 && a.pos.distanceTo(b.pos) > 0.03 * b.r) out.push(id);
  }
  return out;
}

const upsert = (store: Store, ...ents: Entity[]) => store.applyDelta({ rev: store.rev + 1, upsert: ents });

test('a client that joins does not move any other body', () => {
  const store = lab();
  const x = running(store);
  const before = x.at();
  upsert(store, E('new-client', 'client', 'core'));
  x.loop.rebuild();
  x.step();
  assert.ok(x.ctx.uni.byId.has('new-client'));
  assert.deepEqual(jumped(before, x.at()), []);
});

test('a rebuild without a change (render tier) moves nothing', () => {
  const x = running(lab());
  const before = x.at();
  x.loop.rebuild();
  x.step();
  assert.deepEqual(jumped(before, x.at()), []);
});

const gaps = (angles: number[]) => {
  const a = angles.map((v) => ((v % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)).sort((p, q) => p - q);
  return a.map((v, i) => (i + 1 < a.length ? a[i + 1] - v : a[0] + 2 * Math.PI - v));
};

for (const [kind, parent, n] of [
  ['service', 'stack', 4],
  ['probe', 'core', 6],
] as const)
  test(`a new ${kind} takes a free place on the circle it shares, the others stay`, () => {
    const store = new Store();
    const ents = [E('core', 'core'), E('host', 'host'), E('stack', 'stack', 'host')];
    for (let i = 0; i < n; i++) ents.push(E(`m${i}`, kind, parent));
    upsert(store, ...ents);
    const x = running(store, 60);
    const before = x.at();
    upsert(store, E('a-first', kind, parent)); // sorts first: the layout gives it the angle the first one started from
    x.loop.rebuild();
    const after = x.at();
    for (let i = 0; i < n; i++) assert.equal(after.get(`m${i}`)!.theta, before.get(`m${i}`)!.theta);
    const all = x.ctx.uni.bodies.filter((b) => b.kind === kind).map((b) => b.theta);
    assert.equal(all.length, n + 1);
    assert.ok(Math.min(...gaps(all)) > Math.PI / n - 0.2, `gaps ${gaps(all).map((v) => v.toFixed(2))}`);
  });

for (const kind of ['service', 'probe'] as const)
  test(`moons (${kind}) pushed to another shell do not land on each other`, () => {
    const store = new Store();
    const ents = [E('core', 'core'), E('host', 'host'), E('stack', 'stack', 'host')];
    for (let i = 0; i < 9; i++) ents.push(E(`m${i}`, kind, 'stack'));
    upsert(store, ...ents);
    const x = running(store, 60);
    for (let round = 0; round < 20; round++) {
      x.step(97);
      upsert(store, E(`a${round}`, kind, 'stack'));
      if (round > 2) store.applyDelta({ rev: store.rev + 1, remove: [`a${round - 3}`] });
      x.loop.rebuild();
      const moons = x.ctx.uni.bodies.filter((b) => b.kind === kind);
      for (const a of moons)
        for (const b of moons) {
          if (a.id >= b.id || Math.abs(a.r - b.r) > 0.1) continue;
          assert.ok(Math.min(...gaps([a.theta, b.theta])) > 0.15, `${a.id} on ${b.id}`);
        }
    }
  });

test('a body that moved to another parent starts from the layout', () => {
  const store = new Store();
  upsert(
    store,
    E('core', 'core'),
    E('h1', 'host'),
    E('s1', 'stack', 'h1'),
    E('s2', 'stack', 'h1'),
    E('m', 'service', 's1'),
  );
  const x = running(store, 60);
  upsert(store, E('m', 'service', 's2'));
  x.loop.rebuild();
  const fresh = new Universe(store, QUALITY);
  const theta = (u: typeof fresh) => u.bodies[u.byId.get('m')!].theta;
  assert.equal(theta(x.ctx.uni), theta(fresh));
});

test('positions already match the carried angles before the next frame, for events drawn in between', () => {
  const store = lab();
  const x = running(store, 60);
  const before = x.at();
  upsert(store, E('new-client', 'client', 'core'));
  x.loop.rebuild();
  assert.deepEqual(
    jumped(before, x.at()).filter((id) => !x.ctx.uni.bodies[x.ctx.uni.byId.get(id)!].fixed),
    [],
  );
});

test('a real core replacing the virtual one restarts no orbit', () => {
  const store = new Store();
  upsert(store, E('host', 'host'), E('dev', 'device'), E('p1', 'probe'), E('p2', 'probe'));
  const x = running(store, 60);
  const before = x.at();
  upsert(store, E('core', 'core'));
  x.loop.rebuild();
  for (const id of ['dev', 'p1', 'p2']) assert.equal(x.at().get(id)!.theta, before.get(id)!.theta);
});

test('widestGap', () => {
  assert.ok(Math.abs(widestGap([0]) - Math.PI) < 1e-9);
  assert.ok(Math.abs(widestGap([0, Math.PI / 2]) - 1.25 * Math.PI) < 1e-9);
  assert.ok(Math.abs(widestGap([7 * Math.PI, Math.PI / 2, -Math.PI / 2]) - 0) < 1e-9, 'angles are taken modulo a turn');
});

/** Every link by the ids it joins: where its dashes stand at its source (0..1 dash), its packets and its surge. */
function links(uni: InstanceType<typeof Universe>) {
  const spd = uni.lineGeo.getAttribute('aSpd');
  return new Map(
    uni.edges.map((e, i) => {
      const o = i * (spd.count / uni.edges.length); // vertices per link differ between render tiers
      const v = spd.getZ(o) - U.uTime.value * spd.getX(o);
      const packets = uni.pkts.filter((p) => p.edge === i).map((p) => [p.phase, p.speed, p.rev]);
      const surge = [e.heat, e.warp];
      return [
        `${uni.bodies[e.a].id}>${uni.bodies[e.b].id}`,
        { dash: v - Math.floor(v), count: spd.getY(o), packets, surge },
      ];
    }),
  );
}

/** A lab whose links have been through a change of traffic and an event, so none is as the layout made it. */
function busyLinks() {
  const store = lab();
  const x = running(store, 5);
  U.uTime.value = 1234.5;
  store.applyDelta({
    rev: store.rev + 1,
    edges: store.edges.map((e) => ({ ...e, rate: 3e5 })),
    patch: [{ id: 'h1', metrics: { rx: 2e6, tx: 1e5 } }],
  });
  x.ctx.uni.refresh();
  for (const e of x.ctx.uni.edges) Object.assign(e, { heat: 0.5, warp: 2 });
  return { ...x, store };
}

const sameLinks = (after: ReturnType<typeof links>, before: ReturnType<typeof links>) => {
  for (const [id, b] of before) {
    const a = after.get(id);
    assert.ok(a, id);
    const d = Math.abs(a.dash - b.dash);
    assert.ok(Math.min(d, 1 - d) < 1e-3, `${id}: dashes at ${a.dash}, were at ${b.dash}`);
    assert.deepEqual([a.count, a.packets, a.surge], [b.count, b.packets, b.surge], id);
  }
};

test('a rebuild moves no dash and no packet of the links that stay, whatever comes before them', (t) => {
  t.after(() => void (U.uTime.value = 0));
  const x = busyLinks();
  const before = links(x.ctx.uni);
  // A host sorts among the others, so bodies and links get other numbers.
  upsert(x.store, E('a-client', 'client', 'core'), E('h1-new', 'service', 'h1'));
  x.store.applyDelta({
    rev: x.store.rev + 1,
    edges: [{ id: 'n', from: 'h1-new', to: 'h2', kind: 'net', rate: 1e6 }, ...x.store.edges],
  });
  x.loop.rebuild();
  const after = links(x.ctx.uni);
  sameLinks(after, before);
  const fresh = after.get('h1-new>h2');
  assert.ok(fresh && fresh.packets.length > 3);
  const taken = new Set([...before.values()].flatMap((l) => l.packets.map((p) => p[0])));
  assert.ok(
    fresh.packets.every((p) => !taken.has(p[0])),
    'a new link does not repeat the packets of another',
  );
});

test('traffic that changed along with the topology reaches the links that stay, without a jump', (t) => {
  t.after(() => void (U.uTime.value = 0));
  const x = busyLinks();
  const before = links(x.ctx.uni).get('h1>h2')!;
  upsert(x.store, E('a-client', 'client', 'core'));
  x.store.applyDelta({ rev: x.store.rev + 1, edges: x.store.edges.map((e) => ({ ...e, rate: 1e8 })) });
  x.loop.rebuild();
  const after = links(x.ctx.uni).get('h1>h2')!;
  const d = Math.abs(after.dash - before.dash);
  assert.ok(Math.min(d, 1 - d) < 1e-3);
  assert.equal(after.packets.length, 16);
  assert.deepEqual(after.packets.slice(0, before.packets.length), before.packets);
});

test('a new link does not repeat the packets of one that was added between rebuilds', () => {
  const store = lab();
  const x = running(store, 1);
  const base = store.edges;
  const link = (from: string) => ({ id: from, from, to: 'h2', kind: 'net', rate: 1e4 }) as const;
  // Each link that comes and goes takes packets from the random source, so it is well past its start.
  for (const from of ['h1-st0', 'h1-st1', 'h1-st0']) {
    store.applyDelta({ rev: store.rev + 1, edges: [...base, link(from)] });
    x.ctx.uni.refresh();
  }
  upsert(store, E('new', 'service', 'h1'));
  store.applyDelta({ rev: store.rev + 1, edges: [...store.edges, link('new')] });
  x.loop.rebuild();
  const phases = x.ctx.uni.edges.flatMap((e) => e.own.map((p) => p.phase));
  assert.equal(new Set(phases).size, phases.length);
});

test('a core that becomes an ordinary body does not share its links with the new core', () => {
  const store = new Store();
  const at = (...entities: Entity[]) =>
    store.applySnapshot({
      v: 1,
      rev: store.rev + 1,
      site: 't',
      entities,
      edges: [{ id: 'e', from: 'x', to: 'h', kind: 'net', rate: 1e6 }],
      sources: [],
      events: [],
    } as unknown as Parameters<Store['applySnapshot']>[0]);
  at(E('x', 'core'), E('h', 'host'));
  const x = running(store, 1);
  at(E('c', 'core'), E('x', 'device', 'c'), E('h', 'host'));
  x.loop.rebuild();
  const { edges, pkts } = x.ctx.uni;
  assert.ok(edges.length >= 2);
  assert.equal(new Set(edges.map((e) => e.own)).size, edges.length);
  edges.forEach((e, i) => assert.equal(pkts.filter((p) => p.edge === i).length, e.packets));
});
