/**
 * Auth-log line formatting — the syslog-style `/var/log/auth.log` entries that
 * `su` (user switch) and `sshd` (login attempt) write. Ported from legacy
 * `src/logging/formatters.ts`.
 *
 * Format: `MMM DD HH:MM:SS <hostname> <service>[<pid>]: <message>` (UTC) — e.g.
 * `Successful su for <target> by <from>` / `FAILED su for …` and `Accepted
 * password for <user> from <ip>` / `Failed password …` — the exact strings the
 * defender reads back via `cat /var/log/auth.log`, matched by the legacy E2E.
 *
 * The syslog line shape itself lives in `./syslog` (shared with kern.log and
 * future service logs); this module owns only the auth.log identity + messages.
 */

import { asAbsPath, type AbsPath } from '../types.js';
import type { FilePermissions } from '../filesystem/types.js';
import { formatSyslogLine } from './syslog.js';
import type { GameTime } from '../types.js';
import { escapeLogField } from './escapeLogField.js';

/** The canonical `/var/log/auth.log` storage identity — single source of truth
 *  shared by the boot seed (`generation/workstationFs`) and the server-side
 *  appender (`patches/appendAuthLog`), so the seeded file and every appended
 *  patch agree on path, owner, and perms. World-READABLE (the defender can
 *  `cat` it) but root-only WRITE: `su`'s append models a setuid-root syslog
 *  write, never a player-tier one. */
export const AUTH_LOG_PATH: AbsPath = asAbsPath('/var/log/auth.log');
export const AUTH_LOG_OWNER = 'root';
export const AUTH_LOG_PERMISSIONS: FilePermissions = {
  read: ['root', 'user', 'guest'],
  write: ['root'],
  execute: ['root'],
};

export type SuAuthEvent = {
  readonly outcome: 'success' | 'failure';
  readonly targetUser: string;
  readonly fromUser: string;
  readonly hostname: string;
  readonly time: GameTime;
  readonly pid: number;
};

/** Render an `su` switch as its `/var/log/auth.log` line. */
export const formatSuAuthLine = (event: SuAuthEvent): string =>
  formatSyslogLine({
    time: event.time,
    hostname: event.hostname,
    service: 'su',
    pid: event.pid,
    message:
      event.outcome === 'success'
        ? `Successful su for ${escapeLogField(event.targetUser)} by ${escapeLogField(event.fromUser)}`
        : `FAILED su for ${escapeLogField(event.targetUser)} by ${escapeLogField(event.fromUser)}`,
  });

/** One credential attempt as the TARGET saw it — the input every service's login
 *  formatter renders, whichever log it writes to. `hostname` is carried for the
 *  syslog-shaped writers; a daemon that logs into its own file (and so never names
 *  the host) ignores it. */
export type CredentialAttempt = {
  readonly outcome: 'success' | 'failure';
  readonly user: string;
  /** The client's source address (the player's LAN IP for a same-LAN ssh). */
  readonly fromIp: string;
  readonly hostname: string;
  readonly time: GameTime;
  readonly pid: number;
  /** What an ACCEPTED attempt opened, when the door opens something narrower than the
   *  box. Only the database door has one: a shell or file door admits you to the
   *  machine itself and has nothing further to name, so this is absent for them and
   *  their formatters never read it. */
  readonly database?: string;
  /** The fingerprint of the key an ACCEPTED ssh login offered, absent for a password. A
   *  refused key leaves no line at all, so a failure never carries one. */
  readonly keyFingerprint?: string;
};

export type SessionOpenedEvent = {
  readonly user: string;
  readonly hostname: string;
  readonly time: GameTime;
  readonly pid: number;
};

/** Render a `msfconsole --local` SHELL SUCCESS as the ordinary session-opened line
 *  opening such a session writes: a PAM `login` session-open naming the
 *  user the shell landed as. It is deliberately the plain line real login writes — the
 *  whole tell is what is absent, an `Accepted password` line before it, which every
 *  legitimate session has and this one cannot. No CVE id: unlike the service axis, a
 *  local library exploit leaves nothing here that names how the session was opened. */
export const formatSessionOpenedLine = (event: SessionOpenedEvent): string =>
  formatSyslogLine({
    time: event.time,
    hostname: event.hostname,
    service: 'login',
    pid: event.pid,
    message: `session opened for user ${escapeLogField(event.user)}`,
  });

/** Render an ssh login attempt as the REMOTE host's `/var/log/auth.log` line —
 *  `Accepted password for <user> from <ip>` on success, `Failed password …` on a
 *  rejected credential (real sshd logs both), and `Accepted publickey … ED25519 <fingerprint>`
 *  for a key, the fingerprint being what lets a defender tell whose key it was. Same syslog core as `su`; the
 *  `sshd` service tag is the only structural difference, so future service
 *  loggers (ftp/nc/mysql/redis) follow this exact shape. */
export const formatSshdAuthLine = (event: CredentialAttempt): string =>
  formatSyslogLine({
    time: event.time,
    hostname: event.hostname,
    service: 'sshd',
    pid: event.pid,
    message:
      event.outcome === 'failure'
        ? `Failed password for ${escapeLogField(event.user)} from ${event.fromIp}`
        : event.keyFingerprint === undefined
          ? `Accepted password for ${escapeLogField(event.user)} from ${event.fromIp}`
          : `Accepted publickey for ${escapeLogField(event.user)} from ${event.fromIp}: ` +
            `ED25519 ${event.keyFingerprint}`,
  });

export type PasswdChangeEvent = {
  /** The account whose hash was rewritten. */
  readonly user: string;
  readonly hostname: string;
  readonly time: GameTime;
  readonly pid: number;
};

/** Render a `passwd` password change as its `/var/log/auth.log` line —
 *  `password changed for <user>`, the real-`passwd` breadcrumb a later root (or the
 *  guardian's round) reads back to see that, and when, a password was changed. Same
 *  syslog core as `su`; the `passwd` service tag is the only structural difference. */
export const formatPasswdLine = (event: PasswdChangeEvent): string =>
  formatSyslogLine({
    time: event.time,
    hostname: event.hostname,
    service: 'passwd',
    pid: event.pid,
    message: `password changed for ${escapeLogField(event.user)}`,
  });

export type RootSessionEvent = {
  readonly time: GameTime;
  readonly hostname: string;
  /** The program the session belongs to — `CRON` for a scheduled job, `sshd` for a login. */
  readonly service: 'CRON' | 'sshd';
  readonly pid: number;
  readonly phase: 'opened' | 'closed';
};

/** Render the PAM line that brackets a root session. Root only, because these lines are
 *  world-readable and root is the one account every box is known to have. */
export const formatRootSessionLine = ({
  time,
  hostname,
  service,
  pid,
  phase,
}: RootSessionEvent): string =>
  formatSyslogLine({
    time,
    hostname,
    service,
    pid,
    message: `pam_unix(${service === 'CRON' ? 'cron' : 'sshd'}:session): session ${phase} for user root${phase === 'opened' ? '(uid=0) by (uid=0)' : ''}`,
  });
