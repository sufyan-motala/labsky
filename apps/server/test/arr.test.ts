import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { arrEnabled, createArrAdapter } from '../src/adapters/arr.ts';
import {
  bazarrEvents,
  healthIssues,
  historyEvents,
  mapBazarr,
  mapProwlarr,
  mapRadarrSonarr,
  mapSeerr,
  maxId,
  seerrEvents,
} from '../src/adapters/arr-map.ts';
import { config } from '../src/config.ts';

const fx = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/arr/${n}`, import.meta.url), 'utf8'));

test('arr: radarr/sonarr entity is a weak service with app/svc keys', () => {
  const e = mapRadarrSonarr('radarr', {
    queue: { totalRecords: 2 },
    health: [],
    missing: { totalRecords: 5 },
    library: 40,
  });
  assert.equal(e.id, 'arr:radarr');
  assert.equal(e.kind, 'service');
  assert.equal(e.weak, true);
  assert.deepEqual(e.keys, ['app:radarr', 'svc:radarr']);
  assert.equal(e.status, 'ok');
  assert.deepEqual(e.metrics, { queue: 2, missing: 5, health: 0, library: 40 });
  assert.equal(e.detail, '2 in queue · 5 missing');
});

test('arr: health warnings/errors warn, notices do not', () => {
  assert.equal(healthIssues([{ type: 'notice' }, { type: 'ok' }]), 0);
  const e = mapRadarrSonarr('sonarr', {
    queue: {},
    health: [{ type: 'warning', message: 'secret host' }, { type: 'error' }],
    missing: {},
    library: 1,
  });
  assert.equal(e.status, 'warn');
  assert.equal(e.metrics?.health, 2);
  assert.ok(!e.detail?.includes('secret'));
});

test('arr: prowlarr counts failing enabled indexers; all failing warns', () => {
  const idx = fx('prowlarr-indexers.json');
  const now = Date.parse('2026-01-03T00:00:00Z');
  const future = '2026-01-04T00:00:00Z';
  const past = '2026-01-02T00:00:00Z';
  const some = mapProwlarr(
    idx,
    [
      { indexerId: 1, disabledTill: future },
      { indexerId: 3, disabledTill: future },
    ],
    [],
    now,
  );
  assert.deepEqual(some.metrics, { indexers: 2, indexersDown: 1, health: 0 });
  assert.equal(some.status, 'ok');
  assert.equal(some.detail, '1/2 indexers healthy');
  assert.equal(mapProwlarr(idx, [{ indexerId: 1, disabledTill: past }], [], now).metrics?.indexersDown, 0);
  const all = mapProwlarr(
    idx,
    [
      { indexerId: 1, disabledTill: future },
      { indexerId: 2, disabledTill: future },
    ],
    [],
    now,
  );
  assert.equal(all.status, 'warn');
});

test('arr: bazarr and seerr metrics', () => {
  const b = mapBazarr({ episodes: 71, movies: 8, status: 0 });
  assert.deepEqual(b.metrics, { missing: 79, health: 0 });
  assert.equal(mapBazarr({ status: 2 }).status, 'warn');
  const s = mapSeerr(fx('seerr-count.json'));
  assert.deepEqual(s.metrics, { pendingRequests: 1, requests: 9, approved: 3 });
  assert.equal(s.detail, '1 pending · 9 total');
});

test('arr: first poll seeds the newest few; later only newer ids; generic text by default', () => {
  const rows = fx('radarr-history.json').records;
  assert.ok(historyEvents('radarr', undefined, rows, false).length <= 3, 'a seed is at most 3 lines');
  assert.equal(maxId(rows), 103);
  const ev = historyEvents('radarr', 101, rows, false);
  assert.deepEqual(
    ev.map((e) => e.text),
    ['movie grabbed', 'movie imported'],
  );
  assert.equal(ev[0].target, 'arr:radarr');
  assert.deepEqual(historyEvents('radarr', 103, rows, false), []);
  const ep = historyEvents('sonarr', 0, fx('sonarr-history.json').records, false);
  assert.deepEqual(
    ep.map((e) => e.text),
    ['episode grabbed', 'episode imported'],
  );
});

test('arr: titles appear only with showTitles', () => {
  const rows = fx('sonarr-history.json').records;
  const shown = historyEvents('sonarr', 0, rows, true).map((e) => e.text);
  assert.deepEqual(shown, ['episode grabbed: Example Show S02E04', 'episode imported: Example Show S02E05']);
  for (const t of historyEvents('sonarr', 0, rows, false).map((e) => e.text)) assert.ok(!t.includes('Example'));
});

test('arr: bazarr history events dedupe and respect privacy', () => {
  const rows = fx('bazarr-history.json').data;
  const first = bazarrEvents(undefined, rows, false);
  assert.ok(first.events.length <= 3, 'first poll seeds');
  assert.equal(first.seen.size, 2); // action 2 (manual upload) ignored
  const again = bazarrEvents(first.seen, rows, false);
  assert.deepEqual(again.events, []);
});

test('arr: bazarr rows unseen after the first poll produce lines', () => {
  const rows = fx('bazarr-history.json').data;
  const r = bazarrEvents(new Set(), rows, false);
  assert.deepEqual(
    r.events.map((e) => e.text),
    ['subtitle downloaded', 'subtitle upgraded'],
  );
  assert.deepEqual(
    bazarrEvents(new Set(), rows, true).events.map((e) => e.text),
    ['subtitle downloaded: Example Movie', 'subtitle upgraded: Example Movie'],
  );
});

test('arr: seerr request lines hide people by default', () => {
  const rows = fx('seerr-requests.json').results;
  assert.ok(seerrEvents(undefined, rows, true).length <= 3);
  assert.deepEqual(
    seerrEvents(10, rows, false).map((e) => e.text),
    ['new media request', 'new media request'],
  );
  assert.deepEqual(
    seerrEvents(11, rows, true).map((e) => e.text),
    ['new show request from Alex Example'],
  );
});

test('arr: enabled only with url+key', () => {
  const none = {
    ...config.arr,
    radarr: { url: 'http://x', apiKey: '' },
    sonarr: { url: '', apiKey: '' },
    prowlarr: { url: '', apiKey: '' },
    bazarr: { url: '', apiKey: '' },
    seerr: { url: '', apiKey: '' },
  };
  assert.equal(arrEnabled(none), false);
  assert.equal(arrEnabled({ ...none, seerr: { url: 'http://y', apiKey: 'k' } }), true);
});

// ---- adapter against a fake server -----------------------------------------------------------------------------
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

async function withServer(
  handler: (url: string, key: string | undefined) => unknown,
  fn: (base: string) => Promise<void>,
) {
  const srv = createServer((req, res) => {
    const key = (req.headers['x-api-key'] as string | undefined) ?? undefined;
    const body = handler(req.url ?? '', key);
    if (body === undefined) {
      res.statusCode = 500;
      res.end();
    } else {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(body));
    }
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try {
    await fn(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`);
  } finally {
    srv.close();
  }
}

const blank = { url: '', apiKey: '' };

test('arr adapter: dead app keeps others; all dead throws; seerr events after first poll', async () => {
  let requests = fx('seerr-requests.json').results.slice(1);
  await withServer(
    (url, key) => {
      if (key !== 'k') return undefined;
      if (url.startsWith('/api/v1/request/count')) return fx('seerr-count.json');
      if (url.startsWith('/api/v1/request?')) return { results: requests };
      return undefined;
    },
    async (base) => {
      const cfg = {
        ...config.arr,
        radarr: { url: base, apiKey: 'k' },
        sonarr: blank,
        prowlarr: blank,
        bazarr: blank,
        seerr: { url: base, apiKey: 'k' },
        showTitles: false,
      };
      const a = createArrAdapter(cfg);
      const lines: string[] = [];
      a.start?.((e) => lines.push(e.text));
      const sig = new AbortController().signal;
      const r1 = await a.poll(sig); // radarr 500s, seerr ok
      assert.deepEqual(
        r1.entities.map((e) => e.id),
        ['arr:seerr'],
      );
      assert.deepEqual(lines, []);
      requests = fx('seerr-requests.json').results;
      await a.poll(sig);
      assert.deepEqual(lines, ['new media request']);
      const bad = createArrAdapter({ ...cfg, seerr: { url: base, apiKey: 'wrong' }, radarr: blank });
      await assert.rejects(bad.poll(sig), /seerr: HTTP 500/);
    },
  );
});

test('arr adapter: a previously good app that dies stays as a down body', async () => {
  let up = true;
  await withServer(
    () => (up ? fx('seerr-count.json') : undefined),
    async (base) => {
      const a = createArrAdapter({
        ...config.arr,
        radarr: blank,
        sonarr: blank,
        prowlarr: blank,
        bazarr: blank,
        seerr: { url: base, apiKey: 'k' },
      });
      const sig = new AbortController().signal;
      assert.equal((await a.poll(sig)).entities[0].status, 'ok');
      up = false;
      await assert.rejects(a.poll(sig)); // only app -> all failed -> throw (last-good is kept by the poller)
    },
  );
});

test('arr: a history row without a numeric id cannot poison the cursor with NaN', () => {
  assert.equal(maxId([{ id: 5 }, { id: undefined as unknown as number }, { id: 9 }]), 9);
});
