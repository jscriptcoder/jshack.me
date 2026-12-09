# Plan: missions live logs

**Status:** Grilled 2026-12-09. Slice 1 shipped at v0.502.0 (#826), slice 2 at v0.503.0 (#827),
both 2026-12-09. The close-out browser run passed; its one finding is fixed at v0.503.1 (#828).
Left: the close-out docs.

The next missions follow-up in `backlog.md` ("missions — deferred", "Stealth and deadlines", set
aside: "a box born with a live log of its own, so the contractor must cut only their own lines").
Stealth shipped as discipline, not finesse: a contract box is born with empty live logs, so the way
through an unseen job is `echo > /var/log/auth.log` on every box in scope. This makes it a skill:
the box was in use before the contractor came, an emptied log is as much a tell as a left line, and
the contractor must cut only their own lines.

Facts the decisions rest on (measured 2026-12-09):

- **A contract box is born with empty live logs**, laid by `missionKeyBoxFs.ts` (the key box and
  the front box): `access.log`, `auth.log` and `kern.log` always, and `vsftpd.log`, `mysql.log`,
  `snmpd.log` or `redis.log` when it serves those. No `syslog`, and no `.1` beside them except the
  `auth.log.1` a forensics or incident trail adds. A portforward job's router is built by
  `routerFs.ts`: `access.log`, `auth.log`, `kern.log`, `syslog`, and `snmpd.log` where its agent
  runs, plus rotations.
- **`logsAsBorn` (`core/missions/stealth.ts`) compares byte for byte** `/var/log` on the box as it
  stands against the box as born, the born box including what the server lays
  (`generatedLanBox`'s `born`).
- **Server-laid content dated from the offer already exists**: forensics and incident trails
  (`intruderLogs.ts`, `forensicsTrail.ts`), laid by `withMissionFiles`, dated from the contract's
  `posted_at`, which `findMissionFilesVia` (`api/network.ts`) reads off the contract's row.
- **`auth.log` on these boxes is readable by every tier** (`AUTH_LOG_PERMISSIONS`), so a guest
  reads it before rooting anything.
- **The player has the tools to cut**: `head`, `tail`, `wc` and `nano`. `grep` has no `-v`.
- **Ordinary boxes already carry believable history** (`generation/logHistory.ts`): rotations
  built from the box's own crontab, pages and database, dated at `WORLD_EPOCH`. Contract boxes do
  not use it.

---

## Grill record

All confirmed by the owner on 2026-12-09. Questions 1–8 were put one at a time; the owner then
asked for the remaining recommendations as one list, and accepted it whole.

1. **The follow-up is a contract box born with a live log of its own.** Chosen over a hidden
   listener, a new template (the library route, deep chains), and believable filler behind the
   doors.
2. **Fixed at birth.** The staff's lines are written once, all dated before the offer was posted,
   and never grow during the job; the contractor's lines always land after them. Rejected: staff
   who keep logging during the job, interleaving with the contractor's lines, which would need the
   box's logs recomputed from the clock on every read and merged with the journal. Possible later
   follow-up if this reads too easy.
3. **Every box the unseen check reads, on every job**: the key box, the front box on two hops, the
   router on a portforward job, whether or not the job carries the unseen term. A box a contractor
   must root was in use before they came, so an unseen job's boxes look like any other's, and easy
   jobs teach what a normal log looks like. Rejected: unseen jobs only (a crowded log would mark
   the term); every box on the contract network (nobody roots a decoy or, outside portforward, the
   gateway).
4. **Every live log the box keeps**, each holding lines of its own kind, so no log can be emptied
   for free whatever door the contractor used. Rejected: `auth.log` only, and only the logs of the
   job's route doors (the empty ones would name the doors that are not the way in).
5. **Dated over the day before the offer was posted, written by the server**, since only the
   server holds `posted_at`. The log reads as a box in use until the client posted the job, then
   quiet until the contractor came. Rejected: dated at the world's epoch in the pure box builder
   (a live log whose last line is months older than the job).
6. **Only what is already true and visible on the box**: logins by accounts in the world-readable
   `/etc/passwd`, from real neighbours on the contract LAN; hits on pages the box really serves, at
   their real sizes; the box's own services and cron jobs. No credential, no route, no hint of the
   key or of which door is real. Rejected: deliberate leads, which is the separate backlog twist
   "a lead to the key box's root" and changes the routes' difficulty, not stealth's.
7. **The last day before the posting, more than a screen**: about 30–80 lines in a busy log
   (`auth.log`, `access.log`), 5–20 in a quiet one (`kern.log`, `snmpd.log`, `redis.log`), never
   empty. A careful contractor counts before going in (`wc -l`) or cuts by date. Rejected: a
   handful of lines (the skill shrinks to "don't wipe it all"); several days (scrolling, not
   skill, and near the 65,536-character signed-write cap when the trimmed log is saved back).
8. **The check compares by lines**: every staff line still there, in order and unchanged, and no
   other line, blank lines and the trailing newline ignored. Deleting or editing a staff line is
   seen; a missing log, an added file or a box that does not boot is seen, as today. Rejected:
   keeping byte for byte, where a correct cut fails on a newline the player cannot see.
9. **The staff lines are written as journal rows when the job is accepted**, under a system writer
   key of their own, never overwriting a row already there. Not a mission file laid under the
   journal: `append_machine_log` builds on the newest row at the path or on `''`, so the
   contractor's first login would write a row holding only their own line, which replaces a laid
   file on every read, and every job would read as seen. As rows, appends, shells, `nano` and the
   check all work as today. If writing the rows fails, the accept reports an error.
10. **No mission secret.** Nothing in the lines is hidden, so they are seeded on a stream of their
    own from the contract number and `posted_at` alone, and an unset deploy secret cannot break
    them.
11. **Each log holds only what its own daemon writes, in the existing formatters**: `auth.log`
    sshd logins with their session opened and closed, and CRON sessions for the box's real
    crontab; `access.log` the box's real pages at real sizes; `kern.log` a few scan lines from a
    real neighbour; `vsftpd.log` transfers of files that really exist; `mysql.log` the
    application's connects and queries on its real tables; `redis.log` and `snmpd.log` polls from
    a neighbour; on the router `access.log`, `auth.log`, `kern.log`, `syslog` (and `snmpd.log`
    where its agent runs). Login sources are drawn from the neighbours that can reach the box,
    none favoured, so a two-hop key box's log never points at the front box more than chance.
12. **One rotation moment per box**: the live log runs from the last rotation to the posting.
    Where a forensics or incident trail lies in `auth.log.1`, the rotation falls after the trail's
    last line, so the two never overlap. Measured across real trails before relying on it.
13. **Nothing else changes**: the briefing, the pay, the grade, no warning anywhere. Emptying a log
    stops working, and the player finds out by playing.
14. **Two slices**, each a minor version with TDD and a wire-check (`testMissionStealth` grows:
    emptied is seen, trimmed back pays, a deleted staff line is seen). Slice 1: the key and front
    boxes, the rows at accept, the line check, the generators. Slice 2: the portforward router.
15. **No migration expected**; if one turns out to be needed it goes to dev and prod before the
    merge.
16. **Contracts already open on prod** change at deploy; accepted, since only the owner and a bot
    play there.
17. **Close-out**: one browser run, covering an unseen job where `echo > auth.log` now fails and
    one where trimming to the staff lines pays; then `missions-architecture.md`, `stealth.ts`'s
    header (its "born empty" premise), `backlog.md`, `project-status.md`, and a valleynews.io
    `/dev` story.

## Facts the plan rests on (measured 2026-12-09)

- **`append_machine_log` builds on the newest row at the path, or on `''`**
  (`20261030000000_append_machine_log.sql`: `COALESCE(current_log, '') || append_text`, the newest
  row by `updated_at DESC, writer_key DESC`). This is why decision 9 writes rows, not a laid file.
- **The accept is composed in TypeScript before the store's one call**: `answerAccept`
  (`core/hireme/contracts.ts`) computes the due time and the briefing, then `door.store.accept`
  runs `hireme_accept` in one transaction. The board's offers carry no `posted_at`; the server
  reads it off the contract's row the way `findMissionFilesVia` (`api/network.ts`) already does
  (`hireme_missions.posted_at`; `number` is the primary key, so one posting per number, never
  reused).
- **A writer key for the system already exists in one shape**: `ap:<essid>`
  (`logging/apGatewayLogWriter.ts`). The journal replays any key; a player's write lands under
  their own key and can never touch another's row.
- **`generatedLanBox`'s `born` is read by the stealth check alone** (`stealth.ts`), so what it
  means can change without reaching any other door. The journal rows it reads carry `writer_key`
  (`materializeMachineFs.ts`).
- **A contract box runs the web only where its shape puts `http`** (`missionKeyBoxFs.ts`,
  `servesWeb`), yet `access.log` is laid on every one; an ftp box's `/srv/ftp/pub` is empty.
- **The forensics trail runs up to the posting**: its knocks are drawn in `{ start, postedAt }`
  (`intruderLogs.ts` `anyMoment`), and the break-in is the night before.
- **Every line kind has a formatter**: `formatSshdAuthLine` and the session lines (`authLog.ts`),
  the access line (`accessLog.ts`), the scan aggregate (`kernLog.ts`), `formatVsftpdConnectLine` /
  `LoginLine` / `TransferLine`, `formatMysqlConnectLine` / `StatementLine`,
  `formatRedisConnectLine`, `formatSnmpdArrivalLine`. `buildLogHistory` builds a whole day pinned
  to `WORLD_EPOCH` from private helpers (its CRON runs from a crontab among them).

## Refinements found while planning

Each follows from a fact above, and none changes what the player meets. Named so the owner can
object before slice 1 starts.

- **R1. The rows are written before the accept, not after.** The lines depend only on the number
  and `posted_at`, not on the job being accepted, so writing them first and accepting second
  means a failed write leaves nothing accepted (the board answers as on any store failure, and a
  second try writes again). A write that lands and an accept that then answers `busy` or `gone`
  leaves rows that are the box's truth anyway. Writing after the accept would leave an accepted
  job with empty logs and no retry, since a second accept is refused.
- **R2. The check's "as born" reads the staff rows from the journal** instead of regenerating the
  lines from `posted_at`: `born` becomes the box as generated plus the rows under the staff key
  only. Nobody else can write under that key, so the rows are exactly what was written at accept.
  The check then needs no `posted_at`, and a contract accepted before the deploy (no staff rows)
  keeps being checked as today, against empty logs, which narrows decision 16's consequence to
  nothing.
- **R3. A log whose daemon does not run stays empty.** Decision 6 (only what is true) outranks
  decision 7's "never empty": a box with no web server keeps an empty `access.log`, as an ordinary
  box would. Every box runs sshd and keeps `auth.log` and `kern.log`, so every box has logs that
  cannot be emptied for free. An ftp box's `vsftpd.log` holds connects and logins, no transfers,
  since `pub` holds nothing to transfer.
- **R4. Slice 2 needs no gateway plumbing.** As rows, the router's lines ride the journal every
  door already reads; the separate slice stays for size (the router's own generators and
  `routerUnseen`'s born), not because a door must learn to lay files.
- **R5. A stranger's line written before the first accept can be lost.** A row is never written
  over one under the staff key, but a staff row written after a stranger's trace is the newest
  and wins on read. Reaching a contract's box before its accept means guessing its 195 address;
  accepted.

Found during slice 1, both confirmed by the owner:

- **R6. Keep what fits.** Measured over 20,000 numbers, the gap between a trail's last line and
  `posted_at`: forensics n=1,239, min 3.0 min, median 692.8 min, 2.4% under an hour; incident
  n=1,888, min 2.5 min, median 644.9 min, 6.0% under an hour. Trails stay as they are: a full day
  of staff lines is drawn and those at or before the trail's last second are dropped, and a log
  whose daemon runs keeps at least one line (redrawn after the trail when none survive).
- **R7. The forensics model, not the LAN's neighbours.** A contract LAN holds only the gateway,
  the key box and maybe the front box, so there is no crowd to draw sources from. The box facing
  the internet (the key box on one hop, the front box on two) takes root sessions from 1–3 staff
  homes and strangers' failed tries; the key box behind a front box takes sessions only from the
  front box and no failed tries. `access.log` visitors come from outside (or the front box behind
  it), `kern.log` is the firewall dropping the gateway's SSDP broadcast. Forensics and incident
  boxes use the trail's own staff homes, which needs the mission secret. Acceptance criterion 4
  (no source favoured) is moot under this model, and criterion 2's neighbours and CRON lines
  are replaced by it (a contract box has no crontab).

Found during slice 2, confirmed by the owner:

- **R8. The router logs only what it runs.** A portforward job's router runs sshd and nothing else
  that logs: no web, no SNMP agent (`hasSnmp: false` on every contract gateway), no DHCP leases.
  Its own `syslog.1` holds only the midnight logrotate run and it has no `access.log.1`. So R3
  applies: `auth.log` holds the admin's root sessions from the machine `auth.log.1` names and
  strangers' failed tries, `kern.log` the firewall dropping strangers' probes of ports it neither
  serves nor forwards, `syslog` the logrotate run at the midnight inside the day (3 lines, below
  the quiet 5–20), and `access.log` stays empty. Slice 2's acceptance criterion 1 (admin page,
  DHCP lines, `snmpd.log`) is replaced by this.

---

## Slice 1: the key box and the front box (v0.502.0)

**Shipped** at v0.502.0 (#826). As built: `core/missions/staffLogs.ts` (`staffLogs`,
`staffLogRows`), `staffLogWriterKey` in `core/logging/staffLogWriter.ts`, the board's store
gaining `readPostedAt` and `writeStaffLogs`, `hireme.ts accept` writing the same rows. The
operator's accept now needs `MISSION_KEY_SECRET` on a forensics or incident job. Wire-check
`testMissionStealth` 12/12, the other 31 mission and hireme checks green; mutation 292 killed,
25 survived (equivalent or unreachable), 8 no coverage. Still unproven, for the close-out: a
root's `head -n N auth.log > /tmp/a; cat /tmp/a > auth.log` reading back as the staff's lines.

**Value:** on every job but a portforward one, the boxes the contractor must root were in use
before they came. An unseen job is no longer beaten by emptying the logs; the contractor must cut
back to the staff's last line.

**Acceptance criteria**

1. Accepting any job but a portforward one writes, before the store's accept, one journal row per
   live log on the key box and (on two hops) the front box, under the staff key
   `staff:<essid>`, each holding that log's staff lines. A row already under that key is left as
   it is. A failed write accepts nothing and the board answers as it does on a store failure.
2. Each live log holds only what is true on that box: `auth.log` sshd logins (opened and closed
   sessions) by accounts in its `/etc/passwd`, from neighbours on the contract LAN that can reach
   it, and CRON sessions for its own crontab; `kern.log` a few scan aggregates from such a
   neighbour; `access.log` requests for its real pages at their real sizes, only where it serves
   the web; `vsftpd.log` connects and logins, only where vsftpd runs; `mysql.log` the
   application's connects and queries on its real tables; `redis.log` and `snmpd.log` connects or
   polls from a neighbour. No line names a credential, a route, the key or the key's file.
3. Every line falls in the day before `posted_at`, after the last line of any trail in the box's
   `auth.log.1`, in time order. A busy log (`auth.log`, `access.log`) holds 30–80 lines, a quiet
   one 5–20, a log whose daemon runs never none. The lines are a pure function of the number and
   `posted_at`: the same twice.
4. No login source is favoured: over 20,000 two-hop numbers, the front box's share of the key
   box's login sources is within chance of its share of the neighbours that can reach it.
5. The contractor's lines land after the staff's: a login, a scan or a fetch on a box with staff
   rows appends to them (proved on the live stack).
6. The unseen check reads `/var/log` by lines against the box as born, the box as generated plus
   the staff rows: every staff line still there, in order and unchanged, no other line, blank
   lines and a trailing newline ignored. Emptied is seen; trimmed back to the staff's last line
   is unseen; a staff line deleted or edited is seen; a missing log, an added file, a box that
   does not boot are seen, as today.
7. A contract with no staff rows (accepted before the deploy) is checked against empty logs, as
   today.
8. The briefing, the pay, the grade and `hireme.ts show` are unchanged.

**Shape**

- `core/missions/staffLogs.ts` (server only): `staffLogs({ number, postedAt, born, essid,
  address })` returns the live logs' contents, keyed by path, from the box as born (its
  `/etc/passwd`, crontab, pages, database and the logs it was laid), the contract LAN's hosts, and
  a stream `mission-staff-<number>`. One function per log kind, each over the existing formatter.
  The CRON helper moves out of `logHistory.ts` to be shared rather than copied.
- The rotation moment: the later of a day before `posted_at` and the last line of the box's laid
  `auth.log.1`.
- `staffLogWriterKey(essid)` beside `apGatewayLogWriterKey`.
- `answerAccept` gains a `seedStaffLogs(number)` step before `store.accept`; the dep reads
  `posted_at`, builds each box as born (`resolveLanHostIdentity` plus `withMissionFiles`), and
  upserts the rows with `ignoreDuplicates` on `(machine_id, path, writer_key)`. Portforward jobs
  write nothing in this slice.
- `generatedLanBox`'s `born` becomes the laid box materialized with the staff key's rows alone.
- `logsAsBorn` compares a file by its lines (blank lines dropped) and keeps the tree rules.
- `stealth.ts`'s header loses its "born empty" premise.
- Bundle: nothing; every new module is server only.

**Before GREEN on the seeding**

- Measure the forensics and incident trails over 20,000 numbers: how long between a trail's last
  line in `auth.log.1` and `posted_at`. If it is ever under an hour, stop and put the window to the
  owner before writing the rotation rule.
- On the live stack, prove that `append_machine_log` on a box with a staff row builds on it (the
  login line lands after the staff lines), and that a root's `head -n <N> auth.log > /tmp/a` then
  `cat /tmp/a > auth.log` reads back as the staff lines alone.

**TDD**

- RED → GREEN in this order: `logsAsBorn` by lines (equal; trailing newline; a blank line; a line
  added; a staff line deleted; a staff line edited; emptied; a log removed; a file added);
  `generatedLanBox` born with staff rows and without; each log generator (only true content, the
  counts, the window, the order, the trail's rotation, a daemon not running leaves it empty, the
  same twice); the source share over many numbers; `answerAccept` writing before accepting, a
  failed write accepting nothing, a portforward job writing nothing; `readUnseen` on a two-hop job
  with staff rows (trimmed both is unseen, emptied one is seen).
- Wire-check: `scripts/testMissionStealth.ts` grows. Accept an unseen key job through the board
  (the rows land); log in, read the key, empty `auth.log` as root, mail it: seen, the job
  `abandoned`. A second job: log in, read the key, trim each log back to its staff lines, mail it:
  paid. A third: trim but delete one staff line too: seen. A job with no staff rows, emptied: paid,
  as today. `testMissionDeadline` and the other mission and hireme checks stay green.
- Mutation gate at the end: Stryker on `staffLogs.ts`, `stealth.ts` and the changed lines of
  `contracts.ts` and `generatedLanBox.ts`, json reporter.

**Gates:** `npm run typecheck`, `npm run lint`, `npm run test:run`, `npm run build`, the version
bump in `package.json` and `package-lock.json`. No migration expected.

---

## Slice 2: the portforward router (v0.503.0)

**Shipped** at v0.503.0 (#827). As built: `staffLogRows` writes the router's rows on a portforward
job (`routerStaffLogs` in `staffLogs.ts`, R8), a shared `liveLogsWritten` skips the `.1`
rotations, and `routerUnseen` reads the router as born with the rows under the staff key.
Wire-check `testMissionStealth` 15/15 (a portforward job emptied is seen, cut back pays),
`testMissionPortforward`, `CloseDoor`, `Board`, `Contracts` and the three hireme checks green;
mutation 122 killed, 15 survived (equivalent or unreachable after two new tests), 5 no coverage.

**Value:** on a portforward job, the router the contractor must root was in use too, and an
unseen portforward job is beaten only by cutting back to the staff's lines.

**Acceptance criteria**

1. Accepting a portforward job writes the router's staff rows, under the same key and rules as
   slice 1: `auth.log` admin logins from a desk on the contract LAN, `access.log` its admin page,
   `kern.log` drops from outside addresses, `syslog` its own DHCP and cron lines, and `snmpd.log`
   only where its agent runs. Only what is true on the router; no admin password, no forward.
2. The window, counts and order are slice 1's.
3. `routerUnseen`'s born is the router as generated plus the staff rows, compared by lines.
4. A portforward job with no staff rows is checked as today.

**Shape**

- Router generators in `staffLogs.ts` over `materializeApGatewayFs({ essid }, [])`.
- The seed step's portforward branch; `routerUnseen` reads the staff rows for its born.

**TDD**

- RED → GREEN: each router generator; the seed's portforward branch; `routerUnseen` trimmed,
  emptied and with a staff line deleted.
- Wire-check: `testMissionStealth` grows an unseen portforward job, emptied (seen) and trimmed
  (paid). `testPortforwardJob` stays green.
- Mutation gate: Stryker on the router half of `staffLogs.ts` and `routerUnseen`.

**Gates:** as slice 1.

---

## Close-out

**Browser run** 2026-12-09 (v0.503.0), a fresh Kingsford player on a trusted board, three unseen
jobs offered with the service role and taken through the board:

- An unseen key job rooted with msfconsole, `echo > /var/log/auth.log`, key mailed: "They know
  someone was in." Every log on the box was born with staff lines; the exploit's own line was the
  last in `auth.log`.
- Another: `head -n 71 /var/log/auth.log > /tmp/a; cat /tmp/a > /var/log/auth.log` (71 staff
  lines, the exploit's the 72nd), key mailed: paid §2,200. Slice 1's open item is proven.
- An unseen portforward job, the router rooted with msfconsole on `:22`, the forward written in
  nano, `auth.log` cut back to its 55 staff lines: paid §2,950. The router's `syslog` held the
  midnight rotation, `kern.log` strangers' drops at its public address, and every admin login came
  from the address `auth.log.1` names.
- A forensics box: its live `auth.log` begins after the trail's last line in `auth.log.1`, with
  the trail's staff logging in.

**Finding:** the forensics box's `mysql.log` held one `Query SHOW TABLES` with no `Connect`
before it. Where a trail leaves no room, the keep-one-line rule (R6) keeps the last line rather
than the last whole session, which can strand a query, a `session closed` or a login without its
connect. Fixed at v0.503.1 (#828): each writer hands over whole sessions, the rotation keeps or
drops a session entire, and where nothing fits the redraw keeps one whole session.


One browser run with a fresh player staged trusted, contracts offered with the service role and
worked through the board: an unseen job where `echo > /var/log/auth.log` is now seen, one where
cutting back to the staff's lines pays, and a glance at a white-hat job's live logs beside its
trail. Record the findings, update `missions-architecture.md` ("Stealth and deadlines", "What a
root finds", "What follows"), `project-status.md` and `backlog.md`, announce on valleynews.io
`/dev`, retire this plan.
