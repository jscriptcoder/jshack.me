import { describe, expect, it } from 'vitest';
import { cleanupFiles } from './cleanupPlant.js';
import { recordsBackupFiles, recordsRestored } from './missionRecords.js';
import { missionTerms } from './missionTerms.js';
import { incidentBreakIn, incidentWayIn, type WayIn } from './incidentTrail.js';
import { missionFilePaths, missionFiles, missionFilesForBox } from './missionLeak.js';
import {
  MISSION_ROUTE_DAY,
  incidentFinal,
  missionDeadlineHours,
  missionKind,
  missionShape,
  recordsStorage,
  type IncidentFinal,
} from './missionShape.js';
import { cleanupJob, lockoutJob } from './targetRoles.js';
import { isMissionNumber, missionEssid } from './missionNetwork.js';
import { generateHomeLan, type LanHost } from '../generation/generateHomeLan.js';
import { machineIdForLanHost } from '../generation/lanTopology.js';
import { buildMissionKeyBoxFs } from '../generation/missionKeyBoxFs.js';
import { md5 } from '../generation/md5.js';
import { DATADIR_PATH } from '../mysql/datadir.js';
import { materializeMachineFs } from '../network/materializeMachineFs.js';
import { accountsIn } from '../sessions/passwdAccount.js';
import { networkAt } from '../generation/world.js';
import { isBoardAddress, isMissionAddress, isPublicIp } from '../generation/ip.js';
import { AUTH_LOG_PERMISSIONS } from '../logging/authLog.js';
import { REDIS_LOG_PERMISSIONS } from '../logging/redisLog.js';
import { liveCve } from '../cve/liveCve.js';
import { asEpochMs, type EpochMs } from '../types.js';
import { DEPLOYMENT_SECRETS } from '../../test/passwords.js';

/**
 * What stands on an incident-response job's two machines: on the one facing the internet, the
 * logs that tell how the intruder got in, and on the one inside, what they left there.
 */

const SECRET = 'test-mission-secret';
const ENV = { keySecret: SECRET, rawSecrets: DEPLOYMENT_SECRETS };

const INCIDENT_NUMBERS = Array.from({ length: 22000 }, (_unused, index) => index * 701 + 9)
  .filter(isMissionNumber)
  .filter((missionNumber) => missionKind(missionNumber) === 'incident');

const SAMPLE = INCIDENT_NUMBERS.slice(0, 60);

const POSTED_AT = asEpochMs(Date.UTC(2026, 10, 20, 14, 30, 0));

const POSTED_BEFORE_DAWN = asEpochMs(Date.UTC(2026, 10, 20, 3, 10, 0));

const SECOND_MS = 1_000;
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

const AUTH_LOG = '/var/log/auth.log.1';
const REDIS_LOG = '/var/log/redis.log.1';

const target = (missionNumber: number) => ({ missionNumber, role: 'key' as const });
const edge = (missionNumber: number) => ({ missionNumber, role: 'front' as const });

const hostAt = (missionNumber: number, octet: number): LanHost => {
  const lan = generateHomeLan(missionEssid(missionNumber));
  const host = lan.hosts.find(({ ip }) => ip === `${lan.subnet}.${octet}`);
  if (host === undefined) throw new Error(`no box at .${octet} on contract ${missionNumber}`);
  return host;
};

const hostnameAt = (missionNumber: number, octet: number): string =>
  hostAt(missionNumber, octet).hostname;

/** A box as a door names it. */
const boxAt = (missionNumber: number, octet: number) => {
  const essid = missionEssid(missionNumber);
  return { essid, machine_id: machineIdForLanHost(hostAt(missionNumber, octet), essid) };
};

/** The jobs whose damage inside is the kind `final`'s. */
const endingIn = (final: IncidentFinal): readonly number[] =>
  INCIDENT_NUMBERS.filter((missionNumber) => incidentFinal(missionNumber) === final);

describe('what was done inside on an incident-response job', () => {
  it('is an implant left, an account added or a record changed, each about a third of the time', () => {
    expect(INCIDENT_NUMBERS.length).toBeGreaterThan(600);
    for (const final of ['cleanup', 'lockout', 'restore'] as const) {
      const share = endingIn(final).length / INCIDENT_NUMBERS.length;
      expect(share, final).toBeGreaterThan(0.25);
      expect(share, final).toBeLessThan(0.4);
    }
  });

  // Digested before any contract drew one, when every incident-response job left an implant.
  // Retaken over the jobs with no deadline, which pay more, before the deadline touched any pay.
  it('moves no edge machine, inside login, way in, client or pay, whichever it is', () => {
    const untimed = SAMPLE.filter((missionNumber) => missionDeadlineHours(missionNumber) === null);
    const beside = untimed.map((missionNumber) => {
      const { stem, keyBox, frontBox, forwards, gatewayAdminHash, gatewayVersions } =
        missionShape(missionNumber);
      const { client, pay } = missionTerms(missionNumber);
      return [
        { stem, frontBox, forwards, gatewayAdminHash, gatewayVersions },
        { octet: keyBox.octet, rootHash: keyBox.rootHash },
        { client, pay, wayIn: incidentWayIn(missionNumber, SECRET) },
        laidOnEdge(missionNumber),
      ];
    });

    expect(md5(JSON.stringify(beside))).toBe('afd52133fc30003670e980a710d35eac');
  });
});

describe('the machine inside on an incident-response job', () => {
  it('is named for the machine the job is on, or as a records box is, and the edge machine as any', () => {
    expect(SAMPLE.length).toBe(60);
    const suffixOf = (missionNumber: number): string =>
      ({
        cleanup: cleanupJob(missionNumber).role.suffix,
        lockout: lockoutJob(missionNumber).role.suffix,
        restore: 'files',
      })[incidentFinal(missionNumber)];
    for (const missionNumber of SAMPLE) {
      const { stem, keyBox, frontBox } = missionShape(missionNumber);
      const label = `contract ${missionNumber}`;

      expect(hostnameAt(missionNumber, keyBox.octet), label).toBe(
        `${stem}-${suffixOf(missionNumber)}`,
      );
      expect(hostnameAt(missionNumber, frontBox?.octet ?? 0), label).toBe(`${stem}-web`);
    }
  });

  it('holds the account they added where a lock-them-out target does, and no laid file', () => {
    for (const missionNumber of endingIn('lockout').slice(0, 30)) {
      const label = `contract ${missionNumber}`;
      const { role, account, place } = lockoutJob(missionNumber);
      const names = accountsIn(buildMissionKeyBoxFs(missionNumber)).map(({ username }) => username);

      expect(names.indexOf(account), label).toBe(place);
      expect(names, label).toContain(role.serviceAccount);
      expect(missionFiles(target(missionNumber), ENV), label).toEqual([]);
    }
  });

  it('holds the records with one changed, and the backup beside them, on either storage', () => {
    const restoring = endingIn('restore').slice(0, 30);

    expect(new Set(restoring.map(recordsStorage))).toEqual(new Set(['database', 'file']));
    for (const missionNumber of restoring) {
      const label = `contract ${missionNumber}`;
      const laid = missionFiles(target(missionNumber), ENV);
      const paths = laid.map(({ path }) => path);
      const box = materializeMachineFs(
        buildMissionKeyBoxFs(missionNumber),
        laid.map(({ path, content, perms }) => ({
          path,
          content,
          owner: 'root',
          permissions: perms,
          node_type: null,
          updated_at: '2026-11-20T12:00:00Z',
          writer_key: 'the server',
        })),
      );

      expect(recordsRestored(missionNumber, box), label).toBe('stillChanged');
      expect(paths, label).toEqual(
        expect.arrayContaining(recordsBackupFiles(missionNumber).map(({ path }) => path)),
      );
      expect(paths.includes(DATADIR_PATH), label).toBe(
        recordsStorage(missionNumber) === 'database',
      );
      expect(missionFilePaths(target(missionNumber), SECRET), label).toEqual(paths);
    }
  });

  it('runs its service under an account of its own when an implant was left, as a cleanup target does', () => {
    for (const missionNumber of endingIn('cleanup').slice(0, 30)) {
      const names = accountsIn(buildMissionKeyBoxFs(missionNumber)).map(({ username }) => username);

      expect(names, `contract ${missionNumber}`).toContain(
        cleanupJob(missionNumber).role.serviceAccount,
      );
    }
  });

  it('holds what the intruder left, exactly as a cleanup target does, and nothing else', async () => {
    for (const missionNumber of endingIn('cleanup').slice(0, 30)) {
      const label = `contract ${missionNumber}`;
      const left = cleanupFiles(missionNumber, SECRET);

      expect(missionFiles(target(missionNumber), ENV), label).toEqual(left);
      expect(missionFilePaths(target(missionNumber), SECRET), label).toEqual(
        left.map(({ path }) => path),
      );
    }
  });

  it('is laid without reading when the offer was posted', async () => {
    const [missionNumber = 0] = endingIn('cleanup');
    const reads: number[] = [];

    const laid = await missionFilesForBox(
      boxAt(missionNumber, missionShape(missionNumber).keyBox.octet),
      {
        ...ENV,
        readPostedAt: async (asked) => {
          reads.push(asked);
          return { data: POSTED_AT, error: null };
        },
      },
    );

    expect(reads).toEqual([]);
    expect(laid).toEqual({ data: cleanupFiles(missionNumber, SECRET), error: null });
  });
});

const laidOnEdge = (missionNumber: number, postedAt: EpochMs = POSTED_AT, secret = SECRET) =>
  missionFiles(edge(missionNumber), { ...ENV, keySecret: secret }, postedAt);

const logAt = (missionNumber: number, path: string, postedAt: EpochMs = POSTED_AT) => {
  const laid = laidOnEdge(missionNumber, postedAt).find((each) => each.path === path);
  if (laid === undefined) throw new Error(`contract ${missionNumber} lays nothing at ${path}`);
  return laid;
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const SYSLOG_LINE = /^(\w{3}) ([ \d]\d) (\d\d):(\d\d):(\d\d) (\S+) (\S+)\[(\d+)\]: (.*)$/;
const REDIS_LINE = /^(\d+):M ([ \d]\d) (\w{3}) 2026 (\d\d):(\d\d):(\d\d)\.000 [*#] (.*)$/;

type LogLine = {
  readonly time: number;
  readonly hostname: string | null;
  readonly program: string;
  readonly pid: string;
  readonly message: string;
};

const linesOf = (content: string): readonly string[] =>
  content.split('\n').filter((line) => line !== '');

/** The time a line carries, read back: every one falls in 2026. */
const timeOf = (month = '', day = '', ...clock: readonly (string | undefined)[]): number => {
  const [hours, minutes, seconds] = clock.map(Number);
  return Date.UTC(2026, MONTHS.indexOf(month), Number(day), hours, minutes, seconds);
};

const authLines = (missionNumber: number, postedAt: EpochMs = POSTED_AT): readonly LogLine[] =>
  linesOf(logAt(missionNumber, AUTH_LOG, postedAt).content).map((line) => {
    const match = SYSLOG_LINE.exec(line);
    if (match === null) throw new Error(`not a syslog line: ${line}`);
    const [, month, day, hours, minutes, seconds, hostname, program, pid, message] = match;
    return {
      time: timeOf(month, day, hours, minutes, seconds),
      hostname: hostname ?? '',
      program: program ?? '',
      pid: pid ?? '',
      message: message ?? '',
    };
  });

const redisLines = (missionNumber: number, postedAt: EpochMs = POSTED_AT): readonly LogLine[] =>
  linesOf(logAt(missionNumber, REDIS_LOG, postedAt).content).map((line) => {
    const match = REDIS_LINE.exec(line);
    if (match === null) throw new Error(`not a redis line: ${line}`);
    const [, pid, day, month, hours, minutes, seconds, message] = match;
    return {
      time: timeOf(month, day, hours, minutes, seconds),
      hostname: null,
      program: 'redis',
      pid: pid ?? '',
      message: message ?? '',
    };
  });

const bothLogs = (missionNumber: number, postedAt: EpochMs = POSTED_AT): readonly LogLine[] => [
  ...authLines(missionNumber, postedAt),
  ...redisLines(missionNumber, postedAt),
];

/** The address a line is about. */
const addressIn = ({ message }: LogLine): string | null =>
  /\b(\d+\.\d+\.\d+\.\d+)\b/.exec(message)?.[1] ?? null;

const hourOf = (time: number): number => new Date(time).getUTCHours();
const startOfDay = (time: number): number => time - (time % DAY_MS);

const isAccepted = ({ message }: LogLine): boolean =>
  /^Accepted password for root from/.test(message);
const isFailedLogin = ({ message }: LogLine): boolean =>
  /^Failed password for root from/.test(message);
const isShell = ({ message }: LogLine): boolean => /shell opened as root$/.test(message);
const isFailedExploit = ({ message }: LogLine): boolean =>
  /exploit attempt( from \S+)? failed$/.test(message);

/** Every way an outsider got root that a reader of both logs can find, as they would put it: an
 *  exploit that opened a shell, named for the service, or a login at night at the first try from
 *  an address seen nowhere else. */
const waysInRead = (missionNumber: number, postedAt: EpochMs = POSTED_AT): readonly WayIn[] => {
  const lines = bothLogs(missionNumber, postedAt);
  return lines.flatMap((line): readonly WayIn[] => {
    if (isShell(line)) return [line.program === 'redis' ? 'redis' : 'nginx'];
    const address = addressIn(line);
    const seen = lines.filter((other) => addressIn(other) === address).length;
    return isAccepted(line) && hourOf(line.time) < 6 && seen === 1 ? ['password'] : [];
  });
};

const wayInOf = (missionNumber: number): WayIn => incidentWayIn(missionNumber, SECRET);

const sampleOf = (wayIn: WayIn): readonly number[] =>
  INCIDENT_NUMBERS.filter((missionNumber) => wayInOf(missionNumber) === wayIn).slice(0, 25);

const THREE_WAYS = [...sampleOf('password'), ...sampleOf('nginx'), ...sampleOf('redis')];

describe('how the intruder came in on an incident-response job', () => {
  it('draws a leaked password, the web server or the cache, each about a third of the time', () => {
    const numbers = INCIDENT_NUMBERS;

    expect(numbers.length).toBeGreaterThan(600);
    for (const wayIn of ['password', 'nginx', 'redis'] as const) {
      const share = numbers.filter((number) => wayInOf(number) === wayIn).length / numbers.length;
      expect(share, wayIn).toBeGreaterThan(0.25);
      expect(share, wayIn).toBeLessThan(0.42);
    }
  });

  // Reading the logs is the job, so nothing a player holds may say it.
  it('draws it from the secret, so another deployment draws another', () => {
    const moved = INCIDENT_NUMBERS.filter(
      (missionNumber) =>
        incidentWayIn(missionNumber, SECRET) !== incidentWayIn(missionNumber, 'another-secret'),
    );

    expect(moved.length / INCIDENT_NUMBERS.length).toBeGreaterThan(0.5);
    expect(laidOnEdge(INCIDENT_NUMBERS[0] ?? 0, POSTED_AT, 'another-secret')).not.toEqual(
      laidOnEdge(INCIDENT_NUMBERS[0] ?? 0),
    );
  });

  it('shows exactly one way an outsider got root, in the two logs of the edge machine', () => {
    expect(THREE_WAYS.length).toBe(75);
    for (const postedAt of [POSTED_AT, POSTED_BEFORE_DAWN]) {
      for (const missionNumber of THREE_WAYS) {
        expect(waysInRead(missionNumber, postedAt), `contract ${missionNumber}`).toEqual([
          wayInOf(missionNumber),
        ]);
      }
    }
  });

  it('names the hole of the release the service runs when it was one', () => {
    for (const [pkg, version] of [
      ['nginx', '1.28.7'],
      ['redis', '7.2.5'],
    ] as const) {
      const hole = liveCve(pkg, version, MISSION_ROUTE_DAY)?.cve ?? '';
      expect(hole).toMatch(/^CVE-/);
      for (const missionNumber of sampleOf(pkg)) {
        const [line] = bothLogs(missionNumber).filter(isShell);
        expect(line?.message, `contract ${missionNumber}`).toContain(hole);
      }
    }
  });

  it('opens and closes the session of an intruder who had the password, fifteen to forty minutes apart', () => {
    for (const missionNumber of sampleOf('password')) {
      const label = `contract ${missionNumber}`;
      const lines = authLines(missionNumber);
      const login = lines.find((line) => isAccepted(line) && hourOf(line.time) < 6);
      const sessionLines = lines.filter(
        ({ pid, message }) => pid === login?.pid && /session (opened|closed)/.test(message),
      );

      expect(
        sessionLines.map(({ message }) => /session (opened|closed)/.exec(message)?.[1]),
        label,
      ).toEqual(['opened', 'closed']);
      const stay = (sessionLines[1]?.time ?? 0) - (login?.time ?? 0);
      expect(stay, label).toBeGreaterThanOrEqual(15 * MINUTE_MS);
      expect(stay, label).toBeLessThanOrEqual(40 * MINUTE_MS);
    }
  });

  it('happened between 01:00 and 04:00 on the last night before the posting, as the report prints it', () => {
    for (const [postedAt, night] of [
      [POSTED_AT, startOfDay(POSTED_AT)],
      [POSTED_BEFORE_DAWN, startOfDay(POSTED_BEFORE_DAWN) - DAY_MS],
    ] as const) {
      const hours = new Set<number>();
      for (const missionNumber of THREE_WAYS) {
        const label = `contract ${missionNumber}`;
        const line = bothLogs(missionNumber, postedAt).find(
          (each) => isShell(each) || (isAccepted(each) && hourOf(each.time) < 6),
        );
        const time = line?.time ?? 0;

        expect(time - night, label).toBeGreaterThanOrEqual(HOUR_MS);
        expect(time - night, label).toBeLessThan(4 * HOUR_MS);
        hours.add(hourOf(time));
        expect(incidentBreakIn(missionNumber, SECRET, postedAt), label).toBe(
          `${new Date(time).toISOString().slice(0, 19).replace('T', ' ')} UTC`,
        );
      }
      expect(hours).toEqual(new Set([1, 2, 3]));
    }
  });
});

describe('what the server lays on an incident-response job’s edge machine', () => {
  it('lays the same two rotated logs on every one, readable as the live ones are, and no live log', () => {
    for (const missionNumber of THREE_WAYS) {
      const laid = laidOnEdge(missionNumber);
      expect(laid.map(({ path, perms }) => [path, perms])).toEqual([
        [AUTH_LOG, AUTH_LOG_PERMISSIONS],
        [REDIS_LOG, REDIS_LOG_PERMISSIONS],
      ]);
      expect(missionFilePaths(edge(missionNumber), SECRET)).toEqual([AUTH_LOG, REDIS_LOG]);
      expect(missionFilePaths(edge(missionNumber))).toEqual([AUTH_LOG, REDIS_LOG]);
    }
  });

  it('dates every line before the posting, in time order, within the five days before it', () => {
    for (const postedAt of [POSTED_AT, POSTED_BEFORE_DAWN]) {
      for (const missionNumber of THREE_WAYS) {
        for (const lines of [
          authLines(missionNumber, postedAt),
          redisLines(missionNumber, postedAt),
        ]) {
          const times = lines.map(({ time }) => time);
          const label = `contract ${missionNumber}`;

          expect(times, label).toEqual([...times].sort((first, second) => first - second));
          for (const time of times) {
            expect(time, label).toBeLessThan(postedAt);
            expect(time, label).toBeGreaterThanOrEqual(startOfDay(postedAt) - 5 * DAY_MS);
          }
        }
      }
    }
  });

  it('writes sshd’s and the web server’s lines under the machine’s own name', () => {
    for (const missionNumber of THREE_WAYS) {
      const octet = missionShape(missionNumber).frontBox?.octet ?? 0;
      const lines = authLines(missionNumber);

      expect(new Set(lines.map(({ hostname }) => hostname))).toEqual(
        new Set([hostnameAt(missionNumber, octet)]),
      );
      for (const line of lines) {
        expect(line.program, line.message).toBe(
          isShell(line) || isFailedExploit(line) ? 'nginx' : 'sshd',
        );
      }
    }
  });

  // Were an attempt on the hole that was used the only one, its service would give it away.
  it('shows one to three failed exploit attempts on each service, whichever was used, none by the one who got in', () => {
    const counts = new Set<number>();
    for (const missionNumber of THREE_WAYS) {
      const label = `contract ${missionNumber}`;
      const gotIn = bothLogs(missionNumber)
        .filter((line) => isShell(line) || (isAccepted(line) && hourOf(line.time) < 6))
        .map(addressIn);

      for (const lines of [authLines(missionNumber), redisLines(missionNumber)]) {
        const failed = lines.filter(isFailedExploit);
        counts.add(failed.length);
        expect(failed.length, label).toBeGreaterThanOrEqual(1);
        expect(failed.length, label).toBeLessThanOrEqual(3);
        for (const line of failed) expect(gotIn, label).not.toContain(addressIn(line));
      }
    }
    expect(counts).toEqual(new Set([1, 2, 3]));
  });

  it('fills the rest with three to six scanners on each log who never get in', () => {
    for (const missionNumber of THREE_WAYS) {
      const label = `contract ${missionNumber}`;
      const knocksOn = [
        authLines(missionNumber).filter(isFailedLogin),
        redisLines(missionNumber).filter(({ message }) => /authentication failed$/.test(message)),
      ];

      for (const knocks of knocksOn) {
        const scanners = new Set(knocks.map(addressIn));
        expect(scanners.size, label).toBeGreaterThanOrEqual(3);
        expect(scanners.size, label).toBeLessThanOrEqual(6);
        for (const scanner of scanners) {
          const tries = knocks.filter((line) => addressIn(line) === scanner);
          expect(tries.length, label).toBeLessThanOrEqual(4);
          for (const [index, { time }] of tries.slice(1).entries()) {
            expect(time - (tries[index]?.time ?? 0), label).toBeGreaterThanOrEqual(4 * SECOND_MS);
            expect(time - (tries[index]?.time ?? 0), label).toBeLessThanOrEqual(20 * SECOND_MS);
          }
        }
        // Nobody who failed ever got in.
        const gotIn = bothLogs(missionNumber)
          .filter((line) => isAccepted(line) || isShell(line))
          .map(addressIn);
        for (const scanner of scanners) expect(gotIn, label).not.toContain(scanner);
      }
      expect(
        redisLines(missionNumber).filter(
          (line) =>
            !isShell(line) &&
            !isFailedExploit(line) &&
            !/authentication failed$/.test(line.message),
        ),
        label,
      ).toEqual([]);
    }
  });

  it('has one or two staff log in at the first try in working hours on two to four days, and out within the hour', () => {
    for (const missionNumber of THREE_WAYS) {
      const label = `contract ${missionNumber}`;
      const lines = authLines(missionNumber);
      const staff = lines.filter((line) => isAccepted(line) && hourOf(line.time) >= 6);

      expect(new Set(staff.map(addressIn)).size, label).toBeGreaterThanOrEqual(1);
      expect(new Set(staff.map(addressIn)).size, label).toBeLessThanOrEqual(2);
      const days = new Set(staff.map(({ time }) => startOfDay(time)));
      expect(days.size, label).toBe(staff.length);
      expect(days.size, label).toBeGreaterThanOrEqual(2);
      expect(days.size, label).toBeLessThanOrEqual(4);
      for (const { time, pid } of staff) {
        expect(hourOf(time), label).toBeGreaterThanOrEqual(9);
        expect(hourOf(time), label).toBeLessThan(17);
        const closed = lines.find(
          (line) => line.pid === pid && line.time >= time && /session closed/.test(line.message),
        );
        expect((closed?.time ?? 0) - time, label).toBeGreaterThanOrEqual(10 * MINUTE_MS);
        expect((closed?.time ?? 0) - time, label).toBeLessThanOrEqual(HOUR_MS);
      }
    }
  });

  it('draws every outside address from the world, none a network answers at', () => {
    for (const missionNumber of THREE_WAYS) {
      for (const line of bothLogs(missionNumber)) {
        const address = addressIn(line);
        if (address === null) continue;
        expect(isPublicIp(address), address).toBe(true);
        expect(isMissionAddress(address), address).toBe(false);
        expect(isBoardAddress(address), address).toBe(false);
        expect(networkAt(address), address).toBeUndefined();
      }
    }
  });

  it('is laid from when the offer was posted, which only the edge machine’s door reads', async () => {
    const [missionNumber = 0] = SAMPLE;
    const reads: number[] = [];
    const box = boxAt(missionNumber, missionShape(missionNumber).frontBox?.octet ?? 0);
    const reading = (data: number | null, error: unknown) => async (asked: number) => {
      reads.push(asked);
      return { data, error };
    };

    expect(
      await missionFilesForBox(box, { ...ENV, readPostedAt: reading(POSTED_AT, null) }),
    ).toEqual({ data: laidOnEdge(missionNumber), error: null });
    expect(reads).toEqual([missionNumber]);
    expect(await missionFilesForBox(box, { ...ENV, readPostedAt: reading(null, null) })).toEqual({
      data: null,
      error: 'mission_row_missing',
    });
    expect(
      await missionFilesForBox(box, {
        ...ENV,
        keySecret: undefined,
        readPostedAt: reading(POSTED_AT, null),
      }),
    ).toEqual({ data: null, error: 'mission_secret_missing' });
    expect(reads).toEqual([missionNumber, missionNumber]);
  });
});
