// Scrypted (cameras/NVR): liveness and login health only.
// Read from the Scrypted server source (koush/scrypted): the HTTP surface is `GET/POST /login`, `/logout`,
// `/web/component/*` (admin: backup, script install/deploy: never touched here) and plugin endpoints under
// `/endpoint/<plugin>/...`. There is NO REST device list: devices, motion and doorbell state live behind an
// engine.io RPC socket (what the web UI and `@scrypted/client` use). Speaking that needs a new dependency, so this
// adapter does not fake camera counts or motion events. For motion lines, have a Scrypted automation or script
// POST to labsky's `/api/events`. No snapshot/stream/image endpoint is ever requested.
//
// What it does: `GET /login` (no credentials needed) proves the server is up. With SCRYPTED_USER plus
// SCRYPTED_PASSWORD (or SCRYPTED_TOKEN, which Scrypted also accepts as the password) it does `POST /login` and
// reports an auth problem, so a changed password shows up as a failing source instead of silence.
// Scrypted serves HTTPS with a self-signed certificate: verification is disabled for THIS adapter's requests only,
// via a per-request option on node:https (no global setting, no env var, no new dependency).
// One weak service body (keys app:/svc:scrypted) so the Docker container stays primary.
import http from 'node:http';
import https from 'node:https';
import type { Entity } from '@labsky/model';
import type { Config } from '../config.ts';
import type { Adapter } from './types.ts';
import { baseUrl } from './util.ts';

export interface LoginReply {
  /** present on a successful login */
  authorization?: string;
  username?: string;
  error?: string;
  hasLogin?: boolean;
}

/**
 * One JSON request. `rejectUnauthorized: false` is set on this single request when the URL is https: Scrypted's
 * default certificate is self-signed. Error text never includes the URL, headers or body.
 */
export function requestJson(
  url: string,
  signal: AbortSignal,
  opts: { method?: 'GET' | 'POST'; body?: unknown } = {},
): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      reject(new Error('scrypted: bad SCRYPTED_URL'));
      return;
    }
    const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(
      u,
      {
        method: opts.method ?? 'GET',
        signal,
        headers: {
          accept: 'application/json',
          ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        },
        ...(u.protocol === 'https:' ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > 1_000_000) req.destroy(new Error('too large'));
          else chunks.push(c);
        });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
          } catch {
            reject(new Error(`scrypted: HTTP ${res.statusCode ?? 0}, response is not JSON`));
          }
        });
      },
    );
    req.on('error', (err: Error & { code?: string }) =>
      reject(new Error(signal.aborted ? 'scrypted: timed out' : `scrypted: ${err.code ?? err.message}`)),
    );
    if (payload) req.write(payload);
    req.end();
  });
}

/** Turn a /login reply into the entity, or throw when the credentials were rejected. */
export function mapScrypted(reply: LoginReply, loggedIn: boolean): Entity {
  if (reply.error && loggedIn) throw new Error(`scrypted: login failed (${String(reply.error).slice(0, 40)})`);
  let detail = 'up';
  if (loggedIn) detail = 'up · login ok';
  else if (reply.hasLogin) detail = 'up · no credentials set';
  else if (reply.hasLogin === false) detail = 'up · first-run (no admin user yet)';
  return {
    id: 'scrypted:scrypted',
    kind: 'service',
    label: 'scrypted',
    source: 'scrypted',
    keys: ['app:scrypted', 'svc:scrypted'],
    weak: true,
    category: 'home',
    status: 'ok',
    metrics: { up: 1 },
    detail,
  };
}

export function scryptedAdapter(cfg: Config['scrypted']): Adapter {
  const base = baseUrl(cfg.url);
  const secret = cfg.password || cfg.token;
  const canLogin = !!(cfg.user && secret);
  return {
    id: 'scrypted',
    label: 'Scrypted',
    intervalMs: cfg.intervalMs,
    async poll(signal) {
      const r = canLogin
        ? await requestJson(`${base}/login`, signal, { method: 'POST', body: { username: cfg.user, password: secret } })
        : await requestJson(`${base}/login`, signal);
      if (r.status >= 500) throw new Error(`scrypted: HTTP ${r.status}`);
      if (!r.json || typeof r.json !== 'object') throw new Error('scrypted: unexpected response');
      // the authorization token in a successful reply is dropped here, never kept or logged
      return { entities: [mapScrypted(r.json as LoginReply, canLogin)] };
    },
  };
}
