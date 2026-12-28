// End-to-end SSE: real HTTP server on an OS-assigned port, real clients (fetch streaming / raw TCP). Nothing is mocked.
// Part 1 wires Store + createApp + serve exactly like main.ts, so the test controls the data.
// Part 2 spawns the real main.ts (DEMO=1) to prove the production entry point streams too.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import type { Delta, Snapshot } from '@labsky/model';
import { MAX_BACKLOG, STREAM_GRACE_MS, createApp } from '../src/http.ts';
import { Store } from '../src/store.ts';

const FLUSH_MS = 25; // the LABSKY_FLUSH_MS equivalent for the in-process wiring
const WAIT_MS = 10_000; // generous upper bound; events are awaited, never slept for

interface Msg {
  event: string;
  data: string;
}

/** Incremental SSE parser: feed chunks, get whole messages (blank-line terminated). */
class SseParser {
  private buf = '';
  push(chunk: string): Msg[] {
    this.buf += chunk;
    const out: Msg[] = [];
    let i: number;
    while ((i = this.buf.indexOf('\n\n')) >= 0) {
      const block = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 2);
      let event = 'message';
      const data: string[] = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
      }
      if (data.length || block.includes('event:')) out.push({ event, data: data.join('\n') });
    }
    return out;
  }
}

/** A streaming fetch client with an awaitable message queue. */
class StreamClient {
  private ac = new AbortController();
  private parser = new SseParser();
  private queue: Msg[] = [];
  private waiters: (() => void)[] = [];
  ended = false;
  res!: Response;

  static async open(base: string): Promise<StreamClient> {
    const c = new StreamClient();
    c.res = await fetch(`${base}/api/stream`, {
      signal: AbortSignal.any([c.ac.signal, AbortSignal.timeout(WAIT_MS * 3)]),
    });
    void c.pump();
    return c;
  }

  private async pump(): Promise<void> {
    const dec = new TextDecoder();
    try {
      for await (const chunk of this.res.body!) {
        this.queue.push(...this.parser.push(dec.decode(chunk, { stream: true })));
        for (const w of this.waiters.splice(0)) w();
      }
    } catch {
      /* aborted or reset: same as ended */
    }
    this.ended = true;
    for (const w of this.waiters.splice(0)) w();
  }

  /** Next message matching `want` (others are skipped); rejects on timeout or if the stream ended first. */
  async next(want: (m: Msg) => boolean = () => true): Promise<Msg> {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      while (this.queue.length) {
        const m = this.queue.shift()!;
        if (want(m)) return m;
      }
      if (this.ended) throw new Error('stream ended while waiting for a message');
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('timed out waiting for an SSE message');
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, left);
        this.waiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }

  async untilEnded(): Promise<void> {
    const deadline = Date.now() + WAIT_MS;
    while (!this.ended) {
      if (Date.now() > deadline) throw new Error('stream did not end');
      await new Promise<void>((r) => this.waiters.push(r));
    }
  }

  close(): void {
    this.ac.abort();
  }
}

async function until(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const host = (id: string, label: string, status: 'ok' | 'warn' = 'ok') => ({
  id,
  kind: 'host' as const,
  label,
  status,
  source: 'fixture',
});

/** Store + real Hono app + real node server on port 0, flushed on a timer like main.ts does. */
async function startServer() {
  const store = new Store('fixture-lab');
  store.applyResult('fixture', [host('fixture:alpha', 'alpha'), host('fixture:beta', 'beta')]);
  store.flush();
  const app = createApp({
    store,
    poller: { wake: () => {} },
    config: { eventToken: '', webDist: '/nonexistent-labsky-dist' },
  });
  const flusher = setInterval(() => store.flush(), FLUSH_MS);
  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((resolve) => (server.listening ? resolve() : server.once('listening', resolve)));
  const port = (server.address() as AddressInfo).port;
  return {
    store,
    port,
    base: `http://127.0.0.1:${port}`,
    connections: () =>
      new Promise<number>((resolve, reject) => server.getConnections((e, n) => (e ? reject(e) : resolve(n)))),
    async stop() {
      clearInterval(flusher);
      if ('closeAllConnections' in server) server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('SSE e2e: snapshot first, then upsert/patch deltas, then a fresh snapshot on reconnect', async () => {
  const s = await startServer();
  const clients: StreamClient[] = [];
  try {
    const a = await StreamClient.open(s.base);
    clients.push(a);
    assert.equal(a.res.status, 200);
    assert.match(a.res.headers.get('content-type') ?? '', /text\/event-stream/);

    // (1) the very first message is the snapshot
    const first = await a.next();
    assert.equal(first.event, 'snapshot');
    const snap = JSON.parse(first.data) as Snapshot;
    assert.equal(snap.site, 'fixture-lab');
    assert.deepEqual(snap.entities.map((e) => e.id).sort(), ['fixture:alpha', 'fixture:beta']);

    // (2a) a brand-new entity arrives as an upsert
    s.store.applyResult('fixture', [
      host('fixture:alpha', 'alpha'),
      host('fixture:beta', 'beta'),
      host('fixture:gamma', 'gamma'),
    ]);
    const d1 = JSON.parse((await a.next((m) => m.event === 'delta')).data) as Delta;
    assert.ok(d1.rev > snap.rev);
    assert.deepEqual(
      d1.upsert?.map((e) => e.id),
      ['fixture:gamma'],
    );
    assert.equal(d1.patch, undefined);

    // (2b) a change to a known entity arrives as a field-level patch
    s.store.applyResult('fixture', [
      host('fixture:alpha', 'alpha', 'warn'),
      host('fixture:beta', 'beta'),
      host('fixture:gamma', 'gamma'),
    ]);
    const d2 = JSON.parse((await a.next((m) => m.event === 'delta')).data) as Delta;
    assert.ok(d2.rev > d1.rev);
    assert.equal(d2.upsert, undefined);
    assert.equal(d2.patch?.length, 1);
    assert.equal(d2.patch?.[0]?.id, 'fixture:alpha');
    assert.equal(d2.patch?.[0]?.status, 'warn');

    // (4) reconnect: the new client's first message is a fresh snapshot reflecting everything that happened
    a.close();
    await until(() => s.store.watchers === 0, 'first client to unsubscribe');
    s.store.applyResult('fixture', [host('fixture:alpha', 'alpha', 'warn'), host('fixture:gamma', 'gamma')]); // beta gone
    s.store.flush();
    const b = await StreamClient.open(s.base);
    clients.push(b);
    const again = await b.next();
    assert.equal(again.event, 'snapshot');
    const snap2 = JSON.parse(again.data) as Snapshot;
    assert.ok(snap2.rev >= d2.rev);
    assert.deepEqual(snap2.entities.map((e) => e.id).sort(), ['fixture:alpha', 'fixture:gamma']);
    assert.equal(snap2.entities.find((e) => e.id === 'fixture:alpha')?.status, 'warn');
  } finally {
    for (const c of clients) c.close();
    await s.stop();
  }
});

test('SSE e2e: a client that stops reading is cut off once its backlog passes MAX_BACKLOG, and resyncs on reconnect', async () => {
  const s = await startServer();
  let slow: ReturnType<typeof connect> | undefined;
  let fast: StreamClient | undefined;
  let fresh: StreamClient | undefined;
  try {
    // A raw TCP client that sends the request and then never reads (paused socket, tiny receive buffer).
    slow = connect({ port: s.port, host: '127.0.0.1' });
    slow.on('error', () => {});
    await new Promise<void>((resolve) => slow!.once('connect', resolve));
    slow.pause();
    slow.write(`GET /api/stream HTTP/1.1\r\nHost: 127.0.0.1:${s.port}\r\nAccept: text/event-stream\r\n\r\n`);
    let slowEnded = false;
    let slowBytes = 0;
    slow.on('data', (b) => (slowBytes += b.length));
    slow.once('close', () => (slowEnded = true));

    // A healthy client alongside it must keep receiving everything.
    fast = await StreamClient.open(s.base);
    assert.equal((await fast.next()).event, 'snapshot');
    await until(() => s.store.watchers === 2, 'both clients subscribed');

    // Big deltas (~1 MB each) fill the kernel socket buffers, so the slow client's writes stop completing and the
    // server-side queue grows. Keep producing until the server drops it (cap is MAX_BACKLOG unwritten messages).
    const filler = 'x'.repeat(1024 * 1024);
    let sent = 0;
    while (s.store.watchers === 2) {
      assert.ok(sent < 4000, 'slow client was never dropped');
      s.store.applyResult('fixture', [host('fixture:alpha', `${filler}${sent}`), host('fixture:beta', 'beta')]);
      s.store.flush();
      sent++;
      // let the event loop run so socket writes progress and the healthy client drains
      await fast.next((m) => m.event === 'delta');
    }
    assert.equal(s.store.watchers, 1, 'only the slow client was dropped');
    assert.ok(
      sent > MAX_BACKLOG,
      `dropped after ${sent} deltas, which is more than the cap of ${MAX_BACKLOG} (buffers absorbed some)`,
    );

    // The healthy client is unaffected and still live.
    s.store.applyResult('fixture', [host('fixture:alpha', 'alpha', 'warn'), host('fixture:beta', 'beta')]);
    const live = JSON.parse((await fast.next((m) => m.event === 'delta' && !m.data.includes(filler))).data) as Delta;
    assert.equal(live.patch?.[0]?.status, 'warn');

    // The dropped client is disconnected: once it reads again it sees the stream end, having missed most deltas.
    slow.resume();
    await until(() => slowEnded, 'slow client connection to close');
    assert.ok(slowBytes > 0);

    // (4 again) it reconnects to a fresh snapshot with the current state, not a replay of what it missed.
    fresh = await StreamClient.open(s.base);
    const snap = JSON.parse((await fresh.next()).data) as Snapshot;
    assert.equal(snap.entities.find((e) => e.id === 'fixture:alpha')?.label, 'alpha');
    assert.equal(snap.entities.find((e) => e.id === 'fixture:alpha')?.status, 'warn');
    assert.equal(snap.rev, s.store.rev);
  } finally {
    slow?.destroy();
    fast?.close();
    fresh?.close();
    await s.stop();
  }
});

test('SSE e2e: a dropped client that never reads again loses its socket after the grace period', async () => {
  const s = await startServer();
  const slow = connect({ port: s.port, host: '127.0.0.1' });
  try {
    slow.on('error', () => {});
    slow.pause();
    slow.write(`GET /api/stream HTTP/1.1\r\nHost: 127.0.0.1:${s.port}\r\n\r\n`);
    await until(() => s.store.watchers === 1, 'client subscribed');
    const filler = 'x'.repeat(1024 * 1024);
    for (let i = 0; s.store.watchers === 1; i++) {
      assert.ok(i < 4000, 'slow client was never dropped');
      s.store.applyResult('fixture', [host('fixture:alpha', `${filler}${i}`)]);
      s.store.flush();
      await new Promise((r) => setImmediate(r));
    }
    assert.equal(await s.connections(), 1, 'still draining');
    const deadline = Date.now() + STREAM_GRACE_MS + 30_000; // only a limit for a hang: without the timer it stays open for good
    while ((await s.connections()) > 0) {
      assert.ok(Date.now() < deadline, 'socket still open although the client never reads');
      await new Promise((r) => setTimeout(r, 50));
    }
  } finally {
    slow.destroy();
    await s.stop();
  }
});

// ---- Part 2: the real main.ts ----

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const children: ReturnType<typeof spawn>[] = [];
after(() => {
  for (const c of children) if (c.exitCode === null) c.kill('SIGKILL');
});

test('SSE e2e: the real main.ts (DEMO=1, port 0, short flush) streams a snapshot then deltas', async () => {
  const child = spawn(process.execPath, [MAIN], {
    env: {
      PATH: process.env.PATH,
      DEMO: '1',
      PORT: '0',
      LISTEN_HOST: '127.0.0.1',
      LABSKY_FLUSH_MS: '50',
      LABSKY_WEB_DIST: '/nonexistent-labsky-dist',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let out = '';
  let err = '';
  child.stdout!.on('data', (b) => (out += b));
  child.stderr!.on('data', (b) => (err += b));
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  let client: StreamClient | undefined;
  try {
    await until(() => /listening on http:\/\/[^:]+:\d+/.test(out) || child.exitCode !== null, 'main.ts to listen');
    const m = /listening on http:\/\/[^:]+:(\d+)/.exec(out);
    assert.ok(m, `main.ts did not start: ${err}`);
    const base = `http://127.0.0.1:${m[1]}`;
    client = await StreamClient.open(base);
    const first = await client.next();
    assert.equal(first.event, 'snapshot');
    const snap = JSON.parse(first.data) as Snapshot;
    assert.ok(Array.isArray(snap.entities));
    const delta = JSON.parse((await client.next((x) => x.event === 'delta')).data) as Delta;
    assert.ok(delta.rev > snap.rev);
  } finally {
    client?.close();
    child.kill('SIGTERM');
    await exited;
  }
  assert.equal(child.exitCode, 0, `main.ts exited cleanly on SIGTERM; stderr: ${err}`);
});
