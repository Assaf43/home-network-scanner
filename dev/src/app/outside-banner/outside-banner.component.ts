import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';

import { FocusService } from '../core/focus.service';
import { NetworkService } from '../core/network.service';
import { IconComponent } from '../ui/icon.component';

/**
 * The line under the header in Outside mode (away-mode mockup `.banner`). Its button asks, in
 * place, whether to remember this network as home; only `Yes, this is home` sends anything.
 */
@Component({
  selector: 'app-outside-banner',
  imports: [IconComponent],
  templateUrl: './outside-banner.component.html',
  styleUrl: './outside-banner.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class OutsideBannerComponent {
  protected readonly network = inject(NetworkService);
  private readonly injector = inject(Injector);
  private readonly focus = inject(FocusService);
  private readonly banner = viewChild.required<ElementRef<HTMLElement>>('banner');
  private readonly homeButton = viewChild<ElementRef<HTMLButtonElement>>('homeButton');
  private readonly cancelButton = viewChild<ElementRef<HTMLButtonElement>>('cancelButton');

  /** A network whose router gave no MAC cannot be remembered: the button is not offered. */
  protected readonly canRemember = computed(() => !!this.network.snapshot()?.network.gatewayMac);
  /** The in-place question `Remember this network as home?` is open. */
  protected readonly asking = signal(false);
  /** Set once `Yes, this is home` was pressed in the question now open. */
  private readonly answered = signal(false);
  /** The service's failure line for the answer given in the open question; empty otherwise. */
  protected readonly failure = computed(() =>
    this.asking() && this.answered() ? (this.network.answerError() ?? '') : '',
  );

  constructor() {
    // `Yes, this is home` was pressed and the banner went away (the PC is home now): focus,
    // which was in the banner, goes to Rescan Network. A failed answer keeps the banner.
    inject(DestroyRef).onDestroy(() => {
      if (this.asking() && this.answered()) this.focus.requestRescan();
    });
  }

  protected open(): void {
    this.asking.set(true);
    this.answered.set(false);
    // Focus the harmless choice, so a stray Enter cannot confirm.
    afterNextRender(() => this.cancelButton()?.nativeElement.focus(), { injector: this.injector });
  }

  protected cancel(): void {
    if (this.network.answering()) return;
    this.asking.set(false);
    // Back to `This is my home network`; should it be gone, to Rescan Network.
    afterNextRender(
      () => {
        const home = this.homeButton()?.nativeElement;
        if (home) home.focus();
        else this.focus.requestRescan();
      },
      { injector: this.injector },
    );
  }

  protected confirm(): void {
    if (this.network.answering()) return;
    // The buttons are disabled while the answer is in flight: keep focus inside the banner.
    this.banner().nativeElement.focus();
    this.answered.set(true);
    void this.network.answerNetwork('home');
  }

  protected onEscape(event: Event): void {
    if (!this.asking()) return;
    event.preventDefault();
    event.stopPropagation();
    this.cancel();
  }
}
