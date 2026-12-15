/// <reference types="node" />
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HIDE_AFTER, LabelPlacer, SHOW_AFTER, estimateTagWidth, followOffset, hostPri } from '../src/scene/labels.ts';

// A 1000 x 600 sky, labels 100 x 20. Slot 0 = centred below the anchor.
function sky(): LabelPlacer {
  const P = new LabelPlacer();
  P.W = 1000;
  P.minY = 50;
  P.maxY = 590;
  return P;
}
function label(P: LabelPlacer, pri: number, x: number, y: number, gap = 0): number {
  const i = P.add(pri);
  P.x[i] = x;
  P.y[i] = y;
  P.gap[i] = gap;
  P.w[i] = 100;
  P.h[i] = 20;
  P.want[i] = 1;
  return i;
}
function run(P: LabelPlacer, frames: number): void {
  for (let f = 0; f < frames; f++) P.step();
}
const box = (P: LabelPlacer, i: number) => [P.x[i] + P.outX[i] - 50, P.y[i] + P.outY[i]];

test('a lone label shows after SHOW_AFTER free frames, in its home slot', () => {
  const P = sky();
  const a = label(P, 1, 500, 300);
  run(P, SHOW_AFTER - 1);
  assert.equal(P.ok[a], 0);
  P.step();
  assert.equal(P.ok[a], 1);
  assert.deepEqual(box(P, a), [450, 300]);
});

test('two overlapping hosts: the bigger keeps the slot, the other moves to the next free slot (further below)', () => {
  const P = sky();
  const big = label(P, hostPri(80), 500, 300);
  const small = label(P, hostPri(20), 520, 310); // overlaps slot 0 of big
  run(P, SHOW_AFTER);
  assert.equal(P.ok[big], 1);
  assert.deepEqual(box(P, big), [450, 300]);
  assert.equal(P.ok[small], 1);
  assert.equal(P.pick[small], 1); // 1.15 label heights lower: y = 310 + 23
  assert.deepEqual(box(P, small), [470, 333]);
});

test('registration order does not matter: priority decides', () => {
  const P = sky();
  const small = label(P, hostPri(20), 520, 310);
  const big = label(P, hostPri(80), 500, 300);
  run(P, SHOW_AFTER);
  assert.deepEqual(box(P, big), [450, 300]);
  assert.deepEqual(box(P, small), [470, 333]);
});

test('agent beats a host; core beats the agent; the host is squeezed out', () => {
  const P = sky();
  const host = label(P, hostPri(500), 500, 300);
  const agent = label(P, 0.5, 500, 300);
  const core = label(P, 0, 500, 300);
  run(P, SHOW_AFTER);
  assert.deepEqual(box(P, core), [450, 300]);
  // Newly shown labels need 10 px clearance: slot 1 (323) is only 3 px under the core, so the agent takes slot 5.
  assert.equal(P.pick[agent], 5);
  assert.deepEqual(box(P, agent), [450, 346]);
  assert.equal(P.ok[host], 0); // slot 2 (above, 277) is 3 px from the core, slots 0..5 all taken or too close
});

test('the above slot jumps over the body (gap)', () => {
  const P = sky();
  label(P, 0, 500, 300);
  label(P, 0.5, 500, 323);
  const c = label(P, 1, 500, 300, 15);
  run(P, SHOW_AFTER);
  // slots 0 and 1 taken: slot 2 = above, y = 300 - 23 - 2 * 15
  assert.equal(P.pick[c], 2);
  assert.deepEqual(box(P, c), [450, 247]);
});

test('viewport edge: clamped inside 4 px of the side; top / terminal band: slot leaving the sky is skipped', () => {
  const P = sky();
  const left = label(P, 1, 10, 300);
  const right = label(P, 1, 995, 400);
  run(P, SHOW_AFTER);
  assert.deepEqual(box(P, left), [4, 300]);
  assert.deepEqual(box(P, right), [896, 400]);
  // Terminal box below y = 560 (portrait): home slot would end at 575 > maxY 590? no, 570 fits; push it to the edge.
  const P2 = sky();
  P2.maxY = 330;
  const low = label(P2, 1, 500, 305); // slot 0: 305..325 fits; slot 1 would go to 328..348: out
  const lower = label(P2, 2, 500, 305);
  run(P2, SHOW_AFTER);
  assert.equal(P2.ok[low], 1);
  assert.equal(P2.ok[lower], 0); // above slot (305 - 23 = 282) is free: but the pad rule needs 4 px; 282..302 vs 305 = 3 px
  // Above slot of a label with a taller gap lands clear:
  const P3 = sky();
  P3.maxY = 330;
  label(P3, 1, 500, 305);
  const up = label(P3, 2, 500, 305, 10);
  run(P3, SHOW_AFTER);
  assert.equal(P3.ok[up], 1);
  assert.equal(P3.pick[up], 2);
  assert.deepEqual(box(P3, up), [450, 262]);
});

test('obstacles (card, terminal) block slots', () => {
  const P = sky();
  const a = label(P, 1, 500, 300);
  P.clearObstacles();
  P.addObstacle(400, 290, 600, 330); // covers slots 0 and 1
  run(P, SHOW_AFTER);
  assert.equal(P.pick[a], 5); // 10 px pad: slot 2 (277..297) is 3 px from the obstacle, slot 1 is inside it
  assert.deepEqual(box(P, a), [450, 346]);
});

test('hysteresis: a placed label keeps its slot after the cause goes away; a hidden one waits SHOW_AFTER frames', () => {
  const P = sky();
  const a = label(P, 1, 500, 300);
  run(P, SHOW_AFTER);
  P.clearObstacles();
  P.addObstacle(400, 290, 600, 330);
  P.step();
  assert.equal(P.pick[a], 5); // shown label (pad 4): slots 0 and 1 are inside the obstacle, slot 2 (277..297) is 3 px short
  assert.equal(P.ok[a], 1);
  P.clearObstacles();
  run(P, 30);
  assert.equal(P.pick[a], 5); // stays: no flip back to slot 0
  assert.equal(P.ok[a], 1);
});

// A full-sky label of higher priority: blocks every slot of the others without being a fixed obstacle (those hide at once).
function blocker(P: LabelPlacer): number {
  const b = label(P, 0, 500, 50);
  P.w[b] = 992;
  P.h[b] = 540;
  P.ok[b] = 1; // already shown
  return b;
}

test('hysteresis: blocked everywhere for fewer than HIDE_AFTER frames keeps it; then hides; comes back after SHOW_AFTER', () => {
  const P = sky();
  const a = label(P, 1, 500, 300);
  run(P, SHOW_AFTER);
  const b = blocker(P);
  run(P, HIDE_AFTER - 1);
  assert.equal(P.ok[a], 1);
  P.step();
  assert.equal(P.ok[a], 0);
  P.want[b] = 0;
  run(P, SHOW_AFTER - 1);
  assert.equal(P.ok[a], 0);
  P.step();
  assert.equal(P.ok[a], 1);
});

test('hysteresis: a brief block resets the counter (no accumulated hiding)', () => {
  const P = sky();
  const a = label(P, 1, 500, 300);
  run(P, SHOW_AFTER);
  const b = blocker(P);
  P.want[b] = 0;
  for (let r = 0; r < 5; r++) {
    P.want[b] = 1;
    run(P, HIDE_AFTER - 1);
    P.want[b] = 0;
    P.step();
    assert.equal(P.ok[a], 1);
  }
});

test('a hidden label needs the wider 10 px pad to come back; a shown one tolerates 4 px', () => {
  // Obstacles leave only slot 0 (300..320) with 6 px clearance below it; slots 1..5 are blocked.
  const wall = (P: LabelPlacer) => {
    P.clearObstacles();
    P.addObstacle(0, 326, 1000, 600);
    P.addObstacle(0, 0, 1000, 290);
    P.addObstacle(0, 0, 440, 600);
    P.addObstacle(560, 0, 1000, 600);
  };
  const hidden = sky();
  const h = label(hidden, 1, 500, 300);
  wall(hidden);
  run(hidden, SHOW_AFTER + 2);
  assert.equal(hidden.ok[h], 0); // 6 px < 10 px
  const shown = sky();
  const s = label(shown, 1, 500, 300);
  run(shown, SHOW_AFTER);
  wall(shown);
  run(shown, 3);
  assert.equal(shown.ok[s], 1); // 6 px >= 4 px
});

test('step allocates nothing and terminates for hidden / zero-size labels', () => {
  const P = sky();
  const a = label(P, 1, 500, 300);
  P.w[a] = 0;
  run(P, 5);
  assert.equal(P.ok[a], 0);
  P.want[a] = 0;
  run(P, 5);
  assert.equal(P.ok[a], 0);
});

test('add refuses past MAX_LABELS; estimateTagWidth scales with chars and font', () => {
  const P = new LabelPlacer();
  for (let i = 0; i < 16; i++) assert.equal(P.add(1), i);
  assert.equal(P.add(1), -1);
  assert.ok(estimateTagWidth(10, 14) > estimateTagWidth(5, 14));
  assert.ok(estimateTagWidth(10, 16) > estimateTagWidth(10, 14));
  assert.ok(hostPri(100) < hostPri(10) && hostPri(0) <= 2 && hostPri(500) > 1);
});

// Landscape 1920x1080: the terminal box is a fixed obstacle. A label drifting towards it (the camera moves the anchor)
// used to be "held" in its last slot for HIDE_AFTER frames and slid 2..18 px into the terminal (seen as .tag vs #term overlap).
test('a held label never overlaps a fixed obstacle while its anchor drifts into it', () => {
  const P = new LabelPlacer();
  P.W = 1920;
  P.minY = 74;
  P.maxY = 1074;
  const term = [28, 620, 681, 1052];
  const step = () => {
    P.clearObstacles();
    P.addObstacle(term[0], term[1], term[2], term[3]);
    P.step();
  };
  const a = label(P, 1, 800, 700);
  P.w[a] = 132;
  P.h[a] = 37;
  for (let f = 0; f < SHOW_AFTER; f++) step();
  assert.equal(P.ok[a], 1);
  // Walk the anchor left 1 px per frame, deep into the terminal; every candidate slot ends up blocked.
  for (let x = 800; x > 300; x--) {
    P.x[a] = x;
    step();
    if (!P.ok[a]) continue;
    const l = P.x[a] + P.outX[a] - P.w[a] / 2;
    const t = P.y[a] + P.outY[a];
    const hit = l < term[2] && l + P.w[a] > term[0] && t < term[3] && t + P.h[a] > term[1];
    assert.equal(hit, false, `overlap at anchor x=${x}: label left ${l}`);
  }
});

test('followOffset: eases while the slot stays, jumps when the slot changes', () => {
  assert.equal(followOffset(0, 100, true), 100);
  assert.ok(Math.abs(followOffset(0, 100, false) - 18) < 1e-9);
  assert.equal(followOffset(100, 100, false), 100);
  // A fixed slot converges, never overshoots.
  let v = 0;
  for (let f = 0; f < 60; f++) v = followOffset(v, 100, false);
  assert.ok(v < 100 && v > 99.9);
});
