import { describe, expect, it } from 'vitest';

import { formatTimeOfDay } from './time-of-day';

describe('formatTimeOfDay', () => {
  it('is the 24-hour HH:MM of the given zone', () => {
    expect(formatTimeOfDay(1700000000, 'UTC')).toBe('22:13');
    expect(formatTimeOfDay(1700000000, 'Asia/Jerusalem')).toBe('00:13');
  });

  it('pads the hour and shows midnight as 00:00', () => {
    expect(formatTimeOfDay(1704067200, 'UTC')).toBe('00:00');
    expect(formatTimeOfDay(1704067200 + 9 * 3600 + 5 * 60, 'UTC')).toBe('09:05');
  });

  it('falls back to the machine time zone when none is given', () => {
    expect(formatTimeOfDay(1700000000)).toMatch(/^\d{2}:\d{2}$/);
  });
});
