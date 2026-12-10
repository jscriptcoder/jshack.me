/**
 * sessionsApi adapter — the signed client for the server-authoritative
 * `sessions` table over `/api/sessions`.
 *
 * `createServerSession` persists a pushed shell session (today only `su`);
 * `listServerSessions` reads the caller's OWN active sessions to rebuild the
 * hop chain on boot. Both speak the same signed envelope as `patchApi`, with
 * signing encapsulated by `signRequest`.
 *
 * `createServerSession` is own-workstation scoped (su is same-machine) and
 * sends `deps.machineId`; `listServerSessions` sends NO machine filter — the
 * hop chain spans machines (ssh hops carry the remote host's id), and the
 * server scopes the read by the verified player_key alone.
 *
 * `fetchImpl` is injected so tests drive the wire shape without a network.
 */

import { z } from 'zod';
import { signRequest } from '../core/signedRequest/sign.js';
import { MAX_SIGNED_PAYLOAD, type SignedEnvelope } from '../core/signedRequest/types.js';
import { deserializeTree, type SerializedDirectory } from '../core/filesystem/treeCodec.js';
import {
  asEpochMs,
  asMachineId,
  asPlayerKeyHex,
  type MachineId,
  type UserType,
} from '../core/types.js';
import type {
  MysqlConnectParams,
  MysqlConnectResult,
  MysqlStatementParams,
  MysqlStatementResult,
  NcConnectParams,
  NcConnectResult,
  NcInnerGatewayParams,
  NcPublicParams,
  NcPublicResult,
  RedisConnectParams,
  RedisConnectResult,
  SnmpSetParams,
  SnmpSetResult,
  SnmpWalkParams,
  SnmpWalkResult,
  RedisStatementParams,
  RedisStatementResult,
  NcSameLanParams,
  PublicAuthParams,
  Identity,
  InnerGatewayAuthParams,
  PatchResult,
  PublicAuthResult,
  RemoteAuthParams,
  RemoteAuthResult,
  SameLanAuthParams,
  Session,
  SuElevateParams,
  PasswdChangeParams,
  PasswdChangeResult,
  HydraCrackParams,
  HydraCrackResult,
  ExploitRunParams,
  ExploitRunResult,
  ExploitLocalElevateParams,
  RebootEvictResult,
} from '../core/commands/types.js';
import type { SessionSummary } from '../core/sessions/listSessions.js';
import type { EndReason } from '../core/sessions/endSession.js';
import type { DoorKind } from '../core/sessions/authCreateSession.js';
import type { DoorCredential } from '../core/sessions/doorAdmission.js';

const DEFAULT_ENDPOINT = '/api/sessions';

/** The crack response, validated at the trust boundary rather than cast: the
 *  cracked list drives what the player is told they can log in with. */
const crackResponseSchema = z.object({
  port: z.number().int(),
  // `username` optional: the store door authenticates a service rather than a person,
  // so its cracked secret arrives with no name attached.
  cracked: z.array(z.object({ username: z.string().optional(), password: z.string() })),
  wordlistFound: z.boolean(),
});

export type SessionsClientDeps = {
  readonly identity: Identity;
  /** The player's own workstation id — the machine these sessions live on. */
  readonly machineId: MachineId;
  readonly endpoint?: string;
  readonly fetchImpl?: typeof fetch;
};

const send = (deps: SessionsClientDeps, envelope: SignedEnvelope): Promise<Response> => {
  const doFetch = deps.fetchImpl ?? fetch;
  return doFetch(deps.endpoint ?? DEFAULT_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(envelope),
  });
};

const post = (
  deps: SessionsClientDeps,
  action: string,
  fields: Readonly<Record<string, unknown>>,
): Promise<Response> => send(deps, signRequest(deps.identity, action, fields));

/** Map a write response to a PatchResult. 403 is the own-workstation rejection
 *  (no_session); anything else non-ok is a transport-level failure. */
const toResult = (response: Response): PatchResult => {
  if (response.ok) return { ok: true };
  if (response.status === 403) return { ok: false, error: 'no_session' };
  return { ok: false, error: 'network_error' };
};

/** Persist a pushed session. Fire-and-forget at the call site, but returns a
 *  PatchResult so callers can react if they choose. `parentSessionId` is the id
 *  of the session beneath it on the stack (null at the base login). */
export const createServerSession = async (
  deps: SessionsClientDeps,
  session: Session,
  parentSessionId: string | null,
): Promise<PatchResult> => {
  try {
    return toResult(
      await post(deps, 'createSession', {
        machine_id: deps.machineId,
        session_id: session.id,
        credentials: { username: session.username, userType: session.userType },
        kind: session.kind,
        parent_session_id: parentSessionId,
      }),
    );
  } catch {
    return { ok: false, error: 'network_error' };
  }
};

const isUserType = (value: unknown): value is UserType =>
  value === 'root' || value === 'user' || value === 'guest';

/** A login's credential as the request carries it: a private key in place of a password. */
const credentialFields = (credential: DoorCredential) =>
  'privateKey' in credential
    ? { private_key: credential.privateKey }
    : { password: credential.password };

/** Authenticate an ssh login server-side: the server regenerates the remote host's
 *  filesystem, validates the password against its `/etc/passwd`, and on success
 *  persists the `kind:'ssh'` session row and returns the server-derived userType.
 *  401 → bad password OR unknown user (indistinguishable); 404 → the IP is not a
 *  reachable host. A 200 whose body lacks a valid userType is treated as a
 *  malformed response, never a successful login. */
export const authCreateServerSession = async (
  deps: SessionsClientDeps,
  params: RemoteAuthParams,
  kind: DoorKind = 'ssh',
): Promise<RemoteAuthResult> => {
  try {
    const response = await post(deps, 'authCreateSession', {
      session_id: params.sessionId,
      essid: params.essid,
      target_ip: params.targetIp,
      username: params.username,
      ...credentialFields(params.credential),
      parent_session_id: params.parentSessionId,
      // No address goes out: the server derives where the login came from, off the box
      // the shell is standing on when one is named and the caller's own lease otherwise.
      ...(params.callerMachineId === undefined ? {} : { caller_machine_id: params.callerMachineId }),
      ...(params.port === undefined ? {} : { port: params.port }),
      kind,
    });
    if (response.ok) {
      const body: unknown = await response.json();
      const userType = (body as { userType?: unknown } | null)?.userType;
      return isUserType(userType) ? { ok: true, userType } : { ok: false, error: 'network_error' };
    }
    if (response.status === 401) return { ok: false, error: 'invalid_credentials' };
    if (response.status === 404) return { ok: false, error: 'host_unreachable' };
    return { ok: false, error: 'network_error' };
  } catch {
    return { ok: false, error: 'network_error' };
  }
};

/** Authenticate a CROSS-PLAYER login server-side, at whichever door `kind` names: the
 *  server resolves the target PUBLIC IP to its AP, rebuilds the owner's workstation,
 *  validates the password against its `/etc/passwd`, and on success persists the session
 *  on the owner's REAL machine id (returned as `machineId` for the prompt + the hop
 *  chain). 401 → bad password/unknown user; 404 → the IP isn't registered, or nothing
 *  answers that door on the port reached. A 200 missing a valid userType OR machine_id
 *  is treated as malformed, never a login (we must never land a session with no target
 *  id). */
export const authCreateServerSessionPublic = async (
  deps: SessionsClientDeps,
  params: PublicAuthParams,
  kind: DoorKind = 'ssh',
): Promise<PublicAuthResult> => {
  try {
    const response = await post(deps, 'authCreateSessionPublic', {
      session_id: params.sessionId,
      target: params.target,
      username: params.username,
      ...credentialFields(params.credential),
      port: params.port,
      parent_session_id: params.parentSessionId,
      source_ip: params.sourceIp,
      kind,
      // The box the login is run from: the target logs it as coming from that box's
      // network.
      caller_machine_id: params.callerMachineId,
    });
    if (response.ok) {
      const body: unknown = await response.json();
      const userType = (body as { userType?: unknown } | null)?.userType;
      const machineId = (body as { machine_id?: unknown } | null)?.machine_id;
      // Required too: a public address says nothing here about which network its box is
      // on, and a shell that does not know where it stands would route from home.
      const essid = (body as { essid?: unknown } | null)?.essid;
      return isUserType(userType) && typeof machineId === 'string' && typeof essid === 'string'
        ? { ok: true, userType, machineId, essid }
        : { ok: false, error: 'network_error' };
    }
    if (response.status === 401) return { ok: false, error: 'invalid_credentials' };
    if (response.status === 404) return { ok: false, error: 'host_unreachable' };
    return { ok: false, error: 'network_error' };
  } catch {
    return { ok: false, error: 'network_error' };
  }
};

/** Authenticate a SAME-WiFi LAN ssh login server-side (Story 7): the server resolves
 *  the target LAN IP through the ESSID occupancy, rebuilds the fellow occupant's
 *  workstation, validates the password against its `/etc/passwd`, and on success
 *  persists the `kind:'ssh'` session on the owner's REAL machine id (returned as
 *  `machineId` for the prompt + hop chain). 401 → bad password/unknown user; 404 → the
 *  LAN IP is no occupant's box (or the box is dark / not serving sshd); 403 (caller not
 *  standing on that LAN) collapses to network_error like any other non-ok. A 200 missing a valid
 *  userType OR machine_id is malformed, never a login. */
export const authCreateServerSessionSameLan = async (
  deps: SessionsClientDeps,
  params: SameLanAuthParams,
  kind: DoorKind = 'ssh',
): Promise<PublicAuthResult> => {
  try {
    const response = await post(deps, 'authCreateSessionSameLan', {
      session_id: params.sessionId,
      essid: params.essid,
      target_ip: params.targetIp,
      username: params.username,
      ...credentialFields(params.credential),
      port: params.port,
      parent_session_id: params.parentSessionId,
      source_ip: params.sourceIp,
      ...(params.callerMachineId === undefined ? {} : { caller_machine_id: params.callerMachineId }),
      kind,
    });
    if (response.ok) {
      const body: unknown = await response.json();
      const userType = (body as { userType?: unknown } | null)?.userType;
      const machineId = (body as { machine_id?: unknown } | null)?.machine_id;
      // The box is on the very network the login was made across.
      return isUserType(userType) && typeof machineId === 'string'
        ? { ok: true, userType, machineId, essid: params.essid }
        : { ok: false, error: 'network_error' };
    }
    if (response.status === 401) return { ok: false, error: 'invalid_credentials' };
    if (response.status === 404) return { ok: false, error: 'host_unreachable' };
    return { ok: false, error: 'network_error' };
  } catch {
    return { ok: false, error: 'network_error' };
  }
};

/** The grant, validated at the trust boundary rather than cast: its `kind` decides
 *  whether the player gets a terminal and its `userType` decides what the box will
 *  let them do, so a malformed body must never become a session. */
const exploitGrantSchema = z
  .object({
    ok: z.literal(true),
    cve: z.string().min(1),
    severity: z.enum(['critical', 'high', 'medium', 'low']),
    username: z.string().min(1),
    userType: z.enum(['guest', 'user', 'root']),
    kind: z.enum(['exploit', 'exploit_limited']),
    // Required, not optional: a shell whose box this side cannot name is one the player
    // would be stood on blind. Off the generated LAN there is nothing to fall back to, so
    // a body without it is malformed rather than merely thin.
    machine_id: z.string().min(1),
    // Required for the same reason: a shell is a place to stand, and a public gateway's
    // network is not the caller's own.
    essid: z.string().min(1),
  })
  .transform((body) => ({
    ok: body.ok,
    cve: body.cve,
    severity: body.severity,
    username: body.username,
    userType: body.userType,
    kind: body.kind,
    machineId: body.machine_id,
    essid: body.essid,
  }));

/** What an effect that opens no shell answers with: the file it read or the directory it
 *  listed at the granted tier, the credential a reset left behind, or — for a read hole
 *  fired with no path — the CVE it found and a request for a target. A malformed body is
 *  none of those, so it falls through to a network fault rather than becoming a silent
 *  empty read or a lock announced with no key to it. The list side names a different
 *  failure than the read side (a directory has no `is_directory` miss), so the two carry
 *  their own error enums. */
const exploitEffectSchema = z.union([
  z.object({
    ok: z.literal(true),
    effect: z.literal('file_read'),
    cve: z.string().min(1),
    severity: z.enum(['critical', 'high', 'medium', 'low']),
    tier: z.enum(['guest', 'user', 'root']),
    read: z.union([
      z.object({ ok: z.literal(true), content: z.string() }),
      z.object({ ok: z.literal(false), error: z.enum(['not_found', 'permission_denied', 'is_directory']) }),
    ]),
  }),
  z.object({
    ok: z.literal(true),
    effect: z.literal('file_read'),
    cve: z.string().min(1),
    severity: z.enum(['critical', 'high', 'medium', 'low']),
    tier: z.enum(['guest', 'user', 'root']),
    needsArg: z.literal(true),
  }),
  z.object({
    ok: z.literal(true),
    effect: z.literal('dir_list'),
    cve: z.string().min(1),
    severity: z.enum(['critical', 'high', 'medium', 'low']),
    tier: z.enum(['guest', 'user', 'root']),
    list: z.union([
      z.object({ ok: z.literal(true), entries: z.array(z.string()) }),
      z.object({ ok: z.literal(false), error: z.enum(['not_found', 'permission_denied', 'not_a_directory']) }),
    ]),
  }),
  z.object({
    ok: z.literal(true),
    effect: z.literal('dir_list'),
    cve: z.string().min(1),
    severity: z.enum(['critical', 'high', 'medium', 'low']),
    tier: z.enum(['guest', 'user', 'root']),
    needsArg: z.literal(true),
  }),
  z.object({
    ok: z.literal(true),
    effect: z.literal('password_reset'),
    cve: z.string().min(1),
    severity: z.enum(['critical', 'high', 'medium', 'low']),
    tier: z.enum(['guest', 'user', 'root']),
    /** Both required: the account that moved and the key to it. A reset missing either
     *  is a changed lock the player cannot open, which is worse than no reset at all. */
    username: z.string().min(1),
    password: z.string().min(1),
  }),
  z.object({
    ok: z.literal(true),
    effect: z.literal('backdoor_port_open'),
    cve: z.string().min(1),
    severity: z.enum(['critical', 'high', 'medium', 'low']),
    tier: z.enum(['guest', 'user', 'root']),
    /** Required, and range-checked as a port rather than taken as any number: a backdoor
     *  whose port did not survive the wire is a door the player can never come back
     *  through, which is worse than no backdoor at all. */
    port: z.number().int().min(1).max(65535),
  }),
  z.object({
    ok: z.literal(true),
    effect: z.literal('file_write'),
    cve: z.string().min(1),
    severity: z.enum(['critical', 'high', 'medium', 'low']),
    tier: z.enum(['guest', 'user', 'root']),
    write: z.union([
      z.object({
        ok: z.literal(true),
        /** Zero is a real count: planting an EMPTY file is something a player can do, so
         *  the floor is 0 and a `min(1)` here would refuse a write that really happened. */
        bytes: z.number().int().min(0),
        /** Required, and required on the refusal arm too. Where the bytes landed is the
         *  whole of what comes back — it is how the player finds the file again — and the
         *  token they typed carries a local half that names nothing on the target. A body
         *  without it would have the tool print a destination of `undefined`. */
        path: z.string().min(1),
      }),
      z.object({
        ok: z.literal(false),
        error: z.enum(['not_found', 'permission_denied', 'is_directory']),
        path: z.string().min(1),
      }),
    ]),
  }),
  z.object({
    ok: z.literal(true),
    effect: z.literal('file_write'),
    cve: z.string().min(1),
    severity: z.enum(['critical', 'high', 'medium', 'low']),
    tier: z.enum(['guest', 'user', 'root']),
    needsArg: z.literal(true),
  }),
  /** ORDER IS LOAD-BEARING for this effect alone, and it is the blindness that makes it
   *  so. Every other pair is told apart by a field the payload arm REQUIRES — `read`,
   *  `list`, `write` — so a `needsArg` body fails that arm and falls through to its own.
   *  This effect hands back no payload at all, so its success arm demands nothing beyond
   *  the hole's identity and would match a `needsArg` body too, stripping the flag on the
   *  way past (`z.object` drops what it does not declare). The ask therefore goes FIRST:
   *  a body carrying the flag matches here, and one without it falls to the arm below. */
  z.object({
    ok: z.literal(true),
    effect: z.literal('script_exec'),
    cve: z.string().min(1),
    severity: z.enum(['critical', 'high', 'medium', 'low']),
    tier: z.enum(['guest', 'user', 'root']),
    needsArg: z.literal(true),
  }),
  /** The effect having actually run — and the arm this validation matters most for: were
   *  it missing, a fired script would take the `network_error` path and tell the player a
   *  patch had beaten an exploit that in fact ran. There is nothing to validate past the
   *  hole's own identity, which is the whole character of the effect. */
  z.object({
    ok: z.literal(true),
    effect: z.literal('script_exec'),
    cve: z.string().min(1),
    severity: z.enum(['critical', 'high', 'medium', 'low']),
    tier: z.enum(['guest', 'user', 'root']),
  }),
]);

/** Step 1 of a script run: the hole's identity and the box as it stands, filtered to the
 *  granted tier. The `tree` is left `unknown` here and decoded by `deserializeTree` — a
 *  recursive zod schema would duplicate the codec's own shape and could drift from it — but
 *  it must be PRESENT (not merely a bare success body), which is what keeps this arm from
 *  claiming every blind `script_exec` success and demanding a tree that was never sent. */
const scriptTreeSchema = z
  .object({
    ok: z.literal(true),
    effect: z.literal('script_exec'),
    cve: z.string().min(1),
    severity: z.enum(['critical', 'high', 'medium', 'low']),
    tier: z.enum(['guest', 'user', 'root']),
    tree: z.unknown(),
  })
  .refine((parsed) => parsed.tree !== undefined);

/** The server's answer to a fired CVE, read the same way whichever door reached it: a
 *  shell grant, a non-shell effect, or one of the two 404 refusals kept apart. Shared by
 *  the network fire and the cross-player local fire — the effect union is the server's, so
 *  the client parses one shape either way.
 *
 *  The two 404s stay apart because they are two different facts: `host_unreachable` is a
 *  box that was not there, `not_vulnerable` is the ONE answer for everything that was there
 *  and did not open. A 200 that is neither a grant nor a known effect, and every non-404
 *  status, is a fault rather than an answer about the box — collapsing one into
 *  `not_vulnerable` would tell a player their exploit was beaten by a patch it never
 *  reached. */
const interpretExploitResponse = (response: Response, body: unknown): ExploitRunResult => {
  if (response.ok) {
    const grant = exploitGrantSchema.safeParse(body);
    if (grant.success) return grant.data;
    // Step 1 of a script run carries a tree the other script arms never do, so it is tried
    // FIRST: the bare `script_exec` success arm below would otherwise match and strip the
    // tree on the way past (`z.object` drops what it does not declare), turning the box the
    // client needs into a "ran, nothing to show". A body carrying `tree` commits to this
    // path — decoded into a live tree, or a fault if it did not survive the wire, never
    // quietly dropped.
    const scripted = scriptTreeSchema.safeParse(body);
    if (scripted.success) {
      try {
        return {
          ok: true,
          effect: 'script_exec',
          cve: scripted.data.cve,
          severity: scripted.data.severity,
          tier: scripted.data.tier,
          tree: deserializeTree(scripted.data.tree as SerializedDirectory),
        };
      } catch {
        return { ok: false, error: 'network_error' };
      }
    }
    const effect = exploitEffectSchema.safeParse(body);
    if (effect.success) return effect.data;
    return { ok: false, error: 'network_error' };
  }
  if (response.status === 404) {
    const refusal = (body as { error?: unknown } | null)?.error;
    return {
      ok: false,
      error: refusal === 'host_unreachable' ? 'host_unreachable' : 'not_vulnerable',
    };
  }
  return { ok: false, error: 'network_error' };
};

/** The optional payload fields both exploit doors forward the same way: a third token, a
 *  write effect's bytes, and a script's writes — each keyed on UNDEFINED, not emptiness.
 *  An empty string is a real payload (planting an empty file), and an empty writes list is
 *  a real outcome (a script that ran and left the box alone), so dropping either for being
 *  falsy would change what the fire means. A signed `undefined` would be a field to verify. */
const exploitPayloadFields = (params: {
  readonly arg?: string | undefined;
  readonly content?: string | undefined;
  readonly writes?: readonly { readonly path: string; readonly content: string }[] | undefined;
  readonly scripted?: boolean | undefined;
  readonly scriptReady?: boolean | undefined;
}): Readonly<Record<string, unknown>> => ({
  ...(params.arg === undefined ? {} : { arg: params.arg }),
  ...(params.content === undefined ? {} : { content: params.content }),
  ...(params.writes === undefined ? {} : { writes: params.writes }),
  ...(params.scripted === true ? { scripted: true } : {}),
  ...(params.scriptReady === true ? { script_ready: true } : {}),
});

/** Send one exploit fire through either door and read its answer. A script's writes all
 *  travel in this one fire, and past the cap the server answers with a 400 the player would
 *  read as a fault rather than as a run too big to land — so the fire is measured as signed
 *  and refused here, before it leaves. */
const fireExploit = async (
  deps: SessionsClientDeps,
  action: string,
  fields: Readonly<Record<string, unknown>>,
): Promise<ExploitRunResult> => {
  try {
    const envelope = signRequest(deps.identity, action, fields);
    if (envelope.payload.length > MAX_SIGNED_PAYLOAD) return { ok: false, error: 'too_large' };
    const response = await send(deps, envelope);
    return interpretExploitResponse(response, await response.json());
  } catch {
    return { ok: false, error: 'network_error' };
  }
};

/** Fire a CVE at a port on a host on the caller's own LAN. No credential goes out —
 *  the server recomputes the game day from its own clock, regenerates the target, and
 *  answers from that box's own manifest what is published there and what it grants. */
export const runExploit = (
  deps: SessionsClientDeps,
  params: ExploitRunParams,
): Promise<ExploitRunResult> =>
  fireExploit(deps, 'exploitCreateSession', {
    session_id: params.sessionId,
    essid: params.essid,
    target_ip: params.targetIp,
    port: params.port,
    caller_machine_id: params.callerMachineId,
    ...(params.callerAccount === undefined ? {} : { caller_account: params.callerAccount }),
    parent_session_id: params.parentSessionId,
    ...exploitPayloadFields(params),
  });

/** Fire a library CVE on a box the player holds a session on and does not own — the
 *  passwordless `--local` the server answers. Sends the box, the command and the PATH the
 *  tool was run from (never a version, CVE, effect or tier); the server resolves the open
 *  session as the authorization from the verified key, re-checks the tool is really there,
 *  and answers with the same shape the network fire returns, so the two share one
 *  interpreter. */
export const postExploitLocalElevate = (
  deps: SessionsClientDeps,
  params: ExploitLocalElevateParams,
): Promise<ExploitRunResult> =>
  fireExploit(deps, 'exploitLocalElevate', {
    session_id: params.sessionId,
    machine_id: params.machineId,
    command: params.command,
    command_path: params.commandPath,
    parent_session_id: params.parentSessionId,
    ...exploitPayloadFields(params),
  });

/** Authenticate an ssh login THROUGH a NAT forward on the player's OWN inner gateway
 *  onto a deep Layer-2 host: the server regenerates the gateway from the verified key +
 *  essid, routes the forwarded port via `machineServing`, validates the password against
 *  the deep host's `/etc/passwd`, and on success persists the `kind:'ssh'` session on the
 *  DEEP HOST's machine id (returned as `machineId` for the prompt + hop chain). 401 → bad
 *  password/unknown user; 404 → no forward / a dark target / a bricked gateway. A 200
 *  missing a valid userType OR machine_id is malformed, never a login. */
export const authCreateServerSessionInnerGateway = async (
  deps: SessionsClientDeps,
  params: InnerGatewayAuthParams,
): Promise<PublicAuthResult> => {
  try {
    const response = await post(deps, 'authCreateSessionInnerGateway', {
      session_id: params.sessionId,
      essid: params.essid,
      target: params.target,
      username: params.username,
      ...credentialFields(params.credential),
      port: params.port,
      parent_session_id: params.parentSessionId,
      source_ip: params.sourceIp,
      ...(params.callerMachineId === undefined ? {} : { caller_machine_id: params.callerMachineId }),
    });
    if (response.ok) {
      const body: unknown = await response.json();
      const userType = (body as { userType?: unknown } | null)?.userType;
      const machineId = (body as { machine_id?: unknown } | null)?.machine_id;
      // The box is on the very network the login was made across.
      return isUserType(userType) && typeof machineId === 'string'
        ? { ok: true, userType, machineId, essid: params.essid }
        : { ok: false, error: 'network_error' };
    }
    if (response.status === 401) return { ok: false, error: 'invalid_credentials' };
    if (response.status === 404) return { ok: false, error: 'host_unreachable' };
    return { ok: false, error: 'network_error' };
  } catch {
    return { ok: false, error: 'network_error' };
  }
};

/** Switch user in a shell the player ALREADY holds on a box that is not their own:
 *  the server finds the box from that shell's session row, validates the password
 *  against its `/etc/passwd`, and on success persists a `kind:'su'` row and returns
 *  the server-derived userType. 401 → bad password/unknown user; 404 → the box is on
 *  no network. Every other refusal, a caller with no shell there included, reads as a
 *  network error. A 200 missing a valid userType is treated as malformed, never a
 *  successful elevation. */
export const authElevateServerSession = async (
  deps: SessionsClientDeps,
  params: SuElevateParams,
): Promise<RemoteAuthResult> => {
  try {
    const response = await post(deps, 'suElevate', {
      session_id: params.sessionId,
      machine_id: params.machineId,
      username: params.username,
      password: params.password,
      parent_session_id: params.parentSessionId,
      source_ip: params.sourceIp,
    });
    if (response.ok) {
      const body: unknown = await response.json();
      const userType = (body as { userType?: unknown } | null)?.userType;
      return isUserType(userType) ? { ok: true, userType } : { ok: false, error: 'network_error' };
    }
    if (response.status === 401) return { ok: false, error: 'invalid_credentials' };
    if (response.status === 404) return { ok: false, error: 'host_unreachable' };
    return { ok: false, error: 'network_error' };
  } catch {
    return { ok: false, error: 'network_error' };
  }
};

/** Change an account's password on a box that is NOT the player's own, in a root shell
 *  they already hold there: the server finds the box from that shell's session row,
 *  confirms it is root (L2), composes the row rewrite against the box's live `/etc/passwd`,
 *  writes it, and stamps the trace — one authorized act. Only the new md5 hash crosses the
 *  wire. 403 → the session is not root (or lapsed); a 404 naming `user_not_found` is the box
 *  having no such account; every other refusal, an unreachable box included, reads as a
 *  network error. */
export const changeServerPasswd = async (
  deps: SessionsClientDeps,
  params: PasswdChangeParams,
): Promise<PasswdChangeResult> => {
  try {
    const response = await post(deps, 'passwdChange', {
      machine_id: params.machineId,
      username: params.username,
      new_hash: params.newHash,
    });
    if (response.ok) return { ok: true };
    if (response.status === 403) return { ok: false, error: 'not_authorized' };
    if (response.status === 404) {
      const body: unknown = await response.json().catch(() => null);
      const error = (body as { error?: unknown } | null)?.error;
      return { ok: false, error: error === 'user_not_found' ? 'user_not_found' : 'network_error' };
    }
    return { ok: false, error: 'network_error' };
  } catch {
    return { ok: false, error: 'network_error' };
  }
};

/** Mark a session ended so it no longer rehydrates. Fire-and-forget at the call
 *  site; the server scopes the update to the verified player_key, so naming a
 *  session_id you don't own is a no-op. `reason` separates the player closing a
 *  session themselves from boot closing one on a lost terminal's behalf — the two
 *  are indistinguishable in the row otherwise, and only one of them is a bug when
 *  it starts happening often. */
export const endServerSession = async (
  deps: SessionsClientDeps,
  sessionId: string,
  reason: EndReason = 'user_exit',
): Promise<PatchResult> => {
  try {
    return toResult(await post(deps, 'endSession', { session_id: sessionId, reason }));
  } catch {
    return { ok: false, error: 'network_error' };
  }
};

/** End every session the caller holds on a machine, because the machine went
 *  down under them. Named by the MACHINE, which is what reaches a session no hop
 *  chain on this screen is standing on.
 *
 *  Unlike every other session write here, the answer is NOT fire-and-forget: a
 *  reboot that quietly failed to evict hands the player a convincing animation and
 *  leaves whoever was on the box still on it, so `reboot` reports it. Every
 *  non-ok answer collapses to one error because there is nothing useful for the
 *  player to do differently — the eviction did not take, and that is the fact. */
export const rebootServerMachine = async (
  deps: SessionsClientDeps,
  machineId: MachineId,
): Promise<RebootEvictResult> => {
  try {
    const response = await post(deps, 'rebootMachine', { machine_id: machineId });
    return response.ok ? { ok: true } : { ok: false, error: 'network_error' };
  } catch {
    return { ok: false, error: 'network_error' };
  }
};

const summaryToSession = (deps: SessionsClientDeps, row: SessionSummary): Session => ({
  id: row.session_id,
  playerKey: asPlayerKeyHex(deps.identity.publicKeyHex),
  machineId: asMachineId(row.machine_id),
  username: row.credentials.username,
  userType: row.credentials.userType,
  kind: row.kind,
  createdAt: asEpochMs(Date.parse(row.created_at)),
  essid: row.essid,
});

/** Read the caller's own active sessions. Returns `[]` on any failure so boot
 *  degrades to the base login rather than crashing the terminal. */
export const listServerSessions = async (deps: SessionsClientDeps): Promise<readonly Session[]> => {
  try {
    const response = await post(deps, 'listSessions', {});
    if (!response.ok) return [];
    const body: unknown = await response.json();
    const rows = (body as { sessions?: readonly SessionSummary[] } | null)?.sessions ?? [];
    return rows.map((row) => summaryToSession(deps, row));
  } catch {
    return [];
  }
};

/** Which of the caller's sessions the server still holds open. Unlike the reload's
 *  read above, a failure answers `null`, never an empty set: an empty answer drops
 *  every leg of the chain, and a read that did not happen must drop none. */
export const openServerSessionIds = async (
  deps: SessionsClientDeps,
): Promise<ReadonlySet<string> | null> => {
  try {
    const response = await post(deps, 'listSessions', {});
    if (!response.ok) return null;
    const body: unknown = await response.json();
    const rows = (body as { sessions?: readonly SessionSummary[] } | null)?.sessions;
    return rows === undefined ? null : new Set(rows.map((row) => row.session_id));
  } catch {
    return null;
  }
};

/**
 * Open a database on a LAN host — the signed `mysqlConnect` round-trip behind
 * `env.mysql.connect`.
 *
 * A wrong password and an account the database has never held collapse into ONE
 * refusal, because an answer that separated them would enumerate its accounts for
 * anyone willing to type names at it. What does NOT collapse into it is a box that was
 * not there or a daemon that was not listening: a scan already tells anyone who asks,
 * and on the caller's own LAN this client refuses those before it even prompts.
 *
 * The refusal carries the address the daemon SAW, and the success carries the box's
 * NAME, for the same reason: through a forward neither is knowable here. A deep box's
 * address is absent from the generated LAN, and the only address it was ever shown is
 * the fronting gateway's `.1`.
 *
 * No session comes back because none is created: the credential is re-validated on
 * every statement, so there is no row to hold and nothing here to keep.
 */
const openedDatabase = z.object({ hostname: z.string().min(1) });
const refusedDatabase = z.object({ from: z.string().min(1) });

export const connectDatabase = async (
  deps: SessionsClientDeps,
  params: MysqlConnectParams,
): Promise<MysqlConnectResult> => {
  try {
    const response = await post(deps, 'mysqlConnect', {
      essid: params.essid,
      target_ip: params.targetIp,
      port: params.port,
      username: params.username,
      password: params.password,
      caller_machine_id: params.callerMachineId,
    });
    const body: unknown = await response.json().catch(() => null);
    if (response.ok) {
      const opened = openedDatabase.safeParse(body);
      // A 200 the client cannot read is not an open door: it has no box to name.
      return opened.success
        ? { ok: true, hostname: opened.data.hostname }
        : { ok: false, reason: 'unreachable' };
    }
    if (response.status === 401) {
      const refused = refusedDatabase.safeParse(body);
      return {
        ok: false,
        reason: 'denied',
        fromIp: refused.success ? refused.data.from : 'unknown',
      };
    }
    // A daemon that is not listening is the one non-credential refusal worth telling
    // apart; everything else — no route, a dead hop, a server error — is "not there".
    const stopped = z.object({ error: z.literal('service_not_running') }).safeParse(body);
    return { ok: false, reason: stopped.success ? 'refused' : 'unreachable' };
  } catch {
    return { ok: false, reason: 'unreachable' };
  }
};

/** What a statement's answer is allowed to be. Parsed rather than trusted: the body
 *  is rendered text, and a response that carried anything else -- rows, a parsed
 *  database -- would be a leak this client should refuse to read rather than pass on. */
const statementAnswerSchema = z.object({
  output: z.array(z.string()),
  failed: z.boolean(),
});

/**
 * Run one statement — the signed `mysqlStatement` round-trip behind `env.mysql.run`.
 *
 * The whole credential goes with it because no session row exists to name instead,
 * and everything that is not a well-formed 200 collapses to `lost`. The box gone,
 * the daemon stopped, the credential no longer in the datadir, the request never
 * arriving: from the prompt's side those are one condition, and separating them
 * would tell a player which of their own tampering took effect.
 */
export const runDatabaseStatement = async (
  deps: SessionsClientDeps,
  params: MysqlStatementParams,
): Promise<MysqlStatementResult> => {
  try {
    const response = await post(deps, 'mysqlStatement', {
      essid: params.essid,
      target_ip: params.targetIp,
      port: params.port,
      username: params.username,
      password: params.password,
      statement: params.statement,
      caller_machine_id: params.callerMachineId,
    });
    if (!response.ok) return { kind: 'lost' };
    const answer = statementAnswerSchema.safeParse(await response.json());
    if (!answer.success) return { kind: 'lost' };
    return { kind: 'answered', output: answer.data.output, failed: answer.data.failed };
  } catch {
    return { kind: 'lost' };
  }
};

/**
 * Open a key-value store on a LAN host — the signed `redisConnect` round-trip behind
 * `env.redis.connect`.
 *
 * Nothing was sent that could be refused, so there is no `denied` to come back. The
 * only two answers are the box's: it is there and serving, or it is not — and a daemon
 * that is not listening is the one worth telling apart, because a scan already tells
 * anyone who asks.
 *
 * The success carries the box's NAME, for the reason the database door's does: through
 * a forward it is unknowable here, since a deep box's address is absent from the
 * generated LAN.
 *
 * No session comes back because none is created. A connection that proved nothing must
 * not buy a row that would authorize everything.
 */
const openedStore = z.object({ hostname: z.string().min(1) });

export const connectStore = async (
  deps: SessionsClientDeps,
  params: RedisConnectParams,
): Promise<RedisConnectResult> => {
  try {
    const response = await post(deps, 'redisConnect', {
      essid: params.essid,
      target_ip: params.targetIp,
      port: params.port,
      caller_machine_id: params.callerMachineId,
    });
    const body: unknown = await response.json().catch(() => null);
    if (response.ok) {
      const opened = openedStore.safeParse(body);
      // A 200 the client cannot read is not an open door: it has no box to name.
      return opened.success
        ? { ok: true, hostname: opened.data.hostname }
        : { ok: false, reason: 'unreachable' };
    }
    const stopped = z.object({ error: z.literal('service_not_running') }).safeParse(body);
    return { ok: false, reason: stopped.success ? 'refused' : 'unreachable' };
  } catch {
    return { ok: false, reason: 'unreachable' };
  }
};

/** What a device hands back when it accepted the community. Parsed rather than
 *  trusted: a 200 this client cannot read is not an answer, and there is exactly one
 *  other thing it could be. */
const walkedIdentity = z.object({
  hostname: z.string(),
  kind: z.union([z.literal('router'), z.literal('switch')]),
  platform: z.string(),
  sysContact: z.string(),
  addresses: z.array(z.string()),
});

/** A UNION on the tier the server named, so a read-write answer whose port table did
 *  not survive the wire fails to parse instead of arriving as a read-only one. Inferred
 *  from the table's presence, a dropped field would silently downgrade the tier and
 *  tell a player their cracked community bought nothing. */
const walkedDevice = z.union([
  z.object({ tier: z.literal('read-only'), identity: walkedIdentity }),
  z.object({
    tier: z.literal('read-write'),
    identity: walkedIdentity,
    portTables: z.array(
      z.union([
        z.object({
          kind: z.literal('nat'),
          forwards: z.array(
            z.object({
              publicPort: z.number(),
              internalIp: z.string(),
              internalPort: z.number(),
            }),
          ),
        }),
        z.object({ kind: z.literal('acl'), denies: z.array(z.number()) }),
        z.object({ kind: z.literal('filter'), denies: z.array(z.number()) }),
      ]),
    ),
  }),
]);

/**
 * Walk a device over SNMP — the signed `snmpWalk` round-trip behind `env.snmp.walk`.
 *
 * EVERY failure collapses to the same answer, and that is the door's design rather
 * than this adapter being lazy: a refused community, a stopped agent, a box that is not
 * there and a request that never arrived are one silence to the caller. There is no
 * error branch here to get wrong, and nothing a sweep could read to sort devices into
 * worth-cracking and not.
 */
export const walkDevice = async (
  deps: SessionsClientDeps,
  params: SnmpWalkParams,
): Promise<SnmpWalkResult> => {
  try {
    const response = await post(deps, 'snmpWalk', {
      essid: params.essid,
      target_ip: params.targetIp,
      port: params.port,
      community: params.community,
      caller_machine_id: params.callerMachineId,
    });
    if (!response.ok) return { ok: false };
    const body: unknown = await response.json().catch(() => null);
    const walked = walkedDevice.safeParse(body);
    return walked.success ? { ok: true, ...walked.data } : { ok: false };
  } catch {
    return { ok: false };
  }
};

/** What a device answers a SET with, once it answered at all. A UNION on `ok`, so a
 *  refusal that lost its reason on the wire fails to parse rather than arriving as a
 *  success with nothing in it. */
const setOutcome = z.union([
  z.object({ ok: z.literal(true), oid: z.string(), value: z.string() }),
  z.object({
    ok: z.literal(false),
    refusal: z.object({
      reason: z.union([
        z.literal('noSuchName'),
        z.literal('wrongValue'),
        z.literal('notWritable'),
      ]),
      detail: z.string(),
      failedObject: z.string(),
    }),
  }),
]);

/**
 * Reconfigure a device over SNMP — the signed `snmpSet` round-trip behind
 * `env.snmp.set`.
 *
 * TWO failures, and only one of them has anything to say. A 404, a body this client
 * cannot read, and a request that never arrived are all `refusal: null` — the same
 * silence a walk answers with, for the same reason: an absent device, a stopped agent
 * and a refused community must not be told apart. A refusal that PARSED means the
 * device accepted the community and answered with a reason, which is the caller's to
 * see.
 */
export const setDeviceOid = async (
  deps: SessionsClientDeps,
  params: SnmpSetParams,
): Promise<SnmpSetResult> => {
  try {
    const response = await post(deps, 'snmpSet', {
      essid: params.essid,
      target_ip: params.targetIp,
      port: params.port,
      community: params.community,
      assignment: params.assignment,
      caller_machine_id: params.callerMachineId,
    });
    if (!response.ok) return { ok: false, refusal: null };
    const body: unknown = await response.json().catch(() => null);
    const outcome = setOutcome.safeParse(body);
    return outcome.success ? outcome.data : { ok: false, refusal: null };
  } catch {
    return { ok: false, refusal: null };
  }
};

/**
 * Run one statement against a LAN host's store — the signed `redisStatement` round-trip
 * behind `env.redis.run`.
 *
 * The whole connection goes with it because no session row exists to name instead, and
 * everything that is not a well-formed 200 collapses to `lost`. The box gone, the
 * daemon stopped, the request never arriving: from the prompt's side those are one
 * condition.
 */
export const runStoreStatement = async (
  deps: SessionsClientDeps,
  params: RedisStatementParams,
): Promise<RedisStatementResult> => {
  try {
    const response = await post(deps, 'redisStatement', {
      essid: params.essid,
      target_ip: params.targetIp,
      port: params.port,
      statement: params.statement,
      // Sent with EVERY statement, because no session row holds it: being past a
      // store's lock is a claim each line makes rather than a state either side keeps.
      ...(params.password === undefined ? {} : { password: params.password }),
      caller_machine_id: params.callerMachineId,
    });
    if (!response.ok) return { kind: 'lost' };
    const answer = statementAnswerSchema.safeParse(await response.json());
    if (!answer.success) return { kind: 'lost' };
    return { kind: 'answered', output: answer.data.output, failed: answer.data.failed };
  } catch {
    return { kind: 'lost' };
  }
};

/**
 * Crack account passwords on a network service — the signed `hydraCrack`
 * round-trip behind `env.hydra.crack`.
 *
 * The response carries only what the caller's own wordlist could already have
 * produced, so nothing here needs hiding from the player. Errors are passed
 * through by name rather than collapsed: `hydra` tells the player which of "no
 * route", "nothing listening" and "no wordlist" happened, because they are three
 * different things to go and fix.
 */
export const crackCredentials = async (
  deps: SessionsClientDeps,
  params: HydraCrackParams,
): Promise<HydraCrackResult> => {
  try {
    const response = await post(deps, 'hydraCrack', {
      essid: params.essid,
      target_ip: params.target,
      service: params.service,
      ...(params.port === undefined ? {} : { port: params.port }),
      ...(params.username === undefined ? {} : { username: params.username }),
      caller_machine_id: params.callerMachineId,
    });
    return await crackOutcome(response);
  } catch {
    return { ok: false, error: 'network_error' };
  }
};

/** The crack action passes an error through by NAME rather than collapsing it: `hydra`
 *  tells the player which of "no route", "nothing listening" and "no wordlist" happened,
 *  because they are three different things to go and fix. */
const crackOutcome = async (response: Response): Promise<HydraCrackResult> => {
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = (body as { error?: unknown } | null)?.error;
    return { ok: false, error: typeof error === 'string' ? error : 'network_error' };
  }
  const parsed = crackResponseSchema.safeParse(body);
  if (!parsed.success) return { ok: false, error: 'network_error' };
  return {
    ok: true,
    port: parsed.data.port,
    // Re-spread rather than passed through: a door with no accounts sends a password
    // with no name, and an explicit `username: undefined` is not the same shape as a
    // credential that never had one.
    cracked: parsed.data.cracked.map(({ username, password }) => ({
      ...(username === undefined ? {} : { username }),
      password,
    })),
    wordlistFound: parsed.data.wordlistFound,
  };
};

/** Open a door that asks for nothing, at whichever gate the address decided.
 *
 * The four functions below are the ssh adapters minus the credential: the payload
 * carries where the knock is aimed and nothing about who is knocking, because the
 * pidfile on the far side already says who it admits. What comes back therefore
 * includes the USERNAME as well as the tier — the caller never knew it, which is the
 * whole difference from a password door.
 *
 * A 401 cannot happen here (there is no credential to reject), so anything that is
 * not a 200 with a usable body collapses to the two facts netcat can actually report:
 * the door was not there, or the wire failed.
 */

/** The half of a door's answer every arm shares. Null for a body that is missing
 *  either half — never a session with no user or no tier. */
const openedDoor = (body: unknown): { username: string; userType: UserType } | null => {
  const username = (body as { username?: unknown } | null)?.username;
  const userType = (body as { userType?: unknown } | null)?.userType;
  return typeof username === 'string' && username.length > 0 && isUserType(userType)
    ? { username, userType }
    : null;
};

const doorFailure = (
  status: number,
): { readonly ok: false; readonly error: 'host_unreachable' | 'network_error' } =>
  status === 404 ? { ok: false, error: 'host_unreachable' } : { ok: false, error: 'network_error' };

export const ncConnectServer = async (
  deps: SessionsClientDeps,
  params: NcConnectParams,
): Promise<NcConnectResult> => {
  try {
    const response = await post(deps, 'authCreateSession', {
      session_id: params.sessionId,
      essid: params.essid,
      target_ip: params.targetIp,
      port: params.port,
      parent_session_id: params.parentSessionId,
      ...(params.callerMachineId === undefined ? {} : { caller_machine_id: params.callerMachineId }),
      kind: 'nc',
    });
    if (!response.ok) return doorFailure(response.status);
    const opened = openedDoor(await response.json());
    return opened === null ? { ok: false, error: 'network_error' } : { ok: true, ...opened };
  } catch {
    return { ok: false, error: 'network_error' };
  }
};

/** The three arms that land on a box whose id only the server can resolve. They differ
 *  only in the action they post and the address field it names, so they share the
 *  body parse — a 200 missing the machine id is malformed, never a landing. */
const ncConnectVia = async (
  deps: SessionsClientDeps,
  action: string,
  payload: Record<string, unknown>,
  /** The network the knock was made across, or null when only the server can say which
   *  one the box is on — a public address names none. */
  across: string | null,
): Promise<NcPublicResult> => {
  try {
    const response = await post(deps, action, { ...payload, kind: 'nc' });
    if (!response.ok) return doorFailure(response.status);
    const body: unknown = await response.json();
    const opened = openedDoor(body);
    const machineId = (body as { machine_id?: unknown } | null)?.machine_id;
    const essid = across ?? (body as { essid?: unknown } | null)?.essid;
    return opened !== null && typeof machineId === 'string' && typeof essid === 'string'
      ? { ok: true, ...opened, machineId, essid }
      : { ok: false, error: 'network_error' };
  } catch {
    return { ok: false, error: 'network_error' };
  }
};

export const ncConnectServerPublic = (
  deps: SessionsClientDeps,
  params: NcPublicParams,
): Promise<NcPublicResult> =>
  ncConnectVia(deps, 'authCreateSessionPublic', {
    session_id: params.sessionId,
    target: params.target,
    port: params.port,
    parent_session_id: params.parentSessionId,
    source_ip: params.sourceIp,
    caller_machine_id: params.callerMachineId,
  }, null);

export const ncConnectServerSameLan = (
  deps: SessionsClientDeps,
  params: NcSameLanParams,
): Promise<NcPublicResult> =>
  ncConnectVia(deps, 'authCreateSessionSameLan', {
    session_id: params.sessionId,
    essid: params.essid,
    target_ip: params.targetIp,
    port: params.port,
    parent_session_id: params.parentSessionId,
    source_ip: params.sourceIp,
    ...(params.callerMachineId === undefined ? {} : { caller_machine_id: params.callerMachineId }),
  }, params.essid);

export const ncConnectServerInnerGateway = (
  deps: SessionsClientDeps,
  params: NcInnerGatewayParams,
): Promise<NcPublicResult> =>
  ncConnectVia(deps, 'authCreateSessionInnerGateway', {
    session_id: params.sessionId,
    essid: params.essid,
    target: params.target,
    port: params.port,
    parent_session_id: params.parentSessionId,
    source_ip: params.sourceIp,
    ...(params.callerMachineId === undefined ? {} : { caller_machine_id: params.callerMachineId }),
  }, params.essid);
