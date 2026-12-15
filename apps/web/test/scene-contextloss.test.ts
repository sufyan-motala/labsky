import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RELOAD_GUARD_MS, RESTORE_MS, createLossGuard } from '../src/scene/contextloss.ts';

test('lost then restored in time resumes and never reloads', () => {
  const g = createLossGuard(null, () => assert.fail('no reload'));
  assert.equal(g.lost(1000), 'pause');
  assert.equal(g.poll(1000 + RESTORE_MS - 1), 'none');
  assert.equal(g.restored(5000), 'resume');
  assert.equal(g.isLost, false);
  assert.equal(g.poll(1000 + RESTORE_MS * 5), 'none');
});

test('not restored within the window reloads exactly once', () => {
  const rec: number[] = [];
  const g = createLossGuard(null, (t) => rec.push(t));
  g.lost(0);
  assert.equal(g.poll(RESTORE_MS), 'reload');
  assert.equal(g.poll(RESTORE_MS + 1000), 'none');
  assert.deepEqual(rec, [RESTORE_MS]);
});

test('a recent previous reload suppresses another one (no reload loop)', () => {
  const g = createLossGuard(100_000, () => assert.fail('no reload'));
  g.lost(105_000);
  assert.equal(g.poll(105_000 + RESTORE_MS), 'none');
  // an old record does not block
  const g2 = createLossGuard(0, () => {});
  g2.lost(RELOAD_GUARD_MS + 1);
  assert.equal(g2.poll(RELOAD_GUARD_MS + 1 + RESTORE_MS), 'reload');
});

test('duplicate lost / stray restored are ignored; a second loss restarts the window', () => {
  const g = createLossGuard(null, () => {});
  assert.equal(g.restored(0), 'none');
  assert.equal(g.lost(0), 'pause');
  assert.equal(g.lost(500), 'none');
  assert.equal(g.restored(600), 'resume');
  assert.equal(g.lost(20_000), 'pause');
  assert.equal(g.poll(20_000 + RESTORE_MS - 1), 'none');
  assert.equal(g.poll(20_000 + RESTORE_MS), 'reload');
});
