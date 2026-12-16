import { describe, expect, it, vi } from 'vitest';
import { nmap } from './nmap.js';
import { commandRegistry } from './registry.js';
import type { CommandEnv, CommandResult, ScanApi } from './types.js';
import {
  mockCommandEnv,
  mockFsViewFromTree,
  mockIdentity,
  mockNetworkView,
  mockNetworkViewFromConnectivity,
  mockScanApi,
  mockSession,
} from '../../test/factories/commandEnv.js';
import { buildDirectory, buildFile } from '../../test/factories/filesystem.js';
import { assignHomeNetwork } from '../network/homeNetwork.js';
import { withSelfHost } from '../network/mergeLanOccupants.js';
import { generateHomeLan, type LanHost } from '../generation/generateHomeLan.js';
import { buildRemoteHostFs } from '../generation/remoteHostFs.js';
import { publisherIp } from '../generation/publisher.js';
import { readOpenPorts } from '../services/pidfile.js';
import { buildEntry, formatDpkgStatus } from '../packages/dpkgStatus.js';
import { bindFlags } from '../shell/bindFlags.js';
import { seedApGatewayHostname } from '../generation/gatewayHostname.js';
import { baseFsForLanHost, machineIdForLanHost } from '../generation/lanHostIdentity.js';
import { generateDeepLayer, seedNetworkDepth } from '../generation/generateDeepLayer.js';
import { chainLinks, type ChainLink } from '../generation/lanTopology.js';
import { hostMachineId } from '../generation/remoteHostId.js';
import { wifiPoolOf } from '../generation/generateWifi.js';
import { RIDGEMONT } from '../generation/world.js';
import { computeDeepGatewayId } from '../identity/router.js';
import type { Directory } from '../filesystem/types.js';
import { buildColdStartConnectivity, type ConnectivityState } from '../network/interfaces.js';
import { asEpochMs, asMachineId, asPlayerKeyHex } from '../types.js';
import { WORLD_EPOCH } from '../cve/worldClock.js';
import { exploitOutcome } from '../cve/exploitEffect.js';

/**
 * `nmap <target>` host-discovery (generator epic, Story 2). Online on a home LAN
 * the player scans either a single IP (`x.y.z.w`) or a legacy range (`x.y.z.A-B`):
 * a range streams the discovery table for the hosts whose last octet falls inside
 * it; a single IP reports whether that one host is up. Offline — or before
 * `apt install nmap` — it errors and lists nothing. A target on a different
 * subnet than the player's own LAN is out of range (foreign subnets deferred).
 */

const PUBKEY = 'a'.repeat(64);

/** The name this player gave their own box — what the registry hands every other
 *  occupant of the LAN, and so what their own row is listed under too. */
const OWN_NAME = 'alicebox';

/** A connectivity state with wlan0 associated + addressed (online on `essid`),
 *  re-deriving the same LAN IP the player would actually have been issued. */
const onlineConnectivity = (essid: string): ConnectivityState => {
  const cold = buildColdStartConnectivity(PUBKEY);
  const wlan0 = cold.interfaces.get('wlan0');
  if (wlan0 === undefined || wlan0.kind !== 'wireless') throw new Error('no wlan0 in cold start');
  const { localIp } = assignHomeNetwork(PUBKEY, essid);
  const connected = { ...wlan0, association: { essid, bssid: 'AA:BB:CC:DD:EE:FF' }, ipv4: localIp };
  return { interfaces: new Map(cold.interfaces).set('wlan0', connected) };
};

/** What the server answers about a box the access point owns on an UNTOUCHED world: the
 *  seeded read, which is what that machine's journal replayed over its seeded base comes
 *  to while the journal is still empty. Stubbing it this way keeps a test whose claim is
 *  about GENERATION — which ports the world rolls onto which host — making exactly that
 *  claim, while the transport it travels is the real one. A test about what a WRITE does
 *  to a box stubs its own.
 *
 *  The base tree comes from the SHARED resolver, so an NPC sibling and the `.1` gateway
 *  are each seeded the way the server seeds them rather than the way this file guesses. */
const seededHostScan = (essid: string, target: string) => {
  const host = generateHomeLan(essid).hosts.find((candidate) => candidate.ip === target);
  return host === undefined
    ? { found: false, ports: [] }
    : { found: true, ports: readOpenPorts(baseFsForLanHost(host, essid)) };
};

const onlineEnv = (essid = 'BEAN-THERE-WIFI') =>
  mockCommandEnv({
    identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
    network: mockNetworkViewFromConnectivity(onlineConnectivity(essid)),
    workstationName: OWN_NAME,
    scan: mockScanApi({ resolveSameLan: async (scanned, target) => seededHostScan(scanned, target) }),
  });

const drain = async (result: CommandResult): Promise<{ text: string; exitCode: number }> => {
  if (result.kind !== 'async') throw new Error('expected async result');
  const lines: string[] = [];
  for await (const line of result.lines) lines.push(line.content);
  return { text: lines.join('\n'), exitCode: await result.exitCode() };
};

describe('nmap at a name instead of an address', () => {
  it('leaves a name nothing answers to exactly as typed, for nmap own answer', async () => {
    // Unresolved, the name is still just a word — which is what nmap already tells a
    // player who types one. No new error was invented to cover the case.
    const result = await nmap.execute(onlineEnv(), ['nosuchbox'], new Map());
    if (result.kind !== 'sync') throw new Error('expected sync result');

    expect(result.exitCode).toBe(1);
    expect(result.lines.map((line) => line.content)).toEqual([
      'nmap: usage: nmap [-sV] <target> (e.g. 192.168.1.5 or 192.168.1.1-254)',
    ]);
  });

  it('scans a host typed as a NAME exactly as it scans it by address', async () => {
    // A sweep prints names beside addresses; the follow-up single scan should take
    // either of them, and answer the same way.
    const target = generateHomeLan('BEAN-THERE-WIFI').hosts.find(
      (host) => host.kind === 'machine',
    );
    if (target === undefined) throw new Error('expected a generated host on the LAN');

    const byAddress = await drain(await nmap.execute(onlineEnv(), [target.ip], new Map()));
    const byName = await drain(await nmap.execute(onlineEnv(), [target.hostname], new Map()));

    expect(byAddress.text).toContain(target.ip);
    expect(byName.text).toEqual(byAddress.text);
  });
});

describe('nmap', () => {
  it('reports command-not-found with an apt hint before install (registry gate)', async () => {
    // The default mock FS has no /usr/bin/nmap, so the binary gate fires first.
    const gated = commandRegistry.get('nmap');
    if (gated === undefined) throw new Error('nmap not registered');

    const result = await gated.execute(mockCommandEnv(), ['192.168.0.0/24'], new Map());
    if (result.kind !== 'sync') throw new Error('expected sync result');

    expect(result.exitCode).toBe(127);
    expect(result.lines[0]?.content).toContain('apt install nmap');
  });

  it('refuses to scan while offline even if wlan0 looks associated (isOnline is the gate)', async () => {
    // Force offline while presenting a fully associated + addressed wlan0: only
    // the isOnline() gate can reject this, proving it is not bypassed.
    const conn = onlineConnectivity('BEAN-THERE-WIFI');
    const env = mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkView({
        isOnline: () => false,
        interfaces: () => [...conn.interfaces.values()],
      }),
    });

    const result = await nmap.execute(env, ['192.168.29.0/24'], new Map());
    if (result.kind !== 'sync') throw new Error('expected sync result');

    expect(result.exitCode).toBe(1);
    expect(result.lines[0]?.kind).toBe('error');
    expect(result.lines[0]?.content).toContain('unreachable');
  });

  it('errors when online but no wlan0 interface is present', async () => {
    const env = mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkView({ isOnline: () => true, interfaces: () => [] }),
    });

    const result = await nmap.execute(env, ['192.168.29.0/24'], new Map());
    if (result.kind !== 'sync') throw new Error('expected sync result');

    expect(result.exitCode).toBe(1);
    expect(result.lines[0]?.content).toContain('unreachable');
  });

  it('errors when online but wlan0 is not associated with a network', async () => {
    // wlan0 exists but carries no association ⇒ no ESSID ⇒ no LAN to derive.
    const cold = buildColdStartConnectivity(PUBKEY);
    const env = mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkView({
        isOnline: () => true,
        interfaces: () => [...cold.interfaces.values()],
      }),
    });

    const result = await nmap.execute(env, ['192.168.29.0/24'], new Map());
    if (result.kind !== 'sync') throw new Error('expected sync result');

    expect(result.exitCode).toBe(1);
    expect(result.lines[0]?.content).toContain('unreachable');
  });

  it('requires a target argument', async () => {
    const result = await nmap.execute(onlineEnv(), [], new Map());
    if (result.kind !== 'sync') throw new Error('expected sync result');

    expect(result.exitCode).toBe(1);
    expect(result.lines[0]?.content.toLowerCase()).toContain('usage');
  });

  // The LAN scanned for these tests (assignHomeNetwork golden for PUBKEY +
  // BEAN-THERE-WIFI): subnet 192.168.29 (ESSID-seeded), hosts at .1 (edge gateway,
  // router), .25 (inner gateway, also a router), .30, .70, .80 (switch), .188 (self),
  // .209, .245 — every other octet is empty.

  it('scanning the whole range lists every host on the LAN', async () => {
    const { text, exitCode } = await drain(
      await nmap.execute(onlineEnv(), ['192.168.29.0-254'], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(text).toContain('192.168.29.1'); // gateway
    expect(text).toContain('router');
    expect(text).toContain('192.168.29.188'); // self
    expect(text).toContain(OWN_NAME);
    // The generator supplies NPC filler only; the player is placed separately at the
    // address wlan0 holds, so the LAN is the filler plus one.
    const lan = generateHomeLan('BEAN-THERE-WIFI');
    expect(text).toContain(`${lan.hosts.length + 1} hosts up`);
  });

  it('leaves out a box that can no longer boot, asking the server once for the LAN', async () => {
    // Whether a box was bricked is on its server-side journal; a sweep that listed it
    // up would contradict the single-host scan, which already calls it down.
    const resolveDownHosts = vi.fn(async () => ['192.168.29.28']);
    const env = { ...onlineEnv(), scan: mockScanApi({ resolveDownHosts }) };

    const { text } = await drain(await nmap.execute(env, ['192.168.29.20-90'], new Map()));

    expect(text).not.toContain('192.168.29.28');
    expect(text).toContain('192.168.29.74');
    expect(text).toContain('3 hosts up');
    expect(resolveDownHosts).toHaveBeenCalledTimes(1);
    expect(resolveDownHosts).toHaveBeenCalledWith('BEAN-THERE-WIFI', mockSession().machineId);
  });

  it('asks nothing about the whole LAN when one address is scanned', async () => {
    // A single host is asked about on its own; the LAN-wide question is the sweep's.
    const resolveDownHosts = vi.fn(async () => []);
    const env = {
      ...onlineEnv(),
      scan: mockScanApi({
        resolveDownHosts,
        resolveSameLan: async (scanned, target) => seededHostScan(scanned, target),
      }),
    };

    await drain(await nmap.execute(env, ['192.168.29.28'], new Map()));

    expect(resolveDownHosts).not.toHaveBeenCalled();
  });

  it('a range lists only the hosts whose last octet falls inside it', async () => {
    const { text } = await drain(await nmap.execute(onlineEnv(), ['192.168.29.20-90'], new Map()));

    // .28, .74, the inner gateway at .85 and .87 are inside [20, 90]; .1, .149,
    // .188 (self) and everything above are not.
    expect(text).toContain('192.168.29.28');
    expect(text).toContain('192.168.29.74');
    expect(text).toContain('192.168.29.85'); // the inner gateway is a scannable host
    expect(text).toContain('192.168.29.87');
    expect(text).not.toContain('192.168.29.1 '); // gateway (.1) excluded
    expect(text).not.toContain('192.168.29.188');
    expect(text).not.toContain('192.168.29.149');
    expect(text).toContain('4 hosts up');
  });

  it('includes hosts sitting exactly on the range boundaries', async () => {
    // .28 == start and .87 == end must both be included (inclusive bounds); .74 and
    // .85 sit between them.
    const { text } = await drain(await nmap.execute(onlineEnv(), ['192.168.29.28-87'], new Map()));

    expect(text).toContain('192.168.29.28');
    expect(text).toContain('192.168.29.74');
    expect(text).toContain('192.168.29.87');
    expect(text).toContain('4 hosts up');
  });

  it('includes the gateway when the range covers .1', async () => {
    const { text } = await drain(await nmap.execute(onlineEnv(), ['192.168.29.1-30'], new Map()));

    expect(text).toContain('192.168.29.1');
    expect(text).toContain('router');
    expect(text).toContain('192.168.29.28');
    expect(text).not.toContain('192.168.29.74');
    expect(text).toContain('2 hosts up');
  });

  it('reports zero hosts for a valid range with nothing in it', async () => {
    const { text, exitCode } = await drain(
      await nmap.execute(onlineEnv(), ['192.168.29.100-120'], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(text).toContain('0 hosts up');
    expect(text).not.toContain('192.168.29.188');
  });

  it('echoes the scanned range in the banner', async () => {
    const { text } = await drain(await nmap.execute(onlineEnv(), ['192.168.29.20-80'], new Map()));

    expect(text).toContain('192.168.29.20-80');
  });

  it('accepts the inclusive upper octet 254', async () => {
    const { exitCode } = await drain(
      await nmap.execute(onlineEnv(), ['192.168.29.1-254'], new Map()),
    );

    expect(exitCode).toBe(0);
  });

  it('rejects a range whose octet exceeds 254', async () => {
    const result = await nmap.execute(onlineEnv(), ['192.168.29.1-255'], new Map());
    if (result.kind !== 'sync') throw new Error('expected sync result');

    expect(result.exitCode).toBe(1);
    expect(result.lines[0]?.content.toLowerCase()).toContain('usage');
  });

  it('rejects a start octet that exceeds 254', async () => {
    const result = await nmap.execute(onlineEnv(), ['192.168.29.255-255'], new Map());
    if (result.kind !== 'sync') throw new Error('expected sync result');

    expect(result.exitCode).toBe(1);
    expect(result.lines[0]?.content.toLowerCase()).toContain('usage');
  });

  it('rejects a range where the start is greater than the end', async () => {
    const result = await nmap.execute(onlineEnv(), ['192.168.29.80-20'], new Map());
    if (result.kind !== 'sync') throw new Error('expected sync result');

    expect(result.exitCode).toBe(1);
    expect(result.lines[0]?.content.toLowerCase()).toContain('usage');
  });

  it('rejects CIDR notation as a usage error', async () => {
    const result = await nmap.execute(onlineEnv(), ['192.168.29.0/24'], new Map());
    if (result.kind !== 'sync') throw new Error('expected sync result');

    expect(result.exitCode).toBe(1);
    expect(result.lines[0]?.content.toLowerCase()).toContain('usage');
  });

  it('reports a single host that is up', async () => {
    const { text, exitCode } = await drain(
      await nmap.execute(onlineEnv(), ['192.168.29.74'], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(text).toContain('Starting Nmap scan — 192.168.29.74');
    expect(text).toContain('Nmap scan report for laptop-74 (192.168.29.74)');
    expect(text).toContain('Host is up.');
    expect(text).toContain('1 host up');
  });

  it('accepts an A-A range, scanning the single octet it covers', async () => {
    // start === end must be a valid range (legacy allows it), not a usage error.
    const { text, exitCode } = await drain(
      await nmap.execute(onlineEnv(), ['192.168.29.74-74'], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(text).toContain('192.168.29.74');
    expect(text).toContain('laptop-74');
    expect(text).toContain('1 hosts up');
  });

  it('accepts the inclusive upper octet 254 for a single IP', async () => {
    // .254 is the last scannable host octet (.255 is broadcast); parsing it is
    // valid even when no host sits there.
    const { text, exitCode } = await drain(
      await nmap.execute(onlineEnv(), ['192.168.29.254'], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(text).toContain('Host seems down.');
  });

  it('reports a single host that is down when no host sits on that octet', async () => {
    const { text, exitCode } = await drain(
      await nmap.execute(onlineEnv(), ['192.168.29.50'], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(text).toContain('Host seems down.');
    expect(text).toContain('0 hosts up');
    expect(text).not.toContain('Host is up.');
  });

  it('rejects a single IP whose octet exceeds 254', async () => {
    const result = await nmap.execute(onlineEnv(), ['192.168.29.255'], new Map());
    if (result.kind !== 'sync') throw new Error('expected sync result');

    expect(result.exitCode).toBe(1);
    expect(result.lines[0]?.content.toLowerCase()).toContain('usage');
  });

  it('treats a range on a foreign subnet as out of range', async () => {
    const result = await nmap.execute(onlineEnv(), ['10.0.0.1-254'], new Map());
    if (result.kind !== 'sync') throw new Error('expected sync result');

    expect(result.exitCode).toBe(1);
    expect(result.lines[0]?.content.toLowerCase()).toContain('out of range');
  });

  it('treats a single IP on a foreign subnet as out of range', async () => {
    const result = await nmap.execute(onlineEnv(), ['10.0.0.25'], new Map());
    if (result.kind !== 'sync') throw new Error('expected sync result');

    expect(result.exitCode).toBe(1);
    expect(result.lines[0]?.content.toLowerCase()).toContain('out of range');
  });
});

/**
 * Scanning your OWN host shows the open ports it advertises — read from the live
 * `/var/run/*.pid` files (the source of truth a running `sshd` writes). `env.fs`
 * is always the current machine, so this is the player's own host only; other
 * hosts get port detail from their generated FS in a later slice. The self host
 * for PUBKEY + BEAN-THERE-WIFI is `iphone-188` at 192.168.29.188 (= wlan0.ipv4).
 * (subnet 192.168.29 is ESSID-seeded; the self octet is per-identity.)
 */
describe('nmap — self-host open ports (slice 1)', () => {
  const SELF_IP = '192.168.29.188';

  /** An online env whose `/var/run` holds the given pidfiles (name → content). */
  const envWithVarRun = (pidfiles: Readonly<Record<string, string>>) => {
    const run = buildDirectory(
      Object.fromEntries(
        Object.entries(pidfiles).map(([name, content]) => [
          name,
          buildFile(content, { owner: 'root' }),
        ]),
      ),
    );
    const tree = buildDirectory({ var: buildDirectory({ run }) });
    return mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkViewFromConnectivity(onlineConnectivity('BEAN-THERE-WIFI')),
      fs: mockFsViewFromTree(tree, { userType: 'user' }),
      scan: mockScanApi({
        resolveSameLan: async (essid, target) => seededHostScan(essid, target),
      }),
    });
  };

  it('lists 22/tcp open ssh when sshd is running on the player’s own host', async () => {
    const env = envWithVarRun({ 'sshd.pid': 'sshd:port=22' });

    const { text, exitCode } = await drain(await nmap.execute(env, [SELF_IP], new Map()));

    expect(exitCode).toBe(0);
    expect(text).toContain('Host is up.');
    // Exact columns so the header layout and the open-port row are both pinned.
    expect(text).toContain('PORT     STATE SERVICE');
    expect(text).toContain('22/tcp   open  ssh');
  });

  it('reflects the pidfile’s actual port (sshd on a non-standard port)', async () => {
    const env = envWithVarRun({ 'sshd.pid': 'sshd:port=2222' });

    const { text } = await drain(await nmap.execute(env, [SELF_IP], new Map()));

    expect(text).toContain('2222/tcp open');
  });

  /** The protocol is the SERVICE's own fact, not the scan's. Every row before this one
   *  read `/tcp` because every door in the catalog was TCP, so the scan could hardcode
   *  it and stay right by accident. An SNMP agent breaks that, and a table that kept
   *  printing `/tcp` would call the door something it is not.
   *
   *  BOTH rows in one table on purpose: a default that swung the other way would leave
   *  snmp correct and every existing door wrong, and this is where that has to fail. */
  it('gives each daemon the protocol its own catalog row names', async () => {
    const env = envWithVarRun({ 'sshd.pid': 'sshd:port=22', 'snmpd.pid': 'snmpd:port=161' });

    const { text } = await drain(await nmap.execute(env, [SELF_IP], new Map()));

    expect(text).toContain('22/tcp   open  ssh');
    expect(text).toContain('161/udp  open  snmp');
  });

  it('still lists a port the owner OWN filter denies — the filter closes the network, not the box', async () => {
    // The whole reason a filter is worth having over `systemctl stop`: the daemon keeps
    // running and its owner keeps reaching it. The owner's own scan reads the pidfiles
    // and never the filter, so the port a stranger has stopped seeing is still here.
    const run = buildDirectory({
      'sshd.pid': buildFile('sshd:port=22', { owner: 'root' }),
      'redis-server.pid': buildFile('redis-server:port=6379', { owner: 'root' }),
    });
    const tree = buildDirectory({
      etc: buildDirectory({
        iptables: buildDirectory({ 'rules.v4': buildFile('deny 6379', { owner: 'root' }) }),
      }),
      var: buildDirectory({ run }),
    });
    const env = mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkViewFromConnectivity(onlineConnectivity('BEAN-THERE-WIFI')),
      fs: mockFsViewFromTree(tree, { userType: 'user' }),
    });

    const { text } = await drain(await nmap.execute(env, [SELF_IP], new Map()));

    expect(text).toContain('22/tcp   open  ssh');
    expect(text).toContain('6379/tcp open  redis');
  });

  it('shows no open ports on the own host when sshd is not running (empty /var/run)', async () => {
    const env = envWithVarRun({});

    const { text } = await drain(await nmap.execute(env, [SELF_IP], new Map()));

    expect(text).toContain('Host is up.');
    expect(text).not.toContain('PORT');
    expect(text).not.toContain('22/tcp');
  });

  /** Your own row in your own scan carries the name you chose for the box, which is
   *  the name every OTHER occupant of the LAN already sees you under
   *  (`mergeLanOccupants` names them from the registry). Naming yourself from the
   *  per-ESSID address derivation instead gave one machine two names — a cover only
   *  you were behind, which nobody else was fooled by. */
  it('names your own host by the name you chose, the one your neighbours already see', async () => {
    const env = mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkViewFromConnectivity(onlineConnectivity('BEAN-THERE-WIFI')),
      workstationName: OWN_NAME,
    });

    const { text } = await drain(await nmap.execute(env, [SELF_IP], new Map()));

    expect(text).toContain(`Nmap scan report for ${OWN_NAME} (${SELF_IP})`);
  });

  it('carries that name into the discovery table a range scan streams', async () => {
    const env = mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkViewFromConnectivity(onlineConnectivity('BEAN-THERE-WIFI')),
      workstationName: OWN_NAME,
    });

    const { text } = await drain(await nmap.execute(env, ['192.168.29.0-254'], new Map()));

    expect(text).toContain(OWN_NAME);
    // The two rendering paths have to agree: a name the table shows and the single
    // -host report does not is the same divergence one layer down.
    expect(text).not.toContain('iphone-188');
  });

  it('shows a planted listener on an unremarkable port as an open port it cannot name', async () => {
    // The scanner is told nothing about listeners: it renders whatever the shared
    // reader projects, and on a port no service usually holds the guess has nothing
    // to offer either. An open port nobody can name is the question `nc` exists to
    // let a player ask.
    const env = envWithVarRun({
      'sshd.pid': 'sshd:port=22',
      'nc-40404.pid': 'nc:port=40404,user=mallory,userType=root',
    });

    const { text } = await drain(await nmap.execute(env, [SELF_IP], new Map()));

    expect(text).toContain('22/tcp    open  ssh');
    expect(text).toContain('40404/tcp open  unknown');
  });

  it('widens the PORT column for a five-digit port, as real nmap does, so STATE stays apart', async () => {
    const env = envWithVarRun({
      'sshd.pid': 'sshd:port=22',
      'nc-31337.pid': 'nc:port=31337,user=mallory,userType=root',
    });

    const { text } = await drain(await nmap.execute(env, [SELF_IP], new Map()));

    expect(text).toContain('PORT      STATE SERVICE');
    expect(text).toContain('22/tcp    open  ssh');
    expect(text).toContain('31337/tcp open  Elite');
  });

  /** Without -sV, real nmap names a port from its services table and never asks what
   *  answers there, so the column is a guess a player cannot take as evidence: a moved
   *  sshd reads as whatever usually lives on its new port, and a backdoor on a famous
   *  port wears that port's name. Probing is how the truth comes out. */
  it('names each port of a plain scan by what usually runs there, not by what does', async () => {
    const env = envWithVarRun({
      'sshd.pid': 'sshd:port=2222',
      'nc-4444.pid': 'nc:port=4444,user=mallory,userType=root',
    });

    const { text } = await drain(await nmap.execute(env, [SELF_IP], new Map()));

    expect(text).toContain('\n2222/tcp open  EtherNetIP-1\n');
    expect(text).toContain('\n4444/tcp open  krb524\n');
  });

  it('calls a plain scan’s port unknown when no service usually runs there', async () => {
    const env = envWithVarRun({ 'sshd.pid': 'sshd:port=5544' });

    const { text } = await drain(await nmap.execute(env, [SELF_IP], new Map()));

    expect(text).toContain('\n5544/tcp open  unknown\n');
  });

  it('names a service on its usual port as itself in a plain scan', async () => {
    const env = envWithVarRun({
      'sshd.pid': 'sshd:port=22',
      'snmpd.pid': 'snmpd:port=161',
      'named.pid': 'named:port=53',
    });

    const { text } = await drain(await nmap.execute(env, [SELF_IP], new Map()));

    expect(text).toContain('\n22/tcp   open  ssh\n');
    expect(text).toContain('\n53/tcp   open  domain\n');
    expect(text).toContain('\n161/udp  open  snmp\n');
  });

  /** The port the GENERATOR opens on `host` for the service behind `pidfileName`, or
   *  null when it does not run that service. Lets the dispatch tests find a
   *  deterministic remote host that does — or does not — run a given service. */
  const generatedPort = (host: LanHost, pidfileName: string): number | null => {
    const fs: Directory = buildRemoteHostFs('BEAN-THERE-WIFI', host);
    const varDir = fs.entries.get('var');
    const runDir = varDir?.kind === 'directory' ? varDir.entries.get('run') : undefined;
    const node = runDir?.kind === 'directory' ? runDir.entries.get(pidfileName) : undefined;
    return node?.kind === 'file' ? Number(node.content.split('=')[1]) : null;
  };

  const generatedSshdPort = (host: LanHost): number | null => generatedPort(host, 'sshd.pid');

  /** How many ports the GENERATOR opens on `host`. "Runs no service" has to be
   *  asked of every service, not just ssh — a host with no sshd may still serve
   *  the web, so this stays honest as the catalog grows. */
  const generatedPortCount = (host: LanHost): number =>
    readOpenPorts(buildRemoteHostFs('BEAN-THERE-WIFI', host)).length;

  const remoteHosts = (): readonly LanHost[] =>
    generateHomeLan('BEAN-THERE-WIFI').hosts.filter((host) => host.ip !== SELF_IP);

  it('shows a remote host’s OWN generated ssh port, not the workstation’s', async () => {
    const sshHost = remoteHosts().find(
      (host) => host.kind === 'machine' && generatedSshdPort(host) !== null,
    );
    if (sshHost === undefined) throw new Error('expected a generated ssh host on the LAN');
    const port = generatedSshdPort(sshHost);

    // The workstation runs sshd on a DISTINCT port (:9999); scanning the remote
    // must show the REMOTE's port (from its generated FS), never the workstation's.
    const env = envWithVarRun({ 'sshd.pid': 'sshd:port=9999' });

    const { text } = await drain(await nmap.execute(env, [sshHost.ip], new Map()));

    expect(text).toContain(`${port}/tcp`);
    expect(text).toContain('ssh');
    expect(text).not.toContain('9999/tcp');
  });

  it('labels a generated host’s web port http, so a scan says what is worth reading', async () => {
    const webHost = remoteHosts().find(
      (host) => host.kind === 'machine' && generatedPort(host, 'nginx.pid') !== null,
    );
    if (webHost === undefined) throw new Error('expected a generated web host on the LAN');
    const port = generatedPort(webHost, 'nginx.pid');

    // The workstation runs sshd on :9999; scanning the remote must report the
    // REMOTE's web port, never the workstation's.
    const env = envWithVarRun({ 'sshd.pid': 'sshd:port=9999' });

    const { text } = await drain(await nmap.execute(env, [webHost.ip], new Map()));

    expect(text).toContain(`${port}/tcp`);
    expect(text).toContain('http');
    expect(text).not.toContain('9999/tcp');
  });

  it('shows no ports for a remote host the generator gives no service', async () => {
    const bareHost = remoteHosts().find(
      (host) => host.kind === 'machine' && generatedPortCount(host) === 0,
    );
    if (bareHost === undefined) throw new Error('expected a generated serviceless host on the LAN');

    // The workstation itself IS running sshd — proving its services are not
    // attributed to a different host.
    const env = envWithVarRun({ 'sshd.pid': 'sshd:port=22' });

    const { text } = await drain(await nmap.execute(env, [bareHost.ip], new Map()));

    expect(text).toContain('Host is up.');
    expect(text).not.toContain('PORT');
  });

  it('falls back to the service default port when the pidfile content is malformed', async () => {
    // A recognised pidfile (sshd.pid) with unparseable content still reports the
    // service as up, on its default port (22).
    const env = envWithVarRun({ 'sshd.pid': 'corrupted-content' });

    const { text } = await drain(await nmap.execute(env, [SELF_IP], new Map()));

    expect(text).toContain('22/tcp');
    expect(text).toContain('ssh');
  });

  it('ignores a /var/run entry that is not a known service pidfile', async () => {
    const env = envWithVarRun({ 'mystery.pid': 'mystery:port=99' });

    const { text } = await drain(await nmap.execute(env, [SELF_IP], new Map()));

    expect(text).toContain('Host is up.');
    expect(text).not.toContain('PORT');
    expect(text).not.toContain('99/tcp');
  });

  it('ignores a recognised pidfile path that is a directory, not a file (no crash)', async () => {
    const tree = buildDirectory({
      var: buildDirectory({ run: buildDirectory({ 'sshd.pid': buildDirectory({}) }) }),
    });
    const env = mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkViewFromConnectivity(onlineConnectivity('BEAN-THERE-WIFI')),
      fs: mockFsViewFromTree(tree, { userType: 'user' }),
    });

    const { text } = await drain(await nmap.execute(env, [SELF_IP], new Map()));

    expect(text).toContain('Host is up.');
    expect(text).not.toContain('PORT');
    expect(text).not.toContain('22/tcp');
  });

  it('shows no ports (and does not crash) when /var/run does not exist', async () => {
    const env = mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkViewFromConnectivity(onlineConnectivity('BEAN-THERE-WIFI')),
      fs: mockFsViewFromTree(buildDirectory({}), { userType: 'user' }),
    });

    const { text } = await drain(await nmap.execute(env, [SELF_IP], new Map()));

    expect(text).toContain('Host is up.');
    expect(text).not.toContain('PORT');
  });

  it('reads no ports from a malformed /var tree (var or run not a directory, or run missing)', async () => {
    const trees: readonly Directory[] = [
      buildDirectory({ var: buildFile('not a dir') }), // /var is a file
      buildDirectory({ var: buildDirectory({}) }), // /var dir, no /var/run
      buildDirectory({ var: buildDirectory({ run: buildFile('not a dir') }) }), // /var/run is a file
    ];
    for (const tree of trees) {
      const env = mockCommandEnv({
        identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
        network: mockNetworkViewFromConnectivity(onlineConnectivity('BEAN-THERE-WIFI')),
        fs: mockFsViewFromTree(tree, { userType: 'user' }),
      });

      const { text } = await drain(await nmap.execute(env, [SELF_IP], new Map()));

      expect(text).toContain('Host is up.');
      expect(text).not.toContain('PORT');
    }
  });
});

/**
 * A scan leaves a trace: nmap fires the server-internal scan-logging action
 * (`env.scan.record`) for any real online scan, handing it the essid, the raw
 * target, and the LAN source IP. The server resolves the touched hosts and writes
 * each one's /var/log/kern.log itself. No scan happened ⇒ no record (offline,
 * foreign subnet, or unparseable target).
 */
describe('nmap — scan logging (3a)', () => {
  const ESSID = 'BEAN-THERE-WIFI';
  const subnet = generateHomeLan(ESSID).subnet;

  const envWithScan = (record: () => Promise<void>) =>
    mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkViewFromConnectivity(onlineConnectivity(ESSID)),
      scan: mockScanApi({ record }),
    });

  it('records a range scan with the essid, raw target, and the box it ran on', async () => {
    const record = vi.fn(async () => undefined);
    const target = `${subnet}.1-254`;

    await drain(await nmap.execute(envWithScan(record), [target], new Map()));

    expect(record).toHaveBeenCalledWith({
      essid: ESSID,
      target,
      callerMachineId: mockSession().machineId,
    });
  });

  it('records a single-IP scan too (the raw target is passed through)', async () => {
    const record = vi.fn(async () => undefined);
    const target = `${subnet}.5`;

    await drain(await nmap.execute(envWithScan(record), [target], new Map()));

    expect(record).toHaveBeenCalledWith({
      essid: ESSID,
      target,
      callerMachineId: mockSession().machineId,
    });
  });

  it('does not record when offline (no scan happened)', async () => {
    const record = vi.fn(async () => undefined);
    const conn = onlineConnectivity(ESSID);
    const env = mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkView({
        isOnline: () => false,
        interfaces: () => [...conn.interfaces.values()],
      }),
      scan: mockScanApi({ record }),
    });

    await nmap.execute(env, [`${subnet}.1-254`], new Map());

    expect(record).not.toHaveBeenCalled();
  });

  it('does not record a foreign-subnet target (out of range, no scan)', async () => {
    const record = vi.fn(async () => undefined);

    await nmap.execute(envWithScan(record), ['10.0.0.1-254'], new Map());

    expect(record).not.toHaveBeenCalled();
  });
});

/**
 * A public IP is a CROSS-PLAYER target (Story 1, slice 1a): rather than scanning
 * the player's own LAN, `nmap <public IP>` resolves the target server-side against
 * the public-IP lookup (another identity's network) via
 * `env.scan.resolvePublic`. The real round-trip IS the latency, so there is no
 * fake per-row pacing. A public-prefixed RANGE is not a cross-player scan — only a
 * single public IP routes to the resolver; everything else stays the LAN path.
 */
describe('nmap — cross-player public-IP scan (slice 1a)', () => {
  const PUBLIC_IP = '87.0.113.7';

  const envWithResolve = (resolvePublic: ScanApi['resolvePublic']) =>
    mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkViewFromConnectivity(onlineConnectivity('BEAN-THERE-WIFI')),
      scan: mockScanApi({ resolvePublic }),
    });

  it('resolves a public IP server-side and reports the host up when found', async () => {
    const resolvePublic = vi.fn(async () => ({ found: true, ports: [] }));

    const { text, exitCode } = await drain(
      await nmap.execute(envWithResolve(resolvePublic), [PUBLIC_IP], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(resolvePublic).toHaveBeenCalledWith(PUBLIC_IP, mockSession().machineId);
    // Exact output (the public-IP scan is fully deterministic — no host list), so
    // the report lines AND their blank-line spacing are both pinned.
    expect(text).toBe(
      [
        'Starting Nmap scan — 87.0.113.7',
        '',
        'Nmap scan report for 87.0.113.7',
        'Host is up.',
        '',
        'Nmap done — 1 host up',
      ].join('\n'),
    );
  });

  it("scans an institution by its domain, at the address the domain names", async () => {
    // The name is resolved before the target is judged public: typed as a name it has
    // no public shape at all, and would otherwise be scanned for on the player's LAN.
    const siteIp = publisherIp('CAMPUS-GUEST-OPEN');
    const resolvePublic = vi.fn(async () => ({
      found: true,
      ports: [
        { port: 22, service: 'ssh' },
        { port: 80, service: 'http' },
      ],
    }));

    const { text, exitCode } = await drain(
      await nmap.execute(envWithResolve(resolvePublic), ['ridgemont.edu'], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(resolvePublic).toHaveBeenCalledWith(siteIp, mockSession().machineId);
    expect(text).toContain(`Nmap scan report for ${siteIp}`);
    expect(text).toContain('22/tcp   open  ssh');
    expect(text).toContain('80/tcp   open  http');
  });

  it('lists the ports in ascending order whatever order the server answers them in, -sV too', async () => {
    const resolvePublic = vi.fn(async () => ({
      found: true,
      ports: [
        { port: 8080, service: 'http', version: '2.4.57' },
        { port: 21, service: 'ftp', version: '3.0.6' },
        { port: 443, service: 'https', version: '2.4.57' },
      ],
    }));

    const { text } = await drain(
      await nmap.execute(
        envWithResolve(resolvePublic),
        [PUBLIC_IP],
        new Map<string, string | true>([['-sV', true]]),
      ),
    );

    const listed = text.split('\n').filter((line) => /^\d+\/tcp/.test(line));
    expect(listed.map((line) => line.split('/')[0])).toEqual(['21', '443', '8080']);
  });

  it("renders the owner's resolved open ports as the PORT/STATE/SERVICE table", async () => {
    // A non-default port proves the table reflects the OWNER's real pidfile record
    // resolved server-side, not a hardcoded 22 or a local regeneration.
    const resolvePublic = vi.fn(async () => ({
      found: true,
      ports: [{ port: 2222, service: 'ssh' }],
    }));

    const { text, exitCode } = await drain(
      await nmap.execute(envWithResolve(resolvePublic), [PUBLIC_IP], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(text).toBe(
      [
        'Starting Nmap scan — 87.0.113.7',
        '',
        'Nmap scan report for 87.0.113.7',
        'Host is up.',
        '',
        'PORT     STATE SERVICE',
        '2222/tcp open  EtherNetIP-1',
        '',
        'Nmap done — 1 host up',
      ].join('\n'),
    );
  });

  it('reports the host down when the public IP is not registered', async () => {
    const resolvePublic = vi.fn(async () => ({ found: false, ports: [] }));

    const { text, exitCode } = await drain(
      await nmap.execute(envWithResolve(resolvePublic), [PUBLIC_IP], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(text).toBe(
      [
        'Starting Nmap scan — 87.0.113.7',
        '',
        'Host seems down.',
        '',
        'Nmap done — 0 hosts up',
      ].join('\n'),
    );
    expect(text).not.toContain('Host is up.');
  });

  it('does not fire the own-LAN scan logger for a public-IP scan', async () => {
    const record = vi.fn(async () => undefined);
    const resolvePublic = vi.fn(async () => ({ found: true, ports: [] }));
    const env = mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkViewFromConnectivity(onlineConnectivity('BEAN-THERE-WIFI')),
      scan: mockScanApi({ record, resolvePublic }),
    });

    await drain(await nmap.execute(env, [PUBLIC_IP], new Map()));

    expect(record).not.toHaveBeenCalled();
  });

  it('does not resolve a public IP while offline (the online gate still applies)', async () => {
    const resolvePublic = vi.fn(async () => ({ found: true, ports: [] }));
    const conn = onlineConnectivity('BEAN-THERE-WIFI');
    const env = mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkView({
        isOnline: () => false,
        interfaces: () => [...conn.interfaces.values()],
      }),
      scan: mockScanApi({ resolvePublic }),
    });

    const result = await nmap.execute(env, [PUBLIC_IP], new Map());
    if (result.kind !== 'sync') throw new Error('expected sync result');

    expect(result.exitCode).toBe(1);
    expect(resolvePublic).not.toHaveBeenCalled();
  });

  it('treats a public-prefixed RANGE as a normal (out-of-range) LAN target, not a cross-player scan', async () => {
    const resolvePublic = vi.fn(async () => ({ found: true, ports: [] }));

    const result = await nmap.execute(
      envWithResolve(resolvePublic),
      ['87.0.113.1-254'],
      new Map(),
    );
    if (result.kind !== 'sync') throw new Error('expected sync result');

    expect(result.exitCode).toBe(1);
    expect(result.lines[0]?.content.toLowerCase()).toContain('out of range');
    expect(resolvePublic).not.toHaveBeenCalled();
  });
});

/**
 * Scanning the `.1` gateway from inside your OWN LAN resolves your REAL router
 * (Story 5.1.4): a distinct journal-backed box that always runs its own sshd:22,
 * NOT the cosmetic NPC gateway the generator used to roll there. The port view
 * comes from the single `scanResult` total function at the `sameLAN` vantage — the
 * same function the public-IP (`external`) scan uses — so the two can never drift.
 * `sameLAN` shows only the router's own ports and never the NAT forward table, so
 * a forward configured for the public side can never leak into the LAN-side view.
 */
/**
 * Same-LAN occupant merge: a player connected to ESSID X sees FELLOW occupants of X as
 * real hosts on their own `nmap`, merged over the generated NPC siblings. The occupant
 * list is fetched server-side (`env.scan.resolveOccupants`, self already excluded) and
 * overlaid: on an octet collision the real occupant wins and the NPC is dropped. A
 * single-IP scan of an occupant reports it up under its real machine name; A's services
 * are NOT fabricated from the viewer's seed.
 */
describe('nmap — same-LAN occupant merge', () => {
  const ESSID = 'BEAN-THERE-WIFI';
  const own = assignHomeNetwork(PUBKEY, ESSID);
  // What the viewer sees BEFORE the occupant overlay: the generated NPC filler with
  // the player placed at the address wlan0 holds (here the uncontested derived one,
  // which is what `onlineConnectivity` issues).
  const baseLan = withSelfHost(generateHomeLan(ESSID), own.localIp, own.hostname);

  type Occupant = { workstation_machine_id: string; localIp: string; machineName: string };

  const envWithOccupants = (
    resolveOccupants: () => Promise<readonly Occupant[]>,
    over: Parameters<typeof mockScanApi>[0] = {},
  ) =>
    mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkViewFromConnectivity(onlineConnectivity(ESSID)),
      scan: mockScanApi({ resolveOccupants, ...over }),
    });

  /** The IP of a generated NPC the world gives an sshd — its FS (and thus ports)
   *  key on the host IP alone, so an occupant placed here would fabricate this port
   *  unless the merge suppresses it. */
  const SELF_IP = own.localIp;
  const sshNpcIp = (): string => {
    const host = baseLan.hosts.find((candidate) => {
      if (candidate.kind !== 'machine' || candidate.ip === SELF_IP) return false;
      const fs: Directory = buildRemoteHostFs(ESSID, candidate);
      const varDir = fs.entries.get('var');
      const runDir = varDir?.kind === 'directory' ? varDir.entries.get('run') : undefined;
      return runDir?.kind === 'directory' && runDir.entries.has('sshd.pid');
    });
    if (host === undefined) throw new Error('expected a generated ssh host on the LAN');
    return host.ip;
  };

  it('lists a fellow occupant as a host at its LAN IP under its real machine name', async () => {
    // .42 is an empty octet in PUBKEY's generated LAN (occupied: .1/.25/.70/.188/.209/.245).
    const resolveOccupants = vi.fn(async () => [
      { workstation_machine_id: 'skylab-aaaa', localIp: '192.168.29.42', machineName: 'alice-rig' },
    ]);

    const { text, exitCode } = await drain(
      await nmap.execute(envWithOccupants(resolveOccupants), ['192.168.29.0-254'], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(text).toContain('192.168.29.42');
    expect(text).toContain('alice-rig');
    // The occupant is ADDED on top of the generated LAN (self iphone-188 still present).
    expect(text).toContain('192.168.29.188');
    expect(text).toContain(`${baseLan.hosts.length + 1} hosts up`);
    // The fetch is keyed on the player's currently-associated ESSID.
    expect(resolveOccupants).toHaveBeenCalledWith(ESSID, mockSession().machineId);
  });

  it('drops the generated NPC on an octet collision with a machine — the occupant wins', async () => {
    // .74 is the generated `laptop-74` (a machine); an occupant there REPLACES it.
    const resolveOccupants = vi.fn(async () => [
      { workstation_machine_id: 'skylab-aaaa', localIp: '192.168.29.74', machineName: 'alice-rig' },
    ]);

    const { text } = await drain(
      await nmap.execute(envWithOccupants(resolveOccupants), ['192.168.29.0-254'], new Map()),
    );

    expect(text).toContain('alice-rig');
    expect(text).not.toContain('laptop-74');
    // No net host added — the NPC was replaced, not appended.
    expect(text).toContain(`${baseLan.hosts.length} hosts up`);
  });

  it('leaves out a fellow player whose box can no longer boot', async () => {
    // Their journal is on the server, which names their address down; a player whose box
    // is halted answers a sweep no more than a halted NPC does.
    const resolveOccupants = vi.fn(async () => [
      { workstation_machine_id: 'skylab-aaaa', localIp: '192.168.29.74', machineName: 'alice-rig' },
    ]);
    const env = envWithOccupants(resolveOccupants, {
      resolveDownHosts: async () => ['192.168.29.74'],
    });

    const { text } = await drain(await nmap.execute(env, ['192.168.29.0-254'], new Map()));

    expect(text).not.toContain('alice-rig');
    expect(text).not.toContain('192.168.29.74');
  });

  it('shows an occupant that lands on the inner gateway octet — no occupant is hidden', async () => {
    // .85 is the inner gateway (`core-rtr`, a router). It used to hold its slot and DROP
    // a colliding occupant from this view, because the population was private and the
    // viewer's own depth entry outranked one fellow player's visibility. Now the octet
    // is excluded at lease time, so the collision cannot arise from allocation — and a
    // player who is somehow there is a real machine answering at a real address, which
    // is never something a scan may silently omit.
    const resolveOccupants = vi.fn(async () => [
      { workstation_machine_id: 'skylab-aaaa', localIp: '192.168.29.85', machineName: 'alice-rig' },
    ]);

    const { text } = await drain(
      await nmap.execute(envWithOccupants(resolveOccupants), ['192.168.29.0-254'], new Map()),
    );

    expect(text).toContain('alice-rig');
    expect(text).not.toContain('core-rtr');
    expect(text).toContain(`${baseLan.hosts.length} hosts up`);
  });

  it('shows an occupant that lands on the inner switch octet — no occupant is hidden', async () => {
    // .213 is the inner switch (`pfsense01`), the second gateway device kind — same rule.
    const resolveOccupants = vi.fn(async () => [
      { workstation_machine_id: 'skylab-aaaa', localIp: '192.168.29.213', machineName: 'alice-rig' },
    ]);

    const { text } = await drain(
      await nmap.execute(envWithOccupants(resolveOccupants), ['192.168.29.0-254'], new Map()),
    );

    expect(text).toContain('alice-rig');
    expect(text).not.toContain('pfsense01');
    expect(text).toContain(`${baseLan.hosts.length} hosts up`);
  });

  it('leaves the generated LAN unchanged when there are no fellow occupants', async () => {
    const { text } = await drain(
      await nmap.execute(
        envWithOccupants(async () => []),
        ['192.168.29.0-254'],
        new Map(),
      ),
    );

    expect(text).toContain(`${baseLan.hosts.length} hosts up`);
  });

  it('reports a single occupant IP up under its real machine name', async () => {
    const { text, exitCode } = await drain(
      await nmap.execute(
        envWithOccupants(
          async () => [
            {
              workstation_machine_id: 'skylab-aaaa',
              localIp: '192.168.29.42',
              machineName: 'alice-rig',
            },
          ],
          { resolveOccupant: async () => ({ found: true, ports: [] }) },
        ),
        ['192.168.29.42'],
        new Map(),
      ),
    );

    expect(exitCode).toBe(0);
    expect(text).toContain('Nmap scan report for alice-rig (192.168.29.42)');
    expect(text).toContain('Host is up.');
  });

  it("reads an occupant's ports off THEIR box, never the octet the viewer would have seeded", async () => {
    // The occupant stands on an octet where a generated NPC runs sshd. NPC filesystems
    // key on the host IP alone, so falling through to the generator would report port 22
    // on a box that may not be running ssh at all — somebody else's machine described by
    // this viewer's dice. What the server says is what the neighbour is actually running.
    const ip = sshNpcIp();
    const resolveOccupant = vi.fn(async () => ({
      found: true,
      ports: [{ port: 6379, service: 'redis' }] as const,
    }));
    const { text } = await drain(
      await nmap.execute(
        envWithOccupants(
          async () => [
            { workstation_machine_id: 'skylab-aaaa', localIp: ip, machineName: 'alice-rig' },
          ],
          { resolveOccupant },
        ),
        [ip],
        new Map(),
      ),
    );

    expect(resolveOccupant).toHaveBeenCalledWith(ESSID, ip, mockSession().machineId);
    expect(text).toContain(`Nmap scan report for alice-rig (${ip})`);
    expect(text).toContain('6379/tcp');
    expect(text).not.toContain('22/tcp');
  });

  it('reports whatever the neighbour actually runs, service by service', async () => {
    // The fix is generic rather than shaped to any one door: the resolver reads the
    // pidfile record, so a box running three daemons scans as three ports and a future
    // service needs no scan change of its own.
    const { text } = await drain(
      await nmap.execute(
        envWithOccupants(
          async () => [
            {
              workstation_machine_id: 'skylab-aaaa',
              localIp: '192.168.29.42',
              machineName: 'alice-rig',
            },
          ],
          {
            resolveOccupant: async () => ({
              found: true,
              ports: [
                { port: 22, service: 'ssh' },
                { port: 3306, service: 'mysql' },
                { port: 6379, service: 'redis' },
              ],
            }),
          },
        ),
        ['192.168.29.42'],
        new Map(),
      ),
    );

    expect(text).toContain('22/tcp');
    expect(text).toContain('3306/tcp');
    expect(text).toContain('6379/tcp');
  });

  it("lists a neighbour's ports in ascending order whatever order the server answers them in", async () => {
    const { text } = await drain(
      await nmap.execute(
        envWithOccupants(
          async () => [
            {
              workstation_machine_id: 'skylab-aaaa',
              localIp: '192.168.29.42',
              machineName: 'alice-rig',
            },
          ],
          {
            resolveOccupant: async () => ({
              found: true,
              ports: [
                { port: 6379, service: 'redis' },
                { port: 22, service: 'ssh' },
                { port: 3306, service: 'mysql' },
              ],
            }),
          },
        ),
        ['192.168.29.42'],
        new Map(),
      ),
    );

    const listed = text.split('\n').filter((line) => /^\d+\/tcp/.test(line));
    expect(listed.map((line) => line.split('/')[0])).toEqual(['22', '3306', '6379']);
  });

  it("reports a neighbour whose box will not boot as down", async () => {
    const { text } = await drain(
      await nmap.execute(
        envWithOccupants(
          async () => [
            {
              workstation_machine_id: 'skylab-aaaa',
              localIp: '192.168.29.42',
              machineName: 'alice-rig',
            },
          ],
          { resolveOccupant: async () => ({ found: false, ports: [] }) },
        ),
        ['192.168.29.42'],
        new Map(),
      ),
    );

    // A bricked box is dark on the LAN as it is everywhere else — there is no gateway
    // in between to keep answering on its behalf.
    expect(text).toContain('Host seems down.');
    expect(text).not.toContain('Host is up.');
  });

  it('leaves a neighbour listed with no port table when our own request cannot complete', async () => {
    const { text } = await drain(
      await nmap.execute(
        envWithOccupants(
          async () => [
            {
              workstation_machine_id: 'skylab-aaaa',
              localIp: '192.168.29.42',
              machineName: 'alice-rig',
            },
          ],
          { resolveOccupant: async () => null },
        ),
        ['192.168.29.42'],
        new Map(),
      ),
    );

    // Three outcomes, three sentences. The occupant list just said this box is on the
    // LAN, so reporting it DOWN would blame a live neighbour for our own outage. The
    // scan degrades to what it could always say: the host is there, its services are
    // not something we managed to find out.
    expect(text).toContain('Nmap scan report for alice-rig (192.168.29.42)');
    expect(text).toContain('Host is up.');
    expect(text).not.toContain('PORT');
  });

  it('goes back to asking about the SIBLING at an address whose occupant has left the WiFi', async () => {
    const ip = sshNpcIp();
    const resolveOccupant = vi.fn(async () => ({ found: true, ports: [] }));
    const resolveSameLan = vi.fn(async (essid: string, target: string) =>
      seededHostScan(essid, target),
    );
    const { text } = await drain(
      await nmap.execute(
        envWithOccupants(async () => [], { resolveOccupant, resolveSameLan }),
        [ip],
        new Map(),
      ),
    );

    // Nothing is fabricated in either direction: with the player gone, the generated
    // sibling underneath is the box at that address again — a different box, asked
    // about through a different door.
    expect(resolveOccupant).not.toHaveBeenCalled();
    expect(resolveSameLan).toHaveBeenCalledWith(ESSID, ip, mockSession().machineId);
    expect(text).toContain('22/tcp');
  });

  it('asks about a generated sibling as a sibling, never as an occupant', async () => {
    const resolveOccupant = vi.fn(async () => ({ found: true, ports: [] }));
    const resolveSameLan = vi.fn(async (essid: string, target: string) =>
      seededHostScan(essid, target),
    );
    const { text } = await drain(
      await nmap.execute(
        envWithOccupants(
          async () => [
            {
              workstation_machine_id: 'skylab-aaaa',
              localIp: '192.168.29.42',
              machineName: 'alice-rig',
            },
          ],
          { resolveOccupant, resolveSameLan },
        ),
        [sshNpcIp()],
        new Map(),
      ),
    );

    // One occupant on the LAN does not make every address a cross-player question.
    // Both boxes are resolved server-side now, but they are resolved as what they are:
    // an occupant is rebuilt from a PLAYER's identity and journal, a sibling from the
    // access point's seed and the journal written onto it.
    expect(resolveOccupant).not.toHaveBeenCalled();
    expect(resolveSameLan).toHaveBeenCalledWith(ESSID, sshNpcIp(), mockSession().machineId);
    expect(text).toContain('22/tcp');
  });

  it('names the version behind an occupant port when -sV asks', async () => {
    // A neighbour's box is resolved on THEIR side, so the version arrives with the port
    // or not at all — this side has no tree of theirs to read one off, which is the
    // same reason the ports themselves are not derived locally.
    const resolveOccupant = vi.fn(async () => ({
      found: true,
      ports: [{ port: 22, service: 'ssh', version: 'OpenSSH 9.7.0' }],
    }));

    const { text } = await drain(
      await nmap.execute(
        envWithOccupants(
          async () => [
            {
              workstation_machine_id: 'skylab-aaaa',
              localIp: '192.168.29.42',
              machineName: 'alice-rig',
            },
          ],
          { resolveOccupant },
        ),
        ['192.168.29.42'],
        new Map<string, string | true>([['-sV', true]]),
      ),
    );

    expect(text).toContain('22/tcp   open  ssh      OpenSSH 9.7.0');
  });

  it('asks nothing of the server for a RANGE that covers an occupant', async () => {
    const resolveOccupant = vi.fn(async () => ({ found: true, ports: [] }));
    await drain(
      await nmap.execute(
        envWithOccupants(
          async () => [
            {
              workstation_machine_id: 'skylab-aaaa',
              localIp: '192.168.29.42',
              machineName: 'alice-rig',
            },
          ],
          { resolveOccupant },
        ),
        // Starting ON the occupant's octet, so the first host of the range IS the
        // neighbour — which is what makes this assert the single/range split rather
        // than merely the fact that `.42` was not first in line.
        ['192.168.29.42-50'],
        new Map(),
      ),
    );

    // A range lists hosts and renders no port table for any of them, so there is
    // nothing here a round-trip per occupant could add.
    expect(resolveOccupant).not.toHaveBeenCalled();
  });

  it('does not fetch occupants for a cross-player public-IP scan (own-LAN merge only)', async () => {
    const resolveOccupants = vi.fn(async () => []);
    const env = mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkViewFromConnectivity(onlineConnectivity(ESSID)),
      scan: mockScanApi({ resolveOccupants, resolvePublic: async () => ({ found: true, ports: [] }) }),
    });

    await drain(await nmap.execute(env, ['87.0.113.7'], new Map()));

    expect(resolveOccupants).not.toHaveBeenCalled();
  });
});

/**
 * Scanning an INNER GATEWAY (a second router deeper in your own LAN) resolves
 * SERVER-side at the upstream (`external`) vantage (Story 5b): the player sits
 * upstream of it, so a NAT forward to the deep layer behind it is visible — and
 * that forward lives on the gateway's journal, not the client's static world, so
 * its ports can't be read locally the way the edge `.1` or a sibling's are. Only a
 * SINGLE-IP scan routes to the resolver; a range still just lists the host, and the
 * edge `.1` stays the client-side `sameLAN` scan.
 */
describe('nmap — own-LAN inner-gateway scan (5b.1b-i)', () => {
  const ESSID = 'BEAN-THERE-WIFI';
  const lan = generateHomeLan(ESSID);

  const innerGatewayOf = (essid: string): LanHost => {
    const gateway = generateHomeLan(essid).hosts.find(
      (host) => host.kind === 'router' && Number(host.ip.split('.')[3]) !== 1,
    );
    if (gateway === undefined) throw new Error('no inner gateway on LAN');
    return gateway;
  };
  const INNER = innerGatewayOf(ESSID);

  const envWithInnerGateway = (
    resolveInnerGateway: ScanApi['resolveInnerGateway'],
    record: ScanApi['record'] = async () => undefined,
  ) =>
    mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkViewFromConnectivity(onlineConnectivity(ESSID)),
      scan: mockScanApi({ resolveInnerGateway, record }),
    });

  it('resolves a single-IP scan of an inner gateway server-side, rendering its own port plus a forward', async () => {
    const resolveInnerGateway = vi.fn(async () => ({
      found: true,
      ports: [
        { port: 22, service: 'ssh' },
        { port: 2222, service: 'ssh' },
      ],
    }));

    const { text, exitCode } = await drain(
      await nmap.execute(envWithInnerGateway(resolveInnerGateway), [INNER.ip], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(resolveInnerGateway).toHaveBeenCalledWith(ESSID, INNER.ip, mockSession().machineId);
    // Exact output (the inner-gateway scan is a deterministic server round-trip — no
    // host list), so the report lines, the port table, AND their spacing are pinned.
    expect(text).toBe(
      [
        `Starting Nmap scan — ${INNER.ip}`,
        '',
        `Nmap scan report for ${INNER.hostname} (${INNER.ip})`,
        'Host is up.',
        '',
        'PORT     STATE SERVICE',
        '22/tcp   open  ssh',
        '2222/tcp open  EtherNetIP-1',
        '',
        'Nmap done — 1 host up',
      ].join('\n'),
    );
  });

  it('lists an inner gateway forward beside its own port in ascending order', async () => {
    const resolveInnerGateway = vi.fn(async () => ({
      found: true,
      ports: [
        { port: 2222, service: 'ssh' },
        { port: 22, service: 'ssh' },
      ],
    }));

    const { text } = await drain(
      await nmap.execute(envWithInnerGateway(resolveInnerGateway), [INNER.ip], new Map()),
    );

    const listed = text.split('\n').filter((line) => /^\d+\/tcp/.test(line));
    expect(listed.map((line) => line.split('/')[0])).toEqual(['22', '2222']);
  });

  const switchOf = (essid: string): LanHost => {
    const device = generateHomeLan(essid).hosts.find((host) => host.kind === 'switch');
    if (device === undefined) throw new Error('no switch on LAN');
    return device;
  };
  const SWITCH = switchOf(ESSID);

  it('resolves a single-IP scan of a SWITCH server-side too — it routes like an inner gateway', async () => {
    // A switch is the second inner-gateway device type, so a single-IP scan of it
    // takes the same upstream server round-trip. It forwards nothing, so the server
    // resolves only its own sshd:22 (dark downstream) — no extra forwarded port.
    const resolveInnerGateway = vi.fn(async () => ({
      found: true,
      ports: [{ port: 22, service: 'ssh' }],
    }));

    const { text, exitCode } = await drain(
      await nmap.execute(envWithInnerGateway(resolveInnerGateway), [SWITCH.ip], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(resolveInnerGateway).toHaveBeenCalledWith(ESSID, SWITCH.ip, mockSession().machineId);
    expect(text).toContain(`Nmap scan report for ${SWITCH.hostname} (${SWITCH.ip})`);
    expect(text).toContain('22/tcp   open  ssh');
  });

  it('reports the inner gateway down when the server resolves nothing (e.g. bricked)', async () => {
    const resolveInnerGateway = vi.fn(async () => ({ found: false, ports: [] }));

    const { text, exitCode } = await drain(
      await nmap.execute(envWithInnerGateway(resolveInnerGateway), [INNER.ip], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(text).toBe(
      [
        `Starting Nmap scan — ${INNER.ip}`,
        '',
        'Host seems down.',
        '',
        'Nmap done — 0 hosts up',
      ].join('\n'),
    );
    expect(text).not.toContain('Host is up.');
  });

  it('asks about the edge .1 router as the access point box, never as an inner gateway', async () => {
    const resolveInnerGateway = vi.fn(async () => ({ found: true, ports: [] }));
    const resolveSameLan = vi.fn(async (essid: string, target: string) =>
      seededHostScan(essid, target),
    );
    const env = mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkViewFromConnectivity(onlineConnectivity(ESSID)),
      scan: mockScanApi({ resolveInnerGateway, resolveSameLan }),
    });

    const { text } = await drain(await nmap.execute(env, [`${lan.subnet}.1`], new Map()));

    // The two gateways are scanned from different sides, so routing the edge through the
    // upstream resolver would answer it at the vantage where a NAT forward is visible —
    // handing an occupant the public exposure of every neighbour behind their own AP.
    expect(resolveInnerGateway).not.toHaveBeenCalled();
    expect(resolveSameLan).toHaveBeenCalledWith(ESSID, `${lan.subnet}.1`, mockSession().machineId);
    expect(text).toContain('22/tcp   open  ssh');
  });

  it('does NOT route a range covering the inner gateway through the resolver (a range lists hosts only)', async () => {
    const resolveInnerGateway = vi.fn(async () => ({ found: true, ports: [] }));

    await drain(
      await nmap.execute(envWithInnerGateway(resolveInnerGateway), [`${lan.subnet}.1-30`], new Map()),
    );

    expect(resolveInnerGateway).not.toHaveBeenCalled();
  });

  it('still fires the own-LAN scan record (kern.log trace) for an inner-gateway scan', async () => {
    const record = vi.fn(async () => undefined);
    const resolveInnerGateway = vi.fn(async () => ({
      found: true,
      ports: [{ port: 22, service: 'ssh' }],
    }));

    await drain(
      await nmap.execute(envWithInnerGateway(resolveInnerGateway, record), [INNER.ip], new Map()),
    );

    expect(record).toHaveBeenCalledWith({
      essid: ESSID,
      target: INNER.ip,
      callerMachineId: mockSession().machineId,
    });
  });
});

describe('nmap — own router (.1) sameLAN scan (5.1.4)', () => {
  // For PUBKEY + XFINITY-1234 the COSMETIC gateway (the old buildRemoteHostFs path)
  // rolls sshd on :2222, while the REAL router always runs sshd on :22 — so a .1
  // scan showing :22 (and not :2222) proves it resolves the router, not the gateway.
  const ROUTER_ESSID = 'XFINITY-1234';
  const routerSubnet = generateHomeLan(ROUTER_ESSID).subnet;
  const ROUTER_IP = `${routerSubnet}.1`;

  it('reports the real router’s own 22/tcp ssh, not the cosmetic gateway’s port', async () => {
    const { text, exitCode } = await drain(
      await nmap.execute(onlineEnv(ROUTER_ESSID), [ROUTER_IP], new Map()),
    );

    expect(exitCode).toBe(0);
    // The full report is pinned: the router runs sshd on :22 (its real seeded
    // service), NOT the :2222 the cosmetic gateway used to roll on this LAN — so a
    // 2222/tcp row appearing here would mean the old buildRemoteHostFs path leaked.
    expect(text).toBe(
      [
        `Starting Nmap scan — ${ROUTER_IP}`,
        '',
        // The gateway carries its ESSID-seeded name, not a generic "gateway".
        `Nmap scan report for ${seedApGatewayHostname(ROUTER_ESSID)} (${ROUTER_IP})`,
        'Host is up.',
        '',
        'PORT     STATE SERVICE',
        '22/tcp   open  ssh',
        // Every access-point gateway bears the agent, pinned rather than rolled.
        '161/udp  open  snmp',
        '',
        'Nmap done — 1 host up',
      ].join('\n'),
    );
  });
});

/**
 * Reachability-pivot: with an active shell on an inner gateway, the gateway's
 * downstream deep `/24` becomes scannable directly — no NAT forward needed,
 * because you are standing on the segment. The vantage is the active session's
 * machine: nmap scans the deep layer only when that session sits on an inner
 * gateway; from home, or from a box on the LAN that fronts nothing, it stays out of
 * range.
 * The deep hosts are deterministic NPCs, so this resolves CLIENT-side — no server
 * round-trip, unlike the upstream inner-gateway forward-scan above.
 */
describe('nmap — reachability-pivot from an inner gateway (5b.2)', () => {
  const ESSID = 'BEAN-THERE-WIFI';
  const lan = generateHomeLan(ESSID);
  const findHost = (predicate: (host: LanHost) => boolean): LanHost => {
    const host = lan.hosts.find(predicate);
    if (host === undefined) throw new Error('host not found on golden LAN');
    return host;
  };
  const octetOf = (host: LanHost): number => Number(host.ip.split('.')[3]);

  const INNER = findHost((host) => host.kind === 'router' && octetOf(host) !== 1);
  const EDGE = findHost((host) => host.kind === 'router' && octetOf(host) === 1);
  const SIBLING = findHost((host) => host.kind === 'machine');
  const SWITCH = findHost((host) => host.kind === 'switch');

  const idOf = (host: LanHost): string => machineIdForLanHost(host, ESSID);
  const DEEP = generateDeepLayer(ESSID, { machineId: idOf(INNER), kind: 'router' });
  // The switch fronts its OWN deep layer (keyed by its machine_id), disjoint from the router's.
  const SWITCH_DEEP = generateDeepLayer(ESSID, { machineId: idOf(SWITCH), kind: 'switch' });
  const deepHostOctet = octetOf(DEEP.host);
  // An address with no host on it — distinct from BOTH the NPC and the child gateway.
  const deepChildOctet = DEEP.childGateway ? octetOf(DEEP.childGateway) : -1;
  const deepDownOctet = [2, 3, 4, 5].find(
    (octet) => octet !== deepHostOctet && octet !== deepChildOctet,
  );
  const deepDownIp = `${DEEP.subnet}.${deepDownOctet ?? 2}`;

  /** Online on the home ESSID with the active session sitting on `machineId`. An
   *  optional `fs` stands in for that machine's journal-replayed tree — a switch
   *  pivot reads its live `/etc/switch/acl.conf` from here. */
  const vantageEnv = (
    machineId: string,
    opts: {
      readonly record?: ScanApi['record'];
      readonly resolveDownHosts?: ScanApi['resolveDownHosts'];
      readonly fs?: Directory;
    } = {},
  ) =>
    mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkViewFromConnectivity(onlineConnectivity(ESSID)),
      session: mockSession({ machineId: asMachineId(machineId), essid: ESSID, kind: 'ssh' }),
      scan: mockScanApi({
        ...(opts.record ? { record: opts.record } : {}),
        ...(opts.resolveDownHosts ? { resolveDownHosts: opts.resolveDownHosts } : {}),
      }),
      ...(opts.fs ? { fs: mockFsViewFromTree(opts.fs) } : {}),
    });

  /** A switch session's filesystem whose `/etc/switch/acl.conf` denies the given
   *  ports — the slice of the journal-replayed switch tree the pivot scan reads. */
  const switchFsDenying = (...ports: readonly number[]): Directory =>
    buildDirectory({
      etc: buildDirectory({
        switch: buildDirectory({
          'acl.conf': buildFile(ports.map((port) => `deny ${port}`).join('\n')),
        }),
      }),
    });

  it('scans the downstream deep host directly when the shell is on the inner gateway', async () => {
    const { text, exitCode } = await drain(
      await nmap.execute(vantageEnv(idOf(INNER)), [DEEP.host.ip], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(text).toContain(`Nmap scan report for ${DEEP.host.hostname} (${DEEP.host.ip})`);
    expect(text).toContain('Host is up.');
    // The deep host is a reachable target by design — sshd:22 is forced on.
    expect(text).toContain('22/tcp   open  ssh');
    expect(text).toContain('Nmap done — 1 host up');
  });

  it('names the version behind a deep host port when -sV asks', async () => {
    // The pivot resolves and renders through its OWN call site rather than the home
    // path's, so the flag has to reach it there. The deep host's version comes off the
    // same manifest its forced sshd was matched against.
    const { text } = await drain(
      await nmap.execute(
        vantageEnv(idOf(INNER)),
        [DEEP.host.ip],
        new Map<string, string | true>([['-sV', true]]),
      ),
    );

    expect(text).toContain('22/tcp   open  ssh      OpenSSH 9.7.0');
  });

  it('lists the NPC AND the deeper child gateway in a range scan of the inner router’s deep /24', async () => {
    const child = DEEP.childGateway;
    expect(child).not.toBeNull();
    if (child === null) return;

    const { text, exitCode } = await drain(
      await nmap.execute(vantageEnv(idOf(INNER)), [`${DEEP.subnet}.1-254`], new Map()),
    );

    expect(exitCode).toBe(0);
    // The terminal NPC...
    expect(text).toContain(DEEP.host.ip);
    expect(text).toContain(DEEP.host.hostname);
    expect(text).toContain('machine');
    // ...and the child gateway — the door to the next layer down.
    expect(text).toContain(child.ip);
    expect(text).toContain(child.hostname);
    expect(text).toContain('router');
    expect(text).toContain('Nmap done — 2 hosts up');
  });

  it('leaves a box that can no longer boot out of a range scan of the deep layer', async () => {
    // Whether a deep box was bricked is on its journal, so the server says which are down,
    // asked once from the box the shell stands on.
    const resolveDownHosts = vi.fn(async () => [DEEP.host.ip]);

    const { text } = await drain(
      await nmap.execute(
        vantageEnv(idOf(INNER), { resolveDownHosts }),
        [`${DEEP.subnet}.1-254`],
        new Map(),
      ),
    );

    expect(text).not.toContain(DEEP.host.ip);
    expect(text).toContain('Nmap done — 1 hosts up');
    expect(resolveDownHosts).toHaveBeenCalledTimes(1);
    expect(resolveDownHosts).toHaveBeenCalledWith(ESSID, idOf(INNER));
  });

  it('calls a deep box that can no longer boot down when it is scanned on its own', async () => {
    const { text } = await drain(
      await nmap.execute(
        vantageEnv(idOf(INNER), { resolveDownHosts: async () => [DEEP.host.ip] }),
        [DEEP.host.ip],
        new Map(),
      ),
    );

    expect(text).toContain('Host seems down.');
    expect(text).toContain('Nmap done — 0 hosts up');
    expect(text).not.toContain('22/tcp');
  });

  it('scans the child gateway directly — a reachable router on :22', async () => {
    const child = DEEP.childGateway;
    expect(child).not.toBeNull();
    if (child === null) return;

    const { text, exitCode } = await drain(
      await nmap.execute(vantageEnv(idOf(INNER)), [child.ip], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(text).toContain(`Nmap scan report for ${child.hostname} (${child.ip})`);
    expect(text).toContain('Host is up.');
    expect(text).toContain('22/tcp   open  ssh');
    expect(text).toContain('Nmap done — 1 host up');
  });

  it('reports a deep-subnet address with no host as down', async () => {
    const { text, exitCode } = await drain(
      await nmap.execute(vantageEnv(idOf(INNER)), [deepDownIp], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(text).toContain('Host seems down.');
    expect(text).toContain('Nmap done — 0 hosts up');
    expect(text).not.toContain('Host is up.');
  });

  it('keeps the deep /24 out of range from home (no active hop)', async () => {
    // The default session sits on the player's own workstation, not a gateway.
    const result = await nmap.execute(
      mockCommandEnv({
        identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
        network: mockNetworkViewFromConnectivity(onlineConnectivity(ESSID)),
      }),
      [DEEP.host.ip],
      new Map(),
    );
    if (result.kind !== 'sync') throw new Error('expected sync result');

    expect(result.exitCode).toBe(1);
    expect(result.lines[0]?.content).toContain('out of range');
  });

  it('still scans the upstream home /24 from the gateway vantage (deep branch falls through)', async () => {
    const { text, exitCode } = await drain(
      await nmap.execute(vantageEnv(idOf(INNER)), [`${lan.subnet}.1-90`], new Map()),
    );

    expect(exitCode).toBe(0);
    // The home LAN is unchanged from this vantage: .1/.28/.74/.85/.87 all still list.
    expect(text).toContain(`${lan.subnet}.28`);
    expect(text).toContain(`${lan.subnet}.85`);
    expect(text).toContain('5 hosts up');
  });

  it('does NOT pivot from the edge .1 router — only an inner gateway exposes a deep layer', async () => {
    const result = await nmap.execute(vantageEnv(idOf(EDGE)), [DEEP.host.ip], new Map());
    if (result.kind !== 'sync') throw new Error('expected sync result');

    expect(result.exitCode).toBe(1);
    expect(result.lines[0]?.content).toContain('out of range');
  });

  it('does NOT pivot from an ordinary sibling host (not a gateway at all)', async () => {
    const result = await nmap.execute(vantageEnv(idOf(SIBLING)), [DEEP.host.ip], new Map());
    if (result.kind !== 'sync') throw new Error('expected sync result');

    expect(result.exitCode).toBe(1);
    expect(result.lines[0]?.content).toContain('out of range');
  });

  it('does NOT pivot a non-gateway session onto a deep /24 keyed off its OWN id', async () => {
    // The vantage keys the deep layer off the SESSION's machine_id, so the only thing
    // guarding against a non-gateway pivot is the gateway filter + the child-id match.
    // A sibling's own would-be deep host must stay out of range — only a real inner
    // gateway or a real deep child gateway is ever a pivot vantage.
    const siblingDeep = generateDeepLayer(ESSID, { machineId: idOf(SIBLING), kind: 'router' });

    const result = await nmap.execute(vantageEnv(idOf(SIBLING)), [siblingDeep.host.ip], new Map());
    if (result.kind !== 'sync') throw new Error('expected sync result');

    expect(result.exitCode).toBe(1);
    expect(result.lines[0]?.content).toContain('out of range');
  });

  it('pivots from a SWITCH onto its OWN deep /24 — a segment the router never fronts', async () => {
    const { text, exitCode } = await drain(
      await nmap.execute(vantageEnv(idOf(SWITCH)), [SWITCH_DEEP.host.ip], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(text).toContain(`Nmap scan report for ${SWITCH_DEEP.host.hostname} (${SWITCH_DEEP.host.ip})`);
    expect(text).toContain('Host is up.');
    // The deep host is a reachable target by design — sshd:22 is forced on — and the
    // switch's default ACL denies nothing on it, so :22 is open.
    expect(text).toContain('22/tcp   open  ssh');
    expect(text).toContain('Nmap done — 1 host up');
  });

  it('does NOT see the ROUTER’s deep /24 from a SWITCH vantage — disjoint segments', async () => {
    // A switch pivots to ITS layer (the next index), not the router's. The router's
    // deep host is on a different /24, so from the switch it is out of range.
    const result = await nmap.execute(vantageEnv(idOf(SWITCH)), [DEEP.host.ip], new Map());
    if (result.kind !== 'sync') throw new Error('expected sync result');

    expect(result.exitCode).toBe(1);
    expect(result.lines[0]?.content).toContain('out of range');
  });

  it('does NOT see the SWITCH’s deep /24 from a ROUTER vantage — disjoint segments', async () => {
    const result = await nmap.execute(vantageEnv(idOf(INNER)), [SWITCH_DEEP.host.ip], new Map());
    if (result.kind !== 'sync') throw new Error('expected sync result');

    expect(result.exitCode).toBe(1);
    expect(result.lines[0]?.content).toContain('out of range');
  });

  it('hides a deep port the switch ACL denies, and re-opens it when the deny line is gone', async () => {
    // The switch's `/etc/switch/acl.conf` filters its downstream: a denied port is
    // absent from the pivot scan even though the deep host runs it (sshd:22 is forced).
    const denied = await drain(
      await nmap.execute(
        vantageEnv(idOf(SWITCH), { fs: switchFsDenying(22) }),
        [SWITCH_DEEP.host.ip],
        new Map(),
      ),
    );

    expect(denied.text).toContain('Host is up.');
    expect(denied.text).not.toContain('22/tcp');

    // env.fs is the journal-replayed switch tree, so deleting the `deny 22` line (here:
    // an acl.conf that no longer lists it) re-opens the port on the next pivot scan.
    const opened = await drain(
      await nmap.execute(
        vantageEnv(idOf(SWITCH), { fs: switchFsDenying(8080) }),
        [SWITCH_DEEP.host.ip],
        new Map(),
      ),
    );

    expect(opened.text).toContain('22/tcp   open  ssh');
  });

  it('records the scan of the layer it fronts once, naming the gateway it runs from', async () => {
    const record = vi.fn(async () => undefined);

    await drain(await nmap.execute(vantageEnv(idOf(INNER), { record }), [DEEP.host.ip], new Map()));

    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith({
      essid: ESSID,
      target: DEEP.host.ip,
      callerMachineId: idOf(INNER),
    });
  });

  it('still renders the scan of the layer it fronts when the record rejects (best-effort)', async () => {
    const record = vi.fn(async () => {
      throw new Error('endpoint down');
    });

    const { text, exitCode } = await drain(
      await nmap.execute(vantageEnv(idOf(INNER), { record }), [DEEP.host.ip], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(text).toContain(`Nmap scan report for ${DEEP.host.hostname} (${DEEP.host.ip})`);
    expect(text).toContain('22/tcp   open  ssh');
  });
});

/**
 * Chain pivot to Layer 3: once the player reaches the L2 CHILD GATEWAY (the door
 * discovered in 5b.4a, entered via a NAT forward on the inner router), the session
 * sits on that deep gateway — and the layer behind IT becomes scannable the same way
 * the inner router's L2 was. The deep layer is keyed by the fronting gateway's
 * machine_id, so the child gateway fronts its own L3 segment; that L3 is TERMINAL
 * (no further child), the bound that keeps the chain finite. From any shallower
 * vantage the L3 /24 is out of range — strictly one layer down per hop.
 */
describe('nmap — chain pivot to L3 from a deep child gateway', () => {
  // A depth-2 network: the inner router hangs the L2 chain door, and the layer BEHIND that
  // door is terminal — which is the bound this suite is about.
  const ESSID = wifiPoolOf(RIDGEMONT).find((essid) => seedNetworkDepth(essid) === 2);
  if (ESSID === undefined) throw new Error('no network seeds a depth-2 chain');
  const lan = generateHomeLan(ESSID);
  const octetOf = (host: LanHost): number => Number(host.ip.split('.')[3]);
  const findHost = (predicate: (host: LanHost) => boolean): LanHost => {
    const host = lan.hosts.find(predicate);
    if (host === undefined) throw new Error('host not found on golden LAN');
    return host;
  };

  const INNER = findHost((host) => host.kind === 'router' && octetOf(host) !== 1);
  const INNER_ID = machineIdForLanHost(INNER, ESSID);

  // L2 behind the inner router, and the child gateway (the chain door) it hangs.
  const L2 = generateDeepLayer(ESSID, { machineId: INNER_ID, kind: 'router' });
  const CHILD = L2.childGateway;
  if (CHILD === null) throw new Error('the inner router deep layer hangs no child gateway');
  const CHILD_ID = computeDeepGatewayId(INNER_ID, octetOf(CHILD));

  // L3 hangs behind the child gateway, keyed by ITS id, and is TERMINAL (no L4 child).
  const L3 = generateDeepLayer(
    ESSID,
    { machineId: CHILD_ID, kind: 'router' },
    { hangsChild: false },
  );

  const vantageEnv = (machineId: string) =>
    mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkViewFromConnectivity(onlineConnectivity(ESSID)),
      session: mockSession({ machineId: asMachineId(machineId), essid: ESSID, kind: 'ssh' }),
    });

  it('lists the L3 terminal NPC — and nothing deeper — when the shell is on the L2 child gateway', async () => {
    const { text, exitCode } = await drain(
      await nmap.execute(vantageEnv(CHILD_ID), [`${L3.subnet}.1-254`], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(text).toContain(L3.host.ip);
    expect(text).toContain(L3.host.hostname);
    // Terminal: exactly one host (the NPC). A second router here would mean the chain
    // failed to stop — the depth bound is what makes this "1 hosts up".
    expect(text).toContain('Nmap done — 1 hosts up');
  });

  it('scans the L3 terminal NPC directly on :22 from the child-gateway vantage', async () => {
    const { text, exitCode } = await drain(
      await nmap.execute(vantageEnv(CHILD_ID), [L3.host.ip], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(text).toContain(`Nmap scan report for ${L3.host.hostname} (${L3.host.ip})`);
    expect(text).toContain('Host is up.');
    expect(text).toContain('22/tcp   open  ssh');
    expect(text).toContain('Nmap done — 1 host up');
  });

  it('keeps the L3 /24 out of range from the L1 inner-gateway vantage (one layer down per hop)', async () => {
    // From the inner gateway you scan L2, not L3 — L3 sits on a different /24, so it is
    // out of range until you stand on the child gateway.
    const result = await nmap.execute(vantageEnv(INNER_ID), [L3.host.ip], new Map());
    if (result.kind !== 'sync') throw new Error('expected sync result');

    expect(result.exitCode).toBe(1);
    expect(result.lines[0]?.content).toContain('out of range');
  });

  it('keeps the L3 /24 out of range from home (no pivot vantage)', async () => {
    const result = await nmap.execute(
      mockCommandEnv({
        identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
        network: mockNetworkViewFromConnectivity(onlineConnectivity(ESSID)),
      }),
      [L3.host.ip],
      new Map(),
    );
    if (result.kind !== 'sync') throw new Error('expected sync result');

    expect(result.exitCode).toBe(1);
    expect(result.lines[0]?.content).toContain('out of range');
  });
});

/**
 * Variable network depth: the chain length is seeded per NETWORK (`seedNetworkDepth`),
 * and a gateway at chain position P fronts a child-bearing layer only while P < depth.
 * So a shallow (depth-1) network's inner router fronts a single terminal layer, while a
 * deep (depth-3) one runs two nested child gateways — and a pivot scan reveals exactly
 * the layer the vantage's seeded position dictates, recovered by walking the chain.
 */
describe('nmap — variable network depth', () => {
  const octetOf = (host: LanHost): number => Number(host.ip.split('.')[3]);

  const innerRouterIdOf = (essid: string): string => {
    const host = generateHomeLan(essid).hosts.find(
      (candidate) => candidate.kind === 'router' && octetOf(candidate) !== 1,
    );
    if (host === undefined) throw new Error('no inner router on the generated LAN');
    return machineIdForLanHost(host, essid);
  };

  // Which networks these are is itself seeded, so search rather than hardcode: one whose
  // inner router fronts a single TERMINAL layer, and one whose WHOLE gateway chain is
  // routers three deep (a switch would cap it short).
  const DEPTH1_ESSID = wifiPoolOf(RIDGEMONT).find((essid) => seedNetworkDepth(essid) === 1);
  if (DEPTH1_ESSID === undefined) throw new Error('no network seeds a depth-1 chain');
  const DEPTH3_ESSID = wifiPoolOf(RIDGEMONT).find((essid) => {
    if (seedNetworkDepth(essid) !== 3) return false;
    const l2 = generateDeepLayer(essid, { machineId: innerRouterIdOf(essid), kind: 'router' })
      .childGateway;
    if (l2 === null || l2.kind !== 'router') return false;
    const l2Id = computeDeepGatewayId(innerRouterIdOf(essid), octetOf(l2));
    const l3 = generateDeepLayer(essid, { machineId: l2Id, kind: 'router' }).childGateway;
    return l3 !== null && l3.kind === 'router';
  });
  if (DEPTH3_ESSID === undefined) throw new Error('no network seeds an all-router depth-3 chain');

  const vantageEnv = (essid: string, machineId: string) =>
    mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex('a'.repeat(64)) }),
      network: mockNetworkViewFromConnectivity(onlineConnectivity(essid)),
      session: mockSession({ machineId: asMachineId(machineId), essid: essid, kind: 'ssh' }),
    });

  it('depth-1 network: the inner router fronts a TERMINAL layer — pivot-scan lists only the NPC, no child gateway', async () => {
    const innerId = innerRouterIdOf(DEPTH1_ESSID);
    const front = { machineId: innerId, kind: 'router' as const };
    // The NPC is depth-independent; the child gateway a depth-≥2 network WOULD hang must be
    // absent from a depth-1 scan — the layer stops here.
    const terminal = generateDeepLayer(DEPTH1_ESSID, front, { hangsChild: false });
    const wouldBeChild = generateDeepLayer(DEPTH1_ESSID, front, { hangsChild: true }).childGateway;
    if (wouldBeChild === null) throw new Error('expected a would-be child gateway to assert absence of');

    const { text, exitCode } = await drain(
      await nmap.execute(vantageEnv(DEPTH1_ESSID, innerId), [`${terminal.subnet}.1-254`], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(text).toContain(terminal.host.ip);
    expect(text).toContain('Nmap done — 1 hosts up');
    expect(text).not.toContain(wouldBeChild.ip);
  });

  it('depth-3 network: from the L2 child gateway, pivot-scan lists the L3 NPC AND a deeper L3 child gateway', async () => {
    const innerId = innerRouterIdOf(DEPTH3_ESSID);
    const l2 = generateDeepLayer(DEPTH3_ESSID, { machineId: innerId, kind: 'router' });
    const l2child = l2.childGateway;
    if (l2child === null) throw new Error('a depth-3 network must hang an L2 child gateway');
    const l2childId = computeDeepGatewayId(innerId, octetOf(l2child));
    const l3 = generateDeepLayer(DEPTH3_ESSID, { machineId: l2childId, kind: 'router' });
    const l3child = l3.childGateway;
    if (l3child === null) throw new Error('a depth-3 network must hang an L3 child gateway behind the L2 child');

    const { text, exitCode } = await drain(
      await nmap.execute(vantageEnv(DEPTH3_ESSID, l2childId), [`${l3.subnet}.1-254`], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(text).toContain(l3.host.ip);
    expect(text).toContain(l3child.ip);
    expect(text).toContain('Nmap done — 2 hosts up');
  });

  it('depth-3 network: the L3 child gateway (position 3) fronts a TERMINAL L4 — the chain walk recovers position 3', async () => {
    const innerId = innerRouterIdOf(DEPTH3_ESSID);
    const l2 = generateDeepLayer(DEPTH3_ESSID, { machineId: innerId, kind: 'router' });
    const l2child = l2.childGateway;
    if (l2child === null) throw new Error('a depth-3 network must hang an L2 child gateway');
    const l2childId = computeDeepGatewayId(innerId, octetOf(l2child));
    const l3 = generateDeepLayer(DEPTH3_ESSID, { machineId: l2childId, kind: 'router' });
    const l3child = l3.childGateway;
    if (l3child === null) throw new Error('a depth-3 network must hang an L3 child gateway');
    const l3childId = computeDeepGatewayId(l2childId, octetOf(l3child));
    const front = { machineId: l3childId, kind: 'router' as const };
    const l4 = generateDeepLayer(DEPTH3_ESSID, front, { hangsChild: false });
    const wouldBeL4Child = generateDeepLayer(DEPTH3_ESSID, front, { hangsChild: true }).childGateway;
    if (wouldBeL4Child === null) throw new Error('expected a would-be L4 child gateway to assert absence of');

    const { text, exitCode } = await drain(
      await nmap.execute(vantageEnv(DEPTH3_ESSID, l3childId), [`${l4.subnet}.1-254`], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(text).toContain(l4.host.ip);
    expect(text).toContain('Nmap done — 1 hosts up');
    expect(text).not.toContain(wouldBeL4Child.ip);
  });
});

/**
 * A deep gateway seeded as a SWITCH (5b.4d) is a chain leaf: it forwards nothing but
 * fronts its own deep /24. Rooted through a forward on its parent, it becomes a pivot
 * vantage like any gateway — but, being a switch, it ACL-filters its downstream. A port
 * its live /etc/switch/acl.conf denies is absent from the pivot scan, and deleting the
 * deny line re-opens it. Same mechanic as the L1 switch (5b.3b), one layer deeper —
 * proving the chain walk resolves a DEEP switch as a switch vantage, not a router.
 */
describe('nmap — pivot from a deep SWITCH child gateway, ACL-filtered', () => {
  const octetOf = (host: LanHost): number => Number(host.ip.split('.')[3]);

  const innerRouterIdOn = (essid: string): string | null => {
    const host = generateHomeLan(essid).hosts.find(
      (candidate) => candidate.kind === 'router' && octetOf(candidate) !== 1,
    );
    return host === undefined ? null : machineIdForLanHost(host, essid);
  };

  // A network whose inner router's first deep child seeds as a SWITCH (a chain leaf), so
  // the switch sits one layer down — reached + rooted through a forward. Which network
  // that is depends on the ESSID, so search for it rather than pinning one.
  const ESSID = wifiPoolOf(RIDGEMONT).find((essid) => {
    const innerId = innerRouterIdOn(essid);
    if (innerId === null || seedNetworkDepth(essid) < 2) return false;
    return (
      generateDeepLayer(essid, { machineId: innerId, kind: 'router' }, { hangsChild: true })
        .childGateway?.kind === 'switch'
    );
  });
  if (ESSID === undefined) throw new Error('no network hangs a switch child off its inner router');
  const INNER_ID = innerRouterIdOn(ESSID)!;
  const switchChild = generateDeepLayer(
    ESSID,
    { machineId: INNER_ID, kind: 'router' },
    { hangsChild: true },
  ).childGateway!;
  const SWITCH_ID = computeDeepGatewayId(INNER_ID, octetOf(switchChild));
  // The deep layer the switch itself fronts — its own /24, keyed by the switch's id.
  const SWITCH_DEEP = generateDeepLayer(ESSID, { machineId: SWITCH_ID, kind: 'switch' });

  const vantageEnv = (machineId: string, fs?: Directory) =>
    mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex('a'.repeat(64)) }),
      network: mockNetworkViewFromConnectivity(onlineConnectivity(ESSID)),
      session: mockSession({ machineId: asMachineId(machineId), essid: ESSID, kind: 'ssh' }),
      ...(fs ? { fs: mockFsViewFromTree(fs) } : {}),
    });

  const switchFsDenying = (...ports: readonly number[]): Directory =>
    buildDirectory({
      etc: buildDirectory({
        switch: buildDirectory({
          'acl.conf': buildFile(ports.map((port) => `deny ${port}`).join('\n')),
        }),
      }),
    });

  it('pivots from the deep switch onto its OWN deep /24 (a reachable NPC on :22)', async () => {
    const { text, exitCode } = await drain(
      await nmap.execute(vantageEnv(SWITCH_ID), [SWITCH_DEEP.host.ip], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(text).toContain(
      `Nmap scan report for ${SWITCH_DEEP.host.hostname} (${SWITCH_DEEP.host.ip})`,
    );
    expect(text).toContain('22/tcp   open  ssh');
    expect(text).toContain('Nmap done — 1 host up');
  });

  it('leaves a ROUTER vantage unfiltered — filtering is what a switch does instead of forwarding', async () => {
    // The very acl.conf that silences :22 below the switch means nothing one layer up. A
    // router forwards its downstream rather than filtering it, so the deny list is read only
    // when the vantage IS a switch — not whenever a tree happens to carry the file.
    const routerLayer = generateDeepLayer(ESSID, { machineId: INNER_ID, kind: 'router' });

    const { text, exitCode } = await drain(
      await nmap.execute(
        vantageEnv(INNER_ID, switchFsDenying(22)),
        [routerLayer.host.ip],
        new Map(),
      ),
    );

    expect(exitCode).toBe(0);
    expect(text).toContain('22/tcp   open  ssh');
  });

  it('hides a deep port the switch ACL denies, and re-opens it when the deny line is gone', async () => {
    const denied = await drain(
      await nmap.execute(
        vantageEnv(SWITCH_ID, switchFsDenying(22)),
        [SWITCH_DEEP.host.ip],
        new Map(),
      ),
    );

    expect(denied.text).toContain('Host is up.');
    expect(denied.text).not.toContain('22/tcp');

    // env.fs is the journal-replayed switch tree, so an acl.conf that no longer denies 22
    // (the player deleted the line via nano) re-opens the port on the next pivot scan.
    const opened = await drain(
      await nmap.execute(
        vantageEnv(SWITCH_ID, switchFsDenying(8080)),
        [SWITCH_DEEP.host.ip],
        new Map(),
      ),
    );

    expect(opened.text).toContain('22/tcp   open  ssh');
  });
});

/**
 * A player's own address is the one it holds a LEASE on — the address the join
 * issued and `wlan0` carries — not the one the pure derivation would have picked.
 * The two agree for every player whose preferred octet was free; they diverge for a
 * player the server relocated because someone else already held that octet. The
 * scan must follow the interface, or a relocated player watches an NPC answer at
 * their old address while their own box is nowhere on the LAN.
 */
describe('nmap — the player is listed at its leased address', () => {
  const ESSID = 'BEAN-THERE-WIFI';

  /** Every IPv4 the scan printed, as exact tokens — substring matching on an octet
   *  would let `.18` pass against a listed `.188`. */
  const ipsIn = (text: string): readonly string[] => text.match(/\d+\.\d+\.\d+\.\d+/g) ?? [];

  const octetOf = (ip: string): number => Number(ip.split('.')[3]);

  /** Online on `essid` at an address the SERVER issued, which the pure derivation
   *  would not have chosen — a relocated occupant. */
  const relocatedEnv = (leasedIp: string) => {
    const cold = buildColdStartConnectivity(PUBKEY);
    const wlan0 = cold.interfaces.get('wlan0');
    if (wlan0 === undefined || wlan0.kind !== 'wireless') throw new Error('no wlan0 in cold start');
    const connected = {
      ...wlan0,
      association: { essid: ESSID, bssid: 'AA:BB:CC:DD:EE:FF' },
      ipv4: leasedIp,
    };
    return mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkViewFromConnectivity({
        interfaces: new Map(cold.interfaces).set('wlan0', connected),
      }),
      workstationName: OWN_NAME,
    });
  };

  it('shows the player at the address wlan0 holds, with nothing left at the derived one', async () => {
    const derivedIp = assignHomeNetwork(PUBKEY, ESSID).localIp;
    const derivedOctet = Number(derivedIp.split('.')[3]);
    const leasedIp = `192.168.29.${derivedOctet === 254 ? 2 : derivedOctet + 1}`;

    const result = await drain(
      await nmap.execute(relocatedEnv(leasedIp), ['192.168.29.1-254'], new Map()),
    );

    const listed = ipsIn(result.text);
    expect(listed).toContain(leasedIp);
    // The derived octet is the hole the generator reserves, so once the player is no
    // longer pinned there NOTHING may answer at it — not a stale copy of the player,
    // and not an NPC that filled the vacancy.
    expect(listed).not.toContain(derivedIp);
    // Rows stay in ascending-octet order with the player spliced into place, not
    // appended after the hosts it sorts before.
    expect([...listed].sort((left, right) => octetOf(left) - octetOf(right))).toEqual(listed);
  });

  it('reports the network unreachable when wlan0 is associated but holds no address', async () => {
    const cold = buildColdStartConnectivity(PUBKEY);
    const wlan0 = cold.interfaces.get('wlan0');
    if (wlan0 === undefined || wlan0.kind !== 'wireless') throw new Error('no wlan0 in cold start');
    // Associated, but never addressed — the state a join that issued no lease leaves
    // behind. There is no own address to scan from and no subnet to scan.
    const unaddressed = {
      ...wlan0,
      association: { essid: ESSID, bssid: 'AA:BB:CC:DD:EE:FF' },
      ipv4: null,
    };
    // A wired interface carries an address, so the machine is ONLINE overall — the
    // refusal has to come from wlan0 holding no address, not from a blanket
    // offline check that would mask it.
    const eth0 = cold.interfaces.get('eth0');
    if (eth0 === undefined || eth0.kind === 'loopback') throw new Error('no eth0 in cold start');
    const env = mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkViewFromConnectivity({
        interfaces: new Map(cold.interfaces)
          .set('eth0', { ...eth0, ipv4: '10.0.0.5' })
          .set('wlan0', unaddressed),
      }),
    });

    const result = await nmap.execute(env, ['192.168.29.1-254'], new Map());

    if (result.kind !== 'sync') throw new Error('expected a sync error result');
    expect(result.exitCode).toBe(1);
    expect(result.lines[0]?.content).toContain('network is unreachable');
  });

  it('answers at the leased address itself when an NPC already generated there', async () => {
    // .30 is a generated sibling (`tablet-30`) on PUBKEY's LAN. A relocated player can
    // be leased it, because the generator only holds the DERIVED octet vacant.
    const contested = '192.168.29.30';

    const result = await drain(
      await nmap.execute(relocatedEnv(contested), ['192.168.29.1-254'], new Map()),
    );

    // The lease is the authority on who answers at an address, so the player takes it
    // and the NPC is gone — one host there, and it is ours.
    expect(ipsIn(result.text).filter((ip) => ip === contested)).toHaveLength(1);
    expect(result.text).toContain(OWN_NAME);
    expect(result.text).not.toContain('tablet-30');
  });
});

/**
 * `nmap -sV` — the version scan.
 *
 * The version is ALWAYS resolved; the flag decides only whether the column is printed.
 * The manifest a version comes from is externally readable already, so gating the
 * resolution would hide nothing a second scan would not hand over — and it would mean
 * two scan modes for the server to keep in step.
 *
 * This is the first flag `nmap` has ever taken, so the shape is being set here: the
 * flag is positional-agnostic and everything else is still the target.
 */
/**
 * `nmap -sV` — the version scan.
 *
 * The version is ALWAYS resolved; the flag decides only whether the column is printed.
 * The manifest a version comes from is externally readable already, so gating the
 * resolution would hide nothing a second scan would not hand over — and it would mean
 * two scan modes for the server to keep in step.
 *
 * The flag is DECLARED rather than parsed: the shell binds it before `execute` is
 * reached, which is what makes typing order the shell's problem and an unrecognised
 * flag an error nobody here has to write.
 */
describe('nmap -sV — the version scan', () => {
  const SELF_IP = '192.168.29.188';
  const PUBLIC_IP = '87.0.113.7';
  const VERSION_SCAN = new Map<string, string | true>([['-sV', true]]);

  /** An online env whose own box runs `pidfiles` and carries `packages` in its
   *  manifest — a box assembled the way a generated one is. */
  const ownBox = (
    pidfiles: Readonly<Record<string, string>>,
    packages: Readonly<Record<string, string>>,
  ) => {
    const tree = buildDirectory({
      var: buildDirectory({
        run: buildDirectory(
          Object.fromEntries(
            Object.entries(pidfiles).map(([name, content]) => [
              name,
              buildFile(content, { owner: 'root' }),
            ]),
          ),
        ),
        lib: buildDirectory({
          dpkg: buildDirectory({
            status: buildFile(
              formatDpkgStatus(
                Object.entries(packages).map(([pkg, version]) => buildEntry(pkg, version)),
              ),
              { owner: 'root' },
            ),
          }),
        }),
      }),
    });
    return mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkViewFromConnectivity(onlineConnectivity('BEAN-THERE-WIFI')),
      fs: mockFsViewFromTree(tree, { userType: 'user' }),
    });
  };

  const sshdBox = () => ownBox({ 'sshd.pid': 'sshd:port=22' }, { 'openssh-server': '9.7.0' });

  it('adds a VERSION column naming the software behind each port', async () => {
    const { text, exitCode } = await drain(
      await nmap.execute(sshdBox(), [SELF_IP], VERSION_SCAN),
    );

    expect(exitCode).toBe(0);
    expect(text).toContain('PORT     STATE SERVICE  VERSION');
    expect(text).toContain('22/tcp   open  ssh      OpenSSH 9.7.0');
  });

  it('names apache2 by its own release on a box that has nginx installed beside it', async () => {
    // The port is the web's either way; what answers on it is the program that is up.
    const box = ownBox({ 'apache2.pid': 'apache2:port=80' }, { nginx: '1.26.0', apache2: '2.4.62' });

    const { text } = await drain(await nmap.execute(box, [SELF_IP], VERSION_SCAN));

    expect(text).toContain('80/tcp   open  http     Apache/2.4.62');
  });

  it('prints exactly the three columns it always has when the flag is absent', async () => {
    // The flag is the whole difference. A scan that started volunteering versions would
    // hand every player recon they never asked for and make `-sV` mean nothing.
    const { text } = await drain(await nmap.execute(sshdBox(), [SELF_IP], new Map()));

    expect(text).toContain('PORT     STATE SERVICE');
    expect(text).not.toContain('VERSION');
    expect(text).toContain('22/tcp   open  ssh');
    expect(text).not.toContain('OpenSSH');
  });

  it('is a flag the shell knows, on either side of the target', async () => {
    // Declared rather than parsed, which is the difference between the shell binding it
    // and the shell rejecting it as an unrecognised option. Both orders bind, because
    // ordering is the binder's job and a player who types the target first is not wrong.
    for (const typed of [
      ['-sV', SELF_IP],
      [SELF_IP, '-sV'],
    ]) {
      const bound = bindFlags(typed, nmap.flags ?? {});

      expect(bound).toEqual({
        ok: true,
        positional: [SELF_IP],
        flags: new Map([['-sV', true]]),
      });
    }
  });

  it('leaves the VERSION cell empty for a port nothing can answer for', async () => {
    // A planted backdoor is not a package. The blank cell is the finding: a port that
    // is open, reachable, and belongs to no software the box admits to installing.
    const env = ownBox(
      {
        'sshd.pid': 'sshd:port=22',
        'nc-4444.pid': 'nc:port=4444,user=mallory,userType=root',
      },
      { 'openssh-server': '9.7.0' },
    );

    const { text } = await drain(await nmap.execute(env, [SELF_IP], VERSION_SCAN));

    expect(text).toContain('22/tcp   open  ssh      OpenSSH 9.7.0');
    // No trailing run of spaces where the version would have gone.
    expect(text).toContain('\n4444/tcp open  unknown\n');
  });

  it('reports the version a CROSS-PLAYER scan resolved, not one it derived locally', async () => {
    // The whole reason the field is on the wire. Another player's box cannot be
    // regenerated here, so a version this side invented would describe a box that does
    // not exist — the same rule the ports themselves already follow.
    const resolvePublic = vi.fn(async () => ({
      found: true,
      ports: [{ port: 2222, service: 'ssh', version: 'OpenSSH 8.1.0' }],
    }));
    const env = mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkViewFromConnectivity(onlineConnectivity('BEAN-THERE-WIFI')),
      scan: mockScanApi({ resolvePublic }),
    });

    const { text } = await drain(await nmap.execute(env, [PUBLIC_IP], VERSION_SCAN));

    expect(text).toContain('PORT     STATE SERVICE  VERSION');
    expect(text).toContain('2222/tcp open  ssh      OpenSSH 8.1.0');
  });

  it('documents -sV in the manual, so a player can find the scan at all', () => {
    // Nothing in the three-column output hints that a fourth column exists, so the man
    // page is the only place the flag is discoverable. A flag nobody can find is a
    // mechanic nobody has.
    expect(nmap.manual?.synopsis).toContain('-sV');
    expect(nmap.manual?.description).toContain('-sV');
    // Its own ARGUMENTS row and a worked EXAMPLE, not just a mention in the prose: those
    // are the two places the man page renderer puts a flag where a reader looks for one.
    expect(nmap.manual?.arguments?.map((entry) => entry.name)).toContain('-sV');
    expect(nmap.manual?.examples?.map((entry) => entry.command)).toContain(
      'nmap -sV 192.168.1.5',
    );
  });

  const DAY_MS = 86_400_000;
  /** The day `openssh-server` publishes its first CVE in this world. */
  const SSH_PUBLISHES_ON = 8;

  /** The same box, standing on a chosen day of the world. Every other test in this
   *  file runs on the env factory's default 1970 clock — before the world began — so
   *  they all scan a world in which nothing has been discovered yet, which is what
   *  keeps them about the thing they were written for. */
  const sshdBoxOn = (gameDay: number): CommandEnv => ({
    ...sshdBox(),
    now: () => asEpochMs(WORLD_EPOCH + gameDay * DAY_MS),
  });

  it('names the CVE and severity live against the version each port is running', async () => {
    const { text } = await drain(
      await nmap.execute(sshdBoxOn(SSH_PUBLISHES_ON), [SELF_IP], VERSION_SCAN),
    );

    expect(text).toContain('PORT     STATE SERVICE  VERSION         CVE               SEVERITY');
    expect(text).toContain('22/tcp   open  ssh      OpenSSH 9.7.0   CVE-2026-0149031  medium');
  });

  it('says nothing about what firing that CVE would get you', async () => {
    // Severity forecasts the privilege; only firing reveals the capability. Both halves
    // are derivable from the same package and day — the effect and the tier are computed
    // right here — and the scan carries neither, because a scan that did would turn the
    // exploit from an act into a confirmation of what the player had already read.
    const granted = exploitOutcome('openssh-server', '9.7.0', SSH_PUBLISHES_ON);
    if (granted === undefined) throw new Error('this world stopped publishing the hole');

    const { text } = await drain(
      await nmap.execute(sshdBoxOn(SSH_PUBLISHES_ON), [SELF_IP], VERSION_SCAN),
    );

    // Whole lines, not substrings: a sixth column appended after SEVERITY would still
    // satisfy a `toContain` of the five that came before it.
    const lines = text.split('\n');
    const header = lines.findIndex((line) => line.startsWith('PORT'));
    expect(lines[header]).toBe(
      'PORT     STATE SERVICE  VERSION         CVE               SEVERITY',
    );
    expect(lines[header + 1]).toBe(
      '22/tcp   open  ssh      OpenSSH 9.7.0   CVE-2026-0149031  medium',
    );
    expect(text).not.toContain(granted.effect);
    expect(text).not.toContain(granted.tier);
  });

  it('leaves both cells empty while the package is still inside its safe window', async () => {
    // The version is public from the first day; the hole is not, because it does not
    // exist yet. A scan that leaked tomorrow's CVE would let a player line up an attack
    // on a box nobody could yet defend.
    const { text } = await drain(
      await nmap.execute(sshdBoxOn(SSH_PUBLISHES_ON - 1), [SELF_IP], VERSION_SCAN),
    );

    expect(text).toContain('22/tcp   open  ssh      OpenSSH 9.7.0');
    // The row STOPS at the version rather than trailing the empty columns' padding.
    expect(text).not.toContain('OpenSSH 9.7.0 ');
  });

  it('reports no vulnerability for a port nothing can even name', async () => {
    // A planted backdoor is not a package, so there is no version for a CVE to be keyed
    // on. Its row ends at `unknown` even while the box's real daemon carries one.
    const env: CommandEnv = {
      ...ownBox(
        {
          'sshd.pid': 'sshd:port=22',
          'nc-4444.pid': 'nc:port=4444,user=mallory,userType=root',
        },
        { 'openssh-server': '9.7.0' },
      ),
      now: () => asEpochMs(WORLD_EPOCH + SSH_PUBLISHES_ON * DAY_MS),
    };

    const { text } = await drain(await nmap.execute(env, [SELF_IP], VERSION_SCAN));

    expect(text).toContain('22/tcp   open  ssh      OpenSSH 9.7.0   CVE-2026-0149031  medium');
    expect(text).toContain('\n4444/tcp open  unknown\n');
  });

  it('says nothing about vulnerabilities without the flag, however live they are', async () => {
    const { text } = await drain(
      await nmap.execute(sshdBoxOn(SSH_PUBLISHES_ON), [SELF_IP], new Map()),
    );

    expect(text).toContain('PORT     STATE SERVICE');
    expect(text).not.toContain('SEVERITY');
    expect(text).not.toContain('CVE-2026');
  });

  it('reports the CVE a CROSS-PLAYER scan resolved, not one it derived locally', async () => {
    // Another player's box cannot be regenerated here, and the wire carries the RENDERED
    // version — so there is nothing this side could key a CVE off even if it tried. The
    // server resolves it from that box's own manifest and sends it.
    const resolvePublic = vi.fn(async () => ({
      found: true,
      ports: [
        {
          port: 2222,
          service: 'ssh',
          version: 'OpenSSH 8.1.0',
          cve: 'CVE-2026-0100777',
          severity: 'critical' as const,
        },
      ],
    }));
    const env = mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkViewFromConnectivity(onlineConnectivity('BEAN-THERE-WIFI')),
      scan: mockScanApi({ resolvePublic }),
    });

    const { text } = await drain(await nmap.execute(env, [PUBLIC_IP], VERSION_SCAN));

    expect(text).toContain('2222/tcp open  ssh      OpenSSH 8.1.0   CVE-2026-0100777  critical');
  });

  it('is not a target: the flag alone leaves nothing to scan', async () => {
    const result = await nmap.execute(sshdBox(), [], VERSION_SCAN);
    if (result.kind !== 'sync') throw new Error('expected sync result');

    expect(result.exitCode).toBe(1);
    expect(result.lines[0]?.content).toContain('usage');
  });
});

/**
 * A single-host scan of an NPC sibling on the player's own LAN resolves SERVER-side.
 *
 * The seeded tree a client can rebuild for itself is the box the world SHIPPED, and the
 * journal holding everything anyone has since done to it lives on the server — so a
 * client-resolved scan described a machine that stopped existing at the first write to
 * it. Only a single address routes here: a range prints no port table at all, so a range
 * has no journal to want, and the player's OWN box is read from the live filesystem its
 * shell is standing on, which shows a daemon started this second.
 */
describe('nmap — the boxes the access point owns resolve server-side', () => {
  const ESSID = 'BEAN-THERE-WIFI';
  const SELF_IP = '192.168.29.188';

  /** The access point's own gateway. Shared by every occupant of the ESSID, so what any
   *  of them writes to it is what all of them scan. */
  const gatewayIp = (): string => `${generateHomeLan(ESSID).subnet}.1`;

  const siblingIp = (): string => {
    const host = generateHomeLan(ESSID).hosts.find(
      (candidate) => candidate.kind === 'machine' && candidate.ip !== SELF_IP,
    );
    if (host === undefined) throw new Error('expected a generated sibling on the LAN');
    return host.ip;
  };

  /** An online env running sshd on :9999 — a live process no seed rolls, so a port table
   *  holding it can only have come off the player's OWN filesystem. */
  const envWithScan = (over: Parameters<typeof mockScanApi>[0]) =>
    mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkViewFromConnectivity(onlineConnectivity(ESSID)),
      fs: mockFsViewFromTree(
        buildDirectory({
          var: buildDirectory({
            run: buildDirectory({ 'sshd.pid': buildFile('sshd:port=9999', { owner: 'root' }) }),
          }),
        }),
        { userType: 'user' },
      ),
      scan: mockScanApi(over),
    });

  it('renders what the server answered for a sibling, not what the seed rolls', async () => {
    // A door no generated box holds: if this row prints, the table came off the journal.
    const resolveSameLan = vi.fn(async () => ({
      found: true,
      ports: [{ port: 4444, service: 'unknown' }],
    }));
    const target = siblingIp();

    const { text } = await drain(
      await nmap.execute(envWithScan({ resolveSameLan }), [target], new Map()),
    );

    expect(resolveSameLan).toHaveBeenCalledWith(ESSID, target, mockSession().machineId);
    expect(text).toContain('4444/tcp open  krb524');
    expect(text).toContain('Host is up.');
  });

  it('reports a sibling the server says is down as down', async () => {
    const resolveSameLan = vi.fn(async () => ({ found: false, ports: [] }));

    const { text } = await drain(
      await nmap.execute(envWithScan({ resolveSameLan }), [siblingIp()], new Map()),
    );

    expect(text).toContain('Host seems down.');
    expect(text).toContain('0 hosts up');
  });

  it('costs the player’s OWN address no round trip at all', async () => {
    const resolveSameLan = vi.fn(async () => ({ found: true, ports: [] }));

    const { text } = await drain(
      await nmap.execute(envWithScan({ resolveSameLan }), [SELF_IP], new Map()),
    );

    // Asserted as a REQUEST that never happens, not as a line that never prints: a
    // routing branch made unconditional would change no output, only how chatty the
    // client is, and only this can see that.
    expect(resolveSameLan).not.toHaveBeenCalled();
    expect(text).toContain('9999/tcp open  unknown');
  });

  it('asks nothing for a RANGE scan — a range prints no port table to want one for', async () => {
    const resolveSameLan = vi.fn(async () => ({ found: true, ports: [] }));

    const { text } = await drain(
      await nmap.execute(envWithScan({ resolveSameLan }), ['192.168.29.1-254'], new Map()),
    );

    expect(resolveSameLan).not.toHaveBeenCalled();
    expect(text).not.toContain('PORT');
  });

  it('leaves the host listed with no port table when the round trip fails', async () => {
    // `null` is "we could not ask" — deliberately not host-down. The host list has
    // already placed this box on the LAN, so calling it down would blame a live
    // neighbour for our own outage; and falling back to the seeded read would be the
    // very lie this path exists to end, told silently.
    const resolveSameLan = vi.fn(async () => null);

    const { text } = await drain(
      await nmap.execute(envWithScan({ resolveSameLan }), [siblingIp()], new Map()),
    );

    expect(text).toContain('Host is up.');
    expect(text).toContain('1 host up');
    expect(text).not.toContain('PORT');
  });

  it('asks the server about the access point gateway too', async () => {
    // A door no seed rolls onto a gateway: if this row prints, the table came off the
    // journal the server replayed, not off a tree this client rebuilt for itself.
    const resolveSameLan = vi.fn(async () => ({
      found: true,
      ports: [{ port: 4444, service: 'unknown' }],
    }));

    const { text } = await drain(
      await nmap.execute(envWithScan({ resolveSameLan }), [gatewayIp()], new Map()),
    );

    expect(resolveSameLan).toHaveBeenCalledWith(ESSID, gatewayIp(), mockSession().machineId);
    expect(text).toContain('4444/tcp open  krb524');
  });

  it('leaves the gateway with no port table when the round trip fails', async () => {
    const resolveSameLan = vi.fn(async () => null);

    const { text } = await drain(
      await nmap.execute(envWithScan({ resolveSameLan }), [gatewayIp()], new Map()),
    );

    // The seeded gateway tree is no longer a fallback: it is the very answer that
    // disagreed with the filters and forwards written to this box, and told silently.
    expect(text).toContain('Host is up.');
    expect(text).not.toContain('PORT');
  });

  it('reports a gateway the server says is down as down', async () => {
    const resolveSameLan = vi.fn(async () => ({ found: false, ports: [] }));

    const { text } = await drain(
      await nmap.execute(envWithScan({ resolveSameLan }), [gatewayIp()], new Map()),
    );

    expect(text).toContain('Host seems down.');
  });
});

/**
 * A shell on a box is a place to stand. A scan typed into it sweeps that box's network,
 * whatever the player's own WiFi card is doing, and every request it makes names the box
 * so the server answers for that network and traces the scan to it.
 */
describe('nmap — from a shell on a hop', () => {
  const HOME = 'BEAN-THERE-WIFI';
  const HOP_NET = 'RIDGEMONT-OFFICE';
  const hopLan = generateHomeLan(HOP_NET);
  const homeLan = generateHomeLan(HOME);
  if (hopLan.subnet === homeLan.subnet) throw new Error('fixture needs two different subnets');
  const hopHost = hopLan.hosts.find((host) => host.kind === 'machine');
  if (hopHost === undefined) throw new Error('expected an ordinary host on the hop LAN');
  const HOP_MACHINE = asMachineId(machineIdForLanHost(hopHost, HOP_NET));

  const hopEnv = (
    scan: Partial<ScanApi> = {},
    network = mockNetworkViewFromConnectivity(onlineConnectivity(HOME)),
  ) =>
    mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network,
      workstationName: OWN_NAME,
      session: mockSession({ machineId: HOP_MACHINE, essid: HOP_NET, kind: 'ssh' }),
      scan: mockScanApi({
        resolveSameLan: async (scanned, target) => seededHostScan(scanned, target),
        ...scan,
      }),
    });

  it("sweeps the hop's LAN, not the player's home LAN", async () => {
    const { text } = await drain(
      await nmap.execute(hopEnv(), [`${hopLan.subnet}.1-254`], new Map()),
    );

    for (const host of hopLan.hosts) expect(text).toContain(host.ip);
    expect(text).not.toContain(homeLan.subnet);
    expect(text).toContain(`Nmap done — ${hopLan.hosts.length} hosts up`);
  });

  it("does not list the player's own box, which is not on the hop's LAN", async () => {
    const { text } = await drain(
      await nmap.execute(hopEnv(), [`${hopLan.subnet}.1-254`], new Map()),
    );

    expect(text).not.toContain(OWN_NAME);
  });

  it("refuses the home subnet as out of range, naming the hop's network", async () => {
    const result = await nmap.execute(hopEnv(), [`${homeLan.subnet}.1-254`], new Map());
    if (result.kind !== 'sync') throw new Error('expected sync result');

    expect(result.exitCode).toBe(1);
    expect(result.lines.map((line) => line.content)).toEqual([
      `nmap: ${homeLan.subnet}.1-254: out of range — you can only scan the network you are on (${hopLan.subnet}.0/24)`,
    ]);
  });

  it("scans from the hop though the player's own card is on no network", async () => {
    const offline = mockNetworkView({ isOnline: () => false, interfaces: () => [] });

    const { text } = await drain(
      await nmap.execute(hopEnv({}, offline), [`${hopLan.subnet}.1-254`], new Map()),
    );

    expect(text).toContain(`Nmap done — ${hopLan.hosts.length} hosts up`);
  });

  it('records the scan against the hop network, naming the hop', async () => {
    const record = vi.fn(async () => undefined);
    const target = `${hopLan.subnet}.1-254`;

    await drain(await nmap.execute(hopEnv({ record }), [target], new Map()));

    expect(record).toHaveBeenCalledWith({ essid: HOP_NET, target, callerMachineId: HOP_MACHINE });
  });

  it("asks for the hop network's players from the hop", async () => {
    const resolveOccupants = vi.fn(async () => []);

    await drain(
      await nmap.execute(hopEnv({ resolveOccupants }), [`${hopLan.subnet}.1-254`], new Map()),
    );

    expect(resolveOccupants).toHaveBeenCalledWith(HOP_NET, HOP_MACHINE);
  });

  it("reads the hop's own address the way the server reads any box on its LAN", async () => {
    const resolveSameLan = vi.fn<ScanApi['resolveSameLan']>(async (scanned, target) =>
      seededHostScan(scanned, target),
    );

    await drain(await nmap.execute(hopEnv({ resolveSameLan }), [hopHost.ip], new Map()));

    expect(resolveSameLan).toHaveBeenCalledWith(HOP_NET, hopHost.ip, HOP_MACHINE);
  });

  it("probes a fellow player's box on the hop network from the hop", async () => {
    const neighbourIp = `${hopLan.subnet}.250`;
    const resolveOccupant = vi.fn<ScanApi['resolveOccupant']>(async () => ({
      found: true,
      ports: [],
    }));
    const env = hopEnv({
      resolveOccupants: async () => [
        { workstation_machine_id: 'ws-neighbour', localIp: neighbourIp, machineName: 'nbr' },
      ],
      resolveOccupant,
    });

    await drain(await nmap.execute(env, [neighbourIp], new Map()));

    expect(resolveOccupant).toHaveBeenCalledWith(HOP_NET, neighbourIp, HOP_MACHINE);
  });

  it('asks the server about an inner gateway on the hop network from the hop', async () => {
    const inner = hopLan.hosts.find(
      (host) => (host.kind === 'router' || host.kind === 'switch') && !host.ip.endsWith('.1'),
    );
    const resolveInnerGateway = vi.fn<ScanApi['resolveInnerGateway']>(async () => ({
      found: true,
      ports: [],
    }));
    if (inner === undefined) return;

    await drain(await nmap.execute(hopEnv({ resolveInnerGateway }), [inner.ip], new Map()));

    expect(resolveInnerGateway).toHaveBeenCalledWith(HOP_NET, inner.ip, HOP_MACHINE);
  });

  it('tells the player, in the manual, that a scan runs from the box the shell is on', () => {
    expect(nmap.manual?.description).toContain('the network you are on');
    expect(nmap.manual?.description).toContain('a shell on another box');
    expect(nmap.manual?.description).not.toContain('your own network');
  });

  it('scans a public address from the hop, naming the hop', async () => {
    const resolvePublic = vi.fn<ScanApi['resolvePublic']>(async () => ({
      found: false,
      ports: [],
    }));

    await drain(await nmap.execute(hopEnv({ resolvePublic }), ['87.0.113.7'], new Map()));

    expect(resolvePublic).toHaveBeenCalledWith('87.0.113.7', HOP_MACHINE);
  });
});

/**
 * A box on a deep layer stands on that layer: its neighbours there are scannable, and
 * so is every network above it, out through the gateway it hangs behind. A gateway on a
 * deep layer reaches the layer it sits on as well as the one it fronts. Every scan is
 * recorded the one way, naming the box it runs from; the server works out the rest.
 */
describe('nmap — from a box on a deep layer', () => {
  const ESSID = 'BEAN-THERE-WIFI';
  const lan = generateHomeLan(ESSID);
  // Three gateways deep: an inner router on the LAN, a deep router behind it, and a
  // second deep router behind that.
  const [inner, middle] = chainLinks(ESSID);
  if (inner === undefined || middle === undefined) throw new Error('chain too short');
  const layerOf = (link: ChainLink) =>
    generateDeepLayer(
      ESSID,
      { machineId: link.machineId, kind: link.host.kind },
      { hangsChild: link.hangsChild },
    );
  const LAYER = layerOf(inner);
  const DEEP_HOST_ID = hostMachineId(LAYER.host, ESSID);

  const shellOn = (machineId: string, record?: ScanApi['record']) =>
    mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkViewFromConnectivity(onlineConnectivity(ESSID)),
      session: mockSession({ machineId: asMachineId(machineId), essid: ESSID, kind: 'ssh' }),
      scan: mockScanApi(record === undefined ? {} : { record }),
    });

  it('lists the deep host’s neighbours on its own layer', async () => {
    const { text, exitCode } = await drain(
      await nmap.execute(shellOn(DEEP_HOST_ID), [`${LAYER.subnet}.1-254`], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(text).toContain(LAYER.host.ip);
    expect(text).toContain(middle.host.ip);
    expect(text).toContain('Nmap done — 2 hosts up');
  });

  it('scans a host on the layer a deep gateway sits on', async () => {
    const { text, exitCode } = await drain(
      await nmap.execute(shellOn(middle.machineId), [LAYER.host.ip], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(text).toContain(`Nmap scan report for ${LAYER.host.hostname} (${LAYER.host.ip})`);
    expect(text).toContain('22/tcp   open  ssh');
  });

  it('still sweeps the LAN above from a deep host', async () => {
    const { text, exitCode } = await drain(
      await nmap.execute(shellOn(DEEP_HOST_ID), [`${lan.subnet}.1-254`], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(text).toContain(`${lan.subnet}.1`);
    expect(text).toContain(inner.host.ip);
  });

  it('names the deep host’s own layer when a target is out of range', async () => {
    const result = await nmap.execute(shellOn(DEEP_HOST_ID), ['172.16.0.5'], new Map());
    if (result.kind !== 'sync') throw new Error('expected sync result');

    expect(result.exitCode).toBe(1);
    expect(result.lines[0]?.content).toBe(
      `nmap: 172.16.0.5: out of range — you can only scan the network you are on (${LAYER.subnet}.0/24)`,
    );
  });

  it('records a scan of its layer naming the box it runs from', async () => {
    const record = vi.fn(async () => undefined);

    await drain(
      await nmap.execute(shellOn(DEEP_HOST_ID, record), [`${LAYER.subnet}.1-254`], new Map()),
    );

    expect(record).toHaveBeenCalledWith({
      essid: ESSID,
      target: `${LAYER.subnet}.1-254`,
      callerMachineId: DEEP_HOST_ID,
    });
  });
});
