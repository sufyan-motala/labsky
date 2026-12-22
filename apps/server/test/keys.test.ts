// Merge keys: two adapters naming the same machine differently must still produce the same key, or nothing stitches.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hostKey, shortHost } from '../src/adapters/keys.ts';

test('hostKey: lower-cased short name, domain stripped', () => {
  assert.equal(hostKey('Big-Box.local'), 'host:big-box');
  assert.equal(hostKey('big-box'), 'host:big-box');
  assert.equal(hostKey('BIG-BOX.lan.example.com'), 'host:big-box');
  assert.equal(hostKey('  Big-Box.local \n'), 'host:big-box'); // trimmed before anything else
});

test('the same machine from different sources gets one key', () => {
  const docker = hostKey('NAS'); // Docker /info Name
  const node = hostKey('nas.home.arpa'); // node_exporter nodename
  const komodo = hostKey(' nas ');
  assert.equal(docker, node);
  assert.equal(node, komodo);
  assert.notEqual(hostKey('nas'), hostKey('nas2'));
});

test('shortHost: a dotted-quad address is kept whole (it has no domain to strip)', () => {
  // documentation range (RFC 5737), not a real lab address
  assert.equal(shortHost('192.0.2.10'), '192.0.2.10');
  assert.equal(shortHost(' 198.51.100.7 '), '198.51.100.7');
  assert.equal(hostKey('203.0.113.255'), 'host:203.0.113.255');
});

test('shortHost: the address pattern is anchored and exact (mutation guards)', () => {
  assert.equal(shortHost('192.0.2.10.example'), '192'); // not an address: trailing label
  assert.equal(shortHost('x192.0.2.10'), 'x192'); // not an address: leading text
  assert.equal(shortHost('192.0.2'), '192'); // three octets is a name
  assert.equal(shortHost('1.2.3.4.5'), '1'); // five octets is a name
  assert.equal(shortHost('1234.0.2.1'), '1234'); // octets are at most 3 digits
  assert.equal(shortHost('host-1.example'), 'host-1');
});

test('shortHost: an IPv6 literal with an embedded IPv4 part is kept whole', () => {
  // documentation ranges (RFC 5737 / RFC 3849)
  assert.equal(shortHost('::ffff:192.0.2.10'), '::ffff:192.0.2.10');
  assert.equal(shortHost(' ::FFFF:192.0.2.10 '), '::ffff:192.0.2.10');
  assert.equal(shortHost('2001:db8::198.51.100.7'), '2001:db8::198.51.100.7');
  // two different machines must not collapse into one key
  assert.notEqual(hostKey('::ffff:192.0.2.10'), hostKey('::ffff:192.0.2.11'));
  assert.equal(hostKey('2001:db8::1'), 'host:2001:db8::1');
});

test('shortHost: a host:port (one colon) is a name, not an IPv6 literal', () => {
  // Prometheus instance fallback when there is no nodename/host label
  assert.equal(shortHost('nas.lan:9100'), 'nas');
  assert.equal(hostKey('nas.lan:9100'), hostKey('NAS')); // still merges with Docker/Komodo
});

test('shortHost: names without a dot, empty and odd input', () => {
  assert.equal(shortHost('Pi'), 'pi');
  assert.equal(shortHost(''), '');
  assert.equal(shortHost('   '), '');
  assert.equal(shortHost('box.'), 'box');
  assert.equal(shortHost('::1'), '::1'); // IPv6 has no dots: kept as is
});
