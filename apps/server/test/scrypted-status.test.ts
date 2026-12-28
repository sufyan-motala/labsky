import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { scryptedAdapter } from '../src/adapters/scrypted.ts';

/** One poll against a server that answers every request with `status` and `body`. */
async function poll(status: number, body: unknown, creds: boolean) {
  const server = createServer((_req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const auth = creds ? { user: 'u', password: 'p' } : { user: '', password: '' };
    const adapter = scryptedAdapter({
      url,
      token: '',
      certSha256: '',
      caFile: '',
      showNames: false,
      intervalMs: 15_000,
      ...auth,
    });
    return await adapter.poll(AbortSignal.timeout(30_000));
  } finally {
    server.close();
  }
}

test('scrypted: an HTTP error with a JSON body is not a healthy server or a good login', async () => {
  for (const creds of [true, false])
    for (const status of [401, 403, 404, 429])
      for (const body of [{ message: 'nope' }, { error: 'Not Found' }])
        await assert.rejects(poll(status, body, creds), new RegExp(`scrypted: HTTP ${status}`));
});

test('scrypted: a login error, which Scrypted sends as HTTP 200, keeps its meaning', async () => {
  await assert.rejects(poll(200, { error: 'bad password' }, true), /login failed/);
  const r = await poll(200, { error: 'Not logged in', hasLogin: true }, false);
  assert.equal(r.entities[0].status, 'ok');
});
