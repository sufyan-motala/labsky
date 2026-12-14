// STUB: owned by its builder. Replace entirely (keep the export name and signature).
import type { Config } from '../config.ts';
import type { Adapter } from './types.ts';

export function githubAdapter(cfg: Config['github']): Adapter {
  return { id: 'github', label: 'GitHub', intervalMs: cfg.intervalMs, poll: async () => ({ entities: [] }) };
}
