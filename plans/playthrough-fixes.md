# Plan: Playthrough fixes

**Status:** Grilled and planned 2026-12-05 (decisions 1-28, confirmed by the owner as one set). **Slice 1 (mysql) shipped** at v0.488.0 (PR #811, merged 2026-12-05): 92 of 96 mutants on its changed lines killed, the other 4 unreachable or equivalent; the bundle ceiling rose 200 B for 62 B over. **Slice 2 (mail) shipped** at v0.489.0 (PR #812, merged 2026-12-05): the full Stryker run killed 199 of 208 mutants, and all but one of those on the changed lines; the survivors are equivalent or unreachable. The time zone reaches mail as `env.timeZone`, because Stryker's worker threads ignore a runtime `TZ`. cp copies also lose the execute bit. The bundle ceiling rose to 314,775 B. **Slice 3 (hireme board) shipped** at v0.490.0 (PR #813, merged 2026-12-06): 61 of 61 mutants on its changed lines killed (2 by timeout, both loop counters made endless), after a test per target name killed the 2 first survivors. The drop-wait checks went into `testMissionBoard` (26/26), the script that drives the store. The target check is the server function's, since a target's name exists only in the generator. The migration reached prod BEFORE the merge, because the new code needs the store's `waiting` field and the old code ignores it. jshack-dev was paused, so the migration is not on dev yet: push it there once the project is unpaused. **Slice 4 (world names) shipped** at v0.491.0 (PR #814, merged 2026-12-06): 72 of 80 mutants killed by Stryker, and the 5 survivors and 3 uncovered it reported on the slice's lines were killed by two added tests and a record lookup, each checked by hand; the one left is on an unchanged line. The measure found every gateway, not only contracts', prompting its machine-id prefix, so all now answer to their scan name (`boxHostname`), fixed sites to the name on their own disk. The contract fix went into the persona, so a contract's whole box reads as an office. Every network renamed at least one gateway (2,149 of 3,846 names) and two ESSIDs re-spelt; all 100 landmark fingerprints were re-pinned. No migration. **Slice 5 (travel) shipped** at v0.492.0 (PR #815, merged 2026-12-06): 33 of 34 mutants killed by Stryker, the survivor equivalent (the empty lease default replaced by a name no town holds). The server answers every lease the caller holds and the scan keeps those in its town, rather than the server filtering by town, so one function decides what is in range. `testTravel` now rides home and finds the leased network in the first scan (38/38). The bundle stands 15 B under its ceiling. No migration. **Slice 6 (shell wording) shipped** at v0.493.0 (PR #816, merged 2026-12-06): 225 of 231 mutants killed by Stryker, after tests for every PATH directory, digit-bearing chmod typos, dig from a box reaching two segments and the ftp door's port and service killed 11 first survivors; the 6 left are equivalent. ftp's version comes from the server answer `nmap` reads on every route but the own box (its manifest) and a deep layer (the shared client resolution); loopback on a hop names none. A bare name the registry lacks is searched along the box's own `PATH`. `testFtpSession` drives the real command with the target's vsftpd moved to 4.3.2 (16/16, red against main). The bundle ceiling rose 419 B to 315,194. No migration. **Slice 7 (lynx and help) shipped** at v0.494.0 (PR #817, merged 2026-12-06): 72 of 74 mutants killed by Stryker, after tests for a function key's name and three typed digits killed 4 first survivors; the 2 left are equivalent. Any key but a digit, Backspace, Escape or Enter does nothing while a number is asked for, `007` follows link 7, and the generated `public/llms/commands.md` listing is cut the same way (its man pages stay whole). The bundle ceiling rose 250 B to 315,444. No migration. **Next: close-out** (one browser run over every slice, the backlog lists, a status entry, a valleynews `/dev` story, then this plan deleted). Local supabase and `vercel dev` were left running.

The small findings from the prod playthrough of 2026-11-20 (v0.477.0) that were still open on
2026-12-05: the "Friction" and "Small inconsistencies" lists under "Prod playthrough findings" in
`docs/backlog.md`. Its "Bugs" list was fixed in v0.477.1–v0.477.8. This plan is retired once the
last slice closes out, and the items it fixes leave the backlog.

Measured before the grill (2026-12-05, `main` at v0.487.0):

- **Already fixed:** findit ranks hireme.io first for "job" and "jobs" (v0.478.0,
  `core/findit/webIndex.test.ts`). Dropped.
- **Still present:** nmap's unsorted port list, hydra's snmp wording ("attacking the store's own
  password", `core/commands/hydra.ts`), ftp `help`'s "Commands may be abbreviated"
  (`core/commands/ftpShell.ts`), chmod's bare `invalid mode`.
- **Ported as it was from legacy:** mysql's `DELETE` printing `Rows matched / Changed`
  (`mutationLines`, `core/mysql/statements.ts`).
- **mysql's grammar:** a value is only ever `col = '<value>'`, joined by `AND`, in both `WHERE` and
  `SET` (`CONDITION` in `core/mysql/statements.ts`). No unquoted numbers, no double quotes, no
  comparison other than `=`.

---

## Grill record

1. **Five themed slices, one browser run at the end (2026-12-05).** The items group into about
   five slices, each its own PR off `main`: mysql; mail; hireme and the contract board; world
   naming; shell commands. A fix bumps the patch version (as the v0.477.x run did); anything that
   adds behaviour bumps the minor. One grill record and one plan for the batch, committed to
   `main`, and one browser run at close-out covering every slice. Rejected: one PR per finding,
   about 25 PRs.

2. **mysql values: unquoted numbers, double quotes and comparisons (2026-12-05).** Wherever a
   value appears (`WHERE` and `SET`) it may be `'x'`, `"x"` or a bare number; `WHERE` also takes
   `!=`, `<>`, `<`, `>`, `<=`, `>=`, comparing as numbers when both sides are numbers and as text
   otherwise. `OR`, `LIKE` and `IN` stay out: nobody reached for them. Rejected: numbers and double
   quotes alone; only a better error.

From here the owner took the recommendations in bulk and confirmed them as one set (2026-12-05).
Measured for them:

- **mail:** `mail delete` takes exactly one number (`core/commands/mail.ts`, `MESSAGE_NUMBER`).
  List dates and the `Date:` header are UTC while the HUD clock is local (`ui/screens/Hud.tsx`,
  `toLocaleTimeString`). `SENDER_WIDTH` is a fixed 22, so a 23-character sender shifts its row.
  `mail save` returns `said([])`. Every write without explicit permissions takes
  `defaultFilePermissions` (`core/filesystem/defaultPermissions.ts`), whose execute is `['root']`,
  so `>`, `mail save` and ftp `get` all land `rwx` for root. The new-mail notice compares the
  highest message number with a mark only the bare listing and `mail login` raise; `mail read`
  does not, and a notice held while a sub-shell runs is never cleared by reading.
- **hireme:** a drop frees its slot and the same response posts a new offer (`hireme_post_offers`
  counts `offered` and `accepted` only); no cost, no wait. Each accept mails a briefing and each
  drop a reply. The current contract shows `client — target — pay`, no kind
  (`core/hireme/contractBoard.ts`).
- **world:** "'s" lives in the business templates (`generation/pools/businessKinds.ts`) and
  `businessSpelling` strips the apostrophe, so `Norcross's` becomes `NORCROSSS`; `familyOf` already
  stops a surname in `s` taking more, for homes only. Routers and switches draw from one
  `ROUTER_HOSTNAMES` pool that holds `switch-core` and `dist-rtr`. A contract box's database is
  drawn from a random category's archetypes, because `mission-N` falls to a random
  `networkPersona` category. Sixteen target stems and nothing stops two offers on one board sharing
  one. A contract gateway's prompt says `ap-gw` (its machine id's name), its scan says
  `<stem>-gw`, and its log lines carry a third name from `ROUTER_HOSTNAMES`.
- **travel:** a scan shows 2–3 real networks of the town plus noise, and no lease makes a network
  visible; `nmcli` joins only from the last scan. The server stores the player's town
  (`playerLocation.ts`) but nothing shows it; rideit's `*` is a bullet, by a header comment's design.
- **shell:** nmap renders ports in the order resolved. hydra's service-secret line is redis's
  wording for snmp too. ftp's banner is a constant `vsFTPd 3.0.3`. `dig @<gateway> axfr` answers
  `no DNS service on target` though the gateway resolves the network's names. A `--local` fire on
  a box not the player's own renders `NEEDS_ARG_LINE`, which names the network usage. chmod takes
  one symbolic clause (`[ugoa]*[+-][rwx]+`), as legacy did. A path that is a file but no game
  binary answers `No such file or directory` (`resolveCarried`). lynx ignores digits outside a
  field. `help` pads every row to the longest synopsis, mail's 130 characters, and counts
  msfconsole's newline.

3. **mysql `DELETE` prints one line**, `Query OK, N rows affected`, as real MySQL does; `UPDATE`
   keeps its `Rows matched` line. Leaves legacy's output for the real one.

4. **`mail delete` takes several numbers and ranges** (`mail delete 3 5 10-80`), every number
   checked before any is deleted, so a bad one deletes nothing.

5. **Mail dates in the player's local time,** list and `Date:` header both, matching the HUD clock.

6. **The sender column fits the inbox:** as wide as the longest sender listed, at most 30, a longer
   one cut with `…`.

7. **`mail save` says what it wrote:** `"<path>" <lines>/<bytes>`, as mailx does.

8. **A new file carries no execute bit.** `defaultFilePermissions` drops execute, so `>`,
   `mail save` and ftp `get` land without one; a write that must be runnable passes its mode. Every
   caller is measured in the slice before the default moves.

9. **The new-mail notice is about unread mail:** `mail read` raises the mark to the message read,
   and reading or listing drops a held notice.

10. **A dropped contract's slot stays empty for 24 hours.** At most three rerolls a day, which bounds
    pay fishing and the mail it sends. Rejected: a JSC cost for a drop (nothing to buy yet makes coin
    cheap); leaving it free.

11. **The current contract names its job:** `client — kind — target — pay`.

12. **A surname ending in `s` takes only an apostrophe** in a business name (`Norcross' Tea Room`,
    `NORCROSS-TEA-ROOM`), the rule homes already follow.

13. **Routers and switches draw names from their own pools,** so a switch is never `dist-rtr` and a
    router never `switch-core`.

14. **A contract box's database is a company's:** its archetype is drawn from the `corporate`
    category (helpdesk, CRM, stock), never a home's or a shop's.

15. **No two offers on one board share a target stem** (the current contract counted): the board
    skips a candidate number whose stem is already there.

16. **One name per contract gateway, `<stem>-gw`:** the prompt and its log lines say what the scan
    says. Whether other AP gateways have the same split is measured in the slice.

17. **A network you hold a lease on in your current town is always in the scan,** beside the 2–3
    drawn, so getting home takes one scan.

18. **rideit.io says where you are:** the ticket page opens with `You are in <town>.` and the `*`
    stays a bullet.

19. **nmap lists ports in ascending order** in every table.

20. **hydra names each service's secret:** "attacking its community string" for snmp, redis keeping
    "the store's own password".

21. **ftp `help` drops "Commands may be abbreviated."** `dir` and abbreviations stay unsupported.

22. **ftp's banner is the box's own vsftpd version,** the one `nmap -sV` reports.

23. **`dig @<gateway> axfr` answers `; Transfer failed.`** as real dig does for a server that answers
    queries but holds no zone to hand over.

24. **A `--local` fire on any box asks with the `--local` usage.**

25. **chmod's invalid mode gets a hint line:** `chmod: modes are symbolic here, e.g. u+x or go-w`.
    Octal stays unsupported.

26. **A file that is no game binary answers `cannot execute binary file: Exec format error`** (exit
    126), by path or by bare name from a `PATH` directory, so the vault program says it cannot run
    rather than that it is not there. `--open` stays unbuilt: `strings` is the way in.

27. **lynx follows a typed link number:** a digit outside a field opens a
    `Follow link number:` prompt; Enter follows it, Escape cancels.

28. **`help` shows each synopsis's first line, cut at 40 characters with `…`;** `man` keeps the whole.

Out of scope, staying in the backlog: coins having nothing to buy (the buyit.io grill).

---

## Slice plan

**Delivery:** seven independent PRs against `main`, each branched after the one before merges (every
one bumps the version, so two in flight would conflict on `package.json`). No stack. Every slice is
a **behavior change**: load `tdd`, `testing`, `functional` and `refactoring` before code;
`mutation-testing` once at PR readiness, on the slice's changed lines; `front-end-testing` for slice
7. Each slice's acceptance criteria are shown to the owner before its first test. No browser run per
slice: one run at close-out covers them all.

### Goal

Every friction and inconsistency left from the 2026-11-20 prod playthrough reads right to a player,
as decided in 1–28 above, and leaves the backlog.

### Pre-PR gate, every slice

`npm run typecheck`, `npm run lint`, the full unit suite, `npm run build` (its `checkBudgets` is the
bundle ceiling; raise it for a slice's growth, and re-measure a timing FAIL idle), the slice's
wire-checks against `vercel dev` + local supabase when it touches `api/` or a migration, run before
mutation (Stryker takes `vercel dev` down), then mutation on the changed lines. Version bump in
`package.json` and `package-lock.json`. Items fixed leave `docs/backlog.md`; an as-built doc that
states the old behaviour is corrected in the same PR.

### Slice 1: the mysql prompt takes bare numbers, double quotes and comparisons, and `DELETE` prints one line

**Decisions:** 2, 3. **Branch:** `feat/mysql-values`, v0.488.0.
**Path:** `mysql>` line → `parseStatement` (`core/mysql/statements.ts`) → `matchesWhere` / the `SET`
writer → output lines; the same module answers on the server for a remote box.
**Acceptance criteria:**
- `SELECT * FROM t WHERE id=21`, `WHERE name="ann"` and `WHERE id='21'` return the same row.
- `UPDATE t SET score=2940 WHERE id=21` changes the row as `score='2940'` does.
- `WHERE score > 2500` returns the rows above 2500 compared as numbers (`900` is not above `2500`);
  `!=`, `<>`, `<`, `<=`, `>=` likewise; text compares as text.
- `AND` still joins conditions; `OR`, `LIKE`, `IN` stay `ERROR 1064`.
- `DELETE` prints `Query OK, N row(s) affected (0.00 sec)` alone; `UPDATE` keeps `Rows matched`.
**RED:** `statements.test.ts` cases for each line above, through the module's public answer.
**Wire-checks:** `testMysqlQuery`, `testMysqlMutate`, `testMissionMysql`.

### Slice 2: mail reads right: several deletes at once, local dates, a fitted sender column, a `save` that reports, an honest new-mail notice, and new files without an execute bit

**Decisions:** 4–9. **Branch:** `feat/mail-tidy`, v0.489.0.
**Path:** `mail` (`core/commands/mail.ts`) → emailit client/server; `checkMail` + `heldMail`
(`ui/state.ts`); `defaultFilePermissions` (`core/filesystem/defaultPermissions.ts`) and its callers.
**Acceptance criteria:**
- `mail delete 3 5 10-12` deletes those five; `mail delete 3 99` deletes nothing and says
  `mail: no message 99`; a reversed or empty range is refused the same way.
- List dates and the `Date:` header show the player's local time; the man page stops saying UTC.
- The sender column is the width of the longest sender listed, at most 30, a longer one cut with `…`;
  every date in a listing starts in the same column.
- `mail save 2 notes.txt` prints `"notes.txt" <lines>/<bytes>`.
- A file made by `>`, `mail save` or ftp `get` lists without an `x` for any tier; one copied by `cp` or
  carried by `scp` keeps its source's mode; apt-installed binaries are untouched. **Measure first:**
  every caller of `defaultFilePermissions` and every write without permissions, and whether anything
  (a tutorial, a mission check, `resolveCarried`) relies on a fresh file being runnable.
- After a new message arrives, `mail read <n>` of it means no "You have new mail." follows; a notice
  held while a sub-shell ran is dropped if the mail is listed or read before the shell is idle.
**RED:** `mail.test.ts` for delete, dates (fixed TZ in the test), column and save;
`defaultPermissions`/`ls` tests for the mode; a `state` test for the notice.
**Wire-checks:** `testMailRead`, `testMailAttach`, `testMailSpool`, `testFtpSession`.

### Slice 3: the contract board: a dropped slot waits 24 hours, the current contract names its job, and no two offers share a target

**Decisions:** 10, 11, 15. **Branch:** `feat/hireme-board-tidy`, v0.490.0.
**Path:** board read → `hireme_post_offers` (a new migration) → `contractBoard.ts` render; the offer
draw in `core/hireme/contracts.ts` / `api/network.ts`.
**Acceptance criteria:**
- Accept then drop: the board shows one fewer offer until 24 hours after the drop, then refills; three
  drops in a day leave an empty board until the first one's 24 hours pass.
- The current contract reads `client — kind — target — pay`, the kind in the offer line's wording.
- No board ever shows two offers (or an offer and the current contract) with the same target stem.
**RED:** `contracts.test.ts`/`contractBoard.test.ts`; the 24-hour rule proven on the wire.
**Wire-checks:** `testHireme`, `testHiremeBoard`, `testHiremeBoardRoot`, extended for the drop wait.
**Migrations:** dev first, then prod after merge (link → push → unlink).

### Slice 4: the world's names read right: possessives, router and switch names, company databases, one name per contract gateway

**Decisions:** 12, 13, 14, 16. **Branch:** `feat/world-names-tidy`, v0.491.0.
**Path:** `generation/world.ts` (`businessSpelling`/templates), `generation/gatewayHostname.ts`,
`generateHomeLan.ts`, `generateDeepLayer.ts`, `databaseApp.ts`, the prompt name in `ui/state.ts` and
`resolvePublicTarget.ts`'s hostname.
**Acceptance criteria:**
- A business of a surname ending in `s` is `Norcross' Tea Room`, ESSID `NORCROSS-TEA-ROOM`; other
  surnames keep `'s`.
- Every router's name comes from the router pool and every switch's from a new switch pool, on the
  home LAN and every deep layer.
- A contract box's database is one of the `corporate` archetypes.
- A shell on a contract gateway shows `root@<stem>-gw`, and its log lines name it so. **Measure
  first** whether a home AP gateway has the same split; fix it the same way if so.
**RED:** generator tests per rule; `landmarks.test.ts` fingerprints are expected to move and are
re-pinned in the same PR, with the measured count of networks and places renamed.
**Wire-checks:** `testMissionMysql`, `testMissionFtp` and the hireme set, for the renamed gateway.
**Note:** this re-rolls names on prod; only test accounts and a bot play there.

### Slice 5: travel: networks you hold a lease on are always in range, and rideit.io says where you are

**Decisions:** 17, 18. **Branch:** `feat/travel-home-tidy`, v0.492.0.
**Path:** `resolveOccupiedEssids` (server, adds the caller's leased ESSIDs in their town) →
`generateWifi` (always lists them) → `nmcli`; `rideit/pages.ts` ticket page.
**Acceptance criteria:**
- Back in a town, the first `airodump-ng` lists every network there the player holds a lease on,
  besides the 2–3 drawn; a leased network in another town does not show.
- The ticket page opens with `You are in <town>.` for the reader's standing town.
**RED:** `generateWifi.test.ts`, `pages.test.ts`; the lease on the wire.
**Wire-checks:** `testTravel`, `testSameLanOccupiedEssids`.

### Slice 6: shell commands say the right thing

**Decisions:** 19–26. **Branch:** `feat/shell-wording-tidy`, v0.493.0.
**Acceptance criteria:**
- `nmap` lists ports in ascending order in every table (own LAN, public, deep, `-sV`).
- `hydra <host> snmp` says it is attacking the community string; redis is unchanged.
- ftp `help` opens with `Commands are:`.
- ftp's `220` banner shows the version `nmap -sV` reports for that box's vsftpd.
- `dig @<gateway> axfr` prints `; Transfer failed.`; a box with no DNS at all keeps its refusal.
- `msfconsole --local <cmd>` fired blind on a box not the player's own asks with
  `msfconsole --local <command> <path>` (or `<local:remote>` for a write).
- `chmod 644 f` prints `invalid mode` and then `chmod: modes are symbolic here, e.g. u+x or go-w`.
- Running a file that is no game binary, by path or by bare name from a `PATH` directory, prints
  `bash: <token>: cannot execute binary file: Exec format error` with exit 126; a missing path keeps
  `No such file or directory`.
**RED:** each command's test file. **Measure first:** where ftp's version can come from at connect
time (the session's server answer or the box's manifest).
**Wire-checks:** `testFtpSession`, `testLocalExploitTraces`, `testCrossPlayerLocalExploit`.

### Slice 7: lynx follows a typed link number, and `help` fits the screen

**Decisions:** 27, 28. **Branch:** `feat/lynx-help-tidy`, v0.494.0.
**Acceptance criteria:**
- In lynx, a digit outside a field opens `Follow link number: <digits>` on the bottom line; Enter
  follows that link, Escape cancels, a number with no link says so and follows nothing; the key hint
  mentions it.
- `help` shows each synopsis's first line, cut at 40 characters with `…`, and every description
  starts in one column; `man` still prints the whole synopsis.
**RED:** `Lynx.test.tsx` (jsdom + `@solidjs/testing-library`), `help.test.ts`.

### Close-out

One browser run covering every slice on a fresh player (the e2e skill), the findings appended here,
the backlog's "Prod playthrough findings" Friction and Small inconsistencies lists removed (the entry
keeps a line naming this work), a status entry in `project-status.md`, a valleynews `/dev` story, and
this plan deleted.
