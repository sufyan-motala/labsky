// End-to-end idle slow-down: the real main.ts polls a local fake Prometheus, and the fake counts the polls.
// main.ts runs on a clock this test moves by hand (hand-clock.ts), so every poll has an exact time and a loaded machine
// only makes the test slower. The idle factor is left at its default (10).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { Snapshot } from '@labsky/model';
import type { Advance, Advanced } from './hand-clock.ts';

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const CLOCK = new URL('./hand-clock.ts', import.meta.url).href;
const INTERVAL = 20_000; // on the hand-moved clock: costs no real time
const IDLE = INTERVAL * 10;
const STEP = 1000; // the clock moves in steps, and every poll finishes within the step that started it
const WAIT_MS = 30_000; // only a limit for a hang
const TOKEN = 'fixture-token';

const children: ReturnType<typeof spawn>[] = [];
after(() => {
  for (const c of children) if (c.exitCode === null) c.kill('SIGKILL');
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** Answers every query with an empty vector. One poll sends many queries; the first one ever seen marks a poll. */
async function fakePrometheus() {
  let polls = 0;
  let marker: string | undefined;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (b) => (body += b));
    req.on('end', () => {
      marker ??= body;
      if (body === marker) polls++;
      res.setHeader('content-type', 'application/json');
      res.end('{"status":"success","data":{"resultType":"vector","result":[]}}');
    });
  });
  server.keepAliveTimeout = 0; // a stall must not close an idle socket just as the adapter reuses it
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    get polls() {
      return polls;
    },
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** One connection per request, for the same reason as keepAliveTimeout above. */
const headers = { connection: 'close' };

/** Holds /api/stream open once its first bytes (the snapshot) are in; the returned function hangs up. */
async function view(base: string): Promise<() => void> {
  const ac = new AbortController();
  const res = await fetch(`${base}/api/stream`, {
    headers,
    signal: AbortSignal.any([ac.signal, AbortSignal.timeout(WAIT_MS * 2)]),
  });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  await reader.read();
  void (async () => {
    while (!(await reader.read()).done);
  })().catch(() => {}); // aborted
  return () => ac.abort();
}

async function scenario(historyEnv: Record<string, string>, historyOn: boolean): Promise<void> {
  const prom = await fakePrometheus();
  const child = spawn(process.execPath, ['--import', CLOCK, MAIN], {
    env: {
      PATH: process.env.PATH,
      PORT: '0',
      LISTEN_HOST: '127.0.0.1',
      LABSKY_DOCKER: '0',
      LABSKY_FLUSH_MS: '50',
      LABSKY_WEB_DIST: '/nonexistent-labsky-dist',
      LABSKY_AGENTS: 'helper', // history records nothing until there is an entity
      LABSKY_EVENT_TOKEN: TOKEN,
      LABSKY_HISTORY_SAMPLE_S: '1',
      PROMETHEUS_URL: prom.url,
      LABSKY_PROMETHEUS_INTERVAL: String(INTERVAL),
      ...historyEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  children.push(child);
  let out = '';
  let err = '';
  child.stdout!.on('data', (b) => (out += b));
  child.stderr!.on('data', (b) => (err += b));
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  let leave = () => {};
  try {
    const listening = /listening on http:\/\/[^:]+:(\d+)/;
    await until(() => listening.test(out) || child.exitCode !== null, 'main.ts to listen');
    const port = listening.exec(out)?.[1];
    assert.ok(port, `main.ts did not start: ${err}`);
    const base = `http://127.0.0.1:${port}`;

    /** Time on the hand-moved clock since the start, and when each poll began. */
    let elapsed = 0;
    const at: number[] = [];
    const lastOk = async () => {
      const res = await fetch(`${base}/api/snapshot`, { headers, signal: AbortSignal.timeout(WAIT_MS) });
      return ((await res.json()) as Snapshot).sources.find((x) => x.id === 'prometheus')?.lastOk;
    };
    /** Moves the clock while `viewers` streams are open. Returns the polls that began meanwhile. */
    const advance = async (ms: number, viewers: number): Promise<number[]> => {
      const from = at.length;
      let left = ms;
      do {
        const step = Math.min(STEP, left);
        const reply = once(child, 'message', { signal: AbortSignal.timeout(WAIT_MS) });
        child.send({ ms: step, viewers } satisfies Advance);
        const [{ now }] = (await reply) as [Advanced];
        left -= step;
        elapsed += step;
        if (prom.polls === at.length) continue;
        while (at.length < prom.polls) at.push(elapsed);
        // The next poll is scheduled when this one is through: not before that may the clock move on.
        const deadline = Date.now() + WAIT_MS;
        while ((await lastOk()) !== now) assert.ok(Date.now() < deadline, `the poll at ${elapsed} ms did not finish`);
      } while (left > 0);
      return at.slice(from);
    };

    await until(() => prom.polls > 0, 'the first poll');
    assert.deepEqual(await advance(0, 0), [0]);

    // Nobody watches: idle pace, and an event emitted meanwhile still reaches the history.
    const posted = await fetch(`${base}/api/events`, {
      method: 'POST',
      signal: AbortSignal.timeout(WAIT_MS),
      headers: { ...headers, authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'unwatched fixture event' }),
    });
    assert.equal(posted.status, 202);
    await posted.text();
    assert.deepEqual(await advance(3000, 0), []); // some history samples
    const res = await fetch(`${base}/api/history`, { headers, signal: AbortSignal.timeout(WAIT_MS) });
    assert.equal(res.status, historyOn ? 200 : 404, `history is ${historyOn ? 'on' : 'off'}`);
    const body = await res.text();
    if (historyOn) assert.match(body, /unwatched fixture event/, 'history recorded an event nobody watched');
    assert.deepEqual(await advance(IDLE + INTERVAL * 2 - elapsed, 0), [IDLE], 'unwatched: one poll per idle interval');

    // The first viewer triggers a poll at once, and the pace is normal while it stays.
    const opened = elapsed;
    leave = await view(base);
    assert.deepEqual(await advance(0, 1), [opened], 'the first viewer triggers a poll at once');
    assert.deepEqual(
      await advance(INTERVAL * 3, 1),
      [1, 2, 3].map((i) => opened + INTERVAL * i),
      'watched: one poll per interval',
    );

    // A lone viewer reloading over and over neither hammers the source nor starves it: still one poll per interval.
    const reloadFrom = elapsed;
    const reloadPolls: number[] = [];
    while (elapsed < reloadFrom + INTERVAL * 4) {
      leave();
      reloadPolls.push(...(await advance(0, 0))); // the server sees the old stream go
      leave = await view(base);
      reloadPolls.push(...(await advance(STEP, 1)));
    }
    assert.deepEqual(
      reloadPolls,
      [1, 2, 3, 4].map((i) => reloadFrom + INTERVAL * i),
      'reloading: one poll per interval',
    );

    // Everyone leaves: the poll already due at the normal pace, then idle again.
    leave();
    const left = elapsed;
    assert.deepEqual(
      await advance(INTERVAL * 2 + IDLE, 0),
      [left + INTERVAL, left + INTERVAL + IDLE],
      'after the last viewer: the poll already due, then idle',
    );
  } finally {
    leave();
    child.kill('SIGTERM');
    // main.ts's own forced exit is on the stopped clock: without this a shutdown that hangs would hang the test too.
    const force = setTimeout(() => child.kill('SIGKILL'), WAIT_MS);
    await exited;
    clearTimeout(force);
    prom.close();
  }
  assert.equal(child.exitCode, 0, `main.ts exited cleanly; stderr: ${err}`);
}

test('idle e2e: main.ts slows down unwatched, wakes for a viewer', { concurrency: true }, async (t) => {
  await Promise.all([
    t.test('history on (default)', () => scenario({}, true)),
    t.test('history off', () => scenario({ LABSKY_HISTORY_HOURS: '0' }, false)),
  ]);
});
