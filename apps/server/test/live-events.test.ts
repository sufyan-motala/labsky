// Seeding from history (real timestamps) and the new state-transition signals.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Entity } from '@labsky/model';
import { Store } from '../src/store.ts';
import { HourlyGate, digestText, newestOf, toMs } from '../src/adapters/digest.ts';
import { bazarrEvents, bazarrTs, historyCounts, historyEvents, seerrEvents } from '../src/adapters/arr-map.ts';
import { completedLastHour, historyEvents as sabHistory } from '../src/adapters/sabnzbd.ts';
import { historySeed } from '../src/adapters/tautulli.ts';
import { type UnraidArrayData, parityHistoryEvents, unraidEvents } from '../src/adapters/unraid.ts';
import { newSignalState, signals } from '../src/adapters/prometheus-signals.ts';
import { seedFromEventLines } from '../src/adapters/docker-map.ts';

const iso = (agoMin: number) => new Date(Date.now() - agoMin * 60000).toISOString();

// ---- store ------------------------------------------------------------------------------------------------------
test('store: events keep real timestamps, sit in time order, and anything older than 24h is dropped', () => {
  const s = new Store('lab');
  const now = Date.now();
  s.addEvent({ source: 't', text: 'live' });
  s.addEvent({ source: 't', text: 'seeded 2h ago', ts: now - 2 * 3600e3 });
  s.addEvent({ source: 't', text: 'seeded 5h ago', ts: now - 5 * 3600e3 });
  s.addEvent({ source: 't', text: 'two days ago', ts: now - 48 * 3600e3 });
  s.addEvent({ source: 't', text: 'future', ts: now + 3600e3 });
  const d = s.flush()!;
  const texts = s.snapshot().events.map((e) => e.text);
  assert.deepEqual(texts.slice(0, 3), ['seeded 5h ago', 'seeded 2h ago', 'live']);
  assert.ok(!texts.includes('two days ago'));
  const fut = s.snapshot().events.find((e) => e.text === 'future')!;
  assert.ok(fut.ts <= Date.now(), 'never in the future');
  assert.deepEqual(
    d.events!.map((e) => e.ts),
    [...d.events!.map((e) => e.ts)].sort((a, b) => a - b),
    'deltas are time-ordered too',
  );
  assert.ok(!d.events!.some((e) => e.text === 'two days ago'), 'dropped events are never sent');
});

test('store: a late-arriving seed is not shown twice to a client that connects before the flush', () => {
  const s = new Store('lab');
  s.addEvent({ source: 't', text: 'a' });
  s.flush();
  s.addEvent({ source: 't', text: 'seed', ts: Date.now() - 3600e3 });
  assert.deepEqual(
    s.snapshot().events.map((e) => e.text),
    ['a'],
  );
  assert.deepEqual(
    s.flush()!.events!.map((e) => e.text),
    ['seed'],
  );
  assert.deepEqual(
    s.snapshot().events.map((e) => e.text),
    ['seed', 'a'],
  );
});

// ---- digest helpers -----------------------------------------------------------------------------------------------
test('digest: newestOf returns the newest N oldest-first; text only for non-zero counts; gate fires hourly', () => {
  assert.deepEqual(
    newestOf([{ ts: 5 }, { ts: 9 }, { ts: 1 }, { ts: 7 }, {}], 3).map((x) => x.ts),
    [5, 7, 9],
  );
  assert.equal(
    digestText('sonarr', [
      [0, 'imported'],
      [0, 'grabbed'],
    ]),
    null,
  );
  assert.equal(
    digestText('sonarr', [
      [1, 'imported'],
      [0, 'x'],
      [2, 'grabbed'],
    ]),
    'sonarr: 1 imported, 2 grabbed in the last hour',
  );
  const g = new HourlyGate(1000);
  assert.equal(g.due(1000 + 59 * 60e3), false);
  assert.equal(g.due(1000 + 61 * 60e3), true);
  assert.equal(g.due(1000 + 62 * 60e3), false);
  assert.equal(g.due(1000 + 122 * 60e3), true);
  assert.equal(toMs('nonsense'), undefined);
  assert.equal(toMs(10, 's'), 10000);
});

// ---- *arr / seerr / bazarr -------------------------------------------------------------------------------------------
test('arr: radarr first poll seeds at most 3 narrated rows with real dates, then only newer ids', () => {
  const rows = [5, 4, 3, 2, 1].map((id) => ({
    id,
    eventType: id === 3 ? 'movieFileDeleted' : 'grabbed',
    date: iso(id * 10),
  }));
  const seed = historyEvents('radarr', undefined, rows, false);
  assert.equal(seed.length, 3);
  assert.deepEqual(
    seed.map((e) => e.ts),
    [...seed.map((e) => e.ts!)].sort((a, b) => a - b),
  );
  assert.ok(Math.abs(seed.at(-1)!.ts! - (Date.now() - 10 * 60000)) < 5000, 'newest seed carries its real time');
  assert.deepEqual(historyEvents('radarr', 5, rows, false), [], 'since = max id: the seed never repeats');
});

test('arr: seeded lines keep titles off the wall by default', () => {
  const rows = [{ id: 1, eventType: 'grabbed', date: iso(5), movie: { title: 'Secret Film' } }];
  assert.equal(historyEvents('radarr', undefined, rows, false)[0].text, 'movie grabbed');
  assert.equal(historyEvents('radarr', undefined, rows, true)[0].text, 'movie grabbed: Secret Film');
});

test('arr: history digest counts the last hour only', () => {
  const rows = [
    { id: 4, eventType: 'grabbed', date: iso(5) },
    { id: 3, eventType: 'downloadFolderImported', date: iso(20) },
    { id: 2, eventType: 'grabbed', date: iso(40) },
    { id: 1, eventType: 'grabbed', date: iso(300) },
  ];
  assert.deepEqual(historyCounts(rows, Date.now()), { grabbed: 2, imported: 1 });
  assert.deepEqual(historyCounts([rows[3]], Date.now()), { grabbed: 0, imported: 0 });
});

test('arr: bazarr seeds with local-time stamps, once; seerr seeds with createdAt, never names people', () => {
  const r = { action: 1, subs_id: 'a', parsed_timestamp: '12/13/26 15:39:15' };
  assert.equal(bazarrTs(r), new Date(2026, 11, 13, 15, 39, 15).getTime());
  assert.equal(bazarrTs({ parsed_timestamp: 'garbage' }), undefined);
  const first = bazarrEvents(undefined, [r, { ...r, subs_id: 'b', parsed_timestamp: '12/13/26 16:00:00' }], false);
  assert.equal(first.events.length, 2);
  assert.deepEqual(bazarrEvents(first.seen, [r], false).events, []);
  const reqs = [{ id: 9, type: 'movie', createdAt: iso(30), requestedBy: { displayName: 'Alex' } }];
  const seed = seerrEvents(undefined, reqs, false);
  assert.equal(seed[0].text, 'new media request');
  assert.ok(Math.abs(seed[0].ts! - (Date.now() - 30 * 60000)) < 5000);
  assert.deepEqual(seerrEvents(9, reqs, false), []);
});

// ---- sabnzbd / tautulli ------------------------------------------------------------------------------------------------
test('sabnzbd: seed is capped at 3, and the digest counts completions in the last hour', () => {
  const now = Math.floor(Date.now() / 1000);
  const slots = [1, 2, 3, 4, 5].map((i) => ({
    nzo_id: `n${i}`,
    status: 'Completed',
    bytes: 1e9,
    completed: now - i * 1200,
  }));
  const r = sabHistory(undefined, slots, false);
  assert.equal(r.events.length, 3);
  assert.equal(r.events[0].ts, (now - 3 * 1200) * 1000);
  assert.equal(completedLastHour(slots), 2);
  assert.equal(completedLastHour([]), 0);
  assert.deepEqual(sabHistory(r.seen, slots, false).events, []);
});

test('tautulli: seeds finished streams with stop times; titles only when allowed; no usernames in the row type', () => {
  const rows = [
    { stopped: 1000, full_title: 'A' },
    { stopped: 3000, full_title: 'B' },
    { stopped: 2000, full_title: 'C' },
    { stopped: 4000, full_title: 'D' },
  ];
  const seed = historySeed(rows, false);
  assert.deepEqual(
    seed.map((e) => [e.text, e.ts]),
    [
      ['stream ended', 2000000],
      ['stream ended', 3000000],
      ['stream ended', 4000000],
    ],
  );
  assert.equal(historySeed(rows, true).at(-1)!.text, 'stream ended: D');
});

// ---- unraid ----------------------------------------------------------------------------------------------------------
const unraid = (
  over: { state?: string; running?: boolean; status?: string; temp?: number; dstatus?: string } = {},
): UnraidArrayData => ({
  server: { name: 'Tower' },
  array: {
    state: over.state ?? 'STARTED',
    parityCheckStatus: {
      status: over.status ?? (over.running ? 'RUNNING' : 'COMPLETED'),
      running: over.running ?? false,
      errors: 0,
    },
    disks: [{ name: 'disk1', status: over.dstatus ?? 'DISK_OK', temp: over.temp ?? 35, rotational: true }],
  },
});

test('unraid: baseline is silent; array, parity and disk transitions each speak once', () => {
  const a = unraidEvents(undefined, unraid());
  assert.deepEqual(a.events, []);
  const same = unraidEvents(a.state, unraid());
  assert.deepEqual(same.events, []);
  const stopped = unraidEvents(same.state, unraid({ state: 'STOPPED' }));
  assert.deepEqual(
    stopped.events.map((e) => e.text),
    ['array stopped'],
  );
  const started = unraidEvents(stopped.state, unraid());
  assert.deepEqual(
    started.events.map((e) => e.text),
    ['array started'],
  );
  const p1 = unraidEvents(started.state, unraid({ running: true }));
  assert.deepEqual(
    p1.events.map((e) => e.text),
    ['parity check started'],
  );
  assert.deepEqual(unraidEvents(p1.state, unraid({ running: true })).events, [], 'running is not re-announced');
  const p2 = unraidEvents(p1.state, unraid());
  assert.deepEqual(
    p2.events.map((e) => e.text),
    ['parity check finished (0 errors)'],
  );
});

test('unraid: disk temperature has hysteresis; a status change is reported', () => {
  let st = unraidEvents(undefined, unraid({ temp: 45 })).state;
  const hot = unraidEvents(st, unraid({ temp: 51 }));
  assert.deepEqual(
    hot.events.map((e) => [e.level, e.text]),
    [['warn', 'disk disk1 running hot (51°C)']],
  );
  st = hot.state;
  assert.deepEqual(unraidEvents(st, unraid({ temp: 49 })).events, [], '49 is inside the band: still hot, no line');
  const cool = unraidEvents(st, unraid({ temp: 46 }));
  assert.deepEqual(
    cool.events.map((e) => e.text),
    ['disk disk1 cooled down (46°C)'],
  );
  const bad = unraidEvents(cool.state, unraid({ temp: 46, dstatus: 'DISK_DSBL' }));
  assert.deepEqual(
    bad.events.map((e) => [e.level, e.text]),
    [['crit', 'disk disk1 disabled']],
  );
  assert.deepEqual(
    unraidEvents(bad.state, unraid({ temp: 46 })).events.map((e) => e.text),
    ['disk disk1 is healthy again'],
  );
});

test('unraid: parity history seeds the newest runs stamped when they ended', () => {
  const rows = [
    { date: '2026-12-13T05:00:00.000Z', duration: 28000, status: 'COMPLETED', errors: 0 },
    { date: '2026-12-13T09:00:00.000Z', duration: 384, status: 'CANCELLED', errors: 0 },
    { date: '2026-11-01T09:00:00.000Z', duration: 100, status: 'COMPLETED', errors: 2 },
    { date: '2026-10-01T09:00:00.000Z', duration: 100, status: 'FAILED', errors: 0 },
  ];
  const ev = parityHistoryEvents(rows, 'unraid:host/tower');
  assert.equal(ev.length, 3);
  assert.deepEqual(
    ev.map((e) => e.text),
    [
      'parity check finished (100m, 2 errors)'.replace('100m', '2m'),
      'parity check cancelled',
      'parity check finished (7h 47m, 0 errors)',
    ],
  );
  assert.equal(ev[1].ts, Date.parse('2026-12-13T09:00:00.000Z') + 384000);
});

// ---- prometheus signals ------------------------------------------------------------------------------------------------
const host = (m: Record<string, number>, over: Partial<Entity> = {}): Entity => ({
  id: 'prom:host/box',
  kind: 'host',
  label: 'box',
  status: 'ok',
  source: 'prometheus',
  metrics: m,
  ...over,
});
const core = (m: Record<string, number>): Entity => ({
  id: 'prom:core',
  kind: 'core',
  label: 'gw',
  status: 'ok',
  source: 'prometheus',
  metrics: m,
});
const MIN = 60000;

test('signals: GPU busy/idle with hysteresis and a cooldown', () => {
  const st = newSignalState();
  let t = 1e12;
  assert.deepEqual(signals(st, [host({ gpu: 0.05 })], t), [], 'baseline');
  assert.deepEqual(signals(st, [host({ gpu: 0.25 })], (t += MIN)), [], 'below the busy line');
  assert.deepEqual(
    signals(st, [host({ gpu: 0.62 })], (t += MIN)).map((e) => e.text),
    ['box GPU busy (62%)'],
  );
  assert.deepEqual(signals(st, [host({ gpu: 0.2 })], (t += MIN)), [], '20% is inside the band: still busy');
  assert.deepEqual(
    signals(st, [host({ gpu: 0.1 })], (t += 5 * MIN)).map((e) => e.text),
    ['box GPU idle again'],
  );
  // flapping straight back up inside the cooldown is held back, then said once the cooldown has passed
  assert.deepEqual(signals(st, [host({ gpu: 0.9 })], t + 10000), []);
  assert.deepEqual(
    signals(st, [host({ gpu: 0.9 })], t + 3 * MIN).map((e) => e.text),
    ['box GPU busy (90%)'],
  );
});

test('signals: host memory and temperature, including a bad state already present at startup', () => {
  const st = newSignalState();
  let t = 1e12;
  const first = signals(st, [host({ mem: 0.9, temp: 40 })], t);
  assert.deepEqual(
    first.map((e) => [e.level, e.text]),
    [['warn', 'box memory high (90%)']],
  );
  assert.deepEqual(signals(st, [host({ mem: 0.82 })], (t += 5 * MIN)), [], 'inside the recovery band');
  assert.deepEqual(
    signals(st, [host({ mem: 0.7 })], (t += 5 * MIN)).map((e) => e.text),
    ['box memory back to normal (70%)'],
  );
  assert.deepEqual(
    signals(st, [host({ temp: 83 })], (t += 5 * MIN)).map((e) => e.text),
    ['box running hot (83°C)'],
  );
  assert.deepEqual(signals(st, [host({ temp: 77 })], (t += 5 * MIN)), []);
  assert.deepEqual(
    signals(st, [host({ temp: 70 })], (t += 5 * MIN)).map((e) => e.text),
    ['box cooled down (70°C)'],
  );
  assert.deepEqual(
    signals(newSignalState(), [host({ mem: 0.95 }, { weak: true })], t),
    [],
    'a weak host never speaks for memory',
  );
});

test('signals: WAN throughput is judged against the recent peak, with a floor', () => {
  const st = newSignalState();
  let t = 1e12;
  const MB = 1024 * 1024;
  assert.deepEqual(signals(st, [core({ rx: 100 * 1024 })], t), []);
  assert.deepEqual(signals(st, [core({ rx: 600 * 1024 })], (t += 5 * MIN)), [], 'under the 1 MB/s floor is never busy');
  assert.deepEqual(
    signals(st, [core({ rx: 40 * MB })], (t += 5 * MIN)).map((e) => e.text),
    ['WAN download busy (336 Mb/s)'],
  );
  assert.deepEqual(signals(st, [core({ rx: 25 * MB })], (t += 5 * MIN)), [], 'still above 25% of the 40 MB/s peak');
  assert.deepEqual(
    signals(st, [core({ rx: 2 * MB })], (t += 5 * MIN)).map((e) => e.text),
    ['WAN download quiet again'],
  );
});

test('signals: clients leaving say how many are online, at most once per cooldown; joins are not duplicated', () => {
  const st = newSignalState();
  let t = 1e12;
  assert.deepEqual(signals(st, [core({ clients: 12 })], t), []);
  assert.deepEqual(signals(st, [core({ clients: 13 })], (t += MIN)), [], 'joins have their own per-client lines');
  assert.deepEqual(
    signals(st, [core({ clients: 11 })], (t += MIN)).map((e) => e.text),
    ['2 clients left (11 online)'],
  );
  assert.deepEqual(signals(st, [core({ clients: 10 })], (t += MIN)), [], 'cooldown');
  assert.deepEqual(
    signals(st, [core({ clients: 10 })], (t += 4 * MIN)).map((e) => e.text),
    ['a client left (10 online)'],
  );
});

// ---- docker ----------------------------------------------------------------------------------------------------------
test('docker: the history dump seeds the newest 3 notable events with their real times', () => {
  const ev = (action: string, name: string, time: number, extra: Record<string, string> = {}) =>
    JSON.stringify({ Type: 'container', Action: action, time, Actor: { Attributes: { name, ...extra } } });
  const dump = [
    ev('start', 'a', 100),
    ev('die', 'a', 90, { exitCode: '1' }),
    ev('exec_start', 'a', 110),
    ev('start', 'b', 120),
    ev('health_status: unhealthy', 'c', 130),
    'garbage',
    '',
  ].join('\n');
  const seed = seedFromEventLines(dump, 'box');
  assert.deepEqual(
    seed.map((e) => e.text),
    ['a started', 'b started', 'c unhealthy'],
  );
  assert.deepEqual(
    seed.map((e) => e.ts),
    [100000, 120000, 130000],
  );
});
