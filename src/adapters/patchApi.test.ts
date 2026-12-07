import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  createPatchApi,
  fetchOwnPatches,
  readOwnPatches,
  postAuthLog,
  postKernLog,
  recordLanFetch,
  recordScan,
  type PatchClientDeps,
} from './patchApi.js';
import { generateIdentity } from '../core/identity/identity.js';
import { computeWorkstationId } from '../core/identity/workstation.js';
import { verifySignedRequest } from '../core/signedRequest/verify.js';
import { defaultDirectoryPermissions } from '../core/filesystem/defaultPermissions.js';
import { contentHash } from '../core/patches/contentHash.js';
import { MAX_SIGNED_PAYLOAD } from '../core/signedRequest/types.js';
import { asAbsPath, asMachineId, type UserType } from '../core/types.js';

const ENDPOINT = 'http://test.local/api/patches';

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const makeDeps = (
  fetchImpl: typeof fetch,
  over: Partial<PatchClientDeps> = {},
): PatchClientDeps => {
  const identity = generateIdentity();
  return {
    identity,
    machineId: asMachineId(computeWorkstationId('skylab', identity.publicKeyHex)),
    owner: 'alice',
    tier: 'user' as UserType,
    endpoint: ENDPOINT,
    fetchImpl,
    ...over,
  };
};

/** Parse the JSON body the adapter passed to fetch on its first call. */
const sentEnvelope = (fetchSpy: ReturnType<typeof vi.fn>): unknown =>
  JSON.parse((fetchSpy.mock.calls[0]![1] as RequestInit).body as string);

const verifyPayload = async (envelope: unknown) => {
  const result = await verifySignedRequest(envelope, z.looseObject({ action: z.string() }), {
    nonceStore: async () => ({ fresh: true }),
  });
  return result;
};

describe('createPatchApi.mkdir', () => {
  it('POSTs a real signed upsertPatch directory envelope and returns ok on 200', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await createPatchApi(deps).mkdir(asAbsPath('/home/alice/proj'));

    expect(result).toEqual({ ok: true });
    expect(fetchSpy).toHaveBeenCalledWith(
      ENDPOINT,
      expect.objectContaining({ method: 'POST', headers: { 'Content-Type': 'application/json' } }),
    );

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.payload).toMatchObject({
      action: 'upsertPatch',
      machine_id: deps.machineId,
      path: '/home/alice/proj',
      content: null,
      owner: 'alice',
      node_type: 'directory',
      is_new: true,
      permissions: defaultDirectoryPermissions('user'),
    });
  });

  it('maps a 403 to a no_session PatchResult', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(403, { error: 'no_session' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await createPatchApi(deps).mkdir(asAbsPath('/home/alice/proj'));

    expect(result).toEqual({ ok: false, error: 'no_session' });
  });

  it('maps a non-ok non-403 response to network_error', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(500, { error: 'boom' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await createPatchApi(deps).mkdir(asAbsPath('/home/alice/proj'));

    expect(result).toEqual({ ok: false, error: 'network_error' });
  });

  it('maps a thrown fetch (offline) to network_error', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('offline');
    });
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await createPatchApi(deps).mkdir(asAbsPath('/home/alice/proj'));

    expect(result).toEqual({ ok: false, error: 'network_error' });
  });
});

describe('createPatchApi.write and remove', () => {
  it('lets a system write name its own owner instead of the session user', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await createPatchApi(deps).write(asAbsPath('/var/log/mysql.log'), 'a line\n', {
      owner: 'root',
      isNew: true,
    });

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    // A daemon's log line belongs to the daemon, not to whoever's shell triggered it.
    // The session user here is `alice`, and a line stamped hers would be a file the
    // box's ordinary user owns on a path only root is supposed to write.
    expect(verified.payload).toMatchObject({ owner: 'root' });
  });

  it('write (overwrite) sends file content with file-default permissions and NO is_new', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await createPatchApi(deps).write(asAbsPath('/home/alice/notes.txt'), 'hello');

    expect(result).toEqual({ ok: true });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'upsertPatch',
      path: '/home/alice/notes.txt',
      content: 'hello',
      owner: 'alice',
      node_type: 'file',
      // No execute bit for anyone: a file written is not a program until chmod says so.
      permissions: { read: ['root', 'user'], write: ['root', 'user'], execute: [] },
    });
    // Overwrite must omit is_new so the server preserves the row's stored flag.
    expect(Object.keys(verified.payload as object)).not.toContain('is_new');
  });

  it('write sends caller-provided permissions instead of the tier default', async () => {
    // `apt install` installs world-executable binaries; a new file's default
    // carries no execute bit, so the caller must be able to override it.
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);
    const worldExecutable = {
      read: ['root', 'user', 'guest'] as const,
      write: ['root'] as const,
      execute: ['root', 'user', 'guest'] as const,
    };

    await createPatchApi(deps).write(asAbsPath('/usr/bin/nmap'), 'stub', {
      isNew: true,
      permissions: worldExecutable,
    });

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({ permissions: worldExecutable });
  });

  it('write stamps is_new: true for a genuinely-new file', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await createPatchApi(deps).write(asAbsPath('/home/alice/new.txt'), '', { isNew: true });

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({ action: 'upsertPatch', content: '', is_new: true });
  });

  it('write fingerprints the content the caller was written against', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await createPatchApi(deps).write(asAbsPath('/etc/iptables/rules.v4'), 'edited', {
      baseContent: 'what the editor opened',
    });

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({ base_hash: contentHash('what the editor opened') });
  });

  it('write omits the fingerprint when the caller was shown nothing to overwrite', async () => {
    // A `>` redirect, `touch`, `apt` or the sshd pidfile: an absent base_hash is
    // what makes those writes unconditional.
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await createPatchApi(deps).write(asAbsPath('/home/alice/notes.txt'), 'hello');

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(Object.keys(verified.payload as object)).not.toContain('base_hash');
  });

  it('maps a 409 to a modified_since_open PatchResult', async () => {
    // Distinct from the 500-and-anything-else network_error below: the editor has
    // to tell "the file changed underneath you" apart from "the write failed".
    const fetchSpy = vi.fn(async () => jsonResponse(409, { error: 'modified_since_open' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await createPatchApi(deps).write(asAbsPath('/etc/iptables/rules.v4'), 'edited', {
      baseContent: 'stale',
    });

    expect(result).toEqual({ ok: false, error: 'modified_since_open' });
  });

  it('maps a write that landed but whose router reboot failed to reboot_failed', async () => {
    // Not a network_error: the manifest moved, and `apt` must say the reboot did not
    // take rather than that the write failed.
    const fetchSpy = vi.fn(async () => jsonResponse(500, { error: 'reboot_failed' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await createPatchApi(deps).write(asAbsPath('/var/lib/dpkg/status'), 'flashed');

    expect(result).toEqual({ ok: false, error: 'reboot_failed' });
  });

  it('remove sends a removePatch request (server decides delete vs tombstone)', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await createPatchApi(deps).remove(asAbsPath('/home/alice/notes.txt'));

    expect(result).toEqual({ ok: true });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'removePatch',
      machine_id: deps.machineId,
      path: '/home/alice/notes.txt',
      owner: 'alice',
    });
  });

  it('maps a remove 403 to no_session and a thrown fetch to network_error', async () => {
    const forbidden = await createPatchApi(
      makeDeps(
        vi.fn(async () => jsonResponse(403, { error: 'no_session' })) as unknown as typeof fetch,
      ),
    ).remove(asAbsPath('/home/alice/notes.txt'));
    const offline = await createPatchApi(
      makeDeps(
        vi.fn(async () => {
          throw new Error('offline');
        }) as unknown as typeof fetch,
      ),
    ).remove(asAbsPath('/home/alice/notes.txt'));

    expect(forbidden).toEqual({ ok: false, error: 'no_session' });
    expect(offline).toEqual({ ok: false, error: 'network_error' });
  });
});

// The server refuses a signed request past the cap with a 400 that would read as a
// network fault, so a file too big to keep has to be told apart before anything leaves.
describe('createPatchApi.write past the signed-request cap', () => {
  const PATH = asAbsPath('/home/alice/auth.log.1');

  /** A client whose writes sign as one identity's do, and content that makes one of its
   *  writes sign to exactly `length` characters. Every field but the content keeps its
   *  length from one write to the next (a 13-digit clock, a 32-hex nonce), and an `x`
   *  costs one character of JSON, so the padding is the length minus an empty write's. */
  const sizedWrite = async (length: number) => {
    const measureSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(measureSpy as unknown as typeof fetch);
    await createPatchApi(deps).write(PATH, '');
    const { payload } = sentEnvelope(measureSpy) as { readonly payload: string };
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    return {
      api: createPatchApi({ ...deps, fetchImpl: fetchSpy as unknown as typeof fetch }),
      content: 'x'.repeat(length - payload.length),
      fetchSpy,
    };
  };

  it('refuses a write one character past the cap as too_large and sends nothing', async () => {
    const { api, content, fetchSpy } = await sizedWrite(MAX_SIGNED_PAYLOAD + 1);

    const result = await api.write(PATH, content);

    expect(result).toEqual({ ok: false, error: 'too_large' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('still sends a write that signs to exactly the cap', async () => {
    const { api, content, fetchSpy } = await sizedWrite(MAX_SIGNED_PAYLOAD);

    const result = await api.write(PATH, content);

    expect(result).toEqual({ ok: true });
    expect((sentEnvelope(fetchSpy) as { readonly payload: string }).payload).toHaveLength(
      MAX_SIGNED_PAYLOAD,
    );
  });
});

describe('postAuthLog', () => {
  const event = (machineId: string) => ({
    kind: 'suSwitch' as const,
    machineId: asMachineId(machineId),
    targetUser: 'root',
    fromUser: 'neo',
    outcome: 'success' as const,
    hostname: 'rig',
  });

  it('signs an appendAuthLog request carrying the event fields and no client time', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await postAuthLog(deps, event(deps.machineId));

    expect(result).toEqual({ ok: true });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'appendAuthLog',
      kind: 'suSwitch',
      machine_id: deps.machineId,
      target_user: 'root',
      from_user: 'neo',
      outcome: 'success',
      hostname: 'rig',
    });
    // The client must NOT send a timestamp/pid — the server owns the clock.
    expect(Object.keys(verified.payload as object)).not.toContain('time');
    expect(Object.keys(verified.payload as object)).not.toContain('pid');
  });

  it('maps a 403 to no_session and a thrown fetch to network_error', async () => {
    const forbidden = await postAuthLog(
      makeDeps(
        vi.fn(async () => jsonResponse(403, { error: 'no_session' })) as unknown as typeof fetch,
      ),
      event(computeWorkstationId('skylab', 'a'.repeat(64))),
    );
    const offline = await postAuthLog(
      makeDeps(
        vi.fn(async () => {
          throw new Error('offline');
        }) as unknown as typeof fetch,
      ),
      event(computeWorkstationId('skylab', 'a'.repeat(64))),
    );

    expect(forbidden).toEqual({ ok: false, error: 'no_session' });
    expect(offline).toEqual({ ok: false, error: 'network_error' });
  });

  it('signs a session-opened event carrying only the user, not the su fields', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await postAuthLog(deps, {
      kind: 'sessionOpened',
      machineId: asMachineId(deps.machineId),
      user: 'root',
      hostname: 'rig',
    });

    expect(result).toEqual({ ok: true });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'appendAuthLog',
      kind: 'sessionOpened',
      machine_id: deps.machineId,
      user: 'root',
      hostname: 'rig',
    });
    // A session line has no target/from/outcome — sending them would dress it as a su switch.
    const keys = Object.keys(verified.payload as object);
    expect(keys).not.toContain('target_user');
    expect(keys).not.toContain('outcome');
  });

  it('signs a door login carrying the door, the user, the address and the outcome', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await postAuthLog(deps, {
      kind: 'doorLogin',
      door: 'ssh',
      machineId: asMachineId(deps.machineId),
      user: 'guest',
      fromIp: '127.0.0.1',
      outcome: 'failure',
      hostname: 'rig',
    });

    expect(result).toEqual({ ok: true });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'appendAuthLog',
      kind: 'doorLogin',
      door: 'ssh',
      machine_id: deps.machineId,
      user: 'guest',
      from_ip: '127.0.0.1',
      outcome: 'failure',
      hostname: 'rig',
    });
  });

  it('signs the fingerprint of the key a door login was made with', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await postAuthLog(deps, {
      kind: 'doorLogin',
      door: 'ssh',
      machineId: asMachineId(deps.machineId),
      user: 'guest',
      fromIp: '127.0.0.1',
      outcome: 'success',
      hostname: 'rig',
      keyFingerprint: 'SHA256:abc',
    });

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({ kind: 'doorLogin', key_fingerprint: 'SHA256:abc' });
  });

  it('signs a file moved over ftp on the own box: who, from where, which way, what and how much', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await postAuthLog(deps, {
      kind: 'ftpTransfer',
      machineId: asMachineId(deps.machineId),
      user: 'guest',
      fromIp: '127.0.0.1',
      direction: 'upload',
      path: asAbsPath('/tmp/planted.sh'),
      bytes: 512,
    });

    expect(result).toEqual({ ok: true });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'appendAuthLog',
      kind: 'ftpTransfer',
      machine_id: deps.machineId,
      user: 'guest',
      from_ip: '127.0.0.1',
      direction: 'upload',
      path: '/tmp/planted.sh',
      bytes: 512,
    });
  });
});

describe('postKernLog', () => {
  it('signs an appendKernLog request carrying the command and library, no client time', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await postKernLog(deps, {
      machineId: asMachineId(deps.machineId),
      command: 'su',
      library: 'libpam',
      hostname: 'rig',
    });

    expect(result).toEqual({ ok: true });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'appendKernLog',
      machine_id: deps.machineId,
      command: 'su',
      library: 'libpam',
      hostname: 'rig',
    });
    const keys = Object.keys(verified.payload as object);
    expect(keys).not.toContain('time');
    expect(keys).not.toContain('pid');
  });

  it('maps a 403 to no_session and a thrown fetch to network_error', async () => {
    const forbidden = await postKernLog(
      makeDeps(
        vi.fn(async () => jsonResponse(403, { error: 'no_session' })) as unknown as typeof fetch,
      ),
      { machineId: asMachineId(computeWorkstationId('skylab', 'a'.repeat(64))), command: 'su', library: 'libpam', hostname: 'rig' },
    );
    const offline = await postKernLog(
      makeDeps(
        vi.fn(async () => {
          throw new Error('offline');
        }) as unknown as typeof fetch,
      ),
      { machineId: asMachineId(computeWorkstationId('skylab', 'a'.repeat(64))), command: 'su', library: 'libpam', hostname: 'rig' },
    );

    expect(forbidden).toEqual({ ok: false, error: 'no_session' });
    expect(offline).toEqual({ ok: false, error: 'network_error' });
  });
});

describe('recordScan', () => {
  it('signs an nmapScan request carrying the essid, target, and the box it runs on', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, hostsLogged: 2 }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await recordScan(deps, {
      essid: 'BEAN-THERE-WIFI',
      target: '192.168.1.1-254',
      callerMachineId: 'hop-box-1',
    });

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'nmapScan',
      essid: 'BEAN-THERE-WIFI',
      target: '192.168.1.1-254',
      caller_machine_id: 'hop-box-1',
    });
    // Where the scan came from is the server's to work out, never the client's to say.
    expect(verified.payload).not.toHaveProperty('source_ip');
  });

  it('swallows a thrown fetch — best-effort logging never throws', async () => {
    const deps = makeDeps(
      vi.fn(async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
    );

    await expect(
      recordScan(deps, { essid: 'E', target: '192.168.1.1', callerMachineId: 'hop-box-1' }),
    ).resolves.toBeUndefined();
  });
});

describe('recordLanFetch', () => {
  it('tells the server a refused POST was a POST, and never sends a form', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await recordLanFetch(deps, {
      essid: 'BEAN-THERE-WIFI',
      target: '192.168.1.20',
      port: 80,
      paths: ['/signup'],
      method: 'POST',
      callerMachineId: undefined,
    });

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'recordLanFetch',
      paths: ['/signup'],
      method: 'POST',
    });
    expect(verified.payload).not.toHaveProperty('body');
  });

  it('names no method for a plain fetch, which the server reads as a GET', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await recordLanFetch(deps, {
      essid: 'BEAN-THERE-WIFI',
      target: '192.168.1.20',
      port: 80,
      paths: ['/'],
      callerMachineId: undefined,
    });

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).not.toHaveProperty('method');
  });
});

describe('readOwnPatches', () => {
  it('hands back the journal it read, marked as having been read', async () => {
    const row = {
      writer_key: 'x',
      machine_id: 'm',
      path: '/var/lib/mysql/data.json',
      content: '{}',
      owner: 'root',
      permissions: null,
      node_type: 'file',
      updated_at: '2026-06-14T12:00:01.000000+00:00',
    };
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, patches: [row] }));

    expect(await readOwnPatches(makeDeps(fetchSpy as unknown as typeof fetch))).toEqual({
      ok: true,
      patches: [{ path: row.path, content: '{}', owner: 'root', nodeType: 'file' }],
    });
  });

  it('reports a machine with no edits as a read that HAPPENED', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, patches: [] }));

    // The empty answer is a real answer, and the caller may compose over it.
    expect(await readOwnPatches(makeDeps(fetchSpy as unknown as typeof fetch))).toEqual({
      ok: true,
      patches: [],
    });
  });

  it('reads an answer carrying no journal at all as a machine with no edits', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, null));

    // A 200 with nothing in it is still an ANSWER: the server was reached and had
    // nothing to say. Turning it into "the read did not happen" would stall the caller
    // on a box that has genuinely never been written to.
    expect(await readOwnPatches(makeDeps(fetchSpy as unknown as typeof fetch))).toEqual({
      ok: true,
      patches: [],
    });
  });

  it('reports a refused read as not having happened, rather than as an empty machine', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(500, { error: 'boom' }));

    // The whole reason this sits beside `fetchOwnPatches`: a caller about to write a
    // whole file back cannot be handed `[]` for "the server did not answer", because
    // it would compose its write over a box that looks like it has no edits.
    expect(await readOwnPatches(makeDeps(fetchSpy as unknown as typeof fetch))).toEqual({
      ok: false,
    });
  });

  it('reports an unreachable server as not having happened either', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('offline');
    });

    expect(await readOwnPatches(makeDeps(fetchSpy as unknown as typeof fetch))).toEqual({
      ok: false,
    });
  });
});

describe('fetchOwnPatches', () => {
  it('signs a listPatches request and maps server rows to client Patches', async () => {
    const rows = [
      {
        writer_key: 'x',
        machine_id: 'm',
        path: '/home/alice/proj',
        content: null,
        owner: 'alice',
        permissions: { read: ['root', 'user'], write: ['root', 'user'], execute: ['root'] },
        is_new: true,
        node_type: 'directory',
        updated_at: '2026-06-14T12:00:00.000000+00:00',
      },
      {
        writer_key: 'x',
        machine_id: 'm',
        path: '/home/alice/notes.txt',
        content: 'hi',
        owner: 'alice',
        permissions: null,
        node_type: 'file',
        updated_at: '2026-06-14T12:00:01.000000+00:00',
      },
    ];
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, patches: rows }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const patches = await fetchOwnPatches(deps);

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({ action: 'listPatches', machine_id: deps.machineId });

    expect(patches).toEqual([
      {
        path: '/home/alice/proj',
        content: null,
        owner: 'alice',
        permissions: { read: ['root', 'user'], write: ['root', 'user'], execute: ['root'] },
        nodeType: 'directory',
      },
      {
        path: '/home/alice/notes.txt',
        content: 'hi',
        owner: 'alice',
        nodeType: 'file',
      },
    ]);
  });

  it('returns an empty list on a non-ok response', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(500, { error: 'boom' }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await fetchOwnPatches(deps)).toEqual([]);
  });

  it('returns an empty list when fetch throws (offline)', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('offline');
    });
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await fetchOwnPatches(deps)).toEqual([]);
  });
});

describe('createPatchApi.setDirectoryPermissions', () => {
  const OPENED = {
    read: ['root', 'user', 'guest'],
    write: ['root'],
    execute: ['root', 'user', 'guest'],
  } as const;

  it('POSTs a signed directory envelope carrying the new permissions and the existing owner', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await createPatchApi(deps).setDirectoryPermissions(asAbsPath('/root'), OPENED, {
      owner: 'root',
    });

    expect(result).toEqual({ ok: true });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.payload).toMatchObject({
      action: 'upsertPatch',
      machine_id: deps.machineId,
      path: '/root',
      content: null,
      // The directory still belongs to whoever owned it — the session's own
      // username is what `mkdir` sends, and this is not a creation.
      owner: 'root',
      node_type: 'directory',
      permissions: OPENED,
    });
  });

  it('does not stamp is_new on a directory it did not create', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await createPatchApi(deps).setDirectoryPermissions(asAbsPath('/root'), OPENED, {
      owner: 'root',
    });

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    // `is_new` decides whether a later removal deletes the row or leaves a
    // tombstone. Claiming it for a directory that shipped with the box would
    // rewrite that history on the strength of a permission change.
    expect(verified.payload).not.toHaveProperty('is_new');
  });

  it.each([
    [403, 'no_session'],
    [500, 'network_error'],
  ] as const)('maps a %d response to %s', async (status, error) => {
    const fetchSpy = vi.fn(async () => jsonResponse(status, { error }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await createPatchApi(deps).setDirectoryPermissions(asAbsPath('/root'), OPENED, {
      owner: 'root',
    });

    expect(result).toEqual({ ok: false, error });
  });
});
