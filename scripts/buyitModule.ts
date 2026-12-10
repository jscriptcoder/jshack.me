// Prints the exploit module for one release of a package, as buyit.io will sell it: the
// operator's way to hand a player a zero-day, and to stage one for a test or a browser run.
// Save what it prints under `~/.msf4/modules/` in the home of the account that fires with it.
//
// Any release the world has reached today counts, published or not, as at the shop.
//
// Usage (local):
//   npx dotenv -e .env.development.local -- npx tsx scripts/buyitModule.ts openssh-server 9.8.2
//
// In production the operator supplies production's MISSION_KEY_SECRET, so the module works
// there and nowhere else. The secret is never printed; only the token derived from it.
//
// Exits 0 with the module on stdout; 2 on a bad order (an unknown package, a version that is
// not one of its releases) or a missing secret.

import { releaseModule } from '../src/core/buyit/moduleToken.js';
import { gameDayAt } from '../src/core/cve/worldClock.js';
import { asEpochMs } from '../src/core/types.js';

const [pkg, version] = process.argv.slice(2);
if (pkg === undefined || version === undefined) {
  console.error('usage: buyitModule.ts <package> <version>');
  process.exit(2);
}

const secret = process.env.MISSION_KEY_SECRET;
if (secret === undefined || secret === '') {
  console.error('MISSION_KEY_SECRET is not set');
  process.exit(2);
}

const made = releaseModule({ pkg, version, secret, gameDay: gameDayAt(asEpochMs(Date.now())) });
if (!made.ok) {
  console.error(made.error);
  process.exit(2);
}
process.stdout.write(made.module);
