/// <reference types="node" />
// HUD string/DOM-write accounting. A counting fake DOM drives the real Hud through simulated frames and state ticks:
// with unchanged input the per-frame paths must write nothing and build no strings, and a drifting spotlight
// body must only write what its rounded output actually changes. Run directly (`node apps/web/test/hud-alloc.test.ts`)
// it also prints the numbers (BENCH=1 adds heap bytes per frame).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Entity, SourceStatus } from '@labsky/model';

export interface Counts {
  writes: number; // DOM mutations that happened (property sets, setAttribute, toggles that flip state)
  fixed: number; // Number#toFixed calls (the per-frame string builds in place())
}

export function makeEnv() {
  const c: Counts = { writes: 0, fixed: 0 };
  class FakeEl {
    id = '';
    private _text = '';
    private _html = '';
    private _cls = '';
    private attrs = new Map<string, string>();
    private flags = new Set<string>();
    children: FakeEl[] = [];
    title = '';
    offsetWidth = 120;
    offsetHeight = 40;
    scrollWidth = 10;
    clientWidth = 100;
    clientHeight = 200;
    style = new Proxy({} as Record<string, string>, {
      set: (t, k: string, v: string) => {
        if (t[k] !== v) c.writes++;
        t[k] = v;
        return true;
      },
    });
    classList = {
      toggle: (n: string, on?: boolean) => {
        const want = on ?? !this.flags.has(n);
        if (want !== this.flags.has(n)) c.writes++;
        if (want) this.flags.add(n);
        else this.flags.delete(n);
        return want;
      },
      add: (n: string) => this.classList.toggle(n, true),
      remove: (n: string) => this.classList.toggle(n, false),
      contains: (n: string) => this.flags.has(n),
    };
    get textContent() {
      return this._text;
    }
    set textContent(v: string) {
      c.writes++;
      this._text = v;
    }
    get innerHTML() {
      return this._html;
    }
    set innerHTML(v: string) {
      c.writes++;
      this._html = v;
    }
    get className() {
      return this._cls;
    }
    set className(v: string) {
      c.writes++;
      this._cls = v;
    }
    setAttribute(k: string, v: string) {
      c.writes++; // every call counts: an identical value still costs a style invalidation check
      this.attrs.set(k, v);
    }
    append(...n: FakeEl[]) {
      this.children.push(...n);
    }
    querySelector() {
      return new FakeEl();
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 300, bottom: 60 };
    }
  }
  const els = new Map<string, FakeEl>();
  const doc = {
    documentElement: { style: { setProperty() {} } },
    title: '',
    getElementById: (id: string) => {
      let e = els.get(id);
      if (!e) {
        e = new FakeEl();
        e.id = id;
        // The card's five child rows exist in the shell.
        if (id === 'card') e.children = [new FakeEl(), new FakeEl(), new FakeEl(), new FakeEl(), new FakeEl()];
        els.set(id, e);
      }
      return e;
    },
    createElement: () => new FakeEl(),
  };
  return { c, doc, els };
}

const ent = (id: string, kind: Entity['kind'], extra: Partial<Entity> = {}): Entity =>
  ({ id, kind, label: id, status: 'ok', source: 's', metrics: {}, ...extra }) as Entity;

// hud.ts caches shell elements module-wide, so every Hud in this file shares one fake document.
const shared = makeEnv();

export async function setup() {
  const env = shared;
  const g = globalThis as Record<string, unknown>;
  g.document = env.doc;
  g.innerWidth = 1920;
  g.innerHeight = 1080;
  g.getComputedStyle = () => ({ lineHeight: '20' });
  g.setInterval = () => 0;
  const { Hud } = await import('../src/hud.ts');
  const ents = new Map<string, Entity>();
  ents.set('core', ent('core', 'core', { metrics: { rx: 1e6, tx: 2e5 } }));
  ents.set('h1', ent('h1', 'host', { metrics: { cpu: 0.4, mem: 0.6, temp: 55 } }));
  ents.set('h2', ent('h2', 'host', { metrics: { cpu: 0.2, mem: 0.3 } }));
  for (let i = 0; i < 20; i++) ents.set('s' + i, ent('s' + i, 'service', { parent: 'h1', metrics: { dl: 100 } }));
  const sources: SourceStatus[] = [
    { id: 'a', label: 'A', ok: true } as SourceStatus,
    { id: 'b', ok: false, error: 'x' } as SourceStatus,
  ];
  const store = { entities: ents, sources, site: 'lab', tz: 'UTC' };
  const hud = new Hud(store as never);
  hud.layout();
  hud.counts();
  hud.sources();
  hud.spotlight('h1');
  return { hud, env, store };
}

/** One simulated 60 fps frame of the scene's HUD calls. `orbit` moves the spotlit body. */
export function frame(hud: Awaited<ReturnType<typeof setup>>['hud'], f: number, orbit: boolean): void {
  const a = orbit ? f * 0.013 : 0;
  const bx = 900 + Math.cos(a) * 40;
  const by = 500 + Math.sin(a) * 40;
  hud.tag('gw', 1500, 200, true, undefined, 50);
  hud.tag('core', 960, 540, true, 'core', 20);
  hud.tag('ag', 400, 300, true, 'agent', 10);
  hud.tag('hostA', 700, 400, true, 'host a', 12, 1);
  hud.place(bx, by, 1920, 1080, 12);
  hud.declutter(f * 16);
}

export function tick(hud: Awaited<ReturnType<typeof setup>>['hud']): void {
  hud.counts();
  hud.sources();
  hud.refreshCard();
}

const origFixed = Number.prototype.toFixed;
function countFixed(c: Counts): () => void {
  Number.prototype.toFixed = function (this: number, d?: number) {
    c.fixed++;
    return origFixed.call(this, d);
  };
  return () => {
    Number.prototype.toFixed = origFixed;
  };
}

test('unchanged input: frames and state ticks write no DOM and build no per-frame strings', async () => {
  const { hud, env } = await setup();
  // Settle: first frames place the labels and the card.
  for (let f = 0; f < 120; f++) frame(hud, f, false);
  tick(hud);
  for (let f = 0; f < 5; f++) frame(hud, 120 + f, false); // refreshCard re-arms place() once
  const c = env.c;
  c.writes = c.fixed = 0;
  const restore = countFixed(c);
  try {
    for (let f = 0; f < 600; f++) frame(hud, 125 + f, false);
    assert.equal(c.writes, 0, 'DOM writes over 600 idle frames');
    assert.equal(c.fixed, 0, 'toFixed string builds over 600 idle frames');
    for (let i = 0; i < 10; i++) tick(hud);
    assert.equal(c.writes, 0, 'DOM writes over 10 unchanged state ticks');
  } finally {
    restore();
  }
});

test('drifting spotlight body: writes only what the rounded output changes', async () => {
  const { hud, env } = await setup();
  for (let f = 0; f < 120; f++) frame(hud, f, true);
  const c = env.c;
  c.writes = c.fixed = 0;
  const restore = countFixed(c);
  try {
    for (let f = 0; f < 600; f++) frame(hud, 120 + f, true);
  } finally {
    restore();
  }
  console.log(`# drifting body, 600 frames: writes=${c.writes} toFixed=${c.fixed}`);
  // place() moves ≥0.5 px most frames here: per moved frame it needs 2 (centre) + 4 (leader) formats and no more;
  // the ring radius and the leader dot only change when the card/ring change.
  assert.ok(c.fixed <= 600 * 6, `toFixed ${c.fixed}`);
  assert.ok(c.writes <= 600 * 13, `writes ${c.writes}`);
});

if (process.env.BENCH) {
  const { hud, env } = await setup();
  const N = 20000;
  for (let f = 0; f < 300; f++) frame(hud, f, true);
  for (const orbit of [false, true]) {
    env.c.writes = env.c.fixed = 0;
    const restore = countFixed(env.c);
    const h0 = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    for (let f = 0; f < N; f++) frame(hud, 300 + f, orbit);
    const dt = performance.now() - t0;
    const h1 = process.memoryUsage().heapUsed;
    restore();
    console.log(
      `BENCH orbit=${orbit} frames=${N} writes/frame=${(env.c.writes / N).toFixed(3)} toFixed/frame=${(env.c.fixed / N).toFixed(3)} heapBytes/frame=${((h1 - h0) / N).toFixed(1)} us/frame=${((dt * 1000) / N).toFixed(2)}`,
    );
  }
  const c = env.c;
  c.writes = 0;
  const h0 = process.memoryUsage().heapUsed;
  for (let i = 0; i < 2000; i++) tick(hud);
  console.log(
    `BENCH ticks=2000 writes=${c.writes} heapBytes/tick=${((process.memoryUsage().heapUsed - h0) / 2000).toFixed(0)}`,
  );
}
