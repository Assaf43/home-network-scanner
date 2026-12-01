import { describe, expect, it } from 'vitest';

import { formatPing, formatSpeed } from './speed-format';

describe('formatSpeed', () => {
  it('uses one decimal below 100 Mbps', () => {
    expect(formatSpeed(38.4)).toBe('38.4 Mbps');
    expect(formatSpeed(0)).toBe('0.0 Mbps');
    expect(formatSpeed(99.94)).toBe('99.9 Mbps');
  });

  it('uses a whole number from 100 Mbps up to 1000', () => {
    expect(formatSpeed(100)).toBe('100 Mbps');
    expect(formatSpeed(940.4)).toBe('940 Mbps');
    expect(formatSpeed(999.4)).toBe('999 Mbps');
  });

  it('uses Gbps with two decimals from 1000 Mbps', () => {
    expect(formatSpeed(1000)).toBe('1.00 Gbps');
    expect(formatSpeed(1234)).toBe('1.23 Gbps');
  });

  it('moves to the next unit when rounding crosses a boundary', () => {
    expect(formatSpeed(99.96)).toBe('100 Mbps');
    expect(formatSpeed(999.6)).toBe('1.00 Gbps');
  });
});

describe('formatPing', () => {
  it('rounds to a whole number of ms', () => {
    expect(formatPing(59.55)).toBe('60 ms');
    expect(formatPing(4.2)).toBe('4 ms');
  });
});
