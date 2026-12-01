import { DestroyRef, Injectable, inject, signal } from '@angular/core';

/** How often `now` moves forward. */
export const CLOCK_TICK_MS = 5000;

/**
 * One shared clock for the whole app: `now` is the current time in Unix seconds, refreshed
 * every 5 s, so relative times ("1 min ago") keep moving without a new scan. The timer starts
 * when the service is first used and stops with it.
 */
@Injectable({ providedIn: 'root' })
export class ClockService {
  private readonly _now = signal(Math.floor(Date.now() / 1000));
  readonly now = this._now.asReadonly();

  constructor() {
    const timer = setInterval(() => this._now.set(Math.floor(Date.now() / 1000)), CLOCK_TICK_MS);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));
  }
}
