import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { NetworkFacts, NetworkQuestion } from '../core/models';
import { NetworkService } from '../core/network.service';
import { makeFakeNetwork, makeNewRouterQuestion, makeQuestion } from '../testing-fixtures';
import { IconComponent } from '../ui/icon.component';
import { NetworkQuestionComponent } from './network-question.component';

const FINE =
  'Outside: one scan when you choose and when you press Rescan. Ping is available. ' +
  'No automatic scanning, no Wake-on-LAN, nothing saved.';

describe('NetworkQuestionComponent', () => {
  let network: ReturnType<typeof makeFakeNetwork>;
  let fixture: ComponentFixture<NetworkQuestionComponent>;
  let el: HTMLElement;

  beforeEach(() => {
    network = makeFakeNetwork();
    TestBed.configureTestingModule({ providers: [{ provide: NetworkService, useValue: network }] });
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  function open(question: NetworkQuestion): void {
    network.place.set('unknown');
    network.question.set(question);
    fixture = TestBed.createComponent(NetworkQuestionComponent);
    document.body.appendChild(fixture.nativeElement);
    fixture.detectChanges();
    el = fixture.nativeElement as HTMLElement;
  }

  function withFacts(over: Partial<NetworkFacts>, q: Partial<NetworkQuestion> = {}): NetworkQuestion {
    return makeQuestion({ facts: { ...makeQuestion().facts, ...over }, ...q });
  }

  const dialog = () => el.querySelector('[role="dialog"]') as HTMLElement;
  const title = () => el.querySelector('#' + dialog().getAttribute('aria-labelledby'))?.textContent?.trim();
  const line = () => el.querySelector('.modal > p')?.textContent?.replace(/\s+/g, ' ').trim();
  const rows = () =>
    Array.from(el.querySelectorAll('.facts > div')).map((r) => {
      const [k, v] = Array.from(r.children) as HTMLElement[];
      return [k.textContent?.trim(), v.textContent?.replace(/\s+/g, ' ').trim()];
    });
  const value = (key: string) =>
    Array.from(el.querySelectorAll('.facts > div'))
      .find((r) => r.children[0].textContent?.trim() === key)
      ?.children[1] as HTMLElement | undefined;
  const choices = () => Array.from(el.querySelectorAll('button.choice')) as HTMLButtonElement[];
  const home = () => choices()[0];
  const outside = () => choices()[1];
  const label = (b: HTMLButtonElement) => b.querySelector('b')?.textContent?.trim();
  const small = (b: HTMLButtonElement) => b.querySelector('small')?.textContent?.trim();
  const titleIcon = () =>
    fixture.debugElement.query(By.css('.modal h2')).query(By.directive(IconComponent)).componentInstance as IconComponent;
  const choiceIcon = (b: HTMLButtonElement) =>
    fixture.debugElement
      .queryAll(By.css('button.choice'))
      .find((d) => d.nativeElement === b)!
      .query(By.directive(IconComponent)).componentInstance as IconComponent;

  function key(k: string, shift = false): KeyboardEvent {
    const event = new KeyboardEvent('keydown', { key: k, shiftKey: shift, bubbles: true, cancelable: true });
    (document.activeElement ?? dialog()).dispatchEvent(event);
    fixture.detectChanges();
    return event;
  }

  describe('normal variant', () => {
    beforeEach(() => open(makeQuestion()));

    it('is a modal dialog labelled by its title', () => {
      expect(dialog().getAttribute('aria-modal')).toBe('true');
      expect(title()).toBe('A network the app has not seen before');
      expect(line()).toBe('Nothing is scanned or saved until you choose.');
      expect(titleIcon().name()).toBe('wifi');
      expect(el.querySelector('.veil')).not.toBeNull();
    });

    it('lists the facts of an open café Wi-Fi', () => {
      expect(rows()).toEqual([
        ['Network', 'CoffeeCorner_Guest · Wi-Fi'],
        ['Router', '10.0.0.1'],
        ['Wi-Fi security', 'Open · no password'],
        ['Windows treats it as', 'Public network'],
      ]);
      expect(value('Network')!.querySelector('bdi')?.textContent).toBe('CoffeeCorner_Guest');
      expect(value('Router')!.classList).toContain('mono');
      expect(value('Wi-Fi security')!.classList).toContain('warn');
      expect(value('Windows treats it as')!.classList).toContain('warn');
    });

    it('asks where you are with two real buttons; Outside is highlighted', () => {
      expect(el.querySelector('.q')?.textContent?.trim()).toBe('Where are you?');
      expect(choices().length).toBe(2);
      expect(choices().every((b) => b.type === 'button')).toBe(true);
      expect(label(home())).toBe('At home');
      expect(small(home())).toBe('This is my network. Remember it and keep track of its devices.');
      expect(label(outside())).toBe('Outside');
      expect(small(outside())).toBe('Show who is on this network now. Save nothing.');
      expect(outside().classList).toContain('rec');
      expect(outside().classList).toContain('out');
      expect(home().classList).not.toContain('rec');
      expect(home().disabled).toBe(false);
      expect(choiceIcon(home()).name()).toBe('trust');
      expect(choiceIcon(outside()).name()).toBe('globe');
    });

    it('shows the fine print', () => {
      expect(el.querySelector('.fine')?.textContent?.trim()).toBe(FINE);
    });

    it('At home answers home with the router that was shown', () => {
      home().click();
      expect(network.answerNetwork).toHaveBeenCalledExactlyOnceWith('home', 'BB:BB:BB:00:00:01');
    });

    it('Outside answers outside with the router that was shown', () => {
      outside().click();
      expect(network.answerNetwork).toHaveBeenCalledExactlyOnceWith('outside', 'BB:BB:BB:00:00:01');
    });
  });

  describe('looksLikeHome variant', () => {
    beforeEach(() => open(makeNewRouterQuestion()));

    it('asks whether this is home and counts the known devices', () => {
      expect(title()).toBe('Is this your home network?');
      expect(line()).toBe('The router is new to the app, but 7 of your 8 known devices are here.');
      expect(titleIcon().name()).toBe('router');
    });

    it('lists the facts of a cable network with a known router maker', () => {
      expect(rows()).toEqual([
        ['Network', 'Cable'],
        ['Router', '192.168.50.1'],
        ['Router maker', 'Example Routers Ltd.'],
        ['Windows treats it as', 'Private network'],
      ]);
      expect(value('Windows treats it as')!.classList).toContain('ok');
    });

    it('highlights "At home · new router"', () => {
      expect(label(home())).toBe('At home · new router');
      expect(small(home())).toBe('Keep my devices and their names. Remember this router.');
      expect(home().classList).toContain('rec');
      expect(outside().classList).not.toContain('rec');
    });

    it('the first choice answers home with the new router', () => {
      home().click();
      expect(network.answerNetwork).toHaveBeenCalledExactlyOnceWith('home', 'CC:CC:CC:00:00:01');
    });
  });

  describe('fact rows', () => {
    it('a Wi-Fi without a readable name reads "Wi-Fi"', () => {
      open(withFacts({ name: null }));
      expect(rows()[0]).toEqual(['Network', 'Wi-Fi']);
      expect(value('Network')!.querySelector('bdi')).toBeNull();
    });

    it('another connection kind without a name reads "Other connection"', () => {
      open(withFacts({ name: null, connection: 'other', wifiSecurity: null }));
      expect(rows()[0]).toEqual(['Network', 'Other connection']);
    });

    it('a router without an address reads "Unknown", not in the mono style', () => {
      open(withFacts({ gatewayIp: null }));
      expect(value('Router')!.textContent?.trim()).toBe('Unknown');
      expect(value('Router')!.classList).not.toContain('mono');
    });

    it('leaves out the router maker, Wi-Fi security and Windows rows when they are not known', () => {
      open(withFacts({ gatewayVendor: null, wifiSecurity: null, windowsCategory: null }));
      expect(rows().map((r) => r[0])).toEqual(['Network', 'Router']);
    });

    it('shows Wi-Fi security only on Wi-Fi', () => {
      open(withFacts({ connection: 'wired', name: null, wifiSecurity: 'open' }));
      expect(value('Wi-Fi security')).toBeUndefined();
    });

    it('a protected Wi-Fi and a domain network', () => {
      open(withFacts({ wifiSecurity: 'secured', windowsCategory: 'domain' }));
      expect(value('Wi-Fi security')!.textContent?.trim()).toBe('Password protected');
      expect(value('Wi-Fi security')!.classList).not.toContain('warn');
      expect(value('Windows treats it as')!.textContent?.trim()).toBe('Domain network');
      expect(value('Windows treats it as')!.className).toBe('');
    });

    it('renders a network name as text, never as HTML', () => {
      open(withFacts({ name: '<img src=x onerror=alert(1)>קפה' }));
      const bdi = value('Network')!.querySelector('bdi')!;
      expect(bdi.textContent).toBe('<img src=x onerror=alert(1)>קפה');
      expect(bdi.querySelector('img')).toBeNull();
    });
  });

  describe('the internet line', () => {
    it('"Same as your home" in the ok colour, after the router rows and before Wi-Fi security', () => {
      open(withFacts({ gatewayVendor: 'Example Routers Ltd.' }, { internetLine: 'same' }));
      expect(rows()).toEqual([
        ['Network', 'CoffeeCorner_Guest · Wi-Fi'],
        ['Router', '10.0.0.1'],
        ['Router maker', 'Example Routers Ltd.'],
        ['Internet line', 'Same as your home'],
        ['Wi-Fi security', 'Open · no password'],
        ['Windows treats it as', 'Public network'],
      ]);
      expect(value('Internet line')!.className).toBe('ok');
    });

    it('"Different from your home" is plain', () => {
      open(makeQuestion({ internetLine: 'different' }));
      expect(rows().map((r) => r[0])).toEqual(['Network', 'Router', 'Internet line', 'Wi-Fi security', 'Windows treats it as']);
      expect(value('Internet line')!.textContent?.trim()).toBe('Different from your home');
      expect(value('Internet line')!.className).toBe('');
    });

    it('no row when it is not known', () => {
      open(makeQuestion({ internetLine: 'unknown' }));
      expect(value('Internet line')).toBeUndefined();
    });

    it('a new router on the same internet line says so (bold part as in the mockup)', () => {
      open(makeNewRouterQuestion({ looksLikeHomeReason: 'line', internetLine: 'same' }));
      expect(title()).toBe('Is this your home network?');
      expect(line()).toBe("The router is new to the app, but the internet line is the same as your home's.");
      expect(el.querySelector('.modal > p b')?.textContent).toBe("internet line is the same as your home's");
      expect(rows()).toEqual([
        ['Network', 'Cable'],
        ['Router', '192.168.50.1'],
        ['Router maker', 'Example Routers Ltd.'],
        ['Internet line', 'Same as your home'],
        ['Windows treats it as', 'Private network'],
      ]);
      expect(label(home())).toBe('At home · new router');
      expect(home().classList).toContain('rec');
      expect(outside().classList).not.toContain('rec');
    });

    it('a new router found by the known devices keeps the devices sentence', () => {
      open(makeNewRouterQuestion({ looksLikeHomeReason: 'devices', internetLine: 'different' }));
      expect(line()).toBe('The router is new to the app, but 7 of your 8 known devices are here.');
      expect(value('Internet line')!.textContent?.trim()).toBe('Different from your home');
    });
  });

  describe('a router the owner forgot', () => {
    const REMOVED = 'You removed this router from your home earlier.';

    it('same internet line + forgotten: the removed sentence, no bold part, label "At home"', () => {
      open(makeNewRouterQuestion({ looksLikeHomeReason: 'line', internetLine: 'same', routerForgotten: true }));
      expect(title()).toBe('Is this your home network?');
      expect(line()).toBe(REMOVED);
      expect(el.querySelector('.modal > p b')).toBeNull();
      expect(label(home())).toBe('At home');
      expect(small(home())).toBe('Keep my devices and their names. Remember this router.');
      expect(home().classList).toContain('rec');
      expect(outside().classList).not.toContain('rec');
      expect(label(outside())).toBe('Outside');
      expect(el.querySelector('.fine')?.textContent?.trim()).toBe(FINE);
    });

    it('known devices + forgotten: the removed sentence, no bold part, label "At home"', () => {
      open(makeNewRouterQuestion({ looksLikeHomeReason: 'devices', routerForgotten: true }));
      expect(title()).toBe('Is this your home network?');
      expect(line()).toBe(REMOVED);
      expect(el.querySelector('.modal > p b')).toBeNull();
      expect(label(home())).toBe('At home');
      expect(home().classList).toContain('rec');
    });

    it('same internet line, not forgotten: unchanged', () => {
      open(makeNewRouterQuestion({ looksLikeHomeReason: 'line', internetLine: 'same', routerForgotten: false }));
      expect(line()).toBe("The router is new to the app, but the internet line is the same as your home's.");
      expect(label(home())).toBe('At home · new router');
    });

    it('known devices, not forgotten: unchanged', () => {
      open(makeNewRouterQuestion({ looksLikeHomeReason: 'devices', routerForgotten: false }));
      expect(line()).toBe('The router is new to the app, but 7 of your 8 known devices are here.');
      expect(label(home())).toBe('At home · new router');
    });

    it('the other variant, not forgotten: keeps its heading, icon and sentence', () => {
      open(makeQuestion({ routerForgotten: false }));
      expect(title()).toBe('A network the app has not seen before');
      expect(titleIcon().name()).toBe('wifi');
      expect(line()).toBe('Nothing is scanned or saved until you choose.');
    });

    it('the other variant, forgotten: the home heading, its icon and the removed sentence', () => {
      open(makeNewRouterQuestion());
      const homeIcon = titleIcon().name();
      fixture.destroy();
      document.body.innerHTML = '';

      open(makeQuestion({ routerForgotten: true }));
      expect(title()).toBe('Is this your home network?');
      expect(titleIcon().name()).toBe(homeIcon);
      expect(titleIcon().name()).toBe('router');
      expect(line()).toBe(REMOVED);
    });

    it('the other variant, forgotten: everything else equals the not-forgotten question', () => {
      const snapshot = () => ({
        rows: rows(),
        labels: choices().map((b) => [label(b), small(b)]),
        rec: choices().map((b) => b.classList.contains('rec')),
        fine: el.querySelector('.fine')?.textContent?.trim(),
      });
      open(makeQuestion({ routerForgotten: false }));
      const before = snapshot();
      fixture.destroy();
      document.body.innerHTML = '';

      open(makeQuestion({ routerForgotten: true }));
      expect(snapshot()).toEqual(before);
      expect(label(home())).toBe('At home');
      expect(small(home())).toBe('This is my network. Remember it and keep track of its devices.');
      expect(outside().classList).toContain('rec');
      expect(home().classList).not.toContain('rec');
    });
  });

  describe('a router that did not identify itself', () => {
    const noMac = (q: NetworkQuestion) =>
      ({ ...q, canRemember: false, facts: { ...q.facts, gatewayMac: null } }) satisfies NetworkQuestion;

    it('disables At home with its reason and highlights Outside', () => {
      open(noMac(makeQuestion()));
      expect(home().disabled).toBe(true);
      expect(small(home())).toBe('This network cannot be remembered: its router did not identify itself.');
      expect(outside().classList).toContain('rec');
      expect(home().classList).not.toContain('rec');
    });

    it('also when the network looks like home', () => {
      open(noMac(makeNewRouterQuestion()));
      expect(home().disabled).toBe(true);
      expect(home().classList).not.toContain('rec');
      expect(outside().classList).toContain('rec');
    });

    it('Outside sends no router MAC', () => {
      open(noMac(makeQuestion()));
      outside().click();
      expect(network.answerNetwork).toHaveBeenCalledExactlyOnceWith('outside', null);
    });
  });

  describe('focus and keyboard', () => {
    it('moves focus to the dialog itself when it opens, not to a choice', async () => {
      open(makeQuestion());
      await fixture.whenStable();
      expect(document.activeElement).toBe(dialog());
      expect(dialog().getAttribute('tabindex')).toBe('-1');
    });

    it('a question refreshed while open does not move focus', async () => {
      open(makeQuestion());
      await fixture.whenStable();
      outside().focus();
      const focused = document.activeElement;
      expect(focused).toBe(outside());
      network.question.set(withFacts({ name: 'Airport_Free', gatewayMac: 'DD:DD:DD:00:00:01' }));
      fixture.detectChanges();
      await fixture.whenStable();
      expect(rows()[0][1]).toContain('Airport_Free');
      expect(document.activeElement).toBe(focused);
    });

    it('Tab and Shift+Tab cycle among the choices and never leave the dialog', async () => {
      open(makeQuestion());
      await fixture.whenStable();
      expect(key('Tab').defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(home());
      key('Tab');
      expect(document.activeElement).toBe(outside());
      key('Tab');
      expect(document.activeElement).toBe(home());
      key('Tab', true);
      expect(document.activeElement).toBe(outside());
      dialog().focus();
      key('Tab', true);
      expect(document.activeElement).toBe(outside());
    });

    it('skips a disabled At home', async () => {
      open({ ...makeQuestion(), canRemember: false });
      await fixture.whenStable();
      key('Tab');
      expect(document.activeElement).toBe(outside());
      key('Tab');
      expect(document.activeElement).toBe(outside());
    });

    it('Escape and a click on the veil do nothing', async () => {
      open(makeQuestion());
      await fixture.whenStable();
      expect(key('Escape').defaultPrevented).toBe(true);
      (el.querySelector('.veil') as HTMLElement).click();
      fixture.detectChanges();
      expect(dialog()).not.toBeNull();
      expect(network.answerNetwork).not.toHaveBeenCalled();
    });
  });

  describe('while answering and after a failure', () => {
    it('disables both choices while the answer is in flight, keeping focus in the dialog', async () => {
      open(makeQuestion());
      await fixture.whenStable();
      outside().focus();
      outside().click();
      network.answering.set(true);
      fixture.detectChanges();
      expect(home().disabled).toBe(true);
      expect(outside().disabled).toBe(true);
      expect(document.activeElement).toBe(dialog());
      expect(key('Tab').defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(dialog());
    });

    it('shows the failure line in a polite live region', () => {
      open(makeQuestion());
      const status = el.querySelector('[role="status"]') as HTMLElement;
      expect(status.getAttribute('aria-live')).toBe('polite');
      expect(status.textContent?.trim()).toBe('');
      network.answerError.set('Could not save your choice. Try again.');
      fixture.detectChanges();
      expect(status.textContent?.trim()).toBe('Could not save your choice. Try again.');
      expect(home().disabled).toBe(false);
    });
  });
});
