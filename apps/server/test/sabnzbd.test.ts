import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { type SabHistory, type SabQueue, historyEvents, mapSab } from '../src/adapters/sabnzbd.ts';

const fx = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/sabnzbd/${n}`, import.meta.url), 'utf8'));
const idle = fx('queue-idle.json').queue as SabQueue;
const busy = fx('queue-busy.json').queue as SabQueue;
const history = fx('history.json').history as SabHistory;
const empty = fx('history-empty.json').history as SabHistory;

test('sabnzbd: idle queue', () => {
  const e = mapSab(idle);
  assert.equal(e.id, 'sabnzbd:sabnzbd');
  assert.equal(e.kind, 'service');
  assert.equal(e.label, 'sabnzbd');
  assert.equal(e.weak, true);
  assert.deepEqual(e.keys, ['app:sabnzbd', 'svc:sabnzbd']);
  assert.equal(e.status, 'ok');
  assert.deepEqual(e.metrics, { dl: 0, queue: 0 });
  assert.equal(e.detail, 'idle');
});

test('sabnzbd: downloading queue -> dl bytes/s and a short detail', () => {
  const e = mapSab(busy);
  assert.deepEqual(e.metrics, { dl: 83968 * 1024, queue: 3 });
  assert.equal(e.detail, 'downloading 3 · 82 MB/s');
  assert.equal(mapSab({ ...busy, paused: true, kbpersec: '0' }).detail, 'paused · 3 queued');
});

test('sabnzbd: finished downloads become events, no names by default', () => {
  const first = historyEvents(undefined, history.slots, false);
  assert.deepEqual(
    first.events.map((e) => e.text),
    ['download failed (700 MB)', 'download finished (4.2 GB)'],
    'first poll seeds, oldest first',
  );
  assert.deepEqual(
    first.events.map((e) => e.ts),
    [1765570000000, 1765580000000],
    'with their real completion times',
  );
  assert.deepEqual(historyEvents(first.seen, history.slots, false).events, [], 'seeded items never repeat');
  const { events, seen } = historyEvents(new Set(), history.slots, false);
  assert.deepEqual(
    events.map((e) => [e.level, e.text, e.target]),
    [
      ['info', 'download finished (4.2 GB)', 'sabnzbd:sabnzbd'],
      ['warn', 'download failed (700 MB)', 'sabnzbd:sabnzbd'],
    ],
  );
  for (const e of events) assert.doesNotMatch(e.text, /Example|ISO/);
  assert.equal(seen.size, 2, 'still extracting: not final yet');
  assert.deepEqual(historyEvents(seen, history.slots, false).events, [], 'each item once');
  const done = history.slots!.map((s) => (s.status === 'Extracting' ? { ...s, status: 'Completed' } : s));
  assert.deepEqual(
    historyEvents(seen, done, false).events.map((e) => e.text),
    ['download finished (1.0 GB)'],
  );
  assert.deepEqual(historyEvents(new Set(), empty.slots, false).events, []);
});

test('sabnzbd: SABNZBD_SHOW_NAMES adds the name', () => {
  const { events } = historyEvents(new Set(), history.slots, true);
  assert.equal(events[0].text, 'download finished: Example.Linux.ISO.A (4.2 GB)');
});
