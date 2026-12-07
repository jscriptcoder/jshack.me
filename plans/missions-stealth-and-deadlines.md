# Plan: missions stealth and deadlines

**Status:** Grilled 2026-12-07. Slice 1 shipped (v0.500.0, #823, merged 2026-12-07). Slice 2 shipped
(v0.501.0, #824, merged 2026-12-07). Close-out not started.

The second and third missions follow-ups in `backlog.md` ("missions — deferred": "a job that cares
about stealth, deadlines"), taken in the order the recognition grill set. Recognition left one
question for them: what a stealth or deadline failure costs. Both answer it the same way, as a
lost job that counts as a drop.

Facts the decisions rest on (measured 2026-12-07):

- **A mission box is born with empty live logs**: `access.log`, `auth.log` and `kern.log`
  always, and `vsftpd.log`, `mysql.log`, `snmpd.log` or `redis.log` when it serves those
  (`missionKeyBoxFs.ts`). logrotate ran at the world's epoch. A black-hat box has no `.1` beside
  them; only forensics and incident-response boxes, both white-hat, are laid one.
- **Only players write lines on a mission box**: a login, a failed try, a scan, a fetch, a query,
  a reboot. No NPC traffic reaches a live log there. Each line names the vantage the act came from.
- **Every route roots the box it lands on**, so on a two-hop job the front box always ends
  rooted. The gateway (except on a portforward job) and the decoys cannot be rooted.
- **A root can empty a file** with the shell's `>`.
- **Game time is real time** (`worldClock.ts`, a day is 86,400,000 ms).

---

## Grill record

All confirmed by the owner on 2026-12-07. Question 1 was put on its own; the owner then asked for
the remaining recommendations as one list, and accepted it whole.

### Stealth

1. **Stealth is a condition on existing black-hat jobs**, never a kind of its own, and never on
   white-hat work (a white-hat contractor works for the owner and has nobody to hide from).
   Rejected: a new "clean our logs" kind (a cleanup job with a black hat on) and only the two
   narrow twists the backlog named.
2. **Every black-hat kind can carry it but a takedown**: sabotage, and a chain job whose last step
   is a takedown, never draw it. A box that does not boot cannot be read, and an outage announces
   itself.
3. **Drawn from the number**, on a stream of its own (`mission-stealth-<n>`), for one eligible job
   in four. No contract's other draws move; accepted jobs that land in the share turn stealthy,
   which costs nothing while prod has only test players and a bot.
4. **The client's test: `/var/log` reads exactly as the box was born.** Every log it was born
   with is present and empty, and no file was added. Removing a log tells as surely as leaving
   lines in it.
5. **The boxes in scope are the ones the job needs rooted**: the target, the front box on two-hop,
   the router on a portforward job. Never the gateway otherwise, never a decoy: a contractor
   cannot root them, and every scan of the address lands on the gateway.
6. **Any line counts, whoever left it**, the shared-network rule every state-proof job already
   has. A stranger holding the address can give a contractor away.
7. **The logs are read only when the mail would otherwise pay**: the right key, login or state.
   A mail without the proof never reads them.
8. **One shot.** Dirty logs on the paying mail: the client answers "They know someone was in. The
   deal is off.", and the job closes `abandoned`, nothing paid, counting as a drop for standing and
   holding its board slot 24 hours like one. A later mail gets "We have no contract with you."
   Rejected: clean up and resend, which makes stealth extra steps that can never fail.
9. **The words.** The kind gains a suffix: `<Client> — retrieve an access key, unseen — §…`, the
   same in the current-contract block. The briefing adds "Nobody there can know anyone was in. If
   they find out, the deal is off." It never mentions logs.
10. **Pay: 1.5× the kind's drawn pay**, to the nearest 50.
11. **Grade: one higher, at most 3.** An unknown contractor never sees a stealth job, a known one
    sees single-box stealth, a trusted one sees them all.
12. **`hireme.ts show` prints `Stealth: yes`.**
13. **Stealth is discipline, not finesse**: the logs are born empty, so cleaning them is emptying
    them. The skill is rooting every box in scope, cleaning the inside box before the front box,
    not logging in again, and mailing last. Set aside: a box born with a live log of its own, so
    the contractor must cut only their own lines (the harder version); a hidden listener that must
    not show in `ps`; the tamper job's `audit_log` table; the gateway's logs; white-hat stealth.

### Deadlines

14. **A deadline is a condition too**, on black-hat and white-hat jobs alike (incident response
    is the natural white-hat case).
15. **Drawn on `mission-deadline-<n>`**, one job in four, independent of stealth, so about one
    black-hat job in sixteen carries both.
16. **Real hours from the accept**: 2 on a single-box job, 4 on a two-hop one (chain and
    incident-response jobs included). Tuned at the close-out run if need be.
17. **Stored, not scheduled**: the accept writes a `due_at` (null with no deadline). The store
    closes an overdue job in the same transaction as every read: the board read, accept, drop and
    the proof mail. No scheduler.
18. **Missing it costs what a blown stealth job costs**: closed `abandoned`, counting as a drop,
    its slot held 24 hours, and the client's "Too late. The deal is off." mailed when it closes. A
    state-proof job is judged only by a mail sent in time; a box that reads right with no mail
    counts for nothing.
19. **The words.** The offer reads `…, within 2 hours`; the briefing gives the absolute due time;
    the current-contract block shows the due time and the time left.
20. **Pay: another half of the base pay**, so a job with both conditions pays 2×. **Grade: one
    higher, at most 3**, as stealth's.
21. **Set aside**: a listener that must survive a later check (pay after a delay), a late fee
    instead of the job lost, an extension.

### Delivery

22. **Two slices, one plan.** Slice 1, stealth: the terms, the grade, the log test at the client's
    door, and a store function that closes a blown job and lands its reply in one transaction.
    Slice 2, deadlines: `due_at`, the overdue close, the due time on the board and in the
    briefing. Each slice's migration goes to dev and prod before its merge. One browser run at the
    close-out covers both.

## Facts the plan rests on (measured 2026-12-07)

- **The client's door is one function**, `answerClientMail` (`core/missions/clientMail.ts`). `decide`
  turns the mail and the sender's jobs into a decision; each state-proof kind then reads its box
  (`readTargetBox`, `readFrontBox`, `readRouter`, wired in `emailit/handleResolveMail.ts`) and
  answers a miss; everything that falls through reaches one `store.complete`. So the stealth test
  goes in one place, just before `store.complete`, for every kind at once.
- **The readers materialize a box from its journal**: `generatedLanBox(findPatches, essid,
  address, findMissionFiles)` for the key-box slot and the front box, `materializeApGatewayFs`
  for the router. The same calls with no patches give the box as born, the reference the test
  compares `/var/log` to.
- **`hireme_drop` already does what a blown job needs**: under the handle's lock it turns the
  accepted row `abandoned` with `closed_at`, and lands the client's mail, in one transaction
  (`20261102000000_hireme_contracts.sql`). A blown job is a drop with other words, so slice 1 needs
  **no migration**; the 24-hour held slot and the standing cost follow from `abandoned` alone.
- **Terms are one pure function**, `missionTerms(n)` (`core/missions/missionTerms.ts`), read by
  the board, the briefing, the door and `hireme.ts show`. Wrapping it (the kind's suffix, the pay)
  reaches every reader at once.
- **The grade is `missionGrade(n)`** (`missionShape.ts`), read only by `drawCandidates`
  (`hireme/contracts.ts`).
- **A board that runs short of draws.** `MAX_DRAWS` is 5 rounds of 3. Grade 1 is about 63% of
  numbers today; a stealth draw on about half of them (the eligible black-hat ones) lowers it to
  about 55%, and deadlines on a quarter of all jobs to about 41%. At 41%, 15 draws yield fewer
  than three grade-1 jobs about once in 50 reads (estimated, not measured). Each slice measures it
  and raises `MAX_DRAWS` until an unknown board fails to fill no more than once in 10,000 reads,
  as today.
- **The store has no clock of its own for a deadline.** `hireme_accept` stamps `accepted_at =
  now()` in SQL; the briefing is composed in TS before the call. So the server computes `due_at`
  once and passes it in, and the briefing quotes the same value.

---

## Slice 1: stealth (v0.500.0)

**Value:** a known contractor is offered black-hat jobs that must be done unseen, at 1.5× pay; a
contractor who leaves their lines behind loses the job and a point of standing.

**Acceptance criteria**

1. `missionStealth(n)` is true for about a quarter of eligible numbers (measured over 20,000), and
   never for a white-hat kind, a sabotage job, or a chain job whose last step is a takedown. No
   other draw of any number moves (`missionShape`, `missionTerms` without the condition, keys,
   files).
2. A stealth job's kind reads `<kind>, unseen` everywhere the kind shows (offer line, current
   contract, drop page), and its pay is 1.5× the drawn pay, rounded to the nearest 50.
3. `missionGrade` is one higher on a stealth job, at most 3. An unknown board posts none.
4. The briefing carries `Nobody there can know anyone was in. If they find out, the deal is off.`,
   before its closing lines, and never names a log, a path or a tool.
5. On a mail that would otherwise pay a stealth job, the client compares `/var/log` on every box
   in scope (the target; the front box on two-hop; the router on a portforward job) with the box
   as born: the same files, each with the same content. Any line, an added file, or a removed log
   is "seen". A box in scope that no longer boots is "seen".
6. Seen: the job closes `abandoned` through `hireme_drop`, nothing is minted, and the reply is
   `They know someone was in. The deal is off.` under `Contract: <target>`. The board then shows
   no current contract, standing counts it as a drop, and its slot is held 24 hours. A later mail
   to that client gets `We have no contract with you.`
7. Clean: the job completes and pays as today.
8. A mail without the proof (no key, wrong key, the box not yet right) never reads the logs and
   answers as today.
9. `hireme.ts show` prints `Stealth: yes` on a stealth number.

**Shape**

- `core/missions/stealth.ts`: `missionStealth(n)` on `mission-stealth-<n>` (kind eligibility from
  `missionKind` and `chainFinal`), and `logsAsBorn(born, now)`, comparing the two trees under
  `/var/log`.
- `missionTerms` becomes a wrapper over today's body (renamed, unexported), adding the suffix and
  the pay. `missionGrade` adds one for stealth, capped.
- The briefing line in `hireme/contracts.ts` beside the two-hop line.
- `TargetBoxRead`'s `up` gains `born: Directory`, filled by the three readers with the same
  materialization over no patches. `answerClientMail` gains a `stealthMiss` step before
  `store.complete`, reading the boxes in scope (reusing a read the kind already made).
- `ClientMailStore` gains `drop`, wired to `hireme_drop` in `api/` beside `complete`.
- Measure the board's fill and raise `MAX_DRAWS` if needed (above).
- Bundle: `missionTerms` and `missionShape` ship, so the draw and suffix cost a few hundred bytes;
  `logsAsBorn` is server-only.

**TDD**

- RED → GREEN in this order: `missionStealth` eligibility and share; the terms wrapper (suffix,
  pay rounding at a value ending in 25); `missionGrade` with stealth; `logsAsBorn` (equal; a line
  added; a file added; a log removed; an emptied log on a box born empty is clean);
  `answerClientMail` on an in-memory store for a key job (clean pays, seen drops with the reply,
  no key never reads), a two-hop job (front box dirty is seen), a portforward job (router dirty is
  seen), a tamper job (records right but seen), a target that does not boot (seen); the briefing
  line; `show`.
- Before GREEN on the door, confirm on the real journal that a root's `> /var/log/auth.log` on a
  mission box sticks against a later line written under the network's writer key (patches are
  whole-file and the newest row wins), and that a line written after it appends to the emptied
  file.
- Wire-check: `scripts/testMissionStealth.ts` against `vercel dev` + supabase. Stage an accepted
  stealth key job with the service role; log in through its route (the login itself writes
  `auth.log`), read the key and mail it: the job is `abandoned`, the wallet unchanged, the reply
  as above. A second stealth job: log in, read the key, empty the logs as root, mail it: paid at
  1.5×. A stealth tamper job with the records right but a dirty log: blown. The other mission
  wire-checks stay green.
- Mutation gate at the end: Stryker on `stealth.ts`, `missionTerms.ts` and `clientMail.ts` scoped
  to the changed lines, `missionShape.ts` scoped to `missionGrade`, json reporter.

**Gates:** `npm run typecheck`, `npm run lint`, `npm run test:run`, `npm run build`, version bump
in `package.json` and `package-lock.json`. No migration.

**As built (#823).** The client's door reads the logs only once the job itself checks out, so a
miss leaves the job open, dirty logs and all. A blown job closes through the existing `hireme_drop`
(`ClientMailStore.drop`), so no migration. `generatedLanBox` hands back the box as born (`born`)
beside the box as it stands, and `logsAsBorn` compares the two `/var/log` subtrees. `MAX_DRAWS`
went from 5 to 7: an unknown contractor's board keeps only grade-1 draws, about 54% of them, and 5
rounds left 34 of 20,000 boards short. Ten older mission wire-checks had fixed fixtures that now
landed on unseen jobs, which their own logins blew; their finders now skip unseen jobs, as the unit
fixtures do. Evidence: `testMissionStealth` 8 of 8, the other 37 mission and hireme wire-checks
green; mutation 186 killed, 1 timeout, 5 survived of 192, every survivor equivalent or unreachable.
Carried risk: `testMissionPay` crashed twice in seven runs at its key-offer lookup (40 board reads
for a key job, about 5% of grade-1 offers); its retry count is unchanged.

---

## Slice 2: deadlines (v0.501.0)

**Value:** some jobs, black-hat and white-hat, must be finished within hours of the accept, at
extra pay; missing the deadline loses the job and a point of standing.

**Acceptance criteria**

1. `missionDeadlineHours(n)` is 2 on a single-box job and 4 on a two-hop one for about a quarter of
   all numbers (measured over 20,000), on `mission-deadline-<n>`, independent of stealth; null
   otherwise. No other draw moves.
2. A deadline job's kind gains `, within 2 hours` (or 4), after `, unseen` when both apply. Pay:
   the drawn pay plus half of it per condition (2× with both), rounded to the nearest 50.
   `missionGrade` is one higher per condition, at most 3.
3. Accepting a deadline job stores `due_at` = the server's now plus the hours; the briefing says
   `You have until <HH:MM> UTC on <D Month>. After that, the deal is off.` with that same value.
   No deadline, `due_at` null and no line.
4. The current-contract block shows `Due <HH:MM> UTC · <h>h <m>m left` on a deadline job.
5. Past `due_at`, the next board read, accept, drop or mail by that handle closes the job
   `abandoned` (counting as a drop, its slot held 24 hours) and lands the client's
   `Too late. The deal is off.` under `Contract: <target>` in the same transaction. Exactly one
   such mail per job, whichever door closes it.
6. A mail that arrives late is answered by that mail alone: the client's door sends nothing more.
   A state-proof job whose box reads right but got no mail in time is lost.
7. A mail in time completes as today (and on a stealth job, the stealth test still applies).
8. `hireme.ts show` prints `Deadline: 2 hours` (or 4).

**Shape**

- `missionDeadlineHours` beside `missionStealth`; the terms wrapper and `missionGrade` take both
  conditions.
- **Migration** `supabase/migrations/20261210000000_hireme_deadlines.sql`: `hireme_missions`
  gains `due_at TIMESTAMPTZ` and the late mail's `late_sender`, `late_subject` and `late_body`
  (composed by the server at accept, since the store cannot word a client's reply), all null
  without a deadline. A helper `hireme_close_overdue(handle)` closes overdue accepted rows and
  lands their mail; `hireme_post_offers`, `hireme_accept`, `hireme_drop` and `hireme_proof_open`
  call it first, under the lock they already take. `hireme_accept` gains `due_at` and the late
  mail; `hireme_proof_open` reports which jobs it just closed late, so the door stays silent; the
  board reply's `current` gains `due_at`. Applied to **jshack-dev and jshack-prod before the
  merge**, since the merged code sends the new arguments and reads the new fields.
- `boardSchema`, the accept door and `contractBoard.ts` carry `dueAt`; the time left is computed
  at render from the server's clock.
- Measure the board's fill again and raise `MAX_DRAWS` if needed.

**TDD**

- RED → GREEN: `missionDeadlineHours` share and hours; terms with one and both conditions (kind,
  pay); `missionGrade` with both; the briefing line; `contractBoard.ts` (due line, minutes
  rounding, no line without a deadline); the accept door passing `due_at` and the late mail; the
  client's door staying silent on a job its open closed late.
- Wire-check: `scripts/testMissionDeadline.ts`. Accept a deadline job through the board; read
  `due_at` (now plus the hours); stage it overdue with the service role; a board read closes it,
  one `Too late` mail lands, the row is `abandoned`, standing drops. Again with the proof mail as
  the closing door: one mail only, nothing paid. A job mailed in time pays the 1.5×. Two reads at
  once close it once. `testMissionBoard` and `testMissionPay` stay green.
- Mutation gate at the end: Stryker on the changed lines of the stealth/deadline module,
  `missionTerms.ts`, `contracts.ts`, `contractBoard.ts` and `clientMail.ts`, json reporter.

**Gates:** as slice 1, plus the migration on dev, the wire-check green, the migration on prod,
then the merge.

**As built (#824).** The door is handed the server clock, and `dueAt` is counted once at accept, so
the briefing and the store agree to the millisecond; `hireme_accept` is STRICT, so no deadline goes
as empty strings. `hireme_close_overdue` takes the handle's row lock itself, because
`hireme_proof_open` took none, and sets `closed_at = due_at`, so the held slot runs a day from the
deadline. A late proof mail answers `late` in the open's reply and the client's door returns
without a second mail. The white-hat briefings carry the deadline line too. `MAX_DRAWS` went from
7 to 11: an unknown contractor's board keeps about 40% of draws, and 11 rounds leave one read in
about 44,000 short (measured over 400,000 boards). `testMissionBoard` and `testMissionStealth` had
fixed fixtures that landed on deadline jobs; their finders skip them, as the unit fixtures do. A
`resolveHttpFetch` board test had passed by luck (its fake store forgot earlier posts and
`Ref: ref19` contains `Ref: ref1`); the fake now keeps what it posted. Evidence:
`testMissionDeadline` 10 of 10, the other 39 mission, hireme and mail wire-checks green; mutation
189 killed, 5 survived of 194, every survivor equivalent or on unchanged lines. Deviation: the
migration drops the old seven-argument `hireme_accept`, so accepting on prod failed between the prod
push and the merge's deploy; the owner chose that short gap over keeping both signatures.

---

## Close-out

One browser run with fresh players, the stealth and deadline numbers staged with the operator
script: a stealth job blown by the login's own line, one done clean (the inside box emptied before
the front box), a deadline job finished in time, and one closed late by a board read. Record the
findings, update `missions-architecture.md` (a "Stealth and deadlines" section, the door's table,
"What follows"), `project-status.md` and `backlog.md`, announce on valleynews.io `/dev`, retire
this plan.
