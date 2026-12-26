import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vector3 } from 'three';
import {
  KNOWN,
  OWN_GROUP,
  bez,
  ctrl,
  discRadiusPx,
  easeInOut,
  group,
  logSize,
  ndcToX,
  ndcToY,
  overviewDist,
  screenRadius,
} from '../src/scene/math.ts';
import { GOLDEN, MAX_TRAILS, NOVA_S, DEPLOY_S, TAU } from '../src/scene/palette.ts';

const close = (a: number, b: number, eps = 1e-12) => assert.ok(Math.abs(a - b) <= eps, `${a} !~ ${b}`);

test('palette: shared constants keep their values', () => {
  assert.equal(TAU, Math.PI * 2);
  close(GOLDEN, 2.399963229728653);
  assert.equal(NOVA_S, 3.6);
  assert.equal(DEPLOY_S, 2.4);
  assert.equal(MAX_TRAILS, 32);
});

test('easeInOut: endpoints, midpoint and symmetry', () => {
  assert.equal(easeInOut(0), 0);
  assert.equal(easeInOut(1), 1);
  assert.equal(easeInOut(0.5), 0.5);
  assert.equal(easeInOut(0.25), 0.125);
  assert.equal(easeInOut(0.75), 0.875);
  for (let u = 0; u <= 1; u += 0.05) close(easeInOut(u) + easeInOut(1 - u), 1);
});

test('bez: endpoints and midpoint', () => {
  const a = new Vector3(0, 0, 0);
  const c = new Vector3(2, 4, 6);
  const b = new Vector3(4, 0, 8);
  const out = new Vector3();
  bez(a, c, b, 0, out);
  assert.deepEqual(out.toArray(), [0, 0, 0]);
  bez(a, c, b, 1, out);
  assert.deepEqual(out.toArray(), [4, 0, 8]);
  bez(a, c, b, 0.5, out);
  assert.deepEqual(out.toArray(), [2, 2, 5]); // 0.25a + 0.5c + 0.25b
});

test('ctrl: chord midpoint lifted by 16% of the chord length', () => {
  const out = new Vector3();
  ctrl(new Vector3(0, 0, 0), new Vector3(10, 0, 0), out);
  close(out.x, 5);
  close(out.y, 1.6);
  close(out.z, 0);
  ctrl(new Vector3(1, 2, 3), new Vector3(1, 2, 3), out);
  assert.deepEqual(out.toArray(), [1, 2, 3]);
});

test('logSize: absent is 0, base at unit, +step per doubling, clamped to max doublings', () => {
  assert.equal(logSize(undefined, 1024, 0.5, 0.1, 6), 0);
  assert.equal(logSize(0, 1024, 0.5, 0.1, 6), 0);
  assert.equal(logSize(-5, 1024, 0.5, 0.1, 6), 0);
  assert.equal(logSize(1024, 1024, 0.5, 0.1, 6), 0.5);
  assert.equal(logSize(1, 1024, 0.5, 0.1, 6), 0.5); // below unit clamps to base
  assert.equal(logSize(2048, 1024, 0.5, 0.25, 6), 0.75);
  assert.equal(logSize(1024 * 2 ** 6, 1024, 0.5, 0.25, 6), 2);
  assert.equal(logSize(1024 * 2 ** 40, 1024, 0.5, 0.25, 6), 2); // clamped at max
  let prev = -1;
  for (let e = 0; e < 30; e++) {
    const v = logSize(2 ** e, 1024, 0.32, 0.075, 8);
    assert.ok(v >= prev);
    prev = v;
  }
});

test('group: own-group kinds rank among themselves, everything else shares "o"', () => {
  for (const parent of ['core', 'host', 'device']) {
    for (const k of OWN_GROUP) assert.equal(group(k, parent), k);
    for (const k of KNOWN) if (!OWN_GROUP.has(k)) assert.equal(group(k, parent), 'o');
    assert.equal(group('mystery', parent), 'o');
  }
  assert.deepEqual([...OWN_GROUP].sort(), ['agent', 'client', 'device', 'disk', 'probe']);
  assert.deepEqual([...KNOWN].sort(), [
    'agent',
    'client',
    'core',
    'device',
    'disk',
    'host',
    'probe',
    'service',
    'stack',
  ]);
  for (const k of OWN_GROUP) assert.ok(KNOWN.has(k));
});

test('group: moons of a stack or a service rank together, its agents and clients apart', () => {
  for (const parent of ['stack', 'service', 'mystery']) {
    for (const k of ['service', 'probe', 'disk', 'device', 'mystery']) assert.equal(group(k, parent), 'o');
    for (const k of ['agent', 'client']) assert.equal(group(k, parent), k);
  }
});

const TAN = Math.tan((46 * Math.PI) / 360);

test('overviewDist: width- or height-limited, aspect floored at 0.5', () => {
  // landscape, elev 0: height term E*0.3/TAN is small; width term E/(TAN*a) dominates
  close(overviewDist(40, 0, 2, TAN), (40 / (TAN * 2)) * 1.04);
  // very tall viewport: aspect floors at 0.5
  close(overviewDist(40, Math.PI / 2, 0.1, TAN), Math.max(40 / (TAN * 0.5), (40 * 1.3) / TAN) * 1.04);
  assert.equal(overviewDist(40, 0.6, 0.1, TAN), overviewDist(40, 0.6, 0.5, TAN));
  assert.ok(overviewDist(80, 0.6, 1.5, TAN) > overviewDist(40, 0.6, 1.5, TAN));
});

test('ndcToX / ndcToY: corners and centre, y flipped', () => {
  assert.equal(ndcToX(-1, 960), 0);
  assert.equal(ndcToX(0, 960), 480);
  assert.equal(ndcToX(1, 960), 960);
  assert.equal(ndcToY(1, 1080), 0);
  assert.equal(ndcToY(0, 1080), 540);
  assert.equal(ndcToY(-1, 1080), 1080);
});

test('screenRadius: scales with size and uScale, falls with pixel ratio and distance, distance floored at 1', () => {
  assert.equal(screenRadius(2, 100, 1, 50), 4);
  assert.equal(screenRadius(2, 100, 2, 50), 2);
  assert.equal(screenRadius(2, 100, 1, 100), 2);
  assert.equal(screenRadius(2, 100, 1, 0.01), 200);
  assert.equal(screenRadius(2, 100, 1, 1), 200);
});

test('discRadiusPx: radius*H / (2 tan dist), distance floored at 1', () => {
  close(discRadiusPx(10, 1080, TAN, 100), (10 * 1080) / (2 * TAN * 100));
  assert.equal(discRadiusPx(10, 1080, TAN, 0), discRadiusPx(10, 1080, TAN, 1));
  assert.equal(discRadiusPx(10, 1080, 0.5, 10), 1080);
});
