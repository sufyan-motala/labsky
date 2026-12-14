// STUB: owned by the arr builder. Replace entirely.
import type { Config } from '../config.ts';
import type { Adapter } from './types.ts';

export const arrEnabled = (c: Config['arr']): boolean =>
  [c.radarr, c.sonarr, c.prowlarr, c.bazarr, c.seerr].some((a) => a.url && a.apiKey);

export function createArrAdapter(c: Config['arr']): Adapter {
  return { id: 'arr', label: 'Media apps', intervalMs: c.intervalMs, poll: async () => ({ entities: [] }) };
}
