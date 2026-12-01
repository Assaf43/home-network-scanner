import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ClockService } from './clock.service';

const T0 = 1_700_000_000;

describe('ClockService', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(T0 * 1000));
  });

  afterEach(() => vi.useRealTimers());

  it('starts at the current time in Unix seconds', () => {
    expect(TestBed.inject(ClockService).now()).toBe(T0);
  });

  it('moves forward every 5 s', () => {
    const clock = TestBed.inject(ClockService);
    vi.advanceTimersByTime(5000);
    expect(clock.now()).toBe(T0 + 5);
    vi.advanceTimersByTime(60_000);
    expect(clock.now()).toBe(T0 + 65);
  });

  it('runs one timer, started on first use, and clears it when destroyed', () => {
    const set = vi.spyOn(globalThis, 'setInterval');
    const clear = vi.spyOn(globalThis, 'clearInterval');
    expect(set).not.toHaveBeenCalled();
    TestBed.inject(ClockService);
    TestBed.inject(ClockService);
    expect(set).toHaveBeenCalledTimes(1);
    const id = set.mock.results[0].value;
    expect(clear).not.toHaveBeenCalledWith(id);
    TestBed.resetTestingModule();
    expect(clear).toHaveBeenCalledWith(id);
  });
});
