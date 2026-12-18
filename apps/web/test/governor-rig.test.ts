/// <reference types="node" />
// scene/governor.ts: the glue between the pure tier decisions (quality.ts, tested in scene-governor.test.ts) and the
// renderer. Driven here with a stub WebGLRenderer: three's EffectComposer / UnrealBloomPass only allocate render-target
// descriptors until something is drawn, so no GL context is needed to observe what the rig does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PerspectiveCamera, Scene, type Vector2, type WebGLRenderer } from 'three';
import { TIERS, type Choice, type Tier } from '../src/quality.ts';
import type { SceneCtx } from '../src/scene/ctx.ts';

const g = globalThis as Record<string, unknown>;
g.innerWidth = 960;
g.innerHeight = 1080;
g.devicePixelRatio = 1;
const store = new Map<string, string>();
g.sessionStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
};
const { RenderRig, qualityOf, readStored } = await import('../src/scene/governor.ts');

function fakeRenderer() {
  const calls = { render: 0, pr: [] as number[], size: [] as [number, number][] };
  const r = {
    calls,
    getPixelRatio: () => 1,
    getSize: (v: Vector2) => v.set(960, 1080),
    setPixelRatio: (p: number) => void calls.pr.push(p),
    setSize: (w: number, h: number) => void calls.size.push([w, h]),
    render: () => void calls.render++,
    getContext: () => ({}),
  };
  return r;
}

function rig(o: { tier: Tier; auto?: boolean; max?: Tier; quality?: string | null; fps?: number; banned?: boolean[] }) {
  const r = fakeRenderer();
  const seen = { rebuild: 0, onResize: 0, dust: [] as number[], stars: [] as number[], density: [] as number[] };
  const ctx = {
    camera: new PerspectiveCamera(),
    W: 960,
    H: 1080,
    pr: 1,
    hud: { layout: () => ({}) },
    uni: { setDust: (d: number) => void seen.dust.push(d) },
    backdrop: {
      setStars: (s: number) => void seen.stars.push(s),
      setDensity: (n: number) => void seen.density.push(n),
      setWanCount: () => {},
    },
  } as unknown as SceneCtx;
  const choice: Choice = { tier: o.tier, auto: o.auto ?? true, max: o.max ?? 4 };
  const rr = new RenderRig(
    { quality: o.quality ?? null, q: null, qmax: null, fps: o.fps ?? 0 },
    ctx,
    r as unknown as WebGLRenderer,
    new Scene(),
    { choice, banned: o.banned, gpuName: '' },
    { rebuild: () => void seen.rebuild++, onResize: () => void seen.onResize++ },
    { clientWidth: 960, clientHeight: 1080 } as HTMLElement,
  );
  let composed = 0;
  rr.composer.render = () => void composed++;
  return { rr, r, ctx, seen, composed: () => composed };
}

/** Quiet the rig's console.info tier/level lines for the duration of `f`. */
async function quiet<T>(f: () => T | Promise<T>): Promise<T> {
  const info = console.info;
  console.info = () => {};
  try {
    return await f();
  } finally {
    console.info = info;
  }
}

test('qualityOf: the universe gets exactly its tier geometry knobs', () => {
  for (let t = 0 as Tier; t < TIERS.length; t++) {
    const s = TIERS[t];
    assert.deepEqual(qualityOf(t), {
      dust: s.dust,
      edgeSegs: s.edgeSegs,
      trailSegs: s.trailSegs,
      sun: s.sun,
      ring: s.ring,
      downloads: s.downloads,
      packets: s.packets,
    });
  }
  assert.ok(qualityOf(4).edgeSegs > qualityOf(0).edgeSegs, 'tiers differ');
});

test('readStored: last tier and bans survive a reload, clamped and normalised', () => {
  store.clear();
  assert.deepEqual(readStored(), { tier: null, banned: undefined });
  store.set('labsky.q', JSON.stringify({ tier: 3, banned: [false, false, false, false, true] }));
  assert.deepEqual(readStored(), { tier: 3, banned: [false, false, false, false, true] });
  store.set('labsky.q', JSON.stringify({ tier: 9 }));
  assert.deepEqual(readStored(), { tier: 4, banned: undefined }, 'out of range is clamped');
  store.set('labsky.q', JSON.stringify({ tier: -2, banned: 'x' }));
  assert.deepEqual(readStored(), { tier: 0, banned: undefined }, 'a non-array ban list is ignored');
  store.set('labsky.q', JSON.stringify({ tier: 1.6, banned: [0, 1, 'y', null] }));
  assert.deepEqual(readStored(), { tier: 2, banned: [false, true, true, false] });
  for (const bad of ['{', 'null', '"2"', '{"tier":"2"}', '[]']) {
    store.set('labsky.q', bad);
    assert.deepEqual(readStored(), { tier: null, banned: undefined }, bad);
  }
  store.clear();
});

test('readStored: storage that throws (private mode) means no stored tier', () => {
  const ss = g.sessionStorage;
  g.sessionStorage = {
    getItem: () => {
      throw new Error('denied');
    },
  };
  try {
    assert.deepEqual(readStored(), { tier: null, banned: undefined });
  } finally {
    g.sessionStorage = ss;
  }
});

test('construction: ?quality=low starts tier 0 at ladder level 2 (pr <= 1); other tiers ignore it', () => {
  const low = rig({ tier: 0, quality: 'low' });
  assert.equal(low.rr.level, 2);
  assert.ok(low.ctx.pr <= 1);
  assert.equal(low.rr.adaptive, true);
  assert.equal(rig({ tier: 1, quality: 'low' }).rr.level, 0);
  assert.equal(rig({ tier: 0 }).rr.level, 0);
  const high = rig({ tier: 0, quality: 'high' });
  assert.equal(high.rr.adaptive, false, '?quality=high turns the ladder off');
  assert.equal(high.rr.level, 0);
});

test('construction: a fixed ?q pins the governor to 0..0; auto starts it at the picked tier with stored bans', () => {
  const fixed = rig({ tier: 3, auto: false });
  assert.equal(fixed.rr.tier, 3);
  assert.equal(fixed.rr.gov.tier, 0);
  assert.equal(fixed.rr.gov.max, 0);
  const auto = rig({ tier: 2, max: 3, banned: [false, false, false, true, false] });
  assert.equal(auto.rr.gov.tier, 2);
  assert.equal(auto.rr.gov.max, 3);
  assert.deepEqual(auto.rr.gov.banned, [false, false, false, true, false]);
});

test('resize: renderer, composer and half-resolution bloom follow the container', () => {
  const t0 = rig({ tier: 0 });
  t0.rr.resize();
  assert.deepEqual(t0.r.calls.size.at(-1), [960, 1080]);
  assert.equal(t0.seen.onResize, 1);
  assert.ok(Math.abs(t0.ctx.camera.aspect - 960 / 1080) < 1e-12);
  // the bloom pass is fed the tier's fraction of the buffer (0.5 at tier 0) and halves it again internally
  const bright = (x: ReturnType<typeof rig>) =>
    (x.rr as unknown as { bloom: { renderTargetBright: { width: number } } }).bloom.renderTargetBright.width;
  assert.equal(bright(t0), Math.round((960 * TIERS[0].bloom) / 2));
  const t4 = rig({ tier: 4 });
  t4.rr.resize();
  assert.ok(bright(t4) > bright(t0), 'a higher tier gets a finer bloom buffer');
});

test('smoothDt: raw at tiers without smoothing, exponential at higher tiers, reset by a tier change', async () => {
  const raw = rig({ tier: 0 }).rr;
  assert.equal(raw.smoothDt(0.016), 0.016);
  assert.equal(raw.smoothDt(0.05), 0.05);
  const sm = rig({ tier: 2 });
  const k = TIERS[2].dtSmooth;
  assert.ok(k > 0);
  assert.equal(sm.rr.smoothDt(0.016), 0.016, 'first frame seeds the filter');
  const want = 0.016 * k + 0.05 * (1 - k);
  assert.ok(Math.abs(sm.rr.smoothDt(0.05) - want) < 1e-12);
  await quiet(() => sm.rr.applyTier(3));
  assert.equal(sm.rr.smoothDt(0.03), 0.03, 'a tier change restarts the filter');
});

test('render: the composer (bloom) at ladder level 0, the plain renderer once bloom is dropped', () => {
  const x = rig({ tier: 0 });
  x.rr.render(new Scene(), 0.016);
  assert.equal(x.composed(), 1);
  assert.equal(x.r.calls.render, 0);
  x.rr.level = 1;
  x.rr.render(new Scene(), 0.016);
  assert.equal(x.composed(), 1);
  assert.equal(x.r.calls.render, 1);
});

test('govern: the cost window keeps the last 60 samples; frames without a cost are not counted', () => {
  const x = rig({ tier: 2, fps: 30 });
  for (let i = 0; i < 70; i++) x.rr.govern(1000 + i * 16, 16, i);
  x.rr.govern(3000, 16, undefined);
  assert.equal(x.rr.costWin.length, 60);
  assert.equal(x.rr.costWin[0], 10);
  assert.equal(x.rr.costWin[59], 69);
});

/** Feeds `ms` of frames at `iv` ms intervals with a JS cost, starting `from` ms after construction. */
function feed(x: ReturnType<typeof rig>, from: number, ms: number, iv: number, cost: number) {
  const t0 = performance.now();
  for (let t = from; t < from + ms; t += iv) x.rr.govern(t0 + t, iv, cost);
}

test('govern: a slow tier steps down, rebuilds and is remembered for the next reload', async () => {
  store.clear();
  const x = rig({ tier: 2 });
  await quiet(() => feed(x, 0, 8000, 40, 3)); // 25 fps
  assert.equal(x.rr.tier, 1);
  assert.equal(x.seen.rebuild, 1);
  assert.equal(JSON.parse(store.get('labsky.q') ?? 'null').tier, 1);
  assert.deepEqual(readStored().tier, 1);
  store.clear();
});

test('govern: a frame cap (LABSKY_FPS) disables tier changes: capped intervals are not a verdict', async () => {
  store.clear();
  const x = rig({ tier: 2, fps: 30 });
  await quiet(() => feed(x, 0, 8000, 40, 3));
  assert.equal(x.rr.tier, 2);
  assert.equal(x.seen.rebuild, 0);
  assert.equal(store.size, 0);
});

test('govern: a fixed ?q never moves, however slow', async () => {
  const x = rig({ tier: 2, auto: false });
  await quiet(() => feed(x, 0, 8000, 40, 3));
  assert.equal(x.rr.tier, 2);
  assert.equal(x.seen.rebuild, 0);
});

test('govern: while the tier-0 ladder is degraded a climb is refused and the governor re-synced', async () => {
  store.clear();
  const x = rig({ tier: 0, quality: 'low' }); // level 2
  await quiet(() => feed(x, 0, 16000, 16.7, 2)); // fast and cheap: the governor wants tier 1
  assert.equal(x.rr.tier, 0);
  assert.equal(x.rr.gov.tier, 0, 'governor state follows the rig back');
  assert.equal(x.seen.rebuild, 0);
  assert.equal(store.size, 0);
  // the same frames at level 0 do climb
  const y = rig({ tier: 0 });
  await quiet(() => feed(y, 0, 16000, 16.7, 2));
  assert.equal(y.rr.tier, 1);
  assert.equal(y.seen.rebuild, 1);
  store.clear();
});

test('applyTier: resets the ladder, re-applies sizes, changes star density only when the tier spec differs', async () => {
  const x = rig({ tier: 0, quality: 'low' });
  await quiet(() => x.rr.applyTier(1));
  assert.equal(x.rr.tier, 1);
  assert.equal(x.rr.level, 0);
  assert.deepEqual(x.seen.density, [Math.round(2600 * TIERS[1].stars)]);
  assert.equal(x.seen.rebuild, 1);
  assert.equal(x.seen.onResize, 1);
  await quiet(() => x.rr.applyTier(1)); // re-applied (same star density): the backdrop is left alone
  assert.equal(x.seen.density.length, 1);
  assert.equal(x.seen.rebuild, 2);
});

/** Ladder frames: `ms` of `iv`-ms intervals at tier 0 (fixed ?q=0 samples from the first frame). */
function ladder(x: ReturnType<typeof rig>, ms: number, iv: number) {
  const t0 = performance.now();
  for (let t = 0; t < ms; t += iv) x.rr.ladderTick(t0 + t, iv, iv / 1000);
}

test('ladderTick: slow tier 0 degrades one step per ~3 s window: no bloom, half dust, lower pixel ratio', async () => {
  const x = rig({ tier: 0, auto: false });
  x.ctx.pr = 1;
  await quiet(() => ladder(x, 3100, 40));
  assert.equal(x.rr.level, 1, 'bloom off first');
  assert.deepEqual(x.seen.dust, []);
  await quiet(() => ladder(x, 3100, 40));
  assert.equal(x.rr.level, 2);
  assert.deepEqual(x.seen.dust, [0.5]);
  assert.deepEqual(x.seen.stars, [0.6]);
  await quiet(() => ladder(x, 3100, 40));
  assert.equal(x.rr.level, 3);
  assert.equal(x.ctx.pr, 0.75);
  assert.equal(x.r.calls.pr.at(-1), 0.75, 'the renderer was resized to the lower ratio');
  await quiet(() => ladder(x, 3100, 40));
  assert.equal(x.rr.level, 3, 'level 3 keeps lowering the ratio while it is above 0.65');
  assert.equal(x.ctx.pr, 0.6);
  const resizes = x.r.calls.pr.length;
  await quiet(() => ladder(x, 3100, 40));
  assert.equal(x.ctx.pr, 0.6, 'the floor: nothing left to drop');
  assert.equal(x.r.calls.pr.length, resizes, 'and no pointless resize');
});

test('ladderTick: smooth frames, short windows and other tiers never degrade', () => {
  const ok = rig({ tier: 0, auto: false });
  ladder(ok, 10000, 16.7);
  assert.equal(ok.rr.level, 0);
  const short = rig({ tier: 0, auto: false });
  ladder(short, 2900, 40); // under 3 s of samples: no verdict yet
  assert.equal(short.rr.level, 0);
  const t1 = rig({ tier: 1, auto: false });
  ladder(t1, 10000, 40);
  assert.equal(t1.rr.level, 0);
  const high = rig({ tier: 0, auto: false, quality: 'high' });
  ladder(high, 10000, 40);
  assert.equal(high.rr.level, 0, '?quality=high: no ladder');
});

test('ladderTick: a frame cap raises the slow threshold (30 fps capped frames are not slow)', () => {
  const capped = rig({ tier: 0, auto: false, fps: 30 });
  ladder(capped, 10000, 33.4);
  assert.equal(capped.rr.level, 0);
  const uncapped = rig({ tier: 0, auto: false });
  ladder(uncapped, 3100, 33.4);
  assert.equal(uncapped.rr.level, 1);
});
