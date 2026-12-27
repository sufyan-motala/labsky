// While Home Assistant starts, /api/states answers 200 with few or no entities and fills up over the next polls.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FORGET_MS, type HaState, HaTracker } from '../src/adapters/homeassistant-map.ts';

const opts = { entities: '', showNames: false };
const house = (door = 'off'): HaState[] => [
  { entity_id: 'binary_sensor.front', state: door, attributes: { device_class: 'door' } },
  { entity_id: 'light.hall', state: 'on' },
  { entity_id: 'automation.night', state: 'on', attributes: { last_triggered: '2026-12-27T01:00:00+00:00' } },
];
const T0 = 1_800_000_000_000;
const MIN = 60_000;

test('entities missing while Home Assistant starts are not "new" when they return', () => {
  const t = new HaTracker();
  t.update(house(), opts, T0);
  assert.deepEqual(t.update([], opts, T0 + MIN), []);
  assert.deepEqual(t.update(house().slice(0, 1), opts, T0 + 2 * MIN), []);
  assert.deepEqual(t.update(house(), opts, T0 + 3 * MIN), []);
});

test('a change made during the restart is told, and a really new entity still is', () => {
  const t = new HaTracker();
  t.update(house(), opts, T0);
  t.update([], opts, T0 + MIN);
  const lines = t.update([...house('on'), { entity_id: 'light.new', state: 'on' }], opts, T0 + 2 * MIN);
  assert.deepEqual(
    lines.map((e) => e.text),
    ['door opened', '1 new entity appeared'],
  );
});

test('an entity gone for longer than a restart is forgotten', () => {
  const t = new HaTracker();
  t.update(house(), opts, T0);
  t.update(house().slice(1), opts, T0 + MIN);
  t.update(house().slice(1), opts, T0 + MIN + FORGET_MS);
  const lines = t.update(house(), opts, T0 + 2 * MIN + FORGET_MS);
  assert.deepEqual(
    lines.map((e) => e.text),
    ['1 new entity appeared'],
  );
});
