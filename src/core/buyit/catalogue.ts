/**
 * buyit.io's catalogue: what is on the shelf on a given game day.
 *
 * For every package the world keeps a history for, on every axis (service, library,
 * firmware), it offers the release the repo hands out today while that release's CVE has
 * not yet published. Only the newest release, because a box on an older one already has a
 * public hole: the boxes a zero-day opens that a published CVE does not are the fully
 * patched ones. So an item leaves the shelf the day its CVE publishes, the package stays
 * off it through the patch window (the newest release is then the exposed one), and the
 * fixing release joins it the day it ships.
 *
 * Computed from the day, never stored. The CVE id is not part of a row: the shop says
 * what is about to fall, never which hole it falls through.
 */

import { installedRelease, newestReleaseOn, type CveSeverity } from '../cve/packageTimeline.js';
import { PACKAGE_TEMPLATES } from '../packages/packageVersions.js';
import { MODULE_PRICES } from './order.js';

export type CatalogueRow = {
  readonly pkg: string;
  readonly version: string;
  readonly severity: CveSeverity;
  /** Game days until the release's CVE publishes: one on its last day on the shelf. */
  readonly daysUntilPublic: number;
  readonly price: number;
};

/** The row for `pkg` on `gameDay`, or undefined while it has nothing on the shelf. */
export const catalogueRowFor = (pkg: string, gameDay: number): CatalogueRow | undefined => {
  const version = newestReleaseOn(pkg, gameDay);
  if (version === undefined) return undefined;
  const release = installedRelease(pkg, version, gameDay);
  if (release === undefined || release.publishedAt <= gameDay) return undefined;
  return {
    pkg,
    version,
    severity: release.severity,
    daysUntilPublic: release.publishedAt - gameDay,
    price: MODULE_PRICES[release.severity],
  };
};

/** Every row on the shelf on `gameDay`, in package-name order. */
export const catalogueOn = (gameDay: number): readonly CatalogueRow[] =>
  Object.keys(PACKAGE_TEMPLATES)
    .sort()
    .flatMap((pkg) => {
      const row = catalogueRowFor(pkg, gameDay);
      return row === undefined ? [] : [row];
    });
