import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';

import { IconComponent } from '../ui/icon.component';

/** What the ISP router node shows. `mac` null: not among the devices (or dashed): not selectable. */
export interface IspNode {
  mac: string | null;
  ip: string;
  maker: string | null;
  ariaLabel: string;
}

/** The side chip next to the node: the ISP network's subnet and how this PC sees it. */
export interface IspChip {
  text: string;
  icon: 'wifi' | 'lan';
}

/**
 * The ISP router node of the network tree (full-network mockup `ispNode()`), with its side chip.
 * `ghost`: the dashed node of a router whose network is not scanned (no maker, no state dot).
 * The host is the anchor the topology measures (`.isp-anchor`); its own styles live here so the
 * topology's styles stay as they were.
 */
@Component({
  selector: 'app-isp-router',
  imports: [IconComponent, NgTemplateOutlet],
  host: {
    class: 'anchor isp-anchor',
    '[class.chip-below]': 'chipBelow()',
  },
  template: `
    @let n = node();
    @if (n.mac !== null && !ghost()) {
      <button
        type="button"
        class="node isp"
        [class.selected]="selected()"
        [attr.aria-pressed]="selected()"
        [attr.aria-label]="n.ariaLabel"
        (click)="pick.emit(n.mac)"
      >
        <ng-container *ngTemplateOutlet="info" />
      </button>
    } @else {
      <div class="node isp" [class.ghost]="ghost()" role="group" [attr.aria-label]="n.ariaLabel">
        <ng-container *ngTemplateOutlet="info" />
      </div>
    }
    @if (chip(); as c) {
      <span class="chip isp side-chip"><app-icon [name]="c.icon" />{{ c.text }}</span>
    }
    <ng-template #info>
      <span class="ic"><app-icon name="router" /></span>
      <span class="info">
        <span class="n">ISP ROUTER</span>
        @if (n.maker !== null) {
          <span class="d" [title]="n.maker"><bdi>{{ n.maker }}</bdi></span>
        }
        <span class="mono">{{ n.ip }}</span>
      </span>
      @if (!ghost()) {
        <span class="dot state" [class.off]="!connected()"></span>
      }
    </ng-template>
  `,
  styleUrl: './isp-router.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class IspRouterComponent {
  readonly node = input.required<IspNode>();
  readonly ghost = input(false);
  readonly chip = input<IspChip | null>(null);
  /** No room beside the node (measured by the topology): the chip sits centred under it. */
  readonly chipBelow = input(false);
  readonly selected = input(false);
  readonly connected = input(true);
  readonly pick = output<string>();
}
