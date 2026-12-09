/**
 * The game's page in a real browser: the one `Terminal` the server plays through.
 *
 * Every player is a persistent browser profile. The game keeps a player's identity
 * in `localStorage`, so the profile's folder IS the player, and the browser has to be
 * closed cleanly for that storage to reach the disk.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import type { NewGameForm, Terminal } from './player.js';
import { readTerminal, type TerminalReading } from './readTerminal.js';
import { agentUserAgent, contractProblem, type Options } from './startup.js';

/** How long the page is given to load and show its contract before the server gives up. */
const CONTRACT_WAIT_MS = 30_000;

/** What a read returns while the page is between documents (a new game reloads it). */
const NOT_SHOWING: TerminalReading = {
  contract: null,
  state: null,
  screen: 0,
  prompt: null,
  lines: null,
  text: null,
  status: null,
};

export type OpenGame = {
  readonly terminal: Terminal;
  readonly close: () => Promise<void>;
};

export const profileFolder = (profile: string): string =>
  join(homedir(), '.jshack-mcp', 'profiles', profile);

const read = async (page: Page): Promise<TerminalReading> => {
  try {
    return await page.evaluate(readTerminal);
  } catch {
    // The page navigated under the read. The next poll reads the new document.
    return NOT_SHOWING;
  }
};

const waitForContract = async (page: Page): Promise<string | null> => {
  try {
    await page.waitForSelector('[data-terminal-contract]', { timeout: CONTRACT_WAIT_MS });
  } catch {
    return null;
  }
  return (await read(page)).contract;
};

const terminalOf = (page: Page): Terminal => ({
  read: () => read(page),
  typeLine: async (line) => {
    const input = page.getByLabel('terminal input');
    await input.fill(line);
    await input.press('Enter');
  },
  startNewGame: async (form: NewGameForm) => {
    const menu = page.getByRole('button', { name: /new game/i });
    if (await menu.isVisible()) await menu.click();
    await page.fill('#intro-workstation', form.workstation);
    await page.fill('#intro-username', form.username);
    await page.fill('#intro-password', form.rootPassword);
    await page.fill('#intro-confirm', form.rootPassword);
    await page.getByRole('button', { name: /start/i }).click();
  },
  press: async (presses) => {
    for (const press of presses) {
      if (press.kind === 'press') await page.keyboard.press(press.key);
      else await page.keyboard.type(press.text);
    }
  },
  fillEditor: async (content) => {
    await page.getByLabel('editor', { exact: true }).fill(content);
  },
});

/** Open the game in the profile's browser, refusing a page this server cannot read. */
export const openGame = async (
  options: Options,
  version: string,
): Promise<
  { readonly ok: true; readonly game: OpenGame } | { readonly ok: false; readonly problem: string }
> => {
  const context: BrowserContext = await chromium.launchPersistentContext(
    profileFolder(options.profile),
    { headless: !options.headed },
  );
  const page = context.pages()[0] ?? (await context.newPage());
  // Set before the first request, so the game's own API calls carry it too.
  const session = await context.newCDPSession(page);
  const browserAgent = await page.evaluate(() => navigator.userAgent);
  await session.send('Network.setUserAgentOverride', {
    userAgent: agentUserAgent(browserAgent, version),
  });
  await page.goto(options.url);
  const problem = contractProblem(await waitForContract(page), options.url);
  if (problem !== null) {
    await context.close();
    return { ok: false, problem };
  }
  return { ok: true, game: { terminal: terminalOf(page), close: () => context.close() } };
};
