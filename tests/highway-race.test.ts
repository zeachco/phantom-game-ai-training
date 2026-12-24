import { afterEach, expect, test } from 'bun:test';
import { NeuralNetwork } from '../src/ai/Network';
import { initGameStorage } from '../src/ai/utils';
import type { Car } from '../src/games/highway/classes/Car';
import { config } from '../src/games/highway/classes/Config';
import { HighwayRace } from '../src/games/highway/classes/HighwayRace';
import { Road } from '../src/games/highway/classes/Road';
import type { defaultState } from '../src/games/highway/utilities';
import { loadTrainFroms } from '../src/utilities/trainFrom';
import { installLocalStorage, makeStorage } from './testEnv';

/**
 * The highway lifecycle the entry point drives through HighwayRace: the
 * spawn contract (a teacher-driven run fields one student), the distillation
 * wiring, the trained-weight handoff, and the final save pass. The pools
 * shrink to a couple of cars per layer so the assertions stay exact.
 */

/** a canvas stub that records nothing: the sprite paint is CarSprite's test */
function stubCanvas() {
  const ctx = new Proxy(
    {},
    {
      get: (target, prop: string) =>
        prop in target ? target[prop] : () => undefined,
      set: (target, prop: string, value) => {
        target[prop] = value;
        return true;
      },
    },
  );
  return { width: 0, height: 0, getContext: () => ctx };
}

function stubEnv() {
  const original = {
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    Image: Object.getOwnPropertyDescriptor(globalThis, 'Image'),
  };
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement: () => stubCanvas(),
      addEventListener: () => {},
      removeEventListener: () => {},
    },
  });
  class FakeImage {
    src = '';
    onload: (() => void) | null = null;
    complete = true;
  }
  Object.defineProperty(globalThis, 'Image', {
    configurable: true,
    value: FakeImage,
  });
  return () => {
    for (const [key, descriptor] of Object.entries(original) as [
      string,
      PropertyDescriptor | undefined,
    ][]) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };
}

/** the original pool shape, restored after every test */
const originalCarsPerLayers = config.CARS_PER_LAYERS;
const originalMinCars = config.MIN_CARS_PER_LAYER;

afterEach(() => {
  config.CARS_PER_LAYERS = originalCarsPerLayers;
  config.MIN_CARS_PER_LAYER = originalMinCars;
});

/** a small pool: one configured car per layer, no explorer floor */
function shrinkPools() {
  config.CARS_PER_LAYERS = Array.from(
    { length: config.MAX_NETWORK_LAYERS + 1 },
    (_, layer) => (layer === 0 ? 0 : 1),
  );
  config.MIN_CARS_PER_LAYER = 1;
}

function freshState(): typeof defaultState {
  return {
    cars: [],
    sortedCars: [],
    living: 0,
    traffic: [],
    player: undefined,
    sortedModels: [],
    sortedMixed: [],
    playing: false,
  };
}

function makeRace() {
  const restoreEnv = stubEnv();
  const { store, storage } = makeStorage();
  const restoreStorage = installLocalStorage(storage);
  shrinkPools();
  const io = initGameStorage('highway');
  const state = freshState();
  const road = new Road(100, 180, 2);
  let restarts = 0;
  const race = new HighwayRace(state, io, road, {
    onRestart: () => {
      restarts += 1;
      race.initialize();
    },
  });
  return {
    race,
    state,
    store,
    restarts: () => restarts,
    restore() {
      restoreStorage();
      restoreEnv();
    },
  };
}

/** the cars one full layer fields: the configured swarm plus one explorer */
function fullLayerSlots(): number {
  return Math.max(config.CARS_PER_LAYERS[1], config.MIN_CARS_PER_LAYER) + 1;
}

/** drive a few distilled frames so the run counts as trained */
function distillFrames(car: Car, frames: number): void {
  const inputs = car.brain.levels[0].weights.length;
  const teacher = new NeuralNetwork(inputs, 4, 1);
  car.distill.teacher = teacher;
  car.distill.distillRun = true;
  const values = new Array(inputs).fill(0.5);
  for (let i = 0; i < frames; i++) car.distill.frame(values, car.brain);
}

test('a fresh experiment fields the swarm and the traffic, and starts the run', () => {
  const env = makeRace();
  try {
    env.race.initialize();
    const slots = fullLayerSlots();
    expect(env.state.cars).toHaveLength(config.MAX_NETWORK_LAYERS * slots);
    expect(env.state.cars.every((car) => car.useAI && !car.damaged)).toBe(true);
    for (let layer = 1; layer <= config.MAX_NETWORK_LAYERS; layer++) {
      expect(
        env.state.cars.filter((car) => car.brainLayers === layer),
      ).toHaveLength(slots);
    }
    expect(env.state.traffic).toHaveLength(config.trafficConfig.length);
    expect(env.state.living).toBe(env.state.cars.length);
    expect(env.state.playing).toBe(true);
    // no saved model: no compatible death car, the run continues without it
    expect(env.state.player).toBeUndefined();
  } finally {
    env.restore();
  }
});

test('a teacher-driven run fields a single student and restarts the experiment', () => {
  const env = makeRace();
  try {
    env.race.initialize();
    const full = env.state.cars.length;
    expect(env.race.setTrainFrom(1, 2)).toBe(true);
    expect(env.restarts()).toBe(1);
    expect(env.race.trainFrom(1)).toBe(2);
    expect(env.race.isDistilling(1)).toBe(true);
    expect(env.state.cars.filter((car) => car.brainLayers === 1)).toHaveLength(
      1,
    );
    expect(env.state.cars).toHaveLength(full - fullLayerSlots() + 1);
    // the teacher group has no champion yet: no score to show
    expect(env.race.teacherScore(1)).toBeNull();
  } finally {
    env.restore();
  }
});

test('a group cannot teach itself, and freeing a run leaves the student disqualified', () => {
  const env = makeRace();
  try {
    env.race.initialize();
    expect(env.race.setTrainFrom(1, 1)).toBe(false);
    expect(env.race.trainFrom(1)).toBeNull();
    expect(env.restarts()).toBe(0);

    env.race.setTrainFrom(2, 'mixed');
    expect(
      loadTrainFroms('highway').find(([student]) => student === 2)?.[1],
    ).toBe('mixed');

    // freeing the group persists the choice away, but the last student keeps
    // its disqualified run until it dies under its own model
    env.race.setTrainFrom(2, null);
    expect(env.race.trainFrom(2)).toBeNull();
    expect(env.race.isDistilling(2)).toBe(true);
    expect(
      loadTrainFroms('highway').find(([student]) => student === 2),
    ).toBeUndefined();
  } finally {
    env.restore();
  }
});

test('a freed group hands the trained student on when its last car dies', () => {
  const env = makeRace();
  try {
    env.race.initialize();
    env.race.setTrainFrom(1, 2);
    env.race.setTrainFrom(1, null);
    const student = env.state.cars.find((car) => car.brainLayers === 1);
    expect(student).toBeDefined();
    distillFrames(student!, 3);
    expect(student!.distill.teacherFrames).toBe(3);
    student!.brain.score = 12;
    student!.damaged = true;

    const livingBefore = env.state.living;
    env.race.settleCar(student!, true);
    expect(env.state.living).toBe(livingBefore - 1);

    // the trained weights became the group's base model, carrying the score
    // the group already had (none yet here) so the trainee must beat it
    const saved = env.state.sortedModels[1] ?? [];
    expect(saved).toHaveLength(1);
    expect(saved[0].score).toBe(0);
    // and the save reached the storage under the group key
    expect(env.store.has('highway_1')).toBe(true);
  } finally {
    env.restore();
  }
});

test('a student that never distilled does not replace the champion', () => {
  const env = makeRace();
  try {
    env.race.initialize();
    const car = env.state.cars.find((c) => c.brainLayers === 1);
    car!.damaged = true;
    env.race.settleCar(car!, true);
    // no teacher ever drove the car: nothing is saved for the group
    expect(env.store.has('highway_1')).toBe(false);
    expect(env.state.sortedModels[1] ?? []).toHaveLength(0);
  } finally {
    env.restore();
  }
});

test('championOf hydrates a plain save once and caches it', () => {
  const env = makeRace();
  try {
    env.race.initialize();
    const car = env.state.cars.find((c) => c.brainLayers === 1);
    car!.brain.score = 30;
    // saves are plain data with no methods: the teacher must be hydrated
    env.state.sortedModels[1] = [JSON.parse(JSON.stringify(car!.brain))];

    const first = env.race.championOf(1);
    expect(first).toBeInstanceOf(NeuralNetwork);
    // the second call answers from the cache: one hydration per saved brain
    expect(env.race.championOf(1)).toBe(first);
    expect(env.race.championOf(3)).toBeNull();
  } finally {
    env.restore();
  }
});

test('the final save pass stores the free brains and hands on the trained students', () => {
  const env = makeRace();
  try {
    env.race.initialize();
    env.race.setTrainFrom(1, 2);
    const student = env.state.cars.find((car) => car.brainLayers === 1);
    distillFrames(student!, 2);
    env.state.sortedCars = env.state.cars.slice();

    env.race.saveFinalModels();

    // the trained student became group 1's base model...
    expect(env.state.sortedModels[1] ?? []).toHaveLength(1);
    expect(env.store.has('highway_1')).toBe(true);
    // ...and the other groups' brains went up as the final save
    expect(env.store.has('highway_2')).toBe(true);
    // the run is over: every group is back to free training
    expect(env.race.trainFrom(1)).toBeNull();
    expect(env.race.isDistilling(1)).toBe(false);
  } finally {
    env.restore();
  }
});
