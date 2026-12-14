import * as THREE from 'three';
import { clamp, mulberry32 } from '../../../utilities/math';
import caveWallTextureUrl from '../assets/cave-wall.jpg';
import obstacleRockTextureUrl from '../assets/obstacle-rock.jpg';
import { config } from './Config';
import { PathCheck } from './PathCheck';
import { type WallContact, WallSolid } from './WallSolid';

/** plain 3D point, no allocation churn in the query hot paths */
interface Pt {
  x: number;
  y: number;
  z: number;
}

interface RockPatch {
  bounds: THREE.Box3;
  triangles: { shape: THREE.Triangle; normal: THREE.Vector3 }[];
}

/** one streamed segment: control points at both ends plus precomputed
 *  samples of the centerline, its frame and its base radius */
interface ChunkData {
  index: number;
  /** (cx,cy,cz, tx,ty,tz, nx,ny,nz, bx,by,bz, baseRadius) per sample */
  samples: Float32Array;
  mesh: THREE.Mesh | null;
  gates: THREE.Mesh[];
  /** spinning coin pickups floating over this chunk's coin footprints */
  coins: THREE.Mesh[];
  /** Closed bronze obstacle meshes, separate from the rock tube. */
  walls: THREE.Mesh[];
}

/** one deterministic terrain feature cell: how rough the stretch is and which
 *  structures sit on it. Cached per cell so the radius hot path only reads
 *  numbers instead of re-hashing. */
interface FeatureCell {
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

const SAMPLES = config.CAVE_CHUNK_SAMPLES;
const SIDES = config.CAVE_SIDES;
const LEN = config.CAVE_SEGMENT_LENGTH;
const PER = LEN / SAMPLES;
/** tube texture tiling: world units per tile along the tube and tiles around
 *  the ring. The ring is roughly 2*pi*CAVE_RADIUS, so ten tiles around and a
 *  56-unit tile along the tube stay close to square. */
const TUBE_TILE = 56;
const TUBE_TILES_AROUND = 10;
/** obstacle photo: one world-space tile covers this many units */
const WALL_TILE = 24;

/** The obstacle slabs are built from shared collision vertices with hard
 *  edges and no usable UVs, so the rock photo is sampled on the three world
 *  planes and blended by the face normal. World space also keeps every slab
 *  from showing the same crop of the texture. */
const WALL_TRIPLANAR_FRAGMENT = `
	vec3 wallBlend = pow( abs( vWallNormal ), vec3( 4.0 ) );
	wallBlend /= max( wallBlend.x + wallBlend.y + wallBlend.z, 1e-4 );
	vec4 wallSample =
		texture2D( map, vWallWorld.zy / ${WALL_TILE.toFixed(1)} ) * wallBlend.x +
		texture2D( map, vWallWorld.xz / ${WALL_TILE.toFixed(1)} ) * wallBlend.y +
		texture2D( map, vWallWorld.xy / ${WALL_TILE.toFixed(1)} ) * wallBlend.z;
	diffuseColor *= wallSample;
`;
const TWO_PI = Math.PI * 2;
const NOISE_CELLS = Math.round(TWO_PI / config.CAVE_BUMP_ANGLE);
const WALL_ANGLE_STEP = TWO_PI / SIDES;

/** Nearest rendered rock triangle and the corresponding cave coordinate. */
export interface RadialHit {
  s: number;
  a: number;
  /** Signed world distance, negative inside the cave, positive in the rock. */
  dist: number;
  /** Outward surface normal (toward the rock) at the hit. */
  nx: number;
  ny: number;
  nz: number;
  /** the surface point itself */
  hx: number;
  hy: number;
  hz: number;
}

interface WallFace {
  /** signed world distance, positive on the outside of the slab */
  dist: number;
  nx: number;
  ny: number;
  nz: number;
}

interface WallBounds {
  front: number;
  back: number;
  topY: number;
  top: number;
  across: number;
  halfAcross: number;
  frontFace?: WallFace;
  backFace?: WallFace;
}

/**
 * The cave. A tube swept along a seeded 3D centerline: the centerline is a
 * chain of cubic Hermite segments (one per CAVE_SEGMENT_LENGTH), each turning
 * the direction by a seeded random angle, and the radius is a base plus long
 * seeded waves plus a fine value-noise skin, so the same seed always yields
 * the same cave. Sphere contacts use the sampled rock mesh;
 * bronze slabs share triangle geometry between rendering and collisions.
 * Old segments are disposed in real time as the balls pass.
 */
export class Cave {
  public seed: number;
  public difficulty: number;
  /** driving band half-width (rad) for this cave: CAVE_BAND_HALF_WIDTH at
   *  difficulty 0, narrowing to CAVE_BAND_HALF_WIDTH_MIN as the annealed
   *  difficulty rises, so the sides roughen faster in the wilder caves */
  public bandHalfWidth: number;
  /** jump ramp dice for this cave: CAVE_RAMP_CHANCE at difficulty 0, rising
   *  to CAVE_RAMP_CHANCE_MAX, so the wilder caves launch more over rough
   *  ground */
  public rampChance: number;
  /** arc position of every gate, gate i sits at (i + 1) * GATE_SPACING */
  public gatePositions: number[] = [];
  /** gate meshes by gate index, created with the chunk that owns the gate */
  public gateMeshes: (THREE.Mesh | null)[] = [];

  /** active chunks with their meshes, keyed by chunk index */
  #chunks = new Map<number, ChunkData>();
  /** centerline control points, grown one per chunk and trimmed on removal */
  #control: { p: Pt; d: Pt }[] = [];
  /** The spawn lies in chunk 0, whose controls stay available after streaming. */
  #spawnControls: { p: Pt; d: Pt }[] = [];
  /** chunk index of #control[0], the array is trimmed as chunks are removed */
  #controlOffset = 0;
  /** long radius waves, seeded from the cave seed only so they are
   *  continuous over the whole cave */
  #waves: { freq: number; amp: number; phase: number }[] = [];
  #noiseSalt: number;
  #scene: THREE.Scene;
  #material: THREE.MeshLambertMaterial;
  #rockTexture: THREE.Texture;
  #obstacleTexture: THREE.Texture;
  #gateMaterial: THREE.MeshBasicMaterial;
  /** scratch origin/direction for wallRayDistance, reused so a ray never allocates */
  #rayOrigin = new THREE.Vector3();
  #rayDirection = new THREE.Vector3();
  #coinGeometry: THREE.CylinderGeometry;
  #coinMaterial: THREE.MeshBasicMaterial;
  #wallMaterial: THREE.MeshStandardMaterial;

  constructor(seed: number, scene: THREE.Scene) {
    this.seed = seed;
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

    for (let i = 0; i < config.GATES_PER_SEED; i++)
      this.gatePositions.push((i + 1) * config.GATE_SPACING);
    this.gateMeshes = new Array(config.GATES_PER_SEED).fill(null);

    this.#scene = scene;
    // Tiling lives in the tube UVs (see the mesh builder), so the texture is
    // used as-is. 36.87deg (atan 3/4) is deliberate: ten tiles around the
    // ring land on the integer lattice (6, 8) after that rotation, so the
    // ring still closes with no seam while the pattern runs diagonally and
    // the repeat reads as rock grain instead of a grid.
    this.#rockTexture = this.#loadTexture(caveWallTextureUrl);
    this.#rockTexture.rotation = Math.atan2(3, 4);
    this.#obstacleTexture = this.#loadTexture(obstacleRockTextureUrl);
    this.#material = new THREE.MeshLambertMaterial({
      color: new THREE.Color(config.CAVE_COLOR),
      map: this.#rockTexture,
      vertexColors: true,
      side: THREE.DoubleSide,
    });
    this.#gateMaterial = new THREE.MeshBasicMaterial({
      color: new THREE.Color(config.GATE_COLORS[0]),
      transparent: true,
      opacity: 0.28,
    });
    this.#coinGeometry = new THREE.CylinderGeometry(
      config.CAVE_COIN_RADIUS,
      config.CAVE_COIN_RADIUS,
      config.CAVE_COIN_THICKNESS,
      20,
    );
    this.#coinMaterial = new THREE.MeshBasicMaterial({
      color: new THREE.Color(config.CAVE_COIN_COLOR),
    });
    this.#wallMaterial = new THREE.MeshStandardMaterial({
      color: new THREE.Color(...config.CAVE_WALL_COLOR),
      map: this.#obstacleTexture,
      emissive: 0x141414,
      roughness: 0.95,
      metalness: 0,
      side: THREE.DoubleSide,
    });
    this.#wallMaterial.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          '#include <common>\nvarying vec3 vWallWorld;\nvarying vec3 vWallNormal;',
        )
        .replace(
          '#include <begin_vertex>',
          '#include <begin_vertex>\n\tvWallWorld = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;',
        )
        .replace(
          '#include <beginnormal_vertex>',
          '#include <beginnormal_vertex>\n\tvWallNormal = normalize( mat3( modelMatrix ) * objectNormal );',
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          '#include <common>\nvarying vec3 vWallWorld;\nvarying vec3 vWallNormal;',
        )
        .replace('#include <map_fragment>', WALL_TRIPLANAR_FRAGMENT);
    };

    this.#generateControl(0);
    this.#pathCheck.run(
      this,
      config.SPAWN_OFFSET +
        config.GATES_PER_SEED * config.GATE_SPACING +
        config.CAVE_FEATURE_CELL * 2,
    );
  }

  /** deterministic 32-bit mix of the seed and a chunk index */
  #hash(index: number) {
    let h = (this.seed | 0) ^ Math.imul(index | 0, 0x9e3779b9);
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    return (h ^ (h >>> 16)) >>> 0;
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
      const rng = mulberry32(this.#hash(index));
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
        config.CAVE_TURN_BASE + config.CAVE_TURN_GROWTH * this.difficulty;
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

  #ensureControl(index: number) {
    while (index - this.#controlOffset >= this.#control.length)
      this.#generateControl(this.#controlOffset + this.#control.length);
  }

  #controlAt(i: number) {
    return i < this.#controlOffset
      ? this.#spawnControls[i]
      : this.#control[i - this.#controlOffset];
  }

  /** Hermite centerline point of chunk i at normalized t, into out */
  #centerInChunk(i: number, t: number, out: Pt) {
    this.#ensureControl(i + 1);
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
  #tangentInChunk(i: number, t: number, out: Pt) {
    this.#ensureControl(i + 1);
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

  /** Load one of the bundled photo textures. The load is asynchronous, so
   *  the material keeps its flat tint until the image arrives. Headless
   *  processes (tests) have no Image and get an empty texture instead of a
   *  throw. */
  #loadTexture(url: string) {
    const texture =
      typeof Image === 'undefined'
        ? new THREE.Texture()
        : new THREE.TextureLoader().load(url);
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    texture.encoding = THREE.sRGBEncoding;
    texture.anisotropy = 4;
    return texture;
  }

  /** terrain starts deliberately calm at the mouth, then eases into its
   *  full procedural roughness so the player has time to get grounded. */
  #terrainProgress(s: number) {
    const t = Math.max(
      0,
      Math.min(1, (s - config.SPAWN_OFFSET) / config.CAVE_TERRAIN_RAMP),
    );
    return t * t * (3 - 2 * t);
  }

  /** the long waves of the radius, continuous over the whole cave */
  #waveRadius(s: number) {
    let r = config.CAVE_RADIUS;
    const progress = this.#terrainProgress(s);
    // Deformation keeps growing past the terrain ramp: deep sections of a
    // run deform more than the mouth ever does.
    const depth = progress * (1 + config.CAVE_DEPTH_TERRAIN * this.#depth(s));
    for (let i = 0; i < this.#waves.length; i++) {
      const w = this.#waves[i];
      r += depth * w.amp * Math.sin(w.freq * s + w.phase);
    }
    return r;
  }

  #angleDistance(a: number, b: number) {
    const d = Math.abs(a - b) % TWO_PI;
    return d > Math.PI ? TWO_PI - d : d;
  }

  #smoothPulse(s: number, center: number, halfWidth: number) {
    const t = 1 - Math.abs(s - center) / halfWidth;
    if (t <= 0) return 0;
    return t * t * (3 - 2 * t);
  }

  /** cached feature descriptors, one per CAVE_FEATURE_CELL, rebuilt on
   *  demand and trimmed with the meshed window like the floor profiles */
  #featureCells = new Map<number, FeatureCell>();

  /** the path guarantee, run once in the constructor; its result feeds the
   *  tests and the `?path=1` debug overlay */
  #pathCheck = new PathCheck();
  #debugPathGroup: THREE.Group | null = null;

  /** the depth factor, public for the HUD and the tests */
  public depthAt(s: number) {
    return this.#depth(s);
  }

  /** 0 at the mouth, growing to 1 over CAVE_DEPTH_RAMP: the feature
   *  variation compounds with depth, so deep sections are wilder than the
   *  first ones a ball ever sees */
  #depth(s: number) {
    const t = (s - config.SPAWN_OFFSET) / config.CAVE_DEPTH_RAMP;
    return clamp(t, 0, 1);
  }

  /** cached feature cell, exposed for the path check and debug tooling */
  featureCell(index: number): FeatureCell {
    return this.#featureCell(index);
  }

  /** Deterministic descriptor of one terrain feature cell. A seeded RNG makes
   *  the draws independent: volatility drives how likely a single jump ramp is
   *  placed just before the stretch, columns and roads are separate draws. */
  #featureCell(index: number): FeatureCell {
    const cached = this.#featureCells.get(index);
    if (cached) return cached;
    const rng = mulberry32(this.#hash(index * 7 + 11) || 1);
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

  /** Smooth raised road lane mask in 0..1. Damps the bump noise where it is
   *  high, so a road chunk genuinely reads and drives as smooth ground. */
  #roadInfluence(s: number, a: number) {
    const cellIndex = Math.floor(s / config.CAVE_FEATURE_CELL);
    let influence = 0;
    for (let i = cellIndex - 1; i <= cellIndex + 1; i++) {
      const road = this.#featureCell(i).road;
      if (!road) continue;
      const along = this.#smoothPulse(s, road.centerS, road.halfLen);
      if (along <= 0) continue;
      const acrossRaw = 1 - this.#angleDistance(a, road.centerA) / road.halfA;
      if (acrossRaw <= 0) continue;
      const across = acrossRaw * acrossRaw * (3 - 2 * acrossRaw);
      influence = Math.max(influence, along * across);
    }
    return influence;
  }

  #wallHalfAngle(wall: NonNullable<FeatureCell['wall']>) {
    return Math.min(wall.angleWidth * 1.5, Math.PI * 0.75);
  }

  #wallAngularHeight(wall: NonNullable<FeatureCell['wall']>, a: number) {
    // Generated end columns sit exactly on this boundary. Roundoff must not
    // collapse their extrusion and leave zero-area front/side triangles.
    if (this.#angleDistance(a, wall.angle) > this.#wallHalfAngle(wall) + 1e-10)
      return 0;
    return 1;
  }

  /** Match the float32 center, frame and final vertices in #buildChunk. */
  #rockVertex(arc: number, angle: number) {
    const center = this.center(arc, { x: 0, y: 0, z: 0 });
    const t = { x: 0, y: 0, z: 0 },
      n = { ...t },
      b = { ...t };
    this.frame(arc, t, n, b);
    const r = this.radius(arc, angle),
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

  /** Interpolate the same triangles as the sampled rock mesh. */
  #renderedSurface(s: number, a: number) {
    const along = s / PER;
    const around = (((a % TWO_PI) + TWO_PI) % TWO_PI) / WALL_ANGLE_STEP;
    const s0 = Math.floor(along) * PER;
    const a0 = Math.floor(around) * WALL_ANGLE_STEP;
    const u = along - Math.floor(along),
      v = around - Math.floor(around);
    const vertex = (arc: number, angle: number) => this.#rockVertex(arc, angle);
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

  /** Extrude toward the centerline, then apply the tunnel's vertical scale. */
  #wallDeck(wall: NonNullable<FeatureCell['wall']>, s: number, a: number) {
    const base = this.#renderedSurface(s, a);
    const center = this.center(s, { x: 0, y: 0, z: 0 });
    const cut =
      wall.height * this.#terrainProgress(s) * this.#wallAngularHeight(wall, a);
    const scale =
      cut /
      Math.max(
        1,
        Math.hypot(base.x - center.x, base.y - center.y, base.z - center.z),
      );
    return {
      x: base.x + (center.x - base.x) * scale,
      y: (base.y + (center.y - base.y) * scale) * config.CAVE_VERTICAL_SCALE,
      z: base.z + (center.z - base.z) * scale,
    };
  }

  #wallTopY(wall: NonNullable<FeatureCell['wall']>, s: number, a: number) {
    return this.#wallDeck(wall, s, a).y;
  }

  /** Use the exact end-face vertices for rendering and world-space contact. */
  #wallFaces = new Map<number, Float32Array>();

  #wallFacePositions(wall: NonNullable<FeatureCell['wall']>, s: number) {
    const cached = this.#wallFaces.get(s);
    if (cached) return cached;
    const halfAngle = this.#wallHalfAngle(wall);
    const start = wall.angle - halfAngle,
      end = wall.angle + halfAngle;
    const angles = [start];
    for (
      let a = (Math.floor(start / WALL_ANGLE_STEP) + 1) * WALL_ANGLE_STEP;
      a < end - 1e-7;
      a += WALL_ANGLE_STEP
    )
      angles.push(a);
    angles.push(end);
    const positions = new Float32Array(angles.length * 6);
    for (let j = 0; j < angles.length; j++) {
      const a = angles[j];
      const base = this.#renderedSurface(s, a);
      const vertex = j * 6;
      const deck = this.#wallDeck(wall, s, a);
      positions[vertex] = base.x;
      positions[vertex + 3] = deck.x;
      positions[vertex + 1] = base.y * config.CAVE_VERTICAL_SCALE;
      positions[vertex + 4] = deck.y;
      positions[vertex + 2] = base.z;
      positions[vertex + 5] = deck.z;
    }
    this.#wallFaces.set(s, positions);
    return positions;
  }

  #wallSolids = new Map<number, WallSolid>();

  #wallSolid(wall: NonNullable<FeatureCell['wall']>) {
    const cached = this.#wallSolids.get(wall.centerS);
    if (cached) return cached;
    const back = wall.centerS + wall.halfLen * 2;
    const arcs = [wall.centerS];
    for (
      let s = (Math.floor(wall.centerS / PER) + 1) * PER;
      s < back - 1e-7;
      s += PER
    )
      arcs.push(s);
    arcs.push(back);
    const rows = arcs.map((s) => this.#wallFacePositions(wall, s));
    const tangent = this.tangent(wall.centerS, { x: 0, y: 0, z: 0 });
    const solid = new WallSolid(
      rows,
      new THREE.Vector3(
        tangent.x,
        tangent.y * config.CAVE_VERTICAL_SCALE,
        tangent.z,
      ),
    );
    this.#wallSolids.set(wall.centerS, solid);
    return solid;
  }

  /** Distance to the wall's front or back face, or null when the slab has
   *  no such face. Callers keep the field optional, so a missing face
   *  degrades to "no face info" instead of crashing the physics step. */
  #wallFaceDistance(
    wall: NonNullable<FeatureCell['wall']>,
    _s: number,
    point: Pt,
    direction: number,
  ): WallFace | null {
    return this.#wallSolid(wall).contact(
      point.x,
      point.y,
      point.z,
      Infinity,
      direction < 0 ? 'front' : 'back',
    );
  }

  /** Exact sphere contact with the triangles used to draw the bronze slabs. */
  public wallContact(
    x: number,
    y: number,
    z: number,
    radius: number,
    s: number,
  ): WallContact | null {
    const cell = Math.floor(s / config.CAVE_FEATURE_CELL);
    let best: WallContact | null = null;
    for (let i = cell - 1; i <= cell + 1; i++) {
      const wall = this.#featureCell(i).wall;
      if (
        !wall ||
        s < wall.centerS - 30 ||
        s > wall.centerS + wall.halfLen * 2 + 30
      )
        continue;
      const hit = this.#wallSolid(wall).contact(x, y, z, radius);
      if (hit && hit.dist < radius && (!best || hit.dist < best.dist))
        best = hit;
    }
    return best;
  }

  /** Footprint and end-face distances for diagnostics. Gameplay uses the
   *  closed triangle solid so banks and ceilings need no floor assumptions. */
  public wallAt(s: number, a: number, point?: Pt): WallBounds | null {
    if (this.#terrainProgress(s) <= 0) return null;
    const cellIndex = Math.floor(s / config.CAVE_FEATURE_CELL);
    let best: WallBounds | null = null;
    let bestDistance = Infinity;
    for (let i = cellIndex - 1; i <= cellIndex + 1; i++) {
      const wall = this.#featureCell(i).wall;
      if (!wall) continue;
      const back = wall.centerS + wall.halfLen * 2;
      // near enough for the swept front barrier or the solid body
      if (s < wall.centerS - 30 || s > back + 30) continue;
      const distance = Math.abs(s - (wall.centerS + back) / 2);
      if (distance >= bestDistance) continue;
      bestDistance = distance;
      const radius = this.radius(s, a);
      let da = a - wall.angle;
      da = ((((da + Math.PI) % TWO_PI) + TWO_PI) % TWO_PI) - Math.PI;
      best = {
        front: wall.centerS,
        back,
        topY: this.#wallTopY(wall, s, a),
        top:
          wall.height *
          this.#terrainProgress(s) *
          this.#wallAngularHeight(wall, a) *
          config.CAVE_VERTICAL_SCALE,
        across: da * radius,
        halfAcross: this.#wallHalfAngle(wall) * radius,
        ...(point
          ? {
              frontFace:
                this.#wallFaceDistance(wall, wall.centerS, point, -1) ??
                undefined,
              backFace:
                this.#wallFaceDistance(wall, back, point, 1) ?? undefined,
            }
          : {}),
      };
    }
    return best;
  }

  /** Top of the visible raised wall strip at the current arc/angle, or null
   *  outside its footprint. Ball collision uses this same surface as mesh. */
  public wallSurfaceAt(s: number, a: number): number | null {
    if (this.#terrainProgress(s) <= 0) return null;
    const cellIndex = Math.floor(s / config.CAVE_FEATURE_CELL);
    for (let i = cellIndex - 1; i <= cellIndex + 1; i++) {
      const wall = this.#featureCell(i).wall;
      if (!wall) continue;
      if (s < wall.centerS || s > wall.centerS + wall.halfLen * 2) continue;
      if (this.#wallAngularHeight(wall, a) === 0) continue;
      return this.#wallTopY(wall, s, a);
    }
    return null;
  }

  /** Distance along a ray at which it first enters a wall slab body, or -1.
   *  Used by the chase camera so the wall mesh cannot fill the view when the
   *  camera would otherwise sit inside it. */
  public wallRayDistance(
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    maxLen: number,
    sHint: number,
  ): number {
    const origin = this.#rayOrigin.set(ox, oy, oz);
    const direction = this.#rayDirection.set(dx, dy, dz).normalize();
    const first =
      Math.floor(Math.max(0, sHint - maxLen * 2) / config.CAVE_FEATURE_CELL) -
      1;
    const last =
      Math.floor((sHint + maxLen * 2) / config.CAVE_FEATURE_CELL) + 1;
    let nearest = maxLen;
    let found = false;
    for (let i = first; i <= last; i++) {
      const wall = this.#featureCell(i).wall;
      if (!wall || wall.centerS < this.#controlOffset * LEN) continue;
      const distance = this.#wallSolid(wall).rayDistance(
        origin,
        direction,
        nearest,
      );
      if (distance >= 0) {
        nearest = distance;
        found = true;
      }
    }
    return found ? nearest : -1;
  }

  /** Inward radial cuts make raised road lanes, rock columns and jump ramps.
   *  They are part of the analytic radius, so rendering, rays and wheel
   *  contact all agree without a second obstacle system. */
  #featureRadiusDelta(s: number, a: number) {
    const progress = this.#terrainProgress(s);
    if (progress <= 0) return 0;

    const cellIndex = Math.floor(s / config.CAVE_FEATURE_CELL);
    let delta = 0;
    for (let i = cellIndex - 1; i <= cellIndex + 1; i++) {
      const cell = this.#featureCell(i);
      for (const column of cell.columns) {
        const along = this.#smoothPulse(s, column.centerS, column.halfLen);
        if (along <= 0) continue;
        const angular = Math.exp(
          -(this.#angleDistance(a, column.angle) ** 2) /
            (2 * column.angleWidth * column.angleWidth),
        );
        // A full-height column cuts down to the floor clamp, so it spans
        // the whole cave: it cannot be jumped, only gone around.
        const cut = column.full
          ? this.#waveRadius(s) - config.CAVE_MIN_RADIUS + 40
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

  /** fine bumpy skin: value noise on an (arc, angle) grid. The angle wraps
   *  on an integer number of cells so the seam of the tube is seamless. */
  #bump(s: number, a: number) {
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
    const n = nx0 + (nx1 - nx0) * sv;
    const amp =
      (16 + 24 * this.difficulty) *
      this.#terrainProgress(s) *
      (1 + config.CAVE_DEPTH_TERRAIN * this.#depth(s));
    return (n - 0.5) * 2 * amp;
  }

  /** Smooth 1..0 mask of the flat driving band centered on the cave floor
   *  (a = PI): one at the center, zero at the band edge and beyond. */
  #bandInfluence(a: number) {
    const d = this.#angleDistance(a, Math.PI);
    if (d >= this.bandHalfWidth) return 0;
    const t = 1 - d / this.bandHalfWidth;
    return t * t * (3 - 2 * t);
  }

  /** Steep side walls: outside the driving band the floor is raised
   *  quadratically toward the tube wall, so most of the cross-section stays
   *  a flat plateau and the sides read as cliffs. */
  #bankRise(a: number) {
    const d = this.#angleDistance(a, Math.PI);
    const x = d - this.bandHalfWidth;
    if (x <= 0) return 0;
    const edge = Math.PI / 2 - this.bandHalfWidth;
    const t = Math.min(1, x / edge);
    return config.CAVE_BANK_RISE * t * t;
  }

  /** Plateau across the driving band: one over the whole inner span, then
   *  a smooth fall to zero just past the band edge, into the banks. Used
   *  by band-wide features (the launch ramp) so their deck never crowns
   *  the band and tips a car driving beside its center. */
  #plateauAcross(a: number, inner: number, outer: number) {
    const d = this.#angleDistance(a, Math.PI);
    if (d <= inner) return 1;
    if (d >= outer) return 0;
    const t = (d - inner) / (outer - inner);
    return 1 - t * t * (3 - 2 * t);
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
      const ramp = this.#featureCell(i).ramp;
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
    const road = this.#roadInfluence(s, a);
    const band = this.#bandInfluence(a);
    // The band keeps only a sliver of the long waves; the rest of the wave
    // breathing ramps back in over the bank span (mirroring the bank's own
    // quadratic), so the ledge between the flat plateau and the breathing
    // tube is a gentle shoulder instead of a step that tips slow cars.
    const d = this.#angleDistance(a, Math.PI);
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
      config.CAVE_RADIUS +
      (this.#waveRadius(s) - config.CAVE_RADIUS) * waveKeep;
    const bump = this.#bump(s, a) * (1 - road) * (1 - band);
    const r =
      wave +
      bump +
      this.#featureRadiusDelta(s, a) -
      road * config.CAVE_ROAD_RISE * this.#terrainProgress(s) -
      this.#bankRise(a) * this.#terrainProgress(s);
    return Math.max(r, config.CAVE_MIN_RADIUS);
  }

  /** Floor profiles share the mesh grid, so a wheel never meets a hidden
   * six-unit spike between the visible vertices. Each angular lane is kept
   * independent: broadening a ramp along the road does not flatten it across X. */
  #floorProfiles = new Map<number, Float64Array>();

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
    const ramp = this.#featureCell(
      Math.floor(s / config.CAVE_FEATURE_CELL),
    ).ramp;
    if (!ramp) return 0;
    if (s <= ramp.centerS || s > ramp.centerS + config.CAVE_RAMP_LIP_DROP)
      return 0;
    return ramp.height * plateau;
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
    const around = ((((a % TWO_PI) + TWO_PI) % TWO_PI) * SIDES) / TWO_PI;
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
      for (const coin of this.#featureCell(i).coins) {
        const along = this.#smoothPulse(s, coin.centerS, coin.halfLen);
        if (along <= 0) continue;
        const acrossRaw = 1 - this.#angleDistance(a, coin.centerA) / coin.halfA;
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

  /** true when (s, a) lies inside a rock column footprint: the same along and
   *  angular masks the radius cut uses, so the class matches the geometry */
  #columnAt(s: number, a: number): boolean {
    if (this.#terrainProgress(s) <= 0) return false;
    const cellIndex = Math.floor(s / config.CAVE_FEATURE_CELL);
    for (let i = cellIndex - 1; i <= cellIndex + 1; i++) {
      for (const column of this.#featureCell(i).columns) {
        if (this.#smoothPulse(s, column.centerS, column.halfLen) <= 0) continue;
        const angular = Math.exp(
          -(this.#angleDistance(a, column.angle) ** 2) /
            (2 * column.angleWidth * column.angleWidth),
        );
        if (angular > 0.1) return true;
      }
    }
    return false;
  }

  /** centerline point at arc s, into out */
  center(s: number, out: Pt) {
    const i = Math.max(0, Math.floor(s / LEN));
    this.#centerInChunk(i, Math.min(1, (s - i * LEN) / LEN), out);
    return out;
  }

  /** centerline tangent at arc s, normalized, into out */
  tangent(s: number, out: Pt) {
    const i = Math.max(0, Math.floor(s / LEN));
    this.#tangentInChunk(i, Math.min(1, (s - i * LEN) / LEN), out);
    return out;
  }

  /** the tube frame at arc s: tangent, normal and binormal. The normal is a
   *  pure function of the tangent (world-up anchored), so the frame is
   *  continuous across chunk borders without any carried state */
  frame(s: number, outT: Pt, outN: Pt, outB: Pt) {
    this.tangent(s, outT);
    const t = outT;
    // world up unless the tangent points almost straight up or down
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
    outN.x = nx;
    outN.y = ny;
    outN.z = nz;
    // b = t x n, a right-handed frame around the tube
    outB.x = t.y * nz - t.z * ny;
    outB.y = t.z * nx - t.x * nz;
    outB.z = t.x * ny - t.y * nx;
    return { t: outT, n: outN, b: outB };
  }

  /** surface point at (arc, angle), into out */
  surface(s: number, a: number, out: Pt) {
    const t: Pt = { x: 0, y: 0, z: 0 };
    const n: Pt = { x: 0, y: 0, z: 0 };
    const b: Pt = { x: 0, y: 0, z: 0 };
    this.frame(s, t, n, b);
    const c = this.center(s, { x: 0, y: 0, z: 0 });
    const r = this.radius(s, a);
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    out.x = c.x + (n.x * ca + b.x * sa) * r;
    out.y = c.y + (n.y * ca + b.y * sa) * r;
    out.z = c.z + (n.z * ca + b.z * sa) * r;
    return out;
  }

  /** the path-check result: validated line samples, ramp extents, landing
   *  zones and fixer spots, for tests and the debug overlay */
  pathCheck() {
    return this.#pathCheck;
  }

  /** Dev overlay behind `?path=1`: a bright line along the validated
   *  drivable line, brackets over each ramp extent and landing zone, and red
   *  ticks where the path fixer ran. Pure drawing: no gameplay, no AI
   *  inputs, no mesh changes. */
  debugPath() {
    this.#removeDebugPath();
    const line: number[] = [];
    for (const s of this.#pathCheck.samples) {
      const p = this.groundSpawn(s, 0);
      line.push(p.x, p.y, p.z);
    }
    const lineGeometry = new THREE.BufferGeometry();
    lineGeometry.setAttribute(
      'position',
      new THREE.Float32BufferAttribute(line, 3),
    );
    const lineMesh = new THREE.Line(
      lineGeometry,
      new THREE.LineBasicMaterial({ color: 0x00e5ff }),
    );
    lineMesh.frustumCulled = false;

    // a bracket over a span: a floor line across it plus vertical ticks at
    // each end, in one color
    const bracket = (color: number, spans: [number, number][]) => {
      const positions: number[] = [];
      for (const [from, to] of spans) {
        let prev = this.surface(from, Math.PI, { x: 0, y: 0, z: 0 });
        prev.y *= config.CAVE_VERTICAL_SCALE;
        for (let s = from + 10; s <= to + 0.01; s += 10) {
          const next = this.surface(Math.min(s, to), Math.PI, {
            x: 0,
            y: 0,
            z: 0,
          });
          next.y *= config.CAVE_VERTICAL_SCALE;
          positions.push(prev.x, prev.y, prev.z, next.x, next.y, next.z);
          prev = next;
        }
        for (const end of [from, to]) {
          const p = this.surface(end, Math.PI, { x: 0, y: 0, z: 0 });
          p.y *= config.CAVE_VERTICAL_SCALE;
          positions.push(p.x, p.y, p.z, p.x, p.y + 10, p.z);
        }
      }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute(
        'position',
        new THREE.Float32BufferAttribute(positions, 3),
      );
      return new THREE.LineSegments(
        geometry,
        new THREE.LineBasicMaterial({ color }),
      );
    };
    const rampMesh = bracket(0x39ff14, this.#pathCheck.ramps);
    const landingMesh = bracket(0xffd23f, this.#pathCheck.landings);

    // a red tick on the floor where the fixer touched a cell
    const fixPositions: number[] = [];
    for (const fix of this.#pathCheck.fixes) {
      const p = this.surface(fix.s, fix.angle, { x: 0, y: 0, z: 0 });
      p.y *= config.CAVE_VERTICAL_SCALE;
      fixPositions.push(p.x, p.y, p.z, p.x, p.y + 14, p.z);
    }
    const fixGeometry = new THREE.BufferGeometry();
    fixGeometry.setAttribute(
      'position',
      new THREE.Float32BufferAttribute(fixPositions, 3),
    );
    const fixMesh = new THREE.LineSegments(
      fixGeometry,
      new THREE.LineBasicMaterial({ color: 0xff2d2d }),
    );
    rampMesh.frustumCulled = false;
    landingMesh.frustumCulled = false;
    fixMesh.frustumCulled = false;

    const group = new THREE.Group();
    group.add(lineMesh, rampMesh, landingMesh, fixMesh);
    this.#scene.add(group);
    this.#debugPathGroup = group;
  }

  #removeDebugPath() {
    const group = this.#debugPathGroup;
    if (!group) return;
    this.#scene.remove(group);
    group.traverse((object) => {
      if (
        object instanceof THREE.Line ||
        object instanceof THREE.LineSegments
      ) {
        object.geometry.dispose();
        (object.material as THREE.Material).dispose();
      }
    });
    this.#debugPathGroup = null;
  }

  /** scratch frame, reused by every query so a frame allocates nothing */
  #qt: Pt = { x: 0, y: 0, z: 0 };
  #qn: Pt = { x: 0, y: 0, z: 0 };
  #qb: Pt = { x: 0, y: 0, z: 0 };
  #qc: Pt = { x: 0, y: 0, z: 0 };

  /** march a ray against the analytic tube from (o) along the unit (d).
   *  Returns the hit distance, or -1 when the ray stays inside for maxLen.
   *  sHint is the arc position of the ray origin and tHint its tangent, so
   *  the march projects the ray travel onto the cave direction. When out is
   *  given the hit point, the radial normal and the local radius land there
   *  too, ready for the suspension and the embed push-out. */
  castRay(
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    maxLen: number,
    sHint: number,
    thx: number,
    thy: number,
    thz: number,
    out?: RadialHit,
  ) {
    const dotDT = dx * thx + dy * thy + dz * thz;
    const step = config.RAY_STEP;
    for (let t = 0; t < maxLen; t += step) {
      const px = ox + dx * t;
      // Collision space is the unscaled generator space. Convert world Y
      // through the same vertical scale used by the rendered chunk mesh.
      const py =
        oy / config.CAVE_VERTICAL_SCALE + (dy / config.CAVE_VERTICAL_SCALE) * t;
      const pz = oz + dz * t;
      const s = Math.max(0, sHint + t * dotDT);
      this.center(s, this.#qc);
      this.frame(s, this.#qt, this.#qn, this.#qb);
      const wx = px - this.#qc.x;
      const wy = py - this.#qc.y;
      const wz = pz - this.#qc.z;
      const a = Math.atan2(
        wx * this.#qb.x + wy * this.#qb.y + wz * this.#qb.z,
        wx * this.#qn.x + wy * this.#qn.y + wz * this.#qn.z,
      );
      const d = Math.sqrt(wx * wx + wy * wy + wz * wz);
      if (d - this.radius(s, a) > 0) {
        const hitT = Math.max(0.01, t - step / 2);
        if (out) this.#fillRadialAt(hitT, s, a, out);
        return hitT;
      }
    }
    return -1;
  }

  /** write the hit point and radial normal of a ray hit at (hitT, s, a)
   *  into out, reusing the scratch frame the march just filled */
  #fillRadialAt(hitT: number, s: number, a: number, out: RadialHit) {
    out.s = s;
    out.a = a;
    const c = this.#qc;
    const r = this.radius(s, a);
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    out.hx = c.x + (this.#qn.x * ca + this.#qb.x * sa) * r;
    out.hy = c.y + (this.#qn.y * ca + this.#qb.y * sa) * r;
    out.hz = c.z + (this.#qn.z * ca + this.#qb.z * sa) * r;
    // radial outward normal at the surface point
    const nx = this.#qn.x * ca + this.#qb.x * sa;
    const ny = this.#qn.y * ca + this.#qb.y * sa;
    const nz = this.#qn.z * ca + this.#qb.z * sa;
    out.nx = nx;
    out.ny = ny;
    out.nz = nz;
    out.dist = hitT;
  }

  /** Short suspension ray, refined to avoid stepping over the rest length.
   * Uses world-space clearance, so it matches the vertically scaled cave. */
  castWheelRay(
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    length: number,
    sHint: number,
    out: RadialHit,
  ) {
    const sample = (t: number) =>
      this.nearestRadial(ox + dx * t, oy + dy * t, oz + dz * t, sHint, out)
        .dist;
    let low = 0;
    if (sample(0) >= 0) return 0;
    for (let high = Math.min(1, length); ; high = Math.min(length, high + 1)) {
      if (sample(high) >= 0) {
        for (let i = 0; i < 7; i++) {
          const mid = (low + high) / 2;
          if (sample(mid) >= 0) high = mid;
          else low = mid;
        }
        sample(high);
        return high;
      }
      if (high === length) return -1;
      low = high;
    }
  }

  #rockRings = new Map<number, THREE.Vector3[]>();
  #rockPatches = new Map<number, RockPatch[]>();
  #rockPoint = new THREE.Vector3();
  #rockClosest = new THREE.Vector3();
  #rockNearest = new THREE.Vector3();
  #rockNormal = new THREE.Vector3();
  /** scratch for the point-to-closest delta, kept separate from #rockClosest */
  #rockDelta = new THREE.Vector3();

  #rockRing(row: number) {
    const cached = this.#rockRings.get(row);
    if (cached) return cached;
    const vertices: THREE.Vector3[] = [];
    for (let column = 0; column <= SIDES; column++) {
      const p = this.#rockVertex(row * PER, (column / SIDES) * TWO_PI);
      vertices.push(
        new THREE.Vector3(p.x, p.y * config.CAVE_VERTICAL_SCALE, p.z),
      );
    }
    this.#rockRings.set(row, vertices);
    return vertices;
  }

  #rockRow(row: number) {
    const cached = this.#rockPatches.get(row);
    if (cached) return cached;
    const first = this.#rockRing(row),
      second = this.#rockRing(row + 1);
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
    this.#rockPatches.set(row, patches);
    return patches;
  }

  /** Nearest mesh triangle, including steep features beside the radial ray. */
  #nearestRock(px: number, py: number, pz: number, out: RadialHit) {
    this.#rockPoint.set(px, py, pz);
    const row = Math.floor(out.s / PER);
    const column = Math.floor(
      (((out.a % TWO_PI) + TWO_PI) % TWO_PI) / WALL_ANGLE_STEP,
    );
    let best = Infinity;
    let outside = false;
    for (const offset of [0, -1, 1, -2, 2, -3, 3, -4, 4]) {
      const index = row + offset;
      if (index < this.#controlOffset * SAMPLES) continue;
      const patches = this.#rockRow(index);
      // Start with the radial patch to cheaply prune the rest of each ring.
      for (let k = 0; k < SIDES; k++) {
        const shift = k % 2 ? -(k + 1) / 2 : k / 2;
        const patch = patches[(column + shift + SIDES) % SIDES];
        if (patch.bounds.distanceToPoint(this.#rockPoint) ** 2 > best) continue;
        for (const { shape, normal } of patch.triangles) {
          shape.closestPointToPoint(this.#rockPoint, this.#rockClosest);
          const distance = this.#rockPoint.distanceToSquared(this.#rockClosest);
          if (distance >= best) continue;
          best = distance;
          this.#rockNearest.copy(this.#rockClosest);
          this.#rockNormal.copy(normal);
          outside =
            this.#rockDelta
              .subVectors(this.#rockPoint, this.#rockNearest)
              .dot(normal) > 0;
        }
      }
    }
    // Every candidate was pruned, which means the row window lies entirely
    // below the retained control range. Fail loudly instead of leaving stale
    // #rockNearest/#rockNormal behind as a silent pass-through.
    if (!Number.isFinite(best))
      throw new Error(
        `#nearestRock found no candidate near (${px}, ${py}, ${pz}) at s=${out.s}`,
      );
    const distance = Math.sqrt(best);
    out.dist = outside ? distance : -distance;
    if (distance > 1e-7) {
      this.#rockNormal
        .subVectors(this.#rockPoint, this.#rockNearest)
        .multiplyScalar((outside ? 1 : -1) / distance);
    }
    out.nx = this.#rockNormal.x;
    out.ny = this.#rockNormal.y;
    out.nz = this.#rockNormal.z;
    out.hx = this.#rockNearest.x;
    out.hy = this.#rockNearest.y;
    out.hz = this.#rockNearest.z;
    return out;
  }

  /** Resolve the centerline coordinate (s, a) of a world point without the
   * exact-mesh query. Progress, gates and the ball frame only need the axis
   * coordinate, so they avoid the mesh scan. */
  locate(px: number, py: number, pz: number, sHint: number, out: RadialHit) {
    let bestS = sHint;
    let bestA = 0;
    // Choose the nearest centerline point, not the most negative signed
    // clearance. The latter can select a different arc sample and let a car
    // tunnel through a wall when it is outside the local cross-section.
    let bestCenterDistance = Infinity;
    for (let s = sHint - 20; s <= sHint + 20; s += 4) {
      if (s < 0) continue;
      this.center(s, this.#qc);
      this.frame(s, this.#qt, this.#qn, this.#qb);
      const wx = px - this.#qc.x;
      const wy = py / config.CAVE_VERTICAL_SCALE - this.#qc.y;
      const wz = pz - this.#qc.z;
      const a = Math.atan2(
        wx * this.#qb.x + wy * this.#qb.y + wz * this.#qb.z,
        wx * this.#qn.x + wy * this.#qn.y + wz * this.#qn.z,
      );
      const d = Math.sqrt(wx * wx + wy * wy + wz * wz);
      if (d < bestCenterDistance) {
        bestCenterDistance = d;
        bestS = s;
        bestA = a;
      }
    }
    // Refine the closest axis coordinate instead of quantizing contacts to
    // four-unit slices (which made suspension jump as the car moved).
    this.center(bestS, this.#qc);
    this.tangent(bestS, this.#qt);
    bestS = Math.max(
      0,
      bestS +
        (px - this.#qc.x) * this.#qt.x +
        (py / config.CAVE_VERTICAL_SCALE - this.#qc.y) * this.#qt.y +
        (pz - this.#qc.z) * this.#qt.z,
    );
    this.center(bestS, this.#qc);
    this.frame(bestS, this.#qt, this.#qn, this.#qb);
    const wx = px - this.#qc.x;
    const wy = py / config.CAVE_VERTICAL_SCALE - this.#qc.y;
    const wz = pz - this.#qc.z;
    bestA = Math.atan2(
      wx * this.#qb.x + wy * this.#qb.y + wz * this.#qb.z,
      wx * this.#qn.x + wy * this.#qn.y + wz * this.#qn.z,
    );
    out.s = bestS;
    out.a = bestA;
  }

  /** Locate the centerline coordinate, then query the exact rendered rock.
   * Positive distance is outside the cave; the normal points into the rock. */
  nearestRadial(
    px: number,
    py: number,
    pz: number,
    sHint: number,
    out: RadialHit,
  ) {
    this.locate(px, py, pz, sHint, out);
    return this.#nearestRock(px, py, pz, out);
  }

  /** the point of the cave axis at arc s, for the camera and the gates */
  centerAt(s: number, out: Pt) {
    this.center(s, out);
    out.y *= config.CAVE_VERTICAL_SCALE;
    return out;
  }

  /** Place the body just above the lower cave wall. The opening is flat, so
   *  cars start with a real ground contact instead of floating at the axis. */
  groundSpawn(s: number, lateral = 0) {
    const c = this.center(s, { x: 0, y: 0, z: 0 });
    const t = this.tangent(s, { x: 0, y: 0, z: 0 });
    const n = { x: 0, y: 0, z: 0 };
    const b = { x: 0, y: 0, z: 0 };
    this.#frameFromTangent(t, n, b);
    const floorRadius = this.radius(s, Math.PI);
    const lateralOffset = lateral * floorRadius * 0.45;
    const floorY = (c.y - n.y * floorRadius) * config.CAVE_VERTICAL_SCALE;
    const floorX = c.x - n.x * floorRadius + b.x * lateralOffset;
    const floorZ = c.z - n.z * floorRadius + b.z * lateralOffset;
    const upX = n.x;
    const upY = n.y * config.CAVE_VERTICAL_SCALE;
    const upZ = n.z;
    const upLength = Math.hypot(upX, upY, upZ) || 1;
    return {
      x: floorX + (upX / upLength) * config.CAVE_GROUND_CLEARANCE,
      y: floorY + (upY / upLength) * config.CAVE_GROUND_CLEARANCE,
      z: floorZ + (upZ / upLength) * config.CAVE_GROUND_CLEARANCE,
      tx: t.x,
      ty: t.y,
      tz: t.z,
      s,
    };
  }

  /** the single start point, just inside the mouth, every car overlaps there */
  getSpawn() {
    return this.groundSpawn(config.SPAWN_OFFSET);
  }

  /** Shared materials also keep newly streamed meshes in the selected mode. */
  setWireframe(enabled: boolean) {
    for (const material of [
      this.#material,
      this.#gateMaterial,
      this.#coinMaterial,
      this.#wallMaterial,
    ]) {
      material.wireframe = enabled;
    }
  }

  /** build or drop the chunk meshes so the window [minS, maxS] stays meshed */
  update(minS: number, maxS: number, dt = 1 / 60) {
    const minChunk = Math.max(0, Math.floor(minS / LEN));
    const maxChunk = Math.floor(maxS / LEN);
    for (let i = minChunk; i <= maxChunk; i++) {
      if (!this.#chunks.has(i)) this.#buildChunk(i);
    }
    for (const [i, chunk] of this.#chunks) {
      if (i < minChunk || i > maxChunk) this.#removeChunk(chunk);
    }
    for (const index of this.#floorProfiles.keys()) {
      if (index < minChunk - 1 || index > maxChunk + 1)
        this.#floorProfiles.delete(index);
    }
    for (const row of this.#rockPatches.keys()) {
      if (row < minChunk * SAMPLES || row > (maxChunk + 1) * SAMPLES)
        this.#rockPatches.delete(row);
    }
    for (const row of this.#rockRings.keys()) {
      if (row < minChunk * SAMPLES || row > (maxChunk + 1) * SAMPLES + 1)
        this.#rockRings.delete(row);
    }
    // Feature cells and mesh chunks have different lengths. Preserve the
    // path-adjusted future cells and every cell that can affect visible rock;
    // regenerating them would change collision terrain under existing meshes.
    const minCell = Math.floor((minChunk * LEN) / config.CAVE_FEATURE_CELL) - 1;
    for (const index of this.#featureCells.keys()) {
      if (index < minCell) this.#featureCells.delete(index);
    }
    for (const s of this.#wallFaces.keys()) {
      if (s < (minChunk - 1) * LEN || s > (maxChunk + 2) * LEN)
        this.#wallFaces.delete(s);
    }
    for (const s of this.#wallSolids.keys()) {
      if (s < (minChunk - 1) * LEN || s > (maxChunk + 2) * LEN)
        this.#wallSolids.delete(s);
    }
    // the control line only needs to reach one chunk past the meshed range,
    // trim what fell behind, the remaining control points are absolute
    while (this.#controlOffset < minChunk && this.#control.length > 1) {
      this.#control.shift();
      this.#controlOffset++;
    }
    // spin the coins around the floor normal so they read as pickups
    for (const chunk of this.#chunks.values()) {
      for (const coin of chunk.coins) {
        const axis = coin.userData.spinAxis as THREE.Vector3;
        coin.rotateOnWorldAxis(axis, dt * 2.6);
      }
    }
  }

  #removeChunk(chunk: ChunkData) {
    if (chunk.mesh) {
      this.#scene.remove(chunk.mesh);
      chunk.mesh.geometry.dispose();
    }
    for (const gate of chunk.gates) {
      this.#scene.remove(gate);
      gate.geometry.dispose();
    }
    for (const coin of chunk.coins) this.#scene.remove(coin);
    for (const wall of chunk.walls) {
      this.#scene.remove(wall);
      wall.geometry.dispose();
    }
    this.#chunks.delete(chunk.index);
  }

  /** number of coins currently meshed, used by the HUD/tests */
  public coinCount() {
    let count = 0;
    for (const chunk of this.#chunks.values()) count += chunk.coins.length;
    return count;
  }

  /** precompute the sample table and build the tube mesh of one chunk */
  #buildChunk(index: number) {
    this.#ensureControl(index + 1);

    const samples = new Float32Array((SAMPLES + 1) * 13);
    const point: Pt = { x: 0, y: 0, z: 0 };
    const t: Pt = { x: 0, y: 0, z: 0 };
    const n: Pt = { x: 0, y: 0, z: 0 };
    const b: Pt = { x: 0, y: 0, z: 0 };
    for (let j = 0; j <= SAMPLES; j++) {
      const s = index * LEN + j * PER;
      this.#centerInChunk(index, j / SAMPLES, point);
      this.#tangentInChunk(index, j / SAMPLES, t);
      this.#frameFromTangent(t, n, b);
      const o = j * 13;
      samples[o] = point.x;
      samples[o + 1] = point.y;
      samples[o + 2] = point.z;
      samples[o + 3] = t.x;
      samples[o + 4] = t.y;
      samples[o + 5] = t.z;
      samples[o + 6] = n.x;
      samples[o + 7] = n.y;
      samples[o + 8] = n.z;
      samples[o + 9] = b.x;
      samples[o + 10] = b.y;
      samples[o + 11] = b.z;
      samples[o + 12] = this.#waveRadius(s);
    }

    // tube mesh: a ring of SIDES vertices per sample
    const count = (SAMPLES + 1) * (SIDES + 1);
    const positions = new Float32Array(count * 3);
    const normals = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);
    const uvs = new Float32Array(count * 2);
    let vi = 0;
    for (let j = 0; j <= SAMPLES; j++) {
      const o = j * 13;
      for (let k = 0; k <= SIDES; k++) {
        const a = (k / SIDES) * TWO_PI;
        const s = index * LEN + j * PER;
        const r = this.radius(s, a);
        const ca = Math.cos(a);
        const sa = Math.sin(a);
        const nx = samples[o + 6] * ca + samples[o + 9] * sa;
        const ny = samples[o + 7] * ca + samples[o + 10] * sa;
        const nz = samples[o + 8] * ca + samples[o + 11] * sa;
        positions[vi * 3] = samples[o] + nx * r;
        positions[vi * 3 + 1] = samples[o + 1] + ny * r;
        positions[vi * 3 + 2] = samples[o + 2] + nz * r;
        normals[vi * 3] = nx;
        normals[vi * 3 + 1] = ny;
        normals[vi * 3 + 2] = nz;
        // the bump decides the shade: high rock reads lighter than the hollows,
        // and a road lane reads lighter still so its surface stands out
        const road = this.#roadInfluence(s, a);
        const shade =
          0.62 + 0.5 * this.#bumpNoise01(s, a) * (1 - road) + road * 0.22;
        // Feature tint over the rock shade: coin footprints glow gold.
        let cr = shade;
        let cg = shade;
        let cb = shade;
        const pad = this.coinAt(s, a);
        if (pad > 0.35) {
          const tint = config.CAVE_COIN_TINT;
          const t = (pad - 0.35) / 0.65;
          cr = cr * (1 - t) + tint[0] * t;
          cg = cg * (1 - t) + tint[1] * t;
          cb = cb * (1 - t) + tint[2] * t;
        }
        colors[vi * 3] = cr;
        colors[vi * 3 + 1] = cg;
        colors[vi * 3 + 2] = cb;
        // global arc length and ring angle: no seam at the chunk edges, and
        // the tiling lattice no longer lines up with the tunnel direction
        uvs[vi * 2] = s / TUBE_TILE;
        uvs[vi * 2 + 1] = (k / SIDES) * TUBE_TILES_AROUND;
        vi++;
      }
    }
    const indices: number[] = [];
    for (let j = 0; j < SAMPLES; j++) {
      for (let k = 0; k < SIDES; k++) {
        const a0 = j * (SIDES + 1) + k;
        const a1 = a0 + 1;
        const b0 = a0 + SIDES + 1;
        const b1 = b0 + 1;
        // Keep both triangles wound consistently. The previous alternating
        // winding made BackSide lighting produce a black/white checkerboard.
        indices.push(a0, a1, b0, a1, b1, b0);
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geometry.setIndex(indices);
    const mesh = new THREE.Mesh(geometry, this.#material);
    // the tube receives the slab shadows cast by the ball torch
    mesh.receiveShadow = true;
    // Keep the cave wide while compressing its rendered vertical profile.
    mesh.scale.y = config.CAVE_VERTICAL_SCALE;
    this.#scene.add(mesh);

    // the gates this chunk owns: a thin unlit ring across the cave
    const gates: THREE.Mesh[] = [];
    for (let g = 0; g < config.GATES_PER_SEED; g++) {
      const gs = this.gatePositions[g];
      if (Math.floor(gs / LEN) !== index) continue;
      const t: Pt = { x: 0, y: 0, z: 0 };
      const n: Pt = { x: 0, y: 0, z: 0 };
      const b: Pt = { x: 0, y: 0, z: 0 };
      this.tangent(gs, t);
      this.#frameFromTangent(t, n, b);
      const c = this.centerAt(gs, { x: 0, y: 0, z: 0 });
      const ring = new THREE.Mesh(
        new THREE.TorusGeometry(this.#waveRadius(gs) * 0.99, 1.1, 6, 48),
        this.#gateMaterial,
      );
      const m = new THREE.Matrix4().makeBasis(
        new THREE.Vector3(n.x, n.y, n.z),
        new THREE.Vector3(b.x, b.y, b.z),
        new THREE.Vector3(t.x, t.y, t.z),
      );
      ring.quaternion.setFromRotationMatrix(m);
      ring.position.set(c.x, c.y, c.z);
      this.#scene.add(ring);
      this.gateMeshes[g] = ring;
      gates.push(ring);
    }

    // spinning coins floating over this chunk's coin footprints: collected by
    // rolling through the footprint underneath (coinUnder drives the reward)
    const coins: THREE.Mesh[] = [];
    const walls: THREE.Mesh[] = [];
    const firstCell = Math.floor((index * LEN) / config.CAVE_FEATURE_CELL) - 1;
    const lastCell =
      Math.floor(((index + 1) * LEN) / config.CAVE_FEATURE_CELL) + 1;
    for (let c = firstCell; c <= lastCell; c++) {
      const feature = this.#featureCell(c);
      const wall = feature.wall;
      if (wall && Math.floor(wall.centerS / LEN) === index) {
        const solid = this.#wallSolid(wall);
        const mesh = new THREE.Mesh(solid.geometry(), this.#wallMaterial);
        // slabs cast and receive the ball torch's shadows
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.userData.wallFront = wall.centerS;
        mesh.userData.wallColumns = solid.columns;
        mesh.frustumCulled = false;
        this.#scene.add(mesh);
        walls.push(mesh);
      }

      for (const coin of feature.coins) {
        if (Math.floor(coin.centerS / LEN) !== index) continue;
        const at = this.surface(coin.centerS, coin.centerA, {
          x: 0,
          y: 0,
          z: 0,
        });
        const center = this.centerAt(coin.centerS, { x: 0, y: 0, z: 0 });
        let dx = center.x - at.x;
        let dy = center.y - at.y;
        let dz = center.z - at.z;
        const len = Math.hypot(dx, dy, dz) || 1;
        dx /= len;
        dy /= len;
        dz /= len;
        const lift = config.CAVE_COIN_LIFT;
        const ct: Pt = { x: 0, y: 0, z: 0 };
        const cn: Pt = { x: 0, y: 0, z: 0 };
        const cb: Pt = { x: 0, y: 0, z: 0 };
        this.tangent(coin.centerS, ct);
        this.#frameFromTangent(ct, cn, cb);
        const coinMesh = new THREE.Mesh(this.#coinGeometry, this.#coinMaterial);
        coinMesh.position.set(
          at.x + dx * lift,
          at.y + dy * lift,
          at.z + dz * lift,
        );
        // the cylinder's axis follows the tangent, so the disk faces down the
        // cave; spinning it around the floor normal flashes face then edge
        const basis = new THREE.Matrix4().makeBasis(
          new THREE.Vector3(cb.x, cb.y, cb.z),
          new THREE.Vector3(ct.x, ct.y, ct.z),
          new THREE.Vector3(cn.x, cn.y, cn.z),
        );
        coinMesh.quaternion.setFromRotationMatrix(basis);
        coinMesh.userData.spinAxis = new THREE.Vector3(dx, dy, dz);
        coinMesh.frustumCulled = false;
        this.#scene.add(coinMesh);
        coins.push(coinMesh);
      }
    }

    const chunk: ChunkData = { index, samples, mesh, gates, coins, walls };
    this.#chunks.set(index, chunk);
    return chunk;
  }

  /** frame from a known tangent: world-up anchored normal, right-handed binormal */
  #frameFromTangent(t: Pt, n: Pt, b: Pt) {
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

  /** the bump in 0..1, for the vertex shade */
  #bumpNoise01(s: number, a: number) {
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

  /** dispose every chunk mesh and material, used when the whole cave is
   *  regenerated. The cave is not reusable after this. */
  dispose() {
    this.#removeDebugPath();
    for (const chunk of [...this.#chunks.values()]) this.#removeChunk(chunk);
    this.#chunks.clear();
    this.#control.length = 0;
    this.#spawnControls.length = 0;
    this.#controlOffset = 0;
    this.#featureCells.clear();
    this.#wallFaces.clear();
    this.#wallSolids.clear();
    this.#rockPatches.clear();
    this.#rockRings.clear();
    this.gateMeshes = new Array(config.GATES_PER_SEED).fill(null);
    this.#material.dispose();
    this.#rockTexture.dispose();
    this.#obstacleTexture.dispose();
    this.#gateMaterial.dispose();
    this.#coinGeometry.dispose();
    this.#coinMaterial.dispose();
    this.#wallMaterial.dispose();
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
