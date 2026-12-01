import { IconName } from '../ui/icon.component';
import { Device, DeviceType } from './models';

function present(s: string | null): string | null {
  const t = s?.trim();
  return t ? t : null;
}

/** Display text for a device: name, else vendor, else "Private MAC device" (randomized MAC), else IP. */
export function deviceLabel(d: Device): string {
  return (
    present(d.name) ?? present(d.vendor) ?? (d.randomizedMac ? 'Private MAC device' : d.ip)
  );
}

/**
 * True when the MAC is locally administered (bit 1 of the first octet set: second hex digit
 * 2, 6, A or E), as randomized "private" MACs are. Accepts ':' or '-' and any case; false if malformed.
 */
export function isLocallyAdministeredMac(mac: string): boolean {
  if (!/^[0-9a-f]{2}([:-][0-9a-f]{2}){5}$/i.test(mac.trim())) return false;
  return (parseInt(mac.trim().slice(0, 2), 16) & 0b10) !== 0;
}

const ICON_BY_TYPE: Record<DeviceType, IconName> = {
  desktop: 'desktop',
  laptop: 'desktop',
  phone: 'phone',
  tablet: 'phone',
  tv: 'tv',
  speaker: 'speaker',
  printer: 'box',
  console: 'box',
  iot: 'chip',
  router: 'router',
  extender: 'mesh',
  other: 'box',
};

/**
 * Icon for a device: the gateway and the ISP (upstream) router are always a router; otherwise by device type. Untyped: this PC
 * is a desktop, anything else the neutral `box` (not the "?" icon).
 */
export function iconFor(d: Device): IconName {
  if (d.isGateway || d.isUpstreamRouter) return 'router';
  if (d.deviceType) return ICON_BY_TYPE[d.deviceType];
  return d.isThisPc ? 'desktop' : 'box';
}
