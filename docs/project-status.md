# v2 — project arc & current status

Where the v2 rewrite stands, where to pick up next, and the record of how it got here. The working
rules are in [`conventions-and-gotchas.md`](./conventions-and-gotchas.md), deliberately deferred
work and future ideas in [`backlog.md`](./backlog.md), and the live status of a slice in flight in
its `plans/*.md`. When this doc and the code disagree, the code wins — fix the doc.

---

**The game was rewritten from scratch in Solid.js (v2), which now IS the repo; the legacy React
app was removed (source at git tag `legacy-final`, docs in [`legacy/`](./legacy/README.md)).** Why: legacy was single-player-first React with multiplayer
retrofitted (repeated deep scars) + pervasive React stale-closure bugs. The rewrite is
**multiplayer-first / server-authoritative**, Solid signals, with a **framework-agnostic
`core/`**. Design intent: [`legacy/rewrite-blueprint/`](./legacy/rewrite-blueprint/README.md).

Shipped so far (each milestone is in git history + its as-built doc/plan):

- **Generator epic** (Stories 0–1.5) ✅ — world generation from the Ed25519 identity.
- **Multiplayer / cross-player epic** (Stories 1–7) ✅ COMPLETE (v0.71.0). As-built:
  [`cross-player-architecture.md`](./cross-player-architecture.md) (**read first** for any
  cross-player work). Full live loop:
  `crack → connect → nmap <A pub IP> → ssh guest@<A.publicIp> → (read/create/edit/rm) →
  su root → rm /boot/vmlinuz → reboot`, after which A is **permanently bricked** (a `/boot`
  tombstone on the shared journal — `core/boot/bootFiles.ts` `canBoot`, journal-derived, no
  recovery) and **dark to everyone**. Stories 5 (cross-player home NAT), 6 (scan/connect/su
  traces), 7 (same-wifi shared-LAN occupancy) all shipped. The epic's plan file was retired on
  close-out; its deferred tail lives in `backlog.md` under "Cross-player / multiplayer deferred".
- **Story 5b — multi-layer generated networks ✅ COMPLETE (v0.85.0).** A home has a deep
  gateway **chain** behind its inner gateway: `inner → L2 → L3 …` (`seedNetworkDepth` 1–3,
  a max), keyed by the fronting gateway's `machine_id`. Each chain door is reachable
  (`ssh user@<inner>:<fwd>`), scannable (upstream + pivot), and player-configurable (L2
  write to its `rules.v4`/`acl.conf`). Chains mix **routers and switches** (a switch is a
  chain leaf that forwards nothing but ACL-filters its own downstream via `acl.conf`).
  **Deep-layer traces** log source = the fronting gateway's `<deep subnet>.1`: a deep ssh
  reach appends an `auth.log` line on the landed box (`Accepted`/`Failed password … from
  <.1>`); a deep-layer `nmap` is recorded by the same `nmapScan` action as a LAN one (on
  `/api/patches`), which appends `kern.log` per touched deep host through the shared
  `core/scan/deepScanHosts` resolver (client render + server trace can't drift; a switch
  fronting the layer records post-ACL ports) from the scanner's address on that layer.
  ⚠️ Two claims here were **superseded by shared-network reconciliation** (below):
  the **octet reservation** in `mergeLanOccupants` is gone (Slice 4), and depth is no longer
  per-player — chains are **ESSID-shared** (Slice 5), so the "cross-player depth deferred"
  note no longer applies. A fixed-IP mission catalog is still deferred (`backlog.md` under
  "Cross-player / multiplayer deferred"); pivot source-IP masking shipped as the operate-from-a-hop
  epic.

- **Unique public-IP allocation ✅ COMPLETE (v0.87.0).** A network's WAN address is now
  **server-issued and stored**, not derived: `network_public_ips(essid PK, public_ip UNIQUE)`
  plus a server-only `allocatePublicIp(essid, deps)` (lazy allocate on an ESSID's first join →
  draw via `generatePublicIp` → `INSERT … ON CONFLICT (essid) DO NOTHING` to win-or-read →
  redraw on a `public_ip` 23505; permanent, no GC), wired into `registerNetwork` in place of the
  old `home-public-${essid}` PRNG derivation (which could birthday-collide across ESSIDs).
  `assignHomeNetwork` returns `{localIp, hostname}` only — **no client-side public IP remains**.
  Superseded 2026-09-28 and retired 2026-09-29: every network's address is now derived from
  its place in the world (`world.ts` `publicAddress`), and the allocator, `generatePublicIp` and
  the table are gone (`20260929000000_drop_network_public_ips.sql`).

- **Shared-network reconciliation ✅ COMPLETE (sharing work at v0.94.0; registry removed in Slices 6a + 6b below)** (epic doc item #5, grilled & resolved
  2026-07-25). The ESSID becomes the seed for the whole LAN. Merged so far:
  - **Slice 1 (v0.88.0)** — one shared, contested AP gateway per ESSID; the per-player router
    retires. `computeApGatewayId(essid)`, ESSID-seeded hostname + admin password.
  - **Slice 2 (v0.89.0)** — a bricked AP gateway is dark on every interface, not just the WAN.
  - **Slice 3a (v0.90.0)** — occupant LAN addresses are **leased**, not derived:
    `network_lan_leases(essid, owner_key PK, octet, UNIQUE (essid, octet))` +
    `core/network/allocateLanLease.ts` (read-first → offer the derived octet → redraw on a
    `(essid, octet)` 23505 → bounded exhaustion), allocated in `registerNetwork` before any
    write. The first candidate is the octet the old derivation issued, so existing occupants
    lease the address they already hold and nobody is relocated. Leases are **permanent and
    outlive occupancy** (no GC) — reconnecting returns you to your address. Wire-check:
    `scripts/testLanLeaseAllocation.ts` (includes a genuinely concurrent colliding join).
  - **Slice 3b-i (v0.91.0)** — every address the SERVER resolves comes from the lease.
    `core/network/lanAddress.ts` holds the split: the `/24` stays ESSID-derived (it belongs to
    the AP), the host octet is the lease. `resolveOccupants` / `authCreateSessionSameLan` /
    `nmapScan` take one `listLeasesByEssid` read behind the LAN-boundary gate;
    `resolvePublicScan` / `authCreateSessionPublic` take a single-row `readLease` and
    `buildWorkstationResolver` now TAKES `lanIp` rather than deriving it, so the NAT-forward
    gate and the same-LAN path can never disagree on where a box is. ⚠️ The public half was
    **superseded at v0.99.0** (below): those two now take the ESSID-wide `listLeasesByEssid`
    like their same-LAN siblings, and `buildWorkstationResolver` is gone.
  - **Slice 3b-ii (v0.92.0, `879dcc4`)** — the player's OWN address is the leased one, and the client
    stops deriving addresses entirely. `registerNetwork` RETURNS the leased `local_ip`, so
    the join is what issues an address; `generateHomeLan` no longer places the player at all
    (it emits NPC filler only, still holding the derived octet vacant because the allocator
    offers that octet first), and the own view appends the player at the address `wlan0`
    holds via `withSelfHost`. **Offline posture**: `lanLeaseCache` remembers the issued
    address per ESSID — written by `persistConnection` (the ONE writer, so every path that
    addresses `wlan0` is covered), read by `restoreConnection` and by `joinHomeNetwork`'s
    fallback. A reconnect to an already-leased network works with the server down; a FIRST
    join to a new ESSID with the server unreachable now FAILS (`nmcli` reports it, `wlan0`
    stays clear) rather than silently addressing the player. `env.homeNetwork.join` returns
    `HomeNetworkAssignment | null` and both unwired fallbacks return null — nothing in the
    client allocates an address any more.
  - **Slice 4 (v0.93.0, `6733821`)** — every occupant of an ESSID sees the SAME LAN. `generateHomeLan`
    takes only the ESSID (no identity at all) and reads `lanSubnetPrefix` directly, so one
    population stands on the AP's `/24` for everybody. The L1 gateway devices moved with it:
    `computeInnerGatewayId` / `buildInnerGatewayBaseFs` / `buildSwitchBaseFs` /
    `seedInnerGatewayHostname` / `seedInnerGatewayAdminPw` are now keyed `(essid, octet)`, so
    two occupants reach ONE inner gateway with one journal and one root password. So are the
    NPC boxes themselves — `buildRemoteHostFs` / `hostServices` / `buildDeepHostFs` are keyed
    `(essid, ip)`: sharing a `machine_id` is not enough, because the journal replays over the
    base tree, and a per-viewer tree meant one occupant's write landed on a machine the other
    did not have. This closes the `hostMachineId` **aliasing bug** (two occupants' same-octet
    NPCs collided onto one id from a 6-name pool roughly 1 in 6 draws, quietly sharing a
    journal between boxes that were not the same box). Two rules died with it: the
    **gateway-octet reservation** in `mergeLanOccupants` (an occupant is never hidden now —
    the occupant wins over any generated host, whatever kind) and the **reserved-octet
    vacancy** in the generator. Both were only ever workarounds for a population no allocator
    could see; `allocateLanLease` now takes the ESSID's NPC octets as an **exclusion set**
    covering the preferred octet AND every redraw, with `drawLanOctet` drawing from the
    allowed pool so an exclusion never costs an attempt. Exclusion governs what may be
    ISSUED, not what is held: an existing lease is returned untouched.
  - **Slice 5 (v0.94.0, `2f79349`)** — the deep chain is shared too, so an ESSID's whole world is one
    world. `seedNetworkDepth(essid)`, `generateDeepLayer(essid, fronting, options)`,
    `computeDeepGatewayId(parent, octet)`, `seedDeepGatewayAdminPw(parent, octet)` and the deep
    base filesystems all dropped the owner key; **no generator in `core/` takes an identity any
    more**. Nothing gained an ESSID parameter it lacked — the parent id is ESSID-derived up to
    the inner gateway, so the chain inherits network separation rather than restating it, and
    `parentMachineId + octet` remains the whole anti-aliasing discriminator. Two names went with
    the concept: `ownLanBaseFsForMachineId` → `lanBaseFsForMachineId`, and
    `ownChainBaseFsForMachineId` → **`generatedBaseFsForMachineId`** — that one is the
    cross-player discriminator, and what it separates is now boxes the NETWORK generates from
    the only machine that genuinely belongs to a person, another player's workstation.
    `enforceRemoteWriteL2` lost its `publicKey` (identity is L1's question), which moved the
    shared-write evidence up to `handleUpsertPatch` where a verified signer still exists.
  - **Slices 6a + 6b** — the registry table is **gone**. 6a re-homed every cross-player lookup
    onto `network_public_ips` + `home_network_occupants` and fixed the bug that fell out of it
    (a machine that had left the WiFi stayed readable AND writable); 6b dropped the table, its
    index, and its write, swapping the reverse-lookup index onto `home_network_occupants`.
    `reduce-system-complexity` governed the pair, `tdd` the behaviour-changing slices before
    them. A follow-up item then makes the ESSID space procedurally generated and large, and
    tunes the occupied-ESSID injector down.

- **Every occupant of a shared AP is forward-reachable ✅ (v0.99.0).** The last piece of item #5's
  decision 1 ("the gateway's ports are its own `sshd` ∪ EVERY occupant's forwards"), deliberately
  left out of the registry reduction so that stayed behaviour-preserving. `ApNetworkLookup` is now
  just `{ router_machine_id, essid }` — the AP itself — and both public paths
  (`resolvePublicScan`, `authCreateSessionPublic`) resolve a forward's `internalIp` by matching it
  against `lanAddressesByOwner(essid, leases)` over the ESSID's current occupants. The shared pure
  half moved to `core/network/natHosts.ts` (`bootableOccupantFs` + `natPortResolver`), replacing
  the single-host `workstationPortResolver`. Two forced consequences: the ownerless gateway's own
  `kern.log`/`auth.log` rows now key on a STABLE writer (`core/logging/apGatewayLogWriter.ts` —
  the lowest octet leased on the ESSID) instead of the most recent joiner, which was silently
  truncating those logs every time somebody joined; and a forwarded-port login now logs under the
  key of the box it actually reached.

- **An editor save never destroys unseen content ✅ (v0.101.0 server, v0.102.0 confirm).** Closes
  the write-wipe found by the v0.99.0 Act 4 run. `PatchApi.write` takes the content the caller was
  SHOWN; the adapter fingerprints it (`core/patches/contentHash.ts`, shared by both ends so they
  cannot drift) and sends `base_hash`. `handleUpsertPatch` compares it against
  `orderPatchesForReplay(rows for that path).at(-1)` — the row a READER materializes, `writer_key`
  tiebreak included, or the guard would reject saves that raced nothing — and answers `409
  modified_since_open`. Three placement decisions are load-bearing: the check runs **after** the
  L1/L2 gates (a caller who may not write the path must not learn somebody is editing it); the dep
  is **path-scoped**, not the machine-wide L2 list, because own-box writes bypass L2 entirely and
  the list is not already on that path; and an **absent** fingerprint is an unconditional write, so
  `>`/`touch`/`apt`/sshd are exempt by construction rather than by a special case. Nano turns the
  409 into GNU nano's own `(y/n)` question, takes the textarea read-only while it stands, and `y`
  re-sends with **no** fingerprint. A landed save advances the base to what it wrote (`^O` keeps
  the editor open); a refused one leaves it alone. Wire-check `scripts/testModifiedSinceOpen.ts`;
  three-player browser verification in `e2e-shared-network-verification.md` §6.

- **Crypto wallet epic ✅ COMPLETE (v0.362.0).** A player holds money: the `wallet` command
  (`init | balance | history | send`; a fifth, `sweep`, was removed at v0.367.0 as a looting
  convenience that `balance` + `send` already cover), a public ledger of **JSC** keyed by
  address, and the operator's `scripts/mintCoins.ts`. **The key is the money** — a random Ed25519 key in
  `~/.wallet/wallet.dat`, so a wallet is something to hide and something another player takes by
  rooting your box. Reads are public and unsigned; a transfer is signed by the *wallet* key, never
  the player's identity, and the ledger stores no player. Server: `wallet_balances` +
  `wallet_transfers` with `wallet_mint` and `wallet_transfer` (the repo's first stored procedure
  with logic — debit, credit and transfer row in one transaction, sequence-number replay guard),
  behind a thin `api/wallet.ts` that forks transfer/history/balance. Seven slices (v0.356.0–
  v0.362.0, PRs #653–#658), each TDD + wire-check (`scripts/testWallet.ts`, 89 checks) + migration
  to dev then prod before merge. As-built: **[`wallet-architecture.md`](./wallet-architecture.md)**.
  Browser close-out (two players) ran the full theft loop end to end. Deferred (recognition,
  something to spend JSC on, mission payouts, generated wallets as loot) is in `backlog.md`.

**Legacy parity is COMPLETE — the epic is retired.** Every way into a machine shipped: the doors
(Phase 1), discovery (Phase 2), and the CVE vulnerability system (Phase 3). The ship gate was
legacy parity **minus missions**, and it is met; missions are a post-ship epic. The epic's plan
file (`plans/legacy-parity-epic.md`) was deleted on close-out — its full slice-by-slice as-built is
in git history, and its durable design lives in three as-built docs plus this doc:

- **[`vulnerability-architecture.md`](./vulnerability-architecture.md)** — the CVE system (Phase 3):
  the one recompute-never-store derivation, the three axes, the timeline, effects, traces, and the
  defender's loop.
- **[`discovery-architecture.md`](./discovery-architecture.md)** — DNS and the public web (Phase 2):
  name resolution, the zone transfer, publisher networks and `findit.io`.
- **[`world-content-architecture.md`](./world-content-architecture.md)** — the believable content
  every generated box carries.

The door-by-door as-built (D1–D10) and the cross-cutting design rules stay in this doc and in
`conventions-and-gotchas.md` §6.

**🏁 PHASE 1 (the doors) IS COMPLETE at v0.205.0.** Every door in the locked order has shipped —
web, hydra, ftp, scp, daemons, nc, machine kinds, mysql, redis, snmp, node, and the terminal
itself. **Phase 2 — discovery** opened and closed its first door: X1 (DNS) SHIPPED COMPLETE
(v0.206.0–v0.209.0, #487–#490). X2 (`findit.io`, a search engine over the public web) is grilled;
its slice 1 (an institution has a website you reach by name) SHIPPED v0.265.0–v0.268.0 (#551–#554),
and its slice 2 (findit.io answers a search, and `lynx` submits a form) SHIPPED v0.269.0–v0.270.0
(#555–#556), and its slice 3 (a player's page is found, and can hide behind `robots.txt`) SHIPPED
v0.271.0 (#557), and its slice 4 (findit falls and comes back — a rooted findit's `access.log` is
intel, a defaced front page shows for everyone, and `scripts/restoreFindit.ts` reboots it back to its
generated state) SHIPPED v0.272.0 (#558), and its slice 5 (the `government` category — the police,
the council and the courts, each publishing a `.gov` site, each running the `cases` application)
SHIPPED v0.273.0 (#559). A fix it carried forward shipped v0.274.0 (#560): an institution's site
server serves its public site whatever the box is called, where 15 publishers had served an API
reference or their intranet; and another shipped v0.275.0 (#561): `curl`/`lynx`/`gobuster` read a
router or switch as its own firmware, as `nmap` does, where 66 of 171 had answered a web page on a
port a scan showed closed. Its slice 6 (the `retail` category — four shops publishing `.com`
sites, each running the `shop` application) SHIPPED v0.276.0 (#562), and **X2 is COMPLETE**. The
design and every slice's as-built are in
[`discovery-architecture.md`](./discovery-architecture.md).

**Phase 3 — vulnerabilities is COMPLETE (v0.210.0–v0.247.0, #491–#532).** The whole CVE system
shipped — three axes (service, library, firmware) reading one recompute-never-store derivation, the
attack → patch → inert loop, and reboot eviction; the design and its accepted costs are in
[`vulnerability-architecture.md`](./vulnerability-architecture.md). Three things a v2 session should
still know before touching it:

- **Legacy's service treadmill never ran.** Its 8 libraries were seeded at `startTuple` so the
  LIBRARY timeline worked, but services were seeded `'latest'` — a sentinel picked so no CVE could
  ever match — and `applyVersionOverlay` skips it explicitly. Only mission enrichment ever made a
  service exploitable. Do not read legacy's timeline code as proven gameplay; it is proven
  machinery that was never wired to services.
- **The clock is a hardcoded `WORLD_EPOCH` constant in `core/`**, not a row and not a round trip.
  Client computes `gameDay` to RENDER, server recomputes from its own UTC clock to AUTHORIZE — the
  same split `deepScanHosts` and `sweepWord` already use. Legacy's `localStorage` anchor does not
  survive.
- **`/var/lib/dpkg/status` is the single source of truth for every version**, settled by the service
  catalog's own shipped comment on `banner` ("DELIBERATELY VERSION-FREE … versions are the package
  manifest's to tell"). Nothing else may carry a version.

- **X1 (a name resolves) ✅ SHIPPED COMPLETE — all four slices (v0.206.0–v0.209.0, #487–#490).** The
  fourteen decisions and the as-built per-slice record live in the epic (the per-slice plan file was
  retired at close-out). The durable shape:
  - **A name is an address everywhere an address was.** `core/network/resolveName.ts` owns it:
    `resolveLanName` is pure over `generateHomeLan`, `resolveName` adds the fellow-occupant step,
    and `addressForTarget` is the ONE call `ssh`, `curl`, `nmap`, `ftp`, `nc`, `scp` and `lynx`
    (and a followed `lynx` link) each make before their existing address path. Not a seam on
    `env` — resolution is deterministic from the ESSID, so it needs no round trip and no injection.
  - **The AP gateway resolves, so no DNS box is required.** Names arrive on the first network a
    player cracks rather than the one in seven that draws a `dns` role. A network answers for its
    own names: `<host>.<essid-slug>.lan`, with a foreign slug answering NXDOMAIN.
  - **The world's names come first (X2, v0.266.0).** An institution's domain (`ridgemont.edu`,
    `acme.com` — catalog `site.domain`, case-folded) resolves to its derived `193.` address from
    ANY network, before the LAN and occupant steps and with no occupant round trip. This is why
    `nmap` and `ssh` resolve BEFORE their `isPublicIp` check: a domain has no public shape until it
    is resolved. `gobuster` resolves names the same way since v0.356.0; `hydra` still takes
    addresses only.
  - **An unresolvable name passes through UNCHANGED**, so each command reaches its own existing
    unknown-target path. There is deliberately no seventh error message. Note `ssh` exits **255**
    there, not 1.
  - **`addressForTarget` only resolves a target with a LETTER in it.** An address, an octet range
    and a CIDR block are digits and separators, and without that guard every ordinary `ssh <ip>` or
    `nmap <range>` would pay an occupant round trip per run. `ssh` reuses the occupant list it was
    already fetching, so a name costs it no extra request.
  - **`dnsutils` ships BOTH binaries and both commands exist** — `dig`'s plain lookup was pulled
    forward from slice 3 rather than leave an installed binary answering `command not found`.
    `dig` REPORTS a query time instead of spending one, seeded off the name.
  - **⚠️ Two routers on one LAN can share a hostname** — both draw from `ROUTER_HOSTNAMES`, and it
    happens on **8 of the 50 crackable ESSIDs**. `nslookup` answers with the lower octet. It
    predates DNS (`nmap` already prints both rows under one name), but slice 2's zone file will
    list the name twice, so decide there rather than rediscovering it.

- **D1 (the web surface) ✅ COMPLETE (v0.109.0).** Five slices — v0.104.0 #344, v0.105.0 #345,
  v0.106.0 #346, v0.107.0 #347, v0.108.0 #348 — plus the v0.109.0 close-out. The plan file is
  deleted; this is its as-built.
  - **The door.** A generated LAN host rolls the `http` service, `nmap` labels its port, and
    `curl http://<its IP>` returns its seeded page (`curl -i` for headers). `ping` answers
    reachability, seeded per address. The first door since `ssh`, and the only one that opens
    with **no credential** at all.
  - **The player's own server.** `nginx`/`apache2` are **two programs for one service**. Each
    writes its own pidfile (`/var/run/nginx.pid`, `/var/run/apache2.pid`), and either is refused
    while either runs, told a web server is already up rather than which program. Root-only. `curl` on the player's own address (or `localhost` /
    `127.0.0.1`) reads their **live** tree, so a `nano` edit changes what a fetch returns.
  - **Cross-player.** `curl http://<their public IP>` returns the page behind that NAT forward
    with **no session and no password**, via `core/network/resolveHttpFetch.ts`.
  - **The defender's record.** Every fetch that REACHED a server writes an Apache-combined line
    to that box's `/var/log/access.log`. Cross-player it is **owner-keyed** with a
    **server-derived** source IP (`core/network/resolveHttpFetch.ts`); own-LAN it is
    caller-keyed via a separate signed action (`core/network/recordLanFetch.ts`), because a
    generated host has no owner and the player's own box is theirs already. 200s and 404s log
    alike, and **a traversal is recorded verbatim as requested, not as resolved** — the
    resolved path would say nothing happened, and a wall of 404s is what `gobuster` will look
    like from the defender's chair in D2.
  - **The confinement.** **Nothing outside `/var/www/html` is fetchable**, and that lives in
    `core/network/http.ts` (`resolveWebPath`), NOT in the filesystem walker — see
    `conventions-and-gotchas.md` §6. The server reads the document root as ITSELF, never as the
    requester, or a page the player just published at root tier would 404 (see
    `conventions-and-gotchas.md` §3).
  - **Wire-checks:** `scripts/testHttpFetch.ts` (17/17) and `scripts/testLanFetchLog.ts` (8/8).
    **Browser-verified end to end** 2026-07-31, both the own-LAN and the two-player
    forward loops — `e2e-shared-network-verification.md` §7.

- **D1d (the sweep across networks) ✅ COMPLETE (v0.130.0).** `gobuster http://<their public IP>`
  finishes the web door's cross-player parity — `curl` reached across from D1, `lynx` from D1b
  slice 7, and this was the last web tool that refused a stranger. Wire-check
  `scripts/testGobusterCrossPlayer.ts` (20/20); live journey as Act 10 of
  `e2e-shared-network-verification.md`.

  - **The path list does NOT cross the wire.** The client sends `caller_machine_id` and the
    server reads `/usr/share/wordlists/dirlist.txt` off THAT machine's journal — the shape
    `hydraCrackPublic` established for the password list, and it applies because the two files
    have identical provenance: `apt install` is the only thing that writes either, so both exist
    purely as patches. The list stays the sole gate with the SERVER enforcing it, and pivoting
    onto somebody else's box means sweeping with whatever list is on it.
  - **`authorizeMachineAccess` runs before anything is read or asked**, so naming a box you
    neither own nor hold a session on cannot borrow its curated list.
  - **One request, one append.** Every path the run asked about lands on the target under ONE
    clock reading — 42 lines for 40 words, the two extra being the directory retry. A round-trip
    per word would re-read and re-upsert the whole log forty times and scatter the defender's
    only tell across forty timestamps.
  - **Sizes come back, pages do not.** Finding a path and reading it stay two acts, and the
    second leaves its own line. Returning bodies here would deliver every page found under the
    sweep's own wall of 404s with nothing recording that they were read.
  - **The trace is VANTAGE-derived** (`resolveVantageSourceIp`): a sweep launched from a box the
    caller only holds a session on is traced to THAT network. ✅ `curl` and `lynx` now derive the
    vantage the same way (operate-from-a-hop slice 7, v0.316.0) — one source-IP rule across the whole
    web door, no home-address stamp.
  - **One definition of a probe** (`core/network/webSweep.ts`, `sweepWord`) shared by the own-LAN
    sweep and the server's, and **one reachability chain** (`resolveWebTarget`, extracted from
    `handleResolveHttpFetch`) shared by the fetch and the sweep — so a path found by sweeping a
    neighbour cannot be missed by sweeping a stranger, and neither tool can reach a box the other
    could not.

- **D2 (the credential layer) ✅ COMPLETE** — D2.1 (v0.111.0), D2.2 (v0.113.0), D2.3 (v0.114.0),
  D2.5 (v0.115.0), both follow-ups (v0.116.0, v0.118.0), D2.4 all five slices (v0.119.0 →
  v0.122.0), and D2.6a (#377). Its split file was deleted on close-out — everything durable from it
  lives in this doc, and the one piece of unbuilt work it named (**D2.6b**, harvestable
  plaintext loot) was closed at v0.445.0 by the routes that leak a login. PRs #351, #352,
  #354, #356, #357, #358, #359, #362, #370, #371, #372, #373, #374, #375, #376, #377.

  **hydra now reaches every target `ssh` does**, which was the point of D2.4: its own LAN, a
  stranger's AP gateway, the occupant behind a NAT forward, a box on somebody else's network it is
  standing on, and — since v0.122.0 — a host on the deep layer behind an inner gateway. Each of the
  last three resolves through the SAME module `ssh` authenticates through
  (`resolvePublicTarget`, `resolveInnerGatewayTarget`), so the two tools cannot disagree about a
  target or a credential by construction rather than by two resolutions staying in step. Proven on
  the wire, not just argued: `testInnerGatewayReach.ts` feeds the password hydra reported straight
  back into `ssh`, which accepts it and lands on the same box.

  - **The deep layer had no credential door until v0.122.0 (D2.4 slice 5, #376).** Every deep host
    force-runs sshd and carries a `guest` drawn at `CRACK_CHANCE.guest = 1` — content built to be
    entered by a wordlist — but deep IPs are absent from `generateHomeLan().hosts`, so no shell can
    name one, and rooting the gateway yields the forward table rather than any password. The layer
    was **furnished and sealed**. `hydra -p <fwd> <inner gateway>` opens it, and repairs the
    asymmetry the NAT-forward slice created, where `ssh -p 5544 <inner>` reached the deep box while
    `hydra -p 5544 <inner>` attacked the gateway and silently dropped the flag. **The trace there is
    addressed by the ROUTE, not the vantage**: NAT means a deep box only ever sees the fronting
    gateway's `<deep subnet>.1`, whoever is behind it — the one place this departs from the public
    sweep, where the target really does see the attacker's own address.

  - **Cracking reaches other players (D2.4 slices 1-3, v0.119.0 + v0.120.0).**
    `hydra <a stranger's public IP>` sweeps that access point's GATEWAY — a public IP names an AP,
    and `machineServing` routes by destination port before any occupancy work, so the default port
    is the gateway's own sshd rather than any player's workstation. `hydra -p <forwarded port>`
    reaches the OCCUPANT behind a NAT forward: the person, not their gateway. Their guest account
    falls (crackable pool, 1.00); their chosen root password does not, and their own login has no
    password at all — `md5(x)` is never the empty hash, so it is unreachable too.
  - **One resolver decides what a public IP and port reach** —
    `core/network/resolvePublicTarget.ts`, called by BOTH `authCreateSessionPublic` and
    `hydraCrackPublic` (and the exploit, data and snmp doors). A forward to an address no
    occupant leases lands on the box the ESSID generated there (X2, v0.267.0), so an exploit
    through an institution's public `:80` opens a session on its webserver. "hydra must never disagree with `ssh`" is now structural rather than a
    discipline; the wire-check proves it by posting hydra's cracked password straight to the ssh
    action and getting a root session back.
  - **Behind a public IP the PORT is the address, and two rules follow from it** (v0.120.0, #374).
    `PublicTarget.reachedPort` is the port ON THE TARGET that a destination port actually reaches —
    the gateway's own listening port, or the far side of a NAT forward. (1) A caller naming a
    service must match it against `reachedPort`, never against "any port this box has open", or a
    forward to sshd becomes a door to every daemon on the machine — and `ssh` on that port would
    have met the other daemon and refused, so hydra would report a credential `ssh` rejects. (2) A
    result must report the port the CALLER named, not `reachedPort`: through a forward the far side
    is typically `:22`, and `:22` on that public IP is the GATEWAY, a different machine. Reporting
    the internal port names a target the player never attacked. Both were live defects found by
    reading the path before writing the test.
  - **Where the caller is STANDING is a fact the server already holds — the session row** (v0.121.0,
    #375). `sessions.essid` is the network the standing box was generated from, stamped server-side
    when the hop was made, and `authorizeMachineAccess` already returns it. So a trace records the
    address of the network being operated FROM, not the one the actor owns: `hydra` launched from a
    box on somebody else's network is traced to that network. Two rules follow. (1) **Derive the
    vantage from the session, never from the payload** — if placement and the address both came from
    a claimed essid, a player could assert they were standing on A's LAN and write the trace up as A.
    The session row is the whole defence. (2) **A refusal that stands in for a lookup is a bug with
    good manners.** `caller_not_on_lan` existed only because the handler discarded the row it had
    fetched; the slice deleted it rather than replacing it, and a deep-chain box became placeable for
    free because its session carries the caller's own essid. Before adding a refusal for "the server
    cannot know where you are", check whether a session already says.
  - **Every IP tool now pivots ✅** (operate-from-a-hop, #598–#615, v0.307.0–v0.323.0). `ssh`, `nmap`,
    `curl`, `lynx` and the rest each name the box they run from (`caller_machine_id`) and the server
    places the caller (`resolveCallerVantage`), so one shell on a rooted box produces traces that all
    point at the pivot — no mix of pivot and home. `curl` from home still needs no session (decision 6);
    it gains a caller only when the player stands somewhere. As-built: handbook chapter 7
    ("Reachability").
  - **A cross-player trace is written under the TARGET's log-writer key, and its source IP is
    server-derived.** On your own LAN hydra matches `ssh` and trusts the client's address (the
    occupant is an NPC; nobody to frame). Across the network the log is the defender's only
    evidence, so the address comes from the verified key — and a caller the server cannot place on
    their own network is refused rather than traced to a guess.
  - **The first credential earned in-game.** `apt install hydra` → `hydra <LAN host> ssh` →
    a `login:`/`password:` line → `ssh` in with it. `ssh` shipped long ago but took a password no
    player could obtain, so v2's only door was decorative outside tests. This opens it.
  - **`apt` installs data files, not just binaries.** `AptPackage.extraFiles` (path + content +
    permissions) writes through the same journal as everything else, so the wordlist at
    `/usr/share/wordlists/passwords.txt` is an ordinary file — `cat`-able, `nano`-editable, and
    lootable off a box you break into. `apt` scaffolds only the **missing** ancestors: every
    `mkdir` is a permanent journal row, so `mkdir`-ing an existing `/usr` would leave a no-op row
    on the player's box forever. (`patches.write` does NOT create parents — `fsView.ts` refuses
    with `parent_not_traversable`; replay scaffolds, but authorization refuses before replay.)
  - **The crack is server-side, and reads a FILE.** `core/sessions/hydraCrack.ts` mirrors
    `handleAuthCreateSession`'s preamble (regenerate the LAN → resolve the host → materialize its
    journal → `canBoot` → open ports), then sweeps `/etc/passwd` against the wordlist on the box
    the caller is standing on — read from **that machine's journal**, every writer's rows replayed
    with the last write winning (a row with no content is a deletion, so `apt install hydra` stays
    a real recovery). Never a client claim, never an imported constant. Reading the file is what
    makes the APPEND half of "grow your wordlist" free rather than a rewrite — see the next bullet
    for the half it does not buy.
  - **Growing the wordlist works; HARVESTING has no source yet (D2.6, grounded 2026-08-11).** A
    word appended to `/usr/share/wordlists/passwords.txt` opens a door that held — proven end to
    end for both tools by #377, against the real shipped `DEFAULT_WORDLIST`. But a player cannot
    obtain a word they do not already have. Every password comes from `drawPassword` over exactly
    two pools: the crackable one, which the shipped file covers **completely**
    (`defaultWordlist.test.ts` asserts it), and the uncrackable one, which exists **only** as an
    md5 in a target's `/etc/passwd` — nothing prints it and nothing files it, and `john` reverses
    it with the same list that just failed. So cracking teaches a player only words they hold, and
    coverage cannot grow. WPA keys are not a back door: `generateWifi` draws from a separate
    encoded `WIFI_PASSWORDS` pool, so an `aircrack-ng` key opens **zero** ssh doors. Closing the loop
    needs generated loot carrying an uncrackable-pool **plaintext** (D2.6b, closed at v0.445.0
    by the routes that leak a login) — the same shape of finding as D2.5's "`john` cracks nothing hydra has not", and
    the same cause: every credential path is closed over one pool pair.
  - **hydra and `ssh` cannot disagree** — both resolve the same `/etc/passwd`, server-side,
    through the same reachability rules. A crack from a locally regenerated baseline would hand
    the player a password `ssh` then rejects, which reads as a broken game.
  - **Not everything falls (D2.2).** One crackable pool and one uncrackable pool
    (`core/generation/passwordPools.ts`), with a `CRACK_CHANCE` per door kind: `guest` 1.00,
    `npcUser` 0.70, `gateway` 0.40, `npcRoot` 0.12. That table is the whole difficulty curve —
    nothing else in the game decides what falls. **A rate is only observable across a
    POPULATION**, and systematically-generated seeds converge slowly; never tune a knob against
    one box or a small `NET-0`/`NET-1` sample.
  - **A sweep is the loudest thing you can do to a box (D2.3).** The target records one
    `auth.log` line per password **TRIED** — not per account, or a three-account sweep would be
    quieter than three ordinary logins — `Accepted` for the one that matched and nothing after
    it, written as ONE append. A refused, dead or serviceless target writes nothing at all, so a
    dead machine cannot be probed through its own log. Unbounded growth is the attacker's
    accepted cost.
  - **`john` is the silent alternative (D2.5).** `john <file>` finds *exactly* what hydra finds —
    same list, same `md5` — so silence is the entire product difference, and it only became worth
    building once the sweep was loud. It reads the file AND the shared wordlist from the CURRENT
    machine, makes no server call, and has no availability gate beyond its binary.
  - **Locked principle: tools run where you stand — SHIPPED (v0.118.0).** `hydra`, `john` and
    `apt install` all work on an NPC box; ordinary tier gates still apply (`apt` needs root on
    THAT box, as real apt does) but there is no "this is not your machine" refusal on top. The
    end-to-end loop needs no `scp`: root an NPC box, `apt install hydra` there, sweep from it.
    Carrying a *grown* wordlist across shipped with D3b (v0.137.0) — `scp ~/passwords.txt
    root@<npc>:/usr/share/wordlists/passwords.txt`, after an `apt install` on that box has
    created the directory `WORDLIST_PATH` points at.
  - **Locked principle: an NPC box is one box, and tier is the only lens.** Everything on it is
    shared; what a player sees is decided by the tier they hold there, never by who wrote it. The
    journal (`listPatches` is machine-scoped) and the materialized tree already worked this way —
    hydra's writer-scoped wordlist read was the codebase's single divergence. A wordlist left on a
    box you rooted is **loot** for whoever roots it next; writes stay root-gated, so growing a
    shared list is still deliberate.
  - **Where you stand is decided by `authorizeMachineAccess`, not a bespoke check.** hydra's
    server half uses the same L1 rule as `upsertPatch`/`listPatches`/`removePatch` — own
    workstation, or an ACTIVE session on that machine — so a sweep and a write from one shell
    cannot disagree about where the player is. It returns the session's `userType`/`essid` too.
  - **A trace names an origin the server can derive, or the sweep is refused.** The address comes
    from the caller's machine resolved on the regenerated LAN, never from the request, so a pivot
    cannot be written up as somebody else. The own workstation keeps the client's `source_ip`
    (matching `ssh` on the LAN). A caller that cannot be placed — a deep-chain box, another
    player's workstation — is refused `caller_not_on_lan` rather than traced: a guessed origin in
    a defender's log is worse than a refusal.
  - **⚠️ `env.network` inside a remote session is the PLAYER's connectivity, not the box's.**
    `networkView` reads one global `connectivity()` (`ui/env.ts:179-192`), so a command run from a
    hop sees the player's own interfaces. The essid that falls out is still correct — it is the
    LAN whose hosts you can reach — but `wlan0.ipv4` is the **workstation's** address. That is why
    hydra's trace address is derived server-side. Any future command reading `env.network` from a
    hop inherits this.
  - **A shipped data file becomes the PLAYER's.** `apt install` never overwrites an `extraFile`
    that already exists — growing the wordlist by hand is the progression, so a reinstall would
    have destroyed it silently. Per-FILE, not an already-installed short-circuit: hydra and john
    both tell a player with no wordlist to reinstall hydra to get one back, so an absent file is
    still written.
  - **Wire-check:** `scripts/testHydraOwnLan.ts` (23/23). Two load-bearing checks. The first
    withholds a single password: with a full wordlist everything cracks, so a handler ignoring the
    list entirely passes every other assertion in the file. The second seeds the wordlist under
    **another writer's key** — a writer-scoped read passes everything else. It also clears *every*
    writer's row at the path between checks, since a leftover foreign row silently arms later ones.
  - **Carried into D2.4:** the same-LAN trace trusts the client's `source_ip` deliberately for the
    OWN WORKSTATION, to match `ssh` (`authCreateSession.ts:196`) where the occupant is an NPC and
    there is nobody to frame; every other vantage is server-derived. **Cross-player must switch to
    `resolveCrossPlayerSourceIp`.** D2.4 also owns extending the shared-wordlist rule to another
    player's box, which is refused today — same slice, since it needs the same derived address.

- **D3 (`ftp` — the door) ✅ COMPLETE (v0.136.0).** Six slices — v0.131.0 #393, v0.132.0 #394,
  v0.133.0 #395, v0.134.0 #396, v0.135.0 #397, v0.136.0. A second way into a machine, from the
  daemon on a generated host all the way to another player's box behind a NAT forward. The
  durable rules it established live in `conventions-and-gotchas.md` §6 (the four `ftp` bullets); the
  shape of it:
  - **The door is a `kind`, never a second authorization dimension.** One `/etc/passwd`, one
    tier, one resolver. `sessions.kind` routes the *log* (`SERVICE_CATALOG[kind].sweepLog`) and,
    since slice 6, the *service check* on the reached port — and nothing else.
    `authorizeMachineAccess` and `remoteWritePermission` were never taught a second protocol
    exists, on the LAN or across the network, which is the claim the whole epic was built to
    test. If a third door needs either module changed, stop and re-open the design.
  - **The session runs BESIDE the shell, not on top of it.** `ssh` pushes a hop and moves the
    cwd; `ftp` holds a parallel session with its own cwd, its own journal (`ftpPatches`) and its
    own tier, so `ls`/`cd`/`pwd` address the remote while `lls`/`lcd`/`lpwd` address the box the
    player is standing on. A refresh ends it rather than restoring it as a hop.
  - **It is the LOUD door — and that is the price of it being a second one.** Reading a file over
    ssh is silent; over ftp the box's own `/var/log/vsftpd.log` names the arrival, the login (both
    outcomes, so a wordlist sweep is a visible wall), and every transfer with its path and byte
    count in either direction. One file, one shape, one row.
  - **Across the network it is the same door.** `ftp [-p port] <public IP> [user]` resolves
    through `resolvePublicTarget` exactly as `ssh` and `hydra` do, so the credential `hydra`
    reports on a forwarded port is the one that opens it. Proved live end to end in Act 11 of
    [`e2e-shared-network-verification.md`](./e2e-shared-network-verification.md).
  - **Wire-checks:** `testFtpSession` (14/14), `testFtpRemoteRead`
    (7/7), `testFtpPut` (12/12), `testFtpTransferTrace` (13/13), `testFtpSweepTrace` (8/8),
    `testFtpCrossPlayer` (16/16).
    Several of them pin the ESSID to a fixture network deliberately: most generated LANs hold no
    host running BOTH doors, and without one "ftp wrote elsewhere" only means "a different
    machine". Pick the fixture ESSID for the box you need before assuming a generator bug.
    **`testFtpSweepTrace` needs both doors and now pins `VSFTPD-LAB-3` (`www-197`)**; it had been
    exiting 2 on `VSFTPD-LAB`, which no longer holds such a box, so the check was dead while still
    recorded here as passing. The four ftp-only scripts still pin `VSFTPD-LAB` and are unaffected.
    A wire-check that selects its own fixture can go dead silently — an exit 2 is not a failure,
    and nothing runs these in CI.
  - **Still open, and named rather than smuggled:** `ssh` does not gate on a listening sshd
    (`backlog.md`), and the web door filed its sweeps in `auth.log` until v0.401.0, when they
    moved to `access.log` (`backlog.md`).

- **D3b (`scp` — the transfer without a door) ✅ COMPLETE (v0.139.0).** Three slices —
  v0.137.0 #401, v0.138.0 #402, v0.139.0 #403. One file moves between two machines in one
  command, authorized by a credential the player already earned, leaving the target's log a
  login line and nothing else. It closes **D2.5's named gap** (the D2 block above): a *grown*
  `passwords.txt` can now be carried onto a box the player rooted, so "tools run where you
  stand" finally has nothing left waiting on it. The durable rules it established live in
  `conventions-and-gotchas.md` §6 (the four `scp` bullets); the shape:
  - **It is not a door, and one three-row table is where that is said.** `scp` has no daemon,
    no port, nothing to place, and **no `SERVICE_CATALOG` row** — it rides sshd. The `kind`
    stored on the row is provenance; `SERVICE_BY_DOOR` maps it to the service. That is the
    whole mechanism, and `conventions-and-gotchas.md` §6 says why adding a column instead would have
    been the wrong shape.
  - **The row lives exactly one command, and one function owns that lifetime.**
    `connectAndTransfer` (`scp.ts:354`) is create → transfer → end for both directions and
    both ways of reaching a box, so "the row closes on every path" is one piece of code rather
    than a discipline each exit has to keep on its own — success, either refusal, and both
    abort windows. It **never reuses an existing session**: a second `Accepted password` line in the
    target's log is truthful (real sshd writes one), while reuse would make `scp` behave
    differently depending on state the player cannot see.
  - **It is the SILENT door, and ftp is the loud one — same theft, two costs.** ftp's `get`
    itemises path and byte count in `vsftpd.log`; `scp` writes one `Accepted password` line in
    `auth.log`, indistinguishable from an interactive ssh login, and **names the file in
    neither direction**. That contrast is a test running the same theft through both doors with
    one ledger watching, not a claim in a doc — and it is a *product* difference, the same way
    `john` is the silent alternative to `hydra`.
  - **Own-LAN and public collapsed into a `Reach`.** They differ only in what establishes the
    port and who names the machine id; after the password is typed they are one piece of code.
    No new type was needed — `PublicAuthResult` is already the shape a LAN login can return,
    with the locally-resolved machine id supplied by the caller. `FtpPublicAuthParams` became
    **`PublicDoorAuthParams`** with it: both doors send `callerMachineId` and only `ssh` names
    no caller box, so the name belonged to the door, not to ftp.
  - **The server needed no change for cross-player at all.** D3.6 made
    `authCreateSessionPublic` kind-parameterized and slice 1 moved it onto `SERVICE_BY_DOOR`,
    so the reached-port check already demanded sshd, the trace already went through the ssh
    sweep log, and the source IP was already server-derived via `standingVantage`. Three of
    slice 3's four criteria were true before a line was written — which is what a door adding
    no authorization dimension looks like when the next one arrives.
  - **Wire-check:** `testScpTransfer` (19/19), covering **both door-kind paths in one run** —
    the own-LAN `authCreateSession` with `kind: 'scp'` and the cross-player
    `authCreateSessionPublic` — which is how slice 1's deliberately deferred wire-check was
    discharged. Checks 17–19 are the part only a live run could prove: a transient `scp` row is
    enough to read a stranger's box (`handleResolveCrossPlayerFs` authorizes on any un-ended row
    with no kind filter), and ending it is enough to stop.
  - **E2E:** Act 12 of
    [`e2e-shared-network-verification.md`](./e2e-shared-network-verification.md), two real
    players on two networks. The carry's `apt install hydra` step is **load-bearing** — a
    generated NPC's `/usr` holds only `bin` and `sbin`, so without it the `scp` fails on the
    missing containing directory. `scp` does not create parents, as real scp does not.

- **D10 (the terminal feels like legacy's) ✅ COMPLETE (v0.205.0).** Five slices — v0.201.0
  #481, v0.202.0 #482, v0.203.0 #484, v0.204.0 #485, v0.205.0 #486 — and the last door in the
  locked order. Nine commands: `clear` (+ Ctrl-L), `theme`, `whoami`, `author`, `xterm`, `find`,
  `strings`, `chmod`, `gpg`. `bash` was **refused, not deferred**. The plan file is deleted; the
  durable rules are in `conventions-and-gotchas.md` §1, §3, §4 and §6, and the shape worth knowing
  here:
  - **Two of the nine carry real mechanism, and they landed last and alone.** `chmod` makes a
    permission something players hand back and forth — symbolic modes over the three tiers, `u`
    resolved to the tier of the account that OWNS the node, a removal that never strips root, and
    authorization through `canWrite`. It also fixed a defect it uncovered: **a directory chmod was
    a silent no-op**, because `applyPatches` dropped a permissions patch for a directory that
    already existed. `gpg -c`/`-d` gives the game its **first protection that survives being
    rooted** — legacy's codec keyed by `md5(passphrase)`, so what the journal stores is base64 to
    root and to the server alike.
  - **The rest were comfort, and cost about what comfort costs.** `clear` and `whoami` ship as real
    `/bin` binaries rather than shell builtins, so `rm /bin/whoami` takes the tool away. `theme`
    persists to `localStorage` and is applied in an explicit boot step BEFORE render, so there is
    no frame of amber on the way to green. `author` is a third `ModeChange` overlay and needed no
    new capability; `xterm` needed exactly one (`openTerminal`) and opens a tab standing on the
    player's OWN box, however many hops deep they were.
  - **`strings` shipped with a fix to what it reads.** `BINARY_STUB`'s longest printable run was
    `ELF` — three characters against the four-character minimum — so every binary on every machine
    printed nothing. The stub now carries a real ELF's readable tail.
  - **`gpg` is the one command here that installs rather than ships**, deliberately absent from
    `SYSTEM_UTILITY_NAMES` like `node`, and its binary is world-executable — legacy's root-only
    entry was NOT ported, because real `/usr/bin/gpg` is 0755 and the encrypt half exists so a
    user-tier player can hide something from whoever roots them.
  - **Wire-check:** `N/A` for four of five slices (no `api/` change, browser proof only, per the
    door's own recorded decision). Slice 4 is the exception: it touched `applyPatches`, the one
    shared client+server module in the door, so `testCrossPlayerWrite` grew checks 13-15 (15/15)
    and was shown to fail against the pre-slice materializer.

**Generated world content — DONE (2026-09-25, v0.264.0):** grilled 2026-09-21 to 25 locked
decisions and a twelve-slice spine, all twelve shipped (#533–#550). Every generated box (never a
player workstation) holds believable, persona-coherent content — no loot, no new verbs, every
reference true within its network, history frozen at `WORLD_EPOCH` in rotated `.1` logs. As-built
and its standing rules: [`world-content-architecture.md`](./world-content-architecture.md); the
epic's plan file was retired on close-out and its open questions are in `backlog.md` under "World
content deferred". Ship waited for it. X2 (`findit.io`) was un-deferred ahead of it and is COMPLETE
(v0.276.0, #562). With it and Phase 3 done, **legacy parity is complete and the ship gate is met.**

**Procedural world — DONE (2026-10-03, v0.306.0):** nine slices in 24 PRs (#572–#596). Beyond
Ridgemont's 57 landmarks lies Harrow Valley: eleven towns of villages, towns and cities, 612
declared networks in all, with institutions, shops, cafés, offices, homes, places of care and 28
placeless corporations with branches. Every public address is derived from a network's place;
`whois` names who holds one; findit lists the world's sites from a memoised index; leads on
boxes reach homes, unlisted businesses and branches; a scan draws from Ridgemont's 178 networks
and shows another player's in about one scan in twenty. As built:
[`procedural-world-architecture.md`](./procedural-world-architecture.md). The plan was retired on
close-out; its open items are in `backlog.md` under "Procedural world deferred".

**Neon themes — DONE (2026-09-28, v0.283.0):** five slices (#567–#571). Three Cyberpunk-style
palettes (`neon`, the default, `redline` and `synth`) with a text glow, a neon font, a glitching
banner, a HUD frame whose bars report live state, and a blinking block cursor; `effects` switches
glow, glitch, HUD and cursor one at a time. Amber, green, cyan and light look exactly as they did.
As built: handbook chapter 4, *Theming*. The plan was retired on close-out; its open items are in
`backlog.md` under "Neon themes deferred".

**Operate from a hop — DONE (2026-10-07, v0.323.0):** #598–#615. Every IP tool runs from the box
the shell stands on, and the server places each trace at that box's address. As built: handbook
chapters 7 and 8 and `cross-player-architecture.md` §8; the summary and its follow-ups are in
`backlog.md` under "Pivot / operate-from-a-hop". Three of its four follow-ups closed at v0.324.0
(#616).

To pick up the next work: there is no active epic. **The owner has postponed the missions epic
(decided 2026-10-07)** to playtest the multiplayer sandbox as it stands first; missions come later
(see `docs/mission-ideas/`). Until then the work is sandbox hardening from `backlog.md`, in this
agreed order:

1. ✅ Operate-from-a-hop leftovers: `whois` from a hop, `man ssh` exit wording, WiFi followed across
   tabs (#616, v0.324.0); the `reboot` `kern.log` line names the address the rebooter's login came
   from and the box's real hostname (v0.325.0).
2. ✅ Wire-check failures (#617, 2026-10-07): every script named in `backlog.md` passes alone.
3. Small bugs a playtester would hit — ✅ `grep -c` (#619, v0.326.0, which also taught
   `head`/`tail` `-N` and `-nN` and every string flag its attached value: `ssh -p2222`); ✅ `nmap`'s
   5-digit port column and ✅ `snmpd` by name (#620, v0.327.0); ✅ `~` expansion (#621, v0.328.0)
   and ✅ planted histories the shell refuses (#622, v0.329.0: `plantedHistory.test.ts` runs every
   pool line and one line per shape of every history the world plants; `grep -i`/`-r`, `ping -c`,
   `apt update` and `apt -y` supported, the rest reworded — `backlog.md` has the record). Found
   while doing it (`backlog.md`): `grep` takes no stacked flags (`grep -ri`, `grep -rn`) and no
   `-n`, decided 2026-10-10 to stay that way — commands are not 1:1 copies of the real ones; and
   `~` has no `~user` form, still open (tab completes `~/…` since v0.436.1). ✅ `ps` no longer runs
   `redis-server` into its PORT column (v0.346.0). ✅ A script's `fs.appendFile` leaves the file
   its owner and permissions, as `>>` does (v0.347.0), and ✅ so does a file `msfconsole --local`
   overwrites, by a write hole or a script one (v0.348.0).
4. ✅ A player's own box has an attack surface (#623, v0.330.0; #624, v0.330.1): a workstation's
   first boot leaves it running 1–3 services, born clean, and the boot screen prints one line per
   running service. Browser-verified two-player 2026-10-08: B on A's WiFi scans A's born
   services and gets a `guest` shell over `sshd`. As built: `vulnerability-architecture.md`
   "How a workstation is born". Follow-ups in `backlog.md`: the `apt` patch-window quirk and the
   reason-to-keep-a-service-running epic (`apache2` back into the pool is item 5).
5. ✅ apache2 of its own (#625–#628, v0.331.0–v0.334.0): apache2 is a second web server with
   its own pidfile, systemd unit, release history (CVE number 22) and effect pool; every tool
   reads the RUNNING program; workstations and generated web hosts draw it 50/50 with nginx,
   and fixed sites stay nginx. Browser-verified 2026-10-08: a box born with apache2 reads as it
   in `ps`, `systemctl`, `nmap -sV` and `curl -i`, and a generated apache2 host scans, fires,
   serves an Apache-style `httpd.conf` and logs `apache2[pid]`. As built:
   `vulnerability-architecture.md` "One service, two programs: the web". Left as it is: the
   wire-check scripts that read `spec.package` for a generated host all pass, since none of
   their chosen hosts runs apache2; one that lands on an apache2 host needs the running
   program's package instead.
6. ✅ Defender-side items. The `echo x > rules.v4` wipe was decided a mechanic, not a gap
   (2026-10-08, `backlog.md`). Player-driven service patching was grilled down to one slice,
   "a firmware flash reboots the router" (item 16).
7. ✅ In-game tutorials (#631–#636, v0.335.0–v0.340.0, 2026-10-09): a `README` in the player's
   home walks them online and into `lynx`, and `hackademy.io` — an in-world site built like
   findit, attackable and restored by `scripts/guardian.ts restore <domain>` — teaches the world in
   ten chapters, each practised on the reader's own box, with example scripts under `/scripts/`.
   findit lists it under its domain. A close-out browser run walked the README, all ten
   chapters and the findit search, and typed the examples on a new player's box; the broken ones
   it found were fixed in #636 (chapter 5 knocks on hackademy.io with `ssh`, since no
   `ssh`/`scp`/`ftp` reached your own box then; every chapter installs its own tools). As built:
   `tutorials-architecture.md`.
8. ✅ The login doors reach your own box (#637–#640, v0.341.0–v0.344.0, 2026-10-09):
   `ssh root@localhost`, `scp f root@localhost:/tmp/` and `ftp localhost` log into the box the
   shell stands on. At home the login is client-side (`commands/ownBoxLogin.ts`): the door's
   daemon must hold the port, the password is checked against the box's own `/etc/passwd`, an
   account with no password is refused, and the door's own log records `127.0.0.1`. From a hop,
   `localhost` goes to the server as `127.0.0.1` and lands on the hop, past its own filter and
   any switch. Chapter 5 of hackademy.io shows the `localhost` examples again. ✅ ftp transfers at
   home are itemised in `vsftpd.log` (v0.353.0): `appendAuthLog` writes the line, since a login
   the client answered leaves no session row to name the account from. ✅ A file
   `scp` carried landing `rwx------` closed at v0.345.0: the copy takes the source's mode. ✅ The
   data doors resolving `localhost` to the gateway on a deep hop closed at v0.349.0: `mysql`,
   `redis-cli`, the snmp tools, `hydra` and the exploit session reach the deep box itself, past
   any switch. One neighbour it turned up, a data door over `localhost` obeying the hop's own
   filter, closed at v0.402.0: `reachServiceHost` and the exploit session now read a loopback
   reach unfiltered, as the login doors and the seeded filter file already promise. ✅ The other,
   `curl localhost` on a deep box
   leaving no line in its own access log, closed at v0.351.0: loopback names the box the shell
   stands on by the machine it is, never by an address. ✅ Its own neighbour, the same fetch in
   a shell on another player's box, closed at v0.352.0: the line lands in that player's log,
   under their key. ✅ The
   browser run over v0.345.0 to v0.349.0 passed, and found that a shell on a deep box could
   write nothing there; closed at v0.350.0, the write gate now knows every box a network
   generates. ✅ The browser run over v0.350.0 to v0.352.0 (#646–#648) passed 2026-10-10: a root
   write in a shell on a deep box, `curl localhost` on a deep box, and `curl localhost` in a
   shell on another player's box, each followed by a `cat` of the file it changed. It found
   one thing: `curl <a player's LAN address>` answered `Could not resolve host`, even in a
   shell on that box. ✅ Decided a gap and closed at v0.354.0: `curl` and `lynx` reach a
   fellow occupant's web server at its LAN address, served from the owner's journal by
   `resolveOccupantFetch` and logged in the owner's `access.log`
   (`scripts/testOccupantFetch.ts`, 11/11). ✅ Its neighbour
   closed at v0.355.0: `gobuster` sweeps a fellow occupant's web server at its LAN address
   through `resolveOccupantSweep`, with the list on the box the caller stands on
   (`scripts/testOccupantSweep.ts`, 11/11). ✅ And at
   v0.356.0 `gobuster` reaches that box by its machine name, and an institution by its
   domain, through the name step `curl` and `lynx` take (client only). ✅ All three were
   played in the browser on 2026-10-11, two players on QUIGLEY-WIFI: the visitor fetched,
   browsed and swept the owner's box by address and by name, from the WiFi and from a
   guest shell on it, and the owner's one `access.log` row holds every request. The run
   found one thing: in that guest shell `localhost` answered 404 and swept nothing, for
   pages the box's own address served. ✅ Closed at v0.363.0: loopback in a visitor's
   shell on a player's box asks the server, as the box's own address does, and the visit
   is logged from `127.0.0.1` in the owner's log (`scripts/testOccupantFetch.ts` 13/13,
   `scripts/testOccupantSweep.ts` 12/12). ✅ And at v0.364.0 a neighbour who names their
   box `localhost` no longer takes loopback traffic: the name step hands a loopback name
   back as typed (client only). ✅ And at v0.365.0
   the arm of `recordLanFetch` that traced a shell on another player's workstation,
   which no client reached after v0.363.0, is gone (`scripts/testLanFetchLog.ts`).
   ✅ And at v0.366.0 no trace can be made to carry a line of its own: a line break in
   anything the caller sent is written out as text by `appendMachineLog`, where every
   trace lands. Proved live first, on a fetch path that needs no session
   (`scripts/testOccupantFetch.ts` 14/14, `testFtpCrossPlayer.ts` 19/19,
   `testAptDowngradeTrace.ts` 17/17). ✅ All four were played in the browser on
   2026-10-12 (v0.366.0), two players on BUY-N-LARGE, the owner's box named `localhost`:
   the visitor's own `localhost` stayed their own, a guest shell on the owner's box
   fetched and swept `localhost` and got what the box serves, and the owner's logs hold
   one line per request, login, transfer and sweep attempt (44 in `access.log`, 79 from
   one `hydra` run). No defect in the four. Two things seen on the way are in
   `backlog.md`: `ping` gets no reply on loopback, and the ftp banner names a fixed
   release.
   ✅ And at v0.368.0 a box that leaves its network drops every connection to it:
   `nmcli disconnect` closes every other player's session on the box and every session
   opened from it, and the visitor's next line says the connection closed. Probed on the
   live stack first: the session row had outlived the box's place on the WiFi, so a
   visitor still acted on that network from it, logged as `unknown`
   (`scripts/testDisconnectedUnreachable.ts` 13/13). Played in the browser 2026-10-14.
   ✅ And at v0.369.0 a visitor is refused the raw journal of a box the server serves:
   `listPatches` had handed a `guest` session on another player's workstation every row
   on it, root-only files and the wallet key's row included. Now it answers 403
   `permission_denied` for any machine the session's network does not generate, and the
   client asks for no journal there (`scripts/testJournalRefusedToVisitors.ts` 11/11).
   Not played in the browser yet.
   ✅ And at v0.370.0 `su` is answered by the server on every box that is not the player's
   own: a generated machine and the access point's gateway as well as a workstation. Probed
   on the live stack first. A local `su` on a generated machine left no row, so the next
   write was still judged at the tier beneath it; on a workstation `su` checked the
   password the box was generated with while `ssh` checked the one the journal holds; and
   the root password alone gave a `root` row to a caller with no session on the box. Now
   the handler starts from the caller's own session row, and a shell already `root`
   switches without a password (`scripts/testCrossPlayerSuElevate.ts` 14/14). Not played
   in the browser yet.
   ✅ And at v0.371.0 a session holder is served the externally-observable list as well as
   what its tier reads, so a session never shows less than none. Probed on the live stack
   first: a `guest` or `user` session on the access point's gateway was not served
   `rules.v4`, and neither was served a page narrowed to `root` that a caller with no
   session got. Each listed file arrives with its own permissions, so the shell still
   refuses to print it. A pidfile narrowed to `root` now reaches a visitor too, so `ps`
   lists that service (`scripts/testCrossPlayerRead.ts` 11/11,
   `scripts/testPidfileVisibility.ts` 4/4). Not played in the browser yet.
   ✅ And at v0.372.0 `msfconsole --local` is answered by the server on every box that is
   not the player's own. Probed on the live stack first, from a `guest` session on the
   access point's gateway and on four kinds of generated machine: the server refused
   every one (`host_unreachable`), so the gateway always answered `No route to host`, and
   on a generated machine the browser ran the exploit alone. The shell it landed was never
   a session row, neither trace was accepted, and a reset, a backdoor and a root-path
   write were refused at the tier of the login underneath. The server now finds the box
   from the network on the caller's own session row, as `su` does, and writes the traces
   under the key that owns that box's logs. A shell with no terminal is handed a limited
   one from a hole that grants a full one, on the server as in the browser
   (`scripts/testCrossPlayerLocalExploit.ts` 13/13). Not played in the browser yet.
   ✅ And at v0.373.0 the server serves every machine a network generates. Probed on the
   live stack first, on five kinds of generated machine: a `guest` session was handed a
   root-only file through the journal and was refused a served tree altogether
   (`host_unreachable`), `root` included. So a shell or an `ftp>` prompt on a generated
   machine of another network, which the browser already asked the server for, showed an
   empty tree. `resolveCrossPlayerFs` now finds the box from the network on the caller's
   own session row and prunes it to the session's tier. A caller whose row there has ended
   is served the externally-observable list, which carries the boot marker, so a shell a
   reboot threw off the access point's gateway is told on its next line
   (`scripts/testNetworkBoxServed.ts` 24/24). This was the server half of slice 5.
   ✅ And at v0.374.0 the browser reads every box that is not the player's own workstation
   as the tree the server serves, and `listPatches` answers nobody but the owner of a
   workstation (403 `permission_denied` for everybody else). The browser no longer
   rebuilds a generated machine it stands on, so a `guest` there is handed nothing its
   tier cannot read that was written after the machine was generated, a wallet key
   included. A file above the tier now reads `No such file or directory` there, the tree
   is empty until the server answers after a hop, and a visitor a reboot threw off a
   generated machine is told on the next line
   (`scripts/testJournalRefusedToVisitors.ts` 12/12, and the three ftp scripts read the
   box back through the served tree). Not played in the browser yet.
   ✅ And at v0.375.0 `chmod` refuses a mode naming `u` to a session that cannot read
   `/etc/passwd`, on every box including the player's own. The file is where the owner's
   tier comes from, and a `guest` on a served box has none, so `u` had meant the guest
   tier on every file there. `g`, `o`, `a` and a mode with no who are unchanged.
   ✅ **The served-boxes work is closed (v0.369.0 to v0.375.0, PRs #665 to #672,
   2026-10-12/13).** Every box that is not the player's own workstation is read as a tree
   the server builds and prunes to the session's tier, and a raw journal goes to nobody
   but the owner of a workstation. The audit of every client reader and server response
   ([handbook 14](./handbook/14-tier-read-audit.md)) lists 85 client sites and 44
   responses; its seven defects are all fixed. The plan file is deleted; the read path is
   in [`cross-player-architecture.md`](./cross-player-architecture.md) section 5.
   ✅ All of it was played in the browser on 2026-10-13 (v0.375.0), two players on
   CITY-PARK-WIFI, one at `user` and one at `guest` on the same generated machine. The
   `guest` saw nothing of the `user`-tier file the other wrote (not in `ls`, not by name,
   not over `ftp`), and `/etc/passwd` read `No such file or directory`. Appends from both
   landed in order in one file. `chmod u-w` was refused there with
   `/etc/passwd: No such file or directory`, and at `guest` on the player's own box with
   `Permission denied`, while `o+x` went through in both places. `su` to the `user`
   account opened the file and left a `su` row. A local exploit, the tool carried in by
   `scp`, landed a `root` row and shell from the `guest` one. A reboot from that shell
   told the other player on their next line, and so did a reboot of the access point's
   gateway. From the switch, a login to the machine behind it was refused once its port
   was denied in `acl.conf`. No defect. One case could not be staged: a shell below
   `root` on a switch (`backlog.md`).
   **Pick up here (2026-10-13):** the items still open in `backlog.md`. Found by reading:
   ✅ a deep box's own address behind a switch that denies the web port (closed at v0.382.0
   with the LAN web fetch below), ✅ a data door over `localhost` obeying the hop's own filter
   (closed at v0.402.0), ✅ a field that spoofs the columns after it within its own line
   (closed at v0.404.0, item 17), ✅ a leaver's
   own sessions across the network (closed at v0.381.0: leaving closes the leaver's sessions
   on every other machine too, and a shell on any box but the player's own asks on each line
   whether its session is still open), ✅ a box joined to two networks at once (closed at
   v0.380.0: `nmcli` refuses a second network while connected, and the server's join takes
   the box off any other network as a disconnect would), ✅ a LAN web fetch that never read
   the journal (closed at v0.382.0: the server serves every web read of a box that is not
   the player's own workstation at home, from its journal, so a defaced, deleted, stopped or
   bricked box reads the same on its LAN as across the internet), and ✅ the session row a
   scripted exploit leaves behind (closed at v0.383.0: a fire from a script opens no session on
   the server, so it no longer sets the tier the player's real shell there is served at). The four closed at v0.368.0 and v0.380.0–v0.382.0 were
   played in one two-player browser run on 2026-10-14, with no defect. v0.383.0 was played the
   same day, also with no defect: a guest shell on a LAN box stayed at guest while a `node`
   script on the player's own box fired a root hole there, and only the same fire typed at the
   prompt opened a row. Left as they are: the whole tree pulled before every line, and the newest
   open row setting the tier.
9. ✅ **Crypto wallet epic (v0.356.0–v0.362.0, PRs #653–#658, 2026-10-11/12).** Slotted ahead of
   the rest of the sandbox-hardening list: the `wallet` command, a public JSC ledger keyed by
   address, and the operator mint. Seven slices, each TDD + wire-check + migration to dev then
   prod. Two-player browser close-out ran the theft loop (mint → root the box → read the key →
   sweep → gpg the replacement) with no defects. As built:
   [`wallet-architecture.md`](./wallet-architecture.md). **Pick up here (2026-10-12):** back to the
   sandbox-hardening leftovers in item 8's list above (four closed since, v0.363.0 to v0.366.0)
   and the defender-side item 6, still the agreed work until the owner reopens missions.
10. ✅ **mapit.io (v0.376.0–v0.379.0, PRs #673–#676, 2026-10-13/14).** The world on one map, in
    place of the backlog's `map` overlay: a fixed site whose front page is Harrow Valley drawn
    by hand, and a page per town with a seeded street plan marking its public places, 284 in
    all, numbered as `lynx` numbers their links. findit's front page and hackademy's web chapter
    point to it. As built: [`discovery-architecture.md`](./discovery-architecture.md), "mapit.io:
    the map". Played in the browser 2026-10-14 (v0.379.0), a new player on FLAT-7C: findit's
    front page showed `[1]mapit.io`, which opened the valley; Ridgemont's 33-row plan showed
    102 scattered markers over its legend, and its `[5]` opened Dunder Mifflin's site; the web
    chapter served the new sentence; a search for `map` answered with mapit.io and no pointer;
    a defaced front page planted in the journal was served to `lynx`, and
    the operator's restore brought the map back. No defect. What was dropped and
    what waits are in `backlog.md` under "Procedural world deferred". **Pick up here
    (2026-10-14):** item 8's list and item 6, still the agreed work until the owner reopens
    missions.
11. ✅ **Email at emailit.io (v0.384.0–v0.389.0, PRs #681–#686, 2026-10-14/15).**
    Groundwork the owner reopened ahead of missions: a job site will later mail each player a
    private address. Slice 1 (v0.384.0): emailit.io is a fixed site, `curl -d` POSTs a form,
    `/signup` opens an account in the new `email_accounts`/`email_messages` tables through
    `email_signup` and leaves the welcome mail waiting, every other web server answers a POST
    with 405 and logs it as one, `md5` hashes UTF-8 bytes, and the Intro form warns off real
    passwords. Slice 2 (v0.385.0): lynx sends POST forms and types into password fields
    without showing them, Back never re-sends a form, and emailit.io's front page carries the
    sign-up form (also served at `GET /signup`). Slice 3 (v0.386.0): `apt install mailutils`
    brings `mail`, whose login is the current user's `~/.mailrc` on the current box (`mail
    login` writes it, `logout` deletes it); it lists the inbox and `read <n>` opens a message
    and marks it read, through the new `resolveMail` action and the `email_inbox`/`email_read`
    functions; wrong passwords are held back per guesser (`email_login_failures`, 5 a minute),
    and scripts may read but never log in. Slice 4 (v0.387.0): `mail send <to> <subject>` and
    `mail reply <n>` write in nano (Ctrl-O keeps the draft, Ctrl-X sends it) through the new
    `env.compose`, and `mail delete <n>` removes a message; `resolveMail` names its `op`, and
    `email_send` delivers or bounces (no such mailbox, a full inbox of 100) and holds each
    player to 20 sends an hour (`email_sends`), `email_read` can leave a quoted message unread,
    and `email_delete` never reuses a number. Scripts send with the body as the last argument.
    Slice 5 (v0.388.0): `mail passwd` changes the password through `email_passwd` (the old one
    checked and throttled as any login) and rewrites the `~/.mailrc` it ran from, so every other
    copy fails; a visible terminal checks for new mail every minute (`checkMail`, run as `mail`
    would be where the player stands) and prints `You have new mail.` at an idle prompt, or
    once that a saved login failed, then skips that file until it changes. Slice 6 (v0.389.0):
    a root on emailit.io finds every account's hash in `/etc/emailit/passwd` and its mail in
    `/var/mail/<handle>`, built from the tables each time the box is read and laid under its
    journal, so a root's write or `rm` there fools the next root and the restore undoes it; no
    player's real mail changes. Two-player browser close-out (2026-10-15, v0.389.0) walked all
    six slices with no defect — `curl` and lynx sign-up (lynx Back never re-posting), reading and
    the plaintext `~/.mailrc`, two players trading mail and a reply, the live new-mail notice, a
    root on emailit.io reading the spool, a forged mailbox over the untouched real inbox and the
    restore, and a full takeover (recover a handle's password, log into the victim's mail, change
    the password, the victim's one `login failed` notice). That game day emailit.io's network holes
    were only user/guest tier, so an in-game root was not available — a fixed site's root password
    is uncrackable by design and the only way in is a root-tier CVE — so the root-view behaviour was
    exercised against a root `ssh` session stood up directly, as `testMailSpool.ts` seeds one. As built:
    [`email-architecture.md`](./email-architecture.md); follow-ups in `backlog.md` under "Email —
    follow-ups deferred". **Pick up here (2026-10-15):** item 8's list and item 6, the agreed work
    until the owner reopens missions.
12. ✅ **A JSC block explorer at chainit.io (v0.393.0–v0.394.0, PRs #690–#691, 2026-10-16).**
    The first of the public-website ideas in `backlog.md`, picked for building on the shipped
    wallet. Slice 1 (v0.393.0): chainit.io is a fifth fixed site; its front page is a defaceable
    file with a lookup form, and `/address?a=<address>` answers from the ledger, never a file:
    the balance and the latest 20 transfers in `wallet history`'s words (`historyLine`, now in
    `core/wallet/`), each address at the other end a link. Every lookup is logged on chainit with
    the visitor's address, a dark chainit answers none while `wallet` keeps working,
    the operator's restore brings it back, and `man wallet` names the site. Slice 2 (v0.394.0):
    `/recent` lists the latest 20 transfers on the chain and `/rich` the 20 largest non-zero
    balances, both from the ledger, linked from the front page and logged like a lookup; no
    migration. Browser close-out (2026-10-16, v0.394.0) walked the form, the address links, both
    views and a shell on chainit reading every lookup in its `access.log`, with no defect; no
    root-tier hole was live that game day, so chainit's nginx was staged to a version whose hole
    grants a shell, as findit's close-out did. As built: section 7 of
    [`wallet-architecture.md`](./wallet-architecture.md). **Pick up here (2026-10-16):** item 8's
    list and item 6, the agreed work until the owner reopens missions; the next public sites
    (news, the forum) wait in `backlog.md` for their own grill.
13. ✅ **Script holes read the box as it stands, at the granted tier (v0.395.0, PR #692, 2026-10-17).**
    A blind `msfconsole` script hole used to read a client-rebuilt copy of the target — stale on a
    generated box, empty on a fellow occupant's box, a box behind a public forward or a deep-layer
    box — so a script that read a file, edited it and wrote it back could silently restore the
    generated version (e.g. a root password reset in `/etc/passwd`). Now a script hole runs in TWO
    fires: step 1 carries `script_ready: true` and the server answers with the target's materialized
    tree (journal replayed) filtered to the granted tier; the client runs the script against it;
    step 2 carries the writes, each re-walked at the granted tier, an overwrite keeping the file's
    own owner. Reads now land on every box a fire reaches (generated host, fellow occupant, public
    forward, deep layer, localhost), at the tier the hole granted; both network steps leave a
    service-axis line (two per run), `--local` leaves none; every other effect still finishes in one
    request. Browser close-out (2026-10-17, v0.395.0, on GROUND-ZERO-COFFEE): a user-tier network
    script on a generated box read a hand-planted file and kept it under its append (two `auth.log`
    lines) and could not see `/root`; a guest-fired `--local systemctl` root hole appended to a box's
    `/etc/passwd` after its root password was changed by hand, and `su root` with the new password
    still worked. No root-tier NETWORK `script_exec` is live before ~game day 153, so the
    `/etc/passwd` case was played through the root `--local` hole; the fellow-occupant browser case
    is wire-check-proven and its in-browser play is deferred in `backlog.md`. As built: the
    `script_exec` bullet in [`vulnerability-architecture.md`](./vulnerability-architecture.md) and
    chapter 8 of the handbook. **Pick up here (2026-10-17):** item 8's list and item 6, the agreed
    work until the owner reopens missions; the next public sites (news, the forum) wait in
    `backlog.md` for their own grill.
14. ✅ **The password pools come from the environment (v0.396.0–v0.398.0, PRs #693, #695, #696,
    2026-10-17/18).** No spoiler secret is in the repo, and the bundle carries no uncrackable word.
    Slice 1 (v0.396.0): a player's own SNMP agent draws its community from the crackable pool only,
    so the install can always print it. Slice 2 (v0.397.0): the four pools arrive in one JSON
    variable, `JSHACK_SECRETS`, validated by `parseSecrets.ts`; a missing or malformed value fails
    every gate, `secrets.ts` is gone, the uncrackable list was rotated to 52 new words since the old
    one is in git history, and the value is stored readable in all three Vercel environments.
    Slice 3 (v0.398.0): `encode.ts` writes the uncrackable pool into the bundle as md5s only and the
    raw lists into a test-only `__plaintext.ts` (lint keeps it out of shipped code), every seeder
    returns a hash, and `scripts/checkSecrets.ts` fails any build whose `dist/` holds an uncrackable
    word; every generated box hashed byte-identical to the build before. Browser close-out against
    production (2026-10-18, v0.398.0, a new player on PEAR-TREE-HOUSE): `apt install snmp` printed a
    community that `grep` found in the stock `passwords.txt`; `hydra` cracked `portal-130`'s guest
    and left its root and httpd standing; with root's word appended to the wordlist, `hydra`
    cracked root and `ssh` logged in with it; the live bundle held none of the 48 old or 52 new
    uncrackable words. No defect. As built: chapter 6 of the handbook ("Secrets") and chapter 12
    ("Changing the secrets later"). **Pick up here (2026-10-18):** item 8's list and item 6, the
    agreed work until the owner reopens missions; the next public sites (news, the forum) wait in
    `backlog.md` for their own grill.
15. ✅ **A generated file can be carried home, and one too big says so (v0.399.0–v0.400.0, PRs #697,
    #698, 2026-10-18).** Saving a fetched file is one signed write, and its 8192-character payload
    cap had fallen behind the world: 1,143 generated files on 943 boxes were over it, 613 boxes with
    one a guest can read (`auth.log.1` on 612), and each failed as `I/O error`. Slice 1 (v0.399.0):
    the cap is `MAX_SIGNED_PAYLOAD`, 65,536 characters of JSON, three times the largest generated
    file; `carryHome.test.ts` sends the world's 20 largest through the real `createPatchApi`,
    replacing six per-kind checks, and `scripts/testLargePatch.ts` proves a 48K log round-trips live
    and the edge holds. Slice 2 (v0.400.0): a write that would still pass the cap is refused before
    it is sent as `too_large`, in `createPatchApi` and in `sessionsApi` for a script hole's writes,
    and every command says `File too large` in its own form; the per-command error tables folded
    into `PATCH_ERROR_REASON`. Browser close-out (2026-10-18, v0.400.0, a new player): on
    MAIN-STREET-DENTAL-SURGERY a root `scp` of `nginx-181`'s `/var/lib/redis/data.json` landed all
    11,086 characters, valid JSON under `cat`; on LODESTAR-PHARMACY a guest `ftp get` of
    `www-77`'s `/var/log/auth.log.1` landed 18,794 bytes, md5-identical to the generated file. No
    defect. As built: the signed-write rule in
    [`conventions-and-gotchas.md`](./conventions-and-gotchas.md).
16. ✅ **A firmware flash reboots the router (v0.403.0, PR #701, 2026-10-18).** The defender
    item, scoped: services and libraries already behave as on a real box (every reader takes the
    version from the manifest), and a CVE going inert game-wide was rejected because it needs a
    stored shared record. What was missing is a router's restart after a flash. A write to a
    router's `/var/lib/dpkg/status` that moves its firmware row's version (`apt upgrade`, an
    `apt install <vendor>-firmware=<old>` rollback, or a hand edit) now reboots the box in the same
    `upsertPatch` request: every session on it ends, the boot id moves, `kern.log` names the
    writer's login address, and a rollback first gets its `dpkg.log` line. `reboot` and a flash run
    one sequence (`sessions/rebootSequence.ts`), and one predicate (`firmwareMoveBetween`) decides a
    flash for `apt` and the server; `scripts/testFirmwareFlashReboot.ts` proves it live. Browser
    close-out (2026-10-18, v0.403.0, two new players on CYBERDYNE-5G, both root on its gateway):
    bob's `apt upgrade` flashed ddwrt-firmware 24.0.1 → 24.4.0 and dropped him, and alice was told
    `Connection to ap-gw closed by remote host.` on her next line; the rollback to 24.0.1 dropped
    both again, and `snmpwalk` from bob's box read `DD-WRT v24.0.1`; back in, `dpkg.log` held the
    downgrade line and `kern.log` a reboot line per flash, each naming bob's `192.168.21.88`; a last
    `apt upgrade` dropped him and `snmpwalk` read `DD-WRT v24.4.0`. No defect. As built:
    [`vulnerability-architecture.md`](./vulnerability-architecture.md).
17. ✅ **A log field cannot fake the columns stamped after it (v0.404.0, PR #702, 2026-10-18).**
    The last open entry on item 8's list. A line break in a field was already written out
    (v0.366.0), but a field could still close its own column and forge the ones after it: a path
    ending `", 0 bytes`, an ssh account reading `guest from 9.9.9.9`. Every field a caller typed
    or a player chose now passes `core/logging/escapeLogField.ts` in its formatter, which spells
    out anything outside `[A-Za-z0-9/._:+~=?&%-]` as `\xNN` per UTF-8 byte; the attempt stays on
    record and the server's timestamp, address and verdict are the only ones on the line. The
    box hostname is escaped once in `formatSyslogLine`. A statement at the end of a line, and the
    fields the server sets itself, are left alone. `scripts/testLogFieldEscaping.ts` proves it
    live (1/4 before, 4/4 after). Browser close-out (2026-10-18, v0.404.0, two new players on
    AIRPORT-LOUNGE-VIP, alice visiting bob's box): bob's `auth.log` read
    `Failed password for guest\x20from\x209.9.9.9 from 192.168.70.157`, his `access.log`
    `"GET /x\x22_200_0_\x22 HTTP/1.1" 404 0`, and his `vsftpd.log` a crafted ftp account as
    `[guest\x5d\x20OK\x20LOGIN:\x20Client\x20\x229.9.9.9] FAIL LOGIN` and an upload to
    `/tmp/x",_0_bytes` as `"/tmp/x\x22\x2c_0_bytes", 0 bytes`, each beside alice's real
    address. An ordinary ssh attempt, `curl /` and ftp `get` read exactly as before. No defect.
    As built: [`cross-player-architecture.md`](./cross-player-architecture.md) and the invariant
    in [`conventions-and-gotchas.md`](./conventions-and-gotchas.md) §6.
18. ✅ **An `ftp>` prompt learns the server closed its session (v0.405.0, PR #703, 2026-10-18).**
    The server already closed an `ftp` row with everything else when a box left its network (or
    rebooted, was flashed, or lost the hop under it), but the prompt never asked: it answered
    `ls`, `cd`, `pwd` and `get` from the tree fetched at login and failed a `put` as
    `Permission denied`, until `quit`. Now, before any non-empty line, `runFtpLine` asks which of
    the player's sessions are open, one request a line as a shell on another box pays; a closed
    row prints `421 Service not available, remote server has closed connection.` and hands back
    the shell with the line unrun. An ftp login to the player's own box holds no row and asks
    nothing (`FtpApi.sessionId` is `null` there). No `api/` change. Browser close-out
    (2026-10-18, v0.405.0, two new players on GROUND-ZERO-COFFEE): alice held `ftp>` on
    `share-97` and bob held `ftp>` on alice's box; alice's `nmcli disconnect` from a second tab
    closed both rows (`network_left`), and the next `ls` at each prompt printed the `421` and
    returned to that player's shell; an own-box `ftp localhost` still answered normally. No
    defect. As built: chapter 8 of the handbook.
19. ✅ **Tab moves between a lynx page's links and fields (v0.406.0, PR #704, 2026-10-18).** Only
    the arrows moved the selection, and a Tab press fell through to the browser around the game,
    which carried the focus off the lynx screen so the keys after it landed nowhere. Tab now moves
    down and Shift+Tab up, exactly as the arrows do (clamped at either end), including from inside
    a field being typed into, and the browser never sees it. Client only (`ui/screens/Lynx.tsx`).
20. ✅ **`snmpwalk` answers for the agent on your own box (v0.407.0, PR #705, 2026-10-19).** The
    walk always went to the server, whose same-LAN vantage excludes the caller, so a player's own
    agent timed out while a stranger's walk of it answered. At home `localhost`, `127.0.0.1` and
    the box's own LAN address are now answered client side by `commands/snmpOwnBox.ts`, read off
    the machine as it stands, as the redis and mysql own-box doors are: the same community
    judgement, identity and port tables as `handleSnmpWalk` (whose `platformOf` and `portTablesOf`
    moved into `sessions/snmpAgent.ts` so both read one copy), the same two `snmpd.log` lines, and
    the box's own filter never in its owner's way. On a hop `localhost` is now sent as
    `127.0.0.1`, which is how the server places loopback; the bare name had walked nothing. No
    `api/` change. Browser close-out (2026-10-19, v0.407.0, a new player on UMBRELLA-NET at
    `192.168.170.53`): a walk before `systemctl start snmpd` timed out and left no log; after it,
    `public` on `localhost` answered `Linux alicebox` with the box's own address, the community
    the install printed (`qwerty123`) answered read-write on `127.0.0.1`, the own LAN address
    answered, a wrong community timed out, and with `deny 161` in `rules.v4` the owner's walk still
    answered and listed `inputPort.161 = deny`; `snmpd.log` held a connection and a verdict line
    for each walk, from the address used; a stopped agent timed out again; and from a root shell
    on the AP gateway `snmpwalk localhost` answered as the gateway, logged there from `127.0.0.1`.
    No defect. Its neighbour, `snmpset` on your own box, followed as item 21.
21. ✅ **`snmpset` answers for the agent on your own box (v0.408.0, PR #706, 2026-10-19).** The
    set had the walk's gap: it always went to the server, which excludes the caller. At home
    `localhost`, `127.0.0.1` and the box's own LAN address are now answered client side by
    `setOwnAgent` in `commands/snmpOwnBox.ts`, off the machine as it stands. The decision itself
    (community, grammar, read-only refusal, router or switch, the segment a forward may point
    into, and the file to store) is one pure `judgeSnmpSet` in `sessions/snmpAgent.ts`, which
    `handleSnmpSet` now calls too, so both vantages answer alike. A workstation fronts nothing, so
    a forward on it is refused as `this device fronts no network`, as a stranger's is. The filter
    is written first and `snmpd.log` after, so a SET line is only claimed for a write that landed.
    On a hop `localhost` is sent as `127.0.0.1`. No `api/` change. Browser close-out (2026-10-19,
    v0.408.0, a new player on APERTURE-WIFI at `192.168.36.104`): a set before `systemctl start
    snmpd` timed out and logged nothing; after it, `inputPort.6379=deny` on `localhost` and
    `permit` on the own LAN address each changed `rules.v4` and logged `SET … old -> new` from the
    address used, and a walk showed the deny; `public`, a forward and an `aclPort` each answered
    the agent's error frame, a wrong community timed out and logged the guess, and a stopped agent
    timed out with the log untouched; from a root shell on the AP gateway a set on `localhost`
    landed there, logged from `127.0.0.1`. No defect.
22. ✅ **`ping` answers on loopback (v0.409.0, PR #707, 2026-10-19).** `ping localhost` and
    `ping 127.0.0.1` got `0 received` on your own box: `ping` had no loopback step and looked for a
    neighbour at that address. Decided by the owner from what a real box does: `localhost` and the
    whole of `127.0.0.0/8` reply from the box itself, before any network check, so loopback
    answers with no network and on a hop is the hop; `rules.v4` is never consulted, as real
    firewalls accept `lo` first. Replies take 0.008–0.08 ms. **The bundle had about 100 B left
    before this** (284,872 B of the fixed 284,975 B gzipped ceiling), so the fix alone failed the
    preview's `checkBudgets`; at the owner's choice each of the ten kinds of place now keeps seven
    ordinary mail threads instead of eight, leaving 941 B (284,034 B). Landmark mailboxes are
    written from those threads, so `landmarks.test.ts`'s fingerprints moved. The next content
    change to the main chunk will meet the ceiling again soon. Browser close-out (2026-10-19,
    v0.409.0, a new player): before any WiFi, `ping localhost` and `ping -c 2 127.5.5.5` replied
    while `ping 192.168.1.5` still said the network is unreachable; on NAKATOMI-PLAZA at
    `192.168.91.197`, `localhost` replied, `127.256.0.1` lost every packet and the own LAN address
    replied at its LAN timing (about 1 ms); from a root shell on the AP gateway `localhost` and
    `127.0.0.1` replied as the gateway. No defect. **Pick up here (2026-10-19):** the items still
    open in `backlog.md`, the agreed work until the owner reopens missions; the next public sites
    (news, the forum) wait in `backlog.md` for their own grill.
23. ✅ **A forum at talkit.io (v0.410.0–v0.414.0, PRs #708–#712, 2026-10-19 to 2026-10-20).**
    Players start threads and comment on them as their emailit.io account, the `~/.mailrc` on the
    box the tool runs on serving as the cookie. Four slices and one fix; one browser run at
    close-out. Slice 1 (v0.410.0): talkit.io is a sixth fixed site with a defaceable front page, and `/threads` (20 a
    page by latest activity, `older`/`newer` links) and `/thread?id=<n>` answer from the new
    `talkit_threads` table, never a file; an id naming no thread is a plain 404. The migration
    seeds the operator's welcome thread. Every player string is escaped, and a body links only
    strict `http://` addresses (`core/talkit/playerText.ts`); the table's CHECKs refuse control
    characters. `talkit` is a reserved emailit handle, `man mail` names the forum, and
    the operator's restore brings it back with every thread kept. The bundle had 661 B left
    after the slice (284,314 B), so slice 2 raises the ceiling as decided. Slice 2 (v0.411.0,
    PR #709, merged 2026-10-19): a form POSTed to talkit's `/post` starts a thread, signed as the
    emailit.io login in the `~/.mailrc` of the user the tool runs as, which only a POST to
    talkit's address carries. The handler refuses control characters, a title that is not one
    line of 1 to 80 characters and a body that is not 1 to 4,000, then `talkit_post` checks the
    password (the throttle included) and caps a player at 20 posts an hour whatever the handle.
    `talkit.log` names each thread's poster and address. lynx draws a `<textarea>` as a box
    several lines tall. The bundle ceiling's code part rose by 2,000 B to 136,975 B (talkit's
    code was 1,011 B), so the ceiling is 286,975 B. The migration is on `jshack-dev` and
    `jshack-prod`. Slice 3 (v0.412.0, PR #710, merged 2026-10-20): a thread's page shows its
    comments, oldest first and numbered within the thread, and ends with a form POSTed to
    `/comment` with the thread's id. The handler refuses no login, an id that cannot name a
    thread, a control character and a body that is not 1 to 4,000 characters (the checks a
    post's body has, shared in `core/talkit/writing.ts`), then `talkit_comment` checks the
    password, holds posts and comments to one 20-an-hour cap, and numbers the comment and
    bumps its thread in one `UPDATE` that locks the thread's row. `talkit.log` names each
    comment, its thread, its writer and address. No client code changed. The migration is on
    `jshack-dev` and `jshack-prod`. Slice 4 (v0.413.0, PR #711, merged 2026-10-20): the operator's
    `scripts/talkitRemove.ts thread <id>` deletes a thread and, through the foreign key's cascade,
    its comments; `comment <id> <n>` wipes a comment's author and body, so its row and number stay
    and the page reads `#n [removed]`, the count and the list unmoved. It prints what it removes
    and the database host first, player text quoted with every control and format character
    spelled out, and exits 1 when there is nothing to remove. No trace on talkit's box. The
    migration is on `jshack-dev` and `jshack-prod`. Browser close-out (2026-10-20, v0.413.0, a
    new player signed up on emailit.io and logged in with `mail login`): lynx read the front page
    and the list, posted a two-line thread from the box and showed it; `talkitRemove.ts comment`
    left `#1 [removed]` above `#2` with the list still at `2 comments`, and `talkitRemove.ts
    thread` turned the open link into a 404. One defect: a comment sent from lynx always
    answered "No such thread.", since lynx drew a form's hidden fields as nothing and sent only
    the fields it drew, so the thread's `id` never went (`curl -d` was never affected). v0.414.0
    (PR #712, merged 2026-10-20) sends them, and lays a `<form>` out as a block, so the front
    page's "Post" label and button no longer run onto the line before; a lynx comment then
    posted in the browser. As built: [`talkit-architecture.md`](./talkit-architecture.md);
    follow-ups (townsfolk threads, authors deleting their own, paging a long thread) in
    `backlog.md` under "talkit — follow-ups deferred".
24. ✅ **emailit.io says a refused sign-up in red, under its field (v0.415.0, PR #714,
    2026-10-20).** The owner, playing, read straight past "That handle is taken": a refusal sat
    at the top of the page in plain text. It now sits under the line it is about, as a
    `<p role="alert">`: a taken, reserved or not allowed handle under `Handle`, a short password
    under `Password`, and the 3-a-day cap under `[ Sign up ]`, since no field is wrong. lynx
    (`ui/renderPage.ts`, `ui/screens/Lynx.tsx`) draws every line of a `<p role="alert">` in
    `--theme-error`, the colour of its own alert bar, the way it already sets a heading apart;
    `curl` shows the plain HTML. Any page can use it, and talkit's refusal pages do not yet. The
    bundle grew by 106 B, to 285,241 B of 286,975 B. Browser close-out (2026-10-20, v0.415.0, a
    new player): a second sign-up for a handle claimed with `curl -d` answered with the line in
    red under `Handle [e2etaken_]`, and a short password with it under `Password []`. No defect.
25. ✅ **lynx says a request is out while it waits (v0.416.0, PR #715, 2026-10-20).** The owner,
    playing, saw a slow emailit.io sign-up or talkit.io post leave the screen exactly as it was,
    with nothing to say the key had done anything. While a follow, a form or a step back waits,
    the status line (`ui/screens/Lynx.tsx`) now reads `HTTP request sent; waiting for response.`,
    real lynx's words, in place of the key hints. A second press while waiting was already
    ignored. The first page of `lynx <url>` loads in the terminal before the browser opens, so
    this does not cover it. The bundle grew by 51 B, to 285,292 B of 286,975 B. Browser
    close-out (2026-10-20, v0.416.0, a new player on ESPRESSO-EXPRESS): an emailit.io sign-up from
    the form showed the line from 359 ms to 2,734 ms, then the welcome page; `←` showed it too. No
    defect.
26. ✅ **The author card says how to leave it (v0.417.0–v0.418.0, PRs #716–#717, 2026-10-20).**
    The owner, playing, found nothing on the `author` card to say which key went back to the
    terminal. A dim `q Quit` line (`ui/screens/Author.tsx`) is now pinned below the bio, in lynx's
    words, since the card leaves on the same `q`/`Q`/`Esc`; the bio scrolls on its own so the line
    stays on screen. Browser close-out (2026-10-20, v0.417.0, a new player, 900×420): the line
    stayed at the card's bottom with the bio scrolled to its end, and `q` and `Esc` each returned
    focus to the prompt. One defect: the scroll region was the bio column, held to `max-w-3xl`, so
    its scrollbar sat mid-screen beside the text. v0.418.0 (PR #717) scrolls a full-width region
    around the column, and the scrollbar is back at the card's edge. The bundle grew by 25 B in
    all, to 285,317 B of 286,975 B.
27. ✅ **The new-game form lowercases the workstation and username (v0.419.0, PR #718,
    2026-10-20).** A capital in either was refused with "Use letters, numbers, and hyphens only",
    which never said why; the owner asked the game to lowercase them itself. Both fields
    (`ui/screens/Intro.tsx`) now turn lowercase as typed, the cursor kept where it was; the
    password keeps its case. The shared validators are unchanged, so emailit.io handles are not
    affected. The bundle grew by 44 B, to 285,361 B of 286,975 B. Browser close-out (2026-10-20,
    v0.419.0, real keys): `SkyLab` with `X` and `y` typed after `sky` read `skyxylab`, the prompt
    was `carol@skyxylab`, and `su` with `Hunter2` reached root. No defect.
28. ✅ **Contract work at hireme.io (v0.420.0–v0.422.0, PRs #719, #721, #722, 2026-10-20 to
    2026-10-21).** Groundwork for missions: a player applies at hireme.io, the seventh fixed site,
    with their emailit.io address and is mailed a private address in the new `194` block, theirs
    for good, that opens their contractor board in `curl` or `lynx`. The address is the key and
    belongs to the handle, so whoever holds the mailbox holds the board, and nothing warns that it
    is a secret. Slice 1 (v0.420.0): `POST /apply`, its refusals under their lines, one mail per
    handle per 24 hours from `jobs@hireme.io`, the address drawn on the server and kept in
    `hireme_boards` (migration on `jshack-dev` and `jshack-prod`). Slice 2 (v0.421.0): the block
    is public, every door finds a held address through one table lookup and an unheld one as
    nothing, and an unlisted boards' server answers "Welcome back, neo." and a placeholder at `/`,
    logging each read in absolute form. Slice 3 (v0.422.0): a root on the boards' server reads
    every handle's address in `/etc/hireme/boards`, built from the table under the journal, and
    the operator's restore brings it back. The bundle grew by 409 B in all, to 285,770 B
    of 286,975 B. Browser close-out (2026-10-21, v0.422.0, two players): an application from lynx
    with a bare handle, the mail, the board in lynx; a second player on the leaked address; a
    staged user-tier shell on the boards' server with `/etc/hireme` hidden and both reads in
    `access.log` (no release had a root-tier hole on game day 101, so the root view rests on its
    wire-check); the restore. No defect. As built:
    [`hireme-architecture.md`](./hireme-architecture.md); the jobs came with the missions epic
    (entries 38 and 39).
29. ✅ **The valley's paper at valleynews.io (v0.423.0–v0.424.0, PRs #723 and #724,
    2026-10-21).** One site where everything is announced: the valley's news, the developer's notes and real-world security news, in three
    labelled sections, every story hand-written and posted by the operator from a story file.
    Slice 1 (v0.423.0): the paper is the eighth fixed site, its sections and stories built from
    `news_stories` (migration on `jshack-dev` and `jshack-prod`), and `scripts/valleynews.ts
    post` puts a story up. Slice 2 (v0.424.0): the script also edits a story in place, keeping
    its id and day, and removes one, and a new player's README ends at the paper. Browser
    close-out (2026-10-21, v0.424.0): the README, the masthead and each view in lynx, an edit
    across sections at the same address, a removal's 404, findit, a planted masthead and the
    restore with every story kept. No defect. As built:
    [`valleynews-architecture.md`](./valleynews-architecture.md); what it left out is in
    `backlog.md` under "valleynews — follow-ups deferred". The opening stories are on prod, the
    last of them the `/dev` launch note (story 13, 2026-10-22), whose scale numbers come from
    [`world-in-numbers.md`](./world-in-numbers.md), refreshed at v0.424.0 to count the paper.
30. ✅ **The guardian's rounds over the public web (v0.425.0–v0.427.0, PRs #725, #726, #727,
    2026-10-22).** Players are
    on the game and every public website was open to them for good, since NPC boxes freeze at
    their start tuple. The operator now looks after the public web by hand, on rounds nobody can
    predict. Slice 1 (v0.425.0): `scripts/guardian.ts patch [name…]` moves every package on a
    public website onto the fix that has shipped, through the `planUpgrade` decision `apt
    upgrade` shares, as one manifest row written as the box itself; with no name it walks the
    patrol of 51 boxes (every fixed box, then each `government` and `public` network's site).
    `scripts/testGuardian.ts` proves it live: a CVE that opened a shell on a patrol site is
    refused after the round, the intruder already inside keeps their session, a second round the
    same day writes nothing, and a bricked site is left for a restore. Slice 2 (v0.426.0):
    `scripts/guardian.ts restore <name…>` reboots any public website into its generated state,
    patched, and replaces the fixed-site-only restore script. It ends every session on the box as
    `rebooted` and every session stacked on those as `upstream_lost`, as an in-world reboot does;
    the network's gateway keeps its sessions. `testGuardian.ts` restores a defaced, rooted
    library site and a bricked one live, and every fixed site's wire-check restores through it.
    Slice 3 (v0.427.0): `scripts/guardian.ts report [name…]` reads each box as behind (what a
    patch would move) and tampered (an open session, a write that is not the box's own log line,
    or a brick), writing nothing, and the checked-in `/guardian` skill runs a round on prod:
    report, the owner picks the restores, restore those, patch. `testGuardian.ts` (29 checks)
    tells a visited box from a broken-into one live. As built: `vulnerability-architecture.md`,
    "What a box sits on"; the commands in the handbook's chapter 12, "Data fixes"; what it left
    out is in `backlog.md` ("A scheduled guardian"). First round on prod (2026-10-23, v0.433.0):
    the patrol, 52 boxes since rideit.io joined it, read 1 behind, 0 tampered, 0 bricked; the
    owner patched rideit.io (11 upgraded). A report naming the 28 landmark sites of the other
    towns, off the patrol by design, read 28 behind and none tampered, and they were left open.
    Browser close-out (2026-10-23, v0.433.0): a fresh player in Oakhurst joined THE-GRANARY and
    read millbrook.gov's front page and `nmap -sV` (Apache 2.4.62 with a high hole on 80); a
    page planted on the site's box showed through `curl` at once, and `report millbrook.gov`
    named it tampered with its one path. `restore millbrook.gov` (11 upgraded) brought the
    generated page back, `nmap -sV` showed Apache 3.0.4 on 80 with no hole, and the report read
    up to date. Ports 22, 161 and 2222 on the same address kept their old versions: they are the
    network's gateway and a forward to a neighbour, which a restore leaves alone by design. No
    defect.
    **Pick up here (2026-10-23):** the owner's choice from the items still open in `backlog.md`.
31. ✅ **Players start in different towns (v0.428.0, PR #728, 2026-10-23).** Every player stood in
    Ridgemont, so all of them shared its 178 networks and the chance of landing on somebody grew
    with the share of those occupied. Now `startingTown(publicKeyHex)` draws each player's town
    from their key by weighted rendezvous hashing, each of the eleven towns weighted by its
    networks, so the room players share is 584 networks and a network is about as likely to have
    company wherever it is. A player's scan shows their own town's networks, homes included, and
    the 5% occupied network only from that town; the join admits only their town's networks and
    answers `403 network_not_joinable` everywhere else. Nothing new tells a player their town; the
    scan, `whois` and findit show it. A reload keeps a player on the network they are on, so the
    players who joined before stay put. Every joining wire-check signs up with
    `generateIdentityIn(town)`, and `testJoinRefusal` joins a player from another town at home
    and refuses them Ridgemont. As built: `procedural-world-architecture.md`, "Where a player
    stands" and "Joining"; what it left out is in `backlog.md` under "Travel", and the other
    towns' hand-written places followed in entry 32. Browser close-out (2026-10-23, v0.428.0): a fresh player drawn
    into Hollowmere scanned only Hollowmere's networks, a home among them, joined EASTFIELD-CAFE
    with a lease and an occupant row, `whois` on its public address answered `city: Hollowmere`,
    and a reload kept them on it. No defect.
32. ✅ **Landmarks in every town (v0.429.0, PR #729, 2026-10-23).** Only Ridgemont had places written by
    hand; every other town was drawn whole. Now each keeps landmarks of its own
    (`TOWN_LANDMARKS`, `pools/townLandmarks.ts`): 10 in Kingsford, 5 in each town and 3 in each
    village, 43 in all, pubs, shops, offices, homes and haunts with a pop-culture nod, 28 of them
    with a site and none an institution or a place of care. Each follows everything its town
    draws, keyed and addressed as its next network, so no earlier network moved, and every
    `isLandmark` rule holds: no drawn profile, no lead, no forward beyond its site, a site that
    reads as written. A sited one is on findit, mapit and `whois` for everyone; a siteless one
    only on its town's WiFi. Each is fingerprinted in `landmarks.test.ts`. The world grew to 655
    networks, which moves the towns' shares of players a little, and the bundle ceiling rose
    2,000 B to 288,975 B. As built: `procedural-world-architecture.md`, "The shape" and "The
    declaration"; `world-content-architecture.md`, "The towns". Browser close-out (2026-10-23,
    v0.429.0): a fresh player drawn into Wexcombe was offered LUKES-DINER on their second scan,
    cracked it and joined it with a lease and an occupant row under `r0/t9/n39`, `whois` on its
    public address answered `org-name: Luke's Diner`, `city: Wexcombe`, and `lynx centralperk.com`
    from there opened Kingsford's Central Perk as written. No defect. **Pick up here
    (2026-10-23):** whether `kestrel` is signed up again to stand in the owner's town is the
    owner's call; then entry 30's close-out and the items still open in `backlog.md`.
33. ✅ **Travel between towns (v0.430.0–v0.432.0, PRs #730, #731, #733, 2026-10-23).** A player
    buys a ride on rideit.io, the ninth fixed site, paying a flat 25 JSC fare to a payment
    address made for their trip; boarding is leaving, and the next scan is the new town's. Slice 1 (v0.430.0): rideit.io stands in the valley, at `193.103.160.138`,
    its front page quoting the fare and listing every town, found on findit by "ticket" and
    "travel"; booking is not open yet. Slice 2 (v0.431.0): a free ride to any town. rideit's
    `/ticket` lists every town with a `[ Board ]` each; `POST /board` takes the player's box off
    every network (as `nmcli disconnect`), writes `player_locations` (town, trips; a guarded
    write, so two boardings at once count one trip) and answers `left`, on which the player's tab
    takes `wlan0` down. The join and the scan's server call read where the player stands
    (`standingTown`); rideit's log records `POST /board` and never the town. Slice 3
    (v0.432.0): the ride costs 25 JSC. `/ticket` quotes the reader's trip address
    (`tripAddress`: their key and trips taken, hashed) and what has arrived there; `/board` is
    refused, changing nothing, until the whole fare has, and the boarding moves the trip count
    on, so one fare buys one trip. Fares are burned. As built: `procedural-world-architecture.md`,
    "Where a player stands", "Joining", "The scan" and "Travelling"; `wallet-architecture.md` for
    the fare; what it left out is in `backlog.md` under "Travel". Browser close-out (2026-10-23,
    v0.432.0): a fresh player drawn into Wexcombe cracked and joined BARN-CONVERSION, ran
    `wallet init`, took an operator mint of 100 JSC and opened `lynx rideit.io/ticket`, which
    quoted their trip address (`tripAddress(key, 0)` exactly) and "0 of 25 JSC". Boarding for
    Ridgemont unpaid was refused with the WiFi still up; after `wallet send` of 25 the page read
    "25 of 25 JSC", and boarding answered "You have arrived in Ridgemont." with the link OFFLINE
    and `wlan0` down. A reload restored no network; the next scan offered Ridgemont's
    GARROW-COMPUTING and BEAN-THERE-WIFI, as predicted offline; they cracked and joined
    BEAN-THERE-WIFI, and `whois 87.1.0.159` answered `city: Ridgemont`. The store held Ridgemont
    with one trip, 25 JSC at the trip address and 75 in the wallet. No defect. **Pick up here
    (2026-10-23):** the owner's choice from the items still open in `backlog.md`.
34. ✅ **rideit keeps a booking log (v0.434.0, 2026-10-23).** Rooting rideit told a player only
    that somebody on a network left. Now each ride taken adds a line to `/var/log/rideit.log`:
    the town, the trip address that paid and the network left (`core/logging/rideitLog.ts`,
    written beside the access line in `resolveHttpFetch.ts`). The trip address leads on to the
    paying wallet through chainit. A boarding that moved nobody writes no line. talkit's and
    rideit's logs now share one timestamp (`core/logging/appLogTimestamp.ts`) and one appender.
    `testTravel` reads the line off the live stack, and one line for two boardings at once. The
    other small travel follow-up, a server check of the WiFi password, was dropped: the client
    draws every crackable password itself, so it would stop nobody (`backlog.md`, under
    "Travel"). As built: `procedural-world-architecture.md`, "Travelling". **Pick up here
    (2026-10-23):** the owner's choice from the items still open in `backlog.md`.

35. ✅ **`passwd` — change (and lock out) an account's password (v0.435.0, PR #735, 2026-10-24).**
    The write-mirror of `su`. On the player's own workstation a caller changes their OWN account at
    any tier (a setuid-root `passwd`); a NAMED other account needs root, and a non-root self-change
    is first asked for the current password (skipped for an empty-hash account, as `su` is). On any
    box that is not the caller's own, every `passwd` needs an active ROOT session there, enforced by
    the server (`handlePasswdChange`, L1/L2): with root on A's box, `passwd root` rewrites A's
    `/etc/passwd` row under the caller's verified key and locks A out of the next `su`/`ssh` with the
    old password — open sessions survive (future auth only, so a victim still sitting as root can
    change it straight back). A successful change leaves a real `passwd[pid]: password changed for
    <user>` line on the box's `auth.log`, server-stamped (the client cannot forge the time); failures
    are not logged. The new password is entered twice (mismatch/empty refused); interactive-only,
    like `su`. Five TDD slices (surface + up-front refusals; own-box self-change with the
    old-password gate; own-box auth.log + root-changes-another; foreign-box through the server;
    cross-player wire-check `scripts/testPasswdCrossPlayer.ts`, 8/8 — L2 refuses a non-root foreign
    write, the rewrite persists and composes OVER a prior `/etc/passwd` patch from another writer
    rather than erasing it, the server stamps the log, the lockout bites the next login). Registered
    on the builtin set and seeded as `/bin/passwd` on every box (binary-gated like `su`), which moved
    all 100 landmark fingerprints by one file. Its 947 B of code raised the bundle ceiling's code
    part by 1,000 B (`scripts/checkBudgets.ts`). Mutation gate 86.42% (0 timeouts) over the two new
    files; survivors are help/manual copy, equivalent/defensive guards, and lookup-query shapes the
    wire-check proves. The plan was retired on close-out. Found while shipping it, pre-existing on
    `main`: findit's generated web builds in ~1,200 ms locally against its 1,000 ms budget (Vercel
    skips timings).
    Browser run (2026-10-24, v0.435.0, two players in Oakhurst on WESTGATE-BLOOMS): the own-box
    refusal, masked prompts, empty-hash skip, wrong-current refusal and reload persistence held; B,
    root on A's box over ssh, changed `root` and A's own account, `passwd mallory` answered `does
    not exist` after the prompts, B logged in as `alice` with the password B set, a user-tier
    `passwd` there was refused up front, and A's `auth.log` carried all four changes. **Two
    defects, both own-box:** (1) a terminal already open on the box checked `su` (and `passwd`'s
    current password) against the journal it last pulled, which another player's write does not
    reach until the owner's next write, so A's first `su root` after the attack succeeded with the
    replaced password — reproduced twice; (2) an own-box `passwd` write carried no owner or
    permissions, so a user-tier self-change left `/etc/passwd` owned by that user and
    user-writable, which the foreign-write gate then honours. Fixed in v0.435.1 (PR #736): own-box
    `su` and `passwd` re-read the box (`env.fs.reload()`) before checking or composing, and the
    write keeps owner `root` and `PASSWD_FILE` permissions; verified live by writing another
    player's root change into the journal under an open terminal. A box that ran a user-tier
    `passwd` on v0.435.0 keeps the loose row until its next `/etc/passwd` write. **Pick up here
    (2026-10-24):** the owner's choice from the items still open in `backlog.md`.

36. ✅ **The guardian changes passwords on its rounds (v0.436.0, PR #738, 2026-10-28).** A generated
    box's passwords are seeded, so a player who decodes the bundle could work a crackable word out
    and log in first try, without the `hydra` run whose attempts land in `auth.log`. Now every
    guardian `patch` (and so every `restore`, which ends by patching) rewrites each box it reaches
    (the named public websites, or the patrol; shops' servers, NPC hosts and gateways stay
    neglected) with `/etc/passwd` as generated, every account on a fresh password drawn by
    `node:crypto` from the pool it was born in, so the box stays exactly as hard as generated and
    only the shortcut goes. The box's `auth.log` gets the `passwd` command's line per account. A
    rooted player's own `passwd` change or added account is undone; nobody is evicted; a bricked box
    is left alone. Owner decisions (grill, 2026-10-28): same pool kind as generated (no "crackable
    only" carve-out), the patch's reach, the whole file as generated, `patch` rotates with no new
    verb, an `auth.log` trace, repeats left to luck (17 crackable words, so `guest` keeps its word
    about 1 round in 17). As built: the rotation is its own pure decider,
    `core/guardian/rotate.ts` `decideRotation`, not part of `decidePatch`, because `report` counts
    what is behind through `decidePatch` and must never draw; `report` reads the guardian's own
    `/etc/passwd` as the box's own; operator lines count `N passwords changed`; the every-account
    rewriter `withAccountHashes` sits beside `withAccountHash` in `sessions/passwdAccount.ts`.
    Wire-check `testGuardian` 36/36 proves the lockout on findit.io (a fixed box is its own
    gateway, so `ssh root@` reaches it): the intruder's own `passwd` word and the seeded word are
    refused after the round (allowing the 1-in-52 redraw), the drawn word opens it, the intruder
    already inside stays; `testHiremeBoardRoot` 13/13, `testRestoreSite` on all nine fixed sites.
    Mutation gate 344 killed / 6 survived / 17 no coverage of 367; the two survivors in new code
    became tests (a root-only `auth.log` is read as root and appended to, not wiped). No browser
    run (no client change); the owner's next production `/guardian` round is the real-world
    confirmation. The plan was retired on close-out. **Pick up here (2026-10-28):** the owner's
    choice from the items still open in `backlog.md`.

37. ✅ **Two log lines landing together both land (v0.437.1, 2026-10-30).** Every system log line
    was read, extended and written back by the handler, so two lines landing on one log at once
    could build on the same copy and the second dropped the first. Now `appendMachineLog` sends
    the line to the `append_machine_log` database function, which locks the log's path, builds on
    the latest row a reader would see and writes the appended row in one transaction; every
    handler takes one `appendLog` dep where it had a log read and a write, and `appendAuthLog` /
    `appendKernLog` answer `500 append_failed`. The journal stamps `updated_at` with
    `clock_timestamp()` so an append that waited on the lock ranks above the row it built on.
    Accepted limits (in `backlog.md`): a player's own log write, the own-box daemon logs and the
    guardian's lines still read then write. Wire-check `testLogAppend` (new) lands 20 parallel
    looks in one `access.log` (12 to 16 before); `testLogWipeSticks` 11/11, `testTalkit` 87/87
    fetching in parallel again, and every `scripts/test*.ts` passes (`testRestoreSite` on all nine
    sites). Mutation gate on the three append modules: 166 killed, 0 survived, 0 timed out. No
    browser run (no client change). The migration reached jshack-dev and jshack-prod before the
    merge. The plan was retired on close-out. **Pick up here (2026-10-30):** the owner's choice from the
    items still open in `backlog.md`.

38. ✅ **Missions slice 1 — a contract network exists (v0.438.0, PR #746, merged 2026-11-01).**
    The first slice of the missions epic. An operator accepts a job for an emailit.io handle
    (`scripts/hireme.ts accept <handle> --number N`), and that contract's 195 address becomes a
    reachable network — a gateway and a key box regenerated on demand from the contract's 24-bit
    number, never stored as a place. The one guaranteed route roots the key box: a hydra route
    (crack root through a public `:2222` → `:22` forward) or a msfconsole route (a critical-CVE
    service on the forwarded port). The key box holds a root-only key file whose `ACCESS-` token
    the server derives from `MISSION_KEY_SECRET` and lays in on read (`findMissionKeyFile`); the
    key lives in no table. A mission essid cannot be joined (`403 network_not_joinable`), and with
    the secret unset the key box answers `500 mission_secret_missing` (fails closed, no default).
    Table `hireme_missions` records who holds which contract and its lifecycle (offered, burned,
    accepted, completed, abandoned); only accepted/completed/abandoned answer as a network.
    Evidence: unit tests, the `scripts/testMissions.ts` wire-check (19/19) driving the real
    operator, the mutation gate on the new `core/` modules, and the bundle ceiling raised by owner
    decision to 298,175 B (`checkBudgets.ts`). **Deploy ops (2026-11-01):** the migration is on
    `jshack-dev` and `jshack-prod`; `MISSION_KEY_SECRET` is set for Preview, Production and
    `.env.development.local`, each a distinct value (never printed). **Verified end to end
    (2026-11-01):** a local browser E2E — fresh Ridgemont player joined a crackable network,
    `apt install nmap metasploit`, `nmap` the 195 address, `msfconsole` rooted the key box, and
    `cat` read the `ACCESS-` key matching the offline-derived value — and a minimal prod key-door
    check that read a well-formed, distinct key from production, confirming the Production secret
    is bound. The e2e skill gained a mission recipe (`reaching-a-state.md`, commit `35441224`).

39. ✅ **Missions — the board hires, the client pays, the root view (v0.439.0–v0.441.0, PRs
    #747–#749, merged 2026-11-03).** The rest of the missions epic; as-built
    [`missions-architecture.md`](./missions-architecture.md). Slice 2 (v0.439.0): every board
    carries three offers (client, job, pay of 500–2,000 JSC, a pitch, never the address), posted
    lazily on a read and turned over each on its own 24 hours; `POST /accept` mails a briefing
    with the address from the client's reserved emailit.io handle, the board then shows the
    current contract, and `POST /drop` abandons it. Slice 3 (v0.440.0): a mail to a client
    handle is read by its shape (the first `ACCESS-` key and `jsc` wallet, quoted lines skipped)
    and answered at once; the right key from the contractor completes the job and mints the pay
    in one transaction, once; anyone else gets "We have no contract with you." Slice 4
    (v0.441.0): a root on the boards' server reads `/etc/hireme/contracts`, every accepted job
    and who works it. Migrations `20261102000000_hireme_contracts.sql` and
    `20261103000000_hireme_completion.sql` reached jshack-dev and jshack-prod before their
    merges; no new env. Each slice's mutation gate left only equivalents; the main chunk stayed at
    297,685 B gz. **Close-out (2026-11-03):** one browser run with two players in different
    towns — alice applied, accepted through the lynx form, rooted the key box and was paid 1,650
    JSC once; bob, handed the address, rooted the same box and was told there was no contract;
    an accept and drop by `curl -d` refilled the slot. No defect. The root view rests on its
    wire-check, re-run against the same server. Announced on valleynews.io `/dev` (story 16).
    The plan was retired on close-out; what is left is in `backlog.md` under "missions —
    deferred".

40. ✅ **Missions — the routes that leak a login (v0.442.0–v0.445.0, PRs #750–#753, merged
    2026-11-03 to 2026-11-04).** As-built: the section of that name in
    [`missions-architecture.md`](./missions-architecture.md). A contract now draws one of six
    routes. On the four new ones a forgotten file or setting gives away `root`'s password: a web
    file found by `gobuster` (v0.442.0), a file behind an anonymous FTP login (v0.443.0), a
    `settings` table behind a crackable database account (v0.444.0), and `syscontact` on an SNMP
    agent that refuses `public` (v0.445.0). The player keeps the word, which **closes D2.6b**. The
    13 leakable words open 25.7% of Ridgemont's uncrackable doors and no fixed box. The server reads
    them from `JSHACK_SECRETS` at runtime; the bundle holds hashes. No migration and no new
    variable. The bundle ceiling went to 298,475 B, and 298,461 B is used. Each slice's mutation gate
    left only equivalents or unreachable guards, and production was checked once, on slice 1.
    **Close-out (2026-11-04):** one browser run worked all four jobs from the scan to the payout,
    including `get` at the real `ftp>` prompt, the real `mysql>` prompt and `snmpwalk`. No defect.
    Announced on valleynews.io `/dev` (story 17). The plan was retired on close-out.

41. ✅ **JSC amounts read `§1,650` (v0.446.0, PR #755, merged 2026-11-07).** Every amount the game
    prints goes through one formatter, `writeAmount` (`core/wallet/amount.ts`, beside its inverse
    `readAmount`): the coin sign `§` (U+00A7) before the number, no space, thousands grouped with a
    comma. That covers `wallet balance`/`send`/`history`, chainit.io's address page, `/recent` and
    `/rich`, hireme's board lines and the client's "Key received. §1,350 sent to …" reply,
    rideit.io's fare and `§10 of §25`, and the operator's `mintCoins.ts` and `hireme.ts show`
    report; `payOf` is gone. Before it the wallet, chainit and rideit printed `1650` and hireme
    `1,350`. Owner's choices, grilled 2026-11-06: `§` because both terminal fonts draw it (the neon
    look loads only Share Tech Mono's latin subset, so `Ɉ`, `◊`, `Ħ` and the like came from a
    fallback face, and `Ɉ` read as a `3`), and it reads as money like `$`; before the amount; a
    comma everywhere. Input is unchanged (`wallet send` takes bare digits and refuses `§250` and
    `1,650`), JSC stays the coin's name in prose, `/etc/hireme/contracts` keeps the bare number,
    and mail already in an inbox keeps "JSC". The briefing mail never quoted the pay; the `Pay:`
    line the plan placed there is the operator's report. The bundle grew 23 B and the ceiling went
    to 298,575 B. Evidence: unit tests (10,262), five wire-checks (177/177: `testWallet`,
    `testChainit`, `testMissionBoard`, `testMissionPay`, `testTravel`), mutation 49 killed / 0
    survived on the changed lines. **Close-out (2026-11-07):** one browser run in the default neon
    theme on a fresh Wexcombe player: `mintCoins` printed `Minting §1,650`, `wallet send`, `balance`
    and `history` printed `sent §10`, `§1,640`, `-§10` and `+§1,650`, and `lynx` showed the same on
    chainit.io, `§25` and `§0 of §25` on rideit.io and `§1,100`, `§850`, `§1,850` on a hireme board,
    every `§` drawn by Share Tech Mono itself (`document.fonts.check` true). No defect. As-built:
    [`wallet-architecture.md`](./wallet-architecture.md), "How an amount is printed". The plan was
    retired on close-out. **Pick up here (2026-11-07):** the owner's choice from `backlog.md`.
    Lazy-loading stays low priority; a feature that adds client code raises the bundle ceiling.

42. ✅ **The msfconsole route always lands a shell (v0.446.1).** Found by slice 1 of "where a
    contract keeps its key" (item 43): its wire-check moved to another msfconsole
    number and `exploitCreateSession` answered `dir_list`. A hole's effect is fixed per release
    (`exploitOutcome`), and the route pins the newest critical release of its service. nginx's
    grants `shell_full`, but vsftpd's grants `dir_list` at root, and vsftpd's effect list holds no
    shell at all. So every msfconsole contract that drew the ftp server, about half of them and 1 in
    12 of all contracts since v0.438.0, listed the key box's directories as root and could never
    read the key. The gateway forwards only that port. The route now draws only the web server, and
    a shape test fails if any msfconsole contract's hole lands anything but a root `shell_full`.
    This re-rolls the service of every msfconsole contract that had drawn ftp, which costs nothing
    while prod has only test players. Evidence: the RED test (`expected 'dir_list' to be
    'shell_full'`), the full suite, and the `testMissions.ts` wire-check.

43. ✅ **Where a contract keeps its key: the draw, and the gpg chain (v0.447.0, PR #758, merged
    2026-11-09).** Slice 1 of two; as-built: "Where the key is stored" in
    [`missions-architecture.md`](./missions-architecture.md). Every contract draws `file`, `gpg` or
    `database`, one in three each, on a stream of its own, so no topology, route or hash moved. On a
    gpg contract the server lays the key sealed at `<key path>.gpg`, a `/usr/local/bin/<stem>-vault`
    program whose `strings` include the passphrase (`grep` skips it as a binary), and a root history
    of sealing it. The passphrase is `hv-XXXX-XXXX`, derived per contract under
    `MISSION_KEY_SECRET`. `hireme.ts show` prints the storage and the passphrase. The `gpg` cipher
    moved to `core/crypto/gpgCodec.ts` so the server seals with it. `database` still keeps a plain
    file until slice 2. No migration, no new variable. Evidence: unit tests, the wire-checks
    (`testMissions` 25/25 with a gpg contract, plus `testMissionLeak`, `testMissionFtp`,
    `testMissionMysql`, `testMissionSnmp`, `testMissionPay`, pinned to plain-file contracts), and
    the mutation gate. The browser run waits for the epic's close-out.
44. ✅ **Where a contract keeps its key: in its database (v0.448.0, PR #759, merged 2026-11-09).**
    Slice 2 of two; as-built: "Where the key is stored"
    in [`missions-architecture.md`](./missions-architecture.md). A database contract lays no key
    file: the key is the `portal` row of an `api_keys` table in the datadir, beside three keys to
    other services. On every route the key box runs `mysqld` behind a `:3306` forward with a
    crackable application login and a shut database root, so the key is reached from outside as a
    database user; the route still roots the box, and a root reads the key out of `data.json`. The
    datadir is laid once with every table the contract adds (`settings` and `api_keys` on the mysql
    route). `show` prints `Storage:  database, table api_keys`. No migration, no new variable.
    Evidence: unit tests, `testMissionMysql` 47/47 (a database contract on the mysql route and one
    on the hydra route, worked from the player's own box), `testMissions` 25/25, and the mutation
    gate. The bundle sits 5 B under its ceiling. **Close-out (2026-11-09, v0.448.0):** one browser
    run on a fresh player on TRAIN-STATION-FREE, every job worked from the player's own box and
    paid once. A gpg job on the msfconsole route: root, `ls /usr/local/bin` showed the lone
    `<stem>-vault`, `cat ~/.bash_history` the seal and the `rm`, `strings` the passphrase on a line
    of its own, `gpg -d` the key; mailed again it answered "That job is already closed." A database
    job on the mysql route: `nmap` showed `3306`, `hydra <address> mysql` found the application
    login and never the database root, one datadir held `settings` and `api_keys`, the `portal`
    row was the key, paid with no `ssh`. A database job on the msfconsole route: the same from
    outside, then root by the route read the key out of `data.json`, with no key file on the box.
    No defect. The key box ships without `gpg`, so a root there runs `apt install gpg` first; that
    is left as the player's to find. The plan was retired on close-out.
45. ✅ **Decoy doors on a contract's network (v0.449.0, PR #760, merged 2026-11-09).** One slice;
    as-built: "Decoys" in [`missions-architecture.md`](./missions-architecture.md). A scan used to
    tell the route; now every gateway forwards 3 or 4 ports, decoys (`ssh`, `web`, `ftp`, `mysql`,
    `snmp`) filling the gap above the real forwards, so neither the count nor the kinds say which
    door is the way in. A decoy is the real door's generated build minus the server's lay-in: it
    lets a player in as far as the real door would, onto nothing. An snmp decoy's read-write
    community stays shut, so no decoy hands out a root-free way to shut `:2222`. Drawn on a stream
    of their own, so no contract's route, hashes, key, storage or pay moved; accepted contracts
    only gained doors. `show` tags each decoy. Evidence: unit tests (10,320), wire-checks
    `testMissionDecoys` 15/15 and the eight existing mission checks 195/195, mutation 64/64
    killed. The main-chunk ceiling rose to 298,875 B. **Close-out (2026-11-09, v0.449.0):** one
    browser run on a fresh player on JARROW-CHEMISTS, contract 410091 staged with `hireme.ts
    accept`: the msfconsole route behind mysql, ftp and snmp decoys. `nmap` showed `22`, `80`,
    `3306`, `21` and `161`. ftp: `anonymous` landed, `pub` empty. snmp: `public` timed out,
    `monitor` walked read-only with `netops@corp.local`, `hydra <address> snmp` found nothing.
    mysql: `hydra` found the application account, the tables held no `settings` and no
    `api_keys`. Then `msfconsole <address> 80` rooted the key box, `cat` read the key, and the
    mailed key paid the contract's §700 once. No defect. The plan was retired on close-out.
46. ✅ **A contract whose key box sits behind a front box (v0.450.0–v0.452.0, PRs #761–#764,
    merged 2026-11-09 to 2026-11-10).** Four slices; as-built: "Two hops" in
    [`missions-architecture.md`](./missions-architecture.md). One contract in three, drawn from
    its number, is two-hop: the gateway forwards only to a front box (`<stem>-web`) with a route of
    its own, and the key box has no forward. The player roots the front box, installs tools there,
    scans the LAN and works the key box's route from the hop on its own ports. The key box runs 2 or
    3 service doors besides `22`, inside decoys filling the gap above its real ones. The board names
    the job `retrieve an internal access key` and pays 2,000–4,000 JSC; the briefing says only that
    the key is on a machine inside their network. Slice 1 was a pure refactor (the key box became one
    record); no single-hop contract's shape or terms moved. Evidence: unit tests (10,390),
    `testMissionTwoHop` 64/64, `testMissionBoard` 21/21, `testMissionPay` 17/17 and every other
    mission wire-check green, mutation 303/313, 36/39 and 29/29 over the three behavior slices. The
    survivors left open were guards that throw either way, mutants with the same effect as another,
    a seed only an offline comparison would notice, and mutants hidden by fixtures built at module
    load. The main-chunk ceiling rose to
    299,475 B. **Close-out (2026-11-10, v0.452.0):** one browser run on a fresh player on
    LIBRARY-PATRON. The first board read offered a two-hop job beside two single-hop ones; the
    board was turned over by back-dating until a two-hop offer with an inside decoy came up,
    contract 6920654 (hydra in front, the ftp route on the key box, database storage, a web decoy),
    accepted with `curl -d`. Its briefing carried the "inside" line, a public scan showed only the
    front box's forwards, `ssh -p 2222` rooted `northgate-web`, `nmap -sV 192.168.211.1-254` there
    found `northgate-files`, `gobuster` found only the decoy's stock page, anonymous `ftp` leaked
    the key box's word, `ssh root@192.168.211.99` read the key out of `data.json`, and the mailed
    key paid §2,700 once. No defect. The plan was retired on close-out.
47. ✅ **Tamper jobs: a record changed or erased (v0.454.0–v0.457.0, PRs #766–#769, merged
    2026-11-11).** Four slices; as-built: "Tamper jobs" in
    [`missions-architecture.md`](./missions-architecture.md). Half the contracts, drawn from the
    number, are tamper jobs: the client wants one record changed or erased, and pays when its
    records box reads right. The proof is the network's state, not a key: the client reads the box
    on every mail, and a careless `UPDATE` or `DELETE` with no `WHERE` costs the job until it is
    undone. Each job draws one of eight settings (school, police, payroll, dmv, tournament,
    admissions, club, registry), each with a target table and two neighbour tables. Half keep them
    in the box's database, half in root-only CSVs that the route's root edits in `nano`. The board
    reads `alter a police record` or `erase an admissions record` at 1,000–2,500 JSC, or
    2,500–5,000 on two-hop. The briefing names who and what, never a table, file, box or path.
    Key contracts are unchanged. Evidence: unit tests (10,630), `testMissionTamper` 38/38 and every
    other mission and hireme wire-check green, mutation over the four slices 330/337, 237/244,
    111/114 and 1,182/1,207. The survivors left open were unreachable guards and fallbacks, a `<`
    against `<=` on a float draw, CSV edges only an empty value or a bare `"` would reach, and
    Payroll's never-drawn erase words. The main-chunk ceiling rose to 299,575 B. **Close-out
    (2026-11-11, v0.457.0):** one browser run on a fresh player on LINKSYS-1D41, the board turned
    over by back-dating for each job. A club erase kept in a database took an `UPDATE` with no
    `WHERE` (20 of 32 rows changed) and got "Our records don't look right. No change, no money.",
    then was dropped. A university change in a database, accepted through the lynx form, took the
    right `UPDATE … WHERE` and paid §1,350. A motor registry erase in files showed no `:3306`,
    rooted over `:2222`, held three CSVs in `/srv/halden/records/`, lost its target line in `nano`
    and paid §1,550. No defect. The plan was retired on close-out.
48. ✅ **Sabotage jobs: a machine taken down (v0.458.0–v0.459.0, PRs #770–#771, merged
    2026-11-12).** Two slices; as-built: "Sabotage jobs" in
    [`missions-architecture.md`](./missions-architecture.md). A third of the contracts, drawn from
    the number, are sabotage jobs: the client wants one machine taken down for good, and pays when
    it no longer boots. The target stands in the key box's slot with nothing in it, and a root's
    `rm /boot/vmlinuz` or `rm /boot/initrd.img` takes it down with no reboot, whoever made the
    brick. Each job draws one of seven machines (CCTV recorder, backup server, monitoring station,
    build server, licence server, door-access controller, billing server), which names the box
    `<stem>-nvr`, `-backup`, `-mon`, `-ci`, `-lic`, `-access` or `-billing` and gives the briefing
    three or four reasons of its own. No machine lays files or runs services of its own. The board
    reads `take down a backup server` at a key job's pay, 500–2,000 JSC or 2,000–4,000 on two-hop.
    The briefing names the machine, never the box, its address or a path. Bricking the front box
    of a two-hop job leaves the target out of reach for good. Evidence: unit tests (10,672),
    `testMissionSabotage` 26/26 and every other mission and hireme wire-check green, mutation 225
    killed and 2 timed out of 232 (slice 1; the five survivors equivalents or lines the slice did
    not touch) and 58/58 (slice 2). The main-chunk ceiling rose to 300,575 B. **Close-out (2026-11-12, v0.459.0):** one
    browser run on a fresh player on THE-REILLYS, the board turned over by back-dating. A
    single-hop licence server answered "Their machine is still up. No outage, no money." to a mail
    sent before anything was done, then rooted over `:2222` as `northgate-lic`, lost
    `/boot/vmlinuz` and paid §900. A two-hop CCTV recorder was reached through `draycott-web`, found
    as `draycott-nvr` by a sweep of the inside network, bricked the same way and paid §3,950. No
    defect. Announced on valleynews.io `/dev` (story 20). The plan was retired on close-out.
49. ✅ **File jobs: mail carries a file, and a contract that asks for one (v0.460.0–v0.462.0, PRs
    #772–#774, merged 2026-11-15).** Three slices; as-built: "Attachments" in
    [`email-architecture.md`](./email-architecture.md) and "File jobs" in
    [`missions-architecture.md`](./missions-architecture.md). Mail carries one attachment of at
    most 8,000 characters, for every address: `mail send` and `mail reply` take `-A <file>`, read
    from the box the shell stands on as the current user. `mail read` ends with
    `[attachment: <name>, <size> bytes]`, and `mail save <n> [path]` writes it onto the current
    box. emailit.io's root view shows it as a MIME part. A quarter of the contracts are now file
    jobs, carved from the gaps the other three kinds left, so no number changed between older
    kinds. The client wants one file from the key box's slot, laid root-only from
    `MISSION_KEY_SECRET`, and compares the attachment's bytes, whatever its name. The file is one of
    six items: a prototype render, a site photo, a signed contract, a firmware image, a customer
    export or a key ring. Each has its own name pattern, two system directories, keepers and four
    pitches. The jpegs and the pdf come from `renderDocument`, so `strings` gives up their Exif or
    Info; the rest are a header and noise. No item sits in a user's home, where its owner could
    remove the parent without root. The board reads `retrieve a signed contract` at a key job's
    pay. Evidence: unit tests (10,802), `testMailAttach` 12/12 and `testMissionFile` 10/10 (a
    signed contract's line breaks carried byte for byte) and every other mission and mail
    wire-check green, mutation 358/367, 228/234 and 222/228 then 191/191. The survivors left open
    were equivalents (type-narrowing checks, a spread sending the same JSON), float-boundary `<`
    against `<=` and an unreachable state check. The main-chunk ceiling
    rose to 301,275 B. **Close-out (2026-11-16, v0.462.0):** one browser run on a fresh player on
    TOWN-HALL-WIFI in Hollowmere, the board turned over by a script. A single-hop prototype render
    was rooted through `msfconsole`, found with `find / ss1-render-approved.jpg` in `/srv/design`
    (root-only, 1,022 bytes, `strings` naming Blender, Cycles and the designer), mailed home from
    the target with `-A`, saved with `mail save`, and sent to the client with `mail reply -A`,
    which paid §1,100. No defect. The plan was retired on close-out.
50. ✅ **Backdoor jobs: a contract that asks for a listener left on a machine (v0.464.0, PR #775,
    merged 2026-11-16).** One slice; as-built: "Backdoor jobs" in
    [`missions-architecture.md`](./missions-architecture.md). A fifth of the contracts are now
    backdoor jobs. Each older kind gave up a twentieth of the kind draw at one edge, so no number
    changed between older kinds and every number that kept its kind kept its shape, terms and LAN.
    The target is the key box's slot, named by one of sabotage's seven machines (a hostname never
    says which of the two jobs a box is), with three backdoor pitches of its own. The port is one of
    eight classic listener ports no catalog service defaults to. The target ships without netcat.
    The client reads the target on every mail and pays the key job's pay once a listener, anyone's,
    holds the port named. Every miss, a bricked target and a front-box listener included, gets
    "Nothing is listening on port N." Alongside: `sabotageRoles.ts` became `targetRoles.ts`, and
    findit's generated-web ceiling rose to 1,500 ms (idle runs at 393 publishers took
    692–1,073 ms). Evidence: unit tests (10,835), `testMissionBackdoor` 13/13 and every other
    mission and mail wire-check green, mutation 170/180 on the changed lines. Of the survivors, a
    backdoor target's storage gained a test (14/14 on the re-run), and 8 boundary comparisons are
    equivalent: no 24-bit contract draws exactly ¼ or ¾, and the other boundaries are not k/2^32.
    The main-chunk ceiling rose to 301,975 B. **Close-out (2026-11-16, v0.464.0):** one browser
    run on a fresh player on FLAT-4B in Kingsford, the board turned over by a script. A single-hop
    CCTV recorder was mailed first and told nothing was listening on 4444. It was then rooted
    over `:2222` as `ferro-nvr`, where `nc` answered `command not found. Install with: apt install
    netcat`. After `apt install netcat` and `nc -l 4444`, `/var/run/nc-4444.pid` sat beside the
    box's own daemons, and the mail paid §1,200; a later mail was told the job was closed. A two-hop
    door-access controller was reached through `sternco-web`, found as `sternco-access` by a sweep
    of the inside network, given a listener on 1337 the same way, and paid §2,100. No defect.
    Announced on valleynews.io `/dev` (story 21). The plan was retired on close-out.
51. ✅ **Infiltrate jobs: a contract that asks for a file slipped onto a machine (v0.465.0–v0.466.0,
    PRs #777 and #778, merged 2026-11-16 and 2026-11-17).** Two slices; as-built: "Infiltrate jobs"
    in [`missions-architecture.md`](./missions-architecture.md). A sixth of the contracts are now
    infiltrate jobs: each older kind gave up a thirtieth of the kind draw at one edge, so no number
    changed between older kinds. The target is the file job's (`<stem>-files`, the key box's slot)
    holding the company's own copy of the item at a path, root-only. The briefing carries the
    client's copy as an attachment, a new pair of `hireme_accept` arguments
    (`20261116000000_hireme_accept_attachment.sql`, on jshack-dev and jshack-prod), and an accept
    with the mission secret unset fails whole. The client reads the target on every mail and pays
    the key job's pay once its file, anyone's placing, is at the path byte for byte; every miss, a
    bricked target and the front box included, gets "Our file is not at <path>. No file in place,
    no money." Slice 1 shipped the firmware image; slice 2 drew one of seven items (the file job's
    six and a **boot script**, the virus the owner asked for: the company's SysV init script with one
    line more that runs the client's program, story only), with 28 infiltrate pitches. Evidence:
    unit tests (10,869, then 10,882), `testMissionInfiltrate` 15/15 then 21/21 and every other
    mission and mail wire-check green; mutation 334 killed / 9 survived / 2 no coverage on slice 1
    (the focused rerun left 2 equivalents), 118/118 killed on slice 2 after the boot script's text
    was pinned; 11,859 contracts byte-identical to `main` outside the infiltrate item.
    **Close-out (2026-11-17, v0.466.0):** one browser run on a fresh player on COURTHOUSE-WIFI in
    Kingsford, the board turned over by a script. A single-hop boot script (`infiltrate a boot
    script`, §1,700) was mailed first and told "Our file is not at /etc/rc.d/init.d/backup-sync";
    `mail save` wrote the 429-byte script with the client's extra line, `scp -p 2222` carried it
    over the company's own, and the next mail paid §1,700. A two-hop signed contract (§3,450) was
    carried to `/root` on `lumen-web` over `:2222`, then from there by `scp` to the inside target's
    LAN address, and paid. No defect. Announced on valleynews.io `/dev` (story 22). The plan was
    retired on close-out.
52. ✅ **Portforward jobs: a contract that asks for a port forwarded into a machine (v0.467.0–v0.468.0,
    PRs #780 and #781, both merged 2026-11-17).** Two slices; as-built: "Portforward jobs" in
    [`missions-architecture.md`](./missions-architecture.md). A seventh of the contracts are now
    portforward jobs, the first won on the router alone: each older kind gave up a forty-second of
    the kind draw at one edge, so no number changed between older kinds. The target takes the key
    box's slot, sealed and routeless, as one of four machines (a customer database on mysql, a cache
    server on redis, a staff intranet on the web, a development server on ssh), and the router
    forwards only decoys onto it, never of the kind it runs. The briefing names the machine, the
    public port and the inside port, never the router or an address. The client reads the router on
    every mail (`machineServing` over the replayed, bootable router) and pays the single-hop key
    job's pay once the public port reaches the machine on its port, anyone's forward counting; every
    miss, a bricked router included, gets "Port <p> doesn't reach their <machine>. No way in, no
    money." Slice 1 shipped the hydra router route (a crackable admin on the router's own `:22`);
    slice 2 drew the router's route half and half, the other half **msfconsole**: the admin shut and
    the firmware pinned to the vendor's newest critical-or-high release that lands a root shell by
    the route day, the vendor drawn from the four that have one (cisco, openwrt, pfsense, ubiquiti).
    Found in slice 2 and accepted by the owner: a router holds only root, so its own sshd hole lands
    whatever it grants on root, and about one portforward router in three also falls to
    `msfconsole` through sshd; it only adds a way in. Evidence: unit tests (10,945, then 10,949),
    `testMissionPortforward` 15/15 then 19/19 and every other mission and hireme wire-check green;
    mutation on both slices' changed lines, slice 2 at 52 killed / 3 equivalent survivors / 1 no
    coverage.
    **Close-out (2026-11-17, v0.468.0):** one browser run on a fresh player on TOWN-HALL-WIFI in
    Hollowmere, the board turned over by a script. A hydra-route development server
    (`open a way into a development server`, §650) was mailed first and told "Port 2022 doesn't
    reach their development server"; `hydra` on the router's `:22` found its admin, `ssh` landed
    root, `apt install nmap` and a sweep there found `ardent-dev`, `nano` added
    `forward 2022 to 192.168.211.156:22` to `rules.v4`, a scan from home showed `2022/tcp ssh` and
    `ssh -p 2022` reached the machine's own sealed login, and the next mail paid §650. An msfconsole-route
    customer database on a cisco router (§1,400): `msfconsole <address> 22` landed a full root
    shell through a `high` firmware hole, the same sweep and `nano` forward `13306` to
    `brightmoor-db:3306`, `13306/tcp mysql` showed from home, and the mail paid §1,400. No defect.
    Announced on valleynews.io `/dev` (story 23). The plan was retired on close-out.
53. ✅ **Four black-hat kinds: a root login stolen, a file destroyed, a table wiped, and a two-step
    chain (v0.471.0–v0.475.0, PRs #785–#789, merged 2026-11-18 to 2026-11-20).** Five stories;
    as-built: "Four black-hat kinds" in [`missions-architecture.md`](./missions-architecture.md).
    Each kind took an equal share of the kind draw from the older ones, so every kind is now an
    eleventh and no number changed between older kinds. A **credential** job pays for root's
    password on a named machine, read from the first `password:` line and tested against the
    target's `/etc/passwd` as it stands, so a password set with `passwd` pays too. A **destroy**
    job names one of the file job's six items and pays once its path no longer holds the laid bytes.
    A **wipe** job describes one of the eight tamper settings' main tables without naming it and
    pays once it is empty and the two beside it read exactly as generated; `DROP` is refused and
    database root stays shut. A **chain** job is always two-hop and pays 4,000–7,000: a listener on
    the front box on a named port, then a last step on the machine behind it, an even draw between
    a takedown, a destroy and a wipe, each checked by its own kind's rule (`stepMiss`). The client
    reads the listener first, so a missing one answers whatever the last step's state. Credential,
    destroy and wipe are two-hop on one contract in three. Evidence: unit tests (11,188 at
    v0.475.0), the wire-checks `testMissionCredential` 14/14, `testMissionDestroy` 14/14,
    `testMissionWipe` 25/25 and `testMissionChain` 17/17, and every other mission and hireme
    wire-check green; mutation on each story's changed lines, survivors killed or argued
    equivalent.
    **Close-out (2026-11-20, v0.475.0):** one browser run on a fresh player on LORIMERS-TEA-ROOM,
    the board turned over by a script until each new chain ending came up; each earlier kind had
    its own run when it shipped. A destroy ending (§6,100): the listener reply before anything, the
    destroy miss with only `nc -l 5555` on the edge, then the photo found and removed on
    `sternco-files` over the LAN, and paid. A wipe ending kept in a database (§5,300): `DROP`
    denied to the application account, the listener reply with one row deleted, the wipe miss with
    the listener left, then `DELETE FROM scores` from the edge box, and paid. A later mail on each
    was told the job is closed. No defect. Announced on valleynews.io `/dev` (story 24). The plan
    was retired on close-out.
54. ✅ **llms.txt keeps up with the game (v0.476.0, PR #790, merged 2026-11-20).** One slice.
    `public/llms.txt` stays hand-written; it no longer says there are no missions, hints that some
    people pay JSC for work without naming a site, says `help` lists every command installed or
    not, and describes interactive prompts. Two pages beside it are generated on every dev and
    build run by `scripts/llms.ts` from the command registry (`core/commands/commandReference.ts`,
    reusing `help`'s and `man`'s formatters) and are git-ignored: `/llms/commands.md`, the `help`
    listing and every `man` page, and `/llms-full.txt`, llms.txt followed by that page. Every
    registry command is published, since in-game `help` already lists them all. Evidence: unit
    tests (11,195), `npm run build` with `checkSecrets` over the new pages, mutation 21 killed / 1
    survivor (the intro sentence's wording), and both pages served 200 from the Vercel preview. A
    way to play without a browser was left for a grill of its own (`backlog.md`). The plan was
    retired on close-out.
55. ✅ **`cp` and `mv` (v0.477.0, PR #791, merged 2026-11-20).** One slice. `cp [-r|-R]` and `mv`
    act on the box the shell stands on, through the existing `PatchApi` (no `api/` change). A copy
    is a new file the copier made, on the tier defaults (decided over carrying the source's
    permissions, which in the tier model would leave a guest unable to edit their own copy of a
    root-writable file); an overwrite keeps the file's owner and permissions. `mv` is a rename:
    write on both parents, no read on the moved files, the tree written parents first and the
    source removed last. `cp -r` refuses a directory the shell cannot list, since `stat` ignores
    tier and the walk would print every name inside it. Shared operand handling is
    `core/commands/fileOperands.ts`; both ship as `/bin/cp` and `/bin/mv`, which moved every
    landmark fingerprint by exactly those two files. Tests run through the real `createPatchApi`
    and `applyPatches` (`src/test/factories/patchedBox.ts`). Evidence: unit tests (11,258), mutation
    338 killed / 59 survived (`man` prose, registry metadata and equivalents), a browser run whose
    copies and moves held across two reloads, and a Vercel preview that first failed
    `checkBudgets` (+1,968 B) and passed once the bundle ceiling was raised. The `mv` owner label
    is in `backlog.md`. The plan was retired on close-out.
56. ✅ **Cleanup jobs, the first white-hat contract (v0.479.0, PR #801, merged 2026-11-22).** One
    slice; as-built: "Cleanup jobs" in [`missions-architecture.md`](./missions-architecture.md).
    The white-hat grill (`plans/white-hat-jobs.md`) brings defender work back as seven kinds, each
    its own story, on rules they share: the client hands over a root login per machine in the
    briefing, white-hat work joins hireme's kind draw at about three fifths of black-hat pay, the
    same ten clients post it as a middleman for a customer, and a client never pays for a machine
    that no longer boots. Cleanup is the backdoor job's mirror and a twelfth of the contracts: an
    intruder's listener runs under the machine's own service account, and its implant, one of 24
    (four of them compiled), sits among ordinary scripts in one of seven places under `/etc`,
    dot-named in a cron directory half the time. The server lays it from `MISSION_KEY_SECRET`, so
    the bundle can't say where it is. The client pays once nothing answers on the briefed port and
    the implant's bytes are gone. The login words are a new list, `WHITE_HAT_PASSWORDS` in
    `JSHACK_SECRETS`, whose words no other door holds; the bundle has only their hashes. Adding
    the list to Production before the merge broke `main`'s production builds until #801 merged,
    since `encode` refuses a list it does not know. Evidence: unit tests (11,409),
    `testMissionCleanup` 16/16 and every other mission and hireme wire-check green except
    `testMissions.ts` (2 of 25 failing on `main` too since v0.477.4); mutation in five scoped runs,
    596 killed / 324 survived after seven new tests, the rest implant and script wording or
    equivalent; the bundle ceiling raised 1,500 B for 1,493 B of growth.
    **Close-out (2026-11-22, v0.479.0):** one browser run on a fresh player on LIBRARY-PUBLIC in
    Oakhurst, the board turned over by a script. A single-hop build server (§300): told something
    still answers before anything, `ps` and `kill` on the `jenkins` listener, `grep -r 1337 /etc`
    to a systemd unit among three decoys, told it is still on the machine while the unit stayed,
    then `rm` and paid. A two-hop billing server (§1,350): both logins from the briefing, the
    implant a dot-named cron file `ls` missed and `ls -la` showed, and paid. A later mail on each
    was told the job is closed. No defect. The white-hat plan stays in flight for the six kinds
    still to come.
57. ✅ **Close-the-door jobs, the second white-hat contract (v0.480.0, PR #802, merged
    2026-11-23).** One slice; as-built: "Close-the-door jobs" in
    [`missions-architecture.md`](./missions-architecture.md). The portforward job's mirror and a
    thirteenth of the contracts (`KIND_CUTS` moved to 360,360ths): someone laid a forward on a
    customer's router that makes one of the portforward job's four machines answer from outside,
    at a drawn place among the forwards the customer keeps. The briefing names the machine, never
    the port, and hands over root on the router from `WHITE_HAT_HASHES`. The client reads the
    router on every mail and pays once no forward reaches the machine's service and every kept
    forward still reaches where it did; a router `deny` stops no forward, so it is still open,
    and a kept forward broken with it is the collateral miss. The full suite caught one bug: the
    topology draw still gave close-the-door contracts a front box, so they are now single-hop as
    portforward jobs are. Evidence: unit tests (11,449), `testMissionCloseDoor` 19/19 and every
    other mission, hireme and wallet wire-check green except `testMissions.ts` (2 of 25 failing,
    as on `main`); mutation on the changed lines 388 of 406 killed plus one timeout, fifteen
    survivors killed by new tests, one refactored away, two equivalent; the bundle ceiling raised
    600 B for 587 B of growth.
    **Close-out (2026-11-23, v0.480.0):** one browser run on a fresh player on STONEBRIDGE-CAFE,
    the board turned over by a script. A development server (§950), the rogue `forward 2022` last
    of three lines on the router: told it is still open before anything, then the rogue line and
    the kept `forward 21` removed together and told "That's not all you closed.", then
    `forward 21` put back and paid; a later mail was told the job is closed. No defect.
    Announced on valleynews.io `/dev` (story 26). The white-hat plan stays in flight for the
    five kinds still to come.
58. ✅ **Lock-them-out jobs, the third white-hat contract (v0.481.0, PR #803, merged
    2026-11-23).** One slice; as-built: "Lock-them-out jobs" in
    [`missions-architecture.md`](./missions-architecture.md). The credential job's mirror and a
    fourteenth of the contracts (each older kind gave up 1,980 of the 360,360ths at the top of its
    largest piece): someone outside holds root's password on one of the credential job's seven
    machines and has added a uid-0 account with it, under one of eight system-looking names, at a
    drawn place among the customer's rows. The briefing hands over root with that leaked word and
    never mentions the account. The client reads the target's `/etc/passwd` on every mail, rows
    matched by name, and pays once root takes neither the leaked word nor an empty one, every row
    is one of the customer's own once each, and each reads as laid but root's hash; `passwd root`
    alone is still open, and a spoiled customer row is the collateral miss. `cleanupShape` became
    `handedOverShape`, shared by both kinds. Also fixed: a cleanup target's staff user could share
    the service account's name (`backup` on a backup server), leaving two rows with one name; it
    is now drawn again. Evidence: unit tests (11,501), `testMissionLockout` 20/20 and every other
    mission, hireme and wallet wire-check green except `testMissions.ts` (2 of 25 failing, as on
    `main`); mutation on the changed lines 100% on five modules, two survivors in the client check
    closed by reusing `passwdFields` and two new tests, nine static mutants Stryker never ran
    checked by hand (eight killed, one not run), one equivalent; the bundle ceiling raised 1,000 B
    for 914 B of growth.
    **Close-out (2026-11-23, v0.481.0):** one browser run on a fresh player in Ridgemont on
    BARN-CONVERSION, the board turned over by a script. A billing server (§450), `ntpd` with uid 0
    last of five rows: told it is still open before anything and again after `passwd root` alone,
    the leaked word still opening a root shell as `ntpd`; with that row removed in `nano` it paid,
    the leaked word was refused as root, and a later mail was told the job is closed. No defect.
    Announced on valleynews.io `/dev` (story 27). The white-hat plan stays in flight for the four
    kinds still to come.
59. ✅ **Patch-it jobs, the fourth white-hat contract (v0.482.0, PR #804, merged 2026-11-24).**
    One slice; as-built: "Patch-it jobs" in [`missions-architecture.md`](./missions-architecture.md).
    A fifteenth of the contracts (each older kind gave up 1,716 of the 360,360ths at the top of its
    largest piece): one of the credential job's seven machines runs `nginx`, `redis`, `mysql` or
    `vsftpd` on its newest `critical` release by the route day, every other package on a safe one,
    and on a single hop the router forwards the hole's port. The briefing hands over root and asks
    to move only what has to move, never naming the package, port, release or tool. The client
    reads the target's `/var/lib/dpkg/status` on every mail and pays once the hole's package sits
    on a later release than the one laid; a downgrade, a missing row or a stopped service is still
    open, and any other laid package moved or removed is the collateral miss, so a bare
    `apt upgrade` does not pay. The hole is drawn on a stream of its own, `mission-patch-hole-<n>`,
    where the plan had it after the machine. A running service behind shut stores is now one
    helper, `shutStores`, shared with the portforward job's target. Evidence: unit tests (11,566),
    `testMissionPatch` 14/14 and every other mission, hireme and wallet wire-check green except
    `testMissions.ts` (2 of 25 failing, as on `main`); the key-offer retry in `testMissionPay` and
    `testMissionContracts` widened from 10 rounds to 40 now that a key job is one offer in fifteen;
    mutation on the changed lines 279 killed, 5 equivalent (98.2%); the bundle ceiling raised 900 B
    for 932 B of growth.
    **Close-out (2026-11-24, v0.482.0):** one browser run on a fresh player in Kingsford on
    TRIDENT-ELECTRONICS, the board turned over by a script. A licence server (§800) holed on
    `redis 7.2.5`, the only `critical` row of thirteen in `apt list --upgradable`: told it is still
    open before anything; a bare `apt upgrade` moved eleven packages and drew the collateral miss;
    with the other ten put back by `apt install <package>=<version>` it paid, and a later mail was
    told the job is closed. No defect. Announced on valleynews.io `/dev` (story 28). The white-hat
    plan stays in flight for the three kinds still to come.
60. ✅ **Restore-the-record jobs, the fifth white-hat contract (v0.483.0, PR #805, merged
    2026-11-25).** One slice; as-built: "Restore-the-record jobs" in
    [`missions-architecture.md`](./missions-architecture.md). A sixteenth of the contracts (each
    older kind gave up 3,003 of 720,720 at the top of its largest piece; the 360,360ths do not
    split into sixteenths, so the draw doubled): a tamper job's records with one value changed by
    an intruder, and a root-only backup from before it under `/var/backups`, a dump on database
    storage or a copy of the CSVs on file storage, missing the target table's one to three newest
    rows. The briefing hands over root, and on database storage a white-hat database login used as
    `mysql localhost <account>` from the target, and never names the person, value, table or path.
    The client reads only the target table and pays once it reads exactly as generated, the
    restored value trimmed; the change still there or no records is still changed, and any other
    row touched, gone or added is the collateral miss, so copying the backup over the live table
    does not pay. Evidence: unit tests (11,624), `testMissionRestore` 16/16, `testMissionBoard`
    22/22, `testMissionTamper` 38/38 and `testMissionWipe` 25/25; mutation on the changed lines
    380 killed and 52 survived of 440 (86.4%), nine real survivors killed by new tests and two dead
    branches removed, the rest equivalent; the bundle ceiling raised 200 B for 191 B of growth.
    **Close-out (2026-11-25, v0.483.0):** one browser run on a fresh player on BRAMBLE-HOUSE, the
    board turned over by a script (round 16). A school record on database storage (§1,200): told it
    still holds the change before anything; the dump's `INSERT` and a `SELECT … WHERE` found the
    grade changed C to A; set back with a neighbour changed too drew the collateral miss; with the
    neighbour put back it paid, and a later mail was told the job is closed. No defect; three rough
    edges went to `backlog.md` under "missions — deferred". Announced on valleynews.io `/dev`
    (story 29). The white-hat plan stays in flight for the two kinds still to come.
61. ✅ **Forensics jobs, the sixth white-hat contract (v0.484.0, PR #806, merged 2026-11-26).**
    One slice; as-built: "Forensics jobs" in [`missions-architecture.md`](./missions-architecture.md).
    A seventeenth of the contracts (each older kind gave up 45,045 of 12,252,240 at the top of its
    largest piece): someone broke into one of the customer's machines, and the client pays for the
    handle they go by and the address they came in from. The trail lies in `/var/log/auth.log.1`,
    since a laid live log is replaced by the contractor's own login: 3–5 days ending at the
    offer's `posted_at`, scanners and daytime staff around one address that fails and then gets in
    between 01:00 and 04:00, on two hops through the edge machine onto the inside one. A root-only
    calling card on the target names the handle, and sometimes a drop host. Every draw is on
    streams under `MISSION_KEY_SECRET` (`secretDraws.ts`, shared with cleanup), so the bundle
    cannot name the intruder; the doors read `posted_at` to lay the trail. The answer is the draw,
    so a removed card or a cleared log changes nothing that pays. Evidence: unit tests (11,693),
    `testMissionForensics` 18/18 and the other mission, hireme and wallet wire-checks green but two
    that fail the same on `main` (below); mutation on the changed lines with every survivor in seven
    modules killed and 17 in the three new ones killed by new tests, the rest flavour text,
    equivalent or unreachable; the bundle ceiling raised 800 B for 825 B of growth.
    **Close-out (2026-11-26, v0.484.0):** two browser runs, each a fresh player, the board turned
    over by a script. A single-hop CCTV recorder (§800): the wallet alone and a scanner's address
    each got the miss; with the card removed, the handle and the origin paid, then the job was
    closed. A two-hop licence server (§2,350): the inside log showed only the edge machine, and its
    night login led to the intruder's window on the edge; the edge's address and the card's drop
    host each got the miss, and the right lines, padded, paid once. No defect; two rough edges went
    to `backlog.md` under "missions — deferred". Announced on valleynews.io `/dev` (story 30). The
    white-hat plan stays in flight for the one kind still to come.
    **Pick up here (2026-11-26):** the last white-hat kind, incident response, which starts with
    its own grill on top of the shared decisions in `plans/white-hat-jobs.md`. Also open, all
    failing the same on `main`: `scripts/testMissions.ts` (23/25) still expects root-only files in
    full where v0.477.4 serves other users empty stubs; `scripts/testMissionPatch.ts` (8/14) moved
    nginx forward and read the same release back (1.28.7 to 1.28.7), diagnosed and fixed
    2026-12-02: nginx's newest release was waiting for its fix that day, so apt moved nothing, and
    the script now takes only jobs apt can move today; and the world build-time budgets in
    `checkBudgets` fail on a loaded machine, so re-measure them idle before trusting a FAIL.
62. ✅ **Incident-response jobs, the seventh and last white-hat contract (v0.485.0–v0.486.0, PRs
    #807–#808, merged 2026-12-02). The white-hat work is complete.** Two slices; as-built:
    "Incident-response jobs" in [`missions-architecture.md`](./missions-architecture.md). An
    eighteenth of the contracts (each older kind gave up 40,040 of 12,252,240 at the top of its
    largest piece), always two-hop, §2,400–4,200: someone came in through the edge machine and did
    damage on the one inside, and the client pays for both put right. The way in is root's leaked
    password, a hole in nginx or a hole in redis, drawn under `MISSION_KEY_SECRET`; every edge is
    laid the same, so only its rotated logs say which, and fixing anything else is the collateral
    miss. The damage inside is a cleanup, lock-them-out or restore-the-record target, each borrowed
    whole. Evidence: 11,780 unit tests; `testMissionIncident` 38/38 and the other mission, hireme and
    wallet wire-checks green but `testMissions` (23/25, as on `main`); a sweep of 6,000 numbers with
    every other kind identical and no incident job's edge, way in, client or pay moved; mutation on
    the second slice's changed lines 148 killed and 3 survived (98%), all unreachable guards; the
    bundle ceiling raised 200 B for the first slice and left 19 B of room.
    **Close-out (2026-12-02, v0.486.0):** three browser runs on one fresh player, the board turned
    over by a script: redis with a lock-them-out ending through a wrong fix and a collateral miss,
    nginx with a restore ending (its `apt` fix a day away, so the manifest was edited by hand), and
    a leaked password with a cleanup ending. §7,800 paid across the three, the last job then closed,
    no defect. Announced on valleynews.io `/dev` (story 31). The white-hat plan is retired.
63. ✅ **Close-out cleanup: `COUNT(*)` and tidier white-hat briefings (v0.487.0, PR #810, merged
    2026-12-05).** The small findings the restore, forensics and incident-response close-outs left.
    A restore briefing (and the incident-response restore ending) no longer says records were added
    since the backup when none were; restore pitches no longer say "someone changed" above the
    briefing's line saying so, nor name their table; forensics pitches say what the customer saw or
    fears and leave asking who to the briefing. The mysql prompt answers `SELECT COUNT(*) FROM <table>
    [WHERE …]` as real MySQL prints it, and any other function in a field list is unsupported rather
    than an unknown column. `scripts/testMissions.ts` asks that a guest is served none of a
    root-only file's bytes, where it had expected no file at all, and passes 25/25. Evidence: unit
    tests (11,323 of 11,331 in one full run, the other 8 timeouts under load that pass alone);
    `testMissions` 25/25, `testMissionRestore` 16/16, `testMissionIncident` 38/38, `testMysqlQuery`
    green; mutation on the changed statement lines 59 killed, 5 survived, all equivalent; the bundle
    ceiling raised 400 B for 208 B of growth. The forensics card sitting alone in its directory stays
    in `backlog.md` by the owner's decision. No browser run: nothing here changes what a box holds.
64. ✅ **Playthrough fixes (v0.488.0–v0.494.0, PRs #811–#817, merged 2026-12-05 to 2026-12-06).**
    Every friction and small inconsistency the 2026-11-20 prod playthrough left (`backlog.md`,
    "Prod playthrough findings"), fixed in seven slices from 28 grilled decisions:
    - **mysql:** bare numbers, double quotes and the comparisons `< <= > >= != <>` (numbers
      compared as numbers); `DELETE` prints one line.
    - **mail:** deletes several numbers and ranges at once, local dates, a fitted sender column, a
      `save` that reports, a new-mail notice about unread mail only. A new file carries no execute
      bit.
    - **hireme boards:** a dropped slot waits 24 hours; the current contract names its job and
      target; no two offers share a target. This slice's migration (`hireme_drop_waits`) reached
      prod before its merge, and jshack-dev on 2026-12-06 once it was unpaused.
    - **world names:** surname possessives (`Norcross'`), router and switch pools, corporate
      databases on contract boxes, and every gateway answering to its scan name. Names were
      re-rolled on prod.
    - **travel:** a leased network is in every scan of its town; rideit.io says where the reader
      stands.
    - **shell wording:** ftp's banner names the box's vsftpd version; a file that is no program
      answers `Exec format error`, searched along `PATH`; `dig @<gateway> axfr` fails the transfer;
      `nmap` sorts ports; plus the msfconsole, hydra, chmod and ftp `help` lines.
    - **lynx and help:** a typed number follows that link; `help` cuts a synopsis to its first
      line and 40 characters.

    Each slice had its mutation gate and wire-checks; the bundle ceiling rose to 315,444 B.
    **Close-out (2026-12-06, v0.494.0):** one browser run on a fresh Ridgemont player covered every
    slice but three criteria (msfconsole fired blind on another player's box, a possessive name in
    a scan, the mode of an ftp `get`), which unit tests and wire-checks hold. It found three small
    things, now in `backlog.md` ("Playthrough-fixes close-out findings"): `cp` drops the execute
    bit, ftp greets after the password, and `dig` stamps UTC. Announced on valleynews.io `/dev`
    (story 32). The plan is retired.

    **The close-out findings ✅ (v0.495.0).** All three fixed in one PR with no plan, being
    small: `cp` keeps its source's permissions as `scp` does (one rule, chosen over carrying the
    execute bit alone); ftp greets before it asks wherever the client has seen the door open; and
    `dig`'s `WHEN:` is in the player's own zone. Client-only, so no wire-check; the bundle ceiling
    rose to 315,624 B. Details in `backlog.md`, "Playthrough-fixes close-out findings".
65. ✅ **ssh keys (v0.496.0–v0.497.0, PRs #819–#820, merged 2026-12-07).** A box remembers a
    player: real key pairs rather than legacy's `~/.ssh_keys`, from the `backlog.md` item "`ssh`
    and `scp` remember a login", grilled into 17 decisions. As built:
    - **A key.** The private half is a random secret in `~/.ssh/id_ed25519`, framed as an OpenSSH
      private key; the public half is `ssh-ed25519 <base64 of md5(secret)> <comment>`, and its
      fingerprint `SHA256:` plus the unpadded base64 of the blob's md5 (a label in the familiar
      shape, not a real SHA-256). `core/sessions/sshKey.ts` holds all of it, shared by client and
      server; the server derives the public half and never stores the secret.
    - **One gate.** `admitToDoor` takes a password or a private key and admits account `U` when
      the key's public half is a line of `U`'s `~/.ssh/authorized_keys` on the box as it stands
      (comment and spacing ignored), at `U`'s tier. The inner-gateway door moved onto it first, so
      every door `ssh` reaches accepts keys: own LAN, public, same LAN, deep layer, own box. A
      password change does not void a key; ftp, hydra and msfconsole are unchanged.
    - **`ssh` and `scp`** offer `~/.ssh/id_ed25519` of the user on the box the shell stands on
      (a hop offers the hop's key), or `-i <file>`; a refused key falls back to the password
      prompt and writes no log line. A key login writes `Accepted publickey for <user> from <ip>:
      ED25519 SHA256:<fingerprint>`.
    - **`ssh-keygen [-f file] [-C comment] [-t ed25519]`** on every box, asking before it
      overwrites. **`ssh-copy-id [-i file] [-p port] user@host`** reads the `.pub`, logs in once by
      password through `scp`'s short-lived session (`commands/transientSession.ts`, moved out of
      `scp.ts`), makes `~/.ssh` when missing (`ScpApi.mkdir`), and writes the line unless it is
      already listed. Both are system utilities beside `ssh`, so every landmark fingerprint moved.
    - **No special rules.** No permission check on a key file, no `known_hosts` prompt: a key is
      loot like any file, a root plants one in any account, and the files and the log line are the
      whole tell. A guardian restore wipes a planted key with the rest.

    Each slice had its mutation gate (key login 327 of 360 killed, `ssh-copy-id` 144 of 175, the
    rest manual text and equivalents) and wire-checks (`testSshKeyLogin` 14/14 across the four
    doors and the copy; the existing door checks stayed green). No migration; the bundle ceiling
    rose to 319,024 B. **Close-out (2026-12-07, v0.497.0):** one browser run with two fresh
    Ridgemont players on SUITE-401. Alice made a key, `ssh-copy-id`'d it to a box's root, then
    `ssh` and `scp` both ways asked nothing, and the box's auth.log held the password and publickey
    lines with her fingerprint. From that box she made its own key and copied it to a second box,
    whose log named the hop as the source. Bob rooted the first box by password, took its
    `id_ed25519` home with `scp`, and `ssh -i` opened the second box with no prompt, the same
    fingerprint logged from his address. A home with no `.ssh` got one, owned by the account.
    Nothing was found. Decisions left out are in `backlog.md` (the shipped "remember a login"
    item). Announced on valleynews.io `/dev` (story 33). The plan is retired.
66. ✅ **Missions recognition (v0.498.0–v0.499.0, PRs #821–#822, merged 2026-12-07).** The first
    missions follow-up: finished jobs earn a contractor standing, which the board reads and
    hireme.io shows, grilled into 13 decisions. As built
    ([`missions-architecture.md`](./missions-architecture.md), "Recognition"):
    - **Standing** belongs to the emailit.io handle and is completed less dropped, counted from
      its `hireme_missions` rows on every read, never stored (`core/hireme/standing.ts`). Ranks:
      **unknown** 0–2, **known** 3–7, **trusted** 8 and up. No floor at 0, since only the rank
      shows. One standing for both hats.
    - **A job's grade** is a pure function of its number (`missionGrade`): 1 a single box, 2 any
      other two-hop job, 3 a chain or incident-response job. `drawCandidates` skips a draw above
      the rank's grade, so an unknown board posts single-box jobs only; posted offers stay when
      the rank moves, and the operator's `post` stays ungated.
    - **The board** shows `Standing: known · 5 contracts completed` above the current contract;
      `hireme_post_offers` answers the two counts (`20261208000000_hireme_standing.sql`).
    - **The roll**, `GET hireme.io/contractors`, linked from the front page: the top 20 at standing
      1 or more, by standing, then completions, then handle, each with its rank; answered by a
      function from `hireme_contractors()` (`20261209000000_hireme_contractors.sql`), so a root's
      file there is never read; each fetch an `access.log` line. No opt-out.

    Both migrations went to dev and prod before their merge, since the merged code reads them.
    Mutation gates: standing 174 of 180 killed (every mutant on a changed line); the roll 45 of
    47, then one survivor killed by a tighter test, the last an equivalent closing tag.
    Wire-checks: `testMissionBoard` 32/32, `testContractorsRoll` 7/7, `testHireme` 21/21. **Close-out (2026-12-07, v0.499.0):** one
    browser run with a fresh Stonebury player. The board read `Standing: unknown · 0 contracts
    completed` with grade 1 offers only; a real key job (the key in the box's MySQL datadir) paid
    §1,750 and the line read `1 contract completed`. Completions staged with the service role took
    it to known, where a two-hop cleanup job came up, and to trusted, where a chain and an
    incident-response job did; accepting and dropping a job took it back to known with those
    offers still posted. `curl hireme.io/contractors` and lynx through the front page's link showed
    it first on the roll. Two small findings, neither caused by the slices, are in `backlog.md`
    ("Missions-recognition close-out findings"). Announced on valleynews.io `/dev` (story 34). The
    plan is retired.
    **Pick up here (2026-12-07):** the owner's choice from `backlog.md`; the next missions
    follow-ups by the grill's order are stealth and deadlines.
67. ✅ **Missions stealth and deadlines (v0.500.0–v0.501.0, PRs #823–#824, merged 2026-12-07).**
    The next two missions follow-ups, grilled together into one plan: two terms a client can set
    on a job. As built ([`missions-architecture.md`](./missions-architecture.md), "Stealth and
    deadlines"):
    - **Unseen** (`missionStealth`): about a quarter of black-hat jobs, never a takedown. Once the
      work checks out, the client's door reads `/var/log` on every box the job needed rooted
      against that box as born (`logsAsBorn`, `core/missions/stealth.ts`); anything else drops
      the job through `hireme_drop` with "They know someone was in. The deal is off." No
      migration.
    - **In time** (`missionDeadlineHours`): about a quarter of all jobs, 2 hours on one box and 4
      on two hops. Accepting stores `due_at`, which the briefing names in UTC and the board counts
      down (`Due 23:12 UTC · 1h 59m left`). The deadline is stored, never scheduled:
      `hireme_close_overdue`, called under the handle's lock by the next board read, accept, drop
      or proof mail, closes the job as a drop at its deadline and lands "Too late. The deal is
      off." once (`20261210000000_hireme_deadlines.sql`).
    - **Terms**: each condition is named in the kind, pays half the base again (rounded up to the
      50) and is a grade harder, up to 3. `MAX_DRAWS` went 5 → 7 → 11 so an unknown board still
      fills.

    The migration went to dev and prod before the merge; the old `hireme_accept` signature was
    dropped, so accepting on prod failed for the minutes between the push and the deploy, a gap
    the owner chose. Mutation gates: stealth 186 of 192 killed (one timeout), deadlines 189 of 194,
    every survivor equivalent or on an unchanged line. Wire-checks: `testMissionStealth` 8/8,
    `testMissionDeadline` 10/10, the other mission, hireme and mail checks green. **Close-out
    (2026-12-08, v0.501.0):** one browser run with a fresh player staged trusted, four contracts
    offered with the service role and worked through the board. An unseen key job whose login
    stayed in `auth.log` got "They know someone was in. The deal is off." and nothing; a two-hop
    unseen job paid §5,950 after `echo > /var/log/auth.log` on the inside box, then the front
    box; a two-hour job showed its deadline in the briefing and lynx, and paid §1,450 in time; a
    two-hour job moved past its deadline closed on the next board read, its contract gone and
    "Too late. The deal is off." in the inbox once. Two small findings, neither caused by the
    slices, are in `backlog.md` ("Missions stealth-and-deadlines close-out findings"). Announced
    on valleynews.io `/dev` (story 35). The plan is retired.
68. ✅ **Missions live logs (v0.502.0–v0.503.1, PRs #826–#828, merged 2026-12-09).** The next
    missions follow-up: a box born with live logs of its own, so emptying them no longer beats an
    unseen job. As built ([`missions-architecture.md`](./missions-architecture.md), "Stealth and
    deadlines", "Born in use"):
    - **The boxes** (v0.502.0, #826): accepting any job writes, before the store's accept, one
      journal row per live log on the target and, on two hops, the front box, under the staff's
      key `staff:<essid>` (`staffLogRows`, `core/missions/staffLogs.ts`). The lines are dated in
      the day before the posting and hold only what is true on the box: staff sessions from their
      homes or the front box, strangers' failed tries, its pages, its tables. The unseen check
      reads the box as born with those rows alone, compared by lines.
    - **The router** (v0.503.0, #827): a portforward job's router gets its admin's sessions,
      strangers' tries and dropped probes, and the night's log rotation; it runs no web, so its
      web log stays empty.
    - **Beside a trail** (v0.503.1, #828): sessions that began before a forensics or incident
      trail's last line are dropped whole, never cut in two.

    No migration. Mutation gates: the boxes 292 killed, 25 survived; the router 122 killed, 15
    survived; the trail fix 20 killed, 2 survived; every survivor equivalent or unreachable.
    Wire-checks: `testMissionStealth` 15/15, the other mission and hireme checks green.
    **Close-out (2026-12-09, v0.503.0):** one browser run with a fresh player staged trusted and
    three unseen jobs offered with the service role. `echo > /var/log/auth.log` on a key job got
    "They know someone was in."; `head -n 71 /var/log/auth.log > /tmp/a; cat /tmp/a >
    /var/log/auth.log` on another paid §2,200; a portforward router rooted with msfconsole, the
    forward written and `auth.log` cut back to its staff's lines paid §2,950; a forensics box's
    live logs began after its trail. One finding, a database query left without its connect
    beside a trail, was fixed as v0.503.1. Not announced, by the owner's choice. The plan is
    retired.
69. ✅ **Agents play without a browser: `jshack-mcp` (v0.504.0–v0.507.0, PRs #829–#832, merged
    2026-12-09).** The `backlog.md` item "A way for LLM agents to play without a browser",
    grilled into 20 decisions: an MCP server that drives a headless browser of the deployed
    game, so no game logic ships outside the bundle. As built:
    - **The terminal contract** (v0.504.0, #829): the app's root carries
      `data-terminal-contract="1"`, a `data-state` (`start`, `booting`, `halted`, `ready`, `busy`,
      `question`, `editor`, `browser`, `card`) and a `data-screen` counter that goes up on every
      scrollback reset; output lines, the live prompt and the full-screen programs carry markers.
      `Nano` and `Lynx` set `aria-busy` while a write-out or a request is out (read as `busy`), and
      nano's overwrite question is marked as the prompt (v0.505.0). jsdom tests render the real
      `<App>` and read it with the server's own reader, so the two cannot drift.
    - **The server** (`mcp/`, an npm workspace; `jshack-mcp` 0.2.0 on npm): Playwright and
      Chromium, one persistent profile per `--profile` under `~/.jshack-mcp/profiles/`, which is
      the player; `--url` (default prod) and `--headed`; it refuses a page whose contract it does
      not read. Its user-agent ends `jshack-mcp/<version>`. Five tools: `new_game`, `run` (60 s,
      then `busy`), `screen`, `keys` (named keys or text; settles 300 ms after the screen holds
      still, at most 10 s) and `editor_save` (Ctrl-O, wait out the write, Ctrl-X; a mail is sent
      this way). Replies keep the newest 400 lines and end with `[state] prompt`. A real bug found
      on the way: Ctrl-O then Ctrl-X quickly reopened `nano` when the write landed; fixed.
    - **The docs** (v0.506.0–v0.507.0, #831–#832): `llms.txt` gained "Play through MCP" (setup
      with `npx -y jshack-mcp`, the profile, the tools and states, Escape before `q` on a lynx
      form page); `mcp/README.md` holds the client setup for Claude Code and Claude Desktop.
    - **A WAF rate limit** on prod, added with `vercel firewall rules add`: `/api/*` per IP, 300
      per 60 s, fixed window, 429 (Hobby allows one such rule). Sized from the wire-check, an agent
      at machine speed, whose busiest minute was 32 requests; a 320-request burst got 300 through.

    No migration. Mutation gates: slice 1, 368 of 384 killed or timed out; slice 2, 238 of 251;
    every survivor worth killing killed, the rest equivalent, unreachable or older than the
    slice. Wire-check `scripts/testMcpSession.ts` 30/30 against `vercel dev` (needs
    `npx playwright install chromium` once). Bundle ceiling 319,274 B. **Close-out
    (2026-12-09):** a fresh headless Claude with only the server and `llms.txt`, no repo and no
    skills, played prod: online, hireme found, a §1,000 portforward contract finished, in 57
    turns. What slowed it is in `backlog.md` under the shipped item. The owner published
    `jshack-mcp@0.2.0` (npm needs 2FA to publish), and `npx -y jshack-mcp` from an empty folder
    reached `ready` on prod. The plan is retired.
70. ✅ **The first agent's two frictions (v0.508.0).** From the `jshack-mcp` close-out's notes
    in `backlog.md`: `mail` now prints `Sent to <address>.` when a send lands, from the editor or
    a script, so a sent mail no longer looks like a write-out with nothing after it (Ctrl-O only
    keeps the draft; leaving the editor sends). `llms.txt`'s "Play through MCP" leads with the
    tools and states, and setup moved under its own heading at the end. No change to the `mcp/`
    package, so no republish. Wire-check `testMcpSession` 31/31, with a new check that the
    `editor_save` reply carries the line. Follow-up (v0.508.1, `jshack-mcp` 0.2.1): that reply
    now leads with the editor's `[ Wrote N lines ]`, ahead of the shell's lines, so the write
    reads before the send; wire-check 32/32. The owner republishes the package (npm 2FA).
71. ✅ **buyit.io sells zero-days (v0.509.0–v0.510.0, PRs #835–#836, merged 2026-12-10).** The
    `backlog.md` item "anything to spend JSC on", grilled into 18 decisions: a shop for exploits
    on releases whose CVE the world has not published, the one hole a fully patched box has.
    Cosmetics, intel and infrastructure were deferred as later shelves; wordlists were rejected
    (`backlog.md`, "buyit.io — shelves deferred"). As built (`vulnerability-architecture.md`,
    "Zero-days"):
    - **The module** (v0.509.0, #835): a file under `~/.msf4/modules/` in the firing account's
      home, carrying an HMAC of the CVE id under `MISSION_KEY_SECRET`. Every exploit door's check
      became "a published CVE, or a held module": the service and firmware doors
      (`exploitCreateSession`) and the library door (`exploitLocalElevate`) read the tokens off
      the journal of the box the shell stands on, in the home the caller's session row names; on
      the caller's own workstation the client judges a `--local` fire by the module's header.
    - **The shop** (v0.510.0, #836): buyit.io, a fixed site at `193.119.17.32`, in findit's index
      and on the guardian's patrol. `/catalogue` lists each package's newest release while its CVE
      is unpublished (package, version, severity, days until public, price by severity §400 to
      §3,200; never the CVE id); `/item/<package>` quotes the reader's own order address,
      `sha256("buyit-order-<key>-<package>-<version>")`, burned like rideit's fare; once its
      balance holds the price, `/module/<package>/<version>` serves the bare module for `curl … >`.
      Nothing is stored.

    No migration. Mutation gates: slice 1, 165 killed / 19 survived, three real gaps killed and
    the rest equivalent; slice 2, 209 / 54, rerun 242 / 6, one more killed by hand and five
    equivalent. Wire-check `scripts/testZeroDayModule.ts` 11/11. Bundle ceiling 320,024 B.
    **Close-out (2026-12-10, v0.510.0):** one browser run, three fresh Ridgemont players on
    HOOLI-SEC. Bob found buyit.io by searching findit for "exploit", read the catalogue (21
    rows) and vsftpd's item in `lynx`, was refused the module unpaid, paid §1,600 with
    `wallet send`, and saved it with `mkdir -p ~/.msf4/modules` and `curl … > …`. Alice's box,
    whose born vsftpd 4.3.2 was fully patched (nmap named no CVE), bounced him before and read
    him `/etc/passwd` after; her `vsftpd.log` held both, the landing naming
    CVE-2026-0340779, public on day 158 (the run was on day 151). Then the library door, both
    ways: on his own upgraded box `msfconsole --local su` bounced, and with a libcrypt 4.9.2
    module (§1,600) gave root; on Carol's upgraded box, as her guest over ssh, the same pair
    went through `exploitLocalElevate`, and her `auth.log` row held the guest login and a
    root session with no password line before it. No defects found. The plan is retired.
    **Pick up here (2026-12-10):** the owner's choice from `backlog.md`.
72. ✅ **whoisit.io, the people directory (v0.511.0–v0.512.0, PRs #838–#839, merged
    2026-12-11).** The `backlog.md` idea "a people directory", grilled into 18 decisions: NPCs
    and players, NPCs first, for deliberate rendezvous. As built
    (`discovery-architecture.md`, "whoisit.io: the people directory"):
    - **The staff directory** (v0.511.0, #838): whoisit.io, a fixed site at `193.134.129.179`,
      in findit's index (first for "people") and on the guardian's patrol (54 boxes). Printed
      pages generated with the box from exactly mapit's places (`generation/listedPlaces.ts`,
      now shared): 312 places, 1,198 people, each with a job title drawn by their place's
      category or their machine's role, and the work address their box's mail uses.
    - **The roll of players** (v0.512.0, #839): `GET /players`, answered by the server as
      hireme's `/contractors` is, lists every emailit handle with the town its opener stands in
      (`player_locations`, else the key's starting town), sorted by handle, no opt-out. No
      migration: `email_accounts.signed_up_by` and `player_locations` already held both links.

    Mutation gates: slice 1, 162 killed / 21 survived, every survivor equivalent, replayed by
    hand since Stryker cannot see past the pages' first-use cache; slice 2, 54 / 1, two real
    gaps killed by new tests and the survivor equivalent. Wire-check
    `scripts/testPlayersRoll.ts` 7/7. Bundle ceiling 321,124 B.
    **Close-out (2026-12-11, v0.512.0):** one browser run. Alice, a fresh Kingsford player on
    RIVERSIDE-BAKERY, searched findit for "people" and followed whoisit.io, first of the
    results; read the front page (eleven towns, the players link at `[12]`), Kingsford's page
    (77 places, her own Riverside Bakery among them) and Kingsford General Hospital's staff
    page in `lynx`; and saved that page with `curl … > hospital.html`. (The game's `curl` has no
    `-o`; a redirect saves.) Bob, a fresh Ridgemont player on NORTHSTAR-BAKEHOUSE, signed up at
    emailit; Alice's `/players`, reached from the front page's link, listed
    `bobe2e@emailit.io  Ridgemont` and herself in Kingsford. No defects found. The plan is
    retired. Found beside it: `scripts/testContractorsRoll.ts` failed 2/7 since #825 (v0.501.1)
    changed the roll's lines from `<li>` to `<p>`. ✅ It reads the new lines, 7/7 (2026-12-14).
    **Pick up here (2026-12-11):** the owner's choice from `backlog.md`.
73. ✅ **The small backlog items (v0.513.0, PRs #841–#843, merged 2026-12-16).** Five small
    `backlog.md` entries, fixed or closed:
    - **nmap's SERVICE column guesses** (v0.513.0, #841): a plain scan names each open port by
      what usually runs on that port (the service catalog's default ports plus common well-known
      ones), so sshd moved to 2222 reads `EtherNetIP-1`, a listener on 4444 `krb524`, and an
      unlisted port `unknown`; `-sV` names the service really there. The man page and the
      hackademy's "What is it running" chapter say so. Bundle ceiling 321,624 B.
    - **`Command.tier` and `Command.availability` deleted** (#842): nothing read either; whether
      a command runs is decided by the binary on the box, as `conventions-and-gotchas.md` §6 now
      says.
    - **Plan tags in comments** (#843): about 160 tags across 102 files replaced by the reason
      each stood for; two stale comments (`nmapScan.ts`'s per-viewer rows, `machineRole.ts`'s
      "until D6") now describe the code. `backlog.md` keeps the grep that catches a new tag.
    - **Services on routers and switches**: already closed in code (`hostServices` returns
      nothing for a non-machine; router firmware places only ssh and snmp).
    - **The intermittent full-suite failure, named**: CPU starvation. Every failure is a 30 s
      timeout in a whole-world sweep test, on a run far slower than a clean one (909 s against
      about 230 s); an idle rerun passes. `backlog.md` records how to tell.

    Mutation gate: #841's port guess 2 killed / 0 survived (the table's rows survive by design,
    since a test could only copy them); #842 and #843 N/A, deletion and comments only. Full
    suite 12,623/12,623 on #841. No migration and no wire-check: nothing in `api/` changed
    behaviour. No browser run: the change is one column of nmap's output, covered by its tests.
    **Pick up here (2026-12-16):** the owner's choice from `backlog.md`.

When a new slice starts, it gets its own `plans/*.md` while it is IN FLIGHT, with a top block
carrying live status + as-built, and is retired on close-out — between slices there is no slice plan
and that is expected. For the shipped systems, start from the three as-built docs named at the top
of this doc, then the cross-player architecture doc if the work touches cross-player paths, and
`procedural-world-architecture.md` if it touches the world's towns, addresses or scan.
