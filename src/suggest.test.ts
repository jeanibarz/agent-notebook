import { describe, test, expect } from 'vitest';
import { closestMatch, closestShelf } from './suggest.js';

describe('closestMatch / closestShelf case-insensitive matching (issue #658)', () => {
  test('matches case-only mismatches with 3 or more uppercase letters and preserves original casing', () => {
    expect(closestShelf('my-api-docs', ['My-API-Docs'])).toBe('My-API-Docs');
    expect(closestShelf('my-api-docz', ['My-API-Docs'])).toBe('My-API-Docs');
    expect(closestMatch('NB_max_lines', ['nb_max_lines'])).toBe('nb_max_lines');
  });

  test('matches case-insensitive prefixes and returns the original-case candidate', () => {
    expect(closestShelf('my-a', ['My-API-Docs'])).toBe('My-API-Docs');
    expect(closestShelf('api', ['My-API-Docs'])).toBeUndefined();
  });

  test('does not suggest an exact-case match back to itself', () => {
    expect(closestShelf('My-API-Docs', ['My-API-Docs'])).toBeUndefined();
    expect(closestShelf('patcher', ['patcher', 'reviewer'])).toBeUndefined();
    expect(closestShelf('completely-different', ['My-API-Docs'])).toBeUndefined();
  });
});
