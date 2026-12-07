import { describe, expect, it, vi } from 'vitest';
import { publisherIp } from '../generation/publisher.js';
import { ssh } from './ssh.js';
import {
  mockCommandEnv,
  mockFsViewFromTree,
  mockIdentity,
  mockNetworkView,
  mockNetworkViewFromConnectivity,
  mockScanApi,
  mockSession,
  mockSshApi,
} from '../../test/factories/commandEnv.js';
import { generateHomeLan, type LanHost } from '../generation/generateHomeLan.js';
import { buildRemoteHostFs } from '../generation/remoteHostFs.js';
import { hostMachineId } from '../generation/remoteHostId.js';
import { generateDeepLayer } from '../generation/generateDeepLayer.js';
import { chainLinks, type ChainLink } from '../generation/lanTopology.js';
import { resolveDeepScanHosts } from '../scan/deepScanHosts.js';
import { buildDirectory, buildFile } from '../../test/factories/filesystem.js';
import { computeInnerGatewayId, computeApGatewayId } from '../identity/router.js';
import { parsePidfilePort } from '../services/pidfile.js';
import { OWN_BOX, ownBoxEnv as ownBoxEnvFor, ownBoxTree } from '../../test/factories/ownBox.js';
import { applyPatches } from '../filesystem/applyPatches.js';
import { bindFlags } from '../shell/bindFlags.js';
import { testKeyPair } from '../../test/factories/sshKeys.js';
import type { DoorCredential } from '../sessions/doorAdmission.js';
import { assignHomeNetwork } from '../network/homeNetwork.js';
import { buildColdStartConnectivity, type ConnectivityState } from '../network/interfaces.js';
import { asAbsPath, asEpochMs, asMachineId, asPlayerKeyHex } from '../types.js';
import type { Directory } from '../filesystem/types.js';
import type {
  AuthLogEvent,
  CommandResult,
  InnerGatewayAuthParams,
  PublicAuthResult,
  PublicAuthParams,
  PublicScanResolution,
  RemoteAuthParams,
  RemoteAuthResult,
  SameLanAuthParams,
  ScanApi,
  Session,
} from './types.js';
import type { OccupantProjection } from '../network/resolveOccupants.js';

/**
 * `ssh user@host` — connect to a generated LAN host, authenticate the password
 * SERVER-side (the `env.ssh.authenticate` seam), and on success push the remote
 * session + move into its home. Reachability (host on the LAN? sshd on the asked
 * port?) is checked LOCALLY from the deterministic generated FS before prompting —
 * a down/closed host never asks for a password. Auth failures surface a realistic
 * message and push no session.
 */

const PUBKEY = 'a'.repeat(64);
const ESSID = 'BEAN-THERE-WIFI';
const NOW = 1700000000000;

/** wlan0 associated + addressed (online on `essid`), with the LAN IP the player
 *  would actually have been issued. */
const onlineConnectivity = (essid: string): ConnectivityState => {
  const cold = buildColdStartConnectivity(PUBKEY);
  const wlan0 = cold.interfaces.get('wlan0');
  if (wlan0 === undefined || wlan0.kind !== 'wireless') throw new Error('no wlan0');
  const { localIp } = assignHomeNetwork(PUBKEY, essid);
  const connected = { ...wlan0, association: { essid, bssid: 'AA:BB:CC:DD:EE:FF' }, ipv4: localIp };
  return { interfaces: new Map(cold.interfaces).set('wlan0', connected) };
};

const selfIp = assignHomeNetwork(PUBKEY, ESSID).localIp;

const sshdPort = (fs: Directory): number | null => {
  const varDir = fs.entries.get('var');
  if (varDir?.kind !== 'directory') return null;
  const run = varDir.entries.get('run');
  if (run?.kind !== 'directory') return null;
  const pid = run.entries.get('sshd.pid');
  return pid?.kind === 'file' ? parsePidfilePort(pid.content) : null;
};

/** Deterministic LAN MACHINE hosts: one running sshd on :22, and one running no
 *  ssh. Excludes the `.1` gateway — the router routes to its own journal-backed
 *  machine id (covered by its own test), not the generic-sibling path. */
const pickHosts = (): { sshHost: LanHost; noSshHost: LanHost } => {
  let sshHost: LanHost | undefined;
  let noSshHost: LanHost | undefined;
  for (const host of generateHomeLan(ESSID).hosts) {
    if (host.kind !== 'machine') continue;
    const port = sshdPort(buildRemoteHostFs(ESSID, host));
    if (port === 22 && sshHost === undefined) sshHost = host;
    if (port === null && noSshHost === undefined) noSshHost = host;
  }
  if (sshHost === undefined || noSshHost === undefined)
    throw new Error('need an ssh + a non-ssh host');
  return { sshHost, noSshHost };
};

type EnvOver = {
  readonly authenticate?: (params: RemoteAuthParams) => Promise<RemoteAuthResult>;
  readonly prompt?: () => Promise<string>;
  readonly onPush?: (session: Session) => void;
  readonly onCwd?: (path: string) => void;
  /** The server's word on a box the access point owns — up unless a test bricks it. */
  readonly resolveSameLan?: ScanApi['resolveSameLan'];
};

const boxUp = async (): Promise<PublicScanResolution> => ({ found: true, ports: [] });

const sshEnv = (over: EnvOver = {}) =>
  mockCommandEnv({
    identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
    network: mockNetworkViewFromConnectivity(onlineConnectivity(ESSID)),
    session: mockSession({
      id: 'su-root-1',
      machineId: asMachineId('skylab-deadbeef'),
      userType: 'root',
    }),
    now: () => asEpochMs(NOW),
    prompt: over.prompt ?? (async () => 'hunter2'),
    ssh: mockSshApi({
      authenticate: over.authenticate ?? (async () => ({ ok: true, userType: 'root' })),
    }),
    scan: mockScanApi({ resolveSameLan: over.resolveSameLan ?? boxUp, resolveInnerGateway: boxUp }),
    pushSession: over.onPush ?? (() => undefined),
    setCwd: over.onCwd ?? (() => undefined),
  });

const sync = (result: CommandResult) => {
  if (result.kind !== 'sync') throw new Error('expected a sync result');
  return result;
};

describe('ssh', () => {
  it('errors with usage when no target is given', async () => {
    const result = sync(await ssh.execute(sshEnv(), [], new Map()));
    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content.toLowerCase()).toContain('usage');
  });

  it('errors on a target without user@host', async () => {
    const result = sync(await ssh.execute(sshEnv(), ['192.168.50.5'], new Map()));
    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.kind).toBe('error');
  });

  it('errors with usage for an empty user (@host)', async () => {
    const result = sync(await ssh.execute(sshEnv(), ['@192.168.50.5'], new Map()));
    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content.toLowerCase()).toContain('usage');
  });

  it('errors with usage for an empty host (user@)', async () => {
    const result = sync(await ssh.execute(sshEnv(), ['root@'], new Map()));
    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content.toLowerCase()).toContain('usage');
  });

  it('reports the network unreachable when offline', async () => {
    const env = mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkView({ isOnline: () => false, interfaces: () => [] }),
    });
    const result = sync(await ssh.execute(env, ['root@192.168.50.5'], new Map()));
    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toContain('Network is unreachable');
  });

  it('reports the network unreachable when online but no wlan0 is present', async () => {
    const env = mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkView({ isOnline: () => true, interfaces: () => [] }),
    });
    const result = sync(await ssh.execute(env, ['root@192.168.50.5'], new Map()));
    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toContain('Network is unreachable');
  });

  it('reports the network unreachable when wlan0 is present but not associated', async () => {
    const cold = buildColdStartConnectivity(PUBKEY); // wlan0 exists but association is null
    const env = mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkView({
        isOnline: () => true,
        interfaces: () => [...cold.interfaces.values()],
      }),
    });
    const result = sync(await ssh.execute(env, ['root@192.168.50.5'], new Map()));
    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toContain('Network is unreachable');
  });

  it('reports No route to host for an IP not on the LAN — without prompting', async () => {
    const prompt = vi.fn(async () => 'hunter2');
    const result = sync(await ssh.execute(sshEnv({ prompt }), ['root@10.0.0.5'], new Map()));
    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toContain('No route to host');
    expect(prompt).not.toHaveBeenCalled();
  });

  it('reports No route to host for a LAN box that can no longer boot — without prompting', async () => {
    // Whether the box was bricked is on its server-side journal. Asking for a password
    // first and only then refusing told the player the box was up and its door shut.
    const { sshHost } = pickHosts();
    const prompt = vi.fn(async () => 'hunter2');
    const env = sshEnv({ prompt, resolveSameLan: async () => ({ found: false, ports: [] }) });

    const result = sync(await ssh.execute(env, [`root@${sshHost.ip}`], new Map()));

    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toBe(
      `ssh: connect to host ${sshHost.ip} port 22: No route to host`,
    );
    expect(prompt).not.toHaveBeenCalled();
  });

  it('still prompts for a LAN box when the server could not be asked about it', async () => {
    // Our own round trip failing says nothing about the box, so it is not reported down.
    const { sshHost } = pickHosts();
    const prompt = vi.fn(async () => 'hunter2');
    const env = sshEnv({ prompt, resolveSameLan: async () => null });

    const result = sync(await ssh.execute(env, [`root@${sshHost.ip}`], new Map()));

    expect(result.exitCode).toBe(0);
    expect(prompt).toHaveBeenCalled();
  });

  it('reports Connection refused for a LAN host not running ssh — without prompting', async () => {
    const { noSshHost } = pickHosts();
    const prompt = vi.fn(async () => 'hunter2');
    const result = sync(await ssh.execute(sshEnv({ prompt }), [`root@${noSshHost.ip}`], new Map()));
    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toContain('Connection refused');
    expect(prompt).not.toHaveBeenCalled();
  });

  // These two drive `-p` through the SHELL's real flag parser (`bindFlags` with
  // the command's own spec), the way the terminal does — the hand-built flag
  // maps below bypass it, so they can't catch a spec-key / read-key drift.
  it('parses -p through the shell flag parser (the spec key matches the dash form)', async () => {
    const { sshHost } = pickHosts();
    const bound = bindFlags([`root@${sshHost.ip}`, '-p', '22'], ssh.flags ?? {});
    expect(bound.ok).toBe(true);
    if (!bound.ok) throw new Error(bound.error);
    const result = sync(await ssh.execute(sshEnv(), bound.positional, bound.flags));
    // Port 22 matches the :22 host → it connects (the read key lines up too).
    expect(result.exitCode).toBe(0);
  });

  it('honours a shell-parsed -p 2222 against a :22 host (refused — not silently port 22)', async () => {
    const { sshHost } = pickHosts();
    const bound = bindFlags([`root@${sshHost.ip}`, '-p', '2222'], ssh.flags ?? {});
    expect(bound.ok).toBe(true);
    if (!bound.ok) throw new Error(bound.error);
    const result = sync(await ssh.execute(sshEnv(), bound.positional, bound.flags));
    // If execute read the wrong flag key it would default to :22 and CONNECT;
    // the refusal proves the parsed :2222 actually reached the port check.
    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toContain('Connection refused');
  });

  it('honours -p: a host whose sshd is on :22 refuses a connection to :2222', async () => {
    const { sshHost } = pickHosts();
    const result = sync(
      await ssh.execute(sshEnv(), [`root@${sshHost.ip}`], new Map([['-p', '2222']])),
    );
    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toContain('Connection refused');
  });

  it('falls back to port 22 for a non-numeric -p (connects to a :22 host)', async () => {
    const { sshHost } = pickHosts();
    const result = sync(
      await ssh.execute(sshEnv(), [`root@${sshHost.ip}`], new Map([['-p', 'abc']])),
    );
    expect(result.exitCode).toBe(0);
  });

  it('falls back to port 22 for a non-positive -p (connects to a :22 host)', async () => {
    const { sshHost } = pickHosts();
    const result = sync(
      await ssh.execute(sshEnv(), [`root@${sshHost.ip}`], new Map([['-p', '0']])),
    );
    expect(result.exitCode).toBe(0);
  });

  it('falls back to port 22 for a valueless bare -p (connects to a :22 host)', async () => {
    const { sshHost } = pickHosts();
    // A bare `-p` surfaces as `true` in the flag map; it must not become port 1.
    const result = sync(
      await ssh.execute(sshEnv(), [`root@${sshHost.ip}`], new Map([['-p', true]])),
    );
    expect(result.exitCode).toBe(0);
  });

  it('prompts (masked) for the account password before authenticating', async () => {
    const { sshHost } = pickHosts();
    const prompt = vi.fn(async () => 'hunter2');
    await ssh.execute(sshEnv({ prompt }), [`root@${sshHost.ip}`], new Map());
    expect(prompt).toHaveBeenCalledWith({
      message: `root@${sshHost.ip}'s password: `,
      masked: true,
    });
  });

  it('authenticates, pushes the remote session, and moves into the remote home (happy path)', async () => {
    const { sshHost } = pickHosts();
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
      async () => ({
        ok: true,
        userType: 'root',
      }),
    );
    const onPush = vi.fn<(session: Session) => void>();
    const onCwd = vi.fn<(path: string) => void>();

    const result = sync(
      await ssh.execute(sshEnv({ authenticate, onPush, onCwd }), [`root@${sshHost.ip}`], new Map()),
    );

    expect(result.exitCode).toBe(0);
    expect(result.lines).toEqual([]); // a successful login prints nothing; the new prompt is the signal
    // Authenticated server-side with the exact params (no client userType claim).
    expect(authenticate.mock.calls[0]![0]).toEqual({
      sessionId: 'ssh-root-1700000000000',
      essid: ESSID,
      targetIp: sshHost.ip,
      username: 'root',
      credential: { password: 'hunter2' },
      parentSessionId: 'su-root-1',
      callerMachineId: 'skylab-deadbeef',
    });
    // Pushed the SERVER-derived session onto the hop chain.
    expect(onPush).toHaveBeenCalledTimes(1);
    expect(onPush.mock.calls[0]![0]).toEqual({
      id: 'ssh-root-1700000000000',
      playerKey: PUBKEY,
      machineId: hostMachineId(sshHost, ESSID),
      username: 'root',
      userType: 'root',
      kind: 'ssh',
      createdAt: NOW,
      essid: ESSID,
    });
    // Landed in root's home.
    expect(onCwd).toHaveBeenCalledWith('/root');
  });

  it('reaches a host typed as a NAME exactly as it reaches the same host by address', async () => {
    // The whole point of the name: a player reads `web-04` off a scan and uses it,
    // without ever looking up the address in the row beside it. Same box, same
    // authorisation, same session — the address is what the server is told.
    const { sshHost } = pickHosts();
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
      async () => ({ ok: true, userType: 'root' }),
    );
    const onPush = vi.fn<(session: Session) => void>();

    const result = sync(
      await ssh.execute(
        sshEnv({ authenticate, onPush }),
        [`root@${sshHost.hostname}`],
        new Map(),
      ),
    );

    expect(result.exitCode).toBe(0);
    expect(authenticate.mock.calls[0]![0]).toMatchObject({ targetIp: sshHost.ip });
    expect(onPush.mock.calls[0]![0]).toMatchObject({
      machineId: hostMachineId(sshHost, ESSID),
    });
  });

  it('reports No route to host for a name nothing on the network answers to', async () => {
    // An unresolvable name is left exactly as typed, so it lands on the same
    // unknown-target path an unknown ADDRESS lands on. No new error to learn.
    const result = sync(await ssh.execute(sshEnv(), ['root@nosuchbox'], new Map()));

    expect(result.exitCode).toBe(255);
    expect(result.lines.map((line) => line.content)).toEqual([
      'ssh: connect to host nosuchbox port 22: No route to host',
    ]);
  });

  it('lands a non-root login in /home/<user>', async () => {
    const { sshHost } = pickHosts();
    const onCwd = vi.fn<(path: string) => void>();
    const result = sync(
      await ssh.execute(
        sshEnv({ authenticate: async () => ({ ok: true, userType: 'user' }), onCwd }),
        [`admin@${sshHost.ip}`],
        new Map(),
      ),
    );
    expect(result.exitCode).toBe(0);
    expect(onCwd).toHaveBeenCalledWith('/home/admin');
  });

  it('routes ssh to the .1 gateway to the OWN ROUTER — root session on computeApGatewayId, reachable on :22', async () => {
    const gateway = generateHomeLan(ESSID).hosts.find((host) => host.kind === 'router');
    if (gateway === undefined) throw new Error('no gateway on LAN');
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
      async () => ({
        ok: true,
        userType: 'root',
      }),
    );
    const onPush = vi.fn<(session: Session) => void>();

    const result = sync(
      await ssh.execute(sshEnv({ authenticate, onPush }), [`root@${gateway.ip}`], new Map()),
    );

    // Reachable on :22 (the router's seeded sshd) — auth proceeds, not "Connection refused".
    expect(result.exitCode).toBe(0);
    expect(authenticate.mock.calls[0]![0]).toMatchObject({
      essid: ESSID,
      targetIp: gateway.ip,
      username: 'root',
    });
    // The hop lands on the ROUTER's journal-backed id, NOT the gateway's coordinate
    // sibling id — so the router journal (the `nano rules.v4` edit) materializes.
    expect(onPush.mock.calls[0]![0]).toMatchObject({
      machineId: computeApGatewayId(ESSID),
      username: 'root',
      userType: 'root',
      kind: 'ssh',
    });
    expect(onPush.mock.calls[0]![0].machineId).not.toBe(hostMachineId(gateway, ESSID));
  });

  it('routes ssh to the INNER GATEWAY to its own router id — root session on computeInnerGatewayId, reachable on :22', async () => {
    const inner = generateHomeLan(ESSID).hosts.find(
      (host) => host.kind === 'router' && Number(host.ip.split('.')[3]) !== 1,
    );
    if (inner === undefined) throw new Error('no inner gateway on LAN');
    const octet = Number(inner.ip.split('.')[3]);
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(async () => ({
      ok: true,
      userType: 'root',
    }));
    const onPush = vi.fn<(session: Session) => void>();

    const result = sync(
      await ssh.execute(sshEnv({ authenticate, onPush }), [`root@${inner.ip}`], new Map()),
    );

    // Reachable on :22 (the inner gateway's own sshd) — auth proceeds.
    expect(result.exitCode).toBe(0);
    expect(authenticate.mock.calls[0]![0]).toMatchObject({
      essid: ESSID,
      targetIp: inner.ip,
      username: 'root',
    });
    // The hop lands on the INNER GATEWAY's distinct id — never the edge router's
    // (would alias) nor a coordinate sibling id.
    expect(onPush.mock.calls[0]![0]).toMatchObject({
      machineId: computeInnerGatewayId(ESSID, octet),
      kind: 'ssh',
    });
    expect(onPush.mock.calls[0]![0].machineId).not.toBe(computeApGatewayId(ESSID));
    expect(onPush.mock.calls[0]![0].machineId).not.toBe(hostMachineId(inner, ESSID));
  });

  it('routes ssh to a SWITCH to its own inner-gateway id — root session on computeInnerGatewayId, reachable on :22', async () => {
    const device = generateHomeLan(ESSID).hosts.find((host) => host.kind === 'switch');
    if (device === undefined) throw new Error('no switch on LAN');
    const octet = Number(device.ip.split('.')[3]);
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(async () => ({
      ok: true,
      userType: 'root',
    }));
    const onPush = vi.fn<(session: Session) => void>();

    const result = sync(
      await ssh.execute(sshEnv({ authenticate, onPush }), [`root@${device.ip}`], new Map()),
    );

    // Reachable on :22 (the switch's own sshd) — auth proceeds, like an inner gateway.
    expect(result.exitCode).toBe(0);
    expect(authenticate.mock.calls[0]![0]).toMatchObject({
      essid: ESSID,
      targetIp: device.ip,
      username: 'root',
    });
    // The hop lands on the switch's own octet-keyed inner-gateway id — never the
    // edge router's (would alias) nor a coordinate sibling id.
    expect(onPush.mock.calls[0]![0]).toMatchObject({
      machineId: computeInnerGatewayId(ESSID, octet),
      kind: 'ssh',
    });
    expect(onPush.mock.calls[0]![0].machineId).not.toBe(computeApGatewayId(ESSID));
    expect(onPush.mock.calls[0]![0].machineId).not.toBe(hostMachineId(device, ESSID));
  });

  it('reports Permission denied and pushes no session on bad credentials', async () => {
    const { sshHost } = pickHosts();
    const onPush = vi.fn<(session: Session) => void>();
    const result = sync(
      await ssh.execute(
        sshEnv({ authenticate: async () => ({ ok: false, error: 'invalid_credentials' }), onPush }),
        [`root@${sshHost.ip}`],
        new Map(),
      ),
    );
    expect(result.exitCode).toBe(255);
    expect(result.lines.some((line) => line.content.includes('Permission denied'))).toBe(true);
    expect(onPush).not.toHaveBeenCalled();
  });

  it('reports Connection refused when the server says the host is unreachable', async () => {
    const { sshHost } = pickHosts();
    const result = sync(
      await ssh.execute(
        sshEnv({ authenticate: async () => ({ ok: false, error: 'host_unreachable' }) }),
        [`root@${sshHost.ip}`],
        new Map(),
      ),
    );
    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toContain('Connection refused');
  });

  it('reports a network error from the auth round-trip and pushes no session', async () => {
    const { sshHost } = pickHosts();
    const onPush = vi.fn<(session: Session) => void>();
    const result = sync(
      await ssh.execute(
        sshEnv({ authenticate: async () => ({ ok: false, error: 'network_error' }), onPush }),
        [`root@${sshHost.ip}`],
        new Map(),
      ),
    );
    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toContain('Network error');
    expect(onPush).not.toHaveBeenCalled();
  });

  it('exits 130 and pushes no session when the password prompt is cancelled (Ctrl-C)', async () => {
    const { sshHost } = pickHosts();
    const onPush = vi.fn<(session: Session) => void>();
    const result = sync(
      await ssh.execute(
        sshEnv({ prompt: async () => Promise.reject(new Error('aborted')), onPush }),
        [`root@${sshHost.ip}`],
        new Map(),
      ),
    );
    expect(result.exitCode).toBe(130);
    expect(result.lines).toEqual([]);
    expect(onPush).not.toHaveBeenCalled();
  });
});

/**
 * `ssh <user>@<public IP>` (Story 2, slice 2b) — cross-player login. A public IP
 * isn't on the player's own LAN, so it routes server-side: reachability comes from
 * `env.scan.resolvePublic` (the public-IP resolution, reused) and auth from
 * `env.ssh.authenticatePublic`, which lands a session on the OWNER's REAL
 * workstation id (the name in that id drives the prompt hostname). The own-LAN path
 * is untouched.
 */
const PUBLIC_IP = '87.0.113.7';
const A_MACHINE_ID = 'skylab-deadbeef';
const A_ESSID = 'SKYLAB-HOME';

type PublicEnvOver = {
  readonly resolvePublic?: (target: string) => Promise<PublicScanResolution>;
  readonly authenticatePublic?: (params: PublicAuthParams) => Promise<PublicAuthResult>;
  readonly prompt?: () => Promise<string>;
  readonly onPush?: (session: Session) => void;
  readonly onCwd?: (path: string) => void;
};

const sshPublicEnv = (over: PublicEnvOver = {}) =>
  mockCommandEnv({
    identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
    network: mockNetworkViewFromConnectivity(onlineConnectivity(ESSID)),
    session: mockSession({
      id: 'su-root-1',
      machineId: asMachineId('bstation-cafef00d'),
      userType: 'root',
    }),
    now: () => asEpochMs(NOW),
    prompt: over.prompt ?? (async () => 'guestpw'),
    scan: mockScanApi({
      resolvePublic:
        over.resolvePublic ??
        (async () => ({ found: true, ports: [{ port: 22, service: 'ssh' }] })),
    }),
    ssh: mockSshApi({
      authenticatePublic:
        over.authenticatePublic ??
        (async () => ({ ok: true, userType: 'guest', machineId: A_MACHINE_ID, essid: A_ESSID })),
    }),
    pushSession: over.onPush ?? (() => undefined),
    setCwd: over.onCwd ?? (() => undefined),
  });

describe('ssh to a public IP (cross-player)', () => {
  it('resolves the public IP, authenticates cross-player, and pushes a session on the owner real machine id', async () => {
    const authenticatePublic = vi.fn<(params: PublicAuthParams) => Promise<PublicAuthResult>>(
      async () => ({ ok: true, userType: 'guest', machineId: A_MACHINE_ID, essid: A_ESSID }),
    );
    const onPush = vi.fn<(session: Session) => void>();
    const onCwd = vi.fn<(path: string) => void>();

    const result = sync(
      await ssh.execute(
        sshPublicEnv({ authenticatePublic, onPush, onCwd }),
        [`guest@${PUBLIC_IP}`],
        new Map(),
      ),
    );

    expect(result.exitCode).toBe(0);
    expect(result.lines).toEqual([]);
    expect(authenticatePublic.mock.calls[0]![0]).toEqual({
      sessionId: 'ssh-guest-1700000000000',
      target: PUBLIC_IP,
      username: 'guest',
      credential: { password: 'guestpw' },
      port: 22,
      parentSessionId: 'su-root-1',
      sourceIp: selfIp,
      // The player's own box: the server places them at home, exactly as before.
      callerMachineId: 'bstation-cafef00d',
    });
    // Session lands on the OWNER's real workstation id — its name drives the prompt.
    expect(onPush.mock.calls[0]![0]).toEqual({
      id: 'ssh-guest-1700000000000',
      playerKey: PUBKEY,
      machineId: A_MACHINE_ID,
      username: 'guest',
      userType: 'guest',
      kind: 'ssh',
      createdAt: NOW,
      essid: A_ESSID,
    });
    expect(onCwd).toHaveBeenCalledWith('/home/guest');
  });

  it("logs into an institution's gateway by its domain, as by its address", async () => {
    const siteIp = publisherIp('CAMPUS-GUEST-OPEN');
    const resolvePublic = vi.fn(async () => ({
      found: true,
      ports: [{ port: 22, service: 'ssh' }],
    }));
    const authenticatePublic = vi.fn<(params: PublicAuthParams) => Promise<PublicAuthResult>>(
      async () => ({ ok: true, userType: 'guest', machineId: A_MACHINE_ID, essid: A_ESSID }),
    );

    const result = sync(
      await ssh.execute(
        sshPublicEnv({ resolvePublic, authenticatePublic }),
        ['guest@ridgemont.edu'],
        new Map(),
      ),
    );

    expect(result.exitCode).toBe(0);
    expect(resolvePublic).toHaveBeenCalledWith(siteIp, 'bstation-cafef00d');
    expect(authenticatePublic.mock.calls[0]![0]).toMatchObject({ target: siteIp, username: 'guest' });
  });

  it('carries the destination port to cross-player auth so the server can route by port', async () => {
    // A forwarded port: the public scan shows :2222, so reachability passes and the
    // command must hand the SERVER port 2222 (not silently 22) — that's how the
    // server routes the login to the right machine behind the NAT.
    const authenticatePublic = vi.fn<(params: PublicAuthParams) => Promise<PublicAuthResult>>(
      async () => ({ ok: true, userType: 'guest', machineId: A_MACHINE_ID, essid: A_ESSID }),
    );
    const bound = bindFlags([`guest@${PUBLIC_IP}`, '-p', '2222'], ssh.flags ?? {});
    expect(bound.ok).toBe(true);
    if (!bound.ok) throw new Error(bound.error);

    await ssh.execute(
      sshPublicEnv({
        authenticatePublic,
        resolvePublic: async () => ({ found: true, ports: [{ port: 2222, service: 'ssh' }] }),
      }),
      bound.positional,
      bound.flags,
    );

    expect(authenticatePublic.mock.calls[0]![0]).toMatchObject({ port: 2222 });
  });

  it('routes a public IP through resolvePublic (the cross-player path), not the own-LAN host path', async () => {
    const resolvePublic = vi.fn(async () => ({
      found: true,
      ports: [{ port: 22, service: 'ssh' }],
    }));
    await ssh.execute(sshPublicEnv({ resolvePublic }), [`guest@${PUBLIC_IP}`], new Map());
    expect(resolvePublic).toHaveBeenCalledWith(PUBLIC_IP, 'bstation-cafef00d');
  });

  it('reports No route to host for an unregistered public IP — without prompting', async () => {
    const prompt = vi.fn(async () => 'guestpw');
    const result = sync(
      await ssh.execute(
        sshPublicEnv({ resolvePublic: async () => ({ found: false, ports: [] }), prompt }),
        [`guest@${PUBLIC_IP}`],
        new Map(),
      ),
    );
    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toContain('No route to host');
    expect(prompt).not.toHaveBeenCalled();
  });

  it('reports Connection refused when the owner box runs no ssh on the asked port — without prompting', async () => {
    const prompt = vi.fn(async () => 'guestpw');
    const result = sync(
      await ssh.execute(
        sshPublicEnv({
          resolvePublic: async () => ({ found: true, ports: [{ port: 80, service: 'http' }] }),
          prompt,
        }),
        [`guest@${PUBLIC_IP}`],
        new Map(),
      ),
    );
    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toContain('Connection refused');
    expect(prompt).not.toHaveBeenCalled();
  });

  it('refuses when the asked port is open but the service is not ssh — without prompting', async () => {
    const prompt = vi.fn(async () => 'guestpw');
    const result = sync(
      await ssh.execute(
        sshPublicEnv({
          // Port 22 is open but serving http, not ssh — only an ssh service connects.
          resolvePublic: async () => ({ found: true, ports: [{ port: 22, service: 'http' }] }),
          prompt,
        }),
        [`guest@${PUBLIC_IP}`],
        new Map(),
      ),
    );
    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toContain('Connection refused');
    expect(prompt).not.toHaveBeenCalled();
  });

  it('prompts (masked) for the account password before cross-player auth', async () => {
    const prompt = vi.fn(async () => 'guestpw');
    await ssh.execute(sshPublicEnv({ prompt }), [`guest@${PUBLIC_IP}`], new Map());
    expect(prompt).toHaveBeenCalledWith({
      message: `guest@${PUBLIC_IP}'s password: `,
      masked: true,
    });
  });

  it('connects to ssh even when the owner box also exposes other (non-ssh) ports', async () => {
    const authenticatePublic = vi.fn<(params: PublicAuthParams) => Promise<PublicAuthResult>>(
      async () => ({ ok: true, userType: 'guest', machineId: A_MACHINE_ID, essid: A_ESSID }),
    );
    const result = sync(
      await ssh.execute(
        sshPublicEnv({
          // A real box runs more than ssh — the asked ssh port must connect even
          // alongside an http port (matches ANY ssh port, not requires ALL ssh).
          resolvePublic: async () => ({
            found: true,
            ports: [
              { port: 80, service: 'http' },
              { port: 22, service: 'ssh' },
            ],
          }),
          authenticatePublic,
        }),
        [`guest@${PUBLIC_IP}`],
        new Map(),
      ),
    );
    expect(result.exitCode).toBe(0);
    expect(authenticatePublic).toHaveBeenCalled();
  });

  it('honours -p against the resolved ports (ssh on :2222 connects with -p 2222)', async () => {
    const authenticatePublic = vi.fn<(params: PublicAuthParams) => Promise<PublicAuthResult>>(
      async () => ({ ok: true, userType: 'guest', machineId: A_MACHINE_ID, essid: A_ESSID }),
    );
    const bound = bindFlags([`guest@${PUBLIC_IP}`, '-p', '2222'], ssh.flags ?? {});
    if (!bound.ok) throw new Error(bound.error);
    const result = sync(
      await ssh.execute(
        sshPublicEnv({
          resolvePublic: async () => ({ found: true, ports: [{ port: 2222, service: 'ssh' }] }),
          authenticatePublic,
        }),
        bound.positional,
        bound.flags,
      ),
    );
    expect(result.exitCode).toBe(0);
    expect(authenticatePublic).toHaveBeenCalled();
  });

  it('refuses the default :22 when the owner ssh is only on :2222', async () => {
    const result = sync(
      await ssh.execute(
        sshPublicEnv({
          resolvePublic: async () => ({ found: true, ports: [{ port: 2222, service: 'ssh' }] }),
        }),
        [`guest@${PUBLIC_IP}`],
        new Map(),
      ),
    );
    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toContain('Connection refused');
  });

  it('reports Permission denied and pushes no session on bad cross-player credentials', async () => {
    const onPush = vi.fn<(session: Session) => void>();
    const result = sync(
      await ssh.execute(
        sshPublicEnv({
          authenticatePublic: async () => ({ ok: false, error: 'invalid_credentials' }),
          onPush,
        }),
        [`guest@${PUBLIC_IP}`],
        new Map(),
      ),
    );
    expect(result.exitCode).toBe(255);
    expect(result.lines.some((line) => line.content.includes('Permission denied'))).toBe(true);
    expect(onPush).not.toHaveBeenCalled();
  });

  it('reports Connection refused when cross-player auth says host_unreachable', async () => {
    const result = sync(
      await ssh.execute(
        sshPublicEnv({
          authenticatePublic: async () => ({ ok: false, error: 'host_unreachable' }),
        }),
        [`guest@${PUBLIC_IP}`],
        new Map(),
      ),
    );
    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toContain('Connection refused');
  });

  it('reports a network error from the cross-player auth round-trip and pushes no session', async () => {
    const onPush = vi.fn<(session: Session) => void>();
    const result = sync(
      await ssh.execute(
        sshPublicEnv({
          authenticatePublic: async () => ({ ok: false, error: 'network_error' }),
          onPush,
        }),
        [`guest@${PUBLIC_IP}`],
        new Map(),
      ),
    );
    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toContain('Network error');
    expect(onPush).not.toHaveBeenCalled();
  });

  it('exits 130 and pushes no session when the cross-player password prompt is cancelled', async () => {
    const onPush = vi.fn<(session: Session) => void>();
    const result = sync(
      await ssh.execute(
        sshPublicEnv({ prompt: async () => Promise.reject(new Error('aborted')), onPush }),
        [`guest@${PUBLIC_IP}`],
        new Map(),
      ),
    );
    expect(result.exitCode).toBe(130);
    expect(result.lines).toEqual([]);
    expect(onPush).not.toHaveBeenCalled();
  });
});

/**
 * `ssh <user>@<LAN IP of a fellow occupant>` (Story 7) — same-WiFi connect. A PRIVATE
 * IP that matches a fetched occupant of the current ESSID routes server-side through
 * `env.ssh.authenticateSameLan`, landing a session on the OWNER's real workstation id.
 * The occupant fetch is the reachability check (no own-LAN regeneration), and it is
 * consulted BEFORE the generated-LAN path so an occupant wins an octet collision —
 * consistent with the nmap merge. A private IP that is NOT an occupant falls through to
 * the unchanged own-LAN generated path.
 */
const OCCUPANT_IP = '192.168.29.42';
const A_SAMELAN_MACHINE_ID = 'alice-rig-cafef00d';

const occupantAt = (ip: string): OccupantProjection => ({
  workstation_machine_id: A_SAMELAN_MACHINE_ID,
  localIp: ip,
  machineName: 'alice-rig',
});

type SameLanEnvOver = {
  readonly resolveOccupants?: (essid: string) => Promise<readonly OccupantProjection[]>;
  readonly authenticateSameLan?: (params: SameLanAuthParams) => Promise<PublicAuthResult>;
  readonly authenticate?: (params: RemoteAuthParams) => Promise<RemoteAuthResult>;
  readonly prompt?: () => Promise<string>;
  readonly onPush?: (session: Session) => void;
  readonly onCwd?: (path: string) => void;
  /** The server's word on the fellow player's box — up unless a test bricks it. */
  readonly resolveOccupant?: ScanApi['resolveOccupant'];
};

const sshSameLanEnv = (over: SameLanEnvOver = {}) =>
  mockCommandEnv({
    identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
    network: mockNetworkViewFromConnectivity(onlineConnectivity(ESSID)),
    session: mockSession({
      id: 'shell-1',
      machineId: asMachineId('bstation-cafef00d'),
      userType: 'root',
    }),
    now: () => asEpochMs(NOW),
    prompt: over.prompt ?? (async () => 'guestpw'),
    scan: mockScanApi({
      resolveOccupants: over.resolveOccupants ?? (async () => [occupantAt(OCCUPANT_IP)]),
      resolveSameLan: boxUp,
      resolveOccupant: over.resolveOccupant ?? boxUp,
    }),
    ssh: mockSshApi({
      // Keep the throwing default for `authenticate` unless a test wires it — the
      // collision test relies on the own-LAN path blowing up if (wrongly) taken.
      ...(over.authenticate ? { authenticate: over.authenticate } : {}),
      authenticateSameLan:
        over.authenticateSameLan ??
        (async () => ({ ok: true, userType: 'guest', machineId: A_SAMELAN_MACHINE_ID, essid: ESSID })),
    }),
    pushSession: over.onPush ?? (() => undefined),
    setCwd: over.onCwd ?? (() => undefined),
  });

describe('ssh to a fellow occupant on the same LAN', () => {
  it("reports No route to host for a fellow player's box that can no longer boot — without prompting", async () => {
    // Their journal is on the server. Asking for a password first and only then refusing
    // told the player the box was up and its door shut.
    const prompt = vi.fn(async () => 'guestpw');
    const resolveOccupant = vi.fn(async () => ({ found: false, ports: [] }));

    const result = sync(
      await ssh.execute(
        sshSameLanEnv({ prompt, resolveOccupant }),
        [`guest@${OCCUPANT_IP}`],
        new Map(),
      ),
    );

    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toBe(
      `ssh: connect to host ${OCCUPANT_IP} port 22: No route to host`,
    );
    expect(prompt).not.toHaveBeenCalled();
    expect(resolveOccupant).toHaveBeenCalledWith(ESSID, OCCUPANT_IP, 'bstation-cafef00d');
  });

  it("still prompts for a fellow player's box when the server could not be asked about it", async () => {
    const prompt = vi.fn(async () => 'guestpw');

    await ssh.execute(
      sshSameLanEnv({ prompt, resolveOccupant: async () => null }),
      [`guest@${OCCUPANT_IP}`],
      new Map(),
    );

    expect(prompt).toHaveBeenCalled();
  });

  it('resolves the ESSID occupants, authenticates same-LAN, and pushes a session on the owner real machine id', async () => {
    const resolveOccupants = vi.fn(async () => [occupantAt(OCCUPANT_IP)]);
    const authenticateSameLan = vi.fn<(params: SameLanAuthParams) => Promise<PublicAuthResult>>(
      async () => ({ ok: true, userType: 'guest', machineId: A_SAMELAN_MACHINE_ID, essid: ESSID }),
    );
    const onPush = vi.fn<(session: Session) => void>();
    const onCwd = vi.fn<(path: string) => void>();

    const result = sync(
      await ssh.execute(
        sshSameLanEnv({ resolveOccupants, authenticateSameLan, onPush, onCwd }),
        [`guest@${OCCUPANT_IP}`],
        new Map(),
      ),
    );

    expect(result.exitCode).toBe(0);
    expect(result.lines).toEqual([]);
    expect(resolveOccupants).toHaveBeenCalledWith(ESSID, 'bstation-cafef00d');
    expect(authenticateSameLan.mock.calls[0]![0]).toEqual({
      sessionId: 'ssh-guest-1700000000000',
      essid: ESSID,
      targetIp: OCCUPANT_IP,
      username: 'guest',
      credential: { password: 'guestpw' },
      port: 22,
      parentSessionId: 'shell-1',
      sourceIp: selfIp,
      callerMachineId: 'bstation-cafef00d',
    });
    // Session lands on the OWNER's real workstation id (the occupant's machine id).
    expect(onPush.mock.calls[0]![0]).toEqual({
      id: 'ssh-guest-1700000000000',
      playerKey: PUBKEY,
      machineId: A_SAMELAN_MACHINE_ID,
      username: 'guest',
      userType: 'guest',
      kind: 'ssh',
      createdAt: NOW,
      essid: ESSID,
    });
    expect(onCwd).toHaveBeenCalledWith('/home/guest');
  });

  it("reaches an occupant by their machine's name, asking the network who is here only once", async () => {
    // The name resolves against the occupant list, and the resolved address is then
    // checked against the same list — one read serves both.
    const resolveOccupants = vi.fn(async () => [occupantAt(OCCUPANT_IP)]);
    const authenticateSameLan = vi.fn<(params: SameLanAuthParams) => Promise<PublicAuthResult>>(
      async () => ({ ok: true, userType: 'guest', machineId: A_SAMELAN_MACHINE_ID, essid: ESSID }),
    );

    const result = sync(
      await ssh.execute(
        sshSameLanEnv({ resolveOccupants, authenticateSameLan }),
        ['guest@alice-rig'],
        new Map(),
      ),
    );

    expect(result.exitCode).toBe(0);
    expect(authenticateSameLan.mock.calls[0]![0]).toMatchObject({ targetIp: OCCUPANT_IP });
    expect(resolveOccupants).toHaveBeenCalledTimes(1);
  });

  it('carries the destination port to same-LAN auth', async () => {
    const authenticateSameLan = vi.fn<(params: SameLanAuthParams) => Promise<PublicAuthResult>>(
      async () => ({ ok: true, userType: 'guest', machineId: A_SAMELAN_MACHINE_ID, essid: ESSID }),
    );
    const bound = bindFlags([`guest@${OCCUPANT_IP}`, '-p', '2222'], ssh.flags ?? {});
    expect(bound.ok).toBe(true);
    if (!bound.ok) throw new Error(bound.error);

    await ssh.execute(sshSameLanEnv({ authenticateSameLan }), bound.positional, bound.flags);

    expect(authenticateSameLan.mock.calls[0]![0]).toMatchObject({ port: 2222 });
  });

  it('routes an occupant whose IP collides with a generated NPC to the same-LAN path (occupant wins)', async () => {
    // An occupant sits at the exact IP of one of B's generated sshd NPCs. The occupant
    // must win — the same-LAN path runs, never the own-LAN `authenticate`. `authenticate`
    // is left throwing (mock default) so taking the own-LAN branch would blow up.
    const npcIp = pickHosts().sshHost.ip;
    const authenticateSameLan = vi.fn<(params: SameLanAuthParams) => Promise<PublicAuthResult>>(
      async () => ({ ok: true, userType: 'guest', machineId: A_SAMELAN_MACHINE_ID, essid: ESSID }),
    );
    const onPush = vi.fn<(session: Session) => void>();

    const result = sync(
      await ssh.execute(
        sshSameLanEnv({
          resolveOccupants: async () => [occupantAt(npcIp)],
          authenticateSameLan,
          onPush,
        }),
        [`guest@${npcIp}`],
        new Map(),
      ),
    );

    expect(result.exitCode).toBe(0);
    expect(authenticateSameLan.mock.calls[0]![0]).toMatchObject({ targetIp: npcIp });
    // The session lands on the OCCUPANT's machine id, not the NPC's regenerated id.
    expect(onPush.mock.calls[0]![0]?.machineId).toBe(A_SAMELAN_MACHINE_ID);
  });

  it('falls through to the own-LAN generated path for a private IP that is not an occupant', async () => {
    // A NON-EMPTY occupant list that does NOT include the target: the private IP is a
    // generated sshd host, so it must take the unchanged own-LAN path (`authenticate`),
    // never the same-LAN front door — proving the occupant list is actually matched
    // against the target, not blindly routed.
    const { sshHost, noSshHost } = pickHosts();
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(async () => ({
      ok: true,
      userType: 'root',
    }));
    const authenticateSameLan = vi.fn<(params: SameLanAuthParams) => Promise<PublicAuthResult>>(
      async () => ({ ok: true, userType: 'guest', machineId: A_SAMELAN_MACHINE_ID, essid: ESSID }),
    );
    const onPush = vi.fn<(session: Session) => void>();

    const result = sync(
      await ssh.execute(
        sshSameLanEnv({
          resolveOccupants: async () => [occupantAt(noSshHost.ip)],
          authenticate,
          authenticateSameLan,
          onPush,
        }),
        [`root@${sshHost.ip}`],
        new Map(),
      ),
    );

    expect(result.exitCode).toBe(0);
    expect(authenticateSameLan).not.toHaveBeenCalled();
    expect(authenticate).toHaveBeenCalledTimes(1);
    // The own-LAN path lands the session on the generated host's coordinate machine id.
    expect(onPush.mock.calls[0]![0]?.machineId).toBe(hostMachineId(sshHost, ESSID));
  });

  it('prompts (masked) for the account password before same-LAN auth', async () => {
    const prompt = vi.fn(async () => 'guestpw');
    await ssh.execute(sshSameLanEnv({ prompt }), [`guest@${OCCUPANT_IP}`], new Map());
    expect(prompt).toHaveBeenCalledWith({
      message: `guest@${OCCUPANT_IP}'s password: `,
      masked: true,
    });
  });

  it('surfaces Permission denied and pushes no session on bad credentials', async () => {
    const onPush = vi.fn<(session: Session) => void>();
    const result = sync(
      await ssh.execute(
        sshSameLanEnv({
          authenticateSameLan: async () => ({ ok: false, error: 'invalid_credentials' }),
          onPush,
        }),
        [`guest@${OCCUPANT_IP}`],
        new Map(),
      ),
    );
    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toContain('Permission denied');
    expect(onPush).not.toHaveBeenCalled();
  });

  it('surfaces Connection refused and pushes no session when the box is dark/not listening', async () => {
    const onPush = vi.fn<(session: Session) => void>();
    const result = sync(
      await ssh.execute(
        sshSameLanEnv({
          authenticateSameLan: async () => ({ ok: false, error: 'host_unreachable' }),
          onPush,
        }),
        [`guest@${OCCUPANT_IP}`],
        new Map(),
      ),
    );
    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toContain('Connection refused');
    expect(onPush).not.toHaveBeenCalled();
  });

  it('surfaces a Network error and pushes no session on a transport failure', async () => {
    const onPush = vi.fn<(session: Session) => void>();
    const result = sync(
      await ssh.execute(
        sshSameLanEnv({
          authenticateSameLan: async () => ({ ok: false, error: 'network_error' }),
          onPush,
        }),
        [`guest@${OCCUPANT_IP}`],
        new Map(),
      ),
    );
    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toContain('Network error');
    expect(onPush).not.toHaveBeenCalled();
  });

  it('exits 130 and pushes no session when the same-LAN password prompt is cancelled', async () => {
    const authenticateSameLan = vi.fn<(params: SameLanAuthParams) => Promise<PublicAuthResult>>(
      async () => ({ ok: true, userType: 'guest', machineId: A_SAMELAN_MACHINE_ID, essid: ESSID }),
    );
    const onPush = vi.fn<(session: Session) => void>();
    const result = sync(
      await ssh.execute(
        sshSameLanEnv({
          prompt: async () => Promise.reject(new Error('aborted')),
          authenticateSameLan,
          onPush,
        }),
        [`guest@${OCCUPANT_IP}`],
        new Map(),
      ),
    );
    expect(result.exitCode).toBe(130);
    expect(result.lines).toEqual([]);
    expect(authenticateSameLan).not.toHaveBeenCalled();
    expect(onPush).not.toHaveBeenCalled();
  });
});

/**
 * `ssh user@<inner gateway IP>:<fwd port>` (Slice 5b.1b-ii) — log into the hidden
 * Layer-2 host THROUGH a NAT forward the player configured on their own inner
 * gateway. The forward lives on the gateway's server-side journal, so reachability
 * comes from `env.scan.resolveInnerGateway` (5b.1b-i, reused) and auth from
 * `env.ssh.authenticateInnerGateway`, which lands a session on the DEEP host behind
 * the forward. The gateway's own `:22` (port 22) stays the own-LAN path (5b.1a),
 * untouched.
 */
const DEEP_MACHINE_ID = 'iot-cam-deadbeef';
const INNER_GATEWAY = generateHomeLan(ESSID).hosts.find(
  (host) => host.kind === 'router' && Number(host.ip.split('.')[3]) !== 1,
);
if (INNER_GATEWAY === undefined) throw new Error('no inner gateway on LAN');
const INNER_IP = INNER_GATEWAY.ip;

const liveForward: PublicScanResolution = {
  found: true,
  ports: [
    { port: 22, service: 'ssh' },
    { port: 2222, service: 'ssh' },
  ],
};

type ForwardEnvOver = {
  readonly resolveInnerGateway?: (essid: string, target: string) => Promise<PublicScanResolution>;
  readonly authenticate?: (params: RemoteAuthParams) => Promise<RemoteAuthResult>;
  readonly authenticateInnerGateway?: (params: InnerGatewayAuthParams) => Promise<PublicAuthResult>;
  readonly prompt?: () => Promise<string>;
  readonly onPush?: (session: Session) => void;
  readonly onCwd?: (path: string) => void;
};

const sshForwardEnv = (over: ForwardEnvOver = {}) =>
  mockCommandEnv({
    identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
    network: mockNetworkViewFromConnectivity(onlineConnectivity(ESSID)),
    session: mockSession({ id: 'su-root-1', machineId: asMachineId('skylab-deadbeef'), userType: 'root' }),
    now: () => asEpochMs(NOW),
    prompt: over.prompt ?? (async () => 'guestpw'),
    scan: mockScanApi({
      resolveInnerGateway: over.resolveInnerGateway ?? (async () => liveForward),
    }),
    ssh: mockSshApi({
      // The own-LAN gateway login (port 22) still uses this seam (5b.1a); provide it so
      // the port-22 test can assert the forward seam is NOT consulted.
      authenticate: over.authenticate ?? (async () => ({ ok: true, userType: 'root' })),
      authenticateInnerGateway:
        over.authenticateInnerGateway ??
        (async () => ({ ok: true, userType: 'guest', machineId: DEEP_MACHINE_ID, essid: ESSID })),
    }),
    pushSession: over.onPush ?? (() => undefined),
    setCwd: over.onCwd ?? (() => undefined),
  });

describe('ssh through an inner-gateway NAT forward (deep layer)', () => {
  it('routes a forwarded port to the deep host and lands the session on the deep host id', async () => {
    const authenticateInnerGateway = vi.fn<
      (params: InnerGatewayAuthParams) => Promise<PublicAuthResult>
    >(async () => ({ ok: true, userType: 'guest', machineId: DEEP_MACHINE_ID, essid: ESSID }));
    const onPush = vi.fn<(session: Session) => void>();
    const onCwd = vi.fn<(path: string) => void>();

    const result = sync(
      await ssh.execute(
        sshForwardEnv({ authenticateInnerGateway, onPush, onCwd }),
        [`guest@${INNER_IP}`],
        new Map([['-p', '2222']]),
      ),
    );

    expect(result.exitCode).toBe(0);
    expect(result.lines).toEqual([]);
    expect(authenticateInnerGateway.mock.calls[0]![0]).toEqual({
      sessionId: 'ssh-guest-1700000000000',
      essid: ESSID,
      target: INNER_IP,
      username: 'guest',
      credential: { password: 'guestpw' },
      port: 2222,
      parentSessionId: 'su-root-1',
      sourceIp: selfIp,
      callerMachineId: 'skylab-deadbeef',
    });
    // The hop lands on the DEEP host id the server returned — not the gateway's.
    expect(onPush.mock.calls[0]![0]).toEqual({
      id: 'ssh-guest-1700000000000',
      playerKey: PUBKEY,
      machineId: DEEP_MACHINE_ID,
      username: 'guest',
      userType: 'guest',
      kind: 'ssh',
      createdAt: NOW,
      essid: ESSID,
    });
    expect(onCwd).toHaveBeenCalledWith('/home/guest');
  });

  it('routes port 22 to the gateway through the own-LAN seam, never the forward seam', async () => {
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(async () => ({
      ok: true,
      userType: 'root',
    }));
    const authenticateInnerGateway = vi.fn<
      (params: InnerGatewayAuthParams) => Promise<PublicAuthResult>
    >(async () => ({ ok: true, userType: 'guest', machineId: DEEP_MACHINE_ID, essid: ESSID }));

    const result = sync(
      await ssh.execute(
        sshForwardEnv({ authenticate, authenticateInnerGateway }),
        [`root@${INNER_IP}`],
        new Map(),
      ),
    );

    expect(result.exitCode).toBe(0);
    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(authenticateInnerGateway).not.toHaveBeenCalled();
  });

  it('reports Connection refused when no live forward serves the asked port — without prompting', async () => {
    const prompt = vi.fn(async () => 'guestpw');
    const authenticateInnerGateway = vi.fn<
      (params: InnerGatewayAuthParams) => Promise<PublicAuthResult>
    >(async () => ({ ok: true, userType: 'guest', machineId: DEEP_MACHINE_ID, essid: ESSID }));

    const result = sync(
      await ssh.execute(
        sshForwardEnv({
          // Only the gateway's own :22 is up — no forward on :2222.
          resolveInnerGateway: async () => ({ found: true, ports: [{ port: 22, service: 'ssh' }] }),
          prompt,
          authenticateInnerGateway,
        }),
        [`guest@${INNER_IP}`],
        new Map([['-p', '2222']]),
      ),
    );

    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toContain('Connection refused');
    expect(prompt).not.toHaveBeenCalled();
    expect(authenticateInnerGateway).not.toHaveBeenCalled();
  });

  it('refuses when the forwarded port is open but not ssh — without prompting', async () => {
    const prompt = vi.fn(async () => 'guestpw');
    const result = sync(
      await ssh.execute(
        sshForwardEnv({
          resolveInnerGateway: async () => ({
            found: true,
            ports: [{ port: 2222, service: 'http' }],
          }),
          prompt,
        }),
        [`guest@${INNER_IP}`],
        new Map([['-p', '2222']]),
      ),
    );

    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toContain('Connection refused');
    expect(prompt).not.toHaveBeenCalled();
  });

  it('reports No route to host when the gateway is dark (host-down) — without prompting', async () => {
    const prompt = vi.fn(async () => 'guestpw');
    const result = sync(
      await ssh.execute(
        sshForwardEnv({ resolveInnerGateway: async () => ({ found: false, ports: [] }), prompt }),
        [`guest@${INNER_IP}`],
        new Map([['-p', '2222']]),
      ),
    );

    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toContain('No route to host');
    expect(prompt).not.toHaveBeenCalled();
  });

  it('reports Permission denied and pushes no session on a wrong deep-host password', async () => {
    const onPush = vi.fn<(session: Session) => void>();
    const result = sync(
      await ssh.execute(
        sshForwardEnv({
          authenticateInnerGateway: async () => ({ ok: false, error: 'invalid_credentials' }),
          onPush,
        }),
        [`guest@${INNER_IP}`],
        new Map([['-p', '2222']]),
      ),
    );

    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toContain('Permission denied');
    expect(onPush).not.toHaveBeenCalled();
  });

  it('reports Connection refused when the forward vanished server-side (host_unreachable)', async () => {
    const onPush = vi.fn<(session: Session) => void>();
    const result = sync(
      await ssh.execute(
        sshForwardEnv({
          authenticateInnerGateway: async () => ({ ok: false, error: 'host_unreachable' }),
          onPush,
        }),
        [`guest@${INNER_IP}`],
        new Map([['-p', '2222']]),
      ),
    );

    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toContain('Connection refused');
    expect(onPush).not.toHaveBeenCalled();
  });

  it('reports a generic Network error for a transport failure (distinct from a refused port)', async () => {
    const onPush = vi.fn<(session: Session) => void>();
    const result = sync(
      await ssh.execute(
        sshForwardEnv({
          authenticateInnerGateway: async () => ({ ok: false, error: 'network_error' }),
          onPush,
        }),
        [`guest@${INNER_IP}`],
        new Map([['-p', '2222']]),
      ),
    );

    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toContain('Network error');
    expect(onPush).not.toHaveBeenCalled();
  });
});

const HOP_ESSID = 'RIDGEMONT-OFFICE';

/** A host on `essid`'s LAN running sshd on :22, other than any in `exclude`. */
const sshHostOn = (essid: string, exclude: readonly string[] = []): LanHost => {
  const host = generateHomeLan(essid).hosts.find(
    (candidate) =>
      candidate.kind === 'machine' &&
      !exclude.includes(candidate.ip) &&
      sshdPort(buildRemoteHostFs(essid, candidate)) === 22,
  );
  if (host === undefined) throw new Error(`${essid} has no ssh host`);
  return host;
};

/** The player stands in a shell on `hop`, a box on HOP_ESSID's LAN, while their own
 *  WiFi card stays on their home network. */
const sshHopEnv = (
  hop: LanHost,
  over: EnvOver & {
    readonly kind?: Session['kind'];
    readonly authenticatePublic?: (params: PublicAuthParams) => Promise<PublicAuthResult>;
    readonly authenticateInnerGateway?: (
      params: InnerGatewayAuthParams,
    ) => Promise<PublicAuthResult>;
    readonly resolveOccupants?: (
      essid: string,
      callerMachineId?: string,
    ) => Promise<readonly OccupantProjection[]>;
    readonly authenticateSameLan?: (params: SameLanAuthParams) => Promise<PublicAuthResult>;
  } = {},
) =>
  mockCommandEnv({
    identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
    network: mockNetworkViewFromConnectivity(onlineConnectivity(ESSID)),
    session: mockSession({
      id: 'ssh-hop-1',
      machineId: asMachineId(hostMachineId(hop, HOP_ESSID)),
      userType: 'root',
      kind: over.kind ?? 'ssh',
      essid: HOP_ESSID,
    }),
    now: () => asEpochMs(NOW),
    prompt: over.prompt ?? (async () => 'hunter2'),
    scan: mockScanApi({
      resolvePublic: async () => ({ found: true, ports: [{ port: 22, service: 'ssh' }] }),
      resolveInnerGateway: async () => liveForward,
      resolveOccupants: over.resolveOccupants ?? (async () => []),
      resolveSameLan: over.resolveSameLan ?? boxUp,
      resolveOccupant: boxUp,
    }),
    ssh: mockSshApi({
      authenticate: over.authenticate ?? (async () => ({ ok: true, userType: 'root' })),
      ...(over.authenticateSameLan ? { authenticateSameLan: over.authenticateSameLan } : {}),
      authenticatePublic:
        over.authenticatePublic ??
        (async () => ({ ok: true, userType: 'root', machineId: A_MACHINE_ID, essid: A_ESSID })),
      authenticateInnerGateway:
        over.authenticateInnerGateway ??
        (async () => ({
          ok: true,
          userType: 'guest',
          machineId: DEEP_MACHINE_ID,
          essid: HOP_ESSID,
        })),
    }),
    pushSession: over.onPush ?? (() => undefined),
    setCwd: over.onCwd ?? (() => undefined),
  });

describe('man ssh', () => {
  it('tells the player a command run in a remote shell travels from that box', async () => {
    const description = ssh.manual?.description ?? '';
    expect(description).toContain('travels from that box');
    // And that home is no longer specially reachable from a foreign shell.
    expect(description).toContain('home network');
  });

  it('tells the player localhost is the box the shell is on, and shows it', () => {
    expect(ssh.manual?.description).toContain('"localhost" is the box your shell is on');
    expect(ssh.manual?.examples?.map((example) => example.command)).toContain(
      'ssh guest@localhost',
    );
  });

  it('tells the player exit steps back one hop, which is home only from the first', async () => {
    const description = ssh.manual?.description ?? '';
    expect(description).toContain('"exit" to step back to the box you came from');
    expect(description).not.toContain('back to your own machine');
  });
});

describe('ssh from a hop', () => {
  it('walks sideways onto a host on the hop’s own LAN, naming the hop as where it came from', async () => {
    const hop = sshHostOn(HOP_ESSID);
    const target = sshHostOn(HOP_ESSID, [hop.ip]);
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
      async () => ({ ok: true, userType: 'root' }),
    );
    const onPush = vi.fn<(session: Session) => void>();

    const result = sync(
      await ssh.execute(sshHopEnv(hop, { authenticate, onPush }), [`root@${target.ip}`], new Map()),
    );

    expect(result.exitCode).toBe(0);
    expect(authenticate.mock.calls[0]![0]).toEqual({
      sessionId: 'ssh-root-1700000000000',
      essid: HOP_ESSID,
      targetIp: target.ip,
      username: 'root',
      credential: { password: 'hunter2' },
      parentSessionId: 'ssh-hop-1',
      callerMachineId: hostMachineId(hop, HOP_ESSID),
    });
    expect(onPush.mock.calls[0]![0]).toEqual({
      id: 'ssh-root-1700000000000',
      playerKey: PUBKEY,
      machineId: hostMachineId(target, HOP_ESSID),
      username: 'root',
      userType: 'root',
      kind: 'ssh',
      createdAt: NOW,
      essid: HOP_ESSID,
    });
  });

  it('stays on the hop’s LAN after an su on it — the user changed, not the box', async () => {
    const hop = sshHostOn(HOP_ESSID);
    const target = sshHostOn(HOP_ESSID, [hop.ip]);
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
      async () => ({ ok: true, userType: 'root' }),
    );

    const result = sync(
      await ssh.execute(
        sshHopEnv(hop, { authenticate, kind: 'su' }),
        [`root@${target.ip}`],
        new Map(),
      ),
    );

    expect(result.exitCode).toBe(0);
    expect(authenticate.mock.calls[0]![0]).toMatchObject({ essid: HOP_ESSID, targetIp: target.ip });
  });

  it('resolves a name against the hop’s network, not the player’s home', async () => {
    const hop = sshHostOn(HOP_ESSID);
    const target = sshHostOn(HOP_ESSID, [hop.ip]);
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
      async () => ({ ok: true, userType: 'root' }),
    );

    const result = sync(
      await ssh.execute(sshHopEnv(hop, { authenticate }), [`root@${target.hostname}`], new Map()),
    );

    expect(result.exitCode).toBe(0);
    expect(authenticate.mock.calls[0]![0]).toMatchObject({ targetIp: target.ip });
  });

  it('cannot reach the player’s home LAN from a hop on another network — without prompting', async () => {
    const hop = sshHostOn(HOP_ESSID);
    const hopLan = generateHomeLan(HOP_ESSID).hosts.map((host) => host.ip);
    const home = generateHomeLan(ESSID).hosts.find(
      (host) => host.kind === 'machine' && !hopLan.includes(host.ip),
    );
    if (home === undefined) throw new Error('every home address is also on the hop LAN');
    const prompt = vi.fn(async () => 'hunter2');

    const result = sync(await ssh.execute(sshHopEnv(hop, { prompt }), [`root@${home.ip}`], new Map()));

    expect(result.lines.map((line) => line.content)).toEqual([
      `ssh: connect to host ${home.ip} port 22: No route to host`,
    ]);
    expect(result.exitCode).toBe(255);
    expect(prompt).not.toHaveBeenCalled();
  });

  it('leaves the network by a public address from the hop, naming the hop as where it came from', async () => {
    const hop = sshHostOn(HOP_ESSID);
    const authenticatePublic = vi.fn<(params: PublicAuthParams) => Promise<PublicAuthResult>>(
      async () => ({ ok: true, userType: 'root', machineId: A_MACHINE_ID, essid: A_ESSID }),
    );
    const onPush = vi.fn<(session: Session) => void>();

    const result = sync(
      await ssh.execute(
        sshHopEnv(hop, { authenticatePublic, onPush }),
        [`root@${PUBLIC_IP}`],
        new Map(),
      ),
    );

    expect(result.exitCode).toBe(0);
    expect(authenticatePublic.mock.calls[0]![0]).toEqual({
      sessionId: 'ssh-root-1700000000000',
      target: PUBLIC_IP,
      username: 'root',
      credential: { password: 'hunter2' },
      port: 22,
      parentSessionId: 'ssh-hop-1',
      sourceIp: hop.ip,
      callerMachineId: hostMachineId(hop, HOP_ESSID),
    });
    expect(onPush.mock.calls[0]![0]).toMatchObject({ machineId: A_MACHINE_ID, essid: A_ESSID });
  });

  it('reaches through a forward on the hop network’s inner gateway, from the hop', async () => {
    const hop = sshHostOn(HOP_ESSID);
    const inner = generateHomeLan(HOP_ESSID).hosts.find(
      (host) => host.kind === 'router' && Number(host.ip.split('.')[3]) !== 1,
    );
    if (inner === undefined) throw new Error(`${HOP_ESSID} has no inner gateway`);
    const authenticateInnerGateway = vi.fn<
      (params: InnerGatewayAuthParams) => Promise<PublicAuthResult>
    >(async () => ({ ok: true, userType: 'guest', machineId: DEEP_MACHINE_ID, essid: HOP_ESSID }));

    const result = sync(
      await ssh.execute(
        sshHopEnv(hop, { authenticateInnerGateway }),
        [`guest@${inner.ip}`],
        new Map([['-p', '2222']]),
      ),
    );

    expect(result.exitCode).toBe(0);
    expect(authenticateInnerGateway.mock.calls[0]![0]).toEqual({
      sessionId: 'ssh-guest-1700000000000',
      essid: HOP_ESSID,
      target: inner.ip,
      username: 'guest',
      credential: { password: 'hunter2' },
      port: 2222,
      parentSessionId: 'ssh-hop-1',
      sourceIp: hop.ip,
      callerMachineId: hostMachineId(hop, HOP_ESSID),
    });
  });

  it('logs into the hop itself by localhost, sending loopback on for the server to place', async () => {
    // The hop's live /var/run is the server's to read, not the client's: the port goes
    // along for the server to check its sshd is on it.
    const hop = sshHostOn(HOP_ESSID);
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
      async () => ({ ok: true, userType: 'guest' }),
    );
    const onPush = vi.fn<(session: Session) => void>();
    const prompt = vi.fn(async () => 'hunter2');

    const result = sync(
      await ssh.execute(
        sshHopEnv(hop, { authenticate, onPush, prompt }),
        ['guest@localhost'],
        new Map([['-p', '2222']]),
      ),
    );

    expect(result.exitCode).toBe(0);
    expect(prompt).toHaveBeenCalledWith({ message: "guest@localhost's password: ", masked: true });
    expect(authenticate.mock.calls[0]![0]).toEqual({
      sessionId: 'ssh-guest-1700000000000',
      essid: HOP_ESSID,
      targetIp: '127.0.0.1',
      port: 2222,
      username: 'guest',
      credential: { password: 'hunter2' },
      parentSessionId: 'ssh-hop-1',
      callerMachineId: hostMachineId(hop, HOP_ESSID),
    });
    expect(onPush.mock.calls[0]![0]).toMatchObject({
      machineId: hostMachineId(hop, HOP_ESSID),
      username: 'guest',
      userType: 'guest',
      essid: HOP_ESSID,
    });
  });

  it('answers to 127.0.0.1 on the hop as it does to localhost', async () => {
    const hop = sshHostOn(HOP_ESSID);
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
      async () => ({ ok: true, userType: 'guest' }),
    );

    await ssh.execute(sshHopEnv(hop, { authenticate }), ['guest@127.0.0.1'], new Map());

    expect(authenticate.mock.calls[0]![0]).toMatchObject({ targetIp: '127.0.0.1', port: 22 });
  });

  it('is refused at localhost when the hop’s sshd is not on the port', async () => {
    const hop = sshHostOn(HOP_ESSID);
    const onPush = vi.fn<(session: Session) => void>();

    const result = sync(
      await ssh.execute(
        sshHopEnv(hop, {
          authenticate: async () => ({ ok: false, error: 'host_unreachable' }),
          onPush,
        }),
        ['guest@localhost'],
        new Map(),
      ),
    );

    expect(result.lines[0]?.content).toBe(
      'ssh: connect to host localhost port 22: Connection refused',
    );
    expect(onPush).not.toHaveBeenCalled();
  });

  it('logs into the player’s workstation it stands on by localhost, through the same-LAN door', async () => {
    // A workstation is no box the network generates, so the client cannot place it;
    // its owner's lease does, and that is the same-LAN door's to read.
    const hop = sshHostOn(HOP_ESSID);
    const authenticateSameLan = vi.fn<(params: SameLanAuthParams) => Promise<PublicAuthResult>>(
      async () => ({
        ok: true,
        userType: 'guest',
        machineId: A_SAMELAN_MACHINE_ID,
        essid: HOP_ESSID,
      }),
    );
    const onPush = vi.fn<(session: Session) => void>();
    const env = sshHopEnv(hop, { authenticateSameLan, onPush });

    const result = sync(
      await ssh.execute(
        { ...env, session: { ...env.session, machineId: asMachineId(A_SAMELAN_MACHINE_ID) } },
        ['guest@localhost'],
        new Map(),
      ),
    );

    expect(result.exitCode).toBe(0);
    expect(authenticateSameLan.mock.calls[0]![0]).toEqual({
      sessionId: 'ssh-guest-1700000000000',
      essid: HOP_ESSID,
      targetIp: '127.0.0.1',
      username: 'guest',
      credential: { password: 'hunter2' },
      port: 22,
      parentSessionId: 'ssh-hop-1',
      sourceIp: null,
      callerMachineId: A_SAMELAN_MACHINE_ID,
    });
    expect(onPush.mock.calls[0]![0]).toMatchObject({
      machineId: A_SAMELAN_MACHINE_ID,
      username: 'guest',
      essid: HOP_ESSID,
    });
  });

  it('logs into a player’s workstation on the hop’s LAN, asking from the hop', async () => {
    const hop = sshHostOn(HOP_ESSID);
    const resolveOccupants = vi.fn(async () => [occupantAt(OCCUPANT_IP)]);
    const authenticateSameLan = vi.fn<(params: SameLanAuthParams) => Promise<PublicAuthResult>>(
      async () => ({
        ok: true,
        userType: 'guest',
        machineId: A_SAMELAN_MACHINE_ID,
        essid: HOP_ESSID,
      }),
    );
    const onPush = vi.fn<(session: Session) => void>();

    const result = sync(
      await ssh.execute(
        sshHopEnv(hop, { resolveOccupants, authenticateSameLan, onPush }),
        [`guest@${OCCUPANT_IP}`],
        new Map(),
      ),
    );

    expect(result.exitCode).toBe(0);
    expect(resolveOccupants).toHaveBeenCalledWith(HOP_ESSID, hostMachineId(hop, HOP_ESSID));
    expect(authenticateSameLan.mock.calls[0]![0]).toEqual({
      sessionId: 'ssh-guest-1700000000000',
      essid: HOP_ESSID,
      targetIp: OCCUPANT_IP,
      username: 'guest',
      credential: { password: 'hunter2' },
      port: 22,
      parentSessionId: 'ssh-hop-1',
      sourceIp: hop.ip,
      callerMachineId: hostMachineId(hop, HOP_ESSID),
    });
    expect(onPush.mock.calls[0]![0]).toMatchObject({
      machineId: A_SAMELAN_MACHINE_ID,
      essid: HOP_ESSID,
    });
  });
});

/**
 * A box on a deep layer stands on that layer, so its neighbours there are reached by
 * address the way a LAN hop reaches its LAN — no forward needed. A gateway reaches the
 * layer it fronts, and every box reaches the layers above it. The login goes through the
 * ordinary login call; the server works out which layer the target is on from the box
 * the shell stands on.
 */
describe('ssh from a box on a deep layer', () => {
  // Three gateways deep: an inner router on the LAN, a deep router behind it, and a
  // second deep router behind that — plus a switch on the LAN fronting a layer of its own.
  const links = chainLinks(ESSID);
  const [inner, middle] = links;
  const lanSwitch = links.find((link) => link.host.kind === 'switch');
  if (inner === undefined || middle === undefined || lanSwitch === undefined) {
    throw new Error(`${ESSID} has no such chain`);
  }
  const layerOf = (link: ChainLink) =>
    generateDeepLayer(
      ESSID,
      { machineId: link.machineId, kind: link.host.kind },
      { hangsChild: link.hangsChild },
    );
  const INNER_LAYER = layerOf(inner);
  const MIDDLE_LAYER = layerOf(middle);
  const SWITCH_LAYER = layerOf(lanSwitch);
  const INNER_LAYER_HOST_ID = hostMachineId(INNER_LAYER.host, ESSID);
  const MIDDLE_LAYER_HOST_ID = hostMachineId(MIDDLE_LAYER.host, ESSID);

  type ShellOver = EnvOver & {
    readonly fs?: Directory;
    readonly resolveDownHosts?: ScanApi['resolveDownHosts'];
  };

  const shellOn = (machineId: string, over: ShellOver = {}) =>
    mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkViewFromConnectivity(onlineConnectivity(ESSID)),
      session: mockSession({
        id: 'ssh-deep-1',
        machineId: asMachineId(machineId),
        userType: 'root',
        kind: 'ssh',
        essid: ESSID,
      }),
      now: () => asEpochMs(NOW),
      prompt: over.prompt ?? (async () => 'hunter2'),
      ssh: mockSshApi({
        authenticate: over.authenticate ?? (async () => ({ ok: true, userType: 'root' })),
      }),
      pushSession: over.onPush ?? (() => undefined),
      setCwd: over.onCwd ?? (() => undefined),
      ...(over.fs === undefined ? {} : { fs: mockFsViewFromTree(over.fs) }),
      ...(over.resolveDownHosts === undefined
        ? {}
        : { scan: mockScanApi({ resolveDownHosts: over.resolveDownHosts }) }),
    });

  const loginFrom = async (
    machineId: string,
    target: string,
    over: ShellOver = {},
    flags: ReadonlyMap<string, string | true> = new Map(),
  ) => sync(await ssh.execute(shellOn(machineId, over), [`root@${target}`], flags));

  it('reports No route to host for a box on the layer that can no longer boot — without prompting', async () => {
    // Whether a deep box was bricked is on its journal, so the server says which are down.
    const prompt = vi.fn(async () => 'hunter2');
    const resolveDownHosts = vi.fn(async () => [INNER_LAYER.host.ip]);

    const result = await loginFrom(inner.machineId, INNER_LAYER.host.ip, {
      prompt,
      resolveDownHosts,
    });

    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toBe(
      `ssh: connect to host ${INNER_LAYER.host.ip} port 22: No route to host`,
    );
    expect(prompt).not.toHaveBeenCalled();
    expect(resolveDownHosts).toHaveBeenCalledWith(ESSID, inner.machineId);
  });

  it('reaches a host on the layer a gateway fronts, landing on that host', async () => {
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
      async () => ({ ok: true, userType: 'root' }),
    );
    const onPush = vi.fn<(session: Session) => void>();

    const result = await loginFrom(inner.machineId, INNER_LAYER.host.ip, {
      authenticate,
      onPush,
    });

    expect(result.exitCode).toBe(0);
    expect(authenticate.mock.calls[0]![0]).toEqual({
      sessionId: 'ssh-root-1700000000000',
      essid: ESSID,
      targetIp: INNER_LAYER.host.ip,
      username: 'root',
      credential: { password: 'hunter2' },
      parentSessionId: 'ssh-deep-1',
      callerMachineId: inner.machineId,
    });
    expect(onPush.mock.calls[0]![0]).toEqual({
      id: 'ssh-root-1700000000000',
      playerKey: PUBKEY,
      machineId: INNER_LAYER_HOST_ID,
      username: 'root',
      userType: 'root',
      kind: 'ssh',
      createdAt: NOW,
      essid: ESSID,
    });
  });

  it('reaches the gateway beside a deep host on its own layer, landing on that gateway', async () => {
    const onPush = vi.fn<(session: Session) => void>();

    const result = await loginFrom(INNER_LAYER_HOST_ID, middle.host.ip, { onPush });

    expect(result.exitCode).toBe(0);
    expect(onPush.mock.calls[0]![0]).toMatchObject({ machineId: middle.machineId, essid: ESSID });
  });

  it('reaches a host on the layer above, out through the gateway it sits behind', async () => {
    const onPush = vi.fn<(session: Session) => void>();

    const result = await loginFrom(MIDDLE_LAYER_HOST_ID, INNER_LAYER.host.ip, { onPush });

    expect(result.exitCode).toBe(0);
    expect(onPush.mock.calls[0]![0]).toMatchObject({ machineId: INNER_LAYER_HOST_ID });
  });

  it('finds no host at a layer’s .1 — the gateway is reached at its address above', async () => {
    const prompt = vi.fn(async () => 'hunter2');

    const result = await loginFrom(INNER_LAYER_HOST_ID, `${INNER_LAYER.subnet}.1`, { prompt });

    expect(result.lines.map((line) => line.content)).toEqual([
      `ssh: connect to host ${INNER_LAYER.subnet}.1 port 22: No route to host`,
    ]);
    expect(result.exitCode).toBe(255);
    expect(prompt).not.toHaveBeenCalled();
  });

  it('cannot reach a layer below the one a gateway fronts without a forward', async () => {
    const prompt = vi.fn(async () => 'hunter2');

    const result = await loginFrom(inner.machineId, MIDDLE_LAYER.host.ip, { prompt });

    expect(result.lines[0]?.content).toBe(
      `ssh: connect to host ${MIDDLE_LAYER.host.ip} port 22: No route to host`,
    );
    expect(prompt).not.toHaveBeenCalled();
  });

  it('cannot reach a deep layer from the player’s own box', async () => {
    const prompt = vi.fn(async () => 'hunter2');

    const result = sync(
      await ssh.execute(sshEnv({ prompt }), [`root@${INNER_LAYER.host.ip}`], new Map()),
    );

    expect(result.lines[0]?.content).toBe(
      `ssh: connect to host ${INNER_LAYER.host.ip} port 22: No route to host`,
    );
    expect(prompt).not.toHaveBeenCalled();
  });

  it('refuses a port the layer host does not serve, without prompting', async () => {
    const prompt = vi.fn(async () => 'hunter2');

    const result = await loginFrom(
      INNER_LAYER_HOST_ID,
      middle.host.ip,
      { prompt },
      new Map([['-p', '2222']]),
    );

    expect(result.lines[0]?.content).toBe(
      `ssh: connect to host ${middle.host.ip} port 2222: Connection refused`,
    );
    expect(prompt).not.toHaveBeenCalled();
  });

  it('refuses a port the layer host serves something other than ssh on', async () => {
    const prompt = vi.fn(async () => 'hunter2');
    const mysql = resolveDeepScanHosts(ESSID, inner, buildDirectory({}))
      .hosts.find((entry) => entry.host.ip === INNER_LAYER.host.ip)
      ?.ports.find((open) => open.service !== 'ssh');
    if (mysql === undefined) throw new Error('the layer serves nothing but ssh');

    const result = await loginFrom(
      inner.machineId,
      INNER_LAYER.host.ip,
      { prompt },
      new Map([['-p', String(mysql.port)]]),
    );

    expect(result.lines[0]?.content).toBe(
      `ssh: connect to host ${INNER_LAYER.host.ip} port ${mysql.port}: Connection refused`,
    );
    expect(prompt).not.toHaveBeenCalled();
  });

  it('refuses a port the switch fronting the layer denies, and lets it through once reopened', async () => {
    const switchFs = (...denied: readonly number[]): Directory =>
      buildDirectory({
        etc: buildDirectory({
          switch: buildDirectory({
            'acl.conf': buildFile(denied.map((port) => `deny ${port}`).join('\n')),
          }),
        }),
      });

    const denied = await loginFrom(lanSwitch.machineId, SWITCH_LAYER.host.ip, {
      fs: switchFs(22),
    });
    const reopened = await loginFrom(lanSwitch.machineId, SWITCH_LAYER.host.ip, {
      fs: switchFs(),
    });

    expect(denied.lines[0]?.content).toBe(
      `ssh: connect to host ${SWITCH_LAYER.host.ip} port 22: Connection refused`,
    );
    expect(reopened.exitCode).toBe(0);
  });

  it('pushes no session when the layer host refuses the password', async () => {
    const onPush = vi.fn<(session: Session) => void>();

    const result = await loginFrom(inner.machineId, INNER_LAYER.host.ip, {
      authenticate: async () => ({ ok: false, error: 'invalid_credentials' }),
      onPush,
    });

    expect(result.lines[0]?.content).toBe('Permission denied (password).');
    expect(onPush).not.toHaveBeenCalled();
  });
});

/**
 * `ssh <user>@localhost` at home — the box the shell stands on is the player's own, so
 * the login is answered from its own tree, as an own-box `su` is: its own sshd has to
 * be listening on the asked port, the password is checked against its own
 * `/etc/passwd`, and the session lands on the same machine without moving the shell
 * off it. sshd records the attempt in the box's own auth.log, from the address the box
 * was reached BY.
 */
const OWN_MACHINE_ID = OWN_BOX.machineId;
const GUEST_PASSWORD = OWN_BOX.guestPassword;
const ROOT_PASSWORD = OWN_BOX.rootPassword;

type OwnBoxOver = {
  readonly sshdPort?: number | null;
  readonly online?: boolean;
  readonly prompt?: (options: {
    readonly message: string;
    readonly masked?: boolean;
  }) => Promise<string>;
  readonly onPush?: (session: Session) => void;
  readonly onCwd?: (path: string) => void;
  readonly onLog?: (event: AuthLogEvent) => void;
};

const ownBoxEnv = ({ prompt, onPush, onCwd, ...options }: OwnBoxOver = {}) =>
  ownBoxEnvFor(options, {
    ...(prompt === undefined ? {} : { prompt }),
    // The own box is answered from its own tree: no network seam is asked anything.
    ssh: mockSshApi({
      authenticate: async () => {
        throw new Error('the own box never asks the LAN door');
      },
      authenticateSameLan: async () => {
        throw new Error('the own box never asks the same-LAN door');
      },
    }),
    pushSession: onPush ?? (() => undefined),
    setCwd: onCwd ?? (() => undefined),
  });

describe('ssh to the box the shell stands on, at home', () => {
  it('logs into the own box as the named account and lands in its home', async () => {
    const onPush = vi.fn<(session: Session) => void>();
    const onCwd = vi.fn<(path: string) => void>();
    const result = sync(
      await ssh.execute(ownBoxEnv({ onPush, onCwd }), ['guest@localhost'], new Map()),
    );
    expect(result.exitCode).toBe(0);
    expect(result.lines).toEqual([]);
    expect(onPush).toHaveBeenCalledWith({
      id: `ssh-guest-${NOW}`,
      playerKey: asPlayerKeyHex(PUBKEY),
      machineId: OWN_MACHINE_ID,
      username: 'guest',
      userType: 'guest',
      kind: 'ssh',
      createdAt: NOW,
      // Still at home: the login changed the user, not the box the shell stands on.
      essid: null,
    });
    expect(onCwd).toHaveBeenCalledWith('/home/guest');
  });

  it('exits 130 and pushes no session when the password prompt is cancelled, recording nothing', async () => {
    const onPush = vi.fn<(session: Session) => void>();
    const onLog = vi.fn<(event: AuthLogEvent) => void>();
    const result = sync(
      await ssh.execute(
        ownBoxEnv({ onPush, onLog, prompt: async () => Promise.reject(new Error('aborted')) }),
        ['guest@localhost'],
        new Map(),
      ),
    );
    expect(result.exitCode).toBe(130);
    expect(result.lines).toEqual([]);
    expect(onPush).not.toHaveBeenCalled();
    expect(onLog).not.toHaveBeenCalled();
  });

  it('is not the own box from a hop: localhost there names the hop, not the tree at home', async () => {
    const onPush = vi.fn<(session: Session) => void>();
    const onLog = vi.fn<(event: AuthLogEvent) => void>();
    const env = ownBoxEnv({ onPush, onLog });
    await ssh
      .execute(
        { ...env, session: { ...env.session, machineId: asMachineId('hop-box'), essid: ESSID } },
        ['guest@localhost'],
        new Map(),
      )
      .catch(() => undefined);
    expect(onLog).not.toHaveBeenCalled();
    expect(onPush).not.toHaveBeenCalledWith(expect.objectContaining({ machineId: 'hop-box' }));
  });

  it('asks for the password the way sshd does, masked', async () => {
    const prompt = vi.fn(async () => GUEST_PASSWORD);
    await ssh.execute(ownBoxEnv({ prompt }), ['guest@localhost'], new Map());
    expect(prompt).toHaveBeenCalledWith({ message: "guest@localhost's password: ", masked: true });
  });

  it('answers to 127.0.0.1 as it does to localhost', async () => {
    const onPush = vi.fn<(session: Session) => void>();
    const result = sync(await ssh.execute(ownBoxEnv({ onPush }), ['guest@127.0.0.1'], new Map()));
    expect(result.exitCode).toBe(0);
    expect(onPush).toHaveBeenCalledWith(expect.objectContaining({ machineId: OWN_MACHINE_ID }));
  });

  it('answers to its own leased address', async () => {
    const onPush = vi.fn<(session: Session) => void>();
    const result = sync(await ssh.execute(ownBoxEnv({ onPush }), [`guest@${selfIp}`], new Map()));
    expect(result.exitCode).toBe(0);
    expect(onPush).toHaveBeenCalledWith(expect.objectContaining({ machineId: OWN_MACHINE_ID }));
  });

  it('records the accepted login in its own auth.log, from loopback', async () => {
    const onLog = vi.fn<(event: AuthLogEvent) => void>();
    await ssh.execute(ownBoxEnv({ onLog }), ['guest@localhost'], new Map());
    expect(onLog).toHaveBeenCalledWith({
      kind: 'doorLogin',
      door: 'ssh',
      machineId: OWN_MACHINE_ID,
      user: 'guest',
      fromIp: '127.0.0.1',
      outcome: 'success',
      hostname: 'skylab',
    });
  });

  it('records a login by its leased address as coming from that address', async () => {
    const onLog = vi.fn<(event: AuthLogEvent) => void>();
    await ssh.execute(ownBoxEnv({ onLog }), [`guest@${selfIp}`], new Map());
    expect(onLog).toHaveBeenCalledWith(expect.objectContaining({ fromIp: selfIp }));
  });

  it('refuses a wrong password, records the failure and pushes no session', async () => {
    const onPush = vi.fn<(session: Session) => void>();
    const onLog = vi.fn<(event: AuthLogEvent) => void>();
    const result = sync(
      await ssh.execute(
        ownBoxEnv({ onPush, onLog, prompt: async () => 'wrong' }),
        ['guest@localhost'],
        new Map(),
      ),
    );
    expect(result.exitCode).toBe(255);
    expect(result.lines[0]?.content).toBe('Permission denied (password).');
    expect(onPush).not.toHaveBeenCalled();
    expect(onLog).toHaveBeenCalledWith(
      expect.objectContaining({ user: 'guest', outcome: 'failure' }),
    );
  });

  it('refuses an account with no password, whatever is typed — sshd permits no empty password', async () => {
    const onPush = vi.fn<(session: Session) => void>();
    const result = sync(
      await ssh.execute(
        ownBoxEnv({ onPush, prompt: async () => '' }),
        ['alice@localhost'],
        new Map(),
      ),
    );
    expect(result.lines[0]?.content).toBe('Permission denied (password).');
    expect(onPush).not.toHaveBeenCalled();
  });

  it('refuses an account the box does not have, and records the attempt', async () => {
    const onPush = vi.fn<(session: Session) => void>();
    const onLog = vi.fn<(event: AuthLogEvent) => void>();
    const result = sync(
      await ssh.execute(ownBoxEnv({ onPush, onLog }), ['mallory@localhost'], new Map()),
    );
    expect(result.lines[0]?.content).toBe('Permission denied (password).');
    expect(onPush).not.toHaveBeenCalled();
    expect(onLog).toHaveBeenCalledWith(
      expect.objectContaining({ user: 'mallory', outcome: 'failure' }),
    );
  });

  it('lands a root login in /root as root', async () => {
    const onPush = vi.fn<(session: Session) => void>();
    const onCwd = vi.fn<(path: string) => void>();
    await ssh.execute(
      ownBoxEnv({ onPush, onCwd, prompt: async () => ROOT_PASSWORD }),
      ['root@localhost'],
      new Map(),
    );
    expect(onPush).toHaveBeenCalledWith(
      expect.objectContaining({ username: 'root', userType: 'root' }),
    );
    expect(onCwd).toHaveBeenCalledWith('/root');
  });

  it('is refused without a prompt when the own sshd is not running', async () => {
    const prompt = vi.fn(async () => GUEST_PASSWORD);
    const onLog = vi.fn<(event: AuthLogEvent) => void>();
    const result = sync(
      await ssh.execute(
        ownBoxEnv({ sshdPort: null, prompt, onLog }),
        ['guest@localhost'],
        new Map(),
      ),
    );
    expect(result.lines[0]?.content).toBe(
      'ssh: connect to host localhost port 22: Connection refused',
    );
    expect(prompt).not.toHaveBeenCalled();
    expect(onLog).not.toHaveBeenCalled();
  });

  it('honours -p: an sshd on 2222 answers -p 2222 and refuses the default port', async () => {
    const onPort = sync(
      await ssh.execute(
        ownBoxEnv({ sshdPort: 2222 }),
        ['guest@localhost'],
        new Map([['-p', '2222']]),
      ),
    );
    expect(onPort.exitCode).toBe(0);
    const offPort = sync(
      await ssh.execute(ownBoxEnv({ sshdPort: 2222 }), ['guest@localhost'], new Map()),
    );
    expect(offPort.lines[0]?.content).toBe(
      'ssh: connect to host localhost port 22: Connection refused',
    );
  });

  it('reaches localhost with the WiFi down — loopback needs no network', async () => {
    const onPush = vi.fn<(session: Session) => void>();
    const result = sync(
      await ssh.execute(ownBoxEnv({ online: false, onPush }), ['guest@localhost'], new Map()),
    );
    expect(result.exitCode).toBe(0);
    expect(onPush).toHaveBeenCalledWith(expect.objectContaining({ machineId: OWN_MACHINE_ID }));
  });

  it('cannot reach its leased address with the WiFi down — offline it holds none', async () => {
    const result = sync(
      await ssh.execute(ownBoxEnv({ online: false }), [`guest@${selfIp}`], new Map()),
    );
    expect(result.lines[0]?.content).toBe(
      `ssh: connect to host ${selfIp} port 22: Network is unreachable`,
    );
  });
});

/**
 * A key on the box the shell stands on is offered before any password: `~/.ssh/id_ed25519`
 * by default, or the file `-i` names. An accepted key logs in with no prompt; a refused one
 * falls through to the password prompt, as real ssh does.
 */
const KEY = testKeyPair();

/** A box whose root holds `KEY` at the default path, plus any other files given. */
const keyedFs = (
  extra: Parameters<typeof buildDirectory>[0] = {},
  view: { readonly userType?: 'root' | 'guest'; readonly cwd?: string } = {},
) =>
  mockFsViewFromTree(
    buildDirectory({
      root: buildDirectory({ '.ssh': buildDirectory({ id_ed25519: buildFile(KEY.privateKey) }) }),
      ...extra,
    }),
    { userType: view.userType ?? 'root', cwd: asAbsPath(view.cwd ?? '/root') },
  );

/** The credential a login handed its seam, whichever door it went through. */
const offeringKey = (params: { readonly credential: DoorCredential }): DoorCredential =>
  params.credential;

describe('ssh with a key', () => {
  it('offers ~/.ssh/id_ed25519 first and lands without asking for a password', async () => {
    const { sshHost } = pickHosts();
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
      async () => ({ ok: true, userType: 'root' }),
    );
    const prompt = vi.fn(async () => 'hunter2');
    const onPush = vi.fn<(session: Session) => void>();
    const env = { ...sshEnv({ authenticate, prompt, onPush }), fs: keyedFs() };

    const result = sync(await ssh.execute(env, [`root@${sshHost.ip}`], new Map()));

    expect(result.exitCode).toBe(0);
    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(offeringKey(authenticate.mock.calls[0]![0])).toEqual({ privateKey: KEY.privateKey });
    expect(prompt).not.toHaveBeenCalled();
    expect(onPush).toHaveBeenCalledTimes(1);
  });

  it('asks for the password when the key is refused, and logs in on it', async () => {
    const { sshHost } = pickHosts();
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
      async (params) =>
        'privateKey' in params.credential
          ? { ok: false, error: 'invalid_credentials' }
          : { ok: true, userType: 'root' },
    );
    const prompt = vi.fn(async () => 'hunter2');
    const env = { ...sshEnv({ authenticate, prompt }), fs: keyedFs() };

    const result = sync(await ssh.execute(env, [`root@${sshHost.ip}`], new Map()));

    expect(result.exitCode).toBe(0);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(authenticate.mock.calls.map(([params]) => params.credential)).toEqual([
      { privateKey: KEY.privateKey },
      { password: 'hunter2' },
    ]);
  });

  it('is refused when neither the key nor the password is taken', async () => {
    const { sshHost } = pickHosts();
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
      async () => ({ ok: false, error: 'invalid_credentials' }),
    );
    const env = { ...sshEnv({ authenticate }), fs: keyedFs() };

    const result = sync(await ssh.execute(env, [`root@${sshHost.ip}`], new Map()));

    expect(result.exitCode).toBe(255);
    expect(result.lines.map((line) => line.content)).toEqual(['Permission denied (password).']);
    expect(authenticate).toHaveBeenCalledTimes(2);
  });

  it('asks for no password when the door is gone rather than the key refused', async () => {
    const { sshHost } = pickHosts();
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
      async () => ({ ok: false, error: 'host_unreachable' }),
    );
    const prompt = vi.fn(async () => 'hunter2');
    const env = { ...sshEnv({ authenticate, prompt }), fs: keyedFs() };

    const result = sync(await ssh.execute(env, [`root@${sshHost.ip}`], new Map()));

    expect(result.lines.map((line) => line.content)).toEqual([
      `ssh: connect to host ${sshHost.ip} port 22: Connection refused`,
    ]);
    expect(prompt).not.toHaveBeenCalled();
    expect(authenticate).toHaveBeenCalledTimes(1);
  });

  it('asks for the password straight away when the box holds no key', async () => {
    const { sshHost } = pickHosts();
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
      async () => ({ ok: true, userType: 'root' }),
    );
    const env = { ...sshEnv({ authenticate }), fs: mockFsViewFromTree(buildDirectory({})) };

    sync(await ssh.execute(env, [`root@${sshHost.ip}`], new Map()));

    expect(authenticate.mock.calls.map(([params]) => params.credential)).toEqual([
      { password: 'hunter2' },
    ]);
  });

  it('offers the file -i names, relative to where the shell stands, instead of the default', async () => {
    const { sshHost } = pickHosts();
    const stolen = testKeyPair(7);
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
      async () => ({ ok: true, userType: 'root' }),
    );
    const env = {
      ...sshEnv({ authenticate }),
      fs: keyedFs({ tmp: buildDirectory({ loot: buildFile(stolen.privateKey) }) }, { cwd: '/tmp' }),
    };

    // Through the shell's own flag parser, so `-i` is proven to be a flag ssh takes.
    const bound = bindFlags([`root@${sshHost.ip}`, '-i', 'loot'], ssh.flags ?? {});
    if (!bound.ok) throw new Error(bound.error);
    sync(await ssh.execute(env, bound.positional, bound.flags));

    expect(offeringKey(authenticate.mock.calls[0]![0])).toEqual({ privateKey: stolen.privateKey });
  });

  it('warns about a missing -i file and goes on to the password', async () => {
    const { sshHost } = pickHosts();
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
      async () => ({ ok: true, userType: 'root' }),
    );
    const warnings: string[] = [];
    const env = {
      ...sshEnv({ authenticate }),
      fs: keyedFs(),
      output: { text: () => {}, error: (line: string) => warnings.push(line), dim: () => {} },
    };

    const result = sync(
      await ssh.execute(env, [`root@${sshHost.ip}`], new Map([['-i', 'nowhere']])),
    );

    expect(result.exitCode).toBe(0);
    expect(warnings).toEqual([
      'Warning: Identity file nowhere not accessible: No such file or directory.',
    ]);
    expect(authenticate.mock.calls.map(([params]) => params.credential)).toEqual([
      { password: 'hunter2' },
    ]);
  });

  it('warns about a -i file the shell cannot read and goes on to the password', async () => {
    const { sshHost } = pickHosts();
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
      async () => ({ ok: true, userType: 'guest' }),
    );
    const warnings: string[] = [];
    const env = {
      ...sshEnv({ authenticate }),
      session: mockSession({
        id: 'su-root-1',
        machineId: asMachineId('skylab-deadbeef'),
        userType: 'guest',
      }),
      fs: keyedFs({}, { userType: 'guest', cwd: '/' }),
      output: { text: () => {}, error: (line: string) => warnings.push(line), dim: () => {} },
    };

    sync(
      await ssh.execute(env, [`guest@${sshHost.ip}`], new Map([['-i', '/root/.ssh/id_ed25519']])),
    );

    expect(warnings).toEqual([
      'Warning: Identity file /root/.ssh/id_ed25519 not accessible: Permission denied.',
    ]);
    expect(authenticate.mock.calls.map(([params]) => params.credential)).toEqual([
      { password: 'hunter2' },
    ]);
  });

  it('offers the key to another player’s box by its public address', async () => {
    const authenticatePublic = vi.fn<(params: PublicAuthParams) => Promise<PublicAuthResult>>(
      async () => ({ ok: true, userType: 'guest', machineId: A_MACHINE_ID, essid: A_ESSID }),
    );
    const prompt = vi.fn(async () => 'guestpw');
    const env = { ...sshPublicEnv({ authenticatePublic, prompt }), fs: keyedFs() };

    const result = sync(await ssh.execute(env, [`guest@${PUBLIC_IP}`], new Map()));

    expect(result.exitCode).toBe(0);
    expect(offeringKey(authenticatePublic.mock.calls[0]![0])).toEqual({
      privateKey: KEY.privateKey,
    });
    expect(prompt).not.toHaveBeenCalled();
  });

  it('offers the key to a fellow occupant’s box on the same LAN', async () => {
    const authenticateSameLan = vi.fn<(params: SameLanAuthParams) => Promise<PublicAuthResult>>(
      async () => ({ ok: true, userType: 'guest', machineId: A_SAMELAN_MACHINE_ID, essid: ESSID }),
    );
    const prompt = vi.fn(async () => 'guestpw');
    const env = { ...sshSameLanEnv({ authenticateSameLan, prompt }), fs: keyedFs() };

    const result = sync(await ssh.execute(env, [`guest@${OCCUPANT_IP}`], new Map()));

    expect(result.exitCode).toBe(0);
    expect(offeringKey(authenticateSameLan.mock.calls[0]![0])).toEqual({
      privateKey: KEY.privateKey,
    });
    expect(prompt).not.toHaveBeenCalled();
  });

  it('offers the key to a deep box through an inner gateway’s forward', async () => {
    const authenticateInnerGateway = vi.fn<
      (params: InnerGatewayAuthParams) => Promise<PublicAuthResult>
    >(async () => ({ ok: true, userType: 'guest', machineId: DEEP_MACHINE_ID, essid: ESSID }));
    const prompt = vi.fn(async () => 'guestpw');
    const env = { ...sshForwardEnv({ authenticateInnerGateway, prompt }), fs: keyedFs() };

    const result = sync(await ssh.execute(env, [`guest@${INNER_IP}`], new Map([['-p', '2222']])));

    expect(result.exitCode).toBe(0);
    expect(offeringKey(authenticateInnerGateway.mock.calls[0]![0])).toEqual({
      privateKey: KEY.privateKey,
    });
    expect(prompt).not.toHaveBeenCalled();
  });
});

describe('ssh with a key to the box the shell stands on, at home', () => {
  /** The own box with alice holding `KEY` and guest's home listing `listed`. */
  const keyedOwnBox = (listed: string) =>
    mockFsViewFromTree(
      applyPatches(ownBoxTree(), [
        { path: '/home/alice/.ssh/id_ed25519', content: KEY.privateKey, owner: 'alice' },
        { path: '/home/guest/.ssh/authorized_keys', content: `${listed}\n`, owner: 'guest' },
      ]),
      { userType: 'user', cwd: asAbsPath('/home/alice') },
    );

  it('lets the key in with no password and records it as a key login', async () => {
    const onLog = vi.fn<(event: AuthLogEvent) => void>();
    const prompt = vi.fn(async () => OWN_BOX.guestPassword);
    const env = { ...ownBoxEnv({ onLog, prompt }), fs: keyedOwnBox(KEY.publicKey) };

    const result = sync(await ssh.execute(env, ['guest@localhost'], new Map()));

    expect(result.exitCode).toBe(0);
    expect(prompt).not.toHaveBeenCalled();
    expect(onLog).toHaveBeenCalledTimes(1);
    expect(onLog).toHaveBeenCalledWith({
      kind: 'doorLogin',
      door: 'ssh',
      machineId: OWN_MACHINE_ID,
      user: 'guest',
      fromIp: '127.0.0.1',
      outcome: 'success',
      hostname: 'skylab',
      keyFingerprint: KEY.fingerprint,
    });
  });

  it('records nothing of a key file that is no key, only the password that follows it', async () => {
    const onLog = vi.fn<(event: AuthLogEvent) => void>();
    const fs = mockFsViewFromTree(
      applyPatches(ownBoxTree(), [
        { path: '/home/alice/.ssh/id_ed25519', content: 'not a key at all\n', owner: 'alice' },
      ]),
      { userType: 'user', cwd: asAbsPath('/home/alice') },
    );
    const env = { ...ownBoxEnv({ onLog }), fs };

    const result = sync(await ssh.execute(env, ['guest@localhost'], new Map()));

    expect(result.exitCode).toBe(0);
    expect(onLog).toHaveBeenCalledTimes(1);
  });

  it('records nothing of a refused key, only the password that follows it', async () => {
    const onLog = vi.fn<(event: AuthLogEvent) => void>();
    const prompt = vi.fn(async () => OWN_BOX.guestPassword);
    const env = { ...ownBoxEnv({ onLog, prompt }), fs: keyedOwnBox(testKeyPair(9).publicKey) };

    const result = sync(await ssh.execute(env, ['guest@localhost'], new Map()));

    expect(result.exitCode).toBe(0);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(onLog).toHaveBeenCalledTimes(1);
    expect(onLog).toHaveBeenCalledWith(
      expect.not.objectContaining({ keyFingerprint: expect.anything() }),
    );
  });
});
