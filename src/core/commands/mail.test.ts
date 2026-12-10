import { describe, expect, it } from 'vitest';
import { checkMail, mail, markSeen, type MailWatch } from './mail.js';
import { buildCommandContext } from '../scripting/commandContext.js';
import { bindFlags } from '../shell/bindFlags.js';
import { PATCH_ERROR_REASON } from './types.js';
import { buildDirectory, buildFile } from '../../test/factories/filesystem.js';
import {
  mockCommandEnv,
  mockFsViewFromTree,
  mockNetworkViewFromConnectivity,
  mockPatchApi,
  mockSession,
} from '../../test/factories/commandEnv.js';
import { applyPatches, type Patch } from '../filesystem/applyPatches.js';
import { createFsView } from '../filesystem/fsView.js';
import { defaultFilePermissions } from '../filesystem/defaultPermissions.js';
import { HOME_DIR, ROOT_DIR, TMP_DIR, withFiles } from '../generation/baseFs.js';
import { assignHomeNetwork } from '../network/homeNetwork.js';
import { buildColdStartConnectivity, type ConnectivityState } from '../network/interfaces.js';
import { APT_PACKAGES } from '../packages/aptPackages.js';
import { asAbsPath, type UserType } from '../types.js';
import type {
  CommandEnv,
  CommandResult,
  DeleteResult,
  InboxMessage,
  InboxResult,
  MailDraft,
  MailLogin,
  MailMessage,
  MessageResult,
  OutgoingMail,
  PasswdResult,
  SendResult,
  SessionKind,
} from './types.js';
import type { Directory } from '../filesystem/types.js';

const NO_FLAGS = new Map<string, string | true>();
const USAGE =
  'mail: usage: mail [read <n>] | send <to> <subject> [-A <file>] | reply <n> [-A <file>] | delete <n>... | save <n> [path] | passwd | login | logout';
const PLAYER_KEY = 'a'.repeat(64);
const ESSID = 'BEAN-THERE-WIFI';

const linesOf = (result: CommandResult, kind: 'text' | 'error'): string[] =>
  result.kind === 'sync'
    ? result.lines.filter((line) => line.kind === kind).map((line) => line.content)
    : [];

const exitCodeOf = (result: CommandResult): number | undefined =>
  result.kind === 'sync' ? result.exitCode : undefined;

/** A workstation whose WiFi card has joined a network and holds an address on it. */
const joinedConnectivity = (): ConnectivityState => {
  const cold = buildColdStartConnectivity(PLAYER_KEY);
  const wlan0 = cold.interfaces.get('wlan0');
  if (wlan0 === undefined || wlan0.kind !== 'wireless') throw new Error('no wlan0 in cold start');
  const joined = {
    ...wlan0,
    association: { essid: ESSID, bssid: 'AA:BB:CC:DD:EE:FF' },
    ipv4: assignHomeNetwork(PLAYER_KEY, ESSID).localIp,
  };
  return { interfaces: new Map(cold.interfaces).set('wlan0', joined) };
};

const mailrc = (...lines: readonly string[]): string => `${lines.join('\n')}\n`;

const NEO_MAILRC = mailrc('set from=neo@emailit.io', 'set password=s3cret');

/** A box where alice's home holds `aliceRc` as `.mailrc` and root's holds `rootRc`, each
 *  readable by its owner and root only, as `mail login` leaves it. With `mailRunBy`,
 *  `mailutils` is installed, and `/usr/bin/mail` may be run by those tiers. */
const boxWith = (rcs: {
  readonly aliceRc?: string;
  readonly rootRc?: string;
  readonly mailRunBy?: UserType[];
}): Directory => {
  const ownerOnly = (owner: UserType) => ({
    read: [owner, 'root'] as UserType[],
    write: [owner, 'root'] as UserType[],
    execute: [] as UserType[],
  });
  return buildDirectory({
    home: buildDirectory({
      alice: buildDirectory(
        rcs.aliceRc === undefined
          ? {}
          : { '.mailrc': buildFile(rcs.aliceRc, { owner: 'alice', perms: ownerOnly('user') }) },
        { owner: 'alice', perms: HOME_DIR },
      ),
    }),
    root: buildDirectory(
      rcs.rootRc === undefined
        ? {}
        : { '.mailrc': buildFile(rcs.rootRc, { owner: 'root', perms: ownerOnly('root') }) },
      { owner: 'root', perms: ROOT_DIR },
    ),
    ...(rcs.mailRunBy === undefined
      ? {}
      : {
          usr: buildDirectory({
            bin: buildDirectory({
              mail: buildFile('', { owner: 'root', perms: { execute: rcs.mailRunBy } }),
            }),
          }),
        }),
  });
};

const message = (overrides: Partial<InboxMessage> = {}): InboxMessage => ({
  number: 1,
  sender: 'noreply@emailit.io',
  subject: 'Welcome to emailit.io',
  deliveredAt: '2026-10-15T09:12:03.123456+00:00',
  read: false,
  ...overrides,
});

const opened = (overrides: Partial<MailMessage> = {}): MailMessage => ({
  number: 1,
  sender: 'noreply@emailit.io',
  subject: 'Welcome to emailit.io',
  deliveredAt: '2026-10-15T09:12:03.123456+00:00',
  body: 'Welcome to emailit.io, neo.\n\nThis mailbox is not read.\n',
  ...overrides,
});

type Prompted = { readonly message: string; readonly masked: boolean };

type OpenAsked = { readonly login: MailLogin; readonly number: number; readonly mark: boolean };

/** A shell on `tree` as alice (or `userType`), online unless told otherwise, and an
 *  emailit.io that answers every inbox with `answers`, every message with `opens` and
 *  every send with `sends`, and keeps every login it was asked with, every message asked
 *  for and every message sent. The player answers prompts with `typed`, in order, and
 *  leaves the editor having last written `drafted` (null: never written). What the box was told to write or remove is
 *  journalled in the shape the real seam sends it, so `treeAfter` reads the box back
 *  through the walker, as a player would. */
const mailEnv = (
  options: {
    readonly tree?: Directory;
    readonly userType?: UserType;
    /** The kind of shell the player stands in: `nc` has no terminal behind it. */
    readonly sessionKind?: SessionKind;
    readonly connectivity?: ConnectivityState;
    /** The player's own time zone, which mail dates in; UTC unless a test names another. */
    readonly timeZone?: string;
    readonly answers?: InboxResult;
    readonly opens?: MessageResult;
    readonly sends?: SendResult;
    readonly deletes?: DeleteResult;
    readonly passwds?: PasswdResult;
    readonly drafted?: string | null;
    readonly typed?: readonly string[];
    /** The one patch the box refuses, as a round trip that never completed. */
    readonly refuses?: 'write' | 'remove';
  } = {},
): {
  readonly env: CommandEnv;
  readonly asked: readonly MailLogin[];
  readonly opensAsked: readonly OpenAsked[];
  readonly prompted: readonly Prompted[];
  readonly composed: readonly MailDraft[];
  readonly sent: readonly { readonly login: MailLogin; readonly mail: OutgoingMail }[];
  readonly deleted: readonly { readonly login: MailLogin; readonly number: number }[];
  readonly changed: readonly { readonly login: MailLogin; readonly newPassword: string }[];
  /** Every address the terminal was told it showed, with the highest number shown. */
  readonly seen: readonly (readonly [string, number])[];
  /** Whether each write told the box the file was new. */
  readonly writtenAsNew: readonly boolean[];
  readonly treeAfter: () => Directory;
} => {
  const asked: MailLogin[] = [];
  const opensAsked: OpenAsked[] = [];
  const prompted: Prompted[] = [];
  const composed: MailDraft[] = [];
  const sent: { readonly login: MailLogin; readonly mail: OutgoingMail }[] = [];
  const deleted: { readonly login: MailLogin; readonly number: number }[] = [];
  const changed: { readonly login: MailLogin; readonly newPassword: string }[] = [];
  const seen: (readonly [string, number])[] = [];
  const writtenAsNew: boolean[] = [];
  const journal: Patch[] = [];
  const answers = [...(options.typed ?? [])];
  const userType = options.userType ?? 'user';
  const username = userType === 'root' ? 'root' : 'alice';
  const tree = options.tree ?? boxWith({ aliceRc: NEO_MAILRC });
  const REFUSED = { ok: false, error: 'network_error' } as const;
  const env = mockCommandEnv({
    fs: mockFsViewFromTree(tree, { userType, cwd: asAbsPath('/') }),
    session: mockSession({ username, userType, kind: options.sessionKind ?? 'su' }),
    timeZone: options.timeZone ?? 'UTC',
    network: mockNetworkViewFromConnectivity(options.connectivity ?? joinedConnectivity()),
    prompt: async (asking) => {
      prompted.push(asking);
      return answers.shift() ?? '';
    },
    mailSeen: (address, highest) => {
      seen.push([address, highest]);
    },
    compose: async (draft) => {
      composed.push(draft);
      return options.drafted === undefined ? 'meet me at the docks\n' : options.drafted;
    },
    patches: mockPatchApi({
      write: async (path, content, patchOptions) => {
        if (options.refuses === 'write') return REFUSED;
        writtenAsNew.push(patchOptions?.isNew ?? false);
        journal.push({
          path,
          content,
          owner: patchOptions?.owner ?? username,
          permissions: patchOptions?.permissions ?? defaultFilePermissions(userType),
        });
        return { ok: true };
      },
      remove: async (path) => {
        if (options.refuses === 'remove') return REFUSED;
        journal.push({ path, content: null, owner: username });
        return { ok: true };
      },
    }),
    mail: {
      inbox: async (login) => {
        asked.push(login);
        return options.answers ?? { ok: true, messages: [message()] };
      },
      read: async (login, number, { mark }) => {
        opensAsked.push({ login, number, mark });
        return options.opens ?? { ok: true, message: opened() };
      },
      send: async (login, outgoing) => {
        sent.push({ login, mail: outgoing });
        return options.sends ?? { ok: true };
      },
      delete: async (login, number) => {
        deleted.push({ login, number });
        return options.deletes ?? { ok: true };
      },
      passwd: async (login, newPassword) => {
        changed.push({ login, newPassword });
        return options.passwds ?? { ok: true };
      },
    },
  });
  return {
    env,
    asked,
    opensAsked,
    prompted,
    composed,
    sent,
    deleted,
    changed,
    seen,
    writtenAsNew,
    treeAfter: () => applyPatches(tree, journal),
  };
};

const readAs = (tree: Directory, userType: UserType, path: string) =>
  createFsView(tree, { userType }).read(asAbsPath(path));

describe('mail — the inbox of whoever ~/.mailrc names', () => {
  it('lists the inbox one message to a line: unread mark, number, sender, date, subject', async () => {
    const { env } = mailEnv();

    const result = await mail.execute(env, [], NO_FLAGS);

    expect(linesOf(result, 'text')).toEqual([
      'N    1  noreply@emailit.io  Oct 15 09:12  Welcome to emailit.io',
    ]);
    expect(exitCodeOf(result)).toBe(0);
  });

  it('asks emailit.io with the handle and password the file holds', async () => {
    const { env, asked } = mailEnv();

    await mail.execute(env, [], NO_FLAGS);

    expect(asked).toEqual([{ handle: 'neo', password: 's3cret' }]);
  });

  it('marks a read message with a space, and keeps the list in the order it came', async () => {
    const { env } = mailEnv({
      answers: {
        ok: true,
        messages: [
          message({ read: true }),
          message({ number: 12, sender: 'trin@emailit.io', subject: 'hi', read: false }),
        ],
      },
    });

    expect(linesOf(await mail.execute(env, [], NO_FLAGS), 'text')).toEqual([
      '     1  noreply@emailit.io  Oct 15 09:12  Welcome to emailit.io',
      'N   12  trin@emailit.io     Oct 15 09:12  hi',
    ]);
  });

  it.each([
    ['01', 'Jan'],
    ['02', 'Feb'],
    ['03', 'Mar'],
    ['04', 'Apr'],
    ['05', 'May'],
    ['06', 'Jun'],
    ['07', 'Jul'],
    ['08', 'Aug'],
    ['09', 'Sep'],
    ['10', 'Oct'],
    ['11', 'Nov'],
    ['12', 'Dec'],
  ])('names month %s %s', async (month, name) => {
    const { env } = mailEnv({
      answers: { ok: true, messages: [message({ deliveredAt: `2026-${month}-15T09:12:00Z` })] },
    });

    const [line] = linesOf(await mail.execute(env, [], NO_FLAGS), 'text');

    expect(line).toContain(`  ${name} 15 09:12  `);
  });

  it.each([
    ['UTC', 'Oct 15 23:05'],
    ['America/New_York', 'Oct 15 19:05'],
    ['Asia/Kolkata', 'Oct 16 04:35'],
  ])(
    "dates a message in the player's own time, %s, whatever offset the server wrote",
    async (zone, shown) => {
      const { env } = mailEnv({
        timeZone: zone,
        answers: { ok: true, messages: [message({ deliveredAt: '2026-10-16T01:05:00+02:00' })] },
      });

      expect(linesOf(await mail.execute(env, [], NO_FLAGS), 'text')[0]).toContain(shown);
    },
  );

  it.each([
    ['10', 'Oct 10'],
    ['20', 'Oct 20'],
    ['30', 'Oct 30'],
  ])('keeps the 0 of day %s', async (day, shown) => {
    const { env } = mailEnv({
      answers: { ok: true, messages: [message({ deliveredAt: `2026-10-${day}T09:12:00Z` })] },
    });

    const [line] = linesOf(await mail.execute(env, [], NO_FLAGS), 'text');

    expect(line).toContain(`  ${shown} 09:12  `);
  });

  it('keeps the date one width early in a month and early in a day', async () => {
    const { env } = mailEnv({
      answers: { ok: true, messages: [message({ deliveredAt: '2026-10-05T08:03:00Z' })] },
    });

    expect(linesOf(await mail.execute(env, [], NO_FLAGS), 'text')).toEqual([
      'N    1  noreply@emailit.io  Oct  5 08:03  Welcome to emailit.io',
    ]);
  });

  it('cuts a line at 80 characters', async () => {
    const { env } = mailEnv({
      answers: { ok: true, messages: [message({ subject: 'x'.repeat(100) })] },
    });

    const [line] = linesOf(await mail.execute(env, [], NO_FLAGS), 'text');

    expect(line).toBe(`N    1  noreply@emailit.io  Oct 15 09:12  ${'x'.repeat(38)}`);
  });

  /** The column the date starts at on each line of a listing. */
  const dateColumns = (lines: readonly string[]) =>
    lines.map((line) => line.search(/[A-Z][a-z]{2} [ 0-9]\d \d\d:\d\d/));

  it('fits the sender column to the longest sender listed, every date in one column', async () => {
    const { env } = mailEnv({
      answers: {
        ok: true,
        messages: [
          message({ sender: 'a@emailit.io' }),
          message({ number: 2, sender: 'a.longer.name@emailit.io' }),
        ],
      },
    });

    const lines = linesOf(await mail.execute(env, [], NO_FLAGS), 'text');

    expect(lines).toEqual([
      'N    1  a@emailit.io              Oct 15 09:12  Welcome to emailit.io',
      'N    2  a.longer.name@emailit.io  Oct 15 09:12  Welcome to emailit.io',
    ]);
    expect(new Set(dateColumns(lines)).size).toBe(1);
  });

  it('keeps a sender of 30 characters whole', async () => {
    const sender = `${'s'.repeat(19)}@emailit.io`;
    const { env } = mailEnv({ answers: { ok: true, messages: [message({ sender })] } });

    const [line] = linesOf(await mail.execute(env, [], NO_FLAGS), 'text');

    expect(line).toBe(`N    1  ${sender}  Oct 15 09:12  Welcome to emailit.io`);
  });

  it('cuts a sender over 30 characters to 29 and an ellipsis, the dates still in line', async () => {
    const { env } = mailEnv({
      answers: {
        ok: true,
        messages: [
          message({ sender: `${'s'.repeat(20)}@emailit.io` }),
          message({ number: 2, sender: 'b@emailit.io' }),
        ],
      },
    });

    const lines = linesOf(await mail.execute(env, [], NO_FLAGS), 'text');

    expect(lines).toEqual([
      `N    1  ${'s'.repeat(20)}@emailit.…  Oct 15 09:12  Welcome to emailit.io`,
      `N    2  b@emailit.io${' '.repeat(18)}  Oct 15 09:12  Welcome to emailit.io`,
    ]);
    expect(new Set(dateColumns(lines)).size).toBe(1);
  });

  it('says so when the inbox is empty', async () => {
    const { env } = mailEnv({ answers: { ok: true, messages: [] } });

    const result = await mail.execute(env, [], NO_FLAGS);

    expect(linesOf(result, 'text')).toEqual(['No mail for neo@emailit.io']);
    expect(exitCodeOf(result)).toBe(0);
  });

  it('reads the address in any case as the one lowercase address', async () => {
    const { env, asked } = mailEnv({
      tree: boxWith({ aliceRc: mailrc('set from=Neo@EmailIt.IO', 'set password=s3cret') }),
    });

    await mail.execute(env, [], NO_FLAGS);

    expect(asked).toEqual([{ handle: 'neo', password: 's3cret' }]);
  });
});

describe('mail — ~/.mailrc as the player may write it', () => {
  it('skips blank lines and # comments, and takes the lines in either order', async () => {
    const { env, asked } = mailEnv({
      tree: boxWith({
        aliceRc: mailrc(
          '# saved by mail login',
          '',
          'set password=s3cret',
          'set from=neo@emailit.io',
        ),
      }),
    });

    await mail.execute(env, [], NO_FLAGS);

    expect(asked).toEqual([{ handle: 'neo', password: 's3cret' }]);
  });

  it('keeps a password to the end of its line, spaces and = included', async () => {
    const { env, asked } = mailEnv({
      tree: boxWith({ aliceRc: mailrc('set from=neo@emailit.io', 'set password=a b=c ') }),
    });

    await mail.execute(env, [], NO_FLAGS);

    expect(asked).toEqual([{ handle: 'neo', password: 'a b=c ' }]);
  });

  it.each([
    ['no password', mailrc('set from=neo@emailit.io')],
    ['no address', mailrc('set password=s3cret')],
    ['nothing', ''],
  ])('says the file holds no login when it has %s, asking nobody', async (_missing, content) => {
    const { env, asked } = mailEnv({ tree: boxWith({ aliceRc: content }) });

    const result = await mail.execute(env, [], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: ~/.mailrc has no login']);
    expect(exitCodeOf(result)).toBe(1);
    expect(asked).toEqual([]);
  });

  it('ignores a set line that has been commented out', async () => {
    const { env, asked } = mailEnv({
      tree: boxWith({
        aliceRc: mailrc(
          '#set password=old',
          'set from=neo@emailit.io',
          '#set from=trin@emailit.io',
        ),
      }),
    });

    const result = await mail.execute(env, [], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: ~/.mailrc has no login']);
    expect(asked).toEqual([]);
  });

  it('takes the domain alone for no address at all', async () => {
    const { env, asked } = mailEnv({
      tree: boxWith({ aliceRc: mailrc('set from=emailit.io', 'set password=s3cret') }),
    });

    const result = await mail.execute(env, [], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: emailit.io: unknown domain']);
    expect(asked).toEqual([]);
  });

  it('refuses an address at any other domain, asking nobody', async () => {
    const { env, asked } = mailEnv({
      tree: boxWith({ aliceRc: mailrc('set from=neo@gmail.com', 'set password=s3cret') }),
    });

    const result = await mail.execute(env, [], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: neo@gmail.com: unknown domain']);
    expect(asked).toEqual([]);
  });
});

describe('mail — when there is no inbox to list', () => {
  it('says the shell is not logged in when the user has no ~/.mailrc, asking nobody', async () => {
    const { env, asked } = mailEnv({ tree: boxWith({}) });

    const result = await mail.execute(env, [], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: not logged in — run mail login']);
    expect(exitCodeOf(result)).toBe(1);
    expect(asked).toEqual([]);
  });

  it('uses the ~/.mailrc of the user the shell stands as, and no other', async () => {
    const { env, asked } = mailEnv({
      userType: 'root',
      tree: boxWith({
        aliceRc: NEO_MAILRC,
        rootRc: mailrc('set from=trin@emailit.io', 'set password=follow'),
      }),
    });

    await mail.execute(env, [], NO_FLAGS);

    expect(asked).toEqual([{ handle: 'trin', password: 'follow' }]);
  });

  it('finds no login in a ~/.mailrc that is a directory', async () => {
    const withDirectory = buildDirectory({
      home: buildDirectory({
        alice: buildDirectory(
          { '.mailrc': buildDirectory({}, { owner: 'alice' }) },
          { owner: 'alice', perms: HOME_DIR },
        ),
      }),
    });
    const { env, asked } = mailEnv({ tree: withDirectory });

    const result = await mail.execute(env, [], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: ~/.mailrc has no login']);
    expect(asked).toEqual([]);
  });

  it('says it cannot read a ~/.mailrc the user has been shut out of', async () => {
    const lockedOut = buildDirectory({
      home: buildDirectory({
        alice: buildDirectory(
          {
            '.mailrc': buildFile(NEO_MAILRC, {
              owner: 'alice',
              perms: { read: ['root'], write: ['root'], execute: [] },
            }),
          },
          { owner: 'alice', perms: HOME_DIR },
        ),
      }),
    });
    const { env, asked } = mailEnv({ tree: lockedOut });

    const result = await mail.execute(env, [], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual([
      "mail: can't read '/home/alice/.mailrc': Permission denied",
    ]);
    expect(asked).toEqual([]);
  });

  it('says to wait when emailit.io is holding back guesses from this player', async () => {
    const { env } = mailEnv({ answers: { ok: false, error: 'throttled' } });

    const result = await mail.execute(env, [], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: too many failed logins, wait a minute']);
    expect(exitCodeOf(result)).toBe(1);
  });

  it('says the login failed when emailit.io turns the password down, naming the address', async () => {
    const { env } = mailEnv({ answers: { ok: false, error: 'login_failed' } });

    const result = await mail.execute(env, [], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: login failed for neo@emailit.io']);
    expect(exitCodeOf(result)).toBe(1);
  });

  it.each(['host_unreachable', 'network_error'] as const)(
    'says it cannot reach emailit.io when the inbox comes back %s',
    async (error) => {
      const { env } = mailEnv({ answers: { ok: false, error } });

      const result = await mail.execute(env, [], NO_FLAGS);

      expect(linesOf(result, 'error')).toEqual(['mail: cannot reach emailit.io']);
      expect(exitCodeOf(result)).toBe(1);
    },
  );

  it('says it cannot reach emailit.io from a box with no network, asking nobody', async () => {
    const { env, asked } = mailEnv({ connectivity: buildColdStartConnectivity(PLAYER_KEY) });

    const result = await mail.execute(env, [], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: cannot reach emailit.io']);
    expect(asked).toEqual([]);
  });

  it('prints its usage for a subcommand it does not have', async () => {
    const { env, asked } = mailEnv();

    const result = await mail.execute(env, ['fetch'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual([USAGE]);
    expect(asked).toEqual([]);
  });
});

describe('mail — where it can run', () => {
  it('comes with mailutils, which apt installs', () => {
    expect(mail.availability).toEqual({ kind: 'installed-package', packageName: 'mailutils' });
    expect(APT_PACKAGES.find((entry) => entry.name === 'mailutils')?.binaries).toEqual(['mail']);
  });
});

describe('mail read — one message, which emailit.io then marks read', () => {
  it('prints the headers, a blank line and the body as written', async () => {
    const { env } = mailEnv();

    const result = await mail.execute(env, ['read', '1'], NO_FLAGS);

    expect(linesOf(result, 'text')).toEqual([
      'From: noreply@emailit.io',
      'To: neo@emailit.io',
      'Date: Thu, 15 Oct 2026 09:12:03 +0000',
      'Subject: Welcome to emailit.io',
      '',
      'Welcome to emailit.io, neo.',
      '',
      'This mailbox is not read.',
    ]);
    expect(exitCodeOf(result)).toBe(0);
  });

  it('asks for the message by its number, with the login ~/.mailrc holds', async () => {
    const { env, opensAsked, asked } = mailEnv();

    await mail.execute(env, ['read', '12'], NO_FLAGS);

    expect(opensAsked).toEqual([
      { login: { handle: 'neo', password: 's3cret' }, number: 12, mark: true },
    ]);
    expect(asked).toEqual([]);
  });

  it.each([
    ['UTC', 'Mon, 05 Oct 2026 08:03:09 +0000'],
    ['Europe/Madrid', 'Mon, 05 Oct 2026 10:03:09 +0200'],
    ['America/New_York', 'Mon, 05 Oct 2026 04:03:09 -0400'],
    ['Asia/Kolkata', 'Mon, 05 Oct 2026 13:33:09 +0530'],
    ['Pacific/Kiritimati', 'Mon, 05 Oct 2026 22:03:09 +1400'],
    ['America/Los_Angeles', 'Mon, 05 Oct 2026 01:03:09 -0700'],
    ['Pacific/Pago_Pago', 'Sun, 04 Oct 2026 21:03:09 -1100'],
  ])("dates the message in the player's own time, %s, with a two-digit day", async (zone, date) => {
    const { env } = mailEnv({
      timeZone: zone,
      opens: { ok: true, message: opened({ deliveredAt: '2026-10-05T10:03:09+02:00' }) },
    });

    const lines = linesOf(await mail.execute(env, ['read', '1'], NO_FLAGS), 'text');

    expect(lines[2]).toBe(`Date: ${date}`);
  });

  it('prints a body with no closing newline whole', async () => {
    const { env } = mailEnv({ opens: { ok: true, message: opened({ body: 'one\ntwo' }) } });

    const lines = linesOf(await mail.execute(env, ['read', '1'], NO_FLAGS), 'text');

    expect(lines.slice(4)).toEqual(['', 'one', 'two']);
  });

  it('says there is no such message when the inbox holds none by that number', async () => {
    const { env } = mailEnv({ opens: { ok: false, error: 'no_message' } });

    const result = await mail.execute(env, ['read', '7'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: no message 7']);
    expect(exitCodeOf(result)).toBe(1);
  });

  it.each(['x', '0', '-1', '1.5', '01'])(
    'answers %s as a message the inbox does not hold, asking nobody',
    async (number) => {
      const { env, opensAsked } = mailEnv();

      const result = await mail.execute(env, ['read', number], NO_FLAGS);

      expect(linesOf(result, 'error')).toEqual([`mail: no message ${number}`]);
      expect(opensAsked).toEqual([]);
    },
  );

  it.each([[['read']], [['read', '1', '2']]])('prints its usage for %o', async (args) => {
    const { env, opensAsked } = mailEnv();

    const result = await mail.execute(env, args, NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual([USAGE]);
    expect(opensAsked).toEqual([]);
  });

  it('says to wait when emailit.io is holding back guesses from this player', async () => {
    const { env } = mailEnv({ opens: { ok: false, error: 'throttled' } });

    const result = await mail.execute(env, ['read', '1'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: too many failed logins, wait a minute']);
  });

  it('says the login failed when emailit.io turns the password down', async () => {
    const { env } = mailEnv({ opens: { ok: false, error: 'login_failed' } });

    const result = await mail.execute(env, ['read', '1'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: login failed for neo@emailit.io']);
  });

  it.each(['host_unreachable', 'network_error'] as const)(
    'says it cannot reach emailit.io when the message comes back %s',
    async (error) => {
      const { env } = mailEnv({ opens: { ok: false, error } });

      const result = await mail.execute(env, ['read', '1'], NO_FLAGS);

      expect(linesOf(result, 'error')).toEqual(['mail: cannot reach emailit.io']);
    },
  );

  it('asks nobody from a box with no network, or with no ~/.mailrc', async () => {
    const offline = mailEnv({ connectivity: buildColdStartConnectivity(PLAYER_KEY) });
    const loggedOut = mailEnv({ tree: boxWith({}) });

    expect(linesOf(await mail.execute(offline.env, ['read', '1'], NO_FLAGS), 'error')).toEqual([
      'mail: cannot reach emailit.io',
    ]);
    expect(linesOf(await mail.execute(loggedOut.env, ['read', '1'], NO_FLAGS), 'error')).toEqual([
      'mail: not logged in — run mail login',
    ]);
    expect([...offline.opensAsked, ...loggedOut.opensAsked]).toEqual([]);
  });
});

const ALICE_RC = '/home/alice/.mailrc';

describe('mail login — the login written to ~/.mailrc', () => {
  it('asks for the address, then the password unseen', async () => {
    const { env, prompted } = mailEnv({ tree: boxWith({}), typed: ['neo@emailit.io', 's3cret'] });

    await mail.execute(env, ['login'], NO_FLAGS);

    expect(prompted).toEqual([
      { message: 'Address: ', masked: false },
      { message: 'Password: ', masked: true },
    ]);
  });

  it('saves the address and password as set lines, and counts the new mail', async () => {
    const { env, treeAfter } = mailEnv({
      tree: boxWith({}),
      typed: ['neo@emailit.io', 's3cret'],
    });

    const result = await mail.execute(env, ['login'], NO_FLAGS);

    expect(linesOf(result, 'text')).toEqual(['You have 1 new message.']);
    expect(exitCodeOf(result)).toBe(0);
    expect(readAs(treeAfter(), 'user', ALICE_RC)).toEqual({ ok: true, content: NEO_MAILRC });
  });

  it('asks emailit.io before it writes anything, with what was typed', async () => {
    const { env, asked } = mailEnv({ tree: boxWith({}), typed: ['neo@emailit.io', 'a b=c'] });

    await mail.execute(env, ['login'], NO_FLAGS);

    expect(asked).toEqual([{ handle: 'neo', password: 'a b=c' }]);
  });

  it('leaves the file to its user and root, so a guest on the box cannot read it', async () => {
    const { env, treeAfter } = mailEnv({ tree: boxWith({}), typed: ['neo', 's3cret'] });

    await mail.execute(env, ['login'], NO_FLAGS);

    expect(readAs(treeAfter(), 'root', ALICE_RC).ok).toBe(true);
    expect(readAs(treeAfter(), 'guest', ALICE_RC)).toEqual({
      ok: false,
      error: 'permission_denied',
    });
    const saved = createFsView(treeAfter(), { userType: 'root' }).stat(asAbsPath(ALICE_RC));
    expect(saved?.owner).toBe('alice');
    expect(saved?.perms).toEqual({ read: ['root', 'user'], write: ['root', 'user'], execute: [] });
  });

  it("writes root's login to root's home, for root alone", async () => {
    const { env, treeAfter } = mailEnv({
      userType: 'root',
      tree: boxWith({}),
      typed: ['trin', 'follow'],
    });

    await mail.execute(env, ['login'], NO_FLAGS);

    expect(readAs(treeAfter(), 'root', '/root/.mailrc')).toEqual({
      ok: true,
      content: mailrc('set from=trin@emailit.io', 'set password=follow'),
    });
    expect(readAs(treeAfter(), 'user', '/root/.mailrc').ok).toBe(false);
  });

  it('takes a bare handle, in any case, as the lowercase address at emailit.io', async () => {
    const { env, asked, treeAfter } = mailEnv({ tree: boxWith({}), typed: [' Neo ', 's3cret'] });

    await mail.execute(env, ['login'], NO_FLAGS);

    expect(asked).toEqual([{ handle: 'neo', password: 's3cret' }]);
    expect(readAs(treeAfter(), 'user', ALICE_RC)).toEqual({ ok: true, content: NEO_MAILRC });
  });

  it.each([
    [[message(), message({ number: 2 })], 'You have 2 new messages.'],
    [[message({ read: true }), message({ number: 2, read: true })], 'You have no new messages.'],
    [[], 'You have no new messages.'],
  ])('counts only unread mail as new', async (messages, said) => {
    const { env } = mailEnv({
      tree: boxWith({}),
      typed: ['neo', 's3cret'],
      answers: { ok: true, messages },
    });

    expect(linesOf(await mail.execute(env, ['login'], NO_FLAGS), 'text')).toEqual([said]);
  });

  it('replaces a ~/.mailrc already there, telling the box the file is not new', async () => {
    const { env, treeAfter, writtenAsNew } = mailEnv({ typed: ['trin', 'follow'] });

    await mail.execute(env, ['login'], NO_FLAGS);

    expect(readAs(treeAfter(), 'user', ALICE_RC)).toEqual({
      ok: true,
      content: mailrc('set from=trin@emailit.io', 'set password=follow'),
    });
    expect(writtenAsNew).toEqual([false]);
  });

  it('tells the box a first ~/.mailrc is new', async () => {
    const { env, writtenAsNew } = mailEnv({ tree: boxWith({}), typed: ['neo', 's3cret'] });

    await mail.execute(env, ['login'], NO_FLAGS);

    expect(writtenAsNew).toEqual([true]);
  });

  it('refuses an address at another domain before asking for the password', async () => {
    const { env, prompted, asked, treeAfter } = mailEnv({
      tree: boxWith({}),
      typed: ['neo@gmail.com', 's3cret'],
    });

    const result = await mail.execute(env, ['login'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: neo@gmail.com: unknown domain']);
    expect(exitCodeOf(result)).toBe(1);
    expect(prompted).toHaveLength(1);
    expect(asked).toEqual([]);
    expect(readAs(treeAfter(), 'user', ALICE_RC).ok).toBe(false);
  });

  it('refuses an empty address before asking for the password', async () => {
    const { env, prompted, asked } = mailEnv({ tree: boxWith({}), typed: ['  ', 's3cret'] });

    const result = await mail.execute(env, ['login'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: no address given']);
    expect(prompted).toHaveLength(1);
    expect(asked).toEqual([]);
  });

  it('writes nothing, and says to wait, while emailit.io is holding back guesses', async () => {
    const { env, treeAfter } = mailEnv({
      tree: boxWith({}),
      typed: ['neo', 's3cret'],
      answers: { ok: false, error: 'throttled' },
    });

    const result = await mail.execute(env, ['login'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: too many failed logins, wait a minute']);
    expect(readAs(treeAfter(), 'user', ALICE_RC).ok).toBe(false);
  });

  it('writes nothing, and leaves a saved login as it was, when the login fails', async () => {
    const { env, treeAfter } = mailEnv({
      typed: ['trin', 'wrong'],
      answers: { ok: false, error: 'login_failed' },
    });

    const result = await mail.execute(env, ['login'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: login failed for trin@emailit.io']);
    expect(exitCodeOf(result)).toBe(1);
    expect(readAs(treeAfter(), 'user', ALICE_RC)).toEqual({ ok: true, content: NEO_MAILRC });
  });

  it.each(['host_unreachable', 'network_error'] as const)(
    'writes nothing when the inbox comes back %s',
    async (error) => {
      const { env, treeAfter } = mailEnv({
        tree: boxWith({}),
        typed: ['neo', 's3cret'],
        answers: { ok: false, error },
      });

      const result = await mail.execute(env, ['login'], NO_FLAGS);

      expect(linesOf(result, 'error')).toEqual(['mail: cannot reach emailit.io']);
      expect(readAs(treeAfter(), 'user', ALICE_RC).ok).toBe(false);
    },
  );

  it('asks nobody, and writes nothing, from a box with no network', async () => {
    const { env, asked, treeAfter } = mailEnv({
      tree: boxWith({}),
      typed: ['neo', 's3cret'],
      connectivity: buildColdStartConnectivity(PLAYER_KEY),
    });

    const result = await mail.execute(env, ['login'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: cannot reach emailit.io']);
    expect(asked).toEqual([]);
    expect(readAs(treeAfter(), 'user', ALICE_RC).ok).toBe(false);
  });

  it('asks nobody when the home cannot take the file, and leaves no login', async () => {
    const shutHome = buildDirectory({
      home: buildDirectory({
        alice: buildDirectory({}, { owner: 'root', perms: ROOT_DIR }),
      }),
    });
    const { env, asked } = mailEnv({ tree: shutHome, typed: ['neo', 's3cret'] });

    const result = await mail.execute(env, ['login'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual([
      `mail: can't create '${ALICE_RC}': Permission denied`,
    ]);
    expect(exitCodeOf(result)).toBe(1);
    expect(asked).toEqual([]);
  });

  it('says what the box said when it turns the write down, and claims no login', async () => {
    const { env } = mailEnv({ tree: boxWith({}), typed: ['neo', 's3cret'], refuses: 'write' });

    const result = await mail.execute(env, ['login'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual([`mail: can't create '${ALICE_RC}': I/O error`]);
    expect(linesOf(result, 'text')).toEqual([]);
  });

  it('prints its usage when given anything more', async () => {
    const { env, prompted } = mailEnv({ typed: ['neo', 's3cret'] });

    const result = await mail.execute(env, ['login', 'neo'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual([USAGE]);
    expect(prompted).toEqual([]);
  });
});

describe('mail logout — the login taken off the box', () => {
  it('deletes ~/.mailrc and says nothing', async () => {
    const { env, treeAfter } = mailEnv();

    const result = await mail.execute(env, ['logout'], NO_FLAGS);

    expect(result).toEqual({ kind: 'sync', lines: [], exitCode: 0 });
    expect(readAs(treeAfter(), 'user', ALICE_RC)).toEqual({ ok: false, error: 'not_found' });
  });

  it('asks emailit.io nothing: there is no session there to end', async () => {
    const { env, asked } = mailEnv();

    await mail.execute(env, ['logout'], NO_FLAGS);

    expect(asked).toEqual([]);
  });

  it('says so when the user has no ~/.mailrc', async () => {
    const { env } = mailEnv({ tree: boxWith({}) });

    const result = await mail.execute(env, ['logout'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: not logged in']);
    expect(exitCodeOf(result)).toBe(1);
  });

  it('says what the box said when it turns the removal down', async () => {
    const { env, treeAfter } = mailEnv({ refuses: 'remove' });

    const result = await mail.execute(env, ['logout'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual([`mail: can't remove '${ALICE_RC}': I/O error`]);
    expect(readAs(treeAfter(), 'user', ALICE_RC).ok).toBe(true);
  });

  it('prints its usage when given anything more', async () => {
    const { env, treeAfter } = mailEnv();

    const result = await mail.execute(env, ['logout', 'now'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual([USAGE]);
    expect(readAs(treeAfter(), 'user', ALICE_RC).ok).toBe(true);
  });
});

describe('mail send — a message written in nano, delivered to another inbox', () => {
  /** One character as a reader sees it, two UTF-16 units as JavaScript counts. */
  const EMOJI = String.fromCodePoint(0x1f600);

  it('opens the editor on an empty draft to the address, under the subject', async () => {
    const { env, composed } = mailEnv();

    await mail.execute(env, ['send', 'trin', 'hello', 'there'], NO_FLAGS);

    expect(composed).toEqual([{ to: 'trin@emailit.io', subject: 'hello there', content: '' }]);
  });

  it('sends the draft as last written, from the saved login, and says who it went to', async () => {
    const { env, sent } = mailEnv();

    const result = await mail.execute(env, ['send', 'trin', 'hello', 'there'], NO_FLAGS);

    expect(sent).toEqual([
      {
        login: { handle: 'neo', password: 's3cret' },
        mail: { to: 'trin', subject: 'hello there', body: 'meet me at the docks\n' },
      },
    ]);
    // Leaving the editor is what sends, so without this line a sent mail and a
    // write-out that has not gone yet look alike from the prompt.
    expect(result).toEqual({
      kind: 'sync',
      lines: [{ kind: 'text', content: 'Sent to trin@emailit.io.' }],
      exitCode: 0,
    });
  });

  it('takes a full address in any case as the same one', async () => {
    const { env, sent, composed } = mailEnv();

    await mail.execute(env, ['send', 'TRIN@emailit.io', 'hi'], NO_FLAGS);

    expect(composed[0]?.to).toBe('trin@emailit.io');
    expect(sent[0]?.mail.to).toBe('trin');
  });

  it.each([[['send']], [['send', 'trin']]])('prints the usage for %o', async (args) => {
    const { env, composed } = mailEnv();

    const result = await mail.execute(env, args, NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual([USAGE]);
    expect(composed).toEqual([]);
  });

  it.each([
    ['never written', null],
    ['written empty', ''],
    ['written blank', '  \n\n'],
  ])('cancels a draft %s, sending nothing', async (_label, drafted) => {
    const { env, sent } = mailEnv({ drafted });

    const result = await mail.execute(env, ['send', 'trin', 'hi'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: send cancelled']);
    expect(exitCodeOf(result)).toBe(1);
    expect(sent).toEqual([]);
  });

  it('refuses an address at another domain before the editor opens', async () => {
    const { env, composed, sent } = mailEnv();

    const result = await mail.execute(env, ['send', 'Bob@Gmail.com', 'hi'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: bob@gmail.com: unknown domain']);
    expect(composed).toEqual([]);
    expect(sent).toEqual([]);
  });

  it.each([
    [{ ok: false, error: 'no_mailbox' } as const, 'mail: trin@emailit.io: no such mailbox'],
    [{ ok: false, error: 'mailbox_full' } as const, 'mail: trin@emailit.io: mailbox full'],
    [{ ok: false, error: 'send_limited' } as const, 'mail: too many messages sent, wait an hour'],
    [{ ok: false, error: 'login_failed' } as const, 'mail: login failed for neo@emailit.io'],
    [{ ok: false, error: 'throttled' } as const, 'mail: too many failed logins, wait a minute'],
    [{ ok: false, error: 'host_unreachable' } as const, 'mail: cannot reach emailit.io'],
    [{ ok: false, error: 'network_error' } as const, 'mail: cannot reach emailit.io'],
  ])('says why a message did not go: %o', async (sends, said) => {
    const { env } = mailEnv({ sends });

    const result = await mail.execute(env, ['send', 'trin', 'hi'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual([said]);
    expect(exitCodeOf(result)).toBe(1);
  });

  it('refuses an 81-character subject before the editor opens', async () => {
    const { env, composed } = mailEnv();

    const result = await mail.execute(env, ['send', 'trin', 'x'.repeat(81)], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: subject too long']);
    expect(composed).toEqual([]);
  });

  it('counts the subject in characters, the space between its words included', async () => {
    const { env, composed } = mailEnv();
    const eighty = ['x'.repeat(39), EMOJI.repeat(40)];

    await mail.execute(env, ['send', 'trin', ...eighty], NO_FLAGS);

    expect(composed).toHaveLength(1);
  });

  it('refuses a body over 4,000 characters, sending nothing', async () => {
    const { env, sent } = mailEnv({ drafted: 'x'.repeat(4001) });

    const result = await mail.execute(env, ['send', 'trin', 'hi'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: message too long']);
    expect(sent).toEqual([]);
  });

  it('sends a body of 4,000 characters, an emoji counted as one', async () => {
    const { env, sent } = mailEnv({ drafted: EMOJI.repeat(4000) });

    await mail.execute(env, ['send', 'trin', 'hi'], NO_FLAGS);

    expect(sent).toHaveLength(1);
  });

  it.each([
    ['no login file', boxWith({}), 'mail: not logged in — run mail login'],
    ['a file with no login', boxWith({ aliceRc: '# nothing\n' }), 'mail: ~/.mailrc has no login'],
  ])('with %s, says so before the editor opens', async (_label, tree, said) => {
    const { env, composed } = mailEnv({ tree });

    const result = await mail.execute(env, ['send', 'trin', 'hi'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual([said]);
    expect(composed).toEqual([]);
  });

  it('with no network to ask from, says so before the editor opens', async () => {
    const { env, composed } = mailEnv({
      connectivity: buildColdStartConnectivity(PLAYER_KEY),
    });

    const result = await mail.execute(env, ['send', 'trin', 'hi'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: cannot reach emailit.io']);
    expect(composed).toEqual([]);
  });

  it('finds a bad address before a missing login, so neither costs a draft', async () => {
    const { env } = mailEnv({ tree: boxWith({}) });

    const result = await mail.execute(env, ['send', 'bob@gmail.com', 'hi'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: bob@gmail.com: unknown domain']);
  });
});

describe('mail reply — an answer to a message, its history quoted below', () => {
  const ORIGINAL = opened({
    number: 2,
    sender: 'trin@emailit.io',
    subject: 'hello there',
    body: 'meet me at the docks\n\n> are you in?\n',
  });

  it('opens the editor on an empty line above the original, every line of it quoted', async () => {
    const { env, composed } = mailEnv({ opens: { ok: true, message: ORIGINAL } });

    await mail.execute(env, ['reply', '2'], NO_FLAGS);

    expect(composed).toEqual([
      {
        to: 'trin@emailit.io',
        subject: 'Re: hello there',
        content: '\n> meet me at the docks\n> \n> > are you in?\n',
      },
    ]);
  });

  it('reads the original without marking it read', async () => {
    const { env, opensAsked } = mailEnv({ opens: { ok: true, message: ORIGINAL } });

    await mail.execute(env, ['reply', '2'], NO_FLAGS);

    expect(opensAsked).toEqual([
      { login: { handle: 'neo', password: 's3cret' }, number: 2, mark: false },
    ]);
  });

  it('sends the draft as last written to the sender, and says who it went to', async () => {
    const { env, sent } = mailEnv({ opens: { ok: true, message: ORIGINAL }, drafted: 'yes\n' });

    const result = await mail.execute(env, ['reply', '2'], NO_FLAGS);

    expect(sent).toEqual([
      {
        login: { handle: 'neo', password: 's3cret' },
        mail: { to: 'trin', subject: 'Re: hello there', body: 'yes\n' },
      },
    ]);
    expect(result).toEqual({
      kind: 'sync',
      lines: [{ kind: 'text', content: 'Sent to trin@emailit.io.' }],
      exitCode: 0,
    });
  });

  it('answers a reply under the same subject, never Re: Re:', async () => {
    const { env, composed } = mailEnv({
      opens: { ok: true, message: { ...ORIGINAL, subject: 'Re: hello there' } },
    });

    await mail.execute(env, ['reply', '2'], NO_FLAGS);

    expect(composed[0]?.subject).toBe('Re: hello there');
  });

  it('cuts the subject to 80 characters once Re: is in front of it', async () => {
    const { env, composed } = mailEnv({
      opens: { ok: true, message: { ...ORIGINAL, subject: 'x'.repeat(79) } },
    });

    await mail.execute(env, ['reply', '2'], NO_FLAGS);

    expect(composed[0]?.subject).toBe(`Re: ${'x'.repeat(76)}`);
  });

  it('cancels a draft never written, sending nothing', async () => {
    const { env, sent } = mailEnv({ opens: { ok: true, message: ORIGINAL }, drafted: null });

    const result = await mail.execute(env, ['reply', '2'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: reply cancelled']);
    expect(sent).toEqual([]);
  });

  it('bounces a reply to a system sender, naming it', async () => {
    const { env } = mailEnv({ sends: { ok: false, error: 'no_mailbox' } });

    const result = await mail.execute(env, ['reply', '1'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: noreply@emailit.io: no such mailbox']);
  });

  it('refuses a reply over 4,000 characters, sending nothing', async () => {
    const { env, sent } = mailEnv({ drafted: 'x'.repeat(4001) });

    const result = await mail.execute(env, ['reply', '1'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: message too long']);
    expect(sent).toEqual([]);
  });

  it('refuses to answer a sender at another domain, opening nothing', async () => {
    const { env, composed } = mailEnv({
      opens: { ok: true, message: { ...ORIGINAL, sender: 'bob@gmail.com' } },
    });

    const result = await mail.execute(env, ['reply', '2'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: bob@gmail.com: unknown domain']);
    expect(composed).toEqual([]);
  });

  it('says there is no such message without opening the editor', async () => {
    const { env, composed } = mailEnv({ opens: { ok: false, error: 'no_message' } });

    const result = await mail.execute(env, ['reply', '9'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: no message 9']);
    expect(composed).toEqual([]);
  });

  it('says a number that is no message number is no message, asking nobody', async () => {
    const { env, opensAsked } = mailEnv();

    const result = await mail.execute(env, ['reply', 'x'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: no message x']);
    expect(opensAsked).toEqual([]);
  });

  it.each([[['reply']], [['reply', '1', '2']]])('prints the usage for %o', async (args) => {
    const { env } = mailEnv();

    expect(linesOf(await mail.execute(env, args, NO_FLAGS), 'error')).toEqual([USAGE]);
  });

  it('with no login file, says so before asking for the original', async () => {
    const { env, opensAsked } = mailEnv({ tree: boxWith({}) });

    const result = await mail.execute(env, ['reply', '1'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: not logged in — run mail login']);
    expect(opensAsked).toEqual([]);
  });

  it.each([
    ['no network to ask from', { connectivity: buildColdStartConnectivity(PLAYER_KEY) }],
    ['emailit.io not answering', { opens: { ok: false, error: 'host_unreachable' } as const }],
  ])('with %s, says so before the editor opens', async (_label, options) => {
    const { env, composed } = mailEnv(options);

    const result = await mail.execute(env, ['reply', '1'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: cannot reach emailit.io']);
    expect(composed).toEqual([]);
  });
});

describe('mail delete — messages taken out of the inbox', () => {
  const NEO = { handle: 'neo', password: 's3cret' };

  /** An inbox holding messages by these numbers. */
  const holding = (...numbers: readonly number[]): InboxResult => ({
    ok: true,
    messages: numbers.map((number) => message({ number })),
  });

  const deletedNumbers = (deleted: readonly { readonly number: number }[]) =>
    deleted.map(({ number }) => number);

  it('asks emailit.io to delete the message by its number, and prints nothing', async () => {
    const { env, deleted, opensAsked } = mailEnv({ answers: holding(1, 2) });

    const result = await mail.execute(env, ['delete', '2'], NO_FLAGS);

    expect(deleted).toEqual([{ login: NEO, number: 2 }]);
    expect(opensAsked).toEqual([]);
    expect(result).toEqual({ kind: 'sync', lines: [], exitCode: 0 });
  });

  it('deletes several numbers and ranges at once, lowest first', async () => {
    const { env, deleted } = mailEnv({ answers: holding(1, 3, 5, 9, 10, 11, 12, 13) });

    const result = await mail.execute(env, ['delete', '10-12', '5', '3'], NO_FLAGS);

    expect(deletedNumbers(deleted)).toEqual([3, 5, 10, 11, 12]);
    expect(result).toEqual({ kind: 'sync', lines: [], exitCode: 0 });
  });

  it('takes from a range only the messages the inbox holds, a number gone leaving a gap', async () => {
    const { env, deleted } = mailEnv({ answers: holding(3, 5, 7) });

    await mail.execute(env, ['delete', '2-6'], NO_FLAGS);

    expect(deletedNumbers(deleted)).toEqual([3, 5]);
  });

  it('deletes a message named twice once', async () => {
    const { env, deleted } = mailEnv({ answers: holding(2, 3, 4) });

    await mail.execute(env, ['delete', '3', '3', '2-4', '4-4'], NO_FLAGS);

    expect(deletedNumbers(deleted)).toEqual([2, 3, 4]);
  });

  it('deletes nothing when one number names no message, and names it', async () => {
    const { env, deleted } = mailEnv({ answers: holding(3) });

    const result = await mail.execute(env, ['delete', '3', '99', '98'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: no message 99']);
    expect(exitCodeOf(result)).toBe(1);
    expect(deleted).toEqual([]);
  });

  it('deletes nothing when a range holds no message', async () => {
    const { env, deleted } = mailEnv({ answers: holding(3, 21) });

    const result = await mail.execute(env, ['delete', '3', '10-20'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: no message 10-20']);
    expect(deleted).toEqual([]);
  });

  it('says there is no such message when emailit.io no longer holds it', async () => {
    const { env } = mailEnv({ answers: holding(9), deletes: { ok: false, error: 'no_message' } });

    const result = await mail.execute(env, ['delete', '9'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: no message 9']);
    expect(exitCodeOf(result)).toBe(1);
  });

  it.each(['x', '0', '12-10', '10-', '-3', '0-2', '3-x', '1-2-3', '1.5'])(
    'says %s is no message, asking nobody and deleting nothing',
    async (typed) => {
      const { env, asked, deleted } = mailEnv({ answers: holding(1, 2, 3, 10, 11, 12) });

      const result = await mail.execute(env, ['delete', '1', typed, 'y'], NO_FLAGS);

      expect(linesOf(result, 'error')).toEqual([`mail: no message ${typed}`]);
      expect(asked).toEqual([]);
      expect(deleted).toEqual([]);
    },
  );

  it.each([
    [{ ok: false, error: 'login_failed' } as const, 'mail: login failed for neo@emailit.io'],
    [{ ok: false, error: 'throttled' } as const, 'mail: too many failed logins, wait a minute'],
    [{ ok: false, error: 'host_unreachable' } as const, 'mail: cannot reach emailit.io'],
  ])('says why nothing was deleted: %o', async (deletes, said) => {
    const { env } = mailEnv({ answers: holding(2), deletes });

    expect(linesOf(await mail.execute(env, ['delete', '2'], NO_FLAGS), 'error')).toEqual([said]);
  });

  it.each([
    [{ ok: false, error: 'login_failed' } as const, 'mail: login failed for neo@emailit.io'],
    [{ ok: false, error: 'throttled' } as const, 'mail: too many failed logins, wait a minute'],
  ])('deletes nothing when the inbox will not open: %o', async (answers, said) => {
    const { env, deleted } = mailEnv({ answers });

    const result = await mail.execute(env, ['delete', '2'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual([said]);
    expect(deleted).toEqual([]);
  });

  it('stops at the first delete emailit.io refuses', async () => {
    const { env, deleted } = mailEnv({
      answers: holding(2, 3),
      deletes: { ok: false, error: 'throttled' },
    });

    await mail.execute(env, ['delete', '2', '3'], NO_FLAGS);

    expect(deletedNumbers(deleted)).toEqual([2]);
  });

  it('with no login file or no network, asks nobody', async () => {
    const loggedOut = mailEnv({ tree: boxWith({}) });
    const offline = mailEnv({ connectivity: buildColdStartConnectivity(PLAYER_KEY) });

    const notLoggedIn = await mail.execute(loggedOut.env, ['delete', '2'], NO_FLAGS);
    const unreachable = await mail.execute(offline.env, ['delete', '2'], NO_FLAGS);

    expect(linesOf(notLoggedIn, 'error')).toEqual(['mail: not logged in — run mail login']);
    expect(linesOf(unreachable, 'error')).toEqual(['mail: cannot reach emailit.io']);
    expect([...loggedOut.deleted, ...offline.deleted]).toEqual([]);
    expect([...loggedOut.asked, ...offline.asked]).toEqual([]);
  });

  it('prints the usage with no number', async () => {
    const { env } = mailEnv();

    expect(linesOf(await mail.execute(env, ['delete'], NO_FLAGS), 'error')).toEqual([USAGE]);
  });
});

describe('mail passwd — a new password, saved where the old one was', () => {
  const N3WER_MAILRC = mailrc('set from=neo@emailit.io', 'set password=n3wer');

  it('asks for the old password, then the new one twice, all unseen', async () => {
    const { env, prompted } = mailEnv({ typed: ['s3cret', 'n3wer', 'n3wer'] });

    await mail.execute(env, ['passwd'], NO_FLAGS);

    expect(prompted).toEqual([
      { message: 'Old password: ', masked: true },
      { message: 'New password: ', masked: true },
      { message: 'Retype new password: ', masked: true },
    ]);
  });

  it('changes it with the old password typed, prints nothing, and saves the new one', async () => {
    const { env, changed, treeAfter, writtenAsNew } = mailEnv({
      typed: ['s3cret', 'n3wer', 'n3wer'],
    });

    const result = await mail.execute(env, ['passwd'], NO_FLAGS);

    expect(changed).toEqual([
      { login: { handle: 'neo', password: 's3cret' }, newPassword: 'n3wer' },
    ]);
    expect(linesOf(result, 'text')).toEqual([]);
    expect(linesOf(result, 'error')).toEqual([]);
    expect(exitCodeOf(result)).toBe(0);
    expect(readAs(treeAfter(), 'user', ALICE_RC)).toEqual({ ok: true, content: N3WER_MAILRC });
    expect(writtenAsNew).toEqual([false]);
  });

  it('proves the old password typed, not the one the file holds', async () => {
    const { env, changed } = mailEnv({ typed: ['guess', 'n3wer', 'n3wer'] });

    await mail.execute(env, ['passwd'], NO_FLAGS);

    expect(changed).toEqual([
      { login: { handle: 'neo', password: 'guess' }, newPassword: 'n3wer' },
    ]);
  });

  it('leaves the saved file to its user and root', async () => {
    const { env, treeAfter } = mailEnv({ typed: ['s3cret', 'n3wer', 'n3wer'] });

    await mail.execute(env, ['passwd'], NO_FLAGS);

    expect(readAs(treeAfter(), 'guest', ALICE_RC)).toEqual({
      ok: false,
      error: 'permission_denied',
    });
    const saved = createFsView(treeAfter(), { userType: 'root' }).stat(asAbsPath(ALICE_RC));
    expect(saved?.owner).toBe('alice');
    expect(saved?.perms).toEqual({ read: ['root', 'user'], write: ['root', 'user'], execute: [] });
  });

  it('rewrites a hand-written file as mail login writes one', async () => {
    const { env, treeAfter } = mailEnv({
      tree: boxWith({
        aliceRc: mailrc('# mine', 'set password=s3cret', 'set from=Neo@emailit.io'),
      }),
      typed: ['s3cret', 'n3wer', 'n3wer'],
    });

    await mail.execute(env, ['passwd'], NO_FLAGS);

    expect(readAs(treeAfter(), 'user', ALICE_RC)).toEqual({ ok: true, content: N3WER_MAILRC });
  });

  it('refuses a new password retyped differently, asking nobody and saving nothing', async () => {
    const { env, changed, treeAfter } = mailEnv({ typed: ['s3cret', 'n3wer', 'n3wr'] });

    const result = await mail.execute(env, ['passwd'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: passwords do not match']);
    expect(exitCodeOf(result)).toBe(1);
    expect(changed).toEqual([]);
    expect(readAs(treeAfter(), 'user', ALICE_RC)).toEqual({ ok: true, content: NEO_MAILRC });
  });

  it('refuses a new password shorter than a sign-up takes, asking nobody', async () => {
    const { env, changed } = mailEnv({ typed: ['s3cret', 'abc', 'abc'] });

    const result = await mail.execute(env, ['passwd'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: password must be at least 4 characters']);
    expect(changed).toEqual([]);
  });

  it('takes a new password of 4 characters', async () => {
    const { env, changed } = mailEnv({ typed: ['s3cret', 'abcd', 'abcd'] });

    await mail.execute(env, ['passwd'], NO_FLAGS);

    expect(changed).toHaveLength(1);
  });

  it.each([
    ['login_failed', 'mail: login failed for neo@emailit.io'],
    ['throttled', 'mail: too many failed logins, wait a minute'],
    ['host_unreachable', 'mail: cannot reach emailit.io'],
    ['network_error', 'mail: cannot reach emailit.io'],
  ] as const)('says so, and saves nothing, when the change comes back %s', async (error, said) => {
    const { env, treeAfter } = mailEnv({
      typed: ['guess', 'n3wer', 'n3wer'],
      passwds: { ok: false, error },
    });

    const result = await mail.execute(env, ['passwd'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual([said]);
    expect(exitCodeOf(result)).toBe(1);
    expect(readAs(treeAfter(), 'user', ALICE_RC)).toEqual({ ok: true, content: NEO_MAILRC });
  });

  it.each([
    ['no ~/.mailrc', boxWith({}), 'mail: not logged in — run mail login'],
    [
      'one with no login',
      boxWith({ aliceRc: mailrc('set from=neo@emailit.io') }),
      'mail: ~/.mailrc has no login',
    ],
    [
      'one at another domain',
      boxWith({ aliceRc: mailrc('set from=neo@gmail.com', 'set password=s3cret') }),
      'mail: neo@gmail.com: unknown domain',
    ],
  ])('says so before asking anything, given %s', async (_label, tree, said) => {
    const { env, prompted, changed } = mailEnv({ tree, typed: ['s3cret', 'n3wer', 'n3wer'] });

    const result = await mail.execute(env, ['passwd'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual([said]);
    expect(prompted).toEqual([]);
    expect(changed).toEqual([]);
  });

  it('asks nothing when the file cannot be saved again, so no password is changed', async () => {
    const readOnly = buildDirectory({
      home: buildDirectory({
        alice: buildDirectory(
          {
            '.mailrc': buildFile(NEO_MAILRC, {
              owner: 'alice',
              perms: { read: ['user', 'root'], write: ['root'], execute: [] },
            }),
          },
          { owner: 'alice', perms: HOME_DIR },
        ),
      }),
    });
    const { env, prompted, changed } = mailEnv({
      tree: readOnly,
      typed: ['s3cret', 'n3wer', 'n3wer'],
    });

    const result = await mail.execute(env, ['passwd'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual([
      `mail: can't write '${ALICE_RC}': Permission denied`,
    ]);
    expect(prompted).toEqual([]);
    expect(changed).toEqual([]);
  });

  it('asks nothing from a box with no network', async () => {
    const { env, prompted, changed } = mailEnv({
      typed: ['s3cret', 'n3wer', 'n3wer'],
      connectivity: buildColdStartConnectivity(PLAYER_KEY),
    });

    const result = await mail.execute(env, ['passwd'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: cannot reach emailit.io']);
    expect(prompted).toEqual([]);
    expect(changed).toEqual([]);
  });

  it('says the password changed when the box then turns the file down', async () => {
    const { env } = mailEnv({ typed: ['s3cret', 'n3wer', 'n3wer'], refuses: 'write' });

    const result = await mail.execute(env, ['passwd'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual([
      `mail: password changed, but can't write '${ALICE_RC}': I/O error`,
    ]);
    expect(exitCodeOf(result)).toBe(1);
  });

  it('prints its usage when given anything more', async () => {
    const { env, prompted } = mailEnv({ typed: ['s3cret', 'n3wer', 'n3wer'] });

    const result = await mail.execute(env, ['passwd', 'n3wer'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual([USAGE]);
    expect(prompted).toEqual([]);
  });
});

describe('mail — what the terminal is told it has shown', () => {
  it('tells it the address listed and the highest number in the list', async () => {
    const { env, seen } = mailEnv({
      answers: { ok: true, messages: [message({ number: 3 }), message({ number: 7 })] },
    });

    await mail.execute(env, [], NO_FLAGS);

    expect(seen).toEqual([['neo@emailit.io', 7]]);
  });

  it('tells it an empty inbox was shown, as nothing', async () => {
    const { env, seen } = mailEnv({ answers: { ok: true, messages: [] } });

    await mail.execute(env, [], NO_FLAGS);

    expect(seen).toEqual([['neo@emailit.io', 0]]);
  });

  it('tells it nothing when no list came back', async () => {
    const { env, seen } = mailEnv({ answers: { ok: false, error: 'login_failed' } });

    await mail.execute(env, [], NO_FLAGS);

    expect(seen).toEqual([]);
  });

  it('tells it what login counted, since the count was the news', async () => {
    const { env, seen } = mailEnv({
      tree: boxWith({}),
      typed: ['Neo', 's3cret'],
      answers: { ok: true, messages: [message(), message({ number: 4 })] },
    });

    await mail.execute(env, ['login'], NO_FLAGS);

    expect(seen).toEqual([['neo@emailit.io', 4]]);
  });

  it('tells it nothing when a login fails', async () => {
    const { env, seen } = mailEnv({
      tree: boxWith({}),
      typed: ['neo', 'wrong'],
      answers: { ok: false, error: 'login_failed' },
    });

    await mail.execute(env, ['login'], NO_FLAGS);

    expect(seen).toEqual([]);
  });

  it('tells it the message read, which is not news once it has been read', async () => {
    const { env, seen } = mailEnv({ opens: { ok: true, message: opened({ number: 6 }) } });

    await mail.execute(env, ['read', '6'], NO_FLAGS);

    expect(seen).toEqual([['neo@emailit.io', 6]]);
  });

  it('tells it nothing when the message will not open', async () => {
    const { env, seen } = mailEnv({ opens: { ok: false, error: 'no_message' } });

    await mail.execute(env, ['read', '6'], NO_FLAGS);

    expect(seen).toEqual([]);
  });

  it('tells it nothing for a file saved, which reads no message', async () => {
    const { env, seen } = mailEnv({
      opens: { ok: true, message: opened({ attachment: { name: 'a.txt', content: 'a' } }) },
    });

    await mail.execute(env, ['save', '1', '/tmp/a.txt'], NO_FLAGS);

    expect(seen).toEqual([]);
  });
});

describe('markSeen — a mark raised by what the terminal showed', () => {
  const NOTHING_WATCHED: MailWatch = { marks: new Map(), stale: new Set() };

  it('marks an address not watched yet at the highest number shown', () => {
    expect(markSeen(NOTHING_WATCHED, 'neo@emailit.io', 3).marks).toEqual(
      new Map([['neo@emailit.io', 3]]),
    );
  });

  it('never lowers a mark, since a number is never given out twice', () => {
    const watched: MailWatch = { marks: new Map([['neo@emailit.io', 5]]), stale: new Set() };

    expect(markSeen(watched, 'neo@emailit.io', 3)).toEqual(watched);
  });

  it('leaves the other addresses and the stale files as they were', () => {
    const watched: MailWatch = {
      marks: new Map([['trin@emailit.io', 9]]),
      stale: new Set([NEO_MAILRC]),
    };

    expect(markSeen(watched, 'neo@emailit.io', 2)).toEqual({
      marks: new Map([
        ['trin@emailit.io', 9],
        ['neo@emailit.io', 2],
      ]),
      stale: new Set([NEO_MAILRC]),
    });
  });

  it('keeps a message already listed from being announced', async () => {
    const { env } = mailEnv({
      tree: boxWith({ aliceRc: NEO_MAILRC, mailRunBy: ['root', 'user', 'guest'] }),
      answers: { ok: true, messages: [message(), message({ number: 2 })] },
    });

    const checked = await checkMail(env, markSeen(NOTHING_WATCHED, 'neo@emailit.io', 2));

    expect(checked.lines).toEqual([]);
  });
});

describe('checkMail — mail run quietly, for the new-mail notice', () => {
  const EVERYONE: UserType[] = ['root', 'user', 'guest'];
  const NOTHING_WATCHED: MailWatch = { marks: new Map(), stale: new Set() };
  const NOTICE = { kind: 'text', content: 'You have new mail.' };

  const watchedAt = (mark: number): MailWatch => ({
    marks: new Map([['neo@emailit.io', mark]]),
    stale: new Set(),
  });

  const installed = (aliceRc: string = NEO_MAILRC) => boxWith({ aliceRc, mailRunBy: EVERYONE });

  const inboxOf = (...messages: readonly InboxMessage[]): InboxResult => ({ ok: true, messages });

  it('announces unread mail the first time it watches an address, and marks the highest', async () => {
    const { env } = mailEnv({
      tree: installed(),
      answers: inboxOf(message({ read: true }), message({ number: 2 })),
    });

    expect(await checkMail(env, NOTHING_WATCHED)).toEqual({
      lines: [NOTICE],
      watch: watchedAt(2),
    });
  });

  it('says nothing the first time when every message is read, but still marks the highest', async () => {
    const { env } = mailEnv({
      tree: installed(),
      answers: inboxOf(message({ read: true }), message({ number: 3, read: true })),
    });

    expect(await checkMail(env, NOTHING_WATCHED)).toEqual({ lines: [], watch: watchedAt(3) });
  });

  it('marks an empty inbox at nothing, so its first message is news', async () => {
    const { env } = mailEnv({ tree: installed(), answers: inboxOf() });

    expect(await checkMail(env, NOTHING_WATCHED)).toEqual({ lines: [], watch: watchedAt(0) });
  });

  it('announces a message numbered above the mark once, for however many came', async () => {
    const { env } = mailEnv({
      tree: installed(),
      answers: inboxOf(message({ read: true }), message({ number: 3 }), message({ number: 4 })),
    });

    expect(await checkMail(env, watchedAt(2))).toEqual({ lines: [NOTICE], watch: watchedAt(4) });
  });

  it('says nothing of unread mail at or below the mark, which was already announced', async () => {
    const { env } = mailEnv({
      tree: installed(),
      answers: inboxOf(message(), message({ number: 2 })),
    });

    expect(await checkMail(env, watchedAt(2))).toEqual({ lines: [], watch: watchedAt(2) });
  });

  it('says nothing of a message above the mark that has already been read', async () => {
    const { env } = mailEnv({
      tree: installed(),
      answers: inboxOf(message({ read: true }), message({ number: 3, read: true })),
    });

    expect(await checkMail(env, watchedAt(1))).toEqual({ lines: [], watch: watchedAt(3) });
  });

  it('announces an unread message above the mark beside one already read', async () => {
    const { env } = mailEnv({
      tree: installed(),
      answers: inboxOf(message({ number: 3 }), message({ number: 4, read: true })),
    });

    expect(await checkMail(env, watchedAt(2))).toEqual({ lines: [NOTICE], watch: watchedAt(4) });
  });

  it('keeps the mark where it was when deletes leave the inbox lower', async () => {
    const { env } = mailEnv({ tree: installed(), answers: inboxOf(message({ number: 3 })) });

    expect(await checkMail(env, watchedAt(5))).toEqual({ lines: [], watch: watchedAt(5) });
  });

  it('keeps one mark per address, so an address not watched yet starts afresh', async () => {
    const { env } = mailEnv({ tree: installed(), answers: inboxOf(message()) });
    const elsewhere: MailWatch = {
      marks: new Map([['trin@emailit.io', 9]]),
      stale: new Set(),
    };

    expect(await checkMail(env, elsewhere)).toEqual({
      lines: [NOTICE],
      watch: {
        marks: new Map([
          ['trin@emailit.io', 9],
          ['neo@emailit.io', 1],
        ]),
        stale: new Set(),
      },
    });
  });

  it('asks with the login the current user saved', async () => {
    const { env, asked } = mailEnv({ tree: installed() });

    await checkMail(env, NOTHING_WATCHED);

    expect(asked).toEqual([{ handle: 'neo', password: 's3cret' }]);
  });

  it('says once that a saved login failed, and remembers the file that failed', async () => {
    const { env } = mailEnv({
      tree: installed(),
      answers: { ok: false, error: 'login_failed' },
    });

    expect(await checkMail(env, watchedAt(2))).toEqual({
      lines: [{ kind: 'error', content: 'mail: login failed for neo@emailit.io' }],
      watch: { marks: new Map([['neo@emailit.io', 2]]), stale: new Set([NEO_MAILRC]) },
    });
  });

  it('asks nothing with a file that failed, so it never spends another guess', async () => {
    const { env, asked } = mailEnv({ tree: installed() });
    const failed: MailWatch = { marks: new Map(), stale: new Set([NEO_MAILRC]) };

    expect(await checkMail(env, failed)).toEqual({ lines: [], watch: failed });
    expect(asked).toEqual([]);
  });

  it('asks again once the file that failed has changed', async () => {
    const mended = mailrc('set from=neo@emailit.io', 'set password=n3wer');
    const { env, asked } = mailEnv({ tree: installed(mended), answers: inboxOf(message()) });
    const failed: MailWatch = { marks: new Map(), stale: new Set([NEO_MAILRC]) };

    const checked = await checkMail(env, failed);

    expect(asked).toEqual([{ handle: 'neo', password: 'n3wer' }]);
    expect(checked.lines).toEqual([NOTICE]);
  });

  it.each([
    ['mailutils is not installed', boxWith({ aliceRc: NEO_MAILRC })],
    ['mail may not be run by the user', boxWith({ aliceRc: NEO_MAILRC, mailRunBy: ['root'] })],
    ['there is no ~/.mailrc', boxWith({ mailRunBy: EVERYONE })],
    ['~/.mailrc holds no login', installed(mailrc('set from=neo@emailit.io'))],
    [
      '~/.mailrc names another domain',
      installed(mailrc('set from=neo@gmail.com', 'set password=s3cret')),
    ],
  ])('asks nothing and says nothing when %s', async (_label, tree) => {
    const { env, asked } = mailEnv({ tree });

    expect(await checkMail(env, watchedAt(2))).toEqual({ lines: [], watch: watchedAt(2) });
    expect(asked).toEqual([]);
  });

  it('asks nothing for a ~/.mailrc the user cannot read', async () => {
    const { env, asked } = mailEnv({
      userType: 'guest',
      tree: boxWith({ aliceRc: NEO_MAILRC, mailRunBy: EVERYONE }),
    });

    expect((await checkMail(env, NOTHING_WATCHED)).lines).toEqual([]);
    expect(asked).toEqual([]);
  });

  it('asks nothing from a box with no network', async () => {
    const { env, asked } = mailEnv({
      tree: installed(),
      connectivity: buildColdStartConnectivity(PLAYER_KEY),
    });

    expect(await checkMail(env, watchedAt(2))).toEqual({ lines: [], watch: watchedAt(2) });
    expect(asked).toEqual([]);
  });

  it.each(['throttled', 'host_unreachable', 'network_error'] as const)(
    'says nothing, and forgets nothing, when the inbox comes back %s',
    async (error) => {
      const { env } = mailEnv({ tree: installed(), answers: { ok: false, error } });

      expect(await checkMail(env, watchedAt(2))).toEqual({ lines: [], watch: watchedAt(2) });
    },
  );
});

describe('mail from a script', () => {
  const scriptOn = (env: CommandEnv) =>
    buildCommandContext(env, new Map([[mail.name, mail]]), () => undefined);

  it('hands the list back to the script', async () => {
    const { env } = mailEnv();

    const listed = await scriptOn(env).mail();

    expect([...listed]).toEqual([
      'N    1  noreply@emailit.io  Oct 15 09:12  Welcome to emailit.io',
    ]);
    expect(listed.exitCode).toBe(0);
  });

  it('hands a message back to the script, and has it marked read like a typed one', async () => {
    const { env, opensAsked } = mailEnv();

    const read = await scriptOn(env).mail('read', 1);

    expect([...read].slice(0, 1)).toEqual(['From: noreply@emailit.io']);
    expect(opensAsked).toEqual([
      { login: { handle: 'neo', password: 's3cret' }, number: 1, mark: true },
    ]);
  });

  it('sends with the body as the last argument, never opening the editor', async () => {
    const { env, sent, composed } = mailEnv();

    const result = await scriptOn(env).mail('send', 'trin', 'hello there', 'meet me\n');

    expect(sent).toEqual([
      {
        login: { handle: 'neo', password: 's3cret' },
        mail: { to: 'trin', subject: 'hello there', body: 'meet me\n' },
      },
    ]);
    expect(composed).toEqual([]);
    expect([...result]).toEqual(['Sent to trin@emailit.io.']);
    expect(result.exitCode).toBe(0);
  });

  it('replies with the given text above the quoted original', async () => {
    const { env, sent, opensAsked } = mailEnv({
      opens: { ok: true, message: opened({ number: 2, sender: 'trin@emailit.io', body: 'hi\n' }) },
    });

    await scriptOn(env).mail('reply', 2, 'thanks');

    expect(sent[0]?.mail).toEqual({
      to: 'trin',
      subject: 'Re: Welcome to emailit.io',
      body: 'thanks\n> hi\n',
    });
    expect(opensAsked[0]?.mark).toBe(false);
  });

  it.each([
    [['send', 'trin', 'hi']],
    [['send', 'trin', 'hi', 'body', 'more']],
    [['reply', '2']],
    [['reply', '2', 'thanks', 'more']],
  ])('fails %o, which leaves out the body or adds to it, with the usage', async (args) => {
    const { env, sent, opensAsked } = mailEnv();
    const emitted: string[] = [];
    const script = buildCommandContext(env, new Map([[mail.name, mail]]), (line) => {
      emitted.push(line.content);
    });

    const result = await script.mail(...args);

    expect(result.exitCode).toBe(1);
    expect(emitted).toEqual([USAGE]);
    expect(sent).toEqual([]);
    expect(opensAsked).toEqual([]);
  });

  it('cancels a script whose body is empty, as a typed one is', async () => {
    const { env, sent } = mailEnv();

    const result = await scriptOn(env).mail('send', 'trin', 'hi', '');

    expect(result.exitCode).toBe(1);
    expect(sent).toEqual([]);
  });

  it('holds a script to the limits a typed send is held to', async () => {
    const { env, sent } = mailEnv();

    const subject = await scriptOn(env).mail('send', 'trin', 'x'.repeat(81), 'body');
    const body = await scriptOn(env).mail('send', 'trin', 'hi', 'x'.repeat(4001));

    expect([subject.exitCode, body.exitCode]).toEqual([1, 1]);
    expect(sent).toEqual([]);
  });

  it('sends from a script on a shell with no terminal, since it asks nobody', async () => {
    const { env, sent } = mailEnv({ sessionKind: 'nc' });

    await scriptOn(env).mail('send', 'trin', 'hi', 'body');

    expect(sent).toHaveLength(1);
  });

  it('never logs in from a script, so a script can never guess a password', async () => {
    const { env, prompted, asked } = mailEnv({ tree: boxWith({}), typed: ['neo', 's3cret'] });

    await expect(scriptOn(env).mail('login')).rejects.toThrow('mail: login is interactive');
    expect(prompted).toEqual([]);
    expect(asked).toEqual([]);
  });

  it('never changes a password from a script', async () => {
    const { env, prompted, changed } = mailEnv({ typed: ['s3cret', 'n3wer', 'n3wer'] });

    await expect(scriptOn(env).mail('passwd')).rejects.toThrow('mail: passwd is interactive');
    expect(prompted).toEqual([]);
    expect(changed).toEqual([]);
  });

  it('never logs out from a script', async () => {
    const { env, treeAfter } = mailEnv();

    await expect(scriptOn(env).mail('logout')).rejects.toThrow('mail: logout is interactive');
    expect(readAs(treeAfter(), 'user', ALICE_RC).ok).toBe(true);
  });
});

describe('mail on a shell with no terminal behind it', () => {
  it('cannot log in, because the password prompt has nobody to ask', () => {
    expect(mail.withoutTty).toBeTypeOf('function');
    const needsTerminal = mail.withoutTty as Exclude<typeof mail.withoutTty, string | undefined>;

    expect(needsTerminal(['login'], NO_FLAGS)).toBe('mail: login needs a terminal');
  });

  it('cannot change a password, because its prompts have nobody to ask', () => {
    const needsTerminal = mail.withoutTty as Exclude<typeof mail.withoutTty, string | undefined>;

    expect(needsTerminal(['passwd'], NO_FLAGS)).toBe('mail: passwd needs a terminal');
  });

  it.each([[['send', 'trin', 'hi']], [['reply', '1']]])(
    'cannot %o typed at the prompt, because nano needs a terminal to draw on',
    async (args) => {
      const { env, composed, sent } = mailEnv({ sessionKind: 'nc' });

      const result = await mail.execute(env, args, NO_FLAGS);

      expect(linesOf(result, 'error')).toEqual([`mail: ${args[0]} needs a terminal`]);
      expect(composed).toEqual([]);
      expect(sent).toEqual([]);
    },
  );

  it('deletes typed at the prompt, which asks nothing', async () => {
    const { env, deleted } = mailEnv({ sessionKind: 'nc' });

    await mail.execute(env, ['delete', '1'], NO_FLAGS);

    expect(deleted).toHaveLength(1);
  });

  it.each([[[]], [['read', '1']], [['logout']]])('still runs %o, which asks nothing', (args) => {
    const needsTerminal = mail.withoutTty as Exclude<typeof mail.withoutTty, string | undefined>;

    expect(needsTerminal(args, NO_FLAGS)).toBeUndefined();
  });
});

describe('mail — what the manual promises', () => {
  it('names the forms the usage line names', () => {
    expect(mail.manual?.synopsis).toBe(
      'mail [read <n>] | send <to> <subject> [-A <file>] | reply <n> [-A <file>] | delete <n>... | save <n> [path] | passwd | login | logout',
    );
  });

  it('offers the subcommands mail has, for completion after `mail `', () => {
    expect(mail.manual?.arguments?.[0]?.values).toEqual([
      'read',
      'send',
      'reply',
      'delete',
      'save',
      'passwd',
      'login',
      'logout',
    ]);
  });

  it('says that a sent message is confirmed by who it went to', () => {
    expect(mail.manual?.description).toContain(
      'Ctrl-X sends it as it was last written out, and mail prints who it went to.',
    );
  });

  it('says how a file goes with a message, and how one that came is saved', () => {
    const description = mail.manual?.description ?? '';

    expect(description).toContain(
      'send and reply take -A and a file to carry that file with the message',
    );
    expect(description).toContain('up to 8,000 bytes');
    expect(description).toContain(
      'save writes the file a message carries where you stand, under its own name',
    );
  });

  it('says the login is the file, kept in plain text, and readable by whoever can read it', () => {
    const description = mail.manual?.description ?? '';

    expect(description).toContain(
      'login asks for an address and a password and saves them, in plain text, to ~/.mailrc',
    );
    expect(description).toContain('whoever can read that file can read the mail');
    expect(description).toContain('logout deletes ~/.mailrc');
  });

  it('says how a message is written and sent, and what it costs to get wrong', () => {
    const description = mail.manual?.description ?? '';

    expect(description).toContain(
      'Ctrl-O writes the draft out, and Ctrl-X sends it as it was last written out',
    );
    expect(description).toContain('the draft is lost: there is no Sent folder');
    expect(description).toContain(
      'A subject may be 80 characters, a body 4,000, and you may send 20 messages an hour, ' +
        'bounces included',
    );
    expect(description).toContain('replying does not mark it read');
    expect(description).toContain('A deleted number is never used again');
  });

  it('says delete takes numbers and ranges, and deletes nothing for one that names none', () => {
    const description = mail.manual?.description ?? '';

    expect(description).toContain('by number or by range (delete 3 5 10-12)');
    expect(description).toContain('If a number or a range names no message, nothing is deleted');
  });

  it("dates mail in the player's own time, and says what save wrote", () => {
    const description = mail.manual?.description ?? '';

    expect(description).toContain('when it was delivered (in your own time');
    expect(description).not.toContain('UTC');
    expect(description).toContain('says the path, the lines and the bytes it wrote');
  });

  it('says what works from a script, and how a script sends', () => {
    const description = mail.manual?.description ?? '';

    expect(description).toContain(
      "send and reply take the body as their last argument: mail('send', 'trin', 'hi', 'body')",
    );
    expect(description).toContain('login, passwd and logout do not work from a script');
  });

  it('says passwd takes the account from every other holder of the old password', () => {
    const description = mail.manual?.description ?? '';

    expect(description).toContain(
      'passwd asks for the old password and the new one twice, changes it at emailit.io and ' +
        'saves the new one to ~/.mailrc',
    );
    expect(description).toContain('every other copy of the old password stops working at once');
  });

  it('says how new mail is announced, and when a saved login has stopped working', () => {
    const description = mail.manual?.description ?? '';

    expect(description).toContain(
      'While the terminal is on screen it checks for new mail every minute',
    );
    expect(description).toContain('"You have new mail."');
    expect(description).toContain('only where mail itself would work');
    expect(description).toContain('says once that the login failed, and stops asking with it');
  });

  it('ends by naming the forum the same login signs posts on', () => {
    expect(mail.manual?.description ?? '').toMatch(
      / The same login signs your posts on talkit\.io, the valley's forum\.$/,
    );
  });

  it('shows examples that each run as a mail with a saved login runs them', async () => {
    const shown = (mail.manual?.examples ?? [])
      .map((example) => example.command.split(' '))
      .filter(([command]) => command === 'mail');
    expect(shown.map(([, subcommand]) => subcommand ?? '')).toEqual([
      'login',
      '',
      'read',
      'send',
      'reply',
      'delete',
      'passwd',
      'logout',
    ]);

    for (const [, ...args] of shown) {
      const { env } = mailEnv({ typed: ['neo', 's3cret', 's3cret'] });

      const result = await mail.execute(env, args, NO_FLAGS);

      expect(exitCodeOf(result), args.join(' ')).toBe(0);
    }
  });
});

describe('mail read and mail save — the file a message carries', () => {
  const PHOTO = '\u00ff\u00d8Exif\u00a1Canon\u00fe';
  const carrying = opened({
    number: 3,
    sender: 'trin@emailit.io',
    subject: 'the photo',
    body: 'here it is\n',
    attachment: { name: 'IMG_0412.jpg', content: PHOTO },
  });

  it('ends a message that carries a file with its name and size', async () => {
    const { env } = mailEnv({ opens: { ok: true, message: carrying } });

    const result = await mail.execute(env, ['read', '3'], NO_FLAGS);

    expect(linesOf(result, 'text').slice(-3)).toEqual([
      'here it is',
      '',
      `[attachment: IMG_0412.jpg, ${PHOTO.length} bytes]`,
    ]);
  });

  it('prints a message that carries nothing as it always has', async () => {
    const { env } = mailEnv();

    const result = await mail.execute(env, ['read', '1'], NO_FLAGS);

    expect(linesOf(result, 'text').at(-1)).toBe('This mailbox is not read.');
  });

  /** alice's box, logged in as neo, standing in `/home/alice`, with a root-only `/srv`. */
  const savingEnv = (opens: MessageResult = { ok: true, message: carrying }) => {
    const box = withFiles(boxWith({ aliceRc: NEO_MAILRC }), [
      ['/srv/keep.txt', buildFile('', { owner: 'root', perms: { write: ['root'] } })],
      ['/home/alice/old.jpg', buildFile('stale', { owner: 'alice' })],
    ]);
    const tree: Directory = {
      ...box,
      entries: new Map(box.entries).set('tmp', buildDirectory({}, { perms: TMP_DIR })),
    };
    const made = mailEnv({ tree, opens });
    const env = {
      ...made.env,
      fs: mockFsViewFromTree(tree, { userType: 'user', cwd: asAbsPath('/home/alice') }),
    };
    return { ...made, env };
  };

  it('saves the file where the shell stands, under its own name, byte for byte', async () => {
    const { env, treeAfter, writtenAsNew } = savingEnv();

    const result = await mail.execute(env, ['save', '3'], NO_FLAGS);

    expect(linesOf(result, 'text')).toEqual([`"IMG_0412.jpg" 1/${PHOTO.length}`]);
    expect(exitCodeOf(result)).toBe(0);
    // A file that was not there is written as new, so a later rm takes it away for good.
    expect(writtenAsNew).toEqual([true]);
    expect(readAs(treeAfter(), 'user', '/home/alice/IMG_0412.jpg')).toEqual({
      ok: true,
      content: PHOTO,
    });
  });

  it('saves into a directory the path names, under its own name', async () => {
    const { env, treeAfter } = savingEnv();

    const result = await mail.execute(env, ['save', '3', '/tmp'], NO_FLAGS);

    expect(readAs(treeAfter(), 'user', '/tmp/IMG_0412.jpg')).toEqual({ ok: true, content: PHOTO });
    expect(linesOf(result, 'text')).toEqual([`"/tmp/IMG_0412.jpg" 1/${PHOTO.length}`]);
  });

  it.each([
    ['lines that each end', 'one\ntwo\nthree\n', '"notes.txt" 3/14'],
    ['a last line with no newline', 'one\ntwo', '"notes.txt" 2/7'],
    ['a blank line', 'one\n\nthree\n', '"notes.txt" 3/11'],
    ['nothing', '', '"notes.txt" 0/0'],
  ])('counts the lines and bytes of a file of %s', async (_label, content, said) => {
    const text = opened({ number: 3, attachment: { name: 'notes.txt', content } });
    const { env } = savingEnv({ ok: true, message: text });

    const result = await mail.execute(env, ['save', '3', 'notes.txt'], NO_FLAGS);

    expect(linesOf(result, 'text')).toEqual([said]);
  });

  it('saves to a file the path names, overwriting what was there', async () => {
    const { env, treeAfter, writtenAsNew } = savingEnv();

    await mail.execute(env, ['save', '3', 'old.jpg'], NO_FLAGS);

    expect(readAs(treeAfter(), 'user', '/home/alice/old.jpg')).toEqual({
      ok: true,
      content: PHOTO,
    });
    expect(writtenAsNew).toEqual([false]);
  });

  it('opens the message without marking it read', async () => {
    const { env, opensAsked } = savingEnv();

    await mail.execute(env, ['save', '3'], NO_FLAGS);

    expect(opensAsked).toEqual([
      { login: { handle: 'neo', password: 's3cret' }, number: 3, mark: false },
    ]);
  });

  it.each([
    ['a directory the user may not write', ['save', '3', '/srv'], 'mail: /srv: Permission denied'],
    [
      'a file the user may not write',
      ['save', '3', '/srv/keep.txt'],
      'mail: /srv/keep.txt: Permission denied',
    ],
    [
      'a directory that is not there',
      ['save', '3', '/nope/x.jpg'],
      'mail: /nope/x.jpg: No such file or directory',
    ],
  ])('refuses %s, writing nothing', async (_label, args, said) => {
    const { env, writtenAsNew } = savingEnv();

    const result = await mail.execute(env, args, NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual([said]);
    expect(exitCodeOf(result)).toBe(1);
    expect(writtenAsNew).toEqual([]);
  });

  it('says so when the box refuses the write, the reason and the path as typed', async () => {
    const { env } = mailEnv({ opens: { ok: true, message: carrying }, refuses: 'write' });

    const result = await mail.execute(env, ['save', '3', '/home/alice/photo.jpg'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual([
      `mail: /home/alice/photo.jpg: ${PATCH_ERROR_REASON.network_error}`,
    ]);
    expect(exitCodeOf(result)).toBe(1);
  });

  it('refuses a message that carries no file', async () => {
    const { env, writtenAsNew } = savingEnv({ ok: true, message: opened({ number: 3 }) });

    const result = await mail.execute(env, ['save', '3'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: message 3 has no attachment']);
    expect(writtenAsNew).toEqual([]);
  });

  it('refuses a number the inbox does not hold, as read does', async () => {
    const { env } = savingEnv({ ok: false, error: 'no_message' });

    const result = await mail.execute(env, ['save', '9'], NO_FLAGS);

    expect(linesOf(result, 'error')).toEqual(['mail: no message 9']);
  });

  it.each([[['save']], [['save', 'x']], [['save', '3', 'a', 'b']]])(
    'prints the usage for %o',
    async (args) => {
      const { env } = savingEnv();

      const result = await mail.execute(env, args, NO_FLAGS);

      expect(linesOf(result, 'error')).toEqual([args[1] === 'x' ? 'mail: no message x' : USAGE]);
    },
  );

  it('sends a reply without the file of the message it answers', async () => {
    const { env, sent } = mailEnv({ opens: { ok: true, message: carrying } });

    await mail.execute(env, ['reply', '3'], NO_FLAGS);

    expect(sent).toHaveLength(1);
    expect(sent[0]?.mail).not.toHaveProperty('attachment');
  });

  it('saves from a script', async () => {
    const { env, treeAfter } = savingEnv();
    const script = buildCommandContext(env, new Map([[mail.name, mail]]), () => undefined);

    const result = await script.mail('save', 3, '/tmp/out.jpg');

    expect(result.exitCode).toBe(0);
    expect(readAs(treeAfter(), 'user', '/tmp/out.jpg')).toEqual({ ok: true, content: PHOTO });
  });
});

describe('mail send -A — one file carried with the message', () => {
  /** A file as `cat` would show a photo: noise a reader cannot retype, a fragment of Exif. */
  const PHOTO = '\u00ff\u00d8\u00ff\u00e1Exif\u00a1\u00b2Canon\u00c3\u00e9\u00f7\u00fe';

  const attachFlag = (path: string) => new Map<string, string | true>([['-A', path]]);

  /** alice's box, logged in as neo, with `files` laid in at their paths. */
  const boxHolding = (files: readonly (readonly [string, ReturnType<typeof buildFile>])[]) =>
    withFiles(boxWith({ aliceRc: NEO_MAILRC }), files);

  it('sends the file read from the box, named by its basename, with the body', async () => {
    const { env, sent } = mailEnv({
      tree: boxHolding([['/tmp/IMG_0412.jpg', buildFile(PHOTO, { owner: 'alice' })]]),
    });

    const result = await mail.execute(
      env,
      ['send', 'trin', 'the', 'photo'],
      attachFlag('/tmp/IMG_0412.jpg'),
    );

    expect(sent).toEqual([
      {
        login: { handle: 'neo', password: 's3cret' },
        mail: {
          to: 'trin',
          subject: 'the photo',
          body: 'meet me at the docks\n',
          attachment: { name: 'IMG_0412.jpg', content: PHOTO },
        },
      },
    ]);
    expect(exitCodeOf(result)).toBe(0);
  });

  it('reads a relative path from where the shell stands', async () => {
    const { env, sent } = mailEnv({
      tree: boxHolding([['/IMG_0412.jpg', buildFile(PHOTO, { owner: 'alice' })]]),
    });

    await mail.execute(env, ['send', 'trin', 'photo'], attachFlag('IMG_0412.jpg'));

    expect(sent[0]?.mail.attachment).toEqual({ name: 'IMG_0412.jpg', content: PHOTO });
  });

  it('carries a file of exactly 8,000 characters', async () => {
    const content = 'x'.repeat(8000);
    const { env, sent } = mailEnv({
      tree: boxHolding([['/tmp/dump.bin', buildFile(content, { owner: 'alice' })]]),
    });

    await mail.execute(env, ['send', 'trin', 'dump'], attachFlag('/tmp/dump.bin'));

    expect(sent[0]?.mail.attachment?.content).toBe(content);
  });

  it.each([
    ['missing', '/tmp/nope.jpg', 'mail: /tmp/nope.jpg: No such file or directory'],
    ['root-only', '/root/vault.dat', 'mail: /root/vault.dat: Permission denied'],
    ['a directory', '/tmp', 'mail: /tmp: Is a directory'],
    ['over 8,000 characters', '/tmp/big.bin', 'mail: /tmp/big.bin: too large to attach (max 8000)'],
  ])('refuses a file %s before the editor opens, sending nothing', async (_label, path, said) => {
    const { env, sent, composed } = mailEnv({
      tree: boxHolding([
        ['/root/vault.dat', buildFile(PHOTO, { owner: 'root', perms: { read: ['root'] } })],
        ['/tmp/big.bin', buildFile('x'.repeat(8001), { owner: 'alice' })],
      ]),
    });

    const result = await mail.execute(env, ['send', 'trin', 'photo'], attachFlag(path));

    expect(linesOf(result, 'error')).toEqual([said]);
    expect(exitCodeOf(result)).toBe(1);
    expect(composed).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('carries a file with a reply, to the original sender', async () => {
    const { env, sent } = mailEnv({
      tree: boxHolding([['/tmp/IMG_0412.jpg', buildFile(PHOTO, { owner: 'alice' })]]),
      opens: {
        ok: true,
        message: opened({ sender: 'copper-ops@emailit.io', subject: 'Contract' }),
      },
    });

    await mail.execute(env, ['reply', '1'], attachFlag('/tmp/IMG_0412.jpg'));

    expect(sent[0]?.mail).toMatchObject({
      to: 'copper-ops',
      subject: 'Re: Contract',
      attachment: { name: 'IMG_0412.jpg', content: PHOTO },
    });
  });

  it('refuses a reply whose file cannot be read before the editor opens', async () => {
    const { env, sent, composed } = mailEnv();

    const result = await mail.execute(env, ['reply', '1'], attachFlag('/tmp/nope.jpg'));

    expect(linesOf(result, 'error')).toEqual(['mail: /tmp/nope.jpg: No such file or directory']);
    expect(composed).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('carries a file from a script, named in its flags', async () => {
    const { env, sent } = mailEnv({
      tree: boxHolding([['/tmp/IMG_0412.jpg', buildFile(PHOTO, { owner: 'alice' })]]),
    });
    const script = buildCommandContext(env, new Map([[mail.name, mail]]), () => undefined);

    await script.mail('send', 'trin', 'photo', 'here', { '-A': '/tmp/IMG_0412.jpg' });

    expect(sent[0]?.mail).toMatchObject({
      body: 'here',
      attachment: { name: 'IMG_0412.jpg', content: PHOTO },
    });
  });

  it('takes -A and its file wherever they sit on a typed line', async () => {
    const { env, sent } = mailEnv({
      tree: boxHolding([['/tmp/IMG_0412.jpg', buildFile(PHOTO, { owner: 'alice' })]]),
    });
    const bound = bindFlags(
      ['send', 'trin', '-A', '/tmp/IMG_0412.jpg', 'the', 'photo'],
      mail.flags ?? {},
    );
    if (!bound.ok) throw new Error(bound.error);

    await mail.execute(env, bound.positional, bound.flags);

    expect(sent[0]?.mail).toMatchObject({
      subject: 'the photo',
      attachment: { name: 'IMG_0412.jpg', content: PHOTO },
    });
  });

  it('sends no attachment when none is named', async () => {
    const { env, sent } = mailEnv();

    await mail.execute(env, ['send', 'trin', 'hi'], NO_FLAGS);

    expect(sent[0]?.mail).not.toHaveProperty('attachment');
  });
});
