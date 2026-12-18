import { MixedNetwork } from '../ai/Mixed';
import type { NeuralNetwork } from '../ai/Network';
import { brainKey } from './groupScores';

/** The entity shape the follow selection reads: a scored brain, the layer
 *  group it belongs to, and whether it is still racing. Every game's car,
 *  ball and player carries these three. */
export interface FollowEntity {
  brain: NeuralNetwork;
  brainLayers: number;
  damaged: boolean;
}

/**
 * True while the entity belongs to the followed category: the mixed brain
 * when following 'mixed', the layer's own brains when following a layer
 * number, every alive entity when following the overall best (0). A game
 * that needs one more condition (circuit skips finished cars) composes it
 * with its own.
 */
export function inFollowCategory(
  follow: number | 'mixed',
  entity: FollowEntity,
): boolean {
  if (entity.damaged) return false;
  if (follow === 'mixed') return entity.brain instanceof MixedNetwork;
  if (follow > 0)
    return (
      entity.brainLayers === follow && !(entity.brain instanceof MixedNetwork)
    );
  return true;
}

/** How far ahead a new leader must be, and how long the current target must
 *  be held, before the camera switches: a close duel stops flickering. */
const FOLLOW_SWITCH_SCORE_GAP = 5;
const FOLLOW_SWITCH_MIN_MS = 5_000;

/**
 * The camera's follow target with hysteresis. The leader takes over only
 * once it is clearly ahead (more than `scoreGap` points) or the current
 * target has been followed for `minMs`, so a close duel stops flickering
 * between two racers.
 */
export class FollowTarget<T extends FollowEntity> {
  #current: T | undefined;
  #since = 0;

  constructor(
    private readonly scoreGap: number = FOLLOW_SWITCH_SCORE_GAP,
    private readonly minMs: number = FOLLOW_SWITCH_MIN_MS,
  ) {}

  /** The entity the camera currently tracks, before the next pick. */
  get current(): T | undefined {
    return this.#current;
  }

  /**
   * The entity to follow now. `keep` says the current target is still a
   * valid choice (still in the pool, still in the followed category); while
   * it holds and the leader has not earned the switch yet, the current
   * target stays. Otherwise the leader takes over and the timer restarts.
   */
  pick(
    leader: T | undefined,
    keep: (current: T) => boolean,
    now: number,
  ): T | undefined {
    const current = this.#current;
    if (
      current &&
      leader &&
      current !== leader &&
      keep(current) &&
      leader.brain.score - current.brain.score <= this.scoreGap &&
      now - this.#since < this.minMs
    ) {
      return current;
    }
    if (leader !== current) {
      this.#current = leader;
      this.#since = now;
    }
    return leader;
  }

  /** Forget the current target: the follow category changed or the race
   *  restarted, so the next pick resolves from scratch. */
  reset(): void {
    this.#current = undefined;
  }
}

/**
 * The group keys with at least one entity still racing: the follow buttons
 * stay filled while their category lives. `isRacing` is the game's own rule
 * on its entity type (alive, or alive and AI-driven); a brain may be
 * missing on a not-yet-driven entity, and brainKey copes with that.
 */
export function runningGroupKeys<
  T extends { brain?: NeuralNetwork; brainLayers: number },
>(entities: Iterable<T>, isRacing: (entity: T) => boolean): Set<string> {
  const running = new Set<string>();
  for (const entity of entities) {
    if (isRacing(entity))
      running.add(brainKey(entity.brain, entity.brainLayers));
  }
  return running;
}
