import { describe, expect, it } from 'vitest';
import { packageTimeline } from '../cve/packageTimeline.js';
import { PACKAGE_TEMPLATES } from '../packages/packageVersions.js';
import { catalogueOn } from './catalogue.js';
import { MODULE_PRICES } from './order.js';

/**
 * buyit.io's catalogue: for every package the world keeps a history for, the release the
 * repo hands out today, while that release's CVE is not yet public. It is computed from
 * the day, never stored, so an item leaves the shelf the day its CVE publishes and the
 * next release joins it the day its fix ships.
 */

const PACKAGE = 'vsftpd';
const [first, second] = packageTimeline(PACKAGE, 400);

const rowFor = (gameDay: number) => catalogueOn(gameDay).find((row) => row.pkg === PACKAGE);

describe('catalogueOn', () => {
  it('lists the first release before its CVE publishes, priced by its severity', () => {
    expect(rowFor(first!.publishedAt - 2)).toEqual({
      pkg: PACKAGE,
      version: first!.version,
      severity: first!.severity,
      daysUntilPublic: 2,
      price: MODULE_PRICES[first!.severity],
    });
  });

  it('still lists the release on the last day before it goes public', () => {
    expect(rowFor(first!.publishedAt - 1)?.daysUntilPublic).toBe(1);
  });

  it('drops the release the day its CVE publishes, while no fix has shipped', () => {
    expect(rowFor(first!.publishedAt)).toBeUndefined();
  });

  it('keeps the package off the shelf through the last day of its patch window', () => {
    expect(rowFor(first!.publishedAt + first!.patchDelay - 1)).toBeUndefined();
  });

  it('lists the fixing release the day it ships, counting down to its own CVE', () => {
    const shipped = first!.publishedAt + first!.patchDelay;
    expect(rowFor(shipped)).toEqual({
      pkg: PACKAGE,
      version: second!.version,
      severity: second!.severity,
      daysUntilPublic: second!.publishedAt - shipped,
      price: MODULE_PRICES[second!.severity],
    });
  });

  it('offers every package with a history, and nothing else, in name order', () => {
    // Day 0: nothing has published, so every package is on its first release and listed.
    expect(catalogueOn(0).map((row) => row.pkg)).toEqual(Object.keys(PACKAGE_TEMPLATES).sort());
  });
});
