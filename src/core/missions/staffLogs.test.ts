import { describe, expect, it } from 'vitest';
import type { Directory, FileNode } from '../filesystem/types.js';
import { buildMissionFrontBoxFs, buildMissionKeyBoxFs } from '../generation/missionKeyBoxFs.js';
import { lanSubnetPrefix } from '../network/lanAddress.js';
import { databaseIn } from '../mysql/datadir.js';
import { isMissionNumber, missionAddressForNumber, missionEssid } from './missionNetwork.js';
import { missionKind, missionShape, missionTopology } from './missionShape.js';
import { materializeApGatewayFs } from '../network/materializeRouterFs.js';
import { computeApGatewayId } from '../identity/router.js';
import { forensicsFiles, forensicsStaffView } from './forensicsTrail.js';
import { incidentFiles, incidentStaffView } from './incidentTrail.js';
import { staffLogRows, staffLogs, type StaffLogsRequest } from './staffLogs.js';
import { generateHomeLan } from '../generation/generateHomeLan.js';
import { resolveLanHostIdentity } from '../generation/lanHostIdentity.js';

const POSTED_AT = Date.UTC(2026, 11, 9, 15, 0, 0);
const DAY_MS = 86_400_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const SECRET = 'staff-logs-test-secret';

/** The first `count` contract numbers from 70,000 up that satisfy `wanted`. */
const contractsWhere = (wanted: (missionNumber: number) => boolean, count = 1): number[] => {
  const found: number[] = [];
  for (let candidate = 70_000; candidate < 4_000_000 && found.length < count; candidate++) {
    if (isMissionNumber(candidate) && wanted(candidate)) found.push(candidate);
  }
  if (found.length < count) throw new Error('not enough such contracts');
  return found;
};

const isSingleHop = (missionNumber: number) =>
  missionTopology(missionNumber).frontBoxOctet === null;
const isTwoHop = (missionNumber: number) => !isSingleHop(missionNumber);

const request = (
  overrides: Partial<StaffLogsRequest> & Pick<StaffLogsRequest, 'missionNumber'>,
) => ({
  role: 'key' as const,
  postedAt: POSTED_AT,
  trail: null,
  ...overrides,
});

const boxOf = ({ missionNumber, role }: Pick<StaffLogsRequest, 'missionNumber' | 'role'>) =>
  role === 'key' ? buildMissionKeyBoxFs(missionNumber) : buildMissionFrontBoxFs(missionNumber);

const childAt = (root: Directory, path: readonly string[]): FileNode | undefined =>
  path.reduce<FileNode | undefined>(
    (node, name) => (node?.kind === 'directory' ? node.entries.get(name) : undefined),
    root,
  );

/** The live logs a box was built with: every file in its `/var/log`. A generated box holds no
 *  rotation; only the server lays one, as a trail. */
const liveLogsOf = (box: Directory): ReadonlyMap<string, FileNode> => {
  const logs = childAt(box, ['var', 'log']);
  if (logs?.kind !== 'directory') return new Map();
  return new Map([...logs.entries].filter(([, node]) => node.kind === 'file'));
};

const servesWeb = (box: Directory) => childAt(box, ['var', 'www', 'html']) !== undefined;

const contentAt = (files: ReturnType<typeof staffLogs>, path: string): string =>
  files.find((written) => written.path === path)?.content ?? '';

const linesOf = (content: string) => content.split('\n').filter((line) => line !== '');

/** When a line was written, read from whichever stamp its daemon writes. */
const stampOf = (line: string): number => {
  const at = (year: string | number, month: string, day: string, clock: readonly string[]) =>
    Date.UTC(Number(year), MONTHS.indexOf(month), Number(day), ...clock.map(Number));
  const access = /\[(\d\d)\/([A-Z][a-z]{2})\/(\d{4}):(\d\d):(\d\d):(\d\d) \+0000\]/.exec(line);
  if (access) return at(access[3] ?? '', access[2] ?? '', access[1] ?? '', access.slice(4));
  const vsftpd = /^[A-Z][a-z]{2} ([A-Z][a-z]{2}) +(\d+) (\d\d):(\d\d):(\d\d) (\d{4})/.exec(line);
  if (vsftpd) return at(vsftpd[6] ?? '', vsftpd[1] ?? '', vsftpd[2] ?? '', vsftpd.slice(3, 6));
  const mysql = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)\.000000Z/.exec(line);
  if (mysql) {
    return Date.UTC(
      Number(mysql[1]),
      Number(mysql[2]) - 1,
      Number(mysql[3]),
      ...mysql.slice(4).map(Number),
    );
  }
  const redis = /^\d+:\w +(\d+) ([A-Z][a-z]{2}) (\d{4}) (\d\d):(\d\d):(\d\d)\.000/.exec(line);
  if (redis) return at(redis[3] ?? '', redis[2] ?? '', redis[1] ?? '', redis.slice(4));
  const syslog = /^([A-Z][a-z]{2}) +(\d+) (\d\d):(\d\d):(\d\d) /.exec(line);
  if (syslog) return at(2026, syslog[1] ?? '', syslog[2] ?? '', syslog.slice(3));
  throw new Error(`no stamp on: ${line}`);
};

/** The latest moment any rotated log among `files` records. */
const lastStampIn = (files: readonly { readonly path: string; readonly content: string }[]) =>
  Math.max(
    ...files
      .filter(({ path }) => /^\/var\/log\/.+\.\d+$/.test(path))
      .flatMap(({ content }) => linesOf(content).map(stampOf)),
  );

const BUSY_LOGS = new Set(['auth.log', 'access.log']);

describe('the lines a contract box was born holding', () => {
  it('writes one file for each live log the box keeps, with its permissions', () => {
    const [missionNumber = 0] = contractsWhere(isSingleHop);
    const written = staffLogs(request({ missionNumber }));
    const logs = liveLogsOf(boxOf({ missionNumber, role: 'key' }));

    expect(written.map(({ path }) => path).sort()).toEqual(
      [...logs.keys()].map((name) => `/var/log/${name}`).sort(),
    );
    written.forEach(({ path, perms }) => {
      const born = logs.get(path.replace('/var/log/', ''));
      expect(born?.kind).toBe('file');
      expect(perms).toEqual(born?.kind === 'file' ? born.perms : 'no such log');
    });
  });

  it('dates every line in the day before the posting, in the order they happened', () => {
    contractsWhere(() => true, 40).forEach((missionNumber) => {
      staffLogs(request({ missionNumber })).forEach(({ content }) => {
        const stamps = linesOf(content).map(stampOf);
        stamps.forEach((stamp) => {
          expect(stamp).toBeGreaterThanOrEqual(POSTED_AT - DAY_MS);
          expect(stamp).toBeLessThan(POSTED_AT);
        });
        expect(stamps).toEqual([...stamps].sort((first, second) => first - second));
      });
    });
  });

  it('fills a busy log with 30 to 80 lines and a quiet one with 5 to 20', () => {
    contractsWhere(() => true, 150).forEach((missionNumber) => {
      const box = boxOf({ missionNumber, role: 'key' });
      staffLogs(request({ missionNumber })).forEach(({ path, content }) => {
        const name = path.replace('/var/log/', '');
        const count = linesOf(content).length;
        if (name === 'access.log' && !servesWeb(box)) {
          expect(count).toBe(0);
        } else if (BUSY_LOGS.has(name)) {
          expect(count, `${missionNumber} ${name}`).toBeGreaterThanOrEqual(30);
          expect(count, `${missionNumber} ${name}`).toBeLessThanOrEqual(80);
        } else {
          expect(count, `${missionNumber} ${name}`).toBeGreaterThanOrEqual(5);
          expect(count, `${missionNumber} ${name}`).toBeLessThanOrEqual(20);
        }
      });
    });
  });

  it('lets the staff into a box facing the internet from their homes, beside strangers who never got in', () => {
    contractsWhere(isSingleHop, 20).forEach((missionNumber) => {
      const lan = `${lanSubnetPrefix(missionEssid(missionNumber))}.`;
      const auth = linesOf(contentAt(staffLogs(request({ missionNumber })), '/var/log/auth.log'));
      const accepted = auth.filter((line) => line.includes('Accepted password for root from '));
      const failed = auth.filter((line) => line.includes('Failed password'));
      const sourceOf = (line: string) => /from (\S+)$/.exec(line)?.[1] ?? '';

      expect(accepted.length).toBeGreaterThan(0);
      expect(failed.length).toBeGreaterThan(0);
      accepted.forEach((line) => expect(sourceOf(line).startsWith(lan)).toBe(false));
      const homes = new Set(accepted.map(sourceOf));
      failed.forEach((line) => expect(homes.has(sourceOf(line))).toBe(false));
    });
  });

  it('lets the staff into the box behind a front box only from the front box, where no stranger knocks', () => {
    contractsWhere(isTwoHop, 20).forEach((missionNumber) => {
      const front = `${lanSubnetPrefix(missionEssid(missionNumber))}.${missionTopology(missionNumber).frontBoxOctet}`;
      const auth = linesOf(contentAt(staffLogs(request({ missionNumber })), '/var/log/auth.log'));

      expect(auth.some((line) => line.endsWith(`Accepted password for root from ${front}`))).toBe(
        true,
      );
      auth
        .filter((line) => line.includes(' from '))
        .forEach((line) => expect(line.endsWith(` from ${front}`), line).toBe(true));
      expect(auth.some((line) => line.includes('Failed password'))).toBe(false);
    });
  });

  it('names only the pages the box serves, at their sizes, and leaves the web log of a box serving none empty', () => {
    const [serving = 0] = contractsWhere((number) => servesWeb(buildMissionKeyBoxFs(number)));
    const [silent = 0] = contractsWhere((number) => !servesWeb(buildMissionKeyBoxFs(number)));
    const page = childAt(buildMissionKeyBoxFs(serving), ['var', 'www', 'html', 'index.html']);
    const size = page?.kind === 'file' ? page.content.length : -1;

    linesOf(
      contentAt(staffLogs(request({ missionNumber: serving })), '/var/log/access.log'),
    ).forEach((line) => expect(line).toMatch(new RegExp(`"GET / HTTP/1\\.1" 200 ${size}$`)));
    expect(contentAt(staffLogs(request({ missionNumber: silent })), '/var/log/access.log')).toBe(
      '',
    );
  });

  it("records the firewall dropping the gateway's routine broadcasts to the LAN", () => {
    const [missionNumber = 0] = contractsWhere(isSingleHop);
    const gateway = `${lanSubnetPrefix(missionEssid(missionNumber))}.1`;
    const kern = linesOf(contentAt(staffLogs(request({ missionNumber })), '/var/log/kern.log'));

    kern.forEach((line) =>
      expect(line).toMatch(
        new RegExp(
          `kernel: \\[iptables\\] DROP IN=eth0 SRC=${gateway.replaceAll('.', '\\.')} DST=239\\.255\\.255\\.250 PROTO=UDP DPT=1900$`,
        ),
      ),
    );
  });

  it('queries only the tables of the application the box was built with', () => {
    const numbers = contractsWhere(
      (number) => databaseIn(buildMissionKeyBoxFs(number)) !== null,
      10,
    );
    numbers.forEach((missionNumber) => {
      const database = databaseIn(buildMissionKeyBoxFs(missionNumber));
      const tables = new Set(Object.keys(database?.tables ?? {}));
      const queries = linesOf(
        contentAt(staffLogs(request({ missionNumber })), '/var/log/mysql.log'),
      );
      const named = queries.flatMap((line) => /(?:FROM|DESCRIBE) (\w+)/.exec(line)?.slice(1) ?? []);

      expect(queries.length).toBeGreaterThan(0);
      named.forEach((table) => expect(tables.has(table), `${missionNumber} ${table}`).toBe(true));
    });
  });

  it('writes the same lines for the same posting, and others for another', () => {
    const [missionNumber = 0] = contractsWhere(isSingleHop);

    expect(staffLogs(request({ missionNumber }))).toEqual(staffLogs(request({ missionNumber })));
    expect(staffLogs(request({ missionNumber, postedAt: POSTED_AT + 3_600_000 }))).not.toEqual(
      staffLogs(request({ missionNumber })),
    );
  });

  it('draws each box of each contract its own day', () => {
    const singles = contractsWhere(isSingleHop, 20);
    const [twoHop = 0] = contractsWhere(isTwoHop);
    const kernStamps = (
      overrides: Pick<StaffLogsRequest, 'missionNumber'> & Partial<StaffLogsRequest>,
    ) =>
      linesOf(contentAt(staffLogs(request(overrides)), '/var/log/kern.log'))
        .map(stampOf)
        .join();

    expect(new Set(singles.map((missionNumber) => kernStamps({ missionNumber }))).size).toBe(
      singles.length,
    );
    expect(kernStamps({ missionNumber: twoHop })).not.toEqual(
      kernStamps({ missionNumber: twoHop, role: 'front' }),
    );
  });

  it('spreads a busy log over the whole day rather than bunching it', () => {
    const [missionNumber = 0] = contractsWhere(
      (number) => isSingleHop(number) && servesWeb(buildMissionKeyBoxFs(number)),
    );
    const files = staffLogs(request({ missionNumber }));

    ['/var/log/auth.log', '/var/log/access.log'].forEach((path) => {
      const stamps = linesOf(contentAt(files, path)).map(stampOf);
      expect(Math.max(...stamps) - Math.min(...stamps), path).toBeGreaterThan(DAY_MS / 2);
    });
  });

  it("writes every line as the box's own daemon writes it", () => {
    const address = String.raw`\d{1,3}(?:\.\d{1,3}){3}`;
    const syslog = String.raw`^[A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d \S+ `;
    const shapes: Readonly<Record<string, readonly RegExp[]>> = {
      'auth.log': [
        new RegExp(
          String.raw`${syslog}sshd\[\d+\]: (Failed|Accepted) password for root from ${address}$`,
        ),
        new RegExp(
          String.raw`${syslog}sshd\[\d+\]: pam_unix\(sshd:session\): session opened for user root\(uid=0\) by \(uid=0\)$`,
        ),
        new RegExp(
          String.raw`${syslog}sshd\[\d+\]: pam_unix\(sshd:session\): session closed for user root$`,
        ),
      ],
      'access.log': [new RegExp(String.raw`^${address} - - \[[^\]]+\] "GET / HTTP/1\.1" 200 \d+$`)],
      'kern.log': [
        new RegExp(
          String.raw`${syslog}kernel: \[iptables\] DROP IN=eth0 SRC=${address} DST=239\.255\.255\.250 PROTO=UDP DPT=1900$`,
        ),
      ],
      'vsftpd.log': [
        new RegExp(
          String.raw`^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d \d{4} \[pid \d+\] CONNECT: Client "${address}"$`,
        ),
        new RegExp(
          String.raw`^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d \d{4} \[pid \d+\] \[anonymous\] OK LOGIN: Client "${address}"$`,
        ),
      ],
      'snmpd.log': [
        new RegExp(String.raw`${syslog}snmpd\[\d+\]: Connection from UDP: \[${address}\]$`),
      ],
      'mysql.log': [
        /^\S+Z\t\d+ Connect\troot@127\.0\.0\.1 on \w+ using TCP\/IP$/,
        /^\S+Z\t\d+ Query\t(SHOW TABLES|DESCRIBE \w+|SELECT \* FROM \w+)$/,
      ],
      'redis.log': [
        /^\d+:M [ \d]\d [A-Z][a-z]{2} \d{4} \S+ \* Client connected from 127\.0\.0\.1$/,
        /^\d+:M [ \d]\d [A-Z][a-z]{2} \d{4} \S+ \* \d+ changes in \d+ seconds\. Saving\.\.\.$/,
        /^\d+:M [ \d]\d [A-Z][a-z]{2} \d{4} \S+ \* Background saving started by pid \d+$/,
        /^\d+:C [ \d]\d [A-Z][a-z]{2} \d{4} \S+ \* DB saved on disk$/,
        /^\d+:M [ \d]\d [A-Z][a-z]{2} \d{4} \S+ \* Background saving terminated with success$/,
      ],
    };
    const boxes = contractsWhere(isTwoHop, 30).flatMap((missionNumber) => [
      request({ missionNumber }),
      request({ missionNumber, role: 'front' }),
    ]);
    const seen = new Set<string>();

    boxes.forEach((box) =>
      staffLogs(box).forEach(({ path, content }) => {
        const name = path.replace('/var/log/', '');
        linesOf(content).forEach((line) => {
          seen.add(name);
          expect(
            (shapes[name] ?? []).some((shape) => shape.test(line)),
            `${box.missionNumber} ${line}`,
          ).toBe(true);
        });
      }),
    );
    expect([...seen].sort()).toEqual(Object.keys(shapes).sort());
  });

  it('opens a root session only on an accepted login, and closes it later under the same pid', () => {
    contractsWhere(isSingleHop, 10).forEach((missionNumber) => {
      const lines = linesOf(contentAt(staffLogs(request({ missionNumber })), '/var/log/auth.log'));
      const pidOf = (line: string) => /sshd\[(\d+)\]/.exec(line)?.[1];
      const opened = lines.filter((line) => line.includes('session opened'));

      expect(opened.length).toBeGreaterThan(0);
      opened.forEach((line) => {
        expect(lines[lines.indexOf(line) - 1], line).toMatch(
          new RegExp(String.raw`sshd\[${pidOf(line)}\]: Accepted password for root from `),
        );
        const closedAt = lines.findIndex(
          (other) => other.includes('session closed') && pidOf(other) === pidOf(line),
        );
        expect(closedAt, line).toBeGreaterThan(lines.indexOf(line));
        expect(stampOf(lines[closedAt] ?? '')).toBeGreaterThan(stampOf(line));
      });
    });
  });

  it('connects every database session before it asks anything, a second between each', () => {
    const [missionNumber = 0] = contractsWhere(
      (number) => isSingleHop(number) && liveLogsOf(buildMissionKeyBoxFs(number)).has('mysql.log'),
    );
    const lines = linesOf(contentAt(staffLogs(request({ missionNumber })), '/var/log/mysql.log'));
    const pidOf = (line: string) => /\t(\d+) /.exec(line)?.[1];

    lines
      .filter((line) => line.includes('Connect'))
      .forEach((connect) => {
        const session = lines.filter((line) => pidOf(line) === pidOf(connect));
        expect(session[0]).toBe(connect);
        session.forEach((line, index) => {
          expect(stampOf(line) - stampOf(connect), line).toBe(index * 1_000);
        });
      });
  });

  it('writes the front box the logs it keeps, not the key box behind it', () => {
    const [missionNumber = 0] = contractsWhere(
      (number) =>
        isTwoHop(number) &&
        [...liveLogsOf(buildMissionFrontBoxFs(number)).keys()].sort().join() !==
          [...liveLogsOf(buildMissionKeyBoxFs(number)).keys()].sort().join(),
    );

    expect(
      staffLogs(request({ missionNumber, role: 'front' }))
        .map(({ path }) => path)
        .sort(),
    ).toEqual(
      [...liveLogsOf(buildMissionFrontBoxFs(missionNumber)).keys()]
        .map((name) => `/var/log/${name}`)
        .sort(),
    );
  });

  it('ends a forensics trail at the last line it lays on either box', () => {
    const [missionNumber = 0] = contractsWhere(
      (number) => missionKind(number) === 'forensics' && isTwoHop(number),
    );
    const laid = (['front', 'key'] as const).flatMap((role) =>
      forensicsFiles({ missionNumber, role }, SECRET, POSTED_AT),
    );

    expect(forensicsStaffView(missionNumber, SECRET, POSTED_AT).endsAt).toBe(lastStampIn(laid));
  });

  it('ends an incident trail at the last line it lays on its edge machine', () => {
    const [missionNumber = 0] = contractsWhere((number) => missionKind(number) === 'incident');

    expect(incidentStaffView(missionNumber, SECRET, POSTED_AT).endsAt).toBe(
      lastStampIn(incidentFiles(missionNumber, SECRET, POSTED_AT)),
    );
  });

  it("starts after the last line of a forensics trail and lets in the trail's own staff", () => {
    contractsWhere((number) => missionKind(number) === 'forensics', 10).forEach((missionNumber) => {
      const trail = forensicsStaffView(missionNumber, SECRET, POSTED_AT);
      const role = isSingleHop(missionNumber) ? 'key' : 'front';
      const written = staffLogs(request({ missionNumber, role, trail }));
      const homes = linesOf(contentAt(written, '/var/log/auth.log'))
        .filter((line) => line.includes('Accepted password'))
        .map((line) => /from (\S+)$/.exec(line)?.[1] ?? '');

      written.forEach(({ content }) =>
        linesOf(content).forEach((line) => expect(stampOf(line)).toBeGreaterThan(trail.endsAt)),
      );
      homes.forEach((home) => expect(trail.staffHomes).toContain(home));
    });
  });

  it('starts after the last line of an incident trail on its edge machine', () => {
    contractsWhere((number) => missionKind(number) === 'incident', 10).forEach((missionNumber) => {
      const trail = incidentStaffView(missionNumber, SECRET, POSTED_AT);
      const written = staffLogs(request({ missionNumber, role: 'front', trail }));

      written.forEach(({ content }) =>
        linesOf(content).forEach((line) => expect(stampOf(line)).toBeGreaterThan(trail.endsAt)),
      );
    });
  });

  it('keeps a session in every log whose daemon runs when a trail leaves only minutes, and no more than fits', () => {
    // The longest session any daemon here leaves is four lines: a database connect and its
    // three queries, or the store's save.
    const LONGEST_SESSION = 4;
    const trail = { staffHomes: ['81.20.33.7'], endsAt: POSTED_AT - 3 * 60_000 };

    contractsWhere(isSingleHop, 10).forEach((missionNumber) => {
      const box = boxOf({ missionNumber, role: 'key' });
      staffLogs(request({ missionNumber, trail })).forEach(({ path, content }) => {
        const lines = linesOf(content);
        if (path === '/var/log/access.log' && !servesWeb(box)) return;
        expect(lines.length, `${missionNumber} ${path}`).toBeGreaterThan(0);
        expect(lines.length, `${missionNumber} ${path}`).toBeLessThanOrEqual(LONGEST_SESSION);
        lines.forEach((line) => expect(stampOf(line)).toBeGreaterThan(trail.endsAt));
      });
    });
  });

  it('keeps whole sessions after a trail, never a line torn from one that began before it', () => {
    /** The lines whose session's opening line the log does not hold before them. */
    const tornLines = (content: string): readonly string[] => {
      const lines = linesOf(content);
      return lines.filter((line, index) => {
        const before = lines.slice(0, index);
        const opened = (pattern: string) =>
          before.some((earlier) => new RegExp(pattern).test(earlier));
        const session = /sshd\[(\d+)\]: pam_unix\(sshd:session\): session (opened|closed)/.exec(
          line,
        );
        if (session) {
          const opener = session[2] === 'opened' ? 'Accepted password' : String.raw`session opened`;
          return !opened(String.raw`sshd\[${session[1]}\]: .*${opener}`);
        }
        const login = /\[pid (\d+)\] \[anonymous\] OK LOGIN/.exec(line);
        if (login) return !opened(String.raw`\[pid ${login[1]}\] CONNECT`);
        const query = /\t(\d+) Query\t/.exec(line);
        if (query) return !opened(String.raw`\t${query[1]} Connect\t`);
        const saved = /^(\d+):C .*DB saved on disk$/.exec(line);
        if (saved) return !opened(String.raw`Background saving started by pid ${saved[1]}$`);
        return false;
      });
    };
    const endings = [3, 30, 180, 540, 1_200].map((minutes) => POSTED_AT - minutes * 60_000);

    contractsWhere(isSingleHop, 40).forEach((missionNumber) => {
      endings.forEach((endsAt) => {
        const trail = { staffHomes: ['81.20.33.7'], endsAt };
        staffLogs(request({ missionNumber, trail })).forEach(({ path, content }) => {
          expect(tornLines(content), `${missionNumber} ${path} after ${endsAt}`).toEqual([]);
        });
      });
    });
  });
});

describe("the rows a contract's accept writes", () => {
  /** The machine id of the box at `octet` on the contract's network. */
  const machineAt = (missionNumber: number, octet: number): string => {
    const essid = missionEssid(missionNumber);
    const lan = generateHomeLan(essid);
    const host = lan.hosts.find((candidate) => candidate.ip === `${lan.subnet}.${octet}`);
    if (host === undefined) throw new Error(`nothing at .${octet}`);
    return resolveLanHostIdentity(host, essid).machineId;
  };

  /** The rows for one box, root's files filed under the staff's key on the contract's network. */
  const asRows = (missionNumber: number, machineId: string, files: ReturnType<typeof staffLogs>) =>
    files.map(({ path, content, perms }) => ({
      machine_id: machineId,
      path,
      writer_key: `staff:${missionEssid(missionNumber)}`,
      owner: 'root',
      content,
      permissions: perms,
    }));

  it('writes the key box of a one-box job its lines, at its machine, and nothing else', () => {
    const [missionNumber = 0] = contractsWhere(
      (number) => isSingleHop(number) && missionKind(number) === 'key',
    );
    const keyBox = machineAt(missionNumber, missionTopology(missionNumber).keyBoxOctet);

    expect(staffLogRows(missionNumber, POSTED_AT, SECRET)).toEqual(
      asRows(missionNumber, keyBox, staffLogs(request({ missionNumber }))),
    );
  });

  it('writes the front box its lines too on a two-hop job', () => {
    const [missionNumber = 0] = contractsWhere(
      (number) => isTwoHop(number) && missionKind(number) === 'key',
    );
    const { keyBoxOctet, frontBoxOctet } = missionTopology(missionNumber);

    expect(staffLogRows(missionNumber, POSTED_AT, SECRET)).toEqual([
      ...asRows(
        missionNumber,
        machineAt(missionNumber, keyBoxOctet),
        staffLogs(request({ missionNumber })),
      ),
      ...asRows(
        missionNumber,
        machineAt(missionNumber, frontBoxOctet ?? 0),
        staffLogs(request({ missionNumber, role: 'front' })),
      ),
    ]);
  });

  it("carries on from the trail on a forensics job's boxes", () => {
    const [missionNumber = 0] = contractsWhere((number) => missionKind(number) === 'forensics');
    const trail = forensicsStaffView(missionNumber, SECRET, POSTED_AT);
    const keyBox = machineAt(missionNumber, missionTopology(missionNumber).keyBoxOctet);

    expect(staffLogRows(missionNumber, POSTED_AT, SECRET)).toEqual(
      expect.arrayContaining(
        asRows(missionNumber, keyBox, staffLogs(request({ missionNumber, trail }))),
      ),
    );
  });

  it("carries on from the trail on an incident job's boxes", () => {
    const [missionNumber = 0] = contractsWhere((number) => missionKind(number) === 'incident');
    const trail = incidentStaffView(missionNumber, SECRET, POSTED_AT);
    const front = machineAt(missionNumber, missionTopology(missionNumber).frontBoxOctet ?? 0);

    expect(staffLogRows(missionNumber, POSTED_AT, SECRET)).toEqual(
      expect.arrayContaining(
        asRows(missionNumber, front, staffLogs(request({ missionNumber, role: 'front', trail }))),
      ),
    );
  });
});

describe("the rows a portforward job's accept writes on its router", () => {
  const portforwards = (count = 1) =>
    contractsWhere((number) => missionKind(number) === 'portforward', count);
  const routerOf = (missionNumber: number) =>
    materializeApGatewayFs({ essid: missionEssid(missionNumber) }, []);
  const rowsOn = (missionNumber: number, postedAt = POSTED_AT) =>
    staffLogRows(missionNumber, postedAt, undefined);
  const contentOf = (rows: ReturnType<typeof staffLogRows>, path: string): string =>
    rows.find((written) => written.path === path)?.content ?? '';
  const sourceOf = (line: string) => /from (\S+)$/.exec(line)?.[1] ?? '';
  const ADDRESS = /^\d{1,3}(?:\.\d{1,3}){3}$/;
  const hostOf = (line: string) => /^[A-Z][a-z]{2} +\d+ [\d:]+ (\S+) /.exec(line)?.[1] ?? '';
  /** What the router's own rotated auth.log remembers: who ran it, and the name it logs under. */
  const rotatedAuthOf = (missionNumber: number) => {
    const rotated = childAt(routerOf(missionNumber), ['var', 'log', 'auth.log.1']);
    const [first = ''] = linesOf(rotated?.kind === 'file' ? rotated.content : '');
    return { admin: sourceOf(first), hostname: hostOf(first) };
  };

  it('writes each live log the router keeps, at the router, under the staff key, and leaves its rotations alone', () => {
    const [missionNumber = 0] = portforwards();
    const essid = missionEssid(missionNumber);
    const logs = liveLogsOf(routerOf(missionNumber));
    const live = [...logs.keys()].filter((name) => !/\.\d+$/.test(name));
    const rows = rowsOn(missionNumber);

    expect(live.length).toBeGreaterThan(0);
    expect(rows.map(({ path }) => path).sort()).toEqual(
      live.map((name) => `/var/log/${name}`).sort(),
    );
    rows.forEach((written) => {
      const born = logs.get(written.path.replace('/var/log/', ''));
      expect(written).toEqual({
        machine_id: computeApGatewayId(essid),
        path: written.path,
        writer_key: `staff:${essid}`,
        owner: 'root',
        content: written.content,
        permissions: born?.kind === 'file' ? born.perms : 'no such log',
      });
    });
  });

  it('dates every line in the day before the posting, in the order they happened', () => {
    portforwards(20).forEach((missionNumber) => {
      rowsOn(missionNumber).forEach(({ content }) => {
        const stamps = linesOf(content).map(stampOf);
        stamps.forEach((stamp) => {
          expect(stamp).toBeGreaterThanOrEqual(POSTED_AT - DAY_MS);
          expect(stamp).toBeLessThan(POSTED_AT);
        });
        expect(stamps).toEqual([...stamps].sort((first, second) => first - second));
      });
    });
  });

  it('lets its admin in from the machine its rotated auth.log names, beside strangers who never got in', () => {
    portforwards(20).forEach((missionNumber) => {
      const lan = `${lanSubnetPrefix(missionEssid(missionNumber))}.`;
      const { admin, hostname } = rotatedAuthOf(missionNumber);
      const auth = linesOf(contentOf(rowsOn(missionNumber), '/var/log/auth.log'));
      const accepted = auth.filter((line) => line.includes('Accepted password for root from '));
      const failed = auth.filter((line) => line.includes('Failed password'));

      expect(admin.startsWith(lan)).toBe(true);
      expect(auth.length).toBeGreaterThanOrEqual(30);
      expect(auth.length).toBeLessThanOrEqual(80);
      expect(accepted.length).toBeGreaterThan(0);
      expect(failed.length).toBeGreaterThan(0);
      accepted.forEach((line) => expect(sourceOf(line)).toBe(admin));
      failed.forEach((line) => {
        expect(sourceOf(line), line).toMatch(ADDRESS);
        expect(sourceOf(line).startsWith(lan), line).toBe(false);
      });
      auth.forEach((line) => expect(hostOf(line)).toBe(hostname));
    });
  });

  it('records the firewall dropping strangers who probe a port the router neither serves nor forwards', () => {
    portforwards(20).forEach((missionNumber) => {
      const lan = `${lanSubnetPrefix(missionEssid(missionNumber))}.`;
      const { hostname } = rotatedAuthOf(missionNumber);
      const publicAddress = (missionAddressForNumber(missionNumber) ?? '').replaceAll('.', '\\.');
      const forwarded = new Set(
        missionShape(missionNumber).forwards.map((forward) => forward.publicPort),
      );
      const kern = linesOf(contentOf(rowsOn(missionNumber), '/var/log/kern.log'));
      const drop = new RegExp(
        String.raw`^[A-Z][a-z]{2} +\d+ [\d:]+ (\S+) kernel: \[iptables\] DROP IN=eth0 SRC=(\S+) DST=${publicAddress} PROTO=TCP DPT=(\d+)$`,
      );

      expect(kern.length).toBeGreaterThanOrEqual(5);
      expect(kern.length).toBeLessThanOrEqual(20);
      kern.forEach((line) => {
        const [, host = '', source = '', port = ''] = drop.exec(line) ?? [];
        expect(host, line).toBe(hostname);
        expect(source, line).toMatch(ADDRESS);
        expect(source.startsWith(lan), line).toBe(false);
        expect(Number(port), line).not.toBe(22);
        expect(forwarded.has(Number(port)), line).toBe(false);
      });
    });
  });

  it("records the night's log rotation, the one thing it runs every day, at the midnight inside the day", () => {
    const [missionNumber = 0] = portforwards();
    const { hostname } = rotatedAuthOf(missionNumber);
    const rotationAt = (postedAt: number) => {
      const syslog = linesOf(contentOf(rowsOn(missionNumber, postedAt), '/var/log/syslog'));
      expect(syslog).toHaveLength(3);
      const [starting = '', deactivated = '', finished = ''] = syslog;
      expect(starting).toMatch(/ systemd\[1\]: Starting Rotate log files\.\.\.$/);
      expect(deactivated).toMatch(/ systemd\[1\]: logrotate\.service: Deactivated successfully\.$/);
      expect(finished).toMatch(/ systemd\[1\]: Finished Rotate log files\.$/);
      syslog.forEach((line) => expect(hostOf(line)).toBe(hostname));
      expect(stampOf(deactivated)).toBe(stampOf(finished));
      expect(stampOf(finished) - stampOf(starting)).toBeLessThanOrEqual(40_000);
      return stampOf(starting);
    };

    expect(rotationAt(POSTED_AT)).toBe(Date.UTC(2026, 11, 9));
    expect(rotationAt(Date.UTC(2026, 11, 9))).toBe(Date.UTC(2026, 11, 8));
    expect(rotationAt(Date.UTC(2026, 11, 9, 0, 0, 1))).toBe(Date.UTC(2026, 11, 9));
  });

  it('leaves its web log empty, as it serves no web, and keeps no log for an agent it does not run', () => {
    portforwards(10).forEach((missionNumber) => {
      const rows = rowsOn(missionNumber);

      expect(contentOf(rows, '/var/log/access.log')).toBe('');
      expect(rows.some(({ path }) => path === '/var/log/snmpd.log')).toBe(false);
    });
  });

  it('draws each router its own day', () => {
    const numbers = portforwards(20);
    const kernStamps = (missionNumber: number) =>
      linesOf(contentOf(rowsOn(missionNumber), '/var/log/kern.log'))
        .map(stampOf)
        .join();

    expect(new Set(numbers.map(kernStamps)).size).toBe(numbers.length);
  });

  it('writes the same rows for the same posting, and others for another', () => {
    const [missionNumber = 0] = portforwards();

    expect(rowsOn(missionNumber)).toEqual(rowsOn(missionNumber));
    expect(rowsOn(missionNumber, POSTED_AT + 3_600_000)).not.toEqual(rowsOn(missionNumber));
  });
});
