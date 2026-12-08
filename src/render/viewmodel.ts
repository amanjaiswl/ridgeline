import * as THREE from 'three';
import { P } from '../physics/params';

/**
 * First-person body anchor: bars, stem, fork (stanchions slide with compression),
 * front wheel, gloved hands and forearms reaching back toward the rider. Built from
 * primitives for now; swap for a Blender GLTF later without changing the interface.
 */
export class Viewmodel {
  readonly root = new THREE.Group();
  private steer = new THREE.Group();     // rotates about the head-tube axis
  private lowers = new THREE.Group();    // slides with fork compression
  private wheel = new THREE.Group();
  private arms: THREE.Group[] = [];
  private axis: THREE.Vector3;
  private headTube = new THREE.Vector3(0, 0.03, -0.42); // front axle lands ≈ on the physics wheel

  constructor() {
    const ha = THREE.MathUtils.degToRad(P.headAngleDeg);
    // steering axis: up and back (local +z is backwards)
    this.axis = new THREE.Vector3(0, Math.sin(ha), Math.cos(ha)).normalize();

    const black = new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.55, metalness: 0.3 });
    const alloy = new THREE.MeshStandardMaterial({ color: 0x2a2a2e, roughness: 0.35, metalness: 0.8 });
    const gold = new THREE.MeshStandardMaterial({ color: 0xb8892b, roughness: 0.25, metalness: 0.9 }); // kashima-ish stanchions
    const glove = new THREE.MeshStandardMaterial({ color: 0x1d1f24, roughness: 0.85 });
    const gloveAccent = new THREE.MeshStandardMaterial({ color: 0xd3541c, roughness: 0.7 });
    // charcoal heathered jersey: a flat light colour on a perfect cylinder is what read as "white tubes"
    const sleeve = new THREE.MeshStandardMaterial({ color: 0x3a3d42, roughness: 1.0, map: heatherTexture() });
    sleeve.map!.colorSpace = THREE.SRGBColorSpace;
    const tyre = new THREE.MeshStandardMaterial({ color: 0x151515, roughness: 0.95 });
    const frameMat = new THREE.MeshStandardMaterial({ color: 0x8a1d1d, roughness: 0.4, metalness: 0.3 });

    this.root.add(this.steer);
    this.steer.position.copy(this.headTube);

    // head tube + top tube stub (frame, not steered)
    const ht = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.034, 0.16, 16), frameMat);
    ht.position.copy(this.headTube).addScaledVector(this.axis, -0.02);
    ht.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), this.axis);
    this.root.add(ht);

    // stem + bars (in steer frame; bars 0.1 above the head tube top)
    const stem = new THREE.Mesh(new THREE.BoxGeometry(0.045, 0.04, 0.06), alloy);
    stem.position.copy(this.axis).multiplyScalar(0.1).add(new THREE.Vector3(0, 0.01, -0.02));
    this.steer.add(stem);
    const barY = this.axis.y * 0.12 + 0.02, barZ = this.axis.z * 0.12 - 0.05;
    const bar = new THREE.Mesh(new THREE.CylinderGeometry(0.0165, 0.0165, 0.8, 16), black);
    bar.rotation.z = Math.PI / 2;
    bar.position.set(0, barY, barZ);
    this.steer.add(bar);
    for (const side of [-1, 1]) {
      const grip = new THREE.Mesh(new THREE.CylinderGeometry(0.019, 0.019, 0.14, 12), black);
      grip.rotation.z = Math.PI / 2; grip.position.set(side * 0.33, barY, barZ);
      this.steer.add(grip);
      // gloved hand: palm/back of hand over the grip, four fingers wrapped round it, thumb underneath
      const hand = new THREE.Mesh(new THREE.CapsuleGeometry(0.03, 0.06, 6, 12), glove);
      hand.rotation.z = Math.PI / 2; hand.scale.set(1, 1, 0.8);
      hand.position.set(side * 0.335, barY + 0.022, barZ + 0.012);
      this.steer.add(hand);
      for (let f = 0; f < 4; f++) {
        const finger = new THREE.Mesh(new THREE.TorusGeometry(0.027, 0.0095 - f * 0.0004, 8, 14, Math.PI * 1.25), glove);
        finger.rotation.y = Math.PI / 2;
        finger.rotation.x = -Math.PI * 0.15;
        finger.position.set(side * (0.297 + f * 0.0205), barY, barZ);
        this.steer.add(finger);
      }
      const thumb = new THREE.Mesh(new THREE.CapsuleGeometry(0.01, 0.04, 4, 8), glove);
      thumb.rotation.z = Math.PI / 2 - side * 0.5;
      thumb.position.set(side * 0.29, barY - 0.004, barZ + 0.028);
      this.steer.add(thumb);
      const knuckle = new THREE.Mesh(new THREE.BoxGeometry(0.075, 0.018, 0.03), gloveAccent);
      knuckle.position.set(side * 0.33, barY + 0.045, barZ - 0.012);
      this.steer.add(knuckle);
      // brake lever
      const lever = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.008, 0.015), alloy);
      lever.position.set(side * 0.27, barY + 0.01, barZ - 0.045);
      lever.rotation.y = side * 0.25;
      this.steer.add(lever);
      // forearm (in root frame; re-aimed each frame toward the elbow)
      const arm = new THREE.Group();
      arm.add(new THREE.Mesh(forearmGeometry(), sleeve));
      const cuff = new THREE.Mesh(new THREE.CylinderGeometry(0.032, 0.03, 0.07, 14, 1, true), glove);
      cuff.position.y = 0.035;
      arm.add(cuff);
      this.root.add(arm);
      this.arms.push(arm);
    }

    // fork: crown + stanchions (steered), lowers slide on them
    const crown = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.035, 0.05), black);
    crown.position.copy(this.axis).multiplyScalar(-0.1);
    this.steer.add(crown);
    const down = this.axis.clone().negate();
    for (const side of [-1, 1]) {
      const st = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.34, 16), gold);
      st.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), this.axis);
      st.position.copy(down).multiplyScalar(0.1 + 0.17).add(new THREE.Vector3(side * 0.085, 0, 0));
      this.steer.add(st);
      const lw = new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.022, 0.36, 16), black);
      lw.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), this.axis);
      lw.position.copy(down).multiplyScalar(0.47).add(new THREE.Vector3(side * 0.085, 0, 0));
      this.lowers.add(lw);
    }
    this.steer.add(this.lowers);
    // front wheel at the dropouts
    const axle = down.clone().multiplyScalar(0.64);
    this.wheel.position.copy(axle);
    const tire = new THREE.Mesh(new THREE.TorusGeometry(P.wheelRadius - 0.03, 0.033, 12, 48), tyre);
    tire.rotation.y = Math.PI / 2;
    this.wheel.add(tire);
    const rim = new THREE.Mesh(new THREE.TorusGeometry(P.wheelRadius - 0.07, 0.012, 8, 48), alloy);
    rim.rotation.y = Math.PI / 2;
    this.wheel.add(rim);
    for (let i = 0; i < 16; i++) {
      const sp = new THREE.Mesh(new THREE.CylinderGeometry(0.0015, 0.0015, P.wheelRadius - 0.08, 4), alloy);
      const a = (i / 16) * Math.PI * 2;
      sp.position.set(0, Math.cos(a) * (P.wheelRadius - 0.08) / 2, Math.sin(a) * (P.wheelRadius - 0.08) / 2);
      sp.rotation.x = a;
      this.wheel.add(sp);
    }
    this.lowers.add(this.wheel);

    this.root.traverse(o => { if ((o as THREE.Mesh).isMesh) { o.castShadow = true; o.receiveShadow = true; } });
  }

  /** Place in the world from the (interpolated) bike pose. */
  update(pos: THREE.Vector3, quat: THREE.Quaternion, steerAngle: number, forkComp: number, wheelSpin: number, crouch: number) {
    this.root.position.copy(pos);
    this.root.quaternion.copy(quat);
    this.steer.quaternion.setFromAxisAngle(this.axis, -steerAngle);
    this.lowers.position.copy(this.axis).multiplyScalar(forkComp);
    this.wheel.rotation.x = -wheelSpin;
    // forearms: from the hands back to the elbows (elbows drop out when crouched)
    this.root.updateMatrixWorld(true);
    const handL = new THREE.Vector3(), handR = new THREE.Vector3();
    const barY = this.axis.y * 0.12 + 0.02, barZ = this.axis.z * 0.12 - 0.05;
    handL.set(-0.33, barY, barZ).applyQuaternion(this.steer.quaternion).add(this.headTube);
    handR.set(0.33, barY, barZ).applyQuaternion(this.steer.quaternion).add(this.headTube);
    const elbowY = 0.36 - crouch * 0.12, elbowZ = -0.1 + crouch * 0.02, elbowX = 0.44 + crouch * 0.06;
    const pairs: [THREE.Vector3, THREE.Vector3][] = [[handL, new THREE.Vector3(-elbowX, elbowY, elbowZ)], [handR, new THREE.Vector3(elbowX, elbowY, elbowZ)]];
    pairs.forEach(([h, e], i) => {
      const arm = this.arms[i];
      const dir = e.clone().sub(h);
      const len = dir.length();
      // forearm geometry runs wrist (y=0) → elbow (y=1); start a few cm behind the grip centre
      arm.position.copy(h).addScaledVector(dir, 0.04 / len);
      arm.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
      arm.children[0].scale.set(1, len - 0.04, 1);
    });
  }
}

/** Forearm along +y from wrist (0) to elbow (1): narrow wrist, muscle swell at ~35%, rounded elbow. */
function forearmGeometry() {
  const prof: [number, number][] = [[0.0, 0.0], [0.026, 0.0], [0.028, 0.08], [0.036, 0.25], [0.043, 0.42], [0.044, 0.6], [0.041, 0.8], [0.036, 0.93], [0.022, 0.99], [0.0, 1.0]];
  const g = new THREE.LatheGeometry(prof.map(([r, y]) => new THREE.Vector2(r, y)), 18);
  g.scale(1, 1, 0.82); // forearms are flatter than round
  g.computeVertexNormals();
  return g;
}

/** Small tileable heathered-knit texture (fabric colour variation reads as cloth, not plastic). */
function heatherTexture() {
  const N = 64, data = new Uint8Array(N * N * 4);
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < N * N; i++) {
    const knit = ((i % N) % 2) * 0.06 + ((Math.floor(i / N)) % 3 === 0 ? -0.05 : 0);
    const v = 0.78 + rnd() * 0.3 + knit;
    data[i * 4] = Math.min(255, v * 255); data[i * 4 + 1] = Math.min(255, v * 252); data[i * 4 + 2] = Math.min(255, v * 248); data[i * 4 + 3] = 255;
  }
  const t = new THREE.DataTexture(data, N, N);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(3, 6);
  t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter; t.generateMipmaps = true;
  t.needsUpdate = true;
  return t;
}
