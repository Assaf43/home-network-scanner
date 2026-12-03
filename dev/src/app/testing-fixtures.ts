import { vi } from 'vitest';
import { computed, signal } from '@angular/core';

import {
  Device,
  DeviceType,
  HomeRouter,
  LockConfirmation,
  LockState,
  NetworkFacts,
  NetworkInfo,
  NetworkQuestion,
  OfflineDevice,
  PingResult,
  Place,
  SecondNetworkQuestion,
  Snapshot,
  SpeedResult,
} from './core/models';
import type { Access, SpeedFailure } from './core/network.service';

/** Test helpers: a fake NetworkService with writable signals and snapshot/device builders. */
export function makeDevice(over: Partial<Device> = {}): Device {
  return {
    mac: 'AA:BB:CC:DD:EE:01',
    ip: '192.168.50.10',
    vendor: null,
    name: null,
    known: true,
    randomizedMac: false,
    isGateway: false,
    isThisPc: false,
    deviceType: null,
    firstSeen: 1700000000,
    lastSeen: 1700000000,
    network: 0,
    upstreamIp: null,
    isUpstreamRouter: false,
    ...over,
  };
}

export function makeOfflineDevice(over: Partial<OfflineDevice> = {}): OfflineDevice {
  return {
    mac: 'AA:BB:CC:DD:EF:01',
    lastIp: '192.168.50.26',
    vendor: null,
    name: null,
    known: true,
    randomizedMac: false,
    deviceType: null,
    firstSeen: 1700000000,
    lastSeen: 1700000000,
    network: 0,
    ...over,
  };
}

/** `n` devices with distinct ascending MACs (…:00, …:01, …); `gatewayIndex` marks one as the router. */
export function makeDevices(n: number, opts: { gatewayIndex?: number } = {}): Device[] {
  return Array.from({ length: n }, (_, i) => {
    const byte = i.toString(16).toUpperCase().padStart(2, '0');
    return makeDevice({
      mac: `AA:BB:CC:DD:EE:${byte}`,
      ip: `192.168.50.${i + 10}`,
      isGateway: i === opts.gatewayIndex,
    });
  });
}

/** Invented maker names of the home devices below (none is a real company). */
export const HOME_MAKERS = {
  router: 'Contoso Network Equipment Inc.',
  pc: 'Fabrikam Computers',
  tv: 'Contoso Displays',
  radio: 'Northwind Audio',
  box: 'Wingtip Toys, Inc.',
  gadget: 'Tailspin Gadgets',
} as const;

/**
 * A small home network: router, this PC, named and unnamed known devices, a private-MAC phone
 * and one new device. Invented hosts, MACs and makers; given in a scrambled order on purpose.
 */
export function makeHomeDevices(): Device[] {
  return [
    makeDevice({ mac: 'AA:AA:AA:00:00:08', ip: '192.168.50.47', vendor: HOME_MAKERS.gadget, known: false, deviceType: 'iot' }),
    makeDevice({ mac: 'AA:AA:AA:00:00:05', ip: '192.168.50.86', name: 'Kitchen Radio', vendor: HOME_MAKERS.radio, deviceType: 'speaker' }),
    makeDevice({ mac: 'AA:AA:AA:00:00:01', ip: '192.168.50.1', name: null, vendor: HOME_MAKERS.router, isGateway: true, deviceType: 'router' }),
    makeDevice({ mac: 'AA:AA:AA:00:00:06', ip: '192.168.50.93', randomizedMac: true, deviceType: 'phone' }),
    makeDevice({ mac: 'AA:AA:AA:00:00:04', ip: '192.168.50.71', name: 'טלוויזיה בסלון', vendor: HOME_MAKERS.tv, deviceType: 'tv' }),
    makeDevice({ mac: 'AA:AA:AA:00:00:02', ip: '192.168.50.23', name: 'Office PC', vendor: HOME_MAKERS.pc, isThisPc: true, deviceType: 'desktop' }),
    makeDevice({ mac: 'AA:AA:AA:00:00:03', ip: '192.168.50.34', vendor: HOME_MAKERS.box }),
  ];
}

export function makeSnapshot(over: Partial<Snapshot> = {}): Snapshot {
  return {
    takenAt: 1700000000,
    host: {
      localIp: '192.168.50.23',
      prefixLen: 24,
      gatewayIp: '192.168.50.1',
      dnsServers: ['192.168.50.1', '192.168.50.13'],
      connection: 'wired',
      linkSpeedMbps: 1000,
      ipv6Enabled: true,
      secondAdapter: null,
    },
    publicIp: { ip: '203.0.113.77', changedSinceLast: false },
    devices: [],
    offlineDevices: [],
    changes: { joined: [], left: [], leftDevices: [], previousTakenAt: 1699999820 },
    place: 'home',
    network: makeFacts(),
    networks: [makePrimaryNetwork()],
    upstream: null,
    ...over,
  };
}

/** The one (primary) network of the home above: 192.168.50.0/24 over a cable. */
export function makePrimaryNetwork(over: Partial<NetworkInfo> = {}): NetworkInfo {
  return {
    id: 0,
    subnet: '192.168.50.0/24',
    gatewayIp: '192.168.50.1',
    gatewayMac: 'AA:AA:AA:00:00:01',
    gatewayVendor: 'Acme Networks',
    via: 'cable',
    role: 'primary',
    ...over,
  };
}

/** The made-up ISP router's network (192.168.1.0/24) seen over this PC's Wi-Fi. */
export function makeUpstreamNetwork(over: Partial<NetworkInfo> = {}): NetworkInfo {
  return {
    id: 1,
    subnet: '192.168.1.0/24',
    gatewayIp: '192.168.1.1',
    gatewayMac: 'CA:FE:00:00:01:01',
    gatewayVendor: 'Example Routers Ltd.',
    via: 'wifi',
    role: 'upstream',
    ...over,
  };
}

/** The made-up maker of the ISP router (and of its range extender). */
export const ISP_MAKER = 'Example Routers Ltd.';

/**
 * Devices of the upstream network (id 1): the ISP router, a likely range extender (same maker,
 * no type), and two other devices. Made-up MACs; scrambled order on purpose.
 */
export function makeUpstreamDevices(): Device[] {
  const d = (over: Partial<Device>) => makeDevice({ network: 1, ...over });
  return [
    d({ mac: 'CA:FE:00:00:01:21', ip: '192.168.1.21', vendor: 'Acme Devices' }),
    d({ mac: 'CA:FE:00:00:01:01', ip: '192.168.1.1', vendor: ISP_MAKER, isUpstreamRouter: true }),
    d({ mac: 'CA:FE:00:00:01:44', ip: '192.168.1.44', vendor: 'Widget Ltd' }),
    d({ mac: 'CA:FE:00:00:01:07', ip: '192.168.1.7', vendor: ISP_MAKER }),
  ];
}

/**
 * A home seen over two networks (cable to the main router, Wi-Fi to the ISP router): the home
 * devices above (the main router also seen at 192.168.1.20 upstream) plus `makeUpstreamDevices`.
 */
export function makeTwoNetworkSnapshot(over: Partial<Snapshot> = {}): Snapshot {
  const home = makeHomeDevices().map((d) => (d.isGateway ? { ...d, upstreamIp: '192.168.1.20' } : d));
  const base = makeSnapshot();
  return makeSnapshot({
    host: {
      ...base.host,
      secondAdapter: {
        localIp: '192.168.1.30',
        prefixLen: 24,
        gatewayIp: '192.168.1.1',
        connection: 'wifi',
        linkSpeedMbps: 433,
      },
    },
    devices: [...home, ...makeUpstreamDevices()],
    networks: [makePrimaryNetwork(), makeUpstreamNetwork()],
    upstream: null,
    ...over,
  });
}

/** A single-adapter home where the probe found the ISP router in front of the main router (dashed). */
export function makeDashedSnapshot(over: Partial<Snapshot> = {}): Snapshot {
  return makeSnapshot({ devices: makeHomeDevices(), upstream: { ip: '192.168.1.1' }, ...over });
}

/** Facts of the home network above (a cable to a made-up router). */
export function makeFacts(over: Partial<NetworkFacts> = {}): NetworkFacts {
  return {
    name: null,
    connection: 'wired',
    gatewayIp: '192.168.50.1',
    gatewayMac: 'AA:AA:AA:00:00:01',
    gatewayVendor: 'Acme Networks',
    wifiSecurity: null,
    wifiSignal: null,
    wifiBand: null,
    windowsCategory: 'private',
    ...over,
  };
}

/** The normal question: an open café Wi-Fi the app has not seen before. */
export function makeQuestion(over: Partial<NetworkQuestion> = {}): NetworkQuestion {
  return {
    facts: makeFacts({
      name: 'CoffeeCorner_Guest',
      connection: 'wifi',
      gatewayIp: '10.0.0.1',
      gatewayMac: 'BB:BB:BB:00:00:01',
      gatewayVendor: null,
      wifiSecurity: 'open',
      wifiSignal: 78,
      wifiBand: '5 GHz',
      windowsCategory: 'public',
    }),
    knownHere: 0,
    knownTotal: 8,
    looksLikeHome: false,
    looksLikeHomeReason: null,
    internetLine: 'unknown',
    canRemember: true,
    routerForgotten: false,
    ...over,
  };
}

/** The `looksLikeHome` question: home after the router was replaced (cable, new router). */
export function makeNewRouterQuestion(over: Partial<NetworkQuestion> = {}): NetworkQuestion {
  return {
    facts: makeFacts({
      gatewayIp: '192.168.50.1',
      gatewayMac: 'CC:CC:CC:00:00:01',
      gatewayVendor: 'Example Routers Ltd.',
      windowsCategory: 'private',
    }),
    knownHere: 7,
    knownTotal: 8,
    looksLikeHome: true,
    looksLikeHomeReason: 'devices',
    internetLine: 'unknown',
    canRemember: true,
    routerForgotten: false,
    ...over,
  };
}

/** The second-network question: a made-up neighbour Wi-Fi seen by a second adapter at home. */
export function makeSecondNetwork(over: Partial<SecondNetworkQuestion> = {}): SecondNetworkQuestion {
  return {
    name: 'UpstairsNet',
    connection: 'wifi',
    gatewayIp: '192.168.1.1',
    gatewayMac: 'DE:AD:00:00:01:01',
    gatewayVendor: 'Example Routers Ltd.',
    internetLine: 'different',
    mainRouterSeen: false,
    routerForgotten: false,
    ...over,
  };
}

/**
 * A made-up café network as an Outside look: router, this PC, makers, two private MACs
 * and one device with no maker. Made-up MACs; every device as Rust sends it outside (no name,
 * no type, known, first seen = last seen = takenAt).
 */
export function makeOutsideDevices(takenAt = 1700000000): Device[] {
  const d = (over: Partial<Device>) => makeDevice({ known: true, firstSeen: takenAt, lastSeen: takenAt, ...over });
  return [
    d({ mac: 'BB:BB:BB:00:00:44', ip: '10.0.0.46', vendor: 'Litware Electronics' }),
    d({ mac: 'BB:BB:BB:00:00:01', ip: '10.0.0.1', vendor: 'Example Routers Ltd.', isGateway: true }),
    d({ mac: 'BA:BB:BB:00:00:23', ip: '10.0.0.24', randomizedMac: true }),
    d({ mac: 'BB:BB:BB:00:00:57', ip: '10.0.0.58', vendor: 'Example PC Maker', isThisPc: true }),
    d({ mac: 'BB:BB:BB:00:00:12', ip: '10.0.0.13', vendor: 'Wingtip Toys, Inc.' }),
    d({ mac: 'BE:BB:BB:00:00:31', ip: '10.0.0.35', randomizedMac: true }),
    d({ mac: 'BB:BB:BB:00:00:90', ip: '10.0.0.79' }),
  ];
}

/** An Outside snapshot of the café (open, public Wi-Fi); nothing remembered, no changes. */
export function makeOutsideSnapshot(over: Partial<Snapshot> = {}): Snapshot {
  const takenAt = over.takenAt ?? 1700000000;
  return makeSnapshot({
    takenAt,
    host: {
      localIp: '10.0.0.58',
      prefixLen: 24,
      gatewayIp: '10.0.0.1',
      dnsServers: ['10.0.0.1'],
      connection: 'wifi',
      linkSpeedMbps: 433,
      ipv6Enabled: false,
      secondAdapter: null,
    },
    publicIp: { ip: '198.51.100.42', changedSinceLast: false },
    devices: makeOutsideDevices(takenAt),
    offlineDevices: [],
    changes: { joined: [], left: [], leftDevices: [], previousTakenAt: null },
    place: 'outside',
    network: makeQuestion().facts,
    networks: [
      makePrimaryNetwork({
        subnet: '10.0.0.0/24',
        gatewayIp: '10.0.0.1',
        gatewayMac: 'BB:BB:BB:00:00:01',
        gatewayVendor: null,
        via: 'wifi',
      }),
    ],
    upstream: null,
    ...over,
  });
}

export function makeFakeNetwork() {
  const place = signal<Place | null>(null);
  const question = signal<NetworkQuestion | null>(null);
  const secondNetwork = signal<SecondNetworkQuestion | null>(null);
  return {
    snapshot: signal<Snapshot | null>(null),
    outside: computed(() => place() === 'outside'),
    asking: computed(() => place() === 'unknown' && question() !== null),
    secondNetwork,
    askingSecond: computed(() => place() === 'home' && secondNetwork() !== null && question() === null),
    answeringSecond: signal(false),
    answerSecondNetwork: vi.fn((_include: boolean) => Promise.resolve()),
    routerSilent: signal(false),
    outsideSpeed: signal<SpeedResult | null>(null),
    scanning: signal(false),
    manualScanning: signal(false),
    connected: signal(true),
    error: signal<string | null>(null),
    lastUpdated: signal<number | null>(null),
    place,
    question,
    answering: signal(false),
    answerError: signal<string | null>(null),
    answerNetwork: vi.fn((_place: 'home' | 'outside', _gatewayMac?: string | null) => Promise.resolve()),
    autoScanSeconds: 60,
    speed: signal<SpeedResult | null>(null),
    speedTesting: signal(false),
    speedFailure: signal<SpeedFailure | null>(null),
    loadLastSpeed: vi.fn(() => Promise.resolve()),
    runSpeedTest: vi.fn(() => Promise.resolve()),
    scan: vi.fn((_opts?: { manual?: boolean }) => Promise.resolve()),
    requestScan: vi.fn(() => Promise.resolve()),
    startAutoScan: vi.fn(),
    stopAutoScan: vi.fn(),
    renameDevice: vi.fn((_mac: string, _name: string) => Promise.resolve()),
    setDeviceKnown: vi.fn((_mac: string, _known: boolean) => Promise.resolve()),
    setDeviceType: vi.fn((_mac: string, _type: DeviceType | null) => Promise.resolve()),
    pingDevice: vi.fn((_mac: string) =>
      Promise.resolve<PingResult>({ reachable: true, rttMs: 3 }),
    ),
    wakeDevice: vi.fn((_mac: string) => Promise.resolve()),
    access: signal<Access>('open'),
    lockState: signal<LockState | null>(LOCK_OFF),
    unlocking: signal(false),
    unlockFailed: signal(false),
    start: vi.fn(() => Promise.resolve()),
    stop: vi.fn(),
    unlock: vi.fn(() => Promise.resolve()),
    refreshLockState: vi.fn(() => Promise.resolve<LockState | null>(LOCK_OFF)),
    setLockEnabled: vi.fn((_enabled: boolean) => Promise.resolve<LockConfirmation>('verified')),
    lockNotice: signal(false),
    hideLockNotice: vi.fn(),
    homeNetworks: vi.fn(() => Promise.resolve<HomeRouter[]>([])),
    forgetHomeRouter: vi.fn((_mac: string) => Promise.resolve()),
  };
}

/** The lock as it is by default: off, Windows can confirm. */
export const LOCK_OFF: LockState = { enabled: false, locked: false, available: true };

/** Invented home routers (made-up MACs and makers): the main router and the ISP router. */
export function makeHomeRouters(): HomeRouter[] {
  return [
    { mac: 'AA:AA:AA:00:00:01', vendor: 'Contoso Network Equipment Inc.', addedAt: 1764417600, role: 'main', hereNow: true },
    { mac: 'CA:FE:00:00:01:01', vendor: 'Example Routers Ltd.', addedAt: 1764504000, role: 'isp', hereNow: false },
  ];
}
