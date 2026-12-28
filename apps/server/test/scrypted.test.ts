import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { X509Certificate } from 'node:crypto';
import net, { type AddressInfo } from 'node:net';
import { mapScrypted, parseFingerprint, scryptedAdapter } from '../src/adapters/scrypted.ts';

const fx = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/scrypted/${n}`, import.meta.url), 'utf8'));
const cfg = (url: string, extra = {}) => ({
  url,
  user: '',
  password: '',
  token: '',
  certSha256: '',
  caFile: '',
  showNames: false,
  intervalMs: 15_000, // no hang here: keep a slow machine inside the optional deadline
  ...extra,
});

test('scrypted: entity shape for anon / login ok / bad login', () => {
  const anon = mapScrypted(fx('login-anon.json'), false);
  assert.equal(anon.weak, true);
  assert.deepEqual(anon.keys, ['app:scrypted', 'svc:scrypted']);
  assert.equal(anon.detail, 'up · no credentials set');
  assert.equal(mapScrypted(fx('login-ok.json'), true).detail, 'up · login ok');
  assert.throws(() => mapScrypted(fx('login-bad.json'), true), /login failed/);
  // an anonymous GET /login always carries `error` ("Not logged in."): that is not a failure
  assert.doesNotThrow(() => mapScrypted(fx('login-anon.json'), false));
});

test('scrypted: plain http server, anon GET and credentialed POST; tokens never in the entity', async () => {
  const seen: string[] = [];
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      seen.push(`${req.method} ${req.url} ${b}`);
      const good = req.method === 'POST' && JSON.parse(b).password === 'pw';
      res
        .setHeader('content-type', 'application/json')
        .end(
          JSON.stringify(
            req.method === 'GET' ? fx('login-anon.json') : good ? fx('login-ok.json') : fx('login-bad.json'),
          ),
        );
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  try {
    const anon = await scryptedAdapter(cfg(url)).poll(AbortSignal.timeout(30_000));
    assert.equal(seen[0], 'GET /login ');
    assert.equal(anon.entities.length, 1);
    const ok = await scryptedAdapter(cfg(url, { user: 'u', password: 'pw' })).poll(AbortSignal.timeout(30_000));
    assert.ok(!JSON.stringify(ok).includes('example-token'));
    assert.equal(ok.entities[0].detail, 'up · login ok');
    await assert.rejects(
      scryptedAdapter(cfg(url, { user: 'u', token: 'nope' })).poll(AbortSignal.timeout(30_000)),
      (e: Error) => /login failed/.test(e.message) && !/nope|127\.0\.0\.1/.test(e.message),
    );
  } finally {
    srv.close();
  }
});

test('scrypted: self-signed https works (verification off for this adapter only), fetch to it would not', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'labsky-tls-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        join(dir, 'k.pem'),
        '-out',
        join(dir, 'c.pem'),
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
      ],
      { stdio: 'ignore' },
    );
  } catch {
    t.skip('openssl not available');
    return;
  }
  const srv = https.createServer(
    { key: readFileSync(join(dir, 'k.pem')), cert: readFileSync(join(dir, 'c.pem')) },
    (_req, res) => res.end(JSON.stringify(fx('login-anon.json'))),
  );
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const url = `https://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  try {
    const r = await scryptedAdapter(cfg(url)).poll(AbortSignal.timeout(30_000));
    assert.equal(r.entities[0].status, 'ok');
    // the global fetch stays strict: no process-wide TLS relaxation leaked from the adapter
    await assert.rejects(fetch(`${url}/login`, { signal: AbortSignal.timeout(30_000) }));
  } finally {
    srv.close();
  }
});

/** A throwaway self-signed certificate valid for `san`, or null without openssl. */
function makeCert(t: TestContext, san: string) {
  const dir = mkdtempSync(join(tmpdir(), 'labsky-tls-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [k, c] = [join(dir, 'k.pem'), join(dir, 'c.pem')];
  const args = `req -x509 -newkey rsa:2048 -nodes -keyout ${k} -out ${c} -days 1 -subj /CN=fixture -addext`.split(' ');
  try {
    execFileSync('openssl', [...args, `subjectAltName=${san}`], { stdio: 'ignore' });
  } catch {
    return null;
  }
  const cert = readFileSync(c);
  return { dir, caFile: c, key: readFileSync(k), cert, sha256: new X509Certificate(cert).fingerprint256 };
}

/** An https "Scrypted" that records every request it gets, and every decrypted byte. */
async function tlsServer(t: TestContext, c: { key: Buffer; cert: Buffer }) {
  const seen: string[] = [];
  let bytes = 0;
  const srv = https.createServer({ key: c.key, cert: c.cert }, (req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => {
      seen.push(`${req.method} ${b}`);
      res.end(JSON.stringify(fx(req.method === 'POST' ? 'login-ok.json' : 'login-anon.json')));
    });
  });
  srv.on('secureConnection', (s) => s.on('data', (d: Buffer) => (bytes += d.length)));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => {
    srv.closeAllConnections();
    srv.close();
  });
  const settle = () => new Promise((r) => setTimeout(r, 50)); // let anything already sent arrive
  return { url: `https://127.0.0.1:${(srv.address() as AddressInfo).port}`, seen, bytes: () => bytes, settle };
}

const LOGIN = { user: 'u', password: 'hunter2-fixture' };
const poll = (url: string, extra: object) => scryptedAdapter(cfg(url, extra)).poll(AbortSignal.timeout(30_000));

test('scrypted: parseFingerprint takes what openssl and browsers print, and nothing else', () => {
  const hex = 'ab'.repeat(32);
  const want = hex.toUpperCase().match(/../g)!.join(':');
  assert.equal(parseFingerprint(hex), want);
  assert.equal(parseFingerprint(want), want);
  assert.equal(parseFingerprint(`sha256 Fingerprint=${want}\n`), want);
  assert.equal(parseFingerprint(` ${want.replaceAll(':', ' ')} `), want);
  for (const bad of ['', 'x', 'ab'.repeat(20), `${hex}ab`, `zz${hex.slice(2)}`])
    assert.equal(parseFingerprint(bad), null);
});

test('scrypted: pinned fingerprint: a match logs in, an impostor never gets a byte of the request', async (t) => {
  const real = makeCert(t, 'DNS:other.example');
  const fake = makeCert(t, 'IP:127.0.0.1');
  if (!real || !fake) return t.skip('openssl not available');
  const good = await tlsServer(t, real);
  const r = await poll(good.url, { ...LOGIN, certSha256: real.sha256.toLowerCase().replaceAll(':', '') });
  assert.equal(r.entities[0].detail, 'up · login ok');
  assert.equal((await poll(good.url, { ...LOGIN, certSha256: real.sha256 })).entities[0].detail, 'up · login ok');
  assert.equal((await poll(good.url, { certSha256: real.sha256 })).entities[0].detail, 'up · no credentials set');

  const bad = await tlsServer(t, fake);
  for (const extra of [LOGIN, {}])
    await assert.rejects(
      poll(bad.url, { ...extra, certSha256: real.sha256 }),
      (e: Error) => /certificate does not match/.test(e.message) && !/hunter2|127\.0\.0\.1/.test(e.message),
    );
  await bad.settle();
  assert.deepEqual(bad.seen, []);
  assert.equal(bad.bytes(), 0);
});

test('scrypted: CA file: chain and host name are checked before anything is sent', async (t) => {
  const mine = makeCert(t, 'IP:127.0.0.1');
  const wrongName = makeCert(t, 'DNS:other.example');
  if (!mine || !wrongName) return t.skip('openssl not available');
  const good = await tlsServer(t, mine);
  assert.equal((await poll(good.url, { ...LOGIN, caFile: mine.caFile })).entities[0].detail, 'up · login ok');
  // both set: both must hold
  await assert.rejects(
    poll(good.url, { ...LOGIN, caFile: mine.caFile, certSha256: wrongName.sha256 }),
    /does not match/,
  );
  assert.equal(good.seen.length, 1);

  const bad = await tlsServer(t, wrongName);
  await assert.rejects(poll(bad.url, { ...LOGIN, caFile: mine.caFile }), /scrypted: \w*SELF_SIGNED\w*/);
  await assert.rejects(poll(bad.url, { ...LOGIN, caFile: wrongName.caFile }), /ERR_TLS_CERT_ALTNAME_INVALID/);
  await bad.settle();
  assert.deepEqual(bad.seen, []);
  assert.equal(bad.bytes(), 0);
});

test('scrypted: a broken certificate setting fails the source instead of falling back to no check', async (t) => {
  const c = makeCert(t, 'IP:127.0.0.1');
  if (!c) return t.skip('openssl not available');
  const srv = await tlsServer(t, c);
  const junk = join(c.dir, 'junk.pem');
  writeFileSync(junk, '');
  await assert.rejects(poll(srv.url, { ...LOGIN, certSha256: 'oops' }), /SCRYPTED_CERT_SHA256 is not a SHA-256/);
  await assert.rejects(poll(srv.url, { ...LOGIN, caFile: join(c.dir, 'missing.pem') }), /cannot read SCRYPTED_CA_FILE/);
  await assert.rejects(poll(srv.url, { ...LOGIN, caFile: junk }), /SCRYPTED_CA_FILE is not a PEM certificate/);
  // plain http has no certificate: the password must not go out
  const plain: string[] = [];
  const h = http.createServer((req, res) => (plain.push(req.method!), res.end('{}')));
  await new Promise<void>((r) => h.listen(0, '127.0.0.1', r));
  t.after(() => h.close());
  const url = `http://127.0.0.1:${(h.address() as AddressInfo).port}`;
  await assert.rejects(poll(url, { ...LOGIN, certSha256: c.sha256 }), /needs an https/);
  await assert.rejects(poll(url, { ...LOGIN, caFile: c.caFile }), /needs an https/);
  await srv.settle();
  assert.deepEqual([srv.seen, plain], [[], []]);
});

test('scrypted: without a certificate setting any certificate is still accepted (default unchanged)', async (t) => {
  const c = makeCert(t, 'DNS:other.example');
  if (!c) return t.skip('openssl not available');
  const srv = await tlsServer(t, c);
  assert.equal((await poll(srv.url, LOGIN)).entities[0].detail, 'up · login ok');
});

test('scrypted: with a check on, a server that never finishes the handshake times out', async (t) => {
  const srv = net.createServer(() => {});
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const socks: net.Socket[] = [];
  srv.on('connection', (s) => socks.push(s));
  t.after(() => {
    for (const s of socks) s.destroy();
    srv.close();
  });
  const a = scryptedAdapter(
    cfg(`https://127.0.0.1:${(srv.address() as AddressInfo).port}`, { ...LOGIN, certSha256: 'ab'.repeat(32) }),
  );
  await assert.rejects(a.poll(AbortSignal.timeout(200)), /scrypted: timed out/);
});
