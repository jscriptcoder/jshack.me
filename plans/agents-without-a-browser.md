# Plan: agents play without a browser

**Status:** Grilled 2026-12-09. Three slices and a close-out, planned below. Slice 1 merged
(#829, v0.504.0, `jshack-mcp` 0.1.0). Slice 2 built on `feat/mcp-overlays` (v0.505.0,
`jshack-mcp` 0.2.0), merged (#830). Slice 3 merged (#831, v0.506.0), its rate limit live on
prod. The experiment passed 2026-12-09; the npm publish is next.

**Slice 1 as built (2026-12-09).** The contract is on a `display: contents` element in `App.tsx`;
`state.ts` gained `screenCount`, `busyLabel` (moved from `Terminal.tsx`) and `shellState()`;
`BootScreen` reports `onHalt`; `App` takes an optional `resolveBoot`. Two markers beyond the
plan: `data-terminal-overlay` around the full-screen programs, and `readTerminal()` returning
`lines: null` (not `[]`) while the shell is off screen, with `text` holding what is on it
instead, because Solid unmounts the shell's output under an overlay and an empty list would read
as a cleared screen. The prompt is read with its trailing space trimmed (`Password:`). `mcp/` is
an npm workspace; the root `tsconfig.json` references it and vitest includes
`mcp/src/**/*.test.ts`. A reply renders as the new lines, then any screen text, then
`[state] prompt`. `new_game` treats a form still showing after 1.5 s as the form's refusal. The
main chunk went 94 B past the bundle ceiling, which rose 150. Wire-check
`scripts/testMcpSession.ts` 14/14 against `vercel dev`, including the user-agent and the refusal
of a page with no contract. Mutation: 368 killed or timed out of 384 in scope (one runtime
error); the 15 survivors worth killing were killed; 8 are equivalent or unreachable (a null
`textContent`, guards a ready page cannot reach); 7 sit on lines that existed before the slice
(`App.tsx`'s `fresh`, `clearScreen`'s `setScrollback`).

The backlog's "A way for LLM agents to play without a browser — not yet grilled (2026-11-20)".
Since v0.476.0 an agent can read `/llms.txt`, `/llms/commands.md` and `/llms-full.txt` before it
plays, but it still has to drive the browser terminal itself, and most agents cannot. The backlog
leaned towards starting with an MCP server that drives a headless browser (shape 1), to learn
whether agents get past WiFi, find work and finish a contract, and named the first question:
are agents told apart from humans in the world?

Facts the decisions rest on (measured 2026-12-09):

- **A player is two `localStorage` entries**: `jshack.identity` (the Ed25519 key pair,
  `core/identity/identity.ts`) and `jshack.gameConfig` (workstation, username, root password,
  `core/gameConfig/gameConfig.ts`). `jshack:connected-essid`, `jshack:theme` and `jshack:effects`
  sit beside them. Lose the profile and the player is lost for good.
- **The terminal carries no machine-readable state.** No `data-*` attribute or ARIA hook exists
  in `src/ui`. The e2e skill's `wait-for-prompt.js` decides a command has finished by reading
  `document.body.innerText`, stripping clock times, cutting at the status bar's `WLAN0` and
  matching the last line against `[#$>:]$`, for four quiet samples in a row.
- **While a command runs the `<input>` is removed** and a spinner shows; `nano` is a
  `<textarea>`; `lynx` reads every key from `keydown`.
- **The server throttles only mail and talkit posts** (20 an hour each). Nothing caps how many
  identities one client creates or how fast a key acts.
- **One package, no Playwright** in `package.json`.
- **`llms.txt` says today**: play through the browser terminal; the HTTP API is an internal,
  signed interface, not a public one; play at a human-ish pace; do not script floods of new
  identities or requests.

---

## Grill record

All confirmed by the owner on 2026-12-09. Question 1 was put on its own; the owner then asked for
the remaining recommendations as one list, questioned the pace item (14), kept it as recommended,
and accepted the list whole.

### Who agents are

1. **Indistinguishable in the world.** No tag in `who`, `auth.log`, the `/contractors` roll,
   talkit or a shared WiFi's occupants. An agent is a key like any other, and players work out who
   is a bot by how it plays. Rejected: a `[bot]` marker on the handle or hostname, which is a nudge
   that softens the game and that anyone driving a browser by script would sidestep anyway.
2. **Visible to the operator through the user-agent.** The MCP server's browser sends
   `jshack-mcp/<version>`, which Vercel's request logs record. No game code, no column. It is the
   lever for throttling agents apart, if one is ever needed.

### Shape

3. **Shape 1 only: an MCP server that drives a headless browser of the deployed game.** No game
   logic ships outside the bundle, and the agent always plays the deployed version, so nothing has
   to stay in lockstep with the client-side world generator.
4. **Shape 2 waits for evidence; shape 3 never.** A local `core/` client is built only if the
   shape-1 experiment shows the browser is what holds agents back. A hosted endpoint would have the
   server hold players' private keys and generate their worlds, reversing two founding decisions.
5. **It lives in this repo, in `mcp/`, with its own `package.json`.** It depends on the game's
   markup, so the two change together in the same PRs.
6. **Playwright with Chromium, not agent-browser.** A server others run needs a library it can
   depend on, not a CLI installed on one machine. Headless by default; `--headed` to watch.

### The game's side

7. **The terminal exposes a stable markup contract.** On the terminal's root, a contract version
   (`data-terminal-contract="1"`) and a state: `busy`, `ready`, `question` (a prompt such as
   `su`'s `Password:`), `editor` (`nano`) or `browser` (`lynx`); and one element per output line.
   jsdom tests in the game pin it, so a UI change cannot silently break every agent. It retires
   the screen-scraping poller, and the e2e skill can use it too.
8. **No exit code is exposed.** Agents read output as players do. Less contract to keep stable,
   and nothing has asked for it.

### The tools

9. **Five tools.**
   - `new_game({workstation, username, rootPassword})` fills the start form.
   - `run({line})` types a line and waits until the terminal is waiting again. It returns the new
     output lines, the prompt, and the state from item 7. Answering `su`'s password is a `run`
     too; there is no separate `answer_prompt`.
   - `keys({keys})` sends key presses: `lynx`, arrows, Ctrl-C, Ctrl-L.
   - `editor_save({content})` replaces `nano`'s buffer, then Ctrl-O and Ctrl-X.
   - `screen()` returns what the screen shows now and any lines since the last read: how a long
     command is picked up again and how a `lynx` page is read.
10. **Bounds.** `run` waits up to 60 seconds, then returns `busy` with the output so far, and the
    agent picks it up with `screen`. Output is capped at about 400 lines, with a note that it was
    cut; `head` and `grep` are there for the rest.
11. **The server never shields an agent from the game.** `new-game` wipes an agent as it wipes a
    human; no confirmations, warnings or guard rails are added.

### Identity and targets

12. **One server instance is one player.** `--profile <name>` names a persistent browser profile
    under `~/.jshack-mcp/profiles/<name>`, and that folder is the player. Two agents are two server
    entries. No key import or export.
13. **`https://jshack.me` by default; `--url` for `vercel dev` or a preview.** At startup the
    server checks the contract version from item 7 and refuses, with a clear message, when it is
    missing or different.

### Pace and abuse

14. **No artificial delay in the MCP server.** A model's turn already takes about 3–10 seconds
    per command, a fast human's pace. The real asymmetries are endurance (playing all night) and
    parallel identities, which a per-command delay does not touch, and a delay in open-source
    client code binds only the polite. The README asks for a human-ish pace, as `llms.txt` does.
    If pace in the world ever becomes a problem, the lever is a per-key limit on the server, which
    covers scripted browsers too. The owner asked about a delay and kept this.
15. **A Vercel Firewall rate limit on `/api/*` per IP before the package is public**, sized well
    above a human's peak. Configuration, not code; it answers "scripted floods of identities" for
    every client, MCP or not. A dashboard change on the production project, and whether the
    project's plan offers rate limiting is checked when planning.

### Docs, testing, release

16. **`llms.txt` gains a "Play through MCP" section** naming the package as the supported way for
    an agent without a browser. "The HTTP API is internal" stays. `mcp/README.md` holds the
    install and client setup.
17. **Testing.** The markup contract by the game's jsdom tests; the server's pure parts (new
    lines since the last read, state mapping, the caps) by unit tests; and a wire-check,
    `scripts/testMcp*.ts`, that launches Chromium against `vercel dev` and plays a new game,
    `help`, a `su` password, a `nano` save and a `lynx` page.
18. **The close-out is the experiment.** A fresh agent with only the MCP server and `llms.txt`
    (no repo, no skills) plays prod. It passes when the agent gets online, finds hireme and
    finishes one contract; what it trips on goes to `backlog.md`. Subagents doing the game's
    security work get cut off by safety filters, so the run is in the main thread, or the owner
    runs it from a fresh Claude Desktop or Claude Code session.
19. **Publishing to npm (`npx -y jshack-mcp`, name a placeholder) is the last step, after the
    experiment passes**, and the owner runs `npm publish` on their account. Until then it runs
    from a checkout.
20. **Rough slices**, settled when planning:
    1. The markup contract (game version bump) and the server's skeleton with `run` and `screen`
       against the local stack.
    2. `keys`, `editor_save`, and the `question`, `editor` and `browser` states.
    3. `new_game`, profiles, `--url` and `--headed`, and the wire-check.
    4. `llms.txt`, the README and the firewall rule; the experiment on prod; the npm publish.

## Facts the plan rests on (measured 2026-12-09)

- **The terminal's states already exist as signals in `ui/state.ts`**, so the markup contract is
  a derivation, not new state. `Terminal.tsx` derives busy as `pendingPrompt() ? null :
  (childCommand() ?? runningCommand())`; a pending prompt (`su`'s `Password:`, masked or not)
  keeps the input live; `overlayMode()` is `nano`, `compose` (a mail being written, drawn by
  `Nano`), `lynx` or `author` (the credits card, exited with `q`/Escape), and while one is open
  the whole `<main>` is swapped out. `App.tsx` holds the phase (`intro`, `booting`, `terminal`)
  in a local signal; `BootScreen` halts on a kernel panic for a bricked box and never calls
  `onComplete`, so `halted` is a fourth phase only `BootScreen` knows today.
- **Output lines are `<div data-kind>`** (`text`, `error`, `dim`, `prompt`) in one container,
  and the live prompt is a `<span data-kind="prompt">` outside it. The scrollback only grows,
  except `clear`/Ctrl-L and the reset at `state.ts` ~1897, which set it to `[]`; it has no cap.
  So "new lines since the last read" is a count, provided the reader can tell that a clear
  happened in between: a count alone misses `clear` followed by more lines than were there.
- **Every submitted line, a prompt answer included, echoes a `prompt` line** into the scrollback
  as it is submitted (`state.ts` ~1328), so the reader can tell its line was taken before any
  state change shows.
- **The start form has stable ids**: `#intro-workstation`, `#intro-username`, `#intro-password`,
  `#intro-confirm`.
- **Real key events reach `lynx` and `nano`.** `Lynx.tsx` and `Nano.tsx` read `keydown`;
  Playwright's `keyboard.press`/`type` fire one per key, which agent-browser's `fill` does not.
- **Root gates**: `npm run build` is `tsc -b && vite build`, and `tsc -b` follows the root
  `tsconfig.json`'s references; vitest's `include` is `src/**/*.test.{ts,tsx}`; `eslint .` lints
  the whole tree. The `playwright` npm package downloads no browser on install
  (`npx playwright install chromium` does), so adding it to the install Vercel runs costs a few
  MB, not a browser.
- **`public/llms.txt` is hand-written**; `scripts/llms.ts` appends the generated command
  reference to make `llms-full.txt` on every build, so a new section reaches both files.
- **The Vercel API does not report the team's plan**, so whether WAF rate limiting is available
  is read off the dashboard in slice 3.

## Changes from the grill's rough slices (item 20)

- **`new_game` and profiles move into slice 1.** A fresh profile opens on the start form, so no
  `run` can happen without them: they are the walking skeleton, not a later slice.
- **The contract names every state in slice 1**, the full-screen ones included, because the
  attribute is one derivation and `run` must stop waiting when `nano` or `lynx` takes the screen
  even before the tools that drive them exist. Beyond item 7's five, the contract adds the
  phases a player passes through outside the shell: `start` (the form), `booting`, `halted` (a
  bricked box's panic) and `card` (`author`). The five tools stay five.

## The contract

On one element wrapping the app (`App.tsx`):

- `data-terminal-contract="1"`.
- `data-state`: `start`, `booting`, `halted`, `ready`, `busy`, `question`, `editor` (`nano` or a
  mail being written), `browser` (`lynx`) or `card` (`author`).
- `data-screen`: a number that goes up every time the scrollback is reset (`clear`, Ctrl-L, the
  reset at ~1897).

Inside it, the existing `data-kind` lines in a container marked `data-terminal-output`, and the
live prompt marked `data-terminal-prompt`. Nothing else is promised; `screen()` reads the
overlay's text as `innerText`.

The reader is one self-contained function, `readTerminal()` (`mcp/src/readTerminal.ts`): it takes
no imports and closes over nothing, because Playwright serialises it into the page with
`page.evaluate`. It returns `{ contract, state, screen, prompt, lines }`. Its tests render the
game's real `<App>` in jsdom, so the reader and the markup cannot disagree without a test failing.

---

## Slice 1: an agent starts a player and plays the shell (game v0.504.0, `jshack-mcp` 0.1.0)

**Value:** an MCP client (Claude Code, Claude Desktop) with the server configured starts a new
player, runs shell commands, answers `su`'s password, and comes back to the same player next
time, with no browser of its own.

**Acceptance criteria**

1. The app's root carries `data-terminal-contract="1"` and a `data-state` that reads `start` on
   the form, `booting` during the boot, `halted` on a bricked box's panic, `ready` at the
   prompt, `busy` while a command runs, `question` while a prompt such as `Password:` waits,
   `editor` in `nano` or a mail being written, `browser` in `lynx`, `card` on the `author` card.
2. `data-screen` goes up by one on `clear`, on Ctrl-L and on the scrollback reset, and nowhere
   else. Output lines and the live prompt carry the markers above.
3. `readTerminal()` run against the real `<App>` in jsdom returns each of those states, the
   prompt text (the `Password:` message in `question`), and the lines.
4. `new_game({workstation, username, rootPassword})` on the start form fills the four fields,
   submits, and returns once the state is `ready` (or `halted`) with the boot's lines. Called
   anywhere but the start form it refuses with the state it found. The form's own refusals
   (a bad name, mismatched passwords) come back as the form shows them.
5. `run({line})` from `ready` or `question` types the line, presses Enter and returns
   `{ state, prompt, lines }` once the line's echo has landed (or the screen was reset) and the
   state is anything but `busy`. `lines` are the lines added since the line was typed, the
   echo included. From any other state it refuses with the state it found.
6. `run` returns after 60 seconds with `state: "busy"` and the lines so far. `screen()` returns
   `{ state, prompt, lines }` with the lines added since the last `run` or `screen`, and on an
   overlay the overlay's text instead.
7. Lines are capped at 400 per reply, keeping the newest, with a first line saying how many were
   cut.
8. `--profile <name>` (default `default`) keeps the player in
   `~/.jshack-mcp/profiles/<name>`; a second start on the same profile comes back to the same
   player (`identity` prints the same key). `--url` (default `https://jshack.me`) and
   `--headed` work. The browser's user-agent ends with ` jshack-mcp/<version>`.
9. At start the server opens the URL and refuses, with a message naming the URL and the
   version it expected, when the page carries no contract or a different one.

**Shape**

- Game: `screenGeneration` signal beside `scrollback` in `ui/state.ts`, bumped by the three
  resets; `App.tsx` wraps its `Switch` in the contract element and derives `data-state` from
  its phase, a halted flag `BootScreen` reports through a new `onHalt`, `pendingPrompt`,
  `overlayMode` and the busy derivation (moved from `Terminal.tsx` into `state.ts` so both read
  one). Markers on the output container and prompt span in `Terminal.tsx`.
- `mcp/` becomes an npm workspace (root `"workspaces": ["mcp"]`), `name: "jshack-mcp"`, `bin`
  pointing at its built entry, dependencies `@modelcontextprotocol/sdk`, `playwright`, `zod`.
  Its `tsconfig.json` joins the root references (so `npm run typecheck` and the build cover it),
  and the root vitest `include` gains `mcp/src/**/*.test.ts`. Every relative import ends in
  `.js`.
- `mcp/src/readTerminal.ts` (above); `mcp/src/runLoop.ts`, pure: given the snapshot before the
  line, the latest snapshot and the elapsed time, decide whether `run` is done and which lines
  it returns, plus the cap; `mcp/src/session.ts`, the Playwright side: a persistent context
  per profile, the user-agent, the contract check, the polling with `page.evaluate`;
  `mcp/src/server.ts`, the three tools over stdio.
- The e2e skill's `wait-for-prompt.js` becomes a wait on `data-state`, which retires the clock
  and status-bar workarounds in `driving-the-terminal.md`.
- Bundle: a few hundred bytes. `checkBudgets` runs in `npm run build`.

**TDD**

- RED → GREEN in this order: `data-state` per state in `App.test.tsx`/`Terminal.test.tsx`
  (the form; booting; a halted boot; ready; busy while a command is held open; `question` on
  `su`; each overlay); `data-screen` on `clear`, Ctrl-L and a reset, and not on an ordinary
  line; `readTerminal` against the rendered app (state, prompt, lines, and the `Password:`
  prompt); `runLoop` (done when echoed and not busy; done on a reset with no echo; not done while
  busy; busy after 60 s with the lines so far; a `nano` mid-run ends the wait in `editor`; the
  cap keeps the newest 400 and says how many were cut); the tools' refusals by state; the
  contract check (none, a different version, the right one).
- Wire-check: `scripts/testMcpSession.ts` against `vercel dev` (+ supabase), driving the server
  over stdio as a client does, with a temporary profile: `new_game` → `ready`; `run help`
  returns lines; `run su` → `question` with `Password:`; the root password → a `#` prompt;
  `run nano /tmp/x` → `editor`; close the server, start it on the same profile → `ready` and
  `identity` unchanged; a `--url` at a page with no contract → refused. Needs
  `npx playwright install chromium` once on the machine.
- Mutation gate at the end: Stryker on `runLoop.ts` and `readTerminal.ts`, and on the state
  derivation in `state.ts`/`App.tsx` scoped to the changed lines, json reporter.

**Gates:** `npm run typecheck`, `npm run lint`, `npm run test:run`, `npm run build`; version bump
in `package.json` and `package-lock.json`. No migration. Confirm the Vercel preview builds with
the workspace (the install it runs now includes `playwright`, no browser).

---

## Slice 2: an agent works in `nano`, `lynx` and mail (`jshack-mcp` 0.2.0)

**Value:** the full-screen programs, the editor and the text browser, which hold the job board,
the mail and every public site, are as usable to an agent as the shell.

**Acceptance criteria**

1. `editor_save({content})` in `editor` replaces the buffer with `content`, presses Ctrl-O, then
   Ctrl-X, and returns `run`'s reply once the editor has closed: `ready` and the save's lines.
   A mail being written is sent the way `nano`'s save sends it. Outside `editor` it refuses with
   the state it found.
2. `keys({keys})` presses a sequence in order: named keys (`Enter`, `Escape`, `Tab`,
   `Backspace`, the arrows, `Ctrl-C`, `Ctrl-L`, `Ctrl-O`, `Ctrl-X`) and plain text typed one
   key at a time. It returns `screen()`'s reply once the screen has settled. An unknown key
   name refuses before anything is pressed.
3. In `browser` and `card`, `screen()` returns the overlay's text: the page, its numbered links
   and the status line. In `lynx`, following link 3 with `keys(["3", "Enter"])` and filling a
   form field work as they do for a player's keyboard.
4. `Ctrl-C` through `keys` interrupts a `busy` command, and `run`'s 60-second `busy` reply can be
   picked up with `screen()` until the state leaves `busy`.

**Shape**

- `mcp/src/keys.ts`, pure: parses the key list into Playwright presses and text, refusing an
  unknown name. `session.ts` gains the press loop and the overlay read. `server.ts` gains the two
  tools. No game change, so no game version bump.

**TDD**

- RED → GREEN: the key parser (each named key, text, a mix, an unknown name); `editor_save`'s
  refusals by state; the overlay read in `readTerminal` against the rendered `Nano`, `Lynx` and
  `Author` (extends slice 1's tests).
- Wire-check: `scripts/testMcpSession.ts` grows: `nano /tmp/x` → `editor_save("hello")` →
  `cat /tmp/x` prints `hello`; `lynx findit.io` → `browser`, follow a link with `keys`, `q` →
  `ready`; `mail` to send a message to the player's own address through `editor_save`, and
  `mail` reads it back; a `ping` held with Ctrl-C ends.
- Mutation gate at the end: Stryker on `keys.ts` and the changed lines of `readTerminal.ts`.

**Gates:** as slice 1, without the game version bump.

---

**Slice 2 as built (2026-12-09).** The plan's "no game change" did not hold. A write-out goes to
the server and its `[ Wrote N lines ]` arrives later; a second save writing the same status
changes nothing on screen, so no reading of the text tells "done" from "not started", and
Ctrl-X pressed during the write lost the editor's report and its overwrite question. So the
game says it (criteria confirmed 2026-12-09): `Nano` and `Lynx` carry `aria-busy` while a
write-out or a request is out, and the reader reports that as `busy`; nano's overwrite question
carries `data-terminal-prompt`, so a reply reads `[editor] File was modified… (y/n)`; the
reader gains `status` (an overlay's `role="status"` line) and reads nano's buffer, which no
`innerText` includes. A real bug found on the way: Ctrl-O then Ctrl-X quickly reopened the
editor when the write landed (`saveEditor` set the overlay back); it now advances the base only
while the same file is still open. `editor_save` returns the editor's status line as the reply's
text once the shell is back; on the question or a write never answered it stays in the editor.
`keys` takes a key name or text; an unknown `Ctrl-` entry refuses (the one carve-out, chosen
over "a name or one character"); it settles when not busy and unchanged for 300 ms, capped at
10 s. Wire-check 30/30, everything through the tools: nano round trip, crack and join a network,
`apt install lynx mailutils`, sign up at emailit.io by its lynx form, follow a link, `mail
login`, `mail send` to itself through `editor_save`, the mail arrives, a `ping -c 100` stopped
with Ctrl-C. For slice 3's guidance: a lynx page whose first selectable is a field opens typing
into it, so `q` is typed; `Escape` first, as the hint line says. The main chunk went 31 B past
the ceiling, which rose 100. Mutation: 238 of 251 killed or timed out; the 2 survivors worth
killing were killed; the rest are unreachable defaults, a jsdom-only difference and a line older
than the slice.

## Slice 3: agents are told how to play through MCP (game v0.506.0)

**Value:** an agent that reads `llms.txt` learns that it can play through the MCP server, and how
to run it; and no client, MCP or otherwise, can flood the API with requests from one address.

**Acceptance criteria**

1. `public/llms.txt` gains "Play through MCP" after "Getting started": what the server is, the
   one-line client setup (`npx -y jshack-mcp`, `--profile`), the five tools and the states, that
   the profile folder is the player, and that a human-ish pace is asked for. "Playing fair"
   still says the HTTP API is internal. `llms-full.txt` carries it after the build.
2. `mcp/README.md`: install (including `npx playwright install chromium`), the client config for
   Claude Code and Claude Desktop, the flags, the tools, the states, and running against
   `vercel dev`.
3. A WAF rate limit on `/api/*` per IP is live on the production project, sized from the busiest
   minute of play in prod's request logs with a wide margin. The owner adds it on the dashboard;
   if the plan offers no rate limiting, the owner decides between `@vercel/firewall`'s
   `checkRateLimit` in code (its own small slice) and going without.

**Shape:** docs and configuration. The npm name is checked as free (`npm view jshack-mcp`)
before the README promises it; if it is taken, the owner picks another.

**Evidence:** `N/A` for TDD and mutation (no behaviour in code). The build writes
`llms-full.txt` with the section; the deployed `/llms.txt` shows it; the rate limit is checked by
the dashboard's rule and one burst from a script against a preview that answers 429 past the
limit.

**Gates:** `npm run lint`, `npm run build`; version bump.

**Slice 3 as built (2026-12-09).** `jshack-mcp` was free on npm but stays unpublished until
after the experiment, and the merge deploys `llms.txt`, so both docs give the setup from a
checkout (clone, `npm install`, `npx playwright install chromium`, `npm run build -w mcp`, then
`node <checkout>/mcp/dist/server.js`); the publish swaps it for `npx -y jshack-mcp` (criteria
confirmed 2026-12-09). Proof: the README's steps in a fresh clone of the public repo passed the
wire-check 30/30 with that clone's server, and its `claude mcp add` line read "Connected" in
`claude mcp list`. The team is on Hobby, which offers WAF rate limiting (one rule a project,
counted per IP in a fixed window of 10 s to 10 min, per region, 1M allowed requests included),
so no code fallback. Prod's request logs could not size it: Hobby keeps an hour, and the last
hour and 7 days were empty. Measured instead through a counting proxy in front of `vercel dev`:
the wire-check, an agent at machine speed, made 43 `/api` requests, 32 in its busiest minute
and 9 in its busiest 10 s, about one a command. The rule `api-per-ip` (path starts with `/api/`,
key IP, 300 per 60 s, fixed window, 429) was added and published with `vercel firewall rules
add` on 2026-12-09; a burst of 320 empty POSTs to prod's `/api/network` got 300 × 400 then
20 × 429, starting at request 301.

---

## Close-out: the experiment, then the npm publish

1. **The experiment (item 18).** A fresh agent with only the MCP server (from the checkout,
   against prod) and the URL of `llms.txt`, no repo and no skills, plays a new player. It passes
   when the agent gets online, finds hireme and finishes one contract. The run is in the main
   thread, or the owner runs it from a fresh Claude Desktop or Claude Code session. What it trips
   on goes to `backlog.md`; anything that stops it is fixed as a follow-up slice before the
   publish. **Passed 2026-12-09**, after #831 merged: a headless `claude -p` in an empty folder,
   `--strict-mcp-config` with only `jshack` (checkout build, prod, profile `closeout-20261209`),
   `--disable-slash-commands`, WebFetch limited to `jshack.me`, file, shell and agent tools
   denied. It got online, found hireme through hackademy's "Getting paid", took Saltmarsh
   Energy's §1,000 port-forward contract and was paid: 56 tool calls, 57 turns, $0.56. Nothing
   stopped it; what slowed it is in `backlog.md` under the entry for this epic.
2. **Publish (item 19).** The owner runs `npm publish -w mcp` on their npm account, then
   `npx -y jshack-mcp --profile test` from a clean folder reaches `ready` on prod. In the same
   change, `public/llms.txt`'s "Play through MCP" and `mcp/README.md`'s "Install" and "Add it to
   a client" swap the checkout setup for `npx -y jshack-mcp` (still with
   `npx playwright install chromium` once), with a game version bump.
3. Retire this plan: the as-built goes to `project-status.md` (a new numbered item) and the
   backlog entry is marked shipped, with what was left out (shape 2's trigger, key import and
   export, an exit code).
