import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  DestroyRef,
  computed,
  afterNextRender,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';

import { Device, DeviceType } from '../core/models';
import { NetworkService } from '../core/network.service';
import { safeLabel } from '../topology/device-order';

export const DEVICE_TYPE_OPTIONS: ReadonlyArray<{ value: DeviceType; label: string }> = [
  { value: 'desktop', label: 'Desktop' },
  { value: 'laptop', label: 'Laptop' },
  { value: 'phone', label: 'Phone' },
  { value: 'tablet', label: 'Tablet' },
  { value: 'tv', label: 'TV' },
  { value: 'speaker', label: 'Speaker' },
  { value: 'printer', label: 'Printer' },
  { value: 'console', label: 'Game console' },
  { value: 'iot', label: 'Smart device' },
  { value: 'router', label: 'Router' },
  { value: 'extender', label: 'Range extender' },
  { value: 'other', label: 'Other' },
];

const MAX_NAME_LENGTH = 32;
let nextId = 0;

/** The small "Edit Name" popover of one device: name and device type. */
@Component({
  selector: 'app-edit-device',
  templateUrl: './edit-device.component.html',
  styleUrl: './edit-device.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:keydown.escape)': 'close()',
    '(document:click)': 'onDocumentClick($event)',
  },
})
export class EditDeviceComponent {
  private readonly network = inject(NetworkService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly destroyRef = inject(DestroyRef);
  private destroyed = false;
  private readonly nameInput = viewChild.required<ElementRef<HTMLInputElement>>('nameInput');

  readonly device = input.required<Device>();
  readonly closed = output<void>();

  protected readonly options = DEVICE_TYPE_OPTIONS;
  protected readonly ids = { name: `edit-name-${nextId}`, type: `edit-type-${nextId}`, error: `edit-error-${nextId++}` };

  private readonly mac = computed(() => this.device().mac);

  /** Only the MAC resets what was typed: a fresh snapshot must not wipe an edit in progress. */
  protected readonly name = linkedSignal({ source: this.mac, computation: () => untracked(() => this.device().name ?? '') });
  protected readonly type = linkedSignal<string, string>({
    source: this.mac,
    computation: () => untracked(() => this.device().deviceType ?? ''),
  });
  protected readonly error = signal<string | null>(null);
  protected readonly saving = signal(false);
  protected readonly label = () => safeLabel(this.device());

  // What a failed attempt already stored, so a retry does not send it again.
  private nameSaved = false;
  private typeSaved = false;

  constructor() {
    this.destroyRef.onDestroy(() => (this.destroyed = true));
    afterNextRender(() => this.nameInput().nativeElement.focus());
  }

  protected onName(value: string): void {
    this.name.set(value);
    this.error.set(null);
    this.nameSaved = false;
  }

  protected onType(value: string): void {
    this.type.set(value);
    this.error.set(null);
    this.typeSaved = false;
  }

  protected close(): void {
    this.closed.emit();
  }

  protected onDocumentClick(event: Event): void {
    const target = event.target as Node | null;
    if (target && this.host.nativeElement.contains(target)) return;
    this.close();
  }

  protected async save(): Promise<void> {
    if (this.saving()) return;
    const device = this.device();
    const raw = this.name();
    const name = raw.trim();
    const before = (device.name ?? '').trim();
    const type = (this.type() || null) as DeviceType | null;

    // An empty field is fine for a device that never had a name (only the type is saved).
    if ((raw !== '' && name === '') || (raw === '' && before !== '')) {
      this.error.set('Enter a name');
      return;
    }
    if ([...name].length > MAX_NAME_LENGTH) {
      this.error.set('Up to 32 characters');
      return;
    }
    const renameNeeded = name !== '' && name !== before && !this.nameSaved;
    const typeNeeded = type !== device.deviceType && !this.typeSaved;

    this.saving.set(true);
    let stored = false;
    try {
      if (renameNeeded) {
        await this.network.renameDevice(device.mac, name);
        this.nameSaved = true;
        stored = true;
      }
      if (typeNeeded) {
        await this.network.setDeviceType(device.mac, type);
        this.typeSaved = true;
        stored = true;
      }
    } catch {
      this.error.set('Could not save, try again');
      // Part of the change may already be stored (rename done, type rejected): show it.
      if (stored) void this.network.requestScan();
      return;
    } finally {
      this.saving.set(false);
    }
    if (renameNeeded || typeNeeded || this.nameSaved || this.typeSaved) {
      void this.network.requestScan();
    }
    // The popover may be gone while the save was pending (row removed, panel closed).
    if (!this.destroyed) this.close();
  }
}
