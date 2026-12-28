// Preload (`node --import`) that runs the real main.ts on a clock the parent test moves by hand over IPC, so an
// end-to-end test can assert exact poll times instead of racing a loaded machine. setTimeout, setInterval and Date stand
// still between messages; HTTP, sockets and signals stay real.
import { subscribe } from 'node:diagnostics_channel';
import type { ServerResponse } from 'node:http';
import { mock } from 'node:test';

export interface Advance {
  /** How far to move the clock, once `viewers` streams are open. 0 only waits. */
  ms: number;
  /** Open /api/stream responses to wait for first: hanging up reaches the server at some real time of its own. */
  viewers: number;
}
export interface Advanced {
  /** The clock (epoch ms) after the move. */
  now: number;
}

if (process.send) {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });

  let viewers = 0;
  subscribe('http.server.request.start', (m) => {
    const { request, response } = m as { request: { url?: string }; response: ServerResponse };
    if (request.url !== '/api/stream') return;
    viewers++;
    response.once('close', () => viewers--);
  });

  // An answer counts as in flight until its body is in, so "nothing in flight" means the source has seen every request.
  let inFlight = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (...args: Parameters<typeof fetch>) => {
    inFlight++;
    try {
      const res = await realFetch(...args);
      return new Response(await res.arrayBuffer(), res);
    } finally {
      inFlight--;
    }
  };

  const turn = () => new Promise<void>((r) => setImmediate(r));
  process.on('message', async (m: Advance) => {
    while (viewers !== m.viewers) await turn();
    await turn(); // the server's own handling of that stream opening or closing
    if (m.ms) mock.timers.tick(m.ms);
    do await turn();
    while (inFlight);
    process.send!({ now: Date.now() } satisfies Advanced);
  });
}
