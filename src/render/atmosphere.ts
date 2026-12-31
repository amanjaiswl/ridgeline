import * as THREE from 'three';

/**
 * One description of the air, shared by the sky and every material's fog, so distant ridges dissolve
 * into exactly the sky behind them.
 */
export const HAZE_GLSL = /* glsl */ `
vec3 hazeColor(float sunDot) {
  float s = sunDot * 0.5 + 0.5;
  vec3 c = mix(vec3(0.44, 0.55, 0.66), vec3(0.98, 0.80, 0.62), s * s);     // cool away from the sun, warm toward it
  return c + vec3(1.00, 0.62, 0.32) * (0.75 * pow(max(sunDot, 0.0), 10.0) + 0.9 * pow(max(sunDot, 0.0), 60.0));
}`;

/** Extinction per metre at the reference wavelength; blue goes first. */
export const HAZE_DENSITY = 1.15e-4;

/** Replace three's grey exponential fog by per-channel extinction + sun-facing inscatter (lit materials only). */
export function installAtmosphere() {
  THREE.ShaderChunk.fog_pars_fragment = /* glsl */ `
#ifdef USE_FOG
  uniform vec3 fogColor;
  varying float vFogDepth;
  uniform float fogDensity;
  ${HAZE_GLSL}
#endif`;
  THREE.ShaderChunk.fog_fragment = /* glsl */ `
#ifdef USE_FOG
  {
    float fd = length(vViewPosition);
    #if NUM_DIR_LIGHTS > 0
      float fsd = dot(-vViewPosition / max(fd, 1e-3), directionalLights[0].direction);
    #else
      float fsd = 0.0;
    #endif
    vec3 ext = exp(-fd * fogDensity * vec3(0.78, 1.0, 1.32));
    gl_FragColor.rgb = gl_FragColor.rgb * ext + hazeColor(fsd) * (1.0 - ext);
  }
#endif`;
}

/** Golden-hour sky with layered cirrus, rendered once into a cubemap: afterwards the sky costs one texture read. */
export function skyBakeMaterial(sunDir: THREE.Vector3, sunDisc: boolean) {
  return new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, depthTest: false, fog: false, toneMapped: false,
    uniforms: { uSun: { value: sunDir }, uDisc: { value: sunDisc ? 1 : 0 } },
    vertexShader: `varying vec3 vDir; void main() { vDir = (modelMatrix * vec4(position, 0.0)).xyz; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: /* glsl */ `
varying vec3 vDir; uniform vec3 uSun; uniform float uDisc;
${HAZE_GLSL}
float h21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vn(vec2 p) { vec2 i = floor(p), f = fract(p); f = f*f*f*(f*(f*6.0-15.0)+10.0);
  return mix(mix(h21(i), h21(i+vec2(1,0)), f.x), mix(h21(i+vec2(0,1)), h21(i+vec2(1,1)), f.x), f.y); }
float fbm(vec2 p) { float a = 0.5, s = 0.0; for (int i = 0; i < 6; i++) { s += a * vn(p); p = mat2(0.8, -0.6, 0.6, 0.8) * p * 2.03 + 11.3; a *= 0.5; } return s; }
void main() {
  vec3 d = normalize(vDir);
  float sd = dot(d, uSun), h = max(d.y, 0.0);
  vec3 zen = vec3(0.085, 0.215, 0.50);
  vec3 mid = vec3(0.33, 0.52, 0.80);
  vec3 haze = hazeColor(sd);
  vec3 col = mix(mid, zen, smoothstep(0.08, 0.75, h));
  col += vec3(0.55, 0.36, 0.20) * pow(max(sd, 0.0), 5.0) * 0.55;           // aureole
  col = mix(col, haze, exp(-h * 8.5));                                     // dense air along the horizon
  // high cirrus: domain-warped streaks on a plane; bright toward the sun, soft lilac away from it
  if (d.y > 0.015) {
    vec2 p = d.xz / (d.y + 0.12);
    vec2 q = vec2(p.x * 0.55 + p.y * 0.35, p.y * 1.5 - p.x * 0.5);
    float w = fbm(q * 0.7 + 3.0);
    float c = fbm(q * vec2(0.9, 2.6) + vec2(w * 2.4, w * 1.1));
    float cover = smoothstep(0.42, 0.62, fbm(p * 0.33 + 7.7));
    float a = smoothstep(0.46, 0.80, c) * mix(0.18, 1.0, cover);
    float puffs = smoothstep(0.55, 0.75, fbm(p * 1.9 + w)) * smoothstep(0.5, 0.66, fbm(p * 0.41 + 21.0));
    a = max(a * 0.75, puffs * 0.55) * smoothstep(0.015, 0.16, d.y);
    vec3 lit = mix(vec3(0.72, 0.64, 0.68), vec3(1.25, 0.98, 0.76), pow(sd * 0.5 + 0.5, 1.6)) + vec3(1.6, 1.0, 0.55) * pow(max(sd, 0.0), 14.0);
    col = mix(col, lit, clamp(a, 0.0, 0.85));
  }
  // below the horizon: sunlit red ground, so reflections and ambient light bounce warm
  if (d.y < 0.0) col = mix(haze, vec3(0.30, 0.155, 0.085), smoothstep(0.0, -0.22, d.y));
  col += uDisc * vec3(60.0, 42.0, 24.0) * smoothstep(0.99994, 0.99998, sd);
  gl_FragColor = vec4(col, 1.0);
}`,
  });
}
