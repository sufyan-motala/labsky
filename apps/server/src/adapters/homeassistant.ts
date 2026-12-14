// Home Assistant: one GET /api/states per poll (read-only, never calls a service). A weak `app:homeassistant`
// service carries the summary metrics so the Docker container stays primary; an optional allowlist adds small bodies.
import type { Config } from '../config.ts';
import type { NewEvent } from '../store.ts';
import type { Adapter } from './types.ts';
import { baseUrl } from './util.ts';
import { HaTracker, cleanStates, mapHa } from './homeassistant-map.ts';

async function getStates(cfg: Config['homeassistant'], signal: AbortSignal): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`${baseUrl(cfg.url)}/api/states`, { signal, headers: { accept: 'application/json', authorization: `Bearer ${cfg.token}` } });
  } catch (err) {
    if (signal.aborted) throw new Error('homeassistant: timed out');
    const e = err as Error & { cause?: { code?: string; message?: string } };
    throw new Error(`homeassistant: ${e.cause?.code ?? e.cause?.message ?? e.message}`);
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`homeassistant: HTTP ${res.status}`);
  }
  try {
    return await res.json();
  } catch {
    throw new Error('homeassistant: response is not JSON');
  }
}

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
