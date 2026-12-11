/**
 * The jobs whoisit.io gives the valley's people.
 *
 * A person at a desk does the work of their place, so their title comes from what kind
 * of place it is. Anybody else holds an account on one of the place's machines, and the
 * machine says what they do there, the same at a café as at a clinic: whoever looks after
 * the web server is its web developer. A title is a lead of its own, then: it says whose
 * login is likely to run which box.
 *
 * Drawn per person on a stream of their own, so the title is the same on every read and
 * adding a title to a list moves nobody at any other kind of place.
 */

import type { LanHost } from '../generation/generateHomeLan.js';
import type { DrawnRole } from '../generation/machineRole.js';
import type { NetworkCategory } from '../generation/pools/essidCatalog.js';
import { roleOfHostname } from '../generation/pools/hostnames.js';
import { networkPersona } from '../generation/persona.js';
import { createPrng } from '../generation/prng.js';

/** What a person at a desk does, by the kind of place the desk is in. */
export const TITLES_BY_CATEGORY: Readonly<Record<NetworkCategory, readonly string[]>> = {
  corporate: [
    'Account Manager',
    'Analyst',
    'Project Manager',
    'Accountant',
    'Sales Executive',
    'Office Administrator',
  ],
  cafe: ['Barista', 'Shift Manager', 'Owner', 'Head Baker', 'Front of House'],
  residential: ['Resident'],
  university: [
    'Lecturer',
    'Research Fellow',
    'Lab Technician',
    'Postgraduate Researcher',
    'Registrar',
  ],
  public: ['Librarian', 'Duty Manager', 'Information Officer', 'Volunteer Coordinator'],
  iot: ['Resident'],
  hacker: ['Member', 'Organiser'],
  government: ['Clerk', 'Case Officer', 'Planning Officer', 'Records Officer', 'Councillor'],
  retail: ['Store Manager', 'Sales Assistant', 'Stock Controller', 'Cashier', 'Buyer'],
  healthcare: ['GP', 'Practice Nurse', 'Receptionist', 'Practice Manager', 'Pharmacist'],
};

/** What a person does whose account is on one of the place's machines, by what the
 *  machine is for. A workstation is a desk, so its job is the place's. */
export const TITLES_BY_ROLE: Readonly<
  Record<Exclude<DrawnRole, 'workstation'>, readonly string[]>
> = {
  iot: ['Facilities Manager', 'Building Services Technician', 'Maintenance Engineer'],
  webserver: ['Web Developer', 'Webmaster', 'DevOps Engineer'],
  fileserver: ['Office Manager', 'IT Administrator', 'Records Manager'],
  database: ['Database Administrator', 'Data Analyst'],
  mailserver: ['IT Administrator', 'Systems Administrator'],
  dns: ['Network Administrator', 'Systems Administrator'],
};

/** The job of the person whose account is on `host` at the network `essid`. */
export const jobTitle = ({
  essid,
  host,
}: {
  readonly essid: string;
  readonly host: LanHost;
}): string => {
  const role = roleOfHostname(host.hostname);
  const titles =
    role === undefined || role === 'workstation'
      ? TITLES_BY_CATEGORY[networkPersona(essid).category]
      : TITLES_BY_ROLE[role];
  return createPrng(`whoisit-title-${essid}-${host.ip}`).pick(titles);
};
