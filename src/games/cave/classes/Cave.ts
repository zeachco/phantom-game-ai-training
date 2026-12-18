import * as THREE from 'three';
import { mulberry32 } from '../../../utilities/math';
import caveWallTextureUrl from '../assets/cave-wall.jpg';
import obstacleRockTextureUrl from '../assets/obstacle-rock.jpg';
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
import { CaveTerrain, type FeatureCell } from './CaveTerrain';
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
  /** the terrain radius model: how rough the rock is at an arc position and
   *  a tube angle, seeded from the cave seed */
  #terrain: CaveTerrain;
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
    this.#terrain = new CaveTerrain(seed);
    this.difficulty = this.#terrain.difficulty;
    this.bandHalfWidth = this.#terrain.bandHalfWidth;
    this.rampChance = this.#terrain.rampChance;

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
      const rng = mulberry32(caveHash(this.seed, index));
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

  /** the path guarantee, run once in the constructor; its result feeds the
   *  tests and the `?path=1` debug overlay */
  #pathCheck = new PathCheck();
  #debugPathGroup: THREE.Group | null = null;

  #wallHalfAngle(wall: NonNullable<FeatureCell['wall']>) {
    return Math.min(wall.angleWidth * 1.5, Math.PI * 0.75);
  }

  #wallAngularHeight(wall: NonNullable<FeatureCell['wall']>, a: number) {
    // Generated end columns sit exactly on this boundary. Roundoff must not
    // collapse their extrusion and leave zero-area front/side triangles.
    if (angleDistance(a, wall.angle) > this.#wallHalfAngle(wall) + 1e-10)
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
    const around = wrapAngle(a) / WALL_ANGLE_STEP;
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
      wall.height *
      this.#terrain.terrainProgress(s) *
      this.#wallAngularHeight(wall, a);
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
      const wall = this.#terrain.featureCell(i).wall;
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
    if (this.#terrain.terrainProgress(s) <= 0) return null;
    const cellIndex = Math.floor(s / config.CAVE_FEATURE_CELL);
    let best: WallBounds | null = null;
    let bestDistance = Infinity;
    for (let i = cellIndex - 1; i <= cellIndex + 1; i++) {
      const wall = this.#terrain.featureCell(i).wall;
      if (!wall) continue;
      const back = wall.centerS + wall.halfLen * 2;
      // near enough for the swept front barrier or the solid body
      if (s < wall.centerS - 30 || s > back + 30) continue;
      const distance = Math.abs(s - (wall.centerS + back) / 2);
      if (distance >= bestDistance) continue;
      bestDistance = distance;
      const radius = this.radius(s, a);
      let da = a - wall.angle;
      da = wrapAngle(da + Math.PI) - Math.PI;
      best = {
        front: wall.centerS,
        back,
        topY: this.#wallTopY(wall, s, a),
        top:
          wall.height *
          this.#terrain.terrainProgress(s) *
          this.#wallAngularHeight(wall, a) *
          config.CAVE_VERTICAL_SCALE,
        across: da * radius,
        halfAcross: this.#wallHalfAngle(wall) * radius,
        ...(point
          ? {
              frontFace: this.#wallFaceDistance(wall, point, -1) ?? undefined,
              backFace: this.#wallFaceDistance(wall, point, 1) ?? undefined,
            }
          : {}),
      };
    }
    return best;
  }

  /** Top of the visible raised wall strip at the current arc/angle, or null
   *  outside its footprint. Ball collision uses this same surface as mesh. */
  public wallSurfaceAt(s: number, a: number): number | null {
    if (this.#terrain.terrainProgress(s) <= 0) return null;
    const cellIndex = Math.floor(s / config.CAVE_FEATURE_CELL);
    for (let i = cellIndex - 1; i <= cellIndex + 1; i++) {
      const wall = this.#terrain.featureCell(i).wall;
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
      const wall = this.#terrain.featureCell(i).wall;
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
    this.#frameFromTangent(outT, outN, outB);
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
    const column = Math.floor(wrapAngle(out.a) / WALL_ANGLE_STEP);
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

  // ---------------------------------------------------------------------
  // Query API: the terrain model lives in CaveTerrain; the cave re-exports
  // the queries so the balls, the sensors, the path check and the tests keep
  // one facade.
  // ---------------------------------------------------------------------

  /** Radius profile sampled by the rock mesh and analytic sensor rays. */
  radius(s: number, a: number): number {
    return this.#terrain.radius(s, a);
  }

  /** Deterministic descriptor of one terrain feature cell. */
  featureCell(index: number): FeatureCell {
    return this.#terrain.featureCell(index);
  }

  /** The depth factor, public for the HUD and the tests. */
  depthAt(s: number): number {
    return this.#terrain.depthAt(s);
  }

  /** 0..1 jump platform deck influence at (s, a), public for the brain. */
  platformAt(s: number, a: number): number {
    return this.#terrain.platformAt(s, a);
  }

  /** The coin whose footprint contains (s, a), or null. */
  coinUnder(s: number, a: number): { key: number; influence: number } | null {
    return this.#terrain.coinUnder(s, a);
  }

  /** 0..1 coin footprint influence at (s, a). */
  coinAt(s: number, a: number): number {
    return this.#terrain.coinAt(s, a);
  }

  /** Classify the cave surface at (s, a) for the sensors. */
  surfaceKindAt(s: number, a: number): -1 | 0 | 1 {
    return this.#terrain.surfaceKindAt(s, a);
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
    for (const row of this.#rockPatches.keys()) {
      if (row < minChunk * SAMPLES || row > (maxChunk + 1) * SAMPLES)
        this.#rockPatches.delete(row);
    }
    for (const row of this.#rockRings.keys()) {
      if (row < minChunk * SAMPLES || row > (maxChunk + 1) * SAMPLES + 1)
        this.#rockRings.delete(row);
    }
    this.#terrain.pruneCaches(minChunk, maxChunk);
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
      samples[o + 12] = this.#terrain.waveRadius(s);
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
        const road = this.#terrain.roadInfluence(s, a);
        const shade =
          0.62 +
          0.5 * this.#terrain.bumpNoise01(s, a) * (1 - road) +
          road * 0.22;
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
        new THREE.TorusGeometry(
          this.#terrain.waveRadius(gs) * 0.99,
          1.1,
          6,
          48,
        ),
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
      const feature = this.#terrain.featureCell(c);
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

  /** dispose every chunk mesh and material, used when the whole cave is
   *  regenerated. The cave is not reusable after this. */
  dispose() {
    this.#removeDebugPath();
    for (const chunk of [...this.#chunks.values()]) this.#removeChunk(chunk);
    this.#chunks.clear();
    this.#control.length = 0;
    this.#spawnControls.length = 0;
    this.#controlOffset = 0;
    this.#terrain.clearFeatureCells();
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
