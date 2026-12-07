/**
 * The operator's orders at `scripts/hireme.ts`, and the report `show` prints.
 *
 * The script stages contracts for testing — `accept` a job for a handle, `drop` the one it
 * holds, `post` a board fresh offers past the day's turnover, `show` what a number drew. It
 * never completes a job: a payout only ever goes through the real mail door. The order
 * parser refuses anything that is not exactly one of the four, so a near miss is never
 * taken for another.
 *
 * `show` is the one place a derived key is ever printed: it reads the deployment secret from
 * the environment, so only an operator can run it. The report sets the key beside the
 * address, essid, route and forward a contractor would work out for themselves from the
 * public shape, and the client, target and pay the briefing names — everything an operator
 * needs to drive a test of the network and its mail door by hand.
 */

import {
  chainFinal,
  incidentFinal,
  incidentHoles,
  keyBoxKind,
  missionDeadlineHours,
  missionKind,
  missionShape,
  missionStealth,
  patchHole,
  type MissionBox,
  type MissionBoxRef,
  type MissionKind,
  type MissionService,
} from './missionShape.js';
import { FRONT_BOX_SUFFIX, GATEWAY_SUFFIX } from './pools.js';
import {
  backdoorJob,
  chainJob,
  cleanupJob,
  credentialRole,
  forensicsJob,
  keyBoxSuffix,
  lockoutJob,
  patchJob,
  sabotageRole,
} from './targetRoles.js';
import { parseDpkgVersions, readDpkgStatus } from '../packages/dpkgStatus.js';
import { portforwardJob } from './portforwardJob.js';
import { closeDoorJob } from './closeDoorJob.js';
import { firmwarePackageOf } from '../packages/packageVersions.js';
import { EMAILIT_DOMAIN } from '../generation/fixedSites.js';
import { missionKeyFilePath, missionLeakPath, missionLeakWord } from './missionLeak.js';
import { buildMissionFrontBoxFs, buildMissionKeyBoxFs } from '../generation/missionKeyBoxFs.js';
import type { Directory } from '../filesystem/types.js';
import { accountsIn } from '../sessions/passwdAccount.js';
import { cleanupPlant } from './cleanupPlant.js';
import { forensicsBreakIn, forensicsIntruder } from './forensicsTrail.js';
import { incidentBreakIn, incidentWayIn } from './incidentTrail.js';
import { whiteHatWord } from './whiteHatLogin.js';
import { missionKey, missionPassphrase } from './missionSecret.js';
import { missionAddressForNumber, missionEssid } from './missionNetwork.js';
import { missionTerms } from './missionTerms.js';
import {
  missionFileContent,
  missionFileItem,
  missionFilePath,
  missionPlantContent,
} from './missionFileItem.js';
import {
  missionAction,
  missionRecords,
  missionSetting,
  recordsBackupFiles,
  recordsFilePath,
  rowsAddedSince,
} from './missionRecords.js';
import { databaseIn } from '../mysql/datadir.js';
import { DATADIR_PATH } from '../mysql/datadir.js';
import { writeAmount } from '../wallet/amount.js';

export type MissionOrder =
  | { readonly verb: 'accept'; readonly handle: string; readonly number: number | null }
  | { readonly verb: 'show'; readonly address: string }
  | { readonly verb: 'drop'; readonly handle: string }
  | { readonly verb: 'post'; readonly handle: string };

/** A chosen contract number, as `--number` spells it: a non-negative integer with no sign,
 *  no leading zero beyond zero itself, and no decimal point. Whether it names a contract is
 *  the caller's to check against `isMissionNumber`; this only rejects what is not a number. */
const NUMBER_ARG = /^(0|[1-9][0-9]*)$/;

/** What the operator typed after the script's name, or `null` when it is not exactly
 *  `accept <handle> [--number <n>]`, `show <address>`, `drop <handle>` or `post <handle>`.
 *  A handle or an
 *  address is any non-empty word that is not a flag. */
export const readMissionOrder = (words: readonly string[]): MissionOrder | null => {
  const [verb, first = '', ...rest] = words;
  const isValue = (word: string): boolean => word !== '' && !word.startsWith('--');

  if (verb === 'accept' && isValue(first)) {
    if (rest.length === 0) return { verb, handle: first, number: null };
    if (rest.length === 2 && rest[0] === '--number' && NUMBER_ARG.test(rest[1]!)) {
      return { verb, handle: first, number: Number(rest[1]) };
    }
    return null;
  }
  if (verb === 'show' && words.length === 2 && isValue(first)) {
    return { verb, address: first };
  }
  if ((verb === 'drop' || verb === 'post') && words.length === 2 && isValue(first)) {
    return { verb, handle: first };
  }
  return null;
};

const decoyTag = (isDecoy: boolean): string => (isDecoy ? ' (decoy)' : '');

/** How a close-the-door job's report marks a forward: the one someone laid, or one the customer
 *  wants kept. */
const doorTag = (isRogue: boolean): string => (isRogue ? ' (rogue)' : ' (keep)');

/** The lines `show` adds on a route that leaks a word, at `indent`. Reading the word needs the
 *  pools, so the report says when they are missing rather than failing the whole of `show`. */
const leakLines = (
  ref: MissionBoxRef,
  rawSecrets: string | undefined,
  indent: string,
): readonly string[] => {
  const path = missionLeakPath(ref);
  if (path === null) return [];
  const word = rawSecrets === undefined ? undefined : missionLeakWord(ref, rawSecrets);
  return [
    `${indent}Leak:     ${path}`,
    `${indent}Word:     ${word ?? '(JSHACK_SECRETS is not set)'}`,
  ];
};

/** The login line for a word a white-hat client hands over, at `indent`, read from the
 *  deployment's pools. */
const handedOverLine = (hash: string, rawSecrets: string | undefined, indent: string): string =>
  `${indent}Login:    root / ${whiteHatWord(hash, rawSecrets) ?? '(JSHACK_SECRETS is not set)'}`;

/** Whether a contract's client hands over root on every box it covers: a cleanup, lock-them-out,
 *  patch-it, restore-the-record, forensics or incident-response job's. */
const handsOverRoot = (missionNumber: number): boolean => {
  const kind = missionKind(missionNumber);
  return (
    kind === 'cleanup' ||
    kind === 'lockout' ||
    kind === 'patch' ||
    kind === 'restore' ||
    kind === 'forensics' ||
    kind === 'incident'
  );
};

/** The database login a restore job's client hands over beside root's on the target, at
 *  `indent`, where the records are kept in a database. A database decoy keeps nothing of
 *  theirs, so none is handed over for one. */
const databaseLoginLines = (
  missionNumber: number,
  rawSecrets: string | undefined,
  indent: string,
): readonly string[] => {
  const { storage, keyBox } = missionShape(missionNumber);
  if (keyBoxKind(missionNumber) !== 'restore') return [];
  if (storage !== 'database' || keyBox.database === null) return [];
  const account = databaseIn(buildMissionKeyBoxFs(missionNumber))?.credentials.find(
    ({ userType }) => userType === 'user',
  );
  const word =
    whiteHatWord(keyBox.database.accountHash, rawSecrets) ?? '(JSHACK_SECRETS is not set)';
  return [`${indent}Database: ${account?.username ?? '(none)'} / ${word}`];
};

/** The root login a cleanup or lock-them-out job's client hands over for a box, at `indent`: the
 *  word the briefing carries, read from the deployment's pools. */
const loginLines = (
  missionNumber: number,
  box: MissionBox,
  rawSecrets: string | undefined,
  indent: string,
): readonly string[] =>
  handsOverRoot(missionNumber) ? [handedOverLine(box.rootHash, rawSecrets, indent)] : [];

/** How a box is got into: its route, a box whose login is handed over, or no way at all. */
const routeOf = (missionNumber: number, box: MissionBox): string =>
  box.route ?? (handsOverRoot(missionNumber) ? 'none (handed over)' : 'none (sealed)');

/** A box's services as the report lists them, at `indent`: each with its release and port,
 *  a decoy's tagged. */
const serviceLines = (box: MissionBox, decoyPorts: readonly number[], indent: string) => [
  `${indent}Services:`,
  ...box.services.map(
    (service) =>
      `${indent}  ${service.service} (${service.package} ${service.version}) :${service.port}` +
      decoyTag(decoyPorts.includes(service.port)),
  ),
];

/** How the key is stored, with what the operator needs to reach it: the passphrase that opens
 *  a sealed key, the table a database keeps it in. */
const storageDetail = (missionNumber: number, secret: string): string => {
  const { storage } = missionShape(missionNumber);
  if (storage === 'gpg') return `gpg, passphrase ${missionPassphrase(missionNumber, secret)}`;
  return storage === 'database' ? 'database, table api_keys' : 'file';
};

/** How a portforward job's router falls: `hydra`, or `msfconsole` with the vendor and the
 *  firmware release whose hole it falls through. */
const routerLine = (missionNumber: number): string => {
  const { routerVendor, gatewayVersions } = missionShape(missionNumber);
  if (routerVendor === null) return 'hydra';
  return `msfconsole, ${routerVendor} ${gatewayVersions[firmwarePackageOf(routerVendor)]}`;
};

/** What a tamper, wipe, sabotage, file, backdoor, infiltrate, credential, destroy, portforward or
 *  chain job is, as the report names it: its kind, then a tamper job's setting and action, a wipe
 *  job's setting, a chain job's last step with the machine it takes down, the item it destroys or
 *  the setting it wipes, and the port its listener holds on the front box, the machine a sabotage
 *  job asks taken down, the item a file job asks brought back, the machine a backdoor job wants a
 *  way into, the item an infiltrate job slips in, the machine a credential job wants the root login
 *  of, the item a destroy job wants gone, the machine a portforward job wants reached and the
 *  forward that reaches it, or the machine a close-the-door job wants shut off and the forward
 *  someone laid to it, with the router it hands over. A key job has no line. */
const kindLine = (missionNumber: number, kind: MissionKind): readonly string[] => {
  if (kind === 'tamper') {
    return [
      `  Kind:     tamper, ${missionSetting(missionNumber)}, ${missionAction(missionNumber)}`,
    ];
  }
  if (kind === 'wipe') return [`  Kind:     wipe, ${missionSetting(missionNumber)}`];
  if (kind === 'restore') return [`  Kind:     restore, ${missionSetting(missionNumber)}`];
  if (kind === 'forensics') {
    return [`  Kind:     forensics, ${forensicsJob(missionNumber).role.noun}`];
  }
  if (kind === 'sabotage') return [`  Kind:     sabotage, ${sabotageRole(missionNumber).noun}`];
  if (kind === 'file') return [`  Kind:     file, ${missionFileItem(missionNumber).noun}`];
  if (kind === 'destroy') return [`  Kind:     destroy, ${missionFileItem(missionNumber).noun}`];
  if (kind === 'infiltrate') {
    return [`  Kind:     infiltrate, ${missionFileItem(missionNumber).noun}`];
  }
  if (kind === 'backdoor') {
    return [`  Kind:     backdoor, ${backdoorJob(missionNumber).role.noun}`];
  }
  if (kind === 'credential') {
    return [`  Kind:     credential, ${credentialRole(missionNumber).noun}`];
  }
  if (kind === 'chain') {
    const { role, port } = chainJob(missionNumber);
    const final = chainFinal(missionNumber);
    const asked = {
      sabotage: role.noun,
      destroy: missionFileItem(missionNumber).noun,
      wipe: missionSetting(missionNumber),
    }[final];
    return [`  Kind:     chain, ${final}, ${asked}`, `  Listener: :${port} on the front box`];
  }
  if (kind === 'cleanup') return [`  Kind:     cleanup, ${cleanupJob(missionNumber).role.noun}`];
  if (kind === 'incident') {
    const final = incidentFinal(missionNumber);
    const damaged = {
      cleanup: cleanupJob(missionNumber).role.noun,
      lockout: lockoutJob(missionNumber).role.noun,
      restore: missionSetting(missionNumber),
    }[final];
    return [`  Kind:     incident, ${final}, ${damaged}`];
  }
  if (kind === 'lockout') return [`  Kind:     lockout, ${lockoutJob(missionNumber).role.noun}`];
  if (kind === 'patch') {
    const hole = patchHole(missionNumber);
    return [`  Kind:     patch, ${patchJob(missionNumber).role.noun}, ${hole.package} ${hole.version}`];
  }
  if (kind === 'portforward') {
    const { machine, publicPort } = portforwardJob(missionNumber);
    return [
      `  Kind:     portforward, ${machine.noun}, :${publicPort} -> :${machine.insidePort}`,
      `  Router:   ${routerLine(missionNumber)}`,
    ];
  }
  if (kind === 'closedoor') {
    const { machine, publicPort } = closeDoorJob(missionNumber);
    return [
      `  Kind:     closedoor, ${machine.noun}, :${publicPort} -> :${machine.insidePort}`,
      '  Router:   none (handed over)',
    ];
  }
  return [];
};

/** Where a tamper or wipe job keeps the table it is about: the file, or the table in the
 *  datadir. */
const recordsStorageLines = (missionNumber: number): readonly string[] =>
  missionShape(missionNumber).storage === 'file'
    ? [`  Storage:  file, ${recordsFilePath(missionNumber)}`]
    : [
        `  Storage:  database, table ${missionRecords(missionNumber).target.table}`,
        `  Records:  ${DATADIR_PATH}`,
      ];

/** Where a tamper job's records are kept and the one change or erase it asks, where a key job's
 *  storage, key path and key go. */
const recordLines = (missionNumber: number): readonly string[] => {
  const { target } = missionRecords(missionNumber);
  const names = Object.values(target.namedBy).join(', ');
  return [
    ...recordsStorageLines(missionNumber),
    target.action === 'erase'
      ? `  Erase:    ${names}`
      : `  Change:   ${names}: ${target.column} ${target.from} -> ${target.to}`,
  ];
};

/** Where a restore job's records are kept, the one change it asks undone, the backup of the
 *  table it is about, and how many rows the customer has added since that backup. */
const restoreLines = (missionNumber: number): readonly string[] => {
  const { target } = missionRecords(missionNumber);
  const names = Object.values(target.namedBy).join(', ');
  const undone =
    target.action === 'change' ? `${target.column} ${target.to} -> ${target.from}` : '';
  // The target table is the first backed up, as it is the first of the records.
  const [backup] = recordsBackupFiles(missionNumber);
  const added = rowsAddedSince(missionNumber);
  return [
    ...recordsStorageLines(missionNumber),
    `  Restore:  ${names}: ${undone}`,
    `  Backup:   ${backup?.path ?? '(none)'}`,
    `  Added since: ${added} ${added === 1 ? 'row' : 'rows'}`,
  ];
};

/** A box's packages as its manifest lists them, at `indent`, the holed ones tagged. */
const packageLines = (
  fs: Directory,
  holes: readonly MissionService[],
  indent: string,
): readonly string[] => [
  `${indent}Packages:`,
  ...[...parseDpkgVersions(readDpkgStatus(fs))].map(
    ([pkg, version]) =>
      `${indent}  ${pkg} ${version}${holes.some((hole) => hole.package === pkg) ? ' (hole)' : ''}`,
  ),
];

/** What an incident-response job's edge machine adds to the report: how the intruder came in and
 *  when, and the accounts and packages a contractor must leave as they are but for the one. */
const incidentEdgeLines = (
  missionNumber: number,
  secret: string,
  postedAt: number | null,
): readonly string[] => {
  if (missionKind(missionNumber) !== 'incident') return [];
  const fs = buildMissionFrontBoxFs(missionNumber);
  const names = accountsIn(fs).map(({ username }) => username);
  return [
    `    Way in:   ${incidentWayIn(missionNumber, secret)}`,
    // The logs are dated from when the offer was posted, so a number no board holds has none.
    `    Break-in: ${postedAt === null ? '(not posted)' : incidentBreakIn(missionNumber, secret, postedAt)}`,
    `    Accounts: ${names.join(', ')}`,
    ...packageLines(fs, incidentHoles(), '    '),
  ];
};

/** What the report says of the job in the key-box slot: a key job's storage, key path and key,
 *  a tamper job's records and the one change it asks, where a wipe job keeps the table it asks
 *  emptied, a file or destroy job's file and its size
 *  under the secret, the port a backdoor job's listener must hold, the path an infiltrate job's file goes
 *  to with the sizes of the company's file and the client's, a lock-them-out target's accounts
 *  with the intruder's tagged, and nothing for a sabotage, credential or portforward job, whose
 *  box is the job and keeps nothing. A chain job's target
 *  is reported as its last step's kind. */
const jobLines = (
  missionNumber: number,
  kind: ReturnType<typeof keyBoxKind>,
  secret: string,
  postedAt: number | null,
): readonly string[] => {
  if (kind === 'tamper') return recordLines(missionNumber);
  if (kind === 'forensics') {
    const { handle, origin, card } = forensicsIntruder(missionNumber, secret);
    return [
      `  Intruder: ${handle} from ${origin}`,
      `  Card:     ${card.path}${card.dropHost === null ? '' : `, drop ${card.dropHost}`}`,
      // The trail is dated from when the offer was posted, so a number no board holds has none.
      `  Break-in: ${postedAt === null ? '(not posted)' : forensicsBreakIn(missionNumber, secret, postedAt)}`,
    ];
  }
  if (kind === 'wipe') return recordsStorageLines(missionNumber);
  if (kind === 'restore') return restoreLines(missionNumber);
  if (
    kind === 'sabotage' ||
    kind === 'credential' ||
    kind === 'portforward' ||
    kind === 'closedoor'
  ) {
    return [];
  }
  if (kind === 'backdoor') return [`  Port:     ${backdoorJob(missionNumber).port}`];
  if (kind === 'lockout') {
    // The target's accounts as its `/etc/passwd` lists them, so the report shows where the
    // intruder's row stands among the customer's.
    const { account } = lockoutJob(missionNumber);
    const tagged = accountsIn(buildMissionKeyBoxFs(missionNumber)).map(({ username }) =>
      username === account ? `${username} (intruder)` : username,
    );
    return [`  Accounts: ${tagged.join(', ')}`];
  }
  if (kind === 'patch') {
    // The target's packages as its manifest lists them, so the report shows the release a
    // contractor must move beside the ones they must leave.
    return packageLines(buildMissionKeyBoxFs(missionNumber), [patchHole(missionNumber)], '  ');
  }
  if (kind === 'cleanup') {
    const { implant, decoys } = cleanupPlant(missionNumber, secret);
    return [
      `  Port:     ${cleanupJob(missionNumber).port}`,
      `  Implant:  ${implant.path}, ${implant.family}${implant.binary ? ', binary' : ''}`,
      `  Decoys:   ${decoys.map(({ path }) => path).join(', ')}`,
    ];
  }
  if (kind === 'infiltrate') {
    const sizeOf = (content: string): string => content.length.toLocaleString('en-US');
    return [
      `  File:     ${missionFilePath(missionNumber)}, ` +
        `theirs ${sizeOf(missionFileContent(missionNumber, secret))} bytes, ` +
        `ours ${sizeOf(missionPlantContent(missionNumber, secret))} bytes`,
    ];
  }
  if (kind === 'file' || kind === 'destroy') {
    const size = missionFileContent(missionNumber, secret).length.toLocaleString('en-US');
    return [`  File:     ${missionFilePath(missionNumber)}, ${size} bytes`];
  }
  return [
    `  Storage:  ${storageDetail(missionNumber, secret)}`,
    `  Key path: ${missionKeyFilePath(missionNumber)}`,
    `  Key:      ${missionKey(missionNumber, secret)}`,
  ];
};

/** The multi-line report `show <address>` prints for a contract number: the address and
 *  essid it answers at, its template, the gateway's forwards naming the box they reach, each
 *  box's route and services, and — the operator-only half — how the key is stored, the key and
 *  the file it is in (with the passphrase that opens it on a gpg contract), and on each leak
 *  route the file and the word in it, all derived from the deployment's secrets. A two-hop
 *  contract gives each box a section of its own, the front box's first, as the way in runs. */
export const showReport = (
  missionNumber: number,
  secret: string,
  rawSecrets: string | undefined,
  postedAt: number | null = null,
): string => {
  const shape = missionShape(missionNumber);
  const terms = missionTerms(missionNumber);
  const address = missionAddressForNumber(missionNumber);
  const { keyBox, frontBox } = shape;
  const keyRef = { missionNumber, role: 'key' } as const;
  // The gateway forwards onto one box, whose decoys follow its real forwards, so the tail of
  // the list is theirs; a service is a decoy's when it answers on a decoy's port.
  const entry = frontBox ?? keyBox;
  const realForwardCount = shape.forwards.length - entry.decoys.length;
  // A close-the-door job's rogue forward stands anywhere among the decoys', so it is found by
  // its port, and the report tags each forward by it.
  const roguePort = shape.kind === 'closedoor' ? closeDoorJob(missionNumber).publicPort : null;
  const isDecoyForward = (forward: { readonly publicPort: number }, index: number): boolean =>
    roguePort === null ? index >= realForwardCount : forward.publicPort !== roguePort;
  const decoyPorts = shape.forwards
    .filter((forward, index) => isDecoyForward(forward, index))
    .map(({ internalPort }) => internalPort);
  // A two-hop key box's decoys have no forwards: each runs a daemon after its real doors.
  const insideDecoyPorts = keyBox.services
    .slice(keyBox.services.length - keyBox.decoys.length)
    .map(({ port }) => port);
  // A sabotage, backdoor, infiltrate, credential, destroy, portforward, chain or white-hat job's
  // box is the job itself, so the report calls it the target, not a key box.
  const isTarget =
    shape.kind === 'sabotage' ||
    shape.kind === 'backdoor' ||
    shape.kind === 'infiltrate' ||
    shape.kind === 'credential' ||
    shape.kind === 'destroy' ||
    shape.kind === 'portforward' ||
    shape.kind === 'chain' ||
    shape.kind === 'cleanup' ||
    shape.kind === 'lockout' ||
    shape.kind === 'patch' ||
    shape.kind === 'restore' ||
    shape.kind === 'forensics' ||
    shape.kind === 'incident' ||
    shape.kind === 'closedoor';
  const slotName = isTarget ? 'target' : 'key box';
  const reached = frontBox === null ? slotName : 'front box';
  // A chain or incident-response job's target holds what the kind it borrows would, and the report
  // says so alike.
  const keyLines = jobLines(missionNumber, keyBoxKind(missionNumber), secret, postedAt);
  const boxes =
    frontBox === null
      ? [
          ...serviceLines(keyBox, decoyPorts, '  '),
          ...loginLines(missionNumber, keyBox, rawSecrets, '  '),
          ...databaseLoginLines(missionNumber, rawSecrets, '  '),
          ...keyLines,
          ...leakLines(keyRef, rawSecrets, '  '),
        ]
      : [
          `  Front box: ${shape.stem}-${FRONT_BOX_SUFFIX}`,
          `    Route:    ${routeOf(missionNumber, frontBox)}`,
          ...serviceLines(frontBox, decoyPorts, '    '),
          ...loginLines(missionNumber, frontBox, rawSecrets, '    '),
          ...incidentEdgeLines(missionNumber, secret, postedAt),
          ...leakLines({ missionNumber, role: 'front' }, rawSecrets, '    '),
          isTarget
            ? `  Target box: ${shape.stem}-${keyBoxSuffix(missionNumber)}`
            : `  Key box:   ${shape.stem}-${keyBoxSuffix(missionNumber)}`,
          `    Route:    ${routeOf(missionNumber, keyBox)}`,
          ...serviceLines(keyBox, insideDecoyPorts, '    '),
          ...loginLines(missionNumber, keyBox, rawSecrets, '    '),
          ...databaseLoginLines(missionNumber, rawSecrets, '    '),
          ...leakLines(keyRef, rawSecrets, '    '),
          ...keyLines,
        ];
  const hosts = [
    GATEWAY_SUFFIX,
    ...(frontBox === null ? [] : [FRONT_BOX_SUFFIX]),
    keyBoxSuffix(missionNumber),
  ];
  const hours = missionDeadlineHours(missionNumber);
  return [
    `Contract ${missionNumber} at ${address} (essid ${missionEssid(missionNumber)})`,
    `  Client:   ${terms.client.company} (${terms.client.handle}@${EMAILIT_DOMAIN})`,
    `  Target:   ${terms.targetCompany}, ${hosts.map((suffix) => `${shape.stem}-${suffix}`).join(' / ')}`,
    `  Pay:      ${writeAmount(terms.pay)}`,
    `  Template: ${frontBox === null ? 'single-hop' : 'two-hop'}`,
    ...(missionStealth(missionNumber) ? ['  Stealth:  yes'] : []),
    ...(hours === null ? [] : [`  Deadline: ${hours} hours`]),
    ...kindLine(missionNumber, shape.kind),
    // A close-the-door job hands over the router, so its login heads the report beside it.
    ...(shape.kind === 'closedoor'
      ? [handedOverLine(shape.gatewayAdminHash, rawSecrets, '  ')]
      : []),
    // One box needs no section, so its route heads the report as it always has.
    // A portforward job's target has no route: nobody roots it.
    ...(frontBox === null ? [`  Route:    ${routeOf(missionNumber, keyBox)}`] : []),
    ...shape.forwards.map(
      (forward, index) =>
        `  Forward:  :${forward.publicPort} -> ${reached} :${forward.internalPort}` +
        (roguePort === null
          ? decoyTag(isDecoyForward(forward, index))
          : doorTag(!isDecoyForward(forward, index))),
    ),
    ...boxes,
  ].join('\n');
};

/** The line printed once a job is accepted: the address the contract now answers at, which
 *  a test or a player it is handed to reaches it by. */
export const acceptedLine = (handle: string, missionNumber: number, address: string): string =>
  `Accepted contract ${missionNumber} for ${handle}: ${address}`;

/** The line printed once a job is dropped: the address stays reachable (the network is
 *  persistent and shared), and the handle is free to accept another. */
export const droppedLine = (handle: string, missionNumber: number, address: string): string =>
  `Dropped ${handle}'s contract ${missionNumber}; ${address} stays reachable`;
