/**
 * The budgets a growing generated world must stay inside, checked after every build.
 *
 * Every generated machine gets believable content, drawn from large pools. Three costs grow
 * with that content and none shows up as a failing test:
 * - **bytes shipped** — the pools live in the client bundle, so the gzipped main chunk may
 *   grow by at most 150 KB over its size before world content began;
 * - **time to build a box** — base trees are rebuilt on every lookup, client and server,
 *   with no cache, so each box must stay cheap to regenerate. Ridgemont's boxes, each town's
 *   and the corporations' are timed as sets of their own: a town whose boxes grew dear
 *   would hide inside an average taken over the whole world;
 * - **time to build findit's generated web** — a server's first search builds every
 *   publisher's homepage from generation before it can answer, and keeps it for every
 *   later search. That first search grows with every site the world declares.
 *
 * A breach fails the build with the number that broke. The remedy for a slow box is a
 * cache introduced for that measured reason; the remedy for a heavy bundle is trimming
 * pools. See `docs/conventions-and-gotchas.md` §2.
 *
 * The timing budgets are calibrated on a developer machine. Vercel's build machine runs the same
 * code several times slower (3.1 ms per box against 0.85 ms locally), so a Vercel build checks
 * only the bundle, which weighs the same everywhere, and the timings stay a local gate.
 *
 * This is a script and not a vitest test because mutation testing runs the whole suite
 * under instrumentation, several times slower, and aborts its dry run on any failure: a
 * wall-clock assertion there would break mutation runs for reasons unrelated to the code
 * being mutated.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { gzipSync } from 'node:zlib';
import { buildGeneratedWeb } from '../src/core/findit/webIndex.js';
import { DECLARED_NETWORKS, isLandmark } from '../src/core/generation/world.js';
import { generateHomeLan } from '../src/core/generation/generateHomeLan.js';
import { generateDeepLayer } from '../src/core/generation/generateDeepLayer.js';
import { chainLinks, lanHostOctet, machineIdForLanHost } from '../src/core/generation/lanTopology.js';
import { hostMachineId } from '../src/core/generation/remoteHostId.js';
import {
  baseFsForLanHost,
  generatedBaseFsForMachineId,
} from '../src/core/generation/lanHostIdentity.js';

/** 145,175 bytes gzipped before any world content, plus the 152 KB the content may add.
 *  The code part was 134,975 until talkit.io's forum added 1,011 B of code (pages, the
 *  post form, lynx's box several lines tall, the login a post carries), rounded up to
 *  2,000 so the forum costs the content none of its room; then the `passwd` command added
 *  947 B (the command, its server seam and the client adapter), rounded up to 1,000; then
 *  zod 4.4.3 → 4.6.7 added 7,128 B, rounded up to 7,200 — its classic API hangs every
 *  method on every schema, so none of its growth tree-shakes away. The
 *  content's part was 150 KB until every town beyond Ridgemont wrote landmarks of its own:
 *  their 43 rows add 1,205 B, rounded up to 2,000; then the missions slice (the 195 block
 *  and its address codec, the mission branch in `generateHomeLan`, the key-box FS builder,
 *  and the whois 195 record) added 510 B, rounded up to 1,000; then the database route (its
 *  shape and the database a key box generates) added 269 B, rounded up to 300; then the
 *  coin sign (one formatter every printed amount goes through) added 23 B, rounded up to
 *  100; then the decoys on a contract's network (their draw and the agent config a key box
 *  generates for one) added 268 B, rounded up to 300; then a contract's front box (the
 *  template draw, the second box the shape and the LAN carry, and its builder) added 332 B,
 *  rounded up to 400; then a two-hop key box's own decoys (their draw and the report's tags)
 *  added 115 B, rounded up to 200; then the tamper kind (its draw, and a records box's names,
 *  subjects and grades) added 58 B, rounded up to 100; then the sabotage kind (its third of
 *  the draw, and the role that names a target's hostname, with its noun and pitches) added
 *  214 B, rounded up to 300; then the seven machines a client can want down (each one's noun,
 *  suffix and reasons, and the draw between them) added 679 B, rounded up to 700; then mail
 *  that carries a file (`-A` on send and reply, `mail save`, their refusals and the manual's
 *  words for them) added 691 B, rounded up to 700; then the backdoor kind (its fifth of the
 *  draw, the port pool, and the seven machines' reasons for a way in, which ride in the bundle
 *  with the hostnames they share) added 674 B, rounded up to 700; then lynx keeping the
 *  selected link in sight (each selectable scrolling itself into view) added 47 B, rounded up
 *  to 100; then the portforward kind (its seventh of the draw, the four machines with their
 *  ports and reasons, which ride in the bundle with the hostnames they name) added 1,058 B,
 *  rounded up to 1,100; then the msfconsole router route (its vendor draw, and the firmware
 *  hole reader the shape now asks for its release) added 419 B, rounded up to 500; then the
 *  credential kind (its eighth of the draw, the password line the client reads, and the seven
 *  machines' reasons for wanting a root login) added 619 B, rounded up to 700; then the wipe
 *  kind (its tenth of the draw, and the emptied-table reading the client does) added 54 B,
 *  rounded up to 100; then the chain kind (its eleventh of the draw, its machine and port, and
 *  the front box it always stands behind) added 119 B, rounded up to 200; then `cp` and `mv`
 *  (the two commands, their manuals and the operand reader they share) added 1,968 B,
 *  rounded up to 2,000; then a shell opened on the player's own box from that box surviving
 *  its next line (the chain check reading which legs have no row) added 36 B, rounded up to
 *  100; then the HUD under every theme (each plain palette's two frame colours, and the
 *  effects listing naming which effects need a neon one) added 170 B, rounded up to 200; then
 *  a downed box on a deep layer or a fellow player's going quiet to ping, nmap and ssh (each
 *  asking the server before it answers) added 93 B, rounded up to 100; then hackademy.io's
 *  chapter on getting paid and hireme.io saying how it pays (the prose rides in the bundle
 *  with the sites' generated trees) added 972 B, rounded up to 1,000; then cleanup jobs (the
 *  new kind's shape, terms and replies, and the white-hat password hashes) added 1,493 B,
 *  rounded up to 1,500; then close-the-door jobs (the thirteenth kind's shape, its machines'
 *  white-hat reasons, and the router read the client does) added 587 B, rounded up to 600; then
 *  lock-them-out jobs (the fourteenth kind's shape and cuts, its machines' white-hat reasons,
 *  the intruder's names, and the accounts read the client does) added 914 B, rounded up to
 *  1,000; then patch-it jobs (the fifteenth kind's shape and cuts, its machines' white-hat
 *  reasons, and the manifest read the client does) added 932 B, 833 B past the old ceiling,
 *  which rose 900; then restore-the-record jobs (the sixteenth kind's shape and cuts, its
 *  settings' white-hat reasons, the backup it lays, and the table read the client does) went
 *  124 B past the ceiling, which rose 200; then forensics jobs (the seventeenth kind's shape and
 *  cuts, its machines' white-hat reasons, the handles and calling cards, and the trail's log
 *  lines) went 749 B past the ceiling, which rose 800; then the intro saying some people pay
 *  for jobs, where it had said there were no missions, went 2 B past the ceiling, which rose
 *  100; then incident-response jobs (the eighteenth kind's shape and cuts, and its edge machine's
 *  holes and white-hat reasons) went 99 B past the ceiling, which rose 200; then `COUNT(*)` at
 *  the mysql prompt and the reworded restore and forensics pitches went 208 B past the ceiling,
 *  which rose 400; then bare numbers, double quotes and comparisons at the mysql prompt went
 *  62 B past the ceiling, which rose 200; then mail's range deletes, local dates, fitted
 *  sender column and save report went 591 B past the ceiling, which rose 800; then the shell's
 *  wording tidy (ftp's banner asking the box's vsftpd version, a PATH search for bare names and
 *  their Exec format error, dig's gateway refusal, sorted nmap ports, msfconsole's --local
 *  asks, the snmp and chmod lines) added 419 B, 404 B past the ceiling, which rose 419; then
 *  lynx following a typed link number and help's cut synopses went 213 B past the ceiling,
 *  which rose 250; then a copy keeping its source's mode, ftp greeting before it asks and
 *  dig's clock in the player's own zone went 144 B past it, which rose 180; then ssh keys
 *  (ssh-keygen, the key pair's framing and fingerprint, ssh and scp offering a key before a
 *  password, and -i) went 2,155 B past it, which rose 2,400; then ssh-copy-id went 796 B
 *  past it, which rose 1,000; then the terminal's markup contract for jshack-mcp (the state,
 *  the screen count and the markers it reads) went 94 B past it, which rose 150; then the
 *  editor and the browser marking a wait on the server, and the editor's question as the
 *  prompt, went 31 B past it, which rose 100; then msfconsole reading exploit modules in the
 *  shell's home (a module's file shape, the walk to it, and the CVEs it names for a --local
 *  fire at home) went 168 B past it, which rose 250; then buyit.io's place in the world and
 *  its front page, the one file of the shop a client generates, went 446 B past it, which
 *  rose 500; then whoisit.io's place in the world, its pages and the job titles they give
 *  the valley's people went 1,014 B past it, which rose 1,100; then the shell and a script
 *  asking whether a program can start before reading its flags went 58 B past it, which rose
 *  100; then nmap naming a plain scan's ports from a table of what usually runs on each went
 *  307 B past it, which rose 400. */
const BUNDLE_CEILING_BYTES = 321_624;

/** About a tenth of that before world content, so a loaded machine's noise cannot fail
 *  the check while a content change that makes boxes ten times dearer still does. */
const BUILD_CEILING_MS_PER_BOX = 2;

/** How many times each set's boxes are timed, the quickest pass counting. */
const TIMED_PASSES = 3;

/** About twice what the world's 393 publishers take to build on an idle developer machine
 *  (best of three passes: 692–1,073 ms over eight runs, 713–793 on `main`), so that spread
 *  cannot fail the check while a world whose first search doubled does. It was 1,000 ms when
 *  283 publishers took 424 ms; at 393 that ceiling failed about one idle run in eight. A
 *  Vercel instance pays several times this on its first search, about 2 s. */
const GENERATED_WEB_CEILING_MS = 1_500;

const DIST_DIR = join(import.meta.dirname, '..', 'dist');

type Verdict = { readonly passed: boolean; readonly line: string };

/** The entry chunk `index.html` loads — the one every player downloads before play. */
const mainChunkPath = (): string => {
  const html = readFileSync(join(DIST_DIR, 'index.html'), 'utf8');
  const entry = /<script[^>]*type="module"[^>]*src="\/?([^"]+\.js)"/.exec(html)?.[1];
  if (entry === undefined) {
    throw new Error('checkBudgets: no module entry script in dist/index.html');
  }
  return join(DIST_DIR, entry);
};

const checkBundle = (): Verdict => {
  const gzippedBytes = gzipSync(readFileSync(mainChunkPath())).length;
  return {
    passed: gzippedBytes <= BUNDLE_CEILING_BYTES,
    line: `bundle: main chunk ${gzippedBytes.toLocaleString('en')} B gzipped (ceiling ${BUNDLE_CEILING_BYTES.toLocaleString('en')} B)`,
  };
};

/** One way to build one generated box's base tree, the same way the game resolves it. */
type BoxBuild = () => unknown;

/** Every box a network generates. The AP gateway at `.1` is built directly because
 *  it belongs to the access point and so is deliberately absent from the machine-id
 *  lookup; every other box — LAN hosts, chain gateways, deep NPCs — goes through that
 *  lookup, which is the path a session pays on every read. */
const boxBuildsOf = (essid: string): readonly BoxBuild[] => {
  const lanHosts = generateHomeLan(essid).hosts;
  const apGateway = lanHosts.filter((host) => lanHostOctet(host) === 1);
  const lanMachineIds = lanHosts
    .filter((host) => lanHostOctet(host) !== 1)
    .map((host) => machineIdForLanHost(host, essid));
  const links = chainLinks(essid);
  const deepGatewayIds = links
    .filter((link) => link.parentMachineId !== null)
    .map((link) => link.machineId);
  const deepNpcIds = links.map((link) =>
    hostMachineId(
      generateDeepLayer(essid, { machineId: link.machineId, kind: link.host.kind }).host,
      essid,
    ),
  );
  const lookup = (machineId: string): BoxBuild => () => {
    // A lookup that found nothing would be timed as a very fast box; refuse to measure it.
    const tree = generatedBaseFsForMachineId(essid, machineId);
    if (tree === null) {
      throw new Error(`checkBudgets: ${essid} does not generate ${machineId}`);
    }
    return tree;
  };
  return [
    ...apGateway.map((host) => () => baseFsForLanHost(host, essid)),
    ...[...lanMachineIds, ...deepGatewayIds, ...deepNpcIds].map(lookup),
  ];
};

/** The networks whose boxes are timed together: every town's landmarks, then every town the
 *  world draws, Ridgemont's drawn networks among them, then the corporations, which stand in
 *  none. */
const timedSets = (): readonly { readonly name: string; readonly keys: readonly string[] }[] => {
  const drawn = DECLARED_NETWORKS.filter((network) => !isLandmark(network.key));
  const towns = [...new Set(drawn.flatMap((network) => network.town ?? []))];
  return [
    {
      name: 'the landmarks',
      keys: DECLARED_NETWORKS.filter((network) => isLandmark(network.key)).map(
        (network) => network.key,
      ),
    },
    ...towns.map((town) => ({
      name: town,
      keys: drawn.filter((network) => network.town === town).map((network) => network.key),
    })),
    {
      name: 'the corporations',
      keys: drawn.filter((network) => network.town === undefined).map((network) => network.key),
    },
  ];
};

const checkBuildTime = (name: string, keys: readonly string[]): Verdict => {
  const boxBuilds = keys.flatMap(boxBuildsOf);
  // The first pass pays for JIT compilation, which no player's session pays per box.
  boxBuilds.forEach((build) => build());
  // The best of the timed passes: a loaded machine only ever adds time, so the quickest is
  // the closest to what the boxes cost, and a small set no longer fails on one slow pass.
  const passMs = Array.from({ length: TIMED_PASSES }, () => {
    const startedAt = performance.now();
    boxBuilds.forEach((build) => build());
    return performance.now() - startedAt;
  });
  const msPerBox = Math.min(...passMs) / boxBuilds.length;
  return {
    passed: msPerBox <= BUILD_CEILING_MS_PER_BOX,
    line: `build time, ${name}: ${msPerBox.toFixed(3)} ms per box over ${boxBuilds.length} boxes on ${keys.length} networks (ceiling ${BUILD_CEILING_MS_PER_BOX} ms)`,
  };
};

const checkGeneratedWeb = (): Verdict => {
  // The first pass pays for JIT compilation and the world's own memos, as the box sets'
  // does; every pass after it builds every listed site from nothing.
  const sites = buildGeneratedWeb().size;
  const passMs = Array.from({ length: TIMED_PASSES }, () => {
    const startedAt = performance.now();
    buildGeneratedWeb();
    return performance.now() - startedAt;
  });
  const builtMs = Math.min(...passMs);
  return {
    passed: builtMs <= GENERATED_WEB_CEILING_MS,
    line: `findit's generated web: ${builtMs.toFixed(0)} ms to build from nothing over ${sites} sites (ceiling ${GENERATED_WEB_CEILING_MS} ms)`,
  };
};

// Vercel sets VERCEL=1 during its builds.
const onVercel = process.env.VERCEL === '1';
if (onVercel) {
  console.log('skip build times: timed on developer machines, not on the Vercel build machine');
}
const verdicts = onVercel
  ? [checkBundle()]
  : [
      checkBundle(),
      ...timedSets().map(({ name, keys }) => checkBuildTime(name, keys)),
      checkGeneratedWeb(),
    ];
verdicts.forEach((verdict) => {
  console.log(`${verdict.passed ? 'ok  ' : 'FAIL'} ${verdict.line}`);
});
if (verdicts.some((verdict) => !verdict.passed)) {
  console.error('checkBudgets: a world budget is exceeded — see docs/conventions-and-gotchas.md §2');
  process.exit(1);
}
