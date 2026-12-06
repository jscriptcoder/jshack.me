import { describe, expect, it } from 'vitest';
import { buildMissionFrontBoxFs, buildMissionKeyBoxFs } from './missionKeyBoxFs.js';
import {
  missionKind,
  missionShape,
  patchHole,
  MISSION_ROUTE_DAY,
  type MissionDecoy,
  type MissionRoute,
} from '../missions/missionShape.js';
import { readOpenPorts } from '../services/pidfile.js';
import { parseDpkgVersions } from '../packages/dpkgStatus.js';
import { liveCve } from '../cve/liveCve.js';
import { packageTimeline } from '../cve/packageTimeline.js';
import { UNCRACKABLE_HASHES } from './passwordPools.js';
import { MYSQL_USERNAMES } from './pools/database.js';
import { databaseIn, DATADIR_OWNER } from '../mysql/datadir.js';
import { readRwCommunityHash, readSnmpdState } from '../snmp/rwCommunity.js';
import { parseSnmpdConf, readSnmpdConf, SNMPD_CONF_PERMISSIONS } from '../snmp/conf.js';
import { SHUT_HASHES } from '../missions/leakablePool.js';
import { missionLeakFile } from '../missions/missionLeak.js';
import { isMissionNumber } from '../missions/missionNetwork.js';
import { SNMP_ROUTE_NUMBER } from '../../test/factories/snmpRouteContract.js';
import { DEPLOYMENT_SECRETS } from '../../test/factories/webRouteContract.js';
import { portforwardJob, type PortforwardService } from '../missions/portforwardJob.js';
import { lockoutJob } from '../missions/targetRoles.js';
import { storeIn } from '../redis/datadir.js';
import { formatRedisConf } from './generateRedisStore.js';
import { md5 } from './md5.js';
import type { Directory, FileNode } from '../filesystem/types.js';

/** The first sampled contract number whose route is `route`, running none of `without` as a
 *  decoy and, when `without` names `mysql`, not keeping its key in a database either. */
const numberWithRoute = (route: MissionRoute, without: readonly MissionDecoy[] = []): number => {
  for (let missionNumber = 2; missionNumber < 5000; missionNumber += 1) {
    const shape = missionShape(missionNumber);
    if (shape.keyBox.route !== route) continue;
    if (without.some((decoy) => shape.keyBox.decoys.includes(decoy))) continue;
    if (without.includes('mysql') && shape.storage === 'database') continue;
    return missionNumber;
  }
  throw new Error(`no ${route} contract in range`);
};

/** Whether a contract's key box is reached through the gateway's forwards or from a front box. */
type Template = 'single-hop' | 'two-hop';

const isOfTemplate = (missionNumber: number, template: Template): boolean =>
  (missionShape(missionNumber).frontBox === null) === (template === 'single-hop');

/** The first sampled contract number of `template` whose key box runs `decoy` as a decoy. */
const numberWithDecoy = (decoy: MissionDecoy, template: Template): number => {
  for (let missionNumber = 2; missionNumber < 5000; missionNumber += 1) {
    if (!isOfTemplate(missionNumber, template)) continue;
    if (missionShape(missionNumber).keyBox.decoys.includes(decoy)) return missionNumber;
  }
  throw new Error(`no ${decoy} decoy on a ${template} key box in range`);
};

/** What a scan of the box finds listening: its own sshd and every service the shape names,
 *  the route's and the decoys'. */
const servicesNamedFor = (missionNumber: number): readonly string[] =>
  ['ssh', ...missionShape(missionNumber).keyBox.services.map(({ service }) => service)].sort();

const HYDRA = numberWithRoute('hydra');
const MSF = numberWithRoute('msfconsole');
const WEB = numberWithRoute('web');
const FTP = numberWithRoute('ftp');
const MYSQL = numberWithRoute('mysql');
const SNMP = numberWithRoute('snmp');

const fileAt = (fs: Directory, segments: readonly string[]): string => {
  let node: FileNode = fs;
  for (const segment of segments) {
    if (node.kind !== 'directory') throw new Error(`not a directory before ${segment}`);
    const next = node.entries.get(segment);
    if (next === undefined) throw new Error(`missing ${segments.join('/')}`);
    node = next;
  }
  if (node.kind !== 'file') throw new Error(`${segments.join('/')} is not a file`);
  return node.content;
};

/** Every password hash the box's application drew for its rows: the bcrypt strings, which the
 *  application's own stream draws, unlike the box's account that staffs it. */
const drawnHashesOf = (box: Directory): ReadonlySet<string> =>
  new Set(JSON.stringify(databaseIn(box)?.tables ?? {}).match(/\$2y\$10\$[^"]+/g) ?? []);

/** Whether two sets share no member. */
const disjoint = (first: ReadonlySet<string>, second: ReadonlySet<string>): boolean =>
  [...first].every((member) => !second.has(member));

const nodeAt = (fs: Directory, segments: readonly string[]): FileNode | undefined =>
  segments.reduce<FileNode | undefined>(
    (node, segment) => (node?.kind === 'directory' ? node.entries.get(segment) : undefined),
    fs,
  );

const listTree = (directory: Directory, prefix = ''): readonly string[] =>
  [...directory.entries].flatMap(([name, node]) =>
    node.kind === 'directory' ? listTree(node, `${prefix}${name}/`) : [`${prefix}${name}`],
  );

describe('the key box of a contract network', () => {
  it('carries the three accounts, with root as the shape draws it', () => {
    const passwd = fileAt(buildMissionKeyBoxFs(HYDRA), ['etc', 'passwd']);
    const rootHash = passwd.split('\n')[0]?.split(':')[1];

    expect(rootHash).toBe(missionShape(HYDRA).keyBox.rootHash);
    // An NPC user and guest sit below root, shells that cannot read the root-only key.
    expect(passwd).toMatch(/:1000:1000:/);
    expect(passwd).toMatch(/^guest:[^:]*:1001:1001:/m);
    // Only a cleanup target lists the service account its intruder's listener runs under.
    expect(passwd.trimEnd().split('\n')).toHaveLength(3);
  });

  it('runs a web server and sshd on the web route, beside its decoys, and holds no leak of its own', () => {
    const box = buildMissionKeyBoxFs(WEB);

    expect(readOpenPorts(box).map((port) => port.service).sort()).toEqual(servicesNamedFor(WEB));
    expect(readOpenPorts(box).map((port) => port.service)).toContain('http');
    // The file is the server's to lay in: what the client computes must not hold it.
    expect(fileAt(box, ['var', 'www', 'html', 'index.html'])).toContain('It works!');
    const published = listTree(box).filter((path) => path.startsWith('var/www/html/'));
    expect(published).toEqual(['var/www/html/index.html']);
  });

  it('runs an ftp server and sshd on the ftp route, beside its decoys, and holds no leak of its own', () => {
    const box = buildMissionKeyBoxFs(FTP);

    expect(readOpenPorts(box).map((port) => port.service).sort()).toEqual(servicesNamedFor(FTP));
    expect(readOpenPorts(box).map((port) => port.service)).toContain('ftp');
    // The directory is there for the door to land in; the file is the server's to lay in.
    expect(nodeAt(box, ['srv', 'ftp', 'pub'])?.kind).toBe('directory');
    expect(listTree(box).filter((path) => path.startsWith('srv/'))).toEqual([]);
  });

  it('says on the ftp route that the door lets anonymous in, for any tier to read', () => {
    const config = nodeAt(buildMissionKeyBoxFs(FTP), ['etc', 'vsftpd.conf']);

    expect(config?.kind).toBe('file');
    expect(config?.kind === 'file' ? config.content : '').toMatch(/^anonymous_enable=YES$/m);
    expect(config?.perms.read).toContain('guest');
    expect(config?.perms.write).toEqual(['root']);
  });

  it('states no landing directory in the config, because the door reads none', () => {
    expect(fileAt(buildMissionKeyBoxFs(FTP), ['etc', 'vsftpd.conf'])).not.toMatch(/anon_root/);
  });

  it.each(['hydra', 'msfconsole', 'web'] as const)(
    'opens nothing to anonymous on the %s route with no ftp decoy',
    (route) => {
      const box = buildMissionKeyBoxFs(numberWithRoute(route, ['ftp']));

      expect(nodeAt(box, ['etc', 'vsftpd.conf'])).toBeUndefined();
      expect(nodeAt(box, ['srv'])).toBeUndefined();
    },
  );

  it('keeps a vsftpd log on any box running the daemon, and none on a box that is not', () => {
    expect(fileAt(buildMissionKeyBoxFs(FTP), ['var', 'log', 'vsftpd.log'])).toBe('');
    expect(
      nodeAt(buildMissionKeyBoxFs(numberWithRoute('hydra', ['ftp'])), ['var', 'log', 'vsftpd.log']),
    ).toBeUndefined();
  });

  it('runs mysqld and sshd on the database route, beside its decoys, with the client a shell logs in by', () => {
    const box = buildMissionKeyBoxFs(MYSQL);

    expect(readOpenPorts(box).map((port) => port.service).sort()).toEqual(servicesNamedFor(MYSQL));
    expect(readOpenPorts(box).map((port) => port.service)).toContain('mysql');
    expect(nodeAt(box, ['usr', 'bin', 'mysql'])?.kind).toBe('file');
    expect(nodeAt(box, ['usr', 'sbin', 'mysqld'])?.kind).toBe('file');
  });

  it('guards the database with its two drawn accounts and nobody else', () => {
    const database = databaseIn(buildMissionKeyBoxFs(MYSQL));
    const drawn = missionShape(MYSQL).keyBox.database;

    expect(database?.credentials).toHaveLength(2);
    expect(database?.credentials[0]).toEqual({
      username: 'root',
      passwordHash: drawn?.rootHash,
      userType: 'root',
    });
    expect(MYSQL_USERNAMES).toContain(database?.credentials[1]?.username);
    expect(database?.credentials[1]?.passwordHash).toBe(drawn?.accountHash);
    expect(database?.credentials[1]?.userType).toBe('user');
  });

  it('generates an application in the database, the same one every time', () => {
    const database = databaseIn(buildMissionKeyBoxFs(MYSQL));

    expect(database?.name.length).toBeGreaterThan(0);
    expect(Object.keys(database?.tables ?? {}).length).toBeGreaterThan(0);
    expect(databaseIn(buildMissionKeyBoxFs(MYSQL))).toEqual(database);
  });

  it('names the box own NPC as the application admin, and nobody off the box', () => {
    // Drawn for the key box and not the gateway: a gateway's application would count the key box
    // as a neighbour, and list somebody who has no account here.
    const box = buildMissionKeyBoxFs(MYSQL);
    const npc = fileAt(box, ['etc', 'passwd'])
      .split('\n')
      .find((line) => line.includes(':1000:1000:'))
      ?.split(':')[0];

    expect(databaseIn(box)?.tables['users']?.rows.map((row) => row['username'])).toEqual([npc]);
  });

  it('draws each contract its own application, so no two share a row of it', () => {
    const passwordHashOf = (missionNumber: number) =>
      databaseIn(buildMissionKeyBoxFs(missionNumber))?.tables['users']?.rows[0]?.['password_hash'];
    const [first, second] = Array.from({ length: 5000 }, (_unused, index) => index + 2).filter(
      (missionNumber) =>
        isMissionNumber(missionNumber) &&
        missionShape(missionNumber).keyBox.route === 'mysql' &&
        passwordHashOf(missionNumber) !== undefined,
    );
    if (first === undefined || second === undefined) throw new Error('two contracts in range');
    const firstDrawn = drawnHashesOf(buildMissionKeyBoxFs(first));

    expect(passwordHashOf(first)).not.toBe(passwordHashOf(second));
    // The rows the application draws, past the box's own account, are drawn per contract too.
    expect(firstDrawn.size).toBeGreaterThan(0);
    expect(disjoint(firstDrawn, drawnHashesOf(buildMissionKeyBoxFs(second)))).toBe(true);
  });

  it('keeps the table holding the word out of the box as it generates', () => {
    expect(Object.keys(databaseIn(buildMissionKeyBoxFs(MYSQL))?.tables ?? {})).not.toContain(
      'settings',
    );
  });

  it('keeps the datadir root-only, since it holds the hashes a sweep has to work for', () => {
    const datadir = nodeAt(buildMissionKeyBoxFs(MYSQL), ['var', 'lib', 'mysql', 'data.json']);

    expect(datadir?.perms.read).toEqual(['root']);
    expect(datadir?.perms.write).toEqual(['root']);
    expect(datadir?.owner).toBe(DATADIR_OWNER);
  });

  it('keeps a mysql log on the database route, and says nothing else about a database', () => {
    const box = buildMissionKeyBoxFs(MYSQL);

    expect(fileAt(box, ['var', 'log', 'mysql.log'])).toBe('');
    expect(nodeAt(box, ['etc', 'mysql.cnf'])).toBeUndefined();
  });

  it.each(['hydra', 'msfconsole', 'web', 'ftp', 'snmp'] as const)(
    'holds no database on the %s route with no database decoy or key',
    (route) => {
      const box = buildMissionKeyBoxFs(numberWithRoute(route, ['mysql']));

      expect(nodeAt(box, ['var', 'lib', 'mysql'])).toBeUndefined();
      expect(nodeAt(box, ['var', 'log', 'mysql.log'])).toBeUndefined();
      expect(readOpenPorts(box).some((port) => port.service === 'mysql')).toBe(false);
    },
  );

  it('runs snmpd and sshd on the snmp route, beside its decoys, with the client a shell walks by', () => {
    const box = buildMissionKeyBoxFs(SNMP);

    expect(readOpenPorts(box).map((port) => port.service).sort()).toEqual(servicesNamedFor(SNMP));
    expect(readOpenPorts(box).map((port) => port.service)).toContain('snmp');
    expect(nodeAt(box, ['usr', 'bin', 'snmpwalk'])?.kind).toBe('file');
    expect(nodeAt(box, ['usr', 'bin', 'snmpset'])?.kind).toBe('file');
    expect(nodeAt(box, ['usr', 'sbin', 'snmpd'])?.kind).toBe('file');
  });

  it('holds the read-write community as the shape draws it, for root alone', () => {
    const box = buildMissionKeyBoxFs(SNMP);
    const state = nodeAt(box, ['var', 'lib', 'snmp', 'snmpd.conf']);

    expect(readRwCommunityHash(box)).toBe(missionShape(SNMP).keyBox.communityHash);
    expect(state?.perms.read).toEqual(['root']);
    expect(state?.perms.write).toEqual(['root']);
  });

  it('keeps an agent log on the snmp route', () => {
    expect(fileAt(buildMissionKeyBoxFs(SNMP), ['var', 'log', 'snmpd.log'])).toBe('');
  });

  it('keeps the read-only community and the word out of the box as it generates', () => {
    const box = buildMissionKeyBoxFs(SNMP);

    expect(nodeAt(box, ['etc', 'snmp'])).toBeUndefined();
    expect(nodeAt(box, ['etc', 'iptables'])).toBeUndefined();
  });

  it.each(['hydra', 'msfconsole', 'web', 'ftp', 'mysql'] as const)(
    'runs no agent and holds no community on the %s route with no agent decoy',
    (route) => {
      const box = buildMissionKeyBoxFs(numberWithRoute(route, ['snmp']));

      expect(readSnmpdState(box)).toBe('');
      expect(readSnmpdConf(box)).toBe('');
      expect(nodeAt(box, ['var', 'log', 'snmpd.log'])).toBeUndefined();
      expect(readOpenPorts(box).some((port) => port.service === 'snmp')).toBe(false);
    },
  );

  it('answers its own sshd, the hydra route reached through the forward', () => {
    expect(readOpenPorts(buildMissionKeyBoxFs(HYDRA)).some((port) => port.service === 'ssh')).toBe(
      true,
    );
    // Nothing else of its own listens there, only its decoys' daemons.
    expect(readOpenPorts(buildMissionKeyBoxFs(HYDRA)).map((port) => port.service).sort()).toEqual(
      servicesNamedFor(HYDRA),
    );
  });

  it('runs the msfconsole route service on its critical release, reachable to a scan', () => {
    const shape = missionShape(MSF);
    const routeService = shape.keyBox.services[0];
    const ports = readOpenPorts(buildMissionKeyBoxFs(MSF));

    expect(ports.some((port) => port.service === 'ssh')).toBe(true);
    expect(ports.some((port) => port.port === routeService?.port)).toBe(true);

    const manifest = parseDpkgVersions(fileAt(buildMissionKeyBoxFs(MSF), ['var', 'lib', 'dpkg', 'status']));
    expect(manifest.get(routeService?.package ?? '')).toBe(routeService?.version);
    const routeCve = liveCve(routeService?.package ?? '', routeService?.version ?? '', MISSION_ROUTE_DAY);
    expect(routeCve?.severity).toBe('critical');
  });

  it('sits on the releases the shape pins, nothing else above guest', () => {
    const shape = missionShape(MSF);
    const manifest = parseDpkgVersions(fileAt(buildMissionKeyBoxFs(MSF), ['var', 'lib', 'dpkg', 'status']));

    expect(manifest.size).toBeGreaterThan(0);
    for (const [pkg, version] of manifest) {
      expect(version, pkg).toBe(shape.keyBox.versions[pkg]);
    }
  });

  it('holds no key file of its own — the server lays that in', () => {
    const tree = JSON.stringify(serialize(buildMissionKeyBoxFs(HYDRA)));
    expect(tree).not.toMatch(/ACCESS-/);
  });

  it('is the same box for the same number', () => {
    expect(buildMissionKeyBoxFs(MSF)).toEqual(buildMissionKeyBoxFs(MSF));
  });

  it('starts the standard log files empty, as a box that has traced like any other', () => {
    // A mission box leaves auth, kern and access traces like any box, so it ships those
    // three logs, each empty until something writes to it.
    const fs = buildMissionKeyBoxFs(HYDRA);

    for (const log of ['access.log', 'auth.log', 'kern.log']) {
      expect(fileAt(fs, ['var', 'log', log])).toBe('');
    }
  });
});

describe('the front box of a two-hop contract', () => {
  /** The first two-hop contract in range whose shape `wanted` accepts. */
  const twoHop = (wanted: (shape: ReturnType<typeof missionShape>) => boolean): number => {
    for (let missionNumber = 2; missionNumber < 20000; missionNumber += 1) {
      if (!isMissionNumber(missionNumber)) continue;
      const shape = missionShape(missionNumber);
      if (shape.frontBox !== null && wanted(shape)) return missionNumber;
    }
    throw new Error('no such two-hop contract in range');
  };

  /** The first two contracts in range whose shape `wanted` accepts. */
  const firstTwo = (
    wanted: (shape: ReturnType<typeof missionShape>) => boolean,
  ): readonly [number, number] => {
    const found: number[] = [];
    for (let missionNumber = 2; missionNumber < 20000 && found.length < 2; missionNumber += 1) {
      if (isMissionNumber(missionNumber) && wanted(missionShape(missionNumber))) {
        found.push(missionNumber);
      }
    }
    const [first, second] = found;
    if (first === undefined || second === undefined) throw new Error('two contracts in range');
    return [first, second];
  };

  const frontOf = (missionNumber: number) => {
    const { frontBox } = missionShape(missionNumber);
    if (frontBox === null) throw new Error(`contract ${missionNumber} has one hop`);
    return frontBox;
  };

  it('carries root as its own record draws it, above an NPC user and guest', () => {
    const missionNumber = twoHop(() => true);
    const passwd = fileAt(buildMissionFrontBoxFs(missionNumber), ['etc', 'passwd']);

    expect(passwd.split('\n')[0]?.split(':')[1]).toBe(frontOf(missionNumber).rootHash);
    expect(passwd).toMatch(/:1000:1000:/);
    expect(passwd).toMatch(/^guest:[^:]*:1001:1001:/m);
  });

  it('draws its NPC user and guest on its own stream, not the key box', () => {
    const passwordsBelowRoot = (tree: Directory) =>
      fileAt(tree, ['etc', 'passwd']).split('\n').slice(1).join('\n');
    const differing = Array.from({ length: 5000 }, (_unused, index) => index + 2)
      .filter((missionNumber) => isMissionNumber(missionNumber))
      .filter((missionNumber) => missionShape(missionNumber).frontBox !== null)
      .slice(0, 20)
      .filter(
        (missionNumber) =>
          passwordsBelowRoot(buildMissionFrontBoxFs(missionNumber)) !==
          passwordsBelowRoot(buildMissionKeyBoxFs(missionNumber)),
      );

    expect(differing).toHaveLength(20);
  });

  it('draws each contract its own front-box NPC user and guest', () => {
    const passwordsBelowRoot = (tree: Directory) =>
      fileAt(tree, ['etc', 'passwd']).split('\n').slice(1).join('\n');
    const [first, second] = firstTwo((shape) => shape.frontBox !== null);

    expect(passwordsBelowRoot(buildMissionFrontBoxFs(first))).not.toBe(
      passwordsBelowRoot(buildMissionFrontBoxFs(second)),
    );
  });

  it('draws each contract its own front-box application on the database route', () => {
    const [first, second] = firstTwo((shape) => shape.frontBox?.route === 'mysql');
    const firstDrawn = drawnHashesOf(buildMissionFrontBoxFs(first));

    expect(firstDrawn.size).toBeGreaterThan(0);
    expect(disjoint(firstDrawn, drawnHashesOf(buildMissionFrontBoxFs(second)))).toBe(true);
  });

  it.each(['hydra', 'msfconsole', 'web', 'ftp', 'mysql', 'snmp'] as const)(
    'runs sshd and every door its record names on the %s route, on its own pins',
    (route) => {
      const missionNumber = twoHop((shape) => shape.frontBox?.route === route);
      const front = frontOf(missionNumber);
      const box = buildMissionFrontBoxFs(missionNumber);
      const manifest = parseDpkgVersions(fileAt(box, ['var', 'lib', 'dpkg', 'status']));

      expect(
        readOpenPorts(box)
          .map((port) => port.service)
          .sort(),
      ).toEqual(['ssh', ...front.services.map(({ service }) => service)].sort());
      expect(manifest.size).toBeGreaterThan(0);
      for (const [pkg, version] of manifest) {
        expect(version, pkg).toBe(front.versions[pkg]);
      }
    },
  );

  it('runs no database for a key kept in one, which is the key box to run', () => {
    const missionNumber = twoHop(
      (shape) =>
        shape.storage === 'database' &&
        shape.frontBox?.route !== 'mysql' &&
        !(shape.frontBox?.decoys ?? []).includes('mysql'),
    );

    expect(databaseIn(buildMissionFrontBoxFs(missionNumber))).toBeNull();
    expect(databaseIn(buildMissionKeyBoxFs(missionNumber))).not.toBeNull();
  });

  it('keeps an application of its own on the database route, not the key box one', () => {
    const missionNumber = twoHop(
      (shape) => shape.frontBox?.route === 'mysql' && shape.keyBox.database !== null,
    );
    const front = databaseIn(buildMissionFrontBoxFs(missionNumber));

    expect(front?.credentials[1]?.passwordHash).toBe(frontOf(missionNumber).database?.accountHash);
    expect(front?.tables).not.toEqual(databaseIn(buildMissionKeyBoxFs(missionNumber))?.tables);
  });

  it('holds the read-write community its record draws on the snmp route', () => {
    const missionNumber = twoHop((shape) => shape.frontBox?.route === 'snmp');

    expect(readRwCommunityHash(buildMissionFrontBoxFs(missionNumber))).toBe(
      frontOf(missionNumber).communityHash,
    );
  });
});

describe.each<Template>(['single-hop', 'two-hop'])('a decoy on a %s key box', (template) => {
  // Each is the real door of its kind as the box generates, minus what the server lays in, so
  // working it is the only way to find it holds nothing. A two-hop key box's are reached from
  // the front box rather than through a forward, and are built the same.
  it('opens each decoy to a scan beside sshd and the real doors, on the release it runs', () => {
    const numbers = Array.from({ length: 400 }, (_unused, index) => index + 2)
      .filter(isMissionNumber)
      .filter((missionNumber) => isOfTemplate(missionNumber, template))
      .slice(0, 30);
    for (const missionNumber of numbers) {
      const { keyBox } = missionShape(missionNumber);
      const label = `contract ${missionNumber}`;
      const scanned = readOpenPorts(buildMissionKeyBoxFs(missionNumber));

      expect(
        scanned.map(({ port }) => port),
        label,
      ).toEqual([22, ...keyBox.services.map(({ port }) => port)]);
      for (const service of keyBox.services) {
        expect(scanned.find(({ port }) => port === service.port)?.version, label).toContain(
          service.version,
        );
      }
    }
  });

  it('serves the stock page behind a web decoy, and nothing else', () => {
    const box = buildMissionKeyBoxFs(numberWithDecoy('web', template));

    expect(fileAt(box, ['var', 'www', 'html', 'index.html'])).toContain('It works!');
    expect(listTree(box).filter((path) => path.startsWith('var/www/'))).toEqual([
      'var/www/html/index.html',
    ]);
  });

  it('lets anonymous into an empty pub behind an ftp decoy', () => {
    const box = buildMissionKeyBoxFs(numberWithDecoy('ftp', template));

    expect(fileAt(box, ['etc', 'vsftpd.conf'])).toMatch(/^anonymous_enable=YES$/m);
    expect(nodeAt(box, ['srv', 'ftp', 'pub'])?.kind).toBe('directory');
    expect(listTree(box).filter((path) => path.startsWith('srv/'))).toEqual([]);
    expect(fileAt(box, ['var', 'log', 'vsftpd.log'])).toBe('');
  });

  it('keeps a generated application behind a database decoy, with no word and no key', () => {
    const missionNumber = numberWithDecoy('mysql', template);
    const database = databaseIn(buildMissionKeyBoxFs(missionNumber));

    expect(database?.credentials[1]?.passwordHash).toBe(
      missionShape(missionNumber).keyBox.database?.accountHash,
    );
    expect(Object.keys(database?.tables ?? {})).not.toContain('settings');
    expect(Object.keys(database?.tables ?? {})).not.toContain('api_keys');
  });

  it('answers a guessable community behind an snmp decoy, with an ordinary contact', () => {
    const box = buildMissionKeyBoxFs(numberWithDecoy('snmp', template));
    const conf = parseSnmpdConf(readSnmpdConf(box));

    expect(['monitor', 'netops']).toContain(conf.roCommunity);
    expect(conf.sysContact).toBe('netops@corp.local');
    expect(nodeAt(box, ['etc', 'snmp', 'snmpd.conf'])?.perms).toEqual(SNMPD_CONF_PERMISSIONS);
    expect(SHUT_HASHES).toContain(readRwCommunityHash(box));
    expect(fileAt(box, ['var', 'log', 'snmpd.log'])).toBe('');
  });

  it('reads line for line like the snmp route config, but for its community and contact', () => {
    // A header or a trailing newline the route's file lacks would tell a guest which is which.
    const decoyBox = buildMissionKeyBoxFs(numberWithDecoy('snmp', template));
    const decoy = readSnmpdConf(decoyBox).split('\n');
    const route = (
      missionLeakFile({ missionNumber: SNMP_ROUTE_NUMBER, role: 'key' }, DEPLOYMENT_SECRETS)
        ?.content ?? ''
    ).split('\n');

    expect(decoy).toHaveLength(route.length);
    expect(decoy[0]).toBe(route[0]);
    expect(decoy.at(-1)).toBe(route.at(-1));
  });

  it('draws both guessable communities across contracts', () => {
    const communityOf = (missionNumber: number): string | null =>
      parseSnmpdConf(readSnmpdConf(buildMissionKeyBoxFs(missionNumber))).roCommunity;
    const communities = new Set(
      Array.from({ length: 3000 }, (_unused, index) => index + 2)
        .filter(isMissionNumber)
        .filter((missionNumber) => isOfTemplate(missionNumber, template))
        .filter((missionNumber) => missionShape(missionNumber).keyBox.decoys.includes('snmp'))
        .slice(0, 40)
        .map(communityOf),
    );

    expect([...communities].sort()).toEqual(['monitor', 'netops']);
  });
});

/** The key box's root hash on the msfconsole route stays shut. */
describe('the msfconsole key box root', () => {
  it('is uncrackable, so the service hole is the only way in', () => {
    expect(UNCRACKABLE_HASHES).toContain(missionShape(MSF).keyBox.rootHash);
  });
});

/** A small structural serializer so the no-key assertion can scan the whole tree. */
const serialize = (node: FileNode): unknown =>
  node.kind === 'file'
    ? node.content
    : Object.fromEntries([...node.entries].map(([name, child]) => [name, serialize(child)]));

describe("a portforward job's target", () => {
  /** The first portforward contract whose target runs `service`. */
  const numberServing = (service: PortforwardService): number => {
    for (let missionNumber = 2; missionNumber < 5000; missionNumber += 1) {
      if (!isMissionNumber(missionNumber)) continue;
      if (missionShape(missionNumber).kind !== 'portforward') continue;
      if (portforwardJob(missionNumber).machine.service === service) return missionNumber;
    }
    throw new Error(`no portforward contract serving ${service} in range`);
  };

  it.each(['mysql', 'redis', 'web', 'ssh'] as const)(
    'runs sshd, its %s service and its decoys, and nothing more',
    (service) => {
      const missionNumber = numberServing(service);
      const box = buildMissionKeyBoxFs(missionNumber);

      expect(
        readOpenPorts(box)
          .map((port) => port.service)
          .sort(),
      ).toEqual(servicesNamedFor(missionNumber));
      expect(readOpenPorts(box)).toContainEqual(
        expect.objectContaining({ port: portforwardJob(missionNumber).machine.insidePort }),
      );
    },
  );

  it.each(['mysql', 'redis', 'web', 'ssh'] as const)(
    'shuts root on a %s target, so nobody roots it',
    (service) => {
      const missionNumber = numberServing(service);

      expect(fileAt(buildMissionKeyBoxFs(missionNumber), ['etc', 'passwd'])).toContain(
        `root:${missionShape(missionNumber).keyBox.rootHash}:`,
      );
      expect(SHUT_HASHES).toContain(missionShape(missionNumber).keyBox.rootHash);
    },
  );

  it("guards a customer database's application and root accounts with shut words", () => {
    const database = databaseIn(buildMissionKeyBoxFs(numberServing('mysql')));

    expect(database?.credentials).toHaveLength(2);
    for (const credential of database?.credentials ?? []) {
      expect(SHUT_HASHES).toContain(credential.passwordHash);
    }
  });

  it("keeps a cache server's store behind a shut password, the one the shape draws", () => {
    const missionNumber = numberServing('redis');
    const store = storeIn(buildMissionKeyBoxFs(missionNumber));

    expect(store?.requirepassHash).toBe(missionShape(missionNumber).keyBox.storeHash);
    expect(SHUT_HASHES).toContain(store?.requirepassHash);
    expect(Object.keys(store?.keys ?? {}).length).toBeGreaterThan(0);
  });

  it("keeps the same cache store for a number every time, on the job's own stream", () => {
    // Captured from the generator: a company's application, as every contract runs.
    expect(md5(JSON.stringify(storeIn(buildMissionKeyBoxFs(94))))).toBe(
      '8df04c926f3b77b8490daf115f9878c5',
    );
  });

  it('configures a cache server for its own host and port, and gives it an empty log', () => {
    const missionNumber = numberServing('redis');
    const box = buildMissionKeyBoxFs(missionNumber);

    expect(fileAt(box, ['etc', 'redis', 'redis.conf'])).toBe(
      formatRedisConf({
        hostname: `${missionShape(missionNumber).stem}-cache`,
        port: 6379,
        pidfilePath: '/var/run/redis-server.pid',
      }),
    );
    expect(fileAt(box, ['var', 'log', 'redis.log'])).toBe('');
  });

  it('keeps a store on a cache server with no database beside it, from the application it runs', () => {
    const missionNumber = Array.from({ length: 20000 }, (_unused, index) => index + 2).find(
      (candidate) =>
        isMissionNumber(candidate) &&
        missionShape(candidate).kind === 'portforward' &&
        portforwardJob(candidate).machine.service === 'redis' &&
        !missionShape(candidate).keyBox.decoys.includes('mysql'),
    )!;
    const box = buildMissionKeyBoxFs(missionNumber);

    expect(databaseIn(box)).toBeNull();
    expect(Object.keys(storeIn(box)?.keys ?? {}).length).toBeGreaterThan(0);
  });

  it('keeps no cache store, cache config or cache log on a target that runs no cache', () => {
    for (const service of ['mysql', 'web', 'ssh'] as const) {
      const box = buildMissionKeyBoxFs(numberServing(service));

      expect(storeIn(box), service).toBeNull();
      expect(nodeAt(box, ['var', 'lib', 'redis']), service).toBeUndefined();
      expect(nodeAt(box, ['etc', 'redis']), service).toBeUndefined();
      expect(nodeAt(box, ['var', 'log', 'redis.log']), service).toBeUndefined();
    }
  });

  it("serves a staff intranet's stock page", () => {
    const box = buildMissionKeyBoxFs(numberServing('web'));

    expect(fileAt(box, ['var', 'www', 'html', 'index.html'])).toContain('It works!');
  });
});

describe("a cleanup or lock-them-out job's target", () => {
  it("never gives the staff user the name of the machine's service account", () => {
    const numbers = Array.from({ length: 20000 }, (_unused, index) => index * 7919 + 3)
      .filter(isMissionNumber)
      .filter((missionNumber) => ['cleanup', 'lockout'].includes(missionKind(missionNumber)));
    for (const missionNumber of numbers) {
      const names = fileAt(buildMissionKeyBoxFs(missionNumber), ['etc', 'passwd'])
        .trimEnd()
        .split('\n')
        .map((row) => row.split(':')[0]);
      expect(new Set(names).size, `contract ${missionNumber}`).toBe(names.length);
    }
  });
});

describe("a lock-them-out job's target", () => {
  /** A spread of lock-them-out contracts. */
  const lockoutNumbers = Array.from({ length: 9000 }, (_unused, index) => index * 1663 + 3)
    .filter(isMissionNumber)
    .filter((missionNumber) => missionKind(missionNumber) === 'lockout');

  const rowsOf = (missionNumber: number): readonly string[] =>
    fileAt(buildMissionKeyBoxFs(missionNumber), ['etc', 'passwd']).trimEnd().split('\n');

  it("adds the intruder's account to the customer's own, with root's uid and the leaked word", () => {
    expect(lockoutNumbers.length).toBeGreaterThan(200);
    for (const missionNumber of lockoutNumbers) {
      const { role, account } = lockoutJob(missionNumber);
      const rootHash = missionShape(missionNumber).keyBox.rootHash;
      const rows = rowsOf(missionNumber);
      const label = `contract ${missionNumber}`;

      expect(rows, label).toHaveLength(5);
      expect(rows[0], label).toBe(`root:${rootHash}:0:0:root:/root:/bin/bash`);
      expect(rows, label).toContain(
        `${account}:${rootHash}:0:0:${account}:/var/lib/${account}:/bin/bash`,
      );
      expect(rows, label).toContain(
        `${role.serviceAccount}:*:999:999:${role.serviceAccount}:/var/lib/${role.serviceAccount}:/usr/sbin/nologin`,
      );
      expect(rows.filter((row) => /^[^:]*:[^:]*:1000:1000:/.test(row)), label).toHaveLength(1);
      expect(rows.filter((row) => row.startsWith('guest:')), label).toHaveLength(1);
      // The added name is never one the box gives an account of its own.
      expect(new Set(rows.map((row) => row.split(':')[0])).size, label).toBe(5);
    }
  });

  it('puts the added row in any slot after root, each drawn', () => {
    const slots = new Set(
      lockoutNumbers.map((missionNumber) =>
        rowsOf(missionNumber).findIndex((row) =>
          row.startsWith(`${lockoutJob(missionNumber).account}:`),
        ),
      ),
    );

    expect([...slots].sort()).toEqual([1, 2, 3, 4]);
  });
});

describe("a patch-it job's target", () => {
  /** The first patch-it contract whose hole is in `holePackage`. */
  const numberHoledIn = (holePackage: string): number => {
    for (let missionNumber = 2; missionNumber < 20000; missionNumber += 1) {
      if (!isMissionNumber(missionNumber)) continue;
      if (missionKind(missionNumber) !== 'patch') continue;
      if (patchHole(missionNumber).package === holePackage) return missionNumber;
    }
    throw new Error(`no patch-it contract holed in ${holePackage} in range`);
  };

  const manifestOf = (missionNumber: number): ReadonlyMap<string, string> =>
    parseDpkgVersions(
      fileAt(buildMissionKeyBoxFs(missionNumber), ['var', 'lib', 'dpkg', 'status']),
    );

  it.each(['nginx', 'redis', 'mysql', 'vsftpd'])(
    'runs %s on its critical release and listens on its port',
    (holePackage) => {
      const missionNumber = numberHoledIn(holePackage);
      const hole = patchHole(missionNumber);

      expect(manifestOf(missionNumber).get(holePackage)).toBe(hole.version);
      expect(liveCve(holePackage, hole.version, MISSION_ROUTE_DAY)?.severity).toBe('critical');
      expect(readOpenPorts(buildMissionKeyBoxFs(missionNumber))).toContainEqual(
        expect.objectContaining({ port: hole.port }),
      );
    },
  );

  it.each(['nginx', 'redis', 'mysql', 'vsftpd'])(
    'keeps every package but %s on a release whose hole grants a guest at most',
    (holePackage) => {
      const missionNumber = numberHoledIn(holePackage);
      for (const [key, version] of manifestOf(missionNumber)) {
        if (key === holePackage) continue;
        const release = packageTimeline(key, MISSION_ROUTE_DAY).find(
          (candidate) => candidate.version === version,
        );
        expect(['low', 'medium'], `${key} ${version}`).toContain(release?.severity);
      }
    },
  );

  it("guards a holed database's application and root accounts with shut words", () => {
    const database = databaseIn(buildMissionKeyBoxFs(numberHoledIn('mysql')));

    expect(database?.credentials).toHaveLength(2);
    for (const credential of database?.credentials ?? []) {
      expect(SHUT_HASHES).toContain(credential.passwordHash);
    }
  });
});
