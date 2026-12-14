// STUB: owned by the unraid builder. Replace entirely.
import type { Config } from '../config.ts';
import type { Adapter } from './types.ts';

export function unraidAdapter(_cfg: Config['unraid']): Adapter {
  return { id: 'unraid', label: 'Unraid', intervalMs: _cfg.intervalMs, poll: async () => ({ entities: [] }) };
}
