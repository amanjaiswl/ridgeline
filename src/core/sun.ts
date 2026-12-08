/** The fixed golden-hour sun, shared by the renderer and the terrain light bake (worker). */
export const SUN = { elevationDeg: 13, azimuthDeg: 235 };

/** Unit vector toward the sun (three.js setFromSphericalCoords convention). */
export function sunDirection(): [number, number, number] {
  const phi = ((90 - SUN.elevationDeg) * Math.PI) / 180, th = (SUN.azimuthDeg * Math.PI) / 180;
  return [Math.sin(phi) * Math.sin(th), Math.cos(phi), Math.sin(phi) * Math.cos(th)];
}
