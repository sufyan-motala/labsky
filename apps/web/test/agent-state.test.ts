import { test } from 'node:test';
import assert from 'node:assert/strict';
import { thinkFloor, WORKING_FLOOR } from '../src/scene/universe/agent-state.ts';

test('agent state: idle has no floor, working holds steady, waiting breathes within 0.25..0.75', () => {
  assert.equal(thinkFloor(undefined, 3), 0);
  assert.equal(thinkFloor(0, 3), 0);
  assert.equal(thinkFloor(1, 0), WORKING_FLOOR);
  assert.equal(thinkFloor(1, 9), WORKING_FLOOR);
  let lo = 1;
  let hi = 0;
  for (let t = 0; t < 10; t += 0.05) {
    const f = thinkFloor(2, t);
    lo = Math.min(lo, f);
    hi = Math.max(hi, f);
  }
  assert.ok(lo >= 0.25 - 1e-9 && lo < 0.27 && hi <= 0.75 + 1e-9 && hi > 0.73, `${lo} ${hi}`);
});
