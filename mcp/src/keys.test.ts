import { describe, expect, it } from 'vitest';
import { parseKeys } from './keys.js';

const KNOWN =
  'the keys are Enter, Escape, Tab, Backspace, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, Ctrl-C, Ctrl-L, Ctrl-O and Ctrl-X';

describe('parseKeys', () => {
  it.each([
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
  ])('presses %s as the browser key %s', (entry, key) => {
    expect(parseKeys([entry])).toEqual({ ok: true, presses: [{ kind: 'press', key }] });
  });

  it('types anything that is not a key name as text, one key at a time', () => {
    expect(parseKeys(['admin', '3', 'q'])).toEqual({
      ok: true,
      presses: [
        { kind: 'type', text: 'admin' },
        { kind: 'type', text: '3' },
        { kind: 'type', text: 'q' },
      ],
    });
  });

  it('keeps the order it was given across names and text', () => {
    expect(parseKeys(['3', 'Enter', 'hunter2', 'Tab'])).toEqual({
      ok: true,
      presses: [
        { kind: 'type', text: '3' },
        { kind: 'press', key: 'Enter' },
        { kind: 'type', text: 'hunter2' },
        { kind: 'press', key: 'Tab' },
      ],
    });
  });

  it('matches a name exactly, so a word that only looks like one is typed', () => {
    expect(parseKeys(['enter', 'ctrl-c'])).toEqual({
      ok: true,
      presses: [
        { kind: 'type', text: 'enter' },
        { kind: 'type', text: 'ctrl-c' },
      ],
    });
  });

  it('refuses a Ctrl- chord it does not know, before anything is pressed, naming the keys', () => {
    expect(parseKeys(['3', 'Ctrl-Z'])).toEqual({
      ok: false,
      refusal: `keys does not know "Ctrl-Z"; ${KNOWN}, and anything else is typed as text.`,
    });
  });

  it('types a word that names something on every object, not only a key', () => {
    expect(parseKeys(['constructor', 'toString'])).toEqual({
      ok: true,
      presses: [
        { kind: 'type', text: 'constructor' },
        { kind: 'type', text: 'toString' },
      ],
    });
  });

  it('presses nothing for no keys', () => {
    expect(parseKeys([])).toEqual({ ok: true, presses: [] });
  });
});
