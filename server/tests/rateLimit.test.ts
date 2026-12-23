// Unit tests for the write rate limiter (src/rateLimit.ts): the window
// counts, the reset, per-key independence, and the retry-after value.
import { beforeEach, expect, test } from 'bun:test';
import {
  rateLimit,
  resetRateLimitsForTests,
  WRITE_LIMIT,
} from '../src/rateLimit.ts';

beforeEach(() => resetRateLimitsForTests());

const T0 = 1_700_000_000_000;

test('a key is allowed up to the limit, then blocked', () => {
  for (let i = 0; i < WRITE_LIMIT.maxRequests; i++)
    expect(rateLimit('a', T0 + i)).toBe(0);
  expect(rateLimit('a', T0 + WRITE_LIMIT.windowMs - 1)).toBeGreaterThan(0);
});

test('the blocked answer carries the seconds until the window resets', () => {
  for (let i = 0; i < WRITE_LIMIT.maxRequests; i++) rateLimit('a', T0);
  // 10s into the window: 50s left, rounded up to whole seconds
  expect(rateLimit('a', T0 + 10_000)).toBe(50);
});

test('the window resets and the key is allowed again', () => {
  for (let i = 0; i < WRITE_LIMIT.maxRequests; i++) rateLimit('a', T0);
  expect(rateLimit('a', T0 + WRITE_LIMIT.windowMs - 1)).toBeGreaterThan(0);
  expect(rateLimit('a', T0 + WRITE_LIMIT.windowMs)).toBe(0);
});

test('keys are independent: one blocked key does not touch another', () => {
  for (let i = 0; i < WRITE_LIMIT.maxRequests; i++) rateLimit('a', T0);
  expect(rateLimit('a', T0)).toBeGreaterThan(0);
  expect(rateLimit('b', T0)).toBe(0);
});

test('a fresh window after the reset counts from the limit again', () => {
  const reset = T0 + WRITE_LIMIT.windowMs;
  for (let i = 0; i < WRITE_LIMIT.maxRequests; i++) rateLimit('a', reset);
  expect(rateLimit('a', reset)).toBeGreaterThan(0);
});
