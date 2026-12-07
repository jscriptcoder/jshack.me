import { describe, expect, it } from 'vitest';
import { rankOf } from './standing.js';

/**
 * A contractor's standing is the jobs they completed less the jobs they dropped, and its rank
 * decides the hardest grade of job their board offers.
 */

describe("a contractor's rank", () => {
  it.each([
    [0, 0],
    [2, 0],
  ])(
    'is unknown at %i completed and %i dropped, offered single-box jobs only',
    (completed, dropped) => {
      expect(rankOf({ completed, dropped })).toEqual({ name: 'unknown', maxGrade: 1 });
    },
  );

  it.each([
    [3, 0],
    [7, 0],
  ])('is known at %i completed and %i dropped, offered two-hop jobs too', (completed, dropped) => {
    expect(rankOf({ completed, dropped })).toEqual({ name: 'known', maxGrade: 2 });
  });

  it.each([
    [8, 0],
    [40, 0],
  ])('is trusted at %i completed and %i dropped, offered every grade', (completed, dropped) => {
    expect(rankOf({ completed, dropped })).toEqual({ name: 'trusted', maxGrade: 3 });
  });

  it('loses a completion for every job dropped', () => {
    expect(rankOf({ completed: 3, dropped: 1 }).name).toBe('unknown');
    expect(rankOf({ completed: 8, dropped: 1 }).name).toBe('known');
    expect(rankOf({ completed: 10, dropped: 2 }).name).toBe('trusted');
  });

  it('is unknown when the drops outnumber the completions', () => {
    expect(rankOf({ completed: 1, dropped: 6 }).name).toBe('unknown');
  });
});
