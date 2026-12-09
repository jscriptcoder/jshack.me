/**
 * A contractor board's three doors: reading it, accepting an offer, and dropping the
 * current contract.
 *
 * SERVER ONLY by discipline, as the board page and the terms are.
 *
 * Every door reads the board first, and reading tops it up: the store burns offers older
 * than a day and posts candidates until the offers, the current job and the slots dropped
 * jobs still hold fill three, all in one transaction under the handle's lock, then answers
 * with the board as it now stands. A dropped job holds its slot for a day, so a contractor
 * cannot drop their way through the board for better pay. The candidates are drawn here,
 * from the server's randomness, once the board has been read without any: a candidate
 * against a target the board already names, offered or held, is skipped here, and a number
 * or ref somebody already holds is skipped by the store, so a board still short is offered
 * fresh draws until it fills or the draws run out.
 *
 * Accepting finds the offer by the ref the form posted among the offers just read, builds
 * the briefing from its number, and asks the store to take it; the store checks again under
 * the lock, so an offer that turned over in between is refused as gone, never swapped.
 * Dropping finds the current job the same way. A store that failed, or answered a word
 * nobody taught it, has not said what happened, so the door answers nothing rather than a
 * page that would be a guess.
 */

import { z } from 'zod';
import { EMAILIT_DOMAIN } from '../generation/fixedSites.js';
import { missionAddressForNumber, missionEssid } from '../missions/missionNetwork.js';
import {
  chainFinal,
  incidentFinal,
  missionDeadlineHours,
  missionGrade,
  missionShape,
  missionStealth,
  missionTopology,
  recordsStorage,
} from '../missions/missionShape.js';
import { databaseIn } from '../mysql/datadir.js';
import { buildMissionKeyBoxFs } from '../generation/missionKeyBoxFs.js';
import { lanSubnetPrefix } from '../network/lanAddress.js';
import { whiteHatWord } from '../missions/whiteHatLogin.js';
import {
  missionRecords,
  missionSetting,
  rowsAddedSince,
  type RecordSetting,
  type RecordTarget,
} from '../missions/missionRecords.js';
import { missionTerms, type MissionTerms } from '../missions/missionTerms.js';
import {
  backdoorJob,
  chainJob,
  cleanupJob,
  credentialRole,
  forensicsJob,
  lockoutJob,
  patchJob,
  sabotageRole,
} from '../missions/targetRoles.js';
import { portforwardJob } from '../missions/portforwardJob.js';
import { closeDoorJob } from '../missions/closeDoorJob.js';
import {
  missionFileItem,
  missionFileName,
  missionFilePath,
  missionPlantContent,
} from '../missions/missionFileItem.js';
import { contractBoardPage, dropContractPage, type BoardNotice } from './contractBoard.js';
import { rankOf } from './standing.js';
import { utcClock, utcDay } from './dueTime.js';
import { staffLogRows, type StaffLogRow } from '../missions/staffLogs.js';

export type OfferCandidate = {
  readonly number: number;
  readonly ref: string;
};

/** A mail the store delivers as system mail, in the same step as what it is about. */
export type ContractMail = {
  readonly sender: string;
  readonly subject: string;
  readonly body: string;
  /** The one file the mail carries: an infiltrate job's briefing carries the client's own. */
  readonly attachment?: { readonly name: string; readonly content: string };
};

type StoreReply = Promise<{ readonly data: unknown; readonly error: unknown }>;

export type BoardStore = {
  /** Top the board up from the candidates and answer with it as it now stands. */
  readonly postOffers: (request: {
    readonly handle: string;
    readonly candidates: readonly OfferCandidate[];
  }) => StoreReply;
  /** Take the offer numbered `number`, delivering the briefing: `accepted`, `busy` (a job is
   *  already held) or `gone` (it is no longer this handle's offer). A job with a deadline is
   *  held due at `dueAt`, and `late` is the client's word the store delivers if it is still
   *  held then; both are null on a job without one. */
  readonly accept: (request: {
    readonly handle: string;
    readonly number: number;
    readonly briefing: ContractMail;
    readonly dueAt: number | null;
    readonly late: ContractMail | null;
  }) => StoreReply;
  /** Abandon the job numbered `number`, delivering the client's line: `dropped`, or
   *  `no_contract` when it is not the job held. */
  readonly drop: (request: {
    readonly handle: string;
    readonly number: number;
    readonly line: ContractMail;
  }) => StoreReply;
  /** When the offer numbered `number` was posted, or null when no row holds it. */
  readonly readPostedAt: (
    number: number,
  ) => Promise<{ readonly data: number | null; readonly error: unknown }>;
  /** Write the staff's lines into the contract's boxes, leaving any row already written under
   *  the staff's key as it is. */
  readonly writeStaffLogs: (rows: readonly StaffLogRow[]) => Promise<{ readonly error: unknown }>;
};

/** Where a door is, and how fresh offers are drawn for it. */
type BoardDoor = {
  readonly handle: string;
  /** The board's own address. */
  readonly address: string;
  readonly store: BoardStore;
  /** A contract number nobody may guess. */
  readonly drawNumber: () => number;
  /** A ref for an offer, as its form posts it. */
  readonly drawRef: () => string;
  /** The server's clock, in epoch milliseconds: what a deadline is counted from. */
  readonly now: () => number;
};

const boardSchema = z.object({
  offers: z.array(z.object({ number: z.number().int(), ref: z.string() })),
  current: z.number().int().nullable(),
  /** When the current job is due, or null for a job without a deadline. */
  due_at: z.iso.datetime({ offset: true }).nullable(),
  /** Slots a job dropped within the day still holds. */
  waiting: z.number().int(),
  /** The handle's contracts ever completed and dropped: its standing. */
  completed: z.number().int(),
  dropped: z.number().int(),
});

type HeldBoard = z.infer<typeof boardSchema>;

const acceptOutcomeSchema = z.enum(['accepted', 'busy', 'gone']);
const dropOutcomeSchema = z.enum(['dropped', 'no_contract']);

/** Offers plus the current job: what a board holds when it is full. */
const BOARD_SLOTS = 3;

/** How many rounds of fresh draws a short board is offered. Collisions are rare enough that
 *  running out leaves a board briefly short, never broken. Eleven, because an unknown
 *  contractor's board keeps only single-box work that need be done neither unseen nor in time,
 *  about 40% of draws, and those against a target already drawn count once: 33 draws leave it
 *  short about once in 44,000 reads (measured over 400,000 boards). */
const MAX_DRAWS = 11;

const BUSY = 'Finish or drop your current contract first';
const GONE = 'That offer is no longer available.';
const NO_CONTRACT = 'You have no current contract.';

const slotsHeld = (held: HeldBoard): number =>
  held.offers.length + (held.current === null ? 0 : 1) + held.waiting;

/** The targets a board names, offered or held, by the stem their boxes stand on. */
const targetsOn = (held: HeldBoard): readonly string[] =>
  [
    ...held.offers.map((offer) => offer.number),
    ...(held.current === null ? [] : [held.current]),
  ].map((missionNumber) => missionTopology(missionNumber).stem);

/** A round of fresh draws, less any harder than the handle's rank is offered, or against a
 *  target the board or an earlier draw names. */
const drawCandidates = (door: BoardDoor, held: HeldBoard): readonly OfferCandidate[] => {
  const named = new Set(targetsOn(held));
  const { maxGrade } = rankOf(held);
  const candidates: OfferCandidate[] = [];
  for (let draw = 0; draw < BOARD_SLOTS; draw += 1) {
    const candidate = { number: door.drawNumber(), ref: door.drawRef() };
    if (missionGrade(candidate.number) > maxGrade) continue;
    const { stem } = missionTopology(candidate.number);
    if (named.has(stem)) continue;
    named.add(stem);
    candidates.push(candidate);
  }
  return candidates;
};

/** The board after posting the candidates, or null when the store did not say. */
const postOffers = async (
  door: BoardDoor,
  candidates: readonly OfferCandidate[],
): Promise<HeldBoard | null> => {
  const reply = await door.store.postOffers({ handle: door.handle, candidates });
  const read = boardSchema.safeParse(reply.data);
  return reply.error || !read.success ? null : read.data;
};

/** The board after topping it up, or null when the store did not say. */
const readBoard = async (door: BoardDoor): Promise<HeldBoard | null> => {
  let held = await postOffers(door, []);
  for (let draw = 0; draw < MAX_DRAWS; draw += 1) {
    if (held === null || slotsHeld(held) >= BOARD_SLOTS) break;
    held = await postOffers(door, drawCandidates(door, held));
  }
  return held;
};

const pageOf = (door: BoardDoor, held: HeldBoard, notice?: BoardNotice): string =>
  contractBoardPage({
    handle: door.handle,
    address: door.address,
    standing: { rank: rankOf(held).name, completed: held.completed },
    current: held.current === null ? null : missionTerms(held.current),
    due: held.due_at === null ? null : { at: Date.parse(held.due_at), now: door.now() },
    offers: held.offers.map(({ number, ref }) => ({ ref, terms: missionTerms(number) })),
    ...(notice === undefined ? {} : { notice }),
  });

/** Read the board again and show it with what the form just did, or null when the store
 *  did not say. */
const reread = async (door: BoardDoor, notice: BoardNotice): Promise<string | null> => {
  const held = await readBoard(door);
  return held === null ? null : pageOf(door, held, notice);
};

const clientAddress = (terms: MissionTerms): string => `${terms.client.handle}@${EMAILIT_DOMAIN}`;

const subjectOf = (terms: MissionTerms): string => `Contract: ${terms.targetCompany}`;

/** What a two-hop briefing adds: that much and no more, since working out what "inside"
 *  means is the job. It names no machine, route or address. */
const insideLines = (what: string): readonly string[] => [
  `${what} on a machine inside their network, not on the edge.`,
  '',
];

/** A grade as it is said aloud: "an A", "a B". */
const aGrade = (grade: string): string => `${grade === 'A' || grade === 'F' ? 'an' : 'a'} ${grade}`;

/** How a briefing names the record a change job is about, in its setting's words: whose it is,
 *  what it says now and what it should say. */
const CHANGE_SENTENCES: Readonly<
  Record<RecordSetting, (at: (column: string) => string, from: string, to: string) => string>
> = {
  school: (at, from, to) =>
    `Their records give ${at('student')} ${aGrade(from)} in ${at('subject')}. It should be ${aGrade(to)}.`,
  police: (at, _from, to) =>
    `Their records hold an active warrant for ${at('name')}, for ${at('offence')}. It should read ${to}.`,
  payroll: (at, from, to) => `They pay ${at('name')} ${from} a year. It should be ${to}.`,
  dmv: (at, from, to) =>
    `Their records give ${at('name')} ${from} points for ${at('offence')}. It should be ${to}.`,
  tournament: (at, from, to) =>
    `Their league has ${at('player')} on ${from} in ${at('game')}. It should read ${to}.`,
  admissions: (at, _from, to) =>
    `Their records have ${at('name')} rejected for ${at('program')}. It should read ${to}.`,
  club: (at, from, to) => `The club has ${at('name')} down as ${from}. It should say ${to}.`,
  registry: (at, from, to) =>
    `Their registry has ${at('plate')} registered to ${from}. It should be registered to ${to}.`,
};

/** How a briefing names the record an erase job is about, and that it should not exist. A
 *  setting that never asks a record gone has no sentence for it. */
const ERASE_SENTENCES: Readonly<Record<RecordSetting, (at: (column: string) => string) => string>> =
  {
    school: (at) =>
      `There is a failing ${at('subject')} grade for ${at('student')}. It should not exist.`,
    police: (at) =>
      `Their records hold an active warrant for ${at('name')}, for ${at('offence')}. It should not exist.`,
    payroll: () => '',
    dmv: (at) =>
      `Their records hold a ${at('offence')} offence against ${at('name')}. It should not exist.`,
    tournament: (at) =>
      `Their league has ${at('player')} on ${at('score')} in ${at('game')}. That score should not exist.`,
    admissions: (at) =>
      `Their records have ${at('name')} applying for ${at('program')}. That application should not exist.`,
    club: (at) => `The club has ${at('name')} banned. That ban should not exist.`,
    registry: (at) =>
      `Their registry flags ${at('plate')} as stolen. That record should not exist.`,
  };

/** What a wipe job's briefing says each setting's records hold, never the table they sit in:
 *  working out which of the three it means is part of the job. */
const WIPE_DESCRIPTIONS: Readonly<Record<RecordSetting, string>> = {
  school: 'what each student scored in each subject',
  police: 'everyone they want arrested',
  payroll: 'what they pay each of their people',
  dmv: 'the points held against each driver',
  tournament: 'what each player has racked up',
  admissions: 'everyone waiting on a place',
  club: 'everyone who belongs to the club',
  registry: 'who owns which car',
};

/** The sentence naming the record a tamper job is about: who, which field and old to new, or
 *  that it should not exist. Never the row's id, its table, its file or its box. */
const askedSentence = (setting: RecordSetting, target: RecordTarget): string => {
  const at = (column: string): string => `${target.row[column]}`;
  return target.action === 'erase'
    ? ERASE_SENTENCES[setting](at)
    : CHANGE_SENTENCES[setting](at, target.from, target.to);
};

/** A chain job's last step, in the words of the kind it borrows: the machine named, the file by its
 *  name, or the records by what they hold, each said to be inside and never where. */
const chainFinalLines = (missionNumber: number): readonly string[] => {
  const final = chainFinal(missionNumber);
  if (final === 'destroy') {
    const { keepers, noun } = missionFileItem(missionNumber);
    return [
      `Then get rid of a ${noun} their ${keepers} keep. Its name is:`,
      '',
      `  ${missionFileName(missionNumber)}`,
      '',
      ...insideLines('The file is'),
    ];
  }
  if (final === 'wipe') {
    return [
      `Then wipe their records of ${WIPE_DESCRIPTIONS[missionSetting(missionNumber)]}.`,
      ...insideLines('The records are'),
    ];
  }
  return [
    `Then take their ${chainJob(missionNumber).role.noun} offline. It is a machine inside their network, not on the edge.`,
    '',
  ];
};

/** What the job is and how it is paid: a key fetched and mailed back, a record changed or
 *  erased and the client told, a machine taken down and the client told, a file fetched and
 *  mailed back attached, a listener left on a machine and the client told while it listens, a
 *  port on the router sent to a machine and the client told while it is open, a machine's root
 *  password mailed back on a line of its own, a file destroyed and the client told, a table of
 *  records emptied and the client told, or a listener left on the front box and the machine behind
 *  it taken down, a file on it destroyed or its records emptied, and the client told. A tamper job
 *  names whose record and what it should say, or that it should not exist, never where; a sabotage,
 *  backdoor, credential, portforward or chain job names what the machine is, never which box; a file or
 *  destroy job names the file, never where it sits; a wipe job describes what the records hold,
 *  never their table, file or box. */
const jobLines = (
  missionNumber: number,
  terms: Exclude<
    MissionTerms,
    {
      readonly job:
        | 'cleanup'
        | 'closedoor'
        | 'lockout'
        | 'patch'
        | 'restore'
        | 'forensics'
        | 'incident';
    }
  >,
  inside: boolean,
): readonly string[] => {
  if (terms.job === 'sabotage') {
    return [
      `Take their ${sabotageRole(missionNumber).noun} offline.`,
      '',
      // The machine is the job itself, so it is not "on" a machine as a key or records are.
      ...(inside ? ['It is a machine inside their network, not on the edge.', ''] : []),
      'Mail this address when it is done, with your wallet address.',
      'No outage, no money. No wallet, no money.',
    ];
  }
  if (terms.job === 'backdoor') {
    const { role, port } = backdoorJob(missionNumber);
    return [
      `We want a way into their ${role.noun} that stays open.`,
      // "A listener" is the whole hint: the briefing never names the tool that leaves one.
      `Leave a listener on it, on port ${port}.`,
      '',
      ...(inside ? ['It is a machine inside their network, not on the edge.', ''] : []),
      'Write to this address with your wallet address while it is listening.',
      'No listener, no money. No wallet, no money.',
    ];
  }
  if (terms.job === 'credential') {
    return [
      `Bring us the root login for their ${credentialRole(missionNumber).noun}.`,
      // Beside the machine it describes: after the sample line, "It" would read as the password.
      ...(inside ? ['It is a machine inside their network, not on the edge.'] : []),
      'Put the password on a line of its own, like this:',
      '',
      '  password: <the password>',
      '',
      'Reply to this address with that line and your wallet address.',
      'No login, no money. No wallet, no money.',
    ];
  }
  if (terms.job === 'portforward') {
    const { machine, publicPort } = portforwardJob(missionNumber);
    // The router is named, never which box it is or where its forwards are kept: finding the way
    // in, and the machine behind it, is the work.
    return [
      `We want to reach their ${machine.noun} from outside.`,
      `Their router should send port ${publicPort} to it, on ${machine.insidePort}.`,
      '',
      'Write to this address with your wallet address once it is open.',
      'No way in, no money. No wallet, no money.',
    ];
  }
  if (terms.job === 'infiltrate') {
    const { keepers, noun } = missionFileItem(missionNumber);
    return [
      `Their ${keepers} keep a ${noun}. We want ours in its place.`,
      'Put the attached file at:',
      '',
      `  ${missionFilePath(missionNumber)}`,
      '',
      ...(inside ? insideLines('The path is') : []),
      'Write to this address with your wallet address once it is there.',
      'No file in place, no money. No wallet, no money.',
    ];
  }
  if (terms.job === 'file') {
    const { keepers, noun } = missionFileItem(missionNumber);
    return [
      `Their ${keepers} keep a ${noun}. Bring it to us. Its name is:`,
      '',
      `  ${missionFileName(missionNumber)}`,
      '',
      ...(inside ? insideLines('The file is') : []),
      'Mail it to this address as an attachment, with your wallet address.',
      'No file, no money. No wallet, no money.',
    ];
  }
  if (terms.job === 'destroy') {
    const { keepers, noun } = missionFileItem(missionNumber);
    return [
      `Their ${keepers} keep a ${noun}. We want it gone. Its name is:`,
      '',
      `  ${missionFileName(missionNumber)}`,
      '',
      ...(inside ? insideLines('The file is') : []),
      'Write to this address with your wallet address once it is gone.',
      'Not gone, no money. No wallet, no money.',
    ];
  }
  if (terms.job === 'wipe') {
    return [
      // Never a warning off the two tables beside it: telling them apart is the job.
      `Their records hold ${WIPE_DESCRIPTIONS[missionSetting(missionNumber)]}. We want all of it gone.`,
      '',
      ...(inside ? insideLines('The records are') : []),
      'Mail this address when it is done, with your wallet address.',
      'Not wiped, no money. No wallet, no money.',
    ];
  }
  if (terms.job === 'chain') {
    // Every chain job is two-hop, so the machine is always inside, and the edge box is named by
    // where it stands, never by what it is.
    return [
      'This job has two parts. We pay for both or for neither.',
      '',
      `First, leave a listener on the machine on the edge of their network, on port ${chainJob(missionNumber).port}.`,
      ...chainFinalLines(missionNumber),
      'Write to this address with your wallet address once both are done.',
      'Both done or no money. No wallet, no money.',
    ];
  }
  if (terms.job === 'tamper') {
    const { setting, target } = missionRecords(missionNumber);
    return [
      askedSentence(setting, target),
      '',
      ...(inside ? insideLines('The records are') : []),
      'Mail this address when it is done, with your wallet address.',
      'No change, no money. No wallet, no money.',
    ];
  }
  return [
    `Somewhere on it is the key to ${terms.keyOpens}. It looks like this:`,
    '',
    '  ACCESS-XXXX-XXXX-XXXX',
    '',
    ...(inside ? insideLines('The key is') : []),
    'Reply to this address with the key and your wallet address.',
    'No key, no money. No wallet, no money.',
  ];
};

/** What a job's terms ask beyond its work, said before the last two lines every job ends with,
 *  how to write back and what no proof costs. Each condition is said, and what breaking it costs,
 *  never how the client will know. */
const withConditions = (
  missionNumber: number,
  dueAt: number | null,
  lines: readonly string[],
): readonly string[] => {
  const conditions = [
    ...(missionStealth(missionNumber)
      ? ['Nobody there can know anyone was in. If they find out, the deal is off.']
      : []),
    ...(dueAt === null
      ? []
      : [
          `You have until ${utcClock(dueAt)} UTC on ${utcDay(dueAt)}. After that, the deal is off.`,
        ]),
  ];
  if (conditions.length === 0) return lines;
  const howPaid = lines.slice(-2);
  return [...lines.slice(0, -2), ...conditions, '', ...howPaid];
};

/** One root login a white-hat client hands over, as every briefing sets it out: the `ssh` line
 *  and the password, a blank line either side. */
const handedOverLogin = (sshTarget: string, word: string): readonly string[] => [
  '',
  `  ssh root@${sshTarget}`,
  `  password: ${word}`,
  '',
];

/** The logins a cleanup or lock-them-out job's client hands over, or null when the deployment
 *  cannot give the words: the edge machine's through the gateway's `:2222`, and on two hops the
 *  machine inside, named for what it is, on its own `:22` at its address on the contract's LAN.
 *  On a lock-them-out job the target's word is the one that leaked, and the briefing says so. */
const handedOverLoginLines = (
  missionNumber: number,
  rawSecrets: string | undefined,
  { noun, leaked }: { readonly noun: string; readonly leaked: boolean },
): readonly string[] | null => {
  const { keyBox, frontBox } = missionShape(missionNumber);
  const address = missionAddressForNumber(missionNumber);
  const edgeWord = whiteHatWord((frontBox ?? keyBox).rootHash, rawSecrets);
  if (edgeWord === null) return null;
  const edgeLogin = handedOverLogin(`${address} -p 2222`, edgeWord);
  if (frontBox === null) {
    return [
      leaked
        ? 'This is the password they have. The customer has given you root with it:'
        : 'They have given you root:',
      ...edgeLogin,
    ];
  }
  const insideWord = whiteHatWord(keyBox.rootHash, rawSecrets);
  if (insideWord === null) return null;
  const inside = `${lanSubnetPrefix(missionEssid(missionNumber))}.${keyBox.octet}`;
  return [
    'They have given you root on the machine on the edge of their network:',
    ...edgeLogin,
    ...(leaked
      ? [
          `The ${noun} is inside their network, at ${inside}.`,
          'This is the password they have. From the edge machine:',
        ]
      : [`The ${noun} is inside their network, at ${inside}. From the edge machine:`]),
    ...handedOverLogin(inside, insideWord),
  ];
};

/** A cleanup job's briefing past its opening: a symptom, the port something answers on, never
 *  the file behind it, then the logins, or null when the words cannot be given. Finding what runs
 *  it is the job, so it names no path, no tool and nothing of what was left. */
const cleanupLines = (
  missionNumber: number,
  rawSecrets: string | undefined,
): readonly string[] | null => {
  const { role, port } = cleanupJob(missionNumber);
  const logins = handedOverLoginLines(missionNumber, rawSecrets, {
    noun: role.noun,
    leaked: false,
  });
  if (logins === null) return null;
  const twoHop = missionTopology(missionNumber).frontBoxOctet !== null;
  return [
    `Something on their ${role.noun} answers on port ${port}, and nobody there put it there.`,
    'Find what runs it, stop it, and get it off the machine.',
    '',
    ...logins,
    twoHop
      ? 'Leave both machines running. If either no longer boots, there is no money.'
      : 'Leave the machine running. If it no longer boots, there is no money.',
    'Write to this address with your wallet address once it is gone.',
    'Still there, no money. No wallet, no money.',
  ];
};

/** A lock-them-out job's briefing past its opening: the machine whose root password leaked, then
 *  the logins, the target's with that very word, or null when the words cannot be given. Locking
 *  the intruder out is the job, so it names no account, file or tool. */
const lockoutLines = (
  missionNumber: number,
  rawSecrets: string | undefined,
): readonly string[] | null => {
  const { noun } = lockoutJob(missionNumber).role;
  const logins = handedOverLoginLines(missionNumber, rawSecrets, { noun, leaked: true });
  if (logins === null) return null;
  const twoHop = missionTopology(missionNumber).frontBoxOctet !== null;
  return [
    `Someone outside has root's password on their ${noun}, and nobody there gave it to them.`,
    'Lock them out. Leave their own accounts as they are.',
    '',
    ...logins,
    twoHop
      ? 'Leave both machines running. If either no longer boots, there is no money.'
      : 'Leave the machine running. If it no longer boots, there is no money.',
    'Write to this address with your wallet address once they are locked out.',
    'Still open, no money. No wallet, no money.',
  ];
};

/** A patch-it job's briefing past its opening: the machine anyone can get into as root, then the
 *  logins, or null when the words cannot be given. Reading which package is holed is the job, so
 *  it names no package, port, release or tool. */
const patchLines = (
  missionNumber: number,
  rawSecrets: string | undefined,
): readonly string[] | null => {
  const { noun } = patchJob(missionNumber).role;
  const logins = handedOverLoginLines(missionNumber, rawSecrets, { noun, leaked: false });
  if (logins === null) return null;
  const twoHop = missionTopology(missionNumber).frontBoxOctet !== null;
  return [
    `Something on their ${noun} lets anyone in as root. It needs patching.`,
    'Move only what has to move. The rest of their software is certified on the versions it runs.',
    '',
    ...logins,
    twoHop
      ? 'Leave both machines running. If either no longer boots, there is no money.'
      : 'Leave the machine running. If it no longer boots, there is no money.',
    'Write to this address with your wallet address once it is patched.',
    'Still open, no money. No wallet, no money.',
  ];
};

/** The database login a restore job's client hands over beside root's, from the shell on the
 *  records machine, or null when the word cannot be given. None where the records are kept in
 *  files: a database decoy there keeps nothing of theirs. */
const restoreDatabaseLines = (
  missionNumber: number,
  rawSecrets: string | undefined,
): readonly string[] | null => {
  if (recordsStorage(missionNumber) !== 'database') return [];
  const { keyBox, frontBox } = missionShape(missionNumber);
  const word =
    keyBox.database === null ? null : whiteHatWord(keyBox.database.accountHash, rawSecrets);
  const account = databaseIn(buildMissionKeyBoxFs(missionNumber))?.credentials.find(
    ({ userType }) => userType === 'user',
  );
  if (word === null || account === undefined) return null;
  return [
    frontBox === null
      ? 'Their database login, from that machine:'
      : 'Their database login, from the machine inside:',
    '',
    `  mysql localhost ${account.username}`,
    `  password: ${word}`,
    '',
  ];
};

/** What a briefing calls the machine inside that keeps the records to restore. */
const RECORDS_MACHINE = 'machine with their records';

/** That rows were added after the backup and stay, said by `subject`, or nothing where the
 *  changed row is the table's last and none were: the briefing must not send a player hunting
 *  for rows that are not there. */
const addedSinceLines = (missionNumber: number, subject: string): readonly string[] =>
  rowsAddedSince(missionNumber) > 0
    ? [`${subject} added records since the backup. Those stay as they are.`]
    : [];

/** A restore-the-record job's briefing past its opening: the records someone changed one of, in
 *  the wipe job's words, the backup it can be put back from and the rows added since, then the
 *  logins, or null when the words cannot be given. Comparing the table with the backup is the
 *  job, so it names no person, value, table, file or path. */
const restoreLines = (
  missionNumber: number,
  rawSecrets: string | undefined,
): readonly string[] | null => {
  const logins = handedOverLoginLines(missionNumber, rawSecrets, {
    noun: RECORDS_MACHINE,
    leaked: false,
  });
  const database = restoreDatabaseLines(missionNumber, rawSecrets);
  if (logins === null || database === null) return null;
  const twoHop = missionTopology(missionNumber).frontBoxOctet !== null;
  return [
    `Someone got into their records of ${WIPE_DESCRIPTIONS[missionSetting(missionNumber)]} and changed one.`,
    'Their backup from before it happened is on the machine. Put that record back as it was.',
    ...addedSinceLines(missionNumber, 'They have'),
    '',
    ...logins,
    ...database,
    twoHop
      ? 'Leave both machines running. If either no longer boots, there is no money.'
      : 'Leave the machine running. If it no longer boots, there is no money.',
    'Write to this address with your wallet address once it is put back.',
    'Not restored, no money. No wallet, no money.',
  ];
};

/** A forensics job's briefing past its opening: that someone broke into the machine, the logins,
 *  and the two lines to send, or null when the words cannot be given. Reading who it was is the
 *  job, so it names no time, log, path or tool. */
const forensicsLines = (
  missionNumber: number,
  rawSecrets: string | undefined,
): readonly string[] | null => {
  const { noun } = forensicsJob(missionNumber).role;
  const logins = handedOverLoginLines(missionNumber, rawSecrets, { noun, leaked: false });
  if (logins === null) return null;
  const twoHop = missionTopology(missionNumber).frontBoxOctet !== null;
  return [
    `Someone broke into their ${noun}, and they want to know who.`,
    'Find the name they go by and the address they came in from.',
    '',
    ...logins,
    twoHop
      ? 'Leave both machines running. If either no longer boots, there is no money.'
      : 'Leave the machine running. If it no longer boots, there is no money.',
    'Write to this address with your wallet address and what you found, each on a line of its own:',
    '',
    '  handle: <the name they go by>',
    '  address: <the address they came in from>',
    '',
    'Wrong, no money. No wallet, no money.',
  ];
};

/** What an incident-response job's briefing says was done to the machine inside, as the kind it
 *  borrows would say it, and what the login there is for. `They` are the intruder here, so the
 *  customer is named. */
const incidentDamage = (
  missionNumber: number,
): {
  readonly lines: readonly string[];
  readonly noun: string;
  readonly leaked: boolean;
} => {
  const final = incidentFinal(missionNumber);
  if (final === 'restore') {
    return {
      lines: [
        `From there they got into the customer's records of ${WIPE_DESCRIPTIONS[missionSetting(missionNumber)]}, and changed one.`,
        'The backup from before it happened is on the machine inside. Put that record back as it was.',
        ...addedSinceLines(missionNumber, 'The customer has'),
      ],
      noun: RECORDS_MACHINE,
      leaked: false,
    };
  }
  if (final === 'lockout') {
    const { noun } = lockoutJob(missionNumber).role;
    return {
      lines: [
        `From there they went on to the ${noun}. They have root's password on it, and nobody gave it to them.`,
        "Lock them out. Leave the customer's own accounts as they are.",
      ],
      noun,
      leaked: true,
    };
  }
  const { role, port } = cleanupJob(missionNumber);
  return {
    lines: [
      `From there they went on to the ${role.noun}. Something on it answers on port ${port}, and nobody there put it there.`,
      'Find what runs it, stop it, and get it off the machine.',
    ],
    noun: role.noun,
    leaked: false,
  };
};

/** An incident-response job's briefing past its opening: that someone came in through the edge
 *  machine, what they did to the machine inside, and every login, or null when the words cannot be
 *  given. Reading how they came in off the logs is the job, so it names no way in, log, path or
 *  tool. */
const incidentLines = (
  missionNumber: number,
  rawSecrets: string | undefined,
): readonly string[] | null => {
  const { lines, noun, leaked } = incidentDamage(missionNumber);
  const logins = handedOverLoginLines(missionNumber, rawSecrets, { noun, leaked });
  const database =
    incidentFinal(missionNumber) === 'restore'
      ? restoreDatabaseLines(missionNumber, rawSecrets)
      : [];
  if (logins === null || database === null) return null;
  return [
    'This job has two parts. They pay for both or for neither.',
    '',
    'Someone got in through the machine on the edge of their network.',
    'Close the way they came in and leave the rest as it is. Their auditors look at it next.',
    '',
    ...lines,
    '',
    ...logins,
    ...database,
    'Leave both machines running. If either no longer boots, there is no money.',
    'Write to this address with your wallet address once both are done.',
    'Both done or no money. No wallet, no money.',
  ];
};

/** A close-the-door job's briefing past its opening: the machine someone made reachable from
 *  outside, never the port or the forward, then the router's login, or null when the word cannot
 *  be given. Which forward reaches the machine is the job, so it names no port, file or tool. */
const closeDoorLines = (
  missionNumber: number,
  rawSecrets: string | undefined,
): readonly string[] | null => {
  const word = whiteHatWord(missionShape(missionNumber).gatewayAdminHash, rawSecrets);
  if (word === null) return null;
  const { noun } = closeDoorJob(missionNumber).machine;
  return [
    `Someone opened a way into their ${noun} from outside, and nobody there did it.`,
    'Shut it. Leave the rest of what their router forwards as it is.',
    '',
    'They have given you root on their router:',
    ...handedOverLogin(missionAddressForNumber(missionNumber) ?? '', word),
    'Leave the router running. If it no longer boots, there is no money.',
    'Write to this address with your wallet address once it is shut.',
    'Still open, no money. No wallet, no money.',
  ];
};

/** A white-hat job's briefing past its opening, or null when it cannot be written. */
const whiteHatLines = (
  job: 'cleanup' | 'closedoor' | 'lockout' | 'patch' | 'restore' | 'forensics' | 'incident',
  missionNumber: number,
  missionSecret: string | undefined,
  rawSecrets: string | undefined,
): readonly string[] | null => {
  if (job === 'closedoor') return closeDoorLines(missionNumber, rawSecrets);
  if (job === 'lockout') return lockoutLines(missionNumber, rawSecrets);
  if (job === 'patch') return patchLines(missionNumber, rawSecrets);
  if (job === 'restore') return restoreLines(missionNumber, rawSecrets);
  // A cleanup, forensics or incident-response job's files are laid from the mission secret.
  if (missionSecret === undefined) return null;
  if (job === 'incident') return incidentLines(missionNumber, rawSecrets);
  return job === 'forensics'
    ? forensicsLines(missionNumber, rawSecrets)
    : cleanupLines(missionNumber, rawSecrets);
};

/** The client's briefing, or null when it cannot be written: an infiltrate job's carries the
 *  client's file, drawn from the mission secret, and without the secret there is no file; a
 *  white-hat job's hands over words only the deployment's pools hold, and a cleanup, forensics or
 *  incident-response job's files are laid from the mission secret, so without them there is no job to
 *  hand over. */
const briefingOf = (
  missionNumber: number,
  dueAt: number | null,
  missionSecret: string | undefined,
  rawSecrets: string | undefined,
): ContractMail | null => {
  const terms = missionTerms(missionNumber);
  if (
    terms.job === 'cleanup' ||
    terms.job === 'closedoor' ||
    terms.job === 'lockout' ||
    terms.job === 'patch' ||
    terms.job === 'restore' ||
    terms.job === 'forensics' ||
    terms.job === 'incident'
  ) {
    const lines = whiteHatLines(terms.job, missionNumber, missionSecret, rawSecrets);
    if (lines === null) return null;
    return {
      sender: clientAddress(terms),
      subject: subjectOf(terms),
      body: [
        terms.pitch,
        '',
        `Our customer is ${terms.targetCompany}. Their network is at ${missionAddressForNumber(missionNumber)}.`,
        '',
        ...withConditions(missionNumber, dueAt, lines),
        '',
        `-- ${terms.client.company}`,
        '',
      ].join('\n'),
    };
  }
  const inside = missionTopology(missionNumber).frontBoxOctet !== null;
  const attachment =
    terms.job !== 'infiltrate'
      ? undefined
      : missionSecret === undefined
        ? null
        : {
            name: missionFileName(missionNumber),
            content: missionPlantContent(missionNumber, missionSecret),
          };
  if (attachment === null) return null;
  return {
    ...(attachment === undefined ? {} : { attachment }),
    sender: clientAddress(terms),
    subject: subjectOf(terms),
    body: [
      terms.pitch,
      '',
      `The target is ${terms.targetCompany}. Their network is at ${missionAddressForNumber(missionNumber)}.`,
      '',
      ...withConditions(missionNumber, dueAt, jobLines(missionNumber, terms, inside)),
      '',
      `-- ${terms.client.company}`,
      '',
    ].join('\n'),
  };
};

const dropLineOf = (missionNumber: number): ContractMail => {
  const terms = missionTerms(missionNumber);
  return {
    sender: clientAddress(terms),
    subject: subjectOf(terms),
    body: ['Understood. We will not be in touch again.', '', `-- ${terms.client.company}`, ''].join(
      '\n',
    ),
  };
};

/** The client's word on a job still held when it falls due. */
export const lateMailOf = (missionNumber: number): ContractMail => {
  const terms = missionTerms(missionNumber);
  return {
    sender: clientAddress(terms),
    subject: subjectOf(terms),
    body: ['Too late. The deal is off.', '', `-- ${terms.client.company}`, ''].join('\n'),
  };
};

const HOUR_MS = 3_600_000;

/** The board, topped up, or null when the store could not say what it holds. */
export const answerContractBoard = async (door: BoardDoor): Promise<string | null> => {
  const held = await readBoard(door);
  return held === null ? null : pageOf(door, held);
};

/** The board after accepting the offer the form names, or null when the store could not
 *  say what happened. */
export const answerAccept = async ({
  form,
  missionSecret,
  rawSecrets,
  ...door
}: BoardDoor & {
  /** The request body exactly as sent. */
  readonly form: string;
  /** The deployment's mission secret, which an infiltrate job's briefing draws its file from and
   *  a cleanup job's target its files; undefined when the deployment has none. */
  readonly missionSecret: string | undefined;
  /** The deployment's `JSHACK_SECRETS`, whose white-hat words a cleanup job's briefing hands
   *  over; undefined when the deployment has none. */
  readonly rawSecrets: string | undefined;
}): Promise<string | null> => {
  const held = await readBoard(door);
  if (held === null) return null;

  const ref = new URLSearchParams(form).get('offer') ?? '';
  const offer = held.offers.find((candidate) => candidate.ref === ref);
  if (offer === undefined) return pageOf(door, held, { message: GONE, under: { offer: ref } });

  // Counted once, so the briefing names the very moment the store holds the job due.
  const hours = missionDeadlineHours(offer.number);
  const dueAt = hours === null ? null : door.now() + hours * HOUR_MS;
  const briefing = briefingOf(offer.number, dueAt, missionSecret, rawSecrets);
  if (briefing === null) return null;
  // The boxes were in use before the job was posted. Their staff's lines are written before the
  // job is taken, so a write that fails takes nothing and a second try writes them again, and
  // they only depend on when the offer was posted, so a job the store then refuses leaves rows
  // that are the boxes' truth anyway.
  const posted = await door.store.readPostedAt(offer.number);
  if (posted.error || posted.data === null) return null;
  const written = await door.store.writeStaffLogs(
    staffLogRows(offer.number, posted.data, missionSecret),
  );
  if (written.error) return null;
  const reply = await door.store.accept({
    handle: door.handle,
    number: offer.number,
    briefing,
    dueAt,
    late: dueAt === null ? null : lateMailOf(offer.number),
  });
  const outcome = acceptOutcomeSchema.safeParse(reply.data);
  if (reply.error || !outcome.success) return null;
  if (outcome.data === 'busy') return reread(door, { message: BUSY, under: { offer: ref } });
  if (outcome.data === 'gone') return reread(door, { message: GONE, under: { offer: ref } });
  const company = missionTerms(offer.number).client.company;
  return reread(door, {
    message: `Contract accepted. ${company} has sent you a briefing.`,
    under: 'contract',
  });
};

/** The board after dropping the current contract, or null when the store could not say what
 *  happened. A form that does not say yes drops nothing: it is asked whether to. */
export const answerDrop = async ({
  form,
  ...door
}: BoardDoor & {
  /** The request body exactly as sent. */
  readonly form: string;
}): Promise<string | null> => {
  const held = await readBoard(door);
  if (held === null) return null;
  if (held.current === null) return pageOf(door, held, { message: NO_CONTRACT, under: 'contract' });
  if (new URLSearchParams(form).get('confirm') !== 'yes') {
    return dropContractPage(missionTerms(held.current));
  }

  const reply = await door.store.drop({
    handle: door.handle,
    number: held.current,
    line: dropLineOf(held.current),
  });
  const outcome = dropOutcomeSchema.safeParse(reply.data);
  if (reply.error || !outcome.success) return null;
  if (outcome.data === 'no_contract')
    return reread(door, { message: NO_CONTRACT, under: 'contract' });
  const company = missionTerms(held.current).client.company;
  return reread(door, {
    message: `Contract dropped. ${company} will not be in touch again.`,
    under: 'contract',
  });
};
