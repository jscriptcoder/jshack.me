/**
 * What a typed line's reply holds, decided from readings of the page. Pure, so the
 * polling around it is the only part that needs a browser.
 */

import type { TerminalReading } from './readTerminal.js';

/** Where a reader has read up to: the screen it read and how many of its lines. */
export type Cursor = { readonly screen: number; readonly count: number };

/** The most lines one reply carries. A `cat` of a big file would otherwise fill an
 *  agent's context; the newest lines are kept, and `head`/`grep` reach the rest. */
const MAX_LINES = 400;

/** States in which the screen is held by something other than the shell. A line that
 *  ends in one of them is done though nothing echoed where a reader can see it. */
const OFF_SHELL: ReadonlySet<string> = new Set(['editor', 'browser', 'card', 'start', 'halted']);

export const cursorOf = (reading: TerminalReading): Cursor | null =>
  reading.lines === null ? null : { screen: reading.screen, count: reading.lines.length };

/** Whether a line typed at `before` is finished with: the shell is waiting again and
 *  the line has visibly been taken (its echo, or the screen it emptied), or something
 *  else has taken the screen. Before the echo the shell still reads ready, which is
 *  the wait this guards. */
export const lineDone = (before: Cursor, reading: TerminalReading): boolean => {
  if (reading.state !== null && OFF_SHELL.has(reading.state)) return true;
  if (reading.state !== 'ready' && reading.state !== 'question') return false;
  if (reading.lines === null) return false;
  return reading.screen !== before.screen || reading.lines.length > before.count;
};

export const linesSince = (
  cursor: Cursor | null,
  reading: TerminalReading,
): { readonly lines: readonly string[]; readonly cursor: Cursor | null } => {
  if (reading.lines === null) return { lines: [], cursor };
  const sameScreen = cursor !== null && cursor.screen === reading.screen;
  return {
    lines: reading.lines.slice(sameScreen ? cursor.count : 0).map((line) => line.text),
    cursor: cursorOf(reading),
  };
};

export const capLines = (lines: readonly string[]): readonly string[] => {
  const cut = lines.length - MAX_LINES;
  if (cut <= 0) return lines;
  return [`[${cut} earlier ${cut === 1 ? 'line' : 'lines'} cut]`, ...lines.slice(cut)];
};
