import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library';
import { Terminal } from './Terminal.js';
import {
  pendingPrompt,
  runInput,
  scrollback,
  setInput,
  setEffect,
  setOverlayMode,
  setTheme,
  startGame,
} from '../state.js';
import { SEED_CONFIG } from '../seed.js';
import { CONNECTED_ESSID_KEY } from '../connectionPersistence.js';
import { generateHomeLan } from '../../core/generation/generateHomeLan.js';
import { buildRemoteHostFs } from '../../core/generation/remoteHostFs.js';
import { readOpenPorts } from '../../core/services/pidfile.js';
import { SERVICE_CATALOG } from '../../core/services/serviceCatalog.js';
import { lanLeaseCacheIn } from '../../core/network/lanLeaseCache.js';
import { binaryStub } from '../../core/generation/binaries.js';
import { machineIdForLanHost } from '../../core/generation/lanHostIdentity.js';
import { EFFECT_NAMES } from '../../core/theme/effects.js';
import type { ThemeId } from '../../core/theme/themes.js';
import { asAbsPath } from '../../core/types.js';
import { wifiPoolOf } from '../../core/generation/generateWifi.js';
import { RIDGEMONT } from '../../core/generation/world.js';

/** Fresh terminal state per test — the module-singleton session + signals are
 *  rebuilt by `startGame`, which also clears the scrollback, so this both
 *  initialises the game and resets state between tests. Clearing the persisted
 *  WiFi connection first guarantees each test starts OFFLINE, so a prior test's
 *  nmcli connect can't leak an online wlan0 into the next. */
const renderTerminal = () => {
  localStorage.removeItem(CONNECTED_ESSID_KEY);
  startGame(SEED_CONFIG);
  return render(() => <Terminal />);
};

/** Close whatever full-screen app a test left open. `startGame` does not touch the
 *  overlay and should not: no player can start a game from inside one, because the
 *  app holds the keyboard and there is no prompt to type into. So the reset belongs
 *  to the harness — and it goes here rather than in `renderTerminal` because the
 *  tests that hand-roll their own `startGame` need it just as much. Without it, a
 *  test that leaves an app open hands the NEXT one a terminal with no input field,
 *  which reads as that test's own failure. */
afterEach(() => setOverlayMode(null));

/** Switch every neon effect back on. Like the theme they are a module signal that
 *  outlives each test, and `startGame` does not reset them (a new game in a real
 *  browser gets the full look by wiping the origin instead), so a test that took
 *  the HUD away would otherwise hand every later one a terminal without it. */
afterEach(() => {
  for (const name of EFFECT_NAMES) setEffect(name, true);
});

const runCommand = (value: string) => {
  const field = screen.getByRole('textbox', { name: /terminal input/i });
  fireEvent.input(field, { target: { value } });
  fireEvent.keyDown(field, { key: 'Enter' });
};

const inputField = () => screen.getByRole('textbox', { name: /terminal input/i });

/** The prompt is swapped out for the busy bar while a command runs, so it only
 *  returns once the shell is genuinely idle — which is a beat AFTER a streamed
 *  command's last output line paints. Await it (having first awaited that line,
 *  or this resolves against the prompt the command hasn't taken yet) before
 *  submitting the next command. */
const awaitPrompt = (timeout = 4000) =>
  screen.findByRole('textbox', { name: /terminal input/i }, { timeout });

describe('Terminal', () => {
  it('shows the JSHACK.ME banner with the current version and help hint on boot', () => {
    renderTerminal();

    const banner = screen.getByTestId('terminal-banner');
    expect(banner).toHaveTextContent(`v${__APP_VERSION__}`);
    expect(banner).toHaveTextContent('Type help for available commands');
  });

  it('hands the whole banner to the glitch layers, so the split copies match it', () => {
    // The neon glitch draws two offset copies of the banner from this attribute.
    // A copy that differed from the banner, even by a trailing line, would tear
    // away from the art it is meant to shadow.
    renderTerminal();

    const banner = screen.getByTestId('terminal-banner');
    expect(banner.dataset.text).toBe(banner.textContent);
  });

  it('echoes the typed command above its output', async () => {
    renderTerminal();
    runCommand('cat /etc/passwd');

    expect(
      await screen.findByText('alice@workstation:/home/alice$ cat /etc/passwd'),
    ).toBeInTheDocument();
    expect(await screen.findByText(/^alice::1000:1000:alice/)).toBeInTheDocument();
  });

  it('shows "command not found" for an unknown command', async () => {
    renderTerminal();
    runCommand('frobnicate');

    expect(await screen.findByText(/command not found/i)).toBeInTheDocument();
  });

  it('accumulates successive commands in the scrollback', async () => {
    renderTerminal();
    runCommand('cat /etc/passwd');
    await screen.findByText(/^alice::1000:1000:alice/);
    runCommand('frobnicate');
    await screen.findByText(/command not found/i);

    expect(screen.getByText('alice@workstation:/home/alice$ cat /etc/passwd')).toBeInTheDocument();
    expect(screen.getByText('alice@workstation:/home/alice$ frobnicate')).toBeInTheDocument();
  });

  it('numbers each line when -n is passed', async () => {
    // /etc/passwd is root (md5'd hunter2) on line 1, alice (empty hash) on
    // line 2 — asserting BOTH catches "counter doesn't increment" mutants.
    renderTerminal();
    runCommand('cat -n /etc/passwd');

    expect(await screen.findByText(/^1 root:2ab96390/)).toBeInTheDocument();
    expect(await screen.findByText(/^2 alice::1000/)).toBeInTheDocument();
  });

  it('shows an "unrecognized option" error for an unknown flag', async () => {
    renderTerminal();
    runCommand('cat -xyz /etc/passwd');

    expect(await screen.findByText('cat: unrecognized option: -xyz')).toBeInTheDocument();
  });

  it('passes a quoted multi-word string through to echo as one token', async () => {
    renderTerminal();
    runCommand('echo "hello world"');

    expect(await screen.findByText('hello world')).toBeInTheDocument();
  });

  it('shows a syntax error for an unterminated quote', async () => {
    renderTerminal();
    runCommand('echo "unterminated');

    expect(
      await screen.findByText('bash: syntax error: unexpected end of file'),
    ).toBeInTheDocument();
  });

  it('treats tokens after `--` as positional, even if they look like flags', () => {
    // `cat -- -n` — the `--` says "stop option parsing"; `-n` becomes a
    // literal filename. The seed FS has no file named `-n`, so cat reports
    // not-found. Without the sentinel, the parser would either route `-n`
    // as a flag (no numbered passwd here) or reject `-X`-like tokens.
    renderTerminal();
    runCommand('cat -- -n');

    return expect(
      screen.findByText('cat: -n: No such file or directory'),
    ).resolves.toBeInTheDocument();
  });

  it('prints the working directory when `pwd` runs', async () => {
    renderTerminal();
    runCommand('pwd');

    expect(await screen.findByText('/home/alice')).toBeInTheDocument();
  });

  it('changes the cwd; subsequent pwd reflects the new directory', async () => {
    renderTerminal();
    runCommand('cd /etc');
    // cd is silent — no output line — so we directly issue pwd next.
    runCommand('pwd');

    expect(await screen.findByText('/etc')).toBeInTheDocument();
    // Next prompt echo also reflects the new cwd.
    expect(await screen.findByText('alice@workstation:/etc$ pwd')).toBeInTheDocument();
  });

  it('failed cd leaves the cwd unchanged', async () => {
    renderTerminal();
    runCommand('cd /nope');
    runCommand('pwd');

    expect(await screen.findByText('cd: /nope: No such file or directory')).toBeInTheDocument();
    expect(await screen.findByText('/home/alice')).toBeInTheDocument();
    // The post-failure prompt still shows the original cwd.
    expect(screen.getByText('alice@workstation:/home/alice$ pwd')).toBeInTheDocument();
  });

  it('lists directory contents with `ls`', async () => {
    // Seed FS root is the generated minimal skeleton: etc, home, root, tmp.
    // `ls` reads the directory and lists its entries.
    renderTerminal();
    runCommand('ls /');

    expect(await screen.findByText('etc')).toBeInTheDocument();
    expect(await screen.findByText('home')).toBeInTheDocument();
    expect(await screen.findByText('root')).toBeInTheDocument();
    expect(await screen.findByText('tmp')).toBeInTheDocument();
  });

  it('finds matching lines with `grep PATTERN file`', async () => {
    // Seed FS: /etc/passwd contains alice's row (empty hash — the player can
    // always exit() back). grep is case-insensitive; `Alice` matches `alice`.
    renderTerminal();
    runCommand('grep Alice /etc/passwd');

    expect(await screen.findByText(/^alice::1000:1000:alice:\/home\/alice/)).toBeInTheDocument();
  });

  it('`grep PATTERN /etc` recursively walks the directory and prefixes filepaths', async () => {
    // /etc/passwd is the only file in the minimal /etc. Its alice row matches,
    // and the recursive walk emits `/etc/passwd:<line>`.
    renderTerminal();
    runCommand('grep alice /etc');

    expect(await screen.findByText(/^\/etc\/passwd:alice::1000/)).toBeInTheDocument();
  });

  it('`grep -l root /etc` emits matching filepaths only, no `:line` content', async () => {
    // Seed /etc/passwd has the root row. -l mode emits just the
    // filepath when the file matched — no `:` and no line content.
    renderTerminal();
    runCommand('grep -l root /etc');

    expect(await screen.findByText('/etc/passwd')).toBeInTheDocument();
  });

  it('pipes one command into another (`cat /etc/passwd | grep root`)', async () => {
    // End-to-end through the real UI seam: the DOM input runs through
    // `runInput` → `runCommandLine`, threading cat's stdout into grep's
    // stdin. Only the root row should survive the filter.
    renderTerminal();
    runCommand('cat /etc/passwd | grep root');

    // root password is md5('hunter2'); the player (alice) row has no 'root'.
    expect(
      await screen.findByText(/^root:2ab96390c7dbe3439de74d0c9b0b1767:0:0:root:\/root/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/^alice:/)).not.toBeInTheDocument();
  });

  it('streams the airodump-ng scan into the scrollback once monitor mode is on', async () => {
    // End-to-end through the real UI seam: airmon-ng flips monitor mode, then
    // airodump-ng returns an ASYNC result whose lines `runInput` must stream into
    // the scrollback. Without the async branch the result is dropped and
    // nothing appears — so the header + summary tail prove the wiring.
    // Connecting now needs a server: the player's address is a LEASE the join
    // issues, and the client may not invent one. This stub is that server.
    const LEASED_IP = '192.168.42.7';
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: true, local_ip: LEASED_IP }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
    );

    renderTerminal();
    runCommand('airmon-ng start wlan0');
    await screen.findByText((content) => content.includes('monitor mode enabled on wlan0'));

    runCommand('airodump-ng');
    expect(
      await screen.findByText((content) => content.includes('BSSID') && content.includes('ESSID')),
    ).toBeInTheDocument();
    // The scan paces rows with real timers, so allow it to drain to completion.
    expect(
      await screen.findByText(/^Scan complete — \d+ networks found$/, {}, { timeout: 4000 }),
    ).toBeInTheDocument();
  });

  it('lists every network the player holds a lease on in the town they stand in', async () => {
    // Six of Ridgemont's landmarks, which broadcast their own keys: more than a scan ever
    // draws, so only the leases the server answers can put them all in one scan.
    const leased = wifiPoolOf(RIDGEMONT).slice(0, 6);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: true, essids: [], leased, town: RIDGEMONT }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
    );

    renderTerminal();
    runCommand('airmon-ng start wlan0');
    await screen.findByText((content) => content.includes('monitor mode enabled on wlan0'));
    runCommand('airodump-ng');
    await screen.findByText(/^Scan complete — \d+ networks found$/, {}, { timeout: 8000 });

    for (const essid of leased) {
      expect(screen.getByText((content) => content.endsWith(` ${essid}`))).toBeInTheDocument();
    }
  });

  it('Ctrl-C aborts a running aircrack-ng before the key is revealed', async () => {
    // End-to-end abort wiring: the keyhandler calls abortRunning(), which aborts
    // the run's controller → rejects the in-flight env.sleep → the run catches
    // it, prints `^C`, and stops. The KEY FOUND reveal must never appear.
    // The shell runs ONE command at a time, so let the streaming scan finish
    // before the crack takes the foreground (it would otherwise queue behind it).
    renderTerminal();
    runCommand('airmon-ng start wlan0');
    await screen.findByText((content) => content.includes('monitor mode enabled on wlan0'));
    runCommand('airodump-ng');
    await screen.findByText((content) => content.includes('Scan complete'), {}, { timeout: 8000 });
    await awaitPrompt();
    const bssidRow = screen.getAllByText((content) =>
      /^[0-9A-F]{2}(:[0-9A-F]{2}){5}\s+-\d+/.test(content),
    )[0]!;
    const bssid = bssidRow.textContent!.trim().split(/\s+/)[0]!;

    runCommand(`aircrack-ng ${bssid}`);
    // Let the crack begin (the capture preamble streams before the first pause).
    await screen.findByText((content) => content.includes('Opening capture file'));
    // The busy bar names the COMMAND, not the whole line — no bssid in it.
    const busyBar = screen.getByTestId('terminal-loading');
    expect(busyBar).toHaveTextContent('aircrack-ng...');
    expect(busyBar).not.toHaveTextContent(bssid);
    // The prompt is swapped for the busy spinner while the crack runs, so the
    // interrupt arrives at the document, not at the (unmounted) input.
    fireEvent.keyDown(document, { key: 'c', ctrlKey: true });

    expect(await screen.findByText('^C')).toBeInTheDocument();
    expect(screen.queryByText(/KEY FOUND/)).not.toBeInTheDocument();
  });

  /** A terminal on a box holding `node` and `/home/alice/slow.js`, a script that
   *  prints one line, sleeps nine seconds, then prints another. The world is
   *  PLANTED through the boot journal rather than built by `apt install node` +
   *  `su` + `nano`, which is three commands of setup for a test about a
   *  keystroke — the mysql test below establishes the pattern. */
  const renderWithSlowScript = async () => {
    const script = [
      "console.log('scanning 10.0.0.1')",
      'await sleep(9000)',
      "console.log('scanning 10.0.0.2')",
      '',
    ].join('\n');
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              sessions: [],
              patches: [
                {
                  path: '/usr/bin/node',
                  content: binaryStub('node'),
                  owner: 'root',
                  permissions: {
                    read: ['root', 'user', 'guest'],
                    write: ['root'],
                    execute: ['root', 'user', 'guest'],
                  },
                },
                {
                  path: '/home/alice/slow.js',
                  content: script,
                  owner: 'alice',
                  permissions: {
                    read: ['root', 'user', 'guest'],
                    write: ['root', 'user'],
                    execute: ['root'],
                  },
                },
              ],
            }),
            { status: 200 },
          ),
      ),
    );
    renderTerminal();
    // The boot journal is in flight; the interpreter only exists once it lands.
    await vi.waitFor(async () => {
      setInput('ls /usr/bin');
      await runInput();
      expect(scrollback().some((entry) => entry.content.includes('node'))).toBe(true);
    });
  };

  it('Ctrl-C stops a running script and leaves what it already printed', async () => {
    // The whole chain, from the keystroke to the marker: the key aborts the
    // run's controller → the script's in-flight `sleep` rejects → `node` sees
    // that the RUN was aborted and rejects its own stream rather than dressing
    // the abort as a script error → the same catch that prints `^C` for
    // aircrack-ng prints it here. Before this, a script was the one running
    // command Ctrl-C could not produce a `^C` for: `runScript` is total, so
    // `node`'s stream never rejected and the player got `AbortError` and exit 1.
    await renderWithSlowScript();

    runCommand('node /home/alice/slow.js');
    // Waited for, not slept through: the assertion below is that this line
    // SURVIVES the interrupt, which says nothing unless it arrived first.
    await screen.findByText((content) => content.includes('scanning 10.0.0.1'));
    // The prompt is the busy bar while the script runs, so the key arrives at
    // the document rather than at the (unmounted) input.
    fireEvent.keyDown(document, { key: 'c', ctrlKey: true });

    expect(await screen.findByText('^C')).toBeInTheDocument();
    expect(
      screen.getByText((content) => content.includes('scanning 10.0.0.1')),
    ).toBeInTheDocument();
    expect(screen.queryByText((content) => content.includes('scanning 10.0.0.2'))).toBeNull();
    expect(screen.queryByText((content) => content.includes('AbortError'))).toBeNull();
  });

  it('Ctrl-C marks a run whose output was redirected, and writes no file', async () => {
    // A redirect collects the whole stream before writing, so the abort lands
    // while the line is still being collected rather than while it streams.
    // The marker belongs on the screen either way, and never in the file.
    await renderWithSlowScript();

    runCommand('node /home/alice/slow.js > /home/alice/out.txt');
    // Nothing reaches the screen while the output goes to the file, so the
    // busy bar is what says the script is running.
    expect(await screen.findByTestId('terminal-loading')).toHaveTextContent('node...');
    fireEvent.keyDown(document, { key: 'c', ctrlKey: true });

    expect(await screen.findByText('^C')).toBeInTheDocument();
    await awaitPrompt();
    setInput('cat /home/alice/out.txt');
    await runInput();
    expect(scrollback().at(-1)?.content).toContain('No such file or directory');
  });

  it('Ctrl-C marks a run piped into another command', async () => {
    // A pipe collects the first stage the same way a redirect does.
    await renderWithSlowScript();

    runCommand('node /home/alice/slow.js | grep scanning');
    expect(await screen.findByTestId('terminal-loading')).toHaveTextContent('node...');
    fireEvent.keyDown(document, { key: 'c', ctrlKey: true });

    expect(await screen.findByText('^C')).toBeInTheDocument();
  });

  it('runs a binary the player carried in by naming its path', async () => {
    // A tool sitting in a home directory, not installed anywhere the shell
    // searches: typed by name it is not found, typed by path it runs.
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              sessions: [],
              patches: [
                {
                  path: '/home/alice/tool',
                  content: binaryStub('msfconsole'),
                  owner: 'alice',
                  permissions: {
                    read: ['root', 'user', 'guest'],
                    write: ['root', 'user'],
                    execute: ['root', 'user', 'guest'],
                  },
                },
              ],
            }),
            { status: 200 },
          ),
      ),
    );
    renderTerminal();
    await vi.waitFor(async () => {
      setInput('ls /home/alice');
      await runInput();
      expect(scrollback().some((entry) => entry.content.includes('tool'))).toBe(true);
    });

    runCommand('/home/alice/tool');

    expect(await screen.findByText('usage: msfconsole <host> <port>')).toBeInTheDocument();
  });

  describe('busy indicator', () => {
    it('swaps the prompt for a spinner naming the running command, then hands it back focused', async () => {
      // One streamed command, whole lifecycle: the shell must LOOK busy for as
      // long as it is busy (the scan paces its rows over real time), and the
      // player must be able to type again the moment it isn't — without clicking.
      renderTerminal();
      runCommand('airmon-ng start wlan0');
      await screen.findByText((content) => content.includes('monitor mode enabled on wlan0'));

      // Submitted with stray leading whitespace — the bar still names the command.
      runCommand('  airodump-ng');

      expect(await screen.findByTestId('terminal-loading')).toHaveTextContent('airodump-ng...');
      expect(screen.queryByLabelText(/terminal input/i)).not.toBeInTheDocument();

      // With no input to swallow them, stray keystrokes reach the window — only
      // Ctrl-C may interrupt, so typing ahead must not kill the scan.
      fireEvent.keyDown(document, { key: 'a' });
      fireEvent.keyDown(document, { key: 'v', ctrlKey: true });

      await screen.findByText(/^Scan complete/, {}, { timeout: 8000 });
      const field = await awaitPrompt();

      expect(screen.queryByTestId('terminal-loading')).not.toBeInTheDocument();
      expect(document.activeElement).toBe(field);
    });

    it('keeps the prompt typeable while a running command waits on a password', async () => {
      // `su` is still running here — but it is blocked on the player, so the
      // spinner must stand aside and let the password be typed.
      renderTerminal();
      runCommand('su');
      expect(await screen.findByText('Password:')).toBeInTheDocument();

      expect(screen.queryByTestId('terminal-loading')).not.toBeInTheDocument();
      expect(screen.getByLabelText(/terminal input/i)).toBeInTheDocument();
    });

    it('leaves no spinner behind when a prompt-blocked command is cancelled', async () => {
      renderTerminal();
      runCommand('su');
      await screen.findByText('Password:');

      fireEvent.keyDown(screen.getByLabelText(/terminal input/i), { key: 'c', ctrlKey: true });

      expect(await screen.findByRole('textbox', { name: /terminal input/i })).toBeInTheDocument();
      expect(screen.queryByTestId('terminal-loading')).not.toBeInTheDocument();
    });
  });

  it('cracks a WiFi AP, connects with nmcli, goes online, and stays online across a reload', async () => {
    // The whole arc, end-to-end through the real UI seam: monitor → scan →
    // crack (reveals the password) → nmcli connect (awaits the join seam, sets
    // wlan0's IP) → online. Then a fresh startGame (a reload) must rehydrate the
    // connection from the persisted ESSID alone. Drives the new wiring:
    // env.homeNetwork.join, setInterface→persist, and startGame→restore.
    //
    // The join is a SERVER call — the player's address is a lease the client may
    // not invent — so this test needs its own stub. It used to run on one leaked
    // from the airodump-ng test above, which held only because nothing in between
    // cleaned up after itself; the first test to unstub properly took the lease
    // away and this failed with `the network is unreachable`.
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: true, local_ip: '192.168.42.7' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
    );

    renderTerminal();
    runCommand('airmon-ng start wlan0');
    await screen.findByText((content) => content.includes('monitor mode enabled on wlan0'));

    runCommand('airodump-ng');
    // A crackable AP is the only kind that is WPA2 AND strong (≥ -80) AND named
    // — noise APs each fail one of those. There may be several, so take the first.
    const crackableRow = /^([0-9A-F:]{17})\s+-\d+\s+\d+\s+WPA2\s+(.+)$/;
    const isCrackable = (content: string): boolean => {
      const match = crackableRow.exec(content.trim());
      if (match === null) return false;
      const power = Number(/\s(-\d+)\s/.exec(content.trim())?.[1]);
      return match[2] !== '<hidden>' && power >= -80;
    };
    // Let the scan run to completion — the busy bar holds the prompt until it
    // does, and every row is on screen by then.
    await screen.findByText(/^Scan complete/, {}, { timeout: 4000 });
    await awaitPrompt();
    const rows = screen.getAllByText((content) => isCrackable(content));
    const parsed = crackableRow.exec(rows[0]!.textContent!.trim())!;
    const bssid = parsed[1]!.trim();
    const essid = parsed[2]!.trim();

    runCommand(`aircrack-ng ${bssid}`);
    const keyRow = await screen.findByText(
      (content) => content.includes('KEY FOUND'),
      {},
      { timeout: 4000 },
    );
    const password = /KEY FOUND! \[ (.+) \]/.exec(keyRow.textContent!)![1]!.trim();
    await awaitPrompt();

    // Monitor mode and an association are mutually exclusive, so leave monitor
    // mode before connecting (nmcli refuses otherwise).
    runCommand('airmon-ng stop wlan0');
    await screen.findByText((content) => content.includes('monitor mode disabled on wlan0'));

    runCommand(`nmcli connect ${essid} ${password}`);
    const connectedRow = await screen.findByText(
      (content) => content.includes(`Connected to ${essid} — assigned`),
      {},
      { timeout: 4000 },
    );
    const assignedIp = /assigned (192\.168\.\d+\.\d+)/.exec(connectedRow.textContent!)![1]!;
    await awaitPrompt();

    // Online proof: ifconfig now shows wlan0 carrying the assigned IP.
    runCommand('ifconfig');
    expect(
      await screen.findByText((content) => content.includes(`inet ${assignedIp}`)),
    ).toBeInTheDocument();

    // Reload: a fresh startGame rebuilds connectivity from cold + the persisted
    // ESSID. No re-crack — the IP is re-derived and the player is still online.
    startGame(SEED_CONFIG);
    runCommand('nmcli status');
    expect(
      await screen.findByText(`wlan0: connected to ${essid} (${assignedIp}/24)`),
    ).toBeInTheDocument();
    // The full arc runs real timers end-to-end (scan + crack + reload), so this
    // one test needs headroom beyond the 5s default.
  }, 15000);

  it('`ls -la` (stacked) shows hidden entries in long format', async () => {
    // End-to-end demo of the stacking infrastructure: `-la` is parsed as
    // `-l -a` and ls renders both behaviors. /etc has perms (drwxrwxrwx
    // by tier-truthful mapping under TRAVERSABLE_DIR) so `.` is visible
    // here. We just assert ONE row contains the long-format perms-prefix
    // and a passwd entry — full output is locked down in unit tests.
    renderTerminal();
    runCommand('ls -la /etc');

    // -l prefixes each entry with the perms+owner+size columns; under
    // the tier-truthful mapping, /etc/passwd has perms read:root+user,
    // write:root, execute:root → `-rwxr-----`.
    expect(await screen.findByText(/^-rwxr----- root \d+ passwd$/)).toBeInTheDocument();
    // -a adds the synthetic `.` row. /etc's TRAVERSABLE_DIR perms map to
    // root rwx, user r-x, guest r-x → `drwxr-xr-x` under tier-truthful.
    expect(await screen.findByText(/^drwxr-xr-x root 4096 \.$/)).toBeInTheDocument();
  });

  it('recalls the previous command into the input on ArrowUp', async () => {
    renderTerminal();
    runCommand('pwd');
    await screen.findByText('/home/alice');

    fireEvent.keyDown(inputField(), { key: 'ArrowUp' });

    expect(inputField()).toHaveValue('pwd');
  });

  it('walks back to an older command with successive ArrowUp presses', async () => {
    renderTerminal();
    runCommand('pwd');
    await screen.findByText('/home/alice');
    runCommand('ls /etc');
    await screen.findByText('passwd');

    fireEvent.keyDown(inputField(), { key: 'ArrowUp' });
    expect(inputField()).toHaveValue('ls /etc');
    fireEvent.keyDown(inputField(), { key: 'ArrowUp' });
    expect(inputField()).toHaveValue('pwd');
  });

  it('restores the half-typed draft when arrowing back down past the newest command', async () => {
    renderTerminal();
    runCommand('pwd');
    await screen.findByText('/home/alice');

    // Start a fresh line, recall history, then come back down to it.
    fireEvent.input(inputField(), { target: { value: 'echo draft' } });
    fireEvent.keyDown(inputField(), { key: 'ArrowUp' });
    expect(inputField()).toHaveValue('pwd');

    fireEvent.keyDown(inputField(), { key: 'ArrowDown' });
    expect(inputField()).toHaveValue('echo draft');
  });

  it('does not record blank submissions in the recallable history', async () => {
    renderTerminal();
    runCommand('pwd');
    await screen.findByText('/home/alice');
    runCommand('   ');

    // The only recallable entry is the real command, not the whitespace line.
    fireEvent.keyDown(inputField(), { key: 'ArrowUp' });
    expect(inputField()).toHaveValue('pwd');
    fireEvent.keyDown(inputField(), { key: 'ArrowUp' });
    expect(inputField()).toHaveValue('pwd');
  });

  describe('Tab completion', () => {
    const typeInput = (value: string) => fireEvent.input(inputField(), { target: { value } });
    const pressTab = () => fireEvent.keyDown(inputField(), { key: 'Tab' });

    it('completes a unique command prefix and appends a space', () => {
      renderTerminal();
      typeInput('hel');
      pressTab();

      expect(inputField()).toHaveValue('help ');
      // A unique completion must not also dump a candidate list into the scrollback.
      // The neon cursor's drawn copy of the line is hidden from a screen reader, and
      // from this query with it.
      expect(
        screen.queryByText('help', { ignore: '[aria-hidden="true"], script, style' }),
      ).not.toBeInTheDocument();
    });

    it('decorates a completed directory with a trailing slash', () => {
      // Seed root has the `etc` directory; `/et` uniquely completes to it and
      // gets a trailing slash (no space) so the user can keep typing a path.
      renderTerminal();
      typeInput('cd /et');
      pressTab();

      expect(inputField()).toHaveValue('cd /etc/');
    });

    it('lists candidates when several commands match the prefix', async () => {
      renderTerminal();
      typeInput('c'); // matches `cat`, `cd`, `chmod`, `clear`, `cp` and `curl`
      pressTab();

      // Common prefix is just `c`, so the input is unchanged; the candidates
      // are printed on one scrollback line.
      expect(inputField()).toHaveValue('c');
      expect(await screen.findByText('cat, cd, chmod, clear, cp, curl')).toBeInTheDocument();
    });

    it('completes a path argument against the current filesystem', () => {
      // Seed /etc has `passwd`; `pa` uniquely completes to passwd.
      renderTerminal();
      typeInput('cat /etc/pa');
      pressTab();

      expect(inputField()).toHaveValue('cat /etc/passwd');
    });

    it('completes a unique flag from the command flag spec', () => {
      // cat declares only `-n`.
      renderTerminal();
      typeInput('cat -');
      pressTab();

      expect(inputField()).toHaveValue('cat -n ');
    });

    it('lists flags when several match', async () => {
      // ls declares `-a` and `-l`; common prefix is `-`, so the input is
      // unchanged and both are listed.
      renderTerminal();
      typeInput('ls -');
      pressTab();

      expect(inputField()).toHaveValue('ls -');
      expect(await screen.findByText('-a, -l')).toBeInTheDocument();
    });

    it('is a no-op when nothing matches', () => {
      renderTerminal();
      typeInput('zzz');
      pressTab();

      expect(inputField()).toHaveValue('zzz');
    });
  });

  describe('clearing the screen', () => {
    it('empties the scrollback and takes the banner down', async () => {
      renderTerminal();
      runCommand('cat /etc/passwd');
      await screen.findByText(/^alice::1000:1000:alice/);

      runCommand('clear');

      // The banner is boot chrome rather than a scrollback line, so it survives
      // an emptied scrollback unless the clear takes it down deliberately —
      // hence asserting its absence separately from the output's.
      await vi.waitFor(() =>
        expect(screen.queryByTestId('terminal-banner')).not.toBeInTheDocument(),
      );
      expect(screen.queryByText(/^alice::1000:1000:alice/)).not.toBeInTheDocument();
      // The echo of `clear` itself goes with everything else: the screen is
      // empty AFTER the command ran, not merely up to the moment it was typed.
      expect(screen.queryByText('alice@workstation:/home/alice$ clear')).not.toBeInTheDocument();
    });

    it('leaves the command history recallable after the screen is cleared', async () => {
      renderTerminal();
      runCommand('pwd');
      await screen.findByText('/home/alice');

      runCommand('clear');
      await vi.waitFor(() =>
        expect(screen.queryByTestId('terminal-banner')).not.toBeInTheDocument(),
      );

      // A cleared screen is not a forgotten one. The tempting implementation is
      // one "reset the terminal" that empties the scrollback and the history
      // together, which would leave the player unable to recall the line they
      // ran a moment ago — so both entries are asserted, not just the newest.
      fireEvent.keyDown(inputField(), { key: 'ArrowUp' });
      expect(inputField()).toHaveValue('clear');
      fireEvent.keyDown(inputField(), { key: 'ArrowUp' });
      expect(inputField()).toHaveValue('pwd');
    });

    it('clears on Ctrl-L without submitting, keeping the half-typed line', async () => {
      renderTerminal();
      runCommand('pwd');
      await screen.findByText('/home/alice');

      // A line the player is midway through typing when they reach for Ctrl-L.
      fireEvent.input(inputField(), { target: { value: 'cat /etc/pas' } });
      fireEvent.keyDown(inputField(), { key: 'l', ctrlKey: true });

      await vi.waitFor(() =>
        expect(screen.queryByTestId('terminal-banner')).not.toBeInTheDocument(),
      );
      expect(screen.queryByText('/home/alice')).not.toBeInTheDocument();
      // Ctrl-L wipes the screen from under the draft rather than sending it —
      // the player carries on typing the same line against a clean screen.
      expect(inputField()).toHaveValue('cat /etc/pas');
      // And nothing ran: the newest recallable line is still the one before it,
      // which is what separates this from routing Ctrl-L through the shell.
      fireEvent.keyDown(inputField(), { key: 'ArrowUp' });
      expect(inputField()).toHaveValue('pwd');
    });

    it('paints the banner again on the next boot, never persisting the clear', async () => {
      renderTerminal();
      runCommand('clear');
      await vi.waitFor(() =>
        expect(screen.queryByTestId('terminal-banner')).not.toBeInTheDocument(),
      );

      // `startGame` is what a reload runs. The cleared screen is per-session, so
      // the banner comes back with it: a player who cleared once should still
      // meet the game's name the next time they open it, and nothing about a
      // real terminal's cleared screen survives a reload either.
      startGame(SEED_CONFIG);

      expect(screen.getByTestId('terminal-banner')).toBeInTheDocument();
    });
  });

  describe('colouring the terminal', () => {
    const painted = (token: string) => document.documentElement.style.getPropertyValue(token);

    it('repaints the terminal to the named palette', async () => {
      renderTerminal();
      runCommand('theme green');
      await screen.findByText('Switched to Green Phosphor theme');

      // What a player sees is the custom properties, not a signal: an
      // implementation that moved the signal and never wrote the document would
      // report the switch to a terminal that had not changed colour.
      expect(painted('--theme-text')).toBe('#22c55e');
      expect(painted('--theme-text-bright')).toBe('#86efac');
      // A multi-word token, because it is the only kind that can catch a broken
      // camelCase-to-kebab-case mapping.
      expect(painted('--theme-scroll-thumb-hover')).toBe('rgba(22, 101, 52, 0.7)');
    });

    it('leaves the palette standing when the name is not a theme', async () => {
      renderTerminal();
      runCommand('theme cyan');
      await screen.findByText('Switched to Cyan theme');

      runCommand('theme nope');
      await screen.findByText(/unknown theme 'nope'/);

      expect(painted('--theme-text')).toBe('#06b6d4');
    });

    it('marks the theme it switched to when the list is asked for again', async () => {
      renderTerminal();
      runCommand('theme light');
      await screen.findByText('Switched to Light theme');

      runCommand('theme');

      expect(await screen.findByText(/\* light\s+Light/)).toBeInTheDocument();
    });
  });

  describe('Prompt focus', () => {
    it('focuses the prompt input on mount so the player can type immediately', () => {
      renderTerminal();

      expect(document.activeElement).toBe(inputField());
    });

    it('snaps focus back to the prompt on a plain click in the terminal', () => {
      renderTerminal();
      const field = inputField();
      field.blur();
      expect(document.activeElement).not.toBe(field);

      // A plain click leaves no text selection, so focus returns to the prompt.
      fireEvent.click(screen.getByTestId('terminal-banner'));

      expect(document.activeElement).toBe(field);
    });

    it('does not steal focus while output text is selected, so it stays copyable', () => {
      renderTerminal();
      const field = inputField();
      field.blur();
      // A live, non-collapsed selection means the player is highlighting output
      // to copy it — clicking must NOT pull focus to the prompt (which would clear
      // the highlight and make Ctrl-C copy the empty prompt instead).
      const getSelection = vi
        .spyOn(window, 'getSelection')
        .mockReturnValue({ isCollapsed: false } as Selection);

      fireEvent.click(screen.getByTestId('terminal-banner'));

      expect(document.activeElement).not.toBe(field);
      getSelection.mockRestore();
    });

    it('returns focus to the prompt after exiting nano', async () => {
      renderTerminal();
      runCommand('nano /etc/passwd');
      const editorEl = await screen.findByRole('textbox', { name: /editor/i });

      fireEvent.keyDown(editorEl, { key: 'x', ctrlKey: true });

      const field = await screen.findByRole('textbox', { name: /terminal input/i });
      expect(document.activeElement).toBe(field);
    });
  });

  it('opens nano over the terminal and Ctrl-X returns to the prompt', async () => {
    // The editor is a Terminal-level overlay: `nano <file>` swaps the prompt for
    // the nano textarea (terminal input leaves the DOM), and Ctrl-X swaps back.
    renderTerminal();
    runCommand('nano /etc/passwd');

    const editorEl = await screen.findByRole('textbox', { name: /editor/i });
    expect(editorEl).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: /terminal input/i })).not.toBeInTheDocument();

    fireEvent.keyDown(editorEl, { key: 'x', ctrlKey: true });

    expect(await screen.findByRole('textbox', { name: /terminal input/i })).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: /editor/i })).not.toBeInTheDocument();
  });

  it('comes back from nano scrolled to the newest output', async () => {
    // The scrollback is rebuilt when the editor hands the screen back, and a
    // rebuilt pane starts at the top — the player would have to scroll down past
    // everything to find the prompt's last output. jsdom lays nothing out, so the
    // content height is stood in for.
    const contentHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get');
    contentHeight.mockReturnValue(500);
    onTestFinished(() => contentHeight.mockRestore());
    renderTerminal();
    runCommand('nano /etc/passwd');
    const editorEl = await screen.findByRole('textbox', { name: /editor/i });

    fireEvent.keyDown(editorEl, { key: 'x', ctrlKey: true });

    await awaitPrompt();
    const pane = screen.getByTestId('terminal-banner').parentElement;
    expect(pane?.scrollTop).toBe(500);
  });
});

describe('Terminal full-screen apps', () => {
  it('hands the whole screen to the browser, then gives it back with the scrollback intact', async () => {
    renderTerminal();
    runCommand('pwd');
    await screen.findByText('/home/alice');

    setOverlayMode({ kind: 'lynx', url: 'http://192.168.1.5/', content: '<h1>a page</h1>' });

    expect(await screen.findByText('a page')).toBeInTheDocument();
    // The terminal is GONE, not merely covered — the prompt cannot take a
    // keystroke meant for the page on screen.
    expect(screen.queryByRole('textbox', { name: /terminal input/i })).not.toBeInTheDocument();

    fireEvent.keyDown(screen.getByRole('main'), { key: 'q' });

    expect(await screen.findByRole('textbox', { name: /terminal input/i })).toBeInTheDocument();
    expect(screen.getByText('/home/alice')).toBeInTheDocument();
    expect(screen.queryByText('a page')).not.toBeInTheDocument();
  });

  it('puts the cursor back in the prompt when the browser closes', async () => {
    renderTerminal();
    setOverlayMode({ kind: 'lynx', url: 'http://192.168.1.5/', content: '<p>read me</p>' });
    await screen.findByText('read me');

    fireEvent.keyDown(screen.getByRole('main'), { key: 'Escape' });

    expect(await screen.findByRole('textbox', { name: /terminal input/i })).toBe(
      document.activeElement,
    );
  });
  it('opens the author card when a player runs `author`', async () => {
    renderTerminal();

    runCommand('author');

    // Driven through the shell rather than by setting the overlay directly: what
    // is being claimed is that TYPING the command reaches the card, which is the
    // whole of what a player does. And the card's own CONTENT is what proves it
    // arrived — reading the overlay signal would pass with a blank screen.
    expect(await screen.findByText('Francisco Ramos (jscriptcoder)')).toBeInTheDocument();
    expect(screen.getByText(/fullstack engineer with 20\+ years/)).toBeInTheDocument();
    // Real anchors rather than styled text: the links are the one thing on the
    // card a player is meant to leave by, so they carry an href or they are
    // decoration.
    expect(screen.getByRole('link', { name: 'LinkedIn' })).toHaveAttribute(
      'href',
      'https://www.linkedin.com/in/jscriptcoder',
    );
    expect(screen.getByRole('link', { name: 'GitHub' })).toHaveAttribute(
      'href',
      'https://github.com/jscriptcoder',
    );
  });
  it('hands the terminal back on ESC or q, having left no line behind', async () => {
    renderTerminal();
    runCommand('pwd');
    await screen.findByText('/home/alice');
    const beforeTheCard = scrollback().length;

    // Both keys in one body because they are one question — a card is not a place
    // a player should be able to get stuck in, and which finger they used to leave
    // is not a second behaviour.
    for (const quitKey of ['Escape', 'q']) {
      runCommand('author');
      await screen.findByText('Francisco Ramos (jscriptcoder)');
      expect(screen.queryByRole('textbox', { name: /terminal input/i })).not.toBeInTheDocument();

      fireEvent.keyDown(screen.getByRole('main'), { key: quitKey });

      expect(await screen.findByRole('textbox', { name: /terminal input/i })).toBeInTheDocument();
      expect(screen.queryByText('Francisco Ramos (jscriptcoder)')).not.toBeInTheDocument();
      // What the player was reading before the card is still underneath it: the
      // card covered the terminal, it did not replace what was on it.
      expect(screen.getByText('/home/alice')).toBeInTheDocument();
    }

    // And the card contributed nothing of its own: two openings, two echoed
    // command lines, no output. It was a screen, not a line — a card that printed
    // even "opening…" would leave that in the scrollback forever.
    expect(scrollback().length).toBe(beforeTheCard + 2);
  });
  it('tells the player which keys take them back to the terminal', async () => {
    renderTerminal();

    runCommand('author');
    await screen.findByText('Francisco Ramos (jscriptcoder)');

    // The card hides the prompt, so nothing else on screen says the terminal is
    // still there — a player who does not guess a key is stranded on a bio.
    expect(screen.getByText('q Quit')).toBeInTheDocument();
  });
  it('takes the keyboard as it opens, so a player can leave without clicking first', async () => {
    renderTerminal();

    runCommand('author');
    await screen.findByText('Francisco Ramos (jscriptcoder)');

    expect(screen.getByRole('main')).toBe(document.activeElement);
    // Sent at whatever holds focus rather than at the card, because that is where
    // a real keystroke lands. A card that is merely focusABLE leaves focus on the
    // body, and a keydown there never reaches a handler further down the tree —
    // so this is the assertion a forgotten `focus()` fails.
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

    expect(await screen.findByRole('textbox', { name: /terminal input/i })).toBeInTheDocument();
  });
  it('paints its links and avatar border from the palette, not a colour of its own', async () => {
    renderTerminal();

    runCommand('author');
    await screen.findByText('Francisco Ramos (jscriptcoder)');

    // These two tokens exist FOR this card — it is the only screen in the game
    // that shows a link or an avatar — and a token nothing paints is dead data.
    // So the card naming them is the whole reason they were added, and a card
    // that hard-coded a colour or borrowed a token meaning something else would
    // leave two values free to drift from the design forever.
    //
    // Asserted on the declared value rather than a resolved colour: jsdom loads
    // no stylesheet, and the declaration is the contract in any case — the card
    // names a token, the palette decides the shade.
    expect(screen.getByRole('link', { name: 'LinkedIn' }).getAttribute('class')).toContain(
      'var(--theme-link)',
    );
    expect(
      screen.getByRole('img', { name: 'Francisco Ramos (jscriptcoder)' }).getAttribute('class'),
    ).toContain('var(--theme-avatar-border)');
  });
});

/**
 * A sub-shell REPLACES the prompt rather than decorating it. Everything else about
 * the `mysql>` prompt is settled in the state layer, but not this: the player being
 * "left at mysql>" is a thing they SEE, and a terminal that answered SQL while still
 * showing `tester@box:/home/tester$` would pass every assertion one layer down.
 */
describe('a sub-shell prompt', () => {
  const ESSID = 'BEAN-THERE-WIFI';
  const LAN = generateHomeLan(ESSID);
  const DATABASE_HOST = LAN.hosts.find(
    (host) =>
      host.kind === 'machine' &&
      readOpenPorts(buildRemoteHostFs(ESSID, host)).some(
        (open) => open.service === SERVICE_CATALOG.mysql.service,
      ),
  );
  if (DATABASE_HOST === undefined) throw new Error(`need a database host on ${ESSID}`);

  it('reads mysql> once a database opens, and hands the shell prompt back on quit', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { body?: string }) => {
        const fields = JSON.parse(JSON.parse(init?.body ?? '{}').payload) as Record<
          string,
          unknown
        >;
        if (fields.action === 'mysqlConnect') {
          // The box names itself: a 200 without one is not an open door, because the
          // greeting has nothing to greet.
          return new Response(JSON.stringify({ ok: true, hostname: 'db-11' }), { status: 200 });
        }
        // The client is apt-gated, so the box has to already carry it.
        return new Response(
          JSON.stringify({
            sessions: [],
            patches: [
              {
                path: '/usr/bin/mysql',
                content: binaryStub('mysql'),
                owner: 'root',
                permissions: {
                  read: ['root', 'user', 'guest'],
                  write: ['root'],
                  execute: ['root', 'user', 'guest'],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }),
    );
    localStorage.setItem(CONNECTED_ESSID_KEY, ESSID);
    lanLeaseCacheIn(localStorage).remember(ESSID, `${LAN.subnet}.77`);
    startGame(SEED_CONFIG);
    render(() => <Terminal />);
    // The boot journal fetch is in flight; the client only exists once it lands.
    // Driven through the state seam rather than the DOM, because the busy bar takes
    // the input field away mid-command and this warm-up is not what is under test.
    await vi.waitFor(async () => {
      setInput('ls /usr/bin');
      await runInput();
      expect(scrollback().some((entry) => entry.content.includes('mysql'))).toBe(true);
    });

    runCommand(`mysql ${DATABASE_HOST.ip}`);
    // Answered through the FIELD, because a credential prompt keeps the input
    // typeable and that is the path the player takes. Waited on by which prompt is
    // pending rather than by the field appearing: the field never went away, so
    // finding it proves nothing about whose question it is holding.
    await vi.waitFor(() => expect(pendingPrompt()?.masked).toBe(false));
    const account = await awaitPrompt();
    fireEvent.input(account, { target: { value: 'readonly' } });
    fireEvent.keyDown(account, { key: 'Enter' });
    await vi.waitFor(() => expect(pendingPrompt()?.masked).toBe(true));
    // By label, not by role: a masked prompt renders `type="password"`, which has no
    // implicit textbox role at all — the field the player types the password into is
    // invisible to every other lookup in this file.
    const password = screen.getByLabelText(/terminal input/i);
    fireEvent.input(password, { target: { value: 'hunter2' } });
    fireEvent.keyDown(password, { key: 'Enter' });

    await screen.findByText('Welcome to the MySQL monitor. Type help for commands.');
    // The shell's own prompt names a machine the player is no longer typing at —
    // and one this door reaches no files on. It must be GONE, not merely joined.
    // Exact, including the trailing space: the prompt renders `whitespace-pre`, so
    // the gap before the cursor is a rendered character rather than layout, and the
    // default text matcher collapses exactly the difference that would be visible.
    expect((await screen.findByText('mysql>')).textContent).toBe('mysql> ');
    expect(screen.queryByText('alice@workstation:/home/alice$')).not.toBeInTheDocument();

    runCommand('quit');

    await screen.findByText('Bye');
    expect(await screen.findByText('alice@workstation:/home/alice$')).toBeInTheDocument();
  });
});

describe('the HUD', () => {
  /** The theme is a module signal that outlives each test, and earlier tests leave
   *  it on whatever palette they switched to, so every HUD test names its own. */
  const renderTerminalIn = (theme: ThemeId) => {
    setTheme(theme);
    return renderTerminal();
  };

  const topBar = () => screen.getByRole('banner');
  const bottomBar = () => screen.getByRole('contentinfo');

  /** Start the game already associated with `essid` — the state a reload restores
   *  from a remembered connection — without cracking a network first. */
  const rememberConnection = (essid: string, localIp: string) => {
    localStorage.setItem(CONNECTED_ESSID_KEY, essid);
    lanLeaseCacheIn(localStorage).remember(essid, localIp);
    onTestFinished(() => localStorage.removeItem(CONNECTED_ESSID_KEY));
  };

  it('frames a neon terminal with its name, the session and the version', () => {
    renderTerminalIn('neon');

    expect(topBar()).toHaveTextContent('JSHACK.ME');
    expect(topBar()).toHaveTextContent('NET TERMINAL');
    expect(bottomBar()).toHaveTextContent('alice@workstation');
    expect(bottomBar()).toHaveTextContent(`v${__APP_VERSION__}`);
  });

  it('reports a player with no network as offline', () => {
    renderTerminalIn('neon');

    expect(within(topBar()).getByText('OFFLINE')).toBeInTheDocument();
    expect(bottomBar()).toHaveTextContent('WLAN0 DOWN');
    expect(bottomBar()).toHaveTextContent('ESSID —');
  });

  it('reports the network and the address the player is on', () => {
    setTheme('neon');
    rememberConnection('ferro-cafe', '192.168.31.77');
    startGame(SEED_CONFIG);
    render(() => <Terminal />);

    expect(within(topBar()).getByText('ONLINE')).toBeInTheDocument();
    expect(bottomBar()).toHaveTextContent('WLAN0 192.168.31.77');
    expect(bottomBar()).toHaveTextContent('ESSID ferro-cafe');
  });

  it('names a network Ridgemont draws by the name it broadcasts, after a reload too', () => {
    setTheme('neon');
    rememberConnection('r0/t0/n57', '192.168.31.77');
    startGame(SEED_CONFIG);
    render(() => <Terminal />);

    expect(bottomBar()).toHaveTextContent('ESSID GENERAL-HOSPITAL');
    expect(bottomBar()).not.toHaveTextContent('r0/t0/n57');
  });

  it('follows the player up to root when su succeeds', async () => {
    renderTerminalIn('neon');

    runCommand('su');
    await screen.findByText('Password:');
    // Masked, so no longer a textbox: found by its label, as a player's reader would.
    const password = screen.getByLabelText(/terminal input/i);
    fireEvent.input(password, { target: { value: 'hunter2' } });
    fireEvent.keyDown(password, { key: 'Enter' });

    await waitFor(() => expect(bottomBar()).toHaveTextContent('root@workstation'));
    expect(bottomBar()).not.toHaveTextContent('alice@workstation');
  });

  it('names the machine an ssh hop stands on, not the player’s own', async () => {
    // The hop is the one a reload rebuilds from the server's session list, which is
    // the shortest honest way onto another box without a live server to log into.
    const essid = 'ferro-cafe';
    const lan = generateHomeLan(essid);
    const hopHost = lan.hosts.find((host) => host.kind === 'machine');
    if (hopHost === undefined) throw new Error(`no ordinary host generated on ${essid}`);
    const hopSession = {
      session_id: 'ssh-hop-1',
      machine_id: machineIdForLanHost(hopHost, essid),
      credentials: { username: 'root', userType: 'root' },
      parent_session_id: null,
      source_ip: null,
      kind: 'ssh',
      created_at: '2026-01-01T00:00:00.000Z',
      essid,
    };
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { body?: string }) => {
        const fields = JSON.parse(JSON.parse(init?.body ?? '{}').payload) as Record<
          string,
          unknown
        >;
        const body = fields.action === 'listSessions' ? { sessions: [hopSession] } : {};
        return new Response(JSON.stringify({ patches: [], sessions: [], ...body }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );
    setTheme('neon');
    rememberConnection(essid, `${lan.subnet}.77`);
    startGame(SEED_CONFIG);
    render(() => <Terminal />);

    await waitFor(() => expect(bottomBar()).toHaveTextContent(`root@${hopHost.hostname}`));
  });

  it('keeps a local clock that ticks every second', () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    // Single digits in every field, so a clock that forgot to pad would show it.
    vi.setSystemTime(new Date(2026, 8, 28, 9, 5, 58));
    renderTerminalIn('neon');

    expect(topBar()).toHaveTextContent('09:05:58');
    vi.advanceTimersByTime(1000);
    expect(topBar()).toHaveTextContent('09:05:59');
    vi.advanceTimersByTime(1000);
    expect(topBar()).toHaveTextContent('09:06:00');
  });

  it('stops the clock when the frame goes away', () => {
    // A clock left running behind a hidden HUD ticks for nothing, and every switch
    // back on and off again would leave one more behind.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    // The game's own check for new mail runs on a timer too, so the clock is counted
    // against whatever else is running.
    setEffect('hud', false);
    renderTerminalIn('neon');
    const withoutTheClock = vi.getTimerCount();
    setEffect('hud', true);
    expect(vi.getTimerCount()).toBe(withoutTheClock + 1);

    setEffect('hud', false);

    expect(vi.getTimerCount()).toBe(withoutTheClock);
  });

  it('keeps the frame when the player switches to a plain theme', async () => {
    // The bars report live game state, not neon dressing, so a plain palette keeps
    // them; only `effects hud off` takes them away.
    renderTerminalIn('neon');

    runCommand('theme light');
    await screen.findByText('Switched to Light theme');

    expect(topBar()).toHaveTextContent('JSHACK.ME');
    expect(bottomBar()).toHaveTextContent('alice@workstation');
  });

  it('takes the frame away when the player switches the HUD off, and keeps the terminal', async () => {
    renderTerminalIn('neon');

    runCommand('effects hud off');
    await screen.findByText('Switched hud off');

    expect(screen.queryByRole('banner')).not.toBeInTheDocument();
    expect(screen.queryByRole('contentinfo')).not.toBeInTheDocument();
    expect(inputField()).toBeInTheDocument();
  });

  it('brings the frame back when the HUD is switched on again', async () => {
    renderTerminalIn('neon');
    runCommand('effects hud off');
    await screen.findByText('Switched hud off');

    runCommand('effects hud on');
    await screen.findByText('Switched hud on');

    expect(topBar()).toHaveTextContent('JSHACK.ME');
  });

  it.each(['amber', 'green', 'cyan', 'light'] as const)(
    'frames the terminal under a plain theme too: %s',
    (theme) => {
      renderTerminalIn(theme);

      expect(topBar()).toHaveTextContent('JSHACK.ME');
      expect(bottomBar()).toHaveTextContent('alice@workstation');
    },
  );

  it('frames nothing under a plain theme with the HUD switched off', () => {
    setEffect('hud', false);
    renderTerminalIn('light');

    expect(screen.queryByRole('banner')).not.toBeInTheDocument();
    expect(screen.queryByRole('contentinfo')).not.toBeInTheDocument();
  });

  it('keeps the full-screen apps inside the frame', async () => {
    renderTerminalIn('neon');

    setOverlayMode({ kind: 'lynx', url: 'http://192.168.1.5/', content: '<p>a page</p>' });
    expect(await screen.findByText('a page')).toBeInTheDocument();
    expect(bottomBar()).toHaveTextContent('alice@workstation');

    setOverlayMode({ kind: 'nano', path: asAbsPath('/home/alice/notes.txt'), content: 'draft' });
    expect(await screen.findByDisplayValue('draft')).toBeInTheDocument();
    expect(bottomBar()).toHaveTextContent('alice@workstation');
  });
});

describe('the neon cursor', () => {
  const renderTerminalIn = (theme: ThemeId) => {
    setTheme(theme);
    return renderTerminal();
  };

  const typeInput = (value: string) => fireEvent.input(inputField(), { target: { value } });

  /** jsdom moves no caret for a key or a click, so each test places the caret the
   *  way the browser would have and then sends the event the browser sends after. */
  const placeCaret = (position: number) =>
    screen
      .getByRole<HTMLInputElement>('textbox', { name: /terminal input/i })
      .setSelectionRange(position, position);

  /** The line as the player sees it, with the block's character in brackets. */
  const drawnLine = () => {
    const cursor = screen.getByTestId('terminal-cursor');
    const mirror = [...(cursor.parentElement?.childNodes ?? [])];
    return mirror
      .map((node) => (node === cursor ? `[${node.textContent}]` : node.textContent))
      .join('');
  };

  it('draws the block on the space after what is typed', () => {
    renderTerminalIn('neon');
    typeInput('echo');

    expect(drawnLine()).toBe('echo[ ]');
  });

  it.each(['ArrowLeft', 'Home', 'End'])('follows the caret moved by %s', (key) => {
    renderTerminalIn('neon');
    typeInput('echo');

    placeCaret(1);
    fireEvent.keyUp(inputField(), { key });

    expect(drawnLine()).toBe('e[c]ho');
  });

  it('follows the caret to where the player clicks', () => {
    renderTerminalIn('neon');
    typeInput('echo');

    placeCaret(2);
    fireEvent.click(inputField());

    expect(drawnLine()).toBe('ec[h]o');
  });

  it('follows a held arrow key, which repeats without a keyup', () => {
    renderTerminalIn('neon');
    typeInput('echo');

    placeCaret(3);
    fireEvent(document, new Event('selectionchange'));

    expect(drawnLine()).toBe('ech[o]');
  });

  it('moves to the end of a line recalled from history', async () => {
    renderTerminalIn('neon');
    runCommand('echo one');
    await screen.findByText('one');
    await awaitPrompt();
    expect(drawnLine()).toBe('[ ]');

    typeInput('ab');
    placeCaret(0);
    fireEvent.keyUp(inputField(), { key: 'Home' });
    fireEvent.keyDown(inputField(), { key: 'ArrowUp' });

    expect(drawnLine()).toBe('echo one[ ]');
  });

  it('lands after a completion made in the middle of the line', async () => {
    renderTerminalIn('neon');
    typeInput('cat /etc/pa notes');
    placeCaret('cat /etc/pa'.length);
    fireEvent.keyUp(inputField(), { key: 'ArrowLeft' });

    fireEvent.keyDown(inputField(), { key: 'Tab' });

    await waitFor(() => expect(drawnLine()).toBe('cat /etc/passwd[ ]notes'));
  });

  it('stays put when Tab has nothing to complete', async () => {
    renderTerminalIn('neon');
    typeInput('zzz');

    fireEvent.keyDown(inputField(), { key: 'Tab' });
    await Promise.resolve();

    expect(drawnLine()).toBe('zzz[ ]');
  });

  it('draws nothing of a masked answer', async () => {
    renderTerminalIn('neon');
    runCommand('su');
    await screen.findByText('Password:');

    fireEvent.input(screen.getByLabelText(/terminal input/i), { target: { value: 'hunter2' } });

    expect(drawnLine()).toBe('[ ]');
    expect(screen.queryByText(/hunter2/)).not.toBeInTheDocument();
  });

  it('leaves a plain theme its own caret', () => {
    renderTerminalIn('amber');
    typeInput('echo');

    expect(screen.queryByTestId('terminal-cursor')).not.toBeInTheDocument();
  });

  it('stops drawing the moment the player switches to a plain theme', () => {
    renderTerminalIn('neon');

    setTheme('amber');

    expect(screen.queryByTestId('terminal-cursor')).not.toBeInTheDocument();
  });

  it('goes back to the native caret when the player switches the cursor off', async () => {
    renderTerminalIn('neon');

    runCommand('effects cursor off');
    await screen.findByText('Switched cursor off');
    typeInput('echo');

    expect(screen.queryByTestId('terminal-cursor')).not.toBeInTheDocument();
  });
});

describe('switching the neon effects', () => {
  /** The effects the document is marked as showing, which is what the stylesheet's
   *  glow and glitch rules hang off. jsdom paints nothing, so the mark is as close
   *  to the glow as a test here can get; the browser check covers the rest. */
  const markedEffects = () => document.documentElement.dataset.effects;

  it('stops the glitch and leaves the glow, the HUD and the cursor as they were', async () => {
    setTheme('neon');
    renderTerminal();

    runCommand('effects glitch off');
    await screen.findByText('Switched glitch off');

    expect(markedEffects()).toBe('glow hud cursor');
    expect(screen.getByRole('banner')).toBeInTheDocument();
    expect(screen.getByTestId('terminal-cursor')).toBeInTheDocument();
  });

  it('takes the glow away and keeps the neon palette', async () => {
    setTheme('neon');
    renderTerminal();

    runCommand('effects glow off');
    await screen.findByText('Switched glow off');

    expect(markedEffects()).toBe('glitch hud cursor');
    // The font and colours belong to the palette, which hangs off its own mark.
    expect(document.documentElement.dataset.look).toBe('neon');
  });
});
