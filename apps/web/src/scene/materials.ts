// Shader materials. Motion that can live on the GPU (galaxy rotation, WAN stream, twinkle) does,
// so the CPU only touches the few hundred bodies that actually move independently.
import { AdditiveBlending, BackSide, Color, MeshBasicMaterial, ShaderMaterial, Vector3 } from 'three';
import type { Texture } from 'three';

/** Shared by every material; written once per frame / on resize. */
export const U = {
  uTime: { value: 0 },
  uScale: { value: 600 }, // pixels per world unit at distance 1 (drawing-buffer height / 2tan(fov/2))
  uPR: { value: 1 },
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
    },
    vertexShader: /* glsl */ `
      uniform float uTime, uScale, uBright, uCore, uTintAmt;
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
        vA = clamp(px * px, 0.0, 1.0);
        gl_PointSize = clamp(px, 1.0, 48.0);
        vec3 c = mix(color, uTint * max(max(color.r, color.g), color.b), uTintAmt * aMisc.z);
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
      uniform float uScale;
      attribute vec3 color;
      attribute float size;
      varying vec3 vC;
      void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        float px = size * uScale / max(-mv.z, 0.1);
        vC = color * clamp(px * 0.6, 0.0, 1.0);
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
      uRx: { value: 0.2 },
      uTx: { value: 0.1 },
      uRxC: { value: new Color('#5fd8ff') },
      uTxC: { value: new Color('#ffb36b') },
    },
    vertexShader: /* glsl */ `
      uniform float uTime, uScale, uRx, uTx;
      uniform vec3 uA, uB, uRxC, uTxC;
      attribute vec3 aMisc;
      attribute vec3 aLane;
      varying vec3 vC;
      void main() {
        bool outb = aMisc.y > 0.5;
        float rate = outb ? uTx : uRx;
        float sp = 0.035 + 0.05 * rate;
        float t = fract(aMisc.x + uTime * sp * (0.8 + 0.4 * aMisc.z));
        float u = outb ? t : 1.0 - t;            // 1 = far end, 0 = core
        vec3 p = mix(mix(vec3(0.0), uB, u), mix(uB, uA, u), u);
        p += aLane * (0.15 + 1.6 * u);
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        float on = step(aMisc.z, 0.12 + 0.88 * rate);
        float fade = smoothstep(0.0, 0.08, u) * (1.0 - smoothstep(0.7, 1.0, u));
        vC = (outb ? uTxC : uRxC) * on * fade * (0.5 + 0.7 * rate);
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
 * Instanced planets/moons: lit from the sun at the origin, with a fresnel rim so they read as
 * glowing orbs even on their night side.
 */
export function planetMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    uniforms: { ...U },
    vertexShader: /* glsl */ `
      varying vec3 vN;
      varying vec3 vV;
      varying vec3 vL;
      varying vec3 vC;
      void main() {
        mat4 m = modelMatrix * instanceMatrix;
        vec4 wp = m * vec4(position, 1.0);
        vec4 mv = viewMatrix * wp;
        vN = normalize(mat3(viewMatrix) * mat3(m) * normal);
        vV = normalize(-mv.xyz);
        vL = normalize((viewMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz - mv.xyz);
        vC = instanceColor;
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: /* glsl */ `
      varying vec3 vN;
      varying vec3 vV;
      varying vec3 vL;
      varying vec3 vC;
      void main() {
        vec3 n = normalize(vN);
        float ndv = max(dot(n, normalize(vV)), 0.0);
        float dif = max(dot(n, normalize(vL)), 0.0);
        float rim = pow(1.0 - ndv, 2.2);
        vec3 c = vC * (0.28 + 0.72 * dif) + vC * rim * 1.4 + vec3(0.9) * pow(ndv, 14.0) * 0.08;
        gl_FragColor = vec4(c, 1.0);
        ${TAIL}
      }`,
  });
}

/** Sky sphere with a pre-rendered nebula: one cheap texture lookup per pixel. */
export function skyMaterial(map: Texture): MeshBasicMaterial {
  return new MeshBasicMaterial({ map, side: BackSide, depthWrite: false, fog: false });
}
