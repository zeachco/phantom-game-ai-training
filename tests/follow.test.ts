import { expect, test } from 'bun:test';
import { MixedNetwork } from '../src/ai/Mixed';
import { NeuralNetwork } from '../src/ai/Network';
import {
  type FollowEntity,
  FollowTarget,
  inFollowCategory,
  runningGroupKeys,
} from '../src/utilities/follow';

/** a minimal follow entity: a scored brain, its layer, and its race state */
function entity(
  layers: number,
  options: { damaged?: boolean; score?: number; mixed?: boolean } = {},
): FollowEntity {
  const brain = options.mixed
    ? new MixedNetwork(4, 2, [new NeuralNetwork(4, 2, 1)], {
        hiddenNodes: 3,
        resetChance: 0,
      })
    : new NeuralNetwork(4, 2, layers);
  brain.score = options.score ?? 0;
  return { brain, brainLayers: layers, damaged: options.damaged ?? false };
}

test('inFollowCategory: follow 0 takes every alive entity, mixed or not', () => {
  expect(inFollowCategory(0, entity(1))).toBe(true);
  expect(inFollowCategory(0, entity(2, { mixed: true }))).toBe(true);
  expect(inFollowCategory(0, entity(1, { damaged: true }))).toBe(false);
});

test('inFollowCategory: a layer follow takes that layer, never the mixed brain', () => {
  expect(inFollowCategory(3, entity(3))).toBe(true);
  expect(inFollowCategory(3, entity(4))).toBe(false);
  expect(inFollowCategory(3, entity(3, { mixed: true }))).toBe(false);
});

test('inFollowCategory: the mixed follow takes only the mixed brain', () => {
  expect(inFollowCategory('mixed', entity(2, { mixed: true }))).toBe(true);
  expect(inFollowCategory('mixed', entity(2))).toBe(false);
});

test('FollowTarget: the first pick takes the leader and holds it', () => {
  const follow = new FollowTarget<FollowEntity>();
  const leader = entity(1, { score: 10 });
  expect(follow.pick(leader, () => true, 0)).toBe(leader);
  expect(follow.current).toBe(leader);
});

test('FollowTarget: a close leader does not steal the target before minMs', () => {
  const follow = new FollowTarget<FollowEntity>();
  const current = entity(1, { score: 10 });
  const challenger = entity(1, { score: 12 });
  follow.pick(current, () => true, 0);
  // 2 points of gap, 1s in: the challenger stays out
  expect(follow.pick(challenger, () => true, 1_000)).toBe(current);
  // past the 5s hold, the challenger takes over even at the same gap
  expect(follow.pick(challenger, () => true, 6_000)).toBe(challenger);
  expect(follow.current).toBe(challenger);
});

test('FollowTarget: a leader far ahead takes over at once', () => {
  const follow = new FollowTarget<FollowEntity>();
  const current = entity(1, { score: 10 });
  const leader = entity(1, { score: 100 });
  follow.pick(current, () => true, 0);
  expect(follow.pick(leader, () => true, 1)).toBe(leader);
});

test('FollowTarget: an invalid current target loses to the leader at once', () => {
  const follow = new FollowTarget<FollowEntity>();
  const current = entity(1, { score: 10 });
  const leader = entity(1, { score: 11 });
  follow.pick(current, () => true, 0);
  // keep() false: the current target left the pool or the category
  expect(follow.pick(leader, () => false, 1)).toBe(leader);
});

test('FollowTarget: reset forgets the target, the next pick starts fresh', () => {
  const follow = new FollowTarget<FollowEntity>();
  const first = entity(1, { score: 10 });
  const second = entity(1, { score: 11 });
  follow.pick(first, () => true, 0);
  follow.reset();
  expect(follow.current).toBeUndefined();
  expect(follow.pick(second, () => true, 1)).toBe(second);
});

test('FollowTarget: no leader clears the target', () => {
  const follow = new FollowTarget<FollowEntity>();
  const current = entity(1, { score: 10 });
  follow.pick(current, () => true, 0);
  expect(follow.pick(undefined, () => true, 1)).toBeUndefined();
  expect(follow.current).toBeUndefined();
});

test('runningGroupKeys: one key per racing entity, mixed named apart', () => {
  const racing = [
    entity(1),
    entity(2),
    entity(1, { damaged: true }),
    entity(2, { mixed: true }),
  ];
  expect(runningGroupKeys(racing, (e) => !e.damaged)).toEqual(
    new Set(['1', '2', 'mixed']),
  );
});

test('runningGroupKeys: the game rule filters the pool', () => {
  const players = [
    { ...entity(1), useAI: true },
    { ...entity(1), useAI: false },
    { ...entity(2), useAI: true, damaged: true },
  ];
  expect(runningGroupKeys(players, (p) => !p.damaged && p.useAI)).toEqual(
    new Set(['1']),
  );
});
