import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Edge, Entity } from '@labsky/model';
import { q3, quantiseEdge, quantiseEntity, quantiseMetric } from '../src/quantise.ts';

test('q3: three significant digits; zero, NaN and Infinity pass through', () => {
  assert.equal(q3(1234.5678), 1230);
  assert.equal(q3(0.123456), 0.123);
  assert.equal(q3(0), 0);
  assert.ok(Number.isNaN(q3(NaN)));
  assert.equal(q3(Infinity), Infinity);
  assert.equal(q3(-4567), -4570);
});

test('quantiseMetric: fractions snap to 0.5%', () => {
  assert.equal(quantiseMetric('cpu', 0.5012), 0.5);
  assert.equal(quantiseMetric('cpu', 0.5026), 0.505);
  assert.equal(quantiseMetric('mem', 0.9999), 1);
  assert.equal(quantiseMetric('gpu', 0), 0);
  for (const k of ['cpu', 'mem', 'gpu', 'gpuMem', 'disk', 'blocked']) assert.equal(quantiseMetric(k, 0.3333), 0.335, k);
});

test('quantiseMetric: rates and sizes keep 3 significant digits', () => {
  for (const k of [
    'rx',
    'tx',
    'dl',
    'qps',
    'load',
    'power',
    'latency',
    'memBytes',
    'memTotal',
    'used',
    'size',
    'temp',
  ]) {
    assert.equal(quantiseMetric(k, 123456), 123000, k);
  }
  assert.equal(quantiseMetric('rx', 1_234_567_890), 1_230_000_000);
});

test('quantiseMetric: uptime floors to the minute; unknown keys are untouched', () => {
  assert.equal(quantiseMetric('uptime', 3599), 3540);
  assert.equal(quantiseMetric('uptime', 60), 60);
  assert.equal(quantiseMetric('uptime', 59), 0);
  assert.equal(quantiseMetric('ncpu', 4.123456), 4.123456);
  assert.equal(quantiseMetric('whatever', 0.123456), 0.123456);
});

test('quantiseEntity: rounds metrics without mutating the input; no metrics -> same object', () => {
  const e: Entity = {
    id: 'h',
    kind: 'host',
    label: 'h',
    status: 'ok',
    source: 's',
    metrics: { cpu: 0.5012, rx: 98765, ncpu: 8 },
  };
  const q = quantiseEntity(e);
  assert.deepEqual(q.metrics, { cpu: 0.5, rx: 98800, ncpu: 8 });
  assert.equal(e.metrics!.cpu, 0.5012, 'input intact');
  const bare: Entity = { id: 'b', kind: 'host', label: 'b', status: 'ok', source: 's' };
  assert.equal(quantiseEntity(bare), bare);
});

test('quantiseEntity: a change below what the HUD shows quantises to the same value', () => {
  const a = quantiseEntity({
    id: 'h',
    kind: 'host',
    label: 'h',
    status: 'ok',
    source: 's',
    metrics: { cpu: 0.501, uptime: 3601 },
  });
  const b = quantiseEntity({
    id: 'h',
    kind: 'host',
    label: 'h',
    status: 'ok',
    source: 's',
    metrics: { cpu: 0.502, uptime: 3650 },
  });
  assert.deepEqual(a, b);
});

test('quantiseEdge: rate to 3 digits; edges without a rate are returned as is', () => {
  const e: Edge = { id: 'e', from: 'a', to: 'b', kind: 'flow', rate: 12345.678 };
  assert.equal(quantiseEdge(e).rate, 12300);
  const plain: Edge = { id: 'p', from: 'a', to: 'b', kind: 'flow' };
  assert.equal(quantiseEdge(plain), plain);
  assert.equal(quantiseEdge({ ...e, rate: 0 }).rate, 0);
});
