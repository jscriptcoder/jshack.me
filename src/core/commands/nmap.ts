/**
 * nmap — host discovery on the connected LAN (generator epic, Story 2).
 *
 * Online on a home network, `nmap <target>` scans the player's LAN. The target
 * matches the legacy interface (`feedback_v2_match_legacy_command_interface`):
 * either a single IP (`x.y.z.w`) or a host range (`x.y.z.A-B`). A range streams
 * the discovery table for the hosts whose last octet falls inside it; a single
 * IP reports whether that one host is up. Offline it errors and lists nothing.
 * The tool itself is NOT preinstalled: the registry's binary gate reports
 * `command not found` with an `apt install nmap` hint until `/usr/bin/nmap` exists.
 *
 * The LAN it scans is the one the shell stands on (`vantageOf`): the player's own
 * WiFi on their own box, or the network of the box a remote shell is on, whatever the
 * player's own card is doing. A target on any other subnet is out of range, and every
 * request to the server names the box the shell is on, so the server answers for that
 * network and traces the scan to it.
 *
 * The streamed-row pacing reuses the abort-aware `env.sleep` seam (airodump-ng
 * family) so the scan feels live and cancels on Ctrl-C.
 */

import type {
  Command,
  CommandEnv,
  CommandResult,
  PublicScanResolution,
  TerminalLine,
} from './types.js';
import { generateHomeLan, type LanHost } from '../generation/generateHomeLan.js';
import { isPublicIp } from '../generation/ip.js';
import { parseScanTarget, hostsInScanTarget } from '../network/scanTarget.js';
import { mergeLanOccupants, withSelfHost } from '../network/mergeLanOccupants.js';
import { readOpenPorts, UNKNOWN_SERVICE, type OpenPort } from '../services/pidfile.js';
import { gameDayAt } from '../cve/worldClock.js';
import { SERVICE_CATALOG, serviceByName } from '../services/serviceCatalog.js';
import { resolveDeepScanHosts } from '../scan/deepScanHosts.js';
import { resolveAccessPointBox } from '../scan/accessPointBox.js';
import type { ChainLink } from '../generation/lanTopology.js';
import { vantageOf } from '../network/vantage.js';
import { addressForTarget } from '../network/resolveName.js';

const error = (message: string): CommandResult => ({
  kind: 'sync',
  lines: [{ kind: 'error', content: message }],
  exitCode: 1,
});

const text = (content: string): TerminalLine => ({ kind: 'text', content });

/** Shown whenever there is no connected LAN to scan — offline, or online with
 *  no associated wlan0 (no ESSID ⇒ no subnet to derive). */
const UNREACHABLE = 'nmap: network is unreachable — connect to a network first';

/** Version scan. Real nmap spells it exactly this way, and the multi-letter short flag
 *  is why this command leaves flag STACKING off: `-sV` must never expand to `-s -V`. */
const VERSION_FLAG = '-sV';

const USAGE = 'nmap: usage: nmap [-sV] <target> (e.g. 192.168.1.5 or 192.168.1.1-254)';

/** A target on a subnet other than the LAN the shell stands on. */
const outOfRange = (target: string, subnet: string): string =>
  `nmap: ${target}: out of range — you can only scan the network you are on (${subnet}.0/24)`;

const padRight = (value: string, length: number): string =>
  value.length >= length ? value : value + ' '.repeat(length - value.length);

const IP_WIDTH = 17;
const HOSTNAME_WIDTH = 18;

const HEADER = [padRight('IP', IP_WIDTH), padRight('HOSTNAME', HOSTNAME_WIDTH), 'KIND'].join('');

const formatRow = (host: LanHost): string =>
  [padRight(host.ip, IP_WIDTH), padRight(host.hostname, HOSTNAME_WIDTH), host.kind].join('');

/** Per-row pause so the host list populates live rather than all at once. */
const SCAN_DELAY_MS = 200;

/** Real nmap's width for `1234/tcp ` — a table holding a five-digit port grows past it,
 *  as real nmap's does, rather than running `31337/tcp` into STATE. */
const PORT_COL = 9;
const STATE_COL = 6;
const SERVICE_COL = 9;
/** Wide enough for the longest version a port table can hold. Firmware never appears
 *  here — a router's image answers to no port — so the ceiling is a service's own name
 *  and tuple (`net-snmp 5.9.4`), not `MikroTik RouterOS 7.14.2`. Fixed rather than sized
 *  to the widest row present, so two scans of different boxes line up with each other. */
const VERSION_COL = 16;
/** `CVE-2026-0149031` plus a gutter. Every id is exactly this wide by construction. */
const CVE_COL = 18;

/** The scan table's header. Whichever column is last goes unpadded — a header trailing
 *  into whitespace is a column a player would have to select to discover was empty. */
const portHeader = (withVersion: boolean, portWidth: number): string =>
  [
    padRight('PORT', portWidth),
    padRight('STATE', STATE_COL),
    padRight('SERVICE', SERVICE_COL),
    ...(withVersion
      ? [padRight('VERSION', VERSION_COL), padRight('CVE', CVE_COL), 'SEVERITY']
      : []),
  ]
    .join('')
    .trimEnd();

/** The transport a scanned port is on, read off the catalog by the SERVICE the port
 *  advertises. Looked up here rather than carried on `OpenPort`, because that type is
 *  the cross-player scan's wire payload — a field added to it would have to be sent by
 *  every server path and trusted from each one, to re-state a fact the catalog already
 *  holds. A port the catalog has no row for is `tcp`: an abandoned `nc` listener is the
 *  only thing that reaches here unnamed, and `nc -l` is TCP. */
const protocolOf = (service: string): string => serviceByName(service)?.protocol ?? 'tcp';

const portCell = (entry: OpenPort): string => `${entry.port}/${protocolOf(entry.service)}`;

/** What usually listens on a port, by real nmap's services table: every catalog
 *  service's own port, plus the well-known ports a moved service or a planted listener
 *  is likely to land on. Small on purpose. It is flavour, and a port it leaves out
 *  reads `unknown`, which is what real nmap says of an unlisted port too. */
const USUAL_SERVICE_BY_PORT: ReadonlyMap<number, string> = new Map([
  ...Object.values(SERVICE_CATALOG).map((spec): [number, string] => [
    spec.defaultPort,
    spec.service,
  ]),
  [23, 'telnet'],
  [25, 'smtp'],
  [110, 'pop3'],
  [143, 'imap'],
  [443, 'https'],
  [445, 'microsoft-ds'],
  [1337, 'waste'],
  [2121, 'ccproxy-ftp'],
  [2222, 'EtherNetIP-1'],
  [3389, 'ms-wbt-server'],
  [4444, 'krb524'],
  [5432, 'postgresql'],
  [5900, 'vnc'],
  [6667, 'irc'],
  [8000, 'http-alt'],
  [8022, 'oa-system'],
  [8080, 'http-proxy'],
  [8443, 'https-alt'],
  [12345, 'netbus'],
  [31337, 'Elite'],
]);

/** The SERVICE cell. Without -sV, real nmap only looks the port up and never asks what
 *  answers there, so a plain scan's name is a guess a player cannot take as evidence:
 *  a moved sshd wears its new port's name, and so does a backdoor on a famous port.
 *  -sV probes, and names what is really there. */
const serviceCell = (entry: OpenPort, withVersion: boolean): string =>
  withVersion ? entry.service : (USUAL_SERVICE_BY_PORT.get(entry.port) ?? UNKNOWN_SERVICE);

/** The PORT column's width for one table: real nmap's, or the widest cell plus a gutter. */
const portWidthFor = (ports: readonly OpenPort[]): number =>
  Math.max(PORT_COL, ...ports.map((entry) => portCell(entry).length + 1));

/** One scan row. A row stops at its last ANSWERED cell rather than trailing the spaces
 *  the empty ones would leave: a planted listener the box cannot name ends after its
 *  service, and a package still inside its safe window ends after its version. The blank
 *  is the finding in both cases — an open port belonging to no software the box admits
 *  to installing, or software with no hole published against it yet. */
const formatPortLine = (entry: OpenPort, withVersion: boolean, portWidth: number): string =>
  [
    padRight(portCell(entry), portWidth),
    padRight('open', STATE_COL),
    padRight(serviceCell(entry, withVersion), SERVICE_COL),
    ...(withVersion
      ? [
          padRight(entry.version ?? '', VERSION_COL),
          padRight(entry.cve ?? '', CVE_COL),
          entry.severity ?? '',
        ]
      : []),
  ]
    .join('')
    .trimEnd();

/** The PORT/STATE/SERVICE table for a host's open ports, preceded by a blank line —
 *  or nothing at all when the host runs no services. Shared by every host report
 *  (the own-LAN single scan and the cross-player public-IP scan) so the two render
 *  identically and can never drift. Ascending by port, as nmap prints them: a resolver
 *  answers in whatever order its records came, and a forward listed above the door it
 *  sits beside reads as the box's main service. */
function* portTableLines(
  ports: readonly OpenPort[],
  withVersion: boolean,
): Iterable<TerminalLine> {
  if (ports.length === 0) return;
  const portWidth = portWidthFor(ports);
  yield text('');
  yield text(portHeader(withVersion, portWidth));
  const ascending = [...ports].sort((first, second) => first.port - second.port);
  for (const port of ascending) yield text(formatPortLine(port, withVersion, portWidth));
}

async function* scanRange(
  env: CommandEnv,
  rawTarget: string,
  hosts: readonly LanHost[],
): AsyncIterable<TerminalLine> {
  yield text(`Starting Nmap scan — ${rawTarget}`);
  yield text('');
  yield text(HEADER);
  for (const host of hosts) {
    await env.sleep(SCAN_DELAY_MS);
    yield text(formatRow(host));
  }
  yield text('');
  yield text(`Nmap done — ${hosts.length} hosts up`);
}

async function* scanSingle(
  env: CommandEnv,
  rawTarget: string,
  host: LanHost | undefined,
  resolveHostPorts: (host: LanHost) => readonly OpenPort[],
  withVersion: boolean,
): AsyncIterable<TerminalLine> {
  yield text(`Starting Nmap scan — ${rawTarget}`);
  yield text('');
  await env.sleep(SCAN_DELAY_MS);
  if (host === undefined) {
    yield text('Host seems down.');
    yield text('');
    yield text('Nmap done — 0 hosts up');
    return;
  }
  yield text(`Nmap scan report for ${host.hostname} (${host.ip})`);
  yield text('Host is up.');
  yield* portTableLines(resolveHostPorts(host), withVersion);
  yield text('');
  yield text('Nmap done — 1 host up');
}

/**
 * A single host whose open ports only the SERVER can know, rendered.
 *
 * Three addresses arrive here and they are the same scan: a public IP, which names
 * somebody else's access point and whatever their forwards expose; an inner gateway,
 * whose forward into the layer behind it lives on its own journal rather than in the
 * client's static world; and a fellow OCCUPANT, whose box is rebuilt from their
 * identity and their journal and would otherwise be described by this viewer's seed.
 * What differs is only how the box is NAMED and who resolves it, so they share one
 * generator — a tool that reported the same box differently depending on which resolver
 * found it would be answering by three rules.
 *
 * The round-trip itself is the latency, so there is no per-row `env.sleep` pacing.
 *
 * A `null` resolution means the request never completed, which only the occupant path
 * can produce and which is deliberately NOT host-down: the occupant list has already
 * placed that box on the LAN, so calling it down would blame a live neighbour for our
 * own outage. It stays listed with no port table instead.
 */
async function* scanResolvedHost(
  address: string,
  reportName: string,
  resolve: () => Promise<PublicScanResolution | null>,
  withVersion: boolean,
): AsyncIterable<TerminalLine> {
  yield text(`Starting Nmap scan — ${address}`);
  yield text('');
  const resolution = await resolve();
  if (resolution !== null && !resolution.found) {
    yield text('Host seems down.');
    yield text('');
    yield text('Nmap done — 0 hosts up');
    return;
  }
  yield text(`Nmap scan report for ${reportName}`);
  yield text('Host is up.');
  yield* portTableLines(resolution?.ports ?? [], withVersion);
  yield text('');
  yield text('Nmap done — 1 host up');
}

/** A public IP names an access point rather than a machine, and the caller has no LAN
 *  of their own to look it up on — so the address is all there is to report it by. */
const scanPublic = (
  env: CommandEnv,
  target: string,
  withVersion: boolean,
): AsyncIterable<TerminalLine> =>
  scanResolvedHost(
    target,
    target,
    () => env.scan.resolvePublic(target, env.session.machineId),
    withVersion,
  );

/** A host on the player's own LAN, reported the way every LAN host is — its name beside
 *  its address, unlike a public IP, which names an access point and has no name to give.
 *  Which server path resolves its ports is the caller's to say; how it is NAMED is not,
 *  because two LAN hosts reported differently would be the same tool answering by two
 *  rules. */
const scanLanHost = (
  host: LanHost,
  resolve: () => Promise<PublicScanResolution | null>,
  withVersion: boolean,
): AsyncIterable<TerminalLine> =>
  scanResolvedHost(host.ip, `${host.hostname} (${host.ip})`, resolve, withVersion);

/**
 * Which server path owns this host's ports, or null when the client may read the box
 * itself. The precedence is the whole routing rule in one place, in the order it has to
 * be asked:
 *
 * - the player's OWN box is read from the live filesystem its shell is standing on,
 *   which shows a daemon started this second — and costs no round trip;
 * - a fellow OCCUPANT is rebuilt from THEIR identity and THEIR journal, and outranks the
 *   generator: `buildRemoteHostFs` keys on the host IP alone, so a local read would
 *   report the NPC this viewer's seed rolled at that octet as the neighbour's own;
 * - EVERY OTHER host is a box the ACCESS POINT owns — an NPC sibling, the edge `.1`
 *   gateway every occupant of the ESSID shares, or an inner gateway — whose journal
 *   `resolveAccessPointBox` reads.
 *
 * Only the player's own box is left for the client to read, which is what makes "the
 * own-box path never leaves the machine" true by construction rather than by a rule. On
 * a hop there is no such box (`selfIp` is null): the hop itself is a box on its network
 * like any other, read the way the server reads it.
 */
const lanHostResolver = (
  env: CommandEnv,
  essid: string,
  host: LanHost,
  selfIp: string | null,
  occupantIps: ReadonlySet<string>,
): (() => Promise<PublicScanResolution | null>) | null => {
  if (host.ip === selfIp) return null;
  if (occupantIps.has(host.ip)) {
    return () => env.scan.resolveOccupant(essid, host.ip, env.session.machineId);
  }
  return () => resolveAccessPointBox(env, essid, host);
};

/** Scan a deep layer the shell reaches: the layer it stands on, the one it fronts when it
 *  stands on a gateway, or one above it. Returns null when the target is not on the
 *  layer `fronting` fronts. The hosts and their ports resolve CLIENT-side through the
 *  SHARED `resolveDeepScanHosts` — the same resolution the server trace uses, so the
 *  scan display and its kern.log trace can never drift. A switch fronting the layer
 *  drops what its live `acl.conf` denies, read off the shell's own tree: a switch
 *  forwards nothing, so the only box that can scan a switch's layer is the switch. A
 *  router filters nothing and its tree is never read. Whether a box on the layer can
 *  still boot is on its journal, so the server names the ones that cannot, and a halted
 *  box is down to a range and to a single scan alike. */
const resolveLayerScan = (
  env: CommandEnv,
  essid: string,
  rawTarget: string,
  fronting: ChainLink,
  withVersion: boolean,
  gameDay: number,
): CommandResult | null => {
  const resolution = resolveDeepScanHosts(essid, fronting, env.fs.root(), gameDay);
  const parsed = parseScanTarget(rawTarget, resolution.subnet);
  if (!parsed.ok) {
    return null;
  }
  // Leave a trace the way every scan does: the server works out from the box named
  // which layer this is and the address it is swept from. Fire-and-forget so the
  // round-trip never delays the client-resolved scan, and a failure — or an unwired
  // seam — never breaks it.
  try {
    void env.scan
      .record({ essid, target: rawTarget, callerMachineId: env.session.machineId })
      .catch(() => undefined);
  } catch {
    // best-effort: logging must not surface to the scan.
  }
  // Ports come straight off the shared resolution (keyed by IP), so the rendered ports
  // match the kern.log trace the server writes from the same resolver. The `?? []` is
  // unreachable — `scanSingle` only asks for a host it was handed, and every such host
  // is in the map — it just satisfies the total resolver type (a host-down scan renders
  // without ever reading ports).
  const deepLan = { subnet: resolution.subnet, hosts: resolution.hosts.map((entry) => entry.host) };
  const covered = hostsInScanTarget(deepLan, parsed.target);
  const portsByIp = new Map(resolution.hosts.map((entry) => [entry.host.ip, entry.ports]));
  const resolveHostPorts = (host: LanHost): readonly OpenPort[] => portsByIp.get(host.ip) ?? [];
  const target = parsed.target;
  async function* lines(): AsyncIterable<TerminalLine> {
    const down = new Set(await env.scan.resolveDownHosts(essid, env.session.machineId));
    const hosts = covered.filter((host) => !down.has(host.ip));
    yield* target.kind === 'range'
      ? scanRange(env, rawTarget, hosts)
      : scanSingle(env, rawTarget, hosts[0], resolveHostPorts, withVersion);
  }
  return { kind: 'async', lines: lines(), exitCode: async () => 0 };
};

const execute: Command['execute'] = async (env, args, flags) => {
  // Declared in the spec below, so the shell has already bound it and rejected anything
  // it does not know. The version itself is resolved either way — the manifest it comes
  // from is readable to anyone who can scan at all, so withholding it here would hide
  // nothing a second scan would not hand over, and would cost the server a second mode.
  const withVersion = flags.get(VERSION_FLAG) === true;
  // The day this scan stands on, read ONCE from the environment's clock and passed down
  // as a plain number. The server recomputes the same day from its own clock for anything
  // it resolves, so a client standing on a forged day can only mislead itself.
  const gameDay = gameDayAt(env.now());
  const rawTarget = args[0];
  if (rawTarget === undefined) {
    return error(USAGE);
  }
  // Where the shell stands: the hop on top of the stack, or the player's own WiFi on
  // their own box. At home, no address means no LAN to scan: the player's own address
  // is a server-issued lease, so an associated-but-unaddressed interface is not on the
  // network. On a hop, the player's own card does not matter at all.
  const vantage = vantageOf(env.session, env.network);
  if (vantage === null) {
    return error(UNREACHABLE);
  }

  const essid = vantage.essid;
  // Asked from the box the shell stands on, so a hop lists the hop's neighbours.
  const occupantsHere = (scanned: string) =>
    env.scan.resolveOccupants(scanned, env.session.machineId);

  // A name becomes the address before anything routes on it, so every path below
  // sees the target it already knows how to reach — an institution's domain included,
  // which is why this comes before the public check. A name nothing answers to is left
  // exactly as typed, and falls through to the same unknown-target path an unknown
  // address takes.
  const target = await addressForTarget({
    essid,
    target: rawTarget,
    resolveOccupants: occupantsHere,
  });

  // A public IP is another player's network — resolve it server-side against the
  // public-IP lookup instead of scanning our own LAN. Only a single public IP
  // routes here; a range or a private/own-subnet address falls through to the LAN
  // path below (which scans it or reports it out of range).
  if (isPublicIp(target)) {
    return {
      kind: 'async',
      lines: scanPublic(env, target, withVersion),
      exitCode: async () => 0,
    };
  }

  // A deep layer the shell reaches — the one a deep box stands on, the one a gateway
  // fronts, or one above — is scanned there. Anything else falls through to the LAN,
  // which every box reaches, directly or out through its gateways.
  for (const segment of vantage.reaches) {
    if (segment.fronting === null) continue;
    const layerScan = resolveLayerScan(
      env,
      essid,
      target,
      segment.fronting,
      withVersion,
      gameDay,
    );
    if (layerScan !== null) return layerScan;
  }

  // The generator supplies the AP's shared NPC filler only. At home, the player's own
  // host is placed at the address `wlan0` actually holds — the LEASE the join issued —
  // which is the one part of this LAN that belongs to the viewer rather than to the
  // network. It is named the way every OTHER occupant of this LAN already sees it: the
  // workstation name the registry holds. A per-ESSID derivation would give one machine
  // two names — a cover only its owner is behind, which nobody else is fooled by. On a
  // hop the player's own box is not added: the hop's network is the one being swept,
  // and `ssh` reaches no such host from there either.
  const selfIp = vantage.kind === 'home' ? vantage.address : null;
  const generated = generateHomeLan(essid);
  const baseLan =
    selfIp === null ? generated : withSelfHost(generated, selfIp, env.workstationName);
  const parsed = parseScanTarget(target, baseLan.subnet);
  if (!parsed.ok) {
    // Out of range names the network the shell stands on, a deep layer included.
    const standsOn = vantage.reaches[0]?.subnet ?? baseLan.subnet;
    return error(parsed.reason === 'usage' ? USAGE : outOfRange(target, standsOn));
  }

  // Merge the ESSID's other live occupants over the generated NPC siblings, so a real
  // player on this LAN shows up as a host. The server already excludes the caller and
  // answers only for the network the shell stands on; the seam degrades to [] (server
  // down / refused), leaving the generated view untouched. On an octet collision the
  // occupant wins.
  const occupants = await occupantsHere(essid);
  const lan = mergeLanOccupants(baseLan, occupants);
  const occupantIps = new Set(occupants.map((occupant) => occupant.localIp));
  const covered = hostsInScanTarget(lan, parsed.target);
  // A range drops the boxes that can no longer boot, a fellow player's among them — on
  // their journals, so the server's to say, once for the whole LAN. A single address is
  // asked about on its own below.
  const down =
    parsed.target.kind === 'range'
      ? new Set(await env.scan.resolveDownHosts(essid, env.session.machineId))
      : new Set<string>();
  const hosts = covered.filter((host) => !down.has(host.ip));

  // Leave a trace: record the scan server-side (the server resolves the touched
  // hosts and writes each one's /var/log/kern.log itself). Fire-and-forget so the
  // real round-trip runs alongside the streamed display rather than delaying it,
  // and so a logging failure — or an unwired seam — never breaks the scan.
  try {
    void env.scan
      .record({ essid, target, callerMachineId: env.session.machineId })
      .catch(() => undefined);
  } catch {
    // best-effort: logging must not surface to the scan.
  }

  // Only a SINGLE address has its ports resolved server-side. A range lists the hosts
  // and builds no port table for any of them — which is also why this is the ONLY place
  // a host's ports are decided, and why the port resolver below carries no second rule
  // for a box that answers here. `lanHostResolver` holds the precedence and the reason for each step.
  const single = parsed.target.kind === 'single' ? hosts[0] : undefined;
  const resolveSingle =
    single === undefined
      ? null
      : lanHostResolver(env, essid, single, selfIp, occupantIps);
  if (single !== undefined && resolveSingle !== null) {
    return {
      kind: 'async',
      lines: scanLanHost(single, resolveSingle, withVersion),
      exitCode: async () => 0,
    };
  }

  // The player's OWN box is the only host left for the client to read, because
  // `lanHostResolver` above hands every other one to the server. It is read off the LIVE
  // filesystem the shell is standing on, so a daemon started this second shows up —
  // something a round trip through the journal cannot promise.
  const resolveHostPorts = (): readonly OpenPort[] => readOpenPorts(env.fs.root(), { gameDay });

  const lines =
    parsed.target.kind === 'range'
      ? scanRange(env, target, hosts)
      : scanSingle(env, target, hosts[0], resolveHostPorts, withVersion);
  return { kind: 'async', lines, exitCode: async () => 0 };
};

export const nmap: Command = {
  name: 'nmap',
  description: 'Discover hosts on a network',
  category: 'network',
  tier: 'guest',
  availability: { kind: 'installed-package', packageName: 'nmap' },
  flags: { [VERSION_FLAG]: 'boolean' },
  manual: {
    synopsis: 'nmap [-sV] <target>',
    description:
      'Network exploration tool. Discovers hosts on the network you are on, listing the ones that are up with their IP, hostname, and kind. Scan a single host (e.g. "192.168.1.5") or a range of hosts (e.g. "192.168.1.1-254"). A single-host scan lists the host\u2019s open ports, each named by what usually runs on that port, which is a guess rather than what is really there. With -sV, it names the software and version really behind each open port, read from the target\u2019s package manifest, and reports any known vulnerability published against that version — its CVE number and how severe it is. A blank CVE column means no vulnerability is known against what that port is running today. Only the network you are on is reachable — from a shell on another box, the network that box is on. Requires a network connection; install with "apt install nmap".',
    arguments: [
      {
        name: '-sV',
        description:
          'Version scan: add VERSION, CVE and SEVERITY columns — the software behind each open port, and any known vulnerability published against it',
      },
      {
        name: 'target',
        description: 'An IP address or range to scan, e.g. 192.168.1.5 or 192.168.1.1-254',
        required: true,
      },
    ],
    examples: [
      { command: 'nmap 192.168.1.5', description: 'Scan a single host' },
      { command: 'nmap 192.168.1.1-254', description: 'Discover hosts in an IP range' },
      {
        command: 'nmap -sV 192.168.1.5',
        description: 'Scan a host, naming its software versions and any known vulnerabilities',
      },
    ],
  },
  execute,
};
