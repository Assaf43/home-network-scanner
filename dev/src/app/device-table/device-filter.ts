import { Device, OfflineDevice } from '../core/models';
import { safeLabel } from '../topology/device-order';

export type DeviceFilter = 'all' | 'known' | 'new' | 'private' | 'offline';

/**
 * Per filter: does a connected device pass, does a remembered (offline) device pass.
 * `new` is about devices on the network now (it matches KPI card 2), so it never shows an offline row.
 */
const FILTERS: Record<DeviceFilter, { connected: (d: Device) => boolean; offline: (d: Device) => boolean }> = {
  all: { connected: () => true, offline: () => true },
  known: { connected: (d) => d.known, offline: (d) => d.known },
  new: { connected: (d) => !d.known, offline: () => false },
  private: { connected: (d) => d.randomizedMac, offline: (d) => d.randomizedMac },
  offline: { connected: () => false, offline: () => true },
};

/**
 * A remembered device in the shape of a connected one, so the table rows, the labels, the search
 * and the Edit Name popover can treat both alike. The IP is its last IP (empty when unknown).
 */
export function offlineAsDevice(o: OfflineDevice): Device {
  return {
    mac: o.mac,
    ip: o.lastIp ?? '',
    vendor: o.vendor,
    name: o.name,
    known: o.known,
    randomizedMac: o.randomizedMac,
    isGateway: false,
    isThisPc: false,
    deviceType: o.deviceType,
    firstSeen: o.firstSeen,
    lastSeen: o.lastSeen,
    network: o.network,
    upstreamIp: null,
    isUpstreamRouter: false,
  };
}

/** Only hex digits and MAC separators: such a query may be a MAC typed without its colons. */
const MAC_LIKE = /^[0-9a-f:-]+$/;

/** The text of a device's network chip (two-network view), or null when no chip is shown. */
export type ChipText = (d: Device) => string | null;

function matchesQuery(d: Device, q: string, chipText?: ChipText): boolean {
  const mac = d.mac.toLowerCase();
  const fields = [
    safeLabel(d),
    // A private (randomized) MAC never exposes a vendor, not even to the search.
    d.randomizedMac ? '' : (d.vendor ?? ''),
    d.ip,
    mac,
    chipText?.(d) ?? '',
  ];
  if (fields.some((f) => f.toLowerCase().includes(q))) return true;
  if (!MAC_LIKE.test(q)) return false;
  const bare = q.replace(/[:-]/g, '');
  return bare !== '' && mac.replace(/:/g, '').includes(bare);
}

function pick(devices: Device[], pass: (d: Device) => boolean, query: string, chipText?: ChipText): Device[] {
  const q = query.trim().toLowerCase();
  return devices.filter((d) => pass(d) && (q === '' || matchesQuery(d, q, chipText)));
}

/**
 * Connected devices that pass `filter` and contain `query` (case-insensitive) in label, vendor,
 * IP, MAC or, when `chipText` is given, the network chip's text.
 */
export function filterDevices(devices: Device[], filter: DeviceFilter, query: string, chipText?: ChipText): Device[] {
  return pick(devices, FILTERS[filter].connected, query, chipText);
}

/** The same for remembered devices (already adapted with `offlineAsDevice`; the last IP is the IP). */
export function filterOffline(devices: Device[], filter: DeviceFilter, query: string, chipText?: ChipText): Device[] {
  return pick(devices, FILTERS[filter].offline, query, chipText);
}

/** How many devices each filter would show for the whole lists (ignores any search text). */
export function counts(devices: Device[], offline: Device[] = []): Record<DeviceFilter, number> {
  const n = (f: DeviceFilter) =>
    devices.filter(FILTERS[f].connected).length + offline.filter(FILTERS[f].offline).length;
  return { all: n('all'), known: n('known'), new: n('new'), private: n('private'), offline: n('offline') };
}
