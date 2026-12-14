// Wire-payload smoke for HIREME.IO'S ROLL OF CONTRACTORS, through the REAL /api/network
// endpoint against a running `vercel dev` + supabase.
//
// Net-new under test (the locally-untypechecked api/ runtime and the store function):
//   - THE ROLL IS RANKED. `hireme_contractors` lists handles by standing (completed less
//     dropped), then by jobs completed, then by handle, and `GET /contractors` shows each as
//     its position, mailbox, rank and jobs completed.
//   - ONLY STANDING COUNTS. A handle at standing 0 is not on the roll, however much it
//     completed.
//   - TWENTY AT MOST. With more than twenty handles at standing 1 or more, the roll shows 20.
//   - FROM A FUNCTION. A root's file planted at /contractors is never served, a form there is
//     405, and the front page links to the roll.
//   - THE LOG. Each fetch is a `GET /contractors` line in hireme's access.log.
//
// The roll is the whole world's, so other handles may already be on it. This check reads the
// top standing first and stages its own handles above it, so they lead the roll whatever was
// there before.
//
// Usage (with v2 supabase + vercel dev running on 3100):
//   npx dotenv -e .env.development.local -- npx tsx scripts/testContractorsRoll.ts
//
// Exits 0 when all checks pass, 1 on failure, 2 on missing env.

import { randomInt } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { signRequest } from '../src/core/signedRequest/sign.js';
import { generateIdentity } from '../src/core/identity/identity.js';
import { computeApGatewayId } from '../src/core/identity/router.js';
import { siteAddress } from '../src/core/generation/publisher.js';
import { HIREME_DOMAIN, HIREME_NETWORK } from '../src/core/generation/fixedSites.js';
import { WEB_PAGE_FILE } from '../src/core/generation/baseFs.js';
import { apGatewayLogWriterKey } from '../src/core/logging/apGatewayLogWriter.js';
import { ACCESS_LOG_PATH } from '../src/core/logging/accessLog.js';
import { md5 } from '../src/core/generation/md5.js';
import { rankOf } from '../src/core/hireme/standing.js';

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

const HIREME_IP = siteAddress(HIREME_DOMAIN) ?? '';
const HIREME_MACHINE = computeApGatewayId(HIREME_NETWORK);
const PLANTED_PATH = '/var/www/html/contractors';

/** A suffix no earlier run used, so every handle here is fresh. */
const RUN = Date.now().toString(36).slice(-6);
const handleFor = (name: string): string => `${name}${RUN}`;

/** The player every account here is signed up by, so they can all be removed afterwards. */
const owner = generateIdentity();
const visitor = generateIdentity();

const fetchAt = (path: string, form?: string) =>
  post(
    signRequest(visitor, 'resolveHttpFetch', {
      target: HIREME_IP,
      port: 80,
      path,
      ...(form === undefined ? {} : { body: form }),
    }),
  );

/** A handle with a mailbox and `completed` and `dropped` contracts long since closed. */
const contractor = async (handle: string, completed: number, dropped: number) => {
  const { error } = await sr.from('email_accounts').insert({
    handle,
    password_md5: md5('s3cret'),
    signed_up_by: owner.publicKeyHex,
  });
  if (error) throw new Error(`account insert failed: ${error.message}`);
  const closedAt = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
  const states = [
    ...Array<string>(completed).fill('completed'),
    ...Array<string>(dropped).fill('abandoned'),
  ];
  for (let placed = 0; placed < states.length; ) {
    const number = randomInt(256) * 65536 + randomInt(256) * 256 + randomInt(2, 255);
    const { error: rowError } = await sr.from('hireme_missions').insert({
      number,
      handle,
      state: states[placed],
      accepted_at: closedAt,
      closed_at: closedAt,
    });
    // A number somebody already holds is drawn again.
    if (rowError === null) placed += 1;
    else if (rowError.code !== '23505')
      throw new Error(`contract insert failed: ${rowError.message}`);
  }
};

/** The highest standing on the roll before this run staged anybody. */
const topStanding = async (): Promise<number> => {
  const { data, error } = await sr.rpc('hireme_contractors');
  if (error) throw new Error(`roll read failed: ${error.message}`);
  const roll = (data ?? []) as readonly { completed: number; dropped: number }[];
  return Math.max(0, ...roll.map(({ completed, dropped }) => completed - dropped));
};

/** The roll's lines: each is a paragraph opening with its own position. */
const linesOf = (content: string): readonly string[] =>
  [...content.matchAll(/<p>(\d+\. [^<]*)<\/p>/g)].map((match) => match[1]!);

const lineFor = (position: number, handle: string, completed: number, dropped: number) =>
  `${position}. ${handle}@emailit.io · ${rankOf({ completed, dropped }).name} · ${completed} ${completed === 1 ? 'contract' : 'contracts'} completed`;

const hiremeLog = async (): Promise<string> => {
  const { data, error } = await sr
    .from('patches')
    .select('content')
    .eq('machine_id', HIREME_MACHINE)
    .eq('path', ACCESS_LOG_PATH)
    .eq('writer_key', apGatewayLogWriterKey(HIREME_NETWORK))
    .maybeSingle();
  if (error) throw new Error(`log read failed: ${error.message}`);
  return (data as { content?: string | null } | null)?.content ?? '';
};

const cleanup = async () => {
  // Contracts go with their accounts.
  await sr.from('email_accounts').delete().eq('signed_up_by', owner.publicKeyHex);
  await sr.from('patches').delete().eq('machine_id', HIREME_MACHINE).eq('path', PLANTED_PATH);
};

const main = async () => {
  if (HIREME_IP === '') {
    console.error('the world does not hold what this check assumes');
    process.exit(2);
  }
  await cleanup();
  // The log holds earlier runs' lines too: only what this run adds is checked.
  const logBefore = await hiremeLog();

  // === 1. THE ROLL IS RANKED: standing, then jobs completed, then handle. ===
  const top = await topStanding();
  const leaders = [
    { handle: handleFor('ace'), completed: top + 3, dropped: 0 },
    // Level on standing with cole, ahead of it on jobs completed.
    { handle: handleFor('bolt'), completed: top + 4, dropped: 2 },
    { handle: handleFor('cole'), completed: top + 2, dropped: 0 },
    // Level with echo on both, ahead of it by name.
    { handle: handleFor('dart'), completed: top + 1, dropped: 0 },
    { handle: handleFor('echo'), completed: top + 1, dropped: 0 },
  ] as const;
  // Staged out of order, so an order the store did not make cannot pass.
  for (const { handle, completed, dropped } of [...leaders].reverse()) {
    await contractor(handle, completed, dropped);
  }
  const zero = handleFor('zero');
  await contractor(zero, top + 6, top + 6);
  // Enough at standing 1 that the roll has more than twenty to choose from, whatever else
  // the world holds.
  for (let index = 0; index < 16; index += 1) {
    await contractor(handleFor(`fill${String(index).padStart(2, '0')}`), 1, 0);
  }

  const rolled = await fetchAt('/contractors');
  const lines = linesOf(contentOf(rolled.body));
  const expected = leaders.map(({ handle, completed, dropped }, index) =>
    lineFor(index + 1, handle, completed, dropped),
  );
  check(
    'the roll leads with the staged handles, by standing, then jobs completed, then handle',
    rolled.status === 200 && JSON.stringify(lines.slice(0, 5)) === JSON.stringify(expected),
    `status ${rolled.status}; ${JSON.stringify(lines.slice(0, 5))}`,
  );

  // === 2. ONLY STANDING COUNTS. ===
  check(
    'a handle at standing 0 is not on the roll, however much it completed',
    !contentOf(rolled.body).includes(zero),
    `${zero} completed ${top + 6} and dropped ${top + 6}`,
  );

  // === 3. TWENTY AT MOST. ===
  check(
    'with more than twenty to choose from, the roll shows 20',
    lines.length === 20,
    `${lines.length} lines`,
  );

  // === 4. FROM A FUNCTION. ===
  const { error: plantError } = await sr.from('patches').upsert(
    {
      machine_id: HIREME_MACHINE,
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
  const planted = await fetchAt('/contractors');
  check(
    "a root's file at /contractors is never served",
    planted.status === 200 &&
      !contentOf(planted.body).includes('OWNED') &&
      contentOf(planted.body).includes(expected[0]!),
    `status ${planted.status}`,
  );
  const posted = await fetchAt('/contractors', `handle=${zero}`);
  check('a form at /contractors is refused', posted.status === 405, `status ${posted.status}`);
  const front = await fetchAt('/');
  check(
    'the front page links to the roll',
    contentOf(front.body).includes('<a href="/contractors">Our top contractors</a>'),
    `status ${front.status}`,
  );

  // === 5. THE LOG. ===
  const log = (await hiremeLog()).slice(logBefore.length);
  check(
    "each fetch of the roll is a GET line in hireme.io's access.log",
    (log.match(/"GET \/contractors HTTP\/1\.1" 200 /g) ?? []).length === 2 &&
      log.includes('"POST /contractors HTTP/1.1" 405 '),
    `${log.split('\n').filter((line) => line.includes('/contractors')).length} lines name the roll`,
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
