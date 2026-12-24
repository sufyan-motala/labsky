// What happens to the TCP socket once the server ends an SSE stream. Real sockets, observed from the server side: a
// client that has stopped reading does not notice that its connection was closed.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { serve } from '@hono/node-server';
import { MAX_STREAMS, STREAM_GRACE_MS, createApp } from '../src/http.ts';
import { Store } from '../src/store.ts';

const HOG = '127.0.0.2';
const OTHER = '127.0.0.1';
const WAIT_MS = 10_000;
/** More than the kernel buffers of both ends of a loopback connection hold, so a paused client leaves some in node. */
const HUGE = 32 * 1024 * 1024;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

interface Client {
  sock: Socket;
  /** The server's end of the same connection. */
  peer: Socket;
  text: string;
  closed: boolean;
  get(path: string): void;
}

async function start() {
  const store = new Store('fixture-lab');
  const app = createApp({
    store,
    poller: { wake() {} },
    config: { eventToken: '', webDist: '/nonexistent-labsky-dist' },
  });
  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  const peers = new Map<number, Socket>();
  server.on('connection', (s: Socket) => peers.set(s.remotePort!, s));
  await new Promise<void>((r) => (server.listening ? r() : server.once('listening', r)));
  const port = (server.address() as AddressInfo).port;
  const clients: Client[] = [];

  /** Connects and asks for a stream; with `paused` it never reads a byte. */
  async function stream(localAddress: string, paused = false): Promise<Client> {
    const sock = connect({ port, host: '127.0.0.1', localAddress });
    sock.on('error', () => {});
    await new Promise<void>((resolve, reject) => {
      sock.once('connect', resolve);
      sock.once('error', reject);
    });
    await until(() => peers.has(sock.localPort!), 'the server to accept');
    const c: Client = {
      sock,
      peer: peers.get(sock.localPort!)!,
      text: '',
      closed: false,
      get: (path) => void sock.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`),
    };
    clients.push(c);
    sock.on('close', () => (c.closed = true));
    if (paused) sock.pause();
    else sock.on('data', (b) => (c.text += b.toString('latin1')));
    const before = store.watchers;
    c.get('/api/stream');
    if (paused) await until(() => store.watchers > before, 'the paused client to subscribe');
    else await until(() => c.text.includes('event: snapshot'), 'the snapshot');
    return c;
  }

  return {
    store,
    stream,
    /** HOG takes every slot; its newest stream, which is the next one to be evicted, is returned apart. */
    async fill(opts: { paused: boolean; huge?: boolean }) {
      const rest: Client[] = [];
      for (let i = 0; i < MAX_STREAMS - 1; i++) rest.push(await stream(HOG));
      const real = store.snapshot;
      // only the victim gets the huge message, or every other stream would carry it too
      if (opts.huge) store.snapshot = () => ({ ...real.call(store), site: 'x'.repeat(HUGE) });
      const victim = await stream(HOG, opts.paused);
      store.snapshot = real;
      assert.equal(store.watchers, MAX_STREAMS);
      return { victim, rest };
    },
    announce(text: string) {
      store.addEvent({ source: 'fixture', text });
      store.flush();
    },
    async stop() {
      for (const c of clients) c.sock.destroy();
      if ('closeAllConnections' in server) server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

// Side by side: each one mostly waits for the grace period.
describe('SSE sockets after the server ends a stream', { concurrency: true }, () => {
  test('evicted while not reading, data still buffered: closed after the grace period', async () => {
    const s = await start();
    try {
      const { victim, rest } = await s.fill({ paused: true, huge: true });
      const t0 = Date.now();
      const kiosk = await s.stream(OTHER);
      assert.equal(s.store.watchers, MAX_STREAMS, 'one stream was evicted');
      assert.ok(victim.peer.writableLength > 0, 'precondition: the client left data in the server');
      await until(() => victim.peer.destroyed, 'the server to close the stalled socket');
      const took = Date.now() - t0;
      assert.ok(took >= STREAM_GRACE_MS - 100, `the client gets the grace period to catch up (${took} ms)`);
      assert.ok(took < STREAM_GRACE_MS + 3000, `closed after ${took} ms`);
      s.announce('after the cut');
      await until(() => [kiosk, ...rest].every((c) => c.text.includes('after the cut')), 'all others to stay live');
    } finally {
      await s.stop();
    }
  });

  test('evicted while not reading, everything already in the kernel buffers: closed too', async () => {
    const s = await start();
    try {
      const { victim } = await s.fill({ paused: true });
      const t0 = Date.now();
      await s.stream(OTHER);
      await until(() => victim.peer.destroyed, 'the server to close the idle socket');
      const took = Date.now() - t0;
      assert.ok(took < STREAM_GRACE_MS + 3000, `closed after ${took} ms`);
    } finally {
      await s.stop();
    }
  });

  test('evicted while reading: complete response, and the connection outlives the grace timer when reused', async () => {
    const s = await start();
    try {
      const { victim, rest } = await s.fill({ paused: false });
      const kiosk = await s.stream(OTHER);
      await until(() => victim.text.endsWith('\r\n0\r\n\r\n'), 'the last chunk of the evicted response');
      assert.match(victim.text, /^HTTP\/1\.1 200 /);
      assert.match(victim.text, /transfer-encoding: chunked/i);
      assert.equal(victim.closed, false, 'keep-alive');

      // free a slot, then stream again over the same connection, right across the moment the timer fires
      rest.pop()!.sock.destroy();
      await until(() => s.store.watchers === MAX_STREAMS - 1, 'a free slot');
      victim.text = '';
      victim.get('/api/stream');
      await until(() => victim.text.includes('event: snapshot'), 'the second stream');
      await sleep(STREAM_GRACE_MS + 500);
      assert.equal(victim.peer.destroyed, false);
      s.announce('after the timer');
      const live = [victim, kiosk, ...rest];
      await until(() => live.every((c) => c.text.includes('after the timer')), 'every stream to stay live');
      assert.ok(live.every((c) => !c.closed));
    } finally {
      await s.stop();
    }
  });

  test('evicted, then gone before the grace timer fires: no unhandled rejection, the server carries on', async () => {
    const s = await start();
    const errors: unknown[] = [];
    const note = (e: unknown) => void errors.push(e);
    process.on('unhandledRejection', note);
    process.on('uncaughtException', note);
    try {
      const { victim } = await s.fill({ paused: true, huge: true });
      const kiosk = await s.stream(OTHER);
      assert.ok(victim.peer.writableLength > 0, 'precondition: the response is unfinished');
      victim.sock.resetAndDestroy();
      await until(() => victim.peer.destroyed, 'the server to notice');
      await sleep(STREAM_GRACE_MS + 500);
      assert.deepEqual(errors, []);
      s.announce('still here');
      await until(() => kiosk.text.includes('still here'), 'the other stream to stay live');
    } finally {
      process.off('unhandledRejection', note);
      process.off('uncaughtException', note);
      await s.stop();
    }
  });
});
