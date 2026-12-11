import { describe, expect, it } from 'vitest';
import { renderPage } from './renderPage.js';
import { pickWebPage } from '../core/generation/pools/webPages.js';
import { MAPIT_PAGES } from '../core/mapit/pages.js';
import { whoisitPages } from '../core/whoisit/pages.js';
import { EMAILIT_FRONT_PAGE } from '../core/emailit/pages.js';
import { TALKIT_FRONT_PAGE } from '../core/talkit/pages.js';
import { ticketPage } from '../core/rideit/pages.js';
import { TOWNS } from '../core/generation/world.js';
import { answerContractors } from '../core/hireme/contractors.js';
import { answerPlayers } from '../core/whoisit/players.js';

/** The page a test renders from, when where it came from does not matter. Links
 *  resolve against it, so it has to be a real address. */
const PAGE_URL = 'http://192.168.1.5/index.html';

/** The rendered lines as the plain text a reader sees, with the segment structure
 *  that carries link targets flattened away. */
const asLines = (html: string): readonly string[] =>
  renderPage({ html, url: PAGE_URL }).map((line) =>
    line.segments.map((segment) => segment.text).join(''),
  );

/** The rendered page as one string, for assertions about what a reader can and
 *  cannot see anywhere on it. */
const asText = (html: string): string => asLines(html).join('\n');

describe('rendering a page as text', () => {
  it('shows a heading and a paragraph as separate lines, with a blank line between them', () => {
    const lines = asLines('<html><body><h1>Welcome</h1><p>Server operational.</p></body></html>');

    expect(lines).toEqual(['Welcome', '', 'Server operational.']);
  });

  it('never shows an HTML comment — the recon that stays source-only', () => {
    const lines = asLines(
      '<html><body><p>visible</p><!-- TODO: remove debug endpoints --></body></html>',
    );

    expect(lines).toEqual(['visible']);
  });

  // Text either side is what makes this a real check: a heading BETWEEN two
  // headings gets its own block whether or not it counts as one, so only text it
  // could have been swallowed into can tell the two apart.
  it.each([1, 2, 3, 4, 5, 6])('breaks the line around an h%i, not just the top level', (level) => {
    const lines = asLines(`<body>before<h${level}>Heading</h${level}>after</body>`);

    expect(lines).toEqual(['before', '', 'Heading', '', 'after']);
  });

  // A terminal has one font size, so a heading can only stand out if the browser
  // knows which lines are headings — the blank lines around one say a block ended,
  // not what kind of block it was.
  it.each([1, 2, 3, 4, 5, 6])('marks an h%i line as a heading and nothing around it', (level) => {
    const lines = renderPage({
      html: `<body>before<h${level}>Heading</h${level}><p>after</p></body>`,
      url: PAGE_URL,
    });

    expect(lines.map((line) => line.heading)).toEqual([false, false, true, false, false]);
  });

  // A search result's title is both: a heading to read and a link to follow.
  it('keeps a link inside a heading followable', () => {
    const [line] = renderPage({
      html: '<body><h2><a href="/beans.html">Bean There</a></h2></body>',
      url: PAGE_URL,
    });

    expect(line).toEqual({
      heading: true,
      alert: false,
      segments: [{ kind: 'link', text: '[1]Bean There', url: 'http://192.168.1.5/beans.html' }],
    });
  });

  it('leaves no gap behind for a heading with nothing in it', () => {
    expect(asLines('<body><p>before</p><h2></h2><p>after</p></body>')).toEqual([
      'before',
      '',
      'after',
    ]);
  });

  it('marks every line of a heading broken with <br> as a heading', () => {
    const lines = renderPage({ html: '<body><h1>one<br>two</h1></body>', url: PAGE_URL });

    expect(lines.map((line) => line.heading)).toEqual([true, true]);
  });

  // A form's refusal has to stand out from the form it sits in, and a terminal has no
  // colour of its own to give it: the browser needs to know which line says what went
  // wrong.
  it('marks a paragraph the page calls an alert, and nothing around it', () => {
    const lines = renderPage({
      html: '<body><p>Handle</p><p role="alert">That handle is taken</p><p>Password</p></body>',
      url: PAGE_URL,
    });

    expect(lines.map((line) => line.alert)).toEqual([false, false, true, false, false]);
  });

  it('hands the browser an alert as its text alone, the marking kept on the line', () => {
    const [line] = renderPage({
      html: '<body><p role="alert">That handle is taken</p></body>',
      url: PAGE_URL,
    });

    expect(line).toEqual({
      heading: false,
      alert: true,
      segments: [{ kind: 'text', text: 'That handle is taken' }],
    });
  });

  it('marks every line of an alert broken with <br> as an alert', () => {
    const lines = renderPage({
      html: '<body><p role="alert">one<br>two</p></body>',
      url: PAGE_URL,
    });

    expect(lines.map((line) => line.alert)).toEqual([true, true]);
  });

  it('leaves no gap behind for an alert with nothing in it', () => {
    expect(asLines('<body><p>before</p><p role="alert"></p><p>after</p></body>')).toEqual([
      'before',
      '',
      'after',
    ]);
  });

  it('marks no line of a paragraph with any other role as an alert', () => {
    const lines = renderPage({ html: '<body><p role="note">aside</p></body>', url: PAGE_URL });

    expect(lines.map((line) => line.alert)).toEqual([false]);
  });

  it('keeps an inline element inside the line it belongs to', () => {
    const lines = asLines('<body><p>Node.js <strong>v18.17.0</strong> is up</p></body>');

    expect(lines).toEqual(['Node.js v18.17.0 is up']);
  });

  // Whitespace either side of an inline element is one gap, not two: the space
  // before the tag and the space inside it are the same word boundary.
  it('collapses a gap that straddles the edge of an inline element', () => {
    expect(asLines('<body><p>Node.js <strong> v18.17.0 </strong> is up</p></body>')).toEqual([
      'Node.js v18.17.0 is up',
    ]);
  });

  it('keeps loose text beside an inline element at the top level of a page', () => {
    expect(asLines('<body>Node.js <strong>v18.17.0</strong> is up</body>')).toEqual([
      'Node.js v18.17.0 is up',
    ]);
  });

  // A break at the start of a block breaks nothing — there is no line above it to
  // separate from, so it must not push the page down by one.
  it('starts a page at its first words even when a break opens the block', () => {
    expect(asLines('<body><p><br>after</p></body>')).toEqual(['after']);
  });

  it('shows an inline element inside a list item as part of the item, not as a list', () => {
    expect(asLines('<body><ul><li>alpha <strong>bold</strong></li></ul></body>')).toEqual([
      '  * alpha bold',
    ]);
  });

  it('shows text a page left loose between its blocks', () => {
    const lines = asLines('<body>bare words<p>in a block</p>more bare words</body>');

    expect(lines).toEqual(['bare words', '', 'in a block', '', 'more bare words']);
  });

  it('reads through a wrapper to the blocks inside it', () => {
    const lines = asLines('<body><div><h1>Title</h1><p>body text</p></div></body>');

    expect(lines).toEqual(['Title', '', 'body text']);
  });

  it('reads through a form to the blocks inside it, as a browser lays one out', () => {
    const lines = asLines(
      '<body><form><p>Title<br><input name="title"></p><p>Body</p></form><p>after</p></body>',
    );

    expect(lines).toEqual(['Title', '[]', '', 'Body', '', 'after']);
  });

  it('lines a wrapped item up under its own text, not under its marker', () => {
    const lines = asLines('<body><ul><li>first part<br>second part</li></ul></body>');

    expect(lines).toEqual(['  * first part', '    second part']);
  });

  it('never shows what a script or a stylesheet contains', () => {
    const text = asText(
      '<html><body><script>var secret = 1;</script><style>body { color: red }</style><p>visible</p></body></html>',
    );

    expect(text).toBe('visible');
  });

  it('marks unordered items and numbers ordered ones, each on its own line', () => {
    const unordered = asLines('<body><ul><li>alpha</li><li>beta</li></ul></body>');
    const ordered = asLines('<body><ol><li>first</li><li>second</li></ol></body>');

    expect(unordered).toEqual(['  * alpha', '  * beta']);
    expect(ordered).toEqual(['  1. first', '  2. second']);
  });

  it('restarts numbering for a nested list and indents it under its parent item', () => {
    const lines = asLines(
      '<body><ol><li>outer<ol><li>inner</li><li>also inner</li></ol></li><li>second outer</li></ol></body>',
    );

    expect(lines).toEqual([
      '  1. outer',
      '    1. inner',
      '    2. also inner',
      '  2. second outer',
    ]);
  });

  it('breaks a line where the markup says to, and not where the source merely wraps', () => {
    // The source newline and indent inside the paragraph are formatting, not content:
    // collapsing them is what stops a hand-written page rendering as ragged fragments.
    // The third paragraph is the one that matters: with nothing but the newline
    // between the words, a break that vanishes instead of becoming a space fuses
    // them into one.
    const lines = asLines(
      '<body><p>one<br>two</p><p>\n  spread\n  over lines\n</p><p>alpha\nbeta</p></body>',
    );

    expect(lines).toEqual(['one', 'two', '', 'spread over lines', '', 'alpha beta']);
  });

  it('shows the character an entity stands for, not the entity', () => {
    expect(asText('<body><p>Workers: 4&nbsp;/&nbsp;4 &amp; rising &lt;fast&gt;</p></body>')).toBe(
      'Workers: 4 / 4 & rising <fast>',
    );
  });

  it('reads a page the generator actually serves, keeping its recon and dropping its comment', () => {
    const html = pickWebPage({
      role: undefined,
      seed: 'a-seed',
      hostname: 'db-01',
      program: 'nginx',
    });
    // Guards the claim below: a page with no comment would pass it vacuously.
    expect(html).toContain('<!--');

    const text = asText(html);

    expect(text).toContain('db-01');
    expect(text).not.toContain('<!--');
    expect(text).not.toContain('-->');
    expect(text).not.toContain('<');
  });

  it('renders nothing at all for a page with no readable content', () => {
    expect(asLines('<html><head><title>unseen</title></head><body></body></html>')).toEqual([]);
  });
});

describe('the links a page offers', () => {
  /** Every link on the page, in the order a reader meets them. */
  const linksOn = (html: string, url: string = PAGE_URL) =>
    renderPage({ html, url }).flatMap((line) =>
      line.segments.filter((segment) => segment.kind === 'link'),
    );

  it('numbers a link and remembers where it goes', () => {
    expect(linksOn('<body><p><a href="/notes.html">the notes</a></p></body>')).toEqual([
      { kind: 'link', text: '[1]the notes', url: 'http://192.168.1.5/notes.html' },
    ]);
  });

  it('numbers links in the order they appear, across the blocks they sit in', () => {
    const links = linksOn(
      '<body><p><a href="/a.html">first</a></p><ul><li><a href="/b.html">second</a></li></ul><p><a href="/c.html">third</a></p></body>',
    );

    expect(links.map((link) => link.text)).toEqual(['[1]first', '[2]second', '[3]third']);
  });

  it('keeps a link in the line it belongs to, with the words either side of it', () => {
    const [line] = renderPage({
      html: '<body><p>See <a href="/notes.html">the notes</a> for more.</p></body>',
      url: PAGE_URL,
    });

    expect(line?.segments).toEqual([
      { kind: 'text', text: 'See ' },
      { kind: 'link', text: '[1]the notes', url: 'http://192.168.1.5/notes.html' },
      { kind: 'text', text: ' for more.' },
    ]);
  });

  it('resolves a relative link against the page it is written on', () => {
    const links = linksOn(
      '<body><p><a href="next.html">onward</a></p></body>',
      'http://192.168.1.5/docs/intro.html',
    );

    expect(links).toEqual([
      { kind: 'link', text: '[1]onward', url: 'http://192.168.1.5/docs/next.html' },
    ]);
  });

  // Numbering something the browser cannot fetch would be the same broken promise
  // the generated pages just had taken out of them.
  it('shows an href it cannot follow as ordinary text, and does not number it', () => {
    const html = '<body><p><a href="mailto:root@box">contact</a> <a href="/ok.html">ok</a></p></body>';

    expect(linksOn(html).map((link) => link.text)).toEqual(['[1]ok']);
    expect(asLines(html)).toEqual(['contact [1]ok']);
  });

  it('still numbers a link whose text is empty, so a reader can reach it', () => {
    expect(linksOn('<body><p><a href="/hidden.html"></a></p></body>')).toEqual([
      { kind: 'link', text: '[1]', url: 'http://192.168.1.5/hidden.html' },
    ]);
  });

  it('offers no links for a page that has none', () => {
    expect(linksOn('<body><p>nothing to click</p></body>')).toEqual([]);
  });

  // One link, however many elements its text was written across — otherwise
  // selecting it would highlight only the fragment the markup happened to end on.
  it('reads a link written across several elements as one run of text', () => {
    expect(
      linksOn('<body><p><a href="/notes.html">the <strong>important</strong> notes</a></p></body>'),
    ).toEqual([
      { kind: 'link', text: '[1]the important notes', url: 'http://192.168.1.5/notes.html' },
    ]);
  });

  // A page written across indented lines puts whitespace inside the anchor. The
  // highlight should cover what the link SAYS, not the author's formatting.
  it('tightens a link text to what it says, ignoring the markup around it', () => {
    expect(linksOn('<body><p><a href="/notes.html">\n  the   notes\n  </a></p></body>')).toEqual([
      { kind: 'link', text: '[1]the notes', url: 'http://192.168.1.5/notes.html' },
    ]);
  });

  // An anchor with nowhere to go is writing. Numbering it would promise a reader a
  // destination that was never named.
  it('shows an anchor with no destination at all as ordinary text', () => {
    const html = '<body><p><a>go nowhere</a> <a href="/ok.html">ok</a></p></body>';

    expect(linksOn(html).map((link) => link.text)).toEqual(['[1]ok']);
    expect(asLines(html)).toEqual(['go nowhere [1]ok']);
  });
});

describe('a table on a page', () => {
  it('shows one line per row, each column padded to its widest cell with two spaces between', () => {
    const html =
      '<body><table>' +
      '<tr><th>Item</th><th>Price</th><th>Size</th></tr>' +
      '<tr><td>Flat white</td><td>3</td><td>small</td></tr>' +
      '<tr><td>Tea</td><td>12</td><td>large</td></tr>' +
      '</table></body>';

    expect(asLines(html)).toEqual([
      'Item        Price  Size',
      'Flat white  3      small',
      'Tea         12     large',
    ]);
  });

  it('sets a table apart from the text around it, as a block', () => {
    const html = '<body><p>before</p><table><tr><td>a</td><td>b</td></tr></table>after</body>';

    expect(asLines(html)).toEqual(['before', '', 'a  b', '', 'after']);
  });

  it('reads through thead, tbody and tfoot to the rows inside them, in order', () => {
    const html =
      '<body><table><thead><tr><th>Day</th><th>Open</th></tr></thead>' +
      '<tbody><tr><td>Mon</td><td>8-18</td></tr></tbody>' +
      '<tfoot><tr><td>Sun</td><td>closed</td></tr></tfoot></table></body>';

    expect(asLines(html)).toEqual(['Day  Open', 'Mon  8-18', 'Sun  closed']);
  });

  it('shows a caption on its own line above the rows', () => {
    const html =
      '<body><table><caption>Opening hours</caption><tr><td>Mon</td><td>8-18</td></tr></table></body>';

    expect(asLines(html)).toEqual(['Opening hours', 'Mon  8-18']);
  });

  it('leaves a short row short, without failing on the cells it lacks', () => {
    const html =
      '<body><table><tr><td>one</td><td>two</td><td>three</td></tr><tr><td>alone</td></tr></table></body>';

    expect(asLines(html)).toEqual(['one    two  three', 'alone']);
  });

  it('collapses the whitespace inside a cell and keeps a break in it on the same row', () => {
    const html = '<body><table><tr><td>  two\n  words </td><td>a<br>b</td></tr></table></body>';

    expect(asLines(html)).toEqual(['two words  a b']);
  });

  it('closes up two breaks in a row inside a cell to a single space', () => {
    expect(asLines('<body><table><tr><td>a<br><br>b</td><td>c</td></tr></table></body>')).toEqual([
      'a b  c',
    ]);
  });

  it('leaves no padding after a row whose last cells are empty', () => {
    const html =
      '<body><table><tr><td>a</td><td></td></tr><tr><td>bb</td><td>c</td></tr></table></body>';

    expect(asLines(html)).toEqual(['a', 'bb  c']);
  });

  it('hands the browser a row as plain text runs and the links inside it, nothing else', () => {
    const html =
      '<body><table><tr><td>Menu</td><td><a href="/menu.html">see</a></td></tr>' +
      '<tr><td>Opening</td><td>8-18</td></tr></table></body>';

    expect(renderPage({ html, url: PAGE_URL })).toEqual([
      {
        heading: false,
        alert: false,
        segments: [
          { kind: 'text', text: 'Menu' },
          { kind: 'text', text: '     ' },
          { kind: 'link', text: '[1]see', url: 'http://192.168.1.5/menu.html' },
        ],
      },
      {
        heading: false,
        alert: false,
        segments: [
          { kind: 'text', text: 'Opening' },
          { kind: 'text', text: '  ' },
          { kind: 'text', text: '8-18' },
        ],
      },
    ]);
  });

  it('shows a table inside a wrapper the same way', () => {
    const html = '<body><div><table><tr><td>a</td><td>b</td></tr></table></div></body>';

    expect(asLines(html)).toEqual(['a  b']);
  });

  it('shows a table inside a list item under the item, at its indent', () => {
    const html =
      '<body><ul><li>Rota<table><tr><td>Mon</td><td>Ana</td></tr><tr><td>Tuesday</td><td>Joe</td></tr></table></li></ul></body>';

    expect(asLines(html)).toEqual(['  * Rota', '    Mon      Ana', '    Tuesday  Joe']);
  });

  it('keeps two tables in two list items on their own grids', () => {
    const html =
      '<body><ul><li>A<table><tr><td>a-long-cell</td><td>x</td></tr></table></li>' +
      '<li>B<table><tr><td>b</td><td>y</td></tr></table></li></ul></body>';

    expect(asLines(html)).toEqual(['  * A', '    a-long-cell  x', '  * B', '    b  y']);
  });

  it('numbers the links in its cells row by row, and pads each column to the numbered text', () => {
    const html =
      '<body><table>' +
      '<tr><td><a href="/menu.html">Menu</a></td><td>food</td></tr>' +
      '<tr><td>Hours</td><td><a href="/hours.html">when</a></td></tr>' +
      '</table></body>';
    const lines = renderPage({ html, url: PAGE_URL });

    expect(asLines(html)).toEqual(['[1]Menu  food', 'Hours    [2]when']);
    expect(
      lines.flatMap((line) => line.segments).filter((segment) => segment.kind === 'link'),
    ).toEqual([
      { kind: 'link', text: '[1]Menu', url: 'http://192.168.1.5/menu.html' },
      { kind: 'link', text: '[2]when', url: 'http://192.168.1.5/hours.html' },
    ]);
  });

  it('aligns each table on its own widths, not on another table on the same page', () => {
    const html =
      '<body><table><tr><td>a-very-long-cell</td><td>x</td></tr></table>' +
      '<table><tr><td>b</td><td>y</td></tr></table></body>';

    expect(asLines(html)).toEqual(['a-very-long-cell  x', '', 'b  y']);
  });
});

describe('preformatted text on a page', () => {
  it('keeps its own line breaks and runs of spaces exactly', () => {
    const html = '<body><pre>$ ssh admin@files\nPORT   STATE\n22     open</pre></body>';

    expect(asLines(html)).toEqual(['$ ssh admin@files', 'PORT   STATE', '22     open']);
  });

  it('keeps a blank line inside the block, but drops blank lines at its edges', () => {
    const html = '<body><p>before</p><pre>\n\nfirst\n\nsecond\n\n</pre><p>after</p></body>';

    expect(asLines(html)).toEqual(['before', '', 'first', '', 'second', '', 'after']);
  });

  it('drops an edge line that holds only spaces, as it drops an empty one', () => {
    expect(asLines('<body><pre>   \nfirst\n  \t\n</pre></body>')).toEqual(['first']);
  });

  it('keeps a link whose text is empty, even when it is all the block holds', () => {
    expect(asLines('<body><pre><a href="/x.html"></a></pre></body>')).toEqual(['[1]']);
  });

  it('keeps two blank lines in a row inside the block, as written', () => {
    expect(asLines('<body><pre>a\n\n\nb</pre></body>')).toEqual(['a', '', '', 'b']);
  });

  it('keeps the indentation a line opens with', () => {
    expect(asLines('<body><pre>{\n  "status": "ok"\n}</pre></body>')).toEqual([
      '{',
      '  "status": "ok"',
      '}',
    ]);
  });

  it('numbers a link inside it and keeps the text around the link as written', () => {
    const html = '<body><pre>see  <a href="/old/">old/</a>   2026-07-01</pre></body>';
    const lines = renderPage({ html, url: PAGE_URL });

    expect(asLines(html)).toEqual(['see  [1]old/   2026-07-01']);
    expect(
      lines.flatMap((line) => line.segments).filter((segment) => segment.kind === 'link'),
    ).toEqual([
      { kind: 'link', text: '[1]old/', url: 'http://192.168.1.5/old/' },
    ]);
  });

  it('still hides what a script inside it contains, and shows an entity as its character', () => {
    expect(asLines('<body><pre>a &lt; b<script>x()</script></pre></body>')).toEqual(['a < b']);
  });

  it('breaks the line where a br sits inside it', () => {
    expect(asLines('<body><pre>one<br>two</pre></body>')).toEqual(['one', 'two']);
  });

  it('shows a block inside a list item under the item, at its indent', () => {
    expect(asLines('<body><ul><li>Run:<pre>make\n  install</pre></li></ul></body>')).toEqual([
      '  * Run:',
      '    make',
      '      install',
    ]);
  });
});

describe('a form on a page', () => {
  it('shows a text field as a box a reader can see is there', () => {
    const lines = asLines(
      '<body><form action="/" method="GET"><input type="text" name="q" placeholder="Search the public web"><button type="submit">Search</button></form></body>',
    );

    expect(lines.join('\n')).toContain('[Search the public web]');
    expect(lines.join('\n')).toContain('[ Search ]');
  });

  it('shows what a field already holds in place of what it suggests', () => {
    expect(asText('<body><input type="text" name="q" value="coffee" placeholder="Search"></body>'))
      .toContain('[coffee]');
  });

  it('shows an empty field with nothing in it rather than an empty line', () => {
    expect(asText('<body><input type="text" name="q"></body>')).toContain('[');
  });

  it('never shows what a password field holds', () => {
    const rendered = asText('<body><input type="password" name="pw" value="hunter2"></body>');

    expect(rendered).not.toContain('hunter2');
  });

  it('shows a hidden field not at all, as a browser does', () => {
    expect(asText('<body><input type="hidden" name="token" value="secret"><p>after</p></body>'))
      .toBe('after');
  });

  it('keeps the form on the page it is written on, above what follows it', () => {
    const lines = asLines('<body><form><input type="text" name="q"></form><p>results</p></body>');

    expect(lines[lines.length - 1]).toBe('results');
  });
});

describe('a form a reader can fill in', () => {
  /** What a reader can select on the page, in the order they meet it: links, fields
   *  and the buttons that send a form. */
  const selectablesOn = (html: string, url: string = PAGE_URL) =>
    renderPage({ html, url }).flatMap((line) =>
      line.segments.filter((segment) => segment.kind !== 'text'),
    );

  const FINDIT_FORM =
    '<body><form action="/" method="GET"><input type="text" name="q" value="coffee" placeholder="Search the public web"><button type="submit">Search</button></form></body>';

  it('offers a field to type into, knowing its name, what it holds and where its form sends it', () => {
    const form = { id: 0, action: 'http://findit.io/', method: 'get', hidden: [] };

    expect(selectablesOn(FINDIT_FORM, 'http://findit.io/?q=coffee')).toEqual([
      {
        kind: 'field',
        text: '[coffee]',
        name: 'q',
        value: 'coffee',
        placeholder: 'Search the public web',
        masked: false,
        form,
      },
      { kind: 'submit', text: '[ Search ]', form },
    ]);
  });

  it('sends a form with no action back to the page it sits on', () => {
    const [field] = selectablesOn('<body><form><input name="q"></form></body>');

    expect(field).toMatchObject({ kind: 'field', form: { action: PAGE_URL } });
  });

  it('resolves an action against the page, the way a link is resolved', () => {
    const [field] = selectablesOn(
      '<body><form action="search.html"><input name="q"></form></body>',
      'http://192.168.1.5/docs/index.html',
    );

    expect(field).toMatchObject({ form: { action: 'http://192.168.1.5/docs/search.html' } });
  });

  // An action this browser cannot fetch is a form that sends nowhere — the same rule
  // that makes a `mailto:` anchor writing rather than a link.
  it('knows a form whose action goes nowhere it can fetch cannot be sent', () => {
    const [field] = selectablesOn(
      '<body><form action="mailto:root@db-01"><input name="q"></form></body>',
    );

    expect(field).toMatchObject({ kind: 'field', form: null });
  });

  it.each([
    ['GET', 'get'],
    ['get', 'get'],
    ['POST', 'post'],
    ['Post', 'post'],
  ])('reads method="%s" as %s', (written, method) => {
    const [field] = selectablesOn(
      `<body><form action="/" method="${written}"><input name="q"></form></body>`,
    );

    expect(field).toMatchObject({ form: { method } });
  });

  it('takes a form that names no method as a GET, as a browser does', () => {
    const [field] = selectablesOn('<body><form action="/"><input name="q"></form></body>');

    expect(field).toMatchObject({ form: { method: 'get' } });
  });

  it('keeps two forms on one page apart', () => {
    const [first, second] = selectablesOn(
      '<body><form action="/a"><input name="q"></form><form action="/b"><input name="q"></form></body>',
    );

    expect(first).toMatchObject({ form: { id: 0, action: 'http://192.168.1.5/a' } });
    expect(second).toMatchObject({ form: { id: 1, action: 'http://192.168.1.5/b' } });
  });

  it('knows a field outside any form has nowhere to be sent', () => {
    expect(selectablesOn('<body><input name="q"></body>')).toEqual([
      {
        kind: 'field',
        text: '[]',
        name: 'q',
        value: '',
        placeholder: '',
        masked: false,
        form: null,
      },
    ]);
  });

  it('offers a submit written as an input exactly as one written as a button', () => {
    expect(
      selectablesOn('<body><form action="/"><input type="submit" value="Go"></form></body>'),
    ).toEqual([
      {
        kind: 'submit',
        text: '[ Go ]',
        form: { id: 0, action: 'http://192.168.1.5/', method: 'get', hidden: [] },
      },
    ]);
  });

  // `type="button"` is the one button that sends nothing: it is drawn, and there is
  // nothing to press.
  it('draws a button that sends nothing, and offers nothing to press', () => {
    const html = '<body><form action="/"><button type="button">Toggle</button></form></body>';

    expect(selectablesOn(html)).toEqual([]);
    expect(asText(html)).toBe('[ Toggle ]');
  });

  it('offers no hidden field to type into', () => {
    expect(
      selectablesOn(
        '<body><form action="/"><input type="hidden" name="pw" value="x"></form></body>',
      ),
    ).toEqual([]);
  });

  it('offers a password field to type into, masked as one star for each character it holds', () => {
    expect(
      selectablesOn(
        '<body><form action="/" method="post"><input type="password" name="pw" value="hunter2"></form></body>',
      ),
    ).toEqual([
      {
        kind: 'field',
        text: '[*******]',
        name: 'pw',
        value: 'hunter2',
        placeholder: '',
        masked: true,
        form: { id: 0, action: 'http://192.168.1.5/', method: 'post', hidden: [] },
      },
    ]);
  });

  it('numbers the links after a form from one, since a field is not a link', () => {
    const links = selectablesOn(
      '<body><form action="/"><input name="q"><button>Search</button></form><p><a href="/a.html">first</a></p></body>',
    ).filter((segment) => segment.kind === 'link');

    expect(links.map((link) => link.text)).toEqual(['[1]first']);
  });
});

describe('what a form offers, at its edges', () => {
  const selectablesOn = (html: string) =>
    renderPage({ html, url: PAGE_URL }).flatMap((line) =>
      line.segments.filter((segment) => segment.kind !== 'text'),
    );

  // An action of nothing but spaces names no address, so the form goes where one with
  // no action at all goes: back to its own page.
  it('sends a form whose action is only spaces back to the page it sits on', () => {
    const [field] = selectablesOn('<body><form action="   "><input name="q"></form></body>');

    expect(field).toMatchObject({ form: { action: PAGE_URL } });
  });

  // A fragment names a place on the page, not another address, so a browser sends the
  // form to the page itself.
  it.each(['#', '#login'])('sends a form whose action is "%s" to the page it sits on', (action) => {
    const [field] = selectablesOn(`<body><form action="${action}"><input name="q"></form></body>`);

    expect(field).toMatchObject({ form: { action: PAGE_URL } });
  });

  it('draws an input button, and offers nothing to press', () => {
    const html = '<body><form action="/"><input type="button" value="Toggle"></form></body>';

    expect(selectablesOn(html)).toEqual([]);
    expect(asText(html)).toBe('[ Toggle ]');
  });

  it('draws a password field as a star for each character, never the characters', () => {
    expect(asText('<body><input type="password" name="pw" value="hunter2"></body>')).toBe(
      '[*******]',
    );
  });

  it('draws an empty password field as an empty box', () => {
    expect(asText('<body><input type="password" name="pw"></body>')).toBe('[]');
  });

  it('offers a button with no type as something that sends its form', () => {
    expect(selectablesOn('<body><form action="/"><button>Go</button></form></body>')).toEqual([
      {
        kind: 'submit',
        text: '[ Go ]',
        form: { id: 0, action: 'http://192.168.1.5/', method: 'get', hidden: [] },
      },
    ]);
  });

  it('labels a button with all of its words, however they are marked up', () => {
    expect(asText('<body><button type="button">Search <b>now</b></button></body>')).toBe(
      '[ Search now ]',
    );
  });
});

describe('a box several lines tall, on a form', () => {
  const selectablesOn = (html: string) =>
    renderPage({ html, url: PAGE_URL }).flatMap((line) =>
      line.segments.filter((segment) => segment.kind !== 'text'),
    );

  /** One row of the box as a reader sees it: 40 columns between its brackets. */
  const row = (written: string = '') => `[${written.padEnd(40)}]`;

  it('offers a box to type into, knowing its name, how many rows it has and where its form sends it', () => {
    expect(
      selectablesOn(
        '<body><form action="/post" method="post"><textarea name="body" rows="2"></textarea></form></body>',
      ),
    ).toEqual([
      {
        kind: 'field',
        text: [row(), row()].join('\n'),
        name: 'body',
        value: '',
        placeholder: '',
        masked: false,
        rows: 2,
        form: { id: 0, action: 'http://192.168.1.5/post', method: 'post', hidden: [] },
      },
    ]);
  });

  it.each([
    ['', 4],
    [' rows="1"', 1],
    [' rows="12"', 12],
    [' rows="13"', 12],
    [' rows="0"', 4],
    [' rows="-3"', 4],
    [' rows="two"', 4],
  ])('draws a box written with%s as %i rows', (attribute, rows) => {
    const [box] = selectablesOn(`<body><textarea name="body"${attribute}></textarea></body>`);

    expect(box).toMatchObject({ rows, text: Array.from({ length: rows }, () => row()).join('\n') });
  });

  it('holds what the page wrote inside it, a row for each line', () => {
    const [box] = selectablesOn('<body><textarea name="body" rows="3">one\ntwo</textarea></body>');

    expect(box).toMatchObject({
      value: 'one\ntwo',
      text: [row('one'), row('two'), row()].join('\n'),
    });
  });

  it('keeps a blank line between two as an empty row', () => {
    const [box] = selectablesOn('<body><textarea name="body" rows="1">one\n\ntwo</textarea></body>');

    expect(box).toMatchObject({ text: [row('one'), row(), row('two')].join('\n') });
  });

  it('decodes what the page wrote inside it, and draws none of it as markup', () => {
    const [box] = selectablesOn(
      '<body><textarea name="body" rows="1">&lt;b&gt;hi&lt;/b&gt; <i>x</i></textarea></body>',
    );

    expect(box).toMatchObject({ value: '<b>hi</b> <i>x</i>', text: row('<b>hi</b> <i>x</i>') });
  });

  it('keeps the spacing of what it holds, as a reader typed it', () => {
    const [box] = selectablesOn('<body><textarea name="body" rows="1">a   b</textarea></body>');

    expect(box).toMatchObject({ text: row('a   b') });
  });

  it('grows past its rows to show every line it holds', () => {
    const [box] = selectablesOn('<body><textarea name="body" rows="1">one\ntwo</textarea></body>');

    expect(box).toMatchObject({ text: [row('one'), row('two')].join('\n') });
  });

  it('carries a line longer than the box on to the next row', () => {
    const long = 'x'.repeat(41);
    const [box] = selectablesOn(`<body><textarea name="body" rows="1">${long}</textarea></body>`);

    expect(box).toMatchObject({ text: [row('x'.repeat(40)), row('x')].join('\n') });
  });

  it('fills a line exactly as wide as the box, and starts no row after it', () => {
    const full = 'x'.repeat(40);
    const [box] = selectablesOn(`<body><textarea name="body" rows="1">${full}</textarea></body>`);

    expect(box).toMatchObject({ text: row(full) });
  });

  it('shows what it suggests while it is empty', () => {
    const [box] = selectablesOn(
      '<body><textarea name="body" rows="2" placeholder="Say something"></textarea></body>',
    );

    expect(box).toMatchObject({
      placeholder: 'Say something',
      text: [row('Say something'), row()].join('\n'),
    });
  });

  it('draws on the page as rows of its own', () => {
    expect(
      asLines('<body><p>Body<br><textarea name="body" rows="2">hi</textarea></p></body>'),
    ).toEqual(['Body', [row('hi'), row()].join('\n')]);
  });
});

describe("emailit.io's front page, as a reader of it sees it", () => {
  it('offers a handle to type, a password to type unseen and a button, all sent to /signup', () => {
    const form = { id: 0, action: 'http://emailit.io/signup', method: 'post', hidden: [] };
    const selectables = renderPage({ html: EMAILIT_FRONT_PAGE, url: 'http://emailit.io/' }).flatMap(
      (line) => line.segments.filter((segment) => segment.kind !== 'text'),
    );

    expect(selectables).toEqual([
      expect.objectContaining({ kind: 'field', name: 'handle', masked: false, form }),
      expect.objectContaining({ kind: 'field', name: 'password', masked: true, form }),
      { kind: 'submit', text: '[ Sign up ]', form },
    ]);
  });
});

describe("talkit.io's front page, as a reader of it sees it", () => {
  it('offers a title to type, a box four rows tall for the post and a button, all sent to /post', () => {
    const form = { id: 0, action: 'http://talkit.io/post', method: 'post', hidden: [] };
    const selectables = renderPage({ html: TALKIT_FRONT_PAGE, url: 'http://talkit.io/' }).flatMap(
      (line) => line.segments.filter((segment) => segment.kind !== 'text'),
    );

    expect(selectables).toEqual([
      expect.objectContaining({ kind: 'link', url: 'http://talkit.io/threads' }),
      expect.objectContaining({ kind: 'link', url: 'http://talkit.io/threads' }),
      expect.objectContaining({ kind: 'field', name: 'title', form }),
      expect.objectContaining({ kind: 'field', name: 'body', rows: 4, form }),
      { kind: 'submit', text: '[ Post ]', form },
    ]);
  });

  it('gives the title, the post and the button each a line of their own', () => {
    const lines = asLines(TALKIT_FRONT_PAGE);
    const box = Array.from({ length: 4 }, () => `[${' '.repeat(40)}]`).join('\n');

    expect(lines.slice(lines.indexOf('Start a thread'))).toEqual([
      'Start a thread',
      '',
      'Title',
      '[]',
      '',
      'Post',
      box,
      '',
      '[ Post ]',
    ]);
  });
});

describe("mapit.io's front page, as a reader of it sees it", () => {
  const FRONT_PAGE = MAPIT_PAGES['index.html'] ?? '';

  const drawing = new DOMParser().parseFromString(FRONT_PAGE, 'text/html').querySelector('pre');

  const drawn = (): readonly string[] =>
    (drawing?.textContent ?? '').split('\n').filter((line) => line.trim() !== '');

  it('shows the drawing line for line as it was drawn', () => {
    const lines = asLines(FRONT_PAGE);
    const top = lines.indexOf(drawn()[0] ?? '');

    expect(drawn().length).toBeGreaterThan(1);
    expect(top).toBeGreaterThanOrEqual(0);
    expect(lines.slice(top, top + drawn().length)).toEqual(drawn());
  });

  it('runs no line past 78 columns', () => {
    const lines = asLines(FRONT_PAGE);

    expect(lines.length).toBeGreaterThan(drawn().length);
    expect(lines.filter((line) => line.length > 78)).toEqual([]);
  });
});

describe("a town's page on mapit.io, as a reader of it sees it", () => {
  it("shows the plan as it was drawn, then opens each row with its link's number, which is its marker's, and the way back last", () => {
    expect(asLines(MAPIT_PAGES['millbrook.html'] ?? '')).toEqual([
      'Millbrook',
      '',
      'A village in Harrow Valley. 11 places.',
      '',
      '+----------------------------------------------------------------------------+',
      '|                             M I L L B R O O K                              |',
      '|                                   |           |                            |',
      '|       7           3               |    4  8   |                9           |',
      '|                                   |           |                            |',
      '|-----------------------------------+-----------+----------------------------|',
      '|                                   |           |                            |',
      '|             1  2  6               |           | 5     11                   |',
      '|                                   |           |                            |',
      '|                                   |           |                      10    |',
      '|                                   |           |                            |',
      '|                                   |           |                            |',
      '+----------------------------------------------------------------------------+',
      '',
      '[1]Millbrook Town Council       government  millbrook.gov',
      '[2]Millbrook Police Department  government  millbrookpd.gov',
      '[3]Millbrook Public Library     public      millbrooklibrary.org',
      "[4]Yates' Café                  cafe        yatescafe.com",
      '[5]Silverbirch Coffee           coffee-bar  silverbirchcoffee.com',
      "[6]Warrington's Bakery          bakery      warringtonsbakery.com",
      '[7]Broad Street Haulage         logistics   broadstreethaulage.com',
      '[8]Millbrook Cottage Hospital   hospital    millbrookhospital.org',
      '[9]Gateway Dental               dentist     gatewaydental.com',
      '[10]The Slaughtered Lamb        cafe        slaughteredlamb.com',
      '[11]The Local Shop              retail      localshopforlocalpeople.com',
      '',
      '[12]Harrow Valley',
    ]);
  });

  it('shows a name with an ampersand in it as the place writes it', () => {
    const rows = asLines(MAPIT_PAGES['ridgemont.html'] ?? '');

    expect(rows.filter((row) => row.includes('Brew & Code'))).toHaveLength(1);
  });
});

describe('every page of whoisit.io, as a reader of it sees it', () => {
  it('runs no line past 80 columns, link numbers included, so none wraps in a terminal', () => {
    const pages = Object.entries(whoisitPages());
    const tooWide = pages.flatMap(([name, html]) =>
      asLines(html)
        .filter((line) => line.length > 80)
        .map((line) => `${name}: ${line}`),
    );

    expect(pages.length).toBeGreaterThan(300);
    expect(tooWide).toEqual([]);
  });
});

describe("whoisit.io's roll of players, as a reader of it sees it", () => {
  it('runs no line past 80 columns, even for the longest handle in the longest-named town', async () => {
    const key = 'c3'.repeat(32);
    const longestTown = TOWNS.reduce((longest, town) =>
      town.name.length > longest.name.length ? town : longest,
    );
    const page = await answerPlayers(() =>
      Promise.resolve({
        data: {
          // A handle is at most 24 characters, as emailit's sign-up allows.
          accounts: [{ handle: 'x'.repeat(24), signed_up_by: key }],
          locations: [{ owner_key: key, town: longestTown.name }],
        },
        error: null,
      }),
    );
    if (page === null) throw new Error('the roll was not answered');

    expect(asLines(page)).toContain(`${'x'.repeat(24)}@emailit.io  ${longestTown.name}`);
    expect(asLines(page).filter((line) => line.length > 80)).toEqual([]);
  });

  it('closes the roll before the way back to the front page', async () => {
    const key = 'c3'.repeat(32);
    const page = await answerPlayers(() =>
      Promise.resolve({
        data: { accounts: [{ handle: 'neo', signed_up_by: key }], locations: [] },
        error: null,
      }),
    );
    if (page === null) throw new Error('the roll was not answered');

    const lines = asLines(page);

    expect(lines.findIndex((line) => line.startsWith('neo@emailit.io'))).toBeLessThan(
      lines.indexOf('[1]whoisit.io'),
    );
  });
});

describe('every page of mapit.io, as a reader of it sees it', () => {
  it('runs no line past 80 columns, link numbers included, so none wraps in a terminal', () => {
    const pages = Object.entries(MAPIT_PAGES);
    const tooWide = pages.flatMap(([name, html]) =>
      asLines(html)
        .filter((line) => line.length > 80)
        .map((line) => `${name}: ${line}`),
    );

    expect(pages.length).toBeGreaterThan(1);
    expect(tooWide).toEqual([]);
  });

  it("opens each town's row on the front page with the number that follows it", () => {
    const rows = asLines(MAPIT_PAGES['index.html'] ?? '');

    expect(rows).toContain('[1]Ridgemont    city     102 places');
    expect(rows).toContain('[6]Millbrook    village  11 places');
  });
});

describe("rideit.io's ticket page, as a reader of it sees it", () => {
  const TICKET_PAGE = ticketPage({
    town: TOWNS[0]!.name,
    address: 'jsc0612820023d341ff3ace924e0e4cafda09b51a98',
    paid: 0,
  });
  const longest = Math.max(...TOWNS.map((town) => town.name.length));

  it('lists every town as a bullet, one under the next, its button lined up with the others', () => {
    const lines = asLines(TICKET_PAGE);
    const first = lines.findIndex((line) => line.startsWith(`* ${TOWNS[0]!.name}`));

    expect(lines.slice(first, first + TOWNS.length)).toEqual(
      TOWNS.map((town) => `* ${town.name.padEnd(longest)}  [ Board ]`),
    );
  });

  it('boards each button for its own town, posted to /board', () => {
    const buttons = renderPage({ html: TICKET_PAGE, url: 'http://rideit.io/ticket' }).flatMap(
      (line) => line.segments.filter((segment) => segment.kind === 'submit'),
    );

    expect(buttons).toEqual(
      TOWNS.map((town, index) => ({
        kind: 'submit',
        text: '[ Board ]',
        form: {
          id: index,
          action: 'http://rideit.io/board',
          method: 'post',
          hidden: [{ name: 'town', value: town.name }],
        },
      })),
    );
  });
});

describe("hireme.io's roll of contractors, as a reader of it sees it", () => {
  it('shows each contractor after its position, with no bullet in front of the number', async () => {
    const page = await answerContractors(() =>
      Promise.resolve({
        data: [
          { handle: 'trinity', completed: 12, dropped: 1 },
          { handle: 'neo', completed: 5, dropped: 0 },
        ],
        error: null,
      }),
    );
    if (page === null) throw new Error('the roll was not answered');

    const lines = asLines(page);

    expect(lines).toContain('1. trinity@emailit.io · trusted · 12 contracts completed');
    expect(lines).toContain('2. neo@emailit.io · known · 5 contracts completed');
  });
});
