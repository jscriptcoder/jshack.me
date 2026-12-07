import { describe, expect, it, vi } from 'vitest';
import { sshCopyId } from './sshCopyId.js';
import {
  mockCommandEnv,
  mockFsViewFromTree,
  mockIdentity,
  mockNetworkViewFromConnectivity,
  mockScanApi,
  mockScpApi,
  mockSession,
} from '../../test/factories/commandEnv.js';
import { buildDirectory, buildFile } from '../../test/factories/filesystem.js';
import { testKeyPair } from '../../test/factories/sshKeys.js';
import { generateHomeLan, type LanHost } from '../generation/generateHomeLan.js';
import { buildRemoteHostFs } from '../generation/remoteHostFs.js';
import { parsePidfilePort } from '../services/pidfile.js';
import { assignHomeNetwork } from '../network/homeNetwork.js';
import { buildColdStartConnectivity, type ConnectivityState } from '../network/interfaces.js';
import { listsKey } from '../sessions/sshKey.js';
import { bindFlags } from '../shell/bindFlags.js';
import { asAbsPath, asEpochMs, asMachineId, asPlayerKeyHex } from '../types.js';
import type { AbsPath } from '../types.js';
import type { Directory } from '../filesystem/types.js';
import type {
  CommandResult,
  PatchResult,
  PublicAuthParams,
  PublicAuthResult,
  RemoteAuthParams,
  RemoteAuthResult,
  ScpReadResult,
  Session,
} from './types.js';

/**
 * `ssh-copy-id user@host` — one password, and the box lets the player's key in from then on.
 *
 * It logs in as `scp` does, for one job: the public half of the player's key is appended to
 * the account's `~/.ssh/authorized_keys` on the target, the directory made when missing. The
 * login is always a password login, so the target's log shows an ordinary one.
 */

const PUBKEY = 'a'.repeat(64);
const ESSID = 'BEAN-THERE-WIFI';
const NOW = 1700000000000;
const KEY = testKeyPair();
const OTHER_KEY = testKeyPair(9, 'bob@laptop');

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

/** A host on the player's LAN serving sshd on :22, and one serving no ssh at all. */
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

/** The box the player stands on: root's key pair at the default path, plus any other entries. */
const originTree = (sshEntries: Parameters<typeof buildDirectory>[0] = defaultKeyFiles()) =>
  buildDirectory({
    root: buildDirectory({ '.ssh': buildDirectory(sshEntries) }, { owner: 'root' }),
    tmp: buildDirectory({
      'loot.pub': buildFile(OTHER_KEY.publicKey),
      loot: buildFile(OTHER_KEY.privateKey),
      'notes.txt': buildFile('nothing to see\n'),
    }),
  });

const defaultKeyFiles = () => ({
  id_ed25519: buildFile(KEY.privateKey),
  'id_ed25519.pub': buildFile(`${KEY.publicKey}\n`),
});

/** The target account's side as the transfer sees it: the files that stand, the directories
 *  that stand, and the paths the account is refused a write at. */
const remoteBox = (
  options: {
    readonly files?: Readonly<Record<string, string>>;
    readonly dirs?: readonly string[];
    readonly refused?: readonly string[];
  } = {},
) => {
  const files = new Map(Object.entries(options.files ?? {}));
  const dirs = new Set(options.dirs ?? ['/root', '/home/guest']);
  const refused = new Set(options.refused ?? []);
  const read = vi.fn(async (_session: Session, path: AbsPath): Promise<ScpReadResult> => {
    const content = files.get(path);
    if (content !== undefined) return { ok: true, content };
    return dirs.has(path)
      ? { ok: false, error: 'is_directory' }
      : { ok: false, error: 'not_found' };
  });
  const write = vi.fn(
    async (_session: Session, path: AbsPath, content: string): Promise<PatchResult> => {
      if (refused.has(path)) return { ok: false, error: 'permission_denied' };
      files.set(path, content);
      return { ok: true };
    },
  );
  const mkdir = vi.fn(async (_session: Session, path: AbsPath): Promise<PatchResult> => {
    if (refused.has(path)) return { ok: false, error: 'permission_denied' };
    dirs.add(path);
    return { ok: true };
  });
  return { files, dirs, read, write, mkdir };
};

type EnvOver = {
  readonly tree?: Directory;
  readonly box?: ReturnType<typeof remoteBox>;
  readonly authenticate?: (params: RemoteAuthParams) => Promise<RemoteAuthResult>;
  readonly authenticatePublic?: (params: PublicAuthParams) => Promise<PublicAuthResult>;
  readonly resolvePublic?: ReturnType<typeof mockScanApi>['resolvePublic'];
  readonly prompt?: (opts: { message: string; masked: boolean }) => Promise<string>;
  readonly end?: (sessionId: string) => void;
};

const copyEnv = (over: EnvOver = {}) => {
  const box = over.box ?? remoteBox();
  const shown: string[] = [];
  const env = mockCommandEnv({
    identity: mockIdentity({ publicKeyHex: asPlayerKeyHex(PUBKEY) }),
    network: mockNetworkViewFromConnectivity(onlineConnectivity(ESSID)),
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
    output: { text: (line) => shown.push(line), error: (line) => shown.push(line), dim: () => {} },
    now: () => asEpochMs(NOW),
    prompt: over.prompt ?? (async () => 'hunter2'),
    signal: new AbortController().signal,
    scan: mockScanApi(
      over.resolvePublic === undefined ? {} : { resolvePublic: over.resolvePublic },
    ),
    scp: mockScpApi({
      authenticate: over.authenticate ?? (async () => ({ ok: true, userType: 'root' })),
      ...(over.authenticatePublic === undefined
        ? {}
        : { authenticatePublic: over.authenticatePublic }),
      read: box.read,
      write: box.write,
      mkdir: box.mkdir,
      end: over.end ?? (() => undefined),
    }),
  });
  return { env, box, shown };
};

/** Everything the player sees, in order: what printed before the prompt, then the lines. */
const run = async (
  setup: ReturnType<typeof copyEnv>,
  argv: readonly string[],
): Promise<{ readonly lines: readonly string[]; readonly exitCode: number }> => {
  const bound = bindFlags([...argv], sshCopyId.flags ?? {});
  if (!bound.ok) throw new Error(bound.error);
  const result: CommandResult = await sshCopyId.execute(setup.env, bound.positional, bound.flags);
  const lines = [...setup.shown];
  if (result.kind === 'sync') {
    lines.push(...result.lines.map((line) => line.content));
    return { lines, exitCode: result.exitCode };
  }
  if (result.kind !== 'async') throw new Error('expected lines, not a mode change');
  for await (const line of result.lines) lines.push(line.content);
  return { lines, exitCode: await result.exitCode() };
};

const SOURCE_INFO = (path: string) =>
  `/usr/bin/ssh-copy-id: INFO: Source of key(s) to be installed: "${path}"`;

const ADDED = (target: string) => [
  '',
  'Number of key(s) added: 1',
  '',
  `Now try logging into the machine, with: "ssh '${target}'"`,
];

describe('ssh-copy-id', () => {
  it("installs the player's key in root's authorized_keys, making ~/.ssh first", async () => {
    const { sshHost } = pickHosts();
    const prompt = vi.fn(async () => 'hunter2');
    const setup = copyEnv({ prompt });

    const { lines, exitCode } = await run(setup, [`root@${sshHost.ip}`]);

    expect(exitCode).toBe(0);
    expect(lines).toEqual([
      SOURCE_INFO('/root/.ssh/id_ed25519.pub'),
      ...ADDED(`root@${sshHost.ip}`),
    ]);
    expect(prompt).toHaveBeenCalledExactlyOnceWith({
      message: `root@${sshHost.ip}'s password: `,
      masked: true,
    });
    expect(setup.box.mkdir.mock.calls.map(([, path]) => path)).toEqual(['/root/.ssh']);
    expect(setup.box.files.get('/root/.ssh/authorized_keys')).toBe(`${KEY.publicKey}\n`);
  });

  it('logs in with the password even when a key is there to offer', async () => {
    const { sshHost } = pickHosts();
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>(
      async () => ({ ok: true, userType: 'root' }),
    );
    const setup = copyEnv({ authenticate });

    await run(setup, [`root@${sshHost.ip}`]);

    expect(authenticate.mock.calls.map(([params]) => params.credential)).toEqual([
      { password: 'hunter2' },
    ]);
  });

  it('closes the login it opened', async () => {
    const { sshHost } = pickHosts();
    const end = vi.fn();
    const setup = copyEnv({ end });

    await run(setup, [`root@${sshHost.ip}`]);

    expect(end).toHaveBeenCalledExactlyOnceWith(`scp-root-${NOW}`);
  });

  it('adds a line to the keys already there, leaving them as they were', async () => {
    const { sshHost } = pickHosts();
    const box = remoteBox({
      dirs: ['/root', '/root/.ssh'],
      files: { '/root/.ssh/authorized_keys': `${OTHER_KEY.publicKey}\n` },
    });
    const setup = copyEnv({ box });

    const { exitCode } = await run(setup, [`root@${sshHost.ip}`]);

    expect(exitCode).toBe(0);
    expect(box.mkdir).not.toHaveBeenCalled();
    expect(box.files.get('/root/.ssh/authorized_keys')).toBe(
      `${OTHER_KEY.publicKey}\n${KEY.publicKey}\n`,
    );
  });

  it('starts its line on a line of its own when the file does not end in one', async () => {
    const { sshHost } = pickHosts();
    const box = remoteBox({
      dirs: ['/root', '/root/.ssh'],
      files: { '/root/.ssh/authorized_keys': OTHER_KEY.publicKey },
    });
    const setup = copyEnv({ box });

    await run(setup, [`root@${sshHost.ip}`]);

    expect(box.files.get('/root/.ssh/authorized_keys')).toBe(
      `${OTHER_KEY.publicKey}\n${KEY.publicKey}\n`,
    );
  });

  it('writes into an empty authorized_keys without a blank line ahead of the key', async () => {
    const { sshHost } = pickHosts();
    const box = remoteBox({
      dirs: ['/root', '/root/.ssh'],
      files: { '/root/.ssh/authorized_keys': '' },
    });
    const setup = copyEnv({ box });

    await run(setup, [`root@${sshHost.ip}`]);

    expect(box.files.get('/root/.ssh/authorized_keys')).toBe(`${KEY.publicKey}\n`);
  });

  it("installs into the home of the account the login bought, a guest's own", async () => {
    const { sshHost } = pickHosts();
    const setup = copyEnv({ authenticate: async () => ({ ok: true, userType: 'guest' }) });

    const { lines } = await run(setup, [`guest@${sshHost.ip}`]);

    expect(lines.at(-1)).toBe(
      `Now try logging into the machine, with: "ssh 'guest@${sshHost.ip}'"`,
    );
    expect(setup.box.mkdir.mock.calls.map(([, path]) => path)).toEqual(['/home/guest/.ssh']);
    expect(setup.box.files.get('/home/guest/.ssh/authorized_keys')).toBe(`${KEY.publicKey}\n`);
  });

  it('installs the line the gate will find', async () => {
    const { sshHost } = pickHosts();
    const setup = copyEnv();

    await run(setup, [`root@${sshHost.ip}`]);

    const installed = setup.box.files.get('/root/.ssh/authorized_keys') ?? '';
    const blob = KEY.publicKey.split(' ')[1] ?? '';
    expect(listsKey(installed, blob)).toBe(true);
  });

  it.each([
    ['as it was written', KEY.publicKey],
    [
      'under another comment, padded',
      `  ${KEY.publicKey.split(' ').slice(0, 2).join('   ')} old@box  `,
    ],
  ])('adds nothing when the key is already listed %s', async (_label, listed) => {
    const { sshHost } = pickHosts();
    const box = remoteBox({
      dirs: ['/root', '/root/.ssh'],
      files: { '/root/.ssh/authorized_keys': `${OTHER_KEY.publicKey}\n${listed}\n` },
    });
    const setup = copyEnv({ box });

    const { lines, exitCode } = await run(setup, [`root@${sshHost.ip}`]);

    expect(exitCode).toBe(0);
    expect(lines).toEqual([
      SOURCE_INFO('/root/.ssh/id_ed25519.pub'),
      '/usr/bin/ssh-copy-id: WARNING: All keys were skipped because they already exist on the remote system.',
    ]);
    expect(box.write).not.toHaveBeenCalled();
  });

  it.each([
    ['a private key, by its .pub', '/tmp/loot', '/tmp/loot.pub'],
    ['a public key, as named', '/tmp/loot.pub', '/tmp/loot.pub'],
  ])('installs the key -i names: %s', async (_label, named, installed) => {
    const { sshHost } = pickHosts();
    const setup = copyEnv();

    const { lines } = await run(setup, ['-i', named, `root@${sshHost.ip}`]);

    expect(lines[0]).toBe(SOURCE_INFO(installed));
    expect(setup.box.files.get('/root/.ssh/authorized_keys')).toBe(`${OTHER_KEY.publicKey}\n`);
  });

  it('reads a relative -i from where the shell stands', async () => {
    const { sshHost } = pickHosts();
    const setup = copyEnv();

    const { lines } = await run(setup, ['-i', '.ssh/id_ed25519', `root@${sshHost.ip}`]);

    expect(lines[0]).toBe(SOURCE_INFO('/root/.ssh/id_ed25519.pub'));
  });

  it.each([
    ['no key at all', {}, []],
    ['a .pub holding no key line', { 'id_ed25519.pub': buildFile('not a key\n') }, []],
    ['a missing -i file', defaultKeyFiles(), ['-i', '/tmp/nothing']],
    ['a -i file that is no key', defaultKeyFiles(), ['-i', '/tmp/notes.txt']],
  ])('finds no identities in %s, and logs in nowhere', async (_label, sshEntries, flags) => {
    const { sshHost } = pickHosts();
    const authenticate = vi.fn<(params: RemoteAuthParams) => Promise<RemoteAuthResult>>();
    const prompt = vi.fn(async () => 'hunter2');
    const setup = copyEnv({ tree: originTree(sshEntries), authenticate, prompt });

    const { lines, exitCode } = await run(setup, [...flags, `root@${sshHost.ip}`]);

    expect(exitCode).toBe(1);
    expect(lines.at(-1)).toBe('/usr/bin/ssh-copy-id: ERROR: No identities found');
    expect(prompt).not.toHaveBeenCalled();
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('installs the key line of a .pub that holds more than the line', async () => {
    const { sshHost } = pickHosts();
    const setup = copyEnv({
      tree: originTree({ 'id_ed25519.pub': buildFile(`# made today\n\n${KEY.publicKey}\n`) }),
    });

    await run(setup, [`root@${sshHost.ip}`]);

    expect(setup.box.files.get('/root/.ssh/authorized_keys')).toBe(`${KEY.publicKey}\n`);
  });

  it('installs a padded key line without its padding', async () => {
    const { sshHost } = pickHosts();
    const setup = copyEnv({
      tree: originTree({ 'id_ed25519.pub': buildFile(`  ${KEY.publicKey}  \n`) }),
    });

    await run(setup, [`root@${sshHost.ip}`]);

    expect(setup.box.files.get('/root/.ssh/authorized_keys')).toBe(`${KEY.publicKey}\n`);
  });

  it('knows a key spaced out in its .pub when the remote file already lists it', async () => {
    const { sshHost } = pickHosts();
    const [type, blob] = KEY.publicKey.split(' ');
    const box = remoteBox({
      dirs: ['/root', '/root/.ssh'],
      files: { '/root/.ssh/authorized_keys': `${KEY.publicKey}\n` },
    });
    const setup = copyEnv({
      box,
      tree: originTree({ 'id_ed25519.pub': buildFile(`${type}   ${blob}   spaced@out\n`) }),
    });

    const { lines } = await run(setup, [`root@${sshHost.ip}`]);

    expect(lines.at(-1)).toBe(
      '/usr/bin/ssh-copy-id: WARNING: All keys were skipped because they already exist on the remote system.',
    );
    expect(box.write).not.toHaveBeenCalled();
  });

  it('finds no identities in a .pub naming the key type and no key', async () => {
    const { sshHost } = pickHosts();
    const setup = copyEnv({ tree: originTree({ 'id_ed25519.pub': buildFile('ssh-ed25519\n') }) });

    const { lines, exitCode } = await run(setup, [`root@${sshHost.ip}`]);

    expect(exitCode).toBe(1);
    expect(lines).toEqual(['/usr/bin/ssh-copy-id: ERROR: No identities found']);
  });

  it('makes no ~/.ssh over one that already stands, when only the file is missing', async () => {
    const { sshHost } = pickHosts();
    const box = remoteBox({ dirs: ['/root', '/root/.ssh'] });
    const setup = copyEnv({ box });

    const { exitCode } = await run(setup, [`root@${sshHost.ip}`]);

    expect(exitCode).toBe(0);
    expect(box.mkdir).not.toHaveBeenCalled();
    expect(box.files.get('/root/.ssh/authorized_keys')).toBe(`${KEY.publicKey}\n`);
  });

  it('writes nothing for a refused password', async () => {
    const { sshHost } = pickHosts();
    const setup = copyEnv({
      authenticate: async () => ({ ok: false, error: 'invalid_credentials' }),
    });

    const { lines, exitCode } = await run(setup, [`root@${sshHost.ip}`]);

    expect(exitCode).toBe(1);
    expect(lines).toEqual([
      SOURCE_INFO('/root/.ssh/id_ed25519.pub'),
      'Permission denied (password).',
    ]);
    expect(setup.box.mkdir).not.toHaveBeenCalled();
    expect(setup.box.write).not.toHaveBeenCalled();
  });

  it('writes nothing when the account may not make ~/.ssh', async () => {
    const { sshHost } = pickHosts();
    const box = remoteBox({ refused: ['/root/.ssh'] });
    const setup = copyEnv({ box });

    const { lines, exitCode } = await run(setup, [`root@${sshHost.ip}`]);

    expect(exitCode).toBe(1);
    expect(lines.at(-1)).toBe("mkdir: cannot create directory '.ssh': Permission denied");
    expect(box.write).not.toHaveBeenCalled();
  });

  it('says so when the account may not write its authorized_keys', async () => {
    const { sshHost } = pickHosts();
    const box = remoteBox({
      dirs: ['/root', '/root/.ssh'],
      files: { '/root/.ssh/authorized_keys': `${OTHER_KEY.publicKey}\n` },
      refused: ['/root/.ssh/authorized_keys'],
    });
    const setup = copyEnv({ box });

    const { lines, exitCode } = await run(setup, [`root@${sshHost.ip}`]);

    expect(exitCode).toBe(1);
    expect(lines.at(-1)).toBe('cannot create .ssh/authorized_keys: Permission denied');
    expect(box.files.get('/root/.ssh/authorized_keys')).toBe(`${OTHER_KEY.publicKey}\n`);
  });

  it('says so when the account may not read its authorized_keys', async () => {
    const { sshHost } = pickHosts();
    const box = remoteBox({ dirs: ['/root', '/root/.ssh'] });
    box.read.mockImplementation(async () => ({ ok: false, error: 'permission_denied' }));
    const setup = copyEnv({ box });

    const { lines, exitCode } = await run(setup, [`root@${sshHost.ip}`]);

    expect(exitCode).toBe(1);
    expect(lines.at(-1)).toBe('cannot create .ssh/authorized_keys: Permission denied');
    expect(box.write).not.toHaveBeenCalled();
  });

  it('blames the connection, not the account, for a round-trip that never answered', async () => {
    const { sshHost } = pickHosts();
    const box = remoteBox();
    box.read.mockImplementation(async () => ({ ok: false, error: 'network_error' }));
    const setup = copyEnv({ box });

    const { lines, exitCode } = await run(setup, [`root@${sshHost.ip}`]);

    expect(exitCode).toBe(1);
    expect(lines.at(-1)).toBe('Connection closed by remote host.');
    expect(box.write).not.toHaveBeenCalled();
  });

  it('makes no directory when the look for ~/.ssh never answered', async () => {
    const { sshHost } = pickHosts();
    const box = remoteBox();
    box.read.mockImplementation(async (_session, path) =>
      path === '/root/.ssh'
        ? { ok: false, error: 'network_error' }
        : { ok: false, error: 'not_found' },
    );
    const setup = copyEnv({ box });

    const { lines, exitCode } = await run(setup, [`root@${sshHost.ip}`]);

    expect(exitCode).toBe(1);
    expect(lines.at(-1)).toBe('Connection closed by remote host.');
    expect(box.mkdir).not.toHaveBeenCalled();
  });

  it.each([
    ['the directory', 'mkdir', ['/root']],
    ['the file', 'write', ['/root', '/root/.ssh']],
  ] as const)('blames the connection when making %s never answered', async (_label, seam, dirs) => {
    const { sshHost } = pickHosts();
    const box = remoteBox({ dirs });
    box[seam].mockImplementation(async () => ({ ok: false, error: 'network_error' }));
    const setup = copyEnv({ box });

    const { lines, exitCode } = await run(setup, [`root@${sshHost.ip}`]);

    expect(exitCode).toBe(1);
    expect(lines.at(-1)).toBe('Connection closed by remote host.');
  });

  it('writes and says nothing when the password prompt is abandoned', async () => {
    const { sshHost } = pickHosts();
    const setup = copyEnv({
      prompt: async () => {
        throw new Error('aborted');
      },
    });

    const { lines, exitCode } = await run(setup, [`root@${sshHost.ip}`]);

    expect(exitCode).toBe(130);
    expect(lines).toEqual([SOURCE_INFO('/root/.ssh/id_ed25519.pub')]);
    expect(setup.box.write).not.toHaveBeenCalled();
  });

  it('speaks as ssh when the host serves no ssh, and asks nothing', async () => {
    const { noSshHost } = pickHosts();
    const prompt = vi.fn(async () => 'hunter2');
    const setup = copyEnv({ prompt });

    const { lines, exitCode } = await run(setup, [`root@${noSshHost.ip}`]);

    expect(exitCode).toBe(1);
    expect(lines.at(-1)).toBe(`ssh: connect to host ${noSshHost.ip} port 22: Connection refused`);
    expect(prompt).not.toHaveBeenCalled();
  });

  it("reaches a stranger's box by its public address, on the port -p names", async () => {
    const authenticatePublic = vi.fn<(params: PublicAuthParams) => Promise<PublicAuthResult>>(
      async () => ({ ok: true, userType: 'root', machineId: 'theirs-1', essid: 'SKYLAB-HOME' }),
    );
    const setup = copyEnv({
      authenticatePublic,
      resolvePublic: async () => ({
        found: true,
        ports: [{ port: 2222, service: 'ssh' }],
      }),
    });

    const { exitCode } = await run(setup, ['-p', '2222', 'root@87.0.113.7']);

    expect(exitCode).toBe(0);
    expect(authenticatePublic.mock.calls.map(([params]) => [params.target, params.port])).toEqual([
      ['87.0.113.7', 2222],
    ]);
    expect(setup.box.files.get('/root/.ssh/authorized_keys')).toBe(`${KEY.publicKey}\n`);
  });

  it.each([[[]], [['root']], [['root@']], [['@host']]])(
    'prints its usage for operands %j that name no account and host',
    async (operands) => {
      const setup = copyEnv();

      const { lines, exitCode } = await run(setup, operands);

      expect(exitCode).toBe(1);
      expect(lines).toEqual(['usage: ssh-copy-id [-i identity_file] [-p port] user@host']);
    },
  );

  it('is open to any account, available as scp is', () => {
    expect(sshCopyId.name).toBe('ssh-copy-id');
    // `help` lists it with the commands that reach other machines.
    expect(sshCopyId.category).toBe('network');
    // A script has no one to type the password, so it is refused there.
    expect(sshCopyId.withoutTty).toBe('ssh-copy-id: must be run from a terminal');
    expect(sshCopyId.tier).toBe('guest');
    expect(sshCopyId.availability).toEqual({ kind: 'localhost-only' });
  });
});
