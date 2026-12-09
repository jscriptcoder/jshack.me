/**
 * The lines a contract box's own live logs hold before anybody came in: what the people who work
 * there, the internet and the box's own network left in them on the day before the client posted
 * the job.
 *
 * Written once, as journal rows, when the job is accepted (`staffLogWriterKey`), so a contractor's
 * lines always land after them and an emptied log is as much a tell as a left line: to leave no
 * trace, a contractor cuts each log back to the staff's last line.
 *
 * Only what is already true of the box: the staff log in as root, from their homes onto the box
 * that faces the internet and from the front box onto the one behind it, as the forensics trail
 * has them do; strangers knock at the box facing the internet and never get in; the web log names
 * the pages the box serves, at their sizes; the database log queries the tables of the
 * application the box was built with. The box is read as generated, never with what the server
 * lays on it, so no line can name the key, the file or the table it is kept in. A log whose daemon
 * does not run stays empty, as it would on any box.
 *
 * Where a trail lies in a rotated log, the live logs begin after its last line, and the trail's
 * own staff keep coming: a forensics or incident job's live logs carry on from the trail rather
 * than overlap it. A day's lines are drawn and those before the rotation are dropped, so a live log
 * beside a late trail holds what fits, and a log whose daemon runs keeps at least one line.
 *
 * Server-only: the lines are dated from when the offer was posted, which only the server holds.
 */

import { asGameTime } from '../types.js';
import type { Directory, FileNode, FilePermissions } from '../filesystem/types.js';
import { createPrng, type Prng } from '../generation/prng.js';
import { buildMissionFrontBoxFs, buildMissionKeyBoxFs } from '../generation/missionKeyBoxFs.js';
import { REDIS_SAVE_RULES } from '../generation/pools/logLines.js';
import { lanSubnetPrefix } from '../network/lanAddress.js';
import { databaseIn } from '../mysql/datadir.js';
import { formatAccessLogLine } from '../logging/accessLog.js';
import { formatRootSessionLine, formatSshdAuthLine } from '../logging/authLog.js';
import { formatKernelLine } from '../logging/kernLog.js';
import { formatMysqlConnectLine, formatMysqlStatementLine } from '../logging/mysqlLog.js';
import { formatRedisConnectLine, formatRedisNoticeLine } from '../logging/redisLog.js';
import { formatSnmpdArrivalLine } from '../logging/snmpdLog.js';
import { formatVsftpdConnectLine, formatVsftpdLoginLine } from '../logging/vsftpdLog.js';
import { missionEssid } from './missionNetwork.js';
import { staffLogWriterKey } from '../logging/staffLogWriter.js';
import { missionKind, missionTopology } from './missionShape.js';
import { requireMissionSecret } from './missionSecret.js';
import { forensicsStaffView } from './forensicsTrail.js';
import { incidentStaffView } from './incidentTrail.js';
import { generateHomeLan } from '../generation/generateHomeLan.js';
import { resolveLanHostIdentity } from '../generation/lanHostIdentity.js';
import { hostnamesOn, moreAddresses, type TrailStaffView } from './intruderLogs.js';
import type { MissionFile } from './missionLeak.js';

export type StaffLogsRequest = {
  readonly missionNumber: number;
  /** Which of the contract's boxes: the key box, or a two-hop contract's front box. */
  readonly role: 'key' | 'front';
  /** When the client posted the job: the staff's lines end just before it. */
  readonly postedAt: number;
  /** A trail laid in one of the contract's rotated logs, or null where there is none. */
  readonly trail: TrailStaffView | null;
};

const SECOND_MS = 1_000;
const DAY_SECONDS = 86_400;
const LOOPBACK = '127.0.0.1';

/** One line before it is written: the second it happened, and the line. */
type Entry = { readonly second: number; readonly line: string };

/** Where the staff come from and who else reaches the box. */
type Reach = {
  /** Whether the box takes connections from the internet: the key box of a one-hop contract,
   *  or a two-hop contract's front box. */
  readonly facesInternet: boolean;
  /** Where a member of staff logs in from. */
  readonly staffFrom: () => string;
  /** Where a client of the box's services comes from. */
  readonly clientFrom: () => string;
  /** Where a stranger knocking at it comes from, on a box facing the internet. */
  readonly strangerFrom: () => string;
};

/** The second span the day's lines are drawn over, and the second the live log began. */
type Window = { readonly first: number; readonly last: number; readonly rotated: number };

type Context = {
  readonly prng: Prng;
  readonly hostname: string;
  readonly gateway: string;
  readonly window: Window;
  readonly reach: Reach;
  readonly box: Directory;
};

const timeAt = (second: number) => asGameTime(second * SECOND_MS);

const pidFrom = (prng: Prng): number => prng.nextInt(1_000, 32_000);

/** Any second of the day's window, at least `margin` seconds before its end. */
const anySecond = ({ prng, window }: Context, margin = 0): number =>
  prng.nextInt(window.first, Math.max(window.first, window.last - margin));

/** `second` plus `seconds`, never past the window's end. */
const laterBy = ({ window }: Context, second: number, seconds: number): number =>
  Math.min(second + seconds, window.last);

const many = <T>(count: number, draw: () => readonly T[]): readonly T[] =>
  Array.from({ length: count }, draw).flat();

const childAt = (root: Directory, path: readonly string[]): FileNode | undefined =>
  path.reduce<FileNode | undefined>(
    (node, name) => (node?.kind === 'directory' ? node.entries.get(name) : undefined),
    root,
  );

/** The pages the box serves, each as a path asked for and its size. */
const pagesOf = (box: Directory): readonly { readonly path: string; readonly size: number }[] => {
  const root = childAt(box, ['var', 'www', 'html']);
  if (root?.kind !== 'directory') return [];
  return [...root.entries]
    .filter(([, node]) => node.kind === 'file')
    .map(([name, node]) => ({
      path: name === 'index.html' ? '/' : `/${name}`,
      size: node.kind === 'file' ? node.content.length : 0,
    }));
};

const sshSession = (context: Context, from: string): readonly Entry[] => {
  const { prng, hostname } = context;
  const second = anySecond(context, 60);
  const closed = laterBy(context, second, prng.nextInt(60, 3_600));
  const pid = pidFrom(prng);
  const session = (at: number, phase: 'opened' | 'closed'): Entry => ({
    second: at,
    line: formatRootSessionLine({ time: timeAt(at), hostname, service: 'sshd', pid, phase }),
  });
  return [
    {
      second,
      line: formatSshdAuthLine({
        outcome: 'success',
        user: 'root',
        fromIp: from,
        hostname,
        time: timeAt(second),
        pid,
      }),
    },
    session(second, 'opened'),
    session(closed, 'closed'),
  ];
};

const failedTry = (context: Context): Entry => {
  const second = anySecond(context);
  return {
    second,
    line: formatSshdAuthLine({
      outcome: 'failure',
      user: 'root',
      fromIp: context.reach.strangerFrom(),
      hostname: context.hostname,
      time: timeAt(second),
      pid: pidFrom(context.prng),
    }),
  };
};

/** The staff's sessions and, on a box facing the internet, the strangers' failed tries: 30 to
 *  80 lines over a whole day. */
const authLog = (context: Context): readonly Entry[] => {
  const { prng, reach } = context;
  if (!reach.facesInternet) {
    return many(prng.nextInt(10, 26), () => sshSession(context, reach.staffFrom()));
  }
  return [
    ...many(prng.nextInt(6, 12), () => sshSession(context, reach.staffFrom())),
    ...Array.from({ length: prng.nextInt(12, 44) }, () => failedTry(context)),
  ];
};

/** Requests for the pages the box serves, 30 to 80 over a day; none where it serves no web. */
const accessLog = (context: Context): readonly Entry[] => {
  const { prng, box, reach } = context;
  const pages = pagesOf(box);
  if (pages.length === 0) return [];
  return Array.from({ length: prng.nextInt(30, 80) }, () => {
    const second = anySecond(context);
    const { path, size } = prng.pick(pages);
    return {
      second,
      line: formatAccessLogLine({
        time: timeAt(second),
        sourceIp: reach.clientFrom(),
        path,
        status: 200,
        size,
      }),
    };
  });
};

/** The firewall dropping the gateway's routine announcements to the LAN, which every box
 *  behind a consumer router logs: 5 to 20 a day. */
const kernLog = (context: Context): readonly Entry[] =>
  Array.from({ length: context.prng.nextInt(5, 20) }, () => {
    const second = anySecond(context);
    return {
      second,
      line: formatKernelLine({
        time: timeAt(second),
        hostname: context.hostname,
        message: `[iptables] DROP IN=eth0 SRC=${context.gateway} DST=239.255.255.250 PROTO=UDP DPT=1900`,
      }),
    };
  });

/** Clients reaching the anonymous ftp server and logging in, 3 to 10 visits a day. */
const vsftpdLog = (context: Context): readonly Entry[] =>
  many(context.prng.nextInt(3, 10), () => {
    const second = anySecond(context, 5);
    const pid = pidFrom(context.prng);
    const fromIp = context.reach.clientFrom();
    const loggedIn = laterBy(context, second, context.prng.nextInt(1, 5));
    return [
      { second, line: formatVsftpdConnectLine({ fromIp, time: timeAt(second), pid }) },
      {
        second: loggedIn,
        line: formatVsftpdLoginLine({
          outcome: 'success',
          user: 'anonymous',
          fromIp,
          hostname: context.hostname,
          time: timeAt(loggedIn),
          pid,
        }),
      },
    ];
  });

/** The application on the box opening sessions on its own database, 2 to 5 a day, each asking
 *  two or three things of its tables. */
const mysqlLog = (context: Context): readonly Entry[] => {
  const { prng, box } = context;
  const database = databaseIn(box);
  if (database === null) return [];
  const tables = Object.keys(database.tables);
  return many(prng.nextInt(2, 5), () => {
    const second = anySecond(context, 10);
    const pid = prng.nextInt(10, 999);
    const statements = Array.from({ length: prng.nextInt(2, 3) }, () => {
      if (tables.length === 0) return 'SHOW TABLES';
      const table = prng.pick(tables);
      return prng.pick(['SHOW TABLES', `DESCRIBE ${table}`, `SELECT * FROM ${table}`]);
    });
    return [
      {
        second,
        line: formatMysqlConnectLine({
          user: 'root',
          fromIp: LOOPBACK,
          time: timeAt(second),
          pid,
          database: database.name,
        }),
      },
      ...statements.map((detail, index) => {
        const at = laterBy(context, second, index + 1);
        return {
          second: at,
          line: formatMysqlStatementLine({ time: timeAt(at), pid, tag: 'Query', detail }),
        };
      }),
    ];
  });
};

/** The store saving itself to disk once or twice a day, and clients connecting to it. */
const redisLog = (context: Context): readonly Entry[] => {
  const { prng } = context;
  const pid = pidFrom(prng);
  const notice = (second: number, process: 'M' | 'C', processPid: number, message: string) => ({
    second,
    line: formatRedisNoticeLine({ pid: processPid, process, time: timeAt(second), message }),
  });
  const saves = many(prng.nextInt(1, 2), () => {
    const second = anySecond(context, 2);
    const child = pidFrom(prng);
    const { changes, seconds } = prng.pick(REDIS_SAVE_RULES);
    const saved = laterBy(context, second, 1);
    return [
      notice(second, 'M', pid, `${changes} changes in ${seconds} seconds. Saving...`),
      notice(second, 'M', pid, `Background saving started by pid ${child}`),
      notice(saved, 'C', child, 'DB saved on disk'),
      notice(saved, 'M', pid, 'Background saving terminated with success'),
    ];
  });
  const connects = Array.from({ length: prng.nextInt(1, 8) }, () => {
    const second = anySecond(context);
    return {
      second,
      line: formatRedisConnectLine({ fromIp: LOOPBACK, time: timeAt(second), pid }),
    };
  });
  return [...saves, ...connects];
};

/** Requests reaching the agent, 5 to 20 a day: strangers probing it on a box facing the
 *  internet, the front box on the one behind it. */
const snmpdLog = (context: Context): readonly Entry[] =>
  Array.from({ length: context.prng.nextInt(5, 20) }, () => {
    const second = anySecond(context);
    return {
      second,
      line: formatSnmpdArrivalLine({
        fromIp: context.reach.facesInternet
          ? context.reach.strangerFrom()
          : context.reach.clientFrom(),
        hostname: context.hostname,
        time: timeAt(second),
        pid: pidFrom(context.prng),
      }),
    };
  });

const WRITERS: Readonly<Record<string, (context: Context) => readonly Entry[]>> = {
  'auth.log': authLog,
  'access.log': accessLog,
  'kern.log': kernLog,
  'vsftpd.log': vsftpdLog,
  'mysql.log': mysqlLog,
  'redis.log': redisLog,
  'snmpd.log': snmpdLog,
};

/** Lines in the order they happened. The sort is stable, so lines of one second keep the order
 *  they were written in. */
const inOrder = (entries: readonly Entry[]): readonly Entry[] =>
  [...entries].sort((first, second) => first.second - second.second);

/** A log's lines from the rotation on. Where the day's lines all fell before it, the log is
 *  drawn again over the minutes left and keeps the last of those: a running daemon's log is
 *  never empty. */
const writtenLog = (writer: (context: Context) => readonly Entry[], context: Context): string => {
  const { rotated } = context.window;
  const kept = inOrder(writer(context)).filter(({ second }) => second > rotated);
  const lines =
    kept.length > 0
      ? kept
      : inOrder(writer({ ...context, window: { ...context.window, first: rotated + 1 } })).slice(
          -1,
        );
  return lines.map(({ line }) => `${line}\n`).join('');
};

/** The live logs of the box, as its staff left them before the client posted the job. */
export const staffLogs = (request: StaffLogsRequest): readonly MissionFile[] => {
  const { missionNumber, role, postedAt, trail } = request;
  const { keyBoxOctet, frontBoxOctet } = missionTopology(missionNumber);
  const octet = role === 'key' ? keyBoxOctet : frontBoxOctet;
  if (octet === null) throw new Error(`contract ${missionNumber} has no front box`);
  const box =
    role === 'key' ? buildMissionKeyBoxFs(missionNumber) : buildMissionFrontBoxFs(missionNumber);
  const subnet = lanSubnetPrefix(missionEssid(missionNumber));
  const prng = createPrng(`mission-staff-${missionNumber}-${role}-${postedAt}`);

  const last = Math.floor((postedAt - 1) / SECOND_MS);
  const rotated = Math.max(
    last - DAY_SECONDS,
    trail === null ? -1 : Math.floor(trail.endsAt / SECOND_MS),
  );
  const window: Window = { first: last - DAY_SECONDS + 1, last, rotated };

  const facesInternet = role === 'front' || frontBoxOctet === null;
  const homes = trail?.staffHomes ?? moreAddresses(prng, [], prng.nextInt(1, 3));
  const strangers = moreAddresses(prng, homes, prng.nextInt(3, 8));
  const visitors = moreAddresses(prng, [...homes, ...strangers], prng.nextInt(4, 12));
  const front = `${subnet}.${frontBoxOctet ?? 0}`;
  const reach: Reach = {
    facesInternet,
    staffFrom: () => (facesInternet ? prng.pick(homes) : front),
    clientFrom: () => (facesInternet ? prng.pick(visitors) : front),
    strangerFrom: () => prng.pick(strangers),
  };
  const context: Context = {
    prng,
    hostname: hostnamesOn(missionNumber)(octet),
    gateway: `${subnet}.1`,
    window,
    reach,
    box,
  };

  const logs = childAt(box, ['var', 'log']);
  if (logs?.kind !== 'directory') return [];
  return [...logs.entries].flatMap(([name, node]) => {
    if (node.kind !== 'file') return [];
    const writer = WRITERS[name];
    if (writer === undefined) throw new Error(`no staff lines for /var/log/${name}`);
    return [{ path: `/var/log/${name}`, content: writtenLog(writer, context), perms: node.perms }];
  });
};

/** One live log's staff lines, as the journal row the accept writes for it. */
export type StaffLogRow = {
  readonly machine_id: string;
  readonly path: string;
  /** The staff's key on the contract's network, which nobody else writes under. */
  readonly writer_key: string;
  /** Every live log is root's, as the box was built with it. */
  readonly owner: string;
  readonly content: string;
  readonly permissions: FilePermissions;
};

/** The machine id of the box at `octet` on the contract's network. */
const machineAt = (missionNumber: number, octet: number): string => {
  const essid = missionEssid(missionNumber);
  const lan = generateHomeLan(essid);
  const host = lan.hosts.find((candidate) => candidate.ip === `${lan.subnet}.${octet}`);
  if (host === undefined) throw new Error(`contract ${missionNumber} has no box at .${octet}`);
  return resolveLanHostIdentity(host, essid).machineId;
};

/** The trail a forensics or incident job lays in a rotated log, as the live logs carry on from
 *  it; null for every other job. Both need the deployment's secret, as the trail itself does. */
const trailOf = (
  missionNumber: number,
  postedAt: number,
  secret: string | undefined,
): TrailStaffView | null => {
  const kind = missionKind(missionNumber);
  if (kind === 'forensics') {
    return forensicsStaffView(missionNumber, requireMissionSecret(secret), postedAt);
  }
  if (kind === 'incident') {
    return incidentStaffView(missionNumber, requireMissionSecret(secret), postedAt);
  }
  return null;
};

/**
 * The rows accepting the contract writes: each live log of every box the client's stealth check
 * reads, holding its staff's lines. The key box always, and the front box on two hops. Nothing on
 * a portforward job, whose check reads the router.
 */
export const staffLogRows = (
  missionNumber: number,
  postedAt: number,
  secret: string | undefined,
): readonly StaffLogRow[] => {
  if (missionKind(missionNumber) === 'portforward') return [];
  const { keyBoxOctet, frontBoxOctet } = missionTopology(missionNumber);
  const trail = trailOf(missionNumber, postedAt, secret);
  const writerKey = staffLogWriterKey(missionEssid(missionNumber));
  const boxes = [
    { role: 'key' as const, octet: keyBoxOctet },
    ...(frontBoxOctet === null ? [] : [{ role: 'front' as const, octet: frontBoxOctet }]),
  ];
  return boxes.flatMap(({ role, octet }) => {
    const machineId = machineAt(missionNumber, octet);
    return staffLogs({ missionNumber, role, postedAt, trail }).map(({ path, content, perms }) => ({
      machine_id: machineId,
      path,
      writer_key: writerKey,
      owner: 'root',
      content,
      permissions: perms,
    }));
  });
};
