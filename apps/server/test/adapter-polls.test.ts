// Poll-path tests for the HTTP adapters: recorded-style fixtures behind a stubbed fetch (no live calls), plus the
// failure shapes a real source produces (HTTP errors, bad keys answered with 200, HTML instead of JSON, timeouts)
// and the rule that no error text ever carries a URL or API key.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Config } from '../src/config.ts';
import type { NewEvent } from '../src/store.ts';
import { Store } from '../src/store.ts';
import { Poller } from '../src/poller.ts';
import { dockerAdapter } from '../src/adapters/docker.ts';
import { sabnzbdAdapter } from '../src/adapters/sabnzbd.ts';
import { scrutinyAdapter } from '../src/adapters/scrutiny.ts';

const raw = (p: string) => readFileSync(new URL(`./fixtures/${p}`, import.meta.url), 'utf8');
const json = (body: string | object, status = 200) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
const sig = () => new AbortController().signal;
const KEY = 'k3y-not-a-real-secret';

type Handler = (url: URL) => Response | Promise<Response>;
/** Replace global fetch for one test; returns the requested URLs. Restored by node:test mock reset. */
function stubFetch(t: { after: (fn: () => void) => void }, handler: Handler) {
  const urls: URL[] = [];
  const m = mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const u = new URL(String(input));
    urls.push(u);
    return handler(u);
  });
  t.after(() => m.mock.restore());
  return urls;
}
const netError = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: { code } });

// ---------- SABnzbd ----------
const sabCfg: Config['sabnzbd'] = {
  url: 'http://sab.example.test:8080/',
  apiKey: KEY,
  showNames: false,
  intervalMs: 10000,
};
const sabRoute =
  (queue: string, history: string): Handler =>
  (u) =>
    u.searchParams.get('mode') === 'queue' ? json(raw(`sabnzbd/${queue}`)) : json(raw(`sabnzbd/${history}`));

test('sabnzbd poll: queue + history fixtures -> one service, events once, key only in the request', async (t) => {
  const urls = stubFetch(t, sabRoute('queue-busy.json', 'history.json'));
  const a = sabnzbdAdapter(sabCfg);
  const events: NewEvent[] = [];
  a.start?.((e) => events.push(e));
  const r = await a.poll(sig());
  assert.equal(r.entities.length, 1);
  assert.equal(r.entities[0].id, 'sabnzbd:sabnzbd');
  assert.equal(r.entities[0].metrics?.queue, 3);
  assert.deepEqual(urls.map((u) => u.searchParams.get('mode')).sort(), ['history', 'queue']);
  assert.ok(urls.every((u) => u.searchParams.get('apikey') === KEY && u.pathname === '/api'));
  const first = events.length;
  assert.ok(first >= 1);
  assert.ok(events.every((e) => e.source === 'sabnzbd' && !JSON.stringify(e).includes(KEY)));
  await a.poll(sig());
  assert.equal(events.length, first, 'second poll of the same history repeats nothing');
  a.stop?.();
});

test('sabnzbd poll: failures throw short errors that never contain the key or URL', async () => {
  const cases: [string, Handler, RegExp][] = [
    [
      'bad key answered with HTTP 200',
      () => json({ status: false, error: 'API Key Incorrect' }),
      /^sabnzbd: API Key Incorrect$/,
    ],
    ['HTTP 500', () => json('boom', 500), /^sabnzbd: HTTP 500$/],
    [
      'HTML instead of JSON',
      () => new Response('<html>login</html>', { status: 200 }),
      /^sabnzbd: response is not JSON$/,
    ],
    ['200 without a queue', () => json({}), /^sabnzbd: no queue in response$/],
    ['connection refused', () => Promise.reject(netError('ECONNREFUSED')), /^sabnzbd: ECONNREFUSED$/],
    ['overlong upstream error is truncated', () => json({ status: false, error: 'x'.repeat(500) }), /^sabnzbd: x{80}$/],
  ];
  for (const [name, h, want] of cases) {
    const m = mock.method(globalThis, 'fetch', async (input: string | URL) => h(new URL(String(input))));
    try {
      await assert.rejects(sabnzbdAdapter(sabCfg).poll(sig()), (e: Error) => {
        assert.match(e.message, want, name);
        assert.ok(!e.message.includes(KEY) && !e.message.includes('example.test'), `${name}: no secret/URL`);
        return true;
      });
    } finally {
      m.mock.restore();
    }
  }
});

test('sabnzbd poll: an aborted poll reports a timeout, not the URL', async (t) => {
  stubFetch(t, () => Promise.reject(new Error('aborted')));
  const ctl = new AbortController();
  ctl.abort();
  await assert.rejects(sabnzbdAdapter(sabCfg).poll(ctl.signal), /^Error: sabnzbd: timed out$/);
});

test('sabnzbd poll: empty history still yields the service and no events', async (t) => {
  stubFetch(t, sabRoute('queue-idle.json', 'history-empty.json'));
  const a = sabnzbdAdapter(sabCfg);
  const events: NewEvent[] = [];
  a.start?.((e) => events.push(e));
  const r = await a.poll(sig());
  assert.equal(r.entities[0].detail, 'idle');
  assert.deepEqual(events, []);
});

// ---------- Scrutiny ----------
const scrCfg: Config['scrutiny'] = { url: 'http://scrutiny.example.test:8080', host: 'host-a', intervalMs: 60000 };

test('scrutiny poll: summary fixture -> disks parented to the configured host; hits /api/summary', async (t) => {
  const urls = stubFetch(t, () => json(raw('scrutiny/summary.json')));
  const r = await scrutinyAdapter(scrCfg).poll(sig());
  assert.deepEqual(
    urls.map((u) => u.pathname),
    ['/api/summary'],
  );
  assert.ok(r.entities.length > 0);
  for (const e of r.entities) {
    assert.equal(e.kind, 'disk');
    assert.equal(e.source, 'scrutiny');
  }
  assert.equal(new Set(r.entities.map((e) => e.id)).size, r.entities.length, 'ids unique');
  assert.doesNotMatch(JSON.stringify(r), /example\.test/);
});

test('scrutiny poll: no drives, or only drives without a WWN, give no disks instead of throwing', async () => {
  for (const body of [
    { data: { summary: {} } },
    { success: true, data: { summary: { u1: { device: { wwn: '' } } } } },
  ]) {
    const m = mock.method(globalThis, 'fetch', async () => json(body));
    try {
      const r = await scrutinyAdapter(scrCfg).poll(sig());
      assert.deepEqual(r.entities, [], JSON.stringify(body));
    } finally {
      m.mock.restore();
    }
  }
});

test('scrutiny poll: a 200 in the wrong shape fails instead of reading as no drives', async (t) => {
  let body = raw('scrutiny/summary.json');
  stubFetch(t, () => json(body));
  const a = scrutinyAdapter(scrCfg);
  const events: NewEvent[] = [];
  a.start?.((e) => events.push(e));
  await a.poll(sig());
  for (body of [
    'null',
    '[]',
    '{}',
    '{"success":true}',
    '{"data":{}}',
    '{"data":{"summary":null}}',
    '{"data":{"summary":[]}}',
    '{"data":{"summary":"x"}}',
    '{"data":{"summary":{"a":null}}}',
    '{"data":{"summary":{"a":{"device":{}}}}}',
  ]) {
    await assert.rejects(a.poll(sig()), /^Error: scrutiny: unexpected response shape$/, body);
  }
  body = '{"success":false}';
  await assert.rejects(a.poll(sig()), /^Error: scrutiny: API returned success=false$/);
  // The failures left the baseline alone: a drive that failed meanwhile is still announced.
  const later = JSON.parse(raw('scrutiny/summary.json'));
  const first = Object.keys(later.data.summary)[0];
  later.data.summary[first].device.device_status = 1;
  body = JSON.stringify(later);
  await a.poll(sig());
  assert.equal(events.length, 1);
});

test('scrutiny poll: an entry without a WWN costs only itself; a drive failing beside it is still announced', async (t) => {
  const smart = { temp: 30, collector_date: '2026-01-01T00:00:00Z' };
  const drive = (wwn: string, device_status: number) => ({ device: { wwn, device_status }, smart });
  let summary: Record<string, unknown> = { a: drive('0xa', 0), b: drive('0xb', 0) };
  stubFetch(t, () => json({ success: true, data: { summary } }));
  const a = scrutinyAdapter(scrCfg);
  const events: NewEvent[] = [];
  a.start?.((e) => events.push(e));
  await a.poll(sig());
  summary = { a: drive('0xa', 0), b: drive('0xb', 1), c: { device: {} }, d: null };
  const r = await a.poll(sig());
  assert.deepEqual(
    r.entities.map((e) => [e.id, e.status]),
    [
      ['scrutiny:disk/0xa', 'ok'],
      ['scrutiny:disk/0xb', 'crit'],
    ],
  );
  assert.deepEqual(
    events.map((e) => [e.level, e.target]),
    [['crit', 'scrutiny:disk/0xb']],
  );
});

test('scrutiny poll: HTTP errors and HTML name the source only', async (t) => {
  stubFetch(t, () => json('nope', 502));
  await assert.rejects(scrutinyAdapter(scrCfg).poll(sig()), /^Error: scrutiny: HTTP 502$/);
  mock.restoreAll();
  stubFetch(t, () => new Response('<html></html>', { status: 200 }));
  await assert.rejects(scrutinyAdapter(scrCfg).poll(sig()), /^Error: scrutiny: response is not JSON$/);
  mock.restoreAll();
  stubFetch(t, () => Promise.reject(netError('ENOTFOUND')));
  await assert.rejects(scrutinyAdapter(scrCfg).poll(sig()), (e: Error) => e.message === 'scrutiny: ENOTFOUND');
});

test('scrutiny poll: a drive turning failing then recovering emits one line each, nothing on the first poll', async (t) => {
  const base = JSON.parse(raw('scrutiny/summary.json'));
  const wwn = Object.keys(base.data.summary)[0];
  const set = (status: number) => {
    const c = structuredClone(base);
    c.data.summary[wwn].device.device_status = status;
    return c;
  };
  let body = set(0);
  stubFetch(t, () => json(body));
  const a = scrutinyAdapter(scrCfg);
  const events: NewEvent[] = [];
  a.start?.((e) => events.push(e));
  await a.poll(sig());
  assert.equal(events.length, 0, 'first poll is the baseline');
  body = set(2);
  await a.poll(sig());
  assert.equal(events.length, 1);
  assert.equal(events[0].level, 'crit');
  body = set(0);
  await a.poll(sig());
  assert.equal(events.length, 2);
  assert.match(events[1].text, /passes again/);
});

// ---------- Docker (tcp socket-proxy path, stubbed fetch) ----------
const dockCfg: Config['docker'] = {
  enabled: true,
  url: 'http://docker-proxy.example.test:2375',
  socket: '',
  intervalMs: 10000,
};
const dockRoute =
  (over: Record<string, Handler> = {}): Handler =>
  (u) => {
    for (const [prefix, h] of Object.entries(over)) if (u.pathname.startsWith(prefix)) return h(u);
    if (u.pathname === '/info') return json(raw('docker-info.json'));
    if (u.pathname === '/containers/json') return json(raw('docker-containers.json'));
    if (u.pathname.endsWith('/stats')) return json(raw('docker-stats-1.json'));
    return json('', 404);
  };

test('docker poll: info + containers + stats fixtures -> host, stacks and containers; GET only', async (t) => {
  const seen: string[] = [];
  const m = mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    assert.ok(!init?.method || init.method === 'GET', 'read-only');
    const u = new URL(String(input));
    seen.push(u.pathname);
    return dockRoute()(u);
  });
  t.after(() => m.mock.restore());
  const r = await dockerAdapter(dockCfg).poll(sig());
  const ids = r.entities.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(r.entities.some((e) => e.id === 'docker:box'));
  assert.equal(r.entities.length, 1 + 2 + 6, 'host + 2 compose stacks + 6 containers');
  // only running containers are asked for stats (a4 exited, a6 restarting)
  const statCalls = seen.filter((p) => p.endsWith('/stats')).sort();
  assert.deepEqual(statCalls, [
    '/containers/a1/stats',
    '/containers/a2/stats',
    '/containers/a3/stats',
    '/containers/a5/stats',
  ]);
});

test('docker poll: one container whose stats fail never fails the poll', async (t) => {
  stubFetch(
    t,
    dockRoute({
      '/containers/a2/stats': () => json('gone', 404),
      '/containers/a3/stats': () => new Response('{oops', { status: 200 }),
    }),
  );
  const r = await dockerAdapter(dockCfg).poll(sig());
  assert.equal(r.entities.length, 9);
});

test('docker poll: no containers -> just the host', async (t) => {
  stubFetch(t, dockRoute({ '/containers/json': () => json([]) }));
  const r = await dockerAdapter(dockCfg).poll(sig());
  assert.deepEqual(
    r.entities.map((e) => e.id),
    ['docker:box'],
  );
});

test('docker poll: failures are plain errors (HTTP status, connection code, bad JSON)', async (t) => {
  stubFetch(t, dockRoute({ '/info': () => json('denied', 403) }));
  await assert.rejects(dockerAdapter(dockCfg).poll(sig()), /^Error: docker \/info: HTTP 403$/);
  mock.restoreAll();
  stubFetch(t, () => Promise.reject(netError('ECONNREFUSED')));
  await assert.rejects(dockerAdapter(dockCfg).poll(sig()), /ECONNREFUSED/);
  mock.restoreAll();
  stubFetch(t, dockRoute({ '/containers/json': () => new Response('<html>', { status: 200 }) }));
  await assert.rejects(dockerAdapter(dockCfg).poll(sig()), SyntaxError);
});

// ---------- Poller + adapter: last good survives, errors carry no secret ----------
test('poller + sabnzbd: a failing source shows an error without the key and does not throw', async (t) => {
  stubFetch(t, () => json({ status: false, error: 'API Key Incorrect' }));
  const warn = mock.method(console, 'warn', () => {});
  t.after(() => warn.mock.restore());
  const store = new Store('lab', ['sabnzbd']);
  const poller = new Poller([sabnzbdAdapter(sabCfg)], store, 5);
  poller.start();
  await new Promise((r) => setTimeout(r, 50));
  poller.stop();
  const s = store.getSource('sabnzbd');
  assert.equal(s?.ok, false);
  assert.match(String(s?.error), /API Key Incorrect/);
  assert.ok(!JSON.stringify(store.snapshot()).includes(KEY));
  assert.ok(!warn.mock.calls.some((c) => JSON.stringify(c.arguments).includes(KEY)));
});
