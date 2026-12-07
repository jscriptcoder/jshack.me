import { describe, expect, it, vi } from 'vitest';
import {
  handleAuthCreateSession,
  type AuthCreateSessionDeps,
  type AuthSessionRow,
} from './authCreateSession.js';
import { signRequest } from '../signedRequest/sign.js';
import { generateIdentity } from '../identity/identity.js';
import { generateHomeLan, type LanHost } from '../generation/generateHomeLan.js';
import { buildRemoteHostFs } from '../generation/remoteHostFs.js';
import { seedInnerGatewayAdminHash, seedApGatewayAdminHash } from '../generation/routerFs.js';
import { hostMachineId } from '../generation/remoteHostId.js';
import { computeInnerGatewayId, computeApGatewayId } from '../identity/router.js';
import { md5 } from '../generation/md5.js';
import { asAbsPath, asGameTime } from '../types.js';
import { SERVICE_CATALOG } from '../services/serviceCatalog.js';
import { AUTH_LOG_PATH, formatSshdAuthLine } from '../logging/authLog.js';
import {
  VSFTPD_LOG_PATH,
  formatVsftpdConnectLine,
  formatVsftpdLoginLine,
} from '../logging/vsftpdLog.js';
import {
  formatListenerContent,
  listenerPidfilePath,
  PIDFILE_PERMISSIONS,
  readOpenPorts,
  readRunningProcesses,
  type Listener,
} from '../services/pidfile.js';
import { derivePid } from '../logging/syslog.js';
import { apGatewayLogWriterKey } from '../logging/apGatewayLogWriter.js';
import { lanAddressFor } from '../network/lanAddress.js';
import { chainLinks, machineIdForLanHost, type ChainLink } from '../generation/lanTopology.js';
import { generateDeepLayer } from '../generation/generateDeepLayer.js';
import { buildDeepHostFs } from '../generation/deepHostFs.js';
import { resolveDeepGatewayIdentity } from '../generation/lanHostIdentity.js';
import type { AppendLog } from '../patches/appendMachineLog.js';
import type { OwnerPatchRow } from '../network/materializeMachineFs.js';
import type { Directory } from '../filesystem/types.js';
import type { NonceStore } from '../signedRequest/nonceStore.js';
import { ALL_GENERATED_PASSWORDS, plaintextFor } from '../../test/passwords.js';
import { authorizedKeysRows, testKeyPair } from '../../test/factories/sshKeys.js';

/**
 * `handleAuthCreateSession` is the server-side gate for an ssh session on a
 * FOREIGN host: it REGENERATES the target's filesystem from the verified pubkey +
 * essid + ip (v2's pure generation replaces legacy's stored passwd projection),
 * reads its `/etc/passwd`, server-derives the userType (never a client claim), and
 * validates `md5(password)` against the stored hash before persisting the row. The
 * own-workstation gate does NOT apply (the host is foreign by design) — the passwd
 * check IS the gate. Unknown-user and wrong-password collapse to one 401 so the
 * response never reveals which accounts exist.
 */

const freshStore: NonceStore = async () => ({ fresh: true });
const ESSID = 'BEAN-THERE-WIFI';
// 2026-06-07 14:32:01 UTC — the server clock the auth.log line is stamped with.
const FIXED_NOW = Date.UTC(2026, 5, 7, 14, 32, 1);

// The caller's lease octet on ESSID, and the address the server DERIVES from it — the one
// a login is logged and stored under, in place of anything the client claims. The whole
// suite stands the caller on their own home LAN (ESSID) by default; the hop tests name a
// box instead.
const HOME_OCTET = 50;
const DERIVED_IP = lanAddressFor(ESSID, HOME_OCTET);

const makeDeps = (over: Partial<AuthCreateSessionDeps> = {}) => {
  const insertSession = vi.fn<(row: AuthSessionRow) => Promise<{ error: unknown }>>(async () => ({
    error: null,
  }));
  const appendLog = vi.fn<AppendLog>(async () => ({
    error: null,
  }));
  // An empty journal is a healthy box: nothing has been written, so nothing is
  // tombstoned and `canBoot` holds. Every pre-existing test therefore keeps its
  // behaviour without naming the dep.
  const findPatches = vi.fn<
    (query: { machine_id: string }) => Promise<{
      data: readonly OwnerPatchRow[] | null;
      error: unknown;
    }>
  >(async () => ({ data: [], error: null }));
  // By default the caller stands on their own home LAN (ESSID), holding a lease at
  // HOME_OCTET — so the server derives DERIVED_IP for every login with no box named.
  const findActiveSession = vi.fn<AuthCreateSessionDeps['findActiveSession']>(async () => ({
    data: null,
    error: null,
  }));
  const findHomeVantage = vi.fn<AuthCreateSessionDeps['findHomeVantage']>(async () => ({
    data: { essid: ESSID, octet: HOME_OCTET },
    error: null,
  }));
  const deps: AuthCreateSessionDeps = {
    nonceStore: freshStore,
    now: () => FIXED_NOW,
    insertSession,
    appendLog,
    findPatches,
    findActiveSession,
    findHomeVantage,
    findWorkstationLease: async () => ({ data: null, error: null }),
    ...over,
  };
  return { deps, insertSession, appendLog, findPatches, findActiveSession, findHomeVantage };
};

/** The sshd auth.log line the server is expected to stamp for an attempt at
 *  `FIXED_NOW`, given the host + outcome + source ip in the test payloads. */
const expectedSshdLine = (
  host: LanHost,
  outcome: 'success' | 'failure',
  user: string,
  fromIp = DERIVED_IP,
): string =>
  formatSshdAuthLine({
    outcome,
    user,
    fromIp,
    hostname: host.hostname,
    time: asGameTime(FIXED_NOW),
    pid: derivePid(FIXED_NOW),
  });

/** A real machine host on the signer's deterministic LAN to ssh into — one actually
 *  SERVING sshd, because every door now requires its own daemon to be up. Only ~40% of
 *  generated hosts roll ssh (`SERVICE_CATALOG.ssh.placement`), so "the last machine on
 *  the LAN" was an unreachable box most of the time; it only passed while the ssh door
 *  was exempt from the running-service gate. */
const targetHostFor = (): LanHost => {
  const machine = generateHomeLan(ESSID)
    .hosts.filter(
      (host) =>
        host.kind === 'machine' &&
        readOpenPorts(buildRemoteHostFs(ESSID, host)).some((open) => open.service === 'ssh'),
    )
    .at(-1);
  if (machine === undefined) throw new Error('no machine host serving ssh on LAN');
  return machine;
};

/** The `.1` gateway (the player's own router) on the signer's LAN. The first
 *  router in octet order is always the edge gateway at .1. */
const routerHostFor = (): LanHost => {
  const router = generateHomeLan(ESSID).hosts.find((host) => host.kind === 'router');
  if (router === undefined) throw new Error('no router host on LAN');
  return router;
};

/** The inner gateway — a SECOND router on the signer's LAN, at a non-.1 octet. */
const innerGatewayHostFor = (): LanHost => {
  const inner = generateHomeLan(ESSID).hosts.find(
    (host) => host.kind === 'router' && Number(host.ip.split('.')[3]) !== 1,
  );
  if (inner === undefined) throw new Error('no inner gateway on LAN');
  return inner;
};

const passwdRows = (fs: Directory): readonly (readonly string[])[] => {
  const etc = fs.entries.get('etc');
  if (etc?.kind !== 'directory') throw new Error('no /etc');
  const passwd = etc.entries.get('passwd');
  if (passwd?.kind !== 'file') throw new Error('no /etc/passwd');
  return passwd.content
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => line.split(':'));
};

/** Recover the seeded plaintext password for `username` by matching its stored
 *  md5 against the known weak pool — the same way a future cracker would. */
const passwordFor = (fs: Directory, username: string): string => {
  const row = passwdRows(fs).find((fields) => fields[0] === username);
  if (row === undefined) throw new Error(`no passwd row for ${username}`);
  const plain = ALL_GENERATED_PASSWORDS.find((candidate) => md5(candidate) === row[1]);
  if (plain === undefined) throw new Error(`could not recover password for ${username}`);
  return plain;
};

/** The seeded non-root, non-guest account on a host. */
const npcUsername = (fs: Directory): string => {
  const row = passwdRows(fs).find((fields) => fields[0] !== 'root' && fields[0] !== 'guest');
  if (row === undefined) throw new Error('no NPC user');
  return row[0]!;
};

const basePayload = (over: Record<string, unknown>) => ({
  session_id: 'ssh-1700000000000',
  essid: ESSID,
  target_ip: '',
  username: 'root',
  password: '',
  parent_session_id: 'su-root-1',
  source_ip: '192.168.1.50',
  ...over,
});

/** A signed, valid authCreateSession envelope for `username` against `host`. */
const validEnvelope = (
  id: ReturnType<typeof generateIdentity>,
  host: LanHost,
  username: string,
  over: Record<string, unknown> = {},
) => {
  const fs = buildRemoteHostFs(ESSID, host);
  return signRequest(
    id,
    'authCreateSession',
    basePayload({ target_ip: host.ip, username, password: passwordFor(fs, username), ...over }),
  );
};

/** A machine host on the LAN that actually rolled the ftp service — only some do,
 *  so the ftp tests must pick one rather than assume the ssh fixture serves it. */
const hostServing = (service: string, serves: boolean): LanHost => {
  const match = generateHomeLan(ESSID).hosts.find(
    (host) =>
      host.kind === 'machine' &&
      readOpenPorts(buildRemoteHostFs(ESSID, host)).some((open) => open.service === service) ===
        serves,
  );
  if (match === undefined) throw new Error(`no host ${serves ? 'serving' : 'without'} ${service}`);
  return match;
};

/** The vsftpd CONNECT line that precedes every login attempt at `FIXED_NOW`. */
const expectedConnectLine = (): string =>
  formatVsftpdConnectLine({
    fromIp: DERIVED_IP,
    time: asGameTime(FIXED_NOW),
    pid: derivePid(FIXED_NOW),
  });

/** The vsftpd login line the server is expected to stamp at `FIXED_NOW`. */
const expectedVsftpdLine = (outcome: 'success' | 'failure', user: string): string =>
  formatVsftpdLoginLine({
    outcome,
    user,
    fromIp: DERIVED_IP,
    hostname: '',
    time: asGameTime(FIXED_NOW),
    pid: derivePid(FIXED_NOW),
  });

describe('handleAuthCreateSession', () => {
  it('validates the root password against the regenerated passwd and inserts an ssh session', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const { deps, insertSession } = makeDeps();

    const result = await handleAuthCreateSession(validEnvelope(id, host, 'root'), deps);

    expect(result).toEqual({ status: 200, body: { ok: true, userType: 'root' } });
    expect(insertSession.mock.calls[0]![0]).toEqual({
      session_id: 'ssh-1700000000000',
      // player_key is the VERIFIED pubkey; machine_id is SERVER-derived from the
      // host's coordinates; userType is SERVER-derived from passwd (uid 0 → root).
      player_key: id.publicKeyHex,
      machine_id: hostMachineId(host, ESSID),
      credentials: { username: 'root', userType: 'root' },
      parent_session_id: 'su-root-1',
      // SERVER-derived from the caller's lease, never the client's claim.
      source_ip: DERIVED_IP,
      kind: 'ssh',
      // essid is the regeneration key the server needs later (L1/L2); target_ip is
      // NOT stored — it is recoverable from (essid, machine_id) via hostForMachineId.
      essid: ESSID,
    });
  });

  it('server-derives userType "user" for the non-root account', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const username = npcUsername(buildRemoteHostFs(ESSID, host));
    const { deps, insertSession } = makeDeps();

    const result = await handleAuthCreateSession(validEnvelope(id, host, username), deps);

    expect(result.body).toEqual({ ok: true, userType: 'user' });
    expect(insertSession.mock.calls[0]![0].credentials).toEqual({ username, userType: 'user' });
  });

  it('server-derives userType "guest" for the guest account', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const { deps, insertSession } = makeDeps();

    const result = await handleAuthCreateSession(validEnvelope(id, host, 'guest'), deps);

    expect(result.body).toEqual({ ok: true, userType: 'guest' });
    expect(insertSession.mock.calls[0]![0].credentials.userType).toBe('guest');
  });

  it('rejects a wrong password with 401 invalid_credentials and never inserts', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const envelope = signRequest(
      id,
      'authCreateSession',
      basePayload({ target_ip: host.ip, username: 'root', password: 'not-the-password' }),
    );
    const { deps, insertSession } = makeDeps();

    const result = await handleAuthCreateSession(envelope, deps);

    expect(result).toEqual({ status: 401, body: { error: 'invalid_credentials' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('rejects an unknown username with the SAME 401 invalid_credentials (no user enumeration)', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const envelope = signRequest(
      id,
      'authCreateSession',
      basePayload({ target_ip: host.ip, username: 'ghost', password: 'anything' }),
    );
    const { deps, insertSession } = makeDeps();

    const result = await handleAuthCreateSession(envelope, deps);

    expect(result).toEqual({ status: 401, body: { error: 'invalid_credentials' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('rejects a target IP that is not a host on the caller’s LAN with 404 host_unreachable', async () => {
    const id = generateIdentity();
    const envelope = signRequest(
      id,
      'authCreateSession',
      basePayload({ target_ip: '10.255.255.254', username: 'root', password: 'x' }),
    );
    const { deps, insertSession } = makeDeps();

    const result = await handleAuthCreateSession(envelope, deps);

    expect(result).toEqual({ status: 404, body: { error: 'host_unreachable' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('defaults parent_session_id to null when omitted, and still stores the derived source', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const fs = buildRemoteHostFs(ESSID, host);
    const {
      parent_session_id: _p,
      source_ip: _s,
      ...rest
    } = basePayload({
      target_ip: host.ip,
      username: 'root',
      password: passwordFor(fs, 'root'),
    });
    const { deps, insertSession } = makeDeps();

    await handleAuthCreateSession(signRequest(id, 'authCreateSession', rest), deps);

    const row = insertSession.mock.calls[0]![0];
    expect(row.parent_session_id).toBeNull();
    // The source address is the server's to derive, so it stands whether or not the
    // client sent one — the omitted field changes nothing.
    expect(row.source_ip).toBe(DERIVED_IP);
  });

  it('stores a null source for a caller the LAN cannot place (no lease)', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const { deps, insertSession } = makeDeps({
      findHomeVantage: async () => ({ data: { essid: ESSID, octet: null }, error: null }),
    });

    await handleAuthCreateSession(validEnvelope(id, host, 'root'), deps);

    expect(insertSession.mock.calls[0]![0].source_ip).toBeNull();
  });

  it('rejects a payload missing a required field with 400 payload_invalid and never inserts', async () => {
    const id = generateIdentity();
    const { target_ip: _omit, ...withoutTarget } = basePayload({ username: 'root', password: 'x' });
    const { deps, insertSession } = makeDeps();

    const result = await handleAuthCreateSession(
      signRequest(id, 'authCreateSession', withoutTarget),
      deps,
    );

    expect(result).toEqual({ status: 400, body: { error: 'payload_invalid' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('rejects a client-supplied player_key with 400 payload_invalid and never inserts', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const envelope = signRequest(
      id,
      'authCreateSession',
      basePayload({ target_ip: host.ip, username: 'root', password: 'x', player_key: 'forged' }),
    );
    const { deps, insertSession } = makeDeps();

    const result = await handleAuthCreateSession(envelope, deps);

    expect(result).toEqual({ status: 400, body: { error: 'payload_invalid' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('rejects a tampered signature with 401 signature_invalid and never inserts', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const envelope = validEnvelope(id, host, 'root');
    const { deps, insertSession } = makeDeps();

    const result = await handleAuthCreateSession(
      { ...envelope, payload: `${envelope.payload} ` },
      deps,
    );

    expect(result).toEqual({ status: 401, body: { error: 'signature_invalid' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('returns 500 when the insert fails', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const { deps } = makeDeps({ insertSession: async () => ({ error: { message: 'db down' } }) });

    const result = await handleAuthCreateSession(validEnvelope(id, host, 'root'), deps);

    expect(result).toEqual({ status: 500, body: { error: 'insert_failed' } });
  });

  it('persists the kind it was asked for, and traces the login to THAT service’s log', async () => {
    const id = generateIdentity();
    const host = hostServing('ftp', true);
    const { deps, insertSession, appendLog } = makeDeps();

    const result = await handleAuthCreateSession(
      validEnvelope(id, host, 'root', { kind: 'ftp', session_id: 'ftp-1700000000000' }),
      deps,
    );

    expect(result).toEqual({ status: 200, body: { ok: true, userType: 'root' } });
    expect(insertSession.mock.calls[0]![0].kind).toBe('ftp');
    // vsftpd writes its OWN file. A login through the ftp door that showed up in
    // auth.log would tell the defender the wrong story about how they were entered.
    expect(appendLog.mock.calls[0]![0]).toMatchObject({
      machine_id: hostMachineId(host, ESSID),
      path: VSFTPD_LOG_PATH,
      // vsftpd records reaching the door and getting through it separately.
      text: `${expectedConnectLine()}\n${expectedVsftpdLine('success', 'root')}\n`,
    });
  });

  it('stores an scp session under its own kind while logging it as an ordinary ssh login', async () => {
    const id = generateIdentity();
    const host = hostServing('ssh', true);
    const { deps, insertSession, appendLog } = makeDeps();

    const result = await handleAuthCreateSession(
      validEnvelope(id, host, 'root', { kind: 'scp', session_id: 'scp-1700000000000' }),
      deps,
    );

    expect(result).toEqual({ status: 200, body: { ok: true, userType: 'root' } });
    // The row remembers a transfer happened; the DEFENDER is told only that someone
    // logged in. Provenance and evidence are different questions, and scp is the
    // door where they part company.
    expect(insertSession.mock.calls[0]![0].kind).toBe('scp');
    expect(appendLog.mock.calls[0]![0]).toMatchObject({
      machine_id: hostMachineId(host, ESSID),
      path: AUTH_LOG_PATH,
      text: `${expectedSshdLine(host, 'success', 'root')}\n`,
    });
  });

  it('leaves no line naming a file when a transfer logs in', async () => {
    const id = generateIdentity();
    const host = hostServing('ssh', true);
    const { deps, appendLog } = makeDeps();

    await handleAuthCreateSession(validEnvelope(id, host, 'root', { kind: 'scp' }), deps);

    // The whole of scp's specialisation: ftp itemises every byte in vsftpd.log,
    // scp says only that a credential was accepted. A defender comparing the two
    // logs learns what was taken from one and nothing from the other.
    expect(appendLog.mock.calls[0]![0].path).not.toBe(VSFTPD_LOG_PATH);
    expect(appendLog.mock.calls[0]![0].text).not.toContain('passwords.txt');
  });

  it('refuses an scp login on a host whose sshd is not running', async () => {
    const id = generateIdentity();
    const host = hostServing('ssh', false);
    const { deps, insertSession, appendLog } = makeDeps();

    const result = await handleAuthCreateSession(
      validEnvelope(id, host, 'root', { kind: 'scp' }),
      deps,
    );

    // scp reaches exactly what ssh reaches, so a box with no sshd is shut to it —
    // and now so is a bare `ssh`, which used to be exempt here. The two doors ask
    // the same question of the same daemon, which is what makes them one rule.
    expect(result).toEqual({ status: 404, body: { error: 'service_not_running' } });
    expect(insertSession).not.toHaveBeenCalled();
    expect(appendLog).not.toHaveBeenCalled();
  });

  it('refuses an ssh login on a host whose sshd is not running', async () => {
    const id = generateIdentity();
    const host = hostServing('ssh', false);
    const { deps, insertSession, appendLog } = makeDeps();

    const result = await handleAuthCreateSession(validEnvelope(id, host, 'root'), deps);

    // The wire is the threat surface. An honest client already refuses this — it
    // compares the target's pidfile port before prompting — so closing it here costs
    // no player anything and shuts the one door a crafted request could still walk
    // through. `ssh` now obeys the rule `ftp` and `scp` always did.
    expect(result).toEqual({ status: 404, body: { error: 'service_not_running' } });
    expect(insertSession).not.toHaveBeenCalled();
    expect(appendLog).not.toHaveBeenCalled();
  });

  it('traces a refused ftp login to vsftpd.log and inserts nothing', async () => {
    const id = generateIdentity();
    const host = hostServing('ftp', true);
    const envelope = signRequest(
      id,
      'authCreateSession',
      basePayload({ target_ip: host.ip, username: 'root', password: 'not-the-password', kind: 'ftp' }),
    );
    const { deps, appendLog, insertSession } = makeDeps();

    const result = await handleAuthCreateSession(envelope, deps);

    expect(result.status).toBe(401);
    expect(insertSession).not.toHaveBeenCalled();
    // The knock is recorded even though the login failed — that pair is what turns a
    // sweep into a visible wall rather than a silence.
    expect(appendLog.mock.calls[0]![0].text).toBe(
      `${expectedConnectLine()}\n${expectedVsftpdLine('failure', 'root')}\n`,
    );
  });

  describe('anonymous at the ftp door of a box on the network', () => {
    const anonymousEnvelope = (id: ReturnType<typeof generateIdentity>, kind = 'ftp') =>
      signRequest(
        id,
        'authCreateSession',
        basePayload({
          target_ip: hostServing('ftp', true).ip,
          username: 'anonymous',
          password: 'anything',
          kind,
        }),
      );
    const configSaying = (content: string): OwnerPatchRow => ({
      path: '/etc/vsftpd.conf',
      content,
      owner: 'root',
      permissions: null,
      node_type: 'file',
      updated_at: '2026-06-19T00:00:00.000Z',
      writer_key: 'root-writer',
    });

    it('lets anonymous in at guest tier where the live config says so', async () => {
      const id = generateIdentity();
      const { deps, insertSession, appendLog } = makeDeps({
        findPatches: async () => ({ data: [configSaying('anonymous_enable=YES\n')], error: null }),
      });

      const result = await handleAuthCreateSession(anonymousEnvelope(id), deps);

      expect(result).toEqual({ status: 200, body: { ok: true, userType: 'guest' } });
      expect(insertSession.mock.calls[0]![0].credentials).toEqual({
        username: 'anonymous',
        userType: 'guest',
      });
      expect(appendLog.mock.calls[0]![0].text).toContain(
        expectedVsftpdLine('success', 'anonymous'),
      );
    });

    it('refuses anonymous on a generated file server, whose config never says so', async () => {
      const id = generateIdentity();
      const { deps, insertSession, appendLog } = makeDeps();

      const result = await handleAuthCreateSession(anonymousEnvelope(id), deps);

      expect(result.status).toBe(401);
      expect(insertSession).not.toHaveBeenCalled();
      expect(appendLog.mock.calls[0]![0].text).toContain(
        expectedVsftpdLine('failure', 'anonymous'),
      );
    });

    it('is no scp login, whatever the config says', async () => {
      const id = generateIdentity();
      const { deps, insertSession } = makeDeps({
        findPatches: async () => ({ data: [configSaying('anonymous_enable=YES\n')], error: null }),
      });

      const result = await handleAuthCreateSession(anonymousEnvelope(id, 'scp'), deps);

      expect(result.status).not.toBe(200);
      expect(insertSession).not.toHaveBeenCalled();
    });
  });

  it('refuses an ftp login on a host running no ftp daemon, logging nothing', async () => {
    const id = generateIdentity();
    const host = hostServing('ftp', false);
    const { deps, insertSession, appendLog } = makeDeps();

    const result = await handleAuthCreateSession(
      validEnvelope(id, host, 'root', { kind: 'ftp' }),
      deps,
    );

    // No door, no conversation: the same 404 an unreachable host gets, and the box
    // keeps no record of a knock it never heard.
    expect(result).toEqual({ status: 404, body: { error: 'service_not_running' } });
    expect(insertSession).not.toHaveBeenCalled();
    expect(appendLog).not.toHaveBeenCalled();
  });

  describe('a key login', () => {
    /** An envelope offering `privateKey` for `username` on `host`, with no password. */
    const keyEnvelope = (
      id: ReturnType<typeof generateIdentity>,
      host: LanHost,
      username: string,
      privateKey: string,
    ) =>
      signRequest(
        id,
        'authCreateSession',
        basePayload({ target_ip: host.ip, username, password: undefined, private_key: privateKey }),
      );

    it("opens the box on a key root's authorized_keys lists, and the line names the key", async () => {
      const id = generateIdentity();
      const host = targetHostFor();
      const key = testKeyPair();
      const { deps, insertSession, appendLog } = makeDeps({
        findPatches: async () => ({
          data: authorizedKeysRows({ home: '/root', lines: [key.publicKey] }),
          error: null,
        }),
      });

      const result = await handleAuthCreateSession(
        keyEnvelope(id, host, 'root', key.privateKey),
        deps,
      );

      expect(result).toEqual({ status: 200, body: { ok: true, userType: 'root' } });
      expect(insertSession.mock.calls[0]![0].credentials).toEqual({
        username: 'root',
        userType: 'root',
      });
      expect(appendLog.mock.calls[0]![0].text).toBe(
        `${formatSshdAuthLine({
          outcome: 'success',
          user: 'root',
          fromIp: DERIVED_IP,
          hostname: host.hostname,
          time: asGameTime(FIXED_NOW),
          pid: derivePid(FIXED_NOW),
          keyFingerprint: key.fingerprint,
        })}\n`,
      );
    });

    it('refuses a key nobody listed, and the box keeps no line of it', async () => {
      const id = generateIdentity();
      const host = targetHostFor();
      const { deps, insertSession, appendLog } = makeDeps({
        findPatches: async () => ({
          data: authorizedKeysRows({ home: '/root', lines: [testKeyPair(1).publicKey] }),
          error: null,
        }),
      });

      const result = await handleAuthCreateSession(
        keyEnvelope(id, host, 'root', testKeyPair(2).privateKey),
        deps,
      );

      expect(result).toEqual({ status: 401, body: { error: 'invalid_credentials' } });
      expect(insertSession).not.toHaveBeenCalled();
      expect(appendLog).not.toHaveBeenCalled();
    });

    it('refuses a file that is no key, and the box keeps no line of it', async () => {
      const id = generateIdentity();
      const host = targetHostFor();
      const { deps, insertSession, appendLog } = makeDeps({
        findPatches: async () => ({
          data: authorizedKeysRows({ home: '/root', lines: [testKeyPair(1).publicKey] }),
          error: null,
        }),
      });

      const result = await handleAuthCreateSession(
        keyEnvelope(id, host, 'root', 'not a key at all\n'),
        deps,
      );

      expect(result).toEqual({ status: 401, body: { error: 'invalid_credentials' } });
      expect(insertSession).not.toHaveBeenCalled();
      expect(appendLog).not.toHaveBeenCalled();
    });
  });

  it('lands an sshd "Accepted password" line on the REMOTE host\'s auth.log on success', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const { deps, appendLog } = makeDeps();

    await handleAuthCreateSession(validEnvelope(id, host, 'root'), deps);

    // The line is system-written to the remote host's shared journal, keyed by
    // the NETWORK's own key + the remote machine_id, under /var/log/auth.log
    // with root-owner/root-write perms. Every occupant of the WiFi reaches this
    // same box, so a row per caller would let each login erase the last.
    expect(appendLog.mock.calls[0]![0]).toEqual({
      writer_key: apGatewayLogWriterKey(ESSID),
      machine_id: hostMachineId(host, ESSID),
      path: AUTH_LOG_PATH,
      text: `${expectedSshdLine(host, 'success', 'root')}\n`,
      owner: 'root',
      permissions: { read: ['root', 'user', 'guest'], write: ['root'], execute: ['root'] },
    });
  });

  it('files a failed login under the network’s key too, never the caller’s own', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const envelope = signRequest(
      id,
      'authCreateSession',
      basePayload({ target_ip: host.ip, username: 'root', password: 'not-the-password' }),
    );
    const { deps, appendLog } = makeDeps();

    await handleAuthCreateSession(envelope, deps);

    expect(appendLog.mock.calls[0]![0].writer_key).toBe(apGatewayLogWriterKey(ESSID));
  });

  it('files an own-router login under the key a login from outside the network uses', async () => {
    const id = generateIdentity();
    const router = routerHostFor();
    const envelope = signRequest(
      id,
      'authCreateSession',
      basePayload({
        target_ip: router.ip,
        username: 'root',
        password: plaintextFor(seedApGatewayAdminHash(ESSID)),
      }),
    );
    const { deps, appendLog } = makeDeps();

    await handleAuthCreateSession(envelope, deps);

    expect(appendLog.mock.calls[0]![0]).toMatchObject({
      writer_key: apGatewayLogWriterKey(ESSID),
      machine_id: computeApGatewayId(ESSID),
    });
  });

  it('lands an sshd "Failed password" line on the remote auth.log for a wrong password', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const envelope = signRequest(
      id,
      'authCreateSession',
      basePayload({ target_ip: host.ip, username: 'root', password: 'not-the-password' }),
    );
    const { deps, appendLog, insertSession } = makeDeps();

    const result = await handleAuthCreateSession(envelope, deps);

    expect(result.status).toBe(401);
    expect(insertSession).not.toHaveBeenCalled();
    expect(appendLog.mock.calls[0]![0].text).toBe(
      `${expectedSshdLine(host, 'failure', 'root')}\n`,
    );
  });

  it('writes the auth.log on the remote machine, not the attacker workstation', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const { deps, appendLog } = makeDeps();

    await handleAuthCreateSession(validEnvelope(id, host, 'root'), deps);

    expect(appendLog.mock.calls[0]![0]).toMatchObject({
      machine_id: hostMachineId(host, ESSID),
      path: AUTH_LOG_PATH,
    });
  });

  it('stamps the server-derived address into the auth.log line, ignoring a client claim', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const { deps, appendLog } = makeDeps();

    // The client claims some other address; a defender's log must name the one the box
    // actually saw, which is the server's to derive.
    await handleAuthCreateSession(validEnvelope(id, host, 'root', { source_ip: '10.9.8.7' }), deps);

    const line = appendLog.mock.calls[0]![0].text;
    expect(line).toContain(`from ${DERIVED_IP}`);
    expect(line).not.toContain('10.9.8.7');
  });

  it('logs "from unknown" when the LAN cannot place the caller (no lease)', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const { deps, appendLog } = makeDeps({
      findHomeVantage: async () => ({ data: { essid: ESSID, octet: null }, error: null }),
    });

    await handleAuthCreateSession(validEnvelope(id, host, 'root'), deps);

    expect(appendLog.mock.calls[0]![0].text).toContain('from unknown');
  });

  describe('the network the login reaches is the one the caller stands on', () => {
    // A box on the caller's own LAN (ESSID) — the shell stands on a DIFFERENT network
    // (HOP_ESSID), and names it as where it is operating from.
    const HOP_ESSID = 'RIDGEMONT-OFFICE';
    const hopBox = () => {
      const host = generateHomeLan(HOP_ESSID).hosts.find((candidate) => candidate.kind === 'machine');
      if (host === undefined) throw new Error('no hop machine');
      return host;
    };

    it('refuses a login naming a network the caller is not standing on, logging nothing', async () => {
      // The caller stands at home (ESSID) but names someone else's network as the target's.
      const id = generateIdentity();
      const host = targetHostFor();
      const { deps, insertSession, appendLog } = makeDeps();

      const result = await handleAuthCreateSession(
        validEnvelope(id, host, 'root', { essid: 'SOMEONE-ELSES-WIFI' }),
        deps,
      );

      expect(result).toEqual({ status: 403, body: { error: 'wrong_network' } });
      expect(insertSession).not.toHaveBeenCalled();
      expect(appendLog).not.toHaveBeenCalled();
    });

    it('derives the source from the HOP the caller holds, not from their home lease', async () => {
      // The caller holds a session on a box on HOP_ESSID and logs sideways into another
      // host on that LAN. The trace names the hop's own address, not the home lease.
      const hop = hopBox();
      const id = generateIdentity();
      const target = generateHomeLan(HOP_ESSID).hosts.find(
        (candidate) =>
          candidate.kind === 'machine' &&
          candidate.ip !== hop.ip &&
          readOpenPorts(buildRemoteHostFs(HOP_ESSID, candidate)).some(
            (open) => open.service === 'ssh',
          ),
      );
      if (target === undefined) throw new Error('no second ssh host on the hop LAN');
      const callerMachineId = machineIdForLanHost(hop, HOP_ESSID);
      const { deps, insertSession, appendLog } = makeDeps({
        findActiveSession: async () => ({
          data: { username: 'root', userType: 'root', essid: HOP_ESSID },
          error: null,
        }),
      });

      const result = await handleAuthCreateSession(
        signRequest(
          id,
          'authCreateSession',
          basePayload({
            essid: HOP_ESSID,
            target_ip: target.ip,
            username: 'root',
            password: passwordFor(buildRemoteHostFs(HOP_ESSID, target), 'root'),
            caller_machine_id: callerMachineId,
          }),
        ),
        deps,
      );

      expect(result.status).toBe(200);
      expect(insertSession.mock.calls[0]![0].source_ip).toBe(hop.ip);
      expect(appendLog.mock.calls[0]![0].text).toContain(`from ${hop.ip}`);
    });

    it('resolves localhost to the hop itself, the login logged as arriving over loopback', async () => {
      // A daemon reached by `localhost` sees the request come from 127.0.0.1, whatever
      // address the box holds on its LAN — so that is the source the line and the row name.
      const hop = generateHomeLan(HOP_ESSID).hosts.find(
        (candidate) =>
          candidate.kind === 'machine' &&
          readOpenPorts(buildRemoteHostFs(HOP_ESSID, candidate)).some(
            (open) => open.service === 'ssh',
          ),
      );
      if (hop === undefined) throw new Error('no ssh host on the hop LAN');
      const id = generateIdentity();
      const callerMachineId = machineIdForLanHost(hop, HOP_ESSID);
      const { deps, insertSession, appendLog } = makeDeps({
        findActiveSession: async () => ({
          data: { username: 'root', userType: 'root', essid: HOP_ESSID },
          error: null,
        }),
      });

      const result = await handleAuthCreateSession(
        signRequest(
          id,
          'authCreateSession',
          basePayload({
            essid: HOP_ESSID,
            target_ip: '127.0.0.1',
            username: 'root',
            password: passwordFor(buildRemoteHostFs(HOP_ESSID, hop), 'root'),
            caller_machine_id: callerMachineId,
          }),
        ),
        deps,
      );

      expect(result.status).toBe(200);
      expect(insertSession.mock.calls[0]![0]).toMatchObject({
        machine_id: callerMachineId,
        source_ip: '127.0.0.1',
      });
      expect(appendLog.mock.calls[0]![0]).toMatchObject({
        machine_id: callerMachineId,
        text: `${expectedSshdLine(hop, 'success', 'root', '127.0.0.1')}\n`,
      });
    });

    it('refuses when the caller names a box they hold no live session on', async () => {
      const hop = hopBox();
      const id = generateIdentity();
      const { deps, insertSession } = makeDeps({
        findActiveSession: async () => ({ data: null, error: null }),
      });

      const result = await handleAuthCreateSession(
        signRequest(
          id,
          'authCreateSession',
          basePayload({
            essid: HOP_ESSID,
            target_ip: hop.ip,
            username: 'root',
            password: 'whatever',
            caller_machine_id: machineIdForLanHost(hop, HOP_ESSID),
          }),
        ),
        deps,
      );

      // Named-box-with-no-session is the shared L1 refusal, distinct from a crafted
      // network — the error, not just the status, is what tells them apart.
      expect(result).toEqual({ status: 403, body: { error: 'no_session' } });
      expect(insertSession).not.toHaveBeenCalled();
    });
  });

  it('writes no auth.log line when the target host is unreachable (nothing to log on)', async () => {
    const id = generateIdentity();
    const envelope = signRequest(
      id,
      'authCreateSession',
      basePayload({ target_ip: '10.255.255.254', username: 'root', password: 'x' }),
    );
    const { deps, appendLog } = makeDeps();

    await handleAuthCreateSession(envelope, deps);

    expect(appendLog).not.toHaveBeenCalled();
  });

  it('does not let a logging failure break (or fabricate) a successful auth', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const { deps, insertSession } = makeDeps({
      appendLog: async () => {
        throw new Error('log write exploded');
      },
    });

    const result = await handleAuthCreateSession(validEnvelope(id, host, 'root'), deps);

    expect(result).toEqual({ status: 200, body: { ok: true, userType: 'root' } });
    expect(insertSession).toHaveBeenCalledTimes(1);
  });

  // The own-LAN `.1` gateway is the player's ROUTER — a journal-backed box with a
  // root-only passwd seeded by the owner key. A login there must validate against
  // the SEEDED ADMIN PW and land on `computeApGatewayId`, not a regenerated sibling.
  it('logs into the OWN ROUTER at .1 with the seeded admin pw — root session on the router id', async () => {
    const id = generateIdentity();
    const router = routerHostFor();
    const envelope = signRequest(
      id,
      'authCreateSession',
      basePayload({
        target_ip: router.ip,
        username: 'root',
        password: plaintextFor(seedApGatewayAdminHash(ESSID)),
      }),
    );
    const { deps, insertSession } = makeDeps();

    const result = await handleAuthCreateSession(envelope, deps);

    expect(result).toEqual({ status: 200, body: { ok: true, userType: 'root' } });
    const row = insertSession.mock.calls[0]![0];
    expect(row.machine_id).toBe(computeApGatewayId(ESSID));
    expect(row.credentials).toEqual({ username: 'root', userType: 'root' });
    expect(row.kind).toBe('ssh');
    expect(row.essid).toBe(ESSID);
  });

  it('rejects a wrong router admin password with 401 and never inserts', async () => {
    const id = generateIdentity();
    const router = routerHostFor();
    const envelope = signRequest(
      id,
      'authCreateSession',
      basePayload({
        target_ip: router.ip,
        username: 'root',
        password: 'definitely-not-the-admin-pw',
      }),
    );
    const { deps, insertSession } = makeDeps();

    const result = await handleAuthCreateSession(envelope, deps);

    expect(result).toEqual({ status: 401, body: { error: 'invalid_credentials' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('rejects a guest login on the router even with the would-be NPC password (router is root-only)', async () => {
    const id = generateIdentity();
    const router = routerHostFor();
    // The password a generic machine FS WOULD seed for `guest` at this coordinate —
    // accepting it would prove the handler built a sibling machine FS, not the
    // root-only router FS, for a `.1` target.
    const wouldBeGuestPw = passwordFor(buildRemoteHostFs(ESSID, router), 'guest');
    const envelope = signRequest(
      id,
      'authCreateSession',
      basePayload({ target_ip: router.ip, username: 'guest', password: wouldBeGuestPw }),
    );
    const { deps, insertSession } = makeDeps();

    const result = await handleAuthCreateSession(envelope, deps);

    expect(result).toEqual({ status: 401, body: { error: 'invalid_credentials' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  // The inner gateway is a SECOND router on the own LAN. A login there must validate
  // against ITS OWN octet-seeded admin pw and land on a machine id DISTINCT from the
  // edge router — proving the two routers no longer alias.
  it('logs into the INNER GATEWAY with its own octet-seeded admin pw — root session on a distinct id', async () => {
    const id = generateIdentity();
    const inner = innerGatewayHostFor();
    const octet = Number(inner.ip.split('.')[3]);
    const envelope = signRequest(
      id,
      'authCreateSession',
      basePayload({
        target_ip: inner.ip,
        username: 'root',
        password: plaintextFor(seedInnerGatewayAdminHash(ESSID, octet)),
      }),
    );
    const { deps, insertSession } = makeDeps();

    const result = await handleAuthCreateSession(envelope, deps);

    expect(result).toEqual({ status: 200, body: { ok: true, userType: 'root' } });
    const row = insertSession.mock.calls[0]![0];
    expect(row.machine_id).toBe(computeInnerGatewayId(ESSID, octet));
    expect(row.machine_id).not.toBe(computeApGatewayId(ESSID));
    expect(row.credentials).toEqual({ username: 'root', userType: 'root' });
  });

  it('rejects a wrong admin password on the inner gateway with 401 and never inserts', async () => {
    const id = generateIdentity();
    const inner = innerGatewayHostFor();
    const envelope = signRequest(
      id,
      'authCreateSession',
      basePayload({ target_ip: inner.ip, username: 'root', password: 'not-the-inner-pw' }),
    );
    const { deps, insertSession } = makeDeps();

    const result = await handleAuthCreateSession(envelope, deps);

    expect(result).toEqual({ status: 401, body: { error: 'invalid_credentials' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  // A switch is the second inner-gateway device type on the own LAN. A login there
  // must validate against ITS OWN octet-seeded admin pw and land on a machine id
  // DISTINCT from BOTH the edge router and the inner router — its own box, its own
  // /etc/passwd, never an alias.
  it('logs into a SWITCH with its octet-seeded admin pw — root session on a distinct inner-gateway id', async () => {
    const id = generateIdentity();
    const device = generateHomeLan(ESSID).hosts.find(
      (host) => host.kind === 'switch',
    );
    if (device === undefined) throw new Error('no switch on LAN');
    const octet = Number(device.ip.split('.')[3]);
    const innerOctet = Number(innerGatewayHostFor().ip.split('.')[3]);
    const envelope = signRequest(
      id,
      'authCreateSession',
      basePayload({
        target_ip: device.ip,
        username: 'root',
        password: plaintextFor(seedInnerGatewayAdminHash(ESSID, octet)),
      }),
    );
    const { deps, insertSession } = makeDeps();

    const result = await handleAuthCreateSession(envelope, deps);

    expect(result).toEqual({ status: 200, body: { ok: true, userType: 'root' } });
    const row = insertSession.mock.calls[0]![0];
    expect(row.machine_id).toBe(computeInnerGatewayId(ESSID, octet));
    expect(row.machine_id).not.toBe(computeApGatewayId(ESSID));
    expect(row.machine_id).not.toBe(computeInnerGatewayId(ESSID, innerOctet));
    expect(row.credentials).toEqual({ username: 'root', userType: 'root' });
  });

  it('rejects a wrong admin password on the switch with 401 and never inserts', async () => {
    const id = generateIdentity();
    const device = generateHomeLan(ESSID).hosts.find(
      (host) => host.kind === 'switch',
    );
    if (device === undefined) throw new Error('no switch on LAN');
    const envelope = signRequest(
      id,
      'authCreateSession',
      basePayload({ target_ip: device.ip, username: 'root', password: 'not-the-switch-pw' }),
    );
    const { deps, insertSession } = makeDeps();

    const result = await handleAuthCreateSession(envelope, deps);

    expect(result).toEqual({ status: 401, body: { error: 'invalid_credentials' } });
    expect(insertSession).not.toHaveBeenCalled();
  });
});

/**
 * A bricked box is dark on EVERY interface, not just the WAN.
 *
 * The public paths (`resolvePublicScan`, `authCreateSessionPublic`) already refuse a
 * host whose `/boot` kernel has been tombstoned, so a bricked AP gateway takes its
 * public IP dark. This handler serves the INSIDE of the LAN — `ssh root@<.1>` and
 * `ssh <user>@<npc>` from an occupant — and used to authenticate against the purely
 * regenerated base FS, which cannot carry a tombstone. A bricked gateway therefore
 * kept serving ssh to every occupant of its own network.
 *
 * That matters more since the gateway became one shared machine per ESSID: the brick
 * is a permanent, world-visible scar, so the box has to be unreachable from the LAN
 * too. What survives a gateway brick is the NETWORK, not the box — the ESSID keeps
 * broadcasting, occupants keep reaching each other (`authCreateSessionSameLan`), and
 * joins keep working. Radio and switching outlive the router.
 */
describe('handleAuthCreateSession — a bricked own-LAN host is dark from inside the LAN', () => {
  /** A root `rm /boot/vmlinuz` tombstone on the host's shared journal — replayed over
   *  its seeded base it deletes the kernel, so `canBoot` fails and the box is dark. */
  const bootTombstone = (writerKey: string): OwnerPatchRow => ({
    path: '/boot/vmlinuz',
    content: null,
    owner: 'root',
    permissions: null,
    node_type: null,
    updated_at: '2026-07-26T00:00:00.000Z',
    writer_key: writerKey,
  });

  it('refuses ssh to a bricked AP gateway even with the correct seeded admin password', async () => {
    const id = generateIdentity();
    const router = routerHostFor();
    const envelope = signRequest(
      id,
      'authCreateSession',
      basePayload({
        target_ip: router.ip,
        username: 'root',
        password: plaintextFor(seedApGatewayAdminHash(ESSID)),
      }),
    );
    const { deps, insertSession } = makeDeps({
      findPatches: async () => ({ data: [bootTombstone(id.publicKeyHex)], error: null }),
    });

    const result = await handleAuthCreateSession(envelope, deps);

    expect(result).toEqual({ status: 404, body: { error: 'host_unreachable' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('reads the journal of the machine the target resolves to — the gateway id, not a sibling', async () => {
    const id = generateIdentity();
    const router = routerHostFor();
    const envelope = signRequest(
      id,
      'authCreateSession',
      basePayload({
        target_ip: router.ip,
        username: 'root',
        password: plaintextFor(seedApGatewayAdminHash(ESSID)),
      }),
    );
    const { deps, findPatches } = makeDeps();

    await handleAuthCreateSession(envelope, deps);

    expect(findPatches).toHaveBeenCalledWith({ machine_id: computeApGatewayId(ESSID) });
  });

  it('refuses ssh to a bricked NPC host on the LAN — the same defect, any host kind', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const { deps, insertSession } = makeDeps({
      findPatches: async () => ({ data: [bootTombstone(id.publicKeyHex)], error: null }),
    });

    const result = await handleAuthCreateSession(validEnvelope(id, host, 'root'), deps);

    expect(result).toEqual({ status: 404, body: { error: 'host_unreachable' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('leaves no auth.log line on a bricked host — a dark box records nothing', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const { deps, appendLog } = makeDeps({
      findPatches: async () => ({ data: [bootTombstone(id.publicKeyHex)], error: null }),
    });

    await handleAuthCreateSession(validEnvelope(id, host, 'root'), deps);

    expect(appendLog).not.toHaveBeenCalled();
  });

  it('still logs in when the journal carries writes that are NOT a boot tombstone', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const unrelatedWrite: OwnerPatchRow = {
      path: '/home/notes.txt',
      content: 'a write that leaves the kernel intact',
      owner: 'root',
      permissions: null,
      node_type: 'file',
      updated_at: '2026-07-26T00:00:00.000Z',
      writer_key: id.publicKeyHex,
    };
    const { deps, insertSession } = makeDeps({
      findPatches: async () => ({ data: [unrelatedWrite], error: null }),
    });

    const result = await handleAuthCreateSession(validEnvelope(id, host, 'root'), deps);

    expect(result).toEqual({ status: 200, body: { ok: true, userType: 'root' } });
    expect(insertSession).toHaveBeenCalledTimes(1);
  });

  it('fails the login with 500 when the journal read errors — never a false login or false dark', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const { deps, insertSession } = makeDeps({
      findPatches: async () => ({ data: null, error: new Error('journal unavailable') }),
    });

    const result = await handleAuthCreateSession(validEnvelope(id, host, 'root'), deps);

    expect(result).toEqual({ status: 500, body: { error: 'patches_lookup_failed' } });
    expect(insertSession).not.toHaveBeenCalled();
  });
});

describe('a door with no credential behind it', () => {
  const BACKDOOR_PORT = 4444;

  /** A listener somebody left on the target, as its journal carries it. */
  const planted = (writerKey: string, content: string, port = BACKDOOR_PORT): OwnerPatchRow => ({
    path: listenerPidfilePath(port),
    content,
    owner: 'root',
    permissions: PIDFILE_PERMISSIONS,
    node_type: 'file',
    updated_at: '2026-08-17T00:00:00.000Z',
    writer_key: writerKey,
  });

  const listener = (over: Partial<Listener> = {}): string =>
    formatListenerContent({ port: BACKDOOR_PORT, user: 'mallory', userType: 'user', ...over });

  /** A knock on a backdoor. The envelope still carries `username: 'root'` from the
   *  base payload — deliberately, because what the caller says about themselves is
   *  exactly what this door has to ignore. */
  const knock = (
    id: ReturnType<typeof generateIdentity>,
    host: LanHost,
    over: Record<string, unknown> = {},
  ) =>
    signRequest(
      id,
      'authCreateSession',
      basePayload({
        session_id: 'nc-1700000000000',
        target_ip: host.ip,
        kind: 'nc',
        port: BACKDOOR_PORT,
        ...over,
      }),
    );

  /** A box the WORLD left a listener on — the network as well as the host, because a
   *  home LAN of eight machines rolling a tenth often has none, which is the rate
   *  working rather than a fault. Nothing in the journal supplies this one: it is in
   *  the tree the generator built. */
  const worldsOwnBackdoor = (): {
    readonly essid: string;
    readonly host: LanHost;
    readonly listener: Listener;
  } => {
    const carrier = ['BEAN-THERE-WIFI', 'NAKATOMI-PLAZA', 'SHINRA-5G']
      .flatMap((essid) =>
        generateHomeLan(essid).hosts.flatMap((host) =>
          readRunningProcesses(buildRemoteHostFs(essid, host)).flatMap((running) =>
            running.kind === 'listener' ? [{ essid, host, listener: running }] : [],
          ),
        ),
      )
      .at(0);
    if (carrier === undefined) throw new Error('no generated listener on any sampled network');
    return carrier;
  };

  it('opens the doors the WORLD left behind, not only the ones a player planted', async () => {
    // Every other test here hands the listener to the gate through the journal. This
    // one takes a box exactly as the generator made it, with an empty journal, because
    // a door the world planted is only a door if the gate reads the box's own tree —
    // and that is the one link between generating a backdoor and being able to walk
    // through it that nothing else covers.
    const id = generateIdentity();
    const { essid, host, listener } = worldsOwnBackdoor();
    // Stand the caller on the carrier's own network — that is the LAN the backdoor is on.
    const { deps, insertSession } = makeDeps({
      findHomeVantage: async () => ({ data: { essid, octet: HOME_OCTET }, error: null }),
    });

    const result = await handleAuthCreateSession(
      knock(id, host, { essid, port: listener.port }),
      deps,
    );

    expect(result.status).toBe(200);
    expect(insertSession).toHaveBeenCalledWith(
      expect.objectContaining({
        credentials: { username: listener.user, userType: 'user' },
        kind: 'nc',
      }),
    );
  });

  it('opens a session as whoever left the listener, with nothing asked for', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const { deps, insertSession } = makeDeps({
      findPatches: async () => ({ data: [planted(id.publicKeyHex, listener())], error: null }),
    });

    const result = await handleAuthCreateSession(knock(id, host), deps);

    expect(result.status).toBe(200);
    expect(insertSession).toHaveBeenCalledWith(
      expect.objectContaining({
        credentials: { username: 'mallory', userType: 'user' },
        kind: 'nc',
      }),
    );
  });

  it('resolves localhost to the box the shell stands on, opening a listener left on the hop', async () => {
    // On a hop the box the shell is on is REMOTE: the client cannot read its /var/run, so
    // it sends loopback for the server to resolve to that box — the data doors' own reading
    // of what "here" means. The listener was planted on the hop; the session lands on it.
    const HOP_ESSID = 'RIDGEMONT-OFFICE';
    const hop = generateHomeLan(HOP_ESSID).hosts.find((candidate) => candidate.kind === 'machine');
    if (hop === undefined) throw new Error('no hop machine');
    const hopMachineId = machineIdForLanHost(hop, HOP_ESSID);
    const id = generateIdentity();
    const { deps, insertSession } = makeDeps({
      findActiveSession: async () => ({
        data: { username: 'root', userType: 'root', essid: HOP_ESSID },
        error: null,
      }),
      findPatches: async () => ({ data: [planted(id.publicKeyHex, listener())], error: null }),
    });

    const result = await handleAuthCreateSession(
      knock(id, hop, { essid: HOP_ESSID, target_ip: '127.0.0.1', caller_machine_id: hopMachineId }),
      deps,
    );

    expect(result.status).toBe(200);
    expect(insertSession).toHaveBeenCalledWith(
      expect.objectContaining({
        machine_id: hopMachineId,
        credentials: { username: 'mallory', userType: 'user' },
        kind: 'nc',
      }),
    );
  });

  it('refuses localhost from a caller the network cannot place at an address', async () => {
    // A hop the server cannot place — a player box whose owner left, holding no lease —
    // has no box for loopback to name, so there is nothing to knock on.
    const HOP_ESSID = 'RIDGEMONT-OFFICE';
    const host = targetHostFor();
    const id = generateIdentity();
    const { deps, insertSession } = makeDeps({
      findActiveSession: async () => ({
        data: { username: 'root', userType: 'root', essid: HOP_ESSID },
        error: null,
      }),
      // Not a generated LAN box (no reachable segment) and holding no lease: unplaceable.
      findWorkstationLease: async () => ({ data: null, error: null }),
      findPatches: async () => ({ data: [planted(id.publicKeyHex, listener())], error: null }),
    });

    const result = await handleAuthCreateSession(
      knock(id, host, {
        essid: HOP_ESSID,
        target_ip: '127.0.0.1',
        caller_machine_id: 'absent-player-ws',
      }),
      deps,
    );

    expect(result).toEqual({ status: 404, body: { error: 'host_unreachable' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('shuts a listener on a port the owner closed, and leaves the ones beside it open', async () => {
    // This door is found through the pidfile rather than through the port readers, so a
    // filter honoured for ssh alone would leave an owner's own rule stepped over by
    // whatever an attacker left running behind it.
    //
    // TWO listeners, one port denied: a gate asking "is anything open on this box?"
    // rather than "is THIS port open?" answers the same for both, and the box still has
    // a door the correct implementation must never reach through the closed one.
    const openPort = BACKDOOR_PORT + 1;
    const id = generateIdentity();
    const host = targetHostFor();
    const { deps, insertSession } = makeDeps({
      findPatches: async () => ({
        data: [
          planted(id.publicKeyHex, listener()),
          planted(id.publicKeyHex, listener({ port: openPort }), openPort),
          {
            path: asAbsPath('/etc/iptables/rules.v4'),
            content: `deny ${BACKDOOR_PORT}\n`,
            owner: 'root',
            permissions: null,
            node_type: 'file' as const,
            updated_at: '2026-08-17T00:00:00.000Z',
            writer_key: id.publicKeyHex,
          },
        ],
        error: null,
      }),
    });

    const closed = await handleAuthCreateSession(knock(id, host), deps);
    const open = await handleAuthCreateSession(knock(id, host, { port: openPort }), deps);

    expect(closed.status).toBe(404);
    expect(open.status).toBe(200);
    expect(insertSession).toHaveBeenCalledTimes(1);
  });

  it('reads the tier off the pidfile rather than defaulting it', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const { deps, insertSession } = makeDeps({
      findPatches: async () => ({
        data: [planted(id.publicKeyHex, listener({ user: 'root', userType: 'root' }))],
        error: null,
      }),
    });

    await handleAuthCreateSession(knock(id, host), deps);

    expect(insertSession).toHaveBeenCalledWith(
      expect.objectContaining({ credentials: { username: 'root', userType: 'root' } }),
    );
  });

  it('records nothing anywhere — there is no daemon behind a backdoor to write a line', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const { deps, appendLog } = makeDeps({
      findPatches: async () => ({ data: [planted(id.publicKeyHex, listener())], error: null }),
    });

    await handleAuthCreateSession(knock(id, host), deps);

    expect(appendLog).not.toHaveBeenCalled();
  });

  it('hands back who came in, so the client never has to guess the name', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const { deps } = makeDeps({
      findPatches: async () => ({ data: [planted(id.publicKeyHex, listener())], error: null }),
    });

    const result = await handleAuthCreateSession(knock(id, host), deps);

    expect(result).toEqual({
      status: 200,
      body: { ok: true, username: 'mallory', userType: 'user' },
    });
  });

  it('opens nothing when the row will not persist — a shell with no session behind it is worse than a refusal', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const { deps } = makeDeps({
      findPatches: async () => ({ data: [planted(id.publicKeyHex, listener())], error: null }),
      insertSession: async () => ({ error: new Error('db down') }),
    });

    const result = await handleAuthCreateSession(knock(id, host), deps);

    expect(result).toEqual({ status: 500, body: { error: 'insert_failed' } });
  });

  it('refuses a password door that sent no credential, in the words a wrong one gets', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const { deps, insertSession } = makeDeps();
    const envelope = signRequest(
      id,
      'authCreateSession',
      basePayload({ target_ip: host.ip, username: undefined, password: undefined }),
    );

    const result = await handleAuthCreateSession(envelope, deps);

    expect(result).toEqual({ status: 401, body: { error: 'invalid_credentials' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('is no door onto a port a real service is answering on', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const sshPort = readOpenPorts(buildRemoteHostFs(ESSID, host)).find(
      (open) => open.service === 'ssh',
    )?.port;
    const { deps, insertSession } = makeDeps({
      findPatches: async () => ({ data: [planted(id.publicKeyHex, listener())], error: null }),
    });

    const result = await handleAuthCreateSession(knock(id, host, { port: sshPort }), deps);

    expect(result).toEqual({ status: 404, body: { error: 'service_not_running' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('is no door onto a port nothing is holding', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const { deps, insertSession } = makeDeps({
      findPatches: async () => ({ data: [planted(id.publicKeyHex, listener())], error: null }),
    });

    const result = await handleAuthCreateSession(knock(id, host, { port: 9999 }), deps);

    expect(result).toEqual({ status: 404, body: { error: 'service_not_running' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('is no door when the pidfile claims a tier the world does not have', async () => {
    const id = generateIdentity();
    const host = targetHostFor();
    const { deps, insertSession } = makeDeps({
      findPatches: async () => ({
        data: [planted(id.publicKeyHex, `nc:port=${BACKDOOR_PORT},user=mallory,userType=wizard`)],
        error: null,
      }),
    });

    const result = await handleAuthCreateSession(knock(id, host), deps);

    expect(result).toEqual({ status: 404, body: { error: 'service_not_running' } });
    expect(insertSession).not.toHaveBeenCalled();
  });
});


/**
 * A filtered port is not a door, whichever kind of door it would have been.
 *
 * `reachDoor` is the one gate ssh and a planted backdoor both pass, at every vantage —
 * the caller's own LAN, a fellow occupant, and the world through a forward. A filter
 * honoured for the daemon but not the listener would leave the owner's `iptables` rule
 * quietly stepped over by whatever an attacker left running there.
 */
describe('a host that filters the port its ssh answers on', () => {
  const filtering = (rules: string): Partial<AuthCreateSessionDeps> => ({
    findPatches: async () => ({
      data: [
        {
          path: asAbsPath('/etc/iptables/rules.v4'),
          content: rules,
          owner: 'root',
          permissions: null,
          node_type: 'file',
          updated_at: '2026-06-07T14:00:00.000Z',
          writer_key: 'b'.repeat(64),
        },
      ],
      error: null,
    }),
  });

  it('refuses a login on a port it closed to the network', async () => {
    const identity = generateIdentity();
    const host = targetHostFor();
    const { deps, insertSession } = makeDeps(
      filtering(`deny ${SERVICE_CATALOG.ssh.defaultPort}\n`),
    );

    const result = await handleAuthCreateSession(validEnvelope(identity, host, 'root'), deps);

    // The same answer a box that never ran sshd gives. Credentials are never reached,
    // so a filtered box cannot be told from a serviceless one by trying a password.
    expect(result.status).toBe(404);
    expect(insertSession).not.toHaveBeenCalled();
  });

  it('still admits a login on every port it left open', async () => {
    const identity = generateIdentity();
    const host = targetHostFor();
    const { deps } = makeDeps(filtering('deny 8080\n'));

    const result = await handleAuthCreateSession(validEnvelope(identity, host, 'root'), deps);

    expect(result.status).toBe(200);
  });

  it('admits localhost typed on the box itself — the filter closes the port to the network only', async () => {
    const identity = generateIdentity();
    const host = targetHostFor();
    const { deps } = makeDeps({
      ...filtering(`deny ${SERVICE_CATALOG.ssh.defaultPort}\n`),
      findActiveSession: async () => ({
        data: { username: 'root', userType: 'root', essid: ESSID },
        error: null,
      }),
    });

    const result = await handleAuthCreateSession(
      validEnvelope(identity, host, 'root', {
        target_ip: '127.0.0.1',
        caller_machine_id: machineIdForLanHost(host, ESSID),
      }),
      deps,
    );

    expect(result.status).toBe(200);
  });
});

/**
 * A box on a deep layer stands on that layer, and a gateway stands on the layer it
 * fronts, so a shell on either reaches the boxes there by address — no forward needed.
 * Every layer above is reached too, out through the gateways on the way up. The server
 * works the layer out from the box the caller names, and logs the login under the
 * address that box is seen at there: its own on its layer, the layer's `.1` from the
 * gateway fronting it, the gateway's from below. Whoever does not reach the layer finds
 * no host at all, and nothing is written.
 */
describe('handleAuthCreateSession — a box on a deep layer the caller reaches', () => {
  // Three gateways deep: an inner router on the LAN, a deep router behind it, and a
  // second deep router behind that — plus a switch on the LAN fronting a layer of its own.
  const links = chainLinks(ESSID);
  const [inner, middle] = links;
  const lanSwitch = links.find((link) => link.host.kind === 'switch');
  if (inner === undefined || middle === undefined || lanSwitch === undefined) {
    throw new Error(`${ESSID} has no such chain`);
  }
  const layerOf = (link: ChainLink) =>
    generateDeepLayer(
      ESSID,
      { machineId: link.machineId, kind: link.host.kind },
      { hangsChild: link.hangsChild },
    );
  const INNER_LAYER = layerOf(inner);
  const MIDDLE_LAYER = layerOf(middle);
  const SWITCH_LAYER = layerOf(lanSwitch);
  const INNER_LAYER_HOST_ID = hostMachineId(INNER_LAYER.host, ESSID);
  const MIDDLE_LAYER_HOST_ID = hostMachineId(MIDDLE_LAYER.host, ESSID);
  const LAYER_DOT_ONE = `${INNER_LAYER.subnet}.1`;

  /** A caller whose only place is the shell they hold; they occupy no network. */
  const shellHeld = (): Partial<AuthCreateSessionDeps> => ({
    findActiveSession: async () => ({
      data: { username: 'root', userType: 'root', essid: ESSID },
      error: null,
    }),
    findHomeVantage: async () => ({ data: null, error: null }),
  });

  const loginTo = (
    target: LanHost,
    targetFs: Directory,
    callerMachineId: string | undefined,
    password = passwordFor(targetFs, 'root'),
  ) =>
    signRequest(
      generateIdentity(),
      'authCreateSession',
      basePayload({
        target_ip: target.ip,
        username: 'root',
        password,
        ...(callerMachineId === undefined ? {} : { caller_machine_id: callerMachineId }),
      }),
    );

  const npcFs = (layer: { readonly host: LanHost }) => buildDeepHostFs(ESSID, layer.host);
  const middleFs = resolveDeepGatewayIdentity(
    ESSID,
    inner.machineId,
    middle.host.ip,
    middle.host.kind,
  ).baseFs;

  it('lands on a host on the layer a gateway fronts, logged from that layer’s .1', async () => {
    const { deps, insertSession, appendLog } = makeDeps(shellHeld());

    const result = await handleAuthCreateSession(
      loginTo(INNER_LAYER.host, npcFs(INNER_LAYER), inner.machineId),
      deps,
    );

    expect(result).toEqual({ status: 200, body: { ok: true, userType: 'root' } });
    expect(insertSession.mock.calls[0]![0]).toMatchObject({
      machine_id: INNER_LAYER_HOST_ID,
      source_ip: LAYER_DOT_ONE,
      essid: ESSID,
    });
    expect(appendLog.mock.calls[0]![0]).toMatchObject({
      machine_id: INNER_LAYER_HOST_ID,
      path: AUTH_LOG_PATH,
      writer_key: apGatewayLogWriterKey(ESSID),
      text: `${expectedSshdLine(INNER_LAYER.host, 'success', 'root', LAYER_DOT_ONE)}\n`,
    });
  });

  /** `localhost` typed in a shell on `callerMachineId`, as root with `targetFs`'s password. */
  const loopbackFrom = (callerMachineId: string, targetFs: Directory) =>
    signRequest(
      generateIdentity(),
      'authCreateSession',
      basePayload({
        target_ip: '127.0.0.1',
        username: 'root',
        password: passwordFor(targetFs, 'root'),
        caller_machine_id: callerMachineId,
      }),
    );

  it('resolves localhost to the deep box itself, not the gateway it reaches the LAN through', async () => {
    const { deps, insertSession, appendLog } = makeDeps(shellHeld());

    const result = await handleAuthCreateSession(
      loopbackFrom(INNER_LAYER_HOST_ID, npcFs(INNER_LAYER)),
      deps,
    );

    expect(result.status).toBe(200);
    expect(insertSession.mock.calls[0]![0]).toMatchObject({
      machine_id: INNER_LAYER_HOST_ID,
      source_ip: '127.0.0.1',
    });
    expect(appendLog.mock.calls[0]![0]).toMatchObject({
      machine_id: INNER_LAYER_HOST_ID,
      text: `${expectedSshdLine(INNER_LAYER.host, 'success', 'root', '127.0.0.1')}\n`,
    });
  });

  it('lands on the gateway beside a deep host, logged from the host’s own address', async () => {
    const { deps, insertSession, appendLog } = makeDeps(shellHeld());

    const result = await handleAuthCreateSession(
      loginTo(middle.host, middleFs, INNER_LAYER_HOST_ID),
      deps,
    );

    expect(result.status).toBe(200);
    expect(insertSession.mock.calls[0]![0]).toMatchObject({
      machine_id: middle.machineId,
      source_ip: INNER_LAYER.host.ip,
    });
    expect(appendLog.mock.calls[0]![0].text).toContain(`from ${INNER_LAYER.host.ip}`);
  });

  it('reaches the layer above from a box two layers down, logged as the gateway between', async () => {
    const { deps, insertSession, appendLog } = makeDeps(shellHeld());

    const result = await handleAuthCreateSession(
      loginTo(INNER_LAYER.host, npcFs(INNER_LAYER), MIDDLE_LAYER_HOST_ID),
      deps,
    );

    expect(result.status).toBe(200);
    expect(insertSession.mock.calls[0]![0].machine_id).toBe(INNER_LAYER_HOST_ID);
    expect(appendLog.mock.calls[0]![0].text).toContain(`from ${middle.host.ip}`);
  });

  it('logs a refused password on the layer host and opens no session', async () => {
    const { deps, insertSession, appendLog } = makeDeps(shellHeld());

    const result = await handleAuthCreateSession(
      loginTo(INNER_LAYER.host, npcFs(INNER_LAYER), inner.machineId, 'not-the-password'),
      deps,
    );

    expect(result).toEqual({ status: 401, body: { error: 'invalid_credentials' } });
    expect(insertSession).not.toHaveBeenCalled();
    expect(appendLog.mock.calls[0]![0].text).toBe(
      `${expectedSshdLine(INNER_LAYER.host, 'failure', 'root', LAYER_DOT_ONE)}\n`,
    );
  });

  it('finds a bricked layer host dark, logging nothing', async () => {
    const tombstone: OwnerPatchRow = {
      path: '/boot/vmlinuz',
      content: null,
      owner: 'root',
      permissions: null,
      node_type: null,
      updated_at: '2026-07-26T00:00:00.000Z',
      writer_key: apGatewayLogWriterKey(ESSID),
    };
    const { deps, insertSession, appendLog } = makeDeps({
      ...shellHeld(),
      findPatches: async ({ machine_id }) => ({
        data: machine_id === INNER_LAYER_HOST_ID ? [tombstone] : [],
        error: null,
      }),
    });

    const result = await handleAuthCreateSession(
      loginTo(INNER_LAYER.host, npcFs(INNER_LAYER), inner.machineId),
      deps,
    );

    expect(result).toEqual({ status: 404, body: { error: 'host_unreachable' } });
    expect(insertSession).not.toHaveBeenCalled();
    expect(appendLog).not.toHaveBeenCalled();
  });

  it('reads only the target’s journal on a layer a router fronts — a router filters nothing', async () => {
    const { deps, findPatches } = makeDeps(shellHeld());

    await handleAuthCreateSession(
      loginTo(INNER_LAYER.host, npcFs(INNER_LAYER), inner.machineId),
      deps,
    );

    expect(findPatches.mock.calls).toEqual([[{ machine_id: INNER_LAYER_HOST_ID }]]);
  });

  it('fails the login when the layer host’s journal cannot be read', async () => {
    const { deps, insertSession } = makeDeps({
      ...shellHeld(),
      findPatches: async () => ({ data: null, error: new Error('db down') }),
    });

    const result = await handleAuthCreateSession(
      loginTo(INNER_LAYER.host, npcFs(INNER_LAYER), inner.machineId),
      deps,
    );

    expect(result).toEqual({ status: 500, body: { error: 'patches_lookup_failed' } });
    expect(insertSession).not.toHaveBeenCalled();
  });

  describe('a switch fronting the layer', () => {
    const aclPatch = (content: string): OwnerPatchRow => ({
      path: '/etc/switch/acl.conf',
      content,
      owner: 'root',
      permissions: null,
      node_type: 'file',
      updated_at: '2026-06-19T00:00:00.000Z',
      writer_key: 'a'.repeat(64),
    });
    const onSwitch = (rules: string) =>
      makeDeps({
        ...shellHeld(),
        findPatches: async ({ machine_id }) => ({
          data: machine_id === lanSwitch.machineId ? [aclPatch(rules)] : [],
          error: null,
        }),
      });

    it('refuses a port the switch denies on its layer, and lets it through once reopened', async () => {
      const denied = onSwitch('deny 22');
      const reopened = onSwitch('deny 9999');

      const refused = await handleAuthCreateSession(
        loginTo(SWITCH_LAYER.host, npcFs(SWITCH_LAYER), lanSwitch.machineId),
        denied.deps,
      );
      const admitted = await handleAuthCreateSession(
        loginTo(SWITCH_LAYER.host, npcFs(SWITCH_LAYER), lanSwitch.machineId),
        reopened.deps,
      );

      expect(refused).toEqual({ status: 404, body: { error: 'service_not_running' } });
      expect(denied.appendLog).not.toHaveBeenCalled();
      expect(admitted.status).toBe(200);
    });

    it('lets localhost through on a port the switch denies — loopback never crosses it', async () => {
      const { deps, insertSession } = onSwitch('deny 22');

      const result = await handleAuthCreateSession(
        loopbackFrom(hostMachineId(SWITCH_LAYER.host, ESSID), npcFs(SWITCH_LAYER)),
        deps,
      );

      expect(result.status).toBe(200);
      expect(insertSession.mock.calls[0]![0]).toMatchObject({
        machine_id: hostMachineId(SWITCH_LAYER.host, ESSID),
        source_ip: '127.0.0.1',
      });
    });

    it('fails the login when the switch’s journal cannot be read', async () => {
      const { deps, insertSession } = makeDeps({
        ...shellHeld(),
        findPatches: async ({ machine_id }) =>
          machine_id === lanSwitch.machineId
            ? { data: null, error: new Error('db down') }
            : { data: [], error: null },
      });

      const result = await handleAuthCreateSession(
        loginTo(SWITCH_LAYER.host, npcFs(SWITCH_LAYER), lanSwitch.machineId),
        deps,
      );

      expect(result).toEqual({ status: 500, body: { error: 'patches_lookup_failed' } });
      expect(insertSession).not.toHaveBeenCalled();
    });
  });

  describe('who finds no host there', () => {
    const unreached = async (
      target: LanHost,
      targetFs: Directory,
      callerMachineId: string | undefined,
      over: Partial<AuthCreateSessionDeps> = shellHeld(),
    ) => {
      const { deps, insertSession, appendLog, findPatches } = makeDeps(over);
      const result = await handleAuthCreateSession(
        loginTo(target, targetFs, callerMachineId),
        deps,
      );
      expect(result).toEqual({ status: 404, body: { error: 'host_unreachable' } });
      expect(insertSession).not.toHaveBeenCalled();
      expect(appendLog).not.toHaveBeenCalled();
      expect(findPatches).not.toHaveBeenCalled();
    };

    it('a caller at home on the LAN', async () => {
      await unreached(INNER_LAYER.host, npcFs(INNER_LAYER), undefined, {});
    });

    it('a shell on a box on the LAN', async () => {
      const lanBox = machineIdForLanHost(targetHostFor(), ESSID);
      await unreached(INNER_LAYER.host, npcFs(INNER_LAYER), lanBox);
    });

    it('a gateway, for the layer below the one it fronts', async () => {
      await unreached(MIDDLE_LAYER.host, npcFs(MIDDLE_LAYER), inner.machineId);
    });

    it('anyone, at a layer’s .1', async () => {
      const dotOne = { ...INNER_LAYER.host, ip: LAYER_DOT_ONE };
      await unreached(dotOne, npcFs(INNER_LAYER), INNER_LAYER_HOST_ID);
    });
  });
});
