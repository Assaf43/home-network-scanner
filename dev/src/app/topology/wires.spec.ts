import { describe, expect, it } from 'vitest';

import { DEVICES_PER_ROW, FLANK_MAX, buildWires, chipFitsBeside, flankSplit, rowsOf, wirePath } from './wires';

describe('wirePath', () => {
  it('runs a cubic curve from the bottom centre of `from` to the top centre of `to`', () => {
    const from = { left: 100, top: 10, width: 300, height: 70 }; // bottom centre (250, 80)
    const to = { left: 20, top: 144, width: 128, height: 90 }; // top centre (84, 144)
    // Control points sit at the vertical midpoint (112), as in the mockup's wire().
    expect(wirePath(from, to)).toBe('M250 80 C250 112 84 112 84 144');
  });

  it('is a straight vertical curve when the boxes are centred on each other', () => {
    const from = { left: 0, top: 0, width: 40, height: 20 };
    const to = { left: 10, top: 60, width: 20, height: 20 };
    expect(wirePath(from, to)).toBe('M20 20 C20 40 20 40 20 60');
  });

  it('keeps fractional coordinates', () => {
    const from = { left: 0.5, top: 0, width: 3, height: 1.5 };
    const to = { left: 0, top: 4.5, width: 1, height: 1 };
    expect(wirePath(from, to)).toBe('M2 1.5 C2 3 0.5 3 0.5 4.5');
  });
});

describe('rowsOf', () => {
  const items = (n: number) => Array.from({ length: n }, (_, i) => i);

  it('uses 8 cards per row', () => {
    expect(DEVICES_PER_ROW).toBe(8);
  });

  it('returns no rows for no items', () => {
    expect(rowsOf([], 8)).toEqual([]);
  });

  it('returns one row for 1 item', () => {
    expect(rowsOf(items(1), 8)).toEqual([[0]]);
  });

  it('returns one full row for 8 items', () => {
    expect(rowsOf(items(8), 8)).toEqual([items(8)]);
  });

  it('starts a second row at 9 items', () => {
    expect(rowsOf(items(9), 8)).toEqual([items(8), [8]]);
  });

  it('splits 17 items into 8 + 8 + 1, keeping the order', () => {
    const rows = rowsOf(items(17), 8);
    expect(rows.map((r) => r.length)).toEqual([8, 8, 1]);
    expect(rows.flat()).toEqual(items(17));
  });

  it('treats a non-positive row size as one row', () => {
    expect(rowsOf(items(3), 0)).toEqual([items(3)]);
  });
});

describe('flankSplit: upstream devices beside the main router', () => {
  const items = (n: number) => Array.from({ length: n }, (_, i) => i);

  it('flanks at most four devices', () => {
    expect(FLANK_MAX).toBe(4);
  });

  it('puts the first half left and the second half right; an odd extra one goes left', () => {
    expect(flankSplit(items(0))).toEqual({ wrapped: false, left: [], right: [] });
    expect(flankSplit(items(1))).toEqual({ wrapped: false, left: [0], right: [] });
    expect(flankSplit(items(2))).toEqual({ wrapped: false, left: [0], right: [1] });
    expect(flankSplit(items(3))).toEqual({ wrapped: false, left: [0, 1], right: [2] });
    expect(flankSplit(items(4))).toEqual({ wrapped: false, left: [0, 1], right: [2, 3] });
  });

  it('with more than four they form their own row, split the same way around the centre line', () => {
    expect(flankSplit(items(5))).toEqual({ wrapped: true, left: [0, 1, 2], right: [3, 4] });
    expect(flankSplit(items(6))).toEqual({ wrapped: true, left: [0, 1, 2], right: [3, 4, 5] });
    expect(flankSplit(items(9))).toEqual({ wrapped: true, left: [0, 1, 2, 3, 4], right: [5, 6, 7, 8] });
  });
});

describe('chipFitsBeside: the side chip next to the ISP router', () => {
  const node = { left: 450, top: 80, width: 300, height: 70 }; // right edge 750

  it('fits when node, 12 px gap and chip stay inside the panel padding (16 px)', () => {
    expect(chipFitsBeside(node, 250, 1200)).toBe(true); // 750 + 12 + 250 = 1012 <= 1184
    expect(chipFitsBeside(node, 422, 1200)).toBe(true); // exactly 1184
  });

  it('drops below the node when there is no room', () => {
    expect(chipFitsBeside(node, 423, 1200)).toBe(false);
    expect(chipFitsBeside(node, 250, 1000)).toBe(false);
  });
});

describe('buildWires', () => {
  const inet = { left: 550, top: 16, width: 100, height: 34 }; // bottom centre (600, 50)
  const router = { left: 450, top: 250, width: 300, height: 70 }; // top centre (600, 250), bottom (600, 320)
  const isp = { left: 450, top: 78, width: 300, height: 70 }; // top (600, 78), bottom (600, 148)
  const card = (left: number, top: number) => ({ left, top, width: 128, height: 90 });

  it('one network: Internet → router (root), router → each card with its class', () => {
    const wires = buildWires({
      inet,
      router,
      isp: null,
      devices: [
        { box: card(20, 400), wire: 'c-accent', fromIsp: false },
        { box: card(158, 400), wire: null, fromIsp: false },
      ],
    });
    expect(wires).toEqual([
      { d: wirePath(inet, router), cls: 'root' },
      { d: wirePath(router, card(20, 400)), cls: 'c-accent' },
      { d: wirePath(router, card(158, 400)), cls: null },
    ]);
  });

  it('two networks: violet Internet → ISP router and ISP router → its devices, root ISP → main router, the rest below', () => {
    const left = card(20, 240);
    const home = card(20, 400);
    const wires = buildWires({
      inet,
      router,
      isp,
      devices: [
        { box: left, wire: 'c-isp', fromIsp: true },
        { box: home, wire: 'c-warn', fromIsp: false },
      ],
    });
    expect(wires).toEqual([
      { d: wirePath(inet, isp), cls: 'c-isp' },
      { d: wirePath(isp, left), cls: 'c-isp' },
      { d: wirePath(isp, router), cls: 'root' },
      { d: wirePath(router, home), cls: 'c-warn' },
    ]);
    expect(wires[0].d).toBe('M600 50 C600 64 600 64 600 78');
    expect(wires[2].d).toBe('M600 148 C600 199 600 199 600 250');
  });

  it('the dashed ISP router: violet Internet → ISP, root ISP → main router, main router → cards', () => {
    const wires = buildWires({ inet, router, isp, devices: [{ box: card(20, 400), wire: null, fromIsp: false }] });
    expect(wires.map((w) => w.cls)).toEqual(['c-isp', 'root', null]);
  });
});
