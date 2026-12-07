# Plan: missions stealth and deadlines

**Status:** Grilled 2026-12-07. Slices to be planned below.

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
