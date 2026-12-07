import { describe, expect, it } from 'vitest';
import {
  acceptedLine,
  droppedLine,
  readMissionOrder,
  showReport,
} from './hiremeOrders.js';
import { missionFiles, missionLeakPath } from './missionLeak.js';
import {
  backdoorJob,
  chainJob,
  cleanupJob,
  forensicsJob,
  lockoutJob,
  patchJob,
} from './targetRoles.js';
import { forensicsIntruder } from './forensicsTrail.js';
import { incidentBreakIn, incidentWayIn } from './incidentTrail.js';
import { cleanupPlant } from './cleanupPlant.js';
import { accountsIn } from '../sessions/passwdAccount.js';
import { buildMissionFrontBoxFs, buildMissionKeyBoxFs } from '../generation/missionKeyBoxFs.js';
import { databaseIn } from '../mysql/datadir.js';
import { portforwardJob } from './portforwardJob.js';
import { closeDoorJob } from './closeDoorJob.js';
import { firmwarePackageOf } from '../packages/packageVersions.js';
import {
  chainFinal,
  incidentFinal,
  missionDeadlineHours,
  missionShape,
  missionStealth,
  patchHole,
  type ChainFinal,
  type IncidentFinal,
  type MissionShape,
} from './missionShape.js';
import { parseDpkgVersions, readDpkgStatus } from '../packages/dpkgStatus.js';
import { missionKey, missionKeyPath, missionPassphrase } from './missionSecret.js';
import { isMissionNumber, missionAddressForNumber, missionEssid } from './missionNetwork.js';
import { missionTerms } from './missionTerms.js';
import {
  missionFileContent,
  missionFileItem,
  missionFilePath,
  missionPlantContent,
} from './missionFileItem.js';
import {
  RECORD_SETTINGS,
  missionAction,
  missionRecords,
  missionSetting,
  rowsAddedSince,
  type RecordAction,
  type RecordSetting,
} from './missionRecords.js';
import { DEPLOYMENT_SECRETS, plaintextFor } from '../../test/passwords.js';
import {
  WEB_ROUTE_LEAK_PATH,
  WEB_ROUTE_NUMBER,
  WEB_ROUTE_WORD,
} from '../../test/factories/webRouteContract.js';

/**
 * What the operator types at `scripts/hireme.ts`, and what `show` prints back. The order
 * parser refuses anything that is not exactly one of the three the script runs, so a near
 * miss is never taken for another; the report names the one thing only an operator can see,
 * the key, beside the address and route a contractor would work out for themselves.
 */

describe('readMissionOrder', () => {
  it('reads an accept of a handle, with no number drawn yet', () => {
    expect(readMissionOrder(['accept', 'alice'])).toEqual({
      verb: 'accept',
      handle: 'alice',
      number: null,
    });
  });

  it('reads an accept at a chosen number', () => {
    expect(readMissionOrder(['accept', 'alice', '--number', '66051'])).toEqual({
      verb: 'accept',
      handle: 'alice',
      number: 66051,
    });
  });

  it('refuses an accept with a --number that is not a non-negative integer', () => {
    expect(readMissionOrder(['accept', 'alice', '--number', 'x'])).toBeNull();
    expect(readMissionOrder(['accept', 'alice', '--number', '-1'])).toBeNull();
    expect(readMissionOrder(['accept', 'alice', '--number', '1.5'])).toBeNull();
  });

  it('refuses an accept with --number but no number after it', () => {
    expect(readMissionOrder(['accept', 'alice', '--number'])).toBeNull();
  });

  it('refuses an accept whose second word is a flag other than --number', () => {
    expect(readMissionOrder(['accept', 'alice', '--count', '1'])).toBeNull();
  });

  it('refuses an accept with a trailing word it does not understand', () => {
    expect(readMissionOrder(['accept', 'alice', 'extra'])).toBeNull();
    expect(readMissionOrder(['accept', 'alice', '--number', '1', 'extra'])).toBeNull();
  });

  it('refuses an accept with no handle, or a handle that looks like a flag', () => {
    expect(readMissionOrder(['accept'])).toBeNull();
    expect(readMissionOrder(['accept', '--number'])).toBeNull();
  });

  it('reads a show of an address', () => {
    expect(readMissionOrder(['show', '195.1.2.3'])).toEqual({ verb: 'show', address: '195.1.2.3' });
  });

  it('reads a drop of a handle', () => {
    expect(readMissionOrder(['drop', 'alice'])).toEqual({ verb: 'drop', handle: 'alice' });
  });

  it('reads a post of fresh offers to a handle', () => {
    expect(readMissionOrder(['post', 'alice'])).toEqual({ verb: 'post', handle: 'alice' });
  });

  it('refuses show, drop and post without exactly one argument', () => {
    expect(readMissionOrder(['show'])).toBeNull();
    expect(readMissionOrder(['show', '195.1.2.3', 'extra'])).toBeNull();
    expect(readMissionOrder(['drop'])).toBeNull();
    expect(readMissionOrder(['drop', 'alice', 'extra'])).toBeNull();
    expect(readMissionOrder(['post'])).toBeNull();
    expect(readMissionOrder(['post', 'alice', 'extra'])).toBeNull();
    expect(readMissionOrder(['post', '--number'])).toBeNull();
  });

  it('refuses an unknown verb and an empty order', () => {
    expect(readMissionOrder(['complete', 'alice'])).toBeNull();
    expect(readMissionOrder([])).toBeNull();
  });
});

describe('showReport', () => {
  const SECRET = 'operator-test-secret';
  /** The first single-hop key job `wanted` accepts: every report below reads one box. */
  const singleHop = (wanted: (shape: MissionShape) => boolean): number =>
    Array.from({ length: 4000 }, (_unused, index) => index * 256 + 2).find((candidate) => {
      const shape = missionShape(candidate);
      return shape.kind === 'key' && shape.frontBox === null && wanted(shape);
    })!;
  // One number per route, so the report is checked on both. The hydra one keeps its key in a
  // plain file, so the whole report below reads as the simplest contract does.
  const HYDRA = singleHop(({ keyBox, storage }) => keyBox.route === 'hydra' && storage === 'file');
  const MSFCONSOLE = singleHop(
    ({ keyBox, storage }) => keyBox.route === 'msfconsole' && storage === 'file',
  );

  it('prints both forwards, the leaked file and the word on a web route', () => {
    const lines = showReport(WEB_ROUTE_NUMBER, SECRET, DEPLOYMENT_SECRETS).split('\n');

    expect(lines).toContain('  Route:    web');
    expect(lines).toContain('  Forward:  :80 -> key box :80');
    expect(lines).toContain('  Forward:  :2222 -> key box :22');
    expect(lines).toContain(`  Leak:     ${WEB_ROUTE_LEAK_PATH}`);
    // Through a boolean: a failing `toContain` would print the word.
    expect(lines.includes(`  Word:     ${WEB_ROUTE_WORD}`)).toBe(true);
  });

  it('prints both forwards, the leaked file and the word on an ftp route', () => {
    const number = singleHop(({ keyBox }) => keyBox.route === 'ftp');
    const lines = showReport(number, SECRET, DEPLOYMENT_SECRETS).split('\n');

    expect(lines).toContain('  Route:    ftp');
    expect(lines).toContain('  Forward:  :21 -> key box :21');
    expect(lines).toContain('  Forward:  :2222 -> key box :22');
    expect(lines).toContain(
      `  Leak:     ${missionLeakPath({ missionNumber: number, role: 'key' })}`,
    );
    // Through a boolean: a failing `toContain` would print the word.
    expect(
      lines.includes(`  Word:     ${plaintextFor(missionShape(number).keyBox.rootHash)}`),
    ).toBe(true);
  });

  it('prints both forwards, the datadir and the word on a database route', () => {
    const number = singleHop(({ keyBox }) => keyBox.route === 'mysql');
    const lines = showReport(number, SECRET, DEPLOYMENT_SECRETS).split('\n');

    expect(lines).toContain('  Route:    mysql');
    expect(lines).toContain('  Forward:  :3306 -> key box :3306');
    expect(lines).toContain('  Forward:  :2222 -> key box :22');
    expect(lines).toContain('  Leak:     /var/lib/mysql/data.json');
    // Through a boolean: a failing `toContain` would print the word.
    expect(
      lines.includes(`  Word:     ${plaintextFor(missionShape(number).keyBox.rootHash)}`),
    ).toBe(true);
  });

  it('prints both forwards, the agent config and the word on an snmp route', () => {
    const number = singleHop(({ keyBox }) => keyBox.route === 'snmp');
    const lines = showReport(number, SECRET, DEPLOYMENT_SECRETS).split('\n');

    expect(lines).toContain('  Route:    snmp');
    expect(lines).toContain('  Forward:  :161 -> key box :161');
    expect(lines).toContain('  Forward:  :2222 -> key box :22');
    expect(lines).toContain('  Leak:     /etc/snmp/snmpd.conf');
    // Through a boolean: a failing `toContain` would print the word.
    expect(
      lines.includes(`  Word:     ${plaintextFor(missionShape(number).keyBox.rootHash)}`),
    ).toBe(true);
  });

  it('says so when it cannot read the word, and still prints the rest', () => {
    const lines = showReport(WEB_ROUTE_NUMBER, SECRET, undefined).split('\n');

    expect(lines).toContain(`  Leak:     ${WEB_ROUTE_LEAK_PATH}`);
    expect(lines).toContain('  Word:     (JSHACK_SECRETS is not set)');
  });

  it('prints no leak on a route with none', () => {
    const report = showReport(HYDRA, SECRET, DEPLOYMENT_SECRETS);

    expect(report).not.toContain('Leak:');
    expect(report).not.toContain('Word:');
  });

  it('prints the key only an operator can derive, beside its path', () => {
    const report = showReport(HYDRA, SECRET, undefined);

    expect(report).toContain(missionKey(HYDRA, SECRET));
    expect(report).toContain(missionKeyPath(HYDRA));
  });

  const withStorage = (storage: 'file' | 'gpg' | 'database'): number =>
    singleHop((shape) => shape.storage === storage);

  it('says a plain-file contract keeps its key in a file, at the key path', () => {
    const number = withStorage('file');
    const lines = showReport(number, SECRET, undefined).split('\n');

    expect(lines).toContain('  Storage:  file');
    expect(lines).toContain(`  Key path: ${missionKeyPath(number)}`);
  });

  it('gives a gpg contract the passphrase, and the sealed file as the key path', () => {
    const number = withStorage('gpg');
    const lines = showReport(number, SECRET, undefined).split('\n');

    expect(lines).toContain(`  Storage:  gpg, passphrase ${missionPassphrase(number, SECRET)}`);
    expect(lines).toContain(`  Key path: ${missionKeyPath(number)}.gpg`);
    expect(lines).toContain(`  Key:      ${missionKey(number, SECRET)}`);
  });

  it('sends a database contract to the table in the datadir, with no key file', () => {
    const number = withStorage('database');
    const lines = showReport(number, SECRET, undefined).split('\n');

    expect(lines).toContain('  Storage:  database, table api_keys');
    expect(lines).toContain('  Key path: /var/lib/mysql/data.json');
    expect(lines).toContain(`  Key:      ${missionKey(number, SECRET)}`);
  });

  it('names the contract by its address and essid', () => {
    const report = showReport(HYDRA, SECRET, undefined);

    expect(report).toContain(missionAddressForNumber(HYDRA)!);
    expect(report).toContain(missionEssid(HYDRA));
  });

  it("names the number's actual route", () => {
    expect(showReport(HYDRA, SECRET, undefined)).toContain('hydra');
    expect(showReport(MSFCONSOLE, SECRET, undefined)).toContain('msfconsole');
  });

  // What a test of the mail door needs: whom to mail the key to, and what it should pay.
  it('names the client and its handle, the target company and the pay', () => {
    const terms = missionTerms(HYDRA);
    const report = showReport(HYDRA, SECRET, undefined);

    expect(report).toContain(`${terms.client.company} (${terms.client.handle}@emailit.io)`);
    expect(report).toContain(terms.targetCompany);
    expect(report).toContain(`§${terms.pay.toLocaleString('en-US')}`);
  });

  it('prints the report line by line, every hydra service a decoy', () => {
    // The hydra route runs no daemon of its own, so whatever listens beside its sshd is a decoy.
    const shape = missionShape(HYDRA);
    const terms = missionTerms(HYDRA);

    expect(showReport(HYDRA, SECRET, undefined)).toBe(
      [
        `Contract ${HYDRA} at ${missionAddressForNumber(HYDRA)} (essid ${missionEssid(HYDRA)})`,
        `  Client:   ${terms.client.company} (${terms.client.handle}@emailit.io)`,
        `  Target:   ${terms.targetCompany}, ${shape.stem}-gw / ${shape.stem}-files`,
        `  Pay:      §${terms.pay.toLocaleString('en-US')}`,
        '  Template: single-hop',
        '  Route:    hydra',
        '  Forward:  :2222 -> key box :22',
        ...shape.forwards
          .slice(1)
          .map(
            (forward) =>
              `  Forward:  :${forward.publicPort} -> key box :${forward.internalPort} (decoy)`,
          ),
        '  Services:',
        ...shape.keyBox.services.map(
          (service) =>
            `    ${service.service} (${service.package} ${service.version}) :${service.port} (decoy)`,
        ),
        '  Storage:  file',
        `  Key path: ${missionKeyPath(HYDRA)}`,
        `  Key:      ${missionKey(HYDRA, SECRET)}`,
      ].join('\n'),
    );
  });

  it('lists each service on the key box with its release and port, the route first', () => {
    const shape = missionShape(MSFCONSOLE);
    const [routeService, ...others] = shape.keyBox.services;
    const lines = showReport(MSFCONSOLE, SECRET, undefined).split('\n');

    const storageLine = lines.findIndex((line) => line.startsWith('  Storage:'));

    // The route's own service bears no tag; on a plain-file msfconsole contract every other
    // one is a decoy.
    expect(shape.storage).toBe('file');
    expect(others.length).toBeGreaterThan(0);
    expect(lines.slice(lines.indexOf('  Services:') + 1, storageLine)).toEqual([
      `    ${routeService!.service} (${routeService!.package} ${routeService!.version}) :${routeService!.port}`,
      ...others.map(
        (service) =>
          `    ${service.service} (${service.package} ${service.version}) :${service.port} (decoy)`,
      ),
    ]);
  });

  it('tags a decoy forward and never the route doors or the database the key is kept in', () => {
    const number = singleHop(
      ({ keyBox, storage }) => keyBox.route === 'hydra' && storage === 'database',
    );
    const shape = missionShape(number);
    const lines = showReport(number, SECRET, undefined).split('\n');

    expect(lines).toContain('  Forward:  :2222 -> key box :22');
    expect(lines).toContain('  Forward:  :3306 -> key box :3306');
    expect(
      lines.filter((line) => line.endsWith('(decoy)') && line.includes('Forward:')),
    ).toHaveLength(shape.keyBox.decoys.length);
  });

  it('prints a different key under a different secret, as the two deployments do', () => {
    expect(showReport(HYDRA, 'secret-one', undefined)).not.toBe(
      showReport(HYDRA, 'secret-two', undefined),
    );
  });
});

describe('showReport on a two-hop contract', () => {
  const SECRET = 'operator-test-secret';
  /** The first two-hop key job `wanted` accepts. */
  const twoHop = (wanted: (shape: MissionShape) => boolean): number =>
    Array.from({ length: 4000 }, (_unused, index) => index * 256 + 2).find((candidate) => {
      const shape = missionShape(candidate);
      return shape.kind === 'key' && shape.frontBox !== null && wanted(shape);
    })!;
  const frontOf = (shape: MissionShape) => {
    if (shape.frontBox === null) throw new Error(`contract ${shape.missionNumber} has one hop`);
    return shape.frontBox;
  };

  it('prints the report line by line, each box in a section of its own', () => {
    // A web front box over a hydra key box keeping its key in a plain file: the gateway's
    // forwards all reach the front box, and its decoys are the front box's. The hydra route
    // runs no daemon of its own, so whatever the key box runs beside its sshd is a decoy.
    const number = twoHop(
      ({ frontBox, keyBox, storage }) =>
        frontBox?.route === 'web' && keyBox.route === 'hydra' && storage === 'file',
    );
    const shape = missionShape(number);
    const front = frontOf(shape);
    const terms = missionTerms(number);
    const realForwardCount = shape.forwards.length - front.decoys.length;
    const decoyPorts = shape.forwards
      .slice(realForwardCount)
      .map(({ internalPort }) => internalPort);
    const service = (
      line: { service: string; package: string; version: string; port: number },
      tag: string,
    ): string => `      ${line.service} (${line.package} ${line.version}) :${line.port}${tag}`;

    expect(showReport(number, SECRET, undefined)).toBe(
      [
        `Contract ${number} at ${missionAddressForNumber(number)} (essid ${missionEssid(number)})`,
        `  Client:   ${terms.client.company} (${terms.client.handle}@emailit.io)`,
        `  Target:   ${terms.targetCompany}, ${shape.stem}-gw / ${shape.stem}-web / ${shape.stem}-files`,
        `  Pay:      §${terms.pay.toLocaleString('en-US')}`,
        '  Template: two-hop',
        ...shape.forwards.map(
          (forward, index) =>
            `  Forward:  :${forward.publicPort} -> front box :${forward.internalPort}` +
            (index >= realForwardCount ? ' (decoy)' : ''),
        ),
        `  Front box: ${shape.stem}-web`,
        '    Route:    web',
        '    Services:',
        ...front.services.map((line) =>
          service(line, decoyPorts.includes(line.port) ? ' (decoy)' : ''),
        ),
        `    Leak:     ${missionLeakPath({ missionNumber: number, role: 'front' })}`,
        '    Word:     (JSHACK_SECRETS is not set)',
        `  Key box:   ${shape.stem}-files`,
        '    Route:    hydra',
        '    Services:',
        ...shape.keyBox.services.map((line) => service(line, ' (decoy)')),
        '  Storage:  file',
        `  Key path: ${missionKeyPath(number)}`,
        `  Key:      ${missionKey(number, SECRET)}`,
      ].join('\n'),
    );
  });

  it("prints each leak route's own file and word, in the section of the box it roots", () => {
    const number = twoHop(
      ({ frontBox, keyBox }) => frontBox?.route === 'ftp' && keyBox.route === 'snmp',
    );
    const shape = missionShape(number);
    const lines = showReport(number, SECRET, DEPLOYMENT_SECRETS).split('\n');
    const keySection = lines.indexOf(`  Key box:   ${shape.stem}-files`);
    const frontLines = lines.slice(0, keySection);
    const keyLines = lines.slice(keySection);
    const frontWord = plaintextFor(frontOf(shape).rootHash);
    const keyWord = plaintextFor(shape.keyBox.rootHash);

    expect(frontWord).not.toBe(keyWord);
    expect(frontLines).toContain(
      `    Leak:     ${missionLeakPath({ missionNumber: number, role: 'front' })}`,
    );
    expect(keyLines).toContain('    Leak:     /etc/snmp/snmpd.conf');
    // Through a boolean: a failing `toContain` would print the word.
    expect(frontLines.includes(`    Word:     ${frontWord}`)).toBe(true);
    expect(keyLines.includes(`    Word:     ${keyWord}`)).toBe(true);
  });

  it('keeps the database a key is kept in off the gateway, and never tags it a decoy', () => {
    // A database front box would forward its own 3306, so the front here is any other route.
    const number = twoHop(
      ({ frontBox, storage }) => storage === 'database' && frontBox?.route !== 'mysql',
    );
    const shape = missionShape(number);
    const lines = showReport(number, SECRET, undefined).split('\n');
    const keySection = lines.indexOf(`  Key box:   ${shape.stem}-files`);

    expect(lines.filter((line) => line.includes('-> key box'))).toEqual([]);
    expect(lines).not.toContain('  Forward:  :3306 -> front box :3306');
    const keyLines = lines.slice(keySection);
    const database = keyLines.filter((line) => line.endsWith(':3306'));

    expect(database).toHaveLength(1);
    expect(keyLines.filter((line) => line.endsWith('(decoy)'))).toHaveLength(
      shape.keyBox.decoys.length,
    );
    expect(lines).toContain('  Storage:  database, table api_keys');
  });
});

describe('showReport on a tamper job', () => {
  const SECRET = 'operator-test-secret';
  /** The first tamper job asking for `action` that `wanted` accepts, in `setting` when one is
   *  named. */
  const tamperJob = (
    action: RecordAction,
    wanted: (shape: MissionShape) => boolean,
    setting?: RecordSetting,
  ): number =>
    Array.from({ length: 8000 }, (_unused, index) => index * 256 + 2).find((candidate) => {
      const shape = missionShape(candidate);
      return (
        shape.kind === 'tamper' &&
        missionAction(candidate) === action &&
        (setting === undefined || missionSetting(candidate) === setting) &&
        wanted(shape)
      );
    })!;
  const SINGLE_HOP = tamperJob(
    'change',
    ({ frontBox, keyBox, storage }) =>
      frontBox === null && keyBox.route === 'hydra' && storage === 'database',
  );
  const TWO_HOP = tamperJob(
    'change',
    ({ frontBox, keyBox, storage }) =>
      frontBox !== null && keyBox.route === 'hydra' && storage === 'database',
  );
  const ERASE = tamperJob(
    'erase',
    ({ frontBox, storage }) => frontBox === null && storage === 'database',
  );
  const FILE_CHANGE = tamperJob('change', ({ storage }) => storage === 'file');
  const FILE_ERASE = tamperJob('erase', ({ storage }) => storage === 'file');

  /** The names a job's target row goes by, as the report lists them. */
  const namesOf = (missionNumber: number): string =>
    Object.values(missionRecords(missionNumber).target.namedBy).join(', ');

  /** The line naming the record a job asks changed or gone. */
  const askedLine = (missionNumber: number, indent: string): string => {
    const { target } = missionRecords(missionNumber);
    return target.action === 'erase'
      ? `${indent}Erase:    ${namesOf(missionNumber)}`
      : `${indent}Change:   ${namesOf(missionNumber)}: ${target.column} ${target.from} -> ${target.to}`;
  };

  /** What the report says the job is, and the record it asks changed, where a key job's
   *  storage, key path and key go. */
  const recordLines = (missionNumber: number, indent: string): readonly string[] => [
    `${indent}Storage:  database, table ${missionRecords(missionNumber).target.table}`,
    `${indent}Records:  /var/lib/mysql/data.json`,
    askedLine(missionNumber, indent),
  ];

  const kindLine = (missionNumber: number): string =>
    `  Kind:     tamper, ${missionSetting(missionNumber)}, ${missionAction(missionNumber)}`;

  it('prints the report line by line, the kind and the record in place of a key', () => {
    const shape = missionShape(SINGLE_HOP);
    const terms = missionTerms(SINGLE_HOP);

    expect(showReport(SINGLE_HOP, SECRET, undefined)).toBe(
      [
        `Contract ${SINGLE_HOP} at ${missionAddressForNumber(SINGLE_HOP)} (essid ${missionEssid(SINGLE_HOP)})`,
        `  Client:   ${terms.client.company} (${terms.client.handle}@emailit.io)`,
        `  Target:   ${terms.targetCompany}, ${shape.stem}-gw / ${shape.stem}-files`,
        `  Pay:      §${terms.pay.toLocaleString('en-US')}`,
        '  Template: single-hop',
        kindLine(SINGLE_HOP),
        '  Route:    hydra',
        ...shape.forwards.map(
          (forward, index) =>
            `  Forward:  :${forward.publicPort} -> key box :${forward.internalPort}` +
            (index >= shape.forwards.length - shape.keyBox.decoys.length ? ' (decoy)' : ''),
        ),
        '  Services:',
        ...shape.keyBox.services.map(
          (service) =>
            // The hydra route runs no daemon of its own: the database holding the records is the
            // one real service, and whatever else listens is a decoy.
            `    ${service.service} (${service.package} ${service.version}) :${service.port}` +
            (service.port === 3306 ? '' : ' (decoy)'),
        ),
        ...recordLines(SINGLE_HOP, '  '),
      ].join('\n'),
    );
  });

  it('prints the record in the key box section of a two-hop job, and no key', () => {
    const report = showReport(TWO_HOP, SECRET, undefined);
    const lines = report.split('\n');
    const keyBoxAt = lines.findIndex((line) => line.startsWith('  Key box:'));

    expect(lines).toContain(kindLine(TWO_HOP));
    expect(lines.slice(keyBoxAt)).toEqual(expect.arrayContaining([...recordLines(TWO_HOP, '  ')]));
    expect(report).not.toContain('Key:');
    expect(report).not.toContain('Key path:');
  });

  it('prints an erase job as one, with the names of the row it asks gone', () => {
    const lines = showReport(ERASE, SECRET, undefined).split('\n');
    const storageAt = lines.indexOf(recordLines(ERASE, '  ')[0] ?? '');

    expect(lines).toContain(kindLine(ERASE));
    expect(lines.slice(storageAt, storageAt + 3)).toEqual(recordLines(ERASE, '  '));
    expect(lines.some((line) => line.includes('Change:'))).toBe(false);
  });

  it.each(RECORD_SETTINGS)('names a %s job by its setting, its table and its row', (setting) => {
    const actions: readonly RecordAction[] =
      setting === 'payroll' ? ['change'] : ['change', 'erase'];
    for (const action of actions) {
      const missionNumber = tamperJob(action, ({ storage }) => storage === 'database', setting);
      const lines = showReport(missionNumber, SECRET, undefined).split('\n');

      expect(lines, `contract ${missionNumber}`).toContain(kindLine(missionNumber));
      expect(lines).toEqual(expect.arrayContaining([...recordLines(missionNumber, '  ')]));
    }
  });

  it('prints a job keeping its records in a file as one, with the file in place of a table', () => {
    for (const missionNumber of [FILE_CHANGE, FILE_ERASE]) {
      const { table } = missionRecords(missionNumber).target;
      const lines = showReport(missionNumber, SECRET, undefined).split('\n');
      const path = `/srv/${missionShape(missionNumber).stem}/records/${table}.csv`;
      const storageAt = lines.indexOf(`  Storage:  file, ${path}`);

      expect(storageAt, `contract ${missionNumber}`).toBeGreaterThan(0);
      expect(lines[storageAt + 1]).toBe(askedLine(missionNumber, '  '));
      expect(lines.some((line) => line.includes('Records:'))).toBe(false);
      expect(lines.some((line) => line.includes('table '))).toBe(false);
    }
  });
});

describe('showReport on a wipe job', () => {
  const SECRET = 'operator-test-secret';
  /** The first wipe job that `wanted` accepts, in `setting` when one is named. */
  const wipeJob = (wanted: (shape: MissionShape) => boolean, setting?: RecordSetting): number =>
    Array.from({ length: 8000 }, (_unused, index) => index * 256 + 2).find((candidate) => {
      const shape = missionShape(candidate);
      return (
        shape.kind === 'wipe' &&
        (setting === undefined || missionSetting(candidate) === setting) &&
        wanted(shape)
      );
    })!;
  // On the hydra route, so no leak follows the records at the end of the report.
  const DATABASE = wipeJob(
    ({ frontBox, keyBox, storage }) =>
      frontBox === null && keyBox.route === 'hydra' && storage === 'database',
  );
  const FILE = wipeJob(
    ({ frontBox, keyBox, storage }) =>
      frontBox === null && keyBox.route === 'hydra' && storage === 'file',
  );
  const TWO_HOP = wipeJob(({ frontBox, storage }) => frontBox !== null && storage === 'database');

  const kindLine = (missionNumber: number): string =>
    `  Kind:     wipe, ${missionSetting(missionNumber)}`;

  /** The table the job asks emptied. */
  const tableOf = (missionNumber: number): string =>
    missionRecords(missionNumber).tables[0]?.name ?? '';

  it('names the kind, the setting and the table the records are kept in, and prints no key', () => {
    const { stem } = missionShape(DATABASE);
    const report = showReport(DATABASE, SECRET, undefined);
    const lines = report.split('\n');

    expect(lines).toContain(kindLine(DATABASE));
    expect(lines).toContain(
      `  Target:   ${missionTerms(DATABASE).targetCompany}, ${stem}-gw / ${stem}-files`,
    );
    expect(lines.slice(-2)).toEqual([
      `  Storage:  database, table ${tableOf(DATABASE)}`,
      '  Records:  /var/lib/mysql/data.json',
    ]);
    expect(report).toContain('-> key box :');
    expect(report).not.toContain('Key:');
    expect(report).not.toContain('Change:');
    expect(report).not.toContain('Erase:');
  });

  it('names the file the target table is kept in, on a job keeping its records in files', () => {
    const path = `/srv/${missionShape(FILE).stem}/records/${tableOf(FILE)}.csv`;
    const lines = showReport(FILE, SECRET, undefined).split('\n');

    expect(lines).toContain(kindLine(FILE));
    expect(lines.at(-1)).toBe(`  Storage:  file, ${path}`);
    expect(lines.some((line) => line.includes('Records:'))).toBe(false);
  });

  it('prints the records under the key box of a two-hop job', () => {
    const lines = showReport(TWO_HOP, SECRET, undefined).split('\n');
    const keyBoxAt = lines.findIndex((line) => line.startsWith('  Key box:'));

    expect(lines).toContain(kindLine(TWO_HOP));
    expect(keyBoxAt).toBeGreaterThan(0);
    expect(lines.slice(keyBoxAt)).toContain(`  Storage:  database, table ${tableOf(TWO_HOP)}`);
  });

  it.each(RECORD_SETTINGS)(
    'names a job in the %s setting by that setting and its table',
    (setting) => {
      const missionNumber = wipeJob(({ storage }) => storage === 'database', setting);
      const lines = showReport(missionNumber, SECRET, undefined).split('\n');

      expect(lines).toContain(`  Kind:     wipe, ${setting}`);
      expect(lines).toContain(`  Storage:  database, table ${tableOf(missionNumber)}`);
    },
  );
});

describe('showReport on a sabotage job', () => {
  const SECRET = 'operator-test-secret';
  /** The first sabotage job `wanted` accepts. */
  const sabotageJob = (wanted: (shape: MissionShape) => boolean): number =>
    Array.from({ length: 8000 }, (_unused, index) => index * 256 + 2).find((candidate) => {
      const shape = missionShape(candidate);
      return shape.kind === 'sabotage' && wanted(shape);
    })!;
  /** The machine a sabotage job asks taken down, read off the board's line. */
  const machineOf = (missionNumber: number): string =>
    missionTerms(missionNumber).kind.replace(/^take down (a|an internal) /, '');
  const SINGLE_HOP = sabotageJob(
    ({ missionNumber, frontBox, keyBox }) =>
      frontBox === null && keyBox.route === 'hydra' && machineOf(missionNumber) === 'CCTV recorder',
  );
  const TWO_HOP = sabotageJob(
    ({ missionNumber, frontBox }) =>
      frontBox !== null && machineOf(missionNumber) === 'CCTV recorder',
  );

  it('prints the report line by line, the kind and the target in place of a key', () => {
    const shape = missionShape(SINGLE_HOP);
    const terms = missionTerms(SINGLE_HOP);

    expect(showReport(SINGLE_HOP, SECRET, undefined)).toBe(
      [
        `Contract ${SINGLE_HOP} at ${missionAddressForNumber(SINGLE_HOP)} (essid ${missionEssid(SINGLE_HOP)})`,
        `  Client:   ${terms.client.company} (${terms.client.handle}@emailit.io)`,
        `  Target:   ${terms.targetCompany}, ${shape.stem}-gw / ${shape.stem}-nvr`,
        `  Pay:      §${terms.pay.toLocaleString('en-US')}`,
        '  Template: single-hop',
        '  Kind:     sabotage, CCTV recorder',
        '  Route:    hydra',
        ...shape.forwards.map(
          (forward, index) =>
            `  Forward:  :${forward.publicPort} -> target :${forward.internalPort}` +
            (index >= shape.forwards.length - shape.keyBox.decoys.length ? ' (decoy)' : ''),
        ),
        '  Services:',
        ...shape.keyBox.services.map(
          // The hydra route runs no daemon of its own and the target keeps nothing, so whatever
          // listens is a decoy.
          (service) =>
            `    ${service.service} (${service.package} ${service.version}) :${service.port} (decoy)`,
        ),
      ].join('\n'),
    );
  });

  it('names the target box by its hostname on a two-hop job, and prints no key', () => {
    const { stem } = missionShape(TWO_HOP);
    const report = showReport(TWO_HOP, SECRET, undefined);
    const lines = report.split('\n');

    expect(lines).toContain('  Kind:     sabotage, CCTV recorder');
    expect(lines).toContain(`  Target box: ${stem}-nvr`);
    expect(report).not.toContain('Key');
    expect(report).not.toContain('Storage:');
  });

  it.each([
    ['CCTV recorder', 'nvr'],
    ['backup server', 'backup'],
    ['monitoring station', 'mon'],
    ['build server', 'ci'],
    ['licence server', 'lic'],
    ['door-access controller', 'access'],
    ['billing server', 'billing'],
  ])('prints a job taking down a %s and its box, named -%s', (machine, suffix) => {
    const missionNumber = sabotageJob(
      ({ missionNumber: candidate, frontBox }) =>
        frontBox !== null && machineOf(candidate) === machine,
    );
    const lines = showReport(missionNumber, SECRET, undefined).split('\n');

    expect(lines).toContain(`  Kind:     sabotage, ${machine}`);
    expect(lines).toContain(`  Target box: ${missionShape(missionNumber).stem}-${suffix}`);
  });
});

describe('showReport on a credential job', () => {
  const SECRET = 'operator-test-secret';
  /** The first credential job on a build server `wanted` accepts. */
  const credentialJobWhere = (wanted: (shape: MissionShape) => boolean): number =>
    Array.from({ length: 16000 }, (_unused, index) => index * 256 + 2).find((candidate) => {
      const shape = missionShape(candidate);
      return (
        shape.kind === 'credential' &&
        missionTerms(candidate).kind.endsWith(' build server') &&
        wanted(shape)
      );
    })!;
  const SINGLE_HOP = credentialJobWhere(({ frontBox }) => frontBox === null);
  const TWO_HOP = credentialJobWhere(({ frontBox }) => frontBox !== null);

  it('names the kind and the machine, calls the slot the target, and prints no key', () => {
    const { stem } = missionShape(SINGLE_HOP);
    const report = showReport(SINGLE_HOP, SECRET, undefined);
    const lines = report.split('\n');

    expect(lines).toContain('  Kind:     credential, build server');
    expect(lines).toContain(
      `  Target:   ${missionTerms(SINGLE_HOP).targetCompany}, ${stem}-gw / ${stem}-ci`,
    );
    expect(report).toContain('-> target :');
    expect(report).not.toContain('Key');
    expect(report).not.toContain('Storage:');
  });

  it('names the target box by its hostname on a two-hop job', () => {
    const { stem } = missionShape(TWO_HOP);
    const report = showReport(TWO_HOP, SECRET, undefined);
    const lines = report.split('\n');

    expect(lines).toContain('  Kind:     credential, build server');
    expect(lines).toContain(`  Target box: ${stem}-ci`);
    expect(report).not.toContain('Key');
  });
});

describe('showReport on a backdoor job', () => {
  const SECRET = 'operator-test-secret';
  /** The first backdoor job `wanted` accepts. */
  const backdoorJobWhere = (wanted: (shape: MissionShape) => boolean): number =>
    Array.from({ length: 8000 }, (_unused, index) => index * 256 + 2).find((candidate) => {
      const shape = missionShape(candidate);
      return shape.kind === 'backdoor' && wanted(shape);
    })!;
  /** The machine a backdoor job wants a way into, read off the board's line. */
  const machineOf = (missionNumber: number): string =>
    missionTerms(missionNumber).kind.replace(/^plant a backdoor on (a|an internal) /, '');
  const SINGLE_HOP = backdoorJobWhere(
    ({ missionNumber, frontBox, keyBox }) =>
      frontBox === null && keyBox.route === 'hydra' && machineOf(missionNumber) === 'build server',
  );
  const TWO_HOP = backdoorJobWhere(
    ({ missionNumber, frontBox }) =>
      frontBox !== null && machineOf(missionNumber) === 'build server',
  );

  it('prints the report line by line, the kind, the target and the port in place of a key', () => {
    const shape = missionShape(SINGLE_HOP);
    const terms = missionTerms(SINGLE_HOP);

    expect(showReport(SINGLE_HOP, SECRET, undefined)).toBe(
      [
        `Contract ${SINGLE_HOP} at ${missionAddressForNumber(SINGLE_HOP)} (essid ${missionEssid(SINGLE_HOP)})`,
        `  Client:   ${terms.client.company} (${terms.client.handle}@emailit.io)`,
        `  Target:   ${terms.targetCompany}, ${shape.stem}-gw / ${shape.stem}-ci`,
        `  Pay:      §${terms.pay.toLocaleString('en-US')}`,
        '  Template: single-hop',
        '  Kind:     backdoor, build server',
        '  Route:    hydra',
        ...shape.forwards.map(
          (forward, index) =>
            `  Forward:  :${forward.publicPort} -> target :${forward.internalPort}` +
            (index >= shape.forwards.length - shape.keyBox.decoys.length ? ' (decoy)' : ''),
        ),
        '  Services:',
        ...shape.keyBox.services.map(
          // The hydra route runs no daemon of its own and the target keeps nothing, so whatever
          // listens is a decoy.
          (service) =>
            `    ${service.service} (${service.package} ${service.version}) :${service.port} (decoy)`,
        ),
        `  Port:     ${backdoorJob(SINGLE_HOP).port}`,
      ].join('\n'),
    );
  });

  it('names the target box by its hostname on a two-hop job, with the port, and prints no key', () => {
    const { stem } = missionShape(TWO_HOP);
    const report = showReport(TWO_HOP, SECRET, undefined);
    const lines = report.split('\n');

    expect(lines).toContain('  Kind:     backdoor, build server');
    expect(lines).toContain(`  Target box: ${stem}-ci`);
    expect(lines).toContain(`  Port:     ${backdoorJob(TWO_HOP).port}`);
    expect(report).not.toContain('Key');
    expect(report).not.toContain('Storage:');
  });
});

describe('showReport on a chain job', () => {
  const SECRET = 'operator-test-secret';
  /** The first chain job whose last step is `final`, and that `wanted` accepts. */
  const chainEndingIn = (
    final: ChainFinal,
    wanted: (shape: MissionShape) => boolean = () => true,
  ): number =>
    Array.from({ length: 8000 }, (_unused, index) => index * 256 + 2).find((candidate) => {
      const shape = missionShape(candidate);
      return shape.kind === 'chain' && chainFinal(candidate) === final && wanted(shape);
    })!;
  const TAKING_DOWN = chainEndingIn('sabotage');
  const DESTROYING = chainEndingIn('destroy');
  const WIPING = chainEndingIn('wipe', ({ storage }) => storage === 'database');

  it('names the last step and the machine to take down, the port the listener holds on the front box, and no key', () => {
    const { stem } = missionShape(TAKING_DOWN);
    const { role, port } = chainJob(TAKING_DOWN);
    const report = showReport(TAKING_DOWN, SECRET, undefined);
    const lines = report.split('\n');

    expect(lines).toContain('  Template: two-hop');
    expect(lines).toContain(`  Kind:     chain, sabotage, ${role.noun}`);
    expect(lines).toContain(`  Listener: :${port} on the front box`);
    expect(lines).toContain(`  Target box: ${stem}-${role.suffix}`);
    expect(report).not.toContain('Key');
    expect(report).not.toContain('Storage:');
    expect(report).not.toContain('File:');
  });

  it('names the last step and the item to destroy, with its path and size under the target box', () => {
    const { stem } = missionShape(DESTROYING);
    const lines = showReport(DESTROYING, SECRET, undefined).split('\n');
    const size = missionFileContent(DESTROYING, SECRET).length.toLocaleString('en-US');

    expect(lines).toContain(`  Kind:     chain, destroy, ${missionFileItem(DESTROYING).noun}`);
    expect(lines).toContain(`  Listener: :${chainJob(DESTROYING).port} on the front box`);
    expect(lines).toContain(`  Target box: ${stem}-files`);
    expect(lines.at(-1)).toBe(`  File:     ${missionFilePath(DESTROYING)}, ${size} bytes`);
  });

  it('names the last step and the setting to wipe, with the table the records are kept in under the target box', () => {
    const { stem } = missionShape(WIPING);
    const lines = showReport(WIPING, SECRET, undefined).split('\n');

    expect(lines).toContain(`  Kind:     chain, wipe, ${missionSetting(WIPING)}`);
    expect(lines).toContain(`  Listener: :${chainJob(WIPING).port} on the front box`);
    expect(lines).toContain(`  Target box: ${stem}-files`);
    expect(lines.slice(-2)).toEqual([
      `  Storage:  database, table ${missionRecords(WIPING).tables[0]?.name}`,
      '  Records:  /var/lib/mysql/data.json',
    ]);
  });
});

describe('showReport on a portforward job', () => {
  const SECRET = 'operator-test-secret';
  const CUSTOMER_DATABASE = Array.from({ length: 8000 }, (_unused, index) => index * 256 + 2).find(
    (candidate) =>
      missionShape(candidate).routerRoute === 'hydra' &&
      portforwardJob(candidate).machine.noun === 'customer database',
  )!;
  const ON_FIRMWARE = Array.from({ length: 8000 }, (_unused, index) => index * 256 + 2).find(
    (candidate) => missionShape(candidate).routerRoute === 'msfconsole',
  )!;

  it('prints the report line by line: the machine and the forward asked for, the router route, and a sealed target', () => {
    const shape = missionShape(CUSTOMER_DATABASE);
    const terms = missionTerms(CUSTOMER_DATABASE);
    const { publicPort } = portforwardJob(CUSTOMER_DATABASE);
    const [mysql, ...decoys] = shape.keyBox.services;

    expect(showReport(CUSTOMER_DATABASE, SECRET, undefined)).toBe(
      [
        `Contract ${CUSTOMER_DATABASE} at ${missionAddressForNumber(CUSTOMER_DATABASE)} (essid ${missionEssid(CUSTOMER_DATABASE)})`,
        `  Client:   ${terms.client.company} (${terms.client.handle}@emailit.io)`,
        `  Target:   ${terms.targetCompany}, ${shape.stem}-gw / ${shape.stem}-db`,
        `  Pay:      §${terms.pay.toLocaleString('en-US')}`,
        '  Template: single-hop',
        `  Kind:     portforward, customer database, :${publicPort} -> :3306`,
        '  Router:   hydra',
        '  Route:    none (sealed)',
        // The router forwards only decoys: the forward asked for is the job.
        ...shape.forwards.map(
          (forward) =>
            `  Forward:  :${forward.publicPort} -> target :${forward.internalPort} (decoy)`,
        ),
        '  Services:',
        `    mysql (mysql ${mysql?.version}) :3306`,
        ...decoys.map(
          (service) =>
            `    ${service.service} (${service.package} ${service.version}) :${service.port} (decoy)`,
        ),
      ].join('\n'),
    );
  });

  it("names the router's vendor and the firmware release it falls through on the msfconsole route", () => {
    const { routerVendor, gatewayVersions } = missionShape(ON_FIRMWARE);
    const vendor = routerVendor ?? 'mikrotik';
    const lines = showReport(ON_FIRMWARE, SECRET, undefined).split('\n');

    expect(lines[6]).toBe(
      `  Router:   msfconsole, ${vendor} ${gatewayVersions[firmwarePackageOf(vendor)]}`,
    );
  });
});

describe('showReport on a close-the-door job', () => {
  const SECRET = 'operator-test-secret';
  const CLOSE_DOOR = Array.from({ length: 8000 }, (_unused, index) => index * 256 + 2).find(
    (candidate) =>
      missionShape(candidate).kind === 'closedoor' &&
      closeDoorJob(candidate).machine.noun === 'customer database',
  )!;

  it('prints the report line by line: the machine and the rogue forward, the router handed over with its login, every forward marked rogue or kept, and a sealed target', () => {
    const shape = missionShape(CLOSE_DOOR);
    const terms = missionTerms(CLOSE_DOOR);
    const { publicPort } = closeDoorJob(CLOSE_DOOR);
    const [mysql, ...decoys] = shape.keyBox.services;

    expect(showReport(CLOSE_DOOR, SECRET, DEPLOYMENT_SECRETS)).toBe(
      [
        `Contract ${CLOSE_DOOR} at ${missionAddressForNumber(CLOSE_DOOR)} (essid ${missionEssid(CLOSE_DOOR)})`,
        `  Client:   ${terms.client.company} (${terms.client.handle}@emailit.io)`,
        `  Target:   ${terms.targetCompany}, ${shape.stem}-gw / ${shape.stem}-db`,
        `  Pay:      §${terms.pay.toLocaleString('en-US')}`,
        '  Template: single-hop',
        `  Kind:     closedoor, customer database, :${publicPort} -> :3306`,
        '  Router:   none (handed over)',
        `  Login:    root / ${plaintextFor(shape.gatewayAdminHash)}`,
        '  Route:    none (sealed)',
        // In the order the router's rules hold them, so the report shows where the rogue one is.
        ...shape.forwards.map(
          (forward) =>
            `  Forward:  :${forward.publicPort} -> target :${forward.internalPort}` +
            (forward.publicPort === publicPort ? ' (rogue)' : ' (keep)'),
        ),
        '  Services:',
        `    mysql (mysql ${mysql?.version}) :3306`,
        ...decoys.map(
          (service) =>
            `    ${service.service} (${service.package} ${service.version}) :${service.port} (decoy)`,
        ),
      ].join('\n'),
    );
  });

  it("says the router's word cannot be read without the pools", () => {
    expect(showReport(CLOSE_DOOR, SECRET, undefined).split('\n')).toContain(
      '  Login:    root / (JSHACK_SECRETS is not set)',
    );
  });
});

describe('showReport on a cleanup job', () => {
  const SECRET = 'operator-test-secret';
  const cleanupWhere = (twoHop: boolean): number =>
    Array.from({ length: 8000 }, (_unused, index) => index * 256 + 2).find((candidate) => {
      const shape = missionShape(candidate);
      return shape.kind === 'cleanup' && (shape.frontBox !== null) === twoHop;
    })!;
  const SINGLE_HOP = cleanupWhere(false);
  const TWO_HOP = cleanupWhere(true);

  /** The lines that close a cleanup report: the port, then what the intruder left and where. */
  const plantLines = (missionNumber: number): readonly string[] => {
    const { implant, decoys } = cleanupPlant(missionNumber, SECRET);
    return [
      `  Port:     ${cleanupJob(missionNumber).port}`,
      `  Implant:  ${implant.path}, ${implant.family}${implant.binary ? ', binary' : ''}`,
      `  Decoys:   ${decoys.map(({ path }) => path).join(', ')}`,
    ];
  };

  it('prints the report line by line: the machine, the login handed over, the port and the implant with its decoys', () => {
    const shape = missionShape(SINGLE_HOP);
    const terms = missionTerms(SINGLE_HOP);
    const { role } = cleanupJob(SINGLE_HOP);
    const decoyPorts = shape.forwards
      .slice(shape.forwards.length - shape.keyBox.decoys.length)
      .map(({ internalPort }) => internalPort);

    expect(showReport(SINGLE_HOP, SECRET, DEPLOYMENT_SECRETS)).toBe(
      [
        `Contract ${SINGLE_HOP} at ${missionAddressForNumber(SINGLE_HOP)} (essid ${missionEssid(SINGLE_HOP)})`,
        `  Client:   ${terms.client.company} (${terms.client.handle}@emailit.io)`,
        `  Target:   ${terms.targetCompany}, ${shape.stem}-gw / ${shape.stem}-${role.suffix}`,
        `  Pay:      §${terms.pay.toLocaleString('en-US')}`,
        '  Template: single-hop',
        `  Kind:     cleanup, ${role.noun}`,
        '  Route:    none (handed over)',
        ...shape.forwards.map(
          (forward, index) =>
            `  Forward:  :${forward.publicPort} -> target :${forward.internalPort}` +
            (index >= shape.forwards.length - shape.keyBox.decoys.length ? ' (decoy)' : ''),
        ),
        '  Services:',
        ...shape.keyBox.services.map(
          (service) =>
            `    ${service.service} (${service.package} ${service.version}) :${service.port}` +
            (decoyPorts.includes(service.port) ? ' (decoy)' : ''),
        ),
        `  Login:    root / ${plaintextFor(shape.keyBox.rootHash)}`,
        ...plantLines(SINGLE_HOP),
      ].join('\n'),
    );
  });

  it('hands over a login on each box of a two-hop job, the implant under the target box', () => {
    const { stem, frontBox, keyBox } = missionShape(TWO_HOP);
    const { role } = cleanupJob(TWO_HOP);
    const lines = showReport(TWO_HOP, SECRET, DEPLOYMENT_SECRETS).split('\n');
    const frontAt = lines.indexOf(`  Front box: ${stem}-web`);
    const targetAt = lines.indexOf(`  Target box: ${stem}-${role.suffix}`);

    expect(lines.filter((line) => line === '    Route:    none (handed over)')).toHaveLength(2);
    expect(
      lines.indexOf(`    Login:    root / ${plaintextFor(frontBox!.rootHash)}`),
    ).toBeGreaterThan(frontAt);
    expect(lines.indexOf(`    Login:    root / ${plaintextFor(keyBox.rootHash)}`)).toBeGreaterThan(
      targetAt,
    );
    expect(frontAt).toBeGreaterThan(-1);
    expect(targetAt).toBeGreaterThan(frontAt);
    expect(lines.slice(-3)).toEqual(plantLines(TWO_HOP));
  });

  it('says the login words cannot be read without the pools, and prints no key', () => {
    const report = showReport(SINGLE_HOP, SECRET, undefined);

    expect(report.split('\n')).toContain('  Login:    root / (JSHACK_SECRETS is not set)');
    expect(report).not.toContain('Key');
    expect(report).not.toContain('Storage:');
  });
});

describe('showReport on a lock-them-out job', () => {
  const SECRET = 'operator-test-secret';
  const lockoutWhere = (twoHop: boolean): number =>
    Array.from({ length: 8000 }, (_unused, index) => index * 256 + 2).find((candidate) => {
      const shape = missionShape(candidate);
      return shape.kind === 'lockout' && (shape.frontBox !== null) === twoHop;
    })!;
  const SINGLE_HOP = lockoutWhere(false);
  const TWO_HOP = lockoutWhere(true);

  /** The line that closes a lock-them-out report: the target's accounts in the order its
   *  `/etc/passwd` holds them, the one the intruder added tagged. */
  const accountsLine = (missionNumber: number): string => {
    const { account } = lockoutJob(missionNumber);
    const etc = buildMissionKeyBoxFs(missionNumber).entries.get('etc');
    const passwd = etc?.kind === 'directory' ? etc.entries.get('passwd') : undefined;
    const names = (passwd?.kind === 'file' ? passwd.content : '')
      .trimEnd()
      .split('\n')
      .map((row) => row.split(':')[0]);
    return `  Accounts: ${names.map((name) => (name === account ? `${name} (intruder)` : name)).join(', ')}`;
  };

  it('prints the report line by line: the machine, the leaked word handed over, and the accounts with the intruder tagged', () => {
    const shape = missionShape(SINGLE_HOP);
    const terms = missionTerms(SINGLE_HOP);
    const { role } = lockoutJob(SINGLE_HOP);
    const decoyPorts = shape.forwards
      .slice(shape.forwards.length - shape.keyBox.decoys.length)
      .map(({ internalPort }) => internalPort);

    expect(showReport(SINGLE_HOP, SECRET, DEPLOYMENT_SECRETS)).toBe(
      [
        `Contract ${SINGLE_HOP} at ${missionAddressForNumber(SINGLE_HOP)} (essid ${missionEssid(SINGLE_HOP)})`,
        `  Client:   ${terms.client.company} (${terms.client.handle}@emailit.io)`,
        `  Target:   ${terms.targetCompany}, ${shape.stem}-gw / ${shape.stem}-${role.suffix}`,
        `  Pay:      §${terms.pay.toLocaleString('en-US')}`,
        '  Template: single-hop',
        `  Kind:     lockout, ${role.noun}`,
        '  Route:    none (handed over)',
        ...shape.forwards.map(
          (forward, index) =>
            `  Forward:  :${forward.publicPort} -> target :${forward.internalPort}` +
            (index >= shape.forwards.length - shape.keyBox.decoys.length ? ' (decoy)' : ''),
        ),
        '  Services:',
        ...shape.keyBox.services.map(
          (service) =>
            `    ${service.service} (${service.package} ${service.version}) :${service.port}` +
            (decoyPorts.includes(service.port) ? ' (decoy)' : ''),
        ),
        `  Login:    root / ${plaintextFor(shape.keyBox.rootHash)}`,
        accountsLine(SINGLE_HOP),
      ].join('\n'),
    );
  });

  it('hands over a login on each box of a two-hop job, the accounts under the target box', () => {
    const { stem, frontBox, keyBox } = missionShape(TWO_HOP);
    const { role } = lockoutJob(TWO_HOP);
    const lines = showReport(TWO_HOP, SECRET, DEPLOYMENT_SECRETS).split('\n');
    const frontAt = lines.indexOf(`  Front box: ${stem}-web`);
    const targetAt = lines.indexOf(`  Target box: ${stem}-${role.suffix}`);

    expect(lines.filter((line) => line === '    Route:    none (handed over)')).toHaveLength(2);
    expect(
      lines.indexOf(`    Login:    root / ${plaintextFor(frontBox!.rootHash)}`),
    ).toBeGreaterThan(frontAt);
    expect(lines.indexOf(`    Login:    root / ${plaintextFor(keyBox.rootHash)}`)).toBeGreaterThan(
      targetAt,
    );
    expect(frontAt).toBeGreaterThan(-1);
    expect(targetAt).toBeGreaterThan(frontAt);
    expect(lines.at(-1)).toBe(accountsLine(TWO_HOP));
  });

  it('says the login words cannot be read without the pools, and prints no key', () => {
    const report = showReport(SINGLE_HOP, SECRET, undefined);

    expect(report.split('\n')).toContain('  Login:    root / (JSHACK_SECRETS is not set)');
    expect(report).not.toContain('Key');
    expect(report).not.toContain('Storage:');
  });
});

describe('showReport on a patch-it job', () => {
  const SECRET = 'operator-test-secret';
  const patchWhere = (twoHop: boolean): number =>
    Array.from({ length: 8000 }, (_unused, index) => index * 256 + 2).find((candidate) => {
      const shape = missionShape(candidate);
      return shape.kind === 'patch' && (shape.frontBox !== null) === twoHop;
    })!;
  const SINGLE_HOP = patchWhere(false);
  const TWO_HOP = patchWhere(true);

  /** The lines that close a patch-it report: every package on the target in the order its
   *  manifest holds them, the holed one tagged. */
  const packageLines = (missionNumber: number): readonly string[] => {
    const hole = patchHole(missionNumber);
    const rows = parseDpkgVersions(readDpkgStatus(buildMissionKeyBoxFs(missionNumber)));
    return [
      '  Packages:',
      ...[...rows].map(
        ([pkg, version]) => `    ${pkg} ${version}${pkg === hole.package ? ' (hole)' : ''}`,
      ),
    ];
  };

  it('prints the report line by line: the machine and its hole, the login handed over, and the packages with the hole tagged', () => {
    const shape = missionShape(SINGLE_HOP);
    const terms = missionTerms(SINGLE_HOP);
    const { role } = patchJob(SINGLE_HOP);
    const hole = patchHole(SINGLE_HOP);
    const decoyPorts = shape.forwards
      .slice(shape.forwards.length - shape.keyBox.decoys.length)
      .map(({ internalPort }) => internalPort);

    expect(showReport(SINGLE_HOP, SECRET, DEPLOYMENT_SECRETS)).toBe(
      [
        `Contract ${SINGLE_HOP} at ${missionAddressForNumber(SINGLE_HOP)} (essid ${missionEssid(SINGLE_HOP)})`,
        `  Client:   ${terms.client.company} (${terms.client.handle}@emailit.io)`,
        `  Target:   ${terms.targetCompany}, ${shape.stem}-gw / ${shape.stem}-${role.suffix}`,
        `  Pay:      §${terms.pay.toLocaleString('en-US')}`,
        '  Template: single-hop',
        `  Kind:     patch, ${role.noun}, ${hole.package} ${hole.version}`,
        '  Route:    none (handed over)',
        ...shape.forwards.map(
          (forward, index) =>
            `  Forward:  :${forward.publicPort} -> target :${forward.internalPort}` +
            (index >= shape.forwards.length - shape.keyBox.decoys.length ? ' (decoy)' : ''),
        ),
        '  Services:',
        ...shape.keyBox.services.map(
          (service) =>
            `    ${service.service} (${service.package} ${service.version}) :${service.port}` +
            (decoyPorts.includes(service.port) ? ' (decoy)' : ''),
        ),
        `  Login:    root / ${plaintextFor(shape.keyBox.rootHash)}`,
        ...packageLines(SINGLE_HOP),
      ].join('\n'),
    );
  });

  it('hands over a login on each box of a two-hop job, the packages under the target box', () => {
    const { stem, frontBox, keyBox } = missionShape(TWO_HOP);
    const { role } = patchJob(TWO_HOP);
    const lines = showReport(TWO_HOP, SECRET, DEPLOYMENT_SECRETS).split('\n');
    const frontAt = lines.indexOf(`  Front box: ${stem}-web`);
    const targetAt = lines.indexOf(`  Target box: ${stem}-${role.suffix}`);
    const expected = packageLines(TWO_HOP);

    expect(lines.filter((line) => line === '    Route:    none (handed over)')).toHaveLength(2);
    expect(
      lines.indexOf(`    Login:    root / ${plaintextFor(frontBox!.rootHash)}`),
    ).toBeGreaterThan(frontAt);
    expect(lines.indexOf(`    Login:    root / ${plaintextFor(keyBox.rootHash)}`)).toBeGreaterThan(
      targetAt,
    );
    expect(frontAt).toBeGreaterThan(-1);
    expect(targetAt).toBeGreaterThan(frontAt);
    expect(lines.slice(-expected.length)).toEqual(expected);
  });

  it('says the login words cannot be read without the pools, and prints no key', () => {
    const report = showReport(SINGLE_HOP, SECRET, undefined);

    expect(report.split('\n')).toContain('  Login:    root / (JSHACK_SECRETS is not set)');
    expect(report).not.toContain('Key');
    expect(report).not.toContain('Storage:');
  });
});

describe('showReport on a restore-the-record job', () => {
  const SECRET = 'operator-test-secret';
  const restoreWhere = (
    storage: 'database' | 'file',
    twoHop: boolean,
    wanted: (shape: MissionShape) => boolean = () => true,
  ): number =>
    Array.from({ length: 8000 }, (_unused, index) => index * 256 + 2).find((candidate) => {
      const shape = missionShape(candidate);
      return (
        shape.kind === 'restore' &&
        shape.storage === storage &&
        (shape.frontBox !== null) === twoHop &&
        wanted(shape)
      );
    })!;
  const IN_DATABASE = restoreWhere('database', false);
  // A database decoy beside records kept in files keeps nothing of theirs, so its login is never
  // handed over.
  const IN_FILES = restoreWhere('file', false, ({ keyBox }) => keyBox.decoys.includes('mysql'));
  const TWO_HOP = restoreWhere('database', true);

  /** The application account a restore target's database answers to, as the box generates it. */
  const accountOf = (missionNumber: number): string =>
    databaseIn(buildMissionKeyBoxFs(missionNumber))!.credentials.find(
      ({ userType }) => userType === 'user',
    )!.username;

  /** The one change to undo, as the report sets it out: the row, then the value back to front. */
  const restoreLine = (missionNumber: number): string => {
    const { target } = missionRecords(missionNumber);
    if (target.action !== 'change') throw new Error('a restore job undoes a change');
    const names = Object.values(target.namedBy).join(', ');
    return `  Restore:  ${names}: ${target.column} ${target.to} -> ${target.from}`;
  };

  const addedLine = (missionNumber: number): string => {
    const count = rowsAddedSince(missionNumber);
    return `  Added since: ${count} ${count === 1 ? 'row' : 'rows'}`;
  };

  it('prints the report line by line: the setting, both logins handed over, the records, the change to undo, the backup and the rows added since', () => {
    const shape = missionShape(IN_DATABASE);
    const terms = missionTerms(IN_DATABASE);
    const { table } = missionRecords(IN_DATABASE).target;
    const decoyPorts = shape.forwards
      .slice(shape.forwards.length - shape.keyBox.decoys.length)
      .map(({ internalPort }) => internalPort);

    expect(showReport(IN_DATABASE, SECRET, DEPLOYMENT_SECRETS)).toBe(
      [
        `Contract ${IN_DATABASE} at ${missionAddressForNumber(IN_DATABASE)} (essid ${missionEssid(IN_DATABASE)})`,
        `  Client:   ${terms.client.company} (${terms.client.handle}@emailit.io)`,
        `  Target:   ${terms.targetCompany}, ${shape.stem}-gw / ${shape.stem}-files`,
        `  Pay:      §${terms.pay.toLocaleString('en-US')}`,
        '  Template: single-hop',
        `  Kind:     restore, ${missionSetting(IN_DATABASE)}`,
        '  Route:    none (handed over)',
        ...shape.forwards.map(
          (forward, index) =>
            `  Forward:  :${forward.publicPort} -> target :${forward.internalPort}` +
            (index >= shape.forwards.length - shape.keyBox.decoys.length ? ' (decoy)' : ''),
        ),
        '  Services:',
        ...shape.keyBox.services.map(
          (service) =>
            `    ${service.service} (${service.package} ${service.version}) :${service.port}` +
            (decoyPorts.includes(service.port) ? ' (decoy)' : ''),
        ),
        `  Login:    root / ${plaintextFor(shape.keyBox.rootHash)}`,
        `  Database: ${accountOf(IN_DATABASE)} / ${plaintextFor(shape.keyBox.database!.accountHash)}`,
        `  Storage:  database, table ${table}`,
        '  Records:  /var/lib/mysql/data.json',
        restoreLine(IN_DATABASE),
        `  Backup:   /var/backups/${shape.stem}-records.sql`,
        addedLine(IN_DATABASE),
      ].join('\n'),
    );
  });

  it('hands over root alone where the records are kept in files, and points at the backup of the table', () => {
    const { stem } = missionShape(IN_FILES);
    const { table } = missionRecords(IN_FILES).target;
    const lines = showReport(IN_FILES, SECRET, DEPLOYMENT_SECRETS).split('\n');

    expect(lines.filter((line) => line.includes('Database:'))).toEqual([]);
    expect(lines.slice(-4)).toEqual([
      `  Storage:  file, /srv/${stem}/records/${table}.csv`,
      restoreLine(IN_FILES),
      `  Backup:   /var/backups/records/${table}.csv`,
      addedLine(IN_FILES),
    ]);
  });

  it('hands over root on each box of a two-hop job, the database login under the target box', () => {
    const { stem, frontBox, keyBox } = missionShape(TWO_HOP);
    const lines = showReport(TWO_HOP, SECRET, DEPLOYMENT_SECRETS).split('\n');
    const frontAt = lines.indexOf(`  Front box: ${stem}-web`);
    const targetAt = lines.indexOf(`  Target box: ${stem}-files`);
    const targetLoginAt = lines.indexOf(`    Login:    root / ${plaintextFor(keyBox.rootHash)}`);

    expect(frontAt).toBeGreaterThan(-1);
    expect(targetAt).toBeGreaterThan(frontAt);
    expect(lines.filter((line) => line === '    Route:    none (handed over)')).toHaveLength(2);
    expect(
      lines.indexOf(`    Login:    root / ${plaintextFor(frontBox!.rootHash)}`),
    ).toBeGreaterThan(frontAt);
    expect(targetLoginAt).toBeGreaterThan(targetAt);
    expect(lines[targetLoginAt + 1]).toBe(
      `    Database: ${accountOf(TWO_HOP)} / ${plaintextFor(keyBox.database!.accountHash)}`,
    );
    expect(lines.filter((line) => line.includes('Database:'))).toHaveLength(1);
    expect(lines.at(-1)).toBe(addedLine(TWO_HOP));
  });

  it('says the login words cannot be read without the pools, and prints no key', () => {
    const lines = showReport(IN_DATABASE, SECRET, undefined).split('\n');

    expect(lines).toContain('  Login:    root / (JSHACK_SECRETS is not set)');
    expect(lines).toContain(`  Database: ${accountOf(IN_DATABASE)} / (JSHACK_SECRETS is not set)`);
    expect(lines.join('\n')).not.toContain('Key');
  });
});

describe('showReport on a forensics job', () => {
  const SECRET = 'operator-test-secret';
  const forensicsWhere = (twoHop: boolean, namesDropHost: boolean): number =>
    Array.from({ length: 8000 }, (_unused, index) => index * 256 + 2).find((candidate) => {
      const shape = missionShape(candidate);
      return (
        shape.kind === 'forensics' &&
        (shape.frontBox !== null) === twoHop &&
        (forensicsIntruder(candidate, SECRET).card.dropHost !== null) === namesDropHost
      );
    })!;
  const SINGLE_HOP = forensicsWhere(false, false);
  const DROP_HOST = forensicsWhere(false, true);
  const TWO_HOP = forensicsWhere(true, false);

  const POSTED_AT = Date.UTC(2026, 10, 20, 14, 30, 0);
  const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');

  /** When the intruder got into the machine facing the internet, read off its rotated log. */
  const breakInOf = (missionNumber: number): string => {
    const { origin } = forensicsIntruder(missionNumber, SECRET);
    const edge = missionShape(missionNumber).frontBox === null ? 'key' : 'front';
    const log =
      missionFiles(
        { missionNumber, role: edge },
        { keySecret: SECRET, rawSecrets: undefined },
        POSTED_AT,
      ).find(({ path }) => path === '/var/log/auth.log.1')?.content ?? '';
    const line = log
      .split('\n')
      .find((each) => each.endsWith(`Accepted password for root from ${origin}`));
    const [, month, day, time] = /^(\w{3}) ([ \d]\d) (\d\d:\d\d:\d\d)/.exec(line ?? '') ?? [];
    const date = `2026-${String(MONTHS.indexOf(month ?? '') + 1).padStart(2, '0')}-${String(Number(day)).padStart(2, '0')}`;
    return `  Break-in: ${date} ${time} UTC`;
  };

  /** The lines that close a forensics report: who broke in, the card they left, and when. */
  const intruderLines = (missionNumber: number): readonly string[] => {
    const { handle, origin, card } = forensicsIntruder(missionNumber, SECRET);
    return [
      `  Intruder: ${handle} from ${origin}`,
      `  Card:     ${card.path}${card.dropHost === null ? '' : `, drop ${card.dropHost}`}`,
      breakInOf(missionNumber),
    ];
  };

  it('prints the report line by line: the machine, the login handed over, who broke in, their card and when', () => {
    const shape = missionShape(SINGLE_HOP);
    const terms = missionTerms(SINGLE_HOP);
    const { role } = forensicsJob(SINGLE_HOP);
    const decoyPorts = shape.forwards
      .slice(shape.forwards.length - shape.keyBox.decoys.length)
      .map(({ internalPort }) => internalPort);

    expect(showReport(SINGLE_HOP, SECRET, DEPLOYMENT_SECRETS, POSTED_AT)).toBe(
      [
        `Contract ${SINGLE_HOP} at ${missionAddressForNumber(SINGLE_HOP)} (essid ${missionEssid(SINGLE_HOP)})`,
        `  Client:   ${terms.client.company} (${terms.client.handle}@emailit.io)`,
        `  Target:   ${terms.targetCompany}, ${shape.stem}-gw / ${shape.stem}-${role.suffix}`,
        `  Pay:      §${terms.pay.toLocaleString('en-US')}`,
        '  Template: single-hop',
        `  Kind:     forensics, ${role.noun}`,
        '  Route:    none (handed over)',
        ...shape.forwards.map(
          (forward, index) =>
            `  Forward:  :${forward.publicPort} -> target :${forward.internalPort}` +
            (index >= shape.forwards.length - shape.keyBox.decoys.length ? ' (decoy)' : ''),
        ),
        '  Services:',
        ...shape.keyBox.services.map(
          (service) =>
            `    ${service.service} (${service.package} ${service.version}) :${service.port}` +
            (decoyPorts.includes(service.port) ? ' (decoy)' : ''),
        ),
        `  Login:    root / ${plaintextFor(shape.keyBox.rootHash)}`,
        ...intruderLines(SINGLE_HOP),
      ].join('\n'),
    );
  });

  it('names the drop host beside a card that names one', () => {
    const { card } = forensicsIntruder(DROP_HOST, SECRET);
    const lines = showReport(DROP_HOST, SECRET, DEPLOYMENT_SECRETS, POSTED_AT).split('\n');

    expect(lines).toContain(`  Card:     ${card.path}, drop ${card.dropHost}`);
    expect(lines.slice(-3)).toEqual(intruderLines(DROP_HOST));
  });

  it('hands over a login on each box of a two-hop job, the intruder under the target box', () => {
    const { stem, frontBox, keyBox } = missionShape(TWO_HOP);
    const { role } = forensicsJob(TWO_HOP);
    const lines = showReport(TWO_HOP, SECRET, DEPLOYMENT_SECRETS, POSTED_AT).split('\n');
    const frontAt = lines.indexOf(`  Front box: ${stem}-web`);
    const targetAt = lines.indexOf(`  Target box: ${stem}-${role.suffix}`);

    expect(lines.filter((line) => line === '    Route:    none (handed over)')).toHaveLength(2);
    expect(
      lines.indexOf(`    Login:    root / ${plaintextFor(frontBox!.rootHash)}`),
    ).toBeGreaterThan(frontAt);
    expect(lines.indexOf(`    Login:    root / ${plaintextFor(keyBox.rootHash)}`)).toBeGreaterThan(
      targetAt,
    );
    expect(targetAt).toBeGreaterThan(frontAt);
    expect(lines.slice(-3)).toEqual(intruderLines(TWO_HOP));
  });

  // The trail is dated from when the offer was posted, so a number no board holds has none.
  it('says there is no break-in time for a contract no board has posted', () => {
    const lines = showReport(SINGLE_HOP, SECRET, DEPLOYMENT_SECRETS, null).split('\n');

    expect(lines.at(-1)).toBe('  Break-in: (not posted)');
    expect(lines.slice(-3, -1)).toEqual(intruderLines(SINGLE_HOP).slice(0, 2));
  });
});

describe('showReport on an infiltrate job', () => {
  const SECRET = 'operator-test-secret';
  /** The first infiltrate job `wanted` accepts. */
  const infiltrateJob = (wanted: (shape: MissionShape) => boolean): number =>
    Array.from({ length: 8000 }, (_unused, index) => index * 256 + 2).find((candidate) => {
      const shape = missionShape(candidate);
      return shape.kind === 'infiltrate' && wanted(shape);
    })!;
  const SINGLE_HOP = infiltrateJob(
    ({ frontBox, keyBox }) => frontBox === null && keyBox.route === 'hydra',
  );
  const TWO_HOP = infiltrateJob(({ frontBox }) => frontBox !== null);

  /** The line naming the path, and the sizes of the company's file and the client's. */
  const fileLine = (missionNumber: number): string =>
    `  File:     ${missionFilePath(missionNumber)}, ` +
    `theirs ${missionFileContent(missionNumber, SECRET).length.toLocaleString('en-US')} bytes, ` +
    `ours ${missionPlantContent(missionNumber, SECRET).length.toLocaleString('en-US')} bytes`;

  it('prints the report line by line, the item, the target and both files in place of a key', () => {
    const shape = missionShape(SINGLE_HOP);
    const terms = missionTerms(SINGLE_HOP);

    expect(showReport(SINGLE_HOP, SECRET, undefined)).toBe(
      [
        `Contract ${SINGLE_HOP} at ${missionAddressForNumber(SINGLE_HOP)} (essid ${missionEssid(SINGLE_HOP)})`,
        `  Client:   ${terms.client.company} (${terms.client.handle}@emailit.io)`,
        `  Target:   ${terms.targetCompany}, ${shape.stem}-gw / ${shape.stem}-files`,
        `  Pay:      §${terms.pay.toLocaleString('en-US')}`,
        '  Template: single-hop',
        `  Kind:     infiltrate, ${missionFileItem(SINGLE_HOP).noun}`,
        '  Route:    hydra',
        ...shape.forwards.map(
          (forward, index) =>
            `  Forward:  :${forward.publicPort} -> target :${forward.internalPort}` +
            (index >= shape.forwards.length - shape.keyBox.decoys.length ? ' (decoy)' : ''),
        ),
        '  Services:',
        ...shape.keyBox.services.map(
          // The hydra route runs no daemon of its own and the file needs none, so whatever
          // listens is a decoy.
          (service) =>
            `    ${service.service} (${service.package} ${service.version}) :${service.port} (decoy)`,
        ),
        fileLine(SINGLE_HOP),
      ].join('\n'),
    );
  });

  it('names the target box by its hostname on a two-hop job, with both files, and prints no key', () => {
    const report = showReport(TWO_HOP, SECRET, undefined);
    const lines = report.split('\n');

    expect(lines).toContain(`  Kind:     infiltrate, ${missionFileItem(TWO_HOP).noun}`);
    expect(lines).toContain(`  Target box: ${missionShape(TWO_HOP).stem}-files`);
    expect(lines.at(-1)).toBe(fileLine(TWO_HOP));
    expect(report).not.toContain('Key');
    expect(report).not.toContain('Storage:');
  });
});

describe('showReport on an incident-response job', () => {
  const SECRET = 'operator-test-secret';
  const jobEndingIn = (final: IncidentFinal, storage: MissionShape['storage'] = null): number =>
    Array.from({ length: 8000 }, (_unused, index) => index * 256 + 2).find((candidate) => {
      const shape = missionShape(candidate);
      return (
        shape.kind === 'incident' &&
        incidentFinal(candidate) === final &&
        shape.storage === storage &&
        // A report prints a database login only for the records' own, never for a decoy's.
        (storage !== 'file' || shape.keyBox.decoys.includes('mysql'))
      );
    })!;
  const JOB = jobEndingIn('cleanup');
  const LOCKOUT = jobEndingIn('lockout');
  const IN_DATABASE = jobEndingIn('restore', 'database');
  const IN_FILES = jobEndingIn('restore', 'file');
  const POSTED_AT = Date.UTC(2026, 10, 20, 14, 30, 0);

  const reportOf = (missionNumber: number): readonly string[] =>
    showReport(missionNumber, SECRET, DEPLOYMENT_SECRETS, POSTED_AT).split('\n');

  /** The report past the login on the machine inside. */
  const pastInsideLogin = (missionNumber: number): readonly string[] => {
    const lines = reportOf(missionNumber);
    const targetAt = lines.findIndex((line) => line.startsWith('  Target box: '));
    const login = `    Login:    root / ${plaintextFor(missionShape(missionNumber).keyBox.rootHash)}`;
    return lines.slice(lines.indexOf(login, targetAt) + 1);
  };

  it('prints the account they added, among the accounts inside, when one was', () => {
    const { role, account } = lockoutJob(LOCKOUT);
    const names = accountsIn(buildMissionKeyBoxFs(LOCKOUT)).map(({ username }) =>
      username === account ? `${username} (intruder)` : username,
    );

    expect(reportOf(LOCKOUT)).toContain(`  Kind:     incident, lockout, ${role.noun}`);
    expect(pastInsideLogin(LOCKOUT)).toEqual([`  Accounts: ${names.join(', ')}`]);
  });

  it.each([
    ['a database', IN_DATABASE],
    ['files', IN_FILES],
  ] as const)(
    'prints the change to undo and the backup when a record kept in %s was changed',
    (_kept, missionNumber) => {
      const { stem, storage, keyBox } = missionShape(missionNumber);
      const { target } = missionRecords(missionNumber);
      if (target.action !== 'change') throw new Error('a record to restore is always a change');
      const account = databaseIn(buildMissionKeyBoxFs(missionNumber))?.credentials.find(
        ({ userType }) => userType === 'user',
      );
      const added = rowsAddedSince(missionNumber);
      const names = Object.values(target.namedBy).join(', ');

      expect(reportOf(missionNumber)).toContain(
        `  Kind:     incident, restore, ${missionSetting(missionNumber)}`,
      );
      expect(pastInsideLogin(missionNumber)).toEqual([
        ...(storage === 'database'
          ? [
              `    Database: ${account!.username} / ${plaintextFor(keyBox.database!.accountHash)}`,
              `  Storage:  database, table ${target.table}`,
              '  Records:  /var/lib/mysql/data.json',
            ]
          : [`  Storage:  file, /srv/${stem}/records/${target.table}.csv`]),
        `  Restore:  ${names}: ${target.column} ${target.to} -> ${target.from}`,
        storage === 'database'
          ? `  Backup:   /var/backups/${stem}-records.sql`
          : `  Backup:   /var/backups/records/${target.table}.csv`,
        `  Added since: ${added} ${added === 1 ? 'row' : 'rows'}`,
      ]);
    },
  );

  it('prints the report line by line: the ending, how they got in and when, what the edge holds, both logins and what was left inside', () => {
    const { stem, keyBox, frontBox, forwards } = missionShape(JOB);
    const edge = frontBox!;
    const terms = missionTerms(JOB);
    const { role, port } = cleanupJob(JOB);
    const { implant, decoys } = cleanupPlant(JOB, SECRET);
    const edgeFs = buildMissionFrontBoxFs(JOB);

    expect(showReport(JOB, SECRET, DEPLOYMENT_SECRETS, POSTED_AT)).toBe(
      [
        `Contract ${JOB} at ${missionAddressForNumber(JOB)} (essid ${missionEssid(JOB)})`,
        `  Client:   ${terms.client.company} (${terms.client.handle}@emailit.io)`,
        `  Target:   ${terms.targetCompany}, ${stem}-gw / ${stem}-web / ${stem}-${role.suffix}`,
        `  Pay:      §${terms.pay.toLocaleString('en-US')}`,
        '  Template: two-hop',
        // The first such job happens to be wanted within the hours a job two hops deep gets.
        '  Deadline: 4 hours',
        `  Kind:     incident, cleanup, ${role.noun}`,
        ...forwards.map(
          (forward, index) =>
            `  Forward:  :${forward.publicPort} -> front box :${forward.internalPort}` +
            (index >= 3 ? ' (decoy)' : ''),
        ),
        `  Front box: ${stem}-web`,
        '    Route:    none (handed over)',
        '    Services:',
        ...edge.services.map(
          (service, index) =>
            `      ${service.service} (${service.package} ${service.version}) :${service.port}` +
            (index >= 2 ? ' (decoy)' : ''),
        ),
        `    Login:    root / ${plaintextFor(edge.rootHash)}`,
        `    Way in:   ${incidentWayIn(JOB, SECRET)}`,
        `    Break-in: ${incidentBreakIn(JOB, SECRET, POSTED_AT)}`,
        `    Accounts: ${accountsIn(edgeFs)
          .map(({ username }) => username)
          .join(', ')}`,
        '    Packages:',
        ...[...parseDpkgVersions(readDpkgStatus(edgeFs))].map(
          ([pkg, version]) =>
            `      ${pkg} ${version}${pkg === 'nginx' || pkg === 'redis' ? ' (hole)' : ''}`,
        ),
        `  Target box: ${stem}-${role.suffix}`,
        '    Route:    none (handed over)',
        '    Services:',
        ...keyBox.services.map(
          (service) =>
            `      ${service.service} (${service.package} ${service.version}) :${service.port} (decoy)`,
        ),
        `    Login:    root / ${plaintextFor(keyBox.rootHash)}`,
        `  Port:     ${port}`,
        `  Implant:  ${implant.path}, ${implant.family}${implant.binary ? ', binary' : ''}`,
        `  Decoys:   ${decoys.map(({ path }) => path).join(', ')}`,
      ].join('\n'),
    );
  });

  it('says a number no board holds has no break-in, its logs being dated from the posting', () => {
    expect(showReport(JOB, SECRET, DEPLOYMENT_SECRETS).split('\n')).toContain(
      '    Break-in: (not posted)',
    );
  });

  it('says the login words cannot be read without the pools, and prints no key', () => {
    const report = showReport(JOB, SECRET, undefined, POSTED_AT);

    expect(report.split('\n')).toContain('    Login:    root / (JSHACK_SECRETS is not set)');
    expect(report).not.toContain('Key');
    expect(report).not.toContain('Storage:');
  });
});

describe('showReport on a destroy job', () => {
  const SECRET = 'operator-test-secret';
  /** The first destroy job `wanted` accepts. */
  const destroyJob = (wanted: (shape: MissionShape) => boolean): number =>
    Array.from({ length: 8000 }, (_unused, index) => index * 256 + 2).find((candidate) => {
      const shape = missionShape(candidate);
      return shape.kind === 'destroy' && wanted(shape);
    })!;
  const SINGLE_HOP = destroyJob(({ frontBox }) => frontBox === null);
  const TWO_HOP = destroyJob(({ frontBox }) => frontBox !== null);

  /** The line naming the file's path and its size under the secret. */
  const fileLine = (missionNumber: number, indent: string): string =>
    `${indent}File:     ${missionFilePath(missionNumber)}, ` +
    `${missionFileContent(missionNumber, SECRET).length.toLocaleString('en-US')} bytes`;

  it("names the kind, the item and the file's path, calls the slot the target, and prints no key", () => {
    const { stem } = missionShape(SINGLE_HOP);
    const report = showReport(SINGLE_HOP, SECRET, undefined);
    const lines = report.split('\n');

    expect(lines).toContain(`  Kind:     destroy, ${missionFileItem(SINGLE_HOP).noun}`);
    expect(lines).toContain(
      `  Target:   ${missionTerms(SINGLE_HOP).targetCompany}, ${stem}-gw / ${stem}-files`,
    );
    expect(lines).toContain(fileLine(SINGLE_HOP, '  '));
    expect(report).toContain('-> target :');
    expect(report).not.toContain('Key');
    expect(report).not.toContain('Storage:');
  });

  it('names the target box by its hostname on a two-hop job, with the file under it', () => {
    const report = showReport(TWO_HOP, SECRET, undefined);
    const lines = report.split('\n');

    expect(lines).toContain(`  Kind:     destroy, ${missionFileItem(TWO_HOP).noun}`);
    expect(lines).toContain(`  Target box: ${missionShape(TWO_HOP).stem}-files`);
    expect(lines.at(-1)).toBe(fileLine(TWO_HOP, '  '));
    expect(report).not.toContain('Key');
  });
});

describe('showReport on a file job', () => {
  const SECRET = 'operator-test-secret';
  /** The first file job `wanted` accepts. */
  const fileJob = (wanted: (shape: MissionShape) => boolean, noun?: string): number =>
    Array.from({ length: 8000 }, (_unused, index) => index * 256 + 2).find((candidate) => {
      if (noun !== undefined && missionFileItem(candidate).noun !== noun) return false;
      const shape = missionShape(candidate);
      return shape.kind === 'file' && wanted(shape);
    })!;
  const SINGLE_HOP = fileJob(
    ({ frontBox, keyBox }) => frontBox === null && keyBox.route === 'hydra',
  );
  const TWO_HOP = fileJob(({ frontBox }) => frontBox !== null);

  /** The line naming the file, its path and its size under the secret. */
  const fileLine = (missionNumber: number, indent: string): string =>
    `${indent}File:     ${missionFilePath(missionNumber)}, ` +
    `${missionFileContent(missionNumber, SECRET).length.toLocaleString('en-US')} bytes`;

  it('prints the report line by line, the item and its file in place of a key', () => {
    const shape = missionShape(SINGLE_HOP);
    const terms = missionTerms(SINGLE_HOP);

    expect(showReport(SINGLE_HOP, SECRET, undefined)).toBe(
      [
        `Contract ${SINGLE_HOP} at ${missionAddressForNumber(SINGLE_HOP)} (essid ${missionEssid(SINGLE_HOP)})`,
        `  Client:   ${terms.client.company} (${terms.client.handle}@emailit.io)`,
        `  Target:   ${terms.targetCompany}, ${shape.stem}-gw / ${shape.stem}-files`,
        `  Pay:      §${terms.pay.toLocaleString('en-US')}`,
        '  Template: single-hop',
        `  Kind:     file, ${missionFileItem(SINGLE_HOP).noun}`,
        '  Route:    hydra',
        ...shape.forwards.map(
          (forward, index) =>
            `  Forward:  :${forward.publicPort} -> key box :${forward.internalPort}` +
            (index >= shape.forwards.length - shape.keyBox.decoys.length ? ' (decoy)' : ''),
        ),
        '  Services:',
        ...shape.keyBox.services.map(
          // The hydra route runs no daemon of its own and the file needs none, so whatever
          // listens is a decoy.
          (service) =>
            `    ${service.service} (${service.package} ${service.version}) :${service.port} (decoy)`,
        ),
        fileLine(SINGLE_HOP, '  '),
      ].join('\n'),
    );
  });

  it('prints the file in the key box section of a two-hop job, and no key or storage', () => {
    const report = showReport(TWO_HOP, SECRET, undefined);
    const lines = report.split('\n');

    expect(lines).toContain(`  Kind:     file, ${missionFileItem(TWO_HOP).noun}`);
    expect(lines).toContain(`  Key box:   ${missionShape(TWO_HOP).stem}-files`);
    expect(lines.at(-1)).toBe(fileLine(TWO_HOP, '  '));
    expect(report).not.toContain('Key:');
    expect(report).not.toContain('Key path:');
    expect(report).not.toContain('Storage:');
  });

  it.each([
    'prototype render',
    'site photo',
    'signed contract',
    'firmware image',
    'customer export',
    'key ring',
  ])('names a %s as the item, and where it sits', (noun) => {
    const missionNumber = fileJob(() => true, noun);
    const lines = showReport(missionNumber, SECRET, undefined).split('\n');

    expect(lines).toContain(`  Kind:     file, ${noun}`);
    expect(lines).toContain(fileLine(missionNumber, '  '));
  });
});

describe('the lines the script prints with an address', () => {
  it('names the address an accepted contract now answers at', () => {
    const line = acceptedLine('alice', 66051, '195.1.2.3');

    expect(line).toContain('alice');
    expect(line).toContain('66051');
    expect(line).toContain('195.1.2.3');
  });

  it('names the address a dropped contract still answers at', () => {
    const line = droppedLine('alice', 66051, '195.1.2.3');

    expect(line).toContain('alice');
    expect(line).toContain('66051');
    expect(line).toContain('195.1.2.3');
  });
});

describe('the report on a job that must be done unseen', () => {
  const SECRET = 'operator-test-secret';
  const firstWhere = (wanted: (missionNumber: number) => boolean): number => {
    for (let candidate = 70_000; candidate < 3_000_000; candidate++) {
      if (isMissionNumber(candidate) && wanted(candidate)) return candidate;
    }
    throw new Error('no such contract');
  };

  it('says so beneath the template', () => {
    const lines = showReport(firstWhere(missionStealth), SECRET, DEPLOYMENT_SECRETS).split('\n');
    const template = lines.findIndex((line) => line.startsWith('  Template: '));

    expect(lines[template + 1]).toBe('  Stealth:  yes');
  });

  it('says nothing of it on an ordinary job', () => {
    const ordinary = firstWhere((missionNumber) => !missionStealth(missionNumber));

    expect(showReport(ordinary, SECRET, DEPLOYMENT_SECRETS)).not.toContain('Stealth');
  });
});

describe('the report on a job against the clock', () => {
  const SECRET = 'operator-test-secret';
  const firstWhere = (wanted: (missionNumber: number) => boolean): number => {
    for (let candidate = 70_000; candidate < 3_000_000; candidate++) {
      if (isMissionNumber(candidate) && wanted(candidate)) return candidate;
    }
    throw new Error('no such contract');
  };
  const linesOf = (missionNumber: number): readonly string[] =>
    showReport(missionNumber, SECRET, DEPLOYMENT_SECRETS).split('\n');
  const after = (lines: readonly string[], prefix: string): string | undefined =>
    lines[lines.findIndex((line) => line.startsWith(prefix)) + 1];

  it('gives the hours beneath the template', () => {
    const singleHop = firstWhere(
      (missionNumber) =>
        missionDeadlineHours(missionNumber) === 2 && !missionStealth(missionNumber),
    );
    const twoHop = firstWhere(
      (missionNumber) =>
        missionDeadlineHours(missionNumber) === 4 && !missionStealth(missionNumber),
    );

    expect(after(linesOf(singleHop), '  Template: ')).toBe('  Deadline: 2 hours');
    expect(after(linesOf(twoHop), '  Template: ')).toBe('  Deadline: 4 hours');
  });

  it('gives them beneath the stealth line on a job that must be unseen too', () => {
    const both = firstWhere(
      (missionNumber) =>
        missionDeadlineHours(missionNumber) !== null && missionStealth(missionNumber),
    );

    expect(after(linesOf(both), '  Stealth:  ')).toMatch(/^ {2}Deadline: [24] hours$/);
  });

  it('says nothing of it on a job without one', () => {
    const untimed = firstWhere((missionNumber) => missionDeadlineHours(missionNumber) === null);

    expect(showReport(untimed, SECRET, DEPLOYMENT_SECRETS)).not.toContain('Deadline');
  });
});
