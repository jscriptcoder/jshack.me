import { describe, expect, it } from 'vitest';
import { DECLARED_NETWORKS, isLandmark, RIDGEMONT } from './world.js';
import { generateHomeLan } from './generateHomeLan.js';
import { resolveLanHostIdentity } from './lanHostIdentity.js';
import { buildApGatewayBaseFs } from './routerFs.js';
import { createPrng } from './prng.js';
import { md5 } from './md5.js';
import { lanZoneName } from '../network/resolveName.js';
import { createFsView } from '../filesystem/fsView.js';
import { walkTree } from '../filesystem/walkTree.js';
import { secrets } from '../secrets/__encoded.js';
import { asAbsPath } from '../types.js';
import type { Directory } from '../filesystem/types.js';

/**
 * Ridgemont's networks are hand-authored landmarks, and the procedural world is built
 * beside them, never over them. Every landmark keeps the LAN, WiFi password and files it
 * had before the world had towns: only its public address moved, once, when
 * addresses began to be derived from a network's place in the world.
 *
 * The generators the landmarks come from are the same ones every procedural network
 * draws on, so a change meant for the new towns can reach a landmark without anybody
 * noticing. Each landmark is pinned here by one fingerprint of everything it is except
 * its public address. A fingerprint that moves names the landmark that changed; if the
 * change is meant, the new value is copied in deliberately.
 */

const WIFI_PASSWORDS = JSON.parse(secrets.WIFI_PASSWORDS) as readonly string[];

/** Every file under `tree`, by path, as root reads it. */
const filesOf = (tree: Directory): string =>
  JSON.stringify(
    walkTree(createFsView(tree, { userType: 'root' }), asAbsPath('/'), (path, node) =>
      node.kind === 'file' ? [[path, node.content] as const] : [],
    ),
  );

/** Everything a landmark is except its public address: its `.lan` zone, its WiFi
 *  password, its gateway's files and every LAN box's address, name and files, the site
 *  server's pages among them. Its persona is not itself here: it matters only through
 *  what the boxes are written from, and those are. */
const fingerprint = (key: string): string => {
  const boxes = generateHomeLan(key).hosts.map(
    (host) => `${host.ip}/${host.hostname}:${filesOf(resolveLanHostIdentity(host, key).baseFs)}`,
  );
  return md5(
    [
      lanZoneName(key),
      createPrng(`wifi-pw-${key}`).pick(WIFI_PASSWORDS),
      filesOf(buildApGatewayBaseFs(key)),
      ...boxes,
    ].join('\n'),
  );
};

/** Each landmark's fingerprint before the world had towns, moved on purpose: when a
 *  workstation's ssh shortcut and a gateway's example forward stopped naming addresses
 *  no network holds, when planted shell histories stopped holding lines the shell
 *  refuses (`tail -f` became `tail -n 50`), when a generated host that serves the web
 *  began running apache2 half the time (a host running nginx is byte-for-byte what it
 *  was), and whenever the uncrackable pool in `JSHACK_SECRETS` changes, since every
 *  landmark holds a door that drew from it; and when each kind of place lost one of its
 *  ordinary mail threads to keep the bundle under its ceiling, since a landmark's
 *  mailboxes are written from them; and when `passwd` shipped and every box gained a
 *  `/bin/passwd` binary beside `/bin/su`, so each landmark's boxes carry one more file;
 *  and when `cp` and `mv` shipped, which put `/bin/cp` and `/bin/mv` on every box; and
 *  when a switch began taking its name from switch names and a router stopped being
 *  called `switch-core`, which renamed gateways on every landmark. */
const FINGERPRINTS: Readonly<Record<string, string>> = {
  'ACME-CORP': 'c2a9c854fd66b325278301a0cb9a94eb',
  'INITECH-5G': 'e239b8b5ab34b4c7e7e87b4173ca4b15',
  'GLOBEX-NET': '433e9041ee4b9cef2fe9fb8fdcaef674',
  'WAYSTAR-WIFI': '1b93844fd2a4fdebb54e024b0d004c32',
  'DUNDER-LAN': '07d95445b0f1073779627887ccd223f3',
  'HOOLI-SEC': 'bd210cb22641769ca6c4c3e7a34b09ec',
  'UMBRELLA-NET': 'c4dbdb89c9fc23ef57baae5a5c58b8d0',
  'STARK-WIFI': '2700350e54e933a15b286966d6200e25',
  'CYBERDYNE-5G': '312e69f5de17657483400c879ce926f2',
  'OSCORP-GUEST': '513e1410a0304e63d8b83ca1bc4220b1',
  'WEYLAND-NET': '17145c634b2d39c5fdb45b547bb3df8f',
  'TYRELL-CORP': '6985e8e237cb003f97b25d0d9d17ffeb',
  'APERTURE-WIFI': '8291c573429a92543fba33e247ca63e5',
  'SHINRA-5G': '5f90238cba6300f1e8b32c96412cc2bf',
  'ABSTERGO-NET': 'cd23def7cad8479716653864e9d36005',
  'WONKA-LABS': '30c27cba3b5ab0ffe1c56c7035a6a9d5',
  'OMNI-CORP': '8d984ee6e936e9b268e8375bf614c94c',
  'PIED-PIPER': '08df123293b22e8b61503002e0418e69',
  'VANDELAY-INDUSTRIES': '5a81c0ed239ff1038b9443380504fcb2',
  'NAKATOMI-PLAZA': '7c4b30393570b7ed99a3ca96b3b1b480',
  'BREW-AND-CODE': '4dfc23bf965d5c555fba88da6534fe6f',
  'BEAN-THERE-WIFI': 'def70277a55f4b55f3529d8f611a6f0c',
  'MIDNIGHT-DINER': '2563e1de18c329ae8a4f1c16511960ae',
  'NIGHT-OWL-CAFE': 'de14dbb952f3c7cb7da43ad53ec9b72e',
  'GROUND-ZERO-COFFEE': 'c56c3405406730f87ba85d853b70bd00',
  'ESPRESSO-EXPRESS': '1f37edfb71f16d7973b76d2cddcca517',
  'APT-3B-WIFI': 'a222f4e193a4f1443d24050c2d71c0fe',
  'UPSTAIRS-NEIGHBOR': '21aa83d5a6f818b4311f4a0110f67733',
  'FAMILY-WIFI-2G': '3b6ffdb7300377fab311568e9c3be4d5',
  'CASA-DE-RAMIREZ': '5d3585029a1b4fc89f163e30e0014b8d',
  'SUITE-401': '7c5308b4fe5c6c399b108f8d5d39f606',
  'HOUSE-OF-CARDS': '9b47ccc4a5d82c777d7fa087c83a1f34',
  'UNIV-DORM-7': 'dd157864a00d771bc9bb220bd6637eef',
  'CS-DEPT-LAB': 'f6b5656bf668d7593d11e682c8b59834',
  'GRAD-STUDENT-WIFI': '5d1783d96dc8cd5ffc94e8972b70dea8',
  'CAMPUS-GUEST-OPEN': '8dfcbf9623abe1c0b8d7918b418f0633',
  'LIB-2ND-FLOOR': 'e8c96e1583b8cbbfb60840dc5831ffab',
  'LIBRARY-PATRON': '46c03726c77e4527af6945781f49ba33',
  'CITY-PARK-WIFI': '9c013a6d9108dcdc7ea9c9b19ee64a7a',
  'METRO-COMMUTER': 'fb420928867ac1819ef8ed864e60bff5',
  'AIRPORT-LOUNGE-VIP': 'adc70b9d24809583d611dd53b2839303',
  'TRAIN-STATION-FREE': '85118fffdbbe6d4a2439456e93335d03',
  'SMART-FRIDGE-NET': 'b73cb4a201036d4898aa528391d3816f',
  'EV-CHARGER-LOT-3': '12885898794ce3454565f61dea38059e',
  'DOORBELL-CAM-OPEN': 'b801f0a68d5a8d700cd7f4961011c166',
  'ROBOVAC-AP': '88a8ec10d7230588b73e9442b65d528c',
  'DEFCON-VILLAGE': 'ef16a0400dc3303b1c36c2ade83e4f9b',
  'HACKERSPACE-2600': '89f3316e2f7b91d7318ae11ae213ed07',
  'BOFH-KEEPOUT': 'd44cd4eab17f4d41fe64ba1c80e502fd',
  'NULL-BYTE': '1bfb94bdc6dcec403e539b766d6fe2b2',
  'RIDGEMONT-PD': '29371002632a1f344a3405135818c803',
  'CITY-HALL-WIFI': 'ff683abb5b45b2ba568706f07b0ff31a',
  'COURTHOUSE-GUEST': '3f282aae18e5361cb71796fd69b8552a',
  'KWIK-E-MART': 'beb5317865497a3576d119e2371e85b3',
  MONSTROMART: '1f08e37056df71337ba31d2ce7026d8b',
  'BUY-N-LARGE': '7dbb06447302d9faf2201ed21a604074',
  'MEGA-LO-MART': '62289f49fbc8076af9071fdd65994dcc',
};

/** Each landmark of a town beyond Ridgemont as it was written, under its key, its wifi
 *  above it. They came after the towns, so they keep their public address too. They
 *  moved with the others when switches and routers took names from pools of their own. */
const TOWN_FINGERPRINTS: Readonly<Record<string, string>> = {
  // THE-SLAUGHTERED-LAMB
  'r0/t1/n18': '24c9d04064c150ed1ec4375421c88af6',
  // LOCAL-SHOP-LOCAL-PEOPLE
  'r0/t1/n19': '7e7ecf946522f8749ae4e77c97ad687a',
  // WRONG-TROUSERS
  'r0/t1/n20': 'c73c5bb83614ab3c1e14c24efff74898',
  // THE-WOOLPACK
  'r0/t2/n18': '0e95057207250cd7ad416d28b0737d4d',
  // GREENDALE-POST-OFFICE
  'r0/t2/n19': 'cdc5d80936c6d4ecea6bc902d4a7f895',
  // SKELDALE-HOUSE
  'r0/t2/n20': '9a3d5f60c26da2e6e9a60003e6de6a6b',
  // SARIF-INDUSTRIES
  'r0/t3/n47': 'cb665c2e59ef2ce5a9dae465fdd7811b',
  // DOUBLE-R-DINER
  'r0/t3/n48': 'd632ad606dcd60c5df41567682e9edfe',
  // NOOKS-CRANNY
  'r0/t3/n49': '13e7edcbe1dc98a53d155b61dc27173e',
  // LOG-LADY-CABIN
  'r0/t3/n50': '16750165dca3cd6996b1f64153e60fe3',
  // JOHNNY-5-AP
  'r0/t3/n51': '30b3e706bd995a364c5b657dca68a483',
  // LUMON-INDUSTRIES
  'r0/t4/n166': '28a5731219cb1ec65fc4994ff98dbb32',
  // E-CORP-GUEST
  'r0/t4/n167': '8e3bb85e455cfd9395145fdb02c82b2d',
  // ENCOM-NET
  'r0/t4/n168': '5e6c5d6a5cbb666bfc0fa71f3b03d041',
  // REYNHOLM-INDUSTRIES
  'r0/t4/n169': '38dcdee31941c5e0ba31c6021ea84b2f',
  // CENTRAL-PERK
  'r0/t4/n170': '7a6fb5c6780cd58b95491e647dbcd1a2',
  // LOS-POLLOS-HERMANOS
  'r0/t4/n171': 'b26e4cf4b2b6ac8f015fe068203f17c0',
  // JOJAMART
  'r0/t4/n172': 'd585ff5403960e6bc63abb2051c82cef',
  // 221B-WIFI
  'r0/t4/n173': '322f8c3439c8380c5bd57103936d7873',
  // HAL-9000
  'r0/t4/n174': '8d1d782f18729e6472f9094360941530',
  // FSOCIETY
  'r0/t4/n175': '1c7f8c540c89089cac1351abdb89218a',
  // THE-GREEN-MAN
  'r0/t5/n15': '6534b144b37946c6d233cc0682205cc1',
  // LON-LON-RANCH
  'r0/t5/n16': 'a00343aeb21812fda7bfd7304f3c457c',
  // TALKIE-TOASTER
  'r0/t5/n17': 'cbd2aa00dadc665b02427a5fe614b1ac',
  // FAWLTY-TOWERS
  'r0/t6/n20': '51d0367038191ff7b2bed3cfdcaf0443',
  // PIERRES-GENERAL-STORE
  'r0/t6/n21': '9594f63bfd68566975ebd6c28f87bf5b',
  // THE-GIBSON
  'r0/t6/n22': '648a09d4792b30d79382adfe9d98aaa4',
  // THE-THREE-BROOMSTICKS
  'r0/t7/n17': '26b3305903f4aea8652960f1cfa39a8d',
  // JUPITER-MINING
  'r0/t7/n18': '2296764aa78c714f26cf189d2d955dbb',
  // THE-BURROW
  'r0/t7/n19': '1df15896167762a024b5dbbd2a64b3d9',
  // THE-HORSE-AND-GROOM
  'r0/t8/n16': '2f7a184a88538cb6078bb1ecc05d86de',
  // BLACK-BOOKS
  'r0/t8/n17': '0a0ffae65529aed03c82b3ca5fcf4f83',
  // DEEP-THOUGHT
  'r0/t8/n18': '5b3b4ac8bedfda54e87453f8f7645a00',
  // INGEN-LABS
  'r0/t9/n38': '8b4b168ff5d8a11a0ab1798e3836a52d',
  // LUKES-DINER
  'r0/t9/n39': 'df3ac556fd7a4c6c28e5d22640a468d4',
  // SCOOPS-AHOY
  'r0/t9/n40': '6b686a05df5368b51f1825c8a1756eb7',
  // BAG-END
  'r0/t9/n41': '205b47d49b5e615d8b2d39379750859b',
  // SETEC-ASTRONOMY
  'r0/t9/n42': 'c4ab4c8e090767757cfb001f576807c4',
  // WERNHAM-HOGG
  'r0/t10/n51': '3a9b8787ee166a86648747cec29d2992',
  // THE-WINCHESTER
  'r0/t10/n52': '536f82e5a4773101564262be4e586406',
  // TROTTERS-INDEPENDENT-TRADERS
  'r0/t10/n53': 'e9f4dc8a6297f440ac5299b1dfe2684b',
  // METEOR-STREET-FLAT
  'r0/t10/n54': '0bc0554e715cb3c54ca4bc0135c86f6a',
  // THE-LONE-GUNMEN
  'r0/t10/n55': 'bb5a0ed98a70ae8083bc9d129eabd800',
};

describe('the landmarks', () => {
  it('each keep everything but their public address from before the world had towns', () => {
    const landmarks = DECLARED_NETWORKS.filter(
      (network) => isLandmark(network.key) && network.town === RIDGEMONT,
    );

    const fingerprints = Object.fromEntries(
      landmarks.map((network) => [network.key, fingerprint(network.key)]),
    );

    expect(fingerprints).toEqual(FINGERPRINTS);
  });

  it('of every other town each keep everything they were written with', () => {
    const landmarks = DECLARED_NETWORKS.filter(
      (network) => isLandmark(network.key) && network.town !== RIDGEMONT,
    );

    const fingerprints = Object.fromEntries(
      landmarks.map((network) => [network.key, fingerprint(network.key)]),
    );

    expect(fingerprints).toEqual(TOWN_FINGERPRINTS);
  });
});
