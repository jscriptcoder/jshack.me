import { describe, expect, it } from 'vitest';
import { formatModule, readModuleCves, readModuleTokens } from './moduleFile.js';

const TOKEN_A = 'a'.repeat(64);
const TOKEN_B = '0123456789abcdef'.repeat(4);

const moduleFor = (overrides?: Partial<Parameters<typeof formatModule>[0]>): string =>
  formatModule({
    pkg: 'openssh-server',
    version: '9.8.2',
    cve: 'CVE-2026-0123456',
    severity: 'critical',
    token: TOKEN_A,
    ...overrides,
  });

describe('a module file', () => {
  it('names the release it opens, its CVE and severity, above the token', () => {
    expect(moduleFor().split('\n')).toEqual([
      '##',
      '# Exploit module: openssh-server 9.8.2',
      '# CVE-2026-0123456 (critical)',
      '# Distributed by buyit.io. Not for resale.',
      '##',
      `token: ${TOKEN_A}`,
      '',
    ]);
  });

  it('gives back the token it carries', () => {
    expect(readModuleTokens(moduleFor())).toEqual(new Set([TOKEN_A]));
  });

  it('gives back every token when several modules share one file', () => {
    const both = moduleFor() + moduleFor({ token: TOKEN_B });
    expect(readModuleTokens(both)).toEqual(new Set([TOKEN_A, TOKEN_B]));
  });

  it('reads a token line a player indented or left trailing spaces on', () => {
    expect(readModuleTokens(`  token: ${TOKEN_B}  \n`)).toEqual(new Set([TOKEN_B]));
  });

  it.each([
    ['too short', `token: ${'a'.repeat(63)}`],
    ['too long', `token: ${'a'.repeat(65)}`],
    ['not hex', `token: ${'g'.repeat(64)}`],
    ['upper case', `token: ${'A'.repeat(64)}`],
    ['another label', `key: ${TOKEN_A}`],
    ['mid-line', `# token: ${TOKEN_A}`],
  ])('reads no token from a line that is %s', (_label, line) => {
    expect(readModuleTokens(line)).toEqual(new Set());
  });

  it('names the CVEs its header lines carry, which is all the own-box check can read', () => {
    const both = moduleFor() + moduleFor({ cve: 'CVE-2027-0098765' });
    expect(readModuleCves(both)).toEqual(new Set(['CVE-2026-0123456', 'CVE-2027-0098765']));
  });

  it('names no CVE from text that only looks like one', () => {
    expect(readModuleCves('CVE-2026-012345\nCVE-26-0123456\n')).toEqual(new Set());
  });
});
