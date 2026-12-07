import { describe, expect, it, vi } from 'vitest';
import { apGatewayLogWriterKey } from '../logging/apGatewayLogWriter.js';
import {
  handleAuthCreateSessionPublic,
  type AuthCreateSessionPublicDeps,
} from './authCreateSessionPublic.js';
import type { ApNetworkLookup, NatOccupantRow } from '../network/resolvePublicTarget.js';
import type { AuthSessionRow } from './authCreateSession.js';
import { md5 } from '../generation/md5.js';
import { seedApGatewayAdminHash } from '../generation/routerFs.js';
import { seedApGatewayHostname } from '../generation/gatewayHostname.js';
import { workstationGuestHash } from '../generation/workstationFs.js';
import { signRequest } from '../signedRequest/sign.js';
import { generateIdentity } from '../identity/identity.js';
import { computeApGatewayId } from '../identity/router.js';
import { computeWorkstationId } from '../identity/workstation.js';
import { lanAddressFor, type LanLeaseRow } from '../network/lanAddress.js';
import type { OwnerPatchRow } from '../network/materializeWorkstationFs.js';
import { formatListenerContent } from '../services/pidfile.js';
import { asGameTime } from '../types.js';
import {
  AUTH_LOG_OWNER,
  AUTH_LOG_PATH,
  AUTH_LOG_PERMISSIONS,
  formatSshdAuthLine,
} from '../logging/authLog.js';
import {
  VSFTPD_LOG_OWNER,
  VSFTPD_LOG_PATH,
  VSFTPD_LOG_PERMISSIONS,
  formatVsftpdConnectLine,
  formatVsftpdLoginLine,
} from '../logging/vsftpdLog.js';
import { derivePid } from '../logging/syslog.js';
import type { FindActiveSession } from '../patches/authorizeMachineAccess.js';
import type { AppendLog } from '../patches/appendMachineLog.js';
import type { NonceStore } from '../signedRequest/nonceStore.js';
import { plaintextFor } from '../../test/passwords.js';
import { authorizedKeysRows, testKeyPair } from '../../test/factories/sshKeys.js';

/**
 * `handleAuthCreateSessionPublic` is the cross-player ssh-login gate: it routes by
 * DESTINATION PORT behind an AP's public IP. A port the shared GATEWAY itself serves
 * (its seeded `:22`) lands on the gateway, validated against its ESSID-seeded admin
 * password. A NAT-forwarded port lands on the occupant who LEASES the address that
 * forward names — so every occupant of a shared AP can publish a working forward, and
 * two forwards on one gateway reach two different boxes. Anything else is unreachable.
 *
 * A bricked gateway takes the whole public IP dark before any password is checked.
 */

const freshStore: NonceStore = async () => ({ fresh: true });
const TARGET = '203.0.113.7';
const ESSID = 'BEAN-THERE-WIFI';
// 2026-06-19 12:00:00 UTC — the server clock the auth.log line is stamped with.
const FIXED_NOW = Date.UTC(2026, 5, 19, 12, 0, 0);
// The attacker's home public IP, as the server resolves it from their owner key.
// Server-derived; NEVER the client-supplied `source_ip`.
const ATTACKER_PUBLIC_IP = '198.51.100.22';
// A box the attacker holds a session on, and the address the network it sits on
// answers to — the vantage a login launched from that box is traced to.
const PIVOT_MACHINE = 'workstation-p1v0t000';
const PIVOT_ESSID = 'CAFE-DEL-MAR-GUEST';
const PIVOT_PUBLIC_IP = '203.0.113.199';

// Two identities on ONE access point. The gateway's admin password seeds from the
// ESSID alone; each occupant's own accounts seed from that occupant's owner key.
const ALICE = generateIdentity();

/** An identity whose guest password is NOT `password`. Tests below turn on one
 *  occupant's credential being WRONG on the other occupant's box, so Alice and Bob
 *  must differ. The guest pool is eight words wide and these identities are random,
 *  so two independent draws collide about one run in eight — which failed those tests
 *  for a reason they were not testing. Drawing again removes the coincidence without
 *  weakening what they assert. */
const identityWithGuestPasswordOtherThan = (
  password: string,
): ReturnType<typeof generateIdentity> => {
  const candidate = generateIdentity();
  return plaintextFor(workstationGuestHash(candidate.publicKeyHex)) === password
    ? identityWithGuestPasswordOtherThan(password)
    : candidate;
};

const BOB = identityWithGuestPasswordOtherThan(plaintextFor(workstationGuestHash(ALICE.publicKeyHex)));

const AP_GATEWAY_ID = computeApGatewayId(ESSID);
const ALICE_WS = 'workstation-a1b2c3d4';
const BOB_WS = 'workstation-b5c6d7e8';
// Alice holds the LOWER address — she joined first and the allocator offered it. Bob's
// lease is higher, which is exactly the case the old "one host behind the NAT" lookup
// could not reach.
const ALICE_OCTET = 84;
const BOB_OCTET = 112;
const ALICE_LAN_IP = lanAddressFor(ESSID, ALICE_OCTET);
const BOB_LAN_IP = lanAddressFor(ESSID, BOB_OCTET);

const aliceOccupant: NatOccupantRow = {
  owner_key: ALICE.publicKeyHex,
  workstation_machine_id: ALICE_WS,
  workstation_machine_name: 'nebuchadnezzar',
  workstation_username: 'neo',
  workstation_root_hash: md5('toor'),
};
const bobOccupant: NatOccupantRow = {
  owner_key: BOB.publicKeyHex,
  workstation_machine_id: BOB_WS,
  workstation_machine_name: 'logos',
  workstation_username: 'trinity',
  workstation_root_hash: md5('root2'),
};
const BOTH_OCCUPANTS: readonly NatOccupantRow[] = [aliceOccupant, bobOccupant];
const BOTH_LEASES: readonly LanLeaseRow[] = [
  { owner_key: ALICE.publicKeyHex, octet: ALICE_OCTET },
  { owner_key: BOB.publicKeyHex, octet: BOB_OCTET },
];

const REGISTERED: ApNetworkLookup = { router_machine_id: AP_GATEWAY_ID, essid: ESSID };
const ADMIN_PW = plaintextFor(seedApGatewayAdminHash(ESSID));
const ALICE_GUEST_PW = plaintextFor(workstationGuestHash(ALICE.publicKeyHex));
const BOB_GUEST_PW = plaintextFor(workstationGuestHash(BOB.publicKeyHex));

/** A root `nano /etc/iptables/rules.v4` edit on the GATEWAY's journal — the opt-in that
 *  exposes a box behind the NAT. One file, one journal, every occupant's forwards. */
const forwards = (...lines: readonly string[]): OwnerPatchRow => ({
  path: '/etc/iptables/rules.v4',
  content: lines.join('\n'),
  owner: 'root',
  permissions: null,
  node_type: 'file',
  updated_at: '2026-06-17T00:00:00.000Z',
  writer_key: ALICE.publicKeyHex,
});
const forwardTo = (publicPort: number, internalIp: string, internalPort = 22): string =>
  `forward ${publicPort} to ${internalIp}:${internalPort}`;
const aliceForward = forwards(forwardTo(2222, ALICE_LAN_IP));
const bobForward = forwards(forwardTo(3333, BOB_LAN_IP));
const bothForwards = forwards(forwardTo(2222, ALICE_LAN_IP), forwardTo(3333, BOB_LAN_IP));
/** The ftp door published to the world: `2121` on the AP reaches Alice's `:21`. */
const aliceFtpForward = forwards(forwardTo(2121, ALICE_LAN_IP, 21));

/** An occupant started their sshd — the pidfile on that workstation's journal makes
 *  `:22` a live service (a fresh box has an empty `/var/run`, so a forward to it is
 *  dark until). */
const sshdUp: OwnerPatchRow = {
  path: '/var/run/sshd.pid',
  content: 'sshd:port=22',
  owner: 'root',
  permissions: null,
  node_type: 'file',
  updated_at: '2026-06-17T00:00:00.000Z',
  writer_key: ALICE.publicKeyHex,
};

/** An occupant started their vsftpd — the ftp door's half of `sshdUp`. A forward
 *  reaching `:21` is dark until this exists, exactly as an ssh forward is. */
const vsftpdUp: OwnerPatchRow = {
  ...sshdUp,
  path: '/var/run/vsftpd.pid',
  content: 'vsftpd:port=21',
};

/** A root saying in the box's own config that the ftp door lets `anonymous` in. */
const anonymousEnabled: OwnerPatchRow = {
  ...sshdUp,
  path: '/etc/vsftpd.conf',
  content: 'anonymous_enable=YES\n',
};

/** A root `rm /boot/vmlinuz` tombstone — replayed over a machine's seeded base, it
 *  deletes the kernel so `canBoot` reports that box bricked. On the GATEWAY's journal it
 *  takes the whole public IP dark; on an occupant's it darkens only that box. */
const bootTombstone: OwnerPatchRow = {
  path: '/boot/vmlinuz',
  content: null,
  owner: 'root',
  permissions: null,
  node_type: null,
  updated_at: '2026-06-17T00:00:00.000Z',
  writer_key: ALICE.publicKeyHex,
};

type LookupResult = { data: ApNetworkLookup | null; error: unknown };
type PatchesResult = { data: readonly OwnerPatchRow[] | null; error: unknown };
type OccupantsResult = { data: readonly NatOccupantRow[] | null; error: unknown };
type LeasesResult = { data: readonly LanLeaseRow[] | null; error: unknown };
type OwnerKeyResult = { data: { public_ip: string } | null; error: unknown };
type EssidResult = { data: { public_ip: string } | null; error: unknown };

/** Route the per-machine journal read by `machine_id`: the gateway's forward table and
 *  each occupant's running services live on different machines. */
const patchesByMachine =
  (byId: Readonly<Record<string, readonly OwnerPatchRow[]>>) =>
  async ({ machine_id }: { machine_id: string }): Promise<PatchesResult> => ({
    data: byId[machine_id] ?? [],
    error: null,
  });

/** Defaults: the AP is registered with both occupants on it, holding the leases the
 *  allocator issued them; every journal is empty; the insert succeeds; the attacker's
 *  source IP resolves; the target's auth.log starts empty and the append succeeds. */
type AuthOverrides = {
  lookup?: (publicIp: string) => Promise<LookupResult>;
  patches?: (query: { machine_id: string }) => Promise<PatchesResult>;
  listOccupantsByEssid?: (essid: string) => Promise<OccupantsResult>;
  listLeasesByEssid?: (essid: string) => Promise<LeasesResult>;
  insert?: (row: AuthSessionRow) => Promise<{ error: unknown }>;
  now?: () => number;
  appendLog?: AppendLog;
  findHomeNetworkByOwnerKey?: (ownerKey: string) => Promise<OwnerKeyResult>;
  findActiveSession?: FindActiveSession;
  findPublicIpByEssid?: (essid: string) => Promise<EssidResult>;
};

const makeDeps = (over: AuthOverrides = {}) => {
  const findNetworkByPublicIp = vi.fn<(publicIp: string) => Promise<LookupResult>>(
    over.lookup ?? (async () => ({ data: REGISTERED, error: null })),
  );
  const findPatches = vi.fn<(query: { machine_id: string }) => Promise<PatchesResult>>(
    over.patches ?? (async () => ({ data: [], error: null })),
  );
  const listOccupantsByEssid = vi.fn<(essid: string) => Promise<OccupantsResult>>(
    over.listOccupantsByEssid ?? (async () => ({ data: BOTH_OCCUPANTS, error: null })),
  );
  const listLeasesByEssid = vi.fn<(essid: string) => Promise<LeasesResult>>(
    over.listLeasesByEssid ?? (async () => ({ data: BOTH_LEASES, error: null })),
  );
  const insertSession = vi.fn<(row: AuthSessionRow) => Promise<{ error: unknown }>>(
    over.insert ?? (async () => ({ error: null })),
  );
  const appendLog = vi.fn<AppendLog>(
    over.appendLog ?? (async () => ({ error: null })),
  );
  const findHomeNetworkByOwnerKey = vi.fn<(ownerKey: string) => Promise<OwnerKeyResult>>(
    over.findHomeNetworkByOwnerKey ??
      (async () => ({ data: { public_ip: ATTACKER_PUBLIC_IP }, error: null })),
  );
  // The caller stands on their own workstation unless a test says otherwise: no
  // session row, so the vantage falls back to the address they own.
  const findActiveSession = vi.fn<FindActiveSession>(
    over.findActiveSession ?? (async () => ({ data: null, error: null })),
  );
  const findPublicIpByEssid = vi.fn<(essid: string) => Promise<EssidResult>>(
    over.findPublicIpByEssid ?? (async () => ({ data: { public_ip: PIVOT_PUBLIC_IP }, error: null })),
  );
  const deps: AuthCreateSessionPublicDeps = {
    nonceStore: freshStore,
    findNetworkByPublicIp,
    findPatches,
    listOccupantsByEssid,
    listLeasesByEssid,
    insertSession,
    now: over.now ?? (() => FIXED_NOW),
    appendLog,
    findHomeNetworkByOwnerKey,
    findActiveSession,
    findPublicIpByEssid,
  };
  return {
    deps,
    findNetworkByPublicIp,
    findPatches,
    listOccupantsByEssid,
    listLeasesByEssid,
    insertSession,
    appendLog,
    findHomeNetworkByOwnerKey,
    findActiveSession,
    findPublicIpByEssid,
  };
};

const envelope = (id: ReturnType<typeof generateIdentity>, fields: Record<string, unknown>) =>
  signRequest(id, 'authCreateSessionPublic', {
    session_id: 'ssh-root-1',
    target: TARGET,
    parent_session_id: 'seed-session',
    source_ip: '192.168.1.5',
    ...fields,
  });

/** The sshd auth.log line the server is expected to stamp for a cross-player attempt at
 *  `FIXED_NOW`, given the resolved machine's hostname + outcome + user. The source IP
 *  defaults to the attacker's server-derived home public IP. */
const expectedSshdLine = (
  hostname: string,
  outcome: 'success' | 'failure',
  user: string,
  fromIp: string = ATTACKER_PUBLIC_IP,
): string =>
  formatSshdAuthLine({
    outcome,
    user,
    fromIp,
    hostname,
    time: asGameTime(FIXED_NOW),
    pid: derivePid(FIXED_NOW),
  });

describe('handleAuthCreateSessionPublic', () => {
  it("authenticates root against the shared AP gateway (default port 22) and inserts a session on the gateway's machine id", async () => {
    const attacker = generateIdentity();
    const { deps, findNetworkByPublicIp, findPatches, insertSession } = makeDeps();

    const result = await handleAuthCreateSessionPublic(
      envelope(attacker, { username: 'root', password: ADMIN_PW }),
      deps,
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      ok: true,
      userType: 'root',
      machine_id: AP_GATEWAY_ID,
      // The network the box belongs to, which is where a shell on it stands — the client
      // has no other way to learn it.
      essid: ESSID,
    });
    expect(findNetworkByPublicIp).toHaveBeenCalledWith(TARGET);
    // The journal is read off the GATEWAY machine, not any occupant's.
    expect(findPatches).toHaveBeenCalledWith({ machine_id: AP_GATEWAY_ID });
    expect(insertSession).toHaveBeenCalledTimes(1);
    expect(insertSession.mock.calls[0]![0]).toMatchObject({
      session_id: 'ssh-root-1',
      player_key: attacker.publicKeyHex,
      machine_id: AP_GATEWAY_ID,
      credentials: { username: 'root', userType: 'root' },
      parent_session_id: 'seed-session',
      // The address this login's auth.log line names — the server's derivation, never
      // the `source_ip` the client sent — so a reboot ordered from this session later
      // names the same visitor.
      source_ip: ATTACKER_PUBLIC_IP,
      kind: 'ssh',
      essid: ESSID,
    });
  });

  it('rejects a wrong password as invalid_credentials without inserting', async () => {
    const attacker = generateIdentity();
    const { deps, insertSession } = makeDeps();

    const result = await handleAuthCreateSessionPublic(
      envelope(attacker, { username: 'root', password: 'definitely-not-the-pw' }),
      deps,
    );

    expect(result).toEqual({ status: 401, body: { error: 'invalid_credentials' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('rejects a non-root user as invalid_credentials (the gateway is a root-only appliance)', async () => {
    const attacker = generateIdentity();
    const { deps, insertSession } = makeDeps();

    // The gateway has no guest/user account — only root. A correct workstation guest
    // password is meaningless here; `guest` is simply not an account on it.
    const result = await handleAuthCreateSessionPublic(
      envelope(attacker, { username: 'guest', password: ADMIN_PW }),
      deps,
    );

    expect(result).toEqual({ status: 401, body: { error: 'invalid_credentials' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('reports an unforwarded destination port as host_unreachable, before the password is checked and without asking who is on the AP', async () => {
    const attacker = generateIdentity();
    const { deps, findPatches, listOccupantsByEssid, insertSession } = makeDeps();

    // -p 2222 with the opt-in default (no forward configured): the gateway serves no
    // such port. A CORRECT admin password must NOT matter — routing decides first.
    const result = await handleAuthCreateSessionPublic(
      envelope(attacker, { username: 'root', password: ADMIN_PW, port: 2222 }),
      deps,
    );

    expect(result).toEqual({ status: 404, body: { error: 'host_unreachable' } });
    // An unserved port is NOT a forward: the gate short-circuits at routing, without
    // reading any occupant's journal or even enumerating the AP.
    expect(findPatches).toHaveBeenCalledTimes(1);
    expect(listOccupantsByEssid).not.toHaveBeenCalled();
    expect(insertSession).not.toHaveBeenCalled();
  });

  describe('a forward lands on the occupant who leases the address it names', () => {
    it("routes a forwarded port to that occupant's box, validated against ITS passwd", async () => {
      const attacker = generateIdentity();
      const { deps, findPatches, insertSession } = makeDeps({
        patches: patchesByMachine({ [AP_GATEWAY_ID]: [aliceForward], [ALICE_WS]: [sshdUp] }),
      });

      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'guest', password: ALICE_GUEST_PW, port: 2222 }),
        deps,
      );

      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ ok: true, userType: 'guest', machine_id: ALICE_WS });
      // The journal is read off BOTH the gateway (forward table + boot gate) AND the
      // occupant's box (its running services + passwd) — the forward bridges the two.
      expect(findPatches).toHaveBeenCalledWith({ machine_id: AP_GATEWAY_ID });
      expect(findPatches).toHaveBeenCalledWith({ machine_id: ALICE_WS });
      expect(insertSession.mock.calls[0]![0]).toMatchObject({
        machine_id: ALICE_WS,
        credentials: { username: 'guest', userType: 'guest' },
        kind: 'ssh',
        essid: ESSID,
      });
    });

    it('routes a forward published by an occupant who joined LATER than another — the AP has no single host behind its NAT', async () => {
      const attacker = generateIdentity();
      const { deps, insertSession } = makeDeps({
        patches: patchesByMachine({ [AP_GATEWAY_ID]: [bobForward], [BOB_WS]: [sshdUp] }),
      });

      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'guest', password: BOB_GUEST_PW, port: 3333 }),
        deps,
      );

      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ machine_id: BOB_WS });
      expect(insertSession.mock.calls[0]![0]).toMatchObject({ machine_id: BOB_WS });
    });

    it('routes two forwards on ONE gateway to two different boxes, each with its own credentials', async () => {
      const attacker = generateIdentity();
      const patches = patchesByMachine({
        [AP_GATEWAY_ID]: [bothForwards],
        [ALICE_WS]: [sshdUp],
        [BOB_WS]: [sshdUp],
      });

      const onAlice = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'guest', password: ALICE_GUEST_PW, port: 2222 }),
        makeDeps({ patches }).deps,
      );
      const onBob = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'guest', password: BOB_GUEST_PW, port: 3333 }),
        makeDeps({ patches }).deps,
      );

      expect(onAlice.body).toMatchObject({ machine_id: ALICE_WS });
      expect(onBob.body).toMatchObject({ machine_id: BOB_WS });
    });

    it("refuses one occupant's credentials on another occupant's forwarded port", async () => {
      const attacker = generateIdentity();
      const { deps, insertSession } = makeDeps({
        patches: patchesByMachine({
          [AP_GATEWAY_ID]: [bothForwards],
          [ALICE_WS]: [sshdUp],
          [BOB_WS]: [sshdUp],
        }),
      });

      // Bob's guest password against the forward that lands on ALICE's box: the passwd
      // checked is the box the forward reaches, so this is simply a wrong password.
      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'guest', password: BOB_GUEST_PW, port: 2222 }),
        deps,
      );

      expect(result).toEqual({ status: 401, body: { error: 'invalid_credentials' } });
      expect(insertSession).not.toHaveBeenCalled();
    });

    it('reports a forward aimed at an address nobody on the AP leases as host_unreachable', async () => {
      const attacker = generateIdentity();
      const strayForward = forwards(forwardTo(2222, lanAddressFor(ESSID, 251)));
      const { deps, insertSession } = makeDeps({
        patches: patchesByMachine({ [AP_GATEWAY_ID]: [strayForward], [ALICE_WS]: [sshdUp] }),
      });

      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'guest', password: ALICE_GUEST_PW, port: 2222 }),
        deps,
      );

      expect(result).toEqual({ status: 404, body: { error: 'host_unreachable' } });
      expect(insertSession).not.toHaveBeenCalled();
    });

    it('reports a forward aimed at a lease whose holder has left the WiFi as host_unreachable — a lease outlives occupancy, reachability does not', async () => {
      const attacker = generateIdentity();
      const { deps } = makeDeps({
        patches: patchesByMachine({ [AP_GATEWAY_ID]: [bobForward], [BOB_WS]: [sshdUp] }),
        listOccupantsByEssid: async () => ({ data: [aliceOccupant], error: null }),
      });

      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'guest', password: BOB_GUEST_PW, port: 3333 }),
        deps,
      );

      expect(result).toEqual({ status: 404, body: { error: 'host_unreachable' } });
    });

    it('reports a forward aimed at an occupant who holds no lease at all as host_unreachable', async () => {
      const attacker = generateIdentity();
      const { deps } = makeDeps({
        patches: patchesByMachine({ [AP_GATEWAY_ID]: [bobForward], [BOB_WS]: [sshdUp] }),
        listLeasesByEssid: async () => ({
          data: [{ owner_key: ALICE.publicKeyHex, octet: ALICE_OCTET }],
          error: null,
        }),
      });

      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'guest', password: BOB_GUEST_PW, port: 3333 }),
        deps,
      );

      expect(result).toEqual({ status: 404, body: { error: 'host_unreachable' } });
    });

    it('reports a forwarded port as host_unreachable when that box never started sshd, before the password is checked', async () => {
      const attacker = generateIdentity();
      const { deps, insertSession } = makeDeps({
        patches: patchesByMachine({ [AP_GATEWAY_ID]: [aliceForward], [ALICE_WS]: [] }),
      });

      // A CORRECT guest password — liveness must win regardless, proving the routing
      // refuses a dark target before (and independent of) password validation.
      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'guest', password: ALICE_GUEST_PW, port: 2222 }),
        deps,
      );

      expect(result).toEqual({ status: 404, body: { error: 'host_unreachable' } });
      expect(insertSession).not.toHaveBeenCalled();
    });

    it("reports a forwarded port as host_unreachable when the box serves a DIFFERENT port than the forward's internal target", async () => {
      const attacker = generateIdentity();
      // The forward targets `:22`, but sshd is bound to 2222 — the DNAT target port is
      // not listening even though the box has an open port. Liveness must check the
      // forward's specific internal port, not merely "any service is up".
      const sshdOnOtherPort: OwnerPatchRow = { ...sshdUp, content: 'sshd:port=2222' };
      const { deps, insertSession } = makeDeps({
        patches: patchesByMachine({
          [AP_GATEWAY_ID]: [aliceForward],
          [ALICE_WS]: [sshdOnOtherPort],
        }),
      });

      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'guest', password: ALICE_GUEST_PW, port: 2222 }),
        deps,
      );

      expect(result).toEqual({ status: 404, body: { error: 'host_unreachable' } });
      expect(insertSession).not.toHaveBeenCalled();
    });

    it('refuses a forwarded port to a BRICKED box as host_unreachable, even with its sshd up and a correct password', async () => {
      const attacker = generateIdentity();
      const { deps, insertSession } = makeDeps({
        patches: patchesByMachine({
          [AP_GATEWAY_ID]: [aliceForward],
          [ALICE_WS]: [sshdUp, bootTombstone],
        }),
      });

      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'guest', password: ALICE_GUEST_PW, port: 2222 }),
        deps,
      );

      expect(result).toEqual({ status: 404, body: { error: 'host_unreachable' } });
      expect(insertSession).not.toHaveBeenCalled();
    });

    it("reports a server error when the target box's journal lookup fails, without inserting", async () => {
      const attacker = generateIdentity();
      const { deps, insertSession } = makeDeps({
        patches: async ({ machine_id }) =>
          machine_id === ALICE_WS
            ? { data: null, error: new Error('db down') }
            : { data: [aliceForward], error: null },
      });

      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'guest', password: ALICE_GUEST_PW, port: 2222 }),
        deps,
      );

      expect(result).toEqual({ status: 500, body: { error: 'patches_lookup_failed' } });
      expect(insertSession).not.toHaveBeenCalled();
    });

    it('reports a server error when the occupant list lookup fails — never guesses who is behind a forward', async () => {
      const attacker = generateIdentity();
      const { deps, insertSession } = makeDeps({
        patches: patchesByMachine({ [AP_GATEWAY_ID]: [aliceForward], [ALICE_WS]: [sshdUp] }),
        listOccupantsByEssid: async () => ({ data: null, error: new Error('db down') }),
      });

      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'guest', password: ALICE_GUEST_PW, port: 2222 }),
        deps,
      );

      expect(result).toEqual({ status: 500, body: { error: 'occupants_lookup_failed' } });
      expect(insertSession).not.toHaveBeenCalled();
    });

    it('reports a server error when the lease lookup fails — never guesses an address', async () => {
      const attacker = generateIdentity();
      const { deps, insertSession } = makeDeps({
        patches: patchesByMachine({ [AP_GATEWAY_ID]: [aliceForward], [ALICE_WS]: [sshdUp] }),
        listLeasesByEssid: async () => ({ data: null, error: new Error('db down') }),
      });

      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'guest', password: ALICE_GUEST_PW, port: 2222 }),
        deps,
      );

      expect(result).toEqual({ status: 500, body: { error: 'leases_lookup_failed' } });
      expect(insertSession).not.toHaveBeenCalled();
    });
  });

  it('refuses login to a bricked gateway (a /boot tombstone) as host_unreachable, before the password is checked and without inserting', async () => {
    const attacker = generateIdentity();
    const { deps, findPatches, insertSession } = makeDeps({
      patches: async () => ({ data: [bootTombstone], error: null }),
    });

    // A CORRECT admin password — the brick must win regardless, proving the boot check
    // short-circuits before (and independent of) password validation.
    const result = await handleAuthCreateSessionPublic(
      envelope(attacker, { username: 'root', password: ADMIN_PW }),
      deps,
    );

    expect(result).toEqual({ status: 404, body: { error: 'host_unreachable' } });
    expect(findPatches).toHaveBeenCalledWith({ machine_id: AP_GATEWAY_ID });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('reports host_unreachable for an unregistered public IP without inserting or reading the journal', async () => {
    const attacker = generateIdentity();
    const { deps, findPatches, insertSession } = makeDeps({
      lookup: async () => ({ data: null, error: null }),
    });

    const result = await handleAuthCreateSessionPublic(
      envelope(attacker, { username: 'root', password: ADMIN_PW }),
      deps,
    );

    expect(result).toEqual({ status: 404, body: { error: 'host_unreachable' } });
    expect(findPatches).not.toHaveBeenCalled();
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('reports a server error when the network lookup fails', async () => {
    const attacker = generateIdentity();
    const { deps } = makeDeps({ lookup: async () => ({ data: null, error: new Error('db down') }) });

    const result = await handleAuthCreateSessionPublic(
      envelope(attacker, { username: 'root', password: ADMIN_PW }),
      deps,
    );

    expect(result).toEqual({ status: 500, body: { error: 'network_lookup_failed' } });
  });

  it('reports a server error when the boot-state patch lookup fails, without inserting', async () => {
    const attacker = generateIdentity();
    const { deps, insertSession } = makeDeps({
      patches: async () => ({ data: null, error: new Error('db down') }),
    });

    const result = await handleAuthCreateSessionPublic(
      envelope(attacker, { username: 'root', password: ADMIN_PW }),
      deps,
    );

    expect(result).toEqual({ status: 500, body: { error: 'patches_lookup_failed' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('reports a server error when the session insert fails', async () => {
    const attacker = generateIdentity();
    const { deps } = makeDeps({ insert: async () => ({ error: new Error('insert boom') }) });

    const result = await handleAuthCreateSessionPublic(
      envelope(attacker, { username: 'root', password: ADMIN_PW }),
      deps,
    );

    expect(result).toEqual({ status: 500, body: { error: 'insert_failed' } });
  });

  it('rejects an envelope that smuggles a client-supplied player_key without looking up or inserting', async () => {
    const attacker = generateIdentity();
    const { deps, findNetworkByPublicIp, insertSession } = makeDeps();

    const result = await handleAuthCreateSessionPublic(
      envelope(attacker, { username: 'root', password: ADMIN_PW, player_key: 'attacker' }),
      deps,
    );

    expect(result.status).toBe(400);
    expect(findNetworkByPublicIp).not.toHaveBeenCalled();
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('rejects a tampered envelope without inserting', async () => {
    const attacker = generateIdentity();
    const { deps, insertSession } = makeDeps();
    const signed = envelope(attacker, { username: 'root', password: ADMIN_PW });
    const tampered = { ...signed, payload: `${signed.payload} ` };

    const result = await handleAuthCreateSessionPublic(tampered, deps);

    expect(result).toEqual({ status: 401, body: { error: 'signature_invalid' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('rejects an envelope missing the target without inserting', async () => {
    const attacker = generateIdentity();
    const { deps, insertSession } = makeDeps();

    const result = await handleAuthCreateSessionPublic(
      signRequest(attacker, 'authCreateSessionPublic', {
        session_id: 'ssh-root-1',
        username: 'root',
        password: ADMIN_PW,
      }),
      deps,
    );

    expect(result.status).toBe(400);
    expect(insertSession).not.toHaveBeenCalled();
  });

  // A reachable cross-player ssh attempt leaves a truthful auth.log trace on the shared
  // record of the machine it reached. The keystone: the line is NOT written under the
  // attacker's key — the system owns its logs, so every attacker's line accretes into
  // ONE row instead of colliding under the last-write-wins fold; the attacker's identity
  // lives in the line content (source IP). A gateway-served port logs on the GATEWAY
  // record (its ESSID-seeded hostname); a forwarded port logs on the machine the forward
  // reached (its machine name). Every 404 host_unreachable logs nothing.
  describe('a key login', () => {
    const trusting = (publicKey: string) => async () => ({
      data: authorizedKeysRows({ home: '/root', lines: [publicKey] }),
      error: null,
    });

    it("opens the gateway on a key root's authorized_keys lists, and the line names the key", async () => {
      const attacker = generateIdentity();
      const key = testKeyPair();
      const { deps, insertSession, appendLog } = makeDeps({ patches: trusting(key.publicKey) });

      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'root', private_key: key.privateKey }),
        deps,
      );

      expect(result.status).toBe(200);
      expect(insertSession.mock.calls[0]![0].credentials).toEqual({
        username: 'root',
        userType: 'root',
      });
      expect(appendLog.mock.calls[0]![0].text).toBe(
        `${formatSshdAuthLine({
          outcome: 'success',
          user: 'root',
          fromIp: ATTACKER_PUBLIC_IP,
          hostname: seedApGatewayHostname(ESSID),
          time: asGameTime(FIXED_NOW),
          pid: derivePid(FIXED_NOW),
          keyFingerprint: key.fingerprint,
        })}\n`,
      );
    });

    it('refuses a key nobody listed, and the gateway keeps no line of it', async () => {
      const attacker = generateIdentity();
      const { deps, insertSession, appendLog } = makeDeps({
        patches: trusting(testKeyPair(1).publicKey),
      });

      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'root', private_key: testKeyPair(2).privateKey }),
        deps,
      );

      expect(result).toEqual({ status: 401, body: { error: 'invalid_credentials' } });
      expect(insertSession).not.toHaveBeenCalled();
      expect(appendLog).not.toHaveBeenCalled();
    });

    it('refuses a file that is no key, and the gateway keeps no line of it', async () => {
      const attacker = generateIdentity();
      const { deps, insertSession, appendLog } = makeDeps({
        patches: trusting(testKeyPair(1).publicKey),
      });

      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'root', private_key: 'not a key at all\n' }),
        deps,
      );

      expect(result).toEqual({ status: 401, body: { error: 'invalid_credentials' } });
      expect(insertSession).not.toHaveBeenCalled();
      expect(appendLog).not.toHaveBeenCalled();
    });
  });

  describe('cross-player connection trace', () => {
    it("appends ONE auth.log 'Accepted' line on the GATEWAY record for a :22 login", async () => {
      const attacker = generateIdentity();
      const { deps, appendLog } = makeDeps();

      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'root', password: ADMIN_PW }),
        deps,
      );

      expect(result.status).toBe(200);
      expect(appendLog).toHaveBeenCalledTimes(1);
      expect(appendLog.mock.calls[0]![0]).toEqual({
        writer_key: apGatewayLogWriterKey(ESSID),
        machine_id: AP_GATEWAY_ID,
        path: AUTH_LOG_PATH,
        text: `${expectedSshdLine(seedApGatewayHostname(ESSID), 'success', 'root')}\n`,
        owner: AUTH_LOG_OWNER,
        permissions: AUTH_LOG_PERMISSIONS,
      });
      // The provenance is never the attacker — the keystone.
      expect(appendLog.mock.calls[0]![0].writer_key).not.toBe(attacker.publicKeyHex);
    });

    it("logs a forwarded login on the record of the box it REACHED, under that occupant's key", async () => {
      const attacker = generateIdentity();
      const { deps, appendLog } = makeDeps({
        patches: patchesByMachine({ [AP_GATEWAY_ID]: [bobForward], [BOB_WS]: [sshdUp] }),
      });

      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'guest', password: BOB_GUEST_PW, port: 3333 }),
        deps,
      );

      expect(result.status).toBe(200);
      expect(appendLog).toHaveBeenCalledTimes(1);
      expect(appendLog.mock.calls[0]![0]).toMatchObject({
        writer_key: BOB.publicKeyHex,
        machine_id: BOB_WS,
        path: AUTH_LOG_PATH,
        text: `${expectedSshdLine(bobOccupant.workstation_machine_name, 'success', 'guest')}\n`,
      });
    });

    it('appends a "Failed password" line on a wrong password and still returns 401 without inserting', async () => {
      const attacker = generateIdentity();
      const { deps, appendLog, insertSession } = makeDeps();

      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'root', password: 'definitely-not-the-pw' }),
        deps,
      );

      expect(result).toEqual({ status: 401, body: { error: 'invalid_credentials' } });
      expect(insertSession).not.toHaveBeenCalled();
      expect(appendLog.mock.calls[0]![0].text).toBe(
        `${expectedSshdLine(seedApGatewayHostname(ESSID), 'failure', 'root')}\n`,
      );
    });

    it("uses the attacker's OCCUPANT public IP as the source, ignoring the client source_ip", async () => {
      const attacker = generateIdentity();
      const { deps, appendLog, findHomeNetworkByOwnerKey } = makeDeps();

      await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'root', password: ADMIN_PW, source_ip: '10.0.0.66' }),
        deps,
      );

      // The lookup is keyed by the ATTACKER's verified key, not any occupant.
      expect(findHomeNetworkByOwnerKey).toHaveBeenCalledWith(attacker.publicKeyHex);
      const content = appendLog.mock.calls[0]![0].text;
      expect(content).toContain(`from ${ATTACKER_PUBLIC_IP}`);
      expect(content).not.toContain('10.0.0.66');
    });

    it("falls back to 'unknown' source when the attacker has no home network, still logging and authenticating", async () => {
      const attacker = generateIdentity();
      const { deps, appendLog } = makeDeps({
        findHomeNetworkByOwnerKey: async () => ({ data: null, error: null }),
      });

      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'root', password: ADMIN_PW }),
        deps,
      );

      expect(result.status).toBe(200);
      expect(appendLog.mock.calls[0]![0].text).toBe(
        `${expectedSshdLine(seedApGatewayHostname(ESSID), 'success', 'root', 'unknown')}\n`,
      );
    });

    it("keeps the trace on an AP nobody has ever leased an address on, in the network's own row", async () => {
      const attacker = generateIdentity();
      const { deps, appendLog } = makeDeps({
        listLeasesByEssid: async () => ({ data: [], error: null }),
      });

      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'root', password: ADMIN_PW }),
        deps,
      );

      expect(result.status).toBe(200);
      expect(appendLog).toHaveBeenCalledTimes(1);
      expect(appendLog.mock.calls[0]![0]).toMatchObject({
        writer_key: apGatewayLogWriterKey(ESSID),
        machine_id: AP_GATEWAY_ID,
        path: AUTH_LOG_PATH,
      });
    });

    it('writes no auth.log line for an unregistered public IP (404, nothing to log on)', async () => {
      const attacker = generateIdentity();
      const { deps, appendLog } = makeDeps({ lookup: async () => ({ data: null, error: null }) });

      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'root', password: ADMIN_PW }),
        deps,
      );

      expect(result.status).toBe(404);
      expect(appendLog).not.toHaveBeenCalled();
    });

    it('writes no auth.log line for a bricked gateway (whole public IP dark)', async () => {
      const attacker = generateIdentity();
      const { deps, appendLog } = makeDeps({
        patches: async () => ({ data: [bootTombstone], error: null }),
      });

      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'root', password: ADMIN_PW }),
        deps,
      );

      expect(result.status).toBe(404);
      expect(appendLog).not.toHaveBeenCalled();
    });

    it('writes no auth.log line for an unforwarded destination port (404 before any log)', async () => {
      const attacker = generateIdentity();
      const { deps, appendLog } = makeDeps();

      // -p 2222 with the opt-in default (no forward): the gateway serves no such port.
      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'root', password: ADMIN_PW, port: 2222 }),
        deps,
      );

      expect(result.status).toBe(404);
      expect(appendLog).not.toHaveBeenCalled();
    });

    it('stamps the network the attacker is STANDING on, not the one they own', async () => {
      const attacker = generateIdentity();
      const { deps, appendLog, findActiveSession, findPublicIpByEssid } = makeDeps({
        findActiveSession: async () => ({
          data: { username: 'root', userType: 'root', essid: PIVOT_ESSID },
          error: null,
        }),
      });

      await handleAuthCreateSessionPublic(
        envelope(attacker, {
          username: 'root',
          password: ADMIN_PW,
          caller_machine_id: PIVOT_MACHINE,
        }),
        deps,
      );

      // The box they launched from is what the target actually saw. Reading the ESSID
      // off the session row rather than the request is what makes it evidence: it was
      // stamped server-side when the hop was made.
      expect(findActiveSession).toHaveBeenCalledWith({
        player_key: attacker.publicKeyHex,
        machine_id: PIVOT_MACHINE,
      });
      expect(findPublicIpByEssid).toHaveBeenCalledWith(PIVOT_ESSID);
      expect(appendLog.mock.calls[0]![0].text).toContain(`from ${PIVOT_PUBLIC_IP}`);
    });

    it('stores the hop address the line names on the session it opens', async () => {
      const attacker = generateIdentity();
      const { deps, insertSession } = makeDeps({
        findActiveSession: async () => ({
          data: { username: 'root', userType: 'root', essid: PIVOT_ESSID },
          error: null,
        }),
      });

      await handleAuthCreateSessionPublic(
        envelope(attacker, {
          username: 'root',
          password: ADMIN_PW,
          caller_machine_id: PIVOT_MACHINE,
        }),
        deps,
      );

      expect(insertSession.mock.calls[0]![0].source_ip).toBe(PIVOT_PUBLIC_IP);
    });

    it('uses the address the caller OWNS when the box they name is their own workstation', async () => {
      const attacker = generateIdentity();
      const { deps, appendLog, findPublicIpByEssid } = makeDeps();

      await handleAuthCreateSessionPublic(
        envelope(attacker, {
          username: 'root',
          password: ADMIN_PW,
          caller_machine_id: computeWorkstationId('skylab', attacker.publicKeyHex),
        }),
        deps,
      );

      // Attacking from home is the ordinary case, and it holds no session row — the
      // own-box L1 bypass hands one back as null. There is no network to stand on, so
      // the vantage is the one they own.
      expect(findPublicIpByEssid).not.toHaveBeenCalled();
      expect(appendLog.mock.calls[0]![0].text).toContain(`from ${ATTACKER_PUBLIC_IP}`);
    });

    it('refuses a caller claiming to stand on a box they hold no session on', async () => {
      const attacker = generateIdentity();
      const { deps, appendLog, insertSession } = makeDeps();

      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, {
          username: 'root',
          password: ADMIN_PW,
          caller_machine_id: 'workstation-not-theirs',
        }),
        deps,
      );

      // Unchecked, an attacker names any box and writes the attack up as its network —
      // the exact frame-somebody-else the server-derived address exists to prevent.
      expect(result).toEqual({ status: 403, body: { error: 'no_session' } });
      expect(insertSession).not.toHaveBeenCalled();
      expect(appendLog).not.toHaveBeenCalled();
    });

    it('returns the auth result even when the log write throws (best-effort logging)', async () => {
      const attacker = generateIdentity();
      const { deps, insertSession } = makeDeps({
        appendLog: async () => {
          throw new Error('write blew up');
        },
      });

      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'root', password: ADMIN_PW }),
        deps,
      );

      expect(result).toEqual({
        status: 200,
        body: { ok: true, userType: 'root', machine_id: AP_GATEWAY_ID, essid: ESSID },
      });
      expect(insertSession).toHaveBeenCalledTimes(1);
    });
  });

  /**
   * The second door, reached the same way as the first. A forward publishes a box's
   * vsftpd to the world; the login is checked against the SAME `/etc/passwd` an ssh
   * login is checked against, and the session lands on the SAME machine id — the door
   * adds no authorization dimension, it only changes which log the visit is written in.
   */
  describe('the ftp door, reached from across the network', () => {
    const ftpEnvelope = (id: ReturnType<typeof generateIdentity>, fields: Record<string, unknown>) =>
      envelope(id, { session_id: 'ftp-guest-1', kind: 'ftp', ...fields });

    it('authenticates through a forward onto the box vsftpd and lands an ftp session on it', async () => {
      const attacker = generateIdentity();
      const { deps, insertSession } = makeDeps({
        patches: patchesByMachine({ [AP_GATEWAY_ID]: [aliceFtpForward], [ALICE_WS]: [vsftpdUp] }),
      });

      const result = await handleAuthCreateSessionPublic(
        ftpEnvelope(attacker, { username: 'guest', password: ALICE_GUEST_PW, port: 2121 }),
        deps,
      );

      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ ok: true, userType: 'guest', machine_id: ALICE_WS });
      // `kind` is what a refresh filters on and what the ftp prompt is rehydrated from,
      // so a door recorded as the wrong one comes back as the wrong one.
      expect(insertSession.mock.calls[0]![0]).toMatchObject({
        machine_id: ALICE_WS,
        credentials: { username: 'guest', userType: 'guest' },
        kind: 'ftp',
        essid: ESSID,
      });
    });

    it("writes the arrival and the login into the box's OWN vsftpd.log, under its owner key", async () => {
      const attacker = generateIdentity();
      const { deps, appendLog } = makeDeps({
        patches: patchesByMachine({ [AP_GATEWAY_ID]: [aliceFtpForward], [ALICE_WS]: [vsftpdUp] }),
      });

      await handleAuthCreateSessionPublic(
        ftpEnvelope(attacker, { username: 'guest', password: ALICE_GUEST_PW, port: 2121 }),
        deps,
      );

      // vsftpd records reaching the door separately from getting through it, and both
      // land in one append — they are one event to the box.
      const record = {
        fromIp: ATTACKER_PUBLIC_IP,
        hostname: aliceOccupant.workstation_machine_name,
        time: asGameTime(FIXED_NOW),
        pid: derivePid(FIXED_NOW),
      };
      expect(appendLog.mock.calls[0]![0]).toEqual({
        writer_key: ALICE.publicKeyHex,
        machine_id: ALICE_WS,
        path: VSFTPD_LOG_PATH,
        text: `${formatVsftpdConnectLine(record)}\n${formatVsftpdLoginLine({ ...record, outcome: 'success', user: 'guest' })}\n`,
        owner: VSFTPD_LOG_OWNER,
        permissions: VSFTPD_LOG_PERMISSIONS,
      });
    });

    it('lets anonymous in at guest tier on a box whose config says so, and logs the visit', async () => {
      const attacker = generateIdentity();
      const { deps, appendLog, insertSession } = makeDeps({
        patches: patchesByMachine({
          [AP_GATEWAY_ID]: [aliceFtpForward],
          [ALICE_WS]: [vsftpdUp, anonymousEnabled],
        }),
      });

      const result = await handleAuthCreateSessionPublic(
        ftpEnvelope(attacker, { username: 'anonymous', password: 'anything', port: 2121 }),
        deps,
      );

      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ userType: 'guest', machine_id: ALICE_WS });
      expect(insertSession.mock.calls[0]![0]).toMatchObject({
        kind: 'ftp',
        credentials: { username: 'anonymous', userType: 'guest' },
      });
      expect(appendLog.mock.calls[0]![0].text).toContain('[anonymous] OK LOGIN');
    });

    it('refuses anonymous on a box whose config says nothing, as a failed login', async () => {
      const attacker = generateIdentity();
      const { deps, appendLog, insertSession } = makeDeps({
        patches: patchesByMachine({ [AP_GATEWAY_ID]: [aliceFtpForward], [ALICE_WS]: [vsftpdUp] }),
      });

      const result = await handleAuthCreateSessionPublic(
        ftpEnvelope(attacker, { username: 'anonymous', password: 'anything', port: 2121 }),
        deps,
      );

      expect(result.status).toBe(401);
      expect(insertSession).not.toHaveBeenCalled();
      expect(appendLog.mock.calls[0]![0].text).toContain('[anonymous] FAIL LOGIN');
    });

    it('refuses anonymous once a root has set the config back to NO', async () => {
      const attacker = generateIdentity();
      const { deps, insertSession } = makeDeps({
        patches: patchesByMachine({
          [AP_GATEWAY_ID]: [aliceFtpForward],
          [ALICE_WS]: [vsftpdUp, { ...anonymousEnabled, content: 'anonymous_enable=NO\n' }],
        }),
      });

      const result = await handleAuthCreateSessionPublic(
        ftpEnvelope(attacker, { username: 'anonymous', password: 'anything', port: 2121 }),
        deps,
      );

      expect(result.status).toBe(401);
      expect(insertSession).not.toHaveBeenCalled();
    });

    it('is no ssh login, whatever the config says', async () => {
      const attacker = generateIdentity();
      const { deps, insertSession } = makeDeps({
        patches: patchesByMachine({
          [AP_GATEWAY_ID]: [aliceForward],
          [ALICE_WS]: [sshdUp, anonymousEnabled],
        }),
      });

      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, {
          session_id: 'ssh-anon-1',
          username: 'anonymous',
          password: 'anything',
          port: 2222,
        }),
        deps,
      );

      expect(result.status).toBe(401);
      expect(insertSession).not.toHaveBeenCalled();
    });

    it('records a refused ftp login as FAIL in the same file, and inserts nothing', async () => {
      const attacker = generateIdentity();
      const { deps, appendLog, insertSession } = makeDeps({
        patches: patchesByMachine({ [AP_GATEWAY_ID]: [aliceFtpForward], [ALICE_WS]: [vsftpdUp] }),
      });

      const result = await handleAuthCreateSessionPublic(
        ftpEnvelope(attacker, { username: 'guest', password: BOB_GUEST_PW, port: 2121 }),
        deps,
      );

      expect(result).toEqual({ status: 401, body: { error: 'invalid_credentials' } });
      expect(insertSession).not.toHaveBeenCalled();
      expect(appendLog.mock.calls[0]![0].text).toContain('FAIL LOGIN');
    });

    it('refuses an ftp login on a forward whose far side is sshd, and records nothing', async () => {
      const attacker = generateIdentity();
      const { deps, appendLog, insertSession } = makeDeps({
        patches: patchesByMachine({ [AP_GATEWAY_ID]: [aliceForward], [ALICE_WS]: [sshdUp] }),
      });

      // A CORRECT password: the door decides first. Without this a forward to one
      // daemon is a door to every daemon — you would `ftp` into a box running sshd.
      const result = await handleAuthCreateSessionPublic(
        ftpEnvelope(attacker, { username: 'guest', password: ALICE_GUEST_PW, port: 2222 }),
        deps,
      );

      expect(result).toEqual({ status: 404, body: { error: 'service_not_running' } });
      expect(insertSession).not.toHaveBeenCalled();
      expect(appendLog).not.toHaveBeenCalled();
    });

    it('refuses an ftp login on a forward that reaches the box sshd, even though the box also runs vsftpd', async () => {
      const attacker = generateIdentity();
      const { deps, insertSession, appendLog } = makeDeps({
        // Both daemons up, and the forward names :22. The door is decided by the port
        // the request REACHED, not by what the box happens to be running.
        patches: patchesByMachine({
          [AP_GATEWAY_ID]: [aliceForward],
          [ALICE_WS]: [sshdUp, vsftpdUp],
        }),
      });

      const result = await handleAuthCreateSessionPublic(
        ftpEnvelope(attacker, { username: 'guest', password: ALICE_GUEST_PW, port: 2222 }),
        deps,
      );

      expect(result).toEqual({ status: 404, body: { error: 'service_not_running' } });
      expect(insertSession).not.toHaveBeenCalled();
      expect(appendLog).not.toHaveBeenCalled();
    });

    it('refuses an ssh login on a forward whose far side is vsftpd', async () => {
      const attacker = generateIdentity();
      const { deps, insertSession } = makeDeps({
        patches: patchesByMachine({ [AP_GATEWAY_ID]: [aliceFtpForward], [ALICE_WS]: [vsftpdUp] }),
      });

      // The other half of the same rule: the box is up and the port is forwarded, but
      // what answers on it is not sshd.
      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'guest', password: ALICE_GUEST_PW, port: 2121 }),
        deps,
      );

      expect(result).toEqual({ status: 404, body: { error: 'service_not_running' } });
      expect(insertSession).not.toHaveBeenCalled();
    });

    it('leaves the ssh door open on a box that runs BOTH daemons', async () => {
      const attacker = generateIdentity();
      const { deps, insertSession } = makeDeps({
        patches: patchesByMachine({
          [AP_GATEWAY_ID]: [aliceForward],
          [ALICE_WS]: [sshdUp, vsftpdUp],
        }),
      });

      // The port check asks whether the reached port is served by THIS door — not
      // whether every daemon on the box is that door. Running ftp must not close ssh.
      const result = await handleAuthCreateSessionPublic(
        envelope(attacker, { username: 'guest', password: ALICE_GUEST_PW, port: 2222 }),
        deps,
      );

      expect(result.status).toBe(200);
      expect(insertSession.mock.calls[0]![0]).toMatchObject({ machine_id: ALICE_WS, kind: 'ssh' });
    });

    it('gives an ftp login the tier its credential carries, exactly as on the LAN', async () => {
      const attacker = generateIdentity();
      const { deps, insertSession } = makeDeps({
        patches: patchesByMachine({ [AP_GATEWAY_ID]: [aliceFtpForward], [ALICE_WS]: [vsftpdUp] }),
      });

      const result = await handleAuthCreateSessionPublic(
        ftpEnvelope(attacker, { username: 'root', password: 'toor', port: 2121 }),
        deps,
      );

      // The occupant row's root hash IS `toor` — the tier comes off the box's own
      // passwd, not off which door was knocked on.
      expect(result.body).toMatchObject({ userType: 'root' });
      expect(insertSession.mock.calls[0]![0]).toMatchObject({
        credentials: { username: 'root', userType: 'root' },
        kind: 'ftp',
      });
    });
  });
});

describe('a backdoor reached across the network', () => {
  const BACKDOOR_PORT = 4444;
  const FORWARDED = 4444;

  /** Alice left a listener on her own workstation, and forwarded the port to it. */
  const listenerUp = (content: string): OwnerPatchRow => ({
    ...sshdUp,
    path: `/var/run/nc-${BACKDOOR_PORT}.pid`,
    content,
  });

  const plantedByMallory = listenerUp(
    formatListenerContent({ port: BACKDOOR_PORT, user: 'mallory', userType: 'user' }),
  );

  const backdoorForward = forwards(forwardTo(FORWARDED, ALICE_LAN_IP, BACKDOOR_PORT));

  const knock = (over: Record<string, unknown> = {}) =>
    envelope(BOB, {
      session_id: 'nc-1',
      target: TARGET,
      port: FORWARDED,
      kind: 'nc',
      ...over,
    });

  it('lands a session on the occupant’s box as whoever planted the listener', async () => {
    const { deps, insertSession } = makeDeps({
      patches: patchesByMachine({
        [AP_GATEWAY_ID]: [backdoorForward],
        [ALICE_WS]: [plantedByMallory],
      }),
    });

    const result = await handleAuthCreateSessionPublic(knock(), deps);

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ machine_id: ALICE_WS, essid: ESSID });
    expect(insertSession).toHaveBeenCalledWith(
      expect.objectContaining({
        machine_id: ALICE_WS,
        credentials: { username: 'mallory', userType: 'user' },
        kind: 'nc',
      }),
    );
  });

  it('writes no line on the box it just let a stranger into', async () => {
    const { deps, appendLog } = makeDeps({
      patches: patchesByMachine({
        [AP_GATEWAY_ID]: [backdoorForward],
        [ALICE_WS]: [plantedByMallory],
      }),
    });

    await handleAuthCreateSessionPublic(knock(), deps);

    expect(appendLog).not.toHaveBeenCalled();
  });

  // Nothing is logged on the way in, but the session still came from somewhere: a
  // reboot ordered from it later is its own act, and names this address.
  it('stores where the knock came from on the session, though it logs nothing', async () => {
    const { deps, insertSession } = makeDeps({
      patches: patchesByMachine({
        [AP_GATEWAY_ID]: [backdoorForward],
        [ALICE_WS]: [plantedByMallory],
      }),
    });

    await handleAuthCreateSessionPublic(knock(), deps);

    expect(insertSession.mock.calls[0]![0].source_ip).toBe(ATTACKER_PUBLIC_IP);
  });

  // The shared resolver refuses a forward whose internal port nothing is serving
  // before this handler ever sees it — so the refusal is `host_unreachable`, not a
  // door-specific one. Worth pinning: it means a listener counts as "serving" to the
  // routing layer exactly as a daemon does, which is what makes a forwarded backdoor
  // reachable at all.
  it('reaches nothing when the forward lands on a port no listener holds', async () => {
    const { deps, insertSession } = makeDeps({
      patches: patchesByMachine({
        [AP_GATEWAY_ID]: [forwards(forwardTo(FORWARDED, ALICE_LAN_IP, 9999))],
        [ALICE_WS]: [plantedByMallory],
      }),
    });

    const result = await handleAuthCreateSessionPublic(knock(), deps);

    expect(result).toEqual({ status: 404, body: { error: 'host_unreachable' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('knocks on the INTERNAL port the forward names, not the public one it was reached at', async () => {
    // Every other test here forwards 4444 to 4444, so a gate that asked about the
    // PUBLIC port would pass all of them. Split the two numbers and the plumbing has
    // to be real: the listener holds 4444 inside, and the outside world reaches it at
    // 31337. A gate reading the wrong end finds no door and refuses.
    const PUBLIC_PORT = 31337;
    const { deps, insertSession } = makeDeps({
      patches: patchesByMachine({
        [AP_GATEWAY_ID]: [forwards(forwardTo(PUBLIC_PORT, ALICE_LAN_IP, BACKDOOR_PORT))],
        [ALICE_WS]: [plantedByMallory],
      }),
    });

    const result = await handleAuthCreateSessionPublic(knock({ port: PUBLIC_PORT }), deps);

    expect(result.status).toBe(200);
    expect(insertSession).toHaveBeenCalledWith(
      expect.objectContaining({ machine_id: ALICE_WS, kind: 'nc' }),
    );
  });

  it('opens one left on the GATEWAY itself, reached at the public IP with no forward', async () => {
    // The AP gateway answers on the public IP directly, so a listener planted there
    // is published to the internet the moment it exists — no NAT table entry, no
    // occupant, nothing for the AP's owners to notice missing. It is also the only
    // backdoor an intruder can expose before the CVE phase gives them root on
    // somebody's workstation, since the gateway is the box the crack phase targets.
    const GATEWAY_PORT = 31337;
    const onGateway: OwnerPatchRow = {
      ...plantedByMallory,
      path: `/var/run/nc-${GATEWAY_PORT}.pid`,
      content: formatListenerContent({
        port: GATEWAY_PORT,
        user: 'mallory',
        userType: 'root',
      }),
    };
    const { deps, insertSession } = makeDeps({
      patches: patchesByMachine({ [AP_GATEWAY_ID]: [onGateway] }),
    });

    const result = await handleAuthCreateSessionPublic(knock({ port: GATEWAY_PORT }), deps);

    expect(result.status).toBe(200);
    expect(insertSession).toHaveBeenCalledWith(
      expect.objectContaining({
        machine_id: AP_GATEWAY_ID,
        credentials: { username: 'mallory', userType: 'root' },
        kind: 'nc',
      }),
    );
  });

  it('reaches nothing when the forward points at an NPC rather than an occupant', async () => {
    // The world now leaves backdoors on NPC boxes, so forwarding one is the first
    // thing a player will try. It cannot work: a forward is resolved against the
    // occupants of the AP, and an NPC leases nothing. Their doors are an own-LAN
    // find, and this is the line between the two.
    const { deps, insertSession } = makeDeps({
      patches: patchesByMachine({
        [AP_GATEWAY_ID]: [forwards(forwardTo(FORWARDED, lanAddressFor(ESSID, 251), BACKDOOR_PORT))],
        [ALICE_WS]: [plantedByMallory],
      }),
    });

    const result = await handleAuthCreateSessionPublic(knock(), deps);

    expect(result).toEqual({ status: 404, body: { error: 'host_unreachable' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('is not an ssh door — a forward to a listener refuses a password login', async () => {
    const { deps, insertSession } = makeDeps({
      patches: patchesByMachine({
        [AP_GATEWAY_ID]: [backdoorForward],
        [ALICE_WS]: [plantedByMallory],
      }),
    });

    const result = await handleAuthCreateSessionPublic(
      knock({ kind: 'ssh', username: 'guest', password: ALICE_GUEST_PW }),
      deps,
    );

    expect(result).toEqual({ status: 404, body: { error: 'service_not_running' } });
    expect(insertSession).not.toHaveBeenCalled();
  });
});
