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
