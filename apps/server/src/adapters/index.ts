import type { Config } from '../config.ts';
import type { Adapter } from './types.ts';
import { demoAdapter } from './demo.ts';
import { dockerAdapter } from './docker.ts';

/** Every enabled data source. To add one: write adapters/<name>.ts returning an Adapter, then add a line here. */
export function buildAdapters(config: Config): Adapter[] {
  const list: Adapter[] = [];
  if (config.demo) list.push(demoAdapter());
  if (config.docker.enabled) list.push(dockerAdapter(config.docker));
  return list;
}
