// STUB: owned by its builder. Replace entirely (keep the export name and signature).
import type { Config } from '../config.ts';
import type { Adapter } from './types.ts';

export function subgenAdapter(cfg: Config['subgen']): Adapter {
  return { id: 'subgen', label: 'Subgen', intervalMs: cfg.intervalMs, poll: async () => ({ entities: [] }) };
}
