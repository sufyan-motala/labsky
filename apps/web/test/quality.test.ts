/// <reference types="node" />
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GOV,
  MAX_TIER,
  POINT_CAP,
  RT_BUDGET,
  TIERS,
  effective,
  gainFor,
  governorStep,
  guessFromRenderer,
  newGov,
  parseChoice,
  pickTier,
  pixelRatio,
  pointBudget,
  targetBytes,
  type GovState,
  type Tier,
} from '../src/quality.ts';

/** Feeds `seconds` of frames: interval `iv` ms, cost `cost` ms on every 30th frame. Returns [time, tier] changes. */
function run(g: GovState, t0: number, seconds: number, iv: number, cost: number): { t: number; tier: number }[] {
  const out: { t: number; tier: number }[] = [];
  let n = 0;
  for (let t = t0; t < t0 + seconds * 1000; t += iv) {
    const r = governorStep(g, t, iv, ++n % 1 === 0 ? cost : undefined);
    if (r !== null) out.push({ t, tier: r });
  }
  return out;
}

test('tier 0 is the original cost; tiers only ever add', () => {
  const t0 = TIERS[0];
  assert.deepEqual(
    [t0.prCap, t0.msaa, t0.bloom, t0.dust, t0.stars, t0.wan, t0.edgeSegs, t0.trailSegs, t0.dtSmooth],
    [1.5, 0, 0.5, 1, 1, 700, 18, 64, 0],
  );
  assert.deepEqual([t0.sun, t0.ring, t0.downloads, t0.packets], [[32, 16], 128, 220, 900]);
  assert.equal(TIERS.length, 5);
  assert.equal(MAX_TIER, 4);
  for (let i = 1; i < TIERS.length; i++) {
    for (const k of [
      'msaa',
      'bloom',
      'dust',
      'stars',
      'wan',
      'edgeSegs',
      'trailSegs',
      'ring',
      'downloads',
      'packets',
    ] as const)
      assert.ok(TIERS[i][k] >= TIERS[i - 1][k], `${k} not monotonic at tier ${i}`);
  }
});

test('pixel ratio: tier 0 keeps min(dpr, 1.5); high tiers cap at 2 and supersample 1x screens', () => {
  assert.equal(pixelRatio(0, 1), 1);
  assert.equal(pixelRatio(0, 3), 1.5);
  assert.equal(pixelRatio(3, 1), 1);
  assert.equal(pixelRatio(4, 1), 1.5);
  assert.equal(pixelRatio(4, 3), 2);
  assert.equal(pixelRatio(2, 1.5), 1.5);
  assert.equal(pixelRatio(2, 3), 1.5); // the reference-kiosk tier never raises the pixel ratio
});

test('tier 1 is unchanged and tier 2 stays kiosk-safe: no MSAA, no supersampling, cheap detail only', () => {
  const t1 = TIERS[1];
  assert.deepEqual(
    [
      t1.prCap,
      t1.prMin,
      t1.msaa,
      t1.bloom,
      t1.dust,
      t1.stars,
      t1.wan,
      t1.edgeSegs,
      t1.trailSegs,
      t1.sun,
      t1.ring,
      t1.downloads,
      t1.packets,
      t1.dtSmooth,
    ],
    [1.5, 0, 0, 0.5, 1.5, 1.5, 1000, 24, 96, [48, 24], 160, 300, 1200, 0],
  );
  assert.equal(TIERS[2].msaa, 0);
  assert.equal(TIERS[2].prMin, 0);
  assert.ok(TIERS[2].prCap <= 1.5);
  assert.ok(TIERS[3].msaa >= 2 && TIERS[4].msaa === 4 && TIERS[4].bloom === 1);
});

test('exposure: denser points are dimmer, tiers 0 and 1 keep their original brightness', () => {
  assert.equal(gainFor(1), 1);
  assert.equal(gainFor(1.5, 1.5), 1);
  assert.ok(Math.abs(gainFor(4) - 4 ** -0.8) < 1e-12);
  // n times the points at 1/n^0.8 each: total light grows by at most n^0.2 (1.3x at 3.75x), never n.
  for (const n of [2, 2.5, 3.75]) assert.ok(n * gainFor(n) <= n ** 0.2 + 1e-9);
});

test('GPU budget: <= 150k points in the worst case, render targets within budget at 4K and 1080p', () => {
  for (const t of TIERS) assert.ok(pointBudget(t, 200) <= POINT_CAP, `points ${pointBudget(t, 200)}`);
  assert.ok(pointBudget(TIERS[2]) > pointBudget(TIERS[1]));
  for (const [w, h, dpr] of [
    [3840, 2160, 1],
    [1920, 1080, 1],
    [1920, 1080, 2],
    [1440, 900, 2],
    [2560, 1440, 1],
  ] as const)
    for (let t = 1 as Tier; t <= MAX_TIER; t++) {
      const e = effective(t, w, h, dpr);
      const floor = targetBytes(w, h, Math.min(TIERS[t].prCap, Math.max(dpr, 1)), 0, 0.5);
      assert.ok(
        e.bytes <= RT_BUDGET || e.bytes <= floor + 1,
        `${t} ${w}x${h}@${dpr}: ${(e.bytes / 1e6).toFixed(0)} MB`,
      );
      assert.ok(e.pr >= 1 && e.pr <= TIERS[t].prCap);
    }
  // A 1080p screen holds tier 3 as specified and tier 4 only slightly degraded; 4K at 1x falls back to no MSAA.
  const e3 = effective(3, 1920, 1080, 1);
  assert.deepEqual([e3.pr, e3.msaa, e3.bloom], [1, 2, 0.75]);
  assert.equal(effective(4, 3840, 2160, 1).msaa, 0);
  assert.deepEqual(effective(0, 3840, 2160, 1), {
    pr: 1,
    msaa: 0,
    bloom: 0.5,
    bytes: targetBytes(3840, 2160, 1, 0, 0.5),
  });
});

test('capability picker: the reference kiosk GPU is tier 0, software is tier 0, strong GPUs go higher', () => {
  assert.equal(guessFromRenderer('ANGLE (Intel, Mesa Intel(R) HD Graphics (BSW), OpenGL ES 3.2)'), 0);
  assert.equal(guessFromRenderer('ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL)'), 0);
  assert.equal(guessFromRenderer('Intel(R) HD Graphics 405'), 0);
  assert.equal(guessFromRenderer('Google SwiftShader'), 0);
  assert.equal(guessFromRenderer('llvmpipe (LLVM 15)'), 0);
  assert.equal(guessFromRenderer(''), 0);
  assert.equal(guessFromRenderer('Something Unknown 9000'), 0);
  assert.equal(guessFromRenderer('Intel(R) Iris(R) Xe Graphics'), 2);
  assert.equal(guessFromRenderer('Intel(R) Arc(TM) A770 Graphics'), 3);
  assert.equal(guessFromRenderer('Apple M2'), 3);
  assert.equal(guessFromRenderer('ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Max, Unspecified Version)'), 4);
  assert.equal(guessFromRenderer('Apple M2 Ultra'), 4);
  assert.equal(guessFromRenderer('NVIDIA GeForce RTX 4080'), 4);
  assert.equal(guessFromRenderer('AMD Radeon RX 7900 XTX'), 4);
  assert.equal(guessFromRenderer('NVIDIA GeForce RTX 4060'), 3);
  assert.equal(guessFromRenderer('Intel(R) UHD Graphics 730'), 2);
  assert.equal(guessFromRenderer('Apple GPU'), 2);
  assert.equal(guessFromRenderer('Adreno (TM) 740'), 2);
  assert.equal(guessFromRenderer('Adreno (TM) 530'), 1);
  assert.equal(guessFromRenderer('NVIDIA GeForce RTX 3060'), 3);
  assert.equal(guessFromRenderer('AMD Radeon RX 6700 XT'), 3);
  assert.equal(guessFromRenderer('AMD Radeon Graphics'), 2);
});

test('capability picker: weak hardware hints and huge buffers pull the guess down', () => {
  const base = { renderer: 'NVIDIA GeForce RTX 3060', dpr: 1, width: 1920, height: 1080 };
  assert.equal(pickTier(base), 3);
  assert.equal(pickTier({ ...base, renderer: 'NVIDIA GeForce RTX 4080' }), 3); // unknown core count: not tier 4
  assert.equal(pickTier({ ...base, renderer: 'NVIDIA GeForce RTX 4080', cores: 4 }), 3);
  assert.equal(pickTier({ ...base, renderer: 'NVIDIA GeForce RTX 4080', cores: 16 }), 4);
  assert.equal(pickTier({ ...base, renderer: 'Apple M3 Pro', cores: 12 }), 4);
  assert.equal(pickTier({ ...base, cores: 2 }), 1);
  assert.equal(pickTier({ ...base, deviceMemory: 2 }), 1);
  assert.equal(pickTier({ ...base, width: 3840, height: 2160 }), 2);
  assert.equal(pickTier({ ...base, renderer: 'Intel HD Graphics 405', cores: 4, deviceMemory: 8 }), 0);
});

test('?q / ?qmax / stored tier', () => {
  assert.deepEqual(parseChoice('2', null, 0, 3), { tier: 2, auto: false, max: 4 });
  assert.deepEqual(parseChoice('4', null, 0, 1), { tier: 4, auto: false, max: 4 });
  assert.deepEqual(parseChoice('auto', null, 2, null), { tier: 2, auto: true, max: 4 });
  assert.deepEqual(parseChoice(null, '1', 3, null), { tier: 1, auto: true, max: 1 });
  assert.deepEqual(parseChoice(null, '4', 4, null), { tier: 4, auto: true, max: 4 });
  assert.deepEqual(parseChoice(null, null, 3, 1), { tier: 1, auto: true, max: 4 });
  assert.deepEqual(parseChoice('9', 'x', 1, null), { tier: 1, auto: true, max: 4 });
  assert.deepEqual(parseChoice(null, '5', 4, null), { tier: 4, auto: true, max: 4 });
});

test('governor: steps up one tier per >= 10 s while there is headroom, stops at max', () => {
  const g = newGov(0, 2, 0);
  const ch = run(g, 0, 60, 16.7, 6);
  assert.deepEqual(
    ch.map((c) => c.tier),
    [1, 2],
  );
  assert.ok(ch[0].t >= GOV.upMinGapMs && ch[1].t - ch[0].t >= GOV.upMinGapMs);
  assert.equal(g.tier, 2);
});

test('governor: a vsynced client with high real cost does not climb', () => {
  const g = newGov(0, 3, 0);
  assert.deepEqual(run(g, 0, 60, 16.7, 15), []);
});

test('governor: p95 > 20 ms or fps < 52 steps down once there is 3 s of evidence', () => {
  const g = newGov(2, 3, 0);
  const ch = run(g, 0, 8, 25, 22);
  assert.equal(ch[0].tier, 1);
  assert.ok(ch[0].t <= GOV.settleMs + GOV.downMinMs + 400, `late: ${ch[0].t}`);
  const h = newGov(2, 3, 0);
  assert.equal(run(h, 0, 10, 20, 10)[0]?.tier, 1); // steady 50 fps
});

test('governor: spikes below the thresholds do not step down', () => {
  const g = newGov(2, 2, 0);
  let n = 0;
  const out: number[] = [];
  for (let t = 0; t < 30000; ) {
    const iv = ++n % 40 === 0 ? 45 : 16.7; // 2.5 % hitches: p95 stays at 16.7
    t += iv;
    const r = governorStep(g, t, iv, n % 1 === 0 ? 8 : undefined);
    if (r !== null) out.push(r);
  }
  assert.deepEqual(out, []);
});

test('governor: never oscillates; a tier that failed twice is banned for the session', () => {
  const g = newGov(0, 3, 0);
  // Tier 1 is fine, tier 2 collapses every time it is tried.
  const log: number[] = [];
  let t = 0;
  let n = 0;
  while (t < 600000) {
    const bad = g.tier >= 2;
    const iv = bad ? 30 : 16.7;
    t += iv;
    const r = governorStep(g, t, iv, ++n % 1 === 0 ? (bad ? 25 : 6) : undefined);
    if (r !== null) log.push(r);
  }
  // 0->1->2 (fail) ->1 ... retry of 2 only after retryDownMs, banned after the second fail.
  assert.equal(g.banned[2], true);
  assert.equal(g.downs[2], 2);
  assert.equal(g.tier, 1);
  assert.equal(log.filter((x) => x === 2).length, 2);
  assert.ok(log.length <= 6, `too many changes: ${log}`);
});

test('governor: respects retry cooldown after a down and ignores hidden-tab gaps', () => {
  const g = newGov(1, 3, 0);
  run(g, 0, 8, 30, 25);
  assert.equal(g.tier, 0);
  const ch = run(g, 8000, 150, 16.7, 5); // fine now, but tier 1 is cooling down for 180 s
  assert.deepEqual(ch, []);
  const later = run(g, 158000, 60, 16.7, 5);
  assert.equal(later[0]?.tier, 1);
  const h = newGov(1, 3, 0);
  assert.equal(governorStep(h, 5000, 5000, 5), null); // a 5 s gap is not a signal
  assert.equal(h.intervals.length, 0);
  const ups = run(h, 5000, 30, 16.7, 5) as { tier: number }[];
  assert.equal(ups[0].tier as Tier, 2);
});

test('governor: climbs 0 -> 4 one tier at a time, never above qmax, and stops at the top', () => {
  const g = newGov(0, 4, 0);
  const ch = run(g, 0, 120, 16.7, 5);
  assert.deepEqual(
    ch.map((c) => c.tier),
    [1, 2, 3, 4],
  );
  for (let i = 1; i < ch.length; i++) assert.ok(ch[i].t - ch[i - 1].t >= GOV.upMinGapMs);
  const h = newGov(0, 2, 0);
  assert.deepEqual(
    run(h, 0, 120, 16.7, 5).map((c) => c.tier),
    [1, 2],
  );
});

test('governor: tier 3 failing twice is banned while tier 2 is kept; downs/bans arrays cover 5 tiers', () => {
  const g = newGov(0, 4, 0, [false, false, false, false]); // a 4-entry list from an older session is padded
  assert.equal(g.banned.length, 5);
  assert.equal(g.downs.length, 5);
  let t = 0;
  let n = 0;
  while (t < 900000) {
    const bad = g.tier >= 3;
    const iv = bad ? 30 : 16.7;
    t += iv;
    governorStep(g, t, iv, ++n && bad ? 25 : 6);
  }
  assert.equal(g.banned[3], true);
  assert.equal(g.tier, 2);
  assert.equal(g.banned[4], false);
});
