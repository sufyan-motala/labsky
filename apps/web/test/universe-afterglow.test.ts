import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  EMBER_GAIN,
  EMBER_HALF_LIFE_S,
  EMBER_HOST_GAIN,
  EMBER_MIN,
  addHeat,
  decayFactor,
  halfLifeFromSearch,
  parseEmbers,
  serializeEmbers,
  stepEmbers,
  touchBody,
} from '../src/scene/universe/afterglow.ts';
import type { UniverseState } from '../src/scene/universe/types.ts';

function rig(hl = EMBER_HALF_LIFE_S): UniverseState {
  const b = (kind: string) => ({ id: kind + Math.random(), kind, ember: 0 });
  return {
    emberHl: hl,
    emberDirty: false,
    emberIdle: 0,
    bodies: [b('core'), b('host'), b('service'), b('agent')],
  } as unknown as UniverseState;
}

test('half-life halves, zero half-life turns the effect off', () => {
  assert.ok(Math.abs(decayFactor(EMBER_HALF_LIFE_S, EMBER_HALF_LIFE_S) - 0.5) < 1e-12);
  assert.equal(decayFactor(0, 100), 1);
  assert.equal(decayFactor(10, 0), 0);
});

test('heat saturates below 1 and accumulates', () => {
  let h = 0;
  for (let i = 0; i < 40; i++) h = addHeat(h, EMBER_GAIN);
  assert.ok(h > 0.99 && h <= 1);
  assert.equal(addHeat(0, 0.3), 0.3);
});

test('touch warms the body and its host, never the core or an agent', () => {
  const u = rig();
  touchBody(u, 2, 1);
  assert.equal(u.bodies[2].ember, EMBER_GAIN);
  assert.equal(u.bodies[1].ember, EMBER_HOST_GAIN);
  assert.ok(u.emberDirty);
  touchBody(u, 0, -1);
  touchBody(u, 3, 1);
  assert.equal(u.bodies[0].ember, 0);
  assert.equal(u.bodies[3].ember, 0);
});

test('NEUTRAL RULE: with zero heat a step changes nothing and never marks dirty', () => {
  const u = rig();
  for (let i = 0; i < 100; i++) stepEmbers(u, 1 / 30);
  assert.deepEqual(
    u.bodies.map((b) => b.ember),
    [0, 0, 0, 0],
  );
  assert.equal(u.emberDirty, false);
  const off = rig(0);
  touchBody(off, 2, 1);
  assert.equal(off.bodies[2].ember, 0); // disabled: touches are ignored
});

test('embers decay by half per half-life (frame-stepped) and switch off', () => {
  const u = rig(100);
  u.bodies[2].ember = 0.8;
  for (let i = 0; i < 1000; i++) stepEmbers(u, 0.1); // 100 s
  assert.ok(Math.abs(u.bodies[2].ember - 0.4) < 1e-6);
  for (let i = 0; i < 20000; i++) stepEmbers(u, 0.1);
  assert.equal(u.bodies[2].ember, 0);
});

test('persistence round-trip decays by wall-clock time and survives garbage', () => {
  const raw = serializeEmbers({ a: 0.8, b: 0.001, c: 0.4 }, 1_000_000);
  const back = parseEmbers(raw, 1_000_000 + 7200 * 1000, 7200);
  assert.deepEqual(Object.keys(back).sort(), ['a', 'c']);
  assert.ok(Math.abs(back.a - 0.4) < 1e-3);
  assert.deepEqual(parseEmbers(raw, 1_000_000 + 7200 * 1000 * 40, 7200), {});
  for (const bad of [null, '', '{', '{"at":"x"}', '{"at":1,"h":5}', '{"at":1,"h":{"a":"z","b":-1}}'])
    assert.deepEqual(parseEmbers(bad, 5, 7200), {});
  assert.ok(EMBER_MIN > 0);
});

test('?afterglow=<hours> overrides the half-life; 0 disables; junk keeps the default', () => {
  assert.equal(halfLifeFromSearch(''), EMBER_HALF_LIFE_S);
  assert.equal(halfLifeFromSearch('?q=3&afterglow=0.5'), 1800);
  assert.equal(halfLifeFromSearch('?afterglow=0'), 0);
  assert.equal(halfLifeFromSearch('?afterglow=abc'), EMBER_HALF_LIFE_S);
});
