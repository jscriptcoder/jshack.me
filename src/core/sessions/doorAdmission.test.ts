import { describe, expect, it } from 'vitest';
import { admitToDoor, credentialIn, ftpLanding } from './doorAdmission.js';
import {
  dir,
  file,
  HOME_DIR,
  HOME_FILE,
  PASSWD_FILE,
  SERVICE_CONFIG_FILE,
  TRAVERSABLE_DIR,
} from '../generation/baseFs.js';
import { md5 } from '../generation/md5.js';
import { testKeyPair } from '../../test/factories/sshKeys.js';
import type { Directory } from '../filesystem/types.js';

const ROOT_PASSWORD = 'correct-horse';
const GUEST_PASSWORD = 'hunter2';

const PASSWD =
  `root:${md5(ROOT_PASSWORD)}:0:0:root:/root:/bin/bash\n` +
  `guest:${md5(GUEST_PASSWORD)}:1001:1001:guest:/home/guest:/bin/bash\n`;

/** A box with the given accounts and, when named, the given `/etc/vsftpd.conf` and the
 *  given home directories. */
const boxWith = (
  over: {
    readonly config?: string;
    readonly passwd?: string;
    readonly homes?: Readonly<Record<string, Directory>>;
  } = {},
): Directory =>
  dir(
    {
      ...over.homes,
      etc: dir(
        {
          passwd: file(over.passwd ?? PASSWD, PASSWD_FILE),
          ...(over.config === undefined
            ? {}
            : { 'vsftpd.conf': file(over.config, SERVICE_CONFIG_FILE) }),
        },
        TRAVERSABLE_DIR,
      ),
    },
    TRAVERSABLE_DIR,
  );

const OPEN = 'listen=YES\nanonymous_enable=YES\nlocal_enable=YES\n';

describe('who a password door lets in', () => {
  it('lets a named account in on its own password, at its own tier', () => {
    expect(admitToDoor('ssh', boxWith(), 'root', { password: ROOT_PASSWORD })).toBe('root');
    expect(admitToDoor('ftp', boxWith(), 'guest', { password: GUEST_PASSWORD })).toBe('guest');
  });

  it('refuses a wrong password and an unknown account alike', () => {
    expect(admitToDoor('ssh', boxWith(), 'root', { password: 'nope' })).toBeNull();
    expect(admitToDoor('ssh', boxWith(), 'nobody', { password: ROOT_PASSWORD })).toBeNull();
  });

  it('never matches a passwordless account, since no typed password hashes to empty', () => {
    const passwd = 'alice::1000:1000:alice:/home/alice:/bin/bash\n';

    expect(admitToDoor('ssh', boxWith({ passwd }), 'alice', { password: '' })).toBeNull();
  });
});

describe('anonymous at the ftp door', () => {
  it.each(['', 'anything', ROOT_PASSWORD])(
    'lets anonymous in at guest tier on a box saying so, whatever the password (%j)',
    (password) => {
      expect(admitToDoor('ftp', boxWith({ config: OPEN }), 'anonymous', { password })).toBe(
        'guest',
      );
    },
  );

  it('still checks every other name against /etc/passwd on that box', () => {
    const box = boxWith({ config: OPEN });

    expect(admitToDoor('ftp', box, 'root', { password: ROOT_PASSWORD })).toBe('root');
    expect(admitToDoor('ftp', box, 'root', { password: 'nope' })).toBeNull();
    expect(admitToDoor('ftp', box, 'nobody', { password: 'anything' })).toBeNull();
    expect(admitToDoor('ftp', box, 'Anonymous', { password: 'anything' })).toBeNull();
  });

  it.each(['ssh', 'scp'] as const)('is no login at the %s door, on any box', (door) => {
    const box = boxWith({ config: OPEN });

    expect(admitToDoor(door, box, 'anonymous', { password: 'anything' })).toBeNull();
  });

  it.each([
    ['carrying no config', undefined],
    ['set to NO', 'anonymous_enable=NO\n'],
    ['commented out', '#anonymous_enable=YES\n'],
    ['part of another setting', 'no_anonymous_enable=YES\n'],
    ['with a value that only starts YES', 'anonymous_enable=YESTERDAY\n'],
  ])('refuses anonymous on a box %s', (_label, config) => {
    const box = config === undefined ? boxWith() : boxWith({ config });

    expect(admitToDoor('ftp', box, 'anonymous', { password: 'anything' })).toBeNull();
  });

  it('finds the setting on any line of the config', () => {
    const box = boxWith({ config: 'anonymous_enable=YES\nlisten=YES' });
    const last = boxWith({ config: 'listen=YES\nanonymous_enable=YES' });

    expect(admitToDoor('ftp', box, 'anonymous', { password: '' })).toBe('guest');
    expect(admitToDoor('ftp', last, 'anonymous', { password: '' })).toBe('guest');
  });

  it('reads a config a root has turned into a directory as no config at all', () => {
    const box = dir(
      { etc: dir({ 'vsftpd.conf': dir({}, TRAVERSABLE_DIR) }, TRAVERSABLE_DIR) },
      TRAVERSABLE_DIR,
    );

    expect(admitToDoor('ftp', box, 'anonymous', { password: '' })).toBeNull();
  });

  it('refuses, rather than crashes, on a box whose root has removed or replaced /etc', () => {
    const noEtc = dir({}, TRAVERSABLE_DIR);
    const etcAsFile = dir({ etc: file('', SERVICE_CONFIG_FILE) }, TRAVERSABLE_DIR);

    expect(admitToDoor('ftp', noEtc, 'anonymous', { password: '' })).toBeNull();
    expect(admitToDoor('ftp', etcAsFile, 'anonymous', { password: '' })).toBeNull();
  });

  it('holds an account named anonymous to its password while the box refuses the login', () => {
    const passwd = `anonymous:${md5('mine')}:1002:1002:a:/home/anonymous:/bin/bash\n`;

    expect(admitToDoor('ftp', boxWith({ passwd }), 'anonymous', { password: 'mine' })).toBe('user');
    expect(admitToDoor('ftp', boxWith({ passwd }), 'anonymous', { password: 'nope' })).toBeNull();
  });

  it('keeps an account named anonymous at guest tier while the box lets the login in', () => {
    const passwd = `anonymous:${md5('mine')}:0:0:a:/root:/bin/bash\n`;

    const box = boxWith({ config: OPEN, passwd });

    expect(admitToDoor('ftp', box, 'anonymous', { password: 'mine' })).toBe('guest');
  });
});

/** A home whose `.ssh/authorized_keys` holds the given lines. */
const homeTrusting = (lines: readonly string[]): Directory =>
  dir({ '.ssh': dir({ authorized_keys: file(lines.join('\n'), HOME_FILE) }, HOME_DIR) }, HOME_DIR);

/** `/root` and `/home` laid out so a test names only whose `authorized_keys` holds what. */
const homesTrusting = (by: {
  readonly root?: readonly string[];
  readonly guest?: readonly string[];
}) => ({
  ...(by.root === undefined ? {} : { root: homeTrusting(by.root) }),
  home: dir(by.guest === undefined ? {} : { guest: homeTrusting(by.guest) }, TRAVERSABLE_DIR),
});

describe('what a login offers', () => {
  it('reads a key in place of a password, and nothing from a request that offers neither', () => {
    expect(credentialIn({ password: 'hunter2' })).toEqual({ password: 'hunter2' });
    expect(credentialIn({ password: 'hunter2', private_key: 'KEY' })).toEqual({
      privateKey: 'KEY',
    });
    expect(credentialIn({})).toBeNull();
  });
});

describe('who a key lets in', () => {
  it("lets an account in on a key listed in its home's authorized_keys, at its own tier", () => {
    const rootKey = testKeyPair(1);
    const guestKey = testKeyPair(2);
    const box = boxWith({
      homes: homesTrusting({ root: [rootKey.publicKey], guest: [guestKey.publicKey] }),
    });

    expect(admitToDoor('ssh', box, 'root', { privateKey: rootKey.privateKey })).toBe('root');
    expect(admitToDoor('scp', box, 'guest', { privateKey: guestKey.privateKey })).toBe('guest');
  });

  it('refuses a key nobody listed', () => {
    const box = boxWith({ homes: homesTrusting({ root: [testKeyPair(1).publicKey] }) });

    expect(admitToDoor('ssh', box, 'root', { privateKey: testKeyPair(3).privateKey })).toBeNull();
  });

  it("refuses a key listed only in another account's home", () => {
    const guestKey = testKeyPair(2);
    const box = boxWith({ homes: homesTrusting({ guest: [guestKey.publicKey] }) });

    expect(admitToDoor('ssh', box, 'root', { privateKey: guestKey.privateKey })).toBeNull();
  });

  it('refuses an account that is no longer in /etc/passwd, whatever its home still trusts', () => {
    const key = testKeyPair(1);
    const passwd = `root:${md5(ROOT_PASSWORD)}:0:0:root:/root:/bin/bash\n`;
    const box = boxWith({ passwd, homes: homesTrusting({ guest: [key.publicKey] }) });

    expect(admitToDoor('ssh', box, 'guest', { privateKey: key.privateKey })).toBeNull();
  });

  it('opens a passwordless account, which no password ever could', () => {
    const key = testKeyPair(1);
    const passwd = 'alice::1000:1000:alice:/home/alice:/bin/bash\n';
    const box = boxWith({
      passwd,
      homes: { home: dir({ alice: homeTrusting([key.publicKey]) }, TRAVERSABLE_DIR) },
    });

    expect(admitToDoor('ssh', box, 'alice', { privateKey: key.privateKey })).toBe('user');
  });

  it('finds the key on any line, whatever its comment and surrounding whitespace', () => {
    const key = testKeyPair(1);
    const [type, blob] = key.publicKey.split(' ');
    const lines = [testKeyPair(4).publicKey, '', `  ${type} ${blob} someone-else@laptop  `, ''];
    const box = boxWith({ homes: homesTrusting({ root: lines }) });

    expect(admitToDoor('ssh', box, 'root', { privateKey: key.privateKey })).toBe('root');
  });

  it('accepts a line with no comment at all', () => {
    const key = testKeyPair(1);
    const [type, blob] = key.publicKey.split(' ');
    const box = boxWith({ homes: homesTrusting({ root: [`${type} ${blob}`] }) });

    expect(admitToDoor('ssh', box, 'root', { privateKey: key.privateKey })).toBe('root');
  });

  it('refuses a line whose key type is not the one the key is', () => {
    const key = testKeyPair(1);
    const [, blob] = key.publicKey.split(' ');
    const box = boxWith({ homes: homesTrusting({ root: [`ssh-rsa ${blob} mallory@kali`] }) });

    expect(admitToDoor('ssh', box, 'root', { privateKey: key.privateKey })).toBeNull();
  });

  it('refuses the public half offered as though it were the private one', () => {
    const key = testKeyPair(1);
    const box = boxWith({ homes: homesTrusting({ root: [key.publicKey] }) });

    expect(admitToDoor('ssh', box, 'root', { privateKey: key.publicKey })).toBeNull();
  });

  it('refuses a private key file whose body has been tampered with', () => {
    const key = testKeyPair(1);
    const box = boxWith({ homes: homesTrusting({ root: [key.publicKey] }) });
    const lines = key.privateKey.split('\n');
    const tampered = [lines[0], `X${(lines[1] ?? '').slice(1)}`, ...lines.slice(2)].join('\n');

    expect(admitToDoor('ssh', box, 'root', { privateKey: tampered })).toBeNull();
  });

  it('refuses at the ftp door, which takes no keys', () => {
    const key = testKeyPair(1);
    const box = boxWith({ homes: homesTrusting({ root: [key.publicKey] }) });

    expect(admitToDoor('ftp', box, 'root', { privateKey: key.privateKey })).toBeNull();
  });

  it('refuses, rather than crashes, when the account has no authorized_keys or it is a directory', () => {
    const key = testKeyPair(1);
    const noFile = boxWith({ homes: { root: dir({ '.ssh': dir({}, HOME_DIR) }, HOME_DIR) } });
    const asDirectory = boxWith({
      homes: {
        root: dir({ '.ssh': dir({ authorized_keys: dir({}, HOME_DIR) }, HOME_DIR) }, HOME_DIR),
      },
    });

    expect(admitToDoor('ssh', boxWith(), 'root', { privateKey: key.privateKey })).toBeNull();
    expect(admitToDoor('ssh', noFile, 'root', { privateKey: key.privateKey })).toBeNull();
    expect(admitToDoor('ssh', asDirectory, 'root', { privateKey: key.privateKey })).toBeNull();
  });

  it('keeps a key working after the account password changes', () => {
    const key = testKeyPair(1);
    const passwd = `root:${md5('a-brand-new-password')}:0:0:root:/root:/bin/bash\n`;
    const box = boxWith({ passwd, homes: homesTrusting({ root: [key.publicKey] }) });

    expect(admitToDoor('ssh', box, 'root', { privateKey: key.privateKey })).toBe('root');
  });
});

describe('where an ftp session lands', () => {
  it('lands anonymous in the public directory, which is no account home', () => {
    expect(ftpLanding({ username: 'anonymous', userType: 'guest' })).toBe('/srv/ftp');
  });

  it('lands every other account in its own home', () => {
    expect(ftpLanding({ username: 'guest', userType: 'guest' })).toBe('/home/guest');
    expect(ftpLanding({ username: 'root', userType: 'root' })).toBe('/root');
  });
});
