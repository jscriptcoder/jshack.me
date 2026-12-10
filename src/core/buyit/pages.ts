/**
 * buyit.io's pages: exploit modules for releases whose holes are not yet public.
 *
 * The front page is a file in the box's document root, like every other site's, so a
 * rooted buyit.io can be defaced. The catalogue, the item pages and the modules are
 * written by the service itself, so a defaced front page never stops anybody buying. An
 * item page is written for its reader: it quotes the address their order is paid to.
 *
 * Plain HTML within what `lynx` renders, rideit's pages being the model. No page names a
 * CVE: the shop says what is about to fall, never which hole it falls through.
 */

import { escapeHtml } from '../findit/page.js';
import { BUYIT_DOMAIN } from '../generation/fixedSites.js';
import { MODULES_DIR } from './moduleFile.js';
import { writeAmount } from '../wallet/amount.js';
import type { CatalogueRow } from './catalogue.js';

const DESCRIPTION =
  'Zero-day exploit modules for software whose holes are not yet public. Paid in JSC.';

export const CATALOGUE_PATH = '/catalogue';
export const ITEM_PATH_PREFIX = '/item/';
export const MODULE_PATH_PREFIX = '/module/';

/** Where the module of `pkg` at `version` is saved from. */
export const modulePath = (pkg: string, version: string): string =>
  `${MODULE_PATH_PREFIX}${pkg}/${version}`;

/** A whole buyit.io page around `body`, under the shop's own heading. */
const page = (title: string, body: readonly string[], description?: string): string =>
  [
    '<html>',
    '<head>',
    `<title>${title}</title>`,
    ...(description === undefined ? [] : [`<meta name="description" content="${description}">`]),
    '</head>',
    '<body>',
    '<h1>buyit.io</h1>',
    ...body,
    '</body>',
    '</html>',
    '',
  ].join('\n');

const CATALOGUE_LINK = `<p><a href="${CATALOGUE_PATH}">The catalogue</a></p>`;

export const BUYIT_FRONT_PAGE = page(
  'buyit.io - exploits for holes not yet public',
  [
    '<p>Every release has a hole. We sell the exploit before the world hears of it.</p>',
    '<p>Pay in JSC to your own order address, save the module with curl, and keep it',
    `in ~/${MODULES_DIR}/: msfconsole loads every module there. A module fires against`,
    'the one release it was made for, until that box upgrades.</p>',
    CATALOGUE_LINK,
  ],
  DESCRIPTION,
);

/** When a listing's hole goes public, as a catalogue cell says it. */
const whenPublic = (daysUntilPublic: number): string =>
  daysUntilPublic === 1 ? 'tomorrow' : `in ${daysUntilPublic} days`;

/** Every listing on the shelf, one table row each, linking to its item. */
export const cataloguePage = (rows: readonly CatalogueRow[]): string =>
  page(
    'buyit.io - catalogue',
    rows.length === 0
      ? ['<p>Nothing on the shelf today.</p>']
      : [
          '<h2>On the shelf today</h2>',
          '<table>',
          '<tr><th>Package</th><th>Version</th><th>Severity</th><th>Public</th><th>Price</th></tr>',
          ...rows.map((row) =>
            [
              '<tr>',
              `<td><a href="${ITEM_PATH_PREFIX}${row.pkg}">${escapeHtml(row.pkg)}</a></td>`,
              `<td>${escapeHtml(row.version)}</td>`,
              `<td>${row.severity}</td>`,
              `<td>${whenPublic(row.daysUntilPublic)}</td>`,
              `<td>${writeAmount(row.price)}</td>`,
              '</tr>',
            ].join(''),
          ),
          '</table>',
        ],
  );

/** How much of `price` has arrived, out of the whole of it. */
const paidOf = (paid: number, price: number): string =>
  `${writeAmount(paid)} of ${writeAmount(price)}`;

/** The command that pays what is still owed at `address`. */
const sendTheRest = (address: string, paid: number, price: number): readonly string[] => [
  '<pre>',
  `$ wallet send ${address} ${price - paid}`,
  '</pre>',
];

/** One listing for one reader: what it is, their order address and what has arrived
 *  there, then how to pay the rest or, once all of it has arrived, how to save it. */
export const itemPage = ({
  row,
  address,
  paid,
}: {
  readonly row: CatalogueRow;
  readonly address: string;
  readonly paid: number;
}): string => {
  const path = modulePath(row.pkg, row.version);
  return page(`buyit.io - ${escapeHtml(row.pkg)} ${escapeHtml(row.version)}`, [
    `<h2>${escapeHtml(row.pkg)} ${escapeHtml(row.version)}</h2>`,
    `<p>Severity: ${row.severity}. Public ${whenPublic(row.daysUntilPublic)}.</p>`,
    `<p>Price: ${writeAmount(row.price)}, paid to your order's own address:</p>`,
    `<p>${address}</p>`,
    `<p>Paid so far: ${paidOf(paid, row.price)}.</p>`,
    ...(paid >= row.price
      ? [
          '<p>Paid. Save your module:</p>',
          '<pre>',
          `$ mkdir -p ~/${MODULES_DIR}`,
          `$ curl http://${BUYIT_DOMAIN}${path} > ~/${MODULES_DIR}/${row.pkg}-${row.version}.rb`,
          '</pre>',
        ]
      : ['<p>Pay from a terminal:</p>', ...sendTheRest(address, paid, row.price)]),
    CATALOGUE_LINK,
  ]);
};

/** The answer to an item whose package has nothing on the shelf today. */
export const notOnSalePage = (pkg: string): string =>
  page('buyit.io - not on the shelf', [
    `<p>Nothing for ${escapeHtml(pkg)} is on the shelf today.</p>`,
    CATALOGUE_LINK,
  ]);

/** The answer to a module whose order has not been paid in full. */
export const owedPage = ({
  address,
  paid,
  price,
}: {
  readonly address: string;
  readonly paid: number;
  readonly price: number;
}): string =>
  page('buyit.io - not paid', [
    `<p>Not paid in full: ${paidOf(paid, price)}.</p>`,
    ...sendTheRest(address, paid, price),
  ]);
