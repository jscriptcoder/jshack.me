/**
 * How an intruder got into an incident-response job's edge machine, and the two rotated logs that
 * tell it: `auth.log.1`, where sshd and the web server write, and `redis.log.1`.
 *
 * SERVER ONLY by discipline. Which of the three ways in was used, every address and every time are
 * drawn from the deployment's mission secret, so a player holding the bundle cannot read the
 * answer. Every edge machine runs both holes and is laid both logs, so nothing but their lines
 * says which: reading them is the job.
 *
 * The noise is what hides it. Scanners fail to log in on both, someone's exploit fails on both
 * services, and staff log in during the day. The one way in is an exploit that opened a shell, or
 * a root login at the first try, at night, from an address seen nowhere else.
 */

import { asGameTime } from '../types.js';
import type { Prng } from '../generation/prng.js';
import { liveCve } from '../cve/liveCve.js';
import {
  REDIS_LOG_PERMISSIONS,
  formatRedisAttemptLine,
  formatRedisExploitLine,
} from '../logging/redisLog.js';
import { syslogExploitLine, type ExploitEvent } from '../logging/exploitLog.js';
import {
  MISSION_ROUTE_DAY,
  incidentHoles,
  missionKind,
  missionTopology,
  type MissionBoxRef,
} from './missionShape.js';
import {
  DAY_MS,
  MINUTE_MS,
  ROTATED_AUTH_LOG,
  anyMoment,
  authLogFile,
  breakInBefore,
  hostnamesOn,
  knocksFrom,
  lastMoment,
  moreAddresses,
  pidOf,
  sessionFrom,
  someDays,
  stamp,
  startOfDay,
  workdayStay,
  writtenLog,
  type TrailStaffView,
  type FailedTry,
  type LogEvent,
  type LogWindow,
} from './intruderLogs.js';
import { streamUnder } from './secretDraws.js';
import type { MissionFile } from './missionLeak.js';

/** Where the cache's lines lie: its live log's last rotation. */
const ROTATED_REDIS_LOG = '/var/log/redis.log.1';

/** The ways an intruder can have come in: root's password, which had leaked, or the hole in one of
 *  the two services every edge machine runs on it. */
const WAYS_IN = ['password', 'nginx', 'redis'] as const;

export type WayIn = (typeof WAYS_IN)[number];

/** How the intruder came in, under this deployment's secret: each way equally likely. */
export const incidentWayIn = (missionNumber: number, secret: string): WayIn =>
  streamUnder(secret, `incident-way-in-${missionNumber}`).pick(WAYS_IN);

/** A service of the edge machine as its log reads: what a break-in through it looks like. */
type HoledService = Extract<WayIn, 'nginx' | 'redis'>;

const EXPLOIT_LINES: Readonly<Record<HoledService, (event: ExploitEvent) => string>> = {
  nginx: syslogExploitLine,
  redis: formatRedisExploitLine,
};

/** The hole the service's laid release has, as its log names it. */
const holeOf = (service: HoledService): string => {
  const laid = incidentHoles().find((hole) => hole.package === service);
  const hole = laid && liveCve(laid.package, laid.version, MISSION_ROUTE_DAY);
  if (hole === undefined) throw new Error(`no hole in the ${service} an edge machine runs`);
  return hole.cve;
};

/** An exploit fired at `service`: one that opened a root shell, or one that failed. */
const exploit = (
  service: HoledService,
  outcome: ExploitEvent['outcome'],
  { fromIp, time, pid }: { readonly fromIp: string; readonly time: number; readonly pid: number },
): LogEvent => ({
  time,
  message: (hostname) => {
    const context = { program: service, fromIp, hostname, time: asGameTime(time), pid };
    return EXPLOIT_LINES[service](
      outcome === 'success'
        ? { ...context, outcome, cve: holeOf(service), user: 'root' }
        : { ...context, outcome },
    );
  },
});

const failedRedisLogin: FailedTry = (fromIp, time, pid) => (hostname) =>
  formatRedisAttemptLine({
    outcome: 'failure',
    user: 'root',
    fromIp,
    hostname,
    time: asGameTime(time),
    pid,
  });

/** One to three failed exploits of `service`, each from an address of its own. */
const failedExploits = (
  prng: Prng,
  service: HoledService,
  addresses: readonly string[],
  window: LogWindow,
): readonly LogEvent[] =>
  addresses.map((fromIp) =>
    exploit(service, 'failure', { fromIp, time: anyMoment(prng, window), pid: pidOf(prng) }),
  );

/** `count` addresses off the front of `addresses`, and the rest. */
const dealt = (
  addresses: readonly string[],
  count: number,
): readonly [readonly string[], readonly string[]] => [
  addresses.slice(0, count),
  addresses.slice(count),
];

/** The edge machine's two logs, and when the intruder got in. */
type Trail = {
  readonly breakIn: number;
  readonly auth: readonly LogEvent[];
  readonly redis: readonly LogEvent[];
  readonly staffHomes: readonly string[];
};

const trailOf = (missionNumber: number, secret: string, postedAt: number): Trail => {
  const wayIn = incidentWayIn(missionNumber, secret);
  const prng = streamUnder(secret, `incident-trail-${missionNumber}`);
  const counts = {
    authScanners: prng.nextInt(3, 6),
    redisScanners: prng.nextInt(3, 6),
    nginxProbers: prng.nextInt(1, 3),
    redisProbers: prng.nextInt(1, 3),
    staff: prng.nextInt(1, 2),
  };
  const everyone = Object.values(counts).reduce((total, count) => total + count, 0);
  const [origin = '', ...others] = moreAddresses(prng, [], 1 + everyone);
  const [authScanners, afterAuth] = dealt(others, counts.authScanners);
  const [redisScanners, afterRedis] = dealt(afterAuth, counts.redisScanners);
  const [nginxProbers, afterNginx] = dealt(afterRedis, counts.nginxProbers);
  const [redisProbers, staffHomes] = dealt(afterNginx, counts.redisProbers);

  const spanDays = prng.nextInt(3, 5);
  const window = { start: startOfDay(postedAt) - spanDays * DAY_MS, postedAt };

  const breakIn = breakInBefore(prng, postedAt);
  const entry =
    wayIn === 'password'
      ? sessionFrom(prng, origin, breakIn, breakIn + prng.nextInt(15, 40) * MINUTE_MS)
      : [exploit(wayIn, 'success', { fromIp: origin, time: breakIn, pid: pidOf(prng) })];

  const staff = someDays(prng, spanDays, Math.min(prng.nextInt(2, 4), spanDays)).flatMap((day) => {
    const home = prng.pick(staffHomes);
    const { loggedIn, closed } = workdayStay(prng, window.start + day * DAY_MS);
    return sessionFrom(prng, home, loggedIn, closed);
  });

  return {
    breakIn,
    auth: [
      ...(wayIn === 'redis' ? [] : entry),
      ...staff,
      ...knocksFrom(prng, authScanners, window),
      ...failedExploits(prng, 'nginx', nginxProbers, window),
    ],
    redis: [
      ...(wayIn === 'redis' ? entry : []),
      ...knocksFrom(prng, redisScanners, window, failedRedisLogin),
      ...failedExploits(prng, 'redis', redisProbers, window),
    ],
    staffHomes,
  };
};

/** Who of the customer's staff comes and goes in the edge machine's trail, and when its last
 *  line was written, given the secret and when the offer was posted. */
export const incidentStaffView = (
  missionNumber: number,
  secret: string,
  postedAt: number,
): TrailStaffView => {
  const { auth, redis, staffHomes } = trailOf(missionNumber, secret, postedAt);
  return { staffHomes, endsAt: lastMoment([...auth, ...redis]) };
};

/** When the intruder got in, as the operator's report prints it, given when the offer was
 *  posted. */
export const incidentBreakIn = (missionNumber: number, secret: string, postedAt: number): string =>
  `${stamp(trailOf(missionNumber, secret, postedAt).breakIn)} UTC`;

/** What the server lays on an incident-response job's edge machine, given the secret and when the
 *  offer was posted: its two rotated logs. The machine inside is laid as the kind its damage is. */
export const incidentFiles = (
  missionNumber: number,
  secret: string,
  postedAt: number,
): readonly MissionFile[] => {
  const { frontBoxOctet } = missionTopology(missionNumber);
  if (frontBoxOctet === null) throw new Error(`contract ${missionNumber} has no edge machine`);
  const hostname = hostnamesOn(missionNumber)(frontBoxOctet);
  const { auth, redis } = trailOf(missionNumber, secret, postedAt);
  return [
    authLogFile(auth, hostname),
    {
      path: ROTATED_REDIS_LOG,
      content: writtenLog(redis, hostname),
      perms: REDIS_LOG_PERMISSIONS,
    },
  ];
};

/** Where `incidentFiles` lays them, for the write gate. */
export const INCIDENT_FILE_PATHS: readonly string[] = [ROTATED_AUTH_LOG, ROTATED_REDIS_LOG];

/** Whether the box is an incident-response job's edge machine, which holds the logs. */
export const isIncidentEdge = (ref: MissionBoxRef): boolean =>
  ref.role === 'front' && missionKind(ref.missionNumber) === 'incident';
