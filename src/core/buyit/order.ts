/**
 * What a module costs at buyit.io, and where it is paid.
 *
 * The price follows the severity alone: it is what decides the tier a module grants, so
 * it is what the buyer is paying for. Each step doubles. For scale, a mission pays
 * §500–§4,000 a job (docs/missions-architecture.md).
 *
 * A module is paid to an address made for the buyer and the release, as a rideit fare is
 * paid to one made for the traveller and their trip. Nobody holds its key, so the coins
 * never move again: the price is burned. Buying a release twice gains nothing, since
 * every copy of a module carries the same token, so one address per buyer per release is
 * all an order needs, and nothing about it is stored: what has arrived there is the order.
 */

import { sha256 } from '@noble/hashes/sha2.js';
import type { CveSeverity } from '../cve/packageTimeline.js';
import { bytesToHex } from '../identity/hex.js';

export const MODULE_PRICES: Readonly<Record<CveSeverity, number>> = {
  low: 400,
  medium: 800,
  high: 1600,
  critical: 3200,
};

/** How many hex characters of the hash an order address keeps, as many as a wallet's. */
const ORDER_ADDRESS_HASH_LENGTH = 40;

/** Where `playerKey` pays for the module of `pkg` at `version`. */
export const orderAddress = (playerKey: string, pkg: string, version: string): string => {
  const hash = sha256(new TextEncoder().encode(`buyit-order-${playerKey}-${pkg}-${version}`));
  return `jsc${bytesToHex(hash).slice(0, ORDER_ADDRESS_HASH_LENGTH)}`;
};
