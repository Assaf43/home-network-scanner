import {
  ChangeDetectionStrategy,
  Component,
  DOCUMENT,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';

import { focusIsLost } from '../core/focus.service';
import { HomeRouter, HomeRouterRole } from '../core/models';
import { NetworkService } from '../core/network.service';
import { IconComponent } from '../ui/icon.component';

const ROLE_TEXT: Record<HomeRouterRole, string> = { main: 'Main router', isp: 'ISP router', other: 'Home router' };

/** The maker (bold) and the small line of one home router, for example `Main router · added Nov 29 · here now`. */
export function routerLine(r: HomeRouter): { maker: string; line: string } {
  const added = new Date(r.addedAt * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  const line = `${ROLE_TEXT[r.role]} · added ${added}${r.hereNow ? ' · here now' : ''}`;
  return { maker: r.vendor ?? 'Unknown maker', line };
}

/**
 * The Settings panel (section 2 of the lock-and-settings mockup): the lock switch and the home
 * networks with Forget. It loads the lock state and the list every time it opens.
 */
@Component({
  selector: 'app-settings-panel',
  imports: [IconComponent],
  templateUrl: './settings-panel.component.html',
  styleUrl: './settings-panel.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SettingsPanelComponent {
  protected readonly network = inject(NetworkService);
  private readonly injector = inject(Injector);
  private readonly doc = inject(DOCUMENT);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly panel = viewChild.required<ElementRef<HTMLElement>>('panel');
  private readonly switchButton = viewChild.required<ElementRef<HTMLButtonElement>>('switchButton');

  /** True once the lock state was asked for on opening (answered or not). */
  private readonly lockChecked = signal(false);
  protected readonly switching = signal(false);
  /** The last switch attempt was not confirmed: the setting did not change. */
  protected readonly switchFailed = signal(false);

  /** null until loaded (or when the load failed: see `loadFailed`). */
  protected readonly routers = signal<HomeRouter[] | null>(null);
  protected readonly loadFailed = signal(false);
  /** The MAC of the one row that asks `Forget this network?`. */
  protected readonly asking = signal<string | null>(null);
  protected readonly forgetting = signal(false);
  protected readonly forgetFailed = signal(false);

  protected readonly rows = computed(() => (this.routers() ?? []).map((r) => ({ mac: r.mac, ...routerLine(r) })));

  protected readonly state = this.network.lockState;
  protected readonly unreadable = computed(() => this.lockChecked() && this.state() === null);
  /** Windows cannot confirm the owner on this PC. */
  protected readonly unavailable = computed(() => this.state()?.available === false);
  /** Disabled while Windows is asked, and when it cannot confirm and the setting is off (it could never be switched on). */
  protected readonly switchDisabled = computed(() => {
    const s = this.state();
    return this.switching() || s === null || (!s.available && !s.enabled);
  });

  /** The panel was closed (for example the question opened right after a Forget). */
  private destroyed = false;

  constructor() {
    inject(DestroyRef).onDestroy(() => (this.destroyed = true));
    afterNextRender(() => this.panel().nativeElement.focus());
    void this.network.refreshLockState().finally(() => this.lockChecked.set(true));
    void this.load();
  }

  protected async toggle(): Promise<void> {
    const s = this.state();
    if (s === null || this.switchDisabled()) return;
    this.switching.set(true);
    this.switchFailed.set(false);
    try {
      const answer = await this.network.setLockEnabled(!s.enabled);
      this.switchFailed.set(answer === 'cancelled' || answer === 'unavailable');
    } catch {
      this.switchFailed.set(true);
    } finally {
      this.switching.set(false);
    }
    // The switch was disabled while Windows was asked: give focus back to it.
    this.focusLater(() => this.switchButton().nativeElement, true);
  }

  protected ask(mac: string): void {
    this.asking.set(mac);
    this.forgetFailed.set(false);
    this.focusLater(() => this.rowButton(mac, 'cancel'));
  }

  protected cancel(mac: string): void {
    this.asking.set(null);
    this.focusLater(() => this.rowButton(mac, 'forget'));
  }

  protected async forget(mac: string): Promise<void> {
    if (this.forgetting()) return;
    this.forgetting.set(true);
    try {
      await this.network.forgetHomeRouter(mac);
    } catch {
      this.asking.set(null);
      this.forgetFailed.set(true);
      this.focusLater(() => this.rowButton(mac, 'forget'));
      return;
    } finally {
      this.forgetting.set(false);
    }
    this.asking.set(null);
    if (this.destroyed) return;
    await this.load();
    // The row is gone: focus stays in the panel.
    this.focusLater(() => this.panel().nativeElement, true);
  }

  private async load(): Promise<void> {
    try {
      this.routers.set(await this.network.homeNetworks());
      this.loadFailed.set(false);
    } catch {
      this.routers.set(null);
      this.loadFailed.set(true);
    }
  }

  private rowButton(mac: string, kind: 'forget' | 'cancel'): HTMLElement | null {
    const row = Array.from(this.host.nativeElement.querySelectorAll<HTMLElement>('.router')).find(
      (r) => r.dataset['mac'] === mac,
    );
    return row?.querySelector<HTMLElement>(`button.${kind}`) ?? null;
  }

  /** After the next render, focuses `target` (only while focus is lost or inside this panel when `ifLost`). */
  private focusLater(target: () => HTMLElement | null, ifLost = false): void {
    if (this.destroyed) return;
    afterNextRender(
      () => {
        const active = this.doc.activeElement;
        if (ifLost && !focusIsLost(this.doc) && !this.host.nativeElement.contains(active)) return;
        target()?.focus();
      },
      { injector: this.injector },
    );
  }
}
