/**
 * whoisit.io's pages: who works where in the valley.
 *
 * The site is a printed directory, as mapit.io is a printed atlas. Its pages are files in
 * the box's document root, written from what the world declares, so a rooted whoisit can
 * be rewritten like any other site and nothing a page shows is read from a machine that
 * might have gone dark. It lists the places mapit draws, and the people the mail on each
 * place's boxes is written from, so the directory, the map and a box's mail agree.
 *
 * No page prints an address a machine answers at or a place's wifi name: a person's work
 * address is the one their mail carries, and that is all the directory gives away.
 */

import { EMAILIT_DOMAIN } from '../generation/fixedSites.js';
import { HARROW_VALLEY, type WorldTown } from '../generation/world.js';
import {
  kindOf,
  listedPlacesIn,
  townsBySize,
  type ListedPlace,
} from '../generation/listedPlaces.js';
import { peopleOn, type MailPerson } from '../generation/networkMail.js';
import { jobTitle } from './titles.js';

/** Where the roll of players is answered, by the server rather than from a file. */
export const PLAYERS_PATH = '/players';

const DESCRIPTION = `The staff directory of ${HARROW_VALLEY}: who works where, their jobs and their work addresses.`;

/** A whole page: `head` is what goes in its head, the title and, on the front page, the
 *  description a search lists it by. */
export const page = (head: readonly string[], body: readonly string[]): string =>
  ['<html>', '<head>', ...head, '</head>', '<body>', ...body, '</body>', '</html>', ''].join('\n');

const townDir = (town: WorldTown): string => town.name.toLowerCase();

/** Where a town's page is served, under the document root. */
const townPath = (town: WorldTown): string => `${townDir(town)}.html`;

/** Where a place's staff page is served: under its town, by the domain its site answers
 *  to, which is unique and is what a reader already knows the place by. */
const staffPath = (town: WorldTown, place: ListedPlace): string =>
  `${townDir(town)}/${place.site.domain}.html`;

/** How a directory files a person: by surname, then by given name. */
const filingName = (person: MailPerson): string => {
  const [given = '', ...rest] = person.fullName.split(' ');
  return `${rest.join(' ')} ${given}`;
};

const byFilingName = (left: MailPerson, right: MailPerson): number =>
  filingName(left).localeCompare(filingName(right));

const staffOf = (place: ListedPlace): readonly MailPerson[] =>
  [...peopleOn(place.key)].sort(byFilingName);

const staffPage = (town: WorldTown, place: ListedPlace): string =>
  page(
    [`<title>${place.site.name} - whoisit.io</title>`],
    [
      `<h1>${place.site.name}</h1>`,
      `<p>${kindOf(place)} in <a href="/${townPath(town)}">${town.name}</a>. Site: <a href="http://${place.site.domain}/">${place.site.domain}</a></p>`,
      '<table>',
      // A person takes two rows, their work address beneath their job: name, job and
      // address side by side run past the 80 columns a terminal shows.
      ...staffOf(place).flatMap((person) => [
        `<tr><td>${person.fullName}</td><td>${jobTitle({ essid: place.key, host: person.host })}</td></tr>`,
        `<tr><td></td><td>${person.address}</td></tr>`,
      ]),
      '</table>',
    ],
  );

const townPage = (town: WorldTown): string => {
  const places = listedPlacesIn(town);
  return page(
    [`<title>${town.name} - whoisit.io</title>`],
    [
      `<h1>${town.name}</h1>`,
      `<p>A ${town.size} in ${town.region}. ${places.length} places.</p>`,
      '<table>',
      ...places.map(
        (place) =>
          `<tr><td><a href="/${staffPath(town, place)}">${place.site.name}</a></td><td>${kindOf(place)}</td><td>${peopleOn(place.key).length} staff</td></tr>`,
      ),
      '</table>',
      `<p><a href="/">${town.region}</a></p>`,
    ],
  );
};

const peopleIn = (town: WorldTown): number =>
  listedPlacesIn(town).reduce((total, place) => total + peopleOn(place.key).length, 0);

const frontPage = (): string =>
  page(
    [
      `<title>whoisit.io - the people of ${HARROW_VALLEY}</title>`,
      `<meta name="description" content="${DESCRIPTION}">`,
    ],
    [
      '<h1>whoisit.io</h1>',
      `<p>Every place in ${HARROW_VALLEY} with a site of its own, and who works there.</p>`,
      '<table>',
      ...townsBySize().map(
        (town) =>
          `<tr><td><a href="/${townPath(town)}">${town.name}</a></td><td>${town.size}</td><td>${listedPlacesIn(town).length} places</td><td>${peopleIn(town)} people</td></tr>`,
      ),
      '</table>',
      `<p><a href="${PLAYERS_PATH}">Players</a>: every mailbox at ${EMAILIT_DOMAIN}, and the town its player is in now.</p>`,
    ],
  );

const buildPages = (): Readonly<Record<string, string>> => ({
  'index.html': frontPage(),
  ...Object.fromEntries(
    townsBySize().flatMap((town) => [
      [townPath(town), townPage(town)],
      ...listedPlacesIn(town).map((place) => [staffPath(town, place), staffPage(town, place)]),
    ]),
  ),
});

let built: Readonly<Record<string, string>> | undefined;

/** Every file the site serves, by its path under the document root. Built the first time
 *  it is asked for and kept: it walks every listed place's people. */
export const whoisitPages = (): Readonly<Record<string, string>> => (built ??= buildPages());
