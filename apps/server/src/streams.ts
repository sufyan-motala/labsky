// Who holds the limited SSE slots. Reads need no login, so a plain global cap lets one device take every slot and lock
// the kiosk out. Nobody is limited while there is room (a reverse proxy or NAT makes many viewers look like one client);
// once full, a client holding less than the biggest holder takes over one of that holder's slots.

export interface StreamSlot {
  readonly client: string;
  /** Ends the stream. Set by the owner once it is running; must be safe to call more than once. */
  close: () => void;
}

export class StreamSlots {
  private slots = new Set<StreamSlot>(); // oldest first
  private max: number;

  constructor(max: number) {
    this.max = max;
  }

  get size(): number {
    return this.slots.size;
  }

  /** A slot for `client`, or null when full and nobody holds clearly more than this client does. */
  open(client: string): StreamSlot | null {
    if (this.slots.size >= this.max) {
      const victim = this.victimFor(client);
      if (!victim) return null;
      this.slots.delete(victim);
      victim.close();
    }
    const slot: StreamSlot = { client, close: () => {} };
    this.slots.add(slot);
    return slot;
  }

  /** Safe to call twice, or after an eviction. */
  release(slot: StreamSlot): void {
    this.slots.delete(slot);
  }

  /** The newest stream of the biggest holder: its oldest ones are the likeliest to be real viewers. */
  private victimFor(client: string): StreamSlot | null {
    const held = new Map<string, number>();
    for (const s of this.slots) held.set(s.client, (held.get(s.client) ?? 0) + 1);
    let top = '';
    for (const [k, n] of held) if (n > (held.get(top) ?? 0)) top = k;
    // Require a gap of two: at one, the two would just swap places and evict each other on every reconnect.
    if ((held.get(top) ?? 0) < (held.get(client) ?? 0) + 2) return null;
    let victim: StreamSlot | null = null;
    for (const s of this.slots) if (s.client === top) victim = s;
    return victim;
  }
}
