import { expect, test } from 'bun:test';
import { Circuit } from '../src/games/circuit/classes/Circuit';
import { config } from '../src/games/circuit/classes/Config';

/**
 * The circuit track build. One seeded random stream feeds every stage, so
 * these tests pin the two things a later change must not break by accident:
 * a seed keeps meaning the same map, and the build keeps its invariants
 * whatever the config constants say.
 *
 * The build only needs Path2D, which headless bun does not have.
 */
function withPath2d<T>(run: () => T): T {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'Path2D');
  Object.defineProperty(globalThis, 'Path2D', {
    configurable: true,
    value: class {
      moveTo() {}
      lineTo() {}
      closePath() {}
    },
  });
  try {
    return run();
  } finally {
    if (previous) Object.defineProperty(globalThis, 'Path2D', previous);
    else Reflect.deleteProperty(globalThis, 'Path2D');
  }
}

const SEEDS = [0, 1, 2, 7, 13, 42, 99, 100, 137, 1234];

/** the obstacle budget the difficulty formula allows for a seed */
function obstacleBudget(seed: number) {
  const difficulty = Math.min(
    1,
    Math.max(0, seed) / config.CIRCUIT_DIFFICULTY_SEED_BASE,
  );
  return Math.round(
    config.OBSTACLES_MIN +
      difficulty * (config.OBSTACLES_MAX - config.OBSTACLES_MIN),
  );
}

test('a seed always builds the same track', () => {
  withPath2d(() => {
    const shape = (circuit: Circuit) => [
      circuit.points,
      circuit.leftHalf,
      circuit.rightHalf,
      circuit.obstacles.map((obstacle) => [
        obstacle.x,
        obstacle.y,
        obstacle.width,
      ]),
    ];
    expect(shape(new Circuit(42))).toEqual(shape(new Circuit(42)));
  });
});

test('a different seed builds a different track', () => {
  withPath2d(() => {
    expect(new Circuit(0).points[50]).not.toEqual(new Circuit(1).points[50]);
  });
});

test('the centerline is a closed loop of evenly spaced unit frames', () => {
  withPath2d(() => {
    for (const seed of SEEDS) {
      const circuit = new Circuit(seed);
      const count = circuit.points.length;
      expect(count).toBe(config.CIRCUIT_SAMPLES);
      expect(circuit.tangents).toHaveLength(count);
      expect(circuit.normals).toHaveLength(count);
      for (let i = 0; i < count; i++) {
        // unit frames, to floating point noise
        expect(
          Math.abs(
            Math.hypot(circuit.tangents[i].x, circuit.tangents[i].y) - 1,
          ),
        ).toBeLessThan(1e-9);
        expect(
          Math.abs(Math.hypot(circuit.normals[i].x, circuit.normals[i].y) - 1),
        ).toBeLessThan(1e-9);
      }
      // both boundary edges are decimated the same way
      expect(circuit.segments).toHaveLength(
        2 * Math.ceil(count / config.SENSOR_DECIMATION),
      );
      expect(circuit.checkpoints).toHaveLength(config.CHECKPOINTS);
    }
  });
});

test('the road never grows past its widest section', () => {
  withPath2d(() => {
    const widest = config.ROAD_MAX_LANES * config.ROAD_LANE_WIDTH;
    for (const seed of SEEDS) {
      const circuit = new Circuit(seed);
      for (let i = 0; i < circuit.points.length; i++) {
        // a pinch can push one edge past the centerline, so only the sum is
        // bounded: it is the lane count the section asks for
        expect(circuit.leftHalf[i] + circuit.rightHalf[i]).toBeLessThanOrEqual(
          widest + 1e-6,
        );
      }
    }
  });
});

test('every obstacle sits on the road, inside the difficulty budget', () => {
  withPath2d(() => {
    for (const seed of SEEDS) {
      const circuit = new Circuit(seed);
      expect(circuit.obstacles.length).toBeLessThanOrEqual(
        obstacleBudget(seed),
      );
      let moving = 0;
      for (const obstacle of circuit.obstacles) {
        // an obstacle is anchored to one edge or centred between the two, so
        // its centre is always between the two road edges
        expect(circuit.isOnRoad(obstacle.x, obstacle.y)).toBe(true);
        if (obstacle.type === 'moving') moving++;
      }
      expect(moving).toBeLessThanOrEqual(config.MOVING_OBSTACLES_MAX);
    }
  });
});

/**
 * The map fingerprint. It pins the order the seeded draws are consumed: run
 * one stage of the build ahead of another and every map changes shape while
 * still passing the invariants above. A deliberate generator or config change
 * moves these numbers too, and that is the point — the maps everyone trains
 * on changed, so update the fingerprint on purpose.
 */
test('the seed 7 map keeps its fingerprint', () => {
  withPath2d(() => {
    const circuit = new Circuit(7);
    const round = (value: number) => Math.round(value * 1000) / 1000;
    expect(round(circuit.length)).toBe(9726.678);
    expect(round(circuit.points[96].x)).toBe(1507.853);
    expect(round(circuit.points[96].y)).toBe(154.246);
    expect(circuit.obstacles).toHaveLength(5);
    expect(circuit.obstacles.map((obstacle) => round(obstacle.width))).toEqual([
      35.022, 47.267, 42.928, 42.447, 46.081,
    ]);
  });
});
