// Label collision pass: pure and allocation-free, no three.js, so the HUD (entry chunk) can use it and node can test it.
// Re-exported from labels.ts.
export const MAX_LABELS = 16;
export const MAX_RECTS = 48;
/** Frames a placed label may stay blocked (no free slot at all) before it is hidden: a label passing by does not blink. */
export const HIDE_AFTER = 6;
/** Frames a hidden label needs a free slot (with the wider pad) before it returns. */
export const SHOW_AFTER = 12;
/** Slots tried in order (the current pick first): (dx in label widths, dy in label heights) from the anchor; below, further below, above, right, left, far below. */
export const CAND = new Float32Array([0, 0, 0, 1.15, 0, -1.15, 0.62, 0.5, -0.62, 0.5, 0, 2.3]);
export const NCAND = CAND.length / 2;

/** Per-frame smoothing of a label's displayed offset towards the placer's slot; a changed slot is taken at once. */
export function followOffset(cur: number, target: number, snap: boolean): number {
  return snap ? target : cur + (target - cur) * 0.18;
}

/** Width of a label before it is measured: chars * glyph advance (monospace font size + letter spacing) + padding. */
export function estimateTagWidth(chars: number, fontPx: number, letterEm = 0.26): number {
  return chars * fontPx * (0.6 + letterEm) + fontPx * 1.44;
}

/**
 * Greedy label placement. Labels are visited in priority order (lower number first, ties keep insertion order); each
 * takes the first free slot of CAND (its current pick first) that clears every obstacle and every label placed before
 * it, else it is hidden. Everything lives in typed arrays sized once: `step()` allocates nothing and creates no closure.
 * Hysteresis: a placed label keeps its slot and tolerates HIDE_AFTER blocked frames; a hidden one needs SHOW_AFTER
 * consecutive free frames and a wider clearance (10 px vs 4 px) to return.
 */
export class LabelPlacer {
  count = 0;
  // inputs, per label
  readonly x = new Float32Array(MAX_LABELS); // anchor: label centred on x, top edge at y (CSS px)
  readonly y = new Float32Array(MAX_LABELS);
  readonly gap = new Float32Array(MAX_LABELS); // body radius below the anchor: an "above" slot jumps over it
  readonly w = new Float32Array(MAX_LABELS);
  readonly h = new Float32Array(MAX_LABELS);
  readonly pri = new Float32Array(MAX_LABELS);
  readonly want = new Uint8Array(MAX_LABELS);
  // outputs, per label
  readonly ok = new Uint8Array(MAX_LABELS); // 1 = shown at (x + outX, y + outY)
  readonly outX = new Float32Array(MAX_LABELS);
  readonly outY = new Float32Array(MAX_LABELS);
  readonly pick = new Uint8Array(MAX_LABELS);
  private readonly blocked = new Uint8Array(MAX_LABELS);
  private readonly free = new Uint8Array(MAX_LABELS);
  private readonly order = new Uint8Array(MAX_LABELS);
  private readonly rects = new Float32Array(MAX_RECTS * 4);
  private nr = 0;
  /** Scene bounds: labels stay inside [4, W - 4] horizontally and [minY, maxY] vertically. */
  W = 0;
  minY = 0;
  maxY = 0;

  /** Registers a label, returns its index (or -1 when full). */
  add(pri: number): number {
    if (this.count >= MAX_LABELS) return -1;
    const i = this.count++;
    this.pri[i] = pri;
    this.order[i] = i;
    return i;
  }

  clearObstacles(): void {
    this.nr = 0;
  }

  addObstacle(l: number, t: number, r: number, b: number): void {
    if (this.nr >= MAX_RECTS) return;
    const o = this.nr++ * 4;
    this.rects[o] = l;
    this.rects[o + 1] = t;
    this.rects[o + 2] = r;
    this.rects[o + 3] = b;
  }

  /** Left edge of slot k for label i, clamped to the screen. */
  private slotL(i: number, k: number): number {
    const l = this.x[i] + CAND[k * 2] * this.w[i] - this.w[i] / 2;
    return Math.max(4, Math.min(this.W - 4 - this.w[i], l));
  }

  private slotT(i: number, k: number): number {
    const cy = CAND[k * 2 + 1];
    return this.y[i] + cy * this.h[i] - (cy < 0 ? 2 * this.gap[i] : 0);
  }

  /** Is slot k of label i inside the bounds and clear of all obstacles by `pad`? */
  private fits(i: number, k: number, pad: number): boolean {
    const w = this.w[i];
    const h = this.h[i];
    const l = this.slotL(i, k);
    const t = this.slotT(i, k);
    if (t < this.minY || t + h > this.maxY) return false;
    const R = this.rects;
    for (let j = 0; j < this.nr; j++) {
      const o = j * 4;
      if (!(l + w + pad <= R[o] || l - pad >= R[o + 2] || t + h + pad <= R[o + 1] || t - pad >= R[o + 3])) return false;
    }
    return true;
  }

  step(): void {
    const n = this.count;
    // Stable insertion sort of the visiting order by priority (no comparator closure).
    for (let a = 1; a < n; a++) {
      const v = this.order[a];
      let b = a;
      while (b > 0 && this.pri[this.order[b - 1]] > this.pri[v]) {
        this.order[b] = this.order[b - 1];
        b--;
      }
      this.order[b] = v;
    }
    const base = this.nr; // user obstacles; placed labels are appended after them
    for (let a = 0; a < n; a++) {
      const i = this.order[a];
      if (!this.want[i] || this.w[i] <= 0) {
        this.ok[i] = 0;
        this.blocked[i] = 0;
        this.free[i] = 0;
        continue;
      }
      const shown = this.ok[i] === 1;
      const pad = shown ? 4 : 10;
      let found = -1;
      for (let c = -1; c < NCAND && found < 0; c++) {
        const k = c < 0 ? this.pick[i] : c;
        if (c >= 0 && c === this.pick[i]) continue;
        if (this.fits(i, k, pad)) found = k;
      }
      if (found >= 0) {
        this.blocked[i] = 0;
        if (shown) {
          this.place(i, found);
        } else if (++this.free[i] >= SHOW_AFTER) {
          this.free[i] = 0;
          this.ok[i] = 1;
          this.place(i, found);
        }
      } else {
        this.free[i] = 0;
        // Hold the slot a few frames so a label passing by does not blink, but never over a fixed obstacle (terminal,
        // card, bands): the anchor moves under a held box, so it can drift into the terminal within those frames.
        if (shown && this.blocked[i] + 1 < HIDE_AFTER && this.holdClear(i, base)) {
          this.blocked[i]++;
          this.reserve(i);
        } else {
          this.ok[i] = 0;
          this.blocked[i] = 0;
        }
      }
    }
    this.nr = base;
  }

  /** Does label i's current box (anchor + out offsets) stay clear of the first `n` obstacles (the fixed ones)? */
  private holdClear(i: number, n: number): boolean {
    const l = this.x[i] + this.outX[i] - this.w[i] / 2;
    const t = this.y[i] + this.outY[i];
    if (t < this.minY || t + this.h[i] > this.maxY) return false;
    const R = this.rects;
    for (let j = 0; j < n; j++) {
      const o = j * 4;
      if (!(l + this.w[i] <= R[o] || l >= R[o + 2] || t + this.h[i] <= R[o + 1] || t >= R[o + 3])) return false;
    }
    return true;
  }

  private place(i: number, k: number): void {
    this.pick[i] = k;
    this.outX[i] = this.slotL(i, k) + this.w[i] / 2 - this.x[i];
    this.outY[i] = this.slotT(i, k) - this.y[i];
    this.reserve(i);
  }

  /** Adds label i's current box (anchor + out offsets) to the obstacle list for the labels after it. */
  private reserve(i: number): void {
    const l = this.x[i] + this.outX[i] - this.w[i] / 2;
    const t = this.y[i] + this.outY[i];
    this.addObstacle(l, t, l + this.w[i], t + this.h[i]);
  }
}

