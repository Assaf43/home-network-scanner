import { Component } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { NetworkService } from '../core/network.service';
import { makeFakeNetwork, makeHomeRouters, makeQuestion, makeSecondNetwork } from '../testing-fixtures';
import { SettingsMenuComponent } from './settings-menu.component';
import { SettingsOpenerService } from './settings-opener.service';

@Component({
  imports: [SettingsMenuComponent],
  template: '<button type="button" class="elsewhere">Elsewhere</button><app-settings-menu />',
})
class HostComponent {}

describe('SettingsMenuComponent', () => {
  let network: ReturnType<typeof makeFakeNetwork>;
  let fixture: ComponentFixture<HostComponent>;
  let el: HTMLElement;

  const gear = () => el.querySelector('app-settings-menu button.icon-btn') as HTMLButtonElement;
  const panel = () => el.querySelector('app-settings-panel [role="dialog"]') as HTMLElement | null;
  const elsewhere = () => el.querySelector('button.elsewhere') as HTMLButtonElement;

  beforeEach(async () => {
    network = makeFakeNetwork();
    network.homeNetworks.mockImplementation(() => Promise.resolve(makeHomeRouters()));
    TestBed.configureTestingModule({ providers: [{ provide: NetworkService, useValue: network }] });
    fixture = TestBed.createComponent(HostComponent);
    document.body.appendChild(fixture.nativeElement);
    el = fixture.nativeElement as HTMLElement;
    await settle();
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  async function settle() {
    for (let i = 0; i < 3; i++) {
      fixture.detectChanges();
      await fixture.whenStable();
    }
    fixture.detectChanges();
  }

  async function openPanel() {
    gear().click();
    await settle();
  }

  it('the gear button is named Settings and starts closed', () => {
    expect(gear().getAttribute('aria-label')).toBe('Settings');
    expect(gear().getAttribute('title')).toBe('Settings');
    expect(gear().getAttribute('aria-haspopup')).toBe('dialog');
    expect(gear().getAttribute('aria-expanded')).toBe('false');
    expect(gear().classList.contains('on')).toBe(false);
    expect(gear().querySelector('app-icon')).not.toBeNull();
    expect(panel()).toBeNull();
  });

  it('opens the panel with the gear in its on look; focus goes into the panel', async () => {
    await openPanel();
    expect(panel()).not.toBeNull();
    expect(gear().classList.contains('on')).toBe(true);
    expect(gear().getAttribute('aria-expanded')).toBe('true');
    expect(panel()!.contains(document.activeElement)).toBe(true);
  });

  it('Escape closes it and focus returns to the gear', async () => {
    await openPanel();
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
    expect(panel()).toBeNull();
    expect(gear().classList.contains('on')).toBe(false);
    expect(document.activeElement).toBe(gear());
  });

  it('a click inside the panel keeps it open', async () => {
    await openPanel();
    panel()!.click();
    (panel()!.querySelector('button.act') as HTMLButtonElement).click();
    await settle();
    expect(panel()).not.toBeNull();
  });

  it('a click on a button inside that goes away with the click keeps it open', async () => {
    await openPanel();
    const forget = panel()!.querySelector('button.act') as HTMLButtonElement;
    forget.click();
    await settle();
    // Cancel is replaced by Forget as soon as it is clicked.
    const cancel = Array.from(panel()!.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Cancel')!;
    cancel.click();
    await settle();
    expect(panel()).not.toBeNull();
  });

  it('a click outside closes it; focus is not taken from where the owner clicked', async () => {
    await openPanel();
    elsewhere().focus();
    elsewhere().click();
    await settle();
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(elsewhere());
  });

  it('a click outside on nothing focusable returns focus to the gear', async () => {
    await openPanel();
    document.body.click();
    await settle();
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(gear());
  });

  it('the gear closes it again', async () => {
    await openPanel();
    gear().click();
    await settle();
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(gear());
  });

  it('Escape while closed does nothing', async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
    expect(panel()).toBeNull();
  });

  it('closes when the network question opens', async () => {
    await openPanel();
    network.place.set('unknown');
    network.question.set(makeQuestion());
    await settle();
    expect(panel()).toBeNull();
  });

  it('opens when asked from elsewhere (the lock notice); focus goes into the panel, Escape returns it to the gear', async () => {
    const opener = TestBed.inject(SettingsOpenerService);
    elsewhere().focus();
    opener.requestOpen();
    await settle();
    expect(panel()).not.toBeNull();
    expect(opener.openWanted()).toBe(false);
    expect(gear().getAttribute('aria-expanded')).toBe('true');
    expect(panel()!.contains(document.activeElement)).toBe(true);
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(gear());
  });

  it('a request while the panel is open keeps it open', async () => {
    await openPanel();
    TestBed.inject(SettingsOpenerService).requestOpen();
    await settle();
    expect(panel()).not.toBeNull();
  });

  it('closes when the second-network question opens', async () => {
    network.place.set('home');
    await openPanel();
    network.secondNetwork.set(makeSecondNetwork());
    await settle();
    expect(panel()).toBeNull();
  });
});
