/**
 * ftp — log into a generated LAN host's FTP daemon.
 *
 * `ftp <host> [user]` reaches the box's vsftpd, authenticates SERVER-side through
 * the same endpoint `ssh` uses (one `/etc/passwd`, one tier — the door adds no
 * authorization dimension), and on success leaves the player at an `ftp>` prompt.
 *
 * The session is PARALLEL, not a hop. `ssh` pushes onto the hop chain and moves the
 * cwd, so the shell you were in is gone until you `exit`. An ftp login instead runs
 * ALONGSIDE the shell the player is standing in: the hop chain, the cwd and the tier
 * are untouched, and `quit` hands back a shell that never went anywhere. That is
 * what makes `lls`/`lcd` meaningful later — there are two machines in the room.
 *
 * Reachability is checked LOCALLY from the deterministic generated FS before any
 * password is asked, exactly as `ssh` does: only ~a third of hosts run the daemon,
 * so a box with no ftp door must refuse before prompting rather than take a
 * credential and hand it to a service that isn't there.
 */

import { asMachineId } from '../types.js';
import { generateHomeLan } from '../generation/generateHomeLan.js';
import { resolveLanHostIdentity } from '../generation/lanHostIdentity.js';
import { isPublicIp } from '../generation/ip.js';
import { addressForTarget } from '../network/resolveName.js';
import { LOOPBACK_IPV4, LOOPBACK_NAMES } from '../network/interfaces.js';
import { vantageOf } from '../network/vantage.js';
import { resolveDeepScanHosts } from '../scan/deepScanHosts.js';
import { readOpenPorts, type OpenPort } from '../services/pidfile.js';
import { SERVICE_CATALOG } from '../services/serviceCatalog.js';
import { displayVersion } from '../packages/packageVersions.js';
import { resolveAccessPointBox } from '../scan/accessPointBox.js';
import { admitOwnBoxLogin, ownBoxVisitFrom } from './ownBoxLogin.js';
import type {
  Command,
  CommandEnv,
  CommandResult,
  PublicAuthResult,
  PublicScanResolution,
  Session,
} from './types.js';

const USAGE = 'usage: ftp [-p port] <host> [user]';

const errorResult = (content: string, exitCode = 1): CommandResult => ({
  kind: 'sync',
  lines: [{ kind: 'error', content }],
  exitCode,
});

/** `-p <port>`, defaulting to the ftp door's own port rather than ssh's — a bare or
 *  non-numeric flag falls back the same way. */
const parsePort = (raw: string | true | undefined): number => {
  const port = typeof raw === 'string' ? Number(raw) : Number.NaN;
  return Number.isInteger(port) && port > 0 ? port : SERVICE_CATALOG.ftp.defaultPort;
};

/** Ctrl-C at either prompt: nothing was sent, nothing is held. */
const ABORTED: CommandResult = { kind: 'sync', lines: [], exitCode: 130 };

/** The vsftpd version the box's ftp door on `port` runs, as a version scan reports it,
 *  with the product name a scan prints in front of it taken off: the banner names the
 *  product itself. `undefined` when the answer holds no such door or no version. */
const ftpVersionIn = (ports: readonly OpenPort[], port: number): string | undefined => {
  const version = ports.find(
    (open) => open.service === SERVICE_CATALOG.ftp.service && open.port === port,
  )?.version;
  const product = displayVersion(SERVICE_CATALOG.ftp.package, '');
  return version?.startsWith(product) === true ? version.slice(product.length) : version;
};

/** Ask the server about the box the way `nmap` does, so the banner and a version scan
 *  always agree. Only the banner hangs on the answer: one that does not come names no
 *  version rather than stopping the login. */
const askVersion = async (
  ask: () => Promise<PublicScanResolution | null>,
  port: number,
): Promise<string | undefined> => {
  try {
    const resolution = await ask();
    return resolution === null ? undefined : ftpVersionIn(resolution.ports, port);
  } catch {
    return undefined;
  }
};

/** What this side knows of the daemon before it asks for anything. A door it has seen
 *  open greets at once, as a real daemon does on connect. A door only the server can see
 *  (a hop's own loopback, a fellow player's box) greets with the server's answer
 *  instead: a greeting before the prompt could come from a daemon that is not there. */
type Door = { readonly seen: boolean; readonly version: string | undefined };

const greeting = (target: string, door: Door) => [
  { kind: 'text' as const, content: `Connected to ${target}.` },
  {
    kind: 'text' as const,
    content: door.version === undefined ? '220 (vsFTPd)' : `220 (vsFTPd ${door.version})`,
  },
];

/** The greeting, for a door that has not already given it. */
const greetingAfter = (target: string, door: Door) => (door.seen ? [] : greeting(target, door));

type Credential = { readonly username: string; readonly password: string };

/** Ask the way a real client does, after the greeting of a door already seen: an account
 *  named on the command line skips the Name prompt, otherwise the player's own account is
 *  the offered default. `null` for an abort at either prompt. */
const askCredential = async (
  env: CommandEnv,
  target: string,
  named: string | undefined,
  door: Door,
): Promise<Credential | null> => {
  if (door.seen) {
    for (const line of greeting(target, door)) env.output.text(line.content);
  }
  try {
    const username =
      named ??
      (await env.prompt({ message: `Name (${target}:${env.session.username}): `, masked: false }));
    const password = await env.prompt({ message: 'Password: ', masked: true });
    return { username, password };
  } catch {
    return null;
  }
};

/** A rejected credential is the daemon answering (530, after its banner). Anything else
 *  never reached the daemon: for a door only the server could see, that is a connection
 *  that failed; for one that has already greeted, the connection that went after it. */
const refusal = (target: string, error: string, door: Door): CommandResult => {
  if (error === 'invalid_credentials') {
    return {
      kind: 'sync',
      lines: [...greetingAfter(target, door), { kind: 'error', content: '530 Login incorrect.' }],
      exitCode: 1,
    };
  }
  return errorResult(
    door.seen
      ? '421 Service not available, remote server has closed connection.'
      : 'ftp: connect: Connection refused',
  );
};

const accepted = (env: CommandEnv, target: string, door: Door, session: Session): CommandResult => {
  env.ftp.enter(session);
  return {
    kind: 'sync',
    lines: [...greetingAfter(target, door), { kind: 'text', content: '230 Login successful.' }],
    exitCode: 0,
  };
};

/** Ask for a credential and hand it to the own-network door, landing the parallel
 *  session on `machineId`. The server derives the network and address from the box the
 *  shell stands on (`callerMachineId`); the machine id for the row the client already
 *  knows, because it resolved the box to decide the door was there. Shared by the own-LAN
 *  and deep-layer paths — both reach the generated world through one endpoint, exactly
 *  as `ssh` does. */
const networkLogin = async (
  env: CommandEnv,
  target: string,
  essid: string,
  machineId: string,
  named: string | undefined,
  door: Door,
  knock: { readonly targetIp: string; readonly port?: number } = { targetIp: target },
): Promise<CommandResult> => {
  const credential = await askCredential(env, target, named, door);
  if (credential === null) return ABORTED;

  const sessionId = `ftp-${credential.username}-${env.now()}`;
  const result = await env.ftp.authenticate({
    sessionId,
    essid,
    targetIp: knock.targetIp,
    ...(knock.port === undefined ? {} : { port: knock.port }),
    username: credential.username,
    credential: { password: credential.password },
    parentSessionId: env.session.id,
    callerMachineId: env.session.machineId,
  });
  if (!result.ok) return refusal(target, result.error, door);

  return accepted(env, target, door, {
    id: sessionId,
    playerKey: env.identity.publicKeyHex,
    machineId: asMachineId(machineId),
    username: credential.username,
    userType: result.userType,
    kind: 'ftp',
    createdAt: env.now(),
    essid,
  });
};

/** A FELLOW OCCUPANT's box on the shell's LAN, reached directly over the shared WiFi.
 *  Nothing about it is derivable here — it is another player's machine — so the owner's
 *  id and tier come back from the server, which resolves the IP through the ESSID
 *  occupancy and places the login on its network. */
const occupantLogin = async (
  env: CommandEnv,
  target: string,
  essid: string,
  port: number,
  named: string | undefined,
  sourceIp: string | null,
  version: string | undefined,
  targetIp: string = target,
): Promise<CommandResult> => {
  const door: Door = { seen: false, version };
  const credential = await askCredential(env, target, named, door);
  if (credential === null) return ABORTED;

  const sessionId = `ftp-${credential.username}-${env.now()}`;
  const result = await env.ftp.authenticateSameLan({
    sessionId,
    essid,
    targetIp,
    username: credential.username,
    credential: { password: credential.password },
    port,
    parentSessionId: env.session.id,
    sourceIp,
    callerMachineId: env.session.machineId,
  });
  if (!result.ok) return refusal(target, result.error, door);

  return accepted(env, target, door, {
    id: sessionId,
    playerKey: env.identity.publicKeyHex,
    machineId: asMachineId(result.machineId),
    username: credential.username,
    userType: result.userType,
    kind: 'ftp',
    createdAt: env.now(),
    essid: result.essid,
  });
};

/** A host on the vantage's OWN generated LAN: reachability is deterministic, so it is
 *  resolved here before anything is typed. */
const lanLogin = async (
  env: CommandEnv,
  target: string,
  essid: string,
  named: string | undefined,
): Promise<CommandResult> => {
  const host = generateHomeLan(essid).hosts.find((candidate) => candidate.ip === target);
  if (host === undefined) return errorResult(`ftp: connect: No route to host`);

  // The pidfiles are the truth about what is listening — the same source `nmap`
  // reads, so a door the player was shown is a door that opens.
  const { baseFs, machineId } = resolveLanHostIdentity(host, essid);
  const open = readOpenPorts(baseFs).find((port) => port.service === SERVICE_CATALOG.ftp.service);
  if (open === undefined) return errorResult('ftp: connect: Connection refused');

  const version = await askVersion(() => resolveAccessPointBox(env, essid, host), open.port);
  return networkLogin(env, target, essid, machineId, named, { seen: true, version });
};

/** Another player's box, behind the port its owner forwarded. Nothing about it is
 *  derivable here — the forward table lives on THEIR gateway's journal — so both
 *  reachability and the machine id come back from the server. */
const publicLogin = async (
  env: CommandEnv,
  target: string,
  port: number,
  named: string | undefined,
  sourceIp: string | null,
): Promise<CommandResult> => {
  const resolution = await env.scan.resolvePublic(target, env.session.machineId);
  if (!resolution.found) return errorResult('ftp: connect: No route to host');
  // The port has to be answered by THIS daemon: a forward names one internal port, so
  // a stranger's :2121 reaching their sshd is not a door this command can open, and a
  // password typed at it would be handed over for nothing.
  const open = resolution.ports.some(
    (candidate) => candidate.port === port && candidate.service === SERVICE_CATALOG.ftp.service,
  );
  if (!open) return errorResult('ftp: connect: Connection refused');
  const door: Door = { seen: true, version: ftpVersionIn(resolution.ports, port) };

  const credential = await askCredential(env, target, named, door);
  if (credential === null) return ABORTED;

  const sessionId = `ftp-${credential.username}-${env.now()}`;
  const result: PublicAuthResult = await env.ftp.authenticatePublic({
    sessionId,
    target,
    port,
    username: credential.username,
    credential: { password: credential.password },
    parentSessionId: env.session.id,
    sourceIp,
    // The box this command is being RUN from, which is what the target actually saw.
    // A claim, not a credential: the server refuses a caller who holds no session there.
    callerMachineId: env.session.machineId,
  });
  if (!result.ok) return refusal(target, result.error, door);

  return accepted(env, target, door, {
    id: sessionId,
    playerKey: env.identity.publicKeyHex,
    machineId: asMachineId(result.machineId),
    username: credential.username,
    userType: result.userType,
    kind: 'ftp',
    createdAt: env.now(),
    essid: result.essid,
  });
};

/** The player's OWN box, reached at home, answered from its own tree: its own vsftpd
 *  has to be listening on the asked port, and `admitOwnBoxLogin` decides who gets in.
 *  The session runs beside a shell that never left its own box, so it carries the
 *  network that shell carries: none. */
const ownBoxLogin = async (
  env: CommandEnv,
  target: string,
  port: number,
  named: string | undefined,
  fromIp: string,
): Promise<CommandResult> => {
  const ports = readOpenPorts(env.fs.root());
  const open = ports.some(
    (candidate) => candidate.port === port && candidate.service === SERVICE_CATALOG.ftp.service,
  );
  if (!open) return errorResult('ftp: connect: Connection refused');
  const door: Door = { seen: true, version: ftpVersionIn(ports, port) };

  const credential = await askCredential(env, target, named, door);
  if (credential === null) return ABORTED;

  const userType = await admitOwnBoxLogin(env, {
    door: 'ftp',
    user: credential.username,
    credential: { password: credential.password },
    fromIp,
  });
  if (userType === null) return refusal(target, 'invalid_credentials', door);

  return accepted(env, target, door, {
    id: `ftp-${credential.username}-${env.now()}`,
    playerKey: env.identity.publicKeyHex,
    machineId: env.session.machineId,
    username: credential.username,
    userType,
    kind: 'ftp',
    createdAt: env.now(),
    essid: env.session.essid,
    fromIp,
  });
};

const execute: Command['execute'] = async (env, args, flags) => {
  const requested = args[0];
  if (requested === undefined) return errorResult(USAGE);

  // The player's own box, named for itself: loopback, or the address they were leased.
  // Asked before anything about the network, because loopback needs none.
  const ownSource = ownBoxVisitFrom(env, requested);
  if (ownSource !== null) {
    return ownBoxLogin(env, requested, parsePort(flags.get('-p')), args[1], ownSource);
  }

  // Where the shell stands: the hop on top of the stack, or the player's own WiFi on
  // their own box. Every address below is reached FROM there.
  const vantage = vantageOf(env.session, env.network);
  if (vantage === null) return errorResult('ftp: connect: Network is unreachable');
  const essid = vantage.essid;

  // `localhost` from a hop names the hop, whose live `/var/run` only the server can
  // read: loopback goes on as typed, with the port, for the server to place and check.
  // A box the network generates is placed by the own-LAN door; a player's workstation
  // has no address the network gives it, only its owner's lease, which is the same-LAN
  // door's to read.
  // No version scan answers for loopback, so its banner names none.
  if (LOOPBACK_NAMES.includes(requested)) {
    const port = parsePort(flags.get('-p'));
    return vantage.address === null
      ? occupantLogin(env, requested, essid, port, args[1], null, undefined, LOOPBACK_IPV4)
      : networkLogin(
          env,
          requested,
          essid,
          env.session.machineId,
          args[1],
          { seen: false, version: undefined },
          { targetIp: LOOPBACK_IPV4, port },
        );
  }

  // Who else is on this LAN, read at most once: a name on this network needs it to
  // resolve, and a private address needs it to tell a fellow occupant's box from a
  // generated one. Asked from the box the shell stands on, so a hop lists the hop's
  // neighbours.
  let occupantsRead: ReturnType<CommandEnv['scan']['resolveOccupants']> | undefined;
  const occupantsHere = () =>
    (occupantsRead ??= env.scan.resolveOccupants(essid, env.session.machineId));

  // A name becomes the address before anything routes on it, so every path below
  // sees the target it already knows how to reach. A name nothing answers to is left
  // exactly as typed, and falls through to the same unknown-target path an unknown
  // address takes.
  const target = await addressForTarget({
    essid,
    target: requested,
    resolveOccupants: occupantsHere,
  });

  if (isPublicIp(target)) {
    return publicLogin(env, target, parsePort(flags.get('-p')), args[1], vantage.address);
  }

  // A box on a deeper layer the shell reaches — the one a deep box stands on, the one a
  // gateway fronts, or one above — is reached there directly, through the same door the
  // own-LAN path uses. Its ports are the ones `nmap` shows from this shell (a switch's
  // live ACL already filtered from the resolution), so the two never disagree about what
  // answers; a denied port refuses exactly as an unserved one does.
  for (const segment of vantage.reaches) {
    if (segment.fronting === null) continue;
    const onLayer = resolveDeepScanHosts(essid, segment.fronting, env.fs.root()).hosts.find(
      (entry) => entry.host.ip === target,
    );
    if (onLayer === undefined) continue;
    const listening = onLayer.ports.find((open) => open.service === SERVICE_CATALOG.ftp.service);
    if (listening === undefined) return errorResult('ftp: connect: Connection refused');
    return networkLogin(env, target, essid, onLayer.machineId, args[1], {
      seen: true,
      version: ftpVersionIn(onLayer.ports, listening.port),
    });
  }

  // A fellow occupant's box on the shared LAN, reached directly — checked BEFORE the
  // generated LAN so a real occupant wins an octet collision with a generated NPC, the
  // same precedence `ssh` and the scan merge take.
  const occupants = await occupantsHere();
  if (occupants.some((occupant) => occupant.localIp === target)) {
    const port = parsePort(flags.get('-p'));
    const version = await askVersion(
      () => env.scan.resolveOccupant(essid, target, env.session.machineId),
      port,
    );
    return occupantLogin(env, target, essid, port, args[1], vantage.address, version);
  }

  return lanLogin(env, target, essid, args[1]);
};

export const ftp: Command = {
  name: 'ftp',
  description: 'Transfer files to and from a remote machine over FTP',
  category: 'network',
  tier: 'guest',
  availability: { kind: 'localhost-only' },
  // Prompts for a name and a password before its sub-shell ever opens.
  withoutTty: 'ftp: must be run from a terminal',
  withoutScript: 'ftp: cannot be run from a script',
  flags: { '-p': 'string' },
  manual: {
    synopsis: 'ftp [-p port] <host> [user]',
    description:
      'Open a file-transfer session on a remote host running an FTP server. Prompts ' +
      'for the account password and, on success, leaves you at an "ftp>" prompt where ' +
      'you browse the remote machine and move files between it and your own. Your shell ' +
      'stays exactly where it was — "quit" hands it straight back. Run inside a remote ' +
      'shell, the connection travels from that box over the network you are on there: it ' +
      'reaches what that box reaches, and the host records that box’s address. ' +
      '"localhost" is the box your shell is on.',
    arguments: [
      { name: 'host', description: 'The host IP to connect to, e.g. 192.168.1.5', required: true },
      {
        name: 'user',
        description: 'The account to log in as. Omitted, you are asked for it.',
        required: false,
      },
    ],
    examples: [
      { command: 'ftp 192.168.1.5', description: 'Connect to the FTP server on 192.168.1.5' },
      { command: 'ftp 192.168.1.5 guest', description: 'Connect as the guest account' },
      {
        command: 'ftp -p 2121 203.0.113.7 guest',
        description: "Connect through a forwarded port on someone else's public address",
      },
    ],
  },
  execute,
};
