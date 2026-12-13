/// <reference types="node" />
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { defineConfig, type Plugin } from 'vite';

// Writes .br/.gz siblings next to text assets so the server can serve them precompressed
// (no runtime compression on a weak kiosk host, no extra dependency).
function precompress(): Plugin {
  let outDir = 'dist';
  const exts = /\.(js|mjs|css|html|svg|json)$/;
  async function walk(dir: string): Promise<string[]> {
    const out: string[] = [];
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) out.push(...(await walk(p)));
      else if (exts.test(e.name)) out.push(p);
    }
    return out;
  }
  return {
    name: 'labsky-precompress',
    apply: 'build',
    configResolved(c) {
      outDir = join(c.root, c.build.outDir);
    },
    async closeBundle() {
      for (const file of await walk(outDir)) {
        if ((await stat(file)).size <= 1024) continue;
        const buf = await readFile(file);
        await writeFile(file + '.gz', gzipSync(buf, { level: 9 }));
        await writeFile(
          file + '.br',
          brotliCompressSync(buf, {
            params: {
              [constants.BROTLI_PARAM_QUALITY]: 11,
              [constants.BROTLI_PARAM_SIZE_HINT]: buf.length,
            },
          }),
        );
      }
    },
  };
}

export default defineConfig({
  plugins: [precompress()],
  build: {
    target: 'es2022',
    assetsDir: 'assets',
    // The scene chunk is three.js itself (~150 KB gzip); it loads lazily after the shell paints.
    chunkSizeWarningLimit: 800,
    // Keep index.html (with the snapshot placeholder) readable and the shell small.
    modulePreload: { polyfill: false },
    rolldownOptions: {
      output: {
        // three.js and the scene code travel together in one lazily loaded chunk, so the shell
        // chunk stays tiny and paints the HUD before any WebGL code is downloaded.
        codeSplitting: {
          groups: [{ name: 'scene', test: /node_modules[\\/]three[\\/]|src[\\/]scene[\\/]/ }],
        },
      },
    },
  },
  server: {
    proxy: { '/api': { target: 'http://localhost:8080', changeOrigin: true } },
  },
});
