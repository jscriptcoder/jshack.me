import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  fetchOccupantPage,
  sweepOccupantPaths,
  fetchPublicPage,
  joinHomeNetwork,
  leaveHomeNetwork,
  openMailInbox,
  deleteMailMessage,
  changeMailPassword,
  readMailMessage,
  sendMail,
  resolveCrossPlayerFs,
  resolveOccupant,
  resolveOccupants,
  resolveInnerGateway,
  resolveSameLan,
  resolveDownHosts,
  resolveOccupiedEssids,
  resolvePublic,
  type NetworkClientDeps,
} from './networkApi.js';
import { generateIdentity } from '../core/identity/identity.js';
import { computeWorkstationId } from '../core/identity/workstation.js';
import { verifySignedRequest } from '../core/signedRequest/verify.js';
import { assignHomeNetwork } from '../core/network/homeNetwork.js';
import { lanLeaseCacheIn } from '../core/network/lanLeaseCache.js';
import { md5 } from '../core/generation/md5.js';
import { startingTown } from '../core/generation/startingTown.js';
import { serializeTree } from '../core/filesystem/treeCodec.js';
import { dir, file, TRAVERSABLE_DIR } from '../core/generation/baseFs.js';
import { asMachineId } from '../core/types.js';

/**
 * networkApi — the signed-`/api/network` client backing the cross-player walking
 * skeleton. `joinHomeNetwork` registers the player's network on connect (so a
 * different identity can later resolve it by public IP) and returns the local
 * deterministic assignment; `resolvePublic` resolves an `nmap <public IP>` against
 * the server, degrading to host-down on any failure so a hiccup reads as "down"
 * rather than crashing the scan.
 */

const ENDPOINT = 'http://test.local/api/network';
const ESSID = 'BEAN-THERE-WIFI';
/** The box the shell runs the scan on, named on every scan request. */
const HOP_BOX = 'hop-box-1';

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const GAME_CONFIG = { machineName: 'skylab', username: 'neo', rootPassword: 'matrix1999' };

/** An in-memory stand-in for `localStorage`, so the lease cache round-trips without a DOM. */
const fakeStorage = () => {
  const entries = new Map<string, string>();
  return {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => {
      entries.set(key, value);
    },
    removeItem: (key: string) => {
      entries.delete(key);
    },
  };
};

const makeDeps = (
  fetchImpl: typeof fetch,
  over: Partial<NetworkClientDeps> = {},
): NetworkClientDeps => {
  const identity = generateIdentity();
  return {
    identity,
    machineId: asMachineId(computeWorkstationId('skylab', identity.publicKeyHex)),
    gameConfig: GAME_CONFIG,
    endpoint: ENDPOINT,
    fetchImpl,
    ...over,
  };
};

const sentEnvelope = (fetchSpy: ReturnType<typeof vi.fn>): unknown =>
  JSON.parse((fetchSpy.mock.calls[0]![1] as RequestInit).body as string);

const verifyPayload = (envelope: unknown) =>
  verifySignedRequest(envelope, z.looseObject({ action: z.string() }), {
    nonceStore: async () => ({ fresh: true }),
  });

describe('joinHomeNetwork', () => {
  it('signs a registerNetwork request carrying the essid and own workstation id, returning the issued assignment', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, { ok: true, local_ip: '192.168.29.213' }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await joinHomeNetwork(deps, ESSID);

    // The address is the server's; the hostname is still the local derivation.
    expect(result).toEqual({
      localIp: '192.168.29.213',
      hostname: assignHomeNetwork(deps.identity.publicKeyHex, ESSID).hostname,
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      ENDPOINT,
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'registerNetwork',
      essid: ESSID,
      workstation_machine_id: deps.machineId,
    });
  });

  it('issues no address when the server answers without one', async () => {
    const deps = makeDeps(
      vi.fn(async () => jsonResponse(200, { ok: true })) as unknown as typeof fetch,
      { leaseCache: lanLeaseCacheIn(fakeStorage()) },
    );

    const result = await joinHomeNetwork(deps, ESSID);

    // A 200 that names no address is not an address: the client has nothing to be
    // addressed with, and inventing one is exactly what the lease replaced.
    expect(result).toBeNull();
  });

  it('returns the address the SERVER issued, not the one the derivation would pick', async () => {
    const deps = makeDeps(vi.fn() as unknown as typeof fetch);
    const derived = assignHomeNetwork(deps.identity.publicKeyHex, ESSID).localIp;
    // A relocated occupant: someone already held this player's preferred octet, so
    // the server leased it a different address. Only the server knows this.
    const leased = '192.168.29.213';
    const withServer = makeDeps(
      vi.fn(async () => jsonResponse(200, { ok: true, local_ip: leased })) as unknown as typeof fetch,
      { identity: deps.identity, machineId: deps.machineId },
    );

    const result = await joinHomeNetwork(withServer, ESSID);

    expect(result?.localIp).toBe(leased);
    expect(result?.localIp).not.toBe(derived);
  });

  it('reconnects offline at the remembered address for a network already leased', async () => {
    const cache = lanLeaseCacheIn(fakeStorage());
    // What the last successful join put on wlan0, mirrored by `persistConnection`.
    cache.remember(ESSID, '192.168.29.213');
    const deps = makeDeps(
      vi.fn(async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
      { leaseCache: cache },
    );

    const result = await joinHomeNetwork(deps, ESSID);

    // A network we already hold an address on stays joinable with the server down —
    // the whole point of remembering it.
    expect(result?.localIp).toBe('192.168.29.213');
  });

  it('fails a FIRST join to an unknown network when the server is unreachable', async () => {
    const deps = makeDeps(
      vi.fn(async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
      { leaseCache: lanLeaseCacheIn(fakeStorage()) },
    );

    const result = await joinHomeNetwork(deps, ESSID);

    // No lease was ever issued for this ESSID, and the client may not invent one:
    // a derived address could collide with a real occupant and would change under
    // the player on the next successful join. Connecting fails instead.
    expect(result).toBeNull();
  });

  it('issues no address when the server fails and no lease memory is wired at all', async () => {
    // `leaseCache` OMITTED: a client with nowhere to remember addresses has nothing to
    // fall back to, so it must fail rather than produce an address-shaped nothing.
    const deps = makeDeps(
      vi.fn(async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
    );

    await expect(joinHomeNetwork(deps, ESSID)).resolves.toBeNull();
  });

  it('posts to /api/network by default when no endpoint is configured', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const identity = generateIdentity();
    // `endpoint` OMITTED (not undefined) so the adapter falls back to its default —
    // exactOptionalPropertyTypes forbids an explicit `endpoint: undefined`.
    const deps: NetworkClientDeps = {
      identity,
      machineId: asMachineId(computeWorkstationId('skylab', identity.publicKeyHex)),
      gameConfig: GAME_CONFIG,
      fetchImpl: fetchSpy as unknown as typeof fetch,
    };

    await joinHomeNetwork(deps, ESSID);

    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/network',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('carries the workstation identity (hashed root password, never plaintext) in the register payload', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch, {
      gameConfig: {
        machineName: 'nebuchadnezzar',
        username: 'trinity',
        rootPassword: 'zion-secret',
      },
    });

    await joinHomeNetwork(deps, ESSID);

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      workstation_username: 'trinity',
      workstation_machine_name: 'nebuchadnezzar',
      workstation_root_hash: md5('zion-secret'),
    });
    expect(JSON.stringify(verified.payload)).not.toContain('zion-secret');
  });
});

describe('leaveHomeNetwork', () => {
  it('signs an unregisterOccupant request carrying the essid (fire-and-forget)', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    leaveHomeNetwork(deps, ESSID);

    expect(fetchSpy).toHaveBeenCalledWith(
      ENDPOINT,
      expect.objectContaining({ method: 'POST', headers: { 'Content-Type': 'application/json' } }),
    );
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({ action: 'unregisterOccupant', essid: ESSID });
  });

  it('swallows a thrown fetch (offline) — disconnect never fails on cleanup', async () => {
    const deps = makeDeps(
      vi.fn(async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
    );

    expect(() => leaveHomeNetwork(deps, ESSID)).not.toThrow();
    await Promise.resolve(); // flush the swallowed rejection so it can't leak between tests
  });
});

describe('resolvePublic', () => {
  it('signs a resolvePublicScan request and reports the host found from the server', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, found: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await resolvePublic(deps, '203.0.113.7', HOP_BOX);

    expect(result).toEqual({ found: true, ports: [] });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'resolvePublicScan',
      target: '203.0.113.7',
      caller_machine_id: HOP_BOX,
    });
  });

  it("parses the open ports the server resolved from the owner's record", async () => {
    const ports = [
      { port: 2222, service: 'ssh' },
      { port: 80, service: 'http' },
    ];
    const deps = makeDeps(
      vi.fn(async () =>
        jsonResponse(200, { ok: true, found: true, ports }),
      ) as unknown as typeof fetch,
    );

    expect(await resolvePublic(deps, '203.0.113.7', HOP_BOX)).toEqual({ found: true, ports });
  });

  it('reports the host not found when the server resolves nothing at that IP', async () => {
    const deps = makeDeps(
      vi.fn(async () =>
        jsonResponse(200, { ok: true, found: false, ports: [] }),
      ) as unknown as typeof fetch,
    );

    expect(await resolvePublic(deps, '203.0.113.7', HOP_BOX)).toEqual({ found: false, ports: [] });
  });

  it('treats a non-ok response as host down even when its body claims found', async () => {
    // Adversarial body: a 500 must short-circuit to host-down BEFORE the body is
    // read, so a `found: true` payload on an error status is never trusted.
    const deps = makeDeps(
      vi.fn(async () =>
        jsonResponse(500, { found: true, ports: [{ port: 22, service: 'ssh' }] }),
      ) as unknown as typeof fetch,
    );

    expect(await resolvePublic(deps, '203.0.113.7', HOP_BOX)).toEqual({ found: false, ports: [] });
  });

  it('treats a null / malformed JSON body as host down', async () => {
    const deps = makeDeps(vi.fn(async () => jsonResponse(200, null)) as unknown as typeof fetch);

    expect(await resolvePublic(deps, '203.0.113.7', HOP_BOX)).toEqual({ found: false, ports: [] });
  });

  it('treats a thrown fetch (offline) as host down', async () => {
    const deps = makeDeps(
      vi.fn(async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
    );

    expect(await resolvePublic(deps, '203.0.113.7', HOP_BOX)).toEqual({ found: false, ports: [] });
  });
});

describe('resolveInnerGateway', () => {
  it('signs a resolveInnerGatewayScan request with the essid + target and parses the resolved ports', async () => {
    const ports = [
      { port: 22, service: 'ssh' },
      { port: 2222, service: 'ssh' },
    ];
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, found: true, ports }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await resolveInnerGateway(deps, ESSID, '192.168.1.37', HOP_BOX);

    expect(result).toEqual({ found: true, ports });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'resolveInnerGatewayScan',
      essid: ESSID,
      target: '192.168.1.37',
      caller_machine_id: HOP_BOX,
    });
  });

  it('reports the host found with an empty port list when the server omits ports', async () => {
    const deps = makeDeps(
      vi.fn(async () => jsonResponse(200, { ok: true, found: true })) as unknown as typeof fetch,
    );

    expect(await resolveInnerGateway(deps, ESSID, '192.168.1.37', HOP_BOX)).toEqual({
      found: true,
      ports: [],
    });
  });

  it('reports the host not found when the server resolves no inner gateway', async () => {
    const deps = makeDeps(
      vi.fn(async () =>
        jsonResponse(200, { ok: true, found: false, ports: [] }),
      ) as unknown as typeof fetch,
    );

    expect(await resolveInnerGateway(deps, ESSID, '192.168.1.37', HOP_BOX)).toEqual({
      found: false,
      ports: [],
    });
  });

  it('treats a non-ok response as host down even when its body claims found', async () => {
    const deps = makeDeps(
      vi.fn(async () =>
        jsonResponse(500, { found: true, ports: [{ port: 22, service: 'ssh' }] }),
      ) as unknown as typeof fetch,
    );

    expect(await resolveInnerGateway(deps, ESSID, '192.168.1.37', HOP_BOX)).toEqual({
      found: false,
      ports: [],
    });
  });

  it('treats a thrown fetch (offline) as host down', async () => {
    const deps = makeDeps(
      vi.fn(async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
    );

    expect(await resolveInnerGateway(deps, ESSID, '192.168.1.37', HOP_BOX)).toEqual({
      found: false,
      ports: [],
    });
  });
});

describe('resolveOccupant', () => {
  it('signs a resolveOccupantScan request naming the box it runs on and parses the ports', async () => {
    const ports = [{ port: 22, service: 'ssh' }];
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, found: true, ports }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await resolveOccupant(deps, ESSID, '192.168.1.37', HOP_BOX);

    expect(result).toEqual({ found: true, ports });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'resolveOccupantScan',
      essid: ESSID,
      target: '192.168.1.37',
      caller_machine_id: HOP_BOX,
    });
  });

  it('answers null, not host-down, when the server refuses', async () => {
    const deps = makeDeps(
      vi.fn(async () => jsonResponse(403, { error: 'wrong_network' })) as unknown as typeof fetch,
    );

    expect(await resolveOccupant(deps, ESSID, '192.168.1.37', HOP_BOX)).toBeNull();
  });
});

describe('resolveDownHosts', () => {
  it('signs a resolveDownHosts request for the essid and returns the addresses that are down', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, down: ['192.168.1.37'] }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await resolveDownHosts(deps, ESSID, HOP_BOX);

    expect(result).toEqual(['192.168.1.37']);
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'resolveDownHosts',
      essid: ESSID,
      caller_machine_id: HOP_BOX,
    });
  });

  it('calls no box down when the server cannot be asked', async () => {
    const deps = makeDeps(
      vi.fn(async () => jsonResponse(500, { error: 'patches_lookup_failed' })) as unknown as typeof fetch,
    );

    // Our own failed round trip says nothing about the boxes, which the seeded world has
    // already placed on the LAN — so the sweep lists them all, as it always did.
    expect(await resolveDownHosts(deps, ESSID, HOP_BOX)).toEqual([]);
  });

  it('calls no box down when the request never reaches the server', async () => {
    const deps = makeDeps(
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      }) as unknown as typeof fetch,
    );

    expect(await resolveDownHosts(deps, ESSID, HOP_BOX)).toEqual([]);
  });
});

describe('resolveSameLan', () => {
  it('signs a resolveSameLanScan request with the essid + target and parses the resolved ports', async () => {
    const ports = [{ port: 6379, service: 'redis', version: 'Redis 7.4.0' }];
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, found: true, ports }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await resolveSameLan(deps, ESSID, '192.168.1.37', HOP_BOX);

    expect(result).toEqual({ found: true, ports });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'resolveSameLanScan',
      essid: ESSID,
      target: '192.168.1.37',
      caller_machine_id: HOP_BOX,
    });
  });

  it('reports the host down when the server resolves a bricked sibling', async () => {
    const deps = makeDeps(
      vi.fn(async () =>
        jsonResponse(200, { ok: true, found: false, ports: [] }),
      ) as unknown as typeof fetch,
    );

    expect(await resolveSameLan(deps, ESSID, '192.168.1.37', HOP_BOX)).toEqual({
      found: false,
      ports: [],
    });
  });

  it('answers null — not host-down — when the server refuses', async () => {
    const deps = makeDeps(
      vi.fn(async () => jsonResponse(500, { error: 'patches_lookup_failed' })) as unknown as typeof fetch,
    );

    // Deliberately NOT the inner gateway's degrade. The host list has already placed
    // this box on the LAN, so reporting our own failed round trip as "down" would say a
    // live neighbour is gone; `null` says we could not ask, and the scan lists the host
    // with no port table.
    expect(await resolveSameLan(deps, ESSID, '192.168.1.37', HOP_BOX)).toBeNull();
  });

  it('answers null when the fetch throws (offline)', async () => {
    const deps = makeDeps(
      vi.fn(async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
    );

    expect(await resolveSameLan(deps, ESSID, '192.168.1.37', HOP_BOX)).toBeNull();
  });
});

describe('resolveOccupants', () => {
  const OCCUPANTS = [
    { workstation_machine_id: 'skylab-aaaa', localIp: '192.168.50.88', machineName: 'alice-rig' },
  ];

  it('signs a resolveOccupants request carrying the essid and returns the served occupants', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, occupants: OCCUPANTS }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await resolveOccupants(deps, ESSID);

    expect(result).toEqual(OCCUPANTS);
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({ action: 'resolveOccupants', essid: ESSID });
    expect(verified.payload).not.toHaveProperty('caller_machine_id');
  });

  it('names the box the read is run from, when there is one', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, occupants: OCCUPANTS }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await resolveOccupants(deps, ESSID, 'hop-box-1');

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({ essid: ESSID, caller_machine_id: 'hop-box-1' });
  });

  it('degrades to an empty list when the caller is not an occupant (403)', async () => {
    const deps = makeDeps(
      vi.fn(async () =>
        jsonResponse(403, { error: 'wrong_network' }),
      ) as unknown as typeof fetch,
    );

    expect(await resolveOccupants(deps, ESSID)).toEqual([]);
  });

  it('degrades to an empty list on a non-ok response even when its body lists occupants', async () => {
    // Adversarial: a 500 must short-circuit BEFORE the body is trusted, so a forged
    // occupant list on an error status is never surfaced into the scan.
    const deps = makeDeps(
      vi.fn(async () => jsonResponse(500, { ok: true, occupants: OCCUPANTS })) as unknown as typeof fetch,
    );

    expect(await resolveOccupants(deps, ESSID)).toEqual([]);
  });

  it('degrades to an empty list when the body does not confirm ok', async () => {
    const deps = makeDeps(
      vi.fn(async () => jsonResponse(200, { ok: false, occupants: OCCUPANTS })) as unknown as typeof fetch,
    );

    expect(await resolveOccupants(deps, ESSID)).toEqual([]);
  });

  it('degrades to an empty list when the response omits the occupants', async () => {
    const deps = makeDeps(
      vi.fn(async () => jsonResponse(200, { ok: true })) as unknown as typeof fetch,
    );

    expect(await resolveOccupants(deps, ESSID)).toEqual([]);
  });

  it('degrades to an empty list on a thrown fetch (offline)', async () => {
    const deps = makeDeps(
      vi.fn(async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
    );

    expect(await resolveOccupants(deps, ESSID)).toEqual([]);
  });
});

describe('resolveOccupiedEssids', () => {
  const ESSIDS = ['STARK-WIFI', 'NAKATOMI-PLAZA'];
  const TOWN = 'Millbrook';
  const LEASED = ['BEAN-THERE-WIFI'];

  /** What a scan falls back to when the server cannot be asked: no occupied networks to
   *  inject, and the town the player's key draws, since that is all the client knows. */
  const fallbackFor = (deps: NetworkClientDeps) => ({
    town: startingTown(deps.identity.publicKeyHex),
    occupiedEssids: [],
    leasedEssids: [],
  });

  it('signs a resolveOccupiedEssids request and returns the served town, names and leases', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, { ok: true, essids: ESSIDS, leased: LEASED, town: TOWN }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await resolveOccupiedEssids(deps);

    expect(result).toEqual({ town: TOWN, occupiedEssids: ESSIDS, leasedEssids: LEASED });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({ action: 'resolveOccupiedEssids' });
  });

  it('falls back on a non-ok response even when its body lists names and a town', async () => {
    // Adversarial: a 500 must short-circuit before the body is trusted, so a forged
    // name list on an error status is never injected into the scan.
    const deps = makeDeps(
      vi.fn(async () =>
        jsonResponse(500, { ok: true, essids: ESSIDS, leased: LEASED, town: TOWN }),
      ) as unknown as typeof fetch,
    );

    expect(await resolveOccupiedEssids(deps)).toEqual(fallbackFor(deps));
  });

  it('falls back when the body does not confirm ok', async () => {
    const deps = makeDeps(
      vi.fn(async () =>
        jsonResponse(200, { ok: false, essids: ESSIDS, leased: LEASED, town: TOWN }),
      ) as unknown as typeof fetch,
    );

    expect(await resolveOccupiedEssids(deps)).toEqual(fallbackFor(deps));
  });

  it('falls back when the response omits the names', async () => {
    const deps = makeDeps(
      vi.fn(async () =>
        jsonResponse(200, { ok: true, leased: LEASED, town: TOWN }),
      ) as unknown as typeof fetch,
    );

    expect(await resolveOccupiedEssids(deps)).toEqual(fallbackFor(deps));
  });

  it('falls back when the response omits the town', async () => {
    const deps = makeDeps(
      vi.fn(async () =>
        jsonResponse(200, { ok: true, essids: ESSIDS, leased: LEASED }),
      ) as unknown as typeof fetch,
    );

    expect(await resolveOccupiedEssids(deps)).toEqual(fallbackFor(deps));
  });

  it('falls back when the response omits the leases', async () => {
    const deps = makeDeps(
      vi.fn(async () =>
        jsonResponse(200, { ok: true, essids: ESSIDS, town: TOWN }),
      ) as unknown as typeof fetch,
    );

    expect(await resolveOccupiedEssids(deps)).toEqual(fallbackFor(deps));
  });

  it('falls back on a thrown fetch (offline)', async () => {
    const deps = makeDeps(
      vi.fn(async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
    );

    expect(await resolveOccupiedEssids(deps)).toEqual(fallbackFor(deps));
  });
});

describe('resolveCrossPlayerFs', () => {
  const A_TREE = dir(
    { srv: dir({ 'loot.txt': file('OWNED_BY_A', TRAVERSABLE_DIR) }, TRAVERSABLE_DIR) },
    TRAVERSABLE_DIR,
  );
  const MACHINE_ID = 'skylab-deadbeef';

  it('signs a resolveCrossPlayerFs request and deserializes the served tree', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, { ok: true, tree: serializeTree(A_TREE) }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const result = await resolveCrossPlayerFs(deps, MACHINE_ID);

    expect(result).toEqual(A_TREE);
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'resolveCrossPlayerFs',
      machine_id: MACHINE_ID,
    });
  });

  it('returns null on a non-ok response (so the caller can fall back)', async () => {
    const deps = makeDeps(
      vi.fn(async () => jsonResponse(403, { error: 'no_session' })) as unknown as typeof fetch,
    );

    expect(await resolveCrossPlayerFs(deps, MACHINE_ID)).toBeNull();
  });

  it('returns null on a non-ok response even when its body carries a valid tree', async () => {
    // Adversarial: a 500 must short-circuit BEFORE the body is trusted, so a forged
    // {ok:true, tree} on an error status is never deserialized into a usable FS.
    const deps = makeDeps(
      vi.fn(async () =>
        jsonResponse(500, { ok: true, tree: serializeTree(A_TREE) }),
      ) as unknown as typeof fetch,
    );

    expect(await resolveCrossPlayerFs(deps, MACHINE_ID)).toBeNull();
  });

  it('returns null when the body does not confirm ok', async () => {
    const deps = makeDeps(
      vi.fn(async () =>
        jsonResponse(200, { ok: false, tree: serializeTree(A_TREE) }),
      ) as unknown as typeof fetch,
    );

    expect(await resolveCrossPlayerFs(deps, MACHINE_ID)).toBeNull();
  });

  it('returns null when the response omits the tree', async () => {
    const deps = makeDeps(
      vi.fn(async () => jsonResponse(200, { ok: true })) as unknown as typeof fetch,
    );

    expect(await resolveCrossPlayerFs(deps, MACHINE_ID)).toBeNull();
  });

  it('returns null on a malformed tree rather than throwing', async () => {
    const deps = makeDeps(
      vi.fn(async () => jsonResponse(200, { ok: true, tree: 42 })) as unknown as typeof fetch,
    );

    expect(await resolveCrossPlayerFs(deps, MACHINE_ID)).toBeNull();
  });

  it('returns null on a thrown fetch (offline)', async () => {
    const deps = makeDeps(
      vi.fn(async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
    );

    expect(await resolveCrossPlayerFs(deps, MACHINE_ID)).toBeNull();
  });
});

describe('fetchPublicPage', () => {
  const PARAMS = {
    target: '203.0.113.7',
    port: 80,
    path: '/status.html',
    callerMachineId: asMachineId(HOP_BOX),
  };

  it('signs a resolveHttpFetch request, naming the hop it ran from, and returns the page', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, { ok: true, content: '<h1>hi</h1>', server: 'apache2' }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await fetchPublicPage(deps, PARAMS)).toEqual({
      ok: true,
      content: '<h1>hi</h1>',
      server: 'apache2',
    });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    // The client box travels as `caller_machine_id`, not the camelCase field name.
    expect(verified.payload).toMatchObject({
      action: 'resolveHttpFetch',
      target: PARAMS.target,
      port: PARAMS.port,
      path: PARAMS.path,
      caller_machine_id: HOP_BOX,
    });
  });

  it.each([true, false])(
    'passes on the server saying whether the request took the box off its network (%s)',
    async (left) => {
      const deps = makeDeps(
        vi.fn(async () =>
          jsonResponse(200, { ok: true, content: '<p>ok</p>', server: 'nginx', left }),
        ) as unknown as typeof fetch,
      );

      expect(await fetchPublicPage(deps, PARAMS)).toEqual({
        ok: true,
        content: '<p>ok</p>',
        server: 'nginx',
        left,
      });
    },
  );

  it('reads a leaving that is not a plain yes or no as no word at all', async () => {
    const deps = makeDeps(
      vi.fn(async () =>
        jsonResponse(200, { ok: true, content: '<p>ok</p>', server: 'nginx', left: 'yes' }),
      ) as unknown as typeof fetch,
    );

    expect(await fetchPublicPage(deps, PARAMS)).toEqual({
      ok: true,
      content: '<p>ok</p>',
      server: 'nginx',
    });
  });

  it('sends a form as the body of the request', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(405, { error: 'method_not_allowed', server: 'nginx' }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await fetchPublicPage(deps, { ...PARAMS, body: 'handle=neo&password=s3cret' });

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'resolveHttpFetch',
      body: 'handle=neo&password=s3cret',
    });
  });

  it('sends the login a form carries beside it', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, { ok: true, content: '<p>Posted as neo.</p>', server: 'nginx' }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await fetchPublicPage(deps, {
      ...PARAMS,
      body: 'title=Hi&body=there',
      login: { handle: 'neo', password: 's3cret' },
    });

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      body: 'title=Hi&body=there',
      login: { handle: 'neo', password: 's3cret' },
    });
  });

  it('sends no body and no login for a plain fetch', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, { ok: true, content: '<h1>hi</h1>', server: 'nginx' }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await fetchPublicPage(deps, PARAMS);

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).not.toHaveProperty('body');
    expect(verified.payload).not.toHaveProperty('login');
  });

  it('reports a 405 as the server refusing the POST, naming the program that refused it', async () => {
    const deps = makeDeps(
      vi.fn(async () =>
        jsonResponse(405, { error: 'method_not_allowed', server: 'apache2' }),
      ) as unknown as typeof fetch,
    );

    expect(await fetchPublicPage(deps, { ...PARAMS, body: 'a=b' })).toEqual({
      ok: false,
      error: 'method_not_allowed',
      server: 'apache2',
    });
  });

  it('reads a refusal that happens to name a server as that refusal, not as a 405', async () => {
    const deps = makeDeps(
      vi.fn(async () =>
        jsonResponse(404, { error: 'not_found', server: 'nginx' }),
      ) as unknown as typeof fetch,
    );

    expect(await fetchPublicPage(deps, { ...PARAMS, body: 'a=b' })).toEqual({
      ok: false,
      error: 'not_found',
    });
  });

  it('treats a 405 that names no server as a reply it cannot read', async () => {
    const deps = makeDeps(
      vi.fn(async () =>
        jsonResponse(405, { error: 'method_not_allowed' }),
      ) as unknown as typeof fetch,
    );

    expect(await fetchPublicPage(deps, { ...PARAMS, body: 'a=b' })).toEqual({
      ok: false,
      error: 'network_error',
    });
  });

  it('passes an empty page through as a page, not as a failure', async () => {
    const deps = makeDeps(
      vi.fn(async () =>
        jsonResponse(200, { ok: true, content: '', server: 'nginx' }),
      ) as unknown as typeof fetch,
    );

    expect(await fetchPublicPage(deps, PARAMS)).toEqual({ ok: true, content: '', server: 'nginx' });
  });

  it.each([
    ['says it is not ok', { ok: false, content: '<h1>hi</h1>', server: 'nginx' }],
    ['carries no text', { ok: true, content: 7, server: 'nginx' }],
  ])('treats a 200 that %s as a reply it cannot read', async (_case, body) => {
    const deps = makeDeps(vi.fn(async () => jsonResponse(200, body)) as unknown as typeof fetch);

    expect(await fetchPublicPage(deps, PARAMS)).toEqual({ ok: false, error: 'network_error' });
  });

  it('treats a page that names no server as a reply it cannot read', async () => {
    // A `Server` header has to come from somewhere; inventing one here would put a
    // program on the far box that the far box never named.
    const deps = makeDeps(
      vi.fn(async () => jsonResponse(200, { ok: true, content: '<h1>hi</h1>' })) as unknown as typeof fetch,
    );

    expect(await fetchPublicPage(deps, PARAMS)).toEqual({ ok: false, error: 'network_error' });
  });

  it('reports the target unreachable when the server refuses to reach it', async () => {
    const deps = makeDeps(
      vi.fn(async () =>
        jsonResponse(404, { error: 'host_unreachable' }),
      ) as unknown as typeof fetch,
    );

    expect(await fetchPublicPage(deps, PARAMS)).toEqual({
      ok: false,
      error: 'host_unreachable',
    });
  });

  it('reports a 404 from a target that was reached', async () => {
    const deps = makeDeps(
      vi.fn(async () => jsonResponse(404, { error: 'not_found' })) as unknown as typeof fetch,
    );

    expect(await fetchPublicPage(deps, PARAMS)).toEqual({ ok: false, error: 'not_found' });
  });

  it('blames our own side, not the target, when the server itself fails', async () => {
    // A 500 is OUR outage. Reporting it as `host_unreachable` would tell the player
    // their target is dark, which is a different — and false — claim about the world.
    const deps = makeDeps(
      vi.fn(async () =>
        jsonResponse(500, { error: 'network_lookup_failed' }),
      ) as unknown as typeof fetch,
    );

    expect(await fetchPublicPage(deps, PARAMS)).toEqual({ ok: false, error: 'network_error' });
  });

  it('trusts only a body that claims success, whatever content rides along', async () => {
    // A 200 whose body does not say `ok` is not a page we may print, even when it carries
    // a content-shaped string. The claim is what makes it a served page.
    const deps = makeDeps(
      vi.fn(async () =>
        jsonResponse(200, { ok: false, content: '<h1>not really served</h1>' }),
      ) as unknown as typeof fetch,
    );

    expect(await fetchPublicPage(deps, PARAMS)).toEqual({ ok: false, error: 'network_error' });
  });

  it('never prints a blank page from a 200 it cannot read', async () => {
    const deps = makeDeps(
      vi.fn(async () => jsonResponse(200, { ok: true })) as unknown as typeof fetch,
    );

    expect(await fetchPublicPage(deps, PARAMS)).toEqual({ ok: false, error: 'network_error' });
  });

  it('treats a thrown fetch (offline) as our own failure to ask', async () => {
    const deps = makeDeps(
      vi.fn(async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
    );

    expect(await fetchPublicPage(deps, PARAMS)).toEqual({ ok: false, error: 'network_error' });
  });
});

describe('openMailInbox', () => {
  const LOGIN = { handle: 'neo', password: 's3cret' };
  const WELCOME = {
    number: 1,
    sender: 'noreply@emailit.io',
    subject: 'Welcome to emailit.io',
    delivered_at: '2026-10-15T09:12:03.123456+00:00',
    read: false,
  };

  it('signs a resolveMail request carrying the handle and password, and returns the inbox', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, messages: [WELCOME] }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await openMailInbox(deps, LOGIN)).toEqual({
      ok: true,
      messages: [
        {
          number: 1,
          sender: 'noreply@emailit.io',
          subject: 'Welcome to emailit.io',
          deliveredAt: '2026-10-15T09:12:03.123456+00:00',
          read: false,
        },
      ],
    });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'resolveMail',
      op: 'list',
      handle: 'neo',
      password: 's3cret',
    });
  });

  it.each([
    [401, { error: 'login_failed' }, 'login_failed'],
    [429, { error: 'throttled' }, 'throttled'],
    [404, { error: 'host_unreachable' }, 'host_unreachable'],
    [500, { error: 'mail_failed' }, 'network_error'],
    [401, { error: 'signature_invalid' }, 'network_error'],
  ])('reads a %i %o as %s', async (status, body, error) => {
    const fetchSpy = vi.fn(async () => jsonResponse(status, body));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await openMailInbox(deps, LOGIN)).toEqual({ ok: false, error });
  });

  it('reads an inbox it cannot parse as the request failing, not as an empty inbox', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, { ok: true, messages: [{ ...WELCOME, number: 'one' }] }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await openMailInbox(deps, LOGIN)).toEqual({ ok: false, error: 'network_error' });
  });

  it('reads a request that never came back as the request failing', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await openMailInbox(deps, LOGIN)).toEqual({ ok: false, error: 'network_error' });
  });
});

describe('readMailMessage', () => {
  const LOGIN = { handle: 'neo', password: 's3cret' };
  const OPENED = {
    number: 1,
    sender: 'noreply@emailit.io',
    subject: 'Welcome to emailit.io',
    delivered_at: '2026-10-15T09:12:03.123456+00:00',
    body: 'Welcome to emailit.io, neo.\n',
  };

  it('signs a resolveMail request naming the message, and returns it', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, message: OPENED }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await readMailMessage(deps, LOGIN, 1, { mark: true })).toEqual({
      ok: true,
      message: {
        number: 1,
        sender: 'noreply@emailit.io',
        subject: 'Welcome to emailit.io',
        deliveredAt: '2026-10-15T09:12:03.123456+00:00',
        body: 'Welcome to emailit.io, neo.\n',
      },
    });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'resolveMail',
      op: 'read',
      handle: 'neo',
      password: 's3cret',
      number: 1,
      mark: true,
    });
  });

  it('returns the file a message carries', async () => {
    const attachment = { name: 'IMG_0412.jpg', content: 'Exif noise' };
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, { ok: true, message: { ...OPENED, attachment } }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const opened = await readMailMessage(deps, LOGIN, 1, { mark: true });

    expect(opened.ok && opened.message.attachment).toEqual(attachment);
  });

  it('returns no file for a message that carries none', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, message: OPENED }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    const opened = await readMailMessage(deps, LOGIN, 1, { mark: true });

    expect(opened.ok && opened.message).not.toHaveProperty('attachment');
  });

  it('asks for the message to be left unread when told to', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true, message: OPENED }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await readMailMessage(deps, LOGIN, 1, { mark: false });

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({ op: 'read', number: 1, mark: false });
  });

  it.each([
    [404, { error: 'no_message' }, 'no_message'],
    [401, { error: 'login_failed' }, 'login_failed'],
    [429, { error: 'throttled' }, 'throttled'],
    [404, { error: 'host_unreachable' }, 'host_unreachable'],
    [500, { error: 'mail_failed' }, 'network_error'],
  ])('reads a %i %o as %s', async (status, body, error) => {
    const fetchSpy = vi.fn(async () => jsonResponse(status, body));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await readMailMessage(deps, LOGIN, 1, { mark: true })).toEqual({ ok: false, error });
  });

  it('reads a message it cannot parse as the request failing', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, { ok: true, message: { ...OPENED, body: undefined } }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await readMailMessage(deps, LOGIN, 1, { mark: true })).toEqual({
      ok: false,
      error: 'network_error',
    });
  });

  it('reads a request that never came back as the request failing', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await readMailMessage(deps, LOGIN, 1, { mark: true })).toEqual({
      ok: false,
      error: 'network_error',
    });
  });
});

describe('sendMail', () => {
  const LOGIN = { handle: 'neo', password: 's3cret' };
  const MESSAGE = { to: 'trin', subject: 'hello there', body: 'hi trin' };

  it('signs a resolveMail request carrying the message, and says it went', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await sendMail(deps, LOGIN, MESSAGE)).toEqual({ ok: true });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'resolveMail',
      op: 'send',
      handle: 'neo',
      password: 's3cret',
      to: 'trin',
      subject: 'hello there',
      body: 'hi trin',
    });
  });

  it('carries the file the message carries', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);
    const attachment = { name: 'IMG_0412.jpg', content: 'Exif noise' };

    await sendMail(deps, LOGIN, { ...MESSAGE, attachment });

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({ op: 'send', attachment });
  });

  it('carries no file field when the message carries none', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await sendMail(deps, LOGIN, MESSAGE);

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).not.toHaveProperty('attachment');
  });

  it.each([
    [404, { error: 'no_mailbox' }, 'no_mailbox'],
    [409, { error: 'mailbox_full' }, 'mailbox_full'],
    [429, { error: 'send_limited' }, 'send_limited'],
    [401, { error: 'login_failed' }, 'login_failed'],
    [429, { error: 'throttled' }, 'throttled'],
    [404, { error: 'host_unreachable' }, 'host_unreachable'],
    [500, { error: 'mail_failed' }, 'network_error'],
    [400, { error: 'payload_invalid' }, 'network_error'],
  ])('reads a %i %o as %s', async (status, body, error) => {
    const fetchSpy = vi.fn(async () => jsonResponse(status, body));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await sendMail(deps, LOGIN, MESSAGE)).toEqual({ ok: false, error });
  });

  it('reads a 200 that does not say it went as the request failing', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: false }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await sendMail(deps, LOGIN, MESSAGE)).toEqual({ ok: false, error: 'network_error' });
  });

  it('reads a request that never came back as the request failing', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await sendMail(deps, LOGIN, MESSAGE)).toEqual({ ok: false, error: 'network_error' });
  });
});

describe('deleteMailMessage', () => {
  const LOGIN = { handle: 'neo', password: 's3cret' };

  it('signs a resolveMail request naming the message, and says it is gone', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await deleteMailMessage(deps, LOGIN, 2)).toEqual({ ok: true });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'resolveMail',
      op: 'delete',
      handle: 'neo',
      password: 's3cret',
      number: 2,
    });
  });

  it.each([
    [404, { error: 'no_message' }, 'no_message'],
    [401, { error: 'login_failed' }, 'login_failed'],
    [429, { error: 'throttled' }, 'throttled'],
    [404, { error: 'host_unreachable' }, 'host_unreachable'],
    [500, { error: 'mail_failed' }, 'network_error'],
  ])('reads a %i %o as %s', async (status, body, error) => {
    const fetchSpy = vi.fn(async () => jsonResponse(status, body));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await deleteMailMessage(deps, LOGIN, 2)).toEqual({ ok: false, error });
  });

  it('reads a 200 that does not say it is gone as the request failing', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, {}));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await deleteMailMessage(deps, LOGIN, 2)).toEqual({ ok: false, error: 'network_error' });
  });

  it('reads a request that never came back as the request failing', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await deleteMailMessage(deps, LOGIN, 2)).toEqual({ ok: false, error: 'network_error' });
  });
});

describe('changeMailPassword', () => {
  const LOGIN = { handle: 'neo', password: 's3cret' };

  it('signs a resolveMail request carrying the old password and the new, and says it changed', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, { ok: true }));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await changeMailPassword(deps, LOGIN, 'n3wer')).toEqual({ ok: true });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'resolveMail',
      op: 'passwd',
      handle: 'neo',
      password: 's3cret',
      newPassword: 'n3wer',
    });
  });

  it.each([
    [401, { error: 'login_failed' }, 'login_failed'],
    [429, { error: 'throttled' }, 'throttled'],
    [404, { error: 'host_unreachable' }, 'host_unreachable'],
    [404, { error: 'no_message' }, 'network_error'],
    [500, { error: 'mail_failed' }, 'network_error'],
  ])('reads a %i %o as %s', async (status, body, error) => {
    const fetchSpy = vi.fn(async () => jsonResponse(status, body));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await changeMailPassword(deps, LOGIN, 'n3wer')).toEqual({ ok: false, error });
  });

  it('reads a 200 that does not say it changed as the request failing', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, {}));
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await changeMailPassword(deps, LOGIN, 'n3wer')).toEqual({
      ok: false,
      error: 'network_error',
    });
  });

  it('reads a request that never came back as the request failing', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await changeMailPassword(deps, LOGIN, 'n3wer')).toEqual({
      ok: false,
      error: 'network_error',
    });
  });
});

describe('fetchOccupantPage', () => {
  const PARAMS = {
    essid: ESSID,
    target: '192.168.7.42',
    port: 8080,
    path: '/status.html',
    callerMachineId: asMachineId(HOP_BOX),
  };

  it('signs a resolveOccupantFetch request, naming the network and the box it ran from, and returns the page', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, { ok: true, content: '<h1>hi</h1>', server: 'apache2' }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await fetchOccupantPage(deps, PARAMS)).toEqual({
      ok: true,
      content: '<h1>hi</h1>',
      server: 'apache2',
    });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'resolveOccupantFetch',
      essid: ESSID,
      target: PARAMS.target,
      port: PARAMS.port,
      path: PARAMS.path,
      caller_machine_id: HOP_BOX,
    });
  });

  it('sends a form as the body of the request', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(405, { error: 'method_not_allowed', server: 'nginx' }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await fetchOccupantPage(deps, { ...PARAMS, body: 'handle=neo&password=s3cret' });

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'resolveOccupantFetch',
      body: 'handle=neo&password=s3cret',
    });
  });

  it('sends no body for a plain fetch', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, { ok: true, content: '<h1>hi</h1>', server: 'nginx' }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    await fetchOccupantPage(deps, PARAMS);

    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).not.toHaveProperty('body');
  });

  it('reports a 405 as the server refusing the POST, naming the program that refused it', async () => {
    const deps = makeDeps(
      vi.fn(async () =>
        jsonResponse(405, { error: 'method_not_allowed', server: 'apache2' }),
      ) as unknown as typeof fetch,
    );

    expect(await fetchOccupantPage(deps, { ...PARAMS, body: 'a=b' })).toEqual({
      ok: false,
      error: 'method_not_allowed',
      server: 'apache2',
    });
  });

  it('treats a 405 that names no server as a reply it cannot read', async () => {
    const deps = makeDeps(
      vi.fn(async () =>
        jsonResponse(405, { error: 'method_not_allowed' }),
      ) as unknown as typeof fetch,
    );

    expect(await fetchOccupantPage(deps, { ...PARAMS, body: 'a=b' })).toEqual({
      ok: false,
      error: 'network_error',
    });
  });

  it('passes an empty page through as a page, not as a failure', async () => {
    const deps = makeDeps(
      vi.fn(async () =>
        jsonResponse(200, { ok: true, content: '', server: 'nginx' }),
      ) as unknown as typeof fetch,
    );

    expect(await fetchOccupantPage(deps, PARAMS)).toEqual({
      ok: true,
      content: '',
      server: 'nginx',
    });
  });

  it.each(['host_unreachable', 'connection_refused', 'not_found'] as const)(
    'reports %s as the box’s own answer',
    async (error) => {
      const deps = makeDeps(
        vi.fn(async () => jsonResponse(404, { error })) as unknown as typeof fetch,
      );

      expect(await fetchOccupantPage(deps, PARAMS)).toEqual({ ok: false, error });
    },
  );

  it.each([
    ['a server error', 500, { error: 'occupants_lookup_failed' }],
    ['a refusal at the LAN boundary', 403, { error: 'wrong_network' }],
  ])('blames our own side, not the box, for %s', async (_case, status, body) => {
    const deps = makeDeps(vi.fn(async () => jsonResponse(status, body)) as unknown as typeof fetch);

    expect(await fetchOccupantPage(deps, PARAMS)).toEqual({ ok: false, error: 'network_error' });
  });

  it.each([
    ['says it is not ok', { ok: false, content: '<h1>hi</h1>', server: 'nginx' }],
    ['carries no text', { ok: true, content: 7, server: 'nginx' }],
    ['names no server', { ok: true, content: '<h1>hi</h1>' }],
  ])('treats a 200 that %s as a reply it cannot read', async (_case, body) => {
    const deps = makeDeps(vi.fn(async () => jsonResponse(200, body)) as unknown as typeof fetch);

    expect(await fetchOccupantPage(deps, PARAMS)).toEqual({ ok: false, error: 'network_error' });
  });

  it('treats a thrown fetch (offline) as our own failure to ask', async () => {
    const deps = makeDeps(
      vi.fn(async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
    );

    expect(await fetchOccupantPage(deps, PARAMS)).toEqual({ ok: false, error: 'network_error' });
  });
});

describe('sweepOccupantPaths', () => {
  const PARAMS = {
    essid: ESSID,
    target: '192.168.7.42',
    port: 8080,
    callerMachineId: asMachineId(HOP_BOX),
  };
  const RESULTS = [
    { path: '/index.html', status: 200, size: 42 },
    { path: '/admin', status: 404, size: 0 },
  ];

  it('signs a resolveOccupantSweep request, naming the network and the box it ran from, and returns the run', async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse(200, { ok: true, dirlistFound: true, results: RESULTS }),
    );
    const deps = makeDeps(fetchSpy as unknown as typeof fetch);

    expect(await sweepOccupantPaths(deps, PARAMS)).toEqual({
      ok: true,
      dirlistFound: true,
      results: RESULTS,
    });
    const verified = await verifyPayload(sentEnvelope(fetchSpy));
    if (!verified.ok) throw new Error('expected verified envelope');
    expect(verified.payload).toMatchObject({
      action: 'resolveOccupantSweep',
      essid: ESSID,
      target: PARAMS.target,
      port: PARAMS.port,
      caller_machine_id: HOP_BOX,
    });
    // The list is read off the box server-side: a request carries no words.
    expect(verified.payload).not.toHaveProperty('words');
  });

  it('reports a box with no path list as that, not as an empty run', async () => {
    const deps = makeDeps(
      vi.fn(async () =>
        jsonResponse(200, { ok: true, dirlistFound: false, results: [] }),
      ) as unknown as typeof fetch,
    );

    expect(await sweepOccupantPaths(deps, PARAMS)).toEqual({
      ok: true,
      dirlistFound: false,
      results: [],
    });
  });

  it.each(['host_unreachable', 'connection_refused'] as const)(
    'reports %s as the box’s own answer',
    async (error) => {
      const deps = makeDeps(
        vi.fn(async () => jsonResponse(404, { error })) as unknown as typeof fetch,
      );

      expect(await sweepOccupantPaths(deps, PARAMS)).toEqual({ ok: false, error });
    },
  );

  it.each([
    ['a server error', 500, { error: 'dirlist_lookup_failed' }],
    ['a refusal at the LAN boundary', 403, { error: 'wrong_network' }],
    ['an answer only a fetch gives', 404, { error: 'not_found' }],
  ])('blames our own side, not the box, for %s', async (_case, status, body) => {
    const deps = makeDeps(vi.fn(async () => jsonResponse(status, body)) as unknown as typeof fetch);

    expect(await sweepOccupantPaths(deps, PARAMS)).toEqual({ ok: false, error: 'network_error' });
  });

  it.each([
    ['says it is not ok', { ok: false, dirlistFound: true, results: RESULTS }],
    ['carries no results', { ok: true, dirlistFound: true }],
  ])('treats a 200 that %s as a reply it cannot read', async (_case, body) => {
    const deps = makeDeps(vi.fn(async () => jsonResponse(200, body)) as unknown as typeof fetch);

    expect(await sweepOccupantPaths(deps, PARAMS)).toEqual({ ok: false, error: 'network_error' });
  });

  it('treats a thrown fetch (offline) as our own failure to ask', async () => {
    const deps = makeDeps(
      vi.fn(async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
    );

    expect(await sweepOccupantPaths(deps, PARAMS)).toEqual({ ok: false, error: 'network_error' });
  });
});
