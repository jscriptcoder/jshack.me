/**
 * Who a door lets in, and where an ftp session lands. Every gate asks here, the own box's
 * included, so a door cannot exist at one address and not another.
 *
 * A login offers a password or, at the two doors sshd answers, a private key. A key opens an
 * account whose home lists its public half in `.ssh/authorized_keys`, read off the box as it
 * stands, so a password change leaves it working: cleaning the file is what shuts it out.
 *
 * A named account is checked against the box's own `/etc/passwd`. The one exception is
 * `anonymous` at the ftp door of a box whose `/etc/vsftpd.conf` says `anonymous_enable=YES`:
 * any password opens a guest-tier session, with no account behind it. Because the door reads
 * the live config, what the file says is what the door does, so a root who sets it to `NO`
 * closes it, and a root who sets it to `YES` on any box opens it.
 */

import { md5 } from '../generation/md5.js';
import { createFsView } from '../filesystem/fsView.js';
import { asAbsPath, type AbsPath, type UserType } from '../types.js';
import type { Directory } from '../filesystem/types.js';
import { accountIn } from './passwdAccount.js';
import { homeDirectory, type HomeAccount } from './homeDirectory.js';
import { fingerprintOf, listsKey, publicBlobOf } from './sshKey.js';
import type { DoorKind } from './authCreateSession.js';

const ANONYMOUS_USER = 'anonymous';

/** Where an anonymous login lands, and what it can see of the box's public files. */
export const ANONYMOUS_FTP_ROOT = asAbsPath('/srv/ftp');

const lettingAnonymousIn = (fs: Directory): boolean => {
  const etc = fs.entries.get('etc');
  const config = etc?.kind === 'directory' ? etc.entries.get('vsftpd.conf') : undefined;
  return config?.kind === 'file' && /^anonymous_enable=YES$/m.test(config.content);
};

/** What a login offers: a typed password, or the contents of a private key file. */
export type DoorCredential = { readonly password: string } | { readonly privateKey: string };

/** The longest private key file a login may send: a generated one is about 400 characters. */
export const MAX_PRIVATE_KEY_LENGTH = 4096;

/** What a login request offers: its private key when it sends one, else its password, or
 *  null when it sends neither. */
export const credentialIn = (payload: {
  readonly password?: string | undefined;
  readonly private_key?: string | undefined;
}): DoorCredential | null => {
  if (payload.private_key !== undefined) return { privateKey: payload.private_key };
  return payload.password === undefined ? null : { password: payload.password };
};

/** The fingerprint a log names an offered key by, or undefined for a password or for text
 *  that is no key. */
export const keyFingerprintOf = (credential: DoorCredential): string | undefined => {
  if (!('privateKey' in credential)) return undefined;
  const blob = publicBlobOf(credential.privateKey);
  return blob === null ? undefined : fingerprintOf(blob);
};

/** Whether the daemon writes a line for this attempt. Every password try is logged; a key
 *  only when it lets the caller in. A refused key, or a file that is no key at all, is what
 *  real sshd passes over before asking for a password, and that answer is the one logged. */
export const logsAttempt = (credential: DoorCredential, admitted: UserType | null): boolean =>
  !('privateKey' in credential) || admitted !== null;

/** The tier a key buys as `username`, or null when the account's home does not list it. */
const admitByKey = (fs: Directory, username: string, privateKey: string): UserType | null => {
  const account = accountIn(fs, username);
  const blob = publicBlobOf(privateKey);
  if (account === null || blob === null) return null;
  const home = homeDirectory({ username, userType: account.userType });
  const listed = createFsView(fs).stat(asAbsPath(`${home}/.ssh/authorized_keys`));
  return listed?.kind === 'file' && listsKey(listed.content, blob) ? account.userType : null;
};

/** The tier this login buys on the box, or null for a refusal. An account with no password
 *  never matches a password, since no typed password hashes to empty; a key can still open
 *  it. ftp takes no keys. */
export const admitToDoor = (
  door: DoorKind,
  fs: Directory,
  username: string,
  credential: DoorCredential,
): UserType | null => {
  if ('privateKey' in credential) {
    return door === 'ftp' ? null : admitByKey(fs, username, credential.privateKey);
  }
  if (door === 'ftp' && username === ANONYMOUS_USER && lettingAnonymousIn(fs)) return 'guest';
  const account = accountIn(fs, username);
  return account !== null && md5(credential.password) === account.hash ? account.userType : null;
};

/** Where an ftp session starts on the box. */
export const ftpLanding = (account: HomeAccount): AbsPath =>
  account.username === ANONYMOUS_USER ? ANONYMOUS_FTP_ROOT : homeDirectory(account);
