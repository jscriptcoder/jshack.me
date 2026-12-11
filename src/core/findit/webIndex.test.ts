import { describe, expect, it } from 'vitest';
import {
  indexedWeb,
  siteMachineIds,
  type MachinePatchRow,
  type WebIndexDeps,
} from './webIndex.js';
import { computeApGatewayId } from '../identity/router.js';
import { siteServer } from '../generation/siteServer.js';
import { resolveLanHostIdentity } from '../generation/lanHostIdentity.js';
import { publisherIp, publisherSite } from '../generation/publisher.js';
import {
  FINDIT_DOMAIN,
  FINDIT_NETWORK,
  FIXED_SITES,
  HACKADEMY_NETWORK,
} from '../generation/fixedSites.js';
import { HACKADEMY_PAGES } from '../hackademy/pages.js';
import { rankPages } from './search.js';
import { DECLARED_NETWORKS, isLandmark, publicAddress } from '../generation/world.js';

/**
 * What findit holds when somebody searches: every homepage on the public web as it is
 * BEING SERVED, not as it was generated. A page somebody rewrote reads as they
 * rewrote it, and a site that has gone dark is simply not there to find — the index is
 * a view of the live web, so nothing about it can go stale.
 */

const CAMPUS = 'CAMPUS-GUEST-OPEN';
const CAMPUS_DOMAIN = 'ridgemont.edu';

const patchRow = (overrides: Partial<MachinePatchRow> = {}): MachinePatchRow => ({
  machine_id: 'unset',
  path: '/var/www/html/index.html',
  content: '<html><head><title>Unset</title></head><body></body></html>',
  owner: 'root',
  permissions: null,
  node_type: 'file',
  updated_at: '2026-01-01T00:00:00Z',
  writer_key: 'somebody',
  ...overrides,
});

const campusServerId = (): string => {
  const server = siteServer(CAMPUS);
  if (server === undefined) throw new Error('the campus serves no site');
  return resolveLanHostIdentity(server, CAMPUS).machineId;
};

/** A world in which the given rows have been written, nobody has joined a network, and
 *  every address fetched the ordinary way answers with nothing. */
const depsWith = (
  rows: readonly MachinePatchRow[] = [],
  overrides: Partial<WebIndexDeps> = {},
): WebIndexDeps => ({
  findPatchesForMachines: async (machineIds) => ({
    data: rows.filter((row) => machineIds.includes(row.machine_id)),
    error: null,
  }),
  siteAt: async () => null,
  ...overrides,
});

/** The index, built over a world in which the given rows have been written. */
const indexWith = async (rows: readonly MachinePatchRow[] = []) => indexedWeb(depsWith(rows));

/** A site as a visitor to its address would be served it. */
const servedSite = (homepage: string, robotsTxt: string | null = null) => ({ homepage, robotsTxt });

const found = async (domain: string, rows: readonly MachinePatchRow[] = []) =>
  (await indexWith(rows)).find((page) => page.address === domain);

describe('the web findit searches', () => {
  it('holds every institution that publishes a website, under its own domain', async () => {
    const web = await indexWith();
    const domains = web.map((page) => page.address);
    expect(domains).toContain(CAMPUS_DOMAIN);
    expect(domains).toContain('acme.com');
    expect(new Set(domains).size).toBe(domains.length);
  });

  it('puts the institution a search names first: the police for police, the court for court', async () => {
    const web = await indexWith();
    // More than one town keeps a listed police department, so all of them come before
    // anything else, and a search names the town to find its own first.
    const departments = web
      .map((page) => page.address)
      .filter((address) => /pd\.gov$/.test(address));
    const police = rankPages(web, 'police').map((page) => page.address);
    expect(departments.length).toBeGreaterThan(1);
    expect([...police.slice(0, departments.length)].sort()).toEqual([...departments].sort());
    expect(rankPages(web, 'ridgemont police')[0]?.address).toBe('ridgemontpd.gov');
    expect(rankPages(web, 'kingsford police')[0]?.address).toBe('kingsfordpd.gov');
    // More than one town keeps a court, so a search names the town to find its own.
    expect(rankPages(web, 'court')[0]?.address).toMatch(/^[a-z]+courts\.gov$/);
    expect(rankPages(web, 'ridgemont court')[0]?.address).toBe('ridgemontcourts.gov');
    expect(rankPages(web, 'oakhurst court')[0]?.address).toBe('oakhurstcourts.gov');
  });

  it('puts a shop first for its own name, and for the groceries only a shop says it sells', async () => {
    const web = await indexWith();
    const shops = DECLARED_NETWORKS.filter((network) => network.category === 'retail').flatMap(
      (network) => network.site?.domain ?? [],
    );
    expect(rankPages(web, 'monstromart')[0]?.address).toBe('monstromart.com');
    expect(shops).toContain(rankPages(web, 'groceries')[0]?.address);
  });

  it('lists the council, the library and the hospital of a town beyond Ridgemont for its name', async () => {
    const web = await indexWith();
    const found = rankPages(web, 'millbrook').map((page) => page.address);
    expect(found).toEqual(
      expect.arrayContaining(['millbrook.gov', 'millbrooklibrary.org', 'millbrookhospital.org']),
    );
  });

  it('describes every place a town beyond Ridgemont draws as standing in that town', async () => {
    // A search for a town and a kind of place has nothing else to go on: a café's name
    // says nothing of where it stands.
    const web = await indexWith();
    const places = DECLARED_NETWORKS.filter(
      (network) =>
        network.town !== undefined &&
        network.town !== 'Ridgemont' &&
        // A landmark's site reads as it was written, naming no town.
        !isLandmark(network.key) &&
        network.site !== undefined &&
        network.unlisted !== true,
    );
    expect(places.length).toBeGreaterThan(0);
    for (const place of places) {
      const page = web.find((each) => each.address === place.site?.domain);
      expect(page?.description, place.key).toContain(place.town);
    }
  });

  it("lists every place a town beyond Ridgemont draws in the top ten for the town's name and a word of its kind", async () => {
    /** A word each kind of place says of itself in its description. */
    const kindWords: Readonly<Record<string, string>> = {
      'the town hall': 'council',
      'the police station': 'police',
      'the public library': 'library',
      'the courthouse': 'court',
      hospital: 'wards',
      clinic: 'vaccinations',
      dentist: 'fillings',
      grocer: 'groceries',
      bakery: 'pastries',
      pharmacy: 'prescriptions',
      bookshop: 'books',
      electronics: 'cables',
      hardware: 'screws',
      pawn: 'jewellery',
      florist: 'wreaths',
      cafe: 'light lunches',
      'tea-room': 'scones',
      'coffee-bar': 'cold brew',
      consulting: 'audits',
      logistics: 'freight',
      insurance: 'insurance',
      'it-services': 'managed IT',
      accounting: 'payroll',
    };
    const web = await indexWith();
    const places = DECLARED_NETWORKS.filter(
      (network) =>
        network.town !== undefined &&
        network.town !== 'Ridgemont' &&
        // A landmark's site reads as it was written, naming no town.
        !isLandmark(network.key) &&
        network.site !== undefined &&
        network.unlisted !== true,
    );
    const missed = places.flatMap((place) => {
      const query = `${place.town} ${kindWords[place.subtype ?? place.place]}`;
      const found = rankPages(web, query)
        .slice(0, 10)
        .map((page) => page.address);
      return found.includes(place.site?.domain ?? '') ? [] : [`${query}: ${place.site?.domain}`];
    });
    expect(places.map((place) => place.town)).toContain('Oakhurst');
    expect(missed).toEqual([]);
    expect(rankPages(web, 'Millbrook café').map((page) => page.address)).toContain('yatescafe.com');
  });

  it('lists every landmark of a town beyond Ridgemont that keeps a site in the top ten for its own name', async () => {
    const web = await indexWith();
    const landmarks = DECLARED_NETWORKS.filter(
      (network) =>
        network.town !== undefined &&
        network.town !== 'Ridgemont' &&
        isLandmark(network.key) &&
        network.site !== undefined,
    );
    expect(landmarks).toHaveLength(28);
    const missed = landmarks.flatMap((landmark) => {
      const found = rankPages(web, landmark.site?.name ?? '')
        .slice(0, 10)
        .map((page) => page.address);
      return found.includes(landmark.site?.domain ?? '') ? [] : [landmark.essid];
    });
    expect(missed).toEqual([]);
  });

  it("finds every town's cafés for a cafe asked without its accent, as for one asked with it", async () => {
    const web = await indexWith();
    const towns = [...new Set(DECLARED_NETWORKS.flatMap((network) => network.town ?? []))];
    for (const town of towns) {
      const unaccented = rankPages(web, `${town} cafe`).map((page) => page.address);
      expect(unaccented.length, town).toBeGreaterThan(0);
      expect(unaccented, town).toEqual(rankPages(web, `${town} café`).map((page) => page.address));
    }
  });

  it('puts the hospital first for the wards only a hospital says it keeps', async () => {
    const web = await indexWith();
    expect(rankPages(web, 'wards')[0]?.address).toMatch(/^[a-z]+hospital\.org$/);
  });

  it('puts a listed dentist first for the fillings only a dentist says it does', async () => {
    const web = await indexWith();
    const dentists = DECLARED_NETWORKS.filter(
      (network) => network.subtype === 'dentist' && network.unlisted !== true,
    ).flatMap((network) => network.site?.domain ?? []);
    expect(dentists).not.toEqual([]);
    expect(dentists).toContain(rankPages(web, 'fillings')[0]?.address);
  });

  it("lists each of that town's listed businesses for its own name", async () => {
    const web = await indexWith();
    const businesses = DECLARED_NETWORKS.filter(
      (network) =>
        network.town === 'Millbrook' &&
        network.parent === undefined &&
        network.unlisted !== true &&
        ['cafe', 'retail', 'corporate'].includes(network.category),
    );
    expect(businesses.length).toBeGreaterThan(0);
    for (const business of businesses) {
      expect(rankPages(web, business.place)[0]?.address).toBe(business.site?.domain);
    }
  });

  it("lists every corporation, which nothing but a search leads to, first for its own name and described in its kind's words", async () => {
    /** A word only one kind of office uses of itself. */
    const kindWords: Readonly<Record<string, string>> = {
      consulting: 'audits',
      logistics: 'freight',
      insurance: 'insurance',
      'it-services': 'managed IT',
      accounting: 'payroll',
    };
    const web = await indexWith();
    const corporations = DECLARED_NETWORKS.filter((network) => network.town === undefined);
    expect(corporations.length).toBeGreaterThanOrEqual(20);
    for (const corporation of corporations) {
      const domain = corporation.site?.domain;
      expect(rankPages(web, corporation.place)[0]?.address, corporation.key).toBe(domain);
      // A search shows one page of results, so it is the description a search reads, not
      // a place on that page, that every office of a kind can count on.
      expect(web.find((page) => page.address === domain)?.description, corporation.key).toContain(
        kindWords[corporation.subtype ?? ''],
      );
    }
  });

  it('reads each homepage for what the site calls itself and says about itself', async () => {
    const campus = await found(CAMPUS_DOMAIN);
    expect(campus?.title).toBe(publisherSite(CAMPUS)?.name);
    expect(campus?.description).toContain('admissions');
  });

  it('reads a homepage somebody rewrote as it now reads', async () => {
    const rewritten = await found(CAMPUS_DOMAIN, [
      patchRow({
        machine_id: campusServerId(),
        content: '<html><head><title>OWNED BY R00T</title></head><body><p>Hacked.</p></body></html>',
      }),
    ]);
    expect(rewritten?.title).toBe('OWNED BY R00T');
    expect(rewritten?.text).toBe('Hacked.');
  });

  it('cannot find a site whose web server will not come up', async () => {
    const bricked = await found(CAMPUS_DOMAIN, [
      patchRow({ machine_id: campusServerId(), path: '/boot/vmlinuz', content: null }),
    ]);
    expect(bricked).toBeUndefined();
  });

  it('cannot find a site whose gateway will not come up', async () => {
    const bricked = await found(CAMPUS_DOMAIN, [
      patchRow({ machine_id: computeApGatewayId(CAMPUS), path: '/boot/vmlinuz', content: null }),
    ]);
    expect(bricked).toBeUndefined();
  });

  it('cannot find a site whose front page was deleted', async () => {
    const deleted = await found(CAMPUS_DOMAIN, [
      patchRow({ machine_id: campusServerId(), content: null }),
    ]);
    expect(deleted).toBeUndefined();
  });

  it('cannot find a site whose web server has been stopped', async () => {
    const stopped = await found(CAMPUS_DOMAIN, [
      patchRow({ machine_id: campusServerId(), path: '/var/run/nginx.pid', content: null }),
    ]);
    expect(stopped).toBeUndefined();
  });

  it('follows a gateway repointed at somebody else, and lists whatever now answers', async () => {
    const elsewhere = await indexedWeb({
      findPatchesForMachines: async () => ({
        data: [
          patchRow({
            machine_id: computeApGatewayId(CAMPUS),
            path: '/etc/iptables/rules.v4',
            // The gateway's own forward table, rewritten to send the web somewhere
            // else — what a player who has rooted the gateway writes.
            content: 'forward 80 to 192.168.200.250:80\n',
          }),
        ],
        error: null,
      }),
      siteAt: async () =>
        servedSite('<html><head><title>Somebody else</title></head><body><p>Mine now.</p></body></html>'),
    });
    expect(elsewhere.find((page) => page.address === CAMPUS_DOMAIN)?.title).toBe('Somebody else');
  });

  it('holds nothing but the sites it found, so a dark one leaves no gap behind', async () => {
    const web = await indexWith([
      patchRow({ machine_id: campusServerId(), path: '/boot/vmlinuz', content: null }),
    ]);
    // Exactly one publisher has gone dark, the unlisted ones are read only to be left out,
    // and every fixed site but findit itself is listed beside them.
    const publishers = DECLARED_NETWORKS.filter((network) => network.site !== undefined).length;
    const unlisted = DECLARED_NETWORKS.filter((network) => network.unlisted === true).length;
    const fixedSites = FIXED_SITES.length - 1;
    expect(web.length).toBe(publishers - 1 - unlisted + fixedSites);
    for (const page of web) {
      expect(page.address).not.toBe('');
      expect(typeof page.title).toBe('string');
    }
  });

  it('replays a whole journal, not only its last line', async () => {
    // Two writes to one machine, and the EARLIER one is what decides: the web server was
    // stopped, and only then was the page rewritten. A reader of the last row alone would
    // list a site that stopped answering before the page it is listing was even written.
    const defacedAfterStopping = await found(CAMPUS_DOMAIN, [
      patchRow({ machine_id: campusServerId(), path: '/var/run/nginx.pid', content: null }),
      patchRow({
        machine_id: campusServerId(),
        content: '<html><head><title>Mine</title></head><body></body></html>',
      }),
    ]);
    expect(defacedAfterStopping).toBeUndefined();
  });

  it('lists a gateway that took over serving the web itself', async () => {
    const takenOver = await indexedWeb({
      findPatchesForMachines: async () => ({
        data: [
          patchRow({
            machine_id: computeApGatewayId(CAMPUS),
            path: '/etc/iptables/rules.v4',
            content: '# nothing forwarded any more\n',
          }),
          patchRow({
            machine_id: computeApGatewayId(CAMPUS),
            path: '/var/run/nginx.pid',
            content: 'nginx 80\n',
          }),
        ],
        error: null,
      }),
      siteAt: async () =>
        servedSite('<html><head><title>Gateway page</title></head><body><p>Served here now.</p></body></html>'),
    });
    expect(takenOver.find((page) => page.address === CAMPUS_DOMAIN)?.title).toBe('Gateway page');
  });

  it('asks for the publishers a few hundred machines at a time, each machine once', async () => {
    // One read names its machines in its request's address, and an address naming every
    // publisher in a city's world is longer than the database's gateway accepts. The
    // single read before the city named 281 machines in 6.7 KB and was answered; with the
    // city, 529 in 12.6 KB were refused.
    const asked: string[][] = [];
    await indexedWeb({
      findPatchesForMachines: async (machineIds) => {
        asked.push([...machineIds]);
        return { data: [], error: null };
      },
      siteAt: async () => null,
    });
    const named = asked.flat();
    expect(asked.length).toBeGreaterThan(1);
    expect(asked.length).toBeLessThan(10);
    expect(new Set(named).size).toBe(named.length);
    expect(named).toEqual(expect.arrayContaining([...siteMachineIds()]));
    for (const machineIds of asked) {
      const address = encodeURIComponent(machineIds.map((id) => `"${id}"`).join(','));
      expect(address.length).toBeLessThanOrEqual(6_000);
    }
  });

  it('serves a rewritten homepage whichever read its machine is asked for in', async () => {
    const reads: string[][] = [];
    const deps = depsWith([], {
      findPatchesForMachines: async (machineIds) => {
        reads.push([...machineIds]);
        return { data: [], error: null };
      },
    });
    await indexedWeb(deps);
    const laterReads = reads.slice(1).flat();
    const publisher = DECLARED_NETWORKS.find((network) => {
      const server = siteServer(network.key);
      return (
        network.site !== undefined &&
        network.unlisted !== true &&
        server !== undefined &&
        laterReads.includes(resolveLanHostIdentity(server, network.key).machineId)
      );
    });
    const server = publisher === undefined ? undefined : siteServer(publisher.key);
    if (publisher?.site === undefined || server === undefined) {
      throw new Error('no read after the first names a listed web server');
    }
    const rewritten = patchRow({
      machine_id: resolveLanHostIdentity(server, publisher.key).machineId,
      content: '<html><head><title>Rewritten Late</title></head><body></body></html>',
    });
    const page = (await indexWith([rewritten])).find(
      (each) => each.address === publisher.site?.domain,
    );
    expect(page?.title).toBe('Rewritten Late');
  });

  it('finds nothing at all when any of its reads fails', async () => {
    let reads = 0;
    const web = await indexedWeb({
      findPatchesForMachines: async () => {
        reads += 1;
        return reads === 2
          ? { data: null, error: new Error('down') }
          : { data: [], error: null };
      },
      siteAt: async () => null,
    });
    expect(web).toEqual([]);
  });

  it('finds nothing at all when the journals cannot be read', async () => {
    const web = await indexedWeb({
      findPatchesForMachines: async () => ({ data: null, error: new Error('down') }),
      siteAt: async () => null,
    });
    expect(web).toEqual([]);
  });
});

/**
 * A search on a server that has already answered one. What the world generated may be
 * kept between searches, but a site somebody touched since must be read as it is served
 * now, and a site whose touches are gone must read as generated again.
 */
describe('a search after an earlier one', () => {
  /** The index, built after a search of the untouched world. */
  const afterAnUntouchedSearch = async (
    rows: readonly MachinePatchRow[],
    overrides: Partial<WebIndexDeps> = {},
  ) => {
    await indexWith();
    return indexedWeb(depsWith(rows, overrides));
  };
  const campusIn = (web: readonly { readonly address: string; readonly title: string }[]) =>
    web.find((page) => page.address === CAMPUS_DOMAIN);

  it('answers the untouched world exactly as the first did', async () => {
    expect(await indexWith()).toEqual(await indexWith());
  });

  it('reads a homepage rewritten since as it now reads', async () => {
    const web = await afterAnUntouchedSearch([
      patchRow({
        machine_id: campusServerId(),
        content: '<html><head><title>Rewritten Since</title></head><body></body></html>',
      }),
    ]);
    expect(campusIn(web)?.title).toBe('Rewritten Since');
  });

  it('cannot find a site whose web server was bricked since', async () => {
    const web = await afterAnUntouchedSearch([
      patchRow({ machine_id: campusServerId(), path: '/boot/vmlinuz', content: null }),
    ]);
    expect(campusIn(web)).toBeUndefined();
  });

  it('cannot find a site whose web server was stopped since', async () => {
    const web = await afterAnUntouchedSearch([
      patchRow({ machine_id: campusServerId(), path: '/var/run/nginx.pid', content: null }),
    ]);
    expect(campusIn(web)).toBeUndefined();
  });

  it('cannot find a site whose gateway was bricked since', async () => {
    const web = await afterAnUntouchedSearch([
      patchRow({ machine_id: computeApGatewayId(CAMPUS), path: '/boot/vmlinuz', content: null }),
    ]);
    expect(campusIn(web)).toBeUndefined();
  });

  it('lists whatever answers behind a gateway repointed since', async () => {
    const web = await afterAnUntouchedSearch(
      [
        patchRow({
          machine_id: computeApGatewayId(CAMPUS),
          path: '/etc/iptables/rules.v4',
          content: 'forward 80 to 192.168.200.250:80\n',
        }),
      ],
      {
        siteAt: async () =>
          servedSite('<html><head><title>Somebody else</title></head><body></body></html>'),
      },
    );
    expect(campusIn(web)?.title).toBe('Somebody else');
  });

  it('reads a site as generated again once its box is restored', async () => {
    await indexWith([
      patchRow({
        machine_id: campusServerId(),
        content: '<html><head><title>Rewritten Before</title></head><body></body></html>',
      }),
    ]);
    expect(campusIn(await indexWith())?.title).toBe(publisherSite(CAMPUS)?.name);
  });
});

/**
 * A player's page: served on a network with no domain, found because it answers on the
 * public web at all. Nobody submits it — being there is enough, and the only way to stay
 * out is to say so in `robots.txt`.
 */

const HOME = 'APT-3B-WIFI';
const HOME_IP = publicAddress(HOME) ?? '';
const HOME_LAN_BOX = '192.168.77.20';

const homeGateway = (content: string): MachinePatchRow =>
  patchRow({ machine_id: computeApGatewayId(HOME), path: '/etc/iptables/rules.v4', content });

/** A home network whose gateway sends the public web to a box on its LAN. */
const HOME_FORWARDING_THE_WEB = homeGateway(`forward 80 to ${HOME_LAN_BOX}:80\n`);

const PLAYER_PAGE =
  '<html><head><title>Ada builds things</title></head><body><p>Robots and gardening.</p></body></html>';

/** Every address the index went on to fetch the ordinary way, in the order it asked. */
const recordingVisits = () => {
  const visited: string[] = [];
  const siteAt = async (publicIp: string) => {
    visited.push(publicIp);
    return servedSite(PLAYER_PAGE);
  };
  return { visited, siteAt };
};

describe("a player's page on the public web", () => {
  it('is listed under the bare address it answers at', async () => {
    const web = await indexedWeb(
      depsWith([HOME_FORWARDING_THE_WEB], {
        siteAt: async (publicIp) => (publicIp === HOME_IP ? servedSite(PLAYER_PAGE) : null),
      }),
    );
    expect(web.find((page) => page.address === HOME_IP)).toEqual({
      address: HOME_IP,
      title: 'Ada builds things',
      description: 'Robots and gardening.',
      text: 'Robots and gardening.',
    });
  });

  it('is titled by its address when it names nothing', async () => {
    const web = await indexedWeb(
      depsWith([HOME_FORWARDING_THE_WEB], {
        siteAt: async () => servedSite('<html><body><p>No title here.</p></body></html>'),
      }),
    );
    expect(web.find((page) => page.address === HOME_IP)?.title).toBe(HOME_IP);
  });

  it('is not there when a visitor to that address would be served nothing', async () => {
    const web = await indexedWeb(
      depsWith([HOME_FORWARDING_THE_WEB], {
        siteAt: async () => null,
      }),
    );
    expect(web.map((page) => page.address)).not.toContain(HOME_IP);
  });

  it('is listed when the gateway serves the page itself', async () => {
    const web = await indexedWeb(
      depsWith(
        [
          homeGateway('# nothing forwarded\n'),
          patchRow({
            machine_id: computeApGatewayId(HOME),
            path: '/var/run/nginx.pid',
            content: 'nginx 80\n',
          }),
        ],
        {
            siteAt: async () => servedSite(PLAYER_PAGE),
        },
      ),
    );
    expect(web.map((page) => page.address)).toContain(HOME_IP);
  });

  it('is never looked for on a network whose gateway serves no web at all', async () => {
    const { visited, siteAt } = recordingVisits();
    const web = await indexedWeb(
      depsWith([], { siteAt }),
    );
    expect(web.map((page) => page.address)).not.toContain(HOME_IP);
    expect(visited).toEqual([]);
  });

  it('is never looked for at a home in another town, whose gateway keeps its web to itself', async () => {
    const homes = DECLARED_NETWORKS.filter(
      (network) => network.town === 'Millbrook' && network.category === 'residential',
    ).map((network) => publicAddress(network.key));
    expect(homes.length).toBeGreaterThan(0);
    const { visited, siteAt } = recordingVisits();
    const web = await indexedWeb(depsWith([], { siteAt }));
    for (const address of homes) {
      expect(visited).not.toContain(address);
      expect(web.map((page) => page.address)).not.toContain(address);
    }
  });

  it('is never looked for behind a gateway that will not come up', async () => {
    const { visited, siteAt } = recordingVisits();
    const web = await indexedWeb(
      depsWith(
        [
          HOME_FORWARDING_THE_WEB,
          patchRow({ machine_id: computeApGatewayId(HOME), path: '/boot/vmlinuz', content: null }),
        ],
        { siteAt },
      ),
    );
    expect(web.map((page) => page.address)).not.toContain(HOME_IP);
    expect(visited).toEqual([]);
  });

  it("reads the players' gateways in the same reads as the publishers'", async () => {
    const asked: string[][] = [];
    await indexedWeb(
      depsWith([], {
        findPatchesForMachines: async (machineIds) => {
          asked.push([...machineIds]);
          return { data: [], error: null };
        },
      }),
    );
    // Exactly the machines a listing can come from: every publisher's, and the gateway of
    // every declared network that publishes nothing. A search costs what the world holds.
    const unpublishedGateways = DECLARED_NETWORKS.filter(
      (network) => network.site === undefined,
    ).map((network) => computeApGatewayId(network.key));
    expect(unpublishedGateways).toContain(computeApGatewayId(HOME));
    expect(asked.flat().sort()).toEqual(
      [...siteMachineIds(), ...unpublishedGateways].sort(),
    );
  });

  it('lists an institution once, by its domain, never again by its address', async () => {
    const campusIp = publisherIp(CAMPUS);
    if (campusIp === undefined) throw new Error('the campus has no address');
    const web = await indexedWeb(
      depsWith([], {
        siteAt: async () => servedSite(PLAYER_PAGE),
      }),
    );
    expect(web.map((page) => page.address)).not.toContain(campusIp);
    expect(web.filter((page) => page.address === CAMPUS_DOMAIN)).toHaveLength(1);
  });

  it('never lists findit among its own results', async () => {
    const finditIp = publicAddress(FINDIT_NETWORK);
    const web = await indexedWeb(
      depsWith(
        [
          patchRow({
            machine_id: computeApGatewayId(FINDIT_NETWORK),
            path: '/etc/iptables/rules.v4',
            content: `forward 80 to ${HOME_LAN_BOX}:80
`,
          }),
        ],
        { siteAt: async () => servedSite(PLAYER_PAGE) },
      ),
    );
    expect(web.map((page) => page.address)).not.toContain(finditIp);
    expect(web.map((page) => page.address)).not.toContain(FINDIT_DOMAIN);
  });

  it('is looked for on every network nobody publishes from, joined or not', async () => {
    // Every network's address is its place in the world, so a page served through any
    // gateway that forwards the web is found there, with no record of who ever joined.
    const unpublished = DECLARED_NETWORKS.filter((network) => network.site === undefined);
    const web = await indexedWeb(
      depsWith(
        unpublished.map((network) =>
          patchRow({
            machine_id: computeApGatewayId(network.key),
            path: '/etc/iptables/rules.v4',
            content: `forward 80 to ${HOME_LAN_BOX}:80
`,
          }),
        ),
        { siteAt: async () => servedSite(PLAYER_PAGE) },
      ),
    );
    expect(unpublished.length).toBeGreaterThan(0);
    expect(web.map((page) => page.address)).toEqual(
      expect.arrayContaining(unpublished.map((network) => publicAddress(network.key))),
    );
  });

  it('never looks for a page on a network the world does not declare', async () => {
    const { visited, siteAt } = recordingVisits();
    await indexedWeb(
      depsWith(
        [
          patchRow({
            machine_id: computeApGatewayId('LEASE-TEST-NET'),
            path: '/etc/iptables/rules.v4',
            content: `forward 80 to ${HOME_LAN_BOX}:80
`,
          }),
        ],
        { siteAt },
      ),
    );
    expect(visited).toEqual([]);
  });

  it('lists the institutions as generated when no journal holds a row', async () => {
    const web = await indexedWeb(
      depsWith([], { findPatchesForMachines: async () => ({ data: null, error: null }) }),
    );
    expect(web.map((page) => page.address)).toContain(CAMPUS_DOMAIN);
  });

});

describe('a site that asks not to be listed', () => {
  const SHUT_OUT = 'User-agent: *\nDisallow: /\n';

  it('never lists a site its town keeps off every search, by its name, its domain or its town', async () => {
    const web = await indexWith();
    const unlisted = DECLARED_NETWORKS.filter((network) => network.unlisted === true);
    expect(unlisted.length).toBeGreaterThan(0);
    for (const network of unlisted) {
      const domain = network.site?.domain ?? '';
      expect(
        web.map((page) => page.address),
        network.essid,
      ).not.toContain(domain);
      const town = network.town === undefined ? [] : [network.town];
      for (const words of [network.site?.name ?? '', network.place, domain, ...town]) {
        expect(
          rankPages(web, words).map((page) => page.address),
          words,
        ).not.toContain(domain);
      }
    }
  });

  it("keeps a player's page out", async () => {
    const web = await indexedWeb(
      depsWith([HOME_FORWARDING_THE_WEB], {
        siteAt: async () => servedSite(PLAYER_PAGE, SHUT_OUT),
      }),
    );
    expect(web.map((page) => page.address)).not.toContain(HOME_IP);
  });

  it("keeps a player's page in when it shuts out only somebody else", async () => {
    const web = await indexedWeb(
      depsWith([HOME_FORWARDING_THE_WEB], {
        siteAt: async () => servedSite(PLAYER_PAGE, 'User-agent: Googlebot\nDisallow: /\n'),
      }),
    );
    expect(web.map((page) => page.address)).toContain(HOME_IP);
  });

  it('keeps an institution out once somebody rewrites its robots.txt', async () => {
    const shut = await found(CAMPUS_DOMAIN, [
      patchRow({
        machine_id: campusServerId(),
        path: '/var/www/html/robots.txt',
        content: SHUT_OUT,
      }),
    ]);
    expect(shut).toBeUndefined();
  });

  it('keeps out an institution whose gateway now sends the web to a page that asks it to', async () => {
    const web = await indexedWeb(
      depsWith(
        [
          patchRow({
            machine_id: computeApGatewayId(CAMPUS),
            path: '/etc/iptables/rules.v4',
            content: 'forward 80 to 192.168.200.250:80\n',
          }),
        ],
        { siteAt: async () => servedSite(PLAYER_PAGE, SHUT_OUT) },
      ),
    );
    expect(web.map((page) => page.address)).not.toContain(CAMPUS_DOMAIN);
  });
});

/**
 * A site that is its own gateway: one box answering the web at its address, with no
 * network behind it. It is listed under its domain, as an institution is, and read as
 * its box is serving it right now.
 */
const HACKADEMY_DOMAIN = 'hackademy.io';
const HACKADEMY_IP = publicAddress(HACKADEMY_NETWORK) ?? '';
const HACKADEMY_BOX = computeApGatewayId(HACKADEMY_NETWORK);

const hackademyRow = (overrides: Partial<MachinePatchRow>): MachinePatchRow =>
  patchRow({ machine_id: HACKADEMY_BOX, ...overrides });

const HACKADEMY_FRONT_PAGE = HACKADEMY_PAGES['index.html'] ?? '';

describe('a site that is its own gateway', () => {
  it('is listed under its domain, called and described as its front page says', async () => {
    const hackademy = await found(HACKADEMY_DOMAIN);
    expect(hackademy?.title).toBe('hackademy.io');
    expect(hackademy?.description).toBe(
      'Tutorials for newcomers: how boxes, networks and the tools that touch them work, a chapter at a time, tried on your own box.',
    );
  });

  it('comes first for its own name', async () => {
    expect(rankPages(await indexWith(), 'hackademy')[0]?.address).toBe(HACKADEMY_DOMAIN);
  });

  it('is found by what a newcomer would ask for', async () => {
    const web = await indexWith();
    for (const words of ['tutorial', 'newcomer']) {
      expect(
        rankPages(web, words).map((page) => page.address),
        words,
      ).toContain(HACKADEMY_DOMAIN);
    }
  });

  it('is found for those words only while its front page still says them', async () => {
    const undescribed = HACKADEMY_FRONT_PAGE.replace(/<meta\b[^>]*>/gi, '');
    expect(undescribed).not.toBe(HACKADEMY_FRONT_PAGE);
    const web = await indexWith([
      hackademyRow({ path: '/var/www/html/index.html', content: undescribed }),
    ]);
    expect(web.map((page) => page.address)).toContain(HACKADEMY_DOMAIN);
    for (const words of ['tutorial', 'newcomer']) {
      expect(
        rankPages(web, words).map((page) => page.address),
        words,
      ).not.toContain(HACKADEMY_DOMAIN);
    }
  });

  it('is listed without being fetched while nobody has touched it', async () => {
    const { visited, siteAt } = recordingVisits();
    const web = await indexedWeb(depsWith([], { siteAt }));
    expect(web.map((page) => page.address)).toContain(HACKADEMY_DOMAIN);
    expect(visited).not.toContain(HACKADEMY_IP);
  });

  it('is read in the same reads as the publishers, each machine once', async () => {
    const asked: string[][] = [];
    await indexedWeb(
      depsWith([], {
        findPatchesForMachines: async (machineIds) => {
          asked.push([...machineIds]);
          return { data: [], error: null };
        },
      }),
    );
    expect(asked.flat().filter((machineId) => machineId === HACKADEMY_BOX)).toHaveLength(1);
  });

  it('reads a front page somebody rewrote as it now reads, without fetching it', async () => {
    const { visited, siteAt } = recordingVisits();
    const web = await indexedWeb(
      depsWith(
        [
          hackademyRow({
            content:
              '<html><head><title>OWNED BY R00T</title></head><body><p>Hacked.</p></body></html>',
          }),
        ],
        { siteAt },
      ),
    );
    const rewritten = web.find((page) => page.address === HACKADEMY_DOMAIN);
    expect(rewritten?.title).toBe('OWNED BY R00T');
    expect(rewritten?.text).toBe('Hacked.');
    expect(visited).not.toContain(HACKADEMY_IP);
  });

  it('is listed as generated still once a visit leaves a line in its log', async () => {
    // Every reader leaves an access.log line on the box, so the box is touched from its
    // first visitor on; a line in a log changes nothing a visitor is served.
    const logged = await found(HACKADEMY_DOMAIN, [
      hackademyRow({
        path: '/var/log/access.log',
        content: '203.0.113.9 - - "GET / HTTP/1.1" 200',
      }),
    ]);
    expect(logged).toEqual(await found(HACKADEMY_DOMAIN));
  });

  it('cannot be found when its box will not come up', async () => {
    expect(
      await found(HACKADEMY_DOMAIN, [hackademyRow({ path: '/boot/vmlinuz', content: null })]),
    ).toBeUndefined();
  });

  it('cannot be found when its web server has been stopped', async () => {
    expect(
      await found(HACKADEMY_DOMAIN, [hackademyRow({ path: '/var/run/nginx.pid', content: null })]),
    ).toBeUndefined();
  });

  it('cannot be found when its front page was deleted', async () => {
    expect(
      await found(HACKADEMY_DOMAIN, [
        hackademyRow({ path: '/var/www/html/index.html', content: null }),
      ]),
    ).toBeUndefined();
  });

  it('is kept out once somebody rewrites its robots.txt to ask', async () => {
    expect(
      await found(HACKADEMY_DOMAIN, [
        hackademyRow({ path: '/var/www/html/robots.txt', content: 'User-agent: *\nDisallow: /\n' }),
      ]),
    ).toBeUndefined();
  });

  it('lists whatever answers at its address once it forwards the web somewhere else', async () => {
    const asked: string[] = [];
    const web = await indexedWeb(
      depsWith(
        [
          hackademyRow({ path: '/var/run/nginx.pid', content: null }),
          hackademyRow({ path: '/etc/iptables/rules.v4', content: 'forward 80 to 10.9.9.9:80\n' }),
        ],
        {
          siteAt: async (publicIp) => {
            asked.push(publicIp);
            return publicIp === HACKADEMY_IP ? servedSite(PLAYER_PAGE) : null;
          },
        },
      ),
    );
    expect(asked).toContain(HACKADEMY_IP);
    expect(web.find((page) => page.address === HACKADEMY_DOMAIN)?.title).toBe('Ada builds things');
  });
});

describe('emailit.io, on the web findit searches', () => {
  it('comes first for anybody who asks for an email address', async () => {
    expect(rankPages(await indexWith(), 'email')[0]?.address).toBe('emailit.io');
  });

  it('is listed by what it says of itself: free email, and how to read it', async () => {
    expect((await found('emailit.io'))?.description).toBe(
      'emailit.io: free email for everybody on the net. Sign up for an address, and read your mail with mail.',
    );
  });
});

describe('chainit.io, on the web findit searches', () => {
  it('comes first for anybody who asks for an explorer', async () => {
    expect(rankPages(await indexWith(), 'explorer')[0]?.address).toBe('chainit.io');
  });

  it.each(['jsc', 'balance'])('is found by anybody who asks about %s', async (query) => {
    expect(rankPages(await indexWith(), query).map((page) => page.address)).toContain('chainit.io');
  });

  it('is listed by what it says of itself: any address, the latest transfers, the richest', async () => {
    expect((await found('chainit.io'))?.description).toBe(
      'Look up any JSC address: its balance and its transfers. The latest transfers on the chain, and the richest addresses.',
    );
  });
});

describe('talkit.io, on the web findit searches', () => {
  it('comes first for anybody who asks for a forum', async () => {
    expect(rankPages(await indexWith(), 'forum')[0]?.address).toBe('talkit.io');
  });

  it('is found by its own name', async () => {
    expect(rankPages(await indexWith(), 'talkit').map((page) => page.address)).toContain(
      'talkit.io',
    );
  });

  it('is listed by what it says of itself: a forum, and how to sign in', async () => {
    expect((await found('talkit.io'))?.description).toBe(
      'A forum for the whole valley: start a thread, or join one. Sign in with your emailit.io account.',
    );
  });
});

describe('hireme.io, on the web findit searches', () => {
  it('comes first for anybody who asks for contract work', async () => {
    expect(rankPages(await indexWith(), 'contract')[0]?.address).toBe('hireme.io');
  });

  it('is found by its own name', async () => {
    expect(rankPages(await indexWith(), 'hireme').map((page) => page.address)).toContain(
      'hireme.io',
    );
  });

  it.each(['job', 'jobs', 'work'])('comes first for anybody who searches for %s', async (query) => {
    expect(rankPages(await indexWith(), query)[0]?.address).toBe('hireme.io');
  });

  it('is listed for anybody who searches for pay', async () => {
    expect(rankPages(await indexWith(), 'pay').map((page) => page.address)).toContain(
      'hireme.io',
    );
  });

  it('is listed by what it says of itself: contract work, how it pays, and how to apply', async () => {
    expect((await found('hireme.io'))?.description).toBe(
      'Freelance jobs for independent IT and security people: contract work that pays in JSC. Apply with your emailit.io address.',
    );
  });
});

describe('valleynews.io, on the web findit searches', () => {
  it('comes first for anybody who asks for the news', async () => {
    expect(rankPages(await indexWith(), 'news')[0]?.address).toBe('valleynews.io');
  });

  it('is found by the valley it covers', async () => {
    expect(rankPages(await indexWith(), 'valley').map((page) => page.address)).toContain(
      'valleynews.io',
    );
  });

  it('is listed by what it says of itself: the valley, its makers and the wider world', async () => {
    expect((await found('valleynews.io'))?.description).toBe(
      'News from Harrow Valley, from the people who build it, and from the wider world of security.',
    );
  });
});

describe('rideit.io, on the web findit searches', () => {
  it('comes first for anybody who asks for a ticket', async () => {
    expect(rankPages(await indexWith(), 'ticket')[0]?.address).toBe('rideit.io');
  });

  it('is found by anybody who wants to travel', async () => {
    expect(rankPages(await indexWith(), 'travel').map((page) => page.address)).toContain(
      'rideit.io',
    );
  });

  it('is listed by what it says of itself: one fare to every town in the valley', async () => {
    expect((await found('rideit.io'))?.description).toBe(
      'Coach and rail tickets to every town in Harrow Valley. One fare, any town.',
    );
  });
});

describe('buyit.io, on the web findit searches', () => {
  it('comes first for anybody who asks for an exploit', async () => {
    expect(rankPages(await indexWith(), 'exploit')[0]?.address).toBe('buyit.io');
  });

  it('is found by anybody looking for a zero-day', async () => {
    expect(rankPages(await indexWith(), 'zero-day').map((page) => page.address)).toContain(
      'buyit.io',
    );
  });

  it('is listed by what it says of itself: modules for holes not yet public, paid in JSC', async () => {
    expect((await found('buyit.io'))?.description).toBe(
      'Zero-day exploit modules for software whose holes are not yet public. Paid in JSC.',
    );
  });
});

describe('whoisit.io, on the web findit searches', () => {
  it('comes first for anybody who asks for people', async () => {
    expect(rankPages(await indexWith(), 'people')[0]?.address).toBe('whoisit.io');
  });

  it('is found by anybody looking for staff or a directory', async () => {
    const index = await indexWith();
    expect(rankPages(index, 'staff').map((page) => page.address)).toContain('whoisit.io');
    expect(rankPages(index, 'directory').map((page) => page.address)).toContain('whoisit.io');
  });

  it('is listed by what it says of itself: who works where in the valley', async () => {
    expect((await found('whoisit.io'))?.description).toBe(
      'The staff directory of Harrow Valley: who works where, their jobs and their work addresses.',
    );
  });
});

describe('the map of the world, on the web findit searches', () => {
  it('comes first for anybody who asks for a map', async () => {
    expect(rankPages(await indexWith(), 'map')[0]?.address).toBe('mapit.io');
  });

  it('is found by the name of the region it draws', async () => {
    expect(rankPages(await indexWith(), 'Harrow Valley').map((page) => page.address)).toContain(
      'mapit.io',
    );
  });
});
