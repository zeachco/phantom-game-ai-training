import type { NeuralNetwork } from '../../ai/Network';
import { brainKey } from '../groupScores';
import { bestOnSeed } from '../scoreRecords';

/** The brain fields the followed-brain stats block reads. */
type BrainStats = Pick<
  NeuralNetwork,
  'id' | 'mutationIndex' | 'mutationFactor' | 'score'
>;

/** The group fields the followed stats block reads: the group key and the
 *  seed-score store. Every seed-scoring game's group carries both. */
type ScoredGroup = {
  key: string;
  scores: { history: Record<string, number> };
};

/** The mutation readout every game shows: the original model before the
 *  first mutation, then the mutation factor as a percentage. */
export function mutationLabel(brain: BrainStats): string {
  return brain.mutationIndex === 0
    ? 'Original model'
    : `Mut ${(brain.mutationFactor * 100).toFixed(4)}%`;
}

/** The shared followed-brain stats block: net id, mutation, score, and the
 *  seed's best record when the game passes one (null renders an em dash;
 *  omit the argument for games that show no best line). */
export function brainStatsLines(
  brain: BrainStats,
  best?: number | null,
): string[] {
  const lines = [
    `Net ${brain.id}`,
    mutationLabel(brain),
    `Score ${Math.round(brain.score)}`,
  ];
  if (best !== undefined) {
    lines.push(`Best ${best === null ? '—' : String(Math.round(best))}`);
  }
  return lines;
}

/** The followed-brain stats block of the seed-scoring games (circuit, cave,
 *  climb): the group's record on this seed — the former record on this exact
 *  seed, from earlier visits to the track — found by the brain's group key,
 *  on top of the shared lines. */
export function followedStatsLines(
  brain: BrainStats,
  brainLayers: number,
  groups: ScoredGroup[],
  seed: number,
): string[] {
  const group = groups.find(
    (candidate) => candidate.key === brainKey(brain, brainLayers),
  );
  return brainStatsLines(brain, bestOnSeed(group?.scores ?? null, seed));
}
