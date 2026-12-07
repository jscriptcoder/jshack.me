/**
 * patchApi adapter — the real `PatchApi` (write/remove/mkdir) plus the
 * own-workstation read (`fetchOwnPatches`), both speaking the signed
 * `/api/patches` envelope.
 *
 * This is the seam between the framework-agnostic command layer and the
 * server. Commands see only `env.patches` (the `PatchApi`); the UI uses
 * `fetchOwnPatches` to hydrate the patch journal on boot and after each write.
 *
 * Signing (hex private key → bytes → Ed25519) is encapsulated by
 * `signRequest`, so this file only assembles action fields and maps the HTTP
 * result back to the discriminated `PatchResult` the command contract expects.
 *
 * `fetchImpl` is injected so tests can drive the wire shape without a network.
 */

import { signRequest } from '../core/signedRequest/sign.js';
import { MAX_SIGNED_PAYLOAD, type SignedEnvelope } from '../core/signedRequest/types.js';
import { contentHash } from '../core/patches/contentHash.js';
import {
  defaultDirectoryPermissions,
  defaultFilePermissions,
} from '../core/filesystem/defaultPermissions.js';
import type { Patch } from '../core/filesystem/applyPatches.js';
import type { TransferDirection } from '../core/logging/vsftpdLog.js';
import type { FilePermissions } from '../core/filesystem/types.js';
import type {
  AccessLogFetch,
  AuthLogEvent,
  Identity,
  KernLogEvent,
  PatchApi,
  PatchResult,
  ScanRecordParams,
  ZoneTransferRecordParams,
} from '../core/commands/types.js';
import type { AbsPath, MachineId, UserType } from '../core/types.js';

const DEFAULT_ENDPOINT = '/api/patches';

export type PatchClientDeps = {
  readonly identity: Identity;
  /** The machine these patches target — the player's own workstation id. */
  readonly machineId: MachineId;
  /** Owner stamped on new nodes (the session username). */
  readonly owner: string;
  /** Tier used to derive default permissions for new nodes. */
  readonly tier: UserType;
  readonly endpoint?: string;
  readonly fetchImpl?: typeof fetch;
};

type ServerPatchRow = {
  readonly path: string;
  readonly content: string | null;
  readonly owner: string;
  readonly permissions?: FilePermissions | null;
  readonly node_type?: 'file' | 'directory';
};

const send = (deps: PatchClientDeps, envelope: SignedEnvelope): Promise<Response> => {
  const doFetch = deps.fetchImpl ?? fetch;
  return doFetch(deps.endpoint ?? DEFAULT_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(envelope),
  });
};

const post = (
  deps: PatchClientDeps,
  action: string,
  fields: Readonly<Record<string, unknown>>,
): Promise<Response> => send(deps, signRequest(deps.identity, action, fields));

/** Map an upsert response to the command contract's PatchResult. 403 is the
 *  own-workstation/L1 rejection (no_session); 409 is the refusal to overwrite
 *  content the writer was not shown; anything else non-ok is treated as a
 *  transport-level failure. */
const toPatchResult = (response: Response): PatchResult => {
  if (response.ok) return { ok: true };
  if (response.status === 403) return { ok: false, error: 'no_session' };
  if (response.status === 409) return { ok: false, error: 'modified_since_open' };
  return { ok: false, error: 'network_error' };
};

/** The `error` code a failed response's body names, or undefined for a body that is
 *  not the server's JSON. */
const errorCodeOf = async (response: Response): Promise<string | undefined> => {
  const body: unknown = await response.json().catch(() => null);
  return typeof body === 'object' && body !== null && 'error' in body
    ? String(body.error)
    : undefined;
};

const upsert = async (
  deps: PatchClientDeps,
  fields: Readonly<Record<string, unknown>>,
): Promise<PatchResult> => {
  try {
    const envelope = signRequest(deps.identity, 'upsertPatch', fields);
    // Past the cap the server answers with a 400 the player would read as a network
    // fault, when the truth is that this file cannot be kept. Measured on the payload
    // as signed, since JSON escaping makes it longer than the content it carries.
    if (envelope.payload.length > MAX_SIGNED_PAYLOAD) return { ok: false, error: 'too_large' };
    const response = await send(deps, envelope);
    // The one 500 that is not a failed write: the row landed, moved a router's firmware,
    // and the reboot that follows did not end the box's sessions.
    if (response.status === 500 && (await errorCodeOf(response)) === 'reboot_failed') {
      return { ok: false, error: 'reboot_failed' };
    }
    return toPatchResult(response);
  } catch {
    return { ok: false, error: 'network_error' };
  }
};

export const createPatchApi = (deps: PatchClientDeps): PatchApi => ({
  // `is_new` is stamped ONLY for a genuinely-new file; an overwrite omits it so
  // the server's upsert preserves whatever `is_new` the row already carries
  // (a base file stays `false`, a player-created file stays `true`).
  write: (
    path: AbsPath,
    content: string,
    options?: {
      readonly isNew?: boolean;
      readonly permissions?: FilePermissions;
      readonly owner?: string;
      readonly baseContent?: string;
    },
  ) =>
    upsert(deps, {
      machine_id: deps.machineId,
      path,
      content,
      owner: options?.owner ?? deps.owner,
      permissions: options?.permissions ?? defaultFilePermissions(deps.tier),
      node_type: 'file',
      ...(options?.isNew ? { is_new: true } : {}),
      // Only a caller that was shown the file names a base; the fingerprint (not
      // the content) travels, and its ABSENCE is what keeps every other write path
      // unconditional.
      ...(options?.baseContent === undefined
        ? {}
        : { base_hash: contentHash(options.baseContent) }),
    }),

  // Deletion is server-authoritative (delete-row vs tombstone decided from the
  // patches table); the client only names the path to remove.
  remove: async (path: AbsPath): Promise<PatchResult> => {
    try {
      return toPatchResult(
        await post(deps, 'removePatch', {
          machine_id: deps.machineId,
          path,
          owner: deps.owner,
        }),
      );
    } catch {
      return { ok: false, error: 'network_error' };
    }
  },

  mkdir: (path: AbsPath) =>
    upsert(deps, {
      machine_id: deps.machineId,
      path,
      content: null,
      owner: deps.owner,
      permissions: defaultDirectoryPermissions(deps.tier),
      is_new: true,
      node_type: 'directory',
    }),

  // Same row shape as `mkdir`, minus `is_new` and minus the tier defaults: this
  // one never creates, so claiming the directory is new would rewrite whether a
  // later removal deletes the row or leaves a tombstone.
  setDirectoryPermissions: (
    path: AbsPath,
    permissions: FilePermissions,
    options: { readonly owner: string },
  ) =>
    upsert(deps, {
      machine_id: deps.machineId,
      path,
      content: null,
      owner: options.owner,
      permissions,
      node_type: 'directory',
    }),
});

/** The signed fields for one auth event — each `kind` carries only what its shape needs. */
const authLogFields = (event: AuthLogEvent): Record<string, string | number> => {
  if (event.kind === 'ftpTransfer') {
    return {
      kind: 'ftpTransfer',
      machine_id: event.machineId,
      user: event.user,
      from_ip: event.fromIp,
      direction: event.direction,
      path: event.path,
      bytes: event.bytes,
    };
  }
  if (event.kind === 'sessionOpened') {
    return {
      kind: 'sessionOpened',
      machine_id: event.machineId,
      user: event.user,
      hostname: event.hostname,
    };
  }
  if (event.kind === 'passwdChange') {
    return {
      kind: 'passwdChange',
      machine_id: event.machineId,
      target_user: event.targetUser,
      hostname: event.hostname,
    };
  }
  if (event.kind === 'doorLogin') {
    return {
      kind: 'doorLogin',
      door: event.door,
      machine_id: event.machineId,
      user: event.user,
      from_ip: event.fromIp,
      outcome: event.outcome,
      hostname: event.hostname,
      ...(event.keyFingerprint === undefined ? {} : { key_fingerprint: event.keyFingerprint }),
    };
  }
  return {
    kind: 'suSwitch',
    machine_id: event.machineId,
    target_user: event.targetUser,
    from_user: event.fromUser,
    outcome: event.outcome,
    hostname: event.hostname,
  };
};

/** Record an auth event on the caller's own box: a `su` user-switch, a session opened with
 *  no authentication before it (a `--local` shell success), a login through one of its own
 *  doors, or a file moved over its own ftp door. Sends only the EVENT — the server stamps the UTC timestamp and formats the
 *  line, so the client never dictates game time. Returns the same `PatchResult` the UI uses
 *  to decide whether to reconcile the journal. */
export const postAuthLog = async (
  deps: PatchClientDeps,
  event: AuthLogEvent,
): Promise<PatchResult> => {
  const fields = authLogFields(event);
  try {
    return toPatchResult(await post(deps, 'appendAuthLog', fields));
  } catch {
    return { ok: false, error: 'network_error' };
  }
};

/** Record a `--local` MISS crash to the caller's own `/var/log/kern.log`. Sends only the
 *  command and the library it faulted in — the server stamps the time + pid and formats the
 *  segfault line. Same `PatchResult` contract as `postAuthLog`, so the UI reconciles the
 *  journal on success and an immediate `cat /var/log/kern.log` shows the crash. */
export const postKernLog = async (
  deps: PatchClientDeps,
  event: KernLogEvent,
): Promise<PatchResult> => {
  try {
    return toPatchResult(
      await post(deps, 'appendKernLog', {
        machine_id: event.machineId,
        command: event.command,
        library: event.library,
        hostname: event.hostname,
      }),
    );
  } catch {
    return { ok: false, error: 'network_error' };
  }
};

/** Fire the server-internal fetch log: the server places the caller from their live
 *  session on `caller_machine_id`, resolves WHICH box answered — on the LAN the shell
 *  stands on, on a deep layer it reaches, or the shell's own box — reads the page
 *  itself, derives the source address, and writes that box's `/var/log/access.log`. The
 *  client only names what it fetched and the box it ran from. Best-effort +
 *  fire-and-forget, like `recordScan`: a failure resolves silently so logging never
 *  breaks (or delays) the fetch. */
export const recordLanFetch = async (
  deps: PatchClientDeps,
  fetched: AccessLogFetch,
): Promise<void> => {
  try {
    await post(deps, 'recordLanFetch', {
      essid: fetched.essid,
      target: fetched.target,
      port: fetched.port,
      paths: fetched.paths,
      ...(fetched.method === undefined ? {} : { method: fetched.method }),
      ...(fetched.callerMachineId === undefined
        ? {}
        : { caller_machine_id: fetched.callerMachineId }),
    });
  } catch {
    // best-effort: a logging failure must not surface to the fetch.
  }
};

/** What one ftp transfer tells the box it crossed: which machine, which way, which
 *  file, how many bytes, and the address at the other end. The ACCOUNT is deliberately
 *  absent — the server reads that off the session row, so the log names who the player
 *  really logged in as rather than who they say they are. */
export type FtpTransferRecord = {
  readonly machineId: MachineId;
  readonly direction: TransferDirection;
  readonly path: AbsPath;
  readonly bytes: number;
  /** The box the transfer was run FROM. On a generated host it changes nothing — the
   *  reported address is already the only one that box could have seen. On another
   *  player's box it is what lets the server name the network the visitor is standing
   *  on, rather than the one they own. */
  readonly callerMachineId: MachineId;
};

/** Fire the remote box's own transfer log: the server checks the caller holds a
 *  session there, then appends the `OK DOWNLOAD`/`OK UPLOAD` line to its
 *  `/var/log/vsftpd.log`. Best-effort + fire-and-forget like the other traces — the
 *  bytes have already moved, so a logging failure must not surface as a failed
 *  transfer. */
export const recordFtpTransfer = async (
  deps: PatchClientDeps,
  transfer: FtpTransferRecord,
): Promise<void> => {
  try {
    await post(deps, 'recordFtpTransfer', {
      machine_id: transfer.machineId,
      direction: transfer.direction,
      path: transfer.path,
      bytes: transfer.bytes,
      caller_machine_id: transfer.callerMachineId,
    });
  } catch {
    // best-effort: a logging failure must not surface to the transfer.
  }
};

/** What one apt rollback tells the box it happened on: which machine, which package,
 *  the releases either side of the move, and the address at the other end. No ACCOUNT,
 *  unlike the transfer above — a `dpkg.log` line names none, so there is nothing here
 *  for the server to read off the session row. */
export type PackageDowngradeRecord = {
  readonly machineId: MachineId;
  readonly packageName: string;
  /** The release the box was on, then the older one it landed on. Both, because a line
   *  naming only where it ended up cannot tell its owner how far back it was taken. */
  readonly fromVersion: string;
  readonly toVersion: string;
  /** The box the rollback was LAUNCHED from — the hop below the one being rolled back,
   *  because a downgrade happens where you are standing rather than on a separate target.
   *  Absent at the player's own workstation, which the server reads as their own home
   *  network. Naming the rolled-back box itself would tell its owner's log that the visit
   *  came from their own address, which is the one address it cannot have been. */
  readonly callerMachineId?: MachineId;
};

/** Fire the rolled-back box's own package log: the server checks the caller holds a
 *  session there, derives the address on every path that lands in a stranger's log, and
 *  appends the `downgrade` line to its `/var/log/dpkg.log`. Best-effort +
 *  fire-and-forget like the other traces — the manifest has already moved, so a logging
 *  failure must not surface as a failed rollback. */
export const recordPackageDowngrade = async (
  deps: PatchClientDeps,
  downgrade: PackageDowngradeRecord,
): Promise<void> => {
  try {
    await post(deps, 'recordPackageDowngrade', {
      machine_id: downgrade.machineId,
      package_name: downgrade.packageName,
      from_version: downgrade.fromVersion,
      to_version: downgrade.toVersion,
      caller_machine_id: downgrade.callerMachineId,
    });
  } catch {
    // best-effort: a logging failure must not surface to the rollback.
  }
};

/** Fire the server-internal scan log: the server resolves the scanned hosts from
 *  the (verified pubkey, essid, target), places the scanner from the box it names, and
 *  writes each one's `/var/log/kern.log` itself — the client only names what it scanned
 *  and where from. Best-effort + fire-and-forget:
 *  a failure resolves silently so logging never breaks (or delays) the scan. */
export const recordScan = async (
  deps: PatchClientDeps,
  params: ScanRecordParams,
): Promise<void> => {
  try {
    await post(deps, 'nmapScan', {
      essid: params.essid,
      target: params.target,
      caller_machine_id: params.callerMachineId,
    });
  } catch {
    // best-effort: a logging failure must not surface to the scan.
  }
};

/** Fire the server-internal zone-transfer log: the transfer resolves client-side, but
 *  the server recomputes the verdict from the (verified pubkey, essid, server_ip) and
 *  writes the name server's `/var/log/named.log` line itself — the client names only
 *  the network and the server it aimed at. Best-effort + fire-and-forget, like
 *  `recordScan`. */
export const recordZoneTransfer = async (
  deps: PatchClientDeps,
  params: ZoneTransferRecordParams,
): Promise<void> => {
  try {
    await post(deps, 'recordZoneTransfer', {
      essid: params.essid,
      server_ip: params.serverIp,
      caller_machine_id: params.callerMachineId,
    });
  } catch {
    // best-effort: a logging failure must not surface to the transfer.
  }
};

const rowToPatch = (row: ServerPatchRow): Patch => ({
  path: row.path,
  content: row.content,
  owner: row.owner,
  ...(row.permissions ? { permissions: row.permissions } : {}),
  ...(row.node_type ? { nodeType: row.node_type } : {}),
});

/** Read the caller's own-workstation patch journal, saying whether the read
 *  HAPPENED. Callers that only want a tree can take the `[]`; a caller about to
 *  compose a whole-file write over what comes back cannot, because an empty
 *  journal and an unreachable server are the same value and wildly different
 *  facts — one means the box has no edits, the other means we do not know. */
export const readOwnPatches = async (
  deps: PatchClientDeps,
): Promise<{ readonly ok: true; readonly patches: readonly Patch[] } | { readonly ok: false }> => {
  try {
    const response = await post(deps, 'listPatches', { machine_id: deps.machineId });
    if (!response.ok) return { ok: false };
    const body: unknown = await response.json();
    const rows = (body as { patches?: readonly ServerPatchRow[] } | null)?.patches ?? [];
    return { ok: true, patches: rows.map(rowToPatch) };
  } catch {
    return { ok: false };
  }
};

/** Read the caller's own-workstation patch journal. Returns `[]` on any
 *  failure so boot/refetch degrades to the base FS rather than crashing the
 *  terminal. */
export const fetchOwnPatches = async (deps: PatchClientDeps): Promise<readonly Patch[]> => {
  const result = await readOwnPatches(deps);
  return result.ok ? result.patches : [];
};
