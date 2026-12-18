// Secrets in configured URLs (DOCKER_HOST, PROMETHEUS_URL) and in probe targets must never reach the browser: error
// text becomes SourceStatus.error, and entity ids/labels/event text are drawn on a public wall screen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dockerGet } from '../src/adapters/docker.ts';
import { instantQuery } from '../src/adapters/prometheus.ts';
import {
  type PromData,
  type PromSeries,
  mapPrometheus,
  newTransitionState,
  transitions,
} from '../src/adapters/prometheus-map.ts';
import { fetchReason, redactUrl } from '../src/adapters/util.ts';

const SECRET = /secret|tok123|user:/;
const signal = () => new AbortController().signal;
// Port 9 is on fetch's blocked list, so these fail at once without touching the network.
const CREDS = 'http://user:secret@192.0.2.10:9/';
const PLAIN = 'http://192.0.2.10:9/';

test('redactUrl: drops userinfo, query and fragment; leaves clean input byte for byte', () => {
  assert.equal(redactUrl('https://user:secret@example.test/health?token=tok123#x'), 'https://example.test/health');
  assert.equal(redactUrl('http://user@example.test:8080/'), 'http://example.test:8080/');
  assert.equal(redactUrl('https://example.test/health'), 'https://example.test/health');
  assert.equal(redactUrl('HTTP://Example.test'), 'HTTP://Example.test', 'clean: not normalised');
  assert.equal(redactUrl('192.0.2.1:9100'), '192.0.2.1:9100');
  assert.equal(redactUrl('http://user:secret@example.test:99999/x?k=tok123'), 'http://example.test:99999/x');
  const err = new TypeError(
    'Request cannot be constructed from a URL that includes credentials: http://user:secret@example.test/x?token=tok123',
  );
  assert.equal(fetchReason(err), 'Request cannot be constructed from a URL that includes credentials');
  assert.equal(
    fetchReason(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } })),
    'ECONNREFUSED',
  );
});

test('docker tcp: a failed request names neither the credentials nor the host', async () => {
  for (const url of [CREDS, PLAIN]) {
    await assert.rejects(dockerGet({ url, socket: '' }, '/info', signal()), (e: Error) => {
      assert.doesNotMatch(e.message, SECRET);
      assert.doesNotMatch(e.message, /192\.0\.2\.10/);
      assert.match(e.message, /^docker: \S/, 'still says why');
      return true;
    });
  }
});

test('prometheus: a failed query names neither the credentials nor the host', async () => {
  for (const url of [CREDS, PLAIN]) {
    await assert.rejects(instantQuery(new URL(url), 'up', signal()), (e: Error) => {
      assert.doesNotMatch(e.message, SECRET);
      assert.doesNotMatch(e.message, /192\.0\.2\.10/);
      assert.match(e.message, /^prometheus: \S/);
      return true;
    });
  }
});

const probe = (lsky_m: string, instance: string, v: number, name?: string): PromSeries => ({
  metric: { lsky_m, job: 'http', instance, ...(name ? { name } : {}) },
  value: [0, String(v)],
});

test('blackbox: an unnamed probe with secrets in its URL leaks them nowhere', () => {
  const a = 'https://user:secret@example.test/health?token=tok123';
  const b = 'https://user:secret@example.test/health?token=other'; // same redacted URL: must stay a distinct entity
  const data = (up: number): PromData => ({
    probes: [
      probe('up', a, up),
      probe('latency', a, 0.05),
      probe('up', b, 1),
      probe('up', 'https://example.test/ok', 1),
    ],
  });
  const state = newTransitionState();
  const first = mapPrometheus(data(1)).entities;
  transitions(state, first);
  const second = mapPrometheus(data(0)).entities;
  const events = transitions(state, second);
  const probes = second.filter((e) => e.kind === 'probe');
  assert.equal(probes.length, 3);
  assert.equal(new Set(probes.map((p) => p.id)).size, 3, 'ids stay unique');
  for (const p of probes) {
    assert.doesNotMatch(`${p.id} ${p.label} ${p.detail ?? ''} ${p.parent ?? ''}`, SECRET);
    assert.doesNotMatch(`${p.id} ${p.label}`, /token=/);
  }
  assert.ok(
    probes.some((p) => p.label === 'https://example.test/health'),
    'label keeps scheme, host and path',
  );
  assert.ok(
    probes.some((p) => p.id === 'prom:probe:http/https://example.test/ok'),
    'clean targets keep their id',
  );
  assert.deepEqual(
    mapPrometheus(data(0)).entities.map((e) => e.id),
    second.map((e) => e.id),
    'ids are stable across polls',
  );
  assert.ok(events.length > 0, 'the failing probe still emits');
  for (const e of events) assert.doesNotMatch(`${e.text} ${e.target ?? ''}`, SECRET);
});

test('redactUrl: schemeless blackbox targets lose userinfo and query; clean host:port stays byte for byte', () => {
  assert.equal(redactUrl('user:secret@example.test/health?token=tok123'), 'example.test/health');
  assert.equal(redactUrl('example.test:443?token=tok'), 'example.test:443');
  assert.equal(redactUrl('example.test:443#tok'), 'example.test:443');
  assert.equal(redactUrl('example.test:443'), 'example.test:443');
  assert.equal(redactUrl('[2001:db8::1]:9100'), '[2001:db8::1]:9100');
  assert.equal(redactUrl('example.test/a@b'), 'example.test/a@b', 'an @ in the path is not userinfo');
  assert.equal(redactUrl('user:pa/ss@example.test/p?t=1'), 'example.test/p', 'a / in the password goes too');
  assert.equal(redactUrl('user:pa#ss@example.test'), 'example.test', 'a # in the password goes too');
  assert.equal(redactUrl('user@example.test:9100'), 'example.test:9100');
});

test('redactUrl: unparseable URLs with a raw / or # in the password leak nothing', () => {
  assert.equal(redactUrl('http://user:pa/ss@h.test/'), 'http://h.test/');
  assert.equal(redactUrl('http://user:pa#ss@h.test/'), 'http://h.test/');
  assert.equal(redactUrl('http://user:pa#ss@h.test/x?token=tok123'), 'http://h.test/x');
});

test('fetchReason: a quoted URL leaves no stray quote', () => {
  assert.equal(fetchReason(new Error('Invalid URL "http://user:secret@h.test/"')), 'Invalid URL');
});

test('prometheus: DNS ids and host fallbacks never carry the raw instance secrets', () => {
  const inst = 'user:secret@dns.test:53?token=tok123';
  const other = 'user:secret@dns.test:53?token=other';
  const data: PromData = {
    dns: [
      { metric: { lsky_m: 'pihole.queries', job: 'dns', instance: inst }, value: [0, '5'] },
      { metric: { lsky_m: 'pihole.queries', job: 'dns', instance: other }, value: [0, '6'] },
      { metric: { lsky_m: 'technitium.queries', job: 'dns', instance: 'dns.test:5380' }, value: [0, '1'] },
    ],
    nodeInfo: [{ metric: { lsky_m: 'info', job: 'node', instance: 'user:secret@box?token=tok123' }, value: [0, '1'] }],
  };
  const ents = mapPrometheus(data).entities;
  const dns = ents.filter((e) => e.id.startsWith('prom:dns:'));
  assert.ok(dns.length >= 3, `dns entities: ${dns.map((e) => e.id)}`);
  assert.equal(new Set(dns.map((e) => e.id)).size, dns.length, 'ids stay unique');
  assert.ok(
    dns.some((e) => e.id === 'prom:dns:technitium/dns.test:5380'),
    'clean instance keeps its id',
  );
  assert.ok(
    ents.some((e) => e.id === 'prom:host:box'),
    'host falls back to the redacted instance',
  );
  for (const e of ents) assert.doesNotMatch(`${e.id} ${e.label} ${e.detail ?? ''} ${e.parent ?? ''}`, SECRET);
});
