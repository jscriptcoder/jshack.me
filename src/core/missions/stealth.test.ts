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
import { staffLogWriterKey } from '../logging/staffLogWriter.js';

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

describe('whether a box born with lines of its own reads as unseen', () => {
  const STAFF_LINES = [
    'Dec  8 09:14:02 halden-files sshd[2211]: Accepted password for mira from 10.4.7.23 port 50112 ssh2',
    'Dec  8 09:14:02 halden-files sshd[2211]: pam_unix(sshd:session): session opened for user mira',
    'Dec  8 09:41:37 halden-files sshd[2211]: pam_unix(sshd:session): session closed for user mira',
  ];

  const authLog = (lines: readonly string[], ending = '\n') =>
    file(lines.length === 0 ? '' : `${lines.join('\n')}${ending}`, AUTH_LOG_PERMISSIONS);

  const bornWithStaff = () => boxWith({ 'auth.log': authLog(STAFF_LINES), 'kern.log': emptyLog() });

  const nowWithAuth = (log: FileNode) => boxWith({ 'auth.log': log, 'kern.log': emptyLog() });

  it('does when its logs were cut back to the last line the staff left', () => {
    expect(logsAsBorn(bornWithStaff(), nowWithAuth(authLog(STAFF_LINES)))).toBe(true);
  });

  it('does not when the contractor emptied a log the staff had written in', () => {
    expect(logsAsBorn(bornWithStaff(), nowWithAuth(emptyLog()))).toBe(false);
  });

  it("does not when the contractor's own line is still after the staff's", () => {
    const now = nowWithAuth(authLog([...STAFF_LINES, LOGIN_LINE.trimEnd()]));

    expect(logsAsBorn(bornWithStaff(), now)).toBe(false);
  });

  it('does not when a staff line was cut with the rest: a gap in a log is a tell', () => {
    expect(logsAsBorn(bornWithStaff(), nowWithAuth(authLog(STAFF_LINES.slice(0, 2))))).toBe(false);
  });

  it('does not when a staff line was cut from the middle', () => {
    const now = nowWithAuth(authLog([STAFF_LINES[0] ?? '', STAFF_LINES[2] ?? '']));

    expect(logsAsBorn(bornWithStaff(), now)).toBe(false);
  });

  it('does not when a staff line was edited', () => {
    const edited = STAFF_LINES.map((line) => line.replace('10.4.7.23', '10.4.7.24'));

    expect(logsAsBorn(bornWithStaff(), nowWithAuth(authLog(edited)))).toBe(false);
  });

  it('does not when two staff lines were run together into one', () => {
    const [first = '', second = '', ...rest] = STAFF_LINES;

    expect(logsAsBorn(bornWithStaff(), nowWithAuth(authLog([first + second, ...rest])))).toBe(
      false,
    );
  });

  it('does not when the staff lines were put back out of order', () => {
    const now = nowWithAuth(authLog([...STAFF_LINES].reverse()));

    expect(logsAsBorn(bornWithStaff(), now)).toBe(false);
  });

  it('does when the cut left the last line without its newline', () => {
    expect(logsAsBorn(bornWithStaff(), nowWithAuth(authLog(STAFF_LINES, '')))).toBe(true);
  });

  it('does when the cut left blank lines behind', () => {
    const now = nowWithAuth(
      authLog(['', STAFF_LINES[0] ?? '', '', ...STAFF_LINES.slice(1)], '\n\n'),
    );

    expect(logsAsBorn(bornWithStaff(), now)).toBe(true);
  });

  it('does when a log born empty holds only a blank line, as `echo >` leaves it', () => {
    expect(
      logsAsBorn(
        BORN,
        boxWith({ 'auth.log': file('\n', AUTH_LOG_PERMISSIONS), 'kern.log': emptyLog() }),
      ),
    ).toBe(true);
  });

  it('does not when a line differs only by the spaces inside it', () => {
    const now = nowWithAuth(authLog(STAFF_LINES.map((line) => line.replace('Dec  8', 'Dec 8'))));

    expect(logsAsBorn(bornWithStaff(), now)).toBe(false);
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

  const row = (
    path: string,
    content: string | null,
    { writerKey = 'ap:mission', updatedAt = '2026-12-07T17:02:11.000Z' } = {},
  ): OwnerPatchRow => ({
    path,
    content,
    owner: 'root',
    permissions: content === null ? null : AUTH_LOG_PERMISSIONS,
    node_type: content === null ? null : 'file',
    updated_at: updatedAt,
    writer_key: writerKey,
  });

  const STAFF_AUTH =
    'Dec  6 10:02:44 web-12 sshd[3301]: Accepted password for ops from 10.0.0.7 port 40112 ssh2\n';
  const STAFF_KERN =
    'Dec  6 11:20:05 web-12 kernel: [UFW AUDIT] IN=eth0 SRC=10.0.0.7 DST=10.0.0.12 PROTO=TCP\n';

  /** The staff's rows, written when the job was accepted, before anybody came in. */
  const staffRows = (missionNumber: number): readonly OwnerPatchRow[] => {
    const staff = {
      writerKey: staffLogWriterKey(missionEssid(missionNumber)),
      updatedAt: '2026-12-07T09:00:00.000Z',
    };
    return [
      row('/var/log/auth.log', STAFF_AUTH, staff),
      row('/var/log/kern.log', STAFF_KERN, staff),
    ];
  };

  /** A row the contractor's visit left, later than the staff's. */
  const laterRow = (path: string, content: string, writerKey = 'ap:mission') =>
    row(path, content, { writerKey, updatedAt: '2026-12-07T18:30:00.000Z' });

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

  it("finds a box holding only the staff's lines unseen", async () => {
    const lines = { [keyBoxOf(singleHopKey)]: staffRows(singleHopKey) };

    expect(await readUnseen(journal(lines), singleHopKey)).toBe('unseen');
  });

  it("sees the contractor's login landed after the staff's lines", async () => {
    const lines = {
      [keyBoxOf(singleHopKey)]: [
        ...staffRows(singleHopKey),
        laterRow('/var/log/auth.log', `${STAFF_AUTH}${LOGIN_LINE}`),
      ],
    };

    expect(await readUnseen(journal(lines), singleHopKey)).toBe('seen');
  });

  it('sees a log the contractor emptied where the staff had written', async () => {
    const lines = {
      [keyBoxOf(singleHopKey)]: [
        ...staffRows(singleHopKey),
        laterRow('/var/log/auth.log', '', 'a'.repeat(64)),
      ],
    };

    expect(await readUnseen(journal(lines), singleHopKey)).toBe('seen');
  });

  it("finds the box unseen once the contractor cut back to the staff's last line", async () => {
    const lines = {
      [keyBoxOf(singleHopKey)]: [
        ...staffRows(singleHopKey),
        laterRow('/var/log/auth.log', `${STAFF_AUTH}${LOGIN_LINE}`),
        // The cut, as root, after the login it cuts.
        row('/var/log/auth.log', STAFF_AUTH, {
          writerKey: 'a'.repeat(64),
          updatedAt: '2026-12-07T18:45:00.000Z',
        }),
      ],
    };

    expect(await readUnseen(journal(lines), singleHopKey)).toBe('unseen');
  });

  it('sees the front box of a two-hop job emptied where the staff had written', async () => {
    const lines = {
      [frontBoxOf(twoHopKey)]: [
        ...staffRows(twoHopKey),
        laterRow('/var/log/kern.log', '', 'a'.repeat(64)),
      ],
      [keyBoxOf(twoHopKey)]: staffRows(twoHopKey),
    };

    expect(await readUnseen(journal(lines), twoHopKey)).toBe('seen');
  });

  describe("a portforward job's router, born with its admin's lines", () => {
    const routerRows = (...rows: readonly OwnerPatchRow[]) => ({
      [routerOf(portforward)]: [...staffRows(portforward), ...rows],
    });
    const byRoot = (path: string, content: string) =>
      row(path, content, { writerKey: 'a'.repeat(64), updatedAt: '2026-12-07T18:45:00.000Z' });

    it("finds it unseen holding only the staff's lines", async () => {
      expect(await readUnseen(journal(routerRows()), portforward)).toBe('unseen');
    });

    it("sees the contractor's line landed after the staff's", async () => {
      const left = laterRow('/var/log/auth.log', `${STAFF_AUTH}${LOGIN_LINE}`);

      expect(await readUnseen(journal(routerRows(left)), portforward)).toBe('seen');
    });

    it('sees a log emptied where the staff had written', async () => {
      const emptied = byRoot('/var/log/kern.log', '');

      expect(await readUnseen(journal(routerRows(emptied)), portforward)).toBe('seen');
    });

    it("finds it unseen once cut back to the staff's last line", async () => {
      const left = laterRow('/var/log/auth.log', `${STAFF_AUTH}${LOGIN_LINE}`);
      const cut = byRoot('/var/log/auth.log', STAFF_AUTH);

      expect(await readUnseen(journal(routerRows(left, cut)), portforward)).toBe('unseen');
    });

    it('sees a staff line deleted', async () => {
      const deleted = byRoot('/var/log/auth.log', '');

      expect(await readUnseen(journal(routerRows(deleted)), portforward)).toBe('seen');
    });

    it("reads only the staff's own key as born: a row under the network's key is a visit", async () => {
      const visit = laterRow('/var/log/kern.log', STAFF_KERN);
      const onRouter = { [routerOf(portforward)]: [visit] };

      expect(await readUnseen(journal(onRouter), portforward)).toBe('seen');
    });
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
