import { describe, expect, it } from 'vitest';
import {
  FINGERPRINT_PATTERN,
  fingerprintOf,
  listsKey,
  makeKeyPair,
  publicBlobOf,
} from './sshKey.js';
import { testKeyPair } from '../../test/factories/sshKeys.js';

const PRIVATE_HEADER = '-----BEGIN OPENSSH PRIVATE KEY-----';
const PRIVATE_FOOTER = '-----END OPENSSH PRIVATE KEY-----';

/** The base64 lines between a private key file's header and footer. */
const bodyOf = (privateKey: string): readonly string[] =>
  privateKey
    .trim()
    .split('\n')
    .filter((line) => !line.startsWith('-----'));

const blobOf = (publicKey: string): string => publicKey.split(' ')[1] ?? '';

describe('a key pair', () => {
  it('is framed as OpenSSH frames an ed25519 key, so it reads as the real thing', () => {
    const pair = makeKeyPair({ bytes: new Uint8Array(64).fill(7), comment: 'alice@skylab' });

    expect(pair.privateKey.startsWith(`${PRIVATE_HEADER}\n`)).toBe(true);
    expect(pair.privateKey.endsWith(`\n${PRIVATE_FOOTER}\n`)).toBe(true);
    expect(bodyOf(pair.privateKey).every((line) => line.length <= 70)).toBe(true);
    // Every real ed25519 public key opens with these characters: the length-prefixed type
    // and the length of the 32-byte key, in base64.
    expect(pair.publicKey).toMatch(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI\S+ alice@skylab$/);
    expect(pair.fingerprint).toMatch(FINGERPRINT_PATTERN);
  });

  it('names the public half its private key stands for, and the fingerprint of that half', () => {
    const pair = testKeyPair(5);

    expect(publicBlobOf(pair.privateKey)).toBe(blobOf(pair.publicKey));
    expect(fingerprintOf(blobOf(pair.publicKey))).toBe(pair.fingerprint);
  });
});

describe('reading a private key file', () => {
  it('reads a key whose lines end in \\r\\n or carry stray spaces', () => {
    const pair = testKeyPair(5);
    const mangled = pair.privateKey
      .split('\n')
      .map((line) => `  ${line}  `)
      .join('\r\n');

    expect(publicBlobOf(mangled)).toBe(blobOf(pair.publicKey));
  });

  it.each([
    ['text that is no key at all', () => 'not a key at all\n'],
    ['a key with no header', (key: string) => key.replace(PRIVATE_HEADER, '')],
    ['a key with no footer', (key: string) => key.replace(PRIVATE_FOOTER, '')],
    [
      'a body opening with a character base64 never uses',
      (key: string) => key.replace('\n', '\n!'),
    ],
    [
      'a body closing with a character base64 never uses',
      (key: string) => key.replace(`\n${PRIVATE_FOOTER}`, `!\n${PRIVATE_FOOTER}`),
    ],
  ])('stands for no key given %s', (_label, mangle) => {
    expect(publicBlobOf(mangle(testKeyPair(5).privateKey))).toBeNull();
  });
});

describe('an authorized_keys file', () => {
  it('lists a key however much whitespace sits between its type and its blob', () => {
    const pair = testKeyPair(5);
    const blob = blobOf(pair.publicKey);

    expect(listsKey(`ssh-ed25519\t\t${blob}   me@laptop\n`, blob)).toBe(true);
    expect(listsKey(`ssh-rsa ${blob} me@laptop\n`, blob)).toBe(false);
  });
});
