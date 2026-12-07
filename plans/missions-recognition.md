# Plan: missions recognition

**Status:** Grilled 2026-12-07. Slices to be planned below.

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
