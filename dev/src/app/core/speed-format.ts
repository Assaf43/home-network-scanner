/**
 * "940 Mbps" from 100 up, "38.4 Mbps" below 100, "1.23 Gbps" from 1000.
 * The unit is chosen from the rounded value, so 999.6 reads "1.00 Gbps", not "1000 Mbps".
 */
export function formatSpeed(mbps: number): string {
  if (Math.round(mbps) >= 1000) return `${(mbps / 1000).toFixed(2)} Gbps`;
  if (Math.round(mbps * 10) / 10 >= 100) return `${Math.round(mbps)} Mbps`;
  return `${mbps.toFixed(1)} Mbps`;
}

/** Whole milliseconds, for example "60 ms". */
export function formatPing(ms: number): string {
  return `${Math.round(ms)} ms`;
}
