/**
 * rideit.io's pages: coach and rail tickets to every town in the valley.
 *
 * The front page is a file in the box's document root, like every other site's, so a
 * rooted rideit.io can be defaced. The ticket page and the answers to a boarding are
 * written by the service itself, so a defaced front page never stops anybody riding.
 * The front page is the same file for everybody, so it cannot say where its reader
 * stands; the ticket page is written for its reader, and opens by telling them.
 *
 * Plain HTML within what `lynx` renders. It has no drop-down list, so each town is its
 * own small form whose one button boards for it, set in a table row beside the town so
 * the buttons line up in a column instead of trailing names of different lengths.
 */

import { escapeHtml } from '../findit/page.js';
import { RIDEIT_DOMAIN } from '../generation/fixedSites.js';
import { TOWNS } from '../generation/world.js';
import { writeAmount } from '../wallet/amount.js';
import { RIDE_FARE } from './fare.js';

const DESCRIPTION = 'Coach and rail tickets to every town in Harrow Valley. One fare, any town.';

/** Where the ticket form is, and where it boards. */
export const TICKET_PATH = '/ticket';
export const BOARD_PATH = '/board';

/** A whole rideit.io page around `body`, under the service's own heading. */
const page = (title: string, body: readonly string[], description?: string): string =>
  [
    '<html>',
    '<head>',
    `<title>${title}</title>`,
    ...(description === undefined ? [] : [`<meta name="description" content="${description}">`]),
    '</head>',
    '<body>',
    '<h1>rideit.io</h1>',
    ...body,
    '</body>',
    '</html>',
    '',
  ].join('\n');

export const RIDEIT_FRONT_PAGE = page(
  'rideit.io - coach and rail tickets across the valley',
  [
    '<p>Travel by coach and rail to every town in Harrow Valley.',
    `One fare to anywhere: ${writeAmount(RIDE_FARE)}.</p>`,
    '<h2>Where we go</h2>',
    '<ul>',
    ...TOWNS.map((town) => `<li>${escapeHtml(town.name)}</li>`),
    '</ul>',
    `<p><a href="${TICKET_PATH}">Book a ticket</a></p>`,
  ],
  DESCRIPTION,
);

/** How much of the fare has arrived, out of the whole of it. */
const paidOf = (paid: number): string => `${writeAmount(paid)} of ${writeAmount(RIDE_FARE)}`;

/** The booking form for one reader: the town they stand in, the fare, the address their
 *  next trip is paid to and how much has arrived there, then every town in the world's
 *  order, each boarding for itself. */
export const ticketPage = ({
  town,
  address,
  paid,
}: {
  readonly town: string;
  readonly address: string;
  readonly paid: number;
}): string =>
  page('rideit.io - book a ticket', [
    `<p>You are in ${escapeHtml(town)}.</p>`,
    '<h2>Book a ticket</h2>',
    `<p>One fare to anywhere: ${writeAmount(RIDE_FARE)}, paid to this ticket's own address:</p>`,
    `<p>${address}</p>`,
    `<p>Paid so far: ${paidOf(paid)}.</p>`,
    '<table>',
    ...TOWNS.map((town) =>
      [
        '<tr>',
        // A cell is no list item, so the bullet a list would draw is written into it.
        `<td>* ${escapeHtml(town.name)}</td>`,
        `<td><form action="${BOARD_PATH}" method="post">`,
        `<input type="hidden" name="town" value="${escapeHtml(town.name)}">`,
        '<input type="submit" value="Board">',
        '</form></td>',
        '</tr>',
      ].join('\n'),
    ),
    '</table>',
    '<p>Or from a terminal:</p>',
    '<pre>',
    `$ wallet send ${address} ${RIDE_FARE}`,
    `$ curl -d "town=${TOWNS[0]!.name}" http://${RIDEIT_DOMAIN}${BOARD_PATH}`,
    '</pre>',
  ]);

/** The answer to a boarding that took the player to `town`. */
export const arrivedPage = (town: string): string =>
  page('rideit.io - arrived', [
    `<p>You have arrived in ${escapeHtml(town)}.</p>`,
    '<p>Thank you for travelling with rideit.io.</p>',
  ]);

/** The answer to a boarding for anywhere the world does not declare. */
export const NOWHERE_PAGE = page('rideit.io - no such town', [
  '<p>We do not go there.</p>',
  `<p><a href="${TICKET_PATH}">Book a ticket</a></p>`,
]);

/** The answer to a boarding before the whole fare has arrived at the trip's address. */
export const unpaidPage = (paid: number): string =>
  page('rideit.io - fare not paid', [
    `<p>The fare has not arrived: ${paidOf(paid)}.</p>`,
    `<p><a href="${TICKET_PATH}">Book a ticket</a></p>`,
  ]);

/** The answer to a boarding that another boarding of the same player's beat to the
 *  ticket: that one moved them, and this one only left. */
export const USED_TICKET_PAGE = page('rideit.io - ticket used', [
  '<p>This ticket has already been used.</p>',
]);
