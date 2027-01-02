/// <reference types="node" />
// FrameLoop.rebuild() and the links: what was drawn goes on where it was, what is new is laid out as new, and the
// universe keeps working afterwards. Written from the behaviour a viewer sees, not from how it is carried over.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { Scene } from 'three';
import type { Edge, Entity } from '@labsky/model';
import type { LoopParts } from '../src/scene/frameloop.ts';
import { U } from '../src/scene/materials.ts';
import { Store } from '../src/state.ts';
import { lab, QUALITY } from './universe-golden.ts';

const g = globalThis as Record<string, unknown>;
g.requestAnimationFrame = () => 0;
g.cancelAnimationFrame = () => {};
const { FrameLoop } = await import('../src/scene/frameloop.ts');
const { Universe } = await import('../src/scene/universe.ts');

const DT = 1 / 60;
const E = (id: string, kind: Entity['kind'], parent?: string, metrics: Record<string, number> = {}): Entity => ({
  id,
  kind,
  label: id,
  status: 'ok',
  source: 't',
  parent,
  metrics,
});
const NET = (from: string, to: string, rate = 1e6): Edge => ({ id: `${from}-${to}`, from, to, kind: 'net', rate });
const E1 = NET('h1', 'h2');
const E2: Edge = { id: 'e2', from: 'h2-st0', to: 'h3-st1', kind: 'flow' };

afterEach(() => {
  U.uTime.value = 0;
});

interface Link {
  dash: number;
  speed: number;
  count: number;
  packets: (number | boolean)[][];
  surge: number[];
  length: number;
}

function setup(store: Store) {
  const ctx = { uni: new Universe(store, QUALITY) };
  const rig = { tier: 0, choice: { auto: false }, applyDust() {} };
  const loop = new FrameLoop({
    store,
    ctx,
    scene: new Scene(),
    rig,
    dir: { rebind() {} },
    dbg: { level: 'off' },
    fps: 0,
  } as unknown as LoopParts);
  let t = 0;
  const x = {
    store,
    ctx,
    rig,
    /** Frames, with the shader clock running along as in the frame loop. */
    step(n = 1) {
      for (let i = 0; i < n; i++) {
        t += DT;
        U.uTime.value += DT;
        ctx.uni.update(t, DT, 1);
      }
    },
    rebuild() {
      loop.rebuild();
      valid(ctx.uni);
    },
    upsert: (...upsert: Entity[]) => store.applyDelta({ rev: store.rev + 1, upsert }),
    remove: (...remove: string[]) => store.applyDelta({ rev: store.rev + 1, remove }),
    edges: (edges: Edge[]) => store.applyDelta({ rev: store.rev + 1, edges }),
    metrics: (id: string, metrics: Record<string, number>) =>
      store.applyDelta({ rev: store.rev + 1, patch: [{ id, metrics }] }),
    links: () => links(ctx.uni),
    link(id: string): Link {
      const l = links(ctx.uni).get(id);
      assert.ok(l, `no link ${id}`);
      return l;
    },
    /** Gives every link its own surge, as if events had touched them at different times. */
    surge() {
      ctx.uni.edges.forEach((e, i) => Object.assign(e, { heat: 0.2 + 0.05 * (i % 10), warp: 1 + i }));
    },
  };
  U.uTime.value = 1234.5;
  x.step(120);
  return x;
}

/** Every link by the ids it joins (`*` is the core, whatever its id), as copies. */
function links(uni: InstanceType<typeof Universe>): Map<string, Link> {
  const spd = uni.lineGeo.getAttribute('aSpd');
  const per = spd.count / uni.edges.length;
  const name = (i: number) => (i === 0 ? '*' : uni.bodies[i].id);
  return new Map(
    uni.edges.map((e, i) => {
      const v = spd.getZ(i * per) - U.uTime.value * spd.getX(i * per);
      return [
        `${name(e.a)}>${name(e.b)}`,
        {
          dash: v - Math.floor(v),
          speed: spd.getX(i * per),
          count: spd.getY(i * per),
          packets: uni.pkts.filter((p) => p.edge === i).map((p) => [p.phase, p.speed, p.rev]),
          surge: [e.heat, e.warp],
          length: uni.bodies[e.a].pos.distanceTo(uni.bodies[e.b].pos),
        },
      ];
    }),
  );
}

const finite = (a: ArrayLike<number>) => Array.prototype.every.call(a, Number.isFinite);

function valid(uni: InstanceType<typeof Universe>): void {
  const n = uni.edges.length;
  for (const e of uni.edges) {
    assert.ok(uni.bodies[e.a] && uni.bodies[e.b], 'a link joins two bodies');
    assert.ok(e.a !== e.b && Number.isFinite(e.heat) && Number.isFinite(e.warp));
  }
  const spd = uni.lineGeo.getAttribute('aSpd');
  for (const a of ['position', 'color', 'aU', 'aSpd']) {
    assert.ok(finite(uni.lineGeo.getAttribute(a).array), `${a} is finite`);
    assert.equal(uni.lineGeo.getAttribute(a).count, spd.count, a);
  }
  if (n) {
    const per = spd.count / n;
    assert.ok(Number.isInteger(per));
    for (let v = 0; v < spd.count; v++) {
      const o = v - (v % per);
      assert.ok(spd.getX(v) === spd.getX(o) && spd.getY(v) === spd.getY(o) && spd.getZ(v) === spd.getZ(o));
      assert.ok(spd.getX(v) > 0 && spd.getY(v) >= 1);
    }
  }
  assert.ok(uni.pkts.length <= uni.q.packets, 'packet pool');
  assert.equal(new Set(uni.pkts).size, uni.pkts.length, 'no packet is drawn twice');
  for (const p of uni.pkts) {
    assert.ok(Number.isInteger(p.edge) && p.edge >= 0 && p.edge < n, `packet on link ${p.edge} of ${n}`);
    assert.ok(Number.isFinite(p.phase) && Number.isFinite(p.speed) && p.speed > 0);
  }
}

function near(a: number, b: number, what: string): void {
  const d = Math.abs(a - b) % 1;
  assert.ok(Math.min(d, 1 - d) < 2e-3, `${what}: dashes at ${a}, were at ${b}`);
}

function continues(after: Map<string, Link>, before: Map<string, Link>, ids: Iterable<string> = before.keys()): void {
  for (const id of ids) {
    const a = after.get(id);
    const b = before.get(id);
    assert.ok(a && b, `no link ${id}`);
    near(a.dash, b.dash, id);
    assert.equal(a.speed, b.speed, `${id}: dash speed`);
    assert.deepEqual(a.packets, b.packets, `${id}: packets`);
    assert.deepEqual(a.surge, b.surge, `${id}: surge`);
  }
}

/** Packet count and dash speed are what a universe built from scratch would show for this traffic. */
function fitsTraffic(x: ReturnType<typeof setup>, ...ids: string[]): void {
  const fresh = new Universe(x.store, x.ctx.uni.q);
  const want = links(fresh);
  for (const id of ids) {
    assert.equal(x.link(id).packets.length, want.get(id)!.packets.length, `${id}: packets`);
    assert.equal(x.link(id).speed, want.get(id)!.speed, `${id}: speed`);
  }
  fresh.dispose();
}

/** Like lab(), with rates changed live, so that the links are no longer as any layout makes them. */
function busy() {
  const x = setup(lab());
  x.edges([NET('h1', 'h2', 3e5), E2]);
  x.metrics('h3', { rx: 4e6, tx: 1e5 });
  x.ctx.uni.refresh();
  x.step(30);
  x.surge();
  return x;
}

test('links continue over many rebuilds while their index and the render tier change', () => {
  const x = busy();
  const ids = [...x.links().keys()];
  const index = () => x.ctx.uni.edges.findIndex((e) => x.ctx.uni.bodies[e.b].id === 'h2' && e.a !== 0);
  const indices = new Set<number>([index()]);
  const sizes = new Set<number>();
  for (let round = 0; round < 10; round++) {
    const before = x.links();
    x.rig.tier = [0, 3, 1, 4, 2][round % 5];
    const extra = Array.from({ length: round % 4 }, (_, i) => NET(`a${round}`, `h1-st${i}`, 1e5));
    x.upsert(E(`a${round}`, 'service', 'h1'), E(`aa${round}`, 'client', '*'));
    if (round) x.remove(`a${round - 1}`, `aa${round - 1}`);
    x.edges([...extra, NET('h1', 'h2', 3e5), E2]);
    x.rebuild();
    continues(x.links(), before, ids);
    indices.add(index());
    sizes.add(x.ctx.uni.q.edgeSegs);
    x.step(37);
    valid(x.ctx.uni);
  }
  assert.ok(indices.size >= 4 && sizes.size === 5, 'the script moves the link and changes the tier');
});

test('rebuilds without frames in between do not wear anything off', () => {
  const x = busy();
  const before = x.links();
  for (let i = 0; i < 25; i++) {
    x.rig.tier = i % 5;
    x.rebuild();
  }
  continues(x.links(), before);
});

test('a surge from a real event goes on after a rebuild and then fades as usual', () => {
  const x = setup(lab());
  x.ctx.uni.event({ id: 1, ts: 0, source: 's', level: 'info', text: 't', actor: 'h1', target: 'h2' });
  x.step(20);
  const before = x.links();
  const [heat, warp] = before.get('h1>h2')!.surge;
  assert.ok(heat > 0 && heat < 1 && warp > 0);
  x.upsert(E('a-new', 'client', 'core'));
  x.rebuild();
  continues(x.links(), before);
  x.step(5);
  assert.ok(x.link('h1>h2').surge[0] < heat);
  assert.ok(x.link('h1>h2').surge[1] > warp);
  x.ctx.uni.event({ id: 2, ts: 0, source: 's', level: 'info', text: 't', actor: 'h2', target: 'h1' });
  assert.equal(x.link('h1>h2').surge[0], 1, 'a later event heats the carried link');
});

test('a link between bodies that got another parent continues', () => {
  const x = busy();
  const before = x.links();
  x.upsert(E('h2-st0', 'stack', 'h1'));
  x.rebuild();
  continues(x.links(), before, ['h2-st0>h3-st1', 'h1>h2']);
});

test('uplinks continue when the virtual core is replaced by a real one, by another one, and back', () => {
  const store = new Store();
  store.applyDelta({
    rev: 1,
    upsert: [E('h1', 'host', undefined, { rx: 3e6 }), E('h2', 'host'), E('dev', 'device')],
    edges: [NET('h1', 'h2')],
  });
  const x = setup(store);
  x.surge();
  assert.deepEqual([...x.links().keys()].sort(), ['*>dev', '*>h1', '*>h2', 'h1>h2']);
  let before = x.links();
  const next = () => {
    x.rebuild();
    continues(x.links(), before);
    x.step(11);
    before = x.links();
  };
  x.upsert(E('my-gateway', 'core'));
  next();
  assert.equal(x.ctx.uni.bodies[0].id, 'my-gateway');
  x.remove('my-gateway');
  x.upsert(E('another', 'core'));
  next();
  assert.equal(x.ctx.uni.bodies[0].id, 'another');
  x.remove('another');
  next();
});

test('a new link is laid out as new and leaves the others alone', () => {
  const x = busy();
  const before = x.links();
  x.upsert(E('a-svc', 'service', 'h3'));
  x.edges([NET('a-svc', 'h1', 1e7), NET('h1', 'h2', 3e5), E2]);
  x.rebuild();
  continues(x.links(), before);
  assert.deepEqual(x.link('a-svc>h1').surge, [0, 0]);
  fitsTraffic(x, 'a-svc>h1');
  x.step(10);
  valid(x.ctx.uni);
});

for (const [what, edge, was, now] of [
  ['direction flipped', NET('h2', 'h1', 3e5), 'h1>h2', 'h2>h1'],
  ['kind changed', { ...NET('h1', 'h2', 3e5), kind: 'flow' } as Edge, 'h1>h2', 'h1>h2'],
] as const)
  test(`a link whose ${what} starts as new, the others continue`, () => {
    const x = busy();
    const before = x.links();
    x.upsert(E('a-new', 'client', 'core'));
    x.edges([edge, E2]);
    x.rebuild();
    if (was !== now) assert.ok(!x.links().has(was));
    assert.deepEqual(x.link(now).surge, [0, 0]);
    fitsTraffic(x, now);
    continues(
      x.links(),
      before,
      [...before.keys()].filter((id) => id !== was),
    );
    x.step(10);
    valid(x.ctx.uni);
    // From here on it is an ordinary link.
    const then = x.links();
    x.rebuild();
    continues(x.links(), then);
  });

test('a link that was gone for one rebuild comes back as new', () => {
  const x = busy();
  x.edges([E2]);
  x.rebuild();
  assert.ok(!x.links().has('h1>h2'));
  x.edges([NET('h1', 'h2', 3e5), E2]);
  x.rebuild();
  assert.deepEqual(x.link('h1>h2').surge, [0, 0]);
  fitsTraffic(x, 'h1>h2');
});

test('the packet pool holds over rebuilds with more links than it can serve', () => {
  const x = setup(lab());
  const ids = [...x.store.entities.values()].filter((e) => e.kind === 'service').map((e) => e.id);
  const many = ids.flatMap((a) => ids.filter((b) => a < b).map((b) => NET(a, b, 1e9)));
  for (const [round, tier] of [4, 0, 2, 0].entries()) {
    x.rig.tier = tier;
    x.upsert(E(`a${round}`, 'service', 'h1'));
    x.edges([NET(`a${round}`, 'h1', 1e9), ...many]);
    x.rebuild();
    assert.ok(x.ctx.uni.pkts.length > 0);
    x.step(3);
    valid(x.ctx.uni);
  }
  x.edges([E1]);
  x.rebuild();
  fitsTraffic(x, 'h1>h2', '*>h1');
});

for (const [what, rate, rx] of [
  ['busier', 1e9, 1e9],
  ['calmer', 0, 0],
] as const)
  test(`traffic that got ${what} along with the topology shows at once, without a jump`, () => {
    const x = busy();
    const before = x.links();
    x.upsert(E('a-new', 'client', 'core'));
    x.metrics('h3', { rx, tx: 0 });
    x.edges([NET('h1', 'h2', rate), E2]);
    x.rebuild();
    for (const id of ['h1>h2', '*>h3']) {
      const a = x.link(id);
      const b = before.get(id)!;
      assert.notEqual(a.speed, b.speed);
      assert.notEqual(a.packets.length, b.packets.length);
      near(a.dash, b.dash, id);
      assert.deepEqual(a.surge, b.surge);
      const n = Math.min(a.packets.length, b.packets.length);
      assert.deepEqual(a.packets.slice(0, n), b.packets.slice(0, n), 'the packets that stay do not jump');
    }
    fitsTraffic(x, 'h1>h2', '*>h3', '*>h1');
    continues(x.links(), before, ['h2-st0>h3-st1', '*>h1']);
  });

test('refresh, added and removed edges and frames work after a rebuild', () => {
  const x = busy();
  x.upsert(E('a-new', 'service', 'h1'));
  x.rig.tier = 2;
  x.rebuild();
  const refresh = () => {
    x.ctx.uni.refresh();
    valid(x.ctx.uni);
  };
  let before = x.links();
  refresh();
  continues(x.links(), before);

  x.edges([NET('a-new', 'h2-st1', 5e6), NET('h1', 'h2', 3e5), E2]);
  refresh();
  continues(x.links(), before);
  fitsTraffic(x, 'a-new>h2-st1');
  x.step(10);

  before = x.links();
  x.edges([NET('a-new', 'h2-st1', 5e6), NET('h1', 'h2', 1e9)]);
  refresh();
  assert.ok(!x.links().has('h2-st0>h3-st1'));
  near(x.link('h1>h2').dash, before.get('h1>h2')!.dash, 'h1>h2');
  fitsTraffic(x, 'h1>h2');
  continues(x.links(), before, ['a-new>h2-st1', '*>h1', '*>h3']);
  x.step(10);

  // The lines still start and end at their bodies.
  const { uni } = x.ctx;
  const per = uni.linePos.length / uni.edges.length;
  uni.edges.forEach((e, i) => {
    const ends = [uni.linePos.slice(i * per, i * per + 3), uni.linePos.slice((i + 1) * per - 3, (i + 1) * per)];
    for (const [k, b] of [e.a, e.b].entries()) {
      const p = uni.bodies[b].pos;
      assert.ok(Math.hypot(ends[k][0] - p.x, ends[k][1] - p.y, ends[k][2] - p.z) < 1e-3);
    }
  });
  before = x.links();
  x.rebuild();
  continues(x.links(), before);
});

test('the dash count follows a link that a new layout makes much longer or shorter', () => {
  const store = new Store();
  store.applyDelta({ rev: 1, upsert: [E('core', 'core'), E('h1', 'host'), E('h2', 'host')] });
  const x = setup(store);
  x.surge();
  const more = Array.from({ length: 14 }, (_, i) => `h${i + 3}`);
  const check = (longer: boolean) => {
    const before = x.links();
    x.rebuild();
    const after = x.links();
    for (const id of ['*>h1', '*>h2']) {
      const a = after.get(id)!;
      const b = before.get(id)!;
      const ratio = a.length / b.length;
      assert.ok(longer ? ratio > 1.8 : ratio < 1 / 1.8, `the script changes the length (${ratio})`);
      const dash = a.length / a.count;
      assert.ok(dash > 1.6 / 1.35 && dash < 1.6 * 1.35, `${id}: a dash is ${dash} long`);
      near(a.dash, b.dash, id);
      assert.deepEqual([a.packets, a.surge], [b.packets, b.surge]);
    }
  };
  x.upsert(...more.map((id) => E(id, 'host')));
  check(true);
  x.step(10);
  x.remove(...more);
  check(false);
});

test('a layout that grows step by step does not leave the dashes stretched', () => {
  const store = new Store();
  store.applyDelta({ rev: 1, upsert: [E('core', 'core'), E('h1', 'host'), E('h2', 'host')] });
  const x = setup(store);
  const first = x.link('*>h1').length;
  for (let i = 3; i < 20; i++) {
    x.upsert(E(`h${i}`, 'host'));
    x.rebuild();
    x.step();
    const l = x.link('*>h1');
    assert.ok(l.length / l.count > 1.6 / 1.5 && l.length / l.count < 1.6 * 1.5, `${l.length} long, ${l.count} dashes`);
  }
  assert.ok(x.link('*>h1').length > 1.8 * first);
});

test('removed bodies and an empty lab do not throw, and the lab can come back', () => {
  const x = busy();
  const before = x.links();
  x.remove('h2', 'h2-st0', 'dev1'); // the edges that name them are still reported
  x.rebuild();
  assert.ok(![...x.links().keys()].some((id) => /h2(-st0)?(>|$)|dev1/.test(id)));
  continues(x.links(), before, ['*>h1', '*>h3', '*>dev2']);
  x.step(5);
  x.remove(...x.store.entities.keys());
  for (let i = 0; i < 2; i++) {
    x.rebuild();
    assert.equal(x.ctx.uni.edges.length, 0);
    assert.equal(x.ctx.uni.pkts.length, 0);
    x.ctx.uni.refresh();
    x.step(5);
  }
  x.upsert(...lab().entities.values());
  x.rebuild();
  x.step(5);
  valid(x.ctx.uni);
  assert.deepEqual([...x.links().keys()].sort(), [...before.keys()].sort());
  fitsTraffic(x, 'h1>h2', '*>h1');
});
