import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Changes, Device, HostInfo, NetworkFacts, SecondAdapter, Snapshot } from '../core/models';
import { NetworkService } from '../core/network.service';
import {
  makeDevice,
  makeFakeNetwork,
  makeHomeDevices,
  makeDashedSnapshot,
  makeOutsideSnapshot,
  makeQuestion,
  makeSnapshot,
  makeTwoNetworkSnapshot,
  makeUpstreamNetwork,
} from '../testing-fixtures';

import { IconComponent } from '../ui/icon.component';
import { KpiCardsComponent } from './kpi-cards.component';

const T0 = 1_700_000_000;
const NEW_A = 'AA:AA:AA:00:00:08'; // Tailspin Gadgets, 192.168.50.47, new

describe('KpiCardsComponent', () => {
  let network: ReturnType<typeof makeFakeNetwork>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(T0 * 1000));
    network = makeFakeNetwork();
    TestBed.configureTestingModule({ providers: [{ provide: NetworkService, useValue: network }] });
  });

  afterEach(() => vi.useRealTimers());

  function render() {
    const fixture = TestBed.createComponent(KpiCardsComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const clean = (s: string | null | undefined) => s?.replace(/\s+/g, ' ').trim();
    const text = (sel: string) => clean(el.querySelector(sel)?.textContent);
    const card = (name: 'online' | 'new' | 'changes' | 'pc') =>
      el.querySelector(`.kpi-${name}`) as HTMLElement;
    const cardText = (name: 'online' | 'new' | 'changes' | 'pc', part: string) =>
      clean(card(name).querySelector(part)?.textContent);
    return { fixture, el, text, card, cardText };
  }

  function setSnapshot(
    over: { devices?: Device[]; changes?: Partial<Changes>; host?: Partial<HostInfo> } = {},
  ): Snapshot {
    const base = makeSnapshot({ takenAt: T0 });
    const snapshot: Snapshot = {
      ...base,
      devices: over.devices ?? makeHomeDevices(),
      changes: { ...base.changes, ...over.changes },
      host: { ...base.host, ...over.host },
    };
    network.snapshot.set(snapshot);
    network.lastUpdated.set(T0);
    return snapshot;
  }

  describe('before the first snapshot', () => {
    it('shows four busy skeleton cards and no numbers', () => {
      const { el } = render();
      const cards = el.querySelectorAll('.kpi');
      expect(cards.length).toBe(4);
      cards.forEach((c) => {
        expect(c.getAttribute('aria-busy')).toBe('true');
        expect(c.querySelector('.sk')).not.toBeNull();
      });
      expect(el.textContent).not.toMatch(/\d/);
      expect(el.querySelector('.t')).toBeNull();
    });
  });

  describe('card 1: online devices', () => {
    it('counts every device, the router included, in green with a live dot', () => {
      setSnapshot();
      const { card, cardText } = render();
      expect(cardText('online', '.t')).toBe('7 Online Devices');
      expect(cardText('online', '.s')).toBe('Router + 6 devices');
      expect(card('online').classList.contains('ok')).toBe(true);
      expect(card('online').querySelector('.dot.end')).not.toBeNull();
      expect(card('online').getAttribute('aria-busy')).toBeNull();
    });

    it('uses the singular for one device besides the router', () => {
      setSnapshot({
        devices: [
          makeDevice({ mac: 'AA:AA:AA:00:00:01', ip: '192.168.50.1', isGateway: true }),
          makeDevice({ mac: 'AA:AA:AA:00:00:02', ip: '192.168.50.23', isThisPc: true }),
        ],
      });
      const { cardText } = render();
      expect(cardText('online', '.t')).toBe('2 Online Devices');
      expect(cardText('online', '.s')).toBe('Router + 1 device');
    });

    it('says only "M devices" when no gateway is present', () => {
      setSnapshot({ devices: makeHomeDevices().filter((d) => !d.isGateway) });
      const { cardText } = render();
      expect(cardText('online', '.t')).toBe('6 Online Devices');
      expect(cardText('online', '.s')).toBe('6 devices');
    });

    it('uses the singular title for a single device', () => {
      setSnapshot({ devices: [makeDevice({ mac: 'AA:AA:AA:00:00:02', isThisPc: true })] });
      const { cardText } = render();
      expect(cardText('online', '.t')).toBe('1 Online Device');
      expect(cardText('online', '.s')).toBe('1 device');
    });
  });

  describe('card 2: new devices', () => {
    it('one new device: amber, its label in <bdi>, Action needed', () => {
      setSnapshot();
      const { card, cardText } = render();
      expect(cardText('new', '.t')).toBe('1 New Device');
      expect(cardText('new', '.s')).toBe('Tailspin Gadgets');
      expect(card('new').querySelector('.s bdi')?.textContent).toBe('Tailspin Gadgets');
      expect(card('new').classList.contains('warn')).toBe(true);
      expect(cardText('new', '.pill.warn.end')).toBe('Action needed');
    });

    it('several new devices: plural, the first by IP, then +N more', () => {
      const devices = [
        ...makeHomeDevices(),
        makeDevice({ mac: 'AA:AA:AA:00:00:09', ip: '192.168.50.200', vendor: 'Late Corp', known: false }),
        makeDevice({ mac: 'AA:AA:AA:00:00:0A', ip: '192.168.50.12', name: 'Garden Cam', known: false }),
      ];
      setSnapshot({ devices });
      const { cardText } = render();
      expect(cardText('new', '.t')).toBe('3 New Devices');
      expect(cardText('new', '.s')).toBe('Garden Cam +2 more');
    });

    it('a new private-MAC device never shows a vendor', () => {
      setSnapshot({
        devices: [
          makeDevice({ mac: 'AA:AA:AA:00:00:07', ip: '192.168.50.30', randomizedMac: true, vendor: 'Wingtip Toys, Inc.', known: false }),
        ],
      });
      const { cardText } = render();
      expect(cardText('new', '.s')).toBe('Private MAC device');
    });

    it('the title has a row of its own; the pill shares the subtitle row, after the subtitle', () => {
      const devices = [
        ...makeHomeDevices(),
        ...Array.from({ length: 6 }, (_, i) =>
          makeDevice({ mac: `AA:AA:AA:00:01:0${i}`, ip: `192.168.50.${150 + i}`, vendor: 'Late Corp', known: false }),
        ),
      ];
      setSnapshot({ devices });
      const { card, cardText } = render();
      expect(cardText('new', '.t')).toBe('7 New Devices');
      const body = card('new').querySelector(':scope > .body') as HTMLElement;
      expect(Array.from(body.children).map((c) => c.className)).toEqual(['t', 'sub']);
      const sub = body.querySelector(':scope > .sub') as HTMLElement;
      expect(Array.from(sub.children).map((c) => c.className)).toEqual(['s', 'pill warn end']);
      expect(card('new').querySelector(':scope > .pill')).toBeNull();
    });

    it('without new devices the subtitle row holds the subtitle alone', () => {
      setSnapshot({ devices: makeHomeDevices().map((d) => ({ ...d, known: true })) });
      const { card } = render();
      const sub = card('new').querySelector('.body > .sub') as HTMLElement;
      expect(Array.from(sub.children).map((c) => c.className)).toEqual(['s']);
    });

    it('the other three cards keep the plain title and subtitle structure', () => {
      setSnapshot();
      const { el } = render();
      expect(el.querySelectorAll('.sub').length).toBe(1);
      expect(el.querySelector('.kpi-online .body > .s')).not.toBeNull();
      expect(el.querySelector('.kpi-pc .body > .s')).not.toBeNull();
    });

    it('no new devices: a neutral card, no pill', () => {
      setSnapshot({ devices: makeHomeDevices().map((d) => ({ ...d, known: true })) });
      const { card, cardText } = render();
      expect(cardText('new', '.t')).toBe('No new devices');
      expect(cardText('new', '.s')).toBe('All devices are trusted');
      expect(card('new').classList.contains('warn')).toBe(false);
      expect(card('new').querySelector('.pill')).toBeNull();
    });
  });

  describe('first scan failed (connected, no snapshot, error set)', () => {
    it('stops the skeletons and shows one muted "No data yet" line, nothing busy', () => {
      network.error.set('OS: boom');
      const { el } = render();
      expect(el.querySelector('.skeleton')).toBeNull();
      expect(el.querySelector('[aria-busy]')).toBeNull();
      expect(el.querySelectorAll('.kpi').length).toBe(0);
      const note = el.querySelectorAll('.no-data');
      expect(note.length).toBe(1);
      expect(note[0].textContent?.trim()).toBe('No data yet');
    });

    it('returns to the normal cards when a snapshot arrives', () => {
      network.error.set('OS: boom');
      const { fixture, el } = render();
      setSnapshot();
      network.error.set(null);
      fixture.detectChanges();
      expect(el.querySelector('.no-data')).toBeNull();
      expect(el.querySelectorAll('.kpi').length).toBe(4);
    });
  });

  describe('card 3: changes since last session', () => {
    it('the last-session time follows the shared clock, not the snapshot', () => {
      setSnapshot({ changes: { previousTakenAt: T0 - 180 } });
      const { fixture, cardText } = render();
      expect(cardText('changes', '.s')).toBe('Last session: 3 min ago');
      vi.advanceTimersByTime(60_000);
      fixture.detectChanges();
      expect(cardText('changes', '.s')).toBe('Last session: 4 min ago');
    });

    it('a left device with a private MAC and a vendor but no name is still a Private MAC device', () => {
      setSnapshot({
        changes: {
          left: ['A6:00:00:00:00:01'],
          leftDevices: [{ mac: 'A6:00:00:00:00:01', name: null, vendor: 'Sonos, Inc.', lastSeen: T0 - 400 }],
        },
      });
      const { card, cardText } = render();
      expect(cardText('changes', '.chg .minus')).toBe('−1 left · Private MAC device');
      expect(card('changes').textContent).not.toContain('Sonos');
    });

    it('first session: no comparison line', () => {
      setSnapshot({ changes: { previousTakenAt: null } });
      const { card, cardText } = render();
      expect(cardText('changes', '.t')).toBe('Changes since last session');
      expect(cardText('changes', '.chg')).toBe('First session');
      expect(card('changes').textContent).not.toContain('Last session');
    });

    it('no changes: says so, with the last session time', () => {
      setSnapshot({ changes: { previousTakenAt: T0 - 180 } });
      const { cardText } = render();
      expect(cardText('changes', '.chg')).toBe('No changes');
      expect(cardText('changes', '.s')).toBe('Last session: 3 min ago');
    });

    it('joined and left: green +J, −L with up to two left labels', () => {
      setSnapshot({
        changes: {
          joined: [NEW_A],
          left: ['00:11:22:00:00:F1', '00:11:22:00:00:F2', '00:11:22:00:00:F3'],
          leftDevices: [
            { mac: '00:11:22:00:00:F1', name: 'Printer', vendor: 'HP Inc.', lastSeen: T0 - 400 },
            { mac: '00:11:22:00:00:F2', name: '  ', vendor: 'Sonos, Inc.', lastSeen: T0 - 400 },
            { mac: '00:11:22:00:00:F3', name: null, vendor: null, lastSeen: T0 - 400 },
          ],
          previousTakenAt: T0 - 7200,
        },
      });
      const { card, cardText } = render();
      expect(cardText('changes', '.chg .plus')).toBe('+1 joined');
      expect(cardText('changes', '.chg .minus')).toBe('−3 left · Printer, Sonos, Inc. +1 more');
      expect(card('changes').querySelectorAll('.chg .minus bdi').length).toBe(2);
      expect(cardText('changes', '.s')).toBe('Last session: 2 h ago');
      expect(card('changes').textContent).not.toContain('Compared with');
      // the full lists are in the tooltip, joined labels looked up in the snapshot
      const title = card('changes').querySelector('.chg')?.getAttribute('title') ?? '';
      expect(title).toContain('Joined: Tailspin Gadgets');
      expect(title).toContain('Left: Printer, Sonos, Inc., 00:11:22:00:00:F3');
    });

    it('only left: no "+0 joined"; a universal MAC without name or vendor is shown by MAC', () => {
      setSnapshot({
        changes: {
          left: ['00:11:22:00:00:F3'],
          leftDevices: [{ mac: '00:11:22:00:00:F3', name: null, vendor: null, lastSeen: T0 - 400 }],
        },
      });
      const { card, cardText } = render();
      expect(card('changes').querySelector('.chg .plus')).toBeNull();
      expect(card('changes').textContent).not.toContain('joined');
      expect(cardText('changes', '.chg')).toBe('−1 left · 00:11:22:00:00:F3');
    });

    it('a left device with a private (locally administered) MAC and no name or vendor is a Private MAC device', () => {
      setSnapshot({
        changes: {
          left: ['A6:00:00:00:00:01'],
          leftDevices: [{ mac: 'A6:00:00:00:00:01', name: ' ', vendor: null, lastSeen: T0 - 400 }],
        },
      });
      const { card, cardText } = render();
      expect(cardText('changes', '.chg .minus')).toBe('−1 left · Private MAC device');
      expect(card('changes').textContent).not.toContain('A6:00:00');
      expect(card('changes').querySelector('.chg')?.getAttribute('title')).toBe('Left: Private MAC device');
    });

    it('a private-MAC left device keeps a name or vendor when it has one', () => {
      setSnapshot({
        changes: {
          left: ['A6:00:00:00:00:01'],
          leftDevices: [{ mac: 'A6:00:00:00:00:01', name: 'Dana phone', vendor: null, lastSeen: T0 - 400 }],
        },
      });
      const { cardText } = render();
      expect(cardText('changes', '.chg .minus')).toBe('−1 left · Dana phone');
    });

    it('only joined: no "−0 left"; joined labels from the snapshot, up to two', () => {
      setSnapshot({ changes: { joined: [NEW_A, 'AA:AA:AA:00:00:05', 'AA:AA:AA:00:00:03'] } });
      const { card, cardText } = render();
      expect(card('changes').querySelector('.chg .minus')).toBeNull();
      expect(card('changes').textContent).not.toContain('left');
      expect(cardText('changes', '.chg')).toBe('+3 joined · Tailspin Gadgets, Kitchen Radio +1 more');
      expect(card('changes').querySelectorAll('.chg .plus bdi').length).toBe(2);
    });

    it('only joined: an unknown joined MAC falls back like a left device', () => {
      setSnapshot({ changes: { joined: ['A6:00:00:00:00:09'] } });
      const { cardText } = render();
      expect(cardText('changes', '.chg')).toBe('+1 joined · Private MAC device');
    });
  });

  describe('card 4: this PC', () => {
    it('shows connection, speed, local IP in mono and IPv6', () => {
      setSnapshot();
      const { card, cardText } = render();
      expect(cardText('pc', '.t')).toBe('This PC · Ethernet 1 Gbps');
      expect(cardText('pc', '.s')).toBe('192.168.50.23 · IPv6 on · Details');
      expect(cardText('pc', '.s .mono')).toBe('192.168.50.23');
      expect(card('pc').tagName).toBe('BUTTON');
      expect(card('pc').getAttribute('aria-expanded')).toBe('false');
    });

    it('Wi-Fi below 1 Gbps, IPv6 off', () => {
      setSnapshot({ host: { connection: 'wifi', linkSpeedMbps: 300, ipv6Enabled: false } });
      const { cardText } = render();
      expect(cardText('pc', '.t')).toBe('This PC · Wi-Fi 300 Mbps');
      expect(cardText('pc', '.s')).toBe('192.168.50.23 · IPv6 off · Details');
    });

    it('omits an unknown speed', () => {
      setSnapshot({ host: { connection: 'other', linkSpeedMbps: null } });
      const { cardText } = render();
      expect(cardText('pc', '.t')).toBe('This PC · Other');
    });

    it('toggles a details popover', () => {
      setSnapshot();
      const { fixture, el, card } = render();
      expect(el.querySelector('.pc-details')).toBeNull();
      expect(card('pc').hasAttribute('aria-controls')).toBe(false);

      card('pc').click();
      fixture.detectChanges();
      expect(card('pc').getAttribute('aria-expanded')).toBe('true');
      const pop = el.querySelector('.pc-details') as HTMLElement;
      expect(card('pc').getAttribute('aria-controls')).toBe(pop.id);
      const rows = Array.from(pop.querySelectorAll('dt')).map((dt) => [
        dt.textContent?.trim(),
        dt.nextElementSibling?.textContent?.trim(),
      ]);
      expect(rows).toEqual([
        ['Local IP', '192.168.50.23/24'],
        ['Gateway', '192.168.50.1'],
        ['DNS servers', '192.168.50.1, 192.168.50.13'],
        ['IPv6', 'On'],
      ]);

      card('pc').click();
      fixture.detectChanges();
      expect(card('pc').getAttribute('aria-expanded')).toBe('false');
      expect(card('pc').hasAttribute('aria-controls')).toBe(false);
      expect(el.querySelector('.pc-details')).toBeNull();
    });

    it('uses Unknown for missing details', () => {
      setSnapshot({ host: { localIp: '', gatewayIp: null, dnsServers: [], ipv6Enabled: false } });
      const { fixture, el, card } = render();
      card('pc').click();
      fixture.detectChanges();
      const values = Array.from(el.querySelectorAll('.pc-details dd')).map((d) => d.textContent?.trim());
      expect(values).toEqual(['Unknown', 'Unknown', 'Unknown', 'Off']);
    });

    it('closes the popover with Escape and returns focus to the card', () => {
      setSnapshot();
      const { fixture, el, card } = render();
      card('pc').click();
      fixture.detectChanges();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      fixture.detectChanges();
      expect(el.querySelector('.pc-details')).toBeNull();
      expect(card('pc').getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(card('pc'));
    });

    it('a click on another KPI card closes the popover', () => {
      setSnapshot();
      const { fixture, el, card } = render();
      card('pc').click();
      fixture.detectChanges();
      card('online').click();
      fixture.detectChanges();
      expect(el.querySelector('.pc-details')).toBeNull();
    });

    it('closes the popover on a click outside, not on a click inside', () => {
      setSnapshot();
      const { fixture, el, card } = render();
      card('pc').click();
      fixture.detectChanges();

      (el.querySelector('.pc-details dd') as HTMLElement).click();
      fixture.detectChanges();
      expect(el.querySelector('.pc-details')).not.toBeNull();

      document.body.click();
      fixture.detectChanges();
      expect(el.querySelector('.pc-details')).toBeNull();
    });
  });

  describe('disconnected', () => {
    it('with a stale snapshot: dimmed, Offline titles, last seen count, no amber', () => {
      setSnapshot();
      network.connected.set(false);
      const { el, card, cardText } = render();
      const cards = Array.from(el.querySelectorAll('.kpi'));
      expect(cards.length).toBe(4);
      cards.forEach((c) => {
        expect(c.classList.contains('offline')).toBe(true);
        expect(c.classList.contains('warn')).toBe(false);
        expect(c.classList.contains('ok')).toBe(false);
        expect(c.querySelector('.t')?.textContent?.trim()).toBe('Offline');
      });
      expect(cardText('online', '.s')).toBe('Last seen: 7 devices');
      expect(el.querySelector('.pill')).toBeNull();
      expect(el.querySelector('.dot')).toBeNull();
      expect(el.textContent).not.toContain('Action needed');
      expect(el.textContent).not.toContain('192.168.50.23');
      expect((card('pc') as HTMLButtonElement).disabled).toBe(true);
    });

    it('closes an open popover when the network goes away', () => {
      setSnapshot();
      const { fixture, el, card } = render();
      card('pc').click();
      fixture.detectChanges();
      network.connected.set(false);
      fixture.detectChanges();
      expect(el.querySelector('.pc-details')).toBeNull();
    });

    it('without a snapshot: Offline cards, not skeletons', () => {
      network.connected.set(false);
      const { el, cardText } = render();
      const cards = Array.from(el.querySelectorAll('.kpi'));
      expect(cards.length).toBe(4);
      cards.forEach((c) => {
        expect(c.getAttribute('aria-busy')).toBeNull();
        expect(c.querySelector('.t')?.textContent?.trim()).toBe('Offline');
      });
      expect(cardText('online', '.s')).toBe('No network connection');
      expect(el.textContent).not.toMatch(/\d/);
    });
  });

  describe('outside', () => {
    function goOutside(network_: Partial<NetworkFacts> = {}) {
      network.place.set('outside');
      network.snapshot.set(makeOutsideSnapshot({ takenAt: T0, network: { ...makeQuestion().facts, ...network_ } }));
      network.lastUpdated.set(T0);
    }

    const iconOf = (name: string) => {
      const f = TestBed.createComponent(IconComponent);
      f.componentRef.setInput('name', name);
      f.detectChanges();
      return (f.nativeElement as HTMLElement).querySelector('svg')?.innerHTML;
    };

    function view() {
      const r = render();
      const clean = (s: string | null | undefined) => s?.replace(/\s+/g, ' ').trim();
      const cards = () => Array.from(r.el.querySelectorAll<HTMLElement>('.kpi'));
      const part = (i: number, sel: string) => clean(cards()[i].querySelector(sel)?.textContent);
      const icon = (i: number) => cards()[i].querySelector('.ic app-icon');
      return { ...r, cards, part, icon };
    }

    it('shows the four Outside cards of the mockup (café: public, open Wi-Fi)', () => {
      goOutside();
      const { el, cards, part } = view();
      expect(cards().length).toBe(4);
      expect(part(0, '.t')).toBe('7 Devices Here Now');
      expect(part(0, '.s')).toBe('Router + 6 devices');
      expect(part(1, '.t')).toBe('CoffeeCorner_Guest');
      expect(cards()[1].querySelector('.t bdi')?.textContent).toBe('CoffeeCorner_Guest');
      expect(part(1, '.s')).toBe('Wi-Fi · 5 GHz · signal 78%');
      expect(part(2, '.t')).toBe('Public Network');
      expect(part(2, '.s')).toBe('Open Wi-Fi · no password');
      expect(part(3, '.t')).toBe('This PC · Wi-Fi');
      expect(part(3, '.s')).toBe('10.0.0.58 · Windows hides this PC here');
      expect(cards()[3].querySelector('.s .mono')?.textContent).toBe('10.0.0.58');
      expect(el.textContent).not.toMatch(/New Device|Online Device|Changes since|Action needed|Details/);
      expect(el.textContent).not.toContain('visible to others');
    });

    it('the third card is in the warn style on a public network; the others are plain', () => {
      goOutside();
      const { cards } = view();
      expect(cards()[2].classList.contains('pub')).toBe(true);
      expect(cards()[0].classList.contains('pub')).toBe(false);
      expect(cards()[0].classList.contains('ok')).toBe(false);
      expect(cards()[0].querySelector('.dot')).toBeNull();
      expect(cards()[1].classList.contains('pub')).toBe(false);
      expect(cards()[3].classList.contains('pub')).toBe(false);
    });

    it('a private, secured network: no warn style, trust icon, discoverable by others', () => {
      goOutside({ windowsCategory: 'private', wifiSecurity: 'secured' });
      const { cards, part, icon } = view();
      expect(part(2, '.t')).toBe('Private Network');
      expect(part(2, '.s')).toBe('Password protected');
      expect(cards()[2].classList.contains('pub')).toBe(false);
      expect(icon(2)?.querySelector('svg')?.innerHTML).toBe(iconOf('trust'));
      expect(part(3, '.s')).toBe('10.0.0.58 · discoverable by others here');
      expect(cards()[3].querySelector('.s')?.getAttribute('title')).toBe('10.0.0.58 · discoverable by others here');
      expect(cards()[3].querySelector('.s .mono')?.textContent).toBe('10.0.0.58');
    });

    it('a domain or unknown category: the IP alone', () => {
      goOutside({ windowsCategory: 'domain' });
      let r = view();
      expect(r.part(3, '.s')).toBe('10.0.0.58');
      expect(r.cards()[3].querySelector('.s')?.getAttribute('title')).toBe('10.0.0.58');
      r.fixture.destroy();
      goOutside({ windowsCategory: null });
      r = view();
      expect(r.part(3, '.s')).toBe('10.0.0.58');
      expect(r.cards()[3].querySelector('.s')?.getAttribute('title')).toBe('10.0.0.58');
    });

    it('unknown category and security: Unknown Network Type, no subtitle', () => {
      goOutside({ windowsCategory: null, wifiSecurity: null });
      const { cards, part } = view();
      expect(part(2, '.t')).toBe('Unknown Network Type');
      expect(cards()[2].querySelector('.s')).toBeNull();
    });

    it('a cable: Cable / Wired connection, This PC · Cable', () => {
      goOutside({ connection: 'wired', name: null, wifiSecurity: null, wifiBand: null, wifiSignal: null, windowsCategory: 'domain' });
      const { cards, part } = view();
      expect(part(1, '.t')).toBe('Cable');
      expect(cards()[1].querySelector('.t bdi')).toBeNull();
      expect(part(1, '.s')).toBe('Wired connection');
      expect(part(2, '.t')).toBe('Domain Network');
      expect(part(3, '.t')).toBe('This PC · Cable');
    });

    it('a network name with markup stays text', () => {
      goOutside({ name: '<b>x</b>' });
      const { cards } = view();
      expect(cards()[1].querySelector('.t bdi')?.textContent).toBe('<b>x</b>');
      expect(cards()[1].querySelector('.t b')).toBeNull();
    });

    it('the card icons follow the mockup', () => {
      goOutside();
      const { cards } = view();
      const markup = (i: number) => cards()[i].querySelector('.ic svg')?.innerHTML;
      expect(markup(0)).toBe(iconOf('online'));
      expect(markup(1)).toBe(iconOf('wifi'));
      expect(markup(2)).toBe(iconOf('alert'));
      expect(markup(3)).toBe(iconOf('pc'));
    });

    it('this PC is not a button and opens no details outside', () => {
      goOutside();
      const { el } = view();
      expect(el.querySelector('button')).toBeNull();
      expect(el.querySelector('.pc-details')).toBeNull();
    });

    it('disconnected outside keeps the existing offline cards', () => {
      goOutside();
      network.connected.set(false);
      const { cards } = view();
      cards().forEach((c) => expect(c.querySelector('.t')?.textContent?.trim()).toBe('Offline'));
    });

    it('each Outside text keeps its full wording in a title (the line is cut with an ellipsis)', () => {
      goOutside();
      const { cards } = view();
      const title = (i: number, sel: string) => cards()[i].querySelector(sel)?.getAttribute('title');
      expect(title(0, '.t')).toBe('7 Devices Here Now');
      expect(title(0, '.s')).toBe('Router + 6 devices');
      expect(title(1, '.t')).toBe('CoffeeCorner_Guest');
      expect(title(1, '.s')).toBe('Wi-Fi · 5 GHz · signal 78%');
      expect(title(2, '.t')).toBe('Public Network');
      expect(title(2, '.s')).toBe('Open Wi-Fi · no password');
      expect(title(3, '.t')).toBe('This PC · Wi-Fi');
      expect(title(3, '.s')).toBe('10.0.0.58 · Windows hides this PC here');
    });

    it('a cable network title is Cable in the title too', () => {
      goOutside({ connection: 'wired', name: null, windowsCategory: 'private' });
      expect(view().cards()[1].querySelector('.t')?.getAttribute('title')).toBe('Cable');
    });

    it('the place outside with no snapshot yet: the loading cards, never home data', () => {
      network.place.set('outside');
      const { el } = view();
      expect(el.querySelectorAll('.kpi.skeleton').length).toBe(4);
      expect(el.querySelector('.t')).toBeNull();
    });

    it('a details popover left open at home is closed after home → outside → home', () => {
      network.place.set('home');
      setSnapshot();
      const { fixture, el, card } = render();
      (card('pc') as HTMLButtonElement).click();
      fixture.detectChanges();
      expect(el.querySelector('.pc-details')).not.toBeNull();
      goOutside();
      fixture.detectChanges();
      network.place.set('home');
      setSnapshot();
      fixture.detectChanges();
      expect(el.querySelector('.pc-details')).toBeNull();
      expect(card('pc').getAttribute('aria-expanded')).toBe('false');
    });

    it('back home the home cards return', () => {
      goOutside();
      const { fixture, cardText } = view();
      network.place.set('home');
      setSnapshot();
      fixture.detectChanges();
      expect(cardText('online', '.t')).toBe('7 Online Devices');
    });
  });

  describe('two networks', () => {
    function setTwo(over: Partial<Snapshot> = {}) {
      network.place.set('home');
      network.snapshot.set(makeTwoNetworkSnapshot({ takenAt: T0, ...over }));
      network.lastUpdated.set(T0);
    }
    const base = makeTwoNetworkSnapshot();
    const withSecond = (over: Partial<SecondAdapter>): HostInfo => ({
      ...base.host,
      secondAdapter: { ...base.host.secondAdapter!, ...over },
    });

    it('card 1: both routers and the devices of both networks', () => {
      setTwo();
      const { cardText } = render();
      // 7 home devices (router included) + 4 on the ISP network (its router included)
      expect(cardText('online', '.t')).toBe('11 Online Devices');
      expect(cardText('online', '.s')).toBe('2 routers + 9 devices · 2 networks');
    });

    it('card 1: with only one router among the devices', () => {
      setTwo({ devices: base.devices.filter((d) => !d.isUpstreamRouter) });
      const { cardText } = render();
      expect(cardText('online', '.t')).toBe('10 Online Devices');
      expect(cardText('online', '.s')).toBe('Router + 9 devices · 2 networks');
    });

    it('card 1: with no router among the devices', () => {
      setTwo({ devices: base.devices.filter((d) => !d.isUpstreamRouter && !d.isGateway) });
      const { cardText } = render();
      expect(cardText('online', '.s')).toBe('9 devices · 2 networks');
    });

    it('card 4: the second adapter replaces the IPv6 part of the line', () => {
      setTwo();
      const { cardText } = render();
      expect(cardText('pc', '.t')).toBe('This PC · Ethernet 1 Gbps');
      expect(cardText('pc', '.s')).toBe('192.168.50.23 · + Wi-Fi · Details');
      expect(cardText('pc', '.s .mono')).toBe('192.168.50.23');
    });

    it.each([
      ['wired', '+ Cable'],
      ['other', '+ adapter'],
    ] as const)('card 4: a second adapter of kind %s says %s', (connection, text) => {
      setTwo({ host: withSecond({ connection }) });
      const { cardText } = render();
      expect(cardText('pc', '.s')).toBe(`192.168.50.23 · ${text} · Details`);
    });

    it('card 4: the details popover keeps its rows and lists the second adapter', () => {
      setTwo();
      const { fixture, el, card } = render();
      card('pc').click();
      fixture.detectChanges();
      const rows = Array.from(el.querySelectorAll('.pc-details dt')).map((dt) => [
        dt.textContent?.trim(),
        dt.nextElementSibling?.textContent?.trim(),
        dt.nextElementSibling?.classList.contains('mono'),
      ]);
      expect(rows).toEqual([
        ['Local IP', '192.168.50.23/24', true],
        ['Gateway', '192.168.50.1', true],
        ['DNS servers', '192.168.50.1, 192.168.50.13', true],
        ['IPv6', 'On', false],
        ['Second adapter', 'Wi-Fi 433 Mbps', false],
        ['Its address', '192.168.1.30/24', true],
        ['Its gateway', '192.168.1.1', true],
      ]);
    });

    it('card 4: the second adapter by kind, without a speed or a gateway', () => {
      setTwo({ host: withSecond({ connection: 'wired', linkSpeedMbps: null, gatewayIp: null }) });
      const { fixture, el, card } = render();
      card('pc').click();
      fixture.detectChanges();
      const values = Array.from(el.querySelectorAll('.pc-details dd')).map((d) => d.textContent?.trim());
      expect(values.slice(4)).toEqual(['Cable', '192.168.1.30/24', 'Unknown']);
      setTwo({ host: withSecond({ connection: 'other', linkSpeedMbps: 2500 }) });
      fixture.detectChanges();
      expect(el.querySelectorAll('.pc-details dd')[4].textContent?.trim()).toBe('Other 2.5 Gbps');
    });

    it('offline: cards 1 and 4 as with one network', () => {
      setTwo();
      network.connected.set(false);
      const { cardText } = render();
      expect(cardText('online', '.t')).toBe('Offline');
      expect(cardText('online', '.s')).toBe('Last seen: 11 devices');
      expect(cardText('pc', '.t')).toBe('Offline');
    });
  });

  describe('one network, the dashed ISP router and Outside keep today\'s cards', () => {
    it('one network and the dashed view: no "2 networks", the IPv6 part, no second adapter row', () => {
      for (const snapshot of [makeSnapshot({ takenAt: T0, devices: makeHomeDevices() }), makeDashedSnapshot({ takenAt: T0 })]) {
        network.place.set('home');
        network.snapshot.set(snapshot);
        const { fixture, el, card, cardText } = render();
        expect(cardText('online', '.s')).toBe('Router + 6 devices');
        expect(cardText('pc', '.s')).toBe('192.168.50.23 · IPv6 on · Details');
        card('pc').click();
        fixture.detectChanges();
        const keys = Array.from(el.querySelectorAll('.pc-details dt')).map((d) => d.textContent?.trim());
        expect(keys).toEqual(['Local IP', 'Gateway', 'DNS servers', 'IPv6']);
        fixture.destroy();
      }
    });

    it('Outside: the Outside cards, even with an upstream network or a second adapter in the snapshot', () => {
      network.place.set('outside');
      const outside = makeOutsideSnapshot({ takenAt: T0 });
      network.snapshot.set({
        ...outside,
        networks: [...outside.networks, makeUpstreamNetwork()],
        host: { ...outside.host, secondAdapter: makeTwoNetworkSnapshot().host.secondAdapter },
      });
      const { el } = render();
      expect(el.querySelector('.kpi-online')).toBeNull();
      expect(el.textContent).not.toContain('2 networks');
      expect(el.textContent).not.toContain('+ Wi-Fi');
    });
  });
});
