/**
 * handleAuthCreateSession — the server-side gate for an ssh session on a FOREIGN
 * host (ssh epic, PR 3b). Ported from legacy `authCreateSession`, adapted to v2's
 * pure generation: instead of reading a stored `machine_filesystems` projection,
 * the server REGENERATES the target's filesystem from the VERIFIED pubkey + the
 * payload's essid + ip, reads its real `/etc/passwd`, server-derives the userType
 * (never a client claim), and validates `md5(password)` against the stored hash
 * before persisting the row.
 *
 * Auth model: the own-workstation gate does NOT apply — an ssh target is foreign
 * by design, so the passwd check IS the authorization boundary. Resolving the
 * target on a network the caller reaches (the regenerated LAN, or a deep layer the
 * box they stand on reaches) also proves `target_ip` is a real reachable host (not
 * an arbitrary address). Unknown-user and wrong-password
 * collapse to ONE 401 so the response never reveals which accounts exist (real
 * ssh / legacy parity).
 *
 * Stored: `essid` (the regeneration key the later L1/L2 write path needs to
 * rebuild this host's FS). NOT stored: `target_ip` — it is recoverable from
 * `(essid, machine_id)` via `hostForMachineId`, so it stays out of the row.
 */

import { z } from 'zod';
import { verifySignedRequest } from '../signedRequest/verify.js';
import { STATUS_BY_VERIFY_REASON } from '../signedRequest/httpStatus.js';
import { generateHomeLan, type LanHost } from '../generation/generateHomeLan.js';
import { chainGatewayBaseFs, resolveLanHostIdentity } from '../generation/lanHostIdentity.js';
import { segmentsReachedFrom } from '../generation/lanTopology.js';
import { deniedPortsFor, resolveDeepScanHosts } from '../scan/deepScanHosts.js';
import { materializeMachineFs, type OwnerPatchRow } from '../network/materializeMachineFs.js';
import { canBoot } from '../boot/bootFiles.js';
import {
  SERVICE_CATALOG,
  formatLoginLines,
  type ServiceSpec,
  type SweepLog,
} from '../services/serviceCatalog.js';
import { listenerOn, readOpenPorts, type Listener } from '../services/pidfile.js';
import { portsOpenToNetwork } from '../network/portsOpenToNetwork.js';
import { LOOPBACK_IPV4 } from '../network/interfaces.js';
import type { Directory } from '../filesystem/types.js';
import { derivePid } from '../logging/syslog.js';
import { apGatewayLogWriterKey } from '../logging/apGatewayLogWriter.js';
import { appendMachineLogLines, type AppendLog } from '../patches/appendMachineLog.js';
import {
  admitToDoor,
  credentialIn,
  keyFingerprintOf,
  logsAttempt,
  MAX_PRIVATE_KEY_LENGTH,
} from './doorAdmission.js';
import { resolveCallerVantage, type CallerVantageDeps } from './callerVantage.js';
import { asGameTime, type UserType } from '../types.js';
import type { NonceStore } from '../signedRequest/nonceStore.js';

/** The doors this endpoint opens. Three of them authenticate the same way —
 *  through `admitToDoor`, which reads the box's real `/etc/passwd` — and differ only in
 *  which log records the attempt and what the client does with the row: `ssh` is a hop
 *  the shell walks onto, `ftp` a parallel session the terminal holds alongside where it
 *  already stands, and `scp` a transient row that exists for one transfer and is ended
 *  behind it.
 *
 *  `nc` is the fourth and asks for nothing. There is no daemon behind it and no
 *  account to name: the pidfile somebody left in `/var/run` IS the door, and it
 *  already says who planted it and at what tier. */
export const DOOR_KINDS = ['ssh', 'ftp', 'scp', 'nc'] as const;
export type DoorKind = (typeof DOOR_KINDS)[number];

/** The doors that ask for a password — everything except a backdoor. */
type PasswdDoorKind = Exclude<DoorKind, 'nc'>;

/** Which SERVICE a password door knocks on — the daemon that has to be listening,
 *  and whose log records the attempt. Not the same question as which kind the row
 *  stores: `scp` rides sshd, so it is answered by the ssh daemon and written up as
 *  an ordinary ssh login, while the row still remembers a transfer opened it.
 *  Keeping the two apart is what lets the defender's evidence stay truthful without
 *  the session table forgetting what it was for.
 *
 *  `nc` is absent by TYPE rather than by an `unknown` row: it knocks on no daemon,
 *  so it has no service to name and no log to be routed to — and a `sweepLog` for a
 *  door with no credential to sweep would be a fabrication the defender would then
 *  be reading as evidence. */
export const SERVICE_BY_DOOR = { ssh: 'ssh', ftp: 'ftp', scp: 'ssh' } as const satisfies Record<
  PasswdDoorKind,
  keyof typeof SERVICE_CATALOG
>;

export type AuthSessionRow = {
  readonly session_id: string;
  readonly player_key: string;
  readonly machine_id: string;
  readonly credentials: { readonly username: string; readonly userType: UserType };
  readonly parent_session_id: string | null;
  readonly source_ip: string | null;
  readonly kind: DoorKind;
  readonly essid: string;
};

export type AuthCreateSessionDeps = CallerVantageDeps & {
  readonly nonceStore: NonceStore;
  /** The server's wall clock, epoch-ms (UTC) — stamps the auth.log line. */
  readonly now: () => number;
  readonly insertSession: (row: AuthSessionRow) => Promise<{ readonly error: unknown }>;
  /** The resolved host's FULL patch journal (scoped to `machine_id`, server order),
   *  replayed over its seeded base so the gate sees the box's REAL state: a `/boot`
   *  tombstone makes it unbootable, and any journal write to `/etc/passwd` is the
   *  credential actually in force. Without this the handler could only ever see the
   *  pristine regenerated tree. */
  readonly findPatches: (query: {
    readonly machine_id: string;
  }) => Promise<{ readonly data: readonly OwnerPatchRow[] | null; readonly error: unknown }>;
  readonly appendLog: AppendLog;
};

export type HandlerResponse = {
  readonly status: number;
  readonly body: Record<string, unknown>;
};

// Loose so the always-present envelope fields (action/ts/nonce) pass through; the
// refine rejects a client-supplied player_key (the server stamps it). There is no
// `userType` field — the server derives it from the regenerated passwd.
const authCreateSessionSchema = z
  .looseObject({
    action: z.literal('authCreateSession'),
    session_id: z.string().min(1),
    essid: z.string().min(1),
    target_ip: z.string().min(1),
    // Optional because a backdoor genuinely has neither to send — the pidfile
    // names its own user. A password door still requires both; missing collapses
    // into the same 401 as wrong, the way unknown-user already does.
    username: z.string().min(1).optional(),
    password: z.string().optional(),
    // A private key file's contents, offered in place of a password at the doors sshd
    // answers. Checked like a password and never stored.
    private_key: z.string().max(MAX_PRIVATE_KEY_LENGTH).optional(),
    parent_session_id: z.string().min(1).nullable().optional(),
    // The box the shell is standing on — the server reads WHERE the caller is from it,
    // and derives the source address itself. Absent means the caller's own workstation.
    caller_machine_id: z.string().min(1).optional(),
    // Still accepted so an older caller does not 400, but never read: the server stamps
    // the source address from the caller's own lease or hop, never from a claim.
    source_ip: z.string().min(1).nullable().optional(),
    // Absent means ssh, so every shipped caller keeps working untouched.
    kind: z.enum(DOOR_KINDS).default('ssh'),
    // Only a backdoor needs one: a password door is answered by its daemon
    // wherever that daemon happens to be listening, but a listener is addressed
    // by the port it holds and nothing else knows which one is being knocked on.
    port: z.number().int().positive().optional(),
  })
  .refine((payload) => !('player_key' in payload));

type LoginAttempt = {
  /** The network the box is regenerated from. Every box on it belongs to the access point
   *  or the generator rather than to a player, and every occupant of the WiFi reaches the
   *  identical one, so its logs file under the network's own key: a row per caller would
   *  let each login erase the lines of whoever logged in before. */
  readonly essid: string;
  readonly machineId: string;
  readonly host: LanHost;
  readonly username: string;
  readonly fromIp: string;
  readonly outcome: 'success' | 'failure';
  /** The key an accepted login offered, absent for a password. */
  readonly keyFingerprint?: string | undefined;
  /** How the door being knocked on records an attempt — the same catalog column
   *  hydra's sweep writes through, so a login and a sweep against one service can
   *  never disagree about which file the defender should be reading. */
  readonly sweepLog: SweepLog;
};

/** Stamp the attempt onto the REMOTE host's log for the service it was made
 *  against. Best-effort: a logging failure must never break (or fabricate) the auth. */
const logLoginAttempt = async (
  deps: AuthCreateSessionDeps,
  attempt: LoginAttempt,
): Promise<void> => {
  const stamp = deps.now();
  const record = {
    outcome: attempt.outcome,
    user: attempt.username,
    fromIp: attempt.fromIp,
    hostname: attempt.host.hostname,
    time: asGameTime(stamp),
    pid: derivePid(stamp),
    ...(attempt.keyFingerprint === undefined ? {} : { keyFingerprint: attempt.keyFingerprint }),
  };
  const lines = formatLoginLines(attempt.sweepLog, record);
  try {
    await appendMachineLogLines(
      { appendLog: deps.appendLog },
      {
        writerKey: apGatewayLogWriterKey(attempt.essid),
        machineId: attempt.machineId,
        path: attempt.sweepLog.path,
        owner: attempt.sweepLog.owner,
        permissions: attempt.sweepLog.permissions,
      },
      lines,
    );
  } catch {
    // best-effort: the auth result stands regardless of a logging failure.
  }
};

/** The door a knock actually reaches on the box, or null when nothing of that
 *  shape answers there.
 *
 *  For a password door the question is whether its daemon is up. For a backdoor it
 *  is whether a listener holds the asked port — and that single question IS the
 *  whole door, because the pidfile already carries who left it and at what tier.
 *  Which is why a backdoor can never answer 401: there is no credential to get
 *  wrong, only a door that is there or is not. A pidfile naming a tier the world
 *  does not have is not a door either — `readRunningProcesses` refuses to parse it,
 *  so a rooted planter cannot write themselves a rank nobody granted. */
export type ReachedDoor =
  | { readonly kind: 'passwd'; readonly spec: ServiceSpec }
  | { readonly kind: 'listener'; readonly admits: Listener };

/** Shared by every gate, so a door cannot exist at one address and not another.
 *  `reachedPort` narrows the match to the port the request actually arrived on —
 *  which a routed forward always knows and an own-LAN knock only knows for a
 *  backdoor, since a daemon is answered wherever it happens to be listening. */
export const reachDoor = (
  kind: DoorKind,
  fs: Directory,
  reachedPort: number | undefined,
  arrival: {
    /** The ports the switch in front of the box lets nothing through to. */
    readonly deniedPorts?: ReadonlySet<number>;
    /** Knocked from the box itself, by `localhost`. */
    readonly overLoopback?: boolean;
  } = {},
): ReachedDoor | null => {
  // What the box answers to the NETWORK. A port its owner filtered is not a door,
  // whichever kind of door it would have been — a filter honoured for the daemon but
  // not for a planted listener would let whatever an attacker left running there step
  // straight over the owner's own rule. Nor is a port the switch in front of the box
  // denies: nothing sent to it ever arrives. A knock over loopback never leaves the
  // box, so neither stands in its way: closed to the network, open on localhost.
  const deniedPorts = arrival.deniedPorts ?? new Set();
  const openToNetwork =
    arrival.overLoopback === true
      ? readOpenPorts(fs)
      : portsOpenToNetwork(fs).filter((open) => !deniedPorts.has(open.port));

  if (kind === 'nc') {
    const reachable = openToNetwork.some((open) => open.port === reachedPort);
    const admits = reachable ? listenerOn(fs, reachedPort) : null;
    return admits === null ? null : { kind: 'listener', admits };
  }
  const spec = SERVICE_CATALOG[SERVICE_BY_DOOR[kind]];
  const serving = openToNetwork.some(
    (open) => open.service === spec.service && (reachedPort === undefined || open.port === reachedPort),
  );
  return serving ? { kind: 'passwd', spec } : null;
};

/** The box a login lands on: the host, the machine id both sides agree on, its seeded
 *  tree, the address it sees the caller at, and the ports the switch fronting its layer
 *  lets nothing through to. */
type LoginTarget = {
  readonly host: LanHost;
  readonly machineId: string;
  readonly baseFs: Directory;
  readonly fromIp: string | null;
  readonly deniedPorts: ReadonlySet<number>;
};

type LoginTargetResult =
  | { readonly ok: true; readonly target: LoginTarget }
  | { readonly ok: false; readonly status: number; readonly error: string };

/** Find the target on a network the caller reaches: the LAN, or a deep layer reached
 *  from the box they name. A host on the LAN is seen from wherever the caller stands on
 *  it; one on a layer is seen from the address the caller's box holds on that layer. */
const resolveLoginTarget = async (
  deps: AuthCreateSessionDeps,
  request: {
    readonly essid: string;
    readonly targetIp: string;
    readonly callerMachineId: string | undefined;
    readonly lanSourceIp: string | null;
  },
): Promise<LoginTargetResult> => {
  const { essid, targetIp } = request;
  const lanHost = generateHomeLan(essid).hosts.find((candidate) => candidate.ip === targetIp);
  if (lanHost !== undefined) {
    const { machineId, baseFs } = resolveLanHostIdentity(lanHost, essid);
    return {
      ok: true,
      target: {
        host: lanHost,
        machineId,
        baseFs,
        fromIp: request.lanSourceIp,
        deniedPorts: new Set(),
      },
    };
  }

  const reached =
    request.callerMachineId === undefined
      ? null
      : segmentsReachedFrom(essid, request.callerMachineId);
  for (const segment of reached ?? []) {
    if (segment.fronting === null) continue;
    const fronting = segment.fronting;
    const seededFronting = chainGatewayBaseFs(essid, fronting);
    const onLayer = resolveDeepScanHosts(essid, fronting, seededFronting).hosts.find(
      (entry) => entry.host.ip === targetIp,
    );
    if (onLayer === undefined) continue;
    // Only a switch filters its layer, and what it filters is whatever its live
    // journal says now, not what it was seeded with.
    let frontingFs = seededFronting;
    if (fronting.host.kind === 'switch') {
      const patches = await deps.findPatches({ machine_id: fronting.machineId });
      if (patches.error) {
        return { ok: false, status: 500, error: 'patches_lookup_failed' };
      }
      frontingFs = materializeMachineFs(seededFronting, patches.data);
    }
    return {
      ok: true,
      target: {
        host: onLayer.host,
        machineId: onLayer.machineId,
        baseFs: onLayer.baseFs,
        fromIp: segment.address,
        deniedPorts: deniedPortsFor(fronting, frontingFs),
      },
    };
  }
  return { ok: false, status: 404, error: 'host_unreachable' };
};

export const handleAuthCreateSession = async (
  body: unknown,
  deps: AuthCreateSessionDeps,
): Promise<HandlerResponse> => {
  const verified = await verifySignedRequest(body, authCreateSessionSchema, {
    nonceStore: deps.nonceStore,
  });
  if (!verified.ok) {
    return { status: STATUS_BY_VERIFY_REASON[verified.reason], body: { error: verified.reason } };
  }
  const { publicKey, payload } = verified;

  // Where the caller is STANDING, derived from the session they hold on the box they
  // name (or their own occupancy when they name none) — never from a claim. The target
  // is reached from there, so a login naming a network the caller is not on is refused
  // before anything is regenerated or logged: it would otherwise let a crafted request
  // write an attack up as some network it never touched.
  const vantage = await resolveCallerVantage(deps, publicKey, payload.caller_machine_id);
  if (!vantage.ok) {
    return { status: vantage.status, body: { error: vantage.error } };
  }
  if (vantage.essid !== payload.essid) {
    return { status: 403, body: { error: 'wrong_network' } };
  }

  // `localhost` names the box the shell stands ON — the hop itself. The client cannot read
  // that box's live `/var/run`, so it sends loopback for the server to resolve here, to the
  // address the box holds on the network it stands on: its own layer's, for a box behind
  // a deeper gateway, never the gateway's it reaches the LAN through. A hop the server
  // cannot place at an address has no box for loopback to name.
  const loopback = payload.target_ip === LOOPBACK_IPV4;
  const standsAt =
    payload.caller_machine_id === undefined
      ? undefined
      : segmentsReachedFrom(payload.essid, payload.caller_machine_id)?.[0]?.address;
  const targetIp = loopback ? (standsAt ?? vantage.sourceIp) : payload.target_ip;
  if (targetIp === null) {
    return { status: 404, body: { error: 'host_unreachable' } };
  }

  // Resolve the target on a network the caller reaches — the LAN, or a deep layer the
  // box they stand on reaches: gives the host needed to rebuild its FS, proves target_ip
  // is a real reachable host there, and says the address the box sees the caller at.
  // The machine id is the one the client resolves too, so the session lands on the box
  // both agree on.
  const resolved = await resolveLoginTarget(deps, {
    essid: payload.essid,
    targetIp,
    callerMachineId: payload.caller_machine_id,
    lanSourceIp: vantage.sourceIp,
  });
  if (!resolved.ok) {
    return { status: resolved.status, body: { error: resolved.error } };
  }
  // A daemon reached over loopback sees the request come from 127.0.0.1.
  const { host, machineId, baseFs, deniedPorts } = resolved.target;
  const fromIp = loopback ? LOOPBACK_IPV4 : resolved.target.fromIp;

  // Replay the host's journal over its seeded base so the gate reads the box's REAL
  // state rather than the pristine regeneration. A read failure is a 500: never a
  // false login, and never a false dark either.
  const patches = await deps.findPatches({ machine_id: machineId });
  if (patches.error) {
    return { status: 500, body: { error: 'patches_lookup_failed' } };
  }
  const hostFs = materializeMachineFs(baseFs, patches.data);

  // A bricked box (a root `rm /boot/vmlinuz` tombstone) is dark on EVERY interface,
  // not just the WAN — refuse before the password is checked, so no credential
  // reaches a dead machine and nothing is logged on it. What survives a gateway
  // brick is the NETWORK, not the box: the ESSID keeps broadcasting and occupants
  // still reach each other over the LAN.
  if (!canBoot(hostFs).ok) {
    return { status: 404, body: { error: 'host_unreachable' } };
  }

  /** One writer for the session row, whichever door produced the credentials —
   *  so a new door can decide WHO comes in without also deciding what a session
   *  looks like. */
  const insertRow = (credentials: AuthSessionRow['credentials']) =>
    deps.insertSession({
      session_id: payload.session_id,
      player_key: publicKey,
      machine_id: machineId,
      credentials,
      parent_session_id: payload.parent_session_id ?? null,
      // The address the box actually saw, derived server-side — null when nothing
      // places the caller (a player box whose owner has left, or no lease).
      source_ip: fromIp,
      kind: payload.kind,
      essid: payload.essid,
    });

  // The door has to be OPEN. Only some boxes roll ftp — and ~60% of generated hosts
  // run no sshd at all — so a knock on a box that never started the daemon gets the
  // same 404 an unreachable host does, and the box records nothing: a log line would
  // confirm the machine exists.
  //
  // EVERY door obeys this, `ssh` included. It was exempt for a while, on the reasoning
  // that a router might generate without sshd and become unreachable — but no router
  // does (`ROUTER_SSH_PROBABILITY` is 1), so the exemption protected nothing and only
  // left a gap a crafted request could walk through. An honest client never noticed
  // either way: `ssh` compares the target's pidfile port before it prompts.
  const reached = reachDoor(payload.kind, hostFs, payload.port, {
    deniedPorts,
    overLoopback: loopback,
  });
  if (reached === null) {
    return { status: 404, body: { error: 'service_not_running' } };
  }

  // A backdoor admits whoever its pidfile names and writes NOTHING anywhere: no
  // PAM, so no auth.log; no utmp, so nothing for `who` to show; and netcat has no
  // syslog of its own. The defender is left the two facts a real one is left —
  // live state they can see, and no line they can read.
  if (reached.kind === 'listener') {
    const { user, userType } = reached.admits;
    const { error } = await insertRow({ username: user, userType });
    if (error) {
      return { status: 500, body: { error: 'insert_failed' } };
    }
    // The username goes BACK, unlike a password door's: the caller typed that one
    // and already knows it, while here only the box knew who it was letting in.
    return { status: 200, body: { ok: true, username: user, userType } };
  }

  const spec = reached.spec;
  const credential = credentialIn(payload);
  if (payload.username === undefined || credential === null) {
    return { status: 401, body: { error: 'invalid_credentials' } };
  }

  const userType = admitToDoor(payload.kind, hostFs, payload.username, credential);
  const keyFingerprint = keyFingerprintOf(credential);

  // The host is resolved by now, so the attempt CAN be logged — every door records
  // both accepted and rejected logins. (A 404 above logs nothing — there is no
  // machine, or no daemon, to log on.) A refused key is the exception, as with real
  // sshd: the client goes on to ask for a password, and that attempt is the one logged.
  if (logsAttempt(credential, userType)) {
    await logLoginAttempt(deps, {
      essid: payload.essid,
      machineId,
      host,
      username: payload.username,
      fromIp: fromIp ?? 'unknown',
      outcome: userType === null ? 'failure' : 'success',
      keyFingerprint,
      sweepLog: spec.sweepLog,
    });
  }

  if (userType === null) {
    return { status: 401, body: { error: 'invalid_credentials' } };
  }

  const { error } = await insertRow({ username: payload.username, userType });
  if (error) {
    return { status: 500, body: { error: 'insert_failed' } };
  }

  return { status: 200, body: { ok: true, userType } };
};
