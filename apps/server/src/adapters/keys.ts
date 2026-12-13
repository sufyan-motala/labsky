// Merge-key helpers shared by adapters, so the same machine gets the same key from every source.

/** `host:<short name>`: lower-cased, domain stripped ("Big-Box.local" -> "host:big-box"). */
export function hostKey(name: string): string {
  return `host:${shortHost(name)}`;
}

export function shortHost(name: string): string {
  const n = name.trim().toLowerCase();
  // an IP address has no domain to strip
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(n) ? n : n.split('.')[0];
}
