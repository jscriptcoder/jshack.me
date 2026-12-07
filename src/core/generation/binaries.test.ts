import { describe, expect, it } from 'vitest';
import type { Directory, FileNode } from '../filesystem/types.js';
import { binaryStub, stubName } from './binaries.js';
import { buildWorkstationBaseFs } from './workstationFs.js';
import { buildRemoteHostFs } from './remoteHostFs.js';
import { buildApGatewayBaseFs, buildSwitchBaseFs } from './routerFs.js';

const ESSID = 'BEAN-THERE-WIFI';

const child = (directory: Directory | undefined, name: string): Directory | undefined => {
  const node = directory?.entries.get(name);
  return node?.kind === 'directory' ? node : undefined;
};

const filesIn = (directory: Directory | undefined): readonly [string, FileNode][] =>
  [...(directory?.entries ?? new Map<string, FileNode>())].filter(
    ([, node]) => node.kind === 'file',
  );

const binariesOf = (root: Directory): readonly [string, FileNode][] => [
  ...filesIn(child(root, 'bin')),
  ...filesIn(child(child(root, 'usr'), 'bin')),
  ...filesIn(child(child(root, 'usr'), 'sbin')),
];

const boxes: readonly [string, Directory][] = [
  [
    'a workstation',
    buildWorkstationBaseFs('1'.repeat(64), {
      machineName: 'workstation',
      username: 'alice',
      rootPassword: 'hunter2',
    }),
  ],
  [
    'a LAN host',
    buildRemoteHostFs(ESSID, { ip: '192.168.50.20', hostname: 'host-20', kind: 'machine' }),
  ],
  ['an access-point gateway', buildApGatewayBaseFs(ESSID)],
  ['a switch', buildSwitchBaseFs(ESSID, 2)],
];

describe('binary stubs', () => {
  it('read back the name they were stamped with', () => {
    expect(stubName(binaryStub('msfconsole'))).toBe('msfconsole');
  });

  it('name nothing for a header with no name after it', () => {
    expect(stubName(binaryStub(''))).toBeNull();
  });

  it.each(['', 'plain text\n', '\x7fELF but not a stub', 'a long text file\n'.repeat(20)])(
    'name nothing for content that is not a stub: %j',
    (content) => {
      expect(stubName(content)).toBeNull();
    },
  );

  it.each(boxes)('name the tool each binary on %s is filed under', (_label, root) => {
    const binaries = binariesOf(root);

    expect(binaries.length).toBeGreaterThan(0);
    binaries.forEach(([name, node]) => {
      expect(node.kind === 'file' ? stubName(node.content) : null, name).toBe(name);
    });
  });

  it.each(boxes)('put head, tail and wc in /bin on %s, runnable by anyone', (_label, root) => {
    const bin = new Map(filesIn(child(root, 'bin')));

    ['head', 'tail', 'wc'].forEach((name) => {
      const node = bin.get(name);
      expect(node?.kind === 'file' ? stubName(node.content) : null, name).toBe(name);
      expect(node?.perms.execute, name).toEqual(['root', 'user', 'guest']);
    });
  });

  it.each(boxes)('ship /bin/passwd on %s, runnable by anyone', (_label, root) => {
    // `passwd` is binary-gated like `su`; without a seeded binary the shell reports
    // `command not found` on every box, and a player could never change a password.
    const node = new Map(filesIn(child(root, 'bin'))).get('passwd');

    expect(node?.kind === 'file' ? stubName(node.content) : null).toBe('passwd');
    expect(node?.perms.execute).toEqual(['root', 'user', 'guest']);
  });

  it.each(boxes)('ship /bin/cp and /bin/mv on %s, runnable by anyone', (_label, root) => {
    // Without a seeded binary the shell answers `command not found` on every box.
    const bin = new Map(filesIn(child(root, 'bin')));

    ['cp', 'mv'].forEach((name) => {
      const node = bin.get(name);
      expect(node?.kind === 'file' ? stubName(node.content) : null, name).toBe(name);
      expect(node?.perms.execute, name).toEqual(['root', 'user', 'guest']);
    });
  });

  it.each(boxes)('ship /bin/ssh-keygen beside ssh on %s, runnable by anyone', (_label, root) => {
    // A key is made on whichever box the shell stands on, so every box carries the tool.
    const node = new Map(filesIn(child(root, 'bin'))).get('ssh-keygen');

    expect(node?.kind === 'file' ? stubName(node.content) : null).toBe('ssh-keygen');
    expect(node?.perms.execute).toEqual(['root', 'user', 'guest']);
  });

  it.each(boxes)('ship /bin/ssh-copy-id beside ssh on %s, runnable by anyone', (_label, root) => {
    // A key is installed from whichever box the shell stands on, so every box carries it.
    const node = new Map(filesIn(child(root, 'bin'))).get('ssh-copy-id');

    expect(node?.kind === 'file' ? stubName(node.content) : null).toBe('ssh-copy-id');
    expect(node?.perms.execute).toEqual(['root', 'user', 'guest']);
  });

  it.each(boxes)('name each library on %s as the .so it is, never as a tool', (_label, root) => {
    const libraries = filesIn(child(root, 'lib'));

    expect(libraries.length).toBeGreaterThan(0);
    libraries.forEach(([name, node]) => {
      expect(node.kind === 'file' ? stubName(node.content) : null, name).toBe(name);
    });
  });
});
