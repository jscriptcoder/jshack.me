/**
 * The three things an agent does to the game's page: start a player, type a line,
 * look at the screen.
 */

import type { TerminalReading } from './readTerminal.js';
import { capLines, cursorOf, type Cursor, lineDone, linesSince } from './runLoop.js';

export type NewGameForm = {
  readonly workstation: string;
  readonly username: string;
  readonly rootPassword: string;
};

/** The page, as the player needs it. The browser is the one implementation; tests
 *  script one. */
export type Terminal = {
  readonly read: () => Promise<TerminalReading>;
  readonly typeLine: (line: string) => Promise<void>;
  readonly startNewGame: (form: NewGameForm) => Promise<void>;
};

export type Clock = {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
};

export type Reply = {
  readonly state: string | null;
  readonly prompt: string | null;
  readonly lines: readonly string[];
  readonly text: string | null;
};

export type Outcome =
  | { readonly ok: true; readonly reply: Reply }
  | { readonly ok: false; readonly refusal: string };

/** How long `run` waits on a command before replying busy; `screen` picks it up. */
const RUN_LIMIT_MS = 60_000;
/** How long a new game may take to boot before `new_game` replies as things stand. */
const NEW_GAME_LIMIT_MS = 60_000;
/** How long the form is given to move on once submitted. Still on it after this, it
 *  has refused what was filled in, and says why on screen. */
const FORM_SETTLE_MS = 1_500;
const POLL_MS = 100;

const describeState = (state: string | null): string => state ?? 'not showing the game';

export const createPlayer = ({
  terminal,
  clock,
}: {
  readonly terminal: Terminal;
  readonly clock: Clock;
}) => {
  // How far the agent has been given the shell's lines. Kept across calls, so lines
  // that land between them (a mail arriving, a command left running) are not lost.
  let cursor: Cursor | null = null;

  const replyTo = (reading: TerminalReading, text: string | null = reading.text): Reply => {
    const seen = linesSince(cursor, reading);
    cursor = seen.cursor;
    return { state: reading.state, prompt: reading.prompt, lines: capLines(seen.lines), text };
  };

  const run = async (line: string): Promise<Outcome> => {
    const first = await terminal.read();
    const before = cursorOf(first);
    if ((first.state !== 'ready' && first.state !== 'question') || before === null) {
      return {
        ok: false,
        refusal: `run takes a line when the terminal is ready or asks a question; it is ${describeState(first.state)}.`,
      };
    }
    await terminal.typeLine(line);
    const startedAt = clock.now();
    for (;;) {
      const reading = await terminal.read();
      if (lineDone(before, reading) || clock.now() - startedAt >= RUN_LIMIT_MS) {
        return { ok: true, reply: replyTo(reading) };
      }
      await clock.sleep(POLL_MS);
    }
  };

  const screen = async (): Promise<Outcome> => ({
    ok: true,
    reply: replyTo(await terminal.read()),
  });

  const newGame = async (form: NewGameForm): Promise<Outcome> => {
    const first = await terminal.read();
    if (first.state !== 'start') {
      return {
        ok: false,
        refusal: `new_game works on the start screen; the terminal is ${describeState(first.state)}.`,
      };
    }
    await terminal.startNewGame(form);
    cursor = null;
    const startedAt = clock.now();
    let bootText: string | null = null;
    for (;;) {
      const reading = await terminal.read();
      const waited = clock.now() - startedAt;
      if (reading.state === 'booting') bootText = reading.text;
      if (reading.state === 'ready' || reading.state === 'halted') {
        return { ok: true, reply: replyTo(reading, reading.text ?? bootText) };
      }
      if ((reading.state === 'start' && waited >= FORM_SETTLE_MS) || waited >= NEW_GAME_LIMIT_MS) {
        return { ok: true, reply: replyTo(reading) };
      }
      await clock.sleep(POLL_MS);
    }
  };

  return { run, screen, newGame };
};

/** A reply as an agent reads it: what was printed, then what holds the screen if the
 *  shell does not, then one closing line naming the state and the prompt it waits at. */
export const renderOutcome = (
  outcome: Outcome,
): { readonly isError: boolean; readonly text: string } => {
  if (!outcome.ok) return { isError: true, text: outcome.refusal };
  const { state, prompt, lines, text } = outcome.reply;
  const status = `[${state ?? 'no game'}]${prompt === null ? '' : ` ${prompt}`}`;
  return { isError: false, text: [...lines, ...(text === null ? [] : [text]), status].join('\n') };
};
