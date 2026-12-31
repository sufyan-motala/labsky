// Privacy defaults that had no failing test when weakened: nothing name-like gets through with the opt-ins off.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type HaState, mapHa } from '../src/adapters/homeassistant-map.ts';
import { type SessionInfo, sessionEvents } from '../src/adapters/tautulli.ts';
import { redactUrl } from '../src/adapters/util.ts';

test('home assistant: free text from every text-like domain is hidden', () => {
  for (const domain of ['sensor', 'text', 'input_text', 'select', 'input_select']) {
    const s: HaState = { entity_id: `${domain}.thing`, state: 'Alice Cottage', attributes: {} };
    const out = mapHa([s], { entities: s.entity_id, showNames: false });
    assert.ok(!JSON.stringify(out).includes('Alice'), domain);
  }
});

test('home assistant: a number whose id names a location or contact is hidden even with a unit', () => {
  const words = [
    'latitude',
    'longitude',
    'lat',
    'lon',
    'lng',
    'zip',
    'zipcode',
    'postal',
    'postcode',
    'phone',
    'address',
  ];
  for (const word of words) {
    const s: HaState = { entity_id: `sensor.my_${word}`, state: '54321', attributes: { unit_of_measurement: 'x' } };
    const out = mapHa([s], { entities: s.entity_id, showNames: false });
    assert.ok(!JSON.stringify(out).includes('54321'), word);
  }
});

test('tautulli: pause, resume, buffering and transcode lines carry no title or viewer by default', () => {
  const base: SessionInfo = {
    how: 'direct play',
    title: 'Secret Film',
    user: 'alice',
    decision: 'direct play',
    state: 'playing',
    wan: false,
    hw: false,
    bytesPerSec: 0,
    mediaType: 'movie',
  };
  const at = (patch: Partial<SessionInfo>) => new Map([['1', { ...base, ...patch }]]);
  const steps = [
    sessionEvents(at({}), at({ state: 'paused' }), false),
    sessionEvents(at({ state: 'paused' }), at({}), false),
    sessionEvents(at({}), at({ state: 'buffering' }), false),
    sessionEvents(at({}), at({ decision: 'transcode', how: 'transcode' }), false),
  ];
  for (const lines of steps) {
    assert.equal(lines.length, 1);
    assert.doesNotMatch(lines[0].text, /Secret Film|alice/);
  }
});

test('redactUrl: a fragment alone is cut, since it can hold a token', () => {
  assert.equal(redactUrl('http://host/path#token=abc'), 'http://host/path');
});
