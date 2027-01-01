// Activity lines after a long gap between polls: more history than one short page holds must still be printed, once,
// and rows from before labsky's first poll must not come out as new. Each fake app honours the page size asked for.
import { type TestContext, test } from 'node:test';
import assert from 'node:assert/strict';
import { createArrAdapter } from '../src/adapters/arr.ts';
import { bazarrEvents } from '../src/adapters/arr-map.ts';
import { BELOW_WAIT_MS, CATCH_UP_ROWS, LastHour, NewestRows } from '../src/adapters/digest.ts';
import { sabnzbdAdapter } from '../src/adapters/sabnzbd.ts';
import { RECENT_SEEN_MAX, recentEvents, tautulliAdapter } from '../src/adapters/tautulli.ts';
import type { Adapter } from '../src/adapters/types.ts';
import { config } from '../src/config.ts';
import type { NewEvent } from '../src/store.ts';

const MIN = 60_000;
const T0 = new Date(2026, 5, 10, 12, 0, 0).getTime(); // local noon: Bazarr times are local
const app = { url: 'http://app.test', apiKey: 'k' };
const blank = { url: '', apiKey: '' };
const arr = (name: string, intervalMs = config.arr.intervalMs): Adapter =>
  createArrAdapter({
    ...config.arr,
    radarr: blank,
    sonarr: blank,
    prowlarr: blank,
    bazarr: blank,
    seerr: blank,
    showTitles: true,
    intervalMs,
    [name]: app,
  });

interface Row {
  n: number; // rises with time; the name in every line
  t: number;
  listedAt?: number; // its place in the list, when that is not by `t`
}
const p2 = (n: number) => String(n).padStart(2, '0');
const bazarrTime = (ms: number) => {
  const d = new Date(ms);
  return `${p2(d.getMonth() + 1)}/${p2(d.getDate())}/${p2(d.getFullYear() % 100)} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
};

interface Source {
  make: (intervalMs?: number) => Adapter;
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
    make: (ms) => arr('bazarr', ms),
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
    make: (intervalMs = 10_000) => sabnzbdAdapter({ ...app, showNames: true, intervalMs }),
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
    make: (intervalMs = 15_000) => tautulliAdapter({ ...app, showTitles: true, container: '', host: '', intervalMs }),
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
  let failOther = false;
  let noBody = false;
  let hang: (size: number) => boolean = () => false;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const u = new URL(url);
    if (!s.history(u)) return failOther ? new Response('no', { status: 500 }) : Response.json(s.other(u));
    const size = Number(u.searchParams.get(s.size));
    sizes.push(size);
    if (refuse(size)) return new Response('no', { status: 500 });
    if (hang(size))
      return new Promise<Response>((_, no) => init.signal?.addEventListener('abort', () => no(new Error('aborted'))));
    if (noBody) return Response.json({});
    if (blank()) return Response.json(s.body([]));
    return Response.json(s.body(rows.toSorted((a, b) => (b.listedAt ?? b.t) - (a.listedAt ?? a.t)).slice(0, size)));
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
    /** Row `n` is listed again with a later date. */
    redate: (n: number, at: number) => {
      rows = rows.map((r) => (r.n === n ? { n, t: T0 + at } : r));
    },
    /** Row `n` moves up the list, its date unchanged. */
    relist: (n: number, at: number) => {
      rows = rows.map((r) => (r.n === n ? { ...r, listedAt: T0 + at } : r));
    },
    refuse: (f: (size: number) => boolean) => {
      refuse = f;
    },
    hang: (f: (size: number) => boolean) => {
      hang = f;
    },
    /** The other requests of the poll fail. */
    failOther: (on: boolean) => {
      failOther = on;
    },
    /** The history answers 200, but without a history in it. */
    noBody: (on: boolean) => {
      noBody = on;
    },
    texts: () => events.map((e) => e.text),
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
    // Where ids do not rise with time, the first poll also has to learn which rows lie under its page.
    const looksBelow = ['bazarr', 'sabnzbd', 'tautulli'].includes(name);
    assert.deepEqual(w.sizes, looksBelow ? [s.short, CATCH_UP_ROWS] : [s.short]);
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

for (const [name, s] of Object.entries(SOURCES)) {
  test(`${name}: while the long page keeps failing, no short page goes unprinted`, async (t) => {
    const w = setup(t, s);
    await w.poll(0);
    w.refuse((size) => size > s.short);
    const got: number[] = [];
    for (let i = 1; i <= 6; i++) {
      w.add(s.short, i * 2 * MIN, MIN);
      got.push(...(await w.poll(i * 2 * MIN)));
    }
    assert.deepEqual(got, range(151, 150 + 6 * s.short));
  });

  test(`${name}: rows deleted while the long page fails still print`, async (t) => {
    const w = setup(t, s);
    await w.poll(0);
    w.add(s.short, 2 * MIN, MIN);
    w.refuse((size) => size > s.short);
    assert.deepEqual(await w.poll(2 * MIN), []);
    w.drop((r) => r.n <= 150);
    assert.deepEqual(await w.poll(4 * MIN), range(151, 150 + s.short));
  });
}

// Not Tautulli: there a failed sibling request is optional or comes first, so it cannot discard a page that was read.
for (const name of ['radarr', 'sonarr', 'bazarr', 'seerr', 'sabnzbd']) {
  const s = SOURCES[name];

  for (const deleted of [false, true])
    test(`${name}: another request failing on the last try loses nothing${deleted ? ', also when the rows are deleted' : ''}`, async (t) => {
      const w = setup(t, s);
      await w.poll(0);
      w.refuse((size) => size > s.short);
      for (let i = 1; i <= 3; i++) {
        w.add(s.short, i * 2 * MIN, MIN);
        w.failOther(i === 3);
        const poll = w.poll(i * 2 * MIN);
        if (i === 3) await assert.rejects(poll);
        else assert.deepEqual(await poll, []);
      }
      w.failOther(false);
      if (deleted) w.drop((r) => r.n <= 150);
      assert.deepEqual(await w.poll(8 * MIN), range(151, 150 + 3 * s.short));
      assert.deepEqual(await w.poll(10 * MIN), [], 'once');
    });

  test(`${name}: an empty first answer, then the whole history: no more than the short page`, async (t) => {
    const w = setup(t, s);
    w.blank(() => true);
    await w.poll(0);
    await w.poll(2 * MIN);
    w.blank(() => false);
    w.failOther(true);
    await assert.rejects(w.poll(4 * MIN));
    w.failOther(false);
    assert.deepEqual(await w.poll(6 * MIN), range(151 - s.short, 150));
    // from here on it is a history like any other
    w.add(45, 60 * MIN, 50 * MIN);
    assert.deepEqual(await w.poll(60 * MIN), range(151, 195));
  });
}

test('NewestRows: what is kept while the rest of the poll fails is bounded', async () => {
  const h = new NewestRows<number>((n) => n);
  const { signal } = new AbortController();
  let top = 0;
  const read = () =>
    h.read(
      async () => [top, top - 1],
      2,
      (n) => n <= top - 2,
      signal,
    );
  for (let i = 0; i < 500; i++) {
    top += 2;
    await read();
  }
  top += 2;
  const r = await read();
  assert.equal(r?.fresh.length, CATCH_UP_ROWS + 2);
  assert.equal(r?.fresh[0], top);
});

test('tautulli: Plex going down later does not make the library new', async (t) => {
  const w = setup(t, SOURCES.tautulli);
  w.add(10, 24 * 60 * MIN, MIN); // the whole first page is dated in the future: no usable date
  await w.poll(0);
  w.blank(() => true);
  await w.poll(2 * MIN);
  w.blank(() => false);
  w.drop((r) => r.n <= 150);
  await w.poll(4 * MIN);
  assert.ok(w.texts().length <= 10, 'no more than the short page');
});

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

for (const name of ['bazarr', 'sabnzbd', 'tautulli'])
  for (const [burst, removed] of [
    [99, 45],
    [45, 45],
  ])
    test(`${name}: ${removed} rows of a burst of ${burst} removed again: nothing prints twice`, async (t) => {
      const w = setup(t, SOURCES[name]);
      await w.poll(0);
      w.add(burst, 60 * MIN);
      assert.deepEqual(await w.poll(60 * MIN), range(151, 150 + burst));
      assert.deepEqual(await w.poll(62 * MIN), []); // a short page again: what it does not list must stay known
      w.drop((r) => r.n <= 150 + burst - removed); // Sonarr and Radarr clear what they imported
      assert.deepEqual(await w.poll(64 * MIN), []);
    });

for (const name of ['bazarr', 'sabnzbd', 'tautulli']) {
  const s = SOURCES[name];
  const below = CATCH_UP_ROWS - s.short; // rows under the short page that the first poll remembers

  for (const removed of [3, s.short, below])
    test(`${name}: the newest ${removed} rows deleted: the older ones that move up are not new`, async (t) => {
      const w = setup(t, s);
      await w.poll(0);
      w.drop((r) => r.n <= 150 - removed);
      assert.deepEqual(await w.poll(2 * MIN), []);
      assert.deepEqual(w.sizes, [s.short], 'no extra request after the first poll');
      w.add(1, 4 * MIN, MIN);
      assert.deepEqual(await w.poll(4 * MIN), [151]);
      assert.deepEqual(await w.poll(6 * MIN), []);
    });

  test(`${name}: deletions little by little, with new rows in between: only the new rows print`, async (t) => {
    const w = setup(t, s);
    await w.poll(0);
    for (let i = 1; i <= 7; i++) {
      w.drop((r) => r.n <= 150 - i * 10);
      w.add(2, i * 2 * MIN, MIN);
      assert.deepEqual(await w.poll(i * 2 * MIN), [149 + 2 * i, 150 + 2 * i]);
    }
  });

  test(`${name}: a new row dated among the old ones that moved up still prints`, async (t) => {
    const w = setup(t, s);
    await w.poll(0);
    w.drop((r) => r.n <= 150 - s.short);
    w.add(1, -(s.short + 2) * MIN, MIN); // older than everything on the page last read
    assert.deepEqual(await w.poll(2 * MIN), [151]);
  });

  test(`${name}: more deleted than is remembered: new rows still print`, async (t) => {
    const w = setup(t, s);
    await w.poll(0);
    w.drop((r) => r.n <= 20);
    w.add(1, 2 * MIN, MIN);
    assert.ok((await w.poll(2 * MIN)).includes(151));
  });

  test(`${name}: an old row that comes back with a new date prints`, async (t) => {
    const w = setup(t, s);
    await w.poll(0);
    // a retried download: same id, listed below the first page until now
    w.redate(100, 2 * MIN);
    assert.deepEqual(await w.poll(2 * MIN), [100]);
  });

  test(`${name}: deletions while the long page fails: old rows stay old, new ones print`, async (t) => {
    const w = setup(t, s);
    await w.poll(0);
    w.refuse((size) => size > s.short);
    w.add(s.short, 2 * MIN, MIN);
    assert.deepEqual(await w.poll(2 * MIN), []);
    w.drop((r) => r.n > 150 && r.n <= 153); // the rest was read already, and is held
    w.drop((r) => r.n <= 130 || r.n > 150);
    // sorted: Tautulli's lines carry no time, and what was held comes last
    assert.deepEqual((await w.poll(4 * MIN)).sort(), range(151, 150 + s.short));
    assert.deepEqual(await w.poll(6 * MIN), []);
  });

  test(`${name}: a first poll that cannot get the long page does with the short one`, async (t) => {
    const w = setup(t, s);
    w.refuse((size) => size > s.short);
    await w.poll(0);
    w.add(2, 2 * MIN, MIN);
    assert.deepEqual(await w.poll(2 * MIN), [151, 152]);
    assert.deepEqual(w.sizes, [s.short]);
  });

  for (const [what, spoil] of Object.entries({
    'a null row': (rows: unknown[]) => rows.with(-1, null),
    'no list': (rows: unknown[]) => ({ ...rows }),
  }))
    test(`${name}: a first poll whose long page has ${what} does with the short one`, async (t) => {
      let bad = true;
      const body = (rows: Row[]) =>
        JSON.parse(JSON.stringify(s.body(rows)), (_, v) =>
          bad && Array.isArray(v) && v.length === CATCH_UP_ROWS ? spoil(v) : v,
        );
      const w = setup(t, { ...s, body });
      await w.poll(0);
      assert.deepEqual(w.sizes, [s.short, CATCH_UP_ROWS]);
      bad = false;
      w.add(2, 2 * MIN, MIN);
      assert.deepEqual(await w.poll(2 * MIN), [151, 152]);
      assert.deepEqual(w.sizes, [s.short]);
    });

  // 'late': the short page alone takes longer than the poll can wait for the long one.
  for (const [what, shortMs] of Object.entries({ prompt: 0, slow: 200, late: 420 }))
    test(`${name}: short interval, ${what} short page, hanging long one: the first poll is in before its cut-off`, async (t) => {
      const rows = range(1, 150).map((n) => ({ n, t: Date.now() - n * MIN }));
      t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
        const u = new URL(url);
        if (!s.history(u)) return Response.json(s.other(u));
        const size = Number(u.searchParams.get(s.size));
        if (size > s.short)
          return new Promise<Response>((_, no) =>
            init.signal?.addEventListener('abort', () => no(new Error('aborted'))),
          );
        await new Promise((done) => setTimeout(done, shortMs));
        return Response.json(s.body(rows.slice(0, size)));
      });
      // the poller allows a poll one interval
      const { entities } = await s.make(500).poll(AbortSignal.timeout(500));
      assert.ok(entities?.length);
    });

  test(`${name}: a row added between the first poll's two requests prints on the next poll`, async (t) => {
    const w = setup(t, s);
    w.refuse((size) => {
      if (size > s.short) w.add(1, MIN, MIN);
      return false;
    });
    await w.poll(0);
    w.refuse(() => false);
    assert.deepEqual(await w.poll(2 * MIN), [151]);
  });
}

for (const type of ['show', 'season', 'artist', 'album'])
  test(`tautulli: an old ${type} listed again for something new in it prints, also with its old date`, async (t) => {
    const s = SOURCES.tautulli;
    const body = (rows: Row[]) => ({
      response: {
        result: 'success',
        data: {
          recently_added: rows.map((r) => ({
            rating_key: `${r.n}`,
            media_type: r.n === 100 ? type : 'movie',
            title: `#${r.n}`,
            added_at: `${Math.round(r.t / 1000)}`,
          })),
        },
      },
    });
    const w = setup(t, { ...s, body });
    await w.poll(0);
    w.relist(100, 2 * MIN);
    assert.deepEqual(await w.poll(2 * MIN), [100]);
    assert.deepEqual(await w.poll(4 * MIN), []);
  });

test('NewestRows: a first poll does not wait long for the rows under its page', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = new NewestRows<number>((n) => n, String);
  let rows: number[] | undefined;
  const reading = h.read(
    (n) => (n === 2 ? Promise.resolve([9, 8]) : new Promise(() => {})),
    2,
    undefined,
    new AbortController().signal,
  );
  void reading.then((r) => {
    rows = r?.rows;
  });
  const settle = () => new Promise((done) => setImmediate(done));
  await settle(); // the long page has been asked for
  assert.equal(rows, undefined);
  t.mock.timers.tick(BELOW_WAIT_MS);
  await settle();
  assert.deepEqual(rows, [9, 8]);
});

test('tautulli: after an empty first answer, what lies below the page is not taken for old', async (t) => {
  const w = setup(t, SOURCES.tautulli);
  w.blank(() => true);
  await w.poll(0);
  w.blank(() => false);
  w.add(30, 2 * MIN, MIN); // more than the page, and all of it new
  assert.deepEqual(await w.poll(2 * MIN), range(171, 180));
  w.drop((r) => r.n <= 170);
  assert.deepEqual(await w.poll(4 * MIN), range(161, 170));
});

test('sabnzbd: a first poll that fails after its history was read is done again in full', async (t) => {
  const w = setup(t, SOURCES.sabnzbd);
  w.failOther(true);
  await assert.rejects(w.poll(0));
  w.failOther(false);
  w.add(5, 2 * MIN, MIN);
  await w.poll(2 * MIN);
  w.drop((r) => r.n <= 130);
  assert.deepEqual(await w.poll(4 * MIN), []);
});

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

test('tautulli: what is added to an empty library prints, also as its first items', async (t) => {
  const w = setup(t, SOURCES.tautulli);
  w.drop(() => false);
  assert.deepEqual(await w.poll(0), []);
  w.add(3, 2 * MIN, MIN);
  assert.deepEqual(await w.poll(2 * MIN), [151, 152, 153]);
});

for (const name of ['bazarr', 'sabnzbd', 'tautulli']) {
  test(`${name}: rows without a usable date: never more than the short page, and old ones stay old`, async (t) => {
    const s = SOURCES[name];
    const undated = (rows: Row[]) =>
      JSON.parse(
        JSON.stringify(s.body(rows)).replace(/"(parsed_timestamp|completed|added_at)":("[^"]*"|\d+)/g, '"$1":""'),
      );
    const w = setup(t, { ...s, body: undated });
    await w.poll(0);
    w.add(s.short + 2, 60 * MIN);
    // no date, no order to print in
    assert.deepEqual((await w.poll(60 * MIN)).sort(), range(153, 152 + s.short));
    assert.deepEqual(await w.poll(62 * MIN), []);
    assert.deepEqual(w.sizes, [s.short]);
  });

  test(`${name}: old rows dated in the same second as the last one read are not new`, async (t) => {
    const s = SOURCES[name];
    const w = setup(t, s);
    w.drop(() => false);
    w.add(60, 0, 0); // a bulk import
    await w.poll(0);
    w.add(30, 60 * MIN);
    assert.deepEqual(await w.poll(60 * MIN), range(211, 240));
  });
}

test('bazarr: two lists at their own pace, with rows that print nothing', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: T0 });
  const row = (id: string, action: number, ms: number) => ({
    action,
    title: id,
    subs_id: id,
    parsed_timestamp: bazarrTime(ms),
  });
  const data: Record<string, object[]> = {
    movies: range(1, 60).map((n) => row(`oldm${n}`, 1, T0 - n * MIN)),
    // twelve deletions in one second on top
    episodes: [
      ...range(1, 12).map((n) => row(`del${n}`, 0, T0)),
      ...range(1, 60).map((n) => row(`olde${n}`, 1, T0 - n * MIN)),
    ],
  };
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const u = new URL(url);
    const kind = /^\/api\/(movies|episodes)\/history$/.exec(u.pathname)?.[1];
    if (!kind) return Response.json({});
    const n = Number(u.searchParams.get('length'));
    asked.push(`${kind} ${n}`);
    return Response.json({ data: data[kind].slice(0, n) });
  });
  const a = arr('bazarr');
  const lines: string[] = [];
  a.start?.((e) => lines.push(e.text));
  const poll = async (offset: number) => {
    t.mock.timers.setTime(T0 + offset);
    lines.length = 0;
    asked.length = 0;
    await a.poll(new AbortController().signal);
    return lines.map((l) => l.replace('subtitle downloaded: ', ''));
  };
  await poll(0);
  assert.deepEqual(await poll(MIN), []);
  assert.deepEqual(asked.sort(), ['episodes 10', 'movies 10'], 'nothing new, nothing more asked for');
  // The episode list moves on first; the movies that follow are older than its newest row.
  data.episodes.unshift(row('late', 1, T0 + 50 * MIN));
  assert.deepEqual(await poll(50 * MIN), ['late']);
  data.movies.unshift(...range(1, 30).map((n) => row(`newm${n}`, n % 2, T0 + 40 * MIN - n * MIN)));
  assert.deepEqual(
    await poll(60 * MIN),
    range(1, 30)
      .filter((n) => n % 2)
      .map((n) => `newm${n}`)
      .reverse(),
  );
  assert.deepEqual(asked.sort(), ['episodes 10', 'movies 10', 'movies 100']);
});

for (const [name, digest] of [
  ['sabnzbd', 'sabnzbd: 45 downloaded in the last hour'],
  ['radarr', 'radarr: 45 grabbed in the last hour'],
]) {
  test(`${name}: the hourly digest waits for a poll that could read the history`, async (t) => {
    const s = SOURCES[name];
    const w = setup(t, s);
    await w.poll(0);
    w.add(45, 61 * MIN, 50 * MIN);
    w.refuse((size) => size > s.short);
    await w.poll(61 * MIN);
    assert.deepEqual(w.texts(), []);
    w.refuse(() => false);
    await w.poll(62 * MIN);
    assert.ok(w.texts().includes(digest));
  });
}

for (const [name, digest] of [
  ['sabnzbd', 'sabnzbd: 45 downloaded in the last hour'],
  ['radarr', 'radarr: 45 grabbed in the last hour'],
]) {
  test(`${name}: the hourly digest counts the whole hour, not just the newest page`, async (t) => {
    const w = setup(t, SOURCES[name]);
    await w.poll(0);
    const said: string[] = [];
    // One a minute, each printed as it lands: no poll ever needs more than the short page.
    for (let m = 1; m <= 65; m++) {
      if (m > 10 && m <= 55) w.add(1, m * MIN, MIN);
      await w.poll(m * MIN);
      said.push(...w.texts().filter((l) => l.endsWith('in the last hour')));
    }
    assert.deepEqual(said, [digest]);
    // Next hour: what the first digest counted is over an hour old by now.
    said.length = 0;
    w.add(2, 118 * MIN, MIN);
    for (let m = 118; m <= 125; m++) {
      await w.poll(m * MIN);
      said.push(...w.texts().filter((l) => l.endsWith('in the last hour')));
    }
    assert.deepEqual(said, [digest.replace('45', '2')]);
  });
}

/** The digests of minutes 30 to 95, with a download every minute after the first of them. */
async function digestsFrom30(w: ReturnType<typeof setup>): Promise<string[]> {
  const said: string[] = [];
  for (let m = 30; m <= 95; m++) {
    if (m > 30) w.add(1, m * MIN, MIN);
    await w.poll(m * MIN);
    said.push(...w.texts().filter((l) => l.endsWith('in the last hour')));
  }
  return said;
}

test('sabnzbd: the first digest comes an hour after the first good poll', async (t) => {
  const w = setup(t, SOURCES.sabnzbd);
  w.failOther(true);
  // Under an hour: after a longer outage a digest hour that began too early is over at the first good poll, unnoticed.
  for (let m = 0; m < 30; m += 5) await assert.rejects(w.poll(m * MIN));
  w.failOther(false);
  assert.deepEqual(await digestsFrom30(w), ['sabnzbd: 60 downloaded in the last hour']);
});

test('sabnzbd: answers without a history in them do not start the first digest hour', async (t) => {
  const w = setup(t, SOURCES.sabnzbd);
  w.noBody(true);
  for (let m = 0; m < 30; m += 5) await w.poll(m * MIN);
  w.noBody(false);
  assert.deepEqual(await digestsFrom30(w), ['sabnzbd: 60 downloaded in the last hour']);
});

test('sabnzbd: a clock that runs ahead does not lose the downloads that left the page before their time', async (t) => {
  const w = setup(t, SOURCES.sabnzbd);
  await w.poll(0);
  const said: string[] = [];
  // 60 downloads in ten minutes, dated five minutes ahead: many are off the page before the clock gets there.
  for (let m = 1; m <= 125; m++) {
    if (m > 20 && m <= 30) w.add(6, (m + 5) * MIN, MIN);
    await w.poll(m * MIN);
    said.push(...w.texts().filter((l) => l.endsWith('in the last hour')));
  }
  assert.deepEqual(said, ['sabnzbd: 60 downloaded in the last hour']);
});

test('LastHour: rows dated in the future are not counted hour after hour', () => {
  const hour = new LastHour<{ id: number; t?: number }>(
    (r) => r.id,
    (r) => r.t,
  );
  const rows = [{ id: 1, t: T0 }, { id: 2, t: T0 + 180 * MIN }, { id: 3 }, { id: 4, t: T0 - 60 * MIN }];
  assert.deepEqual(hour.add(rows, T0), [rows[0]]);
  assert.deepEqual(hour.add([], T0 + 60 * MIN), []);
  assert.deepEqual(hour.add([], T0 + 180 * MIN), [rows[1]], 'counted once its time has come');
  assert.deepEqual(hour.add([], T0 + 240 * MIN), []);
});

test('sabnzbd: a long page that hangs does not take the poll with it', async (t) => {
  const s = SOURCES.sabnzbd;
  const w = setup(t, s);
  await w.poll(0);
  w.add(45, 60 * MIN);
  w.hang((size) => size > s.short);
  assert.deepEqual(await w.poll(60 * MIN), [], 'resolves on its own; the outer signal never fires');
  w.hang(() => false);
  assert.deepEqual(await w.poll(62 * MIN), range(151, 195));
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
  assert.deepEqual(await poll(MIN), [], 'the 60 old ones behind them are not new');
  slots = () => [
    ...range(1, 25)
      .map((n) => slot(`busy${n}`, 'Completed', T0 + MIN + n * 1000))
      .reverse(),
    ...old,
  ];
  assert.deepEqual(
    await poll(2 * MIN),
    range(1, 25).map((n) => `busy${n}`),
    'all of them once finished, more than a short page',
  );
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
    new NewestRows<number>((n) => n).read(page, 2, () => false, ctl.signal),
    /timed out/,
  );
});

test('NewestRows: the long page never offers less than the short one would have', async () => {
  const page = async (n: number) => range(1, 200).slice(0, n);
  // 1 and 2 cannot be told from old rows, but the short page would have offered them as well.
  const r = await new NewestRows<number>((n) => n).read(page, 3, (n) => n !== 3, new AbortController().signal);
  assert.deepEqual(r?.fresh, [1, 2, 3]);
});

test('tautulli: when the memory is full, the oldest items are forgotten first', () => {
  const items = (from: number, to: number) =>
    range(from, to)
      .map((n) => ({ rating_key: `${n}` }))
      .reverse(); // newest first
  const { seen } = recentEvents(new Set(), items(1, RECENT_SEEN_MAX), false);
  const next = recentEvents(seen, items(RECENT_SEEN_MAX + 1, RECENT_SEEN_MAX + 10), false).seen;
  assert.equal(next.size, RECENT_SEEN_MAX);
  assert.ok(!next.has('10') && next.has('11') && next.has(`${RECENT_SEEN_MAX}`));
});
