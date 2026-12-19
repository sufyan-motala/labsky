// End-to-end smoke test of the BUILT app: boots the real server (DEMO=1) against apps/web/dist and pokes it over HTTP.
// Guards the "page loads but a chunk 404s / returns index.html" class of bug that unit tests cannot see.
// Usage: npm run build && node scripts/smoke.ts   (LABSKY_WEB_DIST overrides the dist dir)
import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = resolve(process.env.LABSKY_WEB_DIST ?? join(root, 'apps/web/dist'));
if (!existsSync(join(dist, 'index.html'))) {
  console.error(`smoke: no build at ${dist} (run \`npm run build\` first)`);
  process.exit(1);
}

const failures: string[] = [];
const ok = (msg: string) => console.log(`  ok   ${msg}`);
const fail = (msg: string) => {
  failures.push(msg);
  console.error(`  FAIL ${msg}`);
};
const check = (cond: boolean, pass: string, bad: string) => (cond ? ok(pass) : fail(bad));

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once('error', rej);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => res(port));
    });
  });
}

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, [join(root, 'apps/server/src/main.ts')], {
  env: {
    ...process.env,
    DEMO: '1',
    PORT: String(port),
    LISTEN_HOST: '127.0.0.1',
    LABSKY_WEB_DIST: dist,
    LABSKY_DOCKER: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
child.stdout.on('data', (d) => {
  log += d;
});
child.stderr.on('data', (d) => {
  log += d;
});
let exited = false;
child.once('exit', () => {
  exited = true;
});

function stop(): void {
  // By PID: the server is a direct child, no shell in between.
  if (!exited) child.kill('SIGKILL');
}

async function waitReady(): Promise<boolean> {
  for (let i = 0; i < 100 && !exited; i++) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) return true;
    } catch {
      /* not listening yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

/** Asset URLs (js, css, ...) referenced from a document or script text. */
function assetUrls(text: string): string[] {
  return [
    ...new Set(
      [...text.matchAll(/\/assets\/[A-Za-z0-9_.-]+\.(?:js|css|woff2?|svg|png|webp|json|wasm)/g)].map((m) => m[0]),
    ),
  ];
}

async function checkAsset(url: string): Promise<string> {
  const r = await fetch(base + url);
  const ct = r.headers.get('content-type') ?? '';
  check(r.status === 200, `${url} 200`, `${url} -> ${r.status}`);
  check(
    !/text\/html/i.test(ct) && ct !== '',
    `${url} content-type ${ct}`,
    `${url} content-type is "${ct}" (html fallback or missing)`,
  );
  return r.status === 200 ? await r.text() : '';
}

async function run(): Promise<void> {
  console.log(`smoke: server on ${base}, dist ${dist}`);
  if (!(await waitReady())) {
    fail(`server did not become ready${exited ? ' (exited early)' : ''}`);
    return;
  }

  const idx = await fetch(`${base}/`);
  const html = await idx.text();
  check(
    idx.status === 200 && /text\/html/i.test(idx.headers.get('content-type') ?? ''),
    'GET / 200 html',
    `GET / -> ${idx.status} ${idx.headers.get('content-type')}`,
  );
  check(
    !html.includes('<!--labsky:snapshot-->') && html.includes('window.__LABSKY__'),
    'snapshot inlined into index',
    'snapshot placeholder not replaced in /',
  );

  // Installable as a phone app: the manifest parses and every icon it names is served as an image.
  const man = await fetch(`${base}/manifest.webmanifest`);
  const icons: { src?: string }[] = man.ok ? (((await man.json()) as { icons?: { src?: string }[] }).icons ?? []) : [];
  check(icons.length > 0 && html.includes('rel="manifest"'), 'manifest served and linked', `manifest ${man.status}`);
  for (const src of new Set(icons.map((i) => i.src ?? ''))) {
    const r = await fetch(`${base}${src}`);
    check(
      r.ok && (r.headers.get('content-type') ?? '').startsWith('image/'),
      `icon ${src}`,
      `icon ${src} -> ${r.status}`,
    );
  }

  // Entry assets from the HTML, then the chunk names the entry JS mentions (lazy imports are plain relative strings).
  const queue = assetUrls(html);
  check(
    queue.some((u) => u.endsWith('.js')),
    'index references a script',
    'index.html references no /assets/*.js',
  );
  const seen = new Set<string>();
  while (queue.length) {
    const url = queue.shift() as string;
    if (seen.has(url)) continue;
    seen.add(url);
    const body = await checkAsset(url);
    if (url.endsWith('.js')) {
      // Dynamic imports are emitted as "./name-hash.js" or "/assets/name-hash.js" inside assets/.
      for (const m of body.matchAll(/["'`](?:\.\/|\/assets\/)([A-Za-z0-9_-]+\.(?:js|css))["'`]/g))
        queue.push(`/assets/${m[1]}`);
    }
    if (url.endsWith('.css')) for (const u of assetUrls(body)) queue.push(u);
  }
  // Cross-check against the files on disk: any built chunk that does not serve is a failure too.
  const disk = existsSync(join(dist, 'assets'))
    ? readdirSync(join(dist, 'assets')).filter((f) => /\.(js|css)$/.test(f))
    : [];
  for (const f of disk) if (!seen.has(`/assets/${f}`)) await checkAsset(`/assets/${f}`);
  console.log(`  checked ${seen.size} referenced + ${disk.length} on-disk js/css assets`);

  const hz = await fetch(`${base}/healthz`);
  check(hz.status === 200 && (await hz.text()).trim() === 'ok', '/healthz ok', '/healthz not ok');

  const snap = (await (await fetch(`${base}/api/snapshot`)).json()) as { entities?: unknown[]; sources?: unknown[] };
  check(
    (snap.entities?.length ?? 0) > 0,
    `/api/snapshot entities=${snap.entities?.length}`,
    '/api/snapshot has no entities',
  );
  check(
    (snap.sources?.length ?? 0) > 0,
    `/api/snapshot sources=${snap.sources?.length}`,
    '/api/snapshot has no sources',
  );

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 5000);
  try {
    const r = await fetch(`${base}/api/stream`, { signal: ac.signal });
    const reader = (r.body as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    let buf = '';
    let got = false;
    while (!got) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      got = /^event: snapshot$/m.test(buf);
    }
    check(got, '/api/stream emitted a snapshot event', '/api/stream closed without a snapshot event');
  } catch {
    fail('/api/stream: no snapshot event within 5 s');
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
}

try {
  await run();
} catch (err) {
  fail(`unexpected error: ${(err as Error).stack ?? err}`);
} finally {
  stop();
}
if (failures.length) {
  console.error(`smoke: ${failures.length} failure(s)\n--- server log ---\n${log}`);
  process.exit(1);
}
console.log('smoke: all good');
process.exit(0);
