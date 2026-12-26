// ?scene=0 / no WebGL: the host tiles share the page with the terminal box, which holds the vitals strip. The tiles
// used to be centred on the whole page and ran under it. Layout needs a browser, so this pins the rules that keep the
// two areas apart: beside the terminal in landscape, above it in portrait, and a lab with many hosts scrolls inside.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8');
const at = css.indexOf('@media (max-aspect-ratio:1/1){');
const landscape = css.slice(0, at);
const portrait = css.slice(at);

/** Declarations of the first `sel{...}` rule in `src`. */
function rule(src: string, sel: string): Map<string, string> {
  const m = new RegExp(`^\\s*${sel}\\{([^}]*)\\}`, 'm').exec(src);
  assert.ok(m, `no ${sel} rule`);
  return new Map(
    m[1]
      .split(';')
      .filter(Boolean)
      .map((d) => [d.slice(0, d.indexOf(':')).trim(), d.slice(d.indexOf(':') + 1).trim()]),
  );
}

test('landscape: the tiles start right of the terminal box', () => {
  const term = rule(landscape, '#term');
  assert.equal(term.get('left'), 'var(--pad)');
  assert.equal(term.get('width'), 'var(--term-w)');
  assert.equal(rule(landscape, '#flat').get('left'), 'calc(var(--pad) + var(--term-w) + 1em)');
});

test('portrait: the tiles end where the terminal begins', () => {
  const top = /^(\d+)%$/.exec(rule(portrait, '#term').get('top') ?? '');
  assert.ok(top);
  const flat = rule(portrait, '#flat');
  assert.equal(flat.get('bottom'), `${100 - Number(top[1])}%`);
  assert.equal(flat.get('left'), 'var(--pad)');
});

test('more tiles than fit scroll in their own area instead of spilling over the terminal', () => {
  const flat = rule(landscape, '#flat');
  assert.equal(flat.get('overflow'), 'auto');
  assert.equal(flat.get('align-content'), 'safe center'); // plain center would cut off the first row
});
