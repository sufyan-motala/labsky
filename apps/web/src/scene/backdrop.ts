// Static backdrop (built once): nebula sky sphere painted on a 2D canvas, twinkling starfield, and
// the WAN stream into the sun. None of it depends on the topology, so rebuilds never touch it.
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
  Vector3,
} from 'three';
import type { ShaderMaterial } from 'three';
import { skyMaterial, starMaterial, wanMaterial } from './materials.ts';
import { clamp, gauss, rng } from './util.ts';

const TAU = Math.PI * 2;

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
    const a = 0.012 + r() * 0.03;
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
  return cv;
}

export class Backdrop {
  group = new Group();
  wan: ShaderMaterial;
  private stars: BufferGeometry;
  private disposables: { dispose(): void }[] = [];

  constructor(extent: number, starCount: number) {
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

    // Stars.
    const r = rng(7);
    const pos = new Float32Array(starCount * 3);
    const misc = new Float32Array(starCount * 3);
    const col = new Float32Array(starCount * 3);
    const c = new Color();
    const temps = ['#9db8ff', '#c8d8ff', '#ffffff', '#fff1d8', '#ffd6a0'];
    for (let i = 0; i < starCount; i++) {
      const u = r() * 2 - 1;
      const th = r() * TAU;
      const s = Math.sqrt(1 - u * u);
      const R = 500 + r() * 300;
      pos[i * 3] = Math.cos(th) * s * R;
      pos[i * 3 + 1] = u * R;
      pos[i * 3 + 2] = Math.sin(th) * s * R;
      const big = r();
      misc[i * 3] = 0.8 + big * big * big * 2.6;
      misc[i * 3 + 1] = 0.3 + r() * 2;
      misc[i * 3 + 2] = r() * TAU;
      c.set(temps[Math.floor(r() * temps.length)]).multiplyScalar(0.25 + r() * r() * 0.75);
      col[i * 3] = c.r;
      col[i * 3 + 1] = c.g;
      col[i * 3 + 2] = c.b;
    }
    const geo = new BufferGeometry();
    geo.setAttribute('position', new BufferAttribute(pos, 3));
    geo.setAttribute('aMisc', new BufferAttribute(misc, 3));
    geo.setAttribute('color', new BufferAttribute(col, 3));
    const stm = starMaterial();
    const stars = new Points(geo, stm);
    stars.frustumCulled = false;
    stars.renderOrder = -1;
    this.group.add(stars);
    this.stars = geo;
    this.disposables.push(geo, stm);

    // WAN stream.
    const n = 700;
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
    this.wan = wanMaterial();
    const wpts = new Points(wg, this.wan);
    wpts.frustumCulled = false;
    this.group.add(wpts);
    this.disposables.push(wg, this.wan);
    this.setExtent(extent);
  }

  /** The WAN stream arrives from beyond the universe's edge, above the plane. */
  setExtent(extent: number): void {
    // Low over the plane: as the camera drifts it sweeps in from the sides, rarely from under the top bar.
    (this.wan.uniforms.uA.value as Vector3).set(-extent * 2.4, extent * 0.45, -extent * 1.1);
    (this.wan.uniforms.uB.value as Vector3).set(-extent * 0.45, extent * 0.3, -extent * 0.2);
  }

  /** rx/tx in bytes/s -> 0..1 on a log scale (1 KB/s .. 1 GB/s). */
  setWan(rx: number | undefined, tx: number | undefined): void {
    const f = (v: number | undefined) => (v == null ? 0.18 : clamp((Math.log10(v + 1) - 3) / 6, 0.05, 1));
    this.wan.uniforms.uRx.value = f(rx);
    this.wan.uniforms.uTx.value = f(tx);
  }

  setStars(f: number): void {
    this.stars.setDrawRange(0, Math.round(this.stars.getAttribute('position').count * f));
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
