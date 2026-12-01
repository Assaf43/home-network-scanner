import { ComponentFixture, TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { HomeRouter, LockConfirmation, LockState } from '../core/models';
import { NetworkService } from '../core/network.service';
import { LOCK_OFF, makeFakeNetwork, makeHomeRouters } from '../testing-fixtures';
import { SettingsPanelComponent, routerLine } from './settings-panel.component';

const NOTE =
  'Forgetting a network keeps its devices and their names. The app will not treat that router as home again until you say so.';

describe('SettingsPanelComponent', () => {
  let network: ReturnType<typeof makeFakeNetwork>;
  let fixture: ComponentFixture<SettingsPanelComponent>;
  let el: HTMLElement;

  const clean = (s: string | null | undefined) => s?.replace(/\s+/g, ' ').trim() ?? '';
  const panel = () => el.querySelector('[role="dialog"]') as HTMLElement;
  const sw = () => el.querySelector('[role="switch"]') as HTMLButtonElement;
  const notes = () => Array.from(el.querySelectorAll('.note')).map((n) => clean(n.textContent)).filter((t) => t !== '');
  const rows = () => Array.from(el.querySelectorAll<HTMLElement>('.router'));
  const buttonIn = (root: HTMLElement, text: string) =>
    Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find((b) => clean(b.textContent) === text);

  beforeEach(() => {
    network = makeFakeNetwork();
    TestBed.configureTestingModule({ providers: [{ provide: NetworkService, useValue: network }] });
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

  async function open(routers: HomeRouter[] = makeHomeRouters()) {
    network.homeNetworks.mockImplementation(() => Promise.resolve(routers));
    fixture = TestBed.createComponent(SettingsPanelComponent);
    document.body.appendChild(fixture.nativeElement);
    el = fixture.nativeElement as HTMLElement;
    await settle();
  }

  /** setLockEnabled answers like the core: the state it returns becomes `lockState`. */
  function answerSwitch(state: LockState, confirmation: LockConfirmation) {
    network.setLockEnabled.mockImplementation(() => {
      network.lockState.set(state);
      return Promise.resolve(confirmation);
    });
  }

  describe('the panel', () => {
    it('is a dialog named Settings and takes focus when it opens', async () => {
      await open();
      expect(panel().getAttribute('aria-label')).toBe('Settings');
      expect(panel().contains(document.activeElement)).toBe(true);
    });

    it('loads the lock state and the home networks every time it opens', async () => {
      await open();
      expect(network.refreshLockState).toHaveBeenCalledTimes(1);
      expect(network.homeNetworks).toHaveBeenCalledTimes(1);
      fixture.destroy();
      await open();
      expect(network.refreshLockState).toHaveBeenCalledTimes(2);
      expect(network.homeNetworks).toHaveBeenCalledTimes(2);
    });

    it('has the two headings', async () => {
      await open();
      expect(Array.from(el.querySelectorAll('h2')).map((h) => clean(h.textContent))).toEqual(['Lock', 'Home networks']);
    });
  });

  describe('the lock switch', () => {
    it('has its texts and is a real switch named by them', async () => {
      await open();
      const label = el.querySelector('#' + sw().getAttribute('aria-labelledby'));
      expect(clean(label?.querySelector('b')?.textContent)).toBe('Ask Windows to confirm it is me when the app opens');
      expect(clean(label?.querySelector('small')?.textContent)).toBe('Fingerprint, face, PIN or Windows password');
      expect(sw().tagName).toBe('BUTTON');
      expect(sw().getAttribute('aria-checked')).toBe('false');
      expect(sw().disabled).toBe(false);
    });

    it('shows the enabled value the core returned', async () => {
      network.lockState.set({ enabled: true, locked: false, available: true });
      await open();
      expect(sw().getAttribute('aria-checked')).toBe('true');
    });

    it('switching on asks the service; the switch follows the returned state, never ahead of it', async () => {
      let finish!: (c: LockConfirmation) => void;
      network.setLockEnabled.mockImplementation(() => new Promise<LockConfirmation>((r) => (finish = r)));
      await open();
      sw().click();
      await settle();
      expect(network.setLockEnabled).toHaveBeenCalledWith(true);
      expect(sw().getAttribute('aria-checked')).toBe('false');
      expect(sw().disabled).toBe(true);
      network.lockState.set({ enabled: true, locked: false, available: true });
      finish('verified');
      await settle();
      expect(sw().getAttribute('aria-checked')).toBe('true');
      expect(sw().disabled).toBe(false);
      expect(notes()).toEqual([NOTE]);
    });

    it('switching off sends false', async () => {
      network.lockState.set({ enabled: true, locked: false, available: true });
      network.refreshLockState.mockImplementation(() => Promise.resolve(network.lockState()));
      answerSwitch(LOCK_OFF, 'verified');
      await open();
      sw().click();
      await settle();
      expect(network.setLockEnabled).toHaveBeenCalledWith(false);
      expect(sw().getAttribute('aria-checked')).toBe('false');
    });

    for (const confirmation of ['cancelled', 'unavailable'] as const) {
      it(`${confirmation}: stays as it was and says the setting did not change`, async () => {
        answerSwitch(LOCK_OFF, confirmation);
        await open();
        sw().click();
        await settle();
        expect(sw().getAttribute('aria-checked')).toBe('false');
        expect(notes()).toContain('Not confirmed. The setting did not change.');
      });
    }

    it('a failed call says the same', async () => {
      network.setLockEnabled.mockImplementation(() => Promise.reject('STATE: boom'));
      await open();
      sw().click();
      await settle();
      expect(notes()).toContain('Not confirmed. The setting did not change.');
      expect(sw().disabled).toBe(false);
    });

    it('the line goes away on the next successful change', async () => {
      answerSwitch(LOCK_OFF, 'cancelled');
      await open();
      sw().click();
      await settle();
      answerSwitch({ enabled: true, locked: false, available: true }, 'verified');
      sw().click();
      await settle();
      expect(notes()).not.toContain('Not confirmed. The setting did not change.');
    });

    it('the line goes away when the panel is opened again', async () => {
      answerSwitch(LOCK_OFF, 'cancelled');
      await open();
      sw().click();
      await settle();
      fixture.destroy();
      await open();
      expect(notes()).not.toContain('Not confirmed. The setting did not change.');
    });

    it('Windows cannot confirm and the setting is off: disabled, with the line', async () => {
      const state: LockState = { enabled: false, locked: false, available: false };
      network.lockState.set(state);
      network.refreshLockState.mockImplementation(() => Promise.resolve(state));
      await open();
      expect(sw().disabled).toBe(true);
      expect(notes()).toContain('Windows sign-in confirmation is not set up on this PC.');
    });

    it('Windows cannot confirm and the setting is on: the line, and the switch can still turn it off', async () => {
      const state: LockState = { enabled: true, locked: false, available: false };
      network.lockState.set(state);
      network.refreshLockState.mockImplementation(() => Promise.resolve(state));
      await open();
      expect(sw().disabled).toBe(false);
      expect(sw().getAttribute('aria-checked')).toBe('true');
      expect(notes()).toContain('Windows sign-in confirmation is not set up on this PC.');
    });

    it('no line while Windows can confirm', async () => {
      await open();
      expect(notes()).not.toContain('Windows sign-in confirmation is not set up on this PC.');
    });

    it('the lock state could not be read at all: the switch is disabled and says so', async () => {
      network.lockState.set(null);
      network.refreshLockState.mockImplementation(() => Promise.resolve(null));
      await open();
      expect(sw().disabled).toBe(true);
      expect(notes()).toContain('Could not read the lock setting.');
    });
  });

  describe('home networks', () => {
    it('one row per router: icon, maker, role, date, here now', async () => {
      await open();
      expect(rows().length).toBe(2);
      const [main, isp] = rows();
      expect(main.querySelector('app-icon')).not.toBeNull();
      expect(clean(main.querySelector('b')?.textContent)).toBe('Contoso Network Equipment Inc.');
      expect(clean(main.querySelector('small')?.textContent)).toBe('Main router · added Nov 29 · here now');
      expect(clean(isp.querySelector('b')?.textContent)).toBe('Example Routers Ltd.');
      expect(clean(isp.querySelector('small')?.textContent)).toBe('ISP router · added Nov 30');
    });

    it('the maker has a tooltip (a long one is cut with an ellipsis)', async () => {
      await open();
      expect(rows()[0].querySelector('b')?.getAttribute('title')).toBe('Contoso Network Equipment Inc.');
    });

    it('the router line: roles, unknown maker, local date', () => {
      const at = new Date(2026, 0, 5, 23, 30).getTime() / 1000;
      const r: HomeRouter = { mac: 'AA:AA:AA:00:00:09', vendor: null, addedAt: at, role: 'other', hereNow: false };
      expect(routerLine(r)).toEqual({ maker: 'Unknown maker', line: 'Home router · added Jan 5' });
      expect(routerLine({ ...r, role: 'main', hereNow: true }).line).toBe('Main router · added Jan 5 · here now');
      expect(routerLine({ ...r, role: 'isp' }).line).toBe('ISP router · added Jan 5');
    });

    it('the note under the list', async () => {
      await open();
      expect(notes()).toContain(NOTE);
      expect(el.textContent).not.toContain('ask where you are');
    });

    it('an empty list', async () => {
      await open([]);
      expect(rows().length).toBe(0);
      expect(notes()).toEqual(['No home network yet.']);
    });

    it('Forget asks in place; Cancel puts it back', async () => {
      await open();
      const [main] = rows();
      buttonIn(main, 'Forget')!.click();
      await settle();
      expect(clean(main.querySelector('.ask')?.textContent)).toContain('Forget this network?');
      expect(buttonIn(main, 'Yes, forget')).toBeDefined();
      expect(document.activeElement).toBe(buttonIn(main, 'Cancel'));
      buttonIn(main, 'Cancel')!.click();
      await settle();
      expect(main.querySelector('.ask')).toBeNull();
      expect(document.activeElement).toBe(buttonIn(rows()[0], 'Forget'));
      expect(network.forgetHomeRouter).not.toHaveBeenCalled();
    });

    it('only one row asks at a time', async () => {
      await open();
      buttonIn(rows()[0], 'Forget')!.click();
      await settle();
      buttonIn(rows()[1], 'Forget')!.click();
      await settle();
      expect(rows()[0].querySelector('.ask')).toBeNull();
      expect(rows()[1].querySelector('.ask')).not.toBeNull();
    });

    it('Yes, forget: forgets that router, then loads the list again', async () => {
      await open();
      buttonIn(rows()[1], 'Forget')!.click();
      await settle();
      network.homeNetworks.mockImplementation(() => Promise.resolve([makeHomeRouters()[0]]));
      buttonIn(rows()[1], 'Yes, forget')!.click();
      await settle();
      expect(network.forgetHomeRouter).toHaveBeenCalledWith('CA:FE:00:00:01:01');
      expect(network.homeNetworks).toHaveBeenCalledTimes(2);
      expect(rows().length).toBe(1);
      expect(panel().contains(document.activeElement)).toBe(true);
    });

    it('the buttons are disabled while the forget is in flight', async () => {
      let finish!: () => void;
      network.forgetHomeRouter.mockImplementation(() => new Promise<void>((r) => (finish = r)));
      await open();
      buttonIn(rows()[0], 'Forget')!.click();
      await settle();
      buttonIn(rows()[0], 'Yes, forget')!.click();
      await settle();
      expect(buttonIn(rows()[0], 'Yes, forget')!.disabled).toBe(true);
      expect(buttonIn(rows()[0], 'Cancel')!.disabled).toBe(true);
      finish();
      await settle();
    });

    it('closed while the forget is in flight (the question opened): no reload, no error', async () => {
      let finish!: () => void;
      network.forgetHomeRouter.mockImplementation(() => new Promise<void>((r) => (finish = r)));
      await open();
      buttonIn(rows()[0], 'Forget')!.click();
      await settle();
      buttonIn(rows()[0], 'Yes, forget')!.click();
      await settle();
      fixture.destroy();
      finish();
      await new Promise((r) => setTimeout(r, 0));
      expect(network.homeNetworks).toHaveBeenCalledTimes(1);
    });

    it('a failed forget keeps the list and says so', async () => {
      network.forgetHomeRouter.mockImplementation(() => Promise.reject('INVALID_MAC'));
      await open();
      buttonIn(rows()[0], 'Forget')!.click();
      await settle();
      buttonIn(rows()[0], 'Yes, forget')!.click();
      await settle();
      expect(rows().length).toBe(2);
      expect(rows()[0].querySelector('.ask')).toBeNull();
      expect(notes()).toContain('Could not forget this network. Try again.');
      expect(document.activeElement).toBe(buttonIn(rows()[0], 'Forget'));
    });

    it('a failed load says so; the lock part still works', async () => {
      network.homeNetworks.mockImplementation(() => Promise.reject('STATE: boom'));
      fixture = TestBed.createComponent(SettingsPanelComponent);
      document.body.appendChild(fixture.nativeElement);
      el = fixture.nativeElement as HTMLElement;
      await settle();
      expect(rows().length).toBe(0);
      expect(notes()).toContain('Could not load the home networks.');
      expect(notes()).not.toContain('No home network yet.');
      expect(sw().disabled).toBe(false);
    });
  });
});
