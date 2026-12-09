import { describe, expect, it, vi } from 'vitest';
import { createSignal } from 'solid-js';
import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library';
import { Lynx, type FollowOutcome } from './Lynx.js';

const PAGE =
  '<html><body><h1>db-01</h1><p>Server operational. Build 4.2.1</p><!-- TODO: remove debug endpoints --></body></html>';

/** A page whose links are the point: two the browser can follow, one it cannot. */
const LINKED_PAGE =
  '<html><body><p>See <a href="/notes.html">the notes</a> or <a href="status.html">the status</a>.</p>' +
  '<p><a href="mailto:root@db-01">mail the admin</a></p></body></html>';

const renderLynx = (overrides?: {
  content?: string;
  url?: string;
  onExit?: () => void;
  onFollow?: (url: string) => Promise<FollowOutcome>;
}) => {
  const onExit = overrides?.onExit ?? vi.fn();
  const onFollow = overrides?.onFollow ?? vi.fn().mockResolvedValue({ ok: true });
  render(() => (
    <Lynx
      url={overrides?.url ?? 'http://192.168.1.5/'}
      content={overrides?.content ?? PAGE}
      onExit={onExit}
      onFollow={onFollow}
    />
  ));
  return { onExit, onFollow };
};

const browser = () => screen.getByRole('main');

/** The link the reader would follow if they pressed Enter now. */
const selectedLink = () =>
  screen.getAllByRole('link').find((link) => link.getAttribute('aria-current') === 'true');

/** A keystroke and the round trip it starts. The page swaps while the key is still
 *  being handled, but what the screen RECORDS about the move lands only once the
 *  fetch it awaited has resolved — so a test that navigates twice in a row must let
 *  the first one finish or the second reads a screen that has forgotten it. */
const press = async (key: string) => {
  fireEvent.keyDown(browser(), { key });
  await new Promise((resolve) => setTimeout(resolve, 0));
};

const HOME = 'http://192.168.1.5/';
const NOTES = 'http://192.168.1.5/notes.html';
const STATUS = 'http://192.168.1.5/status.html';

/** A site small enough to walk in a test and big enough to get lost in: home reaches
 *  both of the others, and the notes page reaches home again. */
const SITE: Readonly<Record<string, string>> = {
  [HOME]:
    '<body><p>See <a href="/notes.html">the notes</a> or <a href="/status.html">the status</a>.</p></body>',
  [NOTES]: '<body><h1>Notes</h1><p>Return to <a href="/">home</a>.</p></body>',
  [STATUS]: '<body><p>All green.</p></body>',
};

/** The browser over a site it can actually walk. `onFollow` behaves as the app's
 *  does: it swaps the page under the screen and reports that the reader moved. An
 *  address listed as `unreachable` answers the way a host that is not there does —
 *  nothing arrives, and nobody moves. */
const renderSite = (overrides?: {
  start?: string;
  pages?: Readonly<Record<string, string>>;
  unreachable?: readonly string[];
}) => {
  const pages = overrides?.pages ?? SITE;
  const unreachable = overrides?.unreachable ?? [];
  const start = overrides?.start ?? HOME;
  const [page, setPage] = createSignal({ url: start, content: pages[start] ?? '' });
  const onExit = vi.fn();
  const onFollow = vi.fn(async (url: string): Promise<FollowOutcome> => {
    if (unreachable.includes(url)) {
      return { ok: false, alert: `lynx: (7) Failed to connect to ${url}` };
    }
    setPage({ url, content: pages[url] ?? '<body><h1>404 Not Found</h1></body>' });
    return { ok: true };
  });
  render(() => (
    <Lynx url={page().url} content={page().content} onExit={onExit} onFollow={onFollow} />
  ));
  return { onExit, onFollow };
};

describe('Lynx browser screen', () => {
  it('shows the address being read', () => {
    renderLynx();

    expect(screen.getByText(/http:\/\/192\.168\.1\.5\//)).toBeInTheDocument();
  });

  it('shows the page as text rather than as markup', () => {
    renderLynx();

    expect(screen.getByText('db-01')).toBeInTheDocument();
    expect(screen.getByText('Server operational. Build 4.2.1')).toBeInTheDocument();
  });

  it('shows a heading as a heading, set apart from the text under it', () => {
    renderLynx();

    const heading = screen.getByRole('heading', { name: 'db-01' });
    const body = screen.getByText('Server operational. Build 4.2.1');

    expect(screen.getAllByRole('heading')).toEqual([heading]);
    expect(heading.className).not.toBe(body.className);
  });

  it('shows a line the page calls an alert as an alert, set apart from the text around it', () => {
    renderLynx({
      content: '<body><p>Handle</p><p role="alert">That handle is taken</p></body>',
    });

    const alert = screen.getByRole('alert');
    const body = screen.getByText('Handle');

    expect(alert).toHaveTextContent('That handle is taken');
    expect(alert.className).not.toBe(body.className);
  });

  it('leaves the comment behind — reading a page is not reading its source', () => {
    renderLynx();

    expect(screen.queryByText(/TODO/)).not.toBeInTheDocument();
  });

  it('takes the keyboard on open, so quitting needs no click first', () => {
    renderLynx();

    expect(document.activeElement).toBe(browser());
  });

  // Real lynx quits on either case, and the editor beside it already takes `y`
  // and `Y` for the same answer — a held shift should not strand a reader.
  it.each(['q', 'Q'])('quits on %s', (key) => {
    const { onExit } = renderLynx();

    fireEvent.keyDown(browser(), { key });

    expect(onExit).toHaveBeenCalled();
  });

  it('quits on Escape', () => {
    const { onExit } = renderLynx();

    fireEvent.keyDown(browser(), { key: 'Escape' });

    expect(onExit).toHaveBeenCalled();
  });

  it('stays open on any other key', () => {
    const { onExit } = renderLynx();

    fireEvent.keyDown(browser(), { key: 'j' });
    fireEvent.keyDown(browser(), { key: 'Enter' });

    expect(onExit).not.toHaveBeenCalled();
  });

  it('shows an empty page as an empty screen rather than failing to open', () => {
    renderLynx({ content: '<html><body></body></html>' });

    expect(browser()).toBeInTheDocument();
  });
});

describe('following a link', () => {
  it('numbers the links a reader can follow, and only those', () => {
    renderLynx({ content: LINKED_PAGE });

    expect(screen.getAllByRole('link').map((link) => link.textContent)).toEqual([
      '[1]the notes',
      '[2]the status',
    ]);
    expect(screen.getByText(/mail the admin/)).toBeInTheDocument();
  });

  it('selects the first link when the page opens, so Enter always has a target', () => {
    renderLynx({ content: LINKED_PAGE });

    expect(selectedLink()?.textContent).toBe('[1]the notes');
  });

  it('moves the selection down the page and back up again', () => {
    renderLynx({ content: LINKED_PAGE });

    fireEvent.keyDown(browser(), { key: 'ArrowDown' });
    expect(selectedLink()?.textContent).toBe('[2]the status');

    fireEvent.keyDown(browser(), { key: 'ArrowUp' });
    expect(selectedLink()?.textContent).toBe('[1]the notes');
  });

  // A long page runs past the bottom of the screen; a selection that moved there
  // without the page following it would leave the reader steering blind.
  it('scrolls the page to keep the selected link in sight as the selection moves', () => {
    const scrolled = vi.spyOn(Element.prototype, 'scrollIntoView');
    renderLynx({ content: LINKED_PAGE });

    fireEvent.keyDown(browser(), { key: 'ArrowDown' });

    expect(scrolled.mock.contexts.at(-1)).toBe(selectedLink());
    // Only as far as it takes: a link already in sight leaves the page where it is.
    expect(scrolled).toHaveBeenLastCalledWith({ block: 'nearest' });
    scrolled.mockRestore();
  });

  // Clamping rather than wrapping: a reader holding a key down should come to rest
  // at the end of the page, not be thrown back to the other end of it.
  it('stays on the last link when there is nothing further down', () => {
    renderLynx({ content: LINKED_PAGE });

    fireEvent.keyDown(browser(), { key: 'ArrowDown' });
    fireEvent.keyDown(browser(), { key: 'ArrowDown' });
    fireEvent.keyDown(browser(), { key: 'ArrowDown' });

    expect(selectedLink()?.textContent).toBe('[2]the status');
  });

  it('stays on the first link when there is nothing further up', () => {
    renderLynx({ content: LINKED_PAGE });

    fireEvent.keyDown(browser(), { key: 'ArrowUp' });

    expect(selectedLink()?.textContent).toBe('[1]the notes');
  });

  it('moves the selection down on Tab and back up on Shift+Tab', () => {
    renderLynx({ content: LINKED_PAGE });

    fireEvent.keyDown(browser(), { key: 'Tab' });
    expect(selectedLink()?.textContent).toBe('[2]the status');

    fireEvent.keyDown(browser(), { key: 'Tab', shiftKey: true });
    expect(selectedLink()?.textContent).toBe('[1]the notes');
  });

  // Left to the browser around the game, Tab would carry the focus off the screen,
  // and every key after it would land somewhere else.
  it('keeps the keyboard when Tab is pressed', () => {
    renderLynx({ content: LINKED_PAGE });

    const browserTookTab = fireEvent.keyDown(browser(), { key: 'Tab' });

    expect(browserTookTab).toBe(false);
  });

  it.each(['Enter', 'ArrowRight'])('follows the selected link on %s', async (key) => {
    const { onFollow } = renderLynx({ content: LINKED_PAGE });

    fireEvent.keyDown(browser(), { key });

    expect(onFollow).toHaveBeenCalledWith('http://192.168.1.5/notes.html');
  });

  it('follows the link the reader moved to, resolved against the page it sits on', () => {
    const { onFollow } = renderLynx({
      content: LINKED_PAGE,
      url: 'http://192.168.1.5/docs/index.html',
    });

    fireEvent.keyDown(browser(), { key: 'ArrowDown' });
    fireEvent.keyDown(browser(), { key: 'Enter' });

    expect(onFollow).toHaveBeenCalledWith('http://192.168.1.5/docs/status.html');
  });

  // The number tells a reader a link is there; the styling tells them which one
  // Enter will take. Both links are marked, and not the same way.
  it('shows the selected link differently from the ones beside it', () => {
    renderLynx({ content: LINKED_PAGE });

    const [first, second] = screen.getAllByRole('link');

    expect(first?.className).not.toBe('');
    expect(second?.className).not.toBe('');
    expect(first?.className).not.toBe(second?.className);
  });

  // The whole line rather than a word of it: a hint that quietly loses a key still
  // answers a search for the keys it kept.
  it('says how to move once there is somewhere to move to, and stays quiet when there is not', () => {
    renderLynx({ content: LINKED_PAGE });
    expect(screen.getByText('↑↓ Select ⏎ Follow 0-9 Link # q Quit')).toBeInTheDocument();

    cleanup();
    renderLynx();

    expect(screen.getByText('q Quit')).toBeInTheDocument();
    expect(screen.queryByText(/Follow/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Link #/)).not.toBeInTheDocument();
  });

  it('does not wander off the page on a key that means nothing here', () => {
    const { onFollow } = renderLynx({ content: LINKED_PAGE });

    fireEvent.keyDown(browser(), { key: 'j' });

    expect(onFollow).not.toHaveBeenCalled();
  });

  it('starts at the top of a new address even when it reads the same as the last one', () => {
    const sameWords = LINKED_PAGE;
    const [page, setPage] = createSignal('http://192.168.1.5/');
    render(() => (
      <Lynx
        url={page()}
        content={sameWords}
        onExit={vi.fn()}
        onFollow={vi.fn().mockResolvedValue({ ok: true })}
      />
    ));

    fireEvent.keyDown(browser(), { key: 'ArrowDown' });
    expect(selectedLink()?.textContent).toBe('[2]the status');

    setPage('http://192.168.1.5/copy.html');

    expect(selectedLink()?.textContent).toBe('[1]the notes');
  });

  it('has nothing to follow on a page with no links, and does not quit trying', () => {
    const { onFollow, onExit } = renderLynx();

    fireEvent.keyDown(browser(), { key: 'Enter' });

    expect(onFollow).not.toHaveBeenCalled();
    expect(onExit).not.toHaveBeenCalled();
  });

  it('reports a follow that never reached the host, and stays on the page', async () => {
    const onFollow = vi
      .fn()
      .mockResolvedValue({ ok: false, alert: 'lynx: (7) Failed to connect to 192.168.1.9 port 80' });
    renderLynx({ content: LINKED_PAGE, onFollow });

    fireEvent.keyDown(browser(), { key: 'Enter' });
    await Promise.resolve();

    expect(await screen.findByText(/Failed to connect to 192\.168\.1\.9 port 80/)).toBeInTheDocument();
    expect(screen.getByText('[1]the notes')).toBeInTheDocument();
  });

  it('clears a stale alert once the reader is going somewhere new', async () => {
    const onFollow = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, alert: 'lynx: (7) Failed to connect' })
      .mockResolvedValue({ ok: true });
    renderLynx({ content: LINKED_PAGE, onFollow });

    fireEvent.keyDown(browser(), { key: 'Enter' });
    expect(await screen.findByText(/Failed to connect/)).toBeInTheDocument();

    fireEvent.keyDown(browser(), { key: 'ArrowDown' });
    fireEvent.keyDown(browser(), { key: 'Enter' });

    await vi.waitFor(() => expect(screen.queryByText(/Failed to connect/)).not.toBeInTheDocument());
  });

  it('starts the new page at its first link rather than where the last one was left', () => {
    // Arriving somewhere new, from the screen's side: the same component with a
    // different address and body, because the page it shows is the parent's state.
    const [page, setPage] = createSignal({ url: 'http://192.168.1.5/', content: LINKED_PAGE });
    render(() => (
      <Lynx
        url={page().url}
        content={page().content}
        onExit={vi.fn()}
        onFollow={vi.fn().mockResolvedValue({ ok: true })}
      />
    ));

    fireEvent.keyDown(browser(), { key: 'ArrowDown' });
    expect(selectedLink()?.textContent).toBe('[2]the status');

    setPage({
      url: 'http://192.168.1.5/notes.html',
      content: '<body><p><a href="/a.html">alpha</a> <a href="/b.html">beta</a></p></body>',
    });

    expect(selectedLink()?.textContent).toBe('[1]alpha');
  });
});

describe('going back', () => {
  it.each(['ArrowLeft', 'Backspace'])('returns to the previous page on %s', async (key) => {
    const { onFollow } = renderSite();

    await press('Enter');
    expect(screen.getByText('Notes')).toBeInTheDocument();

    await press(key);

    // Asked for again rather than remembered: the reader sees the page as it is now.
    expect(onFollow).toHaveBeenLastCalledWith(HOME);
    expect(screen.queryByText('Notes')).not.toBeInTheDocument();
  });

  it('puts the reader back on the link they left by', async () => {
    renderSite();

    fireEvent.keyDown(browser(), { key: 'ArrowDown' });
    await press('Enter');
    expect(screen.getByText('All green.')).toBeInTheDocument();

    await press('ArrowLeft');

    expect(selectedLink()?.textContent).toBe('[2]the status');
  });

  it('scrolls the link they left by back into sight', async () => {
    renderSite();

    fireEvent.keyDown(browser(), { key: 'ArrowDown' });
    await press('Enter');
    const scrolled = vi.spyOn(Element.prototype, 'scrollIntoView');
    await press('ArrowLeft');

    expect(scrolled.mock.contexts.at(-1)).toBe(selectedLink());
    scrolled.mockRestore();
  });

  it('has nowhere to go back to on the first page, and neither quits nor asks', async () => {
    const { onExit, onFollow } = renderSite();

    await press('ArrowLeft');
    await press('Backspace');

    expect(onFollow).not.toHaveBeenCalled();
    expect(onExit).not.toHaveBeenCalled();
  });

  it('walks a chain back one page at a time rather than jumping to the start', async () => {
    const { onFollow } = renderSite();

    await press('Enter');
    await press('Enter');
    expect(screen.queryByText('Notes')).not.toBeInTheDocument();

    await press('ArrowLeft');
    expect(screen.getByText('Notes')).toBeInTheDocument();

    await press('ArrowLeft');
    expect(screen.queryByText('Notes')).not.toBeInTheDocument();
    expect(selectedLink()?.textContent).toBe('[1]the notes');

    // Every step spent: the page a reader started on is not still behind itself.
    await press('ArrowLeft');
    expect(onFollow).toHaveBeenCalledTimes(4);
  });

  it('does not go back on a key that means nothing here', async () => {
    const { onFollow } = renderSite();

    await press('Enter');
    await press('j');

    expect(onFollow).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Notes')).toBeInTheDocument();
  });

  // The same rule a refused follow lives by, read backwards: a reader who could not
  // go back has not gone back, so the step they were taking is still ahead of them.
  it('stays put when the page behind cannot be reached, and keeps the step', async () => {
    const { onFollow } = renderSite({ unreachable: [HOME] });

    await press('Enter');
    await press('ArrowLeft');

    expect(await screen.findByText(/Failed to connect/)).toBeInTheDocument();
    expect(screen.getByText('Notes')).toBeInTheDocument();

    await press('ArrowLeft');

    expect(onFollow).toHaveBeenCalledTimes(3);
    expect(onFollow).toHaveBeenLastCalledWith(HOME);
  });

  it('comes to rest on the last link when the page behind has lost some', async () => {
    // Asking again is what shows a reader that the page changed while they were away
    // — and a selection restored past the end of it would point at nothing.
    const [page, setPage] = createSignal({
      url: HOME,
      content:
        '<body><p><a href="/a.html">alpha</a> <a href="/b.html">beta</a> <a href="/c.html">gamma</a></p></body>',
    });
    const onFollow = vi.fn(async (url: string): Promise<FollowOutcome> => {
      setPage({
        url,
        content:
          url === HOME
            ? '<body><p><a href="/a.html">alpha</a></p></body>'
            : '<body><p>elsewhere</p></body>',
      });
      return { ok: true };
    });
    render(() => (
      <Lynx url={page().url} content={page().content} onExit={vi.fn()} onFollow={onFollow} />
    ));

    fireEvent.keyDown(browser(), { key: 'ArrowDown' });
    fireEvent.keyDown(browser(), { key: 'ArrowDown' });
    await press('Enter');
    await press('ArrowLeft');

    expect(selectedLink()?.textContent).toBe('[1]alpha');
  });

  it('names the way back only once there is somewhere to go back to', async () => {
    renderSite();
    expect(screen.getByText('↑↓ Select ⏎ Follow 0-9 Link # q Quit')).toBeInTheDocument();

    await press('Enter');

    expect(screen.getByText('↑↓ Select ⏎ Follow 0-9 Link # ← Back q Quit')).toBeInTheDocument();
  });

  it('opens with no history, so a page is never the tail of a session already left', async () => {
    renderSite();
    await press('Enter');
    cleanup();

    const { onFollow } = renderSite({ start: STATUS });
    await press('ArrowLeft');

    expect(onFollow).not.toHaveBeenCalled();
  });
});

describe('following a link by its number', () => {
  it('asks for the number on the bottom line once a digit is typed', async () => {
    renderSite();

    await press('2');

    expect(screen.getByText('Follow link number: 2')).toBeInTheDocument();
    expect(screen.queryByText(/q Quit/)).not.toBeInTheDocument();
  });

  it('adds each digit typed to the number', async () => {
    renderSite();

    await press('1');
    await press('2');

    expect(screen.getByText('Follow link number: 12')).toBeInTheDocument();
  });

  it('follows the link of that number on Enter', async () => {
    const { onFollow } = renderSite();

    await press('2');
    await press('Enter');

    expect(onFollow).toHaveBeenCalledWith(STATUS);
    expect(screen.getByText('All green.')).toBeInTheDocument();
    expect(screen.queryByText(/Follow link number/)).not.toBeInTheDocument();
  });

  it('comes back to the link that was selected before the number was typed', async () => {
    const { onFollow } = renderSite();
    fireEvent.keyDown(browser(), { key: 'ArrowDown' });

    await press('1');
    await press('Enter');
    await press('ArrowLeft');

    expect(onFollow).toHaveBeenLastCalledWith(HOME);
    expect(selectedLink()?.textContent).toBe('[2]the status');
  });

  it('closes the prompt on Escape, following nothing and staying in the browser', async () => {
    const { onFollow, onExit } = renderSite();

    await press('1');
    await press('Escape');

    expect(onFollow).not.toHaveBeenCalled();
    expect(onExit).not.toHaveBeenCalled();
    expect(screen.getByText('↑↓ Select ⏎ Follow 0-9 Link # q Quit')).toBeInTheDocument();
  });

  it('takes a digit back on Backspace, and closes the prompt with the last one', async () => {
    const { onFollow } = renderSite();
    await press('1');
    await press('2');
    await press('3');

    await press('Backspace');
    expect(screen.getByText('Follow link number: 12')).toBeInTheDocument();
    await press('Backspace');
    expect(screen.getByText('Follow link number: 1')).toBeInTheDocument();

    await press('Backspace');
    expect(screen.queryByText(/Follow link number/)).not.toBeInTheDocument();
    expect(screen.getByText('↑↓ Select ⏎ Follow 0-9 Link # q Quit')).toBeInTheDocument();
    expect(onFollow).not.toHaveBeenCalled();
  });

  it('gives the keys back to the browser once the last digit is taken back', async () => {
    renderSite();
    await press('1');
    await press('Backspace');

    await press('ArrowDown');

    expect(selectedLink()?.textContent).toBe('[2]the status');
  });

  // A function key's name ends in a digit; it is not one.
  it.each([['F1'], ['F2']])('asks for no number on %s', async (key) => {
    renderSite();

    await press(key);

    expect(screen.queryByText(/Follow link number/)).not.toBeInTheDocument();
  });

  it('does nothing with any other key while the number is being typed', async () => {
    const { onFollow, onExit } = renderSite();
    await press('1');

    await press('q');
    await press('ArrowDown');
    await press('ArrowLeft');
    await press('x');

    expect(onExit).not.toHaveBeenCalled();
    expect(onFollow).not.toHaveBeenCalled();
    expect(selectedLink()?.textContent).toBe('[1]the notes');
    expect(screen.getByText('Follow link number: 1')).toBeInTheDocument();
  });

  it.each([['7'], ['0']])(
    'follows nothing for %s, a number no link has, and says so',
    async (digit) => {
      const { onFollow } = renderSite();
      fireEvent.keyDown(browser(), { key: 'ArrowDown' });

      await press(digit);
      await press('Enter');

      expect(onFollow).not.toHaveBeenCalled();
      expect(screen.getByText(`No link number ${digit} on this page`)).toBeInTheDocument();
      expect(selectedLink()?.textContent).toBe('[2]the status');
    },
  );

  it('keeps the page when the link of that number cannot be reached, and says why', async () => {
    renderSite({ unreachable: [STATUS] });

    await press('2');
    await press('Enter');

    expect(screen.getByText(`lynx: (7) Failed to connect to ${STATUS}`)).toBeInTheDocument();
    expect(screen.getByText(HOME)).toBeInTheDocument();
  });

  it('forgets what the last follow said once a number is asked for', async () => {
    renderSite({ unreachable: [STATUS] });
    await press('2');
    await press('Enter');

    await press('1');
    await press('Escape');

    expect(screen.queryByText(/Failed to connect/)).not.toBeInTheDocument();
    expect(screen.getByText('↑↓ Select ⏎ Follow 0-9 Link # q Quit')).toBeInTheDocument();
  });

  it('sends nothing more while the last request is still waiting for its answer', async () => {
    const onFollow = vi.fn(() => new Promise<FollowOutcome>(() => undefined));
    renderLynx({ content: LINKED_PAGE, onFollow });

    await press('1');
    await press('Enter');
    await press('2');
    await press('Enter');

    expect(onFollow).toHaveBeenCalledTimes(1);
  });

  it('types a digit into the field being edited, and asks for a number once out of it', async () => {
    const { onFollow } = renderSite({
      pages: {
        [HOME]: '<body><form><input name="q"></form><p><a href="/notes.html">notes</a></p></body>',
        [NOTES]: SITE[NOTES] ?? '',
      },
    });

    await press('7');
    expect(screen.getByRole('textbox')).toHaveTextContent('[7_]');
    expect(screen.queryByText(/Follow link number/)).not.toBeInTheDocument();

    await press('Escape');
    await press('1');
    await press('Enter');

    expect(onFollow).toHaveBeenCalledWith(NOTES);
  });
});

describe('filling in a form', () => {
  const FINDIT = 'http://findit.io/';

  /** findit's page, with the form refilled by `query` and `results` linked below it. */
  const finditPage = (query: string, results: readonly string[] = []) =>
    '<body><h1>findit.io</h1><form action="/" method="GET">' +
    `<input type="text" name="q" value="${query}" placeholder="Search the public web">` +
    '<button type="submit">Search</button></form>' +
    `<ol>${results.map((domain) => `<li><a href="http://${domain}/">${domain}</a></li>`).join('')}</ol></body>`;

  const FINDIT_SITE: Readonly<Record<string, string>> = {
    [FINDIT]: finditPage(''),
    [`${FINDIT}?q=university`]: finditPage('university', ['ridgemont.edu']),
    [`${FINDIT}?q=coffee`]: finditPage('coffee', ['beanthere.com', 'grounds.cafe']),
    'http://ridgemont.edu/': '<body><h1>Ridgemont University</h1></body>',
  };

  const renderFindit = (start: string = FINDIT) => renderSite({ start, pages: FINDIT_SITE });

  const field = () => screen.getByRole('textbox');
  const button = () => screen.getByRole('button');

  /** Keys as a reader types them, one keystroke per character. */
  const type = (text: string) => {
    for (const key of text) fireEvent.keyDown(browser(), { key });
  };

  it('opens on the search field, ready to be typed into', () => {
    renderFindit();

    expect(field()).toHaveAttribute('aria-current', 'true');
    // The cursor is what says typing will land here; the hint it replaces is only
    // what an idle field suggests.
    expect(field().textContent).toBe('[_]');
  });

  it('moves between the field, its button and the links in the order the page shows them', () => {
    renderFindit(`${FINDIT}?q=coffee`);

    fireEvent.keyDown(browser(), { key: 'ArrowDown' });
    expect(button()).toHaveAttribute('aria-current', 'true');
    expect(field()).not.toHaveAttribute('aria-current');

    fireEvent.keyDown(browser(), { key: 'ArrowDown' });
    expect(selectedLink()?.textContent).toBe('[1]beanthere.com');

    fireEvent.keyDown(browser(), { key: 'ArrowUp' });
    fireEvent.keyDown(browser(), { key: 'ArrowUp' });
    expect(field()).toHaveAttribute('aria-current', 'true');
  });

  it('shows a field it is not in as what it holds, or what it suggests when empty', () => {
    renderFindit();
    fireEvent.keyDown(browser(), { key: 'ArrowDown' });

    expect(field().textContent).toBe('[Search the public web]');
  });

  it('types into the field it is in', () => {
    renderFindit();

    type('uni');

    expect(field().textContent).toBe('[uni_]');
  });

  it('types after what the page already filled in', () => {
    renderFindit(`${FINDIT}?q=coffee`);

    type(' shop');

    expect(field().textContent).toBe('[coffee shop_]');
  });

  it('deletes the last character on Backspace, rather than going back', async () => {
    const { onFollow } = renderFindit();

    type('unix');
    await press('Backspace');

    expect(field().textContent).toBe('[uni_]');
    expect(onFollow).not.toHaveBeenCalled();
  });

  it.each(['q', 'Q'])('types %s into a field rather than quitting', (key) => {
    const { onExit } = renderFindit();

    type(key);

    expect(onExit).not.toHaveBeenCalled();
    expect(field().textContent).toBe(`[${key}_]`);
  });

  // A held modifier is a shortcut the reader meant for something else — the browser
  // around the game, most likely — not a letter for the box.
  it.each(['ctrlKey', 'metaKey', 'altKey'])('does not type a key held with %s', (modifier) => {
    renderFindit();

    fireEvent.keyDown(browser(), { key: 'r', [modifier]: true });

    expect(field().textContent).toBe('[_]');
  });

  it('leaves the field on Escape, and stays open', () => {
    const { onExit } = renderFindit();

    type('uni');
    fireEvent.keyDown(browser(), { key: 'Escape' });

    expect(onExit).not.toHaveBeenCalled();
    expect(field()).toHaveAttribute('aria-current', 'true');
    expect(field().textContent).toBe('[uni]');
  });

  it('takes keys as a browser again once the reader has left the field', () => {
    const { onExit } = renderFindit();

    type('uni');
    fireEvent.keyDown(browser(), { key: 'Escape' });
    type('x');
    fireEvent.keyDown(browser(), { key: 'q' });

    expect(field().textContent).toBe('[uni]');
    expect(onExit).toHaveBeenCalled();
  });

  it('goes back into a field the reader moves onto again', () => {
    renderFindit();

    fireEvent.keyDown(browser(), { key: 'Escape' });
    fireEvent.keyDown(browser(), { key: 'ArrowDown' });
    fireEvent.keyDown(browser(), { key: 'ArrowUp' });
    type('x');

    expect(field().textContent).toBe('[x_]');
  });

  it('sends what was typed on Enter, and opens the answer', async () => {
    const { onFollow } = renderFindit();

    type('university');
    await press('Enter');

    expect(onFollow).toHaveBeenCalledWith(`${FINDIT}?q=university`);
    expect(screen.getByText('[1]ridgemont.edu')).toBeInTheDocument();
  });

  it('sends the form from its button just the same', async () => {
    const { onFollow } = renderFindit();

    type('university');
    fireEvent.keyDown(browser(), { key: 'ArrowDown' });
    await press('Enter');

    expect(onFollow).toHaveBeenCalledWith(`${FINDIT}?q=university`);
  });

  it('sends a field the reader has left on ArrowRight, as a link is followed', async () => {
    const { onFollow } = renderFindit();

    type('university');
    fireEvent.keyDown(browser(), { key: 'Escape' });
    await press('ArrowRight');

    expect(onFollow).toHaveBeenCalledWith(`${FINDIT}?q=university`);
  });

  it('sends what the page filled in when the reader typed nothing', async () => {
    const { onFollow } = renderFindit(`${FINDIT}?q=coffee`);

    await press('Enter');

    expect(onFollow).toHaveBeenCalledWith(`${FINDIT}?q=coffee`);
  });

  // Whatever a reader types is words in a query, never markup and never part of the
  // address: it is escaped by the time findit writes it back, and encoded on the way.
  it('sends a term as characters, whatever characters it is made of', async () => {
    const { onFollow } = renderFindit();

    type('<b>&');

    expect(field().textContent).toBe('[<b>&_]');
    expect(browser().querySelector('b')).toBeNull();

    await press('Enter');

    expect(onFollow).toHaveBeenCalledWith(`${FINDIT}?q=%3Cb%3E%26`);
  });

  it('comes back to the form the search was sent from', async () => {
    const { onFollow } = renderFindit();

    type('university');
    await press('Enter');
    // The answer opens in its own search field, so the reader leaves it first.
    fireEvent.keyDown(browser(), { key: 'Escape' });
    await press('ArrowLeft');

    expect(onFollow).toHaveBeenLastCalledWith(FINDIT);
    expect(screen.queryByText('[1]ridgemont.edu')).not.toBeInTheDocument();
    expect(field()).toHaveAttribute('aria-current', 'true');
  });

  it('does not go back while the reader is in a field', async () => {
    const { onFollow } = renderFindit();

    type('university');
    await press('Enter');
    await press('ArrowLeft');

    expect(onFollow).toHaveBeenCalledTimes(1);
  });

  it('forgets what was typed once the reader has gone somewhere else', async () => {
    const pages = {
      [HOME]: '<body><form action="/find"><input name="q"></form><p><a href="/next.html">next</a></p></body>',
      'http://192.168.1.5/next.html': '<body><form action="/find"><input name="q"></form></body>',
    };
    renderSite({ pages });

    type('draft');
    fireEvent.keyDown(browser(), { key: 'ArrowDown' });
    await press('Enter');

    expect(field().textContent).toBe('[_]');
  });

  it('sends a form its own fields and no others', async () => {
    const pages = {
      [HOME]:
        '<body><form action="/people"><input name="name"><input name="floor"></form>' +
        '<form action="/rooms"><input name="room"></form></body>',
    };
    const { onFollow } = renderSite({ pages });

    type('ada');
    fireEvent.keyDown(browser(), { key: 'ArrowDown' });
    type('2');
    fireEvent.keyDown(browser(), { key: 'ArrowDown' });
    type('b12');
    fireEvent.keyDown(browser(), { key: 'ArrowUp' });
    await press('Enter');

    expect(onFollow).toHaveBeenCalledWith('http://192.168.1.5/people?name=ada&floor=2');
  });

  it('does not send a field that belongs to no form', async () => {
    const pages = { [HOME]: '<body><input name="q"></body>' };
    const { onFollow } = renderSite({ pages });

    type('root');
    await press('Enter');

    expect(onFollow).not.toHaveBeenCalled();
  });

  it('says what the keys do while the reader is in a field', () => {
    renderFindit();

    expect(screen.getByText('↑↓ Select ⏎ Submit Esc Leave field')).toBeInTheDocument();
  });

  it('says Enter submits once the reader is on the button', () => {
    renderFindit();
    fireEvent.keyDown(browser(), { key: 'ArrowDown' });

    expect(screen.getByText('↑↓ Select ⏎ Submit q Quit')).toBeInTheDocument();
  });

  it('promises a submit for a form that posts, as for one that asks', () => {
    renderSite({ pages: { [HOME]: '<body><form method="post"><input name="q"></form></body>' } });

    expect(screen.getByText('↑↓ Select ⏎ Submit Esc Leave field')).toBeInTheDocument();
  });

  it('promises no submit for a field that belongs to no form', () => {
    renderSite({ pages: { [HOME]: '<body><input name="q"></body>' } });

    expect(screen.getByText('↑↓ Select Esc Leave field')).toBeInTheDocument();
  });
});

describe('a form, at its edges', () => {
  const type = (text: string) => {
    for (const key of text) fireEvent.keyDown(browser(), { key });
  };

  it('sends a form without the stray field beside it that belongs to no form', async () => {
    const pages = {
      [HOME]: '<body><input name="stray"><form action="/find"><input name="q"></form></body>',
    };
    const { onFollow } = renderSite({ pages });

    type('lost');
    fireEvent.keyDown(browser(), { key: 'ArrowDown' });
    type('found');
    await press('Enter');

    expect(onFollow).toHaveBeenCalledWith('http://192.168.1.5/find?q=found');
  });

  // A browser sends a field under its name, and a field with none has nothing to be
  // sent as.
  it('does not send a field that has no name', async () => {
    const pages = {
      [HOME]: '<body><form action="/find"><input><input name="q"></form></body>',
    };
    const { onFollow } = renderSite({ pages });

    type('unnamed');
    fireEvent.keyDown(browser(), { key: 'ArrowDown' });
    type('named');
    await press('Enter');

    expect(onFollow).toHaveBeenCalledWith('http://192.168.1.5/find?q=named');
  });

  it('deletes on Backspace in a field even with a page behind to go back to', async () => {
    const pages = {
      [HOME]: '<body><p><a href="/find.html">find</a></p></body>',
      'http://192.168.1.5/find.html': '<body><form action="/find"><input name="q" value="abc"></form></body>',
    };
    const { onFollow } = renderSite({ pages });

    await press('Enter');
    await press('Backspace');

    expect(screen.getByRole('textbox').textContent).toBe('[ab_]');
    expect(onFollow).toHaveBeenCalledTimes(1);
  });

  // There is no cursor to move, so the arrow does nothing rather than sending the
  // form half-typed.
  it('does not send the form on ArrowRight while the reader is typing', async () => {
    const pages = { [HOME]: '<body><form action="/find"><input name="q"></form></body>' };
    const { onFollow } = renderSite({ pages });

    type('uni');
    await press('ArrowRight');

    expect(onFollow).not.toHaveBeenCalled();
  });

  it('shows the cursor only in the field being typed into', () => {
    const pages = {
      [HOME]: '<body><form action="/find"><input name="name" value="ada"><input name="floor" value="2"></form></body>',
    };
    renderSite({ pages });

    expect(screen.getAllByRole('textbox').map((field) => field.textContent)).toEqual([
      '[ada_]',
      '[2]',
    ]);
  });

  it('moves from the field being typed into to the next one on Tab, and back on Shift+Tab', () => {
    const pages = {
      [HOME]: '<body><form action="/find"><input name="name"><input name="floor"></form></body>',
    };
    renderSite({ pages });

    type('ada');
    fireEvent.keyDown(browser(), { key: 'Tab' });
    type('2');

    expect(screen.getAllByRole('textbox').map((field) => field.textContent)).toEqual([
      '[ada]',
      '[2_]',
    ]);

    fireEvent.keyDown(browser(), { key: 'Tab', shiftKey: true });
    type('!');

    expect(screen.getAllByRole('textbox').map((field) => field.textContent)).toEqual([
      '[ada!_]',
      '[2]',
    ]);
  });

  it('keeps the keyboard when Tab is pressed in a field', () => {
    const pages = { [HOME]: '<body><form action="/find"><input name="q"></form></body>' };
    renderSite({ pages });

    const browserTookTab = fireEvent.keyDown(browser(), { key: 'Tab' });

    expect(browserTookTab).toBe(false);
  });

  it('labels the button as the page does, and marks it when it is selected', () => {
    const pages = {
      [HOME]: '<body><form action="/find"><input name="q"><button>Search</button></form></body>',
    };
    renderSite({ pages });
    const unselected = screen.getByRole('button').className;

    fireEvent.keyDown(browser(), { key: 'ArrowDown' });

    expect(screen.getByRole('button').textContent).toBe('[ Search ]');
    expect(unselected).not.toBe('');
    expect(screen.getByRole('button').className).not.toBe(unselected);
  });
});

describe('typing a password', () => {
  /** A sign-in form: a handle to type in the open, and a password the page may fill in. */
  const signIn = (password: string = '') =>
    '<body><form action="/signup" method="post"><input name="handle">' +
    `<input type="password" name="password" value="${password}"></form></body>`;

  const passwordField = () => screen.getAllByRole('textbox')[1];

  it('draws a star for each character the password field holds, never the characters', () => {
    renderLynx({ content: signIn('hunter2') });

    expect(passwordField()?.textContent).toBe('[*******]');
    expect(browser().textContent).not.toContain('hunter2');
  });

  it('shows a star for each character as it is typed, and takes one away on Backspace', () => {
    renderLynx({ content: signIn() });

    fireEvent.keyDown(browser(), { key: 'ArrowDown' });
    for (const key of 's3cret') fireEvent.keyDown(browser(), { key });

    expect(passwordField()?.textContent).toBe('[******_]');

    fireEvent.keyDown(browser(), { key: 'Backspace' });

    expect(passwordField()?.textContent).toBe('[*****_]');

    fireEvent.keyDown(browser(), { key: 'Escape' });

    expect(passwordField()?.textContent).toBe('[*****]');
    expect(browser().textContent).not.toContain('s3cr');
  });
});

describe('sending a form that posts', () => {
  const EMAILIT = 'http://emailit.io/';
  const SIGNUP = 'http://emailit.io/signup';

  /** emailit.io as far as a sign-up goes: a form that posts to /signup, and a welcome
   *  with a way back to the front page. */
  const signUpForm = (action: string = '/signup') =>
    `<body><form action="${action}" method="post"><input name="handle">` +
    '<input type="password" name="password"><input type="submit" value="Sign up"></form></body>';

  const EMAILIT_SITE: Readonly<Record<string, string>> = {
    [EMAILIT]: signUpForm(),
    [SIGNUP]:
      '<body><h1>Welcome, neo@emailit.io</h1><p><a href="/">Back to emailit.io</a></p></body>',
  };

  const type = (text: string) => {
    for (const key of text) fireEvent.keyDown(browser(), { key });
  };

  /** A handle in the first field, and a password in the second. */
  const fillIn = (handle: string, password: string) => {
    type(handle);
    fireEvent.keyDown(browser(), { key: 'ArrowDown' });
    type(password);
  };

  const renderEmailit = () => renderSite({ start: EMAILIT, pages: EMAILIT_SITE });

  it('sends what was typed to the action as a form, not in the address', async () => {
    const { onFollow } = renderEmailit();

    fillIn('neo', 's3cret');
    await press('Enter');

    expect(onFollow).toHaveBeenCalledWith(SIGNUP, 'handle=neo&password=s3cret');
    expect(screen.getByText('Welcome, neo@emailit.io')).toBeInTheDocument();
  });

  it('sends the form from its button just the same', async () => {
    const { onFollow } = renderEmailit();

    fillIn('neo', 's3cret');
    fireEvent.keyDown(browser(), { key: 'ArrowDown' });
    await press('Enter');

    expect(onFollow).toHaveBeenCalledWith(SIGNUP, 'handle=neo&password=s3cret');
  });

  it('encodes what was typed, so a character that means something in a form arrives as typed', async () => {
    const { onFollow } = renderEmailit();

    fillIn('neo', 'a&b c=d+%');
    await press('Enter');

    expect(onFollow).toHaveBeenCalledWith(SIGNUP, 'handle=neo&password=a%26b+c%3Dd%2B%25');
  });

  it('sends a password the page filled in, though it only ever showed stars', async () => {
    const pages = {
      [EMAILIT]:
        '<body><form action="/signup" method="post"><input name="handle" value="neo">' +
        '<input type="password" name="password" value="hunter2"></form></body>',
    };
    const { onFollow } = renderSite({ start: EMAILIT, pages });

    await press('Enter');

    expect(onFollow).toHaveBeenCalledWith(SIGNUP, 'handle=neo&password=hunter2');
  });

  // A browser posts to the action as written, query and all: only a GET form's fields
  // replace the query.
  it('keeps the query its action carries', async () => {
    const { onFollow } = renderSite({
      start: EMAILIT,
      pages: { [EMAILIT]: signUpForm('/signup?from=front') },
    });

    fillIn('neo', 's3cret');
    await press('Enter');

    expect(onFollow).toHaveBeenCalledWith(`${SIGNUP}?from=front`, 'handle=neo&password=s3cret');
  });

  // Going back asks for the page again, and a page reached by a form is asked for as
  // an address: sending the form a second time would make a second account.
  it('goes back to a page it reached by posting without posting again', async () => {
    const { onFollow } = renderEmailit();

    fillIn('neo', 's3cret');
    await press('Enter');
    await press('Enter');
    // Back on the front page, in its handle field; out of it, keys drive the browser.
    fireEvent.keyDown(browser(), { key: 'Escape' });
    await press('ArrowLeft');

    expect(onFollow).toHaveBeenLastCalledWith(SIGNUP);
  });

  it('goes back from the answer to the form by asking for it, not by posting', async () => {
    const { onFollow } = renderEmailit();

    fillIn('neo', 's3cret');
    await press('Enter');
    await press('ArrowLeft');

    expect(onFollow).toHaveBeenLastCalledWith(EMAILIT);
  });
});

describe('typing into a box several lines tall', () => {
  const FORUM = 'http://talkit.io/';
  const POST = 'http://talkit.io/post';

  /** A form with a title to type, a body box two rows tall and a button that posts it. */
  const POST_FORM =
    '<body><form action="/post" method="post"><input name="title"><br>' +
    '<textarea name="body" rows="2"></textarea><br><input type="submit" value="Post"></form></body>';

  const renderForum = () =>
    renderSite({
      start: FORUM,
      pages: { [FORUM]: POST_FORM, [POST]: '<body><p>Posted as neo.</p></body>' },
    });

  /** One row of the box as a reader sees it: 40 columns between its brackets. */
  const row = (written: string = '') => `[${written.padEnd(40)}]`;

  const box = () => screen.getAllByRole('textbox')[1];

  const type = (text: string) => {
    for (const key of text) fireEvent.keyDown(browser(), { key });
  };

  /** Into the box, from the title field the page opens on. */
  const intoTheBox = () => fireEvent.keyDown(browser(), { key: 'ArrowDown' });

  it('starts a new line on Enter, with the cursor after what was typed', async () => {
    const { onFollow } = renderForum();
    intoTheBox();

    type('hi');
    await press('Enter');
    type('there');

    expect(box()?.textContent).toBe([row('hi'), row('there_')].join('\n'));
    expect(onFollow).not.toHaveBeenCalled();
  });

  it('joins a line back on to the one above on Backspace', async () => {
    renderForum();
    intoTheBox();

    type('hi');
    await press('Enter');
    fireEvent.keyDown(browser(), { key: 'Backspace' });
    type('!');

    expect(box()?.textContent).toBe([row('hi!_'), row()].join('\n'));
  });

  it.each([
    ['Tab', false, 'the button'],
    ['ArrowDown', false, 'the button'],
    ['Tab', true, 'the title'],
    ['ArrowUp', false, 'the title'],
  ])('leaves the box on %s (Shift held: %s), for %s', (key, shiftKey, landing) => {
    renderForum();
    intoTheBox();
    type('hi');

    fireEvent.keyDown(browser(), { key, shiftKey });

    const selected =
      landing === 'the button' ? screen.getByRole('button') : screen.getAllByRole('textbox')[0];
    expect(selected).toHaveAttribute('aria-current', 'true');
    expect(box()?.textContent).toBe([row('hi'), row()].join('\n'));
  });

  it('leaves the box on Escape, and stays open', () => {
    const { onExit } = renderForum();
    intoTheBox();
    type('hi');

    fireEvent.keyDown(browser(), { key: 'Escape' });

    expect(onExit).not.toHaveBeenCalled();
    expect(box()).toHaveAttribute('aria-current', 'true');
    expect(box()?.textContent).toBe([row('hi'), row()].join('\n'));
  });

  // The form goes from its button: Enter on a box the reader stepped out of puts them
  // back in it, never sends what is half written.
  it('goes back into the box on Enter once the reader has left it', async () => {
    const { onFollow } = renderForum();
    intoTheBox();
    type('hi');
    fireEvent.keyDown(browser(), { key: 'Escape' });

    await press('Enter');
    type('!');

    expect(onFollow).not.toHaveBeenCalled();
    expect(box()?.textContent).toBe([row('hi!_'), row()].join('\n'));
  });

  it('sends what was typed, line breaks and all, from the button', async () => {
    const { onFollow } = renderForum();
    type('Hi');
    intoTheBox();
    type('one');
    await press('Enter');
    type('two');
    fireEvent.keyDown(browser(), { key: 'Tab' });

    await press('Enter');

    expect(onFollow).toHaveBeenCalledWith(POST, 'title=Hi&body=one%0Atwo');
    expect(screen.getByText('Posted as neo.')).toBeInTheDocument();
  });

  // A field with no name has nothing to be sent as, a box as much as a one-line field.
  it('leaves a box with no name out of what the form sends', async () => {
    const { onFollow } = renderSite({
      start: FORUM,
      pages: {
        [FORUM]:
          '<body><form action="/post" method="post"><input name="title"><br>' +
          '<textarea rows="2"></textarea><br><input type="submit" value="Post"></form></body>',
        [POST]: '<body><p>Posted as neo.</p></body>',
      },
    });
    type('Hi');
    intoTheBox();
    type('unsent');
    fireEvent.keyDown(browser(), { key: 'Tab' });

    await press('Enter');

    expect(onFollow).toHaveBeenCalledWith(POST, 'title=Hi');
  });

  it('says Enter starts a new line while the reader is in the box', () => {
    renderForum();
    intoTheBox();

    expect(screen.getByText('↑↓ Select ⏎ New line Esc Leave field')).toBeInTheDocument();
  });

  it('says Enter goes back into the box once the reader has left it', () => {
    renderForum();
    intoTheBox();
    fireEvent.keyDown(browser(), { key: 'Escape' });

    expect(screen.getByText('↑↓ Select ⏎ Edit q Quit')).toBeInTheDocument();
  });
});

describe("sending a form's hidden fields", () => {
  const THREAD = 'http://talkit.io/thread?id=12';
  const COMMENT = 'http://talkit.io/comment';

  /** A thread's page as talkit.io serves it: the thread its form comments on is named in a
   *  field the reader never sees. */
  const COMMENT_FORM =
    '<body><p><a href="/threads">Threads</a></p><p>Router for sale</p>' +
    '<form action="/comment" method="post">' +
    '<input type="hidden" name="id" value="12"><textarea name="body" rows="2"></textarea>' +
    '<input type="submit" value="Comment"></form></body>';

  const type = (text: string) => {
    for (const key of text) fireEvent.keyDown(browser(), { key });
  };

  it('sends the hidden field with what was typed, as a browser does', async () => {
    const { onFollow } = renderSite({ start: THREAD, pages: { [THREAD]: COMMENT_FORM } });

    fireEvent.keyDown(browser(), { key: 'ArrowDown' });
    type('hi');
    fireEvent.keyDown(browser(), { key: 'Tab' });
    await press('Enter');

    expect(onFollow).toHaveBeenCalledWith(COMMENT, 'id=12&body=hi');
  });

  it('still shows the hidden field nowhere, and offers it to no one to type into', () => {
    const pages = {
      [HOME]:
        '<body><form action="/find"><input type="hidden" name="token" value="kept-out-of-sight">' +
        '<input name="q"></form></body>',
    };
    renderSite({ pages });

    expect(screen.getAllByRole('textbox')).toHaveLength(1);
    expect(browser().textContent).not.toContain('kept-out-of-sight');
  });

  it('puts the hidden field in the address of a form that gets', async () => {
    const pages = {
      [HOME]:
        '<body><form action="/find"><input type="hidden" name="in" value="docs">' +
        '<input name="q"></form></body>',
    };
    const { onFollow } = renderSite({ pages });

    type('wifi');
    await press('Enter');

    expect(onFollow).toHaveBeenCalledWith('http://192.168.1.5/find?in=docs&q=wifi');
  });

  it('encodes what the hidden field holds, as it encodes what was typed', async () => {
    const pages = {
      [HOME]:
        '<body><form action="/find" method="post">' +
        '<input type="hidden" name="token" value="a b&amp;c=d"><input name="q"></form></body>',
    };
    const { onFollow } = renderSite({ pages });

    type('x');
    await press('Enter');

    expect(onFollow).toHaveBeenCalledWith('http://192.168.1.5/find', 'token=a+b%26c%3Dd&q=x');
  });

  it('sends a hidden field that holds nothing, as an empty value', async () => {
    const pages = {
      [HOME]:
        '<body><form action="/find" method="post"><input type="hidden" name="page">' +
        '<input name="q"></form></body>',
    };
    const { onFollow } = renderSite({ pages });

    type('x');
    await press('Enter');

    expect(onFollow).toHaveBeenCalledWith('http://192.168.1.5/find', 'page=&q=x');
  });

  it("leaves out a hidden field with no name, and another form's hidden fields", async () => {
    const pages = {
      [HOME]:
        '<body><form action="/find" method="post"><input type="hidden" value="nameless">' +
        '<input type="hidden" name="in" value="docs"><input name="q"></form>' +
        '<form action="/other" method="post"><input type="hidden" name="secret" value="theirs">' +
        '<input name="r"></form></body>',
    };
    const { onFollow } = renderSite({ pages });

    type('x');
    await press('Enter');

    expect(onFollow).toHaveBeenCalledWith('http://192.168.1.5/find', 'in=docs&q=x');
  });
});

describe('one request at a time', () => {
  /** A browser whose every follow waits until the test lets it answer. */
  const renderWaiting = () => {
    const answers: (() => void)[] = [];
    const onFollow = vi.fn(
      () =>
        new Promise<FollowOutcome>((resolve) => {
          answers.push(() => resolve({ ok: true }));
        }),
    );
    renderLynx({ content: LINKED_PAGE, url: 'http://192.168.1.5/', onFollow });
    /** Answer every request out, and let the screen take the answers in. */
    const answerAll = async () => {
      answers.forEach((answer) => answer());
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    return { onFollow, answerAll };
  };

  it('sends nothing more while the last request is still waiting for its answer', async () => {
    const { onFollow } = renderWaiting();

    await press('Enter');
    await press('Enter');
    await press('ArrowRight');

    expect(onFollow).toHaveBeenCalledTimes(1);
  });

  it('sends again once the answer has come', async () => {
    const { onFollow, answerAll } = renderWaiting();

    await press('Enter');
    await answerAll();
    await press('Enter');

    expect(onFollow).toHaveBeenCalledTimes(2);
  });

  it('does not go back while a request is waiting', async () => {
    const { onFollow, answerAll } = renderWaiting();
    await press('Enter');
    await answerAll();
    // A page behind to go back to, and a second request out.
    await press('Enter');

    await press('ArrowLeft');

    expect(onFollow).toHaveBeenCalledTimes(2);
  });

  // A slow answer must not read as a dead key, or the reader presses it again.
  it('says a request is out while it waits for its answer', async () => {
    renderWaiting();

    await press('Enter');

    expect(screen.getByText('HTTP request sent; waiting for response.')).toBeInTheDocument();
  });

  it('stops saying so once the answer has come', async () => {
    const { answerAll } = renderWaiting();

    await press('Enter');
    await answerAll();

    expect(screen.queryByText('HTTP request sent; waiting for response.')).not.toBeInTheDocument();
  });

  it('says a request is out while it waits to go back', async () => {
    const { answerAll } = renderWaiting();
    await press('Enter');
    await answerAll();

    await press('ArrowLeft');

    expect(screen.getByText('HTTP request sent; waiting for response.')).toBeInTheDocument();
  });

  // A program reading the page has no eyes for the status line's wording: the
  // browser says it is waiting in the markup too, the way assistive tech is told.
  it('marks itself busy while a request is out, and not once its answer has come', async () => {
    const { answerAll } = renderWaiting();
    expect(browser()).not.toHaveAttribute('aria-busy', 'true');

    await press('Enter');
    expect(browser()).toHaveAttribute('aria-busy', 'true');

    await answerAll();
    expect(browser()).not.toHaveAttribute('aria-busy', 'true');
  });

  it('says nothing about a request before one is sent', () => {
    renderWaiting();

    expect(screen.queryByText('HTTP request sent; waiting for response.')).not.toBeInTheDocument();
  });

  it('still quits while a request is waiting', async () => {
    const onExit = vi.fn();
    renderLynx({
      content: LINKED_PAGE,
      onExit,
      onFollow: () => new Promise<FollowOutcome>(() => undefined),
    });

    await press('Enter');
    fireEvent.keyDown(browser(), { key: 'q' });

    expect(onExit).toHaveBeenCalledTimes(1);
  });
});
