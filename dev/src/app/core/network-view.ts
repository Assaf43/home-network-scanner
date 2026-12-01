import { ConnectionKind, Device, NetworkInfo, Snapshot } from './models';
import { present } from './text';

/**
 * Which picture of the home the dashboard draws, decided once for the tree, the table, the KPI
 * cards and the header:
 * - `two`: at home, with the ISP router's (upstream) network scanned too;
 * - `dashed`: at home, one network, the ISP router found in front of the main router;
 * - `single`: everything else (one network, or an Outside look): the screen as it always was.
 */
export type NetworkView =
  | { kind: 'single' }
  | { kind: 'two'; primary: NetworkInfo; upstream: NetworkInfo }
  | { kind: 'dashed'; upstreamIp: string };

const SINGLE: NetworkView = { kind: 'single' };

/** `outside`: the app's place is `outside` (then nothing but the single view is ever drawn). */
export function networkView(snapshot: Snapshot | null, outside: boolean): NetworkView {
  if (!snapshot || outside || snapshot.place !== 'home') return SINGLE;
  const networks = snapshot.networks ?? [];
  const upstream = networks.find((n) => n.role === 'upstream');
  if (upstream) {
    const primary = networks.find((n) => n.role === 'primary') ?? networks.find((n) => n !== upstream);
    if (primary) return { kind: 'two', primary, upstream };
  }
  const ip = present(snapshot.upstream?.ip ?? null);
  return ip ? { kind: 'dashed', upstreamIp: ip } : SINGLE;
}

/** A /24 as "a.b.c.x" (from "a.b.c.0/24"); any other prefix as the CIDR itself. */
export function subnetText(cidr: string): string {
  const t = cidr.trim();
  const m = /^(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}\/24$/.exec(t);
  return m ? `${m[1]}.x` : t;
}

const ADAPTER_KINDS: Record<ConnectionKind, string> = {
  wired: 'Cable',
  wifi: 'Wi-Fi',
  other: 'Another adapter',
};

/** "Cable", "Wi-Fi" or "Another adapter": how this PC reaches a network, in the table's words. */
export function adapterKindText(kind: ConnectionKind): string {
  return ADAPTER_KINDS[kind] ?? ADAPTER_KINDS.other;
}

/**
 * The ISP router's maker: the upstream router device's vendor (never for a private MAC), else
 * the vendor the upstream network entry names; null when neither is known.
 */
export function ispRouterMaker(router: Device | null, upstream: NetworkInfo): string | null {
  const own = router && !router.randomizedMac ? present(router.vendor) : null;
  return own ?? present(upstream.gatewayVendor);
}

const sameMaker = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The `EXTENDER?` guess: a device of the upstream network (not the ISP router itself) whose maker
 * equals the ISP router's maker, while the owner has not set a device type for it. Never without
 * both makers, so never for a private-MAC device.
 */
export function isExtenderGuess(d: Device, routerMaker: string | null, upstreamId: number): boolean {
  if (d.network !== upstreamId || d.isUpstreamRouter || d.isGateway || d.deviceType !== null) return false;
  if (d.randomizedMac) return false;
  const maker = present(d.vendor);
  const router = present(routerMaker);
  return maker !== null && router !== null && sameMaker(maker, router);
}
