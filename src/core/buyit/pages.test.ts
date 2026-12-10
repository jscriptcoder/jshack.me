import { describe, expect, it } from 'vitest';
import type { CatalogueRow } from './catalogue.js';
import { BUYIT_FRONT_PAGE, cataloguePage, itemPage, notOnSalePage, owedPage } from './pages.js';

const parsed = (page: string): Document => new DOMParser().parseFromString(page, 'text/html');

const textOf = (page: string): string => parsed(page).body.textContent ?? '';

const row = (over: Partial<CatalogueRow> = {}): CatalogueRow => ({
  pkg: 'vsftpd',
  version: '4.3.2',
  severity: 'high',
  daysUntilPublic: 7,
  price: 1600,
  ...over,
});

const ADDRESS = 'jsc0612820023d341ff3ace924e0e4cafda09b51a98';

/**
 * buyit.io's front page: the one page on the box's disk, and so the one a root can rewrite.
 * It names the shop, says what it sells for findit to list, and links to the catalogue.
 */
describe("buyit.io's front page", () => {
  it('names the shop and says what it sells', () => {
    const page = parsed(BUYIT_FRONT_PAGE);
    expect(page.title).toBe('buyit.io - exploits for holes not yet public');
    expect(page.querySelector('meta[name="description"]')?.getAttribute('content')).toBe(
      'Zero-day exploit modules for software whose holes are not yet public. Paid in JSC.',
    );
    expect(page.querySelector('h1')?.textContent).toBe('buyit.io');
  });

  it('links to the catalogue', () => {
    const links = [...parsed(BUYIT_FRONT_PAGE).querySelectorAll('a')];
    expect(links.map((link) => link.getAttribute('href'))).toContain('/catalogue');
  });

  it('says where a module goes, so msfconsole loads it', () => {
    expect(textOf(BUYIT_FRONT_PAGE)).toContain('~/.msf4/modules/');
  });
});

/**
 * The catalogue: one row for each release on the shelf today, saying what it is, how bad
 * it is, how long until the world knows and what it costs, and linking to its item. Never
 * the CVE id: the shop says what is about to fall, not which hole it falls through.
 */
describe("buyit.io's catalogue", () => {
  it('writes one table row for each listing, cell by cell', () => {
    const rows = [
      ...parsed(
        cataloguePage([
          row(),
          row({ pkg: 'redis', version: '7.6.0', severity: 'low', daysUntilPublic: 1, price: 400 }),
        ]),
      ).querySelectorAll('tr'),
    ]
      .slice(1)
      .map((tableRow) => [...tableRow.querySelectorAll('td')].map((cell) => cell.textContent));
    expect(rows).toEqual([
      ['vsftpd', '4.3.2', 'high', 'in 7 days', '§1,600'],
      ['redis', '7.6.0', 'low', 'tomorrow', '§400'],
    ]);
  });

  it('heads its columns', () => {
    const heads = [...parsed(cataloguePage([row()])).querySelectorAll('th')].map(
      (cell) => cell.textContent,
    );
    expect(heads).toEqual(['Package', 'Version', 'Severity', 'Public', 'Price']);
  });

  it('links each package to its item', () => {
    const link = parsed(cataloguePage([row()])).querySelector('td a');
    expect(link?.getAttribute('href')).toBe('/item/vsftpd');
    expect(link?.textContent).toBe('vsftpd');
  });

  it('never names a CVE', () => {
    expect(cataloguePage([row()])).not.toMatch(/CVE-/);
  });

  it('says the shelf is empty when nothing is on it, and draws no table', () => {
    const page = parsed(cataloguePage([]));
    expect(page.querySelector('table')).toBeNull();
    expect(page.body.textContent).toContain('Nothing on the shelf today.');
  });
});

/**
 * The item page is written for its reader: the listing, the reader's own order address,
 * what has arrived there, and either how to pay the rest or, once the whole price has
 * arrived, how to save the module.
 */
describe("buyit.io's item page", () => {
  it('describes the listing without its CVE', () => {
    const text = textOf(itemPage({ row: row(), address: ADDRESS, paid: 0 }));
    expect(text).toContain('vsftpd 4.3.2');
    expect(text).toContain('Severity: high.');
    expect(text).toContain('Public in 7 days.');
    expect(text).not.toMatch(/CVE-/);
  });

  it("quotes the reader's order address and what has arrived there", () => {
    const text = textOf(itemPage({ row: row(), address: ADDRESS, paid: 600 }));
    expect(text).toContain(ADDRESS);
    expect(text).toContain('Paid so far: §600 of §1,600.');
  });

  it('tells a reader who has not paid in full how to send the rest', () => {
    const text = textOf(itemPage({ row: row(), address: ADDRESS, paid: 600 }));
    expect(text).toContain(`$ wallet send ${ADDRESS} 1000`);
    expect(text).not.toContain('curl');
  });

  it('asks for the whole price from a reader who has sent nothing', () => {
    expect(textOf(itemPage({ row: row(), address: ADDRESS, paid: 0 }))).toContain(
      `$ wallet send ${ADDRESS} 1600`,
    );
  });

  it('tells a reader whose whole price has arrived how to save the module', () => {
    const text = textOf(itemPage({ row: row(), address: ADDRESS, paid: 1600 }));
    expect(text).toContain('$ mkdir -p ~/.msf4/modules');
    expect(text).toContain(
      '$ curl http://buyit.io/module/vsftpd/4.3.2 > ~/.msf4/modules/vsftpd-4.3.2.rb',
    );
    expect(text).not.toContain('wallet send');
  });

  it('serves an overpayment as a payment', () => {
    expect(textOf(itemPage({ row: row(), address: ADDRESS, paid: 1601 }))).toContain('curl');
  });
});

describe("buyit.io's other answers", () => {
  it('says when a package has nothing on the shelf', () => {
    expect(textOf(notOnSalePage('libpam'))).toContain('Nothing for libpam is on the shelf today.');
  });

  it('refuses a module whose price has not all arrived, saying how much is owed and where', () => {
    const text = textOf(owedPage({ address: ADDRESS, paid: 600, price: 1600 }));
    expect(text).toContain('Not paid in full: §600 of §1,600.');
    expect(text).toContain(`$ wallet send ${ADDRESS} 1000`);
  });
});

/**
 * Every page is a whole document as `curl` prints it, so its markup is what a player reads
 * there: the commands sit in a `<pre>`, one per line, and a listing is one table row.
 */
// A parser drops the newline straight after `<pre>`, so a block's text starts at its
// first command.
describe("buyit.io's pages as curl prints them", () => {
  it('writes the front page as a whole document, its head holding its title and description', () => {
    expect(
      BUYIT_FRONT_PAGE.startsWith(
        '<html>\n<head>\n<title>buyit.io - exploits for holes not yet public</title>\n<meta name="description" content="',
      ),
    ).toBe(true);
    expect(BUYIT_FRONT_PAGE).toContain('JSC.">\n</head>\n<body>\n<h1>buyit.io</h1>\n');
    expect(BUYIT_FRONT_PAGE.endsWith('</body>\n</html>\n')).toBe(true);
  });

  it('says what the shop does on its front page', () => {
    expect(parsed(BUYIT_FRONT_PAGE).querySelector('h1 + p')?.textContent).toBe(
      'Every release has a hole. We sell the exploit before the world hears of it.',
    );
    expect(textOf(BUYIT_FRONT_PAGE)).toContain(
      'Pay in JSC to your own order address, save the module with curl, and keep it\n' +
        'in ~/.msf4/modules/: msfconsole loads every module there. A module fires against\n' +
        'the one release it was made for, until that box upgrades.',
    );
  });

  it('writes a page served by the shop with no description', () => {
    expect(
      cataloguePage([]).startsWith(
        '<html>\n<head>\n<title>buyit.io - catalogue</title>\n</head>\n',
      ),
    ).toBe(true);
  });

  it('titles each page for what it is', () => {
    const titleOf = (page: string) => parsed(page).title;
    expect(titleOf(cataloguePage([row()]))).toBe('buyit.io - catalogue');
    expect(titleOf(itemPage({ row: row(), address: ADDRESS, paid: 0 }))).toBe(
      'buyit.io - vsftpd 4.3.2',
    );
    expect(titleOf(notOnSalePage('libpam'))).toBe('buyit.io - not on the shelf');
    expect(titleOf(owedPage({ address: ADDRESS, paid: 0, price: 400 }))).toBe(
      'buyit.io - not paid',
    );
  });

  it('heads the catalogue and writes each listing as one row on one line', () => {
    const page = cataloguePage([row()]);
    expect(parsed(page).querySelector('h2')?.textContent).toBe('On the shelf today');
    expect(page).toContain(
      '<tr><td><a href="/item/vsftpd">vsftpd</a></td><td>4.3.2</td><td>high</td><td>in 7 days</td><td>§1,600</td></tr>\n</table>',
    );
  });

  it('sets the paying command apart in a pre block, with its lead-in', () => {
    const page = parsed(itemPage({ row: row(), address: ADDRESS, paid: 0 }));
    expect(page.querySelector('pre')?.textContent).toBe(`$ wallet send ${ADDRESS} 1600\n`);
    expect(page.querySelector('pre')?.previousElementSibling?.textContent).toBe(
      'Pay from a terminal:',
    );
  });

  it('sets the saving commands apart in a pre block, with its lead-in', () => {
    const page = parsed(itemPage({ row: row(), address: ADDRESS, paid: 1600 }));
    expect(page.querySelector('pre')?.textContent).toBe(
      '$ mkdir -p ~/.msf4/modules\n$ curl http://buyit.io/module/vsftpd/4.3.2 > ~/.msf4/modules/vsftpd-4.3.2.rb\n',
    );
    expect(page.querySelector('pre')?.previousElementSibling?.textContent).toBe(
      'Paid. Save your module:',
    );
  });

  it('quotes the order address on a line of its own, under the price', () => {
    const page = parsed(itemPage({ row: row(), address: ADDRESS, paid: 0 }));
    const paragraphs = [...page.querySelectorAll('p')].map((paragraph) => paragraph.textContent);
    expect(paragraphs.slice(1, 3)).toEqual([
      "Price: §1,600, paid to your order's own address:",
      ADDRESS,
    ]);
  });

  it('sets the owed payment apart in a pre block', () => {
    expect(
      parsed(owedPage({ address: ADDRESS, paid: 100, price: 400 })).querySelector('pre')
        ?.textContent,
    ).toBe(`$ wallet send ${ADDRESS} 300\n`);
  });
});
