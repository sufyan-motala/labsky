import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Color } from 'three';
import { HEAT_S, activityTarget, heatBody, stepActivity, stepActivityFrame } from '../src/scene/universe/activity.ts';
import type { UniverseState } from '../src/scene/universe/types.ts';

const edge = (a: number, b: number) => ({ a, b, rate: 0, color: new Color(), heat: 0, warp: 0 });
function rig(): UniverseState {
  return {
    activity: 0,
    pulse: 0,
    agents: [3],
    bodies: [{ think: 0 }, { think: 0 }, { think: 0 }, { think: 0 }],
    edges: [edge(0, 1), edge(1, 2), edge(0, 3)],
  } as unknown as UniverseState;
}

test('activity rises fast and falls slowly', () => {
  const up = stepActivity(0, 1, 0.1);
  const down = 1 - stepActivity(1, 0, 0.1);
  assert.ok(up > 0.4 && down < 0.15 && up > down);
  assert.equal(activityTarget(0.3, 0.8), 0.8);
});

test('an event heats its links and the host uplink, never the whole core', () => {
  const u = rig();
  heatBody(u, 2, 1); // body 2 lives in host 1
  assert.deepEqual(
    u.edges.map((e) => e.heat),
    [1, 1, 0],
  );
  const v = rig();
  heatBody(v, 0, -1);
  assert.ok(v.edges.every((e) => e.heat === 0));
});

test('heat decays to zero and warps packets only while hot; idle state is untouched', () => {
  const u = rig();
  stepActivityFrame(u, 1); // idle frame: nothing moves
  assert.equal(u.activity, 0);
  assert.ok(u.edges.every((e) => e.heat === 0 && e.warp === 0));
  heatBody(u, 2, 1);
  u.pulse = 1;
  for (let i = 0; i < 100; i++) stepActivityFrame(u, HEAT_S / 50);
  assert.ok(u.edges.every((e) => e.heat === 0));
  assert.ok(u.edges[0].warp > 0 && u.edges[2].warp === 0);
  const w = u.edges[0].warp;
  stepActivityFrame(u, 1);
  assert.equal(u.edges[0].warp, w);
  assert.ok(u.activity < 0.01 + 0, 'settles back to calm');
});
