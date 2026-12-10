import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  connectDatabase,
  runDatabaseStatement,
  authCreateServerSession,
  authCreateServerSessionInnerGateway,
  authCreateServerSessionPublic,
  authCreateServerSessionSameLan,
  authElevateServerSession,
  createServerSession,
  endServerSession,
  rebootServerMachine,
  listServerSessions,
  openServerSessionIds,
  ncConnectServerInnerGateway,
  ncConnectServerPublic,
  ncConnectServerSameLan,
  runExploit,
  postExploitLocalElevate,
  type SessionsClientDeps,
} from './sessionsApi.js';
import { generateIdentity } from '../core/identity/identity.js';
import { computeWorkstationId } from '../core/identity/workstation.js';
import { verifySignedRequest } from '../core/signedRequest/verify.js';
import { MAX_SIGNED_PAYLOAD } from '../core/signedRequest/types.js';
import { asEpochMs, asMachineId, asPlayerKeyHex } from '../core/types.js';
import { serializeTree } from '../core/filesystem/treeCodec.js';
import type { Directory, FilePermissions } from '../core/filesystem/types.js';
import type { MysqlConnectParams, Session } from '../core/commands/types.js';

const ENDPOINT = 'http://test.local/api/sessions';

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** A tiny server-served box for a step-1 script fire: a /tmp holding one planted file —
 *  enough to prove the adapter rebuilds the wire tree into a live Directory the script can
 *  read. */
const servedTree = (): Directory => {
  const world: FilePermissions = {
    read: ['guest', 'user', 'root'],
    write: ['guest', 'user', 'root'],
    execute: ['guest', 'user', 'root'],
  };
  return {
    kind: 'directory',
    owner: 'root',
    perms: world,
    entries: new Map<string, Directory>([
      [
        'tmp',
        {
          kind: 'directory',
          owner: 'root',
          perms: world,
          entries: new Map([
            ['loot.txt', { kind: 'file', owner: 'root', perms: world, content: 'planted by a player\n' }],
          ]),
        },
      ],
    ]),
  };
};

const makeDeps = (
  fetchImpl: typeof fetch,
  over: Partial<SessionsClientDeps> = {},
): SessionsClientDeps => {
  const identity = generateIdentity();
  return {
    identity,
    machineId: asMachineId(computeWorkstationId('skylab', identity.publicKeyHex)),
    endpoint: ENDPOINT,
    fetchImpl,
    ...over,
  };
};

const sessionFor = (deps: SessionsClientDeps, over: Partial<Session> = {}): Session => ({
  id: 'su-root-1700000000000',
  playerKey: asPlayerKeyHex(deps.identity.publicKeyHex),
  machineId: deps.machineId,
  username: 'root',
  userType: 'root',
  kind: 'su',
  createdAt: asEpochMs(0),
  essid: null,
  ...over,
});

const sentEnvelope = (fetchSpy: ReturnType<typeof vi.fn>, call = 0): unknown =>
  JSON.parse((fetchSpy.mock.calls[call]![1] as RequestInit).body as string);

const verifyPayload = (envelope: unknown) =>
  verifySignedRequest(envelope, z.looseObject({ action: z.string() }), {
    nonceStore: async () => ({ fresh: true }),
  });

describe('createServerSession', () => {
  it('POSTs a real signed createSession envelope with the session fields', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await createServerSession(deps, sessionFor(deps), 'seed-session');

    expect(result).toEqual({ ok: true });
    expect(fetchSpy).toHaveBeenCalledWith(
      ENDPOINT,
      expect.objectContaining({ method: 'POST', headers: { 'Content-Type': 'application/json' } }),
    );
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected a verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'createSession',
      machine_id: deps.machineId,
      session_id: 'su-root-1700000000000',
      credentials: { username: 'root', userType: 'root' },
      kind: 'su',
      parent_session_id: 'seed-session',
    });
  });

  it('sends parent_session_id null when there is no parent', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await createServerSession(deps, sessionFor(deps), null);

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected a verified envelope');
    expect((verified.payload as Record<string, unknown>).parent_session_id).toBeNull();
  });

  it('posts to /api/sessions by default when no endpoint is configured', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const identity = generateIdentity();
    // Built without `endpoint` so the adapter falls back to its DEFAULT_ENDPOINT.
    const deps: SessionsClientDeps = {
      identity,
      machineId: asMachineId(computeWorkstationId('skylab', identity.publicKeyHex)),
      fetchImpl: fetchSpy as unknown as typeof fetch,
    };

    await createServerSession(deps, sessionFor(deps), null);

    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/sessions',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('maps a 403 to a no_session result', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(403, { error: 'no_session' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await createServerSession(deps, sessionFor(deps), null)).toEqual({
      ok: false,
      error: 'no_session',
    });
  });

  it('maps a non-ok non-403 response to network_error', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(500, { error: 'insert_failed' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await createServerSession(deps, sessionFor(deps), null)).toEqual({
      ok: false,
      error: 'network_error',
    });
  });

  it('maps a thrown fetch (offline) to network_error', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('offline');
    });
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await createServerSession(deps, sessionFor(deps), null)).toEqual({
      ok: false,
      error: 'network_error',
    });
  });
});

describe('authCreateServerSession', () => {
  const params = {
    sessionId: 'ssh-root-1700000000000',
    essid: 'BEAN-THERE-WIFI',
    targetIp: '192.168.50.108',
    username: 'root',
    credential: { password: 'hunter2' },
    parentSessionId: 'su-root-1',
    callerMachineId: 'web-04-cafef00d',
  };

  it('POSTs a signed authCreateSession envelope and returns the server-derived userType', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, userType: 'root' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await authCreateServerSession(deps, params);

    expect(result).toEqual({ ok: true, userType: 'root' });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected a verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'authCreateSession',
      session_id: 'ssh-root-1700000000000',
      essid: 'BEAN-THERE-WIFI',
      target_ip: '192.168.50.108',
      username: 'root',
      password: 'hunter2',
      parent_session_id: 'su-root-1',
      caller_machine_id: 'web-04-cafef00d',
    });
    // Where the login comes from is the server's to derive from the box named.
    expect(verified.payload).not.toHaveProperty('source_ip');
  });

  it('sends a private key in place of the password when the login offers one', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, userType: 'root' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await authCreateServerSession(deps, { ...params, credential: { privateKey: 'KEY FILE' } });

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected a verified envelope');
    expect(verified.payload).toMatchObject({ username: 'root', private_key: 'KEY FILE' });
    expect(verified.payload).not.toHaveProperty('password');
  });

  it('sends the port only when the login names one, for the server to check the daemon is on it', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, userType: 'root' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await authCreateServerSession(deps, { ...params, targetIp: '127.0.0.1', port: 2222 });
    await authCreateServerSession(deps, params);

    const withPort = await verifyPayload(sentEnvelope(fetchSpy, 0));
    const without = await verifyPayload(sentEnvelope(fetchSpy, 1));
    if (!withPort.ok || !without.ok) throw new Error('expected verified envelopes');
    expect(withPort.payload).toMatchObject({ target_ip: '127.0.0.1', port: 2222 });
    expect(without.payload).not.toHaveProperty('port');
  });

  it('names no box when the shell is on the player’s own workstation', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, userType: 'root' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);
    const { callerMachineId: _standingNowhere, ...fromHome } = params;

    await authCreateServerSession(deps, fromHome);

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected a verified envelope');
    expect(verified.payload).not.toHaveProperty('caller_machine_id');
  });

  it('passes through a non-root userType (user)', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, userType: 'user' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authCreateServerSession(deps, params)).toEqual({ ok: true, userType: 'user' });
  });

  it('passes through the guest userType', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, userType: 'guest' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authCreateServerSession(deps, params)).toEqual({ ok: true, userType: 'guest' });
  });

  it('maps a 401 to invalid_credentials (bad password or unknown user)', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(401, { error: 'invalid_credentials' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authCreateServerSession(deps, params)).toEqual({
      ok: false,
      error: 'invalid_credentials',
    });
  });

  it('maps a 404 to host_unreachable', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(404, { error: 'host_unreachable' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authCreateServerSession(deps, params)).toEqual({
      ok: false,
      error: 'host_unreachable',
    });
  });

  it('maps any other non-ok status to network_error', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(500, { error: 'insert_failed' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authCreateServerSession(deps, params)).toEqual({
      ok: false,
      error: 'network_error',
    });
  });

  it('maps a 200 with a missing/garbage userType to network_error (never trusts a malformed ok)', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, userType: 'superuser' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authCreateServerSession(deps, params)).toEqual({
      ok: false,
      error: 'network_error',
    });
  });

  it('maps a thrown fetch (offline) to network_error', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('offline');
    });
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authCreateServerSession(deps, params)).toEqual({
      ok: false,
      error: 'network_error',
    });
  });
});

describe('authCreateServerSessionPublic', () => {
  const params = {
    sessionId: 'ssh-guest-1700000000000',
    target: '203.0.113.7',
    username: 'guest',
    credential: { password: 'guestpw' },
    port: 2222,
    parentSessionId: 'su-root-1',
    sourceIp: '192.168.50.23',
    callerMachineId: 'lock-5-ed4c4a78',
  };

  it('POSTs a signed authCreateSessionPublic envelope and returns the userType + owner machine id', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        userType: 'guest',
        machine_id: 'skylab-deadbeef',
        essid: 'SKYLAB-HOME',
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await authCreateServerSessionPublic(deps, params);

    expect(result).toEqual({
      ok: true,
      userType: 'guest',
      machineId: 'skylab-deadbeef',
      essid: 'SKYLAB-HOME',
    });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected a verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'authCreateSessionPublic',
      session_id: 'ssh-guest-1700000000000',
      target: '203.0.113.7',
      username: 'guest',
      password: 'guestpw',
      port: 2222,
      parent_session_id: 'su-root-1',
      source_ip: '192.168.50.23',
      caller_machine_id: 'lock-5-ed4c4a78',
    });
    // The target is a public IP resolved server-side — no own-machine scope is sent.
    expect(verified.payload).not.toHaveProperty('machine_id');
  });

  it('maps a 401 to invalid_credentials', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(401, { error: 'invalid_credentials' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authCreateServerSessionPublic(deps, params)).toEqual({
      ok: false,
      error: 'invalid_credentials',
    });
  });

  it('maps a 404 to host_unreachable', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(404, { error: 'host_unreachable' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authCreateServerSessionPublic(deps, params)).toEqual({
      ok: false,
      error: 'host_unreachable',
    });
  });

  it('maps any other non-ok status to network_error', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(500, { error: 'insert_failed' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authCreateServerSessionPublic(deps, params)).toEqual({
      ok: false,
      error: 'network_error',
    });
  });

  it('maps a 200 with a garbage userType to network_error', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, { ok: true, userType: 'superuser', machine_id: 'skylab-deadbeef' }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authCreateServerSessionPublic(deps, params)).toEqual({
      ok: false,
      error: 'network_error',
    });
  });

  it('maps a 200 with a missing machine_id to network_error (never lands a session with no target id)', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, userType: 'guest' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authCreateServerSessionPublic(deps, params)).toEqual({
      ok: false,
      error: 'network_error',
    });
  });

  it('maps a 200 that names no network to network_error (a shell must know where it stands)', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, { ok: true, userType: 'guest', machine_id: 'skylab-deadbeef' }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authCreateServerSessionPublic(deps, params)).toEqual({
      ok: false,
      error: 'network_error',
    });
  });

  it('maps a thrown fetch (offline) to network_error', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('offline');
    });
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authCreateServerSessionPublic(deps, params)).toEqual({
      ok: false,
      error: 'network_error',
    });
  });
});

describe('authCreateServerSessionSameLan', () => {
  const params = {
    sessionId: 'ssh-guest-1700000000000',
    essid: 'SHARED-LAN-WIFI',
    targetIp: '192.168.29.42',
    username: 'guest',
    credential: { password: 'guestpw' },
    port: 22,
    parentSessionId: 'shell-1',
    sourceIp: '192.168.29.50',
  };

  it('POSTs a signed authCreateSessionSameLan envelope and returns the userType + owner machine id', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, { ok: true, userType: 'guest', machine_id: 'skylab-deadbeef' }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await authCreateServerSessionSameLan(deps, params);

    // The box is on the very network the login was made across.
    expect(result).toEqual({
      ok: true,
      userType: 'guest',
      machineId: 'skylab-deadbeef',
      essid: 'SHARED-LAN-WIFI',
    });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected a verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'authCreateSessionSameLan',
      session_id: 'ssh-guest-1700000000000',
      essid: 'SHARED-LAN-WIFI',
      target_ip: '192.168.29.42',
      username: 'guest',
      password: 'guestpw',
      port: 22,
      parent_session_id: 'shell-1',
      source_ip: '192.168.29.50',
    });
    // A LAN IP is resolved through the ESSID occupancy server-side — no own-machine scope.
    expect(verified.payload).not.toHaveProperty('machine_id');
    expect(verified.payload).not.toHaveProperty('caller_machine_id');
  });

  it('names the box the login is run from, when there is one', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, { ok: true, userType: 'guest', machine_id: 'skylab-deadbeef' }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await authCreateServerSessionSameLan(deps, { ...params, callerMachineId: 'hop-box-1' });

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected a verified envelope');
    expect(verified.payload).toMatchObject({ caller_machine_id: 'hop-box-1' });
  });

  it('maps a 401 to invalid_credentials', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(401, { error: 'invalid_credentials' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authCreateServerSessionSameLan(deps, params)).toEqual({
      ok: false,
      error: 'invalid_credentials',
    });
  });

  it('maps a 404 to host_unreachable', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(404, { error: 'host_unreachable' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authCreateServerSessionSameLan(deps, params)).toEqual({
      ok: false,
      error: 'host_unreachable',
    });
  });

  it('maps a 403 (non-occupant) to network_error', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(403, { error: 'wrong_network' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authCreateServerSessionSameLan(deps, params)).toEqual({
      ok: false,
      error: 'network_error',
    });
  });

  it('maps a 200 with a garbage userType to network_error', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, { ok: true, userType: 'superuser', machine_id: 'skylab-deadbeef' }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authCreateServerSessionSameLan(deps, params)).toEqual({
      ok: false,
      error: 'network_error',
    });
  });

  it('maps a 200 with a missing machine_id to network_error (never lands a session with no target id)', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, userType: 'guest' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authCreateServerSessionSameLan(deps, params)).toEqual({
      ok: false,
      error: 'network_error',
    });
  });

  it('maps a thrown fetch (offline) to network_error', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('offline');
    });
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authCreateServerSessionSameLan(deps, params)).toEqual({
      ok: false,
      error: 'network_error',
    });
  });
});

describe('authCreateServerSessionInnerGateway', () => {
  const params = {
    sessionId: 'ssh-guest-1700000000000',
    essid: 'BEAN-THERE-WIFI',
    target: '192.168.29.25',
    username: 'guest',
    credential: { password: 'guestpw' },
    port: 2222,
    parentSessionId: 'shell-1',
    sourceIp: '192.168.29.50',
    callerMachineId: 'lock-5-ed4c4a78',
  };

  it('POSTs a signed authCreateSessionInnerGateway envelope and returns the userType + deep host id', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, { ok: true, userType: 'guest', machine_id: 'iot-cam-deadbeef' }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await authCreateServerSessionInnerGateway(deps, params);

    expect(result).toEqual({
      ok: true,
      userType: 'guest',
      machineId: 'iot-cam-deadbeef',
      essid: 'BEAN-THERE-WIFI',
    });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected a verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'authCreateSessionInnerGateway',
      session_id: 'ssh-guest-1700000000000',
      essid: 'BEAN-THERE-WIFI',
      target: '192.168.29.25',
      username: 'guest',
      password: 'guestpw',
      port: 2222,
      parent_session_id: 'shell-1',
      source_ip: '192.168.29.50',
      caller_machine_id: 'lock-5-ed4c4a78',
    });
    // The gateway + deep host are regenerated server-side from the verified key — no
    // own-machine scope on the envelope.
    expect(verified.payload).not.toHaveProperty('machine_id');
  });

  it('names no box when the caller gives none, leaving the server to place them at home', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, { ok: true, userType: 'guest', machine_id: 'iot-cam-deadbeef' }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);
    const { callerMachineId: _standingNowhere, ...fromHome } = params;

    await authCreateServerSessionInnerGateway(deps, fromHome);

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected a verified envelope');
    expect(verified.payload).not.toHaveProperty('caller_machine_id');
  });

  it('maps a 401 to invalid_credentials', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(401, { error: 'invalid_credentials' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authCreateServerSessionInnerGateway(deps, params)).toEqual({
      ok: false,
      error: 'invalid_credentials',
    });
  });

  it('maps a 404 to host_unreachable', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(404, { error: 'host_unreachable' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authCreateServerSessionInnerGateway(deps, params)).toEqual({
      ok: false,
      error: 'host_unreachable',
    });
  });

  it('maps any other non-ok status to network_error', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(500, { error: 'patches_lookup_failed' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authCreateServerSessionInnerGateway(deps, params)).toEqual({
      ok: false,
      error: 'network_error',
    });
  });

  it('maps a 200 with a garbage userType to network_error', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, { ok: true, userType: 'superuser', machine_id: 'iot-cam-deadbeef' }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authCreateServerSessionInnerGateway(deps, params)).toEqual({
      ok: false,
      error: 'network_error',
    });
  });

  it('maps a 200 with a missing machine_id to network_error (never lands a session with no target id)', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, userType: 'guest' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authCreateServerSessionInnerGateway(deps, params)).toEqual({
      ok: false,
      error: 'network_error',
    });
  });

  it('maps a thrown fetch (offline) to network_error', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('offline');
    });
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authCreateServerSessionInnerGateway(deps, params)).toEqual({
      ok: false,
      error: 'network_error',
    });
  });
});

/**
 * The exploit door sends no credential and gets a capability back, so what this
 * adapter must not do is let a SERVER fault read as a hardened target. The server's
 * two 404s are two different facts — one says the box was not there, the other says
 * nothing there opened — and everything else is a fault, not an answer about the box.
 */
describe('runExploit', () => {
  const params = {
    sessionId: 'exploit-22-1700000000000',
    essid: 'BEAN-THERE-WIFI',
    targetIp: '192.168.1.31',
    port: 22,
    callerMachineId: asMachineId('skylab-9a8b7c6d'),
    parentSessionId: 'shell-1',
  };

  it('POSTs a signed exploitCreateSession envelope carrying an address and a port and no credential', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        cve: 'CVE-2026-0184',
        severity: 'critical',
        username: 'root',
        userType: 'root',
        kind: 'exploit',
        machine_id: 'darkstar-12345678',
        essid: 'BEAN-THERE-WIFI',
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await runExploit(deps, params);

    expect(result).toEqual({
      ok: true,
      cve: 'CVE-2026-0184',
      severity: 'critical',
      username: 'root',
      userType: 'root',
      kind: 'exploit',
      // Renamed on the way in: the wire spells it as every other door does, and the shell
      // that lands is stood on the box the SERVER named rather than one derived here.
      machineId: 'darkstar-12345678',
      essid: 'BEAN-THERE-WIFI',
    });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected a verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'exploitCreateSession',
      session_id: 'exploit-22-1700000000000',
      essid: 'BEAN-THERE-WIFI',
      target_ip: '192.168.1.31',
      port: 22,
      // The box the shell stands on travels so the server can place the caller and derive
      // the source itself — the one piece of "where" the client is entitled to send.
      caller_machine_id: 'skylab-9a8b7c6d',
      parent_session_id: 'shell-1',
    });
    // Nothing about the hole travels outward: the server derives all of it. The address
    // joins that list — the server holds the lease that settles where the caller stands,
    // and the door refuses an envelope offering one, so sending it would fail the fire
    // outright rather than be ignored.
    expect(verified.payload).not.toHaveProperty('username');
    expect(verified.payload).not.toHaveProperty('password');
    expect(verified.payload).not.toHaveProperty('cve');
    expect(verified.payload).not.toHaveProperty('source_ip');
  });

  it('carries the account the shell runs as, for the modules in its home', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(404, { error: 'not_vulnerable' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await runExploit(deps, { ...params, callerAccount: 'kestrel' });

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected a verified envelope');
    expect(verified.payload).toMatchObject({ caller_account: 'kestrel' });
  });

  it('carries back the weaker grant as its own kind', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        cve: 'CVE-2026-0912',
        severity: 'medium',
        username: 'guest',
        userType: 'guest',
        kind: 'exploit_limited',
        machine_id: 'vault-87654321',
        essid: 'BEAN-THERE-WIFI',
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await runExploit(deps, params)).toMatchObject({ kind: 'exploit_limited' });
  });

  it('carries back a script that ran, rather than reading the answer as a fault', async () => {
    // An answer this adapter cannot parse falls through to `network_error`, which tells a
    // player their exploit was beaten by a patch it never reached. The blind effect is the
    // one best able to hide that, because it hands back nothing whose absence would show.
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        effect: 'script_exec',
        cve: 'CVE-2026-0269486',
        severity: 'high',
        tier: 'user',
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await runExploit(deps, params);
    expect(result).toEqual({
      ok: true,
      effect: 'script_exec',
      cve: 'CVE-2026-0269486',
      severity: 'high',
      tier: 'user',
    });
    // No `tree` key at all, not merely an undefined one: the command layer decides whether a
    // script ran by whether the answer carries a tree (`'tree' in result`), so a blind
    // success that smuggled an undefined `tree` through would send it chasing a second fire.
    expect(result).not.toHaveProperty('tree');
  });

  it('rebuilds the step-1 served box into a live tree for the script to read', async () => {
    // Step 1 of a script run: the server answers with the target as it stands, filtered to
    // the granted tier, as a wire tree. The adapter rebuilds it into the live Directory the
    // client then runs the script against — a Map, not the plain record JSON carried.
    const tree = servedTree();
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        effect: 'script_exec',
        cve: 'CVE-2026-0269486',
        severity: 'high',
        tier: 'user',
        tree: serializeTree(tree),
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await runExploit(deps, params)).toEqual({
      ok: true,
      effect: 'script_exec',
      cve: 'CVE-2026-0269486',
      severity: 'high',
      tier: 'user',
      tree,
    });
  });

  it('reads a step-1 answer whose tree did not survive the wire as a fault', async () => {
    // A tree that does not decode is as useless as any malformed answer — running a script
    // against half a box is worse than not running it — so it collapses to network_error
    // rather than handing the client a broken view.
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        effect: 'script_exec',
        cve: 'CVE-2026-0269486',
        severity: 'high',
        tier: 'user',
        tree: { kind: 'directory', owner: 'root' },
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await runExploit(deps, params)).toEqual({ ok: false, error: 'network_error' });
  });

  it('asks the server for the box when a script is ready to run', async () => {
    // The fire the tool sends once it has read the script off its OWN box: it carries
    // script_ready so the server hands back the target to run against, and no writes yet.
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        effect: 'script_exec',
        cve: 'CVE-2026-0269486',
        severity: 'high',
        tier: 'user',
        tree: serializeTree(servedTree()),
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await runExploit(deps, { ...params, arg: '/tmp/drop.js', scriptReady: true });

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected a verified envelope');
    expect(verified.payload).toMatchObject({ arg: '/tmp/drop.js', script_ready: true });
    expect(verified.payload).not.toHaveProperty('writes');
  });

  it('carries back a script hole fired with nothing to run', async () => {
    // Reveal-by-firing reaches the client as its own shape, so the tool can ask for a
    // script rather than reporting a hole that did nothing.
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        effect: 'script_exec',
        cve: 'CVE-2026-0269486',
        severity: 'high',
        tier: 'user',
        needsArg: true,
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await runExploit(deps, params)).toMatchObject({
      effect: 'script_exec',
      needsArg: true,
    });
  });

  it('sends what the script did, since that is the whole of what the fire carries', async () => {
    // The script ran on THIS side, so its writes are the entire payload of the effect. A
    // fire that dropped them would announce a break-in that changed nothing on the box.
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        effect: 'script_exec',
        cve: 'CVE-2026-0269486',
        severity: 'high',
        tier: 'user',
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await runExploit(deps, {
      ...params,
      arg: '/tmp/drop.js',
      writes: [{ path: '/tmp/dropped.txt', content: 'planted\n' }],
    });

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected a verified envelope');
    expect(verified.payload).toMatchObject({
      arg: '/tmp/drop.js',
      writes: [{ path: '/tmp/dropped.txt', content: 'planted\n' }],
    });
    // Step 2 must NOT re-send script_ready: that flag is what asks the server for the box,
    // and carrying it again would have the server serve a fresh tree instead of landing the
    // writes the script already made.
    expect(verified.payload).not.toHaveProperty('script_ready');
  });

  it('says a fire came from a script, and says nothing when it did not', async () => {
    // A script cannot stand in a shell, so the server must not open one for it.
    const fetchSpy = vi.fn(async () => jsonResponse(404, { error: 'not_vulnerable' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await runExploit(deps, { ...params, scripted: true });
    await runExploit(deps, params);

    const scripted = await verifyPayload(sentEnvelope(fetchSpy, 0));
    const typed = await verifyPayload(sentEnvelope(fetchSpy, 1));
    if (!scripted.ok || !typed.ok) throw new Error('expected verified envelopes');
    expect(scripted.payload).toMatchObject({ scripted: true });
    expect(typed.payload).not.toHaveProperty('scripted');
  });

  it('maps the refusal 404 to not_vulnerable', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(404, { error: 'not_vulnerable' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await runExploit(deps, params)).toEqual({ ok: false, error: 'not_vulnerable' });
  });

  it('keeps the unreachable 404 apart from the refusal', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(404, { error: 'host_unreachable' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await runExploit(deps, params)).toEqual({ ok: false, error: 'host_unreachable' });
  });

  it('maps a server fault to network_error rather than to a target that held', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(500, { error: 'insert_failed' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await runExploit(deps, params)).toEqual({ ok: false, error: 'network_error' });
  });

  it('maps a rejected envelope to network_error', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(401, { error: 'bad_signature' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await runExploit(deps, params)).toEqual({ ok: false, error: 'network_error' });
  });

  it('refuses to open a shell on a 200 whose body is not a grant', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        cve: 'CVE-2026-0184',
        severity: 'catastrophic',
        username: 'root',
        userType: 'root',
        kind: 'exploit',
        // Present so the SEVERITY is the only thing wrong with this body. Without it the
        // refusal would stand on two faults at once, and the day the enum stopped catching
        // this one the test would go on passing on the other.
        machine_id: 'darkstar-12345678',
        essid: 'BEAN-THERE-WIFI',
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await runExploit(deps, params)).toEqual({ ok: false, error: 'network_error' });
  });

  it('refuses a 200 that names a session kind no exploit can mint', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        cve: 'CVE-2026-0184',
        severity: 'critical',
        username: 'root',
        userType: 'root',
        kind: 'ssh',
        // As above: the KIND is the only thing wrong here, so the refusal cannot be
        // standing on a second fault that would outlive a regression in the first.
        machine_id: 'darkstar-12345678',
        essid: 'BEAN-THERE-WIFI',
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await runExploit(deps, params)).toEqual({ ok: false, error: 'network_error' });
  });

  it('refuses a grant that never says which box it landed on', async () => {
    // The box is the server's to name, and off the caller's own generated LAN there is
    // nothing here to fall back to: a player stood on a shell whose machine this side
    // cannot identify is standing nowhere the rest of the session can reason about. So a
    // body without it is malformed rather than merely thin.
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        cve: 'CVE-2026-0184',
        severity: 'critical',
        username: 'root',
        userType: 'root',
        kind: 'exploit',
        essid: 'BEAN-THERE-WIFI',
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await runExploit(deps, params)).toEqual({ ok: false, error: 'network_error' });
  });

  it('refuses a grant that never says which network the box is on', async () => {
    // A shell is a place to stand, and every network command typed into it travels from
    // that box's network. A public gateway's is not the caller's own, and only the server
    // knows which it is.
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        cve: 'CVE-2026-0184',
        severity: 'critical',
        username: 'root',
        userType: 'root',
        kind: 'exploit',
        machine_id: 'darkstar-12345678',
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await runExploit(deps, params)).toEqual({ ok: false, error: 'network_error' });
  });

  it('maps a thrown fetch (offline) to network_error', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('offline');
    });
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await runExploit(deps, params)).toEqual({ ok: false, error: 'network_error' });
  });

  it('carries back a file_read grant as the file it read, not as a shell', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        effect: 'file_read',
        cve: 'CVE-2026-0184',
        severity: 'high',
        tier: 'user',
        read: { ok: true, content: 'root:x:0:0:root:/root:/bin/bash' },
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await runExploit(deps, { ...params, arg: '/etc/passwd' })).toEqual({
      ok: true,
      effect: 'file_read',
      cve: 'CVE-2026-0184',
      severity: 'high',
      tier: 'user',
      read: { ok: true, content: 'root:x:0:0:root:/root:/bin/bash' },
    });
  });

  it('carries back a request for a path when a read hole is fired blind', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        effect: 'file_read',
        cve: 'CVE-2026-0184',
        severity: 'high',
        tier: 'user',
        needsArg: true,
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await runExploit(deps, params)).toEqual({
      ok: true,
      effect: 'file_read',
      cve: 'CVE-2026-0184',
      severity: 'high',
      tier: 'user',
      needsArg: true,
    });
  });

  it('carries back a reset as the credential it left behind, not as a shell', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        effect: 'password_reset',
        cve: 'CVE-2026-0122135',
        severity: 'low',
        tier: 'guest',
        username: 'guest',
        password: 'pwned-2135-guest',
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await runExploit(deps, params)).toEqual({
      ok: true,
      effect: 'password_reset',
      cve: 'CVE-2026-0122135',
      severity: 'low',
      tier: 'guest',
      username: 'guest',
      password: 'pwned-2135-guest',
    });
  });

  it('refuses a reset that names no password rather than announcing a lock it holds no key to', async () => {
    // The plaintext IS the prize. A body without one is not a reset, and letting it
    // through would tell the player the account had moved while handing them nothing
    // to open it with.
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        effect: 'password_reset',
        cve: 'CVE-2026-0122135',
        severity: 'low',
        tier: 'guest',
        username: 'guest',
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await runExploit(deps, params)).toEqual({ ok: false, error: 'network_error' });
  });

  it('signs the named path into the envelope, and omits it entirely when none was named', async () => {
    const named = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        effect: 'file_read',
        cve: 'CVE-2026-0184',
        severity: 'high',
        tier: 'user',
        read: { ok: true, content: '' },
      }),
    );
    await runExploit(makeDeps(named as unknown as typeof fetch), { ...params, arg: '/etc/passwd' });
    const withPath = await verifyPayload(sentEnvelope(named));
    if (!withPath.ok) throw new Error('expected a verified envelope');
    expect(withPath.payload).toMatchObject({ arg: '/etc/passwd' });

    const bare = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        cve: 'CVE-2026-0184',
        severity: 'critical',
        username: 'root',
        userType: 'root',
        kind: 'exploit',
      }),
    );
    await runExploit(makeDeps(bare as unknown as typeof fetch), params);
    const withoutPath = await verifyPayload(sentEnvelope(bare));
    if (!withoutPath.ok) throw new Error('expected a verified envelope');
    // Absent, not present-and-null: a signed key the server did not need would be a
    // field to verify, and it is how the server tells a blind fire from a targeted one.
    expect(withoutPath.payload).not.toHaveProperty('arg');
  });

  it('refuses a 200 whose read body is malformed rather than inventing an empty read', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        effect: 'file_read',
        cve: 'CVE-2026-0184',
        severity: 'high',
        tier: 'superuser',
        read: { ok: true, content: 'x' },
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await runExploit(deps, params)).toEqual({ ok: false, error: 'network_error' });
  });

  it('carries back a dir_list grant as the entries it listed, not as a shell', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        effect: 'dir_list',
        cve: 'CVE-2026-0184',
        severity: 'high',
        tier: 'user',
        list: { ok: true, entries: ['passwd', 'shadow'] },
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await runExploit(deps, { ...params, arg: '/etc' })).toEqual({
      ok: true,
      effect: 'dir_list',
      cve: 'CVE-2026-0184',
      severity: 'high',
      tier: 'user',
      list: { ok: true, entries: ['passwd', 'shadow'] },
    });
  });

  it('carries back a request for a path when a dir_list hole is fired blind', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        effect: 'dir_list',
        cve: 'CVE-2026-0184',
        severity: 'high',
        tier: 'user',
        needsArg: true,
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await runExploit(deps, params)).toEqual({
      ok: true,
      effect: 'dir_list',
      cve: 'CVE-2026-0184',
      severity: 'high',
      tier: 'user',
      needsArg: true,
    });
  });

  it('refuses a dir_list body naming a list error it does not define, rather than inventing a list', async () => {
    // `is_directory` is a file read's failure, never a directory list's — a list that
    // failed for a reason the contract does not carry is a fault, not an empty listing.
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        effect: 'dir_list',
        cve: 'CVE-2026-0184',
        severity: 'high',
        tier: 'user',
        list: { ok: false, error: 'is_directory' },
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await runExploit(deps, params)).toEqual({ ok: false, error: 'network_error' });
  });

  it('carries back a write as the bytes it planted, not as a shell', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        effect: 'file_write',
        cve: 'CVE-2026-0712758',
        severity: 'medium',
        tier: 'guest',
        write: { ok: true, bytes: 27, path: '/tmp/loot.txt' },
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(
      await runExploit(deps, {
        ...params,
        arg: '/home/attacker/loot.txt:/tmp/loot.txt',
        content: 'the combination is 12-24-36\n',
      }),
    ).toEqual({
      ok: true,
      effect: 'file_write',
      cve: 'CVE-2026-0712758',
      severity: 'medium',
      tier: 'guest',
      write: { ok: true, bytes: 27, path: '/tmp/loot.txt' },
    });
  });

  it('carries back a write the target refused, naming the path it refused', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        effect: 'file_write',
        cve: 'CVE-2026-0712758',
        severity: 'medium',
        tier: 'guest',
        write: { ok: false, error: 'permission_denied', path: '/etc/passwd' },
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await runExploit(deps, { ...params, arg: '/home/a/x:/etc/passwd', content: 'x' })).toEqual(
      {
        ok: true,
        effect: 'file_write',
        cve: 'CVE-2026-0712758',
        severity: 'medium',
        tier: 'guest',
        write: { ok: false, error: 'permission_denied', path: '/etc/passwd' },
      },
    );
  });

  it('carries back a request for a pair when a write hole is fired blind', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        effect: 'file_write',
        cve: 'CVE-2026-0712758',
        severity: 'medium',
        tier: 'guest',
        needsArg: true,
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await runExploit(deps, params)).toEqual({
      ok: true,
      effect: 'file_write',
      cve: 'CVE-2026-0712758',
      severity: 'medium',
      tier: 'guest',
      needsArg: true,
    });
  });

  it('signs the local bytes into the envelope, and omits them when the token was not a pair', async () => {
    const withBytes = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        effect: 'file_write',
        cve: 'CVE-2026-0712758',
        severity: 'medium',
        tier: 'guest',
        write: { ok: true, bytes: 4, path: '/tmp/x' },
      }),
    );
    await runExploit(makeDeps(withBytes as unknown as typeof fetch), {
      ...params,
      arg: '/home/a/x:/tmp/x',
      content: 'abcd',
    });
    const signed = await verifyPayload(sentEnvelope(withBytes));
    if (!signed.ok) throw new Error('expected a verified envelope');
    expect(signed.payload).toMatchObject({ arg: '/home/a/x:/tmp/x', content: 'abcd' });

    const bare = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        effect: 'file_read',
        cve: 'CVE-2026-0184',
        severity: 'high',
        tier: 'user',
        read: { ok: true, content: '' },
      }),
    );
    await runExploit(makeDeps(bare as unknown as typeof fetch), { ...params, arg: '/etc/passwd' });
    const withoutBytes = await verifyPayload(sentEnvelope(bare));
    if (!withoutBytes.ok) throw new Error('expected a verified envelope');
    // Absent on UNDEFINED, never on emptiness: an empty string is a real payload — it is
    // how a player plants an empty file — so dropping it for being falsy would quietly
    // turn a write into a fire that carried nothing.
    expect(withoutBytes.payload).not.toHaveProperty('content');
  });

  it('refuses a write body that names no destination rather than reporting a file it cannot point to', async () => {
    // Where the bytes landed IS the news — it is the only way the player finds the file
    // again. A body without it would have the tool print a destination of `undefined` to
    // the one person who needs to go looking.
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        effect: 'file_write',
        cve: 'CVE-2026-0712758',
        severity: 'medium',
        tier: 'guest',
        write: { ok: true, bytes: 27 },
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await runExploit(deps, params)).toEqual({ ok: false, error: 'network_error' });
  });
});

describe('postExploitLocalElevate', () => {
  const params = {
    sessionId: 'exploit-local-su-1700000000000',
    machineId: 'alice-workstation-1234',
    command: 'su',
    commandPath: '/tmp/msfconsole',
    parentSessionId: 'guest-1',
  };

  it('POSTs a signed exploitLocalElevate carrying the box, the command and the tool path, no password', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        cve: 'CVE-2026-0184',
        severity: 'critical',
        username: 'root',
        userType: 'root',
        kind: 'exploit',
        machine_id: 'alice-workstation-1234',
        essid: 'BEAN-THERE-WIFI',
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await postExploitLocalElevate(deps, params);

    expect(result).toEqual({
      ok: true,
      cve: 'CVE-2026-0184',
      severity: 'critical',
      username: 'root',
      userType: 'root',
      kind: 'exploit',
      machineId: 'alice-workstation-1234',
      essid: 'BEAN-THERE-WIFI',
    });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected a verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'exploitLocalElevate',
      session_id: 'exploit-local-su-1700000000000',
      machine_id: 'alice-workstation-1234',
      command: 'su',
      command_path: '/tmp/msfconsole',
      parent_session_id: 'guest-1',
    });
    // The whole point of the door is that no password crosses it: B's own open session is
    // the authorization, resolved server-side from the verified key. The server also refuses
    // an envelope that names a player_key, a writer_key or a userType, so sending any of them
    // would fail the fire rather than be ignored.
    expect(verified.payload).not.toHaveProperty('password');
    expect(verified.payload).not.toHaveProperty('player_key');
    expect(verified.payload).not.toHaveProperty('writer_key');
    expect(verified.payload).not.toHaveProperty('userType');
  });

  it('carries back the weaker grant as its own kind, box renamed the way the wire spells it', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        cve: 'CVE-2026-0912',
        severity: 'medium',
        username: 'guest',
        userType: 'guest',
        kind: 'exploit_limited',
        machine_id: 'alice-workstation-1234',
        essid: 'BEAN-THERE-WIFI',
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await postExploitLocalElevate(deps, params)).toMatchObject({
      kind: 'exploit_limited',
      machineId: 'alice-workstation-1234',
    });
  });

  it('carries back a non-shell effect as the effect the server named, not as a shell', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        effect: 'file_read',
        cve: 'CVE-2026-0184',
        severity: 'high',
        tier: 'user',
        read: { ok: true, content: 'root:x:0:0:root:/root:/bin/bash' },
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await postExploitLocalElevate(deps, { ...params, arg: '/etc/passwd' })).toEqual({
      ok: true,
      effect: 'file_read',
      cve: 'CVE-2026-0184',
      severity: 'high',
      tier: 'user',
      read: { ok: true, content: 'root:x:0:0:root:/root:/bin/bash' },
    });
  });

  it('forwards the third token and a script’s writes only when the fire carried them', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, { ok: true, effect: 'script_exec', cve: 'CVE-2026-0269486', severity: 'high', tier: 'user' }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await postExploitLocalElevate(deps, {
      ...params,
      arg: '/tmp/drop.js',
      content: 'payload\n',
      writes: [{ path: '/tmp/dropped.txt', content: 'planted\n' }],
    });

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected a verified envelope');
    expect(verified.payload).toMatchObject({
      arg: '/tmp/drop.js',
      content: 'payload\n',
      writes: [{ path: '/tmp/dropped.txt', content: 'planted\n' }],
    });
  });

  it('says a local fire came from a script, and says nothing when it did not', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(404, { error: 'not_vulnerable' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await postExploitLocalElevate(deps, { ...params, scripted: true });
    await postExploitLocalElevate(deps, params);

    const scripted = await verifyPayload(sentEnvelope(fetchSpy, 0));
    const typed = await verifyPayload(sentEnvelope(fetchSpy, 1));
    if (!scripted.ok || !typed.ok) throw new Error('expected verified envelopes');
    expect(scripted.payload).toMatchObject({ scripted: true });
    expect(typed.payload).not.toHaveProperty('scripted');
  });

  it('omits an absent third token rather than signing an undefined the server must verify', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        cve: 'CVE-2026-0184',
        severity: 'critical',
        username: 'root',
        userType: 'root',
        kind: 'exploit',
        machine_id: 'alice-workstation-1234',
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await postExploitLocalElevate(deps, params);

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected a verified envelope');
    expect(verified.payload).not.toHaveProperty('arg');
    expect(verified.payload).not.toHaveProperty('content');
    expect(verified.payload).not.toHaveProperty('writes');
  });

  it('maps the refusal 404 to not_vulnerable', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(404, { error: 'not_vulnerable' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await postExploitLocalElevate(deps, params)).toEqual({ ok: false, error: 'not_vulnerable' });
  });

  it('keeps the unreachable 404 apart from the refusal', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(404, { error: 'host_unreachable' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await postExploitLocalElevate(deps, params)).toEqual({ ok: false, error: 'host_unreachable' });
  });

  it('maps a server fault to network_error rather than to a box that held', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(500, { error: 'insert_failed' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await postExploitLocalElevate(deps, params)).toEqual({ ok: false, error: 'network_error' });
  });

  it('maps a rejected envelope to network_error', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(401, { error: 'bad_signature' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await postExploitLocalElevate(deps, params)).toEqual({ ok: false, error: 'network_error' });
  });

  it('refuses a 200 whose body is neither a grant nor a known effect', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, { ok: true, cve: 'CVE-2026-0184', severity: 'catastrophic', kind: 'exploit' }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await postExploitLocalElevate(deps, params)).toEqual({ ok: false, error: 'network_error' });
  });

  it('maps a thrown fetch (offline) to network_error', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('offline');
    });
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await postExploitLocalElevate(deps, params)).toEqual({ ok: false, error: 'network_error' });
  });
});

// A script's writes all travel in one signed fire, and the server refuses a request past
// the cap with a 400 that would read as a fault — so a run too big to land is told apart
// before anything leaves, at either door.
describe('an exploit fire past the signed-request cap', () => {
  type Writes = readonly { readonly path: string; readonly content: string }[];
  type Door = (deps: SessionsClientDeps, writes: Writes) => Promise<unknown>;

  const fireOverNetwork: Door = (deps, writes) =>
    runExploit(deps, {
      sessionId: 'exploit-22-1700000000000',
      essid: 'BEAN-THERE-WIFI',
      targetIp: '192.168.1.31',
      port: 22,
      callerMachineId: asMachineId('skylab-9a8b7c6d'),
      parentSessionId: 'shell-1',
      writes,
    });
  const fireLocally: Door = (deps, writes) =>
    postExploitLocalElevate(deps, {
      sessionId: 'exploit-local-su-1700000000000',
      machineId: 'alice-workstation-1234',
      command: 'su',
      commandPath: '/tmp/msfconsole',
      parentSessionId: 'guest-1',
      writes,
    });

  /** A fire through `door` whose script writes make it sign to exactly `length`
   *  characters. Every field but the written content keeps its length from one fire to
   *  the next (a 13-digit clock, a 32-hex nonce), and an `x` costs one character of
   *  JSON, so the padding is the length minus a fire writing an empty file. */
  const sizedFire = async (door: Door, length: number) => {
    const measureSpy = vi.fn(async () => jsonResponse(404, { error: 'not_vulnerable' }));
    const deps = makeDeps(measureSpy as unknown as typeof fetch);
    await door(deps, [{ path: '/tmp/dropped.txt', content: '' }]);
    const { payload } = sentEnvelope(measureSpy) as { readonly payload: string };
    const fetchSpy = vi.fn(async () => jsonResponse(404, { error: 'not_vulnerable' }));
    const writes = [{ path: '/tmp/dropped.txt', content: 'x'.repeat(length - payload.length) }];
    return {
      fire: () => door({ ...deps, fetchImpl: fetchSpy as unknown as typeof fetch }, writes),
      fetchSpy,
    };
  };

  it.each([
    ['at a host on the network', fireOverNetwork],
    ['on the box under the shell', fireLocally],
  ])('refuses a fire %s one character over the cap and sends nothing', async (_door, door) => {
    const { fire, fetchSpy } = await sizedFire(door, MAX_SIGNED_PAYLOAD + 1);

    expect(await fire()).toEqual({ ok: false, error: 'too_large' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('still sends a fire that signs to exactly the cap', async () => {
    const { fire, fetchSpy } = await sizedFire(fireOverNetwork, MAX_SIGNED_PAYLOAD);

    expect(await fire()).toEqual({ ok: false, error: 'not_vulnerable' });
    expect((sentEnvelope(fetchSpy) as { readonly payload: string }).payload).toHaveLength(
      MAX_SIGNED_PAYLOAD,
    );
  });
});

describe('authElevateServerSession', () => {
  const params = {
    sessionId: 'su-root-1700000000000',
    machineId: 'skylab-deadbeef',
    username: 'root',
    password: 'matrix1999',
    parentSessionId: 'ssh-guest-1',
    sourceIp: '192.168.50.23',
  };

  it('POSTs a signed suElevate envelope and returns the server-derived userType', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, userType: 'root' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await authElevateServerSession(deps, params);

    expect(result).toEqual({ ok: true, userType: 'root' });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected a verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'suElevate',
      session_id: 'su-root-1700000000000',
      machine_id: 'skylab-deadbeef',
      username: 'root',
      password: 'matrix1999',
      parent_session_id: 'ssh-guest-1',
      source_ip: '192.168.50.23',
    });
    // Who is switching is the server's reading of the session row, never a claim sent.
    expect(verified.payload).not.toHaveProperty('from_user');
  });

  it('passes through the guest userType', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, userType: 'guest' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authElevateServerSession(deps, params)).toEqual({ ok: true, userType: 'guest' });
  });

  it('maps a 401 to invalid_credentials (bad password or unknown user)', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(401, { error: 'invalid_credentials' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authElevateServerSession(deps, params)).toEqual({
      ok: false,
      error: 'invalid_credentials',
    });
  });

  it('maps a 404 to host_unreachable', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(404, { error: 'host_unreachable' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authElevateServerSession(deps, params)).toEqual({
      ok: false,
      error: 'host_unreachable',
    });
  });

  it('maps any other non-ok status to network_error', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(500, { error: 'insert_failed' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authElevateServerSession(deps, params)).toEqual({
      ok: false,
      error: 'network_error',
    });
  });

  it('maps a 200 with a missing/garbage userType to network_error (never trusts a malformed ok)', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, userType: 'superuser' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authElevateServerSession(deps, params)).toEqual({
      ok: false,
      error: 'network_error',
    });
  });

  it('maps a thrown fetch (offline) to network_error', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('offline');
    });
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await authElevateServerSession(deps, params)).toEqual({
      ok: false,
      error: 'network_error',
    });
  });
});

describe('endServerSession', () => {
  it('POSTs a signed endSession envelope carrying the session_id', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await endServerSession(deps, 'su-root-1700000000000');

    expect(result).toEqual({ ok: true });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected a verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'endSession',
      session_id: 'su-root-1700000000000',
    });
  });

  it('maps a 403 to a no_session result', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(403, { error: 'no_session' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await endServerSession(deps, 'su-root-1700000000000')).toEqual({
      ok: false,
      error: 'no_session',
    });
  });

  it('maps a non-ok non-403 response to network_error', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(500, { error: 'update_failed' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await endServerSession(deps, 'su-root-1700000000000')).toEqual({
      ok: false,
      error: 'network_error',
    });
  });

  it('maps a thrown fetch (offline) to network_error', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('offline');
    });
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await endServerSession(deps, 'su-root-1700000000000')).toEqual({
      ok: false,
      error: 'network_error',
    });
  });
});

describe('rebootServerMachine', () => {
  it('POSTs a signed rebootMachine envelope naming the machine, not a session', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await rebootServerMachine(deps, asMachineId('boxa-0b0b0b0b'));

    // Naming the box is what reaches a session no hop chain on this screen is
    // standing on — the whole reason this is not a series of endSession calls.
    expect(result).toEqual({ ok: true });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected a verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'rebootMachine',
      machine_id: 'boxa-0b0b0b0b',
    });
  });

  it('reports a refused reboot rather than reporting success', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(500, { error: 'update_failed' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    // The one session write whose failure the caller must see: `reboot` tells the
    // player, instead of letting them believe the box came up empty.
    expect(await rebootServerMachine(deps, asMachineId('boxa-0b0b0b0b'))).toEqual({
      ok: false,
      error: 'network_error',
    });
  });

  it('maps a thrown fetch (offline) to network_error', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('offline');
    });
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await rebootServerMachine(deps, asMachineId('boxa-0b0b0b0b'))).toEqual({
      ok: false,
      error: 'network_error',
    });
  });
});

describe('the backdoor doors', () => {
  const opened = { ok: true, username: 'mallory', userType: 'user', machine_id: 'alice-ws-0b0b0b0b' };
  const shared = { sessionId: 'nc-4444-1', port: 4444, parentSessionId: 'shell-1', sourceIp: null };

  it('stands a public knock on the network the server says the box is on', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ...opened, essid: 'ALICE-HOME' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await ncConnectServerPublic(deps, {
      ...shared,
      target: '203.0.113.7',
      callerMachineId: 'web-04-cafef00d',
    });

    expect(result).toEqual({
      ok: true,
      username: 'mallory',
      userType: 'user',
      machineId: 'alice-ws-0b0b0b0b',
      essid: 'ALICE-HOME',
    });
  });

  it('refuses a public knock whose answer names no network', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, opened));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await ncConnectServerPublic(deps, {
      ...shared,
      target: '203.0.113.7',
      callerMachineId: 'web-04-cafef00d',
    });

    expect(result).toEqual({ ok: false, error: 'network_error' });
  });

  it('stands a knock across a LAN on the network it was made across', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, opened));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const sameLan = await ncConnectServerSameLan(deps, {
      ...shared,
      essid: 'SHARED-LAN-WIFI',
      targetIp: '192.168.29.42',
    });
    const forwarded = await ncConnectServerInnerGateway(deps, {
      ...shared,
      essid: 'BEAN-THERE-WIFI',
      target: '192.168.29.25',
    });

    expect(sameLan).toMatchObject({ ok: true, essid: 'SHARED-LAN-WIFI' });
    expect(forwarded).toMatchObject({ ok: true, essid: 'BEAN-THERE-WIFI' });
  });

  it('tells both own-network doors which box the knock comes from', async () => {
    const sameLanSpy = vi.fn(async () => jsonResponse(200, { ...opened, essid: 'SHARED-LAN-WIFI' }));
    const gatewaySpy = vi.fn(async () => jsonResponse(200, { ...opened, essid: 'BEAN-THERE-WIFI' }));

    await ncConnectServerSameLan(makeDeps(sameLanSpy as unknown as typeof fetch), {
      ...shared,
      essid: 'SHARED-LAN-WIFI',
      targetIp: '192.168.29.42',
      callerMachineId: 'hop-box-1',
    });
    await ncConnectServerInnerGateway(makeDeps(gatewaySpy as unknown as typeof fetch), {
      ...shared,
      essid: 'BEAN-THERE-WIFI',
      target: '192.168.29.25',
      callerMachineId: 'hop-box-1',
    });

    const sameLan = await verifyPayload(sentEnvelope(sameLanSpy));
    const gateway = await verifyPayload(sentEnvelope(gatewaySpy));
    if (!sameLan.ok || !gateway.ok) throw new Error('expected verified envelopes');
    expect(sameLan.payload).toMatchObject({ caller_machine_id: 'hop-box-1' });
    expect(gateway.payload).toMatchObject({ caller_machine_id: 'hop-box-1' });
  });
});

describe('listServerSessions', () => {
  it('POSTs a signed listSessions envelope (no machine scope) and maps rows to Sessions', async () => {
    const summary = {
      session_id: 'su-root-1700000000000',
      machine_id: 'skylab-deadbeef',
      credentials: { username: 'root', userType: 'root' },
      parent_session_id: 'seed-session',
      source_ip: null,
      kind: 'su',
      created_at: '2026-06-07T14:32:01.000Z',
      essid: null,
    };
    const hop = {
      session_id: 'ssh-root-1700000000001',
      machine_id: 'web-04-cafef00d',
      credentials: { username: 'root', userType: 'root' },
      parent_session_id: 'su-root-1700000000000',
      source_ip: null,
      kind: 'ssh',
      created_at: '2026-06-07T14:33:01.000Z',
      essid: 'RIDGEMONT-OFFICE',
    };
    const fetchSpy = vi.fn(async () => jsonResponse(200, { sessions: [summary, hop] }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const sessions = await listServerSessions(deps);

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected a verified envelope');
    expect(verified.payload).toMatchObject({ action: 'listSessions' });
    // The hop chain spans machines (su on the own box + ssh hops), so the read
    // is scoped by player_key alone — the client sends no machine filter.
    expect(verified.payload).not.toHaveProperty('machine_id');

    expect(sessions).toEqual([
      {
        id: 'su-root-1700000000000',
        playerKey: deps.identity.publicKeyHex,
        machineId: 'skylab-deadbeef',
        username: 'root',
        userType: 'root',
        kind: 'su',
        createdAt: Date.parse('2026-06-07T14:32:01.000Z'),
        essid: null,
      },
      {
        id: 'ssh-root-1700000000001',
        playerKey: deps.identity.publicKeyHex,
        machineId: 'web-04-cafef00d',
        username: 'root',
        userType: 'root',
        kind: 'ssh',
        createdAt: Date.parse('2026-06-07T14:33:01.000Z'),
        // A reload stands the shell back on the hop's network, not the player's home.
        essid: 'RIDGEMONT-OFFICE',
      },
    ]);
  });

  it('returns [] on a non-ok response even when it carries rows (never trusts a rejected read)', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(403, {
        sessions: [
          {
            session_id: 'su-root-1700000000000',
            machine_id: 'skylab-deadbeef',
            credentials: { username: 'root', userType: 'root' },
            parent_session_id: null,
            source_ip: null,
            kind: 'su',
            created_at: '2026-06-07T14:32:01.000Z',
          },
        ],
      }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await listServerSessions(deps)).toEqual([]);
  });

  it('returns [] when the body has no sessions field', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, {}));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await listServerSessions(deps)).toEqual([]);
  });

  it('returns [] on a thrown fetch (offline)', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('offline');
    });
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await listServerSessions(deps)).toEqual([]);
  });
});


/**
 * Which of this terminal's sessions the server still holds open — asked on each
 * line two hops deep, because a hop beneath the player's box can go down without
 * the box they stand on knowing. Unlike the reload's read, a failure is NOT an
 * empty answer: an empty answer drops every leg, and a read that did not happen
 * must drop none.
 */
describe('openServerSessionIds', () => {
  const summary = (sessionId: string) => ({
    session_id: sessionId,
    machine_id: 'web-04-cafef00d',
    credentials: { username: 'root', userType: 'root' },
    parent_session_id: 'seed-session',
    source_ip: null,
    kind: 'ssh',
    created_at: '2026-06-07T14:33:01.000Z',
    essid: 'RIDGEMONT-OFFICE',
  });

  it('answers with the ids of the open sessions', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, { sessions: [summary('hop-a'), summary('hop-b')] }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await openServerSessionIds(deps)).toEqual(new Set(['hop-a', 'hop-b']));
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected a verified envelope');
    expect(verified.payload).toMatchObject({ action: 'listSessions' });
  });

  it('answers an empty set when nothing is open', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { sessions: [] }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await openServerSessionIds(deps)).toEqual(new Set());
  });

  it('answers null on a refused read', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(500, { sessions: [] }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await openServerSessionIds(deps)).toBeNull();
  });

  it('answers null when the body carries no sessions', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, {}));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await openServerSessionIds(deps)).toBeNull();
  });

  it('answers null offline', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('offline');
    });
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await openServerSessionIds(deps)).toBeNull();
  });
});

/**
 * The database door's client half.
 *
 * Two things it must carry that no other door does: the PORT, because through a NAT
 * forward the port is the whole of the address, and the NAME of the box that answered,
 * because a deep box's address is absent from the generated LAN and the greeting has
 * nothing else to greet with.
 *
 * A wrong password and an account the database never held still collapse into one
 * refusal. What does NOT collapse into it is a box that was not there — those are not
 * claims about a credential, and on the caller's own LAN the command refuses them
 * before it even prompts.
 */
describe('the database door', () => {
  const connectParams = (over: Partial<MysqlConnectParams> = {}): MysqlConnectParams => ({
    essid: 'BEAN-THERE-WIFI',
    targetIp: '192.168.1.31',
    port: 3306,
    username: 'app_rw',
    password: 'hunter-two',
    callerMachineId: asMachineId('workstation-caller'),
    ...over,
  });

  const sentPayload = async (fetchSpy: { mock: { calls: readonly unknown[][] } }) => {
    const init = fetchSpy.mock.calls[0]?.[1] as { readonly body: string };
    const envelope: unknown = JSON.parse(init.body);
    const verified = await verifySignedRequest(envelope, z.looseObject({}), {
      nonceStore: async () => ({ fresh: true }),
    });
    if (!verified.ok) throw new Error('the adapter sent something it did not sign');
    return verified.payload as Record<string, unknown>;
  };

  it('sends the port it was asked to connect on, not the daemon default', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, hostname: 'db-11' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await connectDatabase(deps, connectParams({ port: 33306 }));

    // A forwarded port IS the address of a box on a hidden layer. Dropped here, every
    // deep connection would land on whatever the gateway holds at 3306 instead.
    expect((await sentPayload(fetchSpy)).port).toBe(33306);
  });

  it('opens with the name the box answered with', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, hostname: 'records-186' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await connectDatabase(deps, connectParams())).toEqual({
      ok: true,
      hostname: 'records-186',
    });
  });

  it('treats a 200 that names no box as no door at all', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    // There is nothing to greet with, so there is nothing to enter. Passing it through
    // as an open connection would leave the player at a prompt titled after nothing.
    expect(await connectDatabase(deps, connectParams())).toEqual({
      ok: false,
      reason: 'unreachable',
    });
  });

  it('refuses a credential at the address the DAEMON saw, not the one it was sent from', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(401, { error: 'invalid_credentials', from: '10.42.7.1' }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    // Through a forward the box was only ever shown the fronting gateway's `.1`. The
    // command renders the 1045 line from this, so echoing the caller's own address
    // would print a sentence the box's log flatly contradicts.
    expect(await connectDatabase(deps, connectParams())).toEqual({
      ok: false,
      reason: 'denied',
      fromIp: '10.42.7.1',
    });
  });

  it('reports an unknown address when the refusal names none', async () => {
    // The client no longer sends a source address — the server derives it — so a 401
    // that carries no `from` leaves the client nothing to name but `unknown`, rather
    // than inventing one the traffic never used.
    const fetchSpy = vi.fn(async () => jsonResponse(401, { error: 'invalid_credentials' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await connectDatabase(deps, connectParams())).toEqual({
      ok: false,
      reason: 'denied',
      fromIp: 'unknown',
    });
  });

  it('tells a stopped daemon apart from a box that is not there', async () => {
    const stopped = vi.fn(async () => jsonResponse(404, { error: 'service_not_running' }));
    const missing = vi.fn(async () => jsonResponse(404, { error: 'host_unreachable' }));

    // Two different sentences to the player: one says nothing is listening there, the
    // other says nothing is there. Collapsing them would report a database the player
    // just stopped as an address that never existed.
    expect(await connectDatabase(makeDeps(stopped as unknown as typeof fetch), connectParams())).toEqual(
      { ok: false, reason: 'refused' },
    );
    expect(await connectDatabase(makeDeps(missing as unknown as typeof fetch), connectParams())).toEqual(
      { ok: false, reason: 'unreachable' },
    );
  });

  it('sends the held port with every statement, so each one re-resolves the same forward', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { output: ['Empty set'], failed: false }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await runDatabaseStatement(deps, {
      ...connectParams({ port: 33306 }),
      statement: 'SHOW TABLES',
    });

    // Without it a session opened through a forward would answer its first statement
    // against whatever holds 3306 on the gateway — or nothing at all.
    expect((await sentPayload(fetchSpy)).port).toBe(33306);
  });

  it('turns any refusal of a statement into a lost connection, whatever its name', async () => {
    // The prompt has one way to end badly and the player has one thing to do about
    // it. A daemon stopped under a live session and a forward pulled out from under
    // one are the same event from the prompt: the box stopped answering.
    const stopped = vi.fn(async () => jsonResponse(404, { error: 'service_not_running' }));
    const pulled = vi.fn(async () => jsonResponse(404, { error: 'host_unreachable' }));
    const statement = { ...connectParams({ port: 33306 }), statement: 'SHOW TABLES' };

    expect(
      await runDatabaseStatement(makeDeps(stopped as unknown as typeof fetch), statement),
    ).toEqual({ kind: 'lost' });
    expect(
      await runDatabaseStatement(makeDeps(pulled as unknown as typeof fetch), statement),
    ).toEqual({ kind: 'lost' });
  });
});
