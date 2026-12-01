import { describe, expect, it } from 'vitest';

import { formatDateTime } from './format-date-time';

describe('formatDateTime', () => {
  it('formats Unix seconds as a medium date and a short time', () => {
    expect(formatDateTime(1700000000, 'UTC')).toBe('14 Nov 2023, 22:13');
  });

  it('follows the given time zone', () => {
    expect(formatDateTime(1700000000, 'Asia/Jerusalem')).toBe('15 Nov 2023, 00:13');
  });

  it('shows a fixed point at midnight as 00:00', () => {
    expect(formatDateTime(1704067200, 'UTC')).toBe('1 Jan 2024, 00:00');
  });

  it('falls back to the machine time zone when none is given', () => {
    expect(formatDateTime(1700000000)).toMatch(/^\d{1,2} \w{3} 2023, \d{2}:\d{2}$/);
  });
});
