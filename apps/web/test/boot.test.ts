/// <reference types="node" />
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootEnabled } from '../src/boot.ts';

test('boot switch: ?boot=0 off, ?boot=1 beats the server, server off otherwise', () => {
  assert.equal(bootEnabled(null, false), true);
  assert.equal(bootEnabled('0', false), false);
  assert.equal(bootEnabled(null, true), false);
  assert.equal(bootEnabled('1', true), true);
  assert.equal(bootEnabled('0', true), false);
});
