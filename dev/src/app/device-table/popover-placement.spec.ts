import { describe, expect, it } from 'vitest';

import { Rect, popoverPlacement } from './popover-placement';

const viewport = { width: 1280, height: 860 };
const size = { width: 260, height: 190 };
const rectAt = (left: number, top: number, width = 90, height = 26): Rect => ({
  left,
  top,
  width,
  height,
  right: left + width,
  bottom: top + height,
});

describe('popoverPlacement', () => {
  it('opens below when there is room below', () => {
    const p = popoverPlacement(rectAt(600, 200), size, viewport);
    expect(p).toEqual({ vertical: 'below', shiftX: 0, needsScroll: false });
  });

  it('flips above when there is no room below but room above', () => {
    const p = popoverPlacement(rectAt(600, 794), size, viewport);
    expect(p.vertical).toBe('above');
    expect(p.needsScroll).toBe(false);
  });

  it('picks the side with more room, and asks for scrolling, when neither side fits', () => {
    const tall = { width: 260, height: 700 };
    const nearTop = popoverPlacement(rectAt(600, 150), tall, viewport);
    expect(nearTop).toMatchObject({ vertical: 'below', needsScroll: true });
    const nearBottom = popoverPlacement(rectAt(600, 700), tall, viewport);
    expect(nearBottom).toMatchObject({ vertical: 'above', needsScroll: true });
  });

  it('shifts left when the right edge would be cut off', () => {
    const p = popoverPlacement(rectAt(1000, 200), size, { width: 1100, height: 860 });
    expect(p.shiftX).toBe(1100 - 8 - (1000 + 260));
    expect(1000 + p.shiftX + 260).toBeLessThanOrEqual(1100 - 8);
  });

  it('never shifts past the left edge', () => {
    const p = popoverPlacement(rectAt(2, 200), size, { width: 200, height: 860 });
    expect(2 + p.shiftX).toBeGreaterThanOrEqual(8);
  });

  it('defaults to below with no shift when nothing has been measured (zero sizes)', () => {
    const zero = rectAt(0, 0, 0, 0);
    expect(popoverPlacement(zero, { width: 0, height: 0 }, { width: 0, height: 0 })).toEqual({
      vertical: 'below',
      shiftX: 0,
      needsScroll: false,
    });
    expect(popoverPlacement(rectAt(600, 794), { width: 0, height: 0 }, viewport).vertical).toBe('below');
  });
});
