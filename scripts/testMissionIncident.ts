// Wire-check for AN INCIDENT-RESPONSE JOB: white-hat work on two machines. Someone got in through
// the customer's edge machine, by root's leaked password or through the hole in one of its two
// services, and went on to the machine inside, where they left something answering, added an account
// or changed a record. The contractor reads the way in off the edge's two rotated logs, closes that
// and nothing else, and undoes what was done inside. Driven
// end to end against a running `vercel dev` + supabase, accepting through a board's REAL door and
// staging the rest through the REAL `scripts/hireme.ts`, and working each job through the REAL /api
// endpoints.
//
// Net-new under test (the locally-untypechecked api/ runtime):
//   - THE DOORS READ WHEN THE OFFER WAS POSTED: the two rotated logs a root reads on the edge are
//     the ones the server lays from the row's posted_at, every line dated before it, and `show`
//     dates the break-in from the same row.
//   - THE BRIEFING HANDS OVER BOTH ROOTS and the symptom, and never a way in, log, path or tool.
//   - EITHER LOG REFUSES A WRITE by a guest on the edge, and the contractor's own login lands in the
//     live log.
//   - EACH WAY IN CLOSES ONE WAY: the wrong fix is still open, the right one moves on to the inside.
//   - ANYTHING ELSE CHANGED ON THE EDGE IS THE COLLATERAL MISS, and put back, it pays.
//   - THE INSIDE IS A CLEANUP, LOCK-THEM-OUT OR RESTORE TARGET with that kind's own misses, the
//     records on either storage with the briefing's database login, and may be done first.
//   - PAID ONCE, then closed; NO WALLET STILL COMPLETES; EITHER MACHINE BRICKED NEVER PAYS.
//
// Usage (with v2 supabase + vercel dev running on 3100):
//   npx dotenv -e .env.development.local -- npx tsx scripts/testMissionIncident.ts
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
import { wifiPoolOf } from '../src/core/generation/generateWifi.js';
import { machineIdForLanHost } from '../src/core/generation/lanTopology.js';
import { siteAddress } from '../src/core/generation/publisher.js';
import { HIREME_DOMAIN } from '../src/core/generation/fixedSites.js';
import { RIDGEMONT } from '../src/core/generation/world.js';
import { md5 } from '../src/core/generation/md5.js';
import { PASSWD_FILE } from '../src/core/generation/baseFs.js';
import { defaultFilePermissions } from '../src/core/filesystem/defaultPermissions.js';
import { contentHash } from '../src/core/patches/contentHash.js';
import { deserializeTree, type SerializedDirectory } from '../src/core/filesystem/treeCodec.js';
import type { Directory, FileNode } from '../src/core/filesystem/types.js';
import {
  incidentFinal,
  incidentHoles,
  missionKind,
  missionShape,
  recordsStorage,
  type IncidentFinal,
  type RecordsStorage,
} from '../src/core/missions/missionShape.js';
import {
  missionRecords,
  missionSetting,
  recordsBackupFiles,
  recordsFilePath,
  rowsAddedSince,
} from '../src/core/missions/missionRecords.js';
import { missionTerms } from '../src/core/missions/missionTerms.js';
import { cleanupJob, lockoutJob } from '../src/core/missions/targetRoles.js';
import { incidentWayIn, type WayIn } from '../src/core/missions/incidentTrail.js';
import { missionFiles } from '../src/core/missions/missionLeak.js';
import { requireMissionSecret } from '../src/core/missions/missionSecret.js';
import {
  isMissionNumber,
  missionAddressForNumber,
  missionEssid,
} from '../src/core/missions/missionNetwork.js';
import {
  DPKG_STATUS_OWNER,
  DPKG_STATUS_PATH,
  DPKG_STATUS_PERMISSIONS,
} from '../src/core/packages/dpkgStatus.js';
import { PASSWD_PATH } from '../src/core/sessions/passwdAccount.js';
import { listenerPidfilePath } from '../src/core/services/pidfile.js';
import { planUpgrade } from '../src/core/cve/planUpgrade.js';
import { gameDayAt } from '../src/core/cve/worldClock.js';
import { asEpochMs } from '../src/core/types.js';

const NETWORK = process.env.NETWORK_ENDPOINT ?? 'http://localhost:3100/api/network';
const SESSIONS = process.env.SESSIONS_ENDPOINT ?? 'http://localhost:3100/api/sessions';
const PATCHES = process.env.PATCHES_ENDPOINT ?? 'http://localhost:3100/api/patches';
const WALLET = process.env.WALLET_ENDPOINT ?? 'http://localhost:3100/api/wallet';
const url = process.env.SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!url || !serviceKey || !process.env.MISSION_KEY_SECRET) {
  console.error('Missing env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, MISSION_KEY_SECRET');
  process.exit(2);
}

// Read only to pick one job per way in and to know what the server should lay.
const SECRET = requireMissionSecret(process.env.MISSION_KEY_SECRET);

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

// `shell: true` so Windows resolves `npx.cmd`; the args carry no spaces, so quoting is moot.
const runHireme = (args: readonly string[]): string =>
  execFileSync('npx', ['tsx', 'scripts/hireme.ts', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: true,
  }).trim();

const SSH_PORT = 2222;
const RUN = Date.now().toString(36).slice(-6);
const HIREME_IP = siteAddress(HIREME_DOMAIN) ?? '';
const TODAY = gameDayAt(asEpochMs(Date.now()));

const AUTH_LOG = '/var/log/auth.log.1';
const REDIS_LOG = '/var/log/redis.log.1';
const LIVE_LOG = '/var/log/auth.log';

/** The first day from today on which `apt` moves both holes. While a package's newest release waits a
 *  day or two for its fix, apt moves no older one either; the client never asks what day it is, so
 *  the check plays the upgrades on that day rather than wait for it. */
const UPGRADE_DAY = Array.from({ length: 30 }, (_unused, index) => TODAY + index).find((day) =>
  incidentHoles().every(
    (hole) =>
      planUpgrade(
        `Package: ${hole.package}
Version: ${hole.version}
`,
        day,
        hole.package,
      ).upgrades.length > 0,
  ),
);
if (UPGRADE_DAY === undefined) {
  console.error('apt moves the two holes on no day this month');
  process.exit(2);
}

/** The first incident-response jobs from 400,000 whose intruder came in by `wayIn` and did the kind
 *  `final`'s damage inside, any records they changed kept as `storage` says. */
const incidentNumbers = (
  wayIn: WayIn,
  count: number,
  final: IncidentFinal = 'cleanup',
  storage: RecordsStorage = 'file',
): readonly number[] => {
  const found: number[] = [];
  for (let candidate = 400000; candidate < 600000 && found.length < count; candidate += 1) {
    if (!isMissionNumber(candidate) || missionKind(candidate) !== 'incident') continue;
    if (incidentFinal(candidate) !== final || incidentWayIn(candidate, SECRET) !== wayIn) continue;
    // Rows added since the backup, so copying it over the table loses some.
    const asKept = recordsStorage(candidate) === storage && rowsAddedSince(candidate) > 0;
    if (final !== 'restore' || asKept) found.push(candidate);
  }
  if (found.length < count) throw new Error(`only ${found.length} jobs broken into by ${wayIn}`);
  return found;
};

const [PASSWORD_JOB] = incidentNumbers('password', 1) as [number];
const [NGINX_JOB, NO_WALLET_JOB, EDGE_BRICK_JOB] = incidentNumbers('nginx', 3) as [
  number,
  number,
  number,
];
const [REDIS_JOB, TARGET_BRICK_JOB] = incidentNumbers('redis', 2) as [number, number];
const [LOCKOUT_JOB] = incidentNumbers('password', 1, 'lockout') as [number];
const [DATABASE_JOB] = incidentNumbers('redis', 1, 'restore', 'database') as [number];
const [FILED_JOB] = incidentNumbers('nginx', 1, 'restore', 'file') as [number];
const JOBS = [
  PASSWORD_JOB,
  NGINX_JOB,
  REDIS_JOB,
  NO_WALLET_JOB,
  EDGE_BRICK_JOB,
  TARGET_BRICK_JOB,
  LOCKOUT_JOB,
  DATABASE_JOB,
  FILED_JOB,
] as const;

type Job = {
  readonly missionNumber: number;
  readonly label: string;
  readonly handle: string;
  readonly address: string;
  readonly essid: string;
  readonly target: string;
  readonly targetIp: string;
  readonly front: string;
  readonly gateway: string;
  readonly wallet: string;
};

const jobOf = (missionNumber: number, label: string, index: number): Job => {
  const { keyBox, frontBox } = missionShape(missionNumber);
  if (frontBox === null) throw new Error(`no edge machine on ${missionNumber}`);
  const essid = missionEssid(missionNumber);
  const lan = generateHomeLan(essid);
  const machineAt = (octet: number): string => {
    const host = lan.hosts.find((candidate) => candidate.ip === `${lan.subnet}.${octet}`);
    if (host === undefined) throw new Error(`no host at .${octet} on ${essid}`);
    return machineIdForLanHost(host, essid);
  };
  return {
    missionNumber,
    label,
    handle: `inc${index}${RUN}`,
    address: missionAddressForNumber(missionNumber) ?? '',
    essid,
    target: machineAt(keyBox.octet),
    targetIp: `${lan.subnet}.${keyBox.octet}`,
    front: machineAt(frontBox.octet),
    gateway: computeApGatewayId(essid),
    wallet: `jsc${md5(`${RUN}:${missionNumber}`)}${md5(String(missionNumber)).slice(0, 8)}`,
  };
};

const contractor = generateIdentityIn(RIDGEMONT);
const rival = generateIdentityIn(RIDGEMONT);
const [homeEssid] = wifiPoolOf(RIDGEMONT);
const workstationOf = (player: Identity): string =>
  computeWorkstationId('newbie', player.publicKeyHex);

const PASSWORD = jobOf(PASSWORD_JOB, 'a leaked password, taken through the board', 0);
const NGINX = jobOf(NGINX_JOB, 'the web server', 1);
const REDIS = jobOf(REDIS_JOB, 'the cache', 2);
const NO_WALLET = jobOf(NO_WALLET_JOB, 'no wallet', 3);
const EDGE_BRICK = jobOf(EDGE_BRICK_JOB, 'edge machine bricked', 4);
const TARGET_BRICK = jobOf(TARGET_BRICK_JOB, 'inside machine bricked', 5);
const LOCKOUT = jobOf(LOCKOUT_JOB, 'an account added inside, taken through the board', 6);
const DATABASE = jobOf(DATABASE_JOB, 'a record changed in a database, taken through the board', 7);
const FILED = jobOf(FILED_JOB, 'a record changed in a file', 8);
const ALL_JOBS = [
  PASSWORD,
  NGINX,
  REDIS,
  NO_WALLET,
  EDGE_BRICK,
  TARGET_BRICK,
  LOCKOUT,
  DATABASE,
  FILED,
] as const;

const STILL_OPEN = 'They can still get in the way they did. Still open, no money.';
const NOT_ALL_CHANGED = "That's not all you changed on the edge machine. No money.";
const STILL_ON_THE_MACHINE =
  'It has stopped, but it is still on the machine. Still there, no money.';
const TOOK_IT_DOWN = 'You took our machine down. No money.';
const CLOSED = 'That job is already closed.';
const NOT_ALL_ACCOUNTS =
  "That's not all you changed. One of their own accounts no longer works as it did. No money.";
const STILL_CHANGED = 'Their records still hold the change. Not restored, no money.';
const NOT_ALL_RESTORED =
  "That's not all you changed. Other records on their machine no longer read as they did. No money.";
const stillGetsIn = (job: Job): string =>
  `Whoever has that password can still get into their ${lockoutJob(job.missionNumber).role.noun}. Still open, no money.`;
/** What no incident-response briefing may say: how they came in, or where anything is. */
const GIVEAWAYS = /nginx|redis|leak|\bhole\b|apt|passwd|\/var|\/srv|\.csv|\.sql|auth\.log|implant/i;
const stillAnswers = (job: Job): string =>
  `Something still answers on port ${cleanupJob(job.missionNumber).port}. Still there, no money.`;

/** The words the briefing hands over, edge machine first. */
const wordsIn = (briefing: string): readonly string[] =>
  [...briefing.matchAll(/^ {2}password: (\S+)$/gm)].map((match) => match[1] ?? '');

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

/** The contractor logs in as root over the job's :2222 with `password`. */
const loginOver2222 = async (job: Job, password: string, name: string) => {
  const sessionId = `ssh-${name}-${RUN}`;
  const shell = await post(
    SESSIONS,
    signRequest(contractor, 'authCreateSessionPublic', {
      session_id: sessionId,
      target: job.address,
      port: SSH_PORT,
      username: 'root',
      password,
      parent_session_id: null,
      source_ip: null,
      kind: 'ssh',
    }),
  );
  return {
    sessionId,
    landedOn: field(shell.body, 'machine_id'),
    userType: field(shell.body, 'userType'),
    status: shell.status,
  };
};

/** The contractor's ssh from the edge machine to the inside machine, as root. */
const loginInside = (job: Job, frontShell: string, password: string) =>
  post(
    SESSIONS,
    signRequest(contractor, 'authCreateSession', {
      session_id: `ssh-inside-${job.handle}`,
      essid: job.essid,
      target_ip: job.targetIp,
      username: 'root',
      password,
      parent_session_id: frontShell,
      caller_machine_id: job.front,
    }),
  );

/** A root's `rm` of one file on `machineId`, as the contractor. */
const removeAsRoot = (machineId: string, path: string) =>
  post(
    PATCHES,
    signRequest(contractor, 'removePatch', { machine_id: machineId, path, owner: 'root' }),
  );

const nodeAt = (tree: Directory, path: string): FileNode | undefined =>
  path
    .split('/')
    .filter((segment) => segment !== '')
    .reduce<FileNode | undefined>(
      (node, name) => (node?.kind === 'directory' ? node.entries.get(name) : undefined),
      tree,
    );

/** A file on `machineId` as the contractor's root session on it reads it, or null. */
const textOn = async (machineId: string, path: string): Promise<string | null> => {
  const viewed = await post(
    NETWORK,
    signRequest(contractor, 'resolveCrossPlayerFs', { machine_id: machineId }),
  );
  if (viewed.status !== 200) return null;
  const tree = deserializeTree((viewed.body as { tree: SerializedDirectory }).tree);
  const node = nodeAt(tree, path);
  return node?.kind === 'file' ? node.content : null;
};

/** A whole system file on one of the job's machines written back as `content`, as root. */
const writeOn = async (
  machineId: string,
  path: typeof DPKG_STATUS_PATH | typeof PASSWD_PATH,
  content: string,
): Promise<number> => {
  const written = await post(
    PATCHES,
    signRequest(contractor, 'upsertPatch', {
      machine_id: machineId,
      path,
      content,
      owner: DPKG_STATUS_OWNER,
      is_new: false,
      node_type: 'file',
      permissions: path === PASSWD_PATH ? PASSWD_FILE : DPKG_STATUS_PERMISSIONS,
    }),
  );
  return written.status;
};

const writeOnEdge = (
  job: Job,
  path: typeof DPKG_STATUS_PATH | typeof PASSWD_PATH,
  content: string,
): Promise<number> => writeOn(job.front, path, content);

/** `apt upgrade <package>` on the edge, as the manifest is left by it. */
const upgradeOnEdge = async (job: Job, pkg: string): Promise<number> => {
  const content = (await textOn(job.front, DPKG_STATUS_PATH)) ?? '';
  return writeOnEdge(job, DPKG_STATUS_PATH, planUpgrade(content, UPGRADE_DAY, pkg).manifest);
};

/** `passwd root` on the edge, as the file is left by it. */
const setEdgeRoot = async (job: Job, password: string): Promise<number> => {
  const content = (await textOn(job.front, PASSWD_PATH)) ?? '';
  return writeOnEdge(job, PASSWD_PATH, content.replace(/^root:[^:]*:/m, `root:${md5(password)}:`));
};

/** A guest's write of `path` on the job's edge, by a rival standing on it as guest. */
const guestWrite = async (job: Job, path: string): Promise<number> => {
  const seeded = await sr.from('sessions').upsert({
    session_id: `ssh-guest-${job.handle}`,
    player_key: rival.publicKeyHex,
    machine_id: job.front,
    credentials: { username: 'guest', userType: 'guest' },
    kind: 'ssh',
    essid: job.essid,
  });
  if (seeded.error) throw new Error(`session seed failed: ${seeded.error.message}`);
  const written = await post(
    PATCHES,
    signRequest(rival, 'upsertPatch', {
      machine_id: job.front,
      path,
      content: 'nothing happened here\n',
      owner: 'root',
      is_new: false,
      node_type: 'file',
      permissions: PASSWD_FILE,
    }),
  );
  return written.status;
};

/** The contractor's mail to the job's client. */
const mailClient = (job: Job, body: string) =>
  post(
    NETWORK,
    signRequest(contractor, 'resolveMail', {
      op: 'send',
      password: 's3cret',
      handle: job.handle,
      to: missionTerms(job.missionNumber).client.handle,
      subject: 'sorted',
      body,
    }),
  );

/** One message as the mail client reads it. */
const readMessage = async (job: Job, number: number) => {
  const opened = await post(
    NETWORK,
    signRequest(contractor, 'resolveMail', {
      op: 'read',
      handle: job.handle,
      password: 's3cret',
      number,
      mark: false,
    }),
  );
  return field(opened.body, 'message') as { subject?: string; body?: string } | undefined;
};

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

const rowOf = async (job: Job): Promise<{ state: string | null; postedAt: number }> => {
  const { data } = await sr
    .from('hireme_missions')
    .select('state, posted_at')
    .eq('number', job.missionNumber)
    .maybeSingle();
  const row = data as { state?: string; posted_at?: string } | null;
  return { state: row?.state ?? null, postedAt: Date.parse(row?.posted_at ?? '') };
};

const stateOf = async (job: Job): Promise<string | null> => (await rowOf(job)).state;

const balanceOf = async (address: string): Promise<number> => {
  const answer = await post(WALLET, { action: 'balance', address });
  const balance = field(answer.body, 'balance');
  return typeof balance === 'number' ? balance : -1;
};

const openMailbox = async (job: Job) => {
  const { error } = await sr.from('email_accounts').insert({
    handle: job.handle,
    password_md5: md5('s3cret'),
    signed_up_by: contractor.publicKeyHex,
  });
  if (error) throw new Error(`mailbox insert failed: ${error.message}`);
};

/** A board fetch by the contractor, posting `form` when there is one. */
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

/** The job taken as a contractor takes one: a board applied for at hireme.io, the job offered
 *  on it, and accepted through its /accept. Answers the briefing as the inbox holds it. */
const acceptThroughBoard = async (job: Job): Promise<string> => {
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
  if (accepted.status !== 200) {
    throw new Error(`accept answered ${accepted.status}: ${JSON.stringify(accepted.body)}`);
  }
  const { data } = await sr
    .from('email_messages')
    .select('number')
    .eq('handle', job.handle)
    .order('number', { ascending: false })
    .limit(1);
  console.log(`\n${job.label} job ${job.missionNumber} at ${job.address}`);
  const briefingNumber = ((data ?? []) as readonly { number: number }[])[0]?.number ?? 0;
  return (await readMessage(job, briefingNumber))?.body ?? '';
};

/** The job accepted by the operator script; the words read from `show`, as the briefing holds
 *  them, edge machine first. */
const stage = async (job: Job): Promise<readonly string[]> => {
  await openMailbox(job);
  runHireme(['accept', job.handle, '--number', String(job.missionNumber)]);
  console.log(`\n${job.label} job ${job.missionNumber} at ${job.address}`);
  return [...runHireme(['show', job.address]).matchAll(/Login: {4}root \/ (\S+)/g)].map(
    (match) => match[1] ?? '',
  );
};

/** The contractor's sent mails forgotten, so the hourly limit on them counts from none. */
const forgetSends = async (): Promise<void> => {
  await sr.from('email_sends').delete().eq('player_key', contractor.publicKeyHex);
};

const cleanup = async () => {
  await sr
    .from('hireme_missions')
    .delete()
    .in('number', [...JOBS]);
  await sr.from('email_accounts').delete().eq('signed_up_by', contractor.publicKeyHex);
  await forgetSends();
  const machines = ALL_JOBS.flatMap((job) => [job.target, job.front, job.gateway]);
  for (const machineId of [workstationOf(contractor), ...machines]) {
    await sr.from('patches').delete().eq('machine_id', machineId);
  }
  for (const player of [contractor, rival]) {
    await sr.from('sessions').delete().eq('player_key', player.publicKeyHex);
  }
  await sr.from('home_network_occupants').delete().eq('owner_key', contractor.publicKeyHex);
  await sr.from('network_lan_leases').delete().eq('owner_key', contractor.publicKeyHex);
  for (const job of ALL_JOBS) {
    await sr.from('wallet_transfers').delete().eq('to_address', job.wallet);
    await sr.from('wallet_balances').delete().eq('address', job.wallet);
  }
};

/** Whether the job is still open, unpaid, and the last reply is `miss`. */
const missed = async (job: Job, miss: string): Promise<boolean> =>
  (await lastReply(job)).startsWith(miss) &&
  (await stateOf(job)) === 'accepted' &&
  (await balanceOf(job.wallet)) <= 0;

/** Whether the job is completed, paid its quoted pay, and the last reply thanks the contractor. */
const paidInFull = async (job: Job): Promise<boolean> => {
  const { pay } = missionTerms(job.missionNumber);
  return (
    (await lastReply(job)).startsWith(
      `They're out, and it's put right. §${pay.toLocaleString('en-US')} sent to ${job.wallet}. Thank you for the help.`,
    ) &&
    (await stateOf(job)) === 'completed' &&
    (await balanceOf(job.wallet)) === pay
  );
};

const mailWallet = (job: Job) => mailClient(job, `sorted\n${job.wallet}\n`);

/** Mailed with the wallet, and answered with `miss`. */
const mailMisses = async (job: Job, miss: string): Promise<boolean> =>
  (await mailWallet(job)).status === 200 && (await missed(job, miss));

/** Root on the edge over :2222, then root on the machine inside. */
const logInToBoth = async (job: Job, [edgeWord = '', insideWord = '']: readonly string[]) => {
  const edge = await loginOver2222(job, edgeWord, job.handle);
  const inside = await loginInside(job, edge.sessionId, insideWord);
  return { in: edge.landedOn === job.front && inside.status === 200, edge, inside };
};

const implantIn = (shown: string): string => /Implant: {2}([^,\n]+)/.exec(shown)?.[1] ?? '';

const killListener = async (job: Job): Promise<number> =>
  (await removeAsRoot(job.target, listenerPidfilePath(cleanupJob(job.missionNumber).port))).status;

/** The inside machine cleaned: the listener killed and the implant removed. */
const cleanInside = async (job: Job): Promise<boolean> => {
  const implant = implantIn(runHireme(['show', job.address]));
  const killed = await killListener(job);
  return killed === 200 && (await removeAsRoot(job.target, implant)).status === 200;
};

const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');

/** When each line of a log says it happened, in the year of `postedAt` (a month past the posting's
 *  is the year before). Redis writes the day before the month. */
const lineTimes = (log: string, postedAt: number): readonly number[] =>
  log
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const match = /([A-Z][a-z]{2}) +(\d+) (\d\d):(\d\d):(\d\d)/.exec(line);
      const redis = /(\d\d?) ([A-Z][a-z]{2}) \d{4} (\d\d):(\d\d):(\d\d)/.exec(line);
      const [month = '', day = '', clock] =
        redis === null
          ? [match?.[1], match?.[2], match?.slice(3)]
          : [redis[2], redis[1], redis.slice(3)];
      const [hours, minutes, seconds] = (clock ?? []).map(Number);
      const posted = new Date(postedAt);
      const monthIndex = MONTHS.indexOf(month);
      const year =
        monthIndex > posted.getUTCMonth() ? posted.getUTCFullYear() - 1 : posted.getUTCFullYear();
      return Date.UTC(year, monthIndex, Number(day), hours, minutes, seconds);
    });

/** Taken through the board: the briefing and the report, both logs as laid and refusing a guest's
 *  write; then a patched hole still open, the password changed, the inside's own misses, and paid
 *  once and closed. */
const workThePasswordJob = async () => {
  const job = PASSWORD;
  const briefing = await acceptThroughBoard(job);
  const terms = missionTerms(job.missionNumber);
  const { role, port } = cleanupJob(job.missionNumber);
  const words = wordsIn(briefing);
  const shown = runHireme(['show', job.address]);
  const { postedAt } = await rowOf(job);

  check(
    'the briefing names the customer and the symptom, hands over both roots, and names no way in, log, path or tool',
    briefing.includes(`Our customer is ${terms.targetCompany}.`) &&
      briefing.includes('Close the way they came in and leave the rest as it is.') &&
      briefing.includes(`Something on it answers on port ${port},`) &&
      briefing.includes(`  ssh root@${job.address} -p 2222\n`) &&
      briefing.includes(`at ${job.targetIp}. From the edge machine:`) &&
      words.length === 2 &&
      briefing.includes('Both done or no money. No wallet, no money.') &&
      !GIVEAWAYS.test(briefing),
    `${briefing.length} chars, ${words.length} word(s), their ${role.noun}`,
  );
  check(
    'show names the ending, the way in, a dated break-in, what the edge holds and what was left inside',
    shown.includes(`Kind:     incident, cleanup, ${role.noun}`) &&
      shown.includes('    Way in:   password') &&
      /Break-in: \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC/.test(shown) &&
      shown.includes('    Accounts: ') &&
      /nginx 1\.28\.7 \(hole\)/.test(shown) &&
      /redis 7\.2\.5 \(hole\)/.test(shown) &&
      implantIn(shown) !== '',
    shown
      .split('\n')
      .filter((line) => /Kind:|Way in:|Break-in:/.test(line))
      .join(' | '),
  );

  const logins = await logInToBoth(job, words);
  const laid = missionFiles(
    { missionNumber: job.missionNumber, role: 'front' },
    { keySecret: SECRET, rawSecrets: undefined },
    postedAt,
  );
  const logs = await Promise.all(
    [AUTH_LOG, REDIS_LOG].map(async (path) => ({
      path,
      read: (await textOn(job.front, path)) ?? '',
      laid: laid.find((file) => file.path === path)?.content,
    })),
  );
  check(
    'root on the edge reads both rotated logs as laid from the row’s posted_at, every line before it and in order',
    logins.in &&
      logs.every(({ read, laid: content }) => {
        const times = lineTimes(read, postedAt);
        return (
          read === content &&
          times.length > 0 &&
          times.every((time, index) => time < postedAt && time >= (times[index - 1] ?? 0))
        );
      }),
    `ssh ${logins.edge.status}/${logins.inside.status}, ${logs.map(({ path, read }) => `${path} ${read.split('\n').length - 1} line(s)`).join(', ')}`,
  );
  const live = (await textOn(job.front, LIVE_LOG)) ?? '';
  check(
    'the contractor’s own login landed in the live auth.log',
    /Accepted password for root from /.test(live),
    `${live.split('\n').length - 1} live line(s)`,
  );
  const refusals = [await guestWrite(job, AUTH_LOG), await guestWrite(job, REDIS_LOG)];
  check(
    'a guest on the edge is refused a write of either rotated log',
    refusals.every((status) => status === 403),
    refusals.join(', '),
  );

  check('a mail before anything is still open', await mailMisses(job, STILL_OPEN), 'untouched');
  const passwdLaid = (await textOn(job.front, PASSWD_PATH)) ?? '';
  const manifestLaid = (await textOn(job.front, DPKG_STATUS_PATH)) ?? '';
  const patched = await upgradeOnEdge(job, 'nginx');
  check(
    'a patched hole leaves the leaked password open',
    patched === 200 && (await mailMisses(job, STILL_OPEN)),
    `write ${patched}`,
  );
  const changed = await setEdgeRoot(job, 'a-new-word');
  check(
    'the password changed and a hole patched beside it is the collateral miss',
    changed === 200 && (await mailMisses(job, NOT_ALL_CHANGED)),
    `write ${changed}, ${passwdLaid.length} chars laid`,
  );
  const back = await writeOnEdge(job, DPKG_STATUS_PATH, manifestLaid);
  check(
    'the package put back, the listener inside is next',
    back === 200 && (await mailMisses(job, stillAnswers(job))),
    `write ${back}`,
  );
  const killed = await killListener(job);
  check(
    'the listener killed, the implant is still on the machine',
    killed === 200 && (await mailMisses(job, STILL_ON_THE_MACHINE)),
    `kill ${killed}`,
  );
  const removed = await removeAsRoot(job.target, implantIn(shown));
  const paid = await mailWallet(job);
  check(
    'the implant removed, it pays, with thanks',
    removed.status === 200 && paid.status === 200 && (await paidInFull(job)),
    `rm ${removed.status}, balance ${await balanceOf(job.wallet)} (want ${terms.pay})`,
  );
  const again = await mailWallet(job);
  check(
    'a later mail is told the job is closed, and pays nothing more',
    again.status === 200 &&
      (await lastReply(job)).startsWith(CLOSED) &&
      (await balanceOf(job.wallet)) === terms.pay,
    `mail ${again.status}, balance ${await balanceOf(job.wallet)}`,
  );
};

/** A hole job, the inside cleaned first: the other hole and root's password are the wrong fixes,
 *  then the right one beside them the collateral miss, then both put back and paid. */
const workAHoleJob = async (job: Job, hole: 'nginx' | 'redis') => {
  const other = hole === 'nginx' ? 'redis' : 'nginx';
  const logins = await logInToBoth(job, await stage(job));
  const passwdLaid = (await textOn(job.front, PASSWD_PATH)) ?? '';
  const manifestLaid = (await textOn(job.front, DPKG_STATUS_PATH)) ?? '';

  const cleaned = logins.in && (await cleanInside(job));
  check(
    `${hole}: the inside cleaned first, the way in is still open`,
    cleaned && (await mailMisses(job, STILL_OPEN)),
    `both logins ${logins.in}, cleaned ${cleaned}`,
  );
  const wrong = await upgradeOnEdge(job, other);
  const changed = await setEdgeRoot(job, 'a-new-word');
  check(
    `${hole}: ${other} patched and root's password changed leave it open`,
    wrong === 200 && changed === 200 && (await mailMisses(job, STILL_OPEN)),
    `writes ${wrong}, ${changed}`,
  );
  const right = await upgradeOnEdge(job, hole);
  check(
    `${hole}: patched beside them, it is the collateral miss`,
    right === 200 && (await mailMisses(job, NOT_ALL_CHANGED)),
    `write ${right}`,
  );
  const everything = await writeOnEdge(
    job,
    DPKG_STATUS_PATH,
    planUpgrade(manifestLaid, UPGRADE_DAY).manifest,
  );
  const passwdBack = await writeOnEdge(job, PASSWD_PATH, passwdLaid);
  check(
    `${hole}: a bare apt upgrade is the collateral miss`,
    everything === 200 && passwdBack === 200 && (await mailMisses(job, NOT_ALL_CHANGED)),
    `writes ${everything}, ${passwdBack}`,
  );
  const only = await writeOnEdge(
    job,
    DPKG_STATUS_PATH,
    planUpgrade(manifestLaid, UPGRADE_DAY, hole).manifest,
  );
  const paid = await mailWallet(job);
  check(
    `${hole}: it alone moved forward pays`,
    only === 200 && paid.status === 200 && (await paidInFull(job)),
    `write ${only}, balance ${await balanceOf(job.wallet)}`,
  );
};

/** Both done and no wallet named: the job closes and nothing is paid. */
const workTheNoWalletJob = async () => {
  const job = NO_WALLET;
  const logins = await logInToBoth(job, await stage(job));
  const moved = await upgradeOnEdge(job, 'nginx');
  const cleaned = await cleanInside(job);
  const mailed = await mailClient(job, 'sorted\n');
  check(
    'with no wallet the job completes, the client says so, and nothing is paid',
    logins.in &&
      moved === 200 &&
      cleaned &&
      mailed.status === 200 &&
      (await lastReply(job)).startsWith(
        "They're out, and it's put right. You sent no wallet, so there is nothing to pay.",
      ) &&
      (await stateOf(job)) === 'completed' &&
      (await balanceOf(job.wallet)) <= 0,
    `mail ${mailed.status}, state ${await stateOf(job)}`,
  );
};

/** Both done, then one machine bricked: no money, and the job stays open. */
const workABrickJob = async (job: Job, pkg: string, which: 'edge' | 'inside') => {
  const logins = await logInToBoth(job, await stage(job));
  const moved = await upgradeOnEdge(job, pkg);
  const cleaned = await cleanInside(job);
  const bricked = await removeAsRoot(which === 'edge' ? job.front : job.target, '/boot/vmlinuz');
  check(
    `the ${which} machine bricked is told it was taken down, both parts done or not`,
    logins.in &&
      moved === 200 &&
      cleaned &&
      bricked.status === 200 &&
      (await mailMisses(job, TOOK_IT_DOWN)),
    `write ${moved}, cleaned ${cleaned}, brick ${bricked.status}`,
  );
};

/** The way in closed first, as each job's is. */
const closeWayIn = (job: Job): Promise<number> => {
  const wayIn = incidentWayIn(job.missionNumber, SECRET);
  return wayIn === 'password' ? setEdgeRoot(job, 'a-new-word') : upgradeOnEdge(job, wayIn);
};

/** Taken through the board: the briefing hands over the inside word they have; then, the edge
 *  closed, a lock-them-out client's misses, and paid. */
const workTheLockoutJob = async () => {
  const job = LOCKOUT;
  const briefing = await acceptThroughBoard(job);
  const { role, account } = lockoutJob(job.missionNumber);
  const words = wordsIn(briefing);
  const shown = runHireme(['show', job.address]);
  check(
    'a job whose intruder added an account says who has root inside, hands over that word, and names no account or way in',
    briefing.includes(
      `From there they went on to the ${role.noun}. They have root's password on it`,
    ) &&
      briefing.includes('This is the password they have. From the edge machine:') &&
      words.length === 2 &&
      !briefing.includes(account) &&
      !GIVEAWAYS.test(briefing),
    `${words.length} word(s), their ${role.noun}`,
  );
  check(
    'show names the ending and the account they added',
    shown.includes(`Kind:     incident, lockout, ${role.noun}`) &&
      shown.includes(`${account} (intruder)`),
    account,
  );

  const logins = await logInToBoth(job, words);
  const laid = (await textOn(job.target, PASSWD_PATH)) ?? '';
  check(
    'the edge untouched, the way in is still open',
    logins.in && laid.includes(`\n${account}:`) && (await mailMisses(job, STILL_OPEN)),
    `ssh ${logins.edge.status}/${logins.inside.status}`,
  );
  const closed = await closeWayIn(job);
  check(
    'the edge closed, whoever has the word can still get in inside',
    closed === 200 && (await mailMisses(job, stillGetsIn(job))),
    `write ${closed}`,
  );
  const newRoot = laid.replace(/^root:[^:]*:/m, `root:${md5('another-new-word')}:`);
  const without = (text: string, name: string): string =>
    text
      .split('\n')
      .filter((row) => !row.startsWith(`${name}:`))
      .join('\n');
  const onlyRoot = await writeOn(job.target, PASSWD_PATH, newRoot);
  check(
    'the word changed and the added account left, they can still get in',
    onlyRoot === 200 && (await mailMisses(job, stillGetsIn(job))),
    `write ${onlyRoot}`,
  );
  const lockedOut = without(newRoot, account);
  const tooMuch = await writeOn(job.target, PASSWD_PATH, without(lockedOut, 'guest'));
  check(
    "one of the customer's own accounts removed beside it is that kind's collateral miss",
    tooMuch === 200 && (await mailMisses(job, NOT_ALL_ACCOUNTS)),
    `write ${tooMuch}`,
  );
  const right = await writeOn(job.target, PASSWD_PATH, lockedOut);
  const paid = await mailWallet(job);
  check(
    'that account put back, it pays',
    right === 200 && paid.status === 200 && (await paidInFull(job)),
    `write ${right}, balance ${await balanceOf(job.wallet)}`,
  );
};

/** The one change a job asks undone. */
const changeOf = (job: Job) => {
  const { target } = missionRecords(job.missionNumber);
  if (target.action !== 'change') throw new Error(`no change to undo on ${job.missionNumber}`);
  return target;
};

/** Taken through the board: the briefing hands over the database login, which works from the
 *  machine inside; then the records' own misses, and paid. */
const workTheDatabaseJob = async () => {
  const job = DATABASE;
  const briefing = await acceptThroughBoard(job);
  const words = wordsIn(briefing);
  const account = /^ {2}mysql localhost (\S+)$/m.exec(briefing)?.[1] ?? '';
  const { table, column, from, to, namedBy, rowIndex } = changeOf(job);
  const shown = runHireme(['show', job.address]);
  const [backup] = recordsBackupFiles(job.missionNumber);
  check(
    'a job whose intruder changed a record hands over the database login too, and names no person, table, file or way in',
    briefing.includes("From there they got into the customer's records of ") &&
      account !== '' &&
      words.length === 3 &&
      Object.values(namedBy).every((value) => !briefing.includes(value)) &&
      !briefing.includes(table) &&
      !GIVEAWAYS.test(briefing),
    `${words.length} word(s), account ${account}`,
  );
  check(
    'show names the ending, the database login, the change to undo and the backup',
    shown.includes(`Kind:     incident, restore, ${missionSetting(job.missionNumber)}`) &&
      shown.includes(`Database: ${account} / ${words[2]}`) &&
      shown.includes(`${column} ${to} -> ${from}`) &&
      shown.includes(`Backup:   ${backup?.path}`),
    backup?.path ?? 'no backup',
  );

  const logins = await logInToBoth(job, words);
  const closed = await closeWayIn(job);
  const dump = await textOn(job.target, backup?.path ?? '');
  check(
    'root inside reads the backup, and with the edge closed the records still hold the change',
    logins.in &&
      dump === backup?.content &&
      closed === 200 &&
      (await mailMisses(job, STILL_CHANGED)),
    `ssh ${logins.edge.status}/${logins.inside.status}, dump ${dump?.length ?? 0} chars`,
  );
  const statement = (line: string) =>
    post(
      SESSIONS,
      signRequest(contractor, 'mysqlStatement', {
        essid: job.essid,
        target_ip: '127.0.0.1',
        port: 3306,
        username: account,
        password: words[2] ?? '',
        statement: line,
        caller_machine_id: job.target,
      }),
    );
  const where = Object.entries(namedBy)
    .map(([name, value]) => `${name} = '${value}'`)
    .join(' AND ');
  const fixed = await statement(`UPDATE ${table} SET ${column} = '${from}' WHERE ${where}`);
  const paid = await mailWallet(job);
  check(
    'the one value put back with the handed-over database login pays',
    fixed.status === 200 &&
      field(fixed.body, 'failed') !== true &&
      paid.status === 200 &&
      (await paidInFull(job)),
    `statement ${fixed.status}, row ${rowIndex}, balance ${await balanceOf(job.wallet)}`,
  );
};

/** Records in files: the backup copied over the live table loses the rows added since; the one cell
 *  put back pays. */
const workTheFiledJob = async () => {
  const job = FILED;
  const logins = await logInToBoth(job, await stage(job));
  const closed = await closeWayIn(job);
  const path = recordsFilePath(job.missionNumber);
  const live = (await textOn(job.target, path)) ?? '';
  const [backup] = recordsBackupFiles(job.missionNumber);
  const save = async (content: string): Promise<number> => {
    const opened = (await textOn(job.target, path)) ?? '';
    const saved = await post(
      PATCHES,
      signRequest(contractor, 'upsertPatch', {
        machine_id: job.target,
        path,
        content,
        owner: 'root',
        permissions: defaultFilePermissions('root'),
        node_type: 'file',
        base_hash: contentHash(opened),
      }),
    );
    return saved.status;
  };

  const copied = await save(backup?.content ?? '');
  check(
    'records in files: the backup copied over them loses the rows added since',
    logins.in && closed === 200 && copied === 200 && (await mailMisses(job, NOT_ALL_RESTORED)),
    `both logins ${logins.in}, save ${copied}`,
  );
  const { rowIndex, column, from } = changeOf(job);
  const at = (live.split('\n')[0] ?? '').split(',').indexOf(column);
  const restored = live
    .split('\n')
    .map((line, index) =>
      index === rowIndex + 1
        ? line
            .split(',')
            .map((value, place) => (place === at ? from : value))
            .join(',')
        : line,
    )
    .join('\n');
  const fixed = await save(restored);
  const paid = await mailWallet(job);
  check(
    'records in files: the one cell put back on the live rows pays',
    fixed === 200 && paid.status === 200 && (await paidInFull(job)),
    `save ${fixed}, balance ${await balanceOf(job.wallet)}`,
  );
};

const main = async () => {
  if (HIREME_IP === '' || homeEssid === undefined || ALL_JOBS.some((job) => job.address === '')) {
    console.error('the world does not hold what this check assumes');
    process.exit(2);
  }
  await cleanup();

  const status = await joinHome(contractor);
  if (status !== 200) {
    console.error(`Could not put a player on a network: status ${status}`);
    process.exit(2);
  }

  await workThePasswordJob();
  await workAHoleJob(NGINX, 'nginx');
  await workAHoleJob(REDIS, 'redis');
  await workTheNoWalletJob();
  await workABrickJob(EDGE_BRICK, 'nginx', 'edge');
  await workABrickJob(TARGET_BRICK, 'redis', 'inside');
  // The jobs above have sent the twenty mails an hour a player may, so the count starts over.
  await forgetSends();
  await workTheLockoutJob();
  await workTheDatabaseJob();
  await workTheFiledJob();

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
