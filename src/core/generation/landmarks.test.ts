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
 *  called `switch-core`, which renamed gateways on every landmark; and when `ssh-keygen`
 *  shipped, which put `/bin/ssh-keygen` on every box. */
const FINGERPRINTS: Readonly<Record<string, string>> = {
  'ACME-CORP': 'a4281f0a25b6f6cb4fbd298d808a3ec7',
  'INITECH-5G': 'b20955316e0260f406075ff3a9b05f74',
  'GLOBEX-NET': '7eb1dfd42e8d3f3b1753643363033e93',
  'WAYSTAR-WIFI': '03cf16a1a1fccb6653ea5d70cd3fc4eb',
  'DUNDER-LAN': '27cefb921dce060d5841b89306f4a176',
  'HOOLI-SEC': 'b36e9b0327fa9be08337263d6b09f7d0',
  'UMBRELLA-NET': '0bca9e211caa55696d5e68f4c9bd72c6',
  'STARK-WIFI': '05c504a5e73178f59d0ad15961608def',
  'CYBERDYNE-5G': 'd12fd3c680783aa449bb2b17e649cc77',
  'OSCORP-GUEST': '798ba65ee1b6c1f115f3b9baf2c6befc',
  'WEYLAND-NET': '643a1e2d10bfc5dcf90e27ba41e97aa6',
  'TYRELL-CORP': '285ef2d5708636329d6e1dd2483795b4',
  'APERTURE-WIFI': '24f9018803a85fb6799b7dfa6e7e436d',
  'SHINRA-5G': '5d590556fb2f378cf13a510dc074e2a6',
  'ABSTERGO-NET': '06ef05c9dd18b529e984cb6479a60b33',
  'WONKA-LABS': '9c301c6d3daa6c045b142680ea620ba0',
  'OMNI-CORP': 'a5b9ebd2b07889f02c2ee6cf8c6fdba2',
  'PIED-PIPER': '3f16063afbb1e377b738455a331e575d',
  'VANDELAY-INDUSTRIES': 'aaa0ac62a0d6a912b52e84534d4c1ab4',
  'NAKATOMI-PLAZA': '893f6c9eed4cb58325bc20a835dcee3f',
  'BREW-AND-CODE': 'e79c5227e53a1e1ce3159fdadb1933d6',
  'BEAN-THERE-WIFI': '4eaa3553d661efd351b2712c2461ae28',
  'MIDNIGHT-DINER': 'ee07a116cd5daa9eeb642921c14a53fb',
  'NIGHT-OWL-CAFE': '74275fed078cb224089f12a0c1d47837',
  'GROUND-ZERO-COFFEE': '2f4c984ce04b0efe79069417f51d9adf',
  'ESPRESSO-EXPRESS': '352cdaecb67e3492adeae248e30b1cfc',
  'APT-3B-WIFI': 'c05ac6da3f73ca337844d41ac7d9dfc7',
  'UPSTAIRS-NEIGHBOR': 'f77ad15a6f58c771c7893663a8ff299d',
  'FAMILY-WIFI-2G': '7dc0142847663d78095037e74abae66e',
  'CASA-DE-RAMIREZ': '13d7f486a69ca653441f9b6ce201acb4',
  'SUITE-401': '5fa5856127af8a0a31d456602a3a65b5',
  'HOUSE-OF-CARDS': '70d0c1f65cfb37eeb61b9bd0d8125842',
  'UNIV-DORM-7': '87778b80db49f80bc8dd2977d262d14f',
  'CS-DEPT-LAB': 'e4ee3a36ea915cd185dcb0220d8c50f3',
  'GRAD-STUDENT-WIFI': '8e071496f0287be081fd074945879dcf',
  'CAMPUS-GUEST-OPEN': 'd4b12f46d926bdd72badb2bce801bafe',
  'LIB-2ND-FLOOR': '2011d903ae56021960aa942d031cfa5b',
  'LIBRARY-PATRON': '6074325cb29557a695e45f42076be644',
  'CITY-PARK-WIFI': '5e6fcdb1aa456855bb8bb52096486c4b',
  'METRO-COMMUTER': '7bf78fe2456defaaed332213080a3372',
  'AIRPORT-LOUNGE-VIP': '68733944dd8bca50b19494dd0de9a3b9',
  'TRAIN-STATION-FREE': '06d7a15719c4c3d105a90a7c591dbff9',
  'SMART-FRIDGE-NET': '220042d443307509a7444d1c5e57c5fa',
  'EV-CHARGER-LOT-3': '7097fc058372cde8a634eb8bf9f8d95c',
  'DOORBELL-CAM-OPEN': 'cf434071844ead4fdb387a08b2fefd48',
  'ROBOVAC-AP': '26be900a5ad208c8abedd87097f4a58e',
  'DEFCON-VILLAGE': '7618a45ca49dea71523f89cd50115685',
  'HACKERSPACE-2600': '4bb12eb915cee37a8d98149b15198ea8',
  'BOFH-KEEPOUT': 'e9094171093badd5276c5d205eb61301',
  'NULL-BYTE': '52c8c0d87866be60b1804645e0b10fe5',
  'RIDGEMONT-PD': '2c7cf4ce7bcf694e386a6dda5ccca770',
  'CITY-HALL-WIFI': 'b7657b107fe2c8b258e51816b37d72d6',
  'COURTHOUSE-GUEST': 'be0155c4a83e1a42d59e548d5b75a286',
  'KWIK-E-MART': 'de57b2f9195b94f5064fdd03f8d0055b',
  MONSTROMART: 'ee55cbb5bcc9fe2de80729e414ee5837',
  'BUY-N-LARGE': '705ffc30d8b5e4c0a1cf7e42eb5cbda4',
  'MEGA-LO-MART': '761eb4dd306decc85ce68652f6906acf',
};

/** Each landmark of a town beyond Ridgemont as it was written, under its key, its wifi
 *  above it. They came after the towns, so they keep their public address too. They
 *  moved with the others when switches and routers took names from pools of their own,
 *  and when `/bin/ssh-keygen` joined every box. */
const TOWN_FINGERPRINTS: Readonly<Record<string, string>> = {
  // THE-SLAUGHTERED-LAMB
  'r0/t1/n18': '52bbb0864237b6b47deeb14ccb3d72e6',
  // LOCAL-SHOP-LOCAL-PEOPLE
  'r0/t1/n19': '9a7454752b2723ba9b630401588a2be2',
  // WRONG-TROUSERS
  'r0/t1/n20': 'e13af04f44baf35e617a224f10805d03',
  // THE-WOOLPACK
  'r0/t2/n18': 'e19a815839ecc3688c0edabe7af3100d',
  // GREENDALE-POST-OFFICE
  'r0/t2/n19': '835c9df8d440e1afa6398fbde2f5c9dc',
  // SKELDALE-HOUSE
  'r0/t2/n20': '3702dfc94977bd07e3dbf71c495287ed',
  // SARIF-INDUSTRIES
  'r0/t3/n47': '3cf3727d8c5a225e32159da445e2dfa2',
  // DOUBLE-R-DINER
  'r0/t3/n48': '01c588a40fa579ab52051e3de0fc653e',
  // NOOKS-CRANNY
  'r0/t3/n49': '18425fbc73d154a82eb2b00595f077fe',
  // LOG-LADY-CABIN
  'r0/t3/n50': 'aa0b1262bd3adf9fdc52a0bbf56a8640',
  // JOHNNY-5-AP
  'r0/t3/n51': '786ee6682bea7121a0343b8323adeafe',
  // LUMON-INDUSTRIES
  'r0/t4/n166': '799b3fd9d2c3d82329b1aecc1287ae86',
  // E-CORP-GUEST
  'r0/t4/n167': 'a2aef67b71cc7b2ccb9ca726b6f18b3f',
  // ENCOM-NET
  'r0/t4/n168': '04fa633cc4ac119bbe53440ed405c9f1',
  // REYNHOLM-INDUSTRIES
  'r0/t4/n169': 'f90903afd89870091c84b82b277a7e33',
  // CENTRAL-PERK
  'r0/t4/n170': '94cd12e9ca023b949b6cc3d5e7f94388',
  // LOS-POLLOS-HERMANOS
  'r0/t4/n171': 'a788ff6e8bf378d39707d999fba72881',
  // JOJAMART
  'r0/t4/n172': 'eff1f4a7f3ca9cb9024be6d0a356aec2',
  // 221B-WIFI
  'r0/t4/n173': '7c50abaa5f05b2a7b93742d5478c65c2',
  // HAL-9000
  'r0/t4/n174': '8329f6e20c624c6b0b8231195fdb158b',
  // FSOCIETY
  'r0/t4/n175': '66d7dc3da44f17ad6ac8ef67040d3010',
  // THE-GREEN-MAN
  'r0/t5/n15': '5dc5c36904af44b54922a1e1417beb6f',
  // LON-LON-RANCH
  'r0/t5/n16': 'c7d535681c656b0684794f01bf06f9b8',
  // TALKIE-TOASTER
  'r0/t5/n17': '1de4a131e591272fc6b8401716c091e1',
  // FAWLTY-TOWERS
  'r0/t6/n20': 'a656ec5890efe3db9e7e4f3a7bc4737d',
  // PIERRES-GENERAL-STORE
  'r0/t6/n21': 'b28f98cab150a7ef414be91b7e790b2f',
  // THE-GIBSON
  'r0/t6/n22': '0f42afabc0f84ac1b59c6448f3bc298b',
  // THE-THREE-BROOMSTICKS
  'r0/t7/n17': '789d062eeaa0a8ca8e6aac9a746cb5c5',
  // JUPITER-MINING
  'r0/t7/n18': '5b20bbdbb957c23c6134b946d75141ba',
  // THE-BURROW
  'r0/t7/n19': 'a7719827cf8acb5368b835176a2b0cf1',
  // THE-HORSE-AND-GROOM
  'r0/t8/n16': 'a87749ab0c94e920433bc35f92e35193',
  // BLACK-BOOKS
  'r0/t8/n17': 'a4bdee15016dc9eda0ed68a3906c55a3',
  // DEEP-THOUGHT
  'r0/t8/n18': 'fa898bf6ee4d9e75b7740dcc1906346a',
  // INGEN-LABS
  'r0/t9/n38': '7a149ebae544849dac35f78b8798c150',
  // LUKES-DINER
  'r0/t9/n39': '593d071ba7f180b8807c9cbd4008557b',
  // SCOOPS-AHOY
  'r0/t9/n40': 'cbc80264d76c4a98d168b116666d14c2',
  // BAG-END
  'r0/t9/n41': '5b924dcbaa863127372b4302ff421468',
  // SETEC-ASTRONOMY
  'r0/t9/n42': '47fc6ab48e199a6a5efe1c90bad5cdf8',
  // WERNHAM-HOGG
  'r0/t10/n51': '2d71eb2cccfff1f47024bcfa82bbec4e',
  // THE-WINCHESTER
  'r0/t10/n52': '2df7fbe222cc7f6ab97cb1ea4744f50a',
  // TROTTERS-INDEPENDENT-TRADERS
  'r0/t10/n53': 'f06c81e21488db636ff610d949662833',
  // METEOR-STREET-FLAT
  'r0/t10/n54': 'c7904bb588e170b95c3600de09ad5aa7',
  // THE-LONE-GUNMEN
  'r0/t10/n55': '561f105c4cf09a22d87e134809f41230',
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
