import { describe, expect, it } from 'vitest';
import { heldModulesFrom, moduleToken, releaseModule } from './moduleToken.js';
import { readModuleTokens } from './moduleFile.js';
import { packageTimeline } from '../cve/packageTimeline.js';

const CVE = 'CVE-2026-0123456';
const SECRET = 'dev-secret';

describe('the token a module carries', () => {
  it('is 64 hex characters, the same every time it is made', () => {
    expect(moduleToken(CVE, SECRET)).toMatch(/^[0-9a-f]{64}$/);
    expect(moduleToken(CVE, SECRET)).toBe(moduleToken(CVE, SECRET));
  });

  it('differs for another CVE, so one module never opens a second release', () => {
    expect(moduleToken('CVE-2026-0123457', SECRET)).not.toBe(moduleToken(CVE, SECRET));
  });

  it('differs under another secret, so a module made on dev never works on prod', () => {
    expect(moduleToken(CVE, 'prod-secret')).not.toBe(moduleToken(CVE, SECRET));
  });
});

describe('the modules a caller holds', () => {
  it('holds the CVE whose token is on the box', () => {
    const holds = heldModulesFrom(new Set([moduleToken(CVE, SECRET)]), SECRET);
    expect(holds(CVE)).toBe(true);
  });

  it('does not hold a CVE whose token is not there', () => {
    const holds = heldModulesFrom(new Set([moduleToken(CVE, SECRET)]), SECRET);
    expect(holds('CVE-2026-0123457')).toBe(false);
  });

  it('does not hold a CVE through a token made under another secret', () => {
    const holds = heldModulesFrom(new Set([moduleToken(CVE, 'prod-secret')]), SECRET);
    expect(holds(CVE)).toBe(false);
  });
});

describe('the module the operator makes for a release', () => {
  const DAY = 30;
  const release = packageTimeline('openssh-server', DAY).at(-1)!;

  it('carries the token for that release’s CVE and names the release', () => {
    const made = releaseModule({
      pkg: 'openssh-server',
      version: release.version,
      secret: SECRET,
      gameDay: DAY,
    });

    expect(made.ok).toBe(true);
    if (!made.ok) return;
    expect(readModuleTokens(made.module)).toEqual(new Set([moduleToken(release.cve, SECRET)]));
    expect(made.module).toContain(`# Exploit module: openssh-server ${release.version}`);
    expect(made.module).toContain(`# ${release.cve} (${release.severity})`);
  });

  it('refuses a package the world keeps no history for', () => {
    expect(
      releaseModule({ pkg: 'teapot', version: '1.0.0', secret: SECRET, gameDay: DAY }),
    ).toEqual({
      ok: false,
      error: 'unknown package teapot',
    });
  });

  it('refuses a version that is not one of the package’s releases', () => {
    expect(
      releaseModule({ pkg: 'openssh-server', version: '0.0.1', secret: SECRET, gameDay: DAY }),
    ).toEqual({ ok: false, error: 'openssh-server has no release 0.0.1' });
  });

  it('refuses a release the world has not reached by that day', () => {
    const later = packageTimeline('openssh-server', 400).find(
      (entry) =>
        !packageTimeline('openssh-server', DAY).some((known) => known.version === entry.version),
    )!;
    expect(
      releaseModule({
        pkg: 'openssh-server',
        version: later.version,
        secret: SECRET,
        gameDay: DAY,
      }),
    ).toEqual({ ok: false, error: `openssh-server has no release ${later.version}` });
  });
});
