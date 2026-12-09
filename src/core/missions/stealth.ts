/**
 * What a client reads to know whether a job was done unseen: the logs on every machine the job
 * needed rooted, against that machine as it was born.
 *
 * A contract's box was in use before the job was posted: its live logs hold its own staff's lines,
 * written once when the job is taken, and nobody else writes them afterwards, so every other line
 * there was left by someone who came in. The client asks for `/var/log` exactly as it was born:
 * the same files, each holding the staff's lines and nothing else, in their order. A line of
 * someone else's, a staff line cut or changed, a file that was not there, or a log gone all give
 * somebody away, whoever did it, so a log emptied reads as plainly as one left alone. Nothing
 * outside `/var/log` counts: what changed elsewhere is the job itself.
 *
 * Server-only: the client's door reads it, and nothing in the bundle needs it.
 */

import type { Directory, FileNode } from '../filesystem/types.js';
import type { UnseenRead } from './clientMail.js';
import { missionKind, missionTopology } from './missionShape.js';
import { missionEssid } from './missionNetwork.js';
import { generateHomeLan } from '../generation/generateHomeLan.js';
import { generatedLanBox, type FindMachinePatches } from '../network/generatedLanBox.js';
import type { FindMissionFiles } from '../network/missionBoxFiles.js';
import { materializeApGatewayFs } from '../network/materializeRouterFs.js';
import { computeApGatewayId } from '../identity/router.js';
import { canBoot } from '../boot/bootFiles.js';
import { staffLogWriterKey } from '../logging/staffLogWriter.js';

const LOG_DIR = ['var', 'log'] as const;

const childAt = (root: Directory, path: readonly string[]): FileNode | undefined =>
  path.reduce<FileNode | undefined>(
    (node, name) => (node?.kind === 'directory' ? node.entries.get(name) : undefined),
    root,
  );

/** A log's lines as an admin reads them: a blank line, or the newline closing the last, is not
 *  something anybody notices, so a careful cut need not reproduce it byte for byte. */
const linesOf = (content: string): string =>
  content
    .split('\n')
    .filter((line) => line !== '')
    .join('\n');

const sameNode = (born: FileNode, now: FileNode): boolean => {
  if (born.kind === 'file') {
    return now.kind === 'file' && linesOf(now.content) === linesOf(born.content);
  }
  if (now.kind !== 'directory' || now.entries.size !== born.entries.size) return false;
  return [...born.entries].every(([name, node]) => {
    const current = now.entries.get(name);
    return current !== undefined && sameNode(node, current);
  });
};

/** Whether `/var/log` on the box as it stands reads exactly as on the box as it was born. */
export const logsAsBorn = (born: Directory, now: Directory): boolean => {
  const bornLogs = childAt(born, LOG_DIR);
  const nowLogs = childAt(now, LOG_DIR);
  if (bornLogs === undefined || nowLogs === undefined) return bornLogs === nowLogs;
  return sameNode(bornLogs, nowLogs);
};

export type UnseenDeps = {
  readonly findPatches: FindMachinePatches;
  readonly findMissionFiles: FindMissionFiles;
};

/** A portforward job's router, as it stands and as it was born: its base, with the lines its
 *  admin had left in it when the job was taken. */
const routerUnseen = async (deps: UnseenDeps, missionNumber: number): Promise<UnseenRead> => {
  const essid = missionEssid(missionNumber);
  const patches = await deps.findPatches({ machine_id: computeApGatewayId(essid) });
  if (patches.error || patches.data === null) return 'error';
  const now = materializeApGatewayFs({ essid }, patches.data);
  if (!canBoot(now).ok) return 'seen';
  const staffKey = staffLogWriterKey(essid);
  const born = materializeApGatewayFs(
    { essid },
    patches.data.filter(({ writer_key }) => writer_key === staffKey),
  );
  return logsAsBorn(born, now) ? 'unseen' : 'seen';
};

/** One box on the contract's LAN, as it stands and as it was born. A box that no longer boots is
 *  noticed, which is as good as being seen. */
const boxUnseen = async (deps: UnseenDeps, essid: string, address: string): Promise<UnseenRead> => {
  const box = await generatedLanBox(deps.findPatches, essid, address, deps.findMissionFiles);
  if (box.kind === 'error') return 'error';
  if (box.kind === 'absent') return 'seen';
  return logsAsBorn(box.born, box.fs) ? 'unseen' : 'seen';
};

/**
 * Whether the machines the job numbered so needed rooted read as though nobody was ever in: a
 * portforward job's router, or else the target and, on two hops, the front box before it. Never
 * the gateway of any other job, nor a decoy: nobody can root those, and every scan of the
 * address lands on the gateway.
 */
export const readUnseen = async (deps: UnseenDeps, missionNumber: number): Promise<UnseenRead> => {
  if (missionKind(missionNumber) === 'portforward') return routerUnseen(deps, missionNumber);
  const essid = missionEssid(missionNumber);
  const { subnet } = generateHomeLan(essid);
  const { keyBoxOctet, frontBoxOctet } = missionTopology(missionNumber);
  const octets = frontBoxOctet === null ? [keyBoxOctet] : [frontBoxOctet, keyBoxOctet];
  const reads = await Promise.all(
    octets.map((octet) => boxUnseen(deps, essid, `${subnet}.${octet}`)),
  );
  if (reads.includes('error')) return 'error';
  return reads.includes('seen') ? 'seen' : 'unseen';
};
