import { Injectable, Signal, inject, linkedSignal } from '@angular/core';

import { Snapshot } from './models';
import { NetworkService } from './network.service';

/** The one device (by MAC) the user has selected in the topology or the table. */
@Injectable({ providedIn: 'root' })
export class SelectionService {
  private readonly network = inject(NetworkService);

  /**
   * Re-evaluated on every new snapshot: the selection survives while its device is still in the
   * snapshot and is cleared (for good) once the device is gone.
   */
  private readonly _selectedMac = linkedSignal<Snapshot | null, string | null>({
    source: this.network.snapshot,
    computation: (snapshot, previous) => {
      const mac = previous?.value ?? null;
      return mac !== null && (snapshot?.devices ?? []).some((d) => d.mac === mac) ? mac : null;
    },
  });

  readonly selectedMac: Signal<string | null> = this._selectedMac.asReadonly();

  /** Selects `mac`; selecting the already-selected MAC keeps it (no toggle). `null` clears. */
  select(mac: string | null): void {
    this._selectedMac.set(mac);
  }
}
