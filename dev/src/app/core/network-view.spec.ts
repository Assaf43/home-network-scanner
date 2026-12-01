import { describe, expect, it } from 'vitest';

import {
  ISP_MAKER,
  makeDashedSnapshot,
  makeDevice,
  makeOutsideSnapshot,
  makeSnapshot,
  makeTwoNetworkSnapshot,
  makeUpstreamNetwork,
} from '../testing-fixtures';
import { Snapshot } from './models';
import {
  adapterKindText,
  ispRouterMaker,
  isExtenderGuess,
  networkView,
  subnetText,
} from './network-view';

describe('networkView: which tree, table, KPI and header to show', () => {
  it('is single without a snapshot', () => {
    expect(networkView(null, false)).toEqual({ kind: 'single' });
  });

  it('is single with one network and no upstream router', () => {
    expect(networkView(makeSnapshot(), false)).toEqual({ kind: 'single' });
  });

  it('is two at home when the networks list has an upstream entry', () => {
    const s = makeTwoNetworkSnapshot();
    const v = networkView(s, false);
    expect(v.kind).toBe('two');
    if (v.kind !== 'two') return;
    expect(v.primary.id).toBe(0);
    expect(v.upstream.id).toBe(1);
    expect(v.upstream.role).toBe('upstream');
  });

  it('is two even when the upstream entry comes first and the primary is missing a role match', () => {
    const s = makeTwoNetworkSnapshot();
    const v = networkView({ ...s, networks: [...s.networks].reverse() }, false);
    expect(v.kind === 'two' && v.primary.role).toBe('primary');
  });

  it('is dashed at home with no upstream entry and the upstream router set', () => {
    expect(networkView(makeDashedSnapshot(), false)).toEqual({ kind: 'dashed', upstreamIp: '192.168.1.1' });
  });

  it('prefers the two-network view when both an upstream entry and the upstream router are set', () => {
    const s = makeTwoNetworkSnapshot({ upstream: { ip: '192.168.1.1' } });
    expect(networkView(s, false).kind).toBe('two');
  });

  it('is single outside, whatever the snapshot holds', () => {
    expect(networkView(makeTwoNetworkSnapshot(), true)).toEqual({ kind: 'single' });
    expect(networkView(makeDashedSnapshot(), true)).toEqual({ kind: 'single' });
    const outside: Snapshot = { ...makeOutsideSnapshot(), upstream: { ip: '10.0.0.254' } };
    expect(networkView(outside, false)).toEqual({ kind: 'single' });
  });
});

describe('subnetText', () => {
  it('shows a /24 as its first three octets and x', () => {
    expect(subnetText('192.168.1.0/24')).toBe('192.168.1.x');
    expect(subnetText('10.20.30.0/24')).toBe('10.20.30.x');
  });

  it('shows any other prefix as the CIDR itself', () => {
    expect(subnetText('192.168.0.0/23')).toBe('192.168.0.0/23');
    expect(subnetText('10.0.0.0/8')).toBe('10.0.0.0/8');
    expect(subnetText('192.168.1.128/25')).toBe('192.168.1.128/25');
  });

  it('keeps anything malformed as it is (trimmed)', () => {
    expect(subnetText(' 192.168.1/24 ')).toBe('192.168.1/24');
    expect(subnetText('')).toBe('');
  });
});

describe('adapterKindText', () => {
  it('names the three kinds as the table and KPI say them', () => {
    expect(adapterKindText('wired')).toBe('Cable');
    expect(adapterKindText('wifi')).toBe('Wi-Fi');
    expect(adapterKindText('other')).toBe('Another adapter');
  });
});

describe('ispRouterMaker', () => {
  const net = makeUpstreamNetwork({ gatewayVendor: 'Network Vendor Inc.' });

  it('is the upstream router device vendor first', () => {
    const router = makeDevice({ vendor: ' Device Vendor ', isUpstreamRouter: true, network: 1 });
    expect(ispRouterMaker(router, net)).toBe('Device Vendor');
  });

  it('falls back to the network entry when the device has no vendor or is missing', () => {
    expect(ispRouterMaker(makeDevice({ vendor: null, isUpstreamRouter: true }), net)).toBe('Network Vendor Inc.');
    expect(ispRouterMaker(null, net)).toBe('Network Vendor Inc.');
  });

  it('never takes the vendor of a private (randomized) MAC', () => {
    const router = makeDevice({ vendor: 'Leaky Inc', randomizedMac: true, isUpstreamRouter: true });
    expect(ispRouterMaker(router, makeUpstreamNetwork({ gatewayVendor: null }))).toBeNull();
  });

  it('is null when nothing is known', () => {
    expect(ispRouterMaker(null, makeUpstreamNetwork({ gatewayVendor: '  ' }))).toBeNull();
  });
});

describe('isExtenderGuess', () => {
  const up = 1;
  const candidate = (over = {}) => makeDevice({ network: up, vendor: ISP_MAKER, ...over });

  it('guesses a device of the upstream network with the ISP router maker and no type', () => {
    expect(isExtenderGuess(candidate(), ISP_MAKER, up)).toBe(true);
  });

  it('compares the maker without case and surrounding spaces', () => {
    expect(isExtenderGuess(candidate({ vendor: '  example ROUTERS ltd. ' }), ISP_MAKER, up)).toBe(true);
    expect(isExtenderGuess(candidate(), '  EXAMPLE routers LTD.', up)).toBe(true);
  });

  it('does not guess a different maker', () => {
    expect(isExtenderGuess(candidate({ vendor: 'Acme Devices' }), ISP_MAKER, up)).toBe(false);
  });

  it('does not guess when either maker is missing', () => {
    expect(isExtenderGuess(candidate({ vendor: null }), ISP_MAKER, up)).toBe(false);
    expect(isExtenderGuess(candidate({ vendor: '  ' }), ISP_MAKER, up)).toBe(false);
    expect(isExtenderGuess(candidate(), null, up)).toBe(false);
  });

  it('never guesses a private-MAC device, even when a vendor was sent', () => {
    expect(isExtenderGuess(candidate({ randomizedMac: true }), ISP_MAKER, up)).toBe(false);
  });

  it('never guesses the ISP router itself', () => {
    expect(isExtenderGuess(candidate({ isUpstreamRouter: true }), ISP_MAKER, up)).toBe(false);
  });

  it('disappears once any device type is set', () => {
    expect(isExtenderGuess(candidate({ deviceType: 'extender' }), ISP_MAKER, up)).toBe(false);
    expect(isExtenderGuess(candidate({ deviceType: 'tv' }), ISP_MAKER, up)).toBe(false);
  });

  it('never guesses a device of the primary network (the main router included)', () => {
    expect(isExtenderGuess(candidate({ network: 0 }), ISP_MAKER, up)).toBe(false);
    expect(isExtenderGuess(candidate({ network: 0, isGateway: true }), ISP_MAKER, up)).toBe(false);
  });
});
