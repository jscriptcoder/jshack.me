/**
 * The command contract.
 *
 * `CommandEnv` is THE BOUNDARY between framework-agnostic command code
 * and everything else (UI signals, adapters, server endpoints). A command
 * receives an env, args, and flags; returns a Promise<CommandResult>.
 *
 * Every dependency a command needs lives on `env`. Commands never reach
 * for globals, never import from `ui/`, never import from `adapters/`.
 * This is what lets the same command run in the browser, in a Node test
 * harness, or anywhere else.
 */

import type { AbsPath, EpochMs, MachineId, NetworkAddress, PlayerKeyHex, UserType } from '../types.js';
import type { Directory, FileNode, FilePermissions } from '../filesystem/types.js';
import type { WalkResult } from '../filesystem/walker.js';
import type { TransferDirection } from '../logging/vsftpdLog.js';
import type { NetworkInterface } from '../network/interfaces.js';
import type { HomeNetworkAssignment } from '../network/homeNetwork.js';
import type { OccupantProjection } from '../network/resolveOccupants.js';
import type { WifiNetwork } from '../network/wifi.js';
import type { CveSeverity } from '../cve/packageTimeline.js';
import type { OpenPort } from '../services/pidfile.js';
import type { SnmpIdentity, SnmpPortTable } from '../snmp/walk.js';
import type { SnmpSetRefusal } from '../snmp/set.js';
import type { EffectName, Effects } from '../theme/effects.js';
import type { ThemeId } from '../theme/themes.js';
import type { FlagSpec } from '../shell/bindFlags.js';
import type { TransferRecord } from '../wallet/handleWalletHistory.js';
import type { TransferRefusal } from '../wallet/handleWalletTransfer.js';
import type { DoorCredential } from '../sessions/doorAdmission.js';

// ---- Identity & session (read-only snapshots in CommandEnv) ----

export type Identity = {
  readonly publicKeyHex: PlayerKeyHex;
  /** Hex-encoded private key. Never logged, never serialized. */
  readonly privateKeyHex: string;
};

export type SessionKind =
  | 'ssh'
  | 'su'
  /** A shell a CVE opened. `exploit` is an ssh hop in everything but how it was
   *  reached; `exploit_limited` is the weaker grant — a shell with no terminal
   *  behind it, like the backdoor it resembles. Which one a player gets is the
   *  effect's to decide, and the row records it so a defender reading `ps` is
   *  never shown a login that no auth log ever recorded. */
  | 'exploit'
  | 'exploit_limited'
  | 'effect_one_shot'
  | 'effect_password_reset'
  | 'nc'
  | 'ftp'
  | 'scp'
  | 'mysql'
  | 'mission';

export type Session = {
  readonly id: string;
  readonly playerKey: PlayerKeyHex;
  readonly machineId: MachineId;
  readonly username: string;
  readonly userType: UserType;
  readonly kind: SessionKind;
  readonly createdAt: EpochMs;
  /** The network the box this session stands on belongs to, which is where every
   *  network command typed into it travels from. `null` is the player's own
   *  workstation: it has no network of its own, only whichever one their WiFi card
   *  is associated with at the time. */
  readonly essid: string | null;
  /** The port whose LISTENER admitted this session — a backdoor's only, because a
   *  backdoor is the only door that has to keep asking whether it is still there.
   *  Every other kind spends its port reaching the box and never needs it again,
   *  so it goes unrecorded rather than carried as a field that means nothing. */
  readonly port?: number;
  /** The boot id this session last READ off the box it is standing on, which is
   *  how it finds out the box went down under it: a reboot mints a new one, and
   *  the next line typed through this session sees a value it does not recognise.
   *
   *  Three states, and they are all load-bearing. A string is the id the box was
   *  carrying. `null` is a box that HAS been read and carries no marker, so it
   *  has never rebooted — and the marker appearing later is the whole signal that
   *  it has now, which is the only way the first reboot of a box evicts anyone.
   *  `undefined` is a session that has not read the box yet, which is refused
   *  nothing: it has no reading to have moved away from. Once a box can go down
   *  under it, every session becomes what a backdoor already was — a door that
   *  has to keep asking whether it is still there. */
  readonly bootId?: string | null;
  /** The address a door login to the player's OWN box came from: loopback, or the
   *  address the box is leased. Only that login carries one. The client answered it
   *  itself, so no server row remembers where it came from, and what the daemon logs
   *  after the login has to name the address the login line named. */
  readonly fromIp?: string;
};

export type HopChain = readonly Session[];

// ---- Output ----

/** Lines emitted by a command. Discriminated for renderer dispatch. */
export type TerminalLine =
  | { readonly kind: 'text'; readonly content: string }
  | { readonly kind: 'error'; readonly content: string }
  | { readonly kind: 'dim'; readonly content: string }
  | { readonly kind: 'prompt'; readonly content: string };

// ---- Command result ----

/** A command can return either a fully-collected line set, a stream, or a
 *  request to enter a special UI mode (nano, lynx, nc shell, ftp, etc). */
export type CommandResult =
  | {
      readonly kind: 'sync';
      readonly lines: readonly TerminalLine[];
      readonly exitCode: number;
    }
  | {
      readonly kind: 'async';
      readonly lines: AsyncIterable<TerminalLine>;
      readonly exitCode: () => Promise<number>;
    }
  | {
      readonly kind: 'mode_change';
      readonly mode: ModeChange;
    };

export type ModeChange =
  | { readonly kind: 'nano'; readonly path: AbsPath; readonly content: string }
  // The browser opens on a page that already came back: the command does the
  // fetching, so a refused connection is reported in the terminal rather than on a
  // screen that has nothing to show.
  | { readonly kind: 'lynx'; readonly url: string; readonly content: string }
  // Carries nothing. The card's copy is ONE constant this codebase owns, unlike a
  // file being edited or a page that came back off the wire, so threading it
  // through the mode would prove only that a constant travelled. The screen that
  // paints it holds it.
  | { readonly kind: 'author' };
  // No `nc` variant. A backdoor is a HOP, not a screen: `nc` pushes an ordinary
  // session and the shell answers on the far box, minus what needs a terminal. The
  // overlay this once declared was never produced and the UI narrows `OverlayMode`
  // to exclude it, so it was a design that looked shipped — deleted rather than
  // left to invite someone to build it.
  // No `mysql` variant either, and for the same reason one door along: the database
  // prompt is a SUB-SHELL over the same terminal, not a screen. It holds no session
  // row and shows nothing the scrollback cannot, so `mysql` returns its greeting and
  // the terminal swaps the prompt — there was never a mode to change to.
  // No `redis` variant. One was DECLARED here, three lines below the note explaining
  // why the database door's had just been deleted — never constructed, never read. A
  // store prompt is the same sub-shell over the same terminal, so it left the same way.

// ---- Sub-API interfaces (the parts of CommandEnv) ----

/** Filesystem view of the CURRENT machine (session.machineId). */
export type FsView = {
  readonly cwd: () => AbsPath;
  readonly read: (path: AbsPath) => FsReadResult;
  readonly list: (path: AbsPath) => FsListResult;
  readonly stat: (path: AbsPath) => FileNode | null;
  /** Can the session tier write the node at `path` (create entries in a
   *  directory, or overwrite a file)? Mirrors the read side: resolves the
   *  path and runs the shared walker. Used by the write commands (mkdir,
   *  redirect, rm) to gate before routing through `PatchApi`. */
  readonly canWrite: (path: AbsPath) => WalkResult;
  /** Full directory snapshot for the current machine. Used by walker-based ops. */
  readonly root: () => Directory;
  /** The same view over the machine as it stands NOW, re-read from its journal.
   *
   *  Every other reader here answers from the tree this client last pulled, which is
   *  right for the whole of a shell: the player is the only one editing, and a round
   *  trip per `ls` would buy nothing. It stops being right the moment a file on this
   *  box is one SOMEBODY ELSE can write — a fellow occupant reaching a daemon on it —
   *  because nothing pushes their writes here. A caller that then composes a whole-file
   *  write from the stale copy does not just miss the other write, it reverts it.
   *
   *  So this is for the writers that must compose against the machine rather than
   *  against their own memory of it, and for the password checks made on the player's
   *  own box: whoever roots it can change `/etc/passwd`, and a replaced password checked
   *  against the stale copy would still let its owner in. Nothing else needs it. A view with nothing behind
   *  it (a test, a client with no server) re-reads to what it already has, and a failed
   *  read keeps the tree rather than blanking it: a transient error must not read as a
   *  box whose files went away. */
  readonly reload: () => Promise<FsView>;
};

export type FsReadResult =
  | { readonly ok: true; readonly content: string }
  | { readonly ok: false; readonly error: 'not_found' | 'permission_denied' | 'is_directory' };

export type FsListResult =
  | { readonly ok: true; readonly entries: readonly string[] }
  | { readonly ok: false; readonly error: 'not_found' | 'permission_denied' | 'not_a_directory' };

/** Mutation API. Routes through the patch model (L1/L2 on real adapter).
 *
 *  `write`'s `isNew` flag marks a genuinely-new file (no base-FS counterpart),
 *  so the server stamps `is_new: true` and a later `remove` deletes the row
 *  rather than leaving a tombstone. Callers know this from the FS view: an
 *  absent target (`stat === null`) is new; an existing target is an overwrite,
 *  where omitting the flag preserves the row's stored `is_new`.
 *
 *  `permissions` overrides the tier-derived default for the new node — used by
 *  `apt install` to stamp a world-executable binary (the default file perms are
 *  root-only-executable, which the user-tier player could never run). */
export type PatchApi = {
  readonly write: (
    path: AbsPath,
    content: string,
    options?: {
      readonly isNew?: boolean;
      readonly permissions?: FilePermissions;
      /** Who the node belongs to afterwards, overriding the session's own username.
       *  For a write the SYSTEM makes rather than the player: a daemon's log line and
       *  the datadir it keeps are root's whichever tier the shell that triggered them
       *  sits at, and a rewrite that inherited the shell's owner would widen a file
       *  nobody meant to widen. */
      readonly owner?: string;
      /** The content this write was composed against, for a caller that was SHOWN
       *  the file first (an editor). The write is then refused if the machine no
       *  longer holds it, so a stale buffer cannot silently delete another
       *  occupant's edits. Callers with nothing to overwrite — a `>` redirect
       *  truncates by definition, `touch` and `apt` create — omit it and write
       *  unconditionally. */
      readonly baseContent?: string;
    },
  ) => Promise<PatchResult>;
  readonly remove: (path: AbsPath) => Promise<PatchResult>;
  readonly mkdir: (path: AbsPath) => Promise<PatchResult>;
  /** Change what an EXISTING directory permits. A directory carries no content,
   *  so this is exact where a file's permission change has to be a whole-file
   *  rewrite: neither `write` (which stamps `node_type: 'file'`) nor `mkdir`
   *  (which stamps the tier defaults and `is_new`) can express it. The owner
   *  travels because the directory keeps belonging to whoever owned it. */
  readonly setDirectoryPermissions: (
    path: AbsPath,
    permissions: FilePermissions,
    options: { readonly owner: string },
  ) => Promise<PatchResult>;
};

export type PatchResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly error:
        | 'no_session'
        | 'permission_denied'
        | 'network_error'
        | 'modified_since_open'
        // Refused before it was sent: the write would sign past `MAX_SIGNED_PAYLOAD`.
        | 'too_large'
        // The write LANDED, and moved a router's firmware, but the reboot it triggers
        // did not end the sessions on the box. Not a failed write: the file is there.
        | 'reboot_failed';
    };

/** What a failed patch READS as, for the command reporting it. One table beside
 *  the type it maps from, because every command that touches the patch layer owes
 *  the player the same answer to the same failure — a box that said "I/O error"
 *  for a refusal at one door and "Permission denied" at the next would be teaching
 *  two vocabularies for one event.
 *
 *  Commands prefix their own name (`kill: Permission denied`) rather than the
 *  table doing it: which door refused is the caller's to say.
 *
 *  Two failures deliberately share a sentence. `no_session` and
 *  `permission_denied` are one fact to a player — this machine will not let you —
 *  and the difference between them is the client's, not theirs. The others do
 *  not: a round-trip that never completed, a file that moved underneath you, and a
 *  file too big for one write to carry send a player somewhere different. */
export const PATCH_ERROR_REASON: Record<Extract<PatchResult, { ok: false }>['error'], string> = {
  no_session: 'Permission denied',
  permission_denied: 'Permission denied',
  network_error: 'I/O error',
  modified_since_open: 'File changed on disk',
  too_large: 'File too large',
  reboot_failed: 'could not end active sessions — anyone connected may still be on this machine',
};

export type NetworkView = {
  readonly currentMachine: () => MachineId;
  readonly findMachineByAddress: (addr: NetworkAddress) => MachineId | null;
  readonly resolveDns: (hostname: string) => NetworkAddress | null;
  /** The current machine's NICs, in stable order (lo, eth0, wlan0). Read by
   *  `ifconfig`; mutated (later in the arc) via `env.setInterface`. */
  readonly interfaces: () => readonly NetworkInterface[];
  /** True when any non-loopback interface holds an IPv4 address. The arc's
   *  milestone predicate — `apt`/`nmap` (downstream) gate on it. */
  readonly isOnline: () => boolean;
  /** The WiFi access points in range — the latest scan roll, held in `ui/state`.
   *  `airodump-ng` refreshes it via `rescanWifi`; `aircrack-ng`/`nmcli` then read it to
   *  resolve the AP the player just saw (no password column for airodump-ng — only
   *  `aircrack-ng` reveals a crackable AP's password). */
  readonly wifiNetworks: () => readonly WifiNetwork[];
  /** Re-roll the scan (a fresh draw each call, "relocating") from the town in range,
   *  injecting its currently-occupied ESSIDs as discoverable crackable APs. Updates the
   *  in-range list `wifiNetworks` returns AND returns the fresh roll for the caller to
   *  render. Backs `airodump-ng`. */
  readonly rescanWifi: (range: WifiRange) => readonly WifiNetwork[];
};

export type OutputSink = {
  readonly text: (content: string) => void;
  readonly error: (content: string) => void;
  readonly dim: (content: string) => void;
};

/** Cross-player primitives — signed-envelope endpoints. Each method returns
 *  its own discriminated error type (per decisions.md D5). */
export type RemoteApi = {
  readonly listPatches: (machineIds: readonly MachineId[]) => Promise<RemoteListPatchesResult>;
  /** Fetch one file over HTTP from a machine behind ANOTHER player's public IP —
   *  the credential-free door, so there is no session to carry. Load-bearing: the
   *  target's journal lives server-side, so its page cannot be computed locally. */
  readonly fetchPublic: (params: PublicFetchParams) => Promise<PublicFetchResult>;
  /** Fetch one file over HTTP from a FELLOW OCCUPANT's box, at the address it holds on
   *  the network the shell stands on. Load-bearing for the same reason: a player's box
   *  is built from their journal, so its page cannot be computed locally. */
  readonly fetchOccupant: (params: OccupantFetchParams) => Promise<OccupantFetchResult>;
  readonly sweepPublic: (params: PublicSweepParams) => Promise<PublicSweepResult>;
  /** Sweep a path list against a FELLOW OCCUPANT's box, at the address it holds on the
   *  network the shell stands on. Load-bearing as the fetch of one is: a player's box is
   *  built from their journal, so what it serves cannot be computed locally. */
  readonly sweepOccupant: (params: OccupantSweepParams) => Promise<OccupantSweepResult>;
  // More methods added as commands need them. The spike doesn't exercise this.
};

export type RemoteListPatchesResult =
  | { readonly ok: true; readonly patches: readonly unknown[] }
  | { readonly ok: false; readonly error: 'network_error' | 'unauthorized' };

/** What `curl` hands the cross-network fetch. `path` is the URL path AS WRITTEN, not a
 *  file path: which file (if any) it names under the target's document root is the
 *  server's decision, so a client can never point at a file on another player's box. */
export type PublicFetchParams = {
  readonly target: string;
  readonly port: number;
  readonly path: string;
  /** A form to POST, exactly as typed after `curl -d`. Absent, the request is a GET. */
  readonly body?: string;
  /** The emailit.io login a form posted to talkit.io carries, as a browser carries a
   *  cookie to the site it belongs to. Absent on every other request. */
  readonly login?: MailLogin;
  /** The box the fetch ran from. The server reads the network off its session row to
   *  trace the hit to the hop rather than the caller's home, and refuses a box the caller
   *  does not hold. Absent names the caller's own workstation (a fetch from home). */
  readonly callerMachineId: MachineId;
};

/** `host_unreachable` is a connect-level refusal with every cause collapsed (no such
 *  address, dark, bricked, unforwarded, nothing serving the web) — the server withholds
 *  which gate stopped it. `not_found` is the reached server's 404. `network_error` is
 *  OUR side failing to complete the round-trip, which is a different sentence to the
 *  player: the target never answered because we never asked. */
export type PublicFetchResult =
  /** `server` is the program that answered (`nginx`, `apache2`), for `curl -i`. `left` is
   *  the server's word that the request took the player's box off its network (boarding a
   *  ride), which their own tab must learn to take its WiFi down; absent on every request
   *  that cannot move anybody. */
  | {
      readonly ok: true;
      readonly content: string;
      readonly server: string;
      readonly left?: boolean;
    }
  | { readonly ok: false; readonly error: 'host_unreachable' | 'not_found' | 'network_error' }
  /** A server that takes no POST was sent one. It answered, so it names itself. */
  | { readonly ok: false; readonly error: 'method_not_allowed'; readonly server: string };

/** What a web tool hands the fellow-occupant fetch: an address on the network the shell
 *  stands on that no generated box holds, so only the server can say whose it is.
 *  `path` is the URL path AS WRITTEN, exactly as for a fetch across networks. */
export type OccupantFetchParams = {
  readonly essid: string;
  readonly target: string;
  readonly port: number;
  readonly path: string;
  /** A form to POST. No box on a LAN takes one, so its only effect is the 405. */
  readonly body?: string;
  /** The box the fetch ran from. The server places the caller there, refuses a network
   *  they do not stand on, and derives the address the visit is logged from. */
  readonly callerMachineId: MachineId;
};

/** Three answers from the LAN, kept apart because a scan from the same place already
 *  tells them apart: `host_unreachable` is an address nothing answers at,
 *  `connection_refused` is a box that is there and serves no web on that port, and
 *  `not_found` is the reached server's 404. `network_error` is OUR side failing to ask. */
export type OccupantFetchResult =
  | { readonly ok: true; readonly content: string; readonly server: string }
  | {
      readonly ok: false;
      readonly error: 'host_unreachable' | 'connection_refused' | 'not_found' | 'network_error';
    }
  | { readonly ok: false; readonly error: 'method_not_allowed'; readonly server: string };

/** What a path sweep hands the cross-network seam. It names no words: the server
 *  reads the path list off `callerMachineId`'s journal, the way a credential sweep
 *  reads the password list, so a request cannot ask with words the player never
 *  grew. The machine is the one they are STANDING on — a box taken elsewhere carries
 *  its own list. */
export type PublicSweepParams = {
  readonly target: string;
  readonly port: number;
  readonly callerMachineId: MachineId;
};

/** One word's outcome, as the far side resolved it. `path` is what was FOUND — a
 *  word naming a directory that holds an index comes back as the trailing-slash form
 *  a real server redirects to — so the sweep prints the address a player can go on
 *  to fetch. Size without content: finding a page and reading it are two acts, and
 *  the second leaves its own line in the target's log. */
export type PublicSweepOutcome = {
  readonly path: string;
  readonly status: number;
  readonly size: number;
};

/** `dirlistFound` is false when the machine the caller stands on holds no path list.
 *  That is a real state rather than an error — an ordinary file, absent — and it is
 *  reported instead of an empty run, which would read as a server with nothing on
 *  it. Errors mirror a single fetch: a refusal with every cause collapsed, or our
 *  own side failing to complete the round-trip. */
export type PublicSweepResult =
  | {
      readonly ok: true;
      readonly dirlistFound: boolean;
      readonly results: readonly PublicSweepOutcome[];
    }
  | { readonly ok: false; readonly error: 'host_unreachable' | 'network_error' };

/** What a path sweep hands the fellow-occupant seam: an address on the network the
 *  shell stands on that no generated box holds. It names no words, as a sweep across
 *  networks names none: the server reads the list off `callerMachineId`'s journal, and
 *  places the caller on the network by the same box. */
export type OccupantSweepParams = {
  readonly essid: string;
  readonly target: string;
  readonly port: number;
  readonly callerMachineId: MachineId;
};

/** A run reads as it does across networks. The refusals are the LAN's own two, kept
 *  apart because a scan from the same place already tells them apart:
 *  `host_unreachable` is an address nothing answers at, `connection_refused` a box that
 *  is there and serves no web on that port. `network_error` is OUR side failing to ask. */
export type OccupantSweepResult =
  | {
      readonly ok: true;
      readonly dirlistFound: boolean;
      readonly results: readonly PublicSweepOutcome[];
    }
  | {
      readonly ok: false;
      readonly error: 'host_unreachable' | 'connection_refused' | 'network_error';
    };

/** An event a command hands to `log.appendAuthLog` for the box's own logs: a `su`
 *  user-switch, a session opened with NO authentication before it — the trace a `--local`
 *  shell success leaves, whose whole tell is the missing password line — a login through
 *  one of its own doors, and a file moved over its own ftp door. None carries a timestamp: the SERVER stamps the time
 *  (UTC) and the pid when it records the line, so a crafted client request can't dictate
 *  game time. `machineId` selects the row; `hostname` is the display name in the line. */
export type AuthLogEvent =
  | {
      readonly kind: 'suSwitch';
      readonly machineId: MachineId;
      readonly targetUser: string;
      readonly fromUser: string;
      readonly outcome: 'success' | 'failure';
      readonly hostname: string;
    }
  | {
      readonly kind: 'sessionOpened';
      readonly machineId: MachineId;
      readonly user: string;
      readonly hostname: string;
    }
  | {
      /** A login through a door on the player's own box — the daemon's own line,
       *  from the address the box was reached by. */
      readonly kind: 'doorLogin';
      readonly door: 'ssh' | 'scp' | 'ftp';
      readonly machineId: MachineId;
      readonly user: string;
      readonly fromIp: string;
      readonly outcome: 'success' | 'failure';
      readonly hostname: string;
      /** The fingerprint of the key an accepted login offered, absent for a password. */
      readonly keyFingerprint?: string;
    }
  | {
      /** A file moved over an ftp login to the player's own box — vsftpd's own line,
       *  naming the account and the address that login was made with. */
      readonly kind: 'ftpTransfer';
      readonly machineId: MachineId;
      readonly user: string;
      readonly fromIp: string;
      readonly direction: TransferDirection;
      readonly path: AbsPath;
      readonly bytes: number;
    }
  | {
      /** A `passwd` change on the player's own box — `passwd`'s own line, naming the
       *  account whose hash was rewritten. Written on SUCCESS only: the one failure
       *  that can reach a log point is the owner fumbling their own current password,
       *  which informs nobody. */
      readonly kind: 'passwdChange';
      readonly machineId: MachineId;
      readonly targetUser: string;
      readonly hostname: string;
    };

/** The crash a `msfconsole --local` MISS hands to `log.appendKernLog` — the command
 *  links a loadable library but none of them is live, so a real box records a
 *  segfault. Carries no timestamp or pid: the SERVER stamps both when it formats
 *  the `/var/log/kern.log` line, exactly as the auth.log appender does. `command` and
 *  `library` name what faulted; `hostname` is the display name rendered into the line. */
export type KernLogEvent = {
  readonly machineId: MachineId;
  readonly command: string;
  readonly library: string;
  readonly hostname: string;
};

/** The request (or run of them) handed to `log.appendAccessLog` so the box that served
 *  it records what it was asked for. Carries no timestamp, no status and no size: the
 *  SERVER resolves which box answered — on the LAN the shell stands on, on a deep layer
 *  it reaches, or the shell's own box — and reads the pages itself, so a crafted request
 *  can never author a line claiming something was served that never was.
 *
 *  No source IP travels here either. The server derives it from where it places the
 *  caller — the address the shell's box is seen at on the reached network — exactly as
 *  the scan and login traces do, so the own-LAN path no longer trusts a client address.
 *  A loopback fetch is named by sending `target` as the loopback address; the server
 *  reads that as the caller's own box and logs the visit as local. */
export type AccessLogFetch = {
  readonly essid: string;
  /** The address fetched — the server resolves which machine holds it, on the LAN or on
   *  a reachable deep layer. The loopback address names the shell's own box. */
  readonly target: string;
  readonly port: number;
  /** The url paths AS WRITTEN, in the order asked; the server confines each to the
   *  document root itself. `curl` names one, a path sweep names all of them — and a
   *  sweep is one append rather than one round-trip per word, because the run of
   *  misses around a hit is what a defender reads and forty signed requests to write
   *  it would be a different kind of expensive. */
  readonly paths: readonly string[];
  /** Present when the request was a POST, which the own box refuses with a 405. Only the
   *  method travels; the form itself never leaves the client. */
  readonly method?: 'POST';
  /** The box the request ran from (`undefined` at home on the player's own workstation).
   *  The server places the caller from this — their live session on it — and refuses a
   *  box they do not hold, so the address a line records is never a client's claim. */
  readonly callerMachineId: MachineId | undefined;
};

export type LogApi = {
  readonly appendAuthLog: (event: AuthLogEvent) => Promise<void>;
  readonly appendKernLog: (event: KernLogEvent) => Promise<void>;
  readonly appendAccessLog: (fetched: AccessLogFetch) => Promise<void>;
};

/** Join a home network by ESSID, returning the LAN address the player was ISSUED —
 *  a server-allocated lease, not a local derivation, so two occupants of one AP can
 *  never hold the same address. `null` means no address could be issued (a first
 *  join to an unknown network with the server unreachable): `nmcli connect` reports
 *  the failure and leaves the player disconnected rather than assigning `wlan0` an
 *  address nobody granted. A reconnect to a network already leased succeeds offline
 *  from the client's remembered copy. */
export type HomeNetworkApi = {
  readonly join: (essid: string) => Promise<HomeNetworkAssignment | null>;
  /** Leave a home network (backs `nmcli disconnect`): remove the player's occupancy
   *  row so they vanish from the LAN (Story 7). Fire-and-forget — disconnect is a
   *  local state change that must never block on or fail from this cleanup. */
  readonly leave: (essid: string) => void;
};

/** What the `ssh` command hands to `env.ssh.authenticate` to validate a remote
 *  login. The server regenerates the target's FS from these (the verified pubkey
 *  is added server-side) and validates the password against its `/etc/passwd`. */
export type RemoteAuthParams = {
  /** The client-minted id for the session this login will create. */
  readonly sessionId: string;
  readonly essid: string;
  readonly targetIp: string;
  readonly username: string;
  /** A typed password, or the contents of a private key file the shell offers instead. */
  readonly credential: DoorCredential;
  /** The session beneath this hop (the box you ssh FROM), or null at the base. */
  readonly parentSessionId: string | null;
  /** The box the shell is standing on, from which the server derives both the network
   *  the login comes from and the address it arrives from. Absent, the server takes the
   *  caller's own workstation on whichever network they occupy. */
  readonly callerMachineId?: string;
  /** The port knocked on, for the server to check the door's daemon is on it. Sent only
   *  where the client could not check that itself — `localhost` from a hop, whose live
   *  `/var/run` only the server can read; absent, any port the daemon holds answers. */
  readonly port?: number;
};

/** The outcome of a server-side ssh authentication. On success the userType is
 *  SERVER-derived from the remote `/etc/passwd` (never a client claim). 401-class
 *  `invalid_credentials` covers both bad password and unknown user (no
 *  enumeration); `host_unreachable` is a target that is not a real host. */
export type RemoteAuthResult =
  | { readonly ok: true; readonly userType: UserType }
  | {
      readonly ok: false;
      readonly error: 'invalid_credentials' | 'host_unreachable' | 'network_error';
    };

/** What a door (`ssh`, `ftp`, `scp`) hands its cross-network login by a PUBLIC IP. The
 *  server resolves the public IP, rebuilds the box behind it, and validates against its
 *  real `/etc/passwd`. Unlike the LAN path there is no `essid` — the target is resolved
 *  server-side from the public IP. */
export type PublicAuthParams = {
  readonly sessionId: string;
  /** The target PUBLIC IP (resolved server-side to its AP). */
  readonly target: string;
  readonly username: string;
  /** A typed password, or the contents of a private key file the shell offers instead. */
  readonly credential: DoorCredential;
  /** The destination port (default 22). The server routes by it — the router's own
   *  port lands on the router; a NAT-forwarded port lands on the internal host. */
  readonly port: number;
  readonly parentSessionId: string | null;
  readonly sourceIp: string | null;
  /** The box the command is RUN from. That box is what the target actually saw, so
   *  naming it lets the server log the visit as coming from the network the visitor is
   *  standing on rather than the one they own — a login out of a hop names the hop's
   *  network. It is a claim the server checks: a caller holding no session there is
   *  refused rather than believed. */
  readonly callerMachineId: string;
};

/** The outcome of a cross-player ssh authentication. On success `machineId` is the
 *  OWNER's REAL workstation id (the session target; its name drives the prompt
 *  hostname) and `userType` is server-derived. Errors mirror `RemoteAuthResult`. */
export type PublicAuthResult =
  | {
      readonly ok: true;
      readonly userType: UserType;
      readonly machineId: string;
      /** The network the box the session landed on belongs to — where a shell on it
       *  stands. */
      readonly essid: string;
    }
  | {
      readonly ok: false;
      readonly error: 'invalid_credentials' | 'host_unreachable' | 'network_error';
    };

/** What `ssh` hands to `env.ssh.authenticateSameLan` to log into a FELLOW OCCUPANT's
 *  workstation by its LAN IP over shared WiFi (Story 7). Unlike the public path the
 *  target is on the same LAN — no router/NAT — so the server resolves it through the
 *  ESSID occupancy (`essid` + `targetIp`), not a public IP. Like the public path it
 *  carries a `port` and lands on the OWNER's real workstation id (hence `PublicAuthResult`). */
export type SameLanAuthParams = {
  readonly sessionId: string;
  readonly essid: string;
  readonly targetIp: string;
  readonly username: string;
  /** A typed password, or the contents of a private key file the shell offers instead. */
  readonly credential: DoorCredential;
  /** The destination port (default 22). The server refuses the login unless the
   *  workstation is serving sshd on it. */
  readonly port: number;
  readonly parentSessionId: string | null;
  readonly sourceIp: string | null;
  /** The box the command is RUN from, which the server places on its network. `ssh`
   *  always names it; a door that leaves it out is placed at the caller's own box. */
  readonly callerMachineId?: string;
};

/** What `ssh` hands to `env.ssh.authenticateInnerGateway` to log into a hidden
 *  Layer-2 machine THROUGH a NAT forward on the player's OWN inner gateway (multi-layer
 *  depth). Unlike the public/same-LAN paths the target is the player's own gateway: the
 *  server regenerates it from the verified pubkey + `essid`, routes the forwarded `port`
 *  through its `machineServing`, and lands the session on the DEEP HOST's id (hence
 *  `PublicAuthResult`). The deep layer needs no cross-player lookup and no occupancy read —
 *  it regenerates from the ESSID and each gateway's journal. That is not the same as being
 *  private: the chain is ESSID-seeded, so every occupant reaches the same deep boxes. */
export type InnerGatewayAuthParams = {
  readonly sessionId: string;
  readonly essid: string;
  /** The inner gateway's LAN IP — the server regenerates the gateway from the verified
   *  pubkey + essid and routes the forwarded port onto the deep host behind it. */
  readonly target: string;
  readonly username: string;
  /** A typed password, or the contents of a private key file the shell offers instead. */
  readonly credential: DoorCredential;
  /** The forwarded public port on the gateway (e.g. 2222) — the server routes it
   *  through the gateway's NAT to the deep host's internal service. */
  readonly port: number;
  readonly parentSessionId: string | null;
  readonly sourceIp: string | null;
  /** The box the shell is standing on, from which the server works out which network
   *  the login comes from — and refuses one that names a network the caller is not
   *  on. Absent, the server takes the caller's own workstation. */
  readonly callerMachineId?: string;
};

/** The remote-login seam — backed by the signed `authCreateSession` (own-LAN),
 *  `authCreateSessionPublic` (cross-player public IP), `authCreateSessionSameLan`
 *  (same-WiFi fellow occupant), and `authCreateSessionInnerGateway` (own deep layer
 *  through a NAT forward) endpoints. The UI wires these to the `sessionsApi` adapters;
 *  `core/` stays adapter-free. `ssh` authenticates through one of them before pushing
 *  a session. */
/** The ftp door, client side. `authenticate` is the same server endpoint `ssh` uses
 *  — one `/etc/passwd`, one tier — asked for an `ftp`-kind row instead of a hop.
 *  `enter`/`leave` are the UI-state half: the session runs ALONGSIDE the shell the
 *  player is standing in rather than on top of it, so it is not `pushSession`'s
 *  business and the hop chain is untouched throughout. */
export type FtpApi = {
  readonly authenticate: (params: RemoteAuthParams) => Promise<RemoteAuthResult>;
  /** Log into ANOTHER player's box by its public IP, through the port its owner
   *  forwarded. Shares `PublicAuthResult` with `ssh`'s: the machine id comes back from
   *  the server, because which box a stranger's forward reaches is not derivable here. */
  readonly authenticatePublic: (params: PublicAuthParams) => Promise<PublicAuthResult>;
  /** Log into a FELLOW OCCUPANT's box by its LAN IP over shared WiFi — the same
   *  endpoint `ssh` uses, asked for an `ftp`-kind row. The owner's machine id comes
   *  back from the server, as the public path's does. */
  readonly authenticateSameLan: (params: SameLanAuthParams) => Promise<PublicAuthResult>;
  /** Hold this session and put the terminal at the `ftp>` prompt. */
  readonly enter: (session: Session) => void;
  /** Drop it and hand the terminal back to the shell that never moved. */
  readonly leave: () => void;
  /** The server row the held session stands on, which the prompt asks after before each
   *  line. `null` when there is none to ask after: no session is held, or the login was
   *  to the player's own box, which is answered without a row. */
  readonly sessionId: string | null;
  /** The REMOTE machine's tree, at the tier the credential bought — an ADDITIVE
   *  second binding, sitting beside `env.fs` rather than replacing it, because the
   *  ftp session runs alongside the shell instead of on top of it. Reads an empty
   *  tree when no session is held: the `ftp>` commands are the only callers and
   *  they cannot run without one, so nothing is hidden by the emptiness — whereas
   *  falling back to the origin would answer a question about their box with a
   *  listing of the player's own. */
  readonly fs: FsView;
  /** Move the REMOTE cwd (backs `cd`). Sibling of `env.setCwd`, which moves the
   *  origin's — the two directories are independent, so `cd` and `lcd` can never
   *  drag each other. */
  readonly setCwd: (path: AbsPath) => void;
  /** Write to the REMOTE machine, at the tier the credential bought (backs `put`).
   *  Deliberately the same shape as `env.patches.write`, which moves the origin: the
   *  claim this door rests on is that a write is a write, so an ftp session reaches
   *  the very same gate an ssh session does and the protocol decides nothing. The
   *  tier is checked SERVER-side, not here — a client that refuses on its own behalf
   *  is a client that could also permit on its own behalf. The player's own box is the
   *  exception the server makes: it lets the owner write there unasked, so the seam
   *  asks the walker itself, at the tier the login bought. */
  readonly write: PatchApi['write'];
  /** Tell the REMOTE box a file crossed it, so its own `/var/log/vsftpd.log` itemises
   *  the visit in both directions. The command names only what moved and which way:
   *  which session, from where, and at what time are the caller's to supply, because
   *  a command cannot be trusted to say who it is. Fire-and-forget like the other
   *  traces — the bytes have already moved, and a logging failure must not un-move
   *  them. */
  readonly recordTransfer: (transfer: FtpTransfer) => void;
};

/** The transfer door, client side. Unlike `ftp` there is no session to hold: the row
 *  is opened for one file and ended behind it, so nothing here is pre-bound to a
 *  session the way `env.ftp.write` is. The command owns that lifecycle — create,
 *  write, end — because the whole of what makes this door different is that the row
 *  does not outlive the command, and a seam that hid the sequence would hide exactly
 *  the thing worth proving. */
export type ScpApi = {
  /** The same endpoint `ssh` and `ftp` reach, asked for an `scp`-kind row. The tier
   *  comes back server-derived; the client never claims one. */
  readonly authenticate: (params: RemoteAuthParams) => Promise<RemoteAuthResult>;
  /** The same endpoint again, for a target reached by its PUBLIC address. Which box
   *  sits behind the port a stranger forwarded is not derivable here — the server
   *  resolves it and names it back, which is why this returns a machine id and the
   *  own-LAN login does not. */
  readonly authenticatePublic: (params: PublicAuthParams) => Promise<PublicAuthResult>;
  /** The same endpoint again, for a FELLOW OCCUPANT reached by LAN IP over shared WiFi,
   *  asked for an `scp`-kind row; the owner's machine id comes back from the server. */
  readonly authenticateSameLan: (params: SameLanAuthParams) => Promise<PublicAuthResult>;
  /** Write to the machine the session was opened on, at the tier the credential
   *  bought. Session-PARAMETERIZED rather than pre-bound, because the session it
   *  writes through was created moments ago by the same command. The gate is the
   *  shipped one: it refuses an over-tier write having never been told a transfer
   *  was involved — on the player's own box, which the server lets its owner write
   *  unasked, the seam asks the walker itself at the tier the login bought. */
  readonly write: (
    session: Session,
    ...args: Parameters<PatchApi['write']>
  ) => Promise<PatchResult>;
  /** Read one file off the machine the session was opened on, at the tier the
   *  credential bought and with that machine's journal replayed over its generated
   *  base — so what comes back is the state the box is IN, not the state it was
   *  generated in. Session-parameterized for the same reason `write` is, and
   *  resolved fresh per call: a transfer looks once and is gone. */
  readonly read: (session: Session, path: AbsPath) => Promise<ScpReadResult>;
  /** Make a directory on the machine the session was opened on, through the same gate
   *  and as the same account as `write`: how `ssh-copy-id` makes a missing `~/.ssh`. */
  readonly mkdir: (session: Session, path: AbsPath) => Promise<PatchResult>;
  /** Close the row. Fire-and-forget: the bytes have already moved or already failed,
   *  and a row left active is swept on the next boot — but leaving one open on
   *  purpose would be a door held ajar by a command that has printed its last line. */
  readonly end: (sessionId: string) => void;
};

/** The filesystem view's own answer, plus the one failure that is OURS rather than
 *  the target's. A round-trip that never completed is not evidence about the file,
 *  and reporting it as a missing file would tell the player to stop looking for
 *  something that is probably still there. */
export type ScpReadResult =
  | FsReadResult
  | { readonly ok: false; readonly error: 'network_error' };

/** What the `ftp>` prompt reports about one completed transfer: which way the bytes
 *  went from the REMOTE box's point of view, which of its paths they touched, and how
 *  many. The remote path in both directions — a defender reading their own log learns
 *  nothing from the name the visitor filed it under at home. */
export type FtpTransfer = {
  readonly direction: TransferDirection;
  readonly path: AbsPath;
  readonly bytes: number;
};

/** What `apt` reports about one completed rollback: which package moved, and between
 *  which releases. The command names only WHAT moved — which box, from which address,
 *  and at what time are the caller's to supply, because a command cannot be trusted to
 *  say who it is. The same division `FtpTransfer` makes, for the same reason. */
export type AptDowngrade = {
  readonly packageName: string;
  /** The release the box was on. */
  readonly fromVersion: string;
  /** The older release it landed on. */
  readonly toVersion: string;
};

/** The package manager's one server-side seam. `apt` moves a package by writing the
 *  box's manifest through the ordinary patch path — a manifest is just a file — so
 *  nothing here performs the change. This REPORTS a completed downgrade, so the machine
 *  it happened on records a rollback in its own `/var/log/dpkg.log`.
 *
 *  Only downgrades. An install or an upgrade leaves a box no worse off than it found it,
 *  while a rollback is the one apt verb that reopens a hole — and after an ssh hop it
 *  can be run by somebody who does not own the box. Fire-and-forget like the other
 *  traces: the manifest has already moved, and a logging failure must not un-move it. */
export type AptApi = {
  readonly recordDowngrade: (downgrade: AptDowngrade) => void;
};

/** What `nc` hands a door that asks for nothing. Structurally the ssh params MINUS
 *  the credential, because that is exactly what a backdoor is: the pidfile already
 *  names its user and tier, so there is nothing for a client to send and nothing for
 *  it to claim. Written as an `Omit` rather than a fresh literal so a field added to
 *  the ssh side cannot quietly go missing here. */
export type NcConnectParams = Omit<RemoteAuthParams, 'username' | 'credential'> & {
  /** The port the listener holds. Unlike a daemon, which is answered wherever it
   *  happens to listen, a backdoor IS its port — nothing else identifies it. */
  readonly port: number;
};
export type NcPublicParams = Omit<PublicAuthParams, 'username' | 'credential'>;
export type NcSameLanParams = Omit<SameLanAuthParams, 'username' | 'credential'>;
export type NcInnerGatewayParams = Omit<InnerGatewayAuthParams, 'username' | 'credential'>;

/** The outcome of opening a backdoor. The USERNAME comes back as well as the tier —
 *  the caller never knew it, which is the whole difference from a password door. */
export type NcConnectResult =
  | { readonly ok: true; readonly username: string; readonly userType: UserType }
  | { readonly ok: false; readonly error: 'host_unreachable' | 'network_error' };

/** Same, for the doors that land on a box whose id only the server can resolve. */
export type NcPublicResult =
  | {
      readonly ok: true;
      readonly username: string;
      readonly userType: UserType;
      readonly machineId: string;
      /** The network the box behind the door belongs to. */
      readonly essid: string;
    }
  | { readonly ok: false; readonly error: 'host_unreachable' | 'network_error' };

/** The four doors `nc` can knock on, one per reachability arm — the same four `ssh`
 *  has, because a backdoor is reachable from exactly the places a login is. Keeping
 *  them separate rather than routing server-side is what lets each gate keep owning
 *  its own resolution: how you get there is not what is behind the door. */
export type NcApi = {
  readonly connect: (params: NcConnectParams) => Promise<NcConnectResult>;
  readonly connectPublic: (params: NcPublicParams) => Promise<NcPublicResult>;
  readonly connectSameLan: (params: NcSameLanParams) => Promise<NcPublicResult>;
  readonly connectInnerGateway: (params: NcInnerGatewayParams) => Promise<NcPublicResult>;
};

export type SshApi = {
  readonly authenticate: (params: RemoteAuthParams) => Promise<RemoteAuthResult>;
  readonly authenticatePublic: (params: PublicAuthParams) => Promise<PublicAuthResult>;
  /** Same-LAN login to a fellow occupant — lands on the owner's real workstation id,
   *  so it shares `PublicAuthResult` (ok + userType + machineId). */
  readonly authenticateSameLan: (params: SameLanAuthParams) => Promise<PublicAuthResult>;
  /** Login to a deep Layer-2 host through a NAT forward on the player's own inner
   *  gateway — lands on the deep host's id, so it shares `PublicAuthResult`. */
  readonly authenticateInnerGateway: (params: InnerGatewayAuthParams) => Promise<PublicAuthResult>;
};

/** What `su` hands to `env.su.elevate` to switch user on a box that is not the
 *  player's own, in a shell they ALREADY hold there: the server finds the box from
 *  that shell's session row, validates the typed password against its real
 *  `/etc/passwd`, and inserts a `kind:'su'` session at the account's tier — so the
 *  player's later writes are judged at it (the server reads the active session
 *  row's tier). Unlike ssh there's no host to resolve: the player is already on the
 *  box. Nor is there an account to name as the one switching: the row has it. */
export type SuElevateParams = {
  readonly sessionId: string;
  /** The machine the player is currently on. */
  readonly machineId: string;
  readonly username: string;
  readonly password: string;
  readonly parentSessionId: string | null;
  readonly sourceIp: string | null;
};

/** The `su` seam for a box that is not the player's own — backed by the signed
 *  `suElevate` endpoint. On success the userType is SERVER-derived from the box's
 *  `/etc/passwd`
 *  (never a client claim); errors mirror `RemoteAuthResult`. The UI wires it to the
 *  `authElevateServerSession` adapter; `core/` stays adapter-free. */
export type SuApi = {
  readonly elevate: (params: SuElevateParams) => Promise<RemoteAuthResult>;
};

/** What `passwd` hands to `env.passwd.change` to rewrite an account's hash on a box that
 *  is NOT the player's own, in a shell they already hold there. The server finds the box
 *  from that shell's session row, confirms the session is ROOT (only root may write the
 *  root-owned `/etc/passwd` on a foreign box — the same L2 gate every foreign write meets),
 *  composes the row rewrite against the box's LIVE `/etc/passwd`, writes the patch, AND
 *  server-stamps the `passwd` auth.log line — one authorized act, so a tampered client can
 *  neither write the row without the trace nor forge the time. The new password crosses as
 *  its md5 hash, never in the clear: there is nothing to compare here, only to store, so the
 *  plaintext never leaves the client. */
export type PasswdChangeParams = {
  /** The machine the player is currently on (the foreign box). */
  readonly machineId: MachineId;
  /** The account whose hash is being rewritten. */
  readonly username: string;
  /** The md5 of the new password — what field 2 of the account's row becomes. */
  readonly newHash: string;
};

/** The outcome of a foreign-box password change. `not_authorized` is the server's L2
 *  refusal (the session is not root) — the command refuses a non-root caller up front, so
 *  this is the rare race where the session lapsed between the check and the call.
 *  `user_not_found` is the box having no such account; `network_error` is OUR side failing
 *  to complete the round-trip. */
export type PasswdChangeResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly error: 'not_authorized' | 'user_not_found' | 'network_error';
    };

/** The `passwd` seam for a box that is not the player's own — backed by the signed
 *  `passwdChange` endpoint. The UI wires it to the `changeServerPasswd` adapter; `core/`
 *  stays adapter-free. Only a `passwd` typed off a FOREIGN box calls it; the own box
 *  rewrites `/etc/passwd` through `env.patches.write` and logs through `env.log`. */
export type PasswdApi = {
  readonly change: (params: PasswdChangeParams) => Promise<PasswdChangeResult>;
};

/** What a reboot's eviction can report back. Deliberately NOT `PatchResult`: a
 *  refusal there means a file could not be written, and none of those answers is
 *  reachable from here. Today the only failure is not reaching the server at all. */
export type RebootEvictResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: 'network_error' };

/** The eviction seam — backed by the signed `rebootMachine` endpoint. A reboot
 *  ends the machine's sessions in ONE act named by the machine, which is what lets
 *  it reach a session no hop chain on the player's screen is standing on.
 *
 *  Alone among the fire-and-forget session writes, its answer is load-bearing: a
 *  swallowed failure elsewhere costs a log line, and a swallowed failure here
 *  hands the player a convincing reboot animation and a live intruder. `reboot`
 *  reports it rather than absorbing it. */
export type RebootApi = {
  readonly evict: (machineId: MachineId) => Promise<RebootEvictResult>;
};

/** How a terminal learns that a hop BENEATH the box it stands on went down. The
 *  server ends every session stacked above a lost hop, but the box under the
 *  player's feet never rebooted, so nothing on it can tell them; only the rows can.
 *  `null` is a server that could not be asked, which tells the player nothing. */
export type ChainApi = {
  readonly openSessionIds: () => Promise<ReadonlySet<string> | null>;
};

/** What `mysql` hands the connect action. No `sessionId` and no `parentSessionId`,
 *  alone among the doors: a database connection mints NO session row, so there is
 *  nothing to name it and nothing to hang it from. The credential travels with every
 *  statement instead, which is what makes "this door reads no filesystem" structural
 *  rather than enforced. */
export type MysqlConnectParams = {
  readonly essid: string;
  readonly targetIp: string;
  /** The port to connect ON. Against an inner gateway a port other than its own sshd
   *  addresses the hidden layer BEHIND it, which is the only way a deep box can be
   *  named at all — its address is absent from the generated LAN. */
  readonly port: number;
  readonly username: string;
  readonly password: string;
  /** The box the shell stands on. The server places the caller by it and derives the
   *  address the target's `/var/log/mysql.log` records, so a crafted request cannot
   *  write a login up from an address the traffic never used. */
  readonly callerMachineId: MachineId;
};

/** The outcome of a database login: opened, or refused.
 *
 *  The refusal carries NO reason, and that is the point rather than an omission. An
 *  unknown account and a wrong password have to be one answer — an error that told
 *  them apart would let a player enumerate which accounts the database has by typing
 *  names at it. Saying nothing is how the client is kept unable to leak the
 *  difference even by accident. */
export type MysqlConnectResult =
  /** The box's own name, which through a forward only the server can know. */
  | { readonly ok: true; readonly hostname: string }
  /** Nothing was there to refuse the credential: no route to the box, or no daemon on
   *  the port reached. Distinct from `denied` and safe to be — a scan already tells
   *  anyone who asks whether a box runs a database, so this separates a missing BOX
   *  from a bad credential without ever separating the two halves of one. */
  | { readonly ok: false; readonly reason: 'unreachable' | 'refused' }
  /** The credential was refused. `fromIp` is the address the daemon SAW, which through
   *  a forward is the fronting gateway's `.1` rather than the caller's — so the error
   *  the player reads is the same string the box wrote down. */
  | { readonly ok: false; readonly reason: 'denied'; readonly fromIp: string };

/** The database door, client side. One call and no session pair, unlike `ftp`'s:
 *  there is no row to enter and none to leave, so nothing here holds state between
 *  statements. */
export type MysqlApi = {
  readonly connect: (params: MysqlConnectParams) => Promise<MysqlConnectResult>;
  /** Hold the opened connection and put the terminal at `mysql>`. What is held is
   *  exactly what `connect` was given, and that is the mechanism rather than a
   *  coincidence: with no session row to name, every statement re-sends the whole
   *  credential, so the prompt has to keep it. */
  readonly enter: (connection: MysqlConnectParams) => void;
  /** Drop it and hand the terminal back to the shell that never moved. Nothing to
   *  end server-side — there was never a row — so unlike `ftp.leave` this is purely
   *  local state. */
  readonly leave: () => void;
  /** Run one statement and get back what a terminal would print. */
  readonly run: (params: MysqlStatementParams) => Promise<MysqlStatementResult>;
};

/** What one statement is sent with: the whole held credential, again. There is no
 *  session id to send instead — the door mints no session row by design, not by
 *  oversight — which is also why a datadir edited between two statements bites on the second. */
export type MysqlStatementParams = MysqlConnectParams & {
  /** The line exactly as the player typed it. Parsed on the server, so a syntax
   *  error is the database's answer rather than the client's guess. */
  readonly statement: string;
};

/**
 * What came back from a statement.
 *
 * `answered` carries rendered lines and nothing else — never rows. A response
 * carrying the result set would hand this client every row the account was not
 * allowed to select, in a field the terminal never draws and anyone watching the
 * wire can read.
 *
 * `lost` is every other outcome collapsed: the box gone, the daemon stopped, the
 * credential no longer valid, the request never arriving. From the prompt's side
 * they are one condition — the connection this prompt stands for is no longer
 * there — and there is no session to invalidate, so the next statement is the only
 * thing that can discover it.
 */
export type MysqlStatementResult =
  | { readonly kind: 'answered'; readonly output: readonly string[]; readonly failed: boolean }
  | { readonly kind: 'lost' };

/** What `redis-cli` hands the connect action. No session id, like the database door's —
 *  and no credential either, which is this door alone. A store answers to one secret or
 *  to none, and the secret belongs to the SERVICE, so there is no account to name and
 *  nothing to send in the handshake. */
export type RedisConnectParams = {
  readonly essid: string;
  readonly targetIp: string;
  /** The port to connect ON. Against an inner gateway a port other than its own sshd
   *  addresses the hidden layer BEHIND it, which is the only way a deep box can be
   *  named at all. */
  readonly port: number;
  /** The box the shell stands on. The server places the caller by it and derives the
   *  address the target's `/var/log/redis.log` records the arrival from. */
  readonly callerMachineId: MachineId;
};

/** The outcome of opening a store: opened, or nothing there to open.
 *
 *  There is no `denied`. Nothing was sent that could be refused, so the only two
 *  answers are the box's — it is there and serving, or it is not. Whether the store
 *  holds a SECRET is deliberately not among them: that is discovered by asking it a
 *  question, exactly as the real client discovers it. */
export type RedisConnectResult =
  /** The box's own name, which through a forward only the server can know. */
  | { readonly ok: true; readonly hostname: string }
  | { readonly ok: false; readonly reason: 'unreachable' | 'refused' };

/** What the PROMPT holds. The address `connect` was given, and — once a store has let
 *  the player past its lock — the password that did it.
 *
 *  Deliberately NOT what `connect` takes. That round-trip judges nothing, so handing it
 *  a secret would put one on the wire where nothing could weigh it. The credential is
 *  acquired at the prompt, by an `AUTH` the daemon accepted, and lives only here. */
export type RedisConnection = RedisConnectParams & {
  readonly password?: string;
};

/** What one statement is sent with: the connection again, plus the line. The whole
 *  connection travels because there is no session row to name instead — the same
 *  mechanism the database door uses. Its credential is a username and a password named
 *  at connect time; this one's is a password a store handed back, or none at all. */
export type RedisStatementParams = RedisConnection & {
  /** The line exactly as the player typed it. Parsed on the server, so an unknown verb
   *  is the daemon's answer rather than the client's guess. */
  readonly statement: string;
};

/**
 * What came back from a statement.
 *
 * `answered` carries rendered lines and nothing else — never the store. A response
 * carrying it would hand this client every value the caller never asked for, in a
 * field the terminal never draws.
 *
 * `lost` is every other outcome collapsed: the box gone, the daemon stopped, the
 * request never arriving. From the prompt's side they are one condition, and there is
 * no session to invalidate — so the next statement is the only thing that can discover
 * it.
 */
export type RedisStatementResult =
  | { readonly kind: 'answered'; readonly output: readonly string[]; readonly failed: boolean }
  | { readonly kind: 'lost' };

/** The key-value door, client side. Shaped exactly like the database door's, which is
 *  the point: what differs between them is what they carry, not how a sub-shell holds
 *  one. */
export type RedisApi = {
  readonly connect: (params: RedisConnectParams) => Promise<RedisConnectResult>;
  /** Hold the opened connection and put the terminal at `redis> `. With no session row
   *  to name, every statement re-sends the whole connection, so the prompt has to keep
   *  it — and called again with a password an `AUTH` just proved, this is also how the
   *  prompt starts carrying one. */
  readonly enter: (connection: RedisConnection) => void;
  /** Drop it and hand the terminal back to the shell that never moved. Nothing to end
   *  server-side — there was never a row. */
  readonly leave: () => void;
  /** Run one statement and get back what a terminal would print. */
  readonly run: (params: RedisStatementParams) => Promise<RedisStatementResult>;
};

/** What `snmpwalk` hands the walk action. The community is the only thing sent, and it
 *  names no account: a community string belongs to the SERVICE, exactly as a store's
 *  password does. */
export type SnmpWalkParams = {
  readonly essid: string;
  readonly targetIp: string;
  /** The forwarded port a device BEHIND a gateway is named by. Absent is the agent's
   *  own 161 — the device standing at the address itself. */
  readonly port?: number;
  readonly community: string;
  /** The box the shell stands on. The server places the caller by it and derives the
   *  address the target's `/var/log/snmpd.log` records the walk from. */
  readonly callerMachineId: MachineId;
};

/** The outcome of a walk: what the device is, what it does, or nothing.
 *
 *  The TIER is stated rather than inferred from whether a port table came back. A
 *  default-deny router forwards nothing, so an empty table is the ordinary read-write
 *  answer; a client that read its absence as read-only would tell most players their
 *  cracked community had been refused.
 *
 *
 *  The failure carries NO REASON, and that absence is the design. A device that is not
 *  there, one whose agent was stopped, and one that refused the community are one
 *  answer to this client — a real agent drops a bad community in silence, and a reason
 *  here would let a sweep sort devices into worth-cracking and not before it spent a
 *  single word of a wordlist. The server keeps the distinction, because the log it
 *  writes has to. */
export type SnmpWalkResult =
  | { readonly ok: true; readonly tier: 'read-only'; readonly identity: SnmpIdentity }
  | {
      readonly ok: true;
      readonly tier: 'read-write';
      readonly identity: SnmpIdentity;
      readonly portTables: readonly SnmpPortTable[];
    }
  | { readonly ok: false };

/** What `snmpset` hands the write action. The ASSIGNMENT travels as the player typed
 *  it: the grammar and every refusal belong to the agent, because a client that parsed
 *  them would be a second authority on what a rule is — standing beside the file's own
 *  parser — and a client that could be told what to send. */
export type SnmpSetParams = {
  readonly essid: string;
  readonly targetIp: string;
  /** The forwarded port a device BEHIND a gateway is named by. Absent is the agent's
   *  own 161 — the device standing at the address itself. */
  readonly port?: number;
  readonly community: string;
  readonly assignment: string;
  /** The box the shell stands on. The server places the caller by it and derives the
   *  address the target's `/var/log/snmpd.log` records the write from. */
  readonly callerMachineId: MachineId;
};

/** The outcome of a set: the state the port is now in, the agent's refusal, or silence.
 *
 *  A `null` refusal is the silence a walk answers with, and carries no reason for the
 *  same reason: an absent device, a stopped agent and a refused community are one
 *  answer to this client. A refusal that is PRESENT means the community was accepted —
 *  the caller is talking to the agent, and has earned an answer that says what was
 *  wrong. */
export type SnmpSetResult =
  | { readonly ok: true; readonly oid: string; readonly value: string }
  | { readonly ok: false; readonly refusal: SnmpSetRefusal | null };

/** The device door, client side. ASK what a device is, or SET what it does — the two
 *  tiers of one protocol, and the only door in the game whose write needs no session. */
export type SnmpApi = {
  readonly walk: (params: SnmpWalkParams) => Promise<SnmpWalkResult>;
  readonly set: (params: SnmpSetParams) => Promise<SnmpSetResult>;
};

/** What `hydra` hands the crack action. `essid` is the network the shell stands on,
 *  derived client-side from the vantage and re-derived server-side from the session —
 *  the two must agree or the sweep is refused. `callerMachineId` names the box the shell
 *  is on, whose wordlist is read and from whose place on the network the source address
 *  is derived; the server verifies it belongs to the caller, so it is a lookup key, not a
 *  privilege claim. `port` absent is the named service's default. `username` absent means
 *  sweep every account the target has. No `sourceIp`: the address the target records is
 *  the vantage's, derived server-side, never a claim. */
export type HydraCrackParams = {
  readonly essid: string;
  readonly target: string;
  readonly service: string;
  readonly port: number | undefined;
  readonly username: string | undefined;
  readonly callerMachineId: string;
};

export type HydraCrackResult =
  | {
      readonly ok: true;
      /** The port the service was actually found listening on. */
      readonly port: number;
      /** `username` is absent for the door whose secret belongs to the SERVICE rather
       *  than to a person — a store has one lock and no accounts, so there is no name
       *  to report beside the password. */
      readonly cracked: readonly { readonly username?: string; readonly password: string }[];
      /** False when the caller has no wordlist file — distinct from a wordlist
       *  that simply matched nothing, which is a hardened target rather than a
       *  broken setup. */
      readonly wordlistFound: boolean;
    }
  | { readonly ok: false; readonly error: string };

/** The credential-cracking seam, backed by the single signed `hydraCrack` endpoint.
 *  What is crackable is decided server-side against the same `/etc/passwd` `ssh` reads,
 *  so the two tools can never disagree about a credential — and the ONE action resolves
 *  every target (own LAN, a deep layer, a fellow occupant, a public address) through the
 *  same reach `ssh` and the data doors use, so a box dark to one is dark to all. */
export type HydraApi = {
  readonly crack: (params: HydraCrackParams) => Promise<HydraCrackResult>;
};

/** The two kinds of shell a fired CVE can hand over. Narrowed from `SessionKind`
 *  rather than spelled out again, so the server that mints the row and the command
 *  that pushes it cannot drift into disagreeing about what an exploit may open. */
export type ExploitShellKind = Extract<SessionKind, 'exploit' | 'exploit_limited'>;

/** What `msfconsole` hands the exploit action: an address and a port, and nothing
 *  else. There is no version, CVE, effect or tier field because none of those are
 *  the client's to claim — the server recomputes every one of them from its own
 *  clock and the target's own manifest, so a door that asks for nothing has nothing
 *  for a caller to lie about. */
export type ExploitRunParams = {
  readonly sessionId: string;
  readonly essid: string;
  readonly targetIp: string;
  /** Required, unlike an ssh login's optional port: an exploit is aimed at ONE
   *  listener, and which daemon answers there is the whole of what decides the
   *  outcome. */
  readonly port: number;
  /** The box the shell stands on — the server reads WHERE the caller is from the session
   *  they hold on it and derives the source address itself, so a fire from a hop reaches
   *  the hop's network and is traced to the hop. */
  readonly callerMachineId: MachineId;
  /** The account the shell runs as: whose `~/.msf4/modules/` the server reads the
   *  caller's exploit modules from. Believed only on the caller's own workstation, which
   *  has no session row to say it; everywhere else the row decides. */
  readonly callerAccount?: string;
  readonly parentSessionId: string | null;
  /** The third token the player typed, if any — the path a read effect reads. The
   *  client cannot know which effect it will get before firing, so it forwards
   *  whatever was typed and the server uses it or asks for one. Present-and-undefined
   *  when nothing was typed, since the caller always sets it. */
  readonly arg?: string | undefined;
  /** The bytes behind the LOCAL half of a `local:remote` token, read off the box the
   *  tool is run from. A write effect's payload can only come from here: the server
   *  regenerates the TARGET and has no view of the attacker's own filesystem, so bytes
   *  it was not sent are bytes it cannot get. Undefined whenever the third token was
   *  not a pair, or named a file this shell could not read. */
  readonly content?: string | undefined;
  /** What the attacker's script DID, for the hole that runs one. The script ran on THIS
   *  machine — the server holds no interpreter for player-supplied source, and building
   *  one there would run that source inside the server — so what travels is the writes it
   *  made rather than the text that made them. Undefined whenever the third token named no
   *  script this shell could read, which reaches the server as the same fire as naming
   *  none at all. */
  readonly writes?: readonly { readonly path: string; readonly content: string }[] | undefined;
  /** The fire came from a script, which has nowhere to put a shell down — so the server
   *  answers a shell hole without opening a session nobody would stand in. */
  readonly scripted?: boolean | undefined;
  /** Step 1 of a script run: the client has read a script off its own box and is ready to
   *  run it, but needs the target first. Set on the fire that asks for the box; the server
   *  answers a script hole with the tier-filtered tree, and the client fires again with the
   *  writes the script then made. Carried without `writes`. */
  readonly scriptReady?: boolean | undefined;
};

/** What came back. On success the CVE is the attacker's to keep — they earned it,
 *  it is what names the hole in the defender's log, and later effects key on it —
 *  and the username is there because only the box knew who it was going to admit.
 *
 *  `not_vulnerable` is the ONE refusal for everything that did not open: nothing
 *  listening, a filtered port, a planted listener with no package behind it, and a
 *  daemon still inside its safe window. A bounce must tell an attacker only that
 *  they did not get in, or a failed exploit becomes a free scan. */
export type ExploitRunResult =
  | {
      readonly ok: true;
      readonly cve: string;
      readonly severity: CveSeverity;
      readonly username: string;
      readonly userType: UserType;
      readonly kind: ExploitShellKind;
      /** The box the session actually landed on, as the SERVER resolved it. Carried for
       *  the same reason `PublicAuthResult` carries one: a target off the generated LAN —
       *  another player's box behind a forward, or a fellow occupant at an octet the
       *  generator never filled — has no id this side can derive, and deriving one anyway
       *  would name the seeded sibling that would have stood there instead. */
      readonly machineId: string;
      /** The network that box belongs to — where the shell stands. A public gateway's is
       *  not the caller's own, so this too is the server's answer. */
      readonly essid: string;
    }
  /** A read effect is not a foothold: it hands back a file read at the tier the
   *  severity granted, and stands the player nowhere. `read` carries the outcome —
   *  the bytes, or why the tier could not have them. */
  | {
      readonly ok: true;
      readonly effect: 'file_read';
      readonly cve: string;
      readonly severity: CveSeverity;
      readonly tier: UserType;
      readonly read: FsReadResult;
    }
  /** The same effect, fired with no path: the scan never says a CVE reads rather than
   *  lands a shell, so the first fire is how the player learns it and is asked for a
   *  target. Nothing was read, so nothing was logged. */
  | {
      readonly ok: true;
      readonly effect: 'file_read';
      readonly cve: string;
      readonly severity: CveSeverity;
      readonly tier: UserType;
      readonly needsArg: true;
    }
  /** The other read effect: a directory's entries read at the granted tier, standing the
   *  player nowhere. `list` carries the outcome — the entries, or why the tier could not
   *  read them. */
  | {
      readonly ok: true;
      readonly effect: 'dir_list';
      readonly cve: string;
      readonly severity: CveSeverity;
      readonly tier: UserType;
      readonly list: FsListResult;
    }
  /** dir_list fired with no path — the same reveal-by-firing as file_read's. */
  | {
      readonly ok: true;
      readonly effect: 'dir_list';
      readonly cve: string;
      readonly severity: CveSeverity;
      readonly tier: UserType;
      readonly needsArg: true;
    }
  /** A reset opens nothing either: it changes the lock on the account the severity granted
   *  and hands back the key. `username` is whose account moved and `password` the plaintext
   *  the box will now take — the attacker's alone, since the target's own log names the CVE
   *  and never this. It aims at no path, so it has no needs-arg shape to pair with. */
  | {
      readonly ok: true;
      readonly effect: 'password_reset';
      readonly cve: string;
      readonly severity: CveSeverity;
      readonly tier: UserType;
      readonly username: string;
      readonly password: string;
    }
  /** A backdoor opens a door and walks away from it, standing the player nowhere. `port`
   *  is the whole of what was earned: the number is not derivable from anything a scan
   *  reported, so a player who cannot read it back holds a door they can never come
   *  through. No username — the line on the box names the account, and the attacker's
   *  business is with the port. */
  | {
      readonly ok: true;
      readonly effect: 'backdoor_port_open';
      readonly cve: string;
      readonly severity: CveSeverity;
      readonly tier: UserType;
      readonly port: number;
    }
  /** A write plants something of the attacker's ON the box and stands them nowhere. The
   *  bytes came from THIS machine — the server has no view of it — so the only news
   *  coming back is whether they landed and where. `path` is the server's own resolved
   *  destination rather than the half the player typed: the box is the side that
   *  resolved it, so it is the only side that knows where the file actually went. It is
   *  on the failure arm too, because a refusal has to name the remote path and the typed
   *  token holds a local half that means nothing on the target. */
  | {
      readonly ok: true;
      readonly effect: 'file_write';
      readonly cve: string;
      readonly severity: CveSeverity;
      readonly tier: UserType;
      readonly write:
        | { readonly ok: true; readonly bytes: number; readonly path: string }
        | {
            readonly ok: false;
            readonly error: 'not_found' | 'permission_denied' | 'is_directory';
            readonly path: string;
          };
    }
  /** The write fired with no `local:remote` pair — the same reveal-by-firing the reads
   *  answer with, since a scan never says which effect a CVE carries. */
  | {
      readonly ok: true;
      readonly effect: 'file_write';
      readonly cve: string;
      readonly severity: CveSeverity;
      readonly tier: UserType;
      readonly needsArg: true;
    }
  /** A script of the attacker's own ran on the box and stood them nowhere. Blind by
   *  design: there is no payload arm here because nothing is handed back — not the
   *  script's output, which was never captured, and not a count of what it managed to
   *  write, which would answer a question about the target's permissions that the
   *  player never got to ask. What the effect did is visible only on the box. */
  | {
      readonly ok: true;
      readonly effect: 'script_exec';
      readonly cve: string;
      readonly severity: CveSeverity;
      readonly tier: UserType;
    }
  /** Step 1 of a script run: the box as it stands, filtered to the granted tier, handed
   *  back for the client to run the script against before it fires again with the writes
   *  the script made. The tree is the one thing a script fire reads back — every other
   *  script answer is blind — because running player source on the server is the very thing
   *  the two-step dance avoids. */
  | {
      readonly ok: true;
      readonly effect: 'script_exec';
      readonly cve: string;
      readonly severity: CveSeverity;
      readonly tier: UserType;
      readonly tree: Directory;
    }
  /** The same hole fired with nothing to run — either no third token at all, or one
   *  naming a script this box could not read. The tool tells those two apart itself,
   *  knowing which of them happened; the server only knows it was handed nothing. */
  | {
      readonly ok: true;
      readonly effect: 'script_exec';
      readonly cve: string;
      readonly severity: CveSeverity;
      readonly tier: UserType;
      readonly needsArg: true;
    }
  | {
      readonly ok: false;
      // `too_large` never reached the box: the fire would sign past `MAX_SIGNED_PAYLOAD`,
      // so it is refused before it leaves and says nothing about the target.
      readonly error: 'not_vulnerable' | 'host_unreachable' | 'network_error' | 'too_large';
    };

/** What `msfconsole --local` hands the server on a box that is not the player's own:
 *  the box the shell stands on, the command whose linked library carries the hole, and
 *  the PATH the tool was run from — so the server can confirm a runnable `msfconsole` is
 *  really there rather than take a forged client's word.
 *  No version, CVE, effect or tier: the server recomputes every one from the box's own
 *  manifest and its own clock, exactly as `ExploitRunParams` withholds them from the
 *  network path. The player's OWN open session on the box is the authorization, resolved
 *  server-side from the verified key — there is no password to send. */
export type ExploitLocalElevateParams = {
  readonly sessionId: string;
  /** The box the shell stands on, which the server rebuilds: another player's
   *  workstation, the access point's gateway, or a machine the network generates. */
  readonly machineId: string;
  /** The `<command>` the player named (`su`), whose linked libraries carry the hole. */
  readonly command: string;
  /** Where the client resolved `msfconsole` from — `/usr/bin/msfconsole` for an
   *  installed copy, `/tmp/msfconsole` for one carried in. The server re-checks the
   *  box really holds a runnable `msfconsole` there. */
  readonly commandPath: string;
  readonly parentSessionId: string | null;
  /** The third token the player typed, if any — the path a read effect reads, the file a
   *  write effect writes. Forwarded blind, exactly as the network path forwards it. */
  readonly arg?: string | undefined;
  /** The bytes behind the LOCAL half of a `local:remote` token, read on this side at the
   *  shell's own tier. A write effect's payload can only come from here: the server reads
   *  nothing on the firing shell's behalf. */
  readonly content?: string | undefined;
  /** What a script effect's run wrote on this side, re-walked at the granted tier
   *  server-side. Undefined whenever no script ran, which reaches the server as the same
   *  fire as naming none at all. */
  readonly writes?: readonly { readonly path: string; readonly content: string }[] | undefined;
  /** The fire came from a script — see `ExploitRunParams.scripted`. */
  readonly scripted?: boolean | undefined;
  /** Step 1 of a script run — see `ExploitRunParams.scriptReady`. The `--local` path asks
   *  for the box the same way the network fire does. */
  readonly scriptReady?: boolean | undefined;
};

/** The exploit seam. `run` fires at a network service; `elevateLocal` fires a library
 *  CVE on a box the player already holds a session on and does not own — the passwordless
 *  `--local` the server answers. Both answer with the same `ExploitRunResult`: the effect union
 *  is the server's, whichever door reached it, so the client renders one shape. Backed by
 *  the signed `exploitCreateSession` and `exploitLocalElevate` endpoints respectively. */
export type ExploitApi = {
  readonly run: (params: ExploitRunParams) => Promise<ExploitRunResult>;
  readonly elevateLocal: (params: ExploitLocalElevateParams) => Promise<ExploitRunResult>;
};

/** What `nmap` hands to the scan action so the server can record the scan on each
 *  host it touched. The server regenerates the LAN + hosts from the essid, places the
 *  caller on it from `callerMachineId`, and writes `/var/log/kern.log` itself — the
 *  client never names a path, a content or the address the scan came from. */
export type ScanRecordParams = {
  readonly essid: string;
  /** The raw nmap target — a single IP (`x.y.z.w`) or a range (`x.y.z.A-B`). */
  readonly target: string;
  /** The box the scan runs on: the server reads where it stands from that session. */
  readonly callerMachineId: string;
};

/** What `dig @<server> axfr` hands the transfer-trace action so the server can record
 *  it on the name server. The client names only the network and the server IP — the
 *  server recomputes the verdict from generation and derives the source IP from the
 *  verified key, so it never claims who it is, when, or whether the box agreed. */
export type ZoneTransferRecordParams = {
  readonly essid: string;
  readonly serverIp: string;
  /** The box the transfer ran from: the server places the caller by it and derives the
   *  source address the named.log line records, rather than trusting a client claim. */
  readonly callerMachineId: string;
};

/** The server-resolved result of scanning a public IP (Story 1). `found` is host
 *  up/down; `ports` are the resolved machine's REAL open ports, read server-side
 *  from the owner's `/var/run/*.pid` record (empty when the host is down or runs
 *  no services). */
export type PublicScanResolution = {
  readonly found: boolean;
  readonly ports: readonly OpenPort[];
};

/** The scan seam. `record` is the fire-and-forget own-LAN scan logger (signed
 *  `nmapScan` endpoint). `resolvePublic` is the cross-player resolution of a
 *  public-IP scan against ANOTHER identity's registered network (signed
 *  `resolvePublicScan` endpoint) — unlike `record` it is load-bearing: its result
 *  drives the scan output. The UI wires both to adapters; `core/` stays
 *  adapter-free. */
export type ScanApi = {
  readonly record: (params: ScanRecordParams) => Promise<void>;
  /** Fire-and-forget logger for a zone transfer (signed `recordZoneTransfer` endpoint):
   *  the transfer resolves CLIENT-side, and this records it — or its refusal — as a
   *  `/var/log/named.log` line on the name server, readable once the player roots it.
   *  Best-effort like `record`: a logging failure never surfaces to the transfer. */
  readonly recordZoneTransfer: (params: ZoneTransferRecordParams) => Promise<void>;
  /** `callerMachineId` on this and every resolver below is the box the scan runs on:
   *  the server answers only for a network that box stands on, and a public scan is
   *  traced to that network. */
  readonly resolvePublic: (
    target: string,
    callerMachineId: string,
  ) => Promise<PublicScanResolution>;
  /** Resolve the player's OWN-LAN `nmap` of an inner gateway server-side (signed
   *  `resolveInnerGatewayScan` endpoint): its own sshd PLUS any LIVE NAT forward to
   *  the deep layer behind it, read from the gateway's journal at the upstream
   *  (`external`) vantage — the forward lives server-side, so it can't be computed
   *  from the client's static world. Load-bearing like `resolvePublic`. */
  readonly resolveInnerGateway: (
    essid: string,
    target: string,
    callerMachineId: string,
  ) => Promise<PublicScanResolution>;
  /** Resolve ONE box the ACCESS POINT owns on the player's own LAN server-side — an NPC
   *  sibling, or the `.1` gateway every occupant of the ESSID shares (signed
   *  `resolveSameLanScan` endpoint). The seeded tree a client can rebuild for itself is
   *  the box the world SHIPPED; everything anyone has since done to it — a package
   *  upgraded out of its vulnerable window, a planted listener, a stopped daemon, a
   *  `/boot` tombstone — lives on that machine's server-side journal, so a locally
   *  resolved scan describes a box that stopped existing at the first write to it.
   *
   *  Three outcomes, as `resolveOccupant` has: `found: true` carries the ports,
   *  `found: false` is a resolved host-DOWN (a bricked box), and `null` is OUR round
   *  trip failing — not either of those, because the host list has already placed this
   *  box on the LAN, and falling back to the seeded read would tell the very lie this
   *  path exists to end, silently. */
  readonly resolveSameLan: (
    essid: string,
    target: string,
    callerMachineId: string,
  ) => Promise<PublicScanResolution | null>;
  /** The addresses the shell's box reaches whose box can no longer boot (signed
   *  `resolveDownHosts` endpoint): the access point's own on the LAN, a fellow player's,
   *  or one on a deep layer it reaches. A fellow player on an octet answers there, not
   *  the box the network rolled at it. One round trip for all of them. A failure answers
   *  none down: the world has already placed every box, and our failed round trip says
   *  nothing about any of them. */
  readonly resolveDownHosts: (essid: string, callerMachineId: string) => Promise<readonly string[]>;
  /** Fetch the current ESSID's OTHER occupants for a same-LAN scan (signed
   *  `resolveOccupants` endpoint). `nmap` merges the result over its generated LAN so
   *  a fellow player shows up as a real host. Additive: degrades to an empty list
   *  (server down, or the viewer isn't on that LAN) rather than failing the scan.
   *  `callerMachineId` is the box the command runs from; without it the server reads
   *  the viewer as standing at home. */
  readonly resolveOccupants: (
    essid: string,
    callerMachineId?: string,
  ) => Promise<readonly OccupantProjection[]>;
  /** Resolve ONE fellow occupant's real open ports server-side (signed
   *  `resolveOccupantScan` endpoint). Their box is built from THEIR identity and THEIR
   *  journal, so — unlike a generated sibling, whose filesystem keys on the host IP —
   *  the client cannot read it from its own seed without fabricating the NPC that octet
   *  would have rolled.
   *
   *  Three outcomes, because the scan turns them into three different sentences.
   *  `found: true` carries the ports. `found: false` is a resolved host-DOWN: a bricked
   *  box, or an address whose occupant has just left. `null` is OUR round-trip failing,
   *  and is deliberately not either of those — the occupant list has already said this
   *  box is on the LAN, so reporting it down would blame a live neighbour for our own
   *  outage. */
  readonly resolveOccupant: (
    essid: string,
    target: string,
    callerMachineId: string,
  ) => Promise<PublicScanResolution | null>;
  /** Fetch what is in wifi range (signed `resolveOccupiedEssids` endpoint): the town the
   *  player stands in, and the ESSID NAMES anyone currently occupies, global and
   *  name-only, so `airodump-ng` can inject live networks into the scan for organic
   *  discovery, and the networks the player holds a lease on. Never fails the scan: with
   *  the server down it answers the town the player's key draws and nothing occupied or
   *  leased. */
  readonly resolveOccupiedEssids: () => Promise<WifiRange>;
};

/** What a WiFi scan can reach: the town the player stands in, whose networks are the only
 *  ones in range, the networks other players occupy, by name alone, and the networks the
 *  player holds a lease on, every one of which in that town the scan shows. */
export type WifiRange = {
  readonly town: string;
  readonly occupiedEssids: readonly string[];
  readonly leasedEssids: readonly string[];
};

/** What the ledger holds at one address. `nextSequence` is the number the next
 *  transfer out of it has to name. An address the ledger has never seen answers
 *  zero for both, so there is no "unknown address" among the outcomes. */
export type WalletBalanceResult =
  | { readonly ok: true; readonly balance: number; readonly nextSequence: number }
  /** OUR side failing to ask, or an answer that was not one. Never a balance. */
  | { readonly ok: false; readonly error: 'network_error' };

/** What the wallet hands over to move coins: the key that signs, and what it
 *  signs. The sending address is the key's own and is named nowhere. */
export type WalletTransferOrder = {
  /** Hex-encoded private key of the sending wallet. Signs, and is never sent. */
  readonly keyHex: string;
  readonly to: string;
  readonly amount: number;
  /** The sending address's next sequence number, as a balance read gave it. */
  readonly sequence: number;
};

export type WalletTransferResult =
  | { readonly ok: true }
  /** The ledger's own refusal, or OUR side failing to ask. After a
   *  `network_error` the coins may have moved or not: nothing here knows. */
  | { readonly ok: false; readonly error: TransferRefusal | 'network_error' };

/** What one address has sent and received, newest first. The ledger hands over
 *  only the latest few and never says whether there were more. An address it has
 *  never seen has an empty list, not an error. */
export type WalletHistoryResult =
  | { readonly ok: true; readonly transfers: readonly TransferRecord[] }
  /** OUR side failing to ask, or an answer that was not one. Never part of a list. */
  | { readonly ok: false; readonly error: 'network_error' };

/** The ledger seam. The ledger is public and knows addresses, not players, so a
 *  read names an address and carries nothing that says who is asking, and a
 *  transfer is signed by the wallet's key and not the player's. */
export type WalletApi = {
  readonly balance: (address: string) => Promise<WalletBalanceResult>;
  readonly history: (address: string) => Promise<WalletHistoryResult>;
  readonly transfer: (order: WalletTransferOrder) => Promise<WalletTransferResult>;
};

/** An emailit.io login: a handle and its password, sent with every request because
 *  the server keeps no mail session. */
export type MailLogin = {
  readonly handle: string;
  readonly password: string;
};

/** One message as `mail`'s list shows it. `number` is its place in the inbox, kept
 *  until it is deleted. `deliveredAt` is the server's moment of delivery, ISO 8601. */
export type InboxMessage = {
  readonly number: number;
  readonly sender: string;
  readonly subject: string;
  readonly deliveredAt: string;
  readonly read: boolean;
};

export type InboxResult =
  | { readonly ok: true; readonly messages: readonly InboxMessage[] }
  /** `host_unreachable`: emailit.io did not answer. `login_failed`: a wrong password, or
   *  a handle nobody holds, which the server does not tell apart. `throttled`: this player
   *  has guessed wrong too often in the last minute, and nothing was checked.
   *  `network_error`: OUR side failing to ask, or an answer that was not one. */
  | {
      readonly ok: false;
      readonly error: 'host_unreachable' | 'login_failed' | 'throttled' | 'network_error';
    };

/** One message opened to be read: what the list shows of it, its body as written, and the
 *  one file it carries, when it carries one. */
export type MailMessage = Omit<InboxMessage, 'read'> & {
  readonly body: string;
  readonly attachment?: MailAttachment;
};

export type MessageResult =
  | { readonly ok: true; readonly message: MailMessage }
  /** As an inbox's, and `no_message`: the inbox holds nothing by that number. */
  | {
      readonly ok: false;
      readonly error:
        | 'host_unreachable'
        | 'login_failed'
        | 'throttled'
        | 'no_message'
        | 'network_error';
    };

export type DeleteResult =
  | { readonly ok: true }
  /** As a message's: the inbox holds nothing by that number, or the login was refused. */
  | { readonly ok: false; readonly error: Exclude<MessageResult, { ok: true }>['error'] };

export type PasswdResult =
  | { readonly ok: true }
  /** As an inbox's: a wrong old password is a login that failed. */
  | { readonly ok: false; readonly error: Exclude<InboxResult, { ok: true }>['error'] };

/** A message on its way out. `to` is the recipient's handle; the domain is always
 *  emailit.io's, and the sender is whoever the login names. */
export type OutgoingMail = {
  readonly to: string;
  readonly subject: string;
  readonly body: string;
  /** One file carried with the message: its name, never the sender's path, and its
   *  content byte for byte. */
  readonly attachment?: MailAttachment;
};

/** A file as a message carries it. */
export type MailAttachment = {
  readonly name: string;
  readonly content: string;
};

export type SendResult =
  | { readonly ok: true }
  /** As an inbox's, and the two bounces: `no_mailbox`, nobody holds the recipient's handle
   *  (a system sender included); `mailbox_full`, the recipient's inbox is at its cap. And
   *  `send_limited`: this player has sent 20 in the last hour, and nothing went. */
  | {
      readonly ok: false;
      readonly error:
        | 'host_unreachable'
        | 'login_failed'
        | 'throttled'
        | 'no_mailbox'
        | 'mailbox_full'
        | 'send_limited'
        | 'network_error';
    };

/** The emailit.io seam. Every request carries the login, because the server keeps no
 *  mail session; where it comes from is the command's business, not this seam's. */
export type MailApi = {
  readonly inbox: (login: MailLogin) => Promise<InboxResult>;
  /** Open one message by its number. emailit.io marks it read when `mark` says to: `read`
   *  does, and a reply that only quotes it does not. */
  readonly read: (
    login: MailLogin,
    number: number,
    options: { readonly mark: boolean },
  ) => Promise<MessageResult>;
  /** Send a message from the login's address. */
  readonly send: (login: MailLogin, mail: OutgoingMail) => Promise<SendResult>;
  /** Delete one message by its number, for everyone who holds the password. */
  readonly delete: (login: MailLogin, number: number) => Promise<DeleteResult>;
  /** Give the account a new password, proving the old one, which the login carries. */
  readonly passwd: (login: MailLogin, newPassword: string) => Promise<PasswdResult>;
};

/** A message about to be written: who it is to, in full, its subject, and what the
 *  editor opens on. */
export type MailDraft = {
  readonly to: string;
  readonly subject: string;
  readonly content: string;
};

// ---- The boundary ----

export type CommandEnv = {
  readonly identity: Identity;
  readonly session: Session;
  readonly hopChain: HopChain;

  /** The current machine's short hostname (the `workstation` in the prompt),
   *  sourced from the player's `GameConfig.machineName`. Read by commands that
   *  render machine-identifying output — `su`'s `/var/log/auth.log` syslog line
   *  now; `uname`/other loggers (ssh/ftp) later. */
  readonly hostname: string;

  /** The PLAYER's own workstation name — `GameConfig.machineName`, the same value
   *  the registry holds as `workstation_machine_name` and hands to every other
   *  occupant of the LAN. Distinct from `hostname`, which names wherever the shell
   *  is STANDING and so becomes the remote box's name after a hop. Read by commands
   *  that must name the player's own box from anywhere. */
  readonly workstationName: string;

  /** The local host wall clock (epoch-ms) — for ephemeral, non-authoritative
   *  values like session ids. This is NOT game time: the authoritative clock is
   *  server-side (it stamps `/var/log/auth.log`, and later CVE eligibility), so
   *  commands never read a client-computed game time. */
  readonly now: () => EpochMs;

  /** `count` bytes from the browser's cryptographic source — what `ssh-keygen` draws a key
   *  from. A seam so a test can name the bytes and so know the key. */
  readonly randomBytes: (count: number) => Uint8Array;

  /** The player's own time zone (an IANA name such as `Europe/Madrid`), the one the clock
   *  on screen keeps: what mail dates its messages in. */
  readonly timeZone: string;

  readonly fs: FsView;
  readonly network: NetworkView;
  readonly output: OutputSink;
  readonly patches: PatchApi;
  readonly remote: RemoteApi;
  readonly log: LogApi;
  readonly homeNetwork: HomeNetworkApi;
  readonly ssh: SshApi;
  readonly nc: NcApi;
  readonly ftp: FtpApi;
  readonly mysql: MysqlApi;
  readonly redis: RedisApi;
  readonly snmp: SnmpApi;
  readonly scp: ScpApi;
  readonly apt: AptApi;
  readonly su: SuApi;
  readonly passwd: PasswdApi;
  readonly reboot: RebootApi;
  readonly chain: ChainApi;
  readonly scan: ScanApi;
  readonly hydra: HydraApi;
  readonly exploit: ExploitApi;
  readonly wallet: WalletApi;
  readonly mail: MailApi;

  /** Mutate the shell's cwd. UI layer owns the underlying signal; commands
   *  call this when they need to move (`cd`). FsView's `cwd()` reflects
   *  the new value on the next command's env. */
  readonly setCwd: (path: AbsPath) => void;

  /** Replace one interface in the current machine's connectivity state
   *  (read-modify-write of a single Map entry, mirrors `setCwd`). The UI owns
   *  the signal; commands call this to mutate connectivity (airmon-ng flips
   *  `monitorMode`, nmcli sets `association`/`ipv4`). Policy lives in the
   *  command — this seam is generic. `NetworkView`'s reads reflect the new
   *  value on the next command's env. */
  readonly setInterface: (name: string, iface: NetworkInterface) => void;

  /** Request a single line of interactive input from the UI — the general
   *  prompt primitive every credential command reuses (`su` now; ssh/scp/ftp/
   *  mysql/redis later). `masked` hides the input (passwords). Promise-shaped so
   *  a command awaits it inline and composes prompts sequentially (ftp's
   *  username then password). Rejects if the run is aborted (Ctrl-C). */
  readonly prompt: (opts: {
    readonly message: string;
    readonly masked: boolean;
  }) => Promise<string>;

  /** Open the editor on a message being written, and wait for it to close. Resolves with
   *  the draft as it was last written out (nano's Ctrl-O), or null when it never was:
   *  what was typed after the last write-out is lost, as an unsaved buffer is under a
   *  real `mail`. The command decides what then happens to it; the editor only edits. */
  readonly compose: (draft: MailDraft) => Promise<string | null>;

  /** Tell the terminal it has shown an address's mail up to message `highest`, so the
   *  check for new mail never announces what the player has already seen. */
  readonly mailSeen: (address: string, highest: number) => void;

  /** Elevate/switch the active session by pushing a new one onto the hop chain
   *  (sibling to `setCwd`/`setInterface`). The UI owns the session stack and
   *  reflects the new active session (prompt, tier) on the next command's env.
   *  `su` pushes a root session; ssh/nc push remote sessions later. */
  readonly pushSession: (session: Session) => void;

  /** Drop the active session, returning to the one beneath it on the hop chain
   *  (the inverse of `pushSession`). The UI restores the previous tier/prompt
   *  AND working directory. `exit` calls this only when `hopChain` is non-empty
   *  (at the base login session there is nothing to return to). Later reused by
   *  every "leave this hop" transition (ssh/nc session exits). */
  readonly popSession: () => void;

  /** Wipe the player's game and start fresh — the game-only `reset` command's
   *  seam. The UI owns the actual side effect (clear all client-persisted state,
   *  regenerating the identity, then reload to the intro screen); `core/` only
   *  knows there's a trigger. Fire-once: the reload is deferred a beat so the
   *  command's `Resetting game...` line renders before the page tears down. */
  readonly resetGame: () => void;

  /** Empty the screen — `clear`'s seam. The UI owns what "the screen" is (the
   *  scrollback, and the boot banner standing above it) because `core/` has no
   *  notion of either. It deliberately does NOT touch the command history: a
   *  cleared screen is not a forgotten one, and ↑ still recalls the line typed
   *  before the clear, exactly as it does in bash. */
  readonly clearScreen: () => void;

  /** The theme the terminal is wearing — `theme`'s listing marks it, and its
   *  refusal leaves it standing. A getter rather than a value because `env` is
   *  built per submitted line: a value would be a snapshot of the palette as it
   *  was when the line was typed. */
  readonly currentTheme: () => ThemeId;

  /** Switch the terminal's theme — `theme <name>`'s seam. The UI owns both
   *  halves of what switching means (painting the custom properties and
   *  remembering the choice), and does them in ONE place, so the screen and the
   *  stored value cannot disagree. `core/` only knows a valid id went out. */
  readonly setTheme: (id: ThemeId) => void;

  /** Which neon effects are on — `effects`' listing. A getter for the same reason
   *  as `currentTheme`. */
  readonly currentEffects: () => Effects;

  /** Switch one neon effect — `effects <name> <on|off>`'s seam. The UI owns what
   *  that means (repainting and remembering it), in one place, as with `setTheme`. */
  readonly setEffect: (name: EffectName, on: boolean) => void;

  /** Open another terminal — `xterm`'s seam. The UI owns what a second terminal
   *  IS (a browser tab, told at boot not to rehydrate the hop chain so it comes
   *  up on the player's own box rather than inside whatever this one is ssh'd
   *  into). `core/` only knows another one was asked for. Fire-and-forget: the
   *  new terminal is a whole separate boot, so there is no result to hand back
   *  and nothing here to await. */
  readonly openTerminal: () => void;

  /** Name the command running INSIDE another one, or `null` when none is —
   *  sibling to `setCwd`/`setInterface`, and the UI owns the signal as it does
   *  for those. Only `node` has a child today: a script calling `nmap` should
   *  show `nmap` on the busy bar for the length of that scan, not `node` for the
   *  length of the script, which tells the player nothing about what is taking
   *  the time.
   *
   *  `null` means "no child", NOT "nothing is running" — the UI falls back to
   *  whatever the submitted line was called. That is why the name of the hosting
   *  command never appears here: `core/` would have to know it, and the UI
   *  already does. */
  readonly setChildCommand: (name: string | null) => void;

  /** Piped input from a previous command in the pipeline. */
  readonly stdin?: AsyncIterable<string>;

  /** The token the command was invoked as — argv[0], the exact word the shell resolved to
   *  this binary (`msfconsole`, `/tmp/msfconsole`, `./msfconsole`). The shell resolves the
   *  binary and would otherwise discard the token; it is carried for the one command that
   *  must name WHERE it ran from: a cross-player `msfconsole --local` tells the server the
   *  path B ran the tool from, so a box that regenerates elsewhere can confirm the tool is
   *  really there. Absent when a command is not reached through the shell (a
   *  script, a bare test); the reader falls back to its own name, resolved on the box. */
  readonly argv0?: string;

  /** Whether this call came from a SCRIPT rather than from a typed line. Absent at
   *  the prompt; set by the script adapter, which is the one place that knows.
   *
   *  It grants nothing and forbids nothing on its own — a script already runs at the
   *  same tier through the same walker as typing would. It exists for the commands
   *  whose RESULT has nowhere to go in a script: a fired exploit can hand over a
   *  shell, and `env` is a per-line snapshot, so a session pushed from a script would
   *  leave every later line answering about a box the script cannot stand on. Those
   *  commands report the door instead of standing nobody in it. */
  readonly scripted?: boolean;

  /** Abort-aware delay for pacing streamed output (airodump-ng's scan, aircrack-ng's
   *  crack). Rejects when `signal` fires so Ctrl-C stops a stream mid-flight.
   *  The UI injects a real setTimeout-backed sleep; tests inject an instant one
   *  so streamed commands assert without real waits. */
  readonly sleep: (ms: number) => Promise<void>;

  readonly signal: AbortSignal;
};

// ---- The command itself ----

/** One positional or flag argument a command accepts, for the manual's
 *  ARGUMENTS section. `required` defaults to optional when omitted.
 *
 *  `values` is the discrete set this argument accepts (e.g. apt's `operation`
 *  is `install | list`). Tab-completion reads it for the positional under the
 *  cursor (`apt <TAB>` → install/list from `arguments[0]`, `effects glow <TAB>` →
 *  on/off from `arguments[1]`); declare the positionals in order so `arguments[N]`
 *  is the command's Nth one. */
export type CommandArgument = {
  readonly name: string;
  readonly description: string;
  readonly required?: boolean;
  readonly values?: readonly string[];
};

/** A usage example: the command line plus what it does. */
export type CommandExample = {
  readonly command: string;
  readonly description: string;
};

export type ManualPage = {
  readonly synopsis: string;
  readonly description: string;
  readonly arguments?: readonly CommandArgument[];
  readonly examples?: readonly CommandExample[];
};

export type AvailabilityRule =
  | { readonly kind: 'localhost-only' }
  | { readonly kind: 'any-machine' }
  | { readonly kind: 'installed-package'; readonly packageName: string };

/** The sections `help` groups commands into, in display order. Ported verbatim
 *  from legacy (`src/commands/help.ts`). Declared as a runtime tuple so it is a
 *  single source of truth for both the `CommandCategory` type and `help`'s
 *  ordering, and so the registry invariant test can validate against it. */
export const COMMAND_CATEGORIES = ['general', 'filesystem', 'mission', 'network', 'wifi'] as const;

export type CommandCategory = (typeof COMMAND_CATEGORIES)[number];

export type Command = {
  readonly name: string;
  readonly description: string;
  /** Which `help` section this command appears under. */
  readonly category: CommandCategory;
  readonly manual?: ManualPage;
  readonly tier: UserType;
  readonly availability: AvailabilityRule;
  /** Declared flag spec consumed by `bindFlags` before `execute` is called.
   *  Omit for commands that take only positional arguments. */
  readonly flags?: FlagSpec;
  /** Opt-in to UNIX-style short-flag stacking (`ls -la` ≡ `ls -l -a`).
   *  Disabled by default so commands with multi-letter short flags
   *  (`nmap -sV`) keep them unambiguous. Stack members must all be
   *  `'boolean'`-typed. Literal-match wins over expansion. */
  readonly stacking?: boolean;
  /** The string flag a bare number binds to, for the commands that still take
   *  the old count-as-flag spelling: `'-n'` makes `tail -5` read as
   *  `tail -n 5`. Absent, `-5` is an unknown option. */
  readonly bareNumberFlag?: string;
  /** Why this command's program cannot start on the machine `env` stands on — not
   *  installed, not this tier's to run, or missing a library — or `undefined` when it can.
   *  The registry's gates answer it (a builtin has no program to miss), and both the shell
   *  and a script ask it BEFORE anything else: a program that never started has read no
   *  flags to complain of, and has reached for no terminal. */
  readonly cannotStart?: (
    env: CommandEnv,
  ) => Extract<CommandResult, { readonly kind: 'sync' }> | undefined;
  /** What this command says when the shell has no terminal behind it — a
   *  session reached through a planted listener rather than a login. Present
   *  means it needs one; absent means it runs anywhere.
   *
   *  The VALUE is the refusal, deliberately: a boolean would need a second
   *  field for the wording, and a field nobody had to fill in is a field that
   *  can be declared without being enforced — which is what `AvailabilityRule`
   *  above became. Here, declaring the rule and saying what it sounds like are
   *  the same act.
   *
   *  It is a property of the COMMAND, not a list held somewhere central: the
   *  set is whatever has to reach a human through the terminal — a masked
   *  password prompt (`su`, `ssh`, `scp`, `ftp`) or a full screen (`nano`,
   *  `lynx`) — so a command that grows a prompt answers the question where it
   *  is written. `apt` deliberately has none: it genuinely works over a
   *  pty-less shell, which is why installing tools on a box you have opened is
   *  the real reflex. */
  readonly withoutTty?:
    | string
    | ((
        args: readonly string[],
        flags: ReadonlyMap<string, string | true>,
      ) => string | undefined);
  /** What this command says when a SCRIPT calls it instead of a player typing
   *  it. Present means it cannot be scripted; absent means it can.
   *
   *  The value is the refusal for the same reason `withoutTty`'s is: declaring
   *  the rule and saying what it sounds like are the same act, and a boolean
   *  would need a second field for the wording.
   *
   *  This is a DIFFERENT fact from `withoutTty`, and reusing that one would be
   *  wrong at both ends — it misses `nc`, `exit`, `reboot` and `new-game`, and
   *  it catches `scp`, which pushes no session, returns no `mode_change` and
   *  enters no sub-shell. Membership here follows three structural facts: the
   *  command pushes or pops a session the script cannot see (`env` is a
   *  per-line snapshot, so a script that hopped would go on answering about the
   *  box it left), it returns a `mode_change` — a screen nobody is watching —
   *  or it calls `env.*.enter()` and puts the terminal at a sub-shell prompt.
   *
   *  The FUNCTION form exists for `nc`, whose listen/connect split is already
   *  the first line of its `execute`: `nc -l` plants a listener and returns,
   *  which is one of the best things a script can do, while the connect form
   *  hops. It answers `undefined` for the form it permits. */
  readonly withoutScript?:
    | string
    | ((
        args: readonly string[],
        flags: ReadonlyMap<string, string | true>,
      ) => string | undefined);
  readonly execute: (
    env: CommandEnv,
    args: readonly string[],
    flags: ReadonlyMap<string, string | true>,
  ) => Promise<CommandResult>;
};
