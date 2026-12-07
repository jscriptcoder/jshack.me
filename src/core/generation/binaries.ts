/**
 * System-binary generation (binary/availability model — Slice 1).
 *
 * Commands are gated by the presence of a binary file on the current machine's
 * filesystem: system utilities live in `/bin`. This module is the GENERATION
 * side — it knows which binaries exist and what execute-permissions they carry,
 * and stamps them into the workstation base tree.
 *
 * The RUNTIME side (`core/commands/availability.ts`) is deliberately decoupled:
 * it never imports these name lists. It reads `env.fs` directly — the filesystem
 * IS the source of truth for "what can I run here." That one-way split (this
 * module stamps perms; the wrapper reads them) is what lets a removed/restored
 * binary flip a command between not-found and working with no list to keep in
 * sync.
 *
 * Ported from legacy `src/commands/availability.ts`, simplified to the v2
 * `FileNode` shape and to `/bin` only (`/usr/bin` + `/lib` land in slices 2-3).
 */

import type { UserType } from '../types.js';
import type { FileNode, FilePermissions } from '../filesystem/types.js';

/** Looks like an ELF header (magic `ELF`) followed by the readable tail a
 *  dynamically linked binary carries — what `cat`/`strings` show.
 *
 *  The header alone is not enough. `strings` reports runs of four or more
 *  printable characters, and the longest run in a bare ELF header is `ELF` —
 *  three — so every binary on every machine would answer nothing, and the
 *  first thing anyone points that tool at would look broken. The interpreter
 *  path and libc version are what a real `strings /bin/ls` prints first.
 *
 *  MUST be NUL-free: `apt install` persists this content to the patch store's
 *  Postgres TEXT column, which rejects the NUL byte (U+0000) — a real ELF
 *  header's padding NULs would fail the write with a network_error. */
const STUB_HEADER =
  'ELF>' + '/lib64/ld-linux-x86-64.so.2' + '' + 'GLIBC_2.2.5' + '';

/** The content of a binary (or `.so`) named `name`. The name is what the file
 *  IS, wherever it is copied and whatever it is renamed to: a binary run by its
 *  path, and `ldd`, identify the tool by this and never by the file name, so
 *  copying `cat` to `~/msfconsole` gives you a `cat`. A library carries its own
 *  `<lib>.so` name, which no command answers to, so it never runs as a tool.
 *
 *  Otherwise identical on every machine: cosmetic parity, not world content.
 *  Nothing here is worth finding, so nothing here is loot. */
export const binaryStub = (name: string): string => `${STUB_HEADER}${name}`;

/** The name a stub was stamped with, or null for content that is not a stub. */
export const stubName = (content: string): string | null =>
  content.startsWith(STUB_HEADER) && content.length > STUB_HEADER.length
    ? content.slice(STUB_HEADER.length)
    : null;

/** Default execute set for a system binary — world-executable. */
const WORLD_EXECUTABLE: readonly UserType[] = ['root', 'user', 'guest'];

/**
 * System utilities always present in `/bin` on every machine. Ported from
 * legacy `SYSTEM_UTILITY_NAMES`, plus `touch`, `cp` and `mv` (v2 coreutils
 * commands that postdate the legacy list — they belong in `/bin` alongside
 * `mkdir`/`rm`) and the text readers `head`, `tail` and `wc`, which legacy never
 * had.
 */
export const SYSTEM_UTILITY_NAMES = [
  'ls',
  'cat',
  'clear',
  'whoami',
  'find',
  'grep',
  'su',
  'passwd',
  'man',
  'nano',
  'strings',
  'ssh',
  'ssh-keygen',
  'ssh-copy-id',
  'ping',
  'ifconfig',
  'curl',
  'nmcli',
  'apt',
  'rm',
  'mkdir',
  'touch',
  'cp',
  'mv',
  'chmod',
  'scp',
  'reboot',
  'ps',
  'kill',
  'ldd',
  'head',
  'tail',
  'wc',
] as const;

/**
 * Apt tools PRE-INSTALLED in `/usr/bin` on every player workstation. The WiFi-
 * cracking tools are bundled because the player needs them BEFORE they have any
 * network access (no apt without internet, no internet without cracking WiFi).
 *
 * Deliberately NOT including `node` / `gpg`: a fresh box ships neither a JS
 * runtime nor GPG, so they stay apt-installable (their hint still resolves via
 * the package catalog). Don't "restore" them here.
 */
export const LOCALHOST_PREINSTALLED_TOOLS = ['airmon-ng', 'airodump-ng', 'aircrack-ng'] as const;

/**
 * System daemons PRE-INSTALLED in `/usr/sbin` on every machine. These are the
 * admin binaries you run to bring a service UP (root-only at runtime). `sshd`
 * opens the SSH port; like the `ssh` client (in `/bin`), the daemon ships
 * everywhere, so the per-host generator (Slice 2) plants this same set on
 * generated machines. World-executable stubs — the daemon self-gates root.
 */
export const SYSTEM_DAEMON_NAMES = ['sshd', 'vsftpd'] as const;

/**
 * Service-management tools PRE-INSTALLED in `/usr/bin` on every machine. These
 * are the admin tools you run to control services that are already there, as
 * opposed to the daemons themselves (`/usr/sbin`) — so they ship everywhere a
 * daemon can run, including generated hosts and routers.
 *
 * Not apt-installable: a box you have rooted must be controllable with what is
 * already on it, or stopping a service would depend on the box having internet.
 * World-executable, like `sshd` — `systemctl` gates its write verbs on root at
 * runtime and answers `status` to any tier.
 */
export const SERVICE_CONTROL_TOOLS = ['systemctl'] as const;

/**
 * Binaries whose execute permission is restricted to root. Everything else
 * defaults to world-executable. Of the `/bin` set, only `reboot` is restricted
 * (the other admin daemons — gpg/vsftpd/systemctl — live in `/usr/bin` or
 * `/usr/sbin`, deferred to later slices). `sshd` is world-executable: a real
 * `/usr/sbin/sshd` is 755 and refuses non-root at RUNTIME, which the command
 * models with its own root check.
 */
export const RESTRICTED_EXECUTE: Readonly<Record<string, readonly UserType[]>> = {
  reboot: ['root'],
};

const binaryPerms = (name: string): FilePermissions => ({
  read: ['root', 'user', 'guest'],
  write: ['root'],
  execute: RESTRICTED_EXECUTE[name] ?? WORLD_EXECUTABLE,
});

/**
 * Build binary stub `FileNode` entries for populating `/bin`. Each is a
 * root-owned stub file whose execute permission decides which tiers may run it.
 */
export const createBinaryEntries = (names: readonly string[]): Readonly<Record<string, FileNode>> =>
  Object.fromEntries(
    names.map((name) => [
      name,
      {
        kind: 'file' as const,
        content: binaryStub(name),
        owner: 'root',
        perms: binaryPerms(name),
      } satisfies FileNode,
    ]),
  );
