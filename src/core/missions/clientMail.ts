/**
 * A mail to a client's handle: the proof of a job, read by the client and answered at once.
 *
 * SERVER ONLY by discipline, as the terms and the key are. emailit.io's mail handler hands
 * a send addressed to a client handle here instead of delivering it: a client has no inbox,
 * so the mail is read as it is sent and kept nowhere.
 *
 * The client reads the mail by shape, not by format: the first key (`ACCESS-` and three
 * groups of four from the key's alphabet) and the first wallet address (`jsc` and 40 hex),
 * in the subject and then the body, in either case. A body line starting with `>` is the
 * sender quoting someone else, the briefing's own example key among them, so neither is
 * read from one.
 *
 * Opening the sender's contracts checks the password and counts the mail as one of the
 * sender's sends, in one step, so a proof is held to the same hourly limit as any mail.
 * The client looks only at the sender's jobs with itself, accepted or completed (a dropped
 * job is no contract), and answers with the first of these that fits:
 *
 *   - no accepted job here, and the key is not a completed job's: no contract;
 *   - an accepted job, and no key: ask for the key;
 *   - the accepted job's key: completed, paying the wallet when one was named;
 *   - a completed job's key: the job is already closed;
 *   - otherwise: the key opens nothing.
 *
 * A tamper job asks for no key: whatever the mail says, the client reads the job's records box
 * as it stands and completes the job when its records read right, or says they do not. A box
 * that is not up holds no records that read right. A sabotage job asks for none either: the
 * client reads its target and completes the job when the box no longer boots, whoever took it
 * down, or says it is still up. A backdoor job asks for none either: the client reads its target
 * and completes the job when a listener holds the port the briefing named, whoever left it, or
 * says nothing is listening there, the same words for no listener, one on another port and a box
 * that no longer boots. A portforward job asks for none either: the client reads the contract's
 * router, never the machine, and completes the job when the port the briefing named reaches the
 * machine on its own port, whoever forwarded it, or says it does not, the same words for no
 * forward, one to another machine or port, and a router that no longer boots. Once any of them is
 * completed, and nothing else is accepted here, any mail is told the job is closed without the
 * box or the router being read.
 *
 * A file job asks for the file, not a key: the client compares the file the mail carries with the
 * one the server laid on the target, character for character, and answers as for a key, with
 * "file" for "key". The file's name does not matter, the client never reads the box, and a key in
 * the text proves nothing. Every other kind ignores the file a mail carries.
 *
 * A credential job asks for a password that works now: the client reads the first line of the body,
 * outside the quotes, that starts with `password:`, whatever the label's case or the spaces before
 * it, and tests what follows, trimmed and case-sensitive, against root's login on the target as it
 * stands. So a password found and a password set with `passwd` both pay, and one changed since does
 * not. One line is one guess: a mail cannot try a list of words. No line, an empty or wrong password
 * and a target that no longer boots get the same words.
 *
 * A destroy job asks for the company's file gone: the client reads the target as it stands and
 * completes the job once the file's path no longer holds exactly the bytes the server laid, whoever
 * deleted, overwrote or moved it. The same bytes put back count as still there. A target that no
 * longer boots cannot be looked at, so it gets the same words as a file still in place, even if the
 * file went first.
 *
 * A wipe job asks for the records emptied: the client reads the target as it stands and completes
 * the job once the table the briefing describes holds nothing and the two beside it read exactly as
 * they were laid, whoever emptied it. A table with rows left, a file the client cannot read as rows,
 * either table beside it changed in any way, and a target that no longer boots get the same words,
 * and the job stays open, so finishing the wipe then pays.
 *
 * A cleanup job is white-hat work, done for the client's customer, and asks for the intruder's
 * listener and implant both gone from the target: the client reads it as it stands and completes
 * the job once no listener holds the port the briefing named and the implant's path no longer
 * holds exactly the bytes the server laid, the destroy job's rule, whoever did either. Before
 * that it reads whether every machine it let the contractor into still boots, the target and on
 * two hops the edge machine too: one that no longer boots means the help broke what it was meant
 * to mend, and the job can never pay, though it stays open as every miss does. Any listener on the
 * port is a miss, since the client only knows the port answers, and the listener is read before
 * the implant.
 *
 * A lock-them-out job is white-hat work too, and asks that the root password that leaked, and the
 * account the intruder added with it, let nobody in: the client reads the target's `/etc/passwd`
 * as it stands, after the same boot rule, and completes the job once root takes neither the word
 * that leaked nor no word at all, every row stands under a name the customer had, once each, and
 * every one of the customer's own rows reads as it was laid, root's hash aside. Anyone's change
 * counts, and row order is nobody's business. A way still in answers before an account of theirs
 * spoiled, and neither reply says which.
 *
 * An incident-response job is white-hat work on two machines, and asks for the way an intruder
 * came in on the edge machine to be closed, nothing else on that machine changed, and what they
 * did to the machine inside undone. After the same boot rule the client reads the edge: the
 * way in is closed once root takes neither its leaked word nor no word at all, or once the holed
 * package has moved forward, whether or not its service runs. Then every account and package the
 * edge was laid with must read as it did, the fix aside, with no account added. Then the machine
 * inside is read as a cleanup, lock-them-out or restore job's, whichever it borrows. The first of these unfinished answers, and neither edge reply
 * says which way in it was or what else changed.
 *
 * A chain job asks for two steps and pays for both or neither: the client reads the front box and
 * then the target as they stand, and completes the job once a listener holds the port the briefing
 * named on the front box and the target shows the last step done, as a sabotage, destroy or wipe
 * job's target would: no longer booting, its file gone, or its records emptied, whoever did either
 * and in whichever order. The first step unfinished answers: no listener on the front box, one on
 * another port, one on the target instead, and a front box that no longer boots get the
 * listener's words, and with the listener in place an unfinished last step gets that kind's. Either
 * miss keeps the job open.
 *
 * Completing is one step in the store under the handle's lock: a second right mail racing
 * the first finds the job completed and is told it is closed, so a job pays once. A store
 * that failed, or answered a word nobody taught it, has not said what happened, so the door
 * answers nothing rather than a reply that would be a guess.
 */

import { z } from 'zod';
import { EMAILIT_DOMAIN } from '../generation/fixedSites.js';
import type { ContractMail } from '../hireme/contracts.js';
import type { Directory } from '../filesystem/types.js';
import { writeAmount } from '../wallet/amount.js';
import { missionKey } from './missionSecret.js';
import { missionFileContent, missionFilePath, missionPlantContent } from './missionFileItem.js';
import {
  MISSION_ROUTE_DAY,
  chainFinal,
  incidentFinal,
  incidentHoles,
  missionKind,
  missionShape,
  missionStealth,
  missionTopology,
  patchHole,
  type ChainFinal,
  type MissionService,
} from './missionShape.js';
import { recordsLookRight, recordsRestored, recordsWiped } from './missionRecords.js';
import {
  backdoorJob,
  chainJob,
  cleanupJob,
  credentialRole,
  lockoutJob,
  patchJob,
} from './targetRoles.js';
import { parseDpkgVersions, readDpkgStatus } from '../packages/dpkgStatus.js';
import { installedRelease } from '../cve/packageTimeline.js';
import { cleanupPlant } from './cleanupPlant.js';
import { forensicsIntruder } from './forensicsTrail.js';
import { incidentWayIn } from './incidentTrail.js';
import { portforwardJob } from './portforwardJob.js';
import { closeDoorJob } from './closeDoorJob.js';
import { md5 } from '../generation/md5.js';
import { accountIn, passwdFields } from '../sessions/passwdAccount.js';
import { buildMissionFrontBoxFs, buildMissionKeyBoxFs } from '../generation/missionKeyBoxFs.js';
import { missionEssid } from './missionNetwork.js';
import { machineServing } from '../network/machineServing.js';
import { parseForwardRules, readRulesV4 } from '../network/iptablesRules.js';
import { lanSubnetPrefix } from '../network/lanAddress.js';
import { listenerOn } from '../services/pidfile.js';
import { createFsView } from '../filesystem/fsView.js';
import { asAbsPath } from '../types.js';
import { missionTerms, type MissionClient, type MissionTerms } from './missionTerms.js';

type StoreReply = Promise<{ readonly data: unknown; readonly error: unknown }>;

export type ClientMailStore = {
  /** Check the sender's password and count the send, answering with the sender's accepted
   *  and completed jobs and the jobs it just closed for running past their time, their client's
   *  word delivered, or the word that refused it. */
  readonly open: (login: {
    readonly handle: string;
    readonly passwordMd5: string;
    readonly playerKey: string;
  }) => StoreReply;
  /** Close the job numbered `number` as completed, minting `pay` to the wallet when there is
   *  one and delivering the reply: `completed`, `already_done` or `no_contract`. */
  readonly complete: (request: {
    readonly handle: string;
    readonly number: number;
    readonly wallet: string | null;
    readonly pay: number;
    readonly reply: ContractMail;
  }) => StoreReply;
  /** Deliver one of the client's other replies as system mail: `replied`. */
  readonly reply: (request: {
    readonly handle: string;
    readonly reply: ContractMail;
  }) => StoreReply;
  /** Close the job numbered `number` as dropped, paying nothing and delivering the reply:
   *  `dropped` or `no_contract`. */
  readonly drop: (request: {
    readonly handle: string;
    readonly number: number;
    readonly reply: ContractMail;
  }) => StoreReply;
};

/** Whether the machines a job needed rooted read as though nobody was ever in, whether
 *  somebody was seen, or whether they could not be read. */
export type UnseenRead = 'unseen' | 'seen' | 'error';

/** The box a tamper, sabotage, backdoor, infiltrate, credential, destroy, wipe, chain, cleanup or
 *  lock-them-out job is about, a chain or two-hop cleanup or lock-them-out job's front box, or a
 *  portforward or close-the-door job's router, as it stands: up with its tree, not up, or not
 *  readable. */
export type TargetBoxRead =
  | { readonly kind: 'up'; readonly fs: Directory }
  | { readonly kind: 'absent' }
  | { readonly kind: 'error' };

/** What became of the mail: answered by the client, or refused before it was read. */
export type ClientMailAnswer = 'replied' | 'login_failed' | 'throttled' | 'send_limited';

const openedSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('opened'),
    jobs: z.array(z.object({ number: z.number().int(), state: z.enum(['accepted', 'completed']) })),
    late: z.array(z.number().int()),
  }),
  z.object({ outcome: z.enum(['login_failed', 'throttled', 'send_limited']) }),
]);

const completeOutcomeSchema = z.enum(['completed', 'already_done', 'no_contract']);
const dropOutcomeSchema = z.enum(['dropped', 'no_contract']);
const replyOutcomeSchema = z.literal('replied');

/** The key's alphabet has no I, L, O or U; no symbol may run on past the last group. */
const KEY_SHAPE = /\bACCESS(?:-[0-9A-HJKMNP-TV-Z]{4}){3}(?![0-9A-Z])/i;
const WALLET_SHAPE = /\bjsc[0-9a-f]{40}(?![0-9a-f])/i;

const NO_KEY = 'No key, no money. Send the key.';
const NO_FILE = 'No file, no money. Send the file.';
const KEY_RECEIVED = 'Key received.';
const FILE_RECEIVED = 'File received.';
const RECORDS_RECEIVED = 'The records look right.';
const MACHINE_DOWN = 'The machine is down.';
const LISTENING = "We're in.";
const IN_PLACE = "It's in place.";
const THROUGH = "We're through.";
const LOGIN_WORKS = 'That login works.';
const FILE_GONE = "It's gone.";
const RECORDS_GONE = 'The records are gone.';
const SHUT = "It's shut.";
const LOCKED_OUT = "They're locked out.";
const PATCHED = "It's patched.";
const RESTORED = 'The records are back.';
const FOUND_THEM = "That's them.";
const PUT_RIGHT = "They're out, and it's put right.";
const BOTH_DONE = 'Both done.';
/** A white-hat client closes with thanks, not with the black-hat clients' sign-off. */
const THANKS = 'Thank you for the help.';
const PLEASURE = 'Pleasure doing business.';
const TOOK_IT_DOWN = 'You took our machine down. No money.';
const STILL_ON_THE_MACHINE =
  'It has stopped, but it is still on the machine. Still there, no money.';
const NO_WALLET = 'You sent no wallet, so there is nothing to pay. No wallet, no money.';
const RECORDS_WRONG = "Our records don't look right. No change, no money.";
const STILL_UP = 'Their machine is still up. No outage, no money.';
/** One reply for every miss: no listener, one on another port, or a box that no longer boots. */
const nothingListening = (port: number): string =>
  `Nothing is listening on port ${port}. No listener, no money.`;
/** One reply for every miss on a chain job's first step: no listener on the front box, one on
 *  another port, one on the machine inside, or a front box that no longer boots. */
const nothingOnTheEdge = (port: number): string =>
  `Nothing is listening on port ${port} on the edge. No listener, no money.`;
/** Any listener on the port the briefing named, the intruder's or anyone's since. */
const stillAnswers = (port: number): string =>
  `Something still answers on port ${port}. Still there, no money.`;
const notInPlace = (path: string): string =>
  `Our file is not at ${path}. No file in place, no money.`;
/** One reply for every miss: no forward, one to another machine or port, or a router that no
 *  longer boots. */
const noWayIn = (port: number, noun: string): string =>
  `Port ${port} doesn't reach their ${noun}. No way in, no money.`;
/** Any forward that still reaches the machine's service, the one laid or anyone's since. Never
 *  the port: which forward it is, is the job. */
const stillReachable = (noun: string): string =>
  `Their ${noun} still answers from outside. Still open, no money.`;
/** Any forward the customer wants kept that no longer reaches where it did. Never which. */
const NOT_ALL_CLOSED =
  "That's not all you closed. Something they use no longer answers from outside. No money.";
/** Any way still in as the intruder: the word that leaked, an emptied root, or an account the
 *  customer never had. Never which: finding the way in is the job. */
const stillGetsIn = (noun: string): string =>
  `Whoever has that password can still get into their ${noun}. Still open, no money.`;
/** Any of the customer's own accounts that no longer reads as it did. Never which. */
const NOT_ALL_CHANGED =
  "That's not all you changed. One of their own accounts no longer works as it did. No money.";
/** The holed package still on its release or an earlier one, or gone from the manifest. Never
 *  which package: finding the hole is the job. */
const stillHoled = (noun: string): string =>
  `Their ${noun} still runs the release with that hole. Still open, no money.`;
/** Any other package the customer runs no longer on its version, or gone. Never which. */
const notAllMoved = (noun: string): string =>
  `That's not all you moved. Something else on their ${noun} is no longer on the version they run. No money.`;
/** The way an incident-response job's intruder came in, still open. Never which way: reading it
 *  off the logs is the job. */
const STILL_THEIR_WAY_IN = 'They can still get in the way they did. Still open, no money.';
/** Anything else on the edge machine other than as laid. Never what. */
const NOT_ALL_LEFT = "That's not all you changed on the edge machine. No money.";
/** One reply for every miss: no password line, an empty or wrong password, or a target that no
 *  longer boots. */
const loginRefused = (noun: string): string =>
  `That login doesn't open their ${noun}. No login, no money.`;
/** The target row not put back, or no records to read. Never which row: comparing the table with
 *  the backup is the job. */
const STILL_CHANGED = 'Their records still hold the change. Not restored, no money.';
/** Any other row of the table no longer as it was, gone, or added beside the backup's. Never
 *  which: the rows added since the backup are the customer's, and the job keeps them. */
const NOT_ALL_RESTORED =
  "That's not all you changed. Other records on their machine no longer read as they did. No money.";
/** One reply for every miss: the file still in place, or a target that no longer boots. */
const NOT_GONE = "We can't confirm that file is gone. Not gone, no money.";
/** One reply for every miss: rows left, a table beside it touched, or a target that no longer
 *  boots. */
const NOT_WIPED = "That's not what we asked for. Not wiped, no money.";
const WRONG_KEY = 'That key opens nothing of ours.';
/** One reply for every miss: a line missing, a wrong handle, or any address but the one they
 *  came in from. Never which: reading the logs is the job. */
const NOT_THEM = "That's not who broke in. Wrong, no money.";
const WRONG_FILE = "That's not the file we asked for.";
const CLOSED = 'That job is already closed.';
const SEEN = 'They know someone was in. The deal is off.';
const NO_CONTRACT = 'We have no contract with you.';

/** The body without the lines it quotes. */
const unquotedLines = (body: string): readonly string[] =>
  body.split('\n').filter((line) => !line.startsWith('>'));

/** The subject, then the body without the lines it quotes. */
const readableText = (subject: string, body: string): string =>
  [subject, ...unquotedLines(body)].join('\n');

/** What the first line of the body labelled so gives, trimmed, or null for a body with none.
 *  The subject is never read for one: `mail reply` fills it in. */
const labelledLine = (body: string, label: RegExp): string | null => {
  const line = unquotedLines(body).find((candidate) => label.test(candidate));
  return line === undefined ? null : line.replace(label, '').trim();
};

const PASSWORD_LABEL = /^\s*password:/i;
const HANDLE_LABEL = /^\s*handle:/i;
const ADDRESS_LABEL = /^\s*address:/i;

const mailedPassword = (body: string): string | null => labelledLine(body, PASSWORD_LABEL);

/** Whether the mail names who broke in: their handle in any case, and the address they came in
 *  from exactly. The answer is the draw, never the boxes, so a cleared log changes nothing. */
const namesIntruder = (body: string, missionNumber: number, secret: string): boolean => {
  const { handle, origin } = forensicsIntruder(missionNumber, secret);
  return (
    labelledLine(body, HANDLE_LABEL)?.toLowerCase() === handle &&
    labelledLine(body, ADDRESS_LABEL) === origin
  );
};

/** Whether `password` opens the box's root login as it stands. An empty password opens nothing,
 *  whatever the box's root is set to. */
const opensRoot = (fs: Directory, password: string | null): boolean =>
  password !== null && password !== '' && accountIn(fs, 'root')?.hash === md5(password);

const firstMatch = (text: string, shape: RegExp): string | null => shape.exec(text)?.[0] ?? null;

const signed = (line: string, company: string): string =>
  [line, '', `-- ${company}`, ''].join('\n');

const replyAbout = (terms: MissionTerms, line: string): ContractMail => ({
  sender: `${terms.client.handle}@${EMAILIT_DOMAIN}`,
  subject: `Contract: ${terms.targetCompany}`,
  body: signed(line, terms.client.company),
});

const noContractFrom = (client: MissionClient): ContractMail => ({
  sender: `${client.handle}@${EMAILIT_DOMAIN}`,
  subject: 'No contract',
  body: signed(NO_CONTRACT, client.company),
});

type Decision =
  | { readonly kind: 'complete'; readonly number: number }
  | { readonly kind: 'completeFile'; readonly number: number }
  | { readonly kind: 'checkRecords'; readonly number: number }
  | { readonly kind: 'checkDown'; readonly number: number }
  | { readonly kind: 'checkListening'; readonly number: number }
  | { readonly kind: 'checkPlanted'; readonly number: number }
  | { readonly kind: 'checkForward'; readonly number: number }
  | { readonly kind: 'checkLogin'; readonly number: number }
  | { readonly kind: 'checkGone'; readonly number: number }
  | { readonly kind: 'checkWiped'; readonly number: number }
  | { readonly kind: 'checkChain'; readonly number: number }
  | { readonly kind: 'checkCleanup'; readonly number: number }
  | { readonly kind: 'checkClosed'; readonly number: number }
  | { readonly kind: 'checkLockout'; readonly number: number }
  | { readonly kind: 'checkPatch'; readonly number: number }
  | { readonly kind: 'checkRestore'; readonly number: number }
  | { readonly kind: 'checkForensics'; readonly number: number }
  | { readonly kind: 'checkIncident'; readonly number: number }
  | { readonly kind: 'reply'; readonly reply: ContractMail };

/** How the client opens its reply to a job done: the key or the file it was sent, the records it
 *  read, the machine it found down, the listener it found, its own file found in place, the way
 *  in it found open, the login it found working, the company's file it found gone, the records
 *  it found emptied, both steps of a chain job found done, the intruder's implant found gone, the
 *  way in someone opened found shut, the intruder found locked out, the hole found patched, the
 *  changed record found put back, the intruder named, or an intruder found shut out and what they
 *  did put right. */
const RECEIVED: Readonly<Record<Exclude<Decision['kind'], 'reply'>, string>> = {
  complete: KEY_RECEIVED,
  completeFile: FILE_RECEIVED,
  checkRecords: RECORDS_RECEIVED,
  checkDown: MACHINE_DOWN,
  checkListening: LISTENING,
  checkPlanted: IN_PLACE,
  checkForward: THROUGH,
  checkLogin: LOGIN_WORKS,
  checkGone: FILE_GONE,
  checkWiped: RECORDS_GONE,
  checkChain: BOTH_DONE,
  checkCleanup: FILE_GONE,
  checkClosed: SHUT,
  checkLockout: LOCKED_OUT,
  checkPatch: PATCHED,
  checkRestore: RESTORED,
  checkForensics: FOUND_THEM,
  checkIncident: PUT_RIGHT,
};

/** What the client says on a job the mail itself proves: when the mail carries no proof, when it
 *  carries the wrong one, and how it completes on the right one. */
const MAILED_PROOF = {
  key: { none: NO_KEY, wrong: WRONG_KEY, done: 'complete' },
  file: { none: NO_FILE, wrong: WRONG_FILE, done: 'completeFile' },
} as const;

const decide = ({
  client,
  jobs,
  key,
  file,
  secret,
}: {
  readonly client: MissionClient;
  readonly jobs: readonly { readonly number: number; readonly state: string }[];
  readonly key: string | null;
  readonly file: string | null;
  readonly secret: string;
}): Decision => {
  /** Whether the mail carries the proof of the job numbered so: its key on a key job, its file on
   *  a file job. A job the box proves needs nothing from the mail. */
  const proves = (missionNumber: number): boolean => {
    const kind = missionKind(missionNumber);
    if (kind === 'key') return missionKey(missionNumber, secret) === key;
    if (kind === 'file') return missionFileContent(missionNumber, secret) === file;
    return true;
  };
  const withClient = jobs.filter((job) => missionTerms(job.number).client.handle === client.handle);
  const accepted = withClient.find((job) => job.state === 'accepted');
  const closed = withClient.find((job) => job.state === 'completed' && proves(job.number));
  const reply = (missionNumber: number, line: string): Decision => ({
    kind: 'reply',
    reply: replyAbout(missionTerms(missionNumber), line),
  });

  if (accepted === undefined) {
    return closed === undefined
      ? { kind: 'reply', reply: noContractFrom(client) }
      : reply(closed.number, CLOSED);
  }
  const acceptedKind = missionKind(accepted.number);
  if (acceptedKind === 'tamper') return { kind: 'checkRecords', number: accepted.number };
  if (acceptedKind === 'sabotage') return { kind: 'checkDown', number: accepted.number };
  if (acceptedKind === 'backdoor') return { kind: 'checkListening', number: accepted.number };
  if (acceptedKind === 'infiltrate') return { kind: 'checkPlanted', number: accepted.number };
  if (acceptedKind === 'portforward') return { kind: 'checkForward', number: accepted.number };
  if (acceptedKind === 'credential') return { kind: 'checkLogin', number: accepted.number };
  if (acceptedKind === 'destroy') return { kind: 'checkGone', number: accepted.number };
  if (acceptedKind === 'wipe') return { kind: 'checkWiped', number: accepted.number };
  if (acceptedKind === 'chain') return { kind: 'checkChain', number: accepted.number };
  if (acceptedKind === 'cleanup') return { kind: 'checkCleanup', number: accepted.number };
  if (acceptedKind === 'closedoor') return { kind: 'checkClosed', number: accepted.number };
  if (acceptedKind === 'lockout') return { kind: 'checkLockout', number: accepted.number };
  if (acceptedKind === 'patch') return { kind: 'checkPatch', number: accepted.number };
  if (acceptedKind === 'restore') return { kind: 'checkRestore', number: accepted.number };
  if (acceptedKind === 'forensics') return { kind: 'checkForensics', number: accepted.number };
  if (acceptedKind === 'incident') return { kind: 'checkIncident', number: accepted.number };
  const said = MAILED_PROOF[acceptedKind];
  if ((acceptedKind === 'file' ? file : key) === null) return reply(accepted.number, said.none);
  if (proves(accepted.number)) return { kind: said.done, number: accepted.number };
  if (closed !== undefined) return reply(closed.number, CLOSED);
  return reply(accepted.number, said.wrong);
};

/** Whether the router sends the port the client named to the machine it wants reached, on the
 *  machine's own port. The router's routing decides, not the file's text: a port the router
 *  itself answers on reaches the router, whatever a forward says. */
const reachesMachine = (routerFs: Directory, missionNumber: number): boolean => {
  const { machine, publicPort } = portforwardJob(missionNumber);
  const served = machineServing({ routerFs, port: publicPort });
  const machineIp = `${lanSubnetPrefix(missionEssid(missionNumber))}.${missionTopology(missionNumber).keyBoxOctet}`;
  return (
    served.kind === 'forward' &&
    served.internalIp === machineIp &&
    served.internalPort === machine.insidePort
  );
};

/** What the client says of a close-the-door job's router that is not yet right: some public port
 *  still reaches the machine's service, through the forward laid or anyone's since, or a forward
 *  the customer wants kept no longer reaches where it did. Null once the one is shut and the rest
 *  stand. The router's routing decides, as on a portforward job: a forward moved elsewhere or a
 *  router listener answering on the port first shuts it, and a router `deny` stops no forward. */
const closeDoorMiss = (routerFs: Directory, missionNumber: number): string | null => {
  const { machine, publicPort } = closeDoorJob(missionNumber);
  const { forwards, keyBox } = missionShape(missionNumber);
  const subnet = lanSubnetPrefix(missionEssid(missionNumber));
  const reaches = (port: number, internalIp: string, internalPort: number): boolean => {
    const served = machineServing({ routerFs, port });
    return (
      served.kind === 'forward' &&
      served.internalIp === internalIp &&
      served.internalPort === internalPort
    );
  };
  const machineIp = `${subnet}.${keyBox.octet}`;
  const open = parseForwardRules(readRulesV4(routerFs)).some(({ publicPort: port }) =>
    reaches(port, machineIp, machine.insidePort),
  );
  if (open) return stillReachable(machine.noun);
  const kept = forwards.filter((forward) => forward.publicPort !== publicPort);
  const allKept = kept.every((forward) =>
    reaches(forward.publicPort, `${subnet}.${forward.boxOctet}`, forward.internalPort),
  );
  return allKept ? null : NOT_ALL_CLOSED;
};

type PasswdRow = ReturnType<typeof passwdFields>[number];

/** Whether any row stands under a name not among the `laid` rows, or twice under one. */
const hasStrangeRow = (laid: readonly PasswdRow[], rows: readonly PasswdRow[]): boolean => {
  const laidNames = new Set(laid.map(([name]) => name));
  const names = rows.map(([name]) => name);
  return names.some((name, index) => !laidNames.has(name) || names.indexOf(name) !== index);
};

/** Whether every one of the `laid` rows, matched by name, still reads as it did, in any order:
 *  root's hash aside where it is free to change. */
const rowsAsLaid = (
  laid: readonly PasswdRow[],
  rows: readonly PasswdRow[],
  rootHash: 'free' | 'kept',
): boolean =>
  laid.every((laidRow) => {
    const now = rows.find(([name]) => name === laidRow[0]);
    if (now === undefined || now.length !== laidRow.length) return false;
    return laidRow.every(
      (field, index) =>
        (rootHash === 'free' && laidRow[0] === 'root' && index === 1) || now[index] === field,
    );
  });

/** Whether root can still be logged in to as `laidHash` says, or with no word at all. */
const rootStillOpens = (rows: readonly PasswdRow[], laidHash: string): boolean => {
  const rootHash = rows.find(([name]) => name === 'root')?.[1];
  return rootHash === laidHash || rootHash === '';
};

/** What the client says of a lock-them-out target not yet locked: still open while root takes the
 *  word that leaked or no word at all, or while any row stands under a name the customer never
 *  had or a second row under one of theirs; then, the customer's own rows matched by name, any
 *  gone or reading other than laid, root's hash aside. Null once locked, whoever did it. Row order
 *  is nobody's business. */
const lockoutMiss = (missionNumber: number, fs: Directory): string | null => {
  const { role, account } = lockoutJob(missionNumber);
  const theirs = passwdFields(buildMissionKeyBoxFs(missionNumber)).filter(
    ([name]) => name !== account,
  );
  const rows = passwdFields(fs);
  const leakedHash = missionShape(missionNumber).keyBox.rootHash;
  if (hasStrangeRow(theirs, rows) || rootStillOpens(rows, leakedHash)) {
    return stillGetsIn(role.noun);
  }
  return rowsAsLaid(theirs, rows, 'free') ? null : NOT_ALL_CHANGED;
};

/** Whether the box still has `hole`: the package has no row, or sits on its laid release or an
 *  earlier one, a version read as every reader of a box's exposure reads it (the newest release at
 *  or below it).
 *
 *  Resolved on the route day: the hole's next release is on the timeline by then, so a later day
 *  gives every version the same answer, and the check needs no clock. */
const stillHasHole = (hole: MissionService, fs: Directory): boolean => {
  const now = parseDpkgVersions(readDpkgStatus(fs)).get(hole.package);
  const releaseOf = (version: string) =>
    installedRelease(hole.package, version, MISSION_ROUTE_DAY)?.index ?? -1;
  return now === undefined || releaseOf(now) <= releaseOf(hole.version);
};

/** Whether every package `laid` on a box is still on its version, `moved` aside. A package
 *  installed since is the customer's business. */
const packagesAsLaid = (laid: Directory, fs: Directory, moved: string | null): boolean => {
  const now = parseDpkgVersions(readDpkgStatus(fs));
  return [...parseDpkgVersions(readDpkgStatus(laid))].every(
    ([pkg, version]) => pkg === moved || now.get(pkg) === version,
  );
};

/** What the client says of a patch-it target not yet right: still open while it has its hole; then
 *  any other package the box was laid with gone or on another version. Null once patched, whoever
 *  did it. */
const patchMiss = (missionNumber: number, fs: Directory): string | null => {
  const { noun } = patchJob(missionNumber).role;
  const hole = patchHole(missionNumber);
  if (stillHasHole(hole, fs)) return stillHoled(noun);
  return packagesAsLaid(buildMissionKeyBoxFs(missionNumber), fs, hole.package)
    ? null
    : notAllMoved(noun);
};

/** What the client says of an incident-response job's edge machine not yet right: the way the
 *  intruder came in still open, root's leaked word or the hole; then anything else on it other
 *  than as laid, an account or a package, or an account added. Null once that way alone is closed,
 *  whoever did it. */
const edgeMiss = (missionNumber: number, fs: Directory, secret: string): string | null => {
  const laid = buildMissionFrontBoxFs(missionNumber);
  const laidRows = passwdFields(laid);
  const rows = passwdFields(fs);
  const wayIn = incidentWayIn(missionNumber, secret);
  const hole = incidentHoles().find((candidate) => candidate.package === wayIn);
  const open =
    hole === undefined
      ? rootStillOpens(rows, missionShape(missionNumber).frontBox?.rootHash ?? '')
      : stillHasHole(hole, fs);
  if (open) return STILL_THEIR_WAY_IN;
  const asLaid =
    !hasStrangeRow(laidRows, rows) &&
    rowsAsLaid(laidRows, rows, hole === undefined ? 'free' : 'kept') &&
    packagesAsLaid(laid, fs, hole?.package ?? null);
  return asLaid ? null : NOT_ALL_LEFT;
};

/** Whether the box holds exactly `content` at the job's file path. */
const holdsAtFilePath = (fs: Directory, missionNumber: number, content: string): boolean => {
  const read = createFsView(fs, { userType: 'root' }).read(
    asAbsPath(missionFilePath(missionNumber)),
  );
  return read.ok && read.content === content;
};

/** The step each job read off its target asks, as a chain job's last step names it. */
const STEP_CHECKED = {
  checkDown: 'sabotage',
  checkGone: 'destroy',
  checkWiped: 'wipe',
} as const satisfies Partial<Record<Decision['kind'], ChainFinal>>;

/** What the client says of a target that does not yet show the step `kind` asks of it, a sabotage,
 *  destroy or wipe job's or a chain job's last: still up, its file still there, or its records
 *  not emptied. Null once the step is done, and anyone's doing counts. The target always stands at
 *  its address, so a box that is not up is one that no longer boots: down, and a box nobody can
 *  look into for a file or records. */
const stepMiss = (
  kind: ChainFinal,
  missionNumber: number,
  box: Exclude<TargetBoxRead, { readonly kind: 'error' }>,
  secret: string,
): string | null => {
  if (kind === 'sabotage') return box.kind === 'up' ? STILL_UP : null;
  if (kind === 'destroy') {
    const theirs = missionFileContent(missionNumber, secret);
    return box.kind === 'absent' || holdsAtFilePath(box.fs, missionNumber, theirs)
      ? NOT_GONE
      : null;
  }
  return box.kind === 'absent' || !recordsWiped(missionNumber, box.fs) ? NOT_WIPED : null;
};

/** What the client says of a cleanup target that is not yet clean: something still answers on the
 *  port, or the implant is still where it was laid. Null once both are gone, whoever did it. */
const cleanupMiss = (missionNumber: number, fs: Directory, secret: string): string | null => {
  const { port } = cleanupJob(missionNumber);
  if (listenerOn(fs, port) !== null) return stillAnswers(port);
  const { implant } = cleanupPlant(missionNumber, secret);
  const read = createFsView(fs, { userType: 'root' }).read(asAbsPath(implant.path));
  return read.ok && read.content === implant.content ? STILL_ON_THE_MACHINE : null;
};

/** What the client says of a restore target not yet right: the intruder's change still there, then
 *  any other record reading other than it did. Null once it is put back, whoever did it. */
const restoreMiss = (missionNumber: number, fs: Directory): string | null => {
  const reading = recordsRestored(missionNumber, fs);
  if (reading === 'restored') return null;
  return reading === 'stillChanged' ? STILL_CHANGED : NOT_ALL_RESTORED;
};

/** What the client says of an incident-response job's machine inside while the damage done to it
 *  stands, in the words of the kind it borrows. Null once it is undone, whoever did it. */
const insideMiss = (missionNumber: number, fs: Directory, secret: string): string | null => {
  const final = incidentFinal(missionNumber);
  if (final === 'lockout') return lockoutMiss(missionNumber, fs);
  if (final === 'restore') return restoreMiss(missionNumber, fs);
  return cleanupMiss(missionNumber, fs, secret);
};

const sendReply = async (
  store: ClientMailStore,
  handle: string,
  reply: ContractMail,
): Promise<ClientMailAnswer | null> => {
  const answer = await store.reply({ handle, reply });
  return answer.error || !replyOutcomeSchema.safeParse(answer.data).success ? null : 'replied';
};

/** Read a mail sent to `client` and answer it, or null when the store could not say what
 *  happened. */
export const answerClientMail = async ({
  login,
  client,
  subject,
  body,
  file,
  secret,
  store,
  readTargetBox,
  readRouter,
  readFrontBox,
  readUnseen,
}: {
  readonly login: {
    readonly handle: string;
    readonly passwordMd5: string;
    readonly playerKey: string;
  };
  readonly client: MissionClient;
  readonly subject: string;
  readonly body: string;
  /** The content of the file the mail carries, or null for a mail carrying none. */
  readonly file: string | null;
  /** The deployment's mission secret, already checked present. */
  readonly secret: string;
  readonly store: ClientMailStore;
  /** The box the tamper, sabotage, backdoor, infiltrate, credential, destroy, wipe, chain,
   *  cleanup, lock-them-out, patch-it, restore, forensics or incident-response job numbered so
   *  is about, as it stands now. */
  readonly readTargetBox: (missionNumber: number) => Promise<TargetBoxRead>;
  /** The router of the portforward job numbered so, as it stands now. */
  readonly readRouter: (missionNumber: number) => Promise<TargetBoxRead>;
  /** The front box of the chain job, or the two-hop white-hat job, numbered so, as it stands
   *  now. */
  readonly readFrontBox: (missionNumber: number) => Promise<TargetBoxRead>;
  /** Whether the logs of every machine the job numbered so needed rooted read as they were
   *  born. Asked only of a job that must be done unseen, once it would otherwise pay. */
  readonly readUnseen: (missionNumber: number) => Promise<UnseenRead>;
}): Promise<ClientMailAnswer | null> => {
  const opened = await store.open(login);
  const read = openedSchema.safeParse(opened.data);
  if (opened.error || !read.success) return null;
  if (read.data.outcome !== 'opened') return read.data.outcome;
  // A job that ran past its time is answered by the word the store landed as it closed it.
  const ranLate = read.data.late.some(
    (missionNumber) => missionTerms(missionNumber).client.handle === client.handle,
  );
  if (ranLate) return 'replied';

  const text = readableText(subject, body);
  const key = firstMatch(text, KEY_SHAPE)?.toUpperCase() ?? null;
  const decision = decide({ client, jobs: read.data.jobs, key, file, secret });
  if (decision.kind === 'reply') return sendReply(store, login.handle, decision.reply);

  const terms = missionTerms(decision.number);
  if (decision.kind === 'checkRecords') {
    const box = await readTargetBox(decision.number);
    if (box.kind === 'error') return null;
    if (box.kind === 'absent' || !recordsLookRight(decision.number, box.fs)) {
      return sendReply(store, login.handle, replyAbout(terms, RECORDS_WRONG));
    }
  }
  if (
    decision.kind === 'checkDown' ||
    decision.kind === 'checkGone' ||
    decision.kind === 'checkWiped'
  ) {
    const box = await readTargetBox(decision.number);
    if (box.kind === 'error') return null;
    const miss = stepMiss(STEP_CHECKED[decision.kind], decision.number, box, secret);
    if (miss !== null) return sendReply(store, login.handle, replyAbout(terms, miss));
  }
  if (decision.kind === 'checkListening') {
    const box = await readTargetBox(decision.number);
    if (box.kind === 'error') return null;
    const { port } = backdoorJob(decision.number);
    // Anyone's listener counts, as anyone's brick does on a sabotage job: the client wants a
    // way in, not to know who left it.
    if (box.kind === 'absent' || listenerOn(box.fs, port) === null) {
      return sendReply(store, login.handle, replyAbout(terms, nothingListening(port)));
    }
  }
  if (decision.kind === 'checkPlanted') {
    const box = await readTargetBox(decision.number);
    if (box.kind === 'error') return null;
    const path = missionFilePath(decision.number);
    // Anyone's placing counts, as anyone's listener does on a backdoor job: the client wants
    // its file there, not to know who put it there.
    const ours = missionPlantContent(decision.number, secret);
    if (box.kind === 'absent' || !holdsAtFilePath(box.fs, decision.number, ours)) {
      return sendReply(store, login.handle, replyAbout(terms, notInPlace(path)));
    }
  }
  if (decision.kind === 'checkForward') {
    const router = await readRouter(decision.number);
    if (router.kind === 'error') return null;
    // Anyone's forward counts, as anyone's listener does on a backdoor job. A router that no
    // longer boots reaches nothing, so a bricked router loses the job for good.
    if (router.kind === 'absent' || !reachesMachine(router.fs, decision.number)) {
      const { machine, publicPort } = portforwardJob(decision.number);
      return sendReply(store, login.handle, replyAbout(terms, noWayIn(publicPort, machine.noun)));
    }
  }
  if (decision.kind === 'checkLogin') {
    const box = await readTargetBox(decision.number);
    if (box.kind === 'error') return null;
    if (box.kind === 'absent' || !opensRoot(box.fs, mailedPassword(body))) {
      const { noun } = credentialRole(decision.number);
      return sendReply(store, login.handle, replyAbout(terms, loginRefused(noun)));
    }
  }
  if (decision.kind === 'checkChain') {
    // The first unfinished step answers, the listener before the outage. Both are read as they
    // stand on every mail, so the steps can be done in either order, and anyone's counts.
    const front = await readFrontBox(decision.number);
    if (front.kind === 'error') return null;
    const { port } = chainJob(decision.number);
    // A bricked front box holds no listener, so it loses the job for good.
    if (front.kind === 'absent' || listenerOn(front.fs, port) === null) {
      return sendReply(store, login.handle, replyAbout(terms, nothingOnTheEdge(port)));
    }
    const box = await readTargetBox(decision.number);
    if (box.kind === 'error') return null;
    const miss = stepMiss(chainFinal(decision.number), decision.number, box, secret);
    if (miss !== null) return sendReply(store, login.handle, replyAbout(terms, miss));
  }
  if (decision.kind === 'checkCleanup') {
    const box = await readTargetBox(decision.number);
    if (box.kind === 'error') return null;
    const front =
      missionTopology(decision.number).frontBoxOctet === null
        ? null
        : await readFrontBox(decision.number);
    if (front?.kind === 'error') return null;
    if (box.kind === 'absent' || front?.kind === 'absent') {
      return sendReply(store, login.handle, replyAbout(terms, TOOK_IT_DOWN));
    }
    const miss = cleanupMiss(decision.number, box.fs, secret);
    if (miss !== null) return sendReply(store, login.handle, replyAbout(terms, miss));
  }
  if (decision.kind === 'checkLockout') {
    const box = await readTargetBox(decision.number);
    if (box.kind === 'error') return null;
    const front =
      missionTopology(decision.number).frontBoxOctet === null
        ? null
        : await readFrontBox(decision.number);
    if (front?.kind === 'error') return null;
    if (box.kind === 'absent' || front?.kind === 'absent') {
      return sendReply(store, login.handle, replyAbout(terms, TOOK_IT_DOWN));
    }
    const miss = lockoutMiss(decision.number, box.fs);
    if (miss !== null) return sendReply(store, login.handle, replyAbout(terms, miss));
  }
  if (decision.kind === 'checkPatch') {
    const box = await readTargetBox(decision.number);
    if (box.kind === 'error') return null;
    const front =
      missionTopology(decision.number).frontBoxOctet === null
        ? null
        : await readFrontBox(decision.number);
    if (front?.kind === 'error') return null;
    if (box.kind === 'absent' || front?.kind === 'absent') {
      return sendReply(store, login.handle, replyAbout(terms, TOOK_IT_DOWN));
    }
    const miss = patchMiss(decision.number, box.fs);
    if (miss !== null) return sendReply(store, login.handle, replyAbout(terms, miss));
  }
  if (decision.kind === 'checkRestore') {
    const box = await readTargetBox(decision.number);
    if (box.kind === 'error') return null;
    const front =
      missionTopology(decision.number).frontBoxOctet === null
        ? null
        : await readFrontBox(decision.number);
    if (front?.kind === 'error') return null;
    if (box.kind === 'absent' || front?.kind === 'absent') {
      return sendReply(store, login.handle, replyAbout(terms, TOOK_IT_DOWN));
    }
    const miss = restoreMiss(decision.number, box.fs);
    if (miss !== null) return sendReply(store, login.handle, replyAbout(terms, miss));
  }
  if (decision.kind === 'checkForensics') {
    const box = await readTargetBox(decision.number);
    if (box.kind === 'error') return null;
    const front =
      missionTopology(decision.number).frontBoxOctet === null
        ? null
        : await readFrontBox(decision.number);
    if (front?.kind === 'error') return null;
    if (box.kind === 'absent' || front?.kind === 'absent') {
      return sendReply(store, login.handle, replyAbout(terms, TOOK_IT_DOWN));
    }
    if (!namesIntruder(body, decision.number, secret)) {
      return sendReply(store, login.handle, replyAbout(terms, NOT_THEM));
    }
  }
  if (decision.kind === 'checkIncident') {
    const front = await readFrontBox(decision.number);
    if (front.kind === 'error') return null;
    const box = await readTargetBox(decision.number);
    if (box.kind === 'error') return null;
    if (box.kind === 'absent' || front.kind === 'absent') {
      return sendReply(store, login.handle, replyAbout(terms, TOOK_IT_DOWN));
    }
    // Both machines are read as they stand on every mail, so the two can be put right in either
    // order, and anyone's work counts.
    const miss =
      edgeMiss(decision.number, front.fs, secret) ?? insideMiss(decision.number, box.fs, secret);
    if (miss !== null) return sendReply(store, login.handle, replyAbout(terms, miss));
  }
  if (decision.kind === 'checkClosed') {
    const router = await readRouter(decision.number);
    if (router.kind === 'error') return null;
    // A router that no longer boots is help that broke what it was meant to mend, whoever did it.
    if (router.kind === 'absent') {
      return sendReply(store, login.handle, replyAbout(terms, TOOK_IT_DOWN));
    }
    const miss = closeDoorMiss(router.fs, decision.number);
    if (miss !== null) return sendReply(store, login.handle, replyAbout(terms, miss));
  }
  // The job is done; on one that had to be done unseen, the client now looks for whoever did
  // it. One look: anybody's line, a log gone, or a machine down, and the deal is off for good.
  if (missionStealth(decision.number)) {
    const unseen = await readUnseen(decision.number);
    if (unseen === 'error') return null;
    if (unseen === 'seen') {
      const dropped = await store.drop({
        handle: login.handle,
        number: decision.number,
        reply: replyAbout(terms, SEEN),
      });
      const dropOutcome = dropOutcomeSchema.safeParse(dropped.data);
      if (dropped.error || !dropOutcome.success) return null;
      if (dropOutcome.data === 'dropped') return 'replied';
      return sendReply(store, login.handle, noContractFrom(client));
    }
  }
  const received = RECEIVED[decision.kind];
  const signOff =
    terms.job === 'cleanup' ||
    terms.job === 'closedoor' ||
    terms.job === 'lockout' ||
    terms.job === 'patch' ||
    terms.job === 'restore' ||
    terms.job === 'forensics' ||
    terms.job === 'incident'
      ? THANKS
      : PLEASURE;
  const wallet = firstMatch(text, WALLET_SHAPE)?.toLowerCase() ?? null;
  const completed = await store.complete({
    handle: login.handle,
    number: decision.number,
    wallet,
    pay: terms.pay,
    reply: replyAbout(
      terms,
      wallet === null
        ? `${received} ${NO_WALLET}`
        : `${received} ${writeAmount(terms.pay)} sent to ${wallet}. ${signOff}`,
    ),
  });
  const outcome = completeOutcomeSchema.safeParse(completed.data);
  if (completed.error || !outcome.success) return null;
  if (outcome.data === 'completed') return 'replied';
  if (outcome.data === 'already_done') {
    return sendReply(store, login.handle, replyAbout(terms, CLOSED));
  }
  return sendReply(store, login.handle, noContractFrom(client));
};
