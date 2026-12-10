import { sha256 } from '@noble/hashes/sha2.js';
import { describe, expect, it } from 'vitest';
import { bytesToHex } from '../identity/hex.js';
import { MODULE_PRICES, orderAddress } from './order.js';

/**
 * What a module costs, and where it is paid. The price follows the severity alone, so the
 * tier a module grants is what the buyer pays for. The order address is made from the
 * buyer's key and the release, so one player has one address per release and the address
 * alone says who paid for which.
 */

const PLAYER = 'ab'.repeat(32);
const OTHER_PLAYER = 'cd'.repeat(32);

const hashed = (text: string): string =>
  `jsc${bytesToHex(sha256(new TextEncoder().encode(text))).slice(0, 40)}`;

describe('the price of a module', () => {
  it('doubles with each step of severity, from §400 for a low to §3,200 for a critical', () => {
    expect(MODULE_PRICES).toEqual({ low: 400, medium: 800, high: 1600, critical: 3200 });
  });
});

describe('orderAddress', () => {
  it('is jsc and the first 40 hex of the hash of the buyer, the package and the version', () => {
    expect(orderAddress(PLAYER, 'vsftpd', '4.3.2')).toBe(
      hashed(`buyit-order-${PLAYER}-vsftpd-4.3.2`),
    );
    expect(orderAddress(PLAYER, 'vsftpd', '4.3.2')).toMatch(/^jsc[0-9a-f]{40}$/);
  });

  it('is the same address every time the same buyer asks for the same release', () => {
    expect(orderAddress(PLAYER, 'nginx', '2.3.0')).toBe(orderAddress(PLAYER, 'nginx', '2.3.0'));
  });

  it('differs for another release of the same package', () => {
    expect(orderAddress(PLAYER, 'nginx', '2.3.1')).not.toBe(orderAddress(PLAYER, 'nginx', '2.3.0'));
  });

  it('differs for another package at the same version', () => {
    expect(orderAddress(PLAYER, 'redis', '2.3.0')).not.toBe(orderAddress(PLAYER, 'nginx', '2.3.0'));
  });

  it('never gives two buyers the same address for a release', () => {
    expect(orderAddress(OTHER_PLAYER, 'nginx', '2.3.0')).not.toBe(
      orderAddress(PLAYER, 'nginx', '2.3.0'),
    );
  });
});
