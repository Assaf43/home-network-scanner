import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FocusService } from '../core/focus.service';
import { SecondNetworkQuestion } from '../core/models';
import { NetworkService } from '../core/network.service';
import { makeFakeNetwork, makeQuestion, makeSecondNetwork } from '../testing-fixtures';
import { IconComponent } from '../ui/icon.component';
import { SecondNetworkComponent } from './second-network.component';

describe('SecondNetworkComponent', () => {
  let network: ReturnType<typeof makeFakeNetwork>;
  let fixture: ComponentFixture<SecondNetworkComponent>;
  let el: HTMLElement;

  beforeEach(() => {
    network = makeFakeNetwork();
    TestBed.configureTestingModule({ providers: [{ provide: NetworkService, useValue: network }] });
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  function open(second: SecondNetworkQuestion = makeSecondNetwork()): void {
    network.place.set('home');
    network.secondNetwork.set(second);
    fixture = TestBed.createComponent(SecondNetworkComponent);
    document.body.appendChild(fixture.nativeElement);
    fixture.detectChanges();
    el = fixture.nativeElement as HTMLElement;
  }

  const dialog = () => el.querySelector('[role="dialog"]') as HTMLElement;
  const title = () => el.querySelector('#' + dialog().getAttribute('aria-labelledby'))?.textContent?.trim();
  const line = () => el.querySelector('#' + dialog().getAttribute('aria-describedby'))?.textContent?.trim();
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
  const yes = () => choices()[0];
  const no = () => choices()[1];
  const label = (b: HTMLButtonElement) => b.querySelector('b')?.textContent?.trim();
  const small = (b: HTMLButtonElement) => b.querySelector('small')?.textContent?.trim();
  const icon = (selector: string, index = 0) =>
    fixture.debugElement.queryAll(By.css(selector))[index].query(By.directive(IconComponent)).componentInstance as IconComponent;

  function key(k: string, shift = false): KeyboardEvent {
    const event = new KeyboardEvent('keydown', { key: k, shiftKey: shift, bubbles: true, cancelable: true });
    (document.activeElement ?? dialog()).dispatchEvent(event);
    fixture.detectChanges();
    return event;
  }

  it('is a modal dialog with the title and the sentence', () => {
    open();
    expect(dialog().getAttribute('aria-modal')).toBe('true');
    expect(dialog().getAttribute('tabindex')).toBe('-1');
    expect(title()).toBe('Add this second network to your home?');
    expect(line()).toBe(
      'This PC is also connected to another network. The app could not prove on its own that it belongs to your home.',
    );
    expect(icon('.modal h2').name()).toBe('wifi');
    expect(el.querySelector('.veil')).not.toBeNull();
    expect(el.querySelector('.q')).toBeNull();
  });

  it('says the owner removed this network when its router is forgotten; the rest is unchanged', () => {
    open(makeSecondNetwork({ routerForgotten: true }));
    expect(line()).toBe('This PC is also connected to another network. You removed this network from your home earlier.');
    expect(title()).toBe('Add this second network to your home?');
    expect(label(yes())).toBe('Yes, it is part of my home');
    expect(label(no())).toBe('No, ignore it');
    expect(no().classList).toContain('rec');
    // and back when it is not forgotten
    network.secondNetwork.set(makeSecondNetwork({ routerForgotten: false }));
    fixture.detectChanges();
    expect(line()).toBe(
      'This PC is also connected to another network. The app could not prove on its own that it belongs to your home.',
    );
  });

  it('lists the facts of that network', () => {
    open();
    expect(rows()).toEqual([
      ['Network', 'UpstairsNet · Wi-Fi'],
      ['Router', '192.168.1.1'],
      ['Internet line', 'Different from your home'],
      ['Your main router seen there', 'No'],
    ]);
    expect(value('Network')!.querySelector('bdi')?.textContent).toBe('UpstairsNet');
    expect(value('Router')!.classList).toContain('mono');
    expect(value('Internet line')!.className).toBe('');
    expect(value('Your main router seen there')!.className).toBe('');
  });

  it('says Yes when the main router is seen there (a router the owner forgot)', () => {
    open(makeSecondNetwork({ mainRouterSeen: true }));
    expect(value('Your main router seen there')!.textContent?.trim()).toBe('Yes');
    expect(value('Your main router seen there')!.className).toBe('');
  });

  it('the same internet line reads "Same as your home" in the ok colour', () => {
    open(makeSecondNetwork({ internetLine: 'same' }));
    expect(value('Internet line')!.textContent?.trim()).toBe('Same as your home');
    expect(value('Internet line')!.className).toBe('ok');
  });

  it('no Internet line row when it is not known', () => {
    open(makeSecondNetwork({ internetLine: 'unknown' }));
    expect(rows().map((r) => r[0])).toEqual(['Network', 'Router', 'Your main router seen there']);
  });

  it('builds the Network fact like the first dialog: cable, no name, other kinds', () => {
    open(makeSecondNetwork({ connection: 'wired', name: null }));
    expect(rows()[0]).toEqual(['Network', 'Cable']);
    expect(value('Network')!.querySelector('bdi')).toBeNull();
    network.secondNetwork.set(makeSecondNetwork({ name: null }));
    fixture.detectChanges();
    expect(rows()[0]).toEqual(['Network', 'Wi-Fi']);
    network.secondNetwork.set(makeSecondNetwork({ connection: 'other', name: null }));
    fixture.detectChanges();
    expect(rows()[0]).toEqual(['Network', 'Other connection']);
  });

  it('a router without an address reads "Unknown", not in the mono style', () => {
    open(makeSecondNetwork({ gatewayIp: null }));
    expect(value('Router')!.textContent?.trim()).toBe('Unknown');
    expect(value('Router')!.classList).not.toContain('mono');
  });

  it('renders a network name as text, never as HTML', () => {
    open(makeSecondNetwork({ name: '<img src=x onerror=alert(1)>רשת' }));
    const bdi = value('Network')!.querySelector('bdi')!;
    expect(bdi.textContent).toBe('<img src=x onerror=alert(1)>רשת');
    expect(bdi.querySelector('img')).toBeNull();
  });

  it('offers Yes and No as two real buttons with their lines and icons', () => {
    open();
    expect(choices().length).toBe(2);
    expect(choices().every((b) => b.type === 'button')).toBe(true);
    expect(label(yes())).toBe('Yes, it is part of my home');
    expect(small(yes())).toBe('Scan it together with my home network and remember its router.');
    expect(label(no())).toBe('No, ignore it');
    expect(small(no())).toBe('Do not scan it and do not save anything about it.');
    expect(icon('button.choice', 0).name()).toBe('trust');
    expect(icon('button.choice', 1).name()).toBe('ban');
    expect(choices().some((b) => b.classList.contains('out'))).toBe(false);
  });

  it('highlights No unless the internet line is the same', () => {
    open(makeSecondNetwork({ internetLine: 'different' }));
    expect(no().classList).toContain('rec');
    expect(yes().classList).not.toContain('rec');
    network.secondNetwork.set(makeSecondNetwork({ internetLine: 'unknown' }));
    fixture.detectChanges();
    expect(no().classList).toContain('rec');
    expect(yes().classList).not.toContain('rec');
  });

  it('highlights Yes when the internet line is the same', () => {
    open(makeSecondNetwork({ internetLine: 'same' }));
    expect(yes().classList).toContain('rec');
    expect(no().classList).not.toContain('rec');
  });

  it('Yes and No answer with include true and false', () => {
    open();
    yes().click();
    expect(network.answerSecondNetwork).toHaveBeenCalledExactlyOnceWith(true);
    network.answerSecondNetwork.mockClear();
    no().click();
    expect(network.answerSecondNetwork).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('disables both choices while the answer is in flight, keeping focus in the dialog', async () => {
    open();
    await fixture.whenStable();
    no().focus();
    no().click();
    network.answeringSecond.set(true);
    fixture.detectChanges();
    expect(yes().disabled).toBe(true);
    expect(no().disabled).toBe(true);
    expect(document.activeElement).toBe(dialog());
    expect(key('Tab').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(dialog());
    network.answerSecondNetwork.mockClear();
    yes().click();
    expect(network.answerSecondNetwork).not.toHaveBeenCalled();
  });

  describe('focus and keyboard', () => {
    it('focuses the dialog itself when it opens, not a choice: No highlighted', async () => {
      open();
      await fixture.whenStable();
      expect(document.activeElement).toBe(dialog());
    });

    it('focuses the dialog itself when it opens, not a choice: Yes highlighted', async () => {
      open(makeSecondNetwork({ internetLine: 'same' }));
      await fixture.whenStable();
      expect(document.activeElement).toBe(dialog());
    });

    it('Enter and Space pressed right after opening do not answer', async () => {
      open(makeSecondNetwork({ internetLine: 'same' }));
      await fixture.whenStable();
      expect(key('Enter').defaultPrevented).toBe(false);
      expect(key(' ').defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(dialog());
      expect(network.answerSecondNetwork).not.toHaveBeenCalled();
    });

    it('Tab and Shift+Tab cycle among the choices and never leave the dialog', async () => {
      open();
      await fixture.whenStable();
      expect(key('Tab').defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(yes());
      key('Tab');
      expect(document.activeElement).toBe(no());
      key('Tab', true);
      expect(document.activeElement).toBe(yes());
      key('Tab', true);
      expect(document.activeElement).toBe(no());
    });

    it('Escape and a click on the veil do nothing', async () => {
      open();
      await fixture.whenStable();
      expect(key('Escape').defaultPrevented).toBe(true);
      (el.querySelector('.veil') as HTMLElement).click();
      fixture.detectChanges();
      expect(dialog()).not.toBeNull();
      expect(network.answerSecondNetwork).not.toHaveBeenCalled();
    });

    it('a question refreshed while open does not move focus', async () => {
      open();
      await fixture.whenStable();
      yes().focus();
      network.secondNetwork.set(makeSecondNetwork({ name: 'Renamed' }));
      fixture.detectChanges();
      await fixture.whenStable();
      expect(rows()[0][1]).toContain('Renamed');
      expect(document.activeElement).toBe(yes());
    });

    it('asks for focus on Rescan Network when it closes', () => {
      open();
      const focus = TestBed.inject(FocusService);
      expect(focus.rescanWanted()).toBe(false);
      fixture.destroy();
      expect(focus.rescanWanted()).toBe(true);
    });

    it('not when the first question took over', () => {
      open();
      const focus = TestBed.inject(FocusService);
      network.place.set('unknown');
      network.question.set(makeQuestion());
      expect(network.asking()).toBe(true);
      fixture.destroy();
      expect(focus.rescanWanted()).toBe(false);
    });
  });
});
