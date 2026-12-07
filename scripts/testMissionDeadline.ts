// Wire-check for A JOB AGAINST THE CLOCK: some jobs must be finished within hours of the accept,
// and one let run past its time closes as a drop, the client's word landing with it. Driven end
// to end against a running `vercel dev` + supabase, accepting each job through the REAL board and
// mailing the REAL client door.
//
// Net-new under test (the locally-untypechecked api/ runtime and the store functions):
//   - ACCEPTING HOLDS THE JOB DUE. `hireme_accept` stores `due_at` two hours from the accept and
//     the client's late word; the briefing names that same moment, and the board shows it with
//     the time left.
//   - A BOARD READ CLOSES AN OVERDUE JOB. Staged past its time, the next read closes it
//     `abandoned`, lands one "Too late" mail, and holds its slot; a second read lands nothing
//     more.
//   - THE DAY A LATE JOB HOLDS ITS SLOT RUNS FROM WHEN IT FELL DUE. A job that fell due over a
//     day ago closes holding no slot at all.
//   - A PROOF MAIL CLOSES IT TOO. The right key mailed past the time: one "Too late" mail and
//     nothing more from the client, nothing paid.
//   - A DROP CLOSES IT TOO. Dropping a job already past its time finds no contract to drop, and
//     the one mail is the late one.
//   - IN TIME PAYS. The right key mailed in time completes the job at its pay, half as much
//     again as the kind's.
//   - TWO READS AT ONCE close an overdue job once.
//
// The key is derived here as `scripts/hireme.ts show` derives it, from MISSION_KEY_SECRET in the
// env; it is never printed.
//
// Usage (with v2 supabase + vercel dev running on 3100):
//   npx dotenv -e .env.development.local -- npx tsx scripts/testMissionDeadline.ts
//
// Exits 0 when all checks pass, 1 on failure, 2 on missing env or an unusable world.

import { randomBytes } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { signRequest } from '../src/core/signedRequest/sign.js';
import { generateIdentityIn } from '../src/test/factories/identityIn.js';
import { computeWorkstationId } from '../src/core/identity/workstation.js';
import { wifiPoolOf } from '../src/core/generation/generateWifi.js';
import { siteAddress } from '../src/core/generation/publisher.js';
import { RIDGEMONT } from '../src/core/generation/world.js';
import { HIREME_DOMAIN } from '../src/core/generation/fixedSites.js';
import { md5 } from '../src/core/generation/md5.js';
import {
  missionDeadlineHours,
  missionKind,
  missionStealth,
  missionTopology,
} from '../src/core/missions/missionShape.js';
import { missionTerms } from '../src/core/missions/missionTerms.js';
import { missionKey } from '../src/core/missions/missionSecret.js';
import { isMissionNumber } from '../src/core/missions/missionNetwork.js';
import { utcClock, utcDay } from '../src/core/hireme/dueTime.js';

const NETWORK = process.env.NETWORK_ENDPOINT ?? 'http://localhost:3100/api/network';
const WALLET = process.env.WALLET_ENDPOINT ?? 'http://localhost:3100/api/wallet';
const url = process.env.SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const missionSecret = process.env.MISSION_KEY_SECRET;

if (!url || !serviceKey || !missionSecret) {
  console.error('Missing env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, MISSION_KEY_SECRET');
  process.exit(2);
}

const sr = createClient(url, serviceKey, { auth: { persistSession: false } });

const results: { readonly pass: boolean }[] = [];
const check = (name: string, pass: boolean, detail: string) => {
  results.push({ pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  —  ${detail}`);
};

const post = async (
  endpoint: string,
  envelope: unknown,
): Promise<{ status: number; body: unknown }> => {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(envelope),
  });
  const body = await response.json().catch(() => null);
  return { status: response.status, body };
};

const contentOf = (body: unknown): string => {
  const content = (body as { content?: unknown } | null)?.content;
  return typeof content === 'string' ? content : '';
};

const HOUR_MS = 3_600_000;
const HIREME_IP = siteAddress(HIREME_DOMAIN) ?? '';
const RUN = Date.now().toString(36).slice(-6);
const TOO_LATE = 'Too late. The deal is off.';

const contractor = generateIdentityIn(RIDGEMONT);
const [homeEssid] = wifiPoolOf(RIDGEMONT);

/** Single-box key jobs wanted within two hours and not unseen, from 0x530000 up: a key job is
 *  paid on the key alone, so none needs a box rooted to prove it. */
const timedKeyJobs = (count: number): readonly number[] => {
  const found: number[] = [];
  for (let candidate = 0x530000; found.length < count && candidate < 0x600000; candidate += 1) {
    if (!isMissionNumber(candidate) || missionKind(candidate) !== 'key') continue;
    if (missionStealth(candidate) || missionDeadlineHours(candidate) !== 2) continue;
    if (missionTopology(candidate).frontBoxOctet === null) found.push(candidate);
  }
  if (found.length < count) throw new Error(`only ${found.length} timed key jobs`);
  return found;
};

const [READ_JOB, STALE_JOB, MAIL_JOB, DROP_JOB, PAY_JOB, RACE_JOB] = timedKeyJobs(6) as [
  number,
  number,
  number,
  number,
  number,
  number,
];
const ALL_NUMBERS = [READ_JOB, STALE_JOB, MAIL_JOB, DROP_JOB, PAY_JOB, RACE_JOB];

const walletOf = (missionNumber: number): string =>
  `jsc${md5(`${RUN}:${missionNumber}`)}${md5(String(missionNumber)).slice(0, 8)}`;

const fetchAt = (target: string, path: string, form?: string) =>
  post(
    NETWORK,
    signRequest(contractor, 'resolveHttpFetch', {
      target,
      port: 80,
      path,
      ...(form === undefined ? {} : { body: form }),
    }),
  );

/** A handle with a mailbox and a board, applied for through hireme.io's real door; its board's
 *  address. */
const boardFor = async (handle: string): Promise<string> => {
  const { error } = await sr.from('email_accounts').insert({
    handle,
    password_md5: md5('s3cret'),
    signed_up_by: contractor.publicKeyHex,
  });
  if (error) throw new Error(`account insert failed: ${error.message}`);
  await fetchAt(HIREME_IP, '/apply', `email=${handle}`);
  const board = await sr.from('hireme_boards').select('address').eq('handle', handle).maybeSingle();
  if (board.error || board.data === null) throw new Error(`no board for ${handle}`);
  return (board.data as { address: string }).address;
};

type Hired = { readonly handle: string; readonly board: string; readonly missionNumber: number };

/** A fresh handle accepting `missionNumber` through its board, offered as a read would offer it. */
const hire = async (name: string, missionNumber: number): Promise<Hired> => {
  const handle = `${name}${RUN}`;
  const board = await boardFor(handle);
  const ref = randomBytes(3).toString('hex');
  const offered = await sr
    .from('hireme_missions')
    .insert({ number: missionNumber, handle, state: 'offered', ref });
  if (offered.error) throw new Error(`offer insert failed: ${offered.error.message}`);
  const accepted = await fetchAt(board, '/accept', `offer=${ref}`);
  if (accepted.status !== 200) throw new Error(`accept answered ${accepted.status}`);
  return { handle, board, missionNumber };
};

type Row = {
  state: string;
  accepted_at: string | null;
  closed_at: string | null;
  due_at: string | null;
  late_body: string | null;
};

const rowOf = async (missionNumber: number): Promise<Row | null> => {
  const { data } = await sr
    .from('hireme_missions')
    .select('state, accepted_at, closed_at, due_at, late_body')
    .eq('number', missionNumber)
    .maybeSingle();
  return data as Row | null;
};

/** Put a held job's deadline `agoMs` in the past, as if that long had gone by. */
const fallDue = async (missionNumber: number, agoMs: number) => {
  const { error } = await sr
    .from('hireme_missions')
    .update({ due_at: new Date(Date.now() - agoMs).toISOString() })
    .eq('number', missionNumber);
  if (error) throw new Error(`staging the deadline failed: ${error.message}`);
};

type Message = { sender: string; subject: string; body: string };

const inboxOf = async (handle: string): Promise<readonly Message[]> => {
  const { data, error } = await sr
    .from('email_messages')
    .select('sender, subject, body')
    .eq('handle', handle)
    .order('number', { ascending: true });
  if (error) throw new Error(`inbox read failed: ${error.message}`);
  return (data ?? []) as Message[];
};

const lateMails = async (handle: string): Promise<readonly Message[]> =>
  (await inboxOf(handle)).filter((message) => message.body.startsWith(TOO_LATE));

const offersOn = (page: string): number => [...page.matchAll(/Ref: [0-9a-f]{6}/g)].length;

const mailKey = (hired: Hired) =>
  post(
    NETWORK,
    signRequest(contractor, 'resolveMail', {
      op: 'send',
      password: 's3cret',
      handle: hired.handle,
      to: missionTerms(hired.missionNumber).client.handle,
      subject: 'done',
      body: `${missionKey(hired.missionNumber, missionSecret)}\n${walletOf(hired.missionNumber)}\n`,
    }),
  );

const balanceOf = async (address: string): Promise<number> => {
  const answer = await post(WALLET, { action: 'balance', address });
  const balance = (answer.body as { balance?: unknown } | null)?.balance;
  return typeof balance === 'number' ? balance : -1;
};

const cleanup = async () => {
  // Boards, contracts and messages go with their accounts.
  await sr.from('hireme_missions').delete().in('number', ALL_NUMBERS);
  await sr.from('email_accounts').delete().eq('signed_up_by', contractor.publicKeyHex);
  await sr.from('email_sends').delete().eq('player_key', contractor.publicKeyHex);
  await sr.from('sessions').delete().eq('player_key', contractor.publicKeyHex);
  await sr.from('home_network_occupants').delete().eq('owner_key', contractor.publicKeyHex);
  await sr.from('network_lan_leases').delete().eq('owner_key', contractor.publicKeyHex);
  for (const missionNumber of ALL_NUMBERS) {
    await sr.from('wallet_transfers').delete().eq('to_address', walletOf(missionNumber));
    await sr.from('wallet_balances').delete().eq('address', walletOf(missionNumber));
  }
};

const acceptHoldsTheJobDue = async () => {
  const before = Date.now();
  const hired = await hire('clock', READ_JOB);
  const row = await rowOf(READ_JOB);
  const due = Date.parse(row?.due_at ?? '');
  const accepted = Date.parse(row?.accepted_at ?? '');
  check(
    'accepting a job wanted within two hours holds it due two hours from the accept',
    row?.state === 'accepted' &&
      Math.abs(due - (accepted + 2 * HOUR_MS)) < 5000 &&
      due >= before + 2 * HOUR_MS - 5000 &&
      row.late_body?.startsWith(TOO_LATE) === true,
    `state ${row?.state}, due ${row?.due_at}, accepted ${row?.accepted_at}`,
  );

  const briefing = (await inboxOf(hired.handle)).find((message) =>
    message.body.includes('You have until'),
  );
  const said = `You have until ${utcClock(due)} UTC on ${utcDay(due)}. After that, the deal is off.`;
  check(
    'the briefing names the very moment the store holds',
    briefing?.body.includes(said) === true,
    briefing?.body.split('\n').find((line) => line.startsWith('You have until')) ?? 'no line',
  );

  const page = contentOf((await fetchAt(hired.board, '/')).body);
  check(
    'the board shows the current contract due, and the time left',
    page.includes(`Due ${utcClock(due)} UTC · 1h 59m left`) ||
      page.includes(`Due ${utcClock(due)} UTC · 2h 0m left`),
    page.match(/Due [^<]*/)?.[0] ?? 'no due line',
  );

  await fallDue(READ_JOB, 60_000);
  const read = await fetchAt(hired.board, '/');
  const closed = await rowOf(READ_JOB);
  const late = await lateMails(hired.handle);
  const terms = missionTerms(READ_JOB);
  check(
    'a board read past the time closes the job as dropped, landing the late word once',
    read.status === 200 &&
      closed?.state === 'abandoned' &&
      closed.closed_at !== null &&
      Date.parse(closed.closed_at) === Date.parse(closed.due_at ?? '') &&
      late.length === 1 &&
      late[0]?.sender === `${terms.client.handle}@emailit.io` &&
      late[0]?.subject === `Contract: ${terms.targetCompany}` &&
      !contentOf(read.body).includes('Current contract'),
    `read ${read.status}, state ${closed?.state}, closed ${closed?.closed_at}, ${late.length} late mails`,
  );

  const again = await fetchAt(hired.board, '/');
  check(
    'the late job holds its slot, and a second read lands nothing more',
    offersOn(contentOf(again.body)) === 2 && (await lateMails(hired.handle)).length === 1,
    `${offersOn(contentOf(again.body))} offers, ${(await lateMails(hired.handle)).length} late mails`,
  );
};

const aDayLateHoldsNoSlot = async () => {
  const hired = await hire('stale', STALE_JOB);
  await fallDue(STALE_JOB, 25 * HOUR_MS);
  const read = await fetchAt(hired.board, '/');
  const row = await rowOf(STALE_JOB);
  check(
    'a job that fell due over a day ago closes holding no slot: the board fills to three',
    row?.state === 'abandoned' &&
      offersOn(contentOf(read.body)) === 3 &&
      (await lateMails(hired.handle)).length === 1,
    `state ${row?.state}, ${offersOn(contentOf(read.body))} offers`,
  );
};

const aLateMailIsAnsweredOnce = async () => {
  const hired = await hire('mailer', MAIL_JOB);
  await fallDue(MAIL_JOB, 60_000);
  const before = (await inboxOf(hired.handle)).length;
  const mailed = await mailKey(hired);
  const inbox = await inboxOf(hired.handle);
  check(
    'the right key mailed past the time is answered by the late word alone, nothing paid',
    mailed.status === 200 &&
      (await rowOf(MAIL_JOB))?.state === 'abandoned' &&
      inbox.length === before + 1 &&
      inbox.at(-1)?.body.startsWith(TOO_LATE) === true &&
      (await balanceOf(walletOf(MAIL_JOB))) <= 0,
    `mail ${mailed.status}, ${inbox.length - before} new mails: ${inbox.at(-1)?.body.split('\n')[0]}`,
  );
};

const aLateDropFindsNothing = async () => {
  const hired = await hire('dropper', DROP_JOB);
  await fallDue(DROP_JOB, 60_000);
  const dropped = await fetchAt(hired.board, '/drop', 'confirm=yes');
  const inbox = await inboxOf(hired.handle);
  check(
    'dropping a job past its time finds no contract, and the one mail is the late one',
    dropped.status === 200 &&
      contentOf(dropped.body).includes('You have no current contract.') &&
      (await lateMails(hired.handle)).length === 1 &&
      !inbox.some((message) => message.body.startsWith('Understood.')),
    `drop ${dropped.status}, state ${(await rowOf(DROP_JOB))?.state}`,
  );
};

const inTimePays = async () => {
  const hired = await hire('payee', PAY_JOB);
  const { pay, kind } = missionTerms(PAY_JOB);
  const mailed = await mailKey(hired);
  check(
    'the right key mailed in time completes the job at its pay',
    mailed.status === 200 &&
      kind.endsWith(', within 2 hours') &&
      (await rowOf(PAY_JOB))?.state === 'completed' &&
      (await balanceOf(walletOf(PAY_JOB))) === pay &&
      (await lateMails(hired.handle)).length === 0,
    `mail ${mailed.status}, state ${(await rowOf(PAY_JOB))?.state}, balance ${await balanceOf(walletOf(PAY_JOB))} of ${pay}`,
  );
};

const twoReadsCloseItOnce = async () => {
  const hired = await hire('racer', RACE_JOB);
  await fallDue(RACE_JOB, 60_000);
  const reads = await Promise.all([fetchAt(hired.board, '/'), fetchAt(hired.board, '/')]);
  check(
    'two reads at once close an overdue job once',
    reads.every((read) => read.status === 200) &&
      (await rowOf(RACE_JOB))?.state === 'abandoned' &&
      (await lateMails(hired.handle)).length === 1,
    `reads ${reads.map((read) => read.status).join(', ')}, ${(await lateMails(hired.handle)).length} late mails`,
  );
};

const main = async () => {
  if (homeEssid === undefined || HIREME_IP === '') {
    console.error('the world does not hold what this check assumes');
    process.exit(2);
  }
  await cleanup();

  const joined = await post(
    NETWORK,
    signRequest(contractor, 'registerNetwork', {
      essid: homeEssid,
      workstation_machine_id: computeWorkstationId('newbie', contractor.publicKeyHex),
      workstation_username: 'newbie',
      workstation_machine_name: 'newbie',
      workstation_root_hash: md5('newbie-root-secret'),
    }),
  );
  if (joined.status !== 200) {
    console.error(`Could not put the contractor on a network: status ${joined.status}`);
    process.exit(2);
  }

  await acceptHoldsTheJobDue();
  await aDayLateHoldsNoSlot();
  await aLateMailIsAnsweredOnce();
  await aLateDropFindsNothing();
  await inTimePays();
  await twoReadsCloseItOnce();

  await cleanup();

  const failed = results.filter((result) => !result.pass).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed === 0 ? 0 : 1);
};

main().catch(async (error: unknown) => {
  console.error(error instanceof Error ? error.message : 'the check crashed');
  await cleanup();
  process.exit(1);
});
