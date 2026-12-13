import type { Config } from '../config.ts';
import type { Adapter } from './types.ts';
import { agentsAdapter } from './agents.ts';
import { demoAdapter } from './demo.ts';
import { dockerAdapter } from './docker.ts';
import { createPrometheusAdapter } from './prometheus.ts';
import { sabnzbdAdapter } from './sabnzbd.ts';
import { scrutinyAdapter } from './scrutiny.ts';
import { tautulliAdapter } from './tautulli.ts';

/**
 * Every enabled data source. To add one: write adapters/<name>.ts returning an Adapter, then add a line here.
 * The order matters: it is the stitcher's registration order (earlier non-weak sources own merged bodies).
 */
export function buildAdapters(config: Config): Adapter[] {
  const list: Adapter[] = [];
  if (config.demo) list.push(demoAdapter());
  if (config.docker.enabled) list.push(dockerAdapter(config.docker));
  if (config.prometheus.url) list.push(createPrometheusAdapter(config.prometheus));
  if (config.scrutiny.url) list.push(scrutinyAdapter(config.scrutiny));
  if (config.tautulli.url && config.tautulli.apiKey) list.push(tautulliAdapter(config.tautulli));
  if (config.sabnzbd.url && config.sabnzbd.apiKey) list.push(sabnzbdAdapter(config.sabnzbd));
  if (config.agents.trim()) list.push(agentsAdapter(config.agents));
  return list;
}
