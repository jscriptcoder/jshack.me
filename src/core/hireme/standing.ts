/**
 * A contractor's standing: the jobs a handle completed less the jobs it dropped, counted from its
 * own contracts on every read, never stored. Its rank decides the hardest grade of job the board
 * offers (`missionGrade`), and is what the board shows.
 *
 * SERVER ONLY by discipline, as the board is: nothing in the bundle needs it.
 *
 * Standing is not floored at zero: it is recounted on every read and only ever shown as a rank,
 * so a standing below zero and a standing of zero cannot be told apart.
 */

export type Rank = {
  readonly name: 'unknown' | 'known' | 'trusted';
  /** The hardest grade of job a board at this rank offers. */
  readonly maxGrade: 1 | 2 | 3;
};

/** The standing a rank starts at, highest first. */
const RANKS: readonly (readonly [number, Rank])[] = [
  [8, { name: 'trusted', maxGrade: 3 }],
  [3, { name: 'known', maxGrade: 2 }],
];

const UNKNOWN: Rank = { name: 'unknown', maxGrade: 1 };

export const rankOf = ({
  completed,
  dropped,
}: {
  readonly completed: number;
  readonly dropped: number;
}): Rank => RANKS.find(([from]) => completed - dropped >= from)?.[1] ?? UNKNOWN;
