// STUB: owned by its builder. Replace entirely (keep the export name and signature).
import type { Config } from '../config.ts';
import type { Adapter } from './types.ts';

export function scryptedAdapter(cfg: Config['scrypted']): Adapter {
  return { id: 'scrypted', label: 'Scrypted', intervalMs: cfg.intervalMs, poll: async () => ({ entities: [] }) };
}
