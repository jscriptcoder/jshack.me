/**
 * The places the public web shows of each town: the ones that publish a site a search
 * would list. mapit.io draws them and whoisit.io lists their staff, both from here, so the
 * two can never disagree about which places a town has.
 *
 * A home publishes nothing, and a site that asks crawlers to stay away is left to be found
 * the way it always was: by a lead, the council's directory or a supplier's invoice.
 */

import {
  DECLARED_NETWORKS,
  TOWNS,
  type DeclaredNetwork,
  type SizeClass,
  type WorldTown,
} from './world.js';

/** A network the public web shows: one that publishes a site. */
export type ListedPlace = DeclaredNetwork & { readonly site: NonNullable<DeclaredNetwork['site']> };

/** The sizes of town, the biggest first: the order a legend lists them in. */
const SIZES_LARGEST_FIRST: readonly SizeClass[] = ['city', 'town', 'village'];

/** Every town, cities first, then towns, then villages; within a size, in the order
 *  the world declared them. */
export const townsBySize = (): readonly WorldTown[] =>
  SIZES_LARGEST_FIRST.flatMap((size) => TOWNS.filter((town) => town.size === size));

/** The places of `town` the public web shows, in the order the town declares them. */
export const listedPlacesIn = (town: WorldTown): readonly ListedPlace[] =>
  DECLARED_NETWORKS.filter(
    (network): network is ListedPlace =>
      network.town === town.name && network.site !== undefined && network.unlisted !== true,
  );

/** What kind of place it is: the kind of shop or practice where it has one, and
 *  otherwise the category every network has. */
export const kindOf = (place: ListedPlace): string => place.subtype ?? place.category;
