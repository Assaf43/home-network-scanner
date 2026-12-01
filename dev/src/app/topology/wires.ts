/** Pure helpers for the topology wires (no DOM). Coordinates are relative to the topology panel. */

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Most device cards in one topology row; more devices wrap to the next row. */
export const DEVICES_PER_ROW = 8;

/**
 * The mockup's wire: a cubic curve from the bottom centre of `from` to the top centre of `to`,
 * both control points at the vertical midpoint: "M x1 y1 C x1 m x2 m x2 y2".
 */
export function wirePath(from: Box, to: Box): string {
  const x1 = from.left + from.width / 2;
  const y1 = from.top + from.height;
  const x2 = to.left + to.width / 2;
  const y2 = to.top;
  const m = (y1 + y2) / 2;
  return `M${x1} ${y1} C${x1} ${m} ${x2} ${m} ${x2} ${y2}`;
}

/** Splits `items` into rows of at most `perRow`, keeping the order. A non-positive size gives one row. */
export function rowsOf<T>(items: T[], perRow: number): T[][] {
  if (items.length === 0) return [];
  if (perRow <= 0) return [items.slice()];
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += perRow) {
    rows.push(items.slice(i, i + perRow));
  }
  return rows;
}

/** Most upstream devices that flank the main router in its tier; more form their own row above it. */
export const FLANK_MAX = 4;

/**
 * Where the upstream network's devices go: the first half left, the second half right (an odd
 * extra one left). Up to `FLANK_MAX` flank the main router; more form their own row above it
 * (`wrapped`), split the same way around the centre line so the root wire passes between them.
 */
export function flankSplit<T>(items: readonly T[]): { wrapped: boolean; left: T[]; right: T[] } {
  const half = Math.ceil(items.length / 2);
  return { wrapped: items.length > FLANK_MAX, left: items.slice(0, half), right: items.slice(half) };
}

/** The gap between the ISP router node and its side chip, and the panel's side padding (px). */
const SIDE_CHIP_GAP = 12;
const PANEL_PADDING = 16;

/** Whether the side chip fits to the right of the ISP router node inside the panel. */
export function chipFitsBeside(node: Box, chipWidth: number, panelWidth: number): boolean {
  return node.left + node.width + SIDE_CHIP_GAP + chipWidth <= panelWidth - PANEL_PADDING;
}

export interface Wire {
  d: string;
  cls: string | null;
}

/** What the wires connect, measured relative to the panel. `isp`: the ISP router node, when drawn. */
export interface WireLayout {
  inet: Box;
  router: Box;
  isp: Box | null;
  /** Each card with its wire class; `fromIsp`: hangs from the ISP router (its network), not the main router. */
  devices: ReadonlyArray<{ box: Box; wire: string | null; fromIsp: boolean }>;
}

/**
 * The tree's wires (mockup `draw()`). One network: Internet → router (`root`), router → each card.
 * With the ISP router: Internet → ISP router and ISP router → its devices in violet (`c-isp`),
 * ISP router → main router (`root`), then the main router → its cards as before.
 */
export function buildWires(layout: WireLayout): Wire[] {
  const { inet, router, isp, devices } = layout;
  if (!isp) {
    return [
      { d: wirePath(inet, router), cls: 'root' },
      ...devices.map((dev) => ({ d: wirePath(router, dev.box), cls: dev.wire })),
    ];
  }
  return [
    { d: wirePath(inet, isp), cls: 'c-isp' },
    ...devices.filter((dev) => dev.fromIsp).map((dev) => ({ d: wirePath(isp, dev.box), cls: 'c-isp' })),
    { d: wirePath(isp, router), cls: 'root' },
    ...devices.filter((dev) => !dev.fromIsp).map((dev) => ({ d: wirePath(router, dev.box), cls: dev.wire })),
  ];
}
