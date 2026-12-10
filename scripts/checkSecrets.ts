/**
 * Fails the build if any uncrackable or white-hat password, or any server-only key
 * derivation, appears in `dist/`.
 *
 * The game ships the uncrackable pool as md5s only, so a player who digs through the
 * bundle finds hashes to crack, exactly as they would in-game, rather than the answer
 * key to every door that holds. The white-hat words ship the same way, since a client hands
 * each over only in a briefing. Lint forbids the one import that would undo that
 * (`__plaintext.js`); this checks the outcome itself, whatever route a word took.
 *
 * The contract keys and exploit-module tokens are derived on the server from public numbers
 * and CVE ids under the deployment secret. Their derivations must never ship: from them a
 * client could mint a key, a passphrase or a module, or read where a key sits. No lint rule
 * can say which modules reach the client, so this checks the outcome here too, by strings
 * each derivation's own code holds.
 *
 * Runs first in `postbuild`, before the timing budgets: it is deterministic, and a
 * leak is the louder failure.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { MODULE_TOKEN_MARKERS } from '../src/core/buyit/moduleToken.js';
import { MISSION_SECRET_MARKERS } from '../src/core/missions/missionSecret.js';
import { UNCRACKABLE_PASSWORDS, WHITE_HAT_PASSWORDS } from '../src/core/secrets/__plaintext.js';
import { findSecretLeaks } from '../src/core/secrets/findSecretLeaks.js';

const ROOT = join(import.meta.dirname, '..');
const DIST_DIR = join(ROOT, 'dist');

const files = readdirSync(DIST_DIR, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => {
    const fullPath = join(entry.parentPath, entry.name);
    return {
      path: relative(ROOT, fullPath).replaceAll('\\', '/'),
      content: readFileSync(fullPath, 'utf8'),
    };
  });

const HELD_BACK = [...UNCRACKABLE_PASSWORDS, ...WHITE_HAT_PASSWORDS];
const SERVER_ONLY = [...MISSION_SECRET_MARKERS, ...MODULE_TOKEN_MARKERS];

const passwordLeaks = findSecretLeaks(HELD_BACK, files);
const derivationLeaks = findSecretLeaks(SERVER_ONLY, files);
passwordLeaks.forEach(({ word, path }) => {
  console.error(`FAIL secrets: held-back password "${word}" is in ${path}`);
});
derivationLeaks.forEach(({ word, path }) => {
  console.error(`FAIL secrets: server-only key derivation ("${word}") is in ${path}`);
});
if (passwordLeaks.length > 0 || derivationLeaks.length > 0) {
  console.error(
    'checkSecrets: the bundle must carry the uncrackable and white-hat pools as hashes only, ' +
      'and no contract-key or module-token derivation',
  );
  process.exit(1);
}
console.log(
  `ok   secrets: none of ${HELD_BACK.length} uncrackable and white-hat passwords, nor of ` +
    `${SERVER_ONLY.length} server-only derivation markers, in ${files.length} built files`,
);
