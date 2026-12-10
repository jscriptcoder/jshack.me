# Plan: buyit.io

**Status:** Grilled 2026-12-10. Two slices, planned below. Neither started.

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

## Planning decisions (2026-12-10)

Settled while planning, and confirmed with the plan:

- **The order address is keyed by the release, not by a count of orders.** Decision 9's
  `<orders taken>` is replaced by `sha256("buyit-order-<identity key>-<package>-<version>")`.
  Buying a release's module twice gains nothing (the token is the same, decision 11), so one
  address per player per release is enough, and with it **nothing is stored**: the catalogue is
  computed, the address is computed, and "paid" is the address's balance read through
  `handleWalletBalance`. No table and no migration. rideit needs its count only because one
  player rides many times.
- **The token's secret derives from `MISSION_KEY_SECRET`**: `HMAC(MISSION_KEY_SECRET,
  "buyit-module")` as the key, then `HMAC(that, <CVE id>)`. It has every property decision 11
  asks for (server-only, per deployment, fails closed) at no operator cost; rotating the one
  secret was already an incident.
- **Modules exist only as journal rows**, as a wordlist does: no generated box is born with
  `~/.msf4/modules/`, so the server reads the caller's box's journal rows under that prefix
  (last write wins, a deletion reads as absent) and never materialises the box for it.
- **Whose home.** On a box the caller holds a session on, the session's account
  (`homeDirectory(username)`). On the caller's own workstation, which has no session row, the
  request names the account the shell runs as, and the server accepts it there only: every
  account on that box is the owner's.
- **`--local` on the caller's own workstation is judged by the client**, as it is today
  (`msfconsole.ts` `executeLocal`). The client cannot check a token, so there a module counts
  by the CVE id it names. A forged one opens only the player's own box, which they already own.
- **An operator script makes a module**: `scripts/buyitModule.ts <package> <version>` prints
  the file for a release (as `scripts/hireme.ts show` prints a derived key). It makes slice 1
  playable before the shop exists, stages the browser runs, and lets the owner hand out a
  module.

## The module file

```
##
# Exploit module: openssh-server 9.8.2
# CVE-2026-0123456 (critical)
# Distributed by buyit.io. Not for resale.
##
token: 3f9c…(64 hex)
```

Only the `token:` lines are read. The server never needs the CVE line: it computes the token the
TARGET's release would need and asks whether the caller holds it. Several modules may sit in one
file or many; any depth under `~/.msf4/modules/` counts.

---

## Slice 1: a held module opens the box (v0.509.0)

**Value:** a player holding a module for the release a fully patched box runs breaks into it with
`msfconsole`, before anybody else can, and the box's defender reads a CVE id that is not yet
public in their log.

**Path:** `msfconsole <host> <port>` / `msfconsole --local <command>` → `exploitCreateSession` /
`exploitLocalElevate` → the caller's box journal under `<home>/.msf4/modules/` → the outcome
functions → the session and trace they already write.

**Acceptance criteria — the rule**

1. A release counts as **landed for the caller** when its CVE has published, or when the caller
   holds its token. The three outcome functions (`exploitOutcome`, `firmwareExploitOutcome`,
   `localExploitOutcome`) take the held tokens and answer through that one predicate; with no
   tokens every answer is what it is today.
2. A held token for a different release, a malformed `token:` line, or a token made under
   another secret, opens nothing, and the bounce is the uniform refusal.
3. What a module grants is what that release's severity and effect grant on that axis today
   (tier floor, effect pool, shell), the same roll a published CVE would give.
4. Once the box upgrades off the release, the module opens nothing there.

**Acceptance criteria — the doors**

5. **Service and firmware** (`exploitCreateSession`): the server reads the tokens on the box
   the caller stands on, in the caller's home there (decision 12; "Whose home" above), and a
   patched target whose release matches falls, from the LAN, a public address, a NAT forward, a
   deep layer and a hop alike.
6. **Library** (`exploitLocalElevate`): the same, on the box the shell stands on.
7. **The caller's own workstation**: a remote fire from home reads the home's modules; a
   `--local` fire there is judged by the client, counting a module by the CVE it names.
8. A module in another account's home on the same box, or on another box, does not count.
9. The trace is the one any exploit writes, CVE id included (decision 15); nothing new is
   logged. Scans and `apt list -u` are unchanged (decision 16).
10. The door fails closed with 500 `mission_secret_missing` only when a module is read and the
    secret is absent; a fire with no modules held never needs it.

**Acceptance criteria — the operator**

11. `scripts/buyitModule.ts <package> <version>` prints the module file for that release, exits
    2 on an unknown package or a version that is not a release, and never prints the secret.

**Shape**

- `core/buyit/moduleToken.ts` (server-only by discipline, like `missionSecret.ts`): derive a
  token for a CVE id, format a module file, read the `token:` lines out of file contents.
- `core/cve/`: the landed-for-caller predicate beside `hasLanded`, taking a set of held CVE ids
  (the doors turn tokens into ids by checking each candidate release's token, so `core/cve`
  never sees the secret).
- One server read, shared by both doors: the caller's held tokens on a machine, from its
  journal rows under the home's `.msf4/modules/`.
- `msfconsole.ts`: the own-workstation `--local` path reads the home's modules for CVE ids.

**TDD:** RED → GREEN in this order: the token module (pure); the predicate and the three outcome
functions with a held id; each door's handler on its in-memory deps (patched target with and
without a module, wrong release, wrong home, upgraded box, the trace line); the own-workstation
`--local` path through `execute`; the operator script's pure half.

**Wire-check:** `scripts/testZeroDayModule.ts` vs `vercel dev` + supabase. Stage a player box on
the newest release of a service (born services ship at newest), make the release's module with the
operator script's function, plant it under the attacker's `~/.msf4/modules/`, fire and land; fire
again from a home with no module and bounce; plant it in another account's home and bounce; upgrade
the target past the release and bounce; read the target's log for the not-yet-public CVE id. The
existing exploit wire-checks stay green.

**Mutation gate:** Stryker on `moduleToken.ts`, the predicate's file and the three outcome files,
json reporter.

---

## Slice 2: the shop (v0.510.0)

**Value:** a player finds buyit.io, sees which patched services are about to fall, pays for one
with `wallet send`, and saves the module with `curl`.

**Path:** `lynx`/`curl http://buyit.io/…` → `resolveHttpFetch` (signed, so the reader's identity
is known) → `core/buyit/` pages and answers → `handleWalletBalance` for what has arrived → the
access log every site writes.

**Acceptance criteria**

1. buyit.io is a fixed site (`fixedSites.ts`) at the next placeless address (`world.ts`),
   reachable like rideit and in findit's index. Its front page is a file in its document root, so
   a root can deface it; every other page is written by the service.
2. `/catalogue` lists, for each package with a history, its newest installable release
   (`newestReleaseOn`) while that release's CVE is unpublished: package, version, severity, days
   until public and price (decision 7, printed with `writeAmount`), each row linking to its item.
   No CVE id. A package inside its patch window has no row.
3. `/item/<package>` is written for its reader: the listing, their order address
   (`sha256("buyit-order-<identity key>-<package>-<version>")`, `jsc` + 40 hex), the price, what
   has arrived there and, once the whole price has, the path to save the module from.
4. `/module/<package>/<version>` answers the bare module file, nothing around it, so
   `curl … > file` saves exactly the module, when the reader's address for that release holds
   the price; otherwise a refusal saying how much is still owed. It serves after the CVE has
   published too (decision 10), and for any real release, not only listed ones.
5. Another identity asking for the same path gets its own address and its own refusal.
6. An overpayment serves the module and the excess stays at the address.
7. Every request writes the site's ordinary access-log line, as at rideit; nothing else is
   recorded. (So a root on buyit.io reads who fetched which module path from where: the access
   log is ordinary loot, not a new mechanic.)
8. `llms.txt`, `public/llms/commands.md` (the `~/.msf4/modules/` rule under `msfconsole`) and
   `man msfconsole` describe modules and the shop.

**Shape:** `core/buyit/catalogue.ts` (pure: the rows for a game day), `core/buyit/prices.ts`,
`core/buyit/pages.ts` (HTML within what `lynx` renders, rideit's `page` helper as the model),
`core/buyit/answer.ts` (item and module answers on balance reads), wired into
`resolveHttpFetch.ts` beside rideit's ticket.

**TDD:** RED → GREEN: prices and the order address; the catalogue at named game days (a package
before publication listed, in its patch window absent, after its fix ships listed again on the
fix); the item and module answers on in-memory balance reads (unpaid, part paid, paid, overpaid,
another identity); the fetch routing; the fixed site's place and findit entry.

**Wire-check:** extend `scripts/testZeroDayModule.ts`: read `/catalogue`, open an item, mint to a
wallet with the service role, `wallet send` the price, fetch the module with `curl`, plant it,
fire and land. The rideit and chainit wire-checks stay green.

**Mutation gate:** Stryker on `core/buyit/`, json reporter.

**Close-out:** one browser run on a fresh player: `findit` to buyit.io, the catalogue in `lynx`,
an order paid, `mkdir -p ~/.msf4/modules`, `curl … > ~/.msf4/modules/<name>`, and a second
player's patched box broken into with it; its log read for the CVE id. Then `backlog.md` (the
deferred shelves and the wordlist rejection, decision 18; the wallet follow-up "anything to spend
JSC on" marked answered), `project-status.md`'s entry, a valleynews `/dev` story if the owner
chooses, and the plan retired.

**Gates for both slices:** `npm run typecheck`, `npm run lint`, `npm run test:run`,
`npm run build` (bundle ceiling), version bump in `package.json` and `package-lock.json`.
