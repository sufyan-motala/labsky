import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { mapScrypted, scryptedAdapter } from '../src/adapters/scrypted.ts';

const fx = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/scrypted/${n}`, import.meta.url), 'utf8'));
const cfg = (url: string, extra = {}) => ({
  url,
  user: '',
  password: '',
  token: '',
  showNames: false,
  intervalMs: 1,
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
    const anon = await scryptedAdapter(cfg(url)).poll(AbortSignal.timeout(2000));
    assert.equal(seen[0], 'GET /login ');
    assert.equal(anon.entities.length, 1);
    const ok = await scryptedAdapter(cfg(url, { user: 'u', password: 'pw' })).poll(AbortSignal.timeout(2000));
    assert.ok(!JSON.stringify(ok).includes('example-token'));
    assert.equal(ok.entities[0].detail, 'up · login ok');
    await assert.rejects(
      scryptedAdapter(cfg(url, { user: 'u', token: 'nope' })).poll(AbortSignal.timeout(2000)),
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
    const r = await scryptedAdapter(cfg(url)).poll(AbortSignal.timeout(3000));
    assert.equal(r.entities[0].status, 'ok');
    // the global fetch stays strict: no process-wide TLS relaxation leaked from the adapter
    await assert.rejects(fetch(`${url}/login`, { signal: AbortSignal.timeout(3000) }));
  } finally {
    srv.close();
  }
});
