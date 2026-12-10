import { describe, expect, it, vi } from 'vitest';
import { packageTimeline } from '../cve/packageTimeline.js';
import type { WalletBalanceDeps } from '../wallet/handleWalletBalance.js';
import { answerItem, answerModule } from './answer.js';
import { catalogueRowFor } from './catalogue.js';
import { readModuleTokens } from './moduleFile.js';
import { moduleToken, releaseModule } from './moduleToken.js';
import { MODULE_PRICES, orderAddress } from './order.js';
import { itemPage, notOnSalePage, owedPage } from './pages.js';

/**
 * What buyit.io answers from the ledger: an item page quoting the reader's own order
 * address and what has arrived there, and a module served only once the whole price has
 * arrived at that reader's address for that release. Nothing is stored: the address is
 * computed and the payment is its balance.
 */

const BUYER = 'ab'.repeat(32);
const OTHER_BUYER = 'cd'.repeat(32);
const SECRET = 'test-module-secret';
const PACKAGE = 'vsftpd';
const [first, second] = packageTimeline(PACKAGE, 400);
/** Two days before the first release's CVE publishes: it is on the shelf. */
const ON_SHELF = first!.publishedAt - 2;
/** The day its CVE publishes, inside its patch window: nothing is on the shelf. */
const IN_WINDOW = first!.publishedAt;
const PRICE = MODULE_PRICES[first!.severity];

/** A ledger holding `balances` and nothing else, every address read recorded. */
const ledger = (balances: Readonly<Record<string, number>> = {}) => {
  const findBalance = vi.fn<WalletBalanceDeps['findBalance']>(async (address) => ({
    data: balances[address] === undefined ? null : { balance: balances[address], next_sequence: 1 },
    error: null,
  }));
  return { findBalance };
};

const DOWN: WalletBalanceDeps = {
  findBalance: async () => ({ data: null, error: { message: 'down' } }),
};

const paidBy = (buyer: string, amount: number) =>
  ledger({ [orderAddress(buyer, PACKAGE, first!.version)]: amount });

const moduleFor = (
  over: Partial<Parameters<typeof answerModule>[0]> & { readonly deps: WalletBalanceDeps },
) =>
  answerModule({
    pkg: PACKAGE,
    version: first!.version,
    playerKey: BUYER,
    gameDay: ON_SHELF,
    secret: SECRET,
    ...over,
  });

const MODULE = (() => {
  const made = releaseModule({
    pkg: PACKAGE,
    version: first!.version,
    secret: SECRET,
    gameDay: ON_SHELF,
  });
  if (!made.ok) throw new Error(made.error);
  return made.module;
})();

describe('answerItem', () => {
  it('writes the listing for its reader, quoting their order address and what is there', async () => {
    const deps = paidBy(BUYER, 300);
    expect(await answerItem({ pkg: PACKAGE, playerKey: BUYER, gameDay: ON_SHELF, deps })).toEqual({
      kind: 'served',
      content: itemPage({
        row: catalogueRowFor(PACKAGE, ON_SHELF)!,
        address: orderAddress(BUYER, PACKAGE, first!.version),
        paid: 300,
      }),
    });
    expect(deps.findBalance.mock.calls).toEqual([[orderAddress(BUYER, PACKAGE, first!.version)]]);
  });

  it('quotes another reader their own address, never the first one’s payment', async () => {
    const deps = paidBy(BUYER, PRICE);
    expect(
      await answerItem({ pkg: PACKAGE, playerKey: OTHER_BUYER, gameDay: ON_SHELF, deps }),
    ).toEqual({
      kind: 'served',
      content: itemPage({
        row: catalogueRowFor(PACKAGE, ON_SHELF)!,
        address: orderAddress(OTHER_BUYER, PACKAGE, first!.version),
        paid: 0,
      }),
    });
  });

  it('says a package in its patch window has nothing on the shelf, reading no ledger', async () => {
    const deps = ledger();
    expect(await answerItem({ pkg: PACKAGE, playerKey: BUYER, gameDay: IN_WINDOW, deps })).toEqual({
      kind: 'served',
      content: notOnSalePage(PACKAGE),
    });
    expect(deps.findBalance).not.toHaveBeenCalled();
  });

  it('fails when the ledger cannot be read, never a page saying nothing was paid', async () => {
    expect(
      await answerItem({ pkg: PACKAGE, playerKey: BUYER, gameDay: ON_SHELF, deps: DOWN }),
    ).toEqual({ kind: 'failed', error: 'item_failed' });
  });
});

describe('answerModule', () => {
  it('serves the bare module once the whole price has arrived at the reader’s address', async () => {
    expect(await moduleFor({ deps: paidBy(BUYER, PRICE) })).toEqual({
      kind: 'served',
      content: MODULE,
    });
  });

  it('serves a module whose token opens the release under the deployment secret', async () => {
    const answer = await moduleFor({ deps: paidBy(BUYER, PRICE) });
    const content = answer.kind === 'served' ? answer.content : '';
    expect(readModuleTokens(content)).toEqual(new Set([moduleToken(first!.cve, SECRET)]));
  });

  it('serves an overpayment, the excess staying where it was sent', async () => {
    expect((await moduleFor({ deps: paidBy(BUYER, PRICE + 1) })).kind).toBe('served');
  });

  it('refuses a payment one coin short, saying how much is owed and where', async () => {
    expect(await moduleFor({ deps: paidBy(BUYER, PRICE - 1) })).toEqual({
      kind: 'served',
      content: owedPage({
        address: orderAddress(BUYER, PACKAGE, first!.version),
        paid: PRICE - 1,
        price: PRICE,
      }),
    });
  });

  it('refuses another identity asking for the same path, quoting its own address', async () => {
    expect(await moduleFor({ playerKey: OTHER_BUYER, deps: paidBy(BUYER, PRICE) })).toEqual({
      kind: 'served',
      content: owedPage({
        address: orderAddress(OTHER_BUYER, PACKAGE, first!.version),
        paid: 0,
        price: PRICE,
      }),
    });
  });

  it('still serves a paid order after the release’s CVE has published', async () => {
    expect((await moduleFor({ gameDay: IN_WINDOW, deps: paidBy(BUYER, PRICE) })).kind).toBe(
      'served',
    );
  });

  it('serves an older release the repo still holds, priced by its own severity', async () => {
    const shipped = first!.publishedAt + first!.patchDelay;
    expect(await moduleFor({ gameDay: shipped + 1, deps: paidBy(BUYER, PRICE) })).toEqual({
      kind: 'served',
      content: MODULE,
    });
  });

  it('knows nothing of a release the repo has not shipped yet', async () => {
    // Inside the first release's patch window its fix exists in the history but not
    // in the repo, so nobody can be running it.
    const deps = ledger({ [orderAddress(BUYER, PACKAGE, second!.version)]: 99_999 });
    expect(await moduleFor({ version: second!.version, gameDay: IN_WINDOW, deps })).toEqual({
      kind: 'none',
    });
    expect(deps.findBalance).not.toHaveBeenCalled();
  });

  it('knows nothing of a version the package never had, nor of a package with no history', async () => {
    expect(await moduleFor({ version: '0.0.1', deps: ledger() })).toEqual({ kind: 'none' });
    expect(await moduleFor({ pkg: 'left-pad', deps: ledger() })).toEqual({ kind: 'none' });
  });

  it('fails closed without a deployment secret, reading no ledger', async () => {
    const deps = paidBy(BUYER, PRICE);
    expect(await moduleFor({ secret: undefined, deps })).toEqual({
      kind: 'failed',
      error: 'mission_secret_missing',
    });
    expect(deps.findBalance).not.toHaveBeenCalled();
  });

  it('fails closed on an empty secret as on a missing one', async () => {
    expect(await moduleFor({ secret: '', deps: paidBy(BUYER, PRICE) })).toEqual({
      kind: 'failed',
      error: 'mission_secret_missing',
    });
  });

  it('fails when the ledger cannot be read', async () => {
    expect(await moduleFor({ deps: DOWN })).toEqual({
      kind: 'failed',
      error: 'order_lookup_failed',
    });
  });
});
