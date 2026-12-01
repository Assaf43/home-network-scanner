import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Device, Snapshot } from '../core/models';

import { NetworkService } from '../core/network.service';
import { SelectionService } from '../core/selection.service';
import {
  makeDevice,
  makeFakeNetwork,
  makeHomeDevices,
  makeOutsideDevices,
  ISP_MAKER,
  makeDashedSnapshot,
  makeOutsideSnapshot,
  makePrimaryNetwork,
  makeSnapshot,
  makeTwoNetworkSnapshot,
  makeUpstreamNetwork,
} from '../testing-fixtures';
import { IspRouterComponent } from './isp-router.component';
import { TopologyComponent } from './topology.component';

const T0 = 1_700_000_000;

/** `n` known, ordinary devices plus a gateway; made-up MACs and 192.168.50.x addresses. */
function manyDevices(n: number): Device[] {
  const devices = Array.from({ length: n }, (_, i) =>
    makeDevice({
      mac: `AA:AA:AA:00:01:${i.toString(16).toUpperCase().padStart(2, '0')}`,
      ip: `192.168.50.${i + 10}`,
      vendor: `Vendor ${i + 1}`,
    }),
  );
  return [makeDevice({ mac: 'AA:AA:AA:00:00:01', ip: '192.168.50.1', isGateway: true }), ...devices];
}

describe('TopologyComponent', () => {
  let network: ReturnType<typeof makeFakeNetwork>;

  beforeEach(() => {
    network = makeFakeNetwork();
    TestBed.configureTestingModule({ providers: [{ provide: NetworkService, useValue: network }] });
  });

  afterEach(() => vi.restoreAllMocks());

  function setDevices(devices: Device[], hostOver: { gatewayIp?: string | null } = {}) {
    const base = makeSnapshot({ takenAt: T0 });
    network.snapshot.set({ ...base, devices, host: { ...base.host, ...hostOver } });
    network.lastUpdated.set(T0);
  }

  function render() {
    const fixture = TestBed.createComponent(TopologyComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const clean = (s: string | null | undefined) => s?.replace(/\s+/g, ' ').trim();
    const text = (sel: string) => clean(el.querySelector(sel)?.textContent);
    const cards = () => Array.from(el.querySelectorAll<HTMLButtonElement>('.dev'));
    const labels = () => cards().map((c) => clean(c.querySelector('.nm')?.textContent));
    const card = (label: string) => cards().find((c) => clean(c.querySelector('.nm')?.textContent) === label)!;
    return { fixture, el, text, cards, labels, card };
  }

  describe('outside', () => {
    function goOutside(devices?: Device[]) {
      network.place.set('outside');
      const base = makeOutsideSnapshot({ takenAt: T0 });
      network.snapshot.set({ ...base, devices: devices ?? base.devices });
      network.lastUpdated.set(T0);
    }

    it('the router node is plain, titled ROUTER, with its maker and IP, and no state dot', () => {
      goOutside();
      const { el, text } = render();
      const node = el.querySelector('.node.router') as HTMLElement;
      expect(node.classList.contains('plain')).toBe(true);
      expect(text('.node.router .n')).toBe('ROUTER');
      expect(text('.node.router .d')).toBe('Example Routers Ltd.');
      expect(text('.node.router .mono')).toBe('10.0.0.1');
      expect(node.querySelector('.dot')).toBeNull();
      expect(node.getAttribute('aria-label')).toBe('Router, Example Routers Ltd., 10.0.0.1');
    });

    it('a router with no known maker has no maker line', () => {
      const devices = makeOutsideDevices().map((d) => (d.isGateway ? { ...d, vendor: null } : d));
      goOutside(devices);
      const { el, text } = render();
      expect(el.querySelector('.node.router .d')).toBeNull();
      expect(text('.node.router .mono')).toBe('10.0.0.1');
      expect(el.querySelector('.node.router')?.getAttribute('aria-label')).toBe('Router, 10.0.0.1');
    });

    it('a router with a randomized MAC (a phone hotspot) has no maker line, even with a vendor', () => {
      const devices = makeOutsideDevices().map((d) => (d.isGateway ? { ...d, randomizedMac: true } : d));
      goOutside(devices);
      const { el } = render();
      expect(el.querySelector('.node.router .d')).toBeNull();
      expect(el.querySelector('.node.router')?.getAttribute('aria-label')).toBe('Router, 10.0.0.1');
      expect(el.querySelector('.node.router')?.textContent).not.toContain('Private MAC device');
    });

    it('the place outside with no snapshot yet: the router placeholder, no New legend entry', () => {
      network.place.set('outside');
      const { el, text } = render();
      expect(text('.node.router')).toBe('Looking for the router…');
      expect(el.querySelectorAll('.dev').length).toBe(0);
      expect(el.querySelector('.legend .sw.new')).toBeNull();
    });

    it('device cards: maker names, Private MAC device, Unknown device, THIS PC and PRIVATE MAC tags', () => {
      goOutside();
      const { labels, card } = render();
      expect(labels()).toEqual([
        'Example PC Maker',
        'Wingtip Toys, Inc.',
        'Private MAC device',
        'Private MAC device',
        'Litware Electronics',
        'Unknown device',
      ]);
      expect(card('Example PC Maker').querySelector('.tag')?.textContent?.trim()).toBe('THIS PC');
      expect(card('Example PC Maker').classList.contains('me')).toBe(true);
      const priv = card('Private MAC device');
      expect(priv.querySelector('.tag')?.textContent?.trim()).toBe('PRIVATE MAC');
      expect(priv.classList.contains('priv')).toBe(true);
    });

    it('never a NEW tag or the new style, even for a device Rust marked unknown', () => {
      const devices = makeOutsideDevices().map((d) => ({ ...d, known: false }));
      goOutside(devices);
      const { el, cards } = render();
      expect(el.querySelector('.tag.new')).toBeNull();
      expect(cards().some((c) => c.classList.contains('new'))).toBe(false);
      expect(cards().some((c) => c.dataset['wire'] === 'c-warn')).toBe(false);
      expect(cards().every((c) => !/new device/.test(c.getAttribute('aria-label') ?? ''))).toBe(true);
    });

    it('the legend has no New entry', () => {
      goOutside();
      const { el } = render();
      const items = Array.from(el.querySelectorAll('.legend span')).map((s) => s.textContent?.trim());
      expect(items).toEqual(['This PC', 'Private (randomized) MAC']);
      expect(el.querySelector('.legend .sw.new')).toBeNull();
    });

    it('without a device flagged as the router it behaves as the home tree', () => {
      goOutside(makeOutsideDevices().filter((d) => !d.isGateway));
      const { text } = render();
      expect(text('.node.router .n')).toBe('ROUTER NOT FOUND');
      expect(text('.node.router .d')).toBe('10.0.0.1');
    });

    it('back home the home router node and legend return', () => {
      goOutside();
      const { fixture, el, text } = render();
      network.place.set('home');
      setDevices(makeHomeDevices());
      fixture.detectChanges();
      expect(text('.node.router .n')).toBe('MAIN ROUTER');
      expect(el.querySelector('.node.router')?.classList.contains('plain')).toBe(false);
      expect(el.querySelectorAll('.legend span').length).toBe(3);
    });
  });

  describe('before the first snapshot', () => {
    it('shows the Internet node and a router placeholder, no device cards', () => {
      const { el, text } = render();
      expect(text('.inet')).toBe('INTERNET');
      expect(el.querySelector('.inet .g svg.i')).not.toBeNull();
      expect(text('.node.router')).toBe('Looking for the router…');
      expect(el.querySelector('.node.router')?.tagName).toBe('DIV');
      expect(el.querySelectorAll('.dev').length).toBe(0);
      expect(el.querySelector('.stale-note')).toBeNull();
    });
  });

  describe('with a snapshot', () => {
    beforeEach(() => setDevices(makeHomeDevices()));

    it('shows the router card: MAIN ROUTER, its label in <bdi>, IP in mono, live dot', () => {
      const { el } = render();
      const router = el.querySelector('.node.router') as HTMLElement;
      expect(router.tagName).toBe('BUTTON');
      expect(router.getAttribute('type')).toBe('button');
      expect(router.querySelector('.n')?.textContent?.trim()).toBe('MAIN ROUTER');
      expect(router.querySelector('.d bdi')?.textContent).toBe('Contoso Network Equipment Inc.');
      expect(router.querySelector('.mono')?.textContent?.trim()).toBe('192.168.50.1');
      const dot = router.querySelector('.dot.state') as HTMLElement;
      expect(dot).not.toBeNull();
      expect(dot.classList.contains('off')).toBe(false);
      expect(router.getAttribute('aria-pressed')).toBe('false');
      expect(router.getAttribute('aria-label')).toBe('Main router, Contoso Network Equipment Inc., 192.168.50.1');
    });

    it('keeps a named router\'s name as typed (not uppercased)', () => {
      setDevices(
        makeHomeDevices().map((d) => (d.isGateway ? { ...d, name: 'Main router upstairs' } : d)),
      );
      const { el } = render();
      expect(el.querySelector('.node.router .d bdi')?.textContent).toBe('Main router upstairs');
    });

    it('orders this PC first, then known devices by IP, then new devices', () => {
      const { labels } = render();
      expect(labels()).toEqual([
        'Office PC',
        'Wingtip Toys, Inc.',
        'טלוויזיה בסלון',
        'Kitchen Radio',
        'Private MAC device',
        'Tailspin Gadgets',
      ]);
    });

    it('does not draw the gateway as a device card', () => {
      const { cards } = render();
      expect(cards().some((c) => c.textContent?.includes('192.168.50.1 '))).toBe(false);
      expect(cards().map((c) => c.querySelector('.sub')?.textContent?.trim())).not.toContain('192.168.50.1');
    });

    it('marks new, this PC and private MAC cards with the mockup tags and classes', () => {
      const { card, cards } = render();
      const pc = card('Office PC');
      expect(pc.classList.contains('me')).toBe(true);
      expect(pc.querySelector('.tag.me')?.textContent?.trim()).toBe('THIS PC');

      const fresh = card('Tailspin Gadgets');
      expect(fresh.classList.contains('new')).toBe(true);
      expect(fresh.querySelector('.tag.new')?.textContent?.trim()).toBe('NEW');

      const priv = card('Private MAC device');
      expect(priv.classList.contains('priv')).toBe(true);
      expect(priv.querySelector('.tag.priv')?.textContent?.trim()).toBe('PRIVATE MAC');

      const plain = card('Kitchen Radio');
      expect(plain.querySelector('.tag')).toBeNull();
      expect(['new', 'me', 'priv'].some((c) => plain.classList.contains(c))).toBe(false);
      expect(cards().every((c) => c.querySelectorAll('.tag').length <= 1)).toBe(true);
    });

    it('puts every label in <bdi> with a full-text title, and the IP underneath', () => {
      const { cards, card } = render();
      for (const c of cards()) {
        const nm = c.querySelector('.nm') as HTMLElement;
        const bdi = nm.querySelector('bdi') as HTMLElement;
        expect(bdi).not.toBeNull();
        expect(nm.getAttribute('title')).toBe(bdi.textContent);
        expect(c.querySelector('.sub')?.textContent?.trim()).toMatch(/^192\.168\.50\.\d+$/);
        expect(c.querySelector('svg.i')).not.toBeNull();
        expect(c.getAttribute('type')).toBe('button');
      }
      expect(card('טלוויזיה בסלון').querySelector('.sub')?.textContent?.trim()).toBe('192.168.50.71');
    });

    it('draws an untyped device with the neutral box icon, never the "?" icon', () => {
      const { card } = render();
      const markup = card('Wingtip Toys, Inc.').querySelector('svg.i')?.innerHTML ?? '';
      expect(markup).toContain('M8 14h.01'); // the `box` icon's path
      expect(markup).not.toContain('M9.6 9.4'); // the `unknown` icon's path
    });

    it('gives each card an aria-label with label, IP and state', () => {
      const { card } = render();
      expect(card('Kitchen Radio').getAttribute('aria-label')).toBe('Kitchen Radio, 192.168.50.86');
      expect(card('Tailspin Gadgets').getAttribute('aria-label')).toBe(
        'Tailspin Gadgets, 192.168.50.47, new device',
      );
      expect(card('Office PC').getAttribute('aria-label')).toBe('Office PC, 192.168.50.23, this PC');
      expect(card('Private MAC device').getAttribute('aria-label')).toBe(
        'Private MAC device, 192.168.50.93, private MAC',
      );
    });

    it('shows the legend', () => {
      const { el } = render();
      const items = Array.from(el.querySelectorAll('.legend > span')).map((s) => s.textContent?.trim());
      expect(items).toEqual(['New, not trusted yet', 'This PC', 'Private (randomized) MAC']);
      expect(el.querySelectorAll('.legend .sw.new, .legend .sw.me, .legend .sw.priv').length).toBe(3);
    });

    it('draws no wires and throws nothing without layout (jsdom)', () => {
      const { el } = render();
      const svg = el.querySelector('svg.wires') as SVGElement;
      expect(svg).not.toBeNull();
      expect(svg.getAttribute('aria-hidden')).toBe('true');
      expect(svg.querySelectorAll('path').length).toBe(0);
    });
  });

  describe('tag precedence and labels', () => {
    it('NEW wins over THIS PC over PRIVATE MAC; the classes combine', () => {
      setDevices([
        makeDevice({ mac: 'AA:AA:AA:00:00:02', ip: '192.168.50.23', isThisPc: true, known: false, randomizedMac: true, name: 'Me' }),
        makeDevice({ mac: 'AA:AA:AA:00:00:03', ip: '192.168.50.4', isThisPc: true, randomizedMac: true, name: 'Me too' }),
      ]);
      const { card } = render();
      const both = card('Me');
      expect(both.querySelector('.tag')?.textContent?.trim()).toBe('NEW');
      expect(['new', 'me', 'priv'].every((c) => both.classList.contains(c))).toBe(true);
      expect(both.getAttribute('aria-label')).toBe('Me, 192.168.50.23, new device, this PC, private MAC');
      expect(card('Me too').querySelector('.tag')?.textContent?.trim()).toBe('THIS PC');
    });

    it('keeps a 32-character Hebrew name whole for the clamp, and falls back to the IP', () => {
      const hebrew = 'מכשיר עם שם ארוך מאוד בעברית כאן';
      expect(hebrew.length).toBe(32);
      setDevices([
        makeDevice({ mac: 'AA:AA:AA:00:00:02', ip: '192.168.50.20', name: hebrew }),
        makeDevice({ mac: 'AA:AA:AA:00:00:03', ip: '192.168.50.21', name: '', vendor: null }),
      ]);
      const { cards } = render();
      const [long, bare] = cards();
      expect(long.querySelector('.nm bdi')?.textContent).toBe(hebrew);
      expect(long.querySelector('.nm')?.getAttribute('title')).toBe(hebrew);
      expect(bare.querySelector('.nm bdi')?.textContent).toBe('192.168.50.21');
    });

    it('never shows a vendor for a private-MAC card', () => {
      setDevices([
        makeDevice({ mac: 'AA:AA:AA:00:00:06', ip: '192.168.50.93', randomizedMac: true, vendor: 'Wingtip Toys, Inc.' }),
      ]);
      const { el } = render();
      expect(el.querySelector('.dev .nm bdi')?.textContent).toBe('Private MAC device');
      expect(el.textContent).not.toContain('Wingtip');
    });
  });

  describe('rows', () => {
    it('puts 8 devices in one row', () => {
      setDevices(manyDevices(8));
      const { el } = render();
      const rows = el.querySelectorAll('.row.devices');
      expect(rows.length).toBe(1);
      expect(rows[0].querySelectorAll('.dev').length).toBe(8);
    });

    it('wraps 20 devices into rows of 8, 8 and 4 with the mockup gaps', () => {
      setDevices(manyDevices(20));
      const { el, labels } = render();
      const rows = Array.from(el.querySelectorAll('.row.devices'));
      expect(rows.map((r) => r.querySelectorAll('.dev').length)).toEqual([8, 8, 4]);
      expect(labels()[0]).toBe('Vendor 1');
      expect(labels()[19]).toBe('Vendor 20');
      // INTERNET, gap-s, router, gap-l, row, gap-s, row, gap-s, row
      const sequence = Array.from(el.querySelector('.topo')!.children)
        .filter((c) => !c.matches('svg, .legend, .stale-note'))
        .map((c) => (c.classList.contains('row') ? (c.classList.contains('devices') ? 'devices' : 'row') : c.className));
      expect(sequence).toEqual(['row', 'gap-s', 'row', 'gap-l', 'devices', 'gap-s', 'devices', 'gap-s', 'devices']);
    });
  });

  describe('no gateway device', () => {
    it('shows ROUTER NOT FOUND with the host gateway IP, not selectable; devices still hang below', () => {
      setDevices(makeHomeDevices().filter((d) => !d.isGateway));
      const { el, text, cards } = render();
      const router = el.querySelector('.node.router') as HTMLElement;
      expect(router.tagName).toBe('DIV');
      expect(text('.node.router .n')).toBe('ROUTER NOT FOUND');
      expect(text('.node.router .d')).toBe('192.168.50.1');
      expect(router.hasAttribute('aria-pressed')).toBe(false);
      expect(cards().length).toBe(6);
    });

    it('says Unknown when the host has no gateway either', () => {
      setDevices(makeHomeDevices().filter((d) => !d.isGateway), { gatewayIp: null });
      const { text } = render();
      expect(text('.node.router .d')).toBe('Unknown');
    });
  });

  describe('selection', () => {
    it('selects a card on click, shows the ring, and keeps it on a second click', () => {
      setDevices(makeHomeDevices());
      const { fixture, card } = render();
      const selection = TestBed.inject(SelectionService);

      card('Kitchen Radio').click();
      fixture.detectChanges();
      expect(selection.selectedMac()).toBe('AA:AA:AA:00:00:05');
      expect(card('Kitchen Radio').getAttribute('aria-pressed')).toBe('true');
      expect(card('Kitchen Radio').classList.contains('selected')).toBe(true);
      expect(card('Office PC').getAttribute('aria-pressed')).toBe('false');

      card('Kitchen Radio').click();
      fixture.detectChanges();
      expect(selection.selectedMac()).toBe('AA:AA:AA:00:00:05');

      card('Office PC').click();
      fixture.detectChanges();
      expect(card('Kitchen Radio').classList.contains('selected')).toBe(false);
      expect(card('Office PC').classList.contains('selected')).toBe(true);
    });

    it('selects the gateway from the router card', () => {
      setDevices(makeHomeDevices());
      const { fixture, el } = render();
      const router = el.querySelector('.node.router') as HTMLButtonElement;
      router.click();
      fixture.detectChanges();
      expect(TestBed.inject(SelectionService).selectedMac()).toBe('AA:AA:AA:00:00:01');
      expect(router.getAttribute('aria-pressed')).toBe('true');
      expect(router.classList.contains('selected')).toBe(true);
    });

    it('reflects a selection made elsewhere', () => {
      setDevices(makeHomeDevices());
      TestBed.inject(SelectionService).select('AA:AA:AA:00:00:08');
      const { card } = render();
      expect(card('Tailspin Gadgets').getAttribute('aria-pressed')).toBe('true');
    });
  });

  describe('disconnected', () => {
    it('with a stale snapshot: the last known devices, dimmed, with a note', () => {
      setDevices(makeHomeDevices());
      network.connected.set(false);
      const { el, text, cards } = render();
      expect(el.querySelector('.topo')?.classList.contains('stale')).toBe(true);
      expect(text('.stale-note')).toBe('Showing the last known devices');
      expect(cards().length).toBe(6);
      expect(el.querySelector('.node.router .dot.state')?.classList.contains('off')).toBe(true);
    });

    it('without a snapshot: only the placeholder', () => {
      network.connected.set(false);
      const { el, text } = render();
      expect(text('.node.router')).toBe('Looking for the router…');
      expect(el.querySelectorAll('.dev').length).toBe(0);
      expect(el.querySelector('.stale-note')).toBeNull();
      expect(el.querySelector('.topo')?.classList.contains('stale')).toBe(false);
    });
  });

  describe('resize observer', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('observes the panel and disconnects on destroy', async () => {
      const observed: Element[] = [];
      const disconnect = vi.fn();
      class FakeResizeObserver {
        observe(el: Element) {
          observed.push(el);
        }
        disconnect = disconnect;
        unobserve() {}
      }
      vi.stubGlobal('ResizeObserver', FakeResizeObserver);
      setDevices(makeHomeDevices());
      const { fixture, el } = render();
      await fixture.whenStable();
      expect(observed).toEqual([el.querySelector('.topo')]);
      expect(disconnect).not.toHaveBeenCalled();
      fixture.destroy();
      expect(disconnect).toHaveBeenCalledTimes(1);
    });
  });

  describe('wires with layout', () => {
    /** Fake layout: the panel at (0,0); Internet, router and cards at fixed boxes. */
    function fakeLayout() {
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
        const box = (left: number, top: number, width: number, height: number) =>
          ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
        if (this.classList.contains('topo')) return box(0, 0, 1200, 400);
        if (this.classList.contains('inet')) return box(550, 16, 100, 34);
        if (this.classList.contains('router')) return box(450, 78, 300, 70);
        if (this.classList.contains('dev')) {
          const host = this.closest('app-device-card')!;
          const i = Array.from(host.parentElement!.children).indexOf(host);
          return box(20 + i * 138, 212, 128, 90);
        }
        return box(0, 0, 0, 0);
      });
    }

    it('draws Internet→router (root) and router→each card with the mockup classes', async () => {
      fakeLayout();
      setDevices(makeHomeDevices());
      const { fixture, el } = render();
      await fixture.whenStable();
      fixture.detectChanges();
      const paths = Array.from(el.querySelectorAll('svg.wires path'));
      expect(paths.length).toBe(7);
      expect(paths[0].getAttribute('class')).toBe('root');
      expect(paths[0].getAttribute('d')).toBe('M600 50 C600 64 600 64 600 78');
      // cards in order: Office PC (me), Wingtip, TV, Radio, Private, Tailspin (new)
      expect(paths.slice(1).map((p) => p.getAttribute('class') ?? '')).toEqual([
        'c-accent',
        '',
        '',
        '',
        '',
        'c-warn',
      ]);
      expect(paths[1].getAttribute('d')).toBe('M600 148 C600 180 84 180 84 212');
    });

    it('still wires every card to the "router not found" card when there is no gateway device', async () => {
      fakeLayout();
      setDevices(makeHomeDevices().filter((d) => !d.isGateway));
      const { fixture, el } = render();
      await fixture.whenStable();
      fixture.detectChanges();
      // devices still hang from the "router not found" card
      expect(el.querySelectorAll('svg.wires path').length).toBe(7);
    });
  });

  describe('two networks', () => {
    const MESH = 'M5.8 5.8a8.8'; // the `mesh` icon's path
    const WIFI = 'M3 9.5a13'; // the `wifi` icon's path
    const LAN = 'M6 16v-4h12v4'; // the `lan` icon's path

    function setTwo(over: Partial<Snapshot> = {}) {
      network.place.set('home');
      network.snapshot.set(makeTwoNetworkSnapshot({ takenAt: T0, ...over }));
      network.lastUpdated.set(T0);
    }

    /** The ISP router plus `n` upstream devices (no maker in common with the ISP router). */
    function upstreamOf(n: number): Device[] {
      const devices = Array.from({ length: n }, (_, i) =>
        makeDevice({
          mac: `CA:FE:00:00:02:${(i + 16).toString(16).toUpperCase()}`,
          ip: `192.168.1.${i + 140}`,
          vendor: `Upstream ${i + 1}`,
          network: 1,
        }),
      );
      return [
        makeDevice({ mac: 'CA:FE:00:00:01:01', ip: '192.168.1.1', vendor: ISP_MAKER, network: 1, isUpstreamRouter: true }),
        ...devices,
      ];
    }

    const homeWith = (upstream: Device[]) => [...makeHomeDevices(), ...upstream];
    const cardAt = (el: HTMLElement, ip: string) =>
      Array.from(el.querySelectorAll<HTMLElement>('.dev')).find((c) => c.querySelector('.sub')?.textContent?.trim() === ip)!;

    it('draws the violet ISP ROUTER node with its maker, IP and live dot, selectable', () => {
      setTwo();
      const { fixture, el, text } = render();
      const node = el.querySelector('.node.isp') as HTMLButtonElement;
      expect(node.tagName).toBe('BUTTON');
      expect(node.classList.contains('ghost')).toBe(false);
      expect(node.classList.contains('router')).toBe(false);
      expect(text('.node.isp .n')).toBe('ISP ROUTER');
      expect(node.querySelector('.d bdi')?.textContent).toBe(ISP_MAKER);
      expect(text('.node.isp .mono')).toBe('192.168.1.1');
      expect(node.querySelector('.dot.state')).not.toBeNull();
      expect(node.getAttribute('aria-label')).toBe(`ISP router, ${ISP_MAKER}, 192.168.1.1`);
      node.click();
      fixture.detectChanges();
      expect(TestBed.inject(SelectionService).selectedMac()).toBe('CA:FE:00:00:01:01');
      expect(node.getAttribute('aria-pressed')).toBe('true');
      expect(node.classList.contains('selected')).toBe(true);
    });

    it("puts the violet side chip next to the node: the subnet seen over this PC's Wi-Fi", () => {
      setTwo();
      const { el, text } = render();
      const chip = el.querySelector('.isp-anchor .side-chip') as HTMLElement;
      expect(chip.classList.contains('chip')).toBe(true);
      expect(chip.classList.contains('isp')).toBe(true);
      expect(text('.side-chip')).toBe("192.168.1.x · seen over this PC's Wi-Fi");
      expect(chip.querySelector('svg.i')?.innerHTML).toContain(WIFI);
    });

    it('says cable, or another adapter, by how the PC reaches the ISP network', () => {
      setTwo({ networks: [makePrimaryNetwork(), makeUpstreamNetwork({ via: 'cable' })] });
      const a = render();
      expect(a.text('.side-chip')).toBe("192.168.1.x · seen over this PC's cable");
      expect(a.el.querySelector('.side-chip svg.i')?.innerHTML).toContain(LAN);

      setTwo({ networks: [makePrimaryNetwork(), makeUpstreamNetwork({ via: 'other', subnet: '10.1.0.0/16' })] });
      a.fixture.detectChanges();
      expect(a.text('.side-chip')).toBe('10.1.0.0/16 · seen over another adapter of this PC');
      expect(a.el.querySelector('.side-chip svg.i')?.innerHTML).toContain(LAN);
    });

    it('shows the main router with its upstream address in the dim colour', () => {
      setTwo();
      const { el, text } = render();
      expect(el.querySelectorAll('.node.router').length).toBe(1);
      expect(text('.node.router .n')).toBe('MAIN ROUTER');
      expect(text('.node.router .mono')).toBe('192.168.50.1 · 192.168.1.20 upstream');
      expect(text('.node.router .mono .up')).toBe('· 192.168.1.20 upstream');
    });

    it('without an upstream address the main router line is as today', () => {
      setTwo({ devices: makeTwoNetworkSnapshot().devices.map((d) => ({ ...d, upstreamIp: null })) });
      const { el, text } = render();
      expect(text('.node.router .mono')).toBe('192.168.50.1');
      expect(el.querySelector('.node.router .up')).toBeNull();
    });

    it('flanks the main router with the upstream devices in violet; the home devices hang below', () => {
      setTwo();
      const { el, labels, card } = render();
      const tier = el.querySelector('.tier.flank') as HTMLElement;
      const parts = Array.from(tier.children).map((c) =>
        c.matches('app-device-card') ? (c.querySelector('.sub')?.textContent?.trim() ?? '') : c.matches('.node.router') ? 'router' : '?',
      );
      // upstream devices by IP: .7 and .21 left, .44 right; the ISP router is the node above
      expect(parts).toEqual(['192.168.1.7', '192.168.1.21', 'router', '192.168.1.44']);
      expect(Array.from(tier.querySelectorAll('.dev')).every((c) => c.classList.contains('ispdev'))).toBe(true);
      expect(el.querySelector('.row.devices .dev.ispdev')).toBeNull();
      expect(card('Office PC').classList.contains('ispdev')).toBe(false);
      // one device, one card: the main router and the ISP router are nodes, this PC is one card
      expect(labels().filter((l) => l === 'Office PC')).toHaveLength(1);
      expect(labels()).toHaveLength(6 + 3);
      expect(el.querySelectorAll('.node.isp').length).toBe(1);
      expect(card('Acme Devices').getAttribute('aria-label')).toBe("Acme Devices, 192.168.1.21, on the ISP router's network");
    });

    it.each([
      [1, 1, 0],
      [2, 1, 1],
      [3, 2, 1],
      [4, 2, 2],
    ])('with %i upstream devices: %i left and %i right of the main router', (n, left, right) => {
      setTwo({ devices: homeWith(upstreamOf(n)) });
      const { el } = render();
      const kids = Array.from((el.querySelector('.tier.flank') as HTMLElement).children);
      const at = kids.findIndex((c) => c.matches('.node.router'));
      expect(at).toBe(left);
      expect(kids.length - at - 1).toBe(right);
      expect(el.querySelector('.isp-row')).toBeNull();
    });

    it('with more than four upstream devices they form their own wrapped row above the main router', () => {
      setTwo({ devices: homeWith(upstreamOf(5)) });
      const { el } = render();
      expect(el.querySelector('.tier.flank')).toBeNull();
      const row = el.querySelector('.row.devices.isp-row') as HTMLElement;
      expect(row.querySelectorAll('.dev.ispdev').length).toBe(5);
      const sequence = Array.from(el.querySelector('.topo')!.children)
        .filter((c) => !c.matches('svg, .legend, .stale-note'))
        .map((c) => (c.matches('.isp-row') ? 'isp-row' : c.matches('.row.devices') ? 'devices' : c.className));
      expect(sequence).toEqual(['row', 'gap-s', 'tier', 'gap-l', 'isp-row', 'gap-l', 'tier', 'gap-l', 'devices']);
      expect(el.querySelector('.tier .node.router')).not.toBeNull();
    });

    it('adds the ISP network entry to the legend', () => {
      setTwo();
      const { el } = render();
      const items = Array.from(el.querySelectorAll('.legend > span')).map((s) => s.textContent?.trim());
      expect(items).toEqual(['New, not trusted yet', 'This PC', 'Private (randomized) MAC', "On the ISP router's network"]);
      expect(el.querySelector('.legend .sw.isp')).not.toBeNull();
    });

    it('the ISP router missing from the devices: the node from the network entry, not selectable', () => {
      setTwo({ devices: makeTwoNetworkSnapshot().devices.filter((d) => !d.isUpstreamRouter) });
      const { el, text } = render();
      const node = el.querySelector('.node.isp') as HTMLElement;
      expect(node.tagName).toBe('DIV');
      expect(node.hasAttribute('aria-pressed')).toBe(false);
      expect(text('.node.isp .d')).toBe(ISP_MAKER);
      expect(text('.node.isp .mono')).toBe('192.168.1.1');
      expect(node.querySelector('.dot.state')).not.toBeNull();
    });

    it('the ISP router maker: a name first; never a private-MAC label; no line when unknown', () => {
      const devices = makeTwoNetworkSnapshot().devices;
      const withRouter = (over: Partial<Device>) => devices.map((d) => (d.isUpstreamRouter ? { ...d, ...over } : d));
      setTwo({ devices: withRouter({ name: 'Fibre box' }) });
      const a = render();
      expect(a.text('.node.isp .d')).toBe('Fibre box');

      setTwo({
        devices: withRouter({ vendor: null, randomizedMac: true }),
        networks: [makePrimaryNetwork(), makeUpstreamNetwork({ gatewayVendor: null })],
      });
      a.fixture.detectChanges();
      expect(a.el.querySelector('.node.isp .d')).toBeNull();
      expect(a.text('.node.isp .mono')).toBe('192.168.1.1');
    });

    it('stale: the ISP router dot is off too', () => {
      setTwo();
      network.connected.set(false);
      const { el } = render();
      expect(el.querySelector('.node.isp .dot.state')?.classList.contains('off')).toBe(true);
    });

    it('keeps a long Hebrew name and an empty name inside the upstream cards', () => {
      const hebrew = 'מכשיר עם שם ארוך מאוד בעברית כאן';
      const devices = homeWith(upstreamOf(2)).map((d) =>
        d.ip === '192.168.1.140' ? { ...d, name: hebrew } : d.ip === '192.168.1.141' ? { ...d, name: '', vendor: null } : d,
      );
      setTwo({ devices });
      const { el } = render();
      expect(cardAt(el, '192.168.1.140').querySelector('.nm bdi')?.textContent).toBe(hebrew);
      expect(cardAt(el, '192.168.1.141').querySelector('.nm bdi')?.textContent).toBe('192.168.1.141');
    });

    describe('the EXTENDER? guess', () => {
      const GUESS_IP = '192.168.1.7';

      it('a device with the ISP router maker and no type: violet EXTENDER? tag and the mesh icon', () => {
        setTwo();
        const { el } = render();
        const c = cardAt(el, GUESS_IP);
        expect(c.querySelector('.tag.guess')?.textContent?.trim()).toBe('EXTENDER?');
        expect(c.querySelector('svg.i')?.innerHTML).toContain(MESH);
        expect(c.getAttribute('aria-label')).toBe(
          `${ISP_MAKER}, ${GUESS_IP}, on the ISP router's network, likely range extender`,
        );
        const other = cardAt(el, '192.168.1.21');
        expect(other.querySelector('.tag')).toBeNull();
        expect(other.querySelector('svg.i')?.innerHTML).not.toContain(MESH);
      });

      it('disappears once the owner sets a device type', () => {
        setTwo();
        const { fixture, el } = render();
        expect(cardAt(el, GUESS_IP).querySelector('.tag.guess')).not.toBeNull();
        setTwo({
          devices: makeTwoNetworkSnapshot().devices.map((d) => (d.ip === GUESS_IP ? { ...d, deviceType: 'tv' as const } : d)),
        });
        fixture.detectChanges();
        expect(cardAt(el, GUESS_IP).querySelector('.tag')).toBeNull();
        expect(cardAt(el, GUESS_IP).querySelector('svg.i')?.innerHTML).not.toContain(MESH);
      });

      it('a type set to extender keeps the mesh icon but no guess tag', () => {
        setTwo({
          devices: makeTwoNetworkSnapshot().devices.map((d) => (d.ip === GUESS_IP ? { ...d, deviceType: 'extender' as const } : d)),
        });
        const { el } = render();
        expect(cardAt(el, GUESS_IP).querySelector('.tag')).toBeNull();
        expect(cardAt(el, GUESS_IP).querySelector('svg.i')?.innerHTML).toContain(MESH);
      });

      it('a new guessed device keeps its NEW tag and amber style; the icon still says mesh', () => {
        setTwo({ devices: makeTwoNetworkSnapshot().devices.map((d) => (d.ip === GUESS_IP ? { ...d, known: false } : d)) });
        const { el } = render();
        const c = cardAt(el, GUESS_IP);
        expect(c.querySelector('.tag')?.textContent?.trim()).toBe('NEW');
        expect(c.classList.contains('new')).toBe(true);
        expect(c.classList.contains('ispdev')).toBe(true);
        expect(c.querySelector('svg.i')?.innerHTML).toContain(MESH);
      });

      it('a new guessed device shows NEW where it always is and EXTENDER? at the other top corner', () => {
        setTwo({ devices: makeTwoNetworkSnapshot().devices.map((d) => (d.ip === GUESS_IP ? { ...d, known: false } : d)) });
        const { el } = render();
        const tags = Array.from(cardAt(el, GUESS_IP).querySelectorAll('.tag'));
        expect(tags.map((t) => t.textContent?.trim())).toEqual(['NEW', 'EXTENDER?']);
        expect([...tags[0].classList].sort()).toEqual(['new', 'tag']);
        expect([...tags[1].classList].sort()).toEqual(['guess', 'start', 'tag']);
      });

      it('one tag for every other combination: a known guess, a new non-guess', () => {
        setTwo({ devices: makeTwoNetworkSnapshot().devices.map((d) => (d.ip === '192.168.1.21' ? { ...d, known: false } : d)) });
        const { el } = render();
        const guess = Array.from(cardAt(el, GUESS_IP).querySelectorAll('.tag'));
        expect(guess.map((t) => [...t.classList].sort().join(' '))).toEqual(['guess tag']);
        const fresh = Array.from(cardAt(el, '192.168.1.21').querySelectorAll('.tag'));
        expect(fresh.map((t) => [...t.classList].sort().join(' '))).toEqual(['new tag']);
        expect(el.querySelector('.tag.start')).toBeNull();
      });

      it('the single-network, dashed and Outside screens never show a second tag', () => {
        const newIspMaker = makeDevice({ mac: 'AA:AA:AA:00:00:0E', ip: '192.168.50.58', vendor: ISP_MAKER, known: false });
        for (const snap of [
          makeSnapshot({ devices: [...makeHomeDevices(), newIspMaker] }),
          makeDashedSnapshot({ devices: [...makeHomeDevices(), newIspMaker] }),
          makeOutsideSnapshot({ devices: [...makeOutsideDevices(), { ...newIspMaker, ip: '10.0.0.68' }] }),
        ]) {
          network.place.set(snap.place);
          network.snapshot.set(snap);
          const { el } = render();
          expect(el.querySelector('.tag.start')).toBeNull();
          expect(Array.from(el.querySelectorAll('.dev')).every((c) => c.querySelectorAll('.tag').length <= 1)).toBe(true);
        }
      });
    });

    describe('wires with layout', () => {
      type Boxer = (this: Element) => DOMRect | null;
      const box = (left: number, top: number, width: number, height: number) =>
        ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;

      function fakeLayout(override: Boxer = () => null) {
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
          const own = override.call(this);
          if (own) return own;
          if (this.classList.contains('topo')) return box(0, 0, 1200, 600);
          if (this.classList.contains('inet')) return box(550, 16, 100, 34);
          if (this.classList.contains('isp-anchor')) return box(450, 78, 300, 70);
          if (this.classList.contains('side-chip')) return box(762, 100, 250, 20);
          if (this.classList.contains('isp')) return box(450, 78, 300, 70);
          if (this.classList.contains('router')) return box(450, 212, 300, 70);
          if (this.classList.contains('dev')) {
            const host = this.closest('app-device-card')!;
            const i = Array.from(host.parentElement!.children).indexOf(host);
            return box(20 + i * 138, this.classList.contains('ispdev') ? 202 : 346, 128, 90);
          }
          return box(0, 0, 0, 0);
        });
      }

      it('violet Internet → ISP router and ISP router → its devices, root ISP → main router, the rest below', async () => {
        fakeLayout();
        setTwo();
        const { fixture, el } = render();
        await fixture.whenStable();
        fixture.detectChanges();
        const paths = Array.from(el.querySelectorAll('svg.wires path'));
        expect(paths.map((p) => p.getAttribute('class') ?? '')).toEqual([
          'c-isp',
          'c-isp',
          'c-isp',
          'c-isp',
          'root',
          'c-accent',
          '',
          '',
          '',
          '',
          'c-warn',
        ]);
        expect(paths[0].getAttribute('d')).toBe('M600 50 C600 64 600 64 600 78');
        expect(paths[4].getAttribute('d')).toBe('M600 148 C600 180 600 180 600 212');
        expect(el.querySelector('.isp-anchor')?.classList.contains('chip-below')).toBe(false);
      });

      it('drops the side chip below the node when it does not fit beside it', async () => {
        fakeLayout(function (this: Element) {
          return this.classList.contains('side-chip') ? box(762, 100, 600, 20) : null;
        });
        setTwo();
        const { fixture, el } = render();
        await fixture.whenStable();
        fixture.detectChanges();
        expect(el.querySelector('.isp-anchor')?.classList.contains('chip-below')).toBe(true);
      });
    });
  });

  describe('the dashed ISP router (its network not scanned)', () => {
    function setDashed() {
      network.place.set('home');
      network.snapshot.set(makeDashedSnapshot({ takenAt: T0 }));
      network.lastUpdated.set(T0);
    }

    it('draws the dashed ISP ROUTER node with the IP only, no maker, no dot, and the hint', () => {
      setDashed();
      const { el, text } = render();
      const node = el.querySelector('.node.isp') as HTMLElement;
      expect(node.classList.contains('ghost')).toBe(true);
      expect(node.tagName).toBe('DIV');
      expect(text('.node.isp .n')).toBe('ISP ROUTER');
      expect(text('.node.isp .mono')).toBe('192.168.1.1');
      expect(node.querySelector('.d')).toBeNull();
      expect(node.querySelector('.dot')).toBeNull();
      expect(el.querySelector('.side-chip')).toBeNull();
      expect(text('.hint')).toBe(
        "The devices of this network are not visible from here. Connect this PC's Wi-Fi to it to see them.",
      );
    });

    it('then the main router and its devices as today; legend unchanged', () => {
      setDashed();
      const { el, text, labels } = render();
      expect(text('.node.router .mono')).toBe('192.168.50.1');
      expect(labels()).toEqual(['Office PC', 'Wingtip Toys, Inc.', 'טלוויזיה בסלון', 'Kitchen Radio', 'Private MAC device', 'Tailspin Gadgets']);
      expect(el.querySelector('.ispdev')).toBeNull();
      const items = Array.from(el.querySelectorAll('.legend > span')).map((s) => s.textContent?.trim());
      expect(items).toEqual(['New, not trusted yet', 'This PC', 'Private (randomized) MAC']);
      const sequence = Array.from(el.querySelector('.topo')!.children)
        .filter((c) => !c.matches('svg, .legend, .stale-note'))
        .map((c) => (c.matches('.row.devices') ? 'devices' : c.className));
      expect(sequence).toEqual(['row', 'gap-s', 'tier', 'row hint', 'gap-m', 'tier', 'gap-l', 'devices']);
    });

    it('wires: violet Internet → ISP node, root ISP node → main router, main router → cards', async () => {
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
        const box = (left: number, top: number, width: number, height: number) =>
          ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
        if (this.classList.contains('topo')) return box(0, 0, 1200, 600);
        if (this.classList.contains('inet')) return box(550, 16, 100, 34);
        if (this.classList.contains('isp-anchor')) return box(450, 78, 300, 70);
        if (this.classList.contains('router')) return box(450, 250, 300, 70);
        if (this.classList.contains('dev')) return box(20, 400, 128, 90);
        return box(0, 0, 0, 0);
      });
      setDashed();
      const { fixture, el } = render();
      await fixture.whenStable();
      fixture.detectChanges();
      const classes = Array.from(el.querySelectorAll('svg.wires path')).map((p) => p.getAttribute('class') ?? '');
      expect(classes).toEqual(['c-isp', 'root', 'c-accent', '', '', '', '', 'c-warn']);
    });
  });

  describe('one network and Outside stay as they were', () => {
    const absent = (el: HTMLElement) => {
      expect(el.querySelector('.node.isp')).toBeNull();
      expect(el.querySelector('.side-chip')).toBeNull();
      expect(el.querySelector('.hint')).toBeNull();
      expect(el.querySelector('.tier')).toBeNull();
      expect(el.querySelector('.ispdev')).toBeNull();
      expect(el.querySelector('.tag.guess')).toBeNull();
      expect(el.querySelector('.legend .sw.isp')).toBeNull();
      expect(el.querySelector('.node.router .up')).toBeNull();
    };

    it('one network: none of the two-network elements', () => {
      setDevices(makeHomeDevices());
      const { el } = render();
      absent(el);
    });

    it('Outside: none of them either, even if the snapshot named an upstream network or router', () => {
      network.place.set('outside');
      const base = makeOutsideSnapshot({ takenAt: T0 });
      network.snapshot.set({
        ...base,
        networks: [...base.networks, makeUpstreamNetwork()],
        upstream: { ip: '10.0.0.254' },
        devices: [...base.devices, makeDevice({ mac: 'CA:FE:00:00:01:07', ip: '192.168.1.7', vendor: ISP_MAKER, network: 1 })],
      });
      const { el, cards } = render();
      absent(el);
      expect(el.querySelector('.node.router.plain')).not.toBeNull();
      expect(cards()).toHaveLength(7);
    });
  });

  describe('fix round 1', () => {
    function setTwoDevices(devices: Device[]) {
      network.place.set('home');
      network.snapshot.set(makeTwoNetworkSnapshot({ takenAt: T0, devices }));
      network.lastUpdated.set(T0);
    }

    function upstream(n: number): Device[] {
      return [
        makeDevice({ mac: 'CA:FE:00:00:01:01', ip: '192.168.1.1', vendor: ISP_MAKER, network: 1, isUpstreamRouter: true }),
        ...Array.from({ length: n }, (_, i) =>
          makeDevice({
            mac: `CA:FE:00:00:03:${(i + 16).toString(16).toUpperCase()}`,
            ip: `192.168.1.${i + 170}`,
            vendor: `Upstream ${i + 1}`,
            network: 1,
          }),
        ),
      ];
    }

    /** The rules of a component's compiled styles: selector list (scoping attributes removed) → body. */
    function rules(component: unknown): Map<string, string> {
      const css = (component as { ɵcmp: { styles: string[] } }).ɵcmp.styles.join('\n');
      const map = new Map<string, string>();
      for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const selector = m[1].replace(/\[_ng(content|host)-%COMP%\]/g, '').replace(/\s+/g, ' ').trim();
        map.set(selector, m[2].replace(/%NS%/g, '').replace(/\s+/g, ' ').trim());
      }
      return map;
    }

    it('the selected main router keeps its own ring rule (box-shadow), separate from the focus outline', () => {
      const topo = rules(TopologyComponent);
      expect(topo.get('.node.router.selected')).toBe(
        'box-shadow: 0 0 0 2px var(--bg), 0 0 0 4px var(--accent), 0 0 22px rgba(56, 189, 248, 0.3);',
      );
      expect(topo.get('.node:focus-visible')).toBe('outline: 2px solid var(--accent); outline-offset: 3px;');
      // no rule groups the selected router with anything else
      for (const selector of topo.keys()) {
        if (selector.includes('.node.router.selected')) expect(selector).toBe('.node.router.selected');
      }
    });

    it('the selected ISP router gets the same ring', () => {
      expect(rules(IspRouterComponent).get('.node.selected')).toBe(rules(TopologyComponent).get('.node.router.selected'));
    });

    it('a selected main router and ISP router carry the selected class in every view', () => {
      for (const set of [
        () => setDevices(makeHomeDevices()),
        () => {
          network.place.set('outside');
          network.snapshot.set(makeOutsideSnapshot({ takenAt: T0 }));
        },
        () => setTwoDevices(makeTwoNetworkSnapshot().devices),
      ]) {
        set();
        const { fixture, el } = render();
        (el.querySelector('.node.router') as HTMLButtonElement).click();
        fixture.detectChanges();
        expect(el.querySelector('.node.router.selected')).not.toBeNull();
        fixture.destroy();
      }
    });

    it.each([
      [5, 3, 2],
      [6, 3, 3],
      [9, 5, 4],
    ])('%i upstream devices: %i in the left half and %i in the right half of their row', (n, left, right) => {
      setTwoDevices([...makeHomeDevices(), ...upstream(n)]);
      const { el } = render();
      const row = el.querySelector('.row.devices.isp-row') as HTMLElement;
      expect(row.querySelectorAll('.isp-half.left .dev.ispdev').length).toBe(left);
      expect(row.querySelectorAll('.isp-half.right .dev.ispdev').length).toBe(right);
      const ips = Array.from(row.querySelectorAll('.dev .sub')).map((s) => s.textContent?.trim());
      expect(ips).toEqual(Array.from({ length: n }, (_, i) => `192.168.1.${i + 170}`));
    });

    it('the ISP router flagged on another network is not taken as this network\'s router', () => {
      const devices = makeTwoNetworkSnapshot().devices.map((d) => (d.isUpstreamRouter ? { ...d, network: 0 } : d));
      setTwoDevices(devices);
      const { el } = render();
      const node = el.querySelector('.node.isp') as HTMLElement;
      expect(node.tagName).toBe('DIV');
      expect(node.querySelector('.mono')?.textContent?.trim()).toBe('192.168.1.1');
    });

    describe('wires by number of upstream devices (fake layout)', () => {
      const PANEL = 1200;
      const CENTRE = PANEL / 2;
      const GAP = 48;
      const box = (left: number, top: number, width: number, height: number) =>
        ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;

      /** Lays out like the CSS: the halves end / start 24 px either side of the centre line. */
      function fakeLayout() {
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
          if (this.classList.contains('topo')) return box(0, 0, PANEL, 800);
          if (this.classList.contains('inet')) return box(CENTRE - 50, 16, 100, 34);
          if (this.classList.contains('isp-anchor')) return box(CENTRE - 150, 78, 300, 70);
          if (this.classList.contains('side-chip')) return box(CENTRE + 162, 100, 250, 20);
          if (this.classList.contains('isp')) return box(CENTRE - 150, 78, 300, 70);
          if (this.classList.contains('router')) return box(CENTRE - 150, 360, 300, 70);
          if (this.classList.contains('dev')) {
            const host = this.closest('app-device-card')!;
            const siblings = Array.from(host.parentElement!.children);
            const i = siblings.indexOf(host);
            const half = host.parentElement!;
            if (half.classList.contains('left')) {
              const fromEnd = siblings.length - 1 - i;
              return box(CENTRE - GAP / 2 - 128 - fromEnd * 138, 212, 128, 90);
            }
            if (half.classList.contains('right')) return box(CENTRE + GAP / 2 + i * 138, 212, 128, 90);
            return box(20 + i * 138, this.classList.contains('ispdev') ? 212 : 500, 128, 90);
          }
          return box(0, 0, 0, 0);
        });
      }

      async function wiresFor(n: number) {
        fakeLayout();
        setTwoDevices([...makeHomeDevices(), ...upstream(n)]);
        const r = render();
        await r.fixture.whenStable();
        r.fixture.detectChanges();
        const paths = Array.from(r.el.querySelectorAll('svg.wires path'));
        return { ...r, paths, classes: paths.map((p) => p.getAttribute('class') ?? '') };
      }

      it.each([0, 4, 5])('%i upstream devices: one violet wire to the ISP router, one per device, one root wire', async (n) => {
        const { classes } = await wiresFor(n);
        expect(classes.filter((c) => c === 'c-isp')).toHaveLength(1 + n);
        expect(classes.filter((c) => c === 'root')).toHaveLength(1);
        expect(classes.indexOf('root')).toBe(1 + n);
        expect(classes).toHaveLength(1 + n + 1 + 6);
      });

      it('5 upstream devices: the root wire runs strictly between the two halves', async () => {
        const { paths, el } = await wiresFor(5);
        const root = paths.find((p) => p.getAttribute('class') === 'root')!;
        const xs = (root.getAttribute('d') ?? '').match(/-?\d+(\.\d+)?/g)!.map(Number);
        const leftEdge = Math.max(
          ...Array.from(el.querySelectorAll('.isp-half.left .dev')).map((d) => d.getBoundingClientRect().right),
        );
        const rightEdge = Math.min(
          ...Array.from(el.querySelectorAll('.isp-half.right .dev')).map((d) => d.getBoundingClientRect().left),
        );
        // every x of the path (M x1 y1 C x1 m x2 m x2 y2)
        for (const x of [xs[0], xs[2], xs[4], xs[6]]) {
          expect(x).toBeGreaterThan(leftEdge);
          expect(x).toBeLessThan(rightEdge);
        }
      });
    });
  });
});
