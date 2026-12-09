import { describe, expect, it } from 'vitest';
import type { TerminalReading } from './readTerminal.js';
import {
  createPlayer,
  renderOutcome,
  type Clock,
  type NewGameForm,
  type Terminal,
} from './player.js';

const reading = (overrides: Partial<TerminalReading> = {}): TerminalReading => ({
  contract: '1',
  state: 'ready',
  screen: 1,
  prompt: 'neo@skylab:/home/neo$',
  lines: [],
  text: null,
  ...overrides,
});

const shellLines = (...texts: string[]) => texts.map((text) => ({ kind: 'text', text }));

const FORM: NewGameForm = { workstation: 'skylab', username: 'neo', rootPassword: 'hunter2' };

/** A page that answers each read with the next scripted reading, holding the last;
 *  `typed` and `forms` record what was sent to it. */
const scriptedTerminal = (...readings: TerminalReading[]) => {
  const typed: string[] = [];
  const forms: NewGameForm[] = [];
  let next = 0;
  const terminal: Terminal = {
    read: () => {
      const current = readings[Math.min(next, readings.length - 1)];
      next += 1;
      if (current === undefined) throw new Error('a scripted terminal needs a reading');
      return Promise.resolve(current);
    },
    typeLine: (line) => {
      typed.push(line);
      return Promise.resolve();
    },
    startNewGame: (form) => {
      forms.push(form);
      return Promise.resolve();
    },
  };
  return { terminal, typed, forms };
};

/** Time that passes only when the player waits. It starts well past zero, so a wait
 *  measured against the wrong origin cannot pass for the right one. */
const START = 1_700_000_000_000;
const fakeClock = () => {
  let now = START;
  const clock: Clock = {
    now: () => now,
    sleep: (ms) => {
      now += ms;
      return Promise.resolve();
    },
  };
  return { clock, elapsed: () => now - START };
};

describe('run', () => {
  it('types the line and replies once the shell is waiting again, with what it printed', async () => {
    const { terminal, typed } = scriptedTerminal(
      reading({ lines: shellLines('a') }),
      reading({ state: 'busy', lines: shellLines('a', '$ pwd') }),
      reading({ lines: shellLines('a', '$ pwd', '/home/neo') }),
    );
    const player = createPlayer({ terminal, clock: fakeClock().clock });

    const outcome = await player.run('pwd');

    expect(typed).toEqual(['pwd']);
    expect(outcome).toEqual({
      ok: true,
      reply: {
        state: 'ready',
        prompt: 'neo@skylab:/home/neo$',
        lines: ['a', '$ pwd', '/home/neo'],
        text: null,
      },
    });
  });

  it('answers a question the same way', async () => {
    const { terminal, typed } = scriptedTerminal(
      reading({ state: 'question', prompt: 'Password:', lines: shellLines('$ su') }),
      reading({ prompt: 'root@skylab:/root#', lines: shellLines('$ su', 'Password:') }),
    );
    const player = createPlayer({ terminal, clock: fakeClock().clock });

    const outcome = await player.run('hunter2');

    expect(typed).toEqual(['hunter2']);
    expect(outcome).toMatchObject({
      ok: true,
      reply: { state: 'ready', lines: ['$ su', 'Password:'] },
    });
  });

  it('replies only with lines the agent has not been given yet', async () => {
    const { terminal } = scriptedTerminal(
      reading({ lines: shellLines('old') }),
      reading({ lines: shellLines('old') }),
      reading({ lines: shellLines('old', '$ pwd', '/home/neo') }),
    );
    const player = createPlayer({ terminal, clock: fakeClock().clock });
    await player.screen();

    const outcome = await player.run('pwd');

    expect(outcome).toMatchObject({ reply: { lines: ['$ pwd', '/home/neo'] } });
  });

  it('gives up waiting at exactly 60 seconds, replying busy with what has printed so far', async () => {
    const { terminal } = scriptedTerminal(
      reading({ lines: [] }),
      reading({ state: 'busy', prompt: null, lines: shellLines('$ hydra', 'trying...') }),
    );
    const { clock, elapsed } = fakeClock();
    const player = createPlayer({ terminal, clock });

    const outcome = await player.run('hydra');

    expect(elapsed()).toBe(60_000);
    expect(outcome).toMatchObject({
      ok: true,
      reply: { state: 'busy', lines: ['$ hydra', 'trying...'] },
    });
  });

  it('replies with the screen when a full-screen program opens', async () => {
    const { terminal } = scriptedTerminal(
      reading({ lines: shellLines('a') }),
      reading({ state: 'editor', prompt: null, lines: null, text: 'GNU nano · /tmp/x' }),
    );
    const player = createPlayer({ terminal, clock: fakeClock().clock });

    const outcome = await player.run('nano /tmp/x');

    expect(outcome).toEqual({
      ok: true,
      reply: { state: 'editor', prompt: null, lines: [], text: 'GNU nano · /tmp/x' },
    });
  });

  it('refuses while a command runs, though the shell and its lines are on screen', async () => {
    const { terminal, typed } = scriptedTerminal(
      reading({ state: 'busy', prompt: null, lines: shellLines('$ hydra') }),
    );
    const player = createPlayer({ terminal, clock: fakeClock().clock });

    const outcome = await player.run('pwd');

    expect(typed).toEqual([]);
    expect(outcome).toEqual({
      ok: false,
      refusal: 'run takes a line when the terminal is ready or asks a question; it is busy.',
    });
  });

  it.each(['busy', 'editor', 'browser', 'card', 'start', 'booting', 'halted'])(
    'refuses while the terminal is %s, typing nothing',
    async (state) => {
      const { terminal, typed } = scriptedTerminal(reading({ state, lines: null }));
      const player = createPlayer({ terminal, clock: fakeClock().clock });

      const outcome = await player.run('pwd');

      expect(typed).toEqual([]);
      expect(outcome).toEqual({
        ok: false,
        refusal: `run takes a line when the terminal is ready or asks a question; it is ${state}.`,
      });
    },
  );

  it('caps a long reply', async () => {
    const many = Array.from({ length: 450 }, (_, i) => `line ${i + 1}`);
    const { terminal } = scriptedTerminal(
      reading({ lines: [] }),
      reading({ lines: shellLines(...many) }),
    );
    const player = createPlayer({ terminal, clock: fakeClock().clock });

    const outcome = await player.run('cat big');

    expect(outcome).toMatchObject({
      reply: { lines: expect.arrayContaining(['[50 earlier lines cut]']) },
    });
  });
});

describe('screen', () => {
  it('gives the lines since the last reply, and nothing the second time', async () => {
    const { terminal } = scriptedTerminal(reading({ lines: shellLines('a', 'b') }));
    const player = createPlayer({ terminal, clock: fakeClock().clock });

    expect(await player.screen()).toMatchObject({ reply: { lines: ['a', 'b'] } });
    expect(await player.screen()).toMatchObject({ reply: { lines: [] } });
  });

  it('gives what holds the screen when the shell does not', async () => {
    const { terminal } = scriptedTerminal(
      reading({ state: 'browser', prompt: null, lines: null, text: 'findit.io' }),
    );
    const player = createPlayer({ terminal, clock: fakeClock().clock });

    expect(await player.screen()).toEqual({
      ok: true,
      reply: { state: 'browser', prompt: null, lines: [], text: 'findit.io' },
    });
  });
});

describe('new_game', () => {
  it('fills the form and replies at the prompt, with the boot it played', async () => {
    const { terminal, forms } = scriptedTerminal(
      reading({ state: 'start', prompt: null, lines: null, text: 'NEW GAME' }),
      reading({ state: 'booting', prompt: null, lines: null, text: 'BIOS: Initializing...' }),
      reading({ state: 'booting', prompt: null, lines: null, text: 'skylab login: neo' }),
      reading({ lines: [] }),
    );
    const player = createPlayer({ terminal, clock: fakeClock().clock });

    const outcome = await player.newGame(FORM);

    expect(forms).toEqual([FORM]);
    expect(outcome).toEqual({
      ok: true,
      reply: {
        state: 'ready',
        prompt: 'neo@skylab:/home/neo$',
        lines: [],
        text: 'skylab login: neo',
      },
    });
  });

  it('replies halted with the panic when the box cannot boot', async () => {
    const { terminal } = scriptedTerminal(
      reading({ state: 'start', prompt: null, lines: null, text: 'NEW GAME' }),
      reading({ state: 'halted', prompt: null, lines: null, text: 'Kernel panic' }),
    );
    const { clock, elapsed } = fakeClock();
    const player = createPlayer({ terminal, clock });

    expect(await player.newGame(FORM)).toMatchObject({
      ok: true,
      reply: { state: 'halted', text: 'Kernel panic' },
    });
    // At once: a halted box never boots on, so there is nothing to wait for.
    expect(elapsed()).toBe(0);
  });

  it('replies with the form as it stands when the form will not take what was filled in', async () => {
    const { terminal } = scriptedTerminal(
      reading({ state: 'start', prompt: null, lines: null, text: 'NEW GAME' }),
      reading({ state: 'start', prompt: null, lines: null, text: 'Passwords do not match' }),
    );
    const { clock, elapsed } = fakeClock();
    const player = createPlayer({ terminal, clock });

    const outcome = await player.newGame(FORM);

    expect(elapsed()).toBe(1_500);
    expect(outcome).toMatchObject({
      ok: true,
      reply: { state: 'start', text: 'Passwords do not match' },
    });
  });

  it('gives up at exactly 60 seconds on a boot that never ends, replying as it stands', async () => {
    const { terminal } = scriptedTerminal(
      reading({ state: 'start', prompt: null, lines: null, text: 'NEW GAME' }),
      reading({ state: 'booting', prompt: null, lines: null, text: 'BIOS: Initializing...' }),
    );
    const { clock, elapsed } = fakeClock();
    const player = createPlayer({ terminal, clock });

    const outcome = await player.newGame(FORM);

    expect(elapsed()).toBe(60_000);
    expect(outcome).toMatchObject({ ok: true, reply: { state: 'booting' } });
  });

  it('refuses on a page that is not showing the game', async () => {
    const { terminal } = scriptedTerminal(reading({ contract: null, state: null, lines: null }));
    const player = createPlayer({ terminal, clock: fakeClock().clock });

    expect(await player.newGame(FORM)).toEqual({
      ok: false,
      refusal: 'new_game works on the start screen; the terminal is not showing the game.',
    });
  });

  it('refuses anywhere but the start screen, filling nothing', async () => {
    const { terminal, forms } = scriptedTerminal(reading());
    const player = createPlayer({ terminal, clock: fakeClock().clock });

    expect(await player.newGame(FORM)).toEqual({
      ok: false,
      refusal: 'new_game works on the start screen; the terminal is ready.',
    });
    expect(forms).toEqual([]);
  });
});

describe('a reply as the agent reads it', () => {
  it('is the lines, then the state and the prompt it waits at', () => {
    expect(
      renderOutcome({
        ok: true,
        reply: {
          state: 'ready',
          prompt: 'neo@skylab:/home/neo$',
          lines: ['$ pwd', '/home/neo'],
          text: null,
        },
      }),
    ).toEqual({ isError: false, text: '$ pwd\n/home/neo\n[ready] neo@skylab:/home/neo$' });
  });

  it('carries the screen when something other than the shell holds it, and no prompt', () => {
    expect(
      renderOutcome({
        ok: true,
        reply: {
          state: 'browser',
          prompt: null,
          lines: ['$ lynx findit.io'],
          text: 'findit.io\n[1] search',
        },
      }),
    ).toEqual({ isError: false, text: '$ lynx findit.io\nfindit.io\n[1] search\n[browser]' });
  });

  it('is the state alone when nothing new was printed', () => {
    expect(
      renderOutcome({ ok: true, reply: { state: 'busy', prompt: null, lines: [], text: null } }),
    ).toEqual({ isError: false, text: '[busy]' });
  });

  it('says so when the page is not showing the game', () => {
    expect(
      renderOutcome({ ok: true, reply: { state: null, prompt: null, lines: [], text: null } }),
    ).toEqual({ isError: false, text: '[no game]' });
  });

  it('is an error carrying the refusal', () => {
    expect(renderOutcome({ ok: false, refusal: 'not now' })).toEqual({
      isError: true,
      text: 'not now',
    });
  });
});
