import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Snapshot } from '@labsky/model';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { MAX_STREAMS, MAX_BACKLOG, createApp, renderIndex, scriptJson } from '../src/http.ts';
import { Store } from '../src/store.ts';

function setup(opts: { token?: string; dist?: string } = {}) {
  const store = new Store('testlab');
  store.applyResult('t', [{ id: 't:host', kind: 'host', label: 'h', status: 'ok', source: 't' }]);
  store.flush();
  let wakes = 0;
  const app = createApp({
    store,
    poller: { wake: () => wakes++ },
    config: { eventToken: opts.token ?? '', webDist: opts.dist ?? '/nonexistent-labsky-dist' },
  });
  return { app, store, wakes: () => wakes };
}

function makeDist(t: TestContext): string {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'labsky-dist-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'assets'));
  writeFileSync(
    join(dir, 'index.html'),
    '<!doctype html><html><head><!--labsky:snapshot--><script type="module" src="/assets/app-abc.js"></script></head><body></body></html>',
  );
  writeFileSync(join(dir, 'assets', 'app-abc.js'), 'console.log(1)');
  writeFileSync(join(dir, 'assets', 'app-abc.js.gz'), 'fake-gzip');
  writeFileSync(join(dir, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  return dir;
}

test('scriptJson escapes everything that could end the script', () => {
  const s = scriptJson({ t: '</script><!-- \u2028 \u2029 $& $1' });
  assert.ok(!s.includes('<'));
  assert.ok(!s.includes('\u2028') && !s.includes('\u2029'));
  assert.deepEqual(JSON.parse(s), { t: '</script><!-- \u2028 \u2029 $& $1' });
});

test('renderIndex inlines the snapshot at the placeholder and nonces scripts', () => {
  const snap = {
    rev: 1,
    site: 'x',
    entities: [],
    edges: [],
    events: [{ id: 1, ts: 0, source: 's', level: 'info', text: '</script>$&' }],
    sources: [],
  } as Snapshot;
  const html = renderIndex('<head><!--labsky:snapshot--><script src="/a.js"></script></head>', snap, 'N0nce');
  assert.ok(html.startsWith('<head><script nonce="N0nce">window.__LABSKY__={'));
  assert.ok(html.includes('<script nonce="N0nce" src="/a.js">'));
  assert.ok(!html.includes('<!--labsky:snapshot-->'));
  assert.ok(html.includes('\\u003c/script>$&'), 'escaped and $& kept literally');
  assert.equal(html.match(/<\/script>/g)?.length, 2);
  // no placeholder -> before </head>
  assert.match(renderIndex('<html><head></head></html>', snap, 'n'), /window\.__LABSKY__=.*<\/script><\/head>/);
});

test('GET /healthz', async () => {
  const { app } = setup();
  const res = await app.request('/healthz');
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'ok');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  // file:// kiosk pages must be able to frame it, and `frame-ancestors *` would block them
  assert.doesNotMatch(res.headers.get('content-security-policy')!, /frame-ancestors/);
});

test('GET /api/snapshot', async () => {
  const { app } = setup();
  const res = await app.request('/api/snapshot', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(res.status, 200);
  const body = (await new Response(
    res.headers.get('content-encoding') === 'gzip' ? res.body!.pipeThrough(new DecompressionStream('gzip')) : res.body,
  ).json()) as Snapshot;
  assert.equal(body.site, 'testlab');
  assert.equal(body.entities[0].id, 't:host');
  assert.equal((await app.request('/api/nope')).status, 404);
});

test('POST /api/events is 404 without a configured token', async () => {
  const { app } = setup();
  const res = await app.request('/api/events', { method: 'POST', body: JSON.stringify({ text: 'x' }) });
  assert.equal(res.status, 404);
});

test('POST /api/events auth and validation', async () => {
  const { app, store } = setup({ token: 'tok' });
  const post = (body: string, auth?: string) =>
    app.request('/api/events', {
      method: 'POST',
      body,
      headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}) },
    });
  assert.equal((await post('{"text":"x"}')).status, 401);
  assert.equal((await post('{"text":"x"}', 'Bearer nope')).status, 401);
  assert.equal((await post('not json', 'Bearer tok')).status, 400);
  const bad = await post('{"text":""}', 'Bearer tok');
  assert.equal(bad.status, 400);
  assert.match(((await bad.json()) as { error: string }).error, /text/);
  assert.equal((await post('x'.repeat(70 * 1024), 'Bearer tok')).status, 413);
  const ok = await post(
    JSON.stringify([
      { text: 'deploy done', target: 't:host' },
      { text: 'two', level: 'warn' },
    ]),
    'Bearer tok',
  );
  assert.equal(ok.status, 202);
  assert.equal(((await ok.json()) as { accepted: number }).accepted, 2);
  const d = store.flush()!;
  assert.deepEqual(
    d.events?.map((e) => [e.source, e.text, e.level]),
    [
      ['api', 'deploy done', 'info'],
      ['api', 'two', 'warn'],
    ],
  );
});

test('POST /api/events rate limit', async () => {
  const { app } = setup({ token: 'tok' });
  const many = JSON.stringify(Array.from({ length: 50 }, () => ({ text: 'x' })));
  const req = () =>
    app.request('/api/events', { method: 'POST', body: many, headers: { Authorization: 'Bearer tok' } });
  assert.equal((await req()).status, 202);
  assert.equal((await req()).status, 429);
});

test('bad-token flood cannot drain the rate limit for a valid caller', async () => {
  const { app } = setup({ token: 'tok' });
  const bad = () =>
    app.request('/api/events', { method: 'POST', body: '{"text":"x"}', headers: { Authorization: 'Bearer nope' } });
  const codes = new Set<number>();
  for (let i = 0; i < 200; i++) codes.add((await bad()).status);
  assert.deepEqual([...codes].sort(), [401, 429]); // 429 once the bad-auth bucket is spent
  const ok = await app.request('/api/events', {
    method: 'POST',
    body: '{"text":"still works"}',
    headers: { Authorization: 'Bearer tok' },
  });
  assert.equal(ok.status, 202);
});

test('POST /api/events oversized body is 413 and a 51-event array is 400', async () => {
  const { app } = setup({ token: 'tok' });
  const h = { Authorization: 'Bearer tok' };
  const big = await app.request('/api/events', {
    method: 'POST',
    body: JSON.stringify({ text: 'x'.repeat(70000) }),
    headers: h,
  });
  assert.equal(big.status, 413);
  const many = JSON.stringify(Array.from({ length: 51 }, () => ({ text: 'x' })));
  assert.equal((await app.request('/api/events', { method: 'POST', body: many, headers: h })).status, 400);
});

test('SSE: snapshot first, then deltas; unsubscribes on cancel; wakes the poller', async () => {
  const { app, store, wakes } = setup();
  const res = await app.request('/api/stream');
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  const until = async (re: RegExp) => {
    while (!re.test(buf)) {
      const { value, done } = await reader.read();
      if (done) throw new Error('stream ended');
      buf += value;
    }
  };
  await until(/event: snapshot\ndata: .*\n/);
  assert.equal(store.watchers, 1);
  assert.equal(wakes(), 1);
  store.addEvent({ source: 't', text: 'hello' });
  store.flush();
  await until(/event: delta\ndata: .*hello/);
  assert.ok(buf.indexOf('event: snapshot') < buf.indexOf('event: delta'));
  await reader.cancel();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(store.watchers, 0, 'listener removed after disconnect');
});

test('SSE: a write that fails mid-stream raises no unhandledRejection and the subscription is cleaned up', async () => {
  // hono's own write() swallows transport errors; writeSSE itself can still reject (encoding, a dying runtime). Make it.
  let proto: { writeSSE(m: { event?: string }): Promise<void> } | undefined;
  await (
    await new Hono().get('/', (c) => streamSSE(c, async (s) => void (proto = Object.getPrototypeOf(s)))).request('/')
  ).text();
  assert.ok(proto);
  const original = proto.writeSSE;
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    const { app, store } = setup();
    const res = await app.request('/api/stream');
    const reader = res.body!.getReader();
    await reader.read(); // snapshot
    assert.equal(store.watchers, 1);
    proto.writeSSE = async function (m) {
      if (m.event !== 'delta') return original.call(this, m as never);
      await new Promise((r) => setTimeout(r, 5)); // the client "drops" while the write is in flight
      throw new Error('socket gone');
    };
    store.addEvent({ source: 't', text: 'one' });
    store.flush();
    store.addEvent({ source: 't', text: 'two' }); // queued behind the failing write
    store.flush();
    await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setImmediate(r)); // unhandledRejection is raised after the microtask drain
    assert.deepEqual(unhandled, []);
    assert.equal(store.watchers, 0, 'listener removed once the write failed');
    await reader.cancel().catch(() => {});
  } finally {
    proto.writeSSE = original;
    process.off('unhandledRejection', onUnhandled);
  }
});

test('without a built web app the API works and / explains', async () => {
  const { app } = setup();
  const res = await app.request('/');
  assert.equal(res.status, 200);
  assert.match(await res.text(), /not built/);
});

test('static: index inlined with nonce, assets immutable + precompressed, root files short cache', async (t) => {
  const dist = makeDist(t);
  const { app } = setup({ dist });
  const res = await app.request('/some/deep/route');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-cache');
  const html = await res.text();
  const nonce = /nonce-([^']+)'/.exec(res.headers.get('content-security-policy')!)![1];
  assert.ok(html.includes(`<script nonce="${nonce}">window.__LABSKY__=`));
  assert.ok(html.includes(`<script nonce="${nonce}" type="module" src="/assets/app-abc.js">`));
  const html2 = await (await app.request('/')).text();
  assert.ok(!html2.includes(nonce), 'nonce is per response');

  const js = await app.request('/assets/app-abc.js', { headers: { 'Accept-Encoding': 'br, gzip' } });
  assert.equal(js.status, 200);
  assert.equal(js.headers.get('content-encoding'), 'gzip');
  assert.equal(js.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(await js.text(), 'fake-gzip');
  const plain = await app.request('/assets/app-abc.js');
  assert.equal(await plain.text(), 'console.log(1)');
  assert.equal((await app.request('/assets/missing.js')).status, 404);

  const fav = await app.request('/favicon.svg');
  assert.equal(fav.status, 200);
  assert.equal(fav.headers.get('cache-control'), 'public, max-age=3600');
  assert.equal((await app.request('/missing.png')).status, 404);
  const idx = await app.request('/index.html');
  assert.ok((await idx.text()).includes('window.__LABSKY__='), '/index.html is rendered, not served raw');
});

test('pickEncoding prefers br, honours q=0, falls back to identity', async () => {
  const { pickEncoding } = await import('../src/http.ts');
  assert.equal(pickEncoding('gzip, deflate, br'), 'br');
  assert.equal(pickEncoding('gzip'), 'gzip');
  assert.equal(pickEncoding('br;q=0, gzip'), 'gzip');
  assert.equal(pickEncoding('identity'), null);
  assert.equal(pickEncoding(undefined), null);
});

test('GET / is compressed when accepted and round-trips to the same page', async (t) => {
  const { brotliDecompressSync, gunzipSync } = await import('node:zlib');
  const { app } = setup({ dist: makeDist(t) });
  const plain = await (await app.request('/', { headers: { 'Accept-Encoding': 'identity' } })).text();
  assert.match(plain, /window\.__LABSKY__=/);
  for (const [enc, dec] of [
    ['br', brotliDecompressSync],
    ['gzip', gunzipSync],
  ] as const) {
    const res = await app.request('/', { headers: { 'Accept-Encoding': enc } });
    assert.equal(res.headers.get('Content-Encoding'), enc);
    assert.equal(res.headers.get('Vary'), 'Accept-Encoding');
    assert.equal(res.headers.get('Cache-Control'), 'no-cache');
    assert.match(res.headers.get('Content-Security-Policy')!, /nonce-/);
    const html = dec(Buffer.from(await res.arrayBuffer())).toString();
    assert.equal(html.replace(/nonce="[^"]+"/g, '').replace(/nonce-[^']+/g, ''), plain.replace(/nonce="[^"]+"/g, ''));
  }
});

test('SSE: client count is capped (503 + Retry-After past MAX_STREAMS), freed slots are reusable', async () => {
  const { app, store } = setup();
  const ctrls: AbortController[] = [];
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
  for (let i = 0; i < MAX_STREAMS; i++) {
    const ac = new AbortController();
    ctrls.push(ac);
    const res = await app.request('/api/stream', { signal: ac.signal });
    assert.equal(res.status, 200);
    const r = res.body!.getReader();
    await r.read(); // snapshot written => subscribed
    readers.push(r);
  }
  assert.equal(store.watchers, MAX_STREAMS);
  const over = await app.request('/api/stream');
  assert.equal(over.status, 503);
  assert.equal(over.headers.get('retry-after'), '10');
  for (const r of readers) await r.cancel();
  for (const ac of ctrls) ac.abort();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(store.watchers, 0);
  const again = await app.request('/api/stream');
  assert.equal(again.status, 200);
  await again.body!.cancel();
});

test('SSE: a client whose writes never complete is dropped past MAX_BACKLOG instead of queueing forever', async () => {
  let proto: { writeSSE(m: { event?: string }): Promise<void> } | undefined;
  await (
    await new Hono().get('/', (c) => streamSSE(c, async (s) => void (proto = Object.getPrototypeOf(s)))).request('/')
  ).text();
  assert.ok(proto);
  const original = proto.writeSSE;
  try {
    const { app, store } = setup();
    const res = await app.request('/api/stream');
    const reader = res.body!.getReader();
    await reader.read(); // snapshot
    assert.equal(store.watchers, 1);
    proto.writeSSE = () => new Promise<void>(() => {}); // a stalled socket: never drains
    for (let i = 0; i < MAX_BACKLOG + 2; i++) {
      store.addEvent({ source: 't', text: `e${i}` });
      store.flush();
    }
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(store.watchers, 0, 'stalled client unsubscribed');
    await reader.cancel().catch(() => {});
  } finally {
    proto.writeSSE = original;
  }
});
