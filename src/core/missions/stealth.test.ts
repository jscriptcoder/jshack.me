import { describe, expect, it } from 'vitest';
import type { Directory, FileNode } from '../filesystem/types.js';
import { dir, file, TRAVERSABLE_DIR } from '../generation/baseFs.js';
import { AUTH_LOG_PERMISSIONS } from '../logging/authLog.js';
import { logsAsBorn, readUnseen } from './stealth.js';
import { missionKind, missionStealth, missionTopology } from './missionShape.js';
import { isMissionNumber, missionEssid } from './missionNetwork.js';
import { generateHomeLan } from '../generation/generateHomeLan.js';
import { resolveLanHostIdentity } from '../generation/lanHostIdentity.js';
import { computeApGatewayId } from '../identity/router.js';
import type { OwnerPatchRow } from '../network/materializeMachineFs.js';

/** A box with the given files under `/var/log` and a config file elsewhere. */
const boxWith = (
  logs: Readonly<Record<string, FileNode>>,
  motd = 'Welcome to halden-files\n',
): Directory =>
  dir(
    {
      etc: dir({ motd: file(motd, AUTH_LOG_PERMISSIONS) }, TRAVERSABLE_DIR),
      var: dir({ log: dir(logs, TRAVERSABLE_DIR) }, TRAVERSABLE_DIR),
    },
    TRAVERSABLE_DIR,
  );

const emptyLog = () => file('', AUTH_LOG_PERMISSIONS);

const BORN = boxWith({ 'auth.log': emptyLog(), 'kern.log': emptyLog() });

const LOGIN_LINE =
  'Dec  7 17:02:11 halden-files sshd[4121]: Accepted password for root from 195.12.4.9 port 51022 ssh2\n';

describe('whether a box reads as unseen', () => {
  it('does when its logs are exactly as it was born', () => {
    expect(logsAsBorn(BORN, boxWith({ 'auth.log': emptyLog(), 'kern.log': emptyLog() }))).toBe(
      true,
    );
  });

  it('does not when a log holds a line', () => {
    const now = boxWith({
      'auth.log': file(LOGIN_LINE, AUTH_LOG_PERMISSIONS),
      'kern.log': emptyLog(),
    });

    expect(logsAsBorn(BORN, now)).toBe(false);
  });

  it('does not when a log is gone: a missing log tells as surely as a full one', () => {
    expect(logsAsBorn(BORN, boxWith({ 'auth.log': emptyLog() }))).toBe(false);
  });

  it('does not when a file the box was not born with sits among its logs, even an empty one', () => {
    const now = boxWith({ 'auth.log': emptyLog(), 'kern.log': emptyLog(), 'dpkg.log': emptyLog() });

    expect(logsAsBorn(BORN, now)).toBe(false);
  });

  it('looks inside the directories under /var/log', () => {
    const born = boxWith({ nginx: dir({ 'access.log': emptyLog() }, TRAVERSABLE_DIR) });
    const now = boxWith({
      nginx: dir({ 'access.log': file(LOGIN_LINE, AUTH_LOG_PERMISSIONS) }, TRAVERSABLE_DIR),
    });

    expect(logsAsBorn(born, now)).toBe(false);
  });

  it('does not when a log has become a directory', () => {
    const now = boxWith({ 'auth.log': dir({}, TRAVERSABLE_DIR), 'kern.log': emptyLog() });

    expect(logsAsBorn(BORN, now)).toBe(false);
  });

  it('reads only the logs: a change anywhere else is the job, not a trace', () => {
    const now = boxWith({ 'auth.log': emptyLog(), 'kern.log': emptyLog() }, 'Owned\n');

    expect(logsAsBorn(BORN, now)).toBe(true);
  });

  it('does not when /var/log itself is gone', () => {
    const now = dir({ var: dir({}, TRAVERSABLE_DIR) }, TRAVERSABLE_DIR);

    expect(logsAsBorn(BORN, now)).toBe(false);
  });

  it('does not when /var is gone, logs and all', () => {
    const now = dir({ etc: dir({}, TRAVERSABLE_DIR) }, TRAVERSABLE_DIR);

    expect(logsAsBorn(BORN, now)).toBe(false);
  });

  it('does not when /var/log has become a file, even an empty one', () => {
    const now = dir({ var: dir({ log: emptyLog() }, TRAVERSABLE_DIR) }, TRAVERSABLE_DIR);

    expect(logsAsBorn(BORN, now)).toBe(false);
  });

  it('does not when a log has moved to another name, the count the same', () => {
    const now = boxWith({ 'auth.log.1': emptyLog(), 'kern.log': emptyLog() });

    expect(logsAsBorn(BORN, now)).toBe(false);
  });
});

describe("reading a contract's logs as its client does", () => {
  const firstStealth = (wanted: (missionNumber: number) => boolean): number => {
    for (let candidate = 70_000; candidate < 3_000_000; candidate++) {
      if (isMissionNumber(candidate) && missionStealth(candidate) && wanted(candidate)) {
        return candidate;
      }
    }
    throw new Error('no such stealth contract');
  };
  const singleHopKey = firstStealth(
    (number) => missionKind(number) === 'key' && missionTopology(number).frontBoxOctet === null,
  );
  const twoHopKey = firstStealth(
    (number) => missionKind(number) === 'key' && missionTopology(number).frontBoxOctet !== null,
  );
  const portforward = firstStealth((number) => missionKind(number) === 'portforward');

  /** The machine id of the box at `octet` on the contract's network. */
  const machineAt = (missionNumber: number, octet: number): string => {
    const essid = missionEssid(missionNumber);
    const lan = generateHomeLan(essid);
    const host = lan.hosts.find((candidate) => candidate.ip === `${lan.subnet}.${octet}`);
    if (host === undefined) throw new Error(`nothing at .${octet}`);
    return resolveLanHostIdentity(host, essid).machineId;
  };
  const keyBoxOf = (missionNumber: number) =>
    machineAt(missionNumber, missionTopology(missionNumber).keyBoxOctet);
  const frontBoxOf = (missionNumber: number) =>
    machineAt(missionNumber, missionTopology(missionNumber).frontBoxOctet ?? 0);
  const routerOf = (missionNumber: number) => computeApGatewayId(missionEssid(missionNumber));

  const row = (path: string, content: string | null): OwnerPatchRow => ({
    path,
    content,
    owner: 'root',
    permissions: content === null ? null : AUTH_LOG_PERMISSIONS,
    node_type: content === null ? null : 'file',
    updated_at: '2026-12-07T17:02:11.000Z',
    writer_key: 'ap:mission',
  });

  /** A journal holding `rows` for each machine named, and nothing for any other. */
  const journal = (rows: Readonly<Record<string, readonly OwnerPatchRow[]>>) => ({
    findPatches: async ({ machine_id }: { readonly machine_id: string }) => ({
      data: rows[machine_id] ?? [],
      error: null,
    }),
    findMissionFiles: async () => ({ data: [], error: null }),
  });

  it('finds a contract nobody touched unseen', async () => {
    expect(await readUnseen(journal({}), singleHopKey)).toBe('unseen');
    expect(await readUnseen(journal({}), twoHopKey)).toBe('unseen');
    expect(await readUnseen(journal({}), portforward)).toBe('unseen');
  });

  it('sees a line left on the target', async () => {
    const lines = { [keyBoxOf(singleHopKey)]: [row('/var/log/auth.log', LOGIN_LINE)] };

    expect(await readUnseen(journal(lines), singleHopKey)).toBe('seen');
  });

  it('finds the target unseen once its logs are emptied again', async () => {
    const emptied = { [keyBoxOf(singleHopKey)]: [row('/var/log/auth.log', '')] };

    expect(await readUnseen(journal(emptied), singleHopKey)).toBe('unseen');
  });

  it('sees a line left on the front box of a two-hop job, or on the box behind it', async () => {
    const onFront = { [frontBoxOf(twoHopKey)]: [row('/var/log/auth.log', LOGIN_LINE)] };
    const onKey = { [keyBoxOf(twoHopKey)]: [row('/var/log/kern.log', LOGIN_LINE)] };

    expect(await readUnseen(journal(onFront), twoHopKey)).toBe('seen');
    expect(await readUnseen(journal(onKey), twoHopKey)).toBe('seen');
  });

  it("reads a portforward job's router, never the machine behind it", async () => {
    const onRouter = { [routerOf(portforward)]: [row('/var/log/kern.log', LOGIN_LINE)] };
    const onMachine = { [keyBoxOf(portforward)]: [row('/var/log/auth.log', LOGIN_LINE)] };

    expect(await readUnseen(journal(onRouter), portforward)).toBe('seen');
    expect(await readUnseen(journal(onMachine), portforward)).toBe('unseen');
  });

  it('never reads the gateway of any other job: every scan of the address lands there', async () => {
    const onGateway = { [routerOf(singleHopKey)]: [row('/var/log/kern.log', LOGIN_LINE)] };

    expect(await readUnseen(journal(onGateway), singleHopKey)).toBe('unseen');
  });

  it('sees a machine in scope that no longer boots', async () => {
    const bricked = { [keyBoxOf(singleHopKey)]: [row('/boot/vmlinuz', null)] };
    const routerBricked = { [routerOf(portforward)]: [row('/boot/vmlinuz', null)] };

    expect(await readUnseen(journal(bricked), singleHopKey)).toBe('seen');
    expect(await readUnseen(journal(routerBricked), portforward)).toBe('seen');
  });

  it('answers error when a journal cannot be read', async () => {
    const failing = {
      findPatches: async () => ({ data: null, error: new Error('down') }),
      findMissionFiles: async () => ({ data: [], error: null }),
    };

    expect(await readUnseen(failing, singleHopKey)).toBe('error');
    expect(await readUnseen(failing, portforward)).toBe('error');
  });

  it("answers error when the router's journal answers nothing at all", async () => {
    const silent = {
      findPatches: async () => ({ data: null, error: null }),
      findMissionFiles: async () => ({ data: [], error: null }),
    };

    expect(await readUnseen(silent, portforward)).toBe('error');
  });
});
