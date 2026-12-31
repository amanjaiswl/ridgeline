import * as THREE from 'three';
import { clamp, damp, smoothstep } from '../core/math';
import { Noise2D } from '../core/noise';

export interface CamSettings {
  baseFov: number;        // vertical FOV at rest
  speedFov: number;       // extra FOV at speed
  shake: number;          // 0..1 multiplier
  rollFollow: number;     // fraction of bike lean the head follows (0.3–0.5)
  horizonLock: boolean;
  pitchDownDeg: number;
}

// Helmet-cam framing like real footage: pitched well down, horizon in the top fifth, bars/arms in the lower third.
export const defaultCam: CamSettings = { baseFov: 76, speedFov: 12, shake: 1, rollFollow: 0.42, horizonLock: false, pitchDownDeg: 21 };

export interface CamFeed {
  pos: THREE.Vector3; quat: THREE.Quaternion;   // interpolated bike pose
  vel: THREE.Vector3; speed: number; fwd: THREE.Vector3;
  focus: THREE.Vector3;                         // the rider's body (separate from the bike in a crash)
  lean: number; yawRate: number; grounded: boolean;
  crouch: number;
  roughness: number;                            // suspension activity (m/s)
}

/**
 * Helmet camera: rigidly mounted on a head that sits on the rider. Position carries
 * high-frequency terrain vibration (mm scale); rotation is smoothed like a stabilised
 * action cam, follows only part of the bike's lean, and looks slightly into turns.
 * Trauma (landings/impacts) adds rotational shake = trauma² × noise.
 */
export class HelmetCam {
  readonly camera: THREE.PerspectiveCamera;
  settings = { ...defaultCam };
  trauma = 0;
  fovKick = 0;
  /** fp = helmet cam; chase = riding in third person; crash = watch the body; title = slow orbit at the gate */
  mode: 'fp' | 'chase' | 'crash' | 'title' = 'fp';
  /** ground height under a point, so outside cameras never dip into the terrain */
  groundAt: (x: number, y: number, z: number) => number = () => -Infinity;
  private orbit = 0;
  private q = new THREE.Quaternion();
  private fov = 76;
  private t = 0;
  private noise = new Noise2D(4242);
  private lookYaw = 0;
  private chasePos = new THREE.Vector3();
  private lookPos = new THREE.Vector3();
  private chaseDir = new THREE.Vector3();
  private snapNext = true;
  private headLocal = new THREE.Vector3(0, 0.70, 0.06);
  private tmpQ = new THREE.Quaternion();
  private tmpV = new THREE.Vector3();

  constructor(aspect: number) {
    this.camera = new THREE.PerspectiveCamera(76, aspect, 0.08, 16000);
  }

  addTrauma(t: number) { this.trauma = clamp(this.trauma + t, 0, 1); }

  update(dt: number, f: CamFeed) {
    this.t += dt;
    const s = this.settings;
    this.trauma = Math.max(0, this.trauma - dt * 1.4);
    const cam = this.camera;

    if (this.mode !== 'fp') {
      const want = new THREE.Vector3(), look = f.pos.clone();
      let fov = 58, rate = 6;
      if (this.mode === 'title') {
        // drifting three-quarter view with the low sun raking across rider and ridge
        this.orbit += dt;
        const a = 0.62 + Math.sin(this.orbit * 0.07) * 0.42, r = 4.3 + Math.sin(this.orbit * 0.05) * 0.5;
        const h = Math.atan2(-f.fwd.x, -f.fwd.z);
        want.set(Math.sin(h + a) * r, 0.35 + Math.sin(this.orbit * 0.06 + 1) * 0.25, Math.cos(h + a) * r).add(f.pos);
        look.add(new THREE.Vector3(-Math.cos(h) * 1.1, 0.35, Math.sin(h) * 1.1)).addScaledVector(f.fwd, 1.2); // rider sits right of the menu
        fov = 44; rate = 3;
      } else if (this.mode === 'chase') {
        const dir = this.tmpV.copy(f.speed > 2 ? f.vel : f.fwd).setY(0).normalize();
        this.chaseDir.lerp(dir, 1 - Math.exp(-dt * 5)).normalize();
        want.copy(f.pos).addScaledVector(this.chaseDir, -3.9).add(this.tmpV.set(0, 1.55, 0));
        look.addScaledVector(this.chaseDir, 3).add(this.tmpV.set(0, 0.35, 0));
        fov = 62 + s.speedFov * smoothstep(6, 24, f.speed); rate = 14;
      } else {
        const back = this.tmpV.copy(this.chaseDir.lengthSq() > 0.5 ? this.chaseDir : f.fwd).setY(0).normalize();
        want.copy(f.focus).addScaledVector(back, -4.6).add(new THREE.Vector3(back.z * 1.6, 2.1, -back.x * 1.6));
        look.copy(f.focus); fov = 52; rate = 3.2;
      }
      want.y = Math.max(want.y, this.groundAt(want.x, want.y + 6, want.z) + 0.45);
      if (this.snapNext) { this.chasePos.copy(want); this.lookPos.copy(look); this.fov = fov; this.snapNext = false; }
      this.chasePos.lerp(want, 1 - Math.exp(-dt * rate));
      this.lookPos.lerp(look, 1 - Math.exp(-dt * (this.mode === 'crash' ? 9 : 16)));
      cam.position.copy(this.chasePos); cam.lookAt(this.lookPos);
      const tr = this.trauma * this.trauma * s.shake * 0.02;
      cam.rotateX(tr * this.noise.n(this.t * 22, 11)); cam.rotateZ(tr * this.noise.n(this.t * 22, 37));
      this.fov = damp(this.fov, fov, 3, dt);
      cam.fov = this.fov; cam.updateProjectionMatrix();
      return;
    }
    if (this.snapNext) { this.snapNext = false; this.fov = s.baseFov; this.q.copy(f.quat); }
    if (f.speed > 1) this.chaseDir.copy(f.vel).setY(0).normalize();

    // ---- head position: helmet on the rider, dropping when crouched ----
    const head = this.tmpV.copy(this.headLocal);
    head.y -= f.crouch * 0.2; head.z += f.crouch * 0.06;
    head.applyQuaternion(f.quat).add(f.pos);
    // vibration: speed × roughness, a few mm, high frequency
    const vib = (0.0015 + 0.004 * smoothstep(0, 3, f.roughness)) * smoothstep(0.5, 10, f.speed) * s.shake * (f.grounded ? 1 : 0.15);
    head.x += vib * this.noise.n(this.t * 37, 1.3);
    head.y += vib * this.noise.n(this.t * 41, 7.1);
    head.z += vib * this.noise.n(this.t * 33, 3.7);
    cam.position.copy(head);
    this.chasePos.copy(head); this.lookPos.copy(f.pos);

    // ---- orientation ----
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(f.quat);
    // head follows only part of the lean on the ground (riders keep eyes level)
    const follow = s.horizonLock ? 0 : f.grounded ? s.rollFollow : 1;
    const unroll = this.tmpQ.setFromAxisAngle(fwd, f.lean * (1 - follow));
    const target = new THREE.Quaternion().copy(f.quat).premultiply(unroll);
    // look into the turn and slightly down the trail
    this.lookYaw = damp(this.lookYaw, clamp(-f.yawRate * 0.13, -0.3, 0.3) * (f.grounded ? 1 : 0.3), 6, dt);
    target.premultiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), this.lookYaw));
    target.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -THREE.MathUtils.degToRad(s.pitchDownDeg)));
    // stabilised: fast but not instant (HyperSmooth-like)
    this.q.slerp(target, 1 - Math.exp(-dt * (f.grounded ? 22 : 30)));
    cam.quaternion.copy(this.q);

    // trauma shake (rotational, ≤ ~2.5°)
    const tr = this.trauma * this.trauma * s.shake;
    if (tr > 0.0001) {
      const a = THREE.MathUtils.degToRad(2.6) * tr;
      cam.rotateX(a * this.noise.n(this.t * 22, 11));
      cam.rotateY(a * 0.6 * this.noise.n(this.t * 22, 23));
      cam.rotateZ(a * this.noise.n(this.t * 22, 37));
    }

    // ---- FOV: widens with speed (optic flow), kicks on impacts ----
    this.fovKick = damp(this.fovKick, 0, 6, dt);
    const fovTarget = s.baseFov + s.speedFov * smoothstep(4, 24, f.speed) + this.fovKick;
    this.fov = damp(this.fov, fovTarget, 2.5, dt);
    cam.fov = this.fov;
    cam.updateProjectionMatrix();
  }

  /** Cut (don't glide) to a mode. */
  cut(mode: HelmetCam['mode']) { this.mode = mode; this.snapNext = true; }
}
