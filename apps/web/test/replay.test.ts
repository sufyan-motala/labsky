import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Snapshot } from '@labsky/model';
import { chipText, framesUpTo, historyUrl, parseReplay, position, startReplay } from '../src/replay.ts';
import { Store } from '../src/state.ts';

const P = (q: string) => parseReplay(new URLSearchParams(q));

test('parseReplay: absent/off -> null; durations, defaults and clamps', () => {
  assert.equal(P(''), null);
  assert.equal(P('replay=0'), null);
  assert.equal(P('replay=off'), null);
  assert.deepEqual(P('replay=24h&speed=1200'), { windowMs: 24 * 3600_000, speed: 1200, step: 0, loop: true });
  assert.equal(P('replay=90m')!.windowMs, 90 * 60_000);
  assert.equal(P('replay=2d')!.windowMs, 48 * 3600_000);
  assert.equal(P('replay')!.windowMs, 24 * 3600_000);
  assert.equal(P('replay=1')!.speed, 600);
  assert.equal(P('replay=1&speed=abc')!.speed, 600);
  assert.equal(P('replay=1&speed=9e9')!.speed, 100_000);
  assert.equal(P('replay=1&step=60')!.step, 60);
  assert.equal(P('replay=1&loop=0')!.loop, false);
  assert.equal(historyUrl(P('replay=2h&step=60')!), '/api/history?from=-7200s&step=60');
});

test('position maps real time to replay offset, loops, and can stop', () => {
  assert.deepEqual(position(1000, 600, 3600_000), { offset: 600_000, loops: 0, done: false });
  assert.deepEqual(position(7000, 600, 3600_000), { offset: 600_000, loops: 1, done: false });
  assert.deepEqual(position(7000, 600, 3600_000, false), { offset: 3600_000, loops: 0, done: true });
  assert.equal(position(-5, 600, 100).offset, 0);
  assert.equal(position(5, 600, 0).done, true);
});

test('framesUpTo counts frames at or before a time', () => {
  const f = [{ t: 10 }, { t: 20 }, { t: 20 }, { t: 40 }];
  assert.equal(framesUpTo(f, 5), 0);
  assert.equal(framesUpTo(f, 10), 1);
  assert.equal(framesUpTo(f, 20), 3);
  assert.equal(framesUpTo(f, 999), 4);
  assert.equal(framesUpTo([], 1), 0);
});

test('chipText', () => {
  const t = Date.UTC(2026, 11, 19, 19, 2);
  assert.equal(chipText(t, 600, 'America/Toronto'), 'REPLAY 14:02 (x600)');
  assert.equal(chipText(t, 600, 'Not/AZone').startsWith('REPLAY '), true);
});

test('startReplay drives the store from history, loops, and falls back when unavailable', async () => {
  const base: Snapshot = {
    rev: 0,
    boot: 'h',
    site: 'lab',
    entities: [{ id: 'a', kind: 'service', label: 'a', status: 'ok', source: 't', metrics: { cpu: 0.1 } }],
    edges: [],
    events: [{ id: 1, ts: 500, source: 't', level: 'info', text: 'base' }],
    sources: [],
  };
  const data = {
    from: 1000,
    to: 11_000,
    base,
    frames: [
      {
        rev: 1,
        t: 3000,
        patch: [{ id: 'a', metrics: { cpu: 0.5 } }],
        events: [{ id: 2, ts: 2500, source: 't', level: 'info', text: 'replayed' }],
      },
      { rev: 2, t: 8000, patch: [{ id: 'a', metrics: { cpu: 0.9 } }] },
    ],
  };
  const fetchFn = (async () => ({ ok: true, json: async () => data })) as unknown as typeof fetch;
  let clock = 0;
  const store = new Store();
  let shown: string[] = [];
  store.on((c) => shown.push(...c.events.map((e) => e.text)));
  // The page shows the live snapshot first; the replay covers the same events.
  store.applySnapshot({ ...base, boot: 'live', rev: 40, events: [{ ...base.events[0], id: 90 }] });
  const chips: string[] = [];
  (globalThis as unknown as { window: object }).window = {};
  const realSet = globalThis.setInterval;
  let tick: () => void = () => {};
  globalThis.setInterval = ((fn: () => void) => ((tick = fn), 0 as never)) as typeof setInterval;
  try {
    await startReplay(
      store,
      { windowMs: 1, speed: 1000, step: 0, loop: true },
      { chip: (t) => chips.push(t), clock() {}, clear: () => void (shown = []), fallback: () => assert.fail() },
      fetchFn,
      () => clock,
    );
    assert.equal(store.entities.get('a')!.metrics!.cpu, 0.1, 'starts at the base state');
    assert.deepEqual(shown, ['base'], 'only the activity of the replayed time');
    clock = 4; // 4 s of replay
    tick();
    assert.equal(store.entities.get('a')!.metrics!.cpu, 0.5);
    assert.deepEqual(shown, ['base', 'replayed']);
    clock = 9;
    tick();
    assert.equal(store.entities.get('a')!.metrics!.cpu, 0.9);
    clock = 11; // 11 s of replay > 10 s span: wrapped, 1 s into loop 2
    tick();
    assert.equal(store.entities.get('a')!.metrics!.cpu, 0.1, 'looped back to the base');
    assert.deepEqual(shown, ['base'], 'the next loop starts with an empty log again');
    clock = 14;
    tick();
    assert.deepEqual(shown, ['base', 'replayed'], 'and shows the same activity again');
    assert.equal(
      (globalThis as unknown as { window: { __labskyReplay: { loops: number } } }).window.__labskyReplay.loops,
      1,
    );
    assert.ok(chips.length >= 4);
  } finally {
    globalThis.setInterval = realSet;
  }
  let fell = false;
  const bad = (async () => ({ ok: false, status: 404 })) as unknown as typeof fetch;
  await startReplay(
    new Store(),
    { windowMs: 1, speed: 1, step: 0, loop: true },
    { chip() {}, clock() {}, clear: () => assert.fail(), fallback: () => (fell = true) },
    bad,
  );
  assert.equal(fell, true);
});
