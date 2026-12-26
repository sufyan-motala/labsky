import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  type UnraidArrayData,
  type UnraidExtras,
  mapUnraid,
  parityHistoryEvents,
  shareGroups,
  unraidEvents,
} from '../src/adapters/unraid.ts';

const load = (): UnraidArrayData =>
  JSON.parse(readFileSync(new URL('./fixtures/unraid-array.json', import.meta.url), 'utf8'));
const ex = (o: UnraidExtras = {}): UnraidExtras => ({
  vars: { shareMoverActive: false },
  shares: [],
  notifications: { overview: { unread: { info: 0, warning: 0, alert: 0, total: 0 } }, list: [] },
  ...o,
});

test('unraid: notifications become lines once; the first poll is a silent baseline; ALERT is critical', () => {
  const d = load();
  const old = { id: 'n0', title: 'Old', subject: 'already there', importance: 'INFO' };
  const a = unraidEvents(undefined, d, ex({ notifications: { list: [old] } }));
  assert.deepEqual(a.events, []);
  const alert = {
    id: 'n1',
    title: 'Alert [TOWER]',
    subject: 'Disk 2 in error state',
    importance: 'ALERT',
    timestamp: '2026-12-14T19:00:00Z',
  };
  const warn = { id: 'n2', title: 'Warning', subject: 'Array is 91% full', importance: 'WARNING' };
  const b = unraidEvents(a.state, d, ex({ notifications: { list: [alert, warn, old] } }));
  assert.deepEqual(
    b.events.map((e) => [e.level, e.text]),
    [
      ['crit', 'Alert [TOWER]: Disk 2 in error state'],
      ['warn', 'Warning: Array is 91% full'],
    ],
  );
  assert.ok(b.events[0].target?.startsWith('unraid:host/'));
  assert.equal(b.events[0].ts, Date.parse('2026-12-14T19:00:00Z'));
  assert.deepEqual(
    unraidEvents(b.state, d, ex({ notifications: { list: [alert, warn, old] } })).events,
    [],
    'nothing repeats',
  );
  // the extras query failing keeps what was already shown
  assert.deepEqual(unraidEvents(b.state, d, undefined).events, []);
  assert.equal(unraidEvents(b.state, d, undefined).state.notifications?.size, 3);
});

test('unraid: the mover prints start and finish with a duration, and draws a cache-to-array flow while it runs', () => {
  const d = load();
  const idle = unraidEvents(undefined, d, ex(), 0);
  const on = unraidEvents(idle.state, d, ex({ vars: { shareMoverActive: true } }), 60_000);
  assert.deepEqual(
    on.events.map((e) => e.text),
    ['mover started: cache to array'],
  );
  const still = unraidEvents(on.state, d, ex({ vars: { shareMoverActive: true } }), 120_000);
  assert.deepEqual(still.events, []);
  const off = unraidEvents(still.state, d, ex(), 60_000 + 12 * 60_000);
  assert.deepEqual(
    off.events.map((e) => e.text),
    ['mover finished (12m)'],
  );
  // no answer from the extras: the mover state is not guessed
  assert.equal(unraidEvents(on.state, d, undefined).state.moverActive, true);

  const idleMap = mapUnraid(d, [], ex());
  assert.equal(idleMap.edges, undefined);
  assert.equal(idleMap.entities[0].metrics?.moverActive, 0);
  const busy = mapUnraid(d, [], ex({ vars: { shareMoverActive: true } }));
  assert.ok(busy.edges && busy.edges.length > 0);
  for (const e of busy.edges!) {
    assert.equal(e.kind, 'flow');
    assert.ok(busy.entities.some((x) => x.id === e.from) && busy.entities.some((x) => x.id === e.to));
  }
  assert.match(busy.entities[0].detail ?? '', /mover running/);
});

test('unraid: shares on one pool fold into one group; fill warns at 90, is critical at 95, clears with slack', () => {
  const g = shareGroups([
    { name: 'appdata', used: 90, free: 10 },
    { name: 'system', used: 90, free: 10 },
    { name: 'data', used: 10, free: 90 },
    { name: 'broken' },
  ]);
  assert.deepEqual(
    g.map((x) => [x.names.join(','), Math.round(x.pct * 100)]),
    [
      ['appdata,system', 90],
      ['data', 10],
    ],
  );

  const d = load();
  const at = (used: number) =>
    ex({
      shares: [
        { name: 'appdata', used, free: 100 - used },
        { name: 'system', used, free: 100 - used },
      ],
    });
  let s = unraidEvents(undefined, d, at(50)).state;
  const lines = (used: number) => {
    const r = unraidEvents(s, d, at(used));
    s = r.state;
    return r.events.map((e) => [e.level, e.text]);
  };
  assert.deepEqual(lines(89), []);
  assert.deepEqual(lines(91), [['warn', 'appdata, system shares 91% full']]);
  assert.deepEqual(lines(90), [], 'still flagged, no repeat');
  assert.deepEqual(lines(96), [['crit', 'appdata, system shares 96% full']]);
  assert.deepEqual(lines(94), [], 'inside the slack below 95: stays critical');
  assert.deepEqual(lines(80), [['info', 'appdata, system shares back under 90% full']]);
});

test('unraid: array stopped or in a bad state is critical (a supernova); starting and stopping only warn', () => {
  const d = load();
  const run = (to: string) => {
    const a = unraidEvents(undefined, d);
    const d2 = { ...d, array: { ...d.array!, state: to } };
    return unraidEvents(a.state, d2).events.map((e) => [e.level, e.text]);
  };
  assert.deepEqual(run('STOPPED'), [['crit', 'array stopped']]);
  assert.deepEqual(run('STOPPING'), [['warn', 'array stopping']]);
  assert.deepEqual(run('INVALID_EXPANSION'), [['crit', 'array invalid expansion']]);
});

test('events over the per-poll cap: the least severe lines are dropped, the alert stays', () => {
  const disks = (temp: number) => ({
    array: { state: 'STARTED', disks: [1, 2, 3, 4, 5, 6].map((n) => ({ name: `disk${n}`, status: 'DISK_OK', temp })) },
  });
  const note = (id: string) => ({ id, title: 'Array', subject: 'needs attention', importance: 'ALERT' });
  const first = unraidEvents(undefined, disks(30), { notifications: { list: [] } });
  const { events } = unraidEvents(first.state, disks(70), { notifications: { list: [note('n1')] } });
  assert.equal(events.length, 5);
  assert.deepEqual(
    events.map((e) => e.level),
    ['warn', 'warn', 'warn', 'warn', 'crit'],
  );
});

test('unraid: reading a notification does not print the older one that moves up into the list', () => {
  const d = load();
  const note = (n: number) => ({
    id: `n${n}`,
    title: `note ${n}`,
    importance: 'ALERT',
    timestamp: new Date(Date.UTC(2026, 11, 14, 12, n)).toISOString(),
  });
  // Unraid lists the newest 10 unread ones, newest first.
  const listed = (...unread: number[]) =>
    ex({
      notifications: {
        list: unread
          .toSorted((a, b) => b - a)
          .slice(0, 10)
          .map(note),
      },
    });
  const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
  let s = unraidEvents(undefined, d, listed(...upTo(25))).state;
  const lines = (x: UnraidExtras | undefined) => {
    const r = unraidEvents(s, d, x);
    s = r.state;
    return r.events.map((e) => e.text);
  };
  assert.deepEqual(lines(listed(...upTo(24))), [], 'the newest one read');
  assert.deepEqual(lines(undefined), [], 'no answer in between');
  assert.deepEqual(lines(listed(...upTo(12), 26)), ['note 26'], 'most read, one new');
  assert.deepEqual(lines(listed(...upTo(3))), [], 'all listed ones read at once');
  assert.deepEqual(lines(listed(...upTo(3), 27)), ['note 27'], 'a new one in a short list');
});

test('unraid: a full notification list still prints new ones, dated or not', () => {
  const d = load();
  const at = (id: string, minute: number) => ({
    id,
    title: id,
    timestamp: new Date(Date.UTC(2026, 11, 14, 12, minute)).toISOString(),
  });
  const ten = Array.from({ length: 10 }, (_, i) => at(`old${i}`, 30 - i));
  const a = unraidEvents(undefined, d, ex({ notifications: { list: ten } }));
  const list = [{ id: 'undated', title: 'undated' }, at('new', 31), ...ten.slice(0, 8)];
  const texts = unraidEvents(a.state, d, ex({ notifications: { list } })).events.map((e) => e.text);
  assert.deepEqual(texts, ['undated', 'new']);
});

test('unraid: a parity duration never reads "60m"', () => {
  const text = (duration: number) =>
    parityHistoryEvents([{ date: '2026-12-14T12:00:00Z', duration, status: 'COMPLETED', errors: 0 }], 'x')[0].text;
  assert.equal(text(7190), 'parity check finished (2h 0m, 0 errors)');
  assert.equal(text(3590), 'parity check finished (1h 0m, 0 errors)');
  assert.equal(text(5400), 'parity check finished (1h 30m, 0 errors)');
  assert.equal(text(20), 'parity check finished (1m, 0 errors)');
});
