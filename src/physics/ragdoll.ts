import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { mulberry32 } from '../core/noise';
import { Limb, LIMB_LEN, LIMBS } from '../render/viewmodel';

const R: Record<Limb, number> = { torso: 0.14, head: 0.12, uarmL: 0.055, uarmR: 0.055, farmL: 0.045, farmR: 0.045, thighL: 0.075, thighR: 0.075, shinL: 0.05, shinR: 0.05 };
const MASS: Record<Limb, number> = { torso: 34, head: 5, uarmL: 2.5, uarmR: 2.5, farmL: 2, farmR: 2, thighL: 8, thighR: 8, shinL: 5, shinR: 5 };
/** child → parent, attached at the child's y=0; anchor on the parent in its local space */
const JOINTS: [Limb, Limb, THREE.Vector3][] = [
  ['head', 'torso', new THREE.Vector3(0, 0.5, 0)],
  ['uarmL', 'torso', new THREE.Vector3(-0.185, 0.45, 0)], ['uarmR', 'torso', new THREE.Vector3(0.185, 0.45, 0)],
  ['farmL', 'uarmL', new THREE.Vector3(0, 0.29, 0)], ['farmR', 'uarmR', new THREE.Vector3(0, 0.29, 0)],
  ['thighL', 'torso', new THREE.Vector3(-0.09, 0, 0)], ['thighR', 'torso', new THREE.Vector3(0.09, 0, 0)],
  ['shinL', 'thighL', new THREE.Vector3(0, 0.44, 0)], ['shinR', 'thighR', new THREE.Vector3(0, 0.44, 0)],
];
// rider parts touch the ground (group 1) but not the bike or each other
const GROUPS = (0x0002 << 16) | 0x0001;

/** The rider leaves the bike: ten jointed bodies that take over the limb meshes until respawn. */
export class Ragdoll {
  active = false;
  private bodies = new Map<Limb, RAPIER.RigidBody>();
  private q = new THREE.Quaternion();
  private v = new THREE.Vector3();
  constructor(private world: RAPIER.World) {}

  start(limbs: Record<Limb, THREE.Mesh>, vel: THREE.Vector3, ang: THREE.Vector3, com: THREE.Vector3) {
    this.stop();
    this.active = true;
    const rnd = mulberry32(Math.floor(performance.now()));
    for (const l of LIMBS) {
      const m = limbs[l], r = this.v.copy(m.position).sub(com), w = new THREE.Vector3().copy(ang).multiplyScalar(0.6).cross(r).add(vel);
      const b = this.world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(m.position.x, m.position.y, m.position.z).setRotation(m.quaternion)
        .setLinvel(w.x + (rnd() - 0.5), w.y + 0.8 + rnd() * 0.6, w.z + (rnd() - 0.5)).setAngvel({ x: ang.x * 0.5, y: ang.y * 0.5, z: ang.z * 0.5 })
        .setAngularDamping(1.6).setLinearDamping(0.08).setCcdEnabled(true));
      const half = Math.max(LIMB_LEN[l] / 2 - R[l] * 0.5, 0.02);
      this.world.createCollider(RAPIER.ColliderDesc.capsule(half, R[l]).setTranslation(0, LIMB_LEN[l] / 2, 0).setMass(MASS[l]).setFriction(0.75).setRestitution(0.12).setCollisionGroups(GROUPS), b);
      this.bodies.set(l, b);
    }
    for (const [c, p, at] of JOINTS) this.world.createImpulseJoint(RAPIER.JointData.spherical(at, { x: 0, y: 0, z: 0 }), this.bodies.get(p)!, this.bodies.get(c)!, true);
  }

  apply(limbs: Record<Limb, THREE.Mesh>) {
    for (const [l, b] of this.bodies) {
      const m = limbs[l], t = b.translation(), r = b.rotation();
      m.position.set(t.x, t.y, t.z); m.quaternion.copy(this.q.set(r.x, r.y, r.z, r.w)); m.scale.setScalar(1);
    }
  }
  centre(out: THREE.Vector3) { const t = this.bodies.get('torso')?.translation(); return t ? out.set(t.x, t.y, t.z) : out; }

  stop() {
    for (const b of this.bodies.values()) this.world.removeRigidBody(b);
    this.bodies.clear(); this.active = false;
  }
}
