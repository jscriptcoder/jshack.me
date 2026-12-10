/**
 * What buyit.io answers from the ledger: an item page written for its reader, and a
 * module served once its price has arrived.
 *
 * An order is never stored. Its address is made from the reader's key and the release
 * (`orderAddress`), and what has arrived there is read off the public ledger exactly as
 * chainit reads it. The reader is the verified signer, so the page quotes their own
 * address and the module goes only to the identity whose address holds the price:
 * reading the chain never lets anybody claim another's payment.
 *
 * Server-only: a module carries a token made under the deployment secret
 * (`moduleToken.ts`), so this module is reached from the fetch handler alone.
 */

import { z } from 'zod';
import { installedRelease, repoHolds } from '../cve/packageTimeline.js';
import { exactCount } from '../wallet/exactCount.js';
import { handleWalletBalance, type WalletBalanceDeps } from '../wallet/handleWalletBalance.js';
import { catalogueRowFor } from './catalogue.js';
import { releaseModule } from './moduleToken.js';
import { MODULE_PRICES, orderAddress } from './order.js';
import {
  CATALOGUE_PATH,
  ITEM_PATH_PREFIX,
  itemPage,
  MODULE_PATH_PREFIX,
  notOnSalePage,
  owedPage,
} from './pages.js';

const balanceAnswer = z.object({ balance: exactCount });

/** What has arrived at `address`, or null when the ledger could not be read: never a
 *  zero that says nothing was paid when nobody could tell. */
const arrivedAt = async (address: string, deps: WalletBalanceDeps): Promise<number | null> => {
  // A read that failed answers an error, which does not parse as a balance.
  const held = balanceAnswer.safeParse(
    (await handleWalletBalance({ action: 'balance', address }, deps)).body,
  );
  return held.success ? held.data.balance : null;
};

/** What a request at one of the shop's doors gets: a page to serve (`served`), which for
 *  a module is the module or the refusal saying what is owed; nothing at all for a module
 *  the repo does not hold, so the request falls to the box's files like any other path; or
 *  a failure the server reports, having served nothing. */
export type ShopAnswer =
  | { readonly kind: 'served'; readonly content: string }
  | { readonly kind: 'none' }
  | { readonly kind: 'failed'; readonly error: string };

/** The item page of `pkg` for the verified reader on `gameDay`. A package with nothing on
 *  the shelf answers that, reading nothing. */
export const answerItem = async ({
  pkg,
  playerKey,
  gameDay,
  deps,
}: {
  readonly pkg: string;
  readonly playerKey: string;
  readonly gameDay: number;
  readonly deps: WalletBalanceDeps;
}): Promise<ShopAnswer> => {
  const row = catalogueRowFor(pkg, gameDay);
  if (row === undefined) return { kind: 'served', content: notOnSalePage(pkg) };
  const address = orderAddress(playerKey, pkg, row.version);
  const paid = await arrivedAt(address, deps);
  return paid === null
    ? { kind: 'failed', error: 'item_failed' }
    : { kind: 'served', content: itemPage({ row, address, paid }) };
};

/** The module of `pkg` at `version` for the verified reader on `gameDay`. Any release the
 *  repo holds that day can be bought, listed or not, and a paid order is served after its
 *  CVE has published too: the payment bought it, whatever the shelf says now. */
export const answerModule = async ({
  pkg,
  version,
  playerKey,
  gameDay,
  secret,
  deps,
}: {
  readonly pkg: string;
  readonly version: string;
  readonly playerKey: string;
  readonly gameDay: number;
  readonly secret: string | undefined;
  readonly deps: WalletBalanceDeps;
}): Promise<ShopAnswer> => {
  if (!repoHolds(pkg, version, gameDay)) return { kind: 'none' };
  const release = installedRelease(pkg, version, gameDay);
  if (release === undefined) return { kind: 'none' };
  // No secret, no token anybody could check: fail closed rather than sell a dud.
  if (secret === undefined || secret === '') {
    return { kind: 'failed', error: 'mission_secret_missing' };
  }
  const address = orderAddress(playerKey, pkg, version);
  const paid = await arrivedAt(address, deps);
  if (paid === null) return { kind: 'failed', error: 'order_lookup_failed' };
  const price = MODULE_PRICES[release.severity];
  if (paid < price) return { kind: 'served', content: owedPage({ address, paid, price }) };
  const made = releaseModule({ pkg, version, secret, gameDay });
  return made.ok ? { kind: 'served', content: made.module } : { kind: 'none' };
};

/** Which of the shop's own doors a path knocks at: the catalogue, one package's item, or
 *  one release's module. Null for every other path, which the box's files answer. */
export type ShopDoor =
  | { readonly kind: 'catalogue' }
  | { readonly kind: 'item'; readonly pkg: string }
  | { readonly kind: 'module'; readonly pkg: string; readonly version: string };

export const shopDoorOf = (path: string): ShopDoor | null => {
  if (path === CATALOGUE_PATH) return { kind: 'catalogue' };
  if (path.startsWith(ITEM_PATH_PREFIX)) {
    const pkg = path.slice(ITEM_PATH_PREFIX.length);
    return pkg === '' || pkg.includes('/') ? null : { kind: 'item', pkg };
  }
  if (path.startsWith(MODULE_PATH_PREFIX)) {
    // An empty or missing part names no release the repo holds, so the module answer
    // already sends it to the box's files; only a path with too many parts is refused here.
    const [pkg = '', version = '', ...rest] = path.slice(MODULE_PATH_PREFIX.length).split('/');
    return rest.length === 0 ? { kind: 'module', pkg, version } : null;
  }
  return null;
};
