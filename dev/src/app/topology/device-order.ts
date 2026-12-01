import { deviceLabel } from '../core/device-label';
import { Device } from '../core/models';

/** The four octets of an IPv4 address, or null for anything else. */
function ipv4Parts(ip: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip.trim());
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((p) => p <= 255) ? parts : null;
}

/** Numeric IPv4 order; anything that is not IPv4 sorts after, by text. */
export function compareIp(a: string, b: string): number {
  const pa = ipv4Parts(a);
  const pb = ipv4Parts(b);
  if (pa && pb) {
    for (let i = 0; i < 4; i++) {
      if (pa[i] !== pb[i]) return pa[i] - pb[i];
    }
    return 0;
  }
  if (pa) return -1;
  if (pb) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function rank(d: Device): number {
  if (d.isThisPc) return 0;
  return d.known ? 1 : 2;
}

/**
 * Display order of devices (topology now, the device table next): this PC first, then known
 * devices by IP, then new (not trusted yet) devices by IP. Ties break by MAC. Returns a new array.
 */
export function orderDevices(devices: readonly Device[]): Device[] {
  return [...devices].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      compareIp(a.ip, b.ip) ||
      (a.mac < b.mac ? -1 : a.mac > b.mac ? 1 : 0),
  );
}

/**
 * `deviceLabel`, but a randomized (private) MAC never shows a vendor, whatever the backend sent.
 * A remembered device with no name, vendor or last IP is "Unknown device" (never the MAC).
 */
export function safeLabel(d: Device): string {
  return deviceLabel(d.randomizedMac ? { ...d, vendor: null } : d) || 'Unknown device';
}

/**
 * The label in an Outside look, where nothing is named: `safeLabel` without a name, and
 * "Unknown device" instead of the bare IP (maker name, else "Private MAC device", else "Unknown device").
 */
export function outsideLabel(d: Device): string {
  const label = safeLabel({ ...d, name: null });
  return label === d.ip ? 'Unknown device' : label;
}
