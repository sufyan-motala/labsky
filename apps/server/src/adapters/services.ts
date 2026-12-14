// STUB: owned by the services builder. Replace entirely.
import type { Config } from '../config.ts';
import type { Adapter } from './types.ts';

export const servicesEnabled = (c: Config['services']): boolean => !!(c.ollamaUrl || c.honchoUrl || c.cloudflaredMetricsUrl);

export function createServicesAdapter(c: Config['services']): Adapter {
  return { id: 'services', label: 'Services', intervalMs: c.intervalMs, poll: async () => ({ entities: [] }) };
}
