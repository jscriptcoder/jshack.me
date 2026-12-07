import { describe, expect, it, vi } from 'vitest';
import { ftp } from './ftp.js';
import { nmap } from './nmap.js';
import { runFtpLine } from './ftpShell.js';
import {
  mockCommandEnv,
  mockFsViewFromTree,
  mockFtpApi,
  mockIdentity,
  mockNetworkView,
  mockNetworkViewFromConnectivity,
  mockPatchApi,
  mockScanApi,
  mockSession,
} from '../../test/factories/commandEnv.js';
import { buildDirectory, buildFile } from '../../test/factories/filesystem.js';
import { OWN_BOX, ownBoxEnv, ownBoxTree, type OwnBoxOptions } from '../../test/factories/ownBox.js';
import { withFiles } from '../generation/baseFs.js';
import { applyPatches, type Patch } from '../filesystem/applyPatches.js';
import { defaultFilePermissions } from '../filesystem/defaultPermissions.js';
import { generateHomeLan, type LanHost } from '../generation/generateHomeLan.js';
import { buildRemoteHostFs } from '../generation/remoteHostFs.js';
import { hostMachineId } from '../generation/remoteHostId.js';
import { chainLinks } from '../generation/lanTopology.js';
import { resolveDeepScanHosts } from '../scan/deepScanHosts.js';
import { readOpenPorts } from '../services/pidfile.js';
import { assignHomeNetwork } from '../network/homeNetwork.js';
import { buildColdStartConnectivity, type ConnectivityState } from '../network/interfaces.js';
import { asAbsPath, asEpochMs, asMachineId, asPlayerKeyHex } from '../types.js';
import type { AbsPath, UserType } from '../types.js';
import type {
  AuthLogEvent,
  CommandEnv,
  CommandResult,
  PublicAuthParams,
  FtpTransfer,
  PatchResult,
  PublicAuthResult,
  RemoteAuthParams,
  RemoteAuthResult,
  SameLanAuthParams,
  Session,
  TerminalLine,
} from './types.js';
import type { OccupantProjection } from '../network/resolveOccupants.js';
import { SERVICE_CATALOG } from '../services/serviceCatalog.js';
import { buildEntry, formatDpkgStatus } from '../packages/dpkgStatus.js';

/**
 * `ftp <host>` — the second door. It authenticates against the SAME `/etc/passwd`
 * `ssh` does, through the same server endpoint, and the tier that comes back is the
 * tier the credential carries. What differs is where the player ends up: an ftp
 * login is a PARALLEL session held alongside the shell they are standing in, not a
 * hop stacked on top of it, so the hop chain and the cwd are untouched and `quit`
 * hands the same shell back.
 */

const PUBKEY = 'a'.repeat(64);
const ESSID = 'BEAN-THERE-WIFI';
const THEIR_ESSID = 'SKYLAB-HOME';
const NOW = 1700000000000;

const onlineConnectivity = (essid: string): ConnectivityState => {
  const cold = buildColdStartConnectivity(PUBKEY);
  const wlan0 = cold.interfaces.get('wlan0');
  if (wlan0 === undefined || wlan0.kind !== 'wireless') throw new Error('no wlan0');
  const { localIp } = assignHomeNetwork(PUBKEY, essid);
  return {
    interfaces: new Map(cold.interfaces).set('wlan0', {
      ...wlan0,
      association: { essid, bssid: 'AA:BB:CC:DD:EE:FF' },
      ipv4: localIp,
    }),
  };
};

/** A generated host that runs the ftp daemon, and one that does not — only some
 *  roll it, which is the whole point of a second door. */
const pickHosts = (): { readonly ftpHost: LanHost; readonly noFtpHost: LanHost } => {
  let ftpHost: LanHost | undefined;
  let noFtpHost: LanHost | undefined;
  for (const host of generateHomeLan(ESSID).hosts) {
    if (host.kind !== 'machine') continue;
    const serves = readOpenPorts(buildRemoteHostFs(ESSID, host)).some(
      (open) => open.service === 'ftp',
    );
    if (serves && ftpHost === undefined) ftpHost = host;
    if (!serves && noFtpHost === undefined) noFtpHost = host;
  }
  if (ftpHost === undefined || noFtpHost === undefined) {
    throw new Error('need an ftp-serving and a non-serving host');
  }
  return { ftpHost, noFtpHost };
};

type EnvOver = {
  readonly authenticate?: (params: RemoteAuthParams) => Promise<RemoteAuthResult>;
  readonly authenticateSameLan?: (params: SameLanAuthParams) => Promise<PublicAuthResult>;
  readonly prompt?: (opts: { message: string; masked: boolean }) => Promise<string>;
  readonly onEnter?: (session: Session) => void;
  readonly onLeave?: () => void;
  readonly onPush?: (session: Session) => void;
  readonly onCwd?: (path: string) => void;
};

const ftpEnv = (over: EnvOver = {}) =>
  mockCommandEnv({
    identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
    network: mockNetworkViewFromConnectivity(onlineConnectivity(ESSID)),
    session: mockSession({
      id: 'su-root-1',
      machineId: asMachineId('skylab-deadbeef'),
      username: 'alice',
      userType: 'root',
    }),
    now: () => asEpochMs(NOW),
    // Distinct answers per prompt: a Name and a Password that read the same would
    // let the two be swapped without a test noticing.
    prompt: over.prompt ?? (async ({ masked }) => (masked ? 'hunter2' : 'alice')),
    ftp: mockFtpApi({
      authenticate: over.authenticate ?? (async () => ({ ok: true, userType: 'guest' })),
      enter: over.onEnter ?? (() => undefined),
      leave: over.onLeave ?? (() => undefined),
    }),
    pushSession: over.onPush ?? (() => undefined),
    setCwd: over.onCwd ?? (() => undefined),
  });

const sync = (result: CommandResult) => {
  if (result.kind !== 'sync') throw new Error('expected a sync result');
  return result;
};

/** Run `ftp` the way the terminal shows it: what it prints while it runs and each
 *  prompt it asks, in the order they reach the screen, then the lines it ends with.
 *  The order is the behaviour: a daemon greets before it asks for a password. */
const login = async (
  env: CommandEnv,
  args: readonly string[],
  flags: ReadonlyMap<string, string | true>,
): Promise<CommandResult> => {
  const screen: TerminalLine[] = [];
  const shown: CommandEnv = {
    ...env,
    output: {
      text: (content) => screen.push({ kind: 'text', content }),
      error: (content) => screen.push({ kind: 'error', content }),
      dim: (content) => screen.push({ kind: 'dim', content }),
    },
    prompt: (opts) => {
      screen.push({ kind: 'prompt', content: opts.message });
      return env.prompt(opts);
    },
  };
  const result = sync(await ftp.execute(shown, args, flags));
  return { ...result, lines: [...screen, ...result.lines] };
};

const linesOf = (result: CommandResult): string =>
  sync(result)
    .lines.map((line) => line.content)
    .join('\n');

/** The vsftpd version `nmap -sV` shows for the ftp door on `port` of `ip` from this
 *  shell, as the PORT table prints it after the product name. */
const scannedFtpVersion = async (
  env: CommandEnv,
  ip: string,
  port = 21,
): Promise<string | undefined> => {
  const result = await nmap.execute(env, [ip], new Map([['-sV', true]]));
  if (result.kind !== 'async') throw new Error(`nmap answered ${result.kind}`);
  const lines: string[] = [];
  for await (const line of result.lines) lines.push(line.content);
  return lines
    .find((line) => line.startsWith(`${port}/tcp `) && / ftp /.test(line))
    ?.match(/vsftpd (\S+)/)?.[1];
};

/** The daemon's `220` line, as the login printed it. */
const bannerOf = (result: CommandResult): string | undefined =>
  sync(result)
    .lines.map((line) => line.content)
    .find((line) => line.startsWith('220 '));

/** Whether the daemon's `220` reached the screen before the first prompt did: true
 *  only for a door this side saw open before it asked for anything. */
const greetsBeforeAsking = (result: CommandResult): boolean => {
  const lines = sync(result).lines;
  const banner = lines.findIndex((line) => line.content.startsWith('220 '));
  const asked = lines.findIndex((line) => line.kind === 'prompt');
  return banner !== -1 && asked !== -1 && banner < asked;
};

/** A version scan's port row for the box's vsftpd, upgraded past the version it shipped. */
const UPGRADED_FTP = { port: 21, service: 'ftp', version: 'vsftpd 3.0.7' } as const;

describe('ftp', () => {
  it('lets the player in and holds the session alongside the shell, moving nothing', async () => {
    const { ftpHost } = pickHosts();
    const entered = vi.fn();
    const pushed = vi.fn();
    const moved = vi.fn();
    const env = ftpEnv({ onEnter: entered, onPush: pushed, onCwd: moved });

    const result = await login(env, [ftpHost.ip], new Map());

    expect(linesOf(result)).toContain('230 Login successful');
    expect(sync(result).exitCode).toBe(0);
    // The session lands on the TARGET's machine id at the tier the server derived —
    // the client never claims one.
    expect(entered.mock.calls[0]![0]).toMatchObject({
      machineId: hostMachineId(ftpHost, ESSID),
      username: 'alice',
      userType: 'guest',
      kind: 'ftp',
      essid: ESSID,
    });
    // Parallel, not pushed: the hop chain and the cwd are exactly as they were.
    expect(pushed).not.toHaveBeenCalled();
    expect(moved).not.toHaveBeenCalled();
  });

  it('sends the password to the server and never decides the tier itself', async () => {
    const { ftpHost } = pickHosts();
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(async () => ({
      ok: true,
      userType: 'user',
    }));
    const env = ftpEnv({
      authenticate,
      prompt: async ({ masked }) => (masked ? 'letmein' : 'guest'),
    });

    await login(env, [ftpHost.ip], new Map());

    expect(authenticate.mock.calls[0]![0]).toMatchObject({
      essid: ESSID,
      targetIp: ftpHost.ip,
      username: 'guest',
      credential: { password: 'letmein' },
    });
  });

  it('takes the account from the command line when given one, asking only for the password', async () => {
    const { ftpHost } = pickHosts();
    const prompt = vi.fn<(opts: { message: string; masked: boolean }) => Promise<string>>(
      async () => 'hunter2',
    );
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(async () => ({
      ok: true,
      userType: 'guest',
    }));
    const env = ftpEnv({ prompt, authenticate });

    await login(env, [ftpHost.ip, 'guest'], new Map());

    expect(prompt).toHaveBeenCalledTimes(1);
    expect(prompt.mock.calls[0]![0].masked).toBe(true);
    expect(authenticate.mock.calls[0]![0].username).toBe('guest');
  });

  it('refuses a bad credential with 530 and holds no session', async () => {
    const { ftpHost } = pickHosts();
    const entered = vi.fn();
    const env = ftpEnv({
      authenticate: async () => ({ ok: false, error: 'invalid_credentials' }),
      onEnter: entered,
    });

    const result = await login(env, [ftpHost.ip], new Map());

    // The daemon's refusal is an error line, so the terminal shows it as one.
    expect(sync(result).lines.at(-1)).toEqual({ kind: 'error', content: '530 Login incorrect.' });
    expect(sync(result).exitCode).not.toBe(0);
    expect(entered).not.toHaveBeenCalled();
  });

  it('greets with the daemon banner before asking for anything', async () => {
    const { ftpHost } = pickHosts();
    const env = mockCommandEnv({
      ...ftpEnv(),
      scan: mockScanApi({ resolveSameLan: async () => ({ found: true, ports: [UPGRADED_FTP] }) }),
    });

    const result = await login(env, [ftpHost.ip], new Map());
    const screen = sync(result).lines.map((line) => line.content);

    // A daemon greets on connect, so a player sees the box answer before typing a word.
    expect(screen).toEqual([
      `Connected to ${ftpHost.ip}.`,
      '220 (vsFTPd 3.0.7)',
      `Name (${ftpHost.ip}:alice): `,
      'Password: ',
      '230 Login successful.',
    ]);
    expect(sync(result).lines.at(-1)).toEqual({ kind: 'text', content: '230 Login successful.' });
  });

  it('tells the target which address the connection came from, never leaving it to guess', async () => {
    const { ftpHost } = pickHosts();
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(async () => ({
      ok: true,
      userType: 'guest',
    }));

    await login(ftpEnv({ authenticate }), [ftpHost.ip], new Map());

    // The defender's log line is evidence, so the address it names is the server's to
    // derive from the player's own lease — never a claim this side makes.
    expect(authenticate.mock.calls[0]![0]).not.toHaveProperty('sourceIp');
    // The id the session is minted with is what `quit` later ends server-side, so an
    // empty one would leave the row open forever.
    expect(authenticate.mock.calls[0]![0].sessionId).toMatch(/^ftp-alice-\d+$/);
  });

  it('does not blame the password when the server could not be reached', async () => {
    const { ftpHost } = pickHosts();
    const env = ftpEnv({ authenticate: async () => ({ ok: false, error: 'network_error' }) });

    const failure = linesOf(await login(env, [ftpHost.ip], new Map()));

    // "530 Login incorrect" would send the player hunting for a credential that was
    // never the problem, and "Connection refused" would contradict the greeting already
    // on the screen: the daemon answered, then the connection went.
    expect(failure).not.toContain('530');
    expect(failure).toContain('421 Service not available, remote server has closed connection.');
  });

  it('logs in to a host typed as a NAME exactly as it does by address', async () => {
    const { ftpHost } = pickHosts();
    const entered = vi.fn();

    const result = await login(ftpEnv({ onEnter: entered }), [ftpHost.hostname], new Map());

    expect(linesOf(result)).toContain('230 Login successful');
    expect(entered.mock.calls[0]![0]).toMatchObject({
      machineId: hostMachineId(ftpHost, ESSID),
    });
  });

  it('refuses to connect at all while the machine is offline', async () => {
    const prompt = vi.fn(async () => 'hunter2');
    const env = mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkView({ isOnline: () => false, interfaces: () => [] }),
      prompt,
    });

    expect(linesOf(await login(env, ['192.168.220.25'], new Map()))).toContain(
      'Network is unreachable',
    );
    // A password typed at a machine with no network is a password typed at nothing.
    expect(prompt).not.toHaveBeenCalled();
  });

  it('refuses while the radio is up but joined to nothing', async () => {
    const prompt = vi.fn(async () => 'hunter2');
    // Online, but no association: there is no ESSID to resolve a LAN from, so there
    // is no host to reach — a distinct state from being offline entirely.
    const env = mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkViewFromConnectivity(buildColdStartConnectivity(PUBKEY)),
      prompt,
    });

    expect(linesOf(await login(env, ['192.168.220.25'], new Map()))).toContain(
      'Network is unreachable',
    );
    expect(prompt).not.toHaveBeenCalled();
  });

  it('holds no session when the player aborts at the password prompt', async () => {
    const { ftpHost } = pickHosts();
    const entered = vi.fn();
    const authenticate = vi.fn(async () => ({ ok: true, userType: 'guest' }) as RemoteAuthResult);
    const env = ftpEnv({
      prompt: async ({ masked }) => {
        if (masked) throw new DOMException('prompt cancelled', 'AbortError');
        return 'alice';
      },
      authenticate,
      onEnter: entered,
    });

    const result = await login(env, [ftpHost.ip], new Map());

    expect(sync(result).exitCode).toBe(130);
    expect(authenticate).not.toHaveBeenCalled();
    expect(entered).not.toHaveBeenCalled();
  });

  it('refuses a host running no ftp daemon before asking for anything', async () => {
    const { noFtpHost } = pickHosts();
    const prompt = vi.fn(async () => 'hunter2');
    const authenticate = vi.fn(async () => ({ ok: true, userType: 'guest' }) as RemoteAuthResult);
    const env = ftpEnv({ prompt, authenticate });

    const result = await login(env, [noFtpHost.ip], new Map());

    expect(linesOf(result)).toContain('Connection refused');
    // No door, no password typed at it — a prompt would leak that the box exists.
    expect(prompt).not.toHaveBeenCalled();
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('reports no route to a target that is not a host on the LAN', async () => {
    const env = ftpEnv();

    expect(linesOf(await login(env, ['192.168.99.99'], new Map()))).toContain('No route to host');
  });

  /**
   * The same door, on somebody else's machine. A public IP names an ACCESS POINT, so
   * the player knocks on the port its owner forwarded — reachability comes from the
   * server (nothing about a stranger's box is derivable locally) and the login lands
   * on the real machine id behind the forward.
   */
  describe('across the network', () => {
    const THEIR_PUBLIC_IP = '87.0.113.7';
    const THEIR_BOX = 'workstation-a1b2c3d4';

    type PublicOver = {
      readonly ports?: readonly { readonly port: number; readonly service: string }[];
      readonly found?: boolean;
      readonly authenticatePublic?: (
        params: PublicAuthParams,
      ) => Promise<PublicAuthResult>;
      readonly onEnter?: (session: Session) => void;
    };

    const publicEnv = (over: PublicOver = {}) => {
      const base = ftpEnv({ ...(over.onEnter === undefined ? {} : { onEnter: over.onEnter }) });
      return mockCommandEnv({
        ...base,
        scan: mockScanApi({
          resolvePublic: async () => ({
            found: over.found ?? true,
            ports: over.ports ?? [{ port: 2121, service: 'ftp' }],
          }),
        }),
        ftp: mockFtpApi({
          ...base.ftp,
          authenticatePublic:
            over.authenticatePublic ??
            (async () => ({ ok: true, userType: 'guest', machineId: THEIR_BOX, essid: THEIR_ESSID })),
        }),
      });
    };

    it('reaches the door behind a forward and holds the session on the box it opened', async () => {
      const entered = vi.fn();
      const authenticatePublic = vi.fn<(params: PublicAuthParams) => Promise<PublicAuthResult>>(
        async () => ({ ok: true, userType: 'guest', machineId: THEIR_BOX, essid: THEIR_ESSID }),
      );
      const env = publicEnv({ onEnter: entered, authenticatePublic });

      const result = await login(env, [THEIR_PUBLIC_IP, 'guest'], new Map([['-p', '2121']]));

      expect(linesOf(result)).toContain('230 Login successful');
      // The resolution showed this daemon on the port, so it greets before it asks.
      expect(greetsBeforeAsking(result)).toBe(true);
      expect(authenticatePublic.mock.calls[0]![0]).toMatchObject({
        target: THEIR_PUBLIC_IP,
        port: 2121,
        username: 'guest',
        credential: { password: 'hunter2' },
      });
      // The session lands on the machine id the SERVER resolved behind the forward —
      // the client has no way to know which box a stranger's port reaches.
      expect(entered.mock.calls[0]![0]).toMatchObject({
        machineId: THEIR_BOX,
        userType: 'guest',
        kind: 'ftp',
        // On the network the server says that box is on, not the caller's own.
        essid: THEIR_ESSID,
      });
    });

    it('names the box the player is standing on, so the target learns where the visit came from', async () => {
      const authenticatePublic = vi.fn<(params: PublicAuthParams) => Promise<PublicAuthResult>>(
        async () => ({ ok: true, userType: 'guest', machineId: THEIR_BOX, essid: THEIR_ESSID }),
      );

      await login(
        publicEnv({ authenticatePublic }),
        [THEIR_PUBLIC_IP, 'guest'],
        new Map([['-p', '2121']]),
      );

      // Without it the server can only derive the address the player OWNS, which is a
      // lie the moment they are attacking from somebody else's box.
      expect(authenticatePublic.mock.calls[0]![0].callerMachineId).toBe('skylab-deadbeef');
    });

    it('knocks on the ftp port when the player names none', async () => {
      const authenticatePublic = vi.fn<(params: PublicAuthParams) => Promise<PublicAuthResult>>(
        async () => ({ ok: true, userType: 'guest', machineId: THEIR_BOX, essid: THEIR_ESSID }),
      );

      await login(
        publicEnv({ authenticatePublic, ports: [{ port: 21, service: 'ftp' }] }),
        [THEIR_PUBLIC_IP, 'guest'],
        new Map(),
      );

      // 21, not ssh's 22: the default belongs to the door being opened.
      expect(authenticatePublic.mock.calls[0]![0].port).toBe(21);
    });

    it('falls back to the ftp port when -p carries nothing usable', async () => {
      const authenticatePublic = vi.fn<(params: PublicAuthParams) => Promise<PublicAuthResult>>(
        async () => ({ ok: true, userType: 'guest', machineId: THEIR_BOX, essid: THEIR_ESSID }),
      );
      const ports = [{ port: 21, service: 'ftp' }];

      // A bare `-p`, then a word where a number belongs. A typo must land on the
      // door's own port rather than knocking on NaN.
      await login(
        publicEnv({ authenticatePublic, ports }),
        [THEIR_PUBLIC_IP, 'guest'],
        new Map([['-p', true]]),
      );
      await login(
        publicEnv({ authenticatePublic, ports }),
        [THEIR_PUBLIC_IP, 'guest'],
        new Map([['-p', 'twentyone']]),
      );
      // `0` is not a port, and neither is a negative one.
      await login(
        publicEnv({ authenticatePublic, ports }),
        [THEIR_PUBLIC_IP, 'guest'],
        new Map([['-p', '0']]),
      );
      await login(
        publicEnv({ authenticatePublic, ports }),
        [THEIR_PUBLIC_IP, 'guest'],
        new Map([['-p', '-1']]),
      );

      expect(authenticatePublic.mock.calls.map(([params]) => params.port)).toEqual([21, 21, 21, 21]);
    });

    it('knocks only on the port the player named, even when their box publishes others', async () => {
      const authenticatePublic = vi.fn<(params: PublicAuthParams) => Promise<PublicAuthResult>>(
        async () => ({ ok: true, userType: 'guest', machineId: THEIR_BOX, essid: THEIR_ESSID }),
      );
      const env = publicEnv({
        authenticatePublic,
        ports: [
          { port: 2222, service: 'ssh' },
          { port: 2121, service: 'ftp' },
        ],
      });

      await login(env, [THEIR_PUBLIC_IP, 'guest'], new Map([['-p', '2121']]));

      // One published forward being a different door must not close the one asked for.
      expect(authenticatePublic.mock.calls[0]![0].port).toBe(2121);
    });

    it('refuses a port their box answers nothing on, even though it serves ftp elsewhere', async () => {
      const authenticatePublic = vi.fn<(params: PublicAuthParams) => Promise<PublicAuthResult>>();
      const env = publicEnv({ authenticatePublic, ports: [{ port: 21, service: 'ftp' }] });

      const result = await login(env, [THEIR_PUBLIC_IP, 'guest'], new Map([['-p', '2121']]));

      // A forward names ONE port. Their :21 being open says nothing about their :2121,
      // which from outside is simply not published.
      expect(linesOf(result)).toContain('Connection refused');
      expect(authenticatePublic).not.toHaveBeenCalled();
    });

    it('holds nothing when the player aborts at a cross-network password prompt', async () => {
      const entered = vi.fn();
      const authenticatePublic = vi.fn<(params: PublicAuthParams) => Promise<PublicAuthResult>>();
      const base = publicEnv({ onEnter: entered, authenticatePublic });
      const env = mockCommandEnv({
        ...base,
        prompt: async () => {
          throw new Error('aborted');
        },
      });

      const result = await login(env, [THEIR_PUBLIC_IP, 'guest'], new Map([['-p', '2121']]));

      expect(sync(result).exitCode).toBe(130);
      // Nothing was sent, so there is nothing to hold — and nothing for the far side
      // to have recorded either.
      expect(authenticatePublic).not.toHaveBeenCalled();
      expect(entered).not.toHaveBeenCalled();
    });

    it('refuses when the port the player named is answered by something other than ftp', async () => {
      const authenticatePublic = vi.fn<(params: PublicAuthParams) => Promise<PublicAuthResult>>();
      const env = publicEnv({ authenticatePublic, ports: [{ port: 2121, service: 'ssh' }] });

      const result = await login(env, [THEIR_PUBLIC_IP, 'guest'], new Map([['-p', '2121']]));

      expect(linesOf(result)).toContain('Connection refused');
      // Nothing was typed at a door that isn't there — a password sent to a stranger's
      // sshd is a password handed over for nothing.
      expect(authenticatePublic).not.toHaveBeenCalled();
    });

    it('reports no route to a public address the world answers for nobody', async () => {
      const authenticatePublic = vi.fn<(params: PublicAuthParams) => Promise<PublicAuthResult>>();
      const env = publicEnv({ authenticatePublic, found: false });

      const result = await login(env, [THEIR_PUBLIC_IP, 'guest'], new Map([['-p', '2121']]));

      expect(linesOf(result)).toContain('No route to host');
      expect(authenticatePublic).not.toHaveBeenCalled();
    });

    it('refuses a cracked credential the far side rejects, holding no session', async () => {
      const entered = vi.fn();
      const env = publicEnv({
        onEnter: entered,
        authenticatePublic: async () => ({ ok: false, error: 'invalid_credentials' }),
      });

      const result = await login(env, [THEIR_PUBLIC_IP, 'guest'], new Map([['-p', '2121']]));

      expect(linesOf(result)).toContain('530 Login incorrect');
      expect(entered).not.toHaveBeenCalled();
    });
  });

  it('needs a host to connect to', async () => {
    expect(linesOf(await login(ftpEnv(), [], new Map()))).toContain('usage:');
  });
});

describe('the ftp> prompt', () => {
  const shellEnv = (over: EnvOver = {}) => ftpEnv(over);

  it('says goodbye on quit and drops the session', async () => {
    const left = vi.fn();

    const result = await runFtpLine(shellEnv({ onLeave: left }), 'quit');

    expect(linesOf(result)).toContain('221 Goodbye');
    expect(left).toHaveBeenCalledTimes(1);
  });

  it('treats bye as quit — both are how a real client is left', async () => {
    const left = vi.fn();

    const result = await runFtpLine(shellEnv({ onLeave: left }), 'bye');

    expect(linesOf(result)).toContain('221 Goodbye');
    expect(left).toHaveBeenCalledTimes(1);
  });

  it('lists the commands it actually has', async () => {
    const listing = linesOf(await runFtpLine(shellEnv(), 'help'));

    expect(listing).toContain('quit');
    expect(listing).toContain('help');
  });

  it('opens its listing with the commands, promising no abbreviations it does not take', async () => {
    const env = shellEnv();

    const listing = linesOf(await runFtpLine(env, 'help'));

    // Real clients open with "Commands may be abbreviated." This one takes only whole
    // names, so the promise would send a player typing `l` or `dir` into ?Invalid command.
    expect(listing.startsWith('Commands are:')).toBe(true);
    expect(listing).not.toContain('abbreviated');
    expect(linesOf(await runFtpLine(env, 'dir'))).toContain('?Invalid command');
  });

  it('refuses a shell command instead of running it', async () => {
    const left = vi.fn();

    // `cat` is a real command of the OUTER shell. At `ftp>` it must not reach it:
    // falling through would run it against the machine the player is standing on
    // while they believe they are looking at the remote.
    const result = await runFtpLine(shellEnv({ onLeave: left }), 'cat /etc/passwd');

    expect(linesOf(result)).toContain('?Invalid command');
    expect(sync(result).exitCode).not.toBe(0);
    expect(left).not.toHaveBeenCalled();
  });

  it('ignores an empty line rather than complaining at it', async () => {
    const result = await runFtpLine(shellEnv(), '   ');

    expect(sync(result).lines).toEqual([]);
    expect(sync(result).exitCode).toBe(0);
  });
});

/**
 * Two machines are in the room and the prompt has to keep them apart: the remote
 * one the credential bought, and the origin the player never left. The fixtures
 * below make them disagree about everything they can — different entries, different
 * starting directories — because a mix-up that answers the same either way is a
 * mix-up no test can see.
 */
const REMOTE_TREE = buildDirectory({
  etc: buildDirectory({ passwd: buildFile('root:x:0:0::/root:/bin/bash\n') }),
  home: buildDirectory({
    guest: buildDirectory(
      {
        // Readable by the tier that logs in, or a `get` of it would be testing the
        // refusal rather than the transfer.
        'remote-loot.txt': buildFile('theirs', { perms: { read: ['root', 'user', 'guest'] } }),
      },
      { owner: 'guest' },
    ),
  }),
  // Sealed above the guest tier, so the same path answers differently to two
  // credentials — the only way a test can tell "the tier decided" from "the door
  // decided".
  vault: buildDirectory(
    { 'sealed.txt': buildFile('classified', { perms: { read: ['root', 'user'] } }) },
    { owner: 'root', perms: { read: ['root', 'user'], execute: ['root', 'user'] } },
  ),
});

const ORIGIN_TREE = buildDirectory({
  home: buildDirectory({
    alice: buildDirectory(
      {
        'origin-notes.txt': buildFile('mine'),
        // Readable by the tier the player is standing at, or a `put` of it would be
        // testing the origin read's refusal rather than the transfer.
        'origin-drop.txt': buildFile('take this', {
          perms: { read: ['root', 'user', 'guest'] },
        }),
        // Root's own, so the origin half has something the player genuinely cannot
        // send — the mirror of the remote file the credential cannot take.
        'origin-sealed.txt': buildFile('not yours', { perms: { read: ['root'] } }),
      },
      { owner: 'alice' },
    ),
  }),
  tmp: buildDirectory({ 'origin-scratch.txt': buildFile('scratch') }),
});

const REMOTE_HOME = asAbsPath('/home/guest');
const ORIGIN_HOME = asAbsPath('/home/alice');

/** A cwd that can move — the UI's signal in miniature, so `cd` and `lcd` are
 *  observed through what the NEXT command sees rather than through a spy. */
const movableCwd = (start: AbsPath) => {
  let current = start;
  return {
    read: (): AbsPath => current,
    set: (path: AbsPath): void => {
      current = path;
    },
  };
};

const browsingEnv = (over: { readonly remoteTier?: UserType } = {}) => {
  const remote = movableCwd(REMOTE_HOME);
  const origin = movableCwd(ORIGIN_HOME);
  const env = mockCommandEnv({
    session: mockSession({ username: 'alice', userType: 'user' }),
    fs: mockFsViewFromTree(ORIGIN_TREE, { userType: 'user', cwd: origin.read }),
    setCwd: origin.set,
    ftp: mockFtpApi({
      fs: mockFsViewFromTree(REMOTE_TREE, {
        userType: over.remoteTier ?? 'guest',
        cwd: remote.read,
      }),
      setCwd: remote.set,
    }),
  });
  return { env, remote, origin };
};

describe('looking around from the ftp> prompt', () => {
  it('answers ls from the remote machine and lls from the box the player is standing on', async () => {
    const { env } = browsingEnv();

    const remoteListing = linesOf(await runFtpLine(env, 'ls'));
    const originListing = linesOf(await runFtpLine(env, 'lls'));

    expect(remoteListing).toContain('remote-loot.txt');
    expect(remoteListing).not.toContain('origin-notes.txt');
    expect(originListing).toContain('origin-notes.txt');
    expect(originListing).not.toContain('remote-loot.txt');
  });

  it('reports the remote directory to pwd and the origin one to lpwd', async () => {
    const { env } = browsingEnv();

    expect(linesOf(await runFtpLine(env, 'pwd'))).toContain('/home/guest');
    expect(linesOf(await runFtpLine(env, 'pwd'))).not.toContain('/home/alice');
    expect(linesOf(await runFtpLine(env, 'lpwd'))).toContain('/home/alice');
    expect(linesOf(await runFtpLine(env, 'lpwd'))).not.toContain('/home/guest');
  });

  it('moves only the remote directory on cd, leaving the origin where it was', async () => {
    const { env } = browsingEnv();

    const moved = await runFtpLine(env, 'cd /etc');

    expect(linesOf(moved)).toContain('250 Directory successfully changed.');
    expect(linesOf(await runFtpLine(env, 'ls'))).toContain('passwd');
    expect(linesOf(await runFtpLine(env, 'pwd'))).toContain('/etc');
    // The origin never moved: the player is standing where they were the whole time.
    expect(linesOf(await runFtpLine(env, 'lpwd'))).toContain('/home/alice');
    expect(linesOf(await runFtpLine(env, 'lls'))).toContain('origin-notes.txt');
  });

  it('moves only the origin directory on lcd, leaving the remote where it was', async () => {
    const { env } = browsingEnv();

    const moved = await runFtpLine(env, 'lcd /tmp');

    expect(linesOf(moved)).toContain('/tmp');
    expect(linesOf(await runFtpLine(env, 'lls'))).toContain('origin-scratch.txt');
    expect(linesOf(await runFtpLine(env, 'lpwd'))).toContain('/tmp');
    // The remote never moved.
    expect(linesOf(await runFtpLine(env, 'pwd'))).toContain('/home/guest');
    expect(linesOf(await runFtpLine(env, 'ls'))).toContain('remote-loot.txt');
  });

  it('refuses a remote directory that is not there, and stays where it was', async () => {
    const { env } = browsingEnv();

    const refused = await runFtpLine(env, 'cd /nowhere');

    expect(linesOf(refused)).toContain('550 Failed to change directory.');
    expect(sync(refused).exitCode).not.toBe(0);
    expect(linesOf(await runFtpLine(env, 'pwd'))).toContain('/home/guest');
  });

  it('lets the tier the credential bought decide what the remote shows, not the door', async () => {
    const asGuest = await runFtpLine(browsingEnv().env, 'ls /vault');
    const asUser = await runFtpLine(browsingEnv({ remoteTier: 'user' }).env, 'ls /vault');

    // The same path, the same command, two credentials — and only the second one
    // sees it. Refused exactly as it would be over ssh, because it IS that refusal.
    expect(linesOf(asGuest)).toContain('Permission denied');
    expect(sync(asGuest).exitCode).not.toBe(0);
    expect(linesOf(asUser)).toContain('sealed.txt');
    expect(sync(asUser).exitCode).toBe(0);
  });

  it('takes the listing flags the shell takes, on both machines', async () => {
    const { env } = browsingEnv();

    // -l is the shape a real client's listing arrives in; proving it on BOTH sides
    // stops one arm from quietly parsing a flag as a path.
    expect(linesOf(await runFtpLine(env, 'ls -l'))).toContain('remote-loot.txt');
    expect(linesOf(await runFtpLine(env, 'ls -l'))).toContain('-rw');
    expect(linesOf(await runFtpLine(env, 'lls -l'))).toContain('origin-notes.txt');
    expect(linesOf(await runFtpLine(env, 'lls -l'))).toContain('-rw');
  });

  it('names both directions in help, so a player can find the machine they are on', async () => {
    const listing = linesOf(await runFtpLine(browsingEnv().env, 'help'));

    expect(listing).toContain('lls');
    expect(listing).toContain('lcd');
    expect(listing).toContain('lpwd');
  });

  it('answers ? the way a real client does, with the same listing help gives', async () => {
    const { env } = browsingEnv();

    expect(linesOf(await runFtpLine(env, '?'))).toBe(linesOf(await runFtpLine(env, 'help')));
  });

  it('reads a line the way a player types it, spacing and all', async () => {
    const { env } = browsingEnv();

    // Leading space and a doubled gap are what hands produce; neither may swallow
    // the command or turn the argument into an empty path pointing at the cwd.
    expect(linesOf(await runFtpLine(env, '  ls  /etc'))).toContain('passwd');
    expect(linesOf(await runFtpLine(env, '  ls  /etc'))).not.toContain('remote-loot.txt');
  });

  it('asks for the directory rather than guessing when cd is given none', async () => {
    const { env } = browsingEnv();

    const remote = await runFtpLine(env, 'cd');
    const origin = await runFtpLine(env, 'lcd');

    expect(linesOf(remote)).toContain('usage: cd remote-directory');
    expect(linesOf(origin)).toContain('usage: lcd local-directory');
    // Neither machine moved on the way to being told off.
    expect(linesOf(await runFtpLine(env, 'pwd'))).toContain('/home/guest');
    expect(linesOf(await runFtpLine(env, 'lpwd'))).toContain('/home/alice');
  });
});

/**
 * Two machines that can both be WRITTEN to: each `write` lands a real `Patch` in its
 * own journal, and every line is answered by an env rebuilt over those journals
 * applied — which is what the UI does per command. A transfer is then proved by
 * finding the file afterwards rather than by watching the call that claimed to send
 * it, on whichever machine was supposed to receive it.
 *
 * The two journals are held apart on purpose: a `get` that wrote to the remote, or a
 * `put` that wrote to the origin, would be a transfer that never crossed anything —
 * and one shared journal could not tell either apart from success.
 */
const transferEnv = (
  over: {
    readonly remoteTier?: UserType;
    /** What the origin's own write answers, when it refuses. */
    readonly refuseWrite?: Extract<PatchResult, { readonly ok: false }>['error'];
    /** What the far side's write answers, when it refuses. */
    readonly refuseRemoteWrite?: Extract<PatchResult, { readonly ok: false }>['error'];
    readonly onRecord?: (transfer: FtpTransfer) => void;
    readonly onLeave?: () => void;
    /** The server row the prompt holds; `null` for a login answered without one. */
    readonly sessionId?: string | null;
    /** What the server answers when asked which of the player's sessions are open. */
    readonly openSessionIds?: () => Promise<ReadonlySet<string> | null>;
  } = {},
) => {
  const remote = movableCwd(REMOTE_HOME);
  const origin = movableCwd(ORIGIN_HOME);
  let journal: readonly Patch[] = [];
  let remoteJournal: readonly Patch[] = [];
  const writes: { path: string; isNew: boolean | undefined }[] = [];
  const remoteWrites: { path: string; isNew: boolean | undefined }[] = [];

  const originFs = () =>
    mockFsViewFromTree(applyPatches(ORIGIN_TREE, journal), {
      userType: 'user',
      cwd: origin.read,
    });

  const remoteFs = () =>
    mockFsViewFromTree(applyPatches(REMOTE_TREE, remoteJournal), {
      userType: over.remoteTier ?? 'guest',
      cwd: remote.read,
    });

  const buildEnv = () =>
    mockCommandEnv({
      session: mockSession({ username: 'alice', userType: 'user' }),
      fs: originFs(),
      setCwd: origin.set,
      patches: {
        ...mockPatchApi(),
        write: async (path, content, options) => {
          if (over.refuseWrite !== undefined) return { ok: false, error: over.refuseWrite };
          writes.push({ path, isNew: options?.isNew });
          // Owner and permissions stamped the way the real adapter stamps them, so
          // the file the next command reads is the one production would have stored.
          journal = [
            ...journal,
            { path, content, owner: 'alice', permissions: defaultFilePermissions('user') },
          ];
          return { ok: true };
        },
      },
      ftp: mockFtpApi({
        fs: remoteFs(),
        setCwd: remote.set,
        // The remote write is the SERVER's decision in production — L1 on the session
        // row, then L2 at the tier the credential bought. Here it is a stub, which is
        // exactly why the tier claim itself belongs to the wire-check and not to this
        // file: what these tests prove is what the command does with either answer.
        write: async (path, content, options) => {
          if (over.refuseRemoteWrite !== undefined) {
            return { ok: false, error: over.refuseRemoteWrite };
          }
          remoteWrites.push({ path, isNew: options?.isNew });
          remoteJournal = [
            ...remoteJournal,
            {
              path,
              content,
              owner: 'guest',
              permissions: defaultFilePermissions(over.remoteTier ?? 'guest'),
            },
          ];
          return { ok: true };
        },
        ...(over.onRecord === undefined ? {} : { recordTransfer: over.onRecord }),
        ...(over.onLeave === undefined ? {} : { leave: over.onLeave }),
        sessionId: over.sessionId === undefined ? FTP_SESSION_ID : over.sessionId,
      }),
      ...(over.openSessionIds === undefined
        ? {}
        : { chain: { openSessionIds: over.openSessionIds } }),
    });

  return {
    run: (line: string) => runFtpLine(buildEnv(), line),
    originFs,
    remoteFs,
    writes: (): readonly { path: string; isNew: boolean | undefined }[] => writes,
    remoteWrites: (): readonly { path: string; isNew: boolean | undefined }[] => remoteWrites,
  };
};

const FTP_SESSION_ID = 'ftp-row-1';

const LOOT = '/home/guest/remote-loot.txt';

describe('taking a file from the ftp> prompt', () => {
  it('lands the remote file on the origin machine, where the shell can read it', async () => {
    const { run, originFs } = transferEnv();

    const taken = await run('get /home/guest/remote-loot.txt');

    expect(linesOf(taken)).toContain('226 Transfer complete.');
    // The file being THERE is the claim. A `get` that only printed a success line
    // would satisfy any assertion made on its own output.
    expect(originFs().read(asAbsPath('/home/alice/remote-loot.txt'))).toEqual({
      ok: true,
      content: 'theirs',
    });
  });

  it('says how many bytes arrived, and where they came from', async () => {
    const { run } = transferEnv();

    const taken = linesOf(await run(`get ${LOOT}`));

    // Both machines named on the transfer line: the whole hazard of this prompt is
    // not knowing which box you just touched.
    expect(taken).toContain(`local: /home/alice/remote-loot.txt remote: ${LOOT}`);
    expect(taken).toContain('6 bytes received.');
  });

  it('lands the file where lcd left the player, not where the shell was when ftp ran', async () => {
    const { run, originFs } = transferEnv();

    await run('lcd /tmp');
    await run(`get ${LOOT}`);

    expect(originFs().read(asAbsPath('/tmp/remote-loot.txt'))).toEqual({
      ok: true,
      content: 'theirs',
    });
    expect(originFs().read(asAbsPath('/home/alice/remote-loot.txt'))).toEqual({
      ok: false,
      error: 'not_found',
    });
  });

  it('takes the local name when given one, rather than the remote basename', async () => {
    const { run, originFs } = transferEnv();

    await run(`get ${LOOT} loot-copy.txt`);

    expect(originFs().read(asAbsPath('/home/alice/loot-copy.txt'))).toEqual({
      ok: true,
      content: 'theirs',
    });
  });

  it('overwrites an origin file that is already there, and the byte count shows it', async () => {
    const { run, originFs } = transferEnv();

    const taken = linesOf(await run(`get ${LOOT} origin-notes.txt`));

    // 'mine' (4 bytes) becomes 'theirs' (6) — the count is what makes an overwrite
    // visible, which is why it is printed rather than a bare success.
    expect(originFs().read(asAbsPath('/home/alice/origin-notes.txt'))).toEqual({
      ok: true,
      content: 'theirs',
    });
    expect(taken).toContain('6 bytes received.');
  });

  it('marks a file it created as new, and an overwrite as not', async () => {
    const { run, writes } = transferEnv();

    await run(`get ${LOOT}`);
    await run(`get ${LOOT} origin-notes.txt`);

    // The journal has to know which rows it invented: a `rm` of a file `get` created
    // must delete the row, while a `rm` of one it overwrote must leave a tombstone
    // or the original would come back from the base filesystem.
    expect(writes()).toEqual([
      { path: '/home/alice/remote-loot.txt', isNew: true },
      { path: '/home/alice/origin-notes.txt', isNew: undefined },
    ]);
  });

  it('refuses a remote file the tier cannot read, and writes nothing locally', async () => {
    const sealed = transferEnv();
    const asUser = transferEnv({ remoteTier: 'user' });

    const refused = await sealed.run('get /vault/sealed.txt');
    await asUser.run('get /vault/sealed.txt');

    expect(linesOf(refused)).toContain('550 Failed to open file.');
    expect(sync(refused).exitCode).not.toBe(0);
    expect(sealed.originFs().read(asAbsPath('/home/alice/sealed.txt'))).toEqual({
      ok: false,
      error: 'not_found',
    });
    // The absence above means something only because the very same line DOES land
    // the file one tier up — otherwise it would pass against a `get` that never worked.
    expect(asUser.originFs().read(asAbsPath('/home/alice/sealed.txt'))).toEqual({
      ok: true,
      content: 'classified',
    });
  });

  it('refuses a remote file that is not there with the same answer a sealed one gets', async () => {
    const { run } = transferEnv();

    // Telling "no such file" from "not for you" apart would map out a stranger's box
    // from outside the tier allowed to see it — the same reason `cd` collapses them.
    expect(linesOf(await run('get /vault/nothing-here.txt'))).toContain(
      '550 Failed to open file.',
    );
  });

  it('asks for the file rather than guessing when get is given none', async () => {
    const { run, writes } = transferEnv();

    expect(linesOf(await run('get'))).toContain('usage: get remote-file [local-file]');
    expect(writes()).toEqual([]);
  });

  it('reports a local write the origin refused instead of claiming the transfer worked', async () => {
    const { run } = transferEnv({ refuseWrite: 'permission_denied' });

    const refused = await run(`get ${LOOT}`);

    expect(linesOf(refused)).toContain('local: /home/alice/remote-loot.txt: Permission denied');
    // The bytes crossed and then had nowhere to go. Announcing 226 anyway would tell
    // a player they hold a file that is not on their disk.
    expect(linesOf(refused)).not.toContain('226 Transfer complete.');
    expect(sync(refused).exitCode).not.toBe(0);
  });

  it('says a file too big to keep is too large, rather than an I/O error', async () => {
    const { run } = transferEnv({ refuseWrite: 'too_large' });

    const refused = await run(`get ${LOOT}`);

    // Nothing went wrong on the way: the file arrived and is simply bigger than one save
    // can hold, and an I/O error would send the player to retry a transfer that cannot
    // ever land.
    expect(linesOf(refused)).toContain('local: /home/alice/remote-loot.txt: File too large');
    expect(linesOf(refused)).not.toContain('226 Transfer complete.');
    expect(sync(refused).exitCode).not.toBe(0);
  });

  it('refuses to land the file where a directory stands on the origin, and records nothing', async () => {
    const recorded = vi.fn();
    const { run, originFs, writes } = transferEnv({ onRecord: recorded });

    const refused = await run(`get ${LOOT} /tmp`);

    // Landed at the directory's own path, the file would replace the directory and
    // everything in it.
    expect(linesOf(refused)).toContain('local: /tmp: Is a directory');
    expect(linesOf(refused)).not.toContain('226 Transfer complete.');
    expect(sync(refused).exitCode).not.toBe(0);
    expect(writes()).toEqual([]);
    expect(originFs().list(asAbsPath('/tmp'))).toEqual({
      ok: true,
      entries: ['origin-scratch.txt'],
    });
    expect(recorded).not.toHaveBeenCalled();
  });

  it('tells the box what left it, naming the remote path and the byte count', async () => {
    const recorded = vi.fn();
    const { run } = transferEnv({ onRecord: recorded });

    // The local name is the player's business; the REMOTE path is what the owner's
    // log has to name, or a defender reading it learns nothing about their own box.
    await run(`get ${LOOT} somewhere-else.txt`);

    expect(recorded).toHaveBeenCalledWith({ direction: 'download', path: LOOT, bytes: 6 });
  });

  it('records nothing when the file never left — refused, or with nowhere to land', async () => {
    const afterRefusedRead = vi.fn();
    const afterRefusedWrite = vi.fn();

    await transferEnv({ onRecord: afterRefusedRead }).run('get /vault/sealed.txt');
    await transferEnv({ onRecord: afterRefusedWrite, refuseWrite: 'permission_denied' }).run(
      `get ${LOOT}`,
    );

    // A download line for a file the player does not hold is a false entry in
    // someone else's evidence — the one thing this log must never carry.
    expect(afterRefusedRead).not.toHaveBeenCalled();
    expect(afterRefusedWrite).not.toHaveBeenCalled();
  });

  it('names get in help, so a player can find the reason they logged in', async () => {
    const { run } = transferEnv();

    expect(linesOf(await run('help'))).toContain('get');
  });
});

const DROP = '/home/alice/origin-drop.txt';

describe('leaving a file at the ftp> prompt', () => {
  it('lands the origin file on the REMOTE machine, where that box can read it', async () => {
    const { run, remoteFs, originFs } = transferEnv();

    const sent = await run(`put ${DROP}`);

    expect(linesOf(sent)).toContain('226 Transfer complete.');
    // The file being on the OTHER box is the claim — and the origin keeping its own
    // copy is half of it, or `put` would be a move dressed as a copy.
    expect(remoteFs().read(asAbsPath('/home/guest/origin-drop.txt'))).toEqual({
      ok: true,
      content: 'take this',
    });
    expect(originFs().read(asAbsPath(DROP))).toEqual({ ok: true, content: 'take this' });
  });

  it('says how many bytes went, and names both machines', async () => {
    const { run } = transferEnv();

    const sent = linesOf(await run(`put ${DROP}`));

    expect(sent).toContain(`local: ${DROP} remote: /home/guest/origin-drop.txt`);
    expect(sent).toContain('9 bytes sent.');
  });

  it('lands the file where cd left the session, not where the login started', async () => {
    const { run, remoteFs } = transferEnv();

    await run('cd /etc');
    await run(`put ${DROP}`);

    expect(remoteFs().read(asAbsPath('/etc/origin-drop.txt'))).toEqual({
      ok: true,
      content: 'take this',
    });
    expect(remoteFs().read(asAbsPath('/home/guest/origin-drop.txt'))).toEqual({
      ok: false,
      error: 'not_found',
    });
  });

  it('takes the remote name when given one, rather than the origin basename', async () => {
    const { run, remoteFs } = transferEnv();

    await run(`put ${DROP} /etc/cron.d/backdoor`);

    expect(remoteFs().read(asAbsPath('/etc/cron.d/backdoor'))).toEqual({
      ok: true,
      content: 'take this',
    });
  });

  it('overwrites a remote file that is already there, and the byte count shows it', async () => {
    const { run, remoteFs } = transferEnv();

    // 'theirs' (6 bytes) becomes 'take this' (9) — the same rule `get` follows on the
    // origin, in the direction where it is someone else's file being replaced.
    const sent = linesOf(await run(`put ${DROP} remote-loot.txt`));

    expect(remoteFs().read(asAbsPath('/home/guest/remote-loot.txt'))).toEqual({
      ok: true,
      content: 'take this',
    });
    expect(sent).toContain('9 bytes sent.');
  });

  it('marks a file it created as new, and an overwrite as not', async () => {
    const { run, remoteWrites } = transferEnv();

    await run(`put ${DROP}`);
    await run(`put ${DROP} remote-loot.txt`);

    // The remote's journal has to know which rows it invented, for the same reason
    // the origin's does: a `rm` of a file `put` created must delete the row, while a
    // `rm` of one it overwrote must leave a tombstone or the box's original comes back.
    expect(remoteWrites()).toEqual([
      { path: '/home/guest/origin-drop.txt', isNew: true },
      { path: '/home/guest/remote-loot.txt', isNew: undefined },
    ]);
  });

  it('refuses an origin file the player cannot read, and sends nothing', async () => {
    const { run, remoteWrites, remoteFs } = transferEnv();

    const refused = await run('put /home/alice/origin-sealed.txt');

    expect(linesOf(refused)).toContain('550 Failed to open file.');
    expect(sync(refused).exitCode).not.toBe(0);
    expect(remoteWrites()).toEqual([]);
    expect(remoteFs().read(asAbsPath('/home/guest/origin-sealed.txt'))).toEqual({
      ok: false,
      error: 'not_found',
    });
  });

  it('refuses an origin file that is not there with the same answer', async () => {
    const { run, remoteWrites } = transferEnv();

    expect(linesOf(await run('put /home/alice/imaginary.txt'))).toContain(
      '550 Failed to open file.',
    );
    expect(remoteWrites()).toEqual([]);
  });

  it('reports a remote refusal as 553 instead of claiming the transfer worked', async () => {
    const { run, remoteFs } = transferEnv({ refuseRemoteWrite: 'no_session' });

    const refused = await run(`put ${DROP}`);

    // The tier is the server's call, and its refusal arrives as one answer whether the
    // session is gone or the credential simply cannot write there — so the line must be
    // true of both, and 226 must not be printed for bytes that never landed.
    expect(linesOf(refused)).toContain(
      '553 Could not create file: /home/guest/origin-drop.txt: Permission denied',
    );
    expect(linesOf(refused)).not.toContain('226 Transfer complete.');
    expect(sync(refused).exitCode).not.toBe(0);
    expect(remoteFs().read(asAbsPath('/home/guest/origin-drop.txt'))).toEqual({
      ok: false,
      error: 'not_found',
    });
  });

  it('gives the same one refusal when the far side finds the box changed under the transfer', async () => {
    const { run } = transferEnv({ refuseRemoteWrite: 'modified_since_open' });

    const refused = await run(`put ${DROP}`);

    // How the server answers a file sent onto a directory the prompt could not see: a
    // conflict with the box as it stands. It is the far side's answer, so it reads as
    // every other one does.
    expect(linesOf(refused)).toContain(
      '553 Could not create file: /home/guest/origin-drop.txt: Permission denied',
    );
    expect(sync(refused).exitCode).not.toBe(0);
  });

  it('says a file too big to send is too large, rather than blaming the far side', async () => {
    const { run } = transferEnv({ refuseRemoteWrite: 'too_large' });

    const refused = await run(`put ${DROP}`);

    // The far side never heard of it — the file was refused before it left — so the line
    // must not claim the credential could not write there.
    expect(linesOf(refused)).toContain(
      '553 Could not create file: /home/guest/origin-drop.txt: File too large',
    );
    expect(sync(refused).exitCode).not.toBe(0);
  });

  it('refuses to land the file where a directory stands on the remote, and records nothing', async () => {
    const recorded = vi.fn();
    const { run, remoteWrites, remoteFs } = transferEnv({ onRecord: recorded });

    const refused = await run(`put ${DROP} /home/guest`);

    // Landed at the directory's own path, the file would replace the account's whole home.
    expect(linesOf(refused)).toContain('553 Could not create file: /home/guest: Is a directory');
    expect(linesOf(refused)).not.toContain('226 Transfer complete.');
    expect(sync(refused).exitCode).not.toBe(0);
    expect(remoteWrites()).toEqual([]);
    expect(remoteFs().list(asAbsPath('/home/guest'))).toEqual({
      ok: true,
      entries: ['remote-loot.txt'],
    });
    expect(recorded).not.toHaveBeenCalled();
  });

  it('tells the box what ARRIVED on it, naming the remote path and the byte count', async () => {
    const recorded = vi.fn();
    const { run } = transferEnv({ onRecord: recorded });

    await run(`put ${DROP} /etc/cron.d/backdoor`);

    // The direction is what makes the line legible to a defender: a file appearing on
    // their machine is a different event from one leaving it.
    expect(recorded).toHaveBeenCalledWith({
      direction: 'upload',
      path: asAbsPath('/etc/cron.d/backdoor'),
      bytes: 9,
    });
  });

  it('records nothing when the file never arrived — unreadable, or refused on the far side', async () => {
    const afterRefusedRead = vi.fn();
    const afterRefusedWrite = vi.fn();

    await transferEnv({ onRecord: afterRefusedRead }).run('put /home/alice/origin-sealed.txt');
    await transferEnv({ onRecord: afterRefusedWrite, refuseRemoteWrite: 'no_session' }).run(
      `put ${DROP}`,
    );

    // An UPLOAD line for a file that is not on the box is a false entry in someone
    // else's evidence — and here it would frame the player for a change they never made.
    expect(afterRefusedRead).not.toHaveBeenCalled();
    expect(afterRefusedWrite).not.toHaveBeenCalled();
  });

  it('asks for the file rather than guessing when put is given none', async () => {
    const { run, remoteWrites } = transferEnv();

    expect(linesOf(await run('put'))).toContain('usage: put local-file [remote-file]');
    expect(remoteWrites()).toEqual([]);
  });

  it('names put in help, beside the direction a player already found', async () => {
    const { run } = transferEnv();

    expect(linesOf(await run('help'))).toContain('put');
  });
});

/**
 * The server ends an ftp row on its own — the box leaves its network, its owner's box
 * leaves, it reboots, the hop under the prompt goes — and the prompt is the last to
 * know. It holds a tree it fetched at login, so without asking it would go on answering
 * from a box it no longer reaches.
 */
describe('an ftp> prompt whose session the server has closed', () => {
  const CLOSED = '421 Service not available, remote server has closed connection.';

  const closedEnv = (
    over: { readonly onLeave?: () => void; readonly onRecord?: () => void } = {},
  ) => transferEnv({ ...over, openSessionIds: async () => new Set(['some-other-row']) });

  it('says the far side closed the connection and drops the prompt', async () => {
    const left = vi.fn();
    const { run } = closedEnv({ onLeave: left });

    const result = sync(await run('ls'));

    expect(result.lines).toEqual([{ kind: 'error', content: CLOSED }]);
    expect(result.exitCode).toBe(1);
    expect(left).toHaveBeenCalledTimes(1);
  });

  it('takes no file off a box it no longer reaches', async () => {
    const recorded = vi.fn();
    const { run, writes } = closedEnv({ onRecord: recorded });

    expect(linesOf(await run(`get ${LOOT}`))).toBe(CLOSED);
    expect(writes()).toEqual([]);
    expect(recorded).not.toHaveBeenCalled();
  });

  it('leaves no file on it, and blames the connection rather than the tier', async () => {
    const { run, remoteWrites } = closedEnv();

    expect(linesOf(await run(`put ${DROP}`))).toBe(CLOSED);
    expect(remoteWrites()).toEqual([]);
  });

  it('answers a local command the same way — one rule for every line', async () => {
    const { run } = closedEnv();

    expect(linesOf(await run('lls'))).toBe(CLOSED);
  });

  it('answers quit with the closed connection, leaving once', async () => {
    const left = vi.fn();
    const { run } = closedEnv({ onLeave: left });

    expect(linesOf(await run('quit'))).toBe(CLOSED);
    expect(left).toHaveBeenCalledTimes(1);
  });

  it('runs the line when the session is still open', async () => {
    const left = vi.fn();
    const { run, writes } = transferEnv({
      onLeave: left,
      openSessionIds: async () => new Set([FTP_SESSION_ID]),
    });

    expect(linesOf(await run(`get ${LOOT}`))).toContain('226 Transfer complete.');
    expect(writes()).toHaveLength(1);
    expect(left).not.toHaveBeenCalled();
  });

  it('runs the line when the server cannot be asked — the row is the authority', async () => {
    const { run, writes } = transferEnv({ openSessionIds: async () => null });

    expect(linesOf(await run(`get ${LOOT}`))).toContain('226 Transfer complete.');
    expect(writes()).toHaveLength(1);
  });

  it('runs the line on a login the server holds no row for — the player’s own box', async () => {
    const { run, writes } = transferEnv({
      sessionId: null,
      openSessionIds: async () => new Set(['some-other-row']),
    });

    expect(linesOf(await run(`get ${LOOT}`))).toContain('226 Transfer complete.');
    expect(writes()).toHaveLength(1);
  });

  it('asks nothing for a bare Enter', async () => {
    const asked = vi.fn(async () => new Set<string>());
    const { run } = transferEnv({ openSessionIds: asked });

    expect(sync(await run('   ')).lines).toEqual([]);
    expect(asked).not.toHaveBeenCalled();
  });
});

const HOP_ESSID = 'RIDGEMONT-OFFICE';

/** A machine on `essid`'s LAN, serving ftp or not as asked, other than any in `exclude`. */
const machineOn = (essid: string, servesFtp: boolean, exclude: readonly string[] = []): LanHost => {
  const host = generateHomeLan(essid).hosts.find(
    (candidate) =>
      candidate.kind === 'machine' &&
      !exclude.includes(candidate.ip) &&
      readOpenPorts(buildRemoteHostFs(essid, candidate)).some((open) => open.service === 'ftp') ===
        servesFtp,
  );
  if (host === undefined) throw new Error(`${essid} has no such machine`);
  return host;
};

/** The player stands in a shell on `hop`, a box on HOP_ESSID's LAN, with their own WiFi
 *  card switched off — the radio stays with the body, the IP follows the shell. */
const ftpHopEnv = (hop: LanHost, over: EnvOver = {}) =>
  mockCommandEnv({
    identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
    network: mockNetworkView({ isOnline: () => false, interfaces: () => [] }),
    session: mockSession({
      id: 'ssh-hop-1',
      machineId: asMachineId(hostMachineId(hop, HOP_ESSID)),
      userType: 'root',
      essid: HOP_ESSID,
    }),
    now: () => asEpochMs(NOW),
    prompt: over.prompt ?? (async ({ masked }) => (masked ? 'hunter2' : 'alice')),
    ftp: mockFtpApi({
      authenticate: over.authenticate ?? (async () => ({ ok: true, userType: 'guest' })),
      enter: over.onEnter ?? (() => undefined),
    }),
  });

describe('ftp from a hop', () => {
  it('logs in to a host on the hop’s own LAN with the home card off, naming the hop', async () => {
    const hop = machineOn(HOP_ESSID, false);
    const target = machineOn(HOP_ESSID, true, [hop.ip]);
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
      async () => ({ ok: true, userType: 'guest' }),
    );
    const entered = vi.fn<(session: Session) => void>();

    const result = await login(
      ftpHopEnv(hop, { authenticate, onEnter: entered }),
      [target.ip],
      new Map(),
    );

    expect(linesOf(result)).toContain('230 Login successful');
    expect(authenticate.mock.calls[0]![0]).toEqual({
      sessionId: 'ftp-alice-1700000000000',
      essid: HOP_ESSID,
      targetIp: target.ip,
      username: 'alice',
      credential: { password: 'hunter2' },
      parentSessionId: 'ssh-hop-1',
      callerMachineId: hostMachineId(hop, HOP_ESSID),
    });
    expect(entered.mock.calls[0]![0]).toMatchObject({
      machineId: hostMachineId(target, HOP_ESSID),
      kind: 'ftp',
      essid: HOP_ESSID,
    });
  });

  it('logs in to the hop itself by localhost, loopback and the port sent on for the server', async () => {
    // The hop's live /var/run is the server's to read: it places loopback and checks
    // vsftpd is on the port, and the session lands on the box the shell stands on.
    const hop = machineOn(HOP_ESSID, false);
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
      async () => ({ ok: true, userType: 'guest' }),
    );
    const entered = vi.fn<(session: Session) => void>();
    const prompt = vi.fn(async ({ masked }: { readonly masked?: boolean }) =>
      masked === true ? 'hunter2' : 'alice',
    );

    const result = sync(
      await login(
        ftpHopEnv(hop, { authenticate, onEnter: entered, prompt }),
        ['localhost'],
        new Map([['-p', '2121']]),
      ),
    );

    // Whether the hop's vsftpd is on the port is the server's to see, and it answers
    // only with the login, so the greeting comes with that answer, after the prompts.
    expect(result.lines.map((line) => line.content)).toEqual([
      'Name (localhost:alice): ',
      'Password: ',
      'Connected to localhost.',
      // A hop's loopback is no address a version scan answers for, so no number is shown.
      '220 (vsFTPd)',
      '230 Login successful.',
    ]);
    expect(prompt).toHaveBeenCalledWith({ message: 'Name (localhost:alice): ', masked: false });
    expect(authenticate.mock.calls[0]![0]).toEqual({
      sessionId: 'ftp-alice-1700000000000',
      essid: HOP_ESSID,
      targetIp: '127.0.0.1',
      port: 2121,
      username: 'alice',
      credential: { password: 'hunter2' },
      parentSessionId: 'ssh-hop-1',
      callerMachineId: hostMachineId(hop, HOP_ESSID),
    });
    expect(entered.mock.calls[0]![0]).toMatchObject({
      machineId: hostMachineId(hop, HOP_ESSID),
      userType: 'guest',
      kind: 'ftp',
      essid: HOP_ESSID,
    });
  });

  it('is refused at localhost when the hop runs no vsftpd on the port', async () => {
    const hop = machineOn(HOP_ESSID, false);
    const entered = vi.fn<(session: Session) => void>();

    const result = sync(
      await login(
        ftpHopEnv(hop, {
          authenticate: async () => ({ ok: false, error: 'host_unreachable' }),
          onEnter: entered,
        }),
        ['127.0.0.1'],
        new Map(),
      ),
    );

    expect(result.lines.map((line) => line.content)).toEqual([
      'Name (127.0.0.1:alice): ',
      'Password: ',
      'ftp: connect: Connection refused',
    ]);
    expect(entered).not.toHaveBeenCalled();
  });

  it('logs in to the player’s workstation it stands on by localhost, through the same-LAN door', async () => {
    // A workstation is no box the network generates: only its owner's lease places it.
    const hop = machineOn(HOP_ESSID, false);
    const authenticateSameLan = vi.fn<(params: SameLanAuthParams) => Promise<PublicAuthResult>>(
      async () => ({ ok: true, userType: 'guest', machineId: 'alice-rig-cafef00d', essid: HOP_ESSID }),
    );
    const entered = vi.fn<(session: Session) => void>();
    const base = ftpHopEnv(hop);
    const env = mockCommandEnv({
      ...base,
      session: { ...base.session, machineId: asMachineId('alice-rig-cafef00d') },
      ftp: mockFtpApi({ authenticateSameLan, enter: entered }),
    });

    const result = sync(await login(env, ['localhost'], new Map()));

    expect(result.exitCode).toBe(0);
    expect(authenticateSameLan.mock.calls[0]![0]).toEqual({
      sessionId: 'ftp-alice-1700000000000',
      essid: HOP_ESSID,
      targetIp: '127.0.0.1',
      username: 'alice',
      credential: { password: 'hunter2' },
      port: SERVICE_CATALOG.ftp.defaultPort,
      parentSessionId: 'ssh-hop-1',
      sourceIp: null,
      callerMachineId: 'alice-rig-cafef00d',
    });
    expect(entered.mock.calls[0]![0]).toMatchObject({
      machineId: 'alice-rig-cafef00d',
      kind: 'ftp',
      essid: HOP_ESSID,
    });
  });

  it('leaves the network by a public address from the hop, naming the hop as where it came from', async () => {
    const hop = machineOn(HOP_ESSID, false);
    const authenticatePublic = vi.fn<(params: PublicAuthParams) => Promise<PublicAuthResult>>(
      async () => ({ ok: true, userType: 'guest', machineId: 'workstation-a1b2c3d4', essid: ESSID }),
    );
    const base = ftpHopEnv(hop);
    const env = mockCommandEnv({
      ...base,
      scan: mockScanApi({
        resolvePublic: async () => ({ found: true, ports: [{ port: 21, service: 'ftp' }] }),
      }),
      ftp: mockFtpApi({ ...base.ftp, authenticatePublic }),
    });

    const result = await login(env, ['87.0.113.7'], new Map());

    expect(linesOf(result)).toContain('230 Login successful');
    expect(authenticatePublic.mock.calls[0]![0]).toEqual({
      sessionId: 'ftp-alice-1700000000000',
      target: '87.0.113.7',
      port: 21,
      username: 'alice',
      credential: { password: 'hunter2' },
      parentSessionId: 'ssh-hop-1',
      sourceIp: hop.ip,
      callerMachineId: hostMachineId(hop, HOP_ESSID),
    });
  });
});

describe('ftp from a box on a deep layer', () => {
  const DEEP_ESSID = 'TYRELL-CORP';

  /** The first chain link on DEEP_ESSID whose fronted layer carries an ftp host, with
   *  that host — found rather than hardcoded, so an octet reshuffle does not rot it. */
  const deepFtpTarget = () => {
    for (const link of chainLinks(DEEP_ESSID)) {
      const resolved = resolveDeepScanHosts(DEEP_ESSID, link, buildDirectory({}));
      const onLayer = resolved.hosts.find((entry) =>
        entry.ports.some((open) => open.service === 'ftp'),
      );
      if (onLayer !== undefined) return { gatewayId: link.machineId, deep: onLayer };
    }
    throw new Error(`${DEEP_ESSID} has no deep ftp host`);
  };

  it('reaches an ftp host on the layer the hop fronts, landing on that deep host', async () => {
    const { gatewayId, deep } = deepFtpTarget();
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
      async () => ({ ok: true, userType: 'guest' }),
    );
    const entered = vi.fn<(session: Session) => void>();

    const env = mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkView({ isOnline: () => false, interfaces: () => [] }),
      session: mockSession({
        id: 'ssh-deep-1',
        machineId: asMachineId(gatewayId),
        userType: 'root',
        essid: DEEP_ESSID,
      }),
      now: () => asEpochMs(NOW),
      prompt: async ({ masked }) => (masked ? 'hunter2' : 'alice'),
      ftp: mockFtpApi({ authenticate, enter: entered }),
    });

    const result = await login(env, [deep.host.ip], new Map());

    expect(linesOf(result)).toContain('230 Login successful');
    expect(greetsBeforeAsking(result)).toBe(true);
    expect(authenticate.mock.calls[0]![0]).toEqual({
      sessionId: 'ftp-alice-1700000000000',
      essid: DEEP_ESSID,
      targetIp: deep.host.ip,
      username: 'alice',
      credential: { password: 'hunter2' },
      parentSessionId: 'ssh-deep-1',
      callerMachineId: gatewayId,
    });
    expect(entered.mock.calls[0]![0]).toMatchObject({
      machineId: deep.machineId,
      kind: 'ftp',
      essid: DEEP_ESSID,
    });
  });
});

describe('ftp from a box on a deep layer — the banner', () => {
  const DEEP_ESSID = 'TYRELL-CORP';

  it('names the vsftpd version nmap -sV shows for the deep box from the same shell', async () => {
    const target = chainLinks(DEEP_ESSID)
      .map((link) => ({
        link,
        deep: resolveDeepScanHosts(DEEP_ESSID, link, buildDirectory({})).hosts.find((entry) =>
          entry.ports.some((open) => open.service === 'ftp'),
        ),
      }))
      .find((candidate) => candidate.deep !== undefined);
    if (target?.deep === undefined) throw new Error(`${DEEP_ESSID} has no deep ftp host`);
    const env = mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkView({ isOnline: () => false, interfaces: () => [] }),
      session: mockSession({
        id: 'ssh-deep-1',
        machineId: asMachineId(target.link.machineId),
        userType: 'root',
        essid: DEEP_ESSID,
      }),
      now: () => asEpochMs(NOW),
      prompt: async ({ masked }) => (masked ? 'hunter2' : 'alice'),
      ftp: mockFtpApi({ authenticate: async () => ({ ok: true, userType: 'guest' }) }),
    });

    const scanned = await scannedFtpVersion(env, target.deep.host.ip);
    const result = await login(env, [target.deep.host.ip], new Map());

    expect(scanned).toMatch(/^\d+\.\d+\.\d+$/);
    expect(bannerOf(result)).toBe(`220 (vsFTPd ${scanned})`);
  });
});

describe('ftp to a fellow occupant from a hop', () => {
  const OCCUPANT_IP = `${generateHomeLan(HOP_ESSID).subnet}.241`;
  const OCCUPANT_MACHINE_ID = 'alice-rig-cafef00d';

  const occupantAt = (ip: string): OccupantProjection => ({
    workstation_machine_id: OCCUPANT_MACHINE_ID,
    localIp: ip as OccupantProjection['localIp'],
    machineName: 'alice-rig',
  });

  it('reaches another player’s box on the hop’s LAN, landing on the owner’s id', async () => {
    const hop = machineOn(HOP_ESSID, false);
    const authenticateSameLan = vi.fn<(params: SameLanAuthParams) => Promise<PublicAuthResult>>(
      async () => ({ ok: true, userType: 'guest', machineId: OCCUPANT_MACHINE_ID, essid: HOP_ESSID }),
    );
    const entered = vi.fn<(session: Session) => void>();

    const base = ftpHopEnv(hop, { onEnter: entered });
    const env = mockCommandEnv({
      ...base,
      scan: mockScanApi({ resolveOccupants: async () => [occupantAt(OCCUPANT_IP)] }),
      ftp: mockFtpApi({ authenticateSameLan, enter: entered }),
    });

    const result = await login(env, [OCCUPANT_IP], new Map());

    expect(linesOf(result)).toContain('230 Login successful');
    // Whether a fellow player's vsftpd listens is the server's to see, and it answers only
    // with the login: a greeting before the prompt could come from a daemon not there.
    expect(greetsBeforeAsking(result)).toBe(false);
    expect(linesOf(result)).toContain('220 (vsFTPd');
    expect(authenticateSameLan.mock.calls[0]![0]).toEqual({
      sessionId: 'ftp-alice-1700000000000',
      essid: HOP_ESSID,
      targetIp: OCCUPANT_IP,
      username: 'alice',
      credential: { password: 'hunter2' },
      port: SERVICE_CATALOG.ftp.defaultPort,
      parentSessionId: 'ssh-hop-1',
      sourceIp: hop.ip,
      callerMachineId: hostMachineId(hop, HOP_ESSID),
    });
    expect(entered.mock.calls[0]![0]).toMatchObject({
      machineId: OCCUPANT_MACHINE_ID,
      kind: 'ftp',
      essid: HOP_ESSID,
    });
  });
});

describe('man ftp', () => {
  it('tells the player a connection in a remote shell travels from that box', () => {
    const description = ftp.manual?.description ?? '';
    expect(description).toContain('travels from that box');
    expect(description).toContain('network you are on');
  });

  it('tells the player localhost is the box the shell is on', () => {
    expect(ftp.manual?.description).toContain('"localhost" is the box your shell is on');
  });
});

describe('ftp from a hop — the deep-layer arm’s refusals', () => {
  const DEEP_ESSID = 'TYRELL-CORP';
  const NON_FTP_ESSID = 'ACME-CORP';

  /** On `essid`, the first chain link whose fronted layer carries a machine the
   *  predicate accepts, with that machine — found rather than hardcoded. */
  const deepMachine = (
    essid: string,
    accept: (ports: readonly { readonly service: string }[]) => boolean,
  ) => {
    for (const link of chainLinks(essid)) {
      const onLayer = resolveDeepScanHosts(essid, link, buildDirectory({})).hosts.find(
        (entry) => entry.host.kind === 'machine' && accept(entry.ports),
      );
      if (onLayer !== undefined) return { gatewayId: link.machineId, host: onLayer };
    }
    throw new Error(`${essid} has no matching deep machine`);
  };

  const hopOnGateway = (gatewayId: string, over: EnvOver = {}) =>
    mockCommandEnv({
      identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
      network: mockNetworkView({ isOnline: () => false, interfaces: () => [] }),
      session: mockSession({
        id: 'ssh-deep-1',
        machineId: asMachineId(gatewayId),
        userType: 'root',
        essid: DEEP_ESSID,
      }),
      now: () => asEpochMs(NOW),
      prompt: over.prompt ?? (async ({ masked }) => (masked ? 'hunter2' : 'alice')),
      ftp: mockFtpApi({
        authenticate: over.authenticate ?? (async () => ({ ok: true, userType: 'guest' })),
        enter: over.onEnter ?? (() => undefined),
      }),
    });

  it('refuses a deep host that serves no ftp, before asking for anything', async () => {
    const { gatewayId, host } = deepMachine(
      NON_FTP_ESSID,
      (ports) => ports.length > 0 && !ports.some((open) => open.service === 'ftp'),
    );
    const entered = vi.fn<(session: Session) => void>();
    const prompt = vi.fn(async () => 'hunter2');
    const env = mockCommandEnv({
      ...hopOnGateway(gatewayId, { onEnter: entered, prompt }),
      session: mockSession({
        id: 'ssh-deep-1',
        machineId: asMachineId(gatewayId),
        userType: 'root',
        essid: NON_FTP_ESSID,
      }),
    });

    const result = await login(env, [host.host.ip], new Map());

    expect(linesOf(result)).toContain('ftp: connect: Connection refused');
    expect(prompt).not.toHaveBeenCalled();
    expect(entered).not.toHaveBeenCalled();
  });

  it('reports no route to an address no host holds on the layer the hop fronts', async () => {
    const { gatewayId, host } = deepMachine(DEEP_ESSID, (ports) =>
      ports.some((open) => open.service === 'ftp'),
    );
    // The deep host's own address with the final octet pushed to one nothing rolls —
    // on the layer's subnet, but no host answers for it, so the fronting loop finds
    // nothing on every segment and falls through to the own-LAN "no route".
    const missIp = host.host.ip.replace(/\.\d+$/, '.253');
    const entered = vi.fn<(session: Session) => void>();

    const result = await login(hopOnGateway(gatewayId, { onEnter: entered }), [missIp], new Map());

    expect(linesOf(result)).toContain('ftp: connect: No route to host');
    expect(entered).not.toHaveBeenCalled();
  });
});

describe('ftp to a fellow occupant — the arm’s refusals and reach', () => {
  const OCCUPANT_IP = `${generateHomeLan(HOP_ESSID).subnet}.241`;

  const occupantAt = (ip: string, machineId = 'alice-rig-cafef00d'): OccupantProjection => ({
    workstation_machine_id: machineId,
    localIp: ip as OccupantProjection['localIp'],
    machineName: 'alice-rig',
  });

  const occupantHopEnv = (over: EnvOver & { readonly occupants?: readonly OccupantProjection[] }) => {
    const hop = machineOn(HOP_ESSID, false);
    const base = ftpHopEnv(hop, over);
    return mockCommandEnv({
      ...base,
      scan: mockScanApi({ resolveOccupants: async () => over.occupants ?? [occupantAt(OCCUPANT_IP)] }),
      ftp: mockFtpApi({
        authenticate: over.authenticate ?? (async () => ({ ok: true, userType: 'guest' })),
        authenticateSameLan:
          over.authenticateSameLan ??
          (async () => ({ ok: true, userType: 'guest', machineId: 'alice-rig-cafef00d', essid: HOP_ESSID })),
        enter: over.onEnter ?? (() => undefined),
      }),
    });
  };

  it('holds no session when the player aborts at the occupant password prompt', async () => {
    const entered = vi.fn<(session: Session) => void>();
    const env = occupantHopEnv({
      onEnter: entered,
      prompt: async () => {
        throw new Error('aborted');
      },
    });

    const result = await login(env, [OCCUPANT_IP], new Map());

    expect(sync(result).exitCode).toBe(130);
    expect(entered).not.toHaveBeenCalled();
  });

  it('refuses a bad occupant credential with 530 and holds no session', async () => {
    const entered = vi.fn<(session: Session) => void>();
    const env = occupantHopEnv({
      onEnter: entered,
      authenticateSameLan: async () => ({ ok: false, error: 'invalid_credentials' }),
    });

    const result = await login(env, [OCCUPANT_IP], new Map());

    expect(linesOf(result)).toContain('530 Login incorrect.');
    expect(entered).not.toHaveBeenCalled();
  });

  it('carries the port the player named on -p to the occupant door', async () => {
    const authenticateSameLan = vi.fn<(params: SameLanAuthParams) => Promise<PublicAuthResult>>(
      async () => ({ ok: true, userType: 'guest', machineId: 'alice-rig-cafef00d', essid: HOP_ESSID }),
    );
    const env = occupantHopEnv({ authenticateSameLan });

    await login(env, [OCCUPANT_IP], new Map([['-p', '2121']]));

    expect(authenticateSameLan.mock.calls[0]![0]).toMatchObject({ port: 2121 });
  });

  it('reaches a generated LAN host by its own door, not the occupant one, when an unrelated occupant is present', async () => {
    const hop = machineOn(HOP_ESSID, false);
    const target = machineOn(HOP_ESSID, true, [hop.ip]);
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(async () => ({
      ok: true,
      userType: 'guest',
    }));
    const authenticateSameLan = vi.fn<(params: SameLanAuthParams) => Promise<PublicAuthResult>>(
      async () => ({ ok: true, userType: 'guest', machineId: 'alice-rig-cafef00d', essid: HOP_ESSID }),
    );
    const entered = vi.fn<(session: Session) => void>();
    const base = ftpHopEnv(hop, { onEnter: entered });
    const env = mockCommandEnv({
      ...base,
      // An occupant is on the LAN, but at a DIFFERENT address than the ftp target.
      scan: mockScanApi({ resolveOccupants: async () => [occupantAt(OCCUPANT_IP)] }),
      ftp: mockFtpApi({ authenticate, authenticateSameLan, enter: entered }),
    });

    const result = await login(env, [target.ip], new Map());

    expect(linesOf(result)).toContain('230 Login successful');
    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(authenticateSameLan).not.toHaveBeenCalled();
    expect(entered.mock.calls[0]![0]).toMatchObject({ machineId: hostMachineId(target, HOP_ESSID) });
  });
});

/**
 * `ftp localhost` at home. The login is answered from the box's own tree, as an
 * own-box `ssh` is — its own vsftpd has to be listening, the password is checked
 * against its own `/etc/passwd` — and the `ftp>` prompt then opens on the box the shell
 * already stands on, as the account that login bought.
 */
describe('ftp to the box the shell stands on, at home', () => {
  type OwnFtpOver = {
    readonly prompt?: (opts: { message: string; masked: boolean }) => Promise<string>;
    readonly onEnter?: (session: Session) => void;
    readonly onPush?: (session: Session) => void;
  };

  const ownFtpEnv = (options: OwnBoxOptions = {}, over: OwnFtpOver = {}) =>
    ownBoxEnv(options, {
      // A guest login unless the test says otherwise: the Name prompt is answered with
      // the account, the masked one with its password.
      prompt: over.prompt ?? (async ({ masked }) => (masked ? OWN_BOX.guestPassword : 'guest')),
      ftp: mockFtpApi({ enter: over.onEnter ?? (() => undefined) }),
      pushSession: over.onPush ?? (() => undefined),
    });

  /** The own box with its own config letting `anonymous` in, as its root wrote it. */
  const anonymousOwnBoxEnv = (enter: (session: Session) => void, password = 'anything') =>
    ownBoxEnv(
      {},
      {
        fs: mockFsViewFromTree(
          withFiles(ownBoxTree(), [
            ['/etc/vsftpd.conf', buildFile('anonymous_enable=YES\n')],
          ]),
          { userType: 'user' },
        ),
        prompt: async () => password,
        ftp: mockFtpApi({ enter }),
      },
    );

  it('names the vsftpd version its own manifest holds, upgrades included', async () => {
    const env = ownBoxEnv(
      {},
      {
        fs: mockFsViewFromTree(
          withFiles(ownBoxTree(), [
            ['/var/lib/dpkg/status', buildFile(formatDpkgStatus([buildEntry('vsftpd', '3.0.7')]))],
          ]),
          { userType: 'user' },
        ),
        prompt: async ({ masked }) => (masked ? OWN_BOX.guestPassword : 'guest'),
        ftp: mockFtpApi({ enter: () => undefined }),
      },
    );

    const result = await login(env, ['localhost'], new Map());

    // The same manifest read `nmap -sV` makes of the box the shell stands on — answered
    // here, as the own box always is, with no round trip.
    expect(bannerOf(result)).toBe('220 (vsFTPd 3.0.7)');
  });

  it('lets anonymous into the own box at guest tier where its config says so', async () => {
    const entered = vi.fn<(session: Session) => void>();

    const result = sync(
      await login(anonymousOwnBoxEnv(entered), ['localhost', 'anonymous'], new Map()),
    );

    expect(result.exitCode).toBe(0);
    expect(entered).toHaveBeenCalledWith(
      expect.objectContaining({ username: 'anonymous', userType: 'guest', kind: 'ftp' }),
    );
  });

  it('refuses anonymous on the own box where its config says nothing', async () => {
    const entered = vi.fn<(session: Session) => void>();

    const result = sync(
      await login(
        ownBoxEnv(
          {},
          { prompt: async () => 'anything', ftp: mockFtpApi({ enter: entered }) },
        ),
        ['localhost', 'anonymous'],
        new Map(),
      ),
    );

    expect(result.exitCode).toBe(1);
    expect(result.lines.at(-1)?.content).toBe('530 Login incorrect.');
    expect(entered).not.toHaveBeenCalled();
  });

  it('opens the ftp> prompt on the own box as the account the login bought, beside the shell', async () => {
    const entered = vi.fn<(session: Session) => void>();
    const pushed = vi.fn<(session: Session) => void>();

    const result = sync(
      await login(ownFtpEnv({}, { onEnter: entered, onPush: pushed }), ['localhost'], new Map()),
    );

    expect(result.exitCode).toBe(0);
    // The box's own vsftpd is read off its own tree, so it greets before it asks.
    expect(result.lines.map((line) => line.content)).toEqual([
      'Connected to localhost.',
      '220 (vsFTPd)',
      'Name (localhost:alice): ',
      'Password: ',
      '230 Login successful.',
    ]);
    expect(entered).toHaveBeenCalledWith({
      id: `ftp-guest-${OWN_BOX.now}`,
      playerKey: asPlayerKeyHex(OWN_BOX.pubkey),
      machineId: OWN_BOX.machineId,
      username: 'guest',
      userType: 'guest',
      kind: 'ftp',
      createdAt: OWN_BOX.now,
      // Still at home: the session runs beside a shell that never left its own box.
      essid: null,
      // No server row remembers where this login came from, so the session does.
      fromIp: '127.0.0.1',
    });
    expect(pushed).not.toHaveBeenCalled();
  });

  it('asks for the account the way a real client does, offering the shell’s own', async () => {
    const prompt = vi.fn<(opts: { message: string; masked: boolean }) => Promise<string>>(
      async ({ masked }) => (masked ? OWN_BOX.guestPassword : 'guest'),
    );
    await login(ownFtpEnv({}, { prompt }), ['localhost'], new Map());
    expect(prompt.mock.calls.map(([options]) => options)).toEqual([
      { message: 'Name (localhost:alice): ', masked: false },
      { message: 'Password: ', masked: true },
    ]);
  });

  it('takes the account from the command line, asking only for the password', async () => {
    const entered = vi.fn<(session: Session) => void>();
    await login(
      ownFtpEnv({}, { onEnter: entered, prompt: async () => OWN_BOX.rootPassword }),
      ['localhost', 'root'],
      new Map(),
    );
    expect(entered).toHaveBeenCalledWith(
      expect.objectContaining({ username: 'root', userType: 'root' }),
    );
  });

  it('records the visit in its own vsftpd log, from loopback', async () => {
    const onLog = vi.fn<(event: AuthLogEvent) => void>();
    await login(ownFtpEnv({ onLog }), ['localhost'], new Map());
    expect(onLog).toHaveBeenCalledWith({
      kind: 'doorLogin',
      door: 'ftp',
      machineId: OWN_BOX.machineId,
      user: 'guest',
      fromIp: '127.0.0.1',
      outcome: 'success',
      hostname: OWN_BOX.hostname,
    });
  });

  it('answers to its own leased address, recording the visit from it', async () => {
    const onLog = vi.fn<(event: AuthLogEvent) => void>();
    const entered = vi.fn<(session: Session) => void>();
    await login(ownFtpEnv({ onLog }, { onEnter: entered }), [OWN_BOX.leasedIp], new Map());
    expect(entered).toHaveBeenCalledWith(
      expect.objectContaining({ machineId: OWN_BOX.machineId, fromIp: OWN_BOX.leasedIp }),
    );
    expect(onLog).toHaveBeenCalledWith(expect.objectContaining({ fromIp: OWN_BOX.leasedIp }));
  });

  it('refuses a wrong password with 530, records the failure and holds no session', async () => {
    const onLog = vi.fn<(event: AuthLogEvent) => void>();
    const entered = vi.fn<(session: Session) => void>();

    const result = sync(
      await login(
        ownFtpEnv(
          { onLog },
          { onEnter: entered, prompt: async ({ masked }) => (masked ? 'wrong' : 'guest') },
        ),
        ['localhost'],
        new Map(),
      ),
    );

    expect(result.exitCode).toBe(1);
    expect(result.lines.map((line) => line.content)).toEqual([
      'Connected to localhost.',
      '220 (vsFTPd)',
      'Name (localhost:alice): ',
      'Password: ',
      '530 Login incorrect.',
    ]);
    expect(entered).not.toHaveBeenCalled();
    expect(onLog).toHaveBeenCalledWith(
      expect.objectContaining({ user: 'guest', outcome: 'failure' }),
    );
  });

  it('refuses an account with no password, whatever is typed', async () => {
    const entered = vi.fn<(session: Session) => void>();
    const result = await login(
      ownFtpEnv({}, { onEnter: entered, prompt: async () => '' }),
      ['localhost', 'alice'],
      new Map(),
    );
    expect(linesOf(result)).toContain('530 Login incorrect.');
    expect(entered).not.toHaveBeenCalled();
  });

  it('is refused before any prompt when the own vsftpd is not running', async () => {
    const prompt = vi.fn(async () => OWN_BOX.guestPassword);
    const result = sync(
      await login(ownFtpEnv({ vsftpdPort: null }, { prompt }), ['localhost'], new Map()),
    );
    expect(result.exitCode).toBe(1);
    expect(linesOf(result)).toBe('ftp: connect: Connection refused');
    expect(prompt).not.toHaveBeenCalled();
  });

  it('reaches the own vsftpd only on the port it listens on', async () => {
    const refused = await login(ownFtpEnv(), ['localhost'], new Map([['-p', '2121']]));
    expect(linesOf(refused)).toBe('ftp: connect: Connection refused');

    const reached = sync(
      await login(ownFtpEnv({ vsftpdPort: 2121 }), ['localhost'], new Map([['-p', '2121']])),
    );
    expect(reached.exitCode).toBe(0);
  });

  it('is refused on a port the own box answers with another daemon', async () => {
    const prompt = vi.fn(async () => OWN_BOX.guestPassword);
    const result = await login(
      ownFtpEnv({ sshdPort: 22 }, { prompt }),
      ['localhost'],
      new Map([['-p', '22']]),
    );
    expect(linesOf(result)).toBe('ftp: connect: Connection refused');
    expect(prompt).not.toHaveBeenCalled();
  });

  it('reaches localhost with the WiFi down — loopback needs no network', async () => {
    const result = sync(await login(ownFtpEnv({ online: false }), ['localhost'], new Map()));
    expect(result.exitCode).toBe(0);
  });

  it('cannot reach its leased address with the WiFi down — offline it holds none', async () => {
    const result = await login(ownFtpEnv({ online: false }), [OWN_BOX.leasedIp], new Map());
    expect(linesOf(result)).toBe('ftp: connect: Network is unreachable');
  });

  it('exits 130 and records nothing when a prompt is cancelled', async () => {
    const onLog = vi.fn<(event: AuthLogEvent) => void>();
    const entered = vi.fn<(session: Session) => void>();
    const result = sync(
      await login(
        ownFtpEnv(
          { onLog },
          { onEnter: entered, prompt: async () => Promise.reject(new Error('aborted')) },
        ),
        ['localhost'],
        new Map(),
      ),
    );
    expect(result.exitCode).toBe(130);
    expect(onLog).not.toHaveBeenCalled();
    expect(entered).not.toHaveBeenCalled();
  });

  it('is not the own box from a hop: localhost there names the hop, not the tree at home', async () => {
    const onLog = vi.fn<(event: AuthLogEvent) => void>();
    const env = ownFtpEnv({ onLog });
    await ftp
      .execute(
        { ...env, session: { ...env.session, machineId: asMachineId('hop-box'), essid: ESSID } },
        ['localhost'],
        new Map(),
      )
      .catch(() => undefined);
    expect(onLog).not.toHaveBeenCalled();
  });
});

/**
 * The daemon's `220` banner names the vsftpd version a version scan reports for the same
 * box, so a player who read `vsftpd 3.0.7` in `nmap -sV` is greeted by the server they
 * scanned. ftp asks the server about the box the way `nmap` does, before the Name prompt;
 * when that answer does not come, the banner names no version rather than a wrong one.
 */
describe('the ftp banner names the version nmap -sV reports', () => {
  it('on the own network, upgrades included, asked before the Name prompt', async () => {
    const { ftpHost } = pickHosts();
    const asked: string[] = [];
    const resolveSameLan = vi.fn(async () => {
      asked.push('scan');
      return { found: true, ports: [UPGRADED_FTP] };
    });
    const env = mockCommandEnv({
      ...ftpEnv({
        prompt: async ({ masked }) => {
          asked.push(masked ? 'password' : 'name');
          return masked ? 'hunter2' : 'alice';
        },
      }),
      scan: mockScanApi({ resolveSameLan }),
    });

    const scanned = await scannedFtpVersion(env, ftpHost.ip);
    const result = await login(env, [ftpHost.ip], new Map());

    expect(scanned).toBe('3.0.7');
    expect(bannerOf(result)).toBe('220 (vsFTPd 3.0.7)');
    expect(resolveSameLan).toHaveBeenLastCalledWith(ESSID, ftpHost.ip, 'skylab-deadbeef');
    expect(asked.slice(-3)).toEqual(['scan', 'name', 'password']);
  });

  it.each([
    ['answers nothing', async () => null],
    [
      'fails outright',
      async () => {
        throw new Error('server down');
      },
    ],
  ])('names no version, and still logs in, when the server %s', async (_label, resolveSameLan) => {
    const { ftpHost } = pickHosts();
    const env = mockCommandEnv({ ...ftpEnv(), scan: mockScanApi({ resolveSameLan }) });

    const result = await login(env, [ftpHost.ip], new Map());

    expect(bannerOf(result)).toBe('220 (vsFTPd)');
    expect(linesOf(result)).toContain('230 Login successful.');
  });

  it('names no version when the port answers with another service', async () => {
    const { ftpHost } = pickHosts();
    const door = readOpenPorts(buildRemoteHostFs(ESSID, ftpHost)).find(
      (open) => open.service === 'ftp',
    );
    if (door === undefined) throw new Error('the ftp host serves no ftp');
    const env = mockCommandEnv({
      ...ftpEnv(),
      scan: mockScanApi({
        resolveSameLan: async () => ({
          found: true,
          ports: [{ port: door.port, service: 'ssh', version: 'OpenSSH 9.2' }],
        }),
      }),
    });

    const result = await login(env, [ftpHost.ip], new Map());

    expect(bannerOf(result)).toBe('220 (vsFTPd)');
  });

  it('at a public address, the version behind the forward', async () => {
    const env = mockCommandEnv({
      ...ftpEnv(),
      scan: mockScanApi({
        resolvePublic: async () => ({
          found: true,
          ports: [
            { port: 21, service: 'ftp', version: 'vsftpd 3.0.6' },
            { ...UPGRADED_FTP, port: 2121 },
          ],
        }),
      }),
      ftp: mockFtpApi({
        authenticatePublic: async () => ({
          ok: true,
          userType: 'guest',
          machineId: 'workstation-a1b2c3d4',
          essid: 'THEIR-WIFI',
        }),
        enter: () => undefined,
      }),
    });

    const scanned = await scannedFtpVersion(env, '87.0.113.7', 2121);
    const result = await login(env, ['87.0.113.7'], new Map([['-p', '2121']]));

    expect(scanned).toBe('3.0.7');
    // The door knocked on is the forward's, so its version — not the other ftp row's.
    expect(bannerOf(result)).toBe('220 (vsFTPd 3.0.7)');
  });

  it("on a fellow occupant's box, the version their own journal holds", async () => {
    const occupantIp = `${generateHomeLan(ESSID).subnet}.241`;
    const resolveOccupant = vi.fn(async () => ({ found: true, ports: [UPGRADED_FTP] }));
    const env = mockCommandEnv({
      ...ftpEnv(),
      scan: mockScanApi({
        resolveOccupants: async () => [
          {
            workstation_machine_id: 'alice-rig-cafef00d',
            localIp: occupantIp as OccupantProjection['localIp'],
            machineName: 'alice-rig',
          },
        ],
        resolveOccupant,
      }),
      ftp: mockFtpApi({
        authenticateSameLan: async () => ({
          ok: true,
          userType: 'guest',
          machineId: 'alice-rig-cafef00d',
          essid: ESSID,
        }),
        enter: () => undefined,
      }),
    });

    const scanned = await scannedFtpVersion(env, occupantIp);
    const result = await login(env, [occupantIp], new Map());

    expect(scanned).toBe('3.0.7');
    expect(bannerOf(result)).toBe('220 (vsFTPd 3.0.7)');
    expect(resolveOccupant).toHaveBeenLastCalledWith(ESSID, occupantIp, 'skylab-deadbeef');
  });
});
