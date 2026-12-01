import { describe, expect, it } from 'vitest';

import { makeDevice } from '../testing-fixtures';
import { DeviceType } from './models';
import { deviceLabel, iconFor, isLocallyAdministeredMac } from './device-label';

describe('deviceLabel', () => {
  it('prefers the name', () => {
    expect(deviceLabel(makeDevice({ name: 'Office PC', vendor: 'Fabrikam Computers' }))).toBe('Office PC');
  });

  it('falls back to the vendor when the name is null or blank', () => {
    expect(deviceLabel(makeDevice({ name: null, vendor: 'Fabrikam Computers' }))).toBe('Fabrikam Computers');
    expect(deviceLabel(makeDevice({ name: '   ', vendor: 'Fabrikam Computers' }))).toBe('Fabrikam Computers');
  });

  it('says Private MAC device for a randomized MAC without name or vendor', () => {
    expect(deviceLabel(makeDevice({ randomizedMac: true }))).toBe('Private MAC device');
  });

  it('keeps a name over the private label', () => {
    expect(deviceLabel(makeDevice({ randomizedMac: true, name: 'Phone' }))).toBe('Phone');
  });

  it('falls back to the IP', () => {
    expect(deviceLabel(makeDevice({ ip: '192.168.50.77', vendor: ' ' }))).toBe('192.168.50.77');
  });

  it('does not truncate long names', () => {
    const long = 'A very long device name indeed';
    expect(deviceLabel(makeDevice({ name: long }))).toBe(long);
  });
});

describe('iconFor', () => {
  it('uses router for the gateway whatever its type', () => {
    expect(iconFor(makeDevice({ isGateway: true, deviceType: 'phone' }))).toBe('router');
  });

  it('maps every device type', () => {
    const expected: Record<DeviceType, string> = {
      desktop: 'desktop',
      laptop: 'desktop',
      phone: 'phone',
      tablet: 'phone',
      tv: 'tv',
      speaker: 'speaker',
      printer: 'box',
      console: 'box',
      iot: 'chip',
      router: 'router',
      extender: 'mesh',
      other: 'box',
    };
    for (const [type, icon] of Object.entries(expected)) {
      expect(iconFor(makeDevice({ deviceType: type as DeviceType }))).toBe(icon);
    }
  });

  it('uses the neutral box when there is no type', () => {
    expect(iconFor(makeDevice({ deviceType: null }))).toBe('box');
  });

  it('uses desktop for this PC when it has no type', () => {
    expect(iconFor(makeDevice({ isThisPc: true, deviceType: null }))).toBe('desktop');
  });

  it('keeps an explicit type for this PC', () => {
    expect(iconFor(makeDevice({ isThisPc: true, deviceType: 'laptop' }))).toBe('desktop');
    expect(iconFor(makeDevice({ isThisPc: true, deviceType: 'tv' }))).toBe('tv');
  });

  it('uses router for the ISP (upstream) router whatever its type', () => {
    expect(iconFor(makeDevice({ isUpstreamRouter: true, network: 1, deviceType: null }))).toBe('router');
    expect(iconFor(makeDevice({ isUpstreamRouter: true, network: 1, deviceType: 'tv' }))).toBe('router');
  });

  it('uses the mesh icon for a range extender', () => {
    expect(iconFor(makeDevice({ deviceType: 'extender' }))).toBe('mesh');
  });

  it('uses router for an untyped gateway', () => {
    expect(iconFor(makeDevice({ isGateway: true, deviceType: null }))).toBe('router');
  });
});

describe('isLocallyAdministeredMac', () => {
  it('is true when bit 1 of the first octet is set (2, 6, A, E)', () => {
    expect(isLocallyAdministeredMac('A6:00:00:00:00:01')).toBe(true);
    expect(isLocallyAdministeredMac('0A:00:00:00:00:01')).toBe(true);
    expect(isLocallyAdministeredMac('02:00:00:00:00:01')).toBe(true);
    expect(isLocallyAdministeredMac('FE:00:00:00:00:01')).toBe(true);
  });

  it('is false for a universally administered MAC', () => {
    expect(isLocallyAdministeredMac('A4:5E:60:00:00:01')).toBe(false);
    expect(isLocallyAdministeredMac('00:11:22:00:00:01')).toBe(false);
    expect(isLocallyAdministeredMac('A1:00:00:00:00:01')).toBe(false);
  });

  it('accepts lower case and dashes', () => {
    expect(isLocallyAdministeredMac('a6:00:00:00:00:01')).toBe(true);
    expect(isLocallyAdministeredMac('a4-5e-60-00-00-01')).toBe(false);
  });

  it('is false for malformed input', () => {
    expect(isLocallyAdministeredMac('')).toBe(false);
    expect(isLocallyAdministeredMac('A6:00:00')).toBe(false);
    expect(isLocallyAdministeredMac('ZZ:74:2A:00:00:01')).toBe(false);
    expect(isLocallyAdministeredMac('A6:00:00:00:00:01:FF')).toBe(false);
  });
});
