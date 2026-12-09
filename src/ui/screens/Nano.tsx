/**
 * Nano — the full-screen file editor, shown while it is the open overlay.
 *
 * A deliberately thin wrapper over a native `<textarea>`: the browser gives us
 * cursor movement, multiline editing, and selection for free, so the only custom
 * behaviour is the two nano chords — **Ctrl-O** (write out) and **Ctrl-X** (exit).
 * The component owns a local buffer signal seeded from the opened file's content;
 * persistence + exit are injected as `onSave`/`onExit` props so the editor stays
 * unit-testable without the patch/server stack (the `Terminal` screen wires the
 * real `saveEditor`, and closes the overlay).
 */

import { createSignal, onMount, Show } from 'solid-js';
import { PATCH_ERROR_REASON, type PatchResult } from '../../core/commands/types.js';

export type NanoProps = {
  /** What the title bar names: the file's path, or who a message is to. */
  readonly title: string;
  readonly content: string;
  readonly onSave: (
    content: string,
    options?: { readonly overwriteUnseen?: boolean },
  ) => Promise<PatchResult>;
  readonly onExit: () => void;
};

/** Lines written, the way nano reports them: an empty buffer is 0 lines,
 *  otherwise the count of newline-separated segments. */
const lineCount = (content: string): number => (content === '' ? 0 : content.split('\n').length);

/** Real GNU nano's own wording, and its own escape hatch: the player may still
 *  destroy an edit they were never shown, but only by saying so. The path is not
 *  named — the header bar carries it, and only one file is ever open. */
const OVERWRITE_CONFIRM = 'File was modified since you opened it, continue saving? (y/n)';

/** The answers GNU nano takes to a y/n prompt. Anything else is not an answer,
 *  and leaves the question standing. */
const confirms = (event: KeyboardEvent): boolean => event.key === 'y' || event.key === 'Y';
const declines = (event: KeyboardEvent): boolean =>
  event.key === 'n' ||
  event.key === 'N' ||
  event.key === 'Escape' ||
  (event.ctrlKey && event.key === 'c');

export const Nano = (props: NanoProps) => {
  // Seed the editable buffer from the opened file's content (read once at open).
  // eslint-disable-next-line solid/reactivity -- initial buffer value, not a tracked dependency
  const [buffer, setBuffer] = createSignal(props.content);
  const [status, setStatus] = createSignal('');
  const [confirmingOverwrite, setConfirmingOverwrite] = createSignal(false);
  /** Whether a write-out is with the server and its answer not yet back. */
  const [writing, setWriting] = createSignal(false);
  let textarea: HTMLTextAreaElement | undefined;

  // The editor fills the screen the moment it opens, so put the cursor in the
  // buffer straight away — the player should be able to type without first
  // clicking the textarea.
  onMount(() => textarea?.focus());

  // A save the server refused because the file changed underneath is a question,
  // not a failure: hold the answer instead of reporting, and let the player
  // decide. Anything else lands on the status line in the words every other write
  // uses for the same failure.
  const reportSave = (result: PatchResult) => {
    if (!result.ok && result.error === 'modified_since_open') {
      setStatus('');
      setConfirmingOverwrite(true);
      return;
    }
    setStatus(
      result.ok
        ? `[ Wrote ${lineCount(buffer())} lines ]`
        : `[ Error writing ${props.title}: ${PATCH_ERROR_REASON[result.error]} ]`,
    );
  };

  /** Write the buffer out; `overwriteUnseen` only once the player has said yes. */
  const writeOut = async (overwriteUnseen: boolean) => {
    setWriting(true);
    try {
      reportSave(
        await (overwriteUnseen
          ? props.onSave(buffer(), { overwriteUnseen: true })
          : props.onSave(buffer())),
      );
    } finally {
      setWriting(false);
    }
  };

  const onKeyDown = async (event: KeyboardEvent) => {
    // While the question stands it owns the keyboard entirely — the chords are
    // out of reach, so ^X cannot discard a buffer the player still believes they
    // are being asked about, and an unrecognised key just leaves the question up.
    if (confirmingOverwrite()) {
      event.preventDefault();
      if (confirms(event)) {
        setConfirmingOverwrite(false);
        // Sent WITHOUT a base, which is the unconditional write the server
        // already accepts — the overwrite is deliberate now, so there is nothing
        // left to check it against.
        await writeOut(true);
        return;
      }
      if (declines(event)) setConfirmingOverwrite(false);
      return;
    }
    // Ctrl-O writes the buffer out and stays in the editor.
    if (event.ctrlKey && event.key === 'o') {
      event.preventDefault();
      await writeOut(false);
      return;
    }
    // Ctrl-X leaves the editor (back to the terminal).
    if (event.ctrlKey && event.key === 'x') {
      event.preventDefault();
      props.onExit();
    }
  };

  return (
    <main class="flex h-full flex-col font-mono text-sm leading-relaxed">
      <div class="bg-[var(--theme-text-bright)] px-2 py-1 text-center text-[var(--theme-bg)]">
        GNU nano · {props.title}
      </div>
      <textarea
        ref={textarea}
        aria-label="editor"
        class="flex-1 resize-none border-none bg-transparent p-2 text-inherit caret-[var(--theme-caret)] outline-none [font:inherit]"
        autocomplete="off"
        autocapitalize="off"
        spellcheck={false}
        // The question is about the buffer as it stands, so the buffer stops
        // moving until it is answered.
        readOnly={confirmingOverwrite()}
        // Said in the markup as well as on the status line, for a reader without eyes.
        aria-busy={writing()}
        value={buffer()}
        onInput={(event) => setBuffer(event.currentTarget.value)}
        onKeyDown={onKeyDown}
      />
      <Show when={confirmingOverwrite()}>
        {/* The terminal's prompt marker: while it stands, this question is what the
            screen waits on an answer to. */}
        <div data-terminal-prompt class="px-2 text-center text-[var(--theme-text-bright)]">
          {OVERWRITE_CONFIRM}
        </div>
      </Show>
      <Show when={status()}>
        <div role="status" class="px-2 text-center text-[var(--theme-text-dim)]">
          {status()}
        </div>
      </Show>
      <div class="px-2 py-1 text-[var(--theme-text-dim)]">
        ^O Write Out&nbsp;&nbsp;&nbsp;^X Exit
      </div>
    </main>
  );
};
