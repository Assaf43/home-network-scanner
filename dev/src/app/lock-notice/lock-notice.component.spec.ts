import { ComponentFixture, TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FocusService } from '../core/focus.service';
import { NetworkService } from '../core/network.service';
import { SettingsOpenerService } from '../settings/settings-opener.service';
import { makeFakeNetwork } from '../testing-fixtures';
import { LockNoticeComponent } from './lock-notice.component';

describe('LockNoticeComponent', () => {
  let network: ReturnType<typeof makeFakeNetwork>;
  let fixture: ComponentFixture<LockNoticeComponent>;
  let el: HTMLElement;

  const clean = (s: string | null | undefined) => s?.replace(/\s+/g, ' ').trim() ?? '';
  const notice = () => el.querySelector('.banner') as HTMLElement;
  const openSettings = () => el.querySelector('button.btn') as HTMLButtonElement;
  const hide = () => el.querySelector('button.x') as HTMLButtonElement;

  beforeEach(() => {
    network = makeFakeNetwork();
    network.lockNotice.set(true);
    TestBed.configureTestingModule({ providers: [{ provide: NetworkService, useValue: network }] });
    fixture = TestBed.createComponent(LockNoticeComponent);
    document.body.appendChild(fixture.nativeElement);
    el = fixture.nativeElement as HTMLElement;
    fixture.detectChanges();
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('is a live status region, announced once', () => {
    expect(notice().getAttribute('role')).toBe('status');
    expect(el.querySelectorAll('[role="status"]').length).toBe(1);
  });

  it('says why in bold, what happened, and on a smaller second line what to do', () => {
    expect(clean(notice().querySelector('.txt b')?.textContent)).toBe(
      'The lock is on, but Windows cannot confirm it is you on this PC.',
    );
    expect(clean(notice().querySelector('.txt small')?.textContent)).toBe(
      'Set up a PIN, fingerprint or face in Windows sign-in options, or switch the lock off.',
    );
    expect(clean(notice().querySelector('.txt')?.textContent)).toBe(
      'The lock is on, but Windows cannot confirm it is you on this PC. The app opened without the lock. ' +
        'Set up a PIN, fingerprint or face in Windows sign-in options, or switch the lock off.',
    );
  });

  it('starts with the warning icon', () => {
    expect(notice().firstElementChild?.tagName.toLowerCase()).toBe('app-icon');
    expect(notice().firstElementChild?.querySelector('svg.i')).not.toBeNull();
  });

  it('offers Open Settings as a small ghost button with the gear icon', () => {
    const button = openSettings();
    expect(clean(button.textContent)).toBe('Open Settings');
    expect(button.getAttribute('type')).toBe('button');
    expect(button.classList.contains('ghost')).toBe(true);
    expect(button.classList.contains('sm')).toBe(true);
    expect(button.querySelector('app-icon')).not.toBeNull();
  });

  it('Open Settings asks for the Settings panel', () => {
    const opener = TestBed.inject(SettingsOpenerService);
    expect(opener.openWanted()).toBe(false);
    openSettings().click();
    expect(opener.openWanted()).toBe(true);
    expect(network.hideLockNotice).not.toHaveBeenCalled();
  });

  it('the × is named and titled Hide until the next start', () => {
    expect(clean(hide().textContent)).toBe('×');
    expect(hide().getAttribute('type')).toBe('button');
    expect(hide().getAttribute('aria-label')).toBe('Hide until the next start');
    expect(hide().getAttribute('title')).toBe('Hide until the next start');
  });

  it('the × hides the notice for this run and hands focus back to the page', () => {
    const focus = TestBed.inject(FocusService);
    hide().click();
    expect(network.hideLockNotice).toHaveBeenCalledTimes(1);
    expect(focus.rescanWanted()).toBe(true);
  });
});
