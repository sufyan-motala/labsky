// Poll-path tests, part 2: the adapters that had only pure-mapping tests (Home Assistant, Unraid), driven through
// poll() with a stubbed fetch and fake data. Same rules as adapter-polls.test.ts: HTTP errors, bad JSON and empty
// payloads behave, and neither the token/key nor the URL ever shows up in an error.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Config } from '../src/config.ts';
import type { NewEvent } from '../src/store.ts';
import { homeassistantAdapter } from '../src/adapters/homeassistant.ts';
import { unraidAdapter } from '../src/adapters/unraid.ts';

const raw = (p: string) => readFileSync(new URL(`./fixtures/${p}`, import.meta.url), 'utf8');
const json = (body: string | object, status = 200) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
const sig = () => new AbortController().signal;
const TOKEN = 'k3y-not-a-real-secret';
const netError = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: { code } });

interface Seen {
  url: URL;
  init?: RequestInit;
}
type Handler = (url: URL, init?: RequestInit) => Response | Promise<Response>;
function stubFetch(t: { after: (fn: () => void) => void }, handler: Handler) {
  const seen: Seen[] = [];
  const m = mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    seen.push({ url, init });
    return handler(url, init);
  });
  t.after(() => m.mock.restore());
  return seen;
}
const header = (init: RequestInit | undefined, name: string) =>
  (init?.headers as Record<string, string> | undefined)?.[name];

// ---------- Home Assistant ----------
const haCfg: Config['homeassistant'] = {
  url: 'http://ha.example.test:8123/',
  token: TOKEN,
  entities: '',
  showNames: false,
  intervalMs: 10000,
};

test('homeassistant poll: states fixture -> one weak summary service; GET /api/states with a bearer token only', async (t) => {
  const seen = stubFetch(t, () => json(raw('homeassistant/states.json')));
  const r = await homeassistantAdapter(haCfg).poll(sig());
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url.pathname, '/api/states');
  assert.ok(!seen[0].init?.method || seen[0].init.method === 'GET', 'read-only');
  assert.equal(header(seen[0].init, 'authorization'), `Bearer ${TOKEN}`);
  assert.ok(!seen[0].url.href.includes(TOKEN), 'token is never in the URL');
  assert.equal(r.entities.length, 1, 'empty allowlist -> summary only');
  const e = r.entities[0];
  assert.equal(e.id, 'homeassistant:app');
  assert.equal(e.weak, true);
  assert.equal(e.status, 'ok');
  assert.ok((e.metrics?.entities ?? 0) > 0);
  assert.doesNotMatch(JSON.stringify(r), /Alex|Sam|Lamp|Front Door|example\.test/, 'no names or URL leave the adapter');
});

test('homeassistant poll: an allowlist adds bodies with hashed ids; names only when showNames is on', async (t) => {
  stubFetch(t, () => json(raw('homeassistant/states.json')));
  const quiet = await homeassistantAdapter({ ...haCfg, entities: 'light.*' }).poll(sig());
  assert.ok(quiet.entities.length > 1);
  assert.ok(quiet.entities.slice(1).every((e) => /^homeassistant:e\/[0-9a-f]{10}$/.test(e.id)));
  assert.doesNotMatch(JSON.stringify(quiet), /Lamp/);
  const named = await homeassistantAdapter({ ...haCfg, entities: 'light.l1', showNames: true }).poll(sig());
  assert.ok(named.entities.some((e) => e.label === 'Lamp'));
});

test('homeassistant poll: transitions emit lines only after the first poll; events carry no token', async (t) => {
  const states = JSON.parse(raw('homeassistant/states.json')) as { entity_id: string; state: string }[];
  let body = states;
  stubFetch(t, () => json(body));
  const a = homeassistantAdapter({ ...haCfg, entities: 'light.*' });
  const events: NewEvent[] = [];
  a.start?.((e) => events.push(e));
  await a.poll(sig());
  assert.equal(events.length, 0, 'first poll is the baseline');
  body = [{} as (typeof states)[number]];
  await assert.rejects(a.poll(sig()), /unexpected response shape/);
  body = states.map((s) => (s.entity_id === 'light.l1' ? { ...s, state: 'off' } : s));
  await a.poll(sig()); // still compared with the first poll: the failed one left the baseline alone
  assert.ok(events.length >= 1, 'a light turning off is worth a line');
  assert.ok(events.every((e) => e.source === 'homeassistant' && !JSON.stringify(e).includes(TOKEN)));
  a.stop?.();
});

test('homeassistant poll: an empty list is a summary of nothing; junk entries among real ones are skipped', async () => {
  const cases: [object, number][] = [
    [[], 0],
    [
      [null, 5, { entity_id: 'nodot', state: 'on' }, { entity_id: 'light.x' }, { entity_id: 'light.y', state: 'on' }],
      1,
    ],
  ];
  for (const [body, count] of cases) {
    const m = mock.method(globalThis, 'fetch', async () => json(body));
    try {
      const r = await homeassistantAdapter(haCfg).poll(sig());
      assert.equal(r.entities.length, 1, JSON.stringify(body));
      assert.equal(r.entities[0].metrics?.entities, count, JSON.stringify(body));
    } finally {
      m.mock.restore();
    }
  }
});

test('homeassistant poll: a 200 that is no list of states fails instead of reading as an empty, healthy home', async () => {
  for (const body of ['null', '"ok"', '{}', '{"message":"hi"}', '[null]', '[{"id":1}]']) {
    const m = mock.method(globalThis, 'fetch', async () => json(body));
    try {
      await assert.rejects(
        homeassistantAdapter(haCfg).poll(sig()),
        /^Error: homeassistant: unexpected response shape$/,
        body,
      );
    } finally {
      m.mock.restore();
    }
  }
});

test('homeassistant poll: failures throw short errors without the token or URL', async () => {
  const cases: [string, Handler, RegExp][] = [
    ['HTTP 401', () => json({ message: `bad ${TOKEN}` }, 401), /^homeassistant: HTTP 401$/],
    ['HTTP 500', () => json('boom', 500), /^homeassistant: HTTP 500$/],
    [
      'HTML instead of JSON',
      () => new Response('<html>login</html>', { status: 200 }),
      /^homeassistant: response is not JSON$/,
    ],
    ['truncated JSON', () => new Response('[{"entity_id":', { status: 200 }), /^homeassistant: response is not JSON$/],
    ['connection refused', () => Promise.reject(netError('ECONNREFUSED')), /^homeassistant: ECONNREFUSED$/],
  ];
  for (const [name, h, want] of cases) {
    const m = mock.method(globalThis, 'fetch', async (input: string | URL) => h(new URL(String(input))));
    try {
      await assert.rejects(homeassistantAdapter(haCfg).poll(sig()), (e: Error) => {
        assert.match(e.message, want, name);
        assert.ok(!e.message.includes(TOKEN) && !e.message.includes('example.test'), `${name}: no secret/URL`);
        return true;
      });
    } finally {
      m.mock.restore();
    }
  }
});

test('homeassistant poll: an aborted poll reports a timeout, not the URL', async (t) => {
  stubFetch(t, () => Promise.reject(new Error('aborted')));
  const ctl = new AbortController();
  ctl.abort();
  await assert.rejects(homeassistantAdapter(haCfg).poll(ctl.signal), /^Error: homeassistant: timed out$/);
});

// ---------- Unraid (GraphQL over POST) ----------
const unCfg: Config['unraid'] = { url: 'http://tower.example.test/', apiKey: TOKEN, intervalMs: 30000 };
const queryOf = (init?: RequestInit) => String((JSON.parse(String(init?.body)) as { query: string }).query);

/** Routes by which optional document was sent: the main array query is the fallthrough. */
const unRoute =
  (over: { vms?: Handler; extras?: Handler; parity?: Handler; main?: Handler } = {}): Handler =>
  (u, init) => {
    const q = queryOf(init);
    if (q.includes('parityHistory')) return (over.parity ?? (() => json({ data: { parityHistory: [] } })))(u, init);
    if (q.includes('vms')) {
      return (
        over.vms ?? (() => json({ data: { vms: { domains: [{ id: 'vm-1', name: 'Example VM', state: 'RUNNING' }] } } }))
      )(u, init);
    }
    if (q.includes('shareMoverActive')) {
      return (
        over.extras ?? (() => json({ data: { vars: { shareMoverActive: false }, shares: [], notifications: null } }))
      )(u, init);
    }
    return (over.main ?? (() => json({ data: JSON.parse(raw('unraid-array.json')) })))(u, init);
  };

test('unraid poll: array fixture -> host + disks (+ VM), POST /graphql with the key as a header only', async (t) => {
  const seen = stubFetch(t, unRoute());
  const r = await unraidAdapter(unCfg).poll(sig());
  assert.ok(seen.length >= 4, 'array, vms, extras, parity history');
  for (const s of seen) {
    assert.equal(s.url.pathname, '/graphql');
    assert.equal(s.init?.method, 'POST');
    assert.equal(header(s.init, 'x-api-key'), TOKEN);
    assert.ok(!s.url.href.includes(TOKEN) && !String(s.init?.body).includes(TOKEN), 'key only in the header');
    assert.doesNotMatch(queryOf(s.init), /\bmutation\b|\bsubscription\b/, 'read-only: queries only');
  }
  const ids = r.entities.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length, 'ids unique');
  assert.ok(ids.includes('unraid:host/tower'));
  assert.ok(ids.some((id) => id.startsWith('unraid:disk/')));
  assert.ok(ids.includes('unraid:vm/vm-1'));
  assert.ok(r.entities.every((e) => e.source === 'unraid'));
  assert.ok(!JSON.stringify(r).includes(TOKEN));
});

test('unraid poll: optional queries failing (VMs, extras, parity history) never fail the poll', async (t) => {
  stubFetch(
    t,
    unRoute({
      vms: () => json({ errors: [{ message: 'VMs disabled' }] }, 200),
      extras: () => json('nope', 500),
      parity: () => new Response('<html>', { status: 200 }),
    }),
  );
  const r = await unraidAdapter(unCfg).poll(sig());
  assert.ok(r.entities.some((e) => e.id === 'unraid:host/tower'));
  assert.ok(!r.entities.some((e) => e.id.startsWith('unraid:vm/')));
});

test('unraid poll: first poll seeds parity history once; the second poll does not ask again', async (t) => {
  const seen = stubFetch(t, unRoute());
  const a = unraidAdapter(unCfg);
  await a.poll(sig());
  const asked = () => seen.filter((s) => queryOf(s.init).includes('parityHistory')).length;
  assert.equal(asked(), 1);
  await a.poll(sig());
  assert.equal(asked(), 1);
});

test('unraid poll: a disk going bad after the baseline emits one crit line, without the key', async (t) => {
  const base = JSON.parse(raw('unraid-array.json'));
  let data = base;
  stubFetch(t, unRoute({ main: () => json({ data }) }));
  const a = unraidAdapter(unCfg);
  const events: NewEvent[] = [];
  a.start?.((e) => events.push(e));
  await a.poll(sig());
  const baseline = events.length;
  data = structuredClone(base);
  data.array.disks[0].status = 'DISK_DSBL';
  const r = await a.poll(sig());
  const fresh = events.slice(baseline);
  assert.ok(fresh.length >= 1);
  assert.ok(fresh.some((e) => e.level === 'crit'));
  assert.ok(fresh.every((e) => e.source === 'unraid' && !JSON.stringify(e).includes(TOKEN)));
  assert.equal(r.entities.find((e) => e.id === 'unraid:disk/disk1')?.status, 'crit');
  a.stop?.();
});

test('unraid poll: empty payloads throw clear errors (the poller keeps last good)', async () => {
  const cases: [string, Handler, RegExp][] = [
    ['200 with GraphQL errors', () => json({ errors: [{ message: 'Invalid API key' }] }), /^unraid: Invalid API key$/],
    ['200 with empty object', () => json({}), /^unraid: empty response$/],
    ['array null', () => json({ data: { server: { name: 'tower' }, array: null } }), /^unraid: empty response$/],
    [
      'array without a server name',
      () => json({ data: { array: { state: 'STARTED' } } }),
      /^unraid: server has no name$/,
    ],
  ];
  for (const [name, main, want] of cases) {
    const m = mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) =>
      unRoute({ main })(new URL(String(input)), init),
    );
    try {
      await assert.rejects(unraidAdapter(unCfg).poll(sig()), (e: Error) => {
        assert.match(e.message, want, name);
        return true;
      });
    } finally {
      m.mock.restore();
    }
  }
});

test('unraid poll: HTTP errors, HTML, bad JSON and network failures never carry the key or URL', async () => {
  const cases: [string, Handler, RegExp][] = [
    ['HTTP 401', () => json({ error: `bad key ${TOKEN}` }, 401), /^unraid: HTTP 401$/],
    ['HTTP 502', () => json('bad gateway', 502), /^unraid: HTTP 502$/],
    [
      'HTML instead of JSON',
      () => new Response('<html>login</html>', { status: 200 }),
      /^unraid: response is not JSON$/,
    ],
    ['truncated JSON', () => new Response('{"data":', { status: 200 }), /^unraid: response is not JSON$/],
    ['connection refused', () => Promise.reject(netError('ECONNREFUSED')), /^unraid: ECONNREFUSED$/],
    ['DNS failure', () => Promise.reject(netError('ENOTFOUND')), /^unraid: ENOTFOUND$/],
  ];
  for (const [name, h, want] of cases) {
    const m = mock.method(globalThis, 'fetch', async (input: string | URL) => h(new URL(String(input))));
    try {
      await assert.rejects(unraidAdapter(unCfg).poll(sig()), (e: Error) => {
        assert.match(e.message, want, name);
        assert.ok(!e.message.includes(TOKEN) && !e.message.includes('example.test'), `${name}: no secret/URL`);
        return true;
      });
    } finally {
      m.mock.restore();
    }
  }
});

test('unraid poll: an aborted poll reports a timeout, not the URL', async (t) => {
  stubFetch(t, () => Promise.reject(new Error('aborted')));
  const ctl = new AbortController();
  ctl.abort();
  await assert.rejects(unraidAdapter(unCfg).poll(ctl.signal), /^Error: unraid: timed out$/);
});
