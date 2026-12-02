import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  afterRenderEffect,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';

import { Device } from '../core/models';
import { NetworkService } from '../core/network.service';
import { outsideLabel, safeLabel } from '../topology/device-order';
import { IconComponent } from '../ui/icon.component';
import { EditDeviceComponent } from './edit-device.component';
import { Placement, popoverPlacement } from './popover-placement';

type Tone = 'ok' | 'warn' | 'bad';
interface Message {
  text: string;
  tone: Tone;
}

const PING_RESULT_MS = 6000;
const TRUST_ERROR_MS = 6000;
const WAKE_RESULT_MS = 4000;

/**
 * The Actions cell of one device row: Trust, Edit Name (with its popover), Ping and Wake-on-LAN.
 * Every request sends only the MAC; the Rust side resolves and validates the target.
 */
@Component({
  selector: 'app-row-actions',
  imports: [IconComponent, EditDeviceComponent],
  templateUrl: './row-actions.component.html',
  styleUrl: './row-actions.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class RowActionsComponent {
  private readonly network = inject(NetworkService);
  private readonly editButton = viewChild<ElementRef<HTMLButtonElement>>('editButton');
  private readonly editWrap = viewChild<ElementRef<HTMLElement>>('editWrap');
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private destroyed = false;

  readonly device = input.required<Device>();
  /** No connection: Trust, Ping and Wake-on-LAN are disabled; Edit Name still works. */
  readonly offline = input(false);
  /** The device is not connected now (an offline row): only Edit Name and Wake-on-LAN are offered. */
  readonly away = input(false);
  /**
   * An Outside look: only Ping is offered (not on this PC). Trust, Edit Name and Wake-on-LAN
   * would save something or are refused outside.
   */
  readonly outside = input(false);
  /** False: no Wake-on-LAN on this row (the EXTENDER? guess: a likely range extender). */
  readonly allowWake = input(true);
  /** Whether this row's Edit Name popover is open (the table keeps at most one open). */
  readonly editOpen = input(false);
  readonly editToggle = output<void>();
  readonly editClosed = output<void>();

  protected readonly label = computed(() => (this.outside() ? outsideLabel : safeLabel)(this.device()));
  /** Never the main router, the ISP (upstream) router or this PC. */
  protected readonly canWake = computed(
    () =>
      this.allowWake() &&
      !this.outside() &&
      !this.device().isGateway &&
      !this.device().isUpstreamRouter &&
      !this.device().isThisPc,
  );
  protected readonly canPing = computed(() => !this.away() && !(this.outside() && this.device().isThisPc));

  protected readonly placement = signal<Placement>({ vertical: 'below', shiftX: 0, needsScroll: false });

  protected readonly trusting = signal(false);
  protected readonly pinging = signal(false);
  protected readonly waking = signal(false);
  protected readonly trustError = signal<Message | null>(null);
  protected readonly pingResult = signal<Message | null>(null);
  protected readonly wakeResult = signal<Message | null>(null);

  constructor() {
    const injector = inject(Injector);
    // Once the popover is rendered, measure it and flip/shift it to stay inside the window.
    afterRenderEffect(() => {
      if (!this.editOpen()) {
        this.placement.set({ vertical: 'below', shiftX: 0, needsScroll: false });
        return;
      }
      const popover = this.editWrap()?.nativeElement.querySelector('app-edit-device');
      const button = this.editButton()?.nativeElement;
      if (!popover || !button) return;
      const size = popover.getBoundingClientRect();
      const next = popoverPlacement(button.getBoundingClientRect(), size, {
        width: window.innerWidth,
        height: window.innerHeight,
      });
      this.placement.set(next);
      if (next.needsScroll && typeof popover.scrollIntoView === 'function') {
        afterNextRender(() => popover.scrollIntoView({ block: 'nearest' }), { injector });
      }
    });

    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true;
      this.timers.forEach((t) => clearTimeout(t));
      this.timers.clear();
    });
  }

  protected async trust(): Promise<void> {
    if (this.trusting() || this.offline()) return;
    this.trusting.set(true);
    try {
      await this.network.setDeviceKnown(this.device().mac, true);
    } catch {
      this.trusting.set(false);
      this.flash(this.trustError, 'trust', { text: 'Could not save, try again', tone: 'bad' }, TRUST_ERROR_MS);
      return;
    }
    // Stays disabled until the scan that shows the change is done.
    try {
      await this.network.requestScan();
    } finally {
      this.trusting.set(false);
    }
  }

  protected async ping(): Promise<void> {
    if (this.pinging() || this.offline()) return;
    this.pinging.set(true);
    let result: Message;
    try {
      const r = await this.network.pingDevice(this.device().mac);
      result = r.reachable
        ? { text: r.rttMs === null ? 'Reply' : `${Math.max(1, Math.round(r.rttMs))} ms`, tone: 'ok' }
        : { text: 'No reply', tone: 'warn' };
    } catch {
      result = { text: 'Ping failed', tone: 'warn' };
    }
    this.pinging.set(false);
    this.flash(this.pingResult, 'ping', result, PING_RESULT_MS);
  }

  protected async wake(): Promise<void> {
    if (this.waking() || this.offline()) return;
    this.waking.set(true);
    let result: Message;
    try {
      await this.network.wakeDevice(this.device().mac);
      result = { text: 'Wake signal sent', tone: 'ok' };
    } catch {
      result = { text: 'Could not send', tone: 'bad' };
    }
    this.waking.set(false);
    this.flash(this.wakeResult, 'wake', result, WAKE_RESULT_MS);
  }

  /** Shows `message` for `ms`; a newer message for the same key restarts the window. */
  private flash(target: { set(v: Message | null): void }, key: string, message: Message, ms: number): void {
    if (this.destroyed) return;
    clearTimeout(this.timers.get(key));
    target.set(message);
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        target.set(null);
      }, ms),
    );
  }

  /** Closing from inside the popover (or by clicking nothing) returns focus to Edit Name. */
  protected onEditClosed(): void {
    const active = document.activeElement;
    const focusLost =
      !active || active === document.body || (this.editWrap()?.nativeElement.contains(active) ?? false);
    if (focusLost) this.editButton()?.nativeElement.focus();
    this.editClosed.emit();
  }
}
