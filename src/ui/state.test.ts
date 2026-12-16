import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateHomeLan } from '../core/generation/generateHomeLan.js';
import { machineIdForLanHost } from '../core/generation/lanHostIdentity.js';
import { chainLinks, type ChainLink } from '../core/generation/lanTopology.js';
import { computeApGatewayId } from '../core/identity/router.js';
import { missionEssid } from '../core/missions/missionNetwork.js';
import { missionTopology } from '../core/missions/missionShape.js';
import { lanLeaseCacheIn } from '../core/network/lanLeaseCache.js';
import { getOrCreateIdentity } from '../core/identity/identity.js';
import { contentHash } from '../core/patches/contentHash.js';
import { CONNECTED_ESSID_KEY } from './connectionPersistence.js';
import { buildRemoteHostFs } from '../core/generation/remoteHostFs.js';
import { publisherIp, siteAddress } from '../core/generation/publisher.js';
import {
  PIDFILE_PERMISSIONS,
  daemonName,
  formatListenerContent,
  formatPidfileContent,
  formatProgramPidfileContent,
  listenerPidfilePath,
  pidfilePath,
  programPidfilePath,
  readOpenPorts,
} from '../core/services/pidfile.js';
import { BOOT_ID_OWNER, BOOT_ID_PATH, BOOT_ID_PERMISSIONS } from '../core/boot/bootId.js';
import { FIRST_BOOT_MARKER } from '../core/boot/firstBoot.js';
import { applyPatches, type Patch } from '../core/filesystem/applyPatches.js';
import { defaultFilePermissions } from '../core/filesystem/defaultPermissions.js';
import { SERVICE_CATALOG } from '../core/services/serviceCatalog.js';
import { HTTP_DEFAULT_PORT, METHOD_NOT_ALLOWED_PAGE } from '../core/network/http.js';
import { binaryStub } from '../core/generation/binaries.js';
import { md5 } from '../core/generation/md5.js';
import { serializeTree } from '../core/filesystem/treeCodec.js';
import { buildDirectory, buildFile } from '../test/factories/filesystem.js';
import type { OverlayMode } from './state.js';
import type {
  OccupantFetchResult,
  OccupantSweepResult,
  PublicFetchResult,
} from '../core/commands/types.js';

/** The buffer of whichever full-screen app is open. `author` is a screen with no
 *  content of its own, so reading `.content` straight off the open overlay stopped
 *  type-checking the moment that variant existed — this narrows to the apps that
 *  actually carry one, instead of the assertions quietly widening to `unknown`. */
const overlayContent = (mode: OverlayMode | null): string | undefined =>
  mode !== null && 'content' in mode ? mode.content : undefined;

/**
 * Regression guard for the module-top-level init bug (see intro-screen plan).
 *
 * Before `startGame`, `state.ts` built the terminal session/cwd at module load
 * from hardcoded constants — so merely importing it ran identity + session
 * construction as an import side effect. Once those derive from post-intro
 * config (which does not exist at import time for a new player), import-time
 * init is a crash waiting to happen. These tests pin the property that import
 * is side-effect-free: nothing config-derived runs until `startGame(config)`.
 */

describe('state.ts module import', () => {
  it('does not throw when imported with no game started', async () => {
    // A fresh import of the module must not eagerly build a session/cwd.
    await expect(import('./state.js')).resolves.toBeDefined();
  });

  it('names a box nobody has named yet before the game starts', async () => {
    vi.resetModules();
    const state = await import('./state.js');

    expect(state.promptHost()).toBe('workstation');
  });

  it('does not read game config from storage at import time', async () => {
    vi.resetModules();
    const getItem = vi.fn(() => null);
    vi.stubGlobal('localStorage', { getItem, setItem: vi.fn() });

    await import('./state.js');

    // Importing must not touch storage for game config — that happens in the
    // boot gate / startGame, not as an import side effect.
    expect(getItem).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

/**
 * The stored theme has to be on the document BEFORE the first render, or the
 * player watches the terminal come up amber and turn green a frame later. That
 * is why it is an explicit boot step `main.tsx` calls ahead of `render`, rather
 * than an effect: an effect runs after the first paint by definition.
 */
describe('adopting the stored theme at boot', () => {
  const stubStorageHolding = (stored: string | null) => {
    const setItem = vi.fn();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => (key === 'jshack:theme' ? stored : null),
      setItem,
      removeItem: vi.fn(),
    });
    return { setItem };
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    document.documentElement.removeAttribute('style');
  });

  it('paints the stored palette, synchronously, with nothing awaited', async () => {
    stubStorageHolding('green');
    vi.resetModules();
    const state = await import('./state.js');

    state.adoptStoredTheme();

    // Asserted on the very next line: no flush, no microtask, no effect. Anything
    // that made this asynchronous would put a frame of the wrong colour on screen.
    expect(document.documentElement.style.getPropertyValue('--theme-text')).toBe('#22c55e');
    expect(state.currentTheme()).toBe('green');
  });

  it('comes up in the default palette when the stored value names no theme', async () => {
    // A hand-edited origin must not be able to brick the boot: no throw, and a
    // painted palette rather than an unstyled page.
    stubStorageHolding('chartreuse');
    vi.resetModules();
    const state = await import('./state.js');

    state.adoptStoredTheme();

    expect(document.documentElement.style.getPropertyValue('--theme-text')).toBe('#4ee6ee');
    expect(state.currentTheme()).toBe('neon');
  });

  it('comes back in the default palette once the origin has been wiped', async () => {
    // `new-game` clears the WHOLE origin rather than picking out game keys, so
    // the remembered theme goes with everything else and the fresh game boots
    // neon. Nothing here special-cases the theme — that is exactly the point,
    // and it is why a selective reset would silently strand a player in the
    // colour of a game they no longer have.
    const store = new Map<string, string>([['jshack:theme', 'cyan']]);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
      clear: () => store.clear(),
    });
    vi.resetModules();
    const state = await import('./state.js');
    state.adoptStoredTheme();
    expect(state.currentTheme()).toBe('cyan');

    localStorage.clear();
    state.adoptStoredTheme();

    expect(state.currentTheme()).toBe('neon');
    expect(document.documentElement.style.getPropertyValue('--theme-text')).toBe('#4ee6ee');
  });

  it('writes nothing back, because reading a choice is not making one', async () => {
    const { setItem } = stubStorageHolding('cyan');
    vi.resetModules();
    const state = await import('./state.js');

    state.adoptStoredTheme();

    expect(setItem).not.toHaveBeenCalled();
  });
});

/**
 * The effects ride with the theme: adopted before the first render, remembered
 * on every switch, and kept under a plain theme for when the player next wears a
 * neon one. What each effect then looks like is the stylesheet's business, so
 * these read the marks it hangs off.
 */
describe('the neon effects', () => {
  const stubStorage = (entries: readonly (readonly [string, string])[] = []) => {
    const store = new Map<string, string>(entries);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
      clear: () => store.clear(),
    });
    return store;
  };

  const bootedState = async () => {
    vi.resetModules();
    const state = await import('./state.js');
    state.adoptStoredTheme();
    return state;
  };

  const markedEffects = () => document.documentElement.dataset.effects;

  afterEach(() => {
    vi.unstubAllGlobals();
    document.documentElement.removeAttribute('style');
    document.documentElement.removeAttribute('data-look');
    document.documentElement.removeAttribute('data-effects');
  });

  it('comes up with the stored effects already marked, before anything renders', async () => {
    stubStorage([['jshack:effects', 'glitch hud']]);

    const state = await bootedState();

    expect(markedEffects()).toBe('glow cursor');
    expect(state.currentEffects()).toEqual({ glow: true, glitch: false, hud: false, cursor: true });
  });

  it('comes up with every effect on once the origin has been wiped', async () => {
    // `new-game` clears the whole origin, so a fresh game starts in the full look.
    const store = stubStorage([['jshack:effects', 'glow']]);
    const state = await bootedState();
    expect(state.currentEffects().glow).toBe(false);

    store.clear();
    state.adoptStoredTheme();

    expect(state.currentEffects()).toEqual({ glow: true, glitch: true, hud: true, cursor: true });
    expect(markedEffects()).toBe('glow glitch hud cursor');
  });

  it('switches one effect off, leaves the rest, and still has it off after a reload', async () => {
    stubStorage();
    const state = await bootedState();

    state.setEffect('glitch', false);

    expect(markedEffects()).toBe('glow hud cursor');
    expect(state.currentEffects()).toEqual({ glow: true, glitch: false, hud: true, cursor: true });
    const reloaded = await bootedState();
    expect(reloaded.currentEffects().glitch).toBe(false);
    expect(markedEffects()).toBe('glow hud cursor');
  });

  it('switches an effect back on', async () => {
    stubStorage([['jshack:effects', 'glitch']]);
    const state = await bootedState();

    state.setEffect('glitch', true);

    expect(markedEffects()).toBe('glow glitch hud cursor');
  });

  it('keeps the effects across a switch to another neon theme', async () => {
    stubStorage();
    const state = await bootedState();
    state.setEffect('hud', false);

    state.setTheme('synth');

    expect(markedEffects()).toBe('glow glitch cursor');
  });

  it('keeps a switch made under a plain theme for the next neon one', async () => {
    stubStorage();
    const state = await bootedState();
    state.setTheme('amber');

    state.setEffect('glow', false);

    // Amber shows no effects whatever the player chose...
    expect(markedEffects()).toBeUndefined();
    // ...and the choice is waiting when a neon theme comes back.
    state.setTheme('neon');
    expect(markedEffects()).toBe('glitch hud cursor');
  });
});
/**
 * A second terminal is a second TAB, and it has to come up standing on the
 * player's own box rather than inside whatever this one is ssh'd into. A flag on
 * the URL is how the new tab is told, and this is the only test that knows how
 * that flag is spelled — everything else asks for the behaviour, not the
 * mechanism.
 */
describe('opening another terminal', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('opens a tab at the game, told to come up fresh', async () => {
    const openTab = vi.fn();
    vi.stubGlobal('open', openTab);
    vi.resetModules();
    const state = await import('./state.js');

    state.openTerminal();

    // `_blank` rather than a reused name: two `xterm`s are two terminals, and a
    // named target would have the second one replace the first.
    expect(openTab).toHaveBeenCalledWith(`${window.location.origin}?fresh`, '_blank');
  });
});
/**
 * A second terminal opened with `xterm` boots on the player's OWN box, whatever
 * the server says they are holding. An ordinary boot does the opposite, and must
 * keep doing it: rebuilding the hop chain is what makes a `su` elevation or an
 * `ssh` hop survive a refresh.
 *
 * Both halves live here together because they are one decision seen from two
 * sides, and the second is the regression the first can most easily cause.
 */
describe('booting a terminal fresh', () => {
  afterEach(() => vi.unstubAllGlobals());

  const ESSID = 'ferro-cafe';
  const LAN = generateHomeLan(ESSID);
  const HOP_HOST = LAN.hosts.find((host) => host.kind === 'machine');
  if (HOP_HOST === undefined) throw new Error(`no ordinary host generated on ${ESSID}`);

  /** The player is root on another box, according to the server. A boot that
   *  rehydrates lands here; a fresh one never asks. */
  const hopSessionRow = {
    session_id: 'ssh-hop-1',
    machine_id: machineIdForLanHost(HOP_HOST, ESSID),
    credentials: { username: 'root', userType: 'root' },
    parent_session_id: null,
    source_ip: null,
    kind: 'ssh',
    created_at: '2026-01-01T00:00:00.000Z',
    essid: ESSID,
  };

  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  const boot = async (options?: { readonly fresh: boolean }) => {
    vi.resetModules();
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    };
    storage.setItem(CONNECTED_ESSID_KEY, ESSID);
    lanLeaseCacheIn(storage).remember(ESSID, `${LAN.subnet}.77`);
    vi.stubGlobal('localStorage', storage);

    const askedForSessions = vi.fn();
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { body?: string }) => {
        const fields = JSON.parse(JSON.parse(init?.body ?? '{}').payload) as Record<
          string,
          unknown
        >;
        if (fields.action === 'listSessions') {
          askedForSessions();
          return json({ sessions: [hopSessionRow] });
        }
        return json({ patches: [], sessions: [] });
      }),
    );

    const state = await import('./state.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' }, options);
    return { state, askedForSessions };
  };

  it('stands a fresh terminal on the player own box, whatever sessions the server holds', async () => {
    const { state, askedForSessions } = await boot({ fresh: true });
    await settle();

    // Standing at home as themselves, not root on somebody else's box.
    expect(state.promptUsername()).toBe('tester');
    expect(state.promptTier()).toBe('user');
    // And it never asked. Without this the assertion above could pass for free by
    // running before an answer that was always going to arrive — an absence has to
    // be proven, not merely observed early.
    expect(askedForSessions).not.toHaveBeenCalled();
  });

  it('rebuilds the hop chain on an ordinary boot, so an elevation survives a refresh', async () => {
    const { state } = await boot();

    // The default, and the one that must not move: every existing caller passes
    // no options at all, and this is the behaviour they have always had.
    await vi.waitFor(() => expect(state.promptUsername()).toBe('root'));
    expect(state.promptTier()).toBe('root');
  });
});

/**
 * The WiFi card belongs to the player's body, not to a terminal: every tab is a window on
 * the same workstation, so a connect or disconnect typed in one is the state of the card
 * in all of them. Tabs share nothing but storage, so a tab follows the others by
 * listening for their writes to it — which the browser announces only to the tabs that
 * did NOT make them.
 */
describe('a WiFi change made in another terminal', () => {
  afterEach(() => vi.unstubAllGlobals());

  const ESSID = 'ferro-cafe';
  const LAN = generateHomeLan(ESSID);
  const ADDRESS = `${LAN.subnet}.77`;

  const boot = async (connected: boolean) => {
    vi.resetModules();
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    };
    lanLeaseCacheIn(storage).remember(ESSID, ADDRESS);
    if (connected) storage.setItem(CONNECTED_ESSID_KEY, ESSID);
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ patches: [], sessions: [] }),
      })),
    );

    const state = await import('./state.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    return { state, storage };
  };

  /** What the browser does in every OTHER tab when one tab writes `key`; `null` is the
   *  whole store being cleared. */
  const announce = (key: string | null): void => {
    window.dispatchEvent(new StorageEvent('storage', { key }));
  };

  it('takes this terminal offline when another one disconnects the card', async () => {
    const { state, storage } = await boot(true);
    expect(state.linkOnline()).toBe(true);

    storage.removeItem(CONNECTED_ESSID_KEY);
    announce(CONNECTED_ESSID_KEY);

    expect(state.linkOnline()).toBe(false);
  });

  it('puts this terminal on the network another one joined, at the address it was leased', async () => {
    const { state, storage } = await boot(false);
    expect(state.linkOnline()).toBe(false);

    storage.setItem(CONNECTED_ESSID_KEY, ESSID);
    announce(CONNECTED_ESSID_KEY);

    expect(state.connectedWireless()?.association.essid).toBe(ESSID);
    expect(state.connectedWireless()?.ipv4).toBe(ADDRESS);
  });

  it('follows a join whose lease lands after the network it names', async () => {
    const { state, storage } = await boot(false);
    const LATER = 'BEAN-THERE-WIFI';
    const laterAddress = `${generateHomeLan(LATER).subnet}.12`;

    storage.setItem(CONNECTED_ESSID_KEY, LATER);
    announce(CONNECTED_ESSID_KEY);
    lanLeaseCacheIn(storage).remember(LATER, laterAddress);
    announce(`jshack:lan-lease:${LATER}`);

    expect(state.connectedWireless()?.association.essid).toBe(LATER);
    expect(state.connectedWireless()?.ipv4).toBe(laterAddress);
  });

  it('takes this terminal offline when another one wipes the whole store', async () => {
    const { state, storage } = await boot(true);

    storage.removeItem(CONNECTED_ESSID_KEY);
    announce(null);

    expect(state.linkOnline()).toBe(false);
  });

  it('ignores storage writes that are not about the card', async () => {
    const { state, storage } = await boot(true);

    storage.removeItem(CONNECTED_ESSID_KEY);
    announce('jshack:theme');

    expect(state.linkOnline()).toBe(true);
  });
});

/**
 * A shell runs ONE command at a time. The terminal must not start a second
 * command while one is still in flight (including its async server refresh) —
 * otherwise the second command snapshots a stale FS view mid-refresh (e.g. a
 * just-written file looks missing, a just-deleted one still shows). This
 * surfaced in a real-browser cross-player test where the refresh is several
 * sequential round-trips. Interactive prompts (su/ssh password) route through
 * `submitPrompt`, not `runInput`, so they must stay unaffected.
 */
describe('runInput command serialization', () => {
  const startTestGame = async () => {
    vi.resetModules();
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    });
    // startGame fire-and-forgets a journal/session refetch; keep it benign.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ patches: [], sessions: [] }),
      })),
    );
    const state = await import('./state.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    return state;
  };

  it('runs a second command only after the first completes (serial, no interleave)', async () => {
    const state = await startTestGame();

    state.setInput('echo AAA');
    const first = state.runInput();
    // No `await` between the two calls: the second is submitted while the first
    // is still in flight. It must QUEUE behind it, not run concurrently.
    state.setInput('echo BBB');
    const second = state.runInput();
    await Promise.all([first, second]);

    const lines = state.scrollback().map((line) => line.content);
    const firstOutput = lines.findIndex((line) => line === 'AAA');
    const secondEcho = lines.findIndex((line) => line.includes('echo BBB'));
    // Both ran (nothing dropped)...
    expect(firstOutput).toBeGreaterThanOrEqual(0);
    expect(secondEcho).toBeGreaterThanOrEqual(0);
    // ...and serially: the second command's echo lands AFTER the first's OUTPUT.
    // Concurrent execution would echo both commands first, interleaving them
    // ahead of the first command's output.
    expect(secondEcho).toBeGreaterThan(firstOutput);

    vi.unstubAllGlobals();
  });

  it('still runs commands submitted one after another', async () => {
    const state = await startTestGame();

    state.setInput('echo first');
    await state.runInput();
    state.setInput('echo second');
    await state.runInput();

    const text = state
      .scrollback()
      .map((line) => line.content)
      .join('\n');
    expect(text).toContain('first');
    expect(text).toContain('second');

    vi.unstubAllGlobals();
  });
});

describe('tab completion', () => {
  afterEach(() => vi.unstubAllGlobals());

  const startTestGame = async () => {
    vi.resetModules();
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ patches: [], sessions: [] }),
      })),
    );
    const state = await import('./state.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    return state;
  };

  it('completes a path under ~/ from the session home, wherever the shell stands', async () => {
    const state = await startTestGame();
    // Away from the home, where the README a new box is born with lives, so only
    // the `~` can lead the completion there.
    state.setInput('cd /');
    await state.runInput();

    state.setInput('cat ~/REA');
    state.tabComplete('cat ~/REA'.length);

    expect(state.input()).toBe('cat ~/README');
  });
});

/**
 * The boot screen asks `resolveBootCheck` whether the player's OWN box can come
 * up. It must resolve the own-workstation FS — base seed + the replayed shared
 * journal (which carries every writer's patches, including a cross-player
 * attacker's `/boot` tombstone) — and run it through `canBoot`. This is the seam
 * that turns a journalled `rm /boot/vmlinuz` into a permanent brick on next load.
 */
describe('resolveBootCheck', () => {
  afterEach(() => vi.unstubAllGlobals());

  const startWithJournal = async (patches: readonly unknown[]) => {
    vi.resetModules();
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    });
    // Every signed call (listPatches / listSessions) gets the same journal back;
    // no `sessions`, so the hop chain stays at the base own-box session.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ patches, sessions: [] }) })),
    );
    const state = await import('./state.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    return state;
  };

  it('reports the box bootable when the journal has no boot-file tombstone', async () => {
    const state = await startWithJournal([]);

    await expect(state.resolveBootCheck()).resolves.toEqual({ ok: true, started: [] });
  });

  it('reports the box bricked when the shared journal tombstones /boot/vmlinuz', async () => {
    const state = await startWithJournal([{ path: '/boot/vmlinuz', content: null, owner: 'root' }]);

    await expect(state.resolveBootCheck()).resolves.toEqual({
      ok: false,
      missing: 'vmlinuz',
      started: [],
    });
  });

  it('degrades to bootable before the game has started (no session/identity/config yet)', async () => {
    // Defensive: the boot gate always calls startGame first, but if the check
    // ever runs cold it must not crash (no own box to fetch) — it boots.
    vi.resetModules();
    const state = await import('./state.js');

    await expect(state.resolveBootCheck()).resolves.toEqual({ ok: true, started: [] });
  });

  /** A server that keeps the box's journal: every accepted write is a row a later read
   *  hands back, the way the real one replays it. `readable: false` answers every read
   *  with a server error. */
  const startWithServer = async (options: {
    readonly journal: readonly Record<string, unknown>[];
    readonly readable: boolean;
  }) => {
    vi.resetModules();
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    });
    const rows = [...options.journal];
    const writes: Record<string, unknown>[] = [];
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { body?: string }) => {
        const fields = JSON.parse(JSON.parse(init?.body ?? '{}').payload) as Record<
          string,
          unknown
        >;
        if (fields.action === 'upsertPatch') {
          writes.push(fields);
          rows.push(fields);
          return json({});
        }
        if (fields.action === 'listPatches') {
          return options.readable
            ? json({ patches: rows })
            : { ok: false, status: 500, json: async () => ({}) };
        }
        return json({ sessions: [] });
      }),
    );
    const state = await import('./state.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    return { state, writes };
  };

  /** What one command prints on the player's terminal. */
  const outputOf = async (state: typeof import('./state.js'), command: string) => {
    const before = state.scrollback().length;
    state.setInput(command);
    await state.runInput();
    return state
      .scrollback()
      .slice(before)
      .map((line) => line.content)
      .join('\n');
  };

  it('brings a new box up already running its starting services, started by root', async () => {
    const { state } = await startWithServer({ journal: [], readable: true });

    const report = await state.resolveBootCheck();

    const running = (await outputOf(state, 'ls -l /var/run'))
      .split('\n')
      .filter((line) => line.includes('.pid'));
    expect(running.length).toBeGreaterThan(0);
    for (const line of running) expect(line).toContain(' root ');
    // The boot screen is told about exactly the programs the box came up running.
    const listed = running.map((line) => line.slice(line.lastIndexOf(' ') + 1).replace(/\.pid$/, ''));
    expect(report.ok).toBe(true);
    expect(new Set(report.started)).toEqual(new Set(listed));
  });

  it('reports the services the box runs, and not a listener somebody left on it', async () => {
    const journal = [
      { path: FIRST_BOOT_MARKER, content: 'done', owner: 'root' },
      {
        path: pidfilePath(SERVICE_CATALOG.mysql),
        content: formatPidfileContent(SERVICE_CATALOG.mysql, 3306),
        owner: 'root',
      },
      {
        path: programPidfilePath('apache2'),
        content: formatProgramPidfileContent('apache2', 80),
        owner: 'root',
      },
      {
        path: listenerPidfilePath(4444),
        content: formatListenerContent({ port: 4444, user: 'mallory', userType: 'root' }),
        owner: 'root',
      },
    ];
    const { state } = await startWithServer({ journal, readable: true });

    const report = await state.resolveBootCheck();

    expect(report.ok).toBe(true);
    // By program, so the boot screen can tell the web server apache2 from nginx.
    expect(new Set(report.started)).toEqual(new Set(['mysqld', 'apache2']));
  });

  it('dates the birth with the moment the box first booted', async () => {
    const born = new Date(Date.UTC(2026, 9, 7, 21, 30));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(born);
    try {
      const { state } = await startWithServer({ journal: [], readable: true });
      await state.resolveBootCheck();

      expect(await outputOf(state, `cat ${FIRST_BOOT_MARKER}`)).toContain(born.toUTCString());
    } finally {
      vi.useRealTimers();
    }
  });

  it('writes nothing to a box that has already had its first boot', async () => {
    const born = { path: FIRST_BOOT_MARKER, content: 'done', owner: 'root' };
    const { state, writes } = await startWithServer({ journal: [born], readable: true });

    await state.resolveBootCheck();

    expect(writes).toEqual([]);
  });

  it('writes nothing when the journal cannot be read, and still boots', async () => {
    const { state, writes } = await startWithServer({ journal: [], readable: false });

    await expect(state.resolveBootCheck()).resolves.toEqual({ ok: true, started: [] });

    expect(writes).toEqual([]);
  });
});

/**
 * A tree belongs to one machine, and the player moves between machines while a fetch
 * for one of them is still in flight — a reload lands straight back on an ssh hop, and
 * every hop swaps the tree under whatever was already asked for. What the player SEES
 * must belong to the machine they are standing on, whatever order the answers come
 * back in.
 *
 * Getting this wrong is worse than a confusing `ls`: `nano` saves the whole buffer,
 * so an editor opened over another machine's tree writes back a file stripped of
 * every row the real one holds — silently wiping a shared box's config. Reproduced
 * live on a shared gateway before the guard existed
 * (`docs/e2e-shared-network-verification.md`).
 *
 * The hop here is a machine of the player's OWN network, which the browser could
 * rebuild from the ESSID. It does not: the journal that would have to be replayed over
 * it is every writer's rows at any permission, so the box is read as the tree the
 * server builds and prunes, exactly as a box on another network is.
 */
/**
 * The prompt names the box the shell stands on as a scan of it does. A gateway's id is a
 * hash in a storage namespace (`ap-gw-…`), so the name it answers to has to come from
 * the network that makes it, never from the id.
 */
describe('the prompt on a gateway', () => {
  afterEach(() => vi.unstubAllGlobals());

  const ESSID = 'ferro-cafe';
  const CONTRACT_ESSID = missionEssid(4242);
  const gatewayOf = (essid: string) => {
    const gateway = generateHomeLan(essid).hosts.find((host) => host.ip.endsWith('.1'));
    if (gateway === undefined) throw new Error(`no gateway generated on ${essid}`);
    return { essid, machineId: machineIdForLanHost(gateway, essid), hostname: gateway.hostname };
  };
  const linkOf = (found: ChainLink | undefined) => {
    if (found === undefined) throw new Error(`no such gateway generated on ${ESSID}`);
    return { essid: ESSID, machineId: found.machineId, hostname: found.host.hostname };
  };
  const links = chainLinks(ESSID);

  /** Start the game with the shell rehydrated onto `box`, as a reload lands on it. */
  const startOn = async (box: { readonly essid: string; readonly machineId: string }) => {
    vi.resetModules();
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    });
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { body?: string }) => {
        const fields = JSON.parse(JSON.parse(init?.body ?? '{}').payload) as Record<
          string,
          unknown
        >;
        if (fields.action === 'listSessions') {
          return json({
            sessions: [
              {
                session_id: 'ssh-gateway-1',
                machine_id: box.machineId,
                credentials: { username: 'root', userType: 'root' },
                parent_session_id: null,
                source_ip: null,
                kind: 'ssh',
                created_at: '2026-01-01T00:00:00.000Z',
                essid: box.essid,
              },
            ],
          });
        }
        if (fields.action === 'listPatches') return json({ patches: [] });
        return json({});
      }),
    );
    const state = await import('./state.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    return state;
  };

  it.each([
    ['an access point', gatewayOf(ESSID)],
    ['a contract', gatewayOf(CONTRACT_ESSID)],
    ['an inner router', linkOf(links.find((link) => link.host.kind === 'router'))],
    ['a switch', linkOf(links.find((link) => link.host.kind === 'switch'))],
    ['a deeper layer', linkOf(links.find((link) => link.parentMachineId !== null))],
    [
      'a fixed site',
      { essid: 'findit.io', machineId: computeApGatewayId('findit.io'), hostname: 'findit' },
    ],
  ])("names %s's gateway as its scan does", async (_kind, box) => {
    const state = await startOn(box);

    await vi.waitFor(() => expect(state.promptHost()).toBe(box.hostname));
  });

  it("names a contract's gateway after the company it stands for", () => {
    expect(gatewayOf(CONTRACT_ESSID).hostname).toBe(`${missionTopology(4242).stem}-gw`);
  });
});

describe('the tree of a machine across a machine change', () => {
  afterEach(() => vi.unstubAllGlobals());

  const ESSID = 'ferro-cafe';
  const LAN = generateHomeLan(ESSID);
  const REMOTE_HOST = LAN.hosts.find((host) => host.kind === 'machine');
  if (REMOTE_HOST === undefined) throw new Error(`no ordinary host generated on ${ESSID}`);
  const REMOTE_MACHINE_ID = machineIdForLanHost(REMOTE_HOST, ESSID);

  const OWN_BOX_FILE = 'note-on-my-own-box';
  const REMOTE_FILE = 'shared-config';
  /** A row of the hop's journal that the server pruned out of the tree it served. */
  const ABOVE_THE_TIER = 'roots-own-notes';

  /** Let every answer already in flight land: a macrotask turn runs only once the
   *  microtask queue — where the fetch/decode/apply chain lives — has drained. */
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  const patchRow = (name: string) => ({
    path: `/tmp/${name}`,
    content: 'contents',
    owner: 'root',
  });

  const hopSessionRow = {
    session_id: 'ssh-hop-1',
    machine_id: REMOTE_MACHINE_ID,
    credentials: { username: 'root', userType: 'root' },
    parent_session_id: null,
    source_ip: null,
    kind: 'ssh',
    created_at: '2026-01-01T00:00:00.000Z',
    essid: ESSID,
  };

  /**
   * Start the game already connected to `ESSID` and already holding an ssh session
   * on a host of that LAN — the state a reload rehydrates into. Startup asks for the
   * OWN box's journal first, then rehydrates onto the hop and asks for that one;
   * `ownJournalHeld` decides which of the two answers comes back last.
   */
  const startOnRehydratedHop = async (options: { readonly ownJournalHeld: boolean }) => {
    vi.resetModules();
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    };
    storage.setItem(CONNECTED_ESSID_KEY, ESSID);
    lanLeaseCacheIn(storage).remember(ESSID, `${LAN.subnet}.77`);
    vi.stubGlobal('localStorage', storage);

    let openOwnJournalGate = (): void => undefined;
    const ownJournalGate = options.ownJournalHeld
      ? new Promise<void>((resolve) => {
          openOwnJournalGate = resolve;
        })
      : Promise.resolve();
    let markOwnJournalAnswered = (): void => undefined;
    const ownJournalAnswered = new Promise<void>((resolve) => {
      markOwnJournalAnswered = resolve;
    });

    const journalsAsked: string[] = [];
    const written: Record<string, unknown>[] = [];
    // The hop as the server holds it. `afterNextServe` runs once the next tree has been
    // handed over, which is how a test changes the box in the middle of a line.
    // `heldServe`, while set, keeps every tree answer waiting until it settles — the
    // round-trip a slow connection stretches out.
    const hop: {
      journal: readonly Patch[];
      unreachable: boolean;
      afterNextServe: (() => void) | null;
      heldServe: Promise<void> | null;
    } = {
      journal: [patchRow(REMOTE_FILE)],
      unreachable: false,
      afterNextServe: null,
      heldServe: null,
    };
    // The player's own box, once startup has had its answer. `heldJournal`, while set,
    // keeps a later read of its journal waiting, as `hop.heldServe` does for the hop.
    const ownBox: { heldJournal: Promise<void> | null } = { heldJournal: null };
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { body?: string }) => {
        const fields = JSON.parse(JSON.parse(init?.body ?? '{}').payload) as Record<
          string,
          unknown
        >;
        if (fields.action === 'listSessions') return json({ sessions: [hopSessionRow] });
        if (fields.action === 'resolveCrossPlayerFs') {
          await hop.heldServe;
          if (hop.unreachable) return { ok: false, status: 500, json: async () => ({}) };
          const served = applyPatches(buildRemoteHostFs(ESSID, REMOTE_HOST), hop.journal);
          const changeTheBox = hop.afterNextServe;
          hop.afterNextServe = null;
          changeTheBox?.();
          return json({ ok: true, tree: serializeTree(served) });
        }
        if (fields.action === 'upsertPatch') {
          written.push(fields);
          return json({ ok: true });
        }
        if (fields.action !== 'listPatches') return json({});
        journalsAsked.push(String(fields.machine_id));
        if (fields.machine_id === REMOTE_MACHINE_ID) {
          return json({ patches: [patchRow(REMOTE_FILE), patchRow(ABOVE_THE_TIER)] });
        }
        await ownJournalGate;
        await ownBox.heldJournal;
        markOwnJournalAnswered();
        return json({ patches: [patchRow(OWN_BOX_FILE)] });
      }),
    );

    const state = await import('./state.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    // Let the own box answer, then wait until it actually HAS — an absence
    // assertion made before the stale answer arrives would pass for free.
    const releaseOwnJournal = async (): Promise<void> => {
      openOwnJournalGate();
      await ownJournalAnswered;
      await settle();
    };
    return { state, releaseOwnJournal, journalsAsked, written, hop, ownBox };
  };

  /** A log on the hop that anybody may add a line to. */
  const sharedLog = (content: string): Patch => ({
    path: '/tmp/log',
    content,
    owner: 'root',
    permissions: {
      read: ['root', 'user', 'guest'],
      write: ['root', 'user', 'guest'],
      execute: [],
    },
  });

  const standOnTheHop = async () => {
    const started = await startOnRehydratedHop({ ownJournalHeld: false });
    await vi.waitFor(() => expect(started.state.promptHost()).toBe(REMOTE_HOST.hostname));
    await started.releaseOwnJournal();
    return started;
  };

  /** What `ls /tmp` shows the player right now, on whichever box they stand. */
  const listTmp = async (state: typeof import('./state.js')) => {
    state.setInput('ls /tmp');
    await state.runInput();
    return state
      .scrollback()
      .map((line) => line.content)
      .join('\n');
  };

  it('shows the hopped machine as the server serves it once the reload lands on the hop', async () => {
    const { state, releaseOwnJournal } = await startOnRehydratedHop({ ownJournalHeld: false });
    await vi.waitFor(() => expect(state.promptHost()).toBe(REMOTE_HOST.hostname));
    await releaseOwnJournal();

    const listing = await listTmp(state);

    expect(listing).toContain(REMOTE_FILE);
    expect(listing).not.toContain(ABOVE_THE_TIER);
  });

  /** Hold the hop's next tree answers until the returned release is called. */
  const holdServes = (hop: { heldServe: Promise<void> | null }): (() => Promise<void>) => {
    let release = (): void => undefined;
    hop.heldServe = new Promise<void>((resolve) => {
      release = resolve;
    });
    return async () => {
      hop.heldServe = null;
      release();
      await settle();
    };
  };

  it('shows the player own box as it stands on the first line after leaving a hop', async () => {
    // The box is pulled again on the way back, and a line typed straight after `exit`
    // must wait for it. Run against the box without its journal, it saw the bare image:
    // a command the player had installed answered `command not found`, a file they
    // wrote was missing, and an editor opened on it would save an empty file back.
    const { state, ownBox } = await standOnTheHop();
    let releaseOwnJournal = (): void => undefined;
    ownBox.heldJournal = new Promise<void>((resolve) => {
      releaseOwnJournal = resolve;
    });

    state.setInput('exit');
    const leaving = state.runInput();
    state.setInput('ls /tmp');
    const listing = state.runInput();
    await settle();
    ownBox.heldJournal = null;
    releaseOwnJournal();
    await leaving;
    await listing;

    expect(state.promptHost()).toBe('box');
    expect(
      state
        .scrollback()
        .map((line) => line.content)
        .join('\n'),
    ).toContain(OWN_BOX_FILE);
  });

  it('reads as busy from the moment a line is echoed, while it re-reads the box', async () => {
    // Re-reading the box is a server round-trip. Were the shell idle through it, the
    // empty prompt would come back under the echoed line and the busy bar would
    // replace it only once the answer landed — a flicker as long as the latency.
    const { state, hop } = await standOnTheHop();
    const releaseServe = holdServes(hop);

    state.setInput('ls /tmp');
    const run = state.runInput();
    await settle();

    expect(state.scrollback().at(-1)?.content).toContain('ls /tmp');
    expect(state.runningCommand()).toBe('ls');

    await releaseServe();
    await run;
    expect(state.runningCommand()).toBeNull();
  });

  it('stops the line on Ctrl-C while it is still re-reading the box', async () => {
    const { state, hop } = await standOnTheHop();
    const releaseServe = holdServes(hop);

    state.setInput('ls /tmp');
    const run = state.runInput();
    await settle();

    expect(state.abortRunning()).toBe(true);
    await releaseServe();
    await run;

    const output = state.scrollback().map((line) => line.content);
    expect(output.at(-1)).toBe('^C');
    expect(output.join('\n')).not.toContain(REMOTE_FILE);
    expect(state.runningCommand()).toBeNull();
  });

  it('asks nobody for the journal of a machine on the player own network', async () => {
    const { state, releaseOwnJournal, journalsAsked } = await startOnRehydratedHop({
      ownJournalHeld: false,
    });
    await vi.waitFor(() => expect(state.promptHost()).toBe(REMOTE_HOST.hostname));
    await releaseOwnJournal();

    await listTmp(state);
    state.setInput('touch /tmp/mark');
    await state.runInput();
    // An append re-reads the machine before it composes the file it writes back.
    state.setInput('echo line >> /tmp/log');
    await state.runInput();

    expect(journalsAsked).not.toContain(REMOTE_MACHINE_ID);
  });

  it('composes an append on the hop as it is now, not as it was when the line began', async () => {
    const { state, written, hop } = await standOnTheHop();
    hop.journal = [sharedLog('one\n')];
    // Somebody else adds a line after this shell read the box for the line it is running.
    hop.afterNextServe = () => {
      hop.journal = [sharedLog('one\ntwo\n')];
    };

    state.setInput('echo three >> /tmp/log');
    await state.runInput();

    expect(written).toEqual([
      expect.objectContaining({ path: '/tmp/log', content: 'one\ntwo\nthree' }),
    ]);
  });

  it('composes an append on the tree in hand when the hop cannot be read again', async () => {
    const { state, written, hop } = await standOnTheHop();
    hop.journal = [sharedLog('one\n')];
    hop.afterNextServe = () => {
      hop.unreachable = true;
    };

    state.setInput('echo two >> /tmp/log');
    await state.runInput();

    // A read that did not happen is not an empty box: composing on nothing would
    // write the file back holding only the new line.
    expect(written).toEqual([
      expect.objectContaining({ path: '/tmp/log', content: 'one\ntwo' }),
    ]);
  });

  it('tells a visitor on the hop that it went down, on the line after a reboot', async () => {
    const { state, hop } = await standOnTheHop();
    await listTmp(state);

    // The reboot closed the row, so the server now serves what anybody outside can
    // observe of the box, and the marker the reboot left is part of that.
    hop.journal = [
      {
        path: BOOT_ID_PATH as string,
        content: 'boot-41c\n',
        owner: BOOT_ID_OWNER,
        permissions: BOOT_ID_PERMISSIONS,
      },
    ];

    expect(await listTmp(state)).toContain(
      `Connection to ${REMOTE_HOST.hostname} closed by remote host.`,
    );
    expect(state.promptHost()).toBe('box');
  });

  it('ignores a journal answer for the machine the player has already left', async () => {
    const { state, releaseOwnJournal } = await startOnRehydratedHop({ ownJournalHeld: true });
    await vi.waitFor(() => expect(state.promptHost()).toBe(REMOTE_HOST.hostname));

    // The own box finally answers — but the player is standing somewhere else now,
    // so its files must not appear, and the hop's journal must survive intact.
    await releaseOwnJournal();

    const listing = await listTmp(state);
    expect(listing).not.toContain(OWN_BOX_FILE);
    expect(listing).toContain(REMOTE_FILE);
  });
});

/**
 * A chain breaks where a hop goes down. Two hops deep, the box the player stands on
 * never rebooted, so nothing on it can tell them that the hop beneath it did; the
 * server has ended both legs, and the terminal asks it before each line.
 */
describe('a chain broken beneath the hop the player stands on', () => {
  afterEach(() => vi.unstubAllGlobals());

  const ESSID = 'ferro-cafe';
  const LAN = generateHomeLan(ESSID);
  const [FIRST_HOST, SECOND_HOST] = LAN.hosts.filter((host) => host.kind === 'machine');
  if (FIRST_HOST === undefined || SECOND_HOST === undefined) {
    throw new Error(`two ordinary hosts expected on ${ESSID}`);
  }

  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  const hopRow = (sessionId: string, parentId: string, host: typeof FIRST_HOST, at: string) => ({
    session_id: sessionId,
    machine_id: machineIdForLanHost(host, ESSID),
    credentials: { username: 'root', userType: 'root' },
    parent_session_id: parentId,
    source_ip: null,
    kind: 'ssh',
    created_at: at,
    essid: ESSID,
  });

  /** Reload onto a two-hop chain; `breakTheChain` is the reboot of the first hop,
   *  seen from here: the server now holds neither leg open. */
  const startTwoHopsDeep = async () => {
    vi.resetModules();
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    };
    storage.setItem(CONNECTED_ESSID_KEY, ESSID);
    lanLeaseCacheIn(storage).remember(ESSID, `${LAN.subnet}.77`);
    vi.stubGlobal('localStorage', storage);

    const chain = [
      hopRow('hop-a', 'seed-session', FIRST_HOST, '2026-01-01T00:00:00.000Z'),
      hopRow('hop-b', 'hop-a', SECOND_HOST, '2026-01-01T00:01:00.000Z'),
    ];
    let open = chain;
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { body?: string }) => {
        const fields = JSON.parse(JSON.parse(init?.body ?? '{}').payload) as Record<
          string,
          unknown
        >;
        if (fields.action === 'listSessions') return json({ sessions: open });
        return json({ patches: [] });
      }),
    );

    const state = await import('./state.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    await vi.waitFor(() => expect(state.promptHost()).toBe(SECOND_HOST.hostname));
    await settle();
    return {
      state,
      breakTheChain: () => {
        open = [];
      },
    };
  };

  const typeLine = async (state: typeof import('./state.js'), line: string): Promise<string> => {
    const before = state.scrollback().length;
    state.setInput(line);
    await state.runInput();
    return state
      .scrollback()
      .slice(before)
      .map((entry) => entry.content)
      .join('\n');
  };

  it('drops the player back home, closing each leg, when the first hop goes down', async () => {
    const { state, breakTheChain } = await startTwoHopsDeep();

    breakTheChain();
    const printed = await typeLine(state, 'ls');

    expect(printed).toContain(
      [
        `Connection to ${SECOND_HOST.hostname} closed by remote host.`,
        `Connection to ${FIRST_HOST.hostname} closed by remote host.`,
      ].join('\n'),
    );
    expect(state.promptHost()).toBe('box');
  });

  it('keeps the player where they stand while the chain holds', async () => {
    const { state } = await startTwoHopsDeep();

    expect(await typeLine(state, 'ls')).not.toContain('closed by remote host');
    expect(state.promptHost()).toBe(SECOND_HOST.hostname);
  });
});

/**
 * Every hop reads a served tree, so stepping from one box to another leaves a moment in
 * which the tree in hand belongs to the box just left. A line waits for the new one before
 * it runs. What is read BETWEEN lines does not: tab completion, and the editor's save,
 * which writes a whole file back. Neither may be answered from the other machine's tree.
 */
describe('a hop whose tree has not arrived yet', () => {
  afterEach(() => vi.unstubAllGlobals());

  const ESSID = 'ferro-cafe';
  const LAN = generateHomeLan(ESSID);
  const [LOWER_HOST, UPPER_HOST] = LAN.hosts.filter((host) => host.kind === 'machine');
  if (LOWER_HOST === undefined || UPPER_HOST === undefined) {
    throw new Error(`two ordinary hosts expected on ${ESSID}`);
  }
  const LOWER_BOX = machineIdForLanHost(LOWER_HOST, ESSID);
  const UPPER_BOX = machineIdForLanHost(UPPER_HOST, ESSID);

  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  const hopRow = (sessionId: string, parentId: string, machineId: string, at: string) => ({
    session_id: sessionId,
    machine_id: machineId,
    credentials: { username: 'root', userType: 'root' },
    parent_session_id: parentId,
    source_ip: null,
    kind: 'ssh',
    created_at: at,
    essid: ESSID,
  });

  it('completes nothing from the box above while the tree of the box below is in flight', async () => {
    vi.resetModules();
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    };
    storage.setItem(CONNECTED_ESSID_KEY, ESSID);
    lanLeaseCacheIn(storage).remember(ESSID, `${LAN.subnet}.77`);
    vi.stubGlobal('localStorage', storage);

    const chain = [
      hopRow('hop-lower', 'seed-session', LOWER_BOX, '2026-01-01T00:00:00.000Z'),
      hopRow('hop-upper', 'hop-lower', UPPER_BOX, '2026-01-01T00:01:00.000Z'),
    ];
    // Something only the upper box holds, so a completion naming it read the wrong tree.
    const upperOnly: Patch = { path: '/tmp/upper-only.txt', content: 'x', owner: 'root' };
    let holdTheLowerBox = false;
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { body?: string }) => {
        const fields = JSON.parse(JSON.parse(init?.body ?? '{}').payload) as Record<
          string,
          unknown
        >;
        if (fields.action === 'listSessions') return json({ sessions: chain });
        if (fields.action !== 'resolveCrossPlayerFs') return json({ patches: [] });
        if (fields.machine_id === LOWER_BOX) {
          // Never answered: the test ends with this tree still on its way.
          if (holdTheLowerBox) return new Promise(() => undefined);
          return json({ ok: true, tree: serializeTree(buildRemoteHostFs(ESSID, LOWER_HOST)) });
        }
        const upper = applyPatches(buildRemoteHostFs(ESSID, UPPER_HOST), [upperOnly]);
        return json({ ok: true, tree: serializeTree(upper) });
      }),
    );

    const state = await import('./state.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    await vi.waitFor(() => expect(state.promptHost()).toBe(UPPER_HOST.hostname));
    await settle();
    // The completion works at all, or its silence below would prove nothing.
    state.setInput('cat /tmp/upper');
    state.tabComplete('cat /tmp/upper'.length);
    expect(state.input()).toContain('/tmp/upper-only.txt');

    holdTheLowerBox = true;
    state.setInput('exit');
    await state.runInput();
    expect(state.promptHost()).toBe(LOWER_HOST.hostname);

    state.setInput('cat /tmp/upper');
    state.tabComplete('cat /tmp/upper'.length);

    expect(state.input()).toBe('cat /tmp/upper');
  });
});

/**
 * A refresh loses the terminal that owned an ftp session, but the server row
 * outlives it: `sessions` has no TTL, so nothing would ever close it. An active
 * row is a standing write grant on somebody else's box, and replaying it as a hop
 * would hand the player a shell they never had — so boot closes it instead.
 */
describe('an ftp session abandoned by a refresh', () => {
  afterEach(() => vi.unstubAllGlobals());

  const ESSID = 'ferro-cafe';
  const LAN = generateHomeLan(ESSID);
  const REMOTE_HOST = LAN.hosts.find((host) => host.kind === 'machine');
  if (REMOTE_HOST === undefined) throw new Error(`no ordinary host generated on ${ESSID}`);
  const REMOTE_MACHINE_ID = machineIdForLanHost(REMOTE_HOST, ESSID);

  const sessionRow = (over: Record<string, unknown>) => ({
    session_id: 'ftp-guest-1',
    machine_id: REMOTE_MACHINE_ID,
    credentials: { username: 'guest', userType: 'guest' },
    parent_session_id: null,
    source_ip: null,
    kind: 'ftp',
    created_at: '2026-01-01T00:00:00.000Z',
    essid: ESSID,
    ...over,
  });

  /** Boot with `rows` already active server-side, and report every payload sent. */
  const bootWithActiveSessions = async (rows: readonly Record<string, unknown>[]) => {
    vi.resetModules();
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    };
    storage.setItem(CONNECTED_ESSID_KEY, ESSID);
    lanLeaseCacheIn(storage).remember(ESSID, `${LAN.subnet}.77`);
    vi.stubGlobal('localStorage', storage);

    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { body?: string }) => {
        const fields = JSON.parse(JSON.parse(init?.body ?? '{}').payload) as Record<
          string,
          unknown
        >;
        sent.push(fields);
        if (fields.action === 'listSessions')
          return { ok: true, status: 200, json: async () => ({ sessions: rows }) };
        return { ok: true, status: 200, json: async () => ({ patches: [] }) };
      }),
    );

    const state = await import('./state.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    return { state, sent };
  };

  it('ends the abandoned row, saying that is why, and leaves the player on their own box', async () => {
    const { state, sent } = await bootWithActiveSessions([sessionRow({})]);

    await vi.waitFor(() =>
      expect(sent.find((payload) => payload.action === 'endSession')).toEqual(
        expect.objectContaining({ session_id: 'ftp-guest-1', reason: 'abandoned' }),
      ),
    );
    // Never stacked: the player is home, not standing on the ftp target.
    expect(state.promptHost()).toBe('box');
  });

  it('leaves an ssh hop alone — it is a real rung, and boot restores it', async () => {
    const { state, sent } = await bootWithActiveSessions([
      sessionRow({
        session_id: 'ssh-hop-1',
        kind: 'ssh',
        credentials: { username: 'root', userType: 'root' },
      }),
    ]);

    await vi.waitFor(() => expect(state.promptHost()).toBe(REMOTE_HOST.hostname));
    expect(sent.find((payload) => payload.action === 'endSession')).toBeUndefined();
  });
});

/**
 * A transfer against ANOTHER player's box.
 *
 * The client cannot rebuild a stranger's machine — it has neither their seed nor
 * their patch rows — so the tree an `scp` read addresses has to come back from the
 * server, pre-filtered to the tier the credential bought. Getting that branch wrong
 * has one specific failure: the local resolver falls back to the player's OWN base,
 * and a transfer that reports success hands them their own file wearing somebody
 * else's name. So the file being read exists on BOTH boxes with different contents,
 * and only the far side's says where it came from.
 */
describe('a transfer across the network', () => {
  afterEach(() => vi.unstubAllGlobals());

  const ESSID = 'ferro-cafe';
  const LAN = generateHomeLan(ESSID);
  const THEIR_PUBLIC_IP = '87.0.113.7';
  const THEIR_BOX = 'workstation-a1b2c3d4';
  const FORWARDED_PORT = 2222;
  /** A word that appears nowhere on the player's own generated box, so reading it
   *  back proves the bytes crossed the network. */
  const THEIR_PASSWD =
    'root:x:0:0::/root:/bin/bash\nnebuchadnezzar:x:1000:1000::/home/neb:/bin/sh\n';

  const theirTree = () =>
    buildDirectory({
      etc: buildDirectory({ passwd: buildFile(THEIR_PASSWD, { owner: 'root' }) }),
      root: buildDirectory({}, { owner: 'root' }),
    });

  const bootOnline = async () => {
    vi.resetModules();
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    };
    storage.setItem(CONNECTED_ESSID_KEY, ESSID);
    lanLeaseCacheIn(storage).remember(ESSID, `${LAN.subnet}.77`);
    vi.stubGlobal('localStorage', storage);

    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { body?: string }) => {
        const fields = JSON.parse(JSON.parse(init?.body ?? '{}').payload) as Record<
          string,
          unknown
        >;
        sent.push(fields);
        if (fields.action === 'listSessions') {
          return { ok: true, status: 200, json: async () => ({ sessions: [] }) };
        }
        if (fields.action === 'resolvePublicScan') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ found: true, ports: [{ port: FORWARDED_PORT, service: 'ssh' }] }),
          };
        }
        if (fields.action === 'authCreateSessionPublic') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, userType: 'root', machine_id: THEIR_BOX, essid: ESSID }),
          };
        }
        // The stranger's box, materialized by the only party that can: the server.
        if (fields.action === 'resolveCrossPlayerFs') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, tree: serializeTree(theirTree()) }),
          };
        }
        if (fields.action === 'upsertPatch' || fields.action === 'endSession') {
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        return { ok: true, status: 200, json: async () => ({ patches: [] }) };
      }),
    );

    const state = await import('./state.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    await vi.waitFor(() => expect(state.promptHost()).toBe('box'));
    return { state, sent };
  };

  /** Type the transfer and answer the one prompt it asks, the way the player does. */
  const typeTransfer = async (state: typeof import('./state.js'), line: string): Promise<void> => {
    state.setInput(line);
    const run = state.runInput();
    await vi.waitFor(() => expect(state.pendingPrompt()).toBeDefined());
    state.setInput('hunter2');
    state.submitPrompt();
    await run;
  };

  const writeOf = (sent: readonly Record<string, unknown>[], machineId: string) =>
    sent.find((payload) => payload.action === 'upsertPatch' && payload.machine_id === machineId);

  it('takes the file off the box behind the forward, not the player own copy of it', async () => {
    const { state, sent } = await bootOnline();

    await typeTransfer(state, `scp -p ${FORWARDED_PORT} root@${THEIR_PUBLIC_IP}:/etc/passwd ./`);

    const own = sent.find((payload) => payload.action === 'authCreateSessionPublic')?.[
      'caller_machine_id'
    ];
    const landed = writeOf(sent, String(own === undefined ? '' : own));
    // The bytes land on the box the player is standing on — their own write, exactly
    // as if they had typed it — and they are the FAR side's.
    expect(landed).toBeDefined();
    expect(landed?.content).toBe(THEIR_PASSWD);
    expect(String(landed?.path)).toMatch(/\/passwd$/);
    // The tell: the player's own generated passwd names the account they booted as.
    expect(String(landed?.content)).not.toContain('tester');
  });

  it('carries a file onto the box behind the forward, naming where it was run from', async () => {
    const { state, sent } = await bootOnline();

    await typeTransfer(
      state,
      `scp -p ${FORWARDED_PORT} /etc/passwd root@${THEIR_PUBLIC_IP}:/root/carried.txt`,
    );

    const login = sent.find((payload) => payload.action === 'authCreateSessionPublic');
    expect(login).toMatchObject({
      kind: 'scp',
      target: THEIR_PUBLIC_IP,
      port: FORWARDED_PORT,
      username: 'root',
    });
    // The vantage: without it the server can only derive the address the player
    // OWNS, which stops being true the moment the transfer runs from a box they took.
    expect(login?.caller_machine_id).toBeDefined();
    // The write is aimed at the machine the SERVER named behind the forward.
    expect(writeOf(sent, THEIR_BOX)).toMatchObject({ path: '/root/carried.txt' });
    // And the row it opened is closed behind it, on somebody else's box.
    expect(sent.some((payload) => payload.action === 'endSession')).toBe(true);
  });
});

/** The rows a fake server holds open, kept the way the real one keeps them: a login
 *  opens one under the id the client chose, `endSession` closes it, and `listSessions`
 *  answers with what is still open. The `ftp>` prompt asks before every line, so a fake
 *  that listed nothing would read as a server that had closed every session. */
const openRows = () => {
  const open = new Set<string>();
  return {
    observe: (fields: Record<string, unknown>): void => {
      const action = String(fields.action);
      if (action.startsWith('authCreateSession')) open.add(String(fields.session_id));
      if (action === 'endSession') open.delete(String(fields.session_id));
    },
    listed: () => ({ sessions: [...open].map((id) => ({ session_id: id })) }),
    /** Close a row from the server's side, as leaving a network or a reboot does. */
    close: (id: string): void => {
      open.delete(id);
    },
    ids: (): readonly string[] => [...open],
  };
};

/**
 * The `ftp>` prompt is a SUB-SHELL over the same terminal, not a screen. While it
 * is held, a typed line is answered by the ftp command map instead of the registry
 * — and that refusal is the point: the outer shell's `ls`/`cat`/`rm` would act on
 * the machine the player is standing on while they believe they are addressing the
 * remote. The shell underneath never moves, so `quit` hands it straight back.
 */
describe('the ftp sub-shell', () => {
  afterEach(() => vi.unstubAllGlobals());

  const ESSID = 'ferro-cafe';
  const LAN = generateHomeLan(ESSID);
  const FTP_HOSTS = LAN.hosts.filter(
    (host) =>
      host.kind === 'machine' &&
      readOpenPorts(buildRemoteHostFs(ESSID, host)).some((open) => open.service === 'ftp'),
  );
  // Two doors, because one target can never show that a tree landed on the
  // WRONG box — only a second one can.
  const [FTP_HOST, OTHER_FTP_HOST] = FTP_HOSTS;
  if (FTP_HOST === undefined || OTHER_FTP_HOST === undefined) {
    throw new Error(`need two ftp-serving hosts on ${ESSID}`);
  }
  const FTP_MACHINE_ID = machineIdForLanHost(FTP_HOST, ESSID);
  const OTHER_MACHINE_ID = machineIdForLanHost(OTHER_FTP_HOST, ESSID);
  const TARGET_IDS = new Set([FTP_MACHINE_ID, OTHER_MACHINE_ID]);
  // Somebody else's address, and the port they published their ftp door on.
  const THEIR_PUBLIC_IP = '87.0.113.7';
  const FORWARDED_PORT = 2121;

  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  /** A file that exists only on the named box, so a listing holding it names the
   *  machine it came from. */
  const dropFile = (name: string): readonly Patch[] => [
    {
      path: `/etc/${name}`,
      content: 'left behind\n',
      owner: 'root',
      permissions: { read: ['root', 'user', 'guest'], write: ['root'], execute: [] },
    },
  ];

  type RemoteJournal = (machineId: string) => Promise<readonly Patch[]>;

  const journalPerTarget: RemoteJournal = async (machineId) =>
    machineId === FTP_MACHINE_ID ? dropFile('remote-drop.txt') : dropFile('other-drop.txt');

  /** Boot online with the ftp client already installed. `remoteJournal` is what either
   *  TARGET holds beyond what it was generated with, which the server replays into the
   *  tree it serves; the player's own box always gets the client. */
  const bootOnline = async (remoteJournal: RemoteJournal = journalPerTarget) => {
    vi.resetModules();
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    };
    storage.setItem(CONNECTED_ESSID_KEY, ESSID);
    lanLeaseCacheIn(storage).remember(ESSID, `${LAN.subnet}.77`);
    vi.stubGlobal('localStorage', storage);

    const sent: Record<string, unknown>[] = [];
    const landedOnTarget = new Map<string, Patch[]>();
    const rows = openRows();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { body?: string }) => {
        const fields = JSON.parse(JSON.parse(init?.body ?? '{}').payload) as Record<
          string,
          unknown
        >;
        sent.push(fields);
        rows.observe(fields);
        if (fields.action === 'listSessions') {
          return { ok: true, status: 200, json: async () => rows.listed() };
        }
        if (fields.action === 'authCreateSession') {
          return { ok: true, status: 200, json: async () => ({ ok: true, userType: 'guest' }) };
        }
        // A stranger's address answers only from the server: the forward table lives on
        // THEIR gateway, so nothing about it is derivable on this box.
        if (fields.action === 'resolvePublicScan') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ found: true, ports: [{ port: FORWARDED_PORT, service: 'ftp' }] }),
          };
        }
        if (fields.action === 'authCreateSessionPublic') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, userType: 'guest', machine_id: FTP_MACHINE_ID, essid: ESSID }),
          };
        }
        // A write aimed at a TARGET is kept, the way the server keeps it: a read
        // after it must answer with it, or nothing here could tell a client that
        // re-pulls from one that reports a transfer and shows the box unchanged.
        if (fields.action === 'upsertPatch' && TARGET_IDS.has(String(fields.machine_id))) {
          const machineId = String(fields.machine_id);
          landedOnTarget.set(machineId, [
            ...(landedOnTarget.get(machineId) ?? []),
            {
              path: String(fields.path),
              content: String(fields.content),
              owner: 'guest',
              permissions: defaultFilePermissions('guest'),
            },
          ]);
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        // A TARGET is served by the only party that may read its journal: the seeded
        // box with that journal replayed over it. It is a different machine's tree, so
        // a listing proving it came back cannot have been computed from the box the
        // player is standing on.
        if (
          fields.action === 'resolveCrossPlayerFs' &&
          TARGET_IDS.has(String(fields.machine_id))
        ) {
          const machineId = String(fields.machine_id);
          const journal = [
            ...(await remoteJournal(machineId)),
            ...(landedOnTarget.get(machineId) ?? []),
          ];
          const host = machineId === FTP_MACHINE_ID ? FTP_HOST : OTHER_FTP_HOST;
          const tree = serializeTree(applyPatches(buildRemoteHostFs(ESSID, host), journal));
          return { ok: true, status: 200, json: async () => ({ ok: true, tree }) };
        }
        // The rows behind a TARGET go to nobody: neither box is anybody's own.
        if (fields.action === 'listPatches' && TARGET_IDS.has(String(fields.machine_id))) {
          return { ok: false, status: 403, json: async () => ({ error: 'permission_denied' }) };
        }
        // The ftp CLIENT is apt-gated, so the box has to already carry it — the
        // player would have run `apt install ftp` before ever reaching this door.
        return {
          ok: true,
          status: 200,
          json: async () => ({
            patches: [
              {
                path: '/usr/bin/ftp',
                content: binaryStub('ftp'),
                owner: 'root',
                // World-executable, the way `apt install` stamps a tool: a binary only
                // root could run would be no use to the player who installed it.
                permissions: {
                  read: ['root', 'user', 'guest'],
                  write: ['root'],
                  execute: ['root', 'user', 'guest'],
                },
              },
            ],
          }),
        };
      }),
    );

    const state = await import('./state.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    await vi.waitFor(() => expect(state.promptHost()).toBe('box'));
    // The boot journal fetch is in flight; the ftp client only exists once it lands.
    await vi.waitFor(async () => {
      state.setInput('ls /usr/bin');
      await state.runInput();
      // Any line, not the last one: `/usr/bin` holds other tools that sort after
      // `ftp`, and which entry lands last is not what this is waiting for.
      expect(state.scrollback().some((line) => line.content.includes('ftp'))).toBe(true);
    });

    return { state, sent, rows };
  };

  /** Log into a host by actually typing the command and answering both prompts —
   *  the shipped path, not a poked signal. */
  const typeFtpLogin = async (
    state: typeof import('./state.js'),
    ip: string,
    account = 'guest',
  ): Promise<void> => {
    state.setInput(`ftp ${ip}`);
    const run = state.runInput();
    // Name, then password — answered the way the player answers them.
    await vi.waitFor(() => expect(state.pendingPrompt()).toBeDefined());
    state.setInput(account);
    state.submitPrompt();
    await vi.waitFor(() => expect(state.pendingPrompt()).toBeDefined());
    state.setInput('hunter2');
    state.submitPrompt();
    await run;
    await settle();
  };

  const loginOverFtp = async () => {
    const booted = await bootOnline();
    await typeFtpLogin(booted.state, FTP_HOST.ip);
    return booted;
  };

  const lastLine = (state: typeof import('./state.js')): string =>
    state.scrollback().at(-1)?.content ?? '';

  it('starts an anonymous session in the public directory, not a home nobody has', async () => {
    const { state } = await bootOnline();
    await typeFtpLogin(state, FTP_HOST.ip, 'anonymous');

    state.setInput('pwd');
    await state.runInput();

    expect(lastLine(state)).toBe('257 "/srv/ftp" is the current directory.');
  });

  it('lands at ftp> on a good credential, refuses shell commands there, and quits back', async () => {
    const { state, sent } = await loginOverFtp();

    expect(state.inFtpSession()).toBe(true);
    // The server was asked for an ftp-kind row, not a hop.
    expect(sent.find((payload) => payload.action === 'authCreateSession')).toMatchObject({
      kind: 'ftp',
      username: 'guest',
    });

    state.setInput('cat /etc/passwd');
    await state.runInput();
    expect(lastLine(state)).toContain('?Invalid command');

    state.setInput('quit');
    await state.runInput();

    expect(lastLine(state)).toContain('221 Goodbye');
    expect(state.inFtpSession()).toBe(false);
    // The player closed it themselves, so the row is an exit — not an abandonment.
    await vi.waitFor(() =>
      expect(sent.find((payload) => payload.action === 'endSession')).toEqual(
        expect.objectContaining({ reason: 'user_exit' }),
      ),
    );
  });

  it('scrolls an ftp command back under the ftp prompt, not the shell one', async () => {
    const { state } = await loginOverFtp();

    const before = state.scrollback().length;
    state.setInput('pwd');
    await state.runInput();

    // Whole line, not just its text: `kind` is what renders it as a prompt rather
    // than as ordinary output, so a sub-shell echo has to arrive looking like one.
    expect(state.scrollback()[before]).toEqual({
      kind: 'prompt',
      content: `${state.FTP_PROMPT}pwd`,
    });
  });

  it('leaves the shell exactly where it was — the ftp session is beside it, not above it', async () => {
    const { state } = await loginOverFtp();

    // Even while the ftp session is HELD, the shell underneath is the player's own
    // box at their own tier — an `ssh` login would have moved all three.
    expect(state.promptHost()).toBe('box');
    expect(state.promptUsername()).toBe('tester');
    expect(state.cwd()).toBe('/home/tester');

    state.setInput('quit');
    await state.runInput();
    state.setInput('pwd');
    await state.runInput();

    expect(state.promptHost()).toBe('box');
    expect(lastLine(state)).toBe('/home/tester');
  });

  it('shows the target box to ls and the player’s own to lls, from the one prompt', async () => {
    const { state } = await loginOverFtp();

    state.setInput('ls /etc');
    await state.runInput();
    const remoteEtc = state.scrollback().map((line) => line.content);
    state.setInput('lls /etc');
    await state.runInput();
    const originEtc = state
      .scrollback()
      .map((line) => line.content)
      .slice(remoteEtc.length);

    // The drop file lives ONLY on the target, so a listing holding it was fetched
    // from the target — not computed from the box the player is on.
    expect(remoteEtc).toContain('remote-drop.txt');
    expect(originEtc).not.toContain('remote-drop.txt');
  });

  it('lists the tree the login was served without asking the server again', async () => {
    // The tree arrives once, at the login, and again after a write that landed. A
    // change that sent EVERY ftp read to the server would alter no output at all, which
    // is why this prices the line instead of reading it. The one request a line does
    // cost is asking whether the session is still open.
    const { state, sent } = await loginOverFtp();

    const spentBefore = sent.length;
    state.setInput('ls /etc');
    await state.runInput();
    await settle();

    expect(sent.slice(spentBefore).map((payload) => payload.action)).toEqual(['listSessions']);
  });

  it('tells the player the server closed the session, and hands back the shell', async () => {
    const { state, rows } = await loginOverFtp();
    // The server ends the row on its own — the player's box left its network.
    const [ftpRow] = rows.ids();
    if (ftpRow === undefined) throw new Error('the login opened no row');
    rows.close(ftpRow);

    state.setInput('ls /etc');
    await state.runInput();

    expect(lastLine(state)).toBe('421 Service not available, remote server has closed connection.');
    expect(state.inFtpSession()).toBe(false);
    expect(state.promptHost()).toBe('box');
    // The listing never ran: nothing of the target reached the screen.
    expect(state.scrollback().some((line) => line.content.includes('remote-drop.txt'))).toBe(false);
    // The prompt is the shell's again, so the next line runs there.
    state.setInput('pwd');
    await state.runInput();
    expect(lastLine(state)).toBe('/home/tester');
  });

  it('starts the remote at the account’s home while the shell keeps its own directory', async () => {
    const { state } = await loginOverFtp();

    state.setInput('pwd');
    await state.runInput();
    expect(lastLine(state)).toContain('/home/guest');

    state.setInput('lpwd');
    await state.runInput();
    expect(lastLine(state)).toContain('/home/tester');

    // Moving on the remote leaves the shell where it stands — `quit` proves it by
    // handing back a cwd the ftp session never touched.
    state.setInput('cd /etc');
    await state.runInput();
    state.setInput('pwd');
    await state.runInput();
    expect(lastLine(state)).toContain('/etc');

    state.setInput('quit');
    await state.runInput();
    state.setInput('pwd');
    await state.runInput();

    expect(lastLine(state)).toBe('/home/tester');
  });

  it('takes a file off the target onto the player’s own box, and tells the target it went', async () => {
    const { state, sent } = await loginOverFtp();

    state.setInput('get /etc/remote-drop.txt');
    await state.runInput();
    await settle();

    expect(lastLine(state)).toContain('12 bytes received.');
    // The file lands on the box the player is STANDING on, at the directory their
    // shell is in — through the same write seam a `>` redirect uses.
    expect(sent.find((payload) => payload.action === 'upsertPatch')).toMatchObject({
      path: '/home/tester/remote-drop.txt',
      content: 'left behind\n',
    });
    // And the target hears what left it. The `ftp>` command names only the file, so the
    // target box and the direction are supplied HERE — this is the only place that
    // wiring can be proved. The address is no longer among them: the server derives it
    // from where the caller stands rather than any field the client sends.
    const transfer = sent.find((payload) => payload.action === 'recordFtpTransfer');
    expect(transfer).toMatchObject({
      direction: 'download',
      machine_id: FTP_MACHINE_ID,
      path: '/etc/remote-drop.txt',
      bytes: 12,
    });
    expect(transfer).not.toHaveProperty('source_ip');
  });

  it('leaves a file on the target, addressed to the TARGET rather than the box it came from', async () => {
    const { state, sent } = await loginOverFtp();

    // A defacement: the player's own page, written over the one the target serves.
    state.setInput('put /var/www/html/index.html /var/www/html/index.html');
    await state.runInput();
    await settle();

    expect(lastLine(state)).toContain('bytes sent.');
    // The one thing only this layer can prove: the write is aimed at the TARGET's
    // machine id and stamped with the account the credential bought, not the player's
    // own. Same action, same endpoint, same gate an `ssh` session's write reaches —
    // the door is not a parameter of it.
    const upload = sent.find(
      (payload) => payload.action === 'upsertPatch' && payload.path === '/var/www/html/index.html',
    );
    expect(upload).toMatchObject({ machine_id: FTP_MACHINE_ID, owner: 'guest' });
    const transfer = sent.find((payload) => payload.action === 'recordFtpTransfer');
    expect(transfer).toMatchObject({
      direction: 'upload',
      machine_id: FTP_MACHINE_ID,
      path: '/var/www/html/index.html',
    });
    expect(transfer).not.toHaveProperty('source_ip');
  });

  /** The same door on somebody else's address: the player names the forwarded port and
   *  the account, so only the password is asked for. */
  const typeCrossNetworkLogin = async (state: typeof import('./state.js')): Promise<void> => {
    state.setInput(`ftp -p ${FORWARDED_PORT} ${THEIR_PUBLIC_IP} guest`);
    const run = state.runInput();
    await vi.waitFor(() => expect(state.pendingPrompt()).toBeDefined());
    state.setInput('hunter2');
    state.submitPrompt();
    await run;
    await settle();
  };

  /** The machine id of the box the player is standing on, taken from a journal read
   *  that is not aimed at either target — the id the client actually uses for itself. */
  const ownBoxIn = (sent: readonly Record<string, unknown>[]): unknown =>
    sent.find(
      (payload) =>
        typeof payload.machine_id === 'string' && !TARGET_IDS.has(String(payload.machine_id)),
    )?.machine_id;

  it('reaches a stranger door across the network and holds the session on the box behind the forward', async () => {
    const { state, sent } = await bootOnline();

    await typeCrossNetworkLogin(state);

    expect(state.inFtpSession()).toBe(true);
    const login = sent.find((payload) => payload.action === 'authCreateSessionPublic');
    expect(login).toMatchObject({
      kind: 'ftp',
      target: THEIR_PUBLIC_IP,
      port: FORWARDED_PORT,
      username: 'guest',
      // The vantage. Without it the server can only derive the address the player
      // OWNS, which stops being true the moment they attack from somebody else's box.
      caller_machine_id: ownBoxIn(sent),
    });
    // The session is held on the machine the SERVER named behind the forward, and the
    // shell underneath never moved — the same parallel session the LAN door opens.
    expect(state.promptHost()).toBe('box');
  });

  it('names the box a cross-network transfer was run from, alongside the box it moved on', async () => {
    const { state, sent } = await bootOnline();
    await typeCrossNetworkLogin(state);

    state.setInput('get /etc/remote-drop.txt');
    await state.runInput();
    await settle();

    expect(lastLine(state)).toContain('12 bytes received.');
    // Two machines named in one record: whose log it lands in, and where the visitor
    // was standing. The second is what the defender's line is addressed FROM, and the
    // command layer cannot supply it — only here.
    expect(sent.find((payload) => payload.action === 'recordFtpTransfer')).toMatchObject({
      direction: 'download',
      machine_id: FTP_MACHINE_ID,
      caller_machine_id: ownBoxIn(sent),
    });
  });

  it('shows the file it just left, without the player having to leave and come back', async () => {
    const { state } = await loginOverFtp();

    state.setInput('ls /tmp');
    await state.runInput();
    expect(lastLine(state)).not.toContain('dropped.html');

    state.setInput('put /var/www/html/index.html /tmp/dropped.html');
    await state.runInput();
    await settle();

    state.setInput('ls /tmp');
    await state.runInput();

    // The TARGET's tree is re-pulled after a landed write, not the shell's — the
    // two machines are read apart, and a `put` changes the far one. Without the
    // re-pull the player is told the bytes went and shown a box that never received
    // them.
    expect(lastLine(state)).toContain('dropped.html');
  });

  it('never lets a slow answer for a box already left land on the box now open', async () => {
    // The first target's tree is held mid-flight while the player quits and opens
    // a second door. When it finally answers it belongs to nobody — and it must not
    // be shown as the second box's contents, which is a stranger's files under
    // another stranger's name.
    let releaseFirst: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const { state } = await bootOnline(async (machineId) => {
      if (machineId === FTP_MACHINE_ID) {
        await held;
        return dropFile('remote-drop.txt');
      }
      return dropFile('other-drop.txt');
    });

    await typeFtpLogin(state, FTP_HOST.ip);
    state.setInput('quit');
    await state.runInput();
    await typeFtpLogin(state, OTHER_FTP_HOST.ip);

    releaseFirst?.();
    await settle();

    state.setInput('ls /etc');
    await state.runInput();
    const listing = state.scrollback().map((line) => line.content);

    expect(listing).toContain('other-drop.txt');
    expect(listing).not.toContain('remote-drop.txt');
  });

  it('takes a tree arriving after the player has gone as nothing to do', async () => {
    // Same held answer, but nobody has opened another door when it lands: there is
    // no session to compare it against. Quietly dropping it is the whole job — the
    // fetch is fire-and-forget, so anything thrown here surfaces as an unhandled
    // rejection nobody is left to catch.
    let releaseFirst: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const { state } = await bootOnline(async (machineId) => {
      if (machineId === FTP_MACHINE_ID) {
        await held;
        return dropFile('remote-drop.txt');
      }
      return dropFile('other-drop.txt');
    });

    await typeFtpLogin(state, FTP_HOST.ip);
    state.setInput('quit');
    await state.runInput();

    releaseFirst?.();
    await settle();

    // The shell the player was handed back is still theirs, and still works.
    state.setInput('pwd');
    await state.runInput();
    expect(lastLine(state)).toBe('/home/tester');
  });
});

/**
 * The same door, on a box that is NOT on the player's own LAN. `ftpRoot` decides which
 * filesystem the `ftp>` prompt reads, and the tree of any box that is not the player's
 * own comes from the server, exactly as a shell's does. Getting it wrong has one failure
 * and it is not cosmetic: answering with the intruder's OWN base makes `ls` list the box
 * they are standing on while `get` hands back their own bytes and the target's log
 * records a file as having left.
 *
 * Here the box belongs to another network entirely, so nothing about it could be
 * computed from the network the player is connected to.
 */
describe('an ftp session on a box across the network', () => {
  afterEach(() => vi.unstubAllGlobals());

  // The intruder's own LAN, and the OTHER network whose public address they reach.
  const ESSID = 'ferro-cafe';
  const LAN = generateHomeLan(ESSID);
  const THEIR_ESSID = 'ground-zero-coffee';
  const THEIR_PUBLIC_IP = '87.0.113.41';
  const FORWARDED_PORT = 2121;

  /** A box on that other network running an ftp door. Its own `vsftpd.pid` is the
   *  discriminator: no journal put it there and the intruder's box has nothing like it,
   *  so "whose filesystem is this" becomes a question with an answer. */
  const THEIR_HOST = generateHomeLan(THEIR_ESSID).hosts.find(
    (host) =>
      host.kind === 'machine' &&
      readOpenPorts(buildRemoteHostFs(THEIR_ESSID, host)).some((open) => open.service === 'ftp'),
  );
  if (THEIR_HOST === undefined) throw new Error(`no ftp-serving host generated on ${THEIR_ESSID}`);
  const THEIR_BOX = machineIdForLanHost(THEIR_HOST, THEIR_ESSID);

  /** A door on the player's OWN LAN, served like any other. What it is for: giving a
   *  late answer about the foreign box somewhere wrong to land. */
  const HOME_HOST = LAN.hosts.find(
    (host) =>
      host.kind === 'machine' &&
      readOpenPorts(buildRemoteHostFs(ESSID, host)).some((open) => open.service === 'ftp'),
  );
  if (HOME_HOST === undefined) throw new Error(`no ftp-serving host generated on ${ESSID}`);

  /** Something only the target's journal holds, so a listing carrying it was fetched
   *  rather than computed from the box the player is standing on. */
  const theirDrop: Patch = {
    path: '/etc/remote-drop.txt',
    content: 'left behind\n',
    owner: 'root',
    permissions: { read: ['root', 'user', 'guest'], write: ['root'], execute: [] },
  };

  /** ftp on the player's own box, stamped the way `apt install` leaves it. */
  const ownFtpClient = {
    path: '/usr/bin/ftp',
    content: binaryStub('ftp'),
    owner: 'root',
    permissions: {
      read: ['root', 'user', 'guest'],
      write: ['root'],
      execute: ['root', 'user', 'guest'],
    },
  };

  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  /** Boot associated with one LAN, then log into an ftp door published on ANOTHER
   *  network's public address — the reach the cross-player wire-check proves. Whatever
   *  the session writes to the target is kept and answered back, from the journal AND
   *  from the served tree, because the server composes the one from the other. */
  const loginAcrossTheNetwork = async ({ holdTheTree = false, refuseWrites = false } = {}) => {
    vi.resetModules();
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    };
    storage.setItem(CONNECTED_ESSID_KEY, ESSID);
    lanLeaseCacheIn(storage).remember(ESSID, `${LAN.subnet}.77`);
    vi.stubGlobal('localStorage', storage);

    const sent: Record<string, unknown>[] = [];
    const landedOnTarget: Patch[] = [];
    const theirJournal = (): readonly Patch[] => [theirDrop, ...landedOnTarget];
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    // A tree the test releases by hand, so the moment before the server answers can be
    // held open — and, once released, arrive LATE.
    const held: ((body: unknown) => void)[] = [];
    const rows = openRows();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { body?: string }) => {
        const fields = JSON.parse(JSON.parse(init?.body ?? '{}').payload) as Record<
          string,
          unknown
        >;
        sent.push(fields);
        rows.observe(fields);
        if (fields.action === 'listSessions') return json(rows.listed());
        // A stranger's forward table lives on THEIR gateway: nothing about it is
        // derivable on this box, so only the server can answer what the port serves.
        if (fields.action === 'resolvePublicScan') {
          return json({ found: true, ports: [{ port: FORWARDED_PORT, service: 'ftp' }] });
        }
        // The LAN door: this client already knows which box it is talking to, so the
        // server only says whether the credential opened it.
        if (fields.action === 'authCreateSession') return json({ ok: true, userType: 'guest' });
        if (fields.action === 'authCreateSessionPublic') {
          return json({ ok: true, username: 'guest', userType: 'guest', machine_id: THEIR_BOX, essid: THEIR_ESSID });
        }
        // The stranger's box, materialized by the only party that can: seeded base with
        // the journal replayed over it, which is what the endpoint actually returns.
        // The door at home answers at once, with its own box.
        if (fields.action === 'resolveCrossPlayerFs' && fields.machine_id !== THEIR_BOX) {
          return json({ ok: true, tree: serializeTree(buildRemoteHostFs(ESSID, HOME_HOST)) });
        }
        if (fields.action === 'resolveCrossPlayerFs') {
          // A tree that never lands is what the player sees for the first moment of
          // every login, so it is a state the prompt has to have an answer for — not
          // an error case.
          if (holdTheTree) {
            return new Promise((resolve) => {
              held.push((body) => resolve(json(body)));
            });
          }
          return json({
            ok: true,
            tree: serializeTree(
              applyPatches(buildRemoteHostFs(THEIR_ESSID, THEIR_HOST), theirJournal()),
            ),
          });
        }
        if (fields.action === 'upsertPatch') {
          // A door the defender has since shut: the row the write rode on is gone, so
          // the box is unchanged and the client is told so.
          if (refuseWrites) {
            return { ok: false, status: 403, json: async () => ({ error: 'no_session' }) };
          }
          // Kept the way the server keeps it, so a read after a write can answer with
          // it: stamped with the tier the credential bought, which is what a new file
          // written through this door is owned by.
          if (fields.machine_id === THEIR_BOX) {
            landedOnTarget.push({
              path: String(fields.path),
              content: String(fields.content),
              owner: 'guest',
              permissions: defaultFilePermissions('guest'),
            });
          }
          return json({ ok: true });
        }
        if (fields.action !== 'listPatches') return json({});
        return json({ patches: fields.machine_id === THEIR_BOX ? theirJournal() : [ownFtpClient] });
      }),
    );

    const state = await import('./state.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    await vi.waitFor(() => expect(state.promptHost()).toBe('box'));
    // The boot journal fetch is in flight; the ftp client only exists once it lands.
    await vi.waitFor(async () => {
      state.setInput('ls /usr/bin');
      await state.runInput();
      expect(state.scrollback().some((line) => line.content.includes('ftp'))).toBe(true);
    });
    // The player names the forwarded port and the account, so only the password is asked.
    state.setInput(`ftp -p ${FORWARDED_PORT} ${THEIR_PUBLIC_IP} guest`);
    const run = state.runInput();
    await vi.waitFor(() => expect(state.pendingPrompt()).toBeDefined());
    state.setInput('hunter2');
    state.submitPrompt();
    await run;
    await settle();
    return {
      state,
      sent,
      /** Let a held answer arrive — whenever the test says, which may be long after the
       *  session that asked for it is gone. */
      releaseTheTree: async () => {
        held.forEach((resolve) =>
          resolve({
            ok: true,
            tree: serializeTree(
              applyPatches(buildRemoteHostFs(THEIR_ESSID, THEIR_HOST), theirJournal()),
            ),
          }),
        );
        await settle();
      },
      /** Log into a door on the player's OWN LAN, from the same boot. */
      loginAtHome: async () => {
        state.setInput(`ftp ${HOME_HOST.ip}`);
        const homeRun = state.runInput();
        await vi.waitFor(() => expect(state.pendingPrompt()).toBeDefined());
        state.setInput('guest');
        state.submitPrompt();
        await vi.waitFor(() => expect(state.pendingPrompt()).toBeDefined());
        state.setInput('hunter2');
        state.submitPrompt();
        await homeRun;
        await settle();
      },
    };
  };

  /** Type one line and hand back only what it printed. */
  const typeLine = async (state: typeof import('./state.js'), line: string): Promise<string> => {
    const before = state.scrollback().length;
    state.setInput(line);
    await state.runInput();
    await settle();
    return state
      .scrollback()
      .slice(before)
      .map((entry) => entry.content)
      .join('\n');
  };

  it('lists the box the login opened, not the intruder own filesystem', async () => {
    const { state } = await loginAcrossTheNetwork();

    expect(state.inFtpSession()).toBe(true);
    // The target's own daemon pidfile — seeded, journal-free, and absent from the box
    // the player is standing on. The drop file alone would prove nothing: it rides the
    // target's journal, which replays over ANY base.
    expect(await typeLine(state, 'ls /var/run')).toContain(SERVICE_CATALOG.ftp.pidfile);
    expect(await typeLine(state, 'ls /etc')).toContain('remote-drop.txt');
    // And the account only the intruder's own box has is not on the box they logged into.
    expect(await typeLine(state, 'ls /home')).not.toContain('tester');
  });

  it('leaves the shell underneath reading the player own box', async () => {
    // Two machines at once. A fix that pointed the SHELL's served tree at the ftp
    // target would pass the listing test above and quietly move the box the player is
    // standing on out from under them.
    const { state } = await loginAcrossTheNetwork();

    expect(await typeLine(state, 'lls /home')).toContain('tester');

    await typeLine(state, 'quit');
    expect(state.inFtpSession()).toBe(false);
    expect(state.promptHost()).toBe('box');
    expect(await typeLine(state, 'ls /home')).toContain('tester');
  });

  it('hands over the target bytes, off a path the intruder own box does not have', async () => {
    // `get` reads through the same tree the listing does, so a wrong tree does not just
    // mislead — it hands the player a copy of their own file while the target's log
    // records that one left. The pidfile is proof of origin: no journal put it there and
    // the intruder's box has no such file to confuse it with.
    const { state, sent } = await loginAcrossTheNetwork();

    const taken = await typeLine(state, `get /var/run/${SERVICE_CATALOG.ftp.pidfile}`);

    expect(taken).toContain('bytes received');
    const landed = sent.find(
      (payload) =>
        payload.action === 'upsertPatch' &&
        payload.path === `/home/tester/${SERVICE_CATALOG.ftp.pidfile}`,
    );
    expect(landed?.content).toContain(`${daemonName(SERVICE_CATALOG.ftp)}:port=`);
  });

  it('shows nothing while the target tree is in flight, never the intruder own box', async () => {
    // The moment before the server answers. Falling through to the local resolver here
    // would flash the intruder's own filesystem at the `ftp>` prompt — briefly, and
    // indistinguishably from the real thing.
    const { state } = await loginAcrossTheNetwork({ holdTheTree: true });

    expect(await typeLine(state, 'ls /home')).not.toContain('tester');
  });

  it('does not re-read the box when the write was refused', async () => {
    // A read costs a round trip on a foreign box, so it is worth only a write that
    // LANDED. Charging for a refused one changes nothing on screen — which is why this
    // prices the line rather than reading it.
    const { state, sent } = await loginAcrossTheNetwork({ refuseWrites: true });

    const spentBefore = sent.length;
    await typeLine(state, 'put /var/www/html/index.html /tmp/dropped.html');

    expect(sent.slice(spentBefore).map((payload) => payload.action)).not.toContain(
      'resolveCrossPlayerFs',
    );
  });

  it('drops an answer about a box the player has already left', async () => {
    // The tree is held UNTAGGED — one ftp session at a time, and entering one clears
    // it — so this guard is the whole of what stops a slow answer about the foreign box
    // from painting over a door opened since. Landing it on a box on the player's OWN
    // LAN is the case with somewhere wrong to go.
    const { state, releaseTheTree, loginAtHome } = await loginAcrossTheNetwork({
      holdTheTree: true,
    });

    await typeLine(state, 'quit');
    await loginAtHome();
    await releaseTheTree();

    expect(state.inFtpSession()).toBe(true);
    expect(await typeLine(state, 'ls /etc')).not.toContain('remote-drop.txt');
  });

  it('drops a late answer when the player has left the prompt entirely', async () => {
    // The same guard with nothing standing behind it: the player quit, so there is no
    // session for the answer to belong to. Asking one for its id is what breaks here.
    const { state, releaseTheTree } = await loginAcrossTheNetwork({ holdTheTree: true });

    await typeLine(state, 'quit');
    await releaseTheTree();

    expect(state.inFtpSession()).toBe(false);
    expect(await typeLine(state, 'ls /home')).toContain('tester');
  });

  it('shows a landed put to the next listing, across the network as on the LAN', async () => {
    // The half that took a test to find: once the prompt reads a SERVED
    // tree, re-pulling the target's JOURNAL after a write refreshes a source the tree is
    // no longer built from, and the file that just arrived never appears.
    const { state } = await loginAcrossTheNetwork();

    await typeLine(state, 'put /var/www/html/index.html /tmp/dropped.html');

    expect(await typeLine(state, 'ls /tmp')).toContain('dropped.html');
  });
});

/**
 * The `mysql>` prompt is the same shape as `ftp>` and arrives for a different
 * reason. An ftp session holds a server row; this holds only the credential,
 * because the door mints no row at all — so the sub-shell is the whole of what a
 * connection IS, and the refusal it owes is sharper: at `mysql>` an outer `cat`
 * would read the box the player is standing on, and this connection reaches no
 * filesystem whatsoever.
 */
describe('the mysql sub-shell', () => {
  afterEach(() => vi.unstubAllGlobals());

  // Not the ftp block's LAN: roughly one box in twelve runs a database, so the
  // network has to be chosen for having one rather than reused for convenience.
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

  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  /** Boot online with a LAN lease and the client already installed. `mysql` is
   *  apt-gated like the ftp client, so the box has to already carry it — the player
   *  would have run `apt install mysql` before ever reaching this door. */
  const bootOnline = async ({ opened = true, statementsFail = false } = {}) => {
    vi.resetModules();
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    };
    storage.setItem(CONNECTED_ESSID_KEY, ESSID);
    lanLeaseCacheIn(storage).remember(ESSID, `${LAN.subnet}.77`);
    vi.stubGlobal('localStorage', storage);

    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { body?: string }) => {
        const fields = JSON.parse(JSON.parse(init?.body ?? '{}').payload) as Record<
          string,
          unknown
        >;
        sent.push(fields);
        if (fields.action === 'listSessions') {
          return { ok: true, status: 200, json: async () => ({ sessions: [] }) };
        }
        if (fields.action === 'mysqlConnect') {
          // A 200 names the box the client greets with; a 401 names the address the
          // daemon saw, which is what the client renders the refusal from.
          return opened
            ? {
                ok: true,
                status: 200,
                json: async () => ({ ok: true, hostname: DATABASE_HOST.hostname }),
              }
            : {
                ok: false,
                status: 401,
                json: async () => ({ error: 'invalid_credentials', from: '192.168.1.50' }),
              };
        }
        // The statement door answers with RENDERED TEXT and nothing else -- the same
        // shape the real handler returns, so what the terminal prints here is what a
        // player would see rather than a fixture's idea of it.
        if (fields.action === 'mysqlStatement') {
          // Every non-200 is one condition to the prompt: the connection it stands
          // for is no longer there.
          if (statementsFail) return { ok: false, status: 404, json: async () => ({}) };
          const sql = String(fields['statement']);
          const answer = /^\s*SHOW\s+TABLES/i.test(sql)
            ? {
                output: ['+--------------+', '| Tables_in_db |', '+--------------+'],
                failed: false,
              }
            : {
                output: [
                  'ERROR: Unsupported SQL syntax. This MySQL instance supports basic queries only.',
                ],
                failed: true,
              };
          return { ok: true, status: 200, json: async () => answer };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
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
        };
      }),
    );

    const state = await import('./state.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    await vi.waitFor(() => expect(state.promptHost()).toBe('box'));
    // The boot journal fetch is in flight; the client only exists once it lands.
    await vi.waitFor(async () => {
      state.setInput('ls /usr/bin');
      await state.runInput();
      expect(state.scrollback().some((entry) => entry.content.includes('mysql'))).toBe(true);
    });
    return { state, sent };
  };

  /** Open a connection by actually typing the command and answering both prompts —
   *  the shipped path, not a poked signal. */
  /** The account typed at the prompt. Named because every statement re-sends it,
   *  and that is the claim rather than an implementation detail. */
  const MYSQL_USER = 'readonly';
  const MYSQL_PASSWORD = 'hunter2';

  const typeMysqlLogin = async (state: typeof import('./state.js')): Promise<void> => {
    state.setInput(`mysql ${DATABASE_HOST.ip}`);
    const run = state.runInput();
    await vi.waitFor(() => expect(state.pendingPrompt()).toBeDefined());
    state.setInput(MYSQL_USER);
    state.submitPrompt();
    await vi.waitFor(() => expect(state.pendingPrompt()).toBeDefined());
    state.setInput(MYSQL_PASSWORD);
    state.submitPrompt();
    await run;
    await settle();
  };

  const typeLine = async (state: typeof import('./state.js'), line: string): Promise<string> => {
    const before = state.scrollback().length;
    state.setInput(line);
    await state.runInput();
    return state
      .scrollback()
      .slice(before)
      .map((entry) => entry.content)
      .join('\n');
  };

  it('greets and lands at mysql> on a credential the database accepts', async () => {
    const { state, sent } = await bootOnline();

    await typeMysqlLogin(state);

    expect(state.inMysqlSession()).toBe(true);
    const printed = state
      .scrollback()
      .slice(-2)
      .map((entry) => entry.content);
    expect(printed).toEqual([
      `Connected to ${DATABASE_HOST.hostname}.`,
      'Welcome to the MySQL monitor. Type help for commands.',
    ]);
    // No row was asked for, at any tier. The other doors open one here; this one has
    // nothing to open, which is what leaves it with no filesystem access to leak.
    expect(sent.some((payload) => payload.action === 'authCreateSession')).toBe(false);
  });

  it('leaves the player at the shell when the database refuses', async () => {
    const { state } = await bootOnline({ opened: false });

    await typeMysqlLogin(state);

    expect(state.inMysqlSession()).toBe(false);
    expect(state.scrollback().at(-1)?.content).toContain('ERROR 1045 (28000)');
  });

  it('sends an outer shell command to the database instead of running it', async () => {
    const { state, sent } = await bootOnline();
    await typeMysqlLogin(state);

    const output = await typeLine(state, 'cat /etc/passwd');

    // The security boundary of the sub-shell: falling through to the registry would
    // read the machine the player is STANDING on while they believe they are
    // addressing the database. `alice` is in that file and must not appear.
    expect(output).not.toContain('tester:');
    expect(output).toContain('Unsupported SQL syntax');
    // And it went to the DATABASE, carrying the held credential -- the refusal is the
    // server's answer rather than a guess this client made on its behalf.
    const asked = sent.filter((payload) => payload.action === 'mysqlStatement');
    expect(asked.map((payload) => payload['statement'])).toEqual(['cat /etc/passwd']);
    expect(state.inMysqlSession()).toBe(true);
  });

  it('scrolls a statement back under the database prompt, not the shell one', async () => {
    const { state } = await bootOnline();
    await typeMysqlLogin(state);

    const before = state.scrollback().length;
    state.setInput('SHOW TABLES;');
    await state.runInput();

    // The live prompt already reads `mysql> `, so an echo carrying user@host:cwd
    // leaves the scrollback claiming the player typed at a box this connection
    // cannot reach at all — the two have to name the same place.
    expect(state.scrollback()[before]).toEqual({
      kind: 'prompt',
      content: `${state.MYSQL_PROMPT}SHOW TABLES;`,
    });
  });

  it('carries the held credential with every statement, having no session to name', async () => {
    const { state, sent } = await bootOnline();
    await typeMysqlLogin(state);

    await typeLine(state, 'SHOW TABLES');
    await typeLine(state, 'SELECT 1');

    // The credential-per-statement mechanism, visible: each statement re-sends the whole
    // credential, and no session row was ever minted to send instead.
    const asked = sent.filter((payload) => payload.action === 'mysqlStatement');
    expect(asked).toHaveLength(2);
    for (const payload of asked) {
      expect(payload['username']).toBe(MYSQL_USER);
      expect(payload['password']).toBe(MYSQL_PASSWORD);
    }
    expect(sent.some((payload) => payload.action === 'authCreateSession')).toBe(false);
  });

  it('closes the prompt when the box stops answering, and does not say Bye', async () => {
    const { state } = await bootOnline({ statementsFail: true });
    await typeMysqlLogin(state);

    const output = await typeLine(state, 'SHOW TABLES');

    // There is no session row to invalidate and no push channel, so the drop can only
    // be discovered by the next statement. An eviction is not a quit.
    expect(output).toContain('ERROR 2013 (HY000): Lost connection to MySQL server during query');
    expect(output).not.toContain('Bye');
    expect(state.inMysqlSession()).toBe(false);
  });

  it('hands back the same shell it never left', async () => {
    const { state } = await bootOnline();
    const before = { host: state.promptHost(), user: state.promptUsername(), cwd: state.cwd() };

    await typeMysqlLogin(state);

    // The connection is BESIDE the shell, not above it — an `ssh` login would have
    // moved all three, and the prompt reading `mysql>` is a swap, not a hop.
    expect(state.promptHost()).toBe(before.host);
    expect(state.promptUsername()).toBe(before.user);
    expect(state.cwd()).toBe(before.cwd);

    const output = await typeLine(state, 'quit');

    expect(output).toContain('Bye');
    expect(state.inMysqlSession()).toBe(false);
    expect(await typeLine(state, 'pwd')).toContain(before.cwd);
  });
});

/**
 * `nano <file>` returns a `mode_change`, which the terminal must turn into an
 * open editor (the `editorMode` signal) — `executeLine` previously DROPPED
 * `mode_change` results entirely. `saveEditor` then persists the buffer through
 * the same patch-write seam the `>` redirect uses, resolving `isNew` from the
 * live FS view (an absent target is a brand-new file). The full save→`cat`
 * round-trip needs the real server, so it lives in the agent-browser E2E; here
 * we stub `fetch` and assert the WRITE the save issues (path/content/is_new).
 */
describe('nano editor mode', () => {
  afterEach(() => vi.unstubAllGlobals());

  const startEditorGame = async (options: { readonly refuseWrites?: boolean } = {}) => {
    vi.resetModules();
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    });
    const requestBodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { body?: string }) => {
        if (init?.body !== undefined) requestBodies.push(init.body);
        // Only the WRITE is refused: the journal and session reads the editor
        // rides on still have to answer, or the game never reaches a buffer.
        const isWrite =
          init?.body !== undefined &&
          (JSON.parse(JSON.parse(init.body).payload) as { action?: string }).action ===
            'upsertPatch';
        if (options.refuseWrites === true && isWrite) {
          return { ok: false, status: 409, json: async () => ({ error: 'modified_since_open' }) };
        }
        return { ok: true, status: 200, json: async () => ({ patches: [], sessions: [] }) };
      }),
    );
    const state = await import('./state.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    // The last `upsertPatch` write the save issued, decoded from the signed
    // envelope (`{ payload: JSON.stringify({...fields, action, ...}) }`).
    const lastWrite = (): Record<string, unknown> | undefined =>
      requestBodies
        .map((body) => JSON.parse(JSON.parse(body).payload) as Record<string, unknown>)
        .filter((fields) => fields.action === 'upsertPatch')
        .at(-1);
    return { state, lastWrite };
  };

  it('opens the editor when `nano <file>` runs, carrying the file path + content', async () => {
    const { state } = await startEditorGame();
    expect(state.overlayMode()).toBeNull();

    state.setInput('nano /etc/passwd');
    await state.runInput();

    // The EDITOR opened, not merely some overlay — the terminal has more than one
    // full-screen app to hand the screen to.
    expect(state.overlayMode()).toMatchObject({ kind: 'nano', path: '/etc/passwd' });
    // The buffer is the file's real content (the seed passwd has a root row).
    expect(overlayContent(state.overlayMode())).toContain('root:');
  });

  it('leaves the editor closed for a non-editor command', async () => {
    const { state } = await startEditorGame();

    state.setInput('pwd');
    await state.runInput();

    expect(state.overlayMode()).toBeNull();
  });

  it('saveEditor overwrites an existing file with isNew unset (preserves the row flag)', async () => {
    const { state, lastWrite } = await startEditorGame();
    state.setInput('nano /etc/passwd');
    await state.runInput();

    await state.saveEditor('root:x:0:0::/root:/bin/sh\n');

    const write = lastWrite();
    expect(write?.path).toBe('/etc/passwd');
    expect(write?.content).toBe('root:x:0:0::/root:/bin/sh\n');
    expect('is_new' in (write ?? {})).toBe(false);
  });

  it('saveEditor creates a not-yet-existing file with is_new=true', async () => {
    const { state, lastWrite } = await startEditorGame();
    state.setInput('nano /tmp/fresh.txt');
    await state.runInput();

    await state.saveEditor('hello world');

    const write = lastWrite();
    expect(write?.path).toBe('/tmp/fresh.txt');
    expect(write?.content).toBe('hello world');
    expect(write?.is_new).toBe(true);
  });

  it('saveEditor names the content the editor opened with, so an unseen write can be refused', async () => {
    const { state, lastWrite } = await startEditorGame();
    state.setInput('nano /etc/passwd');
    await state.runInput();
    const opened = overlayContent(state.overlayMode()) ?? '';

    await state.saveEditor('root:x:0:0::/root:/bin/sh\n');

    // The base is what was OPENED, never the buffer being written — the server
    // compares it against what the machine holds to decide whether this save
    // would destroy somebody else's edit.
    expect(lastWrite()?.base_hash).toBe(contentHash(opened));
    expect(opened).not.toBe('root:x:0:0::/root:/bin/sh\n');
  });

  it('advances the base once a save lands, so a second write-out is not refused as stale', async () => {
    // Ctrl-O keeps the editor open. Without this, the second save would still
    // claim the pre-save content as its base and the server would reject it
    // against the row the first save had just written.
    const { state, lastWrite } = await startEditorGame();
    state.setInput('nano /etc/passwd');
    await state.runInput();

    await state.saveEditor('first pass\n');
    await state.saveEditor('second pass\n');

    expect(lastWrite()?.base_hash).toBe(contentHash('first pass\n'));
  });

  it('does not reopen the editor when a write-out lands after the player left it', async () => {
    // Ctrl-O then Ctrl-X in quick succession: the write is still out when the
    // editor closes, and its answer must not bring the editor back.
    const { state } = await startEditorGame();
    state.setInput('nano /tmp/fresh.txt');
    await state.runInput();

    const saving = state.saveEditor('written on the way out');
    state.closeOverlay();
    await saving;

    expect(state.overlayMode()).toBeNull();
  });

  it('leaves another file the player opened alone when a late write-out lands', async () => {
    const { state } = await startEditorGame();
    state.setInput('nano /tmp/fresh.txt');
    await state.runInput();

    const saving = state.saveEditor('written on the way out');
    state.closeOverlay();
    state.setInput('nano /tmp/other.txt');
    await state.runInput();
    await saving;

    expect(state.overlayMode()).toMatchObject({ kind: 'nano', path: '/tmp/other.txt' });
  });

  it('leaves the base alone when a save is refused, since nothing was written', async () => {
    // A refused save changed nothing on the machine, so the next attempt must
    // still be judged against what the player was actually shown — advancing to
    // an unwritten buffer would claim a version the machine never held.
    const { state, lastWrite } = await startEditorGame({ refuseWrites: true });
    state.setInput('nano /etc/passwd');
    await state.runInput();
    const opened = overlayContent(state.overlayMode()) ?? '';

    await state.saveEditor('first attempt\n');
    await state.saveEditor('second attempt\n');

    expect(lastWrite()?.base_hash).toBe(contentHash(opened));
  });

  it('refuses a save when no editor is open, rather than throwing', async () => {
    // `saveEditor` is exported, so it is reachable with no buffer behind it — a
    // stale keystroke arriving after the editor closed, say. It reports a lost
    // session and writes nothing.
    const { state, lastWrite } = await startEditorGame();

    const result = await state.saveEditor('content with nowhere to go\n');

    expect(result).toEqual({ ok: false, error: 'no_session' });
    expect(lastWrite()).toBeUndefined();
  });

  it('sends no base at all when the player forces the overwrite', async () => {
    // Forcing is not "name a different base" — it is naming NONE, which is the
    // unconditional write the server already accepts for `>` and `touch`. A
    // base of '' would be a base like any other, compared and refused.
    const { state, lastWrite } = await startEditorGame({ refuseWrites: true });
    state.setInput('nano /etc/passwd');
    await state.runInput();

    await state.saveEditor('clobbered\n', { overwriteUnseen: true });

    expect('base_hash' in (lastWrite() ?? {})).toBe(false);
    expect(lastWrite()?.content).toBe('clobbered\n');
  });
});

/**
 * A command can ask the terminal to hand the screen to a full-screen app. `nano`
 * was the first; the browser is the second, and it proves the terminal opens the
 * app the command NAMED rather than the only one it used to know about.
 */
describe('full-screen apps a command opens', () => {
  afterEach(() => vi.unstubAllGlobals());

  const ESSID = 'BEAN-THERE-WIFI';

  /** An installed binary, delivered the way apt really delivers one: as a patch
   *  on the player's own journal. */
  const INSTALLED_LYNX = {
    path: '/usr/bin/lynx',
    content: '',
    owner: 'root',
    permissions: { read: ['root', 'user', 'guest'], write: ['root'], execute: ['root', 'user'] },
  };

  /** A generated host on the player's own LAN that serves the web, and the port
   *  it listens on — a real target rather than an assumed one. */
  const webHostOnLan = () => {
    for (const host of generateHomeLan(ESSID).hosts) {
      if (host.kind !== 'machine') continue;
      const web = readOpenPorts(buildRemoteHostFs(ESSID, host)).find(
        (entry) => entry.service === 'http',
      );
      if (web !== undefined) return { host, port: web.port };
    }
    throw new Error('expected a generated web host on the LAN');
  };

  /** An address on the player's own subnet that no generated host occupies. */
  const unoccupiedIp = (): string => {
    const lan = generateHomeLan(ESSID);
    const taken = new Set(lan.hosts.map((host) => host.ip));
    const free = Array.from({ length: 253 }, (_unused, index) => `${lan.subnet}.${index + 2}`).find(
      (ip) => !taken.has(ip),
    );
    if (free === undefined) throw new Error('expected a free address on the subnet');
    return free;
  };

  /** An online player with `lynx` installed — online by the persisted-connection
   *  route, so the test costs a rehydrate rather than a full crack journey.
   *  Coming back online needs BOTH halves the game persists: the ESSID, and the
   *  address that network leased. */
  const startBrowsingGame = async (options?: {
    readonly published?: readonly object[];
    /** What another player's public IP answers when this one asks it for a page,
     *  given the signed request as sent. Absent means nothing out there answers. */
    readonly across?: (request: string) => PublicFetchResult;
    /** What a fellow occupant's box answers when this one asks the server for a page
     *  off it. Absent means nobody else is on the WiFi. */
    readonly neighbour?: (request: string) => OccupantFetchResult;
    /** What a fellow occupant's box answers when this one asks the server to sweep it. */
    readonly neighbourSwept?: (request: string) => OccupantSweepResult;
  }) => {
    vi.resetModules();
    const store = new Map<string, string>([[CONNECTED_ESSID_KEY, ESSID]]);
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    };
    lanLeaseCacheIn(storage).remember(ESSID, unoccupiedIp());
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_endpoint: unknown, init?: { readonly body?: string }) => {
        // The action rides inside the signed envelope's payload, which is itself a
        // JSON string — so its quotes are escaped and only the bare name survives a
        // substring match. No other action shares it.
        if ((init?.body ?? '').includes('resolveHttpFetch')) {
          const answered = options?.across?.(init?.body ?? '') ?? {
            ok: false as const,
            error: 'host_unreachable' as const,
          };
          return answered.ok
            ? {
                ok: true,
                status: 200,
                json: async () => ({
                  ok: true,
                  content: answered.content,
                  server: answered.server,
                  ...(answered.left === undefined ? {} : { left: answered.left }),
                }),
              }
            : { ok: false, status: 502, json: async () => answered };
        }
        if ((init?.body ?? '').includes('resolveOccupantFetch')) {
          const answered = options?.neighbour?.(init?.body ?? '') ?? {
            ok: false as const,
            error: 'host_unreachable' as const,
          };
          return answered.ok
            ? { ok: true, status: 200, json: async () => ({ ok: true, content: answered.content, server: answered.server }) }
            : { ok: false, status: 404, json: async () => answered };
        }
        if ((init?.body ?? '').includes('resolveOccupantSweep')) {
          const answered = options?.neighbourSwept?.(init?.body ?? '') ?? {
            ok: false as const,
            error: 'host_unreachable' as const,
          };
          return answered.ok
            ? { ok: true, status: 200, json: async () => answered }
            : { ok: false, status: 404, json: async () => ({ error: answered.error }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            patches: [INSTALLED_LYNX, ...(options?.published ?? [])],
            sessions: [],
          }),
        };
      }),
    );
    const state = await import('./state.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    // The installed binary arrives with the journal, which `startGame` fetches in
    // the background — so the tool is genuinely absent for the first few ticks.
    // One macrotask boundary lands after the WHOLE fetch chain here (every promise
    // in it is already resolved, and nothing waits on a timer or real I/O), which
    // is why this is an ordering guarantee rather than a sleep.
    await new Promise((resolve) => setTimeout(resolve, 0));
    return state;
  };

  it('opens the browser on the page `lynx <url>` fetched', async () => {
    // A generated host on the LAN is served by the server, off the box as it stands.
    const state = await startBrowsingGame({
      neighbour: () => ({ ok: true, content: '<h1>served</h1>', server: 'nginx' }),
    });
    const { host, port } = webHostOnLan();
    const url = `http://${host.ip}:${port}/index.html`;

    state.setInput(`lynx ${url}`);
    await state.runInput();

    expect(state.overlayMode()).toMatchObject({ kind: 'lynx', url, content: '<h1>served</h1>' });
  });

  it('leaves the screen alone when the page never came back', async () => {
    const state = await startBrowsingGame({
      neighbour: () => ({ ok: false, error: 'not_found' }),
    });
    const { host, port } = webHostOnLan();

    state.setInput(`lynx http://${host.ip}:${port}/nothing-here`);
    await state.runInput();

    // A browser that opened on a 404 would have nothing to show, so the refusal
    // belongs in the terminal — where the scrollback now carries it.
    expect(state.overlayMode()).toBeNull();
  });

  /** A player's own box, publishing a two-page site. Generated hosts render
   *  linkless by design, so a site with a link in it is one the player wrote. */
  const OWN_SITE = [
    {
      path: '/var/run/nginx.pid',
      content: formatPidfileContent(SERVICE_CATALOG.http, HTTP_DEFAULT_PORT),
      owner: 'root',
    },
    {
      path: '/var/www/html/index.html',
      content: '<h1>mine</h1><p><a href="/notes.html">the notes</a></p>',
      owner: 'root',
    },
    { path: '/var/www/html/notes.html', content: '<h1>notes</h1>', owner: 'root' },
  ];

  const openBrowserOnOwnSite = async () => {
    const state = await startBrowsingGame({ published: OWN_SITE });
    state.setInput('lynx http://localhost/');
    await state.runInput();
    expect(state.overlayMode()).toMatchObject({ kind: 'lynx', url: 'http://localhost/' });
    return state;
  };

  it('follows a link to the next page the box publishes', async () => {
    const state = await openBrowserOnOwnSite();

    const outcome = await state.followLink('http://localhost/notes.html');

    expect(outcome).toEqual({ ok: true });
    expect(state.overlayMode()).toMatchObject({
      kind: 'lynx',
      url: 'http://localhost/notes.html',
      content: '<h1>notes</h1>',
    });
  });

  // The browser is already open by the time a link is followed, so a path the box
  // does not publish is a page to render rather than a reason to close.
  it('shows a link to a path the box does not publish as a page, not as a dead end', async () => {
    const state = await openBrowserOnOwnSite();

    const outcome = await state.followLink('http://localhost/missing.html');

    expect(outcome).toEqual({ ok: true });
    expect(state.overlayMode()).toMatchObject({ url: 'http://localhost/missing.html' });
    expect(overlayContent(state.overlayMode())).toContain('404');
  });

  /** A free address that is NOT the player's own: `unoccupiedIp` is the one this
   *  game leases them, so reaching for it again would target the box they are
   *  browsing rather than an empty stretch of the subnet. */
  const unleasedIp = (): string => {
    const lan = generateHomeLan(ESSID);
    const taken = new Set([...lan.hosts.map((host) => host.ip), unoccupiedIp()]);
    const free = Array.from({ length: 253 }, (_unused, index) => `${lan.subnet}.${index + 2}`).find(
      (ip) => !taken.has(ip),
    );
    if (free === undefined) throw new Error('expected a second free address on the subnet');
    return free;
  };

  it('stays on the page when the link led somewhere nothing answered', async () => {
    const state = await openBrowserOnOwnSite();
    const dark = unleasedIp();

    const outcome = await state.followLink(`http://${dark}/index.html`);

    // Nothing holds that address at all, so there is no host to resolve — a closed
    // port would be a different sentence. Named in full, program included: the tool a
    // failure came from is its own literal, and a message asserted from the middle
    // would not notice losing it.
    expect(outcome).toMatchObject({
      ok: false,
      alert: expect.stringContaining(`lynx: (6) Could not resolve host: ${dark}`),
    });
    expect(state.overlayMode()).toMatchObject({ url: 'http://localhost/' });
  });

  it('rejects a link written to an address it cannot even read as one', async () => {
    const state = await openBrowserOnOwnSite();

    const outcome = await state.followLink('not-a-url');

    expect(outcome).toMatchObject({ ok: false });
    expect(state.overlayMode()).toMatchObject({ url: 'http://localhost/' });
  });

  // Only the browser navigates the browser: nothing else on screen has a page to
  // move on from, and a stray follow must not conjure one.
  it('opens nothing when no browser is on screen to follow a link', async () => {
    const state = await startBrowsingGame({ published: OWN_SITE });

    const outcome = await state.followLink('http://localhost/notes.html');

    expect(outcome).toMatchObject({ ok: false });
    expect(state.overlayMode()).toBeNull();
  });

  /** A fellow occupant's page. Nothing on this player's own box is named like it, so
   *  reading these words proves the server was asked for it. */
  const NEIGHBOUR_PAGE = '<h1>zion mainframe</h1>';

  it('opens the browser on a page off a fellow occupant of the WiFi', async () => {
    const neighbour = unleasedIp();
    const state = await startBrowsingGame({
      neighbour: () => ({ ok: true, content: NEIGHBOUR_PAGE, server: 'nginx' }),
    });

    state.setInput(`lynx http://${neighbour}/`);
    await state.runInput();

    expect(state.overlayMode()).toMatchObject({
      kind: 'lynx',
      url: `http://${neighbour}/`,
      content: NEIGHBOUR_PAGE,
    });
  });

  it('follows a link to a fellow occupant of the WiFi, asking the server for their page', async () => {
    const neighbour = unleasedIp();
    const asked: string[] = [];
    const state = await startBrowsingGame({
      published: OWN_SITE,
      neighbour: (request) => {
        asked.push(request);
        return { ok: true, content: NEIGHBOUR_PAGE, server: 'nginx' };
      },
    });
    state.setInput('lynx http://localhost/');
    await state.runInput();

    const outcome = await state.followLink(`http://${neighbour}/crew.html`);

    expect(outcome).toEqual({ ok: true });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('/crew.html');
    expect(state.overlayMode()).toMatchObject({
      url: `http://${neighbour}/crew.html`,
      content: NEIGHBOUR_PAGE,
    });
  });

  it('sweeps a fellow occupant of the WiFi by asking the server, and prints what it found', async () => {
    const neighbour = unleasedIp();
    const asked: string[] = [];
    const state = await startBrowsingGame({
      published: [{ ...INSTALLED_LYNX, path: '/usr/bin/gobuster' }],
      neighbourSwept: (request) => {
        asked.push(request);
        return {
          ok: true,
          dirlistFound: true,
          results: [{ path: '/zion-ops/', status: 200, size: 77 }],
        };
      },
    });

    state.setInput(`gobuster http://${neighbour}`);
    await state.runInput();

    // A path nothing on this player's own box is named like, so reading it in the
    // terminal proves the server was asked and its answer is what got printed.
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain(neighbour);
    expect(state.scrollback().map((line) => line.content)).toContain(
      '/zion-ops/           (Status: 200) [Size: 77]',
    );
  });

  const THEIR_PUBLIC_IP = '87.0.113.7';
  /** Another player's page — and nothing on this player's own box is named like it,
   *  so reading these words proves the request left the LAN. */
  const THEIR_PAGE = '<h1>nebuchadnezzar</h1><p>Also <a href="/deeper.html">deeper in</a>.</p>';

  it('opens the browser on a page from behind another player public IP', async () => {
    const state = await startBrowsingGame({
      across: () => ({ ok: true, content: THEIR_PAGE, server: 'nginx' }),
    });

    state.setInput(`lynx http://${THEIR_PUBLIC_IP}/`);
    await state.runInput();

    // The address the browser holds is the PUBLIC one, which is what makes every
    // later move from this page — a link, or a step back to it — go out again.
    expect(state.overlayMode()).toMatchObject({
      kind: 'lynx',
      url: `http://${THEIR_PUBLIC_IP}/`,
      content: THEIR_PAGE,
    });
  });

  /**
   * Boarding a ride is leaving the network, and the server says so in its answer. The
   * WiFi card is this tab's whatever box the browser runs on, so the tab takes it down
   * exactly as `nmcli disconnect` would, and forgets the network so a reload restores
   * nothing.
   */
  describe('a page that answers the player left their network', () => {
    const BOARDED = '<p>You have arrived in Millbrook.</p>';
    const boardingAnswer = (request: string): PublicFetchResult =>
      request.includes('/board')
        ? { ok: true, content: BOARDED, server: 'nginx', left: true }
        : { ok: true, content: THEIR_PAGE, server: 'nginx' };

    it('takes the WiFi down when a form followed in the browser boards a ride', async () => {
      const state = await startBrowsingGame({ across: boardingAnswer });
      state.setInput(`lynx http://${THEIR_PUBLIC_IP}/`);
      await state.runInput();
      expect(state.linkOnline()).toBe(true);

      const outcome = await state.followLink(`http://${THEIR_PUBLIC_IP}/board`, 'town=Millbrook');

      expect(outcome).toEqual({ ok: true });
      expect(state.overlayMode()).toMatchObject({ content: BOARDED });
      expect(state.linkOnline()).toBe(false);
      expect(localStorage.getItem(CONNECTED_ESSID_KEY)).toBeNull();
    });

    it('takes the WiFi down when `curl -d` boards a ride from the terminal', async () => {
      const state = await startBrowsingGame({ across: boardingAnswer });

      state.setInput(`curl -d "town=Millbrook" http://${THEIR_PUBLIC_IP}/board`);
      await state.runInput();

      expect(state.linkOnline()).toBe(false);
      expect(localStorage.getItem(CONNECTED_ESSID_KEY)).toBeNull();
    });

    it('keeps the WiFi up for a page that says nothing of leaving', async () => {
      const state = await startBrowsingGame({ across: boardingAnswer });

      state.setInput(`lynx http://${THEIR_PUBLIC_IP}/`);
      await state.runInput();

      expect(state.linkOnline()).toBe(true);
      expect(localStorage.getItem(CONNECTED_ESSID_KEY)).toBe(ESSID);
    });

    it('keeps the WiFi up when a boarding is refused', async () => {
      const state = await startBrowsingGame({
        across: () => ({ ok: true, content: '<p>We do not go there.</p>', server: 'nginx', left: false }),
      });

      state.setInput(`curl -d "town=Atlantis" http://${THEIR_PUBLIC_IP}/board`);
      await state.runInput();

      expect(state.linkOnline()).toBe(true);
    });
  });

  it('follows a link on another player page across the network, not into the local tree', async () => {
    const across = vi.fn((): PublicFetchResult => ({ ok: true, content: THEIR_PAGE, server: 'nginx' }));
    const state = await startBrowsingGame({ published: OWN_SITE, across });
    state.setInput(`lynx http://${THEIR_PUBLIC_IP}/`);
    await state.runInput();

    // A relative href on a page that is not local resolves against THAT host — the
    // player's own box publishes no such path, so a fallback would render a 404.
    const outcome = await state.followLink(`http://${THEIR_PUBLIC_IP}/deeper.html`);

    expect(outcome).toEqual({ ok: true });
    expect(across).toHaveBeenCalledTimes(2);
    expect(state.overlayMode()).toMatchObject({
      url: `http://${THEIR_PUBLIC_IP}/deeper.html`,
      content: THEIR_PAGE,
    });
  });

  it("follows a link on an institution's site by its domain, out to the address it names", async () => {
    const asked: string[] = [];
    const state = await startBrowsingGame({
      published: OWN_SITE,
      across: (request) => {
        asked.push(request);
        return { ok: true, content: THEIR_PAGE, server: 'nginx' };
      },
    });
    state.setInput('lynx http://ridgemont.edu/');
    await state.runInput();

    const outcome = await state.followLink('http://ridgemont.edu/deeper.html');

    expect(outcome).toEqual({ ok: true });
    expect(asked).toHaveLength(2);
    expect(asked[1]).toContain(publisherIp('CAMPUS-GUEST-OPEN'));
    expect(state.overlayMode()).toMatchObject({
      url: 'http://ridgemont.edu/deeper.html',
      content: THEIR_PAGE,
    });
  });

  it('leaves the reader where they are when the target refused the followed link', async () => {
    let answered = 0;
    const state = await startBrowsingGame({
      across: (): PublicFetchResult => {
        answered += 1;
        return answered === 1
          ? { ok: true, content: THEIR_PAGE, server: 'nginx' }
          : { ok: false, error: 'host_unreachable' };
      },
    });
    state.setInput(`lynx http://${THEIR_PUBLIC_IP}/`);
    await state.runInput();

    const outcome = await state.followLink(`http://${THEIR_PUBLIC_IP}/deeper.html`);

    expect(outcome).toMatchObject({
      ok: false,
      alert: expect.stringContaining(`lynx: (7) Failed to connect to ${THEIR_PUBLIC_IP} port 80`),
    });
    expect(state.overlayMode()).toMatchObject({ url: `http://${THEIR_PUBLIC_IP}/` });
  });

  /** A form as lynx encodes it, with characters in it that a form would otherwise split
   *  or bend, so seeing it whole in a request proves it travelled as written. */
  const SIGN_UP_FORM = 'handle=neo&password=a%26b+c';

  it('sends a form across the network as the body of the request, and shows the answer', async () => {
    const asked: string[] = [];
    const state = await startBrowsingGame({
      across: (request) => {
        asked.push(request);
        return { ok: true, content: THEIR_PAGE, server: 'nginx' };
      },
    });
    state.setInput(`lynx http://${THEIR_PUBLIC_IP}/`);
    await state.runInput();

    const outcome = await state.followLink(`http://${THEIR_PUBLIC_IP}/signup`, SIGN_UP_FORM);

    expect(outcome).toEqual({ ok: true });
    expect(asked[0]).not.toContain(SIGN_UP_FORM);
    expect(asked[1]).toContain(SIGN_UP_FORM);
    expect(state.overlayMode()).toMatchObject({
      url: `http://${THEIR_PUBLIC_IP}/signup`,
      content: THEIR_PAGE,
    });
  });

  it('sends a form to a fellow occupant of the WiFi as the body of the request', async () => {
    const neighbour = unleasedIp();
    const asked: string[] = [];
    const state = await startBrowsingGame({
      published: OWN_SITE,
      neighbour: (request) => {
        asked.push(request);
        return { ok: true, content: NEIGHBOUR_PAGE, server: 'nginx' };
      },
    });
    state.setInput('lynx http://localhost/');
    await state.runInput();

    await state.followLink(`http://${neighbour}/login`, SIGN_UP_FORM);

    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain(SIGN_UP_FORM);
  });

  /** What a signed request asked the server for, read out of its envelope. */
  const payloadOf = (request: string): Record<string, unknown> =>
    JSON.parse(JSON.parse(request).payload) as Record<string, unknown>;

  /** The player's `~/.mailrc`, as `mail login` saves it. */
  const MAILRC = {
    path: '/home/tester/.mailrc',
    content: 'set from=neo@emailit.io\nset password=s3cret\n',
    owner: 'tester',
    permissions: { read: ['root', 'user'], write: ['root', 'user'], execute: [] },
  };

  it("posts a form to talkit.io with the login in the reader's ~/.mailrc, and asks for its pages without it", async () => {
    const talkit = siteAddress('talkit.io') ?? '';
    const asked: string[] = [];
    const state = await startBrowsingGame({
      published: [MAILRC],
      across: (request) => {
        asked.push(request);
        return { ok: true, content: '<p>Posted as neo.</p>', server: 'nginx' };
      },
    });
    state.setInput('lynx http://talkit.io/');
    await state.runInput();

    const outcome = await state.followLink('http://talkit.io/post', 'title=Hi&body=one%0Atwo');

    expect(outcome).toEqual({ ok: true });
    expect(asked.map(payloadOf)).toEqual([
      expect.not.objectContaining({ login: expect.anything() }),
      expect.objectContaining({
        target: talkit,
        path: '/post',
        body: 'title=Hi&body=one%0Atwo',
        login: { handle: 'neo', password: 's3cret' },
      }),
    ]);
  });

  // A server that takes no form still answered, and logged it: the reader moves to its
  // refusal as they would to a 404, rather than being told it was a missing page.
  it('moves the reader to the 405 page of a server that takes no form', async () => {
    let answered = 0;
    const state = await startBrowsingGame({
      across: (): PublicFetchResult => {
        answered += 1;
        return answered === 1
          ? { ok: true, content: THEIR_PAGE, server: 'nginx' }
          : { ok: false, error: 'method_not_allowed', server: 'nginx' };
      },
    });
    state.setInput(`lynx http://${THEIR_PUBLIC_IP}/`);
    await state.runInput();

    const outcome = await state.followLink(`http://${THEIR_PUBLIC_IP}/login`, SIGN_UP_FORM);

    expect(outcome).toEqual({ ok: true });
    expect(state.overlayMode()).toMatchObject({
      url: `http://${THEIR_PUBLIC_IP}/login`,
      content: METHOD_NOT_ALLOWED_PAGE,
    });
  });

  it("shows the 405 page when a form is sent to the player's own box", async () => {
    const state = await openBrowserOnOwnSite();

    const outcome = await state.followLink('http://localhost/notes.html', SIGN_UP_FORM);

    expect(outcome).toEqual({ ok: true });
    expect(state.overlayMode()).toMatchObject({
      url: 'http://localhost/notes.html',
      content: METHOD_NOT_ALLOWED_PAGE,
    });
  });
});

/**
 * A backdoor is the one door that can be taken away while somebody is standing in
 * it: netcat is a single process that both listens and serves, so killing it takes
 * the socket with it. The intruder, though, is a client holding the tree it
 * fetched when it walked in, and the kill lands on a machine it is not watching.
 * Unless the next line they type re-reads the target first, the box they see stays
 * the box as it was when they arrived, and the eviction is real only in a unit test.
 */
describe('a listener killed while an intruder is standing inside it', () => {
  afterEach(() => vi.unstubAllGlobals());

  const ESSID = 'ferro-cafe';
  const LAN = generateHomeLan(ESSID);
  const TARGET = LAN.hosts.find((host) => host.kind === 'machine');
  if (TARGET === undefined) throw new Error(`no ordinary host generated on ${ESSID}`);
  const TARGET_MACHINE_ID = machineIdForLanHost(TARGET, ESSID);
  const PORT = 4444;
  const CLOSED = 'nc: connection closed by foreign host';

  const listenerPatch: Patch = {
    path: `/var/run/nc-${PORT}.pid`,
    content: formatListenerContent({ port: PORT, user: 'mallory', userType: 'root' }),
    owner: 'root',
  };

  /** netcat on the player's own box, stamped the way `apt install` leaves it. */
  const ownNetcat = {
    path: '/usr/bin/nc',
    content: binaryStub('nc'),
    owner: 'root',
    permissions: {
      read: ['root', 'user', 'guest'],
      write: ['root'],
      execute: ['root', 'user', 'guest'],
    },
  };

  /** Boot already associated with the LAN, then walk in through the backdoor —
   *  the real client path: the gate opens the door, the hop swaps the tree to the
   *  target's, and the player is left standing on it. `killTheListener` is the
   *  defender's `kill` seen from here: the pidfile leaves the target's journal, and so
   *  the tree the server builds from it, which is the only place this client could
   *  ever learn it from. */
  const enterTheBackdoor = async () => {
    vi.resetModules();
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    };
    storage.setItem(CONNECTED_ESSID_KEY, ESSID);
    lanLeaseCacheIn(storage).remember(ESSID, `${LAN.subnet}.77`);
    vi.stubGlobal('localStorage', storage);

    let targetJournal: readonly Patch[] = [listenerPatch];
    // The server holds open every session it admitted: a shell on a box that is not the
    // player's own asks before each line whether its row is still there.
    const opened: string[] = [];
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { body?: string }) => {
        const fields = JSON.parse(JSON.parse(init?.body ?? '{}').payload) as Record<
          string,
          unknown
        >;
        if (fields.action === 'listSessions') {
          return json({ sessions: opened.map((sessionId) => ({ session_id: sessionId })) });
        }
        // The box answers for itself: the pidfile names who it admits, so the gate
        // needs no credential to have been sent.
        if (fields.action === 'authCreateSession') {
          opened.push(String(fields.session_id));
          return json({ ok: true, username: 'mallory', userType: 'root' });
        }
        if (fields.action === 'resolveCrossPlayerFs') {
          const served = applyPatches(buildRemoteHostFs(ESSID, TARGET), targetJournal);
          return json({ ok: true, tree: serializeTree(served) });
        }
        if (fields.action !== 'listPatches') return json({});
        // The rows behind the target go to nobody: the box is not anybody's own.
        if (fields.machine_id === TARGET_MACHINE_ID) {
          return { ok: false, status: 403, json: async () => ({ error: 'permission_denied' }) };
        }
        // netcat is the tool an intruder brings with them, so the player's own box
        // only has it because they ran `apt install netcat` first.
        return json({ patches: [ownNetcat] });
      }),
    );

    const state = await import('./state.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    await vi.waitFor(() => expect(state.promptHost()).toBe('box'));
    // The boot journal fetch is in flight; netcat only exists once it lands.
    await vi.waitFor(async () => {
      state.setInput('ls /usr/bin');
      await state.runInput();
      expect(state.scrollback().some((line) => line.content.includes('nc'))).toBe(true);
    });
    state.setInput(`nc ${TARGET.ip} ${PORT}`);
    await state.runInput();
    return {
      state,
      killTheListener: () => {
        targetJournal = [];
      },
    };
  };

  const scrollbackOf = (state: typeof import('./state.js')): string =>
    state
      .scrollback()
      .map((line) => line.content)
      .join('\n');

  it('closes the connection on the intruder’s next command and hands them back their own shell', async () => {
    const { state, killTheListener } = await enterTheBackdoor();
    expect(state.promptHost()).toBe(TARGET.hostname);

    killTheListener();
    state.setInput('ls');
    await state.runInput();

    expect(scrollbackOf(state)).toContain(CLOSED);
    expect(state.promptHost()).not.toBe(TARGET.hostname);
  });

  it('leaves the intruder where they are while the listener is still running', async () => {
    const { state } = await enterTheBackdoor();

    state.setInput('ls');
    await state.runInput();

    expect(scrollbackOf(state)).not.toContain(CLOSED);
    expect(state.promptHost()).toBe(TARGET.hostname);
  });
});

describe('a backdoor on a box across the network', () => {
  afterEach(() => vi.unstubAllGlobals());

  // The intruder's own LAN, and the OTHER network whose public IP they reach across.
  const ESSID = 'ferro-cafe';
  const LAN = generateHomeLan(ESSID);
  const THEIR_ESSID = 'nakatomi-plaza';
  const THEIR_PUBLIC_IP = '87.51.100.23';
  const PORT = 31337;
  const CLOSED = 'nc: connection closed by foreign host';

  /** A box on that other network which runs sshd. Its own pidfile is the thing no
   *  journal put there and no other box has, which is what makes "whose filesystem
   *  am I looking at" a question with an answer. */
  const THEIR_HOST = generateHomeLan(THEIR_ESSID).hosts.find(
    (host) =>
      host.kind === 'machine' &&
      readOpenPorts(buildRemoteHostFs(THEIR_ESSID, host)).some((open) => open.service === 'ssh'),
  );
  if (THEIR_HOST === undefined) throw new Error(`no ssh-serving host generated on ${THEIR_ESSID}`);
  const THEIR_BOX = machineIdForLanHost(THEIR_HOST, THEIR_ESSID);

  const listenerPatch = {
    path: `/var/run/nc-${PORT}.pid`,
    content: formatListenerContent({ port: PORT, user: 'mallory', userType: 'root' }),
    owner: 'root',
    permissions: PIDFILE_PERMISSIONS,
  };

  /** The marker a reboot leaves on the box — the only thing that can reach a shell
   *  already standing on it, since the rows it closed are server-side. */
  const bootIdPatch = (bootId: string) => ({
    path: BOOT_ID_PATH as string,
    content: `${bootId}
`,
    owner: BOOT_ID_OWNER,
    permissions: BOOT_ID_PERMISSIONS,
  });

  /** The target as the SERVER materializes it: the box's own seeded tree with its
   *  journal replayed over it. The listener leaves the tree and the journal together
   *  when a defender kills it, because the server builds the one from the other. */
  const theirJournal = (listening: boolean, bootId: string | null) => [
    ...(listening ? [listenerPatch] : []),
    ...(bootId === null ? [] : [bootIdPatch(bootId)]),
  ];

  const theirTree = (listening: boolean, bootId: string | null) =>
    applyPatches(buildRemoteHostFs(THEIR_ESSID, THEIR_HOST), theirJournal(listening, bootId));

  /** netcat on the player's own box, stamped the way `apt install` leaves it. */
  const ownNetcat = {
    path: '/usr/bin/nc',
    content: binaryStub('nc'),
    owner: 'root',
    permissions: {
      read: ['root', 'user', 'guest'],
      write: ['root'],
      execute: ['root', 'user', 'guest'],
    },
  };

  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  /** Boot associated with one LAN, then knock on a backdoor published on ANOTHER
   *  network's public IP — a reach proved on the wire, not only here. `killTheListener`
   *  is the defender's `kill` seen from here: the pidfile leaves the target's
   *  journal, and so leaves the tree the server materializes from it. */
  const enterTheBackdoor = async (startingBootId: string | null = null) => {
    vi.resetModules();
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    };
    storage.setItem(CONNECTED_ESSID_KEY, ESSID);
    lanLeaseCacheIn(storage).remember(ESSID, `${LAN.subnet}.77`);
    vi.stubGlobal('localStorage', storage);

    let listening = true;
    let bootId: string | null = startingBootId;
    const actions: string[] = [];
    const journalsAsked: string[] = [];
    // The server holds open every session it admitted: a shell on a box that is not the
    // player's own asks before each line whether its row is still there.
    const opened: string[] = [];
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { body?: string }) => {
        const fields = JSON.parse(JSON.parse(init?.body ?? '{}').payload) as Record<
          string,
          unknown
        >;
        actions.push(String(fields.action));
        if (fields.action === 'listSessions') {
          return json({ sessions: opened.map((sessionId) => ({ session_id: sessionId })) });
        }
        // The address answers, but nothing the catalog can name is on that port — so
        // netcat knocks instead of grabbing a banner.
        if (fields.action === 'resolvePublicScan') return json({ found: true, ports: [] });
        if (fields.action === 'authCreateSessionPublic') {
          opened.push(String(fields.session_id));
          return json({ ok: true, username: 'mallory', userType: 'root', machine_id: THEIR_BOX, essid: THEIR_ESSID });
        }
        // The stranger's box, materialized by the only party that can.
        if (fields.action === 'resolveCrossPlayerFs') {
          return json({ ok: true, tree: serializeTree(theirTree(listening, bootId)) });
        }
        if (fields.action !== 'listPatches') return json({});
        journalsAsked.push(String(fields.machine_id));
        if (fields.machine_id === THEIR_BOX) {
          return json({ patches: theirJournal(listening, bootId) });
        }
        return json({ patches: [ownNetcat] });
      }),
    );

    const state = await import('./state.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    await vi.waitFor(() => expect(state.promptHost()).toBe('box'));
    // The boot journal fetch is in flight; netcat only exists once it lands.
    await vi.waitFor(async () => {
      state.setInput('ls /usr/bin');
      await state.runInput();
      expect(state.scrollback().some((line) => line.content.includes('nc'))).toBe(true);
    });
    state.setInput(`nc ${THEIR_PUBLIC_IP} ${PORT}`);
    await state.runInput();
    await settle();
    return {
      state,
      actions,
      journalsAsked,
      killTheListener: () => {
        listening = false;
      },
      /** The defender's reboot, seen from in here: the rows are already closed
       *  server-side, and this is the box growing the marker that says so. */
      rebootTheBox: (newBootId: string) => {
        bootId = newBootId;
      },
    };
  };

  /** Type one line and hand back only what it printed. */
  const typeLine = async (state: typeof import('./state.js'), line: string): Promise<string> => {
    const before = state.scrollback().length;
    state.setInput(line);
    await state.runInput();
    return state
      .scrollback()
      .slice(before)
      .map((entry) => entry.content)
      .join('\n');
  };

  it('shows the box that was broken into, not the intruder own filesystem', async () => {
    const { state } = await enterTheBackdoor();

    // Act 14's exact pair. The planted listener alone would prove nothing — it rides
    // the target's journal, which replays over ANY base — so the claim is the box's
    // OWN seeded sshd, and the absence of the account only the intruder's box has.
    expect(await typeLine(state, 'ls /var/run')).toContain(SERVICE_CATALOG.ssh.pidfile);
    expect(await typeLine(state, 'cat /etc/passwd')).not.toContain('tester');
  });

  it('pays the re-pull only on a box that is not yours, never on your own', async () => {
    // The other half of "pull, not a push". A box that can be taken away under you —
    // a killed listener, or a reboot that ended your row — has to be re-asked before
    // each line; your own box never does, because its tree is local and the base
    // login is not a row anybody can close. Charging every session would make the
    // whole game re-fetch on every keystroke, which is invisible to a test that reads
    // output, so this one prices the line instead.
    const { state, actions } = await enterTheBackdoor();

    const spentInside = actions.length;
    await typeLine(state, 'ls');
    expect(actions.slice(spentInside)).not.toEqual([]);

    await typeLine(state, 'exit');
    const spentHome = actions.length;
    await typeLine(state, 'ls');

    expect(actions.slice(spentHome)).toEqual([]);
  });

  it('asks nobody for the journal of a box it is served whole', async () => {
    // The tree the server hands over is pruned to the tier the door gave; the rows
    // behind it are not, and nothing here replays them. Asking would be a request per
    // hop and per line spent on an answer that is thrown away — and the one request
    // that could carry what the pruning removed.
    const { state, actions, journalsAsked } = await enterTheBackdoor();

    await typeLine(state, 'ls /var/run');
    await typeLine(state, 'touch /tmp/mark');
    // An append re-reads the machine before it composes the file it writes back.
    await typeLine(state, 'echo line >> /tmp/log');

    expect(actions.filter((action) => action === 'upsertPatch')).toHaveLength(2);
    expect(journalsAsked).not.toContain(THEIR_BOX);
  });

  /**
   * The eviction the whole slice exists for. Closing the rows handles a player who
   * reloads; this is the one sitting in an open shell, told on the very next line
   * they type rather than left addressing a box that threw them out.
   *
   * Both halves have to hold for this to pass. The shell must re-read the box
   * before the line — a tree fetched when they broke in would never grow a marker —
   * and the session must have RECORDED what it read, or there is nothing for the
   * new id to differ from.
   */
  it('throws the intruder off when the box reboots under them', async () => {
    const { state, rebootTheBox } = await enterTheBackdoor();

    // The box has never gone down, so this line reads a marker that is not there
    // and answers normally. That reading is the thing the next line compares against.
    expect(await typeLine(state, 'ls /var/run')).toContain(SERVICE_CATALOG.ssh.pidfile);

    rebootTheBox('boot-9f2');

    expect(await typeLine(state, 'ls /var/run')).toContain('closed by remote host');
  });

  // The first reboot of a box is the case that hides, and it is not this one: a box
  // that has ALREADY rebooted hands every later session the current id on arrival,
  // so the eviction has to work from a real id to a different real id too.
  it('throws them off a box that had rebooted before they ever arrived', async () => {
    const { state, rebootTheBox } = await enterTheBackdoor('boot-111');

    expect(await typeLine(state, 'ls /var/run')).toContain(SERVICE_CATALOG.ssh.pidfile);

    rebootTheBox('boot-222');

    expect(await typeLine(state, 'ls /var/run')).toContain('closed by remote host');
  });

  /**
   * The intruder who breaks in and waits — which is most of them, because nothing in
   * the game makes a player type a line before the box goes down under them.
   *
   * The eviction has to be armed by the BREAK-IN, not by the first line they happen
   * to run: a session that reads the box for the first time after the reboot has
   * nothing to compare against and stamps the new id as if it had always held it.
   * What that player sees instead is their rows already closed server-side, so the
   * box serves them the externally-observable allowlist and their next command is
   * simply not there — a silent tier downgrade, which is the one answer this whole
   * mechanism exists to avoid giving.
   */
  it('throws off an intruder who had typed nothing before the box rebooted', async () => {
    const { state, rebootTheBox } = await enterTheBackdoor();

    rebootTheBox('boot-9f2');

    expect(await typeLine(state, 'ls /var/run')).toContain('closed by remote host');
  });

  // The same, on a box that was already carrying an id when they broke in — so the
  // arming reads a real value rather than an absence.
  it('throws off a waiting intruder on a box that had rebooted before they arrived', async () => {
    const { state, rebootTheBox } = await enterTheBackdoor('boot-111');

    rebootTheBox('boot-222');

    expect(await typeLine(state, 'ls /var/run')).toContain('closed by remote host');
  });

  // A reboot that happened before the player arrived is not theirs to be told about.
  // Without this the marker itself would be the eviction, and breaking into a box
  // that had ever gone down would close the door behind you on your first line.
  it('leaves a shell alone on a box whose id has not moved since it arrived', async () => {
    const { state } = await enterTheBackdoor('boot-111');

    expect(await typeLine(state, 'ls /var/run')).toContain(SERVICE_CATALOG.ssh.pidfile);
    expect(await typeLine(state, 'ls /var/run')).not.toContain('closed by remote host');
  });

  it('still closes on the intruder when the defender kills the listener from off-LAN', async () => {
    // The same eviction as on the LAN, held across the network. The tree an off-LAN backdoor reads
    // is SERVED, so re-pulling only the journal before each line would leave the shell
    // asking a stale copy whether its own door is still open — and told yes forever.
    const { state, killTheListener } = await enterTheBackdoor();

    killTheListener();

    expect(await typeLine(state, 'ls')).toContain(CLOSED);
  });
});

/**
 * A reboot ends every session ROW on the box it ran on. The base login is not one:
 * nothing persists it, nothing can close it, and there is nothing beneath it to drop
 * back to — so the one player a reboot must never disconnect is the owner sitting at
 * their own prompt.
 *
 * It is the boot-id gate's sharpest edge, because the marker lands on the owner's own
 * journal. Judge the base session against it and `reboot` on your own machine throws
 * you out of your own login shell, on a box that came back up perfectly.
 */
describe('the login shell a reboot must not close', () => {
  afterEach(() => vi.unstubAllGlobals());

  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  const bootAtOwnBox = async () => {
    vi.resetModules();
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    });

    let bootId = 'boot-before';
    const actions: string[] = [];
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { body?: string }) => {
        const fields = JSON.parse(JSON.parse(init?.body ?? '{}').payload) as Record<
          string,
          unknown
        >;
        actions.push(String(fields.action));
        if (fields.action === 'listSessions') return json({ sessions: [] });
        if (fields.action === 'rebootMachine') {
          bootId = 'boot-after';
          return json({ ok: true });
        }
        if (fields.action === 'listPatches') {
          return json({
            patches: [
              {
                path: BOOT_ID_PATH as string,
                content: `${bootId}
`,
                owner: BOOT_ID_OWNER,
                permissions: BOOT_ID_PERMISSIONS,
              },
            ],
          });
        }
        return json({ ok: true });
      }),
    );

    const state = await import('./state.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    await vi.waitFor(() => expect(state.promptHost()).toBe('box'));
    await settle();
    return {
      state,
      actions,
      /** The box goes down and comes back under the owner's own prompt. */
      rebootTheirOwnBox: () => {
        bootId = 'boot-after';
      },
    };
  };

  const typeLine = async (state: typeof import('./state.js'), line: string): Promise<string> => {
    const before = state.scrollback().length;
    state.setInput(line);
    await state.runInput();
    return state
      .scrollback()
      .slice(before)
      .map((entry) => entry.content)
      .join('\n');
  };

  it('never disconnects the owner from their own box, however often it reboots', async () => {
    const { state, rebootTheirOwnBox } = await bootAtOwnBox();

    // A line first, so any reading the box had to offer has been taken.
    expect(await typeLine(state, 'whoami')).toContain('tester');

    rebootTheirOwnBox();
    // A write re-pulls the journal, which is how the new marker reaches this client
    // at all — your own box is never re-asked on the strength of a line alone.
    await typeLine(state, 'echo hi > /tmp/note.txt');
    await settle();

    expect(await typeLine(state, 'whoami')).not.toContain('closed by remote host');
    expect(await typeLine(state, 'whoami')).toContain('tester');
    expect(state.promptHost()).toBe('box');
  });

  /**
   * The elevation ON that box IS a row, and the reboot closed it — so the half-state
   * a Ctrl-C leaves has to resolve itself. It cannot resolve by waiting, the way a
   * foreign box does: your own box is never re-asked on the strength of a line, which
   * is the claim this file prices. So the reboot re-reads the box once, as part of the
   * act the player explicitly ran, and the next line finds an id it does not know.
   *
   * This is the promise that retired the old one. A Ctrl-C used to leave you connected;
   * now it leaves you somewhere the very next line resolves, and for the owner of the
   * box that means back in the login shell they started from.
   */
  it('drops an aborted reboot back to the login shell on the next line', async () => {
    const { state, actions } = await bootAtOwnBox();

    state.setInput('su');
    const elevating = state.runInput();
    await vi.waitFor(() => expect(state.pendingPrompt()).toBeDefined());
    state.setInput('pw');
    state.submitPrompt();
    await elevating;
    expect(state.promptTier()).toBe('root');

    // Let the elevation's OWN journal re-pull land before the box goes down. `su`
    // writes an auth.log line and reconciles the journal after it, and a refetch still
    // in flight would carry the new marker in on its own — passing this test without
    // the reboot having re-read anything.
    await vi.waitFor(() =>
      expect(actions.filter((action) => action === 'listPatches').length).toBeGreaterThan(1),
    );
    await settle();

    // Ctrl-C once the box has already dropped its sessions — past the point the
    // animation can un-ring: an eviction, once committed server-side, cannot be taken back.
    state.setInput('reboot');
    const rebooting = state.runInput();
    await vi.waitFor(() =>
      expect(
        state.scrollback().some((line) => line.content.includes('Stopping system logging')),
      ).toBe(true),
    );
    await vi.waitFor(() => expect(state.promptTier()).toBe('root'));
    state.abortRunning();
    await rebooting;
    await settle();

    // Still root on screen, holding a session the server has already closed.
    expect(state.promptTier()).toBe('root');

    expect(await typeLine(state, 'whoami')).toContain('closed by remote host');
    expect(state.promptTier()).toBe('user');
  });
});

/**
 * The `redis> ` prompt — the third rung `subShellPrompt()` was consolidated to accept,
 * and the first reuse of the echo fix that made a bare prompt safe to have.
 *
 * It arrives holding less than either of the other two. `ftp>` holds a server row and
 * `mysql>` holds a credential; this holds an address and a port, because the door has
 * no credential to hold. So the sub-shell IS the connection here in a stronger sense
 * than one door along — and the refusal it owes is the same one: a line typed at
 * `redis> ` must reach the store, never the box the player is standing on.
 */
describe('the redis sub-shell', () => {
  afterEach(() => vi.unstubAllGlobals());

  const ESSID = 'BEAN-THERE-WIFI';
  const LAN = generateHomeLan(ESSID);
  const STORE_HOST = LAN.hosts.find(
    (host) =>
      host.kind === 'machine' &&
      readOpenPorts(buildRemoteHostFs(ESSID, host)).some(
        (open) => open.service === SERVICE_CATALOG.redis.service,
      ),
  );
  if (STORE_HOST === undefined) throw new Error(`need a store host on ${ESSID}`);

  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  const bootOnline = async ({ opened = true, statementsFail = false } = {}) => {
    vi.resetModules();
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    };
    storage.setItem(CONNECTED_ESSID_KEY, ESSID);
    lanLeaseCacheIn(storage).remember(ESSID, `${LAN.subnet}.77`);
    vi.stubGlobal('localStorage', storage);

    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { body?: string }) => {
        const fields = JSON.parse(JSON.parse(init?.body ?? '{}').payload) as Record<
          string,
          unknown
        >;
        sent.push(fields);
        if (fields.action === 'listSessions') {
          return { ok: true, status: 200, json: async () => ({ sessions: [] }) };
        }
        if (fields.action === 'redisConnect') {
          return opened
            ? {
                ok: true,
                status: 200,
                json: async () => ({ ok: true, hostname: STORE_HOST.hostname }),
              }
            : { ok: false, status: 404, json: async () => ({ error: 'service_not_running' }) };
        }
        if (fields.action === 'redisStatement') {
          // Every non-200 is one condition to the prompt: the connection it stands for
          // is no longer there.
          if (statementsFail) return { ok: false, status: 404, json: async () => ({}) };
          const line = String(fields['statement']);
          const word = line.trim().split(/\s+/)[0] ?? '';
          const answer = /^\s*KEYS/i.test(line)
            ? { output: ['1) "sess:0a1b2c3d"', '2) "stats:requests"'], failed: false }
            : /^\s*AUTH\s/i.test(line)
              ? { output: ['OK'], failed: false }
              : { output: [`(error) ERR unknown command '${word}'`], failed: true };
          return { ok: true, status: 200, json: async () => answer };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            patches: [
              {
                path: '/usr/bin/redis-cli',
                content: binaryStub('redis-cli'),
                owner: 'root',
                permissions: {
                  read: ['root', 'user', 'guest'],
                  write: ['root'],
                  execute: ['root', 'user', 'guest'],
                },
              },
            ],
          }),
        };
      }),
    );

    const state = await import('./state.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    await vi.waitFor(() => expect(state.promptHost()).toBe('box'));
    await vi.waitFor(async () => {
      state.setInput('ls /usr/bin');
      await state.runInput();
      expect(state.scrollback().some((entry) => entry.content.includes('redis-cli'))).toBe(true);
    });
    return { state, sent };
  };

  /** Open the store by actually typing the command — the shipped path, not a poked
   *  signal. There is nothing to answer along the way, which is the door. */
  const typeConnect = async (state: typeof import('./state.js')): Promise<void> => {
    state.setInput(`redis-cli ${STORE_HOST.ip}`);
    await state.runInput();
    await settle();
  };

  const typeLine = async (state: typeof import('./state.js'), line: string): Promise<string> => {
    const before = state.scrollback().length;
    state.setInput(line);
    await state.runInput();
    return state
      .scrollback()
      .slice(before)
      .map((entry) => entry.content)
      .join('\n');
  };

  it('carries a password the store accepted on every statement after it', async () => {
    const { state, sent } = await bootOnline();
    await typeConnect(state);

    expect(await typeLine(state, 'AUTH sunshine')).toContain('OK');
    await typeLine(state, 'KEYS *');

    // The AUTH carried nothing, because there was nothing to carry yet; every line
    // after it carries what the store accepted. Nothing on either side of the wire
    // remembers it instead — which is why a store whose secret changes evicts on the
    // very next line.
    const statements = sent.filter((payload) => payload['action'] === 'redisStatement');
    expect(statements.map((payload) => payload['password'])).toEqual([undefined, 'sunshine']);
  });

  it('greets and lands at redis> without asking the player anything', async () => {
    const { state, sent } = await bootOnline();

    await typeConnect(state);

    expect(state.subShellPrompt()).toBe('redis> ');
    expect(
      state
        .scrollback()
        .slice(-2)
        .map((entry) => entry.content),
    ).toEqual([
      `Connecting to ${STORE_HOST.ip}:6379...`,
      `Connected to Redis ${STORE_HOST.hostname}.`,
    ]);
    // No row was asked for, at any tier. A connection that proved nothing must not buy
    // a row that would authorize everything.
    expect(sent.some((payload) => payload.action === 'authCreateSession')).toBe(false);
  });

  it('leaves the player at the shell when nothing is serving', async () => {
    const { state } = await bootOnline({ opened: false });

    await typeConnect(state);

    expect(state.subShellPrompt()).toBe(null);
    expect(state.scrollback().at(-1)?.content).toContain('Connection refused');
  });

  it('sends an outer shell command to the store instead of running it', async () => {
    const { state, sent } = await bootOnline();
    await typeConnect(state);

    const printed = await typeLine(state, 'ls /etc');

    // The security boundary of the sub-shell. Falling through would run the OUTER
    // shell's `ls` against the box the player is standing on while they believe they
    // are addressing the store — and this connection reaches no filesystem at all.
    expect(printed).toContain("(error) ERR unknown command 'ls'");
    expect(printed).not.toContain('passwd');
    expect(sent.filter((payload) => payload.action === 'redisStatement')).toHaveLength(1);
  });

  it('scrolls every statement back under the prompt it was typed at', async () => {
    const { state } = await bootOnline();
    await typeConnect(state);

    const printed = await typeLine(state, 'KEYS *');

    // The live prompt already reads `redis> `, so an echo carrying user@host:cwd would
    // name the one machine this connection reaches no filesystem on.
    expect(printed).toContain('redis> KEYS *');
    expect(printed).toContain('1) "sess:0a1b2c3d"');
  });

  it('hands the shell back on quit, with the cwd and host it never left', async () => {
    const { state, sent } = await bootOnline();
    const before = state.cwd();
    await typeConnect(state);

    await typeLine(state, 'quit');

    expect(state.subShellPrompt()).toBe(null);
    expect(state.cwd()).toBe(before);
    expect(state.promptHost()).toBe('box');
    // The way out belongs to the client: a player whose box has gone dark must still
    // be able to get back to their shell.
    expect(sent.some((payload) => payload.statement === 'quit')).toBe(false);
  });

  it('drops the prompt on the next statement once the daemon has stopped', async () => {
    const { state } = await bootOnline({ statementsFail: true });
    await typeConnect(state);

    const printed = await typeLine(state, 'KEYS *');

    expect(printed).toContain('Error: Server closed the connection');
    expect(state.subShellPrompt()).toBe(null);
  });
});

/**
 * A door that logs into the player's OWN box writes only what its login may.
 *
 * The server asks every other box's writes whether the session's tier may make them,
 * and lets the owner's writes to their own box through unasked — on that box the
 * client is what asks. So a guest login over `localhost` has to be held to guest here,
 * or it writes as whoever the shell was already standing as.
 */
describe('a door logged into the player’s own box', () => {
  afterEach(() => vi.unstubAllGlobals());

  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
  const GUEST_PASSWORD = 'guestpw';

  /** The own box's journal: a guest whose password the test knows, both door daemons
   *  listening, and the apt-gated ftp client installed. */
  const ownJournal: readonly Record<string, unknown>[] = [
    {
      path: '/etc/passwd',
      content:
        `root:${md5('pw')}:0:0:root:/root:/bin/bash\n` +
        'tester::1000:1000:tester:/home/tester:/bin/bash\n' +
        `guest:${md5(GUEST_PASSWORD)}:1001:1001:guest:/home/guest:/bin/bash\n`,
      owner: 'root',
      permissions: { read: ['root', 'user', 'guest'], write: ['root'], execute: [] },
    },
    {
      path: pidfilePath(SERVICE_CATALOG.ssh),
      content: formatPidfileContent(SERVICE_CATALOG.ssh, 22),
      owner: 'root',
      permissions: PIDFILE_PERMISSIONS,
    },
    {
      path: pidfilePath(SERVICE_CATALOG.ftp),
      content: formatPidfileContent(SERVICE_CATALOG.ftp, 21),
      owner: 'root',
      permissions: PIDFILE_PERMISSIONS,
    },
    {
      path: '/usr/bin/ftp',
      content: binaryStub('ftp'),
      owner: 'root',
      permissions: {
        read: ['root', 'user', 'guest'],
        write: ['root'],
        execute: ['root', 'user', 'guest'],
      },
    },
  ];

  /** Boot at home, offline — loopback needs no network — with every write the box is
   *  sent kept, so a test can say what never left. A write lands in the journal the
   *  box answers with from then on, as the server's would. */
  const bootAtHome = async () => {
    vi.resetModules();
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    });

    const sent: Record<string, unknown>[] = [];
    const landed: Record<string, unknown>[] = [];
    let journalUnreadable = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { body?: string }) => {
        const fields = JSON.parse(JSON.parse(init?.body ?? '{}').payload) as Record<
          string,
          unknown
        >;
        sent.push(fields);
        if (fields.action === 'listSessions') {
          return { ok: true, status: 200, json: async () => ({ sessions: [] }) };
        }
        if (fields.action === 'listPatches') {
          if (journalUnreadable) return { ok: false, status: 500, json: async () => ({}) };
          const patches = [...ownJournal, ...landed];
          return { ok: true, status: 200, json: async () => ({ patches }) };
        }
        if (fields.action === 'upsertPatch') {
          landed.push({ ...fields, permissions: fields.permissions ?? PIDFILE_PERMISSIONS });
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }),
    );

    const state = await import('./state.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    await vi.waitFor(() => expect(state.promptHost()).toBe('box'));
    // The boot journal fetch is in flight; the daemons only listen once it lands.
    await vi.waitFor(async () => {
      state.setInput('ls /var/run');
      await state.runInput();
      expect(state.scrollback().some((line) => line.content.includes('vsftpd.pid'))).toBe(true);
    });
    return {
      state,
      sent,
      /** A write this terminal did not make and was never told about: another tab's. */
      writtenElsewhere: (row: Record<string, unknown>) => {
        landed.push(row);
      },
      loseTheJournal: () => {
        journalUnreadable = true;
      },
    };
  };

  /** Run a line, answering each prompt it asks in turn. */
  const typeAnswering = async (
    state: typeof import('./state.js'),
    line: string,
    answers: readonly string[],
  ): Promise<void> => {
    state.setInput(line);
    const run = state.runInput();
    for (const answer of answers) {
      await vi.waitFor(() => expect(state.pendingPrompt()).toBeDefined());
      state.setInput(answer);
      state.submitPrompt();
    }
    await run;
    await settle();
  };

  const writesTo = (sent: readonly Record<string, unknown>[], path: string) =>
    sent.filter((payload) => payload.action === 'upsertPatch' && payload.path === path);

  it('refuses an scp carried in as guest where guest may not write, sending nothing', async () => {
    const { state, sent } = await bootAtHome();

    await typeAnswering(state, 'scp /etc/passwd guest@localhost:/root/planted', [GUEST_PASSWORD]);

    expect(state.scrollback().map((line) => line.content)).toContain(
      'scp: /root/planted: Permission denied',
    );
    expect(writesTo(sent, '/root/planted')).toEqual([]);
  });

  it('lands an scp carried in as guest where guest may write', async () => {
    const { state, sent } = await bootAtHome();

    await typeAnswering(state, 'scp /etc/passwd guest@localhost:/home/guest/carried', [
      GUEST_PASSWORD,
    ]);

    expect(writesTo(sent, '/home/guest/carried')).toEqual([
      expect.objectContaining({ owner: 'guest' }),
    ]);
  });

  it('refuses an ftp put as guest where guest may not write, sending nothing', async () => {
    const { state, sent } = await bootAtHome();

    await typeAnswering(state, 'ftp localhost guest', [GUEST_PASSWORD]);
    expect(state.inFtpSession()).toBe(true);
    state.setInput('put /etc/passwd /root/planted');
    await state.runInput();

    expect(state.scrollback().at(-1)?.content).toBe(
      '553 Could not create file: /root/planted: Permission denied',
    );
    expect(writesTo(sent, '/root/planted')).toEqual([]);
  });

  it('shows the shell a file scp carried onto the box it stands on', async () => {
    const { state } = await bootAtHome();

    await typeAnswering(state, 'scp /etc/passwd root@localhost:/tmp/carried', ['pw']);
    state.setInput('ls /tmp');
    await state.runInput();

    expect(state.scrollback().at(-1)?.content).toContain('carried');
  });

  it('lets the player read a file of their own that scp carried in as root', async () => {
    const { state } = await bootAtHome();
    state.setInput('echo remember the milk > /tmp/notes.txt');
    await state.runInput();

    await typeAnswering(state, 'scp /tmp/notes.txt root@localhost:/tmp/carried.txt', ['pw']);
    state.setInput('cat /tmp/carried.txt');
    await state.runInput();

    expect(state.scrollback().at(-1)?.content).toBe('remember the milk');
  });

  it('takes a file off the own box over scp from its own journal, asking for no served tree', async () => {
    const { state, sent } = await bootAtHome();
    state.setInput('echo remember the milk > /tmp/notes.txt');
    await state.runInput();

    await typeAnswering(state, 'scp root@localhost:/tmp/notes.txt /tmp/taken.txt', ['pw']);

    expect(writesTo(sent, '/tmp/taken.txt')).toEqual([
      expect.objectContaining({ content: 'remember the milk' }),
    ]);
    expect(sent.map((payload) => payload.action)).not.toContain('resolveCrossPlayerFs');
  });

  it('composes an append on the own box from its journal as it is now', async () => {
    const { state, sent, writtenElsewhere } = await bootAtHome();
    state.setInput('echo one > /tmp/log');
    await state.runInput();
    // The own box is never re-read before a line, so only the append's own re-read
    // can learn of this.
    writtenElsewhere({
      path: '/tmp/log',
      content: 'one\ntwo',
      owner: 'tester',
      permissions: defaultFilePermissions('user'),
    });

    state.setInput('echo three >> /tmp/log');
    await state.runInput();

    expect(writesTo(sent, '/tmp/log').at(-1)).toEqual(
      expect.objectContaining({ content: 'one\ntwo\nthree' }),
    );
    expect(sent.map((payload) => payload.action)).not.toContain('resolveCrossPlayerFs');
  });

  it('composes an append on the own box as it stands when its journal cannot be read', async () => {
    const { state, sent, loseTheJournal } = await bootAtHome();
    state.setInput('echo one > /tmp/log');
    await state.runInput();
    loseTheJournal();

    state.setInput('echo two >> /tmp/log');
    await state.runInput();

    // A read that did not happen is not a box with no edits: composing on the seeded
    // tree would write the file back holding only the new line.
    expect(writesTo(sent, '/tmp/log').at(-1)).toEqual(
      expect.objectContaining({ content: 'one\ntwo' }),
    );
  });

  it('shows the shell a file an ftp put left on the box it stands on', async () => {
    const { state } = await bootAtHome();

    await typeAnswering(state, 'ftp localhost root', ['pw']);
    state.setInput('put /etc/passwd /tmp/put');
    await state.runInput();
    state.setInput('quit');
    await state.runInput();
    await settle();
    state.setInput('ls /tmp');
    await state.runInput();

    expect(state.scrollback().at(-1)?.content).toContain('put');
  });

  const transfersIn = (sent: readonly Record<string, unknown>[]) =>
    sent.filter((payload) => payload.kind === 'ftpTransfer');

  it('itemises a file taken over ftp in the own box’s log, as the account and address of the login', async () => {
    const { state, sent } = await bootAtHome();
    const ownBox = sent.find((payload) => payload.action === 'listPatches')?.machine_id;

    await typeAnswering(state, 'ftp localhost guest', [GUEST_PASSWORD]);
    state.setInput('get /etc/passwd /tmp/taken');
    await state.runInput();
    await settle();

    // The login was answered here, so no session row names the account: the box's own
    // log is told, by the action that recorded the login. The transfer action is for a
    // box a session is held on, and would refuse this one.
    expect(transfersIn(sent)).toEqual([
      expect.objectContaining({
        action: 'appendAuthLog',
        machine_id: ownBox,
        user: 'guest',
        from_ip: '127.0.0.1',
        direction: 'download',
        path: '/etc/passwd',
        bytes: expect.any(Number),
      }),
    ]);
    expect(sent.filter((payload) => payload.action === 'recordFtpTransfer')).toEqual([]);
  });

  it('itemises a file left over ftp on the own box', async () => {
    const { state, sent } = await bootAtHome();

    await typeAnswering(state, 'ftp localhost root', ['pw']);
    state.setInput('put /etc/passwd /tmp/put');
    await state.runInput();
    await settle();

    expect(transfersIn(sent)).toEqual([
      expect.objectContaining({ user: 'root', direction: 'upload', path: '/tmp/put' }),
    ]);
  });
});

/**
 * The wallet's reads go to the ledger, and the ledger is not one of the endpoints the
 * terminal already signs requests to. A wallet typed at the real terminal has to reach
 * it, and has to reach it with nothing of the player's in the request.
 */
describe('a wallet at the terminal asks the ledger', () => {
  afterEach(() => vi.unstubAllGlobals());

  const ESSID = 'ferro-cafe';
  const LAN = generateHomeLan(ESSID);
  const ADDRESS = `jsc${'0123456789abcdef'.repeat(3).slice(0, 40)}`;

  it('sends the address typed to /api/wallet, unsigned, and prints what comes back', async () => {
    vi.resetModules();
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    };
    storage.setItem(CONNECTED_ESSID_KEY, ESSID);
    lanLeaseCacheIn(storage).remember(ESSID, `${LAN.subnet}.77`);
    vi.stubGlobal('localStorage', storage);

    const installed = {
      path: '/usr/bin/wallet',
      content: binaryStub('wallet'),
      owner: 'root',
      permissions: {
        read: ['root', 'user', 'guest'],
        write: ['root'],
        execute: ['root', 'user', 'guest'],
      },
    };
    const askedOfTheLedger: unknown[] = [];
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { body?: string }) => {
        const body = JSON.parse(init?.body ?? '{}') as { payload?: string };
        if (url === '/api/wallet') {
          askedOfTheLedger.push(body);
          return json({ balance: 250, nextSequence: 4 });
        }
        const fields = JSON.parse(body.payload ?? '{}') as Record<string, unknown>;
        return fields.action === 'listPatches'
          ? json({ patches: [installed] })
          : json({ patches: [], sessions: [] });
      }),
    );
    const state = await import('./state.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    const printedBy = async (command: string): Promise<string[]> => {
      const before = state.scrollback().length;
      state.setInput(command);
      await state.runInput();
      return state
        .scrollback()
        .slice(before)
        .map((line) => line.content);
    };
    // The journal that carries the installed binary lands after the boot returns.
    await vi.waitFor(async () => expect(await printedBy('ls /usr/bin')).toContain('wallet'));

    const printed = await printedBy(`wallet balance ${ADDRESS}`);

    expect(printed).toContain(`${ADDRESS}  §250`);
    expect(askedOfTheLedger).toEqual([{ action: 'balance', address: ADDRESS }]);
  });

  it('asks /api/wallet for a history, unsigned, and prints the list that comes back', async () => {
    vi.resetModules();
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    };
    storage.setItem(CONNECTED_ESSID_KEY, ESSID);
    lanLeaseCacheIn(storage).remember(ESSID, `${LAN.subnet}.77`);
    vi.stubGlobal('localStorage', storage);

    const installed = {
      path: '/usr/bin/wallet',
      content: binaryStub('wallet'),
      owner: 'root',
      permissions: {
        read: ['root', 'user', 'guest'],
        write: ['root'],
        execute: ['root', 'user', 'guest'],
      },
    };
    const THIEF = `jsc${'fedcba9876543210'.repeat(3).slice(0, 40)}`;
    const askedOfTheLedger: unknown[] = [];
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    // The ledger's own handler answers, over rows as the table holds them, so what
    // the terminal prints is what the endpoint's answer comes out as.
    const { handleWalletHistory } = await import('../core/wallet/handleWalletHistory.js');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { body?: string }) => {
        const body = JSON.parse(init?.body ?? '{}') as { payload?: string };
        if (url === '/api/wallet') {
          askedOfTheLedger.push(body);
          const answered = await handleWalletHistory(body, {
            findTransfers: async (address) => ({
              data: [
                {
                  from_address: address,
                  to_address: THIEF,
                  amount: 500,
                  created_at: '2026-10-11T14:09:41.5+00:00',
                },
                {
                  from_address: null,
                  to_address: address,
                  amount: 500,
                  created_at: '2026-10-11T14:02:33.123456+00:00',
                },
              ],
              error: null,
            }),
          });
          return json(answered.body);
        }
        const fields = JSON.parse(body.payload ?? '{}') as Record<string, unknown>;
        return fields.action === 'listPatches'
          ? json({ patches: [installed] })
          : json({ patches: [], sessions: [] });
      }),
    );
    const state = await import('./state.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    const printedBy = async (command: string): Promise<string[]> => {
      const before = state.scrollback().length;
      state.setInput(command);
      await state.runInput();
      return state
        .scrollback()
        .slice(before)
        .map((line) => line.content);
    };
    // The journal that carries the installed binary lands after the boot returns.
    await vi.waitFor(async () => expect(await printedBy('ls /usr/bin')).toContain('wallet'));

    const printed = await printedBy(`wallet history ${ADDRESS}`);

    expect(printed).toEqual(
      expect.arrayContaining([
        `2026-10-11 14:09  -§500  to ${THIEF}`,
        '2026-10-11 14:02  +§500  from coinbase',
      ]),
    );
    expect(printed.indexOf(`2026-10-11 14:09  -§500  to ${THIEF}`)).toBeLessThan(
      printed.indexOf('2026-10-11 14:02  +§500  from coinbase'),
    );
    expect(askedOfTheLedger).toEqual([{ action: 'history', address: ADDRESS }]);
  });

  it('signs a send with the wallet’s key, and with nothing of the player’s', async () => {
    vi.resetModules();
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    };
    storage.setItem(CONNECTED_ESSID_KEY, ESSID);
    lanLeaseCacheIn(storage).remember(ESSID, `${LAN.subnet}.77`);
    vi.stubGlobal('localStorage', storage);

    const installed = {
      path: '/usr/bin/wallet',
      content: binaryStub('wallet'),
      owner: 'root',
      permissions: {
        read: ['root', 'user', 'guest'],
        write: ['root'],
        execute: ['root', 'user', 'guest'],
      },
    };
    type Envelope = { readonly payload: string; readonly publicKey: string };
    const balanceReads: unknown[] = [];
    const transfers: Envelope[] = [];
    const playerKeys = new Set<string>();
    // What the terminal wrote to the box, handed back on the next read of its
    // journal as the server would: the wallet `init` makes has to still be there
    // when `send` looks for it.
    const landed: Record<string, unknown>[] = [];
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { body?: string }) => {
        const body = JSON.parse(init?.body ?? '{}') as Partial<Envelope>;
        if (url === '/api/wallet') {
          if (body.payload === undefined) {
            balanceReads.push(body);
            return json({ balance: 500, nextSequence: 4 });
          }
          transfers.push(body as Envelope);
          return json({ ok: true });
        }
        if (body.publicKey !== undefined) playerKeys.add(body.publicKey);
        const fields = JSON.parse(body.payload ?? '{}') as Record<string, unknown>;
        if (fields.action === 'upsertPatch') landed.push(fields);
        return fields.action === 'listPatches'
          ? json({ patches: [installed, ...landed] })
          : json({ patches: [], sessions: [] });
      }),
    );
    const state = await import('./state.js');
    const { handleWalletTransfer } = await import('../core/wallet/handleWalletTransfer.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    const printedBy = async (command: string): Promise<string[]> => {
      const before = state.scrollback().length;
      state.setInput(command);
      await state.runInput();
      return state
        .scrollback()
        .slice(before)
        .map((line) => line.content);
    };
    // The journal that carries the installed binary lands after the boot returns.
    await vi.waitFor(async () => expect(await printedBy('ls /usr/bin')).toContain('wallet'));
    const made = await printedBy('wallet init');
    const own = made.find((line) => line.startsWith('address: '))?.slice('address: '.length);

    const printed = await printedBy(`wallet send ${ADDRESS} 200`);

    expect(printed).toContain(`sent §200 to ${ADDRESS}`);
    expect(balanceReads).toEqual([{ action: 'balance', address: own }]);
    expect(transfers).toHaveLength(1);
    // The ledger's own handler is the judge of who signed: it takes the transfer
    // as coming from the address `init` printed, at the sequence the read gave.
    const moved: unknown[] = [];
    const answered = await handleWalletTransfer(transfers[0], {
      nonceStore: async () => ({ fresh: true }),
      transfer: async (order) => {
        moved.push(order);
        return { data: 'moved', error: null };
      },
    });
    expect(answered.status).toBe(200);
    expect(moved).toEqual([{ from: own, to: ADDRESS, amount: 200, sequence: 4 }]);
    // Every other request the terminal made carried the player's key. This one
    // must not, or the ledger would learn which player spends from which address.
    expect(playerKeys.size).toBeGreaterThan(0);
    expect(playerKeys.has(transfers[0]?.publicKey ?? '')).toBe(false);
    expect(Object.keys(JSON.parse(transfers[0]?.payload ?? '{}') as object).sort()).toEqual([
      'action',
      'amount',
      'nonce',
      'sequence',
      'to',
      'ts',
    ]);
  });
});

/**
 * `mail send` waits on the editor the way `su` waits on its password prompt: the command
 * opens it on a draft and is handed back what the player wrote out. The editor sends
 * nothing itself, so whatever happens to the draft next stays with the command.
 */
describe('a message written in the editor', () => {
  const freshState = async () => {
    vi.resetModules();
    return import('./state.js');
  };

  const DRAFT = { to: 'trin@emailit.io', subject: 'hello there', content: '' };

  it('opens the editor on the draft, titled with who it is to and its subject', async () => {
    const state = await freshState();

    void state.openCompose(DRAFT);

    expect(state.overlayMode()).toMatchObject({
      kind: 'compose',
      title: 'To: trin@emailit.io · Subject: hello there',
      content: '',
    });
  });

  it('hands back the draft as last written out, once the editor closes', async () => {
    const state = await freshState();
    const drafted = state.openCompose(DRAFT);

    expect(await state.saveEditor('first go\n')).toEqual({ ok: true });
    await state.saveEditor('second go\n');
    state.closeOverlay();

    expect(await drafted).toBe('second go\n');
    expect(state.overlayMode()).toBeNull();
  });

  it('hands back nothing when the editor closes with nothing written out', async () => {
    const state = await freshState();
    const drafted = state.openCompose(DRAFT);

    state.closeOverlay();

    expect(await drafted).toBeNull();
  });
});

describe('new mail while the terminal waits at its prompt', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const ESSID = 'BEAN-THERE-WIFI';
  const LAN = generateHomeLan(ESSID);
  const STORE_HOST = LAN.hosts.find(
    (host) =>
      host.kind === 'machine' &&
      readOpenPorts(buildRemoteHostFs(ESSID, host)).some(
        (open) => open.service === SERVICE_CATALOG.redis.service,
      ),
  );
  if (STORE_HOST === undefined) throw new Error(`need a store host on ${ESSID}`);
  const MINUTE = 60_000;
  const NOTICE = 'You have new mail.';

  const listed = (number: number, read: boolean) => ({
    number,
    sender: 'trin@emailit.io',
    subject: `message ${number}`,
    delivered_at: '2026-10-15T09:12:03.123456+00:00',
    read,
  });

  /**
   * A terminal on the player's own box, online, with `mailutils` installed and a saved
   * login in `~/.mailrc`, and an emailit.io that answers with whatever `inbox` holds at
   * the moment it is asked (a 401 when it is `'login_failed'`) and takes every new password.
   * `redis-cli` is installed too, and the café's store lets anyone in. Only `setInterval` is
   * faked, so the check's own requests still resolve; `visible` says whether the tab is
   * on screen. Each earlier test left a terminal of its own listening on the same
   * `document`, so only requests this test's player signed are answered and counted.
   */
  const mailTerminal = async () => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let visible: DocumentVisibilityState = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visible);
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    };
    storage.setItem(CONNECTED_ESSID_KEY, ESSID);
    lanLeaseCacheIn(storage).remember(ESSID, `${LAN.subnet}.77`);
    vi.stubGlobal('localStorage', storage);
    const player = getOrCreateIdentity(storage);

    const everyone = ['root', 'user', 'guest'];
    const journal = [
      {
        path: '/usr/bin/mail',
        content: binaryStub('mail'),
        owner: 'root',
        permissions: { read: everyone, write: ['root'], execute: everyone },
      },
      {
        path: '/usr/bin/redis-cli',
        content: binaryStub('redis-cli'),
        owner: 'root',
        permissions: { read: everyone, write: ['root'], execute: everyone },
      },
      {
        path: '/home/tester/.mailrc',
        content: 'set from=neo@emailit.io\nset password=s3cret\n',
        owner: 'tester',
        permissions: { read: ['root', 'user'], write: ['root', 'user'], execute: [] },
      },
    ];
    const mail = {
      inbox: [listed(1, true)] as ReturnType<typeof listed>[] | 'login_failed',
      asked: 0,
      /** Set to hold every inbox request until it is called. */
      holdUntil: undefined as Promise<void> | undefined,
      /** Set to hold only the next inbox request until it is called. */
      holdNext: undefined as Promise<void> | undefined,
      /** Set to hold the next message opened until it is called. */
      holdRead: undefined as Promise<void> | undefined,
      /** Every new password asked for, with the login that asked. */
      passwds: [] as Record<string, unknown>[],
    };
    const json = (status: number, body: unknown) => ({
      ok: status === 200,
      status,
      json: async () => body,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { body?: string }) => {
        const body = JSON.parse(init?.body ?? '{}') as { payload?: string; publicKey?: string };
        const fields = JSON.parse(body.payload ?? '{}') as Record<string, unknown>;
        if (body.publicKey !== player.publicKeyHex) return json(500, {});
        if (fields.action === 'resolveMail' && fields.op === 'passwd') {
          mail.passwds.push(fields);
          return json(200, { ok: true });
        }
        if (fields.action === 'redisConnect') {
          return json(200, { ok: true, hostname: STORE_HOST.hostname });
        }
        if (fields.action === 'resolveMail' && fields.op === 'read') {
          const held = mail.holdRead;
          mail.holdRead = undefined;
          await held;
          const { number, sender, subject, delivered_at } = listed(Number(fields.number), true);
          const opened = { number, sender, subject, delivered_at, body: 'hi\n' };
          return json(200, { ok: true, message: opened });
        }
        if (fields.action === 'resolveMail' && fields.op === 'list') {
          mail.asked += 1;
          const held = mail.holdNext;
          mail.holdNext = undefined;
          await held;
          await mail.holdUntil;
          return mail.inbox === 'login_failed'
            ? json(401, { error: 'login_failed' })
            : json(200, { ok: true, messages: mail.inbox });
        }
        return fields.action === 'listPatches'
          ? json(200, { patches: journal })
          : json(200, { patches: [], sessions: [] });
      }),
    );
    const state = await import('./state.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    const printed = () => state.scrollback().map((line) => line.content);
    const notices = () => printed().filter((line) => line === NOTICE).length;
    const show = (now: DocumentVisibilityState) => {
      visible = now;
      document.dispatchEvent(new Event('visibilitychange'));
    };
    // The first check runs once the journal holding the login has landed.
    await vi.waitFor(() => expect(mail.asked).toBe(1));
    return { state, mail, printed, notices, show };
  };

  it('checks as the terminal opens, and says nothing when everything is read', async () => {
    const { printed } = await mailTerminal();

    await Promise.resolve();

    expect(printed()).not.toContain(NOTICE);
  });

  it('announces a message that arrives, at the next minute, once', async () => {
    const { mail, notices } = await mailTerminal();

    mail.inbox = [listed(1, true), listed(2, false), listed(3, false)];
    await vi.advanceTimersByTimeAsync(MINUTE / 2);
    expect(mail.asked).toBe(1);
    await vi.advanceTimersByTimeAsync(MINUTE / 2);
    await vi.waitFor(() => expect(notices()).toBe(1));

    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(mail.asked).toBe(3);
    expect(notices()).toBe(1);
  });

  it('leaves whatever is half-typed as it was', async () => {
    const { state, mail, notices } = await mailTerminal();
    state.setInput('cat ~/no');

    mail.inbox = [listed(1, true), listed(2, false)];
    await vi.advanceTimersByTimeAsync(MINUTE);
    await vi.waitFor(() => expect(notices()).toBe(1));

    expect(state.input()).toBe('cat ~/no');
  });

  it('checks nothing while the tab is hidden, and checks at once when it is shown', async () => {
    const { mail, notices, show } = await mailTerminal();

    show('hidden');
    mail.inbox = [listed(1, true), listed(2, false)];
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(mail.asked).toBe(1);

    show('visible');
    await vi.waitFor(() => expect(notices()).toBe(1));
    expect(mail.asked).toBe(2);
  });

  it('holds the notice while the editor is open, and prints it once the prompt is back', async () => {
    const { state, mail, notices } = await mailTerminal();
    void state.openCompose({ to: 'trin@emailit.io', subject: 'hi', content: '' });

    mail.inbox = [listed(1, true), listed(2, false)];
    await vi.advanceTimersByTimeAsync(MINUTE);
    await vi.waitFor(() => expect(mail.asked).toBe(2));
    await Promise.resolve();
    expect(notices()).toBe(0);

    state.closeOverlay();

    expect(notices()).toBe(1);
  });

  it('holds the notice while a command waits at its password prompt', async () => {
    const { state, mail, notices } = await mailTerminal();
    state.setInput('mail passwd');
    const running = state.runInput();
    await vi.waitFor(() => expect(state.pendingPrompt()?.message).toBe('Old password: '));

    mail.inbox = [listed(1, true), listed(2, false)];
    await vi.advanceTimersByTimeAsync(MINUTE);
    await vi.waitFor(() => expect(mail.asked).toBe(2));
    await Promise.resolve();
    expect(notices()).toBe(0);

    state.cancelPrompt();
    await running.catch(() => undefined);

    expect(notices()).toBe(1);
  });

  it('drops a held notice when the list it waited behind showed the message', async () => {
    const { state, mail, printed, notices } = await mailTerminal();
    let answer: () => void = () => undefined;
    mail.holdNext = new Promise((resolve) => {
      answer = resolve;
    });
    state.setInput('mail');
    const running = state.runInput();
    await vi.waitFor(() => expect(mail.asked).toBe(2));

    mail.inbox = [listed(1, true), listed(2, false)];
    await vi.advanceTimersByTimeAsync(MINUTE);
    await vi.waitFor(() => expect(mail.asked).toBe(3));
    await Promise.resolve();
    expect(notices()).toBe(0);

    answer();
    await running;

    expect(printed().at(-1)).toContain('message 2');
    expect(notices()).toBe(0);
  });

  /** Run `mail read <number>` with the message held back until the returned call. */
  const readingHeld = async (
    terminal: Awaited<ReturnType<typeof mailTerminal>>,
    number: number,
  ) => {
    let answer: () => void = () => undefined;
    terminal.mail.holdRead = new Promise((resolve) => {
      answer = resolve;
    });
    terminal.state.setInput(`mail read ${number}`);
    const running = terminal.state.runInput();
    await vi.waitFor(() => expect(terminal.mail.holdRead).toBeUndefined());
    return async () => {
      answer();
      await running;
    };
  };

  it('drops a held notice when the message read is the newest it held', async () => {
    const terminal = await mailTerminal();
    const finish = await readingHeld(terminal, 2);

    terminal.mail.inbox = [listed(1, true), listed(2, false)];
    await vi.advanceTimersByTimeAsync(MINUTE);
    await vi.waitFor(() => expect(terminal.mail.asked).toBe(2));
    await finish();

    expect(terminal.printed()).toContain('Subject: message 2');
    expect(terminal.printed().at(-1)).toBe('hi');
    expect(terminal.notices()).toBe(0);
  });

  it('keeps a held notice when the message read is older than what arrived', async () => {
    const terminal = await mailTerminal();
    const finish = await readingHeld(terminal, 1);

    terminal.mail.inbox = [listed(1, true), listed(2, false)];
    await vi.advanceTimersByTimeAsync(MINUTE);
    await vi.waitFor(() => expect(terminal.mail.asked).toBe(2));
    await finish();

    const readAt = terminal.printed().indexOf('Subject: message 1');
    expect(readAt).toBeGreaterThan(-1);
    expect(terminal.printed().indexOf(NOTICE)).toBeGreaterThan(readAt);
  });

  it('holds the notice at a sub-shell prompt, and prints it back at the shell', async () => {
    const { state, mail, notices } = await mailTerminal();
    state.setInput(`redis-cli ${STORE_HOST.ip}`);
    await state.runInput();
    expect(state.subShellPrompt()).toBe('redis> ');

    mail.inbox = [listed(1, true), listed(2, false)];
    await vi.advanceTimersByTimeAsync(MINUTE);
    await vi.waitFor(() => expect(mail.asked).toBe(2));
    await Promise.resolve();
    expect(notices()).toBe(0);

    state.setInput('quit');
    await state.runInput();

    expect(notices()).toBe(1);
  });

  it('prints one notice for mail found by two checks while it was held', async () => {
    const { state, mail, notices } = await mailTerminal();
    void state.openCompose({ to: 'trin@emailit.io', subject: 'hi', content: '' });

    mail.inbox = [listed(1, true), listed(2, false)];
    await vi.advanceTimersByTimeAsync(MINUTE);
    await vi.waitFor(() => expect(mail.asked).toBe(2));
    mail.inbox = [listed(1, true), listed(2, false), listed(3, false)];
    await vi.advanceTimersByTimeAsync(MINUTE);
    await vi.waitFor(() => expect(mail.asked).toBe(3));
    await Promise.resolve();
    state.closeOverlay();

    expect(notices()).toBe(1);
  });

  it('keeps a different line found while one is held, and prints both in order', async () => {
    const { state, mail, printed } = await mailTerminal();
    void state.openCompose({ to: 'trin@emailit.io', subject: 'hi', content: '' });

    mail.inbox = [listed(1, true), listed(2, false)];
    await vi.advanceTimersByTimeAsync(MINUTE);
    await vi.waitFor(() => expect(mail.asked).toBe(2));
    mail.inbox = 'login_failed';
    await vi.advanceTimersByTimeAsync(MINUTE);
    await vi.waitFor(() => expect(mail.asked).toBe(3));
    await Promise.resolve();
    state.closeOverlay();

    expect(printed().slice(-2)).toEqual([NOTICE, 'mail: login failed for neo@emailit.io']);
  });

  it('checks on one timer after the game is started again', async () => {
    const { state, mail } = await mailTerminal();

    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    await vi.waitFor(() => expect(mail.asked).toBe(2));
    await vi.advanceTimersByTimeAsync(2 * MINUTE);

    expect(mail.asked).toBe(4);
  });

  it('changes the password at emailit.io when the player types mail passwd', async () => {
    const { state, mail } = await mailTerminal();
    const answer = async (asked: string, typed: string) => {
      await vi.waitFor(() => expect(state.pendingPrompt()?.message).toBe(asked));
      state.setInput(typed);
      state.submitPrompt();
    };

    state.setInput('mail passwd');
    const running = state.runInput();
    await answer('Old password: ', 's3cret');
    await answer('New password: ', 'n3wer');
    await answer('Retype new password: ', 'n3wer');
    await running;

    expect(mail.passwds).toMatchObject([
      { op: 'passwd', handle: 'neo', password: 's3cret', newPassword: 'n3wer' },
    ]);
  });

  it('never announces a message the player has already listed', async () => {
    const { state, mail, printed, notices } = await mailTerminal();

    mail.inbox = [listed(1, true), listed(2, false)];
    state.setInput('mail');
    await state.runInput();
    expect(printed().join('\n')).toContain('message 2');
    await vi.advanceTimersByTimeAsync(MINUTE);
    await vi.waitFor(() => expect(mail.asked).toBe(3));
    await Promise.resolve();

    expect(notices()).toBe(0);
  });

  it('starts no check while another is still waiting on emailit.io', async () => {
    const { mail, show } = await mailTerminal();
    let answer: () => void = () => undefined;
    mail.holdUntil = new Promise((resolve) => {
      answer = resolve;
    });

    await vi.advanceTimersByTimeAsync(MINUTE);
    show('visible');
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(mail.asked).toBe(2);

    answer();
    mail.holdUntil = undefined;
    await vi.advanceTimersByTimeAsync(MINUTE);
    await vi.waitFor(() => expect(mail.asked).toBe(3));
  });

  it('says once that the saved login failed, then stops asking with it', async () => {
    const { mail, printed } = await mailTerminal();

    mail.inbox = 'login_failed';
    await vi.advanceTimersByTimeAsync(MINUTE);
    await vi.waitFor(() => expect(printed()).toContain('mail: login failed for neo@emailit.io'));
    await vi.advanceTimersByTimeAsync(3 * MINUTE);

    expect(mail.asked).toBe(2);
    expect(printed().filter((line) => line.startsWith('mail: login failed'))).toHaveLength(1);
  });
});

/**
 * Once a prompt is answered its line stays in the scrollback the way a real terminal
 * leaves it: an answer the player could see while typing stays visible, and a hidden
 * one stays hidden.
 */
describe('a prompt the player has answered', () => {
  afterEach(() => vi.unstubAllGlobals());

  const boot = async () => {
    vi.resetModules();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ patches: [], sessions: [] }),
      })),
    );
    const state = await import('./state.js');
    state.startGame({ machineName: 'box', username: 'tester', rootPassword: 'pw' });
    await vi.waitFor(() => expect(state.promptHost()).toBe('box'));
    return state;
  };

  const answer = async (
    state: typeof import('./state.js'),
    command: string,
    typed: string,
  ): Promise<void> => {
    state.setInput(command);
    const run = state.runInput();
    await vi.waitFor(() => expect(state.pendingPrompt()).toBeDefined());
    state.setInput(typed);
    state.submitPrompt();
    await run;
  };

  it('keeps a visible answer on the line after its label', async () => {
    const state = await boot();

    await answer(state, 'new-game', 'no');

    expect(state.scrollback()).toContainEqual({ kind: 'prompt', content: 'confirm (y/N): no' });
  });

  it('keeps a hidden answer hidden, leaving only its label', async () => {
    const state = await boot();

    await answer(state, 'su', 'wrong-guess');

    expect(state.scrollback()).toContainEqual({ kind: 'prompt', content: 'Password: ' });
    expect(state.scrollback().some((line) => line.content.includes('wrong-guess'))).toBe(false);
  });
});
