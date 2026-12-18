import { MIXED_KIND, type MixedNetwork } from '../../ai/Mixed';
import type { ModelsByLayerCount, SavedModel } from '../../ai/utils';
import {
  layerColor,
  MIXED_COLOR,
  mixedNetworkColor,
  savedMixedNetworkColor,
} from '../../utilities/ai/colors';
import { lerp } from '../../utilities/math';
import {
  buildScoreBoardRows,
  type ScoreBoardRow,
} from '../../utilities/scoreBoard';
import type { Car } from './classes/Car';
import { config } from './classes/Config';

export const defaultState = {
  cars: [] as Car[],
  sortedCars: [] as Car[],
  /** number of undamaged cars, cars only die, so it only goes down */
  living: 0,
  traffic: [] as Car[],
  /** the human driven car, only exists when a compatible death car model loads */
  player: undefined as Car | undefined,
  sortedModels: [] as ModelsByLayerCount[],
  sortedMixed: [] as ModelsByLayerCount[],
  playing: false,
};

const isMixed = (model: ModelsByLayerCount[number]) =>
  model.kind === MIXED_KIND;

/** previous best save a model is competing against, kinds have their own saves */
function previousSave(
  state: typeof defaultState,
  model: ModelsByLayerCount[number],
) {
  const saves = isMixed(model) ? state.sortedMixed : state.sortedModels;
  const models = saves[model.levels.length];
  return models?.[0] || undefined;
}

export const mixedColor = (brain: MixedNetwork) =>
  mixedNetworkColor(brain, config.MAX_NETWORK_LAYERS, MIXED_COLOR);

/**
 * The mutation target shrinks for old saved brains: a brain at version 10 or
 * below mutates full-strength, an older one less, so a good brain is not
 * wrecked by its own students.
 */
export function mutationDivider(savedModel: SavedModel | undefined): number {
  const version = savedModel?.version;
  return (version !== undefined && version > 10 ? version : 10) / 10;
}

/**
 * The mutation target one layer's students get: the rung the layer's score
 * earns on the best-worst ladder, scaled down for an old saved brain
 * (mutationDivider). The best group mutates the least (its brain is proven),
 * the worst the most (it has nothing to lose).
 *
 * A tied field carries no relative information — every group is both best
 * and worst — so the ratio falls back to 1, the best rung: a lone saved
 * layer must not poison its own students with a NaN or infinite factor.
 */
export function layerMutationTarget(
  layerScore: number,
  bestScore: number,
  worstScore: number,
  savedModel: SavedModel | undefined,
): number {
  const advantage = bestScore - worstScore;
  const ratio = advantage > 0 ? (layerScore - worstScore) / advantage : 1;
  return (
    lerp(config.MIN_MUTATION_LVL, config.MAX_MUTATION_LVL, 1 - ratio) /
    mutationDivider(savedModel)
  );
}

const modelColor = (model: ModelsByLayerCount[number]) =>
  isMixed(model)
    ? savedMixedNetworkColor(model, config.MAX_NETWORK_LAYERS, MIXED_COLOR)
    : layerColor(model.levels.length, config.MAX_NETWORK_LAYERS);

/** A saved model's ghost row: its name (mixed drops the layer count), the
 *  rounded score, and a +diff when the save beat the previous one. */
function ghostRow(model: ModelsByLayerCount[number]): ScoreBoardRow {
  const diff = model.diff ?? 0;
  const symb = diff > 0 ? `+${diff.toFixed(2)}` : '';
  const emoji = isMixed(model) ? '🧭' : '👻';
  const name = isMixed(model)
    ? `${model.version}-${model.mutationIndex}`
    : `${model.levels.length}-${model.version}-${model.mutationIndex}`;
  return {
    emoji,
    text: `${name} ${Math.round(model.score)} ${symb}`,
    color: modelColor(model),
  };
}

/** A live car's row: its label and rounded score, plus a diff and an emoji
 *  against the previous save — a green lead (a trophy when crashed), a
 *  purple lag (a skull when crashed). Crashed rows get a light color. */
function liveRow(state: typeof defaultState, car: Car): ScoreBoardRow {
  const previous = previousSave(state, car.brain);
  const diff = car.brain.score - (previous?.score || 0);
  let emoji = '';
  let add = '';
  if (diff > 0) {
    emoji = car.damaged ? '🏆' : '💚';
    add = ` +${diff.toFixed(2)}`;
  } else {
    emoji = car.damaged ? '💀' : '💜';
  }
  return {
    emoji,
    text: `${car.label} ${Math.round(car.brain.score)}${add}`,
    color: car.damaged ? '#def' : car.color,
  };
}

/**
 * The rows of the scoreboard, best first: saved ghosts plus the live cars.
 * The ordering and ghost handling live in the shared scoreBoard component;
 * the highway's saved-model ghosts are records, not duplicates of live
 * scores, so the ghost de-duplication stays off.
 */
export function scoreEntries(state: typeof defaultState): ScoreBoardRow[] {
  const liveCars = Array.from(
    new Set([
      ...state.sortedCars.slice(0, config.SCORES_NB),
      ...state.cars.filter((car) => car.distill.distillRun),
    ]),
  );
  return buildScoreBoardRows({
    ghosts: [
      ...state.sortedModels.map((m) => m[0]).filter(Boolean),
      ...state.sortedMixed.map((m) => m[0]).filter(Boolean),
    ],
    ghostScore: (model) => model.score,
    ghostRow,
    lives: liveCars,
    liveScore: (car) => car.brain.score,
    liveRow: (car) => liveRow(state, car),
    dedupeGhosts: false,
  });
}
