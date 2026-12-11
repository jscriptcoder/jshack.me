/**
 * whoisit.io's roll of players: every emailit handle, and the town the player who opened it
 * stands in now. A handle is the one public name a player has, and the town says where to
 * go looking for them, never which network or address: traces and `whois` stay the precise
 * way.
 *
 * A handle is listed under the player who opened it, the only player the store ties it to,
 * whoever holds its password now. A player who opened three is listed three times, all in
 * one town, and nobody is left off: a fresh handle cannot hide where its owner stands.
 *
 * SERVER ONLY by discipline, as hireme's roll is: the page is answered by a function, so a
 * root on whoisit.io can deface the front page but cannot take a name off the roll.
 */

import { z } from 'zod';
import { EMAILIT_DOMAIN } from '../generation/fixedSites.js';
import { escapeHtml } from '../findit/page.js';
import { standingTown } from '../network/playerLocation.js';
import { page } from './pages.js';

/** Every emailit account with the key of the player who opened it, and every stored
 *  location, as the store keeps them. */
export type ReadPlayers = () => Promise<{ readonly data: unknown; readonly error: unknown }>;

const storeSchema = z.object({
  accounts: z.array(z.object({ handle: z.string(), signed_up_by: z.string() })),
  locations: z.array(z.object({ owner_key: z.string(), town: z.string() })),
});

type Player = { readonly handle: string; readonly town: string };

const rollOf = ({ accounts, locations }: z.infer<typeof storeSchema>): readonly Player[] => {
  const ridden = new Map(locations.map((location) => [location.owner_key, location]));
  return accounts
    .map((account) => ({
      handle: account.handle,
      town: standingTown(ridden.get(account.signed_up_by) ?? null, account.signed_up_by),
    }))
    .sort((left, right) => (left.handle < right.handle ? -1 : 1));
};

const rowOf = ({ handle, town }: Player): string =>
  `<tr><td>${escapeHtml(handle)}@${EMAILIT_DOMAIN}</td><td>${escapeHtml(town)}</td></tr>`;

const playersPage = (roll: readonly Player[]): string =>
  page(
    ['<title>Players - whoisit.io</title>'],
    [
      '<h1>Players</h1>',
      ...(roll.length === 0
        ? ['<p>No players yet.</p>']
        : ['<table>', ...roll.map(rowOf), '</table>']),
      '<p><a href="/">whoisit.io</a></p>',
    ],
  );

/** The roll's page, or null when the store failed or answered what is not a roll. */
export const answerPlayers = async (readPlayers: ReadPlayers): Promise<string | null> => {
  const reply = await readPlayers();
  const store = storeSchema.safeParse(reply.data);
  return reply.error || !store.success ? null : playersPage(rollOf(store.data));
};
