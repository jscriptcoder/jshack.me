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
  readonly lines: readonly TerminalLine[];
};

export function readTerminal(): TerminalReading {
  const root = document.querySelector<HTMLElement>('[data-terminal-contract]');
  const prompt = document.querySelector<HTMLElement>('[data-terminal-prompt]');
  const lines = Array.from(
    document.querySelectorAll<HTMLElement>('[data-terminal-output] [data-kind]'),
    (line) => ({ kind: line.dataset.kind ?? 'text', text: line.textContent ?? '' }),
  );
  return {
    contract: root?.dataset.terminalContract ?? null,
    state: root?.dataset.state ?? null,
    screen: Number(root?.dataset.screen ?? 0),
    // A prompt is drawn with the space the cursor sits after; the space is not part of it.
    prompt: prompt?.textContent?.trimEnd() ?? null,
    lines,
  };
}
