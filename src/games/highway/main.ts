import { MixedNetwork } from '../../ai/Mixed';
import {
  bindUnloadFlush,
  loadBaseModelsThen,
  makeSubmitChecker,
} from '../../ai/serverSync';
import { initGameStorage } from '../../ai/utils';
import { Visualizer } from '../../ai/v2/Visualizer';
import { createAdaptiveDrawBudget } from '../../utilities/adaptiveDraw';
import { mutationLabel } from '../../utilities/ai/brainStats';
import { groupColor } from '../../utilities/ai/colors';
import { createCockpit } from '../../utilities/cockpit';
import {
  createCanvas,
  createFrameMeter,
  createLegend,
  createUpdateLimiter,
  ctx2d,
  gameStage,
  resizeCanvas,
} from '../../utilities/dom';
import { drawGamepadControls } from '../../utilities/driveIndicators';
import { inFollowCategory, runningGroupKeys } from '../../utilities/follow';
import { gameNow } from '../../utilities/gameClock';
import type { GroupActionsOptions } from '../../utilities/groupActions';
import { makeResetBrainSaves } from '../../utilities/resetBrainSaves';
import { createScoreBoard, populationLine } from '../../utilities/scoreBoard';
import { bestSavedModelScore } from '../../utilities/scoreRecords';
import { createSidePanel } from '../../utilities/sidePanel';
import { GameLoop } from '../../utilities/three/GameLoop';
import type { Car } from './classes/Car';
import { config, isDemo } from './classes/Config';
import { DeathRay } from './classes/DeathRay';
import { HighwayRace } from './classes/HighwayRace';
import { Road } from './classes/Road';
import { defaultState, mixedColor, scoreEntries } from './utilities';

const neuralVisualizer = new Visualizer(config);

const checkHighwayModel = makeSubmitChecker('highway');
const io = initGameStorage('highway', checkHighwayModel);

export default async (state: typeof defaultState) => {
  // the stage overlays the canvas; the narrow road strip centers inside it,
  // and everything else tracks the canvas edges instead of the viewport
  const stage = gameStage();
  const carCanvas = createCanvas();
  carCanvas.style.display = 'block';
  carCanvas.style.marginInline = 'auto';
  stage.appendChild(carCanvas);
  const carCtx = ctx2d(carCanvas);

  carCanvas.width = 200;

  /** 0 follows the best score overall, 1-9 the best car of that brain layer */
  let follow: number | 'mixed' = 0;
  /** world y mapped to the follow line, it lerps so target switches animate */
  let camY = 0;
  let camSet = false;

  const lanes = Math.round(carCanvas.width / 75);
  const road = new Road(carCanvas.width / 2, carCanvas.width * 0.9, lanes);
  // the race owns the model libraries, the distillation state and the cars;
  // a new teacher needs one student, so it restarts through initialize()
  const race = new HighwayRace(state, io, road, {
    onRestart: () => initialize(),
  });

  const resetBrainSaves = makeResetBrainSaves({
    io,
    game: 'highway',
    mixedLabel: 'the mixed brain',
    layerLabel: (layer) => `brain ${layer}`,
    onReset: (value) => {
      console.info(
        `Reset saved weights of ${value === 0 ? 'all brains' : value}`,
      );
      initialize();
    },
  });

  // group actions + trainer readouts, shown while a brain group is followed
  const groupActions: GroupActionsOptions = {
    game: 'highway',
    io,
    label: (v) => (v === 'mixed' ? 'the mixed brain' : `brain ${v}`),
    groupColor: (v) => groupColor(v, config.MAX_NETWORK_LAYERS),
    seedBest: (key) => bestSavedModelScore(key),
    globalBest: (key) => bestSavedModelScore(key),
    resetLocal: resetBrainSaves,
    reinitialize: () => initialize(),
    groups: [1, 2, 3, 4, 5, 6, 7, 8, 9, 'mixed'],
    trainFrom: (value) => race.trainFrom(value),
    setTrainFrom: (value, target) => {
      // Starting a guide run needs one student car; freeing it keeps that car
      // alive and disqualified until it dies under its own model.
      race.setTrainFrom(value, target);
    },
    teacherScore: (v) => race.teacherScore(v),
  };

  const legend = createLegend([
    'Score board',
    '👶 first generation',
    '🎓 car is being trained by another brain group (one student, score disqualified)',
    '💀 car has crashed',
    '🏆 car has crashed with a higher score',
    '💜 car is racing',
    '💚 car is besting the best score',
    '👻 ghost car from a previous generation',
  ]);

  const frameMeter = createFrameMeter();
  const drawBudget = createAdaptiveDrawBudget(5);

  // the trainer aside: follow buttons, group actions and the brain preview
  const panel = createSidePanel({
    groupActions,
    content: legend,
    initialOpen: !isDemo,
    onFollow: (value) => {
      follow = value;
    },
  });
  // the demo profile hides the whole panel instead of starting it collapsed
  if (!isDemo) document.body.appendChild(panel.el);

  const scoreBoard = createScoreBoard();
  stage.appendChild(scoreBoard.el);

  // the frame counter anchors to the stage, not the panel; demo hides it too
  if (!isDemo) stage.appendChild(frameMeter.el);

  // The cockpit mimics the followed car, display only; the stats block
  // carries its network / mutation / score readout.
  const cockpit = createCockpit({ statsTitle: 'followed car brain stats' });
  const speedEl = document.createElement('div');
  speedEl.className = 'laps';
  speedEl.title = 'followed car speed';
  cockpit.readout.append(speedEl, cockpit.stats);
  stage.appendChild(cockpit.el);

  const loop = new GameLoop();
  const shouldUpdateDom = createUpdateLimiter(20);
  let ray: DeathRay;
  let carRay: DeathRay;
  let deathRays: DeathRay[];
  const noTraffic: Car[] = [];

  // Base models: server only, written to localStorage. onlyMissing so a
  // visitor's own training is never overwritten; imported brains are picked
  // up by the re-initialize.
  loadBaseModelsThen(
    'highway',
    io,
    () => initialize(),
    () => {
      // Existing saves do not trigger onSaved at boot. Once the latest server
      // scores are known, submit any local champion that beats its group
      // best.
      for (const [group, models] of Object.entries(io.exportModels()))
        checkHighwayModel(group, models);
    },
    true,
  );
  initialize();
  // The final flush: highway saves on promotion, but its submits are paced
  // in the background; re-check every group on the way out so models still
  // unsent go up on a sendBeacon instead of dying in the fetch chain.
  bindUnloadFlush(() => {
    for (const [group, models] of Object.entries(io.exportModels()))
      checkHighwayModel(group, models);
  });
  // paint the button states before the first frame, they load with their colors
  updateFollowButtons();

  loop.play((_es, _dt, paused) => {
    const now = gameNow();
    // the simulation freezes while paused, but the camera and the render
    // below keep updating on the frozen scene
    if (!paused) updateSimulation(now);

    resizeCanvas(carCanvas, carCtx, carCanvas.width, window.innerHeight);

    const camTarget = followedCar();
    updateCamera(camTarget);
    drawWorld(camTarget);
    updateHud(now, camTarget);

    if (!state.playing) {
      carCtx.font = 'bold 24px Arial';
      carCtx.textBaseline = 'middle';
      carCtx.textAlign = 'center';
      carCtx.fillStyle = 'red';
      carCtx.strokeStyle = '#800';
      carCtx.lineWidth = 1;
      carCtx.fillText(`GAME OVER`, carCanvas.width / 2, carCanvas.height / 2);
      carCtx.strokeText(`GAME OVER`, carCanvas.width / 2, carCanvas.height / 2);
    }

    if (!paused && !state.living) endExperiment();
  });

  /**
   * The world step: death rays, traffic, and every car — damage, the
   * distillation wiring, and the lifetime cap. Only runs while unpaused.
   */
  function updateSimulation(now: number) {
    frameMeter.tick(now);
    ray.update();
    for (let i = 0; i < state.traffic.length; i++) {
      state.traffic[i].update(road.borders, noTraffic, deathRays);
    }
    for (let i = 0; i < state.cars.length; i++) {
      const car = state.cars[i];
      const alive = !car.damaged;
      // distillation: the teacher drives the car, the own brain backpropagates
      race.prepareCar(car);
      car.update(road.borders, state.traffic, deathRays);
      if (alive && gameNow() - car.bornAt > config.CAR_LIFETIME_CAP) {
        car.damaged = true;
      }
      const brain = car.brain;
      if (brain instanceof MixedNetwork) {
        car.color = mixedColor(brain);
      }
      if (car.y > ray.y || car.y > carRay.y) {
        car.damaged = true;
      }
      race.settleCar(car, alive);
    }
  }

  /**
   * The camera: snaps to the followed car on the first frame it appears,
   * then keeps the lerp centered on the target.
   */
  function updateCamera(camTarget: Car | undefined) {
    if (!camTarget) return;
    if (!camSet) {
      camY = camTarget.y;
      camSet = true;
    }
    // lead the target by 2 frames of travel so the 10% lerp stays centered
    camY +=
      (camTarget.y - 2 * camTarget.speed * Math.cos(camTarget.angle) - camY) *
      0.1;
  }

  /**
   * Draws the world: road, death rays, traffic and cars, culled to the
   * camera view and throttled by the adaptive draw budget.
   */
  function drawWorld(camTarget: Car | undefined) {
    carCtx.save();
    carCtx.translate(0, -camY + carCanvas.height * 0.7);

    road.draw(carCtx);
    ray.draw(carCtx);
    if (state.player) {
      carRay.y = state.player.y + state.player.height * 10;
      carRay.draw(carCtx);
    }
    // the camera shows world Y in [camY - 0.7h, camY + 0.3h]; cars fully
    // outside it cost a transform and a blit for nothing
    const cullMargin = 60;
    const carViewMinY = camY - carCanvas.height * 0.7 - cullMargin;
    const carViewMaxY = camY + carCanvas.height * 0.3 + cullMargin;
    for (let i = 0; i < state.traffic.length; i++) {
      const traffic = state.traffic[i];
      if (traffic.aabb.maxY < carViewMinY || traffic.aabb.minY > carViewMaxY)
        continue;
      traffic.draw(carCtx);
    }
    drawBudget.begin(state.cars.length);
    for (let i = 0; i < state.cars.length; i++) {
      const car = state.cars[i];
      const keep =
        car === camTarget ||
        car === state.player ||
        car.brain.mutationIndex === 0;
      if (
        !keep &&
        (car.aabb.maxY < carViewMinY ||
          car.aabb.minY > carViewMaxY ||
          !drawBudget.consume())
      )
        continue;
      carCtx.globalAlpha = i === 0 || !car.useAI ? 1 : 0.3;
      car.draw(carCtx, i === 0);
    }
    drawBudget.end();

    carCtx.restore();
  }

  /**
   * The throttled UI tick: the leaderboard sort it gates, the score board
   * and cockpit readouts, the gamepad trace, and the trainer panel sync.
   */
  function updateHud(now: number, camTarget: Car | undefined) {
    const domUpdateDue = shouldUpdateDom(now);
    if (domUpdateDue) {
      // why: only the throttled HUD reads the order, so the per-frame
      // update never pays for the sort — the rule the other three games
      // follow through RaceBase#refreshLeaderboard
      state.sortedCars = state.cars.sort(
        (a, b) => b.brain.score - a.brain.score,
      );
      updateFollowButtons();
    }

    // HUDs: the scoreboard floats at the stage's left edge, the cockpit mimics
    // the followed car; both only touch the DOM on a HUD tick.
    if (domUpdateDue) {
      scoreBoard.update(
        populationLine(state.living, state.sortedCars.length, 'cars'),
        scoreEntries(state),
      );
      cockpit.show(camTarget ? camTarget.color : null);
    }
    if (camTarget) {
      const c = camTarget.controls;
      drawGamepadControls(cockpit.ctx, {
        x: c.right - c.left,
        y: c.forward - c.reverse,
        color: camTarget.color,
      });
      if (domUpdateDue) updateBrainStats(camTarget);
    }

    panel.syncFollowed(neuralVisualizer, camTarget);
  }
  function initialize() {
    // a re-init replaces the camera car, so drop its old keyboard bindings
    state.player?.controls.dispose();
    Object.assign(state, defaultState);
    camSet = false;

    // Game ender
    ray = new DeathRay();
    carRay = new DeathRay();
    deathRays = [ray, carRay];

    // the race fields the traffic, the AI students and the camera car
    race.initialize();
  }

  /**
   * Car the camera and the visualizer follow: the best alive car of the
   * `follow` category (space any car, 0 a mixed brain, 1-9 that layer).
   * When the leader dies the next best alive car takes over, and a whole
   * dead category falls back to the best alive car overall.
   */
  /** car buttons stay filled with their car color while the category
   *  races, and turn to an outline once its last car is dead */
  function updateFollowButtons() {
    panel.setRunning(
      runningGroupKeys(state.cars, (car) => !car.damaged),
      state.living > 0,
    );
  }

  function followedCar(): Car | undefined {
    // the leaderboard sort runs on HUD ticks only, so the camera target
    // resolves the leader with a single max-score scan
    let leader: Car | undefined;
    let survivor: Car | undefined;
    for (const car of state.cars) {
      if (inFollowCategory(follow, car)) {
        if (!leader || car.brain.score > leader.brain.score) leader = car;
      } else if (!car.damaged) {
        if (!survivor || car.brain.score > survivor.brain.score) survivor = car;
      }
    }
    return leader ?? survivor;
  }

  /** Rebuild the inline stats block of the followed car; the DOM is only
   *  touched when the rendered text changes, so a steady frame is cheap. */
  function updateBrainStats(car: Car) {
    const brain = car.brain;
    const mixed = brain instanceof MixedNetwork;
    const mutation = mutationLabel(brain);
    const lines = [
      `${mixed ? '🧭 Mixed ' : ''}Net ${brain.levels.length}-${brain.version}`,
      `Idx ${brain.mutationIndex}`,
      mutation,
      `Score ${Math.round(brain.score)}`,
    ];
    speedEl.textContent = `Speed ${car.speed.toFixed(2)}`;
    cockpit.setStats(lines);
  }

  function endExperiment() {
    if (!state.playing) return;
    // Teacher-driven cars carry their learned weights and score into the
    // next generation without competing in the normal save pass.
    race.saveFinalModels();
    state.playing = false;
    setTimeout(initialize, 1500);
  }
};
