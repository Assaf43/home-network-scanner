import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FocusService } from '../core/focus.service';
import { NetworkService } from '../core/network.service';
import {
  makeDashedSnapshot,
  makeFakeNetwork,
  makeOutsideSnapshot,
  makeQuestion,
  makeSnapshot,
  makeTwoNetworkSnapshot,
  makeUpstreamNetwork,
} from '../testing-fixtures';

import { HeaderComponent } from './header.component';

const T0 = 1_700_000_000;

describe('HeaderComponent', () => {
  let network: ReturnType<typeof makeFakeNetwork>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date((T0 + 12) * 1000));
    network = makeFakeNetwork();
    TestBed.configureTestingModule({ providers: [{ provide: NetworkService, useValue: network }] });
  });

  afterEach(() => vi.useRealTimers());

  function render() {
    const fixture = TestBed.createComponent(HeaderComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const text = (sel: string) => el.querySelector(sel)?.textContent?.replace(/\s+/g, ' ').trim();
    return { fixture, el, text };
  }

  function connectedWithSnapshot(over = {}) {
    network.snapshot.set(makeSnapshot({ takenAt: T0, ...over }));
    network.lastUpdated.set(T0);
  }

  describe('focus requests for Rescan Network', () => {
    beforeEach(() => vi.useRealTimers());
    afterEach(() => {
      document.body.innerHTML = '';
    });

    async function attach() {
      const fixture = TestBed.createComponent(HeaderComponent);
      document.body.appendChild(fixture.nativeElement);
      fixture.detectChanges();
      await fixture.whenStable();
      const rescan = (fixture.nativeElement as HTMLElement).querySelector('button.rescan') as HTMLButtonElement;
      const settle = async () => {
        fixture.detectChanges();
        await fixture.whenStable();
      };
      return { rescan, settle, focus: TestBed.inject(FocusService) };
    }

    it('takes focus when it is nowhere, and handles the request once', async () => {
      const { rescan, settle, focus } = await attach();
      expect(document.activeElement).toBe(document.body);
      focus.requestRescan();
      await settle();
      expect(document.activeElement).toBe(rescan);
      expect(focus.rescanWanted()).toBe(false);
    });

    it('waits while a scan runs (the button is disabled)', async () => {
      network.scanning.set(true);
      const { rescan, settle, focus } = await attach();
      focus.requestRescan();
      await settle();
      expect(rescan.disabled).toBe(true);
      expect(document.activeElement).not.toBe(rescan);
      expect(focus.rescanWanted()).toBe(true);
      network.scanning.set(false);
      await settle();
      expect(document.activeElement).toBe(rescan);
    });

    it('keeps the request when the button is disabled at render time, and focuses it once enabled', async () => {
      const { rescan, settle, focus } = await attach();
      // A scan starting between the effect and the render: the button is already disabled
      // while the effect saw no scan.
      rescan.disabled = true;
      focus.requestRescan();
      await settle();
      expect(document.activeElement).not.toBe(rescan);
      expect(focus.rescanWanted()).toBe(true);
      network.scanning.set(true);
      await settle();
      network.scanning.set(false);
      await settle();
      expect(rescan.disabled).toBe(false);
      expect(document.activeElement).toBe(rescan);
      expect(focus.rescanWanted()).toBe(false);
    });

    it('never takes focus from where the user put it', async () => {
      const other = document.createElement('input');
      document.body.appendChild(other);
      other.focus();
      const { rescan, settle, focus } = await attach();
      focus.requestRescan();
      await settle();
      expect(document.activeElement).toBe(other);
      expect(document.activeElement).not.toBe(rescan);
      expect(focus.rescanWanted()).toBe(false);
    });

    it('does nothing without a request', async () => {
      const { settle } = await attach();
      network.snapshot.set(makeSnapshot({ takenAt: T0 }));
      await settle();
      expect(document.activeElement).toBe(document.body);
    });
  });

  it('shows the brand and the app name', () => {
    const { el, text } = render();
    expect(text('h1')).toContain('Home Network Scanner');
    expect(el.querySelector('.logo svg.i')).not.toBeNull();
  });

  it('connected with a snapshot: green pill, status line, public IP', () => {
    connectedWithSnapshot();
    const { el, text } = render();
    expect(text('.pill')).toBe('Connected');
    expect(el.querySelector('.pill')?.classList.contains('ok')).toBe(true);
    expect(text('.status-line')).toBe('Scanning every 60 s · Last updated 12 s ago');
    expect(text('.ip-value')).toBe('203.0.113.77');
    expect(text('.ip-key')).toBe('Public IP · unchanged');
    expect(el.querySelector('.ip-value')?.classList.contains('mono')).toBe(true);
    expect(el.querySelector('.ip-value')?.classList.contains('dim')).toBe(false);
  });

  it('before the first snapshot: Connecting…, no fake values', () => {
    const { el, text } = render();
    expect(text('.pill')).toBe('Connecting…');
    expect(text('.ip-value')).toBe('—');
    expect(text('.status-line')).toBe('Scanning every 60 s · Last updated —');
    expect(el.querySelector('.error-line')).toBeNull();
  });

  it('disconnected with no snapshot', () => {
    network.connected.set(false);
    const { el, text } = render();
    expect(text('.pill')).toBe('Disconnected');
    expect(el.querySelector('.pill')?.classList.contains('bad')).toBe(true);
    expect(text('.status-line')).toBe('No network connection · retrying every 60 s');
    expect(text('.ip-value')).toBe('—');
  });

  it('disconnected with a stale snapshot: red pill, last updated and dimmed public IP', () => {
    connectedWithSnapshot();
    network.connected.set(false);
    const { el, text } = render();
    expect(text('.pill')).toBe('Disconnected');
    expect(el.querySelector('.pill')?.classList.contains('bad')).toBe(true);
    expect(text('.status-line')).toBe('Last updated 12 s ago · retrying every 60 s');
    expect(text('.ip-value')).toBe('203.0.113.77');
    expect(el.querySelector('.ip-value')?.classList.contains('dim')).toBe(true);
  });

  it('disconnected: the public IP key is plain, with no unchanged/changed status', () => {
    connectedWithSnapshot({ publicIp: { ip: '203.0.113.9', changedSinceLast: true } });
    network.connected.set(false);
    const { el, text } = render();
    expect(text('.ip-key')).toBe('Public IP');
    expect(el.querySelector('.ip-key')?.classList.contains('changed')).toBe(false);
  });

  it('first scan failed (connected, no snapshot, error set): Scan failed pill, not Connecting…', () => {
    network.error.set('OS: boom');
    const { el, text } = render();
    expect(text('.pill')).toBe('Scan failed');
    expect(el.querySelector('.pill')?.classList.contains('bad')).toBe(true);
  });

  it('first scan failed but a manual scan is running: Scanning…', () => {
    network.error.set('OS: boom');
    network.manualScanning.set(true);
    const { text } = render();
    expect(text('.pill')).toBe('Scanning…');
  });

  it('shows Scanning… only for a manual scan', () => {
    connectedWithSnapshot();
    network.scanning.set(true);
    const auto = render();
    expect(auto.text('.pill')).toBe('Connected');

    network.manualScanning.set(true);
    const manual = render();
    expect(manual.text('.pill')).toBe('Scanning…');
  });

  it('an error replaces the status line: a visible line without a live role, one hidden alert', () => {
    connectedWithSnapshot();
    network.error.set('OS: boom');
    const { el, text } = render();
    const line = el.querySelector('.error-line') as HTMLElement;
    expect(line.textContent?.replace(/\s+/g, ' ').trim()).toBe('Scan failed · Last updated 12 s ago · retrying every 60 s');
    expect(line.getAttribute('title')).toBe('OS: boom');
    expect(line.hasAttribute('role')).toBe(false);
    expect(line.hasAttribute('aria-label')).toBe(false);
    const alerts = el.querySelectorAll('[role="alert"]');
    expect(alerts.length).toBe(1);
    expect(alerts[0].classList.contains('sr-only')).toBe(true);
    expect(alerts[0].textContent).toBe('Scan failed: OS: boom');
    expect(el.querySelector('.status-line')).toBeNull();
    expect(text('.pill')).toBe('Connected');
  });

  it('the hidden alert text does not change when the clock advances, and it goes away with the error', () => {
    connectedWithSnapshot();
    network.error.set('OS: boom');
    const { fixture, el, text } = render();
    expect(text('[role="alert"]')).toBe('Scan failed: OS: boom');
    vi.advanceTimersByTime(60_000);
    fixture.detectChanges();
    expect(text('.error-line')).toContain('1 min ago');
    expect(el.querySelector('[role="alert"]')?.textContent).toBe('Scan failed: OS: boom');
    network.error.set(null);
    fixture.detectChanges();
    expect(el.querySelector('[role="alert"]')).toBeNull();
  });

  it('an error with no last update reads just Scan failed', () => {
    network.error.set('OS: boom');
    const { el, text } = render();
    expect(text('.error-line')).toBe('Scan failed · retrying every 60 s');
    expect(el.querySelector('.error-line')?.hasAttribute('aria-label')).toBe(false);
    expect(text('[role="alert"]')).toBe('Scan failed: OS: boom');
  });

  it('the brand block has exactly one line under the title, with and without an error', () => {
    connectedWithSnapshot();
    const normal = render();
    expect(normal.el.querySelectorAll('.brand h1 ~ p').length).toBe(1);
    network.error.set('OS: boom');
    const failed = render();
    expect(failed.el.querySelectorAll('.brand h1 ~ p').length).toBe(1);
    network.error.set(null);
    const back = render();
    expect(back.text('.status-line')).toBe('Scanning every 60 s · Last updated 12 s ago');
    expect(back.el.querySelector('.error-line')).toBeNull();
  });

  it('marks a changed public IP in amber', () => {
    connectedWithSnapshot({ publicIp: { ip: '203.0.113.9', changedSinceLast: true } });
    const { el, text } = render();
    expect(text('.ip-key')).toBe('Public IP · changed');
    expect(el.querySelector('.ip-key')?.classList.contains('changed')).toBe(true);
  });

  it('shows Unknown when the public IP is null', () => {
    connectedWithSnapshot({ publicIp: { ip: null, changedSinceLast: false } });
    const { text } = render();
    expect(text('.ip-value')).toBe('Unknown');
  });

  describe('speed test', () => {
    const result = { takenAt: T0 - 7200 + 12, downMbps: 940.4, upMbps: 38.44, pingMs: 11.6 };
    const LIMITED = 'Speed test is limited right now. Try again in a few minutes.';
    const failAt = (kind: 'limited' | 'failed', offsetSec = 0) =>
      network.speedFailure.set({
        kind,
        message: kind === 'limited' ? LIMITED : 'Speed test failed',
        at: T0 + 12 + offsetSec,
      });

    it('not tested yet: one soft stat with the gauge, button enabled', () => {
      const { el, text } = render();
      expect(text('.speed-status .k')).toBe('Speed test');
      expect(text('.speed-status .v')).toBe('Not tested yet');
      expect(el.querySelector('.speed-status .v')?.classList.contains('soft')).toBe(true);
      expect(el.querySelector('.speed-status svg.i')).not.toBeNull();
      expect(el.querySelector('.speed-down')).toBeNull();
      const btn = el.querySelector('.speed-btn') as HTMLButtonElement;
      expect(btn.textContent?.trim()).toBe('Run test');
      expect(btn.hasAttribute('aria-label')).toBe(false);
      expect(btn.getAttribute('title')).toBe('Run speed test');
      expect(btn.querySelector('svg.i')).not.toBeNull();
      expect(btn.disabled).toBe(false);
      expect(btn.getAttribute('aria-busy')).toBeNull();
      expect(el.querySelector('.speed-error')).toBeNull();
    });

    it('result: download and upload stats with suffixes in the shared class', () => {
      network.speed.set(result);
      const { el, text } = render();
      expect(el.querySelector('.speed-status')).toBeNull();
      expect(text('.speed-down .k')).toBe('Download · tested 2 h ago');
      expect(text('.speed-down .k .x')).toBe('· tested 2 h ago');
      expect(text('.speed-down .v')).toBe('940 Mbps');
      expect(text('.speed-up .k')).toBe('Upload · 12 ms');
      expect(text('.speed-up .k .x')).toBe('· 12 ms');
      expect(text('.speed-up .v')).toBe('38.4 Mbps');
      expect(el.querySelector('.speed-up')?.getAttribute('title')).toBe(
        'Latency of a small request to the test server',
      );
      expect(el.querySelector('.speed-down svg.i')).not.toBeNull();
      expect(el.querySelector('.speed-up svg.i')).not.toBeNull();
    });

    it('the tested time advances with the 5 s tick', () => {
      network.speed.set({ ...result, takenAt: T0 + 12 - 100 });
      const { fixture, text } = render();
      expect(text('.speed-down .k')).toBe('Download · tested 1 min ago');
      vi.advanceTimersByTime(60_000);
      fixture.detectChanges();
      expect(text('.speed-down .k')).toBe('Download · tested 2 min ago');
    });

    it('Run test starts a test', () => {
      const { el } = render();
      (el.querySelector('.speed-btn') as HTMLButtonElement).click();
      expect(network.runSpeedTest).toHaveBeenCalledTimes(1);
    });

    it('running: Measuring… in one soft stat, disabled spinning Testing… button, aria-busy', () => {
      network.speed.set(result);
      network.speedTesting.set(true);
      const { el, text } = render();
      expect(text('.speed-status .k')).toBe('Speed test');
      expect(text('.speed-status .v')).toBe('Measuring…');
      expect(el.querySelector('.speed-status .v')?.classList.contains('soft')).toBe(true);
      expect(el.querySelector('.speed-down')).toBeNull();
      const btn = el.querySelector('.speed-btn') as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
      expect(btn.textContent?.trim()).toBe('Testing…');
      expect(btn.getAttribute('aria-busy')).toBe('true');
      expect(btn.querySelector('svg.i')?.classList.contains('spin')).toBe(true);
    });

    it('running with no result shows Measuring… too', () => {
      network.speedTesting.set(true);
      expect(render().text('.speed-status .v')).toBe('Measuring…');
    });

    it('running wins over a recent failure: Measuring…, not the failed state', () => {
      failAt('failed');
      network.speedTesting.set(true);
      const { el, text } = render();
      expect(text('.speed-status .v')).toBe('Measuring…');
      expect(el.querySelector('.speed-status')?.classList.contains('warn')).toBe(false);
      expect(text('.speed-live')).toBe('');
    });

    it('limited: warn stat, short text, full message in title, status role and aria-label', () => {
      network.speed.set(result);
      failAt('limited');
      const { el, text } = render();
      const stat = el.querySelector('.speed-status') as HTMLElement;
      expect(stat.classList.contains('warn')).toBe(true);
      expect(text('.speed-status .k')).toBe('Speed test');
      expect(text('.speed-status .v')).toBe('Limited · try again later');
      expect(stat.getAttribute('title')).toBe(LIMITED);
      expect(stat.hasAttribute('role')).toBe(false);
      expect(stat.hasAttribute('aria-label')).toBe(false);
      expect(text('.speed-live')).toBe(LIMITED);
      expect(el.querySelector('.speed-down')).toBeNull();
      expect(el.querySelector('.speed-error')).toBeNull();
      expect((el.querySelector('.speed-btn') as HTMLButtonElement).disabled).toBe(false);
    });

    it('any other failure: Failed · try again', () => {
      failAt('failed');
      const { el, text } = render();
      const stat = el.querySelector('.speed-status') as HTMLElement;
      expect(stat.classList.contains('warn')).toBe(true);
      expect(text('.speed-status .v')).toBe('Failed · try again');
      expect(stat.getAttribute('title')).toBe('Speed test failed');
      expect(stat.hasAttribute('aria-label')).toBe(false);
      expect(text('.speed-live')).toBe('Speed test failed');
      expect(el.querySelector('.speed-error')).toBeNull();
    });

    it('a failure disappears after 30 s and the previous result returns', () => {
      network.speed.set(result);
      failAt('failed');
      const { fixture, el, text } = render();
      expect(text('.speed-status .v')).toBe('Failed · try again');
      vi.advanceTimersByTime(20_000);
      fixture.detectChanges();
      expect(text('.speed-status .v')).toBe('Failed · try again');
      vi.advanceTimersByTime(10_000);
      fixture.detectChanges();
      expect(el.querySelector('.speed-status')).toBeNull();
      expect(text('.speed-down .v')).toBe('940 Mbps');
    });

    it('a failure disappears after 30 s and Not tested yet returns when there is no result', () => {
      failAt('limited');
      const { fixture, el, text } = render();
      vi.advanceTimersByTime(30_000);
      fixture.detectChanges();
      expect(el.querySelector('.speed-status')?.classList.contains('warn')).toBe(false);
      expect(text('.speed-status .v')).toBe('Not tested yet');
    });

    it('an old failure is not shown at all', () => {
      failAt('failed', -31);
      expect(render().text('.speed-status .v')).toBe('Not tested yet');
    });

    it('a new run hides the failure immediately', () => {
      failAt('failed');
      const { fixture, el, text } = render();
      network.speedFailure.set(null);
      network.speedTesting.set(true);
      fixture.detectChanges();
      expect(text('.speed-status .v')).toBe('Measuring…');
      expect(el.querySelector('.speed-status')?.classList.contains('warn')).toBe(false);
    });

    it('one permanent live region exists in every speed state and is empty without a failure', () => {
      const states: Array<() => void> = [
        () => undefined,
        () => network.speed.set(result),
        () => network.speedTesting.set(true),
      ];
      for (const setup of states) {
        setup();
        const { el, text } = render();
        const live = el.querySelectorAll('.speed-live');
        expect(live.length).toBe(1);
        expect(live[0].getAttribute('role')).toBe('status');
        expect(live[0].classList.contains('sr-only')).toBe(true);
        expect(text('.speed-live')).toBe('');
      }
    });

    it('the live region empties after 30 s and when a new run starts', () => {
      failAt('failed');
      const { fixture, text } = render();
      expect(text('.speed-live')).toBe('Speed test failed');
      network.speedFailure.set(null);
      network.speedTesting.set(true);
      fixture.detectChanges();
      expect(text('.speed-live')).toBe('');
      network.speedTesting.set(false);
      failAt('limited');
      fixture.detectChanges();
      expect(text('.speed-live')).toBe(LIMITED);
      vi.advanceTimersByTime(30_000);
      fixture.detectChanges();
      expect(text('.speed-live')).toBe('');
    });

    it('while disconnected the button is disabled', () => {
      network.connected.set(false);
      const { el } = render();
      expect((el.querySelector('.speed-btn') as HTMLButtonElement).disabled).toBe(true);
    });
  });

  it('the public IP suffix uses the shared class, and the changed key stays amber', () => {
    connectedWithSnapshot({ publicIp: { ip: '203.0.113.9', changedSinceLast: true } });
    const { el, text } = render();
    expect(text('.ip-key .x')).toBe('· changed');
    expect(el.querySelector('.ip-key')?.classList.contains('changed')).toBe(true);
  });

  it('Rescan Network starts a manual scan', () => {
    const { el } = render();
    const btn = el.querySelector('.rescan') as HTMLButtonElement;
    expect(btn.textContent?.trim()).toBe('Rescan Network');
    expect(btn.getAttribute('aria-label')).toBe('Rescan Network');
    expect(btn.querySelector('.x')?.textContent?.trim()).toBe('Network');
    // icon + one label span: the label must not split into flex items
    expect(btn.childNodes.length).toBe(2);
    expect(btn.lastElementChild?.tagName).toBe('SPAN');
    expect(btn.lastElementChild?.textContent).toBe('Rescan Network');
    expect(btn.disabled).toBe(false);
    btn.click();
    expect(network.scan).toHaveBeenCalledWith({ manual: true });
  });

  it('Rescan is not busy while idle', () => {
    const { el } = render();
    expect((el.querySelector('.rescan') as HTMLButtonElement).getAttribute('aria-busy')).toBeNull();
  });

  it('disables Rescan and spins its icon during any scan', () => {
    network.scanning.set(true);
    const { el } = render();
    const btn = el.querySelector('.rescan') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute('aria-busy')).toBe('true');
    expect(btn.querySelector('svg.i')?.classList.contains('spin')).toBe(true);
  });

  it('advances the last-updated text every 5 s without a scan', () => {
    connectedWithSnapshot();
    const { fixture, text } = render();
    expect(text('.status-line')).toContain('12 s ago');
    vi.advanceTimersByTime(5000);
    fixture.detectChanges();
    expect(text('.status-line')).toContain('17 s ago');
    vi.advanceTimersByTime(60_000);
    fixture.detectChanges();
    expect(text('.status-line')).toContain('1 min ago');
    expect(network.scan).not.toHaveBeenCalled();
  });

  describe('while the home router is silent', () => {
    const SILENT_LINE = 'Router not answering · keeping the last view · checking again every 60 s';

    beforeEach(() => {
      network.place.set('home');
      connectedWithSnapshot();
      network.routerSilent.set(true);
    });

    it('the pill reads Router silent in the silent style, without a dot', () => {
      const { el, text } = render();
      expect(text('.pill')).toBe('Router silent');
      expect([...el.querySelector('.pill')!.classList].sort()).toEqual(['pill', 'silent']);
      expect(el.querySelector('.pill .dot')).toBeNull();
    });

    it('the status line says the last view is kept (full text also in its tooltip)', () => {
      const { el, text } = render();
      expect(text('.status-line')).toBe(SILENT_LINE);
      expect(el.querySelector('.status-line')?.getAttribute('title')).toBe(SILENT_LINE);
    });

    it('also before the first snapshot, and over an earlier scan error', () => {
      network.snapshot.set(null);
      network.lastUpdated.set(null);
      network.error.set('OS: boom');
      const { el, text } = render();
      expect(text('.pill')).toBe('Router silent');
      expect(text('.status-line')).toBe(SILENT_LINE);
      expect(el.querySelector('.error-line')).toBeNull();
    });

    it('goes away when the next report says the router answers', () => {
      const { fixture, el, text } = render();
      network.routerSilent.set(false);
      fixture.detectChanges();
      expect(text('.pill')).toBe('Connected');
      expect(el.querySelector('.pill')?.classList.contains('ok')).toBe(true);
      expect(el.querySelector('.pill .dot')).not.toBeNull();
      expect(text('.status-line')).toBe('Scanning every 60 s · Last updated 12 s ago');
    });

    it('a manual scan still shows Scanning… and a disconnect still shows Disconnected', () => {
      network.manualScanning.set(true);
      const { fixture, text } = render();
      expect(text('.pill')).toBe('Scanning…');
      network.manualScanning.set(false);
      network.connected.set(false);
      fixture.detectChanges();
      expect(text('.pill')).toBe('Disconnected');
      expect(text('.status-line')).toBe('Last updated 12 s ago · retrying every 60 s');
    });

    it('never outside', () => {
      network.place.set('outside');
      network.snapshot.set(makeOutsideSnapshot({ takenAt: T0 }));
      const { text } = render();
      expect(text('.pill')).toBe('Outside · not saved');
      expect(text('.status-line')).not.toContain('Router not answering');
    });

    it('keeps the gear at the end of the header', () => {
      const { el } = render();
      expect(el.querySelector('.head-stats')?.lastElementChild?.tagName.toLowerCase()).toBe('app-settings-menu');
    });
  });

  describe('while the network question is open', () => {
    beforeEach(() => {
      network.place.set('unknown');
      network.question.set(makeQuestion());
    });

    it('the pill reads Waiting in the mute style and the line says nothing is scanned', () => {
      const { el, text } = render();
      expect(text('.pill')).toBe('Waiting');
      expect([...el.querySelector('.pill')!.classList].sort()).toEqual(['mute', 'pill']);
      expect(el.querySelector('.pill .dot')).toBeNull();
      expect(text('.status-line')).toBe('Nothing is scanned until you choose');
    });

    it('the speed area shows no home result, only a soft —; Run test stays', () => {
      network.speed.set({ takenAt: T0 - 7200, downMbps: 940.4, upMbps: 38.44, pingMs: 11.6 });
      const { el, text } = render();
      expect(text('.speed-status .k')).toBe('Speed test');
      expect(text('.speed-status .v')).toBe('—');
      expect(el.querySelector('.speed-status .v')?.classList.contains('soft')).toBe(true);
      expect(el.querySelector('.speed-down')).toBeNull();
      expect(el.querySelector('.speed-up')).toBeNull();
      expect(el.textContent).not.toContain('tested');
      expect(el.querySelector('.speed-btn')).not.toBeNull();
    });

    it('disconnected keeps its own presentation', () => {
      network.connected.set(false);
      const { text } = render();
      expect(text('.pill')).toBe('Disconnected');
      expect(text('.status-line')).toBe('No network connection · retrying every 60 s');
    });
  });

  describe('outside', () => {
    const TAKEN = T0 - 300;
    const hhmm = (unix: number) => {
      const d = new Date(unix * 1000);
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    };
    const result = { takenAt: T0 - 60, downMbps: 48.1, upMbps: 9.62, pingMs: 31 };
    const homeResult = { takenAt: T0 - 7200, downMbps: 940.4, upMbps: 38.44, pingMs: 11.6 };

    function goOutside(over = {}) {
      network.place.set('outside');
      network.snapshot.set(makeOutsideSnapshot({ takenAt: TAKEN, ...over }));
      network.lastUpdated.set(TAKEN);
    }

    it('the pill reads Outside · not saved in the out style, without a dot', () => {
      goOutside();
      const { el, text } = render();
      expect(text('.pill')).toBe('Outside · not saved');
      expect([...el.querySelector('.pill')!.classList].sort()).toEqual(['out', 'pill']);
      expect(el.querySelector('.pill .dot')).toBeNull();
    });

    it('the status line gives the local 24-hour time of the scan and no automatic scanning', () => {
      goOutside();
      const { text } = render();
      expect(text('.status-line')).toBe(`Scanned once at ${hhmm(TAKEN)} · no automatic scanning here`);
      expect(text('.status-line')).toMatch(/^Scanned once at \d\d:\d\d · no automatic scanning here$/);
    });

    it('the time is the time of the last Outside scan', () => {
      goOutside();
      const { fixture, text } = render();
      network.snapshot.set(makeOutsideSnapshot({ takenAt: T0 + 3600 }));
      fixture.detectChanges();
      expect(text('.status-line')).toBe(`Scanned once at ${hhmm(T0 + 3600)} · no automatic scanning here`);
    });

    it('a manual scan outside shows Scanning… as at home', () => {
      goOutside();
      network.scanning.set(true);
      network.manualScanning.set(true);
      expect(render().text('.pill')).toBe('Scanning…');
    });

    it('the public IP key is plain Public IP, never changed or unchanged', () => {
      goOutside({ publicIp: { ip: '198.51.100.42', changedSinceLast: true } });
      const { el, text } = render();
      expect(text('.ip-key')).toBe('Public IP');
      expect(el.querySelector('.ip-key .x')).toBeNull();
      expect(el.querySelector('.ip-key')?.classList.contains('changed')).toBe(false);
      expect(text('.ip-value')).toBe('198.51.100.42');
    });

    it('the speed area shows Not tested here, softly, even with a home result', () => {
      network.speed.set(homeResult);
      goOutside();
      const { el, text } = render();
      expect(text('.speed-status .k')).toBe('Speed test');
      expect(text('.speed-status .v')).toBe('Not tested here');
      expect(el.querySelector('.speed-status .v')?.classList.contains('soft')).toBe(true);
      expect(el.querySelector('.speed-down')).toBeNull();
    });

    it('a result of this look is shown exactly as at home', () => {
      network.speed.set(homeResult);
      network.outsideSpeed.set(result);
      goOutside();
      const { text } = render();
      expect(text('.speed-down .k')).toBe('Download · tested 1 min ago');
      expect(text('.speed-down .v')).toBe('48.1 Mbps');
      expect(text('.speed-up .k')).toBe('Upload · 31 ms');
      expect(text('.speed-up .v')).toBe('9.6 Mbps');
    });

    it('Measuring… and the failure states work as at home', () => {
      goOutside();
      network.speedTesting.set(true);
      const { fixture, el, text } = render();
      expect(text('.speed-status .v')).toBe('Measuring…');
      network.speedTesting.set(false);
      network.speedFailure.set({ kind: 'failed', message: 'Speed test failed', at: T0 + 12 });
      fixture.detectChanges();
      expect(text('.speed-status .v')).toBe('Failed · try again');
      expect(el.querySelector('.speed-status')?.classList.contains('warn')).toBe(true);
      vi.advanceTimersByTime(30_000);
      fixture.detectChanges();
      expect(text('.speed-status .v')).toBe('Not tested here');
    });

    it('back home the last home result shows again', () => {
      network.speed.set(homeResult);
      goOutside();
      const { fixture, text } = render();
      network.place.set('home');
      connectedWithSnapshot();
      fixture.detectChanges();
      expect(text('.speed-down .v')).toBe('940 Mbps');
      expect(text('.pill')).toBe('Connected');
      expect(text('.status-line')).toBe('Scanning every 60 s · Last updated 12 s ago');
      expect(text('.ip-key')).toBe('Public IP · unchanged');
    });

    it('Rescan Network runs one manual scan', () => {
      goOutside();
      const { el } = render();
      const btn = el.querySelector('.rescan') as HTMLButtonElement;
      expect(btn.textContent?.trim()).toBe('Rescan Network');
      btn.click();
      expect(network.scan).toHaveBeenCalledTimes(1);
      expect(network.scan).toHaveBeenCalledWith({ manual: true });
    });

    it('disconnected keeps its presentation', () => {
      goOutside();
      network.connected.set(false);
      const off = render();
      expect(off.text('.pill')).toBe('Disconnected');
      expect(off.text('.status-line')).toBe('Last updated 5 min ago · retrying every 60 s');
    });

    it('a scan error outside keeps its presentation but asks for Rescan instead of claiming a retry', () => {
      goOutside();
      network.error.set('OS: boom');
      const { el, text } = render();
      expect(text('.error-line')).toBe('Scan failed · Last updated 5 min ago · press Rescan to try again');
      expect(el.querySelector('.error-line')?.getAttribute('title')).toBe('OS: boom');
      expect(text('[role="alert"]')).toBe('Scan failed: OS: boom');
      expect(text('.pill')).toBe('Outside · not saved');
    });

    describe('before the first Outside snapshot (or after it failed)', () => {
      beforeEach(() => network.place.set('outside'));

      it('the pill stays, the line claims no automatic scanning, the speed shows Not tested here', () => {
        network.speed.set(homeResult);
        const { el, text } = render();
        expect(text('.pill')).toBe('Outside · not saved');
        expect(text('.status-line')).toBe('Not scanned yet · no automatic scanning here');
        expect(text('.speed-status .v')).toBe('Not tested here');
        expect(el.querySelector('.speed-down')).toBeNull();
        expect(el.textContent).not.toContain('940 Mbps');
        expect(el.textContent).not.toMatch(/every 60 s|retrying/);
        expect(text('.ip-key')).toBe('Public IP');
        expect(text('.ip-value')).toBe('—');
      });

      it('an Outside speed result is shown, not the home one', () => {
        network.speed.set(homeResult);
        network.outsideSpeed.set(result);
        const { text } = render();
        expect(text('.speed-down .v')).toBe('48.1 Mbps');
      });

      it('the first scan failed: the error line asks for Rescan', () => {
        network.error.set('OS: boom');
        const { el, text } = render();
        expect(text('.error-line')).toBe('Scan failed · press Rescan to try again');
        expect(el.textContent).not.toMatch(/every 60 s|retrying/);
        expect(text('.pill')).toBe('Outside · not saved');
      });
    });
  });

  it('uses the shared clock: no timer of its own', () => {
    const set = vi.spyOn(globalThis, 'setInterval');
    render();
    expect(set).toHaveBeenCalledTimes(1); // the ClockService timer, created on first use
  });

  describe('two networks', () => {
    function setTwo() {
      network.place.set('home');
      network.snapshot.set(makeTwoNetworkSnapshot({ takenAt: T0 }));
      network.lastUpdated.set(T0);
    }

    it('the status line says it scans 2 networks', () => {
      setTwo();
      const { text } = render();
      expect(text('.pill')).toBe('Connected');
      expect(text('.status-line')).toBe('Scanning 2 networks every 60 s · Last updated 12 s ago');
    });

    it('every other state is as with one network', () => {
      setTwo();
      network.connected.set(false);
      const { fixture, text } = render();
      expect(text('.status-line')).toBe('Last updated 12 s ago · retrying every 60 s');
      network.connected.set(true);
      network.error.set('OS: boom');
      fixture.detectChanges();
      expect(text('.error-line')).toBe('Scan failed · Last updated 12 s ago · retrying every 60 s');
    });

    it('one network and the dashed ISP router keep the old line; Outside keeps its own', () => {
      network.place.set('home');
      network.snapshot.set(makeDashedSnapshot({ takenAt: T0 }));
      network.lastUpdated.set(T0);
      const { fixture, text } = render();
      expect(text('.status-line')).toBe('Scanning every 60 s · Last updated 12 s ago');
      network.place.set('outside');
      const outside = makeOutsideSnapshot({ takenAt: T0 });
      network.snapshot.set({ ...outside, networks: [...outside.networks, makeUpstreamNetwork()] });
      fixture.detectChanges();
      expect(text('.status-line')).not.toContain('2 networks');
    });
  });
});
