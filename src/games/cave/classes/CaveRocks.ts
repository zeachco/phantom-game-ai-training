import * as THREE from 'three';
import type { Cave, RadialHit } from './Cave';
import {
  PER,
  SAMPLES,
  SIDES,
  TWO_PI,
  WALL_ANGLE_STEP,
  wrapAngle,
} from './CaveGeometry';
import { config } from './Config';

interface RockPatch {
  bounds: THREE.Box3;
  triangles: { shape: THREE.Triangle; normal: THREE.Vector3 }[];
}

/**
 * The sampled rock surface. The centerline (center, frame) and the radius
 * profile live in the cave and the terrain; this class owns the triangle
 * soup the sphere contacts test against, the interpolated surface the wall
 * slabs extrude from, and the per-row caches that keep both cheap. A row is
 * a sample index (chunk * SAMPLES + j); Cave.update prunes the caches to
 * the meshed window.
 */
export class CaveRocks {
  #cave: Cave;
  #rings = new Map<number, THREE.Vector3[]>();
  #patches = new Map<number, RockPatch[]>();
  #point = new THREE.Vector3();
  #closest = new THREE.Vector3();
  #nearestPoint = new THREE.Vector3();
  #normal = new THREE.Vector3();
  /** scratch for the point-to-closest delta, kept separate from #closest */
  #delta = new THREE.Vector3();

  constructor(cave: Cave) {
    this.#cave = cave;
  }

  /** Match the float32 center, frame and final vertices in Cave.#buildChunk. */
  #vertex(arc: number, angle: number) {
    const center = this.#cave.center(arc, { x: 0, y: 0, z: 0 });
    const t = { x: 0, y: 0, z: 0 },
      n = { ...t },
      b = { ...t };
    this.#cave.frame(arc, t, n, b);
    const r = this.#cave.radius(arc, angle),
      ca = Math.cos(angle),
      sa = Math.sin(angle);
    return {
      x: Math.fround(
        Math.fround(center.x) +
          (Math.fround(n.x) * ca + Math.fround(b.x) * sa) * r,
      ),
      y: Math.fround(
        Math.fround(center.y) +
          (Math.fround(n.y) * ca + Math.fround(b.y) * sa) * r,
      ),
      z: Math.fround(
        Math.fround(center.z) +
          (Math.fround(n.z) * ca + Math.fround(b.z) * sa) * r,
      ),
    };
  }

  /** Interpolate the same triangles as the sampled rock mesh. Public for the
   *  wall layer (through the Cave facade), which extrudes the slabs from
   *  this exact surface. */
  renderedSurface(s: number, a: number) {
    const along = s / PER;
    const around = wrapAngle(a) / WALL_ANGLE_STEP;
    const s0 = Math.floor(along) * PER;
    const a0 = Math.floor(around) * WALL_ANGLE_STEP;
    const u = along - Math.floor(along),
      v = around - Math.floor(around);
    const vertex = (arc: number, angle: number) => this.#vertex(arc, angle);
    const vertices =
      u + v <= 1
        ? [
            vertex(s0, a0),
            vertex(s0, a0 + WALL_ANGLE_STEP),
            vertex(s0 + PER, a0),
          ]
        : [
            vertex(s0, a0 + WALL_ANGLE_STEP),
            vertex(s0 + PER, a0 + WALL_ANGLE_STEP),
            vertex(s0 + PER, a0),
          ];
    const weights = u + v <= 1 ? [1 - u - v, v, u] : [1 - u, u + v - 1, 1 - v];
    return {
      x: vertices.reduce((sum, p, i) => sum + p.x * weights[i], 0),
      y: vertices.reduce((sum, p, i) => sum + p.y * weights[i], 0),
      z: vertices.reduce((sum, p, i) => sum + p.z * weights[i], 0),
    };
  }

  #ring(row: number) {
    const cached = this.#rings.get(row);
    if (cached) return cached;
    const vertices: THREE.Vector3[] = [];
    for (let column = 0; column <= SIDES; column++) {
      const p = this.#vertex(row * PER, (column / SIDES) * TWO_PI);
      vertices.push(
        new THREE.Vector3(p.x, p.y * config.CAVE_VERTICAL_SCALE, p.z),
      );
    }
    this.#rings.set(row, vertices);
    return vertices;
  }

  #rowPatches(row: number) {
    const cached = this.#patches.get(row);
    if (cached) return cached;
    const first = this.#ring(row),
      second = this.#ring(row + 1);
    const patches = first.slice(0, SIDES).map((a, column) => {
      const shapes = [
        new THREE.Triangle(a, first[column + 1], second[column]),
        new THREE.Triangle(
          first[column + 1],
          second[column + 1],
          second[column],
        ),
      ];
      const bounds = new THREE.Box3();
      const triangles = shapes.map((shape) => {
        bounds
          .expandByPoint(shape.a)
          .expandByPoint(shape.b)
          .expandByPoint(shape.c);
        return { shape, normal: shape.getNormal(new THREE.Vector3()) };
      });
      return { bounds, triangles };
    });
    this.#patches.set(row, patches);
    return patches;
  }

  /** Nearest mesh triangle, including steep features beside the radial ray. */
  nearest(px: number, py: number, pz: number, out: RadialHit) {
    this.#point.set(px, py, pz);
    const row = Math.floor(out.s / PER);
    const column = Math.floor(wrapAngle(out.a) / WALL_ANGLE_STEP);
    let best = Infinity;
    let outside = false;
    for (const offset of [0, -1, 1, -2, 2, -3, 3, -4, 4]) {
      const index = row + offset;
      if (index < this.#cave.firstRetainedRow()) continue;
      const patches = this.#rowPatches(index);
      // Start with the radial patch to cheaply prune the rest of each ring.
      for (let k = 0; k < SIDES; k++) {
        const shift = k % 2 ? -(k + 1) / 2 : k / 2;
        const patch = patches[(column + shift + SIDES) % SIDES];
        if (patch.bounds.distanceToPoint(this.#point) ** 2 > best) continue;
        for (const { shape, normal } of patch.triangles) {
          shape.closestPointToPoint(this.#point, this.#closest);
          const distance = this.#point.distanceToSquared(this.#closest);
          if (distance >= best) continue;
          best = distance;
          this.#nearestPoint.copy(this.#closest);
          this.#normal.copy(normal);
          outside =
            this.#delta
              .subVectors(this.#point, this.#nearestPoint)
              .dot(normal) > 0;
        }
      }
    }
    // Every candidate was pruned, which means the row window lies entirely
    // below the retained control range. Fail loudly instead of leaving stale
    // #nearestPoint/#normal behind as a silent pass-through.
    if (!Number.isFinite(best))
      throw new Error(
        `CaveRocks.nearest found no candidate near (${px}, ${py}, ${pz}) at s=${out.s}`,
      );
    const distance = Math.sqrt(best);
    out.dist = outside ? distance : -distance;
    if (distance > 1e-7) {
      this.#normal
        .subVectors(this.#point, this.#nearestPoint)
        .multiplyScalar((outside ? 1 : -1) / distance);
    }
    out.nx = this.#normal.x;
    out.ny = this.#normal.y;
    out.nz = this.#normal.z;
    out.hx = this.#nearestPoint.x;
    out.hy = this.#nearestPoint.y;
    out.hz = this.#nearestPoint.z;
    return out;
  }

  /** Drop the row caches outside the meshed chunk window. */
  pruneCaches(minChunk: number, maxChunk: number) {
    for (const row of this.#patches.keys()) {
      if (row < minChunk * SAMPLES || row > (maxChunk + 1) * SAMPLES)
        this.#patches.delete(row);
    }
    for (const row of this.#rings.keys()) {
      if (row < minChunk * SAMPLES || row > (maxChunk + 1) * SAMPLES + 1)
        this.#rings.delete(row);
    }
  }

  clear() {
    this.#patches.clear();
    this.#rings.clear();
  }
}
