// "Systems online" intro: CSS-only staged reveal of the HUD panels plus a few generic status lines in the log.
// Plays once per page load (main.ts calls it for the first snapshot only, so SSE reconnects never replay it) and
// leaves nothing behind: one class on <html>, removed by a single timeout that ends the whole thing.
import type { Hud } from './hud.ts';
import { bootLines } from './markup.ts';
import type { Store } from './state.ts';

/** Reveal (~1.3 s) + the last log line's fade-in, then settle. Keep in step with the delays in style.css. */
const SETTLE_MS = 2600;
const FIRST_LINE_S = 0.55;
const STEP_S = 0.22;

/** Off with `?boot=0` or `LABSKY_BOOT=0` (`?boot=1` overrides the server), and for people who ask for less motion. */
export function bootEnabled(param: string | null, serverOff: boolean): boolean {
  if (param === '0') return false;
  if (param !== '1' && serverOff) return false;
  return !(typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion:reduce)').matches);
}

export function playBoot(hud: Hud, store: Store): void {
  let hosts = 0;
  let stacks = 0;
  let services = 0;
  for (const e of store.entities.values()) {
    if (e.kind === 'host') hosts++;
    else if (e.kind === 'stack') stacks++;
    else if (e.kind === 'service') services++;
  }
  const sourcesOk = store.sources.filter((s) => s.ok).length;
  const lines = bootLines({ hosts, work: services || stacks, sourcesOk, sources: store.sources.length });
  const root = document.documentElement;
  root.classList.add('booting');
  const now = Date.now();
  lines.forEach((text, i) => {
    const last = i === lines.length - 1;
    const el = hud.line(text, last ? 'sys boot fin' : 'sys boot', 'system', now);
    if (el) el.style.animationDelay = (FIRST_LINE_S + i * STEP_S).toFixed(2) + 's';
  });
  setTimeout(() => root.classList.remove('booting'), SETTLE_MS);
}
