/**
 * networkApi adapter — the signed `/api/network` client for the cross-player
 * walking skeleton (Story 1).
 *
 *   - `joinHomeNetwork` backs `env.homeNetwork.join`: on connect it registers the
 *     player's network server-side (so a DIFFERENT identity can later resolve it by
 *     public IP) and returns the LAN address the server LEASED. Registration is no
 *     longer best-effort: it is what issues the address, so a failure leaves the player
 *     with nothing to be addressed with unless this network was already joined once —
 *     in which case the remembered address stands and the reconnect works offline.
 *   - `resolvePublic` backs `env.scan.resolvePublic`: it resolves an
 *     `nmap <public IP>` server-side, degrading to host-down on any
 *     non-ok/thrown response so a server hiccup reads as "down" rather than
 *     crashing the scan.
 *
 * Mirrors `patchApi`: `signRequest` encapsulates the Ed25519 envelope, and
 * `fetchImpl` is injected so tests drive the wire shape without a network.
 */

import { z } from 'zod';
import { signRequest } from '../core/signedRequest/sign.js';
import { assignHomeNetwork } from '../core/network/homeNetwork.js';
import { workstationIdentityFields } from '../core/network/workstationIdentity.js';
import { noLanLeaseCache, type LanLeaseCache } from '../core/network/lanLeaseCache.js';
import { deserializeTree, type SerializedDirectory } from '../core/filesystem/treeCodec.js';
import { listedMessageSchema, openedMessageSchema } from '../core/emailit/inbox.js';
import type { HomeNetworkAssignment } from '../core/network/homeNetwork.js';
import type { GameConfig } from '../core/gameConfig/gameConfig.js';
import type { Directory } from '../core/filesystem/types.js';
import type {
  Identity,
  InboxResult,
  MailLogin,
  MessageResult,
  OutgoingMail,
  SendResult,
  DeleteResult,
  PasswdResult,
  OccupantFetchParams,
  OccupantFetchResult,
  OccupantSweepParams,
  OccupantSweepResult,
  PublicFetchParams,
  PublicFetchResult,
  PublicSweepOutcome,
  PublicSweepParams,
  PublicSweepResult,
  PublicScanResolution,
  WifiRange,
} from '../core/commands/types.js';
import { startingTown } from '../core/generation/startingTown.js';
import type { OccupantProjection } from '../core/network/resolveOccupants.js';
import type { Ipv4 } from '../core/network/interfaces.js';
import type { MachineId } from '../core/types.js';

const DEFAULT_ENDPOINT = '/api/network';

export type NetworkClientDeps = {
  readonly identity: Identity;
  /** The player's own workstation id — registered as the machine the public IP
   *  forwards to (degenerate NAT). */
  readonly machineId: MachineId;
  /** The player's chosen workstation identity — shipped on join (hashed root
   *  password, never plaintext) so the server can reconstruct the box for a
   *  cross-player reader. */
  readonly gameConfig: GameConfig;
  readonly endpoint?: string;
  readonly fetchImpl?: typeof fetch;
  /** The client's copy of the addresses this player has been leased, so a reconnect
   *  survives an unreachable server. Absent, every join must reach the server. */
  readonly leaseCache?: LanLeaseCache;
};

/** The join response the client actually depends on: the LAN address the server
 *  leased. Validated rather than trusted — a malformed body is a join that issued
 *  no address, not an address-shaped fragment of one. */
const joinResponseSchema = z.object({ local_ip: z.string().min(1) });

const post = async (
  deps: NetworkClientDeps,
  action: string,
  fields: Readonly<Record<string, unknown>>,
): Promise<Response> => {
  const doFetch = deps.fetchImpl ?? fetch;
  const envelope = signRequest(deps.identity, action, fields);
  return doFetch(deps.endpoint ?? DEFAULT_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(envelope),
  });
};

export const joinHomeNetwork = async (
  deps: NetworkClientDeps,
  essid: string,
): Promise<HomeNetworkAssignment | null> => {
  // The hostname stays a pure derivation — only the ADDRESS is leased.
  const { hostname } = assignHomeNetwork(deps.identity.publicKeyHex, essid);
  const cache = deps.leaseCache ?? noLanLeaseCache;

  const issued = await (async (): Promise<Ipv4 | null> => {
    try {
      const response = await post(deps, 'registerNetwork', {
        essid,
        workstation_machine_id: deps.machineId,
        ...workstationIdentityFields(deps.gameConfig),
      });
      if (!response.ok) return null;
      const body: unknown = await response.json();
      const parsed = joinResponseSchema.safeParse(body);
      return parsed.success ? parsed.data.local_ip : null;
    } catch {
      return null;
    }
  })();

  if (issued !== null) return { localIp: issued, hostname };

  // The server said nothing usable. A network we already hold a lease on is still
  // joinable at the address it issued; a network we have never joined is NOT — the
  // client cannot allocate its own address, so connecting fails rather than putting
  // the player on an address that may belong to someone else.
  const cached = cache.recall(essid);
  return cached === null ? null : { localIp: cached, hostname };
};

/**
 * Leave a home network (backs `env.homeNetwork.leave`, fired by `nmcli disconnect`):
 * a fire-and-forget signed `unregisterOccupant` that removes the player's occupancy
 * row server-side. Best-effort by design — disconnect is a local state change, so a
 * failed cleanup (offline, server hiccup) must never surface to the player; a stale
 * row is harmless (overwritten on next join, removed on the next disconnect).
 */
export const leaveHomeNetwork = (deps: NetworkClientDeps, essid: string): void => {
  void post(deps, 'unregisterOccupant', { essid }).catch(() => {
    // swallowed: occupancy cleanup must not fail or block the disconnect.
  });
};

/**
 * Fetch the current ESSID's other occupants for a same-LAN `nmap` (backs
 * `env.scan.resolveOccupants`). The server lists them only to a caller standing on the
 * ESSID — at home, or on `callerMachineId` when named — and excludes the caller.
 * Additive by design: it degrades to an EMPTY list on any non-ok (incl. a 403 for a
 * caller not on that LAN) / malformed / thrown response, so a server hiccup simply
 * shows the viewer's own LAN with no fellow players, never a crash.
 */
export const resolveOccupants = async (
  deps: NetworkClientDeps,
  essid: string,
  callerMachineId?: string,
): Promise<readonly OccupantProjection[]> => {
  try {
    const response = await post(deps, 'resolveOccupants', {
      essid,
      ...(callerMachineId === undefined ? {} : { caller_machine_id: callerMachineId }),
    });
    if (!response.ok) return [];
    const body: unknown = await response.json();
    const resolved = body as {
      readonly ok?: boolean;
      readonly occupants?: readonly OccupantProjection[];
    };
    if (resolved.ok !== true) return [];
    return resolved.occupants ?? [];
  } catch {
    return [];
  }
};

/** What the discovery read answers: the occupied names, the caller's own leases and town.
 *  Parsed rather than trusted, so a body that does not read is not a scan's town. */
const occupiedEssidsResponseSchema = z.object({
  ok: z.literal(true),
  essids: z.array(z.string()),
  leased: z.array(z.string()),
  town: z.string(),
});

/**
 * Fetch what is in wifi range for the next scan (backs `env.scan.resolveOccupiedEssids`):
 * the town the player stands in, the ESSID names anyone currently occupies, for organic
 * discovery, and the networks the player holds a lease on. The occupied names are global
 * and name-only — no occupant identity crosses the wire.
 *
 * It never fails the scan. On any non-ok, malformed or thrown response it falls back to
 * what the client knows by itself: the town the player's key draws, with nothing to
 * inject and no lease to show. A traveller then sees their drawn town's networks until the server answers
 * again, and a join to one of those is refused by the server.
 */
export const resolveOccupiedEssids = async (deps: NetworkClientDeps): Promise<WifiRange> => {
  const fallback = {
    town: startingTown(deps.identity.publicKeyHex),
    occupiedEssids: [],
    leasedEssids: [],
  };
  try {
    const response = await post(deps, 'resolveOccupiedEssids', {});
    if (!response.ok) return fallback;
    const parsed = occupiedEssidsResponseSchema.safeParse(await response.json());
    return parsed.success
      ? {
          town: parsed.data.town,
          occupiedEssids: parsed.data.essids,
          leasedEssids: parsed.data.leased,
        }
      : fallback;
  } catch {
    return fallback;
  }
};

export const resolvePublic = async (
  deps: NetworkClientDeps,
  target: string,
  callerMachineId: string,
): Promise<PublicScanResolution> => {
  try {
    const response = await post(deps, 'resolvePublicScan', {
      target,
      caller_machine_id: callerMachineId,
    });
    if (!response.ok) return { found: false, ports: [] };
    // A null / malformed body throws on the property access and is caught below
    // (→ host down), so no optional-chaining guard is needed here.
    const body: unknown = await response.json();
    const resolved = body as Partial<PublicScanResolution>;
    return { found: resolved.found === true, ports: resolved.ports ?? [] };
  } catch {
    return { found: false, ports: [] };
  }
};

/** A server's refusal of a POST, read off a failed reply, or null when the reply is not
 *  one. It must name the program that refused: a `Server` header the far box never sent
 *  would be invented here. */
const methodNotAllowed = (
  body: unknown,
): { readonly ok: false; readonly error: 'method_not_allowed'; readonly server: string } | null => {
  const refused = body as { readonly error?: unknown; readonly server?: unknown } | null;
  return refused?.error === 'method_not_allowed' && typeof refused.server === 'string'
    ? { ok: false, error: 'method_not_allowed', server: refused.server }
    : null;
};

/**
 * Fetch one page from a machine behind another player's public IP (backs
 * `env.remote.fetchPublic`).
 *
 * The three outcomes are kept apart on purpose, because they are three different
 * sentences to the player. A refusal from the TARGET (dark, bricked, unforwarded,
 * nothing serving the web) is `host_unreachable`. A reached server's 404 is
 * `not_found`. Anything else — a 500, an unverifiable envelope, a malformed body, a
 * thrown request — is `network_error`: OUR side failed to complete the round-trip, and
 * reporting that as a refusal would blame the target for our own outage.
 */
export const fetchPublicPage = async (
  deps: NetworkClientDeps,
  params: PublicFetchParams,
): Promise<PublicFetchResult> => {
  try {
    const response = await post(deps, 'resolveHttpFetch', {
      target: params.target,
      port: params.port,
      path: params.path,
      ...(params.body === undefined ? {} : { body: params.body }),
      ...(params.login === undefined ? {} : { login: params.login }),
      caller_machine_id: params.callerMachineId,
    });
    const body: unknown = await response.json();
    if (!response.ok) {
      const refused = methodNotAllowed(body);
      if (refused !== null) return refused;
      const failed = body as { readonly error?: string };
      if (failed.error === 'not_found') return { ok: false, error: 'not_found' };
      if (failed.error === 'host_unreachable') return { ok: false, error: 'host_unreachable' };
      return { ok: false, error: 'network_error' };
    }
    const resolved = body as {
      readonly ok?: boolean;
      readonly content?: string;
      readonly server?: string;
      readonly left?: unknown;
    };
    // A 200 we cannot read is not a page. Reporting it as an empty one would print a
    // blank response as though the target had served it.
    if (
      resolved.ok !== true ||
      typeof resolved.content !== 'string' ||
      typeof resolved.server !== 'string'
    ) {
      return { ok: false, error: 'network_error' };
    }
    return {
      ok: true,
      content: resolved.content,
      server: resolved.server,
      ...(typeof resolved.left === 'boolean' ? { left: resolved.left } : {}),
    };
  } catch {
    return { ok: false, error: 'network_error' };
  }
};

/** An inbox as the server sends it. Parsed rather than trusted: a list that does not
 *  read is not an empty inbox. */
const inboxResponseSchema = z.object({
  ok: z.literal(true),
  messages: z.array(listedMessageSchema),
});

/** The refusals emailit.io gives for an inbox. Anything else that is not one is our own
 *  side failing to ask. */
const INBOX_REFUSALS = ['host_unreachable', 'login_failed', 'throttled'] as const;

/**
 * Open an emailit.io inbox with a handle and its password (backs `env.mail.inbox`).
 *
 * emailit.io not answering, a failed login and a player held back for guessing wrong too
 * often are the refusals a player is told apart. Everything else — a 500, an unverifiable envelope, a malformed body, a thrown
 * request — is `network_error`.
 */
export const openMailInbox = async (
  deps: NetworkClientDeps,
  login: MailLogin,
): Promise<InboxResult> => {
  try {
    const response = await post(deps, 'resolveMail', {
      op: 'list',
      handle: login.handle,
      password: login.password,
    });
    const body: unknown = await response.json();
    if (!response.ok) {
      const failed = body as { readonly error?: string } | null;
      const refusal = INBOX_REFUSALS.find((error) => error === failed?.error);
      return { ok: false, error: refusal ?? 'network_error' };
    }
    const inbox = inboxResponseSchema.safeParse(body);
    if (!inbox.success) return { ok: false, error: 'network_error' };
    return {
      ok: true,
      messages: inbox.data.messages.map(({ delivered_at, ...message }) => ({
        ...message,
        deliveredAt: delivered_at,
      })),
    };
  } catch {
    return { ok: false, error: 'network_error' };
  }
};

const messageResponseSchema = z.object({ ok: z.literal(true), message: openedMessageSchema });

/** The refusals emailit.io gives for one message. */
const MESSAGE_REFUSALS = ['host_unreachable', 'login_failed', 'throttled', 'no_message'] as const;

/**
 * Open one message of an emailit.io inbox by its number (backs `env.mail.read`). The
 * server marks it read when `mark` says to. Refusals read as an inbox's do, plus
 * `no_message`.
 */
export const readMailMessage = async (
  deps: NetworkClientDeps,
  login: MailLogin,
  number: number,
  options: { readonly mark: boolean },
): Promise<MessageResult> => {
  try {
    const response = await post(deps, 'resolveMail', {
      op: 'read',
      handle: login.handle,
      password: login.password,
      number,
      mark: options.mark,
    });
    const body: unknown = await response.json();
    if (!response.ok) {
      const failed = body as { readonly error?: string } | null;
      const refusal = MESSAGE_REFUSALS.find((error) => error === failed?.error);
      return { ok: false, error: refusal ?? 'network_error' };
    }
    const opened = messageResponseSchema.safeParse(body);
    if (!opened.success) return { ok: false, error: 'network_error' };
    const { delivered_at, attachment, ...message } = opened.data.message;
    return {
      ok: true,
      message: {
        ...message,
        deliveredAt: delivered_at,
        ...(attachment === undefined ? {} : { attachment }),
      },
    };
  } catch {
    return { ok: false, error: 'network_error' };
  }
};

/** The refusals emailit.io gives for a message on its way out: an inbox's, the two
 *  bounces, and the hour's limit. */
const SEND_REFUSALS = [
  'host_unreachable',
  'login_failed',
  'throttled',
  'no_mailbox',
  'mailbox_full',
  'send_limited',
] as const;

/**
 * Send a message from an emailit.io login (backs `env.mail.send`). The server delivers it
 * into the recipient's inbox, or bounces it.
 */
export const sendMail = async (
  deps: NetworkClientDeps,
  login: MailLogin,
  mail: OutgoingMail,
): Promise<SendResult> => {
  try {
    const response = await post(deps, 'resolveMail', {
      op: 'send',
      handle: login.handle,
      password: login.password,
      to: mail.to,
      subject: mail.subject,
      body: mail.body,
      ...(mail.attachment === undefined ? {} : { attachment: mail.attachment }),
    });
    const body: unknown = await response.json();
    if (!response.ok) {
      const failed = body as { readonly error?: string } | null;
      const refusal = SEND_REFUSALS.find((error) => error === failed?.error);
      return { ok: false, error: refusal ?? 'network_error' };
    }
    const sent = z.object({ ok: z.literal(true) }).safeParse(body);
    return sent.success ? { ok: true } : { ok: false, error: 'network_error' };
  } catch {
    return { ok: false, error: 'network_error' };
  }
};

/**
 * Delete one message of an emailit.io inbox by its number (backs `env.mail.delete`).
 * Refusals read as one message's do.
 */
export const deleteMailMessage = async (
  deps: NetworkClientDeps,
  login: MailLogin,
  number: number,
): Promise<DeleteResult> => {
  try {
    const response = await post(deps, 'resolveMail', {
      op: 'delete',
      handle: login.handle,
      password: login.password,
      number,
    });
    const body: unknown = await response.json();
    if (!response.ok) {
      const failed = body as { readonly error?: string } | null;
      const refusal = MESSAGE_REFUSALS.find((error) => error === failed?.error);
      return { ok: false, error: refusal ?? 'network_error' };
    }
    const deleted = z.object({ ok: z.literal(true) }).safeParse(body);
    return deleted.success ? { ok: true } : { ok: false, error: 'network_error' };
  } catch {
    return { ok: false, error: 'network_error' };
  }
};

/**
 * Give an emailit.io account a new password, proving the old one (backs
 * `env.mail.passwd`). Refusals read as an inbox's do.
 */
export const changeMailPassword = async (
  deps: NetworkClientDeps,
  login: MailLogin,
  newPassword: string,
): Promise<PasswdResult> => {
  try {
    const response = await post(deps, 'resolveMail', {
      op: 'passwd',
      handle: login.handle,
      password: login.password,
      newPassword,
    });
    const body: unknown = await response.json();
    if (!response.ok) {
      const failed = body as { readonly error?: string } | null;
      const refusal = INBOX_REFUSALS.find((error) => error === failed?.error);
      return { ok: false, error: refusal ?? 'network_error' };
    }
    const changed = z.object({ ok: z.literal(true) }).safeParse(body);
    return changed.success ? { ok: true } : { ok: false, error: 'network_error' };
  } catch {
    return { ok: false, error: 'network_error' };
  }
};

/** The refusals a fellow occupant's box gives for itself. Anything else that is not a
 *  page is our own side failing to ask. */
const OCCUPANT_FETCH_REFUSALS = ['host_unreachable', 'connection_refused', 'not_found'] as const;

/**
 * Fetch one page from a fellow occupant's box on the network the shell stands on (backs
 * `env.remote.fetchOccupant`).
 *
 * The box's own three answers pass through as they are. Everything else — a 500, a
 * refusal at the LAN boundary, a malformed body, a thrown request — is `network_error`:
 * reporting it as a refusal would blame the neighbour for our own outage.
 */
export const fetchOccupantPage = async (
  deps: NetworkClientDeps,
  params: OccupantFetchParams,
): Promise<OccupantFetchResult> => {
  try {
    const response = await post(deps, 'resolveOccupantFetch', {
      essid: params.essid,
      target: params.target,
      port: params.port,
      path: params.path,
      ...(params.body === undefined ? {} : { body: params.body }),
      caller_machine_id: params.callerMachineId,
    });
    const body: unknown = await response.json();
    if (!response.ok) {
      const refused = methodNotAllowed(body);
      if (refused !== null) return refused;
      const failed = body as { readonly error?: string };
      const refusal = OCCUPANT_FETCH_REFUSALS.find((error) => error === failed.error);
      return { ok: false, error: refusal ?? 'network_error' };
    }
    const resolved = body as {
      readonly ok?: boolean;
      readonly content?: string;
      readonly server?: string;
    };
    // A 200 we cannot read is not a page. Reporting it as an empty one would print a
    // blank response as though the neighbour had served it.
    if (
      resolved.ok !== true ||
      typeof resolved.content !== 'string' ||
      typeof resolved.server !== 'string'
    ) {
      return { ok: false, error: 'network_error' };
    }
    return { ok: true, content: resolved.content, server: resolved.server };
  } catch {
    return { ok: false, error: 'network_error' };
  }
};

/**
 * Sweep a path list against a machine behind another player's public IP (backs
 * `env.remote.sweepPublic`).
 *
 * One round-trip for the whole run: the words never leave this machine (the server
 * reads the list off the box named in `callerMachineId`), and every path it asked
 * about lands on the target as one append. A request per word would scatter the
 * defender's whole tell across as many timestamps.
 *
 * Two outcomes rather than the fetch's three: a sweep has no 404 of its own, because a
 * path that answers nothing is an ordinary result inside a run that succeeded. A
 * refusal from the TARGET stays `host_unreachable`; anything we cannot read is
 * `network_error`, since blaming the target for our own outage is a lie the player
 * would act on.
 */
export const sweepPublicPaths = async (
  deps: NetworkClientDeps,
  params: PublicSweepParams,
): Promise<PublicSweepResult> => {
  try {
    const response = await post(deps, 'resolveHttpSweep', {
      target: params.target,
      port: params.port,
      caller_machine_id: params.callerMachineId,
    });
    const body: unknown = await response.json();
    if (!response.ok) {
      const failed = body as { readonly error?: string };
      return failed.error === 'host_unreachable'
        ? { ok: false, error: 'host_unreachable' }
        : { ok: false, error: 'network_error' };
    }
    const resolved = body as {
      readonly ok?: boolean;
      readonly dirlistFound?: boolean;
      readonly results?: readonly PublicSweepOutcome[];
    };
    // A 200 we cannot read is not a sweep. Reporting it as an empty one would print
    // "0 found" as though the target had answered nothing.
    if (resolved.ok !== true || !Array.isArray(resolved.results)) {
      return { ok: false, error: 'network_error' };
    }
    return {
      ok: true,
      dirlistFound: resolved.dirlistFound === true,
      results: resolved.results,
    };
  } catch {
    return { ok: false, error: 'network_error' };
  }
};

/** The refusals a fellow occupant's box gives a sweep for itself. A sweep has no 404
 *  of its own: a path that answers nothing is an ordinary result inside a run. */
const OCCUPANT_SWEEP_REFUSALS = ['host_unreachable', 'connection_refused'] as const;

/**
 * Sweep a path list against a fellow occupant's box on the network the shell stands on
 * (backs `env.remote.sweepOccupant`).
 *
 * One round-trip for the whole run, as across networks: the words never leave this
 * machine (the server reads the list off the box named in `callerMachineId`). The box's
 * own two refusals pass through as they are; everything else — a 500, a refusal at the
 * LAN boundary, a malformed body, a thrown request — is `network_error`, since
 * reporting it as a refusal would blame the neighbour for our own outage.
 */
export const sweepOccupantPaths = async (
  deps: NetworkClientDeps,
  params: OccupantSweepParams,
): Promise<OccupantSweepResult> => {
  try {
    const response = await post(deps, 'resolveOccupantSweep', {
      essid: params.essid,
      target: params.target,
      port: params.port,
      caller_machine_id: params.callerMachineId,
    });
    const body: unknown = await response.json();
    if (!response.ok) {
      const failed = body as { readonly error?: string };
      const refusal = OCCUPANT_SWEEP_REFUSALS.find((error) => error === failed.error);
      return { ok: false, error: refusal ?? 'network_error' };
    }
    const resolved = body as {
      readonly ok?: boolean;
      readonly dirlistFound?: boolean;
      readonly results?: readonly PublicSweepOutcome[];
    };
    // A 200 we cannot read is not a sweep. Reporting it as an empty one would print
    // "0 found" as though the neighbour had answered nothing.
    if (resolved.ok !== true || !Array.isArray(resolved.results)) {
      return { ok: false, error: 'network_error' };
    }
    return {
      ok: true,
      dirlistFound: resolved.dirlistFound === true,
      results: resolved.results,
    };
  } catch {
    return { ok: false, error: 'network_error' };
  }
};

/**
 * Resolve the player's OWN-LAN `nmap` of an inner gateway server-side (backs
 * `env.scan.resolveInnerGateway`): the gateway's own ports PLUS any live NAT forward
 * to the deep layer behind it, read from its journal at the `external` vantage. The
 * forward lives server-side (a `nano rules.v4` edit on the gateway's journal), so —
 * unlike a sibling NPC — it can't be computed from the client's static world. Mirrors
 * `resolvePublic`: it degrades to host-down on any non-ok / malformed / thrown
 * response so a server hiccup reads as "down" rather than crashing the scan.
 */
export const resolveInnerGateway = async (
  deps: NetworkClientDeps,
  essid: string,
  target: string,
  callerMachineId: string,
): Promise<PublicScanResolution> => {
  try {
    const response = await post(deps, 'resolveInnerGatewayScan', {
      essid,
      target,
      caller_machine_id: callerMachineId,
    });
    if (!response.ok) return { found: false, ports: [] };
    const body: unknown = await response.json();
    const resolved = body as Partial<PublicScanResolution>;
    return { found: resolved.found === true, ports: resolved.ports ?? [] };
  } catch {
    return { found: false, ports: [] };
  }
};

/**
 * Resolve ONE fellow occupant's real open ports server-side (backs
 * `env.scan.resolveOccupant`): their box is rebuilt from THEIR identity and THEIR
 * journal, which the client's static world cannot do — `buildRemoteHostFs` keys on the
 * host IP alone, so a local read would report the NPC that octet would have rolled.
 *
 * It deliberately does NOT mirror `resolvePublic`'s degrade. A public IP that will not
 * resolve is honestly reported down, because nothing local ever said a host was there.
 * Here the occupant list has just placed this box on the LAN, so collapsing our own
 * failed round-trip into "down" would blame a live neighbour for our outage — the
 * distinction `fetchPublicPage` already keeps. `null` says "we could not ask", and the
 * scan renders the host up with no port table, exactly as it did before this existed.
 */
/**
 * Resolve ONE NPC sibling's real open ports server-side (backs `env.scan.resolveSameLan`):
 * its seeded base with its own journal replayed over it. The seed alone answers what the
 * world SHIPPED, and every patch, planted door, stopped daemon and `/boot` tombstone
 * written since lives server-side — so the box a client can rebuild for itself stopped
 * being the box at the first write to it.
 *
 * It shares `resolveOccupant`'s degrade rather than `resolvePublic`'s, for the same
 * reason: the host list has already placed this box on the LAN, so calling our own failed
 * round trip "down" would report a live neighbour as gone. `null` says "we could not ask",
 * and the scan lists the host with no port table.
 */
export const resolveSameLan = async (
  deps: NetworkClientDeps,
  essid: string,
  target: string,
  callerMachineId: string,
): Promise<PublicScanResolution | null> => {
  try {
    const response = await post(deps, 'resolveSameLanScan', {
      essid,
      target,
      caller_machine_id: callerMachineId,
    });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    const resolved = body as Partial<PublicScanResolution>;
    return { found: resolved.found === true, ports: resolved.ports ?? [] };
  } catch {
    return null;
  }
};

/**
 * The addresses the shell reaches whose box can no longer boot: the access point's own,
 * a fellow player's, or one on a deep layer behind it (backs `env.scan.resolveDownHosts`),
 * so a sweep stops listing a halted machine.
 *
 * A failure answers no box down: the world has already placed every one of them, and our
 * own failed round trip says nothing about any of them.
 */
export const resolveDownHosts = async (
  deps: NetworkClientDeps,
  essid: string,
  callerMachineId: string,
): Promise<readonly string[]> => {
  try {
    const response = await post(deps, 'resolveDownHosts', {
      essid,
      caller_machine_id: callerMachineId,
    });
    // A refusal carries no `down`, and a body that is not JSON throws below — either way
    // no box is named.
    const body = (await response.json()) as { readonly down?: readonly string[] };
    return body.down ?? [];
  } catch {
    return [];
  }
};

export const resolveOccupant = async (
  deps: NetworkClientDeps,
  essid: string,
  target: string,
  callerMachineId: string,
): Promise<PublicScanResolution | null> => {
  try {
    const response = await post(deps, 'resolveOccupantScan', {
      essid,
      target,
      caller_machine_id: callerMachineId,
    });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    const resolved = body as Partial<PublicScanResolution>;
    return { found: resolved.found === true, ports: resolved.ports ?? [] };
  } catch {
    return null;
  }
};

/**
 * Fetch another identity's SERVER-served, tier-filtered filesystem for a
 * cross-player ssh hop (Story 2, slice 2c). Returns the materialized `Directory`
 * the server pruned to the caller's tier, or `null` on any non-ok / malformed /
 * thrown response so the caller can fall back rather than crash. The owner's box
 * can't be regenerated client-side (D1), so this is the only correct source for a
 * cross-player hop's `ls`/`cat`.
 */
export const resolveCrossPlayerFs = async (
  deps: NetworkClientDeps,
  machineId: string,
): Promise<Directory | null> => {
  try {
    const response = await post(deps, 'resolveCrossPlayerFs', { machine_id: machineId });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    const resolved = body as { readonly ok?: boolean; readonly tree?: unknown };
    if (resolved.ok !== true) return null;
    // A missing or malformed tree throws inside deserializeTree and is caught below
    // (→ null, caller falls back), so every bad-tree shape funnels through one path.
    return deserializeTree(resolved.tree as SerializedDirectory);
  } catch {
    return null;
  }
};
