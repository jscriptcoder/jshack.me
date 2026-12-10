# Plan: buyit.io

**Status:** Grilled 2026-12-10. Not yet planned; no slice started.

JSC has had little to buy since the wallet shipped: rideit.io's 25 JSC fare is the only thing it
pays for, while missions mint up to four thousand a job. `backlog.md` named a shop, `buyit.io`, as
the answer ("Crypto wallet — follow-ups deferred", "More public websites"), with cosmetic themes
and a vanity hostname as its first idea. The grill turned it into a shop for **zero-days**: an
exploit for a CVE the world has not yet published, the one good that opens a fully patched box.

---

## Grill record

All confirmed by the owner on 2026-12-10. Questions 1 and 2 were put on their own; the owner then
asked for the remaining recommendations as one list, and confirmed it whole.

**Scope**

1. **Gameplay goods, not cosmetics.** Cosmetics are a weak reason to earn coins in a game about
   breaking into boxes, and both cosmetic ideas were thin: a player already names their box at new
   game, and all seven themes are free and kept in `localStorage`. A good that changes play makes
   coins worth more, so wallets worth stealing ("the key is the money"). Coins come only from play
   (missions, theft), never real money, so this is earning an advantage, not paying for one.
2. **v1 sells zero-days and nothing else.** Rejected: **wordlists**, because the cracking rule is
   "a password falls if and only if it is in the file" and the uncrackable pool exists in the game
   only as md5 hashes, so no pack could hold a word players cannot already harvest. Deferred to
   `backlog.md` as later shelves: **intel** (a box's credentials, a lead to a network; much of it
   overlaps the missions' leaks), **infrastructure** (a rented public box, a proxy that masks a
   trace's source; each an epic of its own) and **cosmetics**.
3. **The name stays `buyit.io`**, a general shop whose first shelf is exploits, so later shelves
   join it rather than founding new sites.

**What is for sale**

4. **The catalogue is computed, never stored.** For each package on every axis (service, library,
   firmware), it offers the CVE on that package's newest release while the CVE is not yet
   published. An item leaves the catalogue the day its CVE publishes. Why only the newest release:
   NPC boxes stay on their start tuple and their CVEs published months ago, so the only boxes a
   zero-day opens that a public CVE does not are fully patched ones, players' workstations and the
   civic sites the guardian patches.
5. **A listing shows** the package, its version, the severity (so the tier it grants) and the days
   until it goes public; **not the CVE id**. Defenders read the shop too, so a listing is also a
   warning that a service on their box is about to fall, and they can act on it (stop the service,
   put an `iptables` rule in front of it). That is the defender's half of the loop.
6. **Unlimited copies at a fixed price.** No stock, no exclusivity.
7. **Price by severity alone:** low §400, medium §800, high §1,600, critical §3,200. One rule. The
   lead time is shown and the buyer judges it. For scale, a mission pays §500–§4,000.
8. **No gate.** Anyone with the coins buys; the recognition rank plays no part.

**Paying**

9. **The price is burned, as rideit's fare is.** Each order has its own address,
   `jsc` + the first 40 hex of `sha256("buyit-order-<identity key>-<orders taken>")`, paid with an
   ordinary `wallet send`. Nobody holds its key, so the coins never move again. One payment buys
   one module; an overpayment's excess is lost, as a fare's is.
10. **Only the identity that ordered downloads.** The item page quotes the caller's order address
    and what has arrived there; once the whole price has arrived, the same page serves the module,
    and only to the identity whose order it is. Reading chainit does not let anyone claim another's
    payment.

**What the buyer holds**

11. **The module is a file, and the file is the loot.** Saved with `curl … > file` (`curl` has no
    `-o`; the shell's redirect does it). It carries a token, an HMAC of the CVE id under a
    server-only secret: it cannot be forged from the bundle, and a module made on dev never works
    on prod. **The token is the same for every buyer of that CVE**, so whoever holds the file holds
    the exploit: stolen from a box one has rooted, copied with `scp`, mailed as an attachment,
    leaked on talkit or resold. Wallets and ssh keys follow the same rule.
12. **Modules live in `~/.msf4/modules/`.** Any file under it, at any depth, in the home of the
    account running `msfconsole`, as `wallet` reads only `~/.wallet/wallet.dat` in the home of the
    account running it.
13. **One rule at the server: a module held on the box the shell stands on makes its CVE live for
    the caller.** Each exploit door's check becomes "a published CVE, or a held module": the
    service and firmware doors (`msfconsole <host> <port>`, `exploitCreateSession`) and the library
    door (`msfconsole --local`, `exploitLocalElevate`). What it grants is what that severity grants
    on that axis today. `msfconsole`'s syntax does not change; it loads modules as the real one
    does.
14. **A module wears out by itself.** It fires against exactly the version its CVE sits on. Once
    the CVE publishes, everybody has it; once the box upgrades, the module no longer applies. No
    expiry rule.
15. **No new trace.** A firing writes the exploit line any exploit writes, CVE id included, so a
    defender reads an id that is not yet public. That is how they learn what hit them.
16. **Scans do not change.** `nmap -sV` and `apt list -u` still show only published CVEs, so
    holding a module stays private.

**The site**

17. **`buyit.io` is a public site** at a fixed address in the valley, in findit's index. Every
    machine is attackable: a root there can deface it, as at rideit, but modules are made per
    request from the secret and orders live in the server's tables, so rooting it never yields a
    module and never stops anybody buying.
18. **Close-out**: `llms.txt`, `public/llms/commands.md` and the handbook gain the shop; a
    valleynews `/dev` story if the owner chooses; `backlog.md` gains the deferred shelves (decision
    2) and records the wordlist rejection.

**Rough shape, for the plan:** slice 1, a held module counts at the three exploit doors (wire-check
with a module made by hand); slice 2, the site (catalogue, order address, download); slice 3, docs.

## Facts the grill rests on (measured 2026-12-10)

- **The server already decides whether an exploit opens** from its own clock and the target's
  manifest (`vulnerability-architecture.md`, "The one thing to understand first"); the request
  carries an address and a port and nothing else. Both doors call `gameDayAt` on the server's
  clock: `exploitCreateSession.ts` ~line 310, `exploitLocalElevate.ts` ~line 356.
- **The server already knows where the caller stands**: `resolveCallerVantageOn` places the caller
  from the session they hold on the box they name, never from the request, so the box and account
  whose `~/.msf4/modules/` to read are known.
- **A server read of a file on the attacker's box has a precedent**: `hydraCrackPublic` reads
  `/usr/share/wordlists/…` off the attacking machine's journal, the list being the gate the
  server enforces.
- **Every version carries one CVE**, published 3–14 game days after its release; its fix is
  installable 1–2 days after that (`CVE_TIMING`, `core/cve/packageTimeline.ts`). `liveCve`
  answers only published CVEs, so the catalogue needs the unpublished side of the same
  derivation, never a second one.
- **The fare pattern to copy**: `RIDE_FARE` and `tripAddress(playerKey, tripsTaken)` in
  `core/rideit/fare.ts`; rideit's ticket page reads what has arrived through
  `handleWalletBalance`; boarding lives in `api/network.ts` (~line 320, ~line 606).
- **A successful exploit's log line names the CVE** (`core/logging/exploitLog.ts`).
- **A server-only secret has a precedent**: `MISSION_KEY_SECRET` (`missions-architecture.md`, §3),
  one per deployment, never rotated, failing closed. Whether buyit gets its own secret or derives
  from that one is the plan's to decide.
