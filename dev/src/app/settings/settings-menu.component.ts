import {
  ChangeDetectionStrategy,
  Component,
  DOCUMENT,
  ElementRef,
  Injector,
  afterNextRender,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';

import { focusIsLost } from '../core/focus.service';
import { NetworkService } from '../core/network.service';
import { IconComponent } from '../ui/icon.component';
import { SettingsOpenerService } from './settings-opener.service';
import { SettingsPanelComponent } from './settings-panel.component';

/**
 * The gear button at the end of the header and the Settings panel under it. Escape and a click
 * outside close the panel; focus goes into the panel when it opens and back to the gear when it
 * closes (after a click outside only when that click left focus nowhere).
 */
@Component({
  selector: 'app-settings-menu',
  imports: [IconComponent, SettingsPanelComponent],
  template: `
    <button
      #gear
      type="button"
      class="icon-btn"
      [class.on]="open()"
      aria-label="Settings"
      title="Settings"
      aria-haspopup="dialog"
      [attr.aria-expanded]="open()"
      (click)="toggle()"
    >
      <app-icon name="gear" />
    </button>
    @if (open()) {
      <app-settings-panel class="anchor" />
    }
  `,
  styleUrl: './settings-menu.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:keydown.escape)': 'onEscape()',
    '(document:click)': 'onDocumentClick($event)',
  },
})
export class SettingsMenuComponent {
  private readonly network = inject(NetworkService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly doc = inject(DOCUMENT);
  private readonly injector = inject(Injector);
  private readonly opener = inject(SettingsOpenerService);
  private readonly gear = viewChild.required<ElementRef<HTMLButtonElement>>('gear');

  protected readonly open = signal(false);

  constructor() {
    // The network questions are modal: the panel does not stay open behind them.
    effect(() => {
      if (this.network.asking() || this.network.askingSecond()) this.open.set(false);
    });
    // Another control (the lock notice's Open Settings) asked for the panel: the gear opens it.
    effect(() => {
      if (!this.opener.openWanted()) return;
      this.opener.clearOpen();
      this.open.set(true);
    });
  }

  protected toggle(): void {
    if (this.open()) {
      this.close();
      this.gear().nativeElement.focus();
    } else {
      this.open.set(true);
    }
  }

  protected onEscape(): void {
    if (!this.open()) return;
    this.close();
    this.gear().nativeElement.focus();
  }

  protected onDocumentClick(event: Event): void {
    if (!this.open()) return;
    const target = event.target as Node | null;
    // A button that went away with its own click (Forget, Cancel) was inside the panel.
    if (target === null || !target.isConnected || this.host.nativeElement.contains(target)) return;
    this.close();
    afterNextRender(
      () => {
        if (focusIsLost(this.doc)) this.gear().nativeElement.focus();
      },
      { injector: this.injector },
    );
  }

  private close(): void {
    this.open.set(false);
  }
}
