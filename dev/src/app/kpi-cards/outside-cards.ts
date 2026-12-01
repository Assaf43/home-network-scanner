import { NetworkFacts, Snapshot } from '../core/models';
import { plural, present } from '../core/text';
import { IconName } from '../ui/icon.component';

/** What the four KPI cards show in an Outside look (away-mode mockup, section 2). */
export interface OutsideCards {
  devices: { title: string; subtitle: string };
  /** `name` (from outside the app: render in `<bdi>`) wins over `text` when set. */
  network: { name: string | null; text: string; subtitle: string | null; icon: IconName };
  kind: { title: string; subtitle: string | null; icon: IconName; warn: boolean };
  /** `note`: shown after the IP, from how Windows treats the network; null for none. */
  pc: { title: string; ip: string; note: string | null };
}

const CATEGORY_TITLE = { public: 'Public Network', private: 'Private Network', domain: 'Domain Network' } as const;

/** On a Public network Windows turns network discovery off; on a Private one it is on. */
const PC_NOTE = { public: 'Windows hides this PC here', private: 'discoverable by others here', domain: null } as const;

function networkCard(f: NetworkFacts): OutsideCards['network'] {
  const name = present(f.name);
  if (f.connection === 'wifi') {
    const parts = ['Wi-Fi'];
    const band = present(f.wifiBand);
    if (band) parts.push(band);
    if (f.wifiSignal !== null && Number.isFinite(f.wifiSignal)) parts.push(`signal ${Math.round(f.wifiSignal)}%`);
    return { name, text: name ? '' : 'Wi-Fi', subtitle: parts.join(' · '), icon: 'wifi' };
  }
  if (f.connection === 'wired') {
    return { name: null, text: 'Cable', subtitle: 'Wired connection', icon: 'lan' };
  }
  return name
    ? { name, text: '', subtitle: 'Other connection', icon: 'lan' }
    : { name: null, text: 'Other connection', subtitle: null, icon: 'lan' };
}

function kindCard(f: NetworkFacts): OutsideCards['kind'] {
  const security = f.connection === 'wifi' ? f.wifiSecurity : null;
  const securityText =
    security === 'open' ? 'Open Wi-Fi · no password' : security === 'secured' ? 'Password protected' : null;
  const open = security === 'open';
  const category = f.windowsCategory;
  if (category !== null) {
    const warn = category === 'public' || open;
    return { title: CATEGORY_TITLE[category], subtitle: securityText, icon: warn ? 'alert' : 'trust', warn };
  }
  if (securityText !== null) {
    return { title: securityText, subtitle: null, icon: open ? 'alert' : 'lock', warn: open };
  }
  return { title: 'Unknown Network Type', subtitle: null, icon: 'unknown', warn: false };
}

export function outsideCards(s: Snapshot): OutsideCards {
  const n = s.devices.length;
  const hasGateway = s.devices.some((d) => d.isGateway);
  const f = s.network;
  const connection = f.connection === 'wifi' ? ' · Wi-Fi' : f.connection === 'wired' ? ' · Cable' : '';
  return {
    devices: {
      title: `${n} ${n === 1 ? 'Device' : 'Devices'} Here Now`,
      subtitle: hasGateway ? `Router + ${plural(n - 1, 'device')}` : plural(n, 'device'),
    },
    network: networkCard(f),
    kind: kindCard(f),
    pc: {
      title: `This PC${connection}`,
      ip: present(s.host.localIp) ?? 'Unknown',
      note: f.windowsCategory === null ? null : PC_NOTE[f.windowsCategory],
    },
  };
}
