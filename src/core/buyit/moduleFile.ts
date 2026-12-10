/**
 * The exploit module buyit.io sells for a release whose CVE has not been published yet:
 * a plain text file a player saves with `curl … > file` under `~/.msf4/modules/`, where
 * `msfconsole` finds it.
 *
 * The file is the loot. Whoever holds it holds the exploit: it copies with `scp`, mails
 * as an attachment and is read off a rooted box like any other file. What makes it
 * unforgeable is its `token:` line, made under a server-only secret (`moduleToken.ts`);
 * the header lines are for the player and are never trusted by the server.
 *
 * Safe for the bundle: nothing here knows the secret. The one reader that trusts a header
 * is the client judging a `--local` fire on the player's own workstation, which cannot
 * check a token and needs none: a forged module there opens only a box the player owns.
 */

import type { CveSeverity } from '../cve/packageTimeline.js';
import type { Directory, FileNode } from '../filesystem/types.js';

/** Where modules live, under the home of the account running `msfconsole`. */
export const MODULES_DIR = '.msf4/modules';

export type ModuleRelease = {
  readonly pkg: string;
  readonly version: string;
  readonly cve: string;
  readonly severity: CveSeverity;
  readonly token: string;
};

/** The whole file for one release, ending in a newline so modules concatenate. */
export const formatModule = ({ pkg, version, cve, severity, token }: ModuleRelease): string =>
  [
    '##',
    `# Exploit module: ${pkg} ${version}`,
    `# ${cve} (${severity})`,
    '# Distributed by buyit.io. Not for resale.',
    '##',
    `token: ${token}`,
    '',
  ].join('\n');

const TOKEN_LINE = /^token: ([0-9a-f]{64})$/;
const CVE_ID = /\bCVE-\d{4}-\d{7}\b/g;

/** Every token a file carries, one per `token:` line; any other line is ignored, so a
 *  file holding several modules, or notes beside one, still reads. */
export const readModuleTokens = (content: string): ReadonlySet<string> =>
  new Set(
    content.split('\n').flatMap((line) => {
      const match = TOKEN_LINE.exec(line.trim());
      return match?.[1] === undefined ? [] : [match[1]];
    }),
  );

/** Every CVE id a file names. */
export const readModuleCves = (content: string): ReadonlySet<string> =>
  new Set(content.match(CVE_ID) ?? []);

/** The node at `path` under `root`, or undefined. */
const nodeAt = (root: Directory, path: string): FileNode | undefined =>
  path
    .split('/')
    .filter((segment) => segment !== '')
    .reduce<FileNode | undefined>(
      (node, segment) => (node?.kind === 'directory' ? node.entries.get(segment) : undefined),
      root,
    );

/** Every file's content under `node`, at any depth. */
const contentsUnder = (node: FileNode | undefined): readonly string[] => {
  if (node === undefined) return [];
  if (node.kind === 'file') return [node.content];
  return [...node.entries.values()].flatMap(contentsUnder);
};

/** The content of every file under `home`'s modules directory in `root`. */
export const moduleContentsIn = (root: Directory, home: string): readonly string[] =>
  contentsUnder(nodeAt(root, `${home}/${MODULES_DIR}`));
