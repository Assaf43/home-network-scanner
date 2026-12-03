import { Injectable, signal } from '@angular/core';

/**
 * Lets a control outside the header ask for the Settings panel. The panel and its open state stay
 * with the gear (`app-settings-menu`), which opens it as soon as it sees the request and then
 * clears it, so the panel keeps the gear's focus and close rules wherever it was asked from.
 */
@Injectable({ providedIn: 'root' })
export class SettingsOpenerService {
  private readonly _openWanted = signal(false);

  /** True from a request until the gear has opened the panel. */
  readonly openWanted = this._openWanted.asReadonly();

  /** Asks for the Settings panel. */
  requestOpen(): void {
    this._openWanted.set(true);
  }

  /** The gear handled the request. */
  clearOpen(): void {
    this._openWanted.set(false);
  }
}
