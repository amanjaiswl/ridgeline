import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';

/**
 * Action-cam look: barrel distortion (centre magnified, edges compressed), lateral
 * chromatic aberration toward the edges, vignette, speed-driven edge blur (optic flow in
 * the periphery only — the centre stays sharp), punchy grade and fine sensor grain.
 * Tone mapping (AgX) + sRGB happen in OutputPass.
 */
const GoProShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uTime: { value: 0 },
    uDistort: { value: 0.32 },
    uCA: { value: 0.0022 },
    uVignette: { value: 0.42 },
    uGrain: { value: 0.022 },
    uSpeedBlur: { value: 0 },
    uSaturation: { value: 1.14 },
    uContrast: { value: 1.08 },
    uAspect: { value: 1.6 },
    uFlash: { value: 0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uTime, uDistort, uCA, uVignette, uGrain, uSpeedBlur, uSaturation, uContrast, uAspect, uFlash;
    varying vec2 vUv;
    float hash(vec2 p) { p = fract(p * vec2(443.897, 441.423)); p += dot(p, p.yx + 19.19); return fract((p.x + p.y) * p.x); }
    vec3 safe(vec3 c) { c = min(c, vec3(2.0e4)); return vec3(c.r == c.r ? c.r : 2.0e4, c.g == c.g ? c.g : 2.0e4, c.b == c.b ? c.b : 2.0e4); }
    vec2 barrel(vec2 uv, float k) {
      vec2 d = uv - 0.5;
      vec2 da = d * vec2(uAspect, 1.0);
      float r2 = dot(da, da) / (0.25 * (uAspect * uAspect + 1.0)); // 1.0 at the corners
      return 0.5 + d * (1.0 + k * r2) / (1.0 + k);
    }
    void main() {
      vec2 uv = barrel(vUv, uDistort);
      vec2 d = uv - 0.5;
      float r = length(d * vec2(uAspect, 1.0)) / length(vec2(uAspect, 1.0) * 0.5);
      // lateral CA grows toward the edges
      vec2 ca = d * uCA * r * r * 4.0;
      vec3 col;
      col.r = texture2D(tDiffuse, uv + ca).r;
      col.g = texture2D(tDiffuse, uv).g;
      col.b = texture2D(tDiffuse, uv - ca).b;
      col = safe(col); // the sun disc can overflow half-float
      // peripheral radial blur with speed (centre stays crisp)
      float edge = smoothstep(0.55, 1.0, r) * uSpeedBlur;
      if (edge > 0.001) {
        vec3 acc = col; float w = 1.0;
        for (int i = 1; i <= 6; i++) {
          float t = float(i) / 6.0;
          acc += safe(texture2D(tDiffuse, uv - d * edge * 0.06 * t).rgb); w += 1.0;
        }
        col = acc / w;
      }
      // grade: gentle contrast + saturation in linear HDR
      float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
      col = mix(vec3(l), col, uSaturation);
      col = 0.18 * pow(max(col, 0.0) / 0.18, vec3(uContrast)); // contrast pivoting on mid-grey
      // vignette
      col *= mix(1.0, smoothstep(1.25, 0.25, r), uVignette);
      // grain, stronger in shadows (luma-weighted like a small sensor)
      float g = hash(vUv * 1024.0 + fract(uTime * 13.7)) - 0.5;
      col += g * uGrain * (0.35 + 0.65 * (1.0 - smoothstep(0.0, 0.6, l))) * max(l, 0.04) * 4.0;
      col += uFlash;
      gl_FragColor = vec4(col, 1.0);
    }`,
};

export class Post {
  readonly composer: EffectComposer;
  readonly gopro: ShaderPass;

  constructor(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera) {
    const target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 });
    this.composer = new EffectComposer(renderer, target);
    this.composer.addPass(new RenderPass(scene, camera));
    this.gopro = new ShaderPass(GoProShader);
    this.composer.addPass(this.gopro);
    this.composer.addPass(new OutputPass());
  }

  setSize(w: number, h: number) {
    this.composer.setSize(w, h);
    this.gopro.uniforms.uAspect.value = w / h;
  }

  render(dt: number, speedBlur: number) {
    this.gopro.uniforms.uTime.value += dt;
    this.gopro.uniforms.uSpeedBlur.value = speedBlur;
    this.composer.render(dt);
  }
}
