# 3. Codebase map

A folder-by-folder reference: what lives where, and which chapter explains it. Use it to find the
file you need; read [chapter 1](./01-architecture.md) first for why the folders are split this way.

Sizes are as of v0.478.0 (2026-11-22): about 90,300 lines of non-test TypeScript in `src/`, 3,400 in
`api/`, and 62,800 in `scripts/` (mostly wire-checks).

## Top level

```text
index.html              Static page shell: meta tags, favicon, <div id="root">, loads src/main.tsx
src/                    The game (client) and the shared core
api/                    The four Vercel Functions (every file here is an endpoint)
mcp/                    jshack-mcp, the MCP server agents play through (an npm workspace, published on its own)
scripts/                Build helpers, wire-checks, operator scripts
supabase/               Database migrations and local stack config
public/                 Static assets served as-is (favicon, social image, robots.txt, sitemap.xml)
docs/                   Documentation (this handbook, as-built deep dives, legacy notes)
.claude/                AI-assistant instructions and the e2e runbook skill (see below)
package.json            Scripts, dependencies, the version shown in the boot banner
vite.config.ts          Vite build + Vitest config
tsconfig*.json          Project references: app (src/) and node (vite.config.ts, api/, scripts/)
eslint.config.js        Lint rules, including "relative imports end in .js"
stryker.config.json     Mutation testing config (mutates src/core only)
vercel.json             { "regions": ["fra1"] }
.env.development.local  Local Supabase URL and keys (git-ignored; you create it)
```

Generated or local-only, all git-ignored: `dist/` (build output), `node_modules/`, `reports/` (Stryker
output), `.stryker-tmp/` (Stryker sandboxes), `.vercel/` (project link), `src/core/secrets/__encoded.ts`
and `__plaintext.ts` (written by `npm run encode`), `*.tsbuildinfo`.

## `src/`: the client and the shared core

```text
src/
  main.tsx          Entry point: paint theme, spend ?fresh, render <App>
  index.css         Tailwind import and fallback theme colours
  vite-env.d.ts     Declares __APP_VERSION__
  ui/               Solid screens and all client state            → chapter 4
  adapters/         Signed HTTP clients and the tab channel       → chapter 9
  core/             Framework-free game logic, shared with api/   → chapters 5–10
  test/             Test setup and factories                      → chapter 11
```

### `src/ui/`

| File or folder                                    | Contents                                                                               |
| ------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `state.ts`                                        | All client state (module-level signals), boot, command execution, sync.                |
| `env.ts`                                          | `buildCommandEnv`: builds the object each command receives.                            |
| `activeRoot.ts`                                   | Which filesystem tree the shell is standing in.                                        |
| `sessionRehydrate.ts`                             | Rebuild the hop stack from server session rows after a reload.                         |
| `connectionPersistence.ts`, `themePersistence.ts` | Small `localStorage` helpers.                                                          |
| `identity.ts`, `seed.ts`                          | Page-lifetime identity memo; the player's own base session and tree.                   |
| `renderPage.ts`                                   | HTML → text lines for the `lynx` browser.                                              |
| `freshTab.ts`, `sleep.ts`, `banner.ts`            | `?fresh` flag, abortable sleep, the ASCII banner.                                      |
| `theme/applyTheme.ts`                             | Writes the palette as CSS custom properties.                                           |
| `screens/`                                        | `App`, `Intro`, `BootScreen`, `Terminal`, `TerminalLoading`, `Hud`, `Nano`, `Lynx`, `Author`. |

### `src/adapters/`

`patchApi.ts` (`/api/patches`), `networkApi.ts` (`/api/network`), `sessionsApi.ts` (`/api/sessions`),
`walletApi.ts` (`/api/wallet`: unsigned reads, transfers signed by the wallet's key), `crossTabSync.ts`
(`BroadcastChannel`). There is no database or IndexedDB adapter.

### `src/core/`

| Folder             | What it holds                                                                                                             | Chapter |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------- | ------- |
| `types.ts`         | Branded primitive types (`MachineId`, `AbsPath`, `PlayerKeyHex`, `EpochMs`) and `UserType`.                               | —       |
| `shell/`           | Tokenizer, pipeline parser, flag binder, `runCommandLine`, completion, prompt, history.                                   | 5       |
| `commands/`        | The `Command` contract (`types.ts`), the registry, availability gates, one file per command, sub-shells.                  | 5       |
| `scripting/`       | The `node` sandbox.                                                                                                       | 5       |
| `packages/`        | The `apt` catalog, the dpkg manifest, version templates.                                                                  | 5, 8    |
| `wordlist/`        | The shipped wordlist and the one cracking rule.                                                                           | 5       |
| `generation/`      | World generation: PRNG, topology, machine builders, content builders, `pools/` of authored text, `device/` for IoT kinds. | 6       |
| `identity/`        | Keypairs, signing, machine-id derivations.                                                                                | 6, 9    |
| `gameConfig/`      | New-game choices and validation.                                                                                          | 4, 6    |
| `secrets/`         | Spoiler pools and their obfuscation codec.                                                                                | 6       |
| `services/`        | The service catalog and the pidfile reader ("what is running").                                                           | 6, 7    |
| `filesystem/`      | Tree types, paths, journal replay, the shared permission walker, the filesystem view.                                     | 7       |
| `network/`         | Interfaces, WiFi, addressing, allocators, firewall files, reachability resolvers, DNS, the web, cross-player reads.       | 7       |
| `scan/`            | What `nmap` shows from each vantage, and the scan traces.                                                                 | 7       |
| `snmp/`            | SNMP config files, walk rendering, set grammar.                                                                           | 7       |
| `sessions/`        | Server handlers for every login door, elevation, exploit, sweep, database/store/SNMP door, reboot.                        | 8       |
| `mysql/`, `redis/` | Datadir schemas and statement engines for the database and key-value store.                                               | 8       |
| `cve/`             | The world clock, the vulnerability derivation, and `planUpgrade` (the upgrade decision `apt` and the guardian share).     | 8       |
| `findit/`          | The in-game search engine.                                                                                                | 8       |
| `hackademy/`       | hackademy.io's pages and the home `README`.                                                                               | —       |
| `mapit/`           | mapit.io's pages: the valley's drawing and each town's seeded plan.                                                       | —       |
| `whoisit/`         | whoisit.io's staff directory (the pages and the job titles drawn for the valley's people) and its roll of players, answered by the server. | —       |
| `emailit/`         | emailit.io's pages, sign-up, `mail`'s server side, and the mail root finds on emailit.io's box.                           | —       |
| `chainit/`         | chainit.io's pages, and its views from the ledger: `/address`, `/recent` and `/rich`.                                     | —       |
| `talkit/`          | talkit.io's pages, player text shown safely, its views from the forum tables, the checks on a new thread or comment, the operator's removal words. | —       |
| `hireme/`          | hireme.io's pages, and an application: the address read as `mail` reads it, its refusals, the board address drawn and drawn again; the board page, and the lookup that finds the boards' server at a held address. | —       |
| `valleynews/`      | valleynews.io's pages, its sections and stories read from the stories table, and the operator's story file and the lines its script prints. | —       |
| `wallet/`          | The `wallet` key and amounts, the ledger's server handlers (balance, history, transfer) and the operator's mint order.    | 10      |
| `missions/`        | Contract work: a contract number's network and shape, its key and where it leaks, its terms and records, the board's orders, and the client's mail. | —       |
| `crypto/`          | The `gpg -c`/`-d` cipher, kept apart from the command so the server can seal a file a player later opens.                 | —       |
| `rideit/`          | rideit.io's pages, the one fare to any town and the trip address it is paid to, and boarding: the fare checked, leaving the network and the move to another town. | —       |
| `buyit/`           | buyit.io's pages and answers: the catalogue of unpublished releases, the order address and price, and the module a paid order serves; the module token and the read of a caller's held modules, which the exploit doors share (server-only). | 8       |
| `guardian/`        | The operator's guardian: which box a public website's name reaches, the patrol a round walks, and a report's, a patch's, a password round's and a restore's decision and the lines its script prints. | 12      |
| `logging/`         | One formatter per log file; source-IP and writer-key rules.                                                               | 8       |
| `patches/`         | Server handlers for the journal (write, list, remove, log appends, traces), L1, L2, the read filter.                      | 9, 10   |
| `signedRequest/`   | Envelope schema, signing, verification.                                                                                   | 9       |
| `boot/`            | `canBoot` (the brick check) and the boot-id marker.                                                                       | 4, 8    |
| `theme/`           | Colour palettes and the neon effects, as data.                                                                            | 4       |

Tests sit next to the code they test (`x.ts` and `x.test.ts` in the same folder).

### `src/test/`

`setup.ts` (jest-dom matchers), `smoke.test.ts`, `worldContent.ts` and `deviceBoxes.ts` (readers over
the generated world), `passwords.ts` (the word behind a generated hash), and `factories/`:
`commandEnv.ts` (`mockCommandEnv`), `filesystem.ts` (tree builders), `lanDatabase.ts` and
`lanStore.ts` (find real generated database and store fixtures), and the others listed in
[chapter 11](./11-testing-and-quality.md#other-factories).

## `api/`

`network.ts`, `patches.ts`, `sessions.ts`, `wallet.ts`. Each is one `POST` endpoint routing on the payload's
`action`. Do not add helper modules here: every file becomes a deployed function. See
[chapter 10](./10-server-and-database.md).

## `mcp/`

`jshack-mcp`, published on npm: an MCP server that opens the deployed game in a headless Chromium
(Playwright) and offers its terminal to an agent as five tools over stdio. No game logic lives here;
it reads the terminal's markup contract ([chapter 4](./04-client-runtime.md#the-terminal-contract)).

```text
mcp/src/server.ts        Entry point and the five tools (new_game, run, screen, keys, editor_save)
mcp/src/startup.ts       Flags (--profile, --url, --headed), the contract version it reads, the user-agent
mcp/src/browser.ts       Playwright: one persistent profile per --profile, key presses, filling nano
mcp/src/readTerminal.ts  Reads the page's contract; serialised into the page, so self-contained
mcp/src/runLoop.ts       When a run is done, which lines it returns, the 400-line cap
mcp/src/player.ts        The tools' logic over a terminal and a clock, both injected
mcp/src/keys.ts          Key names and text into presses
mcp/README.md            The package's README: install, client setup, tools, states
```

`npm run build -w mcp` writes `mcp/dist/` (git-ignored); the game's build does not build it. A
player's profile lives outside the repo, in `~/.jshack-mcp/profiles/<name>`.

## `scripts/`

| Script                     | Purpose                                                                                                                          |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `encode.ts`                | Writes `src/core/secrets/__encoded.ts` (uncrackable pool as md5s) and the test-only `__plaintext.ts`.                            |
| `llms.ts`                  | Writes the git-ignored `public/llms/commands.md` and `public/llms-full.txt` from the command registry, for LLM agents.           |
| `checkSecrets.ts`          | Post-build: fails if an uncrackable password or a server-only key derivation appears in `dist/`.                                 |
| `checkBudgets.ts`          | Post-build budgets: bundle size, box build time per set, and findit's generated web.                                            |
| `test*.ts` (155 files)     | Wire-checks: drive the real `api/` endpoints against `vercel dev` and local Supabase.                                            |
| `publicAddressOf.ts`       | A declared network's derived public address, for a wire-check to aim at; stops the run for a network the world does not declare. |
| `standVantage.ts`          | Wire-check helper: `standOnNetwork` and `leaveNetwork` write and clear occupancy and lease together.                             |
| `worldCensus.ts`           | Offline census of the whole world, the source of `docs/world-in-numbers.md`.                                                     |
| `hireme.ts`                | Operator tool: the contracts desk (`accept`, `drop`, `post`, `show`). Can target production.                                     |
| `seedCrossPlayerTarget.ts` | One-shot setup for a two-player browser run (not self-cleaning; run with `clean` after).                                         |
| `guardian.ts`              | Operator tool: the guardian's round, run on prod by the `/guardian` skill. `report [name…]` reads each named public website (or the patrol) as behind and tampered, writing nothing; `patch [name…]` moves every package on each named public website (or the patrol) onto its shipped fix, as `apt upgrade` would, and gives every account a fresh password; `restore <name…>` reboots each named public website into its generated state, patched. Can target production. |
| `mintCoins.ts`             | Operator tool: credit a ledger address with new coins. Can target production.                                                    |
| `talkitRemove.ts`          | Operator tool: remove a talkit.io thread, or one comment, which then reads `#n [removed]`. Can target production.                |
| `valleynews.ts`            | Operator tool: post, edit or remove a valleynews.io story (`post <file>`, `edit <id> <file>`, `remove <id>`). Can target production. |
| `verifyPatchesRls.ts`      | Checks row-level security on `patches` (anonymous access denied).                                                                |

Run any of them with `npx dotenv -e .env.development.local -- npx tsx scripts/<name>.ts`.

## `supabase/`

`config.toml` (local stack: project `jshack-me`, ports 5442x) and `migrations/` (34 forward-only SQL
files at v0.478.0). `.branches/` and `.temp/` are CLI state and git-ignored.

## `docs/`

| Path                                 | Kind                                                                                            |
| ------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `handbook/`                          | This maintainer's handbook.                                                                     |
| `project-status.md`                  | Where the project stands, where to pick up, and how it got here.                                |
| `conventions-and-gotchas.md`         | Working conventions, gates, mutation lessons, operational gotchas, invariants. Long; search it. |
| `backlog.md`                         | Deliberately deferred work and future content ideas.                                            |
| `cross-player-architecture.md`       | As-built cross-player system.                                                                   |
| `world-content-architecture.md`      | As-built generated content and its rules.                                                       |
| `procedural-world-architecture.md`   | As-built Harrow Valley: towns, network keys, addresses, joins, travel.                          |
| `world-in-numbers.md`                | The census of the whole world, measured by `scripts/worldCensus.ts`.                            |
| `tutorials-architecture.md`          | As-built in-game tutorials (the home `README`, hackademy.io).                                   |
| `missions-architecture.md`           | As-built contracts: offers, contract networks, keys, payment, the root view.                    |
| `discovery-architecture.md`          | As-built DNS and public web (findit.io, mapit.io).                                              |
| `vulnerability-architecture.md`      | As-built vulnerability system.                                                                  |
| `wallet-architecture.md`             | As-built crypto wallet and chainit.io.                                                          |
| `email-architecture.md`              | As-built email (`mail`, emailit.io).                                                            |
| `talkit-architecture.md`             | As-built forum (talkit.io).                                                                     |
| `hireme-architecture.md`             | As-built contract work (hireme.io and the contractor boards).                                   |
| `valleynews-architecture.md`         | As-built paper (valleynews.io) and the operator's desk that posts to it.                        |
| `e2e-shared-network-verification.md` | Two-player browser journeys and a coverage map.                                                 |
| `legacy/`                            | The retired React app's design, and the rewrite blueprint. Historical.                          |
| `mission-ideas/`                     | Legacy mission designs, kept as inspiration for more contract templates.                        |

## `.claude/`

The project was developed with an AI coding assistant. `.claude/CLAUDE.md` holds always-apply project
rules (they are also stated in this handbook), `.claude/settings.json` its settings, and
`.claude/skills/e2e/SKILL.md` the end-to-end runbook, which is readable by humans too and is the most
detailed guide to driving the game in a browser. None of it is needed to build or run the game.
