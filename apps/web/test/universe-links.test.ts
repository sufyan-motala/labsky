/// <reference types="node" />
// Links follow the live traffic: a refresh updates packet counts and dash speed in place, and lays the link buffers
// out again only when the set of linked pairs changed. Neither may make a dash or a packet that stays jump.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BufferAttribute } from 'three';
import type { Edge } from '@labsky/model';
import { U } from '../src/scene/materials.ts';
import { MAX_EDGES } from '../src/scene/universe/tuning.ts';
import { Universe } from '../src/scene/universe.ts';
import { lab, QUALITY } from './universe-golden.ts';

const Q = { ...QUALITY, packets: 900 };
const VERTS = Q.edgeSegs * 2;

function setup(q = Q) {
  U.uTime.value = 0;
  const store = lab();
  const uni = new Universe(store, q);
  const attr = (n: string) => uni.lineGeo.getAttribute(n) as BufferAttribute;
  /** Index of the link between two ids, or -1. */
  const link = (a: string, b: string) => {
    const x = uni.byId.get(a)!;
    const y = uni.byId.get(b)!;
    return uni.edges.findIndex((e) => (e.a === x && e.b === y) || (e.a === y && e.b === x));
  };
  return {
    store,
    uni,
    attr,
    link,
    packets: (a: string, b: string) => uni.pkts.filter((p) => p.edge === link(a, b)).length,
    speed: (a: string, b: string) => attr('aSpd').getX(link(a, b) * VERTS),
    /** Where the dash pattern stands at the start of a link, in dashes (0..1), as the shader computes it. */
    dash: (a: string, b: string) => {
      const s = attr('aSpd');
      const i = link(a, b) * VERTS;
      const v = s.getZ(i) - U.uTime.value * s.getX(i);
      return v - Math.floor(v);
    },
    edges(edges: Edge[]) {
      store.applyDelta({ rev: store.rev + 1, edges });
      uni.refresh();
    },
    metrics(id: string, metrics: Record<string, number>) {
      store.applyDelta({ rev: store.rev + 1, patch: [{ id, metrics }] });
      uni.refresh();
    },
  };
}
const E1 = (rate: number): Edge => ({ id: 'e1', from: 'h1', to: 'h2', kind: 'net', rate });
const E2: Edge = { id: 'e2', from: 'h2-st0', to: 'h3-st1', kind: 'flow' };
const E3: Edge = { id: 'e3', from: 'h1-st1', to: 'h2-st1', kind: 'net', rate: 5e6 };
/** Two points on the dash circle are the same place. */
const near = (a: number, b: number) => Math.abs(((a - b + 1.5) % 1) - 0.5) < 1e-3;

test('an edge that gets busier or calmer changes its packets and dash speed', () => {
  const x = setup();
  assert.equal(x.packets('h1', 'h2'), 12);
  const before = x.speed('h1', 'h2');
  x.edges([E1(1e8), E2]);
  assert.equal(x.packets('h1', 'h2'), 16);
  assert.ok(x.speed('h1', 'h2') > before);
  x.edges([E1(0), E2]);
  assert.equal(x.packets('h1', 'h2'), 3);
  assert.ok(Math.abs(x.speed('h1', 'h2') - 0.4) < 1e-5); // rounded to whole cycles per clock wrap
});

test("a host's uplink follows the host's own traffic", () => {
  const x = setup();
  assert.equal(x.packets('core', 'h1'), 3);
  x.metrics('h1', { rx: 1e6, tx: 0 });
  assert.equal(x.packets('core', 'h1'), 12);
  assert.ok(x.speed('core', 'h1') > 1.5);
});

test('a negative net reading counts as no traffic, and the link picks up again afterwards', () => {
  const x = setup();
  x.metrics('h1', { rx: -5000, tx: 0 });
  assert.equal(x.packets('core', 'h1'), 3);
  assert.ok(Math.abs(x.speed('core', 'h1') - 0.4) < 1e-5);
  assert.ok(Number.isFinite(x.dash('core', 'h1')));
  x.metrics('h1', { rx: 1e6, tx: 0 });
  assert.equal(x.packets('core', 'h1'), 12);
  assert.ok(Number.isFinite(x.dash('core', 'h1')));
});

test('a negative net reading does not stop the body that reports it from orbiting', () => {
  const x = setup();
  const body = () => x.uni.bodies[x.uni.byId.get('h1-st0')!];
  x.metrics('h1-st0', { rx: -5000, tx: 0 });
  x.uni.update(1, 1 / 60, 1);
  x.metrics('h1-st0', { rx: 1e6, tx: 0 });
  const theta = body().theta;
  x.uni.update(1.02, 1 / 60, 1);
  assert.ok(body().theta > theta);
  assert.ok(Number.isFinite(body().pos.x));
});

test('added and removed edges appear and disappear without a topology change', () => {
  const x = setup();
  const n = x.uni.edges.length;
  x.edges([E1(1e6), E2, E3]);
  assert.equal(x.uni.edges.length, n + 1);
  assert.ok(x.packets('h1-st1', 'h2-st1') > 3);
  assert.equal(x.attr('position').count, (n + 1) * VERTS);
  assert.equal(x.attr('position').array, x.uni.linePos);
  x.uni.update(1, 1 / 60, 1);
  const o = x.link('h1-st1', 'h2-st1') * VERTS * 3;
  assert.ok(Math.abs(x.uni.linePos[o] - x.uni.bodies[x.uni.byId.get('h1-st1')!].pos.x) < 1e-4);
  x.edges([E1(1e6)]);
  assert.equal(x.uni.edges.length, n - 1);
  assert.equal(x.link('h2-st0', 'h3-st1'), -1);
  assert.ok(x.uni.pkts.every((p) => p.edge < x.uni.edges.length));
  x.uni.update(1.02, 1 / 60, 1);
});

test('the same pairs keep their buffers: rates change in place, and nothing is uploaded when nothing changed', () => {
  const x = setup();
  const pos = x.attr('position');
  const spd = x.attr('aSpd');
  const v0 = spd.version;
  const pkts = x.uni.pkts;
  x.uni.refresh();
  x.edges([E2, E1(1e6)]); // only the order differs
  assert.equal(spd.version, v0);
  assert.equal(x.uni.pkts, pkts);
  x.edges([E2, E1(3e7)]);
  assert.equal(x.attr('position'), pos);
  assert.equal(x.attr('aSpd'), spd);
  assert.equal(spd.version, v0 + 1);
});

test('a speed change keeps the dashes where they are, also after hours', () => {
  const x = setup();
  for (const [t, rate] of [
    [12.34, 2e7],
    [5000.5, 3e3],
    [36000.25, 9e6],
  ]) {
    U.uTime.value = t;
    const before = x.dash('h1', 'h2');
    const speed = x.speed('h1', 'h2');
    x.edges([E1(rate), E2]);
    assert.notEqual(x.speed('h1', 'h2'), speed);
    assert.ok(near(x.dash('h1', 'h2'), before), `t=${t}`);
  }
  U.uTime.value = 0;
});

test('links that stay keep their packets, dashes and heat when another one comes or goes', () => {
  const x = setup();
  U.uTime.value = 77.7;
  x.edges([E1(2e7), E2]);
  const rec = x.uni.edges[x.link('h1', 'h2')];
  rec.heat = 0.5;
  rec.warp = 2;
  const own = x.uni.pkts.filter((p) => p.edge === x.link('h1', 'h2')).map((p) => [p.phase, p.speed, p.rev]);
  const dash = x.dash('h1', 'h2');
  const count = x.attr('aSpd').getY(x.link('h1', 'h2') * VERTS);
  x.edges([E3, E1(2e7), E2]); // now at another index
  const i = x.link('h1', 'h2');
  assert.equal(i, 1);
  assert.deepEqual([x.uni.edges[i].heat, x.uni.edges[i].warp], [0.5, 2]);
  assert.deepEqual(
    x.uni.pkts.filter((p) => p.edge === i).map((p) => [p.phase, p.speed, p.rev]),
    own,
  );
  assert.ok(near(x.dash('h1', 'h2'), dash));
  assert.equal(x.attr('aSpd').getY(i * VERTS), count);
  U.uTime.value = 0;
});

test('a rate hovering at a packet boundary does not make a packet blink', () => {
  const x = setup();
  // 3 + 3 log10(1 + r/1000) = 9.5 near r = 145.8 kB/s
  x.edges([E1(144e3), E2]);
  const n = x.packets('h1', 'h2');
  for (const r of [148e3, 143e3, 149e3, 142e3]) {
    x.edges([E1(r), E2]);
    assert.equal(x.packets('h1', 'h2'), n);
  }
});

test('links and packets stay within their pools', () => {
  const x = setup({ ...QUALITY, packets: 140 });
  const ids = [...x.store.entities.values()].filter((e) => e.kind === 'service' || e.kind === 'stack');
  const edges: Edge[] = [];
  for (const a of ids)
    for (const b of ids) edges.push({ id: `${a.id}>${b.id}`, from: a.id, to: b.id, kind: 'net', rate: 1e9 });
  x.edges(edges);
  assert.equal(x.uni.edges.length, MAX_EDGES);
  assert.equal(x.uni.pkts.length, 140);
  x.uni.update(1, 1 / 60, 1);
});
