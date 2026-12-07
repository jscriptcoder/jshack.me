/**
 * hireme.io's roll of contractors: the handles with the most work behind them, public to
 * anyone who asks for `/contractors`. The store ranks them and keeps the best; this page shows
 * each with the rank its standing earns and the jobs it completed. Nothing on it explains the
 * ranks: a famous contractor is a known mailbox, and behind it a board worth taking over.
 *
 * SERVER ONLY by discipline, as the board is: the page is answered by a function, so a root on
 * hireme.io can deface the front page but cannot put a name on the roll.
 */

import { z } from 'zod';
import { EMAILIT_DOMAIN } from '../generation/fixedSites.js';
import { escapeHtml } from '../findit/page.js';
import { hiremePage } from './pages.js';
import { rankOf } from './standing.js';

/** The roll as the store keeps it, best first. */
export type ReadContractors = () => Promise<{ readonly data: unknown; readonly error: unknown }>;

const rollSchema = z.array(
  z.object({
    handle: z.string(),
    completed: z.number().int(),
    dropped: z.number().int(),
  }),
);

type Contractor = z.infer<typeof rollSchema>[number];

const lineOf = (contractor: Contractor, index: number): string => {
  const { handle, completed } = contractor;
  const jobs = `${completed} ${completed === 1 ? 'contract' : 'contracts'} completed`;
  return `<li>${index + 1}. ${escapeHtml(handle)}@${EMAILIT_DOMAIN} · ${rankOf(contractor).name} · ${jobs}</li>`;
};

const contractorsPage = (roll: readonly Contractor[]): string =>
  hiremePage('hireme.io - top contractors', [
    '<h1>Top contractors</h1>',
    ...(roll.length === 0
      ? ['<p>No contractors yet.</p>']
      : ['<ul>', ...roll.map(lineOf), '</ul>']),
  ]);

/** The roll's page, or null when the store failed or answered what is not a roll. */
export const answerContractors = async (
  readContractors: ReadContractors,
): Promise<string | null> => {
  const reply = await readContractors();
  const roll = rollSchema.safeParse(reply.data);
  return reply.error || !roll.success ? null : contractorsPage(roll.data);
};
