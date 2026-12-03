import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));

import {
  HomeRouter,
  LockAnswer,
  LockState,
  NetworkFacts,
  NetworkQuestion,
  PlaceReport,
  SecondNetworkQuestion,
  Snapshot,
  SpeedResult,
} from './models';
import { NetworkService } from './network.service';

// Local fixtures: importing testing-fixtures.ts (it imports vitest and Angular) here would bypass
// the @tauri-apps mock above in the unit-test bundle.
function makeFacts(over: Partial<NetworkFacts> = {}): NetworkFacts {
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

function makeQuestion(over: Partial<NetworkQuestion> = {}): NetworkQuestion {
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

function makeNewRouterQuestion(): NetworkQuestion {
  return { ...makeQuestion(), facts: makeFacts({ gatewayMac: 'CC:CC:CC:00:00:01' }), knownHere: 7, looksLikeHome: true };
}

const snapshotFixture: Snapshot = {
  takenAt: 1700000000,
  host: {
    localIp: '192.168.50.23',
    prefixLen: 24,
    gatewayIp: '192.168.50.1',
    dnsServers: ['192.168.50.1'],
    connection: 'wired',
    linkSpeedMbps: 1000,
    ipv6Enabled: true,
    secondAdapter: null,
  },
  publicIp: { ip: '203.0.113.77', changedSinceLast: false },
  devices: [
    {
      mac: 'A4:5E:60:00:00:01',
      ip: '192.168.50.1',
      vendor: 'Acme Networks',
      name: null,
      known: true,
      randomizedMac: false,
      isGateway: true,
      isThisPc: false,
      deviceType: null,
      firstSeen: 1700000000,
      lastSeen: 1700000000,
      network: 0,
      upstreamIp: null,
      isUpstreamRouter: false,
    },
  ],
  offlineDevices: [],
  changes: { joined: [], left: [], leftDevices: [], previousTakenAt: null },
  place: 'home',
  network: makeFacts(),
  networks: [
    {
      id: 0,
      subnet: '192.168.50.0/24',
      gatewayIp: '192.168.50.1',
      gatewayMac: 'A4:5E:60:00:00:01',
      gatewayVendor: 'Acme Networks',
      via: 'cable',
      role: 'primary',
    },
  ],
  upstream: null,
};

type Handler = (args?: Record<string, unknown>) => Promise<unknown>;

/** Answers each command with its own handler; an unexpected command rejects. */
function route(handlers: Record<string, Handler>): void {
  invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
    const handler = handlers[cmd];
    return handler ? handler(args) : Promise.reject(`unexpected ${cmd}`);
  });
}

function calls(cmd: string): number {
  return invokeMock.mock.calls.filter((c) => c[0] === cmd).length;
}

const home: PlaceReport = { place: 'home', question: null, secondNetwork: null, routerSilent: false };
const outside: PlaceReport = { place: 'outside', question: null, secondNetwork: null, routerSilent: false };
const unknownWith = (question: NetworkQuestion): PlaceReport => ({
  place: 'unknown',
  question,
  secondNetwork: null,
  routerSilent: false,
});

function makeSecond(over: Partial<SecondNetworkQuestion> = {}): SecondNetworkQuestion {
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
const homeWithSecond = (second: SecondNetworkQuestion = makeSecond()): PlaceReport => ({ ...home, secondNetwork: second });
const silentHome: PlaceReport = { ...home, routerSilent: true };
const outsideSnapshot: Snapshot = { ...snapshotFixture, takenAt: 1700000300, place: 'outside', network: makeQuestion().facts };

describe('NetworkService', () => {
  let service: NetworkService;

  beforeEach(() => {
    invokeMock.mockReset();
    TestBed.configureTestingModule({});
    service = TestBed.inject(NetworkService);
  });

  it('starts idle, connected, with no snapshot', () => {
    expect(service.snapshot()).toBeNull();
    expect(service.scanning()).toBe(false);
    expect(service.connected()).toBe(true);
    expect(service.error()).toBeNull();
  });

  it('marks disconnected and keeps the last snapshot on NO_NETWORK', async () => {
    invokeMock.mockResolvedValueOnce(snapshotFixture);
    await service.scan();
    invokeMock.mockRejectedValueOnce('NO_NETWORK');
    await service.scan();
    expect(service.connected()).toBe(false);
    expect(service.error()).toBeNull();
    expect(service.snapshot()).toEqual(snapshotFixture);
  });

  it('exposes other failures as an error and stays connected', async () => {
    invokeMock.mockRejectedValueOnce('OS: boom');
    await service.scan();
    expect(service.connected()).toBe(true);
    expect(service.error()).toBe('OS: boom');
  });

  it('clears scanning when the scan settles', async () => {
    invokeMock.mockResolvedValueOnce(snapshotFixture);
    await service.scan();
    expect(service.scanning()).toBe(false);
    expect(service.snapshot()).toEqual(snapshotFixture);
  });

  it('a successful scan after a failure reconnects and clears the error', async () => {
    invokeMock.mockRejectedValueOnce('NO_NETWORK');
    await service.scan();
    invokeMock.mockRejectedValueOnce('OS: boom');
    await service.scan();
    invokeMock.mockResolvedValueOnce(snapshotFixture);
    await service.scan();
    expect(service.connected()).toBe(true);
    expect(service.error()).toBeNull();
  });

  it('ignores scan() while a scan is already running', async () => {
    let resolve!: (s: Snapshot) => void;
    invokeMock.mockReturnValueOnce(new Promise<Snapshot>((r) => (resolve = r)));
    const first = service.scan();
    expect(service.scanning()).toBe(true);
    await service.scan();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    resolve(snapshotFixture);
    await first;
    expect(service.scanning()).toBe(false);
  });

  describe('requestScan', () => {
    it('scans right away when idle', async () => {
      invokeMock.mockResolvedValueOnce(snapshotFixture);
      await service.requestScan();
      expect(invokeMock).toHaveBeenCalledTimes(1);
      expect(invokeMock).toHaveBeenCalledWith('scan_network');
      expect(service.snapshot()).toEqual(snapshotFixture);
    });

    it('during a scan runs one more scan right after it finishes', async () => {
      let resolve!: (s: Snapshot) => void;
      invokeMock.mockReturnValueOnce(new Promise<Snapshot>((r) => (resolve = r)));
      invokeMock.mockResolvedValueOnce({ ...snapshotFixture, takenAt: 1700000099 });
      const running = service.scan();
      const requested = service.requestScan();
      expect(invokeMock).toHaveBeenCalledTimes(1);
      resolve(snapshotFixture);
      await running;
      await requested;
      expect(invokeMock).toHaveBeenCalledTimes(2);
      expect(service.snapshot()?.takenAt).toBe(1700000099);
      expect(service.scanning()).toBe(false);
    });

    it('called three times during one scan gives exactly one follow-up', async () => {
      let resolve!: (s: Snapshot) => void;
      invokeMock.mockReturnValueOnce(new Promise<Snapshot>((r) => (resolve = r)));
      invokeMock.mockResolvedValue(snapshotFixture);
      const running = service.scan();
      const all = Promise.all([service.requestScan(), service.requestScan(), service.requestScan()]);
      resolve(snapshotFixture);
      await running;
      await all;
      expect(invokeMock).toHaveBeenCalledTimes(2);
    });

    it('does not leave a follow-up pending for a later idle call', async () => {
      invokeMock.mockResolvedValue(snapshotFixture);
      await service.requestScan();
      await service.requestScan();
      expect(invokeMock).toHaveBeenCalledTimes(2);
    });
  });

  it('invokes rename_device and set_device_known with the Rust argument names', async () => {
    invokeMock.mockResolvedValue(undefined);
    await service.renameDevice('AA:BB:CC:DD:EE:FF', 'Living Room TV');
    await service.setDeviceKnown('AA:BB:CC:DD:EE:FF', true);
    expect(invokeMock).toHaveBeenNthCalledWith(1, 'rename_device', {
      mac: 'AA:BB:CC:DD:EE:FF',
      name: 'Living Room TV',
    });
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'set_device_known', {
      mac: 'AA:BB:CC:DD:EE:FF',
      known: true,
    });
  });

  it('lets a rename rejection propagate to the caller', async () => {
    invokeMock.mockRejectedValueOnce('INVALID_NAME');
    await expect(service.renameDevice('AA:BB:CC:DD:EE:FF', '')).rejects.toBe('INVALID_NAME');
  });

  it('starts with no lastUpdated and manualScanning off', () => {
    expect(service.lastUpdated()).toBeNull();
    expect(service.manualScanning()).toBe(false);
    expect(service.autoScanSeconds).toBe(60);
  });

  it('sets lastUpdated from snapshot.takenAt on success only', async () => {
    invokeMock.mockResolvedValueOnce(snapshotFixture);
    await service.scan();
    expect(service.lastUpdated()).toBe(1700000000);
    invokeMock.mockRejectedValueOnce('NO_NETWORK');
    await service.scan();
    invokeMock.mockRejectedValueOnce('OS: boom');
    await service.scan();
    expect(service.lastUpdated()).toBe(1700000000);
  });

  it('treats SCAN_IN_PROGRESS as a silent no-op', async () => {
    invokeMock.mockResolvedValueOnce(snapshotFixture);
    await service.scan();
    invokeMock.mockRejectedValueOnce('NO_NETWORK');
    await service.scan();
    invokeMock.mockRejectedValueOnce('SCAN_IN_PROGRESS');
    await service.scan();
    expect(service.error()).toBeNull();
    expect(service.connected()).toBe(false);
    expect(service.snapshot()).toEqual(snapshotFixture);
    expect(service.scanning()).toBe(false);
  });

  it('treats ROUTER_SILENT (home kept by grace) as a silent no-op', async () => {
    invokeMock.mockResolvedValueOnce(snapshotFixture);
    await service.scan();
    invokeMock.mockRejectedValueOnce('ROUTER_SILENT');
    await service.scan({ manual: true });
    expect(service.snapshot()).toEqual(snapshotFixture);
    expect(service.lastUpdated()).toBe(1700000000);
    expect(service.error()).toBeNull();
    expect(service.connected()).toBe(true);
    expect(service.place()).toBe('home');
    expect(service.scanning()).toBe(false);
    expect(service.manualScanning()).toBe(false);
    expect(calls('network_place')).toBe(0);
  });

  it('ROUTER_SILENT keeps a shown error and a disconnected state as they are', async () => {
    invokeMock.mockResolvedValueOnce(snapshotFixture);
    await service.scan();
    invokeMock.mockRejectedValueOnce('OS: boom');
    await service.scan();
    invokeMock.mockRejectedValueOnce('ROUTER_SILENT');
    await service.scan();
    expect(service.error()).toBe('OS: boom');
    invokeMock.mockRejectedValueOnce('NO_NETWORK');
    await service.scan();
    invokeMock.mockRejectedValueOnce('ROUTER_SILENT');
    await service.scan();
    expect(service.connected()).toBe(false);
    expect(service.snapshot()).toEqual(snapshotFixture);
  });

  it('a Wake refused with ROUTER_SILENT is passed on without asking the place (no miss counted)', async () => {
    route({ wake_device: () => Promise.reject('ROUTER_SILENT') });
    await expect(service.wakeDevice('AA:BB:CC:DD:EE:FF')).rejects.toBe('ROUTER_SILENT');
    expect(calls('network_place')).toBe(0);
    expect(calls('scan_network')).toBe(0);
    expect(service.error()).toBeNull();
  });

  it('tracks manual scans separately from automatic ones', async () => {
    let resolve!: (s: Snapshot) => void;
    invokeMock.mockReturnValueOnce(new Promise<Snapshot>((r) => (resolve = r)));
    const manual = service.scan({ manual: true });
    expect(service.scanning()).toBe(true);
    expect(service.manualScanning()).toBe(true);
    resolve(snapshotFixture);
    await manual;
    expect(service.manualScanning()).toBe(false);

    invokeMock.mockReturnValueOnce(new Promise<Snapshot>((r) => (resolve = r)));
    const auto = service.scan();
    expect(service.scanning()).toBe(true);
    expect(service.manualScanning()).toBe(false);
    resolve(snapshotFixture);
    await auto;
  });

  it('a manual scan that is ignored because one is running does not flag manualScanning', async () => {
    let resolve!: (s: Snapshot) => void;
    invokeMock.mockReturnValueOnce(new Promise<Snapshot>((r) => (resolve = r)));
    const auto = service.scan();
    await service.scan({ manual: true });
    expect(service.manualScanning()).toBe(false);
    resolve(snapshotFixture);
    await auto;
  });

  it('invokes the new device commands with the Rust argument names', async () => {
    invokeMock.mockResolvedValueOnce(undefined);
    await service.setDeviceType('AA:AA:AA:00:00:01', 'tv');
    invokeMock.mockResolvedValueOnce(undefined);
    await service.setDeviceType('AA:AA:AA:00:00:01', null);
    invokeMock.mockResolvedValueOnce({ reachable: true, rttMs: 4 });
    const ping = await service.pingDevice('AA:AA:AA:00:00:01');
    invokeMock.mockResolvedValueOnce(undefined);
    await service.wakeDevice('AA:AA:AA:00:00:01');
    expect(ping).toEqual({ reachable: true, rttMs: 4 });
    expect(invokeMock).toHaveBeenNthCalledWith(1, 'set_device_type', {
      mac: 'AA:AA:AA:00:00:01',
      deviceType: 'tv',
    });
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'set_device_type', {
      mac: 'AA:AA:AA:00:00:01',
      deviceType: null,
    });
    expect(invokeMock).toHaveBeenNthCalledWith(3, 'ping_device', { mac: 'AA:AA:AA:00:00:01' });
    expect(invokeMock).toHaveBeenNthCalledWith(4, 'wake_device', { mac: 'AA:AA:AA:00:00:01' });
  });

  it('lets rejections of the new commands propagate', async () => {
    invokeMock.mockRejectedValue('NOT_FOUND');
    await expect(service.setDeviceType('AA:AA:AA:00:00:01', 'tv')).rejects.toBe('NOT_FOUND');
    await expect(service.pingDevice('AA:AA:AA:00:00:01')).rejects.toBe('NOT_FOUND');
    await expect(service.wakeDevice('AA:AA:AA:00:00:01')).rejects.toBe('NOT_FOUND');
  });

  describe('speed test', () => {
    const result: SpeedResult = { takenAt: 1700000100, downMbps: 940.2, upMbps: 38.4, pingMs: 12 };

    it('starts with no result, not testing, no failure', () => {
      expect(service.speed()).toBeNull();
      expect(service.speedTesting()).toBe(false);
      expect(service.speedFailure()).toBeNull();
    });

    it('loadLastSpeed reads last_speed_test into speed', async () => {
      invokeMock.mockResolvedValueOnce(result);
      await service.loadLastSpeed();
      expect(invokeMock).toHaveBeenCalledWith('last_speed_test');
      expect(service.speed()).toEqual(result);
    });

    it('loadLastSpeed keeps null when nothing was saved or the call fails', async () => {
      invokeMock.mockResolvedValueOnce(null);
      await service.loadLastSpeed();
      expect(service.speed()).toBeNull();
      invokeMock.mockRejectedValueOnce('SQL: boom');
      await service.loadLastSpeed();
      expect(service.speed()).toBeNull();
      expect(service.speedFailure()).toBeNull();
    });

    it('runSpeedTest sets testing while running, then the result, and clears an old error', async () => {
      invokeMock.mockRejectedValueOnce('SPEED_TEST_FAILED');
      await service.runSpeedTest();
      expect(service.speedFailure()?.message).toBe('Speed test failed');

      let finish!: (r: SpeedResult) => void;
      invokeMock.mockReturnValueOnce(new Promise<SpeedResult>((r) => (finish = r)));
      const run = service.runSpeedTest();
      expect(service.speedTesting()).toBe(true);
      finish(result);
      await run;
      expect(invokeMock).toHaveBeenLastCalledWith('run_speed_test_cmd');
      expect(service.speedTesting()).toBe(false);
      expect(service.speed()).toEqual(result);
      expect(service.speedFailure()).toBeNull();
    });

    it('is a no-op while a test is already running', async () => {
      let finish!: (r: SpeedResult) => void;
      invokeMock.mockReturnValueOnce(new Promise<SpeedResult>((r) => (finish = r)));
      const first = service.runSpeedTest();
      await service.runSpeedTest();
      expect(invokeMock).toHaveBeenCalledTimes(1);
      finish(result);
      await first;
    });

    it('a failure sets the error, keeps the previous result and ends testing', async () => {
      invokeMock.mockResolvedValueOnce(result);
      await service.loadLastSpeed();
      invokeMock.mockRejectedValueOnce('SPEED_TEST_FAILED');
      await service.runSpeedTest();
      expect(service.speedFailure()?.message).toBe('Speed test failed');
      expect(service.speed()).toEqual(result);
      expect(service.speedTesting()).toBe(false);
    });

    it('SPEED_TEST_RATE_LIMITED gets its own message', async () => {
      invokeMock.mockRejectedValueOnce('SPEED_TEST_RATE_LIMITED');
      await service.runSpeedTest();
      expect(service.speedFailure()?.message).toBe('Speed test is limited right now. Try again in a few minutes.');
      invokeMock.mockRejectedValueOnce('OS: something else');
      await service.runSpeedTest();
      expect(service.speedFailure()?.message).toBe('Speed test failed');
    });

    it('starting a run clears the previous error right away', async () => {
      invokeMock.mockRejectedValueOnce('SPEED_TEST_FAILED');
      await service.runSpeedTest();
      expect(service.speedFailure()).not.toBeNull();
      let finish!: (r: SpeedResult) => void;
      invokeMock.mockReturnValueOnce(new Promise<SpeedResult>((r) => (finish = r)));
      const run = service.runSpeedTest();
      expect(service.speedFailure()).toBeNull();
      finish(result);
      await run;
    });

    it('records the failure kind, message and time, and clears it when the next run starts', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(1700000500 * 1000));
      try {
        expect(service.speedFailure()).toBeNull();
        invokeMock.mockRejectedValueOnce('SPEED_TEST_RATE_LIMITED');
        await service.runSpeedTest();
        expect(service.speedFailure()).toEqual({
          kind: 'limited',
          message: 'Speed test is limited right now. Try again in a few minutes.',
          at: 1700000500,
        });
        invokeMock.mockRejectedValueOnce('OS: boom');
        const run = service.runSpeedTest();
        expect(service.speedFailure()).toBeNull();
        await run;
        expect(service.speedFailure()).toEqual({ kind: 'failed', message: 'Speed test failed', at: 1700000500 });
        invokeMock.mockResolvedValueOnce(result);
        await service.runSpeedTest();
        expect(service.speedFailure()).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('SPEED_TEST_IN_PROGRESS leaves no failure record', async () => {
      invokeMock.mockRejectedValueOnce('SPEED_TEST_IN_PROGRESS');
      await service.runSpeedTest();
      expect(service.speedFailure()).toBeNull();
    });

    it('SPEED_TEST_IN_PROGRESS from Rust is a silent no-op', async () => {
      invokeMock.mockRejectedValueOnce('SPEED_TEST_IN_PROGRESS');
      await service.runSpeedTest();
      expect(service.speedFailure()).toBeNull();
      expect(service.speedTesting()).toBe(false);
    });
  });

  describe('auto scan', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      service.stopAutoScan();
      vi.useRealTimers();
    });

    it('asks the place, scans at home right away and then every 60 s', async () => {
      route({ network_place: () => Promise.resolve(home), scan_network: () => Promise.resolve(snapshotFixture) });
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(0);
      expect(invokeMock.mock.calls.map((c) => c[0])).toEqual(['network_place', 'scan_network']);
      expect(service.place()).toBe('home');
      await vi.advanceTimersByTimeAsync(59_000);
      expect(calls('scan_network')).toBe(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(calls('network_place')).toBe(2);
      expect(calls('scan_network')).toBe(2);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls('scan_network')).toBe(3);
    });

    it('a tick whose scan is ROUTER_SILENT keeps the screen and the timer, and asks nothing more', async () => {
      const scans: Array<() => Promise<unknown>> = [
        () => Promise.resolve(snapshotFixture),
        () => Promise.reject('ROUTER_SILENT'),
        () => Promise.reject('ROUTER_SILENT'),
        () => Promise.resolve({ ...snapshotFixture, takenAt: 1700000240 }),
      ];
      route({ network_place: () => Promise.resolve(home), scan_network: () => scans.shift()!() });
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(0);
      expect(service.lastUpdated()).toBe(1700000000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(invokeMock.mock.calls.map((c) => c[0])).toEqual(['network_place', 'scan_network', 'network_place', 'scan_network']);
      expect(service.snapshot()).toEqual(snapshotFixture);
      expect(service.lastUpdated()).toBe(1700000000);
      expect(service.error()).toBeNull();
      expect(service.connected()).toBe(true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls('network_place')).toBe(3);
      expect(calls('scan_network')).toBe(3);
      // the router answers again: the next tick scans as usual
      await vi.advanceTimersByTimeAsync(60_000);
      expect(service.lastUpdated()).toBe(1700000240);
      expect(calls('network_place')).toBe(4);
    });

    it('does not create a second timer when started twice', async () => {
      route({ network_place: () => Promise.resolve(home), scan_network: () => Promise.resolve(snapshotFixture) });
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(0);
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls('scan_network')).toBe(2);
    });

    it('skips a tick while a scan is still running', async () => {
      let resolve!: (s: Snapshot) => void;
      let first = true;
      route({
        network_place: () => Promise.resolve(home),
        scan_network: () => {
          if (!first) return Promise.resolve(snapshotFixture);
          first = false;
          return new Promise<Snapshot>((r) => (resolve = r));
        },
      });
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls('scan_network')).toBe(1);
      expect(calls('network_place')).toBe(1);
      resolve(snapshotFixture);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls('scan_network')).toBe(2);
    });

    it('keeps retrying after NO_NETWORK and after an error', async () => {
      const scans: Array<() => Promise<unknown>> = [
        () => Promise.reject('OS: boom'),
        () => Promise.resolve(snapshotFixture),
      ];
      let placeCalls = 0;
      route({
        network_place: () => (placeCalls++ === 0 ? Promise.reject('NO_NETWORK') : Promise.resolve(home)),
        scan_network: () => scans.shift()!(),
      });
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(0);
      expect(service.connected()).toBe(false);
      expect(calls('scan_network')).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(service.error()).toBe('OS: boom');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls('scan_network')).toBe(2);
      expect(service.connected()).toBe(true);
      expect(service.error()).toBeNull();
    });

    it('stopAutoScan stops further scans, and start works again afterwards', async () => {
      route({ network_place: () => Promise.resolve(home), scan_network: () => Promise.resolve(snapshotFixture) });
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(0);
      service.stopAutoScan();
      await vi.advanceTimersByTimeAsync(180_000);
      expect(calls('scan_network')).toBe(1);
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls('scan_network')).toBe(2);
    });

    it('on an unknown network: no scan, the question is set, and the tick only asks the place', async () => {
      const question = makeQuestion();
      route({ network_place: () => Promise.resolve(unknownWith(question)) });
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(0);
      expect(service.place()).toBe('unknown');
      expect(service.question()).toEqual(question);
      expect(service.error()).toBeNull();
      await vi.advanceTimersByTimeAsync(300_000);
      expect(invokeMock.mock.calls.map((c) => c[0])).toEqual(Array(6).fill('network_place'));
    });

    it('unknown with a router that did not identify itself: back home, the dialog closes and one scan runs', async () => {
      const places = [unknownWith(makeQuestion({ canRemember: false, facts: makeFacts({ gatewayMac: null }) })), home];
      route({
        network_place: () => Promise.resolve(places.length > 1 ? places.shift() : places[0]),
        scan_network: () => Promise.resolve(snapshotFixture),
      });
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(0);
      expect(service.asking()).toBe(true);
      expect(calls('scan_network')).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(service.asking()).toBe(false);
      expect(service.place()).toBe('home');
      expect(service.question()).toBeNull();
      expect(calls('scan_network')).toBe(1);
      expect(service.snapshot()).toEqual(snapshotFixture);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls('scan_network')).toBe(2);
    });

    it('unknown: a tick with another network replaces the question; an equal one keeps the same object', async () => {
      const first = makeQuestion();
      const next = makeNewRouterQuestion();
      const places = [unknownWith(first), unknownWith({ ...first, facts: { ...first.facts } }), unknownWith(next)];
      route({ network_place: () => Promise.resolve(places.shift()) });
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(0);
      const shown = service.question();
      expect(shown).toEqual(first);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(service.question()).toBe(shown);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(service.question()).toEqual(next);
      expect(calls('scan_network')).toBe(0);
    });

    it('a place reply requested before an answer is ignored (it cannot reopen the dialog)', async () => {
      let late!: (r: PlaceReport) => void;
      const places: Array<() => Promise<PlaceReport>> = [
        () => Promise.resolve(unknownWith(makeQuestion())),
        () => new Promise<PlaceReport>((r) => (late = r)),
      ];
      route({
        network_place: () => places.shift()!(),
        answer_network: () => Promise.resolve(undefined),
        scan_network: () => Promise.resolve(outsideSnapshot),
      });
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls('network_place')).toBe(2);
      await service.answerNetwork('outside');
      expect(service.place()).toBe('outside');
      late(unknownWith(makeQuestion()));
      await vi.advanceTimersByTimeAsync(0);
      expect(service.place()).toBe('outside');
      expect(service.question()).toBeNull();
      expect(service.asking()).toBe(false);
      expect(service.snapshot()).toEqual(outsideSnapshot);
    });

    it('a place reply requested while an answer is in flight is ignored', async () => {
      let answered!: () => void;
      let late!: (r: PlaceReport) => void;
      route({
        scan_network: () => Promise.reject('NETWORK_UNKNOWN'),
        network_place: () => Promise.resolve(unknownWith(makeQuestion())),
      });
      await service.scan();
      route({
        answer_network: () => new Promise<void>((r) => (answered = r)),
        rename_device: () => Promise.reject('NOT_ALLOWED'),
        network_place: () => new Promise<PlaceReport>((r) => (late = r)),
        scan_network: () => Promise.resolve(outsideSnapshot),
      });
      invokeMock.mockClear();
      const answer = service.answerNetwork('outside');
      // An action refused meanwhile asks the place while the answer is still in flight.
      const refused = service.renameDevice('AA:BB:CC:DD:EE:FF', 'x').catch(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls('network_place')).toBe(1);
      answered();
      await answer;
      late(unknownWith(makeNewRouterQuestion()));
      await refused;
      expect(service.place()).toBe('outside');
      expect(service.question()).toBeNull();
    });

    it('outside: the tick asks the place and never scans while it stays outside', async () => {
      route({
        network_place: () => Promise.resolve(unknownWith(makeQuestion())),
        answer_network: () => Promise.resolve(undefined),
        scan_network: () => Promise.resolve(outsideSnapshot),
      });
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(0);
      await service.answerNetwork('outside');
      expect(service.snapshot()).toEqual(outsideSnapshot);
      route({ network_place: () => Promise.resolve(outside) });
      invokeMock.mockClear();
      await vi.advanceTimersByTimeAsync(300_000);
      expect(invokeMock.mock.calls.map((c) => c[0])).toEqual(Array(5).fill('network_place'));
      expect(service.place()).toBe('outside');
      expect(service.snapshot()).toEqual(outsideSnapshot);
    });

    it('outside: back home the tick leaves the Outside screen, scans once and the automatic scan resumes', async () => {
      route({
        network_place: () => Promise.resolve(unknownWith(makeQuestion())),
        answer_network: () => Promise.resolve(undefined),
        scan_network: () => Promise.resolve(outsideSnapshot),
      });
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(0);
      await service.answerNetwork('outside');
      route({ network_place: () => Promise.resolve(home), scan_network: () => Promise.resolve(snapshotFixture) });
      invokeMock.mockClear();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(invokeMock.mock.calls.map((c) => c[0])).toEqual(['network_place', 'scan_network']);
      expect(service.place()).toBe('home');
      expect(service.outside()).toBe(false);
      expect(service.snapshot()).toEqual(snapshotFixture);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls('scan_network')).toBe(2);
    });

    it('outside: a tick on an unknown network shows its question and drops the Outside snapshot', async () => {
      route({
        network_place: () => Promise.resolve(unknownWith(makeQuestion())),
        answer_network: () => Promise.resolve(undefined),
        scan_network: () => Promise.resolve(outsideSnapshot),
      });
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(0);
      await service.answerNetwork('outside');
      const next = makeNewRouterQuestion();
      route({ network_place: () => Promise.resolve(unknownWith(next)) });
      invokeMock.mockClear();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(invokeMock.mock.calls.map((c) => c[0])).toEqual(['network_place']);
      expect(service.asking()).toBe(true);
      expect(service.question()).toEqual(next);
      expect(service.snapshot()).toBeNull();
      expect(service.lastUpdated()).toBeNull();
    });

    it('unknown: a tick that says outside (chosen earlier this run) shows Outside without scanning', async () => {
      const places = [unknownWith(makeQuestion()), outside];
      route({ network_place: () => Promise.resolve(places.length > 1 ? places.shift() : places[0]) });
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(service.place()).toBe('outside');
      expect(service.asking()).toBe(false);
      expect(service.snapshot()).toBeNull();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(calls('scan_network')).toBe(0);
    });

    it('clears the home snapshot and lastUpdated when the network becomes unknown', async () => {
      const places = [home, unknownWith(makeQuestion())];
      route({
        network_place: () => Promise.resolve(places.shift()),
        scan_network: () => Promise.resolve(snapshotFixture),
      });
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(0);
      expect(service.snapshot()).toEqual(snapshotFixture);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(service.place()).toBe('unknown');
      expect(service.snapshot()).toBeNull();
      expect(service.lastUpdated()).toBeNull();
      expect(calls('scan_network')).toBe(1);
    });

    it('outside but disconnected: the tick keeps asking the place and recovers by itself', async () => {
      const scans: Array<() => Promise<unknown>> = [
        () => Promise.resolve(outsideSnapshot),
        () => Promise.reject('NO_NETWORK'),
      ];
      route({ scan_network: () => scans.shift()!() });
      await service.scan({ manual: true });
      expect(service.place()).toBe('outside');
      await service.scan({ manual: true });
      expect(service.connected()).toBe(false);
      route({ network_place: () => Promise.resolve(home), scan_network: () => Promise.resolve(snapshotFixture) });
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(0);
      expect(service.place()).toBe('home');
      expect(service.connected()).toBe(true);
      expect(service.snapshot()).toEqual(snapshotFixture);
    });
  });

  describe('the network question', () => {
    it('NETWORK_UNKNOWN from a scan is not an error: unknown, no stale data, and the question is fetched', async () => {
      const question = makeQuestion();
      route({ scan_network: () => Promise.resolve(snapshotFixture) });
      await service.scan();
      expect(service.lastUpdated()).toBe(1700000000);
      route({
        scan_network: () => Promise.reject('NETWORK_UNKNOWN'),
        network_place: () => Promise.resolve(unknownWith(question)),
      });
      await service.scan();
      expect(service.error()).toBeNull();
      expect(service.connected()).toBe(true);
      expect(service.place()).toBe('unknown');
      expect(service.question()).toEqual(question);
      expect(service.snapshot()).toBeNull();
      expect(service.lastUpdated()).toBeNull();
      expect(service.scanning()).toBe(false);
    });

    it('does not scan at all while the place is unknown', async () => {
      route({ scan_network: () => Promise.reject('NETWORK_UNKNOWN'), network_place: () => Promise.resolve(unknownWith(makeQuestion())) });
      await service.scan();
      invokeMock.mockClear();
      await service.scan({ manual: true });
      await service.requestScan();
      expect(invokeMock).not.toHaveBeenCalled();
    });

    it('a successful scan sets the place from the snapshot and clears the question', async () => {
      route({ scan_network: () => Promise.resolve(outsideSnapshot) });
      await service.scan({ manual: true });
      expect(service.place()).toBe('outside');
      expect(service.question()).toBeNull();
    });

    describe('answerNetwork', () => {
      async function openQuestion(question: NetworkQuestion = makeQuestion()): Promise<void> {
        route({ scan_network: () => Promise.reject('NETWORK_UNKNOWN'), network_place: () => Promise.resolve(unknownWith(question)) });
        await service.scan();
        expect(service.question()).toEqual(question);
      }

      it('Outside sends the shown gateway MAC, then scans once as a user-started scan', async () => {
        await openQuestion();
        let finish!: (s: Snapshot) => void;
        route({
          answer_network: () => Promise.resolve(undefined),
          scan_network: () => new Promise<Snapshot>((r) => (finish = r)),
        });
        invokeMock.mockClear();
        const answer = service.answerNetwork('outside');
        await vi.waitFor(() => expect(calls('scan_network')).toBe(1));
        expect(invokeMock).toHaveBeenNthCalledWith(1, 'answer_network', { place: 'outside', gatewayMac: 'BB:BB:BB:00:00:01' });
        expect(service.manualScanning()).toBe(true);
        expect(service.question()).toBeNull();
        finish(outsideSnapshot);
        await answer;
        expect(calls('scan_network')).toBe(1);
        expect(service.place()).toBe('outside');
        expect(service.snapshot()).toEqual(outsideSnapshot);
      });

      it('At home sends home with the shown MAC, then the home scan sets the place to home', async () => {
        await openQuestion(makeNewRouterQuestion());
        route({ answer_network: () => Promise.resolve(undefined), scan_network: () => Promise.resolve(snapshotFixture) });
        invokeMock.mockClear();
        await service.answerNetwork('home');
        expect(invokeMock.mock.calls).toEqual([
          ['answer_network', { place: 'home', gatewayMac: 'CC:CC:CC:00:00:01' }],
          ['scan_network'],
        ]);
        expect(service.place()).toBe('home');
        expect(service.question()).toBeNull();
      });

      it('sends null when the question showed no gateway MAC', async () => {
        await openQuestion(makeQuestion({ canRemember: false, facts: makeFacts({ gatewayMac: null }) }));
        route({ answer_network: () => Promise.resolve(undefined), scan_network: () => Promise.resolve(outsideSnapshot) });
        invokeMock.mockClear();
        await service.answerNetwork('outside');
        expect(invokeMock).toHaveBeenNthCalledWith(1, 'answer_network', { place: 'outside', gatewayMac: null });
      });

      it('without an open question uses the snapshot MAC (the Outside screen), or an explicit one', async () => {
        route({ scan_network: () => Promise.resolve(outsideSnapshot), answer_network: () => Promise.resolve(undefined) });
        await service.scan({ manual: true });
        invokeMock.mockClear();
        await service.answerNetwork('home');
        expect(invokeMock).toHaveBeenNthCalledWith(1, 'answer_network', { place: 'home', gatewayMac: 'BB:BB:BB:00:00:01' });
        invokeMock.mockClear();
        await service.answerNetwork('home', 'DD:DD:DD:00:00:01');
        expect(invokeMock).toHaveBeenNthCalledWith(1, 'answer_network', { place: 'home', gatewayMac: 'DD:DD:DD:00:00:01' });
      });

      it('with no question and no snapshot sends null', async () => {
        route({ answer_network: () => Promise.resolve(undefined), scan_network: () => Promise.resolve(outsideSnapshot) });
        await service.answerNetwork('outside');
        expect(invokeMock).toHaveBeenNthCalledWith(1, 'answer_network', { place: 'outside', gatewayMac: null });
      });

      it('a failed answer keeps the question, shows the line, does not scan; a retry clears the line', async () => {
        await openQuestion();
        let fail!: (e: string) => void;
        route({ answer_network: () => new Promise((_, rej) => (fail = rej)) });
        invokeMock.mockClear();
        const answer = service.answerNetwork('outside');
        expect(service.answering()).toBe(true);
        await service.answerNetwork('home');
        expect(calls('answer_network')).toBe(1);
        fail('SQL: boom');
        await answer;
        expect(service.answering()).toBe(false);
        expect(service.answerError()).toBe('Could not save your choice. Try again.');
        expect(service.question()).not.toBeNull();
        expect(service.place()).toBe('unknown');
        expect(calls('scan_network')).toBe(0);
        expect(service.error()).toBeNull();

        route({ answer_network: () => Promise.resolve(undefined), scan_network: () => Promise.resolve(outsideSnapshot) });
        const retry = service.answerNetwork('outside');
        expect(service.answerError()).toBeNull();
        await retry;
        expect(service.place()).toBe('outside');
      });

      it('NETWORK_CHANGED on answer asks the place again; home scans once', async () => {
        await openQuestion();
        route({
          answer_network: () => Promise.reject('NETWORK_CHANGED'),
          network_place: () => Promise.resolve(home),
          scan_network: () => Promise.resolve(snapshotFixture),
        });
        invokeMock.mockClear();
        await service.answerNetwork('outside');
        expect(invokeMock.mock.calls.map((c) => c[0])).toEqual(['answer_network', 'network_place', 'scan_network']);
        expect(service.place()).toBe('home');
        expect(service.answerError()).toBeNull();
        expect(service.question()).toBeNull();
      });

      it('NETWORK_CHANGED on answer to another unknown network shows its question, no scan', async () => {
        await openQuestion();
        const next = makeNewRouterQuestion();
        route({ answer_network: () => Promise.reject('NETWORK_CHANGED'), network_place: () => Promise.resolve(unknownWith(next)) });
        invokeMock.mockClear();
        await service.answerNetwork('outside');
        expect(calls('scan_network')).toBe(0);
        expect(service.question()).toEqual(next);
        expect(service.answerError()).toBeNull();
      });
    });

    describe('NETWORK_CHANGED from a scan', () => {
      it('is not an error: asks the place and scans once more at home', async () => {
        const scans: Array<() => Promise<unknown>> = [
          () => Promise.reject('NETWORK_CHANGED'),
          () => Promise.resolve(snapshotFixture),
        ];
        route({ scan_network: () => scans.shift()!(), network_place: () => Promise.resolve(home) });
        await service.scan({ manual: true });
        expect(invokeMock.mock.calls.map((c) => c[0])).toEqual(['scan_network', 'network_place', 'scan_network']);
        expect(service.error()).toBeNull();
        expect(service.snapshot()).toEqual(snapshotFixture);
      });

      it('follows up at most once per call', async () => {
        route({ scan_network: () => Promise.reject('NETWORK_CHANGED'), network_place: () => Promise.resolve(home) });
        await service.scan();
        expect(calls('scan_network')).toBe(2);
        expect(calls('network_place')).toBe(2);
        expect(service.error()).toBeNull();
        expect(service.scanning()).toBe(false);
      });

      it('to an unknown network shows the question and does not scan', async () => {
        const question = makeQuestion();
        route({ scan_network: () => Promise.reject('NETWORK_CHANGED'), network_place: () => Promise.resolve(unknownWith(question)) });
        await service.scan();
        expect(calls('scan_network')).toBe(1);
        expect(service.question()).toEqual(question);
        expect(service.place()).toBe('unknown');
      });

      it('to an outside network only reflects the place', async () => {
        route({ scan_network: () => Promise.reject('NETWORK_CHANGED'), network_place: () => Promise.resolve(outside) });
        await service.scan();
        expect(calls('scan_network')).toBe(1);
        expect(service.place()).toBe('outside');
        expect(service.error()).toBeNull();
      });
    });

    it('a place that does not match the snapshot drops the snapshot (no home data on another network)', async () => {
      route({ scan_network: () => Promise.resolve(snapshotFixture) });
      await service.scan();
      route({ scan_network: () => Promise.reject('NETWORK_CHANGED'), network_place: () => Promise.resolve(outside) });
      await service.scan();
      expect(service.snapshot()).toBeNull();
      expect(service.lastUpdated()).toBeNull();
    });

    it('NO_NETWORK from network_place marks disconnected and keeps the snapshot', async () => {
      route({ scan_network: () => Promise.resolve(snapshotFixture) });
      await service.scan();
      route({ scan_network: () => Promise.reject('NETWORK_CHANGED'), network_place: () => Promise.reject('NO_NETWORK') });
      await service.scan();
      expect(service.connected()).toBe(false);
      expect(service.error()).toBeNull();
      expect(service.snapshot()).toEqual(snapshotFixture);
    });

    it('a failed answer with NO_NETWORK also marks disconnected, so the tick recovers', async () => {
      route({ scan_network: () => Promise.reject('NETWORK_UNKNOWN'), network_place: () => Promise.resolve(unknownWith(makeQuestion())) });
      await service.scan();
      route({ answer_network: () => Promise.reject('NO_NETWORK') });
      await service.answerNetwork('outside');
      expect(service.answerError()).toBe('Could not save your choice. Try again.');
      expect(service.connected()).toBe(false);
    });

    describe('Rescan on an unknown network whose question did not arrive', () => {
      async function unknownWithoutQuestion(): Promise<void> {
        route({ scan_network: () => Promise.reject('NETWORK_UNKNOWN'), network_place: () => Promise.reject('OS: boom') });
        await service.scan();
        expect(service.place()).toBe('unknown');
        expect(service.question()).toBeNull();
      }

      it('asks the place again and shows the question, without scanning', async () => {
        await unknownWithoutQuestion();
        const question = makeQuestion();
        route({ network_place: () => Promise.resolve(unknownWith(question)) });
        invokeMock.mockClear();
        await service.scan({ manual: true });
        expect(invokeMock.mock.calls.map((c) => c[0])).toEqual(['network_place']);
        expect(service.question()).toEqual(question);
      });

      it('scans when the place is now home', async () => {
        await unknownWithoutQuestion();
        route({ network_place: () => Promise.resolve(home), scan_network: () => Promise.resolve(snapshotFixture) });
        invokeMock.mockClear();
        await service.scan({ manual: true });
        expect(invokeMock.mock.calls.map((c) => c[0])).toEqual(['network_place', 'scan_network']);
        expect(service.snapshot()).toEqual(snapshotFixture);
      });

      it('scans when the place is now outside (the owner asked for it)', async () => {
        await unknownWithoutQuestion();
        route({ network_place: () => Promise.resolve(outside), scan_network: () => Promise.resolve(outsideSnapshot) });
        invokeMock.mockClear();
        await service.scan({ manual: true });
        expect(invokeMock.mock.calls.map((c) => c[0])).toEqual(['network_place', 'scan_network']);
        expect(service.snapshot()).toEqual(outsideSnapshot);
      });

      it('an automatic scan does not ask', async () => {
        await unknownWithoutQuestion();
        invokeMock.mockClear();
        await service.scan();
        expect(invokeMock).not.toHaveBeenCalled();
      });
    });

    describe('NOT_ALLOWED on an action', () => {
      it('an edit asks the place once, applies it and rethrows the rejection unchanged', async () => {
        route({ scan_network: () => Promise.resolve(snapshotFixture) });
        await service.scan();
        const question = makeQuestion();
        route({ set_device_type: () => Promise.reject('NOT_ALLOWED'), network_place: () => Promise.resolve(unknownWith(question)) });
        invokeMock.mockClear();
        await expect(service.setDeviceType('AA:AA:AA:00:00:01', 'tv')).rejects.toBe('NOT_ALLOWED');
        expect(invokeMock.mock.calls.map((c) => c[0])).toEqual(['set_device_type', 'network_place']);
        expect(service.question()).toEqual(question);
        expect(service.snapshot()).toBeNull();
      });

      it('ping does the same', async () => {
        route({ scan_network: () => Promise.resolve(outsideSnapshot) });
        await service.scan({ manual: true });
        route({ ping_device: () => Promise.reject('NOT_ALLOWED'), network_place: () => Promise.resolve(unknownWith(makeQuestion())) });
        invokeMock.mockClear();
        await expect(service.pingDevice('AA:AA:AA:00:00:01')).rejects.toBe('NOT_ALLOWED');
        expect(invokeMock.mock.calls.map((c) => c[0])).toEqual(['ping_device', 'network_place']);
        expect(service.asking()).toBe(true);
      });

      it('back home it also scans once', async () => {
        route({ scan_network: () => Promise.resolve(outsideSnapshot) });
        await service.scan({ manual: true });
        route({
          wake_device: () => Promise.reject('NOT_ALLOWED'),
          network_place: () => Promise.resolve(home),
          scan_network: () => Promise.resolve(snapshotFixture),
        });
        invokeMock.mockClear();
        await expect(service.wakeDevice('AA:AA:AA:00:00:01')).rejects.toBe('NOT_ALLOWED');
        await vi.waitFor(() => expect(service.snapshot()).toEqual(snapshotFixture));
        expect(invokeMock.mock.calls.map((c) => c[0])).toEqual(['wake_device', 'network_place', 'scan_network']);
      });

      it('another rejection does not ask the place', async () => {
        route({ rename_device: () => Promise.reject('INVALID_NAME') });
        await expect(service.renameDevice('AA:AA:AA:00:00:01', '')).rejects.toBe('INVALID_NAME');
        route({ set_device_known: () => Promise.reject('NOT_FOUND') });
        await expect(service.setDeviceKnown('AA:AA:AA:00:00:01', true)).rejects.toBe('NOT_FOUND');
        expect(calls('network_place')).toBe(0);
      });
    });

    it('a scan error line is cleared when the place changes', async () => {
      route({ scan_network: () => Promise.resolve(outsideSnapshot) });
      await service.scan({ manual: true });
      route({ scan_network: () => Promise.reject('OS: boom') });
      await service.scan({ manual: true });
      expect(service.error()).toBe('OS: boom');
      route({ scan_network: () => Promise.reject('NETWORK_CHANGED'), network_place: () => Promise.resolve(home) });
      await service.scan({ manual: true });
      // NETWORK_CHANGED asked the place (home), then the follow-up scan failed again with NETWORK_CHANGED.
      expect(service.place()).toBe('home');
      expect(service.error()).toBeNull();
    });

    it('the error line stays while the place stays the same', async () => {
      route({ scan_network: () => Promise.resolve(snapshotFixture) });
      await service.scan();
      route({ scan_network: () => Promise.reject('OS: boom') });
      await service.scan();
      route({ scan_network: () => Promise.reject('NETWORK_CHANGED'), network_place: () => Promise.resolve(home) });
      await service.scan();
      expect(service.error()).toBe('OS: boom');
    });

    it('starts with no place, no question, not answering', () => {
      expect(service.place()).toBeNull();
      expect(service.question()).toBeNull();
      expect(service.answering()).toBe(false);
      expect(service.answerError()).toBeNull();
    });
  });

  describe('outside', () => {
    it('follows the place, also before the first Outside snapshot and after it failed', async () => {
      route({ scan_network: () => Promise.reject('NETWORK_UNKNOWN'), network_place: () => Promise.resolve(unknownWith(makeQuestion())) });
      await service.scan();
      expect(service.outside()).toBe(false);
      route({ answer_network: () => Promise.resolve(undefined), scan_network: () => Promise.reject('OS: boom') });
      await service.answerNetwork('outside');
      expect(service.snapshot()).toBeNull();
      expect(service.error()).toBe('OS: boom');
      expect(service.outside()).toBe(true);
    });

    it('asking is true only while the place is unknown with its question open', async () => {
      expect(service.asking()).toBe(false);
      route({ scan_network: () => Promise.reject('NETWORK_UNKNOWN'), network_place: () => Promise.resolve(unknownWith(makeQuestion())) });
      await service.scan();
      expect(service.asking()).toBe(true);
      route({ answer_network: () => Promise.resolve(undefined), scan_network: () => Promise.resolve(outsideSnapshot) });
      await service.answerNetwork('outside');
      expect(service.asking()).toBe(false);
    });

    it('is true only while the place is outside', async () => {
      expect(service.outside()).toBe(false);
      route({ scan_network: () => Promise.resolve(snapshotFixture) });
      await service.scan();
      expect(service.outside()).toBe(false);
      route({ scan_network: () => Promise.resolve(outsideSnapshot) });
      await service.scan({ manual: true });
      expect(service.outside()).toBe(true);
      route({ scan_network: () => Promise.resolve(snapshotFixture) });
      await service.scan();
      expect(service.outside()).toBe(false);
    });
  });

  describe('speed test outside', () => {
    const homeResult: SpeedResult = { takenAt: 1700000100, downMbps: 940.2, upMbps: 38.4, pingMs: 12 };
    const outsideResult: SpeedResult = { takenAt: 1700000400, downMbps: 48.1, upMbps: 9.6, pingMs: 31 };
    const otherCafe: Snapshot = {
      ...outsideSnapshot,
      takenAt: 1700000600,
      network: { ...outsideSnapshot.network, gatewayMac: 'EE:EE:EE:00:00:01' },
    };

    async function goOutside(): Promise<void> {
      route({ last_speed_test: () => Promise.resolve(homeResult) });
      await service.loadLastSpeed();
      route({ scan_network: () => Promise.resolve(outsideSnapshot) });
      await service.scan({ manual: true });
      expect(service.place()).toBe('outside');
    }

    async function runOutside(): Promise<void> {
      route({ run_speed_test_cmd: () => Promise.resolve(outsideResult) });
      await service.runSpeedTest();
    }

    it('starts with no Outside result', () => {
      expect(service.outsideSpeed()).toBeNull();
    });

    it('a run made outside goes into its own signal; the home result stays as it was', async () => {
      await goOutside();
      await runOutside();
      expect(service.outsideSpeed()).toEqual(outsideResult);
      expect(service.speed()).toEqual(homeResult);
      expect(service.speedTesting()).toBe(false);
    });

    it('a run made at home goes into the home signal only', async () => {
      route({ scan_network: () => Promise.resolve(snapshotFixture), run_speed_test_cmd: () => Promise.resolve(homeResult) });
      await service.scan();
      await service.runSpeedTest();
      expect(service.speed()).toEqual(homeResult);
      expect(service.outsideSpeed()).toBeNull();
    });

    it('is kept across Rescans on the same network', async () => {
      await goOutside();
      await runOutside();
      route({ scan_network: () => Promise.resolve({ ...outsideSnapshot, takenAt: 1700000900 }) });
      await service.scan({ manual: true });
      expect(service.outsideSpeed()).toEqual(outsideResult);
    });

    it('is cleared when a Rescan shows another router', async () => {
      await goOutside();
      await runOutside();
      route({ scan_network: () => Promise.resolve(otherCafe) });
      await service.scan({ manual: true });
      expect(service.outsideSpeed()).toBeNull();
    });

    it('is cleared when the place is no longer outside, and does not come back', async () => {
      await goOutside();
      await runOutside();
      route({ answer_network: () => Promise.resolve(undefined), scan_network: () => Promise.resolve(snapshotFixture) });
      await service.answerNetwork('home');
      expect(service.outsideSpeed()).toBeNull();
      expect(service.speed()).toEqual(homeResult);
      route({ scan_network: () => Promise.resolve(outsideSnapshot) });
      await service.scan({ manual: true });
      expect(service.outsideSpeed()).toBeNull();
    });

    it('is cleared when the place becomes unknown', async () => {
      await goOutside();
      await runOutside();
      route({ scan_network: () => Promise.reject('NETWORK_UNKNOWN'), network_place: () => Promise.resolve(unknownWith(makeQuestion())) });
      await service.scan({ manual: true });
      expect(service.outsideSpeed()).toBeNull();
    });

    it('a run started outside that ends after leaving is dropped, not shown as a home result', async () => {
      await goOutside();
      let finish!: (r: SpeedResult) => void;
      route({ run_speed_test_cmd: () => new Promise<SpeedResult>((r) => (finish = r)) });
      const run = service.runSpeedTest();
      route({ answer_network: () => Promise.resolve(undefined), scan_network: () => Promise.resolve(snapshotFixture) });
      await service.answerNetwork('home');
      finish(outsideResult);
      await run;
      expect(service.outsideSpeed()).toBeNull();
      expect(service.speed()).toEqual(homeResult);
    });

    it('a run started at home that ends outside or on an unknown network is dropped', async () => {
      route({ last_speed_test: () => Promise.resolve(homeResult) });
      await service.loadLastSpeed();
      route({ scan_network: () => Promise.resolve(snapshotFixture) });
      await service.scan();
      let finish!: (r: SpeedResult) => void;
      route({ run_speed_test_cmd: () => new Promise<SpeedResult>((r) => (finish = r)), scan_network: () => Promise.resolve(outsideSnapshot) });
      const run = service.runSpeedTest();
      await service.scan({ manual: true });
      expect(service.place()).toBe('outside');
      finish(outsideResult);
      await run;
      expect(service.speed()).toEqual(homeResult);
      expect(service.outsideSpeed()).toBeNull();

      route({ scan_network: () => Promise.resolve(snapshotFixture) });
      await service.scan();
      route({
        run_speed_test_cmd: () => new Promise<SpeedResult>((r) => (finish = r)),
        scan_network: () => Promise.reject('NETWORK_UNKNOWN'),
        network_place: () => Promise.resolve(unknownWith(makeQuestion())),
      });
      const second = service.runSpeedTest();
      await service.scan();
      expect(service.place()).toBe('unknown');
      finish(outsideResult);
      await second;
      expect(service.speed()).toEqual(homeResult);
    });

    it('a run started at home that ends at home fills the home result', async () => {
      route({ scan_network: () => Promise.resolve(snapshotFixture), run_speed_test_cmd: () => Promise.resolve(outsideResult) });
      await service.scan();
      await service.runSpeedTest();
      expect(service.speed()).toEqual(outsideResult);
    });

    it('a run started outside that ends on another router is dropped', async () => {
      await goOutside();
      let finish!: (r: SpeedResult) => void;
      route({ run_speed_test_cmd: () => new Promise<SpeedResult>((r) => (finish = r)) });
      const run = service.runSpeedTest();
      route({ scan_network: () => Promise.resolve(otherCafe) });
      await service.scan({ manual: true });
      finish(outsideResult);
      await run;
      expect(service.outsideSpeed()).toBeNull();
    });

    it('a run made right after choosing Outside (before its first snapshot) is bound to that router', async () => {
      route({ scan_network: () => Promise.reject('NETWORK_UNKNOWN'), network_place: () => Promise.resolve(unknownWith(makeQuestion())) });
      await service.scan();
      let finishScan!: (s: Snapshot) => void;
      route({
        answer_network: () => Promise.resolve(undefined),
        scan_network: () => new Promise<Snapshot>((r) => (finishScan = r)),
        run_speed_test_cmd: () => Promise.resolve(outsideResult),
      });
      const answer = service.answerNetwork('outside');
      await vi.waitFor(() => expect(calls('scan_network')).toBe(2));
      expect(service.place()).toBe('outside');
      expect(service.snapshot()).toBeNull();
      await service.runSpeedTest();
      expect(service.outsideSpeed()).toEqual(outsideResult);
      finishScan(outsideSnapshot);
      await answer;
      expect(service.outsideSpeed()).toEqual(outsideResult);
      route({ scan_network: () => Promise.resolve(otherCafe) });
      await service.scan({ manual: true });
      expect(service.outsideSpeed()).toBeNull();
    });

    it('a failed run outside records the failure and leaves both results as they were', async () => {
      await goOutside();
      route({ run_speed_test_cmd: () => Promise.reject('SPEED_TEST_FAILED') });
      await service.runSpeedTest();
      expect(service.speedFailure()?.message).toBe('Speed test failed');
      expect(service.outsideSpeed()).toBeNull();
      expect(service.speed()).toEqual(homeResult);
    });
  });

  describe('the lock', () => {
    const off: LockState = { enabled: false, locked: false, available: true };
    const locked: LockState = { enabled: true, locked: true, available: true };
    const opened: LockState = { enabled: true, locked: false, available: true };
    const answer = (state: LockState, confirmation: LockAnswer['confirmation']): LockAnswer => ({ state, confirmation });
    const speedResult: SpeedResult = { takenAt: 1700000100, downMbps: 940.2, upMbps: 38.4, pingMs: 12 };

    /** The normal start's commands, answered at home. */
    const homeHandlers: Record<string, Handler> = {
      network_place: () => Promise.resolve(home),
      scan_network: () => Promise.resolve(snapshotFixture),
      last_speed_test: () => Promise.resolve(speedResult),
    };

    const names = () => invokeMock.mock.calls.map((c) => c[0] as string);

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      service.stop();
      vi.useRealTimers();
    });

    it('starts as checking, with no lock state', () => {
      expect(service.access()).toBe('checking');
      expect(service.lockState()).toBeNull();
      expect(service.unlocking()).toBe(false);
      expect(service.unlockFailed()).toBe(false);
    });

    it('with the lock off: asks lock_state first, then runs the normal start', async () => {
      route({ lock_state: () => Promise.resolve(off), ...homeHandlers });
      void service.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(names()[0]).toBe('lock_state');
      expect(names().slice(1).sort()).toEqual(['last_speed_test', 'network_place', 'scan_network']);
      expect(service.access()).toBe('open');
      expect(service.lockState()).toEqual(off);
      expect(service.snapshot()).toEqual(snapshotFixture);
      expect(service.speed()).toEqual(speedResult);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls('scan_network')).toBe(2);
      expect(calls('lock_state')).toBe(1);
    });

    it('nothing but lock_state is called before its answer', async () => {
      let answerState!: (s: LockState) => void;
      route({ lock_state: () => new Promise<LockState>((r) => (answerState = r)), ...homeHandlers });
      void service.start();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(names()).toEqual(['lock_state']);
      answerState(off);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls('scan_network')).toBe(1);
    });

    it('with Windows unable to confirm while the setting is on, the app simply opens', async () => {
      const unconfirmable: LockState = { enabled: true, locked: false, available: false };
      route({ lock_state: () => Promise.resolve(unconfirmable), ...homeHandlers });
      void service.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(service.access()).toBe('open');
      expect(service.lockState()).toEqual(unconfirmable);
      expect(calls('scan_network')).toBe(1);
    });

    it('a failed lock_state opens the app (the core still refuses while locked)', async () => {
      route({ lock_state: () => Promise.reject('STATE: boom'), ...homeHandlers });
      void service.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(service.access()).toBe('open');
      expect(calls('scan_network')).toBe(1);
      expect(service.error()).toBeNull();
    });

    it('locked at start: calls nothing else, no timer, no speed read', async () => {
      route({ lock_state: () => Promise.resolve(locked), ...homeHandlers });
      void service.start();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(names()).toEqual(['lock_state']);
      expect(service.access()).toBe('locked');
      expect(service.lockState()).toEqual(locked);
    });

    it('while locked the public methods call nothing and report nothing', async () => {
      route({ lock_state: () => Promise.resolve(locked), ...homeHandlers });
      void service.start();
      await vi.advanceTimersByTimeAsync(0);
      await service.scan({ manual: true });
      await service.runSpeedTest();
      await service.loadLastSpeed();
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(120_000);
      await expect(service.renameDevice('AA:AA:AA:00:00:09', 'x')).rejects.toBe('LOCKED');
      await expect(service.homeNetworks()).rejects.toBe('LOCKED');
      expect(names()).toEqual(['lock_state']);
      expect(service.error()).toBeNull();
      expect(service.speedFailure()).toBeNull();
      expect(service.snapshot()).toBeNull();
    });

    it('unlock verified: opens and runs the normal start', async () => {
      route({ lock_state: () => Promise.resolve(locked), unlock: () => Promise.resolve(answer(opened, 'verified')), ...homeHandlers });
      void service.start();
      await vi.advanceTimersByTimeAsync(0);
      await service.unlock();
      await vi.advanceTimersByTimeAsync(0);
      expect(service.access()).toBe('open');
      expect(service.lockState()).toEqual(opened);
      expect(service.unlockFailed()).toBe(false);
      expect(names().slice(0, 2)).toEqual(['lock_state', 'unlock']);
      expect(calls('network_place')).toBe(1);
      expect(calls('scan_network')).toBe(1);
      expect(calls('last_speed_test')).toBe(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls('scan_network')).toBe(2);
    });

    it('unlock notNeeded opens, and so does any answer whose state is unlocked', async () => {
      route({ lock_state: () => Promise.resolve(locked), unlock: () => Promise.resolve(answer(off, 'notNeeded')), ...homeHandlers });
      void service.start();
      await vi.advanceTimersByTimeAsync(0);
      await service.unlock();
      expect(service.access()).toBe('open');

      service.stop();
      invokeMock.mockReset();
      const other = TestBed.runInInjectionContext(() => new NetworkService());
      route({ lock_state: () => Promise.resolve(locked), unlock: () => Promise.resolve(answer(opened, 'cancelled')), ...homeHandlers });
      void other.start();
      await vi.advanceTimersByTimeAsync(0);
      await other.unlock();
      expect(other.access()).toBe('open');
      other.stop();
    });

    for (const confirmation of ['cancelled', 'unavailable'] as const) {
      it(`unlock ${confirmation}: stays locked, says so, calls nothing else`, async () => {
        route({ lock_state: () => Promise.resolve(locked), unlock: () => Promise.resolve(answer(locked, confirmation)), ...homeHandlers });
        void service.start();
        await vi.advanceTimersByTimeAsync(0);
        await service.unlock();
        await vi.advanceTimersByTimeAsync(120_000);
        expect(service.access()).toBe('locked');
        expect(service.unlockFailed()).toBe(true);
        expect(service.unlocking()).toBe(false);
        expect(names()).toEqual(['lock_state', 'unlock']);
      });
    }

    it('a failed unlock call counts as not confirmed; Try again can still open', async () => {
      const answers = [() => Promise.reject('OS: boom'), () => Promise.resolve(answer(opened, 'verified'))];
      route({ lock_state: () => Promise.resolve(locked), unlock: () => answers.shift()!(), ...homeHandlers });
      void service.start();
      await vi.advanceTimersByTimeAsync(0);
      await service.unlock();
      expect(service.access()).toBe('locked');
      expect(service.unlockFailed()).toBe(true);
      await service.unlock();
      expect(service.access()).toBe('open');
      expect(service.unlockFailed()).toBe(false);
    });

    it('one unlock request at a time; unlocking is true while Windows is asked', async () => {
      let finish!: (a: LockAnswer) => void;
      route({ lock_state: () => Promise.resolve(locked), unlock: () => new Promise<LockAnswer>((r) => (finish = r)), ...homeHandlers });
      void service.start();
      await vi.advanceTimersByTimeAsync(0);
      const first = service.unlock();
      expect(service.unlocking()).toBe(true);
      await service.unlock();
      expect(calls('unlock')).toBe(1);
      finish(answer(locked, 'cancelled'));
      await first;
      expect(service.unlocking()).toBe(false);
    });

    it('stop before lock_state answers: nothing starts afterwards', async () => {
      let answerState!: (s: LockState) => void;
      route({ lock_state: () => new Promise<LockState>((r) => (answerState = r)), ...homeHandlers });
      void service.start();
      service.stop();
      answerState(off);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(names()).toEqual(['lock_state']);
    });

    it('LOCKED from a scan locks the UI: no scan error, data dropped, timer stopped', async () => {
      route({ lock_state: () => Promise.resolve(off), ...homeHandlers });
      void service.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(service.snapshot()).toEqual(snapshotFixture);
      route({ network_place: () => Promise.resolve(home), scan_network: () => Promise.reject('LOCKED') });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(service.access()).toBe('locked');
      expect(service.error()).toBeNull();
      expect(service.connected()).toBe(true);
      expect(service.snapshot()).toBeNull();
      expect(service.place()).toBeNull();
      expect(service.speed()).toBeNull();
      const before = invokeMock.mock.calls.length;
      await vi.advanceTimersByTimeAsync(300_000);
      expect(invokeMock.mock.calls.length).toBe(before);
    });

    it('LOCKED from network_place, a speed test or an answer locks the UI without an error', async () => {
      route({ network_place: () => Promise.reject('LOCKED') });
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(0);
      expect(service.access()).toBe('locked');
      expect(service.error()).toBeNull();

      const other = TestBed.runInInjectionContext(() => new NetworkService());
      route({ run_speed_test_cmd: () => Promise.reject('LOCKED') });
      await other.runSpeedTest();
      expect(other.access()).toBe('locked');
      expect(other.speedFailure()).toBeNull();

      const third = TestBed.runInInjectionContext(() => new NetworkService());
      route({ answer_network: () => Promise.reject('LOCKED') });
      await third.answerNetwork('home', 'BB:BB:BB:00:00:01');
      expect(third.access()).toBe('locked');
      expect(third.answerError()).toBeNull();
    });

    it('after a LOCKED error the card can unlock and the normal start runs again', async () => {
      route({ lock_state: () => Promise.resolve(off), ...homeHandlers });
      void service.start();
      await vi.advanceTimersByTimeAsync(0);
      route({ network_place: () => Promise.reject('LOCKED') });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(service.access()).toBe('locked');
      route({ unlock: () => Promise.resolve(answer(opened, 'verified')), ...homeHandlers });
      await service.unlock();
      await vi.advanceTimersByTimeAsync(0);
      expect(service.access()).toBe('open');
      expect(service.snapshot()).toEqual(snapshotFixture);
    });

    describe('the notice that the app opened without the lock', () => {
      const unconfirmable: LockState = { enabled: true, locked: false, available: false };

      async function startWith(first: () => Promise<LockState>) {
        route({ lock_state: first, ...homeHandlers });
        void service.start();
        await vi.advanceTimersByTimeAsync(0);
      }

      /** A later reading of the lock in the same run (as the Settings panel makes it). */
      async function laterReading(state: LockState) {
        route({ lock_state: () => Promise.resolve(state), ...homeHandlers });
        await service.refreshLockState();
      }

      it('is not wanted while the lock is still being checked', () => {
        expect(service.lockNotice()).toBe(false);
      });

      it('is wanted when the first reading says on, not locked and unconfirmable', async () => {
        await startWith(() => Promise.resolve(unconfirmable));
        expect(service.access()).toBe('open');
        expect(service.lockNotice()).toBe(true);
      });

      it('stays wanted across later readings that still say on and unconfirmable', async () => {
        await startWith(() => Promise.resolve(unconfirmable));
        await laterReading({ ...unconfirmable });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(service.lockNotice()).toBe(true);
      });

      it('first reading lock off: not wanted, even when a later reading says on and unconfirmable', async () => {
        await startWith(() => Promise.resolve(off));
        expect(service.lockNotice()).toBe(false);
        await laterReading(unconfirmable);
        expect(service.lockNotice()).toBe(false);
      });

      it('first reading on and confirmable: not wanted, even when Windows later cannot confirm', async () => {
        await startWith(() => Promise.resolve(opened));
        expect(service.lockNotice()).toBe(false);
        await laterReading(unconfirmable);
        expect(service.lockNotice()).toBe(false);
      });

      it('a failed first reading: not wanted, even when a later reading says on and unconfirmable', async () => {
        await startWith(() => Promise.reject('STATE: boom'));
        expect(service.access()).toBe('open');
        await laterReading(unconfirmable);
        expect(service.lockNotice()).toBe(false);
      });

      it('opened through a confirmed unlock: not wanted when Windows later cannot confirm', async () => {
        route({ lock_state: () => Promise.resolve(locked), unlock: () => Promise.resolve(answer(opened, 'verified')), ...homeHandlers });
        void service.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(service.lockNotice()).toBe(false);
        await service.unlock();
        await vi.advanceTimersByTimeAsync(0);
        await laterReading(unconfirmable);
        expect(service.access()).toBe('open');
        expect(service.lockNotice()).toBe(false);
      });

      it('goes when a later reading says Windows can confirm now', async () => {
        await startWith(() => Promise.resolve(unconfirmable));
        await laterReading(opened);
        expect(service.lockNotice()).toBe(false);
      });

      it('goes when the owner switches the lock off', async () => {
        await startWith(() => Promise.resolve(unconfirmable));
        route({ set_lock_enabled: () => Promise.resolve(answer({ enabled: false, locked: false, available: false }, 'notNeeded')) });
        await service.setLockEnabled(false);
        expect(service.lockNotice()).toBe(false);
      });

      it('hidden by the owner it stays hidden for the run, also after a later reading', async () => {
        await startWith(() => Promise.resolve(unconfirmable));
        service.hideLockNotice();
        expect(service.lockNotice()).toBe(false);
        await laterReading({ ...unconfirmable });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(service.lockNotice()).toBe(false);
      });

      it('is not wanted while the app is locked', async () => {
        await startWith(() => Promise.resolve(unconfirmable));
        route({ network_place: () => Promise.reject('LOCKED') });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(service.access()).toBe('locked');
        expect(service.lockNotice()).toBe(false);
      });

      it('once the app was locked in this run, opening it again does not bring the notice back', async () => {
        await startWith(() => Promise.resolve(unconfirmable));
        route({ network_place: () => Promise.reject('LOCKED') });
        await vi.advanceTimersByTimeAsync(60_000);
        route({ unlock: () => Promise.resolve(answer(opened, 'verified')), ...homeHandlers });
        await service.unlock();
        await laterReading(unconfirmable);
        expect(service.access()).toBe('open');
        expect(service.lockNotice()).toBe(false);
      });
    });
  });

  describe('settings', () => {
    const routers: HomeRouter[] = [
      { mac: 'AA:AA:AA:00:00:01', vendor: 'Example Routers Ltd.', addedAt: 1700000000, role: 'main', hereNow: true },
      { mac: 'CA:FE:00:00:01:01', vendor: null, addedAt: 1700090000, role: 'isp', hereNow: false },
    ];

    it('refreshLockState reads lock_state into lockState; a failure keeps the last value', async () => {
      const state: LockState = { enabled: false, locked: false, available: false };
      route({ lock_state: () => Promise.resolve(state) });
      expect(await service.refreshLockState()).toEqual(state);
      expect(service.lockState()).toEqual(state);
      route({ lock_state: () => Promise.reject('STATE: boom') });
      expect(await service.refreshLockState()).toBeNull();
      expect(service.lockState()).toEqual(state);
    });

    it('setLockEnabled sends the wanted value and keeps the state the core returned', async () => {
      const after: LockState = { enabled: false, locked: false, available: true };
      route({ set_lock_enabled: () => Promise.resolve({ state: after, confirmation: 'cancelled' } satisfies LockAnswer) });
      expect(await service.setLockEnabled(true)).toBe('cancelled');
      expect(invokeMock).toHaveBeenCalledWith('set_lock_enabled', { enabled: true });
      expect(service.lockState()).toEqual(after);
    });

    it('setLockEnabled passes a failure on', async () => {
      route({ set_lock_enabled: () => Promise.reject('STATE: boom') });
      await expect(service.setLockEnabled(true)).rejects.toBe('STATE: boom');
    });

    it('homeNetworks returns the routers as the core ordered them', async () => {
      route({ home_networks: () => Promise.resolve(routers) });
      expect(await service.homeNetworks()).toEqual(routers);
      expect(invokeMock).toHaveBeenCalledWith('home_networks');
    });

    it('forgetHomeRouter sends the MAC, then checks the place at once', async () => {
      route({
        forget_home_router: () => Promise.resolve(null),
        network_place: () => Promise.resolve(unknownWith(makeQuestion())),
      });
      await service.forgetHomeRouter('AA:AA:AA:00:00:01');
      expect(invokeMock).toHaveBeenCalledWith('forget_home_router', { mac: 'AA:AA:AA:00:00:01' });
      await vi.waitFor(() => expect(service.question()).toEqual(makeQuestion()));
      expect(calls('scan_network')).toBe(0);
    });

    it('forgetHomeRouter at home after the check scans as a tick would', async () => {
      route({
        forget_home_router: () => Promise.resolve(null),
        network_place: () => Promise.resolve(home),
        scan_network: () => Promise.resolve(snapshotFixture),
      });
      await service.forgetHomeRouter('CA:FE:00:00:01:01');
      await vi.waitFor(() => expect(calls('scan_network')).toBe(1));
    });

    it('forgetHomeRouter during a scan asks for one more scan instead', async () => {
      let finish!: (s: Snapshot) => void;
      let first = true;
      route({
        forget_home_router: () => Promise.resolve(null),
        scan_network: () => {
          if (!first) return Promise.reject('NETWORK_UNKNOWN');
          first = false;
          return new Promise<Snapshot>((r) => (finish = r));
        },
        network_place: () => Promise.resolve(unknownWith(makeQuestion())),
      });
      const running = service.scan();
      await service.forgetHomeRouter('AA:AA:AA:00:00:01');
      finish(snapshotFixture);
      await running;
      await vi.waitFor(() => expect(service.question()).toEqual(makeQuestion()));
      expect(calls('scan_network')).toBe(2);
    });

    it('a failed forget passes the error on and checks nothing', async () => {
      route({ forget_home_router: () => Promise.reject('INVALID_MAC') });
      await expect(service.forgetHomeRouter('nope')).rejects.toBe('INVALID_MAC');
      expect(calls('network_place')).toBe(0);
    });
  });

  describe('the second network and the silent router', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      service.stopAutoScan();
      vi.useRealTimers();
    });

    async function openSecond(second: SecondNetworkQuestion = makeSecond()): Promise<void> {
      route({ network_place: () => Promise.resolve(homeWithSecond(second)), scan_network: () => Promise.resolve(snapshotFixture) });
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(0);
    }

    it('starts with no second network and a router that is not silent', () => {
      expect(service.secondNetwork()).toBeNull();
      expect(service.askingSecond()).toBe(false);
      expect(service.answeringSecond()).toBe(false);
      expect(service.routerSilent()).toBe(false);
    });

    it('a home report with a second network asks about it while home keeps scanning', async () => {
      await openSecond();
      expect(service.secondNetwork()).toEqual(makeSecond());
      expect(service.askingSecond()).toBe(true);
      expect(service.asking()).toBe(false);
      expect(invokeMock.mock.calls.map((c) => c[0])).toEqual(['network_place', 'scan_network']);
      expect(service.snapshot()).toEqual(snapshotFixture);
      // the scan does not close it; the next tick scans again behind it
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls('scan_network')).toBe(2);
      expect(service.askingSecond()).toBe(true);
    });

    it('the next report without it closes it', async () => {
      await openSecond();
      route({ network_place: () => Promise.resolve(home), scan_network: () => Promise.resolve(snapshotFixture) });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(service.secondNetwork()).toBeNull();
      expect(service.askingSecond()).toBe(false);
    });

    it('is never kept outside or on an unknown network', async () => {
      route({ network_place: () => Promise.resolve({ ...outside, secondNetwork: makeSecond() }) });
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(0);
      expect(service.secondNetwork()).toBeNull();
      expect(service.askingSecond()).toBe(false);
      route({ network_place: () => Promise.resolve({ ...unknownWith(makeQuestion()), secondNetwork: makeSecond() }) });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(service.asking()).toBe(true);
      expect(service.secondNetwork()).toBeNull();
      expect(service.askingSecond()).toBe(false);
    });

    it('a move to an unknown network found by a scan closes it', async () => {
      await openSecond();
      route({ network_place: () => Promise.resolve(unknownWith(makeQuestion())), scan_network: () => Promise.reject('NETWORK_UNKNOWN') });
      await service.scan({ manual: true });
      expect(service.askingSecond()).toBe(false);
      expect(service.secondNetwork()).toBeNull();
    });

    it('NO_NETWORK from network_place closes it', async () => {
      await openSecond();
      route({ network_place: () => Promise.reject('NO_NETWORK') });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(service.connected()).toBe(false);
      expect(service.secondNetwork()).toBeNull();
    });

    it('a scan that fails with NO_NETWORK closes it and clears the silent flag', async () => {
      route({
        network_place: () => Promise.resolve({ ...homeWithSecond(makeSecond()), routerSilent: true }),
        scan_network: () => Promise.reject('ROUTER_SILENT'),
      });
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(0);
      expect(service.askingSecond()).toBe(true);
      expect(service.routerSilent()).toBe(true);
      route({ scan_network: () => Promise.reject('NO_NETWORK') });
      await service.scan({ manual: true });
      expect(service.connected()).toBe(false);
      expect(service.askingSecond()).toBe(false);
      expect(service.secondNetwork()).toBeNull();
      expect(service.routerSilent()).toBe(false);
    });

    it('Yes sends include true with the router shown, closes and scans at once', async () => {
      await openSecond();
      route({ answer_second_network: () => Promise.resolve(null), scan_network: () => Promise.resolve(snapshotFixture) });
      invokeMock.mockClear();
      await service.answerSecondNetwork(true);
      expect(invokeMock.mock.calls).toEqual([
        ['answer_second_network', { gatewayMac: 'DE:AD:00:00:01:01', include: true }],
        ['scan_network'],
      ]);
      expect(service.secondNetwork()).toBeNull();
      expect(service.askingSecond()).toBe(false);
      expect(service.answeringSecond()).toBe(false);
    });

    it('Yes during a running scan asks for one more scan after it', async () => {
      await openSecond();
      let finishScan!: (s: Snapshot) => void;
      route({ scan_network: () => new Promise<Snapshot>((r) => (finishScan = r)) });
      const running = service.scan();
      route({ answer_second_network: () => Promise.resolve(null), scan_network: () => Promise.resolve(snapshotFixture) });
      invokeMock.mockClear();
      const answered = service.answerSecondNetwork(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(invokeMock.mock.calls.map((c) => c[0])).toEqual(['answer_second_network']);
      finishScan(snapshotFixture);
      await running;
      await answered;
      expect(calls('scan_network')).toBe(1);
    });

    it('No sends include false, closes and does not scan', async () => {
      await openSecond();
      route({ answer_second_network: () => Promise.resolve(null) });
      invokeMock.mockClear();
      await service.answerSecondNetwork(false);
      expect(invokeMock.mock.calls).toEqual([['answer_second_network', { gatewayMac: 'DE:AD:00:00:01:01', include: false }]]);
      expect(service.secondNetwork()).toBeNull();
    });

    it('marks the answer in flight and ignores a second answer meanwhile', async () => {
      await openSecond();
      let finish!: () => void;
      route({ answer_second_network: () => new Promise<null>((r) => (finish = () => r(null))) });
      invokeMock.mockClear();
      const first = service.answerSecondNetwork(false);
      expect(service.answeringSecond()).toBe(true);
      expect(service.askingSecond()).toBe(true);
      await service.answerSecondNetwork(true);
      expect(calls('answer_second_network')).toBe(1);
      finish();
      await first;
      expect(service.answeringSecond()).toBe(false);
    });

    it('does nothing when no second network is asked', async () => {
      await service.answerSecondNetwork(true);
      expect(invokeMock).not.toHaveBeenCalled();
    });

    it('a place reply requested before the answer cannot reopen it', async () => {
      await openSecond();
      let late!: (r: PlaceReport) => void;
      route({
        network_place: () => new Promise<PlaceReport>((r) => (late = r)),
        scan_network: () => Promise.resolve(snapshotFixture),
        answer_second_network: () => Promise.resolve(null),
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls('network_place')).toBe(2);
      await service.answerSecondNetwork(false);
      expect(service.secondNetwork()).toBeNull();
      late(homeWithSecond());
      await vi.advanceTimersByTimeAsync(0);
      expect(service.secondNetwork()).toBeNull();
      expect(service.askingSecond()).toBe(false);
    });

    it('an error closes it and checks the place again (scanning at home)', async () => {
      await openSecond();
      route({
        answer_second_network: () => Promise.reject('NETWORK_CHANGED'),
        network_place: () => Promise.resolve(home),
        scan_network: () => Promise.resolve(snapshotFixture),
      });
      invokeMock.mockClear();
      await service.answerSecondNetwork(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(invokeMock.mock.calls.map((c) => c[0])).toEqual(['answer_second_network', 'network_place', 'scan_network']);
      expect(service.secondNetwork()).toBeNull();
      expect(service.answeringSecond()).toBe(false);
      expect(service.error()).toBeNull();
    });

    it('after an error the new report decides: another second network is asked about', async () => {
      await openSecond();
      const next = makeSecond({ gatewayMac: 'DE:AD:00:00:02:01', name: 'OtherNet' });
      route({
        answer_second_network: () => Promise.reject('NETWORK_CHANGED'),
        network_place: () => Promise.resolve(homeWithSecond(next)),
        scan_network: () => Promise.resolve(snapshotFixture),
      });
      await service.answerSecondNetwork(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(service.secondNetwork()).toEqual(next);
    });

    it('LOCKED on the answer locks the UI and asks nothing more', async () => {
      await openSecond();
      route({ answer_second_network: () => Promise.reject('LOCKED') });
      invokeMock.mockClear();
      await service.answerSecondNetwork(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(service.access()).toBe('locked');
      expect(invokeMock.mock.calls.map((c) => c[0])).toEqual(['answer_second_network']);
      expect(service.secondNetwork()).toBeNull();
      expect(service.answeringSecond()).toBe(false);
      expect(service.error()).toBeNull();
    });

    it('a silent router comes from the place report and goes with the next one that says false', async () => {
      route({ network_place: () => Promise.resolve(silentHome), scan_network: () => Promise.reject('ROUTER_SILENT') });
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(0);
      expect(service.routerSilent()).toBe(true);
      expect(service.error()).toBeNull();
      route({ network_place: () => Promise.resolve(home), scan_network: () => Promise.reject('ROUTER_SILENT') });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(service.routerSilent()).toBe(false);
    });

    it('a silent router is never shown outside or on an unknown network', async () => {
      route({ network_place: () => Promise.resolve({ ...outside, routerSilent: true }) });
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(0);
      expect(service.routerSilent()).toBe(false);
      route({ network_place: () => Promise.resolve({ ...unknownWith(makeQuestion()), routerSilent: true }) });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(service.routerSilent()).toBe(false);
    });

    it('a successful home scan clears it (the router answered)', async () => {
      route({ network_place: () => Promise.resolve(silentHome), scan_network: () => Promise.reject('ROUTER_SILENT') });
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(0);
      expect(service.routerSilent()).toBe(true);
      route({ scan_network: () => Promise.resolve(snapshotFixture) });
      await service.scan({ manual: true });
      expect(service.routerSilent()).toBe(false);
    });

    it('NO_NETWORK and the lock clear it and the second network', async () => {
      route({ network_place: () => Promise.resolve(silentHome), scan_network: () => Promise.reject('ROUTER_SILENT') });
      service.startAutoScan();
      await vi.advanceTimersByTimeAsync(0);
      route({ network_place: () => Promise.reject('NO_NETWORK') });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(service.routerSilent()).toBe(false);
      route({
        network_place: () => Promise.resolve({ ...silentHome, secondNetwork: makeSecond() }),
        scan_network: () => Promise.reject('LOCKED'),
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(service.access()).toBe('locked');
      expect(service.routerSilent()).toBe(false);
      expect(service.secondNetwork()).toBeNull();
    });
  });
});
