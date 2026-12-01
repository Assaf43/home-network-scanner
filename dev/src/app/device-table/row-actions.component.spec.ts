import { ComponentFixture, TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Device, PingResult } from '../core/models';
import { NetworkService } from '../core/network.service';
import { makeDevice, makeFakeNetwork } from '../testing-fixtures';
import { RowActionsComponent } from './row-actions.component';

const MAC = 'AA:BB:CC:DD:EE:07';

describe('RowActionsComponent', () => {
  let network: ReturnType<typeof makeFakeNetwork>;
  let fixture: ComponentFixture<RowActionsComponent>;
  let el: HTMLElement;
  let toggles: number;
  let closes: number;

  beforeEach(() => {
    vi.useFakeTimers();
    network = makeFakeNetwork();
    TestBed.configureTestingModule({ providers: [{ provide: NetworkService, useValue: network }] });
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  function render(
    device: Device,
    opts: { offline?: boolean; editOpen?: boolean; away?: boolean; outside?: boolean; allowWake?: boolean } = {},
  ) {
    fixture = TestBed.createComponent(RowActionsComponent);
    toggles = 0;
    closes = 0;
    fixture.componentInstance.editToggle.subscribe(() => toggles++);
    fixture.componentInstance.editClosed.subscribe(() => closes++);
    fixture.componentRef.setInput('device', device);
    fixture.componentRef.setInput('offline', opts.offline ?? false);
    fixture.componentRef.setInput('editOpen', opts.editOpen ?? false);
    fixture.componentRef.setInput('away', opts.away ?? false);
    if (opts.outside !== undefined) fixture.componentRef.setInput('outside', opts.outside);
    if (opts.allowWake !== undefined) fixture.componentRef.setInput('allowWake', opts.allowWake);
    document.body.appendChild(fixture.nativeElement);
    fixture.detectChanges();
    el = fixture.nativeElement as HTMLElement;
  }

  const buttons = () => Array.from(el.querySelectorAll<HTMLButtonElement>('.acts > button, .acts .edit-wrap > button'));
  const texts = () => buttons().map((b) => b.textContent?.trim());
  const btn = (text: string) => buttons().find((b) => b.textContent?.trim() === text) as HTMLButtonElement;
  const status = () => el.querySelector('[role="status"]')?.textContent?.replace(/\s+/g, ' ').trim();
  async function flush() {
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();
  }
  async function tick(ms: number) {
    await vi.advanceTimersByTimeAsync(ms);
    fixture.detectChanges();
  }
  async function click(text: string) {
    btn(text).click();
    await flush();
  }

  describe('which buttons exist', () => {
    it('a trusted device: Edit Name, Ping, Wake-on-LAN', () => {
      render(makeDevice({ mac: MAC }));
      expect(texts()).toEqual(['Edit Name', 'Ping', 'Wake-on-LAN']);
    });

    it('a new device also has Trust, first', () => {
      render(makeDevice({ mac: MAC, known: false }));
      expect(texts()).toEqual(['Trust', 'Edit Name', 'Ping', 'Wake-on-LAN']);
      expect(btn('Trust').classList.contains('trust')).toBe(true);
    });

    it('the ISP (upstream) router has no Wake-on-LAN, like the main router; a new one can be trusted', () => {
      render(makeDevice({ mac: MAC, isUpstreamRouter: true, network: 1 }));
      expect(texts()).toEqual(['Edit Name', 'Ping']);
      render(makeDevice({ mac: MAC, isUpstreamRouter: true, network: 1, known: false }));
      expect(texts()).toEqual(['Trust', 'Edit Name', 'Ping']);
    });

    it('allowWake false (the EXTENDER? guess) drops only Wake-on-LAN', () => {
      render(makeDevice({ mac: MAC, network: 1, known: false }), { allowWake: false });
      expect(texts()).toEqual(['Trust', 'Edit Name', 'Ping']);
    });

    it('a device of the ISP network keeps every action', () => {
      render(makeDevice({ mac: MAC, network: 1, known: false }));
      expect(texts()).toEqual(['Trust', 'Edit Name', 'Ping', 'Wake-on-LAN']);
    });

    it('the router and this PC have no Wake-on-LAN', () => {
      render(makeDevice({ mac: MAC, isGateway: true }));
      expect(texts()).toEqual(['Edit Name', 'Ping']);
      render(makeDevice({ mac: MAC, isThisPc: true }));
      expect(texts()).toEqual(['Edit Name', 'Ping']);
    });

    it('has a status region that is empty at rest', () => {
      render(makeDevice({ mac: MAC }));
      expect(status()).toBe('');
    });

    it('buttons carry the safe label, never the vendor of a private MAC device', () => {
      render(makeDevice({ mac: MAC, randomizedMac: true, vendor: 'Litware Electronics' }));
      const labels = buttons().map((b) => b.getAttribute('aria-label'));
      expect(labels).toEqual([
        'Edit Name, Private MAC device',
        'Ping, Private MAC device',
        'Wake-on-LAN, Private MAC device',
      ]);
      expect(el.innerHTML).not.toContain('Litware');
    });

    it('buttons are named by their visible text plus the device label', () => {
      render(makeDevice({ mac: MAC, known: false, name: 'Kitchen Radio' }));
      expect(btn('Trust').getAttribute('aria-label')).toBe('Trust, Kitchen Radio');
    });
  });

  describe('Trust', () => {
    it('sends only the MAC and true, then requests a scan', async () => {
      render(makeDevice({ mac: MAC, known: false }));
      await click('Trust');
      expect(network.setDeviceKnown).toHaveBeenCalledWith(MAC, true);
      expect(network.requestScan).toHaveBeenCalledTimes(1);
      expect(network.scan).not.toHaveBeenCalled();
    });

    it('is disabled while it is pending, including the scan that follows', async () => {
      let release!: () => void;
      network.requestScan.mockReturnValueOnce(new Promise<void>((r) => (release = r)));
      render(makeDevice({ mac: MAC, known: false }));
      btn('Trust').click();
      fixture.detectChanges();
      expect(btn('Trust').disabled).toBe(true);
      await flush();
      expect(btn('Trust').disabled).toBe(true);
      btn('Trust').click();
      expect(network.setDeviceKnown).toHaveBeenCalledTimes(1);
      release();
      await flush();
      expect(btn('Trust').disabled).toBe(false);
    });

    it('shows Could not save, try again for 6 s when rejected, and does not scan', async () => {
      network.setDeviceKnown.mockRejectedValueOnce('DB');
      render(makeDevice({ mac: MAC, known: false }));
      await click('Trust');
      expect(status()).toBe('Could not save, try again');
      expect(network.requestScan).not.toHaveBeenCalled();
      expect(btn('Trust').disabled).toBe(false);
      await tick(5999);
      expect(status()).toBe('Could not save, try again');
      await tick(1);
      expect(status()).toBe('');
    });

    it('is disabled offline and does nothing', async () => {
      render(makeDevice({ mac: MAC, known: false }), { offline: true });
      expect(btn('Trust').disabled).toBe(true);
      btn('Trust').click();
      await flush();
      expect(network.setDeviceKnown).not.toHaveBeenCalled();
    });
  });

  describe('Edit Name', () => {
    it('asks its table to open the popover, and stays enabled offline', () => {
      render(makeDevice({ mac: MAC }), { offline: true });
      expect(btn('Edit Name').disabled).toBe(false);
      btn('Edit Name').click();
      expect(toggles).toBe(1);
    });

    it('reflects the open state on the button and renders the popover inside the row', () => {
      render(makeDevice({ mac: MAC, name: 'Old' }), { editOpen: true });
      expect(btn('Edit Name').getAttribute('aria-expanded')).toBe('true');
      expect(btn('Edit Name').getAttribute('aria-haspopup')).toBe('dialog');
      expect(el.querySelector('[role="dialog"]')?.getAttribute('aria-label')).toBe('Edit Old');
    });

    it('has no popover while closed', () => {
      render(makeDevice({ mac: MAC }));
      expect(el.querySelector('[role="dialog"]')).toBeNull();
      expect(btn('Edit Name').getAttribute('aria-expanded')).toBe('false');
    });

    it('returns focus to Edit Name when the popover closes from inside', async () => {
      render(makeDevice({ mac: MAC, name: 'Old' }), { editOpen: true });
      await flush();
      const cancel = Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Cancel')!;
      cancel.focus();
      cancel.click();
      expect(closes).toBe(1);
      expect(document.activeElement).toBe(btn('Edit Name'));
    });

    it('does not steal focus when the popover closes because the user clicked another control', async () => {
      render(makeDevice({ mac: MAC, name: 'Old' }), { editOpen: true });
      await flush();
      const other = document.createElement('input');
      document.body.appendChild(other);
      other.focus();
      other.click();
      expect(closes).toBe(1);
      expect(document.activeElement).toBe(other);
    });
  });

  describe('popover placement', () => {
    const popover = () => el.querySelector('app-edit-device') as HTMLElement;

    function stubGeometry(buttonTop: number, popoverHeight: number, viewportHeight = 860) {
      vi.stubGlobal('innerHeight', viewportHeight);
      vi.stubGlobal('innerWidth', 1280);
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        const box = (left: number, top: number, width: number, height: number) =>
          ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} }) as DOMRect;
        if (this.tagName === 'APP-EDIT-DEVICE') return box(600, 0, 260, popoverHeight);
        if (this.tagName === 'BUTTON' && this.textContent?.trim() === 'Edit Name') return box(600, buttonTop, 90, 26);
        return box(0, 0, 0, 0);
      });
    }

    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    function open(buttonTop: number, popoverHeight: number) {
      render(makeDevice({ mac: MAC, name: 'Old' }));
      stubGeometry(buttonTop, popoverHeight);
      fixture.componentRef.setInput('editOpen', true);
      fixture.detectChanges();
      fixture.detectChanges();
    }

    it('opens below when there is room below', () => {
      open(200, 190);
      expect(popover().classList.contains('above')).toBe(false);
    });

    it('flips above when the window has no room below the button', () => {
      open(794, 190);
      expect(popover().classList.contains('above')).toBe(true);
    });

    it('goes back below once closed and opened where there is room', () => {
      open(794, 190);
      fixture.componentRef.setInput('editOpen', false);
      fixture.detectChanges();
      stubGeometry(200, 190);
      fixture.componentRef.setInput('editOpen', true);
      fixture.detectChanges();
      fixture.detectChanges();
      expect(popover().classList.contains('above')).toBe(false);
    });

    it('opens below without error when nothing can be measured (jsdom)', () => {
      render(makeDevice({ mac: MAC, name: 'Old' }), { editOpen: true });
      fixture.detectChanges();
      expect(popover().classList.contains('above')).toBe(false);
    });
  });

  describe('Ping', () => {
    const ok = (rttMs: number | null): PingResult => ({ reachable: true, rttMs });

    it('sends only the MAC, shows a spinner while pending, then the round trip for 6 s', async () => {
      let resolve!: (r: PingResult) => void;
      network.pingDevice.mockReturnValueOnce(new Promise<PingResult>((r) => (resolve = r)));
      render(makeDevice({ mac: MAC }));
      btn('Ping').click();
      fixture.detectChanges();
      expect(network.pingDevice).toHaveBeenCalledWith(MAC);
      expect(btn('Ping').disabled).toBe(true);
      expect(btn('Ping').querySelector('svg.spin')).not.toBeNull();
      resolve(ok(3));
      await flush();
      expect(status()).toBe('3 ms');
      expect(el.querySelector('.msg.ok')).not.toBeNull();
      expect(btn('Ping').disabled).toBe(false);
      expect(btn('Ping').querySelector('svg.spin')).toBeNull();
      await tick(5999);
      expect(status()).toBe('3 ms');
      await tick(1);
      expect(status()).toBe('');
    });

    it('rounds the round trip to whole milliseconds, at least 1', async () => {
      network.pingDevice.mockResolvedValueOnce(ok(0.4));
      render(makeDevice({ mac: MAC }));
      await click('Ping');
      expect(status()).toBe('1 ms');
    });

    it('shows No reply in amber when the device does not answer', async () => {
      network.pingDevice.mockResolvedValueOnce({ reachable: false, rttMs: null });
      render(makeDevice({ mac: MAC }));
      await click('Ping');
      expect(status()).toBe('No reply');
      expect(el.querySelector('.msg.warn')).not.toBeNull();
    });

    it('shows Ping failed when the call is rejected', async () => {
      network.pingDevice.mockRejectedValueOnce('NO_NETWORK');
      render(makeDevice({ mac: MAC }));
      await click('Ping');
      expect(status()).toBe('Ping failed');
      expect(btn('Ping').disabled).toBe(false);
    });

    it('a second ping restarts the 6 s window', async () => {
      render(makeDevice({ mac: MAC }));
      await click('Ping');
      await tick(4000);
      await click('Ping');
      await tick(4000);
      expect(status()).toBe('3 ms');
      await tick(2000);
      expect(status()).toBe('');
    });

    it('is disabled offline', async () => {
      render(makeDevice({ mac: MAC }), { offline: true });
      expect(btn('Ping').disabled).toBe(true);
      btn('Ping').click();
      await flush();
      expect(network.pingDevice).not.toHaveBeenCalled();
    });
  });

  describe('Wake-on-LAN', () => {
    it('sends only the MAC and shows Wake signal sent for 4 s', async () => {
      render(makeDevice({ mac: MAC }));
      await click('Wake-on-LAN');
      expect(network.wakeDevice).toHaveBeenCalledWith(MAC);
      expect(status()).toBe('Wake signal sent');
      await tick(3999);
      expect(status()).toBe('Wake signal sent');
      await tick(1);
      expect(status()).toBe('');
    });

    it('is disabled while pending', async () => {
      let release!: () => void;
      network.wakeDevice.mockReturnValueOnce(new Promise<void>((r) => (release = r)));
      render(makeDevice({ mac: MAC }));
      btn('Wake-on-LAN').click();
      fixture.detectChanges();
      expect(btn('Wake-on-LAN').disabled).toBe(true);
      btn('Wake-on-LAN').click();
      expect(network.wakeDevice).toHaveBeenCalledTimes(1);
      release();
      await flush();
      expect(btn('Wake-on-LAN').disabled).toBe(false);
    });

    it('shows Could not send when rejected', async () => {
      network.wakeDevice.mockRejectedValueOnce('NO_NETWORK');
      render(makeDevice({ mac: MAC }));
      await click('Wake-on-LAN');
      expect(status()).toBe('Could not send');
      expect(el.querySelector('.msg.bad')).not.toBeNull();
    });

    it('shows Could not send when refused because the home router is silent', async () => {
      network.wakeDevice.mockRejectedValueOnce('ROUTER_SILENT');
      render(makeDevice({ mac: MAC }));
      await click('Wake-on-LAN');
      expect(status()).toBe('Could not send');
      expect(el.querySelector('.msg.bad')).not.toBeNull();
      expect(btn('Wake-on-LAN').disabled).toBe(false);
    });

    it('is disabled offline', () => {
      render(makeDevice({ mac: MAC }), { offline: true });
      expect(btn('Wake-on-LAN').disabled).toBe(true);
    });
  });

  it('Ping and Wake-on-LAN on one row do not block each other', async () => {
    let release!: (r: PingResult) => void;
    network.pingDevice.mockReturnValueOnce(new Promise<PingResult>((r) => (release = r)));
    render(makeDevice({ mac: MAC }));
    btn('Ping').click();
    fixture.detectChanges();
    expect(btn('Wake-on-LAN').disabled).toBe(false);
    await click('Wake-on-LAN');
    expect(status()).toBe('Wake signal sent');
    release({ reachable: true, rttMs: 7 });
    await flush();
    expect(Array.from(el.querySelectorAll('.msg')).map((m) => m.textContent)).toEqual(['7 ms', 'Wake signal sent']);
  });

  it('clears its timers when destroyed', async () => {
    render(makeDevice({ mac: MAC }));
    await click('Ping');
    expect(vi.getTimerCount()).toBe(1);
    fixture.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not start a timer for a result that arrives after destroy', async () => {
    let resolve!: (r: PingResult) => void;
    network.pingDevice.mockReturnValueOnce(new Promise<PingResult>((r) => (resolve = r)));
    render(makeDevice({ mac: MAC }));
    btn('Ping').click();
    fixture.destroy();
    resolve({ reachable: true, rttMs: 3 });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  describe('a device that is not connected now (away)', () => {
    const away = () => makeDevice({ mac: MAC, known: false });

    it('offers only Edit Name and Wake-on-LAN, even when the device is not trusted', () => {
      render(away(), { away: true });
      expect(texts()).toEqual(['Edit Name', 'Wake-on-LAN']);
    });

    it('marks Wake-on-LAN with the wake class and leaves other buttons plain', () => {
      render(away(), { away: true });
      expect(btn('Wake-on-LAN').classList.contains('wake')).toBe(true);
      expect(btn('Edit Name').classList.contains('wake')).toBe(false);
      render(makeDevice({ mac: MAC }));
      expect(btn('Wake-on-LAN').classList.contains('wake')).toBe(false);
    });

    it('Wake-on-LAN sends only the MAC and shows the usual message', async () => {
      render(away(), { away: true });
      await click('Wake-on-LAN');
      expect(network.wakeDevice).toHaveBeenCalledTimes(1);
      expect(network.wakeDevice).toHaveBeenCalledWith(MAC);
      expect(status()).toBe('Wake signal sent');
    });

    it('Wake-on-LAN is disabled while this PC has no connection, Edit Name is not', () => {
      render(away(), { away: true, offline: true });
      expect(btn('Wake-on-LAN').disabled).toBe(true);
      expect(btn('Edit Name').disabled).toBe(false);
    });
  });

  describe('outside', () => {
    it('offers only Ping: no Trust, Edit Name or Wake-on-LAN, even for a device not known', () => {
      render(makeDevice({ mac: MAC, known: false, vendor: 'Wingtip Toys, Inc.' }), { outside: true });
      expect(texts()).toEqual(['Ping']);
      expect(el.querySelector('app-edit-device')).toBeNull();
      expect(el.querySelector('[aria-haspopup]')).toBeNull();
      expect(btn('Ping').getAttribute('aria-label')).toBe('Ping, Wingtip Toys, Inc.');
    });

    it('the router row offers Ping too', () => {
      render(makeDevice({ mac: MAC, isGateway: true }), { outside: true });
      expect(texts()).toEqual(['Ping']);
    });

    it('this PC has no action at all', () => {
      render(makeDevice({ mac: MAC, isThisPc: true }), { outside: true });
      expect(texts()).toEqual([]);
    });

    it('the label in the aria name follows the Outside rule (never the IP)', () => {
      render(makeDevice({ mac: MAC, ip: '10.0.0.79', vendor: null, name: 'Kitchen' }), { outside: true });
      expect(btn('Ping').getAttribute('aria-label')).toBe('Ping, Unknown device');
    });

    it('Ping sends the MAC only and shows its result as at home', async () => {
      network.pingDevice.mockResolvedValueOnce({ reachable: true, rttMs: 7.4 });
      render(makeDevice({ mac: MAC }), { outside: true });
      await click('Ping');
      expect(network.pingDevice).toHaveBeenCalledTimes(1);
      expect(network.pingDevice.mock.calls[0]).toEqual([MAC]);
      expect(status()).toBe('7 ms');
      expect(network.setDeviceKnown).not.toHaveBeenCalled();
      expect(network.wakeDevice).not.toHaveBeenCalled();
      expect(network.renameDevice).not.toHaveBeenCalled();
    });
  });
});
