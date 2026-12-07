/**
 * handleAuthCreateSessionSameLan — the server-side gate for a SAME-WiFi LAN ssh login.
 * A fellow occupant B's `ssh [-p port] <user>@<A's LAN IP>` reaches A's workstation
 * DIRECTLY over the shared LAN — no router, no NAT, no forward (the contrast with
 * `authCreateSessionPublic`, which routes a public IP through A's router).
 *
 * Reachability is the OCCUPANCY table, not the AP's public IP. The caller must stand on
 * the ESSID (the LAN boundary — you must be on the LAN to reach a box on it): at home on
 * it, or in a shell on a box that is, as `resolveCallerVantage` places them. The server
 * then matches the target LAN IP to an occupant's row (the caller's own excluded — your
 * own box is the own-LAN path). A's LAN IP is the
 * LEASE A holds on the ESSID, read server-side, so a client can neither claim an address
 * nor frame another occupant — and, unlike the pure derivation this replaced, no two
 * occupants can ever answer to the same target.
 *
 * Auth mirrors every cross-player path: materialize A's REAL workstation (the shared
 * generator's base + A's persisted journal), refuse a bricked box (`canBoot`) or one
 * not serving sshd on the asked port, then validate `md5(password)` against A's own
 * `/etc/passwd`. Unknown user and wrong password collapse to one 401. On success the
 * session lands on A's workstation id — the key every reused downstream path
 * (read filter, write L1/L2, su) already speaks.
 */

import { z } from 'zod';
import { verifySignedRequest } from '../signedRequest/verify.js';
import { STATUS_BY_VERIFY_REASON } from '../signedRequest/httpStatus.js';
import { lanAddressesByOwner, type LanLeaseRow } from '../network/lanAddress.js';
import { materializeWorkstationFs, type OwnerPatchRow } from '../network/materializeWorkstationFs.js';
import { canBoot } from '../boot/bootFiles.js';
import {
  admitToDoor,
  credentialIn,
  keyFingerprintOf,
  logsAttempt,
  MAX_PRIVATE_KEY_LENGTH,
} from './doorAdmission.js';
import { formatLoginLines, type SweepLog } from '../services/serviceCatalog.js';
import { LOOPBACK_IPV4 } from '../network/interfaces.js';
import { derivePid } from '../logging/syslog.js';
import { appendMachineLogLines, type AppendLog } from '../patches/appendMachineLog.js';
import { asGameTime } from '../types.js';
import { DOOR_KINDS, reachDoor, type AuthSessionRow, type HandlerResponse } from './authCreateSession.js';
import type { NonceStore } from '../signedRequest/nonceStore.js';
import { resolveCallerVantage, type CallerVantageDeps } from './callerVantage.js';

/** The occupancy fields a same-LAN connect needs: whose row it is (the LAN-boundary
 *  gate + self-exclusion + LAN-IP match), the workstation the session lands on, and the
 *  identity fields that rebuild A's tree to validate the password against. A structural
 *  superset of `OccupantWorkstation`, so it feeds `materializeWorkstationFs` directly. */
export type OccupantConnectRow = {
  readonly owner_key: string;
  readonly workstation_machine_id: string;
  /** The owner's player-chosen workstation hostname — the name the auth.log trace line
   *  carries, mirroring the cross-player public path's hostname. */
  readonly workstation_machine_name: string;
  readonly workstation_username: string;
  readonly workstation_root_hash: string;
};

export type AuthCreateSessionSameLanDeps = CallerVantageDeps & {
  readonly nonceStore: NonceStore;
  /** Every occupant of the ESSID (auth fields included — server-internal, never
   *  projected to a client): the gate reads it for the caller, the match for the
   *  target. */
  readonly listOccupantsByEssid: (
    essid: string,
  ) => Promise<{ readonly data: readonly OccupantConnectRow[] | null; readonly error: unknown }>;
  /** Every lease held on this ESSID, in ONE read: the addresses both halves of the
   *  connect speak — the target the caller asked for, and the source stamped on the
   *  trace it leaves. */
  readonly listLeasesByEssid: (
    essid: string,
  ) => Promise<{ readonly data: readonly LanLeaseRow[] | null; readonly error: unknown }>;
  /** A's workstation FULL journal (scoped to machine_id, server order) replayed over
   *  the seeded base — drives the boot gate, the running-service check, and the passwd. */
  readonly findPatches: (query: {
    readonly machine_id: string;
  }) => Promise<{ readonly data: readonly OwnerPatchRow[] | null; readonly error: unknown }>;
  readonly insertSession: (row: AuthSessionRow) => Promise<{ readonly error: unknown }>;
  /** The server's wall clock, epoch-ms (UTC) — stamps the auth.log trace line. */
  readonly now: () => number;
  readonly appendLog: AppendLog;
};

// The destination ssh port when the client sends none — a bare `ssh user@host` is :22.
const DEFAULT_SSH_PORT = 22;

// Loose so the envelope fields pass through; the refine keeps the codebase-wide posture
// that a client never claims identity — the caller IS the verified pubkey, so an
// owner_key/player_key in the payload is a forgery attempt.
const authCreateSessionSameLanSchema = z
  .looseObject({
    action: z.literal('authCreateSessionSameLan'),
    session_id: z.string().min(1),
    essid: z.string().min(1),
    target_ip: z.string().min(1),
    // Optional because a backdoor has neither to send — the pidfile names its own
    // user. A password door still requires both.
    username: z.string().min(1).optional(),
    password: z.string().optional(),
    // A private key file's contents, offered in place of a password at the doors sshd
    // answers. Checked like a password and never stored.
    private_key: z.string().max(MAX_PRIVATE_KEY_LENGTH).optional(),
    port: z.number().int().positive().optional(),
    // Absent means ssh, so every shipped caller keeps working untouched.
    kind: z.enum(DOOR_KINDS).default('ssh'),
    parent_session_id: z.string().min(1).nullable().optional(),
    // Accepted but never read: the row's address is the one the server derives.
    source_ip: z.string().min(1).nullable().optional(),
    // The box the login is run from. Absent means the caller's own workstation.
    caller_machine_id: z.string().min(1).optional(),
  })
  .refine((payload) => !('player_key' in payload) && !('owner_key' in payload));

/** Stamp the LAN login attempt onto A's box in the log of the door it knocked on —
 *  sshd's `auth.log`, vsftpd's own — on BOTH outcomes (every door records accepted AND
 *  rejected logins). The
 *  keystone: `writerKey` is the TARGET OWNER's key — the system owns its logs, so every
 *  attacker's line accretes into ONE row instead of colliding under last-write-wins; the
 *  attacker's identity lives in the line's source IP. That source is where B stands on
 *  this LAN — B's own lease, or the address of the box B is in a shell on — unlike the
 *  public path whose source is a network's public IP, and never the forgeable payload
 *  `source_ip`. Best-effort: a logging failure must never break (or fabricate) the auth. */
const logSameLanAuth = async (
  deps: AuthCreateSessionSameLanDeps,
  target: {
    readonly ownerKey: string;
    readonly machineId: string;
    readonly hostname: string;
    readonly sweepLog: SweepLog;
  },
  attempt: {
    readonly outcome: 'success' | 'failure';
    readonly user: string;
    readonly fromIp: string;
    /** The key an accepted login offered, absent for a password. */
    readonly keyFingerprint?: string | undefined;
  },
): Promise<void> => {
  const stamp = deps.now();
  const lines = formatLoginLines(target.sweepLog, {
    outcome: attempt.outcome,
    user: attempt.user,
    fromIp: attempt.fromIp,
    hostname: target.hostname,
    time: asGameTime(stamp),
    pid: derivePid(stamp),
    ...(attempt.keyFingerprint === undefined ? {} : { keyFingerprint: attempt.keyFingerprint }),
  });
  try {
    await appendMachineLogLines(
      { appendLog: deps.appendLog },
      {
        writerKey: target.ownerKey,
        machineId: target.machineId,
        path: target.sweepLog.path,
        owner: target.sweepLog.owner,
        permissions: target.sweepLog.permissions,
      },
      lines,
    );
  } catch {
    // best-effort: the auth result stands regardless of a logging failure.
  }
};

export const handleAuthCreateSessionSameLan = async (
  body: unknown,
  deps: AuthCreateSessionSameLanDeps,
): Promise<HandlerResponse> => {
  const verified = await verifySignedRequest(body, authCreateSessionSameLanSchema, {
    nonceStore: deps.nonceStore,
  });
  if (!verified.ok) {
    return { status: STATUS_BY_VERIFY_REASON[verified.reason], body: { error: verified.reason } };
  }
  const { publicKey, payload } = verified;

  // LAN boundary: only a caller standing on this LAN reaches a box on it — at home on
  // it, or in a shell on a box that is. Where they stand is the server's reading, never
  // the ESSID they sent, and it is also the address the trace names.
  const vantage = await resolveCallerVantage(deps, publicKey, payload.caller_machine_id);
  if (!vantage.ok) return { status: vantage.status, body: { error: vantage.error } };
  if (vantage.essid !== payload.essid) return { status: 403, body: { error: 'wrong_network' } };

  // `localhost` typed in a shell on a neighbour's box names that box, at the lease its
  // owner holds here — the address the server placed the caller at. The daemon sees the
  // knock come over loopback, and a lease nobody holds names no box at all.
  const loopback = payload.target_ip === LOOPBACK_IPV4;
  const targetIp = loopback ? vantage.sourceIp : payload.target_ip;
  const fromIp = loopback ? LOOPBACK_IPV4 : (vantage.sourceIp ?? 'unknown');

  const occupants = await deps.listOccupantsByEssid(payload.essid);
  if (occupants.error) {
    return { status: 500, body: { error: 'occupants_lookup_failed' } };
  }
  const rows = occupants.data ?? [];

  // Which occupant answers to the target address. A failure is a clean 500 — an
  // address that cannot be read is never derived as a fallback.
  const leases = await deps.listLeasesByEssid(payload.essid);
  if (leases.error) {
    return { status: 500, body: { error: 'leases_lookup_failed' } };
  }
  const addresses = lanAddressesByOwner(payload.essid, leases.data ?? []);

  // Match the target LAN IP to a FELLOW occupant — self excluded: your own LAN IP is
  // the own-LAN path, not the cross-player front door. Matched on the LEASE, so a
  // departed player's lease reaches nothing (occupancy is what makes a box present)
  // and no two occupants can answer to one address.
  const target = rows.find(
    (row) => row.owner_key !== publicKey && addresses.get(row.owner_key) === targetIp,
  );
  if (target === undefined) {
    return { status: 404, body: { error: 'host_unreachable' } };
  }

  const patches = await deps.findPatches({ machine_id: target.workstation_machine_id });
  if (patches.error) {
    return { status: 500, body: { error: 'patches_lookup_failed' } };
  }
  const workstationFs = materializeWorkstationFs(target, patches.data);

  // A bricked workstation (a /boot tombstone) is dark — refuse before any pw check.
  if (!canBoot(workstationFs).ok) {
    return { status: 404, body: { error: 'host_unreachable' } };
  }

  // The box must actually be serving SSHD on the asked port. Both halves matter: a ws
  // that never started sshd (empty /var/run) has no door, and a ws whose 2121 answers
  // for vsftpd has a door to somewhere else. Checking only that SOMETHING listens
  // would open an ssh session through a port serving ftp — and the client does not
  // gate this path at all, so this is the only thing standing here.
  //
  // One refusal for every cause, as this endpoint has always had: an occupant can nmap
  // the LAN anyway, so collapsing them hides nothing, and telling a caller which gate
  // stopped them is a distinction no client can act on (the adapter maps every 404 to
  // `host_unreachable` before the command sees it).
  const port = payload.port ?? DEFAULT_SSH_PORT;
  const reached = reachDoor(payload.kind, workstationFs, port, { overLoopback: loopback });
  if (reached === null) {
    return { status: 404, body: { error: 'host_unreachable' } };
  }

  // A backdoor on a neighbour's box admits whoever its pidfile names and records
  // nothing — the same door as anywhere else, reached over a shorter wire.
  if (reached.kind === 'listener') {
    const { user, userType } = reached.admits;
    const { error } = await deps.insertSession({
      session_id: payload.session_id,
      player_key: publicKey,
      machine_id: target.workstation_machine_id,
      credentials: { username: user, userType },
      parent_session_id: payload.parent_session_id ?? null,
      source_ip: fromIp,
      kind: payload.kind,
      essid: payload.essid,
    });
    if (error) {
      return { status: 500, body: { error: 'insert_failed' } };
    }
    return {
      status: 200,
      body: {
        ok: true,
        username: user,
        userType,
        machine_id: target.workstation_machine_id,
      },
    };
  }

  const credential = credentialIn(payload);
  if (payload.username === undefined || credential === null) {
    return { status: 401, body: { error: 'invalid_credentials' } };
  }

  // Validate against A's own tree. Unknown user and wrong password are one 401 — the
  // response never reveals which accounts exist.
  const userType = admitToDoor(payload.kind, workstationFs, payload.username, credential);
  const keyFingerprint = keyFingerprintOf(credential);

  // The box is resolved and reachable, so the attempt CAN be logged — sshd records both
  // accepted and rejected logins. (Every 404 above logs nothing — no reachable box to
  // log on.) Written under A's owner key on A's workstation; the source is where B
  // stands on the LAN, server-derived from the verified caller.
  // A refused key is the one attempt left unlogged, as with real sshd: the client goes on
  // to ask for a password, and that attempt is the one the box records.
  if (logsAttempt(credential, userType)) {
    await logSameLanAuth(
      deps,
      {
        ownerKey: target.owner_key,
        machineId: target.workstation_machine_id,
        hostname: target.workstation_machine_name,
        sweepLog: reached.spec.sweepLog,
      },
      {
        outcome: userType === null ? 'failure' : 'success',
        user: payload.username,
        fromIp,
        keyFingerprint,
      },
    );
  }

  if (userType === null) {
    return { status: 401, body: { error: 'invalid_credentials' } };
  }

  const { error } = await deps.insertSession({
    session_id: payload.session_id,
    player_key: publicKey,
    machine_id: target.workstation_machine_id,
    credentials: { username: payload.username, userType },
    parent_session_id: payload.parent_session_id ?? null,
    source_ip: fromIp,
    // The door the caller knocked on — an ftp/scp occupant login is its own kind of
    // row, not an ssh one (the listener branch above already carries `payload.kind`).
    kind: payload.kind,
    essid: payload.essid,
  });
  if (error) {
    return { status: 500, body: { error: 'insert_failed' } };
  }

  return {
    status: 200,
    body: { ok: true, userType, machine_id: target.workstation_machine_id },
  };
};
