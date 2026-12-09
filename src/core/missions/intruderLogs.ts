/**
 * The lines of a log an intruder is read out of, as the server writes them: who tried, who got in
 * and how long they stayed, dated around the night before an offer was posted.
 *
 * SERVER ONLY by discipline, as the trails built from these are: every time and address is drawn
 * from a stream the caller seeds under the deployment's mission secret.
 */

import { asGameTime } from '../types.js';
import type { Prng } from '../generation/prng.js';
import { generateHomeLan } from '../generation/generateHomeLan.js';
import {
  AUTH_LOG_PERMISSIONS,
  formatRootSessionLine,
  formatSshdAuthLine,
} from '../logging/authLog.js';
import { missionEssid } from './missionNetwork.js';
import { outsideHostOf } from './secretDraws.js';
import type { MissionFile } from './missionLeak.js';

/** Where a trail lies: the live log's last rotation. */
export const ROTATED_AUTH_LOG = '/var/log/auth.log.1';

export const SECOND_MS = 1_000;
export const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/** A moment as an intruder's own tools stamp it. */
export const stamp = (time: number): string =>
  new Date(time).toISOString().slice(0, 19).replace('T', ' ');

/** `count` more outside addresses, none already among `taken`. */
export const moreAddresses = (
  prng: Prng,
  taken: readonly string[],
  count: number,
): readonly string[] =>
  Array.from({ length: count }).reduce<readonly string[]>((drawn) => {
    const next = (): string => {
      const candidate = outsideHostOf(prng);
      return [...taken, ...drawn].includes(candidate) ? next() : candidate;
    };
    return [...drawn, next()];
  }, []);

/** One line of a log before it is written: when, and what. */
export type LogEvent = {
  readonly time: number;
  readonly message: (hostname: string) => string;
};

const login =
  (accepted: boolean, fromIp: string, time: number, pid: number) =>
  (hostname: string): string =>
    formatSshdAuthLine({
      outcome: accepted ? 'success' : 'failure',
      user: 'root',
      fromIp,
      hostname,
      time: asGameTime(time),
      pid,
    });

const session =
  (phase: 'opened' | 'closed', time: number, pid: number) =>
  (hostname: string): string =>
    formatRootSessionLine({ time: asGameTime(time), hostname, service: 'sshd', pid, phase });

export const pidOf = (prng: Prng): number => prng.nextInt(1_000, 32_000);

/** A root login that got in from `fromIp` at `time`, held open until `closedAt`. */
export const sessionFrom = (
  prng: Prng,
  fromIp: string,
  time: number,
  closedAt: number,
): readonly LogEvent[] => {
  const pid = pidOf(prng);
  return [
    { time, message: login(true, fromIp, time, pid) },
    { time, message: session('opened', time, pid) },
    { time: closedAt, message: session('closed', closedAt, pid) },
  ];
};

/** What a try that failed reads as, from an address at a time. */
export type FailedTry = (fromIp: string, time: number, pid: number) => LogEvent['message'];

const failedLogin: FailedTry = (fromIp, time, pid) => login(false, fromIp, time, pid);

/** `count` failed tries from `fromIp` a few seconds apart, the last a few before `before`: root
 *  logins, unless `failed` reads as something else. */
export const failuresFrom = (
  prng: Prng,
  fromIp: string,
  before: number,
  count: number,
  failed: FailedTry = failedLogin,
): readonly LogEvent[] =>
  Array.from({ length: count })
    .reduce<readonly number[]>(
      (times) => [(times[0] ?? before) - prng.nextInt(4, 20) * SECOND_MS, ...times],
      [],
    )
    .map((time) => ({ time, message: failed(fromIp, time, pidOf(prng)) }));

export const startOfDay = (time: number): number => time - (time % DAY_MS);

/** `count` of the `days` days, each once, in no order. */
export const someDays = (prng: Prng, days: number, count: number): readonly number[] =>
  Array.from({ length: count }).reduce<readonly number[]>((chosen) => {
    const left = Array.from({ length: days }, (_unused, index) => index).filter(
      (day) => !chosen.includes(day),
    );
    return [...chosen, prng.pick(left)];
  }, []);

/** When an intruder got in: between 01:00 and 04:00 on the last night before the posting, the
 *  posting's own when it was posted after 05:00, so an hour's stay is over before it. */
export const breakInBefore = (prng: Prng, postedAt: number): number => {
  const postedDay = startOfDay(postedAt);
  const night = postedAt - postedDay >= 5 * HOUR_MS ? postedDay : postedDay - DAY_MS;
  return night + HOUR_MS + prng.nextInt(0, 3 * 3_600 - 1) * SECOND_MS;
};

/** A stay by someone who works there, on the day starting so: in between 09:00 and 17:00, for ten
 *  minutes to an hour. */
export const workdayStay = (
  prng: Prng,
  day: number,
): { readonly loggedIn: number; readonly closed: number } => {
  const loggedIn = day + 9 * HOUR_MS + prng.nextInt(0, 8 * 3_600 - 1) * SECOND_MS;
  return { loggedIn, closed: loggedIn + prng.nextInt(10, 60) * MINUTE_MS };
};

/** What the live logs beside a trail need of it: the staff who come and go in it, so the same
 *  people keep logging in after the rotation, and the moment its last line was written, which is
 *  when the log was rotated and the live one began. */
export type TrailStaffView = {
  readonly staffHomes: readonly string[];
  readonly endsAt: number;
};

/** The moment the last of `events` happened. */
export const lastMoment = (events: readonly LogEvent[]): number =>
  events.reduce((latest, { time }) => Math.max(latest, time), Number.NEGATIVE_INFINITY);

/** The days a log covers: from its first moment to when the offer was posted. */
export type LogWindow = { readonly start: number; readonly postedAt: number };

/** Any moment in the log, past its first two minutes and before its last. */
export const anyMoment = (prng: Prng, { start, postedAt }: LogWindow): number =>
  start + prng.nextInt(120, (postedAt - start) / SECOND_MS - 60) * SECOND_MS;

/** What each scanner left: one to four failed tries at any hour, never in, the earliest of four
 *  still after the log's first second. */
export const knocksFrom = (
  prng: Prng,
  scanners: readonly string[],
  window: LogWindow,
  failed: FailedTry = failedLogin,
): readonly LogEvent[] =>
  scanners.flatMap((address) => {
    const lastTry = anyMoment(prng, window);
    return failuresFrom(prng, address, lastTry, prng.nextInt(1, 4), failed);
  });

/** A log's content as written: every line in time order, under the machine's own name. */
export const writtenLog = (events: readonly LogEvent[], hostname: string): string =>
  [...events]
    .sort((first, second) => first.time - second.time)
    .map(({ message }) => `${message(hostname)}\n`)
    .join('');

/** The rotated `auth.log` holding `events`, readable as the live one is. */
export const authLogFile = (events: readonly LogEvent[], hostname: string): MissionFile => ({
  path: ROTATED_AUTH_LOG,
  content: writtenLog(events, hostname),
  perms: AUTH_LOG_PERMISSIONS,
});

/** The name of the box at each octet of the contract's LAN. */
export const hostnamesOn = (missionNumber: number): ((octet: number) => string) => {
  const lan = generateHomeLan(missionEssid(missionNumber));
  return (octet) => {
    const host = lan.hosts.find(({ ip }) => ip === `${lan.subnet}.${octet}`);
    if (host === undefined) throw new Error(`no box at .${octet} on contract ${missionNumber}`);
    return host.hostname;
  };
};
