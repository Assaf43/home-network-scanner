import { ConnectionKind } from '../core/models';

/** "1 Gbps", "2.5 Gbps", "300 Mbps"; null when the speed is unknown or not positive. */
export function formatLinkSpeed(mbps: number | null): string | null {
  if (mbps === null || !Number.isFinite(mbps) || mbps <= 0) return null;
  if (mbps >= 1000) return `${Number((mbps / 1000).toFixed(1))} Gbps`;
  return `${Math.round(mbps)} Mbps`;
}

const CONNECTION_NAMES: Record<ConnectionKind, string> = {
  wired: 'Ethernet',
  wifi: 'Wi-Fi',
  other: 'Other',
};

export function connectionName(kind: ConnectionKind): string {
  return CONNECTION_NAMES[kind] ?? 'Other';
}
