/**
 * buildCommandEnv — wire a `CommandEnv` from UI state + adapters.
 *
 * This is the one factory the UI constructs (per core-contracts). It is a
 * pure function: caller passes the current identity, session, FS tree, and
 * cwd (read out of signals at call time); the command sees only `env`.
 *
 * Scope: `fs` and `patches` are wired for real (the patched FS view and the
 * server-backed PatchApi the caller injects). Streaming output and cross-player
 * APIs remain loud stubs until a command actually needs them — silent no-ops
 * would hide missing wiring.
 */

import { asEpochMs, type AbsPath } from '../core/types.js';
import type {
  CommandEnv,
  HomeNetworkApi,
  HopChain,
  Identity,
  LogApi,
  NetworkView,
  OutputSink,
  PatchApi,
  RemoteApi,
  ScanApi,
  Session,
  FsView,
  FtpApi,
  MysqlApi,
  RedisApi,
  SnmpApi,
  ScpApi,
  SshApi,
  NcApi,
  HydraApi,
  ExploitApi,
  SuApi,
  PasswdApi,
  RebootApi,
  ChainApi,
  AptApi,
  WalletApi,
  MailApi,
  TerminalLine,
  WifiRange,
} from '../core/commands/types.js';
import type { Directory } from '../core/filesystem/types.js';
import type { WifiNetwork } from '../core/network/wifi.js';
import { startingTown } from '../core/generation/startingTown.js';
import type { EffectName, Effects } from '../core/theme/effects.js';
import type { ThemeId } from '../core/theme/themes.js';
import { createFsView } from '../core/filesystem/fsView.js';
import {
  isOnline,
  type ConnectivityState,
  type NetworkInterface,
} from '../core/network/interfaces.js';
import { abortableSleep } from './sleep.js';

export type BuildCommandEnvArgs = {
  readonly identity: Identity;
  readonly session: Session;
  /** The machine's short hostname (the player's `GameConfig.machineName`).
   *  Optional here for terse test setups — defaults to `workstation` (the seed
   *  config's name); the UI always passes the real `promptHost()`. */
  readonly hostname?: string;
  /** The player's OWN workstation name, wherever the shell is standing (backs
   *  `env.workstationName`). Optional here for terse test setups — defaults to the
   *  same seed-config name `hostname` does. */
  readonly workstationName?: string;
  readonly root: Directory;
  /** Re-read the machine and hand back its tree as it stands (backs
   *  `env.fs.reload`). Absent — every terse test setup — the view re-reads to the
   *  `root` it was built on, which is what a client with no server behind it holds. */
  readonly onFsReload?: () => Promise<Directory>;
  /** Reader function — called every time `fs.cwd()` runs. Lets the UI's cwd
   *  signal flow through without rebuilding the env per command. */
  readonly cwd: () => AbsPath;
  /** Writer — `cd` calls this to mutate the UI's cwd signal. The UI defines
   *  the storage; `core/` only knows there's a setter. */
  readonly onCwdChange: (path: AbsPath) => void;
  /** The server-backed mutation API (write/remove/mkdir). Injected by the UI
   *  so `env.ts` stays free of the adapter + network concerns. */
  readonly patches: PatchApi;
  /** The server-backed log API (auth.log append). Injected like `patches` — the
   *  UI owns the signed post + journal refetch; `env.ts` stays adapter-free. */
  readonly log: LogApi;
  /** Reader for the current machine's connectivity state — called whenever
   *  `network.interfaces()`/`isOnline()` run, so the UI's connectivity signal
   *  flows through without rebuilding the env per command. */
  readonly connectivity: () => ConnectivityState;
  /** Writer — `airmon-ng`/`nmcli` call this (via `env.setInterface`) to replace
   *  one interface. The UI owns the connectivity signal; `core/` only knows
   *  there's a setter. */
  readonly onInterfaceChange: (name: string, iface: NetworkInterface) => void;
  /** Reader for the WiFi access points in range — the latest scan roll held in
   *  `ui/state`, read by `aircrack-ng`/`nmcli` after `airodump-ng` refreshes it. */
  readonly wifiNetworks: () => readonly WifiNetwork[];
  /** Re-roll the scan from the town in range, injecting the occupied ESSIDs — backs
   *  `network.rescanWifi`. The UI owns the per-scan counter + the wifi signal:
   *  it re-draws, stores the roll (so `wifiNetworks` reflects it), and returns it. */
  readonly rescanWifi: (range: WifiRange) => readonly WifiNetwork[];
  /** The run's abort signal, owned by the UI (`runInput` makes one per command
   *  so Ctrl-C can abort it). Backs both `env.signal` and the abort-aware
   *  `env.sleep`, so aborting stops a streamed command mid-flight. */
  readonly signal: AbortSignal;
  /** The general interactive-input primitive — backs `env.prompt`. The UI shows
   *  a (optionally masked) prompt and resolves with the submitted line, or
   *  rejects on Ctrl-C. Reused by `su` now; ssh/scp/ftp/… later. */
  readonly prompt: (opts: {
    readonly message: string;
    readonly masked: boolean;
  }) => Promise<string>;
  /** The editor a message is written in — backs `env.compose`. The UI opens nano on the
   *  draft and resolves with what was last written out when it closes. */
  readonly compose?: CommandEnv['compose'];
  /** Backs `env.mailSeen` — the terminal's memory of the mail it has shown. */
  readonly onMailSeen?: CommandEnv['mailSeen'];
  /** Writer — `su` (and later ssh/nc) call this (via `env.pushSession`) to push
   *  a new active session onto the stack. The UI owns the session signal. */
  readonly onPushSession: (session: Session) => void;
  /** The sessions BELOW the active one — the return stack `exit` consults to
   *  decide whether there's somewhere to drop back to. Empty at the base login
   *  session. Read out of the session-stack signal at call time. */
  readonly hopChain: HopChain;
  /** Writer — `exit` calls this (via `env.popSession`) to drop the active
   *  session and return to the one beneath it. The UI restores the previous
   *  tier/prompt and working directory. */
  readonly onPopSession: () => void;
  /** The remote-login seam — backs `env.ssh.authenticate`. The UI wires it to the
   *  `authCreateServerSession` adapter (signed `authCreateSession` round-trip).
   *  Optional here for terse test setups; the UI always passes the real one. */
  readonly onSshAuthenticate?: SshApi['authenticate'];
  /** The cross-player remote-login seam — backs `env.ssh.authenticatePublic`. The UI
   *  wires it to the `authCreateServerSessionPublic` adapter (signed
   *  `authCreateSessionPublic` round-trip). Optional here for terse test setups. */
  readonly onSshAuthenticatePublic?: SshApi['authenticatePublic'];
  /** The same-LAN remote-login seam — backs `env.ssh.authenticateSameLan`. The UI wires
   *  it to the `authCreateServerSessionSameLan` adapter (signed `authCreateSessionSameLan`
   *  round-trip). Optional here for terse test setups; the UI always passes the real one. */
  readonly onSshAuthenticateSameLan?: SshApi['authenticateSameLan'];
  /** The inner-gateway forward-login seam — backs `env.ssh.authenticateInnerGateway`. The
   *  UI wires it to the `authCreateServerSessionInnerGateway` adapter (signed
   *  `authCreateSessionInnerGateway` round-trip). Optional here for terse test setups. */
  readonly onSshAuthenticateInnerGateway?: SshApi['authenticateInnerGateway'];
  /** The four backdoor seams — back `env.nc.*`. Each rides the same signed endpoint its
   *  ssh counterpart does, asked for an `nc`-kind row: how far the knock travels is the
   *  gate's business, and what is behind the door is the pidfile's. */
  readonly onNcConnect?: NcApi['connect'];
  readonly onNcConnectPublic?: NcApi['connectPublic'];
  readonly onNcConnectSameLan?: NcApi['connectSameLan'];
  readonly onNcConnectInnerGateway?: NcApi['connectInnerGateway'];
  /** The ftp login seam — backs `env.ftp.authenticate`. The UI wires it to the same
   *  `authCreateSession` round-trip `ssh` uses, asked for an `ftp`-kind row. */
  readonly onFtpAuthenticate?: FtpApi['authenticate'];
  /** The cross-network ftp login seam — backs `env.ftp.authenticatePublic`. Same
   *  round-trip as the ssh one, asked for an `ftp`-kind row and carrying the box the
   *  command is being run from. */
  readonly onFtpAuthenticatePublic?: FtpApi['authenticatePublic'];
  /** The same-LAN and inner-gateway ftp login seams — the same round-trips `ssh` uses,
   *  asked for an `ftp`-kind row and carrying the box the command is run from. */
  readonly onFtpAuthenticateSameLan?: FtpApi['authenticateSameLan'];
  /** Hold/drop the parallel ftp session — the UI owns the signal the `ftp>` prompt
   *  and the sub-shell dispatch both read. */
  readonly onFtpEnter?: FtpApi['enter'];
  readonly onFtpLeave?: FtpApi['leave'];
  /** The server row the held ftp session stands on; absent when there is none. */
  readonly ftpSessionId?: string;
  /** The REMOTE machine's tree at the ftp session's tier, plus the setter for its
   *  own working directory — the second binding `ls`/`cd`/`pwd` address while the
   *  `l`-prefixed trio keeps addressing `root`/`cwd` above. The UI builds the view
   *  (it owns the target's journal); absent it, there is no remote to look at. */
  readonly ftpFs?: FsView;
  readonly onFtpCwdChange?: (path: AbsPath) => void;
  /** Write to the REMOTE box (backs `put`). The UI points the shipped patch client
   *  at the ftp session's machine, so an upload reaches exactly the gate an `ssh`
   *  session's write reaches. Absent it there is no remote to write to. */
  readonly onFtpWrite?: FtpApi['write'];
  /** Report a file crossing the remote box, so its own `vsftpd.log` itemises the
   *  visit in both directions. The UI wires it to the signed `recordFtpTransfer`
   *  round-trip, adding the session and the vantage the command has no business
   *  naming. */
  readonly onFtpTransfer?: FtpApi['recordTransfer'];
  /** Report a package rolled BACKWARDS on the box it happened to, so that box's own
   *  `dpkg.log` records a rollback its owner never ran. The UI wires it to the signed
   *  `recordPackageDowngrade` round-trip, adding the machine and the vantage the
   *  command has no business naming. */
  readonly onAptDowngrade?: AptApi['recordDowngrade'];
  /** The database login seam — backs `env.mysql.connect`. Not the session round-trip
   *  the doors above share: a database connection mints no row, so this validates a
   *  credential against the target's datadir and returns whether it opened. */
  readonly onMysqlConnect?: MysqlApi['connect'];
  /** Hold/drop the `mysql>` prompt — the UI owns the signal the prompt and the
   *  sub-shell dispatch both read. What is held is the credential itself, because
   *  there is no session row to hold instead. */
  readonly onMysqlEnter?: MysqlApi['enter'];
  readonly onMysqlLeave?: MysqlApi['leave'];
  /** One statement, answered server-side — backs `env.mysql.run`. The rendering
   *  happens on the side that can see the whole database, so only its output
   *  crosses the wire. */
  readonly onMysqlStatement?: MysqlApi['run'];
  /** The key-value door's four seams — backs `env.redis`. Shaped exactly like the
   *  database door's above, minus the credential it has and this one does not: a store
   *  answers to one secret or to none, and the secret belongs to the service. */
  readonly onRedisConnect?: RedisApi['connect'];
  readonly onRedisEnter?: RedisApi['enter'];
  readonly onRedisLeave?: RedisApi['leave'];
  readonly onRedisStatement?: RedisApi['run'];
  /** The device door's one seam — backs `env.snmp`. One verb because the read-only
   *  tier can do exactly one thing: ask a device what it is. */
  readonly onSnmpWalk?: SnmpApi['walk'];
  readonly onSnmpSet?: SnmpApi['set'];
  /** The transfer door's three seams — backs `env.scp`. The login is the same
   *  `authCreateSession` round-trip, asked for an `scp`-kind row; the write is the
   *  shipped patch client aimed at whatever machine the session landed on; the end
   *  closes the row the command opened. Session-parameterized rather than bound,
   *  because the session is created and retired inside a single command. */
  readonly onScpAuthenticate?: ScpApi['authenticate'];
  /** The same login for a target reached by its PUBLIC address — which box sits
   *  behind a stranger's forward is the server's to resolve, so this one names the
   *  machine back. */
  readonly onScpAuthenticatePublic?: ScpApi['authenticatePublic'];
  /** The same login for a FELLOW OCCUPANT by LAN IP over shared WiFi — the server names
   *  the owner's machine back. */
  readonly onScpAuthenticateSameLan?: ScpApi['authenticateSameLan'];
  readonly onScpWrite?: ScpApi['write'];
  /** The read half: the target's journal replayed over its generated base, viewed at
   *  the tier the credential bought. Resolved per call rather than held — a transfer
   *  looks once and is gone, so there is no second look to keep fresh. */
  readonly onScpRead?: ScpApi['read'];
  readonly onScpMkdir?: ScpApi['mkdir'];
  readonly onScpEnd?: ScpApi['end'];
  /** The credential-cracking seam — backs `env.hydra.crack`. The UI wires it to the
   *  `crackCredentials` adapter (signed `hydraCrack` round-trip). Optional here for
   *  terse test setups; the UI always passes the real one. */
  readonly onHydraCrack?: HydraApi['crack'];
  /** The exploit seam — backs `env.exploit.run`. The UI wires it to the `runExploit`
   *  adapter (signed `exploitCreateSession` round-trip). Optional here for terse test
   *  setups; the UI always passes the real one. */
  readonly onExploitRun?: ExploitApi['run'];
  /** The local-exploit seam for a box that is not the player's own — backs
   *  `env.exploit.elevateLocal`. The UI wires it to the `postExploitLocalElevate` adapter
   *  (signed `exploitLocalElevate` round-trip). Optional here: only a `msfconsole --local`
   *  typed off the own box calls it, so own-box/test setups leave it unwired (a `--local`
   *  anywhere else without it surfaces the missing wiring). */
  readonly onExploitElevateLocal?: ExploitApi['elevateLocal'];
  /** The `su` seam for a box that is not the player's own — backs `env.su.elevate`.
   *  The UI wires it to the `authElevateServerSession` adapter (signed `suElevate`
   *  round-trip). Optional here: only a `su` typed off the own box calls it, so
   *  own-box/test setups leave it unwired (a `su` elsewhere without it surfaces the
   *  missing wiring). */
  readonly onSuElevate?: SuApi['elevate'];
  /** The `passwd` seam for a box that is not the player's own — backs `env.passwd.change`.
   *  The UI wires it to the `changeServerPasswd` adapter (signed `passwdChange` round-trip).
   *  Optional here: only a `passwd` typed off a FOREIGN box calls it, so own-box/test setups
   *  leave it unwired (a foreign `passwd` without it surfaces the missing wiring). */
  readonly onPasswdChange?: PasswdApi['change'];

  /** Backs `env.reboot.evict` — the signed act that ends the machine's sessions. */
  readonly onRebootEvict?: RebootApi['evict'];
  /** Backs `env.chain.openSessionIds` — which of this terminal's sessions the server
   *  still holds open. */
  readonly onChainOpenSessionIds?: ChainApi['openSessionIds'];
  /** Backs `env.wallet.balance` — the unsigned read of one address off the ledger. */
  readonly onWalletBalance?: WalletApi['balance'];
  /** Backs `env.wallet.history` — the unsigned read of what one address has sent
   *  and received. */
  readonly onWalletHistory?: WalletApi['history'];
  /** Backs `env.wallet.transfer` — coins moved by a transfer the wallet's key signs. */
  readonly onWalletTransfer?: WalletApi['transfer'];
  /** Backs `env.mail.inbox` — an emailit.io inbox opened with a login, signed. */
  readonly onMailInbox?: MailApi['inbox'];
  /** Backs `env.mail.read` — one message opened, and marked read, signed. */
  readonly onMailRead?: MailApi['read'];
  /** Backs `env.mail.send` — a message sent from a login, signed. */
  readonly onMailSend?: MailApi['send'];
  /** Backs `env.mail.delete` — one message deleted, signed. */
  readonly onMailDelete?: MailApi['delete'];
  /** Backs `env.mail.passwd` — an account's password changed, signed. */
  readonly onMailPasswd?: MailApi['passwd'];
  /** The scan-logging seam — backs `env.scan.record`. The UI wires it to the
   *  `recordScan` adapter (signed `nmapScan` round-trip). Optional here for terse
   *  test setups; the UI always passes the real one. */
  readonly onScanRecord?: ScanApi['record'];
  /** The zone-transfer trace seam — backs `env.scan.recordZoneTransfer`. The UI wires it
   *  to the `recordZoneTransfer` adapter (signed `recordZoneTransfer` round-trip). Optional
   *  here for terse test setups; the UI always passes the real one. */
  readonly onScanRecordZoneTransfer?: ScanApi['recordZoneTransfer'];
  /** The cross-player public-IP resolution seam — backs `env.scan.resolvePublic`.
   *  The UI wires it to the `resolvePublicScan` adapter (signed round-trip).
   *  Optional here for terse test setups; the UI always passes the real one. */
  readonly onScanResolvePublic?: ScanApi['resolvePublic'];
  /** The inner-gateway own-LAN resolution seam — backs `env.scan.resolveInnerGateway`.
   *  The UI wires it to the `resolveInnerGateway` adapter (signed round-trip). Optional
   *  here for terse test setups; the UI always passes the real one. */
  readonly onScanResolveInnerGateway?: ScanApi['resolveInnerGateway'];
  /** The same-LAN occupant-read seam — backs `env.scan.resolveOccupants`. The UI wires
   *  it to the `resolveOccupants` adapter (signed round-trip). Optional here: when
   *  absent it defaults to an empty list, since the read is ADDITIVE (an own-LAN scan
   *  still works, it just shows no fellow players) — like `homeNetwork.join`'s fallback. */
  readonly onScanResolveOccupants?: ScanApi['resolveOccupants'];
  /** The fellow-occupant port-resolution seam — backs `env.scan.resolveOccupant`. The
   *  UI wires it to the `resolveOccupant` adapter (signed round-trip). Optional here:
   *  unwired it answers `null`, which the scan renders as a neighbour listed with no
   *  port table rather than as a neighbour who is down. */
  readonly onScanResolveSameLan?: ScanApi['resolveSameLan'];
  readonly onScanResolveDownHosts?: ScanApi['resolveDownHosts'];
  readonly onScanResolveOccupant?: ScanApi['resolveOccupant'];
  /** The organic-discovery occupied-ESSID-names seam — backs
   *  `env.scan.resolveOccupiedEssids`. The UI wires it to the `resolveOccupiedEssids`
   *  adapter (signed round-trip). Optional here: absent, it defaults to an empty list,
   *  since injection is ADDITIVE (a scan still works, it just discovers nothing). */
  readonly onScanResolveOccupiedEssids?: ScanApi['resolveOccupiedEssids'];
  /** The cross-network page-fetch seam — backs `env.remote.fetchPublic`. The UI wires it
   *  to the `fetchPublicPage` adapter (signed round-trip). Optional here for terse test
   *  setups; the UI always passes the real one. Load-bearing: absent it, a `curl` at a
   *  public IP hits the loud stub rather than quietly reporting a dark target. */
  readonly onHttpFetchPublic?: RemoteApi['fetchPublic'];
  /** The fellow-occupant page-fetch seam — backs `env.remote.fetchOccupant`. Additive
   *  like the occupant list: absent, nobody else is on the WiFi and an address no
   *  generated box holds stays unresolved. */
  readonly onHttpFetchOccupant?: RemoteApi['fetchOccupant'];
  readonly onHttpSweepPublic?: RemoteApi['sweepPublic'];
  /** The fellow-occupant path-sweep seam — backs `env.remote.sweepOccupant`. Additive
   *  as the fetch of one is: absent, nobody else is on the WiFi. */
  readonly onHttpSweepOccupant?: RemoteApi['sweepOccupant'];
  /** The home-network join seam — backs `env.homeNetwork.join`. The UI wires it to
   *  the `joinHomeNetwork` adapter, which registers the network server-side and carries
   *  back the address the server leased. Optional here: when absent nothing can ISSUE an
   *  address, so the join yields null and the connect reports it. */
  readonly onHomeNetworkJoin?: HomeNetworkApi['join'];
  /** The home-network leave seam — backs `env.homeNetwork.leave`. The UI wires it to
   *  the `leaveHomeNetwork` adapter (fire-and-forget occupancy delete). Optional here:
   *  when absent, leave is a no-op (terse test setups + pre-server callers). */
  readonly onHomeNetworkLeave?: HomeNetworkApi['leave'];
  /** A line emitted mid-command via `env.output` — the UI appends it to scrollback.
   *  `reset` is the first consumer (its danger warning prints before the prompt).
   *  Optional: terse test setups that don't drive `env.output` leave it unwired,
   *  so any accidental `env.output` use surfaces as the loud stub. */
  readonly onOutputLine?: (line: TerminalLine) => void;
  /** The game-reset seam — backs `env.resetGame`. The UI wires it to wipe all
   *  client-persisted state and reload to the intro screen. Optional: only `reset`
   *  fires it, so other setups leave it unwired (a stray call hits the loud stub). */
  readonly onResetGame?: () => void;
  /** The screen-clearing seam — backs `env.clearScreen`. The UI wires it to empty
   *  the scrollback and take the banner down. Optional: only `clear` fires it, so
   *  other setups leave it unwired (a stray call hits the loud stub). */
  readonly onClearScreen?: () => void;
  /** The active-theme reader — backs `env.currentTheme`. Optional: only `theme`
   *  asks, so other setups leave it unwired (a stray read hits the loud stub). */
  readonly onCurrentTheme?: () => ThemeId;
  /** The theme-switching seam — backs `env.setTheme`. The UI wires it to paint the
   *  palette AND remember the choice, in one place. Optional, same reason. */
  readonly onSetTheme?: (id: ThemeId) => void;
  /** The effects reader and switch — back `env.currentEffects` and
   *  `env.setEffect`. Optional, same reason: only `effects` uses them. */
  readonly onCurrentEffects?: () => Effects;
  readonly onSetEffect?: (name: EffectName, on: boolean) => void;
  /** The second-terminal seam — backs `env.openTerminal`. The UI wires it to open
   *  a tab that boots fresh. Optional, same reason: only `xterm` fires it, and a
   *  stray call should be loud rather than quietly do nothing — a player told a
   *  terminal was opening and given none has no way to tell which half failed. */
  readonly onOpenTerminal?: () => void;
  readonly onChildCommand?: (name: string | null) => void;
};

const notWired = (method: string) => (): never => {
  throw new Error(`buildCommandEnv: ${method} is not wired in the terminal slice`);
};

const networkView = (
  session: Session,
  connectivity: () => ConnectivityState,
  wifiNetworks: () => readonly WifiNetwork[],
  rescanWifi: (range: WifiRange) => readonly WifiNetwork[],
): NetworkView => ({
  currentMachine: () => session.machineId,
  findMachineByAddress: () => null,
  resolveDns: () => null,
  interfaces: () => [...connectivity().interfaces.values()],
  isOnline: () => isOnline(connectivity()),
  wifiNetworks,
  rescanWifi,
});

/** The tree an unheld ftp binding reads: empty, and traversable by anyone so the
 *  emptiness reads as "nothing here" rather than as a refusal. */
const NO_REMOTE: Directory = {
  kind: 'directory',
  owner: 'root',
  perms: { read: ['root', 'user', 'guest'], write: ['root'], execute: ['root', 'user', 'guest'] },
  entries: new Map(),
};

const outputStub = (): OutputSink => ({
  text: notWired('output.text'),
  error: notWired('output.error'),
  dim: notWired('output.dim'),
});

/** A live `OutputSink` that forwards each line (tagged with its kind) to the UI's
 *  scrollback appender. Used when the UI wires `onOutputLine` (the real terminal);
 *  absent it, callers get `outputStub` so missing wiring stays loud. */
const outputSinkFrom = (emit: (line: TerminalLine) => void): OutputSink => ({
  text: (content) => emit({ kind: 'text', content }),
  error: (content) => emit({ kind: 'error', content }),
  dim: (content) => emit({ kind: 'dim', content }),
});


export const buildCommandEnv = (args: BuildCommandEnvArgs): CommandEnv => ({
  identity: args.identity,
  session: args.session,
  hopChain: args.hopChain,
  hostname: args.hostname ?? 'workstation',
  workstationName: args.workstationName ?? 'workstation',
  now: () => asEpochMs(Date.now()),
  randomBytes: (count) => crypto.getRandomValues(new Uint8Array(count)),
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  fs: createFsView(args.root, {
    userType: args.session.userType,
    cwd: args.cwd,
    ...(args.onFsReload === undefined ? {} : { onReload: args.onFsReload }),
  }),
  network: networkView(args.session, args.connectivity, args.wifiNetworks, args.rescanWifi),
  output: args.onOutputLine ? outputSinkFrom(args.onOutputLine) : outputStub(),
  patches: args.patches,
  remote: {
    listPatches: notWired('remote.listPatches'),
    fetchPublic: args.onHttpFetchPublic ?? notWired('remote.fetchPublic'),
    fetchOccupant:
      args.onHttpFetchOccupant ?? (async () => ({ ok: false, error: 'host_unreachable' })),
    sweepPublic: args.onHttpSweepPublic ?? notWired('remote.sweepPublic'),
    sweepOccupant:
      args.onHttpSweepOccupant ?? (async () => ({ ok: false, error: 'host_unreachable' })),
  },
  log: args.log,
  // The home-network join: the UI wires `onHomeNetworkJoin` to the `joinHomeNetwork`
  // adapter, which registers the network server-side AND carries back the address the
  // server leased this player. Absent that seam nothing can issue an address, so the
  // join yields null and `nmcli connect` reports the failure — a client that made one
  // up would be the second allocator the lease exists to eliminate.
  homeNetwork: {
    join: args.onHomeNetworkJoin ?? (() => Promise.resolve(null)),
    // Leave is fire-and-forget occupancy cleanup; absent the server seam it's a no-op
    // (the local disconnect still clears `wlan0`).
    leave: args.onHomeNetworkLeave ?? (() => undefined),
  },
  ssh: {
    authenticate: args.onSshAuthenticate ?? notWired('ssh.authenticate'),
    authenticatePublic: args.onSshAuthenticatePublic ?? notWired('ssh.authenticatePublic'),
    authenticateSameLan: args.onSshAuthenticateSameLan ?? notWired('ssh.authenticateSameLan'),
    authenticateInnerGateway:
      args.onSshAuthenticateInnerGateway ?? notWired('ssh.authenticateInnerGateway'),
  },
  nc: {
    connect: args.onNcConnect ?? notWired('nc.connect'),
    connectPublic: args.onNcConnectPublic ?? notWired('nc.connectPublic'),
    connectSameLan: args.onNcConnectSameLan ?? notWired('nc.connectSameLan'),
    connectInnerGateway: args.onNcConnectInnerGateway ?? notWired('nc.connectInnerGateway'),
  },
  ftp: {
    authenticate: args.onFtpAuthenticate ?? notWired('ftp.authenticate'),
    authenticatePublic: args.onFtpAuthenticatePublic ?? notWired('ftp.authenticatePublic'),
    authenticateSameLan: args.onFtpAuthenticateSameLan ?? notWired('ftp.authenticateSameLan'),
    enter: args.onFtpEnter ?? (() => undefined),
    leave: args.onFtpLeave ?? (() => undefined),
    sessionId: args.ftpSessionId ?? null,
    // No session, no remote: an empty tree, never the origin's. The `ftp>` commands
    // are the only readers and they cannot run without a session, so nothing is
    // hidden — while a fallback to `root` would answer a question about their box
    // with a listing of the player's own.
    fs: args.ftpFs ?? createFsView(NO_REMOTE),
    setCwd: args.onFtpCwdChange ?? (() => undefined),
    // Load-bearing, so an unwired seam REFUSES rather than no-ops: a `put` that
    // silently succeeded would report bytes onto a box that never received them.
    write: args.onFtpWrite ?? notWired('ftp.write'),
    // Fire-and-forget, so an unwired seam no-ops rather than throwing: the bytes
    // have already moved by the time this is called, and a logging failure must
    // not un-move them.
    recordTransfer: args.onFtpTransfer ?? (() => undefined),
  },
  apt: {
    // Fire-and-forget, so an unwired seam no-ops rather than throwing: the manifest has
    // already moved by the time this is called, and a logging failure must not un-move
    // it — the same posture ftp's recorder above takes.
    recordDowngrade: args.onAptDowngrade ?? (() => undefined),
  },
  mysql: {
    // Loud when unwired, like every other door's login: a connect that answered
    // "refused" on its own would report a wrong password for a credential no daemon
    // ever saw.
    connect: args.onMysqlConnect ?? notWired('mysql.connect'),
    // Terminal state, so an unwired seam no-ops rather than throwing — the same as
    // ftp's pair. A command that opened a connection has already succeeded; failing
    // loudly here would turn a good login into an error.
    enter: args.onMysqlEnter ?? (() => undefined),
    leave: args.onMysqlLeave ?? (() => undefined),
    // Loud when unwired, like the login: a prompt that silently answered its own
    // statements would be reading a database that is not there.
    run: args.onMysqlStatement ?? notWired('mysql.run'),
  },
  redis: {
    // Loud when unwired, like every other door's: a connect that answered on its own
    // would put a player at a prompt with nothing behind it.
    connect: args.onRedisConnect ?? notWired('redis.connect'),
    // Terminal state, so an unwired seam no-ops rather than throwing.
    enter: args.onRedisEnter ?? (() => undefined),
    leave: args.onRedisLeave ?? (() => undefined),
    // Loud when unwired: a prompt that silently answered its own statements would be
    // reading a store that is not there — and an empty answer is what an empty store
    // looks like, so the failure would be invisible.
    run: args.onRedisStatement ?? notWired('redis.run'),
  },
  snmp: {
    // Loud when unwired: a walk that answered on its own would put a device's identity
    // on screen without a server ever having been asked — and the whole reason this
    // door is answered there is that the client must not answer for itself.
    walk: args.onSnmpWalk ?? notWired('snmp.walk'),
    // Loud when unwired for a stronger reason than the walk's: a set that answered on
    // its own would tell a player they had opened a port on a device no server ever
    // touched, and the file the world routes by would say otherwise.
    set: args.onSnmpSet ?? notWired('snmp.set'),
  },
  scp: {
    authenticate: args.onScpAuthenticate ?? notWired('scp.authenticate'),
    // Load-bearing like the own-LAN login: an unwired cross-network login must be
    // loud rather than silently refuse, which reads to the player as a bad password.
    authenticatePublic: args.onScpAuthenticatePublic ?? notWired('scp.authenticatePublic'),
    authenticateSameLan: args.onScpAuthenticateSameLan ?? notWired('scp.authenticateSameLan'),
    // Load-bearing for the same reason ftp's write is: a transfer that reported
    // success onto a box which never received the bytes is the one lie this command
    // must not be able to tell.
    write: args.onScpWrite ?? notWired('scp.write'),
    // Load-bearing too: its result IS the file, so an unwired read must be loud
    // rather than hand back an empty one that reads as a real, empty file.
    read: args.onScpRead ?? notWired('scp.read'),
    // Load-bearing like the write: a directory reported made on a box that never got
    // it would send the key after it into nowhere.
    mkdir: args.onScpMkdir ?? notWired('scp.mkdir'),
    // Fire-and-forget: the transfer has already resolved, and a row left active is
    // swept on the next boot.
    end: args.onScpEnd ?? (() => undefined),
  },
  su: {
    elevate: args.onSuElevate ?? notWired('su.elevate'),
  },
  passwd: {
    change: args.onPasswdChange ?? notWired('passwd.change'),
  },
  reboot: {
    // Loud when unwired, alone among the session writes. Every other one is
    // fire-and-forget because its failure costs a log line; an eviction that
    // quietly reported success would tell the player their box came up empty
    // while whoever was on it is still there.
    evict: args.onRebootEvict ?? notWired('reboot.evict'),
  },
  chain: {
    // Quiet when unwired: a server that could not be asked tells the player nothing,
    // and the line runs as it always has. The rows stay the authority either way.
    openSessionIds: args.onChainOpenSessionIds ?? (async () => null),
  },
  hydra: {
    crack: args.onHydraCrack ?? notWired('hydra.crack'),
  },
  wallet: {
    // Loud when unwired: a read that answered on its own would print a balance no
    // ledger ever held.
    balance: args.onWalletBalance ?? notWired('wallet.balance'),
    // Loud as well: an empty list is what an address that has done nothing reads
    // as, so a history that answered on its own would hide every transfer.
    history: args.onWalletHistory ?? notWired('wallet.history'),
    // Loud for the same reason: a transfer that answered on its own would tell a
    // player their coins had moved when no ledger was ever asked.
    transfer: args.onWalletTransfer ?? notWired('wallet.transfer'),
  },
  mail: {
    // Loud when unwired: an inbox that answered on its own would list mail no server
    // ever delivered, or say a login failed that nobody checked.
    inbox: args.onMailInbox ?? notWired('mail.inbox'),
    // Loud as well: a message that answered on its own was never delivered.
    read: args.onMailRead ?? notWired('mail.read'),
    // Loud: a send that answered on its own would tell the player mail went that never did.
    send: args.onMailSend ?? notWired('mail.send'),
    // Loud: a delete that answered on its own would leave a message the player thinks gone.
    delete: args.onMailDelete ?? notWired('mail.delete'),
    // Loud: a change that answered on its own would save a password the account never took.
    passwd: args.onMailPasswd ?? notWired('mail.passwd'),
  },
  exploit: {
    // Loud when unwired: an exploit that answered on its own would either open a
    // shell the server never authorized, or report a hardened target for a door
    // nobody ever knocked on. Both are the client deciding the one thing it must not.
    run: args.onExploitRun ?? notWired('exploit.run'),
    elevateLocal: args.onExploitElevateLocal ?? notWired('exploit.elevateLocal'),
  },
  scan: {
    record: args.onScanRecord ?? notWired('scan.record'),
    recordZoneTransfer: args.onScanRecordZoneTransfer ?? notWired('scan.recordZoneTransfer'),
    resolvePublic: args.onScanResolvePublic ?? notWired('scan.resolvePublic'),
    resolveInnerGateway: args.onScanResolveInnerGateway ?? notWired('scan.resolveInnerGateway'),
    // Additive read: absent the seam, the scan still runs with no fellow occupants.
    resolveOccupants: args.onScanResolveOccupants ?? (() => Promise.resolve([])),
    // Unwired, a sibling is listed with no port table rather than reported down — we
    // failed to ask rather than learned an answer, and the seeded fallback is the lie.
    resolveSameLan: args.onScanResolveSameLan ?? (() => Promise.resolve(null)),
    // Unwired, no box is reported down — the sweep lists the LAN as the world seeded it.
    resolveDownHosts: args.onScanResolveDownHosts ?? (() => Promise.resolve([])),
    resolveOccupant: args.onScanResolveOccupant ?? (() => Promise.resolve(null)),
    // Absent the seam, the scan stands in the town the key draws and discovers no
    // occupied networks: all the client knows by itself.
    resolveOccupiedEssids:
      args.onScanResolveOccupiedEssids ??
      (() =>
        Promise.resolve({
          town: startingTown(args.identity.publicKeyHex),
          occupiedEssids: [],
          leasedEssids: [],
        })),
  },
  setCwd: args.onCwdChange,
  setInterface: args.onInterfaceChange,
  prompt: args.prompt,
  // Loud when unwired: an editor that closed on its own would cancel every message.
  compose: args.compose ?? notWired('compose'),
  // Quiet when unwired: forgetting what was shown costs no more than a notice repeated.
  mailSeen: args.onMailSeen ?? (() => undefined),
  pushSession: args.onPushSession,
  popSession: args.onPopSession,
  resetGame: args.onResetGame ?? notWired('resetGame'),
  clearScreen: args.onClearScreen ?? notWired('clearScreen'),
  currentTheme: args.onCurrentTheme ?? notWired('currentTheme'),
  setTheme: args.onSetTheme ?? notWired('setTheme'),
  currentEffects: args.onCurrentEffects ?? notWired('currentEffects'),
  setEffect: args.onSetEffect ?? notWired('setEffect'),
  openTerminal: args.onOpenTerminal ?? notWired('openTerminal'),
  // A no-op default rather than `notWired`: the label is cosmetic, so an env
  // built without it should simply show no child, not throw part-way through
  // somebody's script.
  setChildCommand: args.onChildCommand ?? (() => undefined),
  // The UI owns the run's signal; both the abort flag commands read and the
  // pacing sleep observe it, so Ctrl-C stops a streamed command mid-flight.
  sleep: (ms) => abortableSleep(args.signal, ms),
  signal: args.signal,
});
