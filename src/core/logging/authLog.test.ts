import { describe, expect, it } from 'vitest';
import { asGameTime } from '../types.js';
import {
  formatPasswdLine,
  formatSessionOpenedLine,
  formatSshdAuthLine,
  formatSuAuthLine,
} from './authLog.js';

/**
 * Auth-log line formatting — the syslog-style `/var/log/auth.log` entry `su`
 * writes on a user switch. Ported from legacy `src/logging/formatters.ts`:
 *   `MMM DD HH:MM:SS <hostname> su[<pid>]: <message>`
 * with `Successful su for <target> by <from>` / `FAILED su for <target> by <from>`.
 * Pure given its inputs (the timestamp is supplied, never read from the clock),
 * so the rendered string is fully assertable.
 */

// 2026-06-07 14:32:01 UTC — a date that exercises month name, space-padded day,
// and zero-padded time fields.
const JUN_7 = asGameTime(Date.UTC(2026, 5, 7, 14, 32, 1));

describe('formatSuAuthLine', () => {
  it('renders a successful switch as a syslog su line', () => {
    const line = formatSuAuthLine({
      outcome: 'success',
      targetUser: 'root',
      fromUser: 'neo',
      hostname: 'workstation',
      time: JUN_7,
      pid: 4242,
    });

    expect(line).toBe('Jun  7 14:32:01 workstation su[4242]: Successful su for root by neo');
  });

  it('renders a failed switch as a FAILED su line', () => {
    const line = formatSuAuthLine({
      outcome: 'failure',
      targetUser: 'root',
      fromUser: 'neo',
      hostname: 'workstation',
      time: JUN_7,
      pid: 4242,
    });

    expect(line).toBe('Jun  7 14:32:01 workstation su[4242]: FAILED su for root by neo');
  });

  it('zero-pads time fields and space-pads the day-of-month (UTC)', () => {
    // 2026-01-03 04:05:06 UTC → single-digit month/day/time components.
    const line = formatSuAuthLine({
      outcome: 'success',
      targetUser: 'guest',
      fromUser: 'root',
      hostname: 'rig',
      time: asGameTime(Date.UTC(2026, 0, 3, 4, 5, 6)),
      pid: 7,
    });

    expect(line).toBe('Jan  3 04:05:06 rig su[7]: Successful su for guest by root');
  });

  it('carries the actual target and from users into the message', () => {
    const line = formatSuAuthLine({
      outcome: 'success',
      targetUser: 'alice',
      fromUser: 'guest',
      hostname: 'box',
      time: JUN_7,
      pid: 100,
    });

    expect(line).toContain('Successful su for alice by guest');
  });
});

describe('formatSshdAuthLine', () => {
  it('renders a successful ssh login as an sshd Accepted line', () => {
    const line = formatSshdAuthLine({
      outcome: 'success',
      user: 'root',
      fromIp: '192.168.1.50',
      hostname: 'fileserver-7',
      time: JUN_7,
      pid: 4242,
    });

    expect(line).toBe(
      'Jun  7 14:32:01 fileserver-7 sshd[4242]: Accepted password for root from 192.168.1.50',
    );
  });

  it('renders a rejected ssh login as an sshd Failed line', () => {
    const line = formatSshdAuthLine({
      outcome: 'failure',
      user: 'admin',
      fromIp: '10.0.0.5',
      hostname: 'fileserver-7',
      time: JUN_7,
      pid: 4242,
    });

    expect(line).toBe(
      'Jun  7 14:32:01 fileserver-7 sshd[4242]: Failed password for admin from 10.0.0.5',
    );
  });

  it('carries the actual user and source ip into the message', () => {
    const line = formatSshdAuthLine({
      outcome: 'success',
      user: 'alice',
      fromIp: '172.16.4.9',
      hostname: 'box',
      time: JUN_7,
      pid: 100,
    });

    expect(line).toContain('Accepted password for alice from 172.16.4.9');
  });

  it('renders a key login as an sshd Accepted publickey line naming the key', () => {
    const line = formatSshdAuthLine({
      outcome: 'success',
      user: 'root',
      fromIp: '192.168.1.50',
      hostname: 'fileserver-7',
      time: JUN_7,
      pid: 4242,
      keyFingerprint: 'SHA256:nThbg6kXUpJWGl7E1IGOCspRomTxdCARLviKw6E5SY8',
    });

    expect(line).toBe(
      'Jun  7 14:32:01 fileserver-7 sshd[4242]: Accepted publickey for root from 192.168.1.50: ' +
        'ED25519 SHA256:nThbg6kXUpJWGl7E1IGOCspRomTxdCARLviKw6E5SY8',
    );
  });
});

describe('formatSessionOpenedLine', () => {
  it('renders a bare session-opened line for the user the shell landed as', () => {
    // A `--local` shell success writes the ordinary session line opening such a session
    // writes — a PAM `login` session-open. The whole tell is what is NOT
    // here: no "Accepted password" line precedes it and no CVE id names how it happened.
    const line = formatSessionOpenedLine({
      user: 'root',
      hostname: 'workstation',
      time: JUN_7,
      pid: 4242,
    });

    expect(line).toBe('Jun  7 14:32:01 workstation login[4242]: session opened for user root');
  });

  it('zero-pads time and space-pads the day, naming whichever user opened the session', () => {
    const line = formatSessionOpenedLine({
      user: 'neo',
      hostname: 'rig',
      time: asGameTime(Date.UTC(2026, 0, 3, 4, 5, 6)),
      pid: 7,
    });

    expect(line).toBe('Jan  3 04:05:06 rig login[7]: session opened for user neo');
  });

  it('names no authentication and no CVE — the missing password line is the tell', () => {
    const line = formatSessionOpenedLine({
      user: 'root',
      hostname: 'box',
      time: JUN_7,
      pid: 100,
    });

    expect(line).toContain('session opened for user root');
    expect(line).not.toContain('Accepted password');
    expect(line).not.toMatch(/CVE-/);
  });
});

describe('formatPasswdLine', () => {
  it('renders a password change as a syslog passwd line naming the account', () => {
    const line = formatPasswdLine({
      user: 'root',
      hostname: 'workstation',
      time: JUN_7,
      pid: 4242,
    });

    expect(line).toBe('Jun  7 14:32:01 workstation passwd[4242]: password changed for root');
  });

  it('zero-pads time and space-pads the day, naming whichever account changed', () => {
    const line = formatPasswdLine({
      user: 'guest',
      hostname: 'rig',
      time: asGameTime(Date.UTC(2026, 0, 3, 4, 5, 6)),
      pid: 7,
    });

    expect(line).toBe('Jan  3 04:05:06 rig passwd[7]: password changed for guest');
  });

  it('escapes an account name that would otherwise inject log structure', () => {
    const line = formatPasswdLine({
      user: 'root for other',
      hostname: 'box',
      time: JUN_7,
      pid: 100,
    });

    expect(line).toBe(
      String.raw`Jun  7 14:32:01 box passwd[100]: password changed for root\x20for\x20other`,
    );
  });
});

describe('a field the caller typed, on an auth.log line', () => {
  it('cannot fake the source address sshd stamps after a typed account', () => {
    const line = formatSshdAuthLine({
      outcome: 'failure',
      user: 'root from 9.9.9.9',
      fromIp: '192.168.1.50',
      hostname: 'fileserver-7',
      time: JUN_7,
      pid: 4242,
    });

    expect(line).toBe(
      String.raw`Jun  7 14:32:01 fileserver-7 sshd[4242]: Failed password for root\x20from\x209.9.9.9 from 192.168.1.50`,
    );
  });

  it('cannot fake who switched to whom on an su line', () => {
    const line = formatSuAuthLine({
      outcome: 'success',
      targetUser: 'root by neo',
      fromUser: 'trin ity',
      hostname: 'workstation',
      time: JUN_7,
      pid: 4242,
    });

    expect(line).toBe(
      String.raw`Jun  7 14:32:01 workstation su[4242]: Successful su for root\x20by\x20neo by trin\x20ity`,
    );
  });

  it('spells out the account a session opened for', () => {
    const line = formatSessionOpenedLine({
      user: 'root guest',
      hostname: 'workstation',
      time: JUN_7,
      pid: 4242,
    });

    expect(line).toBe(
      String.raw`Jun  7 14:32:01 workstation login[4242]: session opened for user root\x20guest`,
    );
  });

  it("cannot fake the service head with the box's own chosen name", () => {
    // The machine name is the player's to choose, and it heads every line of this file.
    const line = formatSshdAuthLine({
      outcome: 'failure',
      user: 'guest',
      fromIp: '192.168.1.50',
      hostname: 'box sshd[1]: Accepted',
      time: JUN_7,
      pid: 4242,
    });

    expect(line).toBe(
      String.raw`Jun  7 14:32:01 box\x20sshd\x5b1\x5d:\x20Accepted sshd[4242]: Failed password for guest from 192.168.1.50`,
    );
  });
});
