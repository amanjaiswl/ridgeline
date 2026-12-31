import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { damp } from '../core/math';
import { mulberry32 } from '../core/noise';
import { P } from '../physics/params';
import { blob, Blob, sculpt } from './sdfMesh';

type RGB = [number, number, number];
const GLOVE: RGB = [0.030, 0.024, 0.019], PALM: RGB = [0.16, 0.15, 0.135], ACCENT: RGB = [0.10, 0.095, 0.085];
const JERSEY: RGB = [0.30, 0.275, 0.235], TRIM: RGB = [0.20, 0.055, 0.02], SHORTS: RGB = [0.050, 0.043, 0.037], SKIN: RGB = [0.36, 0.19, 0.12];
const SHELL: RGB = [0.24, 0.062, 0.022], SHELL_TRIM: RGB = [0.30, 0.275, 0.235], SHOE: RGB = [0.036, 0.031, 0.028];

const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
const UP = V(0, 1, 0);

/** Limb segments of the rider; each is one mesh running from joint (y=0) to joint (y=length). */
export const LIMBS = ['torso', 'head', 'uarmL', 'uarmR', 'farmL', 'farmR', 'thighL', 'thighR', 'shinL', 'shinR'] as const;
export type Limb = (typeof LIMBS)[number];
export const LIMB_LEN: Record<Limb, number> = { torso: 0.5, head: 0.24, uarmL: 0.29, uarmR: 0.29, farmL: 0.27, farmR: 0.27, thighL: 0.44, thighR: 0.44, shinL: 0.44, shinR: 0.44 };

/**
 * Bike and rider. In first person you see the cockpit, your hands and arms; the rest of the body still casts its
 * shadow on the trail. In third person (crash, title, chase view) everything is drawn.
 */
export class Viewmodel {
  readonly root = new THREE.Group();     // bike frame space
  readonly limbs = {} as Record<Limb, THREE.Mesh>;
  readonly rider = new THREE.Group();    // world space (limbs may be driven by the ragdoll)
  /** ragdoll owns the limbs */
  /** The ragdoll owns the limbs: gloves come off the bars with the forearms, and go back on respawn. */
  private _detached = false;
  private gripPose: { p: THREE.Vector3; q: THREE.Quaternion }[] = [];
  get detached() { return this._detached; }
  set detached(on: boolean) {
    if (on === this._detached) return;
    this._detached = on;
    this.hands.forEach((h, i) => {
      if (on) { this.gripPose[i] = { p: h.position.clone(), q: h.quaternion.clone() }; this.limbs[i ? 'farmR' : 'farmL'].attach(h); }
      else { this.steer.add(h); h.position.copy(this.gripPose[i].p); h.quaternion.copy(this.gripPose[i].q); h.scale.setScalar(1); }
    });
  }
  private steer = new THREE.Group();     // rotates about the head-tube axis
  private lowers = new THREE.Group();    // slides with fork compression
  private wheel = new THREE.Group();
  private rear = new THREE.Group();
  private rearWheel = new THREE.Group();
  private cranks = new THREE.Group();
  private hands: THREE.Mesh[] = [];
  private levers: THREE.Object3D[] = [];
  private axis: THREE.Vector3;
  private headTube = V(0, 0.03, -0.42); // front axle lands ≈ on the physics wheel
  private bodyMat: THREE.MeshStandardMaterial;
  private ghost = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, fog: false });
  private computer: { ctx: CanvasRenderingContext2D; tex: THREE.CanvasTexture; shown: string };
  private barY: number; private barZ: number;
  private crankAngle = 0.4;
  private pedalling = 0;

  constructor() {
    const ha = THREE.MathUtils.degToRad(P.headAngleDeg);
    this.axis = V(0, Math.sin(ha), Math.cos(ha)).normalize(); // up and back (local +z is backwards)
    this.barY = this.axis.y * 0.12 + 0.035; this.barZ = this.axis.z * 0.12 - 0.05;

    const M = (o: THREE.MeshStandardMaterialParameters) => new THREE.MeshStandardMaterial(o);
    const carbon = M({ color: 0x141416, roughness: 0.42, metalness: 0.25 });
    const alloy = M({ color: 0x37383c, roughness: 0.36, metalness: 0.85 });
    const steel = M({ color: 0x9a9a9c, roughness: 0.28, metalness: 0.95 });
    const gold = M({ color: 0xa9782a, roughness: 0.2, metalness: 0.9 });
    const rubber = M({ color: 0x17181a, roughness: 0.92 });
    const dusty = M({ color: 0x3a2c24, roughness: 1 });
    const paint = M({ color: 0xb9b2a2, roughness: 0.38, metalness: 0.15 });
    const fork = M({ color: 0x1b1c1f, roughness: 0.34, metalness: 0.3 });
    this.bodyMat = M({ vertexColors: true, roughness: 0.88 });
    this.bodyMat.normalMap = weaveNormal(); this.bodyMat.normalScale.set(0.22, 0.22);

    const tube = (mat: THREE.Material, a: THREE.Vector3, b: THREE.Vector3, r1: number, r2 = r1, seg = 14, sx = 1) => {
      const m = new THREE.Mesh(new THREE.CylinderGeometry(r2, r1, a.distanceTo(b), seg), mat);
      m.position.copy(a).add(b).multiplyScalar(0.5);
      m.quaternion.setFromUnitVectors(UP, b.clone().sub(a).normalize());
      m.scale.x = sx;
      return m;
    };
    const hose = (mat: THREE.Material, pts: THREE.Vector3[], r: number) => new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 24, r, 7), mat);

    // ---------- frame ----------
    const HT = this.headTube, BB = V(0, -0.60, 0.15), SEAT = V(0, -0.02, 0.33), AXLE = V(0, P.wheelRadius - P.comHeight, P.wheelbase - P.comToFront);
    const htTop = HT.clone().addScaledVector(this.axis, 0.06), htBot = HT.clone().addScaledVector(this.axis, -0.075);
    const seatTube = V(0, -0.27, 0.235), rocker = V(0, -0.33, 0.12);
    this.root.add(
      tube(paint, htBot, htTop, 0.033, 0.029, 18),
      tube(paint, htTop.clone().addScaledVector(this.axis, -0.035), seatTube, 0.028, 0.02, 14, 0.85),
      tube(paint, htBot.clone().addScaledVector(this.axis, 0.03), BB, 0.036, 0.042, 14, 0.85),
      tube(paint, BB, seatTube, 0.026, 0.02),
      tube(steel, seatTube, SEAT, 0.0135),
      tube(rubber, rocker, V(0, -0.46, 0.02), 0.024, 0.02),          // shock
      tube(gold, rocker, seatTube, 0.009),
    );
    const saddle = new THREE.Mesh(sculpt([blob(0, 0, -0.13, 0, 0.004, 0.02, 0.014, 0.024, SHOE), blob(0, 0.004, 0.02, -0.045, 0.012, 0.12, 0.024, 0.026, SHOE), blob(0, 0.004, 0.02, 0.045, 0.012, 0.12, 0.024, 0.026, SHOE)], 0.011, 0.03), this.bodyMat);
    saddle.position.copy(SEAT); this.root.add(saddle);
    for (const s of [-1, 1]) {
      const ax = AXLE.clone().setX(s * 0.07);
      this.rear.add(tube(paint, BB.clone().add(V(s * 0.035, 0.03, 0.03)), ax, 0.016, 0.012), tube(paint, rocker.clone().setX(s * 0.03), ax, 0.011, 0.009));
    }
    this.rearWheel.position.copy(AXLE);
    this.rearWheel.add(wheelMesh(rubber, dusty, alloy, steel));
    this.rear.add(this.rearWheel);
    const cogs = [0.082, 0.071, 0.061, 0.052, 0.044, 0.037, 0.03, 0.024].map((r, i) => new THREE.CylinderGeometry(r, r, 0.0018, 28).translate(0, i * 0.0044, 0));
    const cassette = new THREE.Mesh(mergeGeometries(cogs)!, steel); cassette.rotation.z = -Math.PI / 2; cassette.position.copy(AXLE).setX(0.032); this.rear.add(cassette);
    this.root.add(this.rear);
    this.cranks.position.copy(BB);
    for (const s of [-1, 1]) {
      this.cranks.add(tube(alloy, V(s * 0.065, 0, 0), V(s * 0.082, 0, s * 0.17), 0.013, 0.011));
      const ped = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.016, 0.1), carbon); ped.name = 'pedal'; ped.position.set(s * 0.14, 0, s * 0.17); this.cranks.add(ped);
    }
    const ring = new THREE.Mesh(new THREE.CylinderGeometry(0.066, 0.066, 0.004, 32), carbon); ring.rotation.z = Math.PI / 2; ring.position.x = 0.05; this.cranks.add(ring);
    this.root.add(this.cranks);

    // ---------- cockpit (steered) ----------
    this.steer.position.copy(HT);
    this.root.add(this.steer);
    const { barY, barZ } = this;
    const stemBase = this.axis.clone().multiplyScalar(0.095);
    this.steer.add(tube(alloy, this.axis.clone().multiplyScalar(0.06), this.axis.clone().multiplyScalar(0.125), 0.02, 0.02, 18));
    const stem = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.036, 0.062), alloy); stem.position.set(0, (stemBase.y + barY) / 2, (stemBase.z + barZ) / 2); stem.rotation.x = -0.2; this.steer.add(stem);
    const clamp = new THREE.Mesh(new THREE.CylinderGeometry(0.0245, 0.0245, 0.05, 20), alloy); clamp.rotation.z = Math.PI / 2; clamp.position.set(0, barY, barZ); this.steer.add(clamp);
    for (const [x, y] of [[-0.016, 0.013], [0.016, 0.013], [-0.016, -0.013], [0.016, -0.013]]) { const b = new THREE.Mesh(new THREE.CylinderGeometry(0.0032, 0.0032, 0.004, 8), steel); b.rotation.x = Math.PI / 2; b.position.set(x, barY + y, barZ - 0.0245); this.steer.add(b); }
    // riser bar: flat clamp area, bends, upsweep and backsweep
    const barPts = [-0.39, -0.24, -0.11, -0.045, 0, 0.045, 0.11, 0.24, 0.39].map(x => { const a = Math.max(0, Math.abs(x) - 0.045), r = Math.min(1, a / 0.085); return V(x, barY + 0.024 * r + a * 0.05, barZ + Math.max(0, a - 0.06) * 0.13); });
    const barCurve = new THREE.CatmullRomCurve3(barPts, false, 'centripetal');
    this.steer.add(new THREE.Mesh(new THREE.TubeGeometry(barCurve, 60, 0.0135, 12), carbon));

    // ride computer on the stem: the real speed, where a rider would actually look for it
    const cv = document.createElement('canvas'); cv.width = 160; cv.height = 208;
    const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 4;
    this.computer = { ctx: cv.getContext('2d')!, tex, shown: '' };
    const comp = new THREE.Group(); comp.position.set(0, barY + 0.036, barZ + 0.012); comp.rotation.x = 0.55;
    comp.add(new THREE.Mesh(new THREE.BoxGeometry(0.048, 0.011, 0.066), carbon));
    const scr = new THREE.Mesh(new THREE.PlaneGeometry(0.041, 0.054), new THREE.MeshStandardMaterial({ map: tex, emissiveMap: tex, emissive: 0xffffff, emissiveIntensity: 0.04, roughness: 0.25 })); scr.rotation.x = -Math.PI / 2; scr.position.y = 0.0062; comp.add(scr);
    this.steer.add(comp);

    const handGeo = [-1, 1].map(s => handGeometry(s));
    [-1, 1].forEach((s, i) => {
      const g = barCurve.getPointAt(s < 0 ? 0.075 : 0.925), inner = barCurve.getPointAt(s < 0 ? 0.22 : 0.78);
      const dir = barCurve.getTangentAt(s < 0 ? 0.075 : 0.925).multiplyScalar(s);
      const grip = new THREE.Mesh(gripGeometry(), rubber); grip.position.copy(g); grip.quaternion.setFromUnitVectors(UP, dir); this.steer.add(grip);
      const hand = new THREE.Mesh(handGeo[i], this.bodyMat); hand.position.copy(g); hand.quaternion.setFromUnitVectors(V(1, 0, 0), dir.clone().multiplyScalar(s)); this.steer.add(hand); this.hands.push(hand);
      // brake: clamp, master cylinder, curved blade under the index finger
      const br = new THREE.Group(); br.position.copy(inner); this.steer.add(br);
      const cl = new THREE.Mesh(new THREE.CylinderGeometry(0.019, 0.019, 0.013, 16), carbon); cl.rotation.z = Math.PI / 2; br.add(cl);
      br.add(tube(carbon, V(s * -0.028, 0.002, -0.026), V(s * 0.03, -0.002, -0.034), 0.0105, 0.0085));
      const lever = new THREE.Group(); lever.position.set(s * 0.022, -0.004, -0.034);
      lever.add(hose(alloy, [V(0, 0, 0), V(s * 0.03, -0.002, -0.022), V(s * 0.065, -0.004, -0.026), V(s * 0.098, -0.004, -0.018)], 0.0046));
      br.add(lever); this.levers.push(lever);
      this.steer.add(hose(rubber, [inner.clone().add(V(s * -0.03, 0.002, -0.027)), V(s * 0.10, barY + 0.045, barZ - 0.085), V(s * 0.035, barY - 0.02, barZ - 0.10), V(s * 0.02, -0.06, -0.075)], 0.0026));
    });

    // ---------- fork & front wheel ----------
    const down = this.axis.clone().negate();
    const crown = new THREE.Mesh(sculpt([blob(-0.088, 0, 0, 0.088, 0, 0, 0.026, 0.026, SHOE), blob(0, 0, 0, 0, 0.03, 0.012, 0.03, 0.026, SHOE)], 0.01, 0.02), fork); crown.position.copy(down).multiplyScalar(0.1); this.steer.add(crown);
    for (const s of [-1, 1]) {
      const o = V(s * 0.085, 0, 0);
      this.steer.add(tube(gold, down.clone().multiplyScalar(0.09).add(o), down.clone().multiplyScalar(0.46).add(o), 0.0185));
      this.lowers.add(tube(fork, down.clone().multiplyScalar(0.36).add(o), down.clone().multiplyScalar(0.66).add(o), 0.0255, 0.0245));
    }
    const arch = new THREE.Mesh(new THREE.TorusGeometry(0.085, 0.0115, 8, 20, Math.PI), fork); arch.quaternion.setFromUnitVectors(UP, this.axis); arch.position.copy(down).multiplyScalar(0.375).add(V(0, 0, 0.01)); this.lowers.add(arch);
    this.steer.add(this.lowers);
    this.wheel.position.copy(down).multiplyScalar(0.64);
    this.wheel.add(wheelMesh(rubber, dusty, alloy, steel));
    this.lowers.add(this.wheel);

    // ---------- rider ----------
    const geo = limbGeometries();
    for (const l of LIMBS) { const m = new THREE.Mesh(geo[l], this.bodyMat); this.limbs[l] = m; this.rider.add(m); }
    for (const g of [this.root, this.rider]) g.traverse(o => { if ((o as THREE.Mesh).isMesh) { o.castShadow = true; o.receiveShadow = true; } });
    this.setView('fp');
  }

  /** First person hides the head and body from the camera but keeps their shadow. */
  setView(v: 'fp' | 'third') {
    for (const l of LIMBS) {
      const seen = v === 'third' || l.startsWith('farm') || l.startsWith('uarm');
      this.limbs[l].material = seen ? this.bodyMat : this.ghost;
    }
  }

  setVisible(v: boolean) { this.root.visible = v; this.rider.visible = v; }

  update(dt: number, f: { pos: THREE.Vector3; quat: THREE.Quaternion; steer: number; forkComp: number; rearComp: number; frontSpin: number; rearSpin: number; crouch: number; pedal: number; brake: number; speed: number; lean: number; grounded: boolean }) {
    this.root.position.copy(f.pos); this.root.quaternion.copy(f.quat);
    this.steer.quaternion.setFromAxisAngle(this.axis, -f.steer);
    this.lowers.position.copy(this.axis).multiplyScalar(Math.min(f.forkComp, P.travelF) - P.travelF * P.sagF);
    this.wheel.rotation.x = -f.frontSpin; this.rearWheel.rotation.x = -f.rearSpin;
    this.rear.position.y = (Math.min(f.rearComp, P.travelR) - P.travelR * P.sagR) * 0.9;
    this.pedalling = damp(this.pedalling, f.pedal, 6, dt);
    // pedal strokes at a human cadence, coasting with level pedals
    if (this.pedalling > 0.1) this.crankAngle += dt * this.pedalling * Math.min(9.5, 2.5 + f.speed * 0.9);
    else { const level = Math.round(this.crankAngle / Math.PI) * Math.PI; this.crankAngle = damp(this.crankAngle, level, 5, dt); }
    this.cranks.rotation.x = -this.crankAngle;
    for (const c of this.cranks.children) if (c.name === 'pedal') c.rotation.x = this.crankAngle;
    this.levers.forEach((l, i) => l.rotation.y = (i ? 1 : -1) * -0.2 * f.brake);
    this.drawComputer(f.speed);
    if (!this.detached) this.pose(f);
  }

  private pose(f: { crouch: number; lean: number; grounded: boolean; brake: number }) {
    this.root.updateMatrixWorld(true);
    const c = f.crouch, bob = Math.sin(this.crankAngle * 2) * 0.012 * this.pedalling;
    // attack position: hips back and low, chest over the bars; the body stays more upright than the leaning bike
    const sway = -Math.sin(f.lean) * 0.06 + Math.sin(this.crankAngle) * 0.03 * this.pedalling;
    const hip = V(sway, 0.13 - c * 0.17 + bob, 0.40 + c * 0.08 + f.brake * 0.07);
    const neck = V(sway * 0.5, 0.52 - c * 0.17 + bob, 0.075 + c * 0.04 + f.brake * 0.03);
    this.place('torso', hip, neck, V(1, 0, 0));
    this.place('head', neck, neck.clone().add(V(0, 0.21, -0.10)), V(1, 0, 0));
    [-1, 1].forEach((s, i) => {
      const S = s < 0 ? 'L' : 'R';
      const wrist = this.root.worldToLocal(this.hands[i].localToWorld(V(s * 0.004, 0.042, 0.078)));
      const sh = neck.clone().add(V(s * 0.185, -0.055, 0.015));
      const elbow = ik(sh, wrist, LIMB_LEN.uarmL, LIMB_LEN.farmL, V(s * 1, 0.28 - c * 0.2, 0.12));
      this.place(`uarm${S}` as Limb, sh, elbow, V(s, 0, 0)); this.place(`farm${S}` as Limb, elbow, wrist, V(0, 1, 0));
      const a = this.crankAngle + (s < 0 ? Math.PI : 0);
      const foot = this.cranks.position.clone().add(V(s * 0.14, 0.075 + Math.sin(a) * 0.17, Math.cos(a) * 0.17 + 0.03));
      const hj = hip.clone().add(V(s * 0.09, -0.02, 0));
      const knee = ik(hj, foot, LIMB_LEN.thighL, LIMB_LEN.shinL, V(s * 0.45, 0.15, -1));
      this.place(`thigh${S}` as Limb, hj, knee, V(1, 0, 0)); this.place(`shin${S}` as Limb, knee, foot, V(1, 0, 0));
    });
  }

  /** Put a limb between two bike-space joints. `side` keeps its local x stable. */
  private place(l: Limb, a: THREE.Vector3, b: THREE.Vector3, side: THREE.Vector3) {
    const y = b.clone().sub(a), len = y.length(); y.normalize();
    const z = side.clone().cross(y).normalize(), x = y.clone().cross(z);
    const m = this.limbs[l];
    m.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, z)).premultiply(this.root.quaternion);
    m.position.copy(a).applyQuaternion(this.root.quaternion).add(this.root.position);
    m.scale.set(1, len / LIMB_LEN[l], 1);
  }

  private drawComputer(speed: number) {
    const kmh = String(Math.round(speed * 3.6));
    if (kmh === this.computer.shown) return;
    this.computer.shown = kmh;
    const c = this.computer.ctx;
    c.fillStyle = '#8f9a86'; c.fillRect(0, 0, 160, 208);
    c.fillStyle = '#14180f'; c.textAlign = 'center';
    c.font = '700 104px "Barlow Condensed", sans-serif'; c.fillText(kmh, 80, 116);
    c.font = '600 30px "Barlow Condensed", sans-serif'; c.fillText('KM/H', 80, 152); c.fillRect(16, 168, 128, 3);
    c.font = '600 26px "Barlow Condensed", sans-serif'; c.fillText('RIDGELINE', 80, 197);
    this.computer.tex.needsUpdate = true;
  }
}

/** Two-bone IK: the middle joint, bent toward `pole`. */
function ik(a: THREE.Vector3, b: THREE.Vector3, l1: number, l2: number, pole: THREE.Vector3) {
  const d = b.clone().sub(a), len = Math.min(d.length(), (l1 + l2) * 0.999); d.normalize();
  const x = (l1 * l1 - l2 * l2 + len * len) / (2 * len), h = Math.sqrt(Math.max(l1 * l1 - x * x, 0));
  const p = pole.clone().addScaledVector(d, -pole.dot(d)).normalize();
  return a.clone().addScaledVector(d, x).addScaledVector(p, h);
}

/** Gloved fist around the grip (+x = outboard for the right hand), index finger on the brake. */
function handGeometry(s: number) {
  const B: Blob[] = [];
  const X = [-0.034, -0.0115, 0.011, 0.032]; // index … little
  X.forEach((x0, i) => {
    const x = s * x0, r = [0.0112, 0.0116, 0.0112, 0.0098][i], kn = V(x, 0.027 - i * 0.0012, -0.022 + i * 0.0015);
    B.push({ a: V(x * 0.8, 0.032, 0.03), b: kn, ra: 0.0135, rb: 0.0135, color: GLOVE });
    if (i === 0) { // reaches forward to the lever blade
      const m = V(x - s * 0.004, 0.022, -0.052);
      B.push({ a: kn, b: m, ra: r, rb: r * 0.95, color: GLOVE }, { a: m, b: V(x - s * 0.006, 0.0, -0.066), ra: r * 0.95, rb: r * 0.82, color: GLOVE });
    } else {
      const p1 = V(x, 0.008, -0.034), p2 = V(x, -0.02, -0.022), p3 = V(x, -0.026, 0.0);
      B.push({ a: kn, b: p1, ra: r, rb: r, color: GLOVE }, { a: p1, b: p2, ra: r, rb: r * 0.95, color: GLOVE }, { a: p2, b: p3, ra: r * 0.95, rb: r * 0.85, color: PALM });
    }
    B.push({ a: kn.clone().add(V(0, 0.0065, 0.004)), b: kn.clone().add(V(0, 0.0055, 0.013)), ra: 0.0085, rb: 0.007, color: ACCENT }); // knuckle guard
  });
  B.push(blob(s * -0.028, 0.016, 0.03, s * -0.052, -0.004, 0.018, 0.0145, 0.0115, GLOVE), blob(s * -0.052, -0.004, 0.018, s * -0.047, -0.023, -0.002, 0.0115, 0.0095, GLOVE)); // thumb
  B.push(blob(s * -0.008, 0.031, 0.026, s * 0.002, 0.038, 0.062, 0.024, 0.0245, GLOVE), blob(s * 0.022, 0.024, 0.02, s * 0.01, 0.034, 0.056, 0.019, 0.02, GLOVE)); // back & heel of the hand
  B.push(blob(s * 0.003, 0.04, 0.066, s * 0.004, 0.0425, 0.088, 0.0265, 0.028, TRIM)); // cuff strap
  return withUv(sculpt(B, 0.0042, 0.0085));
}

function limbGeometries(): Record<Limb, THREE.BufferGeometry> {
  const L = LIMB_LEN;
  const folds = (amp: number, freq: number) => (x: number, y: number, z: number) => amp * Math.sin(y * freq + 2.5 * Math.sin(x * 40 + y * 17) + z * 26) * Math.min(1, Math.max(0, y * 8)) * Math.max(0, 1 - Math.max(0, y - 0.2) * 5);
  const farm = sculpt([
    blob(0, 0, 0, 0, 0.09, 0, 0.038, 0.042, JERSEY), blob(0, 0.09, 0, 0, 0.235, 0, 0.042, 0.0325, JERSEY), blob(0, 0.150, 0, 0, 0.158, 0, 0.0398, 0.0394, TRIM), blob(0, 0.238, 0, 0, 0.25, 0, 0.0335, 0.033, SHORTS),
  ], 0.0065, 0.014, folds(0.0036, 74));
  const uarm = sculpt([blob(0, 0, 0, 0, L.uarmL, 0, 0.066, 0.05, JERSEY), blob(0, 0.03, 0, 0, 0.12, 0.004, 0.07, 0.06, JERSEY)], 0.013, 0.03, folds(0.003, 48));
  const thigh = sculpt([blob(0, 0, 0, 0, 0.3, 0, 0.088, 0.07, SHORTS), blob(0, 0.3, 0, 0, L.thighL, 0, 0.069, 0.058, SHORTS)], 0.018, 0.04);
  const shin = sculpt([blob(0, 0, -0.01, 0, 0.09, -0.012, 0.06, 0.056, SHOE), blob(0, 0.1, 0.008, 0, 0.36, 0, 0.056, 0.037, SKIN), blob(0, 0.36, 0, 0, 0.41, 0, 0.041, 0.042, TRIM), blob(0, 0.43, 0.05, 0, 0.465, -0.13, 0.042, 0.036, SHOE)], 0.015, 0.03);
  return {
    torso: withUv(sculpt([
      blob(-0.065, 0, 0, 0.065, 0, 0, 0.102, 0.102, SHORTS), blob(0, 0.09, 0.01, 0, 0.3, 0.02, 0.135, 0.15, JERSEY),
      blob(-0.12, 0.42, 0.01, 0.12, 0.42, 0.01, 0.10, 0.10, JERSEY), blob(-0.1, 0.33, -0.01, 0.1, 0.33, -0.01, 0.12, 0.12, JERSEY), blob(0, 0.46, 0, 0, 0.54, 0, 0.06, 0.055, SKIN),
      blob(-0.03, 0.14, 0.14, 0.03, 0.36, 0.13, 0.055, 0.075, SHOE), // slim pack on the back
    ], 0.0125, 0.045)),
    head: withUv(sculpt([
      blob(0, 0.10, 0.02, 0, 0.135, -0.01, 0.122, 0.118, SHELL), blob(0, 0.03, -0.09, 0, 0.045, -0.115, 0.062, 0.052, SHELL), // shell and chin bar
      blob(-0.05, 0.10, -0.115, 0.05, 0.10, -0.115, 0.036, 0.036, [0.015, 0.02, 0.028]),                                      // goggles
      blob(-0.055, 0.20, -0.09, -0.05, 0.215, -0.19, 0.02, 0.012, ACCENT), blob(0.055, 0.20, -0.09, 0.05, 0.215, -0.19, 0.02, 0.012, ACCENT), blob(0, 0.205, -0.09, 0, 0.22, -0.2, 0.022, 0.012, ACCENT), // visor
      ...[-0.062, 0, 0.062].map(x => blob(x, 0.225 - Math.abs(x) * 0.42, -0.05, x * 0.9, 0.17 - Math.abs(x) * 0.3, 0.115, 0.017, 0.014, SHOE)), // vent channels over the crown
      blob(-0.112, 0.075, 0.05, -0.112, 0.085, -0.05, 0.016, 0.014, SHELL_TRIM), blob(0.112, 0.075, 0.05, 0.112, 0.085, -0.05, 0.016, 0.014, SHELL_TRIM),
    ], 0.012, 0.03)),
    uarmL: withUv(uarm), uarmR: uarm, farmL: withUv(farm), farmR: farm, thighL: withUv(thigh), thighR: thigh, shinL: withUv(shin), shinR: shin,
  };
}

/** Cylindrical-ish uv in metres, good enough for a cloth weave. */
function withUv(g: THREE.BufferGeometry) {
  const p = g.attributes.position, uv = new Float32Array(p.count * 2);
  for (let i = 0; i < p.count; i++) { uv[i * 2] = (p.getX(i) + p.getZ(i) * 0.9) * 45; uv[i * 2 + 1] = p.getY(i) * 45; }
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return g;
}

/** Knit normal map: without micro-texture, cloth reads as plastic. */
function weaveNormal() {
  const N = 64, d = new Uint8Array(N * N * 4), rnd = mulberry32(5);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const u = (x / N) * Math.PI * 16, v = (y / N) * Math.PI * 16, k = (y * N + x) * 4;
    d[k] = 128 + 70 * Math.cos(u) * (Math.sin(v) > 0 ? 1 : 0.4) + (rnd() - 0.5) * 50; d[k + 1] = 128 + 70 * Math.cos(v) * (Math.sin(u) > 0 ? 1 : 0.4) + (rnd() - 0.5) * 50; d[k + 2] = 220; d[k + 3] = 255;
  }
  const t = new THREE.DataTexture(d, N, N);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter; t.generateMipmaps = true; t.needsUpdate = true;
  return t;
}

function gripGeometry() {
  const parts: THREE.BufferGeometry[] = [new THREE.CylinderGeometry(0.0155, 0.0155, 0.135, 16)];
  for (let i = 0; i < 17; i++) parts.push(new THREE.CylinderGeometry(0.0168, 0.0168, 0.0042, 14).translate(0, -0.06 + i * 0.0075, 0));
  parts.push(new THREE.CylinderGeometry(0.0185, 0.0185, 0.009, 16).translate(0, 0.068, 0));
  return mergeGeometries(parts)!;
}

/** Tyre with real tread blocks, rim, hub, spokes, disc: three draw calls. */
function wheelMesh(rubber: THREE.Material, dusty: THREE.Material, alloy: THREE.Material, steel: THREE.Material) {
  const g = new THREE.Group(), R = P.wheelRadius;
  const add = (geo: THREE.BufferGeometry, m: THREE.Material) => g.add(new THREE.Mesh(geo, m));
  const ny = (geo: THREE.BufferGeometry) => geo.rotateY(Math.PI / 2);
  const knobs: THREE.BufferGeometry[] = [];
  const NK = 72;
  for (let i = 0; i < NK; i++) for (const [x, off, w, drop] of [[-0.0085, 0, 0.013, 0], [0.0085, 0, 0.013, 0], [-0.025, 0.5, 0.010, 0.0085], [0.025, 0.5, 0.010, 0.0085]]) {
    const k = new THREE.BoxGeometry(w, 0.0075, 0.017);
    k.rotateZ(-x * 22); k.translate(x, R - 0.004 - drop, 0); k.rotateX(((i + off) / NK) * Math.PI * 2);
    knobs.push(k);
  }
  add(mergeGeometries([ny(new THREE.TorusGeometry(R - 0.037, 0.0305, 12, 64))])!, rubber);
  add(mergeGeometries(knobs)!, dusty);
  const metal: THREE.BufferGeometry[] = [ny(new THREE.TorusGeometry(R - 0.072, 0.0125, 8, 64))];
  metal.push(new THREE.CylinderGeometry(0.02, 0.02, 0.1, 14).rotateZ(Math.PI / 2));
  add(mergeGeometries(metal)!, alloy);
  const thin: THREE.BufferGeometry[] = [new THREE.RingGeometry(0.065, 0.1, 40, 1).rotateY(Math.PI / 2).translate(-0.05, 0, 0), new THREE.RingGeometry(0.065, 0.1, 40, 1).rotateY(-Math.PI / 2).translate(-0.05, 0, 0)];
  for (let i = 0; i < 28; i++) {
    const a = (i / 28) * Math.PI * 2, s = i % 2 ? 1 : -1, len = R - 0.09;
    thin.push(new THREE.CylinderGeometry(0.0011, 0.0011, len, 4).rotateZ(s * 0.1).translate(s * 0.018, len / 2 + 0.018, 0).rotateX(a));
  }
  add(mergeGeometries(thin)!, steel);
  return g;
}
