import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  afterNextRender,
  computed,
  inject,
  viewChild,
} from '@angular/core';

import { FocusService } from '../core/focus.service';
import { SecondNetworkQuestion } from '../core/models';
import { NetworkService } from '../core/network.service';
import {
  FactRow,
  internetLineRow,
  modalKeydown,
  networkRow,
  routerRow,
} from '../network-question/network-question.component';
import { IconComponent } from '../ui/icon.component';

/** The facts of the second-network dialog (section 4 of the lock-and-settings mockup). */
export function secondFactRows(q: SecondNetworkQuestion): FactRow[] {
  const rows = [networkRow(q.name, q.connection), routerRow(q.gatewayIp)];
  const line = internetLineRow(q.internetLine);
  if (line !== null) {
    rows.push(line);
  }
  rows.push({ key: 'Your main router seen there', name: null, value: q.mainRouterSeen ? 'Yes' : 'No', tone: null, mono: false });
  return rows;
}

let nextId = 0;

/**
 * The modal question at home about a second network this PC is connected to that the app could
 * not prove to be part of home. Home keeps working behind it. It cannot be dismissed without
 * choosing; focus stays inside it and starts on the dialog itself.
 */
@Component({
  selector: 'app-second-network',
  imports: [IconComponent],
  templateUrl: './second-network.component.html',
  // The look of the first question dialog, shared (same file, not a copy).
  styleUrl: '../network-question/network-question.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SecondNetworkComponent {
  protected readonly network = inject(NetworkService);
  private readonly dialog = viewChild.required<ElementRef<HTMLElement>>('dialog');

  protected readonly ids = { title: `sn-title-${nextId}`, line: `sn-line-${nextId++}` };

  protected readonly question = computed(() => this.network.secondNetwork());
  /** `Yes` is the highlighted choice only when the internet line is the same as home's. */
  protected readonly yesFirst = computed(() => this.question()?.internetLine === 'same');
  protected readonly rows = computed(() => {
    const q = this.question();
    return q === null ? [] : secondFactRows(q);
  });

  constructor() {
    // Focus the dialog itself, not a choice: it opens by itself over a screen the owner may be
    // typing in, so a stray Enter or Space must not answer it.
    afterNextRender(() => this.dialog().nativeElement.focus());
    // Once it closed, focus goes to Rescan Network (unless the first question took over).
    const focus = inject(FocusService);
    inject(DestroyRef).onDestroy(() => {
      if (!this.network.asking()) focus.requestRescan();
    });
  }

  protected choose(include: boolean): void {
    if (this.question() === null || this.network.answeringSecond()) {
      return;
    }
    // The choices are disabled while the answer is in flight: keep focus inside the dialog.
    this.dialog().nativeElement.focus();
    void this.network.answerSecondNetwork(include);
  }

  /** Tab cycles among the enabled choices; Escape does nothing. */
  protected onKeydown(event: KeyboardEvent): void {
    modalKeydown(event, this.dialog().nativeElement);
  }
}
