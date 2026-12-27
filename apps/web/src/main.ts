// Shell entry: paints the HUD from the inlined snapshot, keeps the state mirror live over SSE,
// then lazy-loads the WebGL scene only where it can run. Kept tiny on purpose (< 30 KB gzip).
import type { Snapshot } from '@labsky/model';
import './style.css';
import { bootEnabled, playBoot } from './boot.ts';
import { Hud } from './hud.ts';
import { connect, Store } from './state.ts';

declare global {
  interface Window {
    __LABSKY__?: Snapshot;
  }
}

const store = new Store();
const params = new URLSearchParams(location.search);

/**
 * Wall mode: bigger type and brighter secondary text for a screen read across a room. On with ?tv=1, off with
 * ?tv=0, otherwise automatic for wide viewports (>= 1600 css px) and for iframes that are scaled down (a kiosk
 * page showing labsky at 50% gets proportionally larger text). Cross-origin parents hide their transform, so
 * there an iframe much wider than the physical screen counts as scaled.
 */
function wallMode(): void {
  const p = params.get('tv');
  let scale = 1;
  let framed = false;
  try {
    framed = window.self !== window.top;
  } catch {
    framed = true;
  }
  if (framed) {
    try {
      const fe = window.frameElement;
      if (fe) scale = fe.getBoundingClientRect().width / innerWidth || 1;
    } catch {
      /* cross-origin */
    }
    if (scale === 1 && innerWidth > screen.width * 1.1) scale = screen.width / innerWidth;
  }
  const on = p === '1' || (p !== '0' && (innerWidth >= 1600 || scale < 0.9));
  const k = on ? Math.min(1.9, Math.max(1.28, 1.28 / Math.max(scale, 0.4))) : 1;
  const root = document.documentElement;
  root.classList.toggle('tv', on);
  root.style.setProperty('--tvk', k.toFixed(2));
}
wallMode();
addEventListener('resize', wallMode);

const hud = new Hud(store);
let flat = false;
let pending = 0;

// The intro plays for the first snapshot of this page load only; SSE reconnects deliver later snapshots.
let boot = true;
store.on((c) => {
  if (c.events.length) hud.events(c.events);
  if (c.reset && store.entities.size) {
    // display (LABSKY_BOOT) arrives with the snapshot, so decide here rather than at startup.
    if (boot && bootEnabled(params.get('boot'), store.display.boot === false)) playBoot(hud, store);
    boot = false;
  }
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

// Link state is shown in the activity heading, not as log lines: local timestamps would break the log's
// strict time order against server event times.
const live = () => connect(store, (up) => hud.setLink(up));
if (params.has('replay')) {
  // Timelapse: its own lazy chunk, so the shell stays small for everyone who never uses it.
  import('./replay.ts')
    .then((m) => {
      const o = m.parseReplay(params);
      if (o)
        void m.startReplay(store, o, {
          chip: (t) => hud.setReplay(t),
          clock: (at) => hud.setClock(at),
          clear: () => hud.clearLog(),
          fallback: live,
        });
      else live();
    })
    .catch(live);
} else live();

if (window.__LABSKY__) store.applySnapshot(window.__LABSKY__);
else
  fetch('/api/snapshot')
    .then((r) => (r.ok ? (r.json() as Promise<Snapshot>) : null))
    .then((s) => {
      // A replay's base has rev 0 too, but it is not to be replaced by the live picture.
      if (s && !store.rev && !store.entities.size) store.applySnapshot(s);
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
        q: params.get('q') ?? store.display.q ?? null,
        qmax: params.get('qmax') ?? store.display.qmax ?? null,
        fps: Number(params.get('fps')) || store.display.fps || 0,
        view: params.get('view'),
        debug: params.get('debug'),
        debugDefault: store.display.debug ?? null,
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
