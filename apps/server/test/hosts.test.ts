import assert from 'node:assert/strict';
import { once } from 'node:events';
import { get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { serve } from '@hono/node-server';
import { hostGuard, hostName } from '../src/hosts.ts';
import { createApp } from '../src/http.ts';
import { Store } from '../src/store.ts';

function setup(allowedHosts?: string) {
  const store = new Store('testlab');
  store.applyResult('t', [{ id: 't:host', kind: 'host', label: 'secret-box', status: 'ok', source: 't' }]);
  store.flush();
  return createApp({
    store,
    poller: { wake: () => {} },
    config: { eventToken: 'tok', webDist: '/nonexistent-labsky-dist', allowedHosts },
  });
}

test('hostName drops the port, case and a trailing dot, and keeps IPv6 brackets', () => {
  assert.equal(hostName('Dash.Example.COM'), 'dash.example.com');
  assert.equal(hostName('dash.example.com.:8443'), 'dash.example.com');
  assert.equal(hostName('labsky:8080'), 'labsky');
  assert.equal(hostName('my_labsky'), 'my_labsky');
  assert.equal(hostName('192.168.1.10:8080'), '192.168.1.10');
  assert.equal(hostName('[::1]:8080'), '[::1]');
  assert.equal(hostName('[FD00::1]'), '[fd00::1]');
  assert.equal(hostName('[::ffff:192.0.2.1]:80'), '[::ffff:192.0.2.1]');
});

test('hostName refuses what is not a host[:port]', () => {
  for (const bad of [
    '',
    '.',
    ':8080',
    '::1',
    '[::1',
    '[evil.example]',
    '[::1].evil.example',
    '[::1]evil.example',
    'a..',
    'a:b',
    'a:80:80',
    'evil.example@localhost',
    'localhost/evil',
    'localhost, evil.example',
    'https://dash.example.com',
    '*',
  ])
    assert.equal(hostName(bad), null, bad);
});

test('unset or blank means no check at all', () => {
  for (const v of [undefined, '', '  ', ' , ,']) assert.equal(hostGuard(v), null, String(v));
});

test('a list allows its names, IP literals and localhost, and nothing else', () => {
  const ok = hostGuard(' Dash.Example.com. , labsky:8080 ');
  assert.ok(ok);
  for (const h of [
    'dash.example.com',
    'DASH.example.com:443',
    'dash.example.com.',
    'labsky',
    'localhost:8080',
    'LocalHost.',
    '127.0.0.1:8080',
    '10.0.0.5',
    '[::1]:8080',
    '[fd00::1]',
  ])
    assert.equal(ok(h), true, h);
  for (const h of [
    undefined,
    '',
    'evil.example',
    'dash.example.com.evil.example',
    'evil-dash.example.com',
    'sub.dash.example.com',
    '127.0.0.1.nip.io',
    'localhost.evil.example',
    '999.1.1.1',
  ])
    assert.equal(ok(h), false, String(h));
});

test('entries that are not host names are reported, and the list stays in force', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const ok = hostGuard('https://dash.example.com');
  assert.ok(ok);
  assert.equal(ok('dash.example.com'), false);
  assert.equal(ok('127.0.0.1'), true);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0].arguments[0]), /LABSKY_ALLOWED_HOSTS.*https:\/\/dash\.example\.com/);
});

/** A real socket: the Host header as a client sends it, which app.request() cannot show. */
async function listen(t: TestContext, allowedHosts?: string) {
  const app = setup(allowedHosts);
  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  t.after(() => {
    if ('closeAllConnections' in server) server.closeAllConnections();
    server.close();
  });
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return (path: string, host: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = get({ port, host: '127.0.0.1', path, headers: { Host: host } }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        const done = () => resolve({ status: res.statusCode ?? 0, body });
        res.on('data', (d: string) => {
          body += d;
          if (path === '/api/stream' && body.includes('\n\n')) {
            done();
            req.destroy();
          }
        });
        res.on('end', done);
      });
      req.on('error', reject);
    });
}

const DATA_PATHS = ['/', '/some/page', '/api/snapshot', '/api/stream'];

test('a foreign Host gets no data from any route', async (t) => {
  const ask = await listen(t, 'dash.example.com');
  for (const path of [...DATA_PATHS, '/api/history', '/api/showtime', '/favicon.svg', '/assets/x.js', '/healthz/x']) {
    const r = await ask(path, 'evil.example:8080');
    assert.equal(r.status, 403, path);
    assert.ok(!r.body.includes('secret-box'), path);
  }
});

test('allowed Hosts are served, and /healthz answers any Host', async (t) => {
  const ask = await listen(t, 'dash.example.com');
  for (const host of ['dash.example.com', 'Dash.Example.Com.:443', '127.0.0.1:8080', '[::1]:8080', 'localhost'])
    for (const path of DATA_PATHS) {
      const r = await ask(path, host);
      assert.equal(r.status, 200, `${host} ${path}`);
    }
  assert.match((await ask('/api/snapshot', 'dash.example.com')).body, /secret-box/);
  assert.deepEqual(await ask('/healthz', 'labsky:8080'), { status: 200, body: 'ok' });
});

test('without the setting any Host is served, as before', async (t) => {
  const ask = await listen(t);
  for (const path of DATA_PATHS) assert.equal((await ask(path, 'evil.example')).status, 200, path);
});

test('writes are refused too, and the refusal carries the security headers', async () => {
  const app = setup('dash.example.com');
  const res = await app.request('/api/events', {
    method: 'POST',
    headers: { Host: 'evil.example', Authorization: 'Bearer tok' },
    body: '{"text":"x"}',
  });
  assert.equal(res.status, 403);
  assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.match(await res.text(), /LABSKY_ALLOWED_HOSTS/);
});
