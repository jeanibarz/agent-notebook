import { describe, test, expect } from 'vitest';
import { closestMatch, closestShelf, shelfSuggestions, synonymCommand } from './suggest.js';
import { closestCommand } from './cli-args.js';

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

describe('command synonyms (PR 2 #4 / 7G)', () => {
  test('maps common guessed verbs before edit distance (never misleading)', () => {
    for (const v of ['read', 'cat', 'open', 'view']) {
      expect(closestCommand(v), v).toBe('show');
    }
    for (const v of ['grep', 'find', 'query']) {
      expect(closestCommand(v), v).toBe('search');
    }
    for (const v of ['remove', 'del', 'delete']) {
      expect(closestCommand(v), v).toBe('rm');
    }
    expect(closestCommand('mv')).toBe('move');
    expect(closestCommand('upvote')).toBe('vote');
    expect(closestCommand('downvote')).toBe('vote');
    expect(closestCommand('create')).toBe('add');
    expect(closestCommand('new')).toBe('add');
  });

  test('synonymCommand guards prototype keys and closestMatch stays pure', () => {
    expect(synonymCommand('toString')).toBeUndefined();
    expect(synonymCommand('constructor')).toBeUndefined();
    expect(synonymCommand('REMOVE')).toBe('rm');
    expect(closestMatch('cat', ['show', 'path'])).toBe('path');
  });
});

describe('shelfSuggestions (PR 2 #4 / 7D)', () => {
  test('detects glued <shelf><6-hex>', () => {
    expect(shelfSuggestions('build3f9a2c', ['build', 'build-ci'])).toEqual({
      kind: 'glued',
      prefix: 'build',
      hex: '3f9a2c',
    });
  });

  test('suggests up to 3 <base>@* shelves when bare <base> is missing', () => {
    const shelves = ['api@alpha', 'api@beta', 'api@gamma', 'api@delta'];
    expect(shelfSuggestions('api', shelves)).toEqual({
      kind: 'projects',
      suggestions: ['api@alpha', 'api@beta', 'api@gamma'],
    });
  });

  test('falls back from <base>@<project> to bare <base>, while preferring close edit match', () => {
    expect(shelfSuggestions('build@other-repo', ['build'])).toEqual({
      kind: 'base',
      suggestions: ['build'],
    });
    expect(shelfSuggestions('build@fob', ['build', 'build@foo'])).toEqual({
      kind: 'match',
      suggestions: ['build@foo'],
    });
  });
});
