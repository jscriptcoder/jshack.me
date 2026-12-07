import { makeKeyPair, type KeyPair } from '../../core/sessions/sshKey.js';
import type { OwnerPatchRow } from '../../core/network/materializeMachineFs.js';

/** A key pair standing in for what `ssh-keygen` makes; a different seed is a different key. */
export const testKeyPair = (seed = 1, comment = 'mallory@kali'): KeyPair =>
  makeKeyPair({ bytes: Uint8Array.from({ length: 64 }, (_, i) => (seed + i) % 256), comment });

/** Journal rows that leave `home/.ssh/authorized_keys` holding `lines`, as a root planting a
 *  key by hand would: the directory first, then the file. */
export const authorizedKeysRows = (options: {
  readonly home: string;
  readonly lines: readonly string[];
  readonly owner?: string;
}): readonly OwnerPatchRow[] => {
  const owner = options.owner ?? 'root';
  const row = {
    owner,
    permissions: null,
    updated_at: '2026-12-07T00:00:00.000Z',
    writer_key: 'planter',
  };
  return [
    { ...row, path: `${options.home}/.ssh`, content: '', node_type: 'directory' },
    {
      ...row,
      path: `${options.home}/.ssh/authorized_keys`,
      content: `${options.lines.join('\n')}\n`,
      node_type: 'file',
    },
  ];
};
