// Activity lines after a long gap between polls: more history than one short page holds must still be printed, once,
// and rows from before labsky's first poll must not come out as new. Each fake app honours the page size asked for.
import { type TestContext, test } from 'node:test';
import assert from 'node:assert/strict';
import { createArrAdapter } from '../src/adapters/arr.ts';
import { bazarrEvents } from '../src/adapters/arr-map.ts';
import { CATCH_UP_ROWS, NewestRows } from '../src/adapters/digest.ts';
import { sabnzbdAdapter } from '../src/adapters/sabnzbd.ts';
import { tautulliAdapter } from '../src/adapters/tautulli.ts';
import type { Adapter } from '../src/adapters/types.ts';
import { config } from '../src/config.ts';
import type { NewEvent } from '../src/store.ts';

const MIN = 60_000;
const T0 = new Date(2026, 5, 10, 12, 0, 0).getTime(); // local noon: Bazarr times are local
const app = { url: 'http://app.test', apiKey: 'k' };
const blank = { url: '', apiKey: '' };
const arr = (name: string): Adapter =>
  createArrAdapter({
    ...config.arr,
    radarr: blank,
    sonarr: blank,
    prowlarr: blank,
    bazarr: blank,
    seerr: blank,
    showTitles: true,
    [name]: app,
  });

interface Row {
  n: number; // rises with time; the name in every line
  t: number;
}
const p2 = (n: number) => String(n).padStart(2, '0');
const bazarrTime = (ms: number) => {
  const d = new Date(ms);
  return `${p2(d.getMonth() + 1)}/${p2(d.getDate())}/${p2(d.getFullYear() % 100)} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
};

interface Source {
  make: () => Adapter;
  size: string; // the query parameter that sets the page size
  history: (u: URL) => boolean;
  body: (rows: Row[]) => unknown;
  other: (u: URL) => unknown;
  /** The row number a line is about. */
  line: RegExp;
  short: number;
}
const arrOther = (u: URL) => (/queue|missing/.test(u.pathname) ? { totalRecords: 0 } : []);
const SOURCES: Record<string, Source> = {
  radarr: {
    make: () => arr('radarr'),
    size: 'pageSize',
    history: (u) => u.pathname === '/api/v3/history',
    body: (rows) => ({
      records: rows.map((r) => ({
        id: r.n,
        eventType: 'grabbed',
        date: new Date(r.t).toISOString(),
        movie: { title: `#${r.n}` },
      })),
    }),
    other: arrOther,
    line: /^movie grabbed: #(\d+)$/,
    short: 20,
  },
  sonarr: {
    make: () => arr('sonarr'),
    size: 'pageSize',
    history: (u) => u.pathname === '/api/v3/history',
    body: (rows) => ({
      records: rows.map((r) => ({
        id: r.n,
        eventType: 'grabbed',
        date: new Date(r.t).toISOString(),
        series: { title: `#${r.n}` },
      })),
    }),
    other: arrOther,
    line: /^episode grabbed: #(\d+)$/,
    short: 20,
  },
  bazarr: {
    make: () => arr('bazarr'),
    size: 'length',
    history: (u) => u.pathname === '/api/movies/history',
    body: (rows) => ({
      data: rows.map((r) => ({ action: 1, title: `#${r.n}`, subs_id: `${r.n}`, parsed_timestamp: bazarrTime(r.t) })),
    }),
    other: () => ({ data: [] }),
    line: /^subtitle downloaded: #(\d+)$/,
    short: 10,
  },
  seerr: {
    make: () => arr('seerr'),
    size: 'take',
    history: (u) => u.pathname === '/api/v1/request',
    body: (rows) => ({
      results: rows.map((r) => ({
        id: r.n,
        type: 'movie',
        createdAt: new Date(r.t).toISOString(),
        requestedBy: { displayName: `#${r.n}` },
      })),
    }),
    other: () => ({ total: 1 }),
    line: /^new movie request from #(\d+)$/,
    short: 10,
  },
  sabnzbd: {
    make: () => sabnzbdAdapter({ ...app, showNames: true, intervalMs: 10_000 }),
    size: 'limit',
    history: (u) => u.searchParams.get('mode') === 'history',
    body: (rows) => ({
      history: {
        slots: rows.map((r) => ({
          nzo_id: `nzo${r.n}`,
          name: `#${r.n}`,
          status: 'Completed',
          completed: Math.round(r.t / 1000),
        })),
      },
    }),
    other: () => ({ queue: { status: 'Idle' } }),
    line: /^download finished: #(\d+)$/,
    short: 20,
  },
  tautulli: {
    make: () => tautulliAdapter({ ...app, showTitles: true, container: '', host: '', intervalMs: 15_000 }),
    size: 'count',
    history: (u) => u.searchParams.get('cmd') === 'get_recently_added',
    body: (rows) => ({
      response: {
        result: 'success',
        data: {
          recently_added: rows.map((r) => ({
            rating_key: `${r.n}`,
            media_type: 'movie',
            title: `#${r.n}`,
            added_at: `${Math.round(r.t / 1000)}`,
          })),
        },
      },
    }),
    other: () => ({ response: { result: 'success', data: { stream_count: '0', sessions: [] } } }),
    line: /^new on Plex: #(\d+)$/,
    short: 10,
  },
};

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

function setup(t: TestContext, s: Source) {
  t.mock.timers.enable({ apis: ['Date'], now: T0 });
  // 150 rows from before the first poll, all young enough to be printed if taken for new
  let rows: Row[] = range(1, 150).map((n) => ({ n, t: T0 - (151 - n) * MIN }));
  let last = 150; // numbers are never reused, also after a deletion
  const sizes: number[] = [];
  let refuse: (size: number) => boolean = () => false;
  let blank = () => false;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const u = new URL(url);
    if (!s.history(u)) return Response.json(s.other(u));
    const size = Number(u.searchParams.get(s.size));
    sizes.push(size);
    if (refuse(size)) return new Response('no', { status: 500 });
    if (blank()) return Response.json(s.body([]));
    return Response.json(s.body(rows.toSorted((a, b) => b.t - a.t).slice(0, size)));
  });
  const a = s.make();
  const events: NewEvent[] = [];
  a.start?.((e) => events.push(e));
  return {
    sizes,
    /** `count` new things happen, evenly spread over the `gap` that ends at `at`. */
    add(count: number, at: number, gap = 60 * MIN) {
      const n = last;
      last += count;
      rows.push(...range(1, count).map((i) => ({ n: n + i, t: T0 + at - gap + (gap * i) / (count + 1) })));
    },
    drop: (keep: (r: Row) => boolean) => {
      rows = rows.filter(keep);
    },
    refuse: (f: (size: number) => boolean) => {
      refuse = f;
    },
    blank: (f: () => boolean) => {
      blank = f;
    },
    /** Poll at T0 + offset; the row numbers printed by it. */
    async poll(offset: number): Promise<number[]> {
      t.mock.timers.setTime(T0 + offset);
      events.length = 0;
      sizes.length = 0;
      await a.poll(new AbortController().signal);
      return events.map((e) => Number(s.line.exec(e.text)?.[1])).filter(Number.isFinite);
    },
  };
}

for (const [name, s] of Object.entries(SOURCES)) {
  test(`${name}: everything that happened in a long gap prints once, in order, and nothing from before`, async (t) => {
    const w = setup(t, s);
    await w.poll(0);
    assert.deepEqual(w.sizes, [s.short], 'the first poll reads one short page');
    w.add(45, 60 * MIN);
    assert.deepEqual(await w.poll(60 * MIN), range(151, 195));
    assert.deepEqual(w.sizes, [s.short, CATCH_UP_ROWS]);
    assert.deepEqual(await w.poll(62 * MIN), []);
    assert.deepEqual(w.sizes, [s.short], 'caught up: back to the short page');
    w.add(1, 64 * MIN, MIN);
    assert.deepEqual(await w.poll(64 * MIN), [196]);
    assert.deepEqual(w.sizes, [s.short]);
  });

  test(`${name}: a gap longer than the long page prints its newest rows`, async (t) => {
    const w = setup(t, s);
    await w.poll(0);
    w.add(130, 60 * MIN);
    assert.deepEqual(await w.poll(60 * MIN), range(281 - CATCH_UP_ROWS, 280));
    assert.deepEqual(await w.poll(62 * MIN), []);
  });

  test(`${name}: a long page that fails once is asked for again, and nothing is lost`, async (t) => {
    const w = setup(t, s);
    await w.poll(0);
    w.add(45, 60 * MIN);
    w.refuse((size) => size > s.short);
    assert.deepEqual(await w.poll(60 * MIN), []);
    w.refuse(() => false);
    assert.deepEqual(await w.poll(62 * MIN), range(151, 195));
  });

  test(`${name}: a long page refused three times: the short one has to do, and the poll never fails`, async (t) => {
    const w = setup(t, s);
    await w.poll(0);
    w.add(45, 60 * MIN);
    w.refuse((size) => size > s.short);
    assert.deepEqual(await w.poll(60 * MIN), []);
    assert.deepEqual(await w.poll(62 * MIN), []);
    assert.deepEqual(await w.poll(64 * MIN), range(196 - s.short, 195));
    assert.deepEqual(await w.poll(66 * MIN), []);
    assert.deepEqual(w.sizes, [s.short], 'settled: no more long requests');
  });
}

for (const name of ['bazarr', 'sabnzbd', 'tautulli']) {
  // These know rows by key only, so older rows moving up into the page are the risk.
  test(`${name}: when every remembered row is deleted, the long page is not asked for`, async (t) => {
    const s = SOURCES[name];
    const w = setup(t, s);
    await w.poll(0);
    w.drop((r) => r.n <= 150 - s.short);
    await w.poll(2 * MIN);
    assert.deepEqual(w.sizes, [s.short]);
  });

  test(`${name}: remembered rows deleted and a long gap: only the new rows print`, async (t) => {
    const s = SOURCES[name];
    const w = setup(t, s);
    await w.poll(0);
    w.drop((r) => r.n <= 150 - s.short);
    w.add(30, 60 * MIN);
    const got = await w.poll(60 * MIN);
    assert.deepEqual(got, range(151, 180));
    assert.deepEqual(w.sizes, [s.short, CATCH_UP_ROWS]);
  });
}

test('tautulli: an item dated in the future does not hide what is added after it', async (t) => {
  const w = setup(t, SOURCES.tautulli);
  w.add(1, 24 * 60 * MIN, MIN); // #151, dated tomorrow: stays on top of the list
  await w.poll(0);
  w.add(30, 60 * MIN);
  assert.deepEqual(await w.poll(60 * MIN), range(152, 181));
  assert.deepEqual(await w.poll(62 * MIN), []);
  assert.deepEqual(w.sizes, [10]);
});

test('tautulli: an empty first answer (Plex still starting) is no baseline: the library is not new later', async (t) => {
  const w = setup(t, SOURCES.tautulli);
  w.blank(() => true);
  assert.deepEqual(await w.poll(0), []);
  w.blank(() => false);
  assert.deepEqual(await w.poll(2 * MIN), []);
  w.add(1, 4 * MIN, MIN);
  assert.deepEqual(await w.poll(4 * MIN), [151]);
});

test('sabnzbd: jobs still being unpacked neither hide finished ones nor make old ones new', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: T0 });
  const slot = (id: string, status: string, ms: number) => ({
    nzo_id: id,
    name: id,
    status,
    completed: Math.round(ms / 1000),
  });
  // SABnzbd lists unfinished jobs first and dates them "now".
  const busy = () => range(1, 25).map((n) => slot(`busy${n}`, 'Extracting', Date.now()));
  const old = range(1, 60).map((n) => slot(`old${n}`, 'Completed', T0 - n * MIN));
  let slots = () => [...busy(), ...old];
  let refuse = false;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const u = new URL(url);
    if (u.searchParams.get('mode') === 'queue') return Response.json({ queue: {} });
    const limit = Number(u.searchParams.get('limit'));
    if (refuse && limit > 20) return new Response('no', { status: 500 });
    return Response.json({ history: { slots: slots().slice(0, limit) } });
  });
  const a = SOURCES.sabnzbd.make();
  const lines: string[] = [];
  a.start?.((e) => lines.push(e.text));
  const poll = async (offset: number) => {
    t.mock.timers.setTime(T0 + offset);
    lines.length = 0;
    await a.poll(new AbortController().signal);
    return lines.map((l) => l.replace('download finished: ', ''));
  };
  assert.deepEqual(await poll(0), []);
  assert.deepEqual(await poll(MIN), [], 'no finished job seen yet: the 60 old ones are not new');
  slots = () => old;
  assert.deepEqual(await poll(2 * MIN), ['old3', 'old2', 'old1'], 'the usual seed');
  const done = range(1, 45).map((n) => slot(`new${n}`, 'Completed', T0 + 20 * MIN - n * 1000));
  slots = () => [...busy(), ...done, ...old];
  refuse = true;
  assert.deepEqual(await poll(20 * MIN), []);
  refuse = false;
  assert.deepEqual(await poll(21 * MIN), done.map((s) => s.name).reverse());
});

test('bazarr: a row still listed is never forgotten, however many others came after it', () => {
  const row = (id: string) => ({ action: 1, subs_id: id, parsed_timestamp: '06/10/26 12:00:00' });
  let seen = bazarrEvents(undefined, [row('movie')], false).seen;
  for (let i = 0; i < 1000; i += 10) {
    const r = bazarrEvents(seen, [row('movie'), ...range(i, i + 9).map((n) => row(`ep${n}`))], false);
    assert.equal(r.events.length, 10);
    seen = r.seen;
  }
  assert.ok(seen.size <= 4 * CATCH_UP_ROWS);
});

test('NewestRows: a poll that was cut off throws instead of settling for the short page', async () => {
  const ctl = new AbortController();
  const page = async (n: number) => {
    if (n === 2) return [1, 2];
    ctl.abort();
    throw new Error('timed out');
  };
  await assert.rejects(
    new NewestRows().read(page, 2, () => false, ctl.signal),
    /timed out/,
  );
});
