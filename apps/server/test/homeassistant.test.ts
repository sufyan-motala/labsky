import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { COOLDOWN_MS, HaTracker, MAX_ALLOWED, bodyId, cleanStates, mapHa, parseAllowlist, type HaState } from '../src/adapters/homeassistant-map.ts';

const fixture = cleanStates(JSON.parse(readFileSync(new URL('./fixtures/homeassistant/states.json', import.meta.url), 'utf8')));
const quiet = { entities: '', showNames: false };
const clone = (): HaState[] => structuredClone(fixture);
const set = (s: HaState[], id: string, state: string, attrs: Record<string, unknown> = {}) => {
  const e = s.find((x) => x.entity_id === id) as HaState;
  e.state = state;
  Object.assign(e.attributes ?? {}, attrs);
};

test('ha: empty allowlist still gives a useful summary', () => {
  const es = mapHa(fixture, quiet);
  assert.equal(es.length, 1);
  const e = es[0];
  assert.equal(e.id, 'homeassistant:app');
  assert.equal(e.weak, true);
  assert.deepEqual(e.keys, ['app:homeassistant', 'svc:homeassistant']);
  assert.deepEqual(e.metrics, { entities: 13, unavailable: 1, peopleHome: 1, peopleTotal: 2, lightsOn: 1, openContacts: 1, power: 621, automations: 1 });
  assert.equal(e.status, 'ok');
});

test('ha: works with almost nothing', () => {
  const e = mapHa([], quiet)[0];
  assert.deepEqual(e.metrics, { entities: 0, unavailable: 0 });
  assert.equal(mapHa(cleanStates({ nope: 1 }), quiet).length, 1);
});

test('ha: many unavailable -> warn with detail', () => {
  const s = Array.from({ length: 10 }, (_, i): HaState => ({ entity_id: `sensor.x${i}`, state: i < 3 ? '1' : 'unavailable' }));
  const e = mapHa(s, quiet)[0];
  assert.equal(e.status, 'warn');
  assert.equal(e.detail, '7 of 10 entities unavailable');
  // 4 of 100 is fine, 5 of 30 (16%) is fine
  const few = Array.from({ length: 30 }, (_, i): HaState => ({ entity_id: `sensor.x${i}`, state: i < 5 ? 'unavailable' : '1' }));
  assert.equal(mapHa(few, quiet)[0].status, 'ok');
});

test('ha: allowlist ids and globs become bodies; names hidden by default', () => {
  const es = mapHa(fixture, { entities: 'light.*, binary_sensor.s1,sensor.t1,nonsense', showNames: false });
  const bodies = es.slice(1);
  assert.equal(bodies.length, 5);
  for (const b of bodies) {
    assert.equal(b.parent, 'key:app:homeassistant');
    assert.match(b.id, /^homeassistant:e\/[0-9a-f]{10}$/);
  }
  const text = JSON.stringify(es);
  assert.ok(!/Lamp|Front Door|Alex/.test(text));
  assert.ok(!text.includes('light.l1'));
  const door = bodies.find((b) => b.label === 'door sensor');
  assert.equal(door?.detail, 'off');
  assert.ok(bodies.some((b) => b.label === 'light 3' && b.status === 'down'));
  const temp = bodies.find((b) => b.metrics?.temp);
  assert.equal(temp?.metrics?.value, 21.4);
  assert.equal(temp?.detail, '21.4 °C');
  assert.equal(bodies.find((b) => b.label === 'light 1')?.metrics, undefined);
});

test('ha: showNames uses friendly_name', () => {
  const es = mapHa(fixture, { entities: 'light.l1', showNames: true });
  assert.equal(es[1].label, 'Lamp');
});

test('ha: allowlist capped at 30 and ids are stable', () => {
  const s = Array.from({ length: 80 }, (_, i): HaState => ({ entity_id: `light.n${i}`, state: 'on' }));
  const a = mapHa(s, { entities: 'light.*', showNames: false });
  assert.equal(a.length, 1 + MAX_ALLOWED);
  assert.equal(new Set(a.map((e) => e.id)).size, a.length);
  assert.equal(bodyId('light.n1'), bodyId('light.n1'));
  assert.deepEqual(parseAllowlist(' Light.* ,x'), { ids: new Set(), domains: new Set(['light']) });
});

test('ha tracker: first poll silent, then transitions', () => {
  const t = new HaTracker();
  assert.deepEqual(t.update(fixture, quiet, 0), []);
  assert.deepEqual(t.update(fixture, quiet, 10_000), []);
  const s = clone();
  set(s, 'person.p2', 'home');
  set(s, 'binary_sensor.s1', 'on');
  set(s, 'automation.a1', 'on', { last_triggered: '2026-01-01T11:00:00+00:00' });
  const ev = t.update(s, quiet, 20_000);
  assert.deepEqual(ev.map((e) => e.text).sort(), ['an automation triggered', 'door opened', 'someone arrived home']);
  assert.ok(ev.every((e) => e.source === 'homeassistant' && e.target === 'key:app:homeassistant'));
  assert.ok(!JSON.stringify(ev).includes('Sam'));
});

test('ha tracker: names only with showNames; leaving home', () => {
  const t = new HaTracker();
  const o = { entities: '', showNames: true };
  t.update(fixture, o, 0);
  const s = clone();
  set(s, 'person.p1', 'not_home');
  assert.equal(t.update(s, o, 1000)[0].text, 'Alex left home');
});

test('ha tracker: cooldown per entity, no events via unavailable flaps', () => {
  const t = new HaTracker();
  t.update(fixture, quiet, 0);
  const a = clone();
  set(a, 'binary_sensor.s1', 'on');
  assert.equal(t.update(a, quiet, 1000).length, 1);
  const b = clone();
  set(b, 'binary_sensor.s1', 'off');
  assert.equal(t.update(b, quiet, 5000).length, 0, 'inside cooldown');
  const c = clone();
  set(c, 'binary_sensor.s1', 'on');
  assert.equal(t.update(c, quiet, 5000 + COOLDOWN_MS).length, 1);
  const d = clone();
  set(d, 'binary_sensor.s1', 'unavailable');
  assert.equal(t.update(d, quiet, 500_000).length, 0);
  set(d, 'binary_sensor.s1', 'on');
  assert.equal(t.update(d, quiet, 600_000).length, 0, 'unavailable -> on is not an opening');
});

test('ha tracker: noisy domains ignored; new entities and bulk outages are digests', () => {
  const t = new HaTracker();
  t.update(fixture, quiet, 0);
  const s = clone();
  set(s, 'sun.sun', 'below_horizon');
  assert.deepEqual(t.update(s, quiet, 1000), []);
  s.push({ entity_id: 'sensor.new1', state: '1' }, { entity_id: 'sensor.new2', state: '2' });
  assert.deepEqual(t.update(s, quiet, 2000).map((e) => e.text), ['2 new entities appeared']);
  for (const id of ['light.l1', 'light.l2', 'person.p1']) set(s, id, 'unavailable');
  const ev = t.update(s, quiet, 3000);
  assert.deepEqual(ev.map((e) => [e.level, e.text]), [['warn', '3 entities went unavailable']]);
});
