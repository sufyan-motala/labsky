/// <reference types="node" />
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vector3 } from 'three';
import type { Layout } from '../src/hud.ts';
import {
  axisNudge,
  axisTarget,
  cardAction,
  critOverride,
  elevFit,
  focusStep,
  follow,
  frameBox,
  logLerp,
  overviewDir,
  overviewElev,
  overviewLength,
  smoothstep,
  spotDistance,
  spotLength,
  TOP_AZ,
  TOP_ELEV,
  zoomFit,
  zwStep,
} from '../src/scene/camera.ts';

const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const landscape: Layout = { top: 50, term: { l: 10, t: 400, r: 300, b: 590 }, portrait: false };
const portrait: Layout = { top: 50, term: { l: 0, t: 400, r: 1000, b: 600 }, portrait: true };

test('phase lengths: normal spotlight 3 s in + 8 s dwell, crit 16 s; short pause after a crit', () => {
  assert.equal(spotLength(false), 11);
  assert.equal(spotLength(true), 16);
  assert.equal(overviewLength(false), 30);
  assert.equal(overviewLength(true), 6);
});

test('critOverride interrupts normal phases at once, respects the pause after a crit spotlight', () => {
  assert.equal(critOverride(false, 'overview', false, false), false);
  assert.equal(critOverride(true, 'overview', false, false), true);
  assert.equal(critOverride(true, 'overview', false, true), false);
  assert.equal(critOverride(true, 'spot', false, false), true);
  assert.equal(critOverride(true, 'spot', true, false), false);
});

test('cardAction: shows after 2.4 s, hides 1 s before the end', () => {
  assert.equal(cardAction(false, 2.5, 11), 1);
  assert.equal(cardAction(false, 2.4, 11), 0);
  assert.equal(cardAction(false, 10.5, 11), 0);
  assert.equal(cardAction(true, 5, 11), 0);
  assert.equal(cardAction(true, 10.1, 11), -1);
});

test('zwStep ramps over 3 s, clamps, and reduced motion never leaves 0', () => {
  assert.equal(zwStep(0.5, 1.5, true, false), 1);
  assert.equal(zwStep(0.9, 3, true, false), 1);
  assert.equal(zwStep(0.5, 0.75, false, false), 0.25);
  assert.equal(zwStep(0.2, 3, false, false), 0);
  assert.equal(zwStep(0, 1, true, true), 0);
});

test('smoothstep and logLerp', () => {
  assert.equal(smoothstep(0), 0);
  assert.equal(smoothstep(0.5), 0.5);
  assert.equal(smoothstep(1), 1);
  assert.equal(smoothstep(0.25), 0.15625);
  near(logLerp(100, 400, 0), 100);
  near(logLerp(100, 400, 0.5), 200);
  near(logLerp(100, 400, 1), 400);
});

test('overview pose: elevation sway and direction', () => {
  assert.equal(overviewElev(0, 0), 0.58);
  near(overviewElev(0.1, 0), 0.68);
  const v = overviewDir(0, 0, new Vector3());
  assert.deepEqual(v.toArray(), [1, 0, 0]);
  const w = overviewDir(Math.PI / 2, 0, new Vector3());
  near(w.x, 0);
  near(w.z, 1);
  near(overviewDir(0.7, 0.4, new Vector3()).length(), 1);
});

test('spotDistance stays within 42..68 % of the overview distance', () => {
  assert.equal(spotDistance(10, 100), 42);
  assert.equal(spotDistance(100, 100), 68);
  near(spotDistance(60, 100), 55.2);
});

test('follow and focusStep', () => {
  assert.equal(follow(1, 0), 0);
  near(follow(1, 2.2), 1 - Math.exp(-2.2));
  assert.equal(focusStep(0, true, 2, 1), 0.55);
  assert.equal(focusStep(0.55, false, 2, 1), 0);
  assert.equal(focusStep(0, true, 0.5, 1), 0);
});

test('frameBox: extents vs cores, landscape terminal and portrait strip', () => {
  const o = new Float64Array(4);
  const pad = 21; // 3.5 % of the short side (600)
  frameBox(o, 1000, 600, landscape, false, 0, 0);
  near(o[0], pad);
  near(o[1], 1000 - pad);
  near(o[2], 50 + pad);
  near(o[3], 600 - pad);
  frameBox(o, 1000, 600, landscape, true, 30, 100);
  near(o[0], pad + 30);
  near(o[1], 1000 - pad - 30);
  near(o[2], 50 + 30 + pad);
  near(o[3], 600 - 30 - pad);
  // A core level with the terminal must sit right of it.
  frameBox(o, 1000, 600, landscape, true, 30, 380);
  near(o[0], 300 + 30 + pad);
  frameBox(o, 1000, 600, portrait, false, 0, 0);
  near(o[3], 400 + pad * 0.6);
  frameBox(o, 1000, 600, portrait, true, 30, 380);
  near(o[3], 400 - 30 - pad);
  near(o[0], pad + 30); // no terminal shove in portrait
});

test('axisTarget: centres extents, clamps to the feasible interval, nudges a lone subject', () => {
  assert.equal(axisTarget(-10, 30, -10, 30, 0), 10);
  assert.equal(axisTarget(-10, 30, 0, 5, 0), 5);
  assert.equal(axisTarget(-10, 30, 5, 0, 0), 2.5);
  assert.equal(axisTarget(-1e9, 1e9, -20, 40, -8), 2);
});

test('axisNudge keeps open sky for the card', () => {
  assert.equal(axisNudge(0, false, 1000, 600), -80);
  assert.equal(axisNudge(0, true, 1000, 600), 0);
  near(axisNudge(1, true, 1000, 600), 42);
  assert.equal(axisNudge(1, false, 1000, 600), 0);
});

test('zoomFit aims for 2-6 % slack and stays within 0.4..2', () => {
  assert.equal(zoomFit(1, 0.04, 0.5), 1);
  near(zoomFit(1, 0.01, 0.5), 1.0075);
  near(zoomFit(1, 0.1, 0.5), 0.97);
  assert.equal(zoomFit(2, 0, 1), 2);
  assert.equal(zoomFit(0.4, 1, 1), 0.4);
});

test('elevFit tilts towards the spare axis within -0.25..0.7', () => {
  near(elevFit(0, 0.5, 1), 0.3);
  assert.equal(elevFit(0.69, 1, 1), 0.7);
  assert.equal(elevFit(-0.2, -1, 1), -0.25);
});

test('2d view looks straight down with world +x to screen right', () => {
  const d = overviewDir(TOP_AZ, TOP_ELEV, new Vector3());
  assert.ok(d.y > 0.999999);
  const right = new Vector3(0, 1, 0).cross(d).normalize();
  near(right.x, 1);
});
