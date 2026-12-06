import { describe, expect, it } from 'vitest';
import { echo } from './echo.js';
import { formatCommandList, help } from './help.js';
import { mail } from './mail.js';
import { msfconsole } from './msfconsole.js';
import type { Command, TerminalLine } from './types.js';
import { mockCommandEnv } from '../../test/factories/commandEnv.js';

const NO_FLAGS = new Map<string, string | true>();

/** Minimal Command fixture — the formatter only reads name/description/
 *  category/manual, so `execute` is a no-op stub. */
const buildCommand = (
  overrides: Partial<Command> & Pick<Command, 'name' | 'category'>,
): Command => ({
  description: `desc for ${overrides.name}`,
  tier: 'guest',
  availability: { kind: 'any-machine' },
  execute: async () => ({ kind: 'sync', lines: [], exitCode: 0 }),
  ...overrides,
});

const contentsOf = (lines: readonly TerminalLine[]): readonly string[] =>
  lines.map((line) => line.content);

describe('formatCommandList', () => {
  it('groups commands under their category label, General before Filesystem', () => {
    const contents = contentsOf(
      formatCommandList([
        buildCommand({ name: 'ls', category: 'filesystem' }),
        buildCommand({ name: 'echo', category: 'general' }),
      ]),
    );

    const generalHeader = contents.indexOf(' General');
    const filesystemHeader = contents.indexOf(' Filesystem');
    const echoRow = contents.findIndex((line) => line.includes('echo'));
    const lsRow = contents.findIndex((line) => line.includes('ls'));

    expect(generalHeader).toBeGreaterThanOrEqual(0);
    expect(filesystemHeader).toBeGreaterThan(generalHeader);
    // echo sits under General; ls sits under Filesystem
    expect(echoRow).toBeGreaterThan(generalHeader);
    expect(echoRow).toBeLessThan(filesystemHeader);
    expect(lsRow).toBeGreaterThan(filesystemHeader);
  });

  it('omits headers for categories that have no commands', () => {
    const contents = contentsOf(
      formatCommandList([buildCommand({ name: 'echo', category: 'general' })]),
    );

    expect(contents).toContain(' General');
    expect(contents).not.toContain(' Filesystem');
    expect(contents).not.toContain(' Mission');
    expect(contents).not.toContain(' Network');
    expect(contents).not.toContain(' WiFi');
  });

  it('sorts commands alphabetically within a section', () => {
    const contents = contentsOf(
      formatCommandList([
        buildCommand({ name: 'zebra', category: 'general' }),
        buildCommand({ name: 'alpha', category: 'general' }),
      ]),
    );

    const alphaRow = contents.findIndex((line) => line.includes('alpha'));
    const zebraRow = contents.findIndex((line) => line.includes('zebra'));

    expect(alphaRow).toBeGreaterThanOrEqual(0);
    expect(alphaRow).toBeLessThan(zebraRow);
  });

  it('shows the manual synopsis, falls back to the name, and aligns descriptions to a shared width', () => {
    const contents = contentsOf(
      formatCommandList([
        buildCommand({
          name: 'a',
          category: 'general',
          manual: { synopsis: 'a [long-synopsis]', description: 'ignored' },
        }),
        buildCommand({ name: 'bb', category: 'general' }), // no manual → name is the synopsis
      ]),
    );

    const rowWithSynopsis = contents.find((line) => line.includes('long-synopsis'));
    const rowWithFallback = contents.find((line) => line.includes('desc for bb'));

    expect(rowWithSynopsis).toBeDefined();
    expect(rowWithFallback).toBeDefined();
    if (rowWithSynopsis === undefined || rowWithFallback === undefined) return;

    // fallback: the manual-less command shows its name as the synopsis
    expect(rowWithFallback.trimStart().startsWith('bb')).toBe(true);
    // shared padding width: both rows' descriptions start at the same column,
    // and it is wide enough to clear the longest synopsis ('a [long-synopsis]')
    expect(rowWithSynopsis.indexOf('desc for a')).toBe(rowWithFallback.indexOf('desc for bb'));
    expect(rowWithFallback.indexOf('desc for bb')).toBeGreaterThan('a [long-synopsis]'.length);
  });

  it('renders the exact section layout a player sees (one populated category)', () => {
    // Golden layout contract: leading blank, header, an underline rule (dim)
    // spanning the synopsis column plus the gutter, the padded command row,
    // a trailing blank, and the dim footer. Pins the line `kind`s, the blank
    // lines, the rule width, and proves empty categories contribute NOTHING
    // (no stray lines from the other four categories' empty branch).
    const lines = formatCommandList([buildCommand({ name: 'echo', category: 'general' })]);

    expect(lines).toEqual([
      { kind: 'text', content: '' },
      { kind: 'text', content: ' General' },
      { kind: 'dim', content: ` ${'─'.repeat(48)}` }, // synopsis width 4 ('echo') + 44 gutter
      { kind: 'text', content: '   echo  desc for echo' },
      { kind: 'text', content: '' },
      { kind: 'dim', content: ' Use man <command> for detailed help.' },
    ]);
  });

  it('shows only the first line of a synopsis written over two', () => {
    const lines = formatCommandList([
      buildCommand({
        name: 'tool',
        category: 'general',
        manual: { synopsis: 'tool <host>\n     tool --local <cmd>', description: 'ignored' },
      }),
    ]);

    expect(contentsOf(lines)).toContain('   tool <host>  desc for tool');
    expect(contentsOf(lines).join('\n')).not.toContain('--local');
  });

  // Forty characters is where a synopsis stops being a reminder and starts being
  // the manual; the whole of it is one `man` away.
  it.each([
    ['shows a synopsis of exactly forty characters whole', 'x'.repeat(40), 'x'.repeat(40)],
    [
      'cuts a synopsis of forty-one characters to forty, the last an ellipsis',
      'y'.repeat(41),
      `${'y'.repeat(39)}…`,
    ],
    ['cuts a long synopsis to the same forty', 'z'.repeat(130), `${'z'.repeat(39)}…`],
  ])('%s', (_title, synopsis, shown) => {
    const lines = formatCommandList([
      buildCommand({
        name: 'tool',
        category: 'general',
        manual: { synopsis, description: 'ignored' },
      }),
    ]);

    expect(lines).toEqual([
      { kind: 'text', content: '' },
      { kind: 'text', content: ' General' },
      { kind: 'dim', content: ` ${'─'.repeat(shown.length + 44)}` },
      { kind: 'text', content: `   ${shown}  desc for tool` },
      { kind: 'text', content: '' },
      { kind: 'dim', content: ' Use man <command> for detailed help.' },
    ]);
  });

  it('lines descriptions up past the cut synopsis, not past the whole of it', () => {
    const contents = contentsOf(
      formatCommandList([
        buildCommand({
          name: 'long',
          category: 'general',
          manual: { synopsis: 'w'.repeat(130), description: 'ignored' },
        }),
        buildCommand({ name: 'ab', category: 'general' }),
      ]),
    );

    expect(contents).toContain(`   ab${' '.repeat(38)}  desc for ab`);
  });

  it('ends with the man hint footer', () => {
    const lines = formatCommandList([buildCommand({ name: 'echo', category: 'general' })]);
    const last = lines[lines.length - 1];

    expect(last.content).toBe(' Use man <command> for detailed help.');
  });
});

describe('help', () => {
  it('returns the live registry as a sectioned sync listing, exit 0, including itself', async () => {
    const result = await help.execute(mockCommandEnv(), [], NO_FLAGS);

    expect(result.kind).toBe('sync');
    if (result.kind !== 'sync') return;
    expect(result.exitCode).toBe(0);

    const contents = contentsOf(result.lines);
    expect(contents).toContain(' General');
    expect(contents).toContain(' Filesystem');
    // help lists itself (general) and a filesystem command
    expect(contents.some((line) => line.includes('help'))).toBe(true);
    expect(contents.some((line) => line.includes('ls'))).toBe(true);
  });

  it('files the terminal commands under General and whoami under Filesystem', async () => {
    const result = await help.execute(mockCommandEnv(), [], NO_FLAGS);
    if (result.kind !== 'sync') throw new Error('help answers synchronously');
    const contents = contentsOf(result.lines);

    const rowOf = (name: string) => contents.findIndex((line) => line.startsWith(`   ${name} `));
    const general = contents.indexOf(' General');
    const filesystem = contents.indexOf(' Filesystem');

    // Clearing and colouring the terminal are things the SHELL does, wherever
    // you are standing; asking who you are is a question about the box.
    expect(rowOf('clear')).toBeGreaterThan(general);
    expect(rowOf('clear')).toBeLessThan(filesystem);
    expect(rowOf('theme')).toBeGreaterThan(general);
    expect(rowOf('theme')).toBeLessThan(filesystem);
    expect(rowOf('effects')).toBeGreaterThan(general);
    expect(rowOf('effects')).toBeLessThan(filesystem);
    expect(rowOf('whoami')).toBeGreaterThan(filesystem);
    // Searching a box and reading what is on it are questions about the box
    // too — they belong with `ls` and `cat`, not with the shell's own controls.
    expect(rowOf('find')).toBeGreaterThan(filesystem);
    expect(rowOf('strings')).toBeGreaterThan(filesystem);
    expect(rowOf('chmod')).toBeGreaterThan(filesystem);
    // Encrypting a file is a thing done TO a file, whatever it protects it from.
    expect(rowOf('gpg')).toBeGreaterThan(filesystem);
  });

  it("starts every description in one column, mail's and msfconsole's included", async () => {
    const result = await help.execute(mockCommandEnv(), [], NO_FLAGS);
    if (result.kind !== 'sync') throw new Error('help answers synchronously');
    const contents = contentsOf(result.lines);

    expect(contents).toContain(`   mail [read <n>] | send <to> <subject> […  ${mail.description}`);
    expect(contents).toContain(
      `   ${'msfconsole <host> <port> [path | local:remote]'.slice(0, 39)}…  ${msfconsole.description}`,
    );
    expect(contents).toContain(`   ${'echo [arg...]'.padEnd(40)}  ${echo.description}`);
    expect(contents.join('\n')).not.toContain('--local <command>');
  });

  // Four of the five things a wallet will do are a message to the ledger, so it
  // sits with the tools that talk to something else rather than with the files.
  it('files wallet under Network, saying what it is for', async () => {
    const result = await help.execute(mockCommandEnv(), [], NO_FLAGS);
    if (result.kind !== 'sync') throw new Error('help answers synchronously');
    const contents = contentsOf(result.lines);

    const walletRow = contents.findIndex((line) => line.startsWith('   wallet '));
    expect(walletRow).toBeGreaterThan(contents.indexOf(' Network'));
    expect(walletRow).toBeLessThan(contents.indexOf(' WiFi'));
    expect(contents[walletRow]).toContain('Hold and send JSC');
  });
});
