export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface Placement {
  vertical: 'below' | 'above';
  /** Horizontal correction in px (negative = left) so the popover stays inside the viewport. */
  shiftX: number;
  /** Neither side has room for the whole popover: it should be scrolled into view. */
  needsScroll: boolean;
}

const GAP = 8;
const MARGIN = 8;

/**
 * Where a popover anchored at the start edge of `button` fits in the viewport.
 * Unmeasured (zero-size) input, as in jsdom, gives the default: below, no shift.
 */
export function popoverPlacement(
  button: Rect,
  size: { width: number; height: number },
  viewport: { width: number; height: number },
): Placement {
  if (size.width <= 0 || size.height <= 0 || viewport.width <= 0 || viewport.height <= 0) {
    return { vertical: 'below', shiftX: 0, needsScroll: false };
  }
  const below = viewport.height - button.bottom - GAP - MARGIN;
  const above = button.top - GAP - MARGIN;
  let vertical: Placement['vertical'];
  let needsScroll = false;
  if (size.height <= below) {
    vertical = 'below';
  } else if (size.height <= above) {
    vertical = 'above';
  } else {
    vertical = above > below ? 'above' : 'below';
    needsScroll = true;
  }
  let shiftX = Math.min(0, viewport.width - MARGIN - (button.left + size.width));
  if (button.left + shiftX < MARGIN) shiftX = MARGIN - button.left;
  return { vertical, shiftX, needsScroll };
}
