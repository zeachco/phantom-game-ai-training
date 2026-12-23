/**
 * Pins the shared scoreboard count line, populationLine: the alive/total
 * text and its survival-ratio color, used by all four games so the bold
 * line cannot drift between them.
 */
import { describe, expect, test } from 'bun:test';
import { populationLine } from '../src/utilities/scoreBoard';

describe('populationLine', () => {
  test('formats the alive/total text with its unit', () => {
    expect(populationLine(12, 40, 'cars').text).toBe('12/40 cars');
    expect(populationLine(0, 0, 'balls').text).toBe('0/0 balls');
  });

  test('colors by the survival ratio, capped at full survival', () => {
    // getColorScale rounds the hue to whole degrees: ratio 0.5 -> hue 180
    expect(populationLine(20, 40, 'cars').color).toBe(
      'hsla(180, 100%, 50%, 1)',
    );
    // a ratio above 1 (more living than total, a transient state) is capped
    // at the full-survival hue
    expect(populationLine(5, 4, 'cars').color).toBe(
      'hsla(360, 100%, 50%, 1)',
    );
  });

  test('renders the zero-ratio color when the population is empty', () => {
    // no division by zero: an empty board shows the all-dead color
    expect(populationLine(0, 0, 'climbers').color).toBe(
      'hsla(0, 100%, 50%, 1)',
    );
  });
});