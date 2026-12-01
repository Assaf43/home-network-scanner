import {
  ChangeDetectionStrategy,
  Component,
  DOCUMENT,
  ElementRef,
  Injector,
  afterNextRender,
  effect,
  inject,
  viewChild,
} from '@angular/core';

import { focusIsLost } from '../core/focus.service';
import { NetworkService } from '../core/network.service';
import { IconComponent } from '../ui/icon.component';

/**
 * The card shown instead of the app while it is locked (section 1 of the lock-and-settings
 * mockup). Nothing else is rendered: the dashboard is not in the DOM behind it.
 */
@Component({
  selector: 'app-lock-card',
  imports: [IconComponent],
  templateUrl: './lock-card.component.html',
  styleUrl: './lock-card.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LockCardComponent {
  protected readonly network = inject(NetworkService);
  private readonly button = viewChild.required<ElementRef<HTMLButtonElement>>('button');

  constructor() {
    const injector = inject(Injector);
    const doc = inject(DOCUMENT);
    // Focus on the button when the card opens, and again once Windows has answered (the button
    // was disabled meanwhile), unless the owner has put focus somewhere else.
    effect(() => {
      if (this.network.unlocking()) return;
      afterNextRender(
        () => {
          const button = this.button().nativeElement;
          if (focusIsLost(doc) || doc.activeElement === button) button.focus();
        },
        { injector },
      );
    });
  }

  protected unlock(): void {
    void this.network.unlock();
  }

  /** The button is the only control: Tab stays on it, Escape does nothing. */
  protected onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Tab') this.button().nativeElement.focus();
    }
  }
}
