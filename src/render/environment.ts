import * as THREE from 'three';
import { LightProbeGenerator } from 'three/examples/jsm/lights/LightProbeGenerator.js';
import { SUN } from '../core/sun';
import { HAZE_DENSITY, skyBakeMaterial } from './atmosphere';

/** Half-width (m) of the real-time shadow area around the rider; beyond it terrain uses its baked sun visibility. */
export const SHADOW_REACH = 34;

/**
 * Golden-hour desert light: a warm low sun with sharp shadows near the rider, and ambient light measured from
 * the sky itself (spherical harmonics), so shaded rock is blue from above and red from below like the real thing.
 */
export class Environment {
  readonly sun: THREE.DirectionalLight;
  readonly sunDir = new THREE.Vector3();
  private target = new THREE.Object3D();
  private right = new THREE.Vector3();
  private up = new THREE.Vector3();

  constructor(private scene: THREE.Scene, private renderer: THREE.WebGLRenderer, opts = SUN) {
    this.sunDir.setFromSphericalCoords(1, THREE.MathUtils.degToRad(90 - opts.elevationDeg), THREE.MathUtils.degToRad(opts.azimuthDeg));
    this.sun = new THREE.DirectionalLight(new THREE.Color().setRGB(1.0, 0.74, 0.49), 7.0);
    this.sun.castShadow = true;
    const sc = this.sun.shadow.camera;
    sc.left = -SHADOW_REACH; sc.right = SHADOW_REACH; sc.top = SHADOW_REACH; sc.bottom = -SHADOW_REACH; sc.near = 1; sc.far = 320;
    this.sun.shadow.bias = -0.0006;
    this.sun.shadow.normalBias = 0.035;
    this.sun.shadow.radius = 1.6;
    this.sun.target = this.target;
    scene.add(this.sun, this.target);
    this.right.crossVectors(new THREE.Vector3(0, 1, 0), this.sunDir).normalize();
    this.up.crossVectors(this.sunDir, this.right);
    scene.fog = new THREE.FogExp2(0xffffff, HAZE_DENSITY);
  }

  setShadowSize(size: number) {
    const s = this.sun.shadow;
    if (s.mapSize.x === size) return;
    s.mapSize.set(size, size);
    s.map?.dispose(); s.map = null;
  }

  /** Bake sky → cubemap background, ambient probe and reflection map. */
  async bake() {
    const render = (disc: boolean, size: number) => {
      const rt = new THREE.WebGLCubeRenderTarget(size, { type: THREE.HalfFloatType, generateMipmaps: false });
      const s = new THREE.Scene();
      const mat = skyBakeMaterial(this.sunDir, disc);
      const box = new THREE.Mesh(new THREE.BoxGeometry(10, 10, 10), mat);
      s.add(box);
      new THREE.CubeCamera(0.1, 100, rt).update(this.renderer, s);
      box.geometry.dispose(); mat.dispose();
      return rt;
    };
    this.scene.background = render(true, 1024).texture;
    const soft = render(false, 64);
    const probe = await LightProbeGenerator.fromCubeRenderTarget(this.renderer, soft);
    probe.intensity = 1.3;
    this.scene.add(probe);
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromCubemap(soft.texture).texture;
    this.scene.environmentIntensity = 0.5; // reflections only: diffuse ambient comes from the probe
    pmrem.dispose(); soft.dispose();
  }

  /** Keep the shadow area centred a little ahead of the rider, snapped to whole texels so shadows don't crawl. */
  follow(p: THREE.Vector3, fwd: THREE.Vector3) {
    const texel = (2 * SHADOW_REACH) / this.sun.shadow.mapSize.x;
    const c = this.target.position.copy(p);
    const fl = Math.hypot(fwd.x, fwd.z) || 1;
    c.x += (fwd.x / fl) * SHADOW_REACH * 0.55; c.z += (fwd.z / fl) * SHADOW_REACH * 0.55;
    const a = c.dot(this.right), b = c.dot(this.up);
    c.addScaledVector(this.right, Math.round(a / texel) * texel - a).addScaledVector(this.up, Math.round(b / texel) * texel - b);
    this.sun.position.copy(c).addScaledVector(this.sunDir, 160);
    this.target.updateMatrixWorld();
  }
}
