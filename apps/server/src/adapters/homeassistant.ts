// STUB: owned by its builder. Replace entirely (keep the export name and signature).
import type { Config } from '../config.ts';
import type { Adapter } from './types.ts';

export function homeassistantAdapter(cfg: Config['homeassistant']): Adapter {
  return { id: 'homeassistant', label: 'Home Assistant', intervalMs: cfg.intervalMs, poll: async () => ({ entities: [] }) };
}
