/**
 * ssh-keygen — make an ssh key pair on the box the shell stands on.
 *
 * `ssh-keygen [-t ed25519] [-f file] [-C comment]` writes the private key to `file` (by
 * default `~/.ssh/id_ed25519`, making `~/.ssh` when it is missing) and the public line to
 * `file.pub`. Put that line in an account's `~/.ssh/authorized_keys` on another box and
 * `ssh`/`scp` log in there with the private half, no password asked.
 *
 * ed25519 is the only type, and there is no passphrase: the private key file is the whole
 * secret, so whoever reads it holds the key. An existing key is replaced only on a `y`.
 */

import { PATCH_ERROR_REASON, type Command, type CommandEnv, type CommandResult } from './types.js';
import { dirname, resolveAbsPath } from '../filesystem/path.js';
import { homeDirectory } from '../sessions/homeDirectory.js';
import { makeKeyPair } from '../sessions/sshKey.js';
import { asAbsPath, type AbsPath } from '../types.js';

const KEY_TYPE_NAME = 'ed25519';

/** How many random bytes a key's secret is drawn from. */
const SECRET_BYTES = 64;

const GENERATING = `Generating public/private ${KEY_TYPE_NAME} key pair.`;

const finished = (lines: readonly string[], exitCode: number): CommandResult => ({
  kind: 'sync',
  lines: lines.map((content) => ({ kind: exitCode === 0 ? 'text' : 'error', content })),
  exitCode,
});

/** Where the key goes and how the player named it, which is how every line names it. */
type KeyFile = { readonly path: AbsPath; readonly shown: string; readonly isDefault: boolean };

const keyFileFor = (env: CommandEnv, named: string | true | undefined): KeyFile => {
  if (typeof named === 'string') {
    return { path: resolveAbsPath(env.fs.cwd(), named), shown: named, isDefault: false };
  }
  const path = asAbsPath(`${homeDirectory(env.session)}/.ssh/id_${KEY_TYPE_NAME}`);
  return { path, shown: path, isDefault: true };
};

/** Why the key cannot be saved where it is going, or null when it can. Only the default
 *  `~/.ssh` is made when missing; a directory `-f` names must already be there. */
const savingRefusal = (env: CommandEnv, file: KeyFile): string | null => {
  const directory = dirname(file.path);
  const directoryNode = env.fs.stat(directory);
  if (directoryNode === null) {
    if (!file.isDefault) return 'No such file or directory';
    return env.fs.canWrite(dirname(directory)).allowed ? null : 'Permission denied';
  }
  if (directoryNode.kind !== 'directory') return 'Not a directory';
  const target = env.fs.stat(file.path) === null ? directory : file.path;
  return env.fs.canWrite(target).allowed ? null : 'Permission denied';
};

/** Whether the player lets an existing key be replaced: only a `y` does. */
const overwriteAgreed = async (
  env: CommandEnv,
  file: KeyFile,
): Promise<boolean | 'interrupted'> => {
  env.output.text(`${file.shown} already exists.`);
  try {
    const answer = await env.prompt({ message: 'Overwrite (y/n)? ', masked: false });
    return answer.trim().toLowerCase() === 'y';
  } catch {
    return 'interrupted';
  }
};

const execute: Command['execute'] = async (env, _args, flags) => {
  const type = flags.get('-t');
  if (typeof type === 'string' && type !== KEY_TYPE_NAME) {
    return finished([`unknown key type ${type}`], 1);
  }

  const file = keyFileFor(env, flags.get('-f'));
  if (env.fs.stat(file.path) !== null) {
    const agreed = await overwriteAgreed(env, file);
    if (agreed === 'interrupted') return finished([], 130);
    if (!agreed) return finished([], 1);
  }

  const refusal = savingRefusal(env, file);
  if (refusal !== null) {
    return finished([GENERATING, `Saving key "${file.shown}" failed: ${refusal}`], 1);
  }

  const named = flags.get('-C');
  const comment = typeof named === 'string' ? named : `${env.session.username}@${env.hostname}`;
  const pair = makeKeyPair({ bytes: env.randomBytes(SECRET_BYTES), comment });
  const directory = dirname(file.path);
  const makesDirectory = env.fs.stat(directory) === null;
  const publicPath = asAbsPath(`${file.path}.pub`);

  const written = await (async () => {
    if (makesDirectory) {
      const made = await env.patches.mkdir(directory);
      if (!made.ok) return made;
    }
    const savedPrivate = await env.patches.write(file.path, pair.privateKey, {
      isNew: env.fs.stat(file.path) === null,
    });
    if (!savedPrivate.ok) return savedPrivate;
    return env.patches.write(publicPath, `${pair.publicKey}\n`, {
      isNew: env.fs.stat(publicPath) === null,
    });
  })();
  if (!written.ok) {
    const reason = PATCH_ERROR_REASON[written.error];
    return finished([GENERATING, `Saving key "${file.shown}" failed: ${reason}`], 1);
  }

  return finished(
    [
      GENERATING,
      ...(makesDirectory ? [`Created directory '${directory}'.`] : []),
      `Your identification has been saved in ${file.shown}`,
      `Your public key has been saved in ${file.shown}.pub`,
      'The key fingerprint is:',
      `${pair.fingerprint} ${comment}`,
    ],
    0,
  );
};

export const sshKeygen: Command = {
  name: 'ssh-keygen',
  description: 'Make an ssh key pair',
  category: 'network',
  tier: 'guest',
  availability: { kind: 'any-machine' },
  flags: { '-t': 'string', '-f': 'string', '-C': 'string' },
  manual: {
    synopsis: 'ssh-keygen [-t ed25519] [-f file] [-C comment]',
    description:
      'Make an ssh key pair: a private key, and a public key line that goes beside it with ' +
      '".pub" added. Put the public line in an account\'s ~/.ssh/authorized_keys on another ' +
      'box, and ssh and scp log in there as that account with the private key instead of a ' +
      'password. The private key has no passphrase, so anyone who can read the file holds ' +
      'the key. An existing key is replaced only when you answer y.',
    arguments: [
      { name: '-t ed25519', description: 'The key type; ed25519 is the only one.' },
      {
        name: '-f file',
        description: 'Where to save the private key (default ~/.ssh/id_ed25519).',
      },
      {
        name: '-C comment',
        description: 'The comment at the end of the public key line (default user@host).',
      },
    ],
    examples: [
      { command: 'ssh-keygen', description: 'Make ~/.ssh/id_ed25519 and id_ed25519.pub' },
      {
        command: 'ssh-keygen -f deploy -C deploy@prod',
        description: 'Make deploy and deploy.pub here, with your own comment',
      },
    ],
  },
  execute,
};
