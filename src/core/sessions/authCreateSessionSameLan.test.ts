import { describe, expect, it, vi } from 'vitest';
import {
  handleAuthCreateSessionSameLan,
  type AuthCreateSessionSameLanDeps,
  type OccupantConnectRow,
} from './authCreateSessionSameLan.js';
import type { AuthSessionRow } from './authCreateSession.js';
import type { CallerVantageDeps, HomeVantage } from './callerVantage.js';
import { generateHomeLan } from '../generation/generateHomeLan.js';
import { machineIdForLanHost } from '../generation/lanTopology.js';
import { computeWorkstationId } from '../identity/workstation.js';
import { md5 } from '../generation/md5.js';
import { workstationGuestHash } from '../generation/workstationFs.js';
import { signRequest } from '../signedRequest/sign.js';
import { generateIdentity } from '../identity/identity.js';
import { assignHomeNetwork } from '../network/homeNetwork.js';
import { lanAddressFor, type LanLeaseRow } from '../network/lanAddress.js';
import type { OwnerPatchRow } from '../network/materializeWorkstationFs.js';
import { formatSshdAuthLine, AUTH_LOG_PERMISSIONS } from '../logging/authLog.js';
import {
  VSFTPD_LOG_PATH,
  formatVsftpdConnectLine,
  formatVsftpdLoginLine,
} from '../logging/vsftpdLog.js';
import { derivePid } from '../logging/syslog.js';
import { formatListenerContent } from '../services/pidfile.js';
import { asGameTime } from '../types.js';
import type { AppendLog } from '../patches/appendMachineLog.js';
import type { NonceStore } from '../signedRequest/nonceStore.js';
import { plaintextFor } from '../../test/passwords.js';
import { authorizedKeysRows, testKeyPair } from '../../test/factories/sshKeys.js';

/**
 * `handleAuthCreateSessionSameLan` is the same-WiFi LAN connect front door. A fellow
 * occupant B's `ssh <user>@<A's LAN IP>` reaches A directly over the shared LAN — no
 * router, no NAT, no forward. The server places B (at home, or on a box B holds a shell
 * on), refuses B unless that puts B on the ESSID, matches the target LAN IP to A's
 * occupancy row, materializes A's
 * REAL workstation (base + journal), refuses a dark or non-listening box, and validates
 * the typed password against A's own `/etc/passwd` before landing a session on A's
 * workstation id. Unknown user and wrong password collapse to one 401.
 */

const freshStore: NonceStore = async () => ({ fresh: true });

// B is the connecting occupant (a FIXED identity so its key sits in the occupancy
// rows); A is the target whose box B reaches.
const BOB = generateIdentity();
const ALICE = generateIdentity();

const ESSID = 'BEAN-THERE-WIFI';
const A_WS_ID = 'workstation-skylab01';
const A_WS_NAME = 'skylab';
const B_WS_ID = 'workstation-neb01';
const A_ROOT_HASH = md5('toor');

// A fixed server clock so the stamped auth.log line is deterministic in assertions.
const FIXED_NOW = 1_750_000_000_000;

// The addresses the pure derivation OFFERS each occupant. The lease is seeded from it,
// so where nothing collided these are also the leased addresses — the default fixtures
// below lease exactly these, which is why an uncollided occupant is never relocated.
const A_LAN_IP = assignHomeNetwork(ALICE.publicKeyHex, ESSID).localIp;
const B_LAN_IP = assignHomeNetwork(BOB.publicKeyHex, ESSID).localIp;

const SUBNET = A_LAN_IP.split('.').slice(0, 3).join('.');
const octetOf = (ip: string): number => Number(ip.split('.')[3]);
const addressAt = (octet: number): string => `${SUBNET}.${octet}`;

/** Leases as the allocator seeds them: the octet the derivation offered. */
const derivedLeases = (rows: readonly OccupantConnectRow[]): readonly LanLeaseRow[] =>
  rows.map((row) => ({
    owner_key: row.owner_key,
    octet: octetOf(assignHomeNetwork(row.owner_key, ESSID).localIp),
  }));

/** Two octets neither occupant's derivation offered — what a REDRAW lands on when the
 *  offered octet is already held by another occupant of the ESSID. Chosen against the
 *  live derivations so the "leased ≠ derived" contrast can't collapse by coincidence. */
const REDRAWN_OCTETS = [2, 3, 4, 5].filter(
  (octet) => octet !== octetOf(A_LAN_IP) && octet !== octetOf(B_LAN_IP),
);
const A_REDRAWN_OCTET = REDRAWN_OCTETS[0]!;
const B_REDRAWN_OCTET = REDRAWN_OCTETS[1]!;
// A representative home/WAN public IP that must NEVER surface in a same-LAN trace: a LAN
// connect is sourced from the occupant's LAN IP, never any public address.
const B_HOME_PUBLIC_IP = '198.51.100.50';
// A's deterministic weak guest password — the credential B types to land a guest shell.
const GUEST_PW = plaintextFor(workstationGuestHash(ALICE.publicKeyHex));

const A_ROW: OccupantConnectRow = {
  owner_key: ALICE.publicKeyHex,
  workstation_machine_id: A_WS_ID,
  workstation_machine_name: A_WS_NAME,
  workstation_username: 'neo',
  workstation_root_hash: A_ROOT_HASH,
};
const B_ROW: OccupantConnectRow = {
  owner_key: BOB.publicKeyHex,
  workstation_machine_id: B_WS_ID,
  workstation_machine_name: 'neb',
  workstation_username: 'trinity',
  workstation_root_hash: md5('whatever'),
};
const OCCUPANTS: readonly OccupantConnectRow[] = [A_ROW, B_ROW];

/** A started the workstation's sshd — its pidfile on the ws journal makes `:22` a live
 *  service (a fresh ws has an empty `/var/run`, so a same-LAN ssh is refused until). */
const wsSshdUp: OwnerPatchRow = {
  path: '/var/run/sshd.pid',
  content: 'sshd:port=22',
  owner: 'root',
  permissions: null,
  node_type: 'file',
  updated_at: '2026-06-19T00:00:00.000Z',
  writer_key: ALICE.publicKeyHex,
};

/** A ran vsftpd on 2121 and never started sshd — a box with an OPEN port that is not
 *  an ssh door. The distinction the same-LAN gate has to make. */
const wsFtpdUp: OwnerPatchRow = {
  path: '/var/run/vsftpd.pid',
  content: 'vsftpd:port=2121',
  owner: 'root',
  permissions: null,
  node_type: 'file',
  updated_at: '2026-06-19T00:00:00.000Z',
  writer_key: ALICE.publicKeyHex,
};

/** A moved sshd off 22 — the port a real admin picks, and one a scan still finds. */
const wsSshdOnAltPort: OwnerPatchRow = {
  path: '/var/run/sshd.pid',
  content: 'sshd:port=2222',
  owner: 'root',
  permissions: null,
  node_type: 'file',
  updated_at: '2026-06-19T00:00:00.000Z',
  writer_key: ALICE.publicKeyHex,
};

/** A root `rm /boot/vmlinuz` tombstone — replayed over A's seeded base it deletes the
 *  kernel so `canBoot` reports the box bricked (dark to a same-LAN login). */
const bootTombstone: OwnerPatchRow = {
  path: '/boot/vmlinuz',
  content: null,
  owner: 'root',
  permissions: null,
  node_type: null,
  updated_at: '2026-06-19T00:00:00.000Z',
  writer_key: ALICE.publicKeyHex,
};

/** Where each player's own workstation stands, as the server reads it: Alice and Bob
 *  live on the LAN at the octets they were offered; nobody else lives anywhere. */
const HOMES: ReadonlyMap<string, HomeVantage> = new Map([
  [ALICE.publicKeyHex, { essid: ESSID, octet: octetOf(A_LAN_IP) }],
  [BOB.publicKeyHex, { essid: ESSID, octet: octetOf(B_LAN_IP) }],
]);

/** The reads that place a caller, defaulting to that world with no shell held anywhere. */
const vantageDeps = (): CallerVantageDeps => ({
  findActiveSession: vi.fn(async () => ({ data: null, error: null })),
  findHomeVantage: vi.fn(async (ownerKey: string) => ({
    data: HOMES.get(ownerKey) ?? null,
    error: null,
  })),
  findWorkstationLease: vi.fn(async () => ({ data: null, error: null })),
});

type OccupantsResult = { data: readonly OccupantConnectRow[] | null; error: unknown };
type LeasesResult = { data: readonly LanLeaseRow[] | null; error: unknown };
type PatchesResult = { data: readonly OwnerPatchRow[] | null; error: unknown };

const makeDeps = (
  occupants: () => Promise<OccupantsResult> = async () => ({ data: OCCUPANTS, error: null }),
  patches: (query: { machine_id: string }) => Promise<PatchesResult> = async () => ({
    data: [wsSshdUp],
    error: null,
  }),
  insert: () => Promise<{ error: unknown }> = async () => ({ error: null }),
  append: AppendLog = async () => ({ error: null }),
  leases: () => Promise<LeasesResult> = async () => ({
    data: derivedLeases(OCCUPANTS),
    error: null,
  }),
) => {
  const listOccupantsByEssid = vi.fn<(essid: string) => Promise<OccupantsResult>>(occupants);
  const listLeasesByEssid = vi.fn<(essid: string) => Promise<LeasesResult>>(leases);
  const findPatches = vi.fn<(query: { machine_id: string }) => Promise<PatchesResult>>(patches);
  const insertSession = vi.fn<(row: AuthSessionRow) => Promise<{ error: unknown }>>(insert);
  const appendLog = vi.fn<AppendLog>(append);
  const deps: AuthCreateSessionSameLanDeps = {
    ...vantageDeps(),
    nonceStore: freshStore,
    listOccupantsByEssid,
    listLeasesByEssid,
    findPatches,
    insertSession,
    now: () => FIXED_NOW,
    appendLog,
  };
  return {
    deps,
    listOccupantsByEssid,
    listLeasesByEssid,
    findPatches,
    insertSession,
    appendLog,
  };
};

/** The same deps with the caller placed elsewhere — see `livingAt` and `holdingShellOn`. */
const standing = (
  made: ReturnType<typeof makeDeps>,
  placement: Partial<CallerVantageDeps>,
): ReturnType<typeof makeDeps> => ({ ...made, deps: { ...made.deps, ...placement } });

/** The caller's own workstation stands at `home` (null: on no network at all). */
const livingAt = (home: HomeVantage | null): Partial<CallerVantageDeps> => ({
  findHomeVantage: async () => ({ data: home, error: null }),
});

/** The caller holds a shell on a box on `essid`; when that box is a player's
 *  workstation, its owner holds `ownerLease` there. */
const holdingShellOn = (
  essid: string,
  ownerLease: number | null = null,
): Partial<CallerVantageDeps> => ({
  findActiveSession: async () => ({
    data: { username: 'root', userType: 'root', essid },
    error: null,
  }),
  findWorkstationLease: async () => ({ data: ownerLease, error: null }),
});

/** The sshd auth.log line the server is expected to stamp for a same-LAN attempt at
 *  `FIXED_NOW`, on A's workstation hostname. The source IP defaults to B's LAN IP —
 *  the pure `assignHomeNetwork(B, essid).localIp`, never B's public IP or a client claim. */
const expectedSshdLine = (
  outcome: 'success' | 'failure',
  user: string,
  fromIp: string = B_LAN_IP,
): string =>
  formatSshdAuthLine({
    outcome,
    user,
    fromIp,
    hostname: A_WS_NAME,
    time: asGameTime(FIXED_NOW),
    pid: derivePid(FIXED_NOW),
  });

const envelope = (id: ReturnType<typeof generateIdentity>, fields: Record<string, unknown>) =>
  signRequest(id, 'authCreateSessionSameLan', {
    session_id: 'ssh-guest-1',
    essid: ESSID,
    target_ip: A_LAN_IP,
    parent_session_id: 'seed-session',
    source_ip: '192.168.29.50',
    ...fields,
  });

describe('handleAuthCreateSessionSameLan', () => {
  it("lands a guest session on A's workstation when a fellow occupant authenticates", async () => {
    const { deps, listOccupantsByEssid, findPatches, insertSession } = makeDeps();

    const result = await handleAuthCreateSessionSameLan(
      envelope(BOB, { username: 'guest', password: GUEST_PW }),
      deps,
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ ok: true, userType: 'guest', machine_id: A_WS_ID });
    expect(listOccupantsByEssid).toHaveBeenCalledWith(ESSID);
    // The journal is read off A's WORKSTATION (the session target), not B's box.
    expect(findPatches).toHaveBeenCalledWith({ machine_id: A_WS_ID });
    expect(insertSession).toHaveBeenCalledTimes(1);
    expect(insertSession.mock.calls[0]![0]).toMatchObject({
      session_id: 'ssh-guest-1',
      player_key: BOB.publicKeyHex,
      machine_id: A_WS_ID,
      credentials: { username: 'guest', userType: 'guest' },
      parent_session_id: 'seed-session',
      // Where B stands on the LAN, as the auth.log line names it — not the
      // `source_ip` the client sent.
      source_ip: B_LAN_IP,
      kind: 'ssh',
      essid: ESSID,
    });
  });

  describe('a key login', () => {
    /** A's workstation with sshd up and guest's home trusting `publicKey`. */
    const trusting = (publicKey: string) => async () => ({
      data: [wsSshdUp, ...authorizedKeysRows({ home: '/home/guest', lines: [publicKey] })],
      error: null,
    });

    it("lands on A's workstation on a key guest's authorized_keys lists, and the line names the key", async () => {
      const key = testKeyPair();
      const { deps, insertSession, appendLog } = makeDeps(undefined, trusting(key.publicKey));

      const result = await handleAuthCreateSessionSameLan(
        envelope(BOB, { username: 'guest', private_key: key.privateKey }),
        deps,
      );

      expect(result.status).toBe(200);
      expect(insertSession.mock.calls[0]![0].credentials).toEqual({
        username: 'guest',
        userType: 'guest',
      });
      expect(appendLog.mock.calls[0]![0].text).toBe(
        `${formatSshdAuthLine({
          outcome: 'success',
          user: 'guest',
          fromIp: B_LAN_IP,
          hostname: A_WS_NAME,
          time: asGameTime(FIXED_NOW),
          pid: derivePid(FIXED_NOW),
          keyFingerprint: key.fingerprint,
        })}\n`,
      );
    });

    it('refuses a key nobody listed, and the workstation keeps no line of it', async () => {
      const { deps, insertSession, appendLog } = makeDeps(
        undefined,
        trusting(testKeyPair(1).publicKey),
      );

      const result = await handleAuthCreateSessionSameLan(
        envelope(BOB, { username: 'guest', private_key: testKeyPair(2).privateKey }),
        deps,
      );

      expect(result).toEqual({ status: 401, body: { error: 'invalid_credentials' } });
      expect(insertSession).not.toHaveBeenCalled();
      expect(appendLog).not.toHaveBeenCalled();
    });

    it('refuses a file that is no key, and the workstation keeps no line of it', async () => {
      const { deps, insertSession, appendLog } = makeDeps(
        undefined,
        trusting(testKeyPair(1).publicKey),
      );

      const result = await handleAuthCreateSessionSameLan(
        envelope(BOB, { username: 'guest', private_key: 'not a key at all\n' }),
        deps,
      );

      expect(result).toEqual({ status: 401, body: { error: 'invalid_credentials' } });
      expect(insertSession).not.toHaveBeenCalled();
      expect(appendLog).not.toHaveBeenCalled();
    });
  });

  it('lets anonymous into a neighbour’s ftp at guest tier where their config says so', async () => {
    const { deps, insertSession } = makeDeps(undefined, async () => ({
      data: [wsFtpdUp, { ...wsFtpdUp, path: '/etc/vsftpd.conf', content: 'anonymous_enable=YES\n' }],
      error: null,
    }));

    const result = await handleAuthCreateSessionSameLan(
      envelope(BOB, { username: 'anonymous', password: 'anything', kind: 'ftp', port: 2121 }),
      deps,
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ userType: 'guest' });
    expect(insertSession.mock.calls[0]![0].credentials).toEqual({
      username: 'anonymous',
      userType: 'guest',
    });
  });

  it('refuses anonymous at a neighbour’s ftp where their config says nothing', async () => {
    const { deps, insertSession } = makeDeps(undefined, async () => ({
      data: [wsFtpdUp],
      error: null,
    }));

    const result = await handleAuthCreateSessionSameLan(
      envelope(BOB, { username: 'anonymous', password: 'anything', kind: 'ftp', port: 2121 }),
      deps,
    );

    expect(result.status).toBe(401);
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('records the door kind the caller named, so an ftp occupant login is not filed as ssh', async () => {
    const { deps, insertSession } = makeDeps(undefined, async () => ({
      data: [wsFtpdUp],
      error: null,
    }));

    const result = await handleAuthCreateSessionSameLan(
      envelope(BOB, { username: 'guest', password: GUEST_PW, kind: 'ftp', port: 2121 }),
      deps,
    );

    expect(result.status).toBe(200);
    expect(insertSession.mock.calls[0]![0]).toMatchObject({ kind: 'ftp' });
  });

  it('refuses a caller standing on no network before any password check or journal read', async () => {
    const stranger = generateIdentity();
    const { deps, findPatches, insertSession } = makeDeps();

    // A correct guest password must NOT matter — the LAN-boundary gate decides first.
    const result = await handleAuthCreateSessionSameLan(
      envelope(stranger, { username: 'guest', password: GUEST_PW }),
      deps,
    );

    expect(result).toEqual({ status: 403, body: { error: 'caller_not_on_network' } });
    expect(findPatches).not.toHaveBeenCalled();
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('reports host_unreachable when no occupant owns the target LAN IP, without reading the journal or inserting', async () => {
    const { deps, findPatches, insertSession } = makeDeps();

    const result = await handleAuthCreateSessionSameLan(
      envelope(BOB, { username: 'guest', password: GUEST_PW, target_ip: '10.0.0.99' }),
      deps,
    );

    expect(result).toEqual({ status: 404, body: { error: 'host_unreachable' } });
    expect(findPatches).not.toHaveBeenCalled();
    expect(insertSession).not.toHaveBeenCalled();
  });

  it("reports host_unreachable when B targets its OWN LAN IP (self is excluded — that's the own-LAN path)", async () => {
    const { deps, insertSession } = makeDeps();

    // B's OWN guest password against B's OWN LAN IP: were self not excluded, B's row
    // would match and this would succeed — so a 404 proves the front door skips self.
    const result = await handleAuthCreateSessionSameLan(
      envelope(BOB, {
        username: 'guest',
        password: plaintextFor(workstationGuestHash(BOB.publicKeyHex)),
        target_ip: B_LAN_IP,
      }),
      deps,
    );

    expect(result).toEqual({ status: 404, body: { error: 'host_unreachable' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('rejects a wrong password as invalid_credentials without inserting', async () => {
    const { deps, insertSession } = makeDeps();

    const result = await handleAuthCreateSessionSameLan(
      envelope(BOB, { username: 'guest', password: 'not-the-guest-pw' }),
      deps,
    );

    expect(result).toEqual({ status: 401, body: { error: 'invalid_credentials' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('rejects an unknown user as invalid_credentials without inserting', async () => {
    const { deps, insertSession } = makeDeps();

    const result = await handleAuthCreateSessionSameLan(
      envelope(BOB, { username: 'ghost', password: 'anything' }),
      deps,
    );

    expect(result).toEqual({ status: 401, body: { error: 'invalid_credentials' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('reports host_unreachable when the workstation sshd is down, even with a correct password', async () => {
    // A's ws journal is empty → empty /var/run → nothing listening.
    const { deps, insertSession } = makeDeps(undefined, async () => ({ data: [], error: null }));

    const result = await handleAuthCreateSessionSameLan(
      envelope(BOB, { username: 'guest', password: GUEST_PW }),
      deps,
    );

    expect(result).toEqual({ status: 404, body: { error: 'host_unreachable' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it("reports host_unreachable when the workstation serves sshd on a DIFFERENT port than asked", async () => {
    // A's sshd is bound to 22; B asks -p 2222 — the requested port is not listening.
    const { deps, insertSession } = makeDeps();

    const result = await handleAuthCreateSessionSameLan(
      envelope(BOB, { username: 'guest', password: GUEST_PW, port: 2222 }),
      deps,
    );

    expect(result).toEqual({ status: 404, body: { error: 'host_unreachable' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('reports host_unreachable when the asked port serves a DIFFERENT service than ssh', async () => {
    // A runs vsftpd on 2121 and no sshd. B asks `ssh -p 2121`: something IS listening
    // there, but it is not the door B is knocking on. Checking only that the port is
    // open would open an ssh session through a port serving ftp — and the client does
    // not gate this path at all, so the server is the only thing standing here.
    const { deps, insertSession } = makeDeps(undefined, async () => ({
      data: [wsFtpdUp],
      error: null,
    }));

    const result = await handleAuthCreateSessionSameLan(
      envelope(BOB, { username: 'guest', password: GUEST_PW, port: 2121 }),
      deps,
    );

    expect(result).toEqual({ status: 404, body: { error: 'host_unreachable' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('lets a login through on a NON-DEFAULT ssh port the workstation is really serving', async () => {
    // The other half of the same rule: tightening service-and-port must not shut a
    // defender out of their own box for moving sshd off 22. A is on 2222; B asks 2222.
    const { deps, insertSession } = makeDeps(undefined, async () => ({
      data: [wsSshdOnAltPort],
      error: null,
    }));

    const result = await handleAuthCreateSessionSameLan(
      envelope(BOB, { username: 'guest', password: GUEST_PW, port: 2222 }),
      deps,
    );

    expect(result.status).toBe(200);
    expect(insertSession).toHaveBeenCalled();
  });

  it('refuses a login to a BRICKED workstation as host_unreachable, even with sshd up and a correct password', async () => {
    const { deps, insertSession } = makeDeps(undefined, async () => ({
      data: [wsSshdUp, bootTombstone],
      error: null,
    }));

    const result = await handleAuthCreateSessionSameLan(
      envelope(BOB, { username: 'guest', password: GUEST_PW }),
      deps,
    );

    expect(result).toEqual({ status: 404, body: { error: 'host_unreachable' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('reports a server error when the occupancy lookup fails, without reading the journal or inserting', async () => {
    const { deps, findPatches, insertSession } = makeDeps(async () => ({
      data: null,
      error: new Error('db down'),
    }));

    const result = await handleAuthCreateSessionSameLan(
      envelope(BOB, { username: 'guest', password: GUEST_PW }),
      deps,
    );

    expect(result).toEqual({ status: 500, body: { error: 'occupants_lookup_failed' } });
    expect(findPatches).not.toHaveBeenCalled();
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('reports a server error when the workstation journal lookup fails, without inserting', async () => {
    const { deps, insertSession } = makeDeps(undefined, async () => ({
      data: null,
      error: new Error('db down'),
    }));

    const result = await handleAuthCreateSessionSameLan(
      envelope(BOB, { username: 'guest', password: GUEST_PW }),
      deps,
    );

    expect(result).toEqual({ status: 500, body: { error: 'patches_lookup_failed' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('reports a server error when the session insert fails', async () => {
    const { deps } = makeDeps(undefined, undefined, async () => ({ error: new Error('insert boom') }));

    const result = await handleAuthCreateSessionSameLan(
      envelope(BOB, { username: 'guest', password: GUEST_PW }),
      deps,
    );

    expect(result).toEqual({ status: 500, body: { error: 'insert_failed' } });
  });

  it('rejects an envelope that smuggles a client-supplied player_key without looking up or inserting', async () => {
    const { deps, listOccupantsByEssid, insertSession } = makeDeps();

    const result = await handleAuthCreateSessionSameLan(
      envelope(BOB, { username: 'guest', password: GUEST_PW, player_key: 'forged' }),
      deps,
    );

    expect(result.status).toBe(400);
    expect(listOccupantsByEssid).not.toHaveBeenCalled();
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('rejects an envelope that smuggles a client-supplied owner_key without looking up or inserting', async () => {
    const { deps, listOccupantsByEssid, insertSession } = makeDeps();

    const result = await handleAuthCreateSessionSameLan(
      envelope(BOB, { username: 'guest', password: GUEST_PW, owner_key: 'forged' }),
      deps,
    );

    expect(result.status).toBe(400);
    expect(listOccupantsByEssid).not.toHaveBeenCalled();
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('rejects a tampered envelope without inserting', async () => {
    const { deps, insertSession } = makeDeps();
    const signed = envelope(BOB, { username: 'guest', password: GUEST_PW });
    const tampered = { ...signed, payload: `${signed.payload} ` };

    const result = await handleAuthCreateSessionSameLan(tampered, deps);

    expect(result).toEqual({ status: 401, body: { error: 'signature_invalid' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('rejects an envelope missing the target IP without inserting', async () => {
    const { deps, insertSession } = makeDeps();

    const result = await handleAuthCreateSessionSameLan(
      signRequest(BOB, 'authCreateSessionSameLan', {
        session_id: 'ssh-guest-1',
        essid: ESSID,
        username: 'guest',
        password: GUEST_PW,
      }),
      deps,
    );

    expect(result.status).toBe(400);
    expect(insertSession).not.toHaveBeenCalled();
  });

  describe('the connect attempt leaves an auth.log trace on the target box', () => {
    it("appends one 'Accepted' line on A's workstation under A's owner key, sourced from B's LAN IP", async () => {
      const { deps, appendLog } = makeDeps();

      const result = await handleAuthCreateSessionSameLan(
        envelope(BOB, { username: 'guest', password: GUEST_PW }),
        deps,
      );

      expect(result.status).toBe(200);
      // Owner-keyed (writer = A, not the connecting B) on A's workstation record, so
      // multiple actors' lines accrete into ONE row, which is what makes a trace evidence. The
      // attacker's identity lives in the line's source IP, never the writer_key.
      expect(appendLog).toHaveBeenCalledTimes(1);
      expect(appendLog.mock.calls[0]![0]).toEqual({
        writer_key: ALICE.publicKeyHex,
        machine_id: A_WS_ID,
        path: '/var/log/auth.log',
        text: `${expectedSshdLine('success', 'guest')}\n`,
        owner: 'root',
        permissions: AUTH_LOG_PERMISSIONS,
      });
      expect(appendLog.mock.calls[0]![0].writer_key).not.toBe(BOB.publicKeyHex);
    });

    it("appends a 'Failed password' line on a wrong password and still returns 401 without inserting", async () => {
      const { deps, appendLog, insertSession } = makeDeps();

      const result = await handleAuthCreateSessionSameLan(
        envelope(BOB, { username: 'guest', password: 'not-the-guest-pw' }),
        deps,
      );

      expect(result).toEqual({ status: 401, body: { error: 'invalid_credentials' } });
      expect(appendLog).toHaveBeenCalledTimes(1);
      expect(appendLog.mock.calls[0]![0].text).toBe(`${expectedSshdLine('failure', 'guest')}\n`);
      expect(insertSession).not.toHaveBeenCalled();
    });

    it("records B's LAN IP — never B's home public IP and never the client-claimed source_ip", async () => {
      const { deps, appendLog } = makeDeps();

      await handleAuthCreateSessionSameLan(
        // A forged source_ip in the envelope must be ignored: the source is derived
        // server-side from B's verified key + the ESSID.
        envelope(BOB, { username: 'guest', password: GUEST_PW, source_ip: '203.0.113.200' }),
        deps,
      );

      const content = appendLog.mock.calls[0]![0].text as string;
      expect(content).toContain(B_LAN_IP);
      expect(content).not.toContain('203.0.113.200');
      expect(content).not.toContain(B_HOME_PUBLIC_IP);
    });

    it('writes no trace when no occupant owns the target LAN IP (nothing reachable to log on)', async () => {
      const { deps, appendLog } = makeDeps();

      await handleAuthCreateSessionSameLan(
        envelope(BOB, { username: 'guest', password: GUEST_PW, target_ip: '10.0.0.99' }),
        deps,
      );

      expect(appendLog).not.toHaveBeenCalled();
    });

    it('writes no trace when the target workstation sshd is down', async () => {
      const { deps, appendLog } = makeDeps(undefined, async () => ({ data: [], error: null }));

      await handleAuthCreateSessionSameLan(
        envelope(BOB, { username: 'guest', password: GUEST_PW }),
        deps,
      );

      expect(appendLog).not.toHaveBeenCalled();
    });

    it('writes no trace when the target workstation is bricked', async () => {
      const { deps, appendLog } = makeDeps(undefined, async () => ({
        data: [wsSshdUp, bootTombstone],
        error: null,
      }));

      await handleAuthCreateSessionSameLan(
        envelope(BOB, { username: 'guest', password: GUEST_PW }),
        deps,
      );

      expect(appendLog).not.toHaveBeenCalled();
    });

    it('still authenticates and inserts when the trace write throws (best-effort logging)', async () => {
      const { deps, insertSession } = makeDeps(undefined, undefined, undefined, async () => {
        throw new Error('log store down');
      });

      const result = await handleAuthCreateSessionSameLan(
        envelope(BOB, { username: 'guest', password: GUEST_PW }),
        deps,
      );

      expect(result.status).toBe(200);
      expect(insertSession).toHaveBeenCalledTimes(1);
    });
  });

  describe('the LAN address is the lease, not the derivation', () => {
    /** Both occupants sitting on REDRAWN octets — the state after the allocator found
     *  their offered octets taken. Neither address is the one the derivation offers. */
    const redrawnLeases = async () => ({
      data: [
        { owner_key: ALICE.publicKeyHex, octet: A_REDRAWN_OCTET },
        { owner_key: BOB.publicKeyHex, octet: B_REDRAWN_OCTET },
      ],
      error: null,
    });

    it("reaches A at the address A LEASED, not the one A's derivation offers", async () => {
      const { deps, insertSession } = makeDeps(
        undefined,
        undefined,
        undefined,
        undefined,
        redrawnLeases,
      );

      const result = await handleAuthCreateSessionSameLan(
        envelope(BOB, {
          username: 'guest',
          password: GUEST_PW,
          target_ip: addressAt(A_REDRAWN_OCTET),
        }),
        deps,
      );

      expect(result.status).toBe(200);
      expect(insertSession.mock.calls[0]![0]).toMatchObject({ machine_id: A_WS_ID });
    });

    it("finds no host at A's DERIVED address once A's lease moved elsewhere", async () => {
      const { deps, insertSession } = makeDeps(
        undefined,
        undefined,
        undefined,
        undefined,
        redrawnLeases,
      );

      const result = await handleAuthCreateSessionSameLan(
        envelope(BOB, { username: 'guest', password: GUEST_PW, target_ip: A_LAN_IP }),
        deps,
      );

      expect(result).toEqual({ status: 404, body: { error: 'host_unreachable' } });
      expect(insertSession).not.toHaveBeenCalled();
    });

    it("stamps B's LEASED address as the auth.log source, not B's derived one", async () => {
      const { deps, appendLog } = standing(
        makeDeps(undefined, undefined, undefined, undefined, redrawnLeases),
        livingAt({ essid: ESSID, octet: B_REDRAWN_OCTET }),
      );

      await handleAuthCreateSessionSameLan(
        envelope(BOB, {
          username: 'guest',
          password: GUEST_PW,
          target_ip: addressAt(A_REDRAWN_OCTET),
        }),
        deps,
      );

      expect(appendLog.mock.calls[0]![0]).toMatchObject({
        text: `${expectedSshdLine('success', 'guest', addressAt(B_REDRAWN_OCTET))}\n`,
      });
    });

    it('logs a caller on the LAN who holds no lease as unknown rather than inventing an address', async () => {
      const { deps, appendLog } = standing(
        makeDeps(undefined, undefined, undefined, undefined, async () => ({
          data: [{ owner_key: ALICE.publicKeyHex, octet: A_REDRAWN_OCTET }],
          error: null,
        })),
        livingAt({ essid: ESSID, octet: null }),
      );

      const result = await handleAuthCreateSessionSameLan(
        envelope(BOB, {
          username: 'guest',
          password: GUEST_PW,
          target_ip: addressAt(A_REDRAWN_OCTET),
        }),
        deps,
      );

      expect(result.status).toBe(200);
      expect(appendLog.mock.calls[0]![0]).toMatchObject({
        text: `${expectedSshdLine('success', 'guest', 'unknown')}\n`,
      });
    });

    it('refuses a caller that still holds a lease but has left the LAN', async () => {
      // A lease outlives occupancy, so a disconnected player keeps its address. Being
      // ADDRESSED is not being PRESENT: reaching a box on the LAN needs a live row.
      const { deps, findPatches } = standing(
        makeDeps(
          async () => ({ data: [A_ROW], error: null }),
          undefined,
          undefined,
          undefined,
          redrawnLeases,
        ),
        livingAt(null),
      );

      const result = await handleAuthCreateSessionSameLan(
        envelope(BOB, {
          username: 'guest',
          password: GUEST_PW,
          target_ip: addressAt(A_REDRAWN_OCTET),
        }),
        deps,
      );

      expect(result).toEqual({ status: 403, body: { error: 'caller_not_on_network' } });
      expect(findPatches).not.toHaveBeenCalled();
    });

    it('reports a server error when the lease lookup fails — never guesses an address', async () => {
      const { deps, findPatches } = makeDeps(
        undefined,
        undefined,
        undefined,
        undefined,
        async () => ({ data: null, error: new Error('db down') }),
      );

      const result = await handleAuthCreateSessionSameLan(
        envelope(BOB, { username: 'guest', password: GUEST_PW }),
        deps,
      );

      expect(result).toEqual({ status: 500, body: { error: 'leases_lookup_failed' } });
      expect(findPatches).not.toHaveBeenCalled();
    });
  });
});

describe('a backdoor on the box at the next desk', () => {
  const BACKDOOR_PORT = 4444;

  const plantedOnA = (content: string): OwnerPatchRow => ({
    ...wsSshdUp,
    path: `/var/run/nc-${BACKDOOR_PORT}.pid`,
    content,
  });

  const mallorysListener = plantedOnA(
    formatListenerContent({ port: BACKDOOR_PORT, user: 'mallory', userType: 'user' }),
  );

  const knock = (over: Record<string, unknown> = {}) =>
    envelope(BOB, { session_id: 'nc-1', kind: 'nc', port: BACKDOOR_PORT, ...over });

  it('lets a fellow occupant in as whoever planted it, with no password asked', async () => {
    const { deps, insertSession } = makeDeps(undefined, async () => ({
      data: [mallorysListener],
      error: null,
    }));

    const result = await handleAuthCreateSessionSameLan(knock(), deps);

    expect(result.status).toBe(200);
    expect(insertSession).toHaveBeenCalledWith(
      expect.objectContaining({
        machine_id: A_WS_ID,
        credentials: { username: 'mallory', userType: 'user' },
        kind: 'nc',
      }),
    );
  });

  it('leaves nothing in the defender’s auth.log', async () => {
    const { deps, appendLog } = makeDeps(undefined, async () => ({
      data: [mallorysListener],
      error: null,
    }));

    await handleAuthCreateSessionSameLan(knock(), deps);

    expect(appendLog).not.toHaveBeenCalled();
  });

  it('still stores where the knock came from on the session', async () => {
    const { deps, insertSession } = makeDeps(undefined, async () => ({
      data: [mallorysListener],
      error: null,
    }));

    await handleAuthCreateSessionSameLan(knock(), deps);

    expect(insertSession.mock.calls[0]![0].source_ip).toBe(B_LAN_IP);
  });

  it('is no door onto the sshd port next to it', async () => {
    const { deps, insertSession } = makeDeps(undefined, async () => ({
      data: [wsSshdUp, mallorysListener],
      error: null,
    }));

    const result = await handleAuthCreateSessionSameLan(knock({ port: 22 }), deps);

    expect(result).toEqual({ status: 404, body: { error: 'host_unreachable' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('still refuses a stranger who is not on the LAN at all', async () => {
    const { deps, insertSession } = standing(
      makeDeps(
        async () => ({ data: [A_ROW], error: null }),
        async () => ({ data: [mallorysListener], error: null }),
      ),
      livingAt({ essid: 'SOME-OTHER-WIFI', octet: 40 }),
    );

    const result = await handleAuthCreateSessionSameLan(knock(), deps);

    expect(result).toEqual({ status: 403, body: { error: 'wrong_network' } });
    expect(insertSession).not.toHaveBeenCalled();
  });
});

describe('logging in to the box at the next desk from a shell held on that LAN', () => {
  // Carol lives on no network at all; the shell she holds on a box here is the only
  // thing that puts her on this LAN.
  const CAROL = generateIdentity();
  const npcBox = generateHomeLan(ESSID).hosts.find((host) => host.kind === 'machine')!;
  const NPC_BOX_ID = machineIdForLanHost(npcBox, ESSID);
  const DAVE_WS_ID = computeWorkstationId('rig', 'd'.repeat(64));
  const DAVE_OCTET = 77;

  const fromCarol = (fields: Record<string, unknown>) =>
    envelope(CAROL, { username: 'guest', password: GUEST_PW, ...fields });

  it('lets her in, and the target’s log names the box she stands on', async () => {
    const { deps, insertSession, appendLog } = standing(makeDeps(), holdingShellOn(ESSID));

    const result = await handleAuthCreateSessionSameLan(
      fromCarol({ caller_machine_id: NPC_BOX_ID }),
      deps,
    );

    expect(result.status).toBe(200);
    expect(insertSession.mock.calls[0]![0]).toMatchObject({
      player_key: CAROL.publicKeyHex,
      machine_id: A_WS_ID,
      essid: ESSID,
    });
    expect(appendLog.mock.calls[0]![0]).toMatchObject({
      text: `${expectedSshdLine('success', 'guest', npcBox.ip)}\n`,
    });
  });

  it('names the lease of the player whose workstation she stands on', async () => {
    const { deps, appendLog } = standing(makeDeps(), holdingShellOn(ESSID, DAVE_OCTET));

    await handleAuthCreateSessionSameLan(fromCarol({ caller_machine_id: DAVE_WS_ID }), deps);

    expect(appendLog.mock.calls[0]![0]).toMatchObject({
      text: `${expectedSshdLine('success', 'guest', lanAddressFor(ESSID, DAVE_OCTET))}\n`,
    });
  });

  it('refuses her when the box she stands on is on another network', async () => {
    const { deps, findPatches, insertSession } = standing(
      makeDeps(),
      holdingShellOn('RIDGEMONT-OFFICE'),
    );

    const result = await handleAuthCreateSessionSameLan(
      fromCarol({ caller_machine_id: NPC_BOX_ID }),
      deps,
    );

    expect(result).toEqual({ status: 403, body: { error: 'wrong_network' } });
    expect(findPatches).not.toHaveBeenCalled();
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('refuses her when she names a box she holds no shell on', async () => {
    const { deps, insertSession } = makeDeps();

    const result = await handleAuthCreateSessionSameLan(
      fromCarol({ caller_machine_id: NPC_BOX_ID }),
      deps,
    );

    expect(result).toEqual({ status: 403, body: { error: 'no_session' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('reports a server error, not a placement, when where she stands cannot be read', async () => {
    const { deps, insertSession } = standing(makeDeps(), {
      findHomeVantage: async () => ({ data: null, error: new Error('db down') }),
    });

    const result = await handleAuthCreateSessionSameLan(fromCarol({}), deps);

    expect(result).toEqual({ status: 500, body: { error: 'vantage_lookup_failed' } });
    expect(insertSession).not.toHaveBeenCalled();
  });
});

/**
 * `localhost` typed in a shell held on the box at the next desk names that box. The
 * client cannot place it — a player's workstation holds a lease, not an address the
 * network generates — so it sends loopback, and the server resolves it to the lease
 * the box's owner holds. The daemon sees the knock come from 127.0.0.1.
 */
describe('localhost typed in a shell held on the box at the next desk', () => {
  const CAROL = generateIdentity();
  const onAlicesBox = holdingShellOn(ESSID, octetOf(A_LAN_IP));

  const fromCarol = (fields: Record<string, unknown>) =>
    envelope(CAROL, {
      username: 'guest',
      password: GUEST_PW,
      target_ip: '127.0.0.1',
      caller_machine_id: A_WS_ID,
      ...fields,
    });

  it('logs her into the box she stands on, the trace naming loopback', async () => {
    const { deps, insertSession, appendLog } = standing(makeDeps(), onAlicesBox);

    const result = await handleAuthCreateSessionSameLan(fromCarol({}), deps);

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ ok: true, userType: 'guest', machine_id: A_WS_ID });
    expect(insertSession.mock.calls[0]![0]).toMatchObject({
      player_key: CAROL.publicKeyHex,
      machine_id: A_WS_ID,
      source_ip: '127.0.0.1',
    });
    expect(appendLog.mock.calls[0]![0]).toMatchObject({
      machine_id: A_WS_ID,
      text: `${expectedSshdLine('success', 'guest', '127.0.0.1')}\n`,
    });
  });

  it('opens the port its owner closed to the network', async () => {
    const filtered: OwnerPatchRow = {
      path: '/etc/iptables/rules.v4',
      content: 'deny 22\n',
      owner: 'root',
      permissions: null,
      node_type: 'file',
      updated_at: '2026-06-19T00:00:00.000Z',
      writer_key: ALICE.publicKeyHex,
    };
    const { deps } = standing(
      makeDeps(undefined, async () => ({ data: [wsSshdUp, filtered], error: null })),
      onAlicesBox,
    );

    const result = await handleAuthCreateSessionSameLan(fromCarol({}), deps);

    expect(result.status).toBe(200);
  });

  it('reaches nothing once the box’s owner has left the network', async () => {
    const { deps, insertSession, appendLog } = standing(makeDeps(), holdingShellOn(ESSID));

    const result = await handleAuthCreateSessionSameLan(fromCarol({}), deps);

    expect(result).toEqual({ status: 404, body: { error: 'host_unreachable' } });
    expect(insertSession).not.toHaveBeenCalled();
    expect(appendLog).not.toHaveBeenCalled();
  });
});

describe('a same-LAN login is traced in the log of the door it knocked on', () => {
  it('writes an ftp login to the box’s vsftpd log, never as an sshd line', async () => {
    const { deps, appendLog } = makeDeps(undefined, async () => ({
      data: [wsFtpdUp],
      error: null,
    }));

    await handleAuthCreateSessionSameLan(
      envelope(BOB, { username: 'guest', password: GUEST_PW, kind: 'ftp', port: 2121 }),
      deps,
    );

    const stamp = { fromIp: B_LAN_IP, time: asGameTime(FIXED_NOW), pid: derivePid(FIXED_NOW) };
    expect(appendLog.mock.calls[0]![0]).toMatchObject({
      machine_id: A_WS_ID,
      path: VSFTPD_LOG_PATH,
      writer_key: ALICE.publicKeyHex,
      text:
        `${formatVsftpdConnectLine(stamp)}\n` +
        `${formatVsftpdLoginLine({ ...stamp, outcome: 'success', user: 'guest', hostname: A_WS_NAME })}\n`,
    });
  });
});
