import { describe, expect, it } from 'vitest';
import { materializeApGatewayFs } from '../network/materializeRouterFs.js';
import { createFsView } from '../filesystem/fsView.js';
import { resolveWebPath } from '../network/http.js';
import { WHOISIT_NETWORK } from '../generation/fixedSites.js';
import { HARROW_VALLEY, TOWNS, type WorldTown } from '../generation/world.js';
import { listedPlacesIn, townsBySize, type ListedPlace } from '../generation/listedPlaces.js';
import { peopleOn } from '../generation/networkMail.js';
import { jobTitle } from './titles.js';
import type { Directory } from '../filesystem/types.js';

/**
 * whoisit.io is the valley's staff directory: every place the public web shows, and who
 * works there. Everything here is read off the box the way a visitor's browser gets it:
 * the pages its web server serves.
 */

const whoisitBox = (): Directory => materializeApGatewayFs({ essid: WHOISIT_NETWORK }, []);

/** What the site serves at `urlPath`, or null when nothing is there. A test reading many
 *  pages builds the box once and passes it. */
const served = (urlPath: string, box: Directory = whoisitBox()): string | null => {
  const path = resolveWebPath(urlPath);
  if (path === null) return null;
  const read = createFsView(box, { userType: 'root' }).read(path);
  return read.ok ? read.content : null;
};

const parsed = (urlPath: string): Document =>
  new DOMParser().parseFromString(served(urlPath) ?? '', 'text/html');

/** The rows of the page at `urlPath`, a cell per column. */
const rowsOn = (urlPath: string): readonly (readonly string[])[] =>
  [...parsed(urlPath).querySelectorAll('tr')].map((row) =>
    [...row.cells].map((cell) => (cell.textContent ?? '').trim()),
  );

/** The people on a staff page, as name, job and work address: each takes two rows, the
 *  address beneath the job. */
const staffOn = (urlPath: string): readonly (readonly string[])[] => {
  const rows = rowsOn(urlPath);
  return rows.flatMap((row, index) => {
    const [name = '', job = ''] = row;
    const [, address = ''] = rows[index + 1] ?? [];
    return index % 2 === 0 ? [[name, job, address]] : [];
  });
};

/** Every link on the page at `urlPath`, as what it is called and where it leads. */
const linksOn = (urlPath: string): readonly string[] =>
  [...parsed(urlPath).querySelectorAll('a')].map(
    (link) => `${link.textContent ?? ''} -> ${link.getAttribute('href') ?? ''}`,
  );

const textOn = (urlPath: string): string => parsed(urlPath).body.textContent ?? '';

const townPage = (town: WorldTown): string => `/${town.name.toLowerCase()}.html`;
const staffPage = (town: WorldTown, place: ListedPlace): string =>
  `/${town.name.toLowerCase()}/${place.site.domain}.html`;

const townNamed = (name: string): WorldTown => {
  const town = TOWNS.find((candidate) => candidate.name === name);
  if (town === undefined) throw new Error(`no town ${name}`);
  return town;
};

const RIDGEMONT = townNamed('Ridgemont');
const MILLBROOK = townNamed('Millbrook');

const placesOf = (town: WorldTown): readonly ListedPlace[] => listedPlacesIn(town);

const firstPlaceOf = (town: WorldTown): ListedPlace => {
  const [place] = placesOf(town);
  if (place === undefined) throw new Error(`${town.name} shows no places`);
  return place;
};

const peopleCount = (town: WorldTown): number =>
  placesOf(town).reduce((total, place) => total + peopleOn(place.key).length, 0);

/** A full name split as the directory files it: the given name, then the rest. */
const surnameFirst = (fullName: string): string => {
  const [given = '', ...rest] = fullName.split(' ');
  return `${rest.join(' ')} ${given}`;
};

const everyPage = (): readonly string[] => [
  '/',
  ...townsBySize().flatMap((town) => [
    townPage(town),
    ...placesOf(town).map((place) => staffPage(town, place)),
  ]),
];

describe("a place's staff page", () => {
  it('lists everybody who works there once: their name, their job and their work address', () => {
    const place = firstPlaceOf(RIDGEMONT);
    const expected = peopleOn(place.key).map((person) => [
      person.fullName,
      jobTitle({ essid: place.key, host: person.host }),
      person.address,
    ]);

    const staff = staffOn(staffPage(RIDGEMONT, place));

    expect(rowsOn(staffPage(RIDGEMONT, place))).toHaveLength(expected.length * 2);
    expect([...staff].sort()).toEqual([...expected].sort());
  });

  it('files them by surname, then by given name, as a directory does', () => {
    for (const place of placesOf(MILLBROOK)) {
      const names = staffOn(staffPage(MILLBROOK, place)).map(([name = '']) => surnameFirst(name));
      expect(names).toEqual([...names].sort((left, right) => left.localeCompare(right)));
    }
  });

  it('says what the place is and where, and leads to its own site and back to its town', () => {
    const place = firstPlaceOf(MILLBROOK);
    const page = staffPage(MILLBROOK, place);

    expect(parsed(page).title).toBe(`${place.site.name} - whoisit.io`);
    expect(parsed(page).querySelector('h1')?.textContent).toBe(place.site.name);
    expect(textOn(page)).toContain(`Millbrook`);
    expect(textOn(page)).toContain(place.subtype ?? place.category);
    expect(linksOn(page)).toContain(`${place.site.domain} -> http://${place.site.domain}/`);
    expect(linksOn(page)).toContain('Millbrook -> /millbrook.html');
  });
});

describe("a town's page", () => {
  it('names the town, what size it is and how many places it shows', () => {
    const page = parsed(townPage(MILLBROOK));

    expect(page.title).toBe('Millbrook - whoisit.io');
    expect(page.querySelector('h1')?.textContent).toBe('Millbrook');
    expect(page.querySelector('p')?.textContent).toBe(
      `A village in ${HARROW_VALLEY}. ${placesOf(MILLBROOK).length} places.`,
    );
  });

  it('lists every place of the town the map shows, in its order, each with its kind and staff', () => {
    expect(rowsOn(townPage(MILLBROOK))).toEqual(
      placesOf(MILLBROOK).map((place) => [
        place.site.name,
        place.subtype ?? place.category,
        `${peopleOn(place.key).length} staff`,
      ]),
    );
  });

  it("leads from each place to its staff page, and back to the valley's", () => {
    const links = linksOn(townPage(MILLBROOK));

    expect(links).toEqual([
      ...placesOf(MILLBROOK).map((place) => `${place.site.name} -> ${staffPage(MILLBROOK, place)}`),
      `${HARROW_VALLEY} -> /`,
    ]);
  });
});

describe('the front page', () => {
  it('lists every town by size, with how many places and people it shows', () => {
    expect(rowsOn('/')).toEqual(
      townsBySize().map((town) => [
        town.name,
        town.size,
        `${placesOf(town).length} places`,
        `${peopleCount(town)} people`,
      ]),
    );
  });

  it("leads to each town's page, then to the roll of players", () => {
    expect(linksOn('/')).toEqual([
      ...townsBySize().map((town) => `${town.name} -> ${townPage(town)}`),
      'Players -> /players',
    ]);
  });

  it('says what the roll of players holds', () => {
    expect(textOn('/')).toContain(
      'Players: every mailbox at emailit.io, and the town its player is in now.',
    );
  });

  it('says what the site is, for a search to find it by', () => {
    const page = parsed('/');

    expect(page.title).toBe(`whoisit.io - the people of ${HARROW_VALLEY}`);
    expect(page.querySelector('h1')?.textContent).toBe('whoisit.io');
    expect(page.querySelector('p')?.textContent).toBe(
      `Every place in ${HARROW_VALLEY} with a site of its own, and who works there.`,
    );
    expect(page.querySelector('meta[name="description"]')?.getAttribute('content')).toBe(
      `The staff directory of ${HARROW_VALLEY}: who works where, their jobs and their work addresses.`,
    );
  });
});

describe('every page of whoisit.io', () => {
  it('is served, a staff page for every place a town page lists', () => {
    const box = whoisitBox();
    const missing = everyPage().filter((page) => served(page, box) === null);

    expect(everyPage().length).toBeGreaterThan(300);
    expect(missing).toEqual([]);
  });

  it('prints no address a machine answers at', () => {
    const box = whoisitBox();
    const withAddress = everyPage().filter((page) =>
      /\b\d{1,3}(\.\d{1,3}){3}\b/.test(served(page, box) ?? ''),
    );

    expect(withAddress).toEqual([]);
  });

  it("prints no place's wifi name", () => {
    const box = whoisitBox();
    const naming = townsBySize().flatMap((town) =>
      placesOf(town)
        .filter((place) => (served(staffPage(town, place), box) ?? '').includes(place.essid))
        .map((place) => place.essid),
    );

    expect(naming).toEqual([]);
  });
});
