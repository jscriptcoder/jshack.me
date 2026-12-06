/**
 * The names a gateway goes by. Kept apart from the gateway's filesystem because the
 * network's population names its gateways while a gateway's tree lists that population:
 * living in one module, each would have to import the other.
 */

import { createPrng } from './prng.js';
import { fixedSite } from './fixedSites.js';
import { missionNumberFromEssid } from '../missions/missionNetwork.js';
import { GATEWAY_SUFFIX } from '../missions/pools.js';
import { missionTopology } from '../missions/missionShape.js';

/** Router display names, ported verbatim from the legacy generator
 *  (`hostnamesByRole.router`). A router is just another machine with NAT config,
 *  so it carries a real name rather than a universal `gateway`; the cross-player
 *  scan/auth log lines read this name to identify the router. */
export const ROUTER_HOSTNAMES: readonly string[] = [
  'router01',
  'gw-main',
  'border-gw',
  'core-rtr',
  'firewall01',
  'edge-rtr',
  'fw-dmz',
  'vpn-gw',
  'net-gateway',
  'wan-rtr',
  'pfsense01',
  'opnsense',
  'mikrotik01',
  'dist-rtr',
];

/** Switch display names. A switch forwards nothing, so it is never named as a router is,
 *  nor a router as a switch: a player reading a scan learns which door leads on. */
export const SWITCH_HOSTNAMES: readonly string[] = [
  'switch-core',
  'core-sw01',
  'dist-sw',
  'access-sw',
  'edge-sw',
  'sw-floor1',
  'sw-floor2',
  'sw-stack01',
  'lan-sw',
  'poe-sw',
  'catalyst01',
  'procurve01',
];

const GATEWAY_HOSTNAMES: Readonly<Record<'router' | 'switch', readonly string[]>> = {
  router: ROUTER_HOSTNAMES,
  switch: SWITCH_HOSTNAMES,
};

/** The names a gateway of `kind` is drawn from. */
export const gatewayHostnames = (kind: 'router' | 'switch'): readonly string[] =>
  GATEWAY_HOSTNAMES[kind];

/** The AP gateway's hostname, seeded from the ESSID alone (the `ap-gw-host-`
 *  namespace — SEPARATE from `ap-gw-admin-`/`ap-gw-ssh-` so the name never
 *  correlates with the secrets). Server-recoverable from the ESSID without an FS
 *  read, so a cross-player log line can name the gateway it was written on. A fixed
 *  site goes by the name on its own disk, and a contract's gateway is named for its
 *  target company, as every box on its LAN is. */
export const seedApGatewayHostname = (essid: string): string => {
  const site = fixedSite(essid);
  if (site !== undefined) return site.hostname;
  const missionNumber = missionNumberFromEssid(essid);
  return missionNumber === null
    ? createPrng(`ap-gw-host-${essid}`).pick(ROUTER_HOSTNAMES)
    : `${missionTopology(missionNumber).stem}-${GATEWAY_SUFFIX}`;
};

/** An inner gateway's hostname, seeded from the ESSID AND its LAN octet (the
 *  `inner-gw-host-` namespace — SEPARATE from the edge router's `router-host-` so a
 *  second router on the LAN draws its name independently), from the names of its kind:
 *  a router's or a switch's. ESSID-keyed like everything else about the box: an inner
 *  gateway stands on the access point's LAN, so every occupant meets the same gateway
 *  under the same name. */
export const seedInnerGatewayHostname = (
  essid: string,
  octet: number,
  kind: 'router' | 'switch',
): string => createPrng(`inner-gw-host-${essid}:${octet}`).pick(gatewayHostnames(kind));
