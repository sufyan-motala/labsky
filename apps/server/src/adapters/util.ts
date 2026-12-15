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
  try {
    return await fetch(url, {
      signal,
      method: opts.method,
      body: opts.body,
      headers: { accept: 'application/json', ...opts.headers },
    });
  } catch (err) {
    if (signal.aborted) throw new Error(`${name}: timed out`);
    const e = err as Error & { cause?: { code?: string; message?: string } };
    throw new Error(`${name}: ${e.cause?.code ?? e.cause?.message ?? e.message}`); // "fetch failed" alone says nothing
  }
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

/** Base URL without trailing slashes, so `${base}/api` never doubles them. */
export const baseUrl = (url: string) => url.replace(/\/+$/, '');

/** Network throughput the way routers and Grafana print it: bits per second, decimal prefixes. 1_250_000 B/s -> "10 Mb/s". */
export function fmtBitRate(bytesPerSec: number): string {
  const units = ['b', 'kb', 'Mb', 'Gb', 'Tb'];
  let n = bytesPerSec * 8;
  let i = 0;
  while (n >= 1000 && i < units.length - 1) {
    n /= 1000;
    i++;
  }
  return `${n.toFixed(n < 10 && i > 0 ? 1 : 0)} ${units[i]}/s`;
}

/** 4509715660 -> "4.2 GB". `k` = 1024 for files/rates, 1000 for drive capacities (as printed on the label). */
export function fmtBytes(n: number, k = 1024): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  while (n >= k && i < units.length - 1) {
    n /= k;
    i++;
  }
  return `${n.toFixed(n < 10 && i > 0 ? 1 : 0)} ${units[i]}`;
}
