import { describe, expect, it } from 'vitest';
import type { KeyPress } from './keys.js';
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
  status: null,
  ...overrides,
});

const shellLines = (...texts: string[]) => texts.map((text) => ({ kind: 'text', text }));

const FORM: NewGameForm = { workstation: 'skylab', username: 'neo', rootPassword: 'hunter2' };

/** Something done to the page, in the order it was done. */
type Action = { readonly kind: 'fill'; readonly content: string } | KeyPress;

/** What the page shows next after an action, given what it showed when the action
 *  came; nothing, to go on showing what it was. */
type Reaction = (
  action: Action,
  showing: TerminalReading,
) => readonly TerminalReading[] | undefined;

/** A page that answers each read with the next scripted reading, holding the last;
 *  `typed`, `forms` and `actions` record what was sent to it. A reaction swaps in the
 *  readings that follow an action, so a test says what the screen does after a key. */
const scriptedTerminal = (...initial: TerminalReading[]) => {
  const typed: string[] = [];
  const forms: NewGameForm[] = [];
  const actions: Action[] = [];
  let readings: readonly TerminalReading[] = initial;
  let next = 0;
  let reaction: Reaction = () => undefined;
  const showing = (): TerminalReading => {
    const current = readings[Math.min(next, readings.length - 1)];
    if (current === undefined) throw new Error('a scripted terminal needs a reading');
    return current;
  };
  const act = (action: Action) => {
    actions.push(action);
    const following = reaction(action, showing());
    if (following !== undefined) {
      readings = following;
      next = 0;
    }
  };
  const terminal: Terminal = {
    read: () => {
      const current = showing();
      next += 1;
      return Promise.resolve(current);
    },
    press: (presses) => {
      presses.forEach(act);
      return Promise.resolve();
    },
    fillEditor: (content) => {
      act({ kind: 'fill', content });
      return Promise.resolve();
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
  const reactTo = (react: Reaction) => {
    reaction = react;
  };
  return { terminal, typed, forms, actions, reactTo };
};

const press = (key: string): Action => ({ kind: 'press', key });
const CTRL_O = 'Control+o';
const CTRL_X = 'Control+x';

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

describe('keys', () => {
  it('refuses a chord it does not know, pressing nothing', async () => {
    const { terminal, actions } = scriptedTerminal(reading());
    const player = createPlayer({ terminal, clock: fakeClock().clock });

    const outcome = await player.keys(['3', 'Ctrl-Z']);

    expect(actions).toEqual([]);
    expect(outcome).toEqual({ ok: false, refusal: expect.stringContaining('"Ctrl-Z"') });
  });

  it('presses the keys in order and replies once the screen has held still for 300 ms', async () => {
    const page = reading({ state: 'browser', lines: null, prompt: null, text: 'findit.io' });
    const followed = reading({ ...page, text: 'findit.io/jobs' });
    const { terminal, actions, reactTo } = scriptedTerminal(page);
    reactTo((action) => (action.kind === 'press' ? [page, followed] : undefined));
    const { clock, elapsed } = fakeClock();
    const player = createPlayer({ terminal, clock });

    const outcome = await player.keys(['3', 'Enter']);

    expect(actions).toEqual([{ kind: 'type', text: '3' }, press('Enter')]);
    expect(outcome).toEqual({
      ok: true,
      reply: { state: 'browser', prompt: null, lines: [], text: 'findit.io/jobs' },
    });
    // The page changed at 100 ms and held still from there: 300 ms later, not sooner.
    expect(elapsed()).toBe(400);
  });

  it('waits out a busy screen that holds still, until it is no longer busy', async () => {
    const running = reading({ state: 'busy', prompt: null, lines: shellLines('$ ping 10.0.0.1') });
    const stopped = reading({ lines: shellLines('$ ping 10.0.0.1', '^C') });
    const { terminal, reactTo } = scriptedTerminal(running);
    reactTo((action) =>
      action.kind === 'press' && action.key === 'Control+c'
        ? [running, running, running, running, running, stopped]
        : undefined,
    );
    const player = createPlayer({ terminal, clock: fakeClock().clock });

    const outcome = await player.keys(['Ctrl-C']);

    expect(outcome).toMatchObject({
      ok: true,
      reply: { state: 'ready', lines: ['$ ping 10.0.0.1', '^C'] },
    });
  });

  it('gives up at exactly 10 seconds on a screen that never settles, replying as it stands', async () => {
    const running = reading({ state: 'busy', prompt: null });
    const { terminal } = scriptedTerminal(running);
    const { clock, elapsed } = fakeClock();
    const player = createPlayer({ terminal, clock });

    const outcome = await player.keys(['Enter']);

    expect(outcome).toMatchObject({ ok: true, reply: { state: 'busy' } });
    expect(elapsed()).toBe(10_000);
  });
});

describe('editor_save', () => {
  const editing = (overrides: Partial<TerminalReading> = {}) =>
    reading({
      state: 'editor',
      prompt: null,
      lines: null,
      text: 'GNU nano · /tmp/x\n\n^O Write Out   ^X Exit',
      ...overrides,
    });

  it.each(['ready', 'busy', 'browser', 'question', 'start'])(
    'refuses while the terminal is %s, touching nothing',
    async (state) => {
      const { terminal, actions } = scriptedTerminal(reading({ state }));
      const player = createPlayer({ terminal, clock: fakeClock().clock });

      const outcome = await player.editorSave('hello');

      expect(actions).toEqual([]);
      expect(outcome).toEqual({
        ok: false,
        refusal: `editor_save works in the editor; the terminal is ${state}.`,
      });
    },
  );

  it('refuses on a page that is not showing the game', async () => {
    const { terminal } = scriptedTerminal(reading({ state: null }));
    const player = createPlayer({ terminal, clock: fakeClock().clock });

    expect(await player.editorSave('hello')).toEqual({
      ok: false,
      refusal: 'editor_save works in the editor; the terminal is not showing the game.',
    });
  });

  it('replaces the buffer, writes it out, leaves once written, and replies with what it wrote first', async () => {
    const shell = reading({ lines: shellLines('$ nano /tmp/x') });
    const { terminal, actions, reactTo } = scriptedTerminal(editing());
    const leftFrom: (string | null)[] = [];
    reactTo((action, showing) => {
      if (action.kind === 'press' && action.key === CTRL_O) {
        return [editing({ state: 'busy' }), editing({ status: '[ Wrote 1 lines ]' })];
      }
      if (action.kind === 'press' && action.key === CTRL_X) {
        leftFrom.push(showing.state);
        return [shell];
      }
      return undefined;
    });
    const player = createPlayer({ terminal, clock: fakeClock().clock });

    const outcome = await player.editorSave('hello');

    expect(actions).toEqual([{ kind: 'fill', content: 'hello' }, press(CTRL_O), press(CTRL_X)]);
    // Left only once the write-out had been answered, never while it was out.
    expect(leftFrom).toEqual(['editor']);
    expect(outcome).toEqual({
      ok: true,
      reply: {
        state: 'ready',
        prompt: 'neo@skylab:/home/neo$',
        lines: ['[ Wrote 1 lines ]', '$ nano /tmp/x'],
        text: null,
      },
    });
  });

  it('replies as soon as the shell is back, though the editor took a read to close', async () => {
    const shell = reading({ lines: shellLines('$ nano /tmp/x') });
    const { terminal, reactTo } = scriptedTerminal(editing());
    reactTo((action) => {
      if (action.kind === 'press' && action.key === CTRL_O) {
        return [editing({ status: '[ Wrote 1 lines ]' })];
      }
      if (action.kind === 'press' && action.key === CTRL_X) return [editing(), shell];
      return undefined;
    });
    const { clock, elapsed } = fakeClock();
    const player = createPlayer({ terminal, clock });

    const outcome = await player.editorSave('hello');

    expect(outcome).toMatchObject({
      ok: true,
      reply: { state: 'ready', lines: ['[ Wrote 1 lines ]', '$ nano /tmp/x'] },
    });
    expect(elapsed()).toBe(100);
  });

  it('waits for the shell to send the mail the editor handed it, the write-out reported before the send', async () => {
    const { terminal, reactTo } = scriptedTerminal(editing());
    reactTo((action) => {
      if (action.kind === 'press' && action.key === CTRL_O) {
        return [editing({ status: '[ Wrote 2 lines ]' })];
      }
      if (action.kind === 'press' && action.key === CTRL_X) {
        return [
          reading({ state: 'busy', prompt: null, lines: shellLines('$ mail send neo hi') }),
          reading({ lines: shellLines('$ mail send neo hi', 'Sent to neo@emailit.io.') }),
        ];
      }
      return undefined;
    });
    const player = createPlayer({ terminal, clock: fakeClock().clock });

    expect(await player.editorSave('hi\nthere')).toMatchObject({
      ok: true,
      // Written out, then sent: an agent reading top-down meets them in the order they
      // happened.
      reply: {
        state: 'ready',
        lines: ['[ Wrote 2 lines ]', '$ mail send neo hi', 'Sent to neo@emailit.io.'],
      },
    });
  });

  it('adds nothing above the shell when the editor left no report on the write-out', async () => {
    const shell = reading({ lines: shellLines('$ nano /tmp/x') });
    const { terminal, reactTo } = scriptedTerminal(editing());
    reactTo((action) => {
      if (action.kind === 'press' && action.key === CTRL_O) return [editing()];
      if (action.kind === 'press' && action.key === CTRL_X) return [shell];
      return undefined;
    });
    const player = createPlayer({ terminal, clock: fakeClock().clock });

    expect(await player.editorSave('hello')).toMatchObject({
      ok: true,
      reply: { state: 'ready', lines: ['$ nano /tmp/x'], text: null },
    });
  });

  it('stays in the editor when the write-out asks a question, replying with it', async () => {
    const asking = editing({
      prompt: 'File was modified since you opened it, continue saving? (y/n)',
    });
    const { terminal, actions, reactTo } = scriptedTerminal(editing());
    reactTo((action) =>
      action.kind === 'press' && action.key === CTRL_O
        ? [editing({ state: 'busy' }), asking]
        : undefined,
    );
    const player = createPlayer({ terminal, clock: fakeClock().clock });

    const outcome = await player.editorSave('hello');

    expect(actions).toEqual([{ kind: 'fill', content: 'hello' }, press(CTRL_O)]);
    expect(outcome).toEqual({
      ok: true,
      reply: {
        state: 'editor',
        prompt: 'File was modified since you opened it, continue saving? (y/n)',
        lines: [],
        text: asking.text,
      },
    });
  });

  it('gives up at exactly 60 seconds on a write-out never answered, staying in the editor', async () => {
    const { terminal, actions, reactTo } = scriptedTerminal(editing());
    reactTo((action) =>
      action.kind === 'press' && action.key === CTRL_O ? [editing({ state: 'busy' })] : undefined,
    );
    const { clock, elapsed } = fakeClock();
    const player = createPlayer({ terminal, clock });

    const outcome = await player.editorSave('hello');

    expect(actions).not.toContainEqual(press(CTRL_X));
    expect(outcome).toMatchObject({ ok: true, reply: { state: 'busy' } });
    expect(elapsed()).toBe(60_000);
  });

  it('gives up at exactly 60 seconds on a shell that never comes back after leaving', async () => {
    const { terminal, reactTo } = scriptedTerminal(editing());
    reactTo((action) => {
      if (action.kind === 'press' && action.key === CTRL_O)
        return [editing({ status: '[ Wrote 1 lines ]' })];
      if (action.kind === 'press' && action.key === CTRL_X)
        return [reading({ state: 'busy', prompt: null })];
      return undefined;
    });
    const { clock, elapsed } = fakeClock();
    const player = createPlayer({ terminal, clock });

    const outcome = await player.editorSave('hello');

    expect(outcome).toMatchObject({
      ok: true,
      reply: { state: 'busy', lines: ['[ Wrote 1 lines ]'], text: null },
    });
    expect(elapsed()).toBe(60_000);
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
