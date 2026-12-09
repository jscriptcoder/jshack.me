/**
 * What an agent asks `keys` to press, turned into what the browser presses.
 */

/** A key pressed by its browser name, or text typed one key at a time. */
export type KeyPress =
  | { readonly kind: 'press'; readonly key: string }
  | { readonly kind: 'type'; readonly text: string };

export type ParsedKeys =
  | { readonly ok: true; readonly presses: readonly KeyPress[] }
  | { readonly ok: false; readonly refusal: string };

/** The keys an agent names, and the browser's name for each. */
const NAMED: ReadonlyMap<string, string> = new Map([
  ['Enter', 'Enter'],
  ['Escape', 'Escape'],
  ['Tab', 'Tab'],
  ['Backspace', 'Backspace'],
  ['ArrowUp', 'ArrowUp'],
  ['ArrowDown', 'ArrowDown'],
  ['ArrowLeft', 'ArrowLeft'],
  ['ArrowRight', 'ArrowRight'],
  ['Ctrl-C', 'Control+c'],
  ['Ctrl-L', 'Control+l'],
  ['Ctrl-O', 'Control+o'],
  ['Ctrl-X', 'Control+x'],
]);

const NAMES = [...NAMED.keys()];
const KNOWN = `${NAMES.slice(0, -1).join(', ')} and ${NAMES.at(-1)}`;

/** A chord is what an agent guesses at when it means a key; typed as text, a wrong
 *  guess would go into the screen as letters instead of being caught. */
const CHORD = 'Ctrl-';

export const parseKeys = (entries: readonly string[]): ParsedKeys => {
  const unknown = entries.find((entry) => entry.startsWith(CHORD) && !NAMED.has(entry));
  if (unknown !== undefined) {
    return {
      ok: false,
      refusal: `keys does not know "${unknown}"; the keys are ${KNOWN}, and anything else is typed as text.`,
    };
  }
  return {
    ok: true,
    presses: entries.map((entry) => {
      const key = NAMED.get(entry);
      return key === undefined ? { kind: 'type', text: entry } : { kind: 'press', key };
    }),
  };
};
