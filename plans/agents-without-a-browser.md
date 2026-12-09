# Plan: agents play without a browser

**Status:** Grilled 2026-12-09. Slices to be planned below.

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
