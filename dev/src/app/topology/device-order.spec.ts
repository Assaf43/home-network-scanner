import { describe, expect, it } from 'vitest';

import { makeDevice } from '../testing-fixtures';
import { compareIp, orderDevices, outsideLabel, safeLabel } from './device-order';

describe('outsideLabel', () => {
  it('maker name, else Private MAC device, else Unknown device; never a name or the IP', () => {
    expect(outsideLabel(makeDevice({ vendor: 'Wingtip Toys, Inc.' }))).toBe('Wingtip Toys, Inc.');
    expect(outsideLabel(makeDevice({ vendor: 'Wingtip Toys, Inc.', name: 'Kitchen' }))).toBe('Wingtip Toys, Inc.');
    expect(outsideLabel(makeDevice({ vendor: 'Wingtip Toys, Inc.', randomizedMac: true }))).toBe('Private MAC device');
    expect(outsideLabel(makeDevice({ vendor: '  ' }))).toBe('Unknown device');
    expect(outsideLabel(makeDevice({ vendor: null, ip: '' }))).toBe('Unknown device');
  });
});

describe('compareIp', () => {
  it('compares IPv4 addresses numerically, not as text', () => {
    expect(compareIp('192.168.50.9', '192.168.50.10')).toBeLessThan(0);
    expect(compareIp('192.168.50.100', '192.168.50.20')).toBeGreaterThan(0);
    expect(compareIp('192.168.50.23', '192.168.50.23')).toBe(0);
  });

  it('puts anything that is not IPv4 after the IPv4 addresses', () => {
    expect(compareIp('fe80::1', '192.168.50.1')).toBeGreaterThan(0);
    expect(compareIp('192.168.50.1', '')).toBeLessThan(0);
  });
});

describe('orderDevices', () => {
  const ips = (list: { ip: string }[]) => list.map((d) => d.ip);

  it('puts this PC first, then known devices by IP, then new devices by IP', () => {
    const devices = [
      makeDevice({ mac: 'AA:AA:AA:00:00:01', ip: '192.168.50.86', known: false }),
      makeDevice({ mac: 'AA:AA:AA:00:00:02', ip: '192.168.50.71' }),
      makeDevice({ mac: 'AA:AA:AA:00:00:03', ip: '192.168.50.47', known: false }),
      makeDevice({ mac: 'AA:AA:AA:00:00:04', ip: '192.168.50.23', isThisPc: true }),
      makeDevice({ mac: 'AA:AA:AA:00:00:05', ip: '192.168.50.20' }),
      makeDevice({ mac: 'AA:AA:AA:00:00:06', ip: '192.168.50.9' }),
    ];
    expect(ips(orderDevices(devices))).toEqual([
      '192.168.50.23',
      '192.168.50.9',
      '192.168.50.20',
      '192.168.50.71',
      '192.168.50.47',
      '192.168.50.86',
    ]);
  });

  it('keeps this PC first even when it is not trusted yet', () => {
    const devices = [
      makeDevice({ mac: 'AA:AA:AA:00:00:01', ip: '192.168.50.13' }),
      makeDevice({ mac: 'AA:AA:AA:00:00:02', ip: '192.168.50.200', isThisPc: true, known: false }),
    ];
    expect(ips(orderDevices(devices))).toEqual(['192.168.50.200', '192.168.50.13']);
  });

  it('does not change the input array', () => {
    const devices = [
      makeDevice({ mac: 'AA:AA:AA:00:00:01', ip: '192.168.50.20' }),
      makeDevice({ mac: 'AA:AA:AA:00:00:02', ip: '192.168.50.10' }),
    ];
    orderDevices(devices);
    expect(ips(devices)).toEqual(['192.168.50.20', '192.168.50.10']);
  });

  it('breaks an IP tie by MAC so the order is stable', () => {
    const devices = [
      makeDevice({ mac: 'AA:AA:AA:00:00:02', ip: '192.168.50.20' }),
      makeDevice({ mac: 'AA:AA:AA:00:00:01', ip: '192.168.50.20' }),
    ];
    expect(orderDevices(devices).map((d) => d.mac)).toEqual([
      'AA:AA:AA:00:00:01',
      'AA:AA:AA:00:00:02',
    ]);
  });
});

describe('safeLabel', () => {
  it('is deviceLabel for an ordinary device', () => {
    expect(safeLabel(makeDevice({ vendor: 'Tailspin Gadgets' }))).toBe('Tailspin Gadgets');
  });

  it('never shows a vendor for a randomized MAC', () => {
    expect(safeLabel(makeDevice({ randomizedMac: true, vendor: 'Wingtip Toys, Inc.' }))).toBe(
      'Private MAC device',
    );
  });

  it('keeps a name the user gave to a randomized-MAC device', () => {
    expect(safeLabel(makeDevice({ randomizedMac: true, name: 'Phone', vendor: 'X' }))).toBe('Phone');
  });

  it('is Unknown device when a remembered device has no name, vendor or IP, never the MAC', () => {
    expect(safeLabel(makeDevice({ ip: '', mac: 'AA:BB:CC:00:00:01' }))).toBe('Unknown device');
  });
});
