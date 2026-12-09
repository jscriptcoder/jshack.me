/**
 * Lynx — the full-screen text browser shown while a `lynx` overlay is open.
 *
 * A reader, not an editor: the first page arrives already fetched (the command does
 * that, so a refused connection reads in the TERMINAL exactly as `curl`'s does, and
 * the browser only ever opens on a page that came back), and this screen turns it
 * into text and takes the keyboard.
 *
 * Following a link is the other way round. By then the browser is already open, so
 * it asks its parent to fetch (`onFollow`) and the parent hands back the next page
 * as new props — which is why the page shown is the parent's state and not this
 * screen's. A follow that never reached the host does NOT move the reader: the page
 * stays, and the footer says why, matching what the target's log will show. Nothing
 * answered, so nothing was logged and nowhere was visited.
 *
 * Going back is a follow to an address the reader has already been to: it asks for
 * the page again rather than replaying a copy of it. That keeps one rule for the
 * target's log — a line per page viewed — instead of a second rule saying which
 * views do not count, and it means a page rewritten while the reader was away shows
 * them what it says now. Which is why the selection is restored through the same
 * clamp a keypress uses: the link they left by may no longer be there.
 *
 * Sending a form is a follow too. A GET form's answer is just the page at its action
 * with the fields in the query, so submitting builds that address and follows it —
 * the same fetch, the same log line, the same way back. A POST form follows its action
 * with the fields as the request's body, the way `curl -d` sends one, and the page it
 * answers with is remembered by its address alone: going back asks for that address,
 * and never sends the form again. What was typed lives here, beside the selection, and
 * is forgotten on arrival anywhere, exactly as the selection is.
 *
 * One request at a time. A key pressed again before the answer comes — a held Enter —
 * sends nothing, so a form is never sent twice and a late answer never lands over the
 * page the first one opened. While it waits, the status line says so in place of the
 * key hints, as real lynx's does.
 *
 * A link can also be followed by its number, the `[n]` the page shows in front of it:
 * a digit typed outside a field asks for the number on the bottom line, and Enter
 * follows that link exactly as Enter on a selected one does. Escape takes the question
 * back without leaving the browser.
 *
 * The trail of visited pages lives here, beside the selection it restores, and it
 * starts empty every time the browser opens — a reader who quit and came back has
 * begun reading, not resumed it.
 *
 * The content is rendered as text nodes, never as markup — a page is someone else's
 * writing, and the only thing this screen does with it is read it out loud. What a
 * reader types into a field is rendered the same way.
 *
 * Nothing wraps here: the lines carry CSS that breaks them at the viewport, the same
 * class the terminal's own output uses, so a narrow window re-wraps a page without
 * re-rendering it.
 */

import { For, Match, Switch, createEffect, createMemo, createSignal, on, onMount } from 'solid-js';
import { fieldBox, renderPage, textBox, type Segment } from '../renderPage.js';
import { encodeForm, formSubmissionUrl } from '../../core/network/http.js';

/** What became of a follow: the reader moved (and new props are on their way), or
 *  they did not, and this is what to tell them. */
export type FollowOutcome = { readonly ok: true } | { readonly ok: false; readonly alert: string };

export type LynxProps = {
  readonly url: string;
  readonly content: string;
  readonly onExit: () => void;
  /** Go to `url`, sending `body` as a form when there is one. */
  readonly onFollow: (url: string, body?: string) => Promise<FollowOutcome>;
};

/** The keys that put the terminal back. Real lynx quits on either case, and a
 *  held shift should not strand a reader on a page. */
const quits = (event: KeyboardEvent): boolean =>
  event.key === 'q' || event.key === 'Q' || event.key === 'Escape';

/** A key that types a character: one character long, with no modifier held. A key
 *  held with Ctrl, Cmd or Alt is a shortcut meant for something else. */
const typesCharacter = (event: KeyboardEvent): boolean =>
  event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey;

/** The first thing on a page a reader can select — where they start, so Enter always
 *  has a target without them having to aim first. */
const FIRST_SELECTABLE = 1;

/** What the status line says while a request is out — real lynx's own words for it.
 *  Without it a slow answer reads as a key that did nothing, and the reader presses
 *  it again. */
const WAITING_STATUS = 'HTTP request sent; waiting for response.';

/** What the bottom line asks while a link number is being typed — real lynx's words. */
const followPrompt = (digits: string): string => `Follow link number: ${digits}`;

const isDigit = (key: string): boolean => /^[0-9]$/.test(key);

/** A page the reader has left, and what they had selected when they left it. */
type Visited = { readonly url: string; readonly selected: number };

/** Something on a page a reader can select: a link, a field, or a form's button. */
type Selectable = Exclude<Segment, { readonly kind: 'text' }>;

type Field = Extract<Selectable, { readonly kind: 'field' }>;

/** A field or a form's button: what Enter sends a form from. */
type Control = Exclude<Selectable, { readonly kind: 'link' }>;

export const Lynx = (props: LynxProps) => {
  let screen: HTMLElement | undefined;
  const [selected, setSelected] = createSignal(FIRST_SELECTABLE);
  const [alert, setAlert] = createSignal<string | null>(null);
  const [visited, setVisited] = createSignal<readonly Visited[]>([]);
  /** What the reader has typed, by the position of the field they typed it into. A
   *  field they never touched holds what the page filled it with. */
  const [typed, setTyped] = createSignal<Readonly<Record<number, string>>>({});
  /** Whether the reader has stepped out of the field they are on with Escape, so keys
   *  drive the browser again. Moving onto any field puts them back in. */
  const [steppedOut, setSteppedOut] = createSignal(false);
  /** Whether a request is out and its answer not yet back. */
  const [waiting, setWaiting] = createSignal(false);
  /** The link number typed so far, or null while none is being asked for. */
  const [linkNumber, setLinkNumber] = createSignal<string | null>(null);

  // The overlay fills the screen the moment it opens, so it takes the keyboard
  // straight away — a reader should be able to quit without clicking first.
  onMount(() => screen?.focus());

  const lines = createMemo(() => renderPage({ html: props.content, url: props.url }));
  const selectables = createMemo(() =>
    lines().flatMap((line) =>
      line.segments.filter((segment): segment is Selectable => segment.kind !== 'text'),
    ),
  );
  const current = () => selectables()[selected() - 1];
  /** The field the reader is typing into, or null while keys drive the browser. */
  const fieldBeingEdited = (): Field | null => {
    const selectable = current();
    return selectable?.kind === 'field' && !steppedOut() ? selectable : null;
  };

  /** What a field holds now: what was typed into it, or what the page filled in. */
  const valueOf = (field: Field): string =>
    typed()[selectables().indexOf(field) + 1] ?? field.value;

  // A page the reader has arrived at is read from its top, with nothing typed into
  // it: carrying the previous page's selection or words over would land them
  // somewhere they never chose.
  createEffect(
    on(
      [() => props.url, () => props.content],
      () => {
        setSelected(FIRST_SELECTABLE);
        setAlert(null);
        setTyped({});
        setSteppedOut(false);
      },
      { defer: true },
    ),
  );

  /** Come to rest on something selectable, at either end of the page rather than past
   *  it. Two callers, one question: a reader holding a key down should stop at the
   *  bottom instead of being thrown back to the top, and a selection restored onto a
   *  page that has changed since should land on something that is actually there. */
  const restOn = (wanted: number) => {
    const count = selectables().length;
    if (count === 0) return;
    setSelected(Math.min(count, Math.max(FIRST_SELECTABLE, wanted)));
    setSteppedOut(false);
  };

  const move = (step: number) => restOn(selected() + step);

  /** Ask the parent for `url`, with `body` as the form when there is one, and hold every
   *  other request until it answers. */
  const ask = async (url: string, body?: string): Promise<FollowOutcome> => {
    setWaiting(true);
    try {
      return await (body === undefined ? props.onFollow(url) : props.onFollow(url, body));
    } finally {
      setWaiting(false);
    }
  };

  /** Ask the parent for `url`, and step there only if it answered. */
  const go = async (url: string, body?: string) => {
    if (waiting()) return;
    // Whatever the last attempt said is about this one now.
    setAlert(null);
    // Where the reader is standing, read BEFORE the fetch: by the time it answers,
    // the page under them is the new one and this is no longer recoverable.
    const leaving = { url: props.url, selected: selected() };
    const outcome = await ask(url, body);
    if (!outcome.ok) {
      setAlert(outcome.alert);
      return;
    }
    setVisited((trail) => [...trail, leaving]);
  };

  /** Send the form `control` belongs to: its hidden fields, then every field of that form
   *  the reader could type into, and no other form's. A field with no name has nothing to
   *  be sent as, so a browser leaves it out. */
  const submit = async (control: Control) => {
    const form = control.form;
    if (form === null) return;
    const fields = [
      ...form.hidden,
      ...selectables().flatMap((segment) =>
        segment.kind === 'field' && segment.form?.id === form.id && segment.name !== ''
          ? [{ name: segment.name, value: valueOf(segment) }]
          : [],
      ),
    ];
    await (form.method === 'post'
      ? go(form.action, encodeForm(fields))
      : go(formSubmissionUrl({ action: form.action, fields })));
  };

  const activate = async () => {
    const target = current();
    if (target === undefined) return;
    // A box sends nothing on Enter, even once the reader has stepped out of it: its form
    // goes from its button, so Enter puts them back to typing instead.
    if (target.kind === 'field' && target.rows !== undefined) {
      setSteppedOut(false);
      return;
    }
    await (target.kind === 'link' ? go(target.url) : submit(target));
  };

  const back = async () => {
    const previous = visited().at(-1);
    if (previous === undefined || waiting()) return;
    setAlert(null);
    const outcome = await ask(previous.url);
    // A reader who could not go back has not gone back, so the step stays ahead of
    // them — dropping it here would strand them one page further along than they are.
    if (!outcome.ok) {
      setAlert(outcome.alert);
      return;
    }
    setVisited((trail) => trail.slice(0, -1));
    // After the fetch, never before it: arriving anywhere sends the selection back to
    // the top, and that has already happened by the time this line runs.
    restOn(previous.selected);
  };

  /** Follow the link the page numbers `digits`, or say there is none. */
  const followNumber = async (digits: string) => {
    const links = selectables().filter((segment) => segment.kind === 'link');
    const link = links[Number(digits) - 1];
    if (link === undefined) {
      setAlert(`No link number ${Number(digits)} on this page`);
      return;
    }
    await go(link.url);
  };

  /** A key while a link number is being typed. Every key is the prompt's: one that
   *  means nothing to it does nothing, rather than moving the page under the question. */
  const numberKey = (event: KeyboardEvent, digits: string) => {
    if (isDigit(event.key)) {
      setLinkNumber(`${digits}${event.key}`);
      return;
    }
    if (event.key === 'Backspace') {
      setLinkNumber(digits.length > 1 ? digits.slice(0, -1) : null);
      return;
    }
    if (event.key === 'Escape') {
      setLinkNumber(null);
      return;
    }
    if (event.key === 'Enter') {
      setLinkNumber(null);
      void followNumber(digits);
    }
  };

  /** Change what `field`, the one being edited, holds. */
  const edit = (field: Field, change: (value: string) => string) => {
    setTyped((all) => ({ ...all, [selected()]: change(valueOf(field)) }));
  };

  /**
   * A key as the field being edited takes it, or false when the field leaves it to the
   * browser. Only the arrows up and down, Tab and Enter pass through: a field has no
   * cursor to move, so left and right do nothing rather than going back, and Backspace
   * deletes. In a box several lines tall Enter starts a new line, so only the arrows and
   * Tab pass through.
   */
  const editKey = (event: KeyboardEvent, field: Field): boolean => {
    if (event.key === 'Escape') {
      setSteppedOut(true);
      return true;
    }
    if (event.key === 'Backspace') {
      edit(field, (value) => value.slice(0, -1));
      return true;
    }
    if (typesCharacter(event)) {
      edit(field, (value) => `${value}${event.key}`);
      return true;
    }
    if (event.key === 'Enter' && field.rows !== undefined) {
      edit(field, (value) => `${value}\n`);
      return true;
    }
    return event.key === 'ArrowLeft' || event.key === 'ArrowRight';
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const field = fieldBeingEdited();
    if (field !== null && editKey(event, field)) {
      event.preventDefault();
      return;
    }
    const digits = linkNumber();
    if (digits !== null) {
      event.preventDefault();
      numberKey(event, digits);
      return;
    }
    if (isDigit(event.key)) {
      event.preventDefault();
      setAlert(null);
      setLinkNumber(event.key);
      return;
    }
    if (quits(event)) {
      event.preventDefault();
      props.onExit();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      move(event.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    // Tab is how a reader moves between a form's fields everywhere else; left to the
    // browser around the game, it would also carry the focus off this screen.
    if (event.key === 'Tab') {
      event.preventDefault();
      move(event.shiftKey ? -1 : 1);
      return;
    }
    if (event.key === 'Enter' || event.key === 'ArrowRight') {
      event.preventDefault();
      void activate();
      return;
    }
    if (event.key === 'ArrowLeft' || event.key === 'Backspace') {
      event.preventDefault();
      void back();
    }
  };

  /** What Enter does on what is selected, when it does anything. */
  const enterDoes = (): readonly string[] => {
    const target = current();
    if (target === undefined) return [];
    if (target.kind === 'link') return ['⏎ Follow'];
    if (target.kind === 'field' && target.rows !== undefined) {
      return [fieldBeingEdited() === null ? '⏎ Edit' : '⏎ New line'];
    }
    return target.form === null ? [] : ['⏎ Submit'];
  };

  /** Only the keys that lead somewhere from here — a hint for a door that is not
   *  there teaches a reader the wrong thing about the one that is. Inside a field, the
   *  keys that would quit or go back are typing, so the hint does not offer them. */
  const hint = () =>
    (fieldBeingEdited() !== null
      ? ['↑↓ Select', ...enterDoes(), 'Esc Leave field']
      : [
          ...(selectables().length === 0 ? [] : ['↑↓ Select']),
          ...enterDoes(),
          ...(selectables().some((segment) => segment.kind === 'link') ? ['0-9 Link #'] : []),
          ...(visited().length === 0 ? [] : ['← Back']),
          'q Quit',
        ]
    ).join('  ');

  /** How a field reads: with a cursor at the end while it is being typed into. A
   *  password reads as a star for each character it holds, never the characters. */
  const fieldText = (field: Field): string => {
    if (field.rows !== undefined) {
      const typing = field === fieldBeingEdited();
      return textBox({
        value: typing ? `${valueOf(field)}_` : valueOf(field),
        placeholder: field.placeholder,
        rows: field.rows,
      });
    }
    const value = field.masked ? '*'.repeat(valueOf(field).length) : valueOf(field);
    if (field === fieldBeingEdited()) return `[${value}_]`;
    return field.masked ? `[${value}]` : fieldBox({ value, placeholder: field.placeholder });
  };

  const selectedClass = 'bg-[var(--theme-text-bright)] text-[var(--theme-bg)]';

  return (
    <main
      ref={screen}
      // Focusable so the page itself receives keys; not in the tab order, because
      // it is the only thing on screen while it is open.
      tabIndex={-1}
      // Said in the markup as well as on the status line, for a reader without eyes.
      aria-busy={waiting()}
      class="flex h-full flex-col font-mono text-sm leading-relaxed outline-none"
      onKeyDown={onKeyDown}
    >
      <div class="bg-[var(--theme-text-bright)] px-2 py-1 text-center text-[var(--theme-bg)]">
        {props.url}
      </div>
      <div class="flex-1 overflow-y-auto p-2">
        <For each={lines()}>
          {/* `min-h-[1lh]` keeps the blank line between blocks: an empty div has no
              height of its own, and the spacing IS the rendering. A heading is set
              in bold and the brighter colour, the way a terminal lynx sets one
              apart: there is no larger font to give it. An alert, what a refused
              form says went wrong, is set in the error colour. */}
          {(line) => (
            <div
              role={line.heading ? 'heading' : line.alert ? 'alert' : undefined}
              class={`min-h-[1lh] whitespace-pre-wrap break-words${
                line.heading ? ' font-bold text-[var(--theme-text-bright)]' : ''
              }${line.alert ? ' text-[var(--theme-error)]' : ''}`}
            >
              <For each={line.segments}>
                {(segment) => {
                  if (segment.kind === 'text') return segment.text;
                  // Asked ONCE and spent twice: what a reader sees highlighted and
                  // what the page reports as current cannot end up disagreeing.
                  const isSelected = () => segment === current();
                  // A long page runs past the bottom of the screen, so the page
                  // follows the selection — but only as far as it must, so a move
                  // between two links already in sight leaves the page still.
                  let element: HTMLSpanElement | undefined;
                  createEffect(() => {
                    if (isSelected()) element?.scrollIntoView({ block: 'nearest' });
                  });
                  if (segment.kind === 'link') {
                    return (
                      <span
                        ref={element}
                        role="link"
                        aria-current={isSelected() ? 'true' : undefined}
                        class={
                          isSelected() ? selectedClass : 'text-[var(--theme-text-bright)] underline'
                        }
                      >
                        {segment.text}
                      </span>
                    );
                  }
                  return (
                    <span
                      ref={element}
                      role={segment.kind === 'field' ? 'textbox' : 'button'}
                      aria-current={isSelected() ? 'true' : undefined}
                      class={isSelected() ? selectedClass : 'text-[var(--theme-text-bright)]'}
                    >
                      {segment.kind === 'field' ? fieldText(segment) : segment.text}
                    </span>
                  );
                }}
              </For>
            </div>
          )}
        </For>
      </div>
      <Switch fallback={<div class="px-2 py-1 text-[var(--theme-text-dim)]">{hint()}</div>}>
        <Match when={waiting()}>
          <div class="px-2 py-1">{WAITING_STATUS}</div>
        </Match>
        <Match when={linkNumber()}>
          {(digits) => <div class="px-2 py-1">{followPrompt(digits())}</div>}
        </Match>
        <Match when={alert()}>
          {(message) => <div class="px-2 py-1 text-[var(--theme-error)]">{message()}</div>}
        </Match>
      </Switch>
    </main>
  );
};
