// Wire-payload check for logging in with an ssh key — the claim no unit test can make.
//
// A key opens account U on a box when the box's live tree (its generated base with the
// journal replayed over it) lists the key's public half in U's ~/.ssh/authorized_keys. The
// endpoint tests prove that on in-memory deps; only the REAL journal proves a planted file
// is the one the door reads. Each of the four network doors is driven once:
//
//   - the own LAN (`authCreateSession`) onto a generated box: the key opens root with no
//     password, sshd writes `Accepted publickey … ED25519 SHA256:…`, a key the box does not
//     list is a 401 that writes nothing, and a changed root password leaves the key working;
//   - a fellow occupant's workstation over shared WiFi (`authCreateSessionSameLan`);
//   - another player's router by its public address (`authCreateSessionPublic`);
//   - a deep host behind an inner gateway's forward (`authCreateSessionInnerGateway`).
//
// And `ssh-copy-id`'s traffic, on a second box of the own LAN: an `scp`-kind password login,
// `~/.ssh` made and `authorized_keys` written through the patch endpoint on that session,
// then a key login that the same box refused before, with both logins in its auth.log.
//
// Usage (with v2 supabase + vercel dev running on 3100):
//   npx dotenv -e .env.development.local -- npx tsx scripts/testSshKeyLogin.ts
//
// Exits 0 when all checks pass, 1 on failure, 2 on missing env/fixture.

import { createClient } from '@supabase/supabase-js';
import { signRequest } from '../src/core/signedRequest/sign.js';
import { generateIdentity } from '../src/core/identity/identity.js';
import { generateIdentityIn } from '../src/test/factories/identityIn.js';
import { RIDGEMONT } from '../src/core/generation/world.js';
import { computeWorkstationId } from '../src/core/identity/workstation.js';
import { computeApGatewayId, computeInnerGatewayId } from '../src/core/identity/router.js';
import { generateHomeLan, type LanHost } from '../src/core/generation/generateHomeLan.js';
import { hostServices } from '../src/core/generation/remoteHostFs.js';
import { resolveLanHostIdentity } from '../src/core/generation/lanHostIdentity.js';
import { wifiPoolOf } from '../src/core/generation/generateWifi.js';
import { generateDeepLayer, seedNetworkDepth } from '../src/core/generation/generateDeepLayer.js';
import { hostMachineId } from '../src/core/generation/remoteHostId.js';
import { SERVICE_CATALOG } from '../src/core/services/serviceCatalog.js';
import { formatPidfileContent } from '../src/core/services/pidfile.js';
import { accountsIn } from '../src/core/sessions/passwdAccount.js';
import { makeKeyPair } from '../src/core/sessions/sshKey.js';
import { md5 } from '../src/core/generation/md5.js';
import { AUTH_LOG_PATH } from '../src/core/logging/authLog.js';
import { lanAddressFor } from '../src/core/network/lanAddress.js';
import { createFsView } from '../src/core/filesystem/fsView.js';
import { asAbsPath } from '../src/core/types.js';
import {
  defaultDirectoryPermissions,
  defaultFilePermissions,
} from '../src/core/filesystem/defaultPermissions.js';
import { leaveNetwork, standOnNetwork } from './standVantage.js';
import { publicAddressOf } from './publicAddressOf.js';
import { ALL_GENERATED_PASSWORDS } from '../src/test/passwords.js';

const SESSIONS = process.env.SESSIONS_ENDPOINT ?? 'http://localhost:3100/api/sessions';
const PATCHES = process.env.PATCHES_ENDPOINT ?? 'http://localhost:3100/api/patches';
const url = process.env.SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!url || !serviceKey) {
  console.error('Missing env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY');
  process.exit(2);
}

const sr = createClient(url, serviceKey, { auth: { persistSession: false } });

const results: { readonly pass: boolean }[] = [];
const check = (name: string, pass: boolean, detail: string) => {
  results.push({ pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  —  ${detail}`);
};

/** A failed seed leaves the checks running against nothing — a green run that tested
 *  nothing — so every write and read is loud. */
const mustNotFail = (label: string, error: { readonly message: string } | null): void => {
  if (error === null) return;
  console.error(`FATAL: ${label} failed: ${error.message}`);
  process.exit(1);
};

const fixtureMissing = (reason: string): never => {
  console.error(`FIXTURE: ${reason}`);
  process.exit(2);
};

const post = async (
  envelope: unknown,
  endpoint = SESSIONS,
): Promise<{ status: number; body: unknown }> => {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(envelope),
  });
  const body = await response.json().catch(() => null);
  return { status: response.status, body };
};

const machineOf = (body: unknown): string | undefined =>
  (body as { machine_id?: string } | null)?.machine_id;
// The own-LAN door names no machine: the client already knows which box it reached.
const userTypeOf = (body: unknown): string | undefined =>
  (body as { userType?: string } | null)?.userType;

type Identity = ReturnType<typeof generateIdentity>;

// The key under test, made as `ssh-keygen` makes one, and a second one nobody listed.
const randomKey = (comment: string) =>
  makeKeyPair({ bytes: crypto.getRandomValues(new Uint8Array(64)), comment });
const KEY = randomKey('mallory@kali');
const STRANGER = randomKey('nobody@nowhere');

const ROOT_ONLY = { read: ['root'], write: ['root'], execute: [] };
const WORLD_PID = { read: ['root', 'user', 'guest'], write: ['root'], execute: [] };

const row = (machineId: string, writer: Identity, over: Record<string, unknown>) => ({
  machine_id: machineId,
  writer_key: writer.publicKeyHex,
  updated_at: new Date().toISOString(),
  ...over,
});

/** Leave `home/.ssh/authorized_keys` listing KEY on `machineId`, as an account holder who
 *  had a shell there would: the directory first, then the file. */
const plantKey = async (options: {
  readonly machineId: string;
  readonly home: string;
  readonly owner: string;
  readonly writer: Identity;
}) => {
  const { error } = await sr.from('patches').insert([
    row(options.machineId, options.writer, {
      path: `${options.home}/.ssh`,
      content: '',
      owner: options.owner,
      permissions: ROOT_ONLY,
      node_type: 'directory',
    }),
    row(options.machineId, options.writer, {
      path: `${options.home}/.ssh/authorized_keys`,
      content: `${KEY.publicKey}\n`,
      owner: options.owner,
      permissions: ROOT_ONLY,
      node_type: 'file',
    }),
  ]);
  mustNotFail(`plant the key on ${options.machineId}`, error);
};

/** EVERY auth.log row on the box, whoever wrote it, joined: which writer a door logs under
 *  is not this check's claim. */
const authLogOf = async (machineId: string): Promise<string> => {
  const { data, error } = await sr
    .from('patches')
    .select('content')
    .eq('machine_id', machineId)
    .eq('path', AUTH_LOG_PATH);
  mustNotFail(`auth.log read on ${machineId}`, error);
  return ((data ?? []) as readonly { content: string }[]).map((entry) => entry.content).join('');
};

const publickeyLine = (user: string, fromIp: string) =>
  `Accepted publickey for ${user} from ${fromIp}: ED25519 ${KEY.fingerprint}`;

// === The own LAN: a generated box on a lab network, root's home planted. ===
const LAN_ESSID = 'KEY-LOGIN-WIFI';
const MALLORY_OCTET = 60;
const MALLORY_IP = lanAddressFor(LAN_ESSID, MALLORY_OCTET);
const mallory = generateIdentity();

const runsSsh = (essid: string, host: LanHost): boolean =>
  hostServices(essid, host).some(({ spec }) => spec === SERVICE_CATALOG.ssh);
const lanTarget =
  generateHomeLan(LAN_ESSID).hosts.find(
    (host) => host.kind === 'machine' && runsSsh(LAN_ESSID, host),
  ) ?? fixtureMissing(`${LAN_ESSID} carries no generated machine running ssh`);
const { machineId: LAN_BOX, baseFs: lanBase } = resolveLanHostIdentity(lanTarget, LAN_ESSID);
const lanRoot = accountsIn(lanBase).find((account) => account.username === 'root');
const LAN_ROOT_PW =
  ALL_GENERATED_PASSWORDS.find((candidate) => md5(candidate) === lanRoot?.hash) ??
  fixtureMissing(`no recoverable root password on ${lanTarget.ip}`);
const basePasswd = createFsView(lanBase, { cwd: asAbsPath('/') }).stat(asAbsPath('/etc/passwd'));
const LAN_PASSWD = basePasswd?.kind === 'file' ? basePasswd.content : fixtureMissing('no passwd');

const lanLogin = (credential: Record<string, string>) =>
  post(
    signRequest(mallory, 'authCreateSession', {
      session_id: crypto.randomUUID(),
      essid: LAN_ESSID,
      target_ip: lanTarget.ip,
      username: 'root',
      parent_session_id: null,
      source_ip: MALLORY_IP,
      ...credential,
    }),
  );

// === ssh-copy-id: a second generated box on the same lab network, root's home untouched. ===
const copyTarget =
  generateHomeLan(LAN_ESSID).hosts.find(
    (host) => host.kind === 'machine' && host.ip !== lanTarget.ip && runsSsh(LAN_ESSID, host),
  ) ?? fixtureMissing(`${LAN_ESSID} carries no second generated machine running ssh`);
const { machineId: COPY_BOX, baseFs: copyBase } = resolveLanHostIdentity(copyTarget, LAN_ESSID);
const copyRoot = accountsIn(copyBase).find((account) => account.username === 'root');
const COPY_ROOT_PW =
  ALL_GENERATED_PASSWORDS.find((candidate) => md5(candidate) === copyRoot?.hash) ??
  fixtureMissing(`no recoverable root password on ${copyTarget.ip}`);

const copyLogin = (credential: Record<string, string>, sessionId: string = crypto.randomUUID()) =>
  post(
    signRequest(mallory, 'authCreateSession', {
      session_id: sessionId,
      essid: LAN_ESSID,
      target_ip: copyTarget.ip,
      username: 'root',
      parent_session_id: null,
      source_ip: MALLORY_IP,
      ...credential,
    }),
  );

/** One row through the shipped patch endpoint, as the client's patch API signs it. */
const upsert = (fields: Record<string, unknown>) =>
  post(
    signRequest(mallory, 'upsertPatch', { machine_id: COPY_BOX, owner: 'root', ...fields }),
    PATCHES,
  );

// === Shared WiFi and the public address: alice's network, her workstation and router. ===
const alice = generateIdentityIn(RIDGEMONT);
const bob = generateIdentityIn(RIDGEMONT);
const carol = generateIdentityIn(RIDGEMONT);
const A_ESSID = 'ABSTERGO-NET';
const C_ESSID = 'UPSTAIRS-NEIGHBOR';
const A_WS_NAME = 'skylab';
const A_WS = computeWorkstationId(A_WS_NAME, alice.publicKeyHex);
const A_OCTET = 11;
const B_OCTET = 12;
const C_OCTET = 13;
const A_LAN = lanAddressFor(A_ESSID, A_OCTET);
const A_ROUTER = computeApGatewayId(A_ESSID);
const A_PUBLIC_IP = publicAddressOf(A_ESSID);
const C_PUBLIC_IP = publicAddressOf(C_ESSID);

// === The deep layer: a guest on the host behind an inner gateway's forward. ===
const DEEP_ESSID =
  wifiPoolOf(RIDGEMONT).find((essid) => seedNetworkDepth(essid) >= 1) ??
  fixtureMissing('no network in the pool seeds a deep layer');
const dave = generateIdentity();
const innerGateway =
  generateHomeLan(DEEP_ESSID).hosts.find(
    (host) => host.kind === 'router' && Number(host.ip.split('.')[3]) !== 1,
  ) ?? fixtureMissing('no inner gateway on the generated LAN');
const INNER_GW_ID = computeInnerGatewayId(DEEP_ESSID, Number(innerGateway.ip.split('.')[3]));
const deep = generateDeepLayer(DEEP_ESSID, { machineId: INNER_GW_ID, kind: 'router' });
const DEEP_ID = hostMachineId(deep.host, DEEP_ESSID);
const FORWARD = `# NAT port-forward table\nforward 2222 to ${deep.host.ip}:22\n`;

const cleanUp = async () => {
  for (const essid of [LAN_ESSID, A_ESSID, C_ESSID, DEEP_ESSID]) await leaveNetwork(sr, essid);
  for (const machineId of [LAN_BOX, COPY_BOX, A_WS, A_ROUTER, INNER_GW_ID, DEEP_ID]) {
    await sr.from('patches').delete().eq('machine_id', machineId);
  }
  for (const player of [mallory, alice, bob, carol, dave]) {
    await sr.from('sessions').delete().eq('player_key', player.publicKeyHex);
  }
};

const ownLan = async () => {
  console.log(`\nOwn LAN: ${lanTarget.ip} on ${LAN_ESSID} → ${LAN_BOX}`);
  await standOnNetwork(sr, LAN_ESSID, mallory, MALLORY_OCTET);
  await plantKey({ machineId: LAN_BOX, home: '/root', owner: 'root', writer: mallory });

  const byKey = await lanLogin({ private_key: KEY.privateKey });
  const afterKey = await authLogOf(LAN_BOX);
  check(
    'the planted key opens root on the own-LAN box with no password',
    byKey.status === 200 && userTypeOf(byKey.body) === 'root',
    `status=${byKey.status} userType=${userTypeOf(byKey.body) ?? '-'}`,
  );
  check(
    'sshd records it as a key login, naming the key',
    afterKey.includes(publickeyLine('root', MALLORY_IP)),
    `log tail=${afterKey.trim().split('\n').slice(-1)[0] ?? '(empty)'}`,
  );

  const byStranger = await lanLogin({ private_key: STRANGER.privateKey });
  const afterStranger = await authLogOf(LAN_BOX);
  check(
    'a key the box does not list is refused and writes no line',
    byStranger.status === 401 && afterStranger === afterKey,
    `status=${byStranger.status} log grew by ${afterStranger.length - afterKey.length} chars`,
  );

  // Root's password changes under the key: the old one stops working, the key does not.
  const rehashed = LAN_PASSWD.replace(`root:${lanRoot?.hash ?? ''}:`, `root:${md5('changed-pw')}:`);
  const { error } = await sr.from('patches').insert(
    row(LAN_BOX, mallory, {
      path: '/etc/passwd',
      content: rehashed,
      owner: 'root',
      permissions: { read: ['root', 'user', 'guest'], write: ['root'], execute: [] },
      node_type: 'file',
    }),
  );
  mustNotFail('change root’s password', error);
  const byOldPassword = await lanLogin({ password: LAN_ROOT_PW });
  const byKeyAgain = await lanLogin({ private_key: KEY.privateKey });
  check(
    'after the password changes the old one is refused and the key still opens root',
    rehashed !== LAN_PASSWD && byOldPassword.status === 401 && byKeyAgain.status === 200,
    `old password=${byOldPassword.status} key=${byKeyAgain.status}`,
  );
};

const copyId = async () => {
  console.log(`\nssh-copy-id: ${copyTarget.ip} on ${LAN_ESSID} → ${COPY_BOX}`);

  const before = await copyLogin({ private_key: KEY.privateKey });
  check(
    'before the copy, the key opens nothing on the second box',
    before.status === 401,
    `status=${before.status}`,
  );

  const sessionId = `scp-root-${Date.now()}`;
  const byPassword = await copyLogin({ password: COPY_ROOT_PW, kind: 'scp' }, sessionId);
  const made = await upsert({
    path: '/root/.ssh',
    content: null,
    permissions: defaultDirectoryPermissions('root'),
    is_new: true,
    node_type: 'directory',
  });
  const written = await upsert({
    path: '/root/.ssh/authorized_keys',
    content: `${KEY.publicKey}\n`,
    permissions: defaultFilePermissions('root'),
    node_type: 'file',
  });
  await post(signRequest(mallory, 'endSession', { session_id: sessionId }));
  check(
    'one password login makes ~/.ssh and writes authorized_keys through the patch endpoint',
    byPassword.status === 200 && made.status === 200 && written.status === 200,
    `login=${byPassword.status} mkdir=${made.status} write=${written.status}`,
  );

  const after = await copyLogin({ private_key: KEY.privateKey });
  const log = await authLogOf(COPY_BOX);
  check(
    'after the copy, the key opens root with no password',
    after.status === 200 && userTypeOf(after.body) === 'root',
    `status=${after.status} userType=${userTypeOf(after.body) ?? '-'}`,
  );
  const passwordAt = log.indexOf(`Accepted password for root from ${MALLORY_IP}`);
  check(
    'its auth.log holds the copy’s ordinary password login, then the key login',
    passwordAt >= 0 && log.indexOf(publickeyLine('root', MALLORY_IP)) > passwordAt,
    `log tail=${log.trim().split('\n').slice(-2).join(' | ')}`,
  );
};

const sameLan = async () => {
  console.log(`\nSame LAN: bob → alice's ${A_WS_NAME} at ${A_LAN} on ${A_ESSID}`);
  await standOnNetwork(sr, A_ESSID, alice, A_OCTET, A_WS_NAME);
  await standOnNetwork(sr, A_ESSID, bob, B_OCTET, 'nebuchadnezzar');
  const { error } = await sr.from('patches').insert(
    row(A_WS, alice, {
      path: '/var/run/sshd.pid',
      content: formatPidfileContent(SERVICE_CATALOG.ssh, 22),
      owner: 'root',
      permissions: WORLD_PID,
      node_type: 'file',
    }),
  );
  mustNotFail('start sshd on alice’s workstation', error);
  await plantKey({ machineId: A_WS, home: '/home/guest', owner: 'guest', writer: alice });

  const byKey = await post(
    signRequest(bob, 'authCreateSessionSameLan', {
      session_id: crypto.randomUUID(),
      essid: A_ESSID,
      target_ip: A_LAN,
      username: 'guest',
      private_key: KEY.privateKey,
    }),
  );
  const log = await authLogOf(A_WS);
  check(
    'the key opens guest on a fellow occupant’s workstation',
    byKey.status === 200 && machineOf(byKey.body) === A_WS,
    `status=${byKey.status} machine=${machineOf(byKey.body) ?? '-'}`,
  );
  check(
    'that workstation’s sshd records a key login',
    log.includes('Accepted publickey for guest from ') && log.includes(KEY.fingerprint),
    `log tail=${log.trim().split('\n').slice(-1)[0] ?? '(empty)'}`,
  );
};

const publicAddress = async () => {
  console.log(`\nPublic: carol (${C_ESSID}) → ${A_PUBLIC_IP}, alice's router`);
  await standOnNetwork(sr, C_ESSID, carol, C_OCTET, 'serenity');
  await plantKey({ machineId: A_ROUTER, home: '/root', owner: 'root', writer: alice });

  const byKey = await post(
    signRequest(carol, 'authCreateSessionPublic', {
      session_id: crypto.randomUUID(),
      target: A_PUBLIC_IP,
      username: 'root',
      private_key: KEY.privateKey,
    }),
  );
  const log = await authLogOf(A_ROUTER);
  check(
    'the key opens root on another player’s router by its public address',
    byKey.status === 200 && machineOf(byKey.body) === A_ROUTER,
    `status=${byKey.status} machine=${machineOf(byKey.body) ?? '-'}`,
  );
  check(
    'the router’s sshd records a key login from carol’s public address',
    log.includes(publickeyLine('root', C_PUBLIC_IP)),
    `log tail=${log.trim().split('\n').slice(-1)[0] ?? '(empty)'}`,
  );
};

const deepLayer = async () => {
  console.log(`\nDeep: dave → ${innerGateway.ip}:2222 → ${deep.host.ip} on ${DEEP_ESSID}`);
  await standOnNetwork(sr, DEEP_ESSID, dave, 40);
  const { error } = await sr.from('patches').insert(
    row(INNER_GW_ID, dave, {
      path: '/etc/iptables/rules.v4',
      content: FORWARD,
      owner: 'root',
      permissions: ROOT_ONLY,
      node_type: 'file',
    }),
  );
  mustNotFail('open the forward on the inner gateway', error);
  await plantKey({ machineId: DEEP_ID, home: '/home/guest', owner: 'guest', writer: dave });

  const byKey = await post(
    signRequest(dave, 'authCreateSessionInnerGateway', {
      session_id: crypto.randomUUID(),
      essid: DEEP_ESSID,
      target: innerGateway.ip,
      username: 'guest',
      private_key: KEY.privateKey,
      port: 2222,
      parent_session_id: null,
      source_ip: null,
    }),
  );
  const log = await authLogOf(DEEP_ID);
  check(
    'the key opens guest on the deep host behind the forward',
    byKey.status === 200 && machineOf(byKey.body) === DEEP_ID,
    `status=${byKey.status} machine=${machineOf(byKey.body) ?? '-'}`,
  );
  check(
    'the deep host’s sshd records a key login',
    log.includes('Accepted publickey for guest from ') && log.includes(KEY.fingerprint),
    `log tail=${log.trim().split('\n').slice(-1)[0] ?? '(empty)'}`,
  );
};

const main = async () => {
  // Cleaned at SETUP as well as teardown: these machine ids are seeded from the ESSIDs and
  // so are the same on every run, and a crashed run's rows would read as this run's.
  await cleanUp();
  await ownLan();
  await copyId();
  await sameLan();
  await publicAddress();
  await deepLayer();
  await cleanUp();

  const passed = results.filter((result) => result.pass).length;
  console.log(`\n${passed}/${results.length} checks passed`);
  process.exit(passed === results.length ? 0 : 1);
};

void main();
