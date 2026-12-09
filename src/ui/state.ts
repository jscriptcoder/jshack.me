/**
 * Terminal UI state — module-level Solid signals (per decisions.md D2:
 * module-level signals over Context). The terminal is an app singleton, so
 * the scrollback + input + cwd + patch journal live here, not in a provider.
 *
 * Boot lifecycle: signal DECLARATIONS are module-level (they need no config),
 * but everything config-derived — identity, session, the patch API, cross-tab
 * sync, the real cwd, and the boot journal hydration — is deferred into
 * `startGame(config)`. This keeps importing `state.ts` side-effect-free: a new
 * player's `GameConfig` does not exist at import time (it's typed at the intro
 * screen), so building the session eagerly would crash. The boot gate
 * (`main.tsx`) calls `startGame` once config exists; both the returning-player
 * and just-submitted paths converge on it. See the intro-screen plan.
 *
 * `runInput` is the seam between the DOM and `core/`: it echoes the typed line
 * into the scrollback, materializes the current FS view by replaying the
 * fetched patch journal over the seed base FS, builds a CommandEnv, runs the
 * line through `runCommandLine`, and mirrors the resulting lines back.
 */

import { createEffect, createRoot, createSignal } from 'solid-js';
import {
  asAbsPath,
  asEpochMs,
  type AbsPath,
  type MachineId,
  type UserType,
} from '../core/types.js';
import type {
  PublicAuthParams,
  Identity,
  LogApi,
  PatchApi,
  InnerGatewayAuthParams,
  PublicAuthResult,
  PatchResult,
  ScpReadResult,
  OccupantFetchParams,
  OccupantFetchResult,
  OccupantSweepParams,
  OccupantSweepResult,
  PublicFetchParams,
  PublicFetchResult,
  MailApi,
  MailDraft,
  PublicSweepParams,
  PublicSweepResult,
  ScanApi,
  ZoneTransferRecordParams,
  RemoteAuthParams,
  RemoteAuthResult,
  MysqlConnectParams,
  MysqlStatementParams,
  MysqlStatementResult,
  MysqlConnectResult,
  RedisConnectParams,
  SnmpSetParams,
  SnmpSetResult,
  SnmpWalkParams,
  SnmpWalkResult,
  RedisConnection,
  RedisConnectResult,
  RedisStatementParams,
  RedisStatementResult,
  NcConnectParams,
  NcConnectResult,
  NcInnerGatewayParams,
  NcPublicParams,
  NcPublicResult,
  NcSameLanParams,
  SameLanAuthParams,
  ScanRecordParams,
  Session,
  SuElevateParams,
  PasswdChangeParams,
  PasswdChangeResult,
  RebootEvictResult,
  HydraCrackParams,
  HydraCrackResult,
  ExploitRunParams,
  ExploitRunResult,
  ExploitLocalElevateParams,
  ModeChange,
  AptDowngrade,
  TerminalLine,
  CommandEnv,
  WifiRange,
} from '../core/commands/types.js';
import {
  ALL_EFFECTS_ON,
  needsNeonLook,
  type EffectName,
  type Effects,
} from '../core/theme/effects.js';
import { DEFAULT_THEME_ID, THEMES, type ThemeId } from '../core/theme/themes.js';
import { applyTheme } from './theme/applyTheme.js';
import { FRESH_TAB_FLAG } from './freshTab.js';
import {
  readStoredEffects,
  readStoredTheme,
  storeEffects,
  storeTheme,
} from './themePersistence.js';
import type { GameConfig } from '../core/gameConfig/gameConfig.js';
import type { Directory } from '../core/filesystem/types.js';
import { applyPatches, type Patch } from '../core/filesystem/applyPatches.js';
import { canBoot, type BootReport } from '../core/boot/bootFiles.js';
import { runFirstBoot } from '../core/boot/firstBoot.js';
import { readBootId } from '../core/boot/bootId.js';
import { readRunningProcesses } from '../core/services/pidfile.js';
import { needsFreshTree } from './activeRoot.js';
import { createFsView } from '../core/filesystem/fsView.js';
import { resolveAbsPath } from '../core/filesystem/path.js';
import {
  buildColdStartConnectivity,
  connectedWlan0,
  isOnline,
  LOOPBACK_IPV4,
  type ConnectedWlan0,
  type ConnectivityState,
  type NetworkInterface,
  type WirelessInterface,
} from '../core/network/interfaces.js';
import { parseHttpUrl } from '../core/network/http.js';
import { fetchPageAcrossNetwork, fetchWebPage } from '../core/commands/webPage.js';
import { loginOn } from '../core/emailit/mailrc.js';
import { vantageOf } from '../core/network/vantage.js';
import { isPublicIp } from '../core/generation/ip.js';
import { addressForTarget } from '../core/network/resolveName.js';
import type { FollowOutcome } from './screens/Lynx.js';
import { generateWifi } from '../core/generation/generateWifi.js';
import { startingTown } from '../core/generation/startingTown.js';
import type { WifiNetwork } from '../core/network/wifi.js';
import { carriedCommandRegistry, commandRegistry } from '../core/commands/registry.js';
import { complete, type CompleteAdapter } from '../core/shell/complete.js';
import { runCommandLine } from '../core/shell/runLine.js';
import { commandEchoLine } from '../core/shell/prompt.js';
import { buildCommandEnv, type BuildCommandEnvArgs } from './env.js';
import { homeDirectory } from '../core/sessions/homeDirectory.js';
import { ftpLanding } from '../core/sessions/doorAdmission.js';
import { getPlayerIdentity } from './identity.js';
import { isOwnWorkstation } from '../core/identity/workstation.js';
import { boxHostname } from '../core/generation/lanTopology.js';
import { launchVantage } from '../core/sessions/launchVantage.js';
import {
  createPatchApi,
  fetchOwnPatches,
  readOwnPatches,
  postAuthLog,
  postKernLog,
  recordFtpTransfer,
  recordLanFetch,
  recordPackageDowngrade,
  recordScan,
  recordZoneTransfer,
  type FtpTransferRecord,
  type PackageDowngradeRecord,
  type PatchClientDeps,
} from '../adapters/patchApi.js';
import { createSyncChannel, type SyncChannel } from '../adapters/crossTabSync.js';
import {
  authCreateServerSession,
  authCreateServerSessionInnerGateway,
  ncConnectServer,
  ncConnectServerInnerGateway,
  ncConnectServerPublic,
  ncConnectServerSameLan,
  authCreateServerSessionPublic,
  authCreateServerSessionSameLan,
  authElevateServerSession,
  changeServerPasswd,
  connectDatabase,
  connectStore,
  walkDevice,
  setDeviceOid,
  runDatabaseStatement,
  runStoreStatement,
  crackCredentials,
  runExploit,
  postExploitLocalElevate,
  createServerSession,
  endServerSession,
  rebootServerMachine,
  listServerSessions,
  openServerSessionIds,
  type SessionsClientDeps,
} from '../adapters/sessionsApi.js';
import {
  fetchOccupantPage,
  fetchPublicPage,
  sweepOccupantPaths,
  sweepPublicPaths,
  joinHomeNetwork,
  leaveHomeNetwork,
  openMailInbox,
  readMailMessage,
  sendMail,
  deleteMailMessage,
  changeMailPassword,
  resolveCrossPlayerFs,
  resolveOccupants,
  resolveOccupant,
  resolveSameLan,
  resolveDownHosts,
  resolveOccupiedEssids,
  resolvePublic,
  resolveInnerGateway,
  type NetworkClientDeps,
} from '../adapters/networkApi.js';
import { readBalance, readHistory, sendTransfer } from '../adapters/walletApi.js';
import type { OccupantProjection } from '../core/network/resolveOccupants.js';
import type { HomeNetworkAssignment } from '../core/network/homeNetwork.js';
import { lanLeaseCacheIn } from '../core/network/lanLeaseCache.js';
import { type HistoryNav, idleNav, navigateDown, navigateUp } from '../core/shell/commandHistory.js';
import { homePathFor, seedFs, seedSession } from './seed.js';
import { rehydrateSessionStack } from './sessionRehydrate.js';
import { runFtpLine } from '../core/commands/ftpShell.js';
import { runMysqlLine } from '../core/commands/mysqlShell.js';
import { checkMail, markSeen, type MailWatch } from '../core/commands/mail.js';
import { runRedisLine } from '../core/commands/redisShell.js';
import {
  concernsConnection,
  followConnection,
  persistConnection,
  restoreConnection,
} from './connectionPersistence.js';

// ---- Config-derived game state, assigned once by `startGame`. ----
// `let` (not top-level `const`) precisely because these can't be built at
// import time — they need the player's typed config. Reading them before
// `startGame` is a programming error the `started()` guard surfaces loudly.
let identity: Identity | undefined;
let config: GameConfig | undefined;
let patchClientDeps: PatchClientDeps | undefined;
let sessionsClientDeps: SessionsClientDeps | undefined;
// Pinned to the player's OWN workstation (set once in startGame, never re-pointed
// on an ssh hop): `join` registers the own workstation, and `resolvePublic` signs
// with the constant player identity.
let networkClientDeps: NetworkClientDeps | undefined;
let patchApi: PatchApi | undefined;
let syncChannel: SyncChannel | undefined;
/** Ends the wait for other tabs' WiFi changes, so a restarted game listens once. */
let otherTabsListener: AbortController | undefined;
/** Ends the checks for new mail, so a restarted game checks on one timer. */
let mailChecks: AbortController | undefined;
/** Ends the watch that prints held mail notices, so a restarted game prints each once. */
let disposeMailNotices: (() => void) | undefined;

// The session stack: the active session is the top. `su` pushes a root session;
// `exit` pops. Reactive so the prompt (username + `$`/`#`) reflects the active
// session immediately. Empty until `startGame` seeds the user session.
const [sessionStack, setSessionStack] = createSignal<readonly Session[]>([]);

// The cwd to restore when each pushed session is popped — one entry per push
// (the base login session has none). `pushSession` captures the current cwd
// BEFORE the elevating command moves (su goes to /root), so `exit` returns the
// player to exactly where they were, matching legacy ("restores working
// directory"). Kept in lockstep with the non-base entries of `sessionStack`.
const [returnCwdStack, setReturnCwdStack] = createSignal<readonly AbsPath[]>([]);

const [scrollback, setScrollback] = createSignal<readonly TerminalLine[]>([]);
// How many times the scrollback has been emptied. Anything counting lines to find
// the new ones cannot tell a cleared screen that filled up again from one that only
// grew, unless it can see that a clear happened in between.
const [screenCount, setScreenCount] = createSignal(0);
// Whether the boot banner is still up. It is chrome rather than a scrollback
// line — modelling it as one would make "the banner" a renderable line kind that
// every consumer of the scrollback then has to know about. `clear` takes it down
// for the rest of the session; a reload paints it again, because a player who
// cleared once should still meet the game's name on the next boot.
const [bannerVisible, setBannerVisible] = createSignal(true);

// The palette the terminal is wearing — what the `theme` listing marks. It starts
// at the default and `adoptStoredTheme` replaces it at boot; seeding it from
// storage HERE would make importing this module read storage, which is the
// import-time side effect the tests above pin against.
const [currentTheme, setCurrentTheme] = createSignal<ThemeId>(DEFAULT_THEME_ID);
// Which neon effects the player has on — what the `effects` listing shows, and
// what the HUD and the block cursor ask before they draw. Seeded at boot beside
// the theme, for the same reason.
const [currentEffects, setCurrentEffects] = createSignal<Effects>(ALL_EFFECTS_ON);

/** Whether an effect is on screen: the player has left it on, and the theme wears
 *  the neon look if the effect needs it. What the HUD and the block cursor ask
 *  before drawing. */
export const effectShown = (name: EffectName): boolean =>
  currentEffects()[name] &&
  (!needsNeonLook(name) || THEMES[currentTheme()].neonColors !== undefined);
const [input, setInput] = createSignal('');
const [cwd, setCwd] = createSignal<AbsPath>(asAbsPath('/'));
const [patches, setPatches] = createSignal<readonly Patch[]>([]);
// The SERVER-served filesystem of a box that is not the player's own workstation:
// another player's, an access point's gateway, a machine a network generates. The
// journal behind such a box is every writer's rows at any permission, so its tree
// comes from the server already pruned to the session's tier. Tagged with the machine
// it belongs to so `activeRoot` only serves it for the matching active session; null
// on the own box.
const [servedRoot, setServedRoot] = createSignal<{
  readonly machineId: string;
  readonly tree: Directory;
} | null>(null);

// Placeholder root for a hop whose served tree is still in flight — an empty,
// world-traversable directory. Showing this, and never the player's OWN box, guarantees
// a hop does not flash the filesystem of the machine it left.
const SERVED_LOADING_ROOT: Directory = {
  kind: 'directory',
  owner: 'root',
  perms: { read: ['root', 'user', 'guest'], write: ['root'], execute: ['root', 'user', 'guest'] },
  entries: new Map(),
};
// The workstation's NICs. Seeded from identity at `startGame`; offline at cold
// start (only `lo` has an address). Later arc slices mutate this via airmon-ng/nmcli.
const [connectivity, setConnectivity] = createSignal<ConnectivityState>({
  interfaces: new Map(),
});
// The WiFi access points in range — the latest scan roll. Seeded at `startGame`,
// then refreshed by every `airodump-ng` (a fresh roll, "relocating"); read afterwards
// by aircrack-ng/nmcli. Empty until the game starts.
const [wifiNetworks, setWifiNetworks] = createSignal<readonly WifiNetwork[]>([]);
// The per-scan counter — the varying half of the roll seed, so consecutive scans
// differ. Bumped on every `rescanWifi`.
const [wifiScanIndex, setWifiScanIndex] = createSignal(0);

/** Re-roll the WiFi scan (backs `env.network.rescanWifi`): bump the scan index for
 *  a fresh draw from the town in range, inject the currently-occupied ESSIDs for organic
 *  discovery, show every network leased there, store the roll so aircrack-ng/nmcli read what airodump-ng just showed, and
 *  return it. */
const rescanWifi = (range: WifiRange): readonly WifiNetwork[] => {
  const scanIndex = wifiScanIndex() + 1;
  setWifiScanIndex(scanIndex);
  const roll = generateWifi({
    seedPubkeyHex: requireIdentity().publicKeyHex,
    scanIndex,
    town: range.town,
    occupiedEssids: range.occupiedEssids,
    leasedEssids: range.leasedEssids,
  });
  setWifiNetworks(roll);
  return roll;
};

/** Replace one interface in the connectivity signal (read-modify-write of a
 *  single Map entry). Backs `env.setInterface`, which airmon-ng/nmcli call. A
 *  `wlan0` change also mirrors its association to localStorage so an nmcli
 *  connect/disconnect is durable across reloads (see `connectionPersistence`). */
const setInterface = (name: string, iface: NetworkInterface): void => {
  setConnectivity((previous) => ({
    interfaces: new Map(previous.interfaces).set(name, iface),
  }));
  if (name === 'wlan0') persistConnection(localStorage, iface);
};

// Shell history: in-memory only (resets on reload, per legacy parity). The
// nav cursor tracks where ArrowUp/Down recall sits plus the draft to restore.
const [commandHistory, setCommandHistory] = createSignal<readonly string[]>([]);
const [historyNav, setHistoryNav] = createSignal<HistoryNav>(idleNav());

// The full-screen app currently holding the screen, or null in normal command
// mode. Set by `executeLine` on a `mode_change`; cleared when the app exits
// (nano's Ctrl-X, the browser's q). Module-level so the `Terminal` screen swaps
// to the overlay reactively.
//
// ONE signal rather than one per app: what is on screen is a single question,
// and two apps open at once is a state nothing should be able to represent. The
// `Extract` keeps it honest about which apps have a screen — a `mode_change`
// kind with no overlay yet cannot be assigned here.
//
// A message being written for `mail` is the one overlay no `mode_change` opens: the
// command that opened it is still running, waiting on `resolve`, so it is no app the
// terminal hands the screen to and forgets. It edits in the same nano, with no file
// behind it.
type ComposeOverlay = {
  readonly kind: 'compose';
  readonly title: string;
  readonly content: string;
  /** The draft as last written out, or null while it never has been. */
  readonly written: string | null;
  readonly resolve: (draft: string | null) => void;
};

export type OverlayMode =
  | Extract<ModeChange, { readonly kind: 'nano' | 'lynx' | 'author' }>
  | ComposeOverlay;

const [overlayMode, setOverlayMode] = createSignal<OverlayMode | null>(null);

// The ftp session the terminal is holding, or null. Deliberately NOT an
// `OverlayMode`: ftp has no screen. It is a SUB-SHELL over the same terminal, so
// while it is set the typed line is answered by the ftp command map instead of the
// registry, and the prompt reads `ftp>`. The shell underneath is untouched — same
// hop chain, same cwd, same tier — which is what `quit` hands straight back.
const [ftpSession, setFtpSession] = createSignal<Session | null>(null);

// Where the player is standing ON THE TARGET, and that machine's journal. Both are
// SEPARATE from `cwd`/`patches`, which keep following the shell: the ftp session is
// beside the shell rather than above it, so the two working directories move
// independently and neither box's writes leak into the other's tree.
const [ftpCwd, setFtpCwd] = createSignal<AbsPath>(asAbsPath('/'));
const [ftpPatches, setFtpPatches] = createSignal<readonly Patch[]>([]);

// And the SERVER-served tree of the ftp target when it is another player's box —
// a second `servedRoot`, for the same reason `ftpPatches` is a second journal: the
// shell's follows the ACTIVE session, and an ftp session is beside it, not above it.
// Untagged, unlike the shell's: exactly one ftp session is held at a time and entering
// one clears this, so the only way a tree for the wrong box could arrive is a late
// answer — which `refreshFtpServedRoot` drops by session id.
const [ftpServedRoot, setFtpServedRoot] = createSignal<Directory | null>(null);

// The database connection the terminal is holding, or null. A sub-shell like ftp's,
// and for the same reason: while it is set the typed line is answered by the SQL
// parser instead of the registry, and the prompt reads `mysql>`. What is held is the
// credential rather than a session id, because this door mints no row — every
// statement re-sends it, which is what keeps the connection reaching no filesystem.
const [mysqlConnection, setMysqlConnection] = createSignal<MysqlConnectParams | null>(null);

export { ftpSession };

/** The prompt the terminal shows while a database connection is held — replacing the
 *  shell's wholesale, as `ftp>` does: at `mysql>` the cwd and tier would name a
 *  machine the player is no longer typing at, and one this door cannot read at all. */
export const inMysqlSession = (): boolean => mysqlConnection() !== null;

/** What the terminal shows while a connection is held. */
export const MYSQL_PROMPT = 'mysql> ';

/** Hold an opened connection (backs `env.mysql.enter`). No cwd, no journal and no
 *  tree to pull: a database connection reaches no filesystem, so there is nothing
 *  here but the credential the next statement will re-send. */
const enterMysqlSession = (connection: MysqlConnectParams): void => {
  setMysqlConnection(connection);
};

/** Drop it (backs `env.mysql.leave`). Nothing to end server-side, because nothing was
 *  ever opened there — unlike `leaveFtpSession`, which closes a real row. */
const leaveMysqlSession = (): void => {
  setMysqlConnection(null);
};

// The key-value store connection the terminal is holding, or null. Same shape as the
// database one above and holding even less: an address and a port, because this door
// has no credential to hold. While it is set the typed line goes to the store parser
// instead of the registry, and the prompt reads `redis>`.
const [redisConnection, setRedisConnection] = createSignal<RedisConnection | null>(null);

export const inRedisSession = (): boolean => redisConnection() !== null;

/** What the terminal shows while a store connection is held. Bare, as legacy's was and
 *  as the real client's is — safe to be bare because the target is named in the
 *  scrollback at connect time and every statement echoes back under this prompt. */
export const REDIS_PROMPT = 'redis> ';

/** Hold an opened connection (backs `env.redis.enter`). No cwd, no journal and no
 *  session row: the whole of what a store connection IS lives in this signal. */
const enterRedisSession = (connection: RedisConnection): void => {
  setRedisConnection(connection);
};

/** Drop it (backs `env.redis.leave`). Nothing to end server-side — there was never a
 *  row, and no credential either. */
const leaveRedisSession = (): void => {
  setRedisConnection(null);
};

/** The prompt the terminal shows: an ftp session replaces it wholesale rather than
 *  decorating it, because at `ftp>` the cwd and tier on the shell prompt would name
 *  a machine the player is no longer typing at. */
export const inFtpSession = (): boolean => ftpSession() !== null;

/** What the terminal shows while an ftp session is held. */
export const FTP_PROMPT = 'ftp> ';

/** The prompt of the sub-shell the player is typing at, or null at the shell itself.
 *
 *  The LIVE prompt and the scrollback ECHO both read this, so the two cannot disagree
 *  about which machine a line was typed at. They did: the echo knew only about `ftp`,
 *  so every statement sent to a database was scrolled back under `user@host:cwd` —
 *  naming the one box that connection reaches no filesystem on. The next sub-shell
 *  gets its prompt right in both places by being added here once.
 */
export const subShellPrompt = (): string | null => {
  if (inMysqlSession()) return MYSQL_PROMPT;
  if (inRedisSession()) return REDIS_PROMPT;
  if (inFtpSession()) return FTP_PROMPT;
  return null;
};

/** Hold an authenticated ftp session (backs `env.ftp.enter`), landing on the target
 *  where the login lands and pulling that machine's journal so the box
 *  shows the state it is actually in, not the state it was generated in. */
const enterFtpSession = (session: Session): void => {
  setFtpSession(session);
  setFtpCwd(ftpLanding(session));
  setFtpPatches([]);
  setFtpServedRoot(null);
  void refreshFtpTree(session);
};

/** Drop it and end the server row (backs `env.ftp.leave`). Fire-and-forget: the
 *  player is back at their shell either way, and a row left active is swept on the
 *  next boot. */
const leaveFtpSession = (): void => {
  const ending = ftpSession();
  setFtpSession(null);
  setFtpPatches([]);
  setFtpServedRoot(null);
  if (sessionsClientDeps !== undefined && ending !== null) {
    void endServerSession(sessionsClientDeps, ending.id);
  }
};

// The name of the command currently executing, or null when the shell is idle.
// Drives the busy bar that stands in for the prompt while a command runs — set
// for the WHOLE of `executeLine`, so every awaited server round-trip inside a
// command counts as busy, not just a streamed one.
const [runningCommand, setRunningCommand] = createSignal<string | null>(null);

/** The command running INSIDE the one that was submitted — a script's `nmap`,
 *  say — or null when none is. Kept apart from `runningCommand` rather than
 *  overwriting it, so releasing a child restores the host's own name without
 *  core/ having to know what that name was. */
const [childCommand, setChildCommand] = createSignal<string | null>(null);

/** The label for the busy bar, or null when the prompt should be live. A command
 *  blocked on an interactive prompt (su's password) is still running, but it is
 *  waiting on the PLAYER — so the prompt wins and stays typeable. A child wins when
 *  there is one: a script's `nmap` is what is actually taking the time, and `node`
 *  for the whole run tells the player nothing. Falling back rather than being
 *  overwritten is what restores `node` between calls. */
export const busyLabel = (): string | null =>
  pendingPrompt() ? null : (childCommand() ?? runningCommand());

/** What the shell is waiting on, as the page tells whatever reads it. A full-screen
 *  program holds the keyboard whatever the shell beneath it is doing, so it is asked
 *  about first. */
export type ShellState = 'ready' | 'busy' | 'question' | 'editor' | 'browser' | 'card';

const OVERLAY_STATE: Record<OverlayMode['kind'], ShellState> = {
  nano: 'editor',
  compose: 'editor',
  lynx: 'browser',
  author: 'card',
};

export const shellState = (): ShellState => {
  const overlay = overlayMode();
  if (overlay !== null) return OVERLAY_STATE[overlay.kind];
  if (pendingPrompt()) return 'question';
  return busyLabel() === null ? 'ready' : 'busy';
};

export {
  bannerVisible,
  childCommand,
  currentEffects,
  currentTheme,
  cwd,
  input,
  overlayMode,
  runningCommand,
  screenCount,
  scrollback,
  setInput,
  setOverlayMode,
};

/** The active session (top of stack), or undefined before `startGame`. */
const activeSession = (): Session | undefined => sessionStack().at(-1);

/** The active session, or a clear error if the game hasn't been started.
 *  Internal accessor so the rest of the module reads a defined value. */
const requireSession = (): Session => {
  const active = activeSession();
  if (active === undefined) throw new Error('startGame must be called before using the terminal');
  return active;
};

/** Push a new active session (backs `env.pushSession`). `su` pushes root; the
 *  prompt + tier reflect it on the next command because the stack is reactive.
 *  Captures the current cwd first so the matching `exit` can restore it. */
const pushSession = (next: Session): void => {
  const parent = activeSession();
  setReturnCwdStack((previous) => [...previous, cwd()]);
  setSessionStack((previous) => [...previous, next]);
  // Persist the pushed session so it survives a refresh. Fire-and-forget alongside
  // the optimistic stack update — the adapter swallows errors, so a network hiccup
  // never breaks the switch. ONLY own-workstation sessions are created here: a
  // session on any other machine (an `ssh` hop, or a `su` typed there) is
  // already created server-side by its OWN auth round-trip (authCreateSession /
  // suElevate), which MUST validate the credential before the row exists — creating
  // it again here would just 403 against the own-workstation gate. The base login
  // session is seeded directly in `startGame`, never through here.
  if (
    sessionsClientDeps !== undefined &&
    identity !== undefined &&
    isOwnWorkstation(next.machineId, identity.publicKeyHex)
  ) {
    void createServerSession(sessionsClientDeps, next, parent?.id ?? null);
  }
  // Re-point the patch client at the now-active machine. An ssh hop swaps the
  // journal to the remote host; an su (same machine) just re-stamps owner/tier.
  rebindPatchClient();
};

/** The player's wireless interface, or null when the box has none. Three readers
 *  ask the same narrowing question — which network they are on, which address they
 *  are reaching from, and whether a fetch was aimed at their own box — so the
 *  question is answered once here. */
const wireless = (): WirelessInterface | null => {
  const wlan0 = connectivity().interfaces.get('wlan0');
  return wlan0 !== undefined && wlan0.kind === 'wireless' ? wlan0 : null;
};

/** The player's own workstation id — the base (bottom) session's machine, stable
 *  across `su`/`ssh` hops. The FS dispatch compares the active session against it
 *  to decide own-tree vs remote-tree. */
const ownWorkstationId = (): string => {
  const base = sessionStack()[0];
  if (base === undefined)
    throw new Error('ownWorkstationId read before startGame seeded the stack');
  return base.machineId;
};

/** Whether `machineId` is read as a tree the server builds and prunes to the tier the
 *  session holds: every machine but the player's own workstation. The one box this
 *  client rebuilds is the one whose journal it is entitled to, and that is its own.
 *  A served box has no journal here: the rows behind it are raw, the server refuses
 *  them to everybody but an owner, and nothing on this side would replay them. */
const isServedBox = (machineId: string): boolean =>
  !isOwnWorkstation(machineId, requireIdentity().publicKeyHex);

/** The player's own workstation with `journal` replayed over it. */
const ownRoot = (journal: readonly Patch[]): Directory =>
  applyPatches(seedFs(requireConfig(), requireIdentity()), journal);

/** The filesystem tree the ACTIVE session operates on: the player's own workstation,
 *  rebuilt here with its journal (`patches()`) replayed, or the tree the server
 *  served for the box a hop landed on. Until that tree arrives a hop shows an empty
 *  root, never the player's own box. */
const activeRoot = (): Directory => {
  const session = requireSession();
  if (!isServedBox(session.machineId)) return ownRoot(patches());
  const served = servedRoot();
  return served !== null && served.machineId === session.machineId
    ? served.tree
    : SERVED_LOADING_ROOT;
};

/**
 * Record the boot id the box is carrying, the first time this session reads it —
 * and hand back the session that now carries it, so the line about to run is
 * judged against the same reading that was just stored.
 *
 * Once, and never again: every later line compares against this value, and
 * re-stamping would mean the box could change under a session without the session
 * ever disagreeing with it. A reload arrives here too, which is what makes a
 * refresh cost nobody their shell — a row still active when the stack rebuilds is
 * by definition one no reboot closed, so reading the box's id afresh is right.
 *
 * The moment that matters is ARRIVAL, not the first line: a player who breaks in
 * and waits reads the box for the first time only AFTER it went down, and would
 * stamp the new id as if they had always held it — walking away evicted, unevicted,
 * with their commands quietly missing because the box now serves them the
 * externally-observable allowlist. So the tree acquisition that follows every hop
 * calls this as soon as it has that box's tree in hand, and the line-by-line call
 * is what covers a session that reached the prompt by some other road.
 *
 * The bottom of the stack is left alone. The base login was never a session row,
 * so no reboot can end it and nothing may evict the player from their own box —
 * stamping it would hand `reboot` on your own machine the power to throw you out
 * of your own login shell.
 */
const observeBootId = (session: Session): Session => {
  if (session.bootId !== undefined) return session;
  if (sessionStack().length <= 1) return session;
  const stamped: Session = { ...session, bootId: readBootId(activeRoot()) };
  setSessionStack((previous) =>
    previous.map((entry) => (entry.id === stamped.id ? stamped : entry)),
  );
  return stamped;
};

/** The tree an ftp session addresses: the TARGET's, in the state it is actually in
 *  rather than the state it was generated in. Held apart from `activeRoot` on purpose
 *  — the shell and the ftp session are two machines at once, and one `root()` could
 *  only ever be one of them.
 *
 *  A door on the player's own box is rebuilt here with its journal replayed. Any other
 *  target is materialized by the server, and this shows an EMPTY listing until that
 *  lands. Answering with the player's OWN base instead would be a listing of the wrong
 *  box that looks like a listing of the right one. */
const ftpRoot = (session: Session): Directory =>
  isServedBox(session.machineId)
    ? (ftpServedRoot() ?? SERVED_LOADING_ROOT)
    : ownRoot(ftpPatches());

/** The address the player is reaching the remote box FROM — their own leased LAN
 *  address. Null off-network, which the server renders as `unknown` rather than
 *  inventing a client. */
const localAddress = (): string | null => wireless()?.ipv4 ?? null;

/** The remote half of the env, present only while a session is held: without one
 *  there is nothing to bind, and `buildCommandEnv` supplies the empty tree that
 *  says so. */
const ftpBinding = (): Pick<
  BuildCommandEnvArgs,
  'ftpSessionId' | 'ftpFs' | 'onFtpCwdChange' | 'onFtpWrite' | 'onFtpTransfer'
> => {
  const session = ftpSession();
  if (session === null) return {};
  return {
    // A login to the player's own box was answered here, with no server row to ask
    // after — the same reason its transfer line goes to the own box's log below.
    ...(session.fromIp === undefined ? { ftpSessionId: session.id } : {}),
    ftpFs: createFsView(ftpRoot(session), { userType: session.userType, cwd: ftpCwd }),
    onFtpCwdChange: setFtpCwd,
    // The SHIPPED patch client, pointed at the target and stamped with the account
    // the credential bought — which is the whole of what `put` needed: the endpoint
    // that already refuses an ssh session writing above its tier refuses this one on
    // the same evidence, having never been told a door was involved.
    onFtpWrite: (path, content, options) => writeToFtpTarget(session, path, content, options),
    // The command names the file and the direction; WHICH box and from WHERE are
    // added here, off the session it could not have opened by itself. The box the
    // shell is standing on rides along too: on another player's machine the reported
    // address is not evidence, and that is what the server derives one from.
    //
    // A login to the player's own box was answered here, so the server holds no row to
    // read the account from and refuses the transfer action. Its line goes where its
    // login's went: the own box's log, told who and from where.
    onFtpTransfer: ({ direction, path, bytes }) =>
      session.fromIp === undefined
        ? void recordFtpTransferFn({
            machineId: session.machineId,
            direction,
            path,
            bytes,
            callerMachineId: requireSession().machineId,
          })
        : void log.appendAuthLog({
            kind: 'ftpTransfer',
            machineId: session.machineId,
            user: session.username,
            fromIp: session.fromIp,
            direction,
            path,
            bytes,
          }),
  };
};

/** Authenticate an ssh login server-side (backs `env.ssh.authenticate`). Degrades
 *  to a network error before `startGame` wires the sessions client. */
const sshAuthenticate = (params: RemoteAuthParams): Promise<RemoteAuthResult> =>
  sessionsClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : authCreateServerSession(sessionsClientDeps, params);

/** Authenticate an ftp login server-side (backs `env.ftp.authenticate`) — the same
 *  endpoint `ssh` uses, asked for an `ftp`-kind row. Degrades to a network error
 *  before `startGame` wires the sessions client. */
const ftpAuthenticate = (params: RemoteAuthParams): Promise<RemoteAuthResult> =>
  sessionsClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : authCreateServerSession(sessionsClientDeps, params, 'ftp');

/** Authenticate a CROSS-PLAYER ssh login server-side (backs `env.ssh.authenticatePublic`).
 *  Degrades to a network error before `startGame` wires the sessions client. */
const sshAuthenticatePublic = (params: PublicAuthParams): Promise<PublicAuthResult> =>
  sessionsClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : authCreateServerSessionPublic(sessionsClientDeps, params);

/** Authenticate a CROSS-PLAYER ftp login server-side (backs `env.ftp.authenticatePublic`)
 *  — the same endpoint `ssh` reaches, asked for an `ftp`-kind row against whatever the
 *  named port forwards to. Degrades to a network error before `startGame` wires the
 *  sessions client. */
const ftpAuthenticatePublic = (params: PublicAuthParams): Promise<PublicAuthResult> =>
  sessionsClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : authCreateServerSessionPublic(sessionsClientDeps, params, 'ftp');

/** Authenticate a SAME-WiFi ftp login server-side (backs `env.ftp.authenticateSameLan`)
 *  — the same round-trip `ssh` uses, asked for an `ftp`-kind row. Degrades to a network
 *  error before the sessions client is wired. */
const ftpAuthenticateSameLan = (params: SameLanAuthParams): Promise<PublicAuthResult> =>
  sessionsClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : authCreateServerSessionSameLan(sessionsClientDeps, params, 'ftp');

/** Authenticate a SAME-WiFi LAN ssh login server-side (backs `env.ssh.authenticateSameLan`).
 *  Degrades to a network error before `startGame` wires the sessions client. */
const sshAuthenticateSameLan = (params: SameLanAuthParams): Promise<PublicAuthResult> =>
  sessionsClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : authCreateServerSessionSameLan(sessionsClientDeps, params);

/** Open a backdoor, at whichever gate the address decided (backs `env.nc.*`). No
 *  credential goes out and the user comes back: the pidfile on the far side is what
 *  says who is admitted. Each degrades to a network error before `startGame` wires
 *  the sessions client, exactly as its ssh counterpart does. */
const ncConnect = (params: NcConnectParams): Promise<NcConnectResult> =>
  sessionsClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : ncConnectServer(sessionsClientDeps, params);

const ncConnectPublic = (params: NcPublicParams): Promise<NcPublicResult> =>
  sessionsClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : ncConnectServerPublic(sessionsClientDeps, params);

const ncConnectSameLan = (params: NcSameLanParams): Promise<NcPublicResult> =>
  sessionsClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : ncConnectServerSameLan(sessionsClientDeps, params);

const ncConnectInnerGateway = (params: NcInnerGatewayParams): Promise<NcPublicResult> =>
  sessionsClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : ncConnectServerInnerGateway(sessionsClientDeps, params);

/** Authenticate an ssh login through a NAT forward on the player's own inner gateway
 *  (backs `env.ssh.authenticateInnerGateway`). Degrades to a network error before
 *  `startGame` wires the sessions client. */
const sshAuthenticateInnerGateway = (params: InnerGatewayAuthParams): Promise<PublicAuthResult> =>
  sessionsClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : authCreateServerSessionInnerGateway(sessionsClientDeps, params);

/** Switch user server-side on a box that is not the player's own (backs
 *  `env.su.elevate`). Degrades to a network error before `startGame` wires the
 *  sessions client. */
const suElevate = (params: SuElevateParams): Promise<RemoteAuthResult> =>
  sessionsClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : authElevateServerSession(sessionsClientDeps, params);

/** Change an account's password on a box that is not the player's own (backs
 *  `env.passwd.change`). Degrades to a network error before `startGame` wires the
 *  sessions client, as `suElevate` does. */
const passwdChange = (params: PasswdChangeParams): Promise<PasswdChangeResult> =>
  sessionsClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : changeServerPasswd(sessionsClientDeps, params);

/** End every session the player holds on a machine, because the box went down
 *  under them (backs `env.reboot.evict`). Degrades to a network error before
 *  `startGame` wires the sessions client — and `reboot` shows that failure rather
 *  than swallowing it, so a box that did not really empty never reads as one that
 *  did.
 *
 *  The tree is re-pulled on success so the box the rebooter is looking at is the
 *  one that just came up. It is what makes a Ctrl-C mid-animation resolve itself:
 *  the aborter kept a session the server has already closed, and their next line
 *  finds the new marker and drops them where everyone else evicted by this reboot
 *  lands. One fetch per reboot, not per line — nothing about the priced own-box
 *  claim changes, because this is an act the player explicitly ran. */
const rebootEvict = async (machineId: MachineId): Promise<RebootEvictResult> => {
  if (sessionsClientDeps === undefined) return { ok: false, error: 'network_error' };
  const result = await rebootServerMachine(sessionsClientDeps, machineId);
  if (result.ok) {
    const active = activeSession();
    await (active !== undefined && isServedBox(active.machineId)
      ? refreshServedRoot()
      : refetchPatches());
  }
  return result;
};

/** Which of this terminal's sessions the server still holds open (backs
 *  `env.chain.openSessionIds`). `null` before `startGame` wires the sessions client. */
const chainOpenSessionIds = (): Promise<ReadonlySet<string> | null> =>
  sessionsClientDeps === undefined
    ? Promise.resolve(null)
    : openServerSessionIds(sessionsClientDeps);

/** Crack credentials on a network service server-side (backs `env.hydra.crack`). The
 *  one action reaches every target through the shared server reach, so the client no
 *  longer picks an endpoint by the address. Degrades to a network error before
 *  `startGame` wires the sessions client. */
const hydraCrack = (params: HydraCrackParams): Promise<HydraCrackResult> =>
  sessionsClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : crackCredentials(sessionsClientDeps, params);

/** Fire a CVE at a port on a host the shell's box reaches, server-side (backs
 *  `env.exploit.run`). Degrades to a network error before `startGame` wires the sessions
 *  client — never to `not_vulnerable`, which would blame the target for the client's own
 *  wiring. */
const exploitRun = (params: ExploitRunParams): Promise<ExploitRunResult> =>
  sessionsClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : runExploit(sessionsClientDeps, params);

/** Fire a library CVE on another player's box B holds a session on, server-side (backs
 *  `env.exploit.elevateLocal`). Degrades to a network error before `startGame` wires the
 *  sessions client — never to `not_vulnerable`, which would blame the box for the client's
 *  own wiring. */
const exploitElevateLocal = (params: ExploitLocalElevateParams): Promise<ExploitRunResult> =>
  sessionsClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : postExploitLocalElevate(sessionsClientDeps, params);

/** Open a database on a LAN host server-side (backs `env.mysql.connect`). Before the
 *  client is wired there is no daemon to ask, and `unreachable` is the honest answer:
 *  nothing refused the credential, because nothing was there to hear it. */
const mysqlConnect = (params: MysqlConnectParams): Promise<MysqlConnectResult> =>
  sessionsClientDeps === undefined
    ? Promise.resolve({ ok: false, reason: 'unreachable' })
    : connectDatabase(sessionsClientDeps, params);

/** Run one statement against a LAN host's database (backs `env.mysql.run`). Before
 *  the client is wired there is no daemon to ask, and `lost` is the honest answer:
 *  the prompt closes rather than pretending to hold a connection to nothing. */
const mysqlStatement = (params: MysqlStatementParams): Promise<MysqlStatementResult> =>
  sessionsClientDeps === undefined
    ? Promise.resolve({ kind: 'lost' })
    : runDatabaseStatement(sessionsClientDeps, params);

/** Open a key-value store on a LAN host server-side (backs `env.redis.connect`).
 *  Before the client is wired `unreachable` is the honest answer: nothing was there to
 *  answer, and there was no credential for anything to have refused. */
const redisConnect = (params: RedisConnectParams): Promise<RedisConnectResult> =>
  sessionsClientDeps === undefined
    ? Promise.resolve({ ok: false, reason: 'unreachable' })
    : connectStore(sessionsClientDeps, params);

/** Run one statement against a LAN host's store (backs `env.redis.run`). Degrades to
 *  `lost` the same way the database door's does — the prompt closes rather than
 *  pretending to hold a connection to nothing. */
const redisStatement = (params: RedisStatementParams): Promise<RedisStatementResult> =>
  sessionsClientDeps === undefined
    ? Promise.resolve({ kind: 'lost' })
    : runStoreStatement(sessionsClientDeps, params);

/** Walk a device over SNMP server-side (backs `env.snmp.walk`). Before the client is
 *  wired, silence is the honest answer and the only one this door has. */
const snmpWalk = (params: SnmpWalkParams): Promise<SnmpWalkResult> =>
  sessionsClientDeps === undefined
    ? Promise.resolve({ ok: false })
    : walkDevice(sessionsClientDeps, params);

/** Reconfigure a device over SNMP server-side (backs `env.snmp.set`). Before the client
 *  is wired the device says nothing, which is the one answer this door can give without
 *  a server: claiming a write nobody made would be worse than saying nothing. */
const snmpSet = (params: SnmpSetParams): Promise<SnmpSetResult> =>
  sessionsClientDeps === undefined
    ? Promise.resolve({ ok: false, refusal: null })
    : setDeviceOid(sessionsClientDeps, params);

/** Record an nmap scan server-side (backs `env.scan.record`). Best-effort and a
 *  no-op until `startGame` wires the patch client; the scan stands regardless. */
const recordScanFn = (params: ScanRecordParams): Promise<void> =>
  patchClientDeps === undefined ? Promise.resolve() : recordScan(patchClientDeps, params);

/** Itemise a completed ftp transfer on the target's own `vsftpd.log` (backs
 *  `env.ftp.recordTransfer`). Best-effort and a no-op until `startGame` wires the
 *  patch client; the bytes have moved regardless. */
const recordFtpTransferFn = (transfer: FtpTransferRecord): Promise<void> =>
  patchClientDeps === undefined
    ? Promise.resolve()
    : recordFtpTransfer(patchClientDeps, transfer);

/** Record a package rolled backwards on the box it happened to (backs
 *  `env.apt.recordDowngrade`). Best-effort and a no-op until `startGame` wires the
 *  patch client; the manifest has moved regardless. */
const recordPackageDowngradeFn = (downgrade: PackageDowngradeRecord): Promise<void> =>
  patchClientDeps === undefined
    ? Promise.resolve()
    : recordPackageDowngrade(patchClientDeps, downgrade);

/** Address one reported rollback: the command names only the package and the two
 *  releases, and WHICH box, from WHERE, and when are added here.
 *
 *  The box is the one the shell is STANDING on — a rollback happens where you are,
 *  unlike a transfer, which has a target of its own. The vantage is therefore the hop
 *  BELOW this one: naming the current session would tell the rolled-back box's own log
 *  that the visit came from its own network, which is the one address it can never have
 *  been. Absent at the base session, which the server reads as the player's own home
 *  network — and an `su` elevation is not a hop, so it still resolves to the workstation
 *  underneath it. */
const aptDowngradeRecord = (downgrade: AptDowngrade): PackageDowngradeRecord => {
  const launchedFrom = launchVantage(sessionStack());
  return {
    machineId: requireSession().machineId,
    packageName: downgrade.packageName,
    fromVersion: downgrade.fromVersion,
    toVersion: downgrade.toVersion,
    ...(launchedFrom === undefined ? {} : { callerMachineId: launchedFrom }),
  };
};

/** Whether a door's session would write above its login on the player's OWN box. The
 *  server asks every other box whether a session's tier may make a write, and lets the
 *  owner's writes to their own box through unasked, because a shell there asks the
 *  walker itself. A door logged into the own box has to ask it too, at the tier ITS
 *  login bought, or a guest login over `localhost` writes as whoever the shell already
 *  was. The tree is the shell's: a door reaches the own box only from home, and a
 *  transfer or an `ftp>` prompt never moves the shell off it. */
const writesAboveOwnBoxLogin = (session: Session, path: AbsPath): boolean =>
  session.machineId === ownWorkstationId() &&
  !createFsView(activeRoot(), { userType: session.userType }).canWrite(path).allowed;

/** Write to the machine an ftp session is held on (backs `env.ftp.write`). The
 *  SHIPPED patch client, aimed at the target and stamped with the session's account
 *  and tier — the server gate is reached with no idea a second door exists, which is
 *  the claim the whole door rests on. A landed write re-reads the TARGET, not the
 *  shell, so the next `ls` at the prompt shows the file that just arrived.
 *  Refuses as a network error until `startGame` wires the client: a `put` that
 *  reported success while nothing left would be worse than one that failed. */
const writeToFtpTarget = async (
  session: Session,
  ...args: Parameters<PatchApi['write']>
): Promise<PatchResult> => {
  if (identity === undefined) return { ok: false, error: 'network_error' };
  if (writesAboveOwnBoxLogin(session, args[0])) return { ok: false, error: 'permission_denied' };
  const written = await createPatchApi({
    identity,
    machineId: session.machineId,
    owner: session.username,
    tier: session.userType,
  }).write(...args);
  // The put may have landed on the box the shell stands on: a hop re-reads its tree
  // before every line, but the player's own box never does.
  if (written.ok) {
    void refreshFtpTree(session);
    await refetchPatches();
  }
  return written;
};

/** Authenticate a transfer server-side (backs `env.scp.authenticate`) — the same
 *  endpoint `ssh` and `ftp` reach, asked for an `scp`-kind row. The row is stored
 *  under its own kind while the target's log records an ordinary ssh login, which is
 *  the whole of this door's bargain. */
const scpAuthenticate = (params: RemoteAuthParams): Promise<RemoteAuthResult> =>
  sessionsClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : authCreateServerSession(sessionsClientDeps, params, 'scp');

/** Authenticate a CROSS-PLAYER transfer server-side (backs
 *  `env.scp.authenticatePublic`) — the same endpoint the other two doors reach,
 *  asked for an `scp`-kind row against whatever the forwarded port answers with.
 *  Degrades to a network error before `startGame` wires the sessions client. */
const scpAuthenticatePublic = (params: PublicAuthParams): Promise<PublicAuthResult> =>
  sessionsClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : authCreateServerSessionPublic(sessionsClientDeps, params, 'scp');

/** Authenticate a SAME-WiFi transfer server-side (backs `env.scp.authenticateSameLan`)
 *  — the same round-trip the other doors reach, asked for an `scp`-kind row. */
const scpAuthenticateSameLan = (params: SameLanAuthParams): Promise<PublicAuthResult> =>
  sessionsClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : authCreateServerSessionSameLan(sessionsClientDeps, params, 'scp');

/** Write to the machine a transfer opened a session on (backs `env.scp.write`). The
 *  SHIPPED patch client, aimed at the target and stamped with the account the
 *  credential bought — the same gate an ssh session's write goes through, reached
 *  with no idea a transfer was involved.
 *
 *  Unlike the ftp write there is no target journal to re-pull: the session is retired
 *  on the next line, and nothing looks at that box through it again. Only the shell's
 *  own tree is re-read, for a copy that landed where the shell stands. */
const writeToScpTarget = async (
  session: Session,
  ...args: Parameters<PatchApi['write']>
): Promise<PatchResult> => {
  if (identity === undefined) return { ok: false, error: 'network_error' };
  if (writesAboveOwnBoxLogin(session, args[0])) return { ok: false, error: 'permission_denied' };
  const written = await createPatchApi({
    identity,
    machineId: session.machineId,
    owner: session.username,
    tier: session.userType,
  }).write(...args);
  // A hop re-reads its tree before every line, but the player's own box never does.
  if (written.ok) await refetchPatches();
  return written;
};

/** Make a directory on the machine a transfer opened a session on (backs
 *  `env.scp.mkdir`): the same client, account and own-box guard as the write, so a
 *  directory lands wherever that account could have written a file. */
const mkdirOnScpTarget = async (session: Session, path: AbsPath): Promise<PatchResult> => {
  if (identity === undefined) return { ok: false, error: 'network_error' };
  if (writesAboveOwnBoxLogin(session, path)) return { ok: false, error: 'permission_denied' };
  const made = await createPatchApi({
    identity,
    machineId: session.machineId,
    owner: session.username,
    tier: session.userType,
  }).mkdir(path);
  if (made.ok) await refetchPatches();
  return made;
};

/** The tree a transfer addresses, held for ONE call rather than for a session: a
 *  transfer looks once and is gone, so there is no signal, nothing to refetch, and
 *  nothing for a later write to invalidate.
 *
 *  The player's own box is rebuilt here and its journal replayed over it, the same
 *  composition the ftp session's tree is built from. Any other box is materialized by
 *  the server and pruned to the tier the credential bought before it crosses the wire.
 *  A box the server will not serve reads as unreachable rather than as ours. */
const scpTargetTree = async (session: Session): Promise<Directory | null> => {
  const deps = networkClientDeps;
  if (isServedBox(session.machineId)) {
    return deps === undefined ? null : await resolveCrossPlayerFs(deps, session.machineId);
  }
  return ownRoot(
    await fetchOwnPatches({
      identity: requireIdentity(),
      machineId: session.machineId,
      owner: session.username,
      tier: session.userType,
    }),
  );
};

/** Read one file off the machine a transfer opened a session on (backs
 *  `env.scp.read`), at the tier the credential bought. A tree that never arrived is
 *  OURS to report as a failed round-trip: the file is probably still there, and
 *  saying otherwise sends the player to stop looking for it. */
const readFromScpTarget = async (session: Session, path: AbsPath): Promise<ScpReadResult> => {
  if (identity === undefined) return { ok: false, error: 'network_error' };
  const tree = await scpTargetTree(session);
  if (tree === null) return { ok: false, error: 'network_error' };
  return createFsView(tree, { userType: session.userType, cwd: asAbsPath('/') }).read(path);
};

/** Close the row a transfer opened (backs `env.scp.end`). Fire-and-forget: the bytes
 *  have already moved or already failed, and the command has nothing left to say. */
const endScpSession = (sessionId: string): void => {
  if (sessionsClientDeps === undefined) return;
  void endServerSession(sessionsClientDeps, sessionId);
};

/** Record a zone transfer server-side (backs `env.scan.recordZoneTransfer`). Best-effort
 *  and a no-op until `startGame` wires the patch client; the transfer stands regardless. */
const recordZoneTransferFn = (params: ZoneTransferRecordParams): Promise<void> =>
  patchClientDeps === undefined ? Promise.resolve() : recordZoneTransfer(patchClientDeps, params);

/** Resolve an `nmap <public IP>` cross-player (backs `env.scan.resolvePublic`).
 *  Host-down until `startGame` wires the network client — degrade rather than crash. */
const resolvePublicFn: ScanApi['resolvePublic'] = (target, callerMachineId) =>
  networkClientDeps === undefined
    ? Promise.resolve({ found: false, ports: [] })
    : resolvePublic(networkClientDeps, target, callerMachineId);

/** Fetch a page from behind another player's public IP (backs `env.remote.fetchPublic`).
 *  Before `startGame` wires the network client there is nothing to ask, so the failure is
 *  ours — `network_error`, not a claim that the target is dark.
 *
 *  Every fetch across the network passes here, from `lynx`, a followed link or form, or
 *  `curl`, and from whichever box the shell stands on. That is what lets an answer saying
 *  the player left their network (boarding a ride) take this tab's WiFi down: the card is
 *  the workstation's, never the box the browser runs on. */
const fetchPublicPageFn = async (params: PublicFetchParams): Promise<PublicFetchResult> => {
  if (networkClientDeps === undefined) return { ok: false, error: 'network_error' };
  const fetched = await fetchPublicPage(networkClientDeps, params);
  if (fetched.ok && fetched.left === true) takeWifiDown();
  return fetched;
};

/** Take `wlan0` off its network after the server already took the box off it, exactly as
 *  `nmcli disconnect` does locally. Persisted like any disconnect, so a reload restores no
 *  network. The occupancy is already gone server-side, so nothing is sent. */
const takeWifiDown = (): void => {
  const wlan0 = connectivity().interfaces.get('wlan0');
  if (wlan0?.kind !== 'wireless') return;
  setInterface('wlan0', { ...wlan0, association: null, ipv4: null });
};

/** Open an emailit.io inbox (backs `env.mail.inbox`). Before `startGame` wires the
 *  network client there is nobody to ask, which is our failure and says nothing about
 *  the login. */
const openMailInboxFn: MailApi['inbox'] = (login) =>
  networkClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : openMailInbox(networkClientDeps, login);

/** Open one message, which emailit.io marks read if asked to (backs `env.mail.read`). Unwired, the
 *  failure is ours, as for an inbox. */
const readMailMessageFn: MailApi['read'] = (login, number, options) =>
  networkClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : readMailMessage(networkClientDeps, login, number, options);

/** Send a message from an emailit.io login (backs `env.mail.send`). Unwired, the failure
 *  is ours, as for an inbox. */
const sendMailFn: MailApi['send'] = (login, mail) =>
  networkClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : sendMail(networkClientDeps, login, mail);

/** Delete one message (backs `env.mail.delete`). Unwired, the failure is ours, as for an
 *  inbox. */
const deleteMailMessageFn: MailApi['delete'] = (login, number) =>
  networkClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : deleteMailMessage(networkClientDeps, login, number);

/** Change an emailit.io password (backs `env.mail.passwd`). Unwired, the failure is ours,
 *  as for an inbox. */
const changeMailPasswordFn: MailApi['passwd'] = (login, newPassword) =>
  networkClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : changeMailPassword(networkClientDeps, login, newPassword);

/** Fetch a page from a fellow occupant's box on the network the shell stands on (backs
 *  `env.remote.fetchOccupant`). Before `startGame` wires the network client there is
 *  nobody to ask, which is our failure and says nothing about the address. */
const fetchOccupantPageFn = (params: OccupantFetchParams): Promise<OccupantFetchResult> =>
  networkClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : fetchOccupantPage(networkClientDeps, params);

/** Sweep a path list against a machine behind another player's public IP (backs
 *  `env.remote.sweepPublic`). Same degradation as the fetch: with no network client
 *  there is nobody to ask, so the failure is ours rather than the target's. */
const sweepPublicPathsFn = (params: PublicSweepParams): Promise<PublicSweepResult> =>
  networkClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : sweepPublicPaths(networkClientDeps, params);

/** Sweep a path list against a fellow occupant's box on the network the shell stands
 *  on (backs `env.remote.sweepOccupant`). Same degradation as the fetch of one. */
const sweepOccupantPathsFn = (params: OccupantSweepParams): Promise<OccupantSweepResult> =>
  networkClientDeps === undefined
    ? Promise.resolve({ ok: false, error: 'network_error' })
    : sweepOccupantPaths(networkClientDeps, params);

/** Resolve an own-LAN `nmap <inner gateway IP>` server-side (backs
 *  `env.scan.resolveInnerGateway`). Host-down until `startGame` wires the network
 *  client — degrade rather than crash, like the public-IP scan. */
const resolveInnerGatewayFn: ScanApi['resolveInnerGateway'] = (essid, target, callerMachineId) =>
  networkClientDeps === undefined
    ? Promise.resolve({ found: false, ports: [] })
    : resolveInnerGateway(networkClientDeps, essid, target, callerMachineId);

/** Resolve one NPC sibling's real open ports (backs `env.scan.resolveSameLan`). `null`
 *  before the network client is wired, as the occupant resolver is: the host is listed
 *  with no port table rather than reported down, because we failed to ask. */
const resolveSameLanFn: ScanApi['resolveSameLan'] = (essid, target, callerMachineId) =>
  networkClientDeps === undefined
    ? Promise.resolve(null)
    : resolveSameLan(networkClientDeps, essid, target, callerMachineId);

/** Which boxes on this LAN can no longer boot (backs `env.scan.resolveDownHosts`). None
 *  before the network client is wired: we failed to ask rather than learned an answer. */
const resolveDownHostsFn: ScanApi['resolveDownHosts'] = (essid, callerMachineId) =>
  networkClientDeps === undefined
    ? Promise.resolve([])
    : resolveDownHosts(networkClientDeps, essid, callerMachineId);

/** Resolve one fellow occupant's real open ports (backs `env.scan.resolveOccupant`).
 *  `null` before the network client is wired: the occupant is listed with no port table
 *  rather than reported down, because we failed to ask rather than learned an answer. */
const resolveOccupantFn: ScanApi['resolveOccupant'] = (essid, target, callerMachineId) =>
  networkClientDeps === undefined
    ? Promise.resolve(null)
    : resolveOccupant(networkClientDeps, essid, target, callerMachineId);

/** Resolve the current ESSID's other occupants (backs `env.scan.resolveOccupants`).
 *  Additive — an empty list (here, before the network client is wired) just means an
 *  own-LAN scan with no fellow players, never a failure. */
const resolveOccupantsFn = (
  essid: string,
  callerMachineId?: string,
): Promise<readonly OccupantProjection[]> =>
  networkClientDeps === undefined
    ? Promise.resolve([])
    : resolveOccupants(networkClientDeps, essid, callerMachineId);

/** Fetch what is in wifi range (backs `env.scan.resolveOccupiedEssids`): the town the
 *  player stands in and the ESSID names anyone currently occupies. Before the network
 *  client is wired there is nobody to ask, so the scan stands in the town the key draws
 *  with nothing to discover, never a failure. */
const resolveOccupiedEssidsFn = (): Promise<WifiRange> =>
  networkClientDeps === undefined
    ? Promise.resolve({
        town: startingTown(requireIdentity().publicKeyHex),
        occupiedEssids: [],
        leasedEssids: [],
      })
    : resolveOccupiedEssids(networkClientDeps);

/** Join a home network (backs `env.homeNetwork.join`): register it server-side, which
 *  is what ISSUES the player's address on that LAN. Before the network client is wired
 *  there is nobody to issue one, so the join yields null and the connect reports it —
 *  the client never allocates its own address. */
const joinHomeNetworkFn = (essid: string): Promise<HomeNetworkAssignment | null> =>
  networkClientDeps === undefined
    ? Promise.resolve(null)
    : joinHomeNetwork(networkClientDeps, essid);

/** Leave a home network (backs `env.homeNetwork.leave`, fired by `nmcli disconnect`):
 *  fire-and-forget removal of our occupancy row. A no-op before the network client is
 *  wired (no server to clean up against). */
const leaveHomeNetworkFn = (essid: string): void => {
  if (networkClientDeps !== undefined) leaveHomeNetwork(networkClientDeps, essid);
};

/** Pop the active session (backs `env.popSession`), returning to the one
 *  beneath it and restoring the cwd captured at push time. A no-op at the base
 *  session (nothing pushed) — `exit` already guards on `hopChain`, but the
 *  guard here keeps the stacks consistent if ever called directly. */
const popSession = (): void => {
  if (returnCwdStack().length === 0) return;
  const ending = activeSession();
  setSessionStack((previous) => previous.slice(0, -1));
  setReturnCwdStack((previous) => {
    const restore = previous.at(-1);
    if (restore !== undefined) setCwd(restore);
    return previous.slice(0, -1);
  });
  // End the popped session server-side so the de-elevation survives a refresh.
  // Fire-and-forget alongside the optimistic pop; the base login session is
  // guarded out above (empty returnCwdStack) and has no server row anyway.
  if (sessionsClientDeps !== undefined && ending !== undefined) {
    void endServerSession(sessionsClientDeps, ending.id);
  }
  // Re-point the patch client at the machine we dropped back to (swaps the
  // journal back to the own box when leaving a remote ssh host).
  rebindPatchClient();
};

// A pending interactive prompt (su's masked password; later ssh/ftp/…). While
// set, the terminal masks input as needed and routes the next submitted line to
// `resolve` instead of running a command; Ctrl-C `reject`s it.
type PendingPrompt = {
  readonly message: string;
  readonly masked: boolean;
  readonly resolve: (value: string) => void;
  readonly reject: (reason?: unknown) => void;
};
const [pendingPrompt, setPendingPrompt] = createSignal<PendingPrompt | undefined>();

export { pendingPrompt };

/** Backs `env.prompt`: returns a promise resolved when the player submits the
 *  next line (or rejected on Ctrl-C). */
const requestPrompt = (opts: {
  readonly message: string;
  readonly masked: boolean;
}): Promise<string> =>
  new Promise<string>((resolve, reject) => {
    setPendingPrompt({ message: opts.message, masked: opts.masked, resolve, reject });
  });

/** Submit the pending prompt with the current input line (Enter while a prompt
 *  is active). Leaves the line in scrollback as the player saw it: the label
 *  followed by the answer, except a masked answer, which is never written. */
export const submitPrompt = (): void => {
  const pending = pendingPrompt();
  if (pending === undefined) return;
  const value = input();
  setInput('');
  setPendingPrompt(undefined);
  const echoed = pending.masked ? pending.message : `${pending.message}${value}`;
  setScrollback((previous) => [...previous, { kind: 'prompt', content: echoed }]);
  pending.resolve(value);
};

/** Cancel the pending prompt (Ctrl-C) — rejects so the awaiting command unwinds. */
export const cancelPrompt = (): void => {
  const pending = pendingPrompt();
  if (pending === undefined) return;
  setInput('');
  setPendingPrompt(undefined);
  pending.reject(new DOMException('prompt cancelled', 'AbortError'));
};

/** The deferred-reload delay (ms) for `reset`: long enough that the command's
 *  `Resetting game...` line renders before the page tears down. */
const RESET_RELOAD_MS = 400;

/** Backs `env.resetGame` (the `reset` command). Wipe ALL client-persisted state
 *  — identity, game config, and the saved connection all live in `localStorage`,
 *  the whole origin is the game — so the next boot regenerates a fresh Ed25519
 *  identity and shows the intro screen. The reload is deferred a beat so the
 *  command's `Resetting game...` line paints first. */
const resetGame = (): void => {
  localStorage.clear();
  setTimeout(() => window.location.reload(), RESET_RELOAD_MS);
};

/** Reactive prompt host (machine name) + username for the UI. The host reflects
 *  the ACTIVE session's machine: your own box for the base/`su` sessions, the
 *  remote host's name after an `ssh` hop — both recovered from the session's
 *  `machine_id` (`name-suffix`). Falls back to the typed config before
 *  `startGame` (the boot gate ensures that never happens in practice). */
/** The name of the box the shell stands on, as a scan of it shows: a gateway's comes
 *  from the network that makes it, since its id is a hash with no name in it. */
export const promptHost = (): string => {
  const session = activeSession();
  return session === undefined
    ? (config?.machineName ?? 'workstation')
    : boxHostname(session.machineId, session.essid);
};
export const promptUsername = (): string => activeSession()?.username ?? config?.username ?? 'user';
/** Active tier — drives the prompt symbol (`#` for root after `su`, else `$`). */
export const promptTier = (): UserType => activeSession()?.userType ?? 'user';

/** Whether the workstation can reach a network at all. Reactive, for the HUD. */
export const linkOnline = (): boolean => isOnline(connectivity());

/** The wlan0 the player is connected through, with its network and address, or
 *  null when there is none. Reactive, for the HUD; `followLink` asks it too. */
export const connectedWireless = (): ConnectedWlan0 | null =>
  connectedWlan0({
    isOnline: linkOnline,
    interfaces: () => [...connectivity().interfaces.values()],
  });

/** Re-pull the ACTIVE machine's journal and replace the local view. A late result
 *  is dropped if the player has since hopped to another machine — a journal belongs
 *  to exactly one box, so the answer for the box we left must never paint over the
 *  one we now stand on (`refreshServedRoot` guards its own fetch the same way).
 *  Without this, a hop's two back-to-back refetches can land out of order and leave
 *  a foreign tree in `patches()` — which `nano`, saving the WHOLE buffer, would then
 *  write back over the real file. */
const refetchPatches = async (): Promise<void> => {
  const deps = patchClientDeps;
  if (deps === undefined || isServedBox(deps.machineId)) return;
  const journal = await fetchOwnPatches(deps);
  if (patchClientDeps?.machineId !== deps.machineId) return;
  setPatches(journal);
};

/** Backs `env.fs.reload`: read this machine again and hand back the tree it is now. The
 *  player's own box re-pulls its journal; any other box re-pulls the tree the server
 *  serves.
 *
 *  The siblings either side are fire-and-forget and take an empty answer for a failed
 *  read, which is right when nothing is about to be composed from it. This one is
 *  called by a writer that IS about to write a whole file back, so a read that did not
 *  happen must leave the tree exactly as it was: treating an unreachable server as a
 *  box with no edits would hand that writer an empty file to overwrite the real one
 *  with. */
const reloadActiveRoot = async (): Promise<Directory> => {
  const deps = patchClientDeps;
  if (deps === undefined) return activeRoot();
  if (isServedBox(deps.machineId)) {
    const tree =
      networkClientDeps === undefined
        ? null
        : await resolveCrossPlayerFs(networkClientDeps, deps.machineId);
    // Tagged with the machine it was read from, so it can only ever be shown there.
    if (tree !== null) setServedRoot({ machineId: deps.machineId, tree });
    return activeRoot();
  }
  const result = await readOwnPatches(deps);
  if (result.ok && patchClientDeps?.machineId === deps.machineId) setPatches(result.patches);
  return activeRoot();
};

/** Pull the TARGET's journal for an ftp session — a SECOND journal, held beside the
 *  shell's, because the two machines are addressed at once and `patches()` follows
 *  the shell. A late answer for a session the player has since quit is dropped: it
 *  belongs to a binding that no longer exists. */
const refetchFtpPatches = async (session: Session): Promise<void> => {
  if (identity === undefined) return;
  const journal = await fetchOwnPatches({
    identity,
    machineId: session.machineId,
    owner: session.username,
    tier: session.userType,
  });
  if (ftpSession()?.id !== session.id) return;
  setFtpPatches(journal);
};

/** Pull the TARGET's server-materialized tree for an ftp session on a box that is not
 *  the player's own, pruned to the tier the credential bought. A failure clears it, so the prompt
 *  keeps showing an empty listing rather than the intruder's own files. Late answers
 *  are dropped on the same rule the journal uses. */
const refreshFtpServedRoot = async (session: Session): Promise<void> => {
  const deps = networkClientDeps;
  if (deps === undefined) return;
  const tree = await resolveCrossPlayerFs(deps, session.machineId);
  if (ftpSession()?.id !== session.id) return;
  setFtpServedRoot(tree);
};

/** Re-read the box an ftp session is held on, from whichever source its tree is built
 *  from: the player's own box is rebuilt locally with its journal replayed, and any
 *  other is SERVED whole. Branched rather than doubled — pulling both would pay a round
 *  trip for an answer that is thrown away, and refreshing only the other one leaves the
 *  prompt looking at a tree the box no longer has. */
const refreshFtpTree = async (session: Session): Promise<void> =>
  isServedBox(session.machineId)
    ? await refreshFtpServedRoot(session)
    : await refetchFtpPatches(session);

/** Rebuild the hop chain from the server's active sessions so a `su` elevation
 *  survives a refresh. Replays the persisted (pushed) sessions onto the base
 *  login `seed`. A no-rows result leaves the synchronous defaults (`[seed]`,
 *  home cwd) untouched, so the common cold-boot path costs nothing extra. */
const rehydrateSessions = async (seed: Session): Promise<void> => {
  const deps = sessionsClientDeps;
  if (deps === undefined) return;
  const rows = await listServerSessions(deps);
  if (rows.length === 0) return;
  const rebuilt = rehydrateSessionStack(seed, rows);
  // A parallel session (ftp) belongs to the terminal that opened it, and this
  // boot is proof that terminal is gone. Close it: sessions have no TTL, so an
  // abandoned row would otherwise stay a write grant on someone else's box
  // forever. Fire-and-forget — a boot must not block on the sweep.
  rebuilt.abandoned.forEach((session) => void endServerSession(deps, session.id, 'abandoned'));
  setSessionStack(rebuilt.sessionStack);
  setReturnCwdStack(rebuilt.returnCwdStack);
  setCwd(rebuilt.activeCwd);
  // The rebuilt stack may land on a remote ssh hop — re-point the patch client at
  // it so the remote host's tree, and writes aimed at it, come back on refresh.
  rebindPatchClient();
};

/** The real PatchApi, wrapped so a successful mutation reconciles the local
 *  journal with server truth before the call resolves. The command awaits the
 *  mutation, so the refetched patches are in place before the next line runs. */
const wrapWithRefetch = (inner: PatchApi): PatchApi => {
  const afterWrite =
    <Args extends readonly unknown[]>(method: (...args: Args) => ReturnType<PatchApi['mkdir']>) =>
    async (...args: Args) => {
      const result = await method(...args);
      if (result.ok) {
        await refetchPatches();
        // A hop renders from the SERVER-served tree, not a local journal, so re-pull
        // it after a successful write or the writer wouldn't see its own change until
        // the next line. Self-guards: a no-op clear (no network) on the own box,
        // where the journal already drives the view.
        await refreshServedRoot();
        // Tell other tabs to re-pull — only after our own journal reflects the
        // server-persisted write, so a receiver's refetch sees the new truth.
        // The workstation id is constant, so read it from the (non-reactive)
        // client deps rather than the reactive session.
        const machineId = patchClientDeps?.machineId;
        if (machineId !== undefined) {
          syncChannel?.broadcast({ type: 'patches-changed', machineId });
        }
      }
      return result;
    };
  return {
    write: afterWrite(inner.write),
    remove: afterWrite(inner.remove),
    mkdir: afterWrite(inner.mkdir),
    setDirectoryPermissions: afterWrite(inner.setDirectoryPermissions),
  };
};

/** Re-point the patch client at the ACTIVE session's machine, so writes/reads
 *  target wherever the player currently stands (own box, or a remote ssh host),
 *  and stamp new nodes with the active session's owner + tier. When the active
 *  MACHINE changes (an ssh hop, or the `exit` back), swap the tree: clear the
 *  journal and pull whatever the new machine is read from, so `activeRoot` reflects
 *  the host you're on. A same-machine change on the own box (`su` flips the tier but
 *  not the machine) keeps the journal in place, so it costs no refetch/flicker. */
const rebindPatchClient = (): void => {
  if (identity === undefined) return;
  const active = activeSession();
  if (active === undefined) return;
  const machineChanged = patchClientDeps?.machineId !== active.machineId;
  patchClientDeps = {
    identity,
    machineId: active.machineId,
    owner: active.username,
    tier: active.userType,
  };
  patchApi = wrapWithRefetch(createPatchApi(patchClientDeps));
  if (machineChanged) setPatches([]);
  treeArriving = acquireTree(active, machineChanged).catch(() => undefined);
};

/** The tree of the box the player last moved onto, while it is still on its way.
 *  The next line waits for it: run against the box before its journal is back, a
 *  line on the player's own box would see the bare image, without anything they
 *  installed or wrote there, and an editor would save that emptiness back. */
let treeArriving: Promise<void> = Promise.resolve();

/**
 * Pull whatever tree the now-active session reads from — the own box's journal, or
 * the server-served copy of any other box — and only then record the boot id it was
 * carrying when the player walked in.
 *
 * Each fetch guards itself, so only the one that applies to this machine goes out;
 * the stamp waits for both because a marker read before its source has landed reads
 * as an absence.
 */
const acquireTree = async (entered: Session, machineChanged: boolean): Promise<void> => {
  await Promise.all([
    machineChanged ? refetchPatches() : Promise.resolve(),
    // Fetch (or clear) the served tree for whatever machine we now stand on — a
    // no-op fetch for the own box (self-guarded).
    refreshServedRoot(),
  ]);
  const standing = activeSession();
  // Only if the player is still standing where they were when this began. A tree
  // that arrives after they have hopped on belongs to the box they left, and arming
  // a session from it would point it at the wrong machine.
  if (standing !== undefined && standing.id === entered.id) observeBootId(standing);
};

/** Fetch — or clear — the SERVER-served filesystem for the active session. On any box
 *  that is not the player's own the server returns the tree pre-filtered to the
 *  session's tier; on the own box there is nothing to serve, so it clears to null.
 *  Fire-and-forget from `rebindPatchClient`; any failure clears to null and
 *  `activeRoot` shows an empty root, never the player's own files. A late result is
 *  dropped if the player has since hopped to another machine. */
const refreshServedRoot = async (): Promise<void> => {
  const active = activeSession();
  const deps = networkClientDeps;
  const id = identity;
  if (
    active === undefined ||
    deps === undefined ||
    id === undefined ||
    !isServedBox(active.machineId)
  ) {
    setServedRoot(null);
    return;
  }
  const tree = await resolveCrossPlayerFs(deps, active.machineId);
  if (activeSession()?.machineId !== active.machineId) return;
  setServedRoot(tree === null ? null : { machineId: active.machineId, tree });
};

/** Backs `env.log.appendAuthLog`: posts the `su` event to the server (which
 *  stamps the UTC timestamp + formats the syslog line — the client never
 *  dictates game time), then reconciles the local journal and hints other tabs,
 *  exactly like `wrapWithRefetch` does for a write, so an immediate
 *  `cat /var/log/auth.log` reflects the new entry. */
const log: LogApi = {
  appendAuthLog: async (event) => {
    if (patchClientDeps === undefined) return;
    const result = await postAuthLog(patchClientDeps, event);
    if (!result.ok) return;
    await refetchPatches();
    syncChannel?.broadcast({ type: 'patches-changed', machineId: patchClientDeps.machineId });
  },
  // Backs `env.log.appendKernLog`: posts a `--local` miss crash to the server (which stamps
  // the time + formats the segfault line — the client never dictates game time), then
  // reconciles the local journal and hints other tabs, exactly like `appendAuthLog`, so an
  // immediate `cat /var/log/kern.log` after a miss reflects the new crash line.
  appendKernLog: async (event) => {
    if (patchClientDeps === undefined) return;
    const result = await postKernLog(patchClientDeps, event);
    if (!result.ok) return;
    await refetchPatches();
    syncChannel?.broadcast({ type: 'patches-changed', machineId: patchClientDeps.machineId });
  },
  // The line lands on the box that SERVED the fetch, so only fetching the box the shell
  // stands ON touches the journal the player can read — by its own address, or by
  // loopback (which the fetch reports as `127.0.0.1`). Reconcile just that case, or an
  // immediate `cat /var/log/access.log` would not show the visit they just paid
  // themselves. Refetching after a fetch of a neighbour would re-pull an unchanged journal.
  appendAccessLog: async (fetched) => {
    const deps = patchClientDeps;
    if (deps === undefined) return;
    await recordLanFetch(deps, fetched);
    const servedTheStandingBox =
      fetched.target === LOOPBACK_IPV4 || fetched.target === localAddress();
    if (!servedTheStandingBox) return;
    await refetchPatches();
    syncChannel?.broadcast({ type: 'patches-changed', machineId: deps.machineId });
  },
};

/** Persist the editor buffer to the file currently open in `nano`. Resolves
 *  `isNew` from the live FS view (an absent target is a brand-new file, exactly
 *  like the `>` redirect path) and writes through the ACTIVE machine's patch API
 *  (wrapped with refetch, so an immediate `cat` reflects the save). Returns the
 *  `PatchResult` so the editor can surface a denied/failed save. A null editor or
 *  un-started game degrades to a `no_session` result rather than throwing. */
export const saveEditor = async (
  content: string,
  options?: { readonly overwriteUnseen?: boolean },
): Promise<PatchResult> => {
  const mode = overlayMode();
  // A message has no file to write: writing it out keeps the draft for the command
  // waiting on it, and the latest write-out is the one it is handed.
  if (mode?.kind === 'compose') {
    setOverlayMode({ ...mode, written: content });
    return { ok: true };
  }
  const activePatchApi = patchApi;
  // Saving belongs to the editor: any other app on screen (or none) has no open
  // file to write, which is the same nothing-to-save answer as no session.
  if (mode === null || mode.kind !== 'nano' || activePatchApi === undefined) {
    return { ok: false, error: 'no_session' };
  }
  const fsView = createFsView(activeRoot(), { userType: requireSession().userType, cwd });
  const isNew = fsView.stat(mode.path) === null;
  const result = await activePatchApi.write(mode.path, content, {
    isNew,
    // Forcing the overwrite names NO base rather than a different one: an absent
    // base is the unconditional write `>` and `touch` already use, whereas any
    // base at all — including '' — would be compared and could be refused again.
    ...(options?.overwriteUnseen === true ? {} : { baseContent: mode.content }),
  });
  // Ctrl-O keeps the editor open, so what was just written becomes the base the
  // NEXT write-out is judged against — otherwise a second save would still claim
  // the pre-save content and be refused against the row this one just created.
  // A write still out when the player left the editor must not bring it back.
  const current = overlayMode();
  if (result.ok && current?.kind === 'nano' && current.path === mode.path) {
    setOverlayMode({ kind: 'nano', path: mode.path, content });
  }
  return result;
};

/** Open the editor on a message being written, and wait for it to close (backs
 *  `env.compose`). Resolves with the draft as last written out, or null when it never
 *  was. */
export const openCompose = (draft: MailDraft): Promise<string | null> =>
  new Promise((resolve) => {
    setOverlayMode({
      kind: 'compose',
      title: `To: ${draft.to} · Subject: ${draft.subject}`,
      content: draft.content,
      written: null,
      resolve,
    });
  });

/** Every full-screen app leaves the same way: hand the screen back. A message being
 *  written goes back to the command waiting on it, as it was last written out. */
export const closeOverlay = (): void => {
  const mode = overlayMode();
  setOverlayMode(null);
  if (mode?.kind === 'compose') mode.resolve(mode.written);
};

/** What a server sends when it was asked for something it does not have. The
 *  browser is already open by the time a link is followed, so a 404 is a page to
 *  render rather than a reason to close — and the box logged the miss, exactly as
 *  it logged the hits either side of it. */
const NOT_FOUND_PAGE =
  '<h1>404 Not Found</h1><p>The requested URL was not found on this server.</p>';

/**
 * Follow a link from the page open in the browser, to the absolute `url` the
 * screen resolved it to — or send a form there, when `body` carries one.
 *
 * Goes through the SAME fetch the `lynx` command does, so a followed link reads the
 * tree a typed address would have reached and leaves the same one line behind on the
 * box that answered; a form goes the way `curl -d` sends one. A page, a 404 and a 405
 * all move the reader (all were answers); a host that never answered leaves them where
 * they are with the reason, because nothing was logged and nowhere was visited.
 *
 * Only the browser navigates the browser: with any other app on screen, or none,
 * there is no page to move on from and this opens nothing.
 */
export const followLink = async (url: string, body?: string): Promise<FollowOutcome> => {
  const mode = overlayMode();
  if (mode === null || mode.kind !== 'lynx') {
    return { ok: false, alert: 'lynx: no page is open' };
  }
  const requested = parseHttpUrl(url);
  if (requested === null) {
    return { ok: false, alert: `lynx: (3) URL rejected: ${url}` };
  }
  // The command builds its whole environment to run; a follow travels from the same
  // place the open page did — the box the browser was launched on, which is the session
  // on top of the stack — so a link followed inside a hop's browser stays on the hop.
  const session = activeSession();
  const vantage =
    session === undefined
      ? null
      : vantageOf(session, {
          isOnline: linkOnline,
          interfaces: () => [...connectivity().interfaces.values()],
        });
  if (session === undefined || vantage === null) {
    return { ok: false, alert: 'lynx: (7) Failed to connect — network is unreachable' };
  }
  // Resolved exactly as the `lynx` command resolves what was typed, so a link on a
  // page opened by its domain goes back to the address that domain names.
  const target = {
    ...requested,
    host: await addressForTarget({
      essid: vantage.essid,
      target: requested.host,
      resolveOccupants: (scanned) => resolveOccupantsFn(scanned, session.machineId),
    }),
  };

  // A link off another player's page points at their public address, not into the
  // network the shell stands on — so it goes back out the way the page itself came in.
  // Resolving it locally would answer with a 404 off the wrong box entirely.
  const page = isPublicIp(target.host)
    ? await fetchPageAcrossNetwork({
        program: 'lynx',
        url: target,
        body,
        callerMachineId: session.machineId,
        // Read as the user the browser runs as, on the box it runs on, as `curl` reads it.
        mailLogin: () =>
          loginOn(createFsView(activeRoot(), { userType: session.userType }), session),
        fetchPublic: fetchPublicPageFn,
      })
    : await fetchWebPage({
        root: activeRoot(),
        program: 'lynx',
        url: target,
        vantage,
        body,
        callerMachineId: session.machineId,
        appendAccessLog: (fetched) => log.appendAccessLog(fetched),
        fetchOccupant: fetchOccupantPageFn,
      });
  if (page.kind === 'unreachable') {
    return { ok: false, alert: page.failure.lines.map((line) => line.content).join(' ') };
  }

  setOverlayMode({
    kind: 'lynx',
    url,
    content: page.kind === 'not_found' ? NOT_FOUND_PAGE : page.content,
  });
  return { ok: true };
};

/** Whether the player's OWN workstation can boot — the brick check the boot
 *  screen runs on every entry. Resolves the own-box FS independent of any
 *  rehydrated hop session: the base seed with the OWN machine's shared journal
 *  (every writer's patches, including a cross-player attacker's `/boot`
 *  tombstone) replayed over it, then `canBoot`. Pinned to the base (own-box)
 *  session — "the box you're sitting at is always your workstation", never the
 *  remote you may be ssh'd into. Degrades to bootable before `startGame` wires
 *  identity/config (the boot gate guarantees that never happens in practice) and
 *  on any fetch failure, so a transient error never bricks a healthy box — only a
 *  real tombstone in the journal does.
 *
 *  A box that has never booted gets its starting services here first (`runFirstBoot`),
 *  so the terminal comes up on a box already running them, and the boot screen is told
 *  which services those are. A listener somebody planted is not one: systemd did not
 *  start it, and the boot must not give it away. */
export const resolveBootCheck = async (): Promise<BootReport> => {
  const base = sessionStack()[0];
  if (base === undefined || identity === undefined || config === undefined) {
    return { ok: true, started: [] };
  }
  const ownBox: PatchClientDeps = {
    identity,
    machineId: base.machineId,
    owner: base.username,
    tier: base.userType,
  };
  const seeded = seedFs(config, identity);
  await runFirstBoot({
    identity,
    hostname: config.machineName,
    now: () => asEpochMs(Date.now()),
    // The boot is the system, not the player: what it lays down belongs to root, as it
    // does when root runs `apt install` and starts a daemon by hand.
    patches: createPatchApi({ ...ownBox, owner: 'root', tier: 'root' }),
    readTree: async () => {
      const read = await readOwnPatches(ownBox);
      return read.ok ? applyPatches(seeded, read.patches) : null;
    },
  });
  // So a first boot's services are there at the first prompt.
  await refetchPatches();
  const tree = applyPatches(seeded, await fetchOwnPatches(ownBox));
  const started = readRunningProcesses(tree).flatMap((running) =>
    running.kind === 'service' ? [running.program] : [],
  );
  return { ...canBoot(tree), started };
};

export type StartGameOptions = {
  /** Come up on the player's own box rather than wherever the server says they
   *  are standing. Set only by a terminal `xterm` opened: two tabs sharing one
   *  hop chain means `exit` in either ends a row the other still believes it
   *  holds. Defaults to rehydrating, because every other boot is a reload and a
   *  reload is meant to put the player back where they were. */
  readonly fresh: boolean;
};

/** Start (or restart) the game for a given config. Builds identity, session,
 *  the patch API, and cross-tab sync; sets the cwd to the player's home; and
 *  hydrates the patch journal so reload-durable writes show up immediately.
 *  Idempotent enough for tests: a second call rebuilds cleanly. */
export const startGame = (gameConfig: GameConfig, options?: StartGameOptions): void => {
  config = gameConfig;
  identity = getPlayerIdentity();
  const seed = seedSession(identity, gameConfig);
  setSessionStack([seed]);
  setReturnCwdStack([]);
  // Seed WiFi + connectivity, then rehydrate any persisted connection: a stored
  // ESSID (from a prior nmcli connect) re-derives its address through the join
  // seam so the player comes back online on reload without re-cracking.
  const cold = buildColdStartConnectivity(identity.publicKeyHex);
  // With no server call at boot, the first draw is from the town the key draws: a
  // traveller sees their own town once their first airodump-ng asks where they stand.
  const wifi = generateWifi({
    seedPubkeyHex: identity.publicKeyHex,
    town: startingTown(identity.publicKeyHex),
  });
  setWifiNetworks(wifi);
  setConnectivity(restoreConnection(localStorage, cold));
  // The card is the workstation's, not this tab's, so a connect or disconnect typed in
  // another terminal is this one's too. The browser tells only the tabs that did not
  // make the write, which is exactly the set that needs telling.
  otherTabsListener?.abort();
  otherTabsListener = new AbortController();
  window.addEventListener(
    'storage',
    (event) => {
      if (!concernsConnection(event.key)) return;
      setConnectivity((previous) => followConnection(localStorage, previous));
    },
    { signal: otherTabsListener.signal },
  );

  patchClientDeps = {
    identity,
    machineId: seed.machineId,
    owner: seed.username,
    tier: seed.userType,
  };
  sessionsClientDeps = { identity, machineId: seed.machineId };
  networkClientDeps = {
    identity,
    machineId: seed.machineId,
    gameConfig,
    leaseCache: lanLeaseCacheIn(localStorage),
  };
  patchApi = wrapWithRefetch(createPatchApi(patchClientDeps));

  setCwd(homePathFor(gameConfig.username));
  setScrollback([]);
  setScreenCount((count) => count + 1);
  setBannerVisible(true);
  setPatches([]);
  setCommandHistory([]);
  setHistoryNav(idleNav());
  // A new game comes up at a live prompt: unwind any prompt the previous one was
  // blocked on (rejecting it, so the orphaned command doesn't hang) and drop the
  // busy bar, or the fresh terminal would open masked or spinning.
  cancelPrompt();
  setRunningCommand(null);

  // Cross-tab sync: a write in another tab of this browser (same identity, same
  // workstation) hints us to re-pull the journal, so our next command reflects
  // it without a reload. The BroadcastChannel spec never echoes our own writes
  // back to us, so this can't self-trigger. (Cross-browser via Realtime later.)
  syncChannel?.close();
  syncChannel = createSyncChannel();
  syncChannel.onMessage((message) => {
    // The workstation id is constant (su changes tier, not machine), so compare
    // against the seed session's id — no reactive read needed in this handler.
    if (message.type === 'patches-changed' && message.machineId === seed.machineId) {
      void refetchPatches();
    }
  });

  // Hydrate the journal so reload-durable writes show up immediately. The first check
  // for new mail waits on it: the saved login it asks with lives in that journal.
  startMailChecks(refetchPatches());

  // Rebuild the hop chain so a `su` elevation survives a refresh — unless this
  // terminal was opened by `xterm`, which is meant to start at home.
  if (options?.fresh !== true) void rehydrateSessions(seed);
};

/** ArrowUp recall — recall an older command, capturing the live draft first. */
export const historyUp = (): void => {
  const step = navigateUp(commandHistory(), historyNav(), input());
  setHistoryNav(step.nav);
  setInput(step.value);
};

/** ArrowDown recall — move toward newer commands, restoring the draft at the end. */
export const historyDown = (): void => {
  const step = navigateDown(commandHistory(), historyNav(), input());
  setHistoryNav(step.nav);
  setInput(step.value);
};

/** Adopt the player's stored choice at boot, the theme and its effects: paint them
 *  and seed the signals, in one synchronous step so `main.tsx` can call it BEFORE
 *  the first render and the terminal never appears in the default look first.
 *  Deliberately does not write back — reading a choice is not making one, and a
 *  write here would put a second author on the stored value. */
export const adoptStoredTheme = (): void => {
  const theme = readStoredTheme(localStorage);
  const effects = readStoredEffects(localStorage);
  setCurrentTheme(theme);
  setCurrentEffects(effects);
  applyTheme(theme, effects);
};

/** Switch the terminal's theme (backs `env.setTheme`). Paints the palette and
 *  remembers the choice in ONE place: the moment two callers own either half, a
 *  reload can come up in a colour the screen never showed. */
export const setTheme = (id: ThemeId): void => {
  setCurrentTheme(id);
  applyTheme(id, currentEffects());
  storeTheme(localStorage, id);
};

/** Switch one neon effect (backs `env.setEffect`), painting and remembering it in
 *  one place, as `setTheme` does. Under a plain theme nothing shows, but the choice
 *  is kept for the next neon one. */
export const setEffect = (name: EffectName, on: boolean): void => {
  const effects = { ...currentEffects(), [name]: on };
  setCurrentEffects(effects);
  applyTheme(currentTheme(), effects);
  storeEffects(localStorage, effects);
};

/** Empty the screen (backs `env.clearScreen`, and Ctrl-L straight from the key
 *  handler). Takes the banner down with the scrollback because they occupy the
 *  same screen, and leaves the command history and cwd alone: `clear` in bash
 *  forgets nothing, it only stops showing it. */
export const clearScreen = (): void => {
  setScrollback([]);
  setScreenCount((count) => count + 1);
  setBannerVisible(false);
};

/** Open another terminal (backs `env.openTerminal`). A new tab at the same game,
 *  carrying the flag that tells it to boot on the player's own box instead of
 *  rebuilding this terminal's hop chain — without which two tabs would share one
 *  session stack, and `exit` in either would end a row the other still believes
 *  it holds.
 *
 *  `_blank` rather than a named target: two `xterm`s are two terminals, and a
 *  name would have the second replace the first. */
export const openTerminal = (): void => {
  window.open(`${window.location.origin}?${FRESH_TAB_FLAG}`, '_blank');
};

/** Build a completion adapter over the current FS view + command registry.
 *  Materializes the patched tree exactly as `runInput` does, so completion
 *  reflects mkdir'd dirs and tier permissions. The `AbsPath` brand is applied
 *  here — the pure completer stays string-typed. */
const buildCompleteAdapter = (): CompleteAdapter => {
  const activeSession = requireSession();
  const fsView = createFsView(activeRoot(), {
    userType: activeSession.userType,
    cwd,
  });
  return {
    commandNames: [...commandRegistry.keys()],
    getCommand: (name) => commandRegistry.get(name),
    listPath: (abs) => {
      const result = fsView.list(asAbsPath(abs));
      return result.ok ? result.entries : null;
    },
    isDirectory: (abs) => fsView.stat(asAbsPath(abs))?.kind === 'directory',
    resolvePath: (path) => resolveAbsPath(cwd(), path),
    home: homeDirectory(activeSession),
  };
};

const requireConfig = (): GameConfig => {
  if (config === undefined) throw new Error('startGame must be called before using the terminal');
  return config;
};

/** Tab-complete the token at `cursorPos`. Applies the replacement to the input
 *  signal and, when more than one candidate matches, prints the candidate list
 *  to the scrollback. Returns the new caret index when the line changed (so the
 *  UI can reposition the DOM caret), or null when nothing moved. */
export const tabComplete = (cursorPos: number): number | null => {
  const line = input();
  const outcome = complete(line, cursorPos, buildCompleteAdapter());
  if (outcome.matches.length === 0) return null;

  const changed = outcome.replacement !== line;
  if (changed) setInput(outcome.replacement);
  if (outcome.matches.length > 1) {
    setScrollback((previous) => [...previous, { kind: 'text', content: outcome.displayText }]);
  }
  return changed ? outcome.newCursorPosition : null;
};

// The in-flight command's abort controller, while a (typically streamed)
// command is running. Ctrl-C aborts it via `abortRunning`; cleared when the
// run finishes. Only one command runs at a time (the prompt blocks on it).
let activeRun: AbortController | undefined;

/** Abort the running command (Ctrl-C). Returns whether anything was aborted, so
 *  the UI only swallows the keystroke when there was a command to interrupt
 *  (otherwise Ctrl-C stays a normal copy). */
export const abortRunning = (): boolean => {
  if (activeRun === undefined) return false;
  activeRun.abort();
  return true;
};

/** Serializes command execution: a shell runs ONE command at a time. Each
 *  submission chains after the previous so a fast-typed (or programmatic) second
 *  command runs only AFTER the first fully completes — including its async server
 *  refresh — instead of snapshotting a stale FS view mid-refresh (the
 *  `root: activeRoot()` env is a point-in-time snapshot). Errors are isolated so
 *  one failed command can't poison the chain. Interactive prompts (su/ssh
 *  password) resolve through `submitPrompt`, never here, so they stay responsive
 *  while a command runs. */
let commandChain: Promise<void> = Promise.resolve();

export const runInput = (): Promise<void> => {
  // Capture + clear the input at SUBMIT time so the box frees up immediately and
  // a typed-ahead line is queued (not lost); the echo + run happen in chain order.
  const line = input();
  if (line.trim()) setCommandHistory((previous) => [...previous, line]);
  setHistoryNav(idleNav());
  setInput('');
  const run = commandChain.then(() => executeLine(line));
  // The sequencing chain swallows errors so the NEXT queued command still runs;
  // the returned promise still reflects THIS command's outcome for callers.
  commandChain = run.catch(() => undefined);
  return run;
};

/** The command name to label the busy bar with — the first word of the line, or
 *  null for a blank submission (nothing ran, so nothing is busy). */
const commandNameOf = (line: string): string | null => {
  const name = line.trim().split(/\s+/)[0];
  return name === undefined || name === '' ? null : name;
};

/** The env a line runs in, as the session it runs as: everything a command can reach,
 *  wired to this terminal. The check for new mail builds one too, so it asks exactly
 *  what a typed `mail` would. */
const shellEnv = (session: Session, patches: PatchApi, signal: AbortSignal): CommandEnv =>
  buildCommandEnv({
    identity: requireIdentity(),
    session,
    hostname: promptHost(),
    workstationName: config?.machineName ?? 'workstation',
    root: activeRoot(),
    onFsReload: reloadActiveRoot,
    cwd,
    onCwdChange: setCwd,
    patches,
    log,
    connectivity,
    onInterfaceChange: setInterface,
    onChildCommand: setChildCommand,
    wifiNetworks,
    rescanWifi,
    signal,
    prompt: requestPrompt,
    compose: openCompose,
    onPushSession: pushSession,
    onSshAuthenticate: sshAuthenticate,
    onFtpAuthenticate: ftpAuthenticate,
    onFtpAuthenticatePublic: ftpAuthenticatePublic,
    onFtpAuthenticateSameLan: ftpAuthenticateSameLan,
    onFtpEnter: enterFtpSession,
    onFtpLeave: leaveFtpSession,
    ...ftpBinding(),
    onAptDowngrade: (downgrade) => void recordPackageDowngradeFn(aptDowngradeRecord(downgrade)),
    onScpAuthenticate: scpAuthenticate,
    onScpAuthenticatePublic: scpAuthenticatePublic,
    onScpAuthenticateSameLan: scpAuthenticateSameLan,
    onScpWrite: writeToScpTarget,
    onScpRead: readFromScpTarget,
    onScpMkdir: mkdirOnScpTarget,
    onScpEnd: endScpSession,
    onSshAuthenticatePublic: sshAuthenticatePublic,
    onSshAuthenticateSameLan: sshAuthenticateSameLan,
    onSshAuthenticateInnerGateway: sshAuthenticateInnerGateway,
    onNcConnect: ncConnect,
    onNcConnectPublic: ncConnectPublic,
    onNcConnectSameLan: ncConnectSameLan,
    onNcConnectInnerGateway: ncConnectInnerGateway,
    onSuElevate: suElevate,
    onPasswdChange: passwdChange,
    onRebootEvict: rebootEvict,
    onChainOpenSessionIds: chainOpenSessionIds,
    // Nothing of the player's goes with either read: the ledger answers anyone about any address.
    onWalletBalance: (address) => readBalance({}, address),
    onWalletHistory: (address) => readHistory({}, address),
    // Signed by the key in the order, which is the wallet's. The player's identity is
    // not handed over, so it cannot sign or ride along.
    onWalletTransfer: (order) => sendTransfer({}, order),
    onMailInbox: openMailInboxFn,
    onMailRead: readMailMessageFn,
    onMailSend: sendMailFn,
    onMailDelete: deleteMailMessageFn,
    onMailPasswd: changeMailPasswordFn,
    onMailSeen: (address, highest) => {
      // What a check held back while this command ran is stale once the player has been
      // shown the newest message it was about; a read of an older message leaves it standing.
      const mark = mailWatch.marks.get(address);
      if (mark !== undefined && highest >= mark) setHeldMail([]);
      mailWatch = markSeen(mailWatch, address, highest);
    },
    onMysqlConnect: mysqlConnect,
    onMysqlStatement: mysqlStatement,
    onMysqlEnter: enterMysqlSession,
    onMysqlLeave: leaveMysqlSession,
    onRedisConnect: redisConnect,
    onSnmpWalk: snmpWalk,
    onSnmpSet: snmpSet,
    onRedisStatement: redisStatement,
    onRedisEnter: enterRedisSession,
    onRedisLeave: leaveRedisSession,
    onHydraCrack: hydraCrack,
    onExploitRun: exploitRun,
    onExploitElevateLocal: exploitElevateLocal,
    onScanRecord: recordScanFn,
    onScanRecordZoneTransfer: recordZoneTransferFn,
    onScanResolvePublic: resolvePublicFn,
    onScanResolveInnerGateway: resolveInnerGatewayFn,
    onScanResolveOccupants: resolveOccupantsFn,
    onScanResolveSameLan: resolveSameLanFn,
    onScanResolveDownHosts: resolveDownHostsFn,
    onScanResolveOccupant: resolveOccupantFn,
    onScanResolveOccupiedEssids: resolveOccupiedEssidsFn,
    onHttpFetchPublic: fetchPublicPageFn,
    onHttpFetchOccupant: fetchOccupantPageFn,
    onHttpSweepPublic: sweepPublicPathsFn,
    onHttpSweepOccupant: sweepOccupantPathsFn,
    onHomeNetworkJoin: joinHomeNetworkFn,
    onHomeNetworkLeave: leaveHomeNetworkFn,
    // The sessions below the active one — what `exit` consults to decide
    // whether there's somewhere to drop back to (empty at the base shell).
    hopChain: sessionStack().slice(0, -1),
    onPopSession: popSession,
    onResetGame: resetGame,
    onClearScreen: clearScreen,
    onCurrentTheme: currentTheme,
    onSetTheme: setTheme,
    onCurrentEffects: currentEffects,
    onSetEffect: setEffect,
    onOpenTerminal: openTerminal,
    // `reset` prints its danger warning mid-command via `env.output`, before the
    // confirm prompt — append it straight to scrollback.
    onOutputLine: (line) => setScrollback((previous) => [...previous, line]),
  });

// ---- New mail ----

/** How often a visible terminal checks for new mail. */
const MAIL_CHECK_MS = 60_000;

/** What this terminal has shown of each address's mail, and the saved logins that
 *  failed. In memory only: a reload starts afresh, and announces whatever is unread. */
let mailWatch: MailWatch = { marks: new Map(), stale: new Set() };

/** Whether a check is out at emailit.io; another never starts beside it. */
let mailCheckOut = false;

/** What a check found that the player has not been shown yet, held until the shell's
 *  prompt is idle so it never lands inside an editor, a sub-shell or a password prompt. */
const [heldMail, setHeldMail] = createSignal<readonly TerminalLine[]>([]);

/** Whether the shell sits at its own prompt with nothing in front of it. A password
 *  prompt is never the only thing: it only ever waits inside a command that is running. */
const shellIdle = (): boolean =>
  runningCommand() === null && overlayMode() === null && subShellPrompt() === null;

/**
 * Check for new mail, as `mail` would answer where the shell stands, and hold whatever
 * it says until the prompt is idle.
 *
 * Mail is the one thing a terminal pulls on a timer. Nothing else in the world is
 * polled, so an intruder who types nothing learns nothing; but mail arrives from other
 * players with nobody typing, and a player who had to ask would never hear of it. The
 * check is a pull with the login `~/.mailrc` already holds, every minute and only while
 * the tab is on screen, rather than a push channel the server would have to keep open.
 */
const checkForMail = async (): Promise<void> => {
  const activePatchApi = patchApi;
  const session = activeSession();
  if (mailCheckOut || document.visibilityState !== 'visible') return;
  if (activePatchApi === undefined || session === undefined) return;
  mailCheckOut = true;
  try {
    const env = shellEnv(session, activePatchApi, new AbortController().signal);
    const checked = await checkMail(env, mailWatch);
    // A list typed while the check was out raised marks of its own: keep the higher.
    mailWatch = [...checked.watch.marks].reduce<MailWatch>(
      (watch, [address, highest]) => markSeen(watch, address, highest),
      { ...mailWatch, stale: new Set([...mailWatch.stale, ...checked.watch.stale]) },
    );
    // Held through a long edit, the same notice found twice is still one piece of news.
    setHeldMail((held) => [
      ...held,
      ...checked.lines.filter((line) => !held.some((waiting) => waiting.content === line.content)),
    ]);
  } finally {
    mailCheckOut = false;
  }
};

/** Check for mail now, every minute, and whenever the tab comes back on screen; and
 *  print what a check found once the prompt is idle. Ends whatever a previous game set
 *  going, so a restarted game checks on one timer. */
const startMailChecks = (firstCheck: Promise<void>): void => {
  mailChecks?.abort();
  disposeMailNotices?.();
  mailChecks = new AbortController();
  mailWatch = { marks: new Map(), stale: new Set() };
  setHeldMail([]);

  const timer = setInterval(() => void checkForMail(), MAIL_CHECK_MS);
  mailChecks.signal.addEventListener('abort', () => clearInterval(timer));
  document.addEventListener('visibilitychange', () => void checkForMail(), {
    signal: mailChecks.signal,
  });
  void firstCheck.then(checkForMail);

  createRoot((dispose) => {
    disposeMailNotices = dispose;
    createEffect(() => {
      const held = heldMail();
      if (held.length === 0 || !shellIdle()) return;
      setScrollback((previous) => [...previous, ...held]);
      setHeldMail([]);
    });
  });
};

const executeLine = async (line: string): Promise<void> => {
  // Session + patch client are read at EXECUTION time (chain order), so a queued
  // command sees the state left by the one before it (e.g. an `ssh` hop's session).
  const currentSession = requireSession();
  const activePatchApi = patchApi;
  if (activePatchApi === undefined) throw new Error('startGame must be called before runInput');

  const subShell = subShellPrompt();
  setScrollback((previous) => [
    ...previous,
    subShell !== null
      ? { kind: 'prompt', content: `${subShell}${line}` }
      : commandEchoLine(
          {
            username: currentSession.username,
            host: promptHost(),
            cwd: cwd(),
            userType: currentSession.userType,
          },
          line,
        ),
  ]);

  // Fresh abort controller per run — Ctrl-C aborts it, which rejects the
  // command's `env.sleep` and unwinds a streamed command mid-flight. Claimed the
  // moment the line is echoed, before the box is re-read below: that re-read is a
  // server round-trip, and an idle shell through it would hand the empty prompt
  // back under the echo until the answer landed.
  const controller = new AbortController();
  activeRun = controller;
  setRunningCommand(commandNameOf(line));

  try {
    await treeArriving;
    // A backdoor is the one session that can be taken away while it is being held,
    // and the pidfile that decides it lives on the TARGET — where another player's
    // `kill` lands, on a machine this client is not watching. Re-pull it before the
    // line runs, so the shell asks a box that is current instead of the one the
    // player walked into. This is the whole "pull, not a push": it costs a
    // round-trip only while standing in a backdoor, and no box is polled — an
    // intruder who types nothing learns nothing. (Mail is the one thing a terminal
    // pulls on a timer, and `checkForMail` says why.)
    //
    // Re-pull whatever this box's tree is actually built from, which is not the same
    // answer everywhere: a door on the player's own box rebuilds locally and reads
    // the journal, while one on any other box reads a SERVED tree the server
    // materialized. Refreshing only the journal would leave an intruder asking a
    // stale copy whether their own door is still open, and being told yes for as long
    // as they cared to keep typing.
    //
    // A reboot widened WHICH sessions have to ask. It ends every row on a box in one
    // stroke, including ones no screen is showing, so the marker it leaves behind is
    // the only thing that can reach a shell already standing there — and a tree
    // fetched when the player walked in would never grow one. `needsFreshTree` owns
    // that rule; your own box still asks nothing, which is the claim that has always
    // been priced rather than described.
    if (needsFreshTree(currentSession, ownWorkstationId())) {
      await (isServedBox(currentSession.machineId) ? refreshServedRoot() : refetchPatches());
    }
    // A Ctrl-C while the box was being re-read stops the line before it runs.
    controller.signal.throwIfAborted();

    // Now that the tree is the box's current one, record what it says the boot is —
    // once per session, the first time it looks. Everything after compares against
    // this reading, which is why it is taken here rather than at the door: the doors
    // that reach another player's box get back a machine id and a tier, never a tree,
    // and a session stamped from a tree it had not yet been handed would be stamped
    // from the wrong box.
    const session = observeBootId(currentSession);

    const env = shellEnv(session, activePatchApi, controller.signal);

    // While an ftp session is held the line is answered by the ftp command map, NOT
    // the registry. This refusal is the security boundary of the sub-shell: falling
    // through would run the OUTER shell's `ls`/`cat`/`rm` against the machine the
    // player is standing on while they believe they are addressing the remote.
    // Same refusal one door along: at `mysql>` an outer `cat` would read the box
    // the player is STANDING on while they believe they are addressing the database
    // — and this connection reaches no filesystem at all, so falling through would
    // answer with the one machine the credential bought no access to.
    // The held credential goes with the line, because there is no session row to
    // send instead. Reading it here rather than from the env is also what keeps the
    // sub-shell honest: it cannot run a statement the prompt is not holding.
    const connection = mysqlConnection();
    const store = redisConnection();
    const result =
      connection !== null
        ? await runMysqlLine(env, line, connection)
        : store !== null
          ? await runRedisLine(env, line, store)
          : inFtpSession()
            ? await runFtpLine(env, line)
            : await runCommandLine(env, line, commandRegistry, carriedCommandRegistry);
    if (result.kind === 'sync') {
      setScrollback((previous) => [...previous, ...result.lines]);
      return;
    }
    if (result.kind === 'mode_change') {
      // Only the apps with a screen open one; the rest (nc/ftp/mysql/redis are hops
      // or sub-shells and declare none). `OverlayMode` is pinned to the two that do,
      // so a third `ModeChange` variant fails to compile here rather than opening a
      // blank overlay — which is the protection the runtime narrow used to claim, at
      // the point it actually holds.
      setOverlayMode(result.mode);
      return;
    }
    // Streamed commands (airodump-ng, aircrack-ng) append each line as it arrives, so
    // the terminal fills live rather than all at once.
    for await (const streamed of result.lines) {
      setScrollback((previous) => [...previous, streamed]);
    }
    await result.exitCode();
  } catch (runError) {
    // A Ctrl-C abort rejects the in-flight `env.sleep`: while the lines stream, or
    // earlier, inside `runCommandLine`, when a redirect or a pipe is collecting
    // them — or stops the line before it runs, while the box is being re-read. Either way print a `^C` marker and stop, leaving any partial output
    // on the screen and nothing in the file. Any other error is a real fault.
    if (!controller.signal.aborted) throw runError;
    setScrollback((previous) => [...previous, { kind: 'text', content: '^C' }]);
  } finally {
    activeRun = undefined;
    setRunningCommand(null);
    setChildCommand(null);
  }
};

const requireIdentity = (): Identity => {
  if (identity === undefined) throw new Error('startGame must be called before using the terminal');
  return identity;
};
