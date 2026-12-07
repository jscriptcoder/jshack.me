# Plan: ssh keys

**Status:** Grilled 2026-12-07. Two slices, planned below. **Slice 1 (key login) shipped** at v0.496.0 (PR #819, merged 2026-12-07): 327 of 360 mutants killed by Stryker on `sshKey`, `doorAdmission`, `sshKeygen` and `offeredKey`, after tests for ssh-keygen's refusals, failed saves and new-path claims, a private key's framing and whitespace, and the fingerprint's anchors killed most of the first run's 85 (of 353); a test pinning ssh-keygen's tier and availability killed 2 more by hand. The 31 left are ssh-keygen's manual and description text and 5 equivalents (a fingerprint has at most one `=` to strip). The mutation run found a key file holding no key logged a `Failed password` line before the prompt; `logsAttempt` now holds the one rule at all five doors: every password try is logged, a key only when it lets the caller in. The own box sends the fingerprint as `key_fingerprint`, held to `FINGERPRINT_PATTERN` server-side since it is written into the line verbatim. `scripts/testSshKeyLogin.ts` drives the LAN, same-LAN, public and deep doors (10/10) and `testOwnBoxLogin` the own box's key line (17/17); the existing door wire-checks stayed green. The bundle ceiling rose 2,400 B to 318,024. No migration. **Slice 2 (`ssh-copy-id`) shipped** at v0.497.0 (PR #820, merged 2026-12-07): `scp`'s reach-and-short-login code moved to `commands/transientSession.ts` first as a pure refactor (102 `scp` and 11,010 `src/core` tests green before and after), then took the program name its refusals speak as; `ScpApi` gained `mkdir` on the write's patch client and own-box guard. 144 of 175 mutants killed by Stryker on `sshCopyId.ts`, after tests for a padded or spaced `.pub` line, a bare `ssh-ed25519` line, an existing `~/.ssh` and the category killed 7 of the first run's 38; a test pinning the terminal-only refusal killed 1 more by hand. The 30 left are manual and description text and one equivalent (the guard that skips the `~/.ssh` look when the file stands saves a round-trip whose answer is never acted on). `testSshKeyLogin` gained the copy: a key refused, one `scp`-kind password login making `~/.ssh` and writing `authorized_keys` through the patch endpoint, then the key opening root, both lines in auth.log (14/14); `testScpTransfer` 19/19 and `testOwnBoxLogin` 17/17 stayed green. Every landmark fingerprint moved for `/bin/ssh-copy-id`. The bundle ceiling rose 1,000 B to 319,024. No migration. **Next: the epic close-out** below: one browser run covering both slices, decisions 15 and 16 to `backlog.md`, `project-status.md`, the valleynews `/dev` announcement, and the plan retired. Local supabase and `vercel dev` were stopped.

After `ssh` into a box and back, the next `ssh` to it asks for the password again: every path in
`core/commands/ssh.ts` prompts, and nothing is remembered anywhere. Legacy skipped the prompt with a
made-up `~/.ssh_keys` fingerprint file ([`legacy/architecture.md`](../docs/legacy/architecture.md),
"SSH key persistence"). v2 takes the real route instead: key pairs, `authorized_keys`, and the loot
and persistence that come with them.

---

## Grill record

All confirmed by the owner on 2026-12-07. Question 1 was put on its own; the owner then asked for
the remaining recommendations as one list, and confirmed it whole.

1. **Real key pairs, not legacy's `~/.ssh_keys`.** `ssh-keygen` writes a pair, `ssh-copy-id`
   installs the public half on a remote account, and `ssh`/`scp` log in with the private half.
   Rejected: legacy's automatic fingerprint file (convenient, but nothing real works that way) and
   a saved-password file like `.netrc` (crude, and the leak routes already teach plaintext loot).
2. **What a key is.** The private half is a random secret in `~/.ssh/id_ed25519`, framed as
   `-----BEGIN OPENSSH PRIVATE KEY-----` / `-----END OPENSSH PRIVATE KEY-----`. The public half,
   `~/.ssh/id_ed25519.pub`, is `ssh-ed25519 <base64 of md5(secret)> <comment>`. md5 is enough: the
   public half does not lead back to the secret. The client sends the private key's contents to
   the server as it sends a typed password today; the server derives the public half from it and
   never stores the secret.
3. **One gate.** The key check lives in `admitToDoor` (`core/sessions/doorAdmission.ts`), so every
   door `ssh` reaches accepts keys together: own LAN, a public gateway, an occupant behind a NAT
   forward, a deep layer, the same LAN, the player's own box.
4. **The rule.** A key opens account `U` on a box when `U` is in that box's `/etc/passwd` and the
   key's public half is a line of `U`'s home `.ssh/authorized_keys` (`homeDirectory`, so `/root`
   for root), read from the box as it stands, as `/etc/passwd` is. The tier is `U`'s tier. A
   password change does not void a key; the defender's remedy is cleaning `authorized_keys`.
5. **Which key `ssh` offers.** `~/.ssh/id_ed25519` of the current user on the box the shell
   stands on, so on a hop it is the hop's key (the operate-from-a-hop rule).
6. **`ssh -i <file>` and `scp -i <file>`** offer a named key: how a stolen key is used without
   overwriting one's own.
7. **A refused key falls back to the password prompt**, as real ssh does. No key on the box: the
   prompt as today.
8. **Only `ssh` and `scp`**, the two that ride sshd. ftp, hydra and msfconsole are unchanged.
9. **`ssh-keygen [-f file] [-C comment]`.** ed25519 only; any other `-t` is unsupported. No
   passphrase prompt. An existing file asks `Overwrite (y/n)?`.
10. **`ssh-copy-id [-i file] [-p port] user@host`.** One password login that appends the public
    half to the remote account's `authorized_keys`, creating `.ssh` when missing. Built on `scp`'s
    short-lived login; the target's permissions decide whether the write lands. A key already
    there is not added twice.
11. **Both are system utilities**, shipping with `ssh` on every box from birth
    (`SYSTEM_UTILITY_NAMES` + `registry.ts`). That moves every landmark fingerprint; accepted, as
    no live players depend on them before launch.
12. **auth.log.** A key login writes sshd's `Accepted publickey` line, naming the account, the
    source address (the vantage, as for a password login) and `ED25519 SHA256:<fingerprint>`.
    `ssh-copy-id`'s login is an ordinary `Accepted password` line.
13. **Keys are loot and persistence, with no special rules.** A root reads a box's
    `id_ed25519` and uses it with `-i`; a root plants a key in any account on the box, the
    owner's own passwordless login included, which no password could open before. Every machine
    stays attackable; a guardian restore wipes a planted key with the rest.
14. **No warnings and no extra rules.** No `UNPROTECTED PRIVATE KEY FILE` permission check, no
    `known_hosts` authenticity prompt. The files and the log line are the whole tell.
15. **Out of scope, to `backlog.md` at close-out:** key passphrases (and cracking them with
    `ssh2john`), `ssh-keygen -l` to match a logged fingerprint to an `authorized_keys` line, other
    key types, an ssh agent.
16. **Out of scope, world and mission content, to `backlog.md` at close-out:** generated boxes
    holding a stray `id_ed25519` that opens another box (a mission leak route, or the two-hop
    "lead to the key box's root"), and a white-hat "rogue key" job beside the cleanup jobs.
17. **Delivery:** two slices, each a minor version bump with `man`, `help` and
    `public/llms/commands.md` updated; one browser run at the second slice's close-out.

## Facts the plan rests on (measured 2026-12-07)

- `admitToDoor(door, fs, username, password)` is the gate for `authCreateSession`,
  `authCreateSessionPublic`, `authCreateSessionSameLan` and the client's own-box login
  (`commands/ownBoxLogin.ts`). **`authCreateSessionInnerGateway` is the exception:** it repeats
  `accountIn` + `md5(password) === account.hash` inline. It has to go through `admitToDoor` before
  decision 3 holds; that is a behaviour-preserving step, green on the existing tests and
  `testDeepLayerSsh` / `testInnerGatewayReach`.
- Each of the four endpoints declares `password: z.string().optional()` in its payload schema; the
  client calls them through `env.ssh.authenticate`, `authenticatePublic`, `authenticateSameLan`
  and `authenticateInnerGateway` (`commands/types.ts`). `ssh.ts` has one prompt-then-authenticate
  block per route, five in all.
- The `fs` each endpoint hands `admitToDoor` is the target materialized with its journal, so a
  planted `authorized_keys` is visible to the gate with no new read.
- `formatSshdAuthLine` (`core/logging/authLog.ts`) writes `Accepted password for <user> from <ip>`
  with no `port N ssh2` suffix; the publickey line follows the same shape:
  `Accepted publickey for <user> from <ip>: ED25519 SHA256:<fingerprint>`.
- `md5` (`core/generation/md5.ts`) is the only hash in `core/`. The fingerprint is
  `SHA256:` followed by the unpadded base64 of `md5(public blob)`: a label in the familiar shape,
  computable on client and server alike, not a real SHA-256.
- Writes on any box are gated by permissions (`FsView.canWrite`), not by tier alone, so a guest's
  `ssh-copy-id` into its own home lands wherever the home's permissions allow it.
- `ssh` and `scp` are already in `SYSTEM_UTILITY_NAMES`; a new entry moves every fingerprint in
  `landmarks.test.ts`, regenerated on purpose.
- Wire-checks that already cover the doors: `testOwnBoxLogin`, `testScpTransfer`,
  `testDeepLayerSsh`, `testInnerGatewayReach`, `testHopSidewaysLogin`, `testHopLoopbackLogin`,
  `testSharedBoxLoginLog`.

---

## Slice 1: key login (v0.496.0)

**Value:** a player makes a key, puts its public half on a box by hand
(`echo '<line>' >> ~/.ssh/authorized_keys` from a shell there), and from then on `ssh` and `scp`
to that account ask nothing. A root who finds someone's private key uses it with `-i`.

**Acceptance criteria — `ssh-keygen`**

1. `ssh-keygen` writes `~/.ssh/id_ed25519` (the framed secret) and `~/.ssh/id_ed25519.pub`
   (`ssh-ed25519 <blob> <user>@<hostname>`), creating `~/.ssh` when missing, and prints
   `Generating public/private ed25519 key pair.`, both paths saved, and the fingerprint line.
2. `-f <file>` writes `<file>` and `<file>.pub`; `-C <comment>` replaces the comment.
3. An existing private key file asks `<file> already exists.` / `Overwrite (y/n)?`; anything but
   `y` leaves both files untouched.
4. `-t ed25519` is accepted; any other `-t` prints `unknown key type <type>` and exits 1.
5. An unwritable destination prints `Saving key "<file>" failed: Permission denied` and writes
   nothing.

**Acceptance criteria — the gate**

6. `admitToDoor` admits account `U` when the offered private key's public half is a line of `U`'s
   `.ssh/authorized_keys` on the target, at `U`'s tier; `U` must still be in `/etc/passwd`.
   Comment and surrounding whitespace on the line do not matter; any other difference does.
7. A key does not open the ftp door.
8. The deep-layer endpoint admits through `admitToDoor`, so a key opens a deep box too.
9. A password change on the target leaves a key login working.

**Acceptance criteria — `ssh` and `scp`**

10. With `~/.ssh/id_ed25519` on the box the shell stands on, `ssh user@host` on every route (own
    LAN, public, same LAN, inner gateway and deep layer, own box) tries the key first and lands
    without a prompt when it is accepted.
11. A refused key falls through to the password prompt as today; a refused key alone writes no
    auth.log line.
12. `-i <file>` offers that file instead of the default; a missing one prints
    `Warning: Identity file <file> not accessible: No such file or directory.` and goes on to the
    password prompt.
13. `scp` does the same on both directions, `-i` included.
14. A key login writes `Accepted publickey for <user> from <ip>: ED25519 SHA256:<fingerprint>`
    to the target's auth.log, the source address the same one a password login records.

**Acceptance criteria — wiring**

15. `ssh-keygen` runs on every box; `help`, `man ssh-keygen`, `man ssh` / `man scp` (`-i`) and
    `public/llms/commands.md` describe it.

**Shape**

- `core/ssh/keys.ts` (or beside `doorAdmission.ts`): parse a private key file, derive its public
  blob and fingerprint, format the two files, read `authorized_keys` for an account. Pure, shared
  by `ssh-keygen`, the client and the server.
- `admitToDoor` takes a credential union (`{ password }` | `{ privateKey }`) rather than a second
  positional string; the four endpoint schemas gain `privateKey: z.string().max(…)` beside
  `password`, exactly one of the two required.
- `ssh.ts` and `scp.ts`: one helper reads the offered key off the current box and tries it before
  the existing prompt, so the five route blocks each gain one call rather than a copy of the logic.
- `formatSshdAuthLine` grows the publickey outcome; whoever writes the line passes the method.

**TDD**

- RED → GREEN in this order: the key module (pure), `admitToDoor` on a built `fs`, each endpoint
  handler on its in-memory deps (key accepted, key refused, publickey log line), then the
  commands through `execute` with the in-memory env, asserting on the box's files and printed
  lines.
- The inner-gateway move onto `admitToDoor` comes first and alone, as a refactor with its tests
  green before and after.
- Wire-check: `scripts/testSshKeyLogin.ts` vs `vercel dev` + supabase. Make a key, plant the
  public half as root, log in by key on the LAN, public, same-LAN and deep routes, read the
  publickey line in auth.log, change the password and log in again, and offer a key not on the
  list and get a 401. The existing door wire-checks run green alongside.
- Mutation gate at the end: Stryker on the key module, `doorAdmission.ts`, `ssh-keygen.ts`, json
  reporter.

**Gates:** `npm run typecheck`, `npm run lint`, `npm run test:run`, `npm run build` (bundle
ceiling), version bump in `package.json` and `package-lock.json`.

---

## Slice 2: `ssh-copy-id` (v0.497.0)

**Value:** one command, one password, and a box remembers the player.

**Acceptance criteria** (confirmed by the owner 2026-12-07, refined from the grill once `scp.ts`
was read)

1. `ssh-copy-id user@host` reads `~/.ssh/id_ed25519.pub` on the box the shell stands on, prints
   `/usr/bin/ssh-copy-id: INFO: Source of key(s) to be installed: "<path>"`, asks the password
   once (always: its login is a password login, decision 12), and appends the line to the
   account's `.ssh/authorized_keys`, creating `.ssh` and the file when missing. It prints
   `Number of key(s) added: 1` and `Now try logging into the machine, with: "ssh 'user@host'"`.
2. A key already listed (comment and spacing ignored, as the gate ignores them) writes nothing and
   prints `/usr/bin/ssh-copy-id: WARNING: All keys were skipped because they already exist on the
   remote system.`
3. `-i <file>` installs `<file>.pub`, or `<file>` itself when the name already ends in `.pub`
   (real ssh-copy-id's rule). `-p <port>` as `ssh`.
4. A missing key file, or one holding no `ssh-ed25519` line, prints `ERROR: No identities found`
   and exits 1.
5. A wrong password is `Permission denied (password).` with nothing written.
6. A home the account cannot write prints `mkdir: cannot create directory '.ssh': Permission
   denied`; an unwritable `authorized_keys` prints `cannot create .ssh/authorized_keys: Permission
   denied`. Exit 1, nothing written.
7. Ctrl-C at the prompt writes and prints nothing (exit 130), as `scp`.
8. It reaches every target `ssh` reaches (own LAN, public, same LAN, deep layer, a hop's
   `localhost`, own box) and leaves the target's ordinary `Accepted password` line. Connection
   errors read `ssh: connect to host …`, since real ssh-copy-id runs `ssh`.
9. `.ssh` and the file take the account's ordinary defaults; no 700/600 rule (decision 14).
10. A following `ssh user@host` lands without a prompt.
11. It runs on every box at `scp`'s tier and availability; `help`, `man ssh-copy-id` and
    `public/llms/commands.md` describe it. Every landmark fingerprint moves, regenerated on
    purpose.

Left out on purpose: real ssh-copy-id's key-first probe to filter installed keys (it contradicts
decision 12 and is a second path), and a compare-and-swap on the read-then-write append (the race
window is one command long).

**Shape** (read 2026-12-07): `scp`'s login can read and write a remote file through
`env.scp.read` / `env.scp.write`, but has no mkdir, so `ScpApi` gains `mkdir` on the same patch
client. The journal has no append op: the append is a read, then a whole-file write. `scp`'s
reach-and-transient-login code moves to `commands/transientSession.ts` first, as a pure refactor
with the `scp` tests green, and takes the program name its error lines carry once
`ssh-copy-id` needs it.

**TDD:** RED → GREEN through `execute` with the in-memory env; the wire-check extends
`testSshKeyLogin.ts` (copy the key, then log in with no prompt); mutation gate on
`ssh-copy-id.ts`.

**Close-out:** one browser run on a fresh player covering both slices: `ssh-keygen`,
`ssh-copy-id` to a LAN box, a promptless `ssh` and `scp`, the publickey line in auth.log, then a
second player rooting the box, taking `id_ed25519` home, and logging in elsewhere with `-i`.
Decisions 15 and 16 go to `backlog.md`, `project-status.md` gets its entry, and valleynews `/dev`
gets the announcement. The plan is retired.
