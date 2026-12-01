import { Injectable, signal } from '@angular/core';

/**
 * Hands focus back to the page when something that held it closes. The question dialog and the
 * Outside banner ask for the `Rescan Network` button; the header owns that button and moves focus
 * there as soon as it can take it (it is disabled while a scan runs), and only while focus is
 * nowhere else (never taken from where the user put it).
 */
@Injectable({ providedIn: 'root' })
export class FocusService {
  private readonly _rescanWanted = signal(false);

  /** True from a request until the header has handled it. */
  readonly rescanWanted = this._rescanWanted.asReadonly();

  /** Asks for focus on `Rescan Network`. */
  requestRescan(): void {
    this._rescanWanted.set(true);
  }

  /** The header handled the request (whether or not focus moved). */
  clearRescan(): void {
    this._rescanWanted.set(false);
  }
}

/** True when focus is on no element of the page (the element that had it was removed). */
export function focusIsLost(doc: Document): boolean {
  const active = doc.activeElement;
  return active === null || active === doc.body || !active.isConnected;
}
