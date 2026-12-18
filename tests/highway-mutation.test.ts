import { expect, test } from 'bun:test';
import type { SavedModel } from '../src/ai/utils';
import { config } from '../src/games/highway/classes/Config';
import { layerMutationTarget } from '../src/games/highway/utilities';

/** a saved brain with the fields the mutation divider reads */
function saved(version: number): SavedModel {
  return {
    version,
    levels: [{ weights: [[0]] }],
    score: 0,
    mutationFactor: 0,
    mutationIndex: 0,
    kind: 'neural',
  };
}

test('a tied score field mutates at the minimal rung, never NaN', () => {
  // the regression: a lone saved layer made best === worst, the old ratio
  // divided by zero, and every student got a NaN mutation factor that
  // poisoned the whole layer's weights
  const target = layerMutationTarget(500, 500, 500, undefined);
  expect(Number.isFinite(target)).toBe(true);
  expect(target).toBe(config.MIN_MUTATION_LVL);
});

test('the worst group mutates at the maximal rung, the best at the minimal', () => {
  expect(layerMutationTarget(0, 100, 0, undefined)).toBe(
    config.MAX_MUTATION_LVL,
  );
  expect(layerMutationTarget(100, 100, 0, undefined)).toBe(
    config.MIN_MUTATION_LVL,
  );
});

test('a middle score lands between the two rungs', () => {
  const target = layerMutationTarget(50, 100, 0, undefined);
  expect(target).toBeGreaterThan(config.MIN_MUTATION_LVL);
  expect(target).toBeLessThan(config.MAX_MUTATION_LVL);
});

test('an old saved brain shrinks the target, a young one keeps it', () => {
  const young = layerMutationTarget(50, 100, 0, saved(10));
  expect(layerMutationTarget(50, 100, 0, saved(20))).toBe(young / 2);
  // version 10 or below mutates full-strength
  expect(layerMutationTarget(50, 100, 0, saved(5))).toBe(young);
});
