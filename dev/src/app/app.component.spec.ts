import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AppComponent } from './app.component';
import { NetworkService } from './core/network.service';
import {
  makeFakeNetwork,
  makeHomeDevices,
  makeOutsideSnapshot,
  makeQuestion,
  makeSecondNetwork,
  makeSnapshot,
} from './testing-fixtures';

describe('AppComponent', () => {
  let network: ReturnType<typeof makeFakeNetwork>;

  beforeEach(() => {
    network = makeFakeNetwork();
    TestBed.configureTestingModule({ providers: [{ provide: NetworkService, useValue: network }] });
  });

  it('starts the service once (the lock is asked first there) and stops it on destroy', () => {
    const fixture = TestBed.createComponent(AppComponent);
    fixture.detectChanges();
    fixture.detectChanges();
    expect(network.start).toHaveBeenCalledTimes(1);
    expect(network.stop).not.toHaveBeenCalled();
    // The timer and the saved speed result are started by the service once the lock allows it.
    expect(network.startAutoScan).not.toHaveBeenCalled();
    expect(network.loadLastSpeed).not.toHaveBeenCalled();
    fixture.destroy();
    expect(network.stop).toHaveBeenCalledTimes(1);
  });

  describe('the lock', () => {
    function render() {
      const fixture = TestBed.createComponent(AppComponent);
      fixture.detectChanges();
      return { fixture, el: fixture.nativeElement as HTMLElement };
    }

    it('while locked only the lock card is rendered: no dashboard and no device data in the DOM', () => {
      network.snapshot.set(makeSnapshot({ devices: makeHomeDevices() }));
      network.access.set('locked');
      const { el } = render();
      expect(el.querySelector('app-lock-card [role="dialog"]')).not.toBeNull();
      expect(el.querySelector('main')).toBeNull();
      expect(el.querySelector('app-header')).toBeNull();
      expect(el.querySelector('app-network-question')).toBeNull();
      expect(el.textContent).not.toContain('192.168.50');
      expect(el.textContent).not.toContain('Office PC');
    });

    it('while the lock state is being checked nothing is rendered', () => {
      network.access.set('checking');
      const { el } = render();
      expect(el.querySelector('main')).toBeNull();
      expect(el.querySelector('app-lock-card')).toBeNull();
    });

    it('also over an open question: only the card', () => {
      network.place.set('unknown');
      network.question.set(makeQuestion());
      network.access.set('locked');
      const { el } = render();
      expect(el.querySelector('app-network-question')).toBeNull();
      expect(el.querySelector('app-lock-card')).not.toBeNull();
    });

    it('opening shows the dashboard; locking again removes it', () => {
      network.access.set('locked');
      const { fixture, el } = render();
      network.access.set('open');
      fixture.detectChanges();
      expect(el.querySelector('app-lock-card')).toBeNull();
      expect(el.querySelector('main.app app-header')).not.toBeNull();
      network.access.set('locked');
      fixture.detectChanges();
      expect(el.querySelector('main')).toBeNull();
      expect(el.querySelector('app-lock-card')).not.toBeNull();
    });

    it('the gear is the last item of the header, at home and outside', () => {
      const { fixture, el } = render();
      const last = () => el.querySelector('app-header .head-stats')?.lastElementChild;
      expect(last()?.tagName.toLowerCase()).toBe('app-settings-menu');
      expect(last()?.querySelector('button')?.getAttribute('aria-label')).toBe('Settings');
      network.place.set('outside');
      network.snapshot.set(makeOutsideSnapshot());
      fixture.detectChanges();
      expect(last()?.tagName.toLowerCase()).toBe('app-settings-menu');
    });
  });

  it('renders the header, the KPI cards, the topology, the device table and the footer in order', () => {
    const fixture = TestBed.createComponent(AppComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const main = el.querySelector('main.app') as HTMLElement;
    const order = Array.from(main.children).map((c) => c.tagName.toLowerCase());
    expect(order).toEqual(['app-header', 'app-kpi-cards', 'app-topology', 'app-device-table', 'footer']);
    expect(el.querySelector('app-device-table h2')?.textContent?.trim()).toBe('Devices');
  });

  it('has the footer text, without internal stage wording', () => {
    const fixture = TestBed.createComponent(AppComponent);
    fixture.detectChanges();
    const spans = Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('footer.foot span')).map((s) =>
      s.textContent?.trim(),
    );
    expect(spans).toEqual([
      'Everything on this screen comes from scanning from this PC.',
      'Mesh nodes, signal and bandwidth need a router connection.',
    ]);
    expect(spans.join(' ')).not.toMatch(/stage/i);
  });

  describe('outside', () => {
    function renderOutside() {
      network.place.set('outside');
      network.snapshot.set(makeOutsideSnapshot());
      const fixture = TestBed.createComponent(AppComponent);
      fixture.detectChanges();
      return { fixture, el: fixture.nativeElement as HTMLElement };
    }

    it('shows the banner directly under the header', () => {
      const { el } = renderOutside();
      const order = Array.from((el.querySelector('main.app') as HTMLElement).children).map((c) => c.tagName.toLowerCase());
      expect(order).toEqual(['app-header', 'app-outside-banner', 'app-kpi-cards', 'app-topology', 'app-device-table', 'footer']);
    });

    it('the banner and the Outside footer show as soon as the place is outside, before any snapshot', () => {
      network.place.set('outside');
      const fixture = TestBed.createComponent(AppComponent);
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelector('app-outside-banner .banner')).not.toBeNull();
      expect(el.querySelector('footer.foot span')?.textContent?.trim()).toBe('Outside view · nothing on this screen is saved.');
    });

    it('has the Outside footer', () => {
      const { el } = renderOutside();
      const spans = Array.from(el.querySelectorAll('footer.foot span')).map((s) => s.textContent?.trim());
      expect(spans).toEqual([
        'Outside view · nothing on this screen is saved.',
        'Back on your home network the app continues as usual.',
      ]);
    });

    it('back home the banner goes and the home footer returns', () => {
      const { fixture, el } = renderOutside();
      network.place.set('home');
      network.snapshot.set(makeSnapshot());
      fixture.detectChanges();
      expect(el.querySelector('app-outside-banner')).toBeNull();
      expect(el.querySelector('footer.foot span')?.textContent?.trim()).toBe(
        'Everything on this screen comes from scanning from this PC.',
      );
    });

    it('no banner at home or while the question is open', () => {
      network.snapshot.set(makeSnapshot());
      const fixture = TestBed.createComponent(AppComponent);
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelector('app-outside-banner')).toBeNull();
      network.snapshot.set(null);
      network.place.set('unknown');
      network.question.set(makeQuestion());
      fixture.detectChanges();
      expect(el.querySelector('app-outside-banner')).toBeNull();
    });
  });

  describe('the lock notice', () => {
    afterEach(() => {
      document.body.innerHTML = '';
    });

    function render() {
      const fixture = TestBed.createComponent(AppComponent);
      document.body.appendChild(fixture.nativeElement);
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      const order = () => Array.from((el.querySelector('main.app') as HTMLElement).children).map((c) => c.tagName.toLowerCase());
      return { fixture, el, order };
    }

    async function settle(fixture: { detectChanges(): void; whenStable(): Promise<unknown> }) {
      for (let i = 0; i < 3; i++) {
        fixture.detectChanges();
        await fixture.whenStable();
      }
      fixture.detectChanges();
    }

    it('is shown directly under the header, as a status region, when the service wants it', () => {
      network.lockNotice.set(true);
      const { el, order } = render();
      expect(order()).toEqual(['app-header', 'app-lock-notice', 'app-kpi-cards', 'app-topology', 'app-device-table', 'footer']);
      expect(el.querySelector('main.app app-lock-notice [role="status"]')).not.toBeNull();
    });

    it('comes before the Outside banner', () => {
      network.lockNotice.set(true);
      network.place.set('outside');
      network.snapshot.set(makeOutsideSnapshot());
      const { order } = render();
      expect(order().slice(0, 4)).toEqual(['app-header', 'app-lock-notice', 'app-outside-banner', 'app-kpi-cards']);
    });

    it('is not shown when the service does not want it, and goes when that changes', () => {
      const { fixture, el } = render();
      expect(el.querySelector('app-lock-notice')).toBeNull();
      network.lockNotice.set(true);
      fixture.detectChanges();
      expect(el.querySelector('app-lock-notice')).not.toBeNull();
      // The owner switched the lock off in Settings.
      network.lockNotice.set(false);
      fixture.detectChanges();
      expect(el.querySelector('app-lock-notice')).toBeNull();
    });

    it('is not rendered while locked or while the lock is being checked', () => {
      network.lockNotice.set(true);
      network.access.set('locked');
      const { fixture, el } = render();
      expect(el.querySelector('app-lock-notice')).toBeNull();
      network.access.set('checking');
      fixture.detectChanges();
      expect(el.querySelector('app-lock-notice')).toBeNull();
    });

    it('is inert with the rest while a question dialog is open', () => {
      network.lockNotice.set(true);
      network.place.set('unknown');
      network.question.set(makeQuestion());
      const { el } = render();
      expect(el.querySelector('main.app[inert] app-lock-notice')).not.toBeNull();
    });

    it('Open Settings opens the Settings panel under the gear; the notice stays', async () => {
      network.lockNotice.set(true);
      const { fixture, el } = render();
      const open = Array.from(el.querySelectorAll<HTMLButtonElement>('app-lock-notice button')).find(
        (b) => b.textContent?.trim() === 'Open Settings',
      )!;
      open.focus();
      open.click();
      await settle(fixture);
      expect(el.querySelector('app-settings-menu app-settings-panel [role="dialog"]')).not.toBeNull();
      expect(el.querySelector('app-settings-menu button.icon-btn')?.getAttribute('aria-expanded')).toBe('true');
      expect(el.querySelector('app-lock-notice')).not.toBeNull();
    });

    it('the × removes it', async () => {
      network.lockNotice.set(true);
      network.hideLockNotice.mockImplementation(() => network.lockNotice.set(false));
      const { fixture, el } = render();
      (el.querySelector('app-lock-notice button.x') as HTMLButtonElement).click();
      await settle(fixture);
      expect(network.hideLockNotice).toHaveBeenCalledTimes(1);
      expect(el.querySelector('app-lock-notice')).toBeNull();
    });
  });

  describe('the network question', () => {
    function render() {
      const fixture = TestBed.createComponent(AppComponent);
      fixture.detectChanges();
      return { fixture, el: fixture.nativeElement as HTMLElement };
    }

    it('is shown over an inert dashboard while the place is unknown', () => {
      network.place.set('unknown');
      network.question.set(makeQuestion());
      const { el } = render();
      expect(el.querySelector('app-network-question [role="dialog"]')).not.toBeNull();
      expect(el.querySelector('main.app')?.hasAttribute('inert')).toBe(true);
    });

    it('is not shown at home, outside, or without a question', () => {
      const { fixture, el } = render();
      expect(el.querySelector('app-network-question')).toBeNull();
      expect(el.querySelector('main.app')?.hasAttribute('inert')).toBe(false);
      network.place.set('unknown');
      fixture.detectChanges();
      expect(el.querySelector('app-network-question')).toBeNull();
      network.question.set(makeQuestion());
      network.place.set('outside');
      fixture.detectChanges();
      expect(el.querySelector('app-network-question')).toBeNull();
      network.place.set('home');
      fixture.detectChanges();
      expect(el.querySelector('app-network-question')).toBeNull();
    });

    it('goes away and the dashboard is usable again once answered', () => {
      network.place.set('unknown');
      network.question.set(makeQuestion());
      const { fixture, el } = render();
      network.question.set(null);
      network.place.set('outside');
      fixture.detectChanges();
      expect(el.querySelector('app-network-question')).toBeNull();
      expect(el.querySelector('main.app')?.hasAttribute('inert')).toBe(false);
    });
  });

  describe('the second-network question', () => {
    afterEach(() => {
      document.body.innerHTML = '';
    });

    function render() {
      const fixture = TestBed.createComponent(AppComponent);
      document.body.appendChild(fixture.nativeElement);
      fixture.detectChanges();
      return { fixture, el: fixture.nativeElement as HTMLElement };
    }

    it('is shown over the home screen, which stays rendered behind an inert main', () => {
      network.place.set('home');
      network.snapshot.set(makeSnapshot({ devices: makeHomeDevices() }));
      network.secondNetwork.set(makeSecondNetwork());
      const { el } = render();
      expect(el.querySelector('app-second-network [role="dialog"]')).not.toBeNull();
      expect(el.querySelector('main.app')?.hasAttribute('inert')).toBe(true);
      expect(el.querySelector('app-device-table')).not.toBeNull();
      expect(el.querySelector('app-network-question')).toBeNull();
    });

    it('is not shown without a second network, outside, on an unknown network or while locked', () => {
      network.place.set('home');
      const { fixture, el } = render();
      expect(el.querySelector('app-second-network')).toBeNull();
      expect(el.querySelector('main.app')?.hasAttribute('inert')).toBe(false);
      network.secondNetwork.set(makeSecondNetwork());
      network.place.set('outside');
      fixture.detectChanges();
      expect(el.querySelector('app-second-network')).toBeNull();
      network.place.set('unknown');
      network.question.set(makeQuestion());
      fixture.detectChanges();
      expect(el.querySelector('app-second-network')).toBeNull();
      expect(el.querySelectorAll('[role="dialog"]').length).toBe(1);
      network.question.set(null);
      network.place.set('home');
      network.access.set('locked');
      fixture.detectChanges();
      expect(el.querySelector('app-second-network')).toBeNull();
    });

    it('goes away once answered and the dashboard is usable again', () => {
      network.place.set('home');
      network.secondNetwork.set(makeSecondNetwork());
      const { fixture, el } = render();
      network.secondNetwork.set(null);
      fixture.detectChanges();
      expect(el.querySelector('app-second-network')).toBeNull();
      expect(el.querySelector('main.app')?.hasAttribute('inert')).toBe(false);
    });
  });

  describe('focus after the question or the banner closes', () => {
    afterEach(() => {
      document.body.innerHTML = '';
    });

    function attach() {
      const fixture = TestBed.createComponent(AppComponent);
      document.body.appendChild(fixture.nativeElement);
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      const rescan = () => el.querySelector('button.rescan') as HTMLButtonElement;
      const clean = (s: string | null | undefined) => s?.replace(/\s+/g, ' ').trim() ?? '';
      const button = (text: string) =>
        Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find((b) => clean(b.textContent) === text);
      return { fixture, el, rescan, button };
    }

    async function settle(fixture: { detectChanges(): void; whenStable(): Promise<unknown> }) {
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      await fixture.whenStable();
    }

    function ask() {
      network.place.set('unknown');
      network.question.set(makeQuestion());
    }

    it('a tick that finds the PC at home closes the question: focus goes to Rescan Network', async () => {
      ask();
      const { fixture, el, rescan } = attach();
      await settle(fixture);
      expect(el.querySelector('[role="dialog"]')?.contains(document.activeElement)).toBe(true);
      network.question.set(null);
      network.place.set('home');
      network.snapshot.set(makeSnapshot());
      await settle(fixture);
      expect(el.querySelector('app-network-question')).toBeNull();
      expect(document.activeElement).toBe(rescan());
    });

    it('a choice closes the question: focus goes to Rescan Network once its scan has finished', async () => {
      ask();
      network.answerNetwork.mockImplementation(() => {
        network.question.set(null);
        network.place.set('home');
        network.scanning.set(true);
        return Promise.resolve();
      });
      const { fixture, el, rescan } = attach();
      await settle(fixture);
      (el.querySelector('button.choice:not(.out)') as HTMLButtonElement).click();
      expect(network.answerNetwork).toHaveBeenCalledWith('home', expect.anything());
      await settle(fixture);
      // the button is disabled while the scan runs: focus waits for it
      expect(rescan().disabled).toBe(true);
      expect(document.activeElement).not.toBe(rescan());
      network.scanning.set(false);
      network.snapshot.set(makeSnapshot());
      await settle(fixture);
      expect(document.activeElement).toBe(rescan());
    });

    it('Outside as the choice: focus goes to Rescan Network too', async () => {
      ask();
      network.answerNetwork.mockImplementation(() => {
        network.question.set(null);
        network.place.set('outside');
        return Promise.resolve();
      });
      const { fixture, el, rescan } = attach();
      await settle(fixture);
      (el.querySelector('button.choice.out') as HTMLButtonElement).click();
      expect(network.answerNetwork).toHaveBeenCalledWith('outside', expect.anything());
      await settle(fixture);
      expect(document.activeElement).toBe(rescan());
    });

    it('focus is not moved at start, when no question was open', async () => {
      const { fixture } = attach();
      await settle(fixture);
      network.place.set('home');
      network.snapshot.set(makeSnapshot());
      await settle(fixture);
      expect(document.activeElement).toBe(document.body);
      // an unknown place without a question opens nothing, so nothing closes either
      network.place.set('unknown');
      await settle(fixture);
      network.place.set('home');
      await settle(fixture);
      expect(document.activeElement).toBe(document.body);
    });

    function outside() {
      network.place.set('outside');
      network.snapshot.set(makeOutsideSnapshot());
    }

    it('banner: after Cancel focus returns to This is my home network', async () => {
      outside();
      const { fixture, button } = attach();
      button('This is my home network')!.click();
      await settle(fixture);
      button('Cancel')!.click();
      await settle(fixture);
      expect(document.activeElement).toBe(button('This is my home network'));
    });

    it('banner: after a successful Yes the banner goes and focus goes to Rescan Network', async () => {
      outside();
      network.answerNetwork.mockImplementation(() => {
        network.place.set('home');
        network.snapshot.set(makeSnapshot());
        return Promise.resolve();
      });
      const { fixture, el, rescan, button } = attach();
      button('This is my home network')!.click();
      await settle(fixture);
      button('Yes, this is home')!.click();
      await settle(fixture);
      expect(el.querySelector('app-outside-banner')).toBeNull();
      expect(document.activeElement).toBe(rescan());
    });

    it('banner: after a failed Yes the banner stays and focus stays in it, never on Rescan Network', async () => {
      outside();
      network.answerNetwork.mockImplementation(() => {
        network.answerError.set('Could not save your choice. Try again.');
        return Promise.resolve();
      });
      const { fixture, el, rescan, button } = attach();
      button('This is my home network')!.click();
      await settle(fixture);
      button('Yes, this is home')!.click();
      await settle(fixture);
      expect(el.querySelector('app-outside-banner .banner')?.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).not.toBe(rescan());
    });

    it('a banner that goes because the PC moved home (no answer given) does not move focus', async () => {
      outside();
      const { fixture } = attach();
      await settle(fixture);
      network.place.set('home');
      network.snapshot.set(makeSnapshot());
      await settle(fixture);
      expect(document.activeElement).toBe(document.body);
    });
  });
});
