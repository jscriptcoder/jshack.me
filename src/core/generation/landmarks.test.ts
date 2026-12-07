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
 *  shipped, which put `/bin/ssh-keygen` on every box, and `ssh-copy-id` after it. */
const FINGERPRINTS: Readonly<Record<string, string>> = {
  'ACME-CORP': '112e244ff1575f238827d910b6e013f8',
  'INITECH-5G': '9a2b0e7b27264494ab6177c5e5986cab',
  'GLOBEX-NET': 'e63a0de11c486637fd385bde6064aa66',
  'WAYSTAR-WIFI': '0797209f2a21f68769ed2829d7633d81',
  'DUNDER-LAN': '8ee9980290caf4f0c607de172faa0017',
  'HOOLI-SEC': '3fc4b22c1091e36a9fb22747a3ed0505',
  'UMBRELLA-NET': '001cbcf7dfa1045822d1a628c740b618',
  'STARK-WIFI': '92f49be27e3295b72b110c97bf30b026',
  'CYBERDYNE-5G': '8ce6440d4a2e9bc815fd78b9c34322fb',
  'OSCORP-GUEST': '1e2af1439cfa13d85553ad0e6d1bdab4',
  'WEYLAND-NET': 'd8bc1a8bf5a86ba3e56d1141edf61d20',
  'TYRELL-CORP': '686d8e71245635f974fa125500d24ed8',
  'APERTURE-WIFI': 'ba0d24c622078296e83b7d07c474f303',
  'SHINRA-5G': '8569e4c63f89821d37db48020c567f58',
  'ABSTERGO-NET': '8770faa5daa75d48ba90a884f9b64081',
  'WONKA-LABS': '74d35ac02a474a8b0f0c3ca47da3ee93',
  'OMNI-CORP': '4b9aedf29f39b8742ff4af4577d345a3',
  'PIED-PIPER': 'f78a1dc05378f28ac768c0b1d4ff6f60',
  'VANDELAY-INDUSTRIES': 'c1d4df5ccd29230431c4528dbda6bc8f',
  'NAKATOMI-PLAZA': '26bce0467dbc0472142654c3db778928',
  'BREW-AND-CODE': 'c982a73be4632eb92f985e72fe3cc110',
  'BEAN-THERE-WIFI': '7b7a26deb7614d4350741bc60ad87843',
  'MIDNIGHT-DINER': '24d9885fee8682b494a4d77ee6705d9f',
  'NIGHT-OWL-CAFE': '3ca72b08c384d03333e4591264bcdf3a',
  'GROUND-ZERO-COFFEE': '5f8f365458a00e051b295b552eb9a5e3',
  'ESPRESSO-EXPRESS': '600b7e93646e87dc8d5763ce0b73132a',
  'APT-3B-WIFI': '347723a066355fb5b072063fadb63521',
  'UPSTAIRS-NEIGHBOR': '7d7ae5d986f0d35e0453660ab8238ebf',
  'FAMILY-WIFI-2G': '3a2912db77a86524f091daab84688a00',
  'CASA-DE-RAMIREZ': '6fda55e2919763f9f792abeb6efc1ed1',
  'SUITE-401': 'e101e3403221d147f57468a90e5dee41',
  'HOUSE-OF-CARDS': '14c1239139cdd27c19bd8e6a9807e4e9',
  'UNIV-DORM-7': '3d74ff654704fad8b16ed99b037e84e0',
  'CS-DEPT-LAB': 'ca091dd39b89a523838fbb418d400c1e',
  'GRAD-STUDENT-WIFI': '174de55b8db4c1836cd905dba8ba0001',
  'CAMPUS-GUEST-OPEN': 'f2c982b063f5c9a2270c5e0e4e67cdb3',
  'LIB-2ND-FLOOR': 'b00b3da00b5503bd389fc61f9ceb7c45',
  'LIBRARY-PATRON': 'f7f614185ecf0ef48dca8748fd556e98',
  'CITY-PARK-WIFI': '43fed16777e560808a04ffb512b2f951',
  'METRO-COMMUTER': '9a0716fe63bbbaec1f801b872529864e',
  'AIRPORT-LOUNGE-VIP': 'b777857e027550e2a42689e1491824ca',
  'TRAIN-STATION-FREE': '46b22b94a5263ab363fde5d65ab5334e',
  'SMART-FRIDGE-NET': '1fb39da9ac5a7697cbf192bd5dedaf65',
  'EV-CHARGER-LOT-3': 'eb868ca37b9ae0170d35b047753a31f6',
  'DOORBELL-CAM-OPEN': '05c2461011d1960a1fe0dd5be215e31a',
  'ROBOVAC-AP': '6e18d0f3d23e5cdf0af8a4c471470a67',
  'DEFCON-VILLAGE': 'b0589a6c89006f5dade13bdd68210697',
  'HACKERSPACE-2600': '85da144dedf712b3990cfd6013f30ea7',
  'BOFH-KEEPOUT': '688a116314e512df58bb278e7af5e1fc',
  'NULL-BYTE': '40f302461fad07b89eb7f93f1bb6189c',
  'RIDGEMONT-PD': 'f94e9a8cd247c5dd89773db171aace40',
  'CITY-HALL-WIFI': 'f57f4d799baa25ed0a14835e78652959',
  'COURTHOUSE-GUEST': '4f87227bcc65ae966ed1eea0321c50d7',
  'KWIK-E-MART': '6c3db8b91a34b36e1e8288418dc7fdfe',
  MONSTROMART: '743a68b8c2713f7b9c359a91e24fd40a',
  'BUY-N-LARGE': '88001c51b56e6f203dca7b025ef1ce03',
  'MEGA-LO-MART': '68fe4cbc4a7c2c4f2ee97a81e424b553',
};

/** Each landmark of a town beyond Ridgemont as it was written, under its key, its wifi
 *  above it. They came after the towns, so they keep their public address too. They
 *  moved with the others when switches and routers took names from pools of their own,
 *  and when `/bin/ssh-keygen` joined every box, and `/bin/ssh-copy-id` after it. */
const TOWN_FINGERPRINTS: Readonly<Record<string, string>> = {
  // THE-SLAUGHTERED-LAMB
  'r0/t1/n18': 'a85b9df261fe7b27906eb449be82b89f',
  // LOCAL-SHOP-LOCAL-PEOPLE
  'r0/t1/n19': 'eae8aeac685be8b578c7556a2d6115e0',
  // WRONG-TROUSERS
  'r0/t1/n20': '0822257eca65cf158091ae9295b4cc93',
  // THE-WOOLPACK
  'r0/t2/n18': '9b3674fc324f5d1554c3e6e02c2d8ccf',
  // GREENDALE-POST-OFFICE
  'r0/t2/n19': '8f05c7edb7ba05ab739455073241a2fa',
  // SKELDALE-HOUSE
  'r0/t2/n20': '3f9718f0825fae3c7e3e3263345e41af',
  // SARIF-INDUSTRIES
  'r0/t3/n47': '9898efb8c6e4207c64c237f6244d4ee1',
  // DOUBLE-R-DINER
  'r0/t3/n48': 'cad7c8026d0563938c304c40b2741003',
  // NOOKS-CRANNY
  'r0/t3/n49': '048ab5f894079990b2835f48ffbb3562',
  // LOG-LADY-CABIN
  'r0/t3/n50': 'f03305699ea71cfe21fb9285352a5689',
  // JOHNNY-5-AP
  'r0/t3/n51': '845eaccae307564e75e548ef620c9a5f',
  // LUMON-INDUSTRIES
  'r0/t4/n166': 'e62a35ad81b511e780ae343b4928da20',
  // E-CORP-GUEST
  'r0/t4/n167': '81fc20016af2ab696ca8ade703b0500f',
  // ENCOM-NET
  'r0/t4/n168': 'e5276279519463cfd251bb9153d5dace',
  // REYNHOLM-INDUSTRIES
  'r0/t4/n169': '36c4e953bf72ff0d13eed2188af56ae6',
  // CENTRAL-PERK
  'r0/t4/n170': 'e7ecd80e11fb57049ff6e8c2fb8b0275',
  // LOS-POLLOS-HERMANOS
  'r0/t4/n171': 'ca853488d24f66d6fbffabb4604b983b',
  // JOJAMART
  'r0/t4/n172': '273f972d9664e944a0ee285c80ddd0e2',
  // 221B-WIFI
  'r0/t4/n173': 'da44d23428393e853b61768371f7599c',
  // HAL-9000
  'r0/t4/n174': '0e4c369d5860cc16bd363ea495dc3bab',
  // FSOCIETY
  'r0/t4/n175': 'ac44edba04e6f0abb6e87af85271aa6e',
  // THE-GREEN-MAN
  'r0/t5/n15': 'fcb5f0ff75d3fc84e213c81b5fd0264b',
  // LON-LON-RANCH
  'r0/t5/n16': '536156a2d602c11e18aa6af8241657a1',
  // TALKIE-TOASTER
  'r0/t5/n17': '2e79e4c55aac4ae3afb6e984abf589b7',
  // FAWLTY-TOWERS
  'r0/t6/n20': '063b34580251ce4a9038ba776a1eb588',
  // PIERRES-GENERAL-STORE
  'r0/t6/n21': 'fa9b6e7f078964d53de8863368bb4032',
  // THE-GIBSON
  'r0/t6/n22': '9aa38b80f1bac76c558b01f21d86aad2',
  // THE-THREE-BROOMSTICKS
  'r0/t7/n17': 'ae35faf372ac11052004728dcd3534e1',
  // JUPITER-MINING
  'r0/t7/n18': '7c72f8dcddb85bb919157e33380e115b',
  // THE-BURROW
  'r0/t7/n19': '2e3c7ca5820e8275a5e82d317ffa1b47',
  // THE-HORSE-AND-GROOM
  'r0/t8/n16': '61b9d264198e7875b153b017239601c0',
  // BLACK-BOOKS
  'r0/t8/n17': 'cf160111af70047a174aa75a149ace5e',
  // DEEP-THOUGHT
  'r0/t8/n18': '741d178dfd116c2b15c2b7f9179b0ce6',
  // INGEN-LABS
  'r0/t9/n38': '093d09bae15af531f935ed3486aff842',
  // LUKES-DINER
  'r0/t9/n39': 'd5ff31f02366631e21a89b2b31bb5158',
  // SCOOPS-AHOY
  'r0/t9/n40': '41bef341fc6655c0beeef1161cd767b1',
  // BAG-END
  'r0/t9/n41': 'bed3645ace7d9497721c2982d7b64bd7',
  // SETEC-ASTRONOMY
  'r0/t9/n42': 'c571509779265769124e921fc1a9aa48',
  // WERNHAM-HOGG
  'r0/t10/n51': '2ec17835b1994bc1458fad147a170f23',
  // THE-WINCHESTER
  'r0/t10/n52': '9d203137786630565d070cceaf4a9e62',
  // TROTTERS-INDEPENDENT-TRADERS
  'r0/t10/n53': '04e2ca4805133d9e425c1600b421d545',
  // METEOR-STREET-FLAT
  'r0/t10/n54': '4a1ab098975d355964c5a8c4222f5d21',
  // THE-LONE-GUNMEN
  'r0/t10/n55': '63a6f84ad1f69cb7be268492c27c9517',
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
