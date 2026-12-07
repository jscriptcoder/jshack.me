/**
 * The key `ssh` and `scp` offer before asking for a password, and the order they ask in.
 *
 * The key is read off the box the shell stands on, as real ssh reads it off the machine it
 * runs on: `~/.ssh/id_ed25519` of the shell's own account by default, or the file `-i`
 * names. A key the door refuses falls through to the password prompt; any other answer
 * (the door gone, the network down) is the answer, and no password is asked for.
 */

import { resolveAbsPath } from '../filesystem/path.js';
import { homeDirectory } from '../sessions/homeDirectory.js';
import { asAbsPath } from '../types.js';
import type { DoorCredential } from '../sessions/doorAdmission.js';
import type { CommandEnv } from './types.js';

const REASON = {
  not_found: 'No such file or directory',
  permission_denied: 'Permission denied',
  is_directory: 'Is a directory',
} as const;

/** The private key file's contents to offer, or null to go straight to the password. A
 *  missing default key is no key; a file `-i` names that cannot be read is warned about,
 *  as real ssh does, and then there is no key either. */
export const offeredKey = (env: CommandEnv, named: string | true | undefined): string | null => {
  if (typeof named !== 'string') {
    const read = env.fs.read(asAbsPath(`${homeDirectory(env.session)}/.ssh/id_ed25519`));
    return read.ok ? read.content : null;
  }
  const read = env.fs.read(resolveAbsPath(env.fs.cwd(), named));
  if (read.ok) return read.content;
  env.output.error(`Warning: Identity file ${named} not accessible: ${REASON[read.error]}.`);
  return null;
};

/** What a door answers a login with: the seams' results all share this shape. */
type DoorAnswer =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: 'invalid_credentials' | string };

/**
 * Log in by the key when there is one, and by a typed password when there is not or the
 * key is refused. `'interrupted'` when the player abandons the password prompt.
 */
export const loginOfferingKey = async <Answer extends DoorAnswer>(
  env: CommandEnv,
  options: {
    readonly key: string | null;
    readonly promptMessage: string;
    readonly attempt: (credential: DoorCredential) => Promise<Answer>;
  },
): Promise<Answer | 'interrupted'> => {
  if (options.key !== null) {
    const byKey = await options.attempt({ privateKey: options.key });
    if (byKey.ok || byKey.error !== 'invalid_credentials') return byKey;
  }
  let password: string;
  try {
    password = await env.prompt({ message: options.promptMessage, masked: true });
  } catch {
    return 'interrupted';
  }
  return options.attempt({ password });
};
