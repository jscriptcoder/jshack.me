# 12. Build, deployment and operations

This chapter covers how the game is built, where it runs, how a change reaches production, how to
change the database schema in the cloud, how to roll back, and the operational traps that have cost
time before. Read it before your first deploy, and again when something works locally but not in
production.

## Environments

| Environment    | App and functions                                                                                                                  | Database                                                                                       |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| **Local**      | `npm run vercel:dev`: Vite and the `api/` functions together on `http://localhost:3100`. `npm run dev` is Vite alone, with no API. | Supabase in Docker via `npx supabase start` (API on port 54421, database 54422, Studio 54423). |
| **Preview**    | A Vercel preview deployment for every pushed branch other than `main`.                                                             | Supabase cloud project **jshack-dev**.                                                         |
| **Production** | `main`, deployed automatically by Vercel to [jshack.me](https://jshack.me). Vercel project `jshack-me`.                            | Supabase cloud project **jshack-prod**.                                                        |

- Functions run in region **`fra1`** (Frankfurt), pinned in `vercel.json`, next to the production
  database.
- Node version, memory and timeout are Vercel project defaults: there is no function config in the
  repo and no `engines` field in `package.json`.
- Supabase project refs are **not** stored in the repo. Get them from the Supabase dashboard or
  `npx supabase projects list`.
- Vercel dashboard settings (build command overrides, deployment protection on previews, domains) are
  not recorded in the repo either.

## Environment variables

| Name                                                                                       | Used by                                                                            | Purpose                                                                                                                                             |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SUPABASE_URL`                                                                             | `api/*.ts`, wire-checks                                                            | The Supabase API URL. Missing → every endpoint answers `500 not_configured`.                                                                        |
| `SUPABASE_SERVICE_ROLE_KEY`                                                                | `api/*.ts`, wire-checks                                                            | The service-role key (bypasses row-level security). Required.                                                                                       |
| `SUPABASE_ANON_KEY`                                                                        | `scripts/verifyPatchesRls.ts`                                                      | Only for the row-level-security probe. The app does not use it.                                                                                     |
| `VERCEL`                                                                                   | `scripts/checkBudgets.ts`                                                          | Set to `1` by Vercel builds; skips the timing budget.                                                                                               |
| `JSHACK_SECRETS`                                                                           | `scripts/encode.ts`, `api/network.ts`, `api/sessions.ts`, `scripts/hireme.ts`      | The password pools. The build encodes them, and the functions also read them at runtime to lay a contract's leaked word onto its key box.           |
| `MISSION_KEY_SECRET`                                                                       | `api/network.ts`, `api/sessions.ts`, `scripts/hireme.ts`, the contract wire-checks | Derives each contract's key and its path. Each deployment holds a different value; with it missing, a key box is unavailable rather than guessable. |
| `JSHACK_ADMIT_LAB_NETWORKS`                                                                | `api/network.ts`                                                                   | Set to `1` in `.env.development.local` only, so wire-checks can join undeclared lab networks.                                                       |
| `ENDPOINT`, `NETWORK_ENDPOINT`, `PATCHES_ENDPOINT`, `SESSIONS_ENDPOINT`, `WALLET_ENDPOINT` | wire-checks                                                                        | Override the default `http://localhost:3100/api/<fn>`.                                                                                              |
| `EXPLOIT_ESSID`                                                                            | `scripts/testExploitOwnLan.ts`                                                     | Optional script parameter: which network to test against.                                                                                           |

Set `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `JSHACK_SECRETS` and `MISSION_KEY_SECRET` per Vercel
environment in the Vercel dashboard (Production for jshack-prod; Preview for jshack-dev). Locally they
live in `.env.development.local` (git-ignored), which holds the **local** stack's values; regenerate
the Supabase ones with `npx supabase status -o env`.

`MISSION_KEY_SECRET` also makes the token every exploit module carries (`core/buyit/moduleToken.ts`),
so a module made under one deployment's value opens nothing on another, and an exploit fired with
a module held answers 500 `mission_secret_missing` when the value is missing.

**The client uses no environment variables.** The only build-time injection is `__APP_VERSION__`.
The one `import.meta.env` read is the test-only `WORLD_SWEEP` (`src/test/worldContent.ts`).

## The build

`npm run build` runs, in order:

1. **`prebuild` → `npm run encode`, then `npm run llms`**: `encode` writes the git-ignored
   `src/core/secrets/__encoded.ts` (the uncrackable pool as md5s only) and the test-only
   `__plaintext.ts` from the `JSHACK_SECRETS` environment variable (chapter 6). The functions import
   `__encoded.ts` too. A missing or malformed value fails the build, naming every broken rule.
   `llms` then renders the command registry into the git-ignored `public/llms/commands.md` (the
   `help` listing and every `man` page) and `public/llms-full.txt` (the hand-written
   `public/llms.txt` followed by that page), so the pages LLM agents read rebuild on every deploy.
   It runs second because the registry imports `__encoded.ts`. `predev` runs the same pair.
2. **`tsc -b`**: type-checks both project references: `tsconfig.app.json` (`src/`) and
   `tsconfig.node.json` (`vite.config.ts`, `api/`, `scripts/`). Both are strict with
   `exactOptionalPropertyTypes`, `noUnusedLocals/Parameters` and `noImplicitReturns`. A plain
   `tsc --noEmit` checks **nothing**, because the root `tsconfig.json` has `files: []`.
3. **`vite build`**: emits the single-page app to `dist/`.
4. **`postbuild` → `scripts/checkSecrets.ts`, then `scripts/checkBudgets.ts`**: the first fails the
   build, naming the word and the file, if any uncrackable password, or a string only the
   contract-key or module-token derivation holds, appears in `dist/`; the second
   if the gzipped main chunk exceeds 308,075 bytes. Locally only, it also fails if the best of three
   passes puts any set's average box build (the landmarks, each town, the corporations) over 2 ms,
   or findit's generated web over 1,500 ms to build (chapter 6).

Any failure fails the build, and on Vercel that means **nothing deploys**.

### What runs automatically

Only Vercel's `npm run build` on every push. That covers encoding, the LLM pages, types, the Vite
build, the secrets check and the bundle budget.
**Lint, tests, wire-checks, E2E and mutation testing never run automatically.** There is no CI and no
git hooks.

## Releasing

1. Work on a branch; push it. Vercel builds a preview against jshack-dev.
2. Run the gates by hand: `npm run typecheck`, `npm run lint`, `npm run test:run`, `npm run build`,
   plus wire-checks for any `api/` change.
3. Bump the version, the minor for a feature and the patch for a fix, in `package.json` and
   `package-lock.json` (`npm install --package-lock-only`), and put it in the pull request title. The
   version appears in the in-game boot banner.
4. Open a pull request and squash-merge it (`gh pr merge <number> --squash --delete-branch`).
5. Vercel builds `main` and promotes it to production.
6. **Smoke-check the functions.** An empty `POST` must answer `400 {"error":"envelope_invalid"}`:

   ```bash
   curl -s -X POST https://jshack.me/api/network -H 'Content-Type: application/json' -d '{}'
   ```

   `500 not_configured` means the environment variables are missing. A `502` or an
   `ERR_MODULE_NOT_FOUND` in the logs means an import without a `.js` extension.

The client and the server are one deployment, so they always ship together. That matters: both
regenerate the world, and a client and server built from different generator versions would
disagree about every machine.

### Releasing `jshack-mcp`

The MCP server in `mcp/` ships separately, to npm, and agents run whatever version they installed.

1. Any change to `mcp/` bumps the version in `mcp/package.json`, which is the server's own (a game
   change still bumps the game's). The tool descriptions in `mcp/src/server.ts`, `mcp/README.md`
   and `llms.txt`'s "Play through MCP" describe the same tools and flags; change them together.
2. Merge the change, then the owner publishes from the repository root: `npm publish -w mcp`.
   `prepublishOnly` rebuilds `dist/` first. npm refuses to publish without two-factor
   authentication on the account. A registry read can trail a publish by a few seconds.
3. To try the package before publishing: `npm pack -w mcp`, then
   `npx -y --package <path>.tgz jshack-mcp`. A bare `npx -y <path>.tgz` never starts the command.
4. Check it: `npx -y jshack-mcp --profile <name>` from an empty folder, driven by an MCP client, reaches
   `ready` on production after a `new_game`.

A game change that breaks the terminal contract needs both: the bumped contract on the game's side
and a published server that reads it ([chapter 4](./04-client-runtime.md#the-terminal-contract)).
Deploy the game first and publish straight after; an older server refuses the new page with
"Update jshack-mcp" in between.

## Changing the cloud schema

The Supabase CLI is normally **unlinked**. For each cloud project, dev first, then prod:

```bash
npx supabase link --project-ref <ref>
npx supabase db push
npx supabase migration list --linked   # confirm it applied
npx supabase unlink
```

Order migrations against code: push jshack-dev before merging; push jshack-prod before, or together
with, the merge to `main`. For a drop, deploy the code that stops reading the column first, then drop
it. Leaving the CLI linked risks pushing to the wrong project.

## Rolling back

- **The app**: in the Vercel dashboard use Instant Rollback or promote a previous production
  deployment (`vercel rollback` / `vercel promote <deployment>` with the Vercel CLI), or `git revert`
  the merge on `main`. Front end and functions roll back together.
- **The database**: there are no down migrations. Write a compensating forward migration and push it
  dev, then prod. A destructive migration cannot be reversed without a backup. **Backups and
  point-in-time recovery for jshack-prod are not documented anywhere in the repo**; find out what the
  Supabase plan provides before you need it.
- **Rolling the app back across a schema change** can break the old code if it reads something the
  migration dropped.
- **Environment variable changes** take effect on the next deployment only.

## Secrets

- **Infrastructure secret**: `SUPABASE_SERVICE_ROLE_KEY`, per project. To rotate: regenerate it in the
  Supabase dashboard, update the matching Vercel environment, redeploy, and refresh
  `.env.development.local` locally.
- **Contract secret**: `MISSION_KEY_SECRET`, which holds a distinct value in Preview, Production and
  `.env.development.local`. Changing it changes every contract's key on that deployment, and a key
  read on one deployment never opens another. There are no other server secrets: players sign with
  their own keys, and there are no third-party API keys.
- **Game "secrets"**: the password pools, in the `JSHACK_SECRETS` variable (chapter 6). It is set,
  readable, in Production, Preview and Development, and in `.env.development.local` locally. Vercel
  re-encodes it during `prebuild`; the bundle carries the uncrackable pool as md5s only. The functions
  also read it at runtime, so a change needs a redeploy for both the bundle and the server. Changing the
  codec key needs only a re-encode.

### Changing the secrets later

Adding, removing or replacing a password re-rolls every door that drew from that list, for every
player: harvested words stop working, and a player's own SNMP agent keeps the community it was
installed with until it is reinstalled.

1. Edit `JSHACK_SECRETS` in `.env.development.local`: one line of JSON, wrapped in single quotes.
   A new uncrackable word keeps the list's shape: a word plus a few digits or a symbol, 8–12
   characters, reading like something a person chose. md5 is weak on purpose, so external cracking
   stays a route; a word beyond it would change what "uncrackable" means.
2. Run `npm run encode`. It names every rule the new value breaks (`parseSecrets.ts`): a blank or
   padded word, a repeat, an uncrackable word that is also in another list, fewer than 40 uncrackable
   words, or no more of them than crackable ones.
3. Run the full test suite. Expect the golden pins that include an uncrackable draw to fail whenever
   that list's words or length change: the landmark fingerprints (`landmarks.test.ts`), the database
   box and backdoor rows (`remoteHostFs.test.ts`) and the inner gateway's pool position
   (`routerFs.test.ts`). Each failure prints the new value; copy it in and commit it. Those tests hold
   hashes and positions, never a word.
4. Paste the same value into all three Vercel environments: dashboard → Settings → Environment
   Variables → `JSHACK_SECRETS`, kept readable (not sensitive). The CLI's
   `vercel env add JSHACK_SECRETS preview` keeps asking for a branch even when none is given; the
   all-branches Preview entry was made with `vercel api /v10/projects/<project id>/env` (type
   `encrypted`, which stays readable). The Vercel MCP tools answered 403 on project environment
   variables (2026-10-17).
5. Redeploy: a variable change takes effect on the next deployment only. Push the commit from step 3,
   or redeploy Production from the dashboard.

## Operating production

- **Logs.** Only `console.error` lines in the Vercel runtime logs, prefixed `[network]`,
  `[patches]`, `[sessions]` or `[wallet]` and a label. Read them in the Vercel dashboard or with `vercel logs`.
  There are no metrics, alerts or error tracker.
- **Data fixes.** There are no admin endpoints. Operators use the service-role key directly, through
  Supabase Studio's SQL editor or a script. Five operator scripts exist. Each is pointed at production
  through the git-ignored `.env.production.local`
  (`npx dotenv -e .env.production.local -- npx tsx scripts/<name>.ts …`), and each prints the
  database it writes to:
  - `scripts/guardian.ts` is the guardian's round, which the owner runs on production with the
    checked-in `/guardian` skill (`.claude/skills/guardian/SKILL.md`): report, the owner picks the
    tampered boxes to restore, restore those, patch. `report [name…]` writes nothing. For each box
    it prints how many packages a patch would move today, and whether it is tampered: an open
    session on it (with the account), every path written that is not the box's own log line or the
    guardian's manifest, passwords or boot marker (a player's write, a wiped log, a database
    rewritten through its port), or a brick. A visit's log lines are never tampering. `patch [name…]`: each named
    public website (a domain, any case, or `boards.hireme.io`), or with no name the patrol (every
    fixed box, then each `government` and `public` network's site, 52 boxes), has every package
    moved onto the fix that has shipped for it today, exactly as a root's `apt upgrade` would; a
    hole whose fix is still in its patch delay stays open. It also changes every password on the
    box: `/etc/passwd` is rewritten as generated, each account on a fresh word drawn (by the
    operating system, never a seed) from the pool it was generated from, and `auth.log` gets the
    `passwd` command's line for each. A seeded password is one a player who decodes the bundle can
    work out without the `hydra` run that would log them; a drawn one is not, and the box stays as
    hard as it was born. A player's own `passwd` change, or an account they added, is undone. It
    evicts nobody; a bricked box is named and left for a restore. One line per box, then a total.
    An unknown or repeated name refuses the whole round before anything is read.
    `restore <name…>` reboots each named public website into its generated state, patched: it ends
    every session on the box (`rebooted`) and every one stacked on those (`upstream_lost`), deletes
    its journal, and writes today's manifest, fresh passwords and a fresh boot marker. Only the
    site's own box; its gateway and a fixed site's tables keep what they hold. It always names its
    boxes.
  - `scripts/hireme.ts` is the contracts desk. `accept <handle> [--number N]` stages a job,
    `drop <handle>` abandons one, `post <handle>` posts three fresh offers, and `show <address>`
    prints what a contract number drew. It cannot complete a job, because a payout goes only through
    the mail door. `show` needs `MISSION_KEY_SECRET` and `JSHACK_SECRETS`.
  - `scripts/mintCoins.ts <address> <amount>` credits a ledger address with new coins.
  - `scripts/talkitRemove.ts thread <id>` or `comment <id> <n>` takes a thread, with all its
    comments, or one comment off talkit.io. A thread is deleted; a comment keeps its number and
    reads `#n [removed]`. There is no undo.
  - `scripts/valleynews.ts post <file>` posts a story to valleynews.io from a story file:
    `section:`, `title:` and `byline:` headers, a blank line, then the body. A file that is not
    exactly a story is refused before anything is written. `edit <id> <file>` rewrites a story
    from a file, keeping its id and its day; `remove <id>` deletes it, and its address is a 404
    from then on. Each prints the story it is about to change, and the database, before it
    writes. There is no undo.
- **The firewall.** The team is on Vercel's Hobby plan: runtime and request logs keep one hour, and
  there are no Observability queries. One custom rule is live, `api-per-ip`: `/api/*` at 300
  requests per 60 seconds per IP, fixed window, answered `429`. Hobby allows one rate-limit rule a
  project, and its counters are per region. It was sized at about ten times the busiest minute of
  `testMcpSession.ts`, an agent playing at machine speed (32 requests); measure again if the client
  starts making more requests per command. Manage it with the CLI: `vercel firewall rules list`,
  `vercel firewall rules add … --yes` (stages a draft), `vercel firewall diff`, `vercel firewall
publish --yes`.
- **Agents.** Players driving `jshack-mcp` are told apart only by the user-agent their browser sends,
  which ends ` jshack-mcp/<version>` and shows in Vercel's request logs. Nothing in the game marks
  them.
- **Querying the local database**:
  `docker exec supabase_db_jshack-me psql -U postgres -tAc "select count(*) from patches"`.
  (`supabase db psql -c` does not exist in the CLI version used.)

## Operational gotchas

- **Port 3100 squatter.** Killing `npm run vercel:dev` can leave a child process on port 3100. It
  answers `502` and serves stale code, and a fresh `vercel:dev` silently moves to 3101 with no API.
  Fix (PowerShell):
  `Get-NetTCPConnection -LocalPort 3100,3101 -State Listen | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }`.
- **Always start with `npm run vercel:dev`, never a bare `vercel dev`.** Only the wrapper loads
  `.env.development.local`; without it every call answers `500 not_configured`.
- **Health probe with the real curl binary**: `curl.exe` in PowerShell, where plain `curl` is an alias
  for `Invoke-WebRequest` (which has shown a spurious empty `500`). Expect `400 envelope_invalid`.
- **`vercel dev` can inject cloud variables** from the Vercel "Development" scope. If local functions
  see cloud values, untick Development on those variables in the dashboard.
- **Non-default Supabase ports.** The local API is on 54421, not 54321. Check with
  `docker ps --format '{{.Names}}\t{{.Ports}}'`.
- **Windows port reservations.** Hyper-V/WinNAT can reserve Supabase's ports at boot (containers start
  with no port mapping, or `bind: ... forbidden`). Check with
  `netsh interface ipv4 show excludedportrange protocol=tcp`; fix with `net stop winnat` then
  `net start winnat` in an elevated shell.
- **Local data survives `supabase stop`/`start`.** Stale bricks, leases and public IPs poison later
  wire-checks. `npx supabase db reset` is the cure.
- **`__encoded.ts` must exist before `npm run vercel:dev`**, which has no pre-hook. On a fresh clone
  set `JSHACK_SECRETS` (chapter 2) and run `npm run encode` (or any of `typecheck`, `test`, `dev`,
  `build`) first. Wire-checks need its `__plaintext.ts` as well, for every generated password they
  log in with. Also set `MISSION_KEY_SECRET` and `JSHACK_ADMIT_LAB_NETWORKS=1` in
  `.env.development.local`.
- **Offline helpers.** `scripts/worldCensus.ts` counts the whole world offline and feeds
  [`world-in-numbers.md`](../world-in-numbers.md); rerun it after any change that moves the world.
  `scripts/seedCrossPlayerTarget.ts` seeds a cross-player target for a browser run and does not
  clean up after itself, so run it with `clean` afterwards.
- **Case-only renames on Windows** can ship import casing that fails on Linux. Check import casing
  after renaming.
- **Do not run Stryker alongside `vercel dev`.** Its sandbox copies (`.stryker-tmp/`) can crash the
  local functions; `rm -rf .stryker-tmp` after a killed run. (ESLint now ignores `.stryker-tmp`, so
  lint is no longer affected.)
- **A player's clock more than two minutes off** makes every request fail with `timestamp_skew`
  (chapter 9).

## Related

- [Chapter 2](./02-local-development.md) for the local setup.
- [Chapter 10](./10-server-and-database.md) for the schema and migrations.
- [`conventions-and-gotchas.md`](../conventions-and-gotchas.md) §4 for the full history of each
  gotcha.
