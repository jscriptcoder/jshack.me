import { describe, expect, it, vi } from 'vitest';
import { runCommandLine } from './runLine.js';
import { cat } from '../commands/cat.js';
import { author } from '../commands/author.js';
import { clear } from '../commands/clear.js';
import { echo } from '../commands/echo.js';
import { ftp } from '../commands/ftp.js';
import { grep } from '../commands/grep.js';
import { head } from '../commands/head.js';
import { gpg } from '../commands/gpg.js';
import { find } from '../commands/find.js';
import { strings } from '../commands/strings.js';
import { chmod } from '../commands/chmod.js';
import { lynx } from '../commands/lynx.js';
import { nano } from '../commands/nano.js';
import { scp } from '../commands/scp.js';
import { ssh } from '../commands/ssh.js';
import { su } from '../commands/su.js';
import { tail } from '../commands/tail.js';
import { theme } from '../commands/theme.js';
import { effects } from '../commands/effects.js';
import { wc } from '../commands/wc.js';
import { xterm } from '../commands/xterm.js';
import { carriedCommandRegistry, commandRegistry } from '../commands/registry.js';
import type {
  Command,
  CommandEnv,
  CommandResult,
  PatchApi,
  PatchResult,
  TerminalLine,
} from '../commands/types.js';
import type { Directory } from '../filesystem/types.js';
import {
  mockCommandEnv,
  mockFsViewFromTree,
  mockIdentity,
  mockPatchApi,
  mockSession,
} from '../../test/factories/commandEnv.js';
import { buildDirectory, buildFile } from '../../test/factories/filesystem.js';
import { binaryStub } from '../generation/binaries.js';
import { formatListenerContent } from '../services/pidfile.js';
import { computeWorkstationId } from '../identity/workstation.js';
import { generateHomeLan } from '../generation/generateHomeLan.js';
import { resolveLanHostIdentity } from '../generation/lanHostIdentity.js';
import { asAbsPath, asMachineId, asPlayerKeyHex } from '../types.js';

/** A `user`-tier session in /home/alice with two files she owns (and can read). */
const aliceEnv = () =>
  mockCommandEnv({
    fs: mockFsViewFromTree(
      buildDirectory({
        home: buildDirectory({
          alice: buildDirectory(
            {
              'notes.txt': buildFile('hello world\nfrom alice\n', { owner: 'alice' }),
              'todo.txt': buildFile('buy milk\n', { owner: 'alice' }),
            },
            { owner: 'alice' },
          ),
        }),
      }),
      { userType: 'user', cwd: asAbsPath('/home/alice') },
    ),
  });

const commands: ReadonlyMap<string, Command> = new Map([['cat', cat]]);

/** cat + echo + grep + the two search tools — the set exercised by the
 *  pipeline tests. */
const pipeCommands: ReadonlyMap<string, Command> = new Map([
  ['cat', cat],
  ['echo', echo],
  ['grep', grep],
  ['find', find],
  ['strings', strings],
  ['chmod', chmod],
  ['gpg', gpg],
]);

const baseFixture = (
  name: string,
): Pick<Command, 'name' | 'description' | 'category' | 'tier' | 'availability'> => ({
  name,
  description: `fixture: ${name}`,
  category: 'general',
  tier: 'guest',
  availability: { kind: 'any-machine' },
});

/** A fixture that emits a fixed set of lines as a SYNC result — used to prove
 *  only `text` lines are piped (stderr stays out of the pipe). */
const syncEmitter = (name: string, lines: readonly TerminalLine[]): Command => ({
  ...baseFixture(name),
  execute: async () => ({ kind: 'sync', lines, exitCode: 0 }),
});

/** Same, but as an `async` result — proves intermediate async stages are
 *  drained fully (in order) and that non-text lines stay out of the pipe. */
const asyncEmitter = (name: string, lines: readonly TerminalLine[]): Command => ({
  ...baseFixture(name),
  execute: async () => ({
    kind: 'async',
    lines: (async function* () {
      for (const line of lines) yield line;
    })(),
    exitCode: async () => 0,
  }),
});

/** A fixture that returns a `mode_change` — proves a mode-change stage can't
 *  feed a pipe (downstream sees empty stdin) and doesn't crash. */
const modeChanger = (name: string): Command => ({
  ...baseFixture(name),
  execute: async () => ({ kind: 'mode_change', mode: { kind: 'lynx', url: 'http://x', content: '<p>a page</p>' } }),
});

const text = (content: string): TerminalLine => ({ kind: 'text', content });
const errorLine = (content: string): TerminalLine => ({ kind: 'error', content });

const expectSync = (result: CommandResult): Extract<CommandResult, { kind: 'sync' }> => {
  expect(result.kind).toBe('sync');
  if (result.kind !== 'sync') throw new Error('expected a sync result');
  return result;
};

const contentOf = (lines: readonly TerminalLine[]): string =>
  lines.map((line) => line.content).join('\n');

describe('runCommandLine', () => {
  it('dispatches a known command and returns its output', async () => {
    const result = expectSync(await runCommandLine(aliceEnv(), 'cat notes.txt', commands));

    expect(result.exitCode).toBe(0);
    expect(contentOf(result.lines)).toContain('hello world');
    expect(contentOf(result.lines)).toContain('from alice');
  });

  it('parses multiple arguments and passes them through to the command', async () => {
    const result = expectSync(await runCommandLine(aliceEnv(), 'cat notes.txt todo.txt', commands));

    expect(result.exitCode).toBe(0);
    expect(contentOf(result.lines)).toContain('hello world');
    expect(contentOf(result.lines)).toContain('buy milk');
  });

  it('trims surrounding whitespace before dispatching', async () => {
    const result = expectSync(await runCommandLine(aliceEnv(), '   cat notes.txt   ', commands));

    expect(result.exitCode).toBe(0);
    expect(contentOf(result.lines)).toContain('hello world');
  });

  it('reports "command not found" for an unknown command', async () => {
    const result = await runCommandLine(aliceEnv(), 'frobnicate --hard now', commands);

    expect(result).toEqual({
      kind: 'sync',
      lines: [{ kind: 'error', content: 'bash: frobnicate: command not found' }],
      exitCode: 127,
    });
  });

  it('runs nothing for empty input', async () => {
    const result = await runCommandLine(aliceEnv(), '', commands);

    expect(result).toEqual({ kind: 'sync', lines: [], exitCode: 0 });
  });

  it('runs nothing for whitespace-only input', async () => {
    const result = await runCommandLine(aliceEnv(), '   \t  ', commands);

    expect(result).toEqual({ kind: 'sync', lines: [], exitCode: 0 });
  });

  it("returns the command's own failing result unchanged", async () => {
    const result = expectSync(await runCommandLine(aliceEnv(), 'cat /nope', commands));

    expect(result.exitCode).toBe(1);
    expect(result.lines).toContainEqual({
      kind: 'error',
      content: 'cat: /nope: No such file or directory',
    });
  });

  it('rejects an unknown flag with exit code 2 and reports the offending option', async () => {
    // The error must come from the parser (exit 2) BEFORE cat is invoked —
    // otherwise cat would treat `-xyz` as a missing file and emit its own
    // exit-1 "No such file or directory" instead.
    const result = await runCommandLine(aliceEnv(), 'cat -xyz notes.txt', commands);

    expect(result).toEqual({
      kind: 'sync',
      lines: [{ kind: 'error', content: 'cat: unrecognized option: -xyz' }],
      exitCode: 2,
    });
  });

  it('passes recognised boolean flags through to the command', async () => {
    const result = expectSync(await runCommandLine(aliceEnv(), 'cat -n notes.txt', commands));

    expect(result.exitCode).toBe(0);
    expect(result.lines).toContainEqual({
      kind: 'text',
      content: '     1\thello world',
    });
    expect(result.lines).toContainEqual({
      kind: 'text',
      content: '     2\tfrom alice',
    });
  });

  it('reports a syntax error and exits 2 when the tokenizer fails on an unterminated quote', async () => {
    // The result must be the parse-error line ONLY — no command output
    // and no command's-own-error lines. If the command ran in spite of
    // the parser failure, more lines would appear here.
    const result = await runCommandLine(aliceEnv(), 'cat "unterminated', commands);

    expect(result).toEqual({
      kind: 'sync',
      lines: [{ kind: 'error', content: 'bash: syntax error: unexpected end of file' }],
      exitCode: 2,
    });
  });

  it('defaults `Command.stacking` to false — multi-char stacks fail for commands that do not opt in', async () => {
    // Test command with two boolean flags but no `stacking: true`. With
    // the default-off rule, `-ab` is an unknown flag, NOT an expansion.
    // Kills the `command.stacking ?? false` default-value mutant in
    // runCommandLine — the alternative default of `true` would let `-ab`
    // expand and call execute, producing the placeholder output.
    const stackless: Command = {
      name: 'stackless',
      description: 'fixture: no stacking opt-in',
      category: 'general',
      tier: 'guest',
      availability: { kind: 'any-machine' },
      flags: { '-a': 'boolean', '-b': 'boolean' },
      execute: async () => ({
        kind: 'sync',
        lines: [{ kind: 'text', content: 'should-not-run' }],
        exitCode: 0,
      }),
    };
    const result = await runCommandLine(
      aliceEnv(),
      'stackless -ab',
      new Map([['stackless', stackless]]),
    );

    expect(result).toEqual({
      kind: 'sync',
      lines: [{ kind: 'error', content: 'stackless: unrecognized option: -ab' }],
      exitCode: 2,
    });
  });

  describe('pipelines', () => {
    it('threads stdout of the first stage into stdin of the second', async () => {
      const result = expectSync(
        await runCommandLine(aliceEnv(), 'echo hello | grep hello', pipeCommands),
      );

      expect(result.exitCode).toBe(0);
      expect(result.lines).toEqual([{ kind: 'text', content: 'hello' }]);
    });

    it('feeds the paths find reports into the next stage', async () => {
      const result = expectSync(
        await runCommandLine(aliceEnv(), "find . '*.txt' | grep todo", pipeCommands),
      );

      // A search is most useful narrowed by another search. Nothing about
      // `find` makes this work beyond emitting text lines — which is the
      // point: it composes because it is ordinary.
      expect(result.lines).toEqual([{ kind: 'text', content: '/home/alice/todo.txt' }]);
    });

    it('feeds each line strings pulled out of a file into the next stage', async () => {
      const result = expectSync(
        await runCommandLine(aliceEnv(), 'strings notes.txt | grep alice', pipeCommands),
      );

      // The end-to-end form of why a run is split before it leaves: the file
      // is one printable run, and a downstream `grep` reads LINES. Emitted
      // whole, this would hand back both lines or neither.
      expect(result.lines).toEqual([{ kind: 'text', content: 'from alice' }]);
    });

    it('filters a file through grep via a pipe', async () => {
      const result = expectSync(
        await runCommandLine(aliceEnv(), 'cat notes.txt | grep alice', pipeCommands),
      );

      expect(result.exitCode).toBe(0);
      expect(contentOf(result.lines)).toContain('from alice');
      expect(contentOf(result.lines)).not.toContain('hello world');
    });

    it('pipes what an encrypted file says, without leaving a decrypted copy', async () => {
      // Encrypt first, through the same shell, so the ciphertext under test is
      // one the game actually produced.
      const written = vi.fn<PatchApi['write']>(async () => ({ ok: true }));
      const author = { ...aliceEnv(), patches: { ...mockPatchApi(), write: written } };
      expectSync(await runCommandLine(author, 'gpg -c notes.txt hunter2', pipeCommands));
      const [, ciphertext] = written.mock.calls[0] as Parameters<PatchApi['write']>;

      const withCiphertext = mockCommandEnv({
        fs: mockFsViewFromTree(
          buildDirectory({
            home: buildDirectory({
              alice: buildDirectory(
                { 'notes.txt.gpg': buildFile(ciphertext, { owner: 'alice' }) },
                { owner: 'alice' },
              ),
            }),
          }),
          { userType: 'user', cwd: asAbsPath('/home/alice') },
        ),
      });

      const result = expectSync(
        await runCommandLine(withCiphertext, 'gpg -d notes.txt.gpg hunter2 | grep alice', pipeCommands),
      );

      // The passphrase on the line is what makes this possible at all: a
      // pipeline cannot answer a prompt, so a command that always asked could
      // never be searched through.
      expect(result.exitCode).toBe(0);
      expect(contentOf(result.lines)).toContain('from alice');
      expect(contentOf(result.lines)).not.toContain('hello world');
    });

    it('exits 1 when the final stage matches nothing', async () => {
      const result = expectSync(
        await runCommandLine(aliceEnv(), 'echo hello | grep zzz', pipeCommands),
      );

      expect(result.exitCode).toBe(1);
      expect(result.lines).toEqual([]);
    });

    it('chains three or more stages, threading left to right', async () => {
      const result = expectSync(
        await runCommandLine(aliceEnv(), 'cat notes.txt | grep o | grep from', pipeCommands),
      );

      expect(result.exitCode).toBe(0);
      expect(result.lines).toEqual([{ kind: 'text', content: 'from alice' }]);
    });

    it('takes the exit code from the LAST stage, not earlier ones', async () => {
      // `grep zzz` exits 1, but the final `echo` exits 0 — the pipeline's
      // exit code is the last stage's. (echo ignores its stdin.)
      const result = expectSync(
        await runCommandLine(aliceEnv(), 'grep zzz notes.txt | echo done', pipeCommands),
      );

      expect(result.exitCode).toBe(0);
      expect(result.lines).toEqual([{ kind: 'text', content: 'done' }]);
    });

    it('surfaces an intermediate stage error to the terminal (stderr is not piped)', async () => {
      // cat fails (error line, exit 1, empty stdout); grep sees empty stdin
      // and matches nothing (exit 1). The cat error must still appear.
      const result = expectSync(
        await runCommandLine(aliceEnv(), 'cat /nope | grep root', pipeCommands),
      );

      expect(result.exitCode).toBe(1);
      expect(result.lines).toContainEqual({
        kind: 'error',
        content: 'cat: /nope: No such file or directory',
      });
    });

    it('drains an async intermediate stage fully, in order, before the next stage runs', async () => {
      const commandsWithAsync: ReadonlyMap<string, Command> = new Map([
        ['asyncgen', asyncEmitter('asyncgen', [text('alpha'), text('beta'), text('gamma')])],
        ['grep', grep],
      ]);

      // `grep .` matches every non-empty line — so the assertion locks the
      // exact set AND order of lines the async stage produced (a spurious
      // injected line, or reordering, would fail).
      const result = expectSync(
        await runCommandLine(aliceEnv(), 'asyncgen | grep .', commandsWithAsync),
      );

      expect(result.exitCode).toBe(0);
      expect(result.lines).toEqual([text('alpha'), text('beta'), text('gamma')]);
    });

    it('does not pipe a SYNC intermediate stage’s non-text lines (stderr stays out of the pipe)', async () => {
      // The fixture emits one text line ("keep") and one error line carrying
      // the downstream pattern. If the error line were piped, grep would match
      // it; correct behaviour leaves it out, so grep matches nothing (exit 1),
      // while the error line still surfaces to the terminal.
      const commandsWithMixed: ReadonlyMap<string, Command> = new Map([
        ['mixed', syncEmitter('mixed', [text('keep'), errorLine('leak secret token')])],
        ['grep', grep],
      ]);

      const result = expectSync(
        await runCommandLine(aliceEnv(), 'mixed | grep secret', commandsWithMixed),
      );

      expect(result.exitCode).toBe(1);
      expect(result.lines).not.toContainEqual(text('leak secret token'));
      expect(result.lines).toContainEqual(errorLine('leak secret token'));
    });

    it('does not pipe an ASYNC intermediate stage’s non-text lines either', async () => {
      const commandsWithMixed: ReadonlyMap<string, Command> = new Map([
        ['mixed', asyncEmitter('mixed', [text('keep'), errorLine('leak secret token')])],
        ['grep', grep],
      ]);

      const result = expectSync(
        await runCommandLine(aliceEnv(), 'mixed | grep secret', commandsWithMixed),
      );

      expect(result.exitCode).toBe(1);
      expect(result.lines).not.toContainEqual(text('leak secret token'));
      expect(result.lines).toContainEqual(errorLine('leak secret token'));
    });

    it('treats a mode-change intermediate stage as empty stdin (no output, no crash)', async () => {
      const commandsWithMode: ReadonlyMap<string, Command> = new Map([
        ['lynxish', modeChanger('lynxish')],
        ['grep', grep],
      ]);

      // grep over empty stdin matches nothing; the mode-change contributes no
      // stdout and no terminal lines.
      const result = expectSync(
        await runCommandLine(aliceEnv(), 'lynxish | grep was', commandsWithMode),
      );

      expect(result.exitCode).toBe(1);
      expect(result.lines).toEqual([]);
    });

    it('reports command-not-found (127) for an unknown command mid-pipe', async () => {
      const result = await runCommandLine(aliceEnv(), 'echo hi | frobnicate', pipeCommands);

      expect(result).toEqual({
        kind: 'sync',
        lines: [{ kind: 'error', content: 'bash: frobnicate: command not found' }],
        exitCode: 127,
      });
    });

    it('rejects an empty stage from a leading pipe with a syntax error (exit 2)', async () => {
      const result = await runCommandLine(aliceEnv(), '| grep root', pipeCommands);

      expect(result).toEqual({
        kind: 'sync',
        lines: [{ kind: 'error', content: "bash: syntax error near unexpected token `|'" }],
        exitCode: 2,
      });
    });

    it('rejects an empty stage from a trailing pipe with a syntax error (exit 2)', async () => {
      const result = await runCommandLine(aliceEnv(), 'cat notes.txt |', pipeCommands);

      expect(result).toEqual({
        kind: 'sync',
        lines: [{ kind: 'error', content: "bash: syntax error near unexpected token `|'" }],
        exitCode: 2,
      });
    });

    it('rejects a stage flag error before any stage executes (exit 2)', async () => {
      // `grep` rejects `-z`; the binder error must win over execution, and no
      // partial output from the first stage should leak through.
      const result = await runCommandLine(aliceEnv(), 'cat notes.txt | grep -z root', pipeCommands);

      expect(result).toEqual({
        kind: 'sync',
        lines: [{ kind: 'error', content: 'grep: unrecognized option: -z' }],
        exitCode: 2,
      });
    });

    it('keeps a quoted pipe literal (no split)', async () => {
      // `echo "a|b"` is a single argument — the `|` is literal, not an operator.
      const result = expectSync(await runCommandLine(aliceEnv(), 'echo "a|b"', pipeCommands));

      expect(result.exitCode).toBe(0);
      expect(result.lines).toEqual([{ kind: 'text', content: 'a|b' }]);
    });
  });

  describe('a command that writes and says nothing', () => {
    it('pipes as an empty stream without breaking the line', async () => {
      const write = vi.fn<PatchApi['write']>(async () => ({ ok: true }));
      const env = mockCommandEnv({
        fs: mockFsViewFromTree(
          buildDirectory({
            home: buildDirectory({
              alice: buildDirectory(
                { 'notes.txt': buildFile('hello\n', { owner: 'alice' }) },
                { owner: 'alice' },
              ),
            }),
          }),
          { userType: 'user', cwd: asAbsPath('/home/alice') },
        ),
        session: mockSession({ username: 'alice', userType: 'user' }),
        patches: {
          write,
          remove: async () => ({ ok: true }),
          mkdir: async () => ({ ok: true }),
          setDirectoryPermissions: async () => ({ ok: true }),
        },
      });

      const result = expectSync(
        await runCommandLine(env, 'chmod o+r notes.txt | cat', pipeCommands),
      );

      // Silence is a valid stream. A pipeline that treated "no stdout" as a
      // failure, or that skipped the upstream command because nothing would
      // come of it, would make every writer unpipeable.
      expect(result.lines).toEqual([]);
      expect(result.exitCode).toBe(0);
      expect(write).toHaveBeenCalledTimes(1);
    });
  });

  describe('output redirection (`>`)', () => {
    /** user-tier in /home/alice (alice-owned, writable); /etc is root-only
     *  write; /home/alice/docs is an existing directory. */
    const redirectEnv = (
      writeResult: PatchResult = { ok: true },
    ): { readonly env: CommandEnv; readonly write: ReturnType<typeof vi.fn> } => {
      const write = vi.fn<PatchApi['write']>(async () => writeResult);
      const patches: PatchApi = {
        write,
        remove: async () => ({ ok: true }),
        mkdir: async () => ({ ok: true }),
        setDirectoryPermissions: async () => ({ ok: true }),
      };
      const env = mockCommandEnv({
        fs: mockFsViewFromTree(
          buildDirectory({
            home: buildDirectory({
              alice: buildDirectory(
                {
                  'notes.txt': buildFile('old content', { owner: 'alice' }),
                  'multi.txt': buildFile('line1\nline2', { owner: 'alice' }),
                  // owned by root, writable by root only — alice can't truncate it
                  'readonly.txt': buildFile('locked', {
                    owner: 'root',
                    perms: { write: ['root'] },
                  }),
                  // root's, but the user tier may write it: a log left open to everyone
                  'shared.log': buildFile('root line', {
                    owner: 'root',
                    perms: { read: ['root', 'user'], write: ['root', 'user'], execute: ['root'] },
                  }),
                  docs: buildDirectory({}, { owner: 'alice' }),
                },
                { owner: 'alice' },
              ),
            }),
            etc: buildDirectory({}, { owner: 'root' }),
          }),
          { userType: 'user', cwd: asAbsPath('/home/alice') },
        ),
        patches,
      });
      return { env, write };
    };

    it('writes the final stdout to a new file and suppresses terminal output', async () => {
      const { env, write } = redirectEnv();

      const result = expectSync(await runCommandLine(env, 'echo hi > out.txt', pipeCommands));

      expect(write).toHaveBeenCalledWith(asAbsPath('/home/alice/out.txt'), 'hi', { isNew: true });
      expect(result.exitCode).toBe(0);
      expect(result.lines).toEqual([]); // stdout went to the file, not the terminal
    });

    it('overwrites (truncates) an existing file via the same write path', async () => {
      const { env, write } = redirectEnv();

      await runCommandLine(env, 'echo replaced > notes.txt', pipeCommands);

      // notes.txt already exists → overwrite must omit isNew (preserve the row's flag).
      expect(write).toHaveBeenCalledWith(
        asAbsPath('/home/alice/notes.txt'),
        'replaced',
        expect.objectContaining({ isNew: false }),
      );
    });

    it('leaves an existing file its owner and its permissions', async () => {
      // Emptying a file is not taking it, as in bash, which truncates the file in place.
      // A write that let the session's own name and tier defaults stand would change the
      // file's mode under the player and hand a root-owned file — and with it the right
      // to chmod it — to whoever overwrote it.
      const { env, write } = redirectEnv();

      await runCommandLine(env, 'echo emptied > shared.log', pipeCommands);

      expect(write).toHaveBeenCalledWith(asAbsPath('/home/alice/shared.log'), 'emptied', {
        isNew: false,
        owner: 'root',
        permissions: { read: ['root', 'user'], write: ['root', 'user'], execute: ['root'] },
      });
    });

    it('redirects the LAST stage of a pipeline', async () => {
      const { env, write } = redirectEnv();

      await runCommandLine(env, 'echo hi | cat > piped.txt', pipeCommands);

      expect(write).toHaveBeenCalledWith(asAbsPath('/home/alice/piped.txt'), 'hi', { isNew: true });
    });

    it('errors when the target is an existing directory and does not write', async () => {
      const { env, write } = redirectEnv();

      const result = expectSync(await runCommandLine(env, 'echo hi > docs', pipeCommands));

      expect(result.exitCode).toBe(1);
      expect(result.lines).toEqual([errorLine('bash: docs: Is a directory')]);
      expect(write).not.toHaveBeenCalled();
    });

    it('errors when the target parent directory does not exist', async () => {
      const { env, write } = redirectEnv();

      const result = expectSync(await runCommandLine(env, 'echo hi > nope/f', pipeCommands));

      expect(result.exitCode).toBe(1);
      expect(result.lines).toEqual([errorLine('bash: nope/f: No such file or directory')]);
      expect(write).not.toHaveBeenCalled();
    });

    it('errors when the tier cannot write the target location', async () => {
      const { env, write } = redirectEnv();

      const result = expectSync(await runCommandLine(env, 'echo hi > /etc/x', pipeCommands));

      expect(result.exitCode).toBe(1);
      expect(result.lines).toEqual([errorLine('bash: /etc/x: Permission denied')]);
      expect(write).not.toHaveBeenCalled();
    });

    it('does not run the command when the redirect target is invalid', async () => {
      const { env } = redirectEnv();
      // cat of a missing file would normally emit an error; redirect-to-dir
      // fails first, so cat must never run.
      const result = expectSync(await runCommandLine(env, 'cat notes.txt > docs', pipeCommands));

      expect(result.lines).toEqual([errorLine('bash: docs: Is a directory')]);
    });

    it('joins multi-line stdout with newlines before writing', async () => {
      const { env, write } = redirectEnv();

      await runCommandLine(env, 'cat multi.txt > out.txt', pipeCommands);

      expect(write).toHaveBeenCalledWith(asAbsPath('/home/alice/out.txt'), 'line1\nline2', {
        isNew: true,
      });
    });

    it('errors when a path segment in the target is a file, not a directory', async () => {
      const { env, write } = redirectEnv();

      const result = expectSync(await runCommandLine(env, 'echo hi > notes.txt/x', pipeCommands));

      expect(result.exitCode).toBe(1);
      expect(result.lines).toEqual([errorLine('bash: notes.txt/x: No such file or directory')]);
      expect(write).not.toHaveBeenCalled();
    });

    it('checks write permission on an EXISTING target file, not just its parent dir', async () => {
      // alice can write /home/alice (the parent) but NOT readonly.txt itself;
      // `>` truncates the file, so the file's own write perm is what matters.
      const { env, write } = redirectEnv();

      const result = expectSync(await runCommandLine(env, 'echo hi > readonly.txt', pipeCommands));

      expect(result.exitCode).toBe(1);
      expect(result.lines).toEqual([errorLine('bash: readonly.txt: Permission denied')]);
      expect(write).not.toHaveBeenCalled();
    });

    it('does not redirect a mode-change command (no write, mode passes through)', async () => {
      const { env, write } = redirectEnv();
      const withMode: ReadonlyMap<string, Command> = new Map([
        ['echo', echo],
        ['opener', modeChanger('opener')],
      ]);

      const result = await runCommandLine(env, 'opener > out.txt', withMode);

      expect(result.kind).toBe('mode_change');
      expect(write).not.toHaveBeenCalled();
    });

    it('surfaces a network write failure as an I/O error and exits non-zero', async () => {
      const { env } = redirectEnv({ ok: false, error: 'network_error' });

      const result = expectSync(await runCommandLine(env, 'echo hi > out.txt', pipeCommands));

      expect(result.exitCode).toBe(1);
      expect(result.lines).toEqual([errorLine('bash: out.txt: I/O error')]);
    });

    it('says output too big to keep is too large, rather than an I/O error', async () => {
      const { env } = redirectEnv({ ok: false, error: 'too_large' });

      const result = expectSync(await runCommandLine(env, 'echo hi > out.txt', pipeCommands));

      expect(result.exitCode).toBe(1);
      expect(result.lines).toEqual([errorLine('bash: out.txt: File too large')]);
    });

    it('surfaces a server rejection (no_session / permission_denied) as "Permission denied"', async () => {
      const denied = expectSync(
        await runCommandLine(
          redirectEnv({ ok: false, error: 'no_session' }).env,
          'echo hi > out.txt',
          pipeCommands,
        ),
      );
      const forbidden = expectSync(
        await runCommandLine(
          redirectEnv({ ok: false, error: 'permission_denied' }).env,
          'echo hi > out.txt',
          pipeCommands,
        ),
      );

      expect(denied.lines).toEqual([errorLine('bash: out.txt: Permission denied')]);
      expect(forbidden.lines).toEqual([errorLine('bash: out.txt: Permission denied')]);
    });

    it("preserves the command's exit code and stderr while still writing", async () => {
      const { env, write } = redirectEnv();
      // `cat missing.txt` errors (exit 1) and produces no stdout; the empty
      // stdout is still written, the error still surfaces, exit stays 1.
      const result = expectSync(
        await runCommandLine(env, 'cat missing.txt > out.txt', pipeCommands),
      );

      expect(write).toHaveBeenCalledWith(asAbsPath('/home/alice/out.txt'), '', { isNew: true });
      expect(result.exitCode).toBe(1);
      expect(contentOf(result.lines)).toContain('missing.txt');
    });
  });

  describe('append redirection (`>>`)', () => {
    /** alice (user tier) in /home/alice. The tree the shell HOLDS is `held`; the
     *  machine, as a reload finds it, is `onMachine` — absent, they are the same. A
     *  string is a file of alice's holding it; a directory stands as given. */
    type HomeEntries = Readonly<Record<string, string | Directory>>;
    const aliceHome = (files: HomeEntries) =>
      buildDirectory({
        home: buildDirectory({
          alice: buildDirectory(
            {
              ...Object.fromEntries(
                Object.entries(files).map(([name, content]) => [
                  name,
                  typeof content === 'string' ? buildFile(content, { owner: 'alice' }) : content,
                ]),
              ),
              'readonly.txt': buildFile('locked', { owner: 'root', perms: { write: ['root'] } }),
              // alice may add to it but not read it, so there is no base to compose on
              'dropbox.txt': buildFile('sealed', {
                owner: 'root',
                perms: { read: ['root'], write: ['root', 'user'] },
              }),
              // root's, and open to the user tier to add to — a shared list
              'shared.txt': buildFile('root line', {
                owner: 'root',
                perms: { read: ['root', 'user', 'guest'], write: ['root', 'user'], execute: [] },
              }),
              docs: buildDirectory({}, { owner: 'alice' }),
            },
            { owner: 'alice' },
          ),
        }),
        etc: buildDirectory({}, { owner: 'root' }),
      });

    const appendEnv = (
      options: {
        readonly held?: HomeEntries;
        readonly onMachine?: HomeEntries;
        readonly writeResult?: PatchResult;
      } = {},
    ): { readonly env: CommandEnv; readonly write: ReturnType<typeof vi.fn> } => {
      const write = vi.fn<PatchApi['write']>(async () => options.writeResult ?? { ok: true });
      const held = options.held ?? {};
      const onMachine = options.onMachine;
      const env = mockCommandEnv({
        fs: mockFsViewFromTree(aliceHome(held), {
          userType: 'user',
          cwd: asAbsPath('/home/alice'),
          ...(onMachine === undefined ? {} : { onReload: async () => aliceHome(onMachine) }),
        }),
        patches: {
          write,
          remove: async () => ({ ok: true }),
          mkdir: async () => ({ ok: true }),
          setDirectoryPermissions: async () => ({ ok: true }),
        },
      });
      return { env, write };
    };

    it('puts the output on its own line under a file with no trailing newline', async () => {
      // Every file this game writes or generates ends without a newline — the
      // wordlist included — so a raw byte append would weld the new word onto
      // the last one and neither would ever match.
      const { env, write } = appendEnv({ held: { 'words.txt': 'admin\nletmein' } });

      const result = expectSync(
        await runCommandLine(env, 'echo hunter2 >> words.txt', pipeCommands),
      );

      expect(write).toHaveBeenCalledWith(
        asAbsPath('/home/alice/words.txt'),
        'admin\nletmein\nhunter2',
        expect.objectContaining({ isNew: false, baseContent: 'admin\nletmein' }),
      );
      expect(result.lines).toEqual([]);
      expect(result.exitCode).toBe(0);
    });

    it('adds no second newline to a file that already ends in one', async () => {
      const { env, write } = appendEnv({ held: { 'notes.txt': 'a\n' } });

      await runCommandLine(env, 'echo b >> notes.txt', pipeCommands);

      expect(write).toHaveBeenCalledWith(asAbsPath('/home/alice/notes.txt'), 'a\nb', expect.objectContaining({
        isNew: false,
        baseContent: 'a\n',
      }));
    });

    it('creates a missing file with no leading blank line', async () => {
      const { env, write } = appendEnv();

      await runCommandLine(env, 'echo first >> loot.txt', pipeCommands);

      expect(write).toHaveBeenCalledWith(asAbsPath('/home/alice/loot.txt'), 'first', {
        isNew: true,
        baseContent: '',
      });
    });

    it('adds no leading newline to an empty file', async () => {
      const { env, write } = appendEnv({ held: { 'empty.txt': '' } });

      await runCommandLine(env, 'echo first >> empty.txt', pipeCommands);

      expect(write).toHaveBeenCalledWith(asAbsPath('/home/alice/empty.txt'), 'first', expect.objectContaining({
        isNew: false,
        baseContent: '',
      }));
    });

    it("appends every line of a pipeline's last stage", async () => {
      const { env, write } = appendEnv({ held: { 'log.txt': 'x', 'src.txt': 'one\ntwo\nthree' } });

      await runCommandLine(env, 'cat src.txt | grep o >> log.txt', pipeCommands);

      expect(write).toHaveBeenCalledWith(asAbsPath('/home/alice/log.txt'), 'x\none\ntwo', expect.objectContaining({
        isNew: false,
        baseContent: 'x',
      }));
    });

    it('leaves the file as it was when the command printed nothing', async () => {
      // A command with no output appends nothing, as in bash. Joining no lines
      // and then separating would instead leave a stray newline behind.
      const { env, write } = appendEnv({ held: { 'log.txt': 'x', 'src.txt': 'one' } });

      await runCommandLine(env, 'grep nomatch src.txt >> log.txt', pipeCommands);

      expect(write).toHaveBeenCalledWith(asAbsPath('/home/alice/log.txt'), 'x', expect.objectContaining({
        isNew: false,
        baseContent: 'x',
      }));
    });

    it('composes against the machine as it stands, not the copy this shell holds', async () => {
      // A whole-file write composed from the cached tree does not merely miss a
      // line another occupant added after this client pulled — it erases it.
      const { env, write } = appendEnv({
        held: { 'notes.txt': 'mine' },
        onMachine: { 'notes.txt': 'mine\ntheirs' },
      });

      await runCommandLine(env, 'echo more >> notes.txt', pipeCommands);

      expect(write).toHaveBeenCalledWith(asAbsPath('/home/alice/notes.txt'), 'mine\ntheirs\nmore', expect.objectContaining({
        isNew: false,
        baseContent: 'mine\ntheirs',
      }));
    });

    it('refuses, and says so, when the file changed underneath the append', async () => {
      const { env } = appendEnv({
        held: { 'notes.txt': 'a' },
        writeResult: { ok: false, error: 'modified_since_open' },
      });

      const result = expectSync(await runCommandLine(env, 'echo b >> notes.txt', pipeCommands));

      expect(result.lines).toEqual([errorLine('bash: notes.txt: File changed on disk')]);
      expect(result.exitCode).toBe(1);
    });

    it('says an append too big to keep is too large, rather than an I/O error', async () => {
      const { env } = appendEnv({
        held: { 'notes.txt': 'a' },
        writeResult: { ok: false, error: 'too_large' },
      });

      const result = expectSync(await runCommandLine(env, 'echo b >> notes.txt', pipeCommands));

      expect(result.lines).toEqual([errorLine('bash: notes.txt: File too large')]);
      expect(result.exitCode).toBe(1);
    });

    it('refuses an unwritable target before the command runs, as `>` does', async () => {
      const { env, write } = appendEnv();

      const intoDirectory = expectSync(
        await runCommandLine(env, 'cat missing.txt >> docs', pipeCommands),
      );
      const locked = expectSync(await runCommandLine(env, 'echo x >> readonly.txt', pipeCommands));
      const noParent = expectSync(await runCommandLine(env, 'echo x >> nope/f', pipeCommands));

      // `cat missing.txt` would have printed its own error had it run.
      expect(intoDirectory.lines).toEqual([errorLine('bash: docs: Is a directory')]);
      expect(locked.lines).toEqual([errorLine('bash: readonly.txt: Permission denied')]);
      expect(noParent.lines).toEqual([errorLine('bash: nope/f: No such file or directory')]);
      expect(write).not.toHaveBeenCalled();
    });

    it('refuses a file it may write but not read, rather than composing on nothing', async () => {
      const { env, write } = appendEnv();

      const result = expectSync(await runCommandLine(env, 'echo x >> dropbox.txt', pipeCommands));

      expect(result.lines).toEqual([errorLine('bash: dropbox.txt: Permission denied')]);
      expect(result.exitCode).toBe(1);
      expect(write).not.toHaveBeenCalled();
    });

    it('refuses when the machine no longer has a file where the shell saw one', async () => {
      // The target is checked twice: against the tree the shell holds before the
      // command runs, and against the machine when the append composes. Somebody
      // may have made a directory of it in between.
      const { env, write } = appendEnv({
        held: { report: 'x' },
        onMachine: { report: buildDirectory({}, { owner: 'alice' }) },
      });

      const result = expectSync(await runCommandLine(env, 'echo y >> report', pipeCommands));

      expect(result.lines).toEqual([errorLine('bash: report: Is a directory')]);
      expect(result.exitCode).toBe(1);
      expect(write).not.toHaveBeenCalled();
    });

    it("keeps the command's own errors and exit code while it appends", async () => {
      const { env, write } = appendEnv({ held: { 'log.txt': 'x' } });

      const result = expectSync(
        await runCommandLine(env, 'cat missing.txt >> log.txt', pipeCommands),
      );

      expect(write).toHaveBeenCalledWith(
        asAbsPath('/home/alice/log.txt'),
        'x',
        expect.objectContaining({ baseContent: 'x' }),
      );
      expect(contentOf(result.lines)).toContain('missing.txt');
      expect(result.exitCode).toBe(1);
    });

    it('leaves the file its owner and its permissions', async () => {
      // Adding a line is not taking the file. A write that let the session's own
      // name and tier defaults stand would hand a root-owned file to whoever
      // appended to it — and with it the right to chmod it.
      const { env, write } = appendEnv();

      await runCommandLine(env, 'echo mine >> shared.txt', pipeCommands);

      expect(write).toHaveBeenCalledWith(asAbsPath('/home/alice/shared.txt'), 'root line\nmine', {
        isNew: false,
        baseContent: 'root line',
        owner: 'root',
        permissions: { read: ['root', 'user', 'guest'], write: ['root', 'user'], execute: [] },
      });
    });

    it('keeps an overwrite an overwrite', async () => {
      // `>` still truncates and names no base: only `>>` composes on the file.
      const { env, write } = appendEnv({ held: { 'notes.txt': 'a' } });

      await runCommandLine(env, 'echo b > notes.txt', pipeCommands);

      expect(write).toHaveBeenCalledWith(
        asAbsPath('/home/alice/notes.txt'),
        'b',
        expect.not.objectContaining({ baseContent: expect.anything() }),
      );
    });
  });
});

describe('a `~` the player types', () => {
  /** alice standing at `/`, away from her home, so a path only reaches her notes
   *  if the `~` became `/home/alice`. */
  const awayFromHome = (overrides: Partial<CommandEnv> = {}): CommandEnv =>
    mockCommandEnv({
      fs: mockFsViewFromTree(
        buildDirectory({
          home: buildDirectory({
            alice: buildDirectory(
              { 'notes.txt': buildFile('hello world\n', { owner: 'alice' }) },
              { owner: 'alice' },
            ),
          }),
        }),
        { userType: 'user', cwd: asAbsPath('/') },
      ),
      ...overrides,
    });

  const echoed = async (line: string, env: CommandEnv = awayFromHome()): Promise<string> =>
    contentOf(expectSync(await runCommandLine(env, line, pipeCommands)).lines);

  it('reads a file under the home directory from anywhere on the box', async () => {
    const result = expectSync(
      await runCommandLine(awayFromHome(), 'cat ~/notes.txt', pipeCommands),
    );

    expect(result.exitCode).toBe(0);
    expect(contentOf(result.lines)).toBe('hello world');
  });

  it('stands for the home directory on its own', async () => {
    expect(await echoed('echo ~')).toBe('/home/alice');
  });

  it("is root's home for a root shell", async () => {
    const root = awayFromHome({ session: mockSession({ username: 'root', userType: 'root' }) });

    expect(await echoed('echo ~ ~/notes', root)).toBe('/root /root/notes');
  });

  it('keeps a quoted name after the slash, as bash does', async () => {
    expect(await echoed('echo ~/"my notes"')).toBe('/home/alice/my notes');
  });

  it('stays a literal `~` when it is quoted', async () => {
    expect(await echoed(`echo "~" '~/notes' "~/notes"`)).toBe('~ ~/notes ~/notes');
  });

  it('stays a literal `~` anywhere but the start of a word, or when a name follows it', async () => {
    expect(await echoed('echo a~ a/~ ~~ ~notes ~"/notes"')).toBe('a~ a/~ ~~ ~notes ~/notes');
  });

  it('expands in a redirect target too, which is where a note gets appended', async () => {
    const write = vi.fn<PatchApi['write']>(async () => ({ ok: true }));
    const env = awayFromHome({ patches: { ...mockPatchApi(), write } });

    await runCommandLine(env, 'echo hi > ~/out.txt', pipeCommands);

    expect(write).toHaveBeenCalledWith(asAbsPath('/home/alice/out.txt'), 'hi', { isNew: true });
  });
});

describe('a shell with no terminal behind it', () => {
  const NEEDS_TTY = 'needy: must be run from a terminal';

  /** Reached through a planted listener rather than a login — the one session
   *  kind with no pty behind it. */
  const throughABackdoor = (env: CommandEnv): CommandEnv => ({
    ...env,
    session: mockSession({ kind: 'nc' }),
  });

  /** Reached by forcing a daemon rather than by logging into it. What the CVE
   *  granted decides which of these two the player gets, and it is the whole
   *  difference between them. */
  const throughAWeakExploit = (env: CommandEnv): CommandEnv => ({
    ...env,
    session: mockSession({ kind: 'exploit_limited' }),
  });

  const throughAFullExploit = (env: CommandEnv): CommandEnv => ({
    ...env,
    session: mockSession({ kind: 'exploit' }),
  });

  it.each([
    ["find . '*.txt'", '/home/alice/todo.txt'],
    ['strings notes.txt', 'from alice'],
  ])('runs %s with no terminal behind the shell', async (line, expected) => {
    const env = throughABackdoor(aliceEnv());

    const result = expectSync(await runCommandLine(env, line, pipeCommands));

    // Searching a box you have just opened a listener on is most of what the
    // listener is FOR. These two need a filesystem, not a terminal — so the
    // absence of a tty rule on them is a decision, and this is where it is
    // written down.
    expect(result.exitCode).toBe(0);
    expect(result.lines).toContainEqual({ kind: 'text', content: expected });
  });

  /** A command that cannot work without a terminal, and reports whether it was
   *  reached at all — the refusal has to arrive INSTEAD of the command, not
   *  after it has already done its work. */
  const needsTerminal = (execute: Command['execute']): Command => ({
    ...baseFixture('needy'),
    withoutTty: NEEDS_TTY,
    execute,
  });

  const ran = () => vi.fn(async () => ({ kind: 'sync', lines: [], exitCode: 0 }) as CommandResult);

  const only = (command: Command): ReadonlyMap<string, Command> =>
    new Map([[command.name, command]]);

  it('refuses a command that needs one, in that command’s own words, without running it', async () => {
    const execute = ran();
    const command = needsTerminal(execute);

    const result = expectSync(await runCommandLine(throughABackdoor(mockCommandEnv()), 'needy', only(command)));

    expect(result.lines).toEqual([errorLine(NEEDS_TTY)]);
    expect(result.exitCode).toBe(1);
    expect(execute).not.toHaveBeenCalled();
  });

  it('runs that same command wherever there IS a terminal', async () => {
    const execute = ran();
    const command = needsTerminal(execute);

    const result = expectSync(await runCommandLine(mockCommandEnv(), 'needy', only(command)));

    expect(result.exitCode).toBe(0);
    expect(execute).toHaveBeenCalled();
  });

  it('refuses it in a shell a weak exploit opened, which is what makes that shell weak', async () => {
    // A CVE that grants only the lesser shell buys a room to search, never a door to
    // pivot onward through. Nothing else distinguishes the two grants, so this is the
    // whole of what the weaker one costs the attacker.
    const execute = ran();
    const command = needsTerminal(execute);

    const result = expectSync(
      await runCommandLine(throughAWeakExploit(mockCommandEnv()), 'needy', only(command)),
    );

    expect(result.lines).toEqual([errorLine(NEEDS_TTY)]);
    expect(result.exitCode).toBe(1);
    expect(execute).not.toHaveBeenCalled();
  });

  it('runs it in a shell a full exploit opened, which is an ssh hop in all but how it was opened', async () => {
    const execute = ran();
    const command = needsTerminal(execute);

    const result = expectSync(
      await runCommandLine(throughAFullExploit(mockCommandEnv()), 'needy', only(command)),
    );

    expect(result.exitCode).toBe(0);
    expect(execute).toHaveBeenCalled();
  });

  it('leaves everything that needs no terminal alone, so there is no allowlist to fall off', async () => {
    const result = expectSync(
      await runCommandLine(throughABackdoor(aliceEnv()), 'cat notes.txt', commands),
    );

    expect(contentOf(result.lines)).toContain('hello world');
    expect(result.exitCode).toBe(0);
  });

  it('refuses before ANY stage runs, so a pipe cannot smuggle it past', async () => {
    const execute = ran();
    const command = needsTerminal(execute);
    const staged = new Map([...pipeCommands, [command.name, command]]);

    const result = expectSync(
      await runCommandLine(throughABackdoor(aliceEnv()), 'echo hi | needy', staged),
    );

    expect(result.lines).toEqual([errorLine(NEEDS_TTY)]);
    expect(result.exitCode).toBe(1);
    expect(execute).not.toHaveBeenCalled();
  });

  it('refuses only the FORM that needs a terminal, and runs the one that does not', async () => {
    // `gpg` is the first command whose need for a terminal depends on what was
    // typed: with the passphrase on the line there is nobody to ask, and
    // reading an encrypted file off a box you have just opened a listener on is
    // exactly what a backdoor is for. A flat rule would refuse both forms.
    const written = vi.fn<PatchApi['write']>(async () => ({ ok: true }));
    const backdoor = { ...throughABackdoor(aliceEnv()), patches: { ...mockPatchApi(), write: written } };

    const supplied = expectSync(
      await runCommandLine(backdoor, 'gpg -c notes.txt hunter2', only(gpg)),
    );
    expect(written).toHaveBeenCalledTimes(1);
    expect(supplied.exitCode).toBe(0);
    expect(supplied.lines).toEqual([]);

    const asked = expectSync(await runCommandLine(backdoor, 'gpg -c notes.txt', only(gpg)));
    expect(asked.lines).toEqual([
      errorLine('gpg: cannot open tty: pass the passphrase as an argument'),
    ]);
    expect(asked.exitCode).toBe(1);
  });

  it('says so in each real command’s own voice', async () => {
    const refusals = await Promise.all(
      [su, nano, ssh, scp, ftp, lynx, clear, theme, effects, author, xterm].map(async (command) =>
        contentOf(
          expectSync(await runCommandLine(throughABackdoor(aliceEnv()), command.name, only(command)))
            .lines,
        ),
      ),
    );

    expect(refusals).toEqual([
      'su: must be run from a terminal',
      'Error opening terminal: unknown',
      'ssh: must be run from a terminal',
      'scp: must be run from a terminal',
      'ftp: must be run from a terminal',
      'lynx: must be run from a terminal',
      // Acting on a terminal needs one to exist: a backdoor has no screen to
      // clear and no colours to change, no screen for a card to take over, and
      // no browser to open a second tab in.
      'clear: must be run from a terminal',
      'theme: must be run from a terminal',
      'effects: must be run from a terminal',
      'author: must be run from a terminal',
      'xterm: must be run from a terminal',
    ]);
  });
});

describe('a backdoor whose listener was killed underneath it', () => {
  const MY_PORT = 4444;
  const CLOSED = 'nc: connection closed by foreign host';

  const listenerPidfile = (port: number) =>
    buildFile(formatListenerContent({ port, user: 'mallory', userType: 'root' }), {
      owner: 'root',
    });

  const servicePidfile = () => buildFile('sshd:port=22', { owner: 'root' });

  /** The box the intruder is standing on, with whatever `/var/run` currently holds
   *  — the only thing that decides whether their socket is still there. `notes.txt`
   *  gives every command in these tests something real to have done, so a session
   *  that was NOT closed is visible as output rather than as an absence. */
  const standingOn = (
    varRun: Parameters<typeof buildDirectory>[0],
    session: Parameters<typeof mockSession>[0] = { kind: 'nc', port: MY_PORT },
  ) => {
    const popSession = vi.fn();
    const env = mockCommandEnv({
      session: mockSession(session),
      popSession,
      fs: mockFsViewFromTree(
        buildDirectory({
          var: buildDirectory({ run: buildDirectory(varRun) }),
          home: buildDirectory({
            alice: buildDirectory({ 'notes.txt': buildFile('hello world\n', { owner: 'alice' }) }, { owner: 'alice' }),
          }),
        }),
        { userType: 'root', cwd: asAbsPath('/home/alice') },
      ),
    });
    return { env, popSession };
  };

  it('closes the connection on the next command, instead of running it', async () => {
    const { env, popSession } = standingOn({ 'sshd.pid': servicePidfile() });

    const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

    expect(result.lines).toEqual([errorLine(CLOSED)]);
    expect(result.exitCode).toBe(1);
    expect(popSession).toHaveBeenCalled();
  });

  it('leaves the session alone while the listener is still there', async () => {
    const { env, popSession } = standingOn({
      'nc-4444.pid': listenerPidfile(MY_PORT),
      'sshd.pid': servicePidfile(),
    });

    const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

    expect(contentOf(result.lines)).toContain('hello world');
    expect(popSession).not.toHaveBeenCalled();
  });

  it('is not fooled by a service stopping — that is a different verb on a different thing', async () => {
    const { env, popSession } = standingOn({ 'nc-4444.pid': listenerPidfile(MY_PORT) });

    const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

    expect(contentOf(result.lines)).toContain('hello world');
    expect(popSession).not.toHaveBeenCalled();
  });

  it('asks after ITS OWN port, not whether any listener at all survived', async () => {
    const { env, popSession } = standingOn({ 'nc-31337.pid': listenerPidfile(31337) });

    const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

    expect(result.lines).toEqual([errorLine(CLOSED)]);
    expect(popSession).toHaveBeenCalled();
  });

  // Even carrying the port it arrived on: a login forks a child that outlives
  // whatever started it, which is why stopping sshd leaves its sessions up. Only
  // netcat serves from the same process it listens with.
  it('never closes a session that was reached by logging in, whatever port it came in on', async () => {
    const { env, popSession } = standingOn(
      {},
      { kind: 'ssh', username: 'alice', userType: 'root', port: MY_PORT },
    );

    const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

    expect(contentOf(result.lines)).toContain('hello world');
    expect(popSession).not.toHaveBeenCalled();
  });

  // A patch shuts the door on the NEXT attacker; it does not throw out the one already
  // inside. Upgrading is a defence, not an eviction tool — and the shell an intruder
  // holds was forked when they came in, exactly like a login's.
  it('never closes a session that came in through a hole, whatever the box did about it since', async () => {
    const { env, popSession } = standingOn(
      { 'sshd.pid': servicePidfile() },
      { kind: 'exploit', username: 'alice', userType: 'root', port: 22 },
    );

    const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

    expect(contentOf(result.lines)).toContain('hello world');
    expect(popSession).not.toHaveBeenCalled();
  });

  it('closes before any stage of a pipeline runs', async () => {
    const { env } = standingOn({});

    const result = expectSync(await runCommandLine(env, 'echo hi | grep hi', pipeCommands));

    expect(result.lines).toEqual([errorLine(CLOSED)]);
  });

  it('answers a command the box does not even have with the closed socket', async () => {
    const { env } = standingOn({});

    const result = expectSync(await runCommandLine(env, 'notacommand', commands));

    expect(result.lines).toEqual([errorLine(CLOSED)]);
  });
});


/**
 * A reboot is the one act that ends sessions it cannot see. The rows close
 * server-side and that is the authority; this is only how a player sitting in an
 * open shell finds out, on the very next line they type.
 *
 * The box carries an opaque id its server minted on the last reboot, and the
 * session carries the one it arrived on. Equality, never ordering: a live session
 * is stamped by the client's clock and a rehydrated one by the server's, so two
 * sessions on one box already disagree about what time it is, and a player whose
 * clock runs slow would be thrown off a box that rebooted before they got there.
 */
describe('a box that rebooted under an open session', () => {
  const WENT_DOWN = 'Connection to workstation closed by remote host.';

  const bootIdFile = (bootId: string) => buildFile(`${bootId}\n`, { owner: 'root' });

  /** The box the player is standing on, carrying whatever `/var/run` currently
   *  holds, and the boot id their session believes it arrived on. `notes.txt`
   *  gives every command in these tests something real to have done, so a session
   *  that was NOT closed shows up as output rather than as an absence. */
  const standingOn = (
    varRun: Parameters<typeof buildDirectory>[0],
    session: Parameters<typeof mockSession>[0] = {},
  ) => {
    const popSession = vi.fn();
    const env = mockCommandEnv({
      session: mockSession({ kind: 'ssh', ...session }),
      popSession,
      fs: mockFsViewFromTree(
        buildDirectory({
          var: buildDirectory({ run: buildDirectory(varRun) }),
          home: buildDirectory({
            alice: buildDirectory(
              { 'notes.txt': buildFile('hello world\n', { owner: 'alice' }) },
              { owner: 'alice' },
            ),
          }),
        }),
        { userType: 'root', cwd: asAbsPath('/home/alice') },
      ),
    });
    return { env, popSession };
  };

  it('closes the session on the next line instead of running it', async () => {
    const { env, popSession } = standingOn(
      { 'boot-id': bootIdFile('boot-9f2') },
      { bootId: 'boot-1a0' },
    );

    const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

    expect(result.lines).toEqual([errorLine(WENT_DOWN)]);
    expect(result.exitCode).toBe(1);
    expect(popSession).toHaveBeenCalled();
  });

  // The same reason the dead socket answers this way: nothing the player typed
  // reached the box, so it was never there to have looked for the program.
  it('answers a typo with the box going down, not with a command it never looked for', async () => {
    const { env } = standingOn({ 'boot-id': bootIdFile('boot-9f2') }, { bootId: 'boot-1a0' });

    const result = expectSync(await runCommandLine(env, 'notacommand', commands));

    expect(result.lines).toEqual([errorLine(WENT_DOWN)]);
  });

  it('closes before any stage of a pipeline runs', async () => {
    const { env } = standingOn({ 'boot-id': bootIdFile('boot-9f2') }, { bootId: 'boot-1a0' });

    const result = expectSync(await runCommandLine(env, 'echo hi | grep hi', pipeCommands));

    expect(result.lines).toEqual([errorLine(WENT_DOWN)]);
  });

  it('names the box the player was standing on, not the one they came from', async () => {
    const { env, popSession } = standingOn(
      { 'boot-id': bootIdFile('boot-9f2') },
      { bootId: 'boot-1a0' },
    );

    const result = expectSync(
      await runCommandLine({ ...env, hostname: 'db-07' }, 'cat notes.txt', commands),
    );

    expect(result.lines).toEqual([errorLine('Connection to db-07 closed by remote host.')]);
    expect(popSession).toHaveBeenCalled();
  });

  it('leaves a session alone on a box that has never rebooted', async () => {
    const { env, popSession } = standingOn(
      { 'sshd.pid': buildFile('sshd:port=22', { owner: 'root' }) },
      { bootId: null },
    );

    const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

    expect(contentOf(result.lines)).toContain('hello world');
    expect(popSession).not.toHaveBeenCalled();
  });

  it('leaves a session alone while the box still carries the id it arrived on', async () => {
    const { env, popSession } = standingOn(
      { 'boot-id': bootIdFile('boot-9f2') },
      { bootId: 'boot-9f2' },
    );

    const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

    expect(contentOf(result.lines)).toContain('hello world');
    expect(popSession).not.toHaveBeenCalled();
  });

  // The FIRST reboot of any box is the case that hides. A session on a box that has
  // never gone down looked and found nothing, so the box GROWING a marker is the
  // entire signal that it went down under them. Nothing distinguishes that from any
  // later reboot except that the value it moved away from was the absence of one.
  it('evicts a session that was standing on the box before its very first reboot', async () => {
    const { env, popSession } = standingOn({ 'boot-id': bootIdFile('boot-9f2') }, { bootId: null });

    const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

    expect(result.lines).toEqual([errorLine(WENT_DOWN)]);
    expect(popSession).toHaveBeenCalled();
  });

  // A session that has not yet read the box it is standing on has nothing to compare
  // and is not evicted for it. The row is the authority either way: a client that
  // never looked still holds a row the reboot closed, so its writes are refused and
  // the only thing it gains by not looking is not being told.
  it('says nothing to a session that has not yet looked at the box', async () => {
    const { env, popSession } = standingOn({ 'boot-id': bootIdFile('boot-9f2') }, {});

    const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

    expect(contentOf(result.lines)).toContain('hello world');
    expect(popSession).not.toHaveBeenCalled();
  });

  // The shell resolves argv[0] to a binary and would otherwise discard the token. It is
  // carried so a command can name WHERE it ran from — the path a cross-player exploit
  // reports to the server. Each stage sees the word IT was invoked as, not the line's first.
  describe('argv0', () => {
    const argvProbe = (name: string, sink: { value?: string | undefined }): Command => ({
      ...baseFixture(name),
      execute: async (env) => {
        sink.value = env.argv0;
        return { kind: 'sync', lines: [], exitCode: 0 };
      },
    });

    it('carries the token a command was invoked as', async () => {
      const sink: { value?: string | undefined } = {};
      await runCommandLine(aliceEnv(), 'probe', new Map([['probe', argvProbe('probe', sink)]]));
      expect(sink.value).toBe('probe');
    });

    it('gives each pipeline stage the word it was invoked as, not the line’s first', async () => {
      const first: { value?: string | undefined } = {};
      const second: { value?: string | undefined } = {};
      await runCommandLine(
        aliceEnv(),
        'alpha | beta',
        new Map([
          ['alpha', argvProbe('alpha', first)],
          ['beta', argvProbe('beta', second)],
        ]),
      );
      expect(first.value).toBe('alpha');
      expect(second.value).toBe('beta');
    });
  });
});

describe('the text readers at the prompt', () => {
  const readerCommands: ReadonlyMap<string, Command> = new Map([
    ['cat', cat],
    ['grep', grep],
    ['head', head],
    ['tail', tail],
    ['wc', wc],
  ]);

  const run = (line: string) => runCommandLine(aliceEnv(), line, readerCommands);

  const printedText = (...contents: readonly string[]): CommandResult => ({
    kind: 'sync',
    lines: contents.map((content) => ({ kind: 'text', content })),
    exitCode: 0,
  });

  it('reads the end of what a pipe carried', async () => {
    expect(await run('cat notes.txt | tail -n 1')).toEqual(printedText('from alice'));
  });

  it('reads the start of what a pipe carried', async () => {
    expect(await run('cat notes.txt | head -n 1')).toEqual(printedText('hello world'));
  });

  it('counts the lines a filter kept', async () => {
    expect(await run('grep alice notes.txt | wc -l')).toEqual(printedText('1'));
  });

  it('counts matching lines with grep -c', async () => {
    expect(await run('grep -c o notes.txt')).toEqual(printedText('2'));
  });

  it.each([
    ['tail -1 notes.txt', 'from alice'],
    ['head -1 notes.txt', 'hello world'],
    ['tail -n1 notes.txt', 'from alice'],
    ['cat notes.txt | head -n1', 'hello world'],
  ])('takes the line count the short way people type it: %s', async (line, printed) => {
    expect(await run(line)).toEqual(printedText(printed));
  });

  it('counts a file the same whether it is named or piped', async () => {
    expect(await run('wc notes.txt')).toEqual(printedText('2 4 notes.txt'));
    expect(await run('cat notes.txt | wc')).toEqual(printedText('2 4'));
  });

  it('stacks wc -lw into -l -w', async () => {
    expect(await run('wc -lw notes.txt')).toEqual(printedText('2 4 notes.txt'));
  });

  it('hands the value after -n to the command, so -n -1 is a bad count, not a flag', async () => {
    expect(await run('tail -n -1 notes.txt')).toEqual({
      kind: 'sync',
      lines: [{ kind: 'error', content: "tail: invalid number of lines: '-1'" }],
      exitCode: 1,
    });
  });

  it.each([
    ['tail -f notes.txt', 'tail: unrecognized option: -f'],
    ['grep -5 alice notes.txt', 'grep: unrecognized option: -5'],
    ['wc -c notes.txt', 'wc: unrecognized option: -c'],
  ])('refuses %s as an option it does not have', async (line, error) => {
    expect(await run(line)).toEqual({
      kind: 'sync',
      lines: [{ kind: 'error', content: error }],
      exitCode: 2,
    });
  });
});

/**
 * A chain breaks where a hop goes down. When a box beneath the one the player is
 * standing on reboots, the server ends every session stacked above it — but the box
 * they are on never went down, so nothing on it can tell them. Two hops deep or
 * more, each line first asks the server which of this terminal's sessions are open.
 */
describe('a chain broken beneath the box the player is standing on', () => {
  const NOTES = buildDirectory({
    home: buildDirectory({
      alice: buildDirectory(
        { 'notes.txt': buildFile('hello world\n', { owner: 'alice' }) },
        { owner: 'alice' },
      ),
    }),
  });

  const base = mockSession({ id: 'seed-session', kind: 'su', machineId: asMachineId('skylab') });
  const leg = (id: string, host: string, over: Parameters<typeof mockSession>[0] = {}) =>
    mockSession({ id, kind: 'ssh', machineId: asMachineId(`${host}-cafef00d`), ...over });

  /** A terminal whose stack is `chain`, bottom first, standing on the last of it. */
  const standingAtTopOf = (
    chain: readonly ReturnType<typeof mockSession>[],
    openSessionIds: () => Promise<ReadonlySet<string> | null>,
  ) => {
    const popSession = vi.fn();
    const askServer = vi.fn(openSessionIds);
    const env = mockCommandEnv({
      session: chain.at(-1)!,
      hopChain: [base, ...chain.slice(0, -1)],
      popSession,
      chain: { openSessionIds: askServer },
      fs: mockFsViewFromTree(NOTES, { userType: 'root', cwd: asAbsPath('/home/alice') }),
    });
    return { env, popSession, askServer };
  };

  it('drops to the deepest surviving hop, closing each lost leg newest first', async () => {
    const chain = [leg('hop-a', 'web-01'), leg('hop-b', 'db-07'), leg('hop-c', 'mail-02')];
    const { env, popSession } = standingAtTopOf(chain, async () => new Set(['hop-a']));

    const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

    expect(result.lines).toEqual([
      errorLine('Connection to mail-02 closed by remote host.'),
      errorLine('Connection to db-07 closed by remote host.'),
    ]);
    expect(result.exitCode).toBe(1);
    expect(popSession).toHaveBeenCalledTimes(2);
  });

  // A chain is broken from its lowest lost leg up: a leg above it may still have an
  // open row (the cascade had not reached it yet), but it stands on nothing.
  it('drops every leg above the lowest one lost, even one still open', async () => {
    const chain = [leg('hop-a', 'web-01'), leg('hop-b', 'db-07'), leg('hop-c', 'mail-02')];
    const { env, popSession } = standingAtTopOf(chain, async () => new Set(['hop-a', 'hop-c']));

    const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

    expect(result.lines).toHaveLength(2);
    expect(popSession).toHaveBeenCalledTimes(2);
  });

  it('drops both legs of a two-hop chain when its first hop goes down', async () => {
    const chain = [leg('hop-a', 'web-01'), leg('hop-b', 'db-07')];
    const { env, popSession } = standingAtTopOf(chain, async () => new Set());

    const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

    expect(result.lines).toEqual([
      errorLine('Connection to db-07 closed by remote host.'),
      errorLine('Connection to web-01 closed by remote host.'),
    ]);
    expect(popSession).toHaveBeenCalledTimes(2);
  });

  it('names a host that has no name of its own by its whole id', async () => {
    const chain = [leg('hop-a', 'web-01'), mockSession({ id: 'hop-b', kind: 'ssh' })];
    const { env } = standingAtTopOf(chain, async () => new Set(['hop-a']));

    const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

    expect(result.lines).toEqual([errorLine('Connection to localhost closed by remote host.')]);
  });

  // `su` changes the user, not the box, so it opened no connection to close.
  it('drops a lost elevation without a line of its own', async () => {
    const chain = [
      leg('hop-a', 'web-01'),
      leg('hop-b', 'db-07'),
      leg('su-b', 'db-07', { kind: 'su' }),
    ];
    const { env, popSession } = standingAtTopOf(chain, async () => new Set(['hop-a']));

    const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

    expect(result.lines).toEqual([errorLine('Connection to db-07 closed by remote host.')]);
    expect(popSession).toHaveBeenCalledTimes(2);
  });

  it('runs the line when every leg is still open', async () => {
    const chain = [leg('hop-a', 'web-01'), leg('hop-b', 'db-07')];
    const { env, popSession } = standingAtTopOf(chain, async () => new Set(['hop-a', 'hop-b']));

    const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

    expect(contentOf(result.lines)).toContain('hello world');
    expect(popSession).not.toHaveBeenCalled();
  });

  // The rows are the authority; this is only how the player is told. A server that
  // could not be asked has told them nothing.
  it('runs the line when the server could not be asked', async () => {
    const chain = [leg('hop-a', 'web-01'), leg('hop-b', 'db-07')];
    const { env, popSession } = standingAtTopOf(chain, async () => null);

    const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

    expect(contentOf(result.lines)).toContain('hello world');
    expect(popSession).not.toHaveBeenCalled();
  });

  /**
   * One hop deep, a leg goes when either end of it leaves the network: the box the
   * shell stands on, when it is another player's and its owner disconnects, or the
   * player's own box beneath it, which takes every shell it opened with it. Neither
   * leaves a marker on the box the shell is on, so a shell on any box but the player's
   * own asks the server, however shallow.
   */
  describe('one hop deep', () => {
    const ESSID = 'BEAN-THERE-WIFI';
    const OWN_KEY = asPlayerKeyHex('a'.repeat(64));
    const THEIR_BOX = asMachineId(computeWorkstationId('skylab', 'b'.repeat(64)));
    const LAN = generateHomeLan(ESSID);
    const generatedHost = (kind: 'machine' | 'router') =>
      LAN.hosts.find((host) => host.kind === kind)!;
    const generatedId = (kind: 'machine' | 'router') =>
      asMachineId(resolveLanHostIdentity(generatedHost(kind), ESSID).machineId);

    /** A terminal one hop above the player's own login, standing on `over`'s box. */
    const oneHopOnto = (
      over: Parameters<typeof mockSession>[0],
      openSessionIds: () => Promise<ReadonlySet<string> | null>,
    ) => {
      const popSession = vi.fn();
      const askServer = vi.fn(openSessionIds);
      const env = mockCommandEnv({
        identity: mockIdentity({ publicKeyHex: OWN_KEY }),
        session: mockSession({ id: 'hop-a', kind: 'ssh', essid: ESSID, ...over }),
        hopChain: [base],
        popSession,
        chain: { openSessionIds: askServer },
        fs: mockFsViewFromTree(NOTES, { userType: 'root', cwd: asAbsPath('/home/alice') }),
      });
      return { env, popSession, askServer };
    };

    it("closes a shell on another player's box the server no longer holds open", async () => {
      const { env, popSession } = oneHopOnto({ machineId: THEIR_BOX }, async () => new Set());

      const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

      expect(result.lines).toEqual([errorLine('Connection to skylab closed by remote host.')]);
      expect(result.exitCode).toBe(1);
      expect(popSession).toHaveBeenCalledTimes(1);
    });

    it("runs the line on another player's box while the server holds the shell open", async () => {
      const { env, popSession } = oneHopOnto(
        { machineId: THEIR_BOX },
        async () => new Set(['hop-a']),
      );

      const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

      expect(contentOf(result.lines)).toContain('hello world');
      expect(popSession).not.toHaveBeenCalled();
    });

    // Neither can leave its network, but the player's own box can leave from under them.
    it.each([
      ['a box the network generates', 'machine' as const],
      ["the access point's gateway", 'router' as const],
    ])('closes a shell on %s the server no longer holds open', async (_box, kind) => {
      const { env, popSession } = oneHopOnto(
        { machineId: generatedId(kind) },
        async () => new Set(),
      );

      const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

      // Named as a scan of it shows it, never by the hash its id is made of.
      const name = generatedHost(kind).hostname;
      expect(result.lines).toEqual([errorLine(`Connection to ${name} closed by remote host.`)]);
      expect(popSession).toHaveBeenCalledTimes(1);
    });

    it('runs the line on a box the network generates while the server holds the shell open', async () => {
      const { env, popSession } = oneHopOnto(
        { machineId: generatedId('machine') },
        async () => new Set(['hop-a']),
      );

      const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

      expect(contentOf(result.lines)).toContain('hello world');
      expect(popSession).not.toHaveBeenCalled();
    });

    // Back home the long way round, through a hop that can still be lost beneath it.
    it("closes a shell on the player's own box reached through a lost hop", async () => {
      const ownBox = asMachineId(computeWorkstationId('rig', OWN_KEY));
      const popSession = vi.fn();
      const env = mockCommandEnv({
        identity: mockIdentity({ publicKeyHex: OWN_KEY }),
        session: mockSession({ id: 'back-home', kind: 'ssh', essid: ESSID, machineId: ownBox }),
        hopChain: [
          base,
          mockSession({ id: 'hop-a', kind: 'ssh', essid: ESSID, machineId: THEIR_BOX }),
        ],
        popSession,
        chain: { openSessionIds: async () => new Set() },
        fs: mockFsViewFromTree(NOTES, { userType: 'root', cwd: asAbsPath('/home/alice') }),
      });

      const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

      expect(result.lines).toEqual([
        errorLine('Connection to rig closed by remote host.'),
        errorLine('Connection to skylab closed by remote host.'),
      ]);
      expect(popSession).toHaveBeenCalledTimes(2);
    });

    // A command on the player's own box costs no request, elevated or not.
    it("asks nothing in a root shell on the player's own box", async () => {
      const { env, askServer } = oneHopOnto(
        { kind: 'su', essid: null, machineId: asMachineId(computeWorkstationId('rig', OWN_KEY)) },
        async () => new Set(),
      );

      const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

      expect(contentOf(result.lines)).toContain('hello world');
      expect(askServer).not.toHaveBeenCalled();
    });
  });

  /**
   * A shell the player opens on their own box from their own box — `su`, a `--local`
   * root shell, a login to localhost — is one the client answered itself, so the server
   * holds no row for it. It stands exactly as long as the leg beneath it does.
   */
  describe("a shell opened on the player's own box from the same box", () => {
    const ESSID = 'BEAN-THERE-WIFI';
    const OWN_KEY = asPlayerKeyHex('a'.repeat(64));
    const OWN_BOX = asMachineId(computeWorkstationId('rig', OWN_KEY));
    const THEIR_BOX = asMachineId(computeWorkstationId('skylab', 'b'.repeat(64)));
    const login = mockSession({ id: 'login', kind: 'su', essid: null, machineId: OWN_BOX });
    const atHome = (id: string, kind: 'su' | 'exploit' | 'ssh') =>
      mockSession({ id, kind, essid: null, machineId: OWN_BOX });

    const standingOn = (
      chain: readonly ReturnType<typeof mockSession>[],
      openSessionIds: () => Promise<ReadonlySet<string> | null>,
    ) => {
      const popSession = vi.fn();
      const askServer = vi.fn(openSessionIds);
      const env = mockCommandEnv({
        identity: mockIdentity({ publicKeyHex: OWN_KEY }),
        session: chain.at(-1)!,
        hopChain: [login, ...chain.slice(0, -1)],
        popSession,
        chain: { openSessionIds: askServer },
        fs: mockFsViewFromTree(NOTES, { userType: 'root', cwd: asAbsPath('/home/alice') }),
      });
      return { env, popSession, askServer };
    };

    it('keeps a --local root shell opened over su, and asks nothing', async () => {
      const chain = [atHome('su-kestrel', 'su'), atHome('exploit-local-su', 'exploit')];
      const { env, popSession, askServer } = standingOn(chain, async () => new Set());

      const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

      expect(contentOf(result.lines)).toContain('hello world');
      expect(popSession).not.toHaveBeenCalled();
      expect(askServer).not.toHaveBeenCalled();
    });

    it('keeps a su opened at home after coming back the long way round', async () => {
      const chain = [
        mockSession({ id: 'hop-a', kind: 'ssh', essid: ESSID, machineId: THEIR_BOX }),
        atHome('back-home', 'ssh'),
        atHome('su-root', 'su'),
      ];
      const { env, popSession } = standingOn(chain, async () => new Set(['hop-a', 'back-home']));

      const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

      expect(contentOf(result.lines)).toContain('hello world');
      expect(popSession).not.toHaveBeenCalled();
    });

    it('goes with the leg beneath it when that leg is lost', async () => {
      const chain = [
        mockSession({ id: 'hop-a', kind: 'ssh', essid: ESSID, machineId: THEIR_BOX }),
        atHome('back-home', 'ssh'),
        atHome('su-root', 'su'),
      ];
      const { env, popSession } = standingOn(chain, async () => new Set(['hop-a']));

      const result = expectSync(await runCommandLine(env, 'cat notes.txt', commands));

      expect(result.lines).toEqual([errorLine('Connection to rig closed by remote host.')]);
      expect(popSession).toHaveBeenCalledTimes(2);
    });
  });
});

describe('a program that cannot start', () => {
  const TOOL = { read: ['root', 'user', 'guest'], write: ['root'], execute: ['root', 'user'] } as const;
  const ROOT_ONLY = { read: ['root', 'user', 'guest'], write: ['root'], execute: ['root'] } as const;

  /** A user's shell in /tmp on a box holding only what `tree` puts there. */
  const boxWith = (
    tree: Parameters<typeof buildDirectory>[0],
    overrides: Partial<CommandEnv> = {},
  ): CommandEnv =>
    mockCommandEnv({
      fs: mockFsViewFromTree(buildDirectory({ tmp: buildDirectory({}), ...tree }), {
        userType: 'user',
        cwd: asAbsPath('/tmp'),
      }),
      ...overrides,
    });

  const runOn = (env: CommandEnv, line: string) =>
    runCommandLine(env, line, commandRegistry, carriedCommandRegistry);

  const refusal = (content: string, exitCode: number): CommandResult => ({
    kind: 'sync',
    lines: [{ kind: 'error', content }],
    exitCode,
  });

  it('is reported as not installed, whatever flags it was typed with', async () => {
    expect(await runOn(boxWith({}), 'gpg --version')).toEqual(
      refusal('bash: gpg: command not found. Install with: apt install gpg', 127),
    );
  });

  it('is reported as forbidden to a tier that may not run it, whatever flags it was typed with', async () => {
    const env = boxWith({
      bin: buildDirectory({ reboot: buildFile('', { owner: 'root', perms: ROOT_ONLY }) }),
    });

    expect(await runOn(env, 'reboot --now')).toEqual(
      refusal('bash: reboot: Permission denied', 126),
    );
  });

  it('is reported by the library it lacks, whatever flags it was typed with', async () => {
    const env = boxWith({
      bin: buildDirectory({ grep: buildFile('', { owner: 'root', perms: TOOL }) }),
    });

    expect(await runOn(env, 'grep -z x')).toEqual(
      refusal(
        'grep: error while loading shared libraries: libpcre.so: cannot open shared object file: No such file or directory',
        127,
      ),
    );
  });

  it('is reported as not installed before it can ask for a terminal', async () => {
    const env = boxWith({}, { session: mockSession({ userType: 'user', kind: 'nc' }) });

    expect(await runOn(env, 'lynx http://10.0.0.5')).toEqual(
      refusal('bash: lynx: command not found. Install with: apt install lynx', 127),
    );
  });

  it('stops a pipeline before an earlier stage has run', async () => {
    const write = vi.fn<PatchApi['write']>(async () => ({ ok: true }));
    const env = boxWith(
      { bin: buildDirectory({ touch: buildFile('', { owner: 'root', perms: TOOL }) }) },
      { patches: mockPatchApi({ write }) },
    );

    expect(await runOn(env, 'touch made.txt | gpg')).toEqual(
      refusal('bash: gpg: command not found. Install with: apt install gpg', 127),
    );
    expect(write).not.toHaveBeenCalled();
  });

  it('still answers a bad flag itself once it can start, its library carried in beside it', async () => {
    const env = boxWith({
      tmp: buildDirectory({
        grep: buildFile(binaryStub('grep'), { owner: 'root', perms: TOOL }),
        'libpcre.so': buildFile(binaryStub('libpcre.so'), { owner: 'root', perms: TOOL }),
      }),
    });

    expect(await runOn(env, './grep -z x')).toEqual(refusal('grep: unrecognized option: -z', 2));
  });
});
