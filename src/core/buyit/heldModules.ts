/**
 * Which exploit modules a caller holds: the tokens under `~/.msf4/modules/` in the home
 * of the account they fire as, on the box their shell stands on.
 *
 * Modules exist only as journal rows. No generated box is born with that directory, so
 * the box's rows are replayed over an empty tree rather than over its generated base:
 * deletions, a removed directory and a later overwrite all land as they do in the real
 * tree, without regenerating a box only to look in one home.
 *
 * Whose home is read off the caller's session on the box, never off the request. The one
 * exception is the caller's own workstation, which holds no session row: there the
 * request names the account its shell runs as, and is believed, because every account on
 * that box is the caller's own.
 *
 * SERVER ONLY by discipline: it checks tokens under the deployment secret.
 */

import {
  authorizeMachineAccess,
  type FindActiveSession,
} from '../patches/authorizeMachineAccess.js';
import { materializeMachineFs, type OwnerPatchRow } from '../network/materializeMachineFs.js';
import { homeDirectory } from '../sessions/homeDirectory.js';
import { NO_MODULES, type HeldModule } from '../cve/packageTimeline.js';
import type { Directory } from '../filesystem/types.js';
import type { UserType } from '../types.js';
import { moduleContentsIn, readModuleTokens } from './moduleFile.js';
import { heldModulesFrom } from './moduleToken.js';

export type HeldModulesDeps = {
  readonly findActiveSession: FindActiveSession;
  readonly findPatches: (query: {
    readonly machine_id: string;
  }) => Promise<{ readonly data: readonly OwnerPatchRow[] | null; readonly error: unknown }>;
};

export type HeldModulesQuery = {
  readonly callerKey: string;
  /** The box the caller's shell stands on. */
  readonly callerMachineId: string;
  /** The account the shell runs as, believed only on the caller's own workstation. */
  readonly ownBoxAccount: string | undefined;
  readonly secret: string | undefined;
};

export type HeldModulesAnswer =
  | { readonly ok: true; readonly holds: HeldModule }
  | { readonly ok: false; readonly status: number; readonly error: string };

const EMPTY_ROOT: Directory = {
  kind: 'directory',
  owner: 'root',
  perms: { read: ['root', 'user', 'guest'], write: ['root'], execute: ['root', 'user', 'guest'] },
  entries: new Map(),
};

/** The tokens in `home`'s modules directory on a box whose journal is `rows`. */
const tokensInHome = (rows: readonly OwnerPatchRow[], home: string): ReadonlySet<string> =>
  new Set(
    moduleContentsIn(materializeMachineFs(EMPTY_ROOT, rows), home).flatMap((content) => [
      ...readModuleTokens(content),
    ]),
  );

/** `root` lives in `/root`; every other account in `/home/<name>`. */
const homeOf = (username: string, userType: UserType): string =>
  homeDirectory({ username, userType });

export const readHeldModules = async (
  deps: HeldModulesDeps,
  query: HeldModulesQuery,
): Promise<HeldModulesAnswer> => {
  const access = await authorizeMachineAccess(
    query.callerKey,
    query.callerMachineId,
    deps.findActiveSession,
  );
  if (!access.ok) return access;

  const home =
    access.session !== null
      ? homeOf(access.session.username, access.session.userType)
      : query.ownBoxAccount === undefined
        ? undefined
        : homeOf(query.ownBoxAccount, query.ownBoxAccount === 'root' ? 'root' : 'user');
  if (home === undefined) return { ok: true, holds: NO_MODULES };

  const rows = await deps.findPatches({ machine_id: query.callerMachineId });
  if (rows.error) return { ok: false, status: 500, error: 'modules_lookup_failed' };

  const tokens = tokensInHome(rows.data ?? [], home);
  if (tokens.size === 0) return { ok: true, holds: NO_MODULES };
  if (query.secret === undefined || query.secret === '') {
    return { ok: false, status: 500, error: 'mission_secret_missing' };
  }
  return { ok: true, holds: heldModulesFrom(tokens, query.secret) };
};
