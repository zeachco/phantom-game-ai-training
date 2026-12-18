import * as THREE from 'three';
import {
  angleDistance,
  LEN,
  PER,
  WALL_ANGLE_STEP,
  wrapAngle,
} from './CaveGeometry';
import { type Cave, type Pt } from './Cave';
import { type FeatureCell } from './CaveTerrain';
import { config } from './Config';
import { type WallContact, WallSolid } from './WallSolid';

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

/** one wall slab descriptor of a feature cell */
type Wall = NonNullable<FeatureCell['wall']>;

interface WallFace {
  /** signed world distance, positive on the outside of the slab */
  dist: number;
  nx: number;
  ny: number;
  nz: number;
}

export interface WallBounds {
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
 * The bronze obstacle slabs: the extruded geometry shared by rendering and
 * collisions, the sphere contacts and rays that query them, and the wall
 * material with its triplanar rock photo. The slabs hang off the terrain
 * feature cells and are extruded from the sampled rock surface the cave
 * exposes, so this layer keeps no centerline state of its own. Caches are
 * pruned with the meshed window (pruneCaches) and released with the cave
 * (dispose); the cave re-exports the queries as part of its facade.
 */
export class CaveWalls {
  #cave: Cave;
  #obstacleTexture: THREE.Texture;
  #wallMaterial: THREE.MeshStandardMaterial;
  /** end-face vertex rows of each wall, keyed by arc position */
  #wallFaces = new Map<number, Float32Array>();
  /** closed collision solids, keyed by the wall's front arc */
  #wallSolids = new Map<number, WallSolid>();
  /** scratch origin/direction for wallRayDistance, reused so a ray never allocates */
  #rayOrigin = new THREE.Vector3();
  #rayDirection = new THREE.Vector3();

  constructor(cave: Cave, obstacleTexture: THREE.Texture) {
    this.#cave = cave;
    this.#obstacleTexture = obstacleTexture;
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
  }

  #wallHalfAngle(wall: Wall) {
    return Math.min(wall.angleWidth * 1.5, Math.PI * 0.75);
  }

  #wallAngularHeight(wall: Wall, a: number) {
    // Generated end columns sit exactly on this boundary. Roundoff must not
    // collapse their extrusion and leave zero-area front/side triangles.
    if (angleDistance(a, wall.angle) > this.#wallHalfAngle(wall) + 1e-10)
      return 0;
    return 1;
  }

  /** Extrude toward the centerline, then apply the tunnel's vertical scale. */
  #wallDeck(wall: Wall, s: number, a: number) {
    const base = this.#cave.renderedSurface(s, a);
    const center = this.#cave.center(s, { x: 0, y: 0, z: 0 });
    const cut =
      wall.height *
      this.#cave.terrainProgress(s) *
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

  #wallTopY(wall: Wall, s: number, a: number) {
    return this.#wallDeck(wall, s, a).y;
  }

  /** Use the exact end-face vertices for rendering and world-space contact. */
  #wallFacePositions(wall: Wall, s: number) {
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
      const base = this.#cave.renderedSurface(s, a);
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

  #wallSolid(wall: Wall) {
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
    const tangent = this.#cave.tangent(wall.centerS, { x: 0, y: 0, z: 0 });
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
    wall: Wall,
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
  wallContact(
    x: number,
    y: number,
    z: number,
    radius: number,
    s: number,
  ): WallContact | null {
    const cell = Math.floor(s / config.CAVE_FEATURE_CELL);
    let best: WallContact | null = null;
    for (let i = cell - 1; i <= cell + 1; i++) {
      const wall = this.#cave.featureCell(i).wall;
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
  wallAt(s: number, a: number, point?: Pt): WallBounds | null {
    if (this.#cave.terrainProgress(s) <= 0) return null;
    const cellIndex = Math.floor(s / config.CAVE_FEATURE_CELL);
    let best: WallBounds | null = null;
    let bestDistance = Infinity;
    for (let i = cellIndex - 1; i <= cellIndex + 1; i++) {
      const wall = this.#cave.featureCell(i).wall;
      if (!wall) continue;
      const back = wall.centerS + wall.halfLen * 2;
      // near enough for the swept front barrier or the solid body
      if (s < wall.centerS - 30 || s > back + 30) continue;
      const distance = Math.abs(s - (wall.centerS + back) / 2);
      if (distance >= bestDistance) continue;
      bestDistance = distance;
      const radius = this.#cave.radius(s, a);
      let da = a - wall.angle;
      da = wrapAngle(da + Math.PI) - Math.PI;
      best = {
        front: wall.centerS,
        back,
        topY: this.#wallTopY(wall, s, a),
        top:
          wall.height *
          this.#cave.terrainProgress(s) *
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
  wallSurfaceAt(s: number, a: number): number | null {
    if (this.#cave.terrainProgress(s) <= 0) return null;
    const cellIndex = Math.floor(s / config.CAVE_FEATURE_CELL);
    for (let i = cellIndex - 1; i <= cellIndex + 1; i++) {
      const wall = this.#cave.featureCell(i).wall;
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
  wallRayDistance(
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
      const wall = this.#cave.featureCell(i).wall;
      if (!wall || wall.centerS < this.#cave.firstRetainedS()) continue;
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

  /** The render mesh of one slab: the solid's own triangles under the wall
   *  material. The userData marks the slab for the tests that inspect the
   *  meshed scene. */
  wallMesh(wall: Wall): THREE.Mesh {
    const solid = this.#wallSolid(wall);
    const mesh = new THREE.Mesh(solid.geometry(), this.#wallMaterial);
    // slabs cast and receive the ball torch's shadows
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.userData.wallFront = wall.centerS;
    mesh.userData.wallColumns = solid.columns;
    mesh.frustumCulled = false;
    return mesh;
  }

  /** keep newly streamed meshes in the selected wireframe mode */
  setWireframe(enabled: boolean) {
    this.#wallMaterial.wireframe = enabled;
  }

  /** drop the face and solid caches outside the meshed window, like the
   *  terrain caches */
  pruneCaches(minChunk: number, maxChunk: number) {
    for (const s of this.#wallFaces.keys()) {
      if (s < (minChunk - 1) * LEN || s > (maxChunk + 2) * LEN)
        this.#wallFaces.delete(s);
    }
    for (const s of this.#wallSolids.keys()) {
      if (s < (minChunk - 1) * LEN || s > (maxChunk + 2) * LEN)
        this.#wallSolids.delete(s);
    }
  }

  /** dispose the wall material, the obstacle photo and every cache, used
   *  when the whole cave is regenerated. The cave is not reusable after. */
  dispose() {
    this.#wallFaces.clear();
    this.#wallSolids.clear();
    this.#obstacleTexture.dispose();
    this.#wallMaterial.dispose();
  }
}
