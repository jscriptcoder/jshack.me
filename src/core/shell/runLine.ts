/**
 * runCommandLine — turn a raw input line into a command invocation, supporting
 * pipelines (`cmd1 | cmd2 | …`).
 *
 * Three-phase parse:
 *   1. tokenize() — typed token stream (`word` / `pipe`) with shell-style
 *      quoting. An unterminated quote → `bash: <error>` exit 2.
 *   2. parsePipeline() — split tokens into stages on pipe operators. An empty
 *      stage (`| a`, `a |`, `a || b`) → `bash: <error>` exit 2.
 *   3. per stage: the program must be able to start here, then bindFlags()
 *      classifies each remaining token as a flag or a positional and surfaces
 *      unknown-flag / missing-value errors as exit 2.
 *
 * Single-stage lines run exactly as before — the command's `CommandResult`
 * (sync, async, OR mode_change) is returned untouched, so nano/lynx/nc and
 * streaming commands are unaffected.
 *
 * Multi-stage lines thread each stage's stdout into the next stage's
 * `env.stdin` (an `AsyncIterable<string>`):
 *   - only `text` lines are stdout (piped). `error`/`dim`/`prompt` lines from
 *     an intermediate stage are NOT piped — they surface to the terminal,
 *     prepended to the final stage's output (real-bash: stderr isn't piped).
 *   - intermediate async stages are DRAINED fully before the next stage runs
 *     (v2-native; no legacy "must complete synchronously" restriction).
 *   - exit code is the LAST stage's (bash default; no pipefail).
 *   - all stages are validated (can start + flags) BEFORE any executes, so
 *     a typo in a later stage can't leave an earlier stage's side effects half
 *     applied.
 *
 * Exit-code conventions:
 *   0   — empty input (no-op) or successful command
 *   2   — parse-time error (tokenizer, pipeline, OR a stage's binder)
 *   126 — a file this tier may not execute, or one that holds no program this shell runs
 *   127 — unknown command name, a program not installed or missing a library, or a path
 *         that names no file
 *   *   — anything else is the (last) command's own exit code
 */

import {
  PATCH_ERROR_REASON,
  type Command,
  type CommandEnv,
  type CommandResult,
  type FsView,
  type Session,
  type TerminalLine,
} from '../commands/types.js';
import { listenerOn } from '../services/pidfile.js';
import { readBootId } from '../boot/bootId.js';
import { asAbsPath, type AbsPath } from '../types.js';
import { hasTty } from '../sessions/hasTty.js';
import { tokenize } from './tokenize.js';
import { parsePipeline, type Stage } from './pipeline.js';
import { bindFlags } from './bindFlags.js';
import { resolveWriteTarget, type WriteTarget } from '../filesystem/writeTarget.js';
import { resolveAbsPath } from '../filesystem/path.js';
import { stubName } from '../generation/binaries.js';
import { mayExecute } from '../commands/availability.js';
import { isOwnWorkstation } from '../identity/workstation.js';
import { boxHostname } from '../generation/lanTopology.js';
import { connectionClosedLine } from '../commands/leaveRebootedBox.js';
import { homeDirectory } from '../sessions/homeDirectory.js';

const syncError = (content: string, exitCode: number): CommandResult => ({
  kind: 'sync',
  lines: [{ kind: 'error', content }],
  exitCode,
});

type PreparedStage = {
  readonly command: Command;
  readonly positional: readonly string[];
  readonly flags: ReadonlyMap<string, string | true>;
  /** The token this stage was invoked as (argv[0]) — carried onto the stage's env so a
   *  command can name where it ran from, even after the shell has resolved the binary. */
  readonly argv0: string;
};

type PrepareResult =
  | { readonly ok: true; readonly prepared: PreparedStage }
  | { readonly ok: false; readonly error: CommandResult };

export { hasTty };

/** The command's own refusal for a session with no terminal, or `undefined`
 *  when it can run there. The function form asks the CALL, because the need can
 *  belong to a form rather than to the whole command: `gpg` reaches for a
 *  masked prompt only when no passphrase was typed, and refusing the form that
 *  asks nobody would shut the tool out of the vantage it is most wanted in.
 *
 *  Shared with the script path, which enforces the same rule from the other
 *  side — one evaluation, so a prompt cannot be reached through a script that a
 *  player could not have reached at the prompt. */
export const refuseWithoutTty = (
  command: Command,
  args: readonly string[],
  flags: ReadonlyMap<string, string | true>,
): string | undefined =>
  typeof command.withoutTty === 'function' ? command.withoutTty(args, flags) : command.withoutTty;

/** What netcat prints when the far side is gone. */
const CONNECTION_CLOSED = 'nc: connection closed by foreign host';

/** Whether the listener that admitted this session is still in the box's
 *  `/var/run`. Asked through the same reader `nmap` and `ps` use, so the port a
 *  defender sees closed and the socket an intruder is sitting on cannot disagree.
 *
 *  Only a backdoor is asked: a login forks a child that outlives whatever started
 *  it, which is exactly why stopping sshd leaves its sessions up, while netcat is
 *  the ONE process that both listens and serves — kill it and the socket it was
 *  serving goes with it. A session that recorded no port names no door and is
 *  left alone. */
const socketAlive = (session: Session, fs: FsView): boolean =>
  session.kind !== 'nc' ||
  session.port === undefined ||
  listenerOn(fs.root(), session.port) !== null;

/** Whether the box has rebooted since this session last looked at it. Asked of
 *  every kind, because a reboot is the one act that ends sessions it cannot see:
 *  the rows close server-side in one stroke, and this is the only thing that tells
 *  a player sitting in an open shell, on the very next line they type.
 *
 *  A session that has read nothing yet (`undefined`) is refused nothing — there is
 *  no reading for the box to have moved away from. It loses nothing by it either:
 *  the row is the authority, so a client that never looks still holds one the
 *  reboot closed, and every write it attempts is refused at the server. */
const bootIdMoved = (session: Session, fs: FsView): boolean =>
  session.bootId !== undefined && session.bootId !== readBootId(fs.root());

/** The name a closed leg is announced by: the box's own name, as its prompt showed it. */
const hostOf = (session: Session): string => boxHostname(session.machineId, session.essid);

/** The legs of this terminal's chain the server has ended, newest first — every
 *  pushed session from the lowest one no longer open up to the top, because a leg
 *  standing on a lost one stands on nothing, whatever its own row says yet. Empty
 *  when the chain holds, or when the server could not be asked: the rows are the
 *  authority and this is only how the player is told.
 *
 *  Asked two hops deep or more, and at any depth on a box that is not the player's
 *  own. A leg goes when either end of it leaves the network — another player's box
 *  under the shell, or the player's own box beneath it, which takes every shell it
 *  opened with it — and neither leaves a marker on the box the shell stands on.
 *
 *  A leg opened on the player's own box FROM their own box — `su`, a `--local` shell, a
 *  login to localhost — was answered by the client, so the server holds no row for it:
 *  it stands exactly as long as the leg beneath it does. The bottom leg stands on the
 *  player's own login. A chain made only of such legs stands on nothing that can leave,
 *  and costs no request. */
const lostLegs = async (env: CommandEnv): Promise<readonly Session[]> => {
  const onOwnBox = (session: Session): boolean =>
    isOwnWorkstation(session.machineId, env.identity.publicKeyHex);
  const pushed = [...env.hopChain.slice(1), env.session];
  const rowless = pushed.map((session, index) => {
    const beneath = pushed[index - 1];
    return onOwnBox(session) && (beneath === undefined || onOwnBox(beneath));
  });
  if (rowless.every(Boolean)) return [];
  const open = await env.chain.openSessionIds();
  if (open === null) return [];
  const lowestLost = pushed.findIndex((session, index) => !rowless[index] && !open.has(session.id));
  return lowestLost === -1 ? [] : pushed.slice(lowestLost).reverse();
};

type Resolved =
  | { readonly ok: true; readonly command: Command }
  | { readonly ok: false; readonly error: CommandResult };

/** Resolve the file at `path` — typed as `token` — to the command its binary's content
 *  names, never its file name, so a renamed copy is still what it was. Gated as an
 *  installed binary is: a file, executable by this tier (root bypasses, as it does for
 *  `/bin`). A file this shell has no program for is there but cannot run, which is what
 *  it says — `strings` is how a player reads what such a file holds. */
const resolveFile = (
  env: CommandEnv,
  token: string,
  path: AbsPath,
  pathCommands: ReadonlyMap<string, Command>,
): Resolved => {
  const node = env.fs.stat(path);
  if (node === null || node.kind !== 'file') {
    return { ok: false, error: syncError(`bash: ${token}: No such file or directory`, 127) };
  }

  if (!mayExecute(node, env.session.userType)) {
    return { ok: false, error: syncError(`bash: ${token}: Permission denied`, 126) };
  }

  const tool = stubName(node.content);
  const command = tool === null ? undefined : pathCommands.get(tool);
  return command === undefined
    ? {
        ok: false,
        error: syncError(`bash: ${token}: cannot execute binary file: Exec format error`, 126),
      }
    : { ok: true, command };
};

/** The directories a bare name the shell has no command for is looked for in: the PATH
 *  every generated box's `/etc/environment` sets, so a program its owner installed in
 *  `/usr/local/bin` is found the way that box's own shell would find it. */
const SHELL_PATH: readonly string[] = [
  '/usr/local/sbin',
  '/usr/local/bin',
  '/sbin',
  '/bin',
  '/usr/sbin',
  '/usr/bin',
];

/** A bare name is looked up in the registry, whose commands find their own binary in the
 *  system directories, and then along the PATH; a token with a `/` is a path. */
const resolveCommand = (
  env: CommandEnv,
  token: string,
  commands: ReadonlyMap<string, Command>,
  pathCommands: ReadonlyMap<string, Command>,
): Resolved => {
  if (token.includes('/')) {
    return resolveFile(env, token, resolveAbsPath(env.fs.cwd(), token), pathCommands);
  }
  const command = commands.get(token);
  if (command !== undefined) return { ok: true, command };
  const onPath = SHELL_PATH.map((directory) => asAbsPath(`${directory}/${token}`)).find(
    (path) => env.fs.stat(path)?.kind === 'file',
  );
  return onPath === undefined
    ? { ok: false, error: syncError(`bash: ${token}: command not found`, 127) }
    : resolveFile(env, token, onPath, pathCommands);
};

/** Resolve a stage to a runnable command + bound flags, or a shell error
 *  (command-not-found or a program that cannot start, exit 126/127, a binder
 *  failure exit 2, or no terminal for a command that needs one, exit 1). Pure — no
 *  execution — so the dispatcher can validate every stage up front, which is also what
 *  stops `su | grep x` from smuggling a refused command past the gate inside a
 *  pipeline. */
const prepareStage = (
  env: CommandEnv,
  stage: Stage,
  commands: ReadonlyMap<string, Command>,
  pathCommands: ReadonlyMap<string, Command>,
  tty: boolean,
): PrepareResult => {
  const resolved = resolveCommand(env, stage.name, commands, pathCommands);
  if (!resolved.ok) return resolved;
  const { command } = resolved;

  // Before the flags: a program that is not here has read none of them, and answering
  // for it tells the player a tool they lack is installed.
  const cannotStart = command.cannotStart?.({ ...env, argv0: stage.name });
  if (cannotStart !== undefined) return { ok: false, error: cannotStart };

  const bound = bindFlags(stage.args, command.flags ?? {}, {
    stacking: command.stacking ?? false,
    ...(command.bareNumberFlag === undefined ? {} : { bareNumberFlag: command.bareNumberFlag }),
  });
  if (!bound.ok) {
    return { ok: false, error: syncError(`${command.name}: ${bound.error}`, 2) };
  }

  // Last of all, mirroring the order the real thing fails in: the program
  // is found, parses its arguments, and only then reaches for a terminal that
  // is not there. The command speaks for itself — one voice per program, not a
  // shell-wide sentence about someone else's tool.
  const noTerminal = tty ? undefined : refuseWithoutTty(command, bound.positional, bound.flags);
  if (noTerminal !== undefined) {
    return { ok: false, error: syncError(noTerminal, 1) };
  }

  return {
    ok: true,
    prepared: { command, positional: bound.positional, flags: bound.flags, argv0: stage.name },
  };
};

const run = (env: CommandEnv, prepared: PreparedStage): Promise<CommandResult> =>
  prepared.command.execute(env, prepared.positional, prepared.flags);

const isStdout = (line: TerminalLine): boolean => line.kind === 'text';

export type StageOutput = {
  readonly stdout: readonly string[];
  readonly passthrough: readonly TerminalLine[];
  readonly exitCode: number;
};

/** Split a stage's lines into piped stdout (text-line content) and the
 *  terminal-bound passthrough lines (everything else). */
const categorize = (lines: readonly TerminalLine[], exitCode: number): StageOutput => ({
  stdout: lines.filter(isStdout).map((line) => line.content),
  passthrough: lines.filter((line) => !isStdout(line)),
  exitCode,
});

/** Reduce a command's result to its piped stdout + passthrough + exit code.
 *  Exported because a SCRIPT calling a command needs exactly this split: the
 *  stdout is what the call hands back, the passthrough is the terminal's. One
 *  copy, so a pipe and a script can never disagree about what stdout is.
 *  Async results are drained to completion (the v2-native pipe-draining
 *  decision); a mode_change (nano/lynx/nc/…) can't feed a pipe, so it
 *  contributes nothing. */
export const collectStageOutput = async (result: CommandResult): Promise<StageOutput> => {
  if (result.kind === 'sync') {
    return categorize(result.lines, result.exitCode);
  }
  if (result.kind === 'mode_change') {
    return categorize([], 0);
  }
  // async: stream into an array (the one unavoidable imperative step — an
  // AsyncIterable can't be array-method'd), then split it like the sync branch.
  const drained: TerminalLine[] = [];
  for await (const line of result.lines) {
    drained.push(line);
  }
  const exitCode = await result.exitCode();
  return categorize(drained, exitCode);
};

async function* iterate(lines: readonly string[]): AsyncIterable<string> {
  yield* lines;
}

type RedirectTarget =
  | { readonly ok: true; readonly target: AbsPath; readonly isNew: boolean }
  | { readonly ok: false; readonly message: string };

/** What a refused redirect sounds like. The rule is shared with a script's
 *  `fs.writeFile` (`resolveWriteTarget`); only this sentence is bash's. */
const REDIRECT_REFUSAL: Record<
  Extract<WriteTarget, { ok: false }>['error'],
  string
> = {
  is_directory: 'Is a directory',
  not_found: 'No such file or directory',
  permission_denied: 'Permission denied',
};

/** Resolve + validate a redirect target against the live FS view, BEFORE the
 *  command runs (bash opens redirects before exec). */
const validateRedirectTarget = (env: CommandEnv, rawTarget: string): RedirectTarget => {
  const resolved = resolveWriteTarget(env.fs, rawTarget);
  return resolved.ok
    ? resolved
    : { ok: false, message: `bash: ${rawTarget}: ${REDIRECT_REFUSAL[resolved.error]}` };
};

/** Write the final stage's stdout to the redirect target instead of the
 *  terminal. The command's stderr (passthrough) + intermediate carry still
 *  surface; the command's exit code is preserved unless the write itself
 *  fails. */
const applyRedirect = async (
  env: CommandEnv,
  rawTarget: string,
  target: AbsPath,
  isNew: boolean,
  carried: readonly TerminalLine[],
  finalResult: CommandResult,
): Promise<CommandResult> => {
  const { stdout, passthrough, exitCode } = await collectStageOutput(finalResult);
  // Emptying a file is not taking it: bash truncates in place, so an existing file keeps
  // its owner and mode, where the write's defaults would stamp the session's own name and
  // tier on it. A new file is the session's.
  const node = env.fs.stat(target);
  const keep = node === null ? {} : { owner: node.owner, permissions: node.perms };
  const written = await env.patches.write(target, stdout.join('\n'), { isNew, ...keep });
  const lines = [...carried, ...passthrough];
  if (!written.ok) {
    return {
      kind: 'sync',
      lines: [
        ...lines,
        { kind: 'error', content: `bash: ${rawTarget}: ${PATCH_ERROR_REASON[written.error]}` },
      ],
      exitCode: 1,
    };
  }
  return { kind: 'sync', lines, exitCode };
};

/** The file after `>>` adds `stdout` to `base`. Files in this game end without a
 *  newline, the generated ones included, so a bytes-only append would weld the first
 *  new line onto the last old one; one `\n` goes between them unless the base is
 *  empty or already ends in one. No output adds nothing, as in bash. */
const appendedContent = (base: string, stdout: readonly string[]): string => {
  if (stdout.length === 0) return base;
  const separator = base === '' || base.endsWith('\n') ? '' : '\n';
  return `${base}${separator}${stdout.join('\n')}`;
};

/** Add the final stage's stdout to the end of the redirect target. An append is a
 *  read-modify-write, so it is composed on the MACHINE (`reload`), never on the tree
 *  this shell holds: composed from a stale copy, the whole-file write would revert a
 *  line a fellow occupant added since. Naming the base it composed on lets the
 *  server refuse a write that landed in between, rather than flatten it — the same
 *  posture a script's `fs.appendFile` takes. */
const applyAppend = async (
  env: CommandEnv,
  rawTarget: string,
  carried: readonly TerminalLine[],
  finalResult: CommandResult,
): Promise<CommandResult> => {
  const { stdout, passthrough, exitCode } = await collectStageOutput(finalResult);
  const lines = [...carried, ...passthrough];
  const refuse = (reason: string): CommandResult => ({
    kind: 'sync',
    lines: [...lines, { kind: 'error', content: `bash: ${rawTarget}: ${reason}` }],
    exitCode: 1,
  });

  const machine = await env.fs.reload();
  const resolved = resolveWriteTarget(machine, rawTarget);
  if (!resolved.ok) return refuse(REDIRECT_REFUSAL[resolved.error]);

  // A file the session may write but not read has no base to compose on, and
  // composing on nothing would replace it — so it refuses instead.
  const existing = machine.read(resolved.target);
  if (!existing.ok && existing.error !== 'not_found') {
    return refuse(REDIRECT_REFUSAL[existing.error]);
  }
  const base = existing.ok ? existing.content : '';

  // Adding a line is not taking the file: an existing node keeps its owner and
  // permissions, where the write's defaults would stamp the session's own name and
  // tier on it. A new file is the session's, exactly as `>` makes it.
  const node = machine.stat(resolved.target);
  const keep = node === null ? {} : { owner: node.owner, permissions: node.perms };
  const written = await env.patches.write(resolved.target, appendedContent(base, stdout), {
    isNew: resolved.isNew,
    baseContent: base,
    ...keep,
  });
  if (!written.ok) return refuse(PATCH_ERROR_REASON[written.error]);
  return { kind: 'sync', lines, exitCode };
};

/** Prepend terminal-bound passthrough lines (intermediate stderr) to the final
 *  stage's result so they aren't swallowed. */
const withCarried = (carried: readonly TerminalLine[], result: CommandResult): CommandResult => {
  if (carried.length === 0) return result;
  if (result.kind === 'sync') {
    return { kind: 'sync', lines: [...carried, ...result.lines], exitCode: result.exitCode };
  }
  return result;
};

/** `pathCommands` answers for a binary run by its path: the same commands, gated by
 *  their libraries but not by the system-directory search, because the binary
 *  is wherever the path says. It defaults to `commands` for callers that only
 *  ever dispatch bare names. */
export const runCommandLine = async (
  env: CommandEnv,
  input: string,
  commands: ReadonlyMap<string, Command>,
  pathCommands: ReadonlyMap<string, Command> = commands,
): Promise<CommandResult> => {
  // First, because it can reach furthest: a hop beneath this box went down, and every
  // leg stacked on it ended with it. A `su` opened no connection, so it closes
  // without a line of its own.
  const lost = await lostLegs(env);
  if (lost.length > 0) {
    lost.forEach(() => env.popSession());
    return {
      kind: 'sync',
      lines: lost
        .filter((session) => session.kind !== 'su')
        .map((session) => ({ kind: 'error', content: connectionClosedLine(hostOf(session)) })),
      exitCode: 1,
    };
  }

  // Before the line is even parsed: a submitted line is a write to the socket, and
  // this is how a terminal learns the socket died — by writing to it. Nothing the
  // player typed reaches the box, so a typo answers `connection closed` rather than
  // `command not found`; the box is not there to have looked.
  if (!socketAlive(env.session, env.fs)) {
    env.popSession();
    return syncError(CONNECTION_CLOSED, 1);
  }

  // The second way a box stops being there, asked in the same breath and for the
  // same reason: a reboot ended this session server-side, and nothing the player
  // typed reached the machine. A pipeline cannot slip past it either — this is
  // before the parse, so `su | grep x` is no more a way through than a typo is.
  if (bootIdMoved(env.session, env.fs)) {
    env.popSession();
    return syncError(connectionClosedLine(env.hostname), 1);
  }

  const tokenized = tokenize(input, homeDirectory(env.session));
  if (!tokenized.ok) {
    return syncError(`bash: ${tokenized.error}`, 2);
  }

  const parsed = parsePipeline(tokenized.tokens);
  if (!parsed.ok) {
    return syncError(`bash: ${parsed.error}`, 2);
  }

  // Validate every stage before running any (avoids partial side effects when
  // a later stage has a typo or bad flag). An imperative loop with an early
  // return is the right tool here: a functional map+filter would need a
  // provably-no-op `.filter(ok)` to re-narrow the results, which only adds an
  // unkillable equivalent mutant without improving clarity.
  const prepared: PreparedStage[] = [];
  const tty = hasTty(env.session);
  for (const stage of parsed.pipeline.stages) {
    const result = prepareStage(env, stage, commands, pathCommands, tty);
    if (!result.ok) return result.error;
    prepared.push(result.prepared);
  }

  // Empty pipeline (blank input line) — a no-op. Guards the loop below, which
  // assumes at least one stage and always returns on the last.
  if (prepared.length === 0) {
    return { kind: 'sync', lines: [], exitCode: 0 };
  }

  // Validate the redirect target BEFORE running anything (bash opens redirects
  // before exec) — an invalid target must not run a side-effecting command.
  const redirect = parsed.pipeline.redirect;
  let redirectTarget:
    | {
        readonly path: string;
        readonly resolved: AbsPath;
        readonly isNew: boolean;
        readonly append: boolean;
      }
    | undefined;
  if (redirect !== undefined) {
    const validated = validateRedirectTarget(env, redirect.path);
    if (!validated.ok) return syncError(validated.message, 1);
    redirectTarget = {
      path: redirect.path,
      resolved: validated.target,
      isNew: validated.isNew,
      append: redirect.append,
    };
  }

  // The loop also handles the single-stage case (one iteration, empty carry),
  // so there is no special-case branch: a lone command's result passes through
  // untouched (sync / async / mode_change alike).
  let stdin = env.stdin;
  const carried: TerminalLine[] = [];
  for (let i = 0; i < prepared.length; i += 1) {
    // Each stage runs as the token IT was invoked as, and `stdin` is omitted entirely when
    // undefined — `exactOptionalPropertyTypes` forbids assigning `undefined` to it.
    const stageEnv: CommandEnv = {
      ...env,
      argv0: prepared[i].argv0,
      ...(stdin === undefined ? {} : { stdin }),
    };
    const result = await run(stageEnv, prepared[i]);
    if (i === prepared.length - 1) {
      // A mode_change (nano/lynx/…) produces no stdout to redirect — pass it
      // through untouched even if a redirect was parsed.
      if (redirectTarget !== undefined && result.kind !== 'mode_change') {
        if (redirectTarget.append) {
          return applyAppend(env, redirectTarget.path, carried, result);
        }
        return applyRedirect(
          env,
          redirectTarget.path,
          redirectTarget.resolved,
          redirectTarget.isNew,
          carried,
          result,
        );
      }
      return withCarried(carried, result);
    }
    const { stdout, passthrough } = await collectStageOutput(result);
    carried.push(...passthrough);
    stdin = iterate(stdout);
  }

  throw new Error('runCommandLine: pipeline loop did not return (unreachable)');
};
