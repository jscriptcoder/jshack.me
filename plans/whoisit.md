# Plan: whoisit.io

**Status:** Grilled 2026-12-11. Slice 1 merged (v0.511.0, #838). Slice 2 planned 2026-12-11
(v0.512.0, branch `feat/whoisit-player-roll`).

The valley's people are all generated already: every NPC machine has an account and a full name
(`npcUsername`, `inhabitant`), and `peopleOn(essid)` lists a network's people with their addresses
on its own zone. Nothing on the public web shows them. `backlog.md` ("More public websites") named
a people directory, `whoisit.io`, as the place to show who works where, and said it feeds
**deliberate rendezvous**: a player being led to another player by intel rather than stumbling
onto them. The grill made it a printed staff directory of the valley's listed workplaces, then a
live roll of players by the town they stand in.

---

## Grill record

All confirmed by the owner on 2026-12-11. Questions 1 and 2 were put on their own; the owner then
asked for the remaining recommendations as one list, and confirmed it whole.

**Facts the decisions rest on**, measured at v0.510.0: mapit.io lists a place when it stands in a
town, publishes a site and is not unlisted (`placesIn`, `core/mapit/pages.ts`). That set holds
**312 places and 1,198 people**, at most 8 to a place; the 28 placeless head offices hold another
132. An NPC has no job title. A player's one public identity is their **emailit handle** (the
login for mail, talkit and hireme). The server already knows the town a player stands in: rideit's
ticket page says "You are in <town>." from it.

**Scope**

1. **NPCs and players, NPCs first.** The NPC half makes the valley feel inhabited and costs no
   server state; the player half is what changes play, leading players to each other.
2. **Only the staff of listed workplaces: exactly mapit's set** (in a town, a site, not unlisted).
   The directory never points at a network the public web cannot already find, so homes,
   branches, hackerspaces and unlisted sites stay found only by leads, the council directory and
   suppliers (`discovery-architecture.md`, "Leads: the only way to a home"). One test ties the
   directory to mapit's places so the two cannot drift. The 28 head offices stay out for now.
3. **Two slices, two PRs:** slice 1 the NPC directory, slice 2 the player roll. One browser run
   at close-out covers both.

**The site**

4. **`whoisit.io`, a fixed site** appended to `FIXED_SITES`, at the next address in the placeless
   `193` block after buyit.io, so no address moves.
5. **A printed directory, as mapit is a printed atlas.** The NPC pages are files generated onto
   its box with the box (sshd and nginx, a root password no wordlist holds, its own
   `access.log`). Whoever roots it rewrites the directory for everybody; the guardian patrols it
   and `guardian.ts restore whoisit.io` puts it back. Nothing on the NPC pages is live.
6. **Three levels.** `/` lists the towns with a count of places and people; `/<town>.html` lists
   the town's workplaces, each linking to its staff page; `/<town>/<place>.html` is the staff
   page, one row per person sorted by surname, with a link to the place's own site. No page
   prints an address or a wifi name, as mapit's do not. Plain HTML, no line past 80 columns as
   `lynx` lays it out.
7. **No search.** Static pages cannot search, and findit is the valley's search. findit crawls
   `/index.html` only, so it finds the directory (by "people", "directory", "staff"), never a
   person by name.

**A staff row**

8. **Full name, job title, work email.** No machine name, no phone.
9. **Job titles are new content:** a pool keyed by the place's category and the person's machine
   role (a webserver's account at a shop: "Web developer"; a café workstation: "Barista" or
   "Manager"; healthcare: "GP", "Practice nurse"). A title is a lead of its own: it says whose
   account likely runs the server.
10. **The email is the address the boxes' mail already uses**, `<account>@<network>.lan`, so one
    person has one address everywhere. It gives away each person's login name, deliberately: a
    public staff directory is a recon source, and players learn that the hard way. It makes
    `hydra -l <user>` against those boxes easier; accepted.

**Discovery**

11. **findit lists it; nothing else points to it.** No hackademy chapter, no link from mapit. Its
    front page's title and description name a people directory and Harrow Valley.
12. **`whois` is unchanged.** It answers addresses, never people.

**Players (slice 2)**

13. **A player is listed by their emailit handle.** A player with no emailit account does not
    appear.
14. **An entry shows the handle and the town the player stands in now**: the town they last rode
    to or, until their first ride, the one their key starts them in (rideit's "You are in" rule).
    No network, no address. A lead, not a route: the town says where to scan, and traces and
    `whois` stay the precise way.
15. **Everyone is listed; no opt-out.** One harsh rule, as hireme's `/contractors` roll has none.
16. **`/players` is answered by the server, never a file**, as hireme's `/contractors` is: a
    defaced front page cannot hide it, a dark whoisit answers none, and each fetch is a
    `GET /players` line in its `access.log`. The front page links to it.
17. **One page, sorted by handle, no paging** while players are few; page it when it grows.
    Bots and MCP agents are listed like anyone, as agents are indistinguishable in the world.
18. **No migration expected.** Handle → key and key → town look stored already; the plan
    confirms the tables. If one is needed, it goes to prod before the merge.

**Left out on purpose** (to `backlog.md` on close-out): head-office and branch staff; anybody's
home; a page per person; a live NPC directory (a bricked shop dropping off); a search box; a
player's network or address; an opt-out; finding a person by name through findit.

## Planning decisions (2026-12-11)

Found while reading the code for slice 1, and settled with the plan:

- **The staff of a place are `peopleOn(essid)`, as they stand.** That is the roster a network's
  mail is already written from, so the directory and a box's mail name the same people at the
  same addresses. It includes the accounts on a place's devices and servers: of the 1,198, 248
  hold an IoT device (a thermostat's `mqtt`, a camera's `rtsp`) and 358 a web server's account
  (`httpd`, `varnish`). Each is a person with a full name already (`inhabitant`); the job title
  is what makes them read as staff.
- **The title rule.** A person at a workstation draws from their place's category (a café:
  barista, shift manager, owner; healthcare: GP, practice nurse, receptionist), and everyone else
  from their machine's role, the same at every kind of place (a web server: web developer,
  webmaster; a database: database administrator; an IoT device: facilities manager; DNS and
  mail: network or IT administrator; a file server: office manager, IT administrator). Seventeen
  short lists rather than seventy, on the stream `whoisit-title-<essid>-<host ip>`.
- **The pages are built once, on first use, never at import.** Generating every listed place's
  people takes about 25 ms, and findit rebuilds every fixed site's box when it builds its index,
  so the pages are a memoised function rather than a constant like `MAPIT_PAGES`.
- **The directory and the map read one list of places.** mapit's `placesIn` moves to where both
  sites read it, instead of a test comparing two copies (decision 2).
- **The email's zone is the wifi name, slugged** (`bean-there-wifi.lan`), so decision 6's "no wifi
  name" holds for the page's own words but not inside an address. Accepted: `whois <domain>`
  already answers a listed place's netname.
- **No wire-check for slice 1.** It changes no `api/` code: the server serves whoisit's files
  through the fixed-site path mapit's pages already take. The close-out browser run reads them
  live.

---

## Slice 1: the staff directory (v0.511.0)

**Value:** a player finds whoisit.io on findit and reads who works at any listed place in the
valley: their name, job and work address, and so whose login likely runs which server.

**Path:** `lynx`/`curl http://whoisit.io/…` → the fixed-site fetch path (as mapit) → the box's
document root, generated by `buildFixedSiteFs` → `core/whoisit/pages.ts` over the shared list of
places and `peopleOn`.

**Acceptance criteria**

1. whoisit.io is a fixed site (`fixedSites.ts`) at the next placeless address after buyit.io
   (`world.ts`); no other address moves. It resolves by its domain, `whois` names it, and the
   guardian patrols it (`PATROL` grows to 54).
2. findit lists it: a search for `people` puts it first, and `staff` and `directory` find it. Its
   title and description name a people directory of Harrow Valley.
3. `/` lists every town, cities then towns then villages as mapit orders them, each linking to
   its page, with its count of places and of people.
4. `/<town>.html` lists every place of the town that mapit shows, in mapit's order: its name
   linking to its staff page, its kind, and how many staff it has; and a link back to `/`.
5. `/<town>/<site domain>.html` names the place, its kind and its town, links to its own site
   (`http://<domain>/`), and lists every person in `peopleOn` once: full name, job title, work
   address; sorted by surname, then first name. A link goes back to the town.
6. A person's title is the one the title rule draws, and is the same on every read, for every
   player.
7. No page prints an IP address or a raw wifi name; no page line passes 80 columns as `lynx`
   lays it out (a test over every page); names are written as mapit writes them.
8. The pages are files in the box's document root: a root on whoisit.io can rewrite or delete
   them, and `guardian.ts restore whoisit.io` puts them back (the fixed-site machinery; held by
   the patrol test).
9. ~~`public/llms.txt` names whoisit.io in its list of sites.~~ Dropped while building
   (owner, 2026-12-11): `llms.txt` names no in-game site, buyit's line only hints at one, and
   decision 11 says nothing but findit points to whoisit.

**Changed while building (owner, 2026-12-11):**

- **The description says "The staff directory of Harrow Valley…"**, not "A people directory":
  findit did not find the site by `staff` otherwise. The title still says "the people of Harrow
  Valley", which is what puts it first for `people`.
- **A person takes two rows**, name and job, then the work address beneath the job: the three side
  by side ran past 80 columns on 38 rows.
- **As built:** whoisit.io answers at `193.134.129.179`. Stryker cannot see past the pages'
  first-use cache (a worker builds them once), so the gate replays every survivor by hand
  against the real tests: 162 killed / 21 survived, every survivor equivalent.

**Shape:** `core/whoisit/titles.ts` (the title lists and the draw), `core/whoisit/pages.ts` (the
three page kinds, memoised as `whoisitPages()`), the shared list of places (moved out of
`core/mapit/pages.ts`), and one row each in `fixedSites.ts`, `world.ts` and `fixedSiteFs.ts`'s
web roots (taking a function for whoisit).

**TDD:** RED → GREEN in this order: the title draw (every role and category draws, a workstation
by its category, stable per person); a staff page (one row per person, the sort, the link to the
site); a town page (mapit's places, the counts); the front page; the width and no-address checks
over every page; the fixed site's address, findit's ranking, `whois`, the patrol; the box's
document root holding the pages.

**Mutation gate:** Stryker on `core/whoisit/`, json reporter.

**Gates:** `npm run typecheck`, `npm run lint`, `npm run test:run`, `npm run build` (the bundle
ceiling rises for the title lists and the page code, its reason recorded in `checkBudgets.ts`),
version bump in `package.json` and `package-lock.json`.

## Slice 2: the player roll (v0.512.0)

**Value:** a player reads, at `whoisit.io/players`, every emailit handle in the valley and the
town its player stands in, and so knows where to go looking for them.

**Path:** `lynx`/`curl http://whoisit.io/players` → `resolveHttpFetch`, once the target resolves,
as hireme's `/contractors` → `core/whoisit/players.ts` over two store reads in `api/network.ts`
(`email_accounts`, `player_locations`) → the page, and a line in whoisit's `access.log`.

**Planning decisions (owner, 2026-12-11):**

- **No migration; decision 18 holds.** Handle → key is `email_accounts.signed_up_by`, the key of
  the player who opened the handle; key → town is `player_locations.town`, and with no row
  `startingTown(key)`, rideit's "You are in" rule. `api/network.ts` reads both tables on the
  service role; the core joins them. No key reaches the page.
- **One row per handle**, with the town of the player who opened it. A player with three handles
  is listed three times in one town: a burner cannot hide its owner's town (decision 15). A
  handle whose password was taken stays listed under its opener's town: the opener is the only
  link the store keeps.
- **A row is `handle@emailit.io` and the town**, as hireme's roll writes a handle and in the
  staff pages' two-column table; sorted by handle. No accounts: "No players yet."
- **Title `Players - whoisit.io`**, a link back to `/`; the front page (a file) gains a link to
  `/players`. findit crawls `/index.html` only, so the roll is never in search.
- **Wire-check `scripts/testPlayersRoll.ts`** against `vercel dev` + supabase: this slice
  changes `api/` code.

**Acceptance criteria**

1. `GET http://whoisit.io/players` lists every emailit handle once, as `handle@emailit.io` with a
   town, sorted by handle.
2. The town is the one the handle's opener last rode to or, never having ridden, the one their
   key starts them in: the town rideit's ticket names.
3. No IP address, network, wifi name or key on the page; no line past 80 columns as `lynx` lays
   it out.
4. No accounts: the page says "No players yet."
5. Answered by the server only: a root's file at `/players` is never served, a POST there is a
   405, a dark whoisit answers none, and a failed store read is `500 players_failed` with
   nothing logged.
6. Each fetch is a `GET /players` line in whoisit's `access.log`.
7. whoisit's front page links to `/players`.
8. Wire-check, live: a fresh handle listed under its key's starting town; moved to the town of a
   `player_locations` row once one exists; a planted file ignored; a POST 405; the log line.

**As built:** the front page's line reads "Players: every mailbox at emailit.io, and the town its
player is in now.", shortened from the first draft, which ran past 80 columns with its link
number. Mutation: 55 mutants, 52 killed by the run; of the 3 survivors, 2 were gaps (whoisit
answering the roll at every path, and an unclosed table putting the back link above the rows)
now held by tests and killed by hand, and 1 is equivalent (`<` against `<=` in the sort: a handle
is the accounts table's key, so no two are equal). Wire-check `testPlayersRoll` 7/7; `testFindit`
19/19 and `testGuardian` 36/36 unchanged.

**Shape:** `core/whoisit/players.ts` (the parse, the join, the page), the front page's link in
`core/whoisit/pages.ts`, a branch in `resolveHttpFetch.ts` beside `/contractors`, and a
`readPlayers` dep in `api/network.ts`.

**TDD:** RED → GREEN in this order: the page from accounts and locations (the sort, the
starting-town fallback, a ridden town, the empty roll, the 80 columns); the front page's link;
the fetch (served, logged, planted file ignored, 405, failed read); the wire-check.

**Mutation gate:** Stryker on `core/whoisit/players.ts` and the whoisit branch of
`resolveHttpFetch.ts`, json reporter.

**Gates:** `npm run typecheck`, `npm run lint`, `npm run test:run`, `npm run build`, the
wire-check, version bump in `package.json` and `package-lock.json`.

**Close-out (after slice 2):** one browser run: findit to whoisit.io, a town and a staff page in
`lynx`, a page saved with `curl`, `/players` naming a second player's town; then `backlog.md`
(the left-out list above, and "A people directory" marked shipped), `project-status.md`'s entry,
and the plan retired.
