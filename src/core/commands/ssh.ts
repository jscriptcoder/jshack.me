/**
 * ssh — log into a generated remote LAN host (ssh epic, PR 3c).
 *
 * `ssh [-p port] user@host` connects to a host on the player's connected LAN,
 * authenticates the password SERVER-side via the `env.ssh.authenticate` seam (the
 * server regenerates the host's `/etc/passwd` and validates), and on success
 * pushes the remote session onto the hop chain + moves into the remote home. The
 * prompt then reflects the remote box; `ls`/`cat` browse its tree.
 *
 * Reachability is checked LOCALLY from the deterministic generated FS before any
 * password is asked: a target that isn't a host on your LAN is "No route to
 * host"; a host whose `sshd` isn't running on the requested port (default 22,
 * `-p` overrides) is "Connection refused". Only a reachable host prompts. Auth
 * failures (bad password / unknown user collapse to "Permission denied") push no
 * session. The client never claims a tier — the userType comes back server-derived.
 */

import { asMachineId } from '../types.js';
import { generateHomeLan } from '../generation/generateHomeLan.js';
import { isInnerGateway, resolveLanHostIdentity } from '../generation/lanHostIdentity.js';
import { isPublicIp } from '../generation/ip.js';
import { LOOPBACK_IPV4, LOOPBACK_NAMES } from '../network/interfaces.js';
import { addressForTarget } from '../network/resolveName.js';
import { vantageOf } from '../network/vantage.js';
import { resolveDeepScanHosts } from '../scan/deepScanHosts.js';
import { accessPointBoxIsDown } from '../scan/accessPointBox.js';
import { parsePidfilePort } from '../services/pidfile.js';
import { admitOwnBoxLogin, ownBoxVisitFrom } from './ownBoxLogin.js';
import type { Command, CommandEnv, CommandResult, Session } from './types.js';
import type { Directory } from '../filesystem/types.js';
import { homeDirectory } from '../sessions/homeDirectory.js';
import { loginOfferingKey, offeredKey } from './offeredKey.js';

const DEFAULT_PORT = 22;
const SSHD_PIDFILE = 'sshd.pid';
const USAGE = 'usage: ssh [-p port] user@host';

const errorResult = (content: string, exitCode = 255): CommandResult => ({
  kind: 'sync',
  lines: [{ kind: 'error', content }],
  exitCode,
});

const connectError = (host: string, port: number, reason: string): CommandResult =>
  errorResult(`ssh: connect to host ${host} port ${port}: ${reason}`);

/** Split `user@host` into its parts, or null if it isn't that shape (empty user
 *  or empty host both reject). */
const parseTarget = (raw: string): { readonly user: string; readonly host: string } | null => {
  const at = raw.indexOf('@');
  if (at <= 0 || at === raw.length - 1) return null;
  return { user: raw.slice(0, at), host: raw.slice(at + 1) };
};

/** Who logs in where, and the private key the shell offers first, if it has one. */
type Login = {
  readonly user: string;
  readonly host: string;
  readonly key: string | null;
};

/** `-p <port>` (default 22); a non-numeric/missing/valueless flag falls back to the
 *  default. `raw` is `true` for a bare `-p` and `undefined` when absent — both
 *  non-strings, so one `typeof` guard covers them. */
const parsePort = (raw: string | true | undefined): number => {
  if (typeof raw !== 'string') return DEFAULT_PORT;
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 ? port : DEFAULT_PORT;
};

/** The port a host's `sshd` listens on (from `/var/run/sshd.pid`), or null when no
 *  ssh service is running there. */
const sshPortOf = (fs: Directory): number | null => {
  const varDir = fs.entries.get('var');
  if (varDir === undefined || varDir.kind !== 'directory') return null;
  const run = varDir.entries.get('run');
  if (run === undefined || run.kind !== 'directory') return null;
  const pid = run.entries.get(SSHD_PIDFILE);
  return pid !== undefined && pid.kind === 'file' ? parsePidfilePort(pid.content) : null;
};

/** Cross-player login to a PUBLIC IP (Story 2): the target isn't on the player's
 *  own LAN, so reachability comes from the server via `env.scan.resolvePublic`
 *  (host up? ssh on the asked port?) and auth from `env.ssh.authenticatePublic`,
 *  which lands the session on the OWNER's real workstation id — whose name drives
 *  the prompt hostname. */
const executePublicLogin = async (
  env: CommandEnv,
  target: Login,
  port: number,
  sourceIp: string | null,
): Promise<CommandResult> => {
  const resolution = await env.scan.resolvePublic(target.host, env.session.machineId);
  if (!resolution.found) {
    return connectError(target.host, port, 'No route to host');
  }
  if (!resolution.ports.some((open) => open.port === port && open.service === 'ssh')) {
    return connectError(target.host, port, 'Connection refused');
  }

  const sessionId = `ssh-${target.user}-${env.now()}`;
  const result = await loginOfferingKey(env, {
    key: target.key,
    promptMessage: `${target.user}@${target.host}'s password: `,
    attempt: (credential) =>
      env.ssh.authenticatePublic({
        sessionId,
        target: target.host,
        username: target.user,
        credential,
        port,
        parentSessionId: env.session.id,
        sourceIp,
        // The box the shell is standing on: the target logs the login as coming from that
        // box's network, so a login out of a hop names the hop's network, not the player's.
        callerMachineId: env.session.machineId,
      }),
  });
  if (result === 'interrupted') return { kind: 'sync', lines: [], exitCode: 130 };
  if (!result.ok) {
    if (result.error === 'invalid_credentials') return errorResult('Permission denied (password).');
    if (result.error === 'host_unreachable') {
      return connectError(target.host, port, 'Connection refused');
    }
    return connectError(target.host, port, 'Network error');
  }

  const session: Session = {
    id: sessionId,
    playerKey: env.session.playerKey,
    machineId: asMachineId(result.machineId),
    username: target.user,
    userType: result.userType,
    kind: 'ssh',
    createdAt: env.now(),
    essid: result.essid,
  };
  env.pushSession(session);
  env.setCwd(homeDirectory({ username: target.user, userType: result.userType }));
  return { kind: 'sync', lines: [], exitCode: 0 };
};

/** Same-LAN login to a FELLOW OCCUPANT (Story 7): the target is a private IP on the
 *  player's own ESSID owned by another occupant, reached DIRECTLY over the shared LAN
 *  (no router/NAT). Reachability + auth go through `env.ssh.authenticateSameLan`, which
 *  resolves the IP via the ESSID occupancy and lands the session on the OWNER's real
 *  workstation id — whose name drives the prompt hostname. */
const executeSameLanLogin = async (
  env: CommandEnv,
  target: Login,
  port: number,
  sourceIp: string | null,
  essid: string,
  targetIp: string = target.host,
): Promise<CommandResult> => {
  const sessionId = `ssh-${target.user}-${env.now()}`;
  const result = await loginOfferingKey(env, {
    key: target.key,
    promptMessage: `${target.user}@${target.host}'s password: `,
    attempt: (credential) =>
      env.ssh.authenticateSameLan({
        sessionId,
        essid,
        targetIp,
        username: target.user,
        credential,
        port,
        parentSessionId: env.session.id,
        sourceIp,
        // The box the shell stands on: the server places the login on its network.
        callerMachineId: env.session.machineId,
      }),
  });
  if (result === 'interrupted') return { kind: 'sync', lines: [], exitCode: 130 };
  if (!result.ok) {
    if (result.error === 'invalid_credentials') return errorResult('Permission denied (password).');
    if (result.error === 'host_unreachable') {
      return connectError(target.host, port, 'Connection refused');
    }
    return connectError(target.host, port, 'Network error');
  }

  const session: Session = {
    id: sessionId,
    playerKey: env.session.playerKey,
    machineId: asMachineId(result.machineId),
    username: target.user,
    userType: result.userType,
    kind: 'ssh',
    createdAt: env.now(),
    essid: result.essid,
  };
  env.pushSession(session);
  env.setCwd(homeDirectory({ username: target.user, userType: result.userType }));
  return { kind: 'sync', lines: [], exitCode: 0 };
};

/** Login THROUGH a NAT forward on the player's OWN inner gateway (multi-layer depth):
 *  the forward lives on the gateway's server-side journal, so reachability comes from
 *  `env.scan.resolveInnerGateway` (the gateway's own ports ∪ its live forwards) and auth
 *  from `env.ssh.authenticateInnerGateway`, which routes the forwarded port to the deep
 *  host behind the gateway and lands the session on THAT host's id — whose name drives
 *  the prompt hostname. Only an ssh forward connects; a dark/down gateway is "No route
 *  to host", a port with no live ssh forward is "Connection refused". */
const executeForwardLogin = async (
  env: CommandEnv,
  target: Login,
  port: number,
  sourceIp: string | null,
  essid: string,
): Promise<CommandResult> => {
  const resolution = await env.scan.resolveInnerGateway(essid, target.host, env.session.machineId);
  if (!resolution.found) {
    return connectError(target.host, port, 'No route to host');
  }
  if (!resolution.ports.some((open) => open.port === port && open.service === 'ssh')) {
    return connectError(target.host, port, 'Connection refused');
  }

  const sessionId = `ssh-${target.user}-${env.now()}`;
  const result = await loginOfferingKey(env, {
    key: target.key,
    promptMessage: `${target.user}@${target.host}'s password: `,
    attempt: (credential) =>
      env.ssh.authenticateInnerGateway({
        sessionId,
        essid,
        target: target.host,
        username: target.user,
        credential,
        port,
        parentSessionId: env.session.id,
        sourceIp,
        // The forward is on the network the shell stands on; the server checks that rather
        // than taking the network's name on the client's word.
        callerMachineId: env.session.machineId,
      }),
  });
  if (result === 'interrupted') return { kind: 'sync', lines: [], exitCode: 130 };
  if (!result.ok) {
    if (result.error === 'invalid_credentials') return errorResult('Permission denied (password).');
    if (result.error === 'host_unreachable') {
      return connectError(target.host, port, 'Connection refused');
    }
    return connectError(target.host, port, 'Network error');
  }

  const session: Session = {
    id: sessionId,
    playerKey: env.session.playerKey,
    machineId: asMachineId(result.machineId),
    username: target.user,
    userType: result.userType,
    kind: 'ssh',
    createdAt: env.now(),
    essid: result.essid,
  };
  env.pushSession(session);
  env.setCwd(homeDirectory({ username: target.user, userType: result.userType }));
  return { kind: 'sync', lines: [], exitCode: 0 };
};

/** Login to a box the network generates — on its LAN, or on a deep layer the shell
 *  reaches. Reachability is already settled locally; the server works out from the box
 *  the shell stands on which network the target is on and the address it arrives from,
 *  rather than taking either on the client's word. */
const executeNetworkLogin = async (
  env: CommandEnv,
  target: Login,
  port: number,
  essid: string,
  machineId: string,
  knock: { readonly targetIp: string; readonly port?: number } = { targetIp: target.host },
): Promise<CommandResult> => {
  const sessionId = `ssh-${target.user}-${env.now()}`;
  const result = await loginOfferingKey(env, {
    key: target.key,
    promptMessage: `${target.user}@${target.host}'s password: `,
    attempt: (credential) =>
      env.ssh.authenticate({
        sessionId,
        essid,
        targetIp: knock.targetIp,
        ...(knock.port === undefined ? {} : { port: knock.port }),
        username: target.user,
        credential,
        parentSessionId: env.session.id,
        callerMachineId: env.session.machineId,
      }),
  });
  if (result === 'interrupted') return { kind: 'sync', lines: [], exitCode: 130 };
  if (!result.ok) {
    if (result.error === 'invalid_credentials') return errorResult('Permission denied (password).');
    if (result.error === 'host_unreachable') {
      return connectError(target.host, port, 'Connection refused');
    }
    return connectError(target.host, port, 'Network error');
  }

  const session: Session = {
    id: sessionId,
    playerKey: env.session.playerKey,
    machineId: asMachineId(machineId),
    username: target.user,
    userType: result.userType,
    kind: 'ssh',
    createdAt: env.now(),
    essid,
  };
  env.pushSession(session);
  env.setCwd(homeDirectory({ username: target.user, userType: result.userType }));
  return { kind: 'sync', lines: [], exitCode: 0 };
};

/** Login to the player's OWN box, answered from its own tree: its own sshd has to be
 *  listening on the asked port, and `admitOwnBoxLogin` decides who gets in. The session
 *  stands where the shell beneath it stood, so the box keeps travelling from home. */
const executeOwnBoxLogin = async (
  env: CommandEnv,
  target: Login,
  port: number,
  fromIp: string,
): Promise<CommandResult> => {
  const root = env.fs.root();
  if (sshPortOf(root) !== port) {
    return connectError(target.host, port, 'Connection refused');
  }

  const result = await loginOfferingKey(env, {
    key: target.key,
    promptMessage: `${target.user}@${target.host}'s password: `,
    attempt: async (credential) => {
      const admitted = await admitOwnBoxLogin(env, {
        door: 'ssh',
        user: target.user,
        credential,
        fromIp,
      });
      return admitted === null
        ? { ok: false as const, error: 'invalid_credentials' as const }
        : { ok: true as const, userType: admitted };
    },
  });
  if (result === 'interrupted') return { kind: 'sync', lines: [], exitCode: 130 };
  if (!result.ok) return errorResult('Permission denied (password).');
  const userType = result.userType;

  env.pushSession({
    id: `ssh-${target.user}-${env.now()}`,
    playerKey: env.session.playerKey,
    machineId: env.session.machineId,
    username: target.user,
    userType,
    kind: 'ssh',
    createdAt: env.now(),
    essid: env.session.essid,
  });
  env.setCwd(homeDirectory({ username: target.user, userType }));
  return { kind: 'sync', lines: [], exitCode: 0 };
};

const execute: Command['execute'] = async (env, args, flags) => {
  const rawTarget = args[0];
  if (rawTarget === undefined) return errorResult(USAGE);
  const parsed = parseTarget(rawTarget);
  if (parsed === null) return errorResult(USAGE);
  const requested: Login = { ...parsed, key: offeredKey(env, flags.get('-i')) };
  const port = parsePort(flags.get('-p'));

  // The player's own box, named for itself: loopback, or the address they were leased.
  // Asked before anything about the network, because loopback needs none — it answers
  // with the WiFi down.
  const ownSource = ownBoxVisitFrom(env, requested.host);
  if (ownSource !== null) return executeOwnBoxLogin(env, requested, port, ownSource);

  // Where the shell stands: the hop on top of the stack, or the player's own WiFi on
  // their own box. Every address below is reached FROM there, so a private address
  // names a host on the hop's LAN, and the player's home LAN is out of reach from a
  // hop on any other network.
  const vantage = vantageOf(env.session, env.network);
  if (vantage === null) {
    return connectError(requested.host, port, 'Network is unreachable');
  }
  const essid = vantage.essid;
  const sourceIp = vantage.address;

  // `localhost` from a hop names the hop, whose live `/var/run` only the server can
  // read: loopback goes on as typed, with the port, for the server to place and check.
  // A box the network generates is placed by the LAN door; a player's workstation has
  // no address the network gives it, only its owner's lease, which is the same-LAN
  // door's to read.
  if (LOOPBACK_NAMES.includes(requested.host)) {
    return vantage.address === null
      ? executeSameLanLogin(env, requested, port, null, essid, LOOPBACK_IPV4)
      : executeNetworkLogin(env, requested, port, essid, env.session.machineId, {
          targetIp: LOOPBACK_IPV4,
          port,
        });
  }

  // Who else is on this LAN, read at most once and only when something needs it: a
  // name on this network needs it to resolve, and a private address needs it to tell a
  // real player's box from a generated one. One round trip answers both; an address or
  // an institution's domain costs none. It is asked from the box the shell stands on, so
  // a hop lists the hop's neighbours.
  let occupantsRead: ReturnType<typeof env.scan.resolveOccupants> | undefined;
  const occupantsHere = () =>
    (occupantsRead ??= env.scan.resolveOccupants(essid, env.session.machineId));

  // A name becomes an address before anything routes on it, so every path below sees
  // the target it already knows how to reach — an institution's domain included, which
  // is why this comes before the public check. A name nothing answers to is left
  // exactly as typed and falls through to `No route to host`, the same as an address
  // nothing answers to.
  const target = {
    ...requested,
    host: await addressForTarget({
      essid,
      target: requested.host,
      resolveOccupants: occupantsHere,
    }),
  };

  // A public IP isn't on the player's own LAN — route it cross-player (server-side lookup
  // resolution + cross-player auth) instead of the deterministic own-LAN path.
  if (isPublicIp(target.host)) {
    return executePublicLogin(env, target, port, sourceIp);
  }

  // A box on a deep layer the shell reaches — the one a deep box stands on, the one a
  // gateway fronts, or one above — is reached there directly, no forward needed. Its
  // ports are the ones `nmap` shows from this shell, so the two never disagree about
  // what answers.
  for (const segment of vantage.reaches) {
    if (segment.fronting === null) continue;
    const layer = resolveDeepScanHosts(essid, segment.fronting, env.fs.root());
    const onLayer = layer.hosts.find((entry) => entry.host.ip === target.host);
    if (onLayer === undefined) continue;
    // Whether the box can still boot is on its journal, which only the server reads: a
    // halted box is no route, and that is known before any password is asked for.
    const down = await env.scan.resolveDownHosts(essid, env.session.machineId);
    if (down.includes(target.host)) {
      return connectError(target.host, port, 'No route to host');
    }
    if (!onLayer.ports.some((open) => open.port === port && open.service === 'ssh')) {
      return connectError(target.host, port, 'Connection refused');
    }
    return executeNetworkLogin(env, target, port, essid, onLayer.machineId);
  }

  // A private IP that belongs to a FELLOW OCCUPANT of this ESSID is reached directly
  // over the shared LAN. Checked BEFORE the generated-LAN path so a real occupant wins
  // an octet collision with a generated NPC — the same precedence the nmap merge uses.
  const occupants = await occupantsHere();
  if (occupants.some((occupant) => occupant.localIp === target.host)) {
    // Their box is rebuilt from their journal, on the server: a halted one is no route,
    // asked before the password. A failed round trip leaves it up.
    const box = await env.scan.resolveOccupant(essid, target.host, env.session.machineId);
    if (box?.found === false) {
      return connectError(target.host, port, 'No route to host');
    }
    return executeSameLanLogin(env, target, port, sourceIp, essid);
  }

  // Reachability is resolved from the deterministic generated world — no prompt
  // for a host that is down or not listening on the asked port.
  const host = generateHomeLan(essid).hosts.find((candidate) => candidate.ip === target.host);
  if (host === undefined) {
    return connectError(target.host, port, 'No route to host');
  }
  // The shared resolver maps the host to its machine id + seeded FS — the edge
  // router (`.1`), an inner gateway (a deeper-layer router), or a coordinate-seeded
  // sibling. Reachability reads the FS; the hop is stamped with the same id the
  // server (resolving the same ip → host) lands the session on, so they never
  // disagree about which box you are on.
  const { machineId, baseFs: hostFs } = resolveLanHostIdentity(host, essid);
  // A host not running ssh has a null port, which is `!== port` too — so the one
  // check covers both "no ssh service" and "listening on a different port".
  const runningPort = sshPortOf(hostFs);

  // An inner gateway on a port OTHER than its own sshd is a NAT forward into the deep
  // layer behind it. The forward lives on the gateway's server-side journal (not the
  // client's static FS), so this can't be checked locally — reachability + auth resolve
  // server-side, landing the session on the deep host. The gateway's own port falls
  // through to the own-LAN path below (5b.1a: `ssh root@<inner>` lands on the gateway).
  if (isInnerGateway(host) && port !== runningPort) {
    return executeForwardLogin(env, target, port, sourceIp, essid);
  }

  // Whether the box can still boot is on its journal, which only the server reads. A
  // halted machine answers nothing, so it is no route — and asked before the password,
  // since prompting would say the box is up.
  if (await accessPointBoxIsDown(env, essid, host)) {
    return connectError(target.host, port, 'No route to host');
  }

  if (runningPort !== port) {
    return connectError(target.host, port, 'Connection refused');
  }
  return executeNetworkLogin(env, target, port, essid, machineId);
};

export const ssh: Command = {
  name: 'ssh',
  description: 'Log into a remote machine over SSH',
  category: 'network',
  tier: 'guest',
  availability: { kind: 'localhost-only' },
  // No terminal, no password prompt — so a backdoor is a room you can search but
  // not a door you can pivot onward through. That is what a real login buys.
  withoutTty: 'ssh: must be run from a terminal',
  withoutScript: 'ssh: cannot be run from a script',
  flags: { '-p': 'string', '-i': 'string' },
  manual: {
    synopsis: 'ssh [-p port] [-i key] user@host',
    description:
      'Open a login session on a remote host on your network. Connects to the host, ' +
      'prompts for the account password, and on success drops you into that machine ' +
      'with the account’s privileges and home directory. Use "-p" to connect to an ssh ' +
      'service on a non-standard port (default 22). Use "exit" to step back to the box you came ' +
      'from: your own machine after one login, the previous hop on a chain of them. A command run inside a remote shell travels from that box, not from yours: it ' +
      'reaches the network that box is on, and the machines it reaches log the box’s ' +
      'address. From a box on another network, your own home network is reached only ' +
      'by its public address, like anyone else’s. "localhost" is the box your shell is on: ' +
      'your own machine at home, the remote box inside a remote shell. If the box you are ' +
      'on holds a private key (~/.ssh/id_ed25519, made by ssh-keygen, or the file "-i" ' +
      'names) and the account lists its public half in its ~/.ssh/authorized_keys, you ' +
      'are let in on the key with no password asked; otherwise you are asked for one.',
    arguments: [
      {
        name: 'user@host',
        description: 'The account and host IP to log in as, e.g. root@192.168.1.5',
        required: true,
      },
      {
        name: '-i key',
        description: 'A private key file to offer instead of ~/.ssh/id_ed25519.',
      },
    ],
    examples: [
      { command: 'ssh root@192.168.1.5', description: 'Log into 192.168.1.5 as root' },
      { command: 'ssh -p 2222 admin@192.168.1.9', description: 'Connect to ssh on port 2222' },
      { command: 'ssh guest@localhost', description: 'Log into the box you are on as guest' },
      {
        command: 'ssh -i /tmp/id_ed25519 root@192.168.1.5',
        description: 'Log in with a key file you found',
      },
    ],
  },
  execute,
};
