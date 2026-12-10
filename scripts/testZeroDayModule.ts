// Wire-payload smoke for exploit modules: a zero-day bought at buyit.io through the REAL
// /api/network `resolveHttpFetch` and /api/wallet `transfer`, then fired through the REAL
// /api/sessions `exploitCreateSession`, against a running `vercel dev` + supabase.
//
// A module is a file under `~/.msf4/modules/` whose token, made under the deployment's
// mission secret, opens one release before the world publishes its CVE. Everything
// below is read off the world at the day the SERVER stands on, so the file does not rot.
//
// Net-new under test (the locally-untypechecked api/ runtime):
//   - buyit.io's catalogue lists the release the target was walked onto, never its CVE;
//     the item page quotes the buyer's own order address; the module path refuses until
//     the price has arrived there, paid as `wallet send` pays, and then serves the module,
//     made under the deployment secret (the fetch handler's `missionSecret`).
//   - buyit.io's access log records the module fetched.
//   - The endpoint hands the door the deployment secret (`MISSION_KEY_SECRET`): a module
//     made here under the same env file opens a box the world has not published a hole
//     on yet. A missing wire would answer 500 `mission_secret_missing`.
//   - The modules are read off the caller's OWN workstation journal, in the home of the
//     account the request names (`caller_account`), through the real `patches` reads.
//   - The box is a generated LAN machine walked onto its package's newest release, as a
//     root's `apt upgrade` would, so without the module it bounces.
//   - The break-in's line in the daemon's own log names the CVE not yet public.
//   - A module in another account's home, or one made under another secret, opens
//     nothing, with the uniform refusal.
//
// Usage (with v2 supabase + vercel dev running on 3100):
//   npx dotenv -e .env.development.local -- npx tsx scripts/testZeroDayModule.ts
//
// Exits 0 when all checks pass, 1 on failure, 2 on missing env or an unusable world.

import { createClient } from '@supabase/supabase-js';
import { apGatewayLogWriterKey } from '../src/core/logging/apGatewayLogWriter.js';
import { signRequest } from '../src/core/signedRequest/sign.js';
import { generateIdentity } from '../src/core/identity/identity.js';
import { computeWorkstationId } from '../src/core/identity/workstation.js';
import { generateHomeLan, type LanHost } from '../src/core/generation/generateHomeLan.js';
import { hostServices } from '../src/core/generation/remoteHostFs.js';
import { resolveLanHostIdentity } from '../src/core/generation/lanHostIdentity.js';
import { lanAddressFor } from '../src/core/network/lanAddress.js';
import { md5 } from '../src/core/generation/md5.js';
import { accountAtOrAbove } from '../src/core/sessions/passwdAccount.js';
import { exploitOutcome, type ExploitOutcome } from '../src/core/cve/exploitEffect.js';
import { liveCve } from '../src/core/cve/liveCve.js';
import { installedRelease, newestReleaseOn } from '../src/core/cve/packageTimeline.js';
import { gameDayAt } from '../src/core/cve/worldClock.js';
import {
  DPKG_STATUS_PATH,
  DPKG_STATUS_PERMISSIONS,
  readDpkgStatus,
  withPackageVersion,
} from '../src/core/packages/dpkgStatus.js';
import { exploitLogOf, type ServiceSpec } from '../src/core/services/serviceCatalog.js';
import { serviceRunningOn } from '../src/core/services/pidfile.js';
import { releaseModule } from '../src/core/buyit/moduleToken.js';
import { catalogueRowFor } from '../src/core/buyit/catalogue.js';
import { orderAddress } from '../src/core/buyit/order.js';
import { BUYIT_DOMAIN, BUYIT_NETWORK } from '../src/core/generation/fixedSites.js';
import { siteAddress } from '../src/core/generation/publisher.js';
import { computeApGatewayId } from '../src/core/identity/router.js';
import { ACCESS_LOG_PATH } from '../src/core/logging/accessLog.js';
import { generateWalletKey, signerOf } from '../src/core/wallet/walletKey.js';
import { asEpochMs } from '../src/core/types.js';

const SESSIONS = process.env.SESSIONS_ENDPOINT ?? 'http://localhost:3100/api/sessions';
const NETWORK = process.env.NETWORK_ENDPOINT ?? 'http://localhost:3100/api/network';
const WALLET = process.env.WALLET_ENDPOINT ?? 'http://localhost:3100/api/wallet';
const url = process.env.SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const secret = process.env.MISSION_KEY_SECRET;

if (!url || !serviceKey || !secret) {
  console.error('Missing env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, MISSION_KEY_SECRET');
  process.exit(2);
}

const sr = createClient(url, serviceKey, { auth: { persistSession: false } });

const results: boolean[] = [];
const check = (name: string, pass: boolean, detail: string) => {
  results.push(pass);
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  —  ${detail}`);
};

const ATTACKER_OCTET = 50;
const ACCOUNT = 'player';
const attacker = generateIdentity();
const attackerMachine = computeWorkstationId('rig', attacker.publicKeyHex);
const today = gameDayAt(asEpochMs(Date.now()));

/** A LAN machine running a service whose package's newest release has a CVE the world has
 *  not published yet, and what a module for that release grants there: a shell, which
 *  mints a row this run reads back, or a file read, aimed at a file every tier reads. */
type Target = {
  readonly host: LanHost;
  readonly spec: ServiceSpec;
  /** The package behind the port, which the module is made for. */
  readonly pkg: string;
  readonly port: number;
  readonly machineId: string;
  readonly manifest: string;
  readonly version: string;
  readonly outcome: ExploitOutcome;
};

/** The effects this run knows how to fire and read back. */
const OPENS = new Set(['shell_full', 'shell_limited', 'file_read']);
const READ_PATH = '/etc/passwd';

const targetOn = (essid: string, host: LanHost): Target | undefined => {
  const { machineId, baseFs } = resolveLanHostIdentity(host, essid);
  for (const { spec, port } of hostServices(essid, host)) {
    // The program that really answers on the port, as the door reads it: a web port may
    // be served by apache2 rather than the catalog's default nginx.
    const pkg = serviceRunningOn(baseFs, port)?.package;
    if (pkg === undefined) continue;
    const version = newestReleaseOn(pkg, today);
    if (version === undefined || liveCve(pkg, version, today) !== undefined) continue;
    const release = installedRelease(pkg, version, today);
    if (release === undefined) continue;
    const outcome = exploitOutcome(pkg, version, today, (cve) => cve === release.cve);
    if (outcome === undefined || !OPENS.has(outcome.effect)) continue;
    if (accountAtOrAbove(baseFs, outcome.tier) === undefined) continue;
    const manifest = withPackageVersion(readDpkgStatus(baseFs), pkg, version);
    return { host, spec, pkg, port, machineId, manifest, version, outcome };
  }
  return undefined;
};

/** Networks tried in turn until one has such a machine: which packages hold a shell
 *  zero-day moves with the day, and which services a network runs with its name. */
const CANDIDATE_ESSIDS = [
  'ZERO-DAY-LAB-WIFI',
  'BEAN-THERE-WIFI',
  'GRAD-STUDENT-WIFI',
  'SHINRA-5G',
  'CAFE-CORNER',
  'PIED-PIPER-GUEST',
  'NACHO-WIFI',
  'THE-PROMISED-LAN',
];

const found = CANDIDATE_ESSIDS.flatMap((essid) =>
  generateHomeLan(essid).hosts.flatMap((host) => {
    const hit = targetOn(essid, host);
    return hit === undefined ? [] : [{ essid, target: hit }];
  }),
)[0];

if (found === undefined) {
  console.error(
    'No candidate network has a machine whose newest release is a shell zero-day today',
  );
  process.exit(2);
}
const { essid: ESSID, target } = found;

const post = async (
  envelope: unknown,
  endpoint: string = SESSIONS,
): Promise<{ status: number; body: unknown }> => {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(envelope),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
};

let fired = 0;
const fire = () => {
  fired += 1;
  return post(
    signRequest(attacker, 'exploitCreateSession', {
      session_id: `exploit-zero-${fired}-${Date.now()}`,
      essid: ESSID,
      target_ip: target.host.ip,
      port: target.port,
      caller_machine_id: attackerMachine,
      caller_account: ACCOUNT,
      parent_session_id: null,
      ...(target.outcome.effect === 'file_read' ? { arg: READ_PATH } : {}),
    }),
  );
};

const upsertRow = async (row: {
  readonly machineId: string;
  readonly path: string;
  readonly content: string | null;
  readonly owner: string;
  readonly permissions: unknown;
}) => {
  const { error } = await sr.from('patches').upsert(
    {
      machine_id: row.machineId,
      path: row.path,
      content: row.content,
      owner: row.owner,
      permissions: row.permissions,
      node_type: 'file',
      writer_key: attacker.publicKeyHex,
      is_new: true,
    },
    { onConflict: 'machine_id,path,writer_key' },
  );
  if (error) throw new Error(`patch seed failed (${row.path}): ${error.message}`);
};

const MODULE_PATH = `/home/${ACCOUNT}/.msf4/modules/zero.rb`;
const ELSEWHERE_PATH = '/home/admin/.msf4/modules/zero.rb';

const plantModule = (path: string, content: string | null) =>
  upsertRow({ machineId: attackerMachine, path, content, owner: ACCOUNT, permissions: null });

const moduleUnder = (moduleSecret: string): string => {
  const made = releaseModule({
    pkg: target.pkg,
    version: target.version,
    secret: moduleSecret,
    gameDay: today,
  });
  if (!made.ok) throw new Error(made.error);
  return made.module;
};

const errorOf = (body: unknown): string | undefined =>
  (body as { error?: string } | null)?.error ?? undefined;

const contentOf = (body: unknown): string => {
  const content = (body as { content?: unknown } | null)?.content;
  return typeof content === 'string' ? content : '';
};

// ---- the shop ----

const BUYIT_IP = siteAddress(BUYIT_DOMAIN) ?? '';
const BUYIT_MACHINE = computeApGatewayId(BUYIT_NETWORK);
const listing = catalogueRowFor(target.pkg, today);
const ORDER = orderAddress(attacker.publicKeyHex, target.pkg, target.version);
const MODULE_URL_PATH = `/module/${target.pkg}/${target.version}`;

/** The attacker reading a buyit.io page, as `curl` or `lynx` does. */
const shop = (path: string) =>
  post(signRequest(attacker, 'resolveHttpFetch', { target: BUYIT_IP, port: 80, path }), NETWORK);

// The buyer's purse: a wallet the operator mints to, which pays for the module.
const purse = generateWalletKey();

/** Sends `amount` from the purse to the order address, as `wallet send` does. */
const pay = async (amount: number) => {
  const sent = await post(
    signRequest(signerOf(purse.keyHex), 'transfer', { to: ORDER, amount, sequence: 0 }),
    WALLET,
  );
  if (sent.status !== 200) {
    throw new Error(`payment refused: ${sent.status} ${JSON.stringify(sent.body)}`);
  }
};

/** How many times buyit.io's access log names the module path: counted before and after
 *  the fetch, since an earlier run on the same day wrote the same line. */
const moduleFetchesLogged = async (): Promise<number> => {
  const { data, error } = await sr
    .from('patches')
    .select('content')
    .eq('machine_id', BUYIT_MACHINE)
    .eq('path', ACCESS_LOG_PATH)
    .eq('writer_key', apGatewayLogWriterKey(BUYIT_NETWORK))
    .maybeSingle();
  if (error) throw new Error(`log read failed: ${error.message}`);
  return (data?.content ?? '').split(`GET ${MODULE_URL_PATH} `).length - 1;
};

const logPath = exploitLogOf(target.spec).path;

const cleanUp = async () => {
  await sr.from('patches').delete().eq('machine_id', target.machineId).eq('path', DPKG_STATUS_PATH);
  await sr.from('patches').delete().eq('machine_id', target.machineId).eq('path', logPath);
  await sr.from('patches').delete().eq('machine_id', attackerMachine);
  await sr.from('sessions').delete().eq('player_key', attacker.publicKeyHex);
  await sr.from('network_lan_leases').delete().eq('essid', ESSID).eq('octet', ATTACKER_OCTET);
  await sr.from('home_network_occupants').delete().eq('essid', ESSID);
  for (const address of [purse.address, ORDER]) {
    await sr.from('wallet_transfers').delete().eq('to_address', address);
    await sr.from('wallet_transfers').delete().eq('from_address', address);
    await sr.from('wallet_balances').delete().eq('address', address);
  }
};

const seatAttacker = async () => {
  const lease = await sr
    .from('network_lan_leases')
    .upsert(
      { essid: ESSID, owner_key: attacker.publicKeyHex, octet: ATTACKER_OCTET },
      { onConflict: 'essid,owner_key' },
    );
  if (lease.error) throw new Error(`lease seed failed: ${lease.error.message}`);
  const seated = await sr.from('home_network_occupants').upsert(
    {
      essid: ESSID,
      owner_key: attacker.publicKeyHex,
      workstation_machine_id: attackerMachine,
      workstation_username: ACCOUNT,
      workstation_machine_name: 'rig',
      workstation_root_hash: md5('root-secret'),
    },
    { onConflict: 'essid,owner_key' },
  );
  if (seated.error) throw new Error(`occupancy seed failed: ${seated.error.message}`);
};

const main = async () => {
  console.log(
    `World day ${today} on ${ESSID}: ${target.host.ip}:${target.port} (${target.spec.service}) ` +
      `walked to ${target.pkg} ${target.version} → ${target.outcome.cve} / ` +
      `${target.outcome.severity} / ${target.outcome.effect} / ${target.outcome.tier}, ` +
      `attacker at ${lanAddressFor(ESSID, ATTACKER_OCTET)}\n`,
  );
  await cleanUp();
  await seatAttacker();
  // The box moved onto the newest release, as its root's `apt upgrade` would leave it.
  await upsertRow({
    machineId: target.machineId,
    path: DPKG_STATUS_PATH,
    content: target.manifest,
    owner: 'root',
    permissions: DPKG_STATUS_PERMISSIONS,
  });

  // 1. Patched, and nothing published against it: the door holds.
  const bare = await fire();
  check(
    'the patched box bounces a fire with no module',
    bare.status === 404 && errorOf(bare.body) === 'not_vulnerable',
    `${bare.status} ${JSON.stringify(bare.body)}`,
  );

  // 2. The shop has it, priced by its severity, and never says which CVE it is.
  if (listing === undefined) throw new Error(`${target.pkg} is not on buyit's shelf today`);
  const catalogue = await shop('/catalogue');
  check(
    'the catalogue lists the release, linked to its item, naming no CVE',
    catalogue.status === 200 &&
      contentOf(catalogue.body).includes(`<a href="/item/${target.pkg}">`) &&
      contentOf(catalogue.body).includes(`<td>${target.version}</td>`) &&
      !contentOf(catalogue.body).includes('CVE-'),
    `${catalogue.status}, ${contentOf(catalogue.body).length} bytes`,
  );

  const item = await shop(`/item/${target.pkg}`);
  check(
    "the item page quotes the buyer's own order address and the whole price",
    item.status === 200 && contentOf(item.body).includes(`$ wallet send ${ORDER} ${listing.price}`),
    `${item.status} order ${ORDER}, price ${listing.price}`,
  );

  const unpaid = await shop(MODULE_URL_PATH);
  check(
    'the module path refuses before the price has arrived',
    unpaid.status === 200 && contentOf(unpaid.body).includes('Not paid in full'),
    `${unpaid.status} ${
      contentOf(unpaid.body)
        .split('\n')
        .find((line) => line.includes('paid')) ?? ''
    }`,
  );

  // 3. Paid as `wallet send` pays, the same path serves the module.
  const minted = await sr.rpc('wallet_mint', {
    mint_to: purse.address,
    mint_amount: listing.price,
  });
  if (minted.error) throw new Error(`mint failed: ${minted.error.message}`);
  await pay(listing.price);
  const paidItem = await shop(`/item/${target.pkg}`);
  check(
    'the item page, once paid, says how to save the module',
    contentOf(paidItem.body).includes(`$ curl http://${BUYIT_DOMAIN}${MODULE_URL_PATH} > `),
    `${paidItem.status}`,
  );

  const loggedBefore = await moduleFetchesLogged();
  const bought = await shop(MODULE_URL_PATH);
  check(
    'the module path serves the module, made under the deployment secret',
    bought.status === 200 && contentOf(bought.body) === moduleUnder(secret),
    `${bought.status} ${contentOf(bought.body).split('\n').at(-2) ?? ''}`,
  );
  check(
    "buyit.io's access log records the module fetched",
    (await moduleFetchesLogged()) === loggedBefore + 1,
    `GET ${MODULE_URL_PATH}`,
  );

  // 4. The bought module in the caller's own home opens the box, as publication later will.
  await plantModule(MODULE_PATH, contentOf(bought.body));
  const held = await fire();
  const heldBody = held.body as { cve?: string; userType?: string; tier?: string } | null;
  check(
    'a held module opens the box before its CVE publishes',
    held.status === 200 &&
      heldBody?.cve === target.outcome.cve &&
      (heldBody.userType ?? heldBody.tier) === target.outcome.tier,
    `${held.status} ${JSON.stringify(held.body).slice(0, 200)}`,
  );

  if (target.outcome.effect.startsWith('shell_')) {
    const { data: rows } = await sr
      .from('sessions')
      .select('machine_id, kind')
      .eq('player_key', attacker.publicKeyHex);
    check(
      'the fire mints a shell on the target',
      (rows ?? []).some(
        (row) => row.machine_id === target.machineId && String(row.kind).startsWith('exploit'),
      ),
      JSON.stringify(rows),
    );
  }

  const { data: log } = await sr
    .from('patches')
    .select('content')
    .eq('machine_id', target.machineId)
    .eq('path', logPath)
    .eq('writer_key', apGatewayLogWriterKey(ESSID))
    .maybeSingle();
  check(
    'the daemon’s log names the CVE not yet public',
    (log?.content ?? '').includes(target.outcome.cve),
    `${logPath}: ${(log?.content ?? '').trim().split('\n').at(-1) ?? '(none)'}`,
  );

  // 5. The same module in another account's home is not the caller's to fire.
  await plantModule(MODULE_PATH, null);
  await plantModule(ELSEWHERE_PATH, moduleUnder(secret));
  const elsewhere = await fire();
  check(
    'a module in another account’s home opens nothing',
    elsewhere.status === 404 && errorOf(elsewhere.body) === 'not_vulnerable',
    `${elsewhere.status} ${JSON.stringify(elsewhere.body)}`,
  );

  // 6. A module made under another deployment's secret opens nothing.
  await plantModule(ELSEWHERE_PATH, null);
  await plantModule(MODULE_PATH, moduleUnder(`${secret}-elsewhere`));
  const forged = await fire();
  check(
    'a module made under another secret opens nothing',
    forged.status === 404 && errorOf(forged.body) === 'not_vulnerable',
    `${forged.status} ${JSON.stringify(forged.body)}`,
  );

  await cleanUp();
  const failed = results.filter((pass) => !pass).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed === 0 ? 0 : 1);
};

main().catch(async (error: unknown) => {
  console.error(error);
  await cleanUp().catch(() => undefined);
  process.exit(1);
});
