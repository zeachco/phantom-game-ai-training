import { expect, test } from 'bun:test';
import { isGame, isSavedModel, isUuid } from '../src/validate.ts';

test('isGame', () => {
  expect(isGame('highway')).toBe(true);
  expect(isGame('circuit')).toBe(true);
  expect(isGame('cave')).toBe(true);
  expect(isGame('climb')).toBe(true);
  expect(isGame('nope')).toBe(false);
  expect(isGame(undefined)).toBe(false);
});

test('isUuid', () => {
  expect(isUuid('123e4567-e89b-42d3-a456-426614174000')).toBe(true);
  expect(isUuid('123E4567-E89B-42D3-A456-426614174000')).toBe(true);
  expect(isUuid('not-a-uuid')).toBe(false);
  expect(isUuid('')).toBe(false);
  expect(isUuid(1234)).toBe(false);
});

interface TestBrain {
  version: number;
  score: number;
  mutationFactor: number;
  kind: string;
  levels: { weights: number[][] }[];
  // isSavedModel takes unknown on purpose: the tests below assign numeric
  // and invalid slot ids to prove the validator tolerates or rejects them.
  expertIds?: unknown[];
}

function brain(depth = 2, inSize = 4, outSize = 3): TestBrain {
  const levels: TestBrain['levels'] = [];
  let prev = inSize;
  for (let i = 0; i < depth; i++) {
    const next = i === depth - 1 ? outSize : 5;
    levels.push({
      weights: Array.from({ length: prev }, () =>
        Array.from({ length: next }, () => 0.5),
      ),
    });
    prev = next;
  }
  return { version: 0, score: 10, mutationFactor: 0.1, kind: 'neural', levels };
}

test('isSavedModel accepts neural brains up to the level cap', () => {
  // The games build at most 10 levels (circuit: 9 hidden layers); the
  // server cap of 16 leaves headroom over the real shapes.
  expect(isSavedModel(brain())).toBe(true);
  expect(isSavedModel(brain(9))).toBe(true);
  expect(isSavedModel(brain(16))).toBe(true);
});

test('isSavedModel rejects brains past the caps', () => {
  expect(isSavedModel(brain(17))).toBe(false);
  // The widest real matrix is the mixed brain's 64 experts; the cap of 128
  // leaves headroom and rejects hand-crafted giant matrices.
  expect(isSavedModel(brain(1, 128, 3))).toBe(true);
  expect(isSavedModel(brain(1, 129, 3))).toBe(false);
  expect(isSavedModel(brain(1, 4, 128))).toBe(true);
  expect(isSavedModel(brain(1, 4, 129))).toBe(false);
});

test('isSavedModel accepts a mixed brain with string slot ids', () => {
  const model = brain();
  model.kind = 'mixed';
  model.expertIds = ['1.1', '2.1', '3.1'];
  expect(isSavedModel(model)).toBe(true);
});

test('isSavedModel still tolerates numeric expertIds', () => {
  const model = brain();
  model.kind = 'mixed';
  model.expertIds = [0, 1, 2];
  expect(isSavedModel(model)).toBe(true);
});

test('isSavedModel caps expertIds count and id length', () => {
  // Slot ids look like "9.3"; the caps keep a hand-crafted body from
  // stuffing megabytes of strings into expertIds.
  const atCap = brain();
  atCap.kind = 'mixed';
  atCap.expertIds = Array.from({ length: 64 }, (_, i) => `${i}.1`);
  expect(isSavedModel(atCap)).toBe(true);

  const tooMany = brain();
  tooMany.kind = 'mixed';
  tooMany.expertIds = Array.from({ length: 65 }, (_, i) => `${i}.1`);
  expect(isSavedModel(tooMany)).toBe(false);

  const tooLong = brain();
  tooLong.kind = 'mixed';
  tooLong.expertIds = ['x'.repeat(65)];
  expect(isSavedModel(tooLong)).toBe(false);
});

test('isSavedModel rejects non-finite scalar metadata', () => {
  // version, score, mutationIndex, mutationFactor and diff reach the browser
  // HUD, so a string or other non-number must be rejected at the API door.
  const fields = [
    'version',
    'score',
    'mutationIndex',
    'mutationFactor',
    'diff',
  ] as const;
  for (const field of fields) {
    for (const bad of ['10', null, {}, true, NaN, Infinity]) {
      const model = { ...brain(), [field]: bad } as unknown;
      expect(isSavedModel(model)).toBe(false);
    }
  }
  // Finite numbers in any of the fields are still accepted.
  const numeric = {
    ...brain(),
    mutationIndex: 0.5,
    diff: -1.25,
  } as unknown;
  expect(isSavedModel(numeric)).toBe(true);
});

test('isSavedModel rejects broken shapes', () => {
  expect(isSavedModel(null)).toBe(false);
  expect(isSavedModel('nope')).toBe(false);
  expect(isSavedModel({})).toBe(false);
  expect(isSavedModel({ levels: [] })).toBe(false);

  const ragged = brain();
  ragged.levels[0].weights[0].length = 1;
  expect(isSavedModel(ragged)).toBe(false);

  const unchained = brain();
  unchained.levels[1].weights.length = 2;
  expect(isSavedModel(unchained)).toBe(false);

  const nan = brain();
  nan.levels[0].weights[0][0] = NaN;
  expect(isSavedModel(nan)).toBe(false);

  const mixedNoExperts = brain();
  mixedNoExperts.kind = 'mixed';
  expect(isSavedModel(mixedNoExperts)).toBe(false);

  for (const bad of [[''], [null], [{}], ['1.1', '']]) {
    const mixed = brain();
    mixed.kind = 'mixed';
    mixed.expertIds = bad;
    expect(isSavedModel(mixed)).toBe(false);
  }

  const weirdKind = brain();
  weirdKind.kind = 'weird';
  expect(isSavedModel(weirdKind)).toBe(false);
});
