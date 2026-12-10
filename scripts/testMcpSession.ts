// Wire-check for jshack-mcp: the BUILT server (`mcp/dist/server.js`) driven over stdio
// the way an MCP client drives it, against a running `vercel dev`. A fresh profile
// starts a player, runs shell commands, answers su's question, writes a file through
// nano, cracks and joins a network, signs up for a mailbox through a lynx form, mails
// itself through the editor, stops a ping with Ctrl-C, and comes back to the same
// player on a second start. A page with no terminal contract is refused, and the
// request that opened it carried the server's user-agent.
//
// Usage (with v2 supabase + vercel dev running, after `npm run build -w mcp` and
// `npx playwright install chromium`):
//   npx tsx scripts/testMcpSession.ts
//
// Exits 0 when all checks pass, 1 on failure.

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const GAME = process.env.GAME_URL ?? 'http://localhost:3100';
const SERVER = join('mcp', 'dist', 'server.js');
const PROFILE = `wirecheck-${Date.now()}`;
const PROFILE_FOLDER = join(homedir(), '.jshack-mcp', 'profiles', PROFILE);

const results: { readonly pass: boolean }[] = [];
const check = (name: string, pass: boolean, detail: string) => {
  results.push({ pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  —  ${detail}`);
};

/** The text of a tool's reply, and whether it was an error. */
const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as readonly { type: string; text?: string }[];
  return {
    text: content.map((part) => part.text ?? '').join('\n'),
    isError: result.isError === true,
  };
};

const lastLine = (text: string): string => text.split('\n').at(-1) ?? '';

const connect = async (): Promise<Client> => {
  const client = new Client({ name: 'wirecheck', version: '0.0.0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [SERVER, '--url', GAME, '--profile', PROFILE],
      stderr: 'inherit',
    }),
  );
  return client;
};

/** Read the screen until the terminal is at its prompt (a reload boots again first). */
const untilReady = async (client: Client): Promise<string> => {
  for (let i = 0; i < 60; i++) {
    const { text } = await call(client, 'screen');
    if (lastLine(text).startsWith('[ready]')) return text;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return '(never ready)';
};

const firstSession = async (): Promise<string> => {
  const client = await connect();
  try {
    const started = await call(client, 'new_game', {
      workstation: 'wirebox',
      username: 'probe',
      rootPassword: 'hunter2',
    });
    check(
      'new_game boots a fresh profile to the prompt',
      lastLine(started.text) === '[ready] probe@wirebox:/home/probe$',
      lastLine(started.text),
    );
    check(
      'new_game replies with the boot',
      started.text.includes('wirebox login: probe'),
      'login line',
    );

    const again = await call(client, 'new_game', {
      workstation: 'wirebox',
      username: 'probe',
      rootPassword: 'hunter2',
    });
    check(
      'new_game refuses once a game is running',
      again.isError && again.text.includes('the terminal is ready'),
      again.text,
    );

    const help = await call(client, 'run', { line: 'help' });
    check(
      'run returns what a command printed',
      help.text.split('\n').length > 20 && help.text.includes('probe@wirebox:/home/probe$ help'),
      `${help.text.split('\n').length} lines`,
    );

    const identity = await call(client, 'run', { line: 'identity' });
    const key = /Identity: (ed25519:[0-9a-f]{64})/.exec(identity.text)?.[1] ?? '';
    check('run reads the player key', key !== '', key);

    const asked = await call(client, 'run', { line: 'su' });
    check(
      'run stops at a question',
      lastLine(asked.text) === '[question] Password:',
      lastLine(asked.text),
    );

    const root = await call(client, 'run', { line: 'hunter2' });
    check(
      'run answers the question',
      lastLine(root.text) === '[ready] root@wirebox:/root#',
      lastLine(root.text),
    );

    const nano = await call(client, 'run', { line: 'nano /tmp/wire' });
    check(
      'run stops when nano takes the screen',
      lastLine(nano.text) === '[editor]',
      lastLine(nano.text),
    );
    check('the screen is nano', nano.text.includes('GNU nano'), 'GNU nano');

    const refused = await call(client, 'run', { line: 'pwd' });
    check(
      'run refuses while nano holds the screen',
      refused.isError && refused.text.includes('it is editor'),
      refused.text,
    );

    await writesThroughTheEditor(client);
    const gateway = await joinsANetwork(client);
    await mailsItselfThroughLynxAndTheEditor(client);
    await stopsACommandWithCtrlC(client, gateway);
    return key;
  } finally {
    await client.close();
  }
};

/** nano is open on /tmp/wire, as root. */
const writesThroughTheEditor = async (client: Client) => {
  const saved = await call(client, 'editor_save', { content: 'hello' });
  check(
    'editor_save writes the file and leaves, with the write-out',
    lastLine(saved.text) === '[ready] root@wirebox:/root#' &&
      saved.text.includes('[ Wrote 1 lines ]'),
    saved.text.replaceAll('\n', ' | '),
  );
  const cat = await call(client, 'run', { line: 'cat /tmp/wire' });
  check('the file holds what was saved', cat.text.split('\n').includes('hello'), 'hello');

  const outside = await call(client, 'editor_save', { content: 'x' });
  check(
    'editor_save refuses outside the editor',
    outside.isError && outside.text.includes('the terminal is ready'),
    outside.text,
  );

  await call(client, 'run', { line: 'nano /tmp/wire' });
  const shown = await call(client, 'screen');
  check(
    "screen shows the editor's buffer",
    /GNU nano · \/tmp\/wire\nhello\n/.test(shown.text),
    shown.text.replaceAll('\n', ' | '),
  );
  const left = await call(client, 'keys', { keys: ['Ctrl-X'] });
  check(
    'keys leaves the editor with Ctrl-X',
    lastLine(left.text).startsWith('[ready]'),
    lastLine(left.text),
  );

  const unknown = await call(client, 'keys', { keys: ['Ctrl-Z'] });
  check(
    'keys refuses a chord it does not know',
    unknown.isError && unknown.text.includes('"Ctrl-Z"'),
    unknown.text,
  );
};

/** Crack a network of the first scan and join it, as an agent would. Returns its gateway. */
const joinsANetwork = async (client: Client): Promise<string> => {
  await call(client, 'run', { line: 'airmon-ng start wlan0' });
  const scan = await call(client, 'run', { line: 'airodump-ng' });
  const rows = scan.text
    .split('\n')
    .map((line) => /^([0-9A-F:]{17})\s+-?\d+\s+\d+\s+WPA2\s+(\S+)$/.exec(line))
    .filter((row) => row !== null && row[2] !== '<hidden>');
  let joined: { essid: string; password: string } | null = null;
  for (const row of rows) {
    const cracked = await call(client, 'run', { line: `aircrack-ng ${row?.[1]}` });
    const password = /KEY FOUND! \[ (\S+) \]/.exec(cracked.text)?.[1];
    if (password !== undefined && row?.[2] !== undefined) {
      joined = { essid: row[2], password };
      break;
    }
  }
  await call(client, 'run', { line: 'airmon-ng stop wlan0' });
  const connected = await call(client, 'run', {
    line: `nmcli connect ${joined?.essid} ${joined?.password}`,
  });
  const address = /assigned (\d+\.\d+\.\d+)\.\d+/.exec(connected.text)?.[1];
  check('run cracks and joins a network', address !== undefined, `${joined?.essid}: ${address}`);
  return `${address}.1`;
};

const mailsItselfThroughLynxAndTheEditor = async (client: Client) => {
  const handle = `probe${Date.now() % 1_000_000}`;
  await call(client, 'run', { line: 'apt install lynx' });
  await call(client, 'run', { line: 'apt install mailutils' });

  const page = await call(client, 'run', { line: 'lynx emailit.io' });
  check(
    'run stops when lynx takes the screen, with the page',
    lastLine(page.text) === '[browser]' && page.text.includes('Sign up'),
    lastLine(page.text),
  );
  const signedUp = await call(client, 'keys', { keys: [handle, 'Tab', 'pw1234', 'Enter'] });
  check(
    'keys fills and sends a form in lynx',
    signedUp.text.includes(`Welcome, ${handle}@emailit.io`),
    signedUp.text.split('\n')[1] ?? '',
  );
  const followed = await call(client, 'keys', { keys: ['1', 'Enter'] });
  check(
    'keys follows a link by its number',
    followed.text.startsWith('http://emailit.io/\n'),
    followed.text.split('\n')[0] ?? '',
  );
  // The page opens typing into its first field, so q would be typed: leave the field first.
  const quit = await call(client, 'keys', { keys: ['Escape', 'q'] });
  check('keys quits lynx', lastLine(quit.text).startsWith('[ready]'), lastLine(quit.text));

  await call(client, 'run', { line: 'mail login' });
  await call(client, 'run', { line: `${handle}@emailit.io` });
  await call(client, 'run', { line: 'pw1234' });
  const composing = await call(client, 'run', { line: `mail send ${handle}@emailit.io wirecheck` });
  check(
    'mail send opens the editor',
    lastLine(composing.text) === '[editor]',
    lastLine(composing.text),
  );
  const sent = await call(client, 'editor_save', { content: 'hello from the wire' });
  check(
    'editor_save sends the mail',
    lastLine(sent.text).startsWith('[ready]'),
    lastLine(sent.text),
  );
  // The write-out's own report comes before anything has gone, so the reply must
  // carry the send's line for an agent to know the mail left.
  const sentLines = sent.text.split('\n');
  check(
    'editor_save says who the mail went to',
    sentLines.includes(`Sent to ${handle}@emailit.io.`),
    sent.text,
  );
  check(
    'editor_save reports the write-out before the send',
    sentLines[0] === '[ Wrote 1 lines ]' && sentLines.indexOf(`Sent to ${handle}@emailit.io.`) > 0,
    sent.text,
  );
  const inbox = await call(client, 'run', { line: 'mail' });
  check(
    'the mail arrived',
    inbox.text
      .split('\n')
      .some((line) => line.includes(`${handle}@emailit.io`) && line.endsWith('wirecheck')),
    'inbox line',
  );
};

const stopsACommandWithCtrlC = async (client: Client, gateway: string) => {
  const running = await call(client, 'keys', { keys: [`ping -c 100 ${gateway}`, 'Enter'] });
  check(
    'keys replies busy on a command still running',
    lastLine(running.text) === '[busy]',
    lastLine(running.text),
  );
  const stopped = await call(client, 'keys', { keys: ['Ctrl-C'] });
  check(
    'keys stops it with Ctrl-C',
    lastLine(stopped.text).startsWith('[ready]') && stopped.text.includes('^C'),
    stopped.text.replaceAll('\n', ' | '),
  );
};

const secondSession = async (key: string) => {
  const client = await connect();
  try {
    const booted = await untilReady(client);
    check(
      'a second start comes back to the prompt',
      lastLine(booted).startsWith('[ready]'),
      lastLine(booted),
    );
    const identity = await call(client, 'run', { line: 'identity' });
    check('it is the same player', key !== '' && identity.text.includes(key), key);
  } finally {
    await client.close();
  }
};

/** A page that is not the game, which records the user-agent that asked for it. */
const refusesAPageWithNoContract = async () => {
  let agent = '';
  const page = createServer((request, response) => {
    agent = request.headers['user-agent'] ?? '';
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end('<!doctype html><title>not the game</title><p>hello</p>');
  });
  await new Promise<void>((resolve) => page.listen(0, resolve));
  const address = page.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const url = `http://localhost:${port}/`;

  const child = spawn(process.execPath, [SERVER, '--url', url, '--profile', PROFILE], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const code = await new Promise<number | null>((resolve) => child.on('exit', resolve));
  page.close();

  check(
    'a page with no contract is refused at start',
    code === 1 && stderr.includes(`${url} carries no terminal contract`),
    `exit ${code}: ${stderr.trim()}`,
  );
  check(
    'the browser names the server in its user-agent',
    /jshack-mcp\/\d+\.\d+\.\d+$/.test(agent),
    agent,
  );
};

const main = async () => {
  try {
    const key = await firstSession();
    await secondSession(key);
    await refusesAPageWithNoContract();
  } finally {
    await rm(PROFILE_FOLDER, { recursive: true, force: true });
  }
  const failed = results.filter((result) => !result.pass).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed === 0 ? 0 : 1);
};

void main();
