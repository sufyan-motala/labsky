// Shader materials. Motion that can live on the GPU (galaxy rotation, WAN stream, twinkle) does,
// so the CPU only touches the few hundred bodies that actually move independently.
import {
  AdditiveBlending,
  BackSide,
  Color,
  DoubleSide,
  MeshBasicMaterial,
  ShaderMaterial,
  Vector2,
  Vector3,
} from 'three';
import type { Texture } from 'three';

/**
 * The shaders' clock starts over every 18 h: the GPU gets it as a 32-bit float, which after weeks on a wall can no
 * longer tell one frame from the next. So that nothing jumps then, every rate multiplied by this clock must complete
 * whole cycles in that time: round it with `wholeCycles` (cycles/s) or `wholeTurns` (rad/s).
 */
const TIME_WRAP_S = 65536;
export const shaderTime = (t: number): number => t % TIME_WRAP_S;
export const wholeCycles = (hz: number): number => Math.round(hz * TIME_WRAP_S) / TIME_WRAP_S;
export const wholeTurns = (radPerS: number): number => wholeCycles(radPerS / (Math.PI * 2)) * Math.PI * 2;
/** `wholeTurns` as a GLSL literal. */
const turns = (radPerS: number): string => wholeTurns(radPerS).toFixed(9);

/** Shared by every material; written once per frame / on resize. */
export const U = {
  uTime: { value: 0 },
  uScale: { value: 600 }, // pixels per world unit at distance 1 (drawing-buffer height / 2tan(fov/2))
  uPR: { value: 1 },
  // Close-ups: sprites nearer than this (world units) fade out, so nothing becomes a blurry blob in front of
  // the subject. ~0 in overview, a fraction of the focus distance during a spotlight.
  uNear: { value: 0.5 },
};

const TAIL = /* glsl */ `
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
`;

const additive = {
  transparent: true,
  depthWrite: false,
  blending: AdditiveBlending,
} as const;

/**
 * Points orbiting the object's origin in its local XZ plane. position = (radius, angle0, height),
 * aMisc = (angular speed, world size, bulge weight). Rigid rotation keeps spiral arms intact forever.
 */
export function orbitDustMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    ...additive,
    uniforms: {
      ...U,
      uBright: { value: 1 },
      uCore: { value: 1 },
      uTint: { value: new Color(1, 1, 1) },
      uTintAmt: { value: 0 },
      uHeat: { value: 0 },
    },
    vertexShader: /* glsl */ `
      uniform float uTime, uScale, uBright, uCore, uTintAmt, uHeat, uNear;
      uniform vec3 uTint;
      attribute vec3 aMisc;
      attribute vec3 color;
      varying vec3 vC;
      varying float vA;
      void main() {
        float th = position.y + uTime * aMisc.x;
        vec3 p = vec3(cos(th) * position.x, position.z, sin(th) * position.x);
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        float px = aMisc.y * uScale / max(-mv.z, 0.1);
        // Fade dust right in front of the lens (close-up spotlights): no giant out-of-focus blobs.
        vA = clamp(px * px, 0.0, 1.0) * smoothstep(uNear * 0.4, uNear, -mv.z);
        gl_PointSize = clamp(px, 1.0, 48.0);
        vec3 c = mix(color, uTint * max(max(color.r, color.g), color.b), uTintAmt * aMisc.z);
        // Host temperature shifts the bulge's colour temperature (subtle; status tint stays the alarm).
        vec3 heatC = uHeat > 0.0 ? vec3(1.3, 0.88, 0.62) : vec3(0.72, 0.92, 1.35);
        c *= mix(vec3(1.0), heatC, abs(uHeat) * aMisc.z);
        vC = c * uBright * mix(1.0, uCore, aMisc.z);
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: /* glsl */ `
      varying vec3 vC;
      varying float vA;
      void main() {
        vec2 q = gl_PointCoord * 2.0 - 1.0;
        float d = dot(q, q);
        if (d > 1.0) discard;
        float a = 1.0 - d;
        gl_FragColor = vec4(vC * a * a * vA, 1.0);
        ${TAIL}
      }`,
  });
}

/** Soft glowing sprites for bodies, comets and edge packets. Attributes: position, color, size (world). */
export function glowMaterial(maxPx = 220): ShaderMaterial {
  return new ShaderMaterial({
    ...additive,
    uniforms: { ...U },
    vertexShader: /* glsl */ `
      uniform float uScale, uNear;
      attribute vec3 color;
      attribute float size;
      varying vec3 vC;
      void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        float px = size * uScale / max(-mv.z, 0.1);
        vC = color * clamp(px * 0.6, 0.0, 1.0) * smoothstep(uNear * 0.4, uNear, -mv.z);
        gl_PointSize = clamp(px, 0.0, ${maxPx.toFixed(1)});
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: /* glsl */ `
      varying vec3 vC;
      void main() {
        vec2 q = gl_PointCoord * 2.0 - 1.0;
        float d = dot(q, q);
        if (d > 1.0) discard;
        float a = exp(-d * 7.0) * 0.85 + exp(-d * 60.0) * 0.9;
        a *= 1.0 - d;
        gl_FragColor = vec4(vC * a, 1.0);
        ${TAIL}
      }`,
  });
}

/** Background stars: fixed pixel size, slow twinkle. aMisc = (px size, twinkle speed, phase). */
export function starMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    ...additive,
    uniforms: { ...U },
    vertexShader: /* glsl */ `
      uniform float uTime, uPR;
      attribute vec3 aMisc;
      attribute vec3 color;
      varying vec3 vC;
      void main() {
        float tw = 0.75 + 0.25 * sin(uTime * aMisc.y + aMisc.z);
        vC = color * tw;
        gl_PointSize = aMisc.x * uPR;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      varying vec3 vC;
      void main() {
        vec2 q = gl_PointCoord * 2.0 - 1.0;
        float d = dot(q, q);
        if (d > 1.0) discard;
        gl_FragColor = vec4(vC * (1.0 - d) * (1.0 - d), 1.0);
        ${TAIL}
      }`,
  });
}

/** WAN packets differ in pace by factors that are multiples of 1/PACES, so a run taken modulo PACES moves none of them. */
const PACES = 64;

/**
 * Sets the pace of one direction of the WAN stream for a rate of 0..1. `run` = (start, speed): the shader has the stream
 * at `start + uTime * speed`, so `start` moves along with the speed and the packets go on from where they are now.
 */
export function paceWan(run: Vector2, rate: number): void {
  const speed = wholeCycles((0.035 + 0.05 * rate) / PACES) * PACES; // whole cycles for every factor
  const start = run.x + U.uTime.value * (run.y - speed);
  run.set(start - Math.floor(start / PACES) * PACES, speed);
}

/**
 * WAN stream: packets on a quadratic bezier from deep space (uA) through uB into the core (origin).
 * aMisc = (phase, lane, seed); aLane = perpendicular offset. Inbound and outbound share one draw.
 */
export function wanMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    ...additive,
    uniforms: {
      ...U,
      uA: { value: new Vector3() },
      uB: { value: new Vector3() },
      uGain: { value: 1 },
      uRx: { value: 0.2 },
      uTx: { value: 0.1 },
      uRxRun: { value: new Vector2() }, // see paceWan
      uTxRun: { value: new Vector2() },
      uRxC: { value: new Color('#5fd8ff') },
      uTxC: { value: new Color('#ffb36b') },
    },
    vertexShader: /* glsl */ `
      uniform float uTime, uScale, uRx, uTx, uGain;
      uniform vec2 uRxRun, uTxRun;
      uniform vec3 uA, uB, uRxC, uTxC;
      attribute vec3 aMisc;
      attribute vec3 aLane;
      varying vec3 vC;
      void main() {
        bool outb = aMisc.y > 0.5;
        float rate = outb ? uTx : uRx;
        vec2 run = outb ? uTxRun : uRxRun;
        float pace = floor((0.8 + 0.4 * aMisc.z) * ${PACES.toFixed(1)} + 0.5) / ${PACES.toFixed(1)};
        float t = fract(aMisc.x + (run.x + uTime * run.y) * pace);
        float u = outb ? t : 1.0 - t;            // 1 = gateway, 0 = core
        vec3 p = mix(mix(vec3(0.0), uB, u), mix(uB, uA, u), u);
        // Lanes pinch to a point at both ends: the stream visibly pours out of the gateway.
        p += aLane * (0.15 + 4.0 * u * (1.0 - u));
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        float on = step(aMisc.z, 0.12 + 0.88 * rate);
        float fade = smoothstep(0.0, 0.08, u) * (1.0 - smoothstep(0.86, 1.0, u)) * (0.6 + 0.6 * smoothstep(0.6, 0.95, u));
        vC = (outb ? uTxC : uRxC) * on * fade * (0.5 + 0.7 * rate) * uGain;
        gl_PointSize = clamp(0.35 * uScale / max(-mv.z, 0.1), 1.0, 16.0) * on;
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: /* glsl */ `
      varying vec3 vC;
      void main() {
        vec2 q = gl_PointCoord * 2.0 - 1.0;
        float d = dot(q, q);
        if (d > 1.0) discard;
        gl_FragColor = vec4(vC * (1.0 - d), 1.0);
        ${TAIL}
      }`,
  });
}

/**
 * Instanced planets/moons as self-luminous bodies rather than lit glass: a soft emissive heart,
 * slow latitudinal banding + value noise (amount grows with body size, so small moons stay clean),
 * a gentle day side towards the sun, and a fresnel rim that hands off to the glow sprite. No specular
 * highlight on purpose: a hotspot is what made the old bodies read as glass bubbles.
 * aInfo = (seed 0..1, detail 0..1, style: 0 body / 1 agent, spin rad/s).
 */
export function bodyMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    uniforms: { ...U },
    vertexShader: /* glsl */ `
      attribute vec4 aInfo;
      varying vec3 vN;
      varying vec3 vV;
      varying vec3 vL;
      varying vec3 vC;
      varying vec3 vO;
      varying vec4 vI;
      void main() {
        mat4 m = modelMatrix * instanceMatrix;
        vec4 wp = m * vec4(position, 1.0);
        vec4 mv = viewMatrix * wp;
        vN = normalize(mat3(viewMatrix) * mat3(m) * normal);
        vV = normalize(-mv.xyz);
        vL = normalize((viewMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz - mv.xyz);
        vC = instanceColor;
        vO = position;
        vI = aInfo;
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      varying vec3 vN;
      varying vec3 vV;
      varying vec3 vL;
      varying vec3 vC;
      varying vec3 vO;
      varying vec4 vI;
      float h3(vec3 p) {
        p = fract(p * 0.3183099 + 0.1);
        p *= 17.0;
        return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
      }
      float vnoise(vec3 x) {
        vec3 i = floor(x);
        vec3 f = fract(x);
        f = f * f * (3.0 - 2.0 * f);
        return mix(mix(mix(h3(i), h3(i + vec3(1, 0, 0)), f.x), mix(h3(i + vec3(0, 1, 0)), h3(i + vec3(1, 1, 0)), f.x), f.y),
                   mix(mix(h3(i + vec3(0, 0, 1)), h3(i + vec3(1, 0, 1)), f.x), mix(h3(i + vec3(0, 1, 1)), h3(i + vec3(1, 1, 1)), f.x), f.y), f.z);
      }
      void main() {
        vec3 n = normalize(vN);
        float ndv = clamp(dot(n, normalize(vV)), 0.0, 1.0);
        float a = uTime * vI.w + vI.x * 6.2832;
        vec3 o = vec3(cos(a) * vO.x - sin(a) * vO.z, vO.y, sin(a) * vO.x + cos(a) * vO.z);
        float nz = vnoise(o * 2.6 + vI.x * 17.0);
        float band = sin(o.y * (4.0 + 7.0 * vI.y) + nz * 2.8 + vI.x * 11.0);
        float tex = 1.0 + vI.y * (0.18 * band + 0.3 * (nz - 0.5));
        float dif = max(dot(n, normalize(vL)), 0.0);
        float core = ndv * ndv;
        vec3 c = vC * tex * (0.5 + 0.5 * dif) * (0.42 + 0.58 * core);
        c += mix(vC, vec3(1.0), 0.6) * pow(ndv, 5.0) * 0.32;          // luminous heart
        c += vC * pow(1.0 - ndv, 3.0) * 1.3;                            // rim hands off to the halo sprite
        if (vI.z > 0.5) {
          // Agent: slow iridescent swirl through a near-white core.
          float sw = sin(o.y * 7.0 + atan(o.z, o.x) * 2.0 - uTime * ${turns(0.9)} + nz * 3.0);
          c += mix(vec3(0.55, 0.45, 1.0), vec3(0.45, 0.95, 1.0), 0.5 + 0.5 * sw) * 0.22 * core;
        }
        gl_FragColor = vec4(c, 1.0);
        ${TAIL}
      }`,
  });
}

/**
 * Screen-facing rings (ripples): service streams, agent thinking pulses, probe pings, the internet gateway.
 * Attributes: position, color, size (world diameter), aW (ring width 0..1 of radius).
 */
export function rippleMaterial(maxPx = 600): ShaderMaterial {
  return new ShaderMaterial({
    ...additive,
    uniforms: { ...U },
    vertexShader: /* glsl */ `
      uniform float uScale;
      attribute vec3 color;
      attribute float size;
      attribute float aW;
      varying vec3 vC;
      varying float vW;
      void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        float px = size * uScale / max(-mv.z, 0.1);
        vC = color * clamp(px * 0.08, 0.0, 1.0);
        vW = max(aW, 1.6 / max(px, 1.0));
        gl_PointSize = clamp(px, 0.0, ${maxPx.toFixed(1)});
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: /* glsl */ `
      varying vec3 vC;
      varying float vW;
      void main() {
        vec2 q = gl_PointCoord * 2.0 - 1.0;
        float d = length(q);
        if (d > 1.0) discard;
        float x = (d - (1.0 - vW * 1.5)) / vW;
        float a = exp(-x * x * 2.0) + 0.12 * exp(-x * x * 0.25);
        gl_FragColor = vec4(vC * a * (1.0 - smoothstep(0.92, 1.0, d)), 1.0);
        ${TAIL}
      }`,
  });
}

/**
 * Agent halo: a flat ring (RingGeometry, local XY) drawn as luminous arcs. uArcs = number of arcs
 * (0 = continuous), uSpin rotates the pattern; uThink brightens it while the agent is acting.
 */
export function haloMaterial(color: Color, arcs: number, inner: number, outer: number): ShaderMaterial {
  return new ShaderMaterial({
    ...additive,
    side: DoubleSide,
    uniforms: {
      uColor: { value: color },
      uArcs: { value: arcs },
      uSpin: { value: 0 },
      uThink: { value: 0 },
      uDim: { value: 1 },
      uIn: { value: inner },
      uOut: { value: outer },
    },
    vertexShader: /* glsl */ `
      varying vec2 vP;
      void main() {
        vP = position.xy;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uArcs, uSpin, uThink, uDim, uIn, uOut;
      varying vec2 vP;
      void main() {
        float r = (length(vP) - uIn) / (uOut - uIn);
        // Thin band with soft edges: reads as a crisp line, not a fuzzy disc.
        float prof = smoothstep(0.0, 0.35, r) * (1.0 - smoothstep(0.65, 1.0, r));
        float ang = atan(vP.y, vP.x) / 6.2832 + 0.5 + uSpin;
        float arc = 1.0;
        if (uArcs > 0.5) {
          float f = fract(ang * uArcs);
          arc = smoothstep(0.0, 0.04, f) * (1.0 - smoothstep(0.7, 0.74, f)) * (0.45 + 0.55 * f / 0.74);
        } else {
          // One bright travelling highlight on a dimmer continuous ring: idle motion you can see from afar.
          float h = fract(ang * 1.0);
          arc = 0.42 + 0.58 * pow(1.0 - abs(h - 0.5) * 2.0, 6.0);
        }
        vec3 c = uColor * prof * arc * (0.6 + 1.1 * uThink) * uDim;
        gl_FragColor = vec4(c, 1.0);
        ${TAIL}
      }`,
  });
}

/**
 * Sun corona + rays on one camera-facing quad (PlaneGeometry(1,1), billboarded in the vertex shader).
 * The quad sits at the sun's centre, so the opaque core sphere in front of it hides the middle and the
 * corona only shows around the limb. uSize = quad diameter (world), uCore = core radius / quad radius.
 */
export function sunMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    ...additive,
    uniforms: {
      uTime: U.uTime,
      uSize: { value: 9 },
      uCore: { value: 0.14 },
      uBright: { value: 1 },
      uPulse: { value: 0 },
    },
    vertexShader: /* glsl */ `
      uniform float uSize;
      varying vec2 vQ;
      void main() {
        vec4 mv = modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0);
        mv.xy += position.xy * uSize;
        vQ = position.xy * 2.0;
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime, uCore, uBright, uPulse;
      varying vec2 vQ;
      void main() {
        float r = length(vQ);
        if (r > 1.0) discard;
        float a = atan(vQ.y, vQ.x);
        float x = max(r - uCore, 0.0) / (1.0 - uCore);
        // Corona: a bright limb that falls off fast, then a long faint skirt.
        float limb = exp(-pow((r - uCore) / 0.035, 2.0));
        float corona = exp(-x * 10.0) * 0.85 + exp(-x * 3.6) * 0.22;
        // Rays: a few slowly drifting angular harmonics, sharpened into streaks of uneven length.
        float s = 0.5 * sin(a * 9.0 + uTime * ${turns(0.05)})
          + 0.3 * sin(a * 23.0 - uTime * ${turns(0.08)} + 2.0)
          + 0.2 * sin(a * 5.0 + uTime * ${turns(0.03)} + 4.0);
        float ray = pow(clamp(0.5 + 0.5 * s, 0.0, 1.0), 5.0) * exp(-x * (2.6 - 0.8 * uPulse));
        vec3 warm = vec3(1.0, 0.72, 0.42);
        vec3 hot = vec3(1.0, 0.9, 0.75);
        vec3 c = hot * limb * 0.55 + warm * corona * 0.55 + vec3(1.0, 0.8, 0.55) * ray * 0.24;
        c *= uBright * (1.0 - smoothstep(0.82, 1.0, r));
        gl_FragColor = vec4(c, 1.0);
        ${TAIL}
      }`,
  });
}

/**
 * Network links: curved paths drawn as dashes that flow from source to target (speed from the link rate),
 * so a link never reads as an orbit. Attributes: position, color (end fade baked in), aU (0..1 along the link),
 * aSpd = (dashes per second, dash count, offset in dashes).
 */
export function edgeMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    ...additive,
    uniforms: { uTime: U.uTime, uDim: { value: 1 } },
    vertexShader: /* glsl */ `
      attribute vec3 color;
      attribute float aU;
      attribute vec3 aSpd;
      varying vec3 vC;
      varying float vU;
      varying float vS;
      void main() {
        vC = color;
        vU = aU * aSpd.y + aSpd.z;
        vS = aSpd.x;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime, uDim;
      varying vec3 vC;
      varying float vU;
      varying float vS;
      void main() {
        float f = fract(vU - uTime * vS);
        float dash = smoothstep(0.0, 0.1, f) * (1.0 - smoothstep(0.4, 0.5, f));
        gl_FragColor = vec4(vC * (0.06 + 0.94 * dash) * uDim, 1.0);
        ${TAIL}
      }`,
  });
}

/** Sky sphere with a pre-rendered nebula: one cheap texture lookup per pixel. */
export function skyMaterial(map: Texture): MeshBasicMaterial {
  return new MeshBasicMaterial({ map, side: BackSide, depthWrite: false, fog: false });
}
