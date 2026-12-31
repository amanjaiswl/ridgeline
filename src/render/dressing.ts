import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { mulberry32 } from '../core/noise';
import { Course } from '../terrain/course';
import { windUniform } from './props';

/** Everything people brought to the mountain: start gate, finish arch, checkpoint flags, lip markers — and ravens. */
export class Dressing {
  readonly group = new THREE.Group();
  private birds: { root: THREE.Group; l: THREE.Object3D; r: THREE.Object3D; a: number; rad: number; h: number; sp: number }[] = [];
  private items: { o: THREE.Object3D; x: number; z: number }[] = [];

  constructor(course: Course) {
    const metal = new THREE.MeshStandardMaterial({ color: 0x2a2b2e, roughness: 0.45, metalness: 0.7 });
    const wood = new THREE.MeshLambertMaterial({ color: 0x7d5a3c });
    const cloth = (map: THREE.Texture) => {
      const m = new THREE.MeshLambertMaterial({ map, side: THREE.DoubleSide });
      m.onBeforeCompile = s => {
        s.uniforms.uWind = windUniform;
        s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nuniform float uWind;').replace('#include <begin_vertex>',
          '#include <begin_vertex>\nfloat fl = sin(uv.x * 7.0 - uWind * 6.0 + position.y * 2.0) * 0.05 + sin(uv.x * 13.0 - uWind * 9.0) * 0.02; transformed.z += fl * smoothstep(0.0, 0.25, uv.x) * mix(1.0, 0.35, step(2.0, abs(position.x) + abs(position.y) * 0.0));');
      };
      return m;
    };
    const at = (s: number, build: (g: THREE.Group, half: number) => void) => {
      const g = new THREE.Group();
      g.position.set(course.xAt(s), course.yAt(s), course.zAt(s)); g.rotation.y = -course.headingAt(s);
      build(g, course.params(s).width * 0.5);
      g.traverse(o => { if ((o as THREE.Mesh).isMesh) o.castShadow = o.receiveShadow = true; });
      g.updateMatrixWorld(true); g.traverse(o => (o.matrixAutoUpdate = false));
      this.group.add(g); this.items.push({ o: g, x: g.position.x, z: g.position.z });
    };
    const pole = (g: THREE.Group, x: number, h: number, r: number, m: THREE.Material, z = 0) => { const p = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.8, r, h + 2, 8), m); p.position.set(x, h / 2 - 1, z); g.add(p); };

    const arch = (label: string, sub: string) => (g: THREE.Group, half: number) => {
      const W = half + 0.7, H = 3.7;
      for (const x of [-W, W]) for (const z of [-0.22, 0.22]) pole(g, x, H, 0.035, metal, z);
      const rungs: THREE.BufferGeometry[] = [];
      for (const x of [-W, W]) for (let y = 0.2; y < H; y += 0.45) rungs.push(new THREE.CylinderGeometry(0.014, 0.014, 0.62, 5).rotateX(0.78).translate(x, y, 0));
      for (const z of [-0.22, 0.22]) for (const y of [H, H - 0.95]) rungs.push(new THREE.CylinderGeometry(0.03, 0.03, 2 * W, 8).rotateZ(Math.PI / 2).translate(0, y, z));
      g.add(new THREE.Mesh(mergeGeometries(rungs)!, metal));
      const b = new THREE.Mesh(new THREE.PlaneGeometry(2 * W, 0.95), new THREE.MeshLambertMaterial({ map: banner(label, sub, (2 * W) / 0.95), side: THREE.DoubleSide }));
      b.position.set(0, H - 0.475, 0.26); g.add(b);
    };
    at(course.startS + 3.2, arch('RIDGELINE', 'START'));
    at(course.finishS, arch('FINISH', 'CANYON FLOOR'));

    const flagTex = [flag('#d8541f'), flag('#ece5d6')].map(cloth);
    const feather = (x: number, m: THREE.Material) => (g: THREE.Group) => {
      pole(g, x, 2.5, 0.018, metal);
      const f = new THREE.Mesh(new THREE.PlaneGeometry(0.62, 1.7, 8, 6).translate(0.31, 0, 0), m); f.position.set(x, 1.6, 0); f.rotation.y = 0.5; g.add(f);
    };
    course.checkpoints.forEach((s, i) => at(s, (g, half) => { feather(-half - 0.35, flagTex[0])(g); feather(half + 0.35, flagTex[0])(g); void i; }));
    // builders' markers: pale flags at the take-off so a blind lip can be read at speed, orange stakes on the run-in
    for (const j of course.jumps) {
      at(j.sLip - 0.4, (g, half) => { feather(-half - 0.15, flagTex[1])(g); feather(half + 0.15, flagTex[1])(g); });
      for (const d of [34, 22, 12]) at(j.sLip - d, (g, half) => {
        for (const s of [-1, 1]) { pole(g, s * (half + 0.2), 0.75, 0.028, wood); const t = new THREE.Mesh(new THREE.CylinderGeometry(0.031, 0.031, 0.16, 8), flagTexPlain); t.position.set(s * (half + 0.2), 0.68, 0); g.add(t); }
      });
    }

    // ravens riding the ridge lift
    const black = new THREE.MeshLambertMaterial({ color: 0x0b0b0d, side: THREE.DoubleSide });
    const wing = new THREE.BufferGeometry();
    wing.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, -0.12, 0.34, 0.02, -0.16, 0, 0, 0.12, 0.34, 0.02, -0.16, 0.30, 0.02, 0.1, 0, 0, 0.12, 0.34, 0.02, -0.16, 0.66, 0, 0.02, 0.30, 0.02, 0.1], 3)); wing.computeVertexNormals();
    const rnd = mulberry32(4);
    for (let i = 0; i < 6; i++) {
      const root = new THREE.Group(), body = new THREE.Mesh(new THREE.SphereGeometry(0.09, 8, 6).scale(1, 0.8, 3), black), l = new THREE.Mesh(wing, black), r = new THREE.Mesh(wing, black);
      l.scale.x = -1; root.add(body, l, r); root.scale.setScalar(1.25);
      this.group.add(root);
      this.birds.push({ root, l, r, a: rnd() * 6.28, rad: 22 + rnd() * 40, h: 9 + rnd() * 22, sp: 0.16 + rnd() * 0.12 });
    }
  }

  update(dt: number, t: number, p: THREE.Vector3) {
    windUniform.value = t;
    for (const i of this.items) i.o.visible = Math.hypot(i.x - p.x, i.z - p.z) < 260;
    for (const b of this.birds) {
      b.a += dt * b.sp;
      const cx = Math.round(p.x / 220) * 220 + 30, cz = Math.round(p.z / 220) * 220 - 40;
      b.root.position.set(cx + Math.cos(b.a) * b.rad, damped(b, p.y + b.h, dt), cz + Math.sin(b.a) * b.rad);
      b.root.rotation.set(0, -b.a + Math.PI, 0.35);
      const flap = Math.sin(t * 9 + b.rad) * 0.5 * Math.max(0, Math.sin(t * 0.6 + b.rad * 3)) + 0.12;
      b.l.rotation.z = -flap; b.r.rotation.z = flap;
    }
  }
}
const flagTexPlain = new THREE.MeshLambertMaterial({ color: 0xd8541f });
function damped(b: { root: THREE.Group }, y: number, dt: number) { const c = b.root.position.y; return Math.abs(c - y) > 60 ? y : c + (y - c) * Math.min(1, dt * 0.4); }

function canvasTex(w: number, h: number, draw: (c: CanvasRenderingContext2D) => void) {
  const cv = document.createElement('canvas'); cv.width = w; cv.height = h; draw(cv.getContext('2d')!);
  const t = new THREE.CanvasTexture(cv); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8; return t;
}
/** faded by sun and dust like cloth that lives outside */
function weather(c: CanvasRenderingContext2D, w: number, h: number) {
  const r = mulberry32(9);
  for (let i = 0; i < 500; i++) { c.fillStyle = `rgba(${150 + r() * 40},${105 + r() * 30},${75 + r() * 20},${r() * 0.07})`; c.beginPath(); c.ellipse(r() * w, h * (0.3 + r() * 0.7), 4 + r() * 60, 2 + r() * 14, 0, 0, 7); c.fill(); }
}
function banner(label: string, sub: string, aspect: number) {
  return canvasTex(1024, Math.round(1024 / aspect), c => {
    const h = c.canvas.height;
    c.fillStyle = '#e9e1d0'; c.fillRect(0, 0, 1024, h);
    c.fillStyle = '#cf4f1d'; c.fillRect(0, 0, 1024, h * 0.1); c.fillRect(0, h * 0.9, 1024, h * 0.1);
    c.fillStyle = '#1d1a18'; c.textBaseline = 'middle'; c.textAlign = 'center';
    c.font = `700 ${h * 0.62}px "Barlow Condensed", sans-serif`; c.fillText(label, 512, h * 0.47, 760);
    c.font = `600 ${h * 0.13}px "Barlow Condensed", sans-serif`; c.fillText(sub, 512, h * 0.81);
    for (const x of [90, 934]) { c.beginPath(); c.moveTo(x - 58, h * 0.72); c.lineTo(x - 16, h * 0.3); c.lineTo(x + 4, h * 0.5); c.lineTo(x + 20, h * 0.36); c.lineTo(x + 58, h * 0.72); c.fill(); }
    weather(c, 1024, h);
  });
}
function flag(color: string) {
  return canvasTex(128, 352, c => {
    c.fillStyle = color; c.fillRect(0, 0, 128, 352);
    c.fillStyle = color === '#d8541f' ? '#f1e9d8' : '#1d1a18';
    c.beginPath(); c.moveTo(18, 210); c.lineTo(52, 140); c.lineTo(68, 170); c.lineTo(80, 150); c.lineTo(110, 210); c.fill();
    weather(c, 128, 352);
  });
}
