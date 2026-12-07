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
export const defaultCam: CamSettings = { baseFov: 86, speedFov: 12, shake: 1, rollFollow: 0.42, horizonLock: false, pitchDownDeg: 22 };

export interface CamFeed {
  pos: THREE.Vector3; quat: THREE.Quaternion;   // interpolated bike pose
  vel: THREE.Vector3; speed: number;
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
  mode: 'fp' | 'chase' = 'fp';
  private q = new THREE.Quaternion();
  private fov = 74;
  private t = 0;
  private noise = new Noise2D(4242);
  private lookYaw = 0;
  private chasePos = new THREE.Vector3();
  private headLocal = new THREE.Vector3(0, 0.72, 0.0);
  private tmpQ = new THREE.Quaternion();
  private tmpV = new THREE.Vector3();

  constructor(aspect: number) {
    this.camera = new THREE.PerspectiveCamera(74, aspect, 0.05, 60000);
  }

  addTrauma(t: number) { this.trauma = clamp(this.trauma + t, 0, 1); }

  update(dt: number, f: CamFeed) {
    this.t += dt;
    const s = this.settings;
    this.trauma = Math.max(0, this.trauma - dt * 1.4);
    const cam = this.camera;

    if (this.mode === 'chase') {
      // crash cam: pull out behind and above, look at the rider
      const back = this.tmpV.set(0, 0, 1).applyQuaternion(f.quat); back.y = 0;
      if (back.lengthSq() < 1e-4) back.set(0, 0, 1);
      back.normalize();
      const want = f.pos.clone().addScaledVector(back, 5.5).add(new THREE.Vector3(0, 2.6, 0));
      this.chasePos.lerp(want, 1 - Math.exp(-dt * 4));
      cam.position.copy(this.chasePos);
      cam.lookAt(f.pos);
      this.fov = damp(this.fov, 62, 3, dt);
      cam.fov = this.fov; cam.updateProjectionMatrix();
      return;
    }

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
    this.chasePos.copy(head);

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

  snap(f: CamFeed) {
    this.q.copy(f.quat);
    this.mode = 'fp';
  }
}
