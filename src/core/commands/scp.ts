/**
 * scp — carry one file onto a machine you hold a credential for, or take one off it.
 *
 * `scp [-p port] <local-file> <user>@<host>:<path>` opens a session on the target,
 * writes the file through the same gate an `ssh` session's write goes through, and
 * closes the session behind itself. Reverse the operands and the same session reads
 * instead: whichever one names a host is the remote, and that is the whole of how
 * the two directions tell themselves apart.
 *
 * The session is TRANSIENT, and that is forced rather than chosen: the write gate
 * requires an active session row on the target, so create → write → end is the only
 * shape that can write at all. It is also the shape worth having — the row's lifetime
 * is exactly one command, so there is no state left behind to reason about and no
 * cached door to invalidate. An existing session on the same box is deliberately NOT
 * reused: `scp` behaving differently depending on invisible state is a worse bargain
 * than a second, truthful login line.
 *
 * The trace is a LOGIN and nothing more, in BOTH directions. Real sshd records the
 * authentication before it can know the session is a copy, so no line names the file
 * — which is exactly how this door differs from ftp's, where every byte is itemised.
 * Two doors, two costs: ftp is easier to OPEN and tells on you, scp needs a
 * credential you already earned and takes the file in silence.
 *
 * Reachability is read from the deterministic generated FS before anything is typed,
 * as `ssh` does, and from the SSH daemon specifically: scp reaches exactly what ssh
 * reaches, so a box serving no sshd is shut to it whatever else it runs. The LOCAL
 * half is settled first of all, whichever way the file is going — a typo that reached
 * the target would put a line in somebody's log for a transfer never possible.
 */

import { asAbsPath } from '../types.js';
import { basename, dirname, resolveAbsPath } from '../filesystem/path.js';
import { homeDirectory } from '../sessions/homeDirectory.js';
import { errorLine, text } from './streaming.js';
import {
  PATCH_ERROR_REASON,
  type Command,
  type CommandEnv,
  type PatchResult,
  type Session,
} from './types.js';
import type { AbsPath } from '../types.js';
import type { FilePermissions } from '../filesystem/types.js';
import { offeredKey } from './offeredKey.js';
import { connectAndTransfer, failure, INTERRUPTED, type Transfer } from './transientSession.js';

const USAGE = 'usage: scp [-p port] <local-file> <user>@<host>:<path>';

/** How a refused remote write reads back. The tier that could not write and the
 *  session that has gone are one refusal by the time they reach us, and naming them
 *  apart would be a guess dressed as a diagnosis. */
const WRITE_REFUSAL = 'Permission denied';

/** The remote half of the command line: `user@host:path`. Anything without both an
 *  `@` and a following `:` is a local path, which is how the two operands tell
 *  themselves apart. */
type RemoteOperand = {
  readonly user: string;
  readonly host: string;
  readonly path: string;
};

const parseRemote = (raw: string): RemoteOperand | null => {
  const at = raw.indexOf('@');
  if (at <= 0) return null;
  const colon = raw.indexOf(':', at + 1);
  if (colon <= at + 1 || colon === raw.length - 1) return null;
  return { user: raw.slice(0, at), host: raw.slice(at + 1, colon), path: raw.slice(colon + 1) };
};

/** Read the local file, or say why not in scp's own voice. A directory is named as
 *  one rather than collapsed into "no such file": it exists, and telling the player
 *  so is what makes the missing `-r` legible instead of mysterious. */
type Source =
  | {
      readonly ok: true;
      readonly path: AbsPath;
      readonly content: string;
      readonly permissions: FilePermissions;
    }
  | { readonly ok: false; readonly line: string };

const readSource = (env: CommandEnv, raw: string): Source => {
  const path = resolveAbsPath(env.fs.cwd(), raw);
  const read = env.fs.read(path);
  const node = env.fs.stat(path);
  // The null arm is the type's, not the tree's: a path that read has a node.
  if (!read.ok || node === null) {
    const directory = !read.ok && read.error === 'is_directory';
    return {
      ok: false,
      line: `scp: ${path}: ${directory ? 'Is a directory' : 'No such file or directory'}`,
    };
  }
  return { ok: true, path, content: read.content, permissions: node.perms };
};

/** Where a taken file lands on the box the player is standing on. A destination that
 *  names a directory takes the file in under the name it wore on the box it came
 *  from — which is how `scp host:/etc/passwd ./` means anything at all. A destination
 *  with no containing directory is the player's own typo, caught here so it costs
 *  them nothing in somebody else's log: the same rule the source check follows. */
type Landing =
  | { readonly ok: true; readonly path: AbsPath }
  | { readonly ok: false; readonly line: string };

const resolveLanding = (env: CommandEnv, raw: string, remoteName: string): Landing => {
  const named = resolveAbsPath(env.fs.cwd(), raw);
  const into = env.fs.stat(named);
  const path = into?.kind === 'directory' ? resolveAbsPath(named, remoteName) : named;
  if (env.fs.stat(dirname(path)) === null) {
    return { ok: false, line: `scp: ${path}: No such file or directory` };
  }
  return { ok: true, path };
};

/** How a refused remote read reads back. Missing and sealed are ONE answer, because
 *  telling them apart maps out a box from outside the tier that is allowed to see it
 *  — the argument ftp's `cd` already makes. A directory is neither, and the tier that
 *  reached it could have listed it anyway, so naming it gives nothing away. */
const READ_REFUSAL = {
  not_found: 'No such file or directory',
  permission_denied: 'No such file or directory',
  is_directory: 'not a regular file',
} as const;

/** A round-trip that never completed is OURS, not the target's — and a player told
 *  their file is missing stops looking for something that is probably still there. */
const UNREACHABLE = 'Connection closed by remote host.';

/** `100%` is truthful at the moment it prints: the bytes are there. A live progress
 *  bar is what an append-only terminal cannot honestly draw. */
const landed = (name: string, bytes: number): Transfer => ({
  lines: [text(`${name}   100%  ${bytes} bytes`)],
  exitCode: 0,
});

const refused = (line: string): Transfer => ({ lines: [errorLine(line)], exitCode: 1 });

/** How a refused write reads back, either end of the transfer. A write that never
 *  reached its destination is OURS, exactly as a read that never did is — and the
 *  player has already been told the file was there, so blaming their tier would send
 *  them hunting a problem they do not have. A file too big to keep is told as just
 *  that: nothing failed on the way, and a dropped connection would invite a retry
 *  that can never land. Everything else collapses: the tier that could not write and
 *  the session that has gone are one refusal by the time they reach us, and naming
 *  them apart would be a guess dressed as a diagnosis. */
const writeRefusal = (
  path: AbsPath,
  error: Extract<PatchResult, { readonly ok: false }>['error'],
): Transfer => {
  if (error === 'network_error') return refused(UNREACHABLE);
  if (error === 'too_large') return refused(`scp: ${path}: ${PATCH_ERROR_REASON.too_large}`);
  return refused(`scp: ${path}: ${WRITE_REFUSAL}`);
};

/** Put the file on the target: one atomic write, so a refusal moved nothing.
 *
 *  No `isNew`, deliberately: that flag says "no base-FS file stood here", and this
 *  direction never looks. The read that would let it look belongs to the other
 *  direction and addresses a different box, so claiming knowledge it does not have
 *  would be worse than omitting the claim — omission preserves whatever the row
 *  already says, which is exactly scp's position.
 *
 *  The copy takes the source's mode exactly, as scp's does. Left to the write's
 *  default it would take the login's instead, and a file carried in as root would be
 *  root's alone — unreadable to the account that carried it. The other edge is the
 *  player's to learn: a mode that leaves out the login's tier leaves that login unable
 *  to read its own copy.
 *
 *  A destination that names a directory takes the file in under the name it wore at
 *  home, as the download direction already does. Written to the directory's own path,
 *  the file would stand where the directory stood — an account's whole home replaced by
 *  one file. Only the target can say what the path is, so the transfer asks it first,
 *  and a round-trip that never answered writes nothing rather than guess. */
const carry = async (
  env: CommandEnv,
  session: Session,
  named: AbsPath,
  source: Extract<Source, { readonly ok: true }>,
): Promise<Transfer> => {
  const standing = await env.scp.read(session, named);
  if (!standing.ok && standing.error === 'network_error') return refused(UNREACHABLE);
  // The look was a round-trip, so Ctrl-C may have landed during it; nothing has moved yet.
  if (env.signal.aborted) return INTERRUPTED;
  const destination =
    !standing.ok && standing.error === 'is_directory'
      ? resolveAbsPath(named, basename(source.path))
      : named;
  const written = await env.scp.write(session, destination, source.content, {
    permissions: source.permissions,
  });
  if (!written.ok) return writeRefusal(destination, written.error);
  return landed(basename(source.path), source.content.length);
};

/** Take the file off the target: read at the tier the credential bought, then write
 *  it on the box the player is standing on — the second is their own write, exactly
 *  as if they had typed it into their shell.
 *
 *  Nothing is recorded anywhere. That is the door's whole bargain, and it is true by
 *  construction rather than by suppression: this direction has no ledger to reach. */
const take = async (
  env: CommandEnv,
  session: Session,
  remotePath: AbsPath,
  landing: AbsPath,
): Promise<Transfer> => {
  const read = await env.scp.read(session, remotePath);
  if (!read.ok) {
    return read.error === 'network_error'
      ? refused(UNREACHABLE)
      : refused(`scp: ${remotePath}: ${READ_REFUSAL[read.error]}`);
  }

  // The bytes are in hand and get dropped: a file half-taken is a file the player
  // did not ask for, and this is the last moment nothing has landed.
  if (env.signal.aborted) return INTERRUPTED;

  const written = await env.patches.write(landing, read.content);
  if (!written.ok) return writeRefusal(landing, written.error);
  return landed(basename(remotePath), read.content.length);
};

/** The remote half of the command line means what a login would have meant by it, an
 *  account's own directory, and the tier that decides where that is only exists once
 *  the login has answered. Both directions read it the same way. */
const remotePathIn = (session: Session, remote: RemoteOperand): AbsPath =>
  resolveAbsPath(homeDirectory(session), remote.path);

const execute: Command['execute'] = async (env, args, flags) => {
  const rawSource = args[0];
  const rawDestination = args[1];
  if (rawSource === undefined || rawDestination === undefined) return failure(USAGE);

  // Whichever operand names a host is the remote one, and that decides the
  // direction. Two of them is two transient sessions in one command — a door
  // nobody has opened yet, and guessing at it would move a file somewhere nobody
  // asked for.
  const remoteSource = parseRemote(rawSource);
  const remoteDestination = parseRemote(rawDestination);
  const remote = remoteSource ?? remoteDestination;
  if (remote === null || (remoteSource !== null && remoteDestination !== null)) {
    return failure(USAGE);
  }

  // The name a taken file wears is its last segment whichever directory the remote
  // half turns out to resolve against, so where it lands is settled before the
  // account's home is known.
  const remoteName = basename(resolveAbsPath(asAbsPath('/'), remote.path));
  const portFlag = flags.get('-p');
  const key = offeredKey(env, flags.get('-i'));

  // The LOCAL half first, before a port is looked at or a password asked for: a
  // mistake on the player's own box is theirs, and it must not cost them a line in
  // somebody else's log.
  if (remoteSource !== null) {
    const landing = resolveLanding(env, rawDestination, remoteName);
    if (!landing.ok) return failure(landing.line);
    return connectAndTransfer({
      env,
      remote,
      portFlag,
      program: 'scp',
      announces: true,
      key,
      transfer: (session) => take(env, session, remotePathIn(session, remote), landing.path),
    });
  }

  const source = readSource(env, rawSource);
  if (!source.ok) return failure(source.line);
  return connectAndTransfer({
    env,
    remote,
    portFlag,
    program: 'scp',
    announces: true,
    key,
    transfer: (session) => carry(env, session, remotePathIn(session, remote), source),
  });
};

export const scp: Command = {
  name: 'scp',
  description: 'Copy a file to a remote machine over SSH',
  category: 'network',
  tier: 'guest',
  availability: { kind: 'localhost-only' },
  // Rides sshd, and prompts for the same password nobody can type here.
  withoutTty: 'scp: must be run from a terminal',
  flags: { '-p': 'string', '-i': 'string' },
  manual: {
    synopsis: 'scp [-p port] [-i key] <local-file> <user>@<host>:<path>',
    description:
      'Copy one file from the machine you are standing on to a remote host, using an ' +
      'account on that host. Prompts for the password, transfers the file, and hands ' +
      'the shell straight back — there is no prompt to leave. Use "-p" when the host ' +
      'serves ssh on a non-standard port. A destination that names a directory takes the ' +
      'file in under its own name. The destination directory must already ' +
      'exist; create it with "mkdir -p" first if it does not. Run inside a remote ' +
      'shell, the transfer travels from that box over the network you are on there: it ' +
      'reaches what that box reaches, and the host records that box’s address. ' +
      '"localhost" is the box your shell is on. A key is offered before any password, ' +
      'as ssh offers one: ~/.ssh/id_ed25519, or the file "-i" names.',
    arguments: [
      { name: 'local-file', description: 'The file to copy, on your own machine', required: true },
      {
        name: 'user@host:path',
        description: 'The account, host and destination path, e.g. root@192.168.1.5:/root/list.txt',
        required: true,
      },
      {
        name: '-i key',
        description: 'A private key file to offer instead of ~/.ssh/id_ed25519.',
      },
    ],
    examples: [
      {
        command: 'scp /root/passwords.txt root@192.168.1.5:/usr/share/wordlists/passwords.txt',
        description: 'Carry your wordlist onto a box you have rooted',
      },
      {
        command: 'scp -p 2222 notes.txt admin@192.168.1.9:/home/admin/notes.txt',
        description: 'Copy to a host serving ssh on port 2222',
      },
    ],
  },
  execute,
};
