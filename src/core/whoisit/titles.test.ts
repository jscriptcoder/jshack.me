import { describe, expect, it } from 'vitest';
import { DECLARED_NETWORKS, type DeclaredNetwork } from '../generation/world.js';
import { peopleOn, type MailPerson } from '../generation/networkMail.js';
import { roleOfHostname } from '../generation/pools/hostnames.js';
import { DRAWN_ROLES } from '../generation/machineRole.js';
import { NETWORK_CATEGORIES } from '../generation/pools/essidCatalog.js';
import { jobTitle, TITLES_BY_CATEGORY, TITLES_BY_ROLE } from './titles.js';

/**
 * A person in the directory has a job: the one their place gives a person at a desk, or
 * the one the machine they look after gives them anywhere.
 */

type Staffed = { readonly network: DeclaredNetwork; readonly person: MailPerson };

/** Everybody on every network that publishes a site, with where they work. */
const everybody: readonly Staffed[] = DECLARED_NETWORKS.filter(
  (network) => network.site !== undefined,
).flatMap((network) => peopleOn(network.key).map((person) => ({ network, person })));

const titleOf = ({ network, person }: Staffed): string =>
  jobTitle({ essid: network.key, host: person.host });

const at = (category: string, role: string): Staffed => {
  const found = everybody.find(
    ({ network, person }) =>
      network.category === category && roleOfHostname(person.host.hostname) === role,
  );
  if (found === undefined) throw new Error(`nobody at a ${category} keeps a ${role}`);
  return found;
};

describe('a job title', () => {
  it('is one of the jobs of their kind of place, for a person at a desk', () => {
    expect(TITLES_BY_CATEGORY.cafe).toContain(titleOf(at('cafe', 'workstation')));
    expect(TITLES_BY_CATEGORY.healthcare).toContain(titleOf(at('healthcare', 'workstation')));
  });

  it('is the job of the machine they look after, whatever the place', () => {
    expect(TITLES_BY_ROLE.webserver).toContain(titleOf(at('cafe', 'webserver')));
    expect(TITLES_BY_ROLE.webserver).toContain(titleOf(at('healthcare', 'webserver')));
    expect(TITLES_BY_ROLE.iot).toContain(titleOf(at('retail', 'iot')));
  });

  it('is the same every time anybody reads it', () => {
    const person = at('corporate', 'workstation');
    expect(titleOf(person)).toBe(titleOf(person));
  });

  it('differs between people at one kind of desk, so a place is not all one job', () => {
    const titles = new Set(
      everybody
        .filter(
          ({ network, person }) =>
            network.category === 'cafe' && roleOfHostname(person.host.hostname) === 'workstation',
        )
        .map(titleOf),
    );
    expect(titles.size).toBeGreaterThan(1);
  });

  it('is given to everybody, at every kind of place and machine', () => {
    for (const staffed of everybody) {
      expect(titleOf(staffed)).not.toBe('');
    }
    for (const category of NETWORK_CATEGORIES) {
      expect(TITLES_BY_CATEGORY[category].length).toBeGreaterThan(0);
    }
    for (const role of DRAWN_ROLES.filter((drawn) => drawn !== 'workstation')) {
      expect(TITLES_BY_ROLE[role].length).toBeGreaterThan(0);
    }
  });
});
