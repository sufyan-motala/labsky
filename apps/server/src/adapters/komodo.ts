// STUB: owned by its builder. Replace entirely (keep the export name and signature).
import type { Config } from '../config.ts';
import type { Adapter } from './types.ts';

export function komodoAdapter(cfg: Config['komodo']): Adapter {
  return { id: 'komodo', label: 'Komodo', intervalMs: cfg.intervalMs, poll: async () => ({ entities: [] }) };
}
