import { describe, expect, it } from 'vitest';

import { connectionName, formatLinkSpeed } from './link-speed';

describe('formatLinkSpeed', () => {
  it('shows whole and fractional Gbps', () => {
    expect(formatLinkSpeed(1000)).toBe('1 Gbps');
    expect(formatLinkSpeed(2500)).toBe('2.5 Gbps');
    expect(formatLinkSpeed(10000)).toBe('10 Gbps');
  });

  it('shows Mbps below 1000', () => {
    expect(formatLinkSpeed(300)).toBe('300 Mbps');
    expect(formatLinkSpeed(100)).toBe('100 Mbps');
    expect(formatLinkSpeed(866.7)).toBe('867 Mbps');
  });

  it('returns null when the speed is unknown or not positive', () => {
    expect(formatLinkSpeed(null)).toBeNull();
    expect(formatLinkSpeed(0)).toBeNull();
    expect(formatLinkSpeed(-5)).toBeNull();
  });
});

describe('connectionName', () => {
  it('names each connection kind', () => {
    expect(connectionName('wired')).toBe('Ethernet');
    expect(connectionName('wifi')).toBe('Wi-Fi');
    expect(connectionName('other')).toBe('Other');
  });
});
