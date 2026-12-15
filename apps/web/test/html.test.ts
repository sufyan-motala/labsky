/// <reference types="node" />
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { esc, html, raw } from '../src/html.ts';

test('html`` escapes interpolations, not the template literal text', () => {
  assert.equal(html`<b class="x">${'a & b'}</b>`.s, '<b class="x">a &amp; b</b>');
});

test('hostile label with an img onerror tag is neutralised', () => {
  const evil = '<img src=x onerror=alert(1)>';
  const out = html`<b>${evil}</b>`.s;
  assert.equal(out, '<b>&lt;img src=x onerror=alert(1)&gt;</b>');
  assert.ok(!out.includes('<img'));
});

test('double quotes cannot break out of an attribute', () => {
  const out = html`<span title="${'x" onmouseover="alert(1)'}">t</span>`.s;
  assert.equal(out, '<span title="x&quot; onmouseover=&quot;alert(1)">t</span>');
  assert.equal(out.match(/"/g)!.length, 2);
});

test('raw() and nested html`` pass through; arrays join; null/false vanish; numbers print', () => {
  const inner = html`<i>${'<'}</i>`;
  assert.equal(
    html`${raw('<u>')}${inner}${[1, 'a<', inner]}${null}${false}${undefined}`.s,
    '<u><i>&lt;</i>1a&lt;<i>&lt;</i>',
  );
});

test('esc matches the old hud escaper (& < > ")', () => {
  assert.equal(esc(`&<>"'`), `&amp;&lt;&gt;&quot;'`);
});
