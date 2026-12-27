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
// Scrypted serves HTTPS with a self-signed certificate: by default verification is disabled for THIS adapter's requests
// only, via a per-request option on node:https (no global setting, no new dependency). That means a LAN device posing as
// Scrypted would be sent the password, so SCRYPTED_CERT_SHA256 (this exact certificate) and/or SCRYPTED_CA_FILE (chain
// and host name) turn a check on. It happens after the handshake and before the first byte of the request; a setting
// that cannot be used fails the source, it never falls back to no check.
// One weak service body (keys app:/svc:scrypted) so the Docker container stays primary.
import { X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import type { TLSSocket } from 'node:tls';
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

/** What the server's certificate must satisfy. Both given: both must hold. */
export interface CertCheck {
  /** SHA-256 of the server's own certificate, `AA:BB:...` */
  sha256?: string;
  /** PEM: the only CA(s) trusted. The host name in the URL must match the certificate too. */
  ca?: string;
}

/** 64 hex digits, with or without colons/spaces or openssl's `sha256 Fingerprint=`, as Node prints it; else null. */
export function parseFingerprint(v: string): string | null {
  const hex = v.replace(/^\s*sha-?256 fingerprint\s*[=:]/i, '').replace(/[\s:]/g, '');
  return /^[0-9a-f]{64}$/i.test(hex) ? hex.toUpperCase().match(/../g)!.join(':') : null;
}

/** The configured check, or undefined when none is. Throws on a setting that cannot be used. */
async function loadCheck(cfg: Config['scrypted']): Promise<CertCheck | undefined> {
  if (!cfg.certSha256 && !cfg.caFile) return undefined;
  const check: CertCheck = {};
  if (cfg.certSha256) {
    const fp = parseFingerprint(cfg.certSha256);
    if (!fp) throw new Error('scrypted: SCRYPTED_CERT_SHA256 is not a SHA-256 fingerprint');
    check.sha256 = fp;
  }
  if (cfg.caFile) {
    try {
      check.ca = await readFile(cfg.caFile, 'utf8'); // every poll, so a replaced file needs no restart
    } catch (err) {
      throw new Error(`scrypted: cannot read SCRYPTED_CA_FILE (${(err as NodeJS.ErrnoException).code ?? 'error'})`);
    }
    try {
      new X509Certificate(check.ca); // an empty `ca` would make Node trust the public CAs instead
    } catch {
      throw new Error('scrypted: SCRYPTED_CA_FILE is not a PEM certificate');
    }
  }
  return check;
}

/**
 * One JSON request. Without `check`, `rejectUnauthorized: false` is set on this single request when the URL is https:
 * Scrypted's default certificate is self-signed. Error text never includes the URL, headers or body.
 */
export function requestJson(
  url: string,
  signal: AbortSignal,
  opts: { method?: 'GET' | 'POST'; body?: unknown; check?: CertCheck } = {},
): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      reject(new Error('scrypted: bad SCRYPTED_URL'));
      return;
    }
    const { check } = opts;
    if (check && u.protocol !== 'https:') {
      reject(new Error('scrypted: the certificate check needs an https:// SCRYPTED_URL'));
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
        ...(u.protocol === 'https:' ? { rejectUnauthorized: check?.ca !== undefined } : {}),
        // a fresh connection each time: a reused or resumed one would skip the handshake the check hangs on
        ...(check ? { agent: false, ...(check.ca !== undefined ? { ca: check.ca } : {}) } : {}),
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
    const send = () => {
      if (payload) req.write(payload);
      req.end();
    };
    if (!check) return send();
    // Nothing is written until the certificate has passed. With `ca`, Node fails the handshake itself on a bad chain or
    // name, and 'secureConnect' never fires.
    req.on('socket', (s) => {
      const tls = s as TLSSocket;
      tls.once('secureConnect', () => {
        if (check.sha256 && tls.getPeerX509Certificate()?.fingerprint256 !== check.sha256)
          req.destroy(new Error('certificate does not match SCRYPTED_CERT_SHA256'));
        else send();
      });
    });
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
      const check = await loadCheck(cfg);
      const r = canLogin
        ? await requestJson(`${base}/login`, signal, {
            method: 'POST',
            body: { username: cfg.user, password: secret },
            check,
          })
        : await requestJson(`${base}/login`, signal, { check });
      if (r.status >= 500) throw new Error(`scrypted: HTTP ${r.status}`);
      if (!r.json || typeof r.json !== 'object') throw new Error('scrypted: unexpected response');
      // A 4xx without Scrypted's own `error` field is a proxy, a rate limit or another server, not a login answer.
      if (r.status >= 400 && !(r.json as LoginReply).error) throw new Error(`scrypted: HTTP ${r.status}`);
      // the authorization token in a successful reply is dropped here, never kept or logged
      return { entities: [mapScrypted(r.json as LoginReply, canLogin)] };
    },
  };
}
