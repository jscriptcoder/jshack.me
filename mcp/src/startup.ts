/**
 * What the server is started with, and whether the page it opens is one it can read.
 */

export type Options = {
  readonly profile: string;
  readonly url: string;
  readonly headed: boolean;
};

/** The version of the page's markup this server reads (`data-terminal-contract`). */
export const TERMINAL_CONTRACT = '1';

const DEFAULTS: Options = { profile: 'default', url: 'https://jshack.me/', headed: false };

/** A profile names a folder under the server's own, so nothing that climbs out of it. */
const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

type Parsed =
  | { readonly ok: true; readonly options: Options }
  | { readonly ok: false; readonly problem: string };

const webAddress = (value: string): string | null => {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
};

export const parseArgs = (argv: readonly string[]): Parsed => {
  let options = DEFAULTS;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--headed') {
      options = { ...options, headed: true };
      continue;
    }
    if (flag !== '--profile' && flag !== '--url') {
      return {
        ok: false,
        problem: `unknown option ${JSON.stringify(flag)}; the options are --profile, --url and --headed`,
      };
    }
    i += 1;
    const value = argv[i];
    if (value === undefined) return { ok: false, problem: `${flag} needs a value` };
    if (flag === '--profile') {
      if (!PROFILE_NAME.test(value)) {
        return {
          ok: false,
          problem: `--profile takes letters, digits, - and _: ${JSON.stringify(value)}`,
        };
      }
      options = { ...options, profile: value };
      continue;
    }
    const url = webAddress(value);
    if (url === null) {
      return {
        ok: false,
        problem: `--url takes an http or https address: ${JSON.stringify(value)}`,
      };
    }
    options = { ...options, url };
  }
  return { ok: true, options };
};

export const contractProblem = (contract: string | null, url: string): string | null => {
  if (contract === TERMINAL_CONTRACT) return null;
  if (contract === null) {
    return `${url} carries no terminal contract; this server reads ${TERMINAL_CONTRACT}. Is it the game?`;
  }
  return `${url} carries terminal contract ${contract}, and this server reads ${TERMINAL_CONTRACT}. Update jshack-mcp.`;
};

/** The browser's own user-agent with the server named at its end, so the game's
 *  operator can tell in the request logs which players play through this server. */
export const agentUserAgent = (browser: string, version: string): string =>
  `${browser} jshack-mcp/${version}`;
