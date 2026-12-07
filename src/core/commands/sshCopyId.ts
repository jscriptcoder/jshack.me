/**
 * ssh-copy-id — put the public half of a key on an account the player holds the password to,
 * so that `ssh` and `scp` let the key in from then on.
 *
 * `ssh-copy-id [-i identity_file] [-p port] user@host` logs in once with a password, the way
 * `scp` does for one job, and appends the key line to the account's `~/.ssh/authorized_keys`,
 * making `~/.ssh` when it is missing. The login is a password login whether or not a key
 * would already open the door, so the target's log shows an ordinary one; a key the file
 * already lists is not added twice.
 *
 * There is no append in the journal, so the file is read and written back whole. Whether a
 * write lands is the target's permissions' to decide, at the tier the password bought.
 */

import { asAbsPath, type AbsPath } from '../types.js';
import { resolveAbsPath } from '../filesystem/path.js';
import { homeDirectory } from '../sessions/homeDirectory.js';
import { KEY_TYPE, listsKey } from '../sessions/sshKey.js';
import { errorLine, text } from './streaming.js';
import type { Command, CommandEnv, PatchResult, Session } from './types.js';
import {
  connectAndTransfer,
  failure,
  type RemoteTarget,
  type Transfer,
} from './transientSession.js';

const USAGE = 'usage: ssh-copy-id [-i identity_file] [-p port] user@host';

/** Real ssh-copy-id is a script, and every line it says itself is signed with its path. */
const SIGNATURE = '/usr/bin/ssh-copy-id:';

const NO_IDENTITIES = `${SIGNATURE} ERROR: No identities found`;

const ALREADY_LISTED =
  `${SIGNATURE} WARNING: All keys were skipped because they already exist on the ` +
  'remote system.';

/** What the remote shell says when the account may not make `~/.ssh`, or may not write the
 *  file in it. A file it may not even read is one it may not write either. */
const CANNOT_MKDIR = "mkdir: cannot create directory '.ssh': Permission denied";
const CANNOT_WRITE = 'cannot create .ssh/authorized_keys: Permission denied';

/** A round-trip that never answered is the connection's fault, not the account's: blaming
 *  the account would send the player looking for a permission they already have. */
const UNREACHABLE = 'Connection closed by remote host.';

/** A key line as `.pub` and `authorized_keys` hold it, and the blob that names the key. */
type PublicKey = {
  readonly line: string;
  readonly blob: string;
};

/** `user@host`, both halves present. */
const parseTarget = (raw: string | undefined): RemoteTarget | null => {
  if (raw === undefined) return null;
  const at = raw.indexOf('@');
  if (at <= 0 || at === raw.length - 1) return null;
  return { user: raw.slice(0, at), host: raw.slice(at + 1) };
};

/** The `.pub` to install: the shell account's own by default, or the one `-i` names. Named
 *  by its private half, the key is read from the `.pub` beside it, as real ssh-copy-id
 *  reads it. */
const publicKeyPath = (env: CommandEnv, named: string | true | undefined): AbsPath => {
  if (typeof named !== 'string') {
    return asAbsPath(`${homeDirectory(env.session)}/.ssh/id_ed25519.pub`);
  }
  const path = resolveAbsPath(env.fs.cwd(), named);
  return path.endsWith('.pub') ? path : asAbsPath(`${path}.pub`);
};

/** The first key line in a `.pub`, or null when there is none. */
const keyIn = (content: string): PublicKey | null => {
  for (const raw of content.split('\n')) {
    const line = raw.trim();
    const [type, blob] = line.split(/\s+/);
    if (type === KEY_TYPE && blob !== undefined) return { line, blob };
  }
  return null;
};

const refused = (line: string): Transfer => ({ lines: [errorLine(line)], exitCode: 1 });

/** How a refused write or mkdir reads back. */
const refusal = (error: Extract<PatchResult, { readonly ok: false }>['error'], line: string) =>
  refused(error === 'network_error' ? UNREACHABLE : line);

/** Make `~/.ssh` unless it already stands: a directory made over one that stands would take
 *  the maker's ownership and permissions in place of its own. Null once it stands. */
const ensureSshDirectory = async (
  env: CommandEnv,
  session: Session,
  sshDirectory: AbsPath,
): Promise<Transfer | null> => {
  const standing = await env.scp.read(session, sshDirectory);
  if (!standing.ok && standing.error === 'network_error') return refused(UNREACHABLE);
  if (!standing.ok && standing.error === 'is_directory') return null;
  const made = await env.scp.mkdir(session, sshDirectory);
  return made.ok ? null : refusal(made.error, CANNOT_MKDIR);
};

/** Append the key to the account's `authorized_keys`, through the session the password
 *  opened, unless the file already lists it. */
const install = async (
  env: CommandEnv,
  session: Session,
  key: PublicKey,
  target: RemoteTarget,
): Promise<Transfer> => {
  const sshDirectory = asAbsPath(`${homeDirectory(session)}/.ssh`);
  const file = asAbsPath(`${sshDirectory}/authorized_keys`);

  const standing = await env.scp.read(session, file);
  if (!standing.ok && standing.error === 'network_error') return refused(UNREACHABLE);
  if (!standing.ok && standing.error !== 'not_found') return refused(CANNOT_WRITE);
  const listed = standing.ok ? standing.content : '';
  if (listsKey(listed, key.blob)) return { lines: [text(ALREADY_LISTED)], exitCode: 0 };

  if (!standing.ok) {
    const unmade = await ensureSshDirectory(env, session, sshDirectory);
    if (unmade !== null) return unmade;
  }

  // A file that does not end its last line would run the key onto it.
  const separator = listed === '' || listed.endsWith('\n') ? '' : '\n';
  const written = await env.scp.write(session, file, `${listed}${separator}${key.line}\n`);
  if (!written.ok) return refusal(written.error, CANNOT_WRITE);

  return {
    lines: [
      text(''),
      text('Number of key(s) added: 1'),
      text(''),
      text(`Now try logging into the machine, with: "ssh '${target.user}@${target.host}'"`),
    ],
    exitCode: 0,
  };
};

const execute: Command['execute'] = async (env, args, flags) => {
  const target = parseTarget(args[0]);
  if (target === null) return failure(USAGE);

  // The key is settled before the door is knocked on: with nothing to install, there is
  // nothing to spend a password and a line in the target's log on.
  const path = publicKeyPath(env, flags.get('-i'));
  const read = env.fs.read(path);
  const key = read.ok ? keyIn(read.content) : null;
  if (key === null) return failure(NO_IDENTITIES);

  env.output.text(`${SIGNATURE} INFO: Source of key(s) to be installed: "${path}"`);
  return connectAndTransfer({
    env,
    remote: target,
    portFlag: flags.get('-p'),
    // It runs ssh underneath, so a door that never opened is ssh's to report.
    program: 'ssh',
    announces: false,
    // A password login, always: the key being installed is not offered to the door.
    key: null,
    transfer: (session) => install(env, session, key, target),
  });
};

export const sshCopyId: Command = {
  name: 'ssh-copy-id',
  description: 'Install your ssh key on a remote account',
  category: 'network',
  tier: 'guest',
  availability: { kind: 'localhost-only' },
  // Prompts for the password nobody can type here.
  withoutTty: 'ssh-copy-id: must be run from a terminal',
  flags: { '-i': 'string', '-p': 'string' },
  manual: {
    synopsis: 'ssh-copy-id [-i identity_file] [-p port] user@host',
    description:
      'Install the public half of your ssh key on an account of a remote host, so that ssh ' +
      'and scp let you in on the key from then on with no password asked. Logs in once with ' +
      'the account password and adds the key to the account’s ~/.ssh/authorized_keys, making ' +
      '~/.ssh when it is missing. A key the file already lists is not added again. The key ' +
      'is ~/.ssh/id_ed25519.pub (make one with ssh-keygen), or the one "-i" names: given a ' +
      'private key file, its ".pub" beside it is installed. Use "-p" when the host serves ' +
      'ssh on a non-standard port. Whether the key lands is the account’s to decide: an ' +
      'account that may not write its own home cannot take one.',
    arguments: [
      {
        name: 'user@host',
        description: 'The account to install the key on, and its host',
        required: true,
      },
      {
        name: '-i identity_file',
        description: 'The key to install instead of ~/.ssh/id_ed25519.pub',
      },
      { name: '-p port', description: 'The port the host serves ssh on (default 22)' },
    ],
    examples: [
      {
        command: 'ssh-copy-id root@192.168.1.5',
        description: 'Let your key into root on a box whose password you hold',
      },
      {
        command: 'ssh-copy-id -i /tmp/id_ed25519 -p 2222 admin@87.0.113.7',
        description: 'Install another key, on a host serving ssh on port 2222',
      },
    ],
  },
  execute,
};
