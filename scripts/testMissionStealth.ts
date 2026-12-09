// Wire-check for A JOB THAT MUST BE DONE UNSEEN: the client, about to pay, reads the logs of the
// machine the job needed rooted against that machine as it was born, and calls the deal off when
// anyone was in. Driven end to end against a running `vercel dev` + supabase, accepting each job
// through the REAL board (or staging it through the REAL `scripts/hireme.ts`) and working it
// through the REAL /api endpoints.
//
// Net-new under test (the locally-untypechecked api/ runtime):
//   - ACCEPTING WRITES THE STAFF'S LINES: the board's accept leaves the target's live logs holding
//     its staff's lines, under the staff's key, and a login's line lands after them.
//   - THE LOGIN'S OWN LINES GIVE THE CONTRACTOR AWAY: the target rooted over :2222, the key mailed,
//     and the job closes as dropped, nothing minted, the client saying the deal is off; a later
//     mail is told there is no contract.
//   - EMPTIED LOGS ARE SEEN: every log emptied as root reads as plainly as the login left alone.
//   - LOGS CUT BACK TO THE STAFF'S LINES PAY: the job completes at its unseen pay, half as much
//     again, and a later login lands its one line after the staff's.
//   - A STAFF LINE CUT WITH THE REST IS SEEN.
//   - A JOB WITH NO STAFF LINES (taken before they were written) still pays with its logs emptied.
//   - THE OPERATOR'S STAGING WRITES THE STAFF'S LINES too, as the board does.
//   - A PORTFORWARD JOB'S ROUTER is born with its admin's lines too: rooted over its own :22 and
//     the forward written, its logs emptied are seen, and cut back to the admin's lines pay.
//   - THE LOGS ARE READ ONLY ONCE THE JOB IS DONE: on a destroy job, a mail with the file still
//     there is a miss and leaves the job open, dirty logs and all; the file removed, the next mail
//     closes the job as dropped.
//
// The key is derived here as `scripts/hireme.ts show` derives it, from MISSION_KEY_SECRET in the
// env; it is never printed.
//
// Usage (with v2 supabase + vercel dev running on 3100):
//   npx dotenv -e .env.development.local -- npx tsx scripts/testMissionStealth.ts
//
// Exits 0 when all checks pass, 1 on failure, 2 on missing env or an unusable world.

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { signRequest } from '../src/core/signedRequest/sign.js';
import type { Identity } from '../src/core/commands/types.js';
import { generateIdentityIn } from '../src/test/factories/identityIn.js';
import { computeWorkstationId } from '../src/core/identity/workstation.js';
import { computeApGatewayId } from '../src/core/identity/router.js';
import { generateHomeLan } from '../src/core/generation/generateHomeLan.js';
import { buildApGatewayBaseFs } from '../src/core/generation/routerFs.js';
import { wifiPoolOf } from '../src/core/generation/generateWifi.js';
import { machineIdForLanHost } from '../src/core/generation/lanTopology.js';
import { RIDGEMONT } from '../src/core/generation/world.js';
import { siteAddress } from '../src/core/generation/publisher.js';
import { HIREME_DOMAIN } from '../src/core/generation/fixedSites.js';
import { staffLogWriterKey } from '../src/core/logging/staffLogWriter.js';
import { AUTH_LOG_PERMISSIONS } from '../src/core/logging/authLog.js';
import { md5 } from '../src/core/generation/md5.js';
import {
  DEFAULT_WORDLIST,
  WORDLIST_PATH,
  formatWordlist,
} from '../src/core/wordlist/defaultWordlist.js';
import {
  missionDeadlineHours,
  missionShape,
  missionStealth,
  type MissionKind,
} from '../src/core/missions/missionShape.js';
import { missionTerms } from '../src/core/missions/missionTerms.js';
import { portforwardJob } from '../src/core/missions/portforwardJob.js';
import {
  RULES_V4_PATH,
  RULES_V4_PERMISSIONS,
  readRulesV4,
  withForward,
} from '../src/core/network/iptablesRules.js';
import { missionKey } from '../src/core/missions/missionSecret.js';
import { missionFilePath } from '../src/core/missions/missionFileItem.js';
import {
  isMissionNumber,
  missionAddressForNumber,
  missionEssid,
} from '../src/core/missions/missionNetwork.js';

const NETWORK = process.env.NETWORK_ENDPOINT ?? 'http://localhost:3100/api/network';
const SESSIONS = process.env.SESSIONS_ENDPOINT ?? 'http://localhost:3100/api/sessions';
const PATCHES = process.env.PATCHES_ENDPOINT ?? 'http://localhost:3100/api/patches';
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

const field = (body: unknown, name: string): unknown =>
  (body as Record<string, unknown> | null)?.[name];

const crackedOf = (body: unknown): readonly { username: string; password: string }[] =>
  (field(body, 'cracked') ?? []) as readonly { username: string; password: string }[];

// `shell: true` so Windows resolves `npx.cmd`; the args carry no spaces, so quoting is moot.
const runHireme = (args: readonly string[]): string =>
  execFileSync('npx', ['tsx', 'scripts/hireme.ts', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: true,
  }).trim();

const SSH_PORT = 2222;
const ROUTER_SSH_PORT = 22;
const RUN = Date.now().toString(36).slice(-6);

/** The first single-hop stealth jobs of `kind` from 400,000 up whose target (on a portforward
 *  job, whose router) falls to hydra, so its root is on the list every player has, and with no
 *  deadline to race. */
const stealthJobs = (kind: MissionKind, count: number): readonly number[] => {
  const found: number[] = [];
  for (let candidate = 400000; candidate < 2_000_000 && found.length < count; candidate += 1) {
    if (!isMissionNumber(candidate) || !missionStealth(candidate)) continue;
    if (missionDeadlineHours(candidate) !== null) continue;
    const shape = missionShape(candidate);
    const route = kind === 'portforward' ? shape.routerRoute : shape.keyBox.route;
    if (shape.kind === kind && shape.frontBox === null && route === 'hydra') {
      found.push(candidate);
    }
  }
  if (found.length < count) throw new Error(`only ${found.length} stealth ${kind} jobs`);
  return found;
};

const [SEEN_KEY_JOB, EMPTIED_KEY_JOB, TRIMMED_KEY_JOB, CUT_KEY_JOB, BARE_KEY_JOB] = stealthJobs(
  'key',
  5,
) as [number, number, number, number, number];
const [DESTROY_JOB] = stealthJobs('destroy', 1) as [number];
const [EMPTIED_ROUTER_JOB, TRIMMED_ROUTER_JOB] = stealthJobs('portforward', 2) as [number, number];

type Job = {
  readonly missionNumber: number;
  readonly label: string;
  readonly handle: string;
  readonly address: string;
  /** The machine whose logs the client reads: the key box, or a portforward job's router. */
  readonly target: string;
  /** The port the contractor's ssh reaches the target on. */
  readonly sshPort: number;
  readonly gateway: string;
  readonly wallet: string;
  /** The key the target's staff lines are written under. */
  readonly staffKey: string;
};

const jobOf = (missionNumber: number, label: string, index: number): Job => {
  const essid = missionEssid(missionNumber);
  const lan = generateHomeLan(essid);
  const octet = missionShape(missionNumber).keyBox.octet;
  const host = lan.hosts.find((candidate) => candidate.ip === `${lan.subnet}.${octet}`);
  if (host === undefined) throw new Error(`no host at .${octet} on ${essid}`);
  const onRouter = missionShape(missionNumber).kind === 'portforward';
  return {
    missionNumber,
    label,
    handle: `unseen${index}${RUN}`,
    address: missionAddressForNumber(missionNumber) ?? '',
    target: onRouter ? computeApGatewayId(essid) : machineIdForLanHost(host, essid),
    sshPort: onRouter ? ROUTER_SSH_PORT : SSH_PORT,
    gateway: computeApGatewayId(essid),
    wallet: `jsc${md5(`${RUN}:${missionNumber}`)}${md5(String(missionNumber)).slice(0, 8)}`,
    staffKey: staffLogWriterKey(essid),
  };
};

const SEEN_KEY = jobOf(SEEN_KEY_JOB, 'a key job, its login left in the logs', 0);
const EMPTIED_KEY = jobOf(EMPTIED_KEY_JOB, 'a key job, its logs emptied', 1);
const TRIMMED_KEY = jobOf(TRIMMED_KEY_JOB, "a key job, its logs cut back to the staff's lines", 2);
const CUT_KEY = jobOf(CUT_KEY_JOB, 'a key job, a staff line cut with the rest', 3);
const BARE_KEY = jobOf(BARE_KEY_JOB, 'a key job with no staff lines, its logs emptied', 4);
const DESTROY = jobOf(DESTROY_JOB, 'a destroy job, its logs left dirty', 5);
const EMPTIED_ROUTER = jobOf(EMPTIED_ROUTER_JOB, "a portforward job, its router's logs emptied", 6);
const TRIMMED_ROUTER = jobOf(
  TRIMMED_ROUTER_JOB,
  "a portforward job, its router's logs cut back to the admin's lines",
  7,
);
const ALL_JOBS = [
  SEEN_KEY,
  EMPTIED_KEY,
  TRIMMED_KEY,
  CUT_KEY,
  BARE_KEY,
  DESTROY,
  EMPTIED_ROUTER,
  TRIMMED_ROUTER,
] as const;
const HIREME_IP = siteAddress(HIREME_DOMAIN) ?? '';

const contractor = generateIdentityIn(RIDGEMONT);
const [homeEssid] = wifiPoolOf(RIDGEMONT);
const workstationOf = (player: Identity): string =>
  computeWorkstationId('newbie', player.publicKeyHex);

const SEEN = 'They know someone was in. The deal is off.';
const NO_CONTRACT = 'We have no contract with you.';
const NOT_GONE = "We can't confirm that file is gone. Not gone, no money.";

const joinHome = async (player: Identity): Promise<number> => {
  const joined = await post(
    NETWORK,
    signRequest(player, 'registerNetwork', {
      essid: homeEssid,
      workstation_machine_id: workstationOf(player),
      workstation_username: 'newbie',
      workstation_machine_name: 'newbie',
      workstation_root_hash: md5('newbie-root-secret'),
    }),
  );
  return joined.status;
};

const seedWordlist = async (player: Identity) => {
  const { error } = await sr.from('patches').upsert(
    {
      machine_id: workstationOf(player),
      path: WORDLIST_PATH,
      writer_key: player.publicKeyHex,
      content: formatWordlist(DEFAULT_WORDLIST),
      owner: 'root',
      node_type: 'file',
      permissions: { read: ['root', 'user', 'guest'], write: ['root'], execute: [] },
    },
    { onConflict: 'machine_id,path,writer_key' },
  );
  if (error) throw new Error(`seed of the word list failed: ${error.message}`);
};

/** The contractor sweeps the target's ssh port for root and logs in as it over ssh: the sweep's
 *  failures and the login each land a line in the target's auth.log. */
const rootOverSsh = async (job: Job, name: string) => {
  const sweep = await post(
    SESSIONS,
    signRequest(contractor, 'hydraCrack', {
      essid: homeEssid,
      target_ip: job.address,
      service: 'ssh',
      caller_machine_id: workstationOf(contractor),
      port: job.sshPort,
    }),
  );
  const password = crackedOf(sweep.body).find(({ username }) => username === 'root')?.password;
  const shell = await sshAsRoot(job, name, password ?? '');
  return {
    status: shell.status,
    password,
    detail: `sweep ${sweep.status}, ssh ${shell.status}`,
  };
};

/** The contractor's ssh to the target as root with a known password: one line in auth.log. */
const sshAsRoot = (job: Job, name: string, password: string) =>
  post(
    SESSIONS,
    signRequest(contractor, 'authCreateSessionPublic', {
      session_id: `ssh-${name}-${RUN}`,
      target: job.address,
      port: job.sshPort,
      username: 'root',
      password,
      parent_session_id: null,
      source_ip: null,
      kind: 'ssh',
    }),
  );

/** Every log under /var/log on the target as a reader sees it: the newest row at each path. */
const logsOn = async (job: Job): Promise<ReadonlyMap<string, string | null>> => {
  const { data, error } = await sr
    .from('patches')
    .select('path, content, updated_at')
    .eq('machine_id', job.target)
    .like('path', '/var/log/%')
    .order('updated_at', { ascending: true });
  if (error) throw new Error(`log read failed: ${error.message}`);
  const rows = (data ?? []) as readonly { path: string; content: string | null }[];
  return new Map(rows.map(({ path, content }) => [path, content]));
};

/** The target's live logs as its staff left them: the rows under the staff's key, by path. */
const staffLinesOn = async (job: Job): Promise<ReadonlyMap<string, string>> => {
  const { data, error } = await sr
    .from('patches')
    .select('path, content')
    .eq('machine_id', job.target)
    .eq('writer_key', job.staffKey);
  if (error) throw new Error(`staff read failed: ${error.message}`);
  const rows = (data ?? []) as readonly { path: string; content: string | null }[];
  return new Map(rows.map(({ path, content }) => [path, content ?? '']));
};

const linesOf = (content: string): readonly string[] => content.split('\n').filter(Boolean);

/** Every log on the target written back as root to hold `staffContent` of it: what a careful
 *  contractor's `head -n` and `>` leave. */
const cutBackAsRoot = async (job: Job, staffContent: (path: string, staff: string) => string) => {
  const staff = await staffLinesOn(job);
  const paths = [...new Set([...(await logsOn(job)).keys(), ...staff.keys()])];
  return Promise.all(
    paths.map((path) => writeAsRoot(job, path, staffContent(path, staff.get(path) ?? ''))),
  );
};

/** A root's write of `content` at `path` on the target, as the contractor would `>` it. */
const writeAsRoot = (job: Job, path: string, content: string) =>
  post(
    PATCHES,
    signRequest(contractor, 'upsertPatch', {
      machine_id: job.target,
      path,
      content,
      owner: 'root',
      is_new: false,
      node_type: 'file',
      permissions: AUTH_LOG_PERMISSIONS,
    }),
  );

const removeAsRoot = (job: Job, path: string) =>
  post(
    PATCHES,
    signRequest(contractor, 'removePatch', { machine_id: job.target, path, owner: 'root' }),
  );

const mailClient = (job: Job, body: string) =>
  post(
    NETWORK,
    signRequest(contractor, 'resolveMail', {
      op: 'send',
      password: 's3cret',
      handle: job.handle,
      to: missionTerms(job.missionNumber).client.handle,
      subject: 'done',
      body,
    }),
  );

/** The last mail in the handle's inbox, which is the client's answer to the last send. */
const lastReply = async (job: Job): Promise<string> => {
  const { data, error } = await sr
    .from('email_messages')
    .select('body')
    .eq('handle', job.handle)
    .order('number', { ascending: false })
    .limit(1);
  if (error) throw new Error(`inbox read failed: ${error.message}`);
  return ((data ?? []) as readonly { body: string }[])[0]?.body ?? '';
};

const stateOf = async (job: Job): Promise<string | null> => {
  const { data } = await sr
    .from('hireme_missions')
    .select('state')
    .eq('number', job.missionNumber)
    .maybeSingle();
  return (data as { state?: string } | null)?.state ?? null;
};

const balanceOf = async (address: string): Promise<number> => {
  const answer = await post(WALLET, { action: 'balance', address });
  const balance = field(answer.body, 'balance');
  return typeof balance === 'number' ? balance : -1;
};

const fetchAt = (target: string, path: string, form: string) =>
  post(
    NETWORK,
    signRequest(contractor, 'resolveHttpFetch', { target, port: 80, path, body: form }),
  );

const openMailbox = async (job: Job) => {
  const { error } = await sr.from('email_accounts').insert({
    handle: job.handle,
    password_md5: md5('s3cret'),
    signed_up_by: contractor.publicKeyHex,
  });
  if (error) throw new Error(`mailbox insert failed: ${error.message}`);
};

/** The job taken through the handle's own board, applied for at hireme.io's real door and
 *  offered as a read of the board would offer it. */
const stage = async (job: Job) => {
  await openMailbox(job);
  await fetchAt(HIREME_IP, '/apply', `email=${job.handle}`);
  const board = await sr
    .from('hireme_boards')
    .select('address')
    .eq('handle', job.handle)
    .maybeSingle();
  if (board.error || board.data === null) throw new Error(`no board for ${job.handle}`);
  const ref = randomBytes(3).toString('hex');
  const offered = await sr
    .from('hireme_missions')
    .insert({ number: job.missionNumber, handle: job.handle, state: 'offered', ref });
  if (offered.error) throw new Error(`offer insert failed: ${offered.error.message}`);
  const accepted = await fetchAt(
    (board.data as { address: string }).address,
    '/accept',
    `offer=${ref}`,
  );
  if (accepted.status !== 200) throw new Error(`accept answered ${accepted.status}`);
  console.log(`\n${job.label}: job ${job.missionNumber} at ${job.address}`);
};

/** The job staged by the operator's desk instead of a board. */
const stageByOperator = async (job: Job) => {
  await openMailbox(job);
  runHireme(['accept', job.handle, '--number', String(job.missionNumber)]);
  console.log(`\n${job.label}: job ${job.missionNumber} at ${job.address}`);
};

const cleanup = async () => {
  await sr
    .from('hireme_missions')
    .delete()
    .in(
      'number',
      ALL_JOBS.map((job) => job.missionNumber),
    );
  await sr.from('email_accounts').delete().eq('signed_up_by', contractor.publicKeyHex);
  await sr.from('email_sends').delete().eq('player_key', contractor.publicKeyHex);
  const machines = ALL_JOBS.flatMap((job) => [job.target, job.gateway]);
  for (const machineId of [workstationOf(contractor), ...machines]) {
    await sr.from('patches').delete().eq('machine_id', machineId);
  }
  await sr.from('sessions').delete().eq('player_key', contractor.publicKeyHex);
  await sr.from('home_network_occupants').delete().eq('owner_key', contractor.publicKeyHex);
  await sr.from('network_lan_leases').delete().eq('owner_key', contractor.publicKeyHex);
  for (const job of ALL_JOBS) {
    await sr.from('wallet_transfers').delete().eq('to_address', job.wallet);
    await sr.from('wallet_balances').delete().eq('address', job.wallet);
  }
};

/** What the job's client is mailed once it is done: the key, or on a portforward job, word that
 *  the forward is open. Either way, the wallet to pay. */
const keyMail = (job: Job): string =>
  missionShape(job.missionNumber).kind === 'portforward'
    ? `it is open\n${job.wallet}\n`
    : `${missionKey(job.missionNumber, missionSecret)}\n${job.wallet}\n`;

/** A root's save of the router's forwards, as `nano` writes it: the ones it was born with, plus
 *  the port the job names sent to the machine it wants reached. */
const saveForward = (job: Job) => {
  const { machine, publicPort } = portforwardJob(job.missionNumber);
  const { subnet } = generateHomeLan(missionEssid(job.missionNumber));
  const seedRules = readRulesV4(buildApGatewayBaseFs(missionEssid(job.missionNumber)));
  return post(
    PATCHES,
    signRequest(contractor, 'upsertPatch', {
      machine_id: job.gateway,
      path: RULES_V4_PATH,
      content: withForward(seedRules, publicPort, {
        internalIp: `${subnet}.${missionShape(job.missionNumber).keyBox.octet}`,
        internalPort: machine.insidePort,
      }),
      owner: 'root',
      is_new: false,
      node_type: 'file',
      permissions: RULES_V4_PERMISSIONS,
    }),
  );
};

const workTheSeenKeyJob = async () => {
  const job = SEEN_KEY;
  await stage(job);
  const staff = await staffLinesOn(job);
  const staffAuth = linesOf(staff.get('/var/log/auth.log') ?? '');
  check(
    "accepting through the board writes the target's live logs its staff's lines",
    staff.size >= 3 && staffAuth.length > 0,
    `${staff.size} logs under ${job.staffKey}, auth.log ${staffAuth.length} lines`,
  );

  const rooted = await rootOverSsh(job, 'seen');
  const authLog = linesOf((await logsOn(job)).get('/var/log/auth.log') ?? '');
  check(
    "rooting the target over :2222 leaves its login in auth.log, after the staff's lines",
    rooted.status === 200 &&
      authLog.slice(0, staffAuth.length).join('\n') === staffAuth.join('\n') &&
      authLog.slice(staffAuth.length).some((line) => line.includes('Accepted password for root')),
    `${rooted.detail}, auth.log ${authLog.length} lines`,
  );

  const mailed = await mailClient(job, keyMail(job));
  check(
    'the right key with the login still in the logs calls the deal off: dropped, nothing paid',
    mailed.status === 200 &&
      (await stateOf(job)) === 'abandoned' &&
      (await lastReply(job)).startsWith(SEEN) &&
      (await balanceOf(job.wallet)) <= 0,
    `mail ${mailed.status}, state ${await stateOf(job)}, balance ${await balanceOf(job.wallet)}`,
  );

  const again = await mailClient(job, keyMail(job));
  check(
    'the same key again is told there is no contract',
    again.status === 200 &&
      (await lastReply(job)).startsWith(NO_CONTRACT) &&
      (await balanceOf(job.wallet)) <= 0,
    `mail ${again.status}, reply ${(await lastReply(job)).split('\n')[0]}`,
  );
};

/** The job's key and wallet mailed, the client answering that the deal is off. */
const checkSeen = async (job: Job, name: string, detail: string) => {
  const mailed = await mailClient(job, keyMail(job));
  check(
    name,
    mailed.status === 200 &&
      (await stateOf(job)) === 'abandoned' &&
      (await lastReply(job)).startsWith(SEEN) &&
      (await balanceOf(job.wallet)) <= 0,
    `${detail}, mail ${mailed.status}, state ${await stateOf(job)}`,
  );
};

/** The job's key and wallet mailed, the job completing at its unseen pay. */
const checkPaid = async (job: Job, name: string, detail: string) => {
  const { pay, kind } = missionTerms(job.missionNumber);
  const mailed = await mailClient(job, keyMail(job));
  check(
    name,
    mailed.status === 200 &&
      kind.endsWith(', unseen') &&
      (await stateOf(job)) === 'completed' &&
      (await balanceOf(job.wallet)) === pay,
    `${detail}, mail ${mailed.status}, state ${await stateOf(job)}, balance ${await balanceOf(job.wallet)} of ${pay}`,
  );
};

const allAnswered = (answers: readonly { status: number }[]): boolean =>
  answers.length > 0 && answers.every((answer) => answer.status === 200);

const workTheEmptiedKeyJob = async () => {
  const job = EMPTIED_KEY;
  await stage(job);
  const rooted = await rootOverSsh(job, 'emptied');
  const emptied = await cutBackAsRoot(job, () => '');
  await checkSeen(
    job,
    "every log emptied, the staff's lines with the login's, calls the deal off",
    `${rooted.detail}, ${emptied.length} logs emptied ${allAnswered(emptied) ? 'ok' : 'FAILED'}`,
  );
};

const workTheTrimmedKeyJob = async () => {
  const job = TRIMMED_KEY;
  await stage(job);
  const rooted = await rootOverSsh(job, 'trimmed');
  const trimmed = await cutBackAsRoot(job, (_path, staff) => staff);
  await checkPaid(
    job,
    "every log cut back to its staff's lines pays the unseen pay",
    `${rooted.detail}, ${trimmed.length} logs cut back ${allAnswered(trimmed) ? 'ok' : 'FAILED'}`,
  );

  // A plain login with the word already cracked, so it writes one line: the sweep's own lines,
  // which would come back if the cut had not stuck, are many.
  const staffAuth = linesOf((await staffLinesOn(job)).get('/var/log/auth.log') ?? '');
  const relogged = await sshAsRoot(job, 'trimmed-again', rooted.password ?? '');
  const authLog = linesOf((await logsOn(job)).get('/var/log/auth.log') ?? '');
  check(
    "a log cut back stays cut back: a later login lands one line after the staff's",
    relogged.status === 200 &&
      authLog.length === staffAuth.length + 1 &&
      authLog.slice(0, -1).join('\n') === staffAuth.join('\n') &&
      authLog.at(-1)!.includes('Accepted password'),
    `ssh ${relogged.status}, auth.log ${authLog.length} lines over ${staffAuth.length} staff`,
  );
};

const workTheCutKeyJob = async () => {
  const job = CUT_KEY;
  await stage(job);
  const rooted = await rootOverSsh(job, 'cut');
  // auth.log is cut back one line too far: the staff's first line goes with the login's.
  const cut = await cutBackAsRoot(job, (path, staff) =>
    path === '/var/log/auth.log' ? linesOf(staff).slice(1).join('\n') + '\n' : staff,
  );
  await checkSeen(
    job,
    "a staff line cut with the login's calls the deal off",
    `${rooted.detail}, ${cut.length} logs cut back ${allAnswered(cut) ? 'ok' : 'FAILED'}`,
  );
};

const workTheBareKeyJob = async () => {
  const job = BARE_KEY;
  await stageByOperator(job);
  const staff = await staffLinesOn(job);
  check(
    "the operator's staging writes the target's staff lines, as the board does",
    staff.size >= 3 && linesOf(staff.get('/var/log/auth.log') ?? '').length > 0,
    `${staff.size} logs under ${job.staffKey}`,
  );
  // As a job taken before the staff's lines were ever written.
  await sr.from('patches').delete().eq('machine_id', job.target).eq('writer_key', job.staffKey);

  const rooted = await rootOverSsh(job, 'bare');
  const emptied = await cutBackAsRoot(job, () => '');
  await checkPaid(
    job,
    'a job with no staff lines still pays with its logs emptied',
    `${rooted.detail}, ${emptied.length} logs emptied ${allAnswered(emptied) ? 'ok' : 'FAILED'}`,
  );
};

const workTheDestroyJob = async () => {
  const job = DESTROY;
  await stage(job);
  const rooted = await rootOverSsh(job, 'destroy');

  const early = await mailClient(job, `done\n${job.wallet}\n`);
  check(
    'with the file still there the mail is a miss, the logs never read, and the job stays open',
    rooted.status === 200 &&
      early.status === 200 &&
      (await lastReply(job)).startsWith(NOT_GONE) &&
      (await stateOf(job)) === 'accepted',
    `${rooted.detail}, mail ${early.status}, state ${await stateOf(job)}`,
  );

  const removed = await removeAsRoot(job, missionFilePath(job.missionNumber));
  const late = await mailClient(job, `done\n${job.wallet}\n`);
  check(
    'the file gone and the logs still dirty: the deal is off, dropped, nothing paid',
    removed.status === 200 &&
      late.status === 200 &&
      (await stateOf(job)) === 'abandoned' &&
      (await lastReply(job)).startsWith(SEEN) &&
      (await balanceOf(job.wallet)) <= 0,
    `rm ${removed.status}, mail ${late.status}, state ${await stateOf(job)}`,
  );
};

const workTheEmptiedRouterJob = async () => {
  const job = EMPTIED_ROUTER;
  await stage(job);
  const staff = await staffLinesOn(job);
  check(
    "accepting a portforward job through the board writes the router's live logs its admin's lines",
    staff.size >= 3 && linesOf(staff.get('/var/log/auth.log') ?? '').length > 0,
    `${staff.size} logs under ${job.staffKey}`,
  );

  const rooted = await rootOverSsh(job, 'router-emptied');
  const forward = await saveForward(job);
  const emptied = await cutBackAsRoot(job, () => '');
  await checkSeen(
    job,
    "the forward written and every router log emptied, the admin's lines too, calls the deal off",
    `${rooted.detail}, forward ${forward.status}, ${emptied.length} logs emptied ${allAnswered(emptied) ? 'ok' : 'FAILED'}`,
  );
};

const workTheTrimmedRouterJob = async () => {
  const job = TRIMMED_ROUTER;
  await stage(job);
  const rooted = await rootOverSsh(job, 'router-trimmed');
  const forward = await saveForward(job);
  const trimmed = await cutBackAsRoot(job, (_path, staff) => staff);
  await checkPaid(
    job,
    "the forward written and every router log cut back to its admin's lines pays the unseen pay",
    `${rooted.detail}, forward ${forward.status}, ${trimmed.length} logs cut back ${allAnswered(trimmed) ? 'ok' : 'FAILED'}`,
  );
};

const main = async () => {
  if (homeEssid === undefined || HIREME_IP === '' || ALL_JOBS.some((job) => job.address === '')) {
    console.error('the world does not hold what this check assumes');
    process.exit(2);
  }
  await cleanup();

  const status = await joinHome(contractor);
  if (status !== 200) {
    console.error(`Could not put the contractor on a network: status ${status}`);
    process.exit(2);
  }
  await seedWordlist(contractor);

  await workTheSeenKeyJob();
  await workTheEmptiedKeyJob();
  await workTheTrimmedKeyJob();
  await workTheCutKeyJob();
  await workTheBareKeyJob();
  await workTheDestroyJob();
  await workTheEmptiedRouterJob();
  await workTheTrimmedRouterJob();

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
