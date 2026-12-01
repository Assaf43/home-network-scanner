import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Device } from '../core/models';
import { NetworkService } from '../core/network.service';
import { makeDevice, makeFakeNetwork } from '../testing-fixtures';
import { EditDeviceComponent } from './edit-device.component';

@Component({
  imports: [EditDeviceComponent],
  template: `<app-edit-device [device]="device()" (closed)="closes = closes + 1" />`,
})
class HostComponent {
  readonly device = signal<Device>(makeDevice());
  closes = 0;
}

const MAC = 'AA:BB:CC:DD:EE:07';

describe('EditDeviceComponent', () => {
  let network: ReturnType<typeof makeFakeNetwork>;
  let fixture: ComponentFixture<HostComponent>;
  let host: HostComponent;
  let el: HTMLElement;

  beforeEach(() => {
    network = makeFakeNetwork();
    TestBed.configureTestingModule({ providers: [{ provide: NetworkService, useValue: network }] });
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  function open(device: Device) {
    fixture = TestBed.createComponent(HostComponent);
    host = fixture.componentInstance;
    host.device.set(device);
    document.body.appendChild(fixture.nativeElement);
    fixture.detectChanges();
    el = fixture.nativeElement as HTMLElement;
  }

  const input = () => el.querySelector('input') as HTMLInputElement;
  const select = () => el.querySelector('select') as HTMLSelectElement;
  const button = (text: string) =>
    Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.trim() === text) as HTMLButtonElement;
  const error = () => el.querySelector('.error')?.textContent?.trim();

  function type(value: string) {
    input().value = value;
    input().dispatchEvent(new Event('input'));
    fixture.detectChanges();
  }
  function pickType(value: string) {
    select().value = value;
    select().dispatchEvent(new Event('change'));
    fixture.detectChanges();
  }
  async function save() {
    button('Save').click();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  describe('structure', () => {
    beforeEach(() =>
      open(makeDevice({ mac: MAC, name: 'Kitchen Radio', vendor: 'Northwind Audio', deviceType: 'speaker' })),
    );

    it('is a dialog labelled with the device label', () => {
      const dialog = el.querySelector('[role="dialog"]') as HTMLElement;
      expect(dialog.getAttribute('aria-label')).toBe('Edit Kitchen Radio');
    });

    it('has a labelled name input pre-filled with the name, dir=auto and no maxlength', () => {
      const label = el.querySelector('label[for]') as HTMLLabelElement;
      expect(label.textContent?.trim()).toBe('Name');
      expect(input().id).toBe(label.htmlFor);
      expect(input().value).toBe('Kitchen Radio');
      expect(input().getAttribute('dir')).toBe('auto');
      expect(input().hasAttribute('maxlength')).toBe(false);
    });

    it('has a labelled device type select: Not set plus the twelve types (Range extender included)', () => {
      const labels = Array.from(el.querySelectorAll('label')).map((l) => l.textContent?.trim());
      expect(labels).toEqual(['Name', 'Device type']);
      const options = Array.from(select().options).map((o) => [o.value, o.textContent?.trim()]);
      expect(options).toEqual([
        ['', 'Not set'],
        ['desktop', 'Desktop'],
        ['laptop', 'Laptop'],
        ['phone', 'Phone'],
        ['tablet', 'Tablet'],
        ['tv', 'TV'],
        ['speaker', 'Speaker'],
        ['printer', 'Printer'],
        ['console', 'Game console'],
        ['iot', 'Smart device'],
        ['router', 'Router'],
        ['extender', 'Range extender'],
        ['other', 'Other'],
      ]);
      expect(select().value).toBe('speaker');
    });

    it('has Cancel and Save buttons', () => {
      expect(button('Cancel')).toBeTruthy();
      expect(button('Save')).toBeTruthy();
    });

    it('focuses the name input when it opens', () => {
      expect(document.activeElement).toBe(input());
    });
  });

  it('never exposes the vendor of a private MAC device in the dialog label', () => {
    open(makeDevice({ mac: MAC, randomizedMac: true, vendor: 'Litware Electronics' }));
    const dialog = el.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.getAttribute('aria-label')).toBe('Edit Private MAC device');
    expect(el.textContent).not.toContain('Litware');
  });

  it('starts empty for a device without a name and selects Not set', () => {
    open(makeDevice({ mac: MAC, vendor: 'Wingtip Toys, Inc.' }));
    expect(input().value).toBe('');
    expect(select().value).toBe('');
  });

  it('accepts a Hebrew name', async () => {
    open(makeDevice({ mac: MAC }));
    type('טלוויזיה בסלון');
    await save();
    expect(network.renameDevice).toHaveBeenCalledWith(MAC, 'טלוויזיה בסלון');
  });

  describe('saving', () => {
    it('renames only: trimmed name, then requests a scan and closes', async () => {
      open(makeDevice({ mac: MAC, name: 'Old', deviceType: 'tv' }));
      type('  New name  ');
      await save();
      expect(network.renameDevice).toHaveBeenCalledWith(MAC, 'New name');
      expect(network.setDeviceType).not.toHaveBeenCalled();
      expect(network.requestScan).toHaveBeenCalledTimes(1);
      expect(host.closes).toBe(1);
    });

    it('changes the type only', async () => {
      open(makeDevice({ mac: MAC, name: 'Old', deviceType: 'tv' }));
      pickType('speaker');
      await save();
      expect(network.renameDevice).not.toHaveBeenCalled();
      expect(network.setDeviceType).toHaveBeenCalledWith(MAC, 'speaker');
      expect(host.closes).toBe(1);
    });

    it('clears the type with Not set', async () => {
      open(makeDevice({ mac: MAC, name: 'Old', deviceType: 'tv' }));
      pickType('');
      await save();
      expect(network.setDeviceType).toHaveBeenCalledWith(MAC, null);
    });

    it('sets the range extender type on a device of the ISP network (the guess then goes away)', async () => {
      open(makeDevice({ mac: MAC, vendor: 'Example Routers Ltd.', network: 1 }));
      pickType('extender');
      await save();
      expect(network.setDeviceType).toHaveBeenCalledWith(MAC, 'extender');
    });

    it('shows a device already typed as a range extender', () => {
      open(makeDevice({ mac: MAC, deviceType: 'extender' }));
      expect(select().value).toBe('extender');
      expect(select().selectedOptions[0].textContent?.trim()).toBe('Range extender');
    });

    it('changes both', async () => {
      open(makeDevice({ mac: MAC, name: 'Old' }));
      type('New');
      pickType('printer');
      await save();
      expect(network.renameDevice).toHaveBeenCalledWith(MAC, 'New');
      expect(network.setDeviceType).toHaveBeenCalledWith(MAC, 'printer');
      expect(network.requestScan).toHaveBeenCalledTimes(1);
    });

    it('just closes when nothing changed (no calls, no scan)', async () => {
      open(makeDevice({ mac: MAC, name: 'Old', deviceType: 'tv' }));
      await save();
      expect(network.renameDevice).not.toHaveBeenCalled();
      expect(network.setDeviceType).not.toHaveBeenCalled();
      expect(network.requestScan).not.toHaveBeenCalled();
      expect(host.closes).toBe(1);
    });

    it('just closes when the name only differs by surrounding spaces', async () => {
      open(makeDevice({ mac: MAC, name: 'Old' }));
      type('  Old ');
      await save();
      expect(network.renameDevice).not.toHaveBeenCalled();
      expect(host.closes).toBe(1);
    });

    it('lets a device without a name be saved with only a type', async () => {
      open(makeDevice({ mac: MAC }));
      pickType('tv');
      await save();
      expect(network.renameDevice).not.toHaveBeenCalled();
      expect(network.setDeviceType).toHaveBeenCalledWith(MAC, 'tv');
      expect(host.closes).toBe(1);
    });

    it('accepts a 32-character Hebrew name', async () => {
      open(makeDevice({ mac: MAC }));
      type('א'.repeat(32));
      await save();
      expect(network.renameDevice).toHaveBeenCalledWith(MAC, 'א'.repeat(32));
      expect(error()).toBeUndefined();
    });

    it('rejects a 33-character name with the length message', async () => {
      open(makeDevice({ mac: MAC }));
      type('א'.repeat(33));
      await save();
      expect(network.renameDevice).not.toHaveBeenCalled();
      expect(error()).toBe('Up to 32 characters');
      expect(host.closes).toBe(0);
    });

    it('counts code points, not UTF-16 units (32 emoji are fine)', async () => {
      open(makeDevice({ mac: MAC }));
      type('😀'.repeat(32));
      await save();
      expect(network.renameDevice).toHaveBeenCalledWith(MAC, '😀'.repeat(32));
      expect(error()).toBeUndefined();
    });

    it('does not submit twice while a save is in flight', async () => {
      let release!: () => void;
      network.renameDevice.mockReturnValueOnce(new Promise<void>((r) => (release = r)));
      open(makeDevice({ mac: MAC, name: 'Old' }));
      type('New');
      button('Save').click();
      fixture.detectChanges();
      expect(button('Save').disabled).toBe(true);
      button('Save').click();
      release();
      await fixture.whenStable();
      expect(network.renameDevice).toHaveBeenCalledTimes(1);
    });
  });

  describe('validation', () => {
    it('asks for a name when the device had one and the field was cleared', async () => {
      open(makeDevice({ mac: MAC, name: 'Old' }));
      type('');
      await save();
      expect(error()).toBe('Enter a name');
      expect(network.renameDevice).not.toHaveBeenCalled();
      expect(host.closes).toBe(0);
    });

    it('asks for a name when only spaces were typed, even without a name before', async () => {
      open(makeDevice({ mac: MAC }));
      type('   ');
      await save();
      expect(error()).toBe('Enter a name');
      expect(network.renameDevice).not.toHaveBeenCalled();
    });

    it('clears the error when the name or the type is edited', async () => {
      open(makeDevice({ mac: MAC, name: 'Old' }));
      type('');
      await save();
      expect(error()).toBe('Enter a name');
      type('x');
      expect(error()).toBeUndefined();
      type('');
      await save();
      expect(error()).toBe('Enter a name');
      pickType('tv');
      expect(error()).toBeUndefined();
    });

    it('marks the input invalid and ties it to the error', async () => {
      open(makeDevice({ mac: MAC, name: 'Old' }));
      type('');
      await save();
      expect(input().getAttribute('aria-invalid')).toBe('true');
      const errorEl = el.querySelector('.error') as HTMLElement;
      expect(input().getAttribute('aria-describedby')).toBe(errorEl.id);
      expect(errorEl.getAttribute('role')).toBe('alert');
    });
  });

  describe('failure', () => {
    it('shows Could not save, try again and stays open when the rename is rejected', async () => {
      network.renameDevice.mockRejectedValueOnce('INVALID_NAME');
      open(makeDevice({ mac: MAC, name: 'Old' }));
      type('New');
      await save();
      expect(error()).toBe('Could not save, try again');
      expect(host.closes).toBe(0);
      expect(network.requestScan).not.toHaveBeenCalled();
      expect(button('Save').disabled).toBe(false);
    });

    it('on a retry after the rename succeeded and the type failed, only the type is sent again', async () => {
      network.setDeviceType.mockRejectedValueOnce('DB');
      open(makeDevice({ mac: MAC, name: 'Old' }));
      type('New');
      pickType('tv');
      await save();
      expect(error()).toBe('Could not save, try again');
      await save();
      expect(network.renameDevice).toHaveBeenCalledTimes(1);
      expect(network.setDeviceType).toHaveBeenCalledTimes(2);
      expect(host.closes).toBe(1);
    });
  });

  describe('partial and late results', () => {
    it('requests a scan when the rename was stored but the type was rejected, and stays open', async () => {
      network.setDeviceType.mockRejectedValueOnce('DB');
      open(makeDevice({ mac: MAC, name: 'Old' }));
      type('New');
      pickType('tv');
      await save();
      expect(network.renameDevice).toHaveBeenCalledTimes(1);
      expect(error()).toBe('Could not save, try again');
      expect(host.closes).toBe(0);
      expect(network.requestScan).toHaveBeenCalledTimes(1);
    });

    it('does not emit closed when the component was destroyed while the save was pending', async () => {
      let release!: () => void;
      network.renameDevice.mockImplementationOnce(() => new Promise<void>((r) => (release = r)));
      open(makeDevice({ mac: MAC, name: 'Old' }));
      const edit = fixture.debugElement.query(By.directive(EditDeviceComponent)).componentInstance as EditDeviceComponent;
      const emit = vi.spyOn(edit.closed, 'emit');
      type('New');
      button('Save').click();
      fixture.destroy();
      release();
      await new Promise((r) => setTimeout(r, 0));
      expect(emit).not.toHaveBeenCalled();
    });
  });

  describe('closing', () => {
    beforeEach(() => open(makeDevice({ mac: MAC, name: 'Old' })));

    it('Cancel closes without saving', () => {
      type('Changed');
      button('Cancel').click();
      expect(host.closes).toBe(1);
      expect(network.renameDevice).not.toHaveBeenCalled();
    });

    it('Escape closes', () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      expect(host.closes).toBe(1);
    });

    it('a click outside closes; a click inside does not', () => {
      input().click();
      expect(host.closes).toBe(0);
      document.body.click();
      expect(host.closes).toBe(1);
    });
  });

  it('keeps what the user typed when a fresh snapshot replaces the device object', () => {
    open(makeDevice({ mac: MAC, name: 'Old' }));
    type('Half typed');
    host.device.set(makeDevice({ mac: MAC, name: 'Old', lastSeen: 1700000500 }));
    fixture.detectChanges();
    expect(input().value).toBe('Half typed');
  });
});
