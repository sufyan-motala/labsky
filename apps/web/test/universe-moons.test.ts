/// <reference types="node" />
// Moons of one parent share its shells whatever their kind, so two of different kinds must not get the same place.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Entity } from '@labsky/model';
import { Universe } from '../src/scene/universe.ts';
import { Store } from '../src/state.ts';
import { QUALITY } from './universe-golden.ts';

const E = (id: string, kind: Entity['kind'], parent?: string): Entity => ({
  id,
  kind,
  label: id,
  status: 'ok',
  source: 't',
  parent,
});

/** The smallest distance between two moons of `parent`, once they are in orbit. */
function closest(parent: Entity[], moons: Entity[]): number {
  const store = new Store();
  store.applyDelta({ rev: 1, upsert: [E('core', 'core'), E('host', 'host'), ...parent, ...moons] });
  const uni = new Universe(store, QUALITY);
  uni.update(1, 1 / 60, 1);
  const at = moons.map((m) => uni.bodies[uni.byId.get(m.id)!].pos);
  let min = Infinity;
  for (let i = 0; i < at.length; i++) for (let j = 0; j < i; j++) min = Math.min(min, at[i].distanceTo(at[j]));
  return min;
}

for (const [name, parent] of [
  ['a stack', E('p', 'stack', 'host')],
  ['a service', E('p', 'service', 'core')],
] as const)
  for (const n of [1, 3, 5, 9])
    test(`${n} services and ${n} probes around ${name} keep apart`, () => {
      const kinds = (kind: Entity['kind']) => Array.from({ length: n }, (_, i) => E(`${kind}${i}`, kind, 'p'));
      const alone = closest(
        [parent],
        [...kinds('service'), ...Array.from({ length: n }, (_, i) => E(`t${i}`, 'service', 'p'))],
      );
      const mixed = closest([parent], [...kinds('service'), ...kinds('probe')]);
      assert.ok(mixed > alone * 0.6, `closest pair ${mixed.toFixed(3)}, ${alone.toFixed(3)} when all are services`);
    });

// Moons of one shell share a plane and are spaced only by their angle: any difference in speed closes the gap.
for (const [name, metrics] of [
  ['idle', () => ({})],
  ['unevenly busy', (i: number) => ({ cpu: (i % 5) / 4 })],
] as const)
  test(`${name} moons keep their spacing on each shell for an hour`, () => {
    const moons = Array.from({ length: 13 }, (_, i) => ({ ...E(`m${i}`, 'service', 'p'), metrics: metrics(i) }));
    const store = new Store();
    store.applyDelta({ rev: 1, upsert: [E('core', 'core'), E('host', 'host'), E('p', 'stack', 'host'), ...moons] });
    const uni = new Universe(store, QUALITY);
    const bodies = moons.map((m) => uni.bodies[uni.byId.get(m.id)!]);
    // The first shell holds five moons, the second eight.
    const shells = [bodies.slice(0, 0), bodies.slice(0, 0)];
    const inner = Math.min(...bodies.map((b) => b.r));
    for (const b of bodies) shells[b.r - inner < 0.25 ? 0 : 1].push(b);
    assert.deepEqual(
      shells.map((s) => s.length),
      [5, 8],
    );
    const spacing = () => shells.flatMap((s) => s.map((b) => b.theta - s[0].theta));
    const before = spacing();
    for (let t = 1; t <= 3600; t++) uni.update(t, 1, 1);
    for (const [i, gap] of spacing().entries())
      assert.ok(Math.abs(gap - before[i]) < 1e-6, `moon ${i} drifted ${(gap - before[i]).toFixed(3)} rad`);
  });
