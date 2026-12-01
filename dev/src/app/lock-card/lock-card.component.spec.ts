import { ComponentFixture, TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { NetworkService } from '../core/network.service';
import { makeFakeNetwork } from '../testing-fixtures';
import { LockCardComponent } from './lock-card.component';

const FINE =
  'Windows asks for your fingerprint, face, PIN or Windows password. The app never sees or stores it. ' +
  'Nothing is scanned or shown until you unlock.';

describe('LockCardComponent', () => {
  let network: ReturnType<typeof makeFakeNetwork>;
  let fixture: ComponentFixture<LockCardComponent>;
  let el: HTMLElement;

  const clean = (s: string | null | undefined) => s?.replace(/\s+/g, ' ').trim() ?? '';
  const dialog = () => el.querySelector('[role="dialog"]') as HTMLElement;
  const button = () => el.querySelector('button') as HTMLButtonElement;
  const err = () => clean(el.querySelector('.err')?.textContent);

  beforeEach(() => {
    network = makeFakeNetwork();
    network.access.set('locked');
    network.lockState.set({ enabled: true, locked: true, available: true });
    TestBed.configureTestingModule({ providers: [{ provide: NetworkService, useValue: network }] });
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  async function render() {
    fixture = TestBed.createComponent(LockCardComponent);
    document.body.appendChild(fixture.nativeElement);
    el = fixture.nativeElement as HTMLElement;
    await settle();
  }

  async function settle() {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  it('is a modal dialog labelled by its title and described by its line', async () => {
    await render();
    expect(dialog().getAttribute('aria-modal')).toBe('true');
    const title = el.querySelector('#' + dialog().getAttribute('aria-labelledby'));
    expect(clean(title?.textContent)).toBe('Home Network Scanner is locked');
    const line = el.querySelector('#' + dialog().getAttribute('aria-describedby'));
    expect(clean(line?.textContent)).toBe('Confirm it is you to open the app.');
  });

  it('shows the logo, the button and the fine print; no error line', async () => {
    await render();
    expect(el.querySelector('.logo app-icon')).not.toBeNull();
    expect(clean(button().textContent)).toBe('Unlock with Windows');
    expect(button().disabled).toBe(false);
    expect(clean(el.querySelector('.fine')?.textContent)).toBe(FINE);
    expect(err()).toBe('');
  });

  it('puts focus on the button', async () => {
    await render();
    expect(document.activeElement).toBe(button());
  });

  it('the button asks the service to unlock', async () => {
    await render();
    button().click();
    expect(network.unlock).toHaveBeenCalledTimes(1);
  });

  it('is disabled while Windows is asked', async () => {
    await render();
    network.unlocking.set(true);
    await settle();
    expect(button().disabled).toBe(true);
    expect(button().getAttribute('aria-busy')).toBe('true');
  });

  it('after a failed confirmation: the line and Try again, focus back on the button', async () => {
    await render();
    network.unlocking.set(true);
    await settle();
    network.unlocking.set(false);
    network.unlockFailed.set(true);
    await settle();
    expect(err()).toBe('Not confirmed. Nothing was opened.');
    expect(clean(button().textContent)).toBe('Try again');
    expect(button().disabled).toBe(false);
    expect(document.activeElement).toBe(button());
  });

  it('Tab keeps focus on the button; Escape does nothing', async () => {
    await render();
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    button().dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(button());
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    button().dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(true);
    expect(el.querySelector('[role="dialog"]')).not.toBeNull();
  });
});
