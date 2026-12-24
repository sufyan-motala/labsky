import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  type CfSample,
  cloudflaredEvents,
  createServicesAdapter,
  mapCloudflared,
  mapHoncho,
  mapOllama,
  ollamaEvents,
  parseCloudflared,
  servicesEnabled,
} from '../src/adapters/services.ts';

const read = (n: string) => readFileSync(new URL(`./fixtures/services/${n}`, import.meta.url), 'utf8');
const loaded = JSON.parse(read('ollama-ps-loaded.json'));
const empty = JSON.parse(read('ollama-ps-empty.json'));
const cf = parseCloudflared(read('cloudflared-metrics.txt'));

test('services: enabled only with a URL', () => {
  const c = { ollamaUrl: '', honchoUrl: '', cloudflaredMetricsUrl: '', intervalMs: 1 };
  assert.equal(servicesEnabled(c), false);
  assert.equal(servicesEnabled({ ...c, honchoUrl: 'http://x' }), true);
});

test('ollama: loaded model -> metrics and weak keyed service', () => {
  const e = mapOllama(loaded, '0.0.0');
  assert.equal(e.id, 'services:ollama');
  assert.equal(e.weak, true);
  assert.deepEqual(e.keys, ['app:ollama', 'svc:ollama']);
  assert.deepEqual(e.metrics, { modelsLoaded: 1, vramBytes: 5368709120 });
  assert.equal(e.detail, '1 loaded · 5.0 GB VRAM · v0.0.0');
  assert.equal(mapOllama(empty).detail, 'idle');
  assert.equal(mapOllama(empty).metrics?.modelsLoaded, 0);
});

test('ollama: load/unload lines, first poll silent', () => {
  const a = ollamaEvents(undefined, loaded.models);
  assert.deepEqual(a.events, []);
  const b = ollamaEvents(a.names, []);
  assert.deepEqual(
    b.events.map((e) => e.text),
    ['ollama unloaded example-model:8b'],
  );
  const c = ollamaEvents(b.names, loaded.models);
  assert.deepEqual(
    c.events.map((e) => e.text),
    ['ollama loaded example-model:8b'],
  );
  assert.deepEqual(ollamaEvents(c.names, loaded.models).events, []);
});

test('honcho: health ok / odd / down', () => {
  assert.equal(mapHoncho({ status: 'ok' }).status, 'ok');
  assert.equal(mapHoncho({ status: 'degraded' }).status, 'warn');
});

test('cloudflared: parse fixture', () => {
  assert.deepEqual(cf, { ha: 4, requests: 1200, errors: 3, fiveXx: 4 });
});

test('cloudflared: rate from counter delta, never negative, warn on spike, down at 0', () => {
  const first = mapCloudflared(cf, 10_000);
  assert.deepEqual(first.metrics, { haConnections: 4 });
  assert.equal(first.status, 'ok');
  const next: CfSample = { ...cf, requests: 1300 };
  const e = mapCloudflared(next, 20_000, { sample: cf, at: 10_000 });
  assert.equal(e.metrics?.reqPerSec, 10);
  const reset = mapCloudflared({ ...cf, requests: 5 }, 30_000, { sample: next, at: 20_000 });
  assert.equal(reset.metrics?.reqPerSec, 0);
  const spike = mapCloudflared({ ...next, errors: 10 }, 20_000, { sample: cf, at: 10_000 });
  assert.equal(spike.status, 'warn');
  const dead = mapCloudflared({ ...cf, ha: 0 }, 20_000, { sample: cf, at: 10_000 });
  assert.equal(dead.status, 'down');
  assert.throws(() => mapCloudflared({ ha: undefined, requests: 1, errors: 0, fiveXx: 0 }, 1));
});

test('cloudflared: the error threshold is per poll interval, so a long idle gap is not a spike', () => {
  const prev = { sample: cf, at: 0 };
  const errors = (n: number) => ({ ...cf, errors: cf.errors! + n });
  assert.equal(mapCloudflared(errors(7), 200_000, prev, 20_000).status, 'ok', 'a steady trickle over ten intervals');
  assert.equal(mapCloudflared(errors(50), 200_000, prev, 20_000).status, 'warn');
  assert.equal(mapCloudflared(errors(5), 20_100, prev, 20_000).status, 'warn', 'a slightly late poll');
  assert.equal(mapCloudflared(errors(6), 34_500, prev, 20_000).status, 'warn', 'a poll held up by another probe');
  assert.equal(mapCloudflared(errors(5), 3_000, prev, 20_000).status, 'warn', 'an early poll keeps the minimum');
});

test('cloudflared: connection drop/recover lines', () => {
  assert.deepEqual(cloudflaredEvents(undefined, 4), []);
  assert.deepEqual(cloudflaredEvents(4, 4), []);
  assert.equal(cloudflaredEvents(4, 0)[0].level, 'warn');
  assert.match(cloudflaredEvents(0, 4)[0].text, /recovered/);
  assert.match(cloudflaredEvents(4, 3)[0].text, /lost/);
});

test('adapter: one dead sub-source does not wipe the others; all dead throws', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    if (String(url).includes('ollama.test')) return new Response(JSON.stringify(loaded));
    if (String(url).includes('honcho.test')) return new Response('nope', { status: 500 });
    throw new Error('refused');
  }) as typeof fetch;
  try {
    const a = createServicesAdapter({
      ollamaUrl: 'http://ollama.test/',
      honchoUrl: 'http://honcho.test',
      cloudflaredMetricsUrl: '',
      intervalMs: 1,
    });
    const r = await a.poll(new AbortController().signal);
    assert.deepEqual(
      r.entities.map((e) => [e.id, e.status]),
      [
        ['services:ollama', 'ok'],
        ['services:honcho', 'down'],
      ],
    );
    const b = createServicesAdapter({
      ollamaUrl: '',
      honchoUrl: 'http://honcho.test',
      cloudflaredMetricsUrl: '',
      intervalMs: 1,
    });
    await assert.rejects(b.poll(new AbortController().signal), /honcho: HTTP 500/);
  } finally {
    globalThis.fetch = realFetch;
  }
});
