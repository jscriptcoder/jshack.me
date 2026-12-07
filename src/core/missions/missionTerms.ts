/**
 * A contract's terms — who is hiring, against whom, why, what the key opens and what it
 * pays — a pure function of its number, as the network's shape is.
 *
 * SERVER ONLY by discipline: the offers, the briefing and the client handles are the
 * server's prose and never ship in the bundle. Only the server's fetch handler, emailit's
 * sign-up and `scripts/` import this module.
 *
 * The terms are drawn on a stream of their own, so adding a pool here never shifts the
 * network a number generates. The target company is the one exception: it is named after
 * the shape's stem, so a briefing against "Halden Logistics" leads to `halden-gw` and
 * `halden-files`, and the company and the hostnames read as one business.
 *
 * A client writes from a throwaway emailit.io handle of its own. Every handle in the pool
 * is reserved from sign-up, so no player can register as a client, and each fits the
 * handle alphabet, since the proof of a job is mailed to it and `mail` sends only to a
 * valid handle.
 */

import { createPrng } from '../generation/prng.js';
import {
  chainFinal,
  incidentFinal,
  missionDeadlineHours,
  missionKind,
  missionStealth,
  missionTopology,
  type ChainFinal,
  type IncidentFinal,
} from './missionShape.js';
import {
  backdoorJob,
  chainJob,
  cleanupJob,
  credentialRole,
  forensicsJob,
  lockoutJob,
  patchJob,
  sabotageRole,
} from './targetRoles.js';
import { missionFileItem } from './missionFileItem.js';
import { portforwardJob } from './portforwardJob.js';
import { closeDoorJob } from './closeDoorJob.js';
import {
  missionAction,
  missionSetting,
  type RecordAction,
  type RecordSetting,
} from './missionRecords.js';

export type MissionClient = {
  readonly company: string;
  readonly handle: string;
};

/** What every contract's terms say, whatever the job. */
type CommonTerms = {
  readonly client: MissionClient;
  /** The company owning the network, named after the stem its boxes carry. */
  readonly targetCompany: string;
  /** The kind of job, as an offer names it. */
  readonly kind: string;
  /** One line of why the client wants it. */
  readonly pitch: string;
  /** In JSC, a multiple of 50. */
  readonly pay: number;
};

/** A key job's terms name what the key opens; the other kinds' promise no key at all. The
 *  record a tamper job asks changed or gone is drawn with its records, and the file a file job
 *  asks brought back with its item, not here. */
export type MissionTerms =
  | ({ readonly job: 'key' } & CommonTerms & {
        /** What the key gives its holder, as the briefing names it. */
        readonly keyOpens: string;
      })
  | ({ readonly job: 'tamper' } & CommonTerms)
  | ({ readonly job: 'sabotage' } & CommonTerms)
  | ({ readonly job: 'file' } & CommonTerms)
  | ({ readonly job: 'backdoor' } & CommonTerms)
  | ({ readonly job: 'infiltrate' } & CommonTerms)
  | ({ readonly job: 'portforward' } & CommonTerms)
  | ({ readonly job: 'credential' } & CommonTerms)
  | ({ readonly job: 'destroy' } & CommonTerms)
  | ({ readonly job: 'wipe' } & CommonTerms)
  | ({ readonly job: 'chain' } & CommonTerms)
  | ({ readonly job: 'cleanup' } & CommonTerms)
  | ({ readonly job: 'closedoor' } & CommonTerms)
  | ({ readonly job: 'lockout' } & CommonTerms)
  | ({ readonly job: 'patch' } & CommonTerms)
  | ({ readonly job: 'restore' } & CommonTerms)
  | ({ readonly job: 'forensics' } & CommonTerms)
  | ({ readonly job: 'incident' } & CommonTerms);

const CLIENTS: readonly MissionClient[] = [
  { company: 'Copper Systems', handle: 'copper-ops' },
  { company: 'Bellwether Group', handle: 'bellwether-desk' },
  { company: 'Ashgrove Capital', handle: 'ashgrove-it' },
  { company: 'Greyline Consulting', handle: 'greyline-jobs' },
  { company: 'Marlowe Freight', handle: 'marlowe-ops' },
  { company: 'Orchard Labs', handle: 'orchard-sec' },
  { company: 'Redfern Media', handle: 'redfern-contracts' },
  { company: 'Saltmarsh Energy', handle: 'saltmarsh-it' },
  { company: 'Wexley Partners', handle: 'wexley-desk' },
  { company: 'Pinecrest Health', handle: 'pinecrest-it' },
];

/** Every client handle, for emailit.io to keep from sign-up. */
export const CLIENT_HANDLES: readonly string[] = CLIENTS.map((client) => client.handle);

/** The client writing from this handle, or null for a handle no client holds. */
export const clientByHandle = (handle: string): MissionClient | null =>
  CLIENTS.find((client) => client.handle === handle) ?? null;

/** What a target company does, after its stem: "Halden Logistics". */
const TARGET_TRADES: readonly string[] = [
  'Logistics',
  'Holdings',
  'Records',
  'Analytics',
  'Medical',
  'Engineering',
  'Insurance',
  'Telecom',
];

/** The same mechanics in two moral lights: black-hat (a rival has it) and grey (it is
 *  ours, or near enough, and we cannot get at it). */
const PITCHES: readonly string[] = [
  'A rival is sitting on something of ours. We want the key to it.',
  'They outbid us on a contract they cannot deliver. We would like to see their books.',
  'A competitor is about to undercut us. We need to know by how much.',
  'Our admin quit and took the only copy. The box is theirs now, the data is not.',
  'We sold the company and kept the obligations. The new owners stopped answering.',
  'An old supplier holds our records hostage over an invoice we already paid.',
];

const KEY_OPENS: readonly string[] = [
  'the billing API',
  'the payroll export',
  'the backup vault',
  'the customer records',
  'the source repository',
  'the admin console',
];

/** What each template's job is, and what it pays, in JSC quoted to the nearest 50 as a
 *  freelance quote is. A key kept behind a second box is harder work, so the board names it
 *  and its pay starts where a single-hop job's tops out. */
const SINGLE_HOP = { kind: 'retrieve an access key', minPay: 500, maxPay: 2000 } as const;
const TWO_HOP = { kind: 'retrieve an internal access key', minPay: 2000, maxPay: 4000 } as const;

/** What a tamper job pays: a record changed is a riskier ask than a key fetched, so it pays
 *  more on either hop count, and a record behind a second box starts where a single-hop one
 *  tops out. A record asked gone pays as one asked changed: the work and the check are as
 *  strict. */
const TAMPER_PAY = {
  singleHop: { minPay: 1000, maxPay: 2500 },
  twoHop: { minPay: 2500, maxPay: 5000 },
} as const;

/** What a setting's target is called after its stem ("Halden Academy"), what the board calls
 *  its records, why a client wants one changed or gone, in the same two moral lights as a key
 *  job's, and why a client wants every one of them gone. A setting that asks nothing gone has no
 *  erase pitches. */
type SettingTerms = {
  readonly institution: string;
  readonly noun: string;
  readonly pitches: Readonly<Record<RecordAction, readonly string[]>>;
  readonly wipePitches: readonly string[];
  readonly restorePitches: readonly string[];
};

const SETTING_TERMS: Readonly<Record<RecordSetting, SettingTerms>> = {
  school: {
    institution: 'Academy',
    noun: 'school',
    pitches: {
      change: [
        'A scholarship hangs on one grade. Our client would like it to hang the other way.',
        'A parent is paying well for a report card that reads better than the truth.',
        'One failing grade keeps our client off the team. It should not be failing.',
        'An admissions offer depends on a transcript that is one grade short.',
        'A teacher marked our client down out of spite. We are correcting that.',
        'The grade was entered wrong and the school will not fix it. We will.',
      ],
      erase: [
        'One failing grade stands between our client and graduation. It should not be there.',
        'A failed exam our client never sat is on their record. We want it gone.',
        'Our client needs a clean transcript by the end of the month. One line has to go.',
        'A failing mark is costing our client a place on the course. Make it disappear.',
      ],
    },
    wipePitches: [
      'An inspection next week will find what the school did to its marks. Leave nothing to find.',
      'Our client wants the school to lose a whole term of marks and have to start again.',
      'A grading scandal is about to break, and the proof is in their gradebook. Empty it.',
    ],
    restorePitches: [
      "Our customer's gradebook was broken into, and one mark no longer reads as the teacher gave it. They want it put back.",
      'Our customer found a grade on their system that nobody at the school entered. They need the real one back before reports go out.',
      "Our customer's records give a student a mark no teacher there gave. They want the record to say what it said before.",
    ],
  },
  police: {
    institution: 'Police Dept',
    noun: 'police',
    pitches: {
      change: [
        'Our client cannot cross a border with a warrant hanging over them. Close it.',
        'The warrant was served months ago and nobody updated the file. We will.',
        'A job offer depends on a background check coming back clean.',
        'Our client settled the matter in court. The police records never heard.',
      ],
      erase: [
        'An old warrant keeps turning up at traffic stops. Our client wants it gone for good.',
        'The warrant names the wrong person, and the department will not admit it.',
        'Our client is moving abroad next week. That warrant cannot follow them.',
      ],
    },
    wipePitches: [
      "Half the names on their list are our client's people. Take the whole list away.",
      'A raid is planned for the end of the month. Without their list, it does not happen.',
      'Our client wants the department to spend a year rebuilding its list from paper.',
    ],
    restorePitches: [
      "Our customer's warrant records were tampered with from outside. They want the one that was changed put back.",
      "One warrant on our customer's system no longer reads as their officers left it. They need it as it was before the break-in.",
      "Our customer's warrant list no longer matches their paper files. One record was changed, and they want it restored.",
    ],
  },
  payroll: {
    institution: 'Holdings',
    noun: 'payroll',
    pitches: {
      change: [
        'Our client was promised a raise in writing. The payroll never got the memo.',
        'A mortgage application needs a bigger salary than our client is paid.',
        'Our client does twice the work of the person beside them, for less. Fix the number.',
        'A bonus was agreed and quietly forgotten. Put it in the salary.',
      ],
      erase: [],
    },
    wipePitches: [
      'Payday is on Friday. Our client wants nobody at that company to be paid.',
      'A takeover goes through cheaper if their staff walk out over missing wages.',
      'The salaries on file prove what the owners have been hiding. Make them disappear.',
    ],
    restorePitches: [
      "Our customer's books show a salary nobody in their office set. They want it back to what they agreed.",
      "One salary on our customer's books is not the figure they agreed. They need the real one back before payday.",
      "Our customer's accounts will not reconcile, because one salary was changed from outside. They want it put right.",
    ],
  },
  dmv: {
    institution: 'Motor Registry',
    noun: 'motor registry',
    pitches: {
      change: [
        'One more set of points and our client loses their licence. Bring them to zero.',
        'Our client drives for a living, and the points on their licence are costing work.',
        'An insurance renewal is due, and the premium follows the points.',
      ],
      erase: [
        'Our client was never behind the wheel that day. The offence should not be on record.',
        'A delivery job needs a clean licence by Monday. One offence has to go.',
        'The camera caught the wrong car. Our client wants the offence gone.',
      ],
    },
    wipePitches: [
      "Our client's drivers carry more points than the law allows. Clear every driver at once.",
      'A rival registry wins the contract if this one loses its records. Make it lose them.',
      'Nobody looks for one offence when every offence is gone. Our client is counting on that.',
    ],
    restorePitches: [
      "Our customer's registry has a driving record nobody there changed. They want the real one back.",
      "A driving record on our customer's system no longer reads as their staff left it. They need it to read as it did before.",
      'Our customer found an offence record altered after a break-in. They want it restored before it is used in court.',
    ],
  },
  tournament: {
    institution: 'Esports League',
    noun: 'tournament',
    pitches: {
      change: [
        'A sponsor signs whoever tops the ladder. Our client needs a few hundred more points.',
        'The final seedings close tonight, and our client is one bracket short.',
        'A lag spike cost our client the match. The score should show what they earned.',
      ],
      erase: [
        'A rival is one score ahead of our client on the ladder. Take theirs off the board.',
        'That score was set with a cheat. The league will not act, so we will.',
        'Our client loses a sponsorship to one entry on that ladder. Make it vanish.',
      ],
    },
    wipePitches: [
      'The season was rigged, and our client wants it voided. Leave nothing on the ladder.',
      'A rival league wants this one to lose a season of results the week before the final.',
      'Our client bet heavily against the standings. With nothing on the ladder, there are none.',
    ],
    restorePitches: [
      "Our customer's league table was tampered with overnight. They want the real score back.",
      "A score on our customer's ladder is not the one the match produced. They need it restored before the finals.",
      "Our customer's players are complaining about a score that makes no sense. One record was changed, and they want it put back.",
    ],
  },
  admissions: {
    institution: 'University',
    noun: 'admissions',
    pitches: {
      change: [
        'Our client was rejected by one vote. The decision should go the other way.',
        'A family has paid for a place that the admissions office will not give.',
        'The rejection was a clerical error, and the deadline to appeal has passed.',
      ],
      erase: [
        'There is one place on the course and two people after it. Our client wants the other gone.',
        'A rival applicant is ahead of our client in the queue. They should not be in it.',
        'One application stands between our client and a place. Remove it.',
      ],
    },
    wipePitches: [
      'A rival university wants this one to miss its intake. Clear the whole waiting list.',
      'Our client was told the list was full. Empty it, and they are first on the new one.',
      'The places were sold to the highest bidders. Our client wants every one of them open again.',
    ],
    restorePitches: [
      "Our customer's admissions list has a decision nobody on their panel made. They want the record back as it was.",
      "An applicant's status on our customer's system is not the one their panel gave. They need it restored before letters go out.",
      'Our customer found an application decision altered after a break-in. They want the real decision back.',
    ],
  },
  club: {
    institution: 'Members Club',
    noun: 'club',
    pitches: {
      change: [
        'Our client wants into the club before their birthday. The age on file says no.',
        'A member is a few years too young for the bar. The list should say otherwise.',
        'The door checks the members list, not the passport. Make the list agree.',
      ],
      erase: [
        'Our client was banned over a misunderstanding. The ban should not exist.',
        'A ban keeps our client out of the one room where the deals are made.',
        'The owner banned our client to settle a grudge. Take the ban off the list.',
      ],
    },
    wipePitches: [
      'Our client is buying the club and wants nobody on its books left to buy out.',
      'Everyone who belongs gets a vote on who runs the club next. Leave nobody to vote.',
      'Their list proves who was in the room that night. Our client wants no list.',
    ],
    restorePitches: [
      "Our customer's membership list has a record their staff never touched. They want it back as it was.",
      "Our customer's front desk found a member's record that reads wrong. They need it to read as it did before.",
      "Our customer's door staff were let down by a record altered from outside. They want it put right.",
    ],
  },
  registry: {
    institution: 'Vehicle Registry',
    noun: 'vehicle registry',
    pitches: {
      change: [
        'A car changed hands for cash and the paperwork never followed. Fix the owner.',
        'Our client bought a car the registry still says belongs to someone else.',
        'An inheritance dispute is holding up a car our client already owns.',
      ],
      erase: [
        'Our client bought that car in good faith. The stolen flag is not their problem.',
        'A stolen flag on a car our client is selling has stopped the sale.',
        'The car was recovered weeks ago. Nobody took the flag off, so we will.',
      ],
    },
    wipePitches: [
      'Our client runs a yard full of cars with the wrong owners on file. Clear every owner.',
      'A rival dealer wants the registry out of action for a month. Wipe who owns what.',
      'Without the registry, nobody can prove whose car is whose. That suits our client.',
    ],
    restorePitches: [
      "Our customer's registry shows a car under an owner nobody there recorded. They want the real owner back.",
      "The owner on file for one of our customer's cars is not the one they registered. They need the record restored before the car is sold on.",
      'Our customer found an ownership record altered after a break-in. They want it put back as it was.',
    ],
  },
};

/** Why a client wants a way into a network left open and, behind it, its last step done: a machine
 *  taken down, a file destroyed or records wiped. Any machine, item or setting can be the one, so
 *  the reasons are the step's, not what it is done to. */
const CHAIN_PITCHES: Readonly<Record<ChainFinal, readonly string[]>> = {
  sabotage: [
    'Our client wants a door into their network that stays open, and one of their machines dark while they use it.',
    'Two things, one job: a way back in for later, and an outage they will put down to bad luck.',
    'They will spend a week fixing the machine that went down, and never look at the edge.',
    'Our client wants to come and go on their network as it likes, and wants them busy while it does.',
  ],
  destroy: [
    'Our client wants a way back into their network, and one of their files gone before anyone thinks to copy it.',
    'Leave us a door on the edge and take one file off the inside. They will only ever notice one of those.',
    'Something of theirs has to stop existing, and our client wants to come back and check it stays that way.',
    'One file goes missing, and the way in stays open for whatever our client needs next.',
  ],
  wipe: [
    'Our client wants their records gone, and a way back in for when they try to rebuild them.',
    'Empty their records and leave a door open behind you. Our client means to check they stay empty.',
    'They will blame a bad update for the empty tables, and nobody will think to look at the edge.',
    'Our client wants their books blank, and a quiet way in to keep them that way.',
  ],
};

/** Why a client, speaking for the customer, wants an intruder shut out and the damage undone: one
 *  opens an incident-response job's briefing. Any machine or setting can be the one, so the reasons
 *  are the damage's, not what it was done to. Never naming how they came in. */
const INCIDENT_PITCHES: Readonly<Record<IncidentFinal, readonly string[]>> = {
  cleanup: [
    'Our customer had someone in their network overnight. They want that door shut and the mess inside cleared up.',
    'Someone came in off the internet and went further than the edge. Our customer wants both ends put right.',
    'Our customer was broken into, and their auditors are on the way. Two machines have to be right by then.',
    'Whoever did this can come back the same way tomorrow. Our customer wants that stopped, and the damage undone.',
  ],
  lockout: [
    'Someone came in off the internet and gave themselves a way to stay. Our customer wants them out of both machines.',
    'Our customer was broken into, and whoever did it still comes and goes inside. They want an end to it.',
    'Shutting the front door is no use while they keep a key to the back. Our customer wants both dealt with.',
    'Our customer had a visitor in the night who plans to come again. They want nothing left that lets them.',
  ],
  restore: [
    'Someone came in off the internet and changed one thing before they left. Our customer wants it put back, and them kept out.',
    'Our customer was broken into for the sake of one record. They want it as it was, and no second visit.',
    'Whoever did this wanted a single record to say something else. Our customer wants it right, and that door shut.',
    'Our customer can live with one break-in. They cannot live with a wrong record, or with it happening again.',
  ],
};

/** What white-hat work pays, in JSC: the client hands over the login, so there is no way in to
 *  find and the work itself is the job, at about three fifths of what breaking in pays. A machine
 *  behind a second box starts where a single-hop one tops out. */
const WHITE_HAT_PAY = {
  singleHop: { minPay: 300, maxPay: 1200 },
  twoHop: { minPay: 1200, maxPay: 2400 },
} as const;

/** What an incident-response job pays, in JSC: two white-hat jobs' work, one on each machine, so
 *  it starts where the best of the others tops out. */
const INCIDENT_PAY = { minPay: 2400, maxPay: 4200 } as const;

/** What a chain job pays, in JSC: two boxes rooted and a step done on each, the most work any
 *  contract asks. */
const CHAIN_PAY = { minPay: 4000, maxPay: 7000 } as const;

/** The board line for a wipe job: the setting's records, `internal` ones behind a second box. */
const wipeKind = (noun: string, singleHop: boolean): string =>
  `wipe ${singleHop ? '' : 'internal '}${noun} records`;

/** The board line for a chain job: breaking in, then its last step done to what is inside. Always
 *  two-hop: the listener goes on the front box and the machine is behind it. */
const chainKind = (missionNumber: number, final: ChainFinal): string => {
  if (final === 'destroy') {
    return `break in and destroy an internal ${missionFileItem(missionNumber).noun}`;
  }
  if (final === 'wipe') {
    return `break in and ${wipeKind(SETTING_TERMS[missionSetting(missionNumber)].noun, false)}`;
  }
  return `break in and take down an internal ${chainJob(missionNumber).role.noun}`;
};

/** The board line for an incident-response job: the way in shut, then the damage undone. Always
 *  two-hop: they came in through the edge machine and went on to the one inside. */
const incidentKind = (missionNumber: number, final: IncidentFinal): string => {
  const work = {
    cleanup: `clean up an internal ${cleanupJob(missionNumber).role.noun}`,
    lockout: `lock down an internal ${lockoutJob(missionNumber).role.noun}`,
    restore: `restore an internal ${SETTING_TERMS[missionSetting(missionNumber)].noun} record`,
  }[final];
  return `shut out an intruder and ${work}`;
};

/** The board line for a tamper job: what it does to which setting's records, and `internal`
 *  for one behind a second box. */
const tamperKind = (action: RecordAction, noun: string, singleHop: boolean): string => {
  const verb = action === 'erase' ? 'erase' : 'alter';
  if (!singleHop) return `${verb} an internal ${noun} record`;
  return `${verb} ${/^[aeiou]/.test(noun) ? 'an' : 'a'} ${noun} record`;
};

const PAY_STEP = 50;

const payFrom = (
  prng: ReturnType<typeof createPrng>,
  job: { readonly minPay: number; readonly maxPay: number },
): number => prng.nextInt(job.minPay / PAY_STEP, job.maxPay / PAY_STEP) * PAY_STEP;

const capitalised = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);

/** What a contract asks and pays, as the board, the briefing and the client read it: its kind's
 *  terms, with any condition the client sets said in the kind and paid for. */
export const missionTerms = (missionNumber: number): MissionTerms => {
  const terms = contractTerms(missionNumber);
  const hours = missionDeadlineHours(missionNumber);
  const conditions = [
    ...(missionStealth(missionNumber) ? ['unseen'] : []),
    ...(hours === null ? [] : [`within ${hours} hours`]),
  ];
  if (conditions.length === 0) return terms;
  // Each condition pays half as much again, to the nearest 50, a half rounding up.
  return {
    ...terms,
    kind: [terms.kind, ...conditions].join(', '),
    pay: Math.ceil((terms.pay * (1 + conditions.length / 2)) / PAY_STEP) * PAY_STEP,
  };
};

/** A contract's terms as its kind draws them, before any condition the client sets. */
const contractTerms = (missionNumber: number): MissionTerms => {
  const prng = createPrng(`mission-terms-${missionNumber}`);
  const { stem, frontBoxOctet } = missionTopology(missionNumber);
  const singleHop = frontBoxOctet === null;
  if (missionKind(missionNumber) === 'tamper') {
    const action = missionAction(missionNumber);
    const { institution, noun, pitches } = SETTING_TERMS[missionSetting(missionNumber)];
    return {
      job: 'tamper',
      client: prng.pick(CLIENTS),
      targetCompany: `${capitalised(stem)} ${institution}`,
      kind: tamperKind(action, noun, singleHop),
      // One draw from any list, so every setting's pay is drawn where the school's was.
      pitch: prng.pick(pitches[action]),
      pay: payFrom(prng, TAMPER_PAY[singleHop ? 'singleHop' : 'twoHop']),
    };
  }
  if (missionKind(missionNumber) === 'wipe') {
    const { institution, noun, wipePitches } = SETTING_TERMS[missionSetting(missionNumber)];
    return {
      job: 'wipe',
      client: prng.pick(CLIENTS),
      targetCompany: `${capitalised(stem)} ${institution}`,
      kind: wipeKind(noun, singleHop),
      pitch: prng.pick(wipePitches),
      // The same records, rooted the same way, and every row of a table gone: a tamper job's work.
      pay: payFrom(prng, TAMPER_PAY[singleHop ? 'singleHop' : 'twoHop']),
    };
  }
  if (missionKind(missionNumber) === 'chain') {
    const final = chainFinal(missionNumber);
    const client = prng.pick(CLIENTS);
    // Drawn on every chain job, so a wipe's institution in its place moves no chain job's pay.
    const trade = prng.pick(TARGET_TRADES);
    const { institution } = SETTING_TERMS[missionSetting(missionNumber)];
    return {
      job: 'chain',
      client,
      targetCompany: `${capitalised(stem)} ${final === 'wipe' ? institution : trade}`,
      kind: chainKind(missionNumber, final),
      pitch: prng.pick(CHAIN_PITCHES[final]),
      pay: payFrom(prng, CHAIN_PAY),
    };
  }
  if (missionKind(missionNumber) === 'cleanup') {
    const { noun, cleanupPitches } = cleanupJob(missionNumber).role;
    return {
      job: 'cleanup',
      client: prng.pick(CLIENTS),
      targetCompany: `${capitalised(stem)} ${prng.pick(TARGET_TRADES)}`,
      kind: `clean up ${singleHop ? 'a' : 'an internal'} ${noun}`,
      pitch: prng.pick(cleanupPitches),
      pay: payFrom(prng, WHITE_HAT_PAY[singleHop ? 'singleHop' : 'twoHop']),
    };
  }
  if (missionKind(missionNumber) === 'lockout') {
    const { noun, lockoutPitches } = lockoutJob(missionNumber).role;
    return {
      job: 'lockout',
      client: prng.pick(CLIENTS),
      targetCompany: `${capitalised(stem)} ${prng.pick(TARGET_TRADES)}`,
      kind: `lock an intruder out of ${singleHop ? 'a' : 'an internal'} ${noun}`,
      pitch: prng.pick(lockoutPitches),
      pay: payFrom(prng, WHITE_HAT_PAY[singleHop ? 'singleHop' : 'twoHop']),
    };
  }
  if (missionKind(missionNumber) === 'restore') {
    const { institution, noun, restorePitches } = SETTING_TERMS[missionSetting(missionNumber)];
    const article = singleHop ? (/^[aeiou]/.test(noun) ? 'an' : 'a') : 'an internal';
    return {
      job: 'restore',
      client: prng.pick(CLIENTS),
      targetCompany: `${capitalised(stem)} ${institution}`,
      kind: `restore ${article} ${noun} record`,
      pitch: prng.pick(restorePitches),
      pay: payFrom(prng, WHITE_HAT_PAY[singleHop ? 'singleHop' : 'twoHop']),
    };
  }
  if (missionKind(missionNumber) === 'patch') {
    const { noun, patchPitches } = patchJob(missionNumber).role;
    return {
      job: 'patch',
      client: prng.pick(CLIENTS),
      targetCompany: `${capitalised(stem)} ${prng.pick(TARGET_TRADES)}`,
      kind: `patch ${singleHop ? 'a' : 'an internal'} ${noun}`,
      pitch: prng.pick(patchPitches),
      pay: payFrom(prng, WHITE_HAT_PAY[singleHop ? 'singleHop' : 'twoHop']),
    };
  }
  if (missionKind(missionNumber) === 'forensics') {
    const { noun, forensicsPitches } = forensicsJob(missionNumber).role;
    return {
      job: 'forensics',
      client: prng.pick(CLIENTS),
      targetCompany: `${capitalised(stem)} ${prng.pick(TARGET_TRADES)}`,
      kind: `trace an intruder on ${singleHop ? 'a' : 'an internal'} ${noun}`,
      pitch: prng.pick(forensicsPitches),
      pay: payFrom(prng, WHITE_HAT_PAY[singleHop ? 'singleHop' : 'twoHop']),
    };
  }
  if (missionKind(missionNumber) === 'incident') {
    const final = incidentFinal(missionNumber);
    const client = prng.pick(CLIENTS);
    // Drawn on every incident-response job, so a restore's institution in its place moves no pay.
    const trade = prng.pick(TARGET_TRADES);
    const { institution } = SETTING_TERMS[missionSetting(missionNumber)];
    return {
      job: 'incident',
      client,
      targetCompany: `${capitalised(stem)} ${final === 'restore' ? institution : trade}`,
      kind: incidentKind(missionNumber, final),
      pitch: prng.pick(INCIDENT_PITCHES[final]),
      pay: payFrom(prng, INCIDENT_PAY),
    };
  }
  if (missionKind(missionNumber) === 'closedoor') {
    const { noun, closeDoorPitches } = closeDoorJob(missionNumber).machine;
    return {
      job: 'closedoor',
      client: prng.pick(CLIENTS),
      targetCompany: `${capitalised(stem)} ${prng.pick(TARGET_TRADES)}`,
      kind: `close a way into a ${noun}`,
      pitch: prng.pick(closeDoorPitches),
      // The door is on the router, so a close-the-door job is never two-hop.
      pay: payFrom(prng, WHITE_HAT_PAY.singleHop),
    };
  }
  const job = singleHop ? SINGLE_HOP : TWO_HOP;
  if (missionKind(missionNumber) === 'sabotage') {
    const { noun, sabotagePitches } = sabotageRole(missionNumber);
    return {
      job: 'sabotage',
      client: prng.pick(CLIENTS),
      targetCompany: `${capitalised(stem)} ${prng.pick(TARGET_TRADES)}`,
      kind: `take down ${singleHop ? 'a' : 'an internal'} ${noun}`,
      pitch: prng.pick(sabotagePitches),
      // The work is a key job's, finding the way in and rooting the box, so the pay is too.
      pay: payFrom(prng, job),
    };
  }
  if (missionKind(missionNumber) === 'backdoor') {
    const { noun, backdoorPitches } = backdoorJob(missionNumber).role;
    return {
      job: 'backdoor',
      client: prng.pick(CLIENTS),
      targetCompany: `${capitalised(stem)} ${prng.pick(TARGET_TRADES)}`,
      kind: `plant a backdoor on ${singleHop ? 'a' : 'an internal'} ${noun}`,
      pitch: prng.pick(backdoorPitches),
      // The work is a key job's, finding the way in and rooting the box, with one step more.
      pay: payFrom(prng, job),
    };
  }
  if (missionKind(missionNumber) === 'credential') {
    const { noun, credentialPitches } = credentialRole(missionNumber);
    return {
      job: 'credential',
      client: prng.pick(CLIENTS),
      targetCompany: `${capitalised(stem)} ${prng.pick(TARGET_TRADES)}`,
      kind: `steal the root login for ${singleHop ? 'a' : 'an internal'} ${noun}`,
      pitch: prng.pick(credentialPitches),
      // The work is a key job's, finding the way in and rooting the box.
      pay: payFrom(prng, job),
    };
  }
  if (missionKind(missionNumber) === 'portforward') {
    const { noun, pitches } = portforwardJob(missionNumber).machine;
    return {
      job: 'portforward',
      client: prng.pick(CLIENTS),
      targetCompany: `${capitalised(stem)} ${prng.pick(TARGET_TRADES)}`,
      kind: `open a way into a ${noun}`,
      pitch: prng.pick(pitches),
      // One box broken into, the router, with the target right behind it: a single-hop key
      // job's work. A portforward job is never two-hop.
      pay: payFrom(prng, SINGLE_HOP),
    };
  }
  if (missionKind(missionNumber) === 'infiltrate') {
    const { noun, infiltratePitches } = missionFileItem(missionNumber);
    return {
      job: 'infiltrate',
      client: prng.pick(CLIENTS),
      targetCompany: `${capitalised(stem)} ${prng.pick(TARGET_TRADES)}`,
      kind: `infiltrate ${singleHop ? 'a' : 'an internal'} ${noun}`,
      pitch: prng.pick(infiltratePitches),
      // Putting a file in place is a key job's work, finding the way in and rooting the box.
      pay: payFrom(prng, job),
    };
  }
  if (missionKind(missionNumber) === 'destroy') {
    const { noun, destroyPitches } = missionFileItem(missionNumber);
    return {
      job: 'destroy',
      client: prng.pick(CLIENTS),
      targetCompany: `${capitalised(stem)} ${prng.pick(TARGET_TRADES)}`,
      kind: `destroy ${singleHop ? 'a' : 'an internal'} ${noun}`,
      pitch: prng.pick(destroyPitches),
      // The work is a key job's, finding the way in, rooting the box and finding the file.
      pay: payFrom(prng, job),
    };
  }
  if (missionKind(missionNumber) === 'file') {
    const { noun, pitches } = missionFileItem(missionNumber);
    return {
      job: 'file',
      client: prng.pick(CLIENTS),
      targetCompany: `${capitalised(stem)} ${prng.pick(TARGET_TRADES)}`,
      kind: `retrieve ${singleHop ? 'a' : 'an internal'} ${noun}`,
      pitch: prng.pick(pitches),
      // Carrying bytes home is more work than reading a key, but not a different tier.
      pay: payFrom(prng, job),
    };
  }
  return {
    job: 'key',
    client: prng.pick(CLIENTS),
    targetCompany: `${capitalised(stem)} ${prng.pick(TARGET_TRADES)}`,
    kind: job.kind,
    pitch: prng.pick(PITCHES),
    keyOpens: prng.pick(KEY_OPENS),
    // The last draw on the stream, so a template's own range moves nothing drawn before it.
    pay: payFrom(prng, job),
  };
};
