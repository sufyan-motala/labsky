import { serve } from '@hono/node-server';
import { AgentRegistry, parseAgents } from './adapters/agents.ts';
import { buildAdapters } from './adapters/index.ts';
import { config } from './config.ts';
import { createApp } from './http.ts';
import { Poller } from './poller.ts';
import { Showtime, SOURCE_ID as SHOWTIME_ID } from './showtime.ts';
import { History } from './history.ts';
import { Store } from './store.ts';

const agents = new AgentRegistry(parseAgents(config.agents));
const adapters = buildAdapters(config, agents);
// Registration order decides merged primaries. Showtime goes first so its (temporary, synthetic) numbers win over real
// ones on the same body; while it is off it reports nothing.
const store = new Store(config.site, [SHOWTIME_ID, ...adapters.map((a) => a.id)], config.tz, config.display);
const poller = new Poller(adapters, store, config.idleFactor);
const showtime = config.eventToken
  ? new Showtime({ store, agents, wakeAgents: () => poller.wakeOne('agents') })
  : undefined;
poller.start();
const history = new History({
  hours: config.history.hours,
  maxBytes: config.history.maxBytes,
  sampleMs: config.history.sampleMs,
});
let historyTimers: ReturnType<typeof setInterval>[] = [];
if (history.enabled) {
  if (config.history.dir && history.load(config.history.dir))
    console.log('labsky: history restored from ' + config.history.dir);
  store.subscribe((f) => history.noteEvents(f.delta.events));
  history.record(store.snapshot());
  historyTimers = [setInterval(() => history.record(store.snapshot()), config.history.sampleMs)];
  if (config.history.dir) {
    const dir = config.history.dir;
    const save = () => {
      try {
        history.save(dir);
      } catch (err) {
        console.warn(`labsky: history save failed: ${(err as Error).message}`);
      }
    };
    historyTimers.push(setInterval(save, 600_000));
    process.on('exit', save);
  }
  for (const t of historyTimers) t.unref();
}
const flusher = setInterval(() => store.flush(), config.flushMs);

const app = createApp({ store, poller, config, agents: config.eventToken ? agents : undefined, showtime, history });
const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  const names = adapters.map((a) => a.id).join(', ') || 'none';
  console.log(`labsky listening on http://${info.address}:${info.port} · site "${config.site}" · adapters: ${names}`);
  if (!adapters.length) {
    console.log(
      'labsky: no data sources enabled. Set DEMO=1 for a demo lab, or mount /var/run/docker.sock (or set DOCKER_HOST).',
    );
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
  showtime?.stop();
  poller.stop();
  clearInterval(flusher);
  server.close(() => process.exit(0));
  // SSE connections never end on their own; drop them so close() can finish.
  if ('closeAllConnections' in server) server.closeAllConnections();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
