// Home Assistant: one GET /api/states per poll (read-only, never calls a service). A weak `app:homeassistant`
// service carries the summary metrics so the Docker container stays primary; an optional allowlist adds small bodies.
import type { Config } from '../config.ts';
import type { NewEvent } from '../store.ts';
import type { Adapter } from './types.ts';
import { baseUrl, getJson } from './util.ts';
import { HaTracker, cleanStates, mapHa } from './homeassistant-map.ts';

const getStates = (cfg: Config['homeassistant'], signal: AbortSignal): Promise<unknown> =>
  getJson(`${baseUrl(cfg.url)}/api/states`, signal, 'homeassistant', {
    headers: { authorization: `Bearer ${cfg.token}` },
  });

export function homeassistantAdapter(cfg: Config['homeassistant']): Adapter {
  let emit: ((e: NewEvent) => void) | null = null;
  const tracker = new HaTracker();
  const opts = { entities: cfg.entities, showNames: cfg.showNames };
  return {
    id: 'homeassistant',
    label: 'Home Assistant',
    intervalMs: cfg.intervalMs,
    start(e) {
      emit = e;
    },
    stop() {
      emit = null;
    },
    async poll(signal) {
      const states = cleanStates(await getStates(cfg, signal));
      for (const ev of tracker.update(states, opts)) emit?.(ev);
      return { entities: mapHa(states, opts) };
    },
  };
}
