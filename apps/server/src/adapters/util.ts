// Small helpers shared by the HTTP API adapters.

export interface RequestOpts {
  headers?: Record<string, string>;
  method?: string;
  body?: string;
  /** Text appended to "HTTP <status>" errors, e.g. " (check the API key)". */
  hint?: (status: number) => string;
}

/**
 * fetch with the poll's abort signal. Errors name the source and the reason but never the URL: API keys travel in
 * query strings (Tautulli, SABnzbd) and error text ends up in the HUD. Returns the Response unchecked, for callers
 * that read status or headers themselves (GitHub's rate limit and ETags).
 */
export async function request(
  url: string,
  signal: AbortSignal,
  name: string,
  opts: RequestOpts = {},
): Promise<Response> {
  // Redirects are followed by hand. fetch strips only `Authorization` when a redirect changes origin; custom
  // credential headers (X-Api-Key for the *arrs and Unraid, x-api-key + x-api-secret for Komodo) would go on to
  // whatever host the Location names. So caller headers travel to the configured host only (see keepsHeaders).
  let first: URL | undefined;
  let method = opts.method;
  let body = opts.body;
  let headers = opts.headers ?? {};
  for (let hop = 0; ; hop++) {
    let res: Response;
    try {
      // Inside the try: a bad configured URL reports as "<name>: Invalid URL", as fetch alone did.
      const here = new URL(url);
      first ??= here;
      res = await fetch(url, {
        signal,
        method,
        body,
        redirect: 'manual',
        // Body headers (content-type) describe the body, not the caller: they go wherever the body goes, or a 307/308
        // to another host would get a form/JSON body labelled text/plain (Prometheus, Unraid, Komodo POST).
        headers: { accept: 'application/json', ...(keepsHeaders(first, here) ? headers : bodyHeaders(headers)) },
      });
    } catch (err) {
      if (signal.aborted) throw new Error(`${name}: timed out`);
      throw new Error(`${name}: ${fetchReason(err)}`);
    }
    const location = REDIRECTS.has(res.status) ? res.headers.get('location') : null;
    if (location === null) return res;
    await res.body?.cancel().catch(() => {});
    if (hop >= MAX_REDIRECTS) throw new Error(`${name}: too many redirects`);
    let next: URL;
    try {
      next = new URL(location, url);
    } catch {
      throw new Error(`${name}: bad redirect`);
    }
    // fetch follows http(s) only; a `data:` Location would otherwise hand back a body the upstream never served.
    if (next.protocol !== 'http:' && next.protocol !== 'https:') throw new Error(`${name}: bad redirect`);
    url = next.href;
    // As fetch does: 303 (except HEAD), and 301/302 after a POST, continue as a GET without body or body headers.
    const m = method?.toUpperCase();
    if (
      (res.status === 303 && m !== 'GET' && m !== 'HEAD') ||
      ((res.status === 301 || res.status === 302) && m === 'POST')
    ) {
      method = 'GET';
      body = undefined;
      headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !isBodyHeader(k)));
    }
  }
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 10;
const BODY_HEADERS = new Set(['content-type', 'content-encoding', 'content-language', 'content-location']);
const isBodyHeader = (k: string) => BODY_HEADERS.has(k.toLowerCase());
const bodyHeaders = (h: Record<string, string>) =>
  Object.fromEntries(Object.entries(h).filter(([k]) => isBodyHeader(k)));

/**
 * Whether a redirect hop may carry the caller's (credential) headers: the configured origin, or the same hostname over
 * https on any port (a reverse proxy's http -> https redirect; that host already has the key). Never another
 * hostname, never plain http on another port or after a downgrade.
 */
export function keepsHeaders(configured: URL, next: URL): boolean {
  if (next.origin === configured.origin) return true;
  return next.hostname === configured.hostname && next.protocol === 'https:';
}

/**
 * A signal for requests a poll can do without, or that belong to one independent part of it (one app of several). It fires just before the poller's own cut-off (min of the interval and
 * 15s), which discards the whole poll: a hanging optional request has to fail here, or it would freeze the required
 * data along with it. Create it when the poll starts. Never under 500ms, so with an interval that short a hang can
 * still cost the poll.
 */
export function softSignal(signal: AbortSignal, intervalMs: number): AbortSignal {
  const ms = Math.floor(Math.max(500, Math.min(intervalMs, 15_000) - 500)); // timeout() throws on a fraction
  return AbortSignal.any([signal, AbortSignal.timeout(ms)]);
}

/** The objects in an optional answer that should be a list of them; undefined when it is no such list (not "empty", which
 *  would clear alerts and event baselines). */
export function objects<T>(v: T[] | null | undefined): T[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const list = v.filter((x) => typeof x === 'object' && x !== null);
  return list.length || !v.length ? list : undefined;
}

/** request() that insists on a 2xx JSON answer. */
export async function getJson<T>(url: string, signal: AbortSignal, name: string, opts: RequestOpts = {}): Promise<T> {
  const res = await request(url, signal, name, opts);
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`${name}: HTTP ${res.status}${opts.hint?.(res.status) ?? ''}`);
  }
  try {
    return (await res.json()) as T;
  } catch {
    throw new Error(`${name}: response is not JSON`);
  }
}

/**
 * A URL safe to show on a wall: scheme, host and path only. Userinfo (`user:pass@`), query (`?token=`) and fragment
 * are where secrets live in configured URLs and health-check targets; none of them help a viewer. Anything without
 * those parts comes back unchanged (byte for byte), so ids and labels built from clean URLs stay stable.
 * Schemeless targets (blackbox `user:pass@host/path?token=`) are cut by hand: `new URL` would misread them.
 */
export function redactUrl(url: string): string {
  if (!/[@?#]/.test(url)) return url;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    // A clean host[:port] before the first / ? # means any later `@` is in the path. Otherwise the password may hold
    // a raw `/` or `#` (`user:pa/ss@host`): cut up to the LAST `@`, as the catch branch below does.
    const head = /^[^/?#]*/.exec(url)![0];
    const cleanHost = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(:\d+)?$/i.test(head);
    return (cleanHost ? url : url.replace(/^.*@/, '')).replace(/[?#].*$/, '');
  }
  try {
    const u = new URL(url);
    if (!u.username && !u.password && !u.search && !u.hash) return url;
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    // Unparseable (bad port, a raw `/` or `#` in the password): cut by hand rather than echo it. Up to the LAST `@`,
    // so a password holding `/` or `#` goes too, then drop any query/fragment.
    return url.replace(/^([a-z][a-z0-9+.-]*:\/\/).*@/i, '$1').replace(/[?#].*$/, '');
  }
}

/**
 * Why a fetch failed, in a few words and without any URL: "fetch failed" alone says nothing, and the raw message may
 * embed the URL (Node: "Request cannot be constructed from a URL that includes credentials: <url>"). The URL can carry
 * user:pass@ or a ?token=, and even its host:port is not the wall's business.
 */
export function fetchReason(err: unknown): string {
  const e = err as Error & { cause?: { code?: string; message?: string } };
  const raw = String(e.cause?.code ?? e.cause?.message ?? e.message);
  return (
    raw
      .replace(/["'`<(]?\b[a-z][a-z0-9+.-]*:\/\/\S*/gi, '') // with any opening quote: no stray `"` left behind
      .replace(/[\s:]+$/, '')
      .trim() || 'request failed'
  );
}

/** Base URL without trailing slashes, so `${base}/api` never doubles them. */
export const baseUrl = (url: string) => url.replace(/\/+$/, '');

/** Network throughput the way routers and Grafana print it: bits per second, decimal prefixes. 1_250_000 B/s -> "10 Mb/s". */
export function fmtBitRate(bytesPerSec: number): string {
  return `${scaled(bytesPerSec * 8, 1000, ['b', 'kb', 'Mb', 'Gb', 'Tb'])}/s`;
}

/** 4509715660 -> "4.2 GB". `k` = 1024 for files/rates, 1000 for drive capacities (as printed on the label). */
export function fmtBytes(n: number, k = 1024): string {
  return scaled(n, k, ['B', 'KB', 'MB', 'GB', 'TB', 'PB']);
}

/** `n` in the largest unit below `base`, judged on the printed (rounded) digits: 1023.96 KB is "1.0 MB", not "1024 KB".
 *  Same rule as scaled() in apps/web/src/format.ts (separate packages); keep the two in step. */
function scaled(n: number, base: number, units: string[]): string {
  let i = 0;
  while (n >= base && i < units.length - 1) {
    n /= base;
    i++;
  }
  let s = digits(n, i);
  if (i < units.length - 1 && Number(s) >= base) s = digits((n /= base), ++i);
  return `${s} ${units[i]}`;
}

/** One decimal below 10, none in the base unit; 9.96 prints "10", never "10.0". */
function digits(n: number, i: number): string {
  const s = n.toFixed(i > 0 ? 1 : 0);
  return i > 0 && Number(s) >= 10 ? n.toFixed(0) : s;
}
