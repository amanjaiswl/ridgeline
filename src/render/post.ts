import * as THREE from 'three';

const VERT = /* glsl */ `varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;
const SAFE = /* glsl */ `vec3 safe(vec3 c) { c = min(c, vec3(64.0)); return vec3(c.r == c.r ? c.r : 0.0, c.g == c.g ? c.g : 0.0, c.b == c.b ? c.b : 0.0); }`;

const FINAL = /* glsl */ `
uniform sampler2D tDiffuse, tBloom;
uniform vec2 uTexel;
uniform float uTime, uDistort, uCA, uVignette, uGrain, uSpeedBlur, uSaturation, uAspect, uExposure, uBloom, uSharpen, uFade;
varying vec2 vUv;
${SAFE}
float hash(vec2 p) { p = fract(p * vec2(443.897, 441.423)); p += dot(p, p.yx + 19.19); return fract((p.x + p.y) * p.x); }
vec2 barrel(vec2 uv, float k) { vec2 d = uv - 0.5, da = d * vec2(uAspect, 1.0); return 0.5 + d * (1.0 + k * dot(da, da) / (0.25 * (uAspect * uAspect + 1.0))) / (1.0 + k); }
float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
// AgX (Troy Sobotka; polynomial fit by Benjamin Wrensch, MIT) with a touch more punch, like an action cam's vivid profile
vec3 agx(vec3 v) {
  const mat3 I = mat3(0.842479062253094, 0.0423282422610123, 0.0423756549057051, 0.0784335999999992, 0.878468636469772, 0.0784336, 0.0792237451477643, 0.0791661274605434, 0.879142973793104);
  const mat3 O = mat3(1.19687900512017, -0.0528968517574562, -0.0529716355144438, -0.0980208811401368, 1.15190312990417, -0.0980434501171241, -0.0990297440797205, -0.0989611768448433, 1.15107367264116);
  v = clamp(log2(max(I * v, 1e-10)), -12.47393, 4.026069); v = (v + 12.47393) / 16.5;
  vec3 x2 = v * v, x4 = x2 * x2;
  v = 15.5 * x4 * x2 - 40.14 * x4 * v + 31.96 * x4 - 6.868 * x2 * v + 0.4298 * x2 + 0.1191 * v - 0.00232;
  float l = luma(v);
  v = pow(max(v, 0.0), vec3(1.28)) * vec3(1.03, 1.0, 0.97);
  v = l + uSaturation * (v - l);
  return max(O * v, 0.0);
}
void main() {
  vec2 uv = barrel(vUv, uDistort), d = uv - 0.5;
  float r = length(d * vec2(uAspect, 1.0)) / length(vec2(uAspect, 1.0) * 0.5);
  vec3 col = safe(texture2D(tDiffuse, uv).rgb);
  // the lens: a little lateral colour fringing toward the corners, contrast-adaptive sharpening in the middle
  if (r > 0.6) { vec2 ca = d * uCA * r * r * 3.0; col.r = safe(texture2D(tDiffuse, uv + ca).rgb).r; col.b = safe(texture2D(tDiffuse, uv - ca).rgb).b; }
  {
    vec3 a = safe(texture2D(tDiffuse, uv + vec2(uTexel.x, 0.0)).rgb), b = safe(texture2D(tDiffuse, uv - vec2(uTexel.x, 0.0)).rgb);
    vec3 c = safe(texture2D(tDiffuse, uv + vec2(0.0, uTexel.y)).rgb), e = safe(texture2D(tDiffuse, uv - vec2(0.0, uTexel.y)).rgb);
    float lc = luma(col), lo = min(lc, min(min(luma(a), luma(b)), min(luma(c), luma(e)))), hi = max(lc, max(max(luma(a), luma(b)), max(luma(c), luma(e))));
    float edge = (hi - lo) / (hi + 0.05);
    vec3 avg = (a + b + c + e) * 0.25;
    col = max(mix(col + (col - avg) * uSharpen * (1.0 - edge), (col + avg) * 0.5, smoothstep(0.55, 0.9, edge)), 0.0); // sharpen texture, soften jaggies
  }
  float sp = smoothstep(0.5, 1.0, r) * uSpeedBlur;
  if (sp > 0.01) {
    float j = hash(gl_FragCoord.xy + fract(uTime) * 61.0);
    vec3 acc = col;
    for (int i = 0; i < 5; i++) acc += safe(texture2D(tDiffuse, uv - d * sp * 0.075 * (float(i) + j) / 5.0).rgb);
    col = acc / 6.0;
  }
  col += texture2D(tBloom, uv).rgb * uBloom;           // veiling glare: bright sky spills over dark edges
  col *= uExposure * mix(1.0, smoothstep(1.3, 0.3, r), uVignette);
  col = agx(col);
  float l = luma(col);
  col += (hash(gl_FragCoord.xy + fract(uTime * 7.3) * 91.0) - 0.5) * uGrain * (1.0 - 0.6 * l);
  gl_FragColor = vec4(pow(clamp(col, 0.0, 1.0), vec3(1.0)) * uFade, 1.0);
}`;

/** Scene → HDR target (adaptive size) → small blurred glare → one combined lens/tone pass to the screen. */
export class Post {
  readonly uniforms = {
    tDiffuse: { value: null as THREE.Texture | null }, tBloom: { value: null as THREE.Texture | null }, uTexel: { value: new THREE.Vector2() },
    uTime: { value: 0 }, uDistort: { value: 0.2 }, uCA: { value: 0.0016 }, uVignette: { value: 0.38 }, uGrain: { value: 0.022 }, uSpeedBlur: { value: 0 },
    uSaturation: { value: 1.12 }, uAspect: { value: 1.6 }, uExposure: { value: 1.25 }, uBloom: { value: 0.07 }, uSharpen: { value: 0.55 }, uFade: { value: 1 },
  };
  private target!: THREE.WebGLRenderTarget;
  private small: THREE.WebGLRenderTarget[] = [];
  private quadScene = new THREE.Scene();
  private quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
  private final: THREE.ShaderMaterial;
  private down: THREE.ShaderMaterial;
  private blur: THREE.ShaderMaterial;
  private w = 0; private h = 0;

  constructor(private renderer: THREE.WebGLRenderer, private samples: number) {
    const opts = { depthTest: false, depthWrite: false, toneMapped: false, vertexShader: VERT };
    this.final = new THREE.ShaderMaterial({ ...opts, uniforms: this.uniforms, fragmentShader: FINAL });
    this.down = new THREE.ShaderMaterial({ ...opts, uniforms: { t: { value: null }, px: { value: new THREE.Vector2() } }, fragmentShader: `uniform sampler2D t; uniform vec2 px; varying vec2 vUv; ${SAFE}
      void main() { vec3 c = vec3(0.0); for (int i = 0; i < 4; i++) c += min(safe(texture2D(t, vUv + px * (vec2(i & 1, i >> 1) * 2.0 - 1.0)).rgb), vec3(12.0)); gl_FragColor = vec4(c * 0.25, 1.0); }` });
    this.blur = new THREE.ShaderMaterial({ ...opts, uniforms: { t: { value: null }, dir: { value: new THREE.Vector2() } }, fragmentShader: `uniform sampler2D t; uniform vec2 dir; varying vec2 vUv;
      void main() { vec3 c = texture2D(t, vUv).rgb * 0.2; float w = 0.2; for (int i = 1; i <= 6; i++) { float f = float(i), g = 0.2 * exp(-f * f / 16.0); c += (texture2D(t, vUv + dir * f * 1.6).rgb + texture2D(t, vUv - dir * f * 1.6).rgb) * g; w += 2.0 * g; } gl_FragColor = vec4(c / w, 1.0); }` });
    this.quad.frustumCulled = false;
    this.quadScene.add(this.quad);
  }

  /** Size of the 3D render (not the canvas). */
  setSize(w: number, h: number, samples = this.samples) {
    w = Math.max(2, Math.round(w)); h = Math.max(2, Math.round(h));
    if (w === this.w && h === this.h && samples === this.samples) return;
    this.w = w; this.h = h; this.samples = samples;
    this.target?.dispose();
    // packed floats: half the bandwidth of RGBA16F, which is what integrated GPUs run out of first
    this.target = new THREE.WebGLRenderTarget(w, h, { format: THREE.RGBFormat, type: THREE.UnsignedInt101111Type, internalFormat: 'R11F_G11F_B10F', samples, generateMipmaps: false });
    this.small.forEach(s => s.dispose());
    this.small = [0, 1].map(() => new THREE.WebGLRenderTarget(Math.max(2, w >> 3), Math.max(2, h >> 3), { format: THREE.RGBFormat, type: THREE.UnsignedInt101111Type, internalFormat: 'R11F_G11F_B10F', depthBuffer: false }));
    this.uniforms.uTexel.value.set(1 / w, 1 / h);
    this.uniforms.uAspect.value = w / h;
  }

  private pass(m: THREE.Material, to: THREE.WebGLRenderTarget | null) { this.quad.material = m; this.renderer.setRenderTarget(to); this.renderer.render(this.quadScene, this.quadCam); }

  get sceneTarget() { return this.target; }

  render(scene: THREE.Scene, camera: THREE.Camera, dt: number, speedBlur: number) {
    const u = this.uniforms, shadows = this.renderer.shadowMap;
    u.uTime.value = (u.uTime.value + dt) % 100; u.uSpeedBlur.value = speedBlur;
    this.renderer.setRenderTarget(this.target);
    this.renderer.render(scene, camera);
    const auto = shadows.autoUpdate; shadows.autoUpdate = false;
    this.down.uniforms.t.value = this.target.texture; this.down.uniforms.px.value.set(2 / this.w, 2 / this.h);
    this.pass(this.down, this.small[0]);
    this.blur.uniforms.t.value = this.small[0].texture; this.blur.uniforms.dir.value.set(8 / this.w, 0);
    this.pass(this.blur, this.small[1]);
    this.blur.uniforms.t.value = this.small[1].texture; this.blur.uniforms.dir.value.set(0, 8 / this.h);
    this.pass(this.blur, this.small[0]);
    u.tDiffuse.value = this.target.texture; u.tBloom.value = this.small[0].texture;
    this.pass(this.final, null);
    shadows.autoUpdate = auto;
  }
}
