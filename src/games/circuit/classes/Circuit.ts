import {
  clamp,
  mulberry32,
  type Rng,
  type Vector,
} from '../../../utilities/math';
import { Checkpoint } from './Checkpoint';
import { config } from './Config';
import { Obstacle } from './Obstacle';

/** one boundary edge with its precomputed box, the sensor's wall */
export interface Segment {
  a: Vector;
  b: Vector;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** one radial harmonic of the centerline radius */
interface Wave {
  freq: number;
  amp: number;
  phase: number;
}

interface MovingObstacleState {
  obstacle: Obstacle;
  index: number;
  progress: number;
  velocity: Vector;
  targetVelocity: Vector;
  pathX: number;
  pathY: number;
  pathLength2: number;
}

/**
 * The looped track. The centerline is a radial curve r(theta), every ray from
 * the map center crosses it exactly once, so the random harmonics carve left
 * and right turns but can never make the road cross itself.
 */
export class Circuit {
  /** centerline resampled at even arc length, index 0 is the start line */
  public points: Vector[] = [];
  public tangents: Vector[] = [];
  public normals: Vector[] = [];
  public left: Vector[] = [];
  public right: Vector[] = [];
  /** half width per point per side: the pinched edge is closer than the other */
  public leftHalf: number[] = [];
  public rightHalf: number[] = [];
  /** decimated boundary edges with precomputed boxes, what the rays bounce off */
  public segments: Segment[] = [];
  public checkpoints: Checkpoint[] = [];
  public length = 0;
  /** the road is static, its paths are built once and stroked every frame;
   *  the empty path stands in until the build runs */
  public roadPath = new Path2D();
  public lanePaths: Path2D[] = [];
  public edgePaths: Path2D[] = [];
  /** obstacles placed along the circuit, seeded with the same random stream */
  public obstacles: Obstacle[] = [];
  #movingObstacles: MovingObstacleState[] = [];
  #obstacleFlashPhase = 0;
  /** centerline candidates for the per-car road membership query */
  #roadGrid = new Map<number, number[]>();
  #roadGridMinX = 0;
  #roadGridMinY = 0;
  #roadGridWidth = 0;
  #roadGridHeight = 0;
  #roadCellSize = config.ROAD_WIDTH;

  constructor(public seed: number) {
    this.#generate(mulberry32(seed));
  }

  /** how hard this map is: 0 on the easiest seed, 1 from
   *  CIRCUIT_DIFFICULTY_SEED_BASE up */
  #difficulty() {
    return Math.min(
      1,
      Math.max(0, this.seed) / config.CIRCUIT_DIFFICULTY_SEED_BASE,
    );
  }

  /** the first and last centerline index a road feature may occupy: clear of
   *  the spawn gap in front of the start line, and of the closing bend */
  get #featureStart() {
    const per = this.length / this.points.length;
    return Math.round((config.SPAWN_OFFSET + 250) / per) + 1;
  }

  get #featureEnd() {
    return this.points.length - 4;
  }

  /**
   * Build the whole track, one named stage per concern. The stages run in
   * this order and share one seeded random stream, so a seed always builds
   * the same map.
   */
  #generate(rng: Rng) {
    const difficulty = this.#difficulty();
    this.#buildCenterline(buildWaves(rng, difficulty));
    const { sectionSide } = this.#buildLaneSections(rng);
    this.#buildEdges();
    this.#buildRoadGrid();
    this.#buildSegments();
    this.#buildCheckpoints();
    this.#buildObstacles(rng, difficulty);
    this.#buildPaths(sectionSide);
  }

  /** The centerline: sample the radial curve by angle, re-pace it at even
   *  arc length, then measure it and frame it with tangents and normals. */
  #buildCenterline(waves: Wave[]) {
    const radius = (t: number) => {
      let r = config.CIRCUIT_BASE_RADIUS;
      for (let i = 0; i < waves.length; i++) {
        r += waves[i].amp * Math.cos(waves[i].freq * t + waves[i].phase);
      }
      return r;
    };

    // coarse sample by angle, then re-pace at even arc length
    const coarse: Vector[] = [];
    const samples = config.CIRCUIT_SAMPLES * 2;
    for (let i = 0; i < samples; i++) {
      const t = (i / samples) * Math.PI * 2;
      const r = radius(t);
      coarse.push({ x: Math.cos(t) * r, y: Math.sin(t) * r });
    }
    this.points = resample(coarse, config.CIRCUIT_SAMPLES);

    // Alternate the opening bend by map index so the networks see both
    // steering patterns. In canvas coordinates a positive tangent cross
    // product is a right-hand bend for the car's heading convention.
    const openingTurnIsRight = turnIsRight(this.points);
    const shouldTurnRight = this.seed % 2 === 0;
    if (openingTurnIsRight !== shouldTurnRight) {
      for (const point of this.points) point.x = -point.x;
    }

    const n = this.points.length;
    this.length = 0;
    for (let i = 0; i < n; i++) {
      const a = this.points[i];
      const b = this.points[(i + 1) % n];
      this.length += Math.hypot(b.x - a.x, b.y - a.y);
    }

    for (let i = 0; i < n; i++) {
      const prev = this.points[(i - 1 + n) % n];
      const next = this.points[(i + 1) % n];
      const len = Math.hypot(next.x - prev.x, next.y - prev.y) || 1;
      const tx = (next.x - prev.x) / len;
      const ty = (next.y - prev.y) / len;
      this.tangents.push({ x: tx, y: ty });
      this.normals.push({ x: -ty, y: tx });
    }
  }

  /** The lane-width profile. A few sections close or open one lane at a
   *  time, each on one edge only, so the lanes that stay open keep their
   *  boundaries. Returns the edge every point pinches, for the dividers. */
  #buildLaneSections(rng: Rng) {
    const n = this.points.length;
    const half = config.ROAD_WIDTH / 2;
    const laneWidth = config.ROAD_LANE_WIDTH;
    const leftHalf = new Array<number>(n).fill(half);
    const rightHalf = new Array<number>(n).fill(half);
    // A section closes or opens one lane at a time.  Moving just one edge is
    // important: the boundaries of all the lanes that remain stay in place.
    const sectionSide = new Array<'left' | 'right'>(n).fill('left');
    const targets = [
      config.ROAD_MIN_LANES,
      Math.max(config.ROAD_MIN_LANES, Math.min(config.ROAD_MAX_LANES, 2)),
      config.ROAD_MAX_LANES,
    ].slice(0, config.ROAD_SECTION_COUNT);
    for (let i = targets.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [targets[i], targets[j]] = [targets[j], targets[i]];
    }
    const transition = config.ROAD_SECTION_TRANSITION;
    const hold = config.ROAD_SECTION_LENGTH;
    const sectionLengths = targets.map(
      (target) => hold + 2 * transition * Math.abs(config.ROAD_LANES - target),
    );
    const profileStart = this.#featureStart + 8;
    const profileEnd = this.#featureEnd - 8;
    const totalSectionLength = sectionLengths.reduce(
      (sum, value) => sum + value,
      0,
    );
    let free = Math.max(0, profileEnd - profileStart - totalSectionLength);
    let cursor = profileStart;

    for (let s = 0; s < targets.length; s++) {
      const target = targets[s];
      const distance = Math.abs(config.ROAD_LANES - target);
      const sectionLen = sectionLengths[s];
      const gapsLeft = targets.length - s;
      const gap =
        gapsLeft > 0 ? Math.floor(rng() * (free / gapsLeft + 1)) : free;
      cursor += gap;
      free -= gap;
      const start = cursor;
      cursor += sectionLen;
      const pinchLeft = rng() < 0.5;

      for (let i = 0; i < sectionLen; i++) {
        let lanes: number;
        const enterLength = distance * transition;
        const exitStart = enterLength + hold;
        if (distance === 0) {
          lanes = target;
        } else if (i < enterLength) {
          const stage = Math.floor(i / transition);
          const local = i % transition;
          const progress = transition > 1 ? local / (transition - 1) : 1;
          const eased = 0.5 - 0.5 * Math.cos(progress * Math.PI);
          lanes =
            config.ROAD_LANES +
            ((target - config.ROAD_LANES) * (stage + eased)) / distance;
        } else if (i < exitStart) {
          lanes = target;
        } else {
          const stage = Math.floor((i - exitStart) / transition);
          const local = (i - exitStart) % transition;
          const progress = transition > 1 ? local / (transition - 1) : 1;
          const eased = 0.5 - 0.5 * Math.cos(progress * Math.PI);
          lanes =
            target +
            ((config.ROAD_LANES - target) * (stage + eased)) / distance;
        }
        const width = lanes * laneWidth;
        const idx = start + i;
        sectionSide[idx] = pinchLeft ? 'left' : 'right';
        if (pinchLeft) leftHalf[idx] = width - rightHalf[idx];
        else rightHalf[idx] = width - leftHalf[idx];
      }
    }
    this.leftHalf = leftHalf;
    this.rightHalf = rightHalf;
    return { sectionSide };
  }

  /** The two road edges, pushed out from the centerline by each half width. */
  #buildEdges() {
    const n = this.points.length;
    for (let i = 0; i < n; i++) {
      const p = this.points[i];
      const nm = this.normals[i];
      this.left.push({
        x: p.x + nm.x * this.leftHalf[i],
        y: p.y + nm.y * this.leftHalf[i],
      });
      this.right.push({
        x: p.x - nm.x * this.rightHalf[i],
        y: p.y - nm.y * this.rightHalf[i],
      });
    }
  }

  /** The uniform grid the per-car road membership query searches: every
   *  centerline segment registered in the cells its padded box touches. */
  #buildRoadGrid() {
    const padding = config.ROAD_MAX_LANES * config.ROAD_LANE_WIDTH + 4;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const point of this.points) {
      if (point.x < minX) minX = point.x;
      if (point.y < minY) minY = point.y;
      if (point.x > maxX) maxX = point.x;
      if (point.y > maxY) maxY = point.y;
    }

    this.#roadGridMinX =
      Math.floor((minX - padding) / this.#roadCellSize) * this.#roadCellSize;
    this.#roadGridMinY =
      Math.floor((minY - padding) / this.#roadCellSize) * this.#roadCellSize;
    const gridMaxX =
      Math.ceil((maxX + padding) / this.#roadCellSize) * this.#roadCellSize;
    const gridMaxY =
      Math.ceil((maxY + padding) / this.#roadCellSize) * this.#roadCellSize;
    this.#roadGridWidth = Math.ceil(
      (gridMaxX - this.#roadGridMinX) / this.#roadCellSize,
    );
    this.#roadGridHeight = Math.ceil(
      (gridMaxY - this.#roadGridMinY) / this.#roadCellSize,
    );

    this.#roadGrid.clear();
    for (let i = 0; i < this.points.length; i++) {
      const a = this.points[i];
      const b = this.points[(i + 1) % this.points.length];
      const minCellX = Math.floor(
        (Math.min(a.x, b.x) - padding - this.#roadGridMinX) /
          this.#roadCellSize,
      );
      const maxCellX = Math.floor(
        (Math.max(a.x, b.x) + padding - this.#roadGridMinX) /
          this.#roadCellSize,
      );
      const minCellY = Math.floor(
        (Math.min(a.y, b.y) - padding - this.#roadGridMinY) /
          this.#roadCellSize,
      );
      const maxCellY = Math.floor(
        (Math.max(a.y, b.y) + padding - this.#roadGridMinY) /
          this.#roadCellSize,
      );
      for (let cellY = minCellY; cellY <= maxCellY; cellY++) {
        for (let cellX = minCellX; cellX <= maxCellX; cellX++) {
          const key = cellX + cellY * this.#roadGridWidth;
          const cell = this.#roadGrid.get(key);
          if (cell) cell.push(i);
          else this.#roadGrid.set(key, [i]);
        }
      }
    }
  }

  /** The boundary edges, decimated into the segments the sensor rays bounce
   *  off, each with its precomputed box. */
  #buildSegments() {
    const n = this.points.length;
    const pushSegments = (bound: Vector[]) => {
      for (let i = 0; i < n; i += config.SENSOR_DECIMATION) {
        const a = bound[i];
        const b = bound[(i + config.SENSOR_DECIMATION) % n];
        this.segments.push({
          a,
          b,
          minX: Math.min(a.x, b.x),
          minY: Math.min(a.y, b.y),
          maxX: Math.max(a.x, b.x),
          maxY: Math.max(a.y, b.y),
        });
      }
    };
    pushSegments(this.left);
    pushSegments(this.right);
  }

  /** The gates across the road, one per even step around the loop. */
  #buildCheckpoints() {
    const n = this.points.length;
    for (let i = 0; i < config.CHECKPOINTS; i++) {
      const idx = Math.round((i / config.CHECKPOINTS) * n) % n;
      this.checkpoints.push(
        new Checkpoint(
          this.points[idx].x,
          this.points[idx].y,
          this.left[idx],
          this.right[idx],
          i,
        ),
      );
    }
  }

  /** The obstacles: evenly spaced slots over the open part of the road, each
   *  filled by a short attempt sequence inside its own slot.
   *
   *  Obstacles use the same seeded stream as the road and always remain
   *  round, leaving a useful lane around each one. Edge-anchored obstacles
   *  are centered on the boundary, so half of the obstacle can sit off-road. */
  #buildObstacles(rng: Rng, difficulty: number) {
    const n = this.points.length;
    const laneWidth = config.ROAD_LANE_WIDTH;
    const first = this.#featureStart;
    const last = this.#featureEnd;
    this.obstacles = [];
    this.#movingObstacles = [];
    this.#obstacleFlashPhase = 0;
    const span = Math.max(1, last - first);
    const obstacleCount = Math.round(
      config.OBSTACLES_MIN +
        difficulty * (config.OBSTACLES_MAX - config.OBSTACLES_MIN),
    );
    const movingObstacleTarget = Math.round(
      difficulty * config.MOVING_OBSTACLES_MAX,
    );
    let movingObstacleCount = 0;
    // Treat one checkpoint interval as a road section. At low difficulty,
    // obstacle centers are kept at least two sections apart; as difficulty
    // rises that gap eases down to one section, allowing the count to grow
    // without ever clustering obstacles at the start of the road.
    const sectionLength = span / config.CHECKPOINTS;
    // Indices are discrete, so round down once here; otherwise the rounded
    // center points at full difficulty would reject every fifth slot.
    const minimumSpacing = Math.max(
      1,
      Math.floor(sectionLength * (2 - difficulty)),
    );
    const step = span / obstacleCount;
    // Keep the random displacement inside the spacing budget. Without this
    // bound, jittering two neighboring evenly-spaced slots could put them
    // right next to each other again.
    const jitter = Math.max(0, (step - minimumSpacing) / 2);
    const roadWidthAt = (idx: number) =>
      this.leftHalf[idx] + this.rightHalf[idx];
    const hasLaneReductionAhead = (idx: number) => {
      for (
        let distance = 0;
        distance <= config.OBSTACLE_REDUCTION_CLEARANCE;
        distance++
      ) {
        const current = (idx + distance) % n;
        const next = (current + 1) % n;
        if (roadWidthAt(next) < roadWidthAt(current) - 1e-6) return true;
      }
      return false;
    };
    const makeObstacle = (idx: number) => {
      // Leave a short approach clear so a car is never forced to pass an
      // obstacle immediately before the road takes a lane away.
      if (hasLaneReductionAhead(idx)) return null;

      const roadWidth = roadWidthAt(idx);
      // A single-lane section has no safe passing lane, so leave it empty.
      if (roadWidth <= laneWidth * 1.5) return null;
      const p = this.points[idx];
      const t = this.tangents[idx];
      const roadAngle = Math.atan2(-t.x, -t.y);
      const maxWidth = Math.max(1, roadWidth - laneWidth);
      const minDiameter = Math.min(laneWidth * 0.7, maxWidth);
      const maxDiameter = Math.min(laneWidth * 0.8, maxWidth);
      const moving =
        movingObstacleCount < movingObstacleTarget &&
        roadWidth >= laneWidth * 3 - 1e-6;
      const size = moving ? config.MOVING_OBSTACLE_SCALE : 1;
      const width = (minDiameter + rng() * (maxDiameter - minDiameter)) * size;
      const crossHalf = width / 2;
      const leftRoom = this.leftHalf[idx] - crossHalf;
      const rightRoom = this.rightHalf[idx] - crossHalf;
      if (leftRoom < 0 || rightRoom < 0) return null;

      // On a two-lane road an obstacle this wide already occupies one lane.
      // Keep the other lane usable by anchoring the obstacle to an edge;
      // centering it would leave two half-lane slivers on either side.
      const twoLaneRoad = roadWidth <= laneWidth * 2 + 1e-6;
      const gap = config.OBSTACLE_PASS_GAP;
      const minWithGap = gap - rightRoom;
      const maxWithGap = leftRoom - gap;
      // Center edge-anchored obstacles on the boundary rather than placing
      // their outer edge flush with it. This lets half the obstacle overlap
      // the shoulder while the remaining road still has a full passable lane.
      const edgeOffset =
        rng() < 0.5 ? this.leftHalf[idx] : -this.rightHalf[idx];
      const off = moving
        ? this.leftHalf[idx] - crossHalf
        : twoLaneRoad
          ? edgeOffset
          : minWithGap <= maxWithGap && rng() > 0.25
            ? minWithGap + rng() * (maxWithGap - minWithGap)
            : edgeOffset;

      if (moving) movingObstacleCount++;
      return new Obstacle(
        p.x + this.normals[idx].x * off,
        p.y + this.normals[idx].y * off,
        roadAngle,
        width,
        width,
        'circle',
        moving ? 'moving' : 'static',
      );
    };

    const obstacleIndices: number[] = [];
    for (let i = 0; i < obstacleCount; i++) {
      const base = first + (i + 0.5) * step;
      let obstacle: Obstacle | null = null;
      // Search only inside this obstacle's own evenly-spaced slot. If the
      // slot falls in a one-lane section, leave it empty rather than retrying
      // at the next point and creating a cluster of obstacles.
      const offsets = [0, -jitter * 0.5, jitter * 0.5, -jitter, jitter];
      for (let attempt = 0; attempt < offsets.length && !obstacle; attempt++) {
        const idx = Math.round(base + offsets[attempt]);
        if (idx < first || idx > last) continue;
        if (
          obstacleIndices.some(
            (placedIdx) => Math.abs(placedIdx - idx) < minimumSpacing,
          )
        ) {
          continue;
        }
        obstacle = makeObstacle(idx);
        if (obstacle) obstacleIndices.push(idx);
      }
      if (obstacle) {
        this.obstacles.push(obstacle);
        if (obstacle.type === 'moving') {
          const state: MovingObstacleState = {
            obstacle,
            index: obstacleIndices[obstacleIndices.length - 1],
            progress: rng(),
            velocity: { x: 0, y: 0 },
            targetVelocity: { x: 0, y: 0 },
            pathX: 0,
            pathY: 0,
            pathLength2: 0,
          };
          this.#movingObstacles.push(state);
          this.#positionMovingObstacle(state);
        }
      }
    }
  }

  /** The static draw paths: the road strip between the two edges, the edges
   *  themselves, and the lane dividers, which follow the edge that stays put
   *  through each section. */
  #buildPaths(sectionSide: ('left' | 'right')[]) {
    const n = this.points.length;
    const laneWidth = config.ROAD_LANE_WIDTH;
    const loopPath = (pts: Vector[]) => {
      const path = new Path2D();
      path.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) path.lineTo(pts[i].x, pts[i].y);
      path.closePath();
      return path;
    };
    // the road surface is the variable-width strip between the two edges
    const strip = new Path2D();
    strip.moveTo(this.left[0].x, this.left[0].y);
    for (let i = 1; i < n; i++) strip.lineTo(this.left[i].x, this.left[i].y);
    for (let i = n - 1; i >= 0; i--)
      strip.lineTo(this.right[i].x, this.right[i].y);
    strip.closePath();
    this.roadPath = strip;
    this.edgePaths = [loopPath(this.left), loopPath(this.right)];
    for (let divider = 1; divider < config.ROAD_MAX_LANES; divider++) {
      const path = new Path2D();
      let drawing = false;
      for (let step = 0; step <= n; step++) {
        const i = step % n;
        const stableEdge =
          sectionSide[i] === 'left' ? -this.rightHalf[i] : this.leftHalf[i];
        const direction = sectionSide[i] === 'left' ? 1 : -1;
        const off = stableEdge + direction * divider * laneWidth;
        // Divider slots are measured from the untouched edge.  Thus only the
        // boundary of a lane being closed reaches the moving edge; all
        // unaffected lane boundaries remain separate through the transition.
        const valid =
          off > -this.rightHalf[i] + 1e-6 && off < this.leftHalf[i] - 1e-6;
        if (valid) {
          const p = this.points[i];
          if (!drawing)
            path.moveTo(
              p.x + this.normals[i].x * off,
              p.y + this.normals[i].y * off,
            );
          else
            path.lineTo(
              p.x + this.normals[i].x * off,
              p.y + this.normals[i].y * off,
            );
          drawing = true;
        } else {
          drawing = false;
        }
      }
      this.lanePaths.push(path);
    }
  }

  #positionMovingObstacle(state: MovingObstacleState) {
    const index = state.index;
    const halfWidth = state.obstacle.width / 2;
    const from = this.leftHalf[index] - halfWidth;
    const to = -this.rightHalf[index] + halfWidth;
    const normal = this.normals[index];
    state.pathX = normal.x * (to - from);
    state.pathY = normal.y * (to - from);
    state.pathLength2 = state.pathX ** 2 + state.pathY ** 2;
    if (state.targetVelocity.x === 0 && state.targetVelocity.y === 0) {
      const pathLength = Math.sqrt(state.pathLength2) || 1;
      const speed = pathLength * config.MOVING_OBSTACLE_SPEED;
      state.targetVelocity.x = (state.pathX / pathLength) * speed;
      state.targetVelocity.y = (state.pathY / pathLength) * speed;
      state.velocity.x = state.targetVelocity.x;
      state.velocity.y = state.targetVelocity.y;
    }

    const velocityLength = Math.hypot(state.velocity.x, state.velocity.y);
    state.obstacle.movementSpeed = velocityLength;
    state.obstacle.movementDirectionX =
      velocityLength > 1e-6 ? state.velocity.x / velocityLength : 0;
    state.obstacle.movementDirectionY =
      velocityLength > 1e-6 ? state.velocity.y / velocityLength : 0;
    const offset = from + (to - from) * state.progress;
    const point = this.points[index];
    const tangent = this.tangents[index];
    state.obstacle.setPosition(
      point.x + normal.x * offset,
      point.y + normal.y * offset,
      Math.atan2(-tangent.x, -tangent.y),
    );
  }

  /** Move between the road edges with vector-based, gradual turns. */
  updateObstacles() {
    this.#obstacleFlashPhase += config.OBSTACLE_FLASH_SPEED;
    const warningFlash = Math.floor(this.#obstacleFlashPhase) % 2 === 1;
    for (const obstacle of this.obstacles) {
      obstacle.warningFlash = warningFlash;
    }

    for (const state of this.#movingObstacles) {
      state.velocity.x +=
        (state.targetVelocity.x - state.velocity.x) *
        config.MOVING_OBSTACLE_TURN_RESPONSE;
      state.velocity.y +=
        (state.targetVelocity.y - state.velocity.y) *
        config.MOVING_OBSTACLE_TURN_RESPONSE;
      const progressDelta =
        (state.velocity.x * state.pathX + state.velocity.y * state.pathY) /
        state.pathLength2;
      const nextProgress = state.progress + progressDelta;
      if (nextProgress >= 1) {
        state.progress = 1;
        state.targetVelocity.x = -state.targetVelocity.x;
        state.targetVelocity.y = -state.targetVelocity.y;
        state.velocity.x = 0;
        state.velocity.y = 0;
      } else if (nextProgress <= 0) {
        state.progress = 0;
        state.targetVelocity.x = -state.targetVelocity.x;
        state.targetVelocity.y = -state.targetVelocity.y;
        state.velocity.x = 0;
        state.velocity.y = 0;
      } else {
        state.progress = nextProgress;
      }
      this.#positionMovingObstacle(state);
    }
  }

  #indexAtArc(arc: number) {
    const n = this.points.length;
    const per = this.length / n;
    return ((Math.round(arc / per) % n) + n) % n;
  }

  /** true when the point sits between the actual left and right road edges */
  isOnRoad(x: number, y: number) {
    const key = this.#roadCellKey(x, y);
    if (key === undefined) return false;
    const candidates = this.#roadGrid.get(key);
    if (!candidates) return false;

    let best = candidates[0];
    let bestT = 0;
    let bestD = Infinity;
    for (let candidate = 0; candidate < candidates.length; candidate++) {
      const i = candidates[candidate];
      const a = this.points[i];
      const b = this.points[(i + 1) % this.points.length];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const length2 = dx * dx + dy * dy;
      let t = length2 ? ((x - a.x) * dx + (y - a.y) * dy) / length2 : 0;
      t = clamp(t, 0, 1);
      const px = a.x + dx * t;
      const py = a.y + dy * t;
      const distance = (x - px) * (x - px) + (y - py) * (y - py);
      if (distance < bestD) {
        bestD = distance;
        best = i;
        bestT = t;
      }
    }

    const next = (best + 1) % this.points.length;
    const p = this.points[best];
    const q = this.points[next];
    let normalX =
      this.normals[best].x * (1 - bestT) + this.normals[next].x * bestT;
    let normalY =
      this.normals[best].y * (1 - bestT) + this.normals[next].y * bestT;
    const normalLength = Math.hypot(normalX, normalY) || 1;
    normalX /= normalLength;
    normalY /= normalLength;
    const left =
      this.leftHalf[best] * (1 - bestT) + this.leftHalf[next] * bestT;
    const right =
      this.rightHalf[best] * (1 - bestT) + this.rightHalf[next] * bestT;
    const centerX = p.x + (q.x - p.x) * bestT;
    const centerY = p.y + (q.y - p.y) * bestT;
    const lateral = (x - centerX) * normalX + (y - centerY) * normalY;

    // Check both bounds explicitly. A one-lane section can sit entirely on
    // one side of the centerline, so choosing a bound from the sign of the
    // point would incorrectly treat the space between the centerline and the
    // road edge as drivable.
    return lateral >= -right - 4 && lateral <= left + 4;
  }

  #roadCellKey(x: number, y: number) {
    const cellX = Math.floor((x - this.#roadGridMinX) / this.#roadCellSize);
    const cellY = Math.floor((y - this.#roadGridMinY) / this.#roadCellSize);
    if (
      cellX < 0 ||
      cellX >= this.#roadGridWidth ||
      cellY < 0 ||
      cellY >= this.#roadGridHeight
    )
      return undefined;
    return cellX + cellY * this.#roadGridWidth;
  }

  /** the single start point, just behind the line, every car overlaps there */
  getSpawn() {
    const idx = this.#indexAtArc(-config.SPAWN_OFFSET);
    const p = this.points[idx];
    const gate = this.checkpoints[0];
    return {
      x: p.x,
      y: p.y,
      // face the first gate, that is where the score starts
      angle: Math.atan2(p.x - gate.x, p.y - gate.y),
    };
  }

  draw(ctx: CanvasRenderingContext2D) {
    ctx.lineJoin = 'round';
    ctx.fillStyle = config.ROAD_COLOR;
    ctx.fill(this.roadPath);

    ctx.setLineDash([20, 20]);
    ctx.strokeStyle = config.LANE_COLOR;
    ctx.lineWidth = 3;
    for (let i = 0; i < this.lanePaths.length; i++) {
      ctx.stroke(this.lanePaths[i]);
    }
    ctx.setLineDash([25, 15]);

    ctx.lineWidth = 12;
    for (let i = 0; i < this.edgePaths.length; i++) {
      ctx.strokeStyle = config.EDGE_COLORS[0];
      ctx.setLineDash([]);
      ctx.stroke(this.edgePaths[i]);
      ctx.setLineDash([35, 35]);
      ctx.strokeStyle = config.EDGE_COLORS[1];
      ctx.stroke(this.edgePaths[i]);
    }
  }
}

/** The radius harmonics. Four low frequencies give wide sweeping turns;
 *  extra waves come from the same seeded stream, so later seeds add more
 *  frequent, sharper curves while every map stays deterministic. */
function buildWaves(rng: Rng, difficulty: number): Wave[] {
  const waves: Wave[] = [];
  for (let k = 0; k < config.CIRCUIT_BASE_HARMONICS; k++) {
    waves.push({
      freq: k + 2,
      amp:
        (0.25 + rng() * 0.75) *
        (config.CIRCUIT_WAVINESS / config.CIRCUIT_BASE_HARMONICS) *
        (1 + difficulty * config.CIRCUIT_BASE_AMPLITUDE_GROWTH),
      phase: rng() * Math.PI * 2,
    });
  }
  const extraHarmonics = Math.ceil(difficulty * config.CIRCUIT_EXTRA_HARMONICS);
  for (let k = 0; k < extraHarmonics; k++) {
    waves.push({
      freq: config.CIRCUIT_EXTRA_HARMONIC_START + k,
      amp:
        (0.25 + rng() * 0.75) *
        (config.CIRCUIT_EXTRA_WAVINESS / config.CIRCUIT_EXTRA_HARMONICS) *
        difficulty,
      phase: rng() * Math.PI * 2,
    });
  }
  return waves;
}

/** In the canvas coordinate system, positive curvature turns the car right. */
function turnIsRight(points: Vector[]) {
  const a = points[0];
  const b = points[1];
  const c = points[2];
  const abX = b.x - a.x;
  const abY = b.y - a.y;
  const bcX = c.x - b.x;
  const bcY = c.y - b.y;
  return abX * bcY - abY * bcX > 0;
}

/** re-paces a closed polyline so the points sit at even arc distances */
function resample(input: Vector[], count: number): Vector[] {
  const n = input.length;
  const seg = new Array<number>(n);
  let total = 0;
  for (let i = 0; i < n; i++) {
    const a = input[i];
    const b = input[(i + 1) % n];
    seg[i] = Math.hypot(b.x - a.x, b.y - a.y);
    total += seg[i];
  }
  const out = new Array<Vector>(count);
  const step = total / count;
  let from = 0;
  let covered = 0;
  for (let i = 0; i < count; i++) {
    const target = i * step;
    while (covered + seg[from] < target) {
      covered += seg[from];
      from = (from + 1) % n;
    }
    const a = input[from];
    const b = input[(from + 1) % n];
    const t = seg[from] ? (target - covered) / seg[from] : 0;
    out[i] = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
  }
  return out;
}
