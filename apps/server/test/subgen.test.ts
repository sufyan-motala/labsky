import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mapSubgen, parseVersion, subgenAdapter, subgenEvents } from '../src/adapters/subgen.ts';

const status = JSON.parse(readFileSync(new URL('./fixtures/subgen/status.json', import.meta.url), 'utf8'));

test('subgen: parse version string', () => {
  assert.deepEqual(parseVersion(status.version), { version: '2026.12.2', build: 'whisper.cpp (Docker)' });
  assert.deepEqual(parseVersion('weird'), { build: 'weird' });
});

test('subgen: weak keyed entity, liveness only', () => {
  const e = mapSubgen(status);
  assert.equal(e.weak, true);
  assert.deepEqual(e.keys, ['app:subgen', 'svc:subgen']);
  assert.deepEqual(e.metrics, { up: 1 });
  assert.equal(e.detail, 'up · v2026.12.2 · whisper.cpp (Docker)');
});

test('subgen: version change line, first poll silent', () => {
  assert.deepEqual(subgenEvents(undefined, 'Subgen 1'), []);
  assert.deepEqual(subgenEvents('Subgen 1', 'Subgen 1'), []);
  assert.equal(subgenEvents('Subgen 1.0', 'Subgen 2.0, x')[0].text, 'subgen now running v2.0');
});

test('subgen: adapter polls /status; HTTP failure throws without the URL', async () => {
  let code = 200;
  const srv = http.createServer((req, res) => {
    res
      .writeHead(code, { 'content-type': 'application/json' })
      .end(req.url === '/status' ? JSON.stringify(status) : '{}');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`;
  try {
    const a = subgenAdapter({ url, showNames: false, intervalMs: 15_000 });
    const r = await a.poll(AbortSignal.timeout(30_000));
    assert.equal(r.entities[0].id, 'subgen:subgen');
    code = 503;
    await assert.rejects(
      a.poll(AbortSignal.timeout(30_000)),
      (e: Error) => /503/.test(e.message) && !e.message.includes('127.0.0.1'),
    );
  } finally {
    srv.close();
  }
});
