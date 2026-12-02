import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';

import { iconFor } from '../core/device-label';
import { Device } from '../core/models';
import { IconComponent, IconName } from '../ui/icon.component';
import { outsideLabel, safeLabel } from './device-order';

/** The wire class to this card: `c-warn` a new device, `c-accent` this PC, `c-isp` from the ISP router. */
export type WireClass = '' | 'c-warn' | 'c-accent' | 'c-isp';

/** Everything one device card shows, computed once per snapshot. */
export interface DeviceCard {
  mac: string;
  ip: string;
  label: string;
  icon: IconName;
  isNew: boolean;
  isMe: boolean;
  isPriv: boolean;
  /** On the ISP router's (upstream) network: the violet border, wired from the ISP router. */
  isIsp: boolean;
  tag: { cls: 'new' | 'me' | 'priv' | 'guess'; text: string } | null;
  /** A new device that is also the `EXTENDER?` guess: the guess tag at the other top corner. */
  startTag: { cls: 'guess'; text: 'EXTENDER?' } | null;
  ariaLabel: string;
  wire: WireClass;
}

/** Two-network view only: the card is on the ISP router's network; `guess`: the `EXTENDER?` guess. */
export interface UpstreamMark {
  isp: boolean;
  guess: boolean;
}

/**
 * `outside`: an Outside look, where nothing is new and nothing is named (`outsideLabel`).
 * `upstream`: the two-network view's marks (none in every other view).
 */
export function toCard(d: Device, outside = false, upstream: UpstreamMark | null = null): DeviceCard {
  const label = outside ? outsideLabel(d) : safeLabel(d);
  const isNew = !outside && !d.known;
  const isMe = d.isThisPc;
  const isPriv = d.randomizedMac;
  const isIsp = upstream?.isp ?? false;
  const guess = upstream?.guess ?? false;
  // Tag precedence: NEW over THIS PC over PRIVATE MAC over EXTENDER? (the classes combine).
  const tag = isNew
    ? ({ cls: 'new', text: 'NEW' } as const)
    : isMe
      ? ({ cls: 'me', text: 'THIS PC' } as const)
      : isPriv
        ? ({ cls: 'priv', text: 'PRIVATE MAC' } as const)
        : guess
          ? ({ cls: 'guess', text: 'EXTENDER?' } as const)
          : null;
  // NEW keeps its corner; a new guess also shows EXTENDER? at the start corner, so both tags show.
  const startTag = isNew && guess ? ({ cls: 'guess', text: 'EXTENDER?' } as const) : null;
  const states = [
    isNew && 'new device',
    isMe && 'this PC',
    isPriv && 'private MAC',
    isIsp && "on the ISP router's network",
    guess && 'likely range extender',
  ].filter(Boolean);
  return {
    mac: d.mac,
    ip: d.ip,
    label,
    icon: guess ? 'mesh' : iconFor(d),
    isNew,
    isMe,
    isPriv,
    isIsp,
    tag,
    startTag,
    ariaLabel: [label, d.ip, ...states].join(', '),
    wire: isIsp ? 'c-isp' : isNew ? 'c-warn' : isMe ? 'c-accent' : '',
  };
}

/** One device in the topology, as a toggle-style button. */
@Component({
  selector: 'app-device-card',
  imports: [IconComponent],
  template: `
    @let d = card();
    <button
      type="button"
      class="dev"
      [class.new]="d.isNew"
      [class.me]="d.isMe"
      [class.priv]="d.isPriv"
      [class.ispdev]="d.isIsp"
      [class.selected]="selected()"
      [attr.aria-pressed]="selected()"
      [attr.aria-label]="d.ariaLabel"
      [attr.data-wire]="d.wire"
      (click)="pick.emit(d.mac)"
    >
      @if (d.tag; as tag) {
        <span class="tag {{ tag.cls }}">{{ tag.text }}</span>
      }
      @if (d.startTag; as tag) {
        <span class="tag start {{ tag.cls }}">{{ tag.text }}</span>
      }
      <app-icon class="dev-ic" [name]="d.icon" />
      <span class="nm" [title]="d.label"><bdi>{{ d.label }}</bdi></span>
      <span class="sub">{{ d.ip }}</span>
    </button>
  `,
  styleUrl: './device-card.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DeviceCardComponent {
  readonly card = input.required<DeviceCard>();
  readonly selected = input(false);
  readonly pick = output<string>();
}
