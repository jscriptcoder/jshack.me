import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@solidjs/testing-library';
import { App } from './App.js';
import { setOverlayMode, startGame } from '../state.js';
import { CONNECTED_ESSID_KEY } from '../connectionPersistence.js';
import { GAMECONFIG_STORAGE_KEY, serializeGameConfig } from '../../core/gameConfig/gameConfig.js';
import { BOOT_FAILURE } from '../../core/boot/bootMessages.js';
import { readTerminal } from '../../../mcp/src/readTerminal.js';
import { Nano, type NanoProps } from './Nano.js';
import type { PatchResult } from '../../core/commands/types.js';

/**
 * The page's machine-readable contract: what an agent driving the game through a
 * browser reads to know whether the terminal is waiting for it, what it is waiting
 * for, and what has been printed. It is read here exactly as the MCP server reads
 * it, through `readTerminal`, against the real app, so the markup and its one
 * reader cannot drift apart without a test failing.
 */

const fakeStorage = (initial?: Record<string, string>): Storage => {
  const store = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => void store.set(key, value),
    removeItem: (key) => void store.delete(key),
    clear: () => store.clear(),
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
};

const returningPlayer = () =>
  fakeStorage({
    [GAMECONFIG_STORAGE_KEY]: serializeGameConfig({
      machineName: 'skylab',
      username: 'neo',
      rootPassword: 'hunter2',
    }),
  });

/** A returning player, booted through to the prompt. The boot animation is played
 *  on fake time; the shell then runs on real time, which the testing library's
 *  waits need. */
const bootToPrompt = async () => {
  vi.useFakeTimers();
  localStorage.removeItem(CONNECTED_ESSID_KEY);
  render(() => <App storage={returningPlayer()} />);
  await vi.advanceTimersByTimeAsync(10_000);
  vi.useRealTimers();
  await screen.findByRole('textbox', { name: /terminal input/i });
};

const typeLine = (value: string) => {
  const field = screen.getByLabelText(/terminal input/i);
  fireEvent.input(field, { target: { value } });
  fireEvent.keyDown(field, { key: 'Enter' });
};

describe('the terminal contract', () => {
  afterEach(() => {
    setOverlayMode(null);
    vi.useRealTimers();
  });

  it('names its version on the page, so a reader can refuse a page it does not know', async () => {
    await bootToPrompt();

    expect(readTerminal().contract).toBe('1');
  });

  it('reads nothing on a page that is not the game', () => {
    render(() => <p>not the game</p>);

    expect(readTerminal()).toEqual({
      contract: null,
      state: null,
      screen: 0,
      prompt: null,
      lines: null,
      text: null,
      status: null,
    });
  });

  it('reads start on the menu and on the new-game form', () => {
    render(() => <App storage={fakeStorage()} />);
    expect(readTerminal().state).toBe('start');

    fireEvent.click(screen.getByRole('button', { name: /new game/i }));
    expect(readTerminal().state).toBe('start');
  });

  it('reads booting while the boot plays, then ready at the prompt', async () => {
    vi.useFakeTimers();
    localStorage.removeItem(CONNECTED_ESSID_KEY);
    render(() => <App storage={returningPlayer()} />);
    await vi.advanceTimersByTimeAsync(3300);
    expect(readTerminal().state).toBe('booting');

    await vi.advanceTimersByTimeAsync(10_000);
    expect(readTerminal().state).toBe('ready');
  });

  it('reads halted when the box cannot boot, and never reaches ready', async () => {
    vi.useFakeTimers();
    localStorage.removeItem(CONNECTED_ESSID_KEY);
    render(() => (
      <App
        storage={returningPlayer()}
        resolveBoot={() => Promise.resolve({ ok: false, missing: 'vmlinuz', started: [] })}
      />
    ));
    await vi.advanceTimersByTimeAsync(10_000);

    expect(readTerminal().state).toBe('halted');
    // The panic stays on screen: it is the only thing a halted box has to say.
    expect(readTerminal().text).toContain(BOOT_FAILURE.systemHalted);
  });

  it('reads busy while a command runs, and ready once it is done', async () => {
    await bootToPrompt();
    typeLine('airmon-ng start wlan0');
    await screen.findByText((content) => content.includes('monitor mode enabled on wlan0'));

    typeLine('airodump-ng');
    await screen.findByTestId('terminal-loading');
    expect(readTerminal().state).toBe('busy');

    await screen.findByText(/^Scan complete/, {}, { timeout: 8000 });
    await screen.findByRole('textbox', { name: /terminal input/i });
    expect(readTerminal().state).toBe('ready');
  });

  it('reads question while a command waits on an answer, with the question as the prompt', async () => {
    await bootToPrompt();
    typeLine('su');
    await screen.findByText('Password:');

    expect(readTerminal()).toMatchObject({ state: 'question', prompt: 'Password:' });
  });

  it('reads the shell prompt as the prompt when ready', async () => {
    await bootToPrompt();

    expect(readTerminal().prompt).toBe('neo@skylab:/home/neo$');
  });

  it('reads editor in nano and while a mail is being written', async () => {
    await bootToPrompt();
    typeLine('nano /tmp/notes');
    await screen.findByText(/GNU nano/i);
    expect(readTerminal().state).toBe('editor');

    setOverlayMode({
      kind: 'compose',
      title: 'To: a@emailit.io',
      content: '',
      written: null,
      resolve: () => {},
    });
    expect(readTerminal().state).toBe('editor');
  });

  it('reads busy while the editor writes out, and editor once it has', async () => {
    await bootToPrompt();
    typeLine('nano /tmp/notes');
    const editor = await screen.findByRole('textbox', { name: /editor/i });

    fireEvent.keyDown(editor, { key: 'o', ctrlKey: true });
    expect(readTerminal().state).toBe('busy');

    await vi.waitFor(() => expect(readTerminal().state).toBe('editor'));
  });

  it('reads the editor with its buffer, between the title and the keys', async () => {
    await bootToPrompt();
    typeLine('nano /tmp/notes');
    const editor = await screen.findByRole('textbox', { name: /editor/i });

    fireEvent.input(editor, { target: { value: 'first line\nsecond line' } });

    expect(readTerminal().text).toEqual(
      expect.stringMatching(/GNU nano · \/tmp\/notes\s+first line\nsecond line\s+\^O Write Out/),
    );
  });

  describe('the editor, framed as the terminal frames it', () => {
    const renderEditor = (onSave: NanoProps['onSave']) => {
      render(() => (
        <div data-terminal-contract="1" data-state="editor" data-screen="1">
          <div data-terminal-overlay>
            <Nano title="/tmp/notes" content={'one\ntwo'} onSave={onSave} onExit={() => {}} />
          </div>
        </div>
      ));
      return screen.getByRole('textbox', { name: /editor/i });
    };

    it('reads the status line once a write-out has been answered, and none before', async () => {
      const editor = renderEditor(async () => ({ ok: true }) as PatchResult);
      expect(readTerminal().status).toBeNull();

      fireEvent.keyDown(editor, { key: 'o', ctrlKey: true });

      await vi.waitFor(() => expect(readTerminal().status).toBe('[ Wrote 2 lines ]'));
    });

    it('reads the question a refused write-out asks as the prompt, and no prompt before', async () => {
      const editor = renderEditor(
        async () => ({ ok: false, error: 'modified_since_open' }) as PatchResult,
      );
      expect(readTerminal().prompt).toBeNull();

      fireEvent.keyDown(editor, { key: 'o', ctrlKey: true });

      await vi.waitFor(() =>
        expect(readTerminal().prompt).toBe(
          'File was modified since you opened it, continue saving? (y/n)',
        ),
      );
    });
  });

  it('reads no status line on the shell', async () => {
    await bootToPrompt();
    typeLine('pwd');
    await vi.waitFor(() => expect(readTerminal().state).toBe('ready'));

    expect(readTerminal().status).toBeNull();
  });

  it('reads browser in lynx and card on the author card', async () => {
    await bootToPrompt();
    setOverlayMode({ kind: 'lynx', url: 'http://192.168.1.5/', content: '<h1>a page</h1>' });
    await screen.findByText('a page');
    expect(readTerminal().state).toBe('browser');

    setOverlayMode(null);
    await screen.findByRole('textbox', { name: /terminal input/i });
    typeLine('author');
    await vi.waitFor(() => expect(readTerminal().state).toBe('card'));
  });

  it('reads every printed line in order, with its kind', async () => {
    await bootToPrompt();
    typeLine('pwd');
    await screen.findByText('/home/neo');

    expect(readTerminal().lines?.slice(-2)).toEqual([
      { kind: 'prompt', text: 'neo@skylab:/home/neo$ pwd' },
      { kind: 'text', text: '/home/neo' },
    ]);
  });

  describe('what is on screen when the shell is not', () => {
    it('reads no lines and the page as text while a full-screen program holds the screen', async () => {
      await bootToPrompt();
      typeLine('pwd');
      await screen.findByText('/home/neo');
      setOverlayMode({ kind: 'lynx', url: 'http://192.168.1.5/', content: '<h1>a page</h1>' });
      await screen.findByText('a page');

      const reading = readTerminal();

      // No lines, not an empty list: the shell's lines are still there, only hidden,
      // and a reader counting them must not take the hiding for a cleared screen.
      expect(reading.lines).toBeNull();
      expect(reading.text).toContain('a page');
      expect(reading.text).not.toContain('/home/neo');
    });

    it('reads the boot as text while it plays', async () => {
      vi.useFakeTimers();
      localStorage.removeItem(CONNECTED_ESSID_KEY);
      render(() => <App storage={returningPlayer()} />);
      await vi.advanceTimersByTimeAsync(3300);

      expect(readTerminal()).toMatchObject({ lines: null, prompt: null });
      expect(readTerminal().text).toContain('skylab login: neo');
    });

    it('reads the start screen as text', () => {
      render(() => <App storage={fakeStorage()} />);

      expect(readTerminal().text).toEqual(expect.stringMatching(/new game/i));
    });

    it('reads no text while the shell is on screen', async () => {
      await bootToPrompt();

      expect(readTerminal().text).toBeNull();
    });
  });

  describe('the screen count', () => {
    it('goes up by one when clear empties the screen', async () => {
      await bootToPrompt();
      typeLine('pwd');
      await screen.findByText('/home/neo');
      const before = readTerminal().screen;

      typeLine('clear');
      await vi.waitFor(() => expect(readTerminal().lines).toEqual([]));

      expect(readTerminal().screen).toBe(before + 1);
    });

    it('goes up by one on Ctrl-L', async () => {
      await bootToPrompt();
      const before = readTerminal().screen;

      fireEvent.keyDown(screen.getByLabelText(/terminal input/i), { key: 'l', ctrlKey: true });

      expect(readTerminal().screen).toBe(before + 1);
    });

    it('goes up by one when a new game empties the screen', async () => {
      await bootToPrompt();
      const before = readTerminal().screen;

      startGame({ machineName: 'skylab', username: 'neo', rootPassword: 'hunter2' });

      expect(readTerminal().screen).toBe(before + 1);
    });

    it('stays put while lines are added', async () => {
      await bootToPrompt();
      const before = readTerminal().screen;

      typeLine('pwd');
      await screen.findByText('/home/neo');

      expect(readTerminal().screen).toBe(before);
    });
  });
});
