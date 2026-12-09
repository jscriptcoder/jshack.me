/**
 * The machine an ESSID itself generated at a LAN address, as it stands right now.
 *
 * A forward on an access point's gateway can name a box nobody owns — an institution's
 * site server — as well as a player's. Every path that follows a forward from the
 * internet asks this one question the same way: is there such a machine, and is it up?
 * One answer, so a fetch and a scan can never disagree about whether the site is there.
 */

import { generateHomeLan, type LanHost } from '../generation/generateHomeLan.js';
import { resolveLanHostIdentity } from '../generation/lanHostIdentity.js';
import { canBoot } from '../boot/bootFiles.js';
import { materializeMachineFs, type OwnerPatchRow } from './materializeMachineFs.js';
import { withMissionFiles, type FindMissionFiles } from './missionBoxFiles.js';
import type { Directory } from '../filesystem/types.js';
import { staffLogWriterKey } from '../logging/staffLogWriter.js';

export type FindMachinePatches = (query: {
  readonly machine_id: string;
}) => Promise<{ readonly data: readonly OwnerPatchRow[] | null; readonly error: unknown }>;

/** What stands at the address: a running box with its journal replayed, `absent` when no
 *  generated machine is there or the one there cannot boot, or `error` when its journal
 *  could not be read or the server could not make the files it lays on it. */
export type GeneratedLanBox =
  | {
      readonly kind: 'up';
      readonly host: LanHost;
      readonly machineId: string;
      readonly fs: Directory;
      /** The box as it was born: its base with any server-laid files and the lines its own
       *  staff left in its logs before anybody came in, before the rest of the journal. */
      readonly born: Directory;
    }
  | { readonly kind: 'absent' }
  | { readonly kind: 'error'; readonly cause: 'patches' | 'mission_files' };

/** A caller that reads what the box holds passes `findMissionFiles`, and one asking only
 *  whether the box is up leaves it out. */
export const generatedLanBox = async (
  findPatches: FindMachinePatches,
  essid: string,
  ip: string,
  findMissionFiles?: FindMissionFiles,
): Promise<GeneratedLanBox> => {
  const host = generateHomeLan(essid).hosts.find((candidate) => candidate.ip === ip);
  if (host === undefined) return { kind: 'absent' };
  const { machineId, baseFs } = resolveLanHostIdentity(host, essid);
  const laidFs = await withMissionFiles(findMissionFiles, { essid, machineId, baseFs });
  if (laidFs === null) return { kind: 'error', cause: 'mission_files' };
  const patches = await findPatches({ machine_id: machineId });
  if (patches.error) return { kind: 'error', cause: 'patches' };
  const fs = materializeMachineFs(laidFs, patches.data);
  const staffKey = staffLogWriterKey(essid);
  const born = materializeMachineFs(
    laidFs,
    (patches.data ?? []).filter(({ writer_key }) => writer_key === staffKey),
  );
  // A bricked box cannot come up, so the forward reaches a dead host — whatever its
  // document root still holds.
  return canBoot(fs).ok ? { kind: 'up', host, machineId, fs, born } : { kind: 'absent' };
};
