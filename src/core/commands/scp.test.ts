import { describe, expect, it, vi } from 'vitest';
import { scp } from './scp.js';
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
  mockScpApi,
  mockSession,
} from '../../test/factories/commandEnv.js';
import { buildDirectory, buildFile } from '../../test/factories/filesystem.js';
import { OWN_BOX, ownBoxEnv, type OwnBoxOptions } from '../../test/factories/ownBox.js';
import { generateHomeLan, type LanHost } from '../generation/generateHomeLan.js';
import { buildRemoteHostFs } from '../generation/remoteHostFs.js';
import { hostMachineId } from '../generation/remoteHostId.js';
import { parsePidfilePort } from '../services/pidfile.js';
import { assignHomeNetwork } from '../network/homeNetwork.js';
import { buildColdStartConnectivity, type ConnectivityState } from '../network/interfaces.js';
import { asAbsPath, asEpochMs, asMachineId, asPlayerKeyHex } from '../types.js';
import type { AbsPath } from '../types.js';
import type { Directory } from '../filesystem/types.js';
import type {
  AuthLogEvent,
  CommandResult,
  PatchApi,
  PatchResult,
  PublicAuthResult,
  PublicAuthParams,
  RemoteAuthParams,
  RemoteAuthResult,
  SameLanAuthParams,
  ScpReadResult,
  Session,
} from './types.js';
import { chainLinks } from '../generation/lanTopology.js';
import { resolveDeepScanHosts } from '../scan/deepScanHosts.js';
import type { OccupantProjection } from '../network/resolveOccupants.js';
import { testKeyPair } from '../../test/factories/sshKeys.js';
import { bindFlags } from '../shell/bindFlags.js';

/**
 * `scp <local> <user>@<host>:<path>` — carrying one file onto a box you hold.
 *
 * The session it runs under is TRANSIENT: created for the transfer and ended when
 * the command returns, whichever way it went. That is not a style choice — the
 * write gate insists on an active session row on the target, so create → write →
 * end is the only shape that can write at all, and a row outliving the command
 * would be a door left open by a command that has already printed its last line.
 *
 * The trace this leaves is a LOGIN and nothing else. No line names the file, which
 * is what separates this door from ftp's: ftp is easier to open and itemises every
 * byte, scp needs a credential you already earned and takes the file in silence.
 */

const PUBKEY = 'a'.repeat(64);
const ESSID = 'BEAN-THERE-WIFI';
const THEIR_ESSID = 'SKYLAB-HOME';
const NOW = 1700000000000;
const SOURCE = '/root/passwords.txt';
const WORDS = 'hunter2\nletmein\ncorrectbatteryhorse\n';
const REMOTE_DEST = '/usr/share/wordlists/passwords.txt';
const REMOTE_SOURCE = '/etc/passwd';
const PASSWD = 'root:x:0:0::/root:/bin/bash\nguest:x:1000:1000::/home/guest:/bin/sh\n';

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

const sshdPort = (fs: Directory): number | null => {
  const varDir = fs.entries.get('var');
  if (varDir?.kind !== 'directory') return null;
  const run = varDir.entries.get('run');
  if (run?.kind !== 'directory') return null;
  const pid = run.entries.get('sshd.pid');
  return pid?.kind === 'file' ? parsePidfilePort(pid.content) : null;
};

/** One generated host serving sshd on :22 and one serving no ssh at all — the
 *  second is what proves a door that is shut takes no credential. */
const pickHosts = (): { readonly sshHost: LanHost; readonly noSshHost: LanHost } => {
  let sshHost: LanHost | undefined;
  let noSshHost: LanHost | undefined;
  for (const host of generateHomeLan(ESSID).hosts) {
    if (host.kind !== 'machine') continue;
    const port = sshdPort(buildRemoteHostFs(ESSID, host));
    if (port === 22 && sshHost === undefined) sshHost = host;
    if (port === null && noSshHost === undefined) noSshHost = host;
  }
  if (sshHost === undefined || noSshHost === undefined) {
    throw new Error('need an ssh-serving and a non-serving host');
  }
  return { sshHost, noSshHost };
};

/** A LAN whose generated population happens to include a box serving ssh on a
 *  non-standard port — the alt-port roll is per-host, so the default ESSID's
 *  hosts are all on :22 and cannot prove `-p` reaches anything. */
const ALT_PORT_ESSID = 'PRETTY-FLY-FOR-A-WIFI';

const altPortHost = (): { readonly host: LanHost; readonly port: number } => {
  for (const host of generateHomeLan(ALT_PORT_ESSID).hosts) {
    if (host.kind !== 'machine') continue;
    const port = sshdPort(buildRemoteHostFs(ALT_PORT_ESSID, host));
    if (port !== null && port !== 22) return { host, port };
  }
  throw new Error('need a host serving ssh off :22');
};

/** The box the player is STANDING on: tools run where you stand, so this is the
 *  tree the local half of the transfer reads. */
const originTree = (): Directory =>
  buildDirectory({
    root: buildDirectory(
      {
        'passwords.txt': buildFile(WORDS, { owner: 'root' }),
        notes: buildDirectory({}, { owner: 'root' }),
      },
      { owner: 'root' },
    ),
  });

type EnvOver = {
  readonly authenticate?: (params: RemoteAuthParams) => Promise<RemoteAuthResult>;
  readonly write?: (
    session: Session,
    ...args: Parameters<PatchApi['write']>
  ) => Promise<PatchResult>;
  /** The read of the TARGET — its journal replayed over its generated base, at the
   *  tier the credential bought. Stubbed here; the composition it stands for is the
   *  one ftp's binding already ships. */
  readonly read?: (session: Session, path: AbsPath) => Promise<ScpReadResult>;
  /** The cross-network and same-LAN login seams — used by the from-a-hop cases to pin
   *  which door the transfer rode and what the server was told. */
  readonly authenticatePublic?: (params: PublicAuthParams) => Promise<PublicAuthResult>;
  readonly authenticateSameLan?: (params: SameLanAuthParams) => Promise<PublicAuthResult>;
  /** The write onto the box the player is STANDING on — where a taken file lands,
   *  and the player's own write, exactly as if they had typed it. */
  readonly localWrite?: PatchApi['write'];
  /** The OTHER door's ledger, wired into this door's env on purpose: "scp records
   *  nothing" is only a test if the recorder it could have reached is watching. */
  readonly recordTransfer?: (transfer: {
    readonly direction: 'upload' | 'download';
    readonly path: AbsPath;
    readonly bytes: number;
  }) => void;
  readonly signal?: AbortSignal;
  readonly end?: (sessionId: string) => void;
  readonly prompt?: (opts: { message: string; masked: boolean }) => Promise<string>;
  readonly tree?: Directory;
  /** Only the alt-port case needs a different network: whether any generated host
   *  serves ssh off :22 is a per-ESSID roll, and this one's LAN has no such box. */
  readonly essid?: string;
  /** Off-network by default-override: a cold start has no association to read an
   *  ESSID from, which is the state a transfer must refuse outright. */
  readonly connectivity?: ConnectivityState;
};

const scpEnv = (over: EnvOver = {}) =>
  mockCommandEnv({
    identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
    network: mockNetworkViewFromConnectivity(
      over.connectivity ?? onlineConnectivity(over.essid ?? ESSID),
    ),
    session: mockSession({
      id: 'su-root-1',
      machineId: asMachineId('skylab-deadbeef'),
      username: 'alice',
      userType: 'root',
    }),
    fs: mockFsViewFromTree(over.tree ?? originTree(), {
      userType: 'root',
      cwd: asAbsPath('/root'),
    }),
    now: () => asEpochMs(NOW),
    prompt: over.prompt ?? (async () => 'hunter2'),
    patches: mockPatchApi({ write: over.localWrite ?? (async () => ({ ok: true })) }),
    ftp: mockFtpApi({ recordTransfer: over.recordTransfer ?? (() => undefined) }),
    signal: over.signal ?? new AbortController().signal,
    scp: mockScpApi({
      authenticate: over.authenticate ?? (async () => ({ ok: true, userType: 'root' })),
      write: over.write ?? (async () => ({ ok: true })),
      read: over.read ?? (async () => ({ ok: true, content: PASSWD })),
      end: over.end ?? (() => undefined),
    }),
  });

/** What the player ends up seeing, however it was delivered. Only the path that
 *  reaches the network streams — an answer with nothing pending has nothing to
 *  announce — and the terminal renders both the same, so the tests read both the
 *  same. */
const drain = async (
  result: CommandResult,
): Promise<{ readonly lines: readonly string[]; readonly exitCode: number }> => {
  if (result.kind === 'sync') {
    return { lines: result.lines.map((line) => line.content), exitCode: result.exitCode };
  }
  if (result.kind !== 'async') throw new Error('expected lines, not a mode change');
  const lines: string[] = [];
  for await (const line of result.lines) lines.push(line.content);
  return { lines, exitCode: await result.exitCode() };
};

const upload = (host: LanHost, dest = REMOTE_DEST): readonly string[] => [
  SOURCE,
  `root@${host.ip}:${dest}`,
];

/** The mirror: the remote operand comes FIRST, and which operand names a host is the
 *  whole of how the two directions tell themselves apart. */
const download = (
  host: LanHost,
  destination = './',
  source = REMOTE_SOURCE,
): readonly string[] => [`root@${host.ip}:${source}`, destination];

describe('scp', () => {
  it('carries a file to a host typed as a NAME, onto the same box', async () => {
    const { sshHost } = pickHosts();
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));

    const { exitCode } = await drain(
      await scp.execute(
        scpEnv({ write }),
        [SOURCE, `root@${sshHost.hostname}:${REMOTE_DEST}`],
        new Map(),
      ),
    );

    expect(exitCode).toBe(0);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0]![0]).toMatchObject({
      machineId: hostMachineId(sshHost, ESSID),
      essid: ESSID,
    });
  });

  it('carries a file onto the target and reports the transfer once it has landed', async () => {
    const { sshHost } = pickHosts();
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));
    const env = scpEnv({ write });

    const { lines, exitCode } = await drain(await scp.execute(env, upload(sshHost), new Map()));

    expect(write).toHaveBeenCalledTimes(1);
    const [session, path, content] = write.mock.calls[0]!;
    expect(path).toBe(REMOTE_DEST);
    expect(content).toBe(WORDS);
    // The write is stamped with the account the credential bought, on the box the
    // server resolved — the client never picks either.
    expect(session).toMatchObject({
      machineId: hostMachineId(sshHost, ESSID),
      username: 'root',
      userType: 'root',
      kind: 'scp',
    });
    // Announce while the round-trip is pending, then ONE completed line. A live
    // progress bar is what an append-only terminal cannot honestly draw.
    expect(lines).toEqual([
      `Connecting to ${sshHost.ip}...`,
      `passwords.txt   100%  ${WORDS.length} bytes`,
    ]);
    expect(exitCode).toBe(0);
  });

  it('gives the copy the mode the source has, not the default of the account that carried it', async () => {
    const { sshHost } = pickHosts();
    const mode = {
      read: ['root', 'user', 'guest'],
      write: ['root', 'user'],
      execute: ['root', 'user'],
    } as const;
    const tree = buildDirectory({
      root: buildDirectory(
        { 'passwords.txt': buildFile(WORDS, { owner: 'alice', perms: mode }) },
        { owner: 'root' },
      ),
    });
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));

    await drain(await scp.execute(scpEnv({ write, tree }), upload(sshHost), new Map()));

    expect(write).toHaveBeenCalledWith(expect.anything(), REMOTE_DEST, WORDS, {
      permissions: mode,
    });
  });

  it('ends the session it opened once the file has landed', async () => {
    const { sshHost } = pickHosts();
    const end = vi.fn<(sessionId: string) => void>();
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(async () => ({
      ok: true,
      userType: 'root',
    }));
    const env = scpEnv({ end, authenticate });

    await drain(await scp.execute(env, upload(sshHost), new Map()));

    expect(end).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledWith(authenticate.mock.calls[0]![0].sessionId);
  });

  it('ends the session even when the tier refuses the write, leaving no file behind', async () => {
    const { sshHost } = pickHosts();
    const end = vi.fn<(sessionId: string) => void>();
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({
      ok: false,
      error: 'permission_denied',
    }));
    const env = scpEnv({ end, write });

    const { lines, exitCode } = await drain(await scp.execute(env, upload(sshHost), new Map()));

    expect(lines).toContain(`scp: ${REMOTE_DEST}: Permission denied`);
    expect(lines).not.toContain(`passwords.txt   100%  ${WORDS.length} bytes`);
    expect(exitCode).toBe(1);
    // A single atomic write, so a refusal moved nothing — and the row it opened is
    // still closed behind it.
    expect(write).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('reports a refused credential and opens no session to end', async () => {
    const { sshHost } = pickHosts();
    const end = vi.fn<(sessionId: string) => void>();
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));
    const env = scpEnv({
      end,
      write,
      authenticate: async () => ({ ok: false, error: 'invalid_credentials' }),
    });

    const { lines, exitCode } = await drain(await scp.execute(env, upload(sshHost), new Map()));

    expect(lines).toContain('Permission denied (password).');
    expect(exitCode).toBe(1);
    expect(write).not.toHaveBeenCalled();
    expect(end).not.toHaveBeenCalled();
  });

  it('validates the source before connecting, so a typo never reaches the target', async () => {
    const { sshHost } = pickHosts();
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(async () => ({
      ok: true,
      userType: 'root',
    }));
    const prompt = vi.fn<NonNullable<EnvOver['prompt']>>(async () => 'hunter2');
    const env = scpEnv({ authenticate, prompt });

    const { lines, exitCode } = await drain(
      await scp.execute(env, ['/root/nope.txt', `root@${sshHost.ip}:${REMOTE_DEST}`], new Map()),
    );

    expect(lines).toEqual(['scp: /root/nope.txt: No such file or directory']);
    expect(exitCode).toBe(1);
    // Nothing was typed and nothing was sent: the target's log has no reason to
    // record a visit that never happened.
    expect(prompt).not.toHaveBeenCalled();
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('refuses a directory as the source until recursive copies exist', async () => {
    const { sshHost } = pickHosts();
    const env = scpEnv();

    const { lines, exitCode } = await drain(
      await scp.execute(env, ['/root/notes', `root@${sshHost.ip}:${REMOTE_DEST}`], new Map()),
    );

    expect(lines).toEqual(['scp: /root/notes: Is a directory']);
    expect(exitCode).toBe(1);
  });

  it('refuses a host whose sshd is not running without asking for a password', async () => {
    const { noSshHost } = pickHosts();
    const prompt = vi.fn<NonNullable<EnvOver['prompt']>>(async () => 'hunter2');
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(async () => ({
      ok: true,
      userType: 'root',
    }));
    const env = scpEnv({ prompt, authenticate });

    const { lines, exitCode } = await drain(await scp.execute(env, upload(noSshHost), new Map()));

    expect(lines).toEqual([`scp: connect to host ${noSshHost.ip} port 22: Connection refused`]);
    expect(exitCode).toBe(1);
    expect(prompt).not.toHaveBeenCalled();
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('reaches a host whose sshd listens on the port -p names', async () => {
    const { host: altHost, port } = altPortHost();
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));
    const env = scpEnv({ write, essid: ALT_PORT_ESSID });

    const { exitCode } = await drain(
      await scp.execute(env, upload(altHost), new Map([['-p', String(port)]])),
    );

    expect(exitCode).toBe(0);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('refuses a port the target is not serving ssh on', async () => {
    const { sshHost } = pickHosts();
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(async () => ({
      ok: true,
      userType: 'root',
    }));
    const env = scpEnv({ authenticate });

    const { lines, exitCode } = await drain(
      await scp.execute(env, upload(sshHost), new Map([['-p', '9999']])),
    );

    expect(lines).toEqual([`scp: connect to host ${sshHost.ip} port 9999: Connection refused`]);
    expect(exitCode).toBe(1);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('falls back to the port the target is serving when -p carries no usable value', async () => {
    const { sshHost } = pickHosts();
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));
    const env = scpEnv({ write });

    const { exitCode } = await drain(
      await scp.execute(env, upload(sshHost), new Map([['-p', 'not-a-port']])),
    );

    expect(exitCode).toBe(0);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('sends the typed password and lets the server decide the tier', async () => {
    const { sshHost } = pickHosts();
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(async () => ({
      ok: true,
      userType: 'user',
    }));
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));
    const env = scpEnv({ authenticate, write, prompt: async () => 'letmein' });

    await drain(await scp.execute(env, upload(sshHost), new Map()));

    expect(authenticate.mock.calls[0]![0]).toMatchObject({
      essid: ESSID,
      targetIp: sshHost.ip,
      username: 'root',
      credential: { password: 'letmein' },
    });
    // Server-derived, never a client claim: the tier that came back is the tier the
    // write is stamped with.
    expect(write.mock.calls[0]![0]).toMatchObject({ userType: 'user' });
  });

  it('takes nothing and opens nothing when the password prompt is abandoned', async () => {
    const { sshHost } = pickHosts();
    const end = vi.fn<(sessionId: string) => void>();
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(async () => ({
      ok: true,
      userType: 'root',
    }));
    const env = scpEnv({
      end,
      write,
      authenticate,
      prompt: async () => {
        throw new Error('aborted');
      },
    });

    const { lines, exitCode } = await drain(await scp.execute(env, upload(sshHost), new Map()));

    expect(exitCode).toBe(130);
    // Silently: an abandoned prompt is not an error to report back, and the player
    // is already looking at their own shell.
    expect(lines).toEqual([]);
    expect(authenticate).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(end).not.toHaveBeenCalled();
  });

  it('reports the two operands it needs when the destination names no remote host', async () => {
    const env = scpEnv();

    const { lines, exitCode } = await drain(
      await scp.execute(env, [SOURCE, '/tmp/passwords.txt'], new Map()),
    );

    expect(lines).toEqual(['usage: scp [-p port] <local-file> <user>@<host>:<path>']);
    expect(exitCode).toBe(1);
  });

  it.each([
    ['no operands at all', []],
    ['a source with nowhere to put it', [SOURCE]],
    ['an account with no host', ['pw.txt', 'root@:/root/pw.txt']],
    ['a host with no account', ['pw.txt', '@192.168.1.5:/root/pw.txt']],
    ['a destination with no path', ['pw.txt', 'root@192.168.1.5:']],
    ['a host with no path separator', ['pw.txt', 'root@192.168.1.5']],
  ])('reports usage for %s, sending nothing anywhere', async (_case, args) => {
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(async () => ({
      ok: true,
      userType: 'root',
    }));
    const env = scpEnv({ authenticate });

    const { lines, exitCode } = await drain(await scp.execute(env, args, new Map()));

    expect(lines).toEqual(['usage: scp [-p port] <local-file> <user>@<host>:<path>']);
    expect(exitCode).toBe(1);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('splits the destination into the account, the host and the path it names', async () => {
    const { sshHost } = pickHosts();
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(async () => ({
      ok: true,
      userType: 'user',
    }));
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));
    const env = scpEnv({ authenticate, write });

    await drain(
      await scp.execute(env, [SOURCE, `deploy@${sshHost.ip}:/home/deploy/list.txt`], new Map()),
    );

    expect(authenticate.mock.calls[0]![0]).toMatchObject({
      targetIp: sshHost.ip,
      username: 'deploy',
    });
    expect(write.mock.calls[0]![1]).toBe('/home/deploy/list.txt');
    // The row it opens names the account it was opened for, so a transfer that
    // outlives its command is traceable in the sessions table rather than anonymous.
    expect(authenticate.mock.calls[0]![0].sessionId).toContain('deploy');
  });

  it('reads a path with no leading slash from the home of the account it logged in as', async () => {
    const { sshHost } = pickHosts();
    const read = vi.fn<NonNullable<EnvOver['read']>>(async () => ({ ok: true, content: PASSWD }));
    const env = scpEnv({ read });

    await drain(
      await scp.execute(env, download(sshHost, '/root/stolen.txt', 'notes.txt'), new Map()),
    );

    // Where a login would have put them. The tier that decides which directory that
    // is comes back with the credential, so the remote half of the command line
    // cannot be resolved until the session exists.
    expect(read.mock.calls[0]![1]).toBe('/root/notes.txt');
  });

  it('resolves a relative remote path against the home the tier that came back names', async () => {
    const { sshHost } = pickHosts();
    const read = vi.fn<NonNullable<EnvOver['read']>>(async () => ({ ok: true, content: PASSWD }));
    const env = scpEnv({ read, authenticate: async () => ({ ok: true, userType: 'user' }) });

    await drain(
      await scp.execute(
        env,
        [`deploy@${sshHost.ip}:notes.txt`, '/root/stolen.txt'],
        new Map(),
      ),
    );

    // Not `/root`: an ordinary account lives under `/home`, and guessing otherwise
    // would read a path only root has.
    expect(read.mock.calls[0]![1]).toBe('/home/deploy/notes.txt');
  });

  it('carries a file to a relative remote path from that same home', async () => {
    const { sshHost } = pickHosts();
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));
    const env = scpEnv({ write });

    await drain(await scp.execute(env, upload(sshHost, 'list.txt'), new Map()));

    // One rule, both directions: the remote half means the same thing whichever
    // end of the command line it is typed at.
    expect(write.mock.calls[0]![1]).toBe('/root/list.txt');
  });

  it('carries a file into a remote directory under the name it wore at home', async () => {
    const { sshHost } = pickHosts();
    const read = vi.fn<NonNullable<EnvOver['read']>>(async () => ({
      ok: false,
      error: 'is_directory',
    }));
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));
    const env = scpEnv({ read, write });

    const { lines, exitCode } = await drain(
      await scp.execute(env, [SOURCE, `pi@${sshHost.ip}:/home/pi`], new Map()),
    );

    // Written to the directory's own path, the file would stand where the directory
    // stood and the account's home would be gone.
    expect(read.mock.calls[0]![1]).toBe('/home/pi');
    expect(write.mock.calls[0]![1]).toBe('/home/pi/passwords.txt');
    expect(lines.at(-1)).toBe(`passwords.txt   100%  ${WORDS.length} bytes`);
    expect(exitCode).toBe(0);
  });

  it('carries a file to a remote name nothing stands at yet as that name', async () => {
    const { sshHost } = pickHosts();
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));
    const env = scpEnv({
      read: async () => ({ ok: false, error: 'not_found' }),
      write,
    });

    await drain(await scp.execute(env, upload(sshHost, '/root/list.txt'), new Map()));

    expect(write.mock.calls[0]![1]).toBe('/root/list.txt');
  });

  it('says the round-trip failed and writes nothing when it cannot see what the destination is', async () => {
    const { sshHost } = pickHosts();
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));
    const end = vi.fn<(sessionId: string) => void>();
    const env = scpEnv({ read: async () => ({ ok: false, error: 'network_error' }), write, end });

    const { lines, exitCode } = await drain(
      await scp.execute(env, upload(sshHost, '/home/pi'), new Map()),
    );

    // Guessing would put the file at a path that may be a directory, which is the one
    // write that destroys what it lands on.
    expect(lines.at(-1)).toBe('Connection closed by remote host.');
    expect(exitCode).toBe(1);
    expect(write).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('writes nothing when interrupted while it was looking at the destination', async () => {
    const { sshHost } = pickHosts();
    const controller = new AbortController();
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));
    const env = scpEnv({
      signal: controller.signal,
      read: async () => {
        controller.abort();
        return { ok: false, error: 'is_directory' };
      },
      write,
    });

    const { lines, exitCode } = await drain(
      await scp.execute(env, upload(sshHost, '/home/pi'), new Map()),
    );

    expect(exitCode).toBe(130);
    expect(lines).not.toContain(`passwords.txt   100%  ${WORDS.length} bytes`);
    expect(write).not.toHaveBeenCalled();
  });

  it('says the round-trip failed rather than blaming the tier when a carried file never arrives', async () => {
    const { sshHost } = pickHosts();
    const end = vi.fn<(sessionId: string) => void>();
    const env = scpEnv({ end, write: async () => ({ ok: false, error: 'network_error' }) });

    const { lines, exitCode } = await drain(await scp.execute(env, upload(sshHost), new Map()));

    // A write that never reached the far side is OURS, exactly as a read that never
    // did is — and `Permission denied` would send the player hunting a tier problem
    // they do not have.
    expect(lines).toContain('Connection closed by remote host.');
    expect(lines).not.toContain(`scp: ${REMOTE_DEST}: Permission denied`);
    expect(exitCode).toBe(1);
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('says a file too big to carry is too large, rather than a dropped connection', async () => {
    const { sshHost } = pickHosts();
    const end = vi.fn<(sessionId: string) => void>();
    const env = scpEnv({ end, write: async () => ({ ok: false, error: 'too_large' }) });

    const { lines, exitCode } = await drain(await scp.execute(env, upload(sshHost), new Map()));

    // The file was refused before it left, so the far side neither failed nor refused.
    expect(lines).toContain(`scp: ${REMOTE_DEST}: File too large`);
    expect(lines).not.toContain('Connection closed by remote host.');
    expect(exitCode).toBe(1);
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('tells the target where the transfer came from, so the login line names an address', async () => {
    const { sshHost } = pickHosts();
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(async () => ({
      ok: true,
      userType: 'root',
    }));
    const env = scpEnv({ authenticate });

    await drain(await scp.execute(env, upload(sshHost), new Map()));

    // The defender's only lead on a silent door, so it is the server's to derive from
    // the player's own lease — never a claim this side makes.
    expect(authenticate.mock.calls[0]![0]).not.toHaveProperty('sourceIp');
  });

  it('names the account and host it is asking a password for', async () => {
    const { sshHost } = pickHosts();
    const prompt = vi.fn<NonNullable<EnvOver['prompt']>>(async () => 'hunter2');
    const env = scpEnv({ prompt });

    await drain(await scp.execute(env, upload(sshHost), new Map()));

    expect(prompt).toHaveBeenCalledWith({
      message: `root@${sshHost.ip}'s password: `,
      masked: true,
    });
  });

  it('refuses an address that is nobody on this network', async () => {
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(async () => ({
      ok: true,
      userType: 'root',
    }));
    const env = scpEnv({ authenticate });

    const { lines, exitCode } = await drain(
      await scp.execute(env, [SOURCE, `root@192.168.99.99:${REMOTE_DEST}`], new Map()),
    );

    expect(lines).toEqual(['scp: connect to host 192.168.99.99 port 22: No route to host']);
    expect(exitCode).toBe(1);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('refuses to transfer anything while the machine is off the network', async () => {
    const { sshHost } = pickHosts();
    const env = scpEnv({ connectivity: buildColdStartConnectivity(PUBKEY) });

    const { lines, exitCode } = await drain(await scp.execute(env, upload(sshHost), new Map()));

    expect(lines).toEqual(['scp: Network is unreachable']);
    expect(exitCode).toBe(1);
  });

  it('refuses while associated to an access point that has issued no address', async () => {
    const { sshHost } = pickHosts();
    // Associated but unaddressed: there is an ESSID to name and still no way to
    // reach anyone, which is a different failure from never having joined.
    const associated = onlineConnectivity(ESSID);
    const wlan0 = associated.interfaces.get('wlan0');
    if (wlan0 === undefined || wlan0.kind !== 'wireless') throw new Error('no wlan0');
    const env = scpEnv({
      connectivity: {
        interfaces: new Map(associated.interfaces).set('wlan0', { ...wlan0, ipv4: null }),
      },
    });

    const { lines, exitCode } = await drain(await scp.execute(env, upload(sshHost), new Map()));

    expect(lines).toEqual(['scp: Network is unreachable']);
    expect(exitCode).toBe(1);
  });

  it.each([
    ['zero', '0'],
    ['negative', '-22'],
    ['fractional', '22.5'],
  ])('treats a %s -p as no port at all and uses the one being served', async (_case, value) => {
    const { sshHost } = pickHosts();
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));
    const env = scpEnv({ write });

    const { exitCode } = await drain(
      await scp.execute(env, upload(sshHost), new Map([['-p', value]])),
    );

    expect(exitCode).toBe(0);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('uses the served port when -p is given with no value', async () => {
    const { sshHost } = pickHosts();
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));
    const env = scpEnv({ write });

    const { exitCode } = await drain(
      await scp.execute(env, upload(sshHost), new Map([['-p', true]])),
    );

    expect(exitCode).toBe(0);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('reports a transfer that could not reach the far side without claiming a password was wrong', async () => {
    const { sshHost } = pickHosts();
    const end = vi.fn<(sessionId: string) => void>();
    const env = scpEnv({ end, authenticate: async () => ({ ok: false, error: 'network_error' }) });

    const { lines, exitCode } = await drain(await scp.execute(env, upload(sshHost), new Map()));

    expect(lines).toContain(`scp: connect to host ${sshHost.ip} port 22: Connection refused`);
    expect(lines).not.toContain('Permission denied (password).');
    expect(exitCode).toBe(1);
    expect(end).not.toHaveBeenCalled();
  });

  describe('taking a file off the target', () => {
    it('lands the file under its own name when the destination names a directory', async () => {
      const { sshHost } = pickHosts();
      const localWrite = vi.fn<PatchApi['write']>(async () => ({ ok: true }));
      const read = vi.fn<NonNullable<EnvOver['read']>>(async () => ({
        ok: true,
        content: PASSWD,
      }));
      const end = vi.fn<(sessionId: string) => void>();
      const env = scpEnv({ localWrite, read, end });

      const { lines, exitCode } = await drain(
        await scp.execute(env, download(sshHost), new Map()),
      );

      // Read at the session's tier, off the machine the server resolved.
      expect(read).toHaveBeenCalledTimes(1);
      const [session, remotePath] = read.mock.calls[0]!;
      expect(remotePath).toBe(REMOTE_SOURCE);
      expect(session).toMatchObject({
        machineId: hostMachineId(sshHost, ESSID),
        username: 'root',
        kind: 'scp',
      });
      // `./` is the directory the player is standing in, so the file arrives beside
      // them wearing the name it had on the box it came from.
      expect(localWrite).toHaveBeenCalledTimes(1);
      expect(localWrite.mock.calls[0]![0]).toBe('/root/passwd');
      expect(localWrite.mock.calls[0]![1]).toBe(PASSWD);
      expect(lines).toEqual([
        `Connecting to ${sshHost.ip}...`,
        `passwd   100%  ${PASSWD.length} bytes`,
      ]);
      expect(exitCode).toBe(0);
      expect(end).toHaveBeenCalledTimes(1);
    });

    it('lands the file at the exact path the destination names', async () => {
      const { sshHost } = pickHosts();
      const localWrite = vi.fn<PatchApi['write']>(async () => ({ ok: true }));
      const env = scpEnv({ localWrite });

      const { exitCode } = await drain(
        await scp.execute(env, download(sshHost, '/root/stolen.txt'), new Map()),
      );

      expect(localWrite.mock.calls[0]![0]).toBe('/root/stolen.txt');
      expect(localWrite.mock.calls[0]![1]).toBe(PASSWD);
      expect(exitCode).toBe(0);
    });

    it('refuses a remote path the tier cannot read exactly as one that is not there', async () => {
      const { sshHost } = pickHosts();
      const sealed = await drain(
        await scp.execute(
          scpEnv({ read: async () => ({ ok: false, error: 'permission_denied' }) }),
          download(sshHost, './', '/root/.ssh/id_rsa'),
          new Map(),
        ),
      );
      const absent = await drain(
        await scp.execute(
          scpEnv({ read: async () => ({ ok: false, error: 'not_found' }) }),
          download(sshHost, './', '/root/.ssh/id_rsa'),
          new Map(),
        ),
      );

      // Identical, deliberately: telling them apart maps out a stranger's box from
      // outside the tier that is allowed to see it — the same argument ftp's `cd`
      // makes about the box it is standing on.
      expect(sealed).toEqual(absent);
      expect(sealed.lines).toContain('scp: /root/.ssh/id_rsa: No such file or directory');
      expect(sealed.exitCode).toBe(1);
    });

    it('names a remote directory rather than reporting it missing', async () => {
      const { sshHost } = pickHosts();
      const env = scpEnv({ read: async () => ({ ok: false, error: 'is_directory' }) });

      const { lines, exitCode } = await drain(
        await scp.execute(env, download(sshHost, './', '/etc'), new Map()),
      );

      // A directory is neither missing nor sealed: the tier that reached it could
      // have listed it anyway, so naming it costs nothing and makes the absent `-r`
      // legible instead of mysterious.
      expect(lines).toContain('scp: /etc: not a regular file');
      expect(exitCode).toBe(1);
    });

    it('says the round-trip failed rather than claiming the file is gone', async () => {
      const { sshHost } = pickHosts();
      const localWrite = vi.fn<PatchApi['write']>(async () => ({ ok: true }));
      const env = scpEnv({ localWrite, read: async () => ({ ok: false, error: 'network_error' }) });

      const { lines, exitCode } = await drain(
        await scp.execute(env, download(sshHost), new Map()),
      );

      // Ours, not the target's. A player told the file is missing stops looking for
      // something that is probably still there.
      expect(lines).toContain('Connection closed by remote host.');
      expect(lines).not.toContain(`scp: ${REMOTE_SOURCE}: No such file or directory`);
      expect(exitCode).toBe(1);
      expect(localWrite).not.toHaveBeenCalled();
    });

    it('ends the session whether the file came back or not', async () => {
      const { sshHost } = pickHosts();
      const end = vi.fn<(sessionId: string) => void>();
      const env = scpEnv({ end, read: async () => ({ ok: false, error: 'not_found' }) });

      await drain(await scp.execute(env, download(sshHost), new Map()));

      expect(end).toHaveBeenCalledTimes(1);
    });

    it('reports a refused local write, lands nothing, and still closes the row', async () => {
      const { sshHost } = pickHosts();
      const end = vi.fn<(sessionId: string) => void>();
      const localWrite = vi.fn<PatchApi['write']>(async () => ({
        ok: false,
        error: 'permission_denied',
      }));
      const env = scpEnv({ end, localWrite });

      const { lines, exitCode } = await drain(
        await scp.execute(env, download(sshHost, '/root/stolen.txt'), new Map()),
      );

      expect(lines).toContain('scp: /root/stolen.txt: Permission denied');
      expect(lines).not.toContain(`passwd   100%  ${PASSWD.length} bytes`);
      expect(exitCode).toBe(1);
      expect(end).toHaveBeenCalledTimes(1);
    });

    it('says the round-trip failed rather than blaming the tier when the landing never happens', async () => {
      const { sshHost } = pickHosts();
      const env = scpEnv({ localWrite: async () => ({ ok: false, error: 'network_error' }) });

      const { lines, exitCode } = await drain(
        await scp.execute(env, download(sshHost, '/root/stolen.txt'), new Map()),
      );

      // The bytes came back and then could not be persisted. Naming that a
      // permission problem points the player at their own tier, which was never in
      // question — they had already read the file.
      expect(lines).toContain('Connection closed by remote host.');
      expect(lines).not.toContain('scp: /root/stolen.txt: Permission denied');
      expect(exitCode).toBe(1);
    });

    it('says a file too big to keep is too large, rather than a dropped connection', async () => {
      const { sshHost } = pickHosts();
      const env = scpEnv({ localWrite: async () => ({ ok: false, error: 'too_large' }) });

      const { lines, exitCode } = await drain(
        await scp.execute(env, download(sshHost, '/root/stolen.txt'), new Map()),
      );

      // The bytes came back whole; they are simply more than one save can hold.
      expect(lines).toContain('scp: /root/stolen.txt: File too large');
      expect(lines).not.toContain('Connection closed by remote host.');
      expect(exitCode).toBe(1);
    });

    it('lands nothing and still closes the row when interrupted after the file is read', async () => {
      const { sshHost } = pickHosts();
      const controller = new AbortController();
      const localWrite = vi.fn<PatchApi['write']>(async () => ({ ok: true }));
      const end = vi.fn<(sessionId: string) => void>();
      const env = scpEnv({
        end,
        localWrite,
        signal: controller.signal,
        read: async () => {
          controller.abort();
          return { ok: true, content: PASSWD };
        },
      });

      const { lines, exitCode } = await drain(
        await scp.execute(env, download(sshHost), new Map()),
      );

      // The bytes were in hand and are dropped: a file half-taken is a file the
      // player did not ask for. The row still closes — an abandoned command must
      // not leave a door open behind it.
      expect(localWrite).not.toHaveBeenCalled();
      expect(end).toHaveBeenCalledTimes(1);
      expect(exitCode).toBe(130);
      expect(lines).toEqual([`Connecting to ${sshHost.ip}...`]);
    });

    it('sends nothing and still closes the row when interrupted before the transfer starts', async () => {
      const { sshHost } = pickHosts();
      const controller = new AbortController();
      const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));
      const end = vi.fn<(sessionId: string) => void>();
      const env = scpEnv({
        end,
        write,
        signal: controller.signal,
        authenticate: async () => {
          controller.abort();
          return { ok: true, userType: 'root' };
        },
      });

      const { exitCode } = await drain(await scp.execute(env, upload(sshHost), new Map()));

      expect(write).not.toHaveBeenCalled();
      expect(end).toHaveBeenCalledTimes(1);
      expect(exitCode).toBe(130);
    });

    it('refuses a destination with nowhere to land before it connects', async () => {
      const { sshHost } = pickHosts();
      const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
        async () => ({ ok: true, userType: 'root' }),
      );
      const prompt = vi.fn<NonNullable<EnvOver['prompt']>>(async () => 'hunter2');
      const env = scpEnv({ authenticate, prompt });

      const { lines, exitCode } = await drain(
        await scp.execute(env, download(sshHost, '/nope/passwd'), new Map()),
      );

      // The player's own mistake, on their own box — and it must not cost them a
      // line in somebody else's log, which is the rule the upload's source check
      // already follows.
      expect(lines).toEqual(['scp: /nope/passwd: No such file or directory']);
      expect(exitCode).toBe(1);
      expect(prompt).not.toHaveBeenCalled();
      expect(authenticate).not.toHaveBeenCalled();
    });

    it('refuses to copy between two remote hosts', async () => {
      const { sshHost } = pickHosts();
      const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
        async () => ({ ok: true, userType: 'root' }),
      );
      const env = scpEnv({ authenticate });

      const { lines, exitCode } = await drain(
        await scp.execute(
          env,
          [`root@${sshHost.ip}:${REMOTE_SOURCE}`, `root@192.168.1.9:/root/passwd`],
          new Map(),
        ),
      );

      // Two hosts is two transient sessions in one command; until that exists the
      // operand rule has no answer, and guessing one would move a file somewhere
      // nobody asked for.
      expect(lines).toEqual(['usage: scp [-p port] <local-file> <user>@<host>:<path>']);
      expect(exitCode).toBe(1);
      expect(authenticate).not.toHaveBeenCalled();
    });

    it('takes the file without the record ftp leaves behind for the same theft', async () => {
      const { sshHost } = pickHosts();
      const record = vi.fn();
      const remoteTree = buildDirectory({
        etc: buildDirectory({ passwd: buildFile(PASSWD, { owner: 'root' }) }, { owner: 'root' }),
      });
      const ftpEnv = mockCommandEnv({
        fs: mockFsViewFromTree(originTree(), { userType: 'root', cwd: asAbsPath('/root') }),
        patches: mockPatchApi({ write: async () => ({ ok: true }) }),
        ftp: mockFtpApi({
          fs: mockFsViewFromTree(remoteTree, { userType: 'root', cwd: asAbsPath('/') }),
          recordTransfer: record,
        }),
      });

      await runFtpLine(ftpEnv, `get ${REMOTE_SOURCE}`);

      expect(record).toHaveBeenCalledWith({
        direction: 'download',
        path: REMOTE_SOURCE,
        bytes: PASSWD.length,
      });

      // The same file, off the same box, through the other door — with the SAME
      // ledger watching, so silence here is measured rather than assumed. Two doors,
      // two costs: ftp is easier to open and itemises every byte; scp needs a
      // credential you already earned and takes the file without a word.
      const { exitCode } = await drain(
        await scp.execute(
          scpEnv({ recordTransfer: record }),
          download(sshHost, '/root/stolen.txt'),
          new Map(),
        ),
      );

      expect(exitCode).toBe(0);
      expect(record).toHaveBeenCalledTimes(1);
    });
  });

  /**
   * The same transfer, against somebody else's machine. A public address names an
   * ACCESS POINT rather than a box, so which machine sits behind the port its owner
   * forwarded is not derivable here — the server resolves it, and the session lands
   * on the id it names. What the door insists on is that the forward is answered by
   * SSHD: scp reaches exactly what ssh reaches, and a forward onto a stranger's ftp
   * daemon is not a door this command can open.
   */
  describe('across the network', () => {
    const THEIR_PUBLIC_IP = '87.0.113.7';
    const THEIR_BOX = 'workstation-a1b2c3d4';
    const FORWARD = 2222;

    type PublicOver = EnvOver & {
      readonly ports?: readonly { readonly port: number; readonly service: string }[];
      readonly found?: boolean;
      readonly authenticatePublic?: (params: PublicAuthParams) => Promise<PublicAuthResult>;
    };

    const publicEnv = (over: PublicOver = {}) => {
      const base = scpEnv(over);
      return mockCommandEnv({
        ...base,
        scan: mockScanApi({
          resolvePublic: async () => ({
            found: over.found ?? true,
            ports: over.ports ?? [{ port: FORWARD, service: 'ssh' }],
          }),
        }),
        scp: mockScpApi({
          ...base.scp,
          authenticatePublic:
            over.authenticatePublic ??
            (async () => ({ ok: true, userType: 'root', machineId: THEIR_BOX, essid: THEIR_ESSID })),
        }),
      });
    };

    const carryAcross = (dest = REMOTE_DEST): readonly string[] => [
      SOURCE,
      `root@${THEIR_PUBLIC_IP}:${dest}`,
    ];

    const takeAcross = (destination = './', source = REMOTE_SOURCE): readonly string[] => [
      `root@${THEIR_PUBLIC_IP}:${source}`,
      destination,
    ];

    const forwarded = new Map([['-p', String(FORWARD)]]);

    it('carries a file onto the box behind the forward, on the machine the server names', async () => {
      const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));
      const authenticatePublic = vi.fn<
        (params: PublicAuthParams) => Promise<PublicAuthResult>
      >(async () => ({ ok: true, userType: 'root', machineId: THEIR_BOX, essid: THEIR_ESSID }));
      const env = publicEnv({ write, authenticatePublic });

      const { lines, exitCode } = await drain(
        await scp.execute(env, carryAcross(), forwarded),
      );

      expect(authenticatePublic.mock.calls[0]![0]).toMatchObject({
        target: THEIR_PUBLIC_IP,
        port: FORWARD,
        username: 'root',
        credential: { password: 'hunter2' },
      });
      // The client cannot know which box a stranger's port reaches, so the write is
      // stamped with the id that came back rather than one resolved here.
      expect(write.mock.calls[0]![0]).toMatchObject({
        machineId: THEIR_BOX,
        kind: 'scp',
        essid: THEIR_ESSID,
      });
      expect(write.mock.calls[0]![1]).toBe(REMOTE_DEST);
      expect(write.mock.calls[0]![2]).toBe(WORDS);
      expect(lines).toEqual([
        `Connecting to ${THEIR_PUBLIC_IP}...`,
        `passwords.txt   100%  ${WORDS.length} bytes`,
      ]);
      expect(exitCode).toBe(0);
    });

    it('takes a file off the box behind the forward and lands it where the player stands', async () => {
      const read = vi.fn<NonNullable<EnvOver['read']>>(async () => ({ ok: true, content: PASSWD }));
      const localWrite = vi.fn<PatchApi['write']>(async () => ({ ok: true }));
      const env = publicEnv({ read, localWrite });

      const { lines, exitCode } = await drain(await scp.execute(env, takeAcross(), forwarded));

      expect(read.mock.calls[0]![0]).toMatchObject({ machineId: THEIR_BOX, kind: 'scp' });
      expect(read.mock.calls[0]![1]).toBe(REMOTE_SOURCE);
      expect(localWrite.mock.calls[0]![0]).toBe('/root/passwd');
      expect(localWrite.mock.calls[0]![1]).toBe(PASSWD);
      expect(lines).toEqual([
        `Connecting to ${THEIR_PUBLIC_IP}...`,
        `passwd   100%  ${PASSWD.length} bytes`,
      ]);
      expect(exitCode).toBe(0);
    });

    it('names the box the transfer is being run from, so the target learns where it came from', async () => {
      const authenticatePublic = vi.fn<
        (params: PublicAuthParams) => Promise<PublicAuthResult>
      >(async () => ({ ok: true, userType: 'root', machineId: THEIR_BOX, essid: THEIR_ESSID }));

      await drain(
        await scp.execute(publicEnv({ authenticatePublic }), carryAcross(), forwarded),
      );

      // Without it the server can only derive the address the player OWNS, which
      // stops being true the moment the transfer is run from a box they took.
      expect(authenticatePublic.mock.calls[0]![0].callerMachineId).toBe('skylab-deadbeef');
    });

    it('refuses a forward answered by another daemon without asking for a password', async () => {
      const prompt = vi.fn<NonNullable<EnvOver['prompt']>>(async () => 'hunter2');
      const authenticatePublic = vi.fn<
        (params: PublicAuthParams) => Promise<PublicAuthResult>
      >(async () => ({ ok: true, userType: 'root', machineId: THEIR_BOX, essid: THEIR_ESSID }));
      const env = publicEnv({
        prompt,
        authenticatePublic,
        ports: [{ port: FORWARD, service: 'ftp' }],
      });

      const { lines, exitCode } = await drain(await scp.execute(env, carryAcross(), forwarded));

      // A forward names ONE internal port. Handing a password to a daemon that
      // could never have accepted it spends the credential for nothing.
      expect(lines).toEqual([
        `scp: connect to host ${THEIR_PUBLIC_IP} port ${FORWARD}: Connection refused`,
      ]);
      expect(exitCode).toBe(1);
      expect(prompt).not.toHaveBeenCalled();
      expect(authenticatePublic).not.toHaveBeenCalled();
    });

    it('opens on the forward that answers ssh, even when their box publishes others', async () => {
      const authenticatePublic = vi.fn<
        (params: PublicAuthParams) => Promise<PublicAuthResult>
      >(async () => ({ ok: true, userType: 'root', machineId: THEIR_BOX, essid: THEIR_ESSID }));
      const env = publicEnv({
        authenticatePublic,
        ports: [
          { port: 2121, service: 'ftp' },
          { port: FORWARD, service: 'ssh' },
        ],
      });

      const { exitCode } = await drain(await scp.execute(env, carryAcross(), forwarded));

      // One published forward being a different door must not close the one asked for.
      expect(exitCode).toBe(0);
      expect(authenticatePublic.mock.calls[0]![0].port).toBe(FORWARD);
    });

    it('refuses a port their box does not forward, even while it forwards ssh elsewhere', async () => {
      const prompt = vi.fn<NonNullable<EnvOver['prompt']>>(async () => 'hunter2');
      const env = publicEnv({ prompt, ports: [{ port: FORWARD, service: 'ssh' }] });

      const { lines, exitCode } = await drain(
        await scp.execute(env, carryAcross(), new Map([['-p', '2121']])),
      );

      // The door has to answer on the port that was KNOCKED on. A stranger serving
      // ssh somewhere else on their gateway is not an invitation to the port the
      // player named.
      expect(lines).toEqual([`scp: connect to host ${THEIR_PUBLIC_IP} port 2121: Connection refused`]);
      expect(exitCode).toBe(1);
      expect(prompt).not.toHaveBeenCalled();
    });

    it('refuses an address that answers nothing without asking for a password', async () => {
      const prompt = vi.fn<NonNullable<EnvOver['prompt']>>(async () => 'hunter2');
      const env = publicEnv({ prompt, found: false });

      const { lines, exitCode } = await drain(await scp.execute(env, carryAcross(), forwarded));

      expect(lines).toEqual([
        `scp: connect to host ${THEIR_PUBLIC_IP} port ${FORWARD}: No route to host`,
      ]);
      expect(exitCode).toBe(1);
      expect(prompt).not.toHaveBeenCalled();
    });

    it('knocks on the ssh port when the player names none', async () => {
      const authenticatePublic = vi.fn<
        (params: PublicAuthParams) => Promise<PublicAuthResult>
      >(async () => ({ ok: true, userType: 'root', machineId: THEIR_BOX, essid: THEIR_ESSID }));
      const env = publicEnv({ authenticatePublic, ports: [{ port: 22, service: 'ssh' }] });

      await drain(await scp.execute(env, carryAcross(), new Map()));

      // 22, because the transfer rides sshd — the same port a login would use.
      expect(authenticatePublic.mock.calls[0]![0].port).toBe(22);
    });

    it.each([
      ['a bare flag', true as const],
      ['a word', 'twentytwo'],
      ['zero', '0'],
      ['a negative', '-22'],
    ])('falls back to the ssh port when -p carries %s', async (_case, value) => {
      const authenticatePublic = vi.fn<
        (params: PublicAuthParams) => Promise<PublicAuthResult>
      >(async () => ({ ok: true, userType: 'root', machineId: THEIR_BOX, essid: THEIR_ESSID }));
      const env = publicEnv({ authenticatePublic, ports: [{ port: 22, service: 'ssh' }] });

      await drain(await scp.execute(env, carryAcross(), new Map([['-p', value]])));

      expect(authenticatePublic.mock.calls[0]![0].port).toBe(22);
    });

    it('ends the row it opened on a stranger box, whichever way the transfer went', async () => {
      const landed = vi.fn<(sessionId: string) => void>();
      const refused = vi.fn<(sessionId: string) => void>();

      await drain(await scp.execute(publicEnv({ end: landed }), carryAcross(), forwarded));
      await drain(
        await scp.execute(
          publicEnv({ end: refused, write: async () => ({ ok: false, error: 'permission_denied' }) }),
          carryAcross(),
          forwarded,
        ),
      );

      // A row on somebody else's box outliving the command that opened it is a door
      // held ajar on a machine its owner can end but the visitor has walked away from.
      expect(landed).toHaveBeenCalledTimes(1);
      expect(refused).toHaveBeenCalledTimes(1);
    });

    it('reports a refused credential across the network and opens no row to end', async () => {
      const end = vi.fn<(sessionId: string) => void>();
      const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));
      const env = publicEnv({
        end,
        write,
        authenticatePublic: async () => ({ ok: false, error: 'invalid_credentials' }),
      });

      const { lines, exitCode } = await drain(await scp.execute(env, carryAcross(), forwarded));

      expect(lines).toContain('Permission denied (password).');
      expect(exitCode).toBe(1);
      expect(write).not.toHaveBeenCalled();
      expect(end).not.toHaveBeenCalled();
    });

    it('validates the local half first, so a typo never reaches a stranger log', async () => {
      const prompt = vi.fn<NonNullable<EnvOver['prompt']>>(async () => 'hunter2');
      const authenticatePublic = vi.fn<
        (params: PublicAuthParams) => Promise<PublicAuthResult>
      >(async () => ({ ok: true, userType: 'root', machineId: THEIR_BOX, essid: THEIR_ESSID }));
      const env = publicEnv({ prompt, authenticatePublic });

      const { lines, exitCode } = await drain(
        await scp.execute(
          env,
          ['/root/nope.txt', `root@${THEIR_PUBLIC_IP}:${REMOTE_DEST}`],
          forwarded,
        ),
      );

      expect(lines).toEqual(['scp: /root/nope.txt: No such file or directory']);
      expect(exitCode).toBe(1);
      expect(prompt).not.toHaveBeenCalled();
      expect(authenticatePublic).not.toHaveBeenCalled();
    });
  });
});

const HOP_ESSID = 'RIDGEMONT-OFFICE';
const HOP_THEIR_BOX = 'workstation-a1b2c3d4';

/** A machine on `essid`'s LAN serving sshd on :22 (or not), other than any in `exclude`. */
const sshMachineOn = (essid: string, serves: boolean, exclude: readonly string[] = []): LanHost => {
  const host = generateHomeLan(essid).hosts.find(
    (candidate) =>
      candidate.kind === 'machine' &&
      !exclude.includes(candidate.ip) &&
      (sshdPort(buildRemoteHostFs(essid, candidate)) === 22) === serves,
  );
  if (host === undefined) throw new Error(`${essid} has no such machine`);
  return host;
};

/** The player holds a shell on `hop`, a box on HOP_ESSID's LAN, with the home card off. */
const scpHopEnv = (hop: LanHost, over: EnvOver & { readonly scanOver?: object } = {}) =>
  mockCommandEnv({
    identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
    network: mockNetworkView({ isOnline: () => false, interfaces: () => [] }),
    session: mockSession({
      id: 'ssh-hop-1',
      machineId: asMachineId(hostMachineId(hop, HOP_ESSID)),
      username: 'alice',
      userType: 'root',
      essid: HOP_ESSID,
    }),
    fs: mockFsViewFromTree(originTree(), { userType: 'root', cwd: asAbsPath('/root') }),
    now: () => asEpochMs(NOW),
    prompt: over.prompt ?? (async () => 'hunter2'),
    patches: mockPatchApi({ write: over.localWrite ?? (async () => ({ ok: true })) }),
    signal: new AbortController().signal,
    scan: mockScanApi(over.scanOver ?? {}),
    scp: mockScpApi({
      authenticate: over.authenticate ?? (async () => ({ ok: true, userType: 'root' })),
      authenticateSameLan:
        over.authenticateSameLan ??
        (async () => ({ ok: true, userType: 'guest', machineId: 'alice-rig', essid: HOP_ESSID })),
      authenticatePublic:
        over.authenticatePublic ??
        (async () => ({ ok: true, userType: 'root', machineId: HOP_THEIR_BOX, essid: THEIR_ESSID })),
      write: over.write ?? (async () => ({ ok: true })),
      read: over.read ?? (async () => ({ ok: true, content: PASSWD })),
      end: over.end ?? (() => undefined),
    }),
  });

describe('scp from a hop', () => {
  it('carries a file to a host on the hop’s LAN with the home card off, naming the hop', async () => {
    const hop = sshMachineOn(HOP_ESSID, false);
    const target = sshMachineOn(HOP_ESSID, true, [hop.ip]);
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(async () => ({
      ok: true,
      userType: 'root',
    }));
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));

    const { exitCode } = await drain(
      await scp.execute(scpHopEnv(hop, { authenticate, write }), upload(target), new Map()),
    );

    expect(exitCode).toBe(0);
    expect(authenticate.mock.calls[0]![0]).toMatchObject({
      essid: HOP_ESSID,
      targetIp: target.ip,
      callerMachineId: hostMachineId(hop, HOP_ESSID),
    });
    expect(write.mock.calls[0]![0]).toMatchObject({
      machineId: hostMachineId(target, HOP_ESSID),
      kind: 'scp',
      essid: HOP_ESSID,
    });
  });

  it('leaves the network by a public address from the hop, tracing to the hop’s address', async () => {
    const hop = sshMachineOn(HOP_ESSID, false);
    const authenticatePublic = vi.fn<(params: PublicAuthParams) => Promise<PublicAuthResult>>(
      async () => ({ ok: true, userType: 'root', machineId: HOP_THEIR_BOX, essid: THEIR_ESSID }),
    );

    const { exitCode } = await drain(
      await scp.execute(
        scpHopEnv(hop, {
          authenticatePublic,
          scanOver: {
            resolvePublic: async () => ({ found: true, ports: [{ port: 22, service: 'ssh' }] }),
          },
        }),
        [SOURCE, `root@87.0.113.7:${REMOTE_DEST}`],
        new Map(),
      ),
    );

    expect(exitCode).toBe(0);
    expect(authenticatePublic.mock.calls[0]![0]).toMatchObject({
      target: '87.0.113.7',
      sourceIp: hop.ip,
      callerMachineId: hostMachineId(hop, HOP_ESSID),
    });
  });

  it('carries a file to the hop itself by localhost, loopback and the port sent on for the server', async () => {
    // The hop's live /var/run is the server's to read: it places loopback and checks
    // the port, and the transfer lands on the box the shell stands on.
    const hop = sshMachineOn(HOP_ESSID, false);
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(async () => ({
      ok: true,
      userType: 'guest',
    }));
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));
    const prompt = vi.fn(async () => 'hunter2');

    const { lines, exitCode } = await drain(
      await scp.execute(
        scpHopEnv(hop, { authenticate, write, prompt }),
        [SOURCE, `guest@localhost:${REMOTE_DEST}`],
        new Map([['-p', '2222']]),
      ),
    );

    expect(exitCode).toBe(0);
    expect(lines[0]).toBe('Connecting to localhost...');
    expect(prompt).toHaveBeenCalledWith({ message: "guest@localhost's password: ", masked: true });
    expect(authenticate.mock.calls[0]![0]).toEqual({
      sessionId: `scp-guest-${NOW}`,
      essid: HOP_ESSID,
      targetIp: '127.0.0.1',
      port: 2222,
      username: 'guest',
      credential: { password: 'hunter2' },
      parentSessionId: 'ssh-hop-1',
      callerMachineId: hostMachineId(hop, HOP_ESSID),
    });
    expect(write.mock.calls[0]![0]).toMatchObject({
      machineId: hostMachineId(hop, HOP_ESSID),
      userType: 'guest',
      kind: 'scp',
      essid: HOP_ESSID,
    });
  });

  it('is refused at localhost on the port the hop’s sshd is not on', async () => {
    const hop = sshMachineOn(HOP_ESSID, false);
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));

    const { lines, exitCode } = await drain(
      await scp.execute(
        scpHopEnv(hop, {
          authenticate: async () => ({ ok: false, error: 'host_unreachable' }),
          write,
        }),
        [SOURCE, `guest@127.0.0.1:${REMOTE_DEST}`],
        new Map(),
      ),
    );

    expect(exitCode).toBe(1);
    expect(lines).toEqual([
      'Connecting to 127.0.0.1...',
      'scp: connect to host 127.0.0.1 port 22: Connection refused',
    ]);
    expect(write).not.toHaveBeenCalled();
  });

  it('carries a file to the player’s workstation it stands on by localhost, through the same-LAN door', async () => {
    // A workstation is no box the network generates: only its owner's lease places it.
    const hop = sshMachineOn(HOP_ESSID, false);
    const authenticateSameLan = vi.fn<(params: SameLanAuthParams) => Promise<PublicAuthResult>>(
      async () => ({ ok: true, userType: 'guest', machineId: 'alice-rig-cafef00d', essid: HOP_ESSID }),
    );
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));
    const env = scpHopEnv(hop, { authenticateSameLan, write });

    const { exitCode } = await drain(
      await scp.execute(
        { ...env, session: { ...env.session, machineId: asMachineId('alice-rig-cafef00d') } },
        [SOURCE, `guest@localhost:${REMOTE_DEST}`],
        new Map(),
      ),
    );

    expect(exitCode).toBe(0);
    expect(authenticateSameLan.mock.calls[0]![0]).toMatchObject({
      essid: HOP_ESSID,
      targetIp: '127.0.0.1',
      port: 22,
      sourceIp: null,
      callerMachineId: 'alice-rig-cafef00d',
    });
    expect(write.mock.calls[0]![0]).toMatchObject({ machineId: 'alice-rig-cafef00d', kind: 'scp' });
  });

  it('reaches another player’s box on the hop’s LAN, landing on the owner’s id', async () => {
    const hop = sshMachineOn(HOP_ESSID, false);
    const occupantIp = `${generateHomeLan(HOP_ESSID).subnet}.241`;
    const occupant: OccupantProjection = {
      workstation_machine_id: 'alice-rig-cafef00d',
      localIp: occupantIp as OccupantProjection['localIp'],
      machineName: 'alice-rig',
    };
    const authenticateSameLan = vi.fn<(params: SameLanAuthParams) => Promise<PublicAuthResult>>(
      async () => ({ ok: true, userType: 'guest', machineId: 'alice-rig-cafef00d', essid: HOP_ESSID }),
    );
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));

    const { exitCode } = await drain(
      await scp.execute(
        scpHopEnv(hop, {
          authenticateSameLan,
          write,
          scanOver: { resolveOccupants: async () => [occupant] },
        }),
        [SOURCE, `guest@${occupantIp}:${REMOTE_DEST}`],
        new Map(),
      ),
    );

    expect(exitCode).toBe(0);
    expect(authenticateSameLan.mock.calls[0]![0]).toMatchObject({
      essid: HOP_ESSID,
      targetIp: occupantIp,
      sourceIp: hop.ip,
      callerMachineId: hostMachineId(hop, HOP_ESSID),
    });
    expect(write.mock.calls[0]![0]).toMatchObject({
      machineId: 'alice-rig-cafef00d',
      kind: 'scp',
    });
  });

  it('carries a file to an ssh host on the layer the hop fronts, landing on the deep host', async () => {
    let found: { gatewayId: string; deepIp: string; deepId: string } | undefined;
    for (const link of chainLinks(HOP_ESSID)) {
      const onLayer = resolveDeepScanHosts(HOP_ESSID, link, buildDirectory({})).hosts.find((entry) =>
        entry.ports.some((open) => open.service === 'ssh' && open.port === 22),
      );
      if (onLayer !== undefined) {
        found = { gatewayId: link.machineId, deepIp: onLayer.host.ip, deepId: onLayer.machineId };
        break;
      }
    }
    if (found === undefined) throw new Error(`${HOP_ESSID} has no deep ssh host`);

    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(async () => ({
      ok: true,
      userType: 'root',
    }));
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));
    const base = scpHopEnv(sshMachineOn(HOP_ESSID, false), { authenticate, write });
    const env = mockCommandEnv({
      ...base,
      session: mockSession({
        id: 'ssh-hop-1',
        machineId: asMachineId(found.gatewayId),
        username: 'alice',
        userType: 'root',
        essid: HOP_ESSID,
      }),
    });

    const { exitCode } = await drain(
      await scp.execute(env, [SOURCE, `root@${found.deepIp}:${REMOTE_DEST}`], new Map()),
    );

    expect(exitCode).toBe(0);
    expect(authenticate.mock.calls[0]![0]).toMatchObject({
      essid: HOP_ESSID,
      targetIp: found.deepIp,
      callerMachineId: found.gatewayId,
    });
    expect(write.mock.calls[0]![0]).toMatchObject({ machineId: found.deepId, kind: 'scp' });
  });
});

describe('man scp', () => {
  it('tells the player a transfer in a remote shell travels from that box', () => {
    const description = scp.manual?.description ?? '';
    expect(description).toContain('travels from that box');
    expect(description).toContain('network you are on');
  });

  it('tells the player localhost is the box the shell is on', () => {
    expect(scp.manual?.description).toContain('"localhost" is the box your shell is on');
  });
});

describe('scp from a hop — the deep-layer arm’s refusals and the occupant match', () => {
  /** The first chain link on HOP_ESSID whose fronted layer carries an ssh host on :22. */
  const deepSshTarget = () => {
    for (const link of chainLinks(HOP_ESSID)) {
      const onLayer = resolveDeepScanHosts(HOP_ESSID, link, buildDirectory({})).hosts.find((entry) =>
        entry.ports.some((open) => open.service === 'ssh' && open.port === 22),
      );
      if (onLayer !== undefined) return { gatewayId: link.machineId, deepIp: onLayer.host.ip };
    }
    throw new Error(`${HOP_ESSID} has no deep ssh host`);
  };

  const onGateway = (gatewayId: string, over: EnvOver = {}) => {
    const base = scpHopEnv(sshMachineOn(HOP_ESSID, false), over);
    return mockCommandEnv({
      ...base,
      session: mockSession({
        id: 'ssh-hop-1',
        machineId: asMachineId(gatewayId),
        username: 'alice',
        userType: 'root',
        essid: HOP_ESSID,
      }),
    });
  };

  it('refuses a deep host on a port it does not serve ssh on', async () => {
    const { gatewayId, deepIp } = deepSshTarget();
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(async () => ({
      ok: true,
      userType: 'root',
    }));

    const { lines, exitCode } = await drain(
      await scp.execute(
        onGateway(gatewayId, { authenticate }),
        [SOURCE, `root@${deepIp}:${REMOTE_DEST}`],
        new Map([['-p', '9999']]),
      ),
    );

    expect(exitCode).toBe(1);
    expect(lines.join('\n')).toContain('Connection refused');
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('reports no route to an address no host holds on the layer the hop fronts', async () => {
    const { gatewayId, deepIp } = deepSshTarget();
    const missIp = deepIp.replace(/\.\d+$/, '.253');
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(async () => ({
      ok: true,
      userType: 'root',
    }));

    const { lines, exitCode } = await drain(
      await scp.execute(
        onGateway(gatewayId, { authenticate }),
        [SOURCE, `root@${missIp}:${REMOTE_DEST}`],
        new Map(),
      ),
    );

    expect(exitCode).toBe(1);
    expect(lines.join('\n')).toContain('No route to host');
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('reaches a generated LAN host by its own door when an unrelated occupant is present', async () => {
    const hop = sshMachineOn(HOP_ESSID, false);
    const target = sshMachineOn(HOP_ESSID, true, [hop.ip]);
    const occupantIp = `${generateHomeLan(HOP_ESSID).subnet}.241`;
    const occupant: OccupantProjection = {
      workstation_machine_id: 'alice-rig-cafef00d',
      localIp: occupantIp as OccupantProjection['localIp'],
      machineName: 'alice-rig',
    };
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(async () => ({
      ok: true,
      userType: 'root',
    }));
    const authenticateSameLan = vi.fn<(params: SameLanAuthParams) => Promise<PublicAuthResult>>(
      async () => ({ ok: true, userType: 'guest', machineId: 'alice-rig-cafef00d', essid: HOP_ESSID }),
    );
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));

    const { exitCode } = await drain(
      await scp.execute(
        scpHopEnv(hop, {
          authenticate,
          authenticateSameLan,
          write,
          scanOver: { resolveOccupants: async () => [occupant] },
        }),
        upload(target),
        new Map(),
      ),
    );

    expect(exitCode).toBe(0);
    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(authenticateSameLan).not.toHaveBeenCalled();
    expect(write.mock.calls[0]![0]).toMatchObject({ machineId: hostMachineId(target, HOP_ESSID) });
  });

  it('carries the port the player named on -p to the occupant door', async () => {
    const hop = sshMachineOn(HOP_ESSID, false);
    const occupantIp = `${generateHomeLan(HOP_ESSID).subnet}.241`;
    const occupant: OccupantProjection = {
      workstation_machine_id: 'alice-rig-cafef00d',
      localIp: occupantIp as OccupantProjection['localIp'],
      machineName: 'alice-rig',
    };
    const authenticateSameLan = vi.fn<(params: SameLanAuthParams) => Promise<PublicAuthResult>>(
      async () => ({ ok: true, userType: 'guest', machineId: 'alice-rig-cafef00d', essid: HOP_ESSID }),
    );

    await drain(
      await scp.execute(
        scpHopEnv(hop, {
          authenticateSameLan,
          scanOver: { resolveOccupants: async () => [occupant] },
        }),
        [SOURCE, `guest@${occupantIp}:${REMOTE_DEST}`],
        new Map([['-p', '2222']]),
      ),
    );

    expect(authenticateSameLan.mock.calls[0]![0]).toMatchObject({ port: 2222 });
  });
});

/**
 * `scp` to the box the shell stands on, at home. The login is answered from the box's
 * own tree, as an own-box `ssh` is — its own sshd has to be listening, the password is
 * checked against its own `/etc/passwd` — and the transfer then runs as the account
 * that login bought, which is not the account the shell was already standing as.
 */
describe('scp to the box the shell stands on, at home', () => {
  type OwnScpOver = {
    readonly write?: NonNullable<EnvOver['write']>;
    readonly read?: NonNullable<EnvOver['read']>;
    readonly localWrite?: PatchApi['write'];
    readonly prompt?: (opts: { message: string; masked: boolean }) => Promise<string>;
  };

  const ownScpEnv = (options: OwnBoxOptions = {}, over: OwnScpOver = {}) =>
    ownBoxEnv(options, {
      ...(over.prompt === undefined ? {} : { prompt: over.prompt }),
      patches: mockPatchApi({ write: over.localWrite ?? (async () => ({ ok: true })) }),
      signal: new AbortController().signal,
      scp: mockScpApi({
        write: over.write ?? (async () => ({ ok: true })),
        read: over.read ?? (async () => ({ ok: true, content: PASSWD })),
      }),
    });

  const NOTES = '/home/alice/notes.txt';

  it('carries a file onto the own box as the account the login bought', async () => {
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));

    const { lines, exitCode } = await drain(
      await scp.execute(ownScpEnv({}, { write }), [NOTES, 'guest@localhost:notes.txt'], new Map()),
    );

    expect(lines).toEqual(['Connecting to localhost...', 'notes.txt   100%  18 bytes']);
    expect(exitCode).toBe(0);
    expect(write).toHaveBeenCalledWith(
      {
        id: `scp-guest-${OWN_BOX.now}`,
        playerKey: asPlayerKeyHex(OWN_BOX.pubkey),
        machineId: OWN_BOX.machineId,
        username: 'guest',
        userType: 'guest',
        kind: 'scp',
        createdAt: OWN_BOX.now,
        // Still at home: the transfer never moved the shell off its own box.
        essid: null,
      },
      '/home/guest/notes.txt',
      'remember the milk\n',
      // alice's mode, exactly: the guest that carried it is not in it, and so cannot
      // read its own copy.
      { permissions: { read: ['root', 'user'], write: ['root', 'user'], execute: ['root'] } },
    );
  });

  it('takes a file off the own box at the login’s tier, landing it where the shell stands', async () => {
    const read = vi.fn<NonNullable<EnvOver['read']>>(async () => ({ ok: true, content: PASSWD }));
    const localWrite = vi.fn<PatchApi['write']>(async () => ({ ok: true }));

    const { exitCode } = await drain(
      await scp.execute(
        ownScpEnv({}, { read, localWrite }),
        ['guest@localhost:/etc/passwd', '/home/alice/'],
        new Map(),
      ),
    );

    expect(exitCode).toBe(0);
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({ machineId: OWN_BOX.machineId, userType: 'guest', kind: 'scp' }),
      '/etc/passwd',
    );
    expect(localWrite).toHaveBeenCalledWith('/home/alice/passwd', PASSWD);
  });

  it('asks for the password the way sshd does, masked', async () => {
    const prompt = vi.fn(async () => OWN_BOX.guestPassword);
    await drain(
      await scp.execute(ownScpEnv({}, { prompt }), [NOTES, 'guest@localhost:/tmp/x'], new Map()),
    );
    expect(prompt).toHaveBeenCalledWith({ message: "guest@localhost's password: ", masked: true });
  });

  it('records the login in its own auth.log as sshd would, from loopback', async () => {
    const onLog = vi.fn<(event: AuthLogEvent) => void>();
    await drain(
      await scp.execute(ownScpEnv({ onLog }), [NOTES, 'guest@localhost:notes.txt'], new Map()),
    );
    expect(onLog).toHaveBeenCalledWith({
      kind: 'doorLogin',
      door: 'scp',
      machineId: OWN_BOX.machineId,
      user: 'guest',
      fromIp: '127.0.0.1',
      outcome: 'success',
      hostname: OWN_BOX.hostname,
    });
  });

  it('answers to its own leased address, recording the visit from it', async () => {
    const onLog = vi.fn<(event: AuthLogEvent) => void>();
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));
    const { exitCode } = await drain(
      await scp.execute(
        ownScpEnv({ onLog }, { write }),
        [NOTES, `guest@${OWN_BOX.leasedIp}:notes.txt`],
        new Map(),
      ),
    );
    expect(exitCode).toBe(0);
    expect(write.mock.calls[0]![0]).toMatchObject({ machineId: OWN_BOX.machineId });
    expect(onLog).toHaveBeenCalledWith(expect.objectContaining({ fromIp: OWN_BOX.leasedIp }));
  });

  it('refuses a wrong password, records the failure and moves nothing', async () => {
    const onLog = vi.fn<(event: AuthLogEvent) => void>();
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));

    const { lines, exitCode } = await drain(
      await scp.execute(
        ownScpEnv({ onLog }, { write, prompt: async () => 'wrong' }),
        [NOTES, 'guest@localhost:notes.txt'],
        new Map(),
      ),
    );

    expect(exitCode).toBe(1);
    expect(lines).toEqual(['Connecting to localhost...', 'Permission denied (password).']);
    expect(write).not.toHaveBeenCalled();
    expect(onLog).toHaveBeenCalledWith(
      expect.objectContaining({ user: 'guest', outcome: 'failure' }),
    );
  });

  it('refuses an account with no password, whatever is typed', async () => {
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));
    const { lines } = await drain(
      await scp.execute(
        ownScpEnv({}, { write, prompt: async () => '' }),
        [NOTES, 'alice@localhost:/tmp/x'],
        new Map(),
      ),
    );
    expect(lines).toContain('Permission denied (password).');
    expect(write).not.toHaveBeenCalled();
  });

  it('is refused before any password when the own sshd is not running', async () => {
    const prompt = vi.fn(async () => OWN_BOX.guestPassword);
    const { lines, exitCode } = await drain(
      await scp.execute(
        ownScpEnv({ sshdPort: null }, { prompt }),
        [NOTES, 'guest@localhost:notes.txt'],
        new Map(),
      ),
    );
    expect(exitCode).toBe(1);
    expect(lines).toEqual(['scp: connect to host localhost port 22: Connection refused']);
    expect(prompt).not.toHaveBeenCalled();
  });

  it('reaches the own sshd only on the port it listens on', async () => {
    const refused = await drain(
      await scp.execute(
        ownScpEnv(),
        [NOTES, 'guest@localhost:notes.txt'],
        new Map([['-p', '2222']]),
      ),
    );
    expect(refused.lines).toEqual(['scp: connect to host localhost port 2222: Connection refused']);

    const reached = await drain(
      await scp.execute(
        ownScpEnv({ sshdPort: 2222 }),
        [NOTES, 'guest@localhost:notes.txt'],
        new Map([['-p', '2222']]),
      ),
    );
    expect(reached.exitCode).toBe(0);
  });

  it('reaches localhost with the WiFi down — loopback needs no network', async () => {
    const { exitCode } = await drain(
      await scp.execute(
        ownScpEnv({ online: false }),
        [NOTES, 'guest@localhost:notes.txt'],
        new Map(),
      ),
    );
    expect(exitCode).toBe(0);
  });

  it('cannot reach its leased address with the WiFi down — offline it holds none', async () => {
    const { lines } = await drain(
      await scp.execute(
        ownScpEnv({ online: false }),
        [NOTES, `guest@${OWN_BOX.leasedIp}:notes.txt`],
        new Map(),
      ),
    );
    expect(lines).toEqual(['scp: Network is unreachable']);
  });

  it('exits 130 and records nothing when the password prompt is cancelled', async () => {
    const onLog = vi.fn<(event: AuthLogEvent) => void>();
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));
    const { lines, exitCode } = await drain(
      await scp.execute(
        ownScpEnv({ onLog }, { write, prompt: async () => Promise.reject(new Error('aborted')) }),
        [NOTES, 'guest@localhost:notes.txt'],
        new Map(),
      ),
    );
    expect(exitCode).toBe(130);
    expect(lines).toEqual([]);
    expect(onLog).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('is not the own box from a hop: localhost there names the hop, not the tree at home', async () => {
    const onLog = vi.fn<(event: AuthLogEvent) => void>();
    const env = ownScpEnv({ onLog });
    await scp
      .execute(
        { ...env, session: { ...env.session, machineId: asMachineId('hop-box'), essid: ESSID } },
        [NOTES, 'guest@localhost:notes.txt'],
        new Map(),
      )
      .then(drain)
      .catch(() => undefined);
    expect(onLog).not.toHaveBeenCalled();
  });
});

/**
 * `scp` offers the same key `ssh` does: `~/.ssh/id_ed25519` on the box the shell stands
 * on, or the file `-i` names. An accepted key moves the file with no prompt; a refused one
 * falls back to the password.
 */
describe('scp with a key', () => {
  const KEY = testKeyPair();

  /** The origin box with root's key at the default path, plus any other entries. */
  const keyedTree = (extra: Parameters<typeof buildDirectory>[0] = {}): Directory =>
    buildDirectory({
      root: buildDirectory(
        {
          'passwords.txt': buildFile(WORDS, { owner: 'root' }),
          notes: buildDirectory({}, { owner: 'root' }),
          '.ssh': buildDirectory({ id_ed25519: buildFile(KEY.privateKey) }),
        },
        { owner: 'root' },
      ),
      ...extra,
    });

  it.each([
    ['an upload', upload],
    ['a download', (host: LanHost) => download(host)],
  ])('moves %s on the key without asking for a password', async (_label, operands) => {
    const { sshHost } = pickHosts();
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
      async () => ({ ok: true, userType: 'root' }),
    );
    const prompt = vi.fn(async () => 'hunter2');
    const env = scpEnv({ authenticate, prompt, tree: keyedTree() });

    const { exitCode } = await drain(await scp.execute(env, operands(sshHost), new Map()));

    expect(exitCode).toBe(0);
    expect(prompt).not.toHaveBeenCalled();
    expect(authenticate.mock.calls.map(([params]) => params.credential)).toEqual([
      { privateKey: KEY.privateKey },
    ]);
  });

  it('asks for the password when the key is refused, and moves the file on it', async () => {
    const { sshHost } = pickHosts();
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
      async (params) =>
        'privateKey' in params.credential
          ? { ok: false, error: 'invalid_credentials' }
          : { ok: true, userType: 'root' },
    );
    const write = vi.fn<NonNullable<EnvOver['write']>>(async () => ({ ok: true }));
    const prompt = vi.fn(async () => 'hunter2');
    const env = scpEnv({ authenticate, write, prompt, tree: keyedTree() });

    const { exitCode } = await drain(await scp.execute(env, upload(sshHost), new Map()));

    expect(exitCode).toBe(0);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(authenticate.mock.calls.map(([params]) => params.credential)).toEqual([
      { privateKey: KEY.privateKey },
      { password: 'hunter2' },
    ]);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('asks for no password when the door is gone rather than the key refused', async () => {
    const { sshHost } = pickHosts();
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
      async () => ({ ok: false, error: 'host_unreachable' }),
    );
    const prompt = vi.fn(async () => 'hunter2');
    const env = scpEnv({ authenticate, prompt, tree: keyedTree() });

    const { lines, exitCode } = await drain(await scp.execute(env, upload(sshHost), new Map()));

    expect(exitCode).toBe(1);
    expect(lines).toEqual([`scp: connect to host ${sshHost.ip} port 22: Connection refused`]);
    expect(prompt).not.toHaveBeenCalled();
  });

  it('offers the file -i names instead of the default', async () => {
    const { sshHost } = pickHosts();
    const stolen = testKeyPair(7);
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
      async () => ({ ok: true, userType: 'root' }),
    );
    const env = scpEnv({
      authenticate,
      tree: keyedTree({ tmp: buildDirectory({ loot: buildFile(stolen.privateKey) }) }),
    });
    // Through the shell's own flag parser, so `-i` is proven to be a flag scp takes.
    const bound = bindFlags(['-i', '/tmp/loot', ...upload(sshHost)], scp.flags ?? {});
    if (!bound.ok) throw new Error(bound.error);

    await drain(await scp.execute(env, bound.positional, bound.flags));

    expect(authenticate.mock.calls[0]![0].credential).toEqual({ privateKey: stolen.privateKey });
  });

  it('warns about a missing -i file and goes on to the password', async () => {
    const { sshHost } = pickHosts();
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
      async () => ({ ok: true, userType: 'root' }),
    );
    const warnings: string[] = [];
    const env = {
      ...scpEnv({ authenticate, tree: keyedTree() }),
      output: { text: () => {}, error: (line: string) => warnings.push(line), dim: () => {} },
    };

    await drain(await scp.execute(env, upload(sshHost), new Map([['-i', 'nowhere']])));

    expect(warnings).toEqual([
      'Warning: Identity file nowhere not accessible: No such file or directory.',
    ]);
    expect(authenticate.mock.calls.map(([params]) => params.credential)).toEqual([
      { password: 'hunter2' },
    ]);
  });
});
