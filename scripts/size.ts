// Bundle-size budget for the web build. The reference kiosk is a slow Pentium on Wi-Fi, so these are hard limits.
// Usage: node scripts/size.ts [distDir]   (default: $LABSKY_WEB_DIST, else apps/web/dist)
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

/** The shell chunk: what index.html loads first. */
const ENTRY_JS_BUDGET = 30 * 1024;
/** Every .js and .css file in assets/, gzipped. */
const TOTAL_BUDGET = 250 * 1024;

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = resolve(process.argv[2] ?? process.env.LABSKY_WEB_DIST ?? join(root, 'apps/web/dist'));
const assets = join(dist, 'assets');
const indexHtml = join(dist, 'index.html');

if (!existsSync(indexHtml) || !existsSync(assets)) {
  console.error(`size: no build found at ${dist} (run \`npm run build\` first)`);
  process.exit(1);
}

// The entry is the module script in index.html, e.g. <script type="module" crossorigin src="/assets/index-abc.js">.
const html = readFileSync(indexHtml, 'utf8');
const entryMatch =
  /<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']([^"']+)["']/i.exec(html) ??
  /<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*\btype=["']module["']/i.exec(html);
if (!entryMatch) {
  console.error(`size: no <script type="module" src=...> in ${indexHtml}`);
  process.exit(1);
}
const entryName = entryMatch[1].split(/[?#]/)[0].split('/').pop() ?? '';

interface Row {
  name: string;
  raw: number;
  gz: number;
}

const rows: Row[] = readdirSync(assets)
  .filter((f) => f.endsWith('.js') || f.endsWith('.css'))
  .sort()
  .map((name) => {
    const buf = readFileSync(join(assets, name));
    return { name, raw: buf.length, gz: gzipSync(buf, { level: 9 }).length };
  });

const entry = rows.find((r) => r.name === entryName);
if (!entry) {
  console.error(`size: entry script ${entryName} from index.html not found in ${assets}`);
  process.exit(1);
}

const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`;
const total = rows.reduce((sum, r) => sum + r.gz, 0);
const width = Math.max(5, ...rows.map((r) => r.name.length)) + 2;

console.log(`${'file'.padEnd(width)}${'raw'.padStart(11)}${'gzip'.padStart(11)}`);
for (const r of rows) {
  const mark = r === entry ? '  (entry)' : '';
  console.log(`${r.name.padEnd(width)}${kb(r.raw).padStart(11)}${kb(r.gz).padStart(11)}${mark}`);
}
console.log(`${'total'.padEnd(width)}${kb(rows.reduce((s, r) => s + r.raw, 0)).padStart(11)}${kb(total).padStart(11)}`);
console.log('');

const failures: string[] = [];
const check = (label: string, size: number, budget: number) => {
  const ok = size <= budget;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}: ${kb(size)} gzip (budget ${kb(budget)})`);
  if (!ok) failures.push(label);
};
check(`entry ${entry.name}`, entry.gz, ENTRY_JS_BUDGET);
check('all JS+CSS', total, TOTAL_BUDGET);

if (failures.length > 0) process.exit(1);
