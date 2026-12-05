# Plan: Playthrough fixes

**Status:** Grilled 2026-12-05 (decisions 1-28, confirmed by the owner as one set). The slice plan comes next; no slice started yet.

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
