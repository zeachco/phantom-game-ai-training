import { brainIoMatches } from '../../../ai/distill';
import {
  expertSlotIds,
  hydrateExperts,
  MIXED_KIND,
  MIXED_LEVELS,
  MixedNetwork,
} from '../../../ai/Mixed';
import { NeuralNetwork } from '../../../ai/Network';
import {
  type fileUtilities,
  networkLevelSizes,
  type SavedModel,
} from '../../../ai/utils';
import { layerColor, MIXED_COLOR } from '../../../utilities/ai/colors';
import {
  loadTrainFroms,
  saveTrainFrom,
  studentLabel,
  trainedBrain,
  withTrainedBrain,
} from '../../../utilities/trainFrom';
import { ControlType } from '../../../utilities/types';
import {
  type defaultState,
  layerMutationTarget,
  mutationDivider,
} from '../utilities';
import { Car } from './Car';
import { config } from './Config';
import type { Road } from './Road';

/** the storage surface the race reads and writes, from ai/utils */
type ModelIo = ReturnType<typeof fileUtilities>;

/** models kept per group in the local save lists */
const SAVE_LIST_SIZE = 7;
/** the mixed group keeps a single champion save */
const MIXED_SAVE_SIZE = 1;

/**
 * The shared student-spawn loop, one car per slot: each brain is mutated
 * from the group's saved champion, the mutation factor scaled by the slot
 * index. When the saved brain no longer fits the current sensors, the car
 * keeps the constructor's random brain and starts fresh, and so do the cars
 * after it.
 */
function spawnStudents(
  cars: Car[],
  slots: number,
  savedModel: SavedModel | undefined,
  carsNb: number,
  mutationTarget: number,
  makeCar: (i: number) => Car,
  relabel: (i: number) => string,
  onIncompatible?: (car: Car, err: unknown) => void,
): void {
  let isSaveCompatible = true;
  for (let i = 0; i < slots; i++) {
    const car = makeCar(i);
    if (savedModel && car.brain) {
      car.brain.mutationIndex = i;
      car.brain.mutationFactor = (i / carsNb) * mutationTarget;
      try {
        if (isSaveCompatible) car.brain.mutate(savedModel);
      } catch (err) {
        isSaveCompatible = false;
        onIncompatible?.(car, err);
      }
      car.label = relabel(i);
    }
    cars.push(car);
  }
}

/**
 * Owns the non-visual part of a highway run: the model libraries, the
 * distillation state, and every car the experiment fields. The entry point
 * keeps the road, the death rays, the simulation step and the HUD, and asks
 * the race to field the cars, wire the distillation each frame and settle
 * the deaths.
 *
 * Highway differs from the three seed games (which share RaceBase): it has
 * no tracks or seeds, one experiment ends in a single save pass instead of
 * per-group promotion, and the mutation target is the layer's rung on the
 * best-worst ladder rather than a per-group slot ladder.
 */
export class HighwayRace {
  // distillation targets: which group each group imitates, per group key
  #trainFroms = new Map<string, number | 'mixed'>();
  /** groups freed from a teacher whose last student must still die under
   *  its own model before its weights are handed on */
  #learningOnlyGroups = new Set<string>();
  // the expert library the mixed selector routes to, rehydrated on every load
  #mixedExperts: NeuralNetwork[] = [];
  // champions loaded from the saves are plain data with no methods; the
  // teacher must drive, so a raw one is hydrated once per saved brain
  #championCaches = new Map<
    number | 'mixed',
    { champion: object; brain: NeuralNetwork }
  >();

  constructor(
    private readonly state: typeof defaultState,
    private readonly io: ModelIo,
    private readonly road: Road,
    private readonly options: {
      /** restart the whole experiment (a new teacher needs one student) */
      onRestart: () => void;
    },
  ) {
    for (const [student, target] of loadTrainFroms('highway'))
      this.#trainFroms.set(String(student), target);
  }

  /** the group an entity belongs to, by its brain kind and depth: the group
   *  key is the follow value (number | 'mixed'), not the string brainKey,
   *  because it indexes the sortedModels arrays */
  #groupKeyOf(car: Car): number | 'mixed' {
    return car.brain instanceof MixedNetwork ? 'mixed' : car.brainLayers;
  }

  /**
   * The champion of a group: its best saved brain, null while it has none.
   * called per frame, but the expensive hydration is memoized in
   * #championCaches, so this branch runs once per saved brain — keep it
   * dense, one pass per call
   */
  championOf(value: number | 'mixed'): NeuralNetwork | null {
    const saved =
      value === 'mixed'
        ? (this.state.sortedMixed[MIXED_LEVELS]?.[0] ?? null)
        : (this.state.sortedModels[value]?.[0] ?? null);
    if (!saved) return null;
    if (typeof (saved as NeuralNetwork).process === 'function')
      return saved as NeuralNetwork;
    const cached = this.#championCaches.get(value);
    if (cached?.champion === saved) return cached.brain;
    const brain =
      value === 'mixed'
        ? MixedNetwork.fromSave(
            saved,
            config.SENSORS + 1,
            4,
            this.#mixedExperts,
            {
              hiddenNodes: config.MIXED_HIDDEN_NODES,
            },
          )
        : NeuralNetwork.hydrate(saved);
    if (!brain) return null;
    // train-from only needs matching inputs and outputs: any depth or kind is
    // fine, but a mismatched brain would teach a different function
    if (!brainIoMatches(brain, config.SENSORS + 1, 4)) return null;
    this.#championCaches.set(value, { champion: saved, brain });
    return brain;
  }

  /** true while the group is teacher-driven: its run is disqualified from
   *  saves and its score is frozen by the car itself */
  isDistilling(value: number | 'mixed'): boolean {
    return (
      this.#trainFroms.has(String(value)) ||
      this.#learningOnlyGroups.has(String(value))
    );
  }

  /** the group's stored distillation target, null for free training */
  trainFrom(value: number | 'mixed'): number | 'mixed' | null {
    return this.#trainFroms.get(String(value)) ?? null;
  }

  /** point a group at a teacher brain group, or null to free it. Starting a
   *  guide run needs one student car, so the experiment restarts; freeing a
   *  group keeps its current car alive and disqualified until it dies under
   *  its own model. */
  setTrainFrom(
    value: number | 'mixed',
    target: number | 'mixed' | null,
  ): boolean {
    if (target !== null && value === target) return false;
    if (target === null) {
      const wasLearning = this.#trainFroms.delete(String(value));
      if (wasLearning) this.#learningOnlyGroups.add(String(value));
    } else {
      this.#learningOnlyGroups.delete(String(value));
      this.#trainFroms.set(String(value), target);
    }
    saveTrainFrom('highway', value, target);
    if (target !== null) this.options.onRestart();
    return true;
  }

  /** score of the brain the group distills from, null for free training or
   *  while the target has no champion yet */
  teacherScore(value: number | 'mixed'): number | null {
    const target = this.#trainFroms.get(String(value));
    if (target === undefined) return null;
    return this.championOf(target)?.score ?? null;
  }

  /**
   * The end of a run: every distillation selection goes back to free training,
   * together with the persisted choice, so the next run measures the student
   * itself rather than its teacher.
   */
  #endDistillRuns(): void {
    for (const value of [...this.#trainFroms.keys()]) {
      const student: number | 'mixed' =
        value === 'mixed' ? 'mixed' : Number(value);
      saveTrainFrom('highway', student, null);
    }
    this.#trainFroms.clear();
    this.#learningOnlyGroups.clear();
  }

  /**
   * Hand a trained student's weights to the next generation: the brain becomes
   * the group's saved base model, so the next run mutates from what the
   * student learned, while preserving the score it had before training so the
   * trainee still has to beat that record in a normal run.
   */
  keepTrainedBrain(car: Car): void {
    // if no teacher ever drove the car nothing was distilled: the student's
    // weights are untrained and must not replace the group's champion
    if (!car.distill.teacherFrames) return;
    const value = this.#groupKeyOf(car);
    const saved =
      value === 'mixed'
        ? (this.state.sortedMixed[MIXED_LEVELS] ?? [])
        : (this.state.sortedModels[value] ?? []);
    const trained = trainedBrain(car.brain, saved[0]?.score ?? 0);
    if (value === 'mixed') {
      this.state.sortedMixed[MIXED_LEVELS] = withTrainedBrain(
        saved,
        trained,
        MIXED_SAVE_SIZE,
      );
      this.io.saveBestModels([trained], MIXED_SAVE_SIZE);
      return;
    }
    this.state.sortedModels[value] = withTrainedBrain(
      saved,
      trained,
      SAVE_LIST_SIZE,
    );
    this.io.saveModelList(value, this.state.sortedModels[value]);
  }

  /**
   * The end-of-experiment save pass: every AI car's brain goes up, except the
   * teacher-driven ones, which carry their learned weights and score into the
   * next generation without competing in the normal save pass.
   */
  saveFinalModels(): void {
    const finalSort = this.state.sortedCars.filter((c) => c.useAI);
    const trained = finalSort.filter((c) =>
      this.isDistilling(this.#groupKeyOf(c)),
    );
    this.io.saveBestModels(
      finalSort
        .filter((c) => !this.isDistilling(this.#groupKeyOf(c)))
        .map((c) => c.brain),
      SAVE_LIST_SIZE,
    );
    for (const car of trained) this.keepTrainedBrain(car);
    // the run is over: back to free training for every group
    this.#endDistillRuns();
  }

  /**
   * Wire one car's distillation for this frame, before it updates: the teacher
   * drives the car, the own brain backpropagates. Groups freed from a teacher
   * keep the run flag until their last student dies under its own model.
   */
  prepareCar(car: Car): void {
    const group = this.#groupKeyOf(car);
    const target = car.useAI ? this.#trainFroms.get(String(group)) : undefined;
    car.distill.teacher = target === undefined ? null : this.championOf(target);
    car.distill.distillRun =
      target !== undefined || this.#learningOnlyGroups.has(String(group));
  }

  /** Settle one car that just took damage: the living count drops, and a
   *  group freed from its teacher hands the trained student's weights on the
   *  moment its last student dies. */
  settleCar(car: Car, alive: boolean): void {
    if (!alive || !car.damaged) return;
    this.state.living--;
    const group = this.#groupKeyOf(car);
    if (this.#learningOnlyGroups.has(String(group))) this.keepTrainedBrain(car);
  }

  /**
   * Load both model libraries. The mixed saves are validated against the
   * expert library loaded just above, so a mixed save whose experts no
   * longer fit is kept out of the pool.
   */
  loadModelLibraries(): void {
    const inputCount = config.SENSORS + 1;
    const outputCount = 4;
    this.state.sortedModels = this.io.loadAllModelLayers(
      config.MAX_NETWORK_LAYERS,
      undefined,
      (layers) => ({
        levelSizes: networkLevelSizes(inputCount, outputCount, layers),
      }),
    );
    this.#mixedExperts = hydrateExperts(
      this.state.sortedModels,
      inputCount,
      outputCount,
      config.MIXED_EXPERTS_PER_LAYER,
    );
    this.state.sortedMixed = this.io.loadAllModelLayers(
      MIXED_LEVELS,
      MIXED_KIND,
      () => ({
        levelSizes: [
          inputCount,
          config.MIXED_HIDDEN_NODES,
          this.#mixedExperts.length,
        ],
        kind: MIXED_KIND,
        requireKind: true,
        expertIds: expertSlotIds(this.#mixedExperts),
      }),
    );
  }

  /**
   * Spawns the cars driven by a mixed brain: a shallow selector that reads the
   * same sensors and answers with one of the trained brains, which then drives
   * with those very inputs. Experts stay frozen, only the routing is trained.
   */
  #setupMixed(cars: Car[]) {
    if (!config.MIXED_ENABLED) return;

    // the same library the mixed saves were validated against on load
    const experts = this.#mixedExperts;

    if (experts.length < config.MIXED_MIN_EXPERTS) return;

    const savedModel = this.state.sortedMixed[MIXED_LEVELS]?.[0];
    const mutationTarget =
      config.MIXED_MAX_MUTATION_LVL / mutationDivider(savedModel);

    const carsNb = Math.max(config.MIXED_CARS, config.MIXED_MIN_CARS);

    // a teacher-driven run needs a single student car, nothing more
    const distilling = this.isDistilling('mixed');
    const slots = distilling ? 1 : carsNb + 1;

    spawnStudents(
      cars,
      slots,
      savedModel,
      carsNb,
      mutationTarget,
      () =>
        new Car(
          this.road.getLane(1),
          100,
          ControlType.AI,
          3,
          studentLabel('0 👶', distilling),
          MIXED_COLOR,
          MIXED_LEVELS,
          (inputCount, outputCount) =>
            new MixedNetwork(inputCount, outputCount, experts, {
              hiddenNodes: config.MIXED_HIDDEN_NODES,
              resetChance: config.MIXED_RESET_CHANCE,
            }),
        ),
      (i) => studentLabel(`${i}`, distilling),
      (car, err) =>
        console.error(
          `Unable to mutate existing mixed brain #${car.brain?.id}, starting over.`,
          (err as { message?: unknown } | null)?.message,
        ),
    );
  }

  #setupAIs(): Car[] {
    const cars: Car[] = [];

    const scores = this.state.sortedModels
      .map(([firstModel]) => Math.round(firstModel?.score) || 0)
      .sort((a, b) => b - a)
      .filter(Boolean);

    const [bestScore = 1, worstScore = 0] = [
      scores[0],
      scores[scores.length - 1],
    ];

    for (let l = 1; l <= config.MAX_NETWORK_LAYERS; l++) {
      const configuredCars = config.CARS_PER_LAYERS[l];
      if (!configuredCars) continue;

      const savedModel = this.state.sortedModels[l]?.[0] ?? undefined;

      const carsNbForThisLayer = Math.max(
        configuredCars,
        config.MIN_CARS_PER_LAYER,
      );

      const mutationTarget = layerMutationTarget(
        savedModel?.score || 0,
        bestScore,
        worstScore,
        savedModel,
      );

      // a teacher-driven run needs a single student car, nothing more
      const distilling = this.isDistilling(l);
      const slots = distilling ? 1 : carsNbForThisLayer + 1;

      spawnStudents(
        cars,
        slots,
        savedModel,
        carsNbForThisLayer,
        mutationTarget,
        () =>
          new Car(
            this.road.getLane(1),
            100,
            ControlType.AI,
            3,
            studentLabel(`${l} - 0 👶`, distilling),
            layerColor(l, config.MAX_NETWORK_LAYERS),
            l,
          ),
        (i) => studentLabel([l, i].join('-'), distilling),
      );
    }

    this.#setupMixed(cars);

    return cars;
  }

  /**
   * The experiment cars: the AI students, plus the camera car. The camera
   * car drives the weakest save of the best layer (the layer whose best
   * model scores highest). If that save no longer fits the current sensors,
   * the camera car is skipped and the run continues without it.
   */
  #setupExperimentCars() {
    this.state.cars = this.#setupAIs();
    const [bestModel] = [...this.state.sortedModels].sort(
      (a, b) => (b[0] ? b[0].score : 0) - (a[0] ? a[0].score : 0),
    );
    const deathCarModel = bestModel?.[bestModel.length - 1];
    if (deathCarModel) {
      const bestLayerNb = deathCarModel.levels.length;
      this.state.player = new Car(
        this.road.getLane(1),
        100,
        ControlType.KEYS,
        3,
        '🎥 Camera',
        layerColor(bestLayerNb, config.MAX_NETWORK_LAYERS),
        bestLayerNb,
      );
      this.state.player.brain.mutationFactor = 0;
      this.state.player.brain.mutationIndex = 0;
      try {
        this.state.player.brain.mutate(deathCarModel);
        this.state.cars.push(this.state.player);
      } catch {
        // an old save with a different sensor count would otherwise kill the
        // run: the death car is skipped and the run continues without it
        this.state.player = undefined;
      }
    }
  }

  /** Field a fresh experiment: reload the model libraries, spawn the traffic,
   *  the AI students and the camera car, and start the run. The entry point
   *  resets the shared state and the world objects (death rays) around it. */
  initialize(): void {
    this.#championCaches.clear();
    this.loadModelLibraries();

    // Obstacles
    this.state.traffic = config.trafficConfig.map(
      ([lane, y, speed, name], index) =>
        new Car(
          this.road.getLane(lane),
          y,
          ControlType.DUMMY,
          speed,
          name || `${index}`,
        ),
    );

    // Experiments
    this.#setupExperimentCars();
    this.state.living = this.state.cars.length;
    this.state.playing = true;
  }
}
