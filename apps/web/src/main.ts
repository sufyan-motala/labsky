// Shell entry: paints the HUD from the inlined snapshot, keeps the state mirror live over SSE,
// then lazy-loads the WebGL scene only where it can run. Kept tiny on purpose (< 30 KB gzip).
import type { Snapshot } from '@labsky/model';
import { Hud } from './hud.ts';
import { connect, Store } from './state.ts';

declare global {
  interface Window {
    __LABSKY__?: Snapshot;
  }
}

const store = new Store();
const hud = new Hud(store);
const params = new URLSearchParams(location.search);
let flat = false;
let pending = 0;

store.on((c) => {
  if (c.events.length) hud.events(c.events);
  if (c.sources) hud.sources();
  // Counts and the card are coalesced into one frame however many deltas arrive.
  if (!pending)
    pending = requestAnimationFrame(() => {
      pending = 0;
      hud.counts();
      hud.refreshCard();
      if (flat) hud.flat();
    });
});

let firstLink = true;
connect(store, (up) => {
  hud.setLink(up);
  if (up && firstLink) {
    firstLink = false;
    hud.line('stream connected · ' + store.entities.size + ' entities', 'sys', 'labsky', Date.now());
  } else if (!up && !firstLink) {
    hud.line('stream lost · retrying (showing last known state)', 'warn', 'labsky', Date.now());
    firstLink = true;
  }
});

if (window.__LABSKY__) store.applySnapshot(window.__LABSKY__);
else
  fetch('/api/snapshot')
    .then((r) => (r.ok ? (r.json() as Promise<Snapshot>) : null))
    .then((s) => {
      if (s && !store.rev) store.applySnapshot(s);
    })
    .catch(() => {});

function webgl2(): boolean {
  try {
    return !!document.createElement('canvas').getContext('webgl2');
  } catch {
    return false;
  }
}

if (params.get('scene') !== '0' && webgl2()) {
  import('./scene/index.ts')
    .then((m) =>
      m.start({
        container: document.getElementById('scene')!,
        store,
        hud,
        quality: params.get('quality'),
        fps: Number(params.get('fps')) || 0,
      }),
    )
    .catch((err) => {
      console.error('labsky: scene failed', err);
      goFlat();
    });
} else goFlat();

function goFlat(): void {
  flat = true;
  document.getElementById('boot')?.classList.add('off');
  hud.flat();
}
