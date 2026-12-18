import { expect, test } from 'bun:test';
import { brainStatsLines, mutationLabel } from '../src/utilities/ai/brainStats';

/** the minimal brain shape the stats block reads */
const brain = {
  id: '3-1-2',
  mutationIndex: 2,
  mutationFactor: 0.125,
  score: 42.6,
};

test('mutationLabel shows the original model before the first mutation', () => {
  expect(mutationLabel({ ...brain, mutationIndex: 0 })).toBe('Original model');
});

test('mutationLabel shows the mutation factor as a percentage', () => {
  expect(mutationLabel(brain)).toBe('Mut 12.5000%');
});

test('brainStatsLines builds the shared block with a best record', () => {
  expect(brainStatsLines(brain, 17.4)).toEqual([
    'Net 3-1-2',
    'Mut 12.5000%',
    'Score 43',
    'Best 17',
  ]);
});

test('brainStatsLines renders a missing best as an em dash', () => {
  expect(brainStatsLines(brain, null).at(-1)).toBe('Best —');
});

test('brainStatsLines omits the best line when no best is passed', () => {
  expect(brainStatsLines(brain)).toHaveLength(3);
});
