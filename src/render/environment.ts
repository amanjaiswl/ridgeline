import * as THREE from 'three';
import { Sky } from 'three/examples/jsm/objects/Sky.js';
import { SUN } from '../core/sun';

/**
 * Golden-hour desert: physical sky (Preetham), low side sun with soft shadows that follow
 * the rider, warm ground bounce, cool sky fill, and aerial-perspective haze matched to the
 * horizon colour.
 */
export class Environment {
  readonly sun: THREE.DirectionalLight;
  readonly hemi: THREE.HemisphereLight;
  readonly sky: Sky;
  readonly sunDir = new THREE.Vector3();
  private target = new THREE.Object3D();

  constructor(scene: THREE.Scene, renderer: THREE.WebGLRenderer, opts = SUN) {
    this.sky = new Sky();
    this.sky.scale.setScalar(45000);
    const u = this.sky.material.uniforms;
    u.turbidity.value = 3.2;
    u.rayleigh.value = 1.35;
    u.mieCoefficient.value = 0.0045;
    u.mieDirectionalG.value = 0.84;
    scene.add(this.sky);

    const phi = THREE.MathUtils.degToRad(90 - opts.elevationDeg);
    const theta = THREE.MathUtils.degToRad(opts.azimuthDeg);
    this.sunDir.setFromSphericalCoords(1, phi, theta);
    u.sunPosition.value.copy(this.sunDir);

    // light colour: low sun is warm
    this.sun = new THREE.DirectionalLight(new THREE.Color().setRGB(1.0, 0.78, 0.55), 3.4);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(4096, 4096);
    const sc = this.sun.shadow.camera;
    sc.left = -70; sc.right = 70; sc.top = 70; sc.bottom = -70; sc.near = 1; sc.far = 900;
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 0.6;
    this.sun.shadow.radius = 2;
    this.sun.target = this.target;
    scene.add(this.sun, this.target);

    this.hemi = new THREE.HemisphereLight(new THREE.Color().setRGB(0.48, 0.62, 0.95), new THREE.Color().setRGB(0.55, 0.28, 0.16), 0.9);
    scene.add(this.hemi);

    // haze matched to the low horizon
    scene.fog = new THREE.FogExp2(new THREE.Color().setRGB(0.78, 0.62, 0.52), 0.000105);

    // image-based ambient from the sky (cheap, big realism win)
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envScene = new THREE.Scene();
    const skyCopy = new Sky();
    skyCopy.scale.setScalar(1000);
    for (const k of Object.keys(u)) (skyCopy.material.uniforms as any)[k].value = (u as any)[k].value;
    envScene.add(skyCopy);
    const env = pmrem.fromScene(envScene, 0.04).texture;
    scene.environment = env;
    scene.environmentIntensity = 0.55;
    pmrem.dispose();
  }

  /** Keep the shadow frustum centred on the rider, texel-snapped to avoid shimmer. */
  follow(p: THREE.Vector3) {
    const d = 400;
    const texel = 140 / 4096;
    const sx = Math.round(p.x / texel) * texel, sy = Math.round(p.y / texel) * texel, sz = Math.round(p.z / texel) * texel;
    this.target.position.set(sx, sy, sz);
    this.sun.position.set(sx + this.sunDir.x * d, sy + this.sunDir.y * d, sz + this.sunDir.z * d);
    this.target.updateMatrixWorld();
    this.sky.position.copy(p);
  }
}
