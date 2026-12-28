// An unusable row in a required list fails the poll, so the last good picture and the read markers stay. Skipping the row
// would read as news: a down host as healthy, a stack as removed, a history page as the last one.
import { type TestContext, test } from 'node:test';
import assert from 'node:assert/strict';
import { createArrAdapter } from '../src/adapters/arr.ts';
import { komodoAdapter } from '../src/adapters/komodo.ts';
import { createPrometheusAdapter } from '../src/adapters/prometheus.ts';
import { sabnzbdAdapter } from '../src/adapters/sabnzbd.ts';
import type { Adapter } from '../src/adapters/types.ts';
import { wireguardAdapter } from '../src/adapters/wireguard.ts';

const intervalMs = 10_000;
const url = 'http://app.test';

/** `answer(url + body)` is the JSON body. */
function serve(t: TestContext, answer: (req: string) => unknown) {
  t.mock.method(globalThis, 'fetch', async (u: string, init: RequestInit) => {
    return new Response(JSON.stringify(answer(`${decodeURIComponent(u)} ${init.body ?? ''}`)));
  });
}
const poll = async (a: Adapter) => (await a.poll(new AbortController().signal)).entities;
function listen(a: Adapter): string[] {
  const lines: string[] = [];
  a.start?.((e) => lines.push(e.text));
  return lines;
}

test('prometheus: a bad row among the down targets does not turn a dead host green', async (t) => {
  const target = (n: number) => ({ metric: { job: 'node', instance: `10.0.0.${n}:9100` }, value: [1, '0'] });
  const info = [2, 3].map((n) => ({ metric: { ...target(n).metric, nodename: `h${n}` }, value: [1, '1'] }));
  let down: unknown[] = [target(2), target(3)];
  serve(t, (req) => {
    const q = new URLSearchParams(req.slice(req.indexOf(' ') + 1)).get('query') ?? '';
    const result = q.includes('node_uname_info') ? info : /^up\b/.test(q) ? down : [];
    return { status: 'success', data: { resultType: 'vector', result } };
  });
  const a = createPrometheusAdapter({ url, intervalMs });
  const lines = listen(a);
  const status = async () => (await poll(a)).filter((e) => e.kind === 'host').map((e) => `${e.label}:${e.status}`);
  assert.deepEqual(await status(), ['h2:down', 'h3:down']);
  for (const bad of [null, {}]) {
    down = [target(2), bad];
    await assert.rejects(poll(a));
  }
  down = [target(2), target(3)];
  assert.deepEqual(await status(), ['h2:down', 'h3:down']);
  assert.deepEqual(
    lines.filter((l) => l.includes('back up')),
    [],
  );
});

test('komodo: a bad stack or server row fails the poll, and old news is not repeated after it', async (t) => {
  const web = {
    id: '1',
    name: 'web',
    info: { state: 'running', services: [{ service: 'a', update_available: true }] },
  };
  const db = { id: '2', name: 'db', info: { state: 'dead' } };
  let stacks: unknown[] = [db];
  let servers: unknown[] = [];
  serve(t, (req) => (req.includes('"ListStacks"') ? stacks : req.includes('"ListServers"') ? servers : []));
  const a = komodoAdapter({ url, apiKey: 'k', apiSecret: 's', hosts: '', intervalMs });
  const lines = listen(a);
  await poll(a);
  stacks = [web, db];
  await poll(a);
  assert.equal(lines.filter((l) => l.includes('update available')).length, 1);
  for (const bad of [null, {}]) {
    stacks = [bad, db];
    await assert.rejects(poll(a));
    stacks = [web, db];
    servers = [bad];
    await assert.rejects(poll(a));
    servers = [];
  }
  assert.equal((await poll(a)).length, 2);
  assert.equal(lines.filter((l) => l.includes('update available')).length, 1);
});

type Arr = Parameters<typeof createArrAdapter>[0];
const off = { url: '', apiKey: '' };
const arr = (app: 'radarr' | 'prowlarr' | 'bazarr' | 'seerr') =>
  createArrAdapter({
    ...{ radarr: off, sonarr: off, prowlarr: off, bazarr: off, seerr: off },
    [app]: { url, apiKey: 'k' },
    showTitles: false,
    intervalMs,
  } as Arr);

/** The newest `n` of `all`, the row at `bad` (if any) replaced by null. */
const page = (all: unknown[], n: number, bad: number) => all.slice(0, n).map((r, i) => (i === bad ? null : r));
const pageSize = (req: string) => Number(/(?:pageSize|length|take|limit)=(\d+)/.exec(req)?.[1]);

// What 60 new records look like in each history, and how the app is asked for it.
const recent = (id: number) => new Date(Date.now() - (1000 - id) * 1000);
const histories: Record<
  string,
  { make: () => Adapter; row: (id: number) => unknown; wrap: (p: unknown[]) => unknown }
> = {
  radarr: {
    make: () => arr('radarr'),
    row: (id) => ({ id, eventType: 'grabbed', date: recent(id).toISOString() }),
    wrap: (records) => ({ records }),
  },
  seerr: {
    make: () => arr('seerr'),
    row: (id) => ({ id, status: 1, type: 'movie', createdAt: recent(id).toISOString() }),
    wrap: (results) => ({ results }),
  },
  sabnzbd: {
    make: () => sabnzbdAdapter({ url, apiKey: 'k', showNames: false, intervalMs }),
    row: (id) => ({ nzo_id: `n${id}`, status: 'Completed', completed: Math.floor(recent(id).getTime() / 1000) }),
    wrap: (slots) => ({ history: { slots } }),
  },
};
for (const [name, { make, row, wrap }] of Object.entries(histories))
  for (const bad of [0, 5])
    test(`${name}: a bad history row (${bad}) loses no lines`, async (t) => {
      let newest = 100;
      let hole = -1;
      serve(t, (req) => {
        if (req.includes('mode=queue')) return { queue: { noofslots: 0 } };
        if (/\/history\?|mode=history|\/request\?/.test(req)) {
          const all = Array.from({ length: newest }, (_, i) => row(newest - i));
          return wrap(page(all, pageSize(req), hole));
        }
        return /\/(health|movie)/.test(req) ? [] : { totalRecords: 0 };
      });
      const a = make();
      await poll(a);
      const lines = listen(a);
      newest = 160;
      hole = bad;
      await assert.rejects(poll(a));
      assert.equal(lines.length, 0);
      hole = -1;
      await poll(a);
      assert.equal(lines.filter((l) => !/last hour/.test(l)).length, 60);
    });

test('radarr, prowlarr: a bad row in a list that carries warnings fails the poll', async (t) => {
  for (const [app, part] of [
    ['radarr', '/health'],
    ['prowlarr', '/health'],
    ['prowlarr', '/indexerstatus'],
    ['prowlarr', '/indexer '],
  ] as const) {
    let rows: unknown[] = [];
    serve(t, (req) => {
      if (req.includes(part)) return rows;
      return /\/(health|movie|indexer|indexerstatus) /.test(req) ? [] : { totalRecords: 0, records: [] };
    });
    const a = arr(app);
    assert.equal((await poll(a))[0].status, 'ok');
    rows = [null, { id: 1 }];
    // One app of several: its body is dimmed, or the poll fails when there is no other.
    await assert.rejects(poll(a), (e) => e instanceof Error, `${app} ${part}`);
    t.mock.restoreAll();
  }
});

test('wireguard: a bad peer row fails the poll, and nobody "connects" again after it', async (t) => {
  const phone = { id: 1, name: 'phone', latestHandshakeAt: new Date().toISOString() };
  let clients: unknown[] = [phone];
  serve(t, () => ({ clients }));
  const a = wireguardAdapter({ url, user: '', password: '', apiKey: '', showNames: false, intervalMs });
  const lines = listen(a);
  await poll(a);
  clients = [null, { id: 2, name: 'tablet' }];
  await assert.rejects(poll(a));
  clients = [phone];
  await poll(a);
  assert.deepEqual(lines, []);
});
