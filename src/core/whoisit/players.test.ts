import { describe, expect, it } from 'vitest';
import { startingTown } from '../generation/startingTown.js';
import { TOWNS } from '../generation/world.js';
import { answerPlayers } from './players.js';

/**
 * whoisit.io's roll of players: every emailit handle, and the town the player who opened it
 * stands in now. The store answers the accounts and the locations; the roll joins them, and
 * a player who has never ridden stands where their key starts them.
 */

type Account = { readonly handle: string; readonly signed_up_by: string };
type Location = { readonly owner_key: string; readonly town: string };

const NEO_KEY = 'a1'.repeat(32);
const TRINITY_KEY = 'b2'.repeat(32);

/** A town other than `town`, so a ridden town is never mistaken for a starting one. */
const townOtherThan = (town: string): string =>
  TOWNS.find((candidate) => candidate.name !== town)?.name ?? '';

const readOf =
  (data: unknown, error: unknown = null) =>
  () =>
    Promise.resolve({ data, error });

const storeOf = (
  accounts: readonly Account[],
  locations: readonly Location[] = [],
): { readonly accounts: readonly Account[]; readonly locations: readonly Location[] } => ({
  accounts,
  locations,
});

const pageOf = async (store: unknown) => {
  const page = await answerPlayers(readOf(store));
  if (page === null) throw new Error('the roll was not answered');
  return page;
};

const parsedOf = async (store: unknown) =>
  new DOMParser().parseFromString(await pageOf(store), 'text/html');

/** The roll's rows, a cell per column. */
const rowsOf = async (store: unknown) =>
  [...(await parsedOf(store)).querySelectorAll('tr')].map((row) =>
    [...row.cells].map((cell) => (cell.textContent ?? '').trim()),
  );

describe("whoisit.io's roll of players", () => {
  it('is titled and headed as the roll', async () => {
    const page = await parsedOf(storeOf([{ handle: 'neo', signed_up_by: NEO_KEY }]));

    expect(page.title).toBe('Players - whoisit.io');
    expect(page.querySelector('h1')?.textContent).toBe('Players');
  });

  it("lists every handle as its mailbox, with the town its opener's key starts them in", async () => {
    expect(await rowsOf(storeOf([{ handle: 'neo', signed_up_by: NEO_KEY }]))).toEqual([
      ['neo@emailit.io', startingTown(NEO_KEY)],
    ]);
  });

  it('puts a player who has ridden in the town they rode to', async () => {
    const rodeTo = townOtherThan(startingTown(NEO_KEY));

    expect(
      await rowsOf(
        storeOf([{ handle: 'neo', signed_up_by: NEO_KEY }], [{ owner_key: NEO_KEY, town: rodeTo }]),
      ),
    ).toEqual([['neo@emailit.io', rodeTo]]);
  });

  it('sorts the roll by handle, whatever order the store answers in', async () => {
    const rows = await rowsOf(
      storeOf([
        { handle: 'trinity', signed_up_by: TRINITY_KEY },
        { handle: 'morpheus', signed_up_by: NEO_KEY },
        { handle: 'neo', signed_up_by: NEO_KEY },
      ]),
    );

    expect(rows.map(([mailbox]) => mailbox)).toEqual([
      'morpheus@emailit.io',
      'neo@emailit.io',
      'trinity@emailit.io',
    ]);
  });

  it('lists every handle a player opened, each in the town that player stands in', async () => {
    const rodeTo = townOtherThan(startingTown(NEO_KEY));

    expect(
      await rowsOf(
        storeOf(
          [
            { handle: 'neo', signed_up_by: NEO_KEY },
            { handle: 'anderson', signed_up_by: NEO_KEY },
            { handle: 'trinity', signed_up_by: TRINITY_KEY },
          ],
          [{ owner_key: NEO_KEY, town: rodeTo }],
        ),
      ),
    ).toEqual([
      ['anderson@emailit.io', rodeTo],
      ['neo@emailit.io', rodeTo],
      ['trinity@emailit.io', startingTown(TRINITY_KEY)],
    ]);
  });

  it('never prints the key of the player behind a handle', async () => {
    const page = await pageOf(
      storeOf([{ handle: 'neo', signed_up_by: NEO_KEY }], [{ owner_key: NEO_KEY, town: 'Ely' }]),
    );

    expect(page).not.toContain(NEO_KEY);
  });

  it('says so when nobody has a mailbox yet', async () => {
    const page = await parsedOf(storeOf([]));

    expect(page.querySelectorAll('tr')).toHaveLength(0);
    expect(page.body.textContent).toContain('No players yet.');
  });

  it('links back to the front page', async () => {
    const links = [...(await parsedOf(storeOf([]))).querySelectorAll('a')].map(
      (link) => `${link.textContent ?? ''} -> ${link.getAttribute('href') ?? ''}`,
    );

    expect(links).toEqual(['whoisit.io -> /']);
  });

  it('escapes a handle rather than reading it as markup', async () => {
    const rows = await rowsOf(storeOf([{ handle: '<b>dozer</b>', signed_up_by: NEO_KEY }]));

    expect(rows[0]?.[0]).toBe('<b>dozer</b>@emailit.io');
  });

  it.each([
    ['the store failed', null, { message: 'connection refused' }],
    ['the store answered what is not a roll', [{ handle: 'neo' }], null],
    ['an account names no opener', { accounts: [{ handle: 'neo' }], locations: [] }, null],
  ])('answers no page when %s', async (_case, data, error) => {
    expect(await answerPlayers(readOf(data, error))).toBeNull();
  });
});
