// Wire-check for A JOB THAT MUST BE DONE UNSEEN: the client, about to pay, reads the logs of the
// machine the job needed rooted against that machine as it was born, and calls the deal off when
// anyone was in. Driven end to end against a running `vercel dev` + supabase, staging each job
// through the REAL `scripts/hireme.ts` and working it through the REAL /api endpoints.
//
// Net-new under test (the locally-untypechecked api/ runtime):
//   - THE LOGIN'S OWN LINES GIVE THE CONTRACTOR AWAY: the target rooted over :2222, the key mailed,
//     and the job closes as dropped, nothing minted, the client saying the deal is off; a later
//     mail is told there is no contract.
//   - EMPTIED LOGS PAY: the target rooted, every log it was born with emptied as root, the key
//     mailed, and the job completes at its unseen pay, half as much again.
//   - AN EMPTIED LOG STAYS EMPTIED: a later login lands its one line on the emptied file, and none
//     of the lines from before come back.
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
import { createClient } from '@supabase/supabase-js';
import { signRequest } from '../src/core/signedRequest/sign.js';
import type { Identity } from '../src/core/commands/types.js';
import { generateIdentityIn } from '../src/test/factories/identityIn.js';
import { computeWorkstationId } from '../src/core/identity/workstation.js';
import { computeApGatewayId } from '../src/core/identity/router.js';
import { generateHomeLan } from '../src/core/generation/generateHomeLan.js';
import { wifiPoolOf } from '../src/core/generation/generateWifi.js';
import { machineIdForLanHost } from '../src/core/generation/lanTopology.js';
import { RIDGEMONT } from '../src/core/generation/world.js';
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
const RUN = Date.now().toString(36).slice(-6);

/** The first single-hop stealth jobs of `kind` from 400,000 up whose target falls to hydra, so
 *  its root is on the list every player has, and with no deadline to race. */
const stealthJobs = (kind: MissionKind, count: number): readonly number[] => {
  const found: number[] = [];
  for (let candidate = 400000; candidate < 2_000_000 && found.length < count; candidate += 1) {
    if (!isMissionNumber(candidate) || !missionStealth(candidate)) continue;
    if (missionDeadlineHours(candidate) !== null) continue;
    const shape = missionShape(candidate);
    if (shape.kind === kind && shape.frontBox === null && shape.keyBox.route === 'hydra') {
      found.push(candidate);
    }
  }
  if (found.length < count) throw new Error(`only ${found.length} stealth ${kind} jobs`);
  return found;
};

const [SEEN_KEY_JOB, CLEAN_KEY_JOB] = stealthJobs('key', 2) as [number, number];
const [DESTROY_JOB] = stealthJobs('destroy', 1) as [number];

type Job = {
  readonly missionNumber: number;
  readonly label: string;
  readonly handle: string;
  readonly address: string;
  readonly target: string;
  readonly gateway: string;
  readonly wallet: string;
};

const jobOf = (missionNumber: number, label: string, index: number): Job => {
  const essid = missionEssid(missionNumber);
  const lan = generateHomeLan(essid);
  const octet = missionShape(missionNumber).keyBox.octet;
  const host = lan.hosts.find((candidate) => candidate.ip === `${lan.subnet}.${octet}`);
  if (host === undefined) throw new Error(`no host at .${octet} on ${essid}`);
  return {
    missionNumber,
    label,
    handle: `unseen${index}${RUN}`,
    address: missionAddressForNumber(missionNumber) ?? '',
    target: machineIdForLanHost(host, essid),
    gateway: computeApGatewayId(essid),
    wallet: `jsc${md5(`${RUN}:${missionNumber}`)}${md5(String(missionNumber)).slice(0, 8)}`,
  };
};

const SEEN_KEY = jobOf(SEEN_KEY_JOB, 'a key job, its login left in the logs', 0);
const CLEAN_KEY = jobOf(CLEAN_KEY_JOB, 'a key job, its logs emptied', 1);
const DESTROY = jobOf(DESTROY_JOB, 'a destroy job, its logs left dirty', 2);
const ALL_JOBS = [SEEN_KEY, CLEAN_KEY, DESTROY] as const;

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

/** The contractor sweeps the job's :2222 for root and logs in as it over ssh: the sweep's
 *  failures and the login each land a line in the target's auth.log. */
const rootOver2222 = async (job: Job, name: string) => {
  const sweep = await post(
    SESSIONS,
    signRequest(contractor, 'hydraCrack', {
      essid: homeEssid,
      target_ip: job.address,
      service: 'ssh',
      caller_machine_id: workstationOf(contractor),
      port: SSH_PORT,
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

/** The contractor's ssh to the job's :2222 as root with a known password: one line in auth.log. */
const sshAsRoot = (job: Job, name: string, password: string) =>
  post(
    SESSIONS,
    signRequest(contractor, 'authCreateSessionPublic', {
      session_id: `ssh-${name}-${RUN}`,
      target: job.address,
      port: SSH_PORT,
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

const stage = async (job: Job) => {
  const { error } = await sr.from('email_accounts').insert({
    handle: job.handle,
    password_md5: md5('s3cret'),
    signed_up_by: contractor.publicKeyHex,
  });
  if (error) throw new Error(`mailbox insert failed: ${error.message}`);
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

const keyMail = (job: Job): string =>
  `${missionKey(job.missionNumber, missionSecret)}\n${job.wallet}\n`;

const workTheSeenKeyJob = async () => {
  const job = SEEN_KEY;
  await stage(job);
  const rooted = await rootOver2222(job, 'seen');
  const authLog = (await logsOn(job)).get('/var/log/auth.log') ?? '';
  check(
    'rooting the target over :2222 leaves its login in auth.log',
    rooted.status === 200 && authLog.includes('Accepted password for root'),
    `${rooted.detail}, auth.log ${authLog.split('\n').filter(Boolean).length} lines`,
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

const workTheCleanKeyJob = async () => {
  const job = CLEAN_KEY;
  await stage(job);
  const rooted = await rootOver2222(job, 'clean');
  const dirty = [...(await logsOn(job))].filter(([, content]) => (content ?? '') !== '');
  const emptied = await Promise.all(dirty.map(([path]) => writeAsRoot(job, path, '')));
  check(
    'every log the login wrote can be emptied by its root',
    rooted.status === 200 &&
      dirty.length > 0 &&
      emptied.every((answer) => answer.status === 200) &&
      [...(await logsOn(job)).values()].every((content) => (content ?? '') === ''),
    `${rooted.detail}, ${dirty.length} logs emptied: ${dirty.map(([path]) => path).join(', ')}`,
  );

  const { pay, kind } = missionTerms(job.missionNumber);
  const mailed = await mailClient(job, keyMail(job));
  check(
    'the right key with the logs as they were born pays the unseen pay',
    mailed.status === 200 &&
      kind.endsWith(', unseen') &&
      (await stateOf(job)) === 'completed' &&
      (await balanceOf(job.wallet)) === pay,
    `mail ${mailed.status}, state ${await stateOf(job)}, balance ${await balanceOf(job.wallet)} of ${pay}`,
  );

  // A plain login with the word already cracked, so the one line it writes is the whole log: the
  // sweep's own lines, which would come back if the emptying had not stuck, are many.
  const relogged = await sshAsRoot(job, 'clean-again', rooted.password ?? '');
  const authLog = (await logsOn(job)).get('/var/log/auth.log') ?? '';
  const lines = authLog.split('\n').filter(Boolean);
  check(
    'an emptied log stays emptied: a later login lands on it alone',
    relogged.status === 200 && lines.length === 1 && lines[0]!.includes('Accepted password'),
    `ssh ${relogged.status}, auth.log ${lines.length} lines`,
  );
};

const workTheDestroyJob = async () => {
  const job = DESTROY;
  await stage(job);
  const rooted = await rootOver2222(job, 'destroy');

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

const main = async () => {
  if (homeEssid === undefined || ALL_JOBS.some((job) => job.address === '')) {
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
  await workTheCleanKeyJob();
  await workTheDestroyJob();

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
