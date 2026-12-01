import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  inject,
  linkedSignal,
  viewChild,
} from '@angular/core';

import { ClockService } from '../core/clock.service';
import { isLocallyAdministeredMac } from '../core/device-label';
import { ConnectionKind, Device, LeftDevice } from '../core/models';
import { NetworkService } from '../core/network.service';
import { networkView } from '../core/network-view';
import { relativeTime } from '../core/relative-time';
import { plural, present } from '../core/text';
import { orderDevices, safeLabel } from '../topology/device-order';
import { IconComponent } from '../ui/icon.component';
import { connectionName, formatLinkSpeed } from './link-speed';
import { outsideCards } from './outside-cards';

/** At most this many names follow "+J joined" or "−L left". */
const MAX_LABELS = 2;
const NO_NETWORK = 'No network connection';

/** A bare MAC as a label: "Private MAC device" when it is randomized (locally administered). */
function macLabel(mac: string): string {
  return isLocallyAdministeredMac(mac) ? 'Private MAC device' : mac;
}

/** Name if not blank; a private MAC is then always "Private MAC device"; else vendor, else the MAC. */
function leftLabel(d: LeftDevice): string {
  const name = present(d.name);
  if (name) return name;
  if (isLocallyAdministeredMac(d.mac)) return 'Private MAC device';
  return present(d.vendor) ?? d.mac;
}

/** Card 4's line with a second adapter, by its kind. */
const SECOND_ADAPTER_NOTE: Record<ConnectionKind, string> = {
  wifi: '+ Wi-Fi',
  wired: '+ Cable',
  other: '+ adapter',
};

/** The details popover's "Second adapter" value, by its kind (the speed follows when known). */
const SECOND_ADAPTER_KIND: Record<ConnectionKind, string> = {
  wifi: 'Wi-Fi',
  wired: 'Cable',
  other: 'Other',
};

/** Up to MAX_LABELS labels and how many more there are. */
function firstLabels(labels: string[]): { labels: string[]; more: number } {
  return { labels: labels.slice(0, MAX_LABELS), more: Math.max(0, labels.length - MAX_LABELS) };
}

/** The row of four KPI cards above the topology (mockup Stage A `.kpis`). */
@Component({
  selector: 'app-kpi-cards',
  imports: [IconComponent],
  templateUrl: './kpi-cards.component.html',
  styleUrl: './kpi-cards.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:keydown.escape)': 'onEscape()',
    '(document:click)': 'onDocumentClick($event)',
  },
})
export class KpiCardsComponent {
  private readonly network = inject(NetworkService);
  private readonly now = inject(ClockService).now;
  private readonly pcWrap = viewChild<ElementRef<HTMLElement>>('pcWrap');
  private readonly pcButton = viewChild<ElementRef<HTMLButtonElement>>('pcButton');

  protected readonly skeletons = ['online', 'new', 'changes', 'pc'] as const;
  protected readonly detailsId = 'kpi-pc-details';

  /** Before the first snapshot (and while connected, with no error yet) the cards are skeletons. */
  protected readonly loading = computed(
    () => this.network.connected() && this.network.snapshot() === null && this.network.error() === null,
  );
  /** The first scan failed with an error other than NO_NETWORK: no data, nothing to wait for. */
  protected readonly failed = computed(
    () => this.network.connected() && this.network.snapshot() === null && this.network.error() !== null,
  );
  protected readonly offline = computed(() => !this.network.connected());

  /** Live data only: null while loading or offline, so nothing stale is shown as current. */
  private readonly live = computed(() => (this.offline() ? null : this.network.snapshot()));

  /** The Outside cards while an Outside look is live; null at home and while disconnected. */
  protected readonly look = computed(() => {
    const snapshot = this.live();
    return snapshot !== null && this.network.outside() ? outsideCards(snapshot) : null;
  });

  /**
   * The details popover; closes whenever the connection state or the place changes, so a popover
   * left open at home never reappears after home → outside → home.
   */
  protected readonly open = linkedSignal({
    source: () => [this.network.connected(), this.network.place()] as const,
    computation: () => false,
  });

  /** The two-network view (the ISP router's network scanned too); see `networkView`. */
  private readonly two = computed(() => networkView(this.network.snapshot(), this.network.outside()).kind === 'two');

  protected readonly online = computed(() => {
    const snapshot = this.network.snapshot();
    if (this.offline()) {
      return {
        title: 'Offline',
        subtitle: snapshot ? `Last seen: ${plural(snapshot.devices.length, 'device')}` : NO_NETWORK,
      };
    }
    const devices = snapshot?.devices ?? [];
    const n = devices.length;
    const title = `${n} Online ${n === 1 ? 'Device' : 'Devices'}`;
    if (this.two()) {
      // The main router and the ISP router, when they are among the devices.
      const routers = devices.filter((d) => d.isGateway || d.isUpstreamRouter).length;
      const rest = plural(n - routers, 'device');
      const head = routers >= 2 ? `2 routers + ${rest}` : routers === 1 ? `Router + ${rest}` : rest;
      return { title, subtitle: `${head} · 2 networks` };
    }
    const hasGateway = devices.some((d) => d.isGateway);
    return {
      title,
      subtitle: hasGateway ? `Router + ${plural(n - 1, 'device')}` : plural(n, 'device'),
    };
  });

  protected readonly fresh = computed(() => {
    const snapshot = this.live();
    if (!snapshot) return { title: 'Offline', warn: false, first: null, more: 0, subtitle: NO_NETWORK };
    const unknown = orderDevices(snapshot.devices.filter((d) => !d.known));
    const k = unknown.length;
    if (k === 0) {
      return { title: 'No new devices', warn: false, first: null, more: 0, subtitle: 'All devices are trusted' };
    }
    return {
      title: `${k} New ${k === 1 ? 'Device' : 'Devices'}`,
      warn: true,
      first: safeLabel(unknown[0]),
      more: k - 1,
      subtitle: '',
    };
  });

  protected readonly changes = computed(() => {
    const snapshot = this.live();
    if (!snapshot) return null;
    const { joined, left, leftDevices, previousTakenAt } = snapshot.changes;
    if (previousTakenAt === null) return { kind: 'first' as const, compared: null };
    const compared = `Last session: ${relativeTime(this.now(), previousTakenAt)}`;
    if (joined.length === 0 && left.length === 0) return { kind: 'none' as const, compared };

    const byMac = new Map<string, Device>(snapshot.devices.map((d) => [d.mac, d]));
    const leftByMac = new Map<string, LeftDevice>(leftDevices.map((d) => [d.mac, d]));
    const joinedLabels = joined.map((mac) => {
      const d = byMac.get(mac);
      return d ? safeLabel(d) : macLabel(mac);
    });
    const leftLabels = left.map((mac) => {
      const d = leftByMac.get(mac);
      return d ? leftLabel(d) : macLabel(mac);
    });
    const tooltip = [
      joinedLabels.length ? `Joined: ${joinedLabels.join(', ')}` : '',
      leftLabels.length ? `Left: ${leftLabels.join(', ')}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    return {
      kind: 'diff' as const,
      compared,
      joined: joined.length,
      left: left.length,
      // Joined labels only when nothing left (the line has no room for both lists).
      joinedNames: left.length === 0 ? firstLabels(joinedLabels) : { labels: [], more: 0 },
      leftNames: firstLabels(leftLabels),
      tooltip,
    };
  });

  protected readonly pc = computed(() => {
    const snapshot = this.live();
    if (!snapshot) return null;
    const { host } = snapshot;
    const speed = formatLinkSpeed(host.linkSpeedMbps);
    const localIp = present(host.localIp);
    // Addresses in mono; plain words (and Unknown) in the normal font.
    const address = (key: string, value: string | null) => ({ key, value: value ?? 'Unknown', mono: value !== null });
    const words = (key: string, value: string) => ({ key, value, mono: false });
    const details = [
      address('Local IP', localIp ? `${localIp}/${host.prefixLen}` : null),
      address('Gateway', present(host.gatewayIp)),
      address('DNS servers', host.dnsServers.length ? host.dnsServers.join(', ') : null),
      words('IPv6', host.ipv6Enabled ? 'On' : 'Off'),
    ];
    // The second adapter (two-network view only) replaces the IPv6 part of the line.
    const second = this.two() ? host.secondAdapter : null;
    if (second) {
      const secondIp = present(second.localIp);
      const secondSpeed = formatLinkSpeed(second.linkSpeedMbps);
      const kind = SECOND_ADAPTER_KIND[second.connection] ?? SECOND_ADAPTER_KIND.other;
      details.push(
        words('Second adapter', secondSpeed ? `${kind} ${secondSpeed}` : kind),
        address('Its address', secondIp ? `${secondIp}/${second.prefixLen}` : null),
        address('Its gateway', present(second.gatewayIp)),
      );
    }
    return {
      title: `This PC · ${connectionName(host.connection)}${speed ? ` ${speed}` : ''}`,
      localIp: localIp ?? 'Unknown',
      /** After the local IP: the IPv6 state, or the second adapter's kind ("+ Wi-Fi"). */
      note: second
        ? (SECOND_ADAPTER_NOTE[second.connection] ?? SECOND_ADAPTER_NOTE.other)
        : host.ipv6Enabled
          ? 'IPv6 on'
          : 'IPv6 off',
      details,
    };
  });

  protected toggle(): void {
    if (this.pc()) this.open.update((v) => !v);
  }

  protected onEscape(): void {
    if (!this.open()) return;
    this.open.set(false);
    this.pcButton()?.nativeElement.focus();
  }

  protected onDocumentClick(event: Event): void {
    if (!this.open()) return;
    const target = event.target as Node | null;
    const wrap = this.pcWrap()?.nativeElement;
    if (target && wrap?.contains(target)) return;
    this.open.set(false);
  }
}
