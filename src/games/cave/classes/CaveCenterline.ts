// The cave centerline: a seeded 3D path the tube is swept along. Pure math:
// no scene, no mesh, no radius model. The cave re-exports the queries
// (center, tangent, frame) so its consumers keep one facade.

import { mulberry32 } from '../../../utilities/math';
import { caveHash, LEN, type Pt, SAMPLES } from './CaveGeometry';
import { config } from './Config';

/** one control point of the centerline: the position p and the direction d
 *  the Hermite segment leaves from */
interface Control {
  p: Pt;
  d: Pt;
}

/**
 * The cave centerline. A chain of cubic Hermite segments (one per
 * CAVE_SEGMENT_LENGTH), each turning the direction by a seeded random angle,
 * with a y damping that keeps the cave from ever diving straight down, so
 * the same seed always yields the same line.
 *
 * Control points stream in one per chunk and trim behind the meshed window;
 * the spawn chunk's controls stay, so the mouth never falls out of reach.
 */
export class CaveCenterline {
  #seed: number;
  #difficulty: number;
  /** centerline control points, grown one per chunk and trimmed on removal */
  #control: Control[] = [];
  /** The spawn lies in chunk 0, whose controls stay available after streaming. */
  #spawnControls: Control[] = [];
  /** chunk index of #control[0], the array is trimmed as chunks are removed */
  #controlOffset = 0;

  constructor(seed: number, difficulty: number) {
    this.#seed = seed;
    this.#difficulty = difficulty;
    this.#generateControl(0);
  }

  /** grow the control line: the next chunk starts where this one ends, in
   *  the current direction, and turns it by a seeded random angle. A y
   *  damping keeps the cave from ever diving straight down. */
  #generateControl(index: number) {
    const local = index - this.#controlOffset;
    if (local < this.#control.length) return;
    let p: Pt;
    let d: Pt;
    if (index === 0) {
      p = { x: 0, y: 0, z: 0 };
      d = { x: 0, y: 0, z: -1 };
    } else {
      const prev = this.#control[local - 1];
      const rng = mulberry32(caveHash(this.#seed, index));
      // a random rotation axis, rerolled when it lands near zero
      let ax = rng() * 2 - 1;
      let ay = rng() * 2 - 1;
      let az = rng() * 2 - 1;
      const alen = Math.sqrt(ax * ax + ay * ay + az * az);
      if (alen < 1e-3) {
        ax = 1;
        ay = 0;
        az = 0;
      } else {
        ax /= alen;
        ay /= alen;
        az /= alen;
      }
      const maxAngle =
        config.CAVE_TURN_BASE + config.CAVE_TURN_GROWTH * this.#difficulty;
      const angle = maxAngle * (0.35 + 0.65 * rng());
      d = { x: 0, y: 0, z: 0 };
      rotateAroundAxis(prev.d, ax, ay, az, angle, d);
      d.y *= 0.9; // gentle: the cave undulates, it never plunges
      const dlen = Math.sqrt(d.x * d.x + d.y * d.y + d.z * d.z) || 1;
      d.x /= dlen;
      d.y /= dlen;
      d.z /= dlen;
      p = {
        x: prev.p.x + prev.d.x * LEN,
        y: prev.p.y + prev.d.y * LEN,
        z: prev.p.z + prev.d.z * LEN,
      };
    }
    const control = { p, d };
    this.#control.push(control);
    if (index < 2) this.#spawnControls[index] = control;
  }

  /** make sure the control line reaches chunk index */
  ensureControl(index: number) {
    while (index - this.#controlOffset >= this.#control.length)
      this.#generateControl(this.#controlOffset + this.#control.length);
  }

  #controlAt(i: number) {
    return i < this.#controlOffset
      ? this.#spawnControls[i]
      : this.#control[i - this.#controlOffset];
  }

  /** Hermite centerline point of chunk i at normalized t, into out */
  centerInChunk(i: number, t: number, out: Pt) {
    this.ensureControl(i + 1);
    const a = this.#controlAt(i);
    const b = this.#controlAt(i + 1);
    const t2 = t * t;
    const t3 = t2 * t;
    const h00 = 2 * t3 - 3 * t2 + 1;
    const h10 = t3 - 2 * t2 + t;
    const h01 = -2 * t3 + 3 * t2;
    const h11 = t3 - t2;
    out.x = h00 * a.p.x + h10 * a.d.x * LEN + h01 * b.p.x + h11 * b.d.x * LEN;
    out.y = h00 * a.p.y + h10 * a.d.y * LEN + h01 * b.p.y + h11 * b.d.y * LEN;
    out.z = h00 * a.p.z + h10 * a.d.z * LEN + h01 * b.p.z + h11 * b.d.z * LEN;
  }

  /** Hermite centerline tangent (normalized) of chunk i at normalized t */
  tangentInChunk(i: number, t: number, out: Pt) {
    this.ensureControl(i + 1);
    const a = this.#controlAt(i);
    const b = this.#controlAt(i + 1);
    const t2 = t * t;
    const dx =
      (6 * t2 - 6 * t) * a.p.x +
      (3 * t2 - 4 * t + 1) * a.d.x * LEN +
      (-6 * t2 + 6 * t) * b.p.x +
      (3 * t2 - 2 * t) * b.d.x * LEN;
    const dy =
      (6 * t2 - 6 * t) * a.p.y +
      (3 * t2 - 4 * t + 1) * a.d.y * LEN +
      (-6 * t2 + 6 * t) * b.p.y +
      (3 * t2 - 2 * t) * b.d.y * LEN;
    const dz =
      (6 * t2 - 6 * t) * a.p.z +
      (3 * t2 - 4 * t + 1) * a.d.z * LEN +
      (-6 * t2 + 6 * t) * b.p.z +
      (3 * t2 - 2 * t) * b.d.z * LEN;
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    out.x = dx / len;
    out.y = dy / len;
    out.z = dz / len;
  }

  /** centerline point at arc s, into out */
  center(s: number, out: Pt) {
    const i = Math.max(0, Math.floor(s / LEN));
    this.centerInChunk(i, Math.min(1, (s - i * LEN) / LEN), out);
    return out;
  }

  /** centerline tangent at arc s, normalized, into out */
  tangent(s: number, out: Pt) {
    const i = Math.max(0, Math.floor(s / LEN));
    this.tangentInChunk(i, Math.min(1, (s - i * LEN) / LEN), out);
    return out;
  }

  /** the tube frame at arc s: tangent, normal and binormal. The normal is a
   *  pure function of the tangent (world-up anchored), so the frame is
   *  continuous across chunk borders without any carried state */
  frame(s: number, outT: Pt, outN: Pt, outB: Pt) {
    this.tangent(s, outT);
    this.frameFromTangent(outT, outN, outB);
    return { t: outT, n: outN, b: outB };
  }

  /** frame from a known tangent: world-up anchored normal, right-handed binormal */
  frameFromTangent(t: Pt, n: Pt, b: Pt) {
    let ux = 0;
    let uy = 1;
    let uz = 0;
    if (Math.abs(t.y) > 0.93) {
      ux = 1;
      uy = 0;
      uz = 0;
    }
    const dot = t.x * ux + t.y * uy + t.z * uz;
    let nx = ux - t.x * dot;
    let ny = uy - t.y * dot;
    let nz = uz - t.z * dot;
    const nlen = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    nx /= nlen;
    ny /= nlen;
    nz /= nlen;
    n.x = nx;
    n.y = ny;
    n.z = nz;
    b.x = t.y * nz - t.z * ny;
    b.y = t.z * nx - t.x * nz;
    b.z = t.x * ny - t.y * nx;
  }

  /** the first retained control chunk as an arc position: nothing behind it
   *  may be queried, the wall rays skip those slabs */
  firstRetainedS(): number {
    return this.#controlOffset * LEN;
  }

  /** the same bound as a rock-mesh row index: rows behind it are not meshed,
   *  the rock queries skip them */
  firstRetainedRow(): number {
    return this.#controlOffset * SAMPLES;
  }

  /** the control line only needs to reach one chunk past the meshed range,
   *  trim what fell behind, the remaining control points are absolute */
  trimTo(minChunk: number) {
    while (this.#controlOffset < minChunk && this.#control.length > 1) {
      this.#control.shift();
      this.#controlOffset++;
    }
  }

  /** drop every control point; the cave is not reusable after this */
  clear() {
    this.#control.length = 0;
    this.#spawnControls.length = 0;
    this.#controlOffset = 0;
  }
}

/** rotate the unit vector v around the unit axis (ax,ay,az) by angle,
 *  written into out. Rodrigues, no allocations. */
function rotateAroundAxis(
  v: Pt,
  ax: number,
  ay: number,
  az: number,
  angle: number,
  out: Pt,
) {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const t = 1 - c;
  const vx = v.x;
  const vy = v.y;
  const vz = v.z;
  out.x =
    (t * ax * ax + c) * vx +
    (t * ax * ay - s * az) * vy +
    (t * ax * az + s * ay) * vz;
  out.y =
    (t * ax * ay + s * az) * vx +
    (t * ay * ay + c) * vy +
    (t * ay * az - s * ax) * vz;
  out.z =
    (t * ax * az - s * ay) * vx +
    (t * ay * az + s * ax) * vy +
    (t * az * az + c) * vz;
}
