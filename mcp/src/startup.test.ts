import { describe, expect, it } from 'vitest';
import { agentUserAgent, contractProblem, parseArgs } from './startup.js';

describe('the command line', () => {
  it('plays the default profile on the live game, headless, when given nothing', () => {
    expect(parseArgs([])).toEqual({
      ok: true,
      options: { profile: 'default', url: 'https://jshack.me/', headed: false },
    });
  });

  it('takes a profile, a URL and --headed', () => {
    expect(
      parseArgs(['--profile', 'scout-2', '--url', 'http://localhost:3100', '--headed']),
    ).toEqual({
      ok: true,
      options: { profile: 'scout-2', url: 'http://localhost:3100/', headed: true },
    });
  });

  it('takes an https address', () => {
    expect(parseArgs(['--url', 'https://preview.example.dev'])).toEqual({
      ok: true,
      options: { profile: 'default', url: 'https://preview.example.dev/', headed: false },
    });
  });

  it.each(['../other', 'a/b', '', '-x', 'with space'])(
    'refuses %j as a profile, which names a folder',
    (profile) => {
      expect(parseArgs(['--profile', profile])).toEqual({
        ok: false,
        problem: `--profile takes letters, digits, - and _: ${JSON.stringify(profile)}`,
      });
    },
  );

  it('refuses a flag with no value after it', () => {
    expect(parseArgs(['--url'])).toEqual({ ok: false, problem: '--url needs a value' });
  });

  it('refuses a URL that is not http or https', () => {
    expect(parseArgs(['--url', 'file:///etc/passwd'])).toEqual({
      ok: false,
      problem: '--url takes an http or https address: "file:///etc/passwd"',
    });
    expect(parseArgs(['--url', 'not a url'])).toEqual({
      ok: false,
      problem: '--url takes an http or https address: "not a url"',
    });
  });

  it('refuses a flag it does not know', () => {
    expect(parseArgs(['--fast'])).toEqual({
      ok: false,
      problem: 'unknown option "--fast"; the options are --profile, --url and --headed',
    });
  });
});

describe('the contract check', () => {
  it('passes a page carrying the contract this server reads', () => {
    expect(contractProblem('1', 'https://jshack.me/')).toBeNull();
  });

  it('names the page, the version it wanted and what it found', () => {
    expect(contractProblem('2', 'https://jshack.me/')).toBe(
      'https://jshack.me/ carries terminal contract 2, and this server reads 1. Update jshack-mcp.',
    );
  });

  it('says when the page carries no contract at all', () => {
    expect(contractProblem(null, 'http://localhost:3100/')).toBe(
      'http://localhost:3100/ carries no terminal contract; this server reads 1. Is it the game?',
    );
  });
});

describe('the user-agent', () => {
  it("ends the browser's own with this server's name and version", () => {
    expect(agentUserAgent('Mozilla/5.0 HeadlessChrome/140.0', '0.1.0')).toBe(
      'Mozilla/5.0 HeadlessChrome/140.0 jshack-mcp/0.1.0',
    );
  });
});
