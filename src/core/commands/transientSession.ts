/**
 * The short-lived login a command holds on a remote box for one job, and how it reaches
 * the box first.
 *
 * A row opened by a credential, one job run through it at the tier the credential
 * bought, and the row closed behind it on every way out. Reachability is read before
 * anything is typed, from the target's sshd specifically: a command that rides sshd
 * reaches exactly what `ssh` reaches, so a box serving no sshd is shut to it whatever
 * else it runs.
 */

import { asMachineId } from '../types.js';
import { generateHomeLan } from '../generation/generateHomeLan.js';
import { resolveLanHostIdentity } from '../generation/lanHostIdentity.js';
import { isPublicIp } from '../generation/ip.js';
import { addressForTarget } from '../network/resolveName.js';
import { admitOwnBoxLogin, ownBoxVisitFrom } from './ownBoxLogin.js';
import { LOOPBACK_IPV4, LOOPBACK_NAMES } from '../network/interfaces.js';
import { vantageOf } from '../network/vantage.js';
import { resolveDeepScanHosts } from '../scan/deepScanHosts.js';
import { readOpenPorts } from '../services/pidfile.js';
import { SERVICE_CATALOG } from '../services/serviceCatalog.js';
import { errorLine, streamedResult, text } from './streaming.js';
import type {
  CommandEnv,
  CommandResult,
  PublicAuthResult,
  Session,
  TerminalLine,
} from './types.js';
import type { UserType } from '../types.js';
import type { Directory } from '../filesystem/types.js';
import type { DoorCredential } from '../sessions/doorAdmission.js';

/** Who to log in as, and where. */
export type RemoteTarget = {
  readonly user: string;
  readonly host: string;
};

/** The port a host's `sshd` listens on, or null when it runs no ssh at all. The
 *  pidfiles are the truth about what is listening — the same source `nmap` reads and
 *  the ftp door checks its own daemon through, so a door the player was SHOWN is a
 *  door that opens. */
const sshPortOf = (fs: Directory): number | null =>
  readOpenPorts(fs).find((open) => open.service === SERVICE_CATALOG.ssh.service)?.port ?? null;

/** `-p <port>`; a bare or non-numeric flag is no port at all, and the caller then
 *  falls back to whatever the target is actually serving. */
const parsePort = (raw: string | true | undefined): number | null => {
  if (typeof raw !== 'string') return null;
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 ? port : null;
};

/** An answer that needs no round-trip: nothing is pending, so there is nothing to
 *  announce and nothing to pace. Only the path that actually reaches the network
 *  streams. */
export const failure = (line: string): CommandResult => ({
  kind: 'sync',
  lines: [errorLine(line)],
  exitCode: 1,
});

/** Ctrl-C at the password prompt: nothing was sent, so nothing is held and nothing
 *  needs saying. */
const ABORTED: CommandResult = { kind: 'sync', lines: [], exitCode: 130 };

/** What one direction has to say once the session exists. Both directions answer in
 *  this shape so the row is closed by the SAME line of code either way, rather than
 *  by each path remembering to. */
export type Transfer = {
  readonly lines: readonly TerminalLine[];
  readonly exitCode: number;
};

/** Ctrl-C once a session is open: nothing lands and nothing is said, matching an
 *  abandoned password prompt. The row is still closed — by the caller, on the way
 *  out, exactly as a completed transfer's is. */
export const INTERRUPTED: Transfer = { lines: [], exitCode: 130 };

/** The port knocked on when the player names none — sshd's, because the login rides
 *  sshd and reaches exactly what an `ssh` login reaches. */
const SSH_PORT = SERVICE_CATALOG.ssh.defaultPort;

/** A refusal before any login, without the name of the program that speaks it: the
 *  caller says that. */
const unreachable = (host: string, port: number): string =>
  `connect to host ${host} port ${port}: Connection refused`;

/** What is on the other end, once something has been established to be there: the
 *  port that answered, and the login that opens a row on whatever is behind it. By
 *  the time a password has been typed the two ways of getting here — a host on the
 *  player's own LAN, and a stranger's box behind a forward — differ in nothing else,
 *  which is why everything after this point is one piece of code. */
type Reach = {
  readonly port: number;
  readonly login: (sessionId: string, credential: DoorCredential) => Promise<Login>;
};

/** A login's answer. Across the network the box is always on SOME network; the
 *  player's own box, reached at home, stands on none of its own. */
type Login =
  | Extract<PublicAuthResult, { readonly ok: false }>
  | {
      readonly ok: true;
      readonly userType: UserType;
      readonly machineId: string;
      readonly essid: string | null;
    };

type Reached =
  | { readonly ok: true; readonly reach: Reach }
  | { readonly ok: false; readonly line: string };

/** Whether `fs`'s sshd answers the port a transfer knocks on — an explicit `-p` has to
 *  name the port it listens on, because a transfer reaches a login's door and never one
 *  the box answers with something else — and which port that knock went to. */
const sshdAnswering = (
  fs: Directory,
  portFlag: string | true | undefined,
): { readonly port: number; readonly open: boolean } => {
  const serving = sshPortOf(fs);
  const port = parsePort(portFlag) ?? serving ?? SSH_PORT;
  return { port, open: port === serving };
};

/** A host on the player's OWN generated LAN: what is listening is deterministic, so
 *  it is settled here before anything is typed. The ssh daemon's pidfile is the whole
 *  of what reachability means — an explicit `-p` has to name that same port, because
 *  a transfer reaches a login's door and never one the box answers with something
 *  else. The machine id is resolvable locally, so the login supplies it rather than
 *  waiting to be told. */
const reachLan = (
  env: CommandEnv,
  remote: RemoteTarget,
  essid: string,
  portFlag: string | true | undefined,
): Reached => {
  const host = generateHomeLan(essid).hosts.find((candidate) => candidate.ip === remote.host);
  if (host === undefined) {
    return {
      ok: false,
      line: `connect to host ${remote.host} port ${SSH_PORT}: No route to host`,
    };
  }

  const { machineId, baseFs } = resolveLanHostIdentity(host, essid);
  const door = sshdAnswering(baseFs, portFlag);
  if (!door.open) return { ok: false, line: unreachable(remote.host, door.port) };

  return {
    ok: true,
    reach: {
      port: door.port,
      login: async (sessionId, credential) => {
        const authenticated = await env.scp.authenticate({
          sessionId,
          essid,
          targetIp: remote.host,
          username: remote.user,
          credential,
          parentSessionId: env.session.id,
          // The box the transfer is run from, so the server places it on that box's
          // network and traces it to that box's address — not the player's home.
          callerMachineId: env.session.machineId,
        });
        return authenticated.ok
          ? { ok: true, userType: authenticated.userType, machineId, essid }
          : authenticated;
      },
    },
  };
};

/** Another player's box, behind the port its owner forwarded. Nothing about it is
 *  derivable here — the forward table lives on THEIR gateway's journal — so both
 *  reachability and the machine id come back from the server. The forward has to be
 *  answered by SSHD: a forward names ONE internal port, so a stranger's ftp door is
 *  not a door this command can open, and a password typed at it would be spent for
 *  nothing. */
const reachPublic = async (
  env: CommandEnv,
  remote: RemoteTarget,
  portFlag: string | true | undefined,
  sourceIp: string | null,
): Promise<Reached> => {
  const port = parsePort(portFlag) ?? SSH_PORT;
  const resolution = await env.scan.resolvePublic(remote.host, env.session.machineId);
  if (!resolution.found) {
    return {
      ok: false,
      line: `connect to host ${remote.host} port ${port}: No route to host`,
    };
  }
  const serving = resolution.ports.some(
    (candidate) => candidate.port === port && candidate.service === SERVICE_CATALOG.ssh.service,
  );
  if (!serving) return { ok: false, line: unreachable(remote.host, port) };

  return {
    ok: true,
    reach: {
      port,
      login: (sessionId, credential) =>
        env.scp.authenticatePublic({
          sessionId,
          target: remote.host,
          port,
          username: remote.user,
          credential,
          parentSessionId: env.session.id,
          sourceIp,
          // The box this transfer is being RUN from, which is what the target
          // actually saw. A claim, not a credential: the server refuses a caller who
          // holds no session there.
          callerMachineId: env.session.machineId,
        }),
    },
  };
};

/** The player's OWN box, reached at home, answered from its own tree: its own sshd has
 *  to answer, and `admitOwnBoxLogin` decides who gets in. The transfer then runs on the
 *  box the shell already stands on, as the account that login bought — and the session
 *  stands where the shell does, so it carries the network the shell carries: none. */
const reachOwnBox = (
  env: CommandEnv,
  remote: RemoteTarget,
  portFlag: string | true | undefined,
  fromIp: string,
): Reached => {
  const door = sshdAnswering(env.fs.root(), portFlag);
  if (!door.open) return { ok: false, line: unreachable(remote.host, door.port) };

  return {
    ok: true,
    reach: {
      port: door.port,
      login: async (_sessionId, credential) => {
        const userType = await admitOwnBoxLogin(env, {
          door: 'scp',
          user: remote.user,
          credential,
          fromIp,
        });
        return userType === null
          ? { ok: false, error: 'invalid_credentials' }
          : { ok: true, userType, machineId: env.session.machineId, essid: env.session.essid };
      },
    },
  };
};

/** A host on a deeper layer the shell reaches, resolved like `ssh`'s deep arm: the
 *  box's own ports (a fronting switch's live ACL already filtered) decide reachability,
 *  and the login rides the same `authenticate` endpoint the own-LAN path does, landing
 *  on the id the resolution named. A denied or non-ssh port refuses like a shut one. */
const reachDeep = (
  env: CommandEnv,
  remote: RemoteTarget,
  essid: string,
  machineId: string,
  port: number,
): Reach => ({
  port,
  login: async (sessionId, credential) => {
    const authenticated = await env.scp.authenticate({
      sessionId,
      essid,
      targetIp: remote.host,
      username: remote.user,
      credential,
      parentSessionId: env.session.id,
      callerMachineId: env.session.machineId,
    });
    return authenticated.ok
      ? { ok: true, userType: authenticated.userType, machineId, essid }
      : authenticated;
  },
});

/** A FELLOW OCCUPANT's box on the shell's LAN, reached directly over shared WiFi: the
 *  owner's id and tier come back from the server, which resolves the IP through the
 *  ESSID occupancy. */
const reachOccupant = (
  env: CommandEnv,
  remote: RemoteTarget,
  essid: string,
  port: number,
  sourceIp: string | null,
): Reach => ({
  port,
  login: (sessionId, credential) =>
    env.scp.authenticateSameLan({
      sessionId,
      essid,
      targetIp: remote.host,
      username: remote.user,
      credential,
      port,
      parentSessionId: env.session.id,
      sourceIp,
      callerMachineId: env.session.machineId,
    }),
});

/** The box the shell stands on, named `localhost` from a hop. Its live `/var/run` is
 *  the server's to read, so loopback goes on with the port for the server to place and
 *  check. A box the network generates is placed by the own-LAN door, and the transfer
 *  lands where the shell stands; a player's workstation has no address the network gives
 *  it, only its owner's lease, which is the same-LAN door's to read. */
const reachHop = (
  env: CommandEnv,
  remote: RemoteTarget,
  vantage: NonNullable<ReturnType<typeof vantageOf>>,
  portFlag: string | true | undefined,
): Reach => {
  const port = parsePort(portFlag) ?? SSH_PORT;
  const onLoopback = { ...remote, host: LOOPBACK_IPV4 };
  if (vantage.address === null) return reachOccupant(env, onLoopback, vantage.essid, port, null);
  return {
    port,
    login: async (sessionId, credential) => {
      const authenticated = await env.scp.authenticate({
        sessionId,
        essid: vantage.essid,
        targetIp: LOOPBACK_IPV4,
        port,
        username: remote.user,
        credential,
        parentSessionId: env.session.id,
        callerMachineId: env.session.machineId,
      });
      return authenticated.ok
        ? {
            ok: true,
            userType: authenticated.userType,
            machineId: env.session.machineId,
            essid: vantage.essid,
          }
        : authenticated;
    },
  };
};

/** A private address from the box the shell stands on: a deeper layer the box fronts, a
 *  fellow occupant, or an ordinary generated host — the three ways `ssh` reaches a
 *  private target, in its order so a real occupant wins an octet collision. */
const reachPrivate = async (
  env: CommandEnv,
  remote: RemoteTarget,
  essid: string,
  vantage: NonNullable<ReturnType<typeof vantageOf>>,
  portFlag: string | true | undefined,
  occupantsHere: () => ReturnType<CommandEnv['scan']['resolveOccupants']>,
): Promise<Reached> => {
  for (const segment of vantage.reaches) {
    if (segment.fronting === null) continue;
    const onLayer = resolveDeepScanHosts(essid, segment.fronting, env.fs.root()).hosts.find(
      (entry) => entry.host.ip === remote.host,
    );
    if (onLayer === undefined) continue;
    const port = parsePort(portFlag) ?? SSH_PORT;
    if (
      !onLayer.ports.some(
        (open) => open.port === port && open.service === SERVICE_CATALOG.ssh.service,
      )
    ) {
      return { ok: false, line: unreachable(remote.host, port) };
    }
    return { ok: true, reach: reachDeep(env, remote, essid, onLayer.machineId, port) };
  }

  const occupants = await occupantsHere();
  if (occupants.some((occupant) => occupant.localIp === remote.host)) {
    return {
      ok: true,
      reach: reachOccupant(env, remote, essid, parsePort(portFlag) ?? SSH_PORT, vantage.address),
    };
  }

  return reachLan(env, remote, essid, portFlag);
};

/** The target named on the command line, reached from where the shell stands, and the
 *  operand as the rest of the transfer should name it. The player's own box, named for
 *  itself at home, is answered from its own tree before anything asks about the
 *  network — loopback needs none. Everything else is reached across it, with a name
 *  turned into the address it routes on. */
const reachTarget = async (
  env: CommandEnv,
  typed: RemoteTarget,
  portFlag: string | true | undefined,
): Promise<{ readonly remote: RemoteTarget; readonly reached: Reached }> => {
  const ownSource = ownBoxVisitFrom(env, typed.host);
  if (ownSource !== null) {
    return { remote: typed, reached: reachOwnBox(env, typed, portFlag, ownSource) };
  }

  // Where the shell stands: the hop on top of the stack, or the player's own WiFi on
  // their own box. Every address below is reached FROM there.
  const vantage = vantageOf(env.session, env.network);
  if (vantage === null) {
    return { remote: typed, reached: { ok: false, line: 'Network is unreachable' } };
  }
  const essid = vantage.essid;
  // From a hop, `localhost` is the hop: nothing on this side can say what it answers.
  if (LOOPBACK_NAMES.includes(typed.host)) {
    return { remote: typed, reached: { ok: true, reach: reachHop(env, typed, vantage, portFlag) } };
  }

  // Who else is on this LAN, read at most once and from the box the shell stands on, so
  // a hop lists the hop's neighbours — for a name to resolve, and to tell a fellow
  // occupant's box from a generated one.
  let occupantsRead: ReturnType<CommandEnv['scan']['resolveOccupants']> | undefined;
  const occupantsHere = () =>
    (occupantsRead ??= env.scan.resolveOccupants(essid, env.session.machineId));

  // A name becomes the address before anything routes on it, so every path below
  // sees the target it already knows how to reach. A name nothing answers to is left
  // exactly as typed, and falls through to the same unknown-target path an unknown
  // address takes.
  const remote = {
    ...typed,
    host: await addressForTarget({ essid, target: typed.host, resolveOccupants: occupantsHere }),
  };

  const reached = isPublicIp(remote.host)
    ? await reachPublic(env, remote, portFlag, vantage.address)
    : await reachPrivate(env, remote, essid, vantage, portFlag, occupantsHere);
  return { remote, reached };
};

/** Reach the target, hold a session open for exactly one transfer, and close it
 *  behind whatever the transfer had to say. Every job and every way of getting there
 *  comes through here, so the row's lifetime is one piece of code rather than a
 *  discipline each path has to keep: create → transfer → end, with the end on EVERY
 *  way out. */
export const connectAndTransfer = async (params: {
  readonly env: CommandEnv;
  readonly remote: RemoteTarget;
  readonly portFlag: string | true | undefined;
  /** The program a refusal before the job speaks as: `scp: connect to host …`. */
  readonly program: string;
  /** Whether `Connecting to <host>...` paints while the login is pending, as scp's does. */
  readonly announces: boolean;
  /** The private key offered before any password, or null to ask for one. */
  readonly key: string | null;
  /** The job, run through the session the login opened. */
  readonly transfer: (session: Session) => Promise<Transfer>;
}): Promise<CommandResult> => {
  const { env } = params;
  const spoken = (line: string): string => `${params.program}: ${line}`;

  const { remote, reached } = await reachTarget(env, params.remote, params.portFlag);
  if (!reached.ok) return failure(spoken(reached.line));

  const sessionId = `scp-${remote.user}-${env.now()}`;

  // The key goes first, before anything is asked or streamed: an accepted key needs no
  // password, a refused one is followed by the prompt, and any other answer (the door
  // gone, the network down) is the transfer's answer with nothing typed.
  const byKey =
    params.key === null ? null : await reached.reach.login(sessionId, { privateKey: params.key });
  if (byKey !== null && !byKey.ok && byKey.error !== 'invalid_credentials') {
    return failure(spoken(unreachable(remote.host, reached.reach.port)));
  }
  let login: () => Promise<Login>;
  if (byKey?.ok === true) {
    login = async () => byKey;
  } else {
    let password: string;
    try {
      password = await env.prompt({
        message: `${remote.user}@${remote.host}'s password: `,
        masked: true,
      });
    } catch {
      return ABORTED;
    }
    login = () => reached.reach.login(sessionId, { password });
  }

  return streamedResult(
    (async function* stream(): AsyncGenerator<TerminalLine, number> {
      // Announced BEFORE the round-trip, so the line paints while it is pending
      // rather than narrating it afterwards.
      if (params.announces) yield text(`Connecting to ${remote.host}...`);

      const authenticated = await login();
      if (!authenticated.ok) {
        // No row was created, so there is nothing to close behind us.
        yield errorLine(
          authenticated.error === 'invalid_credentials'
            ? 'Permission denied (password).'
            : spoken(unreachable(remote.host, reached.reach.port)),
        );
        return 1;
      }

      const session: Session = {
        id: sessionId,
        playerKey: env.identity.publicKeyHex,
        machineId: asMachineId(authenticated.machineId),
        username: remote.user,
        userType: authenticated.userType,
        kind: 'scp',
        createdAt: env.now(),
        essid: authenticated.essid,
      };

      const transferred = env.signal.aborted ? INTERRUPTED : await params.transfer(session);
      // Whichever way it went, including an abandoned one: a row outliving the
      // command that opened it is a door held ajar by something that has already
      // printed its last line.
      env.scp.end(sessionId);

      yield* transferred.lines;
      return transferred.exitCode;
    })(),
  );
};
