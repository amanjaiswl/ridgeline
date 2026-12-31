import * as THREE from 'three';

/** Sunlit dust kicked up by the tyres, plus motes hanging in the air: they make speed and light visible. */
export class Dust {
  readonly points: THREE.Points;
  private pos: Float32Array; private vel: Float32Array; private life: Float32Array; private data: Float32Array;
  private next = 0; private carry = 0;
  constructor(private n = 420, sunDir: THREE.Vector3) {
    this.pos = new Float32Array(n * 3); this.vel = new Float32Array(n * 3); this.life = new Float32Array(n * 2); this.data = new Float32Array(n * 3);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aData', new THREE.BufferAttribute(this.data, 3).setUsage(THREE.DynamicDrawUsage)); // size, alpha, seed
    this.points = new THREE.Points(g, new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, toneMapped: false,
      uniforms: { uSun: { value: sunDir }, uH: { value: 800 } },
      vertexShader: `attribute vec3 aData; uniform float uH; uniform vec3 uSun; varying float vA; varying float vS; varying float vGlow;
void main() { vec4 mv = modelViewMatrix * vec4(position, 1.0); gl_Position = projectionMatrix * mv; float z = max(-mv.z, 0.05);
  gl_PointSize = min(aData.x * projectionMatrix[1][1] * 0.5 * uH / z, uH * 0.35);
  vA = aData.y * smoothstep(0.25, 1.3, z); vS = aData.z; vGlow = pow(max(dot(normalize(position - cameraPosition), uSun), 0.0), 3.0); }`,
      fragmentShader: `varying float vA; varying float vS; varying float vGlow;
float h(vec2 p) { return fract(sin(dot(p, vec2(12.99, 78.23))) * 43758.5); }
float n(vec2 p) { vec2 i = floor(p), f = fract(p); f = f*f*(3.0-2.0*f); return mix(mix(h(i), h(i+vec2(1,0)), f.x), mix(h(i+vec2(0,1)), h(i+vec2(1,1)), f.x), f.y); }
void main() { vec2 q = gl_PointCoord - 0.5; float r = length(q) * 2.0; float t = n(q * 5.0 + vS * 40.0) * 0.65 + n(q * 11.0 + vS * 90.0) * 0.35;
  float a = smoothstep(1.0, 0.1, r + (t - 0.5) * 0.7) * vA; if (a < 0.004) discard;
  gl_FragColor = vec4(mix(vec3(0.44, 0.29, 0.20), vec3(1.5, 0.95, 0.60), 0.25 + 0.75 * vGlow) * (0.8 + 0.4 * t), a); }`,
    }));
    this.points.frustumCulled = false; this.points.renderOrder = 5;
  }

  emit(p: THREE.Vector3, v: THREE.Vector3, spread: number, size: number, alpha: number, life: number) {
    const i = this.next; this.next = (i + 1) % this.n;
    const r = () => Math.random() - 0.5;
    this.pos.set([p.x + r() * 0.15, p.y + 0.05, p.z + r() * 0.15], i * 3);
    this.vel.set([v.x + r() * spread, v.y + Math.random() * spread * 0.6, v.z + r() * spread], i * 3);
    this.life[i * 2] = life; this.life[i * 2 + 1] = life;
    this.data.set([size, alpha, Math.random()], i * 3);
  }

  /** Continuous roost from a wheel: `rate` particles per second. */
  roost(dt: number, rate: number, at: THREE.Vector3, vel: THREE.Vector3, size: number, alpha: number) {
    this.carry += rate * dt;
    while (this.carry > 1) { this.carry--; this.emit(at, this.tmp.copy(vel).multiplyScalar(0.12).setY(0.35), 1.1, size, alpha, 1.1 + Math.random() * 0.9); }
  }
  burst(at: THREE.Vector3, vel: THREE.Vector3, k: number) {
    for (let i = 0; i < 10 + k * 22; i++) this.emit(at, this.tmp.copy(vel).multiplyScalar(0.25 + Math.random() * 0.25).setY(0.3), 3.2 + k * 2, 0.35 + Math.random() * 0.5, 0.17, 1.0 + Math.random());
  }
  private tmp = new THREE.Vector3();

  update(dt: number, viewportH: number) {
    (this.points.material as THREE.ShaderMaterial).uniforms.uH.value = viewportH;
    for (let i = 0; i < this.n; i++) {
      const l = this.life[i * 2]; if (l <= 0) { this.data[i * 3 + 1] = 0; continue; }
      const drag = Math.exp(-dt * 2.2);
      this.vel[i * 3] = (this.vel[i * 3] - 0.5) * drag + 0.5; this.vel[i * 3 + 1] = this.vel[i * 3 + 1] * drag + 0.12 * dt; this.vel[i * 3 + 2] *= drag; // light breeze
      for (let k = 0; k < 3; k++) this.pos[i * 3 + k] += this.vel[i * 3 + k] * dt;
      this.data[i * 3] += dt * 0.75;                                   // clouds swell…
      this.data[i * 3 + 1] *= Math.exp(-dt * (1.2 + 1.2 / this.life[i * 2 + 1])); // …and thin out
      this.life[i * 2] = l - dt;
      if (l - dt <= 0) this.data[i * 3 + 1] = 0;
    }
    for (const a of ['position', 'aData']) this.points.geometry.attributes[a].needsUpdate = true;
  }
  clear() { this.life.fill(0); }
}
