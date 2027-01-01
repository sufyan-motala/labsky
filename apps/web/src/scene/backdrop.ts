// Static backdrop (built once): nebula sky sphere painted on a 2D canvas, twinkling starfield, and
// the WAN stream from the internet gateway into the sun. None of it depends on the topology, so rebuilds never touch it.
import {
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  Color,
  Group,
  Mesh,
  Points,
  SphereGeometry,
  SRGBColorSpace,
  type Vector3,
} from 'three';
import type { ShaderMaterial } from 'three';
import { paceWan, skyMaterial, starMaterial, wanMaterial, wholeTurns } from './materials.ts';
import { clamp, gauss, rng } from './util.ts';
import { GAIN_REF, gainFor } from '../quality.ts';

const TAU = Math.PI * 2;
const WAN_MAX = 2600; // the highest tier's stream; lower tiers draw a prefix

function nebulaCanvas(): HTMLCanvasElement {
  const W = 1024;
  const H = 512;
  const cv = document.createElement('canvas');
  cv.width = W;
  cv.height = H;
  const g = cv.getContext('2d')!;
  g.fillStyle = '#010309';
  g.fillRect(0, 0, W, H);
  const r = rng(90210);
  const hues = ['72,92,200', '120,64,190', '40,140,170', '170,60,140', '60,70,160'];
  g.globalCompositeOperation = 'lighter';
  // Soft clouds concentrated in a tilted band (the "milky way" of the sky sphere).
  // Clouds in loose clumps rather than one band: a band reads as a rendering artefact on screen.
  const clumps = Array.from({ length: 7 }, () => [r() * W, H * (0.3 + r() * 0.4)]);
  for (let i = 0; i < 150; i++) {
    const [cx, cy] = clumps[i % clumps.length];
    const x = cx + gauss(r) * W * 0.07;
    const y = cy + gauss(r) * H * 0.07;
    const rad = 30 + r() * r() * 160;
    const a = 0.016 + r() * 0.036;
    const c = hues[Math.floor(r() * hues.length)];
    for (const dx of [-W, 0, W]) {
      const gr = g.createRadialGradient(x + dx, y, 0, x + dx, y, rad);
      gr.addColorStop(0, `rgba(${c},${a})`);
      gr.addColorStop(1, `rgba(${c},0)`);
      g.fillStyle = gr;
      g.fillRect(x + dx - rad, y - rad, rad * 2, rad * 2);
    }
  }
  // Dark lanes keep it from turning into a flat purple fog.
  g.globalCompositeOperation = 'source-over';
  for (let i = 0; i < 40; i++) {
    const [cx, cy] = clumps[i % clumps.length];
    const x = cx + gauss(r) * W * 0.05;
    const y = cy + gauss(r) * H * 0.05;
    const rad = 10 + r() * 60;
    const gr = g.createRadialGradient(x, y, 0, x, y, rad);
    gr.addColorStop(0, 'rgba(1,3,9,0.45)');
    gr.addColorStop(1, 'rgba(1,3,9,0)');
    g.fillStyle = gr;
    g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
  }
  // A handful of far-away galaxies: tiny tilted smudges with a brighter nucleus, for depth.
  g.globalCompositeOperation = 'lighter';
  for (let i = 0; i < 14; i++) {
    const x = r() * W;
    const y = H * (0.2 + r() * 0.6);
    const s = 3 + r() * 7;
    g.save();
    g.translate(x, y);
    g.rotate(r() * Math.PI);
    g.scale(1, 0.25 + r() * 0.45);
    const gr = g.createRadialGradient(0, 0, 0, 0, 0, s);
    const c = hues[Math.floor(r() * hues.length)];
    gr.addColorStop(0, 'rgba(255,240,220,0.35)');
    gr.addColorStop(0.25, `rgba(${c},0.18)`);
    gr.addColorStop(1, `rgba(${c},0)`);
    g.fillStyle = gr;
    g.fillRect(-s, -s, s * 2, s * 2);
    g.restore();
  }
  return cv;
}

export class Backdrop {
  group = new Group();
  wan!: ShaderMaterial;
  private stars!: BufferGeometry;
  private starMat!: ShaderMaterial;
  private starPts?: Points;
  private wanGeo!: BufferGeometry;
  private disposables: { dispose(): void }[] = [];

  /** Rebuilds the stars for a new density without touching the sky texture (tier change). */
  setDensity(starCount: number): void {
    this.makeStars(starCount);
  }

  /** Tier change: draw a prefix of the stream points (they are built at the maximum and randomly ordered). */
  setWanCount(n: number): void {
    this.wanGeo.setDrawRange(0, Math.min(n, WAN_MAX));
    this.wan.uniforms.uGain.value = gainFor(n / 700, GAIN_REF); // denser stream, dimmer packets: the sun at its end must not blow out
  }

  constructor(starCount: number, wanCount = 700) {
    // Sky sphere.
    const tex = new CanvasTexture(nebulaCanvas());
    tex.colorSpace = SRGBColorSpace;
    const sg = new SphereGeometry(900, 48, 24);
    const sm = skyMaterial(tex);
    const sky = new Mesh(sg, sm);
    sky.rotation.set(0.35, 0, 0.25);
    sky.renderOrder = -2;
    this.group.add(sky);
    this.disposables.push(tex, sg, sm);

    this.makeStars(starCount);
    this.makeWan(WAN_MAX);
    this.setWanCount(wanCount);
  }

  /** (Re)builds the starfield: 1.6x `count` points. Used at start and when the quality tier changes the density. */
  private makeStars(count: number): void {
    if (this.starPts) {
      this.group.remove(this.starPts);
      this.stars.dispose();
      this.starMat.dispose();
    }
    let starCount = count;
    // Stars in three layers, interleaved so a draw-range prefix (low quality) keeps the mix: a far field,
    // a nearer faint dust of tiny stars (parallax as the camera turns) and a few bright hero stars.
    const r = rng(7);
    const total = Math.round(starCount * 1.6);
    starCount = total;
    const pos = new Float32Array(starCount * 3);
    const misc = new Float32Array(starCount * 3);
    const col = new Float32Array(starCount * 3);
    const c = new Color();
    const gain = gainFor(count / 2600, GAIN_REF);
    const temps = ['#9db8ff', '#c8d8ff', '#ffffff', '#fff1d8', '#ffd6a0'];
    for (let i = 0; i < starCount; i++) {
      const u = r() * 2 - 1;
      const th = r() * TAU;
      const s = Math.sqrt(1 - u * u);
      const layer = i % 8 < 3 ? 1 : 0; // 3/8 near dust
      const hero = layer === 0 && r() < 0.025;
      const R = layer ? 260 + r() * 160 : 500 + r() * 300;
      pos[i * 3] = Math.cos(th) * s * R;
      pos[i * 3 + 1] = u * R;
      pos[i * 3 + 2] = Math.sin(th) * s * R;
      const big = r();
      misc[i * 3] = hero ? 3.2 + r() * 1.6 : layer ? 0.7 + big * 0.7 : 0.9 + big * big * big * 2.6;
      misc[i * 3 + 1] = wholeTurns(0.3 + r() * 2);
      misc[i * 3 + 2] = r() * TAU;
      c.set(temps[Math.floor(r() * temps.length)]).multiplyScalar(
        hero ? 0.9 + r() * 0.3 : layer ? 0.16 + r() * 0.22 : 0.3 + r() * r() * 0.75,
      );
      col[i * 3] = c.r * gain;
      col[i * 3 + 1] = c.g * gain;
      col[i * 3 + 2] = c.b * gain;
    }
    const geo = new BufferGeometry();
    geo.setAttribute('position', new BufferAttribute(pos, 3));
    geo.setAttribute('aMisc', new BufferAttribute(misc, 3));
    geo.setAttribute('color', new BufferAttribute(col, 3));
    const stm = starMaterial();
    this.starMat = stm;
    const stars = new Points(geo, stm);
    this.starPts = stars;
    stars.frustumCulled = false;
    stars.renderOrder = -1;
    this.group.add(stars);
    this.stars = geo;
  }

  private makeWan(n: number): void {
    const wp = new Float32Array(n * 3);
    const wm = new Float32Array(n * 3);
    const wl = new Float32Array(n * 3);
    const rw = rng(31337);
    for (let i = 0; i < n; i++) {
      wm[i * 3] = rw();
      wm[i * 3 + 1] = i % 3 === 0 ? 1 : 0; // a third outbound
      wm[i * 3 + 2] = rw();
      wl[i * 3] = gauss(rw) * 0.6;
      wl[i * 3 + 1] = gauss(rw) * 0.6;
      wl[i * 3 + 2] = gauss(rw) * 0.6;
    }
    const wg = new BufferGeometry();
    wg.setAttribute('position', new BufferAttribute(wp, 3));
    wg.setAttribute('aMisc', new BufferAttribute(wm, 3));
    wg.setAttribute('aLane', new BufferAttribute(wl, 3));
    this.wanGeo = wg;
    this.wan = wanMaterial();
    const wpts = new Points(wg, this.wan);
    wpts.frustumCulled = false;
    this.group.add(wpts);
    this.disposables.push(wg, this.wan);
  }

  /**
   * The WAN stream pours out of the internet gateway (a distant point the scene keeps in a fixed screen spot)
   * and curves down into the sun. Called every frame; it only copies two vectors.
   */
  setGateway(gw: Vector3): void {
    (this.wan.uniforms.uA.value as Vector3).copy(gw);
    const b = this.wan.uniforms.uB.value as Vector3;
    b.copy(gw).multiplyScalar(0.45);
    b.y = Math.max(gw.y * 0.2, 0);
  }

  /** rx/tx in bytes/s -> 0..1 on a log scale (1 KB/s .. 1 GB/s). */
  setWan(rx: number | undefined, tx: number | undefined): void {
    // No logarithm of a negative reading: paceWan builds on its last value, so one NaN would stay.
    const f = (v: number | undefined) => (v == null ? 0.18 : clamp((Math.log10(Math.max(v, 0) + 1) - 3) / 6, 0.05, 1));
    const u = this.wan.uniforms;
    u.uRx.value = f(rx);
    u.uTx.value = f(tx);
    paceWan(u.uRxRun.value, u.uRx.value);
    paceWan(u.uTxRun.value, u.uTx.value);
  }

  setStars(f: number): void {
    this.stars.setDrawRange(0, Math.round(this.stars.getAttribute('position').count * f));
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
