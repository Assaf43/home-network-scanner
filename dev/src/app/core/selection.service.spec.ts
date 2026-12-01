import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';

import { makeDevice, makeFakeNetwork, makeSnapshot } from '../testing-fixtures';
import { NetworkService } from './network.service';
import { SelectionService } from './selection.service';

describe('SelectionService', () => {
  let network: ReturnType<typeof makeFakeNetwork>;
  let selection: SelectionService;

  const A = 'AA:AA:AA:00:00:01';
  const B = 'AA:AA:AA:00:00:02';

  beforeEach(() => {
    network = makeFakeNetwork();
    TestBed.configureTestingModule({ providers: [{ provide: NetworkService, useValue: network }] });
    network.snapshot.set(
      makeSnapshot({
        devices: [makeDevice({ mac: A, ip: '192.168.50.10' }), makeDevice({ mac: B, ip: '192.168.50.11' })],
      }),
    );
    selection = TestBed.inject(SelectionService);
  });

  it('starts with nothing selected', () => {
    expect(selection.selectedMac()).toBeNull();
  });

  it('selects a MAC and switches to another one', () => {
    selection.select(A);
    expect(selection.selectedMac()).toBe(A);
    selection.select(B);
    expect(selection.selectedMac()).toBe(B);
  });

  it('keeps the selection when the same MAC is selected again (no toggle)', () => {
    selection.select(A);
    selection.select(A);
    expect(selection.selectedMac()).toBe(A);
  });

  it('clears with select(null)', () => {
    selection.select(A);
    selection.select(null);
    expect(selection.selectedMac()).toBeNull();
  });

  it('keeps the selection when a new snapshot still has the device', () => {
    selection.select(A);
    network.snapshot.set(makeSnapshot({ takenAt: 1700000060, devices: [makeDevice({ mac: A })] }));
    expect(selection.selectedMac()).toBe(A);
  });

  it('clears the selection when the device is no longer in the snapshot', () => {
    selection.select(A);
    network.snapshot.set(makeSnapshot({ takenAt: 1700000060, devices: [makeDevice({ mac: B })] }));
    expect(selection.selectedMac()).toBeNull();
    // and it does not come back when the device reappears
    network.snapshot.set(makeSnapshot({ takenAt: 1700000120, devices: [makeDevice({ mac: A })] }));
    expect(selection.selectedMac()).toBeNull();
  });

  it('is one shared instance', () => {
    expect(TestBed.inject(SelectionService)).toBe(selection);
  });
});
