import * as THREE from 'three';

/**
 * CC0 photoscanned terrain layers (Poly Haven, see public/textures/CREDITS.md), packed into three texture
 * arrays so 5 materials × (albedo, normal, ARM) cost only 3 samplers. Layer order matches
 * scripts/fetch-textures.mjs: 0 trail, 1 sand, 2 ledge/strata, 3 slickrock, 4 cliff.
 */
export const TERRAIN_LAYERS = ['rocky_trail_02', 'red_sand', 'cliff_side', 'red_sandstone_pavement', 'red_sandstone_wall'] as const;
/** Real-world width of one texture tile in metres (from the scan metadata), per layer. */
export const LAYER_METRES = [2.0, 3.0, 1.83, 2.15, 2.0];

export const terrainTexUniforms = {
  uAlb: { value: null as THREE.DataArrayTexture | null },
  uNor: { value: null as THREE.DataArrayTexture | null },
  uArm: { value: null as THREE.DataArrayTexture | null },
  /** mean linear albedo of each layer: photo detail is calibrated to the art-directed macro colour */
  uMean: { value: TERRAIN_LAYERS.map(() => new THREE.Vector3(0.3, 0.2, 0.15)) },
  uTexReady: { value: 0 },
};

const SIZE = 1024;

async function decode(url: string): Promise<Uint8ClampedArray> {
  const blob = await (await fetch(url)).blob();
  // flipY so v grows upward like OpenGL normal maps expect
  const bmp = await createImageBitmap(blob, { imageOrientation: 'flipY', colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  const cv = new OffscreenCanvas(SIZE, SIZE);
  const cx = cv.getContext('2d', { willReadFrequently: true })!;
  cx.drawImage(bmp, 0, 0, SIZE, SIZE);
  bmp.close();
  return cx.getImageData(0, 0, SIZE, SIZE).data;
}

function makeArray(data: Uint8Array, srgb: boolean) {
  const t = new THREE.DataArrayTexture(data, SIZE, SIZE, TERRAIN_LAYERS.length);
  t.format = THREE.RGBAFormat;
  t.type = THREE.UnsignedByteType;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = 8;
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.needsUpdate = true;
  return t;
}

let started = false;
export function loadTerrainTextures(base = import.meta.env.BASE_URL + 'textures/') {
  if (started) return;
  started = true;
  const layer = SIZE * SIZE * 4;
  const alb = new Uint8Array(layer * TERRAIN_LAYERS.length);
  const nor = new Uint8Array(layer * TERRAIN_LAYERS.length);
  const arm = new Uint8Array(layer * TERRAIN_LAYERS.length);
  const jobs = TERRAIN_LAYERS.flatMap((id, i) => [
    decode(`${base}${id}/diff.jpg`).then(d => {
      alb.set(d, i * layer);
      // mean in linear space (sampled sparsely — plenty for a calibration constant)
      let r = 0, g = 0, b = 0, n = 0;
      for (let k = 0; k < d.length; k += 4 * 37) {
        r += Math.pow(d[k] / 255, 2.2); g += Math.pow(d[k + 1] / 255, 2.2); b += Math.pow(d[k + 2] / 255, 2.2); n++;
      }
      terrainTexUniforms.uMean.value[i].set(r / n, g / n, b / n);
    }),
    decode(`${base}${id}/nor_gl.jpg`).then(d => nor.set(d, i * layer)),
    decode(`${base}${id}/arm.jpg`).then(d => arm.set(d, i * layer)),
  ]);
  Promise.all(jobs).then(() => {
    terrainTexUniforms.uAlb.value = makeArray(alb, true);
    terrainTexUniforms.uNor.value = makeArray(nor, false);
    terrainTexUniforms.uArm.value = makeArray(arm, false);
    terrainTexUniforms.uTexReady.value = 1;
  }).catch(e => console.warn('terrain textures failed, using macro colour only', e));
}
