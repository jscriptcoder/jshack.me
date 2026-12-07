import { describe, expect, it } from 'vitest';
import { answerContractors } from './contractors.js';

/**
 * hireme.io's roll of contractors: the handles with the most work behind them, as the store
 * ranks them, each shown with the rank its standing earns and the jobs it completed.
 */

type Row = { readonly handle: string; readonly completed: number; readonly dropped: number };

const rollOf =
  (rows: unknown, error: unknown = null) =>
  () =>
    Promise.resolve({ data: rows, error });

const row = (overrides: Partial<Row> = {}): Row => ({
  handle: 'neo',
  completed: 4,
  dropped: 0,
  ...overrides,
});

const pageOf = async (rows: unknown) => {
  const page = await answerContractors(rollOf(rows));
  if (page === null) throw new Error('the roll was not answered');
  return new DOMParser().parseFromString(page, 'text/html');
};

const linesOf = async (rows: unknown) =>
  [...(await pageOf(rows)).querySelectorAll('ul > li')].map((line) => line.textContent);

describe("hireme.io's roll of contractors", () => {
  it('is titled and headed as the roll', async () => {
    const page = await pageOf([row()]);

    expect(page.title).toBe('hireme.io - top contractors');
    expect(page.querySelector('h1')?.textContent).toBe('Top contractors');
  });

  it('lists each contractor by position, mailbox, rank and jobs completed, in the order given', async () => {
    expect(
      await linesOf([
        row({ handle: 'trinity', completed: 12, dropped: 1 }),
        row({ handle: 'neo', completed: 5, dropped: 0 }),
        row({ handle: 'morpheus', completed: 2, dropped: 0 }),
      ]),
    ).toEqual([
      '1. trinity@emailit.io · trusted · 12 contracts completed',
      '2. neo@emailit.io · known · 5 contracts completed',
      '3. morpheus@emailit.io · unknown · 2 contracts completed',
    ]);
  });

  it('ranks by standing, so drops pull a contractor below the jobs it completed', async () => {
    expect(await linesOf([row({ handle: 'switch', completed: 9, dropped: 2 })])).toEqual([
      '1. switch@emailit.io · known · 9 contracts completed',
    ]);
  });

  it('says one contract in the singular', async () => {
    expect(await linesOf([row({ handle: 'tank', completed: 1, dropped: 0 })])).toEqual([
      '1. tank@emailit.io · unknown · 1 contract completed',
    ]);
  });

  it('escapes a handle rather than reading it as markup', async () => {
    const page = await pageOf([row({ handle: '<b>dozer</b>' })]);

    expect(page.querySelector('b')).toBeNull();
    expect(page.querySelector('li')?.textContent).toContain('<b>dozer</b>@emailit.io');
  });

  it('says nobody is listed when the roll is empty', async () => {
    const page = await pageOf([]);

    expect(page.querySelector('li')).toBeNull();
    expect(page.body.textContent).toContain('No contractors yet.');
  });

  it('does not say the roll is empty when somebody is on it', async () => {
    expect((await pageOf([row()])).body.textContent).not.toContain('No contractors yet.');
  });

  it('answers nothing when the store fails', async () => {
    expect(await answerContractors(rollOf(null, new Error('down')))).toBeNull();
  });

  it('answers nothing when the store answers what is not a roll', async () => {
    expect(await answerContractors(rollOf([{ handle: 'neo' }]))).toBeNull();
    expect(await answerContractors(rollOf(null))).toBeNull();
  });
});
