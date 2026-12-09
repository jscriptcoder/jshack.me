/**
 * Read the game's terminal off the page it is drawn on.
 *
 * The server hands this function to Playwright, which sends its SOURCE into the page
 * and runs it there. So it imports nothing, closes over nothing and declares no named
 * helper inside itself: anything it referenced from outside its own body would not
 * exist on the far side.
 */

export type TerminalLine = { readonly kind: string; readonly text: string };

export type TerminalReading = {
  /** The contract version the page carries, or null on a page that carries none. */
  readonly contract: string | null;
  readonly state: string | null;
  /** How many times the screen has been emptied, so lines can be counted across it. */
  readonly screen: number;
  readonly prompt: string | null;
  /** The shell's lines, or null while the shell is not on screen. */
  readonly lines: readonly TerminalLine[] | null;
  /** The text of whatever holds the screen instead of the shell, or null. */
  readonly text: string | null;
  /** The line a full-screen program reports on, such as an editor's write-out, or null. */
  readonly status: string | null;
};

export function readTerminal(): TerminalReading {
  const root = document.querySelector<HTMLElement>('[data-terminal-contract]');
  const prompt = document.querySelector<HTMLElement>('[data-terminal-prompt]');
  const output = document.querySelector<HTMLElement>('[data-terminal-output]');
  const lines =
    output === null
      ? null
      : Array.from(output.querySelectorAll<HTMLElement>('[data-kind]'), (line) => ({
          kind: line.dataset.kind ?? 'text',
          text: line.textContent ?? '',
        }));
  // Off the shell, the screen is a full-screen program inside the terminal's frame, or
  // the start form or the boot, which the contract element holds directly. innerText
  // keeps the screen's line breaks; a document without layout has only textContent.
  const shown =
    output === null
      ? (document.querySelector<HTMLElement>('[data-terminal-overlay] > *') ??
        root?.firstElementChild ??
        null)
      : null;
  // An editor's buffer is the textarea's value, which no text of the page includes, so
  // the editor is read part by part with the buffer in its place.
  const text =
    shown instanceof HTMLElement
      ? shown.querySelector('textarea') === null
        ? (shown.innerText ?? shown.textContent ?? '')
        : Array.from(shown.children, (part) =>
            part instanceof HTMLTextAreaElement
              ? part.value
              : part instanceof HTMLElement
                ? (part.innerText ?? part.textContent ?? '')
                : '',
          ).join('\n')
      : null;
  const status = document.querySelector<HTMLElement>('[data-terminal-overlay] [role="status"]');
  // A full-screen program waiting on the server says so with aria-busy; for a reader
  // that is the terminal being busy, whatever holds the screen.
  const waiting = document.querySelector('[data-terminal-overlay] [aria-busy="true"]') !== null;
  return {
    contract: root?.dataset.terminalContract ?? null,
    state: waiting ? 'busy' : (root?.dataset.state ?? null),
    screen: Number(root?.dataset.screen ?? 0),
    // A prompt is drawn with the space the cursor sits after; the space is not part of it.
    prompt: prompt?.textContent?.trimEnd() ?? null,
    lines,
    text,
    status: status?.textContent ?? null,
  };
}
