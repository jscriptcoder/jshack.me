import { describe, expect, it, vi } from 'vitest';
import { generateIdentity } from '../identity/identity.js';
import { signRequest } from '../signedRequest/sign.js';
import { computeApGatewayId } from '../identity/router.js';
import { EMAILIT_DOMAIN, EMAILIT_NETWORK } from '../generation/fixedSites.js';
import { siteAddress } from '../generation/publisher.js';
import { md5 } from '../generation/md5.js';
import type { OwnerPatchRow } from '../network/materializeWorkstationFs.js';
import type { ClientMailStore } from '../missions/clientMail.js';
import { missionTerms } from '../missions/missionTerms.js';
import { missionKind, missionShape, missionStealth } from '../missions/missionShape.js';
import { missionKey } from '../missions/missionSecret.js';
import { missionFileContent } from '../missions/missionFileItem.js';
import { isMissionNumber, missionEssid } from '../missions/missionNetwork.js';
import { missionFilesForBox } from '../missions/missionLeak.js';
import { portforwardJob } from '../missions/portforwardJob.js';
import { buildApGatewayBaseFs } from '../generation/routerFs.js';
import {
  RULES_V4_PATH,
  RULES_V4_PERMISSIONS,
  readRulesV4,
  withForward,
} from '../network/iptablesRules.js';
import { missionAction, missionRecords } from '../missions/missionRecords.js';
import { generateHomeLan } from '../generation/generateHomeLan.js';
import { resolveLanHostIdentity } from '../generation/lanHostIdentity.js';
import { withMissionFiles } from '../network/missionBoxFiles.js';
import { runStatement } from '../mysql/statements.js';
import { DATADIR_PATH, databaseIn } from '../mysql/datadir.js';
import { DATADIR_FILE } from '../generation/baseFs.js';
import {
  handleResolveMail,
  type ChangePassword,
  type DeleteMessage,
  type OpenInbox,
  type OpenMessage,
  type ResolveMailDeps,
  type SendMessage,
} from './handleResolveMail.js';

const freshStore = async () => ({ fresh: true });
const BOB = generateIdentity();
const EMAILIT_IP = siteAddress(EMAILIT_DOMAIN) ?? '';
const EMAILIT_ID = computeApGatewayId(EMAILIT_NETWORK);

const WELCOME = {
  number: 1,
  sender: 'noreply@emailit.io',
  subject: 'Welcome to emailit.io',
  delivered_at: '2026-10-15T09:12:03.123456+00:00',
  read: false,
};

const WELCOME_OPENED = {
  number: 1,
  sender: 'noreply@emailit.io',
  subject: 'Welcome to emailit.io',
  delivered_at: '2026-10-15T09:12:03.123456+00:00',
  body: 'Welcome to emailit.io, neo.\n',
};

/** emailit.io's box as the world generates it, with `journal` written over it. */
const makeDeps = (
  over: {
    readonly openInbox?: OpenInbox;
    readonly openMessage?: OpenMessage;
    readonly sendMessage?: SendMessage;
    readonly deleteMessage?: DeleteMessage;
    readonly changePassword?: ChangePassword;
    readonly journal?: readonly OwnerPatchRow[];
    readonly clientOpened?: unknown;
    readonly missionSecret?: string | undefined;
    readonly findPatches?: ResolveMailDeps['findPatches'];
    readonly findMissionFiles?: ResolveMailDeps['findMissionFiles'];
  } = {},
) => {
  const openMessage = vi.fn(
    over.openMessage ??
      (async () => ({ data: { outcome: 'opened', message: WELCOME_OPENED }, error: null })),
  );
  const openInbox = vi.fn(
    over.openInbox ??
      (async () => ({ data: { outcome: 'opened', messages: [WELCOME] }, error: null })),
  );
  const sendMessage = vi.fn(
    over.sendMessage ?? (async () => ({ data: { outcome: 'sent' }, error: null })),
  );
  const deleteMessage = vi.fn(
    over.deleteMessage ?? (async () => ({ data: { outcome: 'deleted' }, error: null })),
  );
  const changePassword = vi.fn(
    over.changePassword ?? (async () => ({ data: { outcome: 'changed' }, error: null })),
  );
  // A sender holding no contract, so a client answers with the one reply that needs none.
  const clientMail = {
    open: vi.fn<ClientMailStore['open']>(async () => ({
      data: over.clientOpened ?? { outcome: 'opened', jobs: [], late: [] },
      error: null,
    })),
    complete: vi.fn<ClientMailStore['complete']>(async () => ({ data: 'completed', error: null })),
    reply: vi.fn<ClientMailStore['reply']>(async () => ({ data: 'replied', error: null })),
    drop: vi.fn<ClientMailStore['drop']>(async () => ({ data: 'dropped', error: null })),
  };
  const findNetworkByPublicIp = vi.fn(async (publicIp: string) => ({
    data:
      publicIp === EMAILIT_IP ? { router_machine_id: EMAILIT_ID, essid: EMAILIT_NETWORK } : null,
    error: null,
  }));
  const deps: ResolveMailDeps = {
    nonceStore: freshStore,
    findNetworkByPublicIp,
    findPatches:
      over.findPatches ??
      (async ({ machine_id }) => ({
        data: machine_id === EMAILIT_ID ? (over.journal ?? []) : [],
        error: null,
      })),
    listOccupantsByEssid: async () => ({ data: [], error: null }),
    listLeasesByEssid: async () => ({ data: [], error: null }),
    findMissionFiles: over.findMissionFiles ?? (async () => ({ data: [], error: null })),
    openInbox,
    openMessage,
    sendMessage,
    deleteMessage,
    changePassword,
    clientMail,
    missionSecret: 'missionSecret' in over ? over.missionSecret : 'handler-test-secret',
  };
  return {
    deps,
    clientMail,
    openInbox,
    openMessage,
    sendMessage,
    deleteMessage,
    changePassword,
    findNetworkByPublicIp,
  };
};

const inboxRequest = (fields: Record<string, unknown> = {}) =>
  signRequest(BOB, 'resolveMail', { op: 'list', handle: 'neo', password: 's3cret', ...fields });

describe('emailit.io opens an inbox to whoever holds its password', () => {
  it('answers the inbox of the handle whose password was given', async () => {
    const { deps } = makeDeps();

    expect(await handleResolveMail(inboxRequest(), deps)).toEqual({
      status: 200,
      body: { ok: true, messages: [WELCOME] },
    });
  });

  it('asks the store with the md5 of the password, never the password, on the signed key', async () => {
    const { deps, openInbox } = makeDeps();

    await handleResolveMail(inboxRequest(), deps);

    expect(openInbox).toHaveBeenCalledWith({
      handle: 'neo',
      passwordMd5: md5('s3cret'),
      playerKey: BOB.publicKeyHex,
    });
  });

  it('asks emailit.io and no other box, whatever the request carries', async () => {
    const { deps, findNetworkByPublicIp } = makeDeps();

    await handleResolveMail(inboxRequest({ target: '203.0.113.7' }), deps);

    expect(findNetworkByPublicIp.mock.calls).toEqual([[EMAILIT_IP]]);
  });

  it('says only that the login failed when the store does not open the inbox', async () => {
    const { deps } = makeDeps({
      openInbox: async () => ({ data: { outcome: 'login_failed' }, error: null }),
    });

    expect(await handleResolveMail(inboxRequest(), deps)).toEqual({
      status: 401,
      body: { error: 'login_failed' },
    });
  });

  it('says the player must wait when the store is holding their guesses back', async () => {
    const { deps } = makeDeps({
      openInbox: async () => ({ data: { outcome: 'throttled' }, error: null }),
    });

    expect(await handleResolveMail(inboxRequest(), deps)).toEqual({
      status: 429,
      body: { error: 'throttled' },
    });
  });

  it('opens nothing while emailit.io will not come up', async () => {
    const { deps, openInbox } = makeDeps({
      journal: [
        // Root removed its kernel: replayed, the box cannot boot.
        {
          path: '/boot/vmlinuz',
          content: null,
          owner: 'root',
          permissions: null,
          node_type: null,
          updated_at: '2026-10-15T09:00:00.000Z',
          writer_key: BOB.publicKeyHex,
        },
      ],
    });

    expect(await handleResolveMail(inboxRequest(), deps)).toEqual({
      status: 404,
      body: { error: 'host_unreachable' },
    });
    expect(openInbox).not.toHaveBeenCalled();
  });

  it('reports a store it could not ask as a server error, not a failed login', async () => {
    const { deps } = makeDeps({
      openInbox: async () => ({ data: null, error: { message: 'connection refused' } }),
    });

    expect(await handleResolveMail(inboxRequest(), deps)).toEqual({
      status: 500,
      body: { error: 'mail_failed' },
    });
  });

  it('reports an answer it cannot read as a server error', async () => {
    const { deps } = makeDeps({
      openInbox: async () => ({ data: { outcome: 'opened' }, error: null }),
    });

    expect(await handleResolveMail(inboxRequest(), deps)).toEqual({
      status: 500,
      body: { error: 'mail_failed' },
    });
  });

  it('turns away a request without a password, asking nobody', async () => {
    const { deps, openInbox } = makeDeps();
    const passwordless = signRequest(BOB, 'resolveMail', { op: 'list', handle: 'neo' });

    expect(await handleResolveMail(passwordless, deps)).toEqual({
      status: 400,
      body: { error: 'payload_invalid' },
    });
    expect(openInbox).not.toHaveBeenCalled();
  });

  // The guesser is the key that signed, never a key the request names: a client naming
  // another player's key would spend that player's failures instead of its own.
  it('turns away a request that names a player key of its own, asking nobody', async () => {
    const { deps, openInbox } = makeDeps();

    const claiming = inboxRequest({ player_key: 'b'.repeat(64) });

    expect((await handleResolveMail(claiming, deps)).status).toBe(400);
    expect(openInbox).not.toHaveBeenCalled();
  });
});

describe('emailit.io opens one message, and marks it read', () => {
  const messageRequest = (fields: Record<string, unknown> = {}) =>
    inboxRequest({ op: 'read', number: 1, mark: true, ...fields });

  it('answers the message the number names', async () => {
    const { deps } = makeDeps();

    expect(await handleResolveMail(messageRequest(), deps)).toEqual({
      status: 200,
      body: { ok: true, message: WELCOME_OPENED },
    });
  });

  it('asks the store for that number with the md5 of the password, and lists nothing', async () => {
    const { deps, openMessage, openInbox } = makeDeps();

    await handleResolveMail(messageRequest({ number: 12 }), deps);

    expect(openMessage).toHaveBeenCalledWith({
      handle: 'neo',
      passwordMd5: md5('s3cret'),
      playerKey: BOB.publicKeyHex,
      number: 12,
      mark: true,
    });
    expect(openInbox).not.toHaveBeenCalled();
  });

  // A reply quotes the message it answers without reading it: only `read` marks.
  it('asks the store to leave the message unread when the request says so', async () => {
    const { deps, openMessage } = makeDeps();

    await handleResolveMail(messageRequest({ mark: false }), deps);

    expect(openMessage).toHaveBeenCalledWith(expect.objectContaining({ mark: false }));
  });

  it('turns away a request that does not say whether to mark the message read', async () => {
    const { deps, openMessage } = makeDeps();

    expect((await handleResolveMail(messageRequest({ mark: undefined }), deps)).status).toBe(400);
    expect(openMessage).not.toHaveBeenCalled();
  });

  it('says there is no such message when the inbox holds none by that number', async () => {
    const { deps } = makeDeps({
      openMessage: async () => ({ data: { outcome: 'no_message' }, error: null }),
    });

    expect(await handleResolveMail(messageRequest({ number: 7 }), deps)).toEqual({
      status: 404,
      body: { error: 'no_message' },
    });
  });

  it('says only that the login failed when the store does not open the inbox', async () => {
    const { deps } = makeDeps({
      openMessage: async () => ({ data: { outcome: 'login_failed' }, error: null }),
    });

    expect(await handleResolveMail(messageRequest(), deps)).toEqual({
      status: 401,
      body: { error: 'login_failed' },
    });
  });

  it('says the player must wait when the store is holding their guesses back', async () => {
    const { deps } = makeDeps({
      openMessage: async () => ({ data: { outcome: 'throttled' }, error: null }),
    });

    expect(await handleResolveMail(messageRequest(), deps)).toEqual({
      status: 429,
      body: { error: 'throttled' },
    });
  });

  it('opens nothing while emailit.io will not come up', async () => {
    const { deps, openMessage } = makeDeps({
      journal: [
        {
          path: '/boot/vmlinuz',
          content: null,
          owner: 'root',
          permissions: null,
          node_type: null,
          updated_at: '2026-10-15T09:00:00.000Z',
          writer_key: BOB.publicKeyHex,
        },
      ],
    });

    expect((await handleResolveMail(messageRequest(), deps)).status).toBe(404);
    expect(openMessage).not.toHaveBeenCalled();
  });

  it('reports an answer it cannot read as a server error', async () => {
    const { deps } = makeDeps({
      openMessage: async () => ({ data: { outcome: 'opened' }, error: null }),
    });

    expect(await handleResolveMail(messageRequest(), deps)).toEqual({
      status: 500,
      body: { error: 'mail_failed' },
    });
  });

  it.each([0, -1, 1.5, '1'])('turns away a message number of %o, asking nobody', async (number) => {
    const { deps, openMessage } = makeDeps();

    expect((await handleResolveMail(messageRequest({ number }), deps)).status).toBe(400);
    expect(openMessage).not.toHaveBeenCalled();
  });
});

describe('emailit.io delivers a message from whoever holds the password', () => {
  const sendRequest = (fields: Record<string, unknown> = {}) =>
    inboxRequest({ op: 'send', to: 'trin', subject: 'hello there', body: 'hi trin', ...fields });

  /** One character as a reader sees it, two UTF-16 units as JavaScript counts. */
  const EMOJI = String.fromCodePoint(0x1f600);

  it('answers that the message went', async () => {
    const { deps } = makeDeps();

    expect(await handleResolveMail(sendRequest(), deps)).toEqual({
      status: 200,
      body: { ok: true },
    });
  });

  it('hands the store the recipient, subject and body with the md5 of the password', async () => {
    const { deps, sendMessage, openInbox } = makeDeps();

    await handleResolveMail(sendRequest(), deps);

    expect(sendMessage).toHaveBeenCalledWith({
      handle: 'neo',
      passwordMd5: md5('s3cret'),
      playerKey: BOB.publicKeyHex,
      to: 'trin',
      subject: 'hello there',
      body: 'hi trin',
    });
    expect(openInbox).not.toHaveBeenCalled();
  });

  it.each([
    ['login_failed', 401],
    ['throttled', 429],
    ['no_mailbox', 404],
    ['mailbox_full', 409],
    ['send_limited', 429],
  ])('passes on a refusal of %s as %i', async (outcome, status) => {
    const { deps } = makeDeps({
      sendMessage: async () => ({ data: { outcome }, error: null }),
    });

    expect(await handleResolveMail(sendRequest(), deps)).toEqual({
      status,
      body: { error: outcome },
    });
  });

  it('delivers nothing while emailit.io will not come up', async () => {
    const { deps, sendMessage } = makeDeps({
      journal: [
        {
          path: '/boot/vmlinuz',
          content: null,
          owner: 'root',
          permissions: null,
          node_type: null,
          updated_at: '2026-10-15T09:00:00.000Z',
          writer_key: BOB.publicKeyHex,
        },
      ],
    });

    expect((await handleResolveMail(sendRequest(), deps)).status).toBe(404);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('reports a store it could not ask as a server error', async () => {
    const { deps } = makeDeps({
      sendMessage: async () => ({ data: null, error: { message: 'connection refused' } }),
    });

    expect(await handleResolveMail(sendRequest(), deps)).toEqual({
      status: 500,
      body: { error: 'mail_failed' },
    });
  });

  it('reports an answer it cannot read as a server error', async () => {
    const { deps } = makeDeps({
      sendMessage: async () => ({ data: { outcome: 'delivered' }, error: null }),
    });

    expect((await handleResolveMail(sendRequest(), deps)).status).toBe(500);
  });

  it.each([
    ['an 80-character subject', { subject: EMOJI.repeat(80) }],
    ['a 4,000-character body', { body: EMOJI.repeat(4000) }],
  ])('delivers %s, counting an emoji as one', async (_label, fields) => {
    const { deps, sendMessage } = makeDeps();

    expect((await handleResolveMail(sendRequest(fields), deps)).status).toBe(200);
    expect(sendMessage).toHaveBeenCalledOnce();
  });

  it.each([
    ['an 81-character subject', { subject: 'x'.repeat(81) }],
    ['a 4,001-character body', { body: 'x'.repeat(4001) }],
    ['no recipient', { to: '' }],
    ['no body', { body: undefined }],
  ])('turns away %s, asking nobody', async (_label, fields) => {
    const { deps, sendMessage } = makeDeps();

    expect(await handleResolveMail(sendRequest(fields), deps)).toEqual({
      status: 400,
      body: { error: 'payload_invalid' },
    });
    expect(sendMessage).not.toHaveBeenCalled();
  });
});

describe('emailit.io carries one file with a message', () => {
  /** Noise a reader cannot retype, as the world's photos are. */
  const PHOTO = '\u00ff\u00d8\u00ff\u00e1Exif\u00a1\u00b2Canon\u00c3\u00e9\u00f7\u00fe';
  const attachedRequest = (attachment: unknown) =>
    inboxRequest({ op: 'send', to: 'trin', subject: 'photo', body: 'here', attachment });

  it('hands the store the file with the message', async () => {
    const { deps, sendMessage } = makeDeps();

    const answer = await handleResolveMail(
      attachedRequest({ name: 'IMG_0412.jpg', content: PHOTO }),
      deps,
    );

    expect(answer).toEqual({ status: 200, body: { ok: true } });
    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ attachment: { name: 'IMG_0412.jpg', content: PHOTO } }),
    );
  });

  it('hands the store no file when the message carries none', async () => {
    const { deps, sendMessage } = makeDeps();

    await handleResolveMail(
      inboxRequest({ op: 'send', to: 'trin', subject: 'hi', body: 'hi' }),
      deps,
    );

    expect(sendMessage.mock.calls[0]?.[0]).not.toHaveProperty('attachment');
  });

  it('carries a file of exactly 8,000 characters', async () => {
    const { deps, sendMessage } = makeDeps();

    const answer = await handleResolveMail(
      attachedRequest({ name: 'dump.bin', content: 'x'.repeat(8000) }),
      deps,
    );

    expect(answer.status).toBe(200);
    expect(sendMessage).toHaveBeenCalledOnce();
  });

  it.each([
    ['a file over 8,000 characters', { name: 'dump.bin', content: 'x'.repeat(8001) }],
    ['a file with no name', { name: '', content: PHOTO }],
    ['a name that is a path', { name: 'tmp/IMG_0412.jpg', content: PHOTO }],
    ['a file with no content field', { name: 'IMG_0412.jpg' }],
  ])('turns away %s, asking nobody', async (_label, attachment) => {
    const { deps, sendMessage } = makeDeps();

    expect(await handleResolveMail(attachedRequest(attachment), deps)).toEqual({
      status: 400,
      body: { error: 'payload_invalid' },
    });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('answers a message with the file it carries', async () => {
    const message = { ...WELCOME_OPENED, attachment: { name: 'IMG_0412.jpg', content: PHOTO } };
    const { deps } = makeDeps({
      openMessage: async () => ({ data: { outcome: 'opened', message }, error: null }),
    });

    expect(
      await handleResolveMail(inboxRequest({ op: 'read', number: 1, mark: true }), deps),
    ).toEqual({ status: 200, body: { ok: true, message } });
  });

  it('answers a message the store says carries nothing as carrying nothing', async () => {
    const { deps } = makeDeps({
      openMessage: async () => ({
        data: { outcome: 'opened', message: { ...WELCOME_OPENED, attachment: null } },
        error: null,
      }),
    });

    const answer = await handleResolveMail(
      inboxRequest({ op: 'read', number: 1, mark: true }),
      deps,
    );

    expect(answer).toEqual({ status: 200, body: { ok: true, message: WELCOME_OPENED } });
  });

  it('answers a mail to a client exactly as it would without the file', async () => {
    const client = missionTerms(66051).client;
    const { deps, sendMessage, clientMail } = makeDeps();

    const answer = await handleResolveMail(
      inboxRequest({
        op: 'send',
        to: client.handle,
        subject: 'the job',
        body: 'here it is',
        attachment: { name: 'IMG_0412.jpg', content: PHOTO },
      }),
      deps,
    );

    expect(answer).toEqual({ status: 200, body: { ok: true } });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(clientMail.reply).toHaveBeenCalledWith(
      expect.objectContaining({ reply: expect.objectContaining({ subject: 'No contract' }) }),
    );
  });
});

describe('a mail to a client handle is answered by the client, never delivered', () => {
  const client = missionTerms(66051).client;
  const clientRequest = () =>
    inboxRequest({ op: 'send', to: client.handle, subject: 'the job', body: 'here it is' });

  it('answers that the message went once the client has replied, delivering nothing', async () => {
    const { deps, sendMessage, clientMail } = makeDeps();

    expect(await handleResolveMail(clientRequest(), deps)).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(clientMail.reply).toHaveBeenCalledWith({
      handle: 'neo',
      reply: {
        sender: `${client.handle}@emailit.io`,
        subject: 'No contract',
        body: `We have no contract with you.\n\n-- ${client.company}\n`,
      },
    });
  });

  it('opens the contracts of the login with the md5 of the password, on the signed key', async () => {
    const { deps, clientMail } = makeDeps();

    await handleResolveMail(clientRequest(), deps);

    expect(clientMail.open).toHaveBeenCalledWith({
      handle: 'neo',
      passwordMd5: md5('s3cret'),
      playerKey: BOB.publicKeyHex,
    });
  });

  it.each([
    ['login_failed', 401],
    ['throttled', 429],
    ['send_limited', 429],
  ])('passes on a refusal of %s as %i', async (outcome, status) => {
    const { deps } = makeDeps({ clientOpened: { outcome } });

    expect(await handleResolveMail(clientRequest(), deps)).toEqual({
      status,
      body: { error: outcome },
    });
  });

  it('reports a client that could not say what happened as a server error', async () => {
    const { deps } = makeDeps({ clientOpened: { outcome: 'opened' } });

    expect(await handleResolveMail(clientRequest(), deps)).toEqual({
      status: 500,
      body: { error: 'mail_failed' },
    });
  });

  it.each([undefined, ''])(
    'refuses with mission_secret_missing when the secret is %o, opening nothing',
    async (missionSecret) => {
      const { deps, clientMail, sendMessage } = makeDeps({ missionSecret });

      expect(await handleResolveMail(clientRequest(), deps)).toEqual({
        status: 500,
        body: { error: 'mission_secret_missing' },
      });
      expect(clientMail.open).not.toHaveBeenCalled();
      expect(sendMessage).not.toHaveBeenCalled();
    },
  );

  it('still delivers a mail to a player when the secret is missing', async () => {
    const { deps, sendMessage, clientMail } = makeDeps({ missionSecret: undefined });
    const request = inboxRequest({ op: 'send', to: 'trin', subject: 'hi', body: 'hi trin' });

    expect((await handleResolveMail(request, deps)).status).toBe(200);
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(clientMail.open).not.toHaveBeenCalled();
  });
});

describe('a mail on a tamper job is answered from its records box', () => {
  /** A tamper job whose records box falls to hydra, so it is laid with no secret. */
  const TAMPER_JOB = Array.from({ length: 4000 }, (_unused, index) => index * 263 + 70000).find(
    (missionNumber) => {
      if (missionNumber % 256 < 2 || missionNumber % 256 > 254) return false;
      const shape = missionShape(missionNumber);
      return (
        shape.kind === 'tamper' &&
        shape.keyBox.route === 'hydra' &&
        shape.storage === 'database' &&
        missionAction(missionNumber) === 'change'
      );
    },
  )!;
  const TERMS = missionTerms(TAMPER_JOB);
  const ESSID = missionEssid(TAMPER_JOB);
  const RECORDS_HOST = generateHomeLan(ESSID).hosts.find(({ hostname }) =>
    hostname.endsWith('-files'),
  )!;
  const { machineId: RECORDS_BOX_ID, baseFs } = resolveLanHostIdentity(RECORDS_HOST, ESSID);
  const findMissionFiles: ResolveMailDeps['findMissionFiles'] = (query) =>
    missionFilesForBox(query, {
      keySecret: undefined,
      rawSecrets: undefined,
      readPostedAt: async () => {
        throw new Error('no forensics box is read here');
      },
    });

  /** The journal row the database writes once the application account changed the grade. */
  const changedDatadir = async (): Promise<OwnerPatchRow> => {
    const laid = await withMissionFiles(findMissionFiles, {
      essid: ESSID,
      machineId: RECORDS_BOX_ID,
      baseFs,
    });
    const { target } = missionRecords(TAMPER_JOB);
    if (target.action !== 'change') throw new Error('the job asks for no change');
    const changed = runStatement({
      database: databaseIn(laid!)!,
      line: `UPDATE ${target.table} SET ${target.column} = '${target.to}' WHERE ${Object.entries(
        target.namedBy,
      )
        .map(([column, value]) => `${column} = '${value}'`)
        .join(' AND ')}`,
      username: 'app',
      userType: 'user',
      sourceIp: '198.51.100.7',
    });
    return {
      path: DATADIR_PATH,
      content: JSON.stringify(changed.database),
      owner: 'root',
      permissions: DATADIR_FILE,
      node_type: 'file',
      updated_at: '2026-11-11T12:00:00Z',
      writer_key: 'mysqld',
    };
  };

  const journalOf =
    (rows: readonly OwnerPatchRow[]): ResolveMailDeps['findPatches'] =>
    async ({ machine_id }) => ({ data: machine_id === RECORDS_BOX_ID ? rows : [], error: null });

  const doneRequest = () =>
    inboxRequest({ op: 'send', to: TERMS.client.handle, subject: 'done', body: 'it is done' });

  const holdingTheJob = {
    outcome: 'opened',
    jobs: [{ number: TAMPER_JOB, state: 'accepted' }],
    late: [],
  };

  it('completes the job once the journal leaves the records reading right', async () => {
    const { deps, clientMail } = makeDeps({
      clientOpened: holdingTheJob,
      findPatches: journalOf([await changedDatadir()]),
      findMissionFiles,
    });

    expect(await handleResolveMail(doneRequest(), deps)).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(clientMail.complete).toHaveBeenCalledOnce();
    expect(clientMail.complete.mock.calls[0]?.[0]).toMatchObject({
      number: TAMPER_JOB,
      pay: TERMS.pay,
    });
  });

  it('says the records do not look right while the journal holds no change', async () => {
    const { deps, clientMail } = makeDeps({
      clientOpened: holdingTheJob,
      findPatches: journalOf([]),
      findMissionFiles,
    });

    expect((await handleResolveMail(doneRequest(), deps)).status).toBe(200);
    expect(clientMail.complete).not.toHaveBeenCalled();
    expect(clientMail.reply.mock.calls[0]?.[0].reply.body).toBe(
      `Our records don't look right. No change, no money.\n\n-- ${TERMS.client.company}\n`,
    );
  });

  it('reports a records box whose journal could not be read as a server error', async () => {
    const { deps, clientMail } = makeDeps({
      clientOpened: holdingTheJob,
      findPatches: async ({ machine_id }) =>
        machine_id === RECORDS_BOX_ID
          ? { data: null, error: new Error('down') }
          : { data: [], error: null },
      findMissionFiles,
    });

    expect(await handleResolveMail(doneRequest(), deps)).toEqual({
      status: 500,
      body: { error: 'mail_failed' },
    });
    expect(clientMail.complete).not.toHaveBeenCalled();
    expect(clientMail.reply).not.toHaveBeenCalled();
  });
});

describe('a mail on a sabotage job is answered from its target', () => {
  /** A sabotage job whose target falls to hydra, so it is laid with no secret. */
  const SABOTAGE_JOB = Array.from({ length: 4000 }, (_unused, index) => index * 263 + 70000).find(
    (missionNumber) => {
      if (missionNumber % 256 < 2 || missionNumber % 256 > 254) return false;
      const shape = missionShape(missionNumber);
      return shape.kind === 'sabotage' && shape.keyBox.route === 'hydra';
    },
  )!;
  const TERMS = missionTerms(SABOTAGE_JOB);
  const ESSID = missionEssid(SABOTAGE_JOB);
  // The target stands in the key-box slot, whatever machine it is named for.
  const TARGET_LAN = generateHomeLan(ESSID);
  const TARGET_HOST = TARGET_LAN.hosts.find(
    ({ ip }) => ip === `${TARGET_LAN.subnet}.${missionShape(SABOTAGE_JOB).keyBox.octet}`,
  )!;
  const { machineId: TARGET_ID } = resolveLanHostIdentity(TARGET_HOST, ESSID);
  const findMissionFiles: ResolveMailDeps['findMissionFiles'] = (query) =>
    missionFilesForBox(query, {
      keySecret: undefined,
      rawSecrets: undefined,
      readPostedAt: async () => {
        throw new Error('no forensics box is read here');
      },
    });

  /** The journal row a root's `rm` of a boot file writes. */
  const removed = (path: string): OwnerPatchRow => ({
    path,
    content: null,
    owner: 'root',
    permissions: null,
    node_type: null,
    updated_at: '2026-11-12T12:00:00Z',
    writer_key: 'b'.repeat(64),
  });

  const journalOf =
    (rows: readonly OwnerPatchRow[]): ResolveMailDeps['findPatches'] =>
    async ({ machine_id }) => ({ data: machine_id === TARGET_ID ? rows : [], error: null });

  const doneRequest = () =>
    inboxRequest({ op: 'send', to: TERMS.client.handle, subject: 'done', body: 'it is done' });

  const holdingTheJob = {
    outcome: 'opened',
    jobs: [{ number: SABOTAGE_JOB, state: 'accepted' }],
    late: [],
  };

  it.each(['/boot/vmlinuz', '/boot/initrd.img'])(
    'completes the job once the journal has %s gone, with no reboot',
    async (bootFile) => {
      const { deps, clientMail } = makeDeps({
        clientOpened: holdingTheJob,
        findPatches: journalOf([removed(bootFile)]),
        findMissionFiles,
      });

      expect(await handleResolveMail(doneRequest(), deps)).toEqual({
        status: 200,
        body: { ok: true },
      });
      expect(clientMail.complete).toHaveBeenCalledOnce();
      expect(clientMail.complete.mock.calls[0]?.[0]).toMatchObject({
        number: SABOTAGE_JOB,
        pay: TERMS.pay,
      });
    },
  );

  it('says the machine is still up while the journal leaves it booting', async () => {
    const { deps, clientMail } = makeDeps({
      clientOpened: holdingTheJob,
      findPatches: journalOf([removed('/tmp/notes.txt')]),
      findMissionFiles,
    });

    expect((await handleResolveMail(doneRequest(), deps)).status).toBe(200);
    expect(clientMail.complete).not.toHaveBeenCalled();
    expect(clientMail.reply.mock.calls[0]?.[0].reply.body).toBe(
      `Their machine is still up. No outage, no money.\n\n-- ${TERMS.client.company}\n`,
    );
  });

  it('reports a target whose journal could not be read as a server error', async () => {
    const { deps, clientMail } = makeDeps({
      clientOpened: holdingTheJob,
      findPatches: async ({ machine_id }) =>
        machine_id === TARGET_ID
          ? { data: null, error: new Error('down') }
          : { data: [], error: null },
      findMissionFiles,
    });

    expect(await handleResolveMail(doneRequest(), deps)).toEqual({
      status: 500,
      body: { error: 'mail_failed' },
    });
    expect(clientMail.complete).not.toHaveBeenCalled();
  });
});

describe('a mail on a portforward job is answered from its router', () => {
  const PORTFORWARD_JOB = Array.from(
    { length: 4000 },
    (_unused, index) => index * 263 + 70000,
  ).find(
    (missionNumber) =>
      missionNumber % 256 >= 2 &&
      missionNumber % 256 <= 254 &&
      missionKind(missionNumber) === 'portforward',
  )!;
  const TERMS = missionTerms(PORTFORWARD_JOB);
  const ESSID = missionEssid(PORTFORWARD_JOB);
  const ROUTER_ID = computeApGatewayId(ESSID);
  const { machine, publicPort } = portforwardJob(PORTFORWARD_JOB);
  const MACHINE_IP = `${generateHomeLan(ESSID).subnet}.${missionShape(PORTFORWARD_JOB).keyBox.octet}`;

  /** The journal row a root's save of the router's forwards writes. */
  const rulesSaved = (target: { readonly internalIp: string; readonly internalPort: number }) => ({
    path: RULES_V4_PATH,
    content: withForward(readRulesV4(buildApGatewayBaseFs(ESSID)), publicPort, target),
    owner: 'root',
    permissions: RULES_V4_PERMISSIONS,
    node_type: 'file' as const,
    updated_at: '2026-11-17T12:00:00Z',
    writer_key: 'b'.repeat(64),
  });

  /** The journal row a root's `rm` of a boot file writes. */
  const removed = (path: string): OwnerPatchRow => ({
    path,
    content: null,
    owner: 'root',
    permissions: null,
    node_type: null,
    updated_at: '2026-11-17T12:01:00Z',
    writer_key: 'b'.repeat(64),
  });

  const routerJournalOf =
    (rows: readonly OwnerPatchRow[]): ResolveMailDeps['findPatches'] =>
    async ({ machine_id }) => ({ data: machine_id === ROUTER_ID ? rows : [], error: null });

  const doneRequest = () =>
    inboxRequest({ op: 'send', to: TERMS.client.handle, subject: 'done', body: 'it is open' });

  const holdingTheJob = {
    outcome: 'opened',
    jobs: [{ number: PORTFORWARD_JOB, state: 'accepted' }],
    late: [],
  };

  const NO_WAY_IN = `Port ${publicPort} doesn't reach their ${machine.noun}. No way in, no money.\n\n-- ${TERMS.client.company}\n`;

  it("completes the job once the router's journal sends the port named to the machine", async () => {
    const { deps, clientMail } = makeDeps({
      clientOpened: holdingTheJob,
      findPatches: routerJournalOf([
        rulesSaved({ internalIp: MACHINE_IP, internalPort: machine.insidePort }),
      ]),
    });

    expect(await handleResolveMail(doneRequest(), deps)).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(clientMail.complete).toHaveBeenCalledOnce();
    expect(clientMail.complete.mock.calls[0]?.[0]).toMatchObject({
      number: PORTFORWARD_JOB,
      pay: TERMS.pay,
    });
  });

  it.each([
    ['the router as it generates', []],
    [
      'a forward to the machine on another port',
      [rulesSaved({ internalIp: MACHINE_IP, internalPort: machine.insidePort + 1 })],
    ],
    [
      'the right forward on a router that no longer boots',
      [
        rulesSaved({ internalIp: MACHINE_IP, internalPort: machine.insidePort }),
        removed('/boot/vmlinuz'),
      ],
    ],
  ] as const)("says the port doesn't reach the machine on %s", async (_case, rows) => {
    const { deps, clientMail } = makeDeps({
      clientOpened: holdingTheJob,
      findPatches: routerJournalOf(rows),
    });

    expect((await handleResolveMail(doneRequest(), deps)).status).toBe(200);
    expect(clientMail.complete).not.toHaveBeenCalled();
    expect(clientMail.reply.mock.calls[0]?.[0].reply.body).toBe(NO_WAY_IN);
  });

  it('reports a router whose journal could not be read as a server error', async () => {
    const { deps, clientMail } = makeDeps({
      clientOpened: holdingTheJob,
      findPatches: async ({ machine_id }) =>
        machine_id === ROUTER_ID
          ? { data: null, error: new Error('down') }
          : { data: [], error: null },
    });

    expect(await handleResolveMail(doneRequest(), deps)).toEqual({
      status: 500,
      body: { error: 'mail_failed' },
    });
    expect(clientMail.complete).not.toHaveBeenCalled();
  });
});

describe('a mail on a file job is answered from the file it carries', () => {
  const FILE_JOB = Array.from({ length: 4000 }, (_unused, index) => index * 263 + 70000).find(
    (missionNumber) =>
      missionNumber % 256 >= 2 &&
      missionNumber % 256 <= 254 &&
      missionKind(missionNumber) === 'file',
  )!;
  const TERMS = missionTerms(FILE_JOB);
  const FILE = missionFileContent(FILE_JOB, 'handler-test-secret');
  const holdingTheJob = {
    outcome: 'opened',
    jobs: [{ number: FILE_JOB, state: 'accepted' }],
    late: [],
  };

  const fileRequest = (attachment?: { readonly name: string; readonly content: string }) =>
    inboxRequest({
      op: 'send',
      to: TERMS.client.handle,
      subject: 'the file',
      body: 'here it is',
      ...(attachment === undefined ? {} : { attachment }),
    });

  it('completes the job on the file laid, whatever name it travels under', async () => {
    const { deps, clientMail, sendMessage } = makeDeps({ clientOpened: holdingTheJob });

    expect(
      await handleResolveMail(fileRequest({ name: 'notes.txt', content: FILE }), deps),
    ).toEqual({ status: 200, body: { ok: true } });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(clientMail.complete).toHaveBeenCalledOnce();
    expect(clientMail.complete.mock.calls[0]?.[0]).toMatchObject({
      number: FILE_JOB,
      pay: TERMS.pay,
    });
  });

  it('says it is not the file asked for when the mail carries another', async () => {
    const { deps, clientMail } = makeDeps({ clientOpened: holdingTheJob });

    await handleResolveMail(fileRequest({ name: 'fw.bin', content: `${FILE}x` }), deps);

    expect(clientMail.complete).not.toHaveBeenCalled();
    expect(clientMail.reply.mock.calls[0]?.[0].reply.body).toBe(
      `That's not the file we asked for.\n\n-- ${TERMS.client.company}\n`,
    );
  });

  it('asks for the file when the mail carries none', async () => {
    const { deps, clientMail } = makeDeps({ clientOpened: holdingTheJob });

    await handleResolveMail(fileRequest(), deps);

    expect(clientMail.complete).not.toHaveBeenCalled();
    expect(clientMail.reply.mock.calls[0]?.[0].reply.body).toBe(
      `No file, no money. Send the file.\n\n-- ${TERMS.client.company}\n`,
    );
  });
});

describe('emailit.io deletes a message for whoever holds the password', () => {
  const deleteRequest = (fields: Record<string, unknown> = {}) =>
    inboxRequest({ op: 'delete', number: 2, ...fields });

  it('answers that the message is gone', async () => {
    const { deps } = makeDeps();

    expect(await handleResolveMail(deleteRequest(), deps)).toEqual({
      status: 200,
      body: { ok: true },
    });
  });

  it('asks the store for that number with the md5 of the password', async () => {
    const { deps, deleteMessage, openMessage } = makeDeps();

    await handleResolveMail(deleteRequest(), deps);

    expect(deleteMessage).toHaveBeenCalledWith({
      handle: 'neo',
      passwordMd5: md5('s3cret'),
      playerKey: BOB.publicKeyHex,
      number: 2,
    });
    expect(openMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['no_message', 404],
    ['login_failed', 401],
    ['throttled', 429],
  ])('passes on a refusal of %s as %i', async (outcome, status) => {
    const { deps } = makeDeps({
      deleteMessage: async () => ({ data: { outcome }, error: null }),
    });

    expect(await handleResolveMail(deleteRequest(), deps)).toEqual({
      status,
      body: { error: outcome },
    });
  });

  it('reports an answer it cannot read as a server error', async () => {
    const { deps } = makeDeps({
      deleteMessage: async () => ({ data: { outcome: 'opened' }, error: null }),
    });

    expect((await handleResolveMail(deleteRequest(), deps)).status).toBe(500);
  });

  it('reports a store it could not ask as a server error', async () => {
    const { deps } = makeDeps({
      deleteMessage: async () => ({ data: null, error: { message: 'connection refused' } }),
    });

    expect((await handleResolveMail(deleteRequest(), deps)).status).toBe(500);
  });

  it.each([0, 1.5, '2'])('turns away a message number of %o, asking nobody', async (number) => {
    const { deps, deleteMessage } = makeDeps();

    expect((await handleResolveMail(deleteRequest({ number }), deps)).status).toBe(400);
    expect(deleteMessage).not.toHaveBeenCalled();
  });
});

describe('emailit.io changes the password for whoever holds the old one', () => {
  const passwdRequest = (fields: Record<string, unknown> = {}) =>
    inboxRequest({ op: 'passwd', newPassword: 'n3wer', ...fields });

  it('answers that the password changed', async () => {
    const { deps } = makeDeps();

    expect(await handleResolveMail(passwdRequest(), deps)).toEqual({
      status: 200,
      body: { ok: true },
    });
  });

  it('hands the store the md5 of the old password and of the new, never either password', async () => {
    const { deps, changePassword, openInbox } = makeDeps();

    await handleResolveMail(passwdRequest(), deps);

    expect(changePassword).toHaveBeenCalledWith({
      handle: 'neo',
      passwordMd5: md5('s3cret'),
      playerKey: BOB.publicKeyHex,
      newPasswordMd5: md5('n3wer'),
    });
    expect(openInbox).not.toHaveBeenCalled();
  });

  it.each([
    ['login_failed', 401],
    ['throttled', 429],
  ])('passes on a refusal of %s as %i', async (outcome, status) => {
    const { deps } = makeDeps({
      changePassword: async () => ({ data: { outcome }, error: null }),
    });

    expect(await handleResolveMail(passwdRequest(), deps)).toEqual({
      status,
      body: { error: outcome },
    });
  });

  it('changes nothing while emailit.io will not come up', async () => {
    const { deps, changePassword } = makeDeps({
      journal: [
        {
          path: '/boot/vmlinuz',
          content: null,
          owner: 'root',
          permissions: null,
          node_type: null,
          updated_at: '2026-10-15T09:00:00.000Z',
          writer_key: BOB.publicKeyHex,
        },
      ],
    });

    expect((await handleResolveMail(passwdRequest(), deps)).status).toBe(404);
    expect(changePassword).not.toHaveBeenCalled();
  });

  it('reports a store it could not ask as a server error', async () => {
    const { deps } = makeDeps({
      changePassword: async () => ({ data: null, error: { message: 'connection refused' } }),
    });

    expect(await handleResolveMail(passwdRequest(), deps)).toEqual({
      status: 500,
      body: { error: 'mail_failed' },
    });
  });

  it('reports an answer it cannot read as a server error', async () => {
    const { deps } = makeDeps({
      changePassword: async () => ({ data: { outcome: 'deleted' }, error: null }),
    });

    expect((await handleResolveMail(passwdRequest(), deps)).status).toBe(500);
  });

  it('takes a new password of 4 characters, the shortest a sign-up takes', async () => {
    const { deps, changePassword } = makeDeps();

    expect((await handleResolveMail(passwdRequest({ newPassword: 'abcd' }), deps)).status).toBe(
      200,
    );
    expect(changePassword).toHaveBeenCalledOnce();
  });

  it.each([
    ['a 3-character new password', { newPassword: 'abc' }],
    ['no new password', { newPassword: undefined }],
  ])('turns away %s, asking nobody', async (_label, fields) => {
    const { deps, changePassword } = makeDeps();

    expect(await handleResolveMail(passwdRequest(fields), deps)).toEqual({
      status: 400,
      body: { error: 'payload_invalid' },
    });
    expect(changePassword).not.toHaveBeenCalled();
  });
});

describe('emailit.io is told what is wanted', () => {
  it('turns away a request that names no op, asking nobody', async () => {
    const { deps, openInbox } = makeDeps();
    const unnamed = signRequest(BOB, 'resolveMail', { handle: 'neo', password: 's3cret' });

    expect((await handleResolveMail(unnamed, deps)).status).toBe(400);
    expect(openInbox).not.toHaveBeenCalled();
  });
});

describe('a mail on a job that must be done unseen', () => {
  const STEALTH_JOB = (() => {
    for (let candidate = 70_000; candidate < 3_000_000; candidate++) {
      if (
        isMissionNumber(candidate) &&
        missionKind(candidate) === 'key' &&
        missionStealth(candidate) &&
        missionShape(candidate).frontBox === null
      ) {
        return candidate;
      }
    }
    throw new Error('no single-hop stealth key job');
  })();
  const client = missionTerms(STEALTH_JOB).client;
  const essid = missionEssid(STEALTH_JOB);
  const lan = generateHomeLan(essid);
  const keyBoxHost = lan.hosts.find(
    (host) => host.ip === `${lan.subnet}.${missionShape(STEALTH_JOB).keyBox.octet}`,
  )!;
  const KEY_BOX_ID = resolveLanHostIdentity(keyBoxHost, essid).machineId;

  /** The handler's deps with the key box's journal holding `authLog` as its auth.log, if any. */
  const depsWith = (authLog: string | null) =>
    makeDeps({
      clientOpened: {
        outcome: 'opened',
        jobs: [{ number: STEALTH_JOB, state: 'accepted' }],
        late: [],
      },
      findPatches: async ({ machine_id }) => ({
        data:
          machine_id === KEY_BOX_ID && authLog !== null
            ? [
                {
                  path: '/var/log/auth.log',
                  content: authLog,
                  owner: 'root',
                  permissions: null,
                  node_type: 'file',
                  updated_at: '2026-12-07T17:02:11.000Z',
                  writer_key: `ap:${essid}`,
                },
              ]
            : [],
        error: null,
      }),
    });
  const proofRequest = () =>
    inboxRequest({
      op: 'send',
      to: client.handle,
      subject: 'the job',
      body: `${missionKey(STEALTH_JOB, 'handler-test-secret')}\n`,
    });

  it('drops the job when a line was left on the box', async () => {
    const { deps, clientMail } = depsWith(
      'Dec  7 17:02:11 box sshd[1]: Accepted password for root from 195.1.2.3 port 5 ssh2\n',
    );

    expect(await handleResolveMail(proofRequest(), deps)).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(clientMail.complete).not.toHaveBeenCalled();
    expect(clientMail.drop).toHaveBeenCalledWith(
      expect.objectContaining({ handle: 'neo', number: STEALTH_JOB }),
    );
  });

  it('completes the job when the logs were emptied after', async () => {
    const { deps, clientMail } = depsWith('');

    await handleResolveMail(proofRequest(), deps);

    expect(clientMail.drop).not.toHaveBeenCalled();
    expect(clientMail.complete).toHaveBeenCalledWith(
      expect.objectContaining({ number: STEALTH_JOB, pay: missionTerms(STEALTH_JOB).pay }),
    );
  });
});
