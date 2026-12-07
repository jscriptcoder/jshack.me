/**
 * The game's ssh keys: what `ssh-keygen` writes, what `ssh` offers, and what a door checks.
 *
 * A private key is a random secret framed as OpenSSH frames one. Its public half is derived
 * from it with `md5`, which is enough here: the public half does not lead back to the
 * secret, so reading someone's `authorized_keys` never lets anyone in. The public blob opens
 * with the bytes a real ed25519 key's blob opens with, so a `.pub` line reads like the real
 * thing (`ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI…`).
 *
 * The client and the server both import this, so the key a player makes and the key a door
 * accepts are one definition rather than two kept in step.
 */

import { md5 } from '../generation/md5.js';

export const KEY_TYPE = 'ssh-ed25519';

const PRIVATE_HEADER = '-----BEGIN OPENSSH PRIVATE KEY-----';
const PRIVATE_FOOTER = '-----END OPENSSH PRIVATE KEY-----';

/** The width OpenSSH wraps a private key's body at. */
const BODY_WIDTH = 70;

const asciiBytes = (text: string): readonly number[] =>
  Array.from(text, (character) => character.charCodeAt(0));

/** A big-endian 32-bit length, as the ssh wire format prefixes every field with. */
const lengthPrefix = (length: number): readonly number[] => [0, 0, 0, length];

/** The key type, length-prefixed, then the 32-byte key's length: the opening of every real
 *  ed25519 public blob. */
const BLOB_PREFIX: readonly number[] = [
  ...lengthPrefix(KEY_TYPE.length),
  ...asciiBytes(KEY_TYPE),
  ...lengthPrefix(32),
];

const toBase64 = (bytes: readonly number[]): string => btoa(String.fromCharCode(...bytes));

const BASE64_BODY = /^[A-Za-z0-9+/]+=*$/;

export type KeyPair = {
  /** The private key file's contents. */
  readonly privateKey: string;
  /** The public key line, `ssh-ed25519 <blob> <comment>`, as `.pub` and `authorized_keys`
   *  hold it. */
  readonly publicKey: string;
  /** `SHA256:<…>`, the name a log and `ssh-keygen` give the key. The label has the familiar
   *  shape; the hash under it is the game's `md5`. */
  readonly fingerprint: string;
};

/** The secret a private key file carries, or null when the text is not one. */
const secretOf = (privateKey: string): string | null => {
  const lines = privateKey
    .trim()
    .split('\n')
    .map((line) => line.trim());
  if (lines[0] !== PRIVATE_HEADER || lines[lines.length - 1] !== PRIVATE_FOOTER) return null;
  const body = lines.slice(1, -1).join('');
  return BASE64_BODY.test(body) ? body : null;
};

const publicBlobFor = (secret: string): string =>
  toBase64([...BLOB_PREFIX, ...asciiBytes(md5(secret))]);

/** The public blob a private key file stands for, or null when the text is no private key. */
export const publicBlobOf = (privateKey: string): string | null => {
  const secret = secretOf(privateKey);
  return secret === null ? null : publicBlobFor(secret);
};

/** What every fingerprint looks like, and all a fingerprint may be wherever one is taken on
 *  a client's word: it is written into a log line verbatim. */
export const FINGERPRINT_PATTERN = /^SHA256:[A-Za-z0-9+/]{43}$/;

/** `SHA256:` and the unpadded base64 of a hash of the blob, as long as a real one. */
export const fingerprintOf = (blob: string): string =>
  `SHA256:${toBase64(asciiBytes(md5(blob))).replace(/=+$/, '')}`;

/** A key pair made from the given random bytes, its public line ending in `comment`. */
export const makeKeyPair = (options: {
  readonly bytes: Uint8Array;
  readonly comment: string;
}): KeyPair => {
  const secret = toBase64(Array.from(options.bytes));
  const bodyLines = Array.from({ length: Math.ceil(secret.length / BODY_WIDTH) }, (_, index) =>
    secret.slice(index * BODY_WIDTH, (index + 1) * BODY_WIDTH),
  );
  const blob = publicBlobFor(secret);
  return {
    privateKey: [PRIVATE_HEADER, ...bodyLines, PRIVATE_FOOTER, ''].join('\n'),
    publicKey: `${KEY_TYPE} ${blob} ${options.comment}`,
    fingerprint: fingerprintOf(blob),
  };
};

/** Whether an `authorized_keys` file lists the given blob. A line's comment and the
 *  whitespace around it do not matter; its key type and blob must match. */
export const listsKey = (authorizedKeys: string, blob: string): boolean =>
  authorizedKeys.split('\n').some((line) => {
    const [type, lineBlob] = line.trim().split(/\s+/);
    return type === KEY_TYPE && lineBlob === blob;
  });
