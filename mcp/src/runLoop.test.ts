import { describe, expect, it } from 'vitest';
import type { TerminalReading } from './readTerminal.js';
import { capLines, cursorOf, lineDone, linesSince } from './runLoop.js';

const reading = (overrides: Partial<TerminalReading> = {}): TerminalReading => ({
  contract: '1',
  state: 'ready',
  screen: 1,
  prompt: 'neo@skylab:/home/neo$',
  lines: [],
  text: null,
  status: null,
  ...overrides,
});

const shellLines = (...texts: string[]) => texts.map((text) => ({ kind: 'text', text }));

describe('when a typed line is done', () => {
  const before = { screen: 1, count: 2 };

  it('is not done before the line has been taken, though the shell reads ready', () => {
    expect(lineDone(before, reading({ lines: shellLines('a', 'b') }))).toBe(false);
  });

  it('is done once the line has echoed and the shell is waiting again', () => {
    expect(lineDone(before, reading({ lines: shellLines('a', 'b', '$ pwd') }))).toBe(true);
  });

  it('is done when it waits on a question', () => {
    const asked = reading({ state: 'question', lines: shellLines('a', 'b', '$ su') });

    expect(lineDone(before, asked)).toBe(true);
  });

  it('is not done while the command runs, whatever it has printed', () => {
    const running = reading({ state: 'busy', lines: shellLines('a', 'b', '$ hydra', 'try 1') });

    expect(lineDone(before, running)).toBe(false);
  });

  it('is done when the line emptied the screen, with nothing on it', () => {
    expect(lineDone(before, reading({ screen: 2, lines: [] }))).toBe(true);
  });

  it.each(['editor', 'browser', 'card', 'start', 'halted'])(
    'is done when %s takes the screen, which hides the shell',
    (state) => {
      expect(lineDone(before, reading({ state, lines: null }))).toBe(true);
    },
  );

  it.each([null, 'booting'])('is not done while the page reads %s', (state) => {
    expect(lineDone(before, reading({ state, lines: null }))).toBe(false);
  });
});

describe('the lines a reader has not seen', () => {
  it('are the ones after the cursor', () => {
    const cursor = cursorOf(reading({ lines: shellLines('a') }));

    const seen = linesSince(cursor, reading({ lines: shellLines('a', 'b', 'c') }));

    expect(seen.lines).toEqual(['b', 'c']);
    expect(seen.cursor).toEqual({ screen: 1, count: 3 });
  });

  it('are every line on screen once it has been emptied, even when it holds more than before', () => {
    const cursor = cursorOf(reading({ lines: shellLines('a') }));

    const seen = linesSince(cursor, reading({ screen: 2, lines: shellLines('x', 'y') }));

    expect(seen.lines).toEqual(['x', 'y']);
    expect(seen.cursor).toEqual({ screen: 2, count: 2 });
  });

  it('are none while the shell is hidden, and the cursor waits for it to come back', () => {
    const cursor = cursorOf(reading({ lines: shellLines('a') }));

    const seen = linesSince(cursor, reading({ state: 'editor', lines: null }));

    expect(seen).toEqual({ lines: [], cursor });
  });

  it('are every line on screen for a reader that has seen none', () => {
    const seen = linesSince(null, reading({ lines: shellLines('a', 'b') }));

    expect(seen.lines).toEqual(['a', 'b']);
  });

  it('have no cursor while a reader that has seen none faces a hidden shell', () => {
    expect(cursorOf(reading({ lines: null }))).toBeNull();
    expect(linesSince(null, reading({ lines: null }))).toEqual({ lines: [], cursor: null });
  });
});

describe('the cap on one reply', () => {
  const numbered = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}`);

  it('passes 400 lines through whole', () => {
    expect(capLines(numbered(400))).toEqual(numbered(400));
  });

  it('keeps the newest 400 of more, and says how many were cut', () => {
    const capped = capLines(numbered(401));

    expect(capped).toHaveLength(401);
    expect(capped[0]).toBe('[1 earlier line cut]');
    expect(capped[1]).toBe('line 2');
    expect(capped.at(-1)).toBe('line 401');
  });

  it('counts the cut lines in the plural', () => {
    expect(capLines(numbered(1000))[0]).toBe('[600 earlier lines cut]');
  });
});
