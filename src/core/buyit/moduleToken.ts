/**
 * The token that makes an exploit module real.
 *
 * SERVER ONLY, like `missions/missionSecret.ts`: only the server's exploit doors (through
 * `heldModules.ts`) and `scripts/` import it, never a command, and `scripts/checkSecrets.ts`
 * fails any build whose `dist/` carries one of `MODULE_TOKEN_MARKERS`. The token is an
 * HMAC-SHA256 of the CVE id under the deployment's
 * mission secret, so it cannot be made from the bundle, and dev and prod hold different
 * secrets, so a module made on one never opens a box on the other. The message carries
 * its own prefix, so no other derivation under the same secret can produce a token.
 *
 * The token is the same for every buyer of a release. That is deliberate: whoever holds
 * the file holds the exploit, as whoever holds a wallet key holds the coins.
 */

import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { packageTimeline, type HeldModule } from '../cve/packageTimeline.js';
import { formatModule } from './moduleFile.js';

const encodeUtf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

/** What the hashed message starts with, so no other derivation under the secret collides. */
const TOKEN_MESSAGE_PREFIX = 'buyit-module:';

/** Strings only this module's code holds: a built file carrying one carries the derivation. */
export const MODULE_TOKEN_MARKERS: readonly string[] = [TOKEN_MESSAGE_PREFIX];

/** The token a module for `cve` carries, under this deployment's secret. */
export const moduleToken = (cve: string, secret: string): string =>
  bytesToHex(hmac(sha256, encodeUtf8(secret), encodeUtf8(`${TOKEN_MESSAGE_PREFIX}${cve}`)));

/** What the tokens found on a caller's box open: a CVE is held when its own token is
 *  among them. Answered per CVE the door asks about, so no token is ever decoded. */
export const heldModulesFrom =
  (tokens: ReadonlySet<string>, secret: string): HeldModule =>
  (cve) =>
    tokens.has(moduleToken(cve, secret));

export type ReleaseModule =
  | { readonly ok: true; readonly module: string }
  | { readonly ok: false; readonly error: string };

/** The whole module file for one release of `pkg`, as buyit.io serves it: any release the
 *  world has reached by `gameDay`, published or not. */
export const releaseModule = ({
  pkg,
  version,
  secret,
  gameDay,
}: {
  readonly pkg: string;
  readonly version: string;
  readonly secret: string;
  readonly gameDay: number;
}): ReleaseModule => {
  const timeline = packageTimeline(pkg, gameDay);
  if (timeline.length === 0) return { ok: false, error: `unknown package ${pkg}` };
  const release = timeline.find((entry) => entry.version === version);
  if (release === undefined) return { ok: false, error: `${pkg} has no release ${version}` };
  return {
    ok: true,
    module: formatModule({
      pkg,
      version,
      cve: release.cve,
      severity: release.severity,
      token: moduleToken(release.cve, secret),
    }),
  };
};
