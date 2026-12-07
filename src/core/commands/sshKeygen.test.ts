import { describe, expect, it, vi } from 'vitest';
import { sshKeygen } from './sshKeygen.js';
import { buildDirectory, buildFile } from '../../test/factories/filesystem.js';
import { patchedBox } from '../../test/factories/patchedBox.js';
import { bindFlags } from '../shell/bindFlags.js';
import { makeKeyPair } from '../sessions/sshKey.js';
import { admitToDoor } from '../sessions/doorAdmission.js';
import { asAbsPath } from '../types.js';
import type { CommandEnv, CommandResult, TerminalLine } from './types.js';
import type { Directory } from '../filesystem/types.js';

const NO_FLAGS = new Map<string, string | true>();

const PASSWD = 'root:x:0:0:root:/root:/bin/bash\nalice:x:1000:1000::/home/alice:/bin/bash\n';

/** What `randomBytes` hands the command: a different seed is a different key. */
const drawn = (seed: number) => (count: number) =>
  Uint8Array.from({ length: count }, (_, i) => (seed + i) % 256);

/** A box alice stands on as a `user`: her own home, and an `/etc` only root writes. */
const aliceBox = (home: Readonly<Record<string, Directory | ReturnType<typeof buildFile>>> = {}) =>
  buildDirectory({
    etc: buildDirectory(
      { passwd: buildFile(PASSWD, { owner: 'root', perms: { read: ['root', 'user', 'guest'] } }) },
      { owner: 'root', perms: { read: ['root', 'user', 'guest'], write: ['root'] } },
    ),
    home: buildDirectory({ alice: buildDirectory(home, { owner: 'alice' }) }),
  });

const aliceAt = (tree: Directory = aliceBox()) =>
  patchedBox({ tree, userType: 'user', username: 'alice', cwd: '/home/alice' });

/** The env a line runs in, drawing `seed`'s bytes and answering any prompt with `answer`. */
const envFor = (
  box: ReturnType<typeof aliceAt>,
  options: { readonly seed?: number; readonly answer?: string } = {},
) => {
  const shown: string[] = [];
  const prompt = vi.fn<CommandEnv['prompt']>(async () => options.answer ?? '');
  const env: CommandEnv = {
    ...box.env,
    randomBytes: drawn(options.seed ?? 1),
    prompt,
    output: { text: (line) => shown.push(line), error: (line) => shown.push(line), dim: () => {} },
  };
  return { env, prompt, shown };
};

const sync = (result: CommandResult) => {
  if (result.kind !== 'sync') throw new Error(`expected a sync result, got ${result.kind}`);
  return result;
};

const contents = (lines: readonly TerminalLine[]): readonly string[] =>
  lines.map((line) => line.content);

const fileAt = (box: ReturnType<typeof aliceAt>, path: string): string | undefined => {
  const node = box.view().stat(asAbsPath(path));
  return node?.kind === 'file' ? node.content : undefined;
};

const flags = (entries: Record<string, string>) =>
  new Map<string, string | true>(Object.entries(entries));

describe('ssh-keygen making a key pair', () => {
  it('writes the pair into ~/.ssh, creating it, and says where and under which fingerprint', async () => {
    const box = aliceAt();
    const { env } = envFor(box);
    const expected = makeKeyPair({ bytes: drawn(1)(64), comment: 'alice@workstation' });

    const result = sync(await sshKeygen.execute(env, [], NO_FLAGS));

    expect(result.exitCode).toBe(0);
    expect(fileAt(box, '/home/alice/.ssh/id_ed25519')).toBe(expected.privateKey);
    expect(fileAt(box, '/home/alice/.ssh/id_ed25519.pub')).toBe(`${expected.publicKey}\n`);
    expect(contents(result.lines)).toEqual([
      'Generating public/private ed25519 key pair.',
      "Created directory '/home/alice/.ssh'.",
      'Your identification has been saved in /home/alice/.ssh/id_ed25519',
      'Your public key has been saved in /home/alice/.ssh/id_ed25519.pub',
      'The key fingerprint is:',
      `${expected.fingerprint} alice@workstation`,
    ]);
  });

  it('makes a key that opens an account whose authorized_keys lists the .pub it wrote', async () => {
    const box = aliceAt();
    sync(await sshKeygen.execute(envFor(box).env, [], NO_FLAGS));
    const privateKey = fileAt(box, '/home/alice/.ssh/id_ed25519') ?? '';
    const publicLine = fileAt(box, '/home/alice/.ssh/id_ed25519.pub') ?? '';
    const target = buildDirectory({
      etc: buildDirectory({ passwd: buildFile(PASSWD) }),
      root: buildDirectory({ '.ssh': buildDirectory({ authorized_keys: buildFile(publicLine) }) }),
    });

    expect(admitToDoor('ssh', target, 'root', { privateKey })).toBe('root');
  });

  it('draws a different key each time', async () => {
    const first = aliceAt();
    const second = aliceAt();

    sync(await sshKeygen.execute(envFor(first, { seed: 1 }).env, [], NO_FLAGS));
    sync(await sshKeygen.execute(envFor(second, { seed: 2 }).env, [], NO_FLAGS));

    expect(fileAt(first, '/home/alice/.ssh/id_ed25519.pub')).not.toBe(
      fileAt(second, '/home/alice/.ssh/id_ed25519.pub'),
    );
  });

  it('writes into an ~/.ssh that is already there without saying it made one', async () => {
    const box = aliceAt(aliceBox({ '.ssh': buildDirectory({}, { owner: 'alice' }) }));

    const result = sync(await sshKeygen.execute(envFor(box).env, [], NO_FLAGS));

    expect(result.exitCode).toBe(0);
    expect(contents(result.lines)).toEqual([
      'Generating public/private ed25519 key pair.',
      'Your identification has been saved in /home/alice/.ssh/id_ed25519',
      'Your public key has been saved in /home/alice/.ssh/id_ed25519.pub',
      'The key fingerprint is:',
      `${makeKeyPair({ bytes: drawn(1)(64), comment: 'alice@workstation' }).fingerprint} alice@workstation`,
    ]);
    expect(fileAt(box, '/home/alice/.ssh/id_ed25519')).toBeDefined();
  });

  it('writes to the file -f names, relative to where the shell stands, with -C as the comment', async () => {
    const box = aliceAt();
    const expected = makeKeyPair({ bytes: drawn(1)(64), comment: 'deploy@prod' });

    const result = sync(
      await sshKeygen.execute(envFor(box).env, [], flags({ '-f': 'deploy', '-C': 'deploy@prod' })),
    );

    expect(result.exitCode).toBe(0);
    expect(fileAt(box, '/home/alice/deploy')).toBe(expected.privateKey);
    expect(fileAt(box, '/home/alice/deploy.pub')).toBe(`${expected.publicKey}\n`);
    expect(fileAt(box, '/home/alice/.ssh/id_ed25519')).toBeUndefined();
    expect(contents(result.lines)).toContain(`${expected.fingerprint} deploy@prod`);
  });

  it('accepts -t ed25519, the one type it makes', async () => {
    const box = aliceAt();

    const result = sync(await sshKeygen.execute(envFor(box).env, [], flags({ '-t': 'ed25519' })));

    expect(result.exitCode).toBe(0);
    expect(fileAt(box, '/home/alice/.ssh/id_ed25519')).toBeDefined();
  });

  it('refuses any other key type and writes nothing', async () => {
    const box = aliceAt();

    const result = sync(await sshKeygen.execute(envFor(box).env, [], flags({ '-t': 'rsa' })));

    expect(result.exitCode).toBe(1);
    expect(contents(result.lines)).toEqual(['unknown key type rsa']);
    expect(box.view().stat(asAbsPath('/home/alice/.ssh'))).toBeNull();
  });

  it('refuses a place the shell cannot write and writes nothing', async () => {
    const box = aliceAt();

    const result = sync(
      await sshKeygen.execute(envFor(box).env, [], flags({ '-f': '/etc/stolen' })),
    );

    expect(result.exitCode).toBe(1);
    expect(contents(result.lines)).toEqual([
      'Generating public/private ed25519 key pair.',
      'Saving key "/etc/stolen" failed: Permission denied',
    ]);
    expect(box.view().stat(asAbsPath('/etc/stolen'))).toBeNull();
    expect(box.view().stat(asAbsPath('/etc/stolen.pub'))).toBeNull();
  });
});

describe('ssh-keygen over a key that is already there', () => {
  const OLD_PRIVATE = 'old private key\n';
  const OLD_PUBLIC = 'ssh-ed25519 OLD alice@workstation\n';
  const withKey = () =>
    aliceAt(
      aliceBox({
        '.ssh': buildDirectory(
          {
            id_ed25519: buildFile(OLD_PRIVATE, { owner: 'alice' }),
            'id_ed25519.pub': buildFile(OLD_PUBLIC, { owner: 'alice' }),
          },
          { owner: 'alice' },
        ),
      }),
    );

  it('says so and asks before overwriting', async () => {
    const box = withKey();
    const { env, prompt, shown } = envFor(box, { answer: 'n' });

    sync(await sshKeygen.execute(env, [], NO_FLAGS));

    expect(shown).toEqual(['/home/alice/.ssh/id_ed25519 already exists.']);
    expect(prompt).toHaveBeenCalledWith({ message: 'Overwrite (y/n)? ', masked: false });
  });

  it.each(['n', '', 'yes please', 'N'])('keeps both files on an answer of %j', async (answer) => {
    const box = withKey();

    const result = sync(await sshKeygen.execute(envFor(box, { answer }).env, [], NO_FLAGS));

    expect(result.exitCode).toBe(1);
    expect(fileAt(box, '/home/alice/.ssh/id_ed25519')).toBe(OLD_PRIVATE);
    expect(fileAt(box, '/home/alice/.ssh/id_ed25519.pub')).toBe(OLD_PUBLIC);
  });

  it.each(['y', 'Y', ' y '])('replaces both on an answer of %j', async (answer) => {
    const box = withKey();
    const expected = makeKeyPair({ bytes: drawn(1)(64), comment: 'alice@workstation' });

    const result = sync(await sshKeygen.execute(envFor(box, { answer }).env, [], NO_FLAGS));

    expect(result.exitCode).toBe(0);
    expect(fileAt(box, '/home/alice/.ssh/id_ed25519')).toBe(expected.privateKey);
    expect(fileAt(box, '/home/alice/.ssh/id_ed25519.pub')).toBe(`${expected.publicKey}\n`);
  });

  it('keeps both files when the prompt is interrupted', async () => {
    const box = withKey();
    const { env } = envFor(box);
    const interrupted: CommandEnv = {
      ...env,
      prompt: async () => {
        throw new Error('interrupted');
      },
    };

    const result = sync(await sshKeygen.execute(interrupted, [], NO_FLAGS));

    expect(result.exitCode).toBe(130);
    expect(fileAt(box, '/home/alice/.ssh/id_ed25519')).toBe(OLD_PRIVATE);
  });
});

describe('ssh-keygen, what it claims and how it says it', () => {
  it('makes ~/.ssh and both files as new, and prints its report as ordinary output', async () => {
    const box = aliceAt();

    const result = sync(await sshKeygen.execute(envFor(box).env, [], NO_FLAGS));

    expect(box.claimedNew()).toEqual([
      '/home/alice/.ssh',
      '/home/alice/.ssh/id_ed25519',
      '/home/alice/.ssh/id_ed25519.pub',
    ]);
    expect(result.lines.map((line) => line.kind)).toEqual(result.lines.map(() => 'text'));
  });

  it('claims nothing new when it replaces a key already there', async () => {
    const box = aliceAt(
      aliceBox({
        '.ssh': buildDirectory(
          {
            id_ed25519: buildFile('old\n', { owner: 'alice' }),
            'id_ed25519.pub': buildFile('old pub\n', { owner: 'alice' }),
          },
          { owner: 'alice' },
        ),
      }),
    );

    sync(await sshKeygen.execute(envFor(box, { answer: 'y' }).env, [], NO_FLAGS));

    expect(box.claimedNew()).toEqual([]);
  });

  it('says nothing more when the overwrite is declined or interrupted', async () => {
    const tree = aliceBox({
      '.ssh': buildDirectory({ id_ed25519: buildFile('old\n', { owner: 'alice' }) }),
    });
    const declined = envFor(aliceAt(tree), { answer: 'n' }).env;
    const interrupted: CommandEnv = {
      ...envFor(aliceAt(tree)).env,
      prompt: async () => {
        throw new Error('interrupted');
      },
    };

    expect(sync(await sshKeygen.execute(declined, [], NO_FLAGS)).lines).toEqual([]);
    expect(sync(await sshKeygen.execute(interrupted, [], NO_FLAGS)).lines).toEqual([]);
  });

  it('prints a refusal as an error', async () => {
    const result = sync(
      await sshKeygen.execute(envFor(aliceAt()).env, [], flags({ '-f': '/etc/stolen' })),
    );

    expect(result.lines.map((line) => line.kind)).toEqual(['error', 'error']);
  });
});

describe('ssh-keygen refusing to save', () => {
  const refusalOf = async (box: ReturnType<typeof aliceAt>, over: Record<string, string> = {}) => {
    const result = sync(await sshKeygen.execute(envFor(box, { answer: 'y' }).env, [], flags(over)));
    return { exitCode: result.exitCode, lines: contents(result.lines) };
  };

  it('refuses a -f whose directory is not there, making nothing', async () => {
    const box = aliceAt();

    expect(await refusalOf(box, { '-f': 'keys/deploy' })).toEqual({
      exitCode: 1,
      lines: [
        'Generating public/private ed25519 key pair.',
        'Saving key "keys/deploy" failed: No such file or directory',
      ],
    });
    expect(box.view().stat(asAbsPath('/home/alice/keys'))).toBeNull();
  });

  it('refuses when ~/.ssh is a file', async () => {
    const box = aliceAt(aliceBox({ '.ssh': buildFile('not a directory\n', { owner: 'alice' }) }));

    expect((await refusalOf(box)).lines).toEqual([
      'Generating public/private ed25519 key pair.',
      'Saving key "/home/alice/.ssh/id_ed25519" failed: Not a directory',
    ]);
  });

  it('refuses to make ~/.ssh in a home the shell cannot write', async () => {
    const tree = buildDirectory({
      home: buildDirectory({
        alice: buildDirectory({}, { owner: 'root', perms: { write: ['root'] } }),
      }),
    });
    const box = aliceAt(tree);

    expect((await refusalOf(box)).lines).toEqual([
      'Generating public/private ed25519 key pair.',
      'Saving key "/home/alice/.ssh/id_ed25519" failed: Permission denied',
    ]);
    expect(box.view().stat(asAbsPath('/home/alice/.ssh'))).toBeNull();
  });

  it('refuses to replace a key file the shell cannot write, though its directory is writable', async () => {
    const box = aliceAt(
      aliceBox({
        '.ssh': buildDirectory(
          { id_ed25519: buildFile('old\n', { owner: 'root', perms: { write: ['root'] } }) },
          { owner: 'alice' },
        ),
      }),
    );

    expect((await refusalOf(box)).lines).toEqual([
      'Generating public/private ed25519 key pair.',
      'Saving key "/home/alice/.ssh/id_ed25519" failed: Permission denied',
    ]);
    expect(fileAt(box, '/home/alice/.ssh/id_ed25519')).toBe('old\n');
  });

  it.each([
    ['making ~/.ssh', { failingMkdirs: ['/home/alice/.ssh'] }],
    ['writing the private key', { failingPaths: ['/home/alice/.ssh/id_ed25519'] }],
    ['writing the public key', { failingPaths: ['/home/alice/.ssh/id_ed25519.pub'] }],
  ])('reports a save that fails at %s, and writes nothing after it', async (_label, failing) => {
    const box = patchedBox({
      tree: aliceBox(),
      userType: 'user',
      username: 'alice',
      cwd: '/home/alice',
      ...failing,
    });

    expect(await refusalOf(box)).toEqual({
      exitCode: 1,
      lines: [
        'Generating public/private ed25519 key pair.',
        'Saving key "/home/alice/.ssh/id_ed25519" failed: I/O error',
      ],
    });
    expect(fileAt(box, '/home/alice/.ssh/id_ed25519.pub')).toBeUndefined();
  });
});

describe('ssh-keygen on the command line', () => {
  it('declares a surface that lets any account make a key on any box it stands on', () => {
    // A key is loot to plant wherever a shell lands, so a guest on a stranger's box makes
    // one as readily as root at home.
    expect(sshKeygen.availability).toEqual({ kind: 'any-machine' });
    expect(sshKeygen.tier).toBe('guest');
  });

  it('takes -t, -f and -C as flags with values', async () => {
    const box = aliceAt();
    const bound = bindFlags(
      ['-t', 'ed25519', '-f', 'deploy', '-C', 'deploy@prod'],
      sshKeygen.flags ?? {},
    );
    if (!bound.ok) throw new Error(bound.error);

    const result = sync(await sshKeygen.execute(envFor(box).env, bound.positional, bound.flags));

    expect(result.exitCode).toBe(0);
    expect(contents(result.lines).at(-1)).toMatch(/ deploy@prod$/);
    expect(fileAt(box, '/home/alice/deploy')).toBeDefined();
  });
});
