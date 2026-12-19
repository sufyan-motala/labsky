import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDisplay } from '../src/config.ts';
import { Store } from '../src/store.ts';

test('display: env -> render defaults', () => {
  assert.deepEqual(parseDisplay({}), {});
  assert.deepEqual(parseDisplay({ LABSKY_FPS: '30', LABSKY_QUALITY_TIER: '1', LABSKY_QUALITY_MAX: '2' }), {
    fps: 30,
    q: '1',
    qmax: '2',
  });
  assert.deepEqual(parseDisplay({ LABSKY_QUALITY_TIER: ' AUTO ' }), { q: 'auto' });
  assert.equal(parseDisplay({ LABSKY_FPS: '29.6' }).fps, 30, 'rounded');
  assert.equal(parseDisplay({ LABSKY_FPS: '9999' }).fps, 240, 'clamped');
});

test('display: invalid values are dropped, never guessed at', () => {
  assert.equal(parseDisplay({ LABSKY_DEBUG: 'Verbose' }).debug, 'verbose');
  assert.equal(parseDisplay({ LABSKY_DEBUG: ' fps ' }).debug, 'fps');
  assert.deepEqual(parseDisplay({ LABSKY_DEBUG: 'yes' }), {}, 'only fps or verbose');
  assert.deepEqual(parseDisplay({ LABSKY_FPS: 'fast', LABSKY_QUALITY_TIER: '7', LABSKY_QUALITY_MAX: 'auto' }), {});
  assert.deepEqual(parseDisplay({ LABSKY_FPS: '0' }), {}, '0 means uncapped, same as unset');
  assert.deepEqual(parseDisplay({ LABSKY_FPS: '5' }), {}, 'below 10 would look broken');
  assert.deepEqual(parseDisplay({ LABSKY_FPS: '-30' }), {});
});

test('display: snapshot carries the defaults only when set', () => {
  assert.equal('display' in new Store('lab').snapshot(), false);
  assert.equal('display' in new Store('lab', [], '', {}).snapshot(), false);
  assert.deepEqual(new Store('lab', [], '', { fps: 30 }).snapshot().display, { fps: 30 });
});

test('display: LABSKY_BOOT=0/off/false/no turns the intro off; anything else leaves it on', () => {
  for (const v of ['0', 'off', ' False ', 'NO']) assert.deepEqual(parseDisplay({ LABSKY_BOOT: v }), { boot: false });
  for (const v of ['1', 'on', '', 'maybe']) assert.deepEqual(parseDisplay({ LABSKY_BOOT: v }), {});
});
