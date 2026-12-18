// The cave's radius model: how rough the rock is at an arc position (s) and
// a tube angle (a). Pure geometry on the seed — no scene, no centerline —
// so the mesh builder, the collision queries and the path check all read the
// same shape from one place. The same seed always yields the same cave.

import { clamp, mulberry32 } from '../../../utilities/math';
import {
  angleDistance,
  caveHash,
  LEN,
  PER,
  SAMPLES,
  SIDES,
  TWO_PI,
  wrapAngle,
} from './CaveGeometry';
import { config } from './Config';

/** one deterministic terrain feature cell: how rough the stretch is and which
 *  structures sit on it. Cached per cell so the radius hot path only reads
 *  numbers instead of re-hashing. */
export interface FeatureCell {
  /** 0..1 roughness of the stretch; the jump-ramp odds scale with it */
  volatility: number;
  /** smooth raised lane through the rough ground, or null */
  road: {
    centerS: number;
    halfLen: number;
    centerA: number;
    halfA: number;
    rise: number;
  } | null;
  /** rock columns rising off the floor */
  columns: {
    centerS: number;
    halfLen: number;
    angle: number;
    angleWidth: number;
    height: number;
    /** a full-height column spans floor to wall: it cannot be jumped */
    full: boolean;
  }[];
  /** a single launch ramp whose lip sits just before the volatile stretch */
  ramp: {
    centerS: number;
    halfLen: number;
    angle: number;
    angleWidth: number;
    height: number;
  } | null;
  /** one spinning coin pickup: its footprint on the driving band plus a
   *  stable key so a ball collects each coin only once per run */
  coins: {
    centerS: number;
    centerA: number;
    halfLen: number;
    halfA: number;
    key: number;
  }[];
  /** A bronze slab following any arc of the tunnel circumference. */
  wall: {
    /** leading face, where the step begins (the ball's collision plane) */
    centerS: number;
    halfLen: number;
    angle: number;
    angleWidth: number;
    /** Inward extrusion in generator units, compressed vertically with the cave. */
    height: number;
  } | null;
}

const NOISE_CELLS = Math.round(TWO_PI / config.CAVE_BUMP_ANGLE);

export class CaveTerrain {
  /** annealed difficulty of this cave: 0 at seed 0, CAVE_DIFFICULTY at
   *  CAVE_DIFFICULTY_SEED_BASE and beyond */
  public readonly difficulty: number;
  /** driving band half-width (rad) for this cave: CAVE_BAND_HALF_WIDTH at
   *  difficulty 0, narrowing to CAVE_BAND_HALF_WIDTH_MIN as the annealed
   *  difficulty rises, so the sides roughen faster in the wilder caves */
  public readonly bandHalfWidth: number;
  /** jump ramp dice for this cave: CAVE_RAMP_CHANCE at difficulty 0, rising
   *  to CAVE_RAMP_CHANCE_MAX, so the wilder caves launch more over rough
   *  ground */
  public readonly rampChance: number;

  #seed: number;
  /** long radius waves, seeded from the cave seed only so they are
   *  continuous over the whole cave */
  #waves: { freq: number; amp: number; phase: number }[] = [];
  #noiseSalt: number;
  /** cached feature descriptors, one per CAVE_FEATURE_CELL, rebuilt on
   *  demand and trimmed with the meshed window like the floor profiles */
  #featureCells = new Map<number, FeatureCell>();
  /** Floor profiles share the mesh grid, so a wheel never meets a hidden
   *  six-unit spike between the visible vertices. Each angular lane is kept
   *  independent: broadening a ramp along the road does not flatten it across X. */
  #floorProfiles = new Map<number, Float64Array>();

  constructor(seed: number) {
    this.#seed = seed;
    this.difficulty =
      clamp(Math.max(0, seed) / config.CAVE_DIFFICULTY_SEED_BASE, 0, 1) *
      config.CAVE_DIFFICULTY;
    this.bandHalfWidth =
      config.CAVE_BAND_HALF_WIDTH -
      (config.CAVE_BAND_HALF_WIDTH - config.CAVE_BAND_HALF_WIDTH_MIN) *
        this.difficulty;
    this.rampChance =
      config.CAVE_RAMP_CHANCE +
      (config.CAVE_RAMP_CHANCE_MAX - config.CAVE_RAMP_CHANCE) * this.difficulty;

    const rng = mulberry32(seed >>> 0);
    for (let k = 0; k < config.CAVE_HARMONICS; k++) {
      const wavelength = 250 + rng() * 650;
      this.#waves.push({
        freq: TWO_PI / wavelength,
        amp:
          (0.25 + rng() * 0.75) *
          (config.CAVE_WAVINESS / config.CAVE_HARMONICS) *
          (1 + 0.7 * this.difficulty),
        phase: rng() * TWO_PI,
      });
    }
    this.#noiseSalt = (seed ^ 0x51ab3f) >>> 0 || 1;
  }

  // ---------------------------------------------------------------------
  // Cache trimming: the mesh window streams, so the caches shrink with it.
  // ---------------------------------------------------------------------

  /** Trim the cached floor profiles and feature cells to the meshed window
   *  [minChunk, maxChunk]. Feature cells and mesh chunks have different
   *  lengths: preserve the path-adjusted future cells and every cell that
   *  can affect visible rock, because regenerating one would change the
   *  collision terrain under existing meshes. */
  pruneCaches(minChunk: number, maxChunk: number): void {
    for (const index of this.#floorProfiles.keys()) {
      if (index < minChunk - 1 || index > maxChunk + 1)
        this.#floorProfiles.delete(index);
    }
    const minCell = Math.floor((minChunk * LEN) / config.CAVE_FEATURE_CELL) - 1;
    for (const index of this.#featureCells.keys()) {
      if (index < minCell) this.#featureCells.delete(index);
    }
  }

  /** Drop every cached feature cell; the cave is disposed, never reused. */
  clearFeatureCells(): void {
    this.#featureCells.clear();
  }

  // ---------------------------------------------------------------------
  // Query API: the cave delegates these to the sensors, the balls, the path
  // check and the tests.
  // ---------------------------------------------------------------------

  /** the depth factor, public for the HUD and the tests */
  public depthAt(s: number) {
    return this.#depth(s);
  }

  /** Deterministic descriptor of one terrain feature cell, cached per cell.
   *  A seeded RNG makes the draws independent: volatility drives how likely
   *  a single jump ramp is placed just before the stretch, columns and roads
   *  are separate draws. */
  featureCell(index: number): FeatureCell {
    const cached = this.#featureCells.get(index);
    if (cached) return cached;
    const rng = mulberry32(caveHash(this.#seed, index * 7 + 11) || 1);
    const center = index * config.CAVE_FEATURE_CELL;
    const featureS = center + 70 + rng() * 140;
    // Depth scales the drawn features but never adds draws, so every seed
    // keeps the same feature layout and only its intensity grows
    const depth = this.#depth(center);
    const grow = 1 + config.CAVE_DEPTH_HEIGHT * depth;
    const widen = 1 + config.CAVE_DEPTH_CHANCE * depth;

    const columns: FeatureCell['columns'] = [];
    if (rng() < config.CAVE_COLUMN_CHANCE * widen) {
      // deeper cells pair their columns more often, and grow them taller
      const count = rng() < 0.45 - 0.3 * depth ? 1 : 2;
      for (let k = 0; k < count; k++) {
        const spread = count === 1 ? 0 : (k - 0.5) * (24 + rng() * 70);
        columns.push({
          centerS: featureS + spread,
          halfLen: (20 + rng() * 18) * grow,
          // In-band columns sit off the center line (never dead ahead) so a
          // car holding the line weaves past them; the rest grow on banks.
          angle:
            rng() < config.CAVE_COLUMN_IN_BAND_CHANCE + 0.15 * depth
              ? Math.PI + (rng() < 0.5 ? -1 : 1) * (0.12 + rng() * 0.13)
              : Math.PI + (rng() < 0.5 ? -1 : 1) * (0.5 + rng() * 0.55),
          angleWidth: (0.13 + rng() * 0.12) * (1 + 0.3 * depth),
          height:
            (config.CAVE_COLUMN_MIN +
              rng() * (config.CAVE_COLUMN_MAX - config.CAVE_COLUMN_MIN)) *
            grow,
          full: rng() < config.CAVE_COLUMN_FULL_HEIGHT_CHANCE + 0.15 * depth,
        });
      }
    }

    let road: FeatureCell['road'] = null;
    // the easy lane fades out with depth: deeper stretches earn their ground
    if (rng() < config.CAVE_ROAD_CHANCE * (1 - 0.35 * depth)) {
      road = {
        centerS: center + 40 + rng() * (config.CAVE_FEATURE_CELL - 80),
        halfLen: (config.CAVE_ROAD_LENGTH / 2) * (0.7 + 0.3 * rng()),
        // Mostly on the driving line, so a spawn on the center of the cave
        // lands on the lane instead of its lateral edge.
        centerA: Math.PI + (rng() - 0.5) * 0.3,
        halfA: config.CAVE_ROAD_WIDTH * (0.9 + 0.4 * rng()),
        rise: config.CAVE_ROAD_RISE * (0.7 + 0.3 * rng()),
      };
    }
    // A run of coins on the driving band: each coin gets its own footprint and
    // a stable key so a ball can collect it exactly once per run.
    const coins: FeatureCell['coins'] = [];
    if (rng() < config.CAVE_COIN_CHANCE) {
      const count =
        config.CAVE_COIN_MIN +
        Math.floor(rng() * (config.CAVE_COIN_MAX - config.CAVE_COIN_MIN + 1));
      const centerA = Math.PI + (rng() - 0.5) * 0.5;
      const runLen = (count - 1) * config.CAVE_COIN_SPACING;
      const start =
        center +
        30 +
        rng() * Math.max(1, config.CAVE_FEATURE_CELL - 60 - runLen);
      // The run shares one footprint width; the last draw keeps the feature
      // RNG stream aligned with the rest of the cave (same draw count as the
      // old boost pads, so no other feature's dice shift).
      const halfA = config.CAVE_COIN_HALF_A * (0.9 + 0.2 * rng());
      for (let k = 0; k < count; k++) {
        coins.push({
          centerS: start + k * config.CAVE_COIN_SPACING,
          centerA,
          halfLen: config.CAVE_COIN_HALF_LEN,
          halfA,
          key: index * 64 + k,
        });
      }
    }

    // Volatility is the roughness of the stretch: columns make it hard, a
    // smooth road makes it easy, and the base draw keeps it varied.
    let volatility = 0.2 + 0.8 * rng();
    if (columns.length > 0)
      volatility = Math.max(volatility, 0.55 + 0.45 * rng());
    if (road) volatility *= 0.55;
    // deeper stretches are rougher on top of whatever the draw said
    volatility = Math.min(1.6, volatility * (1 + 0.4 * depth));

    // A single jump ramp, placed just before the volatile stretch and more
    // probable the rougher that stretch is.
    let ramp: FeatureCell['ramp'] = null;
    if (rng() < volatility * this.rampChance) {
      const targetS = columns.length > 0 ? columns[0].centerS : featureS;
      ramp = {
        centerS: Math.max(
          center + 8,
          targetS - config.CAVE_RAMP_LEAD - rng() * 30,
        ),
        halfLen: config.CAVE_RAMP_LENGTH / 2,
        angle: Math.PI + (rng() - 0.5) * 0.5,
        angleWidth: (0.32 + rng() * 0.3) * (1 + 0.3 * depth),
        height: config.CAVE_RAMP_HEIGHT * (0.6 + 0.4 * rng()) * grow,
      };
    }

    // A slab around the circumference, placed last so it consumes fresh
    // RNG draws and leaves every other feature on the cave untouched.
    let wall: FeatureCell['wall'] = null;
    // Walls only exist once the cave has some depth: the opening stays an
    // easy runway, and the obstacles compound with everything else. The gate
    // is checked before the draw, so no other feature's RNG shifts.
    if (depth >= 0.15 && rng() < config.CAVE_WALL_CHANCE * widen) {
      const fraction =
        config.CAVE_WALL_MIN_FRACTION +
        rng() * (config.CAVE_WALL_MAX_FRACTION - config.CAVE_WALL_MIN_FRACTION);
      const halfLen = (config.CAVE_SEGMENT_LENGTH * fraction) / 2;
      const front =
        center +
        30 +
        rng() * Math.max(1, config.CAVE_FEATURE_CELL - 60 - halfLen);
      wall = {
        centerS: front,
        halfLen,
        angle: rng() < 0.4 ? Math.PI + (rng() - 0.5) * 0.9 : rng() * TWO_PI,
        angleWidth: config.CAVE_WALL_ANGLE * (0.7 + rng() * 1.4),
        height:
          (config.CAVE_WALL_MIN +
            rng() * (config.CAVE_WALL_MAX - config.CAVE_WALL_MIN)) *
          grow,
      };
    }

    const cell: FeatureCell = { volatility, road, columns, ramp, coins, wall };
    this.#featureCells.set(index, cell);
    return cell;
  }

  /** Radius profile sampled by the rock mesh and analytic sensor rays. */
  radius(s: number, a: number) {
    const floor = clamp(-Math.cos(a) * 2, 0, 1);
    if (floor === 0) return this.#rawRadius(s, a);
    const arc = Math.max(0, s);
    const index = Math.floor(arc / LEN);
    const profile = this.#floorProfile(index);
    const along = (arc - index * LEN) / PER;
    const row = Math.min(SAMPLES - 1, Math.floor(along));
    const forward = along - row;
    const around = (wrapAngle(a) * SIDES) / TWO_PI;
    const column = Math.floor(around) % SIDES;
    const across = around - Math.floor(around);
    const nextColumn = (column + 1) % SIDES;
    const first =
      profile[row * SIDES + column] * (1 - across) +
      profile[row * SIDES + nextColumn] * across;
    const second =
      profile[(row + 1) * SIDES + column] * (1 - across) +
      profile[(row + 1) * SIDES + nextColumn] * across;
    const ramp = first + (second - first) * forward;
    if (floor === 1) return ramp;
    // Blend into untouched side walls and ceiling outside the driving arc.
    const blend = floor * floor * (3 - 2 * floor);
    return this.#rawRadius(s, a) * (1 - blend) + ramp * blend;
  }

  /** 0..1 jump platform deck influence at (s, a), public for the brain */
  platformAt(s: number, a: number): number {
    return this.#rampInfluence(s, a);
  }

  /** The coin whose footprint contains (s, a), with its pickup influence and
   *  stable key, or null. Scans the feature cells around s. */
  coinUnder(s: number, a: number): { key: number; influence: number } | null {
    const cellIndex = Math.floor(s / config.CAVE_FEATURE_CELL);
    let best: { key: number; influence: number } | null = null;
    for (let i = cellIndex - 1; i <= cellIndex + 1; i++) {
      for (const coin of this.featureCell(i).coins) {
        const along = this.#smoothPulse(s, coin.centerS, coin.halfLen);
        if (along <= 0) continue;
        const acrossRaw = 1 - angleDistance(a, coin.centerA) / coin.halfA;
        if (acrossRaw <= 0) continue;
        const influence = along * acrossRaw;
        if (!best || influence > best.influence)
          best = { key: coin.key, influence };
      }
    }
    return best;
  }

  /** 0..1 coin footprint influence at (s, a); the sensors read it as a reward
   *  and the ball collects the coin it sits on */
  coinAt(s: number, a: number): number {
    return this.coinUnder(s, a)?.influence ?? 0;
  }

  /** Classify the cave surface at (s, a) for the sensors: -1 a rock column
   *  the ball must dodge or jump, +1 a coin (reward), 0 plain floor, wall,
   *  ramp or road. The bronze slabs are separate meshes and are classified by
   *  the ray that enters one, not here. */
  surfaceKindAt(s: number, a: number): -1 | 0 | 1 {
    if (this.coinAt(s, a) > 0.2) return 1;
    return this.#columnAt(s, a) ? -1 : 0;
  }

  // ---------------------------------------------------------------------
  // Internals the cave still reads while building meshes and slab collision.
  // ---------------------------------------------------------------------

  /** the long waves of the radius, continuous over the whole cave */
  waveRadius(s: number) {
    let r = config.CAVE_RADIUS;
    const progress = this.terrainProgress(s);
    // Deformation keeps growing past the terrain ramp: deep sections of a
    // run deform more than the mouth ever does.
    const depth = progress * (1 + config.CAVE_DEPTH_TERRAIN * this.#depth(s));
    for (let i = 0; i < this.#waves.length; i++) {
      const w = this.#waves[i];
      r += depth * w.amp * Math.sin(w.freq * s + w.phase);
    }
    return r;
  }

  /** terrain starts deliberately calm at the mouth, then eases into its
   *  full procedural roughness so the player has time to get grounded. */
  terrainProgress(s: number) {
    const t = Math.max(
      0,
      Math.min(1, (s - config.SPAWN_OFFSET) / config.CAVE_TERRAIN_RAMP),
    );
    return t * t * (3 - 2 * t);
  }

  /** Smooth raised road lane mask in 0..1. Damps the bump noise where it is
   *  high, so a road chunk genuinely reads and drives as smooth ground. */
  roadInfluence(s: number, a: number) {
    const cellIndex = Math.floor(s / config.CAVE_FEATURE_CELL);
    let influence = 0;
    for (let i = cellIndex - 1; i <= cellIndex + 1; i++) {
      const road = this.featureCell(i).road;
      if (!road) continue;
      const along = this.#smoothPulse(s, road.centerS, road.halfLen);
      if (along <= 0) continue;
      const acrossRaw = 1 - angleDistance(a, road.centerA) / road.halfA;
      if (acrossRaw <= 0) continue;
      const across = acrossRaw * acrossRaw * (3 - 2 * acrossRaw);
      influence = Math.max(influence, along * across);
    }
    return influence;
  }

  /** the bump in 0..1, for the vertex shade */
  bumpNoise01(s: number, a: number) {
    const u = s / config.CAVE_BUMP_WAVE;
    const v = (((a < 0 ? a + TWO_PI : a) / TWO_PI) * NOISE_CELLS) % NOISE_CELLS;
    const u0 = Math.floor(u);
    const v0 = Math.floor(v);
    const fu = u - u0;
    const fv = v - v0;
    const su = fu * fu * (3 - 2 * fu);
    const sv = fv * fv * (3 - 2 * fv);
    const v1 = (v0 + 1) % NOISE_CELLS;
    const n00 = this.#noiseCorner(u0, v0);
    const n10 = this.#noiseCorner(u0 + 1, v0);
    const n01 = this.#noiseCorner(u0, v1);
    const n11 = this.#noiseCorner(u0 + 1, v1);
    const nx0 = n00 + (n10 - n00) * su;
    const nx1 = n01 + (n11 - n01) * su;
    return nx0 + (nx1 - nx0) * sv;
  }

  // ---------------------------------------------------------------------
  // Cache maintenance: the streamed mesh window trims these as it moves.
  // ---------------------------------------------------------------------

  /** drop cached floor profiles outside [minIndex, maxIndex] */
  trimProfiles(minIndex: number, maxIndex: number) {
    for (const index of this.#floorProfiles.keys()) {
      if (index < minIndex || index > maxIndex)
        this.#floorProfiles.delete(index);
    }
  }

  /** drop cached feature cells before minIndex, as the meshed window moves
   *  on. Cells at or after it stay: regenerating them would change collision
   *  terrain under existing meshes. */
  trimCellsBefore(minIndex: number) {
    for (const index of this.#featureCells.keys()) {
      if (index < minIndex) this.#featureCells.delete(index);
    }
  }

  /** drop every cached cell and profile; the cave is being discarded */
  clear() {
    this.#featureCells.clear();
    this.#floorProfiles.clear();
  }

  // ---------------------------------------------------------------------
  // The radius model itself.
  // ---------------------------------------------------------------------

  /** 0 at the mouth, growing to 1 over CAVE_DEPTH_RAMP: the feature
   *  variation compounds with depth, so deep sections are wilder than the
   *  first ones a ball ever sees */
  #depth(s: number) {
    const t = (s - config.SPAWN_OFFSET) / config.CAVE_DEPTH_RAMP;
    return clamp(t, 0, 1);
  }

  #smoothPulse(s: number, center: number, halfWidth: number) {
    const t = 1 - Math.abs(s - center) / halfWidth;
    if (t <= 0) return 0;
    return t * t * (3 - 2 * t);
  }

  /** Plateau across the driving band: one over the whole inner span, then
   *  a smooth fall to zero just past the band edge, into the banks. Used
   *  by band-wide features (the launch ramp) so their deck never crowns
   *  the band and tips a car driving beside its center. */
  #plateauAcross(a: number, inner: number, outer: number) {
    const d = angleDistance(a, Math.PI);
    if (d <= inner) return 1;
    if (d >= outer) return 0;
    const t = (d - inner) / (outer - inner);
    return 1 - t * t * (3 - 2 * t);
  }

  /** Smooth 1..0 mask of the flat driving band centered on the cave floor
   *  (a = PI): one at the center, zero at the band edge and beyond. */
  #bandInfluence(a: number) {
    const d = angleDistance(a, Math.PI);
    if (d >= this.bandHalfWidth) return 0;
    const t = 1 - d / this.bandHalfWidth;
    return t * t * (3 - 2 * t);
  }

  /** Steep side walls: outside the driving band the floor is raised
   *  quadratically toward the tube wall, so most of the cross-section stays
   *  a flat plateau and the sides read as cliffs. */
  #bankRise(a: number) {
    const d = angleDistance(a, Math.PI);
    const x = d - this.bandHalfWidth;
    if (x <= 0) return 0;
    const edge = Math.PI / 2 - this.bandHalfWidth;
    const t = Math.min(1, x / edge);
    return config.CAVE_BANK_RISE * t * t;
  }

  /** Inward radial cuts make raised road lanes, rock columns and jump ramps.
   *  They are part of the analytic radius, so rendering, rays and wheel
   *  contact all agree without a second obstacle system. */
  #featureRadiusDelta(s: number, a: number) {
    const progress = this.terrainProgress(s);
    if (progress <= 0) return 0;

    const cellIndex = Math.floor(s / config.CAVE_FEATURE_CELL);
    let delta = 0;
    for (let i = cellIndex - 1; i <= cellIndex + 1; i++) {
      const cell = this.featureCell(i);
      for (const column of cell.columns) {
        const along = this.#smoothPulse(s, column.centerS, column.halfLen);
        if (along <= 0) continue;
        const angular = Math.exp(
          -(angleDistance(a, column.angle) ** 2) /
            (2 * column.angleWidth * column.angleWidth),
        );
        // A full-height column cuts down to the floor clamp, so it spans
        // the whole cave: it cannot be jumped, only gone around.
        const cut = column.full
          ? this.waveRadius(s) - config.CAVE_MIN_RADIUS + 40
          : column.height;
        delta -= progress * along * angular * cut;
      }

      const ramp = cell.ramp;
      if (!ramp) continue;
      const along = this.#rampAlong(ramp, s);
      if (along <= 0) continue;
      // Plateau across the whole band (the deck never crowns it and tips
      // a car driving beside its center), falling away into the banks.
      const angular = this.#plateauAcross(
        a,
        this.bandHalfWidth * 0.9,
        this.bandHalfWidth + 0.25,
      );
      delta -= progress * along * angular * ramp.height;
    }
    return delta;
  }

  /** one corner of the bump noise grid, deterministic in (i, j, seed) */
  #noiseCorner(i: number, j: number) {
    let h =
      (this.#noiseSalt | 0) ^
      Math.imul(i | 0, 0x85ebca6b) ^
      Math.imul(j | 0, 0xc2b2ae35);
    h = Math.imul(h ^ (h >>> 13), 0x2f1b66d9);
    h ^= h >>> 16;
    return ((h >>> 0) % 4096) / 4096;
  }

  /** fine bumpy skin: the 0..1 noise skin (#bumpNoise01) scaled to this
   *  cave's amplitude and signed around zero. The angle wraps on an integer
   *  number of cells so the seam of the tube is seamless. */
  #bump(s: number, a: number) {
    const amp =
      (16 + 24 * this.difficulty) *
      this.terrainProgress(s) *
      (1 + config.CAVE_DEPTH_TERRAIN * this.#depth(s));
    return (this.bumpNoise01(s, a) - 0.5) * 2 * amp;
  }

  /** 0..1 along-deck influence of one ramp at arc s: a smoothstep climb, a
   *  flat lip, then an abrupt linear cut so the deck ends in a shear face
   *  and a ball leaving the lip keeps flying instead of hugging a slope. */
  #rampAlong(ramp: NonNullable<FeatureCell['ramp']>, s: number) {
    const span = ramp.halfLen * 2;
    const f = (s - (ramp.centerS - span)) / span;
    if (f <= 0 || s > ramp.centerS + config.CAVE_RAMP_LIP_DROP) return 0;
    // Hold the top flat over the last stretch so the lip reads as a real
    // jump platform instead of a single ridge.
    const g = f >= 0.8 ? 1 : f / 0.8;
    let along = g * g * (3 - 2 * g);
    if (s > ramp.centerS) {
      along *= 1 - (s - ramp.centerS) / config.CAVE_RAMP_LIP_DROP;
    }
    return along;
  }

  /** 0..1 ramp deck mask (climb, lip and back cut), the on-platform input */
  #rampInfluence(s: number, a: number) {
    const cellIndex = Math.floor(s / config.CAVE_FEATURE_CELL);
    let influence = 0;
    for (let i = cellIndex - 1; i <= cellIndex + 1; i++) {
      const ramp = this.featureCell(i).ramp;
      if (!ramp) continue;
      const along = this.#rampAlong(ramp, s);
      if (along <= 0) continue;
      const angular = this.#plateauAcross(
        a,
        this.bandHalfWidth * 0.9,
        this.bandHalfWidth + 0.25,
      );
      influence = Math.max(influence, along * angular);
    }
    return influence;
  }

  /** Original rock profile, before the directional floor ramp pass. The flat
   *  driving band keeps no bump skin and only a sliver of the long waves;
   *  outside it the floor rises steeply into the side walls. A road lane
   *  raises the floor and damps the bump noise, so it drives smooth. */
  #rawRadius(s: number, a: number) {
    const road = this.roadInfluence(s, a);
    const band = this.#bandInfluence(a);
    // The band keeps only a sliver of the long waves; the rest of the wave
    // breathing ramps back in over the bank span (mirroring the bank's own
    // quadratic), so the ledge between the flat plateau and the breathing
    // tube is a gentle shoulder instead of a step that tips slow cars.
    const d = angleDistance(a, Math.PI);
    let waveKeep = 1 - config.CAVE_BAND_WAVE_DAMP;
    const x = d - this.bandHalfWidth;
    if (x > 0) {
      const edge = Math.PI / 2 - this.bandHalfWidth;
      waveKeep = Math.min(
        1,
        waveKeep + (1 - waveKeep) * ((x / edge) * (x / edge)),
      );
    }
    const wave =
      config.CAVE_RADIUS + (this.waveRadius(s) - config.CAVE_RADIUS) * waveKeep;
    const bump = this.#bump(s, a) * (1 - road) * (1 - band);
    const r =
      wave +
      bump +
      this.#featureRadiusDelta(s, a) -
      road * config.CAVE_ROAD_RISE * this.terrainProgress(s) -
      this.#bankRise(a) * this.terrainProgress(s);
    return Math.max(r, config.CAVE_MIN_RADIUS);
  }

  #floorProfile(index: number) {
    const cached = this.#floorProfiles.get(index);
    if (cached) return cached;
    const rise = config.CAVE_FLOOR_MAX_CLIMB / config.CAVE_VERTICAL_SCALE;
    const stepRise = rise * PER;
    const drop = config.CAVE_FLOOR_MAX_DROP / config.CAVE_VERTICAL_SCALE;
    const stepDrop = drop * PER;
    // Features only subtract radius. This upper bound guarantees that no
    // farther peak can affect this chunk, keeping independently built chunk
    // edges identical regardless of generation/query order.
    const depthScale = 1 + config.CAVE_DEPTH_TERRAIN;
    const maxRadius =
      config.CAVE_RADIUS +
      depthScale * this.#waves.reduce((sum, wave) => sum + wave.amp, 0) +
      depthScale * (16 + 24 * this.difficulty);
    const lookAhead =
      Math.ceil((maxRadius - config.CAVE_MIN_RADIUS) / stepRise) + 1;
    const last = SAMPLES + lookAhead;
    const profile = new Float64Array((SAMPLES + 1) * SIDES);
    for (let k = 0; k < SIDES; k++) {
      const angle = (k * TWO_PI) / SIDES;
      let nextRadius = Infinity;
      for (let j = last; j >= 0; j--) {
        const arc = index * LEN + j * PER;
        // Smaller radius raises the floor. The uphill slope is bounded so a
        // distant peak is climbed gradually; the downhill drop is bounded
        // too, so a slow car noses over a ramp lip or a lane edge instead
        // of flipping over it. Fast cars still leave the ground: the capped
        // drop outruns gravity at driving speed.
        const raw = this.#rawRadius(arc, angle);
        // A ramp's back cut is a deliberate shear face: the deck ends and the
        // ground drops away within CAVE_RAMP_LIP_DROP, so the gentle drop cap
        // must not re-smooth it into the long unwind it replaces.
        const cutAllowance = this.#rampCutDrop(arc, angle);
        nextRadius =
          nextRadius === Infinity
            ? raw
            : Math.min(
                Math.max(raw, nextRadius - stepDrop - cutAllowance),
                nextRadius + stepRise,
              );
        if (j <= SAMPLES) profile[j * SIDES + k] = nextRadius;
      }
    }
    this.#floorProfiles.set(index, profile);
    return profile;
  }

  /** extra floor-profile drop allowed inside a ramp's back cut, 0 elsewhere.
   *  The cut spans the band plateau, so the allowance follows the same
   *  angular mask and covers deck-height steps inside CAVE_RAMP_LIP_DROP. */
  #rampCutDrop(s: number, a: number) {
    const plateau = this.#plateauAcross(
      a,
      this.bandHalfWidth * 0.9,
      this.bandHalfWidth + 0.25,
    );
    if (plateau <= 0) return 0;
    const ramp = this.featureCell(
      Math.floor(s / config.CAVE_FEATURE_CELL),
    ).ramp;
    if (!ramp) return 0;
    if (s <= ramp.centerS || s > ramp.centerS + config.CAVE_RAMP_LIP_DROP)
      return 0;
    return ramp.height * plateau;
  }

  /** true when (s, a) lies inside a rock column footprint: the same along and
   *  angular masks the radius cut uses, so the class matches the geometry */
  #columnAt(s: number, a: number): boolean {
    if (this.terrainProgress(s) <= 0) return false;
    const cellIndex = Math.floor(s / config.CAVE_FEATURE_CELL);
    for (let i = cellIndex - 1; i <= cellIndex + 1; i++) {
      for (const column of this.featureCell(i).columns) {
        if (this.#smoothPulse(s, column.centerS, column.halfLen) <= 0) continue;
        const angular = Math.exp(
          -(angleDistance(a, column.angle) ** 2) /
            (2 * column.angleWidth * column.angleWidth),
        );
        if (angular > 0.1) return true;
      }
    }
    return false;
  }
}
