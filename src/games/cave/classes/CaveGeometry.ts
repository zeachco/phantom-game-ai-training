// Pure geometry shared by the cave's terrain model (CaveTerrain), its
// centerline (CaveCenterline) and its mesh and collision queries (Cave): the
// sampling grid, the point vocabulary, the angle helpers and the
// deterministic seed hash. No state, no scene.

import { config } from './Config';

/** plain 3D point, no allocation churn in the query hot paths */
export interface Pt {
  x: number;
  y: number;
  z: number;
}

/** the cave sampling grid: a chunk is LEN long, cut into SAMPLES samples of
 *  PER units, swept around SIDES angles */
export const SAMPLES = config.CAVE_CHUNK_SAMPLES;
export const SIDES = config.CAVE_SIDES;
export const LEN = config.CAVE_SEGMENT_LENGTH;
export const PER = LEN / SAMPLES;

export const TWO_PI = Math.PI * 2;

/** the angular step of the sampled ring: the mesh grid the rock vertices,
 *  the wall extrusions and the nearest-triangle scans all share */
export const WALL_ANGLE_STEP = TWO_PI / SIDES;

/** wrap an angle into [0, 2PI) */
export function wrapAngle(a: number) {
  return ((a % TWO_PI) + TWO_PI) % TWO_PI;
}

/** the smallest absolute angle between two directions */
export function angleDistance(a: number, b: number) {
  const d = Math.abs(a - b) % TWO_PI;
  return d > Math.PI ? TWO_PI - d : d;
}

/** deterministic 32-bit mix of the cave seed and a chunk/cell index */
export function caveHash(seed: number, index: number) {
  let h = (seed | 0) ^ Math.imul(index | 0, 0x9e3779b9);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}
