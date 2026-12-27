// The HTTP surface (see AGENTS.md "HTTP contract"): health, snapshot, SSE stream, event push, static web app.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants as zc, gzip } from 'node:zlib';
import { Hono } from 'hono';
import type { Context, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { compress } from 'hono/compress';
import { streamSSE } from 'hono/streaming';
import { serveStatic } from '@hono/node-server/serve-static';
import type { Snapshot } from '@labsky/model';
import type { Config } from './config.ts';
import { KeyedBuckets, TokenBucket, tokenMatches, validateEvents } from './events.ts';
import type { AgentRegistry } from './adapters/agents.ts';
import type { Showtime } from './showtime.ts';
import type { Store } from './store.ts';
import { StreamSlots } from './streams.ts';
import { type History, parseSpan, parseWhen } from './history.ts';
import { hostGuard } from './hosts.ts';

const PLACEHOLDER = '<!--labsky:snapshot-->';
const PING_MS = 25000;
/** Concurrent SSE clients. Each holds a socket, a write chain and a listener; a runaway client must not exhaust them. */
export const MAX_STREAMS = 64;
/** Unwritten SSE messages one client may queue. A stalled socket otherwise grows the chain without bound; past this we drop it (it reconnects to a fresh snapshot). */
export const MAX_BACKLOG = 32;
/** How long an ended stream may take to hand over what is still buffered before its socket is closed. */
export const STREAM_GRACE_MS = 5000;
/**
 * /api/history parses and folds the ring on the one thread everything else runs on, so it has a budget: per client, so
 * one device cannot use up another's, and overall, so many addresses cannot add up. A page load asks once. Measured
 * worst case (a noisy 24 h, 24 MB of JSON): about 0.8 s per query on a desktop-class CPU.
 */
export const HISTORY_BURST = 4;
export const HISTORY_BURST_ALL = 8;
const HISTORY_RETRY_S = 15; // one more request per client every 15 s
const HISTORY_RETRY_ALL_S = 5; // and one every 5 s for all of them together
const HISTORY_CLIENTS = 256; // client budgets remembered
const brotli = promisify(brotliCompress);
const gz = promisify(gzip);

/** Pick br, then gzip, from Accept-Encoding (q=0 means refused). */
export function pickEncoding(header: string | undefined): 'br' | 'gzip' | null {
  if (!header) return null;
  const ok = new Set<string>();
  for (const part of header.split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    const q = params.map((x) => /^\s*q=([\d.]+)/.exec(x)?.[1]).find(Boolean);
    if (name && !(q !== undefined && Number(q) === 0)) ok.add(name.trim());
  }
  return ok.has('br') ? 'br' : ok.has('gzip') ? 'gzip' : null;
}

/** Quality 4 brotli / level 4 gzip: ~3x smaller than plain for a few ms, which is what a per-load response can afford. */
export async function compressShell(html: string, enc: 'br' | 'gzip'): Promise<Buffer> {
  const buf = Buffer.from(html);
  return enc === 'br'
    ? brotli(buf, { params: { [zc.BROTLI_PARAM_QUALITY]: 4, [zc.BROTLI_PARAM_SIZE_HINT]: buf.length } })
    : gz(buf, { level: 4 });
}

/**
 * Who is asking: the peer address of the socket. X-Forwarded-For is ignored on purpose (any client can write it), so
 * everyone behind one reverse proxy or NAT counts as one client.
 */
export function clientKey(c: Pick<Context, 'env'>): string {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  return env?.incoming?.socket?.remoteAddress?.replace(/^::ffff:/i, '') ?? 'unknown';
}

/**
 * Ending a stream only queues the end behind the data already buffered: a client that stopped reading would keep its
 * socket and that data for as long as it likes. Close the socket if the response has not gone out after a grace period.
 * A client that is merely too slow for that is cut off too; it reconnects to a fresh snapshot either way.
 */
function closeIfStuck(c: Pick<Context, 'env'>): void {
  const out = (c.env as { outgoing?: ServerResponse } | undefined)?.outgoing;
  if (!out || out.destroyed) return; // the usual case: the client left by itself
  setTimeout(() => {
    if (!out.writableFinished) out.destroy();
  }, STREAM_GRACE_MS).unref();
}

const IMMUTABLE = 'public, max-age=31536000, immutable';

export interface AppDeps {
  store: Store;
  poller: { wake(): void; wakeOne?(id: string): Promise<void> | void };
  /** Short-lived agents (POST /api/agents). Absent: the endpoint answers 404. */
  agents?: AgentRegistry;
  /** Scripted synthetic busy-ness over the real lab (POST /api/showtime). Absent: 404. */
  showtime?: Showtime;
  /** Timelapse ring (GET /api/history). Absent or disabled: 404. */
  history?: History;
  config: Pick<Config, 'eventToken' | 'webDist'> & Partial<Pick<Config, 'allowedHosts'>>;
}

/** JSON that is safe inside an inline <script>: no "</script>", no "<!--", no line separators that break old parsers. */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * index.html with the snapshot inlined so first paint already has data. Every <script> in the (trusted, built)
 * template gets the per-response nonce, which is what the CSP allows.
 */
export function renderIndex(template: string, snap: Snapshot, nonce: string): string {
  const html = template.replace(/<script\b/gi, `<script nonce="${nonce}"`);
  const inline = `<script nonce="${nonce}">window.__LABSKY__=${scriptJson(snap)}</script>`;
  // split/join, not String.replace: the JSON may contain "$&"-style patterns that replace() would expand
  if (html.includes(PLACEHOLDER)) return html.split(PLACEHOLDER).join(inline);
  if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, () => `${inline}</head>`);
  return inline + html;
}

export function csp(nonce?: string): string {
  return [
    "default-src 'self'",
    nonce ? `script-src 'self' 'nonce-${nonce}'` : "script-src 'self'",
    "style-src 'self' 'unsafe-inline'", // style attributes from the HUD; no script can run through CSS
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    // No frame-ancestors: labsky is read-only and lives in kiosk iframes, often inside a file:// page, which
    // `frame-ancestors *` does not match (Chromium then shows a blank sad-page frame).
  ].join('; ');
}

const NOT_BUILT = `<!doctype html><meta charset="utf-8"><title>labsky</title>
<body style="font:16px system-ui;background:#05060a;color:#cbd5e1;padding:2rem">
<h1>labsky</h1><p>The server is running, but the web app is not built.</p>
<p>Run <code>npm run build</code> (or set <code>LABSKY_WEB_DIST</code>). The API works: <a href="/api/snapshot" style="color:#7dd3fc">/api/snapshot</a>.</p>`;

function readIndex(dist: string): string | null {
  try {
    return readFileSync(join(dist, 'index.html'), 'utf8');
  } catch {
    return null;
  }
}

/** Set a header on whatever response the downstream handler produced (works for static and streamed bodies too). */
const afterHeaders =
  (fn: (h: Headers, status: number) => void): MiddlewareHandler =>
  async (c, next) => {
    await next();
    fn(c.res.headers, c.res.status);
  };

export function createApp({ store, poller, config, agents, showtime, history }: AppDeps): Hono {
  const app = new Hono();
  const template = readIndex(config.webDist); // read once; a rebuilt web app needs a server restart
  const bucket = new TokenBucket(20, 50);

  app.use(
    '*',
    afterHeaders((h) => {
      h.set('X-Content-Type-Options', 'nosniff');
      h.set('Referrer-Policy', 'no-referrer');
      if (!h.has('Content-Security-Policy')) h.set('Content-Security-Policy', csp());
    }),
  );

  // Ahead of every route, so none can be added that skips it. /healthz says only "ok" and stays open to probes.
  const hostAllowed = hostGuard(config.allowedHosts);
  if (hostAllowed) {
    app.use('*', async (c, next) => {
      if (c.req.path === '/healthz' || hostAllowed(c.req.header('Host'))) return next();
      c.header('Cache-Control', 'no-store');
      return c.text('forbidden: this host name is not in LABSKY_ALLOWED_HOSTS', 403);
    });
  }

  app.get('/healthz', (c) => c.text('ok'));

  app.get('/api/snapshot', compress(), (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(store.snapshot());
  });

  // ?from=&to= : ms epoch, or a negative age ("-6h", "-90m", "-30s"). ?step= : seconds (or "90s"/"5m"). Defaults: the
  // whole window, one frame per recording interval. Read-only and bounded: a response never holds > 4000 frames.
  const historyPerClient = new KeyedBuckets(1 / HISTORY_RETRY_S, HISTORY_BURST, HISTORY_CLIENTS);
  const historyAll = new TokenBucket(1 / HISTORY_RETRY_ALL_S, HISTORY_BURST_ALL);
  app.get('/api/history', compress(), (c) => {
    if (!history?.enabled) return c.json({ error: 'history is off' }, 404);
    if (history.oldest === null) return c.json({ error: 'no history yet' }, 404);
    if (!historyPerClient.take(clientKey(c)) || !historyAll.take()) {
      c.header('Retry-After', String(HISTORY_RETRY_S));
      return c.json({ error: 'rate limited' }, 429);
    }
    const now = Date.now();
    const res = history.query({
      from: parseWhen(c.req.query('from'), now),
      to: parseWhen(c.req.query('to'), now),
      step: parseSpan(c.req.query('step'), 1000),
    });
    if (!res) return c.json({ error: 'no history yet' }, 404);
    c.header('Cache-Control', 'no-store');
    return c.json(res);
  });

  const slots = new StreamSlots(MAX_STREAMS);
  app.get('/api/stream', (c) => {
    if (c.req.method === 'HEAD') return c.body(null, 200, { 'Content-Type': 'text/event-stream' }); // nothing to stream
    const slot = slots.open(clientKey(c));
    if (!slot) {
      c.header('Retry-After', '10');
      return c.json({ error: 'too many streams' }, 503);
    }
    c.header('X-Accel-Buffering', 'no'); // tell reverse proxies not to buffer the stream
    return streamSSE(c, async (stream) => {
      try {
        const firstWatcher = store.watchers === 0;
        // Snapshot and subscribe in the same tick so no flush can fall between them; writes are chained to keep order.
        let chain: Promise<unknown> = stream.writeSSE({
          event: 'snapshot',
          data: JSON.stringify(store.snapshot()),
          retry: 3000,
        });
        // A write to a client that has gone rejects; swallow it and end the stream, or it surfaces as an unhandled rejection.
        let abort: () => void = () => {};
        chain = chain.catch(() => abort());
        let pending = 0;
        const send = (event: string, data: string) => {
          if (pending >= MAX_BACKLOG) return abort(); // slow/stalled client: stop queueing, let it resync
          pending++;
          chain = chain
            .then(() => stream.writeSSE({ event, data }))
            .catch(() => abort())
            .finally(() => pending--);
        };
        const unsubscribe = store.subscribe((f) => send('delta', f.json()));
        if (firstWatcher) poller.wake(); // polls were slowed down while nobody watched: refresh now
        const ping = setInterval(() => send('ping', String(Date.now())), PING_MS);
        await new Promise<void>((resolve) => {
          abort = resolve;
          slot.close = resolve;
          stream.onAbort(resolve);
          const sig = c.req.raw.signal;
          if (sig.aborted) resolve();
          else sig.addEventListener('abort', () => resolve(), { once: true });
        });
        clearInterval(ping);
        unsubscribe();
      } finally {
        slots.release(slot); // also when setting the stream up threw
        closeIfStuck(c);
      }
    });
  });

  // Auth first, then the shared rate limit: otherwise anyone who can reach the port could drain the bucket with
  // bad-token requests and silence legitimate events. Bad tokens only touch their own (cheap) bucket.
  const badAuth = new TokenBucket(5, 20);
  const authorize = (c: Context): Response | null => {
    if (!tokenMatches(c.req.header('Authorization'), config.eventToken)) {
      if (!badAuth.take()) return c.json({ error: 'rate limited' }, 429);
      c.header('WWW-Authenticate', 'Bearer');
      return c.json({ error: 'unauthorized' }, 401);
    }
    return bucket.take() ? null : c.json({ error: 'rate limited' }, 429);
  };
  app.use('/api/events', async (c, next) => {
    if (!config.eventToken) return c.json({ error: 'not found' }, 404); // push is off unless a token is configured
    return next();
  });
  app.post(
    '/api/events',
    bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: 'body too large (max 64 KB)' }, 413) }),
    async (c) => {
      const denied = authorize(c);
      if (denied) return denied;
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'body must be JSON' }, 400);
      }
      const v = validateEvents(body);
      if (!v.ok) return c.json({ error: v.error }, 400);
      if (v.events.length > 1 && !bucket.take(v.events.length - 1)) return c.json({ error: 'rate limited' }, 429);
      const ids = v.events.map((e) => store.addEvent(e).id);
      return c.json({ accepted: ids.length, ids }, 202);
    },
  );

  // The write-ish endpoints below share the events token and rate limit. They only add short-lived, clearly marked
  // things (an agent body, a synthetic show); none of them can change the lab itself.
  const guard = (c: Context): Response | null => {
    if (!config.eventToken) return c.json({ error: 'not found' }, 404);
    return authorize(c);
  };
  const bodyJson = async (c: Context): Promise<Record<string, unknown> | null> => {
    try {
      const b = (await c.req.json()) as unknown;
      return b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  const small = bodyLimit({ maxSize: 4 * 1024, onError: (c) => c.json({ error: 'body too large (max 4 KB)' }, 413) });

  if (agents) {
    app.post('/api/agents', small, async (c) => {
      const denied = guard(c);
      if (denied) return denied;
      const body = await bodyJson(c);
      if (!body) return c.json({ error: 'body must be a JSON object' }, 400);
      const r = agents.upsert(body);
      if (!r.ok) return c.json({ error: r.error }, 400);
      await poller.wakeOne?.('agents'); // draw the body now: the caller's next event may point at it
      return c.json({ name: r.name }, 200);
    });
    app.delete('/api/agents/:name', async (c) => {
      const denied = guard(c);
      if (denied) return denied;
      const removed = agents.remove(c.req.param('name'));
      if (removed) await poller.wakeOne?.('agents');
      return removed ? c.body(null, 204) : c.json({ error: 'no such agent' }, 404);
    });
  }

  if (showtime) {
    app.get('/api/showtime', (c) => guard(c) ?? c.json(showtime.status()));
    app.post('/api/showtime', small, async (c) => {
      const denied = guard(c);
      if (denied) return denied;
      const body = (await bodyJson(c)) ?? {};
      const seconds = body.seconds === undefined ? undefined : Number(body.seconds);
      const intensity = body.intensity === undefined ? undefined : Number(body.intensity);
      return c.json(showtime.start(seconds, intensity), 202);
    });
    app.delete('/api/showtime', (c) => {
      const denied = guard(c);
      if (denied) return denied;
      showtime.stop();
      return c.json(showtime.status());
    });
  }

  app.all('/api/*', (c) => c.json({ error: 'not found' }, 404));

  if (template !== null) {
    const assets = serveStatic({ root: config.webDist, precompressed: true });
    app.get(
      '/assets/*',
      afterHeaders((h, status) => status === 200 && h.set('Cache-Control', IMMUTABLE)),
      assets,
      (c) => c.text('not found', 404), // never answer a missing chunk with index.html (MIME errors, cached forever)
    );
    // Other files at the dist root (favicon, manifest, robots.txt): short cache, they are not content-hashed.
    const rootFiles = serveStatic({ root: config.webDist, precompressed: true });
    app.get('*', async (c, next) => {
      const p = c.req.path;
      if (!/\.[a-z0-9]+$/i.test(p) || /\/index\.html$/i.test(p)) return next();
      const res = await rootFiles(c, async () => {});
      if (res) {
        res.headers.set('Cache-Control', 'public, max-age=3600');
        return res;
      }
      return c.text('not found', 404);
    });
  }

  // SPA fallback: the app shell with the current snapshot inlined, compressed (the per-response nonce rules out
  // sharing one compressed body between loads; compressing ~50 KB at a low quality costs a few ms).
  app.get('*', async (c) => {
    c.header('Cache-Control', 'no-cache');
    c.header('Vary', 'Accept-Encoding');
    if (template === null) return c.html(NOT_BUILT);
    const nonce = randomBytes(16).toString('base64');
    c.header('Content-Security-Policy', csp(nonce));
    const html = renderIndex(template, store.snapshot(), nonce);
    const enc = pickEncoding(c.req.header('Accept-Encoding'));
    if (!enc) return c.html(html);
    c.header('Content-Encoding', enc);
    c.header('Content-Type', 'text/html; charset=UTF-8');
    return c.body(new Uint8Array(await compressShell(html, enc)));
  });

  return app;
}
