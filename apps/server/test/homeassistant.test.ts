import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  COOLDOWN_MS,
  HaTracker,
  MAX_ALLOWED,
  bodyId,
  cleanStates,
  mapHa,
  parseAllowlist,
  type HaState,
} from '../src/adapters/homeassistant-map.ts';

const fixture = cleanStates(
  JSON.parse(readFileSync(new URL('./fixtures/homeassistant/states.json', import.meta.url), 'utf8')),
);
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
  assert.deepEqual(e.metrics, {
    entities: 13,
    unavailable: 1,
    peopleHome: 1,
    peopleTotal: 2,
    lightsOn: 1,
    openContacts: 1,
    power: 621,
    automations: 1,
  });
  assert.equal(e.status, 'ok');
});

test('ha: works with almost nothing', () => {
  const e = mapHa([], quiet)[0];
  assert.deepEqual(e.metrics, { entities: 0, unavailable: 0 });
});

test('ha: many unavailable -> warn with detail', () => {
  const s = Array.from(
    { length: 10 },
    (_, i): HaState => ({ entity_id: `sensor.x${i}`, state: i < 3 ? '1' : 'unavailable' }),
  );
  const e = mapHa(s, quiet)[0];
  assert.equal(e.status, 'warn');
  assert.equal(e.detail, '7 of 10 entities unavailable');
  // 4 of 100 is fine, 5 of 30 (16%) is fine
  const few = Array.from(
    { length: 30 },
    (_, i): HaState => ({ entity_id: `sensor.x${i}`, state: i < 5 ? 'unavailable' : '1' }),
  );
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
  assert.deepEqual(
    t.update(d, quiet, 500_000).map((e) => e.text),
    ['a binary sensor went unavailable'],
  );
  set(d, 'binary_sensor.s1', 'on');
  const back = t.update(d, quiet, 600_000).map((e) => e.text);
  assert.ok(!back.some((x) => /opened/.test(x)), 'unavailable -> on is not an opening');
  assert.deepEqual(back, ['a binary sensor is back (on)']);
});

test('ha tracker: all entities speak;  new entities and bulk outages are digests', () => {
  const t = new HaTracker();
  t.update(fixture, quiet, 0);
  const s = clone();
  set(s, 'sun.sun', 'below_horizon');
  assert.deepEqual(
    t.update(s, quiet, 1000).map((e) => e.text),
    ['a sun: above_horizon → below_horizon'],
    'every entity is activity',
  );
  s.push({ entity_id: 'sensor.new1', state: '1' }, { entity_id: 'sensor.new2', state: '2' });
  assert.deepEqual(
    t.update(s, quiet, 2000).map((e) => e.text),
    ['2 new entities appeared'],
  );
  for (const id of ['light.l1', 'light.l2', 'person.p1']) set(s, id, 'unavailable');
  const ev = t.update(s, quiet, 3000);
  assert.deepEqual(
    ev.map((e) => [e.level, e.text]),
    [['warn', '3 entities went unavailable']],
  );
});

test('ha tracker: any entity change is a line; names only when shown', () => {
  const named = { entities: '', showNames: true };
  const t = new HaTracker();
  t.update(fixture, named, 0);
  const a = clone();
  set(a, 'light.l2', 'on', { friendly_name: 'Kitchen' });
  const first = t.update(a, named, 1000).map((e) => e.text);
  assert.ok(
    first.some((x) => x === 'Kitchen turned on' || x === 'Kitchen: off → on'),
    first.join('|'),
  );
  const quietT = new HaTracker();
  quietT.update(fixture, quiet, 0);
  const b = clone();
  set(b, 'light.l2', 'on');
  assert.deepEqual(
    quietT.update(b, quiet, 1000).map((e) => e.text),
    ['a light turned on'],
  );
  // a flick on, then off 2 s later, shows both (no cooldown on discrete states)
  const c = clone();
  set(c, 'light.l2', 'off');
  assert.deepEqual(
    quietT.update(c, quiet, 3000).map((e) => e.text),
    ['a light turned off'],
  );
});

test('ha tracker: numeric sensors need a real move and cool down; bursts are capped', () => {
  const t = new HaTracker();
  const base: HaState[] = [{ entity_id: 'sensor.temp', state: '20', attributes: { unit_of_measurement: '°C' } }];
  t.update(base, quiet, 0);
  const nudge = [{ ...base[0], state: '20.4' }];
  assert.deepEqual(t.update(nudge, quiet, 1000), [], 'under 10%/0.5 is noise');
  const move = [{ ...base[0], state: '24' }];
  assert.deepEqual(
    t.update(move, quiet, 2000).map((e) => e.text),
    ['a sensor: 20.4 → 24 °C'],
  );
  const again = [{ ...base[0], state: '30' }];
  assert.deepEqual(t.update(again, quiet, 3000), [], 'inside the 5 min numeric cooldown');
  const many: HaState[] = Array.from({ length: 12 }, (_, i) => ({ entity_id: `switch.s${i}`, state: 'off' }));
  const t2 = new HaTracker();
  t2.update(many, quiet, 0);
  const out = t2
    .update(
      many.map((e) => ({ ...e, state: 'on' })),
      quiet,
      1000,
    )
    .map((e) => e.text);
  assert.equal(out.length, 9);
  assert.equal(out[8], '4 more changes in the house');
});

test('ha: non-finite power states never reach metrics', () => {
  const pw = (id: string, state: string, unit = 'W'): HaState => ({
    entity_id: id,
    state,
    attributes: { device_class: 'power', unit_of_measurement: unit },
  });
  const s = [
    pw('sensor.a', 'NaN'),
    pw('sensor.b', 'Infinity'),
    pw('sensor.c', '-Infinity'),
    pw('sensor.d', '1e999'),
    pw('sensor.e', 'unknown'),
    pw('sensor.f', ''),
    pw('sensor.g', '5'),
  ];
  const es = mapHa(s, { entities: 'sensor.*', showNames: false });
  assert.equal(es[0].metrics?.power, 5);
  for (const e of es) for (const v of Object.values(e.metrics ?? {})) assert.ok(Number.isFinite(v), e.id);
  // only junk -> no power metric at all
  const junk = mapHa([pw('sensor.a', 'NaN'), pw('sensor.b', 'Infinity')], quiet)[0];
  assert.equal(junk.metrics?.power, undefined);
  // finite sensors that overflow when summed (kW -> W) must not produce Infinity
  const big = mapHa([pw('sensor.a', '1e308', 'kW'), pw('sensor.b', '1e308', 'kW')], quiet)[0];
  assert.ok(Object.values(big.metrics ?? {}).every(Number.isFinite));
});

test('ha: zone names never leak with showNames off', () => {
  const s: HaState[] = [
    { entity_id: 'person.p1', state: 'Hometown Office', attributes: { friendly_name: 'Pat' } },
    { entity_id: 'device_tracker.d1', state: 'home', attributes: { friendly_name: 'Pat Phone' } },
    { entity_id: 'zone.z1', state: '1', attributes: { friendly_name: 'Hometown Office' } },
  ];
  const es = mapHa(s, { entities: 'person.*,device_tracker.*,zone.*', showNames: false });
  const t = new HaTracker();
  const o = { entities: '', showNames: false };
  t.update(s, o, 0);
  const next = structuredClone(s);
  next[1].state = 'Hometown School';
  next[0].state = 'home';
  const ev = t.update(next, o, 1000);
  const text = JSON.stringify([es, ev, mapHa(next, { entities: 'device_tracker.*', showNames: false })]);
  assert.ok(!/Hometown|Pat/.test(text), text);
  assert.ok(es.some((e) => e.label === 'zone 1'));
  assert.equal(es.find((e) => e.label === 'person 1')?.detail, 'away');
  assert.deepEqual(ev.map((e) => e.text).sort(), ['a device tracker: home → away', 'someone arrived home']);
  // with names on, the real state is shown
  assert.equal(mapHa(s, { entities: 'person.*', showNames: true })[1].detail, 'Hometown Office');
  // zone -> zone and not_home -> zone both read away -> away once redacted: no event
  const third = structuredClone(next);
  third[1].state = 'Hometown Gym';
  assert.deepEqual(t.update(third, o, 100_000), []);
  const notHome = structuredClone(third);
  notHome[1].state = 'not_home';
  assert.deepEqual(t.update(notHome, o, 200_000), []);
  const nh = mapHa(notHome, { entities: 'device_tracker.*', showNames: false });
  assert.equal(nh.find((e) => e.label === 'device tracker 1')?.detail, 'away');
  notHome[1].state = 'Hometown Office';
  assert.deepEqual(t.update(notHome, o, 300_000), []);
});

test('ha: text sensor states (addresses, places) never leak with showNames off', () => {
  const s: HaState[] = [
    { entity_id: 'sensor.loc1', state: '1 Example Street, Exampleton', attributes: { friendly_name: 'Pat Location' } },
    {
      entity_id: 'sensor.temp1',
      state: '21.5',
      attributes: { device_class: 'temperature', unit_of_measurement: '°C' },
    },
    { entity_id: 'sensor.mode1', state: 'charging', attributes: { device_class: 'enum' } },
    { entity_id: 'sensor.loc2', state: 'Example Plaza', attributes: { unit_of_measurement: 'x' } },
  ];
  const off = { entities: 'sensor.*', showNames: false };
  const es = mapHa(s, off);
  const t = new HaTracker();
  t.update(s, off, 0);
  const next = structuredClone(s);
  next[0].state = '2 Sample Road, Exampleton';
  next[1].state = '30';
  next[3].state = 'Sample Mall';
  const ev = t.update(next, off, 1000);
  const text = JSON.stringify([es, ev, mapHa(next, off)]);
  assert.ok(!/Example|Sample|Pat/.test(text), text);
  const detail = (label: string) => es.find((e) => e.label === label)?.detail;
  assert.equal(detail('sensor 1'), 'text'); // n counts per domain in id order
  assert.equal(detail('temperature sensor 4'), '21.5 °C');
  assert.equal(detail('enum sensor 3'), 'charging');
  assert.equal(es.find((e) => e.label === 'sensor 2')?.detail, 'text'); // no unit on a hidden state
  // hidden-to-hidden changes say nothing; the numeric move still speaks
  assert.deepEqual(
    ev.map((e) => e.text),
    ['a sensor: 21.5 → 30 °C'],
  );
  // opt-in: showNames reveals the real states
  const on = mapHa(s, { entities: 'sensor.*', showNames: true });
  assert.ok(on.some((e) => e.detail === '1 Example Street, Exampleton'));
});

test('ha: select options (user-defined names) are hidden with showNames off', () => {
  const s: HaState[] = [{ entity_id: 'input_select.room', state: 'Sample Room', attributes: {} }];
  const off = { entities: 'input_select.*', showNames: false };
  const t = new HaTracker();
  t.update(s, off, 0);
  const text = JSON.stringify([mapHa(s, off), t.update([{ ...s[0], state: 'Other Place' }], off, 1000)]);
  assert.ok(!/Sample|Other/.test(text), text);
  assert.equal(mapHa(s, off)[1].detail, 'text');
});

test('ha: numeric-looking text (zip, coordinates, phone) is hidden with showNames off; real measurements stay', () => {
  const s: HaState[] = [
    { entity_id: 'sensor.zip', state: '90210', attributes: {} },
    { entity_id: 'sensor.lat', state: '37.7749', attributes: { unit_of_measurement: '°' } },
    { entity_id: 'sensor.home_longitude', state: '-122.4194', attributes: { state_class: 'measurement' } },
    { entity_id: 'sensor.temp', state: '21.5', attributes: { device_class: 'temperature', unit_of_measurement: '°C' } },
    { entity_id: 'sensor.count', state: '7', attributes: { state_class: 'total' } },
  ];
  const off = { entities: 'sensor.*', showNames: false };
  const es = mapHa(s, off);
  const text = JSON.stringify(es);
  assert.ok(!/90210|37\.7749|122\.4194/.test(text), text);
  const bodies = es.slice(1);
  assert.equal(bodies.filter((e) => e.detail === 'text').length, 3);
  assert.ok(
    bodies.every((e) => e.detail !== 'text' || e.metrics === undefined),
    'no metric for a hidden number',
  );
  assert.equal(bodies.find((e) => e.detail === '21.5 °C')?.metrics?.temp, 21.5);
  assert.equal(bodies.find((e) => e.detail === '7')?.metrics?.value, 7);

  // changes to hidden numbers never reach the terminal
  const t = new HaTracker();
  t.update(s, off, 0);
  const next = structuredClone(s);
  next[0].state = '10001';
  next[1].state = '40.7128';
  const ev = t.update(next, off, 1000);
  assert.ok(!/10001|40\.7128/.test(JSON.stringify(ev)));

  // opt-in shows them
  const on = mapHa(s, { entities: 'sensor.*', showNames: true });
  assert.ok(on.some((e) => e.detail === '90210'));
});

test('ha: location-ish ids hide numbers whatever the separator; classed measurements with such words in the id stay', () => {
  const unit = { unit_of_measurement: '°' };
  const s: HaState[] = [
    { entity_id: 'sensor.home_lat', state: '37.7749', attributes: unit },
    { entity_id: 'sensor.gps_lon', state: '-122.4194', attributes: unit },
    { entity_id: 'sensor.phone_lng', state: '-122.4194', attributes: unit },
    {
      entity_id: 'sensor.pixel_phone_battery_level',
      state: '81',
      attributes: { device_class: 'battery', unit_of_measurement: '%' },
    },
    { entity_id: 'sensor.zipato_hub_signal', state: '55', attributes: { unit_of_measurement: '%' } },
  ];
  const off = { entities: 'sensor.*', showNames: false };
  const es = mapHa(s, off);
  assert.ok(!/37\.7749|122\.4194/.test(JSON.stringify(es)));
  assert.equal(es.filter((e) => e.detail === 'text').length, 3);
  assert.equal(es.find((e) => e.detail === '81 %')?.metrics?.value, 81);
  assert.equal(es.find((e) => e.detail === '55 %')?.metrics?.value, 55);
  // showNames on: coordinates are the user's choice
  assert.ok(mapHa(s, { entities: 'sensor.*', showNames: true }).some((e) => e.metrics?.value === 37.7749));
});

const automation = (n: string, state: string, last?: string): HaState => ({
  entity_id: `automation.${n}`,
  state,
  // unavailable ones (restart, reload) are listed without last_triggered; a never-run one has it as null
  attributes: state === 'unavailable' ? { restored: true } : { last_triggered: last ?? null },
});
const RUN_1 = '2026-01-01T03:00:00+00:00';
const RUN_2 = '2026-01-02T03:00:00+00:00';

test('automations coming back from unavailable are one digest line, not runs, and hide nothing', () => {
  const t = new HaTracker();
  const at = (state: string, light: string, last?: string): HaState[] => [
    ...Array.from({ length: 10 }, (_, i) => automation(`a${i}`, state, last)),
    { entity_id: 'light.x', state: light },
  ];
  const texts = (s: HaState[], now: number) => t.update(s, quiet, now).map((e) => e.text);
  t.update(at('on', 'off', RUN_1), quiet, 0);
  texts(at('unavailable', 'off'), 100_000);
  texts(at('unavailable', 'off'), 200_000);
  assert.deepEqual(texts(at('on', 'on', RUN_1), 300_000), ['a light turned on', '10 automations are back']);
  // a real run afterwards still shows
  assert.deepEqual(texts(at('on', 'on', RUN_2), 400_000), Array(10).fill('an automation triggered'));
});

test('an automation that ran between the outage and the next poll is reported as triggered', () => {
  for (const before of [RUN_1, undefined]) {
    const t = new HaTracker();
    const texts = (s: HaState, now: number) => t.update([s], quiet, now).map((e) => e.text);
    texts(automation('a', 'on', before), 0);
    texts(automation('a', 'unavailable'), 100_000);
    texts(automation('a', 'unavailable'), 200_000);
    assert.deepEqual(texts(automation('a', 'on', RUN_2), 300_000), ['an automation triggered']);
  }
});

test('a last_triggered that is older, or was never known before the outage, is not a run', () => {
  const t = new HaTracker();
  const texts = (s: HaState, now: number) => t.update([s], quiet, now).map((e) => e.text);
  texts(automation('a', 'unavailable'), 0);
  assert.deepEqual(texts(automation('a', 'on', RUN_2), 100_000), ['1 automation is back']);
  texts(automation('a', 'unavailable'), 200_000);
  assert.deepEqual(texts(automation('a', 'on', RUN_1), 300_000), ['1 automation is back']);
});

test('automations returning in different polls each get their line: every return is said, none is lost to a cooldown', () => {
  const t = new HaTracker();
  const texts = (up: number, now: number) =>
    t
      .update(
        Array.from({ length: 6 }, (_, i) => automation(`a${i}`, i < up ? 'on' : 'unavailable')),
        quiet,
        now,
      )
      .map((e) => e.text);
  texts(6, 0);
  texts(0, 100_000);
  assert.deepEqual(texts(1, 110_000), ['1 automation is back']);
  assert.deepEqual(texts(6, 120_000), ['5 automations are back']);
  assert.deepEqual(texts(6, 130_000), []);
});
