import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Device, OfflineDevice, Snapshot } from '../core/models';
import { NetworkService } from '../core/network.service';
import { relativeTime } from '../core/relative-time';
import { SelectionService } from '../core/selection.service';
import {
  makeDevice,
  makeFakeNetwork,
  makeHomeDevices,
  makeOfflineDevice,
  makeOutsideDevices,
  ISP_MAKER,
  makeDashedSnapshot,
  makeOutsideSnapshot,
  makePrimaryNetwork,
  makeSnapshot,
  makeTwoNetworkSnapshot,
  makeUpstreamNetwork,
} from '../testing-fixtures';

import { DeviceTableComponent } from './device-table.component';
import { formatDateTime } from './format-date-time';

const T0 = 1_700_000_000;
const GATEWAY = 'AA:AA:AA:00:00:01';
const PC = 'AA:AA:AA:00:00:02';
const BOX = 'AA:AA:AA:00:00:03';
const HEBREW_TV = 'AA:AA:AA:00:00:04';
const RADIO = 'AA:AA:AA:00:00:05';
const PRIVATE_PHONE = 'AA:AA:AA:00:00:06';
const NEW_GADGET = 'AA:AA:AA:00:00:08';

describe('DeviceTableComponent', () => {
  let network: ReturnType<typeof makeFakeNetwork>;
  let scrollIntoView: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(T0 * 1000));
    network = makeFakeNetwork();
    scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView as unknown as Element['scrollIntoView'];
    TestBed.configureTestingModule({ providers: [{ provide: NetworkService, useValue: network }] });
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (Element.prototype as Partial<Element>).scrollIntoView;
    document.body.innerHTML = '';
  });

  function setSnapshot(devices: Device[] = makeHomeDevices(), takenAt = T0, offlineDevices: OfflineDevice[] = []) {
    network.snapshot.set(makeSnapshot({ takenAt, devices, offlineDevices }));
    network.lastUpdated.set(takenAt);
  }

  function render() {
    const fixture = TestBed.createComponent(DeviceTableComponent);
    document.body.appendChild(fixture.nativeElement);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const clean = (s: string | null | undefined) => s?.replace(/\s+/g, ' ').trim() ?? '';
    const rows = () => Array.from(el.querySelectorAll<HTMLTableRowElement>('tbody tr[data-mac]:not(.off)'));
    const offRows = () => Array.from(el.querySelectorAll<HTMLTableRowElement>('tbody tr.off'));
    const grp = () => el.querySelector('tbody tr.grp');
    const row = (mac: string) => rows().find((r) => r.dataset['mac'] === mac) as HTMLTableRowElement;
    const macs = () => rows().map((r) => r.dataset['mac']!.slice(-2));
    const search = () => el.querySelector('input[type="search"]') as HTMLInputElement;
    const pill = (text: string) =>
      Array.from(el.querySelectorAll<HTMLButtonElement>('.filters button')).find((b) =>
        clean(b.textContent).startsWith(text),
      ) as HTMLButtonElement;
    const type = (value: string) => {
      search().value = value;
      search().dispatchEvent(new Event('input'));
      fixture.detectChanges();
    };
    const act = (r: HTMLElement, text: string) =>
      Array.from(r.querySelectorAll<HTMLButtonElement>('button')).find((b) => clean(b.textContent) === text) as HTMLButtonElement;
    return { fixture, el, clean, rows, offRows, grp, row, macs, search, pill, type, act };
  }

  describe('before the first snapshot', () => {
    it('shows three busy skeleton rows and no device data', () => {
      const { el } = render();
      const skeleton = el.querySelectorAll('tbody tr.skeleton');
      expect(skeleton.length).toBe(3);
      skeleton.forEach((r) => expect(r.getAttribute('aria-busy')).toBe('true'));
      expect(el.querySelector('tbody tr[data-mac]')).toBeNull();
      expect(el.textContent).not.toMatch(/\d/);
    });

    it('offline with no snapshot says there is no connection and shows no skeleton', () => {
      network.connected.set(false);
      const { el, clean } = render();
      expect(el.querySelector('tr.skeleton')).toBeNull();
      expect(clean(el.querySelector('.empty')?.textContent)).toBe('No network connection');
    });
  });

  describe('first scan failed (connected, no snapshot, error set)', () => {
    it('stops the skeleton and says there are no devices, nothing busy', () => {
      network.error.set('OS: boom');
      const { el, clean } = render();
      expect(el.querySelector('tr.skeleton')).toBeNull();
      expect(el.querySelector('[aria-busy]')).toBeNull();
      expect(clean(el.querySelector('.empty')?.textContent)).toBe('No devices found');
    });

    it('shows the devices when a snapshot arrives', () => {
      network.error.set('OS: boom');
      const { fixture, macs } = render();
      setSnapshot();
      network.error.set(null);
      fixture.detectChanges();
      expect(macs().length).toBe(7);
    });
  });

  describe('table semantics', () => {
    it('every column header has scope="col" and the table is named by the visible heading', () => {
      setSnapshot();
      const { el } = render();
      const ths = Array.from(el.querySelectorAll('thead th'));
      expect(ths.length).toBe(6);
      ths.forEach((th) => expect(th.getAttribute('scope')).toBe('col'));
      const h2 = el.querySelector('.panel-h h2') as HTMLElement;
      expect(h2.id).not.toBe('');
      expect(el.querySelector('table')?.getAttribute('aria-labelledby')).toBe(h2.id);
      expect(el.querySelector('section')?.hasAttribute('aria-label')).toBe(false);
    });
  });

  describe('header', () => {
    it('has the title, a labelled search input and five filter pills with counts', () => {
      setSnapshot();
      const { el, clean, search, pill } = render();
      expect(clean(el.querySelector('.panel-h h2')?.textContent)).toBe('Devices');
      expect(search().placeholder).toBe('Search devices, IP, MAC…');
      expect(search().getAttribute('aria-label')).toBe('Search devices');
      expect(['All', 'Known', 'New', 'Private MAC', 'Offline'].map((t) => clean(pill(t).textContent))).toEqual([
        'All 7',
        'Known 6',
        'New 1',
        'Private MAC 1',
        'Offline 0',
      ]);
    });

    it('marks the active pill with aria-pressed and switches on click', () => {
      setSnapshot();
      const { fixture, pill, macs } = render();
      expect(pill('All').getAttribute('aria-pressed')).toBe('true');
      expect(pill('New').getAttribute('aria-pressed')).toBe('false');
      pill('New').click();
      fixture.detectChanges();
      expect(pill('All').getAttribute('aria-pressed')).toBe('false');
      expect(pill('New').getAttribute('aria-pressed')).toBe('true');
      expect(macs()).toEqual(['08']);
      pill('Private MAC').click();
      fixture.detectChanges();
      expect(macs()).toEqual(['06']);
      pill('Known').click();
      fixture.detectChanges();
      expect(macs()).toEqual(['01', '02', '03', '04', '05', '06']);
    });

    it('keeps the pill counts for the whole list while a search narrows the rows', () => {
      setSnapshot();
      const { type, pill, clean, macs } = render();
      type('kitchen');
      expect(macs()).toEqual(['05']);
      expect(clean(pill('All').textContent)).toBe('All 7');
    });

    it('gives the New pill its amber style and icon only when there are new devices', () => {
      setSnapshot();
      const first = render();
      expect(first.pill('New').classList.contains('warn')).toBe(true);
      expect(first.pill('New').querySelector('svg')).not.toBeNull();
      first.fixture.destroy();
      setSnapshot(makeHomeDevices().filter((d) => d.known));
      const second = render();
      expect(second.pill('New').classList.contains('warn')).toBe(false);
      expect(second.clean(second.pill('New').textContent)).toBe('New 0');
    });
  });

  describe('rows', () => {
    it('has the six columns of the mockup', () => {
      setSnapshot();
      const { el, clean } = render();
      expect(Array.from(el.querySelectorAll('thead th')).map((th) => clean(th.textContent))).toEqual([
        'Device',
        'IP Address',
        'MAC Address',
        'First seen',
        'Last seen',
        'Actions',
      ]);
    });

    it('puts the router first, then this PC, known devices by IP and new devices last', () => {
      setSnapshot();
      expect(render().macs()).toEqual(['01', '02', '03', '04', '05', '06', '08']);
    });

    it('shows the badges ROUTER, THIS PC, PRIVATE MAC and NEW', () => {
      setSnapshot();
      const { row, clean } = render();
      const badges = (mac: string) => Array.from(row(mac).querySelectorAll('.b')).map((b) => clean(b.textContent));
      expect(badges(GATEWAY)).toEqual(['ROUTER']);
      expect(badges(PC)).toEqual(['THIS PC']);
      expect(badges(PRIVATE_PHONE)).toEqual(['PRIVATE MAC']);
      expect(badges(NEW_GADGET)).toEqual(['NEW']);
      expect(badges(BOX)).toEqual([]);
    });

    it('tints new rows', () => {
      setSnapshot();
      const { row } = render();
      expect(row(NEW_GADGET).classList.contains('new')).toBe(true);
      expect(row(RADIO).classList.contains('new')).toBe(false);
    });

    it('shows label and subtitle: vendor when named, Not named yet when not, hidden for private MACs', () => {
      setSnapshot();
      const { row, clean } = render();
      const who = (mac: string) => [
        clean(row(mac).querySelector('.who .a bdi')?.textContent),
        clean(row(mac).querySelector('.who .v')?.textContent),
      ];
      expect(who(RADIO)).toEqual(['Kitchen Radio', 'Northwind Audio']);
      expect(who(PC)).toEqual(['Office PC', 'Fabrikam Computers']);
      expect(who(BOX)).toEqual(['Wingtip Toys, Inc.', 'Not named yet']);
      expect(who(NEW_GADGET)).toEqual(['Tailspin Gadgets', 'Not named yet']);
      expect(who(PRIVATE_PHONE)).toEqual(['Private MAC device', 'Randomized address · vendor hidden']);
      expect(who(HEBREW_TV)).toEqual(['טלוויזיה בסלון', 'Contoso Displays']);
    });

    it('shows Router as the router subtitle when its label is already the vendor, else the vendor', () => {
      setSnapshot();
      const first = render();
      expect(first.clean(first.row(GATEWAY).querySelector('.who .v')?.textContent)).toBe('Router');
      first.fixture.destroy();
      setSnapshot([makeDevice({ mac: GATEWAY, isGateway: true, name: 'Living room router', vendor: 'Contoso Network Equipment Inc.' })]);
      const second = render();
      expect(second.clean(second.row(GATEWAY).querySelector('.who .v')?.textContent)).toBe('Contoso Network Equipment Inc.');
    });

    it('shows Vendor unknown for a named device without a vendor', () => {
      setSnapshot([makeDevice({ name: 'Mystery box' })]);
      const { el, clean } = render();
      expect(clean(el.querySelector('.who .v')?.textContent)).toBe('Vendor unknown');
    });

    it('wraps every label in bdi, with the label as title', () => {
      setSnapshot();
      const { row } = render();
      const bdi = row(HEBREW_TV).querySelector('.who .a bdi') as HTMLElement;
      expect(bdi).not.toBeNull();
      expect((bdi.closest('[title]') as HTMLElement).title).toBe('טלוויזיה בסלון');
    });

    it('keeps a long name in one truncating element with the full name as its title', () => {
      const long = 'א'.repeat(32);
      setSnapshot([makeDevice({ name: long, vendor: 'Acme' })]);
      const { el } = render();
      const a = el.querySelector('.who .a') as HTMLElement;
      expect(a.querySelector('.nm')?.getAttribute('title')).toBe(long);
      expect(el.querySelector('.who .nm bdi')?.textContent).toBe(long);
    });

    it('shows IP and MAC in the mono style', () => {
      setSnapshot();
      const { row, clean } = render();
      const cells = row(RADIO).querySelectorAll('td.mono');
      expect(Array.from(cells).map((c) => clean(c.textContent))).toEqual(['192.168.50.86', RADIO]);
    });

    it('Last seen moves from just now to 1 min ago on the clock tick, without a new scan', () => {
      setSnapshot([makeDevice({ mac: RADIO, name: 'Radio', firstSeen: T0 - 3600, lastSeen: T0 })]);
      const { fixture, row, clean } = render();
      const last = () => clean(row(RADIO).querySelectorAll('td.muted')[1].textContent);
      expect(last()).toBe('just now');
      vi.advanceTimersByTime(65_000);
      fixture.detectChanges();
      expect(last()).toBe('1 min ago');
      expect(network.scan).not.toHaveBeenCalled();
    });

    it('shows first and last seen relative to now, with the full date in a title', () => {
      setSnapshot(
        [makeDevice({ mac: RADIO, name: 'Radio', firstSeen: T0 - 86400 * 3, lastSeen: T0 - 90 })],
        T0,
      );
      const { row, clean } = render();
      const cells = row(RADIO).querySelectorAll<HTMLElement>('td.muted');
      expect(clean(cells[0].textContent)).toBe(relativeTime(T0, T0 - 86400 * 3));
      expect(clean(cells[0].textContent)).toBe('3 days ago');
      expect(cells[0].title).toBe(formatDateTime(T0 - 86400 * 3));
      expect(clean(cells[1].textContent)).toBe('1 min ago');
      expect(cells[1].title).toBe(formatDateTime(T0 - 90));
    });
  });

  describe('private MAC devices', () => {
    it('never show a vendor in text, title or aria-label, whatever the backend sent', () => {
      setSnapshot([makeDevice({ mac: 'A6:00:00:00:00:01', randomizedMac: true, vendor: 'Litware Electronics', ip: '192.168.50.20' })]);
      const { el } = render();
      expect(el.textContent).not.toContain('Litware');
      expect(el.innerHTML).not.toContain('Litware');
      expect(el.textContent).toContain('Private MAC device');
    });

    it('are not found by their vendor in the search', () => {
      setSnapshot([makeDevice({ mac: 'A6:00:00:00:00:01', randomizedMac: true, vendor: 'Litware Electronics' })]);
      const { type, el } = render();
      type('litware');
      expect(el.querySelector('tbody tr[data-mac]')).toBeNull();
    });
  });

  describe('search', () => {
    it('filters live by IP fragment', () => {
      setSnapshot();
      const { type, macs } = render();
      type('50.9');
      expect(macs()).toEqual(['06']);
    });

    it('finds a MAC typed without separators', () => {
      setSnapshot();
      const { type, macs } = render();
      type('aaaaaa000005');
      expect(macs()).toEqual(['05']);
    });

    it('finds a Hebrew name', () => {
      setSnapshot();
      const { type, macs } = render();
      type('בסלון');
      expect(macs()).toEqual(['04']);
    });

    it('combines the search with a pill', () => {
      setSnapshot();
      const { type, pill, fixture, macs } = render();
      pill('New').click();
      fixture.detectChanges();
      type('kitchen');
      expect(macs()).toEqual([]);
      type('tail');
      expect(macs()).toEqual(['08']);
    });

    it('says No devices match when nothing is left, and recovers', () => {
      setSnapshot();
      const { type, el, clean, macs } = render();
      type('zzz');
      expect(clean(el.querySelector('.empty')?.textContent)).toBe('No devices match');
      expect(macs()).toEqual([]);
      type('');
      expect(el.querySelector('.empty')).toBeNull();
      expect(macs().length).toBe(7);
    });

    it('says No devices found when the scan found none', () => {
      setSnapshot([]);
      const { el, clean } = render();
      expect(clean(el.querySelector('.empty')?.textContent)).toBe('No devices found');
    });
  });

  describe('selection', () => {
    it('clicking a row selects its device; the selected row is marked', () => {
      setSnapshot();
      const { fixture, row } = render();
      const selection = TestBed.inject(SelectionService);
      (row(RADIO).querySelector('td.mono') as HTMLElement).click();
      fixture.detectChanges();
      expect(selection.selectedMac()).toBe(RADIO);
      expect(row(RADIO).classList.contains('selected')).toBe(true);
      expect(row(RADIO).getAttribute('aria-current')).toBe('true');
      expect(row(PC).classList.contains('selected')).toBe(false);
    });

    it('clicking a button inside a row does not change the selection', () => {
      setSnapshot();
      const { row, act } = render();
      const selection = TestBed.inject(SelectionService);
      act(row(RADIO), 'Ping').click();
      expect(selection.selectedMac()).toBeNull();
    });

    it('highlights a device selected elsewhere and scrolls its row into view', () => {
      setSnapshot();
      const { fixture, row } = render();
      scrollIntoView.mockClear();
      TestBed.inject(SelectionService).select(HEBREW_TV);
      fixture.detectChanges();
      expect(row(HEBREW_TV).classList.contains('selected')).toBe(true);
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
      expect(scrollIntoView.mock.contexts.at(-1)).toBe(row(HEBREW_TV));
    });

    it('does not fail where scrollIntoView does not exist', () => {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
      setSnapshot();
      const { fixture } = render();
      TestBed.inject(SelectionService).select(RADIO);
      expect(() => fixture.detectChanges()).not.toThrow();
    });
  });

  describe('actions and the popover', () => {
    it('renders each row with its own actions', () => {
      setSnapshot();
      const { row, act } = render();
      expect(act(row(NEW_GADGET), 'Trust')).toBeTruthy();
      expect(act(row(RADIO), 'Trust')).toBeUndefined();
      expect(act(row(GATEWAY), 'Wake-on-LAN')).toBeUndefined();
      expect(act(row(PC), 'Wake-on-LAN')).toBeUndefined();
      expect(act(row(RADIO), 'Wake-on-LAN')).toBeTruthy();
    });

    it('opens one Edit Name popover at a time', () => {
      setSnapshot();
      const { fixture, el, row, act } = render();
      act(row(RADIO), 'Edit Name').click();
      fixture.detectChanges();
      expect(el.querySelectorAll('[role="dialog"]').length).toBe(1);
      expect(row(RADIO).querySelector('[role="dialog"]')).not.toBeNull();
      act(row(BOX), 'Edit Name').click();
      fixture.detectChanges();
      expect(el.querySelectorAll('[role="dialog"]').length).toBe(1);
      expect(row(BOX).querySelector('[role="dialog"]')).not.toBeNull();
      expect(act(row(RADIO), 'Edit Name').getAttribute('aria-expanded')).toBe('false');
    });

    it('Edit Name on the open row closes it again', () => {
      setSnapshot();
      const { fixture, el, row, act } = render();
      act(row(RADIO), 'Edit Name').click();
      fixture.detectChanges();
      act(row(RADIO), 'Edit Name').click();
      fixture.detectChanges();
      expect(el.querySelector('[role="dialog"]')).toBeNull();
    });

    it('closes the popover with Escape and returns focus to its Edit Name button', () => {
      setSnapshot();
      const { fixture, el, row, act } = render();
      act(row(RADIO), 'Edit Name').click();
      fixture.detectChanges();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      fixture.detectChanges();
      expect(el.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(act(row(RADIO), 'Edit Name'));
    });

    it('closes the popover when its device leaves the snapshot', () => {
      setSnapshot();
      const { fixture, el, row, act } = render();
      act(row(RADIO), 'Edit Name').click();
      fixture.detectChanges();
      setSnapshot(makeHomeDevices().filter((d) => d.mac !== RADIO));
      fixture.detectChanges();
      expect(el.querySelector('[role="dialog"]')).toBeNull();
      setSnapshot();
      fixture.detectChanges();
      expect(el.querySelector('[role="dialog"]')).toBeNull();
    });

    it('closes the popover when a search hides its row', () => {
      setSnapshot();
      const { fixture, el, row, act, type } = render();
      act(row(RADIO), 'Edit Name').click();
      fixture.detectChanges();
      type('wingtip');
      expect(el.querySelector('[role="dialog"]')).toBeNull();
      type('');
      expect(el.querySelector('[role="dialog"]')).toBeNull();
    });

    it('keeps the popover open across a scan that keeps the device', () => {
      setSnapshot();
      const { fixture, el, row, act } = render();
      act(row(RADIO), 'Edit Name').click();
      fixture.detectChanges();
      setSnapshot(makeHomeDevices(), T0 + 60);
      fixture.detectChanges();
      expect(row(RADIO).querySelector('[role="dialog"]')).not.toBeNull();
      expect(el.querySelectorAll('[role="dialog"]').length).toBe(1);
    });

    it('a Trust click calls the service with the MAC of its own row', () => {
      setSnapshot();
      const { row, act } = render();
      act(row(NEW_GADGET), 'Trust').click();
      expect(network.setDeviceKnown).toHaveBeenCalledWith(NEW_GADGET, true);
    });

    it('Ping on two rows at once does not block either', async () => {
      setSnapshot();
      const resolvers: Array<(r: { reachable: boolean; rttMs: number | null }) => void> = [];
      network.pingDevice.mockImplementation(() => new Promise((r) => resolvers.push(r)));
      const { fixture, row, act } = render();
      act(row(RADIO), 'Ping').click();
      act(row(BOX), 'Ping').click();
      fixture.detectChanges();
      expect(network.pingDevice.mock.calls.map((c) => c[0])).toEqual([RADIO, BOX]);
      expect(act(row(RADIO), 'Ping').disabled).toBe(true);
      expect(act(row(BOX), 'Ping').disabled).toBe(true);
      expect(act(row(HEBREW_TV), 'Ping').disabled).toBe(false);
      resolvers[1]({ reachable: true, rttMs: 4 });
      await fixture.whenStable();
      fixture.detectChanges();
      expect(act(row(RADIO), 'Ping').disabled).toBe(true);
      expect(act(row(BOX), 'Ping').disabled).toBe(false);
      expect(row(BOX).querySelector('[role="status"]')?.textContent?.trim()).toBe('4 ms');
      expect(row(RADIO).querySelector('[role="status"]')?.textContent?.trim()).toBe('');
    });

    it('keeps a row’s ping result across a refresh of the snapshot', async () => {
      setSnapshot();
      const { fixture, row, act } = render();
      act(row(RADIO), 'Ping').click();
      await vi.advanceTimersByTimeAsync(0); // fake timers are on: flush the resolved ping promise
      fixture.detectChanges();
      setSnapshot(makeHomeDevices(), T0 + 60);
      fixture.detectChanges();
      expect(row(RADIO).querySelector('[role="status"]')?.textContent?.trim()).toBe('3 ms');
    });
  });

  describe('offline', () => {
    function goOffline() {
      setSnapshot();
      network.connected.set(false);
    }

    it('shows the last known devices, dimmed, with a note', () => {
      goOffline();
      const { el, clean, macs } = render();
      expect(macs().length).toBe(7);
      expect(el.querySelector('section')?.classList.contains('stale')).toBe(true);
      const note = el.querySelector('.stale-note') as HTMLElement;
      expect(clean(note.textContent)).toBe('Showing the last known devices');
      expect(note.getAttribute('role')).toBe('status');
    });

    it('the offline group row is dimmed like its rows while disconnected, and only then', () => {
      setSnapshot(makeHomeDevices(), T0, [makeOfflineDevice({ mac: 'A4:00:00:00:01:09', lastIp: '192.168.50.90' })]);
      const { fixture, el } = render();
      const opacity = (sel: string) => getComputedStyle(el.querySelector(sel) as HTMLElement).opacity;
      expect(el.querySelector('tr.grp th')).not.toBeNull();
      expect(opacity('tr.grp th')).not.toBe('0.4');
      network.connected.set(false);
      fixture.detectChanges();
      expect(opacity('tr.off td.dev')).toBe('0.4');
      expect(opacity('tr.grp th')).toBe(opacity('tr.off td.dev'));
    });

    it('does not show the note while connected', () => {
      setSnapshot();
      const { el } = render();
      expect(el.querySelector('.stale-note')).toBeNull();
      expect(el.querySelector('section')?.classList.contains('stale')).toBe(false);
    });

    it('times follow the clock while offline too', () => {
      setSnapshot([makeDevice({ mac: RADIO, name: 'Radio', firstSeen: T0 - 7200, lastSeen: T0 - 30 })]);
      network.connected.set(false);
      const { fixture, row, clean } = render();
      const cells = () => row(RADIO).querySelectorAll('td.muted');
      expect(clean(cells()[0].textContent)).toBe('2 h ago');
      expect(clean(cells()[1].textContent)).toBe('30 s ago');
      vi.advanceTimersByTime(600_000);
      fixture.detectChanges();
      expect(clean(cells()[1].textContent)).toBe('10 min ago');
    });

    it('disables Trust, Ping and Wake-on-LAN but not Edit Name', () => {
      goOffline();
      const { row, act } = render();
      expect(act(row(NEW_GADGET), 'Trust').disabled).toBe(true);
      expect(act(row(RADIO), 'Ping').disabled).toBe(true);
      expect(act(row(RADIO), 'Wake-on-LAN').disabled).toBe(true);
      expect(act(row(RADIO), 'Edit Name').disabled).toBe(false);
    });

    it('enables the actions again when the connection returns', () => {
      goOffline();
      const { fixture, row, act } = render();
      network.connected.set(true);
      fixture.detectChanges();
      expect(act(row(RADIO), 'Ping').disabled).toBe(false);
      expect(fixture.nativeElement.querySelector('.stale-note')).toBeNull();
    });
  });

  describe('offline devices', () => {
    const GAMING = 'AA:AA:AA:00:01:01';
    const UNNAMED = 'A4:00:00:00:01:02';
    const PRIVATE_NAMED = 'DA:00:00:00:01:03';
    const NO_IP = 'A8:00:00:00:01:04';

    const offlineList = () => [
      makeOfflineDevice({ mac: GAMING, name: 'Gaming PC', vendor: 'Acme Corp', deviceType: 'desktop', lastIp: '192.168.50.26', firstSeen: T0 - 79200, lastSeen: T0 - 10800 }),
      makeOfflineDevice({ mac: UNNAMED, vendor: 'Widget Ltd', lastIp: '192.168.50.13', firstSeen: T0 - 79200, lastSeen: T0 - 90000 }),
      makeOfflineDevice({ mac: PRIVATE_NAMED, randomizedMac: true, name: 'Dana phone', vendor: 'Leaky Inc', deviceType: 'phone', lastIp: '192.168.50.31', lastSeen: T0 - 100000 }),
      makeOfflineDevice({ mac: NO_IP, lastIp: null, lastSeen: T0 - 200000 }),
    ];

    it('shows no group row and no offline rows when there are no offline devices', () => {
      setSnapshot();
      const { grp, offRows } = render();
      expect(grp()).toBeNull();
      expect(offRows().length).toBe(0);
    });

    it('puts one group row after the connected rows, with the count', () => {
      setSnapshot(makeHomeDevices(), T0, offlineList());
      const { el, clean, grp, offRows } = render();
      const g = grp() as HTMLElement;
      expect(clean(g.textContent)).toBe('Offline · 4 devices seen in the last 30 days');
      expect(g.querySelector('th')?.getAttribute('colspan')).toBe('6');
      expect(g.querySelector('th')?.getAttribute('scope')).toBe('rowgroup');
      expect(g.querySelector('td')).toBeNull();
      const all = Array.from(el.querySelectorAll('tbody tr'));
      expect(all.indexOf(g)).toBe(7);
      expect(offRows().map((r) => r.dataset['mac']!.slice(-5))).toEqual(['01:01', '01:02', '01:03', '01:04']);
      expect(all.indexOf(offRows()[0])).toBe(8);
    });

    it('says 1 device in the singular', () => {
      setSnapshot(makeHomeDevices(), T0, [offlineList()[0]]);
      const { clean, grp } = render();
      expect(clean(grp()?.textContent)).toBe('Offline · 1 device seen in the last 30 days');
    });

    it('a row shows icon, label, OFFLINE badge, subtitle, last IP, MAC and the times', () => {
      setSnapshot(makeHomeDevices(), T0, offlineList());
      const { offRows, clean, row } = render();
      const r = offRows()[0];
      expect(r.classList.contains('off')).toBe(true);
      expect(clean(r.querySelector('.nm')?.textContent)).toBe('Gaming PC');
      expect(clean(r.querySelector('.v')?.textContent)).toBe('Acme Corp');
      expect(r.querySelector('app-icon svg')?.innerHTML).toBe(row(PC).querySelector('app-icon svg')?.innerHTML);
      const badge = r.querySelector('.b.off') as HTMLElement;
      expect(clean(badge.textContent)).toBe('OFFLINE');
      expect(r.querySelector('.b.priv')).toBeNull();
      const cells = Array.from(r.querySelectorAll('td')).map((c) => clean(c.textContent));
      expect(cells[1]).toBe('192.168.50.26');
      expect(cells[2]).toBe(GAMING);
      expect(cells[3]).toBe(relativeTime(T0, T0 - 79200));
      expect(cells[4]).toBe(relativeTime(T0, T0 - 10800));
      expect(r.querySelectorAll('td.muted')[1].getAttribute('title')).toBe(formatDateTime(T0 - 10800));
    });

    it('labels like connected rows: vendor, Not named yet, never the MAC, and a dash for an unknown IP', () => {
      setSnapshot(makeHomeDevices(), T0, offlineList());
      const { offRows, clean, row } = render();
      const [, unnamed, , noIp] = offRows();
      expect(clean(unnamed.querySelector('.nm')?.textContent)).toBe('Widget Ltd');
      expect(clean(unnamed.querySelector('.v')?.textContent)).toBe('Not named yet');
      expect(unnamed.querySelector('app-icon svg')?.innerHTML).toBe(row(BOX).querySelector('app-icon svg')?.innerHTML);
      expect(clean(noIp.querySelector('.nm')?.textContent)).toBe('Unknown device');
      expect(clean(noIp.querySelectorAll('td')[1].textContent)).toBe('—');
      expect(clean(noIp.querySelector('.nm')?.textContent)).not.toContain(':');
    });

    it('a private MAC shows PRIVATE MAC and OFFLINE and never its vendor', () => {
      setSnapshot(makeHomeDevices(), T0, offlineList());
      const { offRows, clean } = render();
      const r = offRows()[2];
      expect(Array.from(r.querySelectorAll('.b')).map((b) => clean(b.textContent))).toEqual(['OFFLINE', 'PRIVATE MAC']);
      expect(clean(r.querySelector('.nm')?.textContent)).toBe('Dana phone');
      expect(clean(r.querySelector('.v')?.textContent)).toBe('Randomized address · vendor hidden');
      expect(r.innerHTML).not.toContain('Leaky');
    });

    it('wraps labels in bdi', () => {
      setSnapshot(makeHomeDevices(), T0, [makeOfflineDevice({ name: 'טלוויזיה' })]);
      const { offRows } = render();
      expect(offRows()[0].querySelector('.nm bdi')?.textContent).toBe('טלוויזיה');
    });

    it('offers Edit Name and Wake-on-LAN only: no Trust, no Ping, even when not trusted', () => {
      setSnapshot(makeHomeDevices(), T0, [makeOfflineDevice({ mac: GAMING, known: false })]);
      const { offRows, clean } = render();
      const buttons = Array.from(offRows()[0].querySelectorAll('button')).map((b) => clean(b.textContent));
      expect(buttons).toEqual(['Edit Name', 'Wake-on-LAN']);
      expect(offRows()[0].querySelector('button.wake')).not.toBeNull();
    });

    it('Wake-on-LAN sends only the MAC and shows the existing message', async () => {
      setSnapshot(makeHomeDevices(), T0, offlineList());
      const { offRows, act, fixture, clean } = render();
      act(offRows()[0], 'Wake-on-LAN').click();
      await vi.advanceTimersByTimeAsync(0);
      fixture.detectChanges();
      expect(network.wakeDevice).toHaveBeenCalledTimes(1);
      expect(network.wakeDevice).toHaveBeenCalledWith(GAMING);
      expect(clean(offRows()[0].querySelector('[role="status"]')?.textContent)).toBe('Wake signal sent');
    });

    it('Wake-on-LAN is disabled while this PC is disconnected, and Edit Name is not', () => {
      setSnapshot(makeHomeDevices(), T0, offlineList());
      network.connected.set(false);
      const { offRows, act } = render();
      expect(act(offRows()[0], 'Wake-on-LAN').disabled).toBe(true);
      expect(act(offRows()[0], 'Edit Name').disabled).toBe(false);
    });

    it('a click on an offline row does not change the selection and the row is never new or selected', () => {
      setSnapshot(makeHomeDevices(), T0, [makeOfflineDevice({ mac: GAMING, known: false })]);
      const { fixture, offRows } = render();
      const selection = TestBed.inject(SelectionService);
      selection.select(RADIO);
      offRows()[0].querySelector('td')!.click();
      fixture.detectChanges();
      expect(selection.selectedMac()).toBe(RADIO);
      expect(offRows()[0].classList.contains('new')).toBe(false);
      selection.select(GAMING);
      fixture.detectChanges();
      expect(offRows()[0].classList.contains('selected')).toBe(false);
      expect(offRows()[0].hasAttribute('aria-current')).toBe(false);
    });

    it('Edit Name on an offline row saves through the existing commands and refreshes', async () => {
      setSnapshot(makeHomeDevices(), T0, offlineList());
      const { fixture, offRows, act, el } = render();
      act(offRows()[0], 'Edit Name').click();
      fixture.detectChanges();
      const input = el.querySelector('app-edit-device input[type="text"]') as HTMLInputElement;
      expect(input.value).toBe('Gaming PC');
      input.value = 'Attic PC';
      input.dispatchEvent(new Event('input'));
      fixture.detectChanges();
      (el.querySelector('app-edit-device form') as HTMLFormElement).dispatchEvent(new Event('submit'));
      await vi.advanceTimersByTimeAsync(0);
      fixture.detectChanges();
      expect(network.renameDevice).toHaveBeenCalledWith(GAMING, 'Attic PC');
      expect(network.requestScan).toHaveBeenCalled();
    });

    it('pill counts: All, Known and Private count both groups, New only connected, Offline the offline ones', () => {
      setSnapshot(makeHomeDevices(), T0, offlineList());
      const { pill, clean } = render();
      expect(['All', 'Known', 'New', 'Private MAC', 'Offline'].map((t) => clean(pill(t).textContent))).toEqual([
        'All 11',
        'Known 10',
        'New 1',
        'Private MAC 2',
        'Offline 4',
      ]);
    });

    it('the Offline filter shows only offline rows and the New filter none', () => {
      setSnapshot(makeHomeDevices(), T0, offlineList());
      const { fixture, pill, macs, offRows, grp } = render();
      pill('Offline').click();
      fixture.detectChanges();
      expect(macs()).toEqual([]);
      expect(offRows().length).toBe(4);
      expect(grp()).not.toBeNull();
      pill('New').click();
      fixture.detectChanges();
      expect(macs()).toEqual(['08']);
      expect(offRows().length).toBe(0);
      expect(grp()).toBeNull();
    });

    it('the group count follows the filter and the search', () => {
      setSnapshot(makeHomeDevices(), T0, offlineList());
      const { fixture, pill, type, clean, grp } = render();
      pill('Private MAC').click();
      fixture.detectChanges();
      expect(clean(grp()?.textContent)).toBe('Offline · 1 device seen in the last 30 days');
      pill('All').click();
      type('50.26');
      expect(clean(grp()?.textContent)).toBe('Offline · 1 device seen in the last 30 days');
    });

    it('search finds an offline row by its last IP, and hides the group when nothing offline matches', () => {
      setSnapshot(makeHomeDevices(), T0, offlineList());
      const { type, offRows, macs, grp } = render();
      type('50.26');
      expect(offRows().map((r) => r.dataset['mac'])).toEqual([GAMING]);
      expect(macs()).toEqual([]);
      type('kitchen');
      expect(offRows().length).toBe(0);
      expect(grp()).toBeNull();
      expect(macs()).toEqual(['05']);
    });

    it('search does not find a private MAC offline device by its vendor', () => {
      setSnapshot(makeHomeDevices(), T0, offlineList());
      const { type, offRows } = render();
      type('leaky');
      expect(offRows().length).toBe(0);
    });

    it('says No devices match only when nothing at all is left, not when only offline rows are', () => {
      setSnapshot(makeHomeDevices(), T0, offlineList());
      const { type, el, clean } = render();
      type('50.26');
      expect(el.querySelector('.empty')).toBeNull();
      type('zzzz');
      expect(clean(el.querySelector('.empty')?.textContent)).toBe('No devices match');
    });

    it('with only offline devices there is no empty message', () => {
      setSnapshot([], T0, offlineList());
      const { el, offRows } = render();
      expect(offRows().length).toBe(4);
      expect(el.querySelector('.empty')).toBeNull();
    });

    it('offline rows times follow the clock', () => {
      setSnapshot(makeHomeDevices(), T0, [makeOfflineDevice({ mac: GAMING, lastSeen: T0 - 30 })]);
      const { fixture, offRows, clean } = render();
      const last = () => clean(offRows()[0].querySelectorAll('td.muted')[1].textContent);
      expect(last()).toBe('30 s ago');
      vi.advanceTimersByTime(600_000);
      fixture.detectChanges();
      expect(last()).toBe('10 min ago');
    });

    it('closes the Edit Name popover when its offline row disappears', () => {
      setSnapshot(makeHomeDevices(), T0, offlineList());
      const { fixture, offRows, act, el } = render();
      act(offRows()[0], 'Edit Name').click();
      fixture.detectChanges();
      expect(el.querySelector('app-edit-device')).not.toBeNull();
      setSnapshot(makeHomeDevices(), T0 + 5, offlineList().slice(1));
      fixture.detectChanges();
      expect(el.querySelector('app-edit-device')).toBeNull();
    });
  });

  it('keeps one row per device after a rename produces a new snapshot (no duplicate rows)', () => {
    setSnapshot();
    const { fixture, macs } = render();
    setSnapshot(makeHomeDevices().map((d) => (d.mac === RADIO ? { ...d, name: 'Radio 2' } : d)), T0 + 5);
    fixture.detectChanges();
    expect(macs().length).toBe(7);
  });

  describe('outside', () => {
    const O_ROUTER = 'BB:BB:BB:00:00:01';
    const O_PC = 'BB:BB:BB:00:00:57';
    const O_PRIV = 'BA:BB:BB:00:00:23';
    const O_NONE = 'BB:BB:BB:00:00:90';

    function goOutside(over: { devices?: Device[]; offlineDevices?: OfflineDevice[] } = {}) {
      network.place.set('outside');
      const base = makeOutsideSnapshot({ takenAt: T0 });
      network.snapshot.set({ ...base, ...over });
      network.lastUpdated.set(T0);
    }

    it('is titled Devices on this network, with exactly four columns', () => {
      goOutside();
      const { el, clean } = render();
      expect(clean(el.querySelector('h2')?.textContent)).toBe('Devices on this network');
      expect(Array.from(el.querySelectorAll('thead th')).map((t) => clean(t.textContent))).toEqual([
        'Device',
        'IP Address',
        'MAC Address',
        'Actions',
      ]);
      expect(el.querySelector('table')?.getAttribute('aria-labelledby')).toBe('devices-heading');
      expect(el.querySelector('#devices-heading')).not.toBeNull();
      el.querySelectorAll('tbody tr[data-mac]').forEach((r) => expect(r.querySelectorAll('td').length).toBe(4));
    });

    it('has no filter pills; the search stays and works', () => {
      goOutside();
      const { el, type, macs } = render();
      expect(el.querySelector('.filters')).toBeNull();
      expect(macs().length).toBe(7);
      type('litware');
      expect(macs()).toEqual(['44']);
    });

    it('a filter picked at home does not hide devices outside', () => {
      setSnapshot();
      const { fixture, pill, macs } = render();
      pill('Offline').click();
      fixture.detectChanges();
      goOutside();
      fixture.detectChanges();
      expect(macs().length).toBe(7);
    });

    it('labels and subtitles: Seen in this look only, or the private-MAC line', () => {
      goOutside();
      const { row, clean } = render();
      const label = (mac: string) => clean(row(mac).querySelector('.nm')?.textContent);
      const sub = (mac: string) => clean(row(mac).querySelector('.v')?.textContent);
      expect(label(O_ROUTER)).toBe('Example Routers Ltd.');
      expect(sub(O_ROUTER)).toBe('Seen in this look only');
      expect(label(O_PC)).toBe('Example PC Maker');
      expect(sub(O_PC)).toBe('Seen in this look only');
      expect(label(O_PRIV)).toBe('Private MAC device');
      expect(sub(O_PRIV)).toBe('Randomized address · vendor hidden');
      expect(label(O_NONE)).toBe('Unknown device');
      expect(sub(O_NONE)).toBe('Seen in this look only');
    });

    it('the badges stay (ROUTER, THIS PC, PRIVATE MAC), never NEW, and no row is highlighted as new', () => {
      const devices = makeOutsideDevices(T0).map((d) => ({ ...d, known: false }));
      goOutside({ devices });
      const { el, row, clean } = render();
      expect(el.querySelector('.b.new')).toBeNull();
      expect(el.querySelector('tr.new')).toBeNull();
      expect(clean(row(O_ROUTER).querySelector('.b.rt')?.textContent)).toBe('ROUTER');
      expect(clean(row(O_PC).querySelector('.b.me')?.textContent)).toBe('THIS PC');
      expect(clean(row(O_PRIV).querySelector('.b.priv')?.textContent)).toBe('PRIVATE MAC');
    });

    it('the only action is Ping, never on this PC; no Trust, Edit Name or Wake-on-LAN anywhere', () => {
      const devices = makeOutsideDevices(T0).map((d) => ({ ...d, known: false }));
      goOutside({ devices });
      const { el, rows, row, clean } = render();
      const actionTexts = Array.from(el.querySelectorAll('td.act-cell button')).map((b) => clean(b.textContent));
      expect(new Set(actionTexts)).toEqual(new Set(['Ping']));
      expect(actionTexts.length).toBe(rows().length - 1);
      expect(row(O_PC).querySelector('td.act-cell button')).toBeNull();
      expect(el.textContent).not.toMatch(/Trust|Edit Name|Wake-on-LAN/);
    });

    it('Ping invokes the ping flow with the MAC only', async () => {
      goOutside();
      const { fixture, row, act } = render();
      act(row(O_NONE), 'Ping').click();
      await vi.advanceTimersByTimeAsync(0);
      fixture.detectChanges();
      expect(network.pingDevice).toHaveBeenCalledTimes(1);
      expect(network.pingDevice.mock.calls[0]).toEqual([O_NONE]);
      expect(row(O_NONE).querySelector('[role="status"]')?.textContent?.trim()).toBe('3 ms');
    });

    it('no offline group, even if the snapshot carried one', () => {
      goOutside({ offlineDevices: [makeOfflineDevice()] });
      const { grp, offRows } = render();
      expect(grp()).toBeNull();
      expect(offRows().length).toBe(0);
    });

    it('clicking a row only selects it; nothing to edit', () => {
      goOutside();
      const { fixture, el, row } = render();
      row(O_NONE).querySelector('td.mono')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      fixture.detectChanges();
      expect(TestBed.inject(SelectionService).selectedMac()).toBe(O_NONE);
      expect(el.querySelector('app-edit-device')).toBeNull();
    });

    it('an Edit Name popover open at home is closed after home → outside → home (same device in both)', () => {
      network.place.set('home');
      setSnapshot();
      const { fixture, el, row, act } = render();
      act(row(BOX), 'Edit Name').click();
      fixture.detectChanges();
      expect(el.querySelector('app-edit-device')).not.toBeNull();
      goOutside({ devices: makeHomeDevices() });
      fixture.detectChanges();
      expect(el.querySelector('app-edit-device')).toBeNull();
      network.place.set('home');
      setSnapshot();
      fixture.detectChanges();
      expect(el.querySelector('app-edit-device')).toBeNull();
      expect(act(row(BOX), 'Edit Name').getAttribute('aria-expanded')).toBe('false');
    });

    it('the place outside with no snapshot yet: four-column loading rows, no filters, the Outside title', () => {
      network.place.set('outside');
      const { el, clean } = render();
      expect(clean(el.querySelector('h2')?.textContent)).toBe('Devices on this network');
      expect(el.querySelectorAll('thead th').length).toBe(4);
      expect(el.querySelector('.filters')).toBeNull();
      el.querySelectorAll('tr.skeleton td').forEach((td) => expect(td.getAttribute('colspan')).toBe('4'));
    });

    it('the empty search line spans the four columns', () => {
      goOutside();
      const { el, type } = render();
      type('zzz');
      expect(el.querySelector('td.empty')?.getAttribute('colspan')).toBe('4');
    });

    it('back home the home table returns', () => {
      goOutside();
      const { fixture, el, clean } = render();
      network.place.set('home');
      setSnapshot();
      fixture.detectChanges();
      expect(clean(el.querySelector('h2')?.textContent)).toBe('Devices');
      expect(el.querySelectorAll('thead th').length).toBe(6);
      expect(el.querySelector('.filters')).not.toBeNull();
    });
  });

  describe('two networks', () => {
    const ISP_ROUTER = 'CA:FE:00:00:01:01';
    const GUESS = 'CA:FE:00:00:01:07';
    const ACME = 'CA:FE:00:00:01:21';
    const WIDGET = 'CA:FE:00:00:01:44';
    const MESH = 'M5.8 5.8a8.8'; // the `mesh` icon's path
    const ROUTER_ICON = 'M7 16.5h.01'; // the `router` icon's path

    function setTwo(over: Partial<Snapshot> = {}) {
      network.place.set('home');
      network.snapshot.set(makeTwoNetworkSnapshot({ takenAt: T0, ...over }));
      network.lastUpdated.set(T0);
    }
    const withDevice = (mac: string, over: Partial<Device>) =>
      makeTwoNetworkSnapshot().devices.map((d) => (d.mac === mac ? { ...d, ...over } : d));

    it('has the columns Device, Network, IP Address, MAC Address, Last seen, Actions', () => {
      setTwo();
      const { el, clean, rows } = render();
      expect(Array.from(el.querySelectorAll('thead th')).map((th) => clean(th.textContent))).toEqual([
        'Device',
        'Network',
        'IP Address',
        'MAC Address',
        'Last seen',
        'Actions',
      ]);
      rows().forEach((r) => expect(r.querySelectorAll('td').length).toBe(6));
    });

    it('orders the ISP router, its network, the main router, this PC, then the home network', () => {
      setTwo();
      const { rows } = render();
      expect(rows().map((r) => r.dataset['mac'])).toEqual([
        ISP_ROUTER,
        GUESS,
        ACME,
        WIDGET,
        GATEWAY,
        PC,
        BOX,
        HEBREW_TV,
        RADIO,
        PRIVATE_PHONE,
        NEW_GADGET,
      ]);
    });

    it('lists the main router and this PC once each (one device, one row)', () => {
      setTwo();
      const { rows } = render();
      const macs = rows().map((r) => r.dataset['mac']);
      expect(macs.filter((m) => m === GATEWAY)).toHaveLength(1);
      expect(macs.filter((m) => m === PC)).toHaveLength(1);
    });

    it('shows the network as a chip: violet for the ISP network, accent for the home network', () => {
      setTwo();
      const { row, clean } = render();
      const chip = (mac: string) => row(mac).querySelectorAll('td')[1].querySelector('.chip') as HTMLElement;
      for (const mac of [ISP_ROUTER, GUESS, ACME]) {
        expect(clean(chip(mac).textContent)).toBe('192.168.1.x');
        expect(chip(mac).classList.contains('isp')).toBe(true);
        expect(chip(mac).classList.contains('accent')).toBe(false);
      }
      for (const mac of [GATEWAY, PC, NEW_GADGET]) {
        expect(clean(chip(mac).textContent)).toBe('192.168.50.x');
        expect(chip(mac).classList.contains('accent')).toBe(true);
        expect(chip(mac).classList.contains('isp')).toBe(false);
      }
      expect(clean(row(ACME).querySelectorAll('td')[2].textContent)).toBe('192.168.1.21');
    });

    it('shows a subnet other than /24 as its CIDR', () => {
      setTwo({ networks: [makePrimaryNetwork(), makeUpstreamNetwork({ subnet: '192.168.0.0/23' })] });
      const { row, clean } = render();
      expect(clean(row(ACME).querySelector('.chip')?.textContent)).toBe('192.168.0.0/23');
    });

    it('drops First seen; the Last seen tooltip gives both dates and times', () => {
      setTwo({ devices: withDevice(ACME, { firstSeen: T0 - 7200, lastSeen: T0 - 60 }) });
      const { row, clean } = render();
      const last = row(ACME).querySelectorAll('td')[4] as HTMLElement;
      expect(clean(last.textContent)).toBe(relativeTime(T0, T0 - 60));
      expect(last.getAttribute('title')).toBe(
        `First seen ${formatDateTime(T0 - 7200)} · Last seen ${formatDateTime(T0 - 60)}`,
      );
    });

    it('the single-network table keeps the date and time of the last sighting alone', () => {
      setSnapshot([makeDevice({ mac: ACME, firstSeen: T0 - 7200, lastSeen: T0 - 60 })]);
      const { row } = render();
      const cells = row(ACME).querySelectorAll('td.muted');
      expect(cells[0].getAttribute('title')).toBe(formatDateTime(T0 - 7200));
      expect(cells[1].getAttribute('title')).toBe(formatDateTime(T0 - 60));
    });

    it('the ISP router: router icon, violet ISP ROUTER badge, subtitle ISP router', () => {
      setTwo();
      const { row, clean } = render();
      const r = row(ISP_ROUTER);
      expect(clean(r.querySelector('.nm')?.textContent)).toBe(ISP_MAKER);
      expect(clean(r.querySelector('.b.guess')?.textContent)).toBe('ISP ROUTER');
      expect(r.querySelector('.b.rt')).toBeNull();
      expect(clean(r.querySelector('.v')?.textContent)).toBe('ISP router');
      expect(r.querySelector('app-icon svg')?.innerHTML).toContain(ROUTER_ICON);
    });

    it('a named ISP router keeps the name and shows its maker under it', () => {
      setTwo({ devices: withDevice(ISP_ROUTER, { name: 'Fibre box' }) });
      const { row, clean } = render();
      expect(clean(row(ISP_ROUTER).querySelector('.nm')?.textContent)).toBe('Fibre box');
      expect(clean(row(ISP_ROUTER).querySelector('.v')?.textContent)).toBe(ISP_MAKER);
    });

    it('the main router keeps ROUTER and says its address on the ISP network', () => {
      setTwo();
      const { row, clean } = render();
      expect(clean(row(GATEWAY).querySelector('.b.rt')?.textContent)).toBe('ROUTER');
      expect(clean(row(GATEWAY).querySelector('.v')?.textContent)).toBe(
        'Main router · also 192.168.1.20 on the ISP network',
      );
    });

    it('this PC: the subtitle names both adapters by kind when it has no name', () => {
      setTwo({ devices: withDevice(PC, { name: null }) });
      const { row, clean, fixture } = render();
      expect(clean(row(PC).querySelector('.v')?.textContent)).toBe('Cable to the main router · Wi-Fi on the ISP network');
      expect(clean(row(PC).querySelector('.b.me')?.textContent)).toBe('THIS PC');

      const base = makeTwoNetworkSnapshot();
      for (const [primary, second, text] of [
        ['wifi', 'wired', 'Wi-Fi to the main router · Cable on the ISP network'],
        ['other', 'other', 'Another adapter to the main router · Another adapter on the ISP network'],
      ] as const) {
        setTwo({
          devices: withDevice(PC, { name: null }),
          host: { ...base.host, connection: primary, secondAdapter: { ...base.host.secondAdapter!, connection: second } },
        });
        fixture.detectChanges();
        expect(clean(row(PC).querySelector('.v')?.textContent)).toBe(text);
      }
    });

    it('a named PC shows the adapters subtitle too; its maker stays in the subtitle tooltip', () => {
      setTwo();
      const { row, clean } = render();
      expect(clean(row(PC).querySelector('.nm')?.textContent)).toBe('Office PC');
      const v = row(PC).querySelector('.v') as HTMLElement;
      expect(clean(v.textContent)).toBe('Cable to the main router · Wi-Fi on the ISP network');
      expect(v.getAttribute('title')).toBe('Fabrikam Computers');
    });

    it('an unnamed PC: the tooltip is the subtitle itself', () => {
      setTwo({ devices: withDevice(PC, { name: null }) });
      const { row } = render();
      expect(row(PC).querySelector('.v')?.getAttribute('title')).toBe('Cable to the main router · Wi-Fi on the ISP network');
    });

    it('a named main router shows its ISP-network subtitle too; its maker stays in the tooltip', () => {
      setTwo({ devices: withDevice(GATEWAY, { name: 'Home router' }) });
      const { row, clean } = render();
      const v = row(GATEWAY).querySelector('.v') as HTMLElement;
      expect(clean(v.textContent)).toBe('Main router · also 192.168.1.20 on the ISP network');
      expect(v.getAttribute('title')).toBe('Contoso Network Equipment Inc.');
    });

    it('a named guessed device keeps the guess subtitle while the guess holds; its maker in the tooltip', () => {
      setTwo({ devices: withDevice(GUESS, { name: 'Hallway box' }) });
      const { row, clean } = render();
      const v = row(GUESS).querySelector('.v') as HTMLElement;
      expect(clean(v.textContent)).toBe('Same maker as the ISP router · likely its range extender');
      expect(v.getAttribute('title')).toBe(ISP_MAKER);
    });

    it("the compact table: the two-network section and every row's actions carry the compact classes", () => {
      setTwo();
      const { el, rows } = render();
      expect(el.querySelector('section.card')?.classList.contains('nets')).toBe(true);
      rows().forEach((r) => expect(r.querySelector('app-row-actions')?.classList.contains('compact')).toBe(true));
    });

    it('the EXTENDER? guess: violet badge, mesh icon and its subtitle, until a type is set', () => {
      setTwo();
      const { row, clean, fixture } = render();
      const r = () => row(GUESS);
      expect(clean(r().querySelector('.b.guess')?.textContent)).toBe('EXTENDER?');
      expect(clean(r().querySelector('.v')?.textContent)).toBe('Same maker as the ISP router · likely its range extender');
      expect(r().querySelector('app-icon svg')?.innerHTML).toContain(MESH);
      expect(row(ACME).querySelector('.b.guess')).toBeNull();
      expect(clean(row(ACME).querySelector('.v')?.textContent)).toBe('Not named yet');

      setTwo({ devices: withDevice(GUESS, { deviceType: 'tv' }) });
      fixture.detectChanges();
      expect(r().querySelector('.b.guess')).toBeNull();
      expect(clean(r().querySelector('.v')?.textContent)).toBe('Not named yet');
      expect(r().querySelector('app-icon svg')?.innerHTML).not.toContain(MESH);
    });

    it('a new guessed device shows both NEW and EXTENDER?', () => {
      setTwo({ devices: withDevice(GUESS, { known: false }) });
      const { row, clean } = render();
      expect(Array.from(row(GUESS).querySelectorAll('.b')).map((b) => clean(b.textContent))).toEqual(['NEW', 'EXTENDER?']);
    });

    it('actions: the ISP router row offers what the main router row offers (no Wake-on-LAN)', () => {
      setTwo();
      const { row, clean } = render();
      const acts = (mac: string) => Array.from(row(mac).querySelectorAll('.acts > button, .acts .edit-wrap > button')).map((b) => clean(b.textContent));
      expect(acts(ISP_ROUTER)).toEqual(acts(GATEWAY));
      expect(acts(ISP_ROUTER)).toEqual(['Edit Name', 'Ping']);
      expect(acts(ACME)).toEqual(['Edit Name', 'Ping', 'Wake-on-LAN']);
    });

    it('actions: a row with the EXTENDER? guess offers no Wake-on-LAN (as the mockup); back once a type is set', () => {
      setTwo({ devices: withDevice(GUESS, { known: false }) });
      const { row, clean, fixture } = render();
      const acts = () => Array.from(row(GUESS).querySelectorAll('.acts > button, .acts .edit-wrap > button')).map((b) => clean(b.textContent));
      expect(acts()).toEqual(['Trust', 'Edit Name', 'Ping']);
      setTwo({ devices: withDevice(GUESS, { deviceType: 'extender' }) });
      fixture.detectChanges();
      expect(acts()).toEqual(['Edit Name', 'Ping', 'Wake-on-LAN']);
    });

    it('ping, wake and trust work for a device of the ISP network like any other', () => {
      setTwo({ devices: withDevice(ACME, { known: false }) });
      const { row, act } = render();
      act(row(ACME), 'Ping').click();
      act(row(ACME), 'Wake-on-LAN').click();
      act(row(ACME), 'Trust').click();
      expect(network.pingDevice).toHaveBeenCalledWith(ACME);
      expect(network.wakeDevice).toHaveBeenCalledWith(ACME);
      expect(network.setDeviceKnown).toHaveBeenCalledWith(ACME, true);
    });

    it('opens Edit Name on a device of the ISP network', () => {
      setTwo();
      const { row, act, fixture, el } = render();
      act(row(ACME), 'Edit Name').click();
      fixture.detectChanges();
      expect(el.querySelectorAll('app-edit-device').length).toBe(1);
      expect(row(ACME).querySelector('app-edit-device')).not.toBeNull();
    });

    it('selects a device of the ISP network from its row', () => {
      setTwo();
      const { row, fixture } = render();
      (row(ACME).querySelector('td.dev') as HTMLElement).click();
      fixture.detectChanges();
      expect(TestBed.inject(SelectionService).selectedMac()).toBe(ACME);
      expect(row(ACME).classList.contains('selected')).toBe(true);
    });

    it('search matches the subnet chip text', () => {
      setTwo();
      const { type, rows } = render();
      type('168.1.x');
      expect(rows().map((r) => r.dataset['mac'])).toEqual([ISP_ROUTER, GUESS, ACME, WIDGET]);
      type('50.X');
      expect(rows().map((r) => r.dataset['mac'])).toContain(GATEWAY);
      expect(rows().map((r) => r.dataset['mac'])).not.toContain(ACME);
    });

    it('filters and counts include both networks', () => {
      setTwo({ offlineDevices: [makeOfflineDevice({ mac: 'CA:FE:00:00:01:0B', lastIp: '192.168.1.11', network: 1 })] });
      const { pill, clean } = render();
      expect(clean(pill('All').textContent)).toBe('All 12');
      expect(clean(pill('Offline').textContent)).toBe('Offline 1');
    });

    it('offline rows come last and carry their network chip', () => {
      setTwo({
        offlineDevices: [
          makeOfflineDevice({ mac: 'CA:FE:00:00:01:0B', lastIp: '192.168.1.11', network: 1, vendor: 'Acme Devices' }),
          makeOfflineDevice({ mac: 'AA:AA:AA:00:01:09', lastIp: '192.168.50.90', network: 0 }),
        ],
      });
      const { offRows, clean, el } = render();
      const all = Array.from(el.querySelectorAll('tbody tr'));
      expect(all.indexOf(offRows()[0])).toBeGreaterThan(all.findIndex((r) => r.classList.contains('grp')));
      expect(offRows().map((r) => r.querySelectorAll('td').length)).toEqual([6, 6]);
      const chip = (r: HTMLElement) => r.querySelectorAll('td')[1].querySelector('.chip') as HTMLElement;
      expect(clean(chip(offRows()[0]).textContent)).toBe('192.168.1.x');
      expect(chip(offRows()[0]).classList.contains('isp')).toBe(true);
      expect(clean(chip(offRows()[1]).textContent)).toBe('192.168.50.x');
      expect(chip(offRows()[1]).classList.contains('accent')).toBe(true);
      expect(offRows()[0].querySelectorAll('td')[4].getAttribute('title')).toMatch(/^First seen /);
    });
  });

  describe('one network, the dashed ISP router and Outside keep today\'s table', () => {
    const today = ['Device', 'IP Address', 'MAC Address', 'First seen', 'Last seen', 'Actions'];
    const absent = (el: HTMLElement) => {
      expect(el.querySelector('tbody .chip')).toBeNull();
      expect(el.querySelector('.b.guess')).toBeNull();
    };

    it('one network: the same columns, no network chip, no new badge', () => {
      setSnapshot();
      const { el, clean } = render();
      expect(el.querySelector('section.card')?.classList.contains('nets')).toBe(false);
      expect(el.querySelector('app-row-actions.compact')).toBeNull();
      expect(Array.from(el.querySelectorAll('thead th')).map((th) => clean(th.textContent))).toEqual(today);
      absent(el);
    });

    it('the dashed ISP router: the table is as with one network', () => {
      network.place.set('home');
      network.snapshot.set(makeDashedSnapshot({ takenAt: T0 }));
      const { el, clean, row } = render();
      expect(Array.from(el.querySelectorAll('thead th')).map((th) => clean(th.textContent))).toEqual(today);
      expect(clean(row(GATEWAY).querySelector('.v')?.textContent)).toBe('Router');
      absent(el);
    });

    it('Outside: four columns and no chips, even if the snapshot named an upstream network', () => {
      network.place.set('outside');
      const base = makeOutsideSnapshot({ takenAt: T0 });
      network.snapshot.set({ ...base, networks: [...base.networks, makeUpstreamNetwork()] });
      const { el, clean } = render();
      expect(Array.from(el.querySelectorAll('thead th')).map((th) => clean(th.textContent))).toEqual([
        'Device',
        'IP Address',
        'MAC Address',
        'Actions',
      ]);
      absent(el);
    });
  });
});
