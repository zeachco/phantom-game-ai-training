import { expect, test } from 'bun:test';
import { envNumber } from '../src/config.ts';

test('envNumber parses finite numbers', () => {
  expect(envNumber('42', 3000)).toBe(42);
  expect(envNumber('3000', 3000)).toBe(3000);
  expect(envNumber('0.05', 0.05)).toBe(0.05);
  expect(envNumber('-3', 0)).toBe(-3);
});

test('envNumber falls back on missing, blank, or malformed values', () => {
  // A NaN port or tolerance would silently break the server or disable the
  // replay check, so bad input must take the fallback instead.
  expect(envNumber(undefined, 3000)).toBe(3000);
  expect(envNumber('', 3000)).toBe(3000);
  expect(envNumber('   ', 3000)).toBe(3000);
  expect(envNumber('abc', 3000)).toBe(3000);
  expect(envNumber('NaN', 0.05)).toBe(0.05);
  expect(envNumber('Infinity', 0.05)).toBe(0.05);
});
