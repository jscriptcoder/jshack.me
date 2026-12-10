# Two players

**Read [`docs/e2e-shared-network-verification.md`](../../../../docs/e2e-shared-network-verification.md)
before driving any cross-player scenario.** It writes up a bricked gateway, a multi-occupant
same-LAN encounter, the web surface, the path sweep and the text browser as full journeys, and
carries the two-player mechanics, the ESSID-discovery constraint, and a known client defect worth
not misreading as a test failure.

## Second identity (cross-player loop)

Player A does the setup ([reaching-a-state.md](reaching-a-state.md), then `sshd`, then [reaching-a-state.md](reaching-a-state.md#shell-on-the-ap-gateway) and `nano rules.v4` to publish a forward).
Then mint player B:

```bash
agent-browser eval "localStorage.clear()"
agent-browser open http://localhost:3100        # → NEW GAME mints a fresh identity
```

A's state PERSISTS server-side (registry + journal keyed by A's owner key), so B attacks A's
public IP. **Confirm B's identity differs from A's** before trusting the result.

**After a reload, `agent-browser press Enter` is silently lost** — characters accumulate with no
submit. Dispatch a native keydown instead:
```js
i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }))
```

### A player whose box was BORN with the service you need

Verified 2026-10-08 (v0.330.1). Since v0.330.0 a workstation's first boot leaves it running 1–3
services drawn from its identity (`sshd`, `vsftpd`, a web server, `mysqld`, `redis-server`; since
v0.333.0 the web server is `nginx` or `apache2`, 50/50), so B can
sweep A's box with no setup on A beyond joining WiFi. The run: A on `LINKSYS-8939`, B re-scanned
until it showed (34 scans), `nmap -sV <A>` listed A's three born services, `hydra <A> ssh` found
`guest`, `ssh guest@<A>` landed on `guest@alicebox`.

| Trap | What actually works |
|---|---|
| A was born without the service the scenario needs | Read A's boot screen: one `[  OK  ] Started …` line per running service (`OpenBSD Secure Shell server` is sshd). Re-mint A (`localStorage.clear()` + reload + NEW GAME) until it shows, about 2 in 5 for sshd — or `su` and start it, which is not the born case |
| `agent-browser fill "input >> nth=0" …` on the NEW GAME form | Fills nothing, and START answers `Enter a name for your workstation`. Set all four inputs in one `eval` through the native setter (`Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, v)` then an `input` event), and read the values back before START |
| `ssh: connect to host … Network error` partway through a long run | The `npm run vercel:dev` background task hit the harness's default 30-minute limit and was killed. Start it with the maximum background `timeout` (7200000) for any two-player run; a restart reloads every open page, which reboots both players and drops what was typed |
| Catching the boot screen's lines | They are gone once the terminal takes over. Poll `get text body` every second for `Reached target Multi-User` and grep `Started` in the same call |

### Two players on one network, without waiting for the injector

**Both players must start in the same town**: a scan shows only the player's own town, and a
join anywhere else is refused. Read each key's town offline
([reaching-a-state.md](reaching-a-state.md), "A fresh player stands in the town their key
draws") and re-mint B (`localStorage.clear()`, reload, NEW GAME) until B's town is A's: about one
try in three when A is in Ridgemont or Kingsford, about one in thirty for a village. Two fresh
players share a town about 18% of the time.

Verified 2026-10-12 (v0.366.0), when every player stood in Ridgemont: A and B met on
BUY-N-LARGE after 7 and 5 scans, no luck involved. A scan's base draw is `generateWifi({ seedPubkeyHex, town, scanIndex })`, fixed per player
and per scan, and the first `airodump-ng` is scan 1. Mint both players, read each key
(`JSON.parse(localStorage.getItem('jshack.identity')).publicKeyHex`), and compute offline the
network both will be shown soonest:

```ts
import { generateWifi } from './src/core/generation/generateWifi.js';
const firstSeen = (key: string) => {
  const seen = new Map<string, { index: number; password: string }>();
  for (let scanIndex = 1; scanIndex <= 60; scanIndex++)
    for (const network of generateWifi({ seedPubkeyHex: key, town: 'Ridgemont', scanIndex }))
      if (network.crackable && !seen.has(network.essid))
        seen.set(network.essid, { index: scanIndex, password: network.password ?? '' });
  return seen;
};
// keep the ESSIDs both maps hold, sort by alice.index + bob.index, take the first
```

`generateWifi` draws from the town's pool, so pass both players' town (`startingTown(key)`); the
snippet names Ridgemont. A network whose key reads `r0/t0/n166` is a drawn one with no declared
name; skip it and take one that reads as a name. To pick a target box on the network as well, filter
`generateHomeLan(key).hosts` for machines whose `hostServices(key, host)` include
`SERVICE_CATALOG.ssh`, and recover each account's word by matching its `/etc/passwd` md5 against
`ALL_GENERATED_PASSWORDS` (as `scripts/testSshKeyLogin.ts` does). Verified 2026-12-07 (v0.497.0):
SUITE-401 on Alice's scan 16 and Bob's 10, as predicted.

**Faster than re-minting: choose the player offline and plant it.** Re-minting through NEW GAME
until a key lands in the right town costs a boot per try, and the boot often runs past the CLI's
~30 s (`os error 10060`), so half the tries are lost. Instead, loop `generateIdentity()`
(`core/identity/identity.ts`) offline until `startingTown(key)` is the town you need, its
`startingServices(key)` (`core/boot/firstBoot.ts`) hold the service you need, and the first
scans (`generateWifi` above) show the shared network. Then, in a session already on the page:

```js
localStorage.setItem('jshack.identity', JSON.stringify({ publicKeyHex, privateKeyHex }));
localStorage.setItem('jshack.gameConfig', JSON.stringify({ machineName: 'bobbox', username: 'bob', rootPassword: 'toor-pass' }));
location.reload();
```

The page boots straight into that player, first boot included; no NEW GAME. Keep the pair in a
scratch file: a player lost to `close --all` comes back the same way, with everything the server
holds (home files, wallet, leases). Verified 2026-12-10 (v0.510.0): two such players met a third,
born naturally, on HOOLI-SEC on the scans predicted, and one restored after `close --all` was
still served the buyit.io module it had paid for before the close.

**After `localStorage.clear()` and a reload, NEW GAME takes a few seconds to appear.** Clicking it
at once fails with no button found, and the form never opens. Poll for the button
(`[...document.querySelectorAll('button')].some(b => b.innerText.trim() === 'NEW GAME')`) and
then for the form's four inputs before setting them. `agent-browser click "button:has-text(...)"`
is not a selector it accepts: click through `eval` instead.

| Trap | What actually works |
|---|---|
| `nmcli connect <ESSID>` → `network "<ESSID>" not found` after scanning past it | `nmcli` reads the LATEST scan only. Each player runs `airodump-ng` exactly the number of times the script gave, then connects |
| An ESSID like `r0/t0/n72` in the output | That is a drawn network's key, not its name ([reaching-a-state.md](reaching-a-state.md), "a box on a deep layer"). Take a row whose ESSID reads as a name, or map it with `essidOf(key)` |
| The owner's `cat /var/log/access.log` is EMPTY after a visitor's requests | A command on your own box asks the server nothing, so lines another player caused show only after the owner's next action that writes (a `curl localhost` did it). Check the row first: `select content from patches where machine_id = '<name>-<id>' and path = '/var/log/access.log'` |
| A guest's `ls /etc` on a player's box prints nothing, and ftp `get` answers `550` | The tree a guest is served is pruned to its tier. `/var/log/*` is what a guest can read and `get` there |
| `put note '/tmp/x",y'` at the `ftp>` prompt answers `553 Could not create file: /home/guest/'/tmp/x",y'` | The ftp shell does not read quotes: the name is taken as typed, quotes and all, and resolved as relative. Type the remote name unquoted (`put note /tmp/x",y`); a `guest` upload to `/tmp` on a player's box lands (verified 2026-10-18, v0.404.0) |
| The prompt wait ([driving-the-terminal.md](driving-the-terminal.md)) returns `prompt` and the tail shows no output | A command that answers in under a second can land AFTER the wait saw the old prompt quiet. Sleep 3 s and read the tail again before calling it empty |

### Two terminals of ONE player (`xterm`)

Verified 2026-10-07 (v0.324.0) checking that a WiFi change in one tab reaches the other.

1. In the player's session, type `xterm`. It opens a second tab in the SAME agent-browser session
   (same `localStorage`, same identity) — do not mint a second `--session`, which is a second player.
2. `agent-browser --session alice tab list` shows `t1` and `t2`; switch with `tab t1` / `tab t2`
   before every type or read. The new tab is the active one right after `xterm`.
3. Read each tab's WiFi state off the HUD rather than running a command:
   `(() => { const t = document.body.innerText; return t.slice(t.lastIndexOf("WLAN0")) })()`
   gives `WLAN0 DOWN ESSID —` or `WLAN0 <ip> ESSID <name>`.

| Trap | What actually works |
|---|---|
| `nmcli connect <ESSID>` in the new tab → `network "<ESSID>" not found` | Each tab keeps its OWN scan list in memory; the scan in tab 1 is not tab 2's. Connect from the tab that ran `airodump-ng`, or scan in tab 2 first (which re-rolls, so the network may not show) |
| A long `eval` that waits for the prompt dies with `os error 10060` | The command still ran; the CLI call timed out. Read the tail with a separate `eval` |
| A background helper running several tab switches in one call | Switches can race and the commands land in the wrong tab. One tab switch, one command, one read per step |
| Tab 1 is at `ftp>` (or `mysql>`/`redis>`) and you need a second tab | `xterm` there is an invalid sub-shell command, and opening the page again boots a tab that closes every open `ftp` row as `abandoned`. Run `xterm` FIRST, then open the sub-shell in tab 1 (verified 2026-10-18, v0.405.0) |
