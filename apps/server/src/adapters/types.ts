import type { Edge, Entity } from '@labsky/model';
import type { NewEvent } from '../store.ts';

export interface PollResult {
  entities: Entity[];
  edges?: Edge[];
}

/**
 * A data source. `poll` returns the full current picture for this source (not a diff); the store works out what
 * changed. Throwing is fine: the poller records the error and keeps the last good picture on screen.
 * `start`/`stop` are for push-style feeds (event streams); call `emit` for anything worth a terminal line.
 */
export interface Adapter {
  id: string;
  label: string;
  intervalMs: number;
  poll(signal: AbortSignal): Promise<PollResult>;
  start?(emit: (e: NewEvent) => void): void;
  stop?(): void;
}
