// Wire-check for jshack-mcp: the BUILT server (`mcp/dist/server.js`) driven over stdio
// the way an MCP client drives it, against a running `vercel dev`. A fresh profile
// starts a player, runs shell commands, answers su's question, opens nano, and comes
// back to the same player on a second start. A page with no terminal contract is
// refused, and the request that opened it carried the server's user-agent.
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
    return key;
  } finally {
    await client.close();
  }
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
