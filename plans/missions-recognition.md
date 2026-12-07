# Plan: missions recognition

**Status:** Grilled 2026-12-07. Slice 1 shipped (v0.498.0, #821, merged 2026-12-07). Slice 2 in
progress.

A finished contract is a `completed` row in `hireme_missions` and a payment in the mint's ledger,
and nothing else: no player, and no board, remembers it. Legacy had no reputation either
([`mission-ideas/mission-loop.md`](../docs/mission-ideas/mission-loop.md): "No code tied
completion to money, reputation, XP, unlocks or a completed-missions history"). This is the first
of the missions follow-ups in `backlog.md` ("missions — deferred", "Recognition for completed
jobs"), taken first because the ones after it, stealth and deadlines, are about what a contractor
stands to lose besides pay, and harder templates want something to open them.

---

## Grill record

All confirmed by the owner on 2026-12-07. Questions 1 and 2 were put one at a time; the owner then
asked for the remaining recommendations as one list, and confirmed it whole.

1. **Recognition is the first missions follow-up.** Then stealth and deadlines, then the new
   templates (deep chains and switches, the library route); believable filler and the forensics
   decoys fill any gap. Each kind's twists fold into the follow-up they belong to (a listener that
   must survive into deadlines, a hidden one into stealth).
2. **Recognition is both mechanical and seen.** Finished jobs earn standing; the board reads it to
   decide what it offers, and it shows in public. Rejected: a public record alone (status with no
   teeth) and a hidden number alone (gives harder work, but nobody knows who is good).
3. **Standing belongs to the emailit.io handle**, the contractor hireme already keys on. Whoever
   holds the mailbox holds the board, and so works at its standing. Whoever holds a board's
   address can drop its job, and that drop costs the handle standing: accepted, as the address
   being the key is.
4. **Standing is derived, not stored**: counted from the handle's own `hireme_missions` rows on
   each board read. No new table, no backfill, nothing to drift; completions already on prod count
   from the first day.
5. **One rule: standing = completed − dropped, floored at 0.** Every completion counts one,
   whatever its kind or pay. A burned offer, or an accepted job never finished, costs nothing.
   What a stealth or deadline failure costs is for their own grills.
6. **One standing for black-hat and white-hat work.** Standing per hat waits for a second,
   darknet operator.
7. **Standing changes which jobs a board offers, never a job's terms.** Pay stays a pure function
   of the contract number. A job has a grade: **1** a single box, **2** two hops, **3** a chain or
   incident-response job. A board offers jobs of its standing's grade or lower, in the mix the draw
   already makes, by rejecting candidates in `drawCandidates` as it rejects a repeated target.
   Later templates get their grade in their own grills.
8. **Three ranks:** **unknown** (standing 0–2, grade 1), **known** (3–7, up to grade 2),
   **trusted** (8 and up, up to grade 3). No empty top rank waits for templates not yet built.
9. **Offers already posted stay** when standing moves either way; only the next top-up follows it.
10. **The board shows one line**, `Standing: known · 5 contracts completed`, above the current
    contract. Nothing explains the thresholds or that a drop costs standing, and no mail is sent
    when the rank changes: the player finds out by playing.
11. **hireme.io gets a public `/contractors` page**: the top 20 handles by standing, each as
    `handle@emailit.io` with its rank and completed count, linked from the front page, answered
    by a function as `/apply` is (so a root's file at that path is never read). No opt-out: a
    famous contractor is a known mailbox to crack, and behind it a board to take over.
12. **The store's board reply gains the completed and dropped counts**: one migration, on dev and
    prod before the merge, since the new code reads the new field.
13. **Two slices.** Slice 1: standing on the board (derived, the standing line, grade gating), with
    the `testMissionBoard` wire-check extended. Slice 2: the `/contractors` page and its link. One
    browser run at the close-out covers both.

## Facts the plan rests on (measured 2026-12-07)

- **A job's kind, pay and hops are pure functions of its number** (`missionKind`, `missionTerms`,
  `missionTopology` in `core/missions/`). Two-hop is `missionTopology(n).frontBoxOctet !== null`;
  a chain or incident-response job is always two-hop. So a grade is a pure function of the number
  too, and needs nothing stored.
- **The grade mix over random numbers** (20,000 draws): grade 1 **63.2%**, grade 2 **25.8%**,
  grade 3 **11.0%**. An unknown board keeps about five draws in eight. `readBoard` offers a short
  board up to `MAX_DRAWS` (5) rounds of `BOARD_SLOTS` (3) draws, so an unknown board fails to fill
  three slots about once in 10,000 reads, and then only until the next read. No change to the
  limits.
- **The board is read through one store function**, `hireme_post_offers` (latest definition in
  `20261205000000_hireme_drop_waits.sql`). `readBoard` calls it first with no candidates, then
  with each round of draws. Its JSONB reply (`offers`, `current`, `waiting`) is parsed by
  `boardSchema` in `core/hireme/contracts.ts`. Accept and drop reread the board through the same
  path, so one new field reaches every board page.
- **`drawCandidates` already rejects candidates**: one whose target stem the board or an earlier
  draw names. The grade check goes in the same loop.
- **`contractBoardPage`** (`core/hireme/contractBoard.ts`) builds the page from
  `{ handle, address, current, offers, notice }`, on the server only. Neither slice costs bundle
  bytes, except slice 2's front-page link.
- **hireme.io's front page is a planted file** (`HIREME_FRONT_PAGE` at `index.html` and `apply`,
  `generation/fixedSiteFs.ts`), so the link changes the fixed site's base tree: the guardian
  restores it like any other file. **`/apply` is answered by a function** in
  `network/resolveHttpFetch.ts` (`target.essid === HIREME_NETWORK`, a POST only) before any file
  is read. `/contractors` is a GET matched the same way.
- **The wire-checks stage offers by inserting rows** with the service role (`offerOn` in
  `testMissionBoard.ts`; `testMissionTwoHop`, `testMissionChain` and `testMissionIncident` the
  same), never through a board draw, so gating breaks none of them.
- **The operator's `scripts/hireme.ts post`** draws its own three numbers and calls the store
  directly. It stays ungated: it is a staging tool, like `accept --number`, not a player's board.

---

## Slice 1: standing on the board (v0.498.0)

**Value:** a contractor sees their standing on their board, and the board offers harder work as
it rises: two-hop jobs at three net completions, chain and incident-response jobs at eight. A drop
sets it back.

**Acceptance criteria**

1. Every board page (a read, and the page after an accept or a drop) shows
   `Standing: <rank> · <n> contracts completed` under the welcome heading, above the current
   contract. `n` is the handle's completed count, `1 contract completed` when it is one.
2. Standing is `completed − abandoned` over the handle's own rows, never below 0. Offered,
   burned and accepted rows count for nothing.
3. Rank: **unknown** at standing 0–2, **known** at 3–7, **trusted** at 8 and up.
4. A top-up posts only jobs whose grade is at most the rank's: grade 1 for unknown, 2 for known,
   3 for trusted. A rejected draw fills no slot, and an unknown board still fills to three.
5. Offers already on the board stay when standing changes. After a drop takes a known handle
   down to unknown, its two-hop offer stays until it turns over; the next top-up is grade 1 only.
6. The current contract, accept, drop and the drop page behave as today.
7. Nothing on any page explains the ranks, the thresholds or what a drop costs. No mail is sent
   when a rank changes.

**Shape**

- `missionGrade(missionNumber)` in `core/missions/missionShape.ts`, beside `missionTopology`:
  3 for a chain or incident-response kind, 2 for any other two-hop job, else 1.
- `core/hireme/standing.ts`: standing from `{ completed, dropped }`, and its rank as
  `{ name, maxGrade }`. Pure, one small module. Fold it into `contracts.ts` if it turns out
  shallow.
- `boardSchema` gains `completed` and `dropped`. `drawCandidates` takes the rank's `maxGrade` and
  skips a candidate above it, as it skips a repeated stem. `pageOf` passes the rank and the
  completed count to `contractBoardPage`, which gains a `standing` field.
- **Migration** `supabase/migrations/20261208000000_hireme_standing.sql`: `CREATE OR REPLACE
  FUNCTION hireme_post_offers`, same signature and lock, the reply gaining `completed` and
  `dropped`, counted under the handle's lock in the same transaction. Applied to **jshack-dev and
  jshack-prod before the merge**: the merged code reads the new fields, and a reply without them
  would fail `boardSchema` and leave every board blank.

**TDD**

- RED → GREEN in this order: `missionGrade` over numbers of known kind and hop count; standing and
  rank at the edges (0, 2, 3, 7, 8, and more drops than completions); `contracts.ts` through its
  board door with an in-memory store (a reply with counts, a `drawNumber` that yields above-grade
  numbers first and sees them skipped, an unknown board that fills, a known board keeping an offer
  posted earlier); `contractBoard.ts` for the line, singular and plural.
- Wire-check: extend `scripts/testMissionBoard.ts`. Insert completed and abandoned rows for a
  fresh handle with the service role and read the line (counts as stored, a drop lowering the
  rank); over several fresh unknown boards every posted offer is grade 1; a known handle's offers
  are grade 2 at most; two reads at once still leave three offers. The rest of the file stays green.
- Mutation gate at the end: Stryker on `standing.ts`, `missionGrade`'s file scoped to it,
  `contracts.ts` scoped to the changed lines, `contractBoard.ts`, json reporter.

**Gates:** `npm run typecheck`, `npm run lint`, `npm run test:run`, `npm run build`, version bump
in `package.json` and `package-lock.json`. Migration on dev, wire-check green, migration on prod,
then merge.

**As built (#821).** The floor at 0 was dropped: a standing below 0 ranks unknown exactly as 0
does, and the board shows the completed count, not the standing, so no page can tell them apart.
The fake board stores in `contracts.test.ts` and `resolveHttpFetch.test.ts` answer as trusted
boards by default, so the draws the older tests stage are never gated. The migration went to dev
and prod before the merge. Evidence: `testMissionBoard` 32 of 32; mutation 174 killed, 1 timeout,
5 survived of 180, every mutant on a changed line killed. Mutation here needs a scoped throwaway
vitest config: the whole suite's dry run times out at 5 minutes.

---

## Slice 2: the contractors' roll on hireme.io (v0.499.0)

**Value:** anyone can see who the valley's best contractors are, and so whose mailbox is worth
cracking.

**Acceptance criteria**

1. `GET http://hireme.io/contractors` (curl or lynx) answers a page listing up to 20 handles
   whose standing is at least 1, highest standing first, then most completions, then handle A–Z.
   Each line gives its position, `handle@emailit.io`, the rank, and `n contracts completed`.
2. A handle at standing 0 is not listed, whatever it completed. With nobody listed, the page says
   so (`No contractors yet.`).
3. hireme.io's front page links to it (`<a href="/contractors">`), and lynx follows the link.
4. The page is answered by a function, as `/apply` is: a root's file at that path is never read,
   and a hireme.io that cannot boot answers it no more than its front page.
5. Each fetch is a `GET /contractors` line in hireme's `access.log`.
6. There is no opt-out and no page per handle.

**Shape**

- A store function `hireme_contractors()`: one read, `EXECUTE` for `service_role` alone, the
  ranking and the limit in SQL, the rank names left to `core/hireme/standing.ts`. Migration
  `20261209000000_hireme_contractors.sql`, on dev and prod before the merge.
- `contractorsPage(rows)` in `core/hireme/pages.ts` beside the front page (server only, as the
  board is), and the front page's link. A GET route in `resolveHttpFetch.ts` beside `/apply`'s,
  with a dep that reads the store, wired in `api/network.ts`.
- The front page is a planted file, so check `landmarks.test.ts` and the guardian's baseline for
  hireme.io. The bundle grows by the link only.

**TDD:** RED → GREEN on the page (ordering, the limit, the empty roll, singular/plural), the route
through `resolveHttpFetch` on its in-memory deps (a function answer, a planted file at the path
ignored, the log line), then the front page's link. Wire-check:
`scripts/testContractorsRoll.ts`, which stages handles with rows, reads the roll, checks the order,
the limit and that a standing-0 handle is absent, and reads the access.log line. Mutation gate on
the page builder and the route's lines.

**Close-out:** one browser run on the local stack covering both slices. A fresh player applies,
and the board reads `Standing: unknown · 0 contracts completed` with grade 1 offers only. The
player completes one real job and the count rises. The service role then stages completions to
known and to trusted, and the boards offer two-hop, then chain or incident-response jobs. A drop
lowers the line. `curl hireme.io/contractors` and lynx through the front page's link show the
player ranked. Then: a "Recognition" section in `missions-architecture.md` (and the board's line in
`hireme-architecture.md`), the backlog item marked shipped, `project-status.md` gets its entry,
`public/llms*` updated if they describe the board, and valleynews `/dev` gets the announcement.
The plan is retired.
