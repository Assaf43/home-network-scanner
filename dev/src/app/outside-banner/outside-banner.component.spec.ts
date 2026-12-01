import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { NetworkService } from '../core/network.service';
import { makeFakeNetwork, makeOutsideSnapshot, makeQuestion } from '../testing-fixtures';
import { OutsideBannerComponent } from './outside-banner.component';

const SENTENCE =
  'You are outside your home network. This is a live look only: these devices are not saved, not marked as new, and your home list is untouched.';

describe('OutsideBannerComponent', () => {
  let network: ReturnType<typeof makeFakeNetwork>;

  beforeEach(() => {
    network = makeFakeNetwork();
    network.place.set('outside');
    network.snapshot.set(makeOutsideSnapshot());
    TestBed.configureTestingModule({ providers: [{ provide: NetworkService, useValue: network }] });
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  function render() {
    const fixture = TestBed.createComponent(OutsideBannerComponent);
    document.body.appendChild(fixture.nativeElement);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const clean = (s: string | null | undefined) => s?.replace(/\s+/g, ' ').trim() ?? '';
    const button = (text: string) =>
      Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find((b) => clean(b.textContent) === text);
    const err = () => el.querySelector('.err') as HTMLElement;
    return { fixture, el, clean, button, err };
  }

  async function settle(fixture: { detectChanges(): void; whenStable(): Promise<unknown> }) {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  it('says where you are, with the bold first sentence and the alert icon', () => {
    const { el, clean } = render();
    const banner = el.querySelector('.banner') as HTMLElement;
    expect(clean(banner.querySelector('.txt')?.textContent)).toBe(SENTENCE);
    expect(clean(banner.querySelector('.txt b')?.textContent)).toBe('You are outside your home network.');
    expect(banner.querySelector('.line > app-icon svg.i')).not.toBeNull();
  });

  it('is a named group, not a landmark', () => {
    const { el } = render();
    const banner = el.querySelector('.banner') as HTMLElement;
    expect(banner.getAttribute('role')).toBe('group');
    expect(banner.getAttribute('aria-label')).toBe('Outside view');
    expect(el.querySelector('section, aside, nav, [role="region"], [role="complementary"]')).toBeNull();
  });

  it('offers This is my home network as a small ghost button with the trust icon', () => {
    const { button } = render();
    const btn = button('This is my home network')!;
    expect(btn).toBeDefined();
    expect(btn.type).toBe('button');
    expect([...btn.classList].sort()).toEqual(['btn', 'ghost', 'sm', 'sp']);
    expect(btn.querySelector('svg.i')).not.toBeNull();
    expect(network.answerNetwork).not.toHaveBeenCalled();
  });

  it('hides the button when the router gave no MAC (the network cannot be remembered)', () => {
    network.snapshot.set(makeOutsideSnapshot({ network: { ...makeQuestion().facts, gatewayMac: null } }));
    const { el, clean, button } = render();
    expect(button('This is my home network')).toBeUndefined();
    expect(el.querySelectorAll('button').length).toBe(0);
    expect(clean(el.querySelector('.txt')?.textContent)).toBe(SENTENCE);
  });

  it('without an Outside snapshot yet the sentence shows, but not the button (no gateway MAC)', () => {
    network.snapshot.set(null);
    const { el, clean, button } = render();
    expect(clean(el.querySelector('.txt')?.textContent)).toBe(SENTENCE);
    expect(button('This is my home network')).toBeUndefined();
  });

  it('asks in place, and focus goes to Cancel', async () => {
    const { fixture, el, clean, button } = render();
    button('This is my home network')!.click();
    await settle(fixture);
    expect(button('This is my home network')).toBeUndefined();
    expect(clean(el.querySelector('.ask .q')?.textContent)).toBe('Remember this network as home?');
    expect(button('Yes, this is home')).toBeDefined();
    expect(button('Cancel')).toBeDefined();
    expect(document.activeElement).toBe(button('Cancel'));
    expect(clean(el.querySelector('.txt')?.textContent)).toBe(SENTENCE);
    expect(network.answerNetwork).not.toHaveBeenCalled();
  });

  it('Cancel goes back, focus returns to the button, nothing is sent', async () => {
    const { fixture, button } = render();
    button('This is my home network')!.click();
    await settle(fixture);
    button('Cancel')!.click();
    await settle(fixture);
    expect(button('Cancel')).toBeUndefined();
    expect(document.activeElement).toBe(button('This is my home network'));
    expect(network.answerNetwork).not.toHaveBeenCalled();
  });

  it('Escape cancels too, and does not reach the document', async () => {
    const { fixture, el, button } = render();
    button('This is my home network')!.click();
    await settle(fixture);
    let reached = false;
    const listener = () => (reached = true);
    document.addEventListener('keydown', listener);
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    button('Cancel')!.dispatchEvent(esc);
    await settle(fixture);
    document.removeEventListener('keydown', listener);
    expect(reached).toBe(false);
    expect(el.querySelector('.ask')).toBeNull();
    expect(document.activeElement).toBe(button('This is my home network'));
    expect(network.answerNetwork).not.toHaveBeenCalled();
  });

  it('Escape without the question open does nothing', () => {
    const { el } = render();
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    el.querySelector('.banner')!.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(false);
  });

  it('Yes, this is home answers home (the service takes the MAC from the snapshot)', async () => {
    const { fixture, button } = render();
    button('This is my home network')!.click();
    await settle(fixture);
    button('Yes, this is home')!.click();
    expect(network.answerNetwork).toHaveBeenCalledTimes(1);
    expect(network.answerNetwork).toHaveBeenCalledWith('home');
  });

  it('both buttons are disabled while the answer is in flight, and focus stays in the banner', async () => {
    const { fixture, el, button } = render();
    button('This is my home network')!.click();
    await settle(fixture);
    network.answerNetwork.mockImplementation(() => {
      network.answering.set(true);
      return new Promise<void>(() => undefined);
    });
    button('Yes, this is home')!.click();
    fixture.detectChanges();
    expect(button('Yes, this is home')!.disabled).toBe(true);
    expect(button('Cancel')!.disabled).toBe(true);
    expect(el.querySelector('.banner')!.contains(document.activeElement)).toBe(true);
    button('Yes, this is home')!.click();
    expect(network.answerNetwork).toHaveBeenCalledTimes(1);
  });

  it('a failed answer shows the service line, politely; the question stays open', async () => {
    const { fixture, err, button } = render();
    expect(err().getAttribute('role')).toBe('status');
    expect(err().hasAttribute('aria-live')).toBe(false);
    expect(err().textContent?.trim()).toBe('');
    button('This is my home network')!.click();
    await settle(fixture);
    network.answerNetwork.mockImplementation(() => {
      network.answerError.set('Could not save your choice. Try again.');
      return Promise.resolve();
    });
    button('Yes, this is home')!.click();
    await settle(fixture);
    expect(err().textContent?.trim()).toBe('Could not save your choice. Try again.');
    expect(button('Yes, this is home')!.disabled).toBe(false);
    button('Cancel')!.click();
    await settle(fixture);
    expect(err().textContent?.trim()).toBe('');
    // Opening the question again does not repeat the old failure.
    button('This is my home network')!.click();
    await settle(fixture);
    expect(err().textContent?.trim()).toBe('');
  });
});
