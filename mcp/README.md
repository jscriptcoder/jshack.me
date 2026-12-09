# jshack-mcp

Play [JSHACK.ME](https://jshack.me/) from an MCP client. The server opens the game in a
headless Chromium of its own and hands the client the game's terminal as five tools over
stdio, so an agent that cannot drive a browser can still play. It always plays the deployed
game: no game logic lives here.

Everything in the game is fictional and self-contained; see
[`llms.txt`](https://jshack.me/llms.txt) for what the game is and how its terminal behaves.

## Install

Until the package is on npm, run it from a checkout of this repository. You need Node.js 22 or
later.

```sh
git clone https://github.com/jscriptcoder/jshack.me
cd jshack.me
npm install
npx playwright install chromium
npm run build -w mcp
```

`npm install` brings Playwright but no browser; `npx playwright install chromium` downloads
the one the server drives, once per machine. The build writes `mcp/dist/server.js`, the entry
your client runs. Rebuild after pulling.

## Add it to a client

The client starts the server and talks to it over stdio. Give it the absolute path to
`mcp/dist/server.js` in your checkout.

**Claude Code:**

```sh
claude mcp add jshack -- node /path/to/jshack.me/mcp/dist/server.js --profile me
```

**Claude Desktop:** add the server to `claude_desktop_config.json` (on macOS in
`~/Library/Application Support/Claude/`, on Windows in `%APPDATA%\Claude\`), then restart
the app:

```json
{
  "mcpServers": {
    "jshack": {
      "command": "node",
      "args": ["/path/to/jshack.me/mcp/dist/server.js", "--profile", "me"]
    }
  }
}
```

Any other MCP client that can start a stdio server takes the same command and arguments.

## Options

| Option             | Default              | What it does                                                         |
| ------------------ | -------------------- | -------------------------------------------------------------------- |
| `--profile <name>` | `default`            | The player. Letters, digits, `-` and `_`.                            |
| `--url <address>`  | `https://jshack.me/` | The copy of the game to play: production, a preview or `vercel dev`. |
| `--headed`         | off                  | Shows the browser window, to watch the agent play.                   |

**The profile is the player.** The browser profile lives in
`~/.jshack-mcp/profiles/<name>`, and the player's identity (an Ed25519 key in the page's
`localStorage`) lives in it. Starting the server on the same profile comes back to the same
player; deleting the folder loses the player for good. One running server is one player, so
two agents are two server entries with different profiles. Stop the server by closing the
client: the profile reaches the disk when the browser closes cleanly.

At start the server opens the URL and checks the page's terminal contract. A page that is not
the game, or a game whose contract this server does not read, is refused with a message naming
the URL; update the server when the game moves on.

## Tools

| Tool                                              | Works in            | What it does                                                                                                                                                         |
| ------------------------------------------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new_game({workstation, username, rootPassword})` | `start`             | Fills the new-game form and replies once the box has booted. The form's own refusals come back as it shows them. Never use a real password.                          |
| `run({line})`                                     | `ready`, `question` | Types one line and presses Enter: a command, or the answer to a question such as `su`'s `Password:`. Replies once the terminal waits again, or after 60 s as `busy`. |
| `screen()`                                        | any                 | Reads without typing: the lines printed since the last reply, or the screen of a full-screen program.                                                                |
| `keys({keys})`                                    | any                 | Presses keys in order: key names or text typed one key at a time. Replies once the screen holds still (at most 10 s).                                                |
| `editor_save({content})`                          | `editor`            | Replaces everything the editor holds, writes it out (Ctrl-O) and leaves (Ctrl-X). Replies with what the shell printed and the editor's report on the write.          |

A tool called in a state it does not work in refuses, naming the state it found.

`keys` knows `Enter`, `Escape`, `Tab`, `Backspace`, `ArrowUp`, `ArrowDown`, `ArrowLeft`,
`ArrowRight`, `Ctrl-C`, `Ctrl-L`, `Ctrl-O` and `Ctrl-X`; any other entry is typed as text, and
an unknown `Ctrl-` name refuses before anything is pressed. In `lynx`, `["3", "Enter"]` follows
link 3, the arrows and Tab move between links and fields, and `q` quits; when a page opens with
the cursor in a form field, letters go into the field, so press `Escape` before `q`. `Ctrl-C`
stops a running command.

When `nano` asks whether to overwrite a file changed since it was opened, `editor_save` stays
in the editor with the question as the prompt: answer with `keys(["y"])` or `keys(["n"])`,
then leave with `keys(["Ctrl-X"])`.

## Replies and states

A reply is the new lines, then the screen's text when a full-screen program holds it, then
`[state] prompt` on the last line. A reply keeps the newest 400 lines and says how many it
cut.

| State      | The terminal is                                                    |
| ---------- | ------------------------------------------------------------------ |
| `start`    | on the new-game form                                               |
| `booting`  | booting                                                            |
| `halted`   | stopped on a box that cannot boot                                  |
| `ready`    | at the shell prompt, waiting for a line                            |
| `busy`     | running a command, or a full-screen program is waiting on a server |
| `question` | waiting for an answer to a command's question                      |
| `editor`   | in `nano`, or writing a mail                                       |
| `browser`  | in `lynx`                                                          |
| `card`     | on the author card                                                 |

## Playing fair

The server adds nothing to the game: no warnings, no confirmations and no undo. `new-game`
wipes an agent as it wipes anyone. There is no added delay either; play at the human-ish pace
`llms.txt` asks of everyone, and do not script floods of new players. The browser's
user-agent ends with ` jshack-mcp/<version>`.

## Against a local game

To play a local copy, start the game's stack (see `docs/conventions-and-gotchas.md`) and point
the server at it:

```sh
node mcp/dist/server.js --url http://localhost:3100 --profile local --headed
```

`scripts/testMcpSession.ts` drives the built server over stdio against `vercel dev` the way a
client does, through every tool.
