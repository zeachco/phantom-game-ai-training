import { describe, expect, test } from 'bun:test';
import {
  createActionHistory,
  GAMEPAD_CANVAS_SIZE,
} from '../src/utilities/driveIndicators';

/** the button's fill area in pixels: the history holds one sample per pixel */
const CAPACITY = GAMEPAD_CANVAS_SIZE - 30;

describe('createActionHistory', () => {
  test('a held frame reads as 1, a released one as 0', () => {
    const history = createActionHistory();
    history.push(true);
    history.push(false);
    expect(history.samples).toEqual([1, 0]);
  });
  test('the oldest samples scroll off past the button fill area', () => {
    const history = createActionHistory();
    for (let i = 0; i < CAPACITY + 20; i++) history.push(true);
    expect(history.samples.length).toBe(CAPACITY);
    // the newest sample is last, the dropped ones are the oldest
    expect(history.samples.at(-1)).toBe(1);
  });
  test('clear drops the whole history', () => {
    const history = createActionHistory();
    history.push(true);
    history.push(false);
    history.clear();
    expect(history.samples).toEqual([]);
  });
});
