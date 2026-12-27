// The optional Host allowlist (LABSKY_ALLOWED_HOSTS). Without it, a web page on a domain that is re-pointed at labsky's
// address (DNS rebinding) is same-origin with labsky and can read the dashboard. Such a page still sends its own domain
// as Host, so refusing unknown names stops it. An IP address or `localhost` cannot be re-pointed, so they always pass.
import { isIPv4, isIPv6 } from 'node:net';

/** The name in a `host[:port]`: lower-cased, without port or trailing dot, IPv6 in brackets. Null if it is not one. */
export function hostName(value: string): string | null {
  const m = /^(?:\[([0-9a-f:.]+)\]|([a-z0-9_-]+(?:\.[a-z0-9_-]+)*)\.?)(?::\d*)?$/i.exec(value);
  if (!m) return null;
  const [, v6, name] = m;
  if (v6 !== undefined) return isIPv6(v6) ? `[${v6.toLowerCase()}]` : null;
  return name.toLowerCase();
}

/** A test for the Host header, or null when the list is unset or blank: then nothing is checked. */
export function hostGuard(list: string | undefined): ((host: string | undefined) => boolean) | null {
  const entries = (list ?? '')
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean);
  if (!entries.length) return null;
  const allowed = new Set(['localhost']);
  for (const entry of entries) {
    const name = hostName(entry);
    if (name) allowed.add(name);
    else console.warn(`labsky: LABSKY_ALLOWED_HOSTS: ignoring "${entry}" (expected a host name, not a URL or pattern)`);
  }
  return (host) => {
    const name = hostName(host ?? '');
    return name !== null && (name.startsWith('[') || isIPv4(name) || allowed.has(name));
  };
}
