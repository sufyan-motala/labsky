// STUB: owned by its builder. Replace entirely (keep the export name and signature).
import type { Config } from '../config.ts';
import type { Adapter } from './types.ts';

export function wireguardAdapter(cfg: Config['wireguard']): Adapter {
  return { id: 'wireguard', label: 'WireGuard', intervalMs: cfg.intervalMs, poll: async () => ({ entities: [] }) };
}
