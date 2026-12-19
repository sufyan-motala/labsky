import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getJson, keepsHeaders, request } from '../src/adapters/util.ts';

interface Hit {
  method: string;
  path: string;
  key?: string;
  secret?: string;
  auth?: string;
  type?: string;
  body: string;
}

/** A loopback server that records each request and answers with `reply(path)`: [status, headers, body]. */
async function serve(reply: (path: string) => [number, Record<string, string>, string]) {
  const hits: Hit[] = [];
  const srv: Server = createServer((q: IncomingMessage, r) => {
    let body = '';
    q.on('data', (c) => (body += c));
    q.on('end', () => {
      hits.push({
        method: q.method ?? '',
        path: q.url ?? '',
        key: q.headers['x-api-key'] as string | undefined,
        secret: q.headers['x-api-secret'] as string | undefined,
        auth: q.headers.authorization,
        type: q.headers['content-type'],
        body,
      });
      const [status, headers, text] = reply(q.url ?? '');
      r.writeHead(status, headers);
      r.end(text);
    });
  });
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  return { base, hits, close: () => new Promise<void>((ok) => srv.close(() => ok())) };
}

const creds = { 'x-api-key': 'K', 'x-api-secret': 'S', authorization: 'Bearer T' };
const sig = () => AbortSignal.timeout(5000);

test('request: a cross-origin redirect does not carry caller headers (X-Api-Key, secrets, auth)', async () => {
  const other = await serve(() => [200, { 'content-type': 'application/json' }, '{"ok":true}']);
  const home = await serve(() => [302, { location: `${other.base}/landing` }, '']);
  try {
    const body = await getJson<{ ok: boolean }>(`${home.base}/api`, sig(), 'arr', { headers: creds });
    assert.deepEqual(body, { ok: true });
    assert.equal(home.hits[0].key, 'K', 'the configured origin still gets the key');
    assert.equal(other.hits.length, 1);
    assert.deepEqual(
      { key: other.hits[0].key, secret: other.hits[0].secret, auth: other.hits[0].auth },
      { key: undefined, secret: undefined, auth: undefined },
    );
  } finally {
    await Promise.all([home.close(), other.close()]);
  }
});

test('request: a same-origin redirect keeps the headers (trailing-slash / base-path redirects still work)', async () => {
  const home = await serve((p) =>
    p === '/api' ? [301, { location: '/api/' }, ''] : [200, { 'content-type': 'application/json' }, '[]'],
  );
  try {
    assert.deepEqual(await getJson(`${home.base}/api`, sig(), 'arr', { headers: creds }), []);
    assert.deepEqual(
      home.hits.map((h) => [h.path, h.key]),
      [
        ['/api', 'K'],
        ['/api/', 'K'],
      ],
    );
  } finally {
    await home.close();
  }
});

test('request: hopping back to the configured origin restores the headers', async () => {
  const home = await serve((p) =>
    p === '/start'
      ? [302, { location: `${other.base}/bounce` }, '']
      : [200, { 'content-type': 'application/json' }, '{}'],
  );
  const other = await serve(() => [307, { location: `${home.base}/final` }, '']);
  try {
    await getJson(`${home.base}/start`, sig(), 'komodo', { headers: creds });
    assert.equal(other.hits[0].key, undefined);
    assert.deepEqual(home.hits.at(-1), {
      method: 'GET',
      path: '/final',
      key: 'K',
      secret: 'S',
      auth: 'Bearer T',
      type: undefined,
      body: '',
    });
  } finally {
    await Promise.all([home.close(), other.close()]);
  }
});

test('request: 303 and 302-after-POST continue as a GET without body; 307 keeps method and body', async () => {
  const home = await serve((p) => {
    if (p === '/303') return [303, { location: '/done' }, ''];
    if (p === '/302') return [302, { location: '/done' }, ''];
    if (p === '/307') return [307, { location: '/done' }, ''];
    return [200, { 'content-type': 'application/json' }, '{}'];
  });
  try {
    for (const p of ['/303', '/302', '/307']) {
      await getJson(`${home.base}${p}`, sig(), 'unraid', { method: 'POST', body: '{"q":1}' });
    }
    const finals = home.hits.filter((h) => h.path === '/done').map((h) => [h.method, h.body]);
    assert.deepEqual(finals, [
      ['GET', ''],
      ['GET', ''],
      ['POST', '{"q":1}'],
    ]);
  } finally {
    await home.close();
  }
});

test('request: a redirect loop stops with a short error, not a hang', async () => {
  const home = await serve(() => [302, { location: '/again' }, '']);
  try {
    await assert.rejects(request(`${home.base}/`, sig(), 'sabnzbd'), { message: 'sabnzbd: too many redirects' });
    assert.equal(home.hits.length, 11);
  } finally {
    await home.close();
  }
});

test('request: 304 (GitHub ETag hit) and a 3xx without Location are returned as-is', async () => {
  const home = await serve((p) => (p === '/etag' ? [304, {}, ''] : [300, {}, '']));
  try {
    assert.equal((await request(`${home.base}/etag`, sig(), 'github')).status, 304);
    assert.equal((await request(`${home.base}/choices`, sig(), 'github')).status, 300);
  } finally {
    await home.close();
  }
});

test('request: a non-http(s) Location (data:, file:) is refused without echoing it', async () => {
  const home = await serve((p) =>
    p === '/data'
      ? [302, { location: 'data:application/json,{"injected":1}' }, '']
      : [302, { location: 'file:///etc/SECRET' }, ''],
  );
  try {
    await assert.rejects(getJson(`${home.base}/data`, sig(), 'arr'), { message: 'arr: bad redirect' });
    await assert.rejects(request(`${home.base}/file`, sig(), 'arr'), { message: 'arr: bad redirect' });
  } finally {
    await home.close();
  }
});

test('request: a POST turned into a GET drops content-type with the body; credentials stay', async () => {
  const home = await serve((p) =>
    p === '/q' ? [303, { location: '/done' }, ''] : [200, { 'content-type': 'application/json' }, '{}'],
  );
  try {
    await getJson(`${home.base}/q`, sig(), 'komodo', {
      method: 'POST',
      body: '{}',
      headers: { 'content-type': 'application/json', 'x-api-key': 'K' },
    });
    assert.deepEqual(
      home.hits.map((h) => [h.method, h.type, h.key]),
      [
        ['POST', 'application/json', 'K'],
        ['GET', undefined, 'K'],
      ],
    );
  } finally {
    await home.close();
  }
});

test('keepsHeaders: same origin, or same host upgraded to https; never another host or a downgrade', () => {
  const u = (s: string) => new URL(s);
  assert.equal(keepsHeaders(u('http://arr.example:8989/api'), u('http://arr.example:8989/api/')), true);
  assert.equal(keepsHeaders(u('http://arr.example:8989/'), u('https://arr.example/')), true);
  assert.equal(keepsHeaders(u('https://arr.example/'), u('http://arr.example/')), false);
  assert.equal(keepsHeaders(u('http://arr.example/'), u('http://arr.example:8080/')), false);
  assert.equal(keepsHeaders(u('http://arr.example/'), u('https://login.example/')), false);
  assert.equal(keepsHeaders(u('http://arr.example/'), u('https://arr.example.evil.test/')), false);
});

test('request: a bad configured URL is a named error that does not echo the URL', async () => {
  await assert.rejects(request('not a url ?apikey=SECRET', sig(), 'tautulli'), (err: Error) => {
    assert.match(err.message, /^tautulli: /);
    assert.ok(!err.message.includes('SECRET'));
    return true;
  });
});

test('request: a 307 to another origin keeps body and content-type, drops the credentials', async () => {
  const other = await serve(() => [200, { 'content-type': 'application/json' }, '{}']);
  const home = await serve(() => [307, { location: `${other.base}/graphql` }, '']);
  try {
    await getJson(`${home.base}/graphql`, sig(), 'unraid', {
      method: 'POST',
      body: '{"q":1}',
      headers: { 'Content-Type': 'application/json', ...creds },
    });
    const h = other.hits[0];
    assert.deepEqual(
      [h.method, h.type, h.body, h.key, h.secret, h.auth],
      ['POST', 'application/json', '{"q":1}', undefined, undefined, undefined],
    );
  } finally {
    await Promise.all([home.close(), other.close()]);
  }
});
