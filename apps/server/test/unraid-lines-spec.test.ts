// Written from the spec of the Unraid activity lines (notifications, pool fill, parity durations), not from the code.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { Config } from '../src/config.ts';
import type { NewEvent } from '../src/store.ts';
import {
  type UnraidArrayData,
  type UnraidExtras,
  type UnraidNotification,
  type UnraidState,
  parityHistoryEvents,
  unraidAdapter,
  unraidEvents,
} from '../src/adapters/unraid.ts';

const DATA: UnraidArrayData = { server: { name: 'tower' }, array: { state: 'STARTED', disks: [] } };

const note = (n: number, importance = 'WARNING'): UnraidNotification => ({
  id: `n${n}`,
  title: `note ${n}`,
  importance,
  timestamp: new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString(),
});
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
/** What Unraid answers for these unread ones: the newest 10, newest first. */
const window = (unread: number[]) => [...unread].sort((a, b) => b - a).slice(0, 10);
const unreadOf = (unread: number[]): UnraidExtras => ({
  notifications: { list: window(unread).map((n) => note(n)) },
});

type Shares = NonNullable<UnraidExtras['shares']>;
const pool = (pct: number, total: number, ...names: string[]): Shares =>
  names.map((name) => ({ name, used: pct * total, free: (100 - pct) * total }));
const sharesOf = (...pools: Shares[]): UnraidExtras => ({ shares: pools.flat() });

/** Polls in a row; each call returns the lines of that poll. The first one is the baseline. */
function polls() {
  let state: UnraidState | undefined;
  return (x: UnraidExtras | undefined) => {
    const r = unraidEvents(state, DATA, x);
    state = r.state;
    return r.events.map((e) => `${e.level} ${e.text}`);
  };
}

test('unraid spec: a new notification prints one line at its level; the first poll is silent', () => {
  const poll = polls();
  assert.deepEqual(poll({ notifications: { list: [note(1, 'ALERT')] } }), []);
  const list = [note(3, 'ALERT'), note(2, 'WARNING'), note(1, 'ALERT')];
  assert.deepEqual(poll({ notifications: { list } }), ['crit note 3', 'warn note 2']);
  assert.deepEqual(poll({ notifications: { list } }), []);
});

test('unraid spec: older unread ones entering the 10-row list print nothing, also after a failed request', () => {
  const poll = polls();
  assert.deepEqual(poll(unreadOf(range(1, 30))), []);
  assert.deepEqual(poll(unreadOf(range(1, 27))), [], 'three read');
  assert.deepEqual(poll(undefined), []);
  assert.deepEqual(poll(unreadOf(range(1, 14))), [], 'more read while the request failed');
  assert.deepEqual(poll({ notifications: null }), []);
  assert.deepEqual(poll(unreadOf([...range(1, 6), 31])), ['warn note 31'], 'the list gets short, one is new');
  assert.deepEqual(poll(unreadOf(range(1, 6))), []);
});

test('unraid spec: a notification pushed out by newer ones prints nothing when it comes back', () => {
  const poll = polls();
  poll(unreadOf(range(1, 9)));
  assert.deepEqual(poll(unreadOf(range(1, 13))), ['warn note 13', 'warn note 12', 'warn note 11', 'warn note 10']);
  assert.deepEqual(poll(undefined), []);
  assert.deepEqual(poll(unreadOf(range(1, 9))), [], '1..3 were pushed out and are back');
  assert.deepEqual(poll(unreadOf([...range(1, 9), 14])), ['warn note 14']);
});

test('unraid spec: a list under 10 rows never loses a new one, whatever its time', () => {
  for (const rows of [0, 1, 9]) {
    const poll = polls();
    const old = range(20, 19 + rows);
    poll(unreadOf(old));
    assert.deepEqual(poll(unreadOf([...old, 5])), ['warn note 5'], `${rows} rows, late one with an old time`);
    assert.deepEqual(poll(unreadOf([...old, 5])), []);
  }
});

test('unraid spec: one that a burst kept out of the list prints when it gets in, once', () => {
  // Twelve arrive at once, the oldest an ALERT outside the ten rows.
  const list = (unread: number[]): UnraidExtras => ({
    notifications: { list: window(unread).map((n) => note(n, n === 21 ? 'ALERT' : 'WARNING')) },
  });
  for (const before of [[], range(1, 3), range(1, 15)]) {
    const poll = polls();
    const label = `${before.length} unread before`;
    assert.deepEqual(poll(list(before)), [], label);
    assert.deepEqual(poll(undefined), [], label);
    assert.equal(poll(list([...before, ...range(21, 32)])).length, 5, `${label}: capped per poll`);
    // A second burst pushes shown ones out; they come back with the hidden ones and stay silent.
    assert.equal(poll(list([...before, ...range(21, 37)])).length, 5, label);
    assert.deepEqual(poll(undefined), [], label);
    assert.deepEqual(poll(list([...before, ...range(21, 25)])), ['warn note 22', 'crit note 21'], label);
    assert.deepEqual(poll(list([...before, 21])), [], label);
  }
});

test('unraid spec: a full window with an unreadable file, so 9 rows, still hides the older ones', () => {
  const poll = polls();
  // Unraid counts the file it cannot parse (27 here) but leaves it out of the list.
  const list = (unread: number[]): UnraidExtras => ({
    notifications: {
      overview: { unread: { total: unread.length } },
      list: window(unread)
        .filter((n) => n !== 27)
        .map((n) => note(n)),
    },
  });
  assert.deepEqual(poll(list(range(1, 30))), []);
  assert.deepEqual(poll(list(range(1, 28))), [], 'two read');
  assert.deepEqual(poll(list([...range(1, 28), 31])), ['warn note 31']);
});

test('unraid spec: random reading and arriving prints exactly the new ones', () => {
  let seed = 7;
  const rnd = (n: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % n;
  };
  for (let run = 0; run < 100; run++) {
    const poll = polls();
    let next = 1 + rnd(25);
    let unread = range(1, next - 1);
    poll(unreadOf(unread));
    for (let step = 0; step < 25; step++) {
      const readPct = rnd(60);
      unread = unread.filter(() => rnd(100) >= readPct);
      if (rnd(5) === 0) assert.deepEqual(poll(undefined), []);
      const fresh = range(next, next + rnd(4) - 1);
      next += fresh.length;
      unread.push(...fresh);
      assert.deepEqual(
        poll(unreadOf(unread)),
        window(fresh).map((n) => `warn note ${n}`),
        `run ${run} step ${step}`,
      );
    }
  }
});

test('unraid spec: a pool warns once at 90%, is critical at 95% and clears with two points of slack', () => {
  const poll = polls();
  const at = (pct: number) => poll(sharesOf(pool(pct, 10, 'media', 'tv')));
  assert.deepEqual(at(50), []);
  assert.deepEqual(at(89.5), []);
  assert.deepEqual(at(90), ['warn media, tv shares 90% full']);
  assert.deepEqual(at(89), []);
  assert.deepEqual(at(91), [], 'inside the slack: no second warning');
  assert.deepEqual(at(95), ['crit media, tv shares 95% full']);
  assert.deepEqual(at(94), []);
  assert.deepEqual(at(96), [], 'inside the slack: no second alert');
  assert.deepEqual(at(87), ['info media, tv shares back under 90% full']);
  assert.deepEqual(at(90), ['warn media, tv shares 90% full'], 'cleared, so it warns again');
});

test('unraid spec: parity durations are "Xh Ym" with Y 0..59, or "Ym" under an hour', () => {
  for (let duration = 30; duration < 200_000; duration += 7) {
    const row = { date: '2026-01-01T00:00:00Z', duration, status: 'COMPLETED', errors: 0 };
    const text = parityHistoryEvents([row], 'unraid:host/tower')[0].text;
    const m = /\((?:([1-9]\d*)h )?(\d+)m, 0 errors\)$/.exec(text);
    assert.ok(m, `${duration} s: ${text}`);
    assert.ok(Number(m[2]) < 60, `${duration} s: ${text}`);
    const secs = (Number(m[1] ?? 0) * 60 + Number(m[2])) * 60;
    assert.ok(Math.abs(secs - duration) <= 60, `${duration} s: ${text}`);
  }
});

test('unraid spec: through the adapter, with a failed extras request in between', async (t) => {
  const cfg = { url: 'http://tower.example.test', apiKey: 'not-a-real-key', intervalMs: 30000 } as Config['unraid'];
  let extras: UnraidExtras | undefined;
  const queries: string[] = [];
  const m = mock.method(globalThis, 'fetch', async (_url: string | URL, init?: RequestInit) => {
    const { query } = JSON.parse(String(init?.body)) as { query: string };
    queries.push(query);
    const reply = (data: object, status = 200) => new Response(JSON.stringify({ data }), { status });
    if (query.includes('notifications')) return extras ? reply(extras) : reply({}, 500);
    if (query.includes('parityHistory'))
      return reply({
        parityHistory: [{ date: '2026-01-01T00:00:00Z', duration: 7190, status: 'COMPLETED', errors: 0 }],
      });
    if (query.includes('domains')) return reply({ vms: { domains: [] } });
    return reply(DATA);
  });
  t.after(() => m.mock.restore());
  const adapter = unraidAdapter(cfg);
  let events: NewEvent[] = [];
  adapter.start?.((e) => events.push(e));
  t.after(() => adapter.stop?.());
  const poll = async (x: UnraidExtras | undefined) => {
    extras = x;
    events = [];
    await adapter.poll(new AbortController().signal);
    return events.map((e) => `${e.level} ${e.text}`);
  };
  const full = pool(92, 10, 'media');
  const with_ = (unread: number[], shares: Shares) => ({ ...unreadOf(unread), shares });
  assert.deepEqual(await poll(with_(range(1, 15), pool(80, 10, 'media'))), [
    'info parity check finished (2h 0m, 0 errors)',
  ]);
  const asked = queries.find((q) => q.includes('notifications')) ?? '';
  assert.match(asked, /type:\s*UNREAD/);
  assert.match(asked, /offset:\s*0\b/);
  assert.match(asked, /limit:\s*10\b/);
  assert.deepEqual(await poll(with_(range(1, 13), full)), ['warn media share 92% full']);
  assert.deepEqual(await poll(undefined), []);
  assert.deepEqual(await poll(with_(range(1, 11), full)), []);
  assert.deepEqual(await poll(with_([...range(1, 11), 16], full)), ['warn note 16']);
});
