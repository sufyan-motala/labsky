/// <reference types="node" />
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fmtBytes, fmtRate } from '../src/hud.ts';

test('byte formatting: card keeps one decimal below 100, header (short) drops it from 10', () => {
  assert.equal(fmtBytes(512), '512 B');
  assert.equal(fmtBytes(11 * 1024), '11.0 KB');
  assert.equal(fmtBytes(11 * 1024, true), '11 KB');
  assert.equal(fmtBytes(7.8 * 1024, true), '7.8 KB');
  assert.equal(fmtRate(2.5 * 1024 * 1024), '2.5 MB/s');
});
