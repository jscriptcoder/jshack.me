import { describe, expect, it } from 'vitest';
import { readHeldModules, type HeldModulesDeps } from './heldModules.js';
import { formatModule } from './moduleFile.js';
import { moduleToken } from './moduleToken.js';
import { computeWorkstationId } from '../identity/workstation.js';
import type { OwnerPatchRow } from '../network/materializeMachineFs.js';
import type { ActiveSession } from '../patches/authorizeMachineAccess.js';

const SECRET = 'dev-secret';
const CVE = 'CVE-2026-0123456';
const OTHER_CVE = 'CVE-2026-0999999';
const CALLER = 'a'.repeat(64);
const HOP = 'corp-web-01';
const OWN_BOX = computeWorkstationId('omen', CALLER);

const moduleFor = (cve: string): string =>
  formatModule({
    pkg: 'openssh-server',
    version: '9.8.2',
    cve,
    severity: 'critical',
    token: moduleToken(cve, SECRET),
  });

const row = (overrides: Partial<OwnerPatchRow> & Pick<OwnerPatchRow, 'path'>): OwnerPatchRow => ({
  content: moduleFor(CVE),
  owner: 'guest',
  permissions: null,
  node_type: 'file',
  updated_at: '2026-12-10T10:00:00.000Z',
  writer_key: CALLER,
  ...overrides,
});

const session = (overrides?: Partial<ActiveSession>): ActiveSession => ({
  username: 'guest',
  userType: 'guest',
  essid: 'CORP-WIFI',
  ...overrides,
});

const depsWith = (options: {
  readonly rows?: readonly OwnerPatchRow[];
  readonly session?: ActiveSession | null;
  readonly patchesError?: unknown;
}): HeldModulesDeps => ({
  findActiveSession: async () => ({
    data: options.session === undefined ? session() : options.session,
    error: null,
  }),
  findPatches: async () => ({
    data: options.patchesError === undefined ? (options.rows ?? []) : null,
    error: options.patchesError ?? null,
  }),
});

const read = (deps: HeldModulesDeps, overrides?: Partial<Parameters<typeof readHeldModules>[1]>) =>
  readHeldModules(deps, {
    callerKey: CALLER,
    callerMachineId: HOP,
    ownBoxAccount: undefined,
    secret: SECRET,
    ...overrides,
  });

const holdsOn = async (
  deps: HeldModulesDeps,
  cve: string,
  overrides?: Partial<Parameters<typeof readHeldModules>[1]>,
): Promise<boolean> => {
  const answer = await read(deps, overrides);
  if (!answer.ok) throw new Error(`refused: ${answer.error}`);
  return answer.holds(cve);
};

describe('the modules a caller holds on the box they stand on', () => {
  it('holds a module in their own home there', async () => {
    const deps = depsWith({ rows: [row({ path: '/home/guest/.msf4/modules/ssh.rb' })] });
    expect(await holdsOn(deps, CVE)).toBe(true);
  });

  it('holds only the CVE the module was made for', async () => {
    const deps = depsWith({ rows: [row({ path: '/home/guest/.msf4/modules/ssh.rb' })] });
    expect(await holdsOn(deps, OTHER_CVE)).toBe(false);
  });

  it('finds a module at any depth under the modules directory', async () => {
    const deps = depsWith({
      rows: [row({ path: '/home/guest/.msf4/modules/exploits/linux/ssh/zero.rb' })],
    });
    expect(await holdsOn(deps, CVE)).toBe(true);
  });

  it('reads root’s home when the session is root', async () => {
    const deps = depsWith({
      session: session({ username: 'root', userType: 'root' }),
      rows: [row({ path: '/root/.msf4/modules/ssh.rb' })],
    });
    expect(await holdsOn(deps, CVE)).toBe(true);
  });

  it('does not hold a module in another account’s home on the same box', async () => {
    const deps = depsWith({ rows: [row({ path: '/home/admin/.msf4/modules/ssh.rb' })] });
    expect(await holdsOn(deps, CVE)).toBe(false);
  });

  it('does not hold a module saved elsewhere in their home', async () => {
    const deps = depsWith({ rows: [row({ path: '/home/guest/ssh.rb' })] });
    expect(await holdsOn(deps, CVE)).toBe(false);
  });

  it('does not hold a module that was deleted since', async () => {
    const deps = depsWith({
      rows: [
        row({ path: '/home/guest/.msf4/modules/ssh.rb' }),
        row({
          path: '/home/guest/.msf4/modules/ssh.rb',
          content: null,
          updated_at: '2026-12-10T11:00:00.000Z',
        }),
      ],
    });
    expect(await holdsOn(deps, CVE)).toBe(false);
  });

  it('does not hold a module whose directory was removed whole', async () => {
    const deps = depsWith({
      rows: [
        row({ path: '/home/guest/.msf4/modules/ssh.rb' }),
        row({
          path: '/home/guest/.msf4',
          content: null,
          node_type: null,
          updated_at: '2026-12-10T11:00:00.000Z',
        }),
      ],
    });
    expect(await holdsOn(deps, CVE)).toBe(false);
  });

  it('does not hold a module made under another deployment’s secret', async () => {
    const forged = formatModule({
      pkg: 'openssh-server',
      version: '9.8.2',
      cve: CVE,
      severity: 'critical',
      token: moduleToken(CVE, 'prod-secret'),
    });
    const deps = depsWith({
      rows: [row({ path: '/home/guest/.msf4/modules/ssh.rb', content: forged })],
    });
    expect(await holdsOn(deps, CVE)).toBe(false);
  });
});

describe('the modules a caller holds at home', () => {
  it('reads the home of the account their shell names, as nobody else’s box would allow', async () => {
    const deps = depsWith({
      session: null,
      rows: [row({ path: '/home/kestrel/.msf4/modules/ssh.rb' })],
    });
    expect(await holdsOn(deps, CVE, { callerMachineId: OWN_BOX, ownBoxAccount: 'kestrel' })).toBe(
      true,
    );
  });

  it('reads /root when the shell at home is root', async () => {
    const deps = depsWith({
      session: null,
      rows: [row({ path: '/root/.msf4/modules/ssh.rb' })],
    });
    expect(await holdsOn(deps, CVE, { callerMachineId: OWN_BOX, ownBoxAccount: 'root' })).toBe(
      true,
    );
  });

  it('holds nothing at home when the shell names no account', async () => {
    const deps = depsWith({
      session: null,
      rows: [row({ path: '/home/kestrel/.msf4/modules/ssh.rb' })],
    });
    expect(await holdsOn(deps, CVE, { callerMachineId: OWN_BOX })).toBe(false);
  });

  it('ignores a named account on a box that is not the caller’s own', async () => {
    const deps = depsWith({ rows: [row({ path: '/home/admin/.msf4/modules/ssh.rb' })] });
    expect(await holdsOn(deps, CVE, { ownBoxAccount: 'admin' })).toBe(false);
  });
});

describe('when the modules cannot be read', () => {
  it('needs no secret when the caller holds no module', async () => {
    const answer = await read(depsWith({ rows: [] }), { secret: undefined });
    expect(answer.ok && answer.holds(CVE)).toBe(false);
    expect(answer.ok).toBe(true);
  });

  it('fails closed when a module is held and the secret is missing', async () => {
    const deps = depsWith({ rows: [row({ path: '/home/guest/.msf4/modules/ssh.rb' })] });
    expect(await read(deps, { secret: undefined })).toEqual({
      ok: false,
      status: 500,
      error: 'mission_secret_missing',
    });
  });

  it('fails closed on an empty secret as on a missing one', async () => {
    const deps = depsWith({ rows: [row({ path: '/home/guest/.msf4/modules/ssh.rb' })] });
    expect(await read(deps, { secret: '' })).toEqual({
      ok: false,
      status: 500,
      error: 'mission_secret_missing',
    });
  });

  it('holds nothing when the box’s journal answers with no rows at all', async () => {
    const deps: HeldModulesDeps = {
      ...depsWith({}),
      findPatches: async () => ({ data: null, error: null }),
    };
    expect(await holdsOn(deps, CVE)).toBe(false);
  });

  it('never reads the journal at home when the shell names no account', async () => {
    // A fire that has no home to look in must not fail because the journal is down.
    const deps = depsWith({ session: null, patchesError: new Error('down') });
    expect(await holdsOn(deps, CVE, { callerMachineId: OWN_BOX })).toBe(false);
  });

  it('refuses a caller who holds no shell on the box they name', async () => {
    expect(await read(depsWith({ session: null }))).toEqual({
      ok: false,
      status: 403,
      error: 'no_session',
    });
  });

  it('answers a failed journal read as an error, never as holding nothing', async () => {
    expect(await read(depsWith({ patchesError: new Error('down') }))).toEqual({
      ok: false,
      status: 500,
      error: 'modules_lookup_failed',
    });
  });
});
