import { describe, expect, it } from 'vitest';

import { Device, NetworkFacts, Snapshot } from '../core/models';
import { makeDevice, makeFacts, makeOutsideSnapshot } from '../testing-fixtures';
import { outsideCards } from './outside-cards';

const wifi = (over: Partial<NetworkFacts> = {}): NetworkFacts =>
  makeFacts({
    name: 'CoffeeCorner_Guest',
    connection: 'wifi',
    wifiSecurity: 'open',
    wifiSignal: 78,
    wifiBand: '5 GHz',
    windowsCategory: 'public',
    ...over,
  });
const cable = (over: Partial<NetworkFacts> = {}): NetworkFacts =>
  makeFacts({ name: null, connection: 'wired', wifiSecurity: null, wifiSignal: null, wifiBand: null, ...over });

function cards(network: NetworkFacts, devices?: Device[]) {
  const base = makeOutsideSnapshot();
  const snapshot: Snapshot = { ...base, network, devices: devices ?? base.devices };
  return outsideCards(snapshot);
}

describe('outsideCards', () => {
  describe('card 1: devices here now', () => {
    it('counts every device of the look, the router and this PC included', () => {
      expect(cards(wifi()).devices).toEqual({ title: '7 Devices Here Now', subtitle: 'Router + 6 devices' });
    });

    it('uses the singular for one device besides the router, and for a lone device', () => {
      const router = makeDevice({ mac: 'BB:BB:BB:00:00:01', isGateway: true });
      const pc = makeDevice({ mac: 'BB:BB:BB:00:00:57', isThisPc: true });
      expect(cards(wifi(), [router, pc]).devices).toEqual({ title: '2 Devices Here Now', subtitle: 'Router + 1 device' });
      expect(cards(wifi(), [pc]).devices).toEqual({ title: '1 Device Here Now', subtitle: '1 device' });
    });

    it('without a device flagged as the router the subtitle is just the count', () => {
      const devices = [makeDevice({ mac: 'BB:BB:BB:00:00:57' }), makeDevice({ mac: 'BB:BB:BB:00:00:12' })];
      expect(cards(wifi(), devices).devices.subtitle).toBe('2 devices');
    });
  });

  describe('card 2: the network', () => {
    it('Wi-Fi: the name, band and signal', () => {
      expect(cards(wifi()).network).toEqual({
        name: 'CoffeeCorner_Guest',
        text: '',
        subtitle: 'Wi-Fi · 5 GHz · signal 78%',
        icon: 'wifi',
      });
    });

    it('drops the parts Windows did not give', () => {
      expect(cards(wifi({ wifiSignal: null })).network.subtitle).toBe('Wi-Fi · 5 GHz');
      expect(cards(wifi({ wifiBand: null })).network.subtitle).toBe('Wi-Fi · signal 78%');
      expect(cards(wifi({ wifiBand: null, wifiSignal: null })).network.subtitle).toBe('Wi-Fi');
    });

    it('an unreadable name reads Wi-Fi; a blank one too', () => {
      expect(cards(wifi({ name: null })).network).toMatchObject({ name: null, text: 'Wi-Fi' });
      expect(cards(wifi({ name: '   ' })).network).toMatchObject({ name: null, text: 'Wi-Fi' });
    });

    it('a cable: Cable / Wired connection with the lan icon', () => {
      expect(cards(cable()).network).toEqual({ name: null, text: 'Cable', subtitle: 'Wired connection', icon: 'lan' });
    });

    it('another connection: its name or Other connection', () => {
      expect(cards(cable({ connection: 'other' })).network).toEqual({
        name: null,
        text: 'Other connection',
        subtitle: null,
        icon: 'lan',
      });
      expect(cards(cable({ connection: 'other', name: 'Phone hotspot' })).network).toEqual({
        name: 'Phone hotspot',
        text: '',
        subtitle: 'Other connection',
        icon: 'lan',
      });
    });
  });

  describe('card 3: the kind of network', () => {
    it('public, open Wi-Fi: warn, alert', () => {
      expect(cards(wifi()).kind).toEqual({
        title: 'Public Network',
        subtitle: 'Open Wi-Fi · no password',
        icon: 'alert',
        warn: true,
      });
    });

    it('public, secured Wi-Fi: still warn', () => {
      expect(cards(wifi({ wifiSecurity: 'secured' })).kind).toEqual({
        title: 'Public Network',
        subtitle: 'Password protected',
        icon: 'alert',
        warn: true,
      });
    });

    it('public, security unknown: no subtitle', () => {
      expect(cards(wifi({ wifiSecurity: null })).kind).toEqual({ title: 'Public Network', subtitle: null, icon: 'alert', warn: true });
    });

    it('private, secured: the trust icon, no warn', () => {
      expect(cards(wifi({ windowsCategory: 'private', wifiSecurity: 'secured' })).kind).toEqual({
        title: 'Private Network',
        subtitle: 'Password protected',
        icon: 'trust',
        warn: false,
      });
    });

    it('private but open Wi-Fi: warn and alert', () => {
      expect(cards(wifi({ windowsCategory: 'private' })).kind).toEqual({
        title: 'Private Network',
        subtitle: 'Open Wi-Fi · no password',
        icon: 'alert',
        warn: true,
      });
    });

    it('domain: Domain Network, trust', () => {
      expect(cards(wifi({ windowsCategory: 'domain', wifiSecurity: null })).kind).toEqual({
        title: 'Domain Network',
        subtitle: null,
        icon: 'trust',
        warn: false,
      });
      expect(cards(cable({ windowsCategory: 'domain' })).kind.title).toBe('Domain Network');
    });

    it('category unknown: the Wi-Fi security alone is the title', () => {
      expect(cards(wifi({ windowsCategory: null })).kind).toEqual({
        title: 'Open Wi-Fi · no password',
        subtitle: null,
        icon: 'alert',
        warn: true,
      });
      expect(cards(wifi({ windowsCategory: null, wifiSecurity: 'secured' })).kind).toEqual({
        title: 'Password protected',
        subtitle: null,
        icon: 'lock',
        warn: false,
      });
    });

    it('neither: Unknown Network Type, no subtitle', () => {
      expect(cards(wifi({ windowsCategory: null, wifiSecurity: null })).kind).toEqual({
        title: 'Unknown Network Type',
        subtitle: null,
        icon: 'unknown',
        warn: false,
      });
    });

    it('on a cable the Wi-Fi security is ignored', () => {
      expect(cards(cable({ windowsCategory: 'private', wifiSecurity: 'open' })).kind).toEqual({
        title: 'Private Network',
        subtitle: null,
        icon: 'trust',
        warn: false,
      });
      expect(cards(cable({ windowsCategory: 'public' })).kind).toEqual({ title: 'Public Network', subtitle: null, icon: 'alert', warn: true });
      expect(cards(cable({ windowsCategory: null, wifiSecurity: 'secured' })).kind.title).toBe('Unknown Network Type');
    });
  });

  describe('card 4: this PC', () => {
    it('Wi-Fi, public: Windows hides this PC here', () => {
      expect(cards(wifi()).pc).toEqual({ title: 'This PC · Wi-Fi', ip: '10.0.0.58', note: 'Windows hides this PC here' });
    });

    it('cable, private: discoverable by others here', () => {
      expect(cards(cable()).pc).toEqual({ title: 'This PC · Cable', ip: '10.0.0.58', note: 'discoverable by others here' });
      expect(cards(wifi({ windowsCategory: 'private' })).pc.note).toBe('discoverable by others here');
    });

    it('domain or an unknown category: no note', () => {
      expect(cards(cable({ windowsCategory: 'domain' })).pc.note).toBeNull();
      expect(cards(wifi({ windowsCategory: null })).pc.note).toBeNull();
    });

    it('another connection: This PC', () => {
      expect(cards(cable({ connection: 'other', windowsCategory: null })).pc.title).toBe('This PC');
    });
  });
});
