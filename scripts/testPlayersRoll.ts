// Wire-payload smoke for WHOISIT.IO'S ROLL OF PLAYERS, through the REAL /api/network endpoint
// against a running `vercel dev` + supabase.
//
// Net-new under test (the locally-untypechecked api/ runtime and its two reads):
//   - EVERY HANDLE, WHERE ITS PLAYER STANDS. `GET /players` lists each emailit handle as its
//     mailbox, in the town the player who opened it starts in when they have never ridden.
//   - A RIDE MOVES THEM. Once a `player_locations` row stands, every handle that player opened
//     is listed in its town.
//   - FROM A FUNCTION. A root's file planted at /players is never served, a form there is 405,
//     and the front page links to the roll.
//   - THE LOG. Each fetch is a `GET /players` line in whoisit's access.log.
//
// The roll is the whole world's, so other handles may already be on it: this check reads only
// the rows of the handles it opens.
//
// Usage (with v2 supabase + vercel dev running on 3100):
//   npx dotenv -e .env.development.local -- npx tsx scripts/testPlayersRoll.ts
//
// Exits 0 when all checks pass, 1 on failure, 2 on missing env.

import { createClient } from '@supabase/supabase-js';
import { signRequest } from '../src/core/signedRequest/sign.js';
import { generateIdentity } from '../src/core/identity/identity.js';
import { computeApGatewayId } from '../src/core/identity/router.js';
import { siteAddress } from '../src/core/generation/publisher.js';
import { WHOISIT_DOMAIN, WHOISIT_NETWORK } from '../src/core/generation/fixedSites.js';
import { startingTown } from '../src/core/generation/startingTown.js';
import { TOWNS } from '../src/core/generation/world.js';
import { WEB_PAGE_FILE } from '../src/core/generation/baseFs.js';
import { apGatewayLogWriterKey } from '../src/core/logging/apGatewayLogWriter.js';
import { ACCESS_LOG_PATH } from '../src/core/logging/accessLog.js';
import { md5 } from '../src/core/generation/md5.js';

const NETWORK = process.env.NETWORK_ENDPOINT ?? 'http://localhost:3100/api/network';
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

const post = async (envelope: unknown): Promise<{ status: number; body: unknown }> => {
  const response = await fetch(NETWORK, {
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

const WHOISIT_IP = siteAddress(WHOISIT_DOMAIN) ?? '';
const WHOISIT_MACHINE = computeApGatewayId(WHOISIT_NETWORK);
const PLANTED_PATH = '/var/www/html/players';

/** A suffix no earlier run used, so every handle here is fresh. */
const RUN = Date.now().toString(36).slice(-6);
const handleFor = (name: string): string => `${name}${RUN}`;

/** The player every handle here is opened by, so they can all be removed afterwards. */
const owner = generateIdentity();
const visitor = generateIdentity();

const fetchAt = (path: string, form?: string) =>
  post(
    signRequest(visitor, 'resolveHttpFetch', {
      target: WHOISIT_IP,
      port: 80,
      path,
      ...(form === undefined ? {} : { body: form }),
    }),
  );

const openMailbox = async (handle: string) => {
  const { error } = await sr.from('email_accounts').insert({
    handle,
    password_md5: md5('s3cret'),
    signed_up_by: owner.publicKeyHex,
  });
  if (error) throw new Error(`account insert failed: ${error.message}`);
};

/** The town each mailbox on the page stands in, by mailbox. */
const townsOn = (content: string): ReadonlyMap<string, string> =>
  new Map(
    [...content.matchAll(/<tr><td>([^<]*)<\/td><td>([^<]*)<\/td><\/tr>/g)].map((match) => [
      match[1]!,
      match[2]!,
    ]),
  );

const whoisitLog = async (): Promise<string> => {
  const { data, error } = await sr
    .from('patches')
    .select('content')
    .eq('machine_id', WHOISIT_MACHINE)
    .eq('path', ACCESS_LOG_PATH)
    .eq('writer_key', apGatewayLogWriterKey(WHOISIT_NETWORK))
    .maybeSingle();
  if (error) throw new Error(`log read failed: ${error.message}`);
  return (data as { content?: string | null } | null)?.content ?? '';
};

const cleanup = async () => {
  await sr.from('email_accounts').delete().eq('signed_up_by', owner.publicKeyHex);
  await sr.from('player_locations').delete().eq('owner_key', owner.publicKeyHex);
  await sr.from('patches').delete().eq('machine_id', WHOISIT_MACHINE).eq('path', PLANTED_PATH);
};

const main = async () => {
  if (WHOISIT_IP === '') {
    console.error('the world does not hold what this check assumes');
    process.exit(2);
  }
  await cleanup();
  // The log holds earlier runs' lines too: only what this run adds is checked.
  const logBefore = await whoisitLog();

  const neo = `${handleFor('neo')}@emailit.io`;
  const anderson = `${handleFor('anderson')}@emailit.io`;
  await openMailbox(handleFor('neo'));
  await openMailbox(handleFor('anderson'));

  // === 1. EVERY HANDLE, WHERE ITS PLAYER STANDS. ===
  const home = startingTown(owner.publicKeyHex);
  const before = await fetchAt('/players');
  const beforeTowns = townsOn(contentOf(before.body));
  check(
    'every handle a player opened is listed in the town their key starts them in',
    before.status === 200 && beforeTowns.get(neo) === home && beforeTowns.get(anderson) === home,
    `status ${before.status}; ${neo} in ${beforeTowns.get(neo)}, ${anderson} in ${beforeTowns.get(anderson)}, expected ${home}`,
  );
  check(
    'the page never prints the key behind a handle',
    !contentOf(before.body).includes(owner.publicKeyHex),
    `${contentOf(before.body).length} characters read`,
  );

  // === 2. A RIDE MOVES THEM. ===
  const rodeTo = TOWNS.find((town) => town.name !== home)?.name ?? '';
  const { error: rideError } = await sr
    .from('player_locations')
    .insert({ owner_key: owner.publicKeyHex, town: rodeTo, trips: 1 });
  if (rideError) throw new Error(`location insert failed: ${rideError.message}`);
  const after = await fetchAt('/players');
  const afterTowns = townsOn(contentOf(after.body));
  check(
    'once the player has ridden, every handle they opened is listed in the town they rode to',
    afterTowns.get(neo) === rodeTo && afterTowns.get(anderson) === rodeTo,
    `${neo} in ${afterTowns.get(neo)}, ${anderson} in ${afterTowns.get(anderson)}, expected ${rodeTo}`,
  );

  // === 3. FROM A FUNCTION. ===
  const { error: plantError } = await sr.from('patches').upsert(
    {
      machine_id: WHOISIT_MACHINE,
      path: PLANTED_PATH,
      content: '<h1>OWNED</h1>',
      owner: 'root',
      permissions: WEB_PAGE_FILE,
      node_type: 'file',
      writer_key: visitor.publicKeyHex,
      is_new: true,
    },
    { onConflict: 'machine_id,path,writer_key' },
  );
  if (plantError) throw new Error(`plant failed: ${plantError.message}`);
  const planted = await fetchAt('/players');
  check(
    "a root's file at /players is never served",
    planted.status === 200 &&
      !contentOf(planted.body).includes('OWNED') &&
      townsOn(contentOf(planted.body)).get(neo) === rodeTo,
    `status ${planted.status}`,
  );
  const posted = await fetchAt('/players', `handle=${handleFor('neo')}`);
  check('a form at /players is refused', posted.status === 405, `status ${posted.status}`);
  const front = await fetchAt('/');
  check(
    'the front page links to the roll',
    contentOf(front.body).includes('<a href="/players">Players</a>'),
    `status ${front.status}`,
  );

  // === 4. THE LOG. ===
  const log = (await whoisitLog()).slice(logBefore.length);
  check(
    "each fetch of the roll is a GET line in whoisit.io's access.log",
    (log.match(/"GET \/players HTTP\/1\.1" 200 /g) ?? []).length === 3 &&
      log.includes('"POST /players HTTP/1.1" 405 '),
    `${log.split('\n').filter((line) => line.includes('/players')).length} lines name the roll`,
  );

  await cleanup();
  const failed = results.filter((result) => !result.pass).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed === 0 ? 0 : 1);
};

main().catch(async (error: unknown) => {
  console.error(error);
  await cleanup();
  process.exit(1);
});
