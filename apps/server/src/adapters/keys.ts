// Merge-key helpers shared by adapters, so the same machine gets the same key from every source.

/** `host:<short name>`: lower-cased, domain stripped ("Big-Box.local" -> "host:big-box"). */
export function hostKey(name: string): string {
  return `host:${shortHost(name)}`;
}

export function shortHost(name: string): string {
  const n = name.trim().toLowerCase();
  // An IP address has no domain to strip. A host name never contains ':', so anything with one is an
  // IPv6 literal; IPv4-mapped ones (::ffff:192.0.2.10) have dots, and cutting there merged different hosts.
  return n.includes(':') || /^\d{1,3}(\.\d{1,3}){3}$/.test(n) ? n : n.split('.')[0];
}
