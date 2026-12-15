/// <reference types="node" />
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Layout } from '../src/hud.ts';
import {
  HOST_TAGS,
  agentTagOn,
  agentText,
  coreTagOn,
  gatewayDistance,
  gatewaySlotY,
  hostTagOn,
  onScreenNdc,
} from '../src/scene/labels.ts';

const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
const landscape: Layout = { top: 50, term: { l: 10, t: 400, r: 300, b: 590 }, portrait: false };
const portrait: Layout = { top: 50, term: { l: 0, t: 400, r: 1000, b: 600 }, portrait: true };

test('onScreenNdc: in front and inside 95 % of the screen', () => {
  assert.equal(onScreenNdc(0, 0, 0.5), true);
  assert.equal(onScreenNdc(0.94, -0.94, 0.99), true);
  assert.equal(onScreenNdc(0.95, 0, 0.5), false);
  assert.equal(onScreenNdc(0, -0.96, 0.5), false);
  assert.equal(onScreenNdc(0, 0, 1), false);
});

test('agent / core tags hide under their own card', () => {
  assert.equal(agentTagOn(false, 0, 0, 0.5), true);
  assert.equal(agentTagOn(true, 0, 0, 0.5), false);
  assert.equal(coreTagOn(true, false, 0.5), true);
  assert.equal(coreTagOn(false, false, 0.5), false);
  assert.equal(coreTagOn(true, true, 0.5), false);
  assert.equal(coreTagOn(true, false, 1.2), false);
});

test('hostTagOn: inside the scene box, clear of the HUD bands, hidden under its own card', () => {
  assert.equal(hostTagOn(false, 0.5, 500, 300, 1000, 600, landscape), true);
  assert.equal(hostTagOn(true, 0.5, 500, 300, 1000, 600, landscape), false);
  assert.equal(hostTagOn(false, 0.5, 40, 300, 1000, 600, landscape), false);
  assert.equal(hostTagOn(false, 0.5, 960, 300, 1000, 600, landscape), false);
  assert.equal(hostTagOn(false, 0.5, 500, 60, 1000, 600, landscape), false); // top + 10
  assert.equal(hostTagOn(false, 0.5, 500, 61, 1000, 600, landscape), true);
  assert.equal(hostTagOn(false, 0.5, 500, 591, 1000, 600, landscape), false); // H - 10
  assert.equal(hostTagOn(false, 0.5, 500, 391, 1000, 600, portrait), false); // terminal top - 10
  assert.equal(hostTagOn(false, 0.5, 500, 389, 1000, 600, portrait), true);
  assert.equal(hostTagOn(false, 1, 500, 300, 1000, 600, landscape), false);
});

test('agentText appends the working state', () => {
  assert.equal(agentText(false, 'assistant'), 'assistant');
  assert.equal(agentText(true, 'assistant'), 'assistant · working');
});

test('gatewaySlotY keeps slots under the top bar and clear of the terminal', () => {
  near(gatewaySlotY(0.2, 500, 600, landscape), 120);
  near(gatewaySlotY(0.05, 500, 600, landscape), 110); // 50 + 10 % of H
  near(gatewaySlotY(0.56, 100, 600, landscape), 316); // beside the terminal: lifted to terminal top - 14 % of H
  near(gatewaySlotY(0.56, 500, 600, landscape), 336);
  assert.ok(Number.isNaN(gatewaySlotY(0.56, 500, 600, portrait))); // the strip below the scene
  near(gatewaySlotY(0.2, 500, 600, portrait), 120);
});

test('gatewayDistance sits beyond the universe', () => {
  assert.equal(gatewayDistance(50, 10), 85);
  assert.equal(gatewayDistance(10, 100), 260);
});

test('twelve host tag ids, h0..h11', () => {
  assert.equal(HOST_TAGS.length, 12);
  assert.equal(HOST_TAGS[0], 'h0');
  assert.equal(HOST_TAGS[11], 'h11');
});
