#!/usr/bin/env node
/**
 * jshack-mcp: play JSHACK.ME from an MCP client. Opens the game in a browser of its
 * own, one player per profile, and offers the terminal as five tools over stdio.
 */

import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { openGame } from './browser.js';
import { createPlayer, renderOutcome, type Outcome } from './player.js';
import { parseArgs } from './startup.js';

const { version } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf-8'),
) as { version: string };

const STATES =
  'The terminal is in one state at a time: start (the new-game form), booting, halted ' +
  '(the box cannot boot), ready (the shell waits for a line), busy (a command is ' +
  'running, or a full-screen program waits on the server), question (a command waits for an answer, such as the Password: su asks), ' +
  'editor (nano, or a mail being written), browser (lynx) or card (the author card).';

const asToolResult = (outcome: Outcome) => {
  const { isError, text } = renderOutcome(outcome);
  return { isError, content: [{ type: 'text' as const, text }] };
};

const main = async (): Promise<void> => {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed.ok) {
    process.stderr.write(`jshack-mcp: ${parsed.problem}\n`);
    process.exit(2);
  }
  const opened = await openGame(parsed.options, version);
  if (!opened.ok) {
    process.stderr.write(`jshack-mcp: ${opened.problem}\n`);
    process.exit(1);
  }
  const { game } = opened;
  const player = createPlayer({
    terminal: game.terminal,
    clock: {
      now: () => Date.now(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    },
  });

  const server = new McpServer({ name: 'jshack-mcp', version });

  server.registerTool(
    'new_game',
    {
      description:
        'Start a new player on the start screen: names the workstation and the user, and ' +
        'sets the root password. Replies once the box has booted, with the boot. ' +
        'Never use a real password. ' +
        STATES,
      inputSchema: {
        workstation: z.string().describe('Hostname: lowercase letters, digits and hyphens'),
        username: z.string().describe('Starts with a lowercase letter; not a system name'),
        rootPassword: z.string().describe('At least 4 characters; made up'),
      },
    },
    async (form) => asToolResult(await player.newGame(form)),
  );

  server.registerTool(
    'run',
    {
      description:
        'Type one line into the terminal and press Enter: a shell command, or the answer ' +
        'to a question. Replies with what it printed once the terminal waits again, or ' +
        'after 60 seconds with what printed so far (then call screen). ' +
        STATES,
      inputSchema: { line: z.string().describe('The line to type') },
    },
    async ({ line }) => asToolResult(await player.run(line)),
  );

  server.registerTool(
    'screen',
    {
      description:
        'Read the terminal without typing: lines printed since the last reply, or the ' +
        'screen of whatever holds it (nano, lynx, the boot). ' +
        STATES,
    },
    async () => asToolResult(await player.screen()),
  );

  server.registerTool(
    'keys',
    {
      description:
        'Press keys in order: for nano, lynx and the author card, and for keys a line ' +
        'cannot carry. Each entry is a key name (Enter, Escape, Tab, Backspace, ArrowUp, ' +
        'ArrowDown, ArrowLeft, ArrowRight, Ctrl-C, Ctrl-L, Ctrl-O, Ctrl-X) or text, typed ' +
        'one key at a time. In lynx, ["3", "Enter"] follows link 3, the arrows and Tab ' +
        'move between links and fields, and "q" quits; Ctrl-C stops a running command. ' +
        'Replies with the screen once it holds still. ' +
        STATES,
      inputSchema: {
        keys: z.array(z.string()).describe('Key names or text, pressed in this order'),
      },
    },
    async ({ keys }) => asToolResult(await player.keys(keys)),
  );

  server.registerTool(
    'editor_save',
    {
      description:
        'In the editor (nano, or a mail being written): replace everything it holds with ' +
        'content, write it out and leave. A mail is sent this way. Replies with the ' +
        "editor's report on the write, then what the shell printed. If the editor asks whether " +
        'to overwrite a file changed since it was opened, it stays open with the question ' +
        'as the prompt: answer with keys ["y"] or ["n"], then leave with keys ["Ctrl-X"]. ' +
        STATES,
      inputSchema: { content: z.string().describe('Everything the file or mail is to hold') },
    },
    async ({ content }) => asToolResult(await player.editorSave(content)),
  );

  // The profile's storage reaches the disk only when the browser closes cleanly, and it
  // holds the player's identity.
  let closing = false;
  const shutDown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    await game.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutDown());
  process.on('SIGTERM', () => void shutDown());
  process.stdin.on('close', () => void shutDown());

  await server.connect(new StdioServerTransport());
};

void main();
