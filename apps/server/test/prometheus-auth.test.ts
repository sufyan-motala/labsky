// PROMETHEUS_URL with user:pass@ (Prometheus behind basic auth): fetch refuses such URLs, so the adapter must move the
// credentials into an Authorization header. Fake Prometheus on loopback; no real host, no real secret.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { instantQuery } from '../src/adapters/prometheus.ts';
import { createQueriesAdapter, parseRules } from '../src/adapters/prometheus-queries.ts';

async function fakeProm(): Promise<{
  port: number;
  seen: { url?: string; headers: IncomingHttpHeaders }[];
  server: Server;
}> {
  const seen: { url?: string; headers: IncomingHttpHeaders }[] = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    req.resume();
    res.setHeader('content-type', 'application/json');
    if (req.headers.authorization !== `Basic ${Buffer.from('lab user:p@ss:w/rd').toString('base64')}`) {
      res.statusCode = 401;
      res.end('Unauthorized');
      return;
    }
    res.end(
      JSON.stringify({
        status: 'success',
        data: { resultType: 'vector', result: [{ metric: { job: 'x' }, value: [0, '1'] }] },
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { port: (server.address() as AddressInfo).port, seen, server };
}

const signal = () => AbortSignal.timeout(30_000);

test('prometheus: user:pass@ in the URL becomes basic auth (percent-escapes decoded)', async () => {
  const { port, seen, server } = await fakeProm();
  try {
    const base = new URL(`http://lab%20user:p%40ss%3Aw%2Frd@127.0.0.1:${port}/prom/`);
    const series = await instantQuery(base, 'up', signal());
    assert.equal(series.length, 1);
    assert.equal(seen[0].url, '/prom/api/v1/query', 'path prefix kept, no userinfo on the wire');
    assert.equal(seen[0].headers.authorization, `Basic ${Buffer.from('lab user:p@ss:w/rd').toString('base64')}`);
    assert.equal(base.username, 'lab%20user', 'the caller-owned base URL is not mutated');
  } finally {
    server.close();
  }
});

test('prometheus: no credentials in the URL, no Authorization header', async () => {
  const { port, seen, server } = await fakeProm();
  try {
    await assert.rejects(instantQuery(new URL(`http://127.0.0.1:${port}/`), 'up', signal()), /HTTP 401/);
    assert.equal(seen[0].headers.authorization, undefined);
  } finally {
    server.close();
  }
});

test('prometheus: a stray % in the password is sent literally, not thrown', async () => {
  const { port, seen, server } = await fakeProm();
  try {
    await assert.rejects(instantQuery(new URL(`http://u:p%zz@127.0.0.1:${port}/`), 'up', signal()), /HTTP 401/);
    assert.equal(seen[0].headers.authorization, `Basic ${Buffer.from('u:p%zz').toString('base64')}`);
  } finally {
    server.close();
  }
});

test('prometheus custom queries: credentials in the URL reach the server too', async () => {
  const { port, server } = await fakeProm();
  try {
    const adapter = createQueriesAdapter({
      url: `http://lab%20user:p%40ss%3Aw%2Frd@127.0.0.1:${port}`,
      intervalMs: 1000,
      rules: parseRules(JSON.stringify([{ name: 'jobs', query: 'up' }])),
    });
    const res = await adapter.poll(signal());
    assert.ok(res.entities.length >= 1);
  } finally {
    server.close();
  }
});

/** An http server on loopback that redirects every request to `to + path` with `status`. */
async function redirector(to: string, status = 308): Promise<{ port: number; server: Server }> {
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(status, { location: `${to}${req.url}` });
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { port: (server.address() as AddressInfo).port, server };
}

test('prometheus: basic auth survives a same-host http -> https redirect (reverse proxy upgrade)', async (t) => {
  // Bare fetch dropped the Authorization header on this hop (the origin changes), so Prometheus answered 401.
  if (typeof tls.setDefaultCACertificates !== 'function') {
    t.skip('needs tls.setDefaultCACertificates (Node >= 22.19 / 24.5)');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'labsky-tls-'));
  const before = tls.getCACertificates('default');
  const closers: (() => void)[] = [];
  try {
    try {
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-days',
          '1',
          '-subj',
          '/CN=127.0.0.1',
          '-addext',
          'subjectAltName=IP:127.0.0.1',
          '-keyout',
          join(dir, 'k.pem'),
          '-out',
          join(dir, 'c.pem'),
        ],
        { stdio: 'ignore' },
      );
    } catch {
      t.skip('openssl not available');
      return;
    }
    const cert = readFileSync(join(dir, 'c.pem'), 'utf8');
    tls.setDefaultCACertificates([...before, cert]); // trust the throwaway cert in this test process only
    const seen: IncomingHttpHeaders[] = [];
    const secure = https.createServer({ key: readFileSync(join(dir, 'k.pem')), cert }, (req, res) => {
      seen.push(req.headers);
      req.resume();
      res.setHeader('content-type', 'application/json');
      if (req.headers.authorization !== `Basic ${Buffer.from('u:p').toString('base64')}`) {
        res.statusCode = 401;
        res.end('{}');
        return;
      }
      res.end(
        JSON.stringify({
          status: 'success',
          data: { resultType: 'vector', result: [{ metric: {}, value: [0, '1'] }] },
        }),
      );
    });
    closers.push(() => secure.close());
    await new Promise<void>((r) => secure.listen(0, '127.0.0.1', r));
    const proxy = await redirector(`https://127.0.0.1:${(secure.address() as AddressInfo).port}`);
    closers.push(() => proxy.server.close());
    const series = await instantQuery(new URL(`http://u:p@127.0.0.1:${proxy.port}/`), 'up', signal());
    assert.equal(series.length, 1);
    assert.equal(seen.length, 1);
  } finally {
    tls.setDefaultCACertificates(before);
    for (const close of closers) close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prometheus: without auth, a 308 to another origin still delivers the query as a form', async () => {
  const seen: { type?: string; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ type: req.headers['content-type'], body });
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          status: 'success',
          data: { resultType: 'vector', result: [{ metric: {}, value: [0, '1'] }] },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const proxy = await redirector(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  try {
    assert.equal((await instantQuery(new URL(`http://127.0.0.1:${proxy.port}/`), 'up', signal())).length, 1);
    assert.deepEqual(seen, [{ type: 'application/x-www-form-urlencoded', body: 'query=up' }]);
  } finally {
    proxy.server.close();
    server.close();
  }
});

test('prometheus: a redirect to another origin does not carry the basic auth', async () => {
  const { port, seen, server } = await fakeProm();
  // Same hostname, different port, plain http: another origin, and not an https upgrade.
  const proxy = await redirector(`http://127.0.0.1:${port}`);
  try {
    await assert.rejects(instantQuery(new URL(`http://u:p@127.0.0.1:${proxy.port}/`), 'up', signal()), /HTTP 401/);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].headers.authorization, undefined);
  } finally {
    proxy.server.close();
    server.close();
  }
});
