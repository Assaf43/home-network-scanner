import { describe, expect, it } from 'vitest';

import { makeDevice, makeHomeDevices, makeOfflineDevice } from '../testing-fixtures';
import { counts, filterDevices, filterOffline, offlineAsDevice } from './device-filter';

const macs = (list: { mac: string }[]) => list.map((d) => d.mac.slice(-2));

describe('filterDevices', () => {
  const devices = makeHomeDevices(); // 01 gateway, 02 this PC, 03 Wingtip, 04 Hebrew TV, 05 Kitchen Radio, 06 private phone, 08 new Tailspin

  it('all keeps every device, in the given order', () => {
    expect(filterDevices(devices, 'all', '')).toEqual(devices);
  });

  it('known keeps trusted devices only', () => {
    expect(macs(filterDevices(devices, 'known', '')).sort()).toEqual(['01', '02', '03', '04', '05', '06']);
  });

  it('new keeps devices that are not trusted yet', () => {
    expect(macs(filterDevices(devices, 'new', ''))).toEqual(['08']);
  });

  it('private keeps randomized MAC devices only', () => {
    expect(macs(filterDevices(devices, 'private', ''))).toEqual(['06']);
  });

  it('does not change the input array', () => {
    const copy = [...devices];
    filterDevices(devices, 'new', 'x');
    expect(devices).toEqual(copy);
  });

  describe('query', () => {
    it('treats empty and whitespace-only queries as no query', () => {
      expect(filterDevices(devices, 'all', '')).toHaveLength(devices.length);
      expect(filterDevices(devices, 'all', '   ')).toHaveLength(devices.length);
    });

    it('matches the name, case-insensitively', () => {
      expect(macs(filterDevices(devices, 'all', 'kitchen'))).toEqual(['05']);
      expect(macs(filterDevices(devices, 'all', 'OFFICE pc'))).toEqual(['02']);
    });

    it('matches the vendor', () => {
      expect(macs(filterDevices(devices, 'all', 'tailspin'))).toEqual(['08']);
      expect(macs(filterDevices(devices, 'all', 'fabrikam'))).toEqual(['02']);
    });

    it('matches part of an IP address', () => {
      expect(macs(filterDevices(devices, 'all', '50.93'))).toEqual(['06']);
      expect(macs(filterDevices(devices, 'all', '50.9'))).toEqual(['06']);
    });

    it('matches a MAC with colons, with dashes, and without separators', () => {
      expect(macs(filterDevices(devices, 'all', 'aa:aa:aa:00:00:05'))).toEqual(['05']);
      expect(macs(filterDevices(devices, 'all', 'AA-AA-AA-00-00-05'))).toEqual(['05']);
      expect(macs(filterDevices(devices, 'all', 'aaaaaa000005'))).toEqual(['05']);
      expect(macs(filterDevices(devices, 'all', 'AA000005'))).toEqual(['05']);
    });

    it('does not turn a dotted number into a MAC search', () => {
      const list = [makeDevice({ mac: 'AA:BB:CC:00:50:20', ip: '192.168.50.9' })];
      expect(filterDevices(list, 'all', '50.2')).toEqual([]);
    });

    it('matches a Hebrew name', () => {
      expect(macs(filterDevices(devices, 'all', 'טלוויזיה'))).toEqual(['04']);
      expect(macs(filterDevices(devices, 'all', 'בסלון'))).toEqual(['04']);
      expect(filterDevices(devices, 'all', 'מטבח')).toEqual([]);
    });

    it('trims the query', () => {
      expect(macs(filterDevices(devices, 'all', '  kitchen  '))).toEqual(['05']);
    });

    it('returns nothing when nothing matches', () => {
      expect(filterDevices(devices, 'all', 'zzzz')).toEqual([]);
    });

    it('never finds a private MAC device by a vendor the backend sent', () => {
      const priv = makeDevice({ mac: 'A6:00:00:00:00:01', randomizedMac: true, vendor: 'Litware Electronics' });
      expect(filterDevices([priv], 'all', 'litware')).toEqual([]);
      expect(filterDevices([priv], 'all', 'private mac')).toEqual([priv]);
    });

    it('finds a private MAC device by its own name, IP or MAC', () => {
      const priv = makeDevice({ mac: 'A6:00:00:00:00:01', randomizedMac: true, name: 'Dana phone', vendor: 'Litware' });
      expect(filterDevices([priv], 'all', 'dana')).toEqual([priv]);
      expect(filterDevices([priv], 'all', '192.168.50.10')).toEqual([priv]);
      expect(filterDevices([priv], 'all', 'a600')).toEqual([priv]);
    });
  });

  it('combines a filter with a query', () => {
    expect(macs(filterDevices(devices, 'known', 'e'))).not.toContain('08');
    expect(macs(filterDevices(devices, 'new', 'tailspin'))).toEqual(['08']);
    expect(filterDevices(devices, 'private', 'kitchen')).toEqual([]);
    expect(filterDevices(devices, 'known', 'tailspin')).toEqual([]);
  });
});

describe('counts', () => {
  it('counts the whole list for every filter', () => {
    expect(counts(makeHomeDevices())).toEqual({ all: 7, known: 6, new: 1, private: 1, offline: 0 });
  });

  it('is all zeros for an empty list', () => {
    expect(counts([])).toEqual({ all: 0, known: 0, new: 0, private: 0, offline: 0 });
  });
});

describe('offline devices in the filters', () => {
  const connected = makeHomeDevices();
  const offline = [
    makeOfflineDevice({ mac: 'AA:AA:AA:00:01:01', name: 'Gaming PC', vendor: 'Acme Corp', lastIp: '192.168.50.26' }),
    makeOfflineDevice({ mac: 'AA:AA:AA:00:01:02', known: false, lastIp: null }),
    makeOfflineDevice({ mac: 'DA:AA:AA:00:01:03', randomizedMac: true, name: 'Dana phone', vendor: 'Hidden Inc', lastIp: '192.168.50.31' }),
  ].map(offlineAsDevice);

  it('adapts a remembered device to the shape the table rows use', () => {
    const d = offlineAsDevice(makeOfflineDevice({ lastIp: null, deviceType: 'tv' }));
    expect(d).toMatchObject({ ip: '', isGateway: false, isThisPc: false, deviceType: 'tv' });
    expect(offlineAsDevice(makeOfflineDevice({ lastIp: '192.168.50.9' })).ip).toBe('192.168.50.9');
  });

  it('counts: All and Known and Private count both groups, New counts connected only', () => {
    expect(counts(connected, offline)).toEqual({ all: 10, known: 8, new: 1, private: 2, offline: 3 });
    expect(counts([], [])).toEqual({ all: 0, known: 0, new: 0, private: 0, offline: 0 });
  });

  it('New shows no offline row even when the offline device is not trusted', () => {
    expect(filterOffline(offline, 'new', '')).toEqual([]);
    expect(filterDevices(connected, 'new', '').length).toBe(1);
  });

  it('Offline shows only offline rows', () => {
    expect(filterDevices(connected, 'offline', '')).toEqual([]);
    expect(filterOffline(offline, 'offline', '')).toEqual(offline);
  });

  it('All, Known and Private keep their matching offline rows', () => {
    expect(filterOffline(offline, 'all', '')).toHaveLength(3);
    expect(filterOffline(offline, 'known', '')).toHaveLength(2);
    expect(macs(filterOffline(offline, 'private', ''))).toEqual(['03']);
  });

  it('search matches label, vendor, last IP and MAC, also without colons', () => {
    expect(macs(filterOffline(offline, 'all', 'gaming'))).toEqual(['01']);
    expect(macs(filterOffline(offline, 'all', 'acme'))).toEqual(['01']);
    expect(macs(filterOffline(offline, 'all', '50.26'))).toEqual(['01']);
    expect(macs(filterOffline(offline, 'all', 'aaaaaa000102'))).toEqual(['02']);
  });

  it('search never finds a private MAC device by vendor', () => {
    expect(filterOffline(offline, 'all', 'hidden')).toEqual([]);
  });

  it('an IP-fragment search returns only the remembered devices that have a last IP', () => {
    expect(macs(filterOffline(offline, 'all', '50.'))).toEqual(['01', '03']);
  });
});

describe('two networks in the filters', () => {
  const chip = (d: { network: number }) => (d.network === 1 ? '192.168.1.x' : '192.168.50.x');
  const devices = [
    makeDevice({ mac: 'CA:FE:00:00:01:21', ip: '192.168.1.21', network: 1 }),
    makeDevice({ mac: 'AA:AA:AA:00:00:03', ip: '192.168.50.34', network: 0 }),
  ];
  const offline = [makeOfflineDevice({ mac: 'CA:FE:00:00:01:0B', lastIp: '192.168.1.11', network: 1 })].map(offlineAsDevice);

  it('an offline device keeps its network', () => {
    expect(offline[0].network).toBe(1);
    expect(offline[0]).toMatchObject({ upstreamIp: null, isUpstreamRouter: false });
  });

  it('search matches the subnet chip text', () => {
    expect(macs(filterDevices(devices, 'all', '1.x', chip))).toEqual(['21']);
    expect(macs(filterDevices(devices, 'all', '50.X', chip))).toEqual(['03']);
    expect(macs(filterOffline(offline, 'all', '168.1.x', chip))).toEqual(['0B']);
  });

  it('without a chip text the subnet is not searched', () => {
    expect(filterDevices(devices, 'all', '1.x')).toEqual([]);
  });

  it('filters and counts treat both networks alike', () => {
    expect(counts(devices, offline)).toEqual({ all: 3, known: 3, new: 0, private: 0, offline: 1 });
  });
});
