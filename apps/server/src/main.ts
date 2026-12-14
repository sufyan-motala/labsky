import { serve } from '@hono/node-server';
import { buildAdapters } from './adapters/index.ts';
import { config } from './config.ts';
import { createApp } from './http.ts';
import { Poller } from './poller.ts';
import { Store } from './store.ts';

const adapters = buildAdapters(config);
const store = new Store(config.site, adapters.map((a) => a.id), config.tz, config.display); // registration order decides merged primaries
const poller = new Poller(adapters, store, config.idleFactor);
poller.start();
const flusher = setInterval(() => store.flush(), config.flushMs);

const app = createApp({ store, poller, config });
const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  const names = adapters.map((a) => a.id).join(', ') || 'none';
  console.log(`labsky listening on http://${info.address}:${info.port} · site "${config.site}" · adapters: ${names}`);
  if (!adapters.length) {
    console.log('labsky: no data sources enabled. Set DEMO=1 for a demo lab, or mount /var/run/docker.sock (or set DOCKER_HOST).');
  }
});
server.on('error', (err: NodeJS.ErrnoException) => {
  console.error(`labsky: cannot listen on ${config.host}:${config.port}: ${err.code ?? err.message}`);
  process.exit(1);
});

let stopping = false;
function shutdown(signal: string): void {
  if (stopping) return;
  stopping = true;
  console.log(`labsky: ${signal}, shutting down`);
  setTimeout(() => process.exit(0), 5000).unref(); // open SSE streams must not hold the container hostage
  poller.stop();
  clearInterval(flusher);
  server.close(() => process.exit(0));
  // SSE connections never end on their own; drop them so close() can finish.
  if ('closeAllConnections' in server) server.closeAllConnections();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
